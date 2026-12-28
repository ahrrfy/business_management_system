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
  foreignKey,
  check,
  type AnyMySqlColumn,
} from "drizzle-orm/mysql-core";
import { sql } from "drizzle-orm";
import { branches, suppliers, users } from "./coreAndIdentity";
import { productUnits, productVariants } from "./catalog";
import { inventoryMovements } from "./inventory";
import { shifts } from "./salesAndReturns";
import { accountingEntries, accounts, exchangeTransactions, receipts } from "./cashAndAccounting";

/* ============================ المشتريات ============================ */

export const purchaseOrders = mysqlTable(
  "purchaseOrders",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    poNumber: varchar("poNumber", { length: 50 }).notNull().unique(),
    supplierId: bigint("supplierId", { mode: "number" })
      .notNull()
      .references(() => suppliers.id),
    branchId: bigint("branchId", { mode: "number" })
      .notNull()
      .references(() => branches.id),
    orderDate: timestamp("orderDate").defaultNow().notNull(),
    expectedDeliveryDate: date("expectedDeliveryDate"),
    subtotal: decimal("subtotal", { precision: 15, scale: 2 }).notNull(),
    taxAmount: decimal("taxAmount", { precision: 15, scale: 2 })
      .default("0")
      .notNull(),
    taxRatePercent: decimal("taxRatePercent", { precision: 5, scale: 2 })
      .default("0")
      .notNull(),
    // landed-cost (0098): تكلفة الشحن/الكمرك الكلّية — تُوزَّع على البنود بنسبة القيمة وتُرسمَل في
    // تكلفة المخزون (WAVG) عند الاستلام، وتُضاف إلى ذمّة المورّد. total = subtotal + tax + شحن + كمرك.
    shippingCost: decimal("shippingCost", { precision: 15, scale: 2 })
      .default("0")
      .notNull(),
    /** Explicit creator declaration; invoice approval never chooses the reviewer's cash source. */
    shippingFundingSource: mysqlEnum("shippingFundingSource", ["ACCRUAL", "DRAWER"]).default("ACCRUAL").notNull(),
    shippingFundingShiftId: bigint("shippingFundingShiftId", { mode: "number" }).references(() => shifts.id),
    customsCost: decimal("customsCost", { precision: 15, scale: 2 })
      .default("0")
      .notNull(),
    // 0018: DB-level CHECK (>= 0) أُضيف على total/paidAmount في migration 0018.
    total: decimal("total", { precision: 15, scale: 2 }).notNull(),
    paidAmount: decimal("paidAmount", { precision: 15, scale: 2 })
      .default("0")
      .notNull(),
    // تصنيف التسوية التعاقدي للأمر، مستقل عن وسيلة التنفيذ. التاريخي CREDIT لأن النظام
    // قبل 0240 كان لا ينشئ دفعة إلا إذا أُدخل مبلغ صريح عند الاستلام؛ هذا يمنع تحويل
    // الأوامر القديمة إلى صرف نقدي تلقائي بعد الترقية.
    settlementType: mysqlEnum("settlementType", ["CASH", "CREDIT"])
      .default("CREDIT")
      .notNull(),
    status: mysqlEnum("poStatus", [
      "DRAFT",
      "SENT",
      "CONFIRMED",
      "RECEIVED",
      "CANCELLED",
      "SHORT_CLOSED",
    ])
      .default("DRAFT")
      .notNull(),
    // فاتورة المورد الأصلية: عند USD تكون أسعار البنود بالدولار وagreedRate سعر التثبيت الذي
    // حُوّلت به إلى تكلفة مخزون دينارية. التسديد اللاحق يطفئ paidUsd بسعره الفعلي ويُنتج فرق صرف.
    agreedCurrency: mysqlEnum("poCurrency", ["IQD", "USD"])
      .default("IQD")
      .notNull(),
    usdTotal: decimal("usdTotal", { precision: 15, scale: 2 }),
    agreedRate: decimal("agreedRate", { precision: 15, scale: 4 }),
    // خصم فاتورة المورّد (0204): يُدخَل فاتورياً ويُوزَّع بنسبة القيمة، فتُخزَّن أعمدةُ المال
    // **صافيةً** (subtotal/total/unitPrice/usdUnitPrice) ⇒ AP وWAVG ومرتجع الشراء تلتقطه بلا
    // تغييرٍ في قرّائها. هذان العمودان **إفصاحٌ وإعادةُ تحميلٍ للمحرّر** لا مدخلٌ في أيّ حساب:
    // `invoiceDiscount` بالدينار، و`usdInvoiceDiscount` بالدولار للأمر الدولاريّ (نظير usdTotal).
    invoiceDiscount: decimal("invoiceDiscount", { precision: 15, scale: 2 })
      .default("0")
      .notNull(),
    usdInvoiceDiscount: decimal("usdInvoiceDiscount", {
      precision: 15,
      scale: 2,
    }),
    paidUsd: decimal("paidUsd", { precision: 15, scale: 2 })
      .default("0")
      .notNull(),
    returnedUsd: decimal("returnedUsd", { precision: 15, scale: 2 })
      .default("0")
      .notNull(),
    notes: text("notes"),
    version: int("version").default(1).notNull(),
    currentRevisionId: bigint("currentRevisionId", { mode: "number" }).references(
      (): AnyMySqlColumn => purchaseOrderRevisions.id,
    ),
    approvedRevisionId: bigint("approvedRevisionId", { mode: "number" }).references(
      (): AnyMySqlColumn => purchaseOrderRevisions.id,
    ),
    lastEditedBy: int("lastEditedBy").references(() => users.id),
    submittedBy: int("submittedBy").references(() => users.id),
    submittedAt: timestamp("submittedAt"),
    approvedBy: int("approvedBy").references(() => users.id),
    approvedAt: timestamp("approvedAt"),
    createdBy: int("createdBy").references(() => users.id),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  (table) => ({
    numberIdx: index("idx_po_number").on(table.poNumber),
    supplierIdx: index("idx_po_supplier").on(table.supplierId),
    branchIdx: index("idx_po_branch").on(table.branchId),
    statusIdx: index("idx_po_status").on(table.status),
    // G11 (١٩/٦/٢٦): composite (supplierId, status) لـAP aging — تجميع المورّدين بفلتر الحالة.
    supplierStatusIdx: index("idx_po_supplier_status").on(
      table.supplierId,
      table.status,
    ),
    currentRevisionUq: unique("uq_po_current_revision").on(table.currentRevisionId),
    approvedRevisionUq: unique("uq_po_approved_revision").on(table.approvedRevisionId),
  }),
);

export type PurchaseOrder = typeof purchaseOrders.$inferSelect;

export type InsertPurchaseOrder = typeof purchaseOrders.$inferInsert;

export const purchaseOrderItems = mysqlTable(
  "purchaseOrderItems",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    purchaseOrderId: bigint("purchaseOrderId", { mode: "number" })
      .notNull()
      .references(() => purchaseOrders.id, { onDelete: "cascade" }),
    variantId: bigint("variantId", { mode: "number" })
      .notNull()
      .references(() => productVariants.id),
    productUnitId: bigint("productUnitId", { mode: "number" }).references(
      () => productUnits.id,
    ),
    // 0018: DB-level CHECK (>= 0) أُضيف على quantity/baseQuantity/unitPrice/total في migration 0018.
    quantity: decimal("quantity", { precision: 15, scale: 3 }).notNull(),
    baseQuantity: int("baseQuantity").notNull(),
    unitPrice: decimal("unitPrice", { precision: 15, scale: 2 }).notNull(),
    total: decimal("total", { precision: 15, scale: 2 }).notNull(),
    // لقطة فاتورة المورد الأصلية. تبقى unitPrice/total أعلاه بالدينار لتغذية WAVG والدفتر.
    usdUnitPrice: decimal("usdUnitPrice", { precision: 15, scale: 4 }),
    usdTotal: decimal("usdTotal", { precision: 15, scale: 2 }),
    // سعر الوحدة **قبل خصم الفاتورة** (0204) — لقطةُ ورقة المورّد سطراً سطراً. `unitPrice`
    // أعلاه صافٍ (هو ما نَدين به ونُرسمله)، وهذا هو المُعلَن على المستند. `NULL` = بلا خصم
    // (أو أمرٌ سابقٌ للعمود) ⇒ القارئ يسقط على `unitPrice` نفسه.
    listUnitPrice: decimal("listUnitPrice", { precision: 15, scale: 2 }),
    usdListUnitPrice: decimal("usdListUnitPrice", { precision: 15, scale: 4 }),
    receivedBaseQuantity: int("receivedBaseQuantity").default(0),
    // مرتجعات الشراء المرجعية: عدّاد ذري على بند الأمر نفسه. يُقفَل البند عند إنشاء المرتجع
    // ويُزاد داخل المعاملة كي لا تتمكن معاملتان متزامنتان من تجاوز المستلَم.
    returnedBaseQuantity: int("returnedBaseQuantity").default(0).notNull(),
    // receivedNet: مجموع ما قُيِّد فعلياً للبند عبر استلامات متعدّدة. عند الـreceive
    // الذي يُكمل الكمية، يُستعمل (total − receivedNet) كقيمة remainder بالضبط ⇒
    // مجموع AP/PURCHASE يطابق إجمالي الـPO تماماً (لا انجراف 0.01 IQD).
    receivedNet: decimal("receivedNet", { precision: 15, scale: 2 })
      .default("0")
      .notNull(),
    receivedUsd: decimal("receivedUsd", { precision: 15, scale: 2 })
      .default("0")
      .notNull(),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  (table) => ({
    poIdx: index("idx_poi_po").on(table.purchaseOrderId),
    variantIdx: index("idx_poi_variant").on(table.variantId),
  }),
);

export type PurchaseOrderItem = typeof purchaseOrderItems.$inferSelect;

export type InsertPurchaseOrderItem = typeof purchaseOrderItems.$inferInsert;

/** لقطة أمر شراء ثابتة؛ صفّ PO يبقى projection سريعاً ولا يُستعمل كدليل اعتماد. */
export const purchaseOrderRevisions = mysqlTable(
  "purchaseOrderRevisions",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    purchaseOrderId: bigint("purchaseOrderId", { mode: "number" }).notNull().references((): AnyMySqlColumn => purchaseOrders.id),
    revisionNo: int("revisionNo").notNull(),
    baseRevisionId: bigint("baseRevisionId", { mode: "number" }),
    // Expansion 0303 keeps the physical default LEGACY for rolling-deploy compatibility.
    // Governed writers always send NATIVE explicitly; a later cutover may flip the default
    // only after every pre-0303 worker has been drained.
    origin: mysqlEnum("origin", ["NATIVE", "LEGACY"]).default("LEGACY").notNull(),
    supplierId: bigint("supplierId", { mode: "number" }).notNull().references(() => suppliers.id),
    branchId: bigint("branchId", { mode: "number" }).notNull().references(() => branches.id),
    agreedCurrency: mysqlEnum("agreedCurrency", ["IQD", "USD"]).notNull(),
    agreedRate: decimal("agreedRate", { precision: 15, scale: 4 }),
    settlementType: mysqlEnum("settlementType", ["CASH", "CREDIT"]).notNull(),
    expectedDeliveryDate: date("expectedDeliveryDate"),
    subtotal: decimal("subtotal", { precision: 15, scale: 2 }).notNull(),
    taxAmount: decimal("taxAmount", { precision: 15, scale: 2 }).notNull(),
    shippingCost: decimal("shippingCost", { precision: 15, scale: 2 }).notNull(),
    shippingFundingSource: mysqlEnum("shippingFundingSource", ["ACCRUAL", "DRAWER"]).default("ACCRUAL").notNull(),
    shippingFundingShiftId: bigint("shippingFundingShiftId", { mode: "number" }).references(() => shifts.id),
    customsCost: decimal("customsCost", { precision: 15, scale: 2 }).notNull(),
    invoiceDiscount: decimal("invoiceDiscount", { precision: 15, scale: 2 }).notNull(),
    total: decimal("total", { precision: 15, scale: 2 }).notNull(),
    usdTotal: decimal("usdTotal", { precision: 15, scale: 2 }),
    notesSnapshot: text("notesSnapshot"),
    payloadCanonical: mediumtext("payloadCanonical").notNull(),
    payloadHash: char("payloadHash", { length: 64 }).notNull(),
    revisionReason: varchar("revisionReason", { length: 500 }).notNull(),
    // LEGACY backfill must not fabricate an operator; native revisions require an actor in the service.
    createdBy: int("createdBy").references(() => users.id),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  (table) => ({
    orderRevisionUq: unique("uq_po_revision_no").on(table.purchaseOrderId, table.revisionNo),
    orderHashUq: unique("uq_po_revision_hash").on(table.purchaseOrderId, table.payloadHash),
    branchTimeIdx: index("idx_po_revision_branch_time").on(table.branchId, table.createdAt),
    baseRevisionFk: foreignKey({
      name: "fk_po_revision_base",
      columns: [table.baseRevisionId],
      foreignColumns: [table.id],
    }),
    positiveRevision: check("chk_po_revision_number", sql`${table.revisionNo} > 0`),
    nonNegativeAmounts: check("chk_po_revision_amounts", sql`${table.subtotal} >= 0 AND ${table.taxAmount} >= 0 AND ${table.shippingCost} >= 0 AND ${table.customsCost} >= 0 AND ${table.invoiceDiscount} >= 0 AND ${table.total} >= 0`),
    nativeActor: check("chk_po_revision_native_actor", sql`${table.origin} = 'LEGACY' OR ${table.createdBy} IS NOT NULL`),
  }),
);

export const purchaseOrderRevisionItems = mysqlTable(
  "purchaseOrderRevisionItems",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    revisionId: bigint("revisionId", { mode: "number" }).notNull(),
    lineNo: int("lineNo").notNull(),
    variantId: bigint("variantId", { mode: "number" }).notNull().references(() => productVariants.id),
    productUnitId: bigint("productUnitId", { mode: "number" }).references(() => productUnits.id),
    quantity: decimal("quantity", { precision: 15, scale: 3 }).notNull(),
    baseQuantity: int("baseQuantity").notNull(),
    listUnitPrice: decimal("listUnitPrice", { precision: 15, scale: 2 }).notNull(),
    unitPrice: decimal("unitPrice", { precision: 15, scale: 2 }).notNull(),
    lineTotal: decimal("lineTotal", { precision: 15, scale: 2 }).notNull(),
    usdListUnitPrice: decimal("usdListUnitPrice", { precision: 15, scale: 4 }),
    usdUnitPrice: decimal("usdUnitPrice", { precision: 15, scale: 4 }),
    usdLineTotal: decimal("usdLineTotal", { precision: 15, scale: 2 }),
    productNameSnapshot: varchar("productNameSnapshot", { length: 255 }).notNull(),
    variantNameSnapshot: varchar("variantNameSnapshot", { length: 120 }),
    skuSnapshot: varchar("skuSnapshot", { length: 120 }),
    unitNameSnapshot: varchar("unitNameSnapshot", { length: 80 }),
  },
  (table) => ({
    revisionLineUq: unique("uq_po_revision_line").on(table.revisionId, table.lineNo),
    variantIdx: index("idx_po_revision_item_variant").on(table.variantId),
    revisionFk: foreignKey({
      name: "fk_po_revision_item_revision",
      columns: [table.revisionId],
      foreignColumns: [purchaseOrderRevisions.id],
    }).onDelete("cascade"),
    positiveValues: check("chk_po_revision_item_values", sql`${table.lineNo} > 0 AND ${table.quantity} > 0 AND ${table.baseQuantity} > 0 AND ${table.listUnitPrice} >= 0 AND ${table.unitPrice} >= 0 AND ${table.lineTotal} >= 0`),
  }),
);

export const purchaseOrderControlRequests = mysqlTable(
  "purchaseOrderControlRequests",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    requestKey: varchar("requestKey", { length: 120 }).notNull().unique("uq_po_control_request_key"),
    purchaseOrderId: bigint("purchaseOrderId", { mode: "number" }).notNull(),
    revisionId: bigint("revisionId", { mode: "number" }),
    branchId: bigint("branchId", { mode: "number" }).notNull().references(() => branches.id),
    kind: mysqlEnum("kind", ["APPROVE_REVISION", "CANCEL_ORDER", "EMERGENCY_ORDER", "SHORT_CLOSE"]).notNull(),
    baseOrderVersion: int("baseOrderVersion").notNull(),
    payloadHash: char("payloadHash", { length: 64 }).notNull(),
    reason: varchar("reason", { length: 500 }).notNull(),
    status: mysqlEnum("status", ["PENDING", "APPROVED", "REJECTED", "STALE"]).default("PENDING").notNull(),
    pendingGuard: varchar("pendingGuard", { length: 160 }).unique("uq_po_control_pending"),
    requestedBy: int("requestedBy").notNull().references(() => users.id),
    requestedAt: timestamp("requestedAt").defaultNow().notNull(),
    reviewedBy: int("reviewedBy").references(() => users.id),
    reviewedAt: timestamp("reviewedAt"),
    reviewReason: varchar("reviewReason", { length: 500 }),
    appliedAt: timestamp("appliedAt"),
  },
  (table) => ({
    branchStatusIdx: index("idx_po_control_branch_status").on(table.branchId, table.status),
    orderStatusIdx: index("idx_po_control_order_status").on(table.purchaseOrderId, table.status),
    orderFk: foreignKey({
      name: "fk_po_control_order",
      columns: [table.purchaseOrderId],
      foreignColumns: [purchaseOrders.id],
    }),
    revisionFk: foreignKey({
      name: "fk_po_control_revision",
      columns: [table.revisionId],
      foreignColumns: [purchaseOrderRevisions.id],
    }),
    decisionShape: check("chk_po_control_decision", sql`(
      (${table.status} = 'PENDING' AND ${table.reviewedBy} IS NULL AND ${table.reviewedAt} IS NULL AND ${table.appliedAt} IS NULL AND ${table.pendingGuard} IS NOT NULL)
      OR (${table.status} = 'APPROVED' AND ${table.reviewedBy} IS NOT NULL AND ${table.reviewedAt} IS NOT NULL AND ${table.appliedAt} IS NOT NULL AND ${table.pendingGuard} IS NULL)
      OR (${table.status} IN ('REJECTED','STALE') AND ${table.reviewedBy} IS NOT NULL AND ${table.reviewedAt} IS NOT NULL AND ${table.appliedAt} IS NULL AND ${table.pendingGuard} IS NULL)
    )`),
    // `chk_po_control_maker_checker` أُسقط بالهجرة 0336؛ التطبيق يتحقق من المالك
    // النشط قبل السماح بالاعتماد الذاتي، ويبقي الفصل لغيره.
  }),
);

export const purchaseOrderEvents = mysqlTable(
  "purchaseOrderEvents",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    eventKey: varchar("eventKey", { length: 160 }).notNull().unique("uq_po_event_key"),
    purchaseOrderId: bigint("purchaseOrderId", { mode: "number" }).notNull().references(() => purchaseOrders.id),
    revisionId: bigint("revisionId", { mode: "number" }).references(() => purchaseOrderRevisions.id),
    requestId: bigint("requestId", { mode: "number" }).references(() => purchaseOrderControlRequests.id),
    branchId: bigint("branchId", { mode: "number" }).notNull().references(() => branches.id),
    eventType: varchar("eventType", { length: 60 }).notNull(),
    reason: varchar("reason", { length: 500 }),
    actorUserId: int("actorUserId").references(() => users.id),
    payloadCanonical: mediumtext("payloadCanonical").notNull(),
    previousEventHash: char("previousEventHash", { length: 64 }),
    eventHash: char("eventHash", { length: 64 }).notNull().unique("uq_po_event_hash"),
    occurredAt: timestamp("occurredAt").defaultNow().notNull(),
  },
  (table) => ({
    orderTimeIdx: index("idx_po_event_order_time").on(table.purchaseOrderId, table.occurredAt),
    branchTimeIdx: index("idx_po_event_branch_time").on(table.branchId, table.occurredAt),
  }),
);

