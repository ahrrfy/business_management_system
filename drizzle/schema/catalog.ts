import {
  int,
  bigint,
  tinyint,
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
} from "drizzle-orm/mysql-core";
import { sql } from "drizzle-orm";
import { barcodeIdentityColumn, barcodeIdentitySql } from "../barcodeIdentitySql";
import { branches, customers, suppliers, users } from "./coreAndIdentity";

/* ============================ المنتجات والمتغيرات والوحدات والأسعار ============================ */

export const categories = mysqlTable(
  "categories",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    name: varchar("name", { length: 255 }).notNull().unique(),
    description: text("description"),
    isActive: boolean("isActive").default(true),
    // لوحة hPanel للمتجر (١٢/٧، هجرة 0071): ترتيب عرض القسم في المتجر + إظهار/إخفاؤه من واجهة الزبون.
    sortOrder: int("sortOrder").default(0).notNull(),
    showInStore: boolean("showInStore").default(true).notNull(),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    // أقسام فرعية (٢٩/٧، هجرة 0122): مرجع ذاتي بلا قيد FK (نمط accounts.parentId — تفادي علّة
    // اسم قيد FK الذاتي التلقائي >٦٤ محرفاً على MySQL 8.4، راجع ذاكرة db-push-broken-mysql84).
    // عمق مقيَّد بمستويين فقط (فئة رئيسية ← فئة فرعية) — يُفرض خدمياً في categoryService، لا هنا.
    parentId: bigint("parentId", { mode: "number" }),
  },
  (table) => ({
    parentIdx: index("idx_category_parent").on(table.parentId),
  }),
);

export type Category = typeof categories.$inferSelect;

export type InsertCategory = typeof categories.$inferInsert;

/** المنتج الأب (قالب). متغيراته تحمل التكلفة والمخزون والأسعار. */
export const products = mysqlTable(
  "products",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    name: varchar("name", { length: 255 }).notNull(),
    // v3-add-screens: اسم مركّب (نوع · ماركة · موديل) — يُجمَع في `name` كي تبقى الجداول/التقارير القديمة تعمل.
    productType: varchar("productType", { length: 80 }),
    brand: varchar("brand", { length: 80 }),
    modelName: varchar("modelName", { length: 80 }),
    description: text("description"),
    // product-content-governance (0250): محتوى دائم منفصل لكل قناة. تبقى الحقول القديمة للتوافق.
    internalName: varchar("internalName", { length: 255 }),
    storeTitle: varchar("storeTitle", { length: 255 }),
    seoTitle: varchar("seoTitle", { length: 255 }),
    shortTitle: varchar("shortTitle", { length: 160 }),
    posLabel: varchar("posLabel", { length: 120 }),
    invoiceLabel: varchar("invoiceLabel", { length: 255 }),
    marketingCopy: text("marketingCopy"),
    categoryId: bigint("categoryId", { mode: "number" }).references(
      () => categories.id,
    ),
    // النَّسَب: لدعم دمج المنتجات بحفظ التاريخ (أب/ابن) — مرحلة لاحقة.
    parentProductId: bigint("parentProductId", { mode: "number" }),
    isCustomizable: boolean("isCustomizable").default(false),
    // مُنتج خدمي: لا يَتتبَّع مَخزوناً (تَصميم، طِباعة بَسيطة، رُسوم). البَيع لا يُحرّك
    // branchStock ولا يَكتب inventoryMovements (يُتجاوَز في inventoryService.applyMovement).
    // التَحويل بين الفُروع مَمنوع. الإيراد يَدخل كَالعَادة، التَكلفة من productVariants.cost.
    isService: boolean("isService").default(false).notNull(),
    // «يُباع بالطلب» (هجرة 0318، ٣١/٨/٢٦) — بيعٌ قبل التوريد لصنفٍ **مخزنيّ** يُغذَّى لاحقاً.
    // الحالة الحاكمة (بلاغ المالك): عملُ طباعةٍ نبيعه للزبون ثمّ نُوفّره — إمّا **شراءً جاهزاً
    // من مطبعة أخرى** (فاتورة شراء ترفع الرصيد وتسجّل المورّد وذمّته والتكلفة بـWAVG)، أو
    // **إنتاجاً داخلياً** بوصفة الصنف. الطريقان قائمان ويعملان؛ الناقص وحده كان السماح بالبيع
    // **قبل** التغذية — فيظهر «نافذ» ويُرفض، والفاتورة لا تُنشأ.
    //
    // فالرصيد السالب هنا **ليس عطباً بل عدّاد التزام**: عدد الأعمال المُباعة ولم تُورَّد بعد،
    // ويعود صفراً حتماً بأوّل شراءٍ أو إنتاجٍ يُغطّيها. ولذلك يُعفى هذا الصنف من حارس النفاد
    // إعفاءً **دائماً** — لا بنافذة «وضع الافتتاح» ولا بشرط `openedAt IS NULL` (كلاهما ينكسر
    // بعد أوّل استلامٍ يَسِم الصنف مُفتتَحاً، فتعود الشاشة تقول «نافذ» في الدورة الثانية).
    //
    // ⛔ ثلاثة استثناءات بنيويّة (CHECK أدناه): الخدمة (بلا رصيد أصلاً ⇒ لا معنى للسالب) ·
    // البكج (رصيده رصيد مكوّناته) · الأمانة (سالبُها يُلفّق التزاماً لمودِعٍ لم يُودِع — §٥-ج).
    allowBackorder: boolean("allowBackorder").default(false).notNull(),
    // توجيه الخدمة لنقطة خدمة العملاء (الاستقبال): خدمة طباعة (productType=PRINT_SERVICE) مفعَّلة هنا
    // تَظهر أيضاً في كاشير الاستقبال وتُباع عبر مسار createPrintSale المدقَّق (خصم المواد + COGS).
    showInReception: boolean("showInReception").default(false).notNull(),
    // 0262 (٢٤/٨): تعيينٌ صريحٌ للظهور في شبكة «خدمات الطباعة» — مرآةً لـshowInReception.
    // قبله كان listPrintServices يُصفّي بـ`productType='PRINT_SERVICE'` STRICT ⇒ كلّ خدمةٍ
    // مُنشأةٍ بلا هذا النوع (قبل توفّر التبديل، أو مُستوردة، أو عبر مسارٍ آخر) تختفي من
    // الشبكة رغم كونها `isService=true`. الآن الظهور قرارٌ مستقلّ يديره المدير للمنتج.
    showInPrintPos: boolean("showInPrintPos").default(false).notNull(),
    // توجيه الخدمة لعروض الأسعار: تظهر في بحث عروض الأسعار ويمكن إدراجها في العرض.
    showInQuotations: boolean("showInQuotations").default(false).notNull(),
    // توجيه الخدمة لفواتير المبيعات المتقدّمة: تظهر في بحث الفاتورة المتقدّمة وتُخصم من رصيد الناتج أو تُستهلك وصفتها.
    showInAdvancedSales: boolean("showInAdvancedSales").default(false).notNull(),
    // bundles (٧/٧/٢٦): منتج مركّب (باندل/بكج) — بلا رصيد مخزنيّ خاص به؛ سعره مستقلّ يضعه المدير،
    // وتكلفته تُحسب لحظة البيع من مجموع تكاليف مكوّناته (WAVG الحيّ)، والمخزون يُخصَم من كل مكوّن.
    // النَسْت مَمنوع (مكوّن البكج لا يكون بكجاً) — يُفرض خادمياً في bundleService.
    isBundle: boolean("isBundle").default(false).notNull(),
    // بضاعة الأمانة (٢٠/٧، هجرة 0091): وسم المنتج + مودِعه. الحصة تسكن productVariants.costPrice
    // (قرار المالك) ⇒ الربح=الهامش وحجب canSeeCost مجاناً. الالتزام للمودِع ينشأ لحظة البيع فقط.
    // تلازم إلزاميّ: isConsignment=true ⇔ consignorId != NULL (suppliers.supplierKind='CONSIGNOR').
    isConsignment: boolean("isConsignment").default(false).notNull(),
    consignorId: bigint("consignorId", { mode: "number" }).references(
      () => suppliers.id,
    ),
    // CATALOG-SURGICAL-20261107 (هجرة 0428): تصنيف الاستخدام للصنف المخزني المملوك.
    // NULL = صنف تاريخي غير مصنّف يتبع قواعده القائمة بلا تعديل رجعي.
    stockUsage: mysqlEnum("stockUsage", [
      "SALE_ONLY",
      "MATERIAL_ONLY",
      "SALE_AND_MATERIAL",
      "OPERATING_SUPPLY",
    ]),
    // يسمح ببدء/إكمال أمر شغل مرتبط بهذه الخدمة دون استهلاك مواد خام (خدمة تصميم/عمل يدوي خالص).
    allowZeroMaterialsWorkOrder: boolean("allowZeroMaterialsWorkOrder")
      .default(false)
      .notNull(),
    isActive: boolean("isActive").default(true),
    // لوحة hPanel للمتجر (١٢/٧، هجرة 0072): تمييز المنتج (يتصدّر) + إظهاره/إخفاؤه من واجهة المتجر.
    isFeatured: boolean("isFeatured").default(false).notNull(),
    showInStore: boolean("showInStore").default(true).notNull(),
    // توصيات السلة الهجينة: العلاقات اليدوية تبقى مستقلة، وهذا المفتاح يسمح بملء الفراغ من نفس التصنيف.
    allowAutoCartRecommendations: boolean("allowAutoCartRecommendations")
      .default(true)
      .notNull(),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
    // D2 (٣٠/٦): عمود مولَّد STORED بتطبيع عربي. يُنشَأ عبر هَجرة 0035 (GENERATED ALWAYS AS).
    // في CI: db:push يَكتب الجداول من schema.ts (هنا يَراه varchar عادي ⇒ يَكتبه عادياً)،
    // ثمَ db:migrate:extra يُسقطه ويُعيد كتابته كَـGENERATED. في الإنتاج: db:migrate:safe
    // يُطبّق 0035 مُباشرةً. drizzle لا يَلمسه (read-only من JS) — مُعرَّف هنا للأنواع فقط.
    searchNorm: varchar("searchNorm", { length: 512 }),
  },
  (table) => ({
    nameIdx: index("idx_product_name").on(table.name),
    internalNameIdx: index("idx_product_internal_name").on(table.internalName),
    storeTitleIdx: index("idx_product_store_title").on(table.storeTitle),
    categoryIdx: index("idx_product_category").on(table.categoryId),
    parentIdx: index("idx_product_parent").on(table.parentProductId),
    // bundles: كشف سريع للمنتجات المركّبة (لوحة إدارة البكج، فلترة POS).
    bundleIdx: index("idx_product_is_bundle").on(table.isBundle),
    // بضاعة الأمانة: كشف أصناف مودِع بعينه (سند الإيداع، التقارير، حارس التعطيل).
    consignorIdx: index("idx_product_consignor").on(table.consignorId),
    // شاشة «المطلوب توريده» تصفّي بها قبل ضمّ الرصيد السالب.
    backorderIdx: index("idx_product_allow_backorder").on(table.allowBackorder),
    stockUsageIdx: index("idx_product_stock_usage").on(table.stockUsage),
    activeIdIdx: index("idx_product_active_id").on(table.isActive, table.id),
    // الاستثناءات بنيويّةً لا بالنيّة: الوسم بلا معنى على خدمة/بكج (لا رصيد ذاتيّ لهما)،
    // وخطِرٌ على الأمانة (بيعُ ما لم يُودَع يُنشئ التزاماً كاذباً للمودِع).
    backorderStockedOnlyCheck: check(
      "chk_product_backorder_stocked_only",
      sql`(${table.allowBackorder} = 0 OR (${table.isService} = 0 AND ${table.isBundle} = 0 AND ${table.isConsignment} = 0))`,
    ),
    stockUsageOwnedStockedOnlyCheck: check(
      "chk_product_stock_usage_owned_stocked_only",
      sql`(${table.stockUsage} IS NULL OR (${table.isService} = 0 AND ${table.isBundle} = 0 AND ${table.isConsignment} = 0))`,
    ),
  }),
);

