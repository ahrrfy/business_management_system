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
  primaryKey,
  foreignKey,
  check,
} from "drizzle-orm/mysql-core";
import { sql } from "drizzle-orm";
import { branches, customers, suppliers, users } from "./coreAndIdentity";
import { categories, products, productUnits, productVariants } from "./catalog";
import { serviceTypes, workOrders } from "./workOrdersAndPrint";
import { invoices, quotations } from "./salesAndReturns";

/* ============================ CRM — الحملات التجارية ============================ */

/** الحملة هي المظلّة التجارية التي تربط الجمهور بالعروض والكوبونات والنتائج.
 *  تبقى `promotions` محرك التسعير الفعلي، بينما تملك الحملة الهدف ودورة الاعتماد. */
export const crmCampaigns = mysqlTable(
  "crmCampaigns",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    name: varchar("name", { length: 255 }).notNull(),
    objective: text("objective"),
    status: mysqlEnum("crmCampaignStatus", [
      "DRAFT",
      "REVIEW",
      "APPROVED",
      "SCHEDULED",
      "ACTIVE",
      "PAUSED",
      "ENDED",
    ])
      .default("DRAFT")
      .notNull(),
    branchId: bigint("branchId", { mode: "number" }).references(
      () => branches.id,
      { onDelete: "set null" },
    ),
    startsOn: date("startsOn"),
    endsOn: date("endsOn"),
    ownerUserId: int("ownerUserId").references(() => users.id, {
      onDelete: "set null",
    }),
    approvedBy: int("approvedBy").references(() => users.id, {
      onDelete: "set null",
    }),
    approvedAt: timestamp("approvedAt"),
    createdBy: int("createdBy")
      .notNull()
      .references(() => users.id),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  (table) => ({
    branchStatusIdx: index("idx_crm_campaign_branch_status").on(
      table.branchId,
      table.status,
    ),
    datesIdx: index("idx_crm_campaign_dates").on(table.startsOn, table.endsOn),
  }),
);

export type CrmCampaign = typeof crmCampaigns.$inferSelect;

export type InsertCrmCampaign = typeof crmCampaigns.$inferInsert;

/* ============================ العروض والخصومات على المبيعات (Promotions Redesign) ============================ */

/**
 * promotions v2 (٨/٧/٢٦، بعد gstack-review على PR #163): إعادة بناء بفلسفة «نقطة العرض = نقطة الفرض» —
 * pos.ts يحلّ السعر المخصوم ويعيده لِـPOS، والكاشير يبني payment.amount من السعر المخصوم مباشرةً
 * (لا انحراف بين ما يعرضه العميل وما يسجّله الخادم).
 *
 * الفوارق الحاسمة عن الإصدار الأوّل (المسحوب):
 *  * الحلّ في pos.ts لا في sale/create ⇒ POS «يعرف» بالعرض قبل عرض السعر، فتُجنّبنا B2 (فائض Z-report).
 *  * `promotionDiscount` على invoiceItems صار NOT NULL (B11).
 *  * `minLineAmount` صار NOT NULL DEFAULT 0 (B11: NULL كان يعطّل العرض بصمت).
 *  * تاريخ الفاعلية يستعمل حبيبة اليوم المحلي (B8: fix effectiveTo يوم الأخير لا يعمل).
 *  * الأولوية عند التعارض حتميّة (priority ⇒ discountForUnit ⇒ id).
 *  * السعر التعاقدي يفوز دائماً (قرار المالك — resolvePromotion يعود null إن hasContractPrice).
 */
export const promotions = mysqlTable(
  "promotions",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    campaignId: bigint("campaignId", { mode: "number" }).references(
      () => crmCampaigns.id,
      { onDelete: "set null" },
    ),
    name: varchar("name", { length: 255 }).notNull(),
    description: text("description"),
    type: mysqlEnum("promotionType", [
      "PERCENT",
      "AMOUNT",
      "FIXED_PRICE",
      "BUNDLE_PRICE",
      "BOGO",
      "TIERED_QTY",
      "FREE_SHIPPING",
    ]).notNull(),
    discountPercent: decimal("discountPercent", { precision: 5, scale: 2 })
      .default("0")
      .notNull(),
    discountAmount: decimal("discountAmount", { precision: 15, scale: 2 })
      .default("0")
      .notNull(),
    scope: mysqlEnum("promotionScope", [
      "ALL",
      "CATEGORIES",
      "PRODUCTS",
    ]).notNull(),
    effectiveFrom: date("effectiveFrom").notNull(),
    effectiveTo: date("effectiveTo"),
    customerTier: mysqlEnum("promotionCustomerTier", [
      "RETAIL",
      "WHOLESALE",
      "GOVERNMENT",
    ]),
    branchId: bigint("branchId", { mode: "number" }).references(
      () => branches.id,
      { onDelete: "set null" },
    ),
    // gstack B11: NOT NULL DEFAULT '0' (كان nullable ⇒ NULL يعطّل العرض بصمت مع lte).
    minLineAmount: decimal("minLineAmount", { precision: 15, scale: 2 })
      .default("0")
      .notNull(),
    maxDiscountAmount: decimal("maxDiscountAmount", { precision: 15, scale: 2 }),
    minOrderSpend: decimal("minOrderSpend", { precision: 15, scale: 2 })
      .default("0")
      .notNull(),
    freeShipping: boolean("freeShipping").default(false).notNull(),
    shippingDiscountAmount: decimal("shippingDiscountAmount", { precision: 15, scale: 2 })
      .default("0")
      .notNull(),
    priority: int("priority").default(0).notNull(),
    isActive: boolean("isActive").default(true).notNull(),
    // AUTO = يطبّق تلقائياً في القناة. COUPON = لا يُطبّق إلا بعد تحقق كوبون صالح في معاملة البيع.
    applicationMode: mysqlEnum("promotionApplicationMode", ["AUTO", "COUPON"])
      .default("AUTO")
      .notNull(),
    // قناة العرض الثلاثية: ALL = كاشير ومتجر، POS_ONLY = كاشير فقط، STORE_ONLY = متجر فقط
    channel: mysqlEnum("promotionChannel", [
      "ALL",
      "POS_ONLY",
      "STORE_ONLY",
    ])
      .default("ALL")
      .notNull(),
    // قناة العرض (0073): true = عرض متجر إلكترونيّ (من لوحة hPanel، أونلاين فقط — يُستثنى من تسعير
    // الكاشير). false = عرض كاشير/إدارة عامّ (السلوك السابق). يميّز القناتين إذ يتطابق branch+tier.
    isStoreManaged: boolean("isStoreManaged").default(false).notNull(),
    // بيع تحت التكلفة صريح وموثق
    allowBelowCost: boolean("allowBelowCost").default(false).notNull(),
    // حماية السعر: قصر العرض على الوحدة الأساسية افتراضياً لمنع تسرّب سعر القطعة للكرتون
    applyToBaseUnitOnly: boolean("applyToBaseUnitOnly").default(true).notNull(),
    // الأيام الفعالة أسبوعياً [0..6] (0 = الأحد، 6 = السبت)
    activeDays: json("activeDays").$type<number[] | null>(),
    // حقول النوع FIXED_PRICE
    fixedPrice: decimal("fixedPrice", { precision: 15, scale: 2 }),
    // حقول النوع BUNDLE_PRICE
    bundlePrice: decimal("bundlePrice", { precision: 15, scale: 2 }),
    bundleMode: mysqlEnum("promotionBundleMode", [
      "ALL_REQUIRED",
      "PICK_ANY_N",
    ]),
    bundleQuantity: int("bundleQuantity"),
    // حقول النوع BOGO
    bogoBuyQuantity: int("bogoBuyQuantity"),
    bogoGetQuantity: int("bogoGetQuantity"),
    bogoGetDiscountPercent: decimal("bogoGetDiscountPercent", { precision: 5, scale: 2 }),
    // حقول النوع TIERED_QTY
    tieredMode: mysqlEnum("promotionTieredMode", [
      "PER_ITEM",
      "POOL_ACROSS_TARGETS",
    ]),
    createdBy: int("createdBy").references(() => users.id),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  (table) => ({
    activeDatesIdx: index("idx_promo_active_dates").on(
      table.isActive,
      table.effectiveFrom,
      table.effectiveTo,
    ),
    scopeIdx: index("idx_promo_scope").on(table.scope),
    branchIdx: index("idx_promo_branch").on(table.branchId),
    campaignIdx: index("idx_promo_campaign").on(table.campaignId),
    applicationIdx: index("idx_promo_application").on(
      table.applicationMode,
      table.isActive,
    ),
    channelIdx: index("idx_promo_channel").on(
      table.channel,
      table.isActive,
    ),
  }),
);

export type Promotion = typeof promotions.$inferSelect;

export type InsertPromotion = typeof promotions.$inferInsert;

/**
 * promotionTargets: أهداف العرض عند scope ≠ ALL.
 * صف واحد لكل هدف: إحدى (categoryId/productId/variantId/productUnitId) حصراً.
 */
export const promotionTargets = mysqlTable(
  "promotionTargets",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    promotionId: bigint("promotionId", { mode: "number" })
      .notNull()
      .references(() => promotions.id, { onDelete: "cascade" }),
    categoryId: bigint("categoryId", { mode: "number" }).references(
      () => categories.id,
      { onDelete: "cascade" },
    ),
    productId: bigint("productId", { mode: "number" }).references(
      () => products.id,
      { onDelete: "cascade" },
    ),
    variantId: bigint("variantId", { mode: "number" }).references(
      () => productVariants.id,
      { onDelete: "cascade" },
    ),
    productUnitId: bigint("productUnitId", { mode: "number" }).references(
      () => productUnits.id,
      { onDelete: "cascade" },
    ),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  (table) => ({
    promoIdx: index("idx_promo_target_promo").on(table.promotionId),
    categoryIdx: index("idx_promo_target_category").on(table.categoryId),
    productIdx: index("idx_promo_target_product").on(table.productId),
    variantIdx: index("idx_promo_target_variant").on(table.variantId),
    unitIdx: index("idx_promo_target_unit").on(table.productUnitId),
  }),
);

export type PromotionTarget = typeof promotionTargets.$inferSelect;

export type InsertPromotionTarget = typeof promotionTargets.$inferInsert;

/**
 * promotionTiers: شرائح الكميات لعروض TIERED_QTY.
 * تدعم خصومات PERCENT, AMOUNT, FIXED_PRICE حسب عتبة الكمية.
 */
export const promotionTiers = mysqlTable(
  "promotionTiers",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    promotionId: bigint("promotionId", { mode: "number" })
      .notNull()
      .references(() => promotions.id, { onDelete: "cascade" }),
    minQuantity: decimal("minQuantity", { precision: 15, scale: 4 }).notNull(),
    tierType: mysqlEnum("promotionTierType", [
      "PERCENT",
      "AMOUNT",
      "FIXED_PRICE",
    ]).notNull(),
    discountPercent: decimal("discountPercent", { precision: 5, scale: 2 })
      .default("0")
      .notNull(),
    discountAmount: decimal("discountAmount", { precision: 15, scale: 2 })
      .default("0")
      .notNull(),
    fixedPrice: decimal("fixedPrice", { precision: 15, scale: 2 }),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  (table) => ({
    promoIdx: index("idx_promo_tier_promo").on(table.promotionId),
    uqPromoMinQty: unique("uq_promo_tier_min_qty").on(
      table.promotionId,
      table.minQuantity,
    ),
  }),
);

export type PromotionTier = typeof promotionTiers.$inferSelect;

export type InsertPromotionTier = typeof promotionTiers.$inferInsert;

/* ============================ CRM — برامج الكوبونات والإصدارات والاسترداد ============================ */

export const couponPrograms = mysqlTable(
  "couponPrograms",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    campaignId: bigint("campaignId", { mode: "number" }).references(
      () => crmCampaigns.id,
      { onDelete: "set null" },
    ),
    promotionId: bigint("promotionId", { mode: "number" })
      .notNull()
      .references(() => promotions.id),
    name: varchar("name", { length: 255 }).notNull(),
    status: mysqlEnum("couponProgramStatus", [
      "DRAFT",
      "ACTIVE",
      "PAUSED",
      "ENDED",
    ])
      .default("DRAFT")
      .notNull(),
    branchId: bigint("branchId", { mode: "number" }).references(
      () => branches.id,
      { onDelete: "set null" },
    ),
    validFrom: date("validFrom").notNull(),
    validTo: date("validTo"),
    perCouponLimit: int("perCouponLimit").default(1).notNull(),
    perCustomerLimit: int("perCustomerLimit").default(1).notNull(),
    /** برنامج اختياري يطلبه العميل الموثق قبل أول طلب متجر؛ لا يصدر تلقائياً. */
    isFirstOrderSelfService: boolean("isFirstOrderSelfService").default(false).notNull(),
    codePrefix: varchar("codePrefix", { length: 12 }).default("CRM").notNull(),
    // لقطة تصميم قابلة للإصدار؛ تغيير القالب لاحقاً لا يغيّر بطاقة سبق إصدارها.
    designJson: json("designJson"),
    affiliateName: varchar("affiliateName", { length: 255 }),
    affiliatePhone: varchar("affiliatePhone", { length: 32 }),
    affiliateCommissionRate: decimal("affiliateCommissionRate", { precision: 5, scale: 2 })
      .default("0.00")
      .notNull(),
    createdBy: int("createdBy")
      .notNull()
      .references(() => users.id),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  (table) => ({
    campaignIdx: index("idx_coupon_program_campaign").on(table.campaignId),
    promoIdx: index("idx_coupon_program_promo").on(table.promotionId),
    branchStatusIdx: index("idx_coupon_program_branch_status").on(
      table.branchId,
      table.status,
    ),
    datesIdx: index("idx_coupon_program_dates").on(
      table.validFrom,
      table.validTo,
    ),
  }),
);