export const purchaseControlSettings = mysqlTable(
  "purchaseControlSettings",
  {
    branchId: bigint("branchId", { mode: "number" }).primaryKey().references(() => branches.id),
    requireRequisition: boolean("requireRequisition").default(false).notNull(),
    allowEmergencyOrder: boolean("allowEmergencyOrder").default(true).notNull(),
    requireEmergencyApproval: boolean("requireEmergencyApproval").default(true).notNull(),
    priceTolerancePercent: decimal("priceTolerancePercent", { precision: 7, scale: 4 }).default("0").notNull(),
    totalToleranceAmount: decimal("totalToleranceAmount", { precision: 15, scale: 2 }).default("0").notNull(),
    blockUninvoicedReceiptsAtClose: boolean("blockUninvoicedReceiptsAtClose").default(true).notNull(),
    version: int("version").default(1).notNull(),
    updatedBy: int("updatedBy").references(() => users.id),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  (table) => ({
    tolerances: check("chk_purchase_control_tolerances", sql`${table.priceTolerancePercent} >= 0 AND ${table.totalToleranceAmount} >= 0`),
  }),
);

export const purchaseRequisitions = mysqlTable(
  "purchaseRequisitions",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    requisitionNumber: varchar("requisitionNumber", { length: 50 }).notNull().unique("uq_purchase_req_number"),
    branchId: bigint("branchId", { mode: "number" }).notNull().references(() => branches.id),
    neededBy: date("neededBy"),
    purpose: varchar("purpose", { length: 500 }).notNull(),
    costCenter: varchar("costCenter", { length: 120 }),
    priority: mysqlEnum("priority", ["LOW", "NORMAL", "URGENT"]).default("NORMAL").notNull(),
    version: int("version").default(1).notNull(),
    status: mysqlEnum("status", ["DRAFT", "SUBMITTED", "APPROVED", "PARTIALLY_ORDERED", "FULLY_ORDERED", "FULFILLED", "REJECTED", "CANCELLED"]).default("DRAFT").notNull(),
    createdBy: int("createdBy").notNull().references(() => users.id),
    submittedBy: int("submittedBy").references(() => users.id),
    submittedAt: timestamp("submittedAt"),
    approvedBy: int("approvedBy").references(() => users.id),
    approvedAt: timestamp("approvedAt"),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  (table) => ({
    branchStatusIdx: index("idx_purchase_req_branch_status").on(table.branchId, table.status),
    neededIdx: index("idx_purchase_req_needed").on(table.neededBy),
  }),
);

export const purchaseRequisitionItems = mysqlTable(
  "purchaseRequisitionItems",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    requisitionId: bigint("requisitionId", { mode: "number" }).notNull(),
    lineNo: int("lineNo").notNull(),
    variantId: bigint("variantId", { mode: "number" }).notNull().references(() => productVariants.id),
    productUnitId: bigint("productUnitId", { mode: "number" }).references(() => productUnits.id),
    requestedBaseQuantity: int("requestedBaseQuantity").notNull(),
    approvedBaseQuantity: int("approvedBaseQuantity").default(0).notNull(),
    orderedBaseQuantity: int("orderedBaseQuantity").default(0).notNull(),
    receivedBaseQuantity: int("receivedBaseQuantity").default(0).notNull(),
    estimatedUnitPrice: decimal("estimatedUnitPrice", { precision: 15, scale: 2 }),
    preferredSupplierId: bigint("preferredSupplierId", { mode: "number" }).references(() => suppliers.id),
    justification: varchar("justification", { length: 500 }).notNull(),
  },
  (table) => ({
    reqLineUq: unique("uq_purchase_req_line").on(table.requisitionId, table.lineNo),
    variantIdx: index("idx_purchase_req_item_variant").on(table.variantId),
    requisitionFk: foreignKey({
      name: "fk_purchase_req_item_req",
      columns: [table.requisitionId],
      foreignColumns: [purchaseRequisitions.id],
    }).onDelete("cascade"),
    quantityShape: check("chk_purchase_req_item_quantities", sql`${table.requestedBaseQuantity} > 0 AND ${table.approvedBaseQuantity} >= 0 AND ${table.approvedBaseQuantity} <= ${table.requestedBaseQuantity} AND ${table.orderedBaseQuantity} >= 0 AND ${table.orderedBaseQuantity} <= ${table.approvedBaseQuantity} AND ${table.receivedBaseQuantity} >= 0 AND ${table.receivedBaseQuantity} <= ${table.orderedBaseQuantity}`),
  }),
);

export const purchaseRequisitionControlRequests = mysqlTable(
  "purchaseRequisitionControlRequests",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    requestKey: varchar("requestKey", { length: 120 }).notNull().unique("uq_purchase_req_control_request_key"),
    requisitionId: bigint("requisitionId", { mode: "number" }).notNull(),
    branchId: bigint("branchId", { mode: "number" }).notNull().references(() => branches.id),
    kind: mysqlEnum("kind", ["APPROVE", "CANCEL"]).notNull(),
    baseVersion: int("baseVersion").notNull(),
    payload: json("payload").notNull(),
    payloadHash: char("payloadHash", { length: 64 }).notNull(),
    reason: varchar("reason", { length: 500 }).notNull(),
    status: mysqlEnum("status", ["PENDING", "APPROVED", "REJECTED", "STALE"]).default("PENDING").notNull(),
    pendingGuard: varchar("pendingGuard", { length: 160 }).unique("uq_purchase_req_control_pending"),
    requestedBy: int("requestedBy").notNull().references(() => users.id),
    requestedAt: timestamp("requestedAt").defaultNow().notNull(),
    reviewedBy: int("reviewedBy").references(() => users.id),
    reviewedAt: timestamp("reviewedAt"),
    reviewReason: varchar("reviewReason", { length: 500 }),
    appliedAt: timestamp("appliedAt"),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  (table) => ({
    branchStatusIdx: index("idx_purchase_req_control_branch_status").on(table.branchId, table.status),
    requisitionFk: foreignKey({
      name: "fk_purchase_req_control_req",
      columns: [table.requisitionId],
      foreignColumns: [purchaseRequisitions.id],
    }),
    decisionShape: check("chk_purchase_req_control_decision", sql`(
      (${table.status} = 'PENDING' AND ${table.reviewedBy} IS NULL AND ${table.reviewedAt} IS NULL AND ${table.appliedAt} IS NULL AND ${table.pendingGuard} IS NOT NULL)
      OR (${table.status} = 'APPROVED' AND ${table.reviewedBy} IS NOT NULL AND ${table.reviewedAt} IS NOT NULL AND ${table.appliedAt} IS NOT NULL AND ${table.pendingGuard} IS NULL)
      OR (${table.status} IN ('REJECTED','STALE') AND ${table.reviewedBy} IS NOT NULL AND ${table.reviewedAt} IS NOT NULL AND ${table.appliedAt} IS NULL AND ${table.pendingGuard} IS NULL)
    )`),
    // ⭐ قرار المالك (٤/٩/٢٦): توسيع «لا اعتماد ثانٍ بعد المالك» — قيدُ maker-checker
    // السابق (`chk_purchase_req_control_maker_checker`) أُسقط بالهجرة 0334. راجع
    // [[owner-decision-no-second-approval]] والتعليق الموازي على الجداول الستّة
    // الأولى (هجرة 0333).
  }),
);

export const purchaseOrderRequisitionAllocations = mysqlTable(
  "purchaseOrderRequisitionAllocations",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    purchaseOrderRevisionItemId: bigint("purchaseOrderRevisionItemId", { mode: "number" }).notNull(),
    requisitionItemId: bigint("requisitionItemId", { mode: "number" }).notNull(),
    allocatedBaseQuantity: int("allocatedBaseQuantity").notNull(),
  },
  (table) => ({
    pairUq: unique("uq_po_req_allocation_pair").on(table.purchaseOrderRevisionItemId, table.requisitionItemId),
    requisitionIdx: index("idx_po_req_allocation_req").on(table.requisitionItemId),
    revisionItemFk: foreignKey({
      name: "fk_po_req_alloc_revision_item",
      columns: [table.purchaseOrderRevisionItemId],
      foreignColumns: [purchaseOrderRevisionItems.id],
    }),
    requisitionItemFk: foreignKey({
      name: "fk_po_req_alloc_req_item",
      columns: [table.requisitionItemId],
      foreignColumns: [purchaseRequisitionItems.id],
    }),
    positiveQty: check("chk_po_req_allocation_positive", sql`${table.allocatedBaseQuantity} > 0`),
  }),
);

/** إذن استلام مخزني مستقل عن فاتورة المورد؛ POSTED يثبت المخزون مقابل GRNI لا AP. */
export const goodsReceipts = mysqlTable(
  "goodsReceipts",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    receiptNumber: varchar("receiptNumber", { length: 50 })
      .notNull()
      .unique("uq_goods_receipt_number"),
    clientRequestId: varchar("clientRequestId", { length: 120 })
      .notNull()
      .unique("uq_goods_receipt_request"),
    origin: mysqlEnum("origin", ["NATIVE", "LEGACY_AGGREGATE"])
      .default("NATIVE")
      .notNull(),
    purchaseOrderId: bigint("purchaseOrderId", { mode: "number" })
      .notNull()
      .references(() => purchaseOrders.id),
    purchaseOrderRevisionId: bigint("purchaseOrderRevisionId", {
      mode: "number",
    }),
    supplierId: bigint("supplierId", { mode: "number" })
      .notNull()
      .references(() => suppliers.id),
    branchId: bigint("branchId", { mode: "number" })
      .notNull()
      .references(() => branches.id),
    status: mysqlEnum("status", ["POSTED", "PARTIALLY_REVERSED", "REVERSED"])
      .default("POSTED")
      .notNull(),
    version: int("version").default(1).notNull(),
    receivedAt: timestamp("receivedAt").defaultNow().notNull(),
    supplierDeliveryNote: varchar("supplierDeliveryNote", { length: 160 }),
    currency: mysqlEnum("currency", ["IQD", "USD"]).notNull(),
    agreedRate: decimal("agreedRate", { precision: 15, scale: 4 }),
    netAmount: decimal("netAmount", { precision: 15, scale: 2 }).notNull(),
    taxAmount: decimal("taxAmount", { precision: 15, scale: 2 })
      .default("0")
      .notNull(),
    totalAmount: decimal("totalAmount", { precision: 15, scale: 2 }).notNull(),
    usdTotal: decimal("usdTotal", { precision: 15, scale: 2 }),
    notes: varchar("notes", { length: 500 }),
    payloadCanonical: mediumtext("payloadCanonical").notNull(),
    payloadHash: char("payloadHash", { length: 64 }).notNull(),
    createdBy: int("createdBy").references(() => users.id),
    postedBy: int("postedBy").references(() => users.id),
    postedAt: timestamp("postedAt"),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  (table) => ({
    requestHashUq: unique("uq_goods_receipt_request_hash").on(
      table.clientRequestId,
      table.payloadHash,
    ),
    orderDateIdx: index("idx_goods_receipt_order_date").on(
      table.purchaseOrderId,
      table.receivedAt,
    ),
    branchStatusIdx: index("idx_goods_receipt_branch_status").on(
      table.branchId,
      table.status,
    ),
    supplierDateIdx: index("idx_goods_receipt_supplier_date").on(
      table.supplierId,
      table.receivedAt,
    ),
    revisionFk: foreignKey({
      name: "fk_grn_revision",
      columns: [table.purchaseOrderRevisionId],
      foreignColumns: [purchaseOrderRevisions.id],
    }),
    amountShape: check(
      "chk_goods_receipt_amounts",
      sql`${table.netAmount} >= 0 AND ${table.taxAmount} >= 0 AND ${table.totalAmount} = ${table.netAmount} + ${table.taxAmount}`,
    ),
    originRevision: check(
      "chk_goods_receipt_origin_revision",
      sql`${table.origin} = 'LEGACY_AGGREGATE' OR (${table.purchaseOrderRevisionId} IS NOT NULL AND ${table.createdBy} IS NOT NULL)`,
    ),
    postingShape: check(
      "chk_goods_receipt_posting",
      sql`${table.origin} = 'LEGACY_AGGREGATE' OR (${table.postedBy} IS NOT NULL AND ${table.postedAt} IS NOT NULL)`,
    ),
  }),
);

export const goodsReceiptItems = mysqlTable(
  "goodsReceiptItems",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    goodsReceiptId: bigint("goodsReceiptId", { mode: "number" })
      .notNull()
      .references(() => goodsReceipts.id, { onDelete: "cascade" }),
    lineNo: int("lineNo").notNull(),
    purchaseOrderItemId: bigint("purchaseOrderItemId", { mode: "number" })
      .notNull()
      .references(() => purchaseOrderItems.id),
    purchaseOrderRevisionItemId: bigint("purchaseOrderRevisionItemId", {
      mode: "number",
    }),
    variantId: bigint("variantId", { mode: "number" })
      .notNull()
      .references(() => productVariants.id),
    productUnitId: bigint("productUnitId", { mode: "number" }).references(
      () => productUnits.id,
    ),
    receivedBaseQuantity: int("receivedBaseQuantity").notNull(),
    acceptedBaseQuantity: int("acceptedBaseQuantity").notNull(),
    rejectedBaseQuantity: int("rejectedBaseQuantity").default(0).notNull(),
    reversedBaseQuantity: int("reversedBaseQuantity").default(0).notNull(),
    returnedBaseQuantity: int("returnedBaseQuantity").default(0).notNull(),
    rejectionReason: varchar("rejectionReason", { length: 500 }),
    unitCostIqd: decimal("unitCostIqd", { precision: 15, scale: 2 }).notNull(),
    netAmount: decimal("netAmount", { precision: 15, scale: 2 }).notNull(),
    taxAmount: decimal("taxAmount", { precision: 15, scale: 2 })
      .default("0")
      .notNull(),
    totalAmount: decimal("totalAmount", { precision: 15, scale: 2 }).notNull(),
    usdAmount: decimal("usdAmount", { precision: 15, scale: 2 }),
    inventoryMovementId: bigint("inventoryMovementId", { mode: "number" })
      .unique("uq_goods_receipt_inventory_movement")
      .references(() => inventoryMovements.id),
  },
  (table) => ({
    receiptLineUq: unique("uq_goods_receipt_line").on(
      table.goodsReceiptId,
      table.lineNo,
    ),
    receiptOrderItemUq: unique("uq_goods_receipt_order_item").on(
      table.goodsReceiptId,
      table.purchaseOrderItemId,
    ),
    orderItemIdx: index("idx_goods_receipt_item_order").on(
      table.purchaseOrderItemId,
    ),
    revisionItemIdx: index("idx_goods_receipt_item_revision").on(
      table.purchaseOrderRevisionItemId,
    ),
    revisionItemFk: foreignKey({
      name: "fk_grn_item_revision_item",
      columns: [table.purchaseOrderRevisionItemId],
      foreignColumns: [purchaseOrderRevisionItems.id],
    }),
    quantityShape: check(
      "chk_goods_receipt_item_quantities",
      sql`${table.receivedBaseQuantity} > 0 AND ${table.acceptedBaseQuantity} >= 0 AND ${table.rejectedBaseQuantity} >= 0 AND ${table.receivedBaseQuantity} = ${table.acceptedBaseQuantity} + ${table.rejectedBaseQuantity} AND ${table.reversedBaseQuantity} >= 0 AND ${table.returnedBaseQuantity} >= 0 AND ${table.reversedBaseQuantity} + ${table.returnedBaseQuantity} <= ${table.acceptedBaseQuantity}`,
    ),
    amountShape: check(
      "chk_goods_receipt_item_amounts",
      sql`${table.unitCostIqd} >= 0 AND ${table.netAmount} >= 0 AND ${table.taxAmount} >= 0 AND ${table.totalAmount} = ${table.netAmount} + ${table.taxAmount}`,
    ),
  }),
);

/** طلب عكس إذن استلام: صفر أثر حتى اعتماد شخص ثانٍ. */
export const goodsReceiptReversalRequests = mysqlTable(
  "goodsReceiptReversalRequests",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    requestKey: varchar("requestKey", { length: 120 })
      .notNull()
      .unique("uq_grn_reversal_request_key"),
    goodsReceiptId: bigint("goodsReceiptId", { mode: "number" })
      .notNull()
      .references(() => goodsReceipts.id),
    branchId: bigint("branchId", { mode: "number" })
      .notNull()
      .references(() => branches.id),
    baseReceiptVersion: int("baseReceiptVersion").notNull(),
    payloadCanonical: mediumtext("payloadCanonical").notNull(),
    payloadHash: char("payloadHash", { length: 64 }).notNull(),
    reason: varchar("reason", { length: 500 }).notNull(),
    status: mysqlEnum("status", ["PENDING", "APPROVED", "REJECTED", "STALE"])
      .default("PENDING")
      .notNull(),
    pendingGuard: varchar("pendingGuard", { length: 180 }).unique(
      "uq_grn_reversal_pending",
    ),
    requestedBy: int("requestedBy")
      .notNull()
      .references(() => users.id),
    requestedAt: timestamp("requestedAt").defaultNow().notNull(),
    reviewedBy: int("reviewedBy").references(() => users.id),
    reviewedAt: timestamp("reviewedAt"),
    reviewReason: varchar("reviewReason", { length: 500 }),
    decisionKey: varchar("decisionKey", { length: 120 }).unique(
      "uq_grn_reversal_decision_key",
    ),
    decisionHash: char("decisionHash", { length: 64 }),
    appliedAt: timestamp("appliedAt"),
  },
  (table) => ({
    branchStatusIdx: index("idx_grn_reversal_request_branch_status").on(
      table.branchId,
      table.status,
    ),
    receiptStatusIdx: index("idx_grn_reversal_request_receipt_status").on(
      table.goodsReceiptId,
      table.status,
    ),
    decisionShape: check(
      "chk_grn_reversal_request_decision",
      sql`(
        (${table.status} = 'PENDING' AND ${table.pendingGuard} IS NOT NULL AND ${table.reviewedBy} IS NULL AND ${table.reviewedAt} IS NULL AND ${table.decisionKey} IS NULL AND ${table.decisionHash} IS NULL AND ${table.appliedAt} IS NULL)
        OR (${table.status} = 'APPROVED' AND ${table.pendingGuard} IS NULL AND ${table.reviewedBy} IS NOT NULL AND ${table.reviewedAt} IS NOT NULL AND ${table.decisionKey} IS NOT NULL AND ${table.decisionHash} IS NOT NULL AND ${table.appliedAt} IS NOT NULL)
        OR (${table.status} IN ('REJECTED','STALE') AND ${table.pendingGuard} IS NULL AND ${table.reviewedBy} IS NOT NULL AND ${table.reviewedAt} IS NOT NULL AND ${table.decisionKey} IS NOT NULL AND ${table.decisionHash} IS NOT NULL AND ${table.appliedAt} IS NULL)
      )`,
    ),
    // ⭐ قرار المالك (٤/٩/٢٦): توسيع «لا اعتماد ثانٍ بعد المالك» — قيدُ maker-checker
    // السابق (`chk_grn_reversal_request_maker_checker`) أُسقط بالهجرة 0334.
  }),
);

export const goodsReceiptReversalRequestItems = mysqlTable(
  "goodsReceiptReversalRequestItems",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    requestId: bigint("requestId", { mode: "number" })
      .notNull(),
    goodsReceiptItemId: bigint("goodsReceiptItemId", { mode: "number" })
      .notNull(),
    baseQuantity: int("baseQuantity").notNull(),
    reason: varchar("reason", { length: 500 }),
  },
  (table) => ({
    requestItemUq: unique("uq_grn_reversal_request_item").on(
      table.requestId,
      table.goodsReceiptItemId,
    ),
    requestFk: foreignKey({
      name: "fk_grn_rev_req_item_request",
      columns: [table.requestId],
      foreignColumns: [goodsReceiptReversalRequests.id],
    }).onDelete("cascade"),
    receiptItemFk: foreignKey({
      name: "fk_grn_rev_req_item_receipt_item",
      columns: [table.goodsReceiptItemId],
      foreignColumns: [goodsReceiptItems.id],
    }),
    positiveQuantity: check(
      "chk_grn_reversal_request_item_qty",
      sql`${table.baseQuantity} > 0`,
    ),
  }),
);

