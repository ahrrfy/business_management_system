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
  type AnyMySqlColumn,
} from "drizzle-orm/mysql-core";
import { sql } from "drizzle-orm";
import { quantityColumn } from "../quantityColumn";
import type { DigitalCheckoutSnapshot } from "../../shared/digitalSale";
import type {
  WorkOrderInvoiceSpecSnapshot,
} from "../../shared/workOrderInvoiceContract";
import {
  branches,
  customers,
  idempotencyKeys,
  suppliers,
  users,
} from "./coreAndIdentity";
import { products, productUnits, productVariants } from "./catalog";
import { workOrders } from "./workOrdersAndPrint";
import { externalPaymentAttempts, receipts } from "./cashAndAccounting";

/** One real customer receipt; allocation never posts cash or AR a second time. */
export const customerReceiptSettlements = mysqlTable(
  "customerReceiptSettlements",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    receiptId: bigint("receiptId", { mode: "number" }).notNull(),
    customerId: bigint("customerId", { mode: "number" }).notNull(),
    branchId: bigint("branchId", { mode: "number" }).notNull(),
    amount: decimal("amount", { precision: 15, scale: 2 }).notNull(),
    accountAmount: decimal("accountAmount", {
      precision: 15,
      scale: 2,
    }).notNull(),
    unallocatedAmount: decimal("unallocatedAmount", {
      precision: 15,
      scale: 2,
    }).notNull(),
    initialUnallocatedAmount: decimal("initialUnallocatedAmount", {
      precision: 15,
      scale: 2,
    }).notNull(),
    refundedAmount: decimal("refundedAmount", { precision: 15, scale: 2 })
      .notNull()
      .default("0"),
    sourceHash: char("sourceHash", { length: 64 }).notNull(),
    reversalReceiptId: bigint("reversalReceiptId", { mode: "number" }),
    createdBy: int("createdBy").notNull(),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  (t) => ({
    receiptUq: unique("uq_customer_receipt_settlement").on(t.receiptId),
    reversalUq: unique("uq_customer_receipt_reversal").on(t.reversalReceiptId),
    partyIdx: index("idx_customer_receipt_scope").on(t.customerId, t.branchId),
    receiptFk: foreignKey({
      name: "fk_crs_receipt",
      columns: [t.receiptId],
      foreignColumns: [receipts.id],
    }),
    customerFk: foreignKey({
      name: "fk_crs_customer",
      columns: [t.customerId],
      foreignColumns: [customers.id],
    }),
    branchFk: foreignKey({
      name: "fk_crs_branch",
      columns: [t.branchId],
      foreignColumns: [branches.id],
    }),
    reversalFk: foreignKey({
      name: "fk_crs_reversal",
      columns: [t.reversalReceiptId],
      foreignColumns: [receipts.id],
    }),
    actorFk: foreignKey({
      name: "fk_crs_actor",
      columns: [t.createdBy],
      foreignColumns: [users.id],
    }),
    moneyCheck: check(
      "chk_crs_money",
      sql`${t.amount} > 0 AND ${t.accountAmount} >= 0 AND ${t.unallocatedAmount} >= 0 AND ${t.refundedAmount} >= 0 AND ${t.accountAmount} + ${t.unallocatedAmount} + ${t.refundedAmount} <= ${t.amount}`,
    ),
  }),
);

/** An actual OUT consumes advance credit; its actual IN cancellation restores it. */
export const customerReceiptCreditUses = mysqlTable(
  "customerReceiptCreditUses",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    settlementId: bigint("settlementId", { mode: "number" }).notNull(),
    receiptId: bigint("receiptId", { mode: "number" }).notNull(),
    amount: decimal("amount", { precision: 15, scale: 2 }).notNull(),
    reversalReceiptId: bigint("reversalReceiptId", { mode: "number" }),
  },
  (t) => ({
    sourceUq: unique("uq_customer_credit_use").on(t.settlementId, t.receiptId),
    receiptIdx: index("idx_customer_credit_use_receipt").on(t.receiptId),
    sourceFk: foreignKey({
      name: "fk_ccu_source",
      columns: [t.settlementId],
      foreignColumns: [customerReceiptSettlements.id],
    }),
    receiptFk: foreignKey({
      name: "fk_ccu_receipt",
      columns: [t.receiptId],
      foreignColumns: [receipts.id],
    }),
    reversalFk: foreignKey({
      name: "fk_ccu_reversal",
      columns: [t.reversalReceiptId],
      foreignColumns: [receipts.id],
    }),
    moneyCheck: check("chk_ccu_money", sql`${t.amount} > 0`),
  }),
);

/** Current invoice target plus original target retained across corrections. */
export const customerReceiptAllocations = mysqlTable(
  "customerReceiptAllocations",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    settlementId: bigint("settlementId", { mode: "number" }).notNull(),
    invoiceId: bigint("invoiceId", { mode: "number" }).notNull(),
    originalInvoiceId: bigint("originalInvoiceId", {
      mode: "number",
    }).notNull(),
    originalAmount: decimal("originalAmount", {
      precision: 15,
      scale: 2,
    }).notNull(),
    amount: decimal("amount", { precision: 15, scale: 2 }).notNull(),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  (t) => ({
    targetUq: unique("uq_customer_receipt_invoice").on(
      t.settlementId,
      t.invoiceId,
    ),
    invoiceIdx: index("idx_customer_receipt_invoice").on(t.invoiceId),
    sourceFk: foreignKey({
      name: "fk_cra_source",
      columns: [t.settlementId],
      foreignColumns: [customerReceiptSettlements.id],
    }),
    invoiceFk: foreignKey({
      name: "fk_cra_invoice",
      columns: [t.invoiceId],
      foreignColumns: [invoices.id],
    }),
    originalFk: foreignKey({
      name: "fk_cra_original",
      columns: [t.originalInvoiceId],
      foreignColumns: [invoices.id],
    }),
    moneyCheck: check("chk_cra_money", sql`${t.amount} >= 0`),
  }),
);

/**
 * invoiceItemBundleComponents (٧/٧/٢٦، gstack B6): لقطة مكوّنات البكج لحظة إنشاء `invoiceItem`.
 *
 * السبب: `bundleComponents` وصفة حيّة قابلة للتعديل عبر `bundlesRouter.setComponents`. مسار المرتجع
 * كان يستعملها ⇒ لو غيّر المدير الوصفة بين البيع والإرجاع، المرتجع يعيد مكوّنات مختلفة عمّا خُصم =
 * انحراف مخزون صامت. الآن نُخزّن اللقطة على مستوى invoiceItem، ومسار المرتجع يقرأ منها حصراً.
 *
 * دورة الحياة: الإدراج في `sale/create.ts` داخل نفس معاملة إنشاء الفاتورة (ذرّي). لا تُعدَّل بعد
 * ذلك أبداً (مبدأ «الأثر المُجمَّد» — كالخصم في invoiceItems.discountAmount). `ON DELETE cascade`
 * على `invoiceItemId` كي تختفي مع البند، و`ON DELETE restrict` على المكوّن (يمنع حذف مكوّن
 * تشير إليه فاتورة قابلة للإرجاع — نفس دلالة `bundleComponents.componentVariantId`).
 */
export const invoiceItemBundleComponents = mysqlTable(
  "invoiceItemBundleComponents",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    invoiceItemId: bigint("invoiceItemId", { mode: "number" }).notNull(),
    componentVariantId: bigint("componentVariantId", {
      mode: "number",
    }).notNull(),
    componentBaseQuantity: int("componentBaseQuantity").notNull(),
    // Actual component issue valuation; historical rows remain unknown, never backfilled.
    issueUnitCost: decimal("issueUnitCost", { precision: 15, scale: 2 }),
    issueLineCost: decimal("issueLineCost", { precision: 15, scale: 2 }),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  (table) => ({
    itemIdx: index("idx_iibc_item").on(table.invoiceItemId),
    componentIdx: index("idx_iibc_component").on(table.componentVariantId),
    // مفاتيح أجنبية بأسماء صريحة قصيرة (تطابق migration 0060). الاسم التلقائيّ الذي يولّده
    // drizzle-kit من الأعمدة (`invoiceItemBundleComponents_componentVariantId_productVariants_id_fk`
    // = ٦٨ محرفاً) يتجاوز حدّ مُعرّفات MySQL (٦٤) ⇒ `db:push` يفشل على قاعدة فارغة بـ
    // ER_TOO_LONG_IDENT (يظهر على MySQL 8.4؛ CI على 8.0 كان يمرّره). الأسماء الصريحة تُبقي
    // db:push (قواعد الاختبار) متطابقاً مع مسار الهجرات (الإنتاج) على كلّ إصدارات MySQL 8.x.
    itemFk: foreignKey({
      columns: [table.invoiceItemId],
      foreignColumns: [invoiceItems.id],
      name: "fk_iibc_item",
    }).onDelete("cascade"),
    componentFk: foreignKey({
      columns: [table.componentVariantId],
      foreignColumns: [productVariants.id],
      name: "fk_iibc_component",
    }).onDelete("restrict"),
  }),
);

export type InvoiceItemBundleComponent =
  typeof invoiceItemBundleComponents.$inferSelect;

export type InsertInvoiceItemBundleComponent =
  typeof invoiceItemBundleComponents.$inferInsert;

/* ============================ ورديات الكاشير ============================ */

export const shifts = mysqlTable(
  "shifts",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    branchId: bigint("branchId", { mode: "number" })
      .notNull()
      .references(() => branches.id),
    userId: int("userId")
      .notNull()
      .references(() => users.id),
    openingBalance: decimal("openingBalance", { precision: 15, scale: 2 })
      .default("0")
      .notNull(),
    expectedCash: decimal("expectedCash", { precision: 15, scale: 2 }),
    countedCash: decimal("countedCash", { precision: 15, scale: 2 }),
    variance: decimal("variance", { precision: 15, scale: 2 }),
    status: mysqlEnum("shiftStatus", ["OPEN", "CLOSED"])
      .default("OPEN")
      .notNull(),
    // نوع الوردية: RETAIL (كاشير المبيعات/التجزئة) أو RECEPTION (خدمة الزبائن) أو PRINT_SERVICES
    // (كاشير خدمات الطباعة والاستنساخ) — كلٌّ درج/رصيد افتتاحي/عرابين وZ-report مستقلّ. قرار المالك
    // (٢٣/٧/٢٦): فصلٌ كامل بين كاشير التجزئة وكاشير خدمات الطباعة (صلاحية + درج). DEFAULT RETAIL ⇒ كل
    // الورديات القائمة تجزئة. يدخل في openGuard ⇒ وردية مفتوحة واحدة لكل (موظّف×فرع×نوع)، فيُمكن
    // لموظّفٍ حملُ ورديات تجزئة واستقبال وطباعة معاً.
    shiftType: mysqlEnum("shiftType", [
      "RETAIL",
      "RECEPTION",
      "PRINT_SERVICES",
      "COLLECTION",
    ])
      .default("RETAIL")
      .notNull(),
    // حارس ذرّي: «userId:branchId:shiftType» عند الفتح، NULL عند الإغلاق. UNIQUE يسمح بـNULL متعدّد
    // ⇒ وردية مفتوحة واحدة لكل (موظّف×فرع×نوع)؛ فتحٌ متزامن ثانٍ لنفس النوع يفشل بـER_DUP_ENTRY.
    openGuard: varchar("openGuard", { length: 64 }).unique(
      "uq_shift_open_guard",
    ),
    openedAt: timestamp("openedAt").defaultNow().notNull(),
    closedAt: timestamp("closedAt"),
    notes: text("notes"),
    // treasury-stage2: snapshot لعدّاد الفئات وقت الإغلاق (تدقيق فقط، بلا تأثير محاسبي).
    // يَخزّن {250: n, 500: n, ...} للفئات السبع لـIQD. nullable لتوافق ورديات تاريخية.
    countedBreakdown: json("countedBreakdown"),
    // ①ج استمرارية نقد الورديات — المتبقّي فعلياً في الدرج بعد إغلاق هذه الوردية = المعدود − المُسلَّم
    // للخزينة عند الإغلاق (cash drop منتصف الوردية لا يُطرَح: سبق أن غادر الدرج قبل العدّ). يُصبح
    // «الرصيد الافتتاحيّ المتوقَّع» للوردية التالية لنفس (الفرع×النوع). nullable: الورديات المفتوحة
    // والتاريخية (قبل هذه الهجرة) لا تَحمله ⇒ لا مطابقة (سلوك «أوّل وردية»، بلا تحذير زائف).
    closingDrawerCash: decimal("closingDrawerCash", {
      precision: 15,
      scale: 2,
    }),
    // الرصيد الافتتاحيّ المتوقَّع الملتقَط لحظة فتح هذه الوردية (= closingDrawerCash لآخر وردية مغلقة
    // لنفس الفرع/النوع). null حين لا سابقة (أوّل وردية). لِلتدقيق وتقرير فجوات الاستمرارية.
    openingExpectedCash: decimal("openingExpectedCash", {
      precision: 15,
      scale: 2,
    }),
    // سبب اختلاف الرصيد الافتتاحيّ المُدخَل عن المتوقَّع (إلزاميّ عند الاختلاف — تحذيرٌ يُسجَّل لا حظر).
    // null حين لا اختلاف أو لا سابقة.
    openingDiscrepancyReason: varchar("openingDiscrepancyReason", {
      length: 500,
    }),
    // حوكمة تسوية الدرج: «المعدود» ليس مصدر مال. عند أي فرق تُحفظ العلّة والتفسير،
    // والفروق الجوهرية لا تعتمد إلا بفاعل إداري (فصل واجبات). nullable للورديات التاريخية/المفتوحة.
    varianceReasonCode: mysqlEnum("varianceReasonCode", [
      "COUNT_ERROR",
      "UNRECORDED_SALE",
      "UNRECORDED_CASH_IN",
      "UNRECORDED_CASH_OUT",
      "CHANGE_FUND_TRANSFER",
      "OFFLINE_SALE",
      "REFUND_ERROR",
      "OTHER",
    ]),
    varianceReason: varchar("varianceReason", { length: 500 }),
    reconciliationStatus: mysqlEnum("reconciliationStatus", [
      "MATCHED",
      "EXPLAINED",
      "MANAGER_APPROVED",
    ]),
    closedByUserId: int("closedByUserId").references(() => users.id),
    varianceReviewedByUserId: int("varianceReviewedByUserId").references(
      () => users.id,
    ),
  },
  (table) => ({
    branchIdx: index("idx_shift_branch").on(table.branchId),
    userIdx: index("idx_shift_user").on(table.userId),
    statusIdx: index("idx_shift_status").on(table.status),
    branchStatusTypeUserIdx: index("idx_shift_branch_status_type_user").on(
      table.branchId,
      table.status,
      table.shiftType,
      table.userId,
    ),
    branchOpenedIdx: index("idx_shift_branch_opened").on(
      table.branchId,
      table.openedAt,
      table.id,
    ),
    branchStatusClosedIdx: index("idx_shift_branch_status_closed").on(
      table.branchId,
      table.status,
      table.closedAt,
    ),
  }),
);

