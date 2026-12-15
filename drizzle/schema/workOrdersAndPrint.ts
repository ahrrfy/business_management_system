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
  date,
  json,
  index,
  unique,
  check,
  type AnyMySqlColumn,
} from "drizzle-orm/mysql-core";
import { sql } from "drizzle-orm";
import { quantityColumn } from "../quantityColumn";
import type { CheckoutChargesInput } from "../../shared/checkoutCharges";
import type {
  DraftMaterialInput,
  PrintMaterialConsumptionBasis,
} from "../../shared/workOrderInvoiceContract";
import { branches, customers, users } from "./coreAndIdentity";
import { productUnits, productVariants } from "./catalog";
import { conversations } from "./crmAndStorefront";
import { invoices, shifts } from "./salesAndReturns";
import { receipts } from "./cashAndAccounting";

/* ============================ أوامر الشغل / التخصيص / المطبعة ============================ */

export const workOrders = mysqlTable(
  "workOrders",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    orderNumber: varchar("orderNumber", { length: 50 }).notNull().unique(),
    branchId: bigint("branchId", { mode: "number" })
      .notNull()
      .references(() => branches.id),
    customerId: bigint("customerId", { mode: "number" }).references(
      () => customers.id,
    ),
    // المنتج الأساس الخام (درع زجاجي/خشبي) — قد يكون null لخدمة طباعة صرفة.
    baseVariantId: bigint("baseVariantId", { mode: "number" }).references(
      () => productVariants.id,
    ),
    /**
     * 0363 — لقطة وحدة/كمية الصنف الأساس لحظة إنشاء الأمر. لا يجوز للتسليم أن يختار
     * أول وحدة حالية بعد أشهر، ولا أن يفترض quantity = baseQuantity. NULL في الأعمدة
     * الثلاثة مع baseVariantId غير NULL يعني صفاً تاريخياً غير موثوق يفشل مغلقاً.
     */
    baseProductUnitId: bigint("baseProductUnitId", { mode: "number" }).references(
      () => productUnits.id,
    ),
    baseBaseQuantity: quantityColumn("baseBaseQuantity"),
    /** TRUE = الصنف الأساس مادي ويجب أن يظهر مادةً إلزامية؛ FALSE = خدمة بلا خصمٍ لذاتها. */
    baseConsumesInventory: boolean("baseConsumesInventory"),
    title: varchar("title", { length: 255 }).notNull(),
    customizationText: text("customizationText"),
    quantity: int("quantity").default(1).notNull(),
    materialsCost: decimal("materialsCost", { precision: 15, scale: 2 })
      .default("0")
      .notNull(),
    laborCost: decimal("laborCost", { precision: 15, scale: 2 })
      .default("0")
      .notNull(),
    salePrice: decimal("salePrice", { precision: 15, scale: 2 })
      .default("0")
      .notNull(),
    // v3-add-screens: قناة الاستلام + معرّفها (handle).
    receptionChannel: mysqlEnum("receptionChannel", [
      "WALK_IN",
      "WHATSAPP",
      "INSTAGRAM",
      "TIKTOK",
      "PHONE",
      "OTHER",
    ]).default("WALK_IN"),
    channelHandle: varchar("channelHandle", { length: 120 }),
    // v3-add-screens: أولوية، عربون، الدفع (نقدي/بطاقة/تحويل) + المرجع + إيصال.
    priority: mysqlEnum("woPriority", ["LOW", "NORMAL", "URGENT"]).default(
      "NORMAL",
    ),
    deposit: decimal("deposit", { precision: 15, scale: 2 }).default("0"),
    // ش٥: TELECOM — عربونٌ بأيّ طريقة (م٢) يشمل رصيد زين؛ توسيع enum قائم = 0154 + extras (V10).
    // صدق طريقة الدفع (١٨/٨، هجرة 0210): بلا افتراض — الطريقة تخصّ **العربون**، وأمرٌ بلا
    // عربون يبقى NULL. كان `default("CASH")` يسحق null الصريح فيُقرأ أمرٌ لم يُقبض فيه دينار
    // كأنّه «دُفع نقداً» (بلاغ المالك: «جميع الفواتير تظهر نقدية»).
    paymentMethod: mysqlEnum("woPaymentMethod", [
      "CASH",
      "CARD",
      "TRANSFER",
      "WALLET",
      "TELECOM",
    ]),
    // paymentMode (٢٨/٨/٢٦، هجرة 0276): يتشقّق «متى يُتوقَّع دفعُ ما تبقّى» عن «كيف قُبض العربون».
    // القيَم نفسها كـinvoices.paymentMode (مصدر ذخيرة مشترك). أمر شغلٍ بـpaymentMode='COD' يعني
    // المندوب سيُحصِّل عند التسليم — يُتجاوز فحصُ حدّ الائتمان في workOrder.deliver.
    // اسم العمود = "paymentMode" (يطابق الهجرة SQL 0276 و invoices.paymentMode). Drizzle
    // mysqlEnum inline (لا نوعاً معرَّفاً)، فلا تعارض بين جدولَين يحملان عموداً بنفس الاسم.
    paymentMode: mysqlEnum("paymentMode", ["PREPAID", "COD", "CREDIT"])
      .default("PREPAID")
      .notNull(),
    paymentReference: varchar("paymentReference", { length: 100 }),
    // v3-add-screens(100%): TEXT لاستيعاب data URLs (≥100KB) عند الترميز المضمَّن.
    paymentReceiptUrl: text("paymentReceiptUrl"),
    // ش٠ (٥/٨، V3): هويّة إيصال العربون الصريحة — تُكتب لحظة قبضه في createWorkOrderInTx.
    // كان الالتقاط ظنّياً بـ`.limit(1)` على (workOrderId, IN, invoiceId NULL) فيتصادم مع إيصال
    // أجرة COUNTER (نفس البصمة) ⇒ إلغاء الأمر قد يردّ مبلغ الأجرة بدل العربون، والتسليم قد يربط
    // الإيصال الخاطئ بالفاتورة. بلا FK (receipts يشير إلى workOrders أصلاً — نتجنّب حلقة FK).
    depositReceiptId: bigint("depositReceiptId", { mode: "number" }),
    // v3-add-screens: التوصيل.
    hasDelivery: boolean("hasDelivery").default(false),
    deliveryAddress: text("deliveryAddress"),
    deliveryCost: decimal("deliveryCost", { precision: 15, scale: 2 }).default(
      "0",
    ),
    // هاتف مستلم التوصيل — مصدر حقيقة قابل للاستعلام (كان محصوراً بنصّ customizationText الحرّ).
    // يُقرأ افتراضياً عند إرسال المندوب (delivery/dispatch.ts) إن لم يُمرَّر صراحةً.
    deliveryPhone: varchar("deliveryPhone", { length: 20 }),
    // ٥/٨ — أجرة التوصيل تمريرٌ لا إيراد (قرار المالك): مَن يقبضها يُحدَّد لكل طلب.
    //   COURIER = المندوب يقبضها من الزبون (الافتراضي) ⇒ لا تمرّ بالدرج ولا بدفترنا إطلاقاً.
    //   COUNTER = الكاشير قبضها مقدّماً ⇒ تدخل الدرج **أمانةً** (التزام) وتُنقَص من توريد المندوب.
    //   SHOP    = المكتبة تتحمّلها (توصيل مجّاني للزبون) ⇒ مصروفٌ حقيقيّ عند التوريد.
    deliveryFeeCollection: mysqlEnum("deliveryFeeCollection", [
      "COURIER",
      "COUNTER",
      "SHOP",
    ])
      .default("COURIER")
      .notNull(),
    // زبون عابر بلا سجلّ عميل: اسمٌ وهاتفٌ مرجعيّان للطلب (طباعة/اتصال/تحويل للتوصيل).
    // لا يُنشئان عميلاً ولا ذمّة — customerId يبقى NULL ما لم يُحفَظ العميل صراحةً.
    contactName: varchar("contactName", { length: 255 }),
    contactPhone: varchar("contactPhone", { length: 32 }),
    status: mysqlEnum("workOrderStatus", [
      "RECEIVED",
      "IN_PROGRESS",
      "READY",
      "DELIVERED",
      "CANCELLED",
    ])
      .default("RECEIVED")
      .notNull(),
    /**
     * الموجة ١ (0292، ٣٠/٨/٢٦) — إشارةُ الفنّيّ **داخل** المرحلة، متعامدةٌ على `status`.
     * NORMAL = افتراض · READY = «جاهز للانتقال للتالية» · BLOCKED = «معطَّل + سبب».
     * ⛔ ليست حاكماً مالياً — القراراتُ المحاسبية تبقى على `status` وحدها.
     * القاموس الحاكم: [`shared/workOrderKanban.ts`](../shared/workOrderKanban.ts).
     */
    // اسمُ العمود مطابقٌ للـSQL في الهجرة (`kanbanState` بلا بادئة `wo`) — أوّل معامل
    // `mysqlEnum` هو اسم العمود لا اسم النوع، وانحرافُه يُسقط على الإنتاج وحده (يمسكه
    // `check:schema-drift`). لا تعارض: لا جدول آخر يحمل عموداً بهذا الاسم.
    kanbanState: mysqlEnum("kanbanState", ["NORMAL", "READY", "BLOCKED"])
      .default("NORMAL")
      .notNull(),
    /** يُفرض غير-فارغ في `setKanbanState` حين kanbanState = BLOCKED. */
    blockedReason: varchar("blockedReason", { length: 255 }),
    /**
     * ش٤ (0219) — سببُ الإلغاء ووقتُه وفاعله. نظيرُها موجودٌ في `receptionDrafts` و
     * `onlineOrders` وكان غائباً عن `workOrders` وحده، فيذوب «لم يحضر العميل» في إلغاءٍ
     * مجهول السبب. ⛔ ولا عمودَ **رمزٍ** ثانٍ: تقرير «لم يحضر أصحابها» يُشتقّ من عمر
     * الجاهزية (`workStartedAt + workSeconds`) — العمودُ للمساءلة والتقريرُ اشتقاق.
     */
    cancelReason: varchar("cancelReason", { length: 500 }),
    cancelledAt: timestamp("cancelledAt"),
    cancelledBy: int("cancelledBy").references(() => users.id),
    /**
     * ش٥ (0220) — **الطلبُ الجامع**: أوامرُ السلّة الواحدة تصير إخوة. لا كيانَ «طلب» جديد —
     * المسوّدة هي الطلب ولها `draftNumber`. والاشتقاق من `clientRequestId` **أحاديُّ
     * الاتجاه**: أمرُ الشغل لا يحمله، والربط في `idempotencyKeys` بـ`refId` **بلا فهرس** ⇒
     * سؤال «ما إخوةُ هذا الأمر؟» مسحٌ كاملٌ لجدولٍ ينمو بلا حدّ.
     */
    // ⚠️ بلا `.references()` **عمداً**: الثلاثة تُشكّل دورةً في استنتاج الأنواع
    //    (conversations ← workOrders ← receptionDrafts ← conversations) فينهار النوع إلى `any`
    //    ويسقط `pnpm check` في ملفّاتٍ لا علاقة لها. والمفتاح الأجنبيّ **مفروضٌ في القاعدة**
    //    بـ`fk_wo_draft` (هجرة 0220) — والهجرات مكتوبةٌ يدوياً هنا لا مولَّدةً من المخطّط.
    draftId: bigint("draftId", { mode: "number" }),
    invoiceId: bigint("invoiceId", { mode: "number" }).references(
      () => invoices.id,
    ),
    assignedTo: int("assignedTo").references(() => users.id),
    dueDate: date("dueDate"),
    // تَتبّع زَمن التَنفيذ الفِعلي (شَريحة #4 backend gaps):
    // workStartedAt يُكتَب عند startWorkOrder، workSeconds يُحسَب عند markWorkOrderReady
    // (= TIMESTAMPDIFF(SECOND, workStartedAt, NOW())). يَستبدل اشتقاق المؤقّت من auditLogs.
    workStartedAt: timestamp("workStartedAt"),
    workSeconds: int("workSeconds"),
    deliveredAt: timestamp("deliveredAt"),
    // تحرير بنود الأمر (0199) — التمييز البصريّ «مُعدَّل» الذي طلبه المالك (١٧/٨/٢٦).
    // ⚠️ لا يصحّ اشتقاقه من `updatedAt`: ذاك يتحرّك مع **كل** كتابة (تغيّر حالة، سحب، إسناد)
    // فيصبح كل أمرٍ «معدَّلاً» ويفقد الوسم معناه. هذه الأعمدة تُكتب من مسار تحرير البنود وحده.
    materialsEditedAt: timestamp("materialsEditedAt"),
    materialsEditedBy: int("materialsEditedBy").references(() => users.id),
    /** عدّاد تحريرات البنود — يميّز «عُدِّل مرّة» من «عُدِّل ٤ مرات» في المتابعة والتدقيق. */
    materialsEditCount: int("materialsEditCount").default(0).notNull(),
    /**
     * نسخة تحكّم متفائلة لكلّ كتابة على أمر الشغل. ترفعها قاعدة البيانات من trigger موحّد
     * كي تشمل جميع الكتّاب، لا مسارات الواجهة الجديدة وحدها. طلبات التعديل/الإلغاء تحفظ
     * baseVersion وتفشل STALE إن تغيّر الأمر قبل الاعتماد.
     */
    version: int("version").default(1).notNull(),
    createdBy: int("createdBy").references(() => users.id),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  (table) => ({
    numberIdx: index("idx_wo_number").on(table.orderNumber),
    branchIdx: index("idx_wo_branch").on(table.branchId),
    branchStatusIdIdx: index("idx_wo_branch_status_id").on(
      table.branchId,
      table.status,
      table.id,
    ),
    customerIdx: index("idx_wo_customer").on(table.customerId),
    statusIdx: index("idx_wo_status").on(table.status),
    // الموجة ١ (0292): KPIs العمود تجمع `count + sum + late` مقسّمةً على (status, kanbanState).
    statusKanbanIdx: index("idx_wo_status_kanban").on(table.status, table.kanbanState),
    // commissions (٦/٧/٢٦): يقسّي علاقة 1:1 أمر شغل↔فاتورة التسليم التي يعتمدها الإسناد الذكي
    // (فاتورة WORKORDER تُنسَب لمنشئ أمر الشغل عبر join على invoiceId) — تعدّد NULL مسموح.
    // ⚠ invoiceId عمود FK — drizzle-kit قد يُسقط UNIQUE عليه صامتاً؛ دقّق هجرة 0051 يدوياً.
    invoiceUq: unique("uq_wo_invoice").on(table.invoiceId),
    depositReceiptIdx: index("idx_wo_deposit_receipt").on(
      table.depositReceiptId,
    ),
    baseUnitIdx: index("idx_wo_base_unit").on(table.baseProductUnitId),
    baseSnapshotQtyPositive: check(
      "chk_wo_base_snapshot_qty_positive",
      sql`${table.baseBaseQuantity} IS NULL OR ${table.baseBaseQuantity} > 0`,
    ),
    baseSnapshotShape: check(
      "chk_wo_base_snapshot_shape",
      sql`(
        (${table.baseVariantId} IS NULL
          AND ${table.baseProductUnitId} IS NULL
          AND ${table.baseBaseQuantity} IS NULL
          AND ${table.baseConsumesInventory} IS NULL)
        OR
        (${table.baseVariantId} IS NOT NULL
          AND (
            (${table.baseProductUnitId} IS NULL
              AND ${table.baseBaseQuantity} IS NULL
              AND ${table.baseConsumesInventory} IS NULL)
            OR
            (${table.baseProductUnitId} IS NOT NULL
              AND ${table.baseBaseQuantity} IS NOT NULL
              AND ${table.baseConsumesInventory} IS NOT NULL)
          ))
      )`,
    ),
  }),
);