/** مستند عكس نهائي؛ التصحيح اللاحق بمستند تعويضي جديد لا بتعديل هذا الصف. */
export const goodsReceiptReversals = mysqlTable(
  "goodsReceiptReversals",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    reversalNumber: varchar("reversalNumber", { length: 50 })
      .notNull()
      .unique("uq_grn_reversal_number"),
    requestId: bigint("requestId", { mode: "number" })
      .notNull()
      .unique("uq_grn_reversal_request"),
    goodsReceiptId: bigint("goodsReceiptId", { mode: "number" })
      .notNull()
      .references(() => goodsReceipts.id),
    purchaseOrderId: bigint("purchaseOrderId", { mode: "number" })
      .notNull()
      .references(() => purchaseOrders.id),
    purchaseOrderRevisionId: bigint("purchaseOrderRevisionId", {
      mode: "number",
    })
      .notNull(),
    supplierId: bigint("supplierId", { mode: "number" })
      .notNull()
      .references(() => suppliers.id),
    branchId: bigint("branchId", { mode: "number" })
      .notNull()
      .references(() => branches.id),
    netAmount: decimal("netAmount", { precision: 15, scale: 2 }).notNull(),
    taxAmount: decimal("taxAmount", { precision: 15, scale: 2 })
      .default("0")
      .notNull(),
    totalAmount: decimal("totalAmount", { precision: 15, scale: 2 }).notNull(),
    payloadCanonical: mediumtext("payloadCanonical").notNull(),
    payloadHash: char("payloadHash", { length: 64 })
      .notNull()
      .unique("uq_grn_reversal_hash"),
    reason: varchar("reason", { length: 500 }).notNull(),
    postedBy: int("postedBy")
      .notNull()
      .references(() => users.id),
    postedAt: timestamp("postedAt").defaultNow().notNull(),
  },
  (table) => ({
    receiptDateIdx: index("idx_grn_reversal_receipt_date").on(
      table.goodsReceiptId,
      table.postedAt,
    ),
    requestFk: foreignKey({
      name: "fk_grn_reversal_request",
      columns: [table.requestId],
      foreignColumns: [goodsReceiptReversalRequests.id],
    }),
    revisionFk: foreignKey({
      name: "fk_grn_reversal_revision",
      columns: [table.purchaseOrderRevisionId],
      foreignColumns: [purchaseOrderRevisions.id],
    }),
    amountShape: check(
      "chk_grn_reversal_amounts",
      sql`${table.netAmount} >= 0 AND ${table.taxAmount} >= 0 AND ${table.totalAmount} = ${table.netAmount} + ${table.taxAmount}`,
    ),
  }),
);

export const goodsReceiptReversalItems = mysqlTable(
  "goodsReceiptReversalItems",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    reversalId: bigint("reversalId", { mode: "number" })
      .notNull()
      .references(() => goodsReceiptReversals.id, { onDelete: "cascade" }),
    goodsReceiptItemId: bigint("goodsReceiptItemId", { mode: "number" })
      .notNull(),
    baseQuantity: int("baseQuantity").notNull(),
    netAmount: decimal("netAmount", { precision: 15, scale: 2 }).notNull(),
    taxAmount: decimal("taxAmount", { precision: 15, scale: 2 })
      .default("0")
      .notNull(),
    totalAmount: decimal("totalAmount", { precision: 15, scale: 2 }).notNull(),
    inventoryMovementId: bigint("inventoryMovementId", { mode: "number" })
      .notNull()
      .unique("uq_grn_reversal_inventory_movement"),
  },
  (table) => ({
    reversalItemUq: unique("uq_grn_reversal_item").on(
      table.reversalId,
      table.goodsReceiptItemId,
    ),
    receiptItemFk: foreignKey({
      name: "fk_grn_reversal_item_receipt_item",
      columns: [table.goodsReceiptItemId],
      foreignColumns: [goodsReceiptItems.id],
    }),
    movementFk: foreignKey({
      name: "fk_grn_reversal_item_movement",
      columns: [table.inventoryMovementId],
      foreignColumns: [inventoryMovements.id],
    }),
    shape: check(
      "chk_grn_reversal_item_shape",
      sql`${table.baseQuantity} > 0 AND ${table.netAmount} >= 0 AND ${table.taxAmount} >= 0 AND ${table.totalAmount} = ${table.netAmount} + ${table.taxAmount}`,
    ),
  }),
);

/** روابط القيود تسمح بعدة استلامات/عكوس وتربط الترحيل القديم بقيوده الحقيقية. */
export const goodsReceiptAccountingLinks = mysqlTable(
  "goodsReceiptAccountingLinks",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    linkKey: varchar("linkKey", { length: 160 })
      .notNull()
      .unique("uq_grn_accounting_link_key"),
    goodsReceiptId: bigint("goodsReceiptId", { mode: "number" })
      .notNull()
      .references(() => goodsReceipts.id),
    reversalId: bigint("reversalId", { mode: "number" }),
    accountingEntryId: bigint("accountingEntryId", { mode: "number" })
      .notNull()
      .unique("uq_grn_accounting_entry"),
    linkType: mysqlEnum("linkType", [
      "GRNI_RECOGNITION",
      "GRNI_REVERSAL",
      "LEGACY_PURCHASE",
    ]).notNull(),
    amount: decimal("amount", { precision: 15, scale: 2 }).notNull(),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  (table) => ({
    receiptIdx: index("idx_grn_accounting_receipt").on(table.goodsReceiptId),
    reversalFk: foreignKey({
      name: "fk_grn_accounting_reversal",
      columns: [table.reversalId],
      foreignColumns: [goodsReceiptReversals.id],
    }),
    entryFk: foreignKey({
      name: "fk_grn_accounting_entry",
      columns: [table.accountingEntryId],
      foreignColumns: [accountingEntries.id],
    }),
    shape: check(
      "chk_grn_accounting_link_shape",
      sql`${table.amount} >= 0 AND ((${table.linkType} = 'GRNI_REVERSAL' AND ${table.reversalId} IS NOT NULL) OR (${table.linkType} <> 'GRNI_REVERSAL' AND ${table.reversalId} IS NULL))`,
    ),
  }),
);

/** فاتورة المورد المستقلة: AP لا ينشأ إلا عند POSTED؛ قبلها المطابقة بلا أثر مالي. */
export const supplierInvoices = mysqlTable(
  "supplierInvoices",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    invoiceNumber: varchar("invoiceNumber", { length: 60 })
      .notNull()
      .unique("uq_supplier_invoice_number"),
    clientRequestId: varchar("clientRequestId", { length: 120 })
      .notNull()
      .unique("uq_supplier_invoice_request"),
    origin: mysqlEnum("origin", ["NATIVE", "LEGACY"])
      .default("NATIVE")
      .notNull(),
    /**
     * تصنيف مصدر الالتزام، مستقل عن POSTED: قيد CASH_CLEARING ليس AP صالحاً
     * لسداد جديد، وNULL التاريخي يبقى UNKNOWN حتى معالجة قضية النزاهة.
     */
    liabilityClass: mysqlEnum("liabilityClass", [
      "NATIVE_AP",
      "LEGACY_AP",
      "LEGACY_CASH_CLEARING",
      "LEGACY_UNKNOWN",
    ])
      .default("NATIVE_AP")
      .notNull(),
    /** بوابة إنشاء سداد جديد؛ OPEN فقط هو المؤهل لمسار supplierPayments. */
    paymentGate: mysqlEnum("paymentGate", [
      "OPEN",
      "SETTLED",
      "BLOCKED_CASH_CLEARING",
      "BLOCKED_REVIEW",
    ])
      .default("OPEN")
      .notNull(),
    legacyPurchaseOrderId: bigint("legacyPurchaseOrderId", {
      mode: "number",
    }).references(() => purchaseOrders.id),
    supplierId: bigint("supplierId", { mode: "number" })
      .notNull()
      .references(() => suppliers.id),
    externalInvoiceNumber: varchar("externalInvoiceNumber", { length: 160 }),
    externalNumberNorm: varchar("externalNumberNorm", { length: 160 }),
    branchId: bigint("branchId", { mode: "number" })
      .notNull()
      .references(() => branches.id),
    status: mysqlEnum("status", [
      "DRAFT",
      "ON_HOLD",
      "MATCHED",
      "POSTED",
      "REVERSED",
    ])
      .default("DRAFT")
      .notNull(),
    version: int("version").default(1).notNull(),
    draftState: mysqlEnum("draftState", ["ACTIVE", "VOIDED"])
      .default("ACTIVE")
      .notNull(),
    invoiceDate: date("invoiceDate", { mode: "string" }).notNull(),
    dueDate: date("dueDate", { mode: "string" }),
    currency: mysqlEnum("currency", ["IQD", "USD"]).notNull(),
    agreedRate: decimal("agreedRate", { precision: 15, scale: 4 }),
    subtotal: decimal("subtotal", { precision: 15, scale: 2 }).notNull(),
    taxAmount: decimal("taxAmount", { precision: 15, scale: 2 })
      .default("0")
      .notNull(),
    discountAmount: decimal("discountAmount", { precision: 15, scale: 2 })
      .default("0")
      .notNull(),
    totalAmount: decimal("totalAmount", { precision: 15, scale: 2 }).notNull(),
    /** تسوية إرثية مثبتة حصراً من قيود/إيصالات حتمية؛ ليست دفعة مختلقة. */
    legacySettledAmount: decimal("legacySettledAmount", {
      precision: 15,
      scale: 2,
    })
      .default("0")
      .notNull(),
    legacySettlementEvidenceHash: char("legacySettlementEvidenceHash", {
      length: 64,
    }),
    paymentGateReason: varchar("paymentGateReason", { length: 500 }),
    usdTotal: decimal("usdTotal", { precision: 15, scale: 2 }),
    payloadCanonical: mediumtext("payloadCanonical").notNull(),
    payloadHash: char("payloadHash", { length: 64 }).notNull(),
    evidenceType: mysqlEnum("evidenceType", [
      "DOCUMENT_IMAGE",
      "PDF",
      "EMAIL",
      "EDI",
      "LEGACY_LEDGER",
      "OTHER",
    ]).notNull(),
    evidenceReference: varchar("evidenceReference", { length: 500 }),
    holdReason: varchar("holdReason", { length: 500 }),
    postingEntryId: bigint("postingEntryId", { mode: "number" })
      .unique("uq_supplier_invoice_posting_entry")
      .references(() => accountingEntries.id),
    reversalEntryId: bigint("reversalEntryId", { mode: "number" })
      .unique("uq_supplier_invoice_reversal_entry")
      .references(() => accountingEntries.id),
    createdBy: int("createdBy").references(() => users.id),
    postedBy: int("postedBy").references(() => users.id),
    postedAt: timestamp("postedAt"),
    reversedBy: int("reversedBy").references(() => users.id),
    reversedAt: timestamp("reversedAt"),
    reversalReason: varchar("reversalReason", { length: 500 }),
    voidedBy: int("voidedBy").references(() => users.id),
    voidedAt: timestamp("voidedAt"),
    voidReason: varchar("voidReason", { length: 500 }),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  (table) => ({
    supplierExternalUq: unique("uq_supplier_invoice_external").on(
      table.supplierId,
      table.externalNumberNorm,
    ),
    requestHashUq: unique("uq_supplier_invoice_request_hash").on(
      table.clientRequestId,
      table.payloadHash,
    ),
    branchStatusIdx: index("idx_supplier_invoice_branch_status").on(
      table.branchId,
      table.status,
    ),
    supplierDateIdx: index("idx_supplier_invoice_supplier_date").on(
      table.supplierId,
      table.invoiceDate,
    ),
    paymentGateIdx: index("idx_supplier_invoice_payment_gate").on(
      table.branchId,
      table.paymentGate,
      table.status,
    ),
    amountShape: check(
      "chk_supplier_invoice_amounts",
      sql`${table.subtotal} >= 0 AND ${table.taxAmount} >= 0 AND ${table.discountAmount} >= 0 AND ${table.discountAmount} <= ${table.subtotal} + ${table.taxAmount} AND ${table.totalAmount} = ${table.subtotal} + ${table.taxAmount} - ${table.discountAmount}`,
    ),
    nativeDocument: check(
      "chk_supplier_invoice_native_document",
      sql`${table.origin} = 'LEGACY' OR (${table.externalInvoiceNumber} IS NOT NULL AND CHAR_LENGTH(TRIM(${table.externalInvoiceNumber})) > 0 AND ${table.externalNumberNorm} IS NOT NULL AND CHAR_LENGTH(TRIM(${table.externalNumberNorm})) > 0 AND ${table.createdBy} IS NOT NULL AND ${table.evidenceReference} IS NOT NULL AND CHAR_LENGTH(TRIM(${table.evidenceReference})) > 0)`,
    ),
    lifecycleShape: check(
      "chk_supplier_invoice_lifecycle",
      sql`(
        (${table.status} IN ('DRAFT','ON_HOLD','MATCHED') AND ${table.postingEntryId} IS NULL AND ${table.postedAt} IS NULL AND ${table.reversalEntryId} IS NULL AND ${table.reversedAt} IS NULL)
        OR (${table.status} = 'POSTED' AND (${table.origin} = 'LEGACY' OR (${table.postingEntryId} IS NOT NULL AND ${table.postedBy} IS NOT NULL AND ${table.postedAt} IS NOT NULL)) AND ${table.reversalEntryId} IS NULL AND ${table.reversedAt} IS NULL)
        OR (${table.status} = 'REVERSED' AND ${table.postingEntryId} IS NOT NULL AND ${table.postedAt} IS NOT NULL AND ${table.reversalEntryId} IS NOT NULL AND ${table.reversedBy} IS NOT NULL AND ${table.reversedAt} IS NOT NULL AND ${table.reversalReason} IS NOT NULL)
      )`,
    ),
    legacyLiabilityShape: check(
      "chk_supplier_invoice_legacy_liability",
      sql`(
        (${table.origin} = 'NATIVE' AND ${table.liabilityClass} = 'NATIVE_AP' AND ${table.paymentGate} IN ('OPEN','SETTLED') AND ${table.legacyPurchaseOrderId} IS NULL AND ${table.legacySettledAmount} = 0 AND ${table.legacySettlementEvidenceHash} IS NULL)
        OR (${table.origin} = 'LEGACY' AND ${table.liabilityClass} <> 'NATIVE_AP' AND ${table.legacyPurchaseOrderId} IS NOT NULL AND ${table.legacySettlementEvidenceHash} IS NOT NULL
          AND ((${table.liabilityClass} = 'LEGACY_CASH_CLEARING' AND ${table.paymentGate} = 'BLOCKED_CASH_CLEARING' AND ${table.legacySettledAmount} = 0)
            OR (${table.liabilityClass} = 'LEGACY_UNKNOWN' AND ${table.paymentGate} = 'BLOCKED_REVIEW' AND ${table.legacySettledAmount} = 0)
            OR (${table.liabilityClass} = 'LEGACY_AP' AND ${table.paymentGate} IN ('OPEN','SETTLED','BLOCKED_REVIEW'))))
      ) AND ${table.legacySettledAmount} >= 0 AND ${table.legacySettledAmount} <= ${table.totalAmount}`,
    ),
    draftStateShape: check(
      "chk_supplier_invoice_draft_state",
      sql`(
        (${table.draftState} = 'ACTIVE' AND ${table.voidedBy} IS NULL AND ${table.voidedAt} IS NULL AND ${table.voidReason} IS NULL)
        OR (${table.draftState} = 'VOIDED' AND ${table.status} = 'DRAFT' AND ${table.voidedBy} IS NOT NULL AND ${table.voidedAt} IS NOT NULL AND ${table.voidReason} IS NOT NULL AND CHAR_LENGTH(TRIM(${table.voidReason})) >= 3)
      )`,
    ),
  }),
);

/** سجل append-only لكل تعديل أو إلغاء لمسودة فاتورة مورد. */
export const supplierInvoiceDraftRevisions = mysqlTable(
  "supplierInvoiceDraftRevisions",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    supplierInvoiceId: bigint("supplierInvoiceId", { mode: "number" })
      .notNull(),
    revisionNo: int("revisionNo").notNull(),
    action: mysqlEnum("action", ["UPDATE_DRAFT", "VOID_DRAFT"]).notNull(),
    requestKey: varchar("requestKey", { length: 120 }).notNull(),
    requestPayloadHash: char("requestPayloadHash", { length: 64 }).notNull(),
    baseVersion: int("baseVersion").notNull(),
    resultVersion: int("resultVersion").notNull(),
    beforeCanonical: mediumtext("beforeCanonical").notNull(),
    beforeHash: char("beforeHash", { length: 64 }).notNull(),
    afterCanonical: mediumtext("afterCanonical").notNull(),
    afterHash: char("afterHash", { length: 64 }).notNull(),
    reason: varchar("reason", { length: 500 }).notNull(),
    actedBy: int("actedBy").notNull().references(() => users.id),
    actedAt: timestamp("actedAt").defaultNow().notNull(),
  },
  (table) => ({
    revisionNoUq: unique("uq_supplier_invoice_draft_revision_no").on(
      table.supplierInvoiceId,
      table.revisionNo,
    ),
    versionUq: unique("uq_supplier_invoice_draft_revision_version").on(
      table.supplierInvoiceId,
      table.resultVersion,
    ),
    requestKeyUq: unique("uq_supplier_invoice_draft_request_key").on(
      table.requestKey,
    ),
    actorIdx: index("idx_supplier_invoice_draft_revision_actor").on(
      table.actedBy,
      table.actedAt,
    ),
    invoiceFk: foreignKey({
      name: "fk_supplier_invoice_draft_revision_invoice",
      columns: [table.supplierInvoiceId],
      foreignColumns: [supplierInvoices.id],
    }),
    shape: check(
      "chk_supplier_invoice_draft_revision_shape",
      sql`${table.revisionNo} > 0 AND ${table.baseVersion} > 0 AND ${table.resultVersion} = ${table.baseVersion} + 1 AND CHAR_LENGTH(TRIM(${table.reason})) >= 3`,
    ),
  }),
);

export const supplierInvoiceLines = mysqlTable(
  "supplierInvoiceLines",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    supplierInvoiceId: bigint("supplierInvoiceId", { mode: "number" })
      .notNull()
      .references(() => supplierInvoices.id, { onDelete: "cascade" }),
    lineNo: int("lineNo").notNull(),
    purchaseOrderRevisionItemId: bigint("purchaseOrderRevisionItemId", {
      mode: "number",
    }),
    variantId: bigint("variantId", { mode: "number" }).references(
      () => productVariants.id,
    ),
    description: varchar("description", { length: 500 }).notNull(),
    invoicedBaseQuantity: int("invoicedBaseQuantity").notNull(),
    unitPriceIqd: decimal("unitPriceIqd", { precision: 15, scale: 2 }).notNull(),
    netAmount: decimal("netAmount", { precision: 15, scale: 2 }).notNull(),
    taxAmount: decimal("taxAmount", { precision: 15, scale: 2 })
      .default("0")
      .notNull(),
    totalAmount: decimal("totalAmount", { precision: 15, scale: 2 }).notNull(),
    usdUnitPrice: decimal("usdUnitPrice", { precision: 15, scale: 4 }),
    usdTotal: decimal("usdTotal", { precision: 15, scale: 2 }),
  },
  (table) => ({
    invoiceLineUq: unique("uq_supplier_invoice_line").on(
      table.supplierInvoiceId,
      table.lineNo,
    ),
    revisionItemIdx: index("idx_supplier_invoice_line_revision").on(
      table.purchaseOrderRevisionItemId,
    ),
    revisionItemFk: foreignKey({
      name: "fk_supplier_invoice_line_revision",
      columns: [table.purchaseOrderRevisionItemId],
      foreignColumns: [purchaseOrderRevisionItems.id],
    }),
    shape: check(
      "chk_supplier_invoice_line_shape",
      sql`${table.lineNo} > 0 AND ${table.invoicedBaseQuantity} > 0 AND ${table.unitPriceIqd} >= 0 AND ${table.netAmount} >= 0 AND ${table.taxAmount} >= 0 AND ${table.totalAmount} = ${table.netAmount} + ${table.taxAmount}`,
    ),
  }),
);