export const coupons = mysqlTable(
  "coupons",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    programId: bigint("programId", { mode: "number" })
      .notNull()
      .references(() => couponPrograms.id, { onDelete: "cascade" }),
    code: varchar("code", { length: 64 }).notNull(),
    codeHash: varchar("codeHash", { length: 64 }).notNull(),
    customerId: bigint("customerId", { mode: "number" }).references(
      () => customers.id,
      { onDelete: "set null" },
    ),
    /** A3 (PR #6 / 0449): الفاتورة التي أصدرت كوبون الزيارة القادمة — لإبطاله إن أُلغيت/أُرجعت. */
    issuedByInvoiceId: bigint("issuedByInvoiceId", { mode: "number" }),
    status: mysqlEnum("couponStatus", ["ACTIVE", "REDEEMED", "VOID"])
      .default("ACTIVE")
      .notNull(),
    redemptionCount: int("redemptionCount").default(0).notNull(),
    issuedAt: timestamp("issuedAt").defaultNow().notNull(),
    voidedAt: timestamp("voidedAt"),
    voidedBy: int("voidedBy").references(() => users.id, {
      onDelete: "set null",
    }),
  },
  (table) => ({
    codeUq: unique("uq_coupon_code").on(table.code),
    hashUq: unique("uq_coupon_hash").on(table.codeHash),
    programIdx: index("idx_coupon_program").on(table.programId),
    customerIdx: index("idx_coupon_customer").on(table.customerId),
    issuedByInvoiceIdx: index("idx_coupon_issued_by_invoice").on(
      table.issuedByInvoiceId,
    ),
    statusIdx: index("idx_coupon_status").on(table.status),
  }),
);

export const couponRedemptions = mysqlTable(
  "couponRedemptions",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    couponId: bigint("couponId", { mode: "number" })
      .notNull()
      .references(() => coupons.id),
    programId: bigint("programId", { mode: "number" })
      .notNull()
      .references(() => couponPrograms.id),
    invoiceId: bigint("invoiceId", { mode: "number" })
      .notNull()
      .references(() => invoices.id),
    customerId: bigint("customerId", { mode: "number" }).references(
      () => customers.id,
      { onDelete: "set null" },
    ),
    branchId: bigint("branchId", { mode: "number" })
      .notNull()
      .references(() => branches.id),
    discountAmount: decimal("discountAmount", {
      precision: 15,
      scale: 2,
    }).notNull(),
    affiliateCommissionAmount: decimal("affiliateCommissionAmount", {
      precision: 15,
      scale: 2,
    })
      .default("0.00")
      .notNull(),
    redeemedBy: int("redeemedBy")
      .notNull()
      .references(() => users.id),
    redeemedAt: timestamp("redeemedAt").defaultNow().notNull(),
  },
  (table) => ({
    invoiceUq: unique("uq_coupon_redemption_invoice").on(table.invoiceId),
    couponInvoiceUq: unique("uq_coupon_redemption_coupon_invoice").on(
      table.couponId,
      table.invoiceId,
    ),
    programCustomerIdx: index("idx_coupon_redemption_program_customer").on(
      table.programId,
      table.customerId,
    ),
    redeemedAtIdx: index("idx_coupon_redemption_at").on(table.redeemedAt),
  }),
);

export type CouponProgram = typeof couponPrograms.$inferSelect;

export type Coupon = typeof coupons.$inferSelect;

export type CouponRedemption = typeof couponRedemptions.$inferSelect;

export const customerFeedback = mysqlTable(
  "customerFeedback",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    customerId: bigint("customerId", { mode: "number" })
      .notNull()
      .references(() => customers.id),
    branchId: bigint("branchId", { mode: "number" }).references(
      () => branches.id,
      { onDelete: "set null" },
    ),
    workOrderId: bigint("workOrderId", { mode: "number" }).references(
      () => workOrders.id,
      { onDelete: "set null" },
    ),
    invoiceId: bigint("invoiceId", { mode: "number" }).references(
      () => invoices.id,
      { onDelete: "set null" },
    ),
    onlineOrderId: bigint("onlineOrderId", { mode: "number" }),
    sourceChannel: mysqlEnum("sourceChannel", ["MANUAL", "WHATSAPP_SURVEY"])
      .default("MANUAL")
      .notNull(),
    deliveryMode: mysqlEnum("deliveryMode", [
      "COURIER",
      "DIRECT_PICKUP",
      "POS_DIRECT",
    ]),
    rating: int("rating").notNull(),
    category: varchar("category", { length: 64 }).notNull(),
    sentiment: mysqlEnum("sentiment", ["POSITIVE", "NEUTRAL", "NEGATIVE"])
      .default("NEUTRAL")
      .notNull(),
    comment: text("comment"),
    issueStatus: mysqlEnum("issueStatus", ["NEW", "IN_PROGRESS", "RESOLVED", "CLOSED"])
      .default("NEW")
      .notNull(),
    rootCauseStation: varchar("rootCauseStation", { length: 64 }),
    resolutionAction: text("resolutionAction"),
    resolvedBy: int("resolvedBy").references(() => users.id, {
      onDelete: "set null",
    }),
    resolvedAt: timestamp("resolvedAt"),
    giftCouponId: bigint("giftCouponId", { mode: "number" }).references(
      () => coupons.id,
      { onDelete: "set null" },
    ),
    smartGuidance: text("smartGuidance"),
    googleReviewInviteSent: boolean("googleReviewInviteSent").default(false).notNull(),
    createdBy: int("createdBy")
      .notNull()
      .references(() => users.id),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  (table) => ({
    customerIdx: index("idx_cust_feedback_customer").on(table.customerId, table.createdAt),
    statusIdx: index("idx_cust_feedback_status").on(table.issueStatus, table.createdAt),
    branchIdx: index("idx_cust_feedback_branch").on(table.branchId, table.createdAt),
    ratingIdx: index("idx_cust_feedback_rating").on(table.rating),
  }),
);

export type CustomerFeedback = typeof customerFeedback.$inferSelect;

export type InsertCustomerFeedback = typeof customerFeedback.$inferInsert;

/** قفل دائمي لطلب كوبون أول طلب: برنامج واحد × عميل واحد، حتى مع الضغط المتزامن. */
export const storefrontFirstOrderCouponClaims = mysqlTable(
  "storefrontFirstOrderCouponClaims",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    programId: bigint("programId", { mode: "number" })
      .notNull()
      .references(() => couponPrograms.id, { onDelete: "cascade" }),
    customerId: bigint("customerId", { mode: "number" })
      .notNull()
      .references(() => customers.id, { onDelete: "cascade" }),
    couponId: bigint("couponId", { mode: "number" }).references(
      () => coupons.id,
      { onDelete: "set null" },
    ),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  (table) => ({
    programCustomerUq: unique("uq_store_first_coupon_program_customer").on(
      table.programId,
      table.customerId,
    ),
    couponUq: unique("uq_store_first_coupon_claim_coupon").on(table.couponId),
  }),
);

/* ============================ متجر العملاء — الولاء والنقاط ============================ */

/** برنامج ولاء واحد أو أكثر، لا يلمس التطبيق قيمه مباشرةً؛ الإدارة تفعله وتضبط قواعده من الداشبورد. */
export const loyaltyPrograms = mysqlTable(
  "loyaltyPrograms",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    name: varchar("name", { length: 120 }).notNull(),
    status: mysqlEnum("status", ["DRAFT", "ACTIVE", "PAUSED"])
      .default("DRAFT")
      .notNull(),
    /** نقاط لكل دينار عراقي؛ Decimal يمنع تراكم خطأ floating point في القيمة التسويقية. */
    pointsPerIqd: decimal("pointsPerIqd", { precision: 16, scale: 6 })
      .default("0")
      .notNull(),
    /** قيمة الخصم بالدينار لكل نقطة عند الاستبدال. */
    iqdDiscountPerPoint: decimal("iqdDiscountPerPoint", {
      precision: 15,
      scale: 2,
    })
      .default("0")
      .notNull(),
    minRedeemPoints: int("minRedeemPoints").default(0).notNull(),
    maxRedeemPercent: tinyint("maxRedeemPercent").default(0).notNull(),
    expiresAfterDays: int("expiresAfterDays"),
    createdBy: int("createdBy").references(() => users.id, {
      onDelete: "set null",
    }),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  (table) => ({
    statusIdx: index("idx_loyalty_program_status").on(table.status),
  }),
);

/** حساب العميل لا يحمل أي بيانات عرض؛ الرصيد والسجل يحكمان من الخادم حصراً. */
export const loyaltyAccounts = mysqlTable(
  "loyaltyAccounts",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    programId: bigint("programId", { mode: "number" })
      .notNull()
      .references(() => loyaltyPrograms.id),
    customerId: bigint("customerId", { mode: "number" })
      .notNull()
      .references(() => customers.id),
    pointsBalance: decimal("pointsBalance", { precision: 18, scale: 2 })
      .default("0")
      .notNull(),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  (table) => ({
    programCustomerUq: unique("uq_loyalty_program_customer").on(
      table.programId,
      table.customerId,
    ),
    customerIdx: index("idx_loyalty_account_customer").on(table.customerId),
  }),
);

/** دفتر نقاط غير قابل للتعديل؛ كل منح أو صرف أو عكس يترك أثراً تدقيقياً قابلاً للمراجعة. */
export const loyaltyLedgerEntries = mysqlTable(
  "loyaltyLedgerEntries",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    accountId: bigint("accountId", { mode: "number" })
      .notNull()
      .references(() => loyaltyAccounts.id),
    customerId: bigint("customerId", { mode: "number" })
      .notNull()
      .references(() => customers.id),
    onlineOrderId: bigint("onlineOrderId", { mode: "number" }),
    entryType: mysqlEnum("entryType", [
      "ORDER_EARN",
      "ORDER_REVERSE",
      "REDEEM",
      "ADJUSTMENT",
      "EXPIRE",
    ]).notNull(),
    pointsDelta: decimal("pointsDelta", { precision: 18, scale: 2 }).notNull(),
    balanceAfter: decimal("balanceAfter", {
      precision: 18,
      scale: 2,
    }).notNull(),
    idempotencyKey: varchar("idempotencyKey", { length: 100 }),
    note: varchar("note", { length: 255 }),
    createdBy: int("createdBy").references(() => users.id, {
      onDelete: "set null",
    }),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  (table) => ({
    accountCreatedIdx: index("idx_loyalty_ledger_account_created").on(
      table.accountId,
      table.createdAt,
    ),
    orderIdx: index("idx_loyalty_ledger_order").on(table.onlineOrderId),
    idempotencyUq: unique("uq_loyalty_ledger_idempotency").on(
      table.idempotencyKey,
    ),
  }),
);

export type LoyaltyProgram = typeof loyaltyPrograms.$inferSelect;

export type LoyaltyAccount = typeof loyaltyAccounts.$inferSelect;

export type LoyaltyLedgerEntry = typeof loyaltyLedgerEntries.$inferSelect;

/* ============================ الطلبات الإلكترونية (الشحن/التتبع) ============================ */