export type Shift = typeof shifts.$inferSelect;

export type InsertShift = typeof shifts.$inferInsert;

/* ============================ الفواتير والمبيعات ============================ */

export const invoices = mysqlTable(
  "invoices",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    invoiceNumber: varchar("invoiceNumber", { length: 50 }).notNull().unique(),
    sourceType: mysqlEnum("sourceType", [
      "POS",
      "ONLINE",
      "ORDER",
      "WORKORDER",
    ]).notNull(),
    sourceId: varchar("sourceId", { length: 50 }),
    branchId: bigint("branchId", { mode: "number" })
      .notNull()
      .references(() => branches.id),
    shiftId: bigint("shiftId", { mode: "number" }).references(() => shifts.id),
    customerId: bigint("customerId", { mode: "number" }).references(
      () => customers.id,
    ),
    priceTier: mysqlEnum("priceTier", ["RETAIL", "WHOLESALE", "GOVERNMENT"])
      .default("RETAIL")
      .notNull(),
    invoiceDate: timestamp("invoiceDate").defaultNow().notNull(),
    dueDate: date("dueDate"),
    // 0018: DB-level CHECK (>= 0) أُضيف على subtotal/total/paidAmount في migration 0018.
    // (cashRoundingAdjustment موقَّع عمداً ⇒ مُستثنى.)
    subtotal: decimal("subtotal", { precision: 15, scale: 2 }).notNull(),
    taxAmount: decimal("taxAmount", { precision: 15, scale: 2 })
      .default("0")
      .notNull(),
    // لقطة نسبة الضريبة وقت إصدار الفاتورة. لا تُشتقّ من المبلغ لاحقاً لأن التقريب
    // والفواتير التاريخية قد يجعلان الاشتقاق غير دقيق.
    taxRatePercent: decimal("taxRatePercent", { precision: 5, scale: 2 })
      .default("0")
      .notNull(),
    discountAmount: decimal("discountAmount", { precision: 15, scale: 2 })
      .default("0")
      .notNull(),
    total: decimal("total", { precision: 15, scale: 2 }).notNull(),
    costTotal: decimal("costTotal", { precision: 15, scale: 2 })
      .default("0")
      .notNull(),
    // فرق تقريب النقد العراقي (±) للبيع النقدي الكامل؛ يُسجَّل أيضاً كقيد ADJUST ليتّسق الدفتر مع النقد المستلم.
    cashRoundingAdjustment: decimal("cashRoundingAdjustment", {
      precision: 15,
      scale: 2,
    })
      .default("0")
      .notNull(),
    // أجرة الشحن/التوصيل كإيراد على رأس الفاتورة (COD المتجر) — مُضمَّنة في total لا في subtotal، وقيد
    // SALE يعترف بها ضمن revenue. تُخزَّن صراحةً (هجرة 0070) ليعكسها المرتجع الكامل بدقّة فيبقى
    // Σ(revenue)=Σ(profit)=0 (مراجعة عدائية ١٢/٧: عكسٌ بلا هذا العمود كان يترك إيراد شحنٍ وهميّاً).
    deliveryFee: decimal("deliveryFee", { precision: 15, scale: 2 })
      .default("0")
      .notNull(),
    // إفصاح التوصيل المجّاني (0152): يميّز «توصيل أُهدي» عن «بلا توصيل» — كلاهما كان
    // `deliveryFee = 0` فلا يُفرَّقان. `deliveryFree` هو التمييز، و`deliveryWaivedAmount`
    // قيمةُ ما تُنوزِل عنه (يراها الزبون على الفاتورة وتُحصى في التقارير).
    // **إفصاحٌ لا محاسبة**: الإيراد يبقى `deliveryFee` وحده — لا قيد ولا أثر ماليّ لهذين.
    deliveryFree: boolean("deliveryFree").default(false).notNull(),
    deliveryWaivedAmount: decimal("deliveryWaivedAmount", {
      precision: 15,
      scale: 2,
    })
      .default("0")
      .notNull(),
    // معرّف عرض الشحن المجاني المطبّق (لقطة مجمّدة لتقارير أداء واستخدام العروض).
    freeShippingPromotionId: bigint("freeShippingPromotionId", {
      mode: "number",
    }),
    // خطة التوصيل المسبقة للفاتورة (0453): منفصلة عن إيراد `deliveryFee` لتخزين
    // نية وبيانات التوصيل قبل الإسناد أو عنده لأي فاتورة حيّة (بما فيها المدفوعة).
    hasDelivery: boolean("hasDelivery").default(false).notNull(),
    deliveryAddress: text("deliveryAddress"),
    deliveryPhone: varchar("deliveryPhone", { length: 32 }),
    deliveryGovernorate: varchar("deliveryGovernorate", { length: 40 }),
    plannedDeliveryFee: decimal("plannedDeliveryFee", {
      precision: 15,
      scale: 2,
    })
      .default("0.00")
      .notNull(),
    deliveryFeeCollection: mysqlEnum("invoiceDeliveryFeeCollection", [
      "COURIER",
      "COUNTER",
      "SHOP",
    ])
      .default("COURIER")
      .notNull(),
    status: mysqlEnum("invoiceStatus", [
      "PENDING",
      "CONFIRMED",
      "PAID",
      "PARTIALLY_PAID",
      "CANCELLED",
      "RETURNED",
      // تصحيح الفاتورة (0168): الأصل يصير SUPERSEDED عند تصحيحه (عكسٌ كامل + إعادة إصدار
      // بفاتورةٍ جديدة). يخرج من القوائم النشطة كـCANCELLED/RETURNED، والعمولة/التقارير مشتقّةٌ
      // من الدفتر لا من الحالة فلا تتأثّر (base.ts:17-18). مربوطٌ بالجديدة عبر correctedByInvoiceId.
      "SUPERSEDED",
    ])
      .default("PENDING")
      .notNull(),
    paidAmount: decimal("paidAmount", { precision: 15, scale: 2 })
      .default("0")
      .notNull(),
    // returnedTotal: مجموع ما أُرجِع من إجمالي الفاتورة (تراكميّ عبر مرتجعات جزئية).
    // يُحدَّث في returnService مع كل مرتجع. يُستخدَم في reconcile و AR-aging لمنع
    // انحراف وهمي حين المرتجع الجزئي يخفّض currentBalance دون total/paidAmount.
    // AR الحقيقي للفاتورة = max(total − paidAmount − returnedTotal, 0).
    returnedTotal: decimal("returnedTotal", { precision: 15, scale: 2 })
      .default("0")
      .notNull(),
    paymentMethod: varchar("paymentMethod", { length: 20 }),
    // paymentMode (٢٨/٨/٢٦، هجرة 0276): متى يُتوقَّع تحصيل الفاتورة؟ الحقلُ الغائبُ الذي كان يجعل
    // النظام يخلط بين نمطَين ماليّين مختلفَين جوهريّاً:
    //   • PREPAID — دُفعت لحظة الإنشاء (أو تُدفع الآن، مسار البيع الكلاسيكيّ).
    //   • COD     — تُحصَّل لحظة التسليم (مالٌ حقيقيٌّ متأخّرٌ ساعات، **لا ائتمان**). يُتجاوز
    //               فحصُ حدّ الائتمان لأنّ المال يأتي مع المندوب — لا يُترك ديناً على العميل.
    //   • CREDIT  — دينٌ حقيقيٌّ على العميل (يخضع لسقف الائتمان الكامل).
    // كان النظام يعامل كلَّ «غير مدفوع» كائتمان (بلاغ المالك: «لا يمكنني إنشاء طلبٍ لعميلٍ لا
    // أعرفه»). الفرقُ حاسم: خلطُهما يمنع طلب اتّصالٍ مشروع أو يُدخل ديوناً وهميّة.
    paymentMode: mysqlEnum("paymentMode", ["PREPAID", "COD", "CREDIT"])
      .default("PREPAID")
      .notNull(),
    paymentDate: timestamp("paymentDate"),
    notes: text("notes"),
    // ٥/٨ — زبون عابر: اسمٌ وهاتفٌ مرجعيّان على الفاتورة نفسها (لا عميل ولا ذمّة). يُطبَعان على
    // الإيصال ويُستعملان عند تحويل الفاتورة للتوصيل. customerId يبقى NULL — فلا يتأثّر AR ولا
    // كشف الحساب ولا سقف الائتمان، ولا تُنشَأ سجلّات عملاء طيفية من كل بيعٍ نقديّ.
    contactName: varchar("contactName", { length: 255 }),
    contactPhone: varchar("contactPhone", { length: 32 }),
    // أوفلاين (هجرة 0085، ش٣ من خطة الأوفلاين): فاتورة التُقطت على جهاز الكاشير أثناء انقطاع
    // الاتصال وأُعيد تشغيلها عبر offline.replaySale. الرقم المؤقّت OFF-... هو المطبوع على
    // الإيصال الحراري وقت الالتقاط — يبقى قابلاً للبحث (مرتجعات/استفسار بورقة الزبون)،
    // وcapturedAt لحظة البيع الحقيقية (قيود الدفتر تبقى بوقت الخادم — سلامة قفل الفترة).
    originatedOffline: boolean("originatedOffline").default(false).notNull(),
    offlineReceiptNumber: varchar("offlineReceiptNumber", { length: 40 }),
    capturedAt: timestamp("capturedAt"),
    // لقطة تدقيق ثابتة: الاسم وقت البيع لا يتبدّل عند إعادة تسمية/تعطيل الحساب لاحقاً.
    salespersonNameSnapshot: varchar("salespersonNameSnapshot", {
      length: 255,
    }),
    // معرّف محطة/جهاز نقطة البيع (يُرسل من العميل؛ ويُحفظ أيضاً لبيع الأوفلاين).
    posDeviceId: varchar("posDeviceId", { length: 64 }),
    // إسناد بائع الصالة / الموظف المساعد التجاري (R2): يفك الارتباط الحصري بالكاشير `createdBy`.
    // null = فاتورة كاشير مباشرة أو إرثية (تسقط تلقائياً إلى createdBy في احتساب العمولات).
    salesRepId: int("salesRepId").references(() => users.id),
    // نمط الإسناد التجاري للفاتورة: فردي مباشر (DIRECT)، مقسم (SPLIT)، أو تشاركي (POOL).
    attributionMode: mysqlEnum("attributionMode", [
      "DIRECT",
      "SPLIT",
      "POOL",
    ])
      .default("DIRECT")
      .notNull(),
    createdBy: int("createdBy").references(() => users.id),
    // فواتير تاريخية/مستوردة قد تحمل CANCELLED؛ أي مسار إلغاء مستقبلي يملك حقول تدقيق صريحة.
    cancelledBy: int("cancelledBy").references(() => users.id, {
      onDelete: "set null",
    }),
    cancelledByNameSnapshot: varchar("cancelledByNameSnapshot", {
      length: 255,
    }),
    cancelledAt: timestamp("cancelledAt"),
    // تصحيح الفاتورة (0168) — نسب التصحيح ثنائيّة الاتجاه (FK ذاتيّ، ON DELETE SET NULL):
    //   correctionOfInvoiceId: تُوضَع على الفاتورة **المصحّحة الجديدة** ⇒ تشير إلى الأصل.
    //   correctedByInvoiceId : تُوضَع على **الأصل** (SUPERSEDED) ⇒ تشير إلى المصحّحة الجديدة.
    correctionOfInvoiceId: bigint("correctionOfInvoiceId", {
      mode: "number",
    }).references((): AnyMySqlColumn => invoices.id, { onDelete: "set null" }),
    correctedByInvoiceId: bigint("correctedByInvoiceId", {
      mode: "number",
    }).references((): AnyMySqlColumn => invoices.id, { onDelete: "set null" }),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  (table) => ({
    // ملاحظة: الفهارس المفردة الستة (number/branch/customer/date/status/source) حُذفت في 0440 لأنها بادئات مكرّرة من الفهارس المركّبة/الفريدة أدناه.
    // تصحيح الفاتورة (0168): بحث نسب التصحيح (الأصل↔المصحّحة) بلا مسحٍ كامل.
    correctionOfIdx: index("idx_invoice_correction_of").on(
      table.correctionOfInvoiceId,
    ),
    correctedByIdx: index("idx_invoice_corrected_by").on(
      table.correctedByInvoiceId,
    ),
    // G11 (١٩/٦/٢٦): composite indexes للتقارير الأكثر استعمالاً — AR aging و Daily Sales.
    statusCustomerIdx: index("idx_invoice_status_customer").on(
      table.status,
      table.customerId,
    ),
    // S1 (٢٩/٦/٢٦): أعمار الذمم/المبيعات اليومية لكل (فرع+حالة+تاريخ) + تعرّض الائتمان لكل (عميل+استحقاق+حالة). هجرة 0031.
    // (status-first مفيد للشمول الإيجابي IN — مُثبَت بالقياس: ٥× أسرع من (branch,date,status) لـAR aging.)
    branchStatusDateIdx: index("idx_invoice_branch_status_date").on(
      table.branchId,
      table.status,
      table.invoiceDate,
    ),
    // ملاحظة: idx_invoice_branch_date حُذف في 0033 — صار بادئةً مكرّرةً من idx_invoice_branch_date_status (S2).
    customerDueIdx: index("idx_invoice_customer_due").on(
      table.customerId,
      table.dueDate,
      table.status,
    ),
    // S2 (٢٩/٦/٢٦): فهارس مُغطّية بترتيب (التاريخ ثم الحالة) لتقارير المبيعات — مُثبَتة بالقياس (هجرة 0032).
    // الترتيب حاسم: invoiceStatus NOT IN نفيٌ غير-مساواة يكسر البادئة، فالتاريخ يجب أن يسبق الحالة.
    dateStatusIdx: index("idx_invoice_date_status").on(
      table.invoiceDate,
      table.status,
    ),
    branchDateStatusIdx: index("idx_invoice_branch_date_status").on(
      table.branchId,
      table.invoiceDate,
      table.status,
    ),
    sourceUq: unique("uq_invoice_source").on(table.sourceType, table.sourceId),
    // أوفلاين (0084): بحث بالرقم المؤقّت المطبوع على إيصال الزبون (مرتجع/استفسار).
    offlineReceiptIdx: index("idx_invoice_offline_receipt").on(
      table.offlineReceiptNumber,
    ),
    freeShippingPromoIdx: index("idx_invoice_free_shipping_promo").on(
      table.freeShippingPromotionId,
    ),
    salespersonDateIdx: index("idx_invoice_salesperson_date").on(
      table.createdBy,
      table.invoiceDate,
    ),
    // فهرس إسناد المبيعات وتاريخ الفاتورة لتقارير أداء المندوبين ومسيرات العمولات الشهرية
    salesRepDateIdx: index("idx_invoice_sales_rep_date").on(
      table.salesRepId,
      table.invoiceDate,
    ),
    // ش٠ (٥/٨، V2): طابور الاستقبال يفلتر على shiftId ويرتّب/يقطع بـid (keyset) — كان تعليق
    // delivery/queries.ts يدّعي أن العمود «مفهرَس» ولا فهرس له فعلاً ⇒ مسح كامل مع نموّ الجدول.
    shiftIdx: index("idx_invoice_shift").on(table.shiftId, table.id),
    statusDateIdx: index("idx_invoice_status_date").on(
      table.status,
      table.invoiceDate,
    ),
  }),
);

