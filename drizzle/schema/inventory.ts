import {
  int,
  bigint,
  tinyint,
  char,
  decimal,
  varchar,
  text,
  mediumtext,
  timestamp,
  mysqlEnum,
  mysqlTable,
  boolean,
  json,
  index,
  unique,
  primaryKey,
  foreignKey,
  check,
} from "drizzle-orm/mysql-core";
import { sql } from "drizzle-orm";
import { quantityColumn } from "../quantityColumn";
import { branches, customers, suppliers, users } from "./coreAndIdentity";
import { productUnits, productVariants } from "./catalog";
import { workOrders } from "./workOrdersAndPrint";
import { invoices } from "./salesAndReturns";
import { expenses } from "./cashAndAccounting";

/* ============================ بضاعة الأمانة: السندات (ش٢، هجرة 0092) ============================ */

/** سند حركة أمانة (إيداع/سحب/استبدال) — نهائيّ فور ترحيله (بلا status ولا حذف؛ التصحيح بسند معاكس).
 *  راجع docs/consignment-design-2026-07-20.md §٧. (productVariants مُعرَّف أدناه — مرجع كسول.) */
export const consignmentNotes = mysqlTable(
  "consignmentNotes",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    // CSN-{branchId}-{YYYYMMDD}-{seq5} بنمط nextInvoiceNumber (GET_LOCK) + قيد فريد.
    noteNumber: varchar("noteNumber", { length: 32 }).notNull(),
    noteType: mysqlEnum("noteType", [
      "DEPOSIT",
      "WITHDRAW",
      "EXCHANGE",
    ]).notNull(),
    consignorId: bigint("consignorId", { mode: "number" })
      .notNull()
      .references(() => suppliers.id),
    branchId: bigint("branchId", { mode: "number" })
      .notNull()
      .references(() => branches.id),
    // idempotency (نمط 0090/0051): UUID لكل فتح نموذج ⇒ إعادة الإرسال تعيد السند نفسه.
    clientRequestId: varchar("clientRequestId", { length: 64 }),
    requestPayloadHash: varchar("requestPayloadHash", { length: 64 }),
    notes: text("notes"),
    // مرفق صورة السند الموقَّع (إلزاميّ خادمياً للسحب/الاستبدال) — نمط receipts.attachmentUrl (0047).
    attachmentUrl: mediumtext("attachmentUrl"),
    createdBy: bigint("createdBy", { mode: "number" }),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  (t) => ({
    numberUq: unique("uq_consign_note_number").on(t.noteNumber),
    requestUq: unique("uq_consign_note_request").on(t.clientRequestId),
    consignorIdx: index("idx_cn_consignor").on(t.consignorId, t.createdAt),
    branchIdx: index("idx_cn_branch").on(t.branchId, t.createdAt),
  }),
);

export type ConsignmentNote = typeof consignmentNotes.$inferSelect;

/** أسطر سند الأمانة — lineDirection يميّز الاتجاه (الاستبدال: أسطر OUT مسحوبة + أسطر IN مودَعة). */
export const consignmentNoteLines = mysqlTable(
  "consignmentNoteLines",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    noteId: bigint("noteId", { mode: "number" })
      .notNull()
      .references(() => consignmentNotes.id, { onDelete: "cascade" }),
    lineDirection: mysqlEnum("lineDirection", ["IN", "OUT"]).notNull(),
    variantId: bigint("variantId", { mode: "number" })
      .notNull()
      .references(() => productVariants.id),
    productUnitId: bigint("productUnitId", { mode: "number" }).notNull(),
    quantity: decimal("quantity", { precision: 15, scale: 3 }).notNull(),
    baseQuantity: int("baseQuantity").notNull(),
    // لقطة حصة الوحدة الأساس لحظة السند — توثيقيّة للطباعة فقط (الالتزام الفعلي يُلتقَط لحظة البيع في ش٣).
    unitShareSnapshot: decimal("unitShareSnapshot", { precision: 15, scale: 2 })
      .default("0")
      .notNull(),
    notes: text("notes"),
  },
  (t) => ({
    noteIdx: index("idx_cnl_note").on(t.noteId),
    variantIdx: index("idx_cnl_variant").on(t.variantId),
  }),
);

export type ConsignmentNoteLine = typeof consignmentNoteLines.$inferSelect;

/** حاجز تفعيل إسقاط المخزون؛ لا تنشئه أو تصلحه معاملات الأعمال. */
export const inventoryProjectionState = mysqlTable(
  "inventoryProjectionState",
  {
    id: tinyint("id").primaryKey(),
    readyVersion: int("readyVersion").default(0).notNull(),
    activatedCommit: varchar("activatedCommit", { length: 40 }),
    activatedAt: timestamp("activatedAt"),
  },
  (table) => ({
    singleton: check("chk_inventory_projection_singleton", sql`${table.id} = 1`),
  }),
);

/* ============================ المخزون لكل (متغيّر × فرع) ============================ */