export type Product = typeof products.$inferSelect;

export type InsertProduct = typeof products.$inferInsert;

export type ProductChannelContent = {
  internalName?: string | null;
  storeTitle?: string | null;
  seoTitle?: string | null;
  shortTitle?: string | null;
  posLabel?: string | null;
  invoiceLabel?: string | null;
  marketingCopy?: string | null;
  description?: string | null;
};

export type ProductContentValidationSnapshot = {
  ok: boolean;
  blockers: string[];
  warnings: string[];
};

/** مسودة AI غير منشورة؛ مصدرها حقائق مجمّدة وبصمة تمنع اعتماد اقتراح قديم. */
export const productContentDrafts = mysqlTable(
  "productContentDrafts",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    productId: bigint("productId", { mode: "number" }).references(
      () => products.id,
      { onDelete: "set null" },
    ),
    sourceFacts: json("sourceFacts").$type<Record<string, unknown>>().notNull(),
    sourceFactsHash: varchar("sourceFactsHash", { length: 64 }).notNull(),
    content: json("content").$type<ProductChannelContent>().notNull(),
    validation: json("validation")
      .$type<ProductContentValidationSnapshot>()
      .notNull(),
    status: mysqlEnum("status", [
      "DRAFT",
      "APPROVED",
      "REJECTED",
      "APPLIED",
      "SUPERSEDED",
    ])
      .default("DRAFT")
      .notNull(),
    promptVersion: varchar("promptVersion", { length: 40 }).notNull(),
    model: varchar("model", { length: 120 }).notNull(),
    createdBy: int("createdBy").references(() => users.id),
    reviewedBy: int("reviewedBy").references(() => users.id),
    reviewedAt: timestamp("reviewedAt"),
    appliedAt: timestamp("appliedAt"),
    decisionNote: text("decisionNote"),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  (table) => ({
    productStatusIdx: index("idx_pcd_product_status").on(
      table.productId,
      table.status,
      table.createdAt,
    ),
    factsHashIdx: index("idx_pcd_facts_hash").on(table.sourceFactsHash),
    createdByIdx: index("idx_pcd_created_by").on(
      table.createdBy,
      table.createdAt,
    ),
  }),
);

export type ProductContentDraft = typeof productContentDrafts.$inferSelect;

export type InsertProductContentDraft =
  typeof productContentDrafts.$inferInsert;

/** سجل append-only لقرارات اعتماد محتوى المنتج، بالإضافة إلى auditLogs العام. */
export const productContentApprovalEvents = mysqlTable(
  "productContentApprovalEvents",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    draftId: bigint("draftId", { mode: "number" }).references(
      () => productContentDrafts.id,
      { onDelete: "set null" },
    ),
    productId: bigint("productId", { mode: "number" }).references(
      () => products.id,
      { onDelete: "set null" },
    ),
    action: mysqlEnum("action", [
      "SUBMITTED",
      "APPROVED",
      "REJECTED",
      "APPLIED",
      "SUPERSEDED",
    ]).notNull(),
    actorUserId: int("actorUserId").references(() => users.id),
    branchId: bigint("branchId", { mode: "number" }).references(
      () => branches.id,
      { onDelete: "set null" },
    ),
    sourceFactsHash: varchar("sourceFactsHash", { length: 64 }),
    beforeContent: json("beforeContent").$type<ProductChannelContent | null>(),
    afterContent: json("afterContent").$type<ProductChannelContent | null>(),
    note: text("note"),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  (table) => ({
    draftIdx: index("idx_pcae_draft").on(table.draftId, table.createdAt),
    productIdx: index("idx_pcae_product").on(table.productId, table.createdAt),
    actorIdx: index("idx_pcae_actor").on(table.actorUserId, table.createdAt),
    branchIdx: index("idx_pcae_branch").on(table.branchId, table.createdAt),
  }),
);

export type ProductContentApprovalEvent =
  typeof productContentApprovalEvents.$inferSelect;

export type InsertProductContentApprovalEvent =
  typeof productContentApprovalEvents.$inferInsert;

export type ProductCustomizationOption = {
  value: string;
  label: string;
  priceDelta?: string;
};

export type ProductCustomizationDependency = {
  fieldKey: string;
  operator: "equals" | "notEquals";
  value: string | string[];
};

/** قالب تخصيص واحد اختياري لكل منتج — يحدد نوع النموذج وعنوانه وحالته. */
export const productCustomizationTemplates = mysqlTable(
  "productCustomizationTemplates",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    productId: bigint("productId", { mode: "number" }).notNull(),
    kind: mysqlEnum("kind", ["PRINT", "GIFT", "GENERAL"])
      .default("GENERAL")
      .notNull(),
    title: varchar("title", { length: 160 }).notNull(),
    description: text("description"),
    isActive: boolean("isActive").default(true).notNull(),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  (table) => ({
    productIdx: index("idx_custom_template_product").on(table.productId),
    productUnique: unique("uq_custom_template_product").on(table.productId),
    productFk: foreignKey({
      columns: [table.productId],
      foreignColumns: [products.id],
      name: "fk_custom_template_product",
    }).onDelete("cascade"),
  }),
);

export type ProductCustomizationTemplate =
  typeof productCustomizationTemplates.$inferSelect;

export type InsertProductCustomizationTemplate =
  typeof productCustomizationTemplates.$inferInsert;

/** حقول قالب التخصيص — الخيارات والتبعيات تُخزّن كـJSON صغير مُتحقق منه خادمياً. */
export const productCustomizationFields = mysqlTable(
  "productCustomizationFields",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    templateId: bigint("templateId", { mode: "number" }).notNull(),
    fieldKey: varchar("fieldKey", { length: 80 }).notNull(),
    label: varchar("label", { length: 160 }).notNull(),
    fieldType: mysqlEnum("fieldType", [
      "TEXT",
      "TEXTAREA",
      "SELECT",
      "FILE",
      "NUMBER",
      "SWATCH",
    ]).notNull(),
    isRequired: boolean("isRequired").default(false).notNull(),
    sortOrder: int("sortOrder").default(0).notNull(),
    maxLength: int("maxLength"),
    optionsJson: json("optionsJson").$type<ProductCustomizationOption[]>(),
    dependencyJson: json(
      "dependencyJson",
    ).$type<ProductCustomizationDependency | null>(),
    priceDelta: decimal("priceDelta", { precision: 15, scale: 2 })
      .default("0")
      .notNull(),
    isActive: boolean("isActive").default(true).notNull(),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  (table) => ({
    templateIdx: index("idx_custom_field_template_sort").on(
      table.templateId,
      table.sortOrder,
    ),
    keyUnique: unique("uq_custom_field_template_key").on(
      table.templateId,
      table.fieldKey,
    ),
    templateFk: foreignKey({
      columns: [table.templateId],
      foreignColumns: [productCustomizationTemplates.id],
      name: "fk_custom_field_template",
    }).onDelete("cascade"),
  }),
);