export type WorkOrder = typeof workOrders.$inferSelect;

export type InsertWorkOrder = typeof workOrders.$inferInsert;

/**
 * ش٢ (٥/٨/٢٦) — مسوّدة طلب محطة خدمة الزبائن (م١: تعديلٌ حرّ قبل التثبيت بصفر أثرٍ ماليّ).
 * الوثيقة الحاكمة docs/reception-cashier-system-design-2026-08-05.md §٥.١.
 * **صفرٌ ماليّ بنيوياً** (الثابت I1): الكيان لا يكتب في invoices/accountingEntries/
 * inventoryMovements أصلاً — يخرج تلقائياً من وعاء العمولة والأعمار وZ-report.
 */
export const receptionDrafts = mysqlTable(
  "receptionDrafts",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    /** DRF-{فرع}-{YYYYMMDD}-{NNNNN} — مسلسلٌ مستقلّ لا يمسّ ترقيم الفواتير. */
    draftNumber: varchar("draftNumber", { length: 40 }).notNull(),
    branchId: bigint("branchId", { mode: "number" })
      .notNull()
      .references(() => branches.id),
    /** إعلاميّ فقط — المسوّدة لا تنتمي لوردية (I14: لا تمنع الإغلاق). */
    createdByShiftId: bigint("createdByShiftId", { mode: "number" }),
    status: mysqlEnum("draftStatus", [
      "OPEN",
      "COMMITTED",
      "CANCELLED",
      "EXPIRED",
    ])
      .default("OPEN")
      .notNull(),
    /** قفل تفاؤليّ للتحرير المتوازي (I9). */
    version: int("version").default(0).notNull(),
    /** يولّده **الخادم** عند الإنشاء ويعيش مع الصفّ — طبقة idempotency الثالثة للتثبيت (ش٣):
     *  يصير sourceId `{uuid}-sale` فيصطدم بـuq_invoice_source حتى لو سقط القفلان. */
    commitRequestId: char("commitRequestId", { length: 36 }).notNull(),
    /** Draft intent only; no tender/provider proof and no financial effect until commit. */
    checkoutCharges: json("checkoutCharges").$type<Pick<CheckoutChargesInput, "serviceCharges" | "approvedChargeAllocations">>(),
    /** يُرفع عند أوّل قبضٍ (ش٤) **ولا يُخفَض أبداً** — العمود الفقريّ لحارس I3. */
    moneyLocked: boolean("moneyLocked").default(false).notNull(),
    customerId: bigint("customerId", { mode: "number" }).references(
      () => customers.id,
    ),
    contactName: varchar("contactName", { length: 255 }),
    contactPhone: varchar("contactPhone", { length: 32 }),
    priceTier: mysqlEnum("draftPriceTier", [
      "RETAIL",
      "WHOLESALE",
      "GOVERNMENT",
    ])
      .default("RETAIL")
      .notNull(),
    channel: varchar("channel", { length: 20 }),
    /** معرّف العميل على القناة (رقم واتساب/اسم حساب) — 0214. كان `channel` بلا معرّفٍ
     *  مقابل، فتُفقَد وسيلةُ الرجوع للزبون عند تثبيت المسوّدة رغم أنّ
     *  `workOrders.channelHandle` قائمٌ ينتظر قيمة. */
    channelHandle: varchar("channelHandle", { length: 120 }),
    /** المحادثة التي وُلد منها الطلب (0214) — يجعل الربط يقع **داخل معاملة التثبيت**
     *  فإمّا (أمر شغل + محادثة مربوطة) وإمّا لا شيء. */
    conversationId: bigint("conversationId", { mode: "number" }).references(
      () => conversations.id,
      { onDelete: "set null" },
    ),
    notes: text("notes"),
    dueDate: date("dueDate"),
    /** ذاكرة عرضٍ فقط — تُعاد حسابها خادمياً في كل كتابةٍ وعند التثبيت (لا يُقرأ منها قرار). */
    subtotal: decimal("subtotal", { precision: 15, scale: 2 })
      .default("0")
      .notNull(),
    discountTotal: decimal("discountTotal", { precision: 15, scale: 2 })
      .default("0")
      .notNull(),
    total: decimal("total", { precision: 15, scale: 2 }).default("0").notNull(),
    committedInvoiceId: bigint("committedInvoiceId", {
      mode: "number",
    }).references(() => invoices.id),
    committedPrintInvoiceId: bigint("committedPrintInvoiceId", {
      mode: "number",
    }).references(() => invoices.id),
    expiresAt: timestamp("expiresAt"),
    committedAt: timestamp("committedAt"),
    cancelledAt: timestamp("cancelledAt"),
    cancelReason: varchar("cancelReason", { length: 500 }),
    // إسناد بائع الصالة / موظف الاستقبال الذي جهز المسودة للعميل قبل تحويلها للكاشير
    salesRepId: int("salesRepId").references(() => users.id),
    createdBy: int("createdBy")
      .notNull()
      .references(() => users.id),
    updatedBy: int("updatedBy"),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  (table) => ({
    numberUq: unique("uq_draft_number").on(table.draftNumber),
    commitRequestUq: unique("uq_draft_commit_request").on(
      table.commitRequestId,
    ),
    committedInvoiceUq: unique("uq_draft_committed_invoice").on(
      table.committedInvoiceId,
    ),
    conversationIdx: index("idx_draft_conversation").on(table.conversationId),
    branchStatusIdx: index("idx_draft_branch_status_id").on(
      table.branchId,
      table.status,
      table.id,
    ),
    creatorIdx: index("idx_draft_creator").on(table.createdBy, table.status),
    phoneIdx: index("idx_draft_phone").on(table.contactPhone),
    customerIdx: index("idx_draft_customer").on(table.customerId),
  }),
);