export const onlineOrders = mysqlTable(
  "onlineOrders",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    orderNumber: varchar("orderNumber", { length: 50 }).notNull().unique(),
    customerId: bigint("customerId", { mode: "number" })
      .notNull()
      .references(() => customers.id),
    branchId: bigint("branchId", { mode: "number" }).references(
      () => branches.id,
    ),
    invoiceId: bigint("invoiceId", { mode: "number" }).references(
      () => invoices.id,
    ),
    orderDate: timestamp("orderDate").defaultNow().notNull(),
    // لقطة 24 ساعة لطلبات المتجر PENDING؛ nullable فقط لتوافق الإدخالات الداخلية/الإرثية.
    reservationExpiresAt: timestamp("reservationExpiresAt", { fsp: 3 }).default(
      sql`(DATE_ADD(orderDate, INTERVAL 24 HOUR))`,
    ),
    subtotal: decimal("subtotal", { precision: 15, scale: 2 }).notNull(),
    shippingCost: decimal("shippingCost", { precision: 15, scale: 2 })
      .default("0")
      .notNull(),
    // لقطة عرض الشحن المجاني للطلب نفسه. shippingCost هو ما يدفعه الزبون (صفر عند الهدية)،
    // أمّا deliveryWaivedAmount فهو أجرة المندوب الفعلية التي تحمّلتها المكتبة. تنتقل اللقطة
    // إلى الفاتورة/الإرسالية عند dispatch ولا تُشتق لاحقاً من جدول أسعار قابل للتعديل.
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
    taxAmount: decimal("taxAmount", { precision: 15, scale: 2 })
      .default("0")
      .notNull(),
    total: decimal("total", { precision: 15, scale: 2 }).notNull(),
    status: mysqlEnum("orderStatus", [
      "PENDING",
      "CONFIRMED",
      "PROCESSING",
      "SHIPPED",
      "DELIVERED",
      "CANCELLED",
    ])
      .default("PENDING")
      .notNull(),
    shippingAddress: text("shippingAddress"),
    trackingNumber: varchar("trackingNumber", { length: 100 }),
    // حقول متجر الجوال B2C (COD) — أُضيفت في هجرة 0063. المحافظة تُحدّد الأجرة (shippingCost)
    // والتوجيه؛ الإحداثيات لخريطة المندوب (شريحة ٥)؛ clientRequestId لمنع الطلب المكرّر (نقرة مزدوجة).
    governorate: varchar("governorate", { length: 40 }),
    latitude: decimal("latitude", { precision: 10, scale: 7 }),
    longitude: decimal("longitude", { precision: 10, scale: 7 }),
    clientRequestId: varchar("clientRequestId", { length: 80 }),
    // تتبّع الضيف: الرمز الخام لا يُخزّن. publicId عشوائي بلا PII يسمح بإعادة إصدار الرمز
    // الحتميّ عند idempotent replay، وhash هو مفتاح الاسترجاع/الإبطال. انتهاءٌ صريح محدود.
    guestTrackingPublicId: varchar("guestTrackingPublicId", { length: 32 }),
    guestTrackingTokenHash: varchar("guestTrackingTokenHash", { length: 64 }),
    guestTrackingExpiresAt: timestamp("guestTrackingExpiresAt", { fsp: 3 }),
    // كوبون المتجر المحقق خادمياً؛ يُستهلك عند إصدار الفاتورة الحقيقية.
    couponCode: varchar("couponCode", { length: 64 }),
    couponDiscount: decimal("couponDiscount", { precision: 15, scale: 2 }).default("0").notNull(),
    // لقطة منفعة التسعير الوحيدة التي اختارها الخادم (جملة أو عرض أو كوبون، بلا تراكب).
    // لا تُشتق من أسعار اليوم حتى يبقى طلب PENDING قابلاً للتدقيق بعد تغيير حملة أو سعر.
    pricingBenefitType: mysqlEnum("pricingBenefitType", [
      "NONE",
      "WHOLESALE",
      "OFFER",
      "COUPON",
    ])
      .default("NONE")
      .notNull(),
    pricingBenefitLabel: varchar("pricingBenefitLabel", { length: 160 }),
    pricingBenefitDiscount: decimal("pricingBenefitDiscount", {
      precision: 15,
      scale: 2,
    })
      .default("0")
      .notNull(),
    // جهة التوصيل المُسنَد إليها الطلب عند الإرسال (مندوب داخلي/شركة) — تغذّي شاشة المندوب (ش٥). هجرة 0067.
    deliveryPartyId: bigint("deliveryPartyId", { mode: "number" }),
    // سبب الإلغاء — يملؤه المندوب عند «تعذّر التسليم» (رفض الزبون/عنوان خاطئ...) ليراه الموظّف. هجرة 0069.
    cancelReason: varchar("cancelReason", { length: 500 }),
    // إسناد وتجهيز الطلب — تتبع الموظف المسؤول والمجهز وسرعة الإنجاز لحساب الحوافز والعمولات
    claimedByUserId: int("claimedByUserId").references(() => users.id),
    claimedAt: timestamp("claimedAt"),
    preparedByUserId: int("preparedByUserId").references(() => users.id),
    preparedAt: timestamp("preparedAt"),
    alertPrintedAt: timestamp("alertPrintedAt", { fsp: 3 }),
    fulfillmentDurationMinutes: int("fulfillmentDurationMinutes"),
    // حالة التواصل والمراسلة مع العميل وتثبيت الطلب
    contactStatus: mysqlEnum("contactStatus", [
      "NOT_CONTACTED",
      "WHATSAPP_SENT",
      "CALLED_CONFIRMED",
      "NO_ANSWER",
      "RETRY",
    ])
      .default("NOT_CONTACTED")
      .notNull(),
    contactNotes: varchar("contactNotes", { length: 500 }),
    customerNotes: text("customerNotes"),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  (table) => ({
    claimedByUserIdx: index("idx_online_order_claimed_by").on(table.claimedByUserId),
    preparedByUserIdx: index("idx_online_order_prepared_by").on(table.preparedByUserId),
    numberIdx: index("idx_order_number").on(table.orderNumber),
    customerIdx: index("idx_order_customer").on(table.customerId),
    statusIdx: index("idx_order_status").on(table.status),
    statusReservationExpiryIdx: index("idx_order_status_reservation_expiry").on(
      table.status,
      table.reservationExpiresAt,
    ),
    clientReqUq: unique("uq_online_order_client_req").on(table.clientRequestId),
    guestTrackingPublicIdUq: unique("uq_online_order_guest_tracking_public_id").on(
      table.guestTrackingPublicId,
    ),
    guestTrackingTokenHashUq: unique("uq_online_order_guest_tracking_hash").on(
      table.guestTrackingTokenHash,
    ),
    deliveryPartyIdx: index("idx_order_delivery_party").on(
      table.deliveryPartyId,
    ),
    branchStatusIdIdx: index("idx_online_orders_branch_status_id").on(
      table.branchId,
      table.status,
      table.id,
    ),
    invoiceIdx: index("idx_online_orders_invoice").on(table.invoiceId),
    freeShippingPromoIdx: index("idx_online_order_free_shipping_promo").on(
      table.freeShippingPromotionId,
    ),
  }),
);

export type OnlineOrder = typeof onlineOrders.$inferSelect;

export type InsertOnlineOrder = typeof onlineOrders.$inferInsert;

/**
 * حجز قسيمة لطلب متجر. ACTIVE لا يعني «مستهلكة»: يمنع استعمالها في طلب/فاتورة أخرى فقط.
 * عند الإرسال تتحول REDEEMED مع couponRedemptions داخل المعاملة نفسها؛ وعند إلغاء/انتهاء
 * الطلب قبل الإرسال تتحول RELEASED. بعد SHIPPED لا تُعاد تلقائياً (سياسة مكافحة إساءة مستقلة).
 */
export const couponReservations = mysqlTable(
  "couponReservations",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    couponId: bigint("couponId", { mode: "number" })
      .notNull()
      .references(() => coupons.id),
    programId: bigint("programId", { mode: "number" })
      .notNull()
      .references(() => couponPrograms.id),
    onlineOrderId: bigint("onlineOrderId", { mode: "number" })
      .notNull()
      .references(() => onlineOrders.id, { onDelete: "cascade" }),
    customerId: bigint("customerId", { mode: "number" })
      .notNull()
      .references(() => customers.id),
    branchId: bigint("branchId", { mode: "number" })
      .notNull()
      .references(() => branches.id),
    discountAmount: decimal("discountAmount", { precision: 15, scale: 2 })
      .notNull(),
    status: mysqlEnum("status", [
      "ACTIVE",
      "REDEEMED",
      "RELEASED",
    ])
      .default("ACTIVE")
      .notNull(),
    // null بعد CONFIRMED: التأكيد حوّل الحجز المؤقت إلى وعدٍ يبقى حتى الإرسال أو الإلغاء.
    expiresAt: timestamp("expiresAt", { fsp: 3 }),
    reservedAt: timestamp("reservedAt", { fsp: 3 }).defaultNow().notNull(),
    redeemedAt: timestamp("redeemedAt", { fsp: 3 }),
    releasedAt: timestamp("releasedAt", { fsp: 3 }),
    releaseReason: varchar("releaseReason", { length: 120 }),
  },
  (table) => ({
    orderUq: unique("uq_coupon_reservation_order").on(table.onlineOrderId),
    couponStatusIdx: index("idx_coupon_reservation_coupon_status").on(
      table.couponId,
      table.status,
      table.expiresAt,
    ),
    programCustomerStatusIdx: index("idx_coupon_reservation_program_customer_status").on(
      table.programId,
      table.customerId,
      table.status,
      table.expiresAt,
    ),
  }),
);

export type CouponReservation = typeof couponReservations.$inferSelect;

export type OnlineOrderCustomizationSnapshot = {
  templateId: number;
  kind: "PRINT" | "GIFT" | "GENERAL";
  title: string;
  values: Array<{
    fieldKey: string;
    label: string;
    value: string;
    displayValue: string;
  }>;
  unitPriceDelta: string;
  logoAssetKey?: string;
  previewAssetKey?: string;
};

export const onlineOrderItems = mysqlTable(
  "onlineOrderItems",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    onlineOrderId: bigint("onlineOrderId", { mode: "number" })
      .notNull()
      .references(() => onlineOrders.id, { onDelete: "cascade" }),
    variantId: bigint("variantId", { mode: "number" })
      .notNull()
      .references(() => productVariants.id),
    productUnitId: bigint("productUnitId", { mode: "number" }).references(
      () => productUnits.id,
    ),
    quantity: decimal("quantity", { precision: 15, scale: 3 }).notNull(),
    baseQuantity: int("baseQuantity").notNull(),
    unitPrice: decimal("unitPrice", { precision: 15, scale: 2 }).notNull(),
    total: decimal("total", { precision: 15, scale: 2 }).notNull(),
    /** لقطة إنتاج ثابتة؛ لا تتغيّر إذا عدّل المدير قالب المنتج لاحقاً. */
    customizationSnapshot: json("customizationSnapshot").$type<OnlineOrderCustomizationSnapshot | null>(),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  (table) => ({
    orderIdx: index("idx_ooi_order").on(table.onlineOrderId),
  }),
);

export type OnlineOrderItem = typeof onlineOrderItems.$inferSelect;

export type InsertOnlineOrderItem = typeof onlineOrderItems.$inferInsert;

/**
 * طلب عرض سعر من المتجر: استفسار مبيعات فقط، لا يحجز مخزوناً ولا يثبت سعراً ولا يصدر فاتورة.
 * يحوّله الموظف بعد المراجعة إلى quotations الرسمي المستقل عندما يتفق مع العميل.
 */
export const storefrontQuoteRequests = mysqlTable(
  "storefrontQuoteRequests",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    requestNumber: varchar("requestNumber", { length: 50 }).notNull(),
    branchId: bigint("branchId", { mode: "number" })
      .notNull()
      .references(() => branches.id),
    customerId: bigint("customerId", { mode: "number" }).references(
      () => customers.id,
      { onDelete: "set null" },
    ),
    requestType: mysqlEnum("requestType", [
      "BULK",
      "CUSTOM_PRINT",
      "BUSINESS",
      "GENERAL",
    ]).notNull(),
    status: mysqlEnum("status", [
      "PENDING",
      "CONTACTED",
      "QUOTED",
      "CLOSED",
      "CANCELLED",
    ])
      .default("PENDING")
      .notNull(),
    companyName: varchar("companyName", { length: 255 }),
    governorate: varchar("governorate", { length: 40 }),
    contactPreference: mysqlEnum("contactPreference", [
      "PHONE",
      "WHATSAPP",
    ])
      .default("WHATSAPP")
      .notNull(),
    customerNote: text("customerNote").notNull(),
    staffNote: text("staffNote"),
    /** العرض الرسمي الصادر بعد مراجعة الموظف؛ الطلب نفسه لا يحمل سعراً أو أثراً مالياً. */
    officialQuotationId: bigint("officialQuotationId", { mode: "number" }).references(
      () => quotations.id,
    ),
    clientRequestId: varchar("clientRequestId", { length: 80 }),
    // صلاحية ضيف قصيرة العمر لتتبع طلب العرض من دون جعل رقم SRQ قابلاً للاستكشاف.
    guestTrackingPublicId: char("guestTrackingPublicId", { length: 32 }),
    guestTrackingTokenHash: char("guestTrackingTokenHash", { length: 64 }),
    guestTrackingExpiresAt: timestamp("guestTrackingExpiresAt"),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  (table) => ({
    requestNumberUq: unique("uq_store_quote_request_number").on(
      table.requestNumber,
    ),
    branchStatusCreatedIdx: index("idx_store_quote_request_branch_status_created").on(
      table.branchId,
      table.status,
      table.createdAt,
    ),
    customerCreatedIdx: index("idx_store_quote_request_customer_created").on(
      table.customerId,
      table.createdAt,
    ),
    officialQuotationUq: unique("uq_store_quote_request_official_quotation").on(
      table.officialQuotationId,
    ),
    clientRequestUq: unique("uq_store_quote_request_client_request").on(
      table.clientRequestId,
    ),
    guestTrackingPublicIdUq: unique("uq_store_quote_request_guest_tracking_public_id").on(
      table.guestTrackingPublicId,
    ),
    guestTrackingTokenHashUq: unique("uq_store_quote_request_guest_tracking_hash").on(
      table.guestTrackingTokenHash,
    ),
  }),
);

export type StorefrontQuoteRequest = typeof storefrontQuoteRequests.$inferSelect;

export type InsertStorefrontQuoteRequest =
  typeof storefrontQuoteRequests.$inferInsert;

/** لقطة طلب العميل حتى لو تغيّر الكتالوج أو حُذفت وحدة البيع لاحقاً. */
export const storefrontQuoteRequestItems = mysqlTable(
  "storefrontQuoteRequestItems",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    quoteRequestId: bigint("quoteRequestId", { mode: "number" }).notNull(),
    productUnitId: bigint("productUnitId", { mode: "number" }),
    productName: varchar("productName", { length: 255 }).notNull(),
    variantLabel: varchar("variantLabel", { length: 255 }),
    unitName: varchar("unitName", { length: 40 }).notNull(),
    quantity: int("quantity").notNull(),
    baseQuantity: int("baseQuantity").notNull(),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  (table) => ({
    requestIdx: index("idx_store_quote_request_item_request").on(
      table.quoteRequestId,
    ),
    requestFk: foreignKey({
      columns: [table.quoteRequestId],
      foreignColumns: [storefrontQuoteRequests.id],
      name: "fk_store_quote_request_item_request",
    }).onDelete("cascade"),
  }),
);

export type StorefrontQuoteRequestItem =
  typeof storefrontQuoteRequestItems.$inferSelect;

export type InsertStorefrontQuoteRequestItem =
  typeof storefrontQuoteRequestItems.$inferInsert;

/** مراجعة المنتج من عميل استلم طلباً يحتويه؛ تبقى معلّقة إلى اعتماد المتجر. */
export const storefrontProductReviews = mysqlTable(
  "storefrontProductReviews",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    productId: bigint("productId", { mode: "number" }).notNull().references(() => products.id, { onDelete: "cascade" }),
    customerId: bigint("customerId", { mode: "number" }).references(() => customers.id, { onDelete: "cascade" }),
    onlineOrderId: bigint("onlineOrderId", { mode: "number" }).references(() => onlineOrders.id, { onDelete: "cascade" }),
    reviewerName: varchar("reviewerName", { length: 255 }),
    reviewerPhone: varchar("reviewerPhone", { length: 32 }),
    rating: int("rating").notNull(),
    comment: varchar("comment", { length: 1000 }).notNull(),
    status: mysqlEnum("status", ["PENDING", "APPROVED", "REJECTED"]).default("PENDING").notNull(),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    moderatedAt: timestamp("moderatedAt"),
  },
  (table) => ({
    productStatusCreatedIdx: index("idx_storefront_review_product_status_created").on(table.productId, table.status, table.createdAt),
    customerIdx: index("idx_storefront_review_customer").on(table.customerId),
    orderProductUq: unique("uq_storefront_review_order_product").on(table.onlineOrderId, table.productId),
  }),
);