export type ProductCustomizationField =
  typeof productCustomizationFields.$inferSelect;

export type InsertProductCustomizationField =
  typeof productCustomizationFields.$inferInsert;

/** متغيّر المنتج (لون/قياس). المخزون يُحسب على مستواه بالوحدة الأساس. */
export const productVariants = mysqlTable(
  "productVariants",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    productId: bigint("productId", { mode: "number" })
      .notNull()
      .references(() => products.id, { onDelete: "cascade" }),
    sku: varchar("sku", { length: 60 }).notNull(),
    variantName: varchar("variantName", { length: 255 }),
    // نوع المتغيّر (وثيقة «الجرد بالباركود» ٢٢/٨، م٣): VARIANT = تنويعة لون/قياس من نفس المنتج؛
    // ALTERNATIVE = منتجٌ حقيقيٌّ مستقل (ماركة/منشأ مختلف) يُباع تحت الاسم الجامع نفسه لكن له
    // مخزونه وتكلفته وباركوده وسعره كاملاً. الافتراض VARIANT (توافق: كل القائم تنويعات).
    // اسمُ البديل يُحمَل في variantName (إلزاميّ للبدائل)، ولا بديلَ بلا باركود (يُفرَض في الكتابة).
    variantKind: mysqlEnum("variantKind", ["VARIANT", "ALTERNATIVE"])
      .default("VARIANT")
      .notNull(),
    color: varchar("color", { length: 60 }),
    // بنك الألوان (colorHex): لون العرض الحقيقي «#RRGGBB» — اختيار صريح من المستخدم؛ إن null
    // يُستنتَج تلقائياً من اسم اللون عبر @shared/colorBank. هجرة 0080. (9 خانات تتّسع لـ#RRGGBBAA مستقبلاً.)
    colorHex: varchar("colorHex", { length: 9 }),
    size: varchar("size", { length: 60 }),
    // 0018: DB-level CHECK (costPrice >= 0) أُضيف في migration 0018.
    costPrice: decimal("costPrice", { precision: 15, scale: 2 })
      .default("0")
      .notNull(),
    // الكمية بالطريق بحسب فرع المصدر؛ NULL تعني أن التهيئة المحروسة لم تكتمل.
    transitBaseBySourceBranch: json("transitBaseBySourceBranch")
      .$type<Record<string, string> | null>()
      .default(sql`(JSON_OBJECT())`),
    minStock: int("minStock").default(0),
    reorderPoint: int("reorderPoint").default(0),
    // هدف مخزون موسم المدارس (بالوحدة الأساس، عبر كل الفروع) — تجهيز ذروة أيلول. هجرة 0098.
    // seasonTarget > 0 يَسِم المتغيّر كصنفٍ موسميّ (مدرسيّ)؛ 0 = غير موسميّ (نمط reorderPoint > 0).
    seasonTarget: int("seasonTarget").default(0),
    isActive: boolean("isActive").default(true),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  (table) => ({
    productIdx: index("idx_variant_product").on(table.productId),
    skuIdx: index("idx_variant_sku").on(table.sku),
  }),
);

export type ProductVariant = typeof productVariants.$inferSelect;

export type InsertProductVariant = typeof productVariants.$inferInsert;