/** بنود المسوّدة — لقطة تحريرٍ حرّة (GOODS/PRINT/CUSTOM). FKs المنتج RESTRICT عمداً + مدخل
 *  getProductUsage محصورٌ بـOPEN (V17) كي لا تمنع مسوّدةٌ ملغاة حذف منتجٍ للأبد.
 *  قاعدة صلبة (I22): لا استعلام قائمةٍ ينتقي designImages/printSpec ولا حمولة تدقيقٍ تحملهما. */
export const receptionDraftLines = mysqlTable(
  "receptionDraftLines",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    draftId: bigint("draftId", { mode: "number" })
      .notNull()
      .references(() => receptionDrafts.id, { onDelete: "cascade" }),
    lineKind: mysqlEnum("draftLineKind", [
      "GOODS",
      "PRINT",
      "CUSTOM",
    ]).notNull(),
    sortOrder: int("sortOrder").default(0).notNull(),
    variantId: bigint("variantId", { mode: "number" }).references(
      () => productVariants.id,
    ),
    productUnitId: bigint("productUnitId", { mode: "number" }).references(
      () => productUnits.id,
    ),
    quantity: decimal("quantity", { precision: 15, scale: 3 })
      .default("1")
      .notNull(),
    unitPrice: decimal("unitPrice", { precision: 15, scale: 2 })
      .default("0")
      .notNull(),
    discountAmount: decimal("discountAmount", { precision: 15, scale: 2 })
      .default("0")
      .notNull(),
    lineTotal: decimal("lineTotal", { precision: 15, scale: 2 })
      .default("0")
      .notNull(),
    title: varchar("title", { length: 255 }),
    customizationText: text("customizationText"),
    /** MEDIUMTEXT: صور base64 مضغوطة (نمط productImages) — JSON [{url,caption,sortOrder}]. */
    designImages: mediumtext("designImages"),
    /** مواصفة السطر المخصّص (JSON بنية CustomizationData عدا الصور) — للاستئناف الوفيّ. */
    printSpec: text("printSpec"),
    /** المواد الخام/المستهلكات المخصّصة لسطر الاستقبال قبل التثبيت (تُمرَّر ذرّياً لأمر الشغل/الطباعة). */
    materialsJson: json("materialsJson").$type<DraftMaterialInput[] | null>(),
    dueDate: date("dueDate"),
    assignedTo: int("assignedTo"),
    priceOverride: boolean("priceOverride").default(false).notNull(),
    priceApprovedBy: bigint("priceApprovedBy", { mode: "number" }),
    promotionId: bigint("promotionId", { mode: "number" }),
    promotionDiscount: decimal("promotionDiscount", { precision: 15, scale: 2 }),
    lineRequestId: varchar("lineRequestId", { length: 64 }),
  },
  (table) => ({
    draftIdx: index("idx_dline_draft").on(table.draftId, table.sortOrder),
  }),
);