export type Invoice = typeof invoices.$inferSelect;

export type InsertInvoice = typeof invoices.$inferInsert;

export const invoiceItems = mysqlTable(
  "invoiceItems",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    invoiceId: bigint("invoiceId", { mode: "number" })
      .notNull()
      .references(() => invoices.id, { onDelete: "cascade" }),
    variantId: bigint("variantId", { mode: "number" }).references(
      () => productVariants.id,
    ),
    productUnitId: bigint("productUnitId", { mode: "number" }).references(
      () => productUnits.id,
    ),
    workOrderId: bigint("workOrderId", { mode: "number" }),
    // 0018: DB-level CHECK (>= 0) أُضيف على quantity/baseQuantity/unitPrice/total في migration 0018.
    quantity: decimal("quantity", { precision: 15, scale: 3 }).notNull(),
    baseQuantity: int("baseQuantity").notNull(),
    returnedBaseQuantity: int("returnedBaseQuantity").default(0).notNull(),
    // الكمية المُرتجعة التي أُعيدت للمخزون فعلاً (restock=true فقط). التالف/أمر الشغل لا يزيدها،
    // فتبقى تكلفته خسارةً في تقارير COGS التحليلية مطابِقةً لدفتر P&L (returnService يزيدها عند
    // restock فقط؛ والقيم التاريخية مُعبَّأة = returnedBaseQuantity في هجرة الإضافة لحفظ تطابق الماضي).
    returnedRestockedBaseQuantity: int("returnedRestockedBaseQuantity")
      .default(0)
      .notNull(),
    unitPrice: decimal("unitPrice", { precision: 15, scale: 2 }).notNull(),
    unitCost: decimal("unitCost", { precision: 15, scale: 2 })
      .default("0")
      .notNull(),
    // الكلفة الكاملة المجمّدة للسطر. لا يمكن اشتقاقها دائماً من unitCost ذي منزلتين:
    // خدمة تستهلك مادةً بكلفة 1.00 على 3 وحدات تُعرض unitCost=0.33 لكن كلفتها الحقيقية 1.00
    // لا 0.99. كل الحسابات المالية/العكس تعتمد هذا العمود؛ unitCost يبقى للعرض والتوافق.
    lineCost: decimal("lineCost", { precision: 15, scale: 2 })
      .default("0")
      .notNull(),
    // يميّز خدمةً جديدة التُقطت موادها (حتى إن كانت pure labor بلا صفوف) من فاتورة تاريخية
    // لا نملك لها لقطة موثوقة. العكس الآلي يفشل مغلقاً للحالة التاريخية بدلاً من التخمين.
    serviceMaterialsSnapshotted: boolean("serviceMaterialsSnapshotted")
      .default(false)
      .notNull(),
    discountPercent: decimal("discountPercent", {
      precision: 5,
      scale: 2,
    }).default("0"),
    discountAmount: decimal("discountAmount", {
      precision: 15,
      scale: 2,
    }).default("0"),
    total: decimal("total", { precision: 15, scale: 2 }).notNull(),
    // promotions v2 (٨/٧/٢٦): العرض المطبَّق على السطر (nullable — الأغلبية بلا عرض). التخزين هنا
    // يمنع «تعديل عرضٍ لاحقاً» من تغيير سجلّ فواتير سابقة (الأثر مُجمَّد). B11: NOT NULL DEFAULT '0'
    // على `promotionDiscount` (كان nullable ⇒ انحراف بين schema والهجرة).
    promotionId: bigint("promotionId", { mode: "number" }),
    promotionDiscount: decimal("promotionDiscount", { precision: 15, scale: 2 })
      .default("0")
      .notNull(),
    // هدايا الفاتورة (0149): سطرٌ مُهدىً — سعره صفر ويُخصَم من المخزون كسائر البنود، لكنّ تكلفته
    // (لقطة WAVG في `unitCost` أدناه، محفوظة كاملةً) تُرحَّل قيدَ GIFT_OUT مصروفَ هدايا بدل أن
    // تدخل `invoices.costTotal`/قيد SALE ⇒ الثابت «SALE.cost = invoices.costTotal = تكلفة البنود
    // المدفوعة» يبقى سارياً، والهدية خارج وعاء العمولة تلقائياً (الوعاء يفلتر SALE/RETURN).
    isGift: boolean("isGift").default(false).notNull(),
    // product-content-governance (0251): الاسم الذي طُبع/اعتمد لحظة البيع، لا يتغير مع تحديث الكتالوج.
    itemNameSnapshot: varchar("itemNameSnapshot", { length: 512 }),
    // اختيارات متغيّرات/ألوان سطور الوصفة الصريحة لحظة البيع (لفتح/تعديل الفواتير المحجوزة بلا استنتاج).
    recipeSelections: json("recipeSelections").$type<Array<{ recipeLineId: number; variantId: number }>>(),
    // لقطة مواصفات أمر الشغل المجمّدة على بند الفاتورة (المقاس/الخامة/التشطيب/نص التخصيص).
    specSnapshotJson: json("specSnapshotJson").$type<WorkOrderInvoiceSpecSnapshot | null>(),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  (table) => ({
    invoiceIdx: index("idx_item_invoice").on(table.invoiceId),
    variantIdx: index("idx_item_variant").on(table.variantId),
    productUnitIdx: index("idx_item_productUnit").on(table.productUnitId),
    workOrderIdx: index("idx_item_work_order").on(table.workOrderId),
    workOrderFk: foreignKey({
      name: "fk_item_work_order",
      columns: [table.workOrderId],
      foreignColumns: [workOrders.id],
    }).onDelete("restrict"),
    // S1 (٢٩/٦/٢٦): مطابقة المرتجعات/COGS المتمحورة حول الصنف (variantId+invoiceId). هجرة 0031.
    variantInvoiceIdx: index("idx_item_variant_invoice").on(
      table.variantId,
      table.invoiceId,
    ),
    // promotions v2: تقرير أثر العرض بحسب معرّف العرض.
    promotionIdx: index("idx_item_promotion").on(table.promotionId),
    nameSnapshotIdx: index("idx_item_name_snapshot").on(table.itemNameSnapshot),
    anchorCheck: check(
      "chk_invoice_items_anchor",
      sql`(${table.variantId} IS NOT NULL OR ${table.workOrderId} IS NOT NULL)`,
    ),
  }),
);

export type InvoiceItem = typeof invoiceItems.$inferSelect;

export type InsertInvoiceItem = typeof invoiceItems.$inferInsert;

/**
 * لقطة مواد الخدمة وكلفتها لحظة البيع. الوصفة الحية قابلة للتعديل وnotes حقل حر؛ لذلك لا يصلح
 * أي منهما مصدراً لإلغاء/تصحيح لاحق. هذه الصفوف أثر غير قابل للتعديل، داخل معاملة الفاتورة نفسها.
 */