export type StorefrontProductReview = typeof storefrontProductReviews.$inferSelect;

export type InsertStorefrontProductReview = typeof storefrontProductReviews.$inferInsert;

/** رابط عام عابر لقائمة رغبات. لا يحمل أي بيانات عميل ويحتفظ بمعرّفات منتجات فقط. */
export const storefrontWishlistShares = mysqlTable(
  "storefrontWishlistShares",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    /** 144-bit URL-safe server token؛ لا يشتق من العميل ولا من أرقام المنتجات. */
    token: varchar("token", { length: 32 }).notNull(),
    productIds: json("productIds").$type<number[]>().notNull(),
    expiresAt: timestamp("expiresAt").notNull(),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  (table) => ({
    tokenUq: unique("uq_storefront_wishlist_share_token").on(table.token),
    expiryIdx: index("idx_storefront_wishlist_share_expiry").on(table.expiresAt),
  }),
);

export type StorefrontWishlistShare = typeof storefrontWishlistShares.$inferSelect;

export type InsertStorefrontWishlistShare = typeof storefrontWishlistShares.$inferInsert;

/** رابط عام عابر للسلة؛ يحفظ معرفات وحدات البيع والكميات فقط ويُعاد تسعيره عند الفتح. */
export const storefrontCartShares = mysqlTable(
  "storefrontCartShares",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    token: varchar("token", { length: 32 }).notNull(),
    lines: json("lines").$type<Array<{ productId: number; productUnitId: number; quantity: number }>>().notNull(),
    expiresAt: timestamp("expiresAt").notNull(),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  (table) => ({
    tokenUq: unique("uq_storefront_cart_share_token").on(table.token),
    expiryIdx: index("idx_storefront_cart_share_expiry").on(table.expiresAt),
  }),
);

export type StorefrontCartShare = typeof storefrontCartShares.$inferSelect;

export type InsertStorefrontCartShare = typeof storefrontCartShares.$inferInsert;

/** طلبات حذف حساب المتجر عبر الويب العام (/legal/delete-account) — تحفظ تجزئة الهاتف فقط بلا كشف وجود الحساب. */
export const storefrontAccountDeletionRequests = mysqlTable(
  "storefrontAccountDeletionRequests",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    requestNumber: varchar("requestNumber", { length: 40 }).notNull(),
    phoneHash: varchar("phoneHash", { length: 64 }).notNull(),
    customerId: bigint("customerId", { mode: "number" }),
    reason: varchar("reason", { length: 500 }),
    status: mysqlEnum("status", ["PENDING_REVIEW", "COMPLETED", "REJECTED"])
      .default("PENDING_REVIEW")
      .notNull(),
    retentionUntil: timestamp("retentionUntil").notNull(),
    requestedIpHash: varchar("requestedIpHash", { length: 64 }),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    processedAt: timestamp("processedAt"),
  },
  (table) => ({
    requestNumberUq: unique("uq_sf_acct_del_req_num").on(table.requestNumber),
    phoneHashIdx: index("idx_sf_acct_del_phone_hash").on(
      table.phoneHash,
      table.createdAt,
    ),
    statusCreatedIdx: index("idx_sf_acct_del_status").on(
      table.status,
      table.createdAt,
    ),
    customerIdx: index("idx_sf_acct_del_customer").on(table.customerId),
    customerFk: foreignKey({
      columns: [table.customerId],
      foreignColumns: [customers.id],
      name: "fk_sf_acct_del_customer",
    }).onDelete("set null"),
  }),
);

export type StorefrontAccountDeletionRequest =
  typeof storefrontAccountDeletionRequests.$inferSelect;

export type InsertStorefrontAccountDeletionRequest =
  typeof storefrontAccountDeletionRequests.$inferInsert;

/** أصول تخصيص طلبات المتجر (شعار/معاينة) المرفوعة إلى المخزن الخاص قبل إرفاقها بالطلب. */
export const storefrontCustomizationAssets = mysqlTable(
  "storefrontCustomizationAssets",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    assetKey: varchar("assetKey", { length: 255 }).notNull(),
    sha256: char("sha256", { length: 64 }).notNull(),
    mimeType: mysqlEnum("mimeType", [
      "image/png",
      "image/jpeg",
      "image/webp",
    ]).notNull(),
    byteLength: int("byteLength").notNull(),
    kind: mysqlEnum("kind", ["LOGO", "PREVIEW"]).notNull(),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    expiresAt: timestamp("expiresAt"),
  },
  (table) => ({
    assetKeyUq: unique("uq_sf_custom_asset_key").on(table.assetKey),
    sha256KindIdx: index("idx_sf_custom_asset_sha_kind").on(
      table.sha256,
      table.kind,
    ),
    expiresAtIdx: index("idx_sf_custom_asset_expires").on(table.expiresAt),
  }),
);

export type StorefrontCustomizationAsset =
  typeof storefrontCustomizationAssets.$inferSelect;

export type InsertStorefrontCustomizationAsset =
  typeof storefrontCustomizationAssets.$inferInsert;

// ═══════════════════════ إدارة المتجر (لوحة hPanel): بنرات + إعدادات ═══════════════════════
/**
 * storeBanners — بنرات ترويجية **يديرها الموظف** من لوحة المتجر (عنوان/وصف/صورة/زرّ/ترتيب/نافذة
 * تاريخ). مستقلّة عن بنرات «عروض اليوم» المشتقّة تلقائياً من promotions (تُعرَض بجانبها في المتجر).
 * الصورة data-URL مضغوط في mediumtext (نمط productImages.url). branchId=null ⇒ كل الفروع.
 */
export const storeBanners = mysqlTable(
  "storeBanners",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    title: varchar("title", { length: 255 }).notNull(),
    subtitle: varchar("subtitle", { length: 500 }),
    imageUrl: mediumtext("imageUrl"),
    images: json("images"),
    /** نسخة هاتف اختيارية؛ تمنع إجبار تصميم سطح المكتب على مساحة الهاتف. */
    mobileImageUrl: mediumtext("mobileImageUrl"),
    /**
     * SMART_CROP للصور الفوتوغرافية، PRESERVE_FULL للتصاميم التي تحتوي نصاً داخل الصورة
     * (الأصل كامل فوق خلفية ممتدة)، وLAYERED للحملات التي يركب فيها النص من الحقول.
     */
    renderMode: mysqlEnum("renderMode", [
      "SMART_CROP",
      "PRESERVE_FULL",
      "LAYERED",
    ])
      .default("PRESERVE_FULL")
      .notNull(),
    focusX: int("focusX").default(50).notNull(),
    focusY: int("focusY").default(50).notNull(),
    ctaLabel: varchar("ctaLabel", { length: 120 }),
    ctaUrl: varchar("ctaUrl", { length: 500 }),
    // موضع البنر في المتجر (هجرة 0074): HERO كاروسيل أعلى المتجر (الافتراضي = سلوك ما قبل العمود)،
    // SIDE بنر طولي بجوانب الشاشات العريضة، INLINE فاصل عرضي بين صفوف المنتجات.
    placement: mysqlEnum("placement", ["HERO", "SIDE", "INLINE"])
      .default("HERO")
      .notNull(),
    sortOrder: int("sortOrder").default(0).notNull(),
    isActive: boolean("isActive").default(true).notNull(),
    effectiveFrom: date("effectiveFrom", { mode: "string" }),
    effectiveTo: date("effectiveTo", { mode: "string" }),
    branchId: bigint("branchId", { mode: "number" }).references(
      () => branches.id,
    ),
    createdBy: int("createdBy").references(() => users.id),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  (t) => ({
    activeSortIdx: index("idx_banner_active_sort").on(t.isActive, t.sortOrder),
    branchIdx: index("idx_banner_branch").on(t.branchId),
  }),
);

export type StoreBanner = typeof storeBanners.$inferSelect;

export type InsertStoreBanner = typeof storeBanners.$inferInsert;

/** مؤشرات يومية مجمّعة للبنرات؛ لا تحتفظ بأي معرّف زائر أو بيانات شخصية. */
export const storeBannerDailyMetrics = mysqlTable(
  "storeBannerDailyMetrics",
  {
    bannerId: bigint("bannerId", { mode: "number" })
      .notNull()
      .references(() => storeBanners.id, { onDelete: "cascade" }),
    metricDate: date("metricDate", { mode: "string" }).notNull(),
    placement: mysqlEnum("placement", ["HERO", "SIDE", "INLINE"]).notNull(),
    impressions: int("impressions").default(0).notNull(),
    clicks: int("clicks").default(0).notNull(),
  },
  (t) => ({
    pk: primaryKey({
      columns: [t.bannerId, t.metricDate, t.placement],
      name: "pk_banner_daily_metric",
    }),
    dateIdx: index("idx_banner_metric_date").on(t.metricDate),
  }),
);

/**
 * قمع تحويل المتجر اليومي. لا يخزّن أي معرّف زائر أو عنوان أو بيانات عميل؛
 * إنه عداد عمل تشغيلي لكل فرع/يوم فقط، كي لا تتحول التحليلات التسويقية إلى
 * سجل تصفح فردي.
 */
export const storeConversionDailyMetrics = mysqlTable(
  "storeConversionDailyMetrics",
  {
    branchId: bigint("branchId", { mode: "number" })
      .notNull()
      .references(() => branches.id, { onDelete: "cascade" }),
    metricDate: date("metricDate", { mode: "string" }).notNull(),
    productViews: int("productViews").default(0).notNull(),
    cartAdds: int("cartAdds").default(0).notNull(),
    checkoutStarts: int("checkoutStarts").default(0).notNull(),
    completedOrders: int("completedOrders").default(0).notNull(),
  },
  (t) => ({
    pk: primaryKey({
      columns: [t.branchId, t.metricDate],
      name: "pk_store_conversion_daily",
    }),
    dateIdx: index("idx_store_conversion_date").on(t.metricDate),
  }),
);

export type StoreConversionDailyMetric =
  typeof storeConversionDailyMetrics.$inferSelect;

/** نقرات «قد يعجبك أيضاً» اليومية؛ عداد مجهّل للمنتج المقترح دون معرّف زائر أو جلسة. */
export const storeRecommendationDailyMetrics = mysqlTable(
  "storeRecommendationDailyMetrics",
  {
    // ٢٤/٨: أزلنا `.references()` inline — أسماء FK التلقائيّة كانت تُتوَّج بـ
    // `storeRecommendationDailyMetrics_recommendedProductId_products_id_fk` (٦٥ حرفاً)،
    // فيرفضها MySQL 8.4 بحدّ الـ٦٤. نستعمل `foreignKey({ name })` أدناه بأسماءٍ صريحة قصيرة.
    branchId: bigint("branchId", { mode: "number" }).notNull(),
    metricDate: date("metricDate", { mode: "string" }).notNull(),
    sourceProductId: bigint("sourceProductId", { mode: "number" }).notNull(),
    recommendedProductId: bigint("recommendedProductId", { mode: "number" }).notNull(),
    clicks: int("clicks").default(0).notNull(),
  },
  (t) => ({
    pk: primaryKey({
      columns: [t.branchId, t.metricDate, t.sourceProductId, t.recommendedProductId],
      name: "pk_store_recommendation_daily",
    }),
    dateIdx: index("idx_store_recommendation_metric_date").on(t.metricDate),
    recommendedIdx: index("idx_store_recommendation_product").on(t.recommendedProductId, t.metricDate),
    // أسماءٌ صريحة ≤٦٤ حرفاً — تُلبّي حدّ MySQL 8.4 على أسماء المُعرِّفات.
    branchFk: foreignKey({
      columns: [t.branchId],
      foreignColumns: [branches.id],
      name: "fk_srdm_branch",
    }).onDelete("cascade"),
    sourceFk: foreignKey({
      columns: [t.sourceProductId],
      foreignColumns: [products.id],
      name: "fk_srdm_source_product",
    }).onDelete("cascade"),
    recommendedFk: foreignKey({
      columns: [t.recommendedProductId],
      foreignColumns: [products.id],
      name: "fk_srdm_recommended_product",
    }).onDelete("cascade"),
  }),
);

export type StoreRecommendationDailyMetric = typeof storeRecommendationDailyMetrics.$inferSelect;