/** نتيجة مطابقة محفوظة بلقطة حدودها؛ تغيير الإعدادات لا يغيّر حكم تشغيل قديم. */
export const supplierInvoiceMatchRuns = mysqlTable(
  "supplierInvoiceMatchRuns",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    matchKey: varchar("matchKey", { length: 160 })
      .notNull()
      .unique("uq_supplier_invoice_match_key"),
    supplierInvoiceId: bigint("supplierInvoiceId", { mode: "number" })
      .notNull(),
    supplierId: bigint("supplierId", { mode: "number" })
      .notNull()
      .references(() => suppliers.id),
    branchId: bigint("branchId", { mode: "number" })
      .notNull()
      .references(() => branches.id),
    runNo: int("runNo").notNull(),
    outcome: mysqlEnum("outcome", ["EXACT", "WITHIN_TOLERANCE", "HOLD"]).notNull(),
    policyVersion: int("policyVersion").notNull(),
    policySnapshot: mediumtext("policySnapshot").notNull(),
    policyHash: char("policyHash", { length: 64 }).notNull(),
    poRevisionSetHash: char("poRevisionSetHash", { length: 64 }).notNull(),
    goodsReceiptSetHash: char("goodsReceiptSetHash", { length: 64 }).notNull(),
    invoiceHash: char("invoiceHash", { length: 64 }).notNull(),
    priceTolerancePercent: decimal("priceTolerancePercent", {
      precision: 7,
      scale: 4,
    }).notNull(),
    quantityToleranceBase: int("quantityToleranceBase").default(0).notNull(),
    totalToleranceAmount: decimal("totalToleranceAmount", {
      precision: 15,
      scale: 2,
    }).notNull(),
    orderedBaseQuantity: int("orderedBaseQuantity").notNull(),
    receivedBaseQuantity: int("receivedBaseQuantity").notNull(),
    invoicedBaseQuantity: int("invoicedBaseQuantity").notNull(),
    poTotal: decimal("poTotal", { precision: 15, scale: 2 }).notNull(),
    grnTotal: decimal("grnTotal", { precision: 15, scale: 2 }).notNull(),
    invoiceTotal: decimal("invoiceTotal", { precision: 15, scale: 2 }).notNull(),
    quantityVarianceBase: int("quantityVarianceBase").notNull(),
    priceVarianceAmount: decimal("priceVarianceAmount", {
      precision: 15,
      scale: 2,
    }).notNull(),
    totalVarianceAmount: decimal("totalVarianceAmount", {
      precision: 15,
      scale: 2,
    }).notNull(),
    outcomeReason: varchar("outcomeReason", { length: 500 }),
    holdCodes: json("holdCodes").notNull(),
    evidenceSnapshot: mediumtext("evidenceSnapshot").notNull(),
    evidenceHash: char("evidenceHash", { length: 64 }).notNull(),
    performedBy: int("performedBy")
      .notNull()
      .references(() => users.id),
    performedAt: timestamp("performedAt").defaultNow().notNull(),
  },
  (table) => ({
    invoiceRunUq: unique("uq_supplier_invoice_match_run").on(
      table.supplierInvoiceId,
      table.runNo,
    ),
    invoiceEvidenceUq: unique("uq_supplier_invoice_match_evidence").on(
      table.supplierInvoiceId,
      table.evidenceHash,
    ),
    invoiceDateIdx: index("idx_supplier_invoice_match_date").on(
      table.supplierInvoiceId,
      table.performedAt,
    ),
    branchOutcomeIdx: index("idx_supplier_invoice_match_branch_outcome").on(
      table.branchId,
      table.outcome,
    ),
    invoiceFk: foreignKey({
      name: "fk_supplier_match_invoice",
      columns: [table.supplierInvoiceId],
      foreignColumns: [supplierInvoices.id],
    }),
    toleranceShape: check(
      "chk_supplier_invoice_match_tolerances",
      sql`${table.runNo} > 0 AND ${table.policyVersion} > 0 AND ${table.priceTolerancePercent} >= 0 AND ${table.quantityToleranceBase} >= 0 AND ${table.totalToleranceAmount} >= 0 AND ${table.orderedBaseQuantity} >= 0 AND ${table.receivedBaseQuantity} >= 0 AND ${table.invoicedBaseQuantity} >= 0`,
    ),
  }),
);

export const supplierInvoiceMatchAllocations = mysqlTable(
  "supplierInvoiceMatchAllocations",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    matchRunId: bigint("matchRunId", { mode: "number" })
      .notNull(),
    supplierInvoiceLineId: bigint("supplierInvoiceLineId", { mode: "number" })
      .notNull(),
    purchaseOrderRevisionItemId: bigint("purchaseOrderRevisionItemId", {
      mode: "number",
    })
      .notNull(),
    goodsReceiptItemId: bigint("goodsReceiptItemId", { mode: "number" })
      .notNull(),
    matchedBaseQuantity: int("matchedBaseQuantity").notNull(),
    poUnitPriceIqd: decimal("poUnitPriceIqd", { precision: 15, scale: 2 }).notNull(),
    grnUnitCostIqd: decimal("grnUnitCostIqd", { precision: 15, scale: 2 }).notNull(),
    invoiceUnitPriceIqd: decimal("invoiceUnitPriceIqd", {
      precision: 15,
      scale: 2,
    }).notNull(),
    quantityVarianceBase: int("quantityVarianceBase").notNull(),
    priceVarianceAmount: decimal("priceVarianceAmount", {
      precision: 15,
      scale: 2,
    }).notNull(),
    matchedAmount: decimal("matchedAmount", { precision: 15, scale: 2 }).notNull(),
  },
  (table) => ({
    allocationUq: unique("uq_supplier_invoice_match_allocation").on(
      table.matchRunId,
      table.supplierInvoiceLineId,
      table.goodsReceiptItemId,
    ),
    receiptItemIdx: index("idx_supplier_invoice_match_grn_item").on(
      table.goodsReceiptItemId,
    ),
    runFk: foreignKey({
      name: "fk_supplier_match_alloc_run",
      columns: [table.matchRunId],
      foreignColumns: [supplierInvoiceMatchRuns.id],
    }).onDelete("cascade"),
    invoiceLineFk: foreignKey({
      name: "fk_supplier_match_alloc_invoice_line",
      columns: [table.supplierInvoiceLineId],
      foreignColumns: [supplierInvoiceLines.id],
    }),
    revisionItemFk: foreignKey({
      name: "fk_supplier_match_alloc_revision_item",
      columns: [table.purchaseOrderRevisionItemId],
      foreignColumns: [purchaseOrderRevisionItems.id],
    }),
    receiptItemFk: foreignKey({
      name: "fk_supplier_match_alloc_grn_item",
      columns: [table.goodsReceiptItemId],
      foreignColumns: [goodsReceiptItems.id],
    }),
    shape: check(
      "chk_supplier_invoice_match_allocation_shape",
      sql`${table.matchedBaseQuantity} > 0 AND ${table.poUnitPriceIqd} >= 0 AND ${table.grnUnitCostIqd} >= 0 AND ${table.invoiceUnitPriceIqd} >= 0 AND ${table.matchedAmount} >= 0`,
    ),
  }),
);

/** اعتماد الترحيل أو العكس مع SOD وبصمة قرار؛ HOLD صلب ولا يملك نوع تجاوز. */
export const supplierInvoiceApprovalRequests = mysqlTable(
  "supplierInvoiceApprovalRequests",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    requestKey: varchar("requestKey", { length: 120 })
      .notNull()
      .unique("uq_supplier_invoice_approval_request"),
    supplierInvoiceId: bigint("supplierInvoiceId", { mode: "number" })
      .notNull(),
    matchRunId: bigint("matchRunId", { mode: "number" }),
    branchId: bigint("branchId", { mode: "number" })
      .notNull()
      .references(() => branches.id),
    kind: mysqlEnum("kind", ["POST_INVOICE", "REVERSE_INVOICE"]).notNull(),
    baseInvoiceVersion: int("baseInvoiceVersion").notNull(),
    payloadCanonical: mediumtext("payloadCanonical").notNull(),
    payloadHash: char("payloadHash", { length: 64 }).notNull(),
    reason: varchar("reason", { length: 500 }).notNull(),
    evidenceType: mysqlEnum("evidenceType", [
      "DOCUMENT_IMAGE",
      "PDF",
      "EMAIL",
      "SIGNED_APPROVAL",
      "OTHER",
    ]),
    evidenceReference: varchar("evidenceReference", { length: 500 }),
    status: mysqlEnum("status", ["PENDING", "APPROVED", "REJECTED", "STALE"])
      .default("PENDING")
      .notNull(),
    pendingGuard: varchar("pendingGuard", { length: 180 }).unique(
      "uq_supplier_invoice_approval_pending",
    ),
    requestedBy: int("requestedBy")
      .notNull()
      .references(() => users.id),
    requestedAt: timestamp("requestedAt").defaultNow().notNull(),
    reviewedBy: int("reviewedBy").references(() => users.id),
    reviewedAt: timestamp("reviewedAt"),
    reviewReason: varchar("reviewReason", { length: 500 }),
    decisionKey: varchar("decisionKey", { length: 120 }).unique(
      "uq_supplier_invoice_approval_decision",
    ),
    decisionHash: char("decisionHash", { length: 64 }),
    appliedAt: timestamp("appliedAt"),
  },
  (table) => ({
    branchStatusIdx: index("idx_supplier_invoice_approval_branch_status").on(
      table.branchId,
      table.status,
    ),
    invoiceStatusIdx: index("idx_supplier_invoice_approval_invoice_status").on(
      table.supplierInvoiceId,
      table.status,
    ),
    invoiceFk: foreignKey({
      name: "fk_supplier_invoice_approval_invoice",
      columns: [table.supplierInvoiceId],
      foreignColumns: [supplierInvoices.id],
    }),
    matchRunFk: foreignKey({
      name: "fk_supplier_invoice_approval_match",
      columns: [table.matchRunId],
      foreignColumns: [supplierInvoiceMatchRuns.id],
    }),
    decisionShape: check(
      "chk_supplier_invoice_approval_decision",
      sql`(
        (${table.status} = 'PENDING' AND ${table.pendingGuard} IS NOT NULL AND ${table.reviewedBy} IS NULL AND ${table.reviewedAt} IS NULL AND ${table.decisionKey} IS NULL AND ${table.decisionHash} IS NULL AND ${table.appliedAt} IS NULL)
        OR (${table.status} = 'APPROVED' AND ${table.pendingGuard} IS NULL AND ${table.reviewedBy} IS NOT NULL AND ${table.reviewedAt} IS NOT NULL AND ${table.decisionKey} IS NOT NULL AND ${table.decisionHash} IS NOT NULL AND ${table.appliedAt} IS NOT NULL)
        OR (${table.status} IN ('REJECTED','STALE') AND ${table.pendingGuard} IS NULL AND ${table.reviewedBy} IS NOT NULL AND ${table.reviewedAt} IS NOT NULL AND ${table.decisionKey} IS NOT NULL AND ${table.decisionHash} IS NOT NULL AND ${table.appliedAt} IS NULL)
      )`,
    ),
    // ⭐ قرار المالك (٤/٩/٢٦): توسيع «لا اعتماد ثانٍ بعد المالك» — قيدُ maker-checker
    // السابق (`chk_supplier_invoice_approval_maker_checker`) أُسقط بالهجرة 0334.
  }),
);

/** مستند مرتجع شراء مستقلّ؛ لا نستخدم قيد الدفتر أو أمر الشراء كهوية للمرتجع. */
export const purchaseReturns = mysqlTable(
  "purchaseReturns",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    returnNumber: varchar("returnNumber", { length: 50 }).notNull().unique(),
    clientRequestId: varchar("clientRequestId", { length: 80 })
      .notNull()
      .unique(),
    origin: mysqlEnum("origin", ["NATIVE", "LEGACY", "OWNER_EXCEPTION"])
      .default("NATIVE")
      .notNull(),
    status: mysqlEnum("status", [
      "POSTED",
      "PARTIALLY_REVERSED",
      "REVERSED",
    ])
      .default("POSTED")
      .notNull(),
    version: int("version").default(1).notNull(),
    requestId: bigint("requestId", { mode: "number" })
      .unique("uq_purchase_return_request")
      .references((): AnyMySqlColumn => purchaseReturnRequests.id),
    supplierInvoiceId: bigint("supplierInvoiceId", { mode: "number" }),
    matchRunId: bigint("matchRunId", { mode: "number" }).references(
      () => supplierInvoiceMatchRuns.id,
    ),
    purchaseOrderId: bigint("purchaseOrderId", { mode: "number" })
      .references(() => purchaseOrders.id),
    supplierId: bigint("supplierId", { mode: "number" })
      .notNull()
      .references(() => suppliers.id),
    branchId: bigint("branchId", { mode: "number" })
      .notNull()
      .references(() => branches.id),
    accountingEntryId: bigint("accountingEntryId", { mode: "number" })
      .unique()
      .references(() => accountingEntries.id, { onDelete: "set null" }),
    cashRefundReceiptId: bigint("cashRefundReceiptId", { mode: "number" })
      .unique("uq_purchase_return_cash_receipt")
      .references(() => receipts.id),
    settlement: mysqlEnum("settlement", ["CREDIT", "CASH"])
      .default("CREDIT")
      .notNull(),
    paymentMethod: mysqlEnum("paymentMethod", [
      "CASH",
      "CARD",
      "CHECK",
      "TRANSFER",
      "WALLET",
    ])
      .default("CASH")
      .notNull(),
    netAmount: decimal("netAmount", { precision: 15, scale: 2 }).notNull(),
    taxAmount: decimal("taxAmount", { precision: 15, scale: 2 })
      .default("0")
      .notNull(),
    totalAmount: decimal("totalAmount", { precision: 15, scale: 2 }).notNull(),
    cashRefundAmount: decimal("cashRefundAmount", { precision: 15, scale: 2 })
      .default("0")
      .notNull(),
    creditOffsetAmount: decimal("creditOffsetAmount", {
      precision: 15,
      scale: 2,
    })
      .default("0")
      .notNull(),
    reason: varchar("reason", { length: 500 }),
    payloadCanonical: mediumtext("payloadCanonical"),
    payloadHash: char("payloadHash", { length: 64 }),
    executionEvidence: json("executionEvidence"),
    executionEvidenceHash: char("executionEvidenceHash", { length: 64 }),
    evidenceType: mysqlEnum("evidenceType", [
      "RETURN_NOTE",
      "SUPPLIER_ACKNOWLEDGEMENT",
      "DOCUMENT_IMAGE",
      "PDF",
      "EMAIL",
      "OTHER",
      "LEGACY_LEDGER",
    ]),
    evidenceReference: varchar("evidenceReference", { length: 500 }),
    postedBy: int("postedBy").references(() => users.id),
    postedAt: timestamp("postedAt"),
    createdBy: int("createdBy").references(() => users.id, {
      onDelete: "set null",
    }),
    createdByNameSnapshot: varchar("createdByNameSnapshot", {
      length: 255,
    }).notNull(),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  (table) => ({
    poIdx: index("idx_purchase_returns_po").on(table.purchaseOrderId),
    supplierDateIdx: index("idx_purchase_returns_supplier_date").on(
      table.supplierId,
      table.createdAt,
    ),
    branchDateIdx: index("idx_purchase_returns_branch_date").on(
      table.branchId,
      table.createdAt,
    ),
    invoiceStatusIdx: index("idx_purchase_return_invoice_status").on(
      table.supplierInvoiceId,
      table.status,
    ),
    nativeSourceShape: check(
      "chk_purchase_return_native_source",
      sql`(${table.origin} = 'LEGACY' AND ${table.purchaseOrderId} IS NOT NULL) OR (${table.origin} = 'NATIVE' AND ${table.purchaseOrderId} IS NOT NULL AND ${table.requestId} IS NOT NULL AND ${table.supplierInvoiceId} IS NOT NULL AND ${table.matchRunId} IS NOT NULL AND ${table.payloadCanonical} IS NOT NULL AND ${table.payloadHash} IS NOT NULL AND ${table.evidenceType} IS NOT NULL AND ${table.evidenceReference} IS NOT NULL AND ${table.postedBy} IS NOT NULL AND ${table.postedAt} IS NOT NULL) OR (${table.origin} = 'OWNER_EXCEPTION' AND ${table.purchaseOrderId} IS NULL AND ${table.supplierInvoiceId} IS NULL AND ${table.matchRunId} IS NULL AND ${table.requestId} IS NOT NULL AND ${table.payloadCanonical} IS NOT NULL AND ${table.payloadHash} IS NOT NULL AND ${table.evidenceType} IS NOT NULL AND ${table.evidenceReference} IS NOT NULL AND ${table.postedBy} IS NOT NULL AND ${table.postedAt} IS NOT NULL)`,
    ),
    // 0416 triggers require execution proof when an exception receives its real entry.
    // MySQL forbids CHECKs on accountingEntryId because its FK uses ON DELETE SET NULL.
    executionEvidenceShape: check(
      "chk_purchase_return_execution_evidence",
      sql`(${table.executionEvidence} IS NULL AND ${table.executionEvidenceHash} IS NULL) OR (${table.executionEvidence} IS NOT NULL AND ${table.executionEvidenceHash} IS NOT NULL AND JSON_TYPE(${table.executionEvidence}) = 'OBJECT' AND COALESCE(JSON_EXTRACT(${table.executionEvidence}, '$.version') = 1, FALSE) AND REGEXP_LIKE(${table.executionEvidenceHash}, '^[0-9a-f]{64}$', 'c'))`,
    ),
    amountShape: check(
      "chk_purchase_return_amounts",
      sql`${table.netAmount} >= 0 AND ${table.taxAmount} >= 0 AND ${table.totalAmount} = ${table.netAmount} + ${table.taxAmount} AND ${table.cashRefundAmount} >= 0 AND ${table.creditOffsetAmount} >= 0 AND ${table.cashRefundAmount} + ${table.creditOffsetAmount} = ${table.totalAmount}`,
    ),
    cashReceiptShape: check(
      "chk_purchase_return_cash_receipt",
      sql`${table.origin} = 'LEGACY' OR ((${table.cashRefundAmount} = 0 AND ${table.cashRefundReceiptId} IS NULL) OR (${table.cashRefundAmount} > 0 AND ${table.cashRefundReceiptId} IS NOT NULL))`,
    ),
  }),
);