export const invoiceItemServiceMaterials = mysqlTable(
  "invoiceItemServiceMaterials",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    invoiceItemId: bigint("invoiceItemId", { mode: "number" }).notNull(),
    materialVariantId: bigint("materialVariantId", { mode: "number" }).notNull(),
    baseQuantity: quantityColumn("baseQuantity").notNull(),
    unitCost: decimal("unitCost", { precision: 15, scale: 2 }).notNull(),
    lineCost: decimal("lineCost", { precision: 15, scale: 2 }).notNull(),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  (table) => ({
    itemMaterialUq: unique("uq_iism_item_material").on(
      table.invoiceItemId,
      table.materialVariantId,
    ),
    itemIdx: index("idx_iism_item").on(table.invoiceItemId),
    materialIdx: index("idx_iism_material").on(table.materialVariantId),
    itemFk: foreignKey({
      columns: [table.invoiceItemId],
      foreignColumns: [invoiceItems.id],
      name: "fk_iism_item",
    }).onDelete("cascade"),
    materialFk: foreignKey({
      columns: [table.materialVariantId],
      foreignColumns: [productVariants.id],
      name: "fk_iism_material",
    }).onDelete("restrict"),
    quantityPositive: check("chk_iism_quantity_positive", sql`${table.baseQuantity} > 0`),
    costNonnegative: check(
      "chk_iism_cost_nonnegative",
      sql`${table.unitCost} >= 0 AND ${table.lineCost} >= 0`,
    ),
  }),
);

export type InvoiceItemServiceMaterial =
  typeof invoiceItemServiceMaterials.$inferSelect;

export type InsertInvoiceItemServiceMaterial =
  typeof invoiceItemServiceMaterials.$inferInsert;

/* ============================ إسناد مبيعات الفواتير (invoiceAttributions) ============================ */

export const ATTRIBUTION_ROLES = [
  "FLOOR_REP",
  "RECEPTIONIST",
  "CASHIER",
  "FULFILLER",
  "TECHNICIAN",
] as const;

export type AttributionRole = (typeof ATTRIBUTION_ROLES)[number];

export const ATTRIBUTION_MODES = [
  "DIRECT",
  "SPLIT",
  "POOL",
] as const;

export type AttributionMode = (typeof ATTRIBUTION_MODES)[number];

/**
 * إسناد مبيعات الفاتورة (متعدد الأدوار ونسب التوزيع):
 * يربط الفاتورة ببائع صالة العرض (FLOOR_REP)، موظف الاستقبال (RECEPTIONIST)،
 * الكاشير (CASHIER)، أو مجهّز طلبات المتجر والزبائن (FULFILLER).
 * يدعم التوزيع الفردي المباشر (DIRECT)، المقسّم (SPLIT)، والجماعي التشاركي (POOL).
 * يحافظ على أثر التدقيق المستقل للكاشير في `invoices.createdBy`.
 */
export const invoiceAttributions = mysqlTable(
  "invoiceAttributions",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    branchId: bigint("branchId", { mode: "number" })
      .notNull()
      .references(() => branches.id),
    invoiceId: bigint("invoiceId", { mode: "number" })
      .notNull()
      .references(() => invoices.id, { onDelete: "cascade" }),
    userId: int("userId")
      .notNull()
      .references(() => users.id),
    role: mysqlEnum("role", [
      "FLOOR_REP",
      "RECEPTIONIST",
      "CASHIER",
      "FULFILLER",
      "TECHNICIAN",
    ]).notNull(),
    attributionMode: mysqlEnum("attributionMode", [
      "DIRECT",
      "SPLIT",
      "POOL",
    ])
      .default("DIRECT")
      .notNull(),
    // نسبة الإسناد ككسر عشري (0.0000 إلى 1.0000؛ 1.0000 = 100%، 0.7000 = 70%، 0.3000 = 30%)
    sharePct: decimal("sharePct", { precision: 5, scale: 4 })
      .default("1.0000")
      .notNull(),
    // المبلغ الأساس المسند بالدينار العراقي الخاضع للعمولة (صافي إيراد السطر أو الفاتورة × sharePct)
    creditedBaseAmount: decimal("creditedBaseAmount", {
      precision: 15,
      scale: 2,
    }).notNull(),
    // معرّف حوض الفريق في حال كان نمط الإسناد POOL (اختياري للعمولات الجماعية)
    teamPoolId: bigint("teamPoolId", { mode: "number" }),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  (table) => ({
    branchInvoiceIdx: index("idx_inv_attr_branch_invoice").on(
      table.branchId,
      table.invoiceId,
    ),
    userCreatedAtIdx: index("idx_inv_attr_user_created_at").on(
      table.userId,
      table.createdAt,
    ),
    invoiceIdx: index("idx_inv_attr_invoice").on(table.invoiceId),
  }),
);

export type InvoiceAttribution = typeof invoiceAttributions.$inferSelect;

export type InsertInvoiceAttribution = typeof invoiceAttributions.$inferInsert;

/* ============================ عروض الأسعار (Quotations) ============================ */

/** عرض سعر — مستند تفاوضي بلا أثر على المخزون أو الدفتر حتى يُحوَّل إلى فاتورة. */
export const quotations = mysqlTable(
  "quotations",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    quoteNumber: varchar("quoteNumber", { length: 50 }).notNull().unique(),
    branchId: bigint("branchId", { mode: "number" })
      .notNull()
      .references(() => branches.id),
    customerId: bigint("customerId", { mode: "number" }).references(
      () => customers.id,
    ),
    priceTier: mysqlEnum("quotePriceTier", [
      "RETAIL",
      "WHOLESALE",
      "GOVERNMENT",
    ])
      .default("RETAIL")
      .notNull(),
    quoteDate: timestamp("quoteDate").defaultNow().notNull(),
    validUntil: date("validUntil"),
    subtotal: decimal("subtotal", { precision: 15, scale: 2 }).notNull(),
    taxAmount: decimal("taxAmount", { precision: 15, scale: 2 })
      .default("0")
      .notNull(),
    taxRatePercent: decimal("taxRatePercent", { precision: 5, scale: 2 })
      .default("0")
      .notNull(),
    discountAmount: decimal("discountAmount", { precision: 15, scale: 2 })
      .default("0")
      .notNull(),
    total: decimal("total", { precision: 15, scale: 2 }).notNull(),
    status: mysqlEnum("quoteStatus", [
      "DRAFT",
      "SENT",
      "ACCEPTED",
      "REJECTED",
      "CONVERTED",
      "EXPIRED",
    ])
      .default("DRAFT")
      .notNull(),
    convertedInvoiceId: bigint("convertedInvoiceId", {
      mode: "number",
    }).references(() => invoices.id),
    notes: text("notes"),
    createdBy: int("createdBy").references(() => users.id),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  (table) => ({
    numberIdx: index("idx_quote_number").on(table.quoteNumber),
    branchIdx: index("idx_quote_branch").on(table.branchId),
    customerIdx: index("idx_quote_customer").on(table.customerId),
    statusIdx: index("idx_quote_status").on(table.status),
  }),
);

export type Quotation = typeof quotations.$inferSelect;

export type InsertQuotation = typeof quotations.$inferInsert;

export const quotationItems = mysqlTable(
  "quotationItems",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    quotationId: bigint("quotationId", { mode: "number" })
      .notNull()
      .references(() => quotations.id, { onDelete: "cascade" }),
    variantId: bigint("variantId", { mode: "number" })
      .notNull()
      .references(() => productVariants.id),
    productUnitId: bigint("productUnitId", { mode: "number" })
      .notNull()
      .references(() => productUnits.id),
    quantity: decimal("quantity", { precision: 15, scale: 3 }).notNull(),
    baseQuantity: int("baseQuantity").notNull(),
    unitPrice: decimal("unitPrice", { precision: 15, scale: 2 }).notNull(),
    /** سعر الكتالوج عند إصدار العرض؛ يميز التفاوض اليدوي عن تغيّر الكتالوج لاحقاً. */
    catalogUnitPrice: decimal("catalogUnitPrice", { precision: 15, scale: 2 }),
    /** لقطة السعر المرجعي الفعّال وقت الحفظ (عقد العميل أولاً، وإلا فئة العرض). NULL = سطر legacy. */
    referenceUnitPrice: decimal("referenceUnitPrice", { precision: 15, scale: 2 }),
    /** مصدر السعر المحفوظ؛ MANUAL يعني unitPriceOverride صريحاً. NULL = legacy fail-safe. */
    priceSource: mysqlEnum("priceSource", ["TIER", "CONTRACT", "MANUAL"]),
    discountAmount: decimal("discountAmount", {
      precision: 15,
      scale: 2,
    }).default("0"),
    total: decimal("total", { precision: 15, scale: 2 }).notNull(),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  (table) => ({
    quoteIdx: index("idx_qitem_quote").on(table.quotationId),
    variantIdx: index("idx_qitem_variant").on(table.variantId),
  }),
);

export type QuotationItem = typeof quotationItems.$inferSelect;

export type InsertQuotationItem = typeof quotationItems.$inferInsert;

/* ============================ بند 12 (٧/٧): الأقساط والشيكات الآجلة ============================ */

/**
 * خطة أقساط لعميل — بيع آجل مجدول بدفعات (نقدية أو شيكات آجلة). كل خطة ACTIVE مرتبطة
 * بفاتورة بيع حيّة؛ يبقى invoiceId قابلاً لـNULL مؤقتاً لتوافق عمال ما قبل 0308، بينما الكاتب
 * الجديد يفرضه في عقد الخدمة. تشديد قاعدة البيانات مؤجل إلى cutover بعد تصريف العمال القديمة.
 * الدلالة المالية: الخطة **جدولة تحصيل** فوق ذمّة العميل القائمة — لا قيد محاسبي عند الإنشاء؛
 * سداد كل قسط يمرّ عبر سند قبض حقيقي (createVoucher) فيحرّك الذمّة والدفتر بالمسار القائم الموحَّد.
 */
export const installmentPlans = mysqlTable(
  "installmentPlans",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    customerId: bigint("customerId", { mode: "number" })
      .notNull()
      .references(() => customers.id),
    invoiceId: bigint("invoiceId", { mode: "number" }).references(
      () => invoices.id,
    ),
    branchId: bigint("branchId", { mode: "number" })
      .notNull()
      .references(() => branches.id),
    totalAmount: decimal("totalAmount", { precision: 15, scale: 2 }).notNull(),
    downPayment: decimal("downPayment", { precision: 15, scale: 2 })
      .default("0")
      .notNull(),
    status: mysqlEnum("planStatus", ["ACTIVE", "COMPLETED", "CANCELLED"])
      .default("ACTIVE")
      .notNull(),
    /**
     * حارس مادي لخطة نشطة واحدة لكل فاتورة. يضبطه trigger 0308 إلى invoiceId
     * في ACTIVE وإلى NULL في الحالات النهائية، فتسمح فريدة MySQL بعدة صفوف منتهية.
     */
    activeInvoiceGuard: bigint("activeInvoiceGuard", { mode: "number" }),
    notes: text("notes"),
    createdBy: bigint("createdBy", { mode: "number" }).notNull(),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  (t) => ({
    customerIdx: index("idx_instplan_customer").on(t.customerId),
    branchStatusIdx: index("idx_instplan_branch_status").on(
      t.branchId,
      t.status,
    ),
    activeInvoiceUq: unique("uq_instplan_active_invoice").on(
      t.activeInvoiceGuard,
    ),
  }),
);

export type InstallmentPlan = typeof installmentPlans.$inferSelect;

// Explicit return type breaks the line-head/history FK inference cycle.
function installmentAllocationHistoryId(): AnyMySqlColumn {
  return installmentReceiptAllocations.id;
}

/** قسط مفرد داخل خطة — نقدي أو شيك آجل (رقم الشيك + المصرف). السداد يربط سند القبض الفعلي. */
export const installmentLines = mysqlTable(
  "installmentLines",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    planId: bigint("planId", { mode: "number" })
      .notNull()
      .references(() => installmentPlans.id, { onDelete: "cascade" }),
    seq: int("seq").notNull(),
    dueDate: date("dueDate", { mode: "string" }).notNull(),
    amount: decimal("amount", { precision: 15, scale: 2 }).notNull(),
    kind: mysqlEnum("lineKind", ["CASH", "CHECK"]).default("CASH").notNull(),
    checkNumber: varchar("checkNumber", { length: 60 }),
    bankName: varchar("bankName", { length: 100 }),
    status: mysqlEnum("lineStatus", ["PENDING", "PAID", "BOUNCED", "CANCELLED"])
      .default("PENDING")
      .notNull(),
    receiptId: bigint("receiptId", { mode: "number" }),
    /** Current immutable allocation chain; legacy rows require proven adoption. */
    allocationHeadId: bigint("allocationHeadId", { mode: "number" }),
    allocationHistoryReady: boolean("allocationHistoryReady").default(false).notNull(),
    pendingAllocationClaimId: bigint("pendingAllocationClaimId", { mode: "number" }),
    paidAt: timestamp("paidAt"),
    note: varchar("note", { length: 255 }),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  (t) => ({
    planIdx: index("idx_instline_plan").on(t.planId),
    dueStatusIdx: index("idx_instline_due_status").on(t.dueDate, t.status),
    allocationHeadFk: foreignKey({
      name: "fk_instline_allocation_head",
      columns: [t.allocationHeadId],
      foreignColumns: [installmentAllocationHistoryId()],
    }).onDelete("restrict"),
    pendingAllocationClaimFk: foreignKey({
      name: "fk_instline_pending_allocation_claim",
      columns: [t.pendingAllocationClaimId],
      foreignColumns: [idempotencyKeys.id],
    }).onDelete("restrict"),
  }),
);