/** إعدادات المتجر (صفّ مفرد، نمط taxSettings): فتح/إغلاق المتجر، شريط إعلان، رقم واتساب. */
export const storeSettings = mysqlTable(
  "storeSettings",
  {
    id: int("id").autoincrement().primaryKey(),
    isOpen: boolean("isOpen").default(true).notNull(),
    announcement: varchar("announcement", { length: 500 }),
    whatsappNumber: varchar("whatsappNumber", { length: 20 }),
    /**
     * الفرع التشغيلي الوحيد للمتجر العام. لا يجوز استنتاجه من فرع المستخدم أو من رقم 1؛
     * كل الكتالوج والطلب ولوحة الإدارة يعيد قراءة هذا المرجع الصريح.
     * يبقى nullable لتسمح الهجرة بقاعدة جديدة قبل seed، لكن فتح المتجر يُرفض خادمياً بلا قيمة.
     */
    fulfillmentBranchId: bigint("fulfillmentBranchId", {
      mode: "number",
    }).references(() => branches.id, { onDelete: "restrict" }),
    // عتبة التوصيل المجاني (AOV): إن بلغ المجموع الفرعي هذا الحدّ ⇒ أجرة توصيل صفر. null/0 = معطّل.
    freeShippingThreshold: decimal("freeShippingThreshold", {
      precision: 15,
      scale: 2,
    }),
    // عتبة التوصيل المجاني لباقي المحافظات: إن بلغ المجموع الفرعي هذا الحدّ ⇒ أجرة توصيل صفر. null/0 = معطّل.
    freeShippingThresholdGovernorates: decimal(
      "freeShippingThresholdGovernorates",
      {
        precision: 15,
        scale: 2,
      },
    ),
    // إعدادات التشكيلات التحريرية الذكية (JSON string: نمط العمل AUTO/CUSTOM + أي تخصيصات إدارية)
    thematicCollectionsConfig: text("thematicCollectionsConfig"),
    updatedBy: int("updatedBy").references(() => users.id),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  (table) => ({
    fulfillmentBranchIdx: index("idx_store_settings_fulfillment_branch").on(
      table.fulfillmentBranchId,
    ),
  }),
);

export type StoreSettings = typeof storeSettings.$inferSelect;

export type InsertStoreSettings = typeof storeSettings.$inferInsert;

/* ============================ صَندوق الوارد المُوحَّد — قَنوات + محادثات + رَسائل (شَريحة #5) ============================
 *
 * المَنطق: كل قَناة (WhatsApp/Instagram/متجر/هاتف/حُضوري) تَصبّ في «محادثة» واحدة لِلعَميل.
 * المُحادثة = مَوضوع مفتوح بَين خِدمة العُملاء وزَبون عبر قَناة مُحدَّدة. تَجمع رَسائل IN (مِن العَميل)
 * و OUT (مِن مُوظَّفنا). تَدخل بَطريقَين:
 *
 *   ١) Webhook مِن مَنصّة القَناة (WhatsApp Business API/Instagram Graph/متجر) ⇒ يَكتب رِسالة IN جَديدة
 *      أو يُحدّث محادثة قائمة (مُطابقة بـchannel + channelHandle).
 *   ٢) إدخال يَدوي مِن مُوظَّف (اتصال هاتفي/حُضوري/مَلاحظات) ⇒ نَفس الجَدول، direction=IN/OUT/NOTE.
 *
 * الرَبط بِأَوامر الشَغل: محادثة قَد تُرتبط بِأَمر شَغل لِتَتبّع تَفاصيل العَمل تَحتها. مَن يَفتح مُحادثة
 * عَميل في الاستقبال ويَختار «أمر شَغل» ⇒ نُسجّل linkedWorkOrderId.
 */

/** المحادثات — مَوضوع مفتوح مع عَميل عبر قَناة. */
export const conversations = mysqlTable(
  "conversations",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    branchId: bigint("branchId", { mode: "number" })
      .notNull()
      .references(() => branches.id),
    channel: mysqlEnum("convChannel", [
      "WHATSAPP",
      "INSTAGRAM",
      "TIKTOK",
      "STORE",
      "PHONE",
      "WALK_IN",
      "OTHER",
    ]).notNull(),
    // مُعَرّف العَميل على القَناة الأَصلية (رَقم هاتف لِواتساب، username لانستغرام، ...).
    // فَريد لكل (channel + branch) لِمَنع تَكرار المحادثة لنفس الزَبون.
    channelHandle: varchar("channelHandle", { length: 120 }).notNull(),
    // رَبط للسجلّ العميل في نِظامنا (إن وُجد) — قد يَكون null لِرسالة أَولى مِن مَجهول.
    customerId: bigint("customerId", { mode: "number" }).references(
      () => customers.id,
    ),
    // اسم مَعروض (مُلتَقَط مِن منصّة القَناة لو لم نَعرفه بَعد).
    displayName: varchar("displayName", { length: 200 }),
    // أَمر شَغل مَربوط (لو الزَبون يَسأل عن أمر جاري) — اِختياري.
    linkedWorkOrderId: bigint("linkedWorkOrderId", {
      mode: "number",
    }).references(() => workOrders.id),
    // عَدّاد غَير مَقروء + آخِر رِسالة لِفَرز الـinbox بِسُرعة بَلا scan رَسائل.
    unreadCount: int("unreadCount").default(0).notNull(),
    lastMessageAt: timestamp("lastMessageAt"),
    lastMessagePreview: varchar("lastMessagePreview", { length: 280 }),
    // OPEN = نَشِط، ARCHIVED = مُؤرشَف يَدوياً، CLOSED = بَعد تَسليم أَمر شَغل.
    status: mysqlEnum("convStatus", ["OPEN", "ARCHIVED", "CLOSED"])
      .default("OPEN")
      .notNull(),
    // مُوظَّف مُسنَد لِلمُحادثة — اِختياري (نَمط 0106، مركز واتساب الأعمال).
    assignedTo: int("assignedTo").references(() => users.id),
    // آخِر رِسالة IN وَاردة مِن العَميل — مِرساة حِساب نافِذة الرَدّ الحُرّ ٢٤ ساعة (WhatsApp Cloud API).
    lastInboundAt: timestamp("lastInboundAt"),
    // معرّف تكامل واتساب الذي استقبل آخر رسالة IN (يضمن توجيه ردود صندوق الوارد والنافذة المجانية على نفس الرقم).
    lastInboundIntegrationId: bigint("lastInboundIntegrationId", { mode: "number" }),
    // رَبط اِختياري بِمورّد (مُحادثات B2B مع مورّدين عبر نَفس صَندوق الوارِد).
    supplierId: bigint("supplierId", { mode: "number" }).references(
      () => suppliers.id,
    ),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  (t) => ({
    branchIdx: index("idx_conv_branch").on(
      t.branchId,
      t.status,
      t.lastMessageAt,
    ),
    customerIdx: index("idx_conv_customer").on(t.customerId),
    // مُحادثة فَريدة لكل (قَناة + handle + فَرع) ⇒ webhook مُكَرّر لا يُكرّر السجلّ.
    chHandleUq: unique("uq_conv_channel_handle").on(
      t.channel,
      t.channelHandle,
      t.branchId,
    ),
  }),
);

export type Conversation = typeof conversations.$inferSelect;

export type InsertConversation = typeof conversations.$inferInsert;

/** رَسائل المحادثة — IN مِن الزَبون، OUT مِن مُوظَّفنا، NOTE مُلاحظة داخِلية. */
export const conversationMessages = mysqlTable(
  "conversationMessages",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    conversationId: bigint("conversationId", { mode: "number" })
      .notNull()
      .references(() => conversations.id, { onDelete: "cascade" }),
    direction: mysqlEnum("msgDirection", ["IN", "OUT", "NOTE"]).notNull(),
    // النَصّ الكامل (TEXT لاستيعاب رَسائل طَويلة + لو رَسالة مَيديا فقط = caption).
    body: text("body"),
    // URL لمَلف الوسائط (صورة/صوت/PDF) — لو الرَسالة وَسائط.
    mediaUrl: text("mediaUrl"),
    mediaType: varchar("mediaType", { length: 40 }), // image/jpeg، application/pdf، audio/ogg، ...
    // مُعَرّف الرَسالة عند المُزوّد (لـwebhook dedup + إعادة الإرسال بَدل تَكرار).
    externalId: varchar("externalId", { length: 200 }),
    // مَن أَرسل OUT/NOTE — null لِـIN (مِن الزَبون).
    authorUserId: int("authorUserId").references(() => users.id),
    // حالة التَوصيل لِـOUT (لِواتساب: sent/delivered/read).
    deliveryStatus: mysqlEnum("msgDelivery", [
      "PENDING",
      "SENT",
      "DELIVERED",
      "READ",
      "FAILED",
    ]),
    // خَتم زَمني مِن Meta نَفسها (قد يَختلف عَن createdAt بِبُرهة الشَبكة) — نَمط 0106.
    waTimestamp: timestamp("waTimestamp"),
    // آخِر تَحديث لِـdeliveryStatus (مِن أَحداث statuses[] في الـwebhook).
    statusUpdatedAt: timestamp("statusUpdatedAt"),
    // كود خَطأ Meta عِند FAILED (مِثلاً 131047 = اِنتهاء نافِذة الرَدّ الحُرّ).
    errorCode: varchar("errorCode", { length: 20 }),
    // اِسم القالب المُعتمَد لَو الرِسالة مِن نَوع TEMPLATE.
    templateName: varchar("templateName", { length: 128 }),
    // مَصدر الرِسالة: API (نِظامنا) أَو PHONE_APP (تَطبيق واتساب الأَعمال على الهاتِف مُباشرةً) أَو SYSTEM.
    origin: mysqlEnum("origin", ["API", "PHONE_APP", "SYSTEM"]),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  (t) => ({
    convIdx: index("idx_msg_conv").on(t.conversationId, t.createdAt),
    // مُعَرّف خارِجي فَريد لِمَنع كَتابة مُكَرَّرة عند webhook retries.
    externalUq: unique("uq_msg_external").on(t.externalId),
  }),
);

export type ConversationMessage = typeof conversationMessages.$inferSelect;

export type InsertConversationMessage =
  typeof conversationMessages.$inferInsert;

/* ============================ تَكاملات القَنوات الخارِجية (شَريحة #6) ============================
 *
 * المَنطق: بَدل تَخزين secrets في .env (يَلزم SSH للسيرفر عند كل تَغيير)، نُخَزّنها مُشَفَّرة في DB.
 * المُفتاح الرَئيسي وَحده في .env كـ INTEGRATIONS_ENCRYPTION_KEY (32 bytes hex/base64).
 *
 * التَشفير: AES-256-GCM (مَع 12-byte IV عَشوائي لكل قِيمة + 16-byte auth tag) ⇒
 *   مَلف backup مَكشوف بَلا المُفتاح = صَفر مَعلومات (semantic security).
 *
 * RBAC: adminProcedure فَقط — لا الكاشير ولا المُدير يَرى/يُعَدّل tokens.
 * Audit: كل upsert/delete/decrypt-for-use يُكتَب في auditLogs.
 * Multi-branch: مُفتاح فَريد (branchId, channel) ⇒ WhatsApp مُختلف لكل فَرع.
 */

export const channelIntegrations = mysqlTable(
  "channelIntegrations",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    branchId: bigint("branchId", { mode: "number" })
      .notNull()
      .references(() => branches.id),
    channel: mysqlEnum("intChannel", [
      "WHATSAPP",
      "INSTAGRAM",
      "STORE",
    ]).notNull(),
    // دور الرقم على الفرع — يدعم رقمين مستقلين لواتساب (STORE_OPS + FEEDBACK_FINANCE) مع توافق DEFAULT.
    channelSlot: mysqlEnum("channelSlot", [
      "DEFAULT",
      "STORE_OPS",
      "FEEDBACK_FINANCE",
    ])
      .default("DEFAULT")
      .notNull(),
    // مَعلومات عامة (بَلا تَشفير، آمنة لِلعَرض).
    displayName: varchar("displayName", { length: 120 }),
    // phoneNumberId لِـWhatsApp (مَعلومة، ليست secret).
    phoneNumberId: varchar("phoneNumberId", { length: 80 }),
    // verifyToken لِـMeta webhook handshake — مُشَفَّر.
    encryptedVerifyToken: text("encryptedVerifyToken"),
    // appSecret لِـHMAC verify لِـwebhooks — مُشَفَّر.
    encryptedAppSecret: text("encryptedAppSecret"),
    // accessToken لإرسال رَسائل OUT (WhatsApp Cloud API) — مُشَفَّر.
    encryptedAccessToken: text("encryptedAccessToken"),
    // حالة الاتصال — يُحدّث عبر زر «تَحقّق».
    status: mysqlEnum("intStatus", ["PENDING", "ACTIVE", "FAILED", "DISABLED"])
      .default("PENDING")
      .notNull(),
    lastVerifiedAt: timestamp("lastVerifiedAt"),
    // نَتيجة آخر تَحقّق (إن فَشل): سَبب مَقروء لِلعَرض في الشاشة.
    lastError: varchar("lastError", { length: 500 }),
    // مُعرّف حِساب واتساب الأَعمال (WABA ID) — لِـWhatsApp Cloud API فَقط.
    wabaId: varchar("wabaId", { length: 80 }),
    // قاعِدة API مُخصَّصة (حِيادية المُزوّد) — NULL = graph.facebook.com الاِفتراضي.
    apiBaseUrl: varchar("apiBaseUrl", { length: 160 }),
    updatedBy: int("updatedBy").references(() => users.id),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  (t) => ({
    // دور قناة واحد لكل (فرع × قناة × دور) — يسمح برقَمَي واتساب مستقلين على نفس الفرع.
    branchChannelSlotUq: unique("uq_int_branch_channel_slot").on(
      t.branchId,
      t.channel,
      t.channelSlot,
    ),
    phoneNumberIdx: index("idx_int_phone_number").on(t.phoneNumberId),
    statusIdx: index("idx_int_status").on(t.status),
  }),
);

export type ChannelIntegration = typeof channelIntegrations.$inferSelect;

export type InsertChannelIntegration = typeof channelIntegrations.$inferInsert;

/* ============================ مَركز واتساب الأَعمال — نَواة Cloud API (شَريحة #١، 0106) ============================
 *
 * المَنطق: طابور إرسال صادِر واحِد (waOutbox) بِـidempotency (dedupeKey) + إعادة مُحاولة (attempts/
 * nextAttemptAt) + جَدوَلة/حَملات مُستقبَلية (campaignId/taskId رَوابط مَنطقية فَقط — الجَدولان
 * مَحجوزان لِشَرائح S2/S5 لاحِقاً، بِلا FK فِعلي حَتى تُنشآ). waMedia يَحفظ وَسائط الرَسائل (base64)
 * بَعد جَلبٍ مُؤجَّل (رَوابط Graph تَنتهي صَلاحيتها بِسُرعة). waWebhookEvents سِجلّ خام تَسلسلي
 * لِأَحداث الـwebhook الوارِدة (تَشخيص/إعادة مُعالَجة عِند الفَشل).
 */

/** طابور الإرسال الصادِر لِواتساب (وَ لاحِقاً قَنوات أُخرى) — مَصدر الحَقيقة الوَحيد لِلإرسال. */
export const waOutbox = mysqlTable(
  "waOutbox",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    branchId: bigint("branchId", { mode: "number" }).notNull(),
    // معرّف التكامل المثبّت وقت الإدراج (يدعم تعدد الأرقام للفرع الواحد؛ NULL = اختيار افتراضي).
    integrationId: bigint("integrationId", { mode: "number" }),
    // مُعَرّف idempotency — يَمنع إرسالاً مُزدَوجاً لِنَفس الحَدث (إعادة مُحاولة/طَلب مُكَرَّر).
    dedupeKey: varchar("dedupeKey", { length: 190 }).notNull(),
    conversationId: bigint("conversationId", { mode: "number" }),
    toPhoneE164: varchar("toPhoneE164", { length: 20 }),
    // لقطة منطقية (بلا FK عمداً) لتطبيق إلغاء الموافقة عند التسليم؛ حذف العميل يجب أن يُلغي الصف
    // لا أن يمحو الهوية بـSET NULL فيتعذّر على العامل معرفة أن مصدر الرسالة لم يعد موجوداً.
    customerId: bigint("customerId", { mode: "number" }),
    // SESSION_TEXT = رَدّ حُرّ ضِمن نافِذة ٢٤ساعة، TEMPLATE = قالِب مُعتمَد، MEDIA = إرسال وَسائط،
    // MEDIA_FETCH = جَلب مُؤجَّل لِوَسائط وارِدة (رَوابط Graph تَنتهي بِسُرعة).
    kind: mysqlEnum("kind", [
      "SESSION_TEXT",
      "TEMPLATE",
      "MEDIA",
      "MEDIA_FETCH",
    ]).notNull(),
    // حُمولة الطَلب الكامِلة (نَصّ/قالِب/وَسائط) — شَكلها يَعتمد على kind.
    payloadJson: json("payloadJson").notNull(),
    templateName: varchar("templateName", { length: 128 }),
    templateLang: varchar("templateLang", { length: 10 }),
    status: mysqlEnum("status", [
      "QUEUED",
      "SENDING",
      "SENT",
      "FAILED",
      "CANCELLED",
      "UNKNOWN",
    ])
      .default("QUEUED")
      .notNull(),
    claimToken: varchar("claimToken", { length: 64 }),
    claimExpiresAt: timestamp("claimExpiresAt"),
    providerAttemptId: varchar("providerAttemptId", { length: 100 }),
    providerStartedAt: timestamp("providerStartedAt"),
    attempts: int("attempts").default(0).notNull(),
    nextAttemptAt: timestamp("nextAttemptAt"),
    lastError: varchar("lastError", { length: 500 }),
    // مُعَرّف الرِسالة عِند Meta بَعد الإرسال (لِمُطابَقة أَحداث statuses[] في الـwebhook).
    wamid: varchar("wamid", { length: 200 }),
    // رَوابط مَنطقية فَقط (بِلا FK) — الجَدولان campaigns/tasks لَم يُنشآ بَعد (S2/S5).
    campaignId: bigint("campaignId", { mode: "number" }),
    taskId: bigint("taskId", { mode: "number" }),
    scheduledAt: timestamp("scheduledAt"),
    createdBy: int("createdBy"),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  (t) => ({
    dedupeUq: unique("uq_wa_outbox_dedupe").on(t.dedupeKey),
    providerAttemptUq: unique("uq_wa_outbox_provider_attempt").on(t.providerAttemptId),
    claimExpiryIdx: index("idx_wa_outbox_claim_expiry").on(t.status, t.claimExpiresAt),
    // الكَنّاس يَنتقي الصُفوف الجاهِزة لِلإرسال/إعادة المُحاولة بِسُرعة (status + وَقت الاِستِحقاق).
    pickIdx: index("idx_wa_outbox_pick").on(t.status, t.nextAttemptAt),
    wamidIdx: index("idx_wa_outbox_wamid").on(t.wamid),
    campaignIdx: index("idx_wa_outbox_campaign").on(t.campaignId, t.status),
    customerStatusIdx: index("idx_wa_outbox_customer_status").on(
      t.customerId,
      t.status,
    ),
  }),
);

export type WaOutbox = typeof waOutbox.$inferSelect;

export type InsertWaOutbox = typeof waOutbox.$inferInsert;

/** وَسائط الرَسائل (وارِدة/صادِرة) — base64 بَعد جَلب مُؤجَّل (رَوابط Graph تَنتهي بِسُرعة). */
export const waMedia = mysqlTable(
  "waMedia",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    messageId: bigint("messageId", { mode: "number" }).notNull(),
    mimeType: varchar("mimeType", { length: 80 }).notNull(),
    bytesBase64: mediumtext("bytesBase64").notNull(),
    sizeBytes: int("sizeBytes").notNull(),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  (t) => ({
    // وَسائط فَريدة لِكُل رِسالة — لا تَكرار لِنَفس messageId.
    messageUq: unique("uq_wa_media_message").on(t.messageId),
  }),
);

export type WaMedia = typeof waMedia.$inferSelect;

export type InsertWaMedia = typeof waMedia.$inferInsert;

/** سِجلّ خام تَسلسلي لِأَحداث الـwebhook الوارِدة (تَشخيص/إعادة مُعالَجة عِند الفَشل). */
export const waWebhookEvents = mysqlTable(
  "waWebhookEvents",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    channel: varchar("channel", { length: 20 }).notNull(),
    integrationId: bigint("integrationId", { mode: "number" }),
    payloadJson: json("payloadJson").notNull(),
    status: mysqlEnum("status", ["PENDING", "PROCESSED", "FAILED"])
      .default("PENDING")
      .notNull(),
    attempts: int("attempts").default(0).notNull(),
    lastError: varchar("lastError", { length: 500 }),
    receivedAt: timestamp("receivedAt").defaultNow().notNull(),
    processedAt: timestamp("processedAt"),
  },
  (t) => ({
    pickIdx: index("idx_wa_events_pick").on(t.status, t.receivedAt),
  }),
);