/** رصيد المخزون بالوحدة الأساس لكل متغيّر في كل فرع. */
export const branchStock = mysqlTable(
  "branchStock",
  {
    id: bigint("id", { mode: "number" }).autoincrement().notNull(),
    variantId: bigint("variantId", { mode: "number" })
      .notNull()
      .references(() => productVariants.id, { onDelete: "cascade" }),
    branchId: bigint("branchId", { mode: "number" })
      .notNull()
      .references(() => branches.id),
    // DB-01: لا CHECK(quantity>=0) — خدمات الطباعة (allowNegative) تَدفع الرصيد سالباً عمداً (قرار عمل)؛
    // حارس البيع الزائد تطبيقيّ للبيع العاديّ. أُقصِي من 0018 لأنّ قيد القاعدة يَكسر بيع الطباعة.
    quantity: quantityColumn("quantity").default(0).notNull(),
    // آخر جرد معتمد شمل هذا الصنف في هذا الفرع — يغذّي «آخر جرد» والجرد الدوري ABC.
    lastCountedAt: timestamp("lastCountedAt"),
    // «الافتتاح التدريجي» (١٨/٧): متى ثُبِّت الرصيد الافتتاحي لهذا (الصنف×الفرع) — NULL = غير مُفتتَح
    // فيُسمح ببيعه بالسالب نقدياً أثناء «وضع الافتتاح» المؤقّت. يُثبَّت من اعتماد جرد افتتاحي أو
    // إنشاء/استيراد منتج بمخزون افتتاحي، والافتتاح مرّة واحدة لكل (صنف×فرع) — لا يُعاد.
    openedAt: timestamp("openedAt"),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  (table) => ({
    // 0415: cluster stock by its real identity; keep stable generated IDs.
    // Managed SQL makes uq_stock_id INVISIBLE: a covering ID scan can lock
    // unrelated stock rows. drizzle-kit cannot express index visibility.
    variantBranchPk: primaryKey({ columns: [table.variantId, table.branchId] }),
    idUq: unique("uq_stock_id").on(table.id),
    branchIdx: index("idx_stock_branch").on(table.branchId),
    // S1 (٢٩/٦/٢٦): تنبيهات نقص المخزون (branchId+quantity) وكشف الجرد المتقادم (branchId+lastCountedAt). هجرة 0031.
    branchQtyIdx: index("idx_stock_branch_qty").on(
      table.branchId,
      table.quantity,
    ),
    branchCountedIdx: index("idx_stock_branch_counted").on(
      table.branchId,
      table.lastCountedAt,
    ),
  }),
);

export type BranchStock = typeof branchStock.$inferSelect;

export type InsertBranchStock = typeof branchStock.$inferInsert;

/** سجل حركات المخزون (بالوحدة الأساس). التحويل بين الفروع = حركتان. */
export const inventoryMovements = mysqlTable(
  "inventoryMovements",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    variantId: bigint("variantId", { mode: "number" })
      .notNull()
      .references(() => productVariants.id),
    branchId: bigint("branchId", { mode: "number" })
      .notNull()
      .references(() => branches.id),
    movementType: mysqlEnum("movementType", [
      "IN",
      "OUT",
      "ADJUST",
      "RETURN",
      "TRANSFER_IN",
      "TRANSFER_OUT",
    ]).notNull(),
    // الكمية بالوحدة الأساس (موجبة دائماً؛ الاتجاه من النوع).
    quantity: quantityColumn("quantity").notNull(),
    // ⭐ P1-#3 (٢٥/٨): الدلتا الموقَّعة — يُعبَّأ على كل كتابة (applyMovement + setStock)، ويُستخدم
    // كمصدرٍ رخيصٍ للـSQL لبناء تقارير المطابقة (`Σ signedDelta = رصيد الفرع`) بلا Parsing للنصّ.
    // NULL مسموحٌ للتوافق مع الصفوف القائمة قبل هذه الهجرة (تُملأ backfill في 0265). القرّاء الجدد
    // يفضّلونه على `signedMoveQty` — يبقى الأخير fallback نصّياً للـidempotency في القراءة القديمة.
    signedDelta: quantityColumn("signedDelta"),
    referenceType: varchar("referenceType", { length: 24 }),
    referenceId: bigint("referenceId", { mode: "number" }),
    documentNumber: varchar("documentNumber", { length: 100 }),
    relatedBranchId: bigint("relatedBranchId", { mode: "number" }),
    notes: text("notes"),
    createdBy: int("createdBy").references(() => users.id),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  (table) => ({
    variantIdx: index("idx_move_variant").on(table.variantId),
    // ملاحظة: idx_move_branch حُذف في 0440 — بادئة مكرّرة من idx_move_branch_date و idx_move_branch_variant_type.
    typeIdx: index("idx_move_type").on(table.movementType),
    refIdx: index("idx_move_ref").on(table.referenceType, table.referenceId),
    docNumIdx: index("idx_move_doc_number").on(table.documentNumber),
    dateIdx: index("idx_move_date").on(table.createdAt),
    // S1 (٢٩/٦/٢٦): حركات الفرع بالتاريخ (كاردكس/إعادة طلب) + تسوية الجرد لكل صنف. هجرة 0031.
    branchDateIdx: index("idx_move_branch_date").on(
      table.branchId,
      table.createdAt,
    ),
    branchVariantTypeIdx: index("idx_move_branch_variant_type").on(
      table.branchId,
      table.variantId,
      table.movementType,
    ),
    branchVariantDeltaIdx: index("idx_move_branch_variant_delta").on(
      table.branchId,
      table.variantId,
      table.signedDelta,
    ),
  }),
);

export type InventoryMovement = typeof inventoryMovements.$inferSelect;

export type InsertInventoryMovement = typeof inventoryMovements.$inferInsert;

/** طلبات تسوية المخزون المُعلَّقة (فصل مهام #٦، الشريحة ٢): التسوية المباشرة عملية حسّاسة ⇒ تُنشأ
 *  **معلَّقةً بلا تغيير مخزون** ويعتمدها مديرٌ آخر (SOD: المُعتمِد ≠ المُنشئ) فيُطبَّق setStock + قيد ADJUST. */
export const stockAdjustmentRequests = mysqlTable(
  "stockAdjustmentRequests",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    variantId: bigint("variantId", { mode: "number" })
      .notNull()
      .references(() => productVariants.id),
    branchId: bigint("branchId", { mode: "number" })
      .notNull()
      .references(() => branches.id),
    targetQuantity: quantityColumn("targetQuantity").notNull(),
    // لقطة الرصيد لحظة الطلب — يُرفَض الاعتماد إن اختلف الرصيد الحيّ عنها (تفاؤليّ) لمنع محو حركاتٍ
    // وقعت في نافذة الاعتماد وترحيل ربحٍ/خسارةٍ وهميّة (المراجعة العدائية C1).
    expectedQuantity: quantityColumn("expectedQuantity").notNull(),
    notes: varchar("notes", { length: 500 }),
    // سببُ التسوية (P2-#3، ٢٥/٨) — اختياريٌّ للتوافق مع الصفوف القائمة (NULL = «غير محدَّد»).
    // الأسباب الحسّاسة (DAMAGE/LOSS/THEFT) تُلزم `attachmentUrl` أدناه على مستوى الخدمة.
    // ⚠️ أوّل معامل mysqlEnum = اسم العمود (لا اسم النوع) — راجع [[mysqlenum-column-name-prod-only-break-2026-08-21]].
    reason: mysqlEnum("reason", [
      "STOCK_TAKE",
      "DAMAGE",
      "LOSS",
      "THEFT",
      "SAMPLE",
      "INTERNAL_USE",
      "GIFT",
      "CORRECTION",
      "OTHER",
    ]),
    // مرفق إثبات (data URL لصورةٍ مضغوطة) — إلزاميّ للأسباب الحسّاسة، اختياريّ لغيرها. النمطُ نظير
    // `receipts.attachmentUrl` (mediumtext ⇒ يتّسع لـ~16MB وهو كافٍ للصور المضغوطة).
    attachmentUrl: mediumtext("attachmentUrl"),
    status: mysqlEnum("stockAdjustmentStatus", [
      "PENDING_APPROVAL",
      "APPROVED",
      "REJECTED",
    ])
      .default("PENDING_APPROVAL")
      .notNull(),
    createdBy: int("createdBy")
      .notNull()
      .references(() => users.id),
    approvedBy: int("approvedBy").references(() => users.id), // المُعتمِد (≠ المُنشئ) — NULL حتى الحسم
    approvedAt: timestamp("approvedAt"),
    appliedMovementId: bigint("appliedMovementId", { mode: "number" }), // حركة المخزون المُطبَّقة عند الاعتماد
    rejectionReason: varchar("rejectionReason", { length: 500 }),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  (table) => ({
    statusBranchIdx: index("idx_stockadj_status_branch").on(
      table.status,
      table.branchId,
    ),
    variantIdx: index("idx_stockadj_variant").on(table.variantId),
  }),
);

export type StockAdjustmentRequest =
  typeof stockAdjustmentRequests.$inferSelect;

/* ==================== عتبات المخزون المخصّصة للفرع (تقرير المراجعة P1-#4، ٢٥/٨) ====================
 *
 * `productVariants.minStock`/`reorderPoint` عالميّة على مستوى المتغيّر ⇒ الفرعُ سريع الدوران
 * والبطيء يتلقّيان نفس التنبيه بنفس الحدّ، وهو ما يُنبِّه عليه تقرير الفحص التشغيليّ (٢٥/٨).
 * هذا الجدول يحمل **override** لكل (متغيّر × فرع)؛ العتبةُ الفرعيّة إن وُجدت تسود، وإلّا يُستعمل
 * الافتراض المخزَّن على المتغيّر (fallback). أعمدةُ المتغيّر تبقى كما هي (توافق ⇒ صفر أثر تحميل).
 * الاستعلاماتُ الرئيسة (`listReorderAlerts` وشاشة الرصيد الحيّ) تقرأ عبر LEFT JOIN + COALESCE.
 * القارئُ العامّ (dashboard/reports) يبقى على الافتراض حتى يُطلَب توسيعُه بشريحةٍ لاحقة.
 */
export const variantBranchThresholds = mysqlTable(
  "variantBranchThresholds",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    variantId: bigint("variantId", { mode: "number" })
      .notNull()
      .references(() => productVariants.id, { onDelete: "cascade" }),
    branchId: bigint("branchId", { mode: "number" })
      .notNull()
      .references(() => branches.id, { onDelete: "cascade" }),
    /** override الحدّ الأدنى؛ NULL = ورث الافتراضَ من `productVariants.minStock`. */
    minStock: int("minStock"),
    /** override حدّ إعادة الطلب؛ NULL = ورث الافتراضَ من `productVariants.reorderPoint`. */
    reorderPoint: int("reorderPoint"),
    updatedBy: int("updatedBy").references(() => users.id, { onDelete: "set null" }),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  (table) => ({
    // مفتاح الاتّحاد وحمايةٌ من التكرار: صفٌّ واحد لكل (متغيّر × فرع). القيدُ الفريد يُلتقط من الشاشة
    // بـER_DUP_ENTRY فيتحوّل إلى upsert عبر ON DUPLICATE KEY UPDATE في الطبقة العليا.
    vbtUq: unique("uq_vbt_variant_branch").on(table.variantId, table.branchId),
    branchIdx: index("idx_vbt_branch").on(table.branchId),
  }),
);

export type VariantBranchThreshold = typeof variantBranchThresholds.$inferSelect;

/* ==================== إعادة تقييم تكلفة المخزون (حوكمة التكلفة — تدقيق ٢٧/٧ H3/H4) ====================
 *
 * `productVariants.costPrice` مصدر الحقيقة الوحيد لتقييم المخزون في الميزانية ولتكلفة البضاعة
 * المباعة. تعديلُه يدوياً على صنفٍ **له رصيد** يحرّك أصلَ المخزون ⇒ تتحرّك حقوق الملكية (الرصيد
 * المُكمِّل) بلا سطرٍ مقابلٍ في قائمة الدخل — فأُغلق ذلك المسار (`services/costRevaluation.ts`).
 * هذا الجدول هو **المسار المحكوم البديل**: مستندٌ صريح بغرضٍ محاسبيّ وسببٍ مكتوب، يعتمده مديرٌ
 * ثانٍ (فصل المهام)، فيُرحَّل عند الاعتماد قيدُ ADJUST بقيمة `Δالتكلفة × الكمية` **لكل فرعٍ** له
 * رصيد — ومن ثمّ يخضع تلقائياً لحارس إقفال الفترة (`postEntry` ⇒ `assertPeriodOpen`).
 */
export const costRevaluationRequests = mysqlTable(
  "costRevaluationRequests",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    variantId: bigint("variantId", { mode: "number" })
      .notNull()
      .references(() => productVariants.id),
    /** فرع الطالب — للفلترة والعزل؛ التكلفة نفسها عامّة لكل الفروع (عمودٌ على المتغيّر لا على الفرع). */
    branchId: bigint("branchId", { mode: "number" })
      .notNull()
      .references(() => branches.id),
    oldCost: decimal("oldCost", { precision: 15, scale: 2 }).notNull(),
    newCost: decimal("newCost", { precision: 15, scale: 2 }).notNull(),
    /**
     * الغرض المحاسبيّ — هو ما يحدّد الحساب المقابل، ولذلك لا يُقبل طلبٌ بلا غرض:
     * CORRECTION = تصحيح تكلفةٍ أُدخلت خطأً (الاتجاهان)، IMPAIRMENT = هبوط قيمة/تقادم (نزولاً فقط).
     */
    purpose: mysqlEnum("costRevaluationPurpose", [
      "CORRECTION",
      "IMPAIRMENT",
    ]).notNull(),
    reason: varchar("reason", { length: 1000 }).notNull(),
    /** لقطة إجمالي الكمية المملوكة لحظة الطلب — يُرفَض الاعتماد إن انحرفت (قيمة القيد تتبعها). */
    expectedQuantity: quantityColumn("expectedQuantity").notNull(),
    /** لقطة الكمية لكل فرع: `[{ branchId, quantity }]` — منها تُشتقّ قيود الاعتماد فرعاً فرعاً. */
    branchQuantities: json("branchQuantities"),
    /** أثر القيمة المتوقَّع = (newCost − oldCost) × expectedQuantity — يُعرَض قبل الاعتماد. */
    expectedValueDelta: decimal("expectedValueDelta", {
      precision: 15,
      scale: 2,
    }).notNull(),
    status: mysqlEnum("costRevaluationStatus", [
      "PENDING_APPROVAL",
      "APPROVED",
      "REJECTED",
    ])
      .default("PENDING_APPROVAL")
      .notNull(),
    createdBy: int("createdBy")
      .notNull()
      .references(() => users.id),
    approvedBy: int("approvedBy").references(() => users.id),
    approvedAt: timestamp("approvedAt"),
    rejectionReason: varchar("rejectionReason", { length: 500 }),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  (table) => ({
    statusIdx: index("idx_costreval_status").on(table.status, table.branchId),
    variantIdx: index("idx_costreval_variant").on(table.variantId),
  }),
);

export type CostRevaluationRequest =
  typeof costRevaluationRequests.$inferSelect;

/* ============================ موجات تغيير تكلفة المخزون ============================
 *
 * مستندٌ جماعيّ مستقلّ عن موجات سعر البيع. لا يغيّر شيئاً عند الإنشاء: يجمّد تكلفة كل
 * متغيّر وكمياته حسب الفروع وأثره الدفتري، ثم يحتاج اعتمادين من مستخدمين مختلفين عن المنشئ.
 * الاعتماد الثاني يعيد فحص اللقطة ويطبّق الموجة كاملةً داخل معاملة واحدة؛ أي انحراف يجعلها
 * CONFLICTED بلا تطبيق جزئي. سجل الأحداث يحمل لقطةً موقّعة بالبصمة في كل مرحلة.
 */
export const costUpdateWaves = mysqlTable(
  "costUpdateWaves",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    branchId: bigint("branchId", { mode: "number" })
      .notNull()
      .references(() => branches.id),
    name: varchar("name", { length: 255 }).notNull(),
    description: text("description"),
    reason: varchar("reason", { length: 1000 }).notNull(),
    purpose: mysqlEnum("costWavePurpose", ["CORRECTION", "IMPAIRMENT"]).notNull(),
    ruleType: mysqlEnum("costWaveRuleType", [
      "SET_COST",
      "INCREASE_AMOUNT",
      "DECREASE_AMOUNT",
      "INCREASE_PERCENT",
      "DECREASE_PERCENT",
    ]).notNull(),
    changeValue: decimal("changeValue", { precision: 15, scale: 4 }).notNull(),
    /** نطاق الطلب كاملاً؛ لا يعاد استنتاجه من واجهة المستخدم بعد الإرسال. */
    scopeJson: json("scopeJson").notNull(),
    skippedJson: json("skippedJson").notNull(),
    previewFingerprint: char("previewFingerprint", { length: 64 }).notNull(),
    itemCount: int("itemCount").notNull(),
    skippedCount: int("skippedCount").default(0).notNull(),
    expectedQuantity: quantityColumn("expectedQuantity").notNull(),
    inventoryValueBefore: decimal("inventoryValueBefore", { precision: 20, scale: 2 }).notNull(),
    inventoryValueAfter: decimal("inventoryValueAfter", { precision: 20, scale: 2 }).notNull(),
    expectedValueDelta: decimal("expectedValueDelta", { precision: 20, scale: 2 }).notNull(),
    /** صحيح حين تشمل اللقطة رصيداً في فرع غير فرع المستند؛ لا يراه إلا من يملك سلطة عامة. */
    isCrossBranch: boolean("isCrossBranch").default(false).notNull(),
    requiredApprovals: tinyint("requiredApprovals").default(2).notNull(),
    approvalCount: tinyint("approvalCount").default(0).notNull(),
    status: mysqlEnum("costWaveStatus", [
      "PENDING_APPROVAL",
      "APPLIED",
      "REJECTED",
      "CONFLICTED",
    ])
      .default("PENDING_APPROVAL")
      .notNull(),
    createdBy: int("createdBy")
      .notNull()
      .references(() => users.id),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    appliedBy: int("appliedBy").references(() => users.id),
    appliedAt: timestamp("appliedAt"),
    rejectedBy: int("rejectedBy").references(() => users.id),
    rejectedAt: timestamp("rejectedAt"),
    rejectionReason: varchar("rejectionReason", { length: 1000 }),
    conflictReason: varchar("conflictReason", { length: 1000 }),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  (table) => ({
    statusCreatedIdx: index("idx_costwave_status_id").on(table.status, table.id),
    creatorIdx: index("idx_costwave_creator_id").on(table.createdBy, table.id),
    branchIdx: index("idx_costwave_branch_id").on(table.branchId, table.id),
    approvalsCheck: check(
      "chk_costwave_approvals",
      sql`${table.requiredApprovals} = 2 AND ${table.approvalCount} BETWEEN 0 AND 2`,
    ),
    countsCheck: check(
      "chk_costwave_counts",
      sql`${table.itemCount} > 0 AND ${table.skippedCount} >= 0 AND ${table.expectedQuantity} >= 0`,
    ),
  }),
);

export const costUpdateWaveItems = mysqlTable(
  "costUpdateWaveItems",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    waveId: bigint("waveId", { mode: "number" })
      .notNull()
      .references(() => costUpdateWaves.id, { onDelete: "cascade" }),
    variantId: bigint("variantId", { mode: "number" })
      .notNull()
      .references(() => productVariants.id),
    productNameSnapshot: varchar("productNameSnapshot", { length: 255 }).notNull(),
    variantLabelSnapshot: varchar("variantLabelSnapshot", { length: 255 }),
    skuSnapshot: varchar("skuSnapshot", { length: 100 }),
    categoryNameSnapshot: varchar("categoryNameSnapshot", { length: 255 }),
    oldCost: decimal("oldCost", { precision: 15, scale: 2 }).notNull(),
    newCost: decimal("newCost", { precision: 15, scale: 2 }).notNull(),
    expectedQuantity: quantityColumn("expectedQuantity").notNull(),
    branchQuantities: json("branchQuantities").notNull(),
    inventoryValueBefore: decimal("inventoryValueBefore", { precision: 20, scale: 2 }).notNull(),
    inventoryValueAfter: decimal("inventoryValueAfter", { precision: 20, scale: 2 }).notNull(),
    expectedValueDelta: decimal("expectedValueDelta", { precision: 20, scale: 2 }).notNull(),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  (table) => ({
    waveVariantUq: unique("uq_costwave_item_variant").on(table.waveId, table.variantId),
    variantIdx: index("idx_costwave_item_variant").on(table.variantId),
    valueCheck: check(
      "chk_costwave_item_values",
      sql`${table.oldCost} >= 0 AND ${table.newCost} >= 0 AND ${table.expectedQuantity} >= 0`,
    ),
  }),
);

export const costUpdateWaveApprovals = mysqlTable(
  "costUpdateWaveApprovals",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    waveId: bigint("waveId", { mode: "number" })
      .notNull()
      .references(() => costUpdateWaves.id, { onDelete: "cascade" }),
    approverId: int("approverId")
      .notNull()
      .references(() => users.id),
    decision: mysqlEnum("costWaveDecision", ["APPROVED", "REJECTED"]).notNull(),
    reason: varchar("reason", { length: 1000 }),
    snapshotFingerprint: char("snapshotFingerprint", { length: 64 }).notNull(),
    decidedAt: timestamp("decidedAt").defaultNow().notNull(),
  },
  (table) => ({
    waveApproverUq: unique("uq_costwave_approval_actor").on(table.waveId, table.approverId),
    approverIdx: index("idx_costwave_approver").on(table.approverId, table.decidedAt),
  }),
);