export type InstallmentLine = typeof installmentLines.$inferSelect;

/** Allocation evidence only: the original receipt owns cash, AR and GL effects. */
export const installmentReceiptAllocations = mysqlTable(
  "installmentReceiptAllocations",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    invoiceId: bigint("invoiceId", { mode: "number" }).notNull(),
    lineId: bigint("lineId", { mode: "number" }).notNull(),
    sourceReceiptId: bigint("sourceReceiptId", { mode: "number" }).notNull(),
    effectReceiptId: bigint("effectReceiptId", { mode: "number" }).notNull(),
    effectKey: varchar("effectKey", { length: 191 }).notNull(),
    amount: decimal("amount", { precision: 15, scale: 2 }).notNull(),
    reversesAllocationId: bigint("reversesAllocationId", { mode: "number" }),
    previousAllocationId: bigint("previousAllocationId", { mode: "number" }),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  (t) => ({
    effectLineUq: unique("uq_ira_effect_line").on(t.effectKey, t.lineId),
    reverseUq: unique("uq_ira_reverse").on(t.reversesAllocationId),
    previousUq: unique("uq_ira_previous").on(t.previousAllocationId),
    invoiceIdx: index("idx_ira_invoice").on(t.invoiceId),
    lineIdx: index("idx_ira_line").on(t.lineId),
    sourceReceiptIdx: index("idx_ira_source_receipt").on(t.sourceReceiptId),
    effectReceiptIdx: index("idx_ira_effect_receipt").on(t.effectReceiptId),
    invoiceFk: foreignKey({ name: "fk_ira_invoice", columns: [t.invoiceId], foreignColumns: [invoices.id] }).onDelete("restrict"),
    lineFk: foreignKey({ name: "fk_ira_line", columns: [t.lineId], foreignColumns: [installmentLines.id] }).onDelete("restrict"),
    sourceReceiptFk: foreignKey({ name: "fk_ira_source_receipt", columns: [t.sourceReceiptId], foreignColumns: [receipts.id] }).onDelete("restrict"),
    effectReceiptFk: foreignKey({ name: "fk_ira_effect_receipt", columns: [t.effectReceiptId], foreignColumns: [receipts.id] }).onDelete("restrict"),
    reverseFk: foreignKey({ name: "fk_ira_reverse", columns: [t.reversesAllocationId], foreignColumns: [t.id] }).onDelete("restrict"),
    previousFk: foreignKey({ name: "fk_ira_previous", columns: [t.previousAllocationId], foreignColumns: [t.id] }).onDelete("restrict"),
    amountShape: check("chk_ira_signed_amount", sql`${t.amount} <> 0 AND (${t.reversesAllocationId} IS NOT NULL OR ${t.amount} > 0)`),
  }),
);

/* ==== البطاقات الرقمية والاشتراكات ==== */

/**
 * مزوّدو البطاقات الرقمية والاشتراكات (اتصالات، بطاقات عالمية، تعليمية…).
 * كل مزوّد مرتبط بمورّد واحد (supplier) في المنظومة.
 */
export const digitalProviders = mysqlTable(
  "digitalProviders",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    supplierId: bigint("supplierId", { mode: "number" })
      .notNull()
      .references(() => suppliers.id)
      .unique("uq_digital_provider_supplier"),
    providerType: mysqlEnum("providerType", [
      "TELECOM",
      "GLOBAL_CARDS",
      "EDUCATIONAL",
      "OTHER",
    ]).notNull(),
    settlementMode: mysqlEnum("settlementMode", [
      "PREPAID",
      "POSTPAID",
    ]).notNull(),
    recognitionMode: mysqlEnum("recognitionMode", [
      "PRINCIPAL_GROSS",
    ]).notNull(),
    referencePolicy: mysqlEnum("referencePolicy", [
      "REQUIRED",
      "OPTIONAL",
      "NONE",
    ]).notNull(),
    settlementCycle: mysqlEnum("settlementCycle", [
      "DAILY",
      "WEEKLY",
      "BIWEEKLY",
      "MONTHLY",
      "ON_DEMAND",
    ]).notNull(),
    lowBalanceThreshold: decimal("lowBalanceThreshold", {
      precision: 15,
      scale: 2,
    })
      .default("0")
      .notNull(),
    isActive: boolean("isActive").default(true).notNull(),
    logoUrl: mediumtext("logoUrl"),
    notes: text("notes"),
    createdBy: int("createdBy")
      .notNull()
      .references(() => users.id),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  (t) => ({
    supplierIdx: index("idx_dprovider_supplier").on(t.supplierId),
  }),
);

export type DigitalProvider = typeof digitalProviders.$inferSelect;

export type InsertDigitalProvider = typeof digitalProviders.$inferInsert;

/**
 * محافظ رقمية: رصيد مسبق الدفع لدى مزوّد × فرع.
 * الرصيد يُحدَّث ذرّياً عبر حركات digitalWalletTransactions.
 */
export const digitalWallets = mysqlTable(
  "digitalWallets",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    providerId: bigint("providerId", { mode: "number" })
      .notNull()
      .references(() => digitalProviders.id),
    branchId: bigint("branchId", { mode: "number" })
      .notNull()
      .references(() => branches.id),
    code: varchar("code", { length: 40 }).notNull(),
    name: varchar("name", { length: 120 }).notNull(),
    currency: mysqlEnum("currency", ["IQD"]).notNull(),
    currentBalance: decimal("currentBalance", { precision: 15, scale: 2 })
      .default("0")
      .notNull(),
    reservedBalance: decimal("reservedBalance", { precision: 15, scale: 2 })
      .default("0")
      .notNull(),
    isActive: boolean("isActive").default(true).notNull(),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  (t) => ({
    providerBranchCodeUq: unique("uq_wallet_provider_branch_code").on(
      t.providerId,
      t.branchId,
      t.code,
    ),
    branchIdx: index("idx_wallet_branch").on(t.branchId),
  }),
);

export type DigitalWallet = typeof digitalWallets.$inferSelect;

export type InsertDigitalWallet = typeof digitalWallets.$inferInsert;

/**
 * حركات المحفظة الرقمية: إيداع / سحب / استهلاك بيع / عكس / تسوية.
 * كل حركة تُغيّر الرصيد تحت قفل ذرّي.
 */
export const digitalWalletTransactions = mysqlTable(
  "digitalWalletTransactions",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    transactionNumber: varchar("transactionNumber", { length: 40 })
      .notNull()
      .unique("uq_dwt_number"),
    walletId: bigint("walletId", { mode: "number" })
      .notNull()
      .references(() => digitalWallets.id),
    branchId: bigint("branchId", { mode: "number" })
      .notNull()
      .references(() => branches.id),
    // WRITEOFF (هجرة 0129): خصم شطب نيّةٍ عالقة — يخفض الرصيد كما خفضه جهاز المزوّد فعلاً.
    // GIFT_*/EXPENSE_* (هجرة 0454): استهلاك وعكس البطاقات المصروفة كهدايا أو نثرية تشغيلية بالتكلفة الفعلية.
    type: mysqlEnum("type", [
      "OPENING",
      "DEPOSIT",
      "SALE_CONSUMPTION",
      "SALE_REVERSAL",
      "WITHDRAWAL",
      "ADJUSTMENT",
      "WRITEOFF",
      "GIFT_CONSUMPTION",
      "GIFT_REVERSAL",
      "EXPENSE_CONSUMPTION",
      "EXPENSE_REVERSAL",
    ]).notNull(),
    amount: decimal("amount", { precision: 15, scale: 2 }).notNull(),
    direction: mysqlEnum("direction", ["IN", "OUT"]).notNull(),
    balanceAfter: decimal("balanceAfter", {
      precision: 15,
      scale: 2,
    }).notNull(),
    invoiceId: bigint("invoiceId", { mode: "number" }).references(
      () => invoices.id,
    ),
    invoiceItemId: bigint("invoiceItemId", { mode: "number" }).references(
      () => invoiceItems.id,
    ),
    receiptId: bigint("receiptId", { mode: "number" }).references(
      () => receipts.id,
    ),
    intentId: bigint("intentId", { mode: "number" }),
    status: mysqlEnum("status", ["ACTIVE", "PENDING_APPROVAL", "REVERSED"])
      .default("ACTIVE")
      .notNull(),
    clientRequestId: varchar("clientRequestId", { length: 80 }),
    notes: text("notes"),
    createdBy: int("createdBy")
      .notNull()
      .references(() => users.id),
    approvedBy: int("approvedBy").references(() => users.id),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    approvedAt: timestamp("approvedAt"),
  },
  (t) => ({
    walletIdx: index("idx_dwt_wallet").on(t.walletId),
    walletClientUq: unique("uq_dwt_wallet_client").on(
      t.walletId,
      t.clientRequestId,
    ),
  }),
);

export type DigitalWalletTransaction =
  typeof digitalWalletTransactions.$inferSelect;

export type InsertDigitalWalletTransaction =
  typeof digitalWalletTransactions.$inferInsert;

/**
 * عروض رقمية: ربط مزوّد بمنتج/متغيّر/وحدة مع إعدادات التسعير والهامش.
 */
export const digitalOfferings = mysqlTable(
  "digitalOfferings",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    providerId: bigint("providerId", { mode: "number" })
      .notNull()
      .references(() => digitalProviders.id),
    productId: bigint("productId", { mode: "number" })
      .notNull()
      .references(() => products.id),
    variantId: bigint("variantId", { mode: "number" })
      .notNull()
      .references(() => productVariants.id)
      .unique("uq_doffering_variant"),
    productUnitId: bigint("productUnitId", { mode: "number" })
      .notNull()
      .references(() => productUnits.id)
      .unique("uq_doffering_unit"),
    offeringType: mysqlEnum("offeringType", [
      "TELECOM_CARD",
      "GLOBAL_CARD",
      "EDUCATIONAL_SUBSCRIPTION",
      "OTHER",
    ]).notNull(),
    requiresStudentData: boolean("requiresStudentData")
      .default(false)
      .notNull(),
    // للاشتراكات التعليمية فقط: مدة العقد الذي ينشأ بعد البيع الناجح.
    // NULL يبقي العروض القديمة متوافقة ولا ينشئ عقداً بأثر رجعي.
    subscriptionDurationDays: int("subscriptionDurationDays"),
    faceValue: decimal("faceValue", { precision: 15, scale: 2 }),
    faceCurrency: varchar("faceCurrency", { length: 3 }),
    pricingMode: mysqlEnum("pricingMode", [
      "FIXED_MARGIN",
      "PERCENT_MARGIN",
      "FIXED_PLUS_PERCENT",
      "FIXED_SELL_PRICE",
    ]).notNull(),
    fixedMargin: decimal("fixedMargin", { precision: 15, scale: 2 })
      .default("0")
      .notNull(),
    marginPercent: decimal("marginPercent", { precision: 5, scale: 2 })
      .default("0")
      .notNull(),
    minimumMargin: decimal("minimumMargin", { precision: 15, scale: 2 })
      .default("0")
      .notNull(),
    roundingStep: decimal("roundingStep", { precision: 15, scale: 2 })
      .default("250")
      .notNull(),
    priceValidityHours: int("priceValidityHours"),
    cardColorToken: varchar("cardColorToken", { length: 30 }),
    imageUrl: mediumtext("imageUrl"),
    isActive: boolean("isActive").default(true).notNull(),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  (t) => ({
    providerIdx: index("idx_doffering_provider").on(t.providerId),
  }),
);

export type DigitalOffering = typeof digitalOfferings.$inferSelect;

export type InsertDigitalOffering = typeof digitalOfferings.$inferInsert;

/**
 * ربط عرض رقمي بفرع (تفعيل/ترتيب عرض/مفضّلة + محفظة اختيارية).
 * مفتاح أساسي مركّب (offeringId, branchId).
 */