export type ReceptionDraft = typeof receptionDrafts.$inferSelect;

export type ReceptionDraftLine = typeof receptionDraftLines.$inferSelect;

/**
 * ش٤ (٥/٨/٢٦) — سجلّ المال السابق للفاتورة (العرابين على المسوّدات) §٥.٣.
 * جدولٌ واحد بثلاثة أنواع صفوف: COLLECTION (قبضٌ محتجز) / APPLICATION (تخصيصٌ لهدفٍ عند
 * التثبيت) / REFUND (ردٌّ مربوطٌ بأمّه). يحلّ محلّ أيّ مسحٍ ظنّيٍّ للإيصالات:
 * - `receiptId UNIQUE` هو الإصلاح البنيويّ لعلّة V3 (لا `.limit(1)` ولا `NOT LIKE`).
 * - `amount` موجبٌ دائماً؛ الاتجاه من `kind`.
 * - `method` تشمل TELECOM منذ الإنشاء (مكسبٌ مجّانيّ — extras لازمٌ فقط لتوسيع
 *   receipts.paymentMethod القائم في ش٥)؛ قبضُ TELECOM نفسه يُرفض خدمياً حتى ش٥.
 */
export const orderPayments = mysqlTable(
  "orderPayments",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    draftId: bigint("draftId", { mode: "number" })
      .notNull()
      .references(() => receptionDrafts.id),
    branchId: bigint("branchId", { mode: "number" })
      .notNull()
      .references(() => branches.id),
    customerId: bigint("customerId", { mode: "number" }).references(
      () => customers.id,
    ),
    kind: mysqlEnum("orderPayKind", [
      "COLLECTION",
      "APPLICATION",
      "REFUND",
    ]).notNull(),
    amount: decimal("amount", { precision: 15, scale: 2 }).notNull(),
    method: mysqlEnum("orderPayMethod", [
      "CASH",
      "CARD",
      "TRANSFER",
      "WALLET",
      "TELECOM",
    ]),
    /** إيصال القبض/الردّ؛ NULL لصفوف APPLICATION. */
    receiptId: bigint("receiptId", { mode: "number" }).references(
      () => receipts.id,
    ),
    /** وردية القبض — تبقى عليها أبداً (قاعدة ٤ / I12). */
    shiftId: bigint("shiftId", { mode: "number" }).references(() => shifts.id),
    /** APPLICATION/REFUND ← COLLECTION الأمّ. FK ذاتيّ عبر AnyMySqlColumn (نمط drizzle). */
    parentPaymentId: bigint("parentPaymentId", { mode: "number" }).references(
      (): AnyMySqlColumn => orderPayments.id,
    ),
    appliedKind: mysqlEnum("orderPayAppliedKind", ["INVOICE", "WORKORDER"]),
    appliedId: bigint("appliedId", { mode: "number" }),
    /** على صفوف COLLECTION فقط. */
    status: mysqlEnum("orderPayStatus", ["HELD", "APPLIED", "REFUNDED"]),
    referenceNumber: varchar("referenceNumber", { length: 64 }),
    clientRequestId: varchar("clientRequestId", { length: 80 }),
    createdBy: int("createdBy")
      .notNull()
      .references(() => users.id),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  (table) => ({
    receiptUq: unique("uq_orderpay_receipt").on(table.receiptId),
    requestUq: unique("uq_orderpay_request").on(table.clientRequestId),
    draftIdx: index("idx_orderpay_draft").on(
      table.draftId,
      table.kind,
      table.status,
    ),
    appliedIdx: index("idx_orderpay_applied").on(
      table.appliedKind,
      table.appliedId,
    ),
    parentIdx: index("idx_orderpay_parent").on(table.parentPaymentId),
  }),
);