export const costUpdateWaveEvents = mysqlTable(
  "costUpdateWaveEvents",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    waveId: bigint("waveId", { mode: "number" })
      .notNull()
      .references(() => costUpdateWaves.id, { onDelete: "cascade" }),
    stage: mysqlEnum("costWaveEventStage", [
      "SUBMITTED",
      "APPROVAL_1",
      "APPROVAL_2",
      "APPLIED",
      "REJECTED",
      "CONFLICTED",
    ]).notNull(),
    actorUserId: int("actorUserId")
      .notNull()
      .references(() => users.id),
    snapshotFingerprint: char("snapshotFingerprint", { length: 64 }).notNull(),
    snapshotJson: json("snapshotJson").notNull(),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  (table) => ({
    waveStageIdx: index("idx_costwave_event_wave_stage").on(
      table.waveId,
      table.stage,
      table.createdAt,
    ),
  }),
);

export type CostUpdateWave = typeof costUpdateWaves.$inferSelect;

export type CostUpdateWaveItem = typeof costUpdateWaveItems.$inferSelect;

export type CostUpdateWaveApproval = typeof costUpdateWaveApprovals.$inferSelect;

export type CostUpdateWaveEvent = typeof costUpdateWaveEvents.$inferSelect;

/* ============================ تحويلات المخزون بخطوتين (بالطريق ← استلام) ============================ */