export const purchaseReturnItems = mysqlTable(
  "purchaseReturnItems",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    purchaseReturnId: bigint("purchaseReturnId", { mode: "number" })
      .notNull()
      .references(() => purchaseReturns.id, { onDelete: "cascade" }),
    purchaseOrderItemId: bigint("purchaseOrderItemId", { mode: "number" })
      .references(() => purchaseOrderItems.id),
    supplierInvoiceLineId: bigint("supplierInvoiceLineId", {
      mode: "number",
    }),
    goodsReceiptItemId: bigint("goodsReceiptItemId", { mode: "number" }).references(
      () => goodsReceiptItems.id,
    ),
    matchAllocationId: bigint("matchAllocationId", { mode: "number" }),
    variantId: bigint("variantId", { mode: "number" })
      .notNull()
      .references(() => productVariants.id),
    productUnitId: bigint("productUnitId", { mode: "number" }).references(
      () => productUnits.id,
    ),
    quantity: decimal("quantity", { precision: 15, scale: 3 }).notNull(),
    baseQuantity: int("baseQuantity").notNull(),
    unitPrice: decimal("unitPrice", { precision: 15, scale: 2 }).notNull(),
    lineTotal: decimal("lineTotal", { precision: 15, scale: 2 }).notNull(),
    inventoryMovementId: bigint("inventoryMovementId", { mode: "number" })
      .unique("uq_purchase_return_inventory_movement")
      .references(() => inventoryMovements.id),
    valuationEvidence: json("valuationEvidence"),
    valuationEvidenceHash: char("valuationEvidenceHash", { length: 64 }),
    productNameSnapshot: varchar("productNameSnapshot", {
      length: 255,
    }).notNull(),
    variantNameSnapshot: varchar("variantNameSnapshot", { length: 120 }),
    unitNameSnapshot: varchar("unitNameSnapshot", { length: 80 }),
  },
  (table) => ({
    returnIdx: index("idx_purchase_return_items_return").on(
      table.purchaseReturnId,
    ),
    poItemIdx: index("idx_purchase_return_items_po_item").on(
      table.purchaseOrderItemId,
    ),
    sourceIdx: index("idx_purchase_return_item_source").on(
      table.supplierInvoiceLineId,
      table.goodsReceiptItemId,
    ),
    invoiceLineFk: foreignKey({
      name: "fk_pri_invoice_line",
      columns: [table.supplierInvoiceLineId],
      foreignColumns: [supplierInvoiceLines.id],
    }),
    matchAllocationFk: foreignKey({
      name: "fk_pri_match_alloc",
      columns: [table.matchAllocationId],
      foreignColumns: [supplierInvoiceMatchAllocations.id],
    }),
    sourceShape: check(
      "chk_purchase_return_item_source",
      sql`(${table.supplierInvoiceLineId} IS NULL AND ${table.goodsReceiptItemId} IS NULL AND ${table.matchAllocationId} IS NULL) OR (${table.supplierInvoiceLineId} IS NOT NULL AND ${table.goodsReceiptItemId} IS NOT NULL AND ${table.matchAllocationId} IS NOT NULL)`,
    ),
    valuationEvidenceShape: check(
      "chk_purchase_return_item_valuation",
      sql`(${table.valuationEvidence} IS NULL AND ${table.valuationEvidenceHash} IS NULL) OR (${table.valuationEvidence} IS NOT NULL AND ${table.valuationEvidenceHash} IS NOT NULL AND JSON_TYPE(${table.valuationEvidence}) = 'OBJECT' AND COALESCE(JSON_EXTRACT(${table.valuationEvidence}, '$.version') = 1 AND JSON_UNQUOTE(JSON_EXTRACT(${table.valuationEvidence}, '$.basis')) = 'LOCKED_WAVG', FALSE) AND REGEXP_LIKE(${table.valuationEvidenceHash}, '^[0-9a-f]{64}$', 'c'))`,
    ),
    amountShape: check(
      "chk_purchase_return_item_amounts",
      sql`${table.quantity} > 0 AND ${table.baseQuantity} > 0 AND ${table.unitPrice} >= 0 AND ${table.lineTotal} >= 0`,
    ),
  }),
);

/**
 * طلب مرتجع شراء محكوم. إنشاء الطلب صفر أثر: لا مخزون ولا AP ولا نقد حتى قرار
 * مراجع ثانٍ على نفس نسخة فاتورة المورد وبصمة المصادر الثلاثية.
 */
export const purchaseReturnRequests = mysqlTable(
  "purchaseReturnRequests",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    requestKey: varchar("requestKey", { length: 120 })
      .notNull()
      .unique("uq_purchase_return_request_key"),
    sourceKind: mysqlEnum("sourceKind", ["SOURCE_BOUND", "OWNER_EXCEPTION"])
      .default("SOURCE_BOUND")
      .notNull(),
    exceptionEvidenceKey: char("exceptionEvidenceKey", { length: 64 })
      .unique("uq_purchase_return_exception_evidence"),
    supplierInvoiceId: bigint("supplierInvoiceId", { mode: "number" }),
    matchRunId: bigint("matchRunId", { mode: "number" })
      .references(() => supplierInvoiceMatchRuns.id),
    purchaseOrderId: bigint("purchaseOrderId", { mode: "number" })
      .references(() => purchaseOrders.id),
    supplierId: bigint("supplierId", { mode: "number" })
      .notNull()
      .references(() => suppliers.id),
    branchId: bigint("branchId", { mode: "number" })
      .notNull()
      .references(() => branches.id),
    baseInvoiceVersion: int("baseInvoiceVersion"),
    settlement: mysqlEnum("settlement", ["CREDIT", "CASH"])
      .default("CREDIT")
      .notNull(),
    paymentMethod: mysqlEnum("paymentMethod", [
      "CASH",
      "CARD",
      "TRANSFER",
      "WALLET",
    ])
      .default("CASH")
      .notNull(),
    requestedNetAmount: decimal("requestedNetAmount", {
      precision: 15,
      scale: 2,
    }).notNull(),
    requestedTaxAmount: decimal("requestedTaxAmount", {
      precision: 15,
      scale: 2,
    })
      .default("0")
      .notNull(),
    requestedTotalAmount: decimal("requestedTotalAmount", {
      precision: 15,
      scale: 2,
    }).notNull(),
    payloadCanonical: mediumtext("payloadCanonical").notNull(),
    payloadHash: char("payloadHash", { length: 64 }).notNull(),
    evidenceType: mysqlEnum("evidenceType", [
      "RETURN_NOTE",
      "SUPPLIER_ACKNOWLEDGEMENT",
      "DOCUMENT_IMAGE",
      "PDF",
      "EMAIL",
      "OTHER",
    ]).notNull(),
    evidenceReference: varchar("evidenceReference", { length: 500 }).notNull(),
    evidenceHash: char("evidenceHash", { length: 64 }).notNull(),
    reason: varchar("reason", { length: 500 }).notNull(),
    status: mysqlEnum("status", ["PENDING", "APPROVED", "REJECTED", "STALE"])
      .default("PENDING")
      .notNull(),
    pendingGuard: varchar("pendingGuard", { length: 180 }).unique(
      "uq_purchase_return_pending",
    ),
    requestedBy: int("requestedBy")
      .notNull()
      .references(() => users.id),
    requestedAt: timestamp("requestedAt").defaultNow().notNull(),
    reviewedBy: int("reviewedBy").references(() => users.id),
    reviewedAt: timestamp("reviewedAt"),
    reviewReason: varchar("reviewReason", { length: 500 }),
    decisionKey: varchar("decisionKey", { length: 120 }).unique(
      "uq_purchase_return_decision",
    ),
    decisionHash: char("decisionHash", { length: 64 }),
    appliedAt: timestamp("appliedAt"),
  },
  (table) => ({
    invoiceStatusIdx: index("idx_purchase_return_req_invoice_status").on(
      table.supplierInvoiceId,
      table.status,
    ),
    branchStatusIdx: index("idx_purchase_return_req_branch_status").on(
      table.branchId,
      table.status,
    ),
    evidenceUq: unique("uq_purchase_return_request_evidence").on(
      table.supplierInvoiceId,
      table.evidenceHash,
    ),
    sourceShape: check(
      "chk_purchase_return_request_source",
      sql`(${table.sourceKind} = 'SOURCE_BOUND' AND ${table.supplierInvoiceId} IS NOT NULL AND ${table.matchRunId} IS NOT NULL AND ${table.purchaseOrderId} IS NOT NULL AND ${table.baseInvoiceVersion} IS NOT NULL AND ${table.baseInvoiceVersion} > 0 AND ${table.exceptionEvidenceKey} IS NULL) OR (${table.sourceKind} = 'OWNER_EXCEPTION' AND ${table.supplierInvoiceId} IS NULL AND ${table.matchRunId} IS NULL AND ${table.purchaseOrderId} IS NULL AND ${table.baseInvoiceVersion} IS NULL AND ${table.exceptionEvidenceKey} IS NOT NULL AND REGEXP_LIKE(${table.exceptionEvidenceKey}, '^[0-9a-f]{64}$', 'c'))`,
    ),
    amountShape: check(
      "chk_purchase_return_request_amounts",
      sql`${table.requestedNetAmount} >= 0 AND ${table.requestedTaxAmount} >= 0 AND ${table.requestedTotalAmount} = ${table.requestedNetAmount} + ${table.requestedTaxAmount}`,
    ),
    decisionShape: check(
      "chk_purchase_return_request_decision",
      sql`(
        (${table.status} = 'PENDING' AND ${table.pendingGuard} IS NOT NULL AND ${table.reviewedBy} IS NULL AND ${table.reviewedAt} IS NULL AND ${table.decisionKey} IS NULL AND ${table.decisionHash} IS NULL AND ${table.appliedAt} IS NULL)
        OR (${table.status} = 'APPROVED' AND ${table.pendingGuard} IS NULL AND ${table.reviewedBy} IS NOT NULL AND ${table.reviewedAt} IS NOT NULL AND ${table.decisionKey} IS NOT NULL AND ${table.decisionHash} IS NOT NULL AND ${table.appliedAt} IS NOT NULL)
        OR (${table.status} IN ('REJECTED','STALE') AND ${table.pendingGuard} IS NULL AND ${table.reviewedBy} IS NOT NULL AND ${table.reviewedAt} IS NOT NULL AND ${table.decisionKey} IS NOT NULL AND ${table.decisionHash} IS NOT NULL AND ${table.appliedAt} IS NULL)
      )`,
    ),
    // ⭐ قرار المالك (٣/٩/٢٦): لا اعتماد ثانٍ بعد المالك — قيدُ maker-checker السابق
    // (`chk_purchase_return_request_maker_checker`) أُسقط بالهجرة 0333؛ التطبيقُ وحده
    // يفرض الآن «معتمِدٌ نشطٌ isOwner» (لا يمكن للقيد أن يقرأ isOwner من جدولٍ آخر).
  }),
);

export const purchaseReturnRequestItems = mysqlTable(
  "purchaseReturnRequestItems",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    requestId: bigint("requestId", { mode: "number" })
      .notNull(),
    lineNo: int("lineNo").notNull(),
    supplierInvoiceLineId: bigint("supplierInvoiceLineId", { mode: "number" }),
    goodsReceiptItemId: bigint("goodsReceiptItemId", { mode: "number" }),
    matchAllocationId: bigint("matchAllocationId", { mode: "number" }),
    purchaseOrderItemId: bigint("purchaseOrderItemId", { mode: "number" }),
    variantId: bigint("variantId", { mode: "number" })
      .notNull()
      .references(() => productVariants.id),
    requestedBaseQuantity: int("requestedBaseQuantity").notNull(),
    unitPriceIqd: decimal("unitPriceIqd", { precision: 15, scale: 2 }).notNull(),
    netAmount: decimal("netAmount", { precision: 15, scale: 2 }).notNull(),
    taxAmount: decimal("taxAmount", { precision: 15, scale: 2 })
      .default("0")
      .notNull(),
    totalAmount: decimal("totalAmount", { precision: 15, scale: 2 }).notNull(),
    sourceSnapshot: mediumtext("sourceSnapshot").notNull(),
    sourceHash: char("sourceHash", { length: 64 }).notNull(),
    reason: varchar("reason", { length: 500 }),
  },
  (table) => ({
    requestLineUq: unique("uq_purchase_return_request_line").on(
      table.requestId,
      table.lineNo,
    ),
    requestAllocationUq: unique("uq_purchase_return_request_allocation").on(
      table.requestId,
      table.matchAllocationId,
    ),
    sourceHashUq: unique("uq_purchase_return_request_source").on(
      table.requestId,
      table.sourceHash,
    ),
    sourceIdx: index("idx_purchase_return_req_item_source").on(
      table.goodsReceiptItemId,
      table.supplierInvoiceLineId,
    ),
    requestFk: foreignKey({
      name: "fk_prri_request",
      columns: [table.requestId],
      foreignColumns: [purchaseReturnRequests.id],
    }).onDelete("cascade"),
    invoiceLineFk: foreignKey({
      name: "fk_prri_invoice_line",
      columns: [table.supplierInvoiceLineId],
      foreignColumns: [supplierInvoiceLines.id],
    }),
    receiptItemFk: foreignKey({
      name: "fk_prri_grn_item",
      columns: [table.goodsReceiptItemId],
      foreignColumns: [goodsReceiptItems.id],
    }),
    matchAllocationFk: foreignKey({
      name: "fk_prri_match_alloc",
      columns: [table.matchAllocationId],
      foreignColumns: [supplierInvoiceMatchAllocations.id],
    }),
    orderItemFk: foreignKey({
      name: "fk_prri_po_item",
      columns: [table.purchaseOrderItemId],
      foreignColumns: [purchaseOrderItems.id],
    }),
    sourceShape: check(
      "chk_purchase_return_request_item_source",
      sql`(${table.supplierInvoiceLineId} IS NULL AND ${table.goodsReceiptItemId} IS NULL AND ${table.matchAllocationId} IS NULL AND ${table.purchaseOrderItemId} IS NULL) OR (${table.supplierInvoiceLineId} IS NOT NULL AND ${table.goodsReceiptItemId} IS NOT NULL AND ${table.matchAllocationId} IS NOT NULL AND ${table.purchaseOrderItemId} IS NOT NULL)`,
    ),
    shape: check(
      "chk_purchase_return_request_item_shape",
      sql`${table.lineNo} > 0 AND ${table.requestedBaseQuantity} > 0 AND ${table.unitPriceIqd} >= 0 AND ${table.netAmount} >= 0 AND ${table.taxAmount} >= 0 AND ${table.totalAmount} = ${table.netAmount} + ${table.taxAmount}`,
    ),
  }),
);

/** طلب عكس مرتجعٍ مرحّل؛ يظل صفر أثر حتى اعتماد مراجع ثانٍ. */
export const purchaseReturnReversalRequests = mysqlTable(
  "purchaseReturnReversalRequests",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    requestKey: varchar("requestKey", { length: 120 })
      .notNull()
      .unique("uq_purchase_return_reversal_request_key"),
    purchaseReturnId: bigint("purchaseReturnId", { mode: "number" })
      .notNull(),
    branchId: bigint("branchId", { mode: "number" })
      .notNull()
      .references(() => branches.id),
    baseReturnVersion: int("baseReturnVersion").notNull(),
    payloadCanonical: mediumtext("payloadCanonical").notNull(),
    payloadHash: char("payloadHash", { length: 64 }).notNull(),
    evidenceType: mysqlEnum("evidenceType", [
      "SUPPLIER_ACKNOWLEDGEMENT",
      "DOCUMENT_IMAGE",
      "PDF",
      "EMAIL",
      "SIGNED_APPROVAL",
      "OTHER",
    ]).notNull(),
    evidenceReference: varchar("evidenceReference", { length: 500 }).notNull(),
    reason: varchar("reason", { length: 500 }).notNull(),
    status: mysqlEnum("status", ["PENDING", "APPROVED", "REJECTED", "STALE"])
      .default("PENDING")
      .notNull(),
    pendingGuard: varchar("pendingGuard", { length: 180 }).unique(
      "uq_purchase_return_reversal_pending",
    ),
    requestedBy: int("requestedBy")
      .notNull()
      .references(() => users.id),
    requestedAt: timestamp("requestedAt").defaultNow().notNull(),
    reviewedBy: int("reviewedBy").references(() => users.id),
    reviewedAt: timestamp("reviewedAt"),
    reviewReason: varchar("reviewReason", { length: 500 }),
    decisionKey: varchar("decisionKey", { length: 120 }).unique(
      "uq_purchase_return_reversal_decision",
    ),
    decisionHash: char("decisionHash", { length: 64 }),
    appliedAt: timestamp("appliedAt"),
  },
  (table) => ({
    returnStatusIdx: index("idx_purchase_return_rev_req_status").on(
      table.purchaseReturnId,
      table.status,
    ),
    branchStatusIdx: index("idx_purchase_return_rev_branch_status").on(
      table.branchId,
      table.status,
    ),
    purchaseReturnFk: foreignKey({
      name: "fk_prrev_req_return",
      columns: [table.purchaseReturnId],
      foreignColumns: [purchaseReturns.id],
    }),
    decisionShape: check(
      "chk_purchase_return_reversal_decision",
      sql`(
        (${table.status} = 'PENDING' AND ${table.pendingGuard} IS NOT NULL AND ${table.reviewedBy} IS NULL AND ${table.reviewedAt} IS NULL AND ${table.decisionKey} IS NULL AND ${table.decisionHash} IS NULL AND ${table.appliedAt} IS NULL)
        OR (${table.status} = 'APPROVED' AND ${table.pendingGuard} IS NULL AND ${table.reviewedBy} IS NOT NULL AND ${table.reviewedAt} IS NOT NULL AND ${table.decisionKey} IS NOT NULL AND ${table.decisionHash} IS NOT NULL AND ${table.appliedAt} IS NOT NULL)
        OR (${table.status} IN ('REJECTED','STALE') AND ${table.pendingGuard} IS NULL AND ${table.reviewedBy} IS NOT NULL AND ${table.reviewedAt} IS NOT NULL AND ${table.decisionKey} IS NOT NULL AND ${table.decisionHash} IS NOT NULL AND ${table.appliedAt} IS NULL)
      )`,
    ),
    // ⭐ قرار المالك (٣/٩/٢٦): لا اعتماد ثانٍ بعد المالك — قيدُ maker-checker السابق
    // (`chk_purchase_return_reversal_maker_checker`) أُسقط بالهجرة 0333؛ راجع التعليق
    // الموازي على `chk_purchase_return_request_maker_checker` أعلاه.
  }),
);

export const purchaseReturnReversalRequestItems = mysqlTable(
  "purchaseReturnReversalRequestItems",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    requestId: bigint("requestId", { mode: "number" })
      .notNull(),
    purchaseReturnItemId: bigint("purchaseReturnItemId", { mode: "number" })
      .notNull(),
    baseQuantity: int("baseQuantity").notNull(),
    reason: varchar("reason", { length: 500 }),
  },
  (table) => ({
    requestItemUq: unique("uq_purchase_return_reversal_req_item").on(
      table.requestId,
      table.purchaseReturnItemId,
    ),
    requestFk: foreignKey({
      name: "fk_prrev_req_item_req",
      columns: [table.requestId],
      foreignColumns: [purchaseReturnReversalRequests.id],
    }).onDelete("cascade"),
    purchaseReturnItemFk: foreignKey({
      name: "fk_prrev_req_item_return",
      columns: [table.purchaseReturnItemId],
      foreignColumns: [purchaseReturnItems.id],
    }),
    positiveQuantity: check(
      "chk_purchase_return_reversal_req_qty",
      sql`${table.baseQuantity} > 0`,
    ),
  }),
);

/** مستند عكس نهائي؛ لا يعدّل أو يحذف، وأي تصحيح لاحق بمستند جديد. */
export const purchaseReturnReversals = mysqlTable(
  "purchaseReturnReversals",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    reversalNumber: varchar("reversalNumber", { length: 50 })
      .notNull()
      .unique("uq_purchase_return_reversal_number"),
    requestId: bigint("requestId", { mode: "number" })
      .notNull()
      .unique("uq_purchase_return_reversal_request"),
    purchaseReturnId: bigint("purchaseReturnId", { mode: "number" })
      .notNull()
      .references(() => purchaseReturns.id),
    supplierInvoiceId: bigint("supplierInvoiceId", { mode: "number" })
      .references(() => supplierInvoices.id),
    supplierId: bigint("supplierId", { mode: "number" })
      .notNull()
      .references(() => suppliers.id),
    branchId: bigint("branchId", { mode: "number" })
      .notNull()
      .references(() => branches.id),
    netAmount: decimal("netAmount", { precision: 15, scale: 2 }).notNull(),
    taxAmount: decimal("taxAmount", { precision: 15, scale: 2 })
      .default("0")
      .notNull(),
    totalAmount: decimal("totalAmount", { precision: 15, scale: 2 }).notNull(),
    accountingEntryId: bigint("accountingEntryId", { mode: "number" })
      .unique("uq_purchase_return_reversal_entry"),
    cashRepaymentReceiptId: bigint("cashRepaymentReceiptId", { mode: "number" })
      .unique("uq_purchase_return_reversal_receipt")
      .references(() => receipts.id),
    payloadCanonical: mediumtext("payloadCanonical").notNull(),
    payloadHash: char("payloadHash", { length: 64 })
      .notNull()
      .unique("uq_purchase_return_reversal_hash"),
    reason: varchar("reason", { length: 500 }).notNull(),
    postedBy: int("postedBy")
      .notNull()
      .references(() => users.id),
    postedAt: timestamp("postedAt").defaultNow().notNull(),
  },
  (table) => ({
    returnDateIdx: index("idx_purchase_return_reversal_date").on(
      table.purchaseReturnId,
      table.postedAt,
    ),
    requestFk: foreignKey({
      name: "fk_prrev_request",
      columns: [table.requestId],
      foreignColumns: [purchaseReturnReversalRequests.id],
    }),
    accountingEntryFk: foreignKey({
      name: "fk_prrev_entry",
      columns: [table.accountingEntryId],
      foreignColumns: [accountingEntries.id],
    }),
    amountShape: check(
      "chk_purchase_return_reversal_amounts",
      sql`${table.netAmount} >= 0 AND ${table.taxAmount} >= 0 AND ${table.totalAmount} = ${table.netAmount} + ${table.taxAmount}`,
    ),
  }),
);