/** قفل صفّ كتابة موحّد لملكية الباركود المطبع (الأساسي والبديل) عبر كتّاب الكتالوج (هجرة 0428). */
export const catalogBarcodeWriteLock = mysqlTable(
  "catalogBarcodeWriteLock",
  {
    id: tinyint("id").primaryKey(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  (table) => ({
    singleton: check(
      "chk_catalog_barcode_write_lock_singleton",
      sql`${table.id} = 1`,
    ),
  }),
);

/** وحدات القياس للمتغيّر (قطعة/درزن/كرتون) بمعامل تحويل وباركود مستقل. */
export const productUnits = mysqlTable(
  "productUnits",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    variantId: bigint("variantId", { mode: "number" })
      .notNull()
      .references(() => productVariants.id, { onDelete: "cascade" }),
    unitName: varchar("unitName", { length: 40 }).notNull(),
    // عدد الوحدات الأساس في هذه الوحدة (الأساس = 1، درزن = 12، كرتون = 144).
    conversionFactor: decimal("conversionFactor", { precision: 15, scale: 4 })
      .default("1")
      .notNull(),
    barcode: varchar("barcode", { length: 64 }).unique(),
    barcodeNormalized: barcodeIdentityColumn("barcodeNormalized").generatedAlwaysAs(sql.raw(barcodeIdentitySql("`barcode`")), { mode: "stored" }),
    isBaseUnit: boolean("isBaseUnit").default(false).notNull(),
    // قناة البيع مستقلة عن وحدة المخزون: قد يكون الأساس «ورقة» بينما المتجر يبيع «بند/كارتون».
    isStoreSaleUnit: boolean("isStoreSaleUnit").default(false).notNull(),
    isActive: boolean("isActive").default(true),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  (table) => ({
    variantIdx: index("idx_unit_variant").on(table.variantId),
    barcodeIdx: index("idx_unit_barcode").on(table.barcode),
    barcodeNormalizedIdx: index("idx_unit_barcode_normalized").on(table.barcodeNormalized),
    varActBaseConvIdx: index("idx_unit_var_act_base_conv").on(
      table.variantId,
      table.isActive,
      table.isBaseUnit,
      table.conversionFactor,
      table.id,
    ),
  }),
);

export type ProductUnit = typeof productUnits.$inferSelect;

export type InsertProductUnit = typeof productUnits.$inferInsert;

/** باركودات بديلة (aliases) لوحدة المنتج — نفس السلعة/التكلفة/السعر/المخزون بعدّة باركودات.
 *  استخدام: نفس القلم بأشكال خارجية مختلفة، دفعات استيراد بترميز مختلف، الخ.
 *  التفرّد بين الأساسيّ والبديل يُنفَّذ تطبيقياً في `checkBarcodesTaken` (يفحص الجدولَين). */
export const productUnitBarcodes = mysqlTable(
  "productUnitBarcodes",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    productUnitId: bigint("productUnitId", { mode: "number" })
      .notNull()
      .references(() => productUnits.id, { onDelete: "cascade" }),
    barcode: varchar("barcode", { length: 64 }).notNull(),
    barcodeNormalized: barcodeIdentityColumn("barcodeNormalized").generatedAlwaysAs(sql.raw(barcodeIdentitySql("`barcode`")), { mode: "stored" }),
    note: varchar("note", { length: 255 }),
    // `users.id` هو INT — يجب أن يطابق الـFK عمود الأب حرفياً وإلا فشل db:push بـERR 3780.
    createdBy: int("createdBy").references(() => users.id, {
      onDelete: "set null",
    }),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  (table) => ({
    barcodeUq: unique("uq_unit_barcode_alias").on(table.barcode),
    barcodeNormalizedIdx: index("idx_alias_barcode_normalized").on(table.barcodeNormalized, table.productUnitId),
    unitIdx: index("idx_alias_unit").on(table.productUnitId),
  }),
);

export type ProductUnitBarcode = typeof productUnitBarcodes.$inferSelect;

export type InsertProductUnitBarcode = typeof productUnitBarcodes.$inferInsert;

/** سعر صريح لكل (وحدة × فئة تسعير). */
export const productPrices = mysqlTable(
  "productPrices",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    productUnitId: bigint("productUnitId", { mode: "number" })
      .notNull()
      .references(() => productUnits.id, { onDelete: "cascade" }),
    priceTier: mysqlEnum("priceTier", [
      "RETAIL",
      "WHOLESALE",
      "GOVERNMENT",
    ]).notNull(),
    price: decimal("price", { precision: 15, scale: 2 }).notNull(),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  (table) => ({
    unitTierUq: unique("uq_price_unit_tier").on(
      table.productUnitId,
      table.priceTier,
    ),
  }),
);

export type ProductPrice = typeof productPrices.$inferSelect;

export type InsertProductPrice = typeof productPrices.$inferInsert;

/* ============================ مكوّنات البكج (باندل) ============================ */

/**
 * bundles (٧/٧/٢٦): كل صفٍّ = مكوّن واحد من مكوّنات بكجٍ ما.
 * البكج = متغيّر منتجٍ يحمل `products.isBundle=true`. المكوّنات متغيّرات منتجات **بسيطة** (`isBundle=false`) —
 * التداخل ممنوع خادمياً في bundleService (وحارس تطبيقي: نفحص كل مكوّن مضاف).
 *
 * الدلالة:
 *  - `bundleVariantId`: المتغيّر الأب (البكج نفسه؛ الذي يحمله `products.isBundle`).
 *  - `componentVariantId`: المتغيّر المكوّن (منتج بسيط بمخزون فعلي).
 *  - `componentBaseQuantity`: كم وحدة أساس من المكوّن تدخل في كل **وحدة أساس** من البكج.
 *    مثال: بكج «طقم مدرسي» = 3 أقلام + 1 دفتر ⇒ صفّان بـ3 و1. عند بيع 5 أطقم = خصم 15 قلماً + 5 دفاتر.
 *  - `componentUnitId`: وحدة العرض للمستخدم (اختيارية، لا تؤثّر على الحساب — الحساب دائماً بالأساس).
 *
 * قيد التفرّد: مكوّن واحد لكل (bundle, component) — إن أراد المدير كميّة أكبر يزيد `componentBaseQuantity`.
 * قيد الحذف: cascade على البكج، restrict على المكوّن (كي لا يُحذَف مكوّن مستعمَل في بكجٍ حيّ).
 */
export const bundleComponents = mysqlTable(
  "bundleComponents",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    bundleVariantId: bigint("bundleVariantId", { mode: "number" })
      .notNull()
      .references(() => productVariants.id, { onDelete: "cascade" }),
    componentVariantId: bigint("componentVariantId", { mode: "number" })
      .notNull()
      .references(() => productVariants.id, { onDelete: "restrict" }),
    // كم وحدة أساس من المكوّن لكل وحدة أساس من البكج. صحيح موجب (>0) — يفرضه CHECK في 0057.
    componentBaseQuantity: int("componentBaseQuantity").notNull(),
    // وحدة العرض (كي يفهم المستخدم "3 أقلام" بدل "3 وحدات"). اختيارية، عرضٌ فقط.
    componentUnitId: bigint("componentUnitId", { mode: "number" }).references(
      () => productUnits.id,
      { onDelete: "set null" },
    ),
    sortOrder: int("sortOrder").default(0).notNull(),
    notes: text("notes"),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  (table) => ({
    bundleIdx: index("idx_bundle_component_bundle").on(table.bundleVariantId),
    componentIdx: index("idx_bundle_component_child").on(
      table.componentVariantId,
    ),
    // مكوّن واحد لكل (بكج، مكوّن) — الكمّية تُدار بـcomponentBaseQuantity لا بتكرار الأسطر.
    bundleComponentUq: unique("uq_bundle_component").on(
      table.bundleVariantId,
      table.componentVariantId,
    ),
  }),
);

export type BundleComponent = typeof bundleComponents.$inferSelect;

export type InsertBundleComponent = typeof bundleComponents.$inferInsert;

/**
 * productRelatedProducts: علاقات ترويجية بين المنتجات وليست وصفة مخزون.
 * المصدر = المنتج الموجود في السلة، والهدف = منتج مكمل يظهر تحت «أكمل تجهيزك».
 * لا تغيّر هذه العلاقات السعر أو المخزون؛ هي إشارات merchandising يراجعها المدير.
 */
export const productRelatedProducts = mysqlTable(
  "productRelatedProducts",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    sourceProductId: bigint("sourceProductId", { mode: "number" })
      .notNull()
      .references(() => products.id, { onDelete: "cascade" }),
    relatedProductId: bigint("relatedProductId", { mode: "number" })
      .notNull()
      .references(() => products.id, { onDelete: "cascade" }),
    relationType: mysqlEnum("relationType", [
      "COMPLETE_KIT",
      "COMPATIBLE",
      "SAME_THEME",
      "UPSELL",
    ])
      .default("COMPLETE_KIT")
      .notNull(),
    sortOrder: int("sortOrder").default(0).notNull(),
    isActive: boolean("isActive").default(true).notNull(),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  (table) => ({
    sourceIdx: index("idx_prod_related_source").on(
      table.sourceProductId,
      table.isActive,
      table.sortOrder,
    ),
    relatedIdx: index("idx_prod_related_target").on(table.relatedProductId),
    pairUq: unique("uq_prod_related_pair").on(
      table.sourceProductId,
      table.relatedProductId,
    ),
    selfCheck: check(
      "chk_prod_related_not_self",
      sql`${table.sourceProductId} <> ${table.relatedProductId}`,
    ),
  }),
);

export type ProductRelatedProduct = typeof productRelatedProducts.$inferSelect;

export type InsertProductRelatedProduct =
  typeof productRelatedProducts.$inferInsert;

/* ============================ موجات تحديث الأسعار (Price Waves) ============================ */

/**
 * priceUpdateWaves (٧/٧/٢٦): «موجة تحديث أسعار» = تعديل جماعيّ لأسعار البيع بمعاينة ذرّية.
 *
 * السياق العراقي: أسعار السوق (دولار، تكلفة استيراد، وسم مورد) تتذبذب أسبوعياً. المدير يريد
 * تحديث أسعار مجموعة منتجات دفعةً واحدة بنسبة/مبلغ محدَّد، ويرى **معاينة** قبل الالتزام،
 * ويحتفظ بسجلٍّ دائم لمن غيّر ولماذا (P&L الفعلي، فحص هامش، تدقيق).
 *
 * الآلية:
 *   1. `previewPriceWave(filters, changeType, changeValue)` — يُرجع صفوف productUnits×tier
 *      المتأثّرة مع (oldPrice, newPrice) — بلا كتابة.
 *   2. `applyPriceWave(inputAfterPreview, actor)` — يفتح معاملة واحدة:
 *        - يكتب رأس الموجة (priceUpdateWaves) بـtotalRows.
 *        - لكل صفٍّ متأثّر: UPDATE productPrices + INSERT priceChangeLog (مربوطاً بـwaveId).
 *   3. لا rollback جزئي: كل الأسطر تنجح أو لا تنجح (withTx).
 *
 * أنواع التغيير (`changeType`):
 *   INCREASE_PERCENT — رفع بنسبة (مثل +5% على كل شيء).
 *   DECREASE_PERCENT — تخفيض بنسبة.
 *   INCREASE_AMOUNT  — إضافة مبلغ ثابت لكل وحدة (مثل +500 د.ع).
 *   DECREASE_AMOUNT  — طرح مبلغ ثابت.
 *   SET_MARGIN       — تعيين هامش ربح على التكلفة (newPrice = تكلفة **الوحدة** × (1 + margin%))،
 *                      وتكلفة الوحدة = تكلفة الأساس × conversionFactor (وللبكج: من وصفته).
 *   REVERT           — (هجرة 0226) موجةُ **تراجع**: تستعيد `priceChangeLog.oldPrice` صفّاً صفّاً
 *                      لموجةٍ سابقة. `changeValue = 0` (لا نسبة لها)، ولذلك وُسِّع قيدا CHECK.
 *
 * `filtersJson` (v2، ٢٠/٨/٢٦): مستند النطاق الكامل —
 *   { v:2, scope: FILTERED|SELECTED|ALL, categoryId, productSearch, priceTier, productIds,
 *     roundToDenom, excludedCount, skippedCount }
 * ولموجة التراجع: { v:2, revertsWaveId, conflicts, forced }.
 * ⚠️ الحقل `onlyBelowMargin` المذكور سابقاً هنا **لم يُنفَّذ قطّ** — أُزيل من التوثيق كي لا يُبنى عليه.
 */
export const priceUpdateWaves = mysqlTable(
  "priceUpdateWaves",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    name: varchar("name", { length: 255 }).notNull(),
    description: text("description"),
    changeType: mysqlEnum("priceChangeType", [
      "INCREASE_PERCENT",
      "DECREASE_PERCENT",
      "INCREASE_AMOUNT",
      "DECREASE_AMOUNT",
      "SET_MARGIN",
      "REVERT",
    ]).notNull(),
    // قيمة التغيير: نسبة (0..1000) أو مبلغ ثابت أو نسبة الهامش. الدلالة تعتمد على changeType.
    // REVERT وحده يحمل صفراً (الاستعادة تأخذ قيمها من السجلّ لا من قاعدةٍ حسابية).
    changeValue: decimal("changeValue", { precision: 15, scale: 2 }).notNull(),
    // مستند النطاق كـJSON — للتدقيق (من غيّر ولمن ولمتى وبأيّ تقريب واستثناءات).
    filtersJson: text("filtersJson"),
    totalRows: int("totalRows").default(0).notNull(),
    appliedBy: int("appliedBy")
      .notNull()
      .references(() => users.id),
    appliedAt: timestamp("appliedAt").defaultNow().notNull(),
    // هجرة 0226: الموجة التي تتراجع عنها هذه الموجة. فهرسٌ **فريد** ⇒ لا يُتراجَع عن موجةٍ مرّتين،
    // ويجعل «مُتراجَعٌ عنها» قابلاً للاستعلام بضمّةٍ واحدة بدل مسحٍ للسجلّ.
    // ⚠️ بلا FK عمداً: drizzle-kit يُسقط UNIQUE حين يجتمع مع FK على العمود نفسه (فخٌّ موثَّق)،
    // والتكامل مضمونٌ تطبيقياً — `revertPriceWave` تقرأ الموجة الأصلية قبل الكتابة، ولا مسار حذفٍ
    // لـ`priceUpdateWaves` في النظام أصلاً.
    revertsWaveId: bigint("revertsWaveId", { mode: "number" }),
  },
  (table) => ({
    appliedAtIdx: index("idx_wave_applied_at").on(table.appliedAt),
    appliedByIdx: index("idx_wave_applied_by").on(table.appliedBy),
    revertsIdx: unique("uq_wave_reverts").on(table.revertsWaveId),
  }),
);

export type PriceUpdateWave = typeof priceUpdateWaves.$inferSelect;

export type InsertPriceUpdateWave = typeof priceUpdateWaves.$inferInsert;

/**
 * priceChangeLog: صفٌّ لكل تغيير سعر على (productUnit × tier) — سجلّ دائم للتدقيق.
 * `waveId` nullable: التغييرات اليدوية (شاشة تعديل المنتج فرادى) تُسجَّل بـwaveId=NULL لاحقاً؛
 * تغييرات الموجة الجماعية تُربَط بـwaveId. الأثر مُجمَّد — لا يُحذَف السجلّ عند إلغاء الموجة.
 */
export const priceChangeLog = mysqlTable(
  "priceChangeLog",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    productUnitId: bigint("productUnitId", { mode: "number" })
      .notNull()
      .references(() => productUnits.id, { onDelete: "cascade" }),
    priceTier: mysqlEnum("priceChangeTier", [
      "RETAIL",
      "WHOLESALE",
      "GOVERNMENT",
    ]).notNull(),
    // oldPrice=NULL يشير إلى إنشاء أوّل سعر (لم يكن هناك سعر قبل).
    oldPrice: decimal("oldPrice", { precision: 15, scale: 2 }),
    newPrice: decimal("newPrice", { precision: 15, scale: 2 }).notNull(),
    // مبرّر التغيير (اختياري لكن ينصح به) — يعرَض في التقارير.
    reason: varchar("reason", { length: 255 }),
    waveId: bigint("waveId", { mode: "number" }).references(
      () => priceUpdateWaves.id,
      { onDelete: "set null" },
    ),
    actorUserId: int("actorUserId")
      .notNull()
      .references(() => users.id),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  (table) => ({
    unitTierIdx: index("idx_price_log_unit_tier").on(
      table.productUnitId,
      table.priceTier,
    ),
    waveIdx: index("idx_price_log_wave").on(table.waveId),
    createdAtIdx: index("idx_price_log_created").on(table.createdAt),
  }),
);

export type PriceChangeLog = typeof priceChangeLog.$inferSelect;

export type InsertPriceChangeLog = typeof priceChangeLog.$inferInsert;

/** v3-add-screens: صور المنتج، أوّلها الرئيسية افتراضياً. */
export const productImages = mysqlTable(
  "productImages",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    productId: bigint("productId", { mode: "number" })
      .notNull()
      .references(() => products.id, { onDelete: "cascade" }),
    // product-variants: صورة لكل لون. NULL = صورة على مستوى المنتج (السلوك القديم)؛ قيمة = صورة هذا المتغيّر.
    variantId: bigint("variantId", { mode: "number" }).references(
      () => productVariants.id,
      { onDelete: "cascade" },
    ),
    // import-integration: MEDIUMTEXT (~16MB) — TEXT (64KB) كان يكسر data URLs للصور بـ«قيمة أطول من المسموح».
    url: mediumtext("url").notNull(),
    isPrimary: boolean("isPrimary").default(false).notNull(),
    sortOrder: int("sortOrder").default(0).notNull(),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    // image-studio (0095): تخزين هجين معنون-بالمحتوى. NULL = صفّ إرثيّ يُخدَم من `url` (توافق خلفيّ).
    // القراءة المزدوجة (objectKey ? store : url) والحرّاس (reviewStatus أمام البايتات) في شرائح لاحقة.
    // راجع docs/product-image-studio-design-2026-07-21.md §١.
    objectKey: varchar("objectKey", { length: 255 }), // مفتاح مخزن الكائنات للصورة المعالَجة
    originalKey: varchar("originalKey", { length: 255 }), // مفتاح الأصل غير الممسوس (عكوسيّة قرار ٢)
    contentHash: varchar("contentHash", { length: 64 }), // sha256 بايتات المعالَجة — بصمة v=/ETag/أوفلاين
    thumbDataUrl: mediumtext("thumbDataUrl"), // مصغّرة ~64px تبقى في DB (شبكة أمان العرض)
    mime: varchar("mime", { length: 32 }),
    width: int("width"),
    height: int("height"),
    bytes: int("bytes"),
    reviewStatus: mysqlEnum("reviewStatus", [
      "APPROVED",
      "PENDING_REVIEW",
      "REJECTED",
    ])
      .default("APPROVED")
      .notNull(),
    origin: mysqlEnum("origin", [
      "ORIGINAL",
      "STUDIO_FREE",
      "STUDIO_PRO",
      "STUDIO_AI",
      "MANUAL",
    ])
      .default("ORIGINAL")
      .notNull(),
    /** هوية مهمة الاستوديو التي نشرت النسخة الحالية؛ تمنع استرجاع مهمة أقدم فوق نشر أحدث متماثل البصمة. */
    publishedStudioJobId: bigint("publishedStudioJobId", { mode: "number" }),
    migratedAt: timestamp("migratedAt"),
  },
  (table) => ({
    prodIdx: index("idx_pimg_product").on(table.productId),
    variantIdx: index("idx_pimg_variant").on(table.variantId),
    // نفس سبب فهرسة مفاتيح المهام: إثبات غياب المرجع قبل الحذف.
    objectKeyIdx: index("idx_pimg_object_key").on(table.objectKey),
    originalKeyIdx: index("idx_pimg_original_key").on(table.originalKey),
    prodRevPrimSortIdx: index("idx_prod_img_prod_rev_prim_sort").on(
      table.productId,
      table.reviewStatus,
      table.isPrimary,
      table.sortOrder,
      table.id,
    ),
  }),
);