/**
 * سند تحويل بين فرعين بخطوتين: الإرسال يخصم من المصدر فوراً (TRANSFER_OUT) ويضع البضاعة
 * «بالطريق» (لا تُحتسب في رصيد أي فرع)، والاستلام في الفرع الوجهة يطابق الكميات فعلياً
 * (TRANSFER_IN بالمستلَم فقط) — العجز يبقى موثَّقاً على السند سطراً بسطر.
 */
export const stockTransfers = mysqlTable(
  "stockTransfers",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    transferNumber: varchar("transferNumber", { length: 24 })
      .notNull()
      .unique("uq_transfer_number"),
    fromBranchId: bigint("fromBranchId", { mode: "number" })
      .notNull()
      .references(() => branches.id),
    toBranchId: bigint("toBranchId", { mode: "number" })
      .notNull()
      .references(() => branches.id),
    status: mysqlEnum("transferStatus", ["IN_TRANSIT", "RECEIVED", "CANCELLED"])
      .default("IN_TRANSIT")
      .notNull(),
    reason: varchar("reason", { length: 24 }),
    notes: text("notes"),
    // مجاميع بالوحدة الأساس (تُعرَض في القوائم بلا join على الأسطر).
    totalSentBase: quantityColumn("totalSentBase").default(0).notNull(),
    totalReceivedBase: quantityColumn("totalReceivedBase"),
    createdBy: int("createdBy").references(() => users.id),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    receivedBy: int("receivedBy").references(() => users.id),
    receivedAt: timestamp("receivedAt"),
    receiveNotes: text("receiveNotes"),
    cancelledBy: int("cancelledBy").references(() => users.id),
    cancelledAt: timestamp("cancelledAt"),
  },
  (table) => ({
    fromStatusIdx: index("idx_transfer_from_status").on(
      table.fromBranchId,
      table.status,
    ),
    toStatusIdx: index("idx_transfer_to_status").on(
      table.toBranchId,
      table.status,
    ),
    dateIdx: index("idx_transfer_date").on(table.createdAt),
  }),
);

export type StockTransfer = typeof stockTransfers.$inferSelect;

export const stockTransferLines = mysqlTable(
  "stockTransferLines",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    transferId: bigint("transferId", { mode: "number" })
      .notNull()
      .references(() => stockTransfers.id, { onDelete: "cascade" }),
    variantId: bigint("variantId", { mode: "number" })
      .notNull()
      .references(() => productVariants.id),
    quantitySent: quantityColumn("quantitySent").notNull(),
    // NULL حتى الاستلام؛ بعده = ما وصل فعلاً (0..المرسَل). الفرق = عجز نقل موثَّق.
    quantityReceived: quantityColumn("quantityReceived"),
    // ملاحظة السطر (إلزامية خادمياً عند وجود فرق بين المرسَل والمستلَم).
    note: varchar("note", { length: 255 }),
  },
  (table) => ({
    transferIdx: index("idx_tline_transfer").on(table.transferId),
    variantIdx: index("idx_tline_variant").on(table.variantId),
    transferVariantUq: unique("uq_tline_transfer_variant").on(
      table.transferId,
      table.variantId,
    ),
  }),
);

export type StockTransferLine = typeof stockTransferLines.$inferSelect;

/**
 * لقطة مكوّنات البكج وقت إرسال التحويل.
 *
 * سطر السند يبقى بكجاً واحداً في التشغيل والمطابقة، بينما حركات المخزون تُكتب على مكوّناته
 * الفعلية. اللقطة غير قابلة للتعديل بعد الإرسال، لذلك لا يغيّر تعديل وصفة البكج لاحقاً ما خرج
 * من المصدر أو ما يجب أن يدخل الوجهة/يعود عند الإلغاء.
 */
export const stockTransferLineBundleComponents = mysqlTable(
  "stockTransferLineBundleComponents",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    transferLineId: bigint("transferLineId", { mode: "number" }).notNull(),
    componentVariantId: bigint("componentVariantId", { mode: "number" }).notNull(),
    /** كمية المكوّن بالوحدة الأساس لكل بكج واحد. */
    componentBaseQuantity: int("componentBaseQuantity").notNull(),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  (table) => ({
    componentIdx: index("idx_stlbc_component").on(table.componentVariantId),
    lineComponentUq: unique("uq_stlbc_line_component").on(
      table.transferLineId,
      table.componentVariantId,
    ),
    quantityCheck: check(
      "chk_stlbc_qty",
      sql`${table.componentBaseQuantity} > 0`,
    ),
    lineFk: foreignKey({
      columns: [table.transferLineId],
      foreignColumns: [stockTransferLines.id],
      name: "fk_stlbc_line",
    }).onDelete("cascade"),
    componentFk: foreignKey({
      columns: [table.componentVariantId],
      foreignColumns: [productVariants.id],
      name: "fk_stlbc_component",
    }).onDelete("restrict"),
  }),
);

export type StockTransferLineBundleComponent =
  typeof stockTransferLineBundleComponents.$inferSelect;

/* ============================ الجرد والتسوية (Stocktake) ============================ */

/** جلسة جرد دورية: إنشاء (لقطة دفترية) → عدّ أعمى → مراجعة → اعتماد وتسوية ذرّية. */
export const stocktakeSessions = mysqlTable(
  "stocktakeSessions",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    code: varchar("code", { length: 30 }).notNull().unique(),
    name: varchar("name", { length: 255 }).notNull(),
    branchId: bigint("branchId", { mode: "number" })
      .notNull()
      .references(() => branches.id),
    scopeType: mysqlEnum("scopeType", [
      "FULL",
      "MOVING",
      "CATEGORY",
      "MANUAL",
    ]).notNull(),
    // وصف النطاق (JSON): { days?, categoryIds?, variantIds?, label }
    scopeDetail: text("scopeDetail"),
    // NORMAL = جرد دوري بكامل قيوده المالية؛ OPENING = «جرد افتتاحي» (الافتتاح التدريجي ١٨/٧): يثبّت
    // العدّ كرصيد افتتاحي (setStock بمرجع OPENING) **بلا قيدَي عجز/زيادة** ويختم branchStock.openedAt —
    // محصور بنافذة وضع الافتتاح وبمدير فأعلى وبتوقيعَين دائماً، ويستبعد المُفتتَح (مرّة واحدة لكل صنف×فرع).
    sessionType: mysqlEnum("sessionType", ["NORMAL", "OPENING"])
      .default("NORMAL")
      .notNull(),
    status: mysqlEnum("stocktakeStatus", [
      "COUNTING",
      "REVIEW",
      "APPROVED",
      "CANCELLED",
    ])
      .default("COUNTING")
      .notNull(),
    // جرد أعمى: بوابة العدّ لا تستلم الرصيد الدفتري إطلاقاً.
    blind: boolean("blind").default(true).notNull(),
    // «ضمن الحد» = pct ≤ thresholdPct و |القيمة| ≤ thresholdValue.
    thresholdPct: decimal("thresholdPct", { precision: 5, scale: 2 })
      .default("5.00")
      .notNull(),
    thresholdValue: decimal("thresholdValue", { precision: 15, scale: 2 })
      .default("25000.00")
      .notNull(),
    // فرق واحد |قيمته| > dualThreshold ⇒ توقيعان من مستخدمَين مختلفَين.
    dualThreshold: decimal("dualThreshold", { precision: 15, scale: 2 })
      .default("150000.00")
      .notNull(),
    directUnderThreshold: boolean("directUnderThreshold")
      .default(true)
      .notNull(),
    waNotify: boolean("waNotify").default(true).notNull(),
    dupPolicy: mysqlEnum("dupPolicy", ["VERIFY", "BLOCK"])
      .default("VERIFY")
      .notNull(),
    // أسلوب العدّ (وثيقة «الجرد بالباركود» ٢٢/٨): SCAN_REQUIRED = لا تُفتح بطاقة عدٍّ إلا بمسحٍ
    // فعليّ أو استثناء يدويّ محكوم؛ FREE = النقر الحر يفتح البطاقة (السلوك القديم). الافتراض في
    // القاعدة FREE للتوافق مع الجلسات القائمة قبل الميزة؛ والجلسة الجديدة تُنشأ SCAN_REQUIRED من
    // create.ts (قرار المالك) — راجع shared/stocktakeCountMethod.ts.
    countMethod: mysqlEnum("countMethod", ["SCAN_REQUIRED", "FREE"])
      .default("FREE")
      .notNull(),
    // حوكمة (م٥، وثيقة «الجرد بالباركود» ٢٢/٨): إن كانت true، لا تُعتمد الجلسة ما دام صنفٌ يتجاوز
    // الحدّ لم يُعَد عدّه فعلياً (RECOUNT) — قرار المدير وحده لا يكفي فوق الحدّ. الافتراض false
    // (توافق الجلسات القائمة والسلوك القديم). راجع reviewCore.buildBarriers.
    requireRecountOverThreshold: boolean("requireRecountOverThreshold")
      .default(false)
      .notNull(),
    notes: text("notes"),
    createdBy: int("createdBy").references(() => users.id),
    submittedAt: timestamp("submittedAt"),
    firstSignBy: int("firstSignBy").references(() => users.id),
    firstSignAt: timestamp("firstSignAt"),
    approvedBy: int("approvedBy").references(() => users.id),
    approvedAt: timestamp("approvedAt"),
    cancelledBy: int("cancelledBy").references(() => users.id),
    cancelledAt: timestamp("cancelledAt"),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  (table) => ({
    statusIdx: index("idx_stocktake_status").on(table.status),
    branchIdx: index("idx_stocktake_branch").on(table.branchId),
  }),
);