export type OrderPayment = typeof orderPayments.$inferSelect;

/** المواد المستهلكة من المخزون لأمر الشغل. */
export const workOrderMaterials = mysqlTable(
  "workOrderMaterials",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    workOrderId: bigint("workOrderId", { mode: "number" })
      .notNull()
      .references(() => workOrders.id, { onDelete: "cascade" }),
    variantId: bigint("variantId", { mode: "number" })
      .notNull()
      .references(() => productVariants.id),
    baseQuantity: quantityColumn("baseQuantity").notNull(),
    // Remaining historical batch value; zero is authoritative. NULL is unconsumed/legacy.
    lineCost: decimal("lineCost", { precision: 15, scale: 2 }),
    /** السطر الوحيد الذي يحمل على الأقل حصة الصنف الأساس المادي الحاكمة. */
    isBaseMaterial: boolean("isBaseMaterial").default(false).notNull(),
    /** UNIQUE(workOrderId, baseMaterialSlot) يسمح بمواد كثيرة ويفرض سطر أساس واحداً فقط. */
    baseMaterialSlot: tinyint("baseMaterialSlot").generatedAlwaysAs(
      sql`(CASE WHEN isBaseMaterial = 1 THEN 1 ELSE NULL END)`,
      { mode: "virtual" },
    ),
    unitCost: decimal("unitCost", { precision: 15, scale: 2 })
      .default("0")
      .notNull(),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  (table) => ({
    woIdx: index("idx_wom_wo").on(table.workOrderId),
    variantIdx: index("idx_wom_variant").on(table.variantId),
    oneBaseMaterialUq: unique("uq_wom_one_base_material").on(
      table.workOrderId,
      table.baseMaterialSlot,
    ),
  }),
);

export type WorkOrderMaterial = typeof workOrderMaterials.$inferSelect;

export type InsertWorkOrderMaterial = typeof workOrderMaterials.$inferInsert;

/* ============================ أصناف نقطة البيع المصغّرة + مرفقات أمر الشغل (v3) ============================ */