export const purchaseReturnReversalItems = mysqlTable(
  "purchaseReturnReversalItems",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    reversalId: bigint("reversalId", { mode: "number" })
      .notNull(),
    purchaseReturnItemId: bigint("purchaseReturnItemId", { mode: "number" })
      .notNull(),
    baseQuantity: int("baseQuantity").notNull(),
    netAmount: decimal("netAmount", { precision: 15, scale: 2 }).notNull(),
    taxAmount: decimal("taxAmount", { precision: 15, scale: 2 })
      .default("0")
      .notNull(),
    totalAmount: decimal("totalAmount", { precision: 15, scale: 2 }).notNull(),
    inventoryMovementId: bigint("inventoryMovementId", { mode: "number" })
      .notNull()
      .unique("uq_purchase_return_reversal_movement"),
    valuationEvidence: json("valuationEvidence"),
    valuationEvidenceHash: char("valuationEvidenceHash", { length: 64 }),
  },
  (table) => ({
    reversalItemUq: unique("uq_purchase_return_reversal_item").on(
      table.reversalId,
      table.purchaseReturnItemId,
    ),
    reversalFk: foreignKey({
      name: "fk_prrev_item_doc",
      columns: [table.reversalId],
      foreignColumns: [purchaseReturnReversals.id],
    }).onDelete("cascade"),
    purchaseReturnItemFk: foreignKey({
      name: "fk_prrev_item_return_item",
      columns: [table.purchaseReturnItemId],
      foreignColumns: [purchaseReturnItems.id],
    }),
    movementFk: foreignKey({
      name: "fk_prrev_item_movement",
      columns: [table.inventoryMovementId],
      foreignColumns: [inventoryMovements.id],
    }),
    valuationEvidenceShape: check(
      "chk_purchase_return_reversal_valuation",
      sql`(${table.valuationEvidence} IS NULL AND ${table.valuationEvidenceHash} IS NULL) OR (${table.valuationEvidence} IS NOT NULL AND ${table.valuationEvidenceHash} IS NOT NULL AND JSON_TYPE(${table.valuationEvidence}) = 'OBJECT' AND COALESCE(JSON_EXTRACT(${table.valuationEvidence}, '$.version') = 1 AND JSON_UNQUOTE(JSON_EXTRACT(${table.valuationEvidence}, '$.basis')) = 'SAVED_RETURN', FALSE) AND REGEXP_LIKE(${table.valuationEvidenceHash}, '^[0-9a-f]{64}$', 'c'))`,
    ),
    shape: check(
      "chk_purchase_return_reversal_item_shape",
      sql`${table.baseQuantity} > 0 AND ${table.netAmount} >= 0 AND ${table.taxAmount} >= 0 AND ${table.totalAmount} = ${table.netAmount} + ${table.taxAmount}`,
    ),
  }),
);

export type PurchaseReturn = typeof purchaseReturns.$inferSelect;

export type PurchaseReturnItem = typeof purchaseReturnItems.$inferSelect;

export type PurchaseReturnRequest = typeof purchaseReturnRequests.$inferSelect;

export type PurchaseReturnReversal = typeof purchaseReturnReversals.$inferSelect;

/**
 * دليل تسوية إرثي مادي، لا Payment مختلق: كل صف يشير إلى القيد والإيصال الحقيقيين،
 * ويُستعمل فقط حين تكون فاتورة AP الوحيدة للأمر ويمكن إسناد الدليل إليها حتمياً.
 */
export const legacySupplierInvoiceSettlements = mysqlTable(
  "legacySupplierInvoiceSettlements",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    supplierInvoiceId: bigint("supplierInvoiceId", { mode: "number" })
      .notNull(),
    sourceAccountingEntryId: bigint("sourceAccountingEntryId", {
      mode: "number",
    })
      .notNull()
      .unique("uq_legacy_supplier_settlement_entry"),
    sourceReceiptId: bigint("sourceReceiptId", { mode: "number" })
      .notNull()
      .references(() => receipts.id),
    direction: mysqlEnum("direction", ["PAYMENT_OUT", "PAYMENT_IN"]).notNull(),
    amount: decimal("amount", { precision: 15, scale: 2 }).notNull(),
    evidenceSnapshot: mediumtext("evidenceSnapshot").notNull(),
    evidenceHash: char("evidenceHash", { length: 64 })
      .notNull()
      .unique("uq_legacy_supplier_settlement_evidence"),
    materializedAt: timestamp("materializedAt").defaultNow().notNull(),
  },
  (table) => ({
    invoiceDateIdx: index("idx_legacy_supplier_settlement_invoice").on(
      table.supplierInvoiceId,
      table.materializedAt,
    ),
    receiptIdx: index("idx_legacy_supplier_settlement_receipt").on(
      table.sourceReceiptId,
    ),
    invoiceFk: foreignKey({
      name: "fk_lsis_invoice",
      columns: [table.supplierInvoiceId],
      foreignColumns: [supplierInvoices.id],
    }),
    entryFk: foreignKey({
      name: "fk_lsis_entry",
      columns: [table.sourceAccountingEntryId],
      foreignColumns: [accountingEntries.id],
    }),
    amountShape: check(
      "chk_legacy_supplier_settlement_amount",
      sql`${table.amount} > 0`,
    ),
  }),
);

/** Existing money/credit owned once; book allocations never create cash or AP. */
export const supplierBookSettlementSources = mysqlTable(
  "supplierBookSettlementSources",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    supplierId: bigint("supplierId", { mode: "number" }).notNull(),
    branchId: bigint("branchId", { mode: "number" }).notNull(),
    sourceAccountingEntryId: bigint("sourceAccountingEntryId", {
      mode: "number",
    })
      .notNull()
      .unique("uq_sbs_entry"),
    sourceReceiptId: bigint("sourceReceiptId", { mode: "number" }).unique(
      "uq_sbs_receipt",
    ),
    sourceExchangeTransactionId: bigint("sourceExchangeTransactionId", {
      mode: "number",
    }).unique("uq_sbs_exchange"),
    kind: mysqlEnum("kind", ["PAYMENT", "CREDIT"]).notNull(),
    amount: decimal("amount", { precision: 15, scale: 2 }).notNull(),
    reversedAmount: decimal("reversedAmount", { precision: 15, scale: 2 })
      .notNull()
      .default("0"),
    status: mysqlEnum("status", ["APPLIED", "PARTIALLY_REVERSED", "REVERSED"])
      .notNull()
      .default("APPLIED"),
    version: int("version").notNull().default(1),
    sourceSnapshot: mediumtext("sourceSnapshot").notNull(),
    sourceHash: char("sourceHash", { length: 64 }).notNull(),
    planHash: char("planHash", { length: 64 }).notNull(),
    adoptionKey: varchar("adoptionKey", { length: 120 })
      .notNull()
      .unique("uq_sbs_adoption_key"),
    adoptedBy: int("adoptedBy").notNull(),
    adoptedAt: timestamp("adoptedAt").notNull().defaultNow(),
    reversalHistory: mediumtext("reversalHistory").notNull(),
  },
  (t) => ({
    supplierFk: foreignKey({
      name: "fk_sbs_supplier",
      columns: [t.supplierId],
      foreignColumns: [suppliers.id],
    }),
    branchFk: foreignKey({
      name: "fk_sbs_branch",
      columns: [t.branchId],
      foreignColumns: [branches.id],
    }),
    entryFk: foreignKey({
      name: "fk_sbs_entry",
      columns: [t.sourceAccountingEntryId],
      foreignColumns: [accountingEntries.id],
    }),
    receiptFk: foreignKey({
      name: "fk_sbs_receipt",
      columns: [t.sourceReceiptId],
      foreignColumns: [receipts.id],
    }),
    exchangeFk: foreignKey({
      name: "fk_sbs_exchange",
      columns: [t.sourceExchangeTransactionId],
      foreignColumns: [exchangeTransactions.id],
    }),
    ownerFk: foreignKey({
      name: "fk_sbs_owner",
      columns: [t.adoptedBy],
      foreignColumns: [users.id],
    }),
    scopeIdx: index("idx_sbs_scope").on(t.supplierId, t.branchId, t.status),
    amounts: check(
      "chk_sbs_amounts",
      sql`${t.amount}>0 AND ${t.reversedAmount}>=0 AND ${t.reversedAmount}<=${t.amount} AND ${t.version}>0`,
    ),
    lifecycle: check(
      "chk_sbs_lifecycle",
      sql`(${t.status}='APPLIED' AND ${t.reversedAmount}=0) OR (${t.status}='PARTIALLY_REVERSED' AND ${t.reversedAmount}>0 AND ${t.reversedAmount}<${t.amount}) OR (${t.status}='REVERSED' AND ${t.reversedAmount}=${t.amount})`,
    ),
    sourceShape: check(
      "chk_sbs_source",
      sql`(${t.kind}='PAYMENT' AND ${t.sourceReceiptId} IS NOT NULL) OR (${t.kind}='CREDIT' AND ${t.sourceReceiptId} IS NULL AND ${t.sourceExchangeTransactionId} IS NULL)`,
    ),
    jsonShape: check(
      "chk_sbs_json",
      sql`JSON_VALID(${t.sourceSnapshot}) AND JSON_VALID(${t.reversalHistory})`,
    ),
  }),
);

export const supplierBookSettlementAllocations = mysqlTable(
  "supplierBookSettlementAllocations",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    sourceId: bigint("sourceId", { mode: "number" }).notNull(),
    supplierInvoiceId: bigint("supplierInvoiceId", { mode: "number" }),
    openingEntryId: bigint("openingEntryId", { mode: "number" }),
    allocatedAmount: decimal("allocatedAmount", {
      precision: 15,
      scale: 2,
    }).notNull(),
    allocatedCurrencyAmount: decimal("allocatedCurrencyAmount", {
      precision: 15,
      scale: 2,
    }).notNull(),
    reversedAmount: decimal("reversedAmount", { precision: 15, scale: 2 })
      .notNull()
      .default("0"),
    reversedCurrencyAmount: decimal("reversedCurrencyAmount", {
      precision: 15,
      scale: 2,
    })
      .notNull()
      .default("0"),
    targetSnapshot: mediumtext("targetSnapshot").notNull(),
    targetHash: char("targetHash", { length: 64 }).notNull(),
    createdAt: timestamp("createdAt").notNull().defaultNow(),
  },
  (t) => ({
    sourceFk: foreignKey({
      name: "fk_sbsa_source",
      columns: [t.sourceId],
      foreignColumns: [supplierBookSettlementSources.id],
    }),
    invoiceFk: foreignKey({
      name: "fk_sbsa_invoice",
      columns: [t.supplierInvoiceId],
      foreignColumns: [supplierInvoices.id],
    }),
    openingFk: foreignKey({
      name: "fk_sbsa_opening",
      columns: [t.openingEntryId],
      foreignColumns: [accountingEntries.id],
    }),
    invoiceUq: unique("uq_sbsa_invoice").on(t.sourceId, t.supplierInvoiceId),
    openingUq: unique("uq_sbsa_opening").on(t.sourceId, t.openingEntryId),
    invoiceIdx: index("idx_sbsa_invoice").on(t.supplierInvoiceId),
    openingIdx: index("idx_sbsa_opening").on(t.openingEntryId),
    targetShape: check(
      "chk_sbsa_target",
      sql`(${t.supplierInvoiceId} IS NOT NULL AND ${t.openingEntryId} IS NULL) OR (${t.supplierInvoiceId} IS NULL AND ${t.openingEntryId} IS NOT NULL)`,
    ),
    amounts: check(
      "chk_sbsa_amounts",
      sql`${t.allocatedAmount}>0 AND ${t.allocatedCurrencyAmount}>=0 AND ${t.reversedAmount}>=0 AND ${t.reversedAmount}<=${t.allocatedAmount} AND ${t.reversedCurrencyAmount}>=0 AND ${t.reversedCurrencyAmount}<=${t.allocatedCurrencyAmount}`,
    ),
    jsonShape: check("chk_sbsa_json", sql`JSON_VALID(${t.targetSnapshot})`),
  }),
);

/** طلب صرف مورّد؛ تخصيصاته المطلوبة لا تحرّك AP حتى الاعتماد والتطبيق الذري. */
export const supplierPaymentRequests = mysqlTable(
  "supplierPaymentRequests",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    requestKey: varchar("requestKey", { length: 120 })
      .notNull()
      .unique("uq_supplier_payment_request_key"),
    supplierId: bigint("supplierId", { mode: "number" })
      .notNull()
      .references(() => suppliers.id),
    branchId: bigint("branchId", { mode: "number" })
      .notNull()
      .references(() => branches.id),
    currency: mysqlEnum("currency", ["IQD", "USD"]).notNull(),
    exchangeRate: decimal("exchangeRate", { precision: 15, scale: 4 }),
    requestedAmount: decimal("requestedAmount", {
      precision: 15,
      scale: 2,
    }).notNull(),
    requestedCurrencyAmount: decimal("requestedCurrencyAmount", {
      precision: 15,
      scale: 2,
    }).notNull(),
    paymentMethod: mysqlEnum("paymentMethod", [
      "CASH",
      "CARD",
      "TRANSFER",
      "WALLET",
    ]).notNull(),
    externalReference: varchar("externalReference", { length: 160 }),
    payloadCanonical: mediumtext("payloadCanonical").notNull(),
    payloadHash: char("payloadHash", { length: 64 }).notNull(),
    evidenceType: mysqlEnum("evidenceType", [
      "PAYMENT_ORDER",
      "BANK_ADVICE",
      "TRANSFER_RECEIPT",
      "CASH_ACKNOWLEDGEMENT",
      "DOCUMENT_IMAGE",
      "PDF",
      "OTHER",
    ]).notNull(),
    evidenceReference: varchar("evidenceReference", { length: 500 }).notNull(),
    evidenceHash: char("evidenceHash", { length: 64 }).notNull(),
    reason: varchar("reason", { length: 500 }).notNull(),
    status: mysqlEnum("status", ["PENDING", "APPROVED", "REJECTED", "STALE"])
      .default("PENDING")
      .notNull(),
    pendingGuard: varchar("pendingGuard", { length: 180 }).unique(
      "uq_supplier_payment_pending",
    ),
    requestedBy: int("requestedBy")
      .notNull()
      .references(() => users.id),
    requestedAt: timestamp("requestedAt").defaultNow().notNull(),
    reviewedBy: int("reviewedBy").references(() => users.id),
    reviewedAt: timestamp("reviewedAt"),
    reviewReason: varchar("reviewReason", { length: 500 }),
    decisionKey: varchar("decisionKey", { length: 120 }).unique(
      "uq_supplier_payment_decision",
    ),
    decisionHash: char("decisionHash", { length: 64 }),
    appliedAt: timestamp("appliedAt"),
  },
  (table) => ({
    branchStatusIdx: index("idx_supplier_payment_req_branch_status").on(
      table.branchId,
      table.status,
    ),
    supplierStatusIdx: index("idx_supplier_payment_req_supplier_status").on(
      table.supplierId,
      table.status,
    ),
    evidenceUq: unique("uq_supplier_payment_request_evidence").on(
      table.supplierId,
      table.evidenceHash,
    ),
    amountShape: check(
      "chk_supplier_payment_request_amounts",
      sql`${table.requestedAmount} > 0 AND ${table.requestedCurrencyAmount} > 0 AND ((${table.currency} = 'IQD' AND ${table.exchangeRate} IS NULL AND ${table.requestedAmount} = ${table.requestedCurrencyAmount}) OR (${table.currency} = 'USD' AND ${table.exchangeRate} IS NOT NULL AND ${table.exchangeRate} > 0))`,
    ),
    evidenceShape: check(
      "chk_supplier_payment_request_evidence",
      sql`CHAR_LENGTH(TRIM(${table.evidenceReference})) > 0 AND (${table.paymentMethod} = 'CASH' OR (${table.externalReference} IS NOT NULL AND CHAR_LENGTH(TRIM(${table.externalReference})) > 0))`,
    ),
    decisionShape: check(
      "chk_supplier_payment_request_decision",
      sql`(
        (${table.status} = 'PENDING' AND ${table.pendingGuard} IS NOT NULL AND ${table.reviewedBy} IS NULL AND ${table.reviewedAt} IS NULL AND ${table.decisionKey} IS NULL AND ${table.decisionHash} IS NULL AND ${table.appliedAt} IS NULL)
        OR (${table.status} = 'APPROVED' AND ${table.pendingGuard} IS NULL AND ${table.reviewedBy} IS NOT NULL AND ${table.reviewedAt} IS NOT NULL AND ${table.decisionKey} IS NOT NULL AND ${table.decisionHash} IS NOT NULL AND ${table.appliedAt} IS NOT NULL)
        OR (${table.status} IN ('REJECTED','STALE') AND ${table.pendingGuard} IS NULL AND ${table.reviewedBy} IS NOT NULL AND ${table.reviewedAt} IS NOT NULL AND ${table.decisionKey} IS NOT NULL AND ${table.decisionHash} IS NOT NULL AND ${table.appliedAt} IS NULL)
      )`,
    ),
    // ⭐ قرار المالك (٣/٩/٢٦): لا اعتماد ثانٍ بعد المالك — قيدُ maker-checker السابق
    // (`chk_supplier_payment_request_maker_checker`) أُسقط بالهجرة 0333؛ راجع التعليق
    // الموازي على `chk_purchase_return_request_maker_checker`.
  }),
);

export const supplierPaymentRequestAllocations = mysqlTable(
  "supplierPaymentRequestAllocations",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    requestId: bigint("requestId", { mode: "number" })
      .notNull(),
    supplierInvoiceId: bigint("supplierInvoiceId", { mode: "number" })
      .notNull(),
    /** حجز فاتورة واحد لطلب سداد حي؛ تُصفّره الخدمة عند كل قرار نهائي. */
    activeInvoiceGuard: bigint("activeInvoiceGuard", { mode: "number" }),
    invoiceVersion: int("invoiceVersion").notNull(),
    requestedAmount: decimal("requestedAmount", {
      precision: 15,
      scale: 2,
    }).notNull(),
    requestedCurrencyAmount: decimal("requestedCurrencyAmount", {
      precision: 15,
      scale: 2,
    }).notNull(),
    invoiceSnapshot: mediumtext("invoiceSnapshot").notNull(),
    invoiceHash: char("invoiceHash", { length: 64 }).notNull(),
  },
  (table) => ({
    requestInvoiceUq: unique("uq_supplier_payment_req_invoice").on(
      table.requestId,
      table.supplierInvoiceId,
    ),
    activeInvoiceUq: unique("uq_supplier_payment_active_invoice").on(
      table.activeInvoiceGuard,
    ),
    invoiceIdx: index("idx_supplier_payment_req_alloc_invoice").on(
      table.supplierInvoiceId,
    ),
    requestFk: foreignKey({
      name: "fk_spreq_alloc_req",
      columns: [table.requestId],
      foreignColumns: [supplierPaymentRequests.id],
    }).onDelete("cascade"),
    invoiceFk: foreignKey({
      name: "fk_spreq_alloc_invoice",
      columns: [table.supplierInvoiceId],
      foreignColumns: [supplierInvoices.id],
    }),
    amountShape: check(
      "chk_supplier_payment_req_alloc_amount",
      sql`${table.requestedAmount} > 0 AND ${table.requestedCurrencyAmount} > 0 AND ${table.invoiceVersion} > 0`,
    ),
    activeInvoiceShape: check(
      "chk_supplier_payment_active_invoice",
      sql`${table.activeInvoiceGuard} IS NULL OR ${table.activeInvoiceGuard} = ${table.supplierInvoiceId}`,
    ),
  }),
);