export type ProductImage = typeof productImages.$inferSelect;

export type InsertProductImage = typeof productImages.$inferInsert;

/** حملات تشغيل الاستوديو: تجمع مهام النواقص دون إسناد أو نشر تلقائي. */
export const productStudioCampaigns = mysqlTable(
  "productStudioCampaigns",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    name: varchar("name", { length: 180 }).notNull(),
    branchId: bigint("branchId", { mode: "number" })
      .notNull()
      .references(() => branches.id),
    // PAUSED = «تجميد ذكيّ» بقرار المالك ٢٨/٨: تختفي الحملة من مسار المصوّر (فلترُ ACTIVE
    // القائم يكفي)، وتبقى المهام المُسنَدة سلفاً قابلةً للإتمام والاعتماد — لا نطمس عمل
    // بدأه موظف تبعاً لقرارٍ إداريّ مؤقّت. الاستئناف بضغطةِ زرّ (PAUSED→ACTIVE).
    status: mysqlEnum("status", ["DRAFT", "ACTIVE", "PAUSED", "COMPLETED", "CANCELLED"])
      .default("DRAFT")
      .notNull(),
    startsAt: timestamp("startsAt"),
    dueAt: timestamp("dueAt"),
    /** نطاق الحملة: كل المنتجات · فئةٌ · **عدّة فئات** · مجموعةٌ مختارة صراحةً. */
    scopeKind: mysqlEnum("scopeKind", ["ALL", "CATEGORY", "CATEGORIES", "PRODUCTS"])
      .default("ALL")
      .notNull(),
    /** الفئة حين يكون النطاق CATEGORY (فئةٌ واحدة، إرثيّ) — تشمل شجرتَها الفرعيّة. */
    scopeCategoryId: bigint("scopeCategoryId", { mode: "number" }),
    /** التوجيه الإداريّ: كم صورةً مطلوبة لكل منتج في هذه الحملة. */
    requiredImages: int("requiredImages").default(1).notNull(),
    /**
     * سياسةُ الصور — تحدّد ما يدخل الطابور من المنتجات ضمن النطاق:
     *   • ONLY_MISSING (افتراضيّ) — منتجاتٌ لم تبلغ `requiredImages` صور معتمَدة.
     *   • ANY_REGARDLESS — كل المنتجات ضمن النطاق، حتى المكتملة (لإضافة صور جديدة).
     *
     * الحاجة (المالك ٢٦/٨): «حملة تصوير تشمل حتى التي تحمل صور» — دون هذا الوضع
     * تُصفّى المنتجات المُصوَّرة تلقائياً، فلا مسارَ لإضافة صورةٍ ثالثة لمنتجٍ بصورتين.
     */
    imagesPolicy: mysqlEnum("imagesPolicy", ["ONLY_MISSING", "ANY_REGARDLESS"])
      .default("ONLY_MISSING")
      .notNull(),
    createdBy: int("createdBy")
      .notNull()
      .references(() => users.id),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  (table) => ({
    branchStatusIdx: index("idx_pscampaign_branch_status").on(
      table.branchId,
      table.status,
    ),
    branchDueIdx: index("idx_pscampaign_branch_due").on(
      table.branchId,
      table.dueAt,
    ),
  }),
);