/** v3-add-screens: صور نموذج العمل المطلوب (مرفقات سحب-وإفلات على أمر الشغل). */
export const workOrderImages = mysqlTable(
  "workOrderImages",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    workOrderId: bigint("workOrderId", { mode: "number" })
      .notNull()
      .references(() => workOrders.id, { onDelete: "cascade" }),
    // import-integration: MEDIUMTEXT (~16MB) — TEXT (64KB) كان يكسر data URLs للصور بـ«قيمة أطول من المسموح».
    url: mediumtext("url").notNull(),
    caption: varchar("caption", { length: 255 }),
    sortOrder: int("sortOrder").default(0).notNull(),
    /**
     * نسخةُ ملفّ التصميم (0218، ش٢). «الحاليّ» = `MAX(revision)`، و«المُبطَل» ما دونه،
     * و«عدد التعديلات» = `MAX−1` — كلّها مشتقّة، فلا `supersededBy` ولا `approvedAt/By`
     * (الموافقة كلّها في `tasks`/`taskEvents` بطرفها وزمنها وسجلّها).
     * والصفوف القائمة تصير النسخة ١ بحكم الافتراضيّ.
     */
    revision: int("revision").default(1).notNull(),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  (table) => ({
    woIdx: index("idx_woimg_wo").on(table.workOrderId),
    woRevIdx: index("idx_woimg_wo_revision").on(
      table.workOrderId,
      table.revision,
    ),
  }),
);

export type WorkOrderImage = typeof workOrderImages.$inferSelect;

export type InsertWorkOrderImage = typeof workOrderImages.$inferInsert;

/* ============================ نِظام المَهام المُوَحَّد — ش١ (S2، هجرة 0107) ============================
 *
 * الأَساس فَقط (جَداول + صَلاحيات + بَذر) — الخِدمة/الراوتر/الشاشات في مَهام لاحِقة. راجِع
 * docs/whatsapp-hub-design-2026-07-23.md §٣. `tasks` تَذكرة مُوَحَّدة لكل طَلب/تَفاعُل بِغَضّ النَظر
 * عَن مَصدره (واتساب/إنستغرام/تيكتوك/مَتجر/هاتف/حُضوري/آخَر) — قابِلة لِلرَبط بِعَميل/مورّد/مُحادَثة/
 * أَمر شَغل/فاتورة/عَرض سِعر. waitingSince/waitingAccumMs يوقِفان عَدّاد SLA أَثناء اِنتِظار رَدّ
 * العَميل (لا يُحتَسَب على المُوَظَّف). `taskEvents` سِجلّ أَحداث تَسلسُليّ بِلا حَذف. `serviceTypes`
 * أَنواع خِدمة مَرجِعية (تَصنيف + أَولوية اِفتِراضية + SLA بِالساعات). `waKeywordRules` قَواعِد تَصنيف
 * تِلقائي بِكَلِمات مِفتاحية لِفَرز رَسائل واتساب الوارِدة (عامّة إِن branchId=NULL، أَو خاصّة بِفَرع).
 * `waHubSettings` singleton (نَمَط openingModeSettings) لِإِعدادات مَركَز واتساب الأَعمال.
 */


/** نَوع خِدمة مَرجِعي — تَصنيف + أَولوية اِفتِراضية + SLA بِالساعات (null = بِلا SLA مَضبوط). */
export const serviceTypes = mysqlTable(
  "serviceTypes",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    name: varchar("name", { length: 120 }).notNull(),
    defaultKind: mysqlEnum("defaultKind", [
      "SERVICE_REQUEST",
      "SUPPORT",
      "INQUIRY",
      "FOLLOW_UP",
      "INTERNAL",
    ])
      .default("SERVICE_REQUEST")
      .notNull(),
    defaultPriority: mysqlEnum("defaultPriority", [
      "LOW",
      "NORMAL",
      "HIGH",
      "URGENT",
    ])
      .default("NORMAL")
      .notNull(),
    slaHours: int("slaHours"),
    /**
     * هل يحجز هذا النوعُ **تنفيذَ أمر الشغل**؟ (0217، ش٢) — قرارُ سياسةٍ بشريّ لا تحمله
     * بيانات. الافتراضيّ `false` ⇒ صفر أثرٍ سلوكيّ، ومفتاحُ الإيقاف الفوريّ بلا نشرٍ محفوظ.
     * ⛔ ليس عَلَماً على أمر الشغل: الحجزُ يُقرأ بـ«هل ثمّة مهمّةٌ حاجزة مفتوحة؟» فلا عَلَمٌ
     * ثانٍ ينجرف عن الواقع، والموافقةُ تبطل بحكم البناء حين تُفتَح مهمّةٌ جديدة.
     */
    blocksExecution: boolean("blocksExecution").default(false).notNull(),
    isActive: boolean("isActive").default(true).notNull(),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  (t) => ({
    nameUq: unique("uq_service_type_name").on(t.name),
  }),
);

export type ServiceType = typeof serviceTypes.$inferSelect;

export type InsertServiceType = typeof serviceTypes.$inferInsert;

/**
 * سجلّ أحداث دورة حياة أمر الشغل (Slice 6، ٢٨/٨/٢٦، هجرة 0278).
 *
 * تعميمُ النموذج المرجعيّ `deliveryEvents` على أمر الشغل — المحور ١ من تدقيق ٢٨/٨/٢٦:
 * كان `workOrderRouter.timeline` يقرأ من `auditLogs` وحده، وهو سجلٌّ عامٌّ بأعمدة JSON
 * (`oldValue`/`newValue`) صعبةِ الاستعلام والفهرسة. `workOrderEvents` يُضاف كطبقةٍ ثانيةٍ
 * منظَّمة: `fromStatus`/`toStatus` أعمدةٌ مُنمَّطة قابلة للفلترة والفهرسة، و`eventKey`
 * فريدٌ يمنع الازدواج (idempotency على مستوى القاعدة).
 *
 * **Dual-write أثناء الفترة الانتقاليّة:** المسارات الحاليّة تبقى تكتب `logAuditTx` (لا كسر
 * لـtimeline القائم)، وتضيف `recordWorkOrderEvent` على التوازي. بمرور الوقت وبعد إثبات
 * موثوقيّة السجلّ الجديد، يمكن الاستغناء عن الكتابة المزدوجة.
 *
 * **الفرق عن deliveryEvents:** كيانٌ مختلف (workOrder بدل consignment)، والحالة واحدةٌ
 * (status) لا اثنتان (parcelStatus/moneyStatus).
 */