export type WaWebhookEvent = typeof waWebhookEvents.$inferSelect;

export type InsertWaWebhookEvent = typeof waWebhookEvents.$inferInsert;

/** قاعِدة تَصنيف تِلقائي بِكَلِمة مِفتاحية لِفَرز رَسائل واتساب الوارِدة إِلى نَوع مَهمّة — عامّة
 *  (branchId=NULL) أَو خاصّة بِفَرع، بِتَرتيب أَولوية تَطبيق (priority الأَصغَر يُطَبَّق أَوّلاً). */
export const waKeywordRules = mysqlTable(
  "waKeywordRules",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    branchId: bigint("branchId", { mode: "number" }).references(
      () => branches.id,
    ),
    pattern: varchar("pattern", { length: 190 }).notNull(),
    matchKind: mysqlEnum("matchKind", [
      "SERVICE_REQUEST",
      "SUPPORT",
      "INQUIRY",
      "FOLLOW_UP",
      "INTERNAL",
    ]).notNull(),
    serviceTypeId: bigint("serviceTypeId", { mode: "number" }).references(
      () => serviceTypes.id,
    ),
    priority: int("priority").default(0).notNull(),
    isActive: boolean("isActive").default(true).notNull(),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  (t) => ({
    activeIdx: index("idx_wa_kw_active").on(t.isActive, t.priority),
  }),
);

export type WaKeywordRule = typeof waKeywordRules.$inferSelect;

export type InsertWaKeywordRule = typeof waKeywordRules.$inferInsert;

/** إِعدادات مَركَز واتساب الأَعمال (صَفّ singleton id=1، نَمَط openingModeSettings): وَضع الفَرز
 *  (تِلقائي كامِل/كَلِمات مِفتاحية فَقط/يَدَوي)، رُدود الترحيب/خارِج الدَوام، مَفاتيح أَتمَتة لِكُل
 *  تَدَفُّق عَلى حِدة (كُلّها مُعَطَّلة اِفتِراضياً)، ومِفتاح إِيقاف طارِئ (killSwitch) يوقِف كُل إِرسال آلي. */
export const waHubSettings = mysqlTable("waHubSettings", {
  id: int("id").autoincrement().primaryKey(),
  triageMode: mysqlEnum("triageMode", ["AUTO_ALL", "KEYWORD_ONLY", "MANUAL"])
    .default("AUTO_ALL")
    .notNull(),
  autoTaskEnabled: boolean("autoTaskEnabled").default(true).notNull(),
  businessHoursJson: json("businessHoursJson"),
  afterHoursReply: text("afterHoursReply"),
  welcomeReply: text("welcomeReply"),
  throttlePerMinute: int("throttlePerMinute").default(10).notNull(),
  optOutKeywords: text("optOutKeywords"),
  campaignApprovalThreshold: int("campaignApprovalThreshold")
    .default(500)
    .notNull(),
  // ── مَفاتيح أَتمَتة لِكُل تَدَفُّق عَلى حِدة — كُلّها مُعَطَّلة اِفتِراضياً (صِفر أَثَر رَجعيّ) ──
  autoReplyAfterHours: boolean("autoReplyAfterHours").default(false).notNull(),
  autoReplyWelcome: boolean("autoReplyWelcome").default(false).notNull(),
  flowArReminder: boolean("flowArReminder").default(false).notNull(),
  flowOrderReady: boolean("flowOrderReady").default(false).notNull(),
  flowPurchaseThanks: boolean("flowPurchaseThanks").default(false).notNull(),
  flowConsignmentWithdraw: boolean("flowConsignmentWithdraw")
    .default(false)
    .notNull(),
  flowReservationNearExpiry: boolean("flowReservationNearExpiry")
    .default(false)
    .notNull(),
  csatOnResolve: boolean("csatOnResolve").default(false).notNull(),
  flowStoreOrderReceived: boolean("flowStoreOrderReceived").default(false).notNull(),
  flowStoreOrderConfirmed: boolean("flowStoreOrderConfirmed").default(false).notNull(),
  flowPostDeliveryFeedback: boolean("flowPostDeliveryFeedback").default(false).notNull(),
  feedbackIncludeDirectPosSales: boolean("feedbackIncludeDirectPosSales").default(false).notNull(),
  feedbackDelayHours: int("feedbackDelayHours").default(24).notNull(),
  feedbackCooldownDays: int("feedbackCooldownDays").default(14).notNull(),
  feedbackQuietHoursEnabled: boolean("feedbackQuietHoursEnabled").default(true).notNull(),
  feedbackHappyThankYouReply: text("feedbackHappyThankYouReply"),
  googleReviewUrl: varchar("googleReviewUrl", { length: 500 }),
  feedbackIncludeStoreLink: boolean("feedbackIncludeStoreLink").default(true).notNull(),
  killSwitch: boolean("killSwitch").default(false).notNull(),
  updatedBy: int("updatedBy").references(() => users.id),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
  updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
});

export type WaHubSettings = typeof waHubSettings.$inferSelect;

export type InsertWaHubSettings = typeof waHubSettings.$inferInsert;

/** تتبّع استبيان رضا العميل بعد الاستلام (24 ساعة) — يمنع التكرار ويربط التقييم السريع بالملاحظة الحرة. */
export const waFeedbackFollowups = mysqlTable(
  "waFeedbackFollowups",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    branchId: bigint("branchId", { mode: "number" }).notNull(),
    integrationId: bigint("integrationId", { mode: "number" }),
    customerId: bigint("customerId", { mode: "number" }),
    conversationId: bigint("conversationId", { mode: "number" }),
    outboxId: bigint("outboxId", { mode: "number" }),
    sourceType: mysqlEnum("sourceType", [
      "ONLINE_ORDER",
      "WORK_ORDER",
      "SALE_INVOICE",
    ]).notNull(),
    sourceId: bigint("sourceId", { mode: "number" }).notNull(),
    sourceReference: varchar("sourceReference", { length: 64 }).notNull(),
    deliveryMode: mysqlEnum("deliveryMode", [
      "COURIER",
      "DIRECT_PICKUP",
      "POS_DIRECT",
    ]).notNull(),
    toPhoneE164: varchar("toPhoneE164", { length: 20 }).notNull(),
    status: mysqlEnum("status", [
      "SCHEDULED",
      "SENT",
      "RATED",
      "COMPLETED",
      "CANCELLED",
      "EXPIRED",
    ])
      .default("SCHEDULED")
      .notNull(),
    rating: int("rating"),
    feedbackId: bigint("feedbackId", { mode: "number" }),
    alertSent: boolean("alertSent").default(false).notNull(),
    scheduledAt: timestamp("scheduledAt").notNull(),
    ratedAt: timestamp("ratedAt"),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  (t) => ({
    sourceUq: unique("uq_wa_fb_source").on(t.sourceType, t.sourceId),
    phoneStatusIdx: index("idx_wa_fb_phone_status").on(
      t.toPhoneE164,
      t.status,
      t.updatedAt,
    ),
    customerCreatedIdx: index("idx_wa_fb_customer_created").on(
      t.customerId,
      t.createdAt,
    ),
    outboxIdx: index("idx_wa_fb_outbox").on(t.outboxId),
  }),
);

export type WaFeedbackFollowup = typeof waFeedbackFollowups.$inferSelect;

export type InsertWaFeedbackFollowup = typeof waFeedbackFollowups.$inferInsert;