export type StocktakeSession = typeof stocktakeSessions.$inferSelect;

export type InsertStocktakeSession = typeof stocktakeSessions.$inferInsert;

/** تكليف عامل جرد (منطقة): رابط خارجي بـ PIN (hash) أو حساب داخلي. */
export const stocktakeAssignments = mysqlTable(
  "stocktakeAssignments",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    sessionId: bigint("sessionId", { mode: "number" })
      .notNull()
      .references(() => stocktakeSessions.id, { onDelete: "cascade" }),
    name: varchar("name", { length: 120 }).notNull(),
    method: mysqlEnum("method", ["PIN", "USER"]).notNull(),
    userId: int("userId").references(() => users.id),
    pinHash: varchar("pinHash", { length: 255 }),
    zone: varchar("zone", { length: 120 }),
    status: mysqlEnum("assignmentStatus", ["ACTIVE", "SUBMITTED", "REMOVED"])
      .default("ACTIVE")
      .notNull(),
    // أثر دورة حياة العامل: الإزالة إبطال وصول وليست حذفاً للسجل أو للعدّات المنفّذة.
    addedBy: int("addedBy").references(() => users.id),
    removedBy: int("removedBy").references(() => users.id),
    removedAt: timestamp("removedAt"),
    removalReason: varchar("removalReason", { length: 255 }),
    // قفل محاولات PIN الفاشلة (نمط قفل الحساب 5/15د).
    failedPinAttempts: int("failedPinAttempts").default(0).notNull(),
    lockedUntil: timestamp("lockedUntil"),
    lastActivityAt: timestamp("lastActivityAt"),
    submittedAt: timestamp("submittedAt"),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  (table) => ({
    sessionIdx: index("idx_stkassign_session").on(table.sessionId),
    sessionStatusIdx: index("idx_stkassign_session_status").on(
      table.sessionId,
      table.status,
    ),
  }),
);

export type StocktakeAssignment = typeof stocktakeAssignments.$inferSelect;

export type InsertStocktakeAssignment =
  typeof stocktakeAssignments.$inferInsert;

/** أصناف الجلسة: لقطة الرصيد الدفتري والتكلفة لحظة الإنشاء (جوهر الجرد الأعمى). */
export const stocktakeItems = mysqlTable(
  "stocktakeItems",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    sessionId: bigint("sessionId", { mode: "number" })
      .notNull()
      .references(() => stocktakeSessions.id, { onDelete: "cascade" }),
    assignmentId: bigint("assignmentId", { mode: "number" })
      .notNull()
      .references(() => stocktakeAssignments.id),
    variantId: bigint("variantId", { mode: "number" })
      .notNull()
      .references(() => productVariants.id),
    branchId: bigint("branchId", { mode: "number" })
      .notNull()
      .references(() => branches.id),
    // الرصيد الدفتري بالوحدة الأساس لحظة بدء الجلسة — لا يصل لبوابة العدّ أبداً.
    expectedQty: quantityColumn("expectedQty").notNull(),
    // تكلفة المتغيّر لحظة الإنشاء — تقييم الفرق يثبت عليها.
    unitCost: decimal("unitCost", { precision: 15, scale: 2 }).notNull(),
    // طلب إعادة العدّ: PENDING يحجب الاعتماد حتى يصل عدّ RECOUNT.
    recountStatus: mysqlEnum("recountStatus", ["PENDING", "DONE"]),
    recountRequestedBy: int("recountRequestedBy").references(() => users.id),
    recountReason: varchar("recountReason", { length: 255 }),
    recountRequestedAt: timestamp("recountRequestedAt"),
    // اعتماد مرحلي أثناء استمرار الجرد؛ التسوية المخزنية والمحاسبية تبقى عند الاعتماد النهائي.
    reviewApprovedBy: int("reviewApprovedBy").references(() => users.id),
    reviewApprovedAt: timestamp("reviewApprovedAt"),
    // بصمة نسخة العد/القرار التي اعتمدها المدير.
    reviewApprovedOperationId: bigint("reviewApprovedOperationId", {
      mode: "number",
    }),
    reviewApprovedQty: quantityColumn("reviewApprovedQty"),
    reviewApprovedSnapshotHash: varchar("reviewApprovedSnapshotHash", {
      length: 64,
    }),
    // آخر إعادة فتح صريحة؛ السجل الكامل append-only في stocktakeItemReviewEvents.
    reviewReopenedBy: int("reviewReopenedBy"),
    reviewReopenedAt: timestamp("reviewReopenedAt"),
    reviewReopenReason: varchar("reviewReopenReason", { length: 255 }),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  (table) => ({
    sessionVariantUq: unique("uq_stkitem_session_variant").on(
      table.sessionId,
      table.variantId,
    ),
    sessionIdx: index("idx_stkitem_session").on(table.sessionId),
    assignmentIdx: index("idx_stkitem_assignment").on(table.assignmentId),
    sessionReviewApprovedIdx: index("idx_stkitem_session_review_approved").on(
      table.sessionId,
      table.reviewApprovedAt,
    ),
    reviewApprovedOperationFk: foreignKey({
      name: "fk_stkitem_review_approved_operation",
      columns: [table.reviewApprovedOperationId],
      foreignColumns: [stocktakeCountOperations.id],
    }).onDelete("set null"),
    reviewReopenedByFk: foreignKey({
      name: "fk_stkitem_review_reopened_by",
      columns: [table.reviewReopenedBy],
      foreignColumns: [users.id],
    }),
  }),
);

export type StocktakeItem = typeof stocktakeItems.$inferSelect;

export type InsertStocktakeItem = typeof stocktakeItems.$inferInsert;