export const workOrderEvents = mysqlTable(
  "workOrderEvents",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    /**
     * مفتاحٌ فريدٌ لكلّ حدث — يمنع الازدواج على مستوى القاعدة. الاصطلاح:
     * `wo:<workOrderId>:<eventType>:<seq?>` — seq اختياريّ للأحداث التي قد تتكرّر
     * (assign/release/materials-update). للأحداث الأحاديّة (start/markReady/deliver/cancel)
     * لا حاجة لـseq.
     */
    eventKey: varchar("eventKey", { length: 160 }).notNull().unique(),
    workOrderId: bigint("workOrderId", { mode: "number" })
      .notNull()
      .references(() => workOrders.id, { onDelete: "cascade" }),
    /** نوع الحدث (مطابق لـ`shared/workOrderEventType.ts` — enumerated للاستقرار). */
    eventType: varchar("eventType", { length: 60 }).notNull(),
    /** انتقالُ الحالة الاختياريّ (null للأحداث بلا نقلةٍ كـassign/materials-update). */
    fromStatus: varchar("fromStatus", { length: 30 }),
    toStatus: varchar("toStatus", { length: 30 }),
    /** حمولة إضافيّة للحدث (مواد، أسباب، مبالغ، مستندات مرجعيّة). */
    payload: json("payload"),
    actorUserId: int("actorUserId").references(() => users.id),
    /** الفرع لأثرِ العزل التقريريّ — بدونه استعلامات الأعمار تحتاج JOIN مع workOrders. */
    branchId: bigint("branchId", { mode: "number" }),
    occurredAt: timestamp("occurredAt").defaultNow().notNull(),
  },
  (table) => ({
    workOrderTimeIdx: index("idx_wo_event_wo_time").on(
      table.workOrderId,
      table.occurredAt,
    ),
    eventTypeIdx: index("idx_wo_event_type").on(table.eventType),
  }),
);

export type WorkOrderEvent = typeof workOrderEvents.$inferSelect;

/**
 * طلبات التحكم الإداري/التشغيلي بأوامر الشغل (0298).
 *
 * الصف المعلّق صفرُ أثر: لا يغيّر الأمر ولا المخزون ولا النقد. الاعتماد وحده، داخل معاملة
 * واحدة وبعد مطابقة baseVersion وpayloadHash، يطبّق التغيير. لا حذف؛ القرار append-only
 * عبر حالة نهائية وحقول المراجع.
 */
export const workOrderControlRequests = mysqlTable(
  "workOrderControlRequests",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    requestKey: varchar("requestKey", { length: 120 }).notNull().unique(),
    workOrderId: bigint("workOrderId", { mode: "number" })
      .notNull()
      .references(() => workOrders.id),
    branchId: bigint("branchId", { mode: "number" })
      .notNull()
      .references(() => branches.id),
    requestType: mysqlEnum("requestType", [
      "COMMERCIAL_EDIT",
      "MATERIAL_ADJUST",
      "CANCEL",
      "REVERSE_DELIVERY",
      "REOPEN_STATUS",
    ]).notNull(),
    status: mysqlEnum("status", ["PENDING", "APPROVED", "REJECTED", "STALE"])
      .default("PENDING")
      .notNull(),
    baseVersion: int("baseVersion").notNull(),
    payload: json("payload").notNull(),
    payloadHash: char("payloadHash", { length: 64 }).notNull(),
    reason: varchar("reason", { length: 500 }).notNull(),
    requestedBy: int("requestedBy").notNull().references(() => users.id),
    reviewedBy: int("reviewedBy").references(() => users.id),
    reviewedAt: timestamp("reviewedAt"),
    reviewNote: varchar("reviewNote", { length: 500 }),
    appliedAt: timestamp("appliedAt"),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  (table) => ({
    workOrderStatusIdx: index("idx_wo_control_work_status").on(table.workOrderId, table.status),
    branchStatusIdx: index("idx_wo_control_branch_status").on(table.branchId, table.status),
    requesterIdx: index("idx_wo_control_requester").on(table.requestedBy),
    reviewerIdx: index("idx_wo_control_reviewer").on(table.reviewedBy),
    decisionShape: check(
      "chk_wo_control_decision_shape",
      sql`(
        (${table.status} = 'PENDING' AND ${table.reviewedBy} IS NULL AND ${table.reviewedAt} IS NULL AND ${table.appliedAt} IS NULL)
        OR (${table.status} = 'APPROVED' AND ${table.reviewedBy} IS NOT NULL AND ${table.reviewedAt} IS NOT NULL AND ${table.appliedAt} IS NOT NULL)
        OR (${table.status} IN ('REJECTED','STALE') AND ${table.reviewedBy} IS NOT NULL AND ${table.reviewedAt} IS NOT NULL AND ${table.appliedAt} IS NULL)
      )`,
    ),
    // `chk_wo_control_maker_checker` أُسقط بالهجرة 0336؛ اعتماد المالك الذاتي
    // محروس في الخدمة، وبقية الفاعلين يبقون تحت فصل المهام.
  }),
);

export type WorkOrderControlRequest = typeof workOrderControlRequests.$inferSelect;

/**
 * نسخة تصميم مستقلة عن وجود الصور: حتى التصميم النصي أو حذف كل الصور يبقى نسخة قابلة
 * للبصم والاعتماد. صور workOrderImages تحمل رقم revision نفسه، بينما هذا الصف هو رأس النسخة.
 */
export const workOrderDesignRevisions = mysqlTable(
  "workOrderDesignRevisions",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    workOrderId: bigint("workOrderId", { mode: "number" }).notNull().references(() => workOrders.id),
    branchId: bigint("branchId", { mode: "number" }).notNull().references(() => branches.id),
    revision: int("revision").notNull(),
    customizationSnapshot: text("customizationSnapshot"),
    contentHash: char("contentHash", { length: 64 }).notNull(),
    reason: varchar("reason", { length: 500 }).notNull(),
    createdBy: int("createdBy").notNull().references(() => users.id),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  (table) => ({
    workRevisionUq: unique("uq_wo_design_revision").on(table.workOrderId, table.revision),
    branchTimeIdx: index("idx_wo_design_revision_branch_time").on(table.branchId, table.createdAt),
    creatorIdx: index("idx_wo_design_revision_creator").on(table.createdBy),
  }),
);