/** منتجات الحملة حين يكون نطاقها PRODUCTS — اختيارٌ صريح لا اشتقاق. */
export const productStudioCampaignProducts = mysqlTable(
  "productStudioCampaignProducts",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    // المفاتيح مُعلَنة هنا أيضاً لا في الهجرة وحدها: `db:push` (مسار قواعد التطوير
    // والاختبار) يبني من هذا الملف، فإغفالها يُنتج قواعدَ بلا قيودٍ ولا cascade —
    // شكلٌ مختلف عن الإنتاج، وصفوفُ عضويةٍ يتيمة تمرّ في الاختبار وتسقط في الواقع.
    campaignId: bigint("campaignId", { mode: "number" }).notNull(),
    productId: bigint("productId", { mode: "number" }).notNull(),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  (table) => ({
    uq: unique("uq_pscp_campaign_product").on(
      table.campaignId,
      table.productId,
    ),
    // بأسماء صريحة قصيرة: التسمية التلقائية هنا تتجاوز ٦٤ محرفاً فتُفشل `db:push`
    // على MySQL 8.4 (راجع docs/local-test-db.md). والأسماء تطابق هجرة 0225 حرفاً بحرف.
    campaignFk: foreignKey({
      columns: [table.campaignId],
      foreignColumns: [productStudioCampaigns.id],
      name: "fk_pscp_campaign",
    }).onDelete("cascade"),
    productFk: foreignKey({
      columns: [table.productId],
      foreignColumns: [products.id],
      name: "fk_pscp_product",
    }).onDelete("cascade"),
  }),
);

/**
 * فئاتُ الحملة حين يكون نطاقها CATEGORIES — اختيارٌ متعدّد صريح. كلّ فئةٍ فيها تشمل
 * شجرتَها الفرعيّة (نفس منطق CATEGORY المُفرَد). هجرة 0269.
 */
export const productStudioCampaignCategories = mysqlTable(
  "productStudioCampaignCategories",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    campaignId: bigint("campaignId", { mode: "number" }).notNull(),
    categoryId: bigint("categoryId", { mode: "number" }).notNull(),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  (table) => ({
    uq: unique("uq_pscc_campaign_category").on(table.campaignId, table.categoryId),
    categoryIdx: index("idx_pscc_category").on(table.categoryId),
    campaignFk: foreignKey({
      columns: [table.campaignId],
      foreignColumns: [productStudioCampaigns.id],
      name: "fk_pscc_campaign",
    }).onDelete("cascade"),
    categoryFk: foreignKey({
      columns: [table.categoryId],
      foreignColumns: [categories.id],
      name: "fk_pscc_category",
    }).onDelete("cascade"),
  }),
);

/**
 * مصوّرو الحملة. الحملة تُسنَد إلى **عدّة** موظفين، ومنها يسحب كلٌّ منهم المنتج الذي
 * يمسح باركوده — بدل إسنادٍ فرديّ مسبَق لكل مهمة على حدة.
 */
export const productStudioCampaignAssignees = mysqlTable(
  "productStudioCampaignAssignees",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    campaignId: bigint("campaignId", { mode: "number" }).notNull(),
    userId: int("userId").notNull(),
    createdBy: int("createdBy").notNull(),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  (table) => ({
    uq: unique("uq_psca_campaign_user").on(table.campaignId, table.userId),
    campaignFk: foreignKey({
      columns: [table.campaignId],
      foreignColumns: [productStudioCampaigns.id],
      name: "fk_psca_campaign",
    }).onDelete("cascade"),
    userFk: foreignKey({
      columns: [table.userId],
      foreignColumns: [users.id],
      name: "fk_psca_user",
    }),
  }),
);

export type ProductStudioCampaign = typeof productStudioCampaigns.$inferSelect;

export type InsertProductStudioCampaign =
  typeof productStudioCampaigns.$inferInsert;

/**
 * image-studio (0096): طابور/سجلّ عمليات الاستوديو. **يحتجز المرشّح المعالَج (`processedUrl`) حتى
 * الاعتماد** (§٥ #١: لا يُجسَّد كصفّ productImages قابل للخدمة قبل المراجعة، سدّاً لتجاوز البوّابة
 * بتخمين id). أساس مسار المراجعة/الأسينك (ش٢/Pro/CUT)؛ المسار المتزامن (FLATTEN inline) يُعتمَد بشرياً
 * في الحال ويُحفَظ صورةً عاديّة. راجع docs/product-image-studio-design-2026-07-21.md §٥.
 */
export const productImageJobs = mysqlTable(
  "productImageJobs",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    productId: bigint("productId", { mode: "number" }).references(
      () => products.id,
      { onDelete: "cascade" },
    ),
    variantId: bigint("variantId", { mode: "number" }).references(
      () => productVariants.id,
      { onDelete: "cascade" },
    ),
    campaignId: bigint("campaignId", { mode: "number" }).references(
      () => productStudioCampaigns.id,
      { onDelete: "set null" },
    ),
    sourceContentHash: varchar("sourceContentHash", { length: 64 }),
    /** لقطة الفرع عند الإسناد؛ المدير محصور بفرعه، والمالك/الأدمن فقط يعبران. */
    branchId: bigint("branchId", { mode: "number" }).references(
      () => branches.id,
    ),
    /** بصمة الاسم والوصف وقت بدء المهمة لمنع طمس تعديلٍ أحدث عند الاعتماد. */
    sourceProductHash: varchar("sourceProductHash", { length: 64 }),
    /** صورة المصدر القائمة، إن بدأت المهمة من صورة محفوظة. لا يُعرَض رابطها للعامل مباشرةً. */
    sourceImageId: bigint("sourceImageId", { mode: "number" }).references(
      () => productImages.id,
      { onDelete: "set null" },
    ),
    /** الأصل والمرشّح في المخزن الخاص؛ لا data URL كامل الدقة في MySQL. */
    originalObjectKey: varchar("originalObjectKey", { length: 255 }),
    processedObjectKey: varchar("processedObjectKey", { length: 255 }),
    originalMime: varchar("originalMime", { length: 32 }),
    processedMime: varchar("processedMime", { length: 32 }),
    processedContentHash: varchar("processedContentHash", { length: 64 }),
    processedBytes: int("processedBytes"),
    processedWidth: int("processedWidth"),
    processedHeight: int("processedHeight"),
    // المرشّح المحتجَز — لا يُخدَم عبر /api/img حتى الاعتماد (§٥ #١).
    processedUrl: mediumtext("processedUrl"),
    mode: mysqlEnum("mode", ["FLATTEN", "CUT", "PRO", "AI"]).notNull(),
    status: mysqlEnum("status", [
      "ASSIGNED",
      "IN_PROGRESS",
      "PENDING_REVIEW",
      "APPROVED",
      "REJECTED",
      "FAILED",
      "REVERTED",
      /** أُلغيت بقرار مدير موثَّق: حالة نهائية تُفرغ activeSlot فيعود المنتج قابلاً لمهمة جديدة. */
      "CANCELLED",
    ])
      .default("PENDING_REVIEW")
      .notNull(),
    /** أولوية تشغيلية للمهمة؛ لا تغيّر صلاحياتها أو ترتيب المراجعة الأمني. */
    priority: mysqlEnum("priority", ["LOW", "NORMAL", "HIGH", "URGENT"])
      .default("NORMAL")
      .notNull(),
    /** موعد الإنجاز التشغيلي، ويظل NULL للمهام بلا SLA محدد. */
    dueAt: timestamp("dueAt"),
    /** قفل تفاؤلي لكل تعديل من الهاتف أو سطح المكتب. */
    revision: int("revision").default(1).notNull(),
    templateVersion: int("templateVersion"),
    createdBy: int("createdBy").references(() => users.id), // users.id = int (لا bigint)
    assignedTo: int("assignedTo").references(() => users.id),
    assignedBy: int("assignedBy").references(() => users.id),
    /** لحظةُ تسليم المهمة لمنفّذ. زمنُ الدورة يُقاس منها لا من الإنشاء: مهامُ الحملة
        تُولَد بالآلاف في لحظةٍ واحدة، فقياسُها من الإنشاء يُبلّغ عمرَ الطابور لا زمنَ العمل. */
    assignedAt: timestamp("assignedAt"),
    /** لا يكتب المصوّر في المهمة إلا بعد أن يؤكد الخادم مسح باركود المنتج المطابق. */
    barcodeVerifiedBy: int("barcodeVerifiedBy").references(() => users.id),
    barcodeVerifiedAt: timestamp("barcodeVerifiedAt"),
    /** هوية من أعدّ محتوى الكتالوج للمهمة؛ حذف الحساب لا يمحو دليل الصلاحية وقت الكتابة. */
    contentPreparedBy: int("contentPreparedBy").references(() => users.id, { onDelete: "set null" }),
    /** صلاحية ثابتة تُكتب بعد تحقق الخادم من دور المدير، ولا يعاد استنتاجها من دورٍ قابل للتغيير. */
    contentPreparedByManager: boolean("contentPreparedByManager").notNull().default(false),
    reviewedBy: int("reviewedBy").references(() => users.id),
    /** فتحة فريدة للمهمة النشطة: 1 أثناء العمل، NULL بعد الإغلاق؛ تمنع مهمتين لمنتج واحد. */
    activeSlot: tinyint("activeSlot"),
    /** lease مشترك في DB يمنع رفع مرشحين متوازيين عبر عدة workers. */
    uploadLeaseToken: varchar("uploadLeaseToken", { length: 64 }),
    uploadLeaseExpiresAt: timestamp("uploadLeaseExpiresAt"),
    /** إثبات خادمي قصير العمر بأن مزوداً مدفوعاً/ذكياً نُفّذ لهذه المهمة. */
    processingProofTokenHash: varchar("processingProofTokenHash", {
      length: 64,
    }),
    processingProofMode: mysqlEnum("processingProofMode", ["PRO", "AI"]),
    processingProofCandidateHash: varchar("processingProofCandidateHash", {
      length: 64,
    }),
    processingProofExpiresAt: timestamp("processingProofExpiresAt"),
    /** حجز ذري مستقل يمنع استهلاك مزودين متوازيين للمهمة نفسها قبل إصدار الإثبات. */
    processingLeaseTokenHash: varchar("processingLeaseTokenHash", {
      length: 64,
    }),
    processingLeaseExpiresAt: timestamp("processingLeaseExpiresAt"),
    proposedName: varchar("proposedName", { length: 255 }),
    proposedDescription: text("proposedDescription"),
    proposedMarketingCopy: text("proposedMarketingCopy"),
    rejectionReason: varchar("rejectionReason", { length: 500 }),
    /** أثر الإلغاء على الصفّ نفسه — لا يُحمَّل على rejectionReason فمعناهما مختلف:
        «أعِدها للتعديل» ≠ «هذه المهمة لن تُنفَّذ». */
    cancellationReason: varchar("cancellationReason", { length: 500 }),
    cancelledBy: int("cancelledBy").references(() => users.id),
    cancelledAt: timestamp("cancelledAt"),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
    submittedAt: timestamp("submittedAt"),
    /** آخر منفّذ أرسل المرشح؛ يثبَّت خادمياً ويمنع اعتماده حتى لو تغيّر الإسناد لاحقاً. */
    submittedBy: int("submittedBy").references(() => users.id),
    reviewedAt: timestamp("reviewedAt"),
  },
  (table) => ({
    prodIdx: index("idx_pijob_product").on(table.productId),
    campaignStatusIdx: index("idx_pijob_campaign_status").on(
      table.campaignId,
      table.status,
    ),
    statusIdx: index("idx_pijob_status").on(table.status),
    assigneeStatusIdx: index("idx_pijob_assignee_status").on(
      table.assignedTo,
      table.status,
    ),
    branchStatusIdx: index("idx_pijob_branch_status").on(
      table.branchId,
      table.status,
    ),
    branchPriorityDueIdx: index("idx_pijob_branch_priority_due").on(
      table.branchId,
      table.priority,
      table.dueAt,
    ),
    submitterStatusIdx: index("idx_pijob_submitter_status").on(
      table.submittedBy,
      table.status,
    ),
    // مفتاحُ التفرّد: (productId, variantScope, activeSlot) حيث `variantScope` عمودٌ
    // مولَّدٌ VIRTUAL بـ IFNULL(variantId, 0). يُبنى ويُطبَّق بهجرة 0268 (لا يعبّر
    // عنه drizzle-kit مباشرةً)، ويُثبَّت في CI عبر `ci-apply-extra-migrations.mjs`.
    // مصوّرٌ يمسح بديل A ⇒ مهمّة (X, id(A))، وزميلُه يمسح بديل B ⇒ (X, id(B))
    // — لا تصادم. مسحُ الأمّ مباشرةً (variantId=NULL) ⇒ (X, 0). راجع
    // `drizzle/migrations/0268_studio_variant_scoped_jobs.sql`.
    // كنس المخزن يسأل «هل ما زال لهذا المفتاح مرجع؟» لكل مرشّح تحت قفل؛ بلا فهرسٍ
    // كان كلّ سؤالٍ مسحاً كاملاً للجدول.
    originalKeyIdx: index("idx_pijob_original_key").on(table.originalObjectKey),
    processedKeyIdx: index("idx_pijob_processed_key").on(
      table.processedObjectKey,
    ),
  }),
);