export const digitalOfferingBranches = mysqlTable(
  "digitalOfferingBranches",
  {
    offeringId: bigint("offeringId", { mode: "number" })
      .notNull()
      .references(() => digitalOfferings.id),
    branchId: bigint("branchId", { mode: "number" })
      .notNull()
      .references(() => branches.id),
    walletId: bigint("walletId", { mode: "number" }).references(
      () => digitalWallets.id,
    ),
    isActive: boolean("isActive").default(true).notNull(),
    isFavorite: boolean("isFavorite").default(false).notNull(),
    displayOrder: int("displayOrder").default(0).notNull(),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  (t) => ({
    pk: primaryKey({
      columns: [t.offeringId, t.branchId],
      name: "pk_doffering_branch",
    }),
    branchIdx: index("idx_dob_branch").on(t.branchId),
  }),
);

export type DigitalOfferingBranch = typeof digitalOfferingBranches.$inferSelect;

export type InsertDigitalOfferingBranch =
  typeof digitalOfferingBranches.$inferInsert;

/**
 * دُفعات أسعار العروض الرقمية: مسودة → منشورة → مُلغاة.
 * copiedFromBatchId: مرجع ذاتي بلا قيد FK (نمط categories.parentId).
 */
export const digitalPriceBatches = mysqlTable(
  "digitalPriceBatches",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    branchId: bigint("branchId", { mode: "number" })
      .notNull()
      .references(() => branches.id),
    providerId: bigint("providerId", { mode: "number" })
      .notNull()
      .references(() => digitalProviders.id),
    businessDate: date("businessDate", { mode: "string" }).notNull(),
    // مبرّر موجز لقرار سعر اليوم: يظهر مع الدفعة المحفوظة ولا يغيّر أي قيد سابق.
    changeReason: varchar("changeReason", { length: 300 }),
    status: mysqlEnum("status", [
      "DRAFT",
      "PUBLISHED",
      "SUPERSEDED",
      "CANCELLED",
    ])
      .default("DRAFT")
      .notNull(),
    // مرجع ذاتي — الدُفعة المنسوخة منها (بلا FK بنيوي، نمط parentId).
    copiedFromBatchId: bigint("copiedFromBatchId", { mode: "number" }),
    createdBy: int("createdBy")
      .notNull()
      .references(() => users.id),
    publishedBy: int("publishedBy").references(() => users.id),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    publishedAt: timestamp("publishedAt"),
    // §٧.١ (هجرة 0130): اعتماد مديرٍ ثانٍ حين تتغيّر حصةُ بطاقةٍ ≥٥٠٪ عن السعر النافذ.
    // يُمسَح في `saveDraft` عند أيّ تعديل ⇒ لا يُعتمَد سعرٌ ثمّ يُنشَر غيره.
    bigChangeApprovedBy: int("bigChangeApprovedBy").references(() => users.id),
    bigChangeApprovedAt: timestamp("bigChangeApprovedAt"),
    // عمودان مولَّدان STORED + فهرسان فريدان (هجرة 0127، تُطبَّق عبر ci-apply-extra-migrations):
    // draftKey يحمل NULL خارج DRAFT وpublishedKey خارج PUBLISHED، وفهرس MySQL الفريد يقبل تكرار
    // NULL ⇒ «مسودّة واحدة لكل (فرع×مزوّد×تاريخ)» و«منشورة واحدة سارية لكل (فرع×مزوّد)».
    // drizzle لا يَلمسهما (read-only من JS) — مُعرَّفان هنا للأنواع فقط، نمط products.searchNorm.
    draftKey: varchar("draftKey", { length: 80 }),
    publishedKey: varchar("publishedKey", { length: 80 }),
  },
  (t) => ({
    branchProviderIdx: index("idx_dpbatch_branch_provider").on(
      t.branchId,
      t.providerId,
    ),
    statusIdx: index("idx_dpbatch_status").on(t.status),
  }),
);

export type DigitalPriceBatch = typeof digitalPriceBatches.$inferSelect;

export type InsertDigitalPriceBatch = typeof digitalPriceBatches.$inferInsert;

/**
 * نسخ أسعار العروض الرقمية داخل دُفعة. كل نسخة = عرض × فرع × تاريخ سريان.
 */
export const digitalPriceVersions = mysqlTable(
  "digitalPriceVersions",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    batchId: bigint("batchId", { mode: "number" })
      .notNull()
      .references(() => digitalPriceBatches.id),
    branchId: bigint("branchId", { mode: "number" })
      .notNull()
      .references(() => branches.id),
    offeringId: bigint("offeringId", { mode: "number" })
      .notNull()
      .references(() => digitalOfferings.id),
    providerShare: decimal("providerShare", {
      precision: 15,
      scale: 2,
    }).notNull(),
    sellPrice: decimal("sellPrice", { precision: 15, scale: 2 }).notNull(),
    marginAmount: decimal("marginAmount", {
      precision: 15,
      scale: 2,
    }).notNull(),
    validFrom: timestamp("validFrom").notNull(),
    validUntil: timestamp("validUntil"),
    createdBy: int("createdBy")
      .notNull()
      .references(() => users.id),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  (t) => ({
    batchOfferingUq: unique("uq_dpv_batch_offering").on(
      t.batchId,
      t.offeringId,
    ),
    offeringIdx: index("idx_dpv_offering").on(t.offeringId),
    branchIdx: index("idx_dpv_branch").on(t.branchId),
  }),
);

export type DigitalPriceVersion = typeof digitalPriceVersions.$inferSelect;

export type InsertDigitalPriceVersion =
  typeof digitalPriceVersions.$inferInsert;

/**
 * السعر الحالي الساري لكل عرض × فرع (مؤشّر مادّيّ — صفّ واحد لكل زوج).
 * مفتاح أساسي مركّب (branchId, offeringId).
 */
export const digitalCurrentPrices = mysqlTable(
  "digitalCurrentPrices",
  {
    branchId: bigint("branchId", { mode: "number" })
      .notNull()
      .references(() => branches.id),
    offeringId: bigint("offeringId", { mode: "number" })
      .notNull()
      .references(() => digitalOfferings.id),
    priceVersionId: bigint("priceVersionId", { mode: "number" })
      .notNull()
      .references(() => digitalPriceVersions.id),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  (t) => ({
    pk: primaryKey({
      columns: [t.branchId, t.offeringId],
      name: "pk_dcurrent_price",
    }),
  }),
);

export type DigitalCurrentPrice = typeof digitalCurrentPrices.$inferSelect;

export type InsertDigitalCurrentPrice =
  typeof digitalCurrentPrices.$inferInsert;

/**
 * بلاغات تغيّر سعر المزوّد — يسجّلها الكاشير ويعالجها المدير.
 */
export const digitalPriceChangeReports = mysqlTable(
  "digitalPriceChangeReports",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    branchId: bigint("branchId", { mode: "number" })
      .notNull()
      .references(() => branches.id),
    offeringId: bigint("offeringId", { mode: "number" })
      .notNull()
      .references(() => digitalOfferings.id),
    providerId: bigint("providerId", { mode: "number" })
      .notNull()
      .references(() => digitalProviders.id),
    currentPriceVersionId: bigint("currentPriceVersionId", {
      mode: "number",
    }).notNull(),
    reportedProviderShare: decimal("reportedProviderShare", {
      precision: 15,
      scale: 2,
    }).notNull(),
    status: mysqlEnum("status", ["OPEN", "APPROVED", "REJECTED", "RESOLVED"])
      .default("OPEN")
      .notNull(),
    reportedBy: int("reportedBy")
      .notNull()
      .references(() => users.id),
    resolvedBy: int("resolvedBy").references(() => users.id),
    resolutionPriceVersionId: bigint("resolutionPriceVersionId", {
      mode: "number",
    }),
    notes: text("notes"),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    resolvedAt: timestamp("resolvedAt"),
  },
  (t) => ({
    statusIdx: index("idx_dpcr_status").on(t.status),
    providerIdx: index("idx_dpcr_provider").on(t.providerId),
    fkCurrPv: foreignKey({
      columns: [t.currentPriceVersionId],
      foreignColumns: [digitalPriceVersions.id],
      name: "fk_dpcr_curr_pv",
    }),
    fkResPv: foreignKey({
      columns: [t.resolutionPriceVersionId],
      foreignColumns: [digitalPriceVersions.id],
      name: "fk_dpcr_res_pv",
    }),
  }),
);

export type DigitalPriceChangeReport =
  typeof digitalPriceChangeReports.$inferSelect;

export type InsertDigitalPriceChangeReport =
  typeof digitalPriceChangeReports.$inferInsert;

/**
 * نيّات بيع رقمية (سلة مُحضَّرة): دورة حياة PREPARED → EXECUTING → EXECUTED → FINALIZED.
 * تُلغى تلقائياً عند انقضاء expiresAt.
 */
export const digitalSaleIntents = mysqlTable(
  "digitalSaleIntents",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    clientRequestId: varchar("clientRequestId", { length: 80 })
      .notNull()
      .unique("uq_dsi_client_request"),
    branchId: bigint("branchId", { mode: "number" })
      .notNull()
      .references(() => branches.id),
    shiftId: bigint("shiftId", { mode: "number" }).references(() => shifts.id),
    createdBy: int("createdBy")
      .notNull()
      .references(() => users.id),
    // WRITEOFF_PENDING/WRITTEN_OFF (هجرة 0129): مسار إنهاء النيّة العالقة بشطبٍ باعتمادٍ ثنائيّ.
    status: mysqlEnum("status", [
      "PREPARED",
      "EXECUTING",
      "EXECUTED",
      "FINALIZED",
      "CANCELLED",
      "EXPIRED",
      "NEEDS_REVIEW",
      "WRITEOFF_PENDING",
      "WRITTEN_OFF",
    ])
      .default("PREPARED")
      .notNull(),
    cartFingerprint: varchar("cartFingerprint", { length: 64 }).notNull(),
    checkoutSnapshot: json("checkoutSnapshot").$type<DigitalCheckoutSnapshot>(),
    paymentMethod: varchar("paymentMethod", { length: 20 }).notNull(),
    /** محاولة قبض الزبون بالبطاقة، مستقلة عن مرجع إصدار الكرت لدى مزوّد البطاقات. */
    externalPaymentAttemptId: bigint("externalPaymentAttemptId", {
      mode: "number",
    }).unique("uq_dsi_extpay_attempt"),
    externalPaymentDeviceId: varchar("externalPaymentDeviceId", { length: 64 }),
    expectedTotal: decimal("expectedTotal", {
      precision: 15,
      scale: 2,
    }).notNull(),
    invoiceId: bigint("invoiceId", { mode: "number" })
      .references(() => invoices.id)
      .unique("uq_dsi_invoice"),
    expiresAt: timestamp("expiresAt").notNull(),
    // أثر الشطب (هجرة 0129): مَن طلب ولماذا، ومَن اعتمد ومتى — أساس فحص SOD (طالب ≠ معتمِد).
    writeoffRequestedBy: int("writeoffRequestedBy").references(() => users.id),
    writeoffRequestedAt: timestamp("writeoffRequestedAt"),
    writeoffReason: varchar("writeoffReason", { length: 300 }),
    writeoffApprovedBy: int("writeoffApprovedBy").references(() => users.id),
    writeoffApprovedAt: timestamp("writeoffApprovedAt"),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  (t) => ({
    statusIdx: index("idx_dsi_status").on(t.status),
    branchIdx: index("idx_dsi_branch").on(t.branchId),
    externalPaymentAttemptFk: foreignKey({
      name: "fk_dsi_extpay_attempt",
      columns: [t.externalPaymentAttemptId],
      foreignColumns: [externalPaymentAttempts.id],
    }),
  }),
);

export type DigitalSaleIntent = typeof digitalSaleIntents.$inferSelect;

export type InsertDigitalSaleIntent = typeof digitalSaleIntents.$inferInsert;

/**
 * حجوزات أرصدة المحفظة الرقمية: تُحجَز عند إعداد النيّة وتُستهلَك/تُطلَق عند التنفيذ/الإلغاء.
 */
export const digitalWalletReservations = mysqlTable(
  "digitalWalletReservations",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    walletId: bigint("walletId", { mode: "number" })
      .notNull()
      .references(() => digitalWallets.id),
    intentId: bigint("intentId", { mode: "number" })
      .notNull()
      .references(() => digitalSaleIntents.id),
    amount: decimal("amount", { precision: 15, scale: 2 }).notNull(),
    status: mysqlEnum("status", ["ACTIVE", "CONSUMED", "RELEASED"])
      .default("ACTIVE")
      .notNull(),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    consumedAt: timestamp("consumedAt"),
    releasedAt: timestamp("releasedAt"),
  },
  (t) => ({
    walletIntentUq: unique("uq_dwr_wallet_intent").on(t.walletId, t.intentId),
    intentIdx: index("idx_dwr_intent").on(t.intentId),
  }),
);