/** سجل العدّات: الأول + إعادة العدّ + التحقّقي (عدّ زميل بسياسة VERIFY) — كلها تبقى موثّقة. */
export const stocktakeCounts = mysqlTable(
  "stocktakeCounts",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    sessionId: bigint("sessionId", { mode: "number" })
      .notNull()
      .references(() => stocktakeSessions.id, { onDelete: "cascade" }),
    variantId: bigint("variantId", { mode: "number" })
      .notNull()
      .references(() => productVariants.id),
    assignmentId: bigint("assignmentId", { mode: "number" })
      .notNull()
      .references(() => stocktakeAssignments.id),
    kind: mysqlEnum("kind", ["FIRST", "RECOUNT", "VERIFY"]).notNull(),
    // بالوحدة الأساس (التحويل من وحدات الإدخال يتم قبل الحفظ).
    qty: quantityColumn("qty").notNull(),
    // تفصيل الإدخال متعدد الوحدات (JSON): {"كرتون":2,"قطعة":5} — للتدقيق.
    unitBreakdown: text("unitBreakdown"),
    // نسب العدّة إلى مصدرها (وثيقة «الجرد بالباركود» ٢٢/٨): مسح قارئ/كاميرا، أو استثناء يدويّ
    // محكوم، أو اختيار حر (FREE فقط). NULL للعدّات السابقة لهذه الميزة. التسمية والقواعد في
    // shared/stocktakeCountMethod.ts؛ الإثبات (إعادة حلّ الباركود) في submit.ts.
    entryMethod: mysqlEnum("entryMethod", [
      "SCAN_HID",
      "SCAN_CAMERA",
      "MANUAL_AUTHORIZED",
      "SEARCH_PICK",
    ]),
    // الباركود الممسوح فعلاً (كما وصل) — للتدقيق ولإثبات المطابقة الخادمية. NULL للإدخال اليدوي.
    scannedBarcode: varchar("scannedBarcode", { length: 64 }),
    countedByName: varchar("countedByName", { length: 120 }).notNull(),
    countedByUserId: int("countedByUserId").references(() => users.id),
    countedAt: timestamp("countedAt").defaultNow().notNull(),
    // VERIFY مخالف للعدّ الأول ⇒ تعارض يحجب الاعتماد حتى الفصل.
    isConflict: boolean("isConflict").default(false).notNull(),
    resolvedBy: int("resolvedBy").references(() => users.id),
    resolvedPick: mysqlEnum("resolvedPick", ["FIRST", "VERIFY"]),
    resolvedAt: timestamp("resolvedAt"),
    // idempotency لمزامنة طابور الأوفلاين — تكرار نفس الطلب لا يكرّر العدّ.
    clientRequestId: varchar("clientRequestId", { length: 64 }),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  (table) => ({
    sessionVariantIdx: index("idx_stkcount_session_variant").on(
      table.sessionId,
      table.variantId,
    ),
    assignmentIdx: index("idx_stkcount_assignment").on(table.assignmentId),
    // S1 (٢٩/٦/٢٦): تحليل جولات الجرد لكل (جلسة+نوع العدّة+وقت العدّ). هجرة 0031.
    sessionKindDateIdx: index("idx_stkcount_session_kind_date").on(
      table.sessionId,
      table.kind,
      table.countedAt,
    ),
    requestUq: unique("uq_stkcount_request").on(
      table.sessionId,
      table.clientRequestId,
    ),
  }),
);

export type StocktakeCount = typeof stocktakeCounts.$inferSelect;

export type InsertStocktakeCount = typeof stocktakeCounts.$inferInsert;

/** Append-only idempotency ledger for count.submit across offline devices. */
export const stocktakeCountOperations = mysqlTable(
  "stocktakeCountOperations",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    sessionId: bigint("sessionId", { mode: "number" })
      .notNull()
      .references(() => stocktakeSessions.id, { onDelete: "cascade" }),
    variantId: bigint("variantId", { mode: "number" })
      .notNull()
      .references(() => productVariants.id),
    assignmentId: bigint("assignmentId", { mode: "number" })
      .notNull()
      .references(() => stocktakeAssignments.id),
    clientRequestId: varchar("clientRequestId", { length: 64 }).notNull(),
    requestQty: quantityColumn("requestQty").notNull(),
    requestUnitBreakdown: text("requestUnitBreakdown"),
    resultKind: mysqlEnum("resultKind", [
      "FIRST",
      "RECOUNT",
      "VERIFY",
    ]).notNull(),
    resultVerifyMatch: boolean("resultVerifyMatch"),
    // نسب الطلب المقبول إلى مصدره — مرآة stocktakeCounts (سجل الإعادة الوحيد). NULL لما قبل الميزة.
    entryMethod: mysqlEnum("entryMethod", [
      "SCAN_HID",
      "SCAN_CAMERA",
      "MANUAL_AUTHORIZED",
      "SEARCH_PICK",
    ]),
    scannedBarcode: varchar("scannedBarcode", { length: 64 }),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  (table) => ({
    requestUq: unique("uq_stkcountop_request").on(
      table.sessionId,
      table.clientRequestId,
    ),
    assignmentCreatedIdx: index("idx_stkcountop_assignment_created").on(
      table.assignmentId,
      table.createdAt,
    ),
  }),
);

export type StocktakeCountOperation =
  typeof stocktakeCountOperations.$inferSelect;

export type InsertStocktakeCountOperation =
  typeof stocktakeCountOperations.$inferInsert;

/**
 * باركود مُسِح في الميدان ولم يُحلّ داخل نطاق الجلسة (وثيقة «الجرد بالباركود» ٢٢/٨).
 * أثمن ما يلتقطه الجرد: بضاعة على الرف لا يعرفها النظام أو صنفٌ خارج النطاق. append-only —
 * يُلتقط أوفلاين عبر الطابور القائم، ويعالجه المشرف: RESOLVED (أُضيف للنطاق/سُجّل) أو DISMISSED.
 */
export const stocktakeUnknownScans = mysqlTable(
  "stocktakeUnknownScans",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    sessionId: bigint("sessionId", { mode: "number" })
      .notNull()
      .references(() => stocktakeSessions.id, { onDelete: "cascade" }),
    assignmentId: bigint("assignmentId", { mode: "number" })
      .notNull()
      .references(() => stocktakeAssignments.id),
    barcode: varchar("barcode", { length: 64 }).notNull(),
    scannedByName: varchar("scannedByName", { length: 120 }).notNull(),
    scannedByUserId: int("scannedByUserId").references(() => users.id),
    status: mysqlEnum("unknownScanStatus", ["PENDING", "RESOLVED", "DISMISSED"])
      .default("PENDING")
      .notNull(),
    // إن حُلّ بإضافته للنطاق: المتغيّر الذي أُلحق (وإلا NULL — سُجّل كصنف غير مسجّل).
    resolvedVariantId: bigint("resolvedVariantId", { mode: "number" }).references(
      () => productVariants.id,
    ),
    resolvedBy: int("resolvedBy").references(() => users.id),
    resolvedAt: timestamp("resolvedAt"),
    resolutionNote: varchar("resolutionNote", { length: 255 }),
    // idempotency لمزامنة طابور الأوفلاين — نفس المسح لا يُكرَّر صفّاً.
    clientRequestId: varchar("clientRequestId", { length: 64 }),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  (table) => ({
    sessionStatusIdx: index("idx_stkunknown_session_status").on(
      table.sessionId,
      table.status,
    ),
    requestUq: unique("uq_stkunknown_request").on(
      table.sessionId,
      table.clientRequestId,
    ),
  }),
);

export type StocktakeUnknownScan = typeof stocktakeUnknownScans.$inferSelect;

export type InsertStocktakeUnknownScan =
  typeof stocktakeUnknownScans.$inferInsert;

/** سجل ذري append-only لكل اعتماد مرحلي أو إعادة فتح. */
export const stocktakeItemReviewEvents = mysqlTable(
  "stocktakeItemReviewEvents",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    sessionId: bigint("sessionId", { mode: "number" }).notNull(),
    variantId: bigint("variantId", { mode: "number" }).notNull(),
    action: mysqlEnum("action", ["APPROVE", "REOPEN"]).notNull(),
    snapshotOperationId: bigint("snapshotOperationId", { mode: "number" }),
    snapshotQty: quantityColumn("snapshotQty"),
    snapshotHash: varchar("snapshotHash", { length: 64 }),
    reason: varchar("reason", { length: 255 }),
    actedBy: int("actedBy").notNull(),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  (table) => ({
    sessionVariantCreatedIdx: index(
      "idx_stk_review_event_session_variant_created",
    ).on(table.sessionId, table.variantId, table.createdAt),
    actorCreatedIdx: index("idx_stk_review_event_actor_created").on(
      table.actedBy,
      table.createdAt,
    ),
    sessionFk: foreignKey({
      name: "fk_stk_review_event_session",
      columns: [table.sessionId],
      foreignColumns: [stocktakeSessions.id],
    }).onDelete("cascade"),
    variantFk: foreignKey({
      name: "fk_stk_review_event_variant",
      columns: [table.variantId],
      foreignColumns: [productVariants.id],
    }),
    operationFk: foreignKey({
      name: "fk_stk_review_event_operation",
      columns: [table.snapshotOperationId],
      foreignColumns: [stocktakeCountOperations.id],
    }).onDelete("set null"),
    actorFk: foreignKey({
      name: "fk_stk_review_event_actor",
      columns: [table.actedBy],
      foreignColumns: [users.id],
    }),
  }),
);

export type StocktakeItemReviewEvent =
  typeof stocktakeItemReviewEvents.$inferSelect;

export type InsertStocktakeItemReviewEvent =
  typeof stocktakeItemReviewEvents.$inferInsert;

/** قرارات المراجعة: تسوية/إبقاء + سبب الفرق (تحليل الانكماش) — تُثبَّت قيمها النهائية عند الاعتماد. */
export const stocktakeDecisions = mysqlTable(
  "stocktakeDecisions",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    sessionId: bigint("sessionId", { mode: "number" })
      .notNull()
      .references(() => stocktakeSessions.id, { onDelete: "cascade" }),
    variantId: bigint("variantId", { mode: "number" })
      .notNull()
      .references(() => productVariants.id),
    action: mysqlEnum("action", ["ADJUST", "KEEP"]).notNull(),
    // العدّ المصحَّح النهائي بالوحدة الأساس (يُعاد حسابه داخل معاملة الاعتماد).
    finalQty: quantityColumn("finalQty"),
    // الفرق المُسوّى فعلياً وقيمته بتكلفة اللقطة — تُكتب عند الاعتماد.
    diffQty: quantityColumn("diffQty"),
    value: decimal("value", { precision: 15, scale: 2 }),
    reason: mysqlEnum("reason", [
      "UNSPECIFIED",
      "DAMAGE",
      "LOSS_THEFT",
      "ENTRY_ERROR",
      "PRINT_WASTE",
    ])
      .default("UNSPECIFIED")
      .notNull(),
    note: text("note"),
    // NULL + autoApplied=true ⇒ تسوية تلقائية ضمن الحد.
    decidedBy: int("decidedBy").references(() => users.id),
    autoApplied: boolean("autoApplied").default(false).notNull(),
    decidedAt: timestamp("decidedAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  (table) => ({
    sessionVariantUq: unique("uq_stkdecision_session_variant").on(
      table.sessionId,
      table.variantId,
    ),
    sessionIdx: index("idx_stkdecision_session").on(table.sessionId),
  }),
);