/* ============================ قوالب Meta — مركز واتساب الأعمال (S4، هجرة 0109) ============================
 *
 * المَنطق: القوالب المُعتمَدة عِند Meta هي الوَسيلة الوَحيدة لِلإرسال خارِج نافِذة ٢٤ ساعة (تَذكيرات
 * آجِلة/إشعارات جاهِزية/حَملات — templateService.syncTemplatesFromGraph تَسحَبها دَورياً عَبر
 * GET /{wabaId}/message_templates وتُخَزّنها هُنا). name+language مُميَّزان عَلى مُستَوى WABA (وَثيقة
 * Meta) ⇒ UNIQUE مُرَكَّب. bodyText/variableCount مُستَخرَجان مِن componentsJson (type=BODY) وَقت
 * المُزامَنة — عَرض/تَعبِئة سَريعة بِلا تَفكيك JSON في كل اِستِهلاك. branchId=NULL = قالِب عامّ (الحالة
 * الغالِبة — القَوالِب على مُستَوى WABA لا الفَرع).
 */
export const waTemplates = mysqlTable(
  "waTemplates",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    branchId: bigint("branchId", { mode: "number" }).references(
      () => branches.id,
    ),
    name: varchar("name", { length: 128 }).notNull(),
    language: varchar("language", { length: 10 }).default("ar").notNull(),
    category: mysqlEnum("category", ["MARKETING", "UTILITY", "AUTHENTICATION"])
      .default("UTILITY")
      .notNull(),
    templateStatus: mysqlEnum("templateStatus", [
      "PENDING",
      "APPROVED",
      "REJECTED",
      "PAUSED",
      "DISABLED",
    ])
      .default("PENDING")
      .notNull(),
    bodyText: text("bodyText"),
    componentsJson: json("componentsJson"),
    variableCount: int("variableCount").default(0).notNull(),
    qualityScore: varchar("qualityScore", { length: 20 }),
    syncedAt: timestamp("syncedAt"),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  (t) => ({
    nameLangUq: unique("uq_wa_template_name_lang").on(t.name, t.language),
    statusIdx: index("idx_wa_template_status").on(t.templateStatus),
  }),
);

export type WaTemplate = typeof waTemplates.$inferSelect;

export type InsertWaTemplate = typeof waTemplates.$inferInsert;

/** أجهزة عملاء متجر العملاء: رمز Expo Push مشفر، ومعرّفه التجزئي فقط للفهرسة ومنع التكرار. لا يرتبط
 * برقم هاتف؛ الربط الاختياري بالعميل يتم بعد تحقق Firebase في طبقة هوية منفصلة. */
export const storefrontPushDevices = mysqlTable(
  "storefrontPushDevices",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    customerId: bigint("customerId", { mode: "number" }).references(
      () => customers.id,
      { onDelete: "set null" },
    ),
    tokenHash: char("tokenHash", { length: 64 }).notNull().unique(),
    tokenCiphertext: text("tokenCiphertext").notNull(),
    platform: mysqlEnum("platform", ["IOS", "ANDROID"]).notNull(),
    appVersion: varchar("appVersion", { length: 64 }).notNull(),
    marketingOptIn: boolean("marketingOptIn").notNull().default(false),
    transactionalOptIn: boolean("transactionalOptIn").notNull().default(true),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    lastSeenAt: timestamp("lastSeenAt").defaultNow().notNull(),
    revokedAt: timestamp("revokedAt"),
  },
  (table) => ({
    activeMarketingIdx: index("idx_storefront_push_active_marketing").on(
      table.marketingOptIn,
      table.revokedAt,
    ),
    customerActiveIdx: index("idx_storefront_push_customer").on(
      table.customerId,
      table.revokedAt,
    ),
  }),
);

export type StorefrontPushDevice = typeof storefrontPushDevices.$inferSelect;

/** حملة متجر تمر بمسار مسودة ← اعتماد ← جدولة، ولا تخرج إلى صندوق التسليم قبل اعتمادها. */
export const storefrontPushCampaigns = mysqlTable(
  "storefrontPushCampaigns",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    /** مفتاح ثابت للأحداث التشغيلية الموجّهة (حالة طلب مثلاً). حملات الإدارة تتركه NULL. */
    eventKey: varchar("eventKey", { length: 190 }).unique(),
    name: varchar("name", { length: 160 }).notNull(),
    kind: mysqlEnum("kind", ["MARKETING", "TRANSACTIONAL"])
      .notNull()
      .default("MARKETING"),
    status: mysqlEnum("status", [
      "DRAFT",
      "APPROVED",
      "SCHEDULED",
      "RUNNING",
      "COMPLETED",
      "CANCELLED",
    ])
      .notNull()
      .default("DRAFT"),
    title: varchar("title", { length: 80 }).notNull(),
    body: varchar("body", { length: 180 }).notNull(),
    destination: varchar("destination", { length: 180 }).notNull(),
    throttlePerMinute: int("throttlePerMinute").notNull().default(120),
    scheduledAt: timestamp("scheduledAt"),
    approvedBy: int("approvedBy").references(() => users.id, {
      onDelete: "set null",
    }),
    createdBy: int("createdBy").references(() => users.id, {
      onDelete: "set null",
    }),
    launchedAt: timestamp("launchedAt"),
    completedAt: timestamp("completedAt"),
    recipientCount: int("recipientCount").notNull().default(0),
    sentCount: int("sentCount").notNull().default(0),
    openedCount: int("openedCount").notNull().default(0),
    clickedCount: int("clickedCount").notNull().default(0),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  (table) => ({
    dueIdx: index("idx_storefront_push_campaign_due").on(
      table.status,
      table.scheduledAt,
    ),
  }),
);

export type StorefrontPushCampaign =
  typeof storefrontPushCampaigns.$inferSelect;

/** صندوق تسليم منفصل لكل جهاز، يعيد المحاولة بتراجع محدود ويحفظ الفتح والنقر من دون تخزين محتوى حساس. */
export const storefrontPushDeliveries = mysqlTable(
  "storefrontPushDeliveries",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    campaignId: bigint("campaignId", { mode: "number" }).notNull(),
    deviceId: bigint("deviceId", { mode: "number" }).notNull(),
    status: mysqlEnum("status", [
      "PENDING",
      "PROCESSING",
      "RETRY",
      "SENT",
      "GONE",
      "FAILED",
    ])
      .notNull()
      .default("PENDING"),
    attemptCount: tinyint("attemptCount").notNull().default(0),
    availableAt: timestamp("availableAt").defaultNow().notNull(),
    lockedAt: timestamp("lockedAt"),
    providerTicketId: varchar("providerTicketId", { length: 255 }),
    errorCode: varchar("errorCode", { length: 64 }),
    sentAt: timestamp("sentAt"),
    openedAt: timestamp("openedAt"),
    clickedAt: timestamp("clickedAt"),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  (table) => ({
    campaignDeviceUnique: unique("uq_storefront_push_delivery").on(
      table.campaignId,
      table.deviceId,
    ),
    dueIdx: index("idx_storefront_push_delivery_due").on(
      table.status,
      table.availableAt,
    ),
    campaignFk: foreignKey({
      columns: [table.campaignId],
      foreignColumns: [storefrontPushCampaigns.id],
      name: "fk_storefront_push_delivery_campaign",
    }).onDelete("cascade"),
    deviceFk: foreignKey({
      columns: [table.deviceId],
      foreignColumns: [storefrontPushDevices.id],
      name: "fk_storefront_push_delivery_device",
    }).onDelete("cascade"),
  }),
);

export type StorefrontPushDelivery =
  typeof storefrontPushDeliveries.$inferSelect;

/* ============================ البث التسويقي — واتساب (S5، هجرة 0110) ============================
 *
 * قناة تنفيذ مراسلة جماعية فوق عالم `crmCampaigns` القائم (`crmCampaignId` رابط اختياري للعزو
 * التقريري فقط — لا تكرار لآلة حالات الحملات). الشريحة (`segmentJson`) تُبنى وقت الإنشاء/الإطلاق
 * عبر باني RFM حيّ (`server/services/whatsapp/segmentService.ts`) على customers/invoices —
 * تُخزَّن كلقطة معايير لا نتائج (النتائج الفعلية = صفوف `waBroadcastRecipients` وقت التقطير، T5.2).
 * القالب (`templateId`) يُشترَط من فئة MARKETING ومُعتمَداً فعلياً عند Meta (`waTemplates`).
 * `audienceCount`/`costEstimate` لقطة وقت الإنشاء تُعاد حسابها حيّاً عند الإطلاق (قد تكون تغيّرت).
 * اعتماد ثانٍ إلزامي (Maker-Checker) فوق عتبة حجم الجمهور (`waHubSettings.campaignApprovalThreshold`)
 * — بلا استثناء لـadmin (قرار مالك موثَّق، خلافاً لنمط السندات المعتاد SOD-04).
 */
export const waBroadcasts = mysqlTable(
  "waBroadcasts",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    // NULL = كل الفروع (بثّ عامّ — محصور بالأدمن فعلياً في الخدمة، نمط crmCampaigns.branchId).
    branchId: bigint("branchId", { mode: "number" }).references(
      () => branches.id,
    ),
    crmCampaignId: bigint("crmCampaignId", { mode: "number" }).references(
      () => crmCampaigns.id,
    ),
    name: varchar("name", { length: 160 }).notNull(),
    templateId: bigint("templateId", { mode: "number" })
      .notNull()
      .references(() => waTemplates.id),
    templateLang: varchar("templateLang", { length: 10 })
      .default("ar")
      .notNull(),
    // تعيين متغيّرات القالب لحقول العميل: {"1": "name", "2": "currentBalance", ...}.
    varsMapJson: json("varsMapJson"),
    // معايير باني الشرائح (SegmentCriteria) — لقطة معايير لا نتائج؛ يُعاد حلّها حيّاً وقت الإطلاق.
    segmentJson: json("segmentJson").notNull(),
    broadcastStatus: mysqlEnum("broadcastStatus", [
      "DRAFT",
      "PENDING_APPROVAL",
      "APPROVED",
      "RUNNING",
      "PAUSED",
      "COMPLETED",
      "CANCELLED",
    ])
      .default("DRAFT")
      .notNull(),
    audienceCount: int("audienceCount").default(0).notNull(),
    costEstimate: decimal("costEstimate", { precision: 15, scale: 2 })
      .default("0")
      .notNull(),
    throttlePerMinute: int("throttlePerMinute").default(10).notNull(),
    scheduledAt: timestamp("scheduledAt"),
    pausedReason: varchar("pausedReason", { length: 200 }),
    createdBy: int("createdBy").references(() => users.id),
    approvedBy: int("approvedBy").references(() => users.id),
    startedAt: timestamp("startedAt"),
    completedAt: timestamp("completedAt"),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  (t) => ({
    statusIdx: index("idx_wa_broadcast_status").on(t.broadcastStatus),
  }),
);

export type WaBroadcast = typeof waBroadcasts.$inferSelect;

export type InsertWaBroadcast = typeof waBroadcasts.$inferInsert;

/** صفٌّ لكل مستلم — يُدرَج كسولاً دفعة-دفعة وقت التقطير (T5.2)، لا عند الإنشاء/الإطلاق. */
export const waBroadcastRecipients = mysqlTable(
  "waBroadcastRecipients",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    broadcastId: bigint("broadcastId", { mode: "number" })
      .notNull()
      .references(() => waBroadcasts.id, { onDelete: "cascade" }),
    customerId: bigint("customerId", { mode: "number" }).references(
      () => customers.id,
    ),
    phoneE164: varchar("phoneE164", { length: 20 }).notNull(),
    recipientStatus: mysqlEnum("recipientStatus", [
      "PENDING",
      "QUEUED",
      "SENT",
      "DELIVERED",
      "READ",
      "FAILED",
      "SKIPPED_OPTOUT",
      "UNKNOWN",
      "CANCELLED",
    ])
      .default("PENDING")
      .notNull(),
    outboxId: bigint("outboxId", { mode: "number" }),
    wamid: varchar("wamid", { length: 200 }),
    errorCode: varchar("errorCode", { length: 20 }),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  (t) => ({
    // مستلم مكرّر في نفس الحملة (نفس الهاتف) — يمنع إدراجاً مزدوجاً لدفعة التقطير idempotent.
    recipientUq: unique("uq_wa_broadcast_recipient").on(
      t.broadcastId,
      t.phoneE164,
    ),
    pickIdx: index("idx_wa_broadcast_recip_pick").on(
      t.broadcastId,
      t.recipientStatus,
    ),
  }),
);

export type WaBroadcastRecipient = typeof waBroadcastRecipients.$inferSelect;

export type InsertWaBroadcastRecipient =
  typeof waBroadcastRecipients.$inferInsert;

// ============================================================
// منظومة الهدايا/المجانيات (٢٧/٧/٢٦، هجرة 0116) — الوارد (IN: صفر تكلفة، تخفيف WAVG، بلا دين مورّد)
// + الصادر (OUT: قيد GIFT_OUT، revenue=0 profit=-cost، بلا invoiceId، حوكمة SOD فوق العتبة).
// جدول واحد بعمود `direction` يخدم الاتجاهين (نمط receipts.direction).
// ============================================================

// حملات الهدايا (G-م٧، هجرة 0119): تصنيف + ميزانيّة اختياريّة تُفرَض بقفل تسلسليّ عند كل هدية صادرة مرتبطة.
// تُعرَّف قبل giftVouchers (التي تشير إليها) — نمط الإحالة الخلفية المُثبَت في هذا الملف.
export const giftCampaigns = mysqlTable(
  "giftCampaigns",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    name: varchar("name", { length: 120 }).notNull(),
    reason: varchar("reason", { length: 255 }),
    startDate: date("startDate"),
    endDate: date("endDate"),
    budgetCost: decimal("budgetCost", { precision: 15, scale: 2 }),
    status: mysqlEnum("status", ["ACTIVE", "CLOSED"])
      .default("ACTIVE")
      .notNull(),
    createdBy: int("createdBy")
      .notNull()
      .references(() => users.id),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  (t) => ({
    uqName: unique("uq_gift_campaign_name").on(t.name),
  }),
);

export type GiftCampaign = typeof giftCampaigns.$inferSelect;