export type ProductImageJob = typeof productImageJobs.$inferSelect;

export type InsertProductImageJob = typeof productImageJobs.$inferInsert;

/** سجل ثابت المفتاح لكنس كائنات الرفع التي لم تُربط بصف DB بعد فشل/انقطاع. */
/**
 * سقف الإرسال اليوميّ لكل منفّذ في استوديو المنتجات.
 *
 * حارس الاستهلاك القائم يغطّي المزوّدين المدفوعين وحدهم؛ ومسار الإرسال المجّاني
 * (FLATTEN/CUT) كان بلا أيّ سقف: كل إرسال يكتب حتى كائنَين معنونَين بمحتواهما — لا
 * يُستبدَلان أبداً ولا يُستردّان (الكنس معطَّل افتراضياً) — فسقفه الوحيد كان محدّد
 * المعدّل العامّ للـIP.
 *
 * العدّ بالبايتات لا بعدد النداءات وحده: الكلفة تخزينٌ لا استدعاء.
 */
export const productStudioSubmitQuota = mysqlTable(
  "productStudioSubmitQuota",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    /** يوم UTC — نفس حدّ اليوم المعتمد في هذه الوحدة (businessDay). */
    usageDate: date("usageDate", { mode: "string" }).notNull(),
    userId: int("userId")
      .notNull()
      .references(() => users.id),
    submitCount: int("submitCount").default(0).notNull(),
    bytesWritten: bigint("bytesWritten", { mode: "number" })
      .default(0)
      .notNull(),
    lastSubmittedAt: timestamp("lastSubmittedAt").defaultNow().notNull(),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  (table) => ({
    userDayUq: unique("uq_pssq_user_day").on(table.usageDate, table.userId),
  }),
);

export const productImageObjectStaging = mysqlTable(
  "productImageObjectStaging",
  {
    objectKey: varchar("objectKey", { length: 255 }).primaryKey(),
    state: mysqlEnum("state", ["PENDING", "REFERENCED"])
      .default("PENDING")
      .notNull(),
    touchedAt: timestamp("touchedAt").defaultNow().onUpdateNow().notNull(),
    referencedAt: timestamp("referencedAt"),
  },
  (table) => ({
    stateTouchedIdx: index("idx_piostage_state_touched").on(
      table.state,
      table.touchedAt,
    ),
  }),
);

/** قفل تزامن مؤقت وخفيف بجلسة تصوير المنتج لمنع التضارب وتنبيه الزملاء بالاسم (TTL = 90s). */
export const productPhotographyLocks = mysqlTable(
  "productPhotographyLocks",
  {
    productId: bigint("productId", { mode: "number" }).primaryKey(),
    variantId: bigint("variantId", { mode: "number" }),
    userId: int("userId")
      .notNull()
      .references(() => users.id),
    userName: varchar("userName", { length: 120 }).notNull(),
    lockedAt: timestamp("lockedAt").defaultNow().notNull(),
    heartbeatAt: timestamp("heartbeatAt").defaultNow().notNull(),
    expiresAt: timestamp("expiresAt").notNull(),
  },
  (table) => ({
    expiresIdx: index("idx_pplocks_expires").on(table.expiresAt),
  }),
);

export type ProductPhotographyLock = typeof productPhotographyLocks.$inferSelect;

export type NewProductPhotographyLock = typeof productPhotographyLocks.$inferInsert;

export type InsertProductPhotographyLock = typeof productPhotographyLocks.$inferInsert;

/** إعدادات «استوديو صور المنتجات» (صفّ singleton id=1، نمط taxSettings): مسار Pro المدفوع
 *  (remove.bg) — مفتاح API مُشفَّراً (AES-256-GCM عبر cryptoService) + مفتاح تفعيل. عند التعطيل أو
 *  نفاد الرصيد (402) أو تعطّل الخدمة يبقى مسار FLATTEN المجانيّ الآمن هو الافتراضي. المفتاح لا
 *  يُعرَض نصّاً أبداً (قناع فقط، نمط channelIntegrations). أمانة صارمة: remove.bg قصٌّ لا توليد. */