/** رأس دفعة مرحّلة؛ AP المطفأ يُشتق حصراً من supplierPaymentAllocations. */
export const supplierPayments = mysqlTable(
  "supplierPayments",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    paymentNumber: varchar("paymentNumber", { length: 60 })
      .notNull()
      .unique("uq_supplier_payment_number"),
    requestId: bigint("requestId", { mode: "number" })
      .notNull()
      .unique("uq_supplier_payment_request")
      .references(() => supplierPaymentRequests.id),
    supplierId: bigint("supplierId", { mode: "number" })
      .notNull()
      .references(() => suppliers.id),
    branchId: bigint("branchId", { mode: "number" })
      .notNull()
      .references(() => branches.id),
    status: mysqlEnum("status", ["POSTED", "PARTIALLY_REFUNDED", "REFUNDED"])
      .default("POSTED")
      .notNull(),
    version: int("version").default(1).notNull(),
    currency: mysqlEnum("currency", ["IQD", "USD"]).notNull(),
    exchangeRate: decimal("exchangeRate", { precision: 15, scale: 4 }),
    amount: decimal("amount", { precision: 15, scale: 2 }).notNull(),
    currencyAmount: decimal("currencyAmount", { precision: 15, scale: 2 }).notNull(),
    paymentMethod: mysqlEnum("paymentMethod", [
      "CASH",
      "CARD",
      "TRANSFER",
      "WALLET",
    ]).notNull(),
    externalReference: varchar("externalReference", { length: 160 }),
    receiptId: bigint("receiptId", { mode: "number" })
      .notNull()
      .unique("uq_supplier_payment_receipt")
      .references(() => receipts.id),
    accountingEntryId: bigint("accountingEntryId", { mode: "number" })
      .notNull()
      .unique("uq_supplier_payment_entry")
      .references(() => accountingEntries.id),
    payloadCanonical: mediumtext("payloadCanonical").notNull(),
    payloadHash: char("payloadHash", { length: 64 })
      .notNull()
      .unique("uq_supplier_payment_hash"),
    postedBy: int("postedBy")
      .notNull()
      .references(() => users.id),
    postedAt: timestamp("postedAt").defaultNow().notNull(),
  },
  (table) => ({
    supplierDateIdx: index("idx_supplier_payment_supplier_date").on(
      table.supplierId,
      table.postedAt,
    ),
    branchStatusIdx: index("idx_supplier_payment_branch_status").on(
      table.branchId,
      table.status,
    ),
    amountShape: check(
      "chk_supplier_payment_amounts",
      sql`${table.amount} > 0 AND ${table.currencyAmount} > 0 AND ((${table.currency} = 'IQD' AND ${table.exchangeRate} IS NULL AND ${table.amount} = ${table.currencyAmount}) OR (${table.currency} = 'USD' AND ${table.exchangeRate} IS NOT NULL AND ${table.exchangeRate} > 0))`,
    ),
    evidenceShape: check(
      "chk_supplier_payment_external_reference",
      sql`${table.paymentMethod} = 'CASH' OR (${table.externalReference} IS NOT NULL AND CHAR_LENGTH(TRIM(${table.externalReference})) > 0)`,
    ),
  }),
);

export const supplierPaymentAllocations = mysqlTable(
  "supplierPaymentAllocations",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    supplierPaymentId: bigint("supplierPaymentId", { mode: "number" })
      .notNull(),
    requestAllocationId: bigint("requestAllocationId", { mode: "number" })
      .notNull()
      .unique("uq_supplier_payment_request_allocation"),
    supplierInvoiceId: bigint("supplierInvoiceId", { mode: "number" })
      .notNull(),
    allocatedAmount: decimal("allocatedAmount", {
      precision: 15,
      scale: 2,
    }).notNull(),
    allocatedCurrencyAmount: decimal("allocatedCurrencyAmount", {
      precision: 15,
      scale: 2,
    }).notNull(),
    refundedAmount: decimal("refundedAmount", { precision: 15, scale: 2 })
      .default("0")
      .notNull(),
    refundedCurrencyAmount: decimal("refundedCurrencyAmount", {
      precision: 15,
      scale: 2,
    })
      .default("0")
      .notNull(),
    invoiceHash: char("invoiceHash", { length: 64 }).notNull(),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  (table) => ({
    paymentInvoiceUq: unique("uq_supplier_payment_allocation_invoice").on(
      table.supplierPaymentId,
      table.supplierInvoiceId,
    ),
    invoiceIdx: index("idx_supplier_payment_alloc_invoice").on(
      table.supplierInvoiceId,
    ),
    paymentFk: foreignKey({
      name: "fk_spalloc_payment",
      columns: [table.supplierPaymentId],
      foreignColumns: [supplierPayments.id],
    }).onDelete("cascade"),
    requestAllocationFk: foreignKey({
      name: "fk_spalloc_request_alloc",
      columns: [table.requestAllocationId],
      foreignColumns: [supplierPaymentRequestAllocations.id],
    }),
    invoiceFk: foreignKey({
      name: "fk_spalloc_invoice",
      columns: [table.supplierInvoiceId],
      foreignColumns: [supplierInvoices.id],
    }),
    amountShape: check(
      "chk_supplier_payment_allocation_amounts",
      sql`${table.allocatedAmount} > 0 AND ${table.allocatedCurrencyAmount} > 0 AND ${table.refundedAmount} >= 0 AND ${table.refundedCurrencyAmount} >= 0 AND ${table.refundedAmount} <= ${table.allocatedAmount} AND ${table.refundedCurrencyAmount} <= ${table.allocatedCurrencyAmount}`,
    ),
  }),
);

/** طلب استرداد مبلغ سبق دفعه للمورّد؛ لا قبض ولا عكس AP قبل الاعتماد. */
export const supplierPaymentRefundRequests = mysqlTable(
  "supplierPaymentRefundRequests",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    requestKey: varchar("requestKey", { length: 120 })
      .notNull()
      .unique("uq_supplier_payment_refund_request_key"),
    supplierPaymentId: bigint("supplierPaymentId", { mode: "number" })
      .notNull(),
    branchId: bigint("branchId", { mode: "number" })
      .notNull()
      .references(() => branches.id),
    basePaymentVersion: int("basePaymentVersion").notNull(),
    requestedAmount: decimal("requestedAmount", {
      precision: 15,
      scale: 2,
    }).notNull(),
    requestedCurrencyAmount: decimal("requestedCurrencyAmount", {
      precision: 15,
      scale: 2,
    }).notNull(),
    refundMethod: mysqlEnum("refundMethod", [
      "CASH",
      "CARD",
      "TRANSFER",
      "WALLET",
    ]).notNull(),
    externalReference: varchar("externalReference", { length: 160 }),
    payloadCanonical: mediumtext("payloadCanonical").notNull(),
    payloadHash: char("payloadHash", { length: 64 }).notNull(),
    evidenceType: mysqlEnum("evidenceType", [
      "SUPPLIER_ACKNOWLEDGEMENT",
      "BANK_ADVICE",
      "TRANSFER_RECEIPT",
      "CASH_RECEIPT",
      "DOCUMENT_IMAGE",
      "PDF",
      "OTHER",
    ]).notNull(),
    evidenceReference: varchar("evidenceReference", { length: 500 }).notNull(),
    reason: varchar("reason", { length: 500 }).notNull(),
    status: mysqlEnum("status", ["PENDING", "APPROVED", "REJECTED", "STALE"])
      .default("PENDING")
      .notNull(),
    pendingGuard: varchar("pendingGuard", { length: 180 }).unique(
      "uq_supplier_payment_refund_pending",
    ),
    requestedBy: int("requestedBy")
      .notNull()
      .references(() => users.id),
    requestedAt: timestamp("requestedAt").defaultNow().notNull(),
    reviewedBy: int("reviewedBy").references(() => users.id),
    reviewedAt: timestamp("reviewedAt"),
    reviewReason: varchar("reviewReason", { length: 500 }),
    decisionKey: varchar("decisionKey", { length: 120 }).unique(
      "uq_supplier_payment_refund_decision",
    ),
    decisionHash: char("decisionHash", { length: 64 }),
    appliedAt: timestamp("appliedAt"),
  },
  (table) => ({
    paymentStatusIdx: index("idx_supplier_payment_refund_status").on(
      table.supplierPaymentId,
      table.status,
    ),
    branchStatusRequestedIdx: index("idx_sprefund_branch_status_requested").on(
      table.branchId,
      table.status,
      table.requestedAt,
      table.id,
    ),
    statusRequestedIdx: index("idx_sprefund_status_requested").on(
      table.status,
      table.requestedAt,
      table.id,
    ),
    paymentFk: foreignKey({
      name: "fk_sprefund_req_payment",
      columns: [table.supplierPaymentId],
      foreignColumns: [supplierPayments.id],
    }),
    amountShape: check(
      "chk_supplier_payment_refund_request_amounts",
      sql`${table.requestedAmount} > 0 AND ${table.requestedCurrencyAmount} > 0 AND ${table.basePaymentVersion} > 0`,
    ),
    decisionShape: check(
      "chk_supplier_payment_refund_decision",
      sql`(
        (${table.status} = 'PENDING' AND ${table.pendingGuard} IS NOT NULL AND ${table.reviewedBy} IS NULL AND ${table.reviewedAt} IS NULL AND ${table.decisionKey} IS NULL AND ${table.decisionHash} IS NULL AND ${table.appliedAt} IS NULL)
        OR (${table.status} = 'APPROVED' AND ${table.pendingGuard} IS NULL AND ${table.reviewedBy} IS NOT NULL AND ${table.reviewedAt} IS NOT NULL AND ${table.decisionKey} IS NOT NULL AND ${table.decisionHash} IS NOT NULL AND ${table.appliedAt} IS NOT NULL)
        OR (${table.status} IN ('REJECTED','STALE') AND ${table.pendingGuard} IS NULL AND ${table.reviewedBy} IS NOT NULL AND ${table.reviewedAt} IS NOT NULL AND ${table.decisionKey} IS NOT NULL AND ${table.decisionHash} IS NOT NULL AND ${table.appliedAt} IS NULL)
      )`,
    ),
    // ⭐ قرار المالك (٣/٩/٢٦): لا اعتماد ثانٍ بعد المالك — قيدُ maker-checker السابق
    // (`chk_supplier_payment_refund_maker_checker`) أُسقط بالهجرة 0333؛ راجع التعليق
    // الموازي على `chk_purchase_return_request_maker_checker`.
  }),
);

export const supplierPaymentRefundRequestItems = mysqlTable(
  "supplierPaymentRefundRequestItems",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    requestId: bigint("requestId", { mode: "number" })
      .notNull(),
    supplierPaymentAllocationId: bigint("supplierPaymentAllocationId", {
      mode: "number",
    })
      .notNull(),
    amount: decimal("amount", { precision: 15, scale: 2 }).notNull(),
    currencyAmount: decimal("currencyAmount", {
      precision: 15,
      scale: 2,
    }).notNull(),
  },
  (table) => ({
    requestAllocationUq: unique("uq_supplier_payment_refund_req_alloc").on(
      table.requestId,
      table.supplierPaymentAllocationId,
    ),
    requestFk: foreignKey({
      name: "fk_sprefund_req_item_req",
      columns: [table.requestId],
      foreignColumns: [supplierPaymentRefundRequests.id],
    }).onDelete("cascade"),
    paymentAllocationFk: foreignKey({
      name: "fk_sprefund_req_item_alloc",
      columns: [table.supplierPaymentAllocationId],
      foreignColumns: [supplierPaymentAllocations.id],
    }),
    amountShape: check(
      "chk_supplier_payment_refund_req_item_amount",
      sql`${table.amount} > 0 AND ${table.currencyAmount} > 0`,
    ),
  }),
);

export const supplierPaymentRefunds = mysqlTable(
  "supplierPaymentRefunds",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    refundNumber: varchar("refundNumber", { length: 60 })
      .notNull()
      .unique("uq_supplier_payment_refund_number"),
    requestId: bigint("requestId", { mode: "number" })
      .notNull()
      .unique("uq_supplier_payment_refund_request"),
    supplierPaymentId: bigint("supplierPaymentId", { mode: "number" })
      .notNull()
      .references(() => supplierPayments.id),
    supplierId: bigint("supplierId", { mode: "number" })
      .notNull()
      .references(() => suppliers.id),
    branchId: bigint("branchId", { mode: "number" })
      .notNull()
      .references(() => branches.id),
    amount: decimal("amount", { precision: 15, scale: 2 }).notNull(),
    currencyAmount: decimal("currencyAmount", { precision: 15, scale: 2 }).notNull(),
    receiptId: bigint("receiptId", { mode: "number" })
      .notNull()
      .unique("uq_supplier_payment_refund_receipt")
      .references(() => receipts.id),
    accountingEntryId: bigint("accountingEntryId", { mode: "number" })
      .notNull()
      .unique("uq_supplier_payment_refund_entry")
      .references(() => accountingEntries.id),
    payloadCanonical: mediumtext("payloadCanonical").notNull(),
    payloadHash: char("payloadHash", { length: 64 })
      .notNull()
      .unique("uq_supplier_payment_refund_hash"),
    postedBy: int("postedBy")
      .notNull()
      .references(() => users.id),
    postedAt: timestamp("postedAt").defaultNow().notNull(),
  },
  (table) => ({
    paymentDateIdx: index("idx_supplier_payment_refund_date").on(
      table.supplierPaymentId,
      table.postedAt,
    ),
    requestFk: foreignKey({
      name: "fk_sprefund_request",
      columns: [table.requestId],
      foreignColumns: [supplierPaymentRefundRequests.id],
    }),
    amountShape: check(
      "chk_supplier_payment_refund_amounts",
      sql`${table.amount} > 0 AND ${table.currencyAmount} > 0`,
    ),
  }),
);

export const supplierPaymentRefundItems = mysqlTable(
  "supplierPaymentRefundItems",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    refundId: bigint("refundId", { mode: "number" })
      .notNull()
      .references(() => supplierPaymentRefunds.id, { onDelete: "cascade" }),
    supplierPaymentAllocationId: bigint("supplierPaymentAllocationId", {
      mode: "number",
    })
      .notNull(),
    amount: decimal("amount", { precision: 15, scale: 2 }).notNull(),
    currencyAmount: decimal("currencyAmount", { precision: 15, scale: 2 }).notNull(),
  },
  (table) => ({
    refundAllocationUq: unique("uq_supplier_payment_refund_allocation").on(
      table.refundId,
      table.supplierPaymentAllocationId,
    ),
    paymentAllocationFk: foreignKey({
      name: "fk_sprefund_item_alloc",
      columns: [table.supplierPaymentAllocationId],
      foreignColumns: [supplierPaymentAllocations.id],
    }),
    amountShape: check(
      "chk_supplier_payment_refund_item_amount",
      sql`${table.amount} > 0 AND ${table.currencyAmount} > 0`,
    ),
  }),
);

export type SupplierPaymentRequest = typeof supplierPaymentRequests.$inferSelect;

export type SupplierPayment = typeof supplierPayments.$inferSelect;

export type SupplierPaymentAllocation = typeof supplierPaymentAllocations.$inferSelect;

/** مصروف تابع للشراء؛ يبقى DRAFT حتى اعتماد مستقل، ولا يُرسمل في المخزون. */
export const purchaseCharges = mysqlTable(
  "purchaseCharges",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    chargeNumber: varchar("chargeNumber", { length: 60 })
      .notNull()
      .unique("uq_purchase_charge_number"),
    clientRequestId: varchar("clientRequestId", { length: 120 })
      .notNull()
      .unique("uq_purchase_charge_request"),
    branchId: bigint("branchId", { mode: "number" })
      .notNull()
      .references(() => branches.id),
    payeeSupplierId: bigint("payeeSupplierId", { mode: "number" }).references(
      () => suppliers.id,
    ),
    expenseAccountId: bigint("expenseAccountId", { mode: "number" })
      .notNull()
      .references(() => accounts.id),
    chargeType: mysqlEnum("chargeType", [
      "SHIPPING",
      "CUSTOMS",
      "FREIGHT",
      "INSURANCE",
      "INSPECTION",
      "OTHER",
    ]).notNull(),
    settlement: mysqlEnum("settlement", ["PAID", "PAYABLE"]).notNull(),
    paymentMethod: mysqlEnum("paymentMethod", [
      "CASH",
      "CARD",
      "TRANSFER",
      "WALLET",
    ]),
    status: mysqlEnum("status", ["DRAFT", "POSTED", "REVERSED", "VOIDED"])
      .default("DRAFT")
      .notNull(),
    version: int("version").default(1).notNull(),
    amount: decimal("amount", { precision: 15, scale: 2 }).notNull(),
    expenseDate: date("expenseDate", { mode: "string" }).notNull(),
    externalReference: varchar("externalReference", { length: 160 }),
    evidenceType: mysqlEnum("evidenceType", [
      "SUPPLIER_INVOICE",
      "CARRIER_INVOICE",
      "CUSTOMS_RECEIPT",
      "BANK_ADVICE",
      "DOCUMENT_IMAGE",
      "PDF",
      "OTHER",
    ]).notNull(),
    evidenceReference: varchar("evidenceReference", { length: 500 }).notNull(),
    evidenceHash: char("evidenceHash", { length: 64 }).notNull(),
    payloadCanonical: mediumtext("payloadCanonical").notNull(),
    payloadHash: char("payloadHash", { length: 64 }).notNull(),
    postingEntryId: bigint("postingEntryId", { mode: "number" })
      .unique("uq_purchase_charge_posting_entry")
      .references(() => accountingEntries.id),
    paymentReceiptId: bigint("paymentReceiptId", { mode: "number" })
      .unique("uq_purchase_charge_payment_receipt")
      .references(() => receipts.id),
    reversalEntryId: bigint("reversalEntryId", { mode: "number" })
      .unique("uq_purchase_charge_reversal_entry")
      .references(() => accountingEntries.id),
    reversalReceiptId: bigint("reversalReceiptId", { mode: "number" })
      .unique("uq_purchase_charge_reversal_receipt")
      .references(() => receipts.id),
    createdBy: int("createdBy")
      .notNull()
      .references(() => users.id),
    postedBy: int("postedBy").references(() => users.id),
    postedAt: timestamp("postedAt"),
    reversedBy: int("reversedBy").references(() => users.id),
    reversedAt: timestamp("reversedAt"),
    reversalReason: varchar("reversalReason", { length: 500 }),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  (table) => ({
    branchStatusIdx: index("idx_purchase_charge_branch_status").on(
      table.branchId,
      table.status,
    ),
    accountDateIdx: index("idx_purchase_charge_account_date").on(
      table.expenseAccountId,
      table.expenseDate,
    ),
    evidenceUq: unique("uq_purchase_charge_evidence").on(
      table.payeeSupplierId,
      table.evidenceHash,
    ),
    amountShape: check("chk_purchase_charge_amount", sql`${table.amount} > 0`),
    settlementShape: check(
      "chk_purchase_charge_settlement",
      sql`(${table.settlement} = 'PAYABLE' AND ${table.payeeSupplierId} IS NOT NULL AND ${table.paymentMethod} IS NULL AND ${table.paymentReceiptId} IS NULL) OR (${table.settlement} = 'PAID' AND ${table.paymentMethod} IS NOT NULL)`,
    ),
    lifecycleShape: check(
      "chk_purchase_charge_lifecycle",
      sql`(
        (${table.status} = 'DRAFT' AND ${table.postingEntryId} IS NULL AND ${table.postedBy} IS NULL AND ${table.postedAt} IS NULL AND ${table.reversalEntryId} IS NULL AND ${table.reversedBy} IS NULL AND ${table.reversedAt} IS NULL)
        OR (${table.status} = 'POSTED' AND ${table.postingEntryId} IS NOT NULL AND ${table.postedBy} IS NOT NULL AND ${table.postedAt} IS NOT NULL AND (${table.settlement} = 'PAYABLE' OR ${table.paymentReceiptId} IS NOT NULL) AND ${table.reversalEntryId} IS NULL AND ${table.reversedBy} IS NULL AND ${table.reversedAt} IS NULL)
        OR (${table.status} = 'REVERSED' AND ${table.postingEntryId} IS NOT NULL AND ${table.postedAt} IS NOT NULL AND ${table.reversalEntryId} IS NOT NULL AND ${table.reversedBy} IS NOT NULL AND ${table.reversedAt} IS NOT NULL AND ${table.reversalReason} IS NOT NULL)
        OR (${table.status} = 'VOIDED' AND ${table.postingEntryId} IS NULL AND ${table.postedBy} IS NULL AND ${table.postedAt} IS NULL AND ${table.paymentReceiptId} IS NULL AND ${table.reversalEntryId} IS NULL AND ${table.reversalReceiptId} IS NULL AND ${table.reversedBy} IS NOT NULL AND ${table.reversedAt} IS NOT NULL AND ${table.reversalReason} IS NOT NULL)
      )`,
    ),
  }),
);