export type InsertGiftCampaign = typeof giftCampaigns.$inferInsert;

export const giftVouchers = mysqlTable(
  "giftVouchers",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    giftNumber: varchar("giftNumber", { length: 32 }).notNull(),
    direction: mysqlEnum("direction", ["OUT", "IN"]).notNull(),
    branchId: bigint("branchId", { mode: "number" })
      .notNull()
      .references(() => branches.id),
    // العميل (للصادر) / المورّد (للوارد) — أحدهما حسب الاتجاه.
    customerId: bigint("customerId", { mode: "number" }).references(
      () => customers.id,
    ),
    supplierId: bigint("supplierId", { mode: "number" }).references(
      () => suppliers.id,
    ),
    // ربط حملة تسويقية اختياريّ (G-م٧، هجرة 0119) — للصادر دلالياً؛ ميزانيّة الحملة تُفرَض بقفل تسلسليّ.
    campaignId: bigint("campaignId", { mode: "number" }).references(
      () => giftCampaigns.id,
    ),
    giftType: varchar("giftType", { length: 32 }),
    reason: varchar("reason", { length: 255 }),
    // قابل للبيع؟ الوارد للاستخدام الداخلي/العيّنة = false (مؤجَّل التنفيذ لـ G-م١ب — يبقى العمود للتوسعة).
    sellable: boolean("sellable").default(true).notNull(),
    supplierRef: varchar("supplierRef", { length: 64 }),
    estimatedValue: decimal("estimatedValue", { precision: 15, scale: 2 }),
    status: mysqlEnum("status", [
      "DRAFT",
      "PENDING_APPROVAL",
      "APPROVED",
      "DELIVERED",
      "CANCELLED",
      "REVERSED",
    ])
      .default("DRAFT")
      .notNull(),
    totalCost: decimal("totalCost", { precision: 15, scale: 2 })
      .default("0")
      .notNull(),
    notes: varchar("notes", { length: 500 }),
    signatureHash: varchar("signatureHash", { length: 128 }),
    createdBy: int("createdBy")
      .notNull()
      .references(() => users.id),
    approvedBy: int("approvedBy").references(() => users.id),
    approvedAt: timestamp("approvedAt"),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  (t) => ({
    uqNumber: unique("uq_gift_number").on(t.giftNumber),
    dirBranchStatusIdx: index("idx_gift_dir_branch_status").on(
      t.direction,
      t.branchId,
      t.status,
    ),
    customerIdx: index("idx_gift_customer").on(t.customerId),
    supplierIdx: index("idx_gift_supplier").on(t.supplierId),
    createdIdx: index("idx_gift_created").on(t.createdAt),
    campaignIdx: index("idx_gift_campaign").on(t.campaignId),
  }),
);

export type GiftVoucher = typeof giftVouchers.$inferSelect;

export type InsertGiftVoucher = typeof giftVouchers.$inferInsert;

export const giftVoucherLines = mysqlTable(
  "giftVoucherLines",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    giftVoucherId: bigint("giftVoucherId", { mode: "number" })
      .notNull()
      .references(() => giftVouchers.id),
    variantId: bigint("variantId", { mode: "number" })
      .notNull()
      .references(() => productVariants.id),
    productUnitId: bigint("productUnitId", { mode: "number" })
      .notNull()
      .references(() => productUnits.id),
    // الكمية بالوحدة المختارة + الكمية بوحدة الأساس (baseQuantity = quantity × conversionFactor).
    quantity: decimal("quantity", { precision: 15, scale: 4 }).notNull(),
    baseQuantity: int("baseQuantity").notNull(),
    // لقطة تكلفة الوحدة وقت العملية (للصادر: WAVG وقت الإخراج؛ للوارد: 0).
    unitCostSnapshot: decimal("unitCostSnapshot", { precision: 15, scale: 2 })
      .default("0")
      .notNull(),
    lineCost: decimal("lineCost", { precision: 15, scale: 2 })
      .default("0")
      .notNull(),
    // سعر البيع المرجعيّ (عرضيّ للصادر — «قيمة الهدية» على الإيصال).
    refSalePrice: decimal("refSalePrice", { precision: 15, scale: 2 }),
  },
  (t) => ({
    voucherIdx: index("idx_giftline_voucher").on(t.giftVoucherId),
    variantIdx: index("idx_giftline_variant").on(t.variantId),
  }),
);

export type GiftVoucherLine = typeof giftVoucherLines.$inferSelect;

export type InsertGiftVoucherLine = typeof giftVoucherLines.$inferInsert;

/* ============================ مسار المبيعات والعمليات الحرجة (0311–0313) ============================ */

export const salesLeads = mysqlTable(
  "salesLeads",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    leadNumber: varchar("leadNumber", { length: 50 }).notNull(),
    branchId: bigint("branchId", { mode: "number" }).notNull().references(() => branches.id),
    source: mysqlEnum("source", ["WALK_IN", "PHONE", "WHATSAPP", "INSTAGRAM", "FACEBOOK", "WEBSITE", "REFERRAL", "CAMPAIGN", "OTHER"]).notNull(),
    contactName: varchar("contactName", { length: 255 }).notNull(),
    companyName: varchar("companyName", { length: 255 }),
    phone: varchar("phone", { length: 20 }),
    email: varchar("email", { length: 320 }),
    customerId: bigint("customerId", { mode: "number" }).references(() => customers.id),
    ownerId: int("ownerId").notNull().references(() => users.id),
    nextFollowUpAt: timestamp("nextFollowUpAt"),
    status: mysqlEnum("status", ["NEW", "CONTACTED", "QUALIFIED", "DISQUALIFIED", "CONVERTED"]).default("NEW").notNull(),
    lastReason: varchar("lastReason", { length: 500 }),
    version: int("version").default(1).notNull(),
    createKey: varchar("createKey", { length: 120 }).notNull(),
    createHash: char("createHash", { length: 64 }).notNull(),
    createdBy: int("createdBy").notNull().references(() => users.id),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  (t) => ({
    numberUq: unique("uq_sales_lead_number").on(t.leadNumber),
    createKeyUq: unique("uq_sales_lead_create_key").on(t.createKey),
    branchStatusIdx: index("idx_sales_lead_branch_status").on(t.branchId, t.status),
    ownerFollowupIdx: index("idx_sales_lead_owner_followup").on(t.ownerId, t.nextFollowUpAt),
    customerIdx: index("idx_sales_lead_customer").on(t.customerId),
    versionCheck: check("chk_sales_lead_version", sql`${t.version} > 0`),
    contactCheck: check("chk_sales_lead_contact", sql`CHAR_LENGTH(TRIM(${t.contactName})) > 0`),
    disqualifiedReasonCheck: check("chk_sales_lead_disqualified_reason", sql`${t.status} <> 'DISQUALIFIED' OR ${t.lastReason} IS NOT NULL`),
  }),
);

export type SalesLead = typeof salesLeads.$inferSelect;

export type InsertSalesLead = typeof salesLeads.$inferInsert;

export const salesLeadEvents = mysqlTable(
  "salesLeadEvents",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    eventKey: varchar("eventKey", { length: 120 }).notNull(),
    leadId: bigint("leadId", { mode: "number" }).notNull().references(() => salesLeads.id),
    branchId: bigint("branchId", { mode: "number" }).notNull().references(() => branches.id),
    eventType: mysqlEnum("eventType", ["CREATED", "UPDATED", "STATUS_CHANGED", "CONVERTED"]).notNull(),
    fromStatus: mysqlEnum("fromStatus", ["NEW", "CONTACTED", "QUALIFIED", "DISQUALIFIED", "CONVERTED"]),
    toStatus: mysqlEnum("toStatus", ["NEW", "CONTACTED", "QUALIFIED", "DISQUALIFIED", "CONVERTED"]),
    baseVersion: int("baseVersion").notNull(),
    resultVersion: int("resultVersion").notNull(),
    reason: varchar("reason", { length: 500 }).notNull(),
    payload: json("payload").notNull(),
    payloadHash: char("payloadHash", { length: 64 }).notNull(),
    actorUserId: int("actorUserId").notNull().references(() => users.id),
    occurredAt: timestamp("occurredAt").defaultNow().notNull(),
  },
  (t) => ({
    eventKeyUq: unique("uq_sales_lead_event_key").on(t.eventKey),
    leadTimeIdx: index("idx_sales_lead_event_lead_time").on(t.leadId, t.occurredAt),
    branchTimeIdx: index("idx_sales_lead_event_branch_time").on(t.branchId, t.occurredAt),
    versionsCheck: check("chk_sales_lead_event_versions", sql`${t.baseVersion} > 0 AND ${t.resultVersion} >= ${t.baseVersion}`),
  }),
);

export type SalesLeadEvent = typeof salesLeadEvents.$inferSelect;

export type InsertSalesLeadEvent = typeof salesLeadEvents.$inferInsert;

export const salesOpportunities = mysqlTable(
  "salesOpportunities",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    opportunityNumber: varchar("opportunityNumber", { length: 50 }).notNull(),
    branchId: bigint("branchId", { mode: "number" }).notNull().references(() => branches.id),
    leadId: bigint("leadId", { mode: "number" }).references(() => salesLeads.id),
    customerId: bigint("customerId", { mode: "number" }).references(() => customers.id),
    ownerId: int("ownerId").notNull().references(() => users.id),
    title: varchar("title", { length: 255 }).notNull(),
    stage: mysqlEnum("stage", ["DISCOVERY", "PROPOSAL", "NEGOTIATION", "WON", "LOST"]).default("DISCOVERY").notNull(),
    expectedValue: decimal("expectedValue", { precision: 15, scale: 2 }).notNull(),
    probability: decimal("probability", { precision: 5, scale: 2 }).notNull(),
    expectedCloseDate: date("expectedCloseDate", { mode: "string" }).notNull(),
    quotationId: bigint("quotationId", { mode: "number" }).references(() => quotations.id),
    invoiceId: bigint("invoiceId", { mode: "number" }).references(() => invoices.id),
    lastReason: varchar("lastReason", { length: 500 }),
    version: int("version").default(1).notNull(),
    createKey: varchar("createKey", { length: 120 }).notNull(),
    createHash: char("createHash", { length: 64 }).notNull(),
    createdBy: int("createdBy").notNull().references(() => users.id),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  (t) => ({
    numberUq: unique("uq_sales_opp_number").on(t.opportunityNumber),
    createKeyUq: unique("uq_sales_opp_create_key").on(t.createKey),
    leadUq: unique("uq_sales_opp_lead").on(t.leadId),
    quotationUq: unique("uq_sales_opp_quotation").on(t.quotationId),
    invoiceUq: unique("uq_sales_opp_invoice").on(t.invoiceId),
    branchStageIdx: index("idx_sales_opp_branch_stage").on(t.branchId, t.stage),
    ownerCloseIdx: index("idx_sales_opp_owner_close").on(t.ownerId, t.expectedCloseDate),
    customerIdx: index("idx_sales_opp_customer").on(t.customerId),
    valueProbabilityCheck: check("chk_sales_opp_value_probability", sql`${t.expectedValue} >= 0 AND ${t.probability} >= 0 AND ${t.probability} <= 100`),
    versionCheck: check("chk_sales_opp_version", sql`${t.version} > 0`),
    partyCheck: check("chk_sales_opp_party", sql`${t.leadId} IS NOT NULL OR ${t.customerId} IS NOT NULL`),
    wonInvoiceCheck: check("chk_sales_opp_won_invoice", sql`(${t.stage} = 'WON' AND ${t.invoiceId} IS NOT NULL) OR (${t.stage} <> 'WON' AND ${t.invoiceId} IS NULL)`),
    lostReasonCheck: check("chk_sales_opp_lost_reason", sql`${t.stage} <> 'LOST' OR ${t.lastReason} IS NOT NULL`),
  }),
);

export type SalesOpportunity = typeof salesOpportunities.$inferSelect;

export type InsertSalesOpportunity = typeof salesOpportunities.$inferInsert;

export const salesOpportunityEvents = mysqlTable(
  "salesOpportunityEvents",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    eventKey: varchar("eventKey", { length: 120 }).notNull(),
    opportunityId: bigint("opportunityId", { mode: "number" }).notNull().references(() => salesOpportunities.id),
    branchId: bigint("branchId", { mode: "number" }).notNull().references(() => branches.id),
    eventType: mysqlEnum("eventType", ["CREATED", "UPDATED", "STAGE_CHANGED"]).notNull(),
    fromStage: mysqlEnum("fromStage", ["DISCOVERY", "PROPOSAL", "NEGOTIATION", "WON", "LOST"]),
    toStage: mysqlEnum("toStage", ["DISCOVERY", "PROPOSAL", "NEGOTIATION", "WON", "LOST"]),
    baseVersion: int("baseVersion").notNull(),
    resultVersion: int("resultVersion").notNull(),
    reason: varchar("reason", { length: 500 }).notNull(),
    payload: json("payload").notNull(),
    payloadHash: char("payloadHash", { length: 64 }).notNull(),
    actorUserId: int("actorUserId").notNull().references(() => users.id),
    occurredAt: timestamp("occurredAt").defaultNow().notNull(),
  },
  (t) => ({
    eventKeyUq: unique("uq_sales_opp_event_key").on(t.eventKey),
    opportunityTimeIdx: index("idx_sales_opp_event_opp_time").on(t.opportunityId, t.occurredAt),
    branchTimeIdx: index("idx_sales_opp_event_branch_time").on(t.branchId, t.occurredAt),
    versionsCheck: check("chk_sales_opp_event_versions", sql`${t.baseVersion} > 0 AND ${t.resultVersion} >= ${t.baseVersion}`),
  }),
);

export type SalesOpportunityEvent = typeof salesOpportunityEvents.$inferSelect;

export type InsertSalesOpportunityEvent = typeof salesOpportunityEvents.$inferInsert;