export const imageStudioSettings = mysqlTable("imageStudioSettings", {
  id: int("id").autoincrement().primaryKey(),
  /** تفعيل مسار Pro (remove.bg). معطَّل افتراضياً ⇒ FLATTEN المجانيّ فقط. */
  proEnabled: boolean("proEnabled").default(false).notNull(),
  /** مفتاح remove.bg API مُشفَّراً (صيغة v1:iv:tag:ct) — null=غير مضبوط ⇒ Pro لا يعمل. */
  encryptedRemovebgKey: text("encryptedRemovebgKey"),
  /** آخر فحص اتصال ناجح (للعرض) + آخر خطأ (تشخيص، ≤٥٠٠ حرف). */
  lastVerifiedAt: timestamp("lastVerifiedAt"),
  lastError: varchar("lastError", { length: 500 }),
  // ── مسار الذكاء الاصطناعي (استوديو موحّد بإعادة تصميم من برومت جاهز) — مستقلّ عن remove.bg ──
  //  توليديّ (Gemini/أي مزوّد): يُعيد تصميم صورة المنتج كتصوير استوديو موحّد (خلفية بيضاء + إضاءة
  //  + ظلّ) بحفظ الأصل. لأنّه توليديّ (يعيد رسم البكسلات، بخلاف remove.bg القاصّ) ⇒ مراجعة/اعتماد
  //  بشريّ إلزاميّ قبل استبدال الأصل، والأصل يبقى دائماً. معطَّل افتراضياً. المفتاح مشفَّر مثل remove.bg.
  /** تفعيل مسار الذكاء الاصطناعي. معطَّل افتراضياً. */
  aiEnabled: boolean("aiEnabled").default(false).notNull(),
  /** المزوّد — GEMINI افتراضياً، قابل للتوسّع لمزوّدين آخرين بلا هجرة. */
  aiProvider: varchar("aiProvider", { length: 20 }).default("GEMINI").notNull(),
  /** معرّف النموذج (null ⇒ الافتراضي في الكود، مثل gemini-2.5-flash-image). */
  aiModel: varchar("aiModel", { length: 80 }),
  /** مفتاح مزوّد الذكاء الاصطناعي مُشفَّراً (صيغة v1:iv:tag:ct) — null ⇒ AI لا يعمل. */
  encryptedAiKey: text("encryptedAiKey"),
  /** البرومت الجاهز لاستوديو الذكاء الاصطناعي (null ⇒ الافتراضي المُحصَّن في الكود). */
  aiStudioPrompt: text("aiStudioPrompt"),
  aiLastVerifiedAt: timestamp("aiLastVerifiedAt"),
  aiLastError: varchar("aiLastError", { length: 500 }),
  updatedBy: int("updatedBy").references(() => users.id),
  updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
});

export type ImageStudioSettings = typeof imageStudioSettings.$inferSelect;

export type InsertImageStudioSettings = typeof imageStudioSettings.$inferInsert;

/**
 * عدّاد يومي غير قابل للتجاوز لنداءات مزوّدي استوديو الصور المدفوعة. يُحجز النداء قبل
 * الاتصال الخارجي ولا يُعاد بعده، لأن فشل الشبكة لا يثبت أن المزوّد لم يقتطع رصيداً.
 * هذا هو مصدر الحقيقة للسقف اليومي عبر إعادة تشغيل PM2.
 */
export const imageStudioUsageDaily = mysqlTable(
  "imageStudioUsageDaily",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    usageDate: date("usageDate", { mode: "string" }).notNull(),
    service: mysqlEnum("service", ["REMOVEBG", "AI"]).notNull(),
    requestCount: int("requestCount").default(0).notNull(),
    lastRequestedAt: timestamp("lastRequestedAt").defaultNow().notNull(),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  (table) => ({
    dailyServiceUq: unique("uq_image_studio_usage_daily_service").on(
      table.usageDate,
      table.service,
    ),
  }),
);

export type ImageStudioUsageDaily = typeof imageStudioUsageDaily.$inferSelect;

export type InsertImageStudioUsageDaily =
  typeof imageStudioUsageDaily.$inferInsert;

/**
 * سقفٌ يوميّ **اختياريّ** لكل (فرع × خدمة). غياب الصفّ = بلا حدٍّ فرعيّ، فالسقف الشركيّ
 * في `imageStudioUsageDaily` يبقى وحده — صفر أثرٍ سلوكيّ حتى يضبطه المدير صراحةً.
 * مفتاحٌ مركّبٌ طبيعيّ: الصفّ هو (الفرع، الخدمة) ولا معنى لمعرّفٍ بديلٍ له.
 */
export const imageStudioBranchBudgets = mysqlTable(
  "imageStudioBranchBudgets",
  {
    // ⚠️ `branches.id` هو bigint — و`int` هنا يُفشل إنشاء الـFK بـ«أعمدة غير متوافقة».
    branchId: bigint("branchId", { mode: "number" }).notNull(),
    service: mysqlEnum("service", ["REMOVEBG", "AI"]).notNull(),
    dailyLimit: int("dailyLimit").notNull(),
    updatedBy: int("updatedBy"),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.branchId, table.service] }),
    branchFk: foreignKey({
      columns: [table.branchId],
      foreignColumns: [branches.id],
      name: "fk_isbb_branch",
    }).onDelete("cascade"),
  }),
);

export type ImageStudioBranchBudget =
  typeof imageStudioBranchBudgets.$inferSelect;

/** عدّاد الاستهلاك اليوميّ لكل (يوم × خدمة × فرع) — نظير `imageStudioUsageDaily` مُنطَّقاً بالفرع. */
export const imageStudioBranchUsageDaily = mysqlTable(
  "imageStudioBranchUsageDaily",
  {
    usageDate: date("usageDate", { mode: "string" }).notNull(),
    service: mysqlEnum("service", ["REMOVEBG", "AI"]).notNull(),
    branchId: bigint("branchId", { mode: "number" }).notNull(),
    requestCount: int("requestCount").default(0).notNull(),
    lastRequestedAt: timestamp("lastRequestedAt").defaultNow().notNull(),
  },
  (table) => ({
    pk: primaryKey({
      columns: [table.usageDate, table.service, table.branchId],
    }),
    branchFk: foreignKey({
      columns: [table.branchId],
      foreignColumns: [branches.id],
      name: "fk_isbud_branch",
    }).onDelete("cascade"),
  }),
);

export type ImageStudioBranchUsageDaily =
  typeof imageStudioBranchUsageDaily.$inferSelect;

/** صف ثابت لكل مستخدم لمعدل مزودي الصور؛ لا يتراكم مع الطلبات ويُقفل عبر جميع عمال PM2. */
export const imageStudioUserRateState = mysqlTable("imageStudioUserRateState", {
  userId: int("userId")
    .primaryKey()
    .references(() => users.id, { onDelete: "cascade" }),
  windowStartedAt: timestamp("windowStartedAt").notNull(),
  requestCount: int("requestCount").default(0).notNull(),
  lastRequestedAt: timestamp("lastRequestedAt").notNull(),
});

export type ImageStudioUserRateState =
  typeof imageStudioUserRateState.$inferSelect;

export type InsertImageStudioUserRateState =
  typeof imageStudioUserRateState.$inferInsert;

/* ============================ بند 12ب (٧/٧): التسعير التعاقدي لعميل ============================ */

/**
 * سعر تعاقدي خاص بعميل لوحدة منتج بعينها — يتقدّم على فئات التسعير الثلاث (RETAIL/WHOLESALE/
 * GOVERNMENT) عند البيع لهذا العميل (عقود الدوائر الحكومية). فريد لكل (عميل × وحدة منتج).
 */
export const customerContractPrices = mysqlTable(
  "customerContractPrices",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    customerId: bigint("customerId", { mode: "number" })
      .notNull()
      .references(() => customers.id),
    productUnitId: bigint("productUnitId", { mode: "number" })
      .notNull()
      .references(() => productUnits.id),
    price: decimal("price", { precision: 15, scale: 2 }).notNull(),
    isActive: boolean("isActive").default(true).notNull(),
    note: varchar("note", { length: 255 }),
    createdBy: bigint("createdBy", { mode: "number" }),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  (t) => ({
    customerUnitUq: unique("uq_contract_customer_unit").on(
      t.customerId,
      t.productUnitId,
    ),
    customerIdx: index("idx_contract_customer").on(t.customerId),
  }),
);

export type CustomerContractPrice = typeof customerContractPrices.$inferSelect;

/**
 * سجلّ عمليات استعلام ومسح أسعار الرفوف بالباركود وحصر أعداد المستفيدين (Shelf QR Lookup & Beneficiaries Log).
 * يُمكّن إدارة المعرض من متابعة حجم استفادة الزبائن من الخدمة، وأكثر المنتجات استعلاماً،
 * ونشاط الفروع، وأوقات الذروة، بلا تخزين أي بيانات شخصية للمستهلكين.
 */
export const shelfLookupLogs = mysqlTable(
  "shelfLookupLogs",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    visitorId: varchar("visitorId", { length: 64 }).notNull(),
    branchId: bigint("branchId", { mode: "number" }).references(() => branches.id),
    barcode: varchar("barcode", { length: 64 }).notNull(),
    productId: bigint("productId", { mode: "number" }).references(() => products.id),
    productName: varchar("productName", { length: 255 }),
    found: boolean("found").default(false).notNull(),
    deviceType: varchar("deviceType", { length: 32 }).default("unknown").notNull(),
    ipHash: varchar("ipHash", { length: 64 }),
    userAgent: varchar("userAgent", { length: 255 }),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  (table) => ({
    visitorIdx: index("idx_shelf_lookup_visitor").on(table.visitorId),
    branchIdx: index("idx_shelf_lookup_branch").on(table.branchId),
    productIdx: index("idx_shelf_lookup_product").on(table.productId),
    createdIdx: index("idx_shelf_lookup_created").on(table.createdAt),
    foundIdx: index("idx_shelf_lookup_found").on(table.found),
  }),
);

export type ShelfLookupLog = typeof shelfLookupLogs.$inferSelect;

export type InsertShelfLookupLog = typeof shelfLookupLogs.$inferInsert;