export type DigitalWalletReservation =
  typeof digitalWalletReservations.$inferSelect;

export type InsertDigitalWalletReservation =
  typeof digitalWalletReservations.$inferInsert;

/**
 * حجز مخزون السلة المختلطة طوال نافذة إصدار البطاقة الخارجية.
 * السطر ذو reservedBase=0 يقفل معنى sourceVariant فقط (وصفة/بكج/وحدة) بلا حجز كمية؛
 * السطر الموجب يساهم أيضاً في reservationStock حتى لا يصدر الكرت ثم تفشل الفاتورة لنفاد المادة.
 */
export const digitalIntentInventoryReservations = mysqlTable(
  "digitalIntentInventoryReservations",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    intentId: bigint("intentId", { mode: "number" }).notNull(),
    branchId: bigint("branchId", { mode: "number" }).notNull(),
    /** السطر العادي أو الخدمة أو البكج الذي ولّد الطلب. */
    sourceVariantId: bigint("sourceVariantId", { mode: "number" }).notNull(),
    /** الصنف المخزني المحجوز؛ يساوي المصدر لقفل كتالوج بلا كمية. */
    stockVariantId: bigint("stockVariantId", { mode: "number" }).notNull(),
    reservedBase: quantityColumn("reservedBase").default(0).notNull(),
    status: mysqlEnum("status", ["ACTIVE", "CONSUMED", "RELEASED"])
      .default("ACTIVE")
      .notNull(),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    consumedAt: timestamp("consumedAt"),
    releasedAt: timestamp("releasedAt"),
  },
  (t) => ({
    intentSourceStockUq: unique("uq_diir_intent_source_stock").on(
      t.intentId,
      t.sourceVariantId,
      t.stockVariantId,
    ),
    intentStatusIdx: index("idx_diir_intent_status").on(t.intentId, t.status),
    sourceStatusIdx: index("idx_diir_source_status").on(
      t.sourceVariantId,
      t.status,
    ),
    stockBranchStatusIdx: index("idx_diir_stock_branch_status").on(
      t.stockVariantId,
      t.branchId,
      t.status,
    ),
    reservedNonnegativeChk: check(
      "chk_diir_reserved_nonnegative",
      sql`${t.reservedBase} >= 0`,
    ),
    intentFk: foreignKey({
      columns: [t.intentId],
      foreignColumns: [digitalSaleIntents.id],
      name: "fk_diir_intent",
    }).onDelete("restrict"),
    branchFk: foreignKey({
      columns: [t.branchId],
      foreignColumns: [branches.id],
      name: "fk_diir_branch",
    }).onDelete("restrict"),
    sourceVariantFk: foreignKey({
      columns: [t.sourceVariantId],
      foreignColumns: [productVariants.id],
      name: "fk_diir_source_variant",
    }).onDelete("restrict"),
    stockVariantFk: foreignKey({
      columns: [t.stockVariantId],
      foreignColumns: [productVariants.id],
      name: "fk_diir_stock_variant",
    }).onDelete("restrict"),
  }),
);

export type DigitalIntentInventoryReservation =
  typeof digitalIntentInventoryReservations.$inferSelect;

export type InsertDigitalIntentInventoryReservation =
  typeof digitalIntentInventoryReservations.$inferInsert;

/**
 * بنود نيّة البيع الرقمية: كل بند = عرض رقمي بلقطات سعر وحالة تنفيذ.
 */
export const digitalSaleIntentItems = mysqlTable(
  "digitalSaleIntentItems",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    intentId: bigint("intentId", { mode: "number" })
      .notNull()
      .references(() => digitalSaleIntents.id),
    lineKey: varchar("lineKey", { length: 64 }).notNull(),
    /** NULL for legacy single-card operations; one key per provider basket. */
    providerBasketKey: varchar("providerBasketKey", { length: 64 }),
    /** Only the owner retains the globally unique provider reference claim. */
    referenceOwnerItemId: bigint("referenceOwnerItemId", { mode: "number" }),
    offeringId: bigint("offeringId", { mode: "number" })
      .notNull()
      .references(() => digitalOfferings.id),
    // ش٧ (هجرة 0128): المزوّد مُنزَّل على البند — القيد الفريد «مرجع واحد لكل مزوّد» يحتاجه في
    // الصفّ نفسه. ثابتٌ بعد الإنشاء (مشتقٌّ من digitalOfferings.providerId لحظة الإعداد).
    providerId: bigint("providerId", { mode: "number" }).notNull().default(0),
    priceVersionId: bigint("priceVersionId", { mode: "number" }).notNull(),
    sellPriceSnapshot: decimal("sellPriceSnapshot", {
      precision: 15,
      scale: 2,
    }).notNull(),
    providerShareSnapshot: decimal("providerShareSnapshot", {
      precision: 15,
      scale: 2,
    }).notNull(),
    marginSnapshot: decimal("marginSnapshot", {
      precision: 15,
      scale: 2,
    }).notNull(),
    fulfillmentStatus: mysqlEnum("fulfillmentStatus", [
      "PENDING",
      "SUCCESS",
      "FAILED",
      "UNKNOWN",
    ])
      .default("PENDING")
      .notNull(),
    providerReference: varchar("providerReference", { length: 120 }),
    confirmedBy: int("confirmedBy").references(() => users.id),
    confirmedAt: timestamp("confirmedAt"),
    studentCustomerId: bigint("studentCustomerId", {
      mode: "number",
    }).references(() => customers.id),
    studentNameSnapshot: varchar("studentNameSnapshot", { length: 255 }),
    studentPhoneSnapshot: varchar("studentPhoneSnapshot", { length: 20 }),
    guardianPhoneSnapshot: varchar("guardianPhoneSnapshot", { length: 20 }),
    studentAddressSnapshot: text("studentAddressSnapshot"),
    // عمود مولَّد STORED + فهرس فريد (هجرة 0128، تُطبَّق عبر ci-apply-extra-migrations):
    // NULL ما لم يوجد مرجع ⇒ الفهرس الفريد يقبل تكرار NULL، فينحصر المنع على البنود ذات المرجع.
    // drizzle لا يَلمسه (read-only من JS) — مُعرَّف هنا للأنواع فقط، نمط products.searchNorm.
    refKey: varchar("refKey", { length: 160 }),
  },
  (t) => ({
    intentLineUq: unique("uq_dsii_intent_line").on(t.intentId, t.lineKey),
    basketOwnerTargetUq: unique("uq_dsii_basket_owner_target").on(t.intentId, t.providerId, t.providerBasketKey, t.id),
    basketOwnerFk: foreignKey({
      columns: [t.intentId, t.providerId, t.providerBasketKey, t.referenceOwnerItemId],
      foreignColumns: [t.intentId, t.providerId, t.providerBasketKey, t.id],
      name: "fk_dsii_basket_owner",
    }),
    offeringIdx: index("idx_dsii_offering").on(t.offeringId),
    fkPv: foreignKey({
      columns: [t.priceVersionId],
      foreignColumns: [digitalPriceVersions.id],
      name: "fk_dsii_pv",
    }),
  }),
);

export type DigitalSaleIntentItem = typeof digitalSaleIntentItems.$inferSelect;

export type InsertDigitalSaleIntentItem =
  typeof digitalSaleIntentItems.$inferInsert;

/**
 * قرار معالجة عملية بيع رقمية لم تكتمل.
 *
 * الطلب لا يُحدث أثراً مالياً. التنفيذ لا يتم إلا بعد اعتماد مدير آخر، ثم يُطبّق
 * أحد المسارات الثلاثة الذرية: إلغاء بلا إصدار، إكمال البيع، أو إثبات خسارة.
 */
export const digitalSaleReviewResolutions = mysqlTable(
  "digitalSaleReviewResolutions",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    intentId: bigint("intentId", { mode: "number" })
      .notNull()
      .unique("uq_dsrr_intent"),
    decision: mysqlEnum("decision", [
      "CANCEL_NO_ISSUE",
      "FINALIZE_SALE",
      "WRITEOFF_LOSS",
      "SETTLE_PARTIAL",
    ]).notNull(),
    status: mysqlEnum("status", ["PENDING", "APPROVED", "REJECTED"])
      .default("PENDING")
      .notNull(),
    reason: varchar("reason", { length: 500 }).notNull(),
    requestedBy: int("requestedBy").notNull(),
    requestedAt: timestamp("requestedAt").defaultNow().notNull(),
    reviewedBy: int("reviewedBy"),
    reviewedAt: timestamp("reviewedAt"),
    reviewReason: varchar("reviewReason", { length: 500 }),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  (t) => ({
    statusIdx: index("idx_dsrr_status").on(t.status),
    intentFk: foreignKey({
      columns: [t.intentId],
      foreignColumns: [digitalSaleIntents.id],
      name: "fk_dsrr_intent",
    }),
    requesterFk: foreignKey({
      columns: [t.requestedBy],
      foreignColumns: [users.id],
      name: "fk_dsrr_requester",
    }),
    reviewerFk: foreignKey({
      columns: [t.reviewedBy],
      foreignColumns: [users.id],
      name: "fk_dsrr_reviewer",
    }),
  }),
);

export type DigitalSaleReviewResolution =
  typeof digitalSaleReviewResolutions.$inferSelect;

/** لقطة قرار كل بند داخل طلب المعالجة؛ تحفظ ما طابقه المدير مع تقرير جهاز المزوّد. */
export const digitalSaleReviewResolutionItems = mysqlTable(
  "digitalSaleReviewResolutionItems",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    resolutionId: bigint("resolutionId", { mode: "number" }).notNull(),
    intentItemId: bigint("intentItemId", { mode: "number" }).notNull(),
    outcome: mysqlEnum("outcome", ["ISSUED", "NOT_ISSUED"]).notNull(),
    providerReference: varchar("providerReference", { length: 120 }),
  },
  (t) => ({
    itemUq: unique("uq_dsrri_item").on(t.intentItemId),
    resolutionIdx: index("idx_dsrri_resolution").on(t.resolutionId),
    resolutionFk: foreignKey({
      columns: [t.resolutionId],
      foreignColumns: [digitalSaleReviewResolutions.id],
      name: "fk_dsrri_resolution",
    }),
    itemFk: foreignKey({
      columns: [t.intentItemId],
      foreignColumns: [digitalSaleIntentItems.id],
      name: "fk_dsrri_item",
    }),
  }),
);

export type DigitalSaleReviewResolutionItem =
  typeof digitalSaleReviewResolutionItems.$inferSelect;

/**
 * تفاصيل البيع الرقمي: لقطة كاملة لبيانات كل بند رقمي مُباع (مرتبط ببند الفاتورة).
 */