export type StocktakeDecision = typeof stocktakeDecisions.$inferSelect;

export type InsertStocktakeDecision = typeof stocktakeDecisions.$inferInsert;

/* ============================ الإنتاج / التحويل + الوصفات ============================ */

/**
 * وصفة/معيار إنتاج: تعريف ثابت لمنتج متكرّر (ملزمة/كتاب) ⇒ يملأ نموذج الإنتاج تلقائياً.
 * المكوّنات تُعرّف **لكل وحدة ناتج أساس واحدة**؛ عند إنتاج كمية Q تُضرب فيها (تحجيم).
 */
export const productionRecipes = mysqlTable(
  "productionRecipes",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    name: varchar("name", { length: 150 }).notNull().unique("uq_recipe_name"),
    outputVariantId: bigint("outputVariantId", { mode: "number" })
      .notNull()
      .references(() => productVariants.id),
    outputProductUnitId: bigint("outputProductUnitId", { mode: "number" })
      .notNull()
      .references(() => productUnits.id),
    // عمالة/تشغيل لكل وحدة ناتج أساس (اختياري) — تُضاف لكلفة المنتج، بلا قيد محاسبي منفصل.
    laborPerOutputBase: decimal("laborPerOutputBase", {
      precision: 15,
      scale: 2,
    })
      .default("0")
      .notNull(),
    // الهدر المعياري المتوقّع في التشغيل (كسر 0–1، مثل 0.05 = 5%): يُمتَص ضمنه في كلفة الوحدة السليمة؛
    // ما يتجاوزه = هدر غير طبيعي يُسجَّل خسارة منفصلة (قيد WASTAGE) لا يضخّم كلفة السليم.
    wasteStdPct: decimal("wasteStdPct", { precision: 5, scale: 2 })
      .default("0")
      .notNull(),
    notes: text("notes"),
    isActive: boolean("isActive").default(true).notNull(),
    createdBy: int("createdBy").references(() => users.id),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  (table) => ({
    outputIdx: index("idx_recipe_output").on(table.outputVariantId),
    activeIdx: index("idx_recipe_active").on(table.isActive),
  }),
);

export type ProductionRecipe = typeof productionRecipes.$inferSelect;

export type InsertProductionRecipe = typeof productionRecipes.$inferInsert;

/** مكوّنات الوصفة: استهلاك بالوحدة الأساس لكل وحدة ناتج أساس واحدة (مثلاً 30 ورقة/ملزمة). */
export const productionRecipeLines = mysqlTable(
  "productionRecipeLines",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    recipeId: bigint("recipeId", { mode: "number" })
      .notNull()
      .references(() => productionRecipes.id, { onDelete: "cascade" }),
    inputVariantId: bigint("inputVariantId", { mode: "number" })
      .notNull()
      .references(() => productVariants.id),
    inputProductUnitId: bigint("inputProductUnitId", {
      mode: "number",
    }).references(() => productUnits.id),
    // استهلاك بالوحدة الأساس لكل وحدة ناتج أساس واحدة (يُضرب في كمية الإنتاج Q).
    qtyPerOutputBase: decimal("qtyPerOutputBase", {
      precision: 15,
      scale: 4,
    }).notNull(),
    allowVariantChoice: boolean("allowVariantChoice").default(false).notNull(),
    notes: text("notes"),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  (table) => ({
    recipeIdx: index("idx_recipeline_recipe").on(table.recipeId),
    inputIdx: index("idx_recipeline_input").on(table.inputVariantId),
  }),
);

export type ProductionRecipeLine = typeof productionRecipeLines.$inferSelect;

export type InsertProductionRecipeLine =
  typeof productionRecipeLines.$inferInsert;

/**
 * مستند إنتاج/تحويل: يستهلك مدخلات (ورق…) ويُنتج مخرجات (دفتر/كتاب/كيس) ذرّياً.
 * **لا قيد محاسبي** (تحويل أصل↔أصل محايد)؛ القيمة محفوظة بحركتَي المخزون + WAVG على كلفة المخرَج.
 */
export const productionOrders = mysqlTable(
  "productionOrders",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    docNumber: varchar("docNumber", { length: 50 })
      .notNull()
      .unique("uq_production_docnum"),
    branchId: bigint("branchId", { mode: "number" })
      .notNull()
      .references(() => branches.id),
    status: mysqlEnum("productionStatus", ["CONFIRMED", "CANCELLED"])
      .default("CONFIRMED")
      .notNull(),
    materialsCost: decimal("materialsCost", { precision: 15, scale: 2 })
      .default("0")
      .notNull(),
    laborCost: decimal("laborCost", { precision: 15, scale: 2 })
      .default("0")
      .notNull(),
    totalCost: decimal("totalCost", { precision: 15, scale: 2 })
      .default("0")
      .notNull(),
    // إنتاجية التشغيل (تُملأ بمسار «التشغيل بوصفة»؛ NULL للمستندات اليدوية/القديمة):
    // batchQty = ما بدأ التشغيل (يقود استهلاك المواد)، goodQty = batchQty − scrapQty (السليم الناتج)،
    // scrapQty = التالف الكلي، abnormalLoss = خسارة الهدر غير الطبيعي (قيد WASTAGE، لا تُمتَص في كلفة السليم).
    batchQty: int("batchQty"),
    goodQty: int("goodQty"),
    scrapQty: int("scrapQty").default(0).notNull(),
    abnormalLoss: decimal("abnormalLoss", { precision: 15, scale: 2 })
      .default("0")
      .notNull(),
    // لقطة الهدر المعياري وقت التشغيل (من الوصفة) — المستند ثابت فلا يتأثّر بتعديل الوصفة لاحقاً.
    wasteStdPct: decimal("wasteStdPct", { precision: 5, scale: 2 })
      .default("0")
      .notNull(),
    notes: text("notes"),
    linkedWorkOrderId: bigint("linkedWorkOrderId", {
      mode: "number",
    }).references(() => workOrders.id),
    linkedRecipeId: bigint("linkedRecipeId", { mode: "number" }).references(
      () => productionRecipes.id,
    ),
    createdBy: int("createdBy").references(() => users.id),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  (table) => ({
    numberIdx: index("idx_production_number").on(table.docNumber),
    branchIdx: index("idx_production_branch").on(table.branchId),
    statusIdx: index("idx_production_status").on(table.status),
  }),
);

export type ProductionOrder = typeof productionOrders.$inferSelect;

export type InsertProductionOrder = typeof productionOrders.$inferInsert;

/** أسطر مستند الإنتاج: INPUT=مُستهلَك (حركة OUT)، OUTPUT=مُنتَج (حركة IN). الكمية الأساس عدد صحيح. */
export const productionLines = mysqlTable(
  "productionLines",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    productionOrderId: bigint("productionOrderId", { mode: "number" })
      .notNull()
      .references(() => productionOrders.id, { onDelete: "cascade" }),
    direction: mysqlEnum("productionLineDirection", [
      "INPUT",
      "OUTPUT",
    ]).notNull(),
    variantId: bigint("variantId", { mode: "number" })
      .notNull()
      .references(() => productVariants.id),
    productUnitId: bigint("productUnitId", { mode: "number" }).references(
      () => productUnits.id,
    ),
    quantity: decimal("quantity", { precision: 15, scale: 4 }).notNull(),
    baseQuantity: quantityColumn("baseQuantity").notNull(),
    unitCost: decimal("unitCost", { precision: 15, scale: 2 })
      .default("0")
      .notNull(),
    lineCost: decimal("lineCost", { precision: 15, scale: 2 })
      .default("0")
      .notNull(),
    // OUTPUT فقط: الحصّة المُمتصّة من كلفة الإنتاج الكلية (Σ = totalCost تماماً). NULL للمدخلات.
    allocatedCost: decimal("allocatedCost", { precision: 15, scale: 2 }),
    // OUTPUT فقط: نسبة توزيع يدوية اختيارية (NULL ⇒ تناسبي بالكمية الأساس).
    manualSharePct: decimal("manualSharePct", { precision: 9, scale: 4 }),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  (table) => ({
    orderIdx: index("idx_productionline_order").on(table.productionOrderId),
    variantIdx: index("idx_productionline_variant").on(table.variantId),
    directionIdx: index("idx_productionline_direction").on(table.direction),
  }),
);