export type WorkOrderDesignRevision = typeof workOrderDesignRevisions.$inferSelect;

// ═══════════════════════════════════════════════════════════════════════════
// تسعير الطباعة الرقمية (Digital) — البند⑥ الطبقة٢ (٢٢/٧). المطبعة ديجيتال لا أوفست: الوحدة =
// الوجه المطبوع (الورق مشمول في سعره)، والعريض (فلكس) بالمتر المربّع. الأرقام كلّها إعداداتٌ
// يملؤها المدير. راجع shared/printPricing.ts + server/services/printPricing.
// ═══════════════════════════════════════════════════════════════════════════

/** إعدادات تسعير الطباعة (صفّ singleton id=1، نمط taxSettings): وضع التسعير (هامش على الكلفة /
 *  سعر بيع مباشر) + نسبة الهامش الافتراضية + رسم التجهيز. يملؤها المدير من شاشة الإعدادات. */
export const printPricingSettings = mysqlTable("printPricingSettings", {
  id: int("id").autoincrement().primaryKey(),
  pricingMode: mysqlEnum("pricingMode", ["MARGIN", "DIRECT"])
    .default("MARGIN")
    .notNull(),
  defaultMarginPercent: decimal("defaultMarginPercent", {
    precision: 6,
    scale: 3,
  })
    .default("0")
    .notNull(),
  setupFee: decimal("setupFee", { precision: 15, scale: 2 })
    .default("0")
    .notNull(),
  updatedBy: int("updatedBy").references(() => users.id),
  updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
});

export type PrintPricingSettings = typeof printPricingSettings.$inferSelect;

/** سعر الوجه المطبوع لكل (مقاس ISO × نمط ملوّن/أبيض-أسود) — يشمل الورق. قيد فريد على الزوج
 *  (سعرٌ واحدٌ لكل تركيبة، upsert). المقاس غير المُسعَّر لا يظهر في الحاسبة. */
export const printFacePrices = mysqlTable(
  "printFacePrices",
  {
    id: int("id").autoincrement().primaryKey(),
    paperSize: mysqlEnum("paperSize", [
      "A0",
      "A1",
      "A2",
      "A3",
      "A4",
      "A5",
      "A6",
      "A7",
      "A8",
      "A9",
      "A10",
      "B0",
      "B1",
      "B2",
      "B3",
      "B4",
      "B5",
      "B6",
      "B7",
      "B8",
      "B9",
      "B10",
    ]).notNull(),
    colorMode: mysqlEnum("colorMode", ["COLOR", "BW"]).notNull(),
    pricePerFace: decimal("pricePerFace", {
      precision: 15,
      scale: 2,
    }).notNull(),
    updatedBy: int("updatedBy").references(() => users.id),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  (t) => ({
    faceUq: unique("uq_print_face_price").on(t.paperSize, t.colorMode),
  }),
);

export type PrintFacePrice = typeof printFacePrices.$inferSelect;

/** ورق مميّز اختياريّ (كوشيه/لاصق/شفاف…) — زيادةٌ لكل وجه أو ورقة فوق سعر الوجه القياسيّ. */
export const printPaperUpcharges = mysqlTable("printPaperUpcharges", {
  id: int("id").autoincrement().primaryKey(),
  name: varchar("name", { length: 120 }).notNull(),
  unit: mysqlEnum("unit", ["PER_FACE", "PER_SHEET"])
    .default("PER_SHEET")
    .notNull(),
  upcharge: decimal("upcharge", { precision: 15, scale: 2 }).notNull(),
  materialVariantId: bigint("materialVariantId", { mode: "number" }),
  consumptionBasis: varchar("consumptionBasis", { length: 32 }).$type<PrintMaterialConsumptionBasis | null>(),
  consumptionFactor: decimal("consumptionFactor", { precision: 15, scale: 4 }),
  isActive: boolean("isActive").default(true).notNull(),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
});

export type PrintPaperUpcharge = typeof printPaperUpcharges.$inferSelect;

/** وسائط الطباعة العريضة (فلكس/استيكر/فينيل…) — سعرٌ لكل متر مربّع. */
export const printWideMedia = mysqlTable("printWideMedia", {
  id: int("id").autoincrement().primaryKey(),
  name: varchar("name", { length: 120 }).notNull(),
  pricePerSqm: decimal("pricePerSqm", { precision: 15, scale: 2 }).notNull(),
  materialVariantId: bigint("materialVariantId", { mode: "number" }),
  consumptionBasis: varchar("consumptionBasis", { length: 32 }).$type<PrintMaterialConsumptionBasis | null>(),
  consumptionFactor: decimal("consumptionFactor", { precision: 15, scale: 4 }),
  isActive: boolean("isActive").default(true).notNull(),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
});

export type PrintWideMedia = typeof printWideMedia.$inferSelect;

/** خيارات التشطيب (تغليف/تجليد/قصّ/طيّ…) — سعرٌ لكل نسخة أو لكل شغلة. */
export const printFinishingOptions = mysqlTable("printFinishingOptions", {
  id: int("id").autoincrement().primaryKey(),
  name: varchar("name", { length: 120 }).notNull(),
  unit: mysqlEnum("unit", ["PER_COPY", "PER_JOB"])
    .default("PER_COPY")
    .notNull(),
  price: decimal("price", { precision: 15, scale: 2 }).notNull(),
  materialVariantId: bigint("materialVariantId", { mode: "number" }),
  consumptionBasis: varchar("consumptionBasis", { length: 32 }).$type<PrintMaterialConsumptionBasis | null>(),
  consumptionFactor: decimal("consumptionFactor", { precision: 15, scale: 4 }),
  isActive: boolean("isActive").default(true).notNull(),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
});

export type PrintFinishingOption = typeof printFinishingOptions.$inferSelect;