export const digitalSaleDetails = mysqlTable(
  "digitalSaleDetails",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    invoiceId: bigint("invoiceId", { mode: "number" })
      .notNull()
      .references(() => invoices.id),
    invoiceItemId: bigint("invoiceItemId", { mode: "number" })
      .notNull()
      .references(() => invoiceItems.id)
      .unique("uq_dsd_invoice_item"),
    intentItemId: bigint("intentItemId", { mode: "number" })
      .notNull()
      .references(() => digitalSaleIntentItems.id)
      .unique("uq_dsd_intent_item"),
    offeringId: bigint("offeringId", { mode: "number" })
      .notNull()
      .references(() => digitalOfferings.id),
    providerId: bigint("providerId", { mode: "number" })
      .notNull()
      .references(() => digitalProviders.id),
    priceVersionId: bigint("priceVersionId", { mode: "number" })
      .notNull()
      .references(() => digitalPriceVersions.id),
    settlementModeSnapshot: mysqlEnum("settlementModeSnapshot", [
      "PREPAID",
      "POSTPAID",
    ]).notNull(),
    sellPriceSnapshot: decimal("sellPriceSnapshot", {
      precision: 15,
      scale: 2,
    }).notNull(),
    providerShareSnapshot: decimal("providerShareSnapshot", {
      precision: 15,
      scale: 2,
    }).notNull(),
    profitSnapshot: decimal("profitSnapshot", {
      precision: 15,
      scale: 2,
    }).notNull(),
    providerReference: varchar("providerReference", { length: 120 }),
    // الكرت صادر · أو ردُّ خسارةٍ **طُلب وينتظر مديراً ثانياً** (هجرة 0132) · أو عُكس والمزوّد
    // أعاد الحصة · أو رُدّ ثمنه فعلاً والحصة خسارةٌ على المكتبة.
    // (0131 كانت قد حذفت `REVERSAL_PENDING` لأن لا كود يكتبها؛ هذه تُعيد حالةً معلّقة **مع** كودها.)
    fulfillmentStatus: mysqlEnum("fulfillmentStatus", [
      "ISSUED",
      "LOSS_REFUND_PENDING",
      "REVERSED",
      "LOSS_REFUND",
    ])
      .default("ISSUED")
      .notNull(),
    studentCustomerId: bigint("studentCustomerId", {
      mode: "number",
    }).references(() => customers.id),
    studentNameSnapshot: varchar("studentNameSnapshot", { length: 255 }),
    studentPhoneSnapshot: varchar("studentPhoneSnapshot", { length: 20 }),
    guardianPhoneSnapshot: varchar("guardianPhoneSnapshot", { length: 20 }),
    studentAddressSnapshot: text("studentAddressSnapshot"),
    subscriptionDurationDaysSnapshot: int("subscriptionDurationDaysSnapshot"),
    walletTransactionId: bigint("walletTransactionId", { mode: "number" }),
    // أثر ردّ الخسارة (هجرة 0132): مَن طلب ولماذا، ومَن اعتمد ومتى — أساس فحص SOD (طالب ≠ معتمِد).
    lossRefundRequestedBy: int("lossRefundRequestedBy").references(
      () => users.id,
    ),
    lossRefundRequestedAt: timestamp("lossRefundRequestedAt"),
    lossRefundReason: varchar("lossRefundReason", { length: 300 }),
    lossRefundApprovedBy: int("lossRefundApprovedBy").references(
      () => users.id,
    ),
    lossRefundApprovedAt: timestamp("lossRefundApprovedAt"),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  (t) => ({
    invoiceIdx: index("idx_dsd_invoice").on(t.invoiceId),
    providerIdx: index("idx_dsd_provider").on(t.providerId),
    fkWalletTx: foreignKey({
      columns: [t.walletTransactionId],
      foreignColumns: [digitalWalletTransactions.id],
      name: "fk_dsd_wallet_tx",
    }),
  }),
);

export type DigitalSaleDetail = typeof digitalSaleDetails.$inferSelect;

export type InsertDigitalSaleDetail = typeof digitalSaleDetails.$inferInsert;

/**
 * مطابقة أرصدة المحفظة الرقمية: مقارنة الرصيد المتوقّع بالفعلي لكل محفظة × يوم.
 */
export const digitalWalletReconciliations = mysqlTable(
  "digitalWalletReconciliations",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    walletId: bigint("walletId", { mode: "number" })
      .notNull()
      .references(() => digitalWallets.id),
    branchId: bigint("branchId", { mode: "number" })
      .notNull()
      .references(() => branches.id),
    businessDate: date("businessDate", { mode: "string" }).notNull(),
    expectedBalance: decimal("expectedBalance", {
      precision: 15,
      scale: 2,
    }).notNull(),
    actualBalance: decimal("actualBalance", {
      precision: 15,
      scale: 2,
    }).notNull(),
    variance: decimal("variance", { precision: 15, scale: 2 }).notNull(),
    status: mysqlEnum("status", ["MATCHED", "VARIANCE_OPEN", "RESOLVED"])
      .default("MATCHED")
      .notNull(),
    countedBy: int("countedBy")
      .notNull()
      .references(() => users.id),
    reviewedBy: int("reviewedBy").references(() => users.id),
    notes: text("notes"),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    reviewedAt: timestamp("reviewedAt"),
  },
  (t) => ({
    walletDateIdx: index("idx_dwrecon_wallet_date").on(
      t.walletId,
      t.businessDate,
    ),
    branchIdx: index("idx_dwrecon_branch").on(t.branchId),
  }),
);

export type DigitalWalletReconciliation =
  typeof digitalWalletReconciliations.$inferSelect;

export type InsertDigitalWalletReconciliation =
  typeof digitalWalletReconciliations.$inferInsert;

/**
 * طلبات الإرجاع من المحطة (١٩/٨، هجرة 0213) — قرار المالك «طلب موظف + اعتماد مدير».
 *
 * لماذا: `returns.create` محصورٌ بالمدير، وموظّف الاستقبال يُقال له «استدعِ المدير» في
 * شاشته — بينما رفضُ الزبون وإرجاعُ المندوب **حدثٌ يوميّ**. فإمّا يتوقّف العمل حتى يحضر
 * المدير، أو يُحفَظ المرتجع بحسابه فتضيع نسبةُ الفاعل الحقيقيّ.
 *
 * النمط مستنسَخٌ من `stockAdjustmentRequests` حرفياً: الطلب **مستند نيّةٍ لا مال** (لا قيد
 * ولا إيصال ولا حركة مخزون حتى الاعتماد)، ولقطةٌ تفاؤلية تمنع اعتماد طلبٍ بُني على حالةٍ
 * لم تعد قائمة، والمُعتمِد ≠ المُنشئ.
 */
export const returnRequests = mysqlTable(
  "returnRequests",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    invoiceId: bigint("invoiceId", { mode: "number" })
      .notNull()
      .references(() => invoices.id),
    branchId: bigint("branchId", { mode: "number" })
      .notNull()
      .references(() => branches.id),
    /** [{ invoiceItemId, baseQuantity }] — تُنفَّذ حرفياً عند الاعتماد. */
    linesJson: json("linesJson").notNull(),
    reason: varchar("reason", { length: 500 }).notNull(),
    /** لقطة `invoices.returnedTotal` لحظة الطلب — حارسٌ تفاؤليّ عند الاعتماد. */
    invoiceReturnedSnapshot: decimal("invoiceReturnedSnapshot", {
      precision: 15,
      scale: 2,
    })
      .default("0")
      .notNull(),
    status: mysqlEnum("returnRequestStatus", [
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
    resultReturnInvoiceId: bigint("resultReturnInvoiceId", { mode: "number" }),
    rejectionReason: varchar("rejectionReason", { length: 500 }),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  (table) => ({
    statusBranchIdx: index("idx_retreq_status_branch").on(
      table.status,
      table.branchId,
    ),
    invoiceIdx: index("idx_retreq_invoice").on(table.invoiceId),
    creatorIdx: index("idx_retreq_creator").on(table.createdBy),
  }),
);

export type ReturnRequest = typeof returnRequests.$inferSelect;

export const salesControlRequests = mysqlTable(
  "salesControlRequests",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    requestKey: varchar("requestKey", { length: 120 }).notNull(),
    invoiceId: bigint("invoiceId", { mode: "number" }).notNull().references(() => invoices.id),
    branchId: bigint("branchId", { mode: "number" }).notNull().references(() => branches.id),
    requestType: mysqlEnum("requestType", [
      "SALES_RETURN",
      "SALES_CANCEL",
      "SALES_REISSUE",
      "SALES_EXCHANGE",
      "SALES_DUE_DATE_CHANGE",
    ]).notNull(),
    // WITHDRAWN (هجرة 0326): سحبُ الطالب لطلبه — صفريّ الأثر، ويُحرّر `activeInvoiceId`
    // فتعود الفاتورة قابلةً لطلبٍ جديد. الاعتماد يبقى محكوماً بفصل المهام كما هو.
    status: mysqlEnum("status", ["PENDING", "APPROVED", "REJECTED", "STALE", "WITHDRAWN"]).default("PENDING").notNull(),
    payload: json("payload").notNull(),
    payloadHash: char("payloadHash", { length: 64 }).notNull(),
    invoiceSnapshot: json("invoiceSnapshot").notNull(),
    snapshotHash: char("snapshotHash", { length: 64 }).notNull(),
    reason: varchar("reason", { length: 500 }).notNull(),
    requestedBy: int("requestedBy").notNull().references(() => users.id),
    reviewedBy: int("reviewedBy").references(() => users.id),
    reviewedAt: timestamp("reviewedAt"),
    reviewNote: varchar("reviewNote", { length: 500 }),
    resultInvoiceId: bigint("resultInvoiceId", { mode: "number" }).references(() => invoices.id),
    appliedAt: timestamp("appliedAt"),
    activeInvoiceId: bigint("activeInvoiceId", { mode: "number" }).generatedAlwaysAs(sql`(CASE WHEN status = 'PENDING' THEN invoiceId ELSE NULL END)`, { mode: "stored" }),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  (t) => ({
    requestKeyUq: unique("salesControlRequests_requestKey_unique").on(t.requestKey),
    activeInvoiceUq: unique("salesControlRequests_active_invoice_unique").on(t.activeInvoiceId),
    branchStatusIdx: index("idx_sales_control_branch_status").on(t.branchId, t.status),
    invoiceStatusIdx: index("idx_sales_control_invoice_status").on(t.invoiceId, t.status),
    requesterIdx: index("idx_sales_control_requester").on(t.requestedBy),
    reviewerIdx: index("idx_sales_control_reviewer").on(t.reviewedBy),
    decisionShape: check("chk_sales_control_decision_shape", sql`(
      (${t.status} = 'PENDING' AND ${t.reviewedBy} IS NULL AND ${t.reviewedAt} IS NULL AND ${t.appliedAt} IS NULL)
      OR (${t.status} = 'APPROVED' AND ${t.reviewedBy} IS NOT NULL AND ${t.reviewedAt} IS NOT NULL AND ${t.appliedAt} IS NOT NULL)
      OR (${t.status} IN ('REJECTED','STALE','WITHDRAWN') AND ${t.reviewedBy} IS NOT NULL AND ${t.reviewedAt} IS NOT NULL AND ${t.appliedAt} IS NULL)
    )`),
    // `chk_sales_control_maker_checker` أُسقط بالهجرة 0336؛ التطبيق يستثني المالك
    // النشط فقط ويبقي فصل المهام على الموظفين.
  }),
);

export type SalesControlRequest = typeof salesControlRequests.$inferSelect;

export type InsertSalesControlRequest = typeof salesControlRequests.$inferInsert;

export const salesExchangeCommands = mysqlTable(
  "salesExchangeCommands",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    controlRequestId: bigint("controlRequestId", { mode: "number" }).notNull(),
    commandKey: varchar("commandKey", { length: 120 }).notNull(),
    branchId: bigint("branchId", { mode: "number" }).notNull().references(() => branches.id),
    originalInvoiceId: bigint("originalInvoiceId", { mode: "number" }).notNull().references(() => invoices.id),
    replacementInvoiceId: bigint("replacementInvoiceId", { mode: "number" }).notNull().references(() => invoices.id),
    payloadHash: char("payloadHash", { length: 64 }).notNull(),
    snapshotHash: char("snapshotHash", { length: 64 }).notNull(),
    originalTotal: decimal("originalTotal", { precision: 15, scale: 2 }).notNull(),
    replacementTotal: decimal("replacementTotal", { precision: 15, scale: 2 }).notNull(),
    deltaAmount: decimal("deltaAmount", { precision: 15, scale: 2 }).default("0").notNull(),
    settlementKind: mysqlEnum("settlementKind", ["NONE", "COLLECT", "CASH_REFUND", "CUSTOMER_CREDIT", "OUTSTANDING"]).notNull(),
    settlementMethod: mysqlEnum("settlementMethod", ["CASH", "CARD", "CHECK", "TRANSFER", "WALLET"]),
    requestedBy: int("requestedBy").notNull().references(() => users.id),
    approvedBy: int("approvedBy").notNull().references(() => users.id),
    executedAt: timestamp("executedAt").defaultNow().notNull(),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  (t) => ({
    controlRequestUq: unique("salesExchangeCommands_controlRequest_unique").on(t.controlRequestId),
    commandKeyUq: unique("salesExchangeCommands_commandKey_unique").on(t.commandKey),
    replacementUq: unique("salesExchangeCommands_replacement_unique").on(t.replacementInvoiceId),
    originalIdx: index("idx_sales_exchange_original").on(t.originalInvoiceId),
    branchDateIdx: index("idx_sales_exchange_branch_date").on(t.branchId, t.executedAt),
    controlRequestFk: foreignKey({
      name: "fk_sales_exchange_control_request",
      columns: [t.controlRequestId],
      foreignColumns: [salesControlRequests.id],
    }),
    // `chk_sales_exchange_maker_checker` أُسقط بالهجرة 0336 لنفس عقد طلب البيع الأم.
    deltaNonnegative: check("chk_sales_exchange_delta_nonnegative", sql`${t.deltaAmount} >= 0`),
    invoiceDistinct: check("chk_sales_exchange_invoice_distinct", sql`${t.originalInvoiceId} <> ${t.replacementInvoiceId}`),
  }),
);

export type SalesExchangeCommand = typeof salesExchangeCommands.$inferSelect;

export type InsertSalesExchangeCommand = typeof salesExchangeCommands.$inferInsert;