export type ProductionLine = typeof productionLines.$inferSelect;

export type InsertProductionLine = typeof productionLines.$inferInsert;

/** أصناف مصروف «صرف من المخزون» (نثرية/تلف): المُستهلَك من المخزون بكلفته (مرتبط بـexpenses.source=STOCK). */
export const expenseStockItems = mysqlTable(
  "expenseStockItems",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    expenseId: bigint("expenseId", { mode: "number" })
      .notNull()
      .references(() => expenses.id, { onDelete: "cascade" }),
    variantId: bigint("variantId", { mode: "number" })
      .notNull()
      .references(() => productVariants.id),
    productUnitId: bigint("productUnitId", { mode: "number" }).references(
      () => productUnits.id,
    ),
    quantity: decimal("quantity", { precision: 15, scale: 4 }).notNull(),
    baseQuantity: quantityColumn("baseQuantity").notNull(),
    unitCost: decimal("unitCost", { precision: 15, scale: 2 })
      .default("0")
      .notNull(),
    lineCost: decimal("lineCost", { precision: 15, scale: 2 })
      .default("0")
      .notNull(),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  (table) => ({
    expenseIdx: index("idx_expitem_expense").on(table.expenseId),
    variantIdx: index("idx_expitem_variant").on(table.variantId),
  }),
);

export type ExpenseStockItem = typeof expenseStockItems.$inferSelect;

export type InsertExpenseStockItem = typeof expenseStockItems.$inferInsert;

/* ═══════════════════════ الحجوزات (Reservations — R-م٣، ٢٧/٧/٢٦) ═══════════════════════
 * حجز ناعم (soft reservation، نمط ATP العالمي SAP/Odoo): لا يمسّ branchStock.quantity إطلاقاً.
 * المتاح للبيع (ATP) = branchStock.quantity − reservationStock.reservedBase.
 * دورة الحياة: ACTIVE → (PARTIALLY_FULFILLED) → FULFILLED | EXPIRED | CANCELLED | RELEASED — بلا حذف.
 * قرارات المالك (٢٧/٧): إنفاذ ناعم (تحذير لا منع عند البيع) · عربون اختياري مسترد كامل · الهاتف إلزامي.
 * الوثيقة الحاكمة: docs/gifts-reservations-design-2026-07-27.md. */
export const reservations = mysqlTable(
  "reservations",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    reservationNumber: varchar("reservationNumber", { length: 40 }).notNull(),
    branchId: bigint("branchId", { mode: "number" })
      .notNull()
      .references(() => branches.id),
    customerId: bigint("customerId", { mode: "number" }).references(
      () => customers.id,
    ),
    contactName: varchar("contactName", { length: 200 }),
    // الهاتف إلزاميّ (قرار المالك): وسيلة الاستدعاء وقت الحضور + تذكير الانتهاء.
    contactPhone: varchar("contactPhone", { length: 32 }).notNull(),
    channel: mysqlEnum("reservationChannel", [
      "PHONE",
      "WALK_IN",
      "WHATSAPP",
      "STORE",
    ])
      .default("PHONE")
      .notNull(),
    status: mysqlEnum("reservationStatus", [
      "ACTIVE",
      "PARTIALLY_FULFILLED",
      "FULFILLED",
      "EXPIRED",
      "CANCELLED",
      "RELEASED",
    ])
      .default("ACTIVE")
      .notNull(),
    expiresAt: timestamp("expiresAt").notNull(),
    // أثر دائم يمنع تكرار تنبيه قرب الانتهاء. يُصفَّر عند تمديد الحجز كي يُنبَّه عن الموعد الجديد.
    nearExpiryNotifiedAt: timestamp("nearExpiryNotifiedAt"),
    // عربون الحجز (R-م٥): إيصال IN مربوط قبل الفاتورة (نمط workOrders.deposit). NULL حتى يُدفع.
    depositReceiptId: bigint("depositReceiptId", { mode: "number" }),
    // الفاتورة المنفِّذة عند التحويل لبيع (R-م٤). NULL حتى التحويل الكامل.
    fulfilledInvoiceId: bigint("fulfilledInvoiceId", {
      mode: "number",
    }).references(() => invoices.id),
    notes: text("notes"),
    createdBy: int("createdBy").references(() => users.id),
    releasedBy: int("releasedBy").references(() => users.id),
    cancelReason: varchar("cancelReason", { length: 300 }),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  (t) => ({
    numberUq: unique("uq_reservation_number").on(t.reservationNumber),
    branchStatusIdx: index("idx_reservation_branch_status").on(
      t.branchId,
      t.status,
    ),
    customerIdx: index("idx_reservation_customer").on(t.customerId),
    phoneIdx: index("idx_reservation_phone").on(t.contactPhone),
    // كنّاس الانتهاء التلقائي: مسح (status ∧ expiresAt) بلا full scan.
    expiresIdx: index("idx_reservation_expires").on(t.status, t.expiresAt),
    nearExpiryIdx: index("idx_reservation_near_expiry").on(
      t.status,
      t.channel,
      t.nearExpiryNotifiedAt,
      t.expiresAt,
    ),
  }),
);

export type Reservation = typeof reservations.$inferSelect;

export type InsertReservation = typeof reservations.$inferInsert;

/** بنود الحجز — بوحدة الأساس دائماً (منع حجز «درزن» ثم بيع القطع مفردةً). fulfilledBase للتنفيذ الجزئي. */
export const reservationLines = mysqlTable(
  "reservationLines",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    reservationId: bigint("reservationId", { mode: "number" })
      .notNull()
      .references(() => reservations.id, { onDelete: "cascade" }),
    variantId: bigint("variantId", { mode: "number" })
      .notNull()
      .references(() => productVariants.id),
    productUnitId: bigint("productUnitId", { mode: "number" })
      .notNull()
      .references(() => productUnits.id),
    baseQuantity: quantityColumn("baseQuantity").notNull(),
    fulfilledBase: quantityColumn("fulfilledBase").default(0).notNull(),
    // سعر مرجعيّ وقت الحجز (عرض فقط — السعر النهائي يُحسَب عند البيع).
    quotedUnitPrice: decimal("quotedUnitPrice", { precision: 15, scale: 2 }),
  },
  (t) => ({
    reservationIdx: index("idx_reservation_line_res").on(t.reservationId),
    variantIdx: index("idx_reservation_line_variant").on(t.variantId),
  }),
);

export type ReservationLine = typeof reservationLines.$inferSelect;

export type InsertReservationLine = typeof reservationLines.$inferInsert;

/** سجلّ أحداث الحجز — تسلسليّ بلا حذف (حجز/تمديد/تنفيذ/إلغاء/انتهاء/تحرير/عربون/استرداد). */
export const reservationEvents = mysqlTable(
  "reservationEvents",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    reservationId: bigint("reservationId", { mode: "number" })
      .notNull()
      .references(() => reservations.id, { onDelete: "cascade" }),
    eventType: mysqlEnum("reservationEventType", [
      "CREATE",
      "EXTEND",
      "PARTIAL_FULFILL",
      "FULFILL",
      "CANCEL",
      "EXPIRE",
      "RELEASE",
      "DEPOSIT",
      "REFUND",
      "SYSTEM",
    ]).notNull(),
    fromStatus: varchar("fromStatus", { length: 24 }),
    toStatus: varchar("toStatus", { length: 24 }),
    note: text("note"),
    userId: int("userId").references(() => users.id),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  (t) => ({
    resIdx: index("idx_reservation_events_res").on(
      t.reservationId,
      t.createdAt,
    ),
  }),
);

export type ReservationEvent = typeof reservationEvents.$inferSelect;

export type InsertReservationEvent = typeof reservationEvents.$inferInsert;

/* المحجوز المجمّع لكل (صنف×فرع) — نمط branchStock نفسه (للأداء والتزامن، أفضل من SUM لحظيّ).
 * ثابت حرج: reservedBase = Σ(baseQuantity − fulfilledBase) للحجوزات النشطة (ACTIVE/PARTIALLY_FULFILLED).
 * يُحدَّث نسبياً (reservedBase ± delta) تحت قفل .for("update") مع كل تغيّر حجز — كما applyMovement مع branchStock. */
export const reservationStock = mysqlTable(
  "reservationStock",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    variantId: bigint("variantId", { mode: "number" })
      .notNull()
      .references(() => productVariants.id, { onDelete: "cascade" }),
    branchId: bigint("branchId", { mode: "number" })
      .notNull()
      .references(() => branches.id),
    reservedBase: quantityColumn("reservedBase").default(0).notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  (t) => ({
    variantBranchUq: unique("uq_reservation_stock_variant_branch").on(
      t.variantId,
      t.branchId,
    ),
    branchIdx: index("idx_reservation_stock_branch").on(t.branchId),
  }),
);

export type ReservationStock = typeof reservationStock.$inferSelect;

export type InsertReservationStock = typeof reservationStock.$inferInsert;