export const purchaseChargeAllocations = mysqlTable(
  "purchaseChargeAllocations",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    purchaseChargeId: bigint("purchaseChargeId", { mode: "number" })
      .notNull()
      .references(() => purchaseCharges.id, { onDelete: "cascade" }),
    lineNo: int("lineNo").notNull(),
    purchaseOrderId: bigint("purchaseOrderId", { mode: "number" }).references(
      () => purchaseOrders.id,
    ),
    goodsReceiptId: bigint("goodsReceiptId", { mode: "number" }).references(
      () => goodsReceipts.id,
    ),
    supplierInvoiceId: bigint("supplierInvoiceId", { mode: "number" }),
    allocatedAmount: decimal("allocatedAmount", {
      precision: 15,
      scale: 2,
    }).notNull(),
    sourceSnapshot: mediumtext("sourceSnapshot").notNull(),
    sourceHash: char("sourceHash", { length: 64 }).notNull(),
  },
  (table) => ({
    chargeLineUq: unique("uq_purchase_charge_allocation_line").on(
      table.purchaseChargeId,
      table.lineNo,
    ),
    chargeSourceUq: unique("uq_purchase_charge_allocation_source").on(
      table.purchaseChargeId,
      table.sourceHash,
    ),
    sourceIdx: index("idx_purchase_charge_allocation_source").on(
      table.purchaseOrderId,
      table.goodsReceiptId,
      table.supplierInvoiceId,
    ),
    supplierInvoiceFk: foreignKey({
      name: "fk_pcharge_alloc_invoice",
      columns: [table.supplierInvoiceId],
      foreignColumns: [supplierInvoices.id],
    }),
    sourceShape: check(
      "chk_purchase_charge_allocation_source",
      sql`${table.lineNo} > 0 AND ${table.allocatedAmount} > 0 AND (${table.purchaseOrderId} IS NOT NULL OR ${table.goodsReceiptId} IS NOT NULL OR ${table.supplierInvoiceId} IS NOT NULL)`,
    ),
  }),
);

/** طلب ترحيل/عكس مصروف شراء؛ القرار وحده يكتب قيد EXPENSE وإيصال التسوية. */
export const purchaseChargeControlRequests = mysqlTable(
  "purchaseChargeControlRequests",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    requestKey: varchar("requestKey", { length: 120 })
      .notNull()
      .unique("uq_purchase_charge_control_request"),
    purchaseChargeId: bigint("purchaseChargeId", { mode: "number" })
      .notNull(),
    branchId: bigint("branchId", { mode: "number" })
      .notNull()
      .references(() => branches.id),
    kind: mysqlEnum("kind", ["POST", "REVERSE"]).notNull(),
    baseChargeVersion: int("baseChargeVersion").notNull(),
    payloadCanonical: mediumtext("payloadCanonical").notNull(),
    payloadHash: char("payloadHash", { length: 64 }).notNull(),
    evidenceReference: varchar("evidenceReference", { length: 500 }).notNull(),
    reason: varchar("reason", { length: 500 }).notNull(),
    status: mysqlEnum("status", ["PENDING", "APPROVED", "REJECTED", "STALE"])
      .default("PENDING")
      .notNull(),
    pendingGuard: varchar("pendingGuard", { length: 180 }).unique(
      "uq_purchase_charge_control_pending",
    ),
    requestedBy: int("requestedBy")
      .notNull()
      .references(() => users.id),
    requestedAt: timestamp("requestedAt").defaultNow().notNull(),
    reviewedBy: int("reviewedBy").references(() => users.id),
    reviewedAt: timestamp("reviewedAt"),
    reviewReason: varchar("reviewReason", { length: 500 }),
    decisionKey: varchar("decisionKey", { length: 120 }).unique(
      "uq_purchase_charge_control_decision",
    ),
    decisionHash: char("decisionHash", { length: 64 }),
    appliedAt: timestamp("appliedAt"),
  },
  (table) => ({
    chargeStatusIdx: index("idx_purchase_charge_control_status").on(
      table.purchaseChargeId,
      table.status,
    ),
    branchStatusIdx: index("idx_purchase_charge_control_branch").on(
      table.branchId,
      table.status,
    ),
    chargeFk: foreignKey({
      name: "fk_pcharge_ctl_charge",
      columns: [table.purchaseChargeId],
      foreignColumns: [purchaseCharges.id],
    }),
    decisionShape: check(
      "chk_purchase_charge_control_decision",
      sql`(
        (${table.status} = 'PENDING' AND ${table.pendingGuard} IS NOT NULL AND ${table.reviewedBy} IS NULL AND ${table.reviewedAt} IS NULL AND ${table.decisionKey} IS NULL AND ${table.decisionHash} IS NULL AND ${table.appliedAt} IS NULL)
        OR (${table.status} = 'APPROVED' AND ${table.pendingGuard} IS NULL AND ${table.reviewedBy} IS NOT NULL AND ${table.reviewedAt} IS NOT NULL AND ${table.decisionKey} IS NOT NULL AND ${table.decisionHash} IS NOT NULL AND ${table.appliedAt} IS NOT NULL)
        OR (${table.status} IN ('REJECTED','STALE') AND ${table.pendingGuard} IS NULL AND ${table.reviewedBy} IS NOT NULL AND ${table.reviewedAt} IS NOT NULL AND ${table.decisionKey} IS NOT NULL AND ${table.decisionHash} IS NOT NULL AND ${table.appliedAt} IS NULL)
      )`,
    ),
    // ⭐ قرار المالك (٣/٩/٢٦): لا اعتماد ثانٍ بعد المالك — قيدُ maker-checker السابق
    // (`chk_purchase_charge_control_maker_checker`) أُسقط بالهجرة 0333؛ راجع التعليق
    // الموازي على `chk_purchase_return_request_maker_checker`.
  }),
);

export type PurchaseCharge = typeof purchaseCharges.$inferSelect;

export type PurchaseChargeAllocation = typeof purchaseChargeAllocations.$inferSelect;

/**
 * قضية نزاهة شراء تشغيلية. الرأس يحمل الحالة الحالية، فيما purchaseIntegrityCaseEvents
 * هو السجل غير القابل للتعديل لكل دليل وطلب وقرار.
 */
export const purchaseIntegrityCases = mysqlTable(
  "purchaseIntegrityCases",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    caseNumber: varchar("caseNumber", { length: 60 })
      .notNull()
      .unique("uq_purchase_integrity_case_number"),
    caseKey: varchar("caseKey", { length: 180 })
      .notNull()
      .unique("uq_purchase_integrity_case_key"),
    openGuard: varchar("openGuard", { length: 180 }).unique(
      "uq_purchase_integrity_open_guard",
    ),
    branchId: bigint("branchId", { mode: "number" })
      .notNull()
      .references(() => branches.id),
    supplierId: bigint("supplierId", { mode: "number" }).references(
      () => suppliers.id,
    ),
    purchaseOrderId: bigint("purchaseOrderId", { mode: "number" }).references(
      () => purchaseOrders.id,
    ),
    goodsReceiptId: bigint("goodsReceiptId", { mode: "number" }).references(
      () => goodsReceipts.id,
    ),
    supplierInvoiceId: bigint("supplierInvoiceId", { mode: "number" }).references(
      () => supplierInvoices.id,
    ),
    purchaseReturnId: bigint("purchaseReturnId", { mode: "number" }).references(
      () => purchaseReturns.id,
    ),
    supplierPaymentId: bigint("supplierPaymentId", { mode: "number" }).references(
      () => supplierPayments.id,
    ),
    purchaseChargeId: bigint("purchaseChargeId", { mode: "number" }).references(
      () => purchaseCharges.id,
    ),
    code: mysqlEnum("code", [
      "GRN_WITHOUT_POSTED_INVOICE",
      "INVOICE_WITHOUT_GRN",
      "UNMATCHED_POSTED_INVOICE",
      "PAYMENT_EXCEEDS_INVOICE",
      "RETURN_EXCEEDS_MATCH",
      "RETURN_WITHOUT_SOURCE",
      "CHARGE_WITHOUT_EVIDENCE",
      "AP_LEDGER_MISMATCH",
      "GRNI_AGING",
      "DUPLICATE_SUPPLIER_DOCUMENT",
      "LEGACY_AP_CLASSIFICATION",
      "LEGACY_PAYMENT_ALLOCATION_AMBIGUOUS",
      "LEGACY_PAYMENT_EVIDENCE_INVALID",
      "LEGACY_PAYMENT_EXCEEDS_INVOICE",
      "PERIOD_CLOSE_BLOCKER",
      "OTHER",
    ]).notNull(),
    origin: mysqlEnum("origin", ["USER", "SYSTEM"])
      .default("USER")
      .notNull(),
    severity: mysqlEnum("severity", ["LOW", "MEDIUM", "HIGH", "CRITICAL"])
      .default("MEDIUM")
      .notNull(),
    status: mysqlEnum("status", [
      "OPEN",
      "IN_REVIEW",
      "PENDING_RESOLUTION",
      "RESOLVED",
      "DISMISSED",
    ])
      .default("OPEN")
      .notNull(),
    title: varchar("title", { length: 255 }).notNull(),
    description: varchar("description", { length: 1000 }).notNull(),
    detectedAmount: decimal("detectedAmount", { precision: 15, scale: 2 }),
    detectedAt: timestamp("detectedAt").defaultNow().notNull(),
    evidenceSnapshot: mediumtext("evidenceSnapshot").notNull(),
    evidenceHash: char("evidenceHash", { length: 64 }).notNull(),
    openedBy: int("openedBy").references(() => users.id),
    assignedTo: int("assignedTo").references(() => users.id),
    resolutionRequestKey: varchar("resolutionRequestKey", { length: 120 }).unique(
      "uq_purchase_integrity_resolution_request",
    ),
    resolutionRequestHash: char("resolutionRequestHash", { length: 64 }),
    resolutionRequestedBy: int("resolutionRequestedBy").references(
      () => users.id,
    ),
    resolutionRequestedAt: timestamp("resolutionRequestedAt"),
    resolutionReason: varchar("resolutionReason", { length: 1000 }),
    resolutionEvidenceReference: varchar("resolutionEvidenceReference", {
      length: 500,
    }),
    pendingResolutionGuard: varchar("pendingResolutionGuard", {
      length: 180,
    }).unique("uq_purchase_integrity_resolution_pending"),
    decisionKey: varchar("decisionKey", { length: 120 }).unique(
      "uq_purchase_integrity_resolution_decision",
    ),
    decisionHash: char("decisionHash", { length: 64 }),
    resolutionDecision: mysqlEnum("resolutionDecision", [
      "APPROVE_RESOLVED",
      "APPROVE_DISMISSED",
      "REJECT",
    ]),
    resolvedBy: int("resolvedBy").references(() => users.id),
    resolvedAt: timestamp("resolvedAt"),
    decisionReason: varchar("decisionReason", { length: 1000 }),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  (table) => ({
    branchStatusIdx: index("idx_purchase_integrity_branch_status").on(
      table.branchId,
      table.status,
      table.severity,
    ),
    supplierCodeIdx: index("idx_purchase_integrity_supplier_code").on(
      table.supplierId,
      table.code,
    ),
    invoiceIdx: index("idx_purchase_integrity_invoice").on(
      table.supplierInvoiceId,
    ),
    evidenceUq: unique("uq_purchase_integrity_case_evidence").on(
      table.caseKey,
      table.evidenceHash,
    ),
    amountShape: check(
      "chk_purchase_integrity_detected_amount",
      sql`${table.detectedAmount} IS NULL OR ${table.detectedAmount} >= 0`,
    ),
    openerShape: check(
      "chk_purchase_integrity_opener",
      sql`(${table.origin} = 'USER' AND ${table.openedBy} IS NOT NULL) OR (${table.origin} = 'SYSTEM' AND ${table.openedBy} IS NULL)`,
    ),
    resolutionShape: check(
      "chk_purchase_integrity_resolution",
      sql`(
        (${table.status} IN ('OPEN','IN_REVIEW') AND ${table.pendingResolutionGuard} IS NULL AND ${table.resolutionRequestKey} IS NULL AND ${table.resolutionRequestedBy} IS NULL AND ${table.resolutionRequestedAt} IS NULL AND ${table.decisionKey} IS NULL AND ${table.resolvedBy} IS NULL AND ${table.resolvedAt} IS NULL)
        OR (${table.status} = 'PENDING_RESOLUTION' AND ${table.pendingResolutionGuard} IS NOT NULL AND ${table.resolutionRequestKey} IS NOT NULL AND ${table.resolutionRequestHash} IS NOT NULL AND ${table.resolutionRequestedBy} IS NOT NULL AND ${table.resolutionRequestedAt} IS NOT NULL AND ${table.resolutionReason} IS NOT NULL AND ${table.decisionKey} IS NULL AND ${table.resolvedBy} IS NULL AND ${table.resolvedAt} IS NULL)
        OR (${table.status} IN ('RESOLVED','DISMISSED') AND ${table.pendingResolutionGuard} IS NULL AND ${table.resolutionRequestKey} IS NOT NULL AND ${table.resolutionRequestHash} IS NOT NULL AND ${table.resolutionRequestedBy} IS NOT NULL AND ${table.resolutionRequestedAt} IS NOT NULL AND ${table.decisionKey} IS NOT NULL AND ${table.decisionHash} IS NOT NULL AND ${table.resolutionDecision} IN ('APPROVE_RESOLVED','APPROVE_DISMISSED') AND ${table.resolvedBy} IS NOT NULL AND ${table.resolvedAt} IS NOT NULL AND ${table.decisionReason} IS NOT NULL)
      )`,
    ),
    // `chk_purchase_integrity_resolution_sod` أُسقط بالهجرة 0336 للسماح للمالك
    // النشط بحسم طلبه عبر مسار القرار القانوني نفسه.
  }),
);

/** سجل قضية append-only؛ trigger 0306 يمنع UPDATE وDELETE حتى من الكتّاب القدماء. */
export const purchaseIntegrityCaseEvents = mysqlTable(
  "purchaseIntegrityCaseEvents",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    eventKey: varchar("eventKey", { length: 160 })
      .notNull()
      .unique("uq_purchase_integrity_event_key"),
    caseId: bigint("caseId", { mode: "number" })
      .notNull()
      .references(() => purchaseIntegrityCases.id),
    branchId: bigint("branchId", { mode: "number" })
      .notNull()
      .references(() => branches.id),
    eventType: mysqlEnum("eventType", [
      "OPENED",
      "EVIDENCE_ADDED",
      "REVIEW_STARTED",
      "ASSIGNED",
      "RESOLUTION_REQUESTED",
      "RESOLUTION_APPROVED",
      "RESOLUTION_REJECTED",
      "DISMISSED",
      "REOPENED",
    ]).notNull(),
    actorType: mysqlEnum("actorType", ["USER", "SYSTEM"])
      .default("USER")
      .notNull(),
    previousStatus: mysqlEnum("previousStatus", [
      "OPEN",
      "IN_REVIEW",
      "PENDING_RESOLUTION",
      "RESOLVED",
      "DISMISSED",
    ]),
    newStatus: mysqlEnum("newStatus", [
      "OPEN",
      "IN_REVIEW",
      "PENDING_RESOLUTION",
      "RESOLVED",
      "DISMISSED",
    ]).notNull(),
    payloadCanonical: mediumtext("payloadCanonical").notNull(),
    payloadHash: char("payloadHash", { length: 64 }).notNull(),
    evidenceReference: varchar("evidenceReference", { length: 500 }),
    reason: varchar("reason", { length: 1000 }).notNull(),
    actorId: int("actorId").references(() => users.id),
    counterpartyActorId: int("counterpartyActorId").references(() => users.id),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  (table) => ({
    eventHashUq: unique("uq_purchase_integrity_event_hash").on(
      table.caseId,
      table.payloadHash,
    ),
    caseDateIdx: index("idx_purchase_integrity_event_case_date").on(
      table.caseId,
      table.createdAt,
    ),
    branchTypeIdx: index("idx_purchase_integrity_event_branch_type").on(
      table.branchId,
      table.eventType,
    ),
    // `chk_purchase_integrity_event_sod` أُسقط بالهجرة 0336؛ سلطة الاستثناء
    // تُحسم من users داخل الخدمة ولا يمكن تمثيلها في CHECK أحادي الجدول.
    actorShape: check(
      "chk_purchase_integrity_event_actor",
      sql`(${table.actorType} = 'USER' AND ${table.actorId} IS NOT NULL) OR (${table.actorType} = 'SYSTEM' AND ${table.actorId} IS NULL AND ${table.eventType} IN ('OPENED','EVIDENCE_ADDED'))`,
    ),
  }),
);

export type PurchaseIntegrityCase = typeof purchaseIntegrityCases.$inferSelect;

export type PurchaseIntegrityCaseEvent = typeof purchaseIntegrityCaseEvents.$inferSelect;

/** تذكيرات الذمم الدائنة (AP reminders) — مرآة `arReminders`: مراجعة يومية لموردين ندين لهم منذ ≥٧ أيام
 *  → إرسال واتساب يدوي (تنسيق سداد/طلب كشف) أو تخطٍّ موثَّق. لا يمسّ الدفتر ولا الأموال — سجلّ فعلٍ فقط.
 *  التبريد ٧ أيام + تاريخ وعدنا بالسداد نظير AR تماماً. snapshots لحظية للتدقيق التاريخي. */
export const apReminders = mysqlTable(
  "apReminders",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    supplierId: bigint("supplierId", { mode: "number" })
      .notNull()
      .references(() => suppliers.id),
    branchId: bigint("branchId", { mode: "number" })
      .notNull()
      .references(() => branches.id),
    /** الرصيد الدائن الفعلي (المستحقّ للمورد علينا) وقت التذكير. */
    totalUnpaidSnapshot: decimal("totalUnpaidSnapshot", {
      precision: 15,
      scale: 2,
    }).notNull(),
    /** أقدم أمر شراء غير مسدَّد (DATE، YYYY-MM-DD كنصّ). لحساب أيام التأخّر تاريخياً. */
    oldestPoDate: date("oldestPoDate", { mode: "string" }).notNull(),
    /** عدد أيام تأخّر أقدم أمر شراء وقت التذكير (metadata، لا يُعاد حسابها). */
    daysOverdue: int("daysOverdue").notNull(),
    /** نصّ رسالة الواتساب المرسَلة (بعد sanitizeForWhatsApp) — snapshot للتدقيق. */
    messageBody: text("messageBody").notNull(),
    status: mysqlEnum("apReminderStatus", ["SENT", "SKIPPED"]).notNull(),
    /** سبب التخطّي (nullable — يُملأ فقط عند status='SKIPPED'). */
    skipReason: varchar("skipReason", { length: 255 }),
    /** تاريخ وعدنا بالسداد (اختياري، YYYY-MM-DD). حين مُلئ يوم التخطّي ⇒ المورد يُعاد إظهاره
     *  في القائمة يوم الوعد نفسه (يتخطّى تبريد ٧ أيام) بشارة «موعود اليوم» لمتابعة السداد. */
    promisedDate: date("promisedDate", { mode: "string" }),
    /** وسيلة الإرسال: MANUAL (زر شاشة المتابعة القائمة) أو API (قالب Meta معتمَد، S4/S5).
     *  NULL للسجلّات القديمة قبل هذه الهجرة (يدويّة فعلياً). */
    sentVia: mysqlEnum("sentVia", ["MANUAL", "API"]),
    createdBy: int("createdBy")
      .notNull()
      .references(() => users.id),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  (table) => ({
    supplierCreatedIdx: index("idx_ap_reminders_supplier_created").on(
      table.supplierId,
      table.createdAt,
    ),
    branchCreatedIdx: index("idx_ap_reminders_branch_created").on(
      table.branchId,
      table.createdAt,
    ),
  }),
);

export type ApReminder = typeof apReminders.$inferSelect;

export type InsertApReminder = typeof apReminders.$inferInsert;
