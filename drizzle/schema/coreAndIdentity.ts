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
import { quantityColumn } from "../quantityColumn";
import type { OperationPolicy } from "../../shared/operationPermissions";

/**
 * ============================================================
 * نظام إدارة الأعمال — الرؤية العربية
 * مخطط قاعدة البيانات (MySQL / Drizzle)
 *
 * مبادئ التصميم:
 *  - تعدّد فروع: المخزون والحركات والمبيعات على مستوى الفرع.
 *  - منتج (أب) → متغيّرات (لون/قياس) → وحدات (قطعة/درزن/كرتون) → أسعار (وحدة×فئة).
 *  - المخزون يُحفظ بالوحدة الأساس على مستوى (متغيّر × فرع).
 *  - دفتر محاسبي مبسّط مترابط تلقائياً.
 *  - أوامر شغل للتخصيص وأشغال المطبعة.
 * ============================================================
 */

/* ============================ المستخدمون والمصادقة ============================ */

export const users = mysqlTable(
  "users",
  {
    id: int("id").autoincrement().primaryKey(),
    openId: varchar("openId", { length: 64 }).notNull().unique(),
    name: text("name"),
    // فريد (UNIQUE) لمنع سباق register المكرّر؛ يبقى nullable على مستوى DB (لمستخدمي
    // النظام/الاختبارات بلا بريد)، ووجوده مفروض في طبقة الخدمة (createUser/updateUser).
    email: varchar("email", { length: 320 }).unique(),
    // اسم المستخدم — معرّف دخول بديل للبريد (فريد، اختياري). يجب أن يملك المستخدم بريداً أو اسم
    // مستخدم على الأقل (مفروض في طبقة الخدمة createUser/updateUser). UNIQUE يسمح بتعدّد NULL.
    username: varchar("username", { length: 64 }).unique(),
    passwordHash: varchar("passwordHash", { length: 255 }),
    phone: varchar("phone", { length: 20 }),
    loginMethod: varchar("loginMethod", { length: 64 }).default("local"),
    // الأدوار — إضافة قيم enum آمنة بلا فقد بيانات (MySQL INSTANT). courier (١٢/٧): مندوب توصيل
    // ذاتي الخدمة (شاشة «توصيلاتي») — هجرة 0068.
    role: mysqlEnum("role", [
      "user",
      "admin",
      "manager",
      "cashier",
      "warehouse",
      "accountant",
      "print_operator",
      "sales_rep",
      "purchasing",
      "auditor",
      "courier",
    ])
      .default("user")
      .notNull(),
    branchId: bigint("branchId", { mode: "number" }),
    isActive: boolean("isActive").default(true),
    /**
     * انتهاء صلاحية الحساب — للحسابات المؤقّتة (مصوّر حملةٍ بلا حساب دائم مثلاً).
     * `null` = حسابٌ دائم بلا انتهاء (كل الحسابات القائمة). يُفرَض **مركزياً في الجلسة**
     * لا في كل شاشة: حسابٌ منتهٍ يسقط من أوّل طلبٍ حتى لو كانت جلسته مفتوحة.
     */
    accessExpiresAt: timestamp("accessExpiresAt"),
    // v3-add-screens: HR + جدول صلاحيات مخصّص. permissionsOverride: JSON ⇒ NULL=اتّبع قالب الدور.
    jobTitle: varchar("jobTitle", { length: 120 }),
    hiredAt: date("hiredAt"),
    permissionsOverride: json("permissionsOverride"),
    atomicPermissions: json("atomicPermissions"),
    operationalCaps: json("operationalCaps"),
    operationPolicy: json("operationPolicy").$type<OperationPolicy>(),
    operationPolicyRevision: int("operationPolicyRevision").default(0).notNull(),
    // دور مخصّص (من جدول roles) — null ⇒ دور مبني (enum أعلاه). عند ضبطه: يُحلّ في context
    // إلى role=baseRole + permissionsOverride مشتقّ من خريطة الدور، فتعمل كل البوّابات بلا تغيير.
    customRoleId: bigint("customRoleId", { mode: "number" }),
    // إلزام تغيير كلمة المرور عند أول دخول (مؤقتة صادرة من مدير).
    mustChangePassword: boolean("mustChangePassword").default(false).notNull(),
    // صلاحية الكلمة المؤقتة — null يعني لا انتهاء (كلمة مرور عادية).
    tempPasswordExpiresAt: timestamp("tempPasswordExpiresAt"),
    // إبطال الجلسات: أي JWT أُصدر قبل هذا الوقت يُرفض (تغيير كلمة مرور/طرد/تغيير دور).
    sessionsValidFrom: timestamp("sessionsValidFrom").defaultNow().notNull(),
    // قفل الحساب ضدّ التخمين (brute-force) — عدّاد الإخفاقات وزمن القفل المؤقّت.
    failedLoginAttempts: int("failedLoginAttempts").default(0).notNull(),
    lockedUntil: timestamp("lockedUntil"),
    // زمن آخر إخفاق — يمنح العدّاد نافذة زمنية (١٥د): إخفاق أقدم من النافذة يبدأ عدّاً
    // جديداً بدل التراكم الأبدي (٤ أخطاء اليوم + خطأ بعد أسبوع كانت = قفل).
    lastFailedLoginAt: timestamp("lastFailedLoginAt"),
    // المصادقة الثنائية TOTP (RFC 6238) — السرّ base32 مشفَّر AES-256-GCM عبر cryptoService
    // (صيغة v1:iv:tag:ct). وجود سرّ مع totpEnabledAt=null ⇒ تسجيل معلّق لم يُؤكَّد برمز بعد
    // (لا يُفرض عند الدخول). totpLastUsedStep = آخر خطوة زمنية قُبل رمزها (منع replay ±1).
    isOwner: boolean("isOwner").default(false).notNull(),
    totpSecretEncrypted: varchar("totpSecretEncrypted", { length: 255 }),
    totpEnabledAt: timestamp("totpEnabledAt"),
    totpLastUsedStep: bigint("totpLastUsedStep", { mode: "number" }),
    // رمز PIN المخصص للاعتماد السريع في نقاط البيع (مشفّر scrypt)
    pinHash: varchar("pinHash", { length: 255 }),
    // رمز باركود شارة الاعتماد للمدير (فريد وقابل للتجديد)
    badgeBarcode: varchar("badgeBarcode", { length: 64 }).unique(),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
    lastSignedIn: timestamp("lastSignedIn").defaultNow().notNull(),
  },
  (table) => ({
    // البريد فريد (UNIQUE) ⇒ يُغني عن idx_user_email ويمنع سباق register المكرّر.
    roleIdx: index("idx_user_role").on(table.role),
  }),
);

export type User = typeof users.$inferSelect;

export type InsertUser = typeof users.$inferInsert;

/**
 * الأدوار المخصّصة (يصنعها المالك) — مرونة في تسمية الأدوار وتحديد صلاحياتها.
 * الأدوار المبنية العشرة تبقى في الكود (shared/permissions.ts) كقوالب ثابتة آمنة؛ هذا الجدول
 * للأدوار الإضافية فقط. `baseRole` = الفئة/المستوى للبوّابات الخشنة (cashier/warehouse/manager…)،
 * و`permissions` = خريطة الوحدات الكاملة للبوّابات الدقيقة. عند الإسناد لمستخدم: users.role=baseRole
 * + users.customRoleId=id، ويُحلّ في context إلى permissionsOverride مشتقّ ⇒ لا تغيير في requireModule.
 */
export const roles = mysqlTable("roles", {
  id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
  key: varchar("key", { length: 64 }).notNull().unique(),
  label: varchar("label", { length: 120 }).notNull(),
  description: text("description"),
  // الفئة الأساسية للبوّابات الخشنة — قيم enum الأدوار نفسها (يجب مطابقة users.role).
  baseRole: mysqlEnum("baseRole", [
    "user",
    "admin",
    "manager",
    "cashier",
    "warehouse",
    "accountant",
    "print_operator",
    "sales_rep",
    "purchasing",
    "auditor",
    "courier",
  ])
    .default("user")
    .notNull(),
  // خريطة الصلاحيات الكاملة {moduleKey: FULL|READ|NONE}.
  permissions: json("permissions").notNull(),
  atomicPermissions: json("atomicPermissions"),
  operationalCaps: json("operationalCaps"),
  operationPolicy: json("operationPolicy").$type<OperationPolicy>(),
  operationPolicyRevision: int("operationPolicyRevision").default(0).notNull(),
  canSeeCost: boolean("canSeeCost").default(false).notNull(),
  isActive: boolean("isActive").default(true).notNull(),
  // RBAC ش٣: الأدوار القياسية المبذورة محميّة من الحذف/تغيير الفئة (قابلة للتحرير المُدقَّق).
  isSystem: boolean("isSystem").default(false).notNull(),
  // تلميح عرض لقسم POS (RETAIL/PRINT_SERVICES/RECEPTION) — الحقيقة مشتقّة من الخريطة (deriveStation).
  station: varchar("station", { length: 20 }),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
  updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
});

export type Role = typeof roles.$inferSelect;

export type InsertRole = typeof roles.$inferInsert;

/**
 * تتبّع الجلسات الفردية (لكل تسجيل دخول) — مكمِّل لا بديل لـ`users.sessionsValidFrom`
 * (الإبطال الجماعي القائم لكل الأجهزة). كل توكن JWT جديد (بعد هذه الميزة) يحمل `sid`
 * يشير لسطرٍ هنا؛ إبطال سطرٍ واحد (`revokedAt`) يطرد ذلك الجهاز تحديداً بلا مسّ البقية.
 * التوكنات الأقدم (بلا `sid`) تستمرّ بالعمل عبر الإبطال الجماعي فقط (بلا صفّ لها هنا —
 * انتقالٌ بلا انحدار، لن تظهر في شاشة العرض حتى يُعاد تسجيل دخولها).
 * شاشة العرض تُصفّي `createdAt >= users.sessionsValidFrom` فتُخفي جلسات ما قبل آخر إبطال
 * جماعي تلقائياً بلا حاجة لكتابة إضافية على مسارات تسجيل الخروج/تغيير كلمة المرور القائمة.
 */
export const userSessions = mysqlTable(
  "userSessions",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    userId: int("userId")
      .notNull()
      .references(() => users.id),
    userAgent: varchar("userAgent", { length: 255 }),
    ipAddress: varchar("ipAddress", { length: 45 }),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    lastSeenAt: timestamp("lastSeenAt").defaultNow().notNull(),
    expiresAt: timestamp("expiresAt").notNull(),
    revokedAt: timestamp("revokedAt"),
  },
  (table) => ({
    userIdx: index("idx_user_sessions_user").on(table.userId),
    activeIdx: index("idx_user_sessions_active").on(
      table.userId,
      table.revokedAt,
      table.expiresAt,
    ),
    // مسحٌ زمنيّ عامّ (غير مقيَّد بمستخدم) يستعمله جسر أجهزة الحضور كل ٣٠ث لاشتقاق عناوين
    // «شبكات العمل» الحيّة؛ الفهارس الأخرى تبدأ بـuserId فلا تخدمه (0171).
    lastSeenIdx: index("idx_user_sessions_last_seen").on(table.lastSeenAt),
  }),
);

export type UserSession = typeof userSessions.$inferSelect;

export type InsertUserSession = typeof userSessions.$inferInsert;

/**
 * رموز إعادة تعيين كلمة المرور التي يصدرها الأدمن للمستخدم. لا يُخزَّن الرمز الخام مطلقاً:
 * `lookupId` معرّف بحث عشوائي غير سري، و`tokenHash` هو SHA-256 للرمز الكامل. يتيح معرّف
 * البحث العثور على الصف وعدّ المحاولات الخاطئة دون البحث بالبريد أو تخزين أي جزء سري.
 */
export const passwordResetTokens = mysqlTable(
  "passwordResetTokens",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    userId: int("userId")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    lookupId: char("lookupId", { length: 16 }).notNull().unique(),
    tokenHash: char("tokenHash", { length: 64 }).notNull().unique(),
    failedAttempts: int("failedAttempts").default(0).notNull(),
    expiresAt: timestamp("expiresAt").notNull(),
    consumedAt: timestamp("consumedAt"),
    invalidatedAt: timestamp("invalidatedAt"),
    createdByUserId: int("createdByUserId").references(() => users.id, {
      onDelete: "set null",
    }),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  (table) => ({
    userActiveIdx: index("idx_password_reset_user_active").on(
      table.userId,
      table.consumedAt,
      table.invalidatedAt,
      table.expiresAt,
    ),
  }),
);

export type PasswordResetToken = typeof passwordResetTokens.$inferSelect;

/**
 * رموز استرداد المصادقة الثنائية — ١٠ رموز أحادية الاستخدام تُعرَض للمستخدم مرّة واحدة
 * عند تفعيل 2FA، وتُخزَّن مُجزّأة scrypt (نفس صيغة server/auth/password.ts). بديل فقدان
 * الهاتف بلا OTP/SMS مكلف: رمزٌ واحد يدخل به المستخدم ثم يُعلَّم usedAt (لا يُعاد استخدامه).
 */
export const userRecoveryCodes = mysqlTable(
  "userRecoveryCodes",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    userId: int("userId")
      .notNull()
      .references(() => users.id),
    codeHash: varchar("codeHash", { length: 255 }).notNull(),
    usedAt: timestamp("usedAt"),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  (table) => ({
    userIdx: index("idx_recovery_codes_user").on(table.userId),
  }),
);

export type UserRecoveryCode = typeof userRecoveryCodes.$inferSelect;

/* ============================ الفروع ============================ */

export const branches = mysqlTable(
  "branches",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    name: varchar("name", { length: 255 }).notNull(),
    code: varchar("code", { length: 30 }).notNull().unique(),
    type: mysqlEnum("branchType", ["MAIN", "SALES"]).default("SALES").notNull(),
    address: text("address"),
    phone: varchar("phone", { length: 20 }),
    isActive: boolean("isActive").default(true),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  (table) => ({
    codeIdx: index("idx_branch_code").on(table.code),
  }),
);

export type Branch = typeof branches.$inferSelect;

export type InsertBranch = typeof branches.$inferInsert;

/* ============================ العملاء والموردون ============================ */

export const customers = mysqlTable(
  "customers",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    name: varchar("name", { length: 255 }).notNull(),
    // v3-add-screens: نخزّن الهاتف بصيغة E.164 الدولية (مثل +9647701234567). 22 محرفاً = ‎+‎ + ١٥ رقماً + هامش.
    phone: varchar("phone", { length: 20 }),
    phone2: varchar("phone2", { length: 20 }),
    phone3: varchar("phone3", { length: 20 }),
    whatsapp: varchar("whatsapp", { length: 20 }),
    address: text("address"),
    city: varchar("city", { length: 100 }),
    district: varchar("district", { length: 100 }),
    customerType: mysqlEnum("customerType", [
      "فرد",
      "تاجر",
      "مؤسسة",
      "شركة",
      "حكومي",
    ]).default("فرد"),
    defaultPriceTier: mysqlEnum("defaultPriceTier", [
      "RETAIL",
      "WHOLESALE",
      "GOVERNMENT",
    ])
      .default("RETAIL")
      .notNull(),
    notes: text("notes"),
    creditLimit: decimal("creditLimit", { precision: 15, scale: 2 }),
    currentBalance: decimal("currentBalance", { precision: 15, scale: 2 })
      .default("0")
      .notNull(),
    // import-integration: المعرّف القديم («الرقم» في ملفات النظام السابق) — مفتاح مطابقة الاستيراد.
    // UNIQUE يسمح بتعدّد NULL ⇒ حارس بنيوي ضدّ ازدواج الطرف برصيد عند استيراد متزامن.
    legacyCode: varchar("legacyCode", { length: 40 }),
    // dup-detect (٦/٧): مفتاح idempotency للإنشاء — UUID من نموذج الإضافة، UNIQUE يمنع صفاً
    // ثانياً عند إعادة الإرسال (نقر مزدوج/إعادة محاولة شبكة). NULL متعدّد للمسارات القديمة. هجرة 0051.
    clientRequestId: varchar("clientRequestId", { length: 64 }),
    isActive: boolean("isActive").default(true),
    // بنك جهات الاتصال (S3، هجرة 0108): موافقة/رفض تسويق واتساب — UNKNOWN افتراضياً حتى تصريح
    // العميل، أو التقاط كلمة إلغاء اشتراك تلقائي من الوارد (waConsentSource='AUTO_KEYWORD')،
    // أو تسجيل يدوي من الموظف لاحقاً.
    waConsent: mysqlEnum("waConsent", ["UNKNOWN", "OPTED_IN", "OPTED_OUT"])
      .default("UNKNOWN")
      .notNull(),
    waConsentAt: timestamp("waConsentAt"),
    waConsentSource: varchar("waConsentSource", { length: 40 }),
    deletedAt: timestamp("deletedAt"),
    retentionUntil: timestamp("retentionUntil"),
    sessionVersion: int("sessionVersion").default(0).notNull(),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
    // توسعة D2 (١/٧): عمود مولَّد STORED بتطبيع عربي، نفس نمط products.searchNorm (هَجرة 0039).
    // drizzle لا يَلمسه (read-only من JS) — مُعرَّف هنا للأنواع فقط.
    searchNorm: varchar("searchNorm", { length: 512 }),
  },
  (table) => ({
    nameIdx: index("idx_customer_name").on(table.name),
    phoneIdx: index("idx_customer_phone").on(table.phone),
    legacyUq: unique("uq_customer_legacy").on(table.legacyCode),
    clientRequestUq: unique("uq_customer_client_request").on(
      table.clientRequestId,
    ),
    // gap-audit low (٥/٧): فهرس يدعم مسار aging المجمَّع بلا فرع (WHERE isActive=TRUE). هجرة 0053.
    activeIdx: index("idx_customer_active").on(table.isActive),
    deletedRetentionIdx: index("idx_customers_deleted_retention").on(
      table.deletedAt,
      table.retentionUntil,
    ),
  }),
);

export type Customer = typeof customers.$inferSelect;

export type InsertCustomer = typeof customers.$inferInsert;

/**
 * ملاحظات متابعة العملاء — سجلّ حرّ (مكالمة/وعد بالدفع/متابعة تسليم) لكل عميل، مع تاريخ
 * متابعة اختياري وحالة إنجاز. ليست جزءاً من الدفتر المالي (لا قيد محاسبي) — أداة عمل يومية
 * لفريق المبيعات/الكاشير. `followUpDate,isResolved` فهرس مركّب يخدم استعلام «تذكيرات اليوم»
 * (كل الفروع، غير مُنجَزة، تاريخ ≤ اليوم) بلا مسح جدولي.
 */
export const customerNotes = mysqlTable(
  "customerNotes",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    customerId: bigint("customerId", { mode: "number" })
      .notNull()
      .references(() => customers.id),
    note: text("note").notNull(),
    followUpDate: date("followUpDate", { mode: "string" }),
    isResolved: boolean("isResolved").default(false).notNull(),
    createdBy: int("createdBy")
      .notNull()
      .references(() => users.id),
    branchId: bigint("branchId", { mode: "number" })
      .notNull()
      .references(() => branches.id),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  (table) => ({
    customerIdx: index("idx_customer_notes_customer").on(table.customerId),
    followUpIdx: index("idx_customer_notes_followup").on(
      table.followUpDate,
      table.isResolved,
    ),
  }),
);

export type CustomerNote = typeof customerNotes.$inferSelect;

export type InsertCustomerNote = typeof customerNotes.$inferInsert;

export const suppliers = mysqlTable(
  "suppliers",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    name: varchar("name", { length: 255 }).notNull(),
    // v3-add-screens: ٣ أرقام دولية، البريد محتفظ به للبيانات التاريخية فقط (لن يُعرض في النموذج).
    phone: varchar("phone", { length: 20 }),
    phone2: varchar("phone2", { length: 20 }),
    phone3: varchar("phone3", { length: 20 }),
    email: varchar("email", { length: 320 }),
    whatsapp: varchar("whatsapp", { length: 20 }),
    address: text("address"),
    city: varchar("city", { length: 100 }),
    taxId: varchar("taxId", { length: 50 }),
    productTypes: text("productTypes"),
    paymentTerms: varchar("paymentTerms", { length: 100 }),
    // v3-add-screens: تصنيف المورّد + مدة التوريد + حد أدنى للطلب + تقييم نجوم 0..5 + IBAN/اسم البنك.
    supplierCategory: varchar("supplierCategory", { length: 40 }),
    leadTimeDays: int("leadTimeDays"),
    minOrderAmount: decimal("minOrderAmount", { precision: 15, scale: 2 }),
    // 0018: DB-level CHECK (rating BETWEEN 0 AND 5، يسمح بـNULL) أُضيف في migration 0018.
    rating: int("rating"),
    iban: varchar("iban", { length: 64 }),
    bankName: varchar("bankName", { length: 120 }),
    notes: text("notes"),
    currentBalance: decimal("currentBalance", { precision: 15, scale: 2 })
      .default("0")
      .notNull(),
    // ذمم الشراء الدولارية: الرصيد الأصلي المستحق بالدولار. يبقى currentBalance هو القيمة
    // الدفترية بالدينار، بينما هذا الحقل يُطفأ بمبلغ الدولار الذي وصل فعلياً إلى المورد.
    currentBalanceUsd: decimal("currentBalanceUsd", { precision: 15, scale: 2 })
      .default("0")
      .notNull(),
    // import-integration: المعرّف القديم («الرقم» في ملفات النظام السابق) — مفتاح مطابقة الاستيراد.
    // UNIQUE يسمح بتعدّد NULL ⇒ حارس بنيوي ضدّ ازدواج الطرف برصيد عند استيراد متزامن.
    legacyCode: varchar("legacyCode", { length: 40 }),
    // مفتاح idempotency للإنشاء — UUID من نموذج الإضافة، UNIQUE يمنع صفاً ثانياً عند إعادة
    // الإرسال (نقر مزدوج/إعادة محاولة شبكة). NULL متعدّد للمسارات القديمة. هجرة 0090 (نظير 0051).
    clientRequestId: varchar("clientRequestId", { length: 64 }),
    // بضاعة الأمانة (٢٠/٧، هجرة 0091): نوع الطرف. CONSIGNOR = مودِع أمانة — لا دين عند الاستلام،
    // المستحق ينشأ لحظة البيع فقط. يرث كل بنى المورّد (كشف/سندات/واتساب/كاشف ازدواج/رصيد افتتاحي)
    // بصفر تعديل — دلالة currentBalance تبقى AP (موجب = علينا له). راجع docs/consignment-design-2026-07-20.md.
    supplierKind: mysqlEnum("supplierKind", ["REGULAR", "CONSIGNOR"])
      .default("REGULAR")
      .notNull(),
    // حقول اتفاقية المودِع (تظهر لنوع CONSIGNOR فقط): دورية التسوية + مدة البضاعة المتروكة/تجميد الغائب
    // (افتراضي ١٢ شهراً بقرار المالك) + عتبة تسوية فورية اختيارية + ملاحظات + صورة الاتفاقية الموقَّعة.
    settlementCycle: varchar("settlementCycle", { length: 20 }).default(
      "MONTHLY",
    ),
    abandonedAfterMonths: int("abandonedAfterMonths").default(12),
    autoSettleThreshold: decimal("autoSettleThreshold", {
      precision: 15,
      scale: 2,
    }),
    agreementNotes: text("agreementNotes"),
    agreementAttachmentUrl: mediumtext("agreementAttachmentUrl"),
    isActive: boolean("isActive").default(true),
    // بنك جهات الاتصال (S3، هجرة 0108): نظير customers.waConsent — موافقة/رفض تسويق واتساب
    // للمورّد (محادثات B2B).
    waConsent: mysqlEnum("waConsent", ["UNKNOWN", "OPTED_IN", "OPTED_OUT"])
      .default("UNKNOWN")
      .notNull(),
    waConsentAt: timestamp("waConsentAt"),
    waConsentSource: varchar("waConsentSource", { length: 40 }),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
    // توسعة D2 (١/٧): عمود مولَّد STORED بتطبيع عربي، نفس نمط products.searchNorm (هَجرة 0039).
    // drizzle لا يَلمسه (read-only من JS) — مُعرَّف هنا للأنواع فقط.
    searchNorm: varchar("searchNorm", { length: 512 }),
  },
  (table) => ({
    nameIdx: index("idx_supplier_name").on(table.name),
    phoneIdx: index("idx_supplier_phone").on(table.phone),
    legacyUq: unique("uq_supplier_legacy").on(table.legacyCode),
    clientRequestUq: unique("uq_supplier_client_request").on(
      table.clientRequestId,
    ),
    // فلتر شاشة الموردين «مودِعو أمانة» + استعلامات الوحدة.
    kindIdx: index("idx_supplier_kind").on(table.supplierKind, table.isActive),
  }),
);

export type Supplier = typeof suppliers.$inferSelect;

export type InsertSupplier = typeof suppliers.$inferInsert;

/* ============================ الاستيراد والطباعة والتدقيق ============================ */

export const importBatches = mysqlTable(
  "importBatches",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    batchName: varchar("batchName", { length: 255 }).notNull(),
    importType: mysqlEnum("importType", [
      "PRODUCTS",
      "CUSTOMERS",
      "SUPPLIERS",
    ]).notNull(),
    fileName: varchar("fileName", { length: 255 }),
    totalRows: int("totalRows"),
    successfulRows: int("successfulRows").default(0),
    failedRows: int("failedRows").default(0),
    status: mysqlEnum("batchStatus", [
      "PENDING",
      "PROCESSING",
      "COMPLETED",
      "FAILED",
    ])
      .default("PENDING")
      .notNull(),
    errorLog: json("errorLog"),
    createdBy: int("createdBy").references(() => users.id),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    completedAt: timestamp("completedAt"),
  },
  (table) => ({
    typeIdx: index("idx_import_type").on(table.importType),
  }),
);

export type ImportBatch = typeof importBatches.$inferSelect;

export type InsertImportBatch = typeof importBatches.$inferInsert;

/**
 * مفاتيح الـ Idempotency للعمليات المالية الحسّاسة (دفعات، مرتجعات، استلام شراء).
 * النقر المزدوج/إعادة الإرسال بنفس clientRequestId يُعاد تشغيله بنتيجة العملية الأولى
 * بدل أن يكتب دفعة/استرداداً/استلاماً مكرّراً. مفتاح فريد على (operation, clientRequestId).
 */
export const idempotencyKeys = mysqlTable(
  "idempotencyKeys",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    operation: varchar("operation", { length: 40 }).notNull(), // مثل "sale.pay" / "sale.return" / "purchase.receive"
    /**
     * ١٢٠ لا ٦٤ (هجرة 0328، ٣/٩/٢٦): عقودُ الراوترات والخدمات تقبل المفتاح حتى ١٢٠ محرفاً
     * (`decisionKey`/`requestKey` `.max(120)`، وأعمدة goodsReceipts/supplierInvoices/purchaseCharges
     * ١٢٠) بينما كان هذا العمود وحده ٦٤ ⇒ مفتاحُ قرار الشاشة
     * `purchase-decision-PURCHASE_ORDER-<id>-approve-<uuid>` (~٨٠) يمرّ كلَّ الطبقات ثمّ يسقط هنا
     * بـER_DATA_TOO_LONG فيُرفض اعتمادُ فاتورة الشراء ورفضُها معاً على الإنتاج.
     */
    clientRequestId: varchar("clientRequestId", { length: 120 }).notNull(),
    refId: bigint("refId", { mode: "number" }).notNull(), // المعرّف الناتج (إيصال/استرداد/استلام)
    // hash الحمولة القانونيّ (sha256، #٥): يكشف «نفس المفتاح بحمولةٍ مختلفة» ⇒ CONFLICT. nullable
    // للتوافق الخلفيّ (صفوف/مسارات بلا hash تبقى تُعيد refId المخزّن كالسابق).
    payloadHash: varchar("payloadHash", { length: 64 }),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  (table) => ({
    opKeyUq: unique("uq_idempotency_op_key").on(
      table.operation,
      table.clientRequestId,
    ),
    opCreatedIdx: index("idx_idem_op_created").on(
      table.operation,
      table.createdAt,
    ),
    opRefIdIdx: index("idx_idem_op_ref_id").on(
      table.operation,
      table.refId,
      table.id,
    ),
  }),
);

export type IdempotencyKey = typeof idempotencyKeys.$inferSelect;

/** سجل تدقيق طباعة append-only. كل انتقال (طلب/فتح حوار/إرسال/فشل) صف مستقل لا يُعدَّل. */
export const documentPrintEvents = mysqlTable(
  "documentPrintEvents",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    requestId: varchar("requestId", { length: 80 }).notNull(),
    documentType: varchar("documentType", { length: 40 }).notNull(),
    documentId: bigint("documentId", { mode: "number" }),
    branchId: bigint("branchId", { mode: "number" }).references(
      () => branches.id,
    ),
    actorUserId: int("actorUserId")
      .notNull()
      .references(() => users.id),
    actorNameSnapshot: varchar("actorNameSnapshot", { length: 255 }).notNull(),
    channel: mysqlEnum("channel", [
      "BROWSER",
      "PDF",
      "THERMAL",
      "SERVER_BRIDGE",
    ]).notNull(),
    outcome: mysqlEnum("outcome", [
      "REQUESTED",
      "DIALOG_OPENED",
      "DISPATCHED",
      "FAILED",
    ]).notNull(),
    copies: int("copies").default(1).notNull(),
    failureCode: varchar("failureCode", { length: 80 }),
    reprintOfRequestId: varchar("reprintOfRequestId", { length: 80 }),
    eventAt: timestamp("eventAt").defaultNow().notNull(),
  },
  (table) => ({
    requestOutcomeUq: unique("uq_print_event_request_outcome").on(
      table.requestId,
      table.outcome,
    ),
    documentIdx: index("idx_print_event_document").on(
      table.documentType,
      table.documentId,
      table.eventAt,
    ),
    actorDateIdx: index("idx_print_event_actor_date").on(
      table.actorUserId,
      table.eventAt,
    ),
    branchDateIdx: index("idx_print_event_branch_date").on(
      table.branchId,
      table.eventAt,
    ),
  }),
);

export type DocumentPrintEvent = typeof documentPrintEvents.$inferSelect;

export const auditLogs = mysqlTable(
  "auditLogs",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    userId: int("userId").references(() => users.id),
    branchId: bigint("branchId", { mode: "number" }),
    action: varchar("action", { length: 100 }).notNull(),
    entityType: varchar("entityType", { length: 50 }).notNull(),
    entityId: varchar("entityId", { length: 50 }),
    oldValue: json("oldValue"),
    newValue: json("newValue"),
    /** عقد الإسناد مستقلّ عن حمولة التغيير كي يبقى oldValue/newValue متوافقين مع مستهلكيهما. */
    operation: json("operation"),
    /** نسخة مفهرسة من operation.screenPath لتصفية سجل الشاشة بلا JSON_EXTRACT. */
    screenPath: varchar("screenPath", { length: 255 }),
    ipAddress: varchar("ipAddress", { length: 45 }),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    /** عمود مولّد افتراضياً (0 بايت على صفحات البيانات) لعزل نبضات الأتمتة الخلفية في < 1ms بلا مسح JSON. */
    isOperational: tinyint("isOperational").generatedAlwaysAs(
      sql.raw(
        "(CASE WHEN (`action` LIKE 'system.job.%' AND COALESCE(JSON_UNQUOTE(JSON_EXTRACT(`operation`, '$.outcome')), 'SUCCESS') <> 'FAILURE') OR `action` IN ('rpc.push.subscribe', 'push.subscribed', 'push.unsubscribed', 'rpc.workOrders.heartbeatLock', 'rpc.productStudio.heartbeatLock', 'rpc.productStudio.acquireOrCheckLock', 'rpc.productStudio.releaseLock') OR `action` LIKE 'rpc.storefront.track%' THEN 0 ELSE 1 END)",
      ),
      { mode: "virtual" },
    ),
    /** عمود مولّد افتراضياً (0 بايت) لتبويب «المهام الآلية للنظام» شاملاً كل system.job.* (الناجحة والفاشلة) وأحداث actor.source='system'. */
    isAutomation: tinyint("isAutomation").generatedAlwaysAs(
      sql.raw(
        "(CASE WHEN `action` LIKE 'system.job.%' OR COALESCE(JSON_UNQUOTE(JSON_EXTRACT(`operation`, '$.actor.source')), '') = 'system' THEN 1 ELSE 0 END)",
      ),
      { mode: "virtual" },
    ),
    /** عمود مولّد افتراضياً (0 بايت) لتصفية نتيجة العملية (SUCCESS / FAILURE / UNKNOWN) بفهرس مباشر. */
    outcomeCode: varchar("outcomeCode", { length: 10 }).generatedAlwaysAs(
      sql.raw(
        "(CASE WHEN JSON_UNQUOTE(JSON_EXTRACT(`operation`, '$.outcome')) = 'FAILURE' OR `action` LIKE '%.failed' THEN 'FAILURE' WHEN JSON_UNQUOTE(JSON_EXTRACT(`operation`, '$.outcome')) = 'SUCCESS' THEN 'SUCCESS' ELSE 'UNKNOWN' END)",
      ),
      { mode: "virtual" },
    ),
  },
  (table) => ({
    // ملاحظة: idx_audit_user حُذف في 0440 — بادئة مكرّرة من idx_audit_user_action_date.
    branchIdx: index("idx_audit_branch").on(table.branchId),
    actionIdx: index("idx_audit_action").on(table.action),
    dateIdx: index("idx_audit_date").on(table.createdAt),
    // S1 (٢٩/٦/٢٦): تتبّع نشاط المستخدم (userId+action+تاريخ) وسجلّ تغيّر الكيان (entityType+entityId+تاريخ). هجرة 0031.
    userActionDateIdx: index("idx_audit_user_action_date").on(
      table.userId,
      table.action,
      table.createdAt,
    ),
    entityIdx: index("idx_audit_entity").on(
      table.entityType,
      table.entityId,
      table.createdAt,
    ),
    screenPathIdIdx: index("idx_audit_screen_path_id").on(
      table.screenPath,
      table.id,
    ),
    entityActionIdIdx: index("idx_audit_entity_action_id").on(
      table.entityType,
      table.action,
      table.entityId,
      table.id,
    ),
    scopeIdIdx: index("idx_audit_scope_id").on(table.isOperational, table.id),
    scopeOutcomeIdIdx: index("idx_audit_scope_outcome_id").on(
      table.isOperational,
      table.outcomeCode,
      table.id,
    ),
    autoIdIdx: index("idx_audit_auto_id").on(table.isAutomation, table.id),
    autoOutcomeIdIdx: index("idx_audit_auto_outcome_id").on(
      table.isAutomation,
      table.outcomeCode,
      table.id,
    ),
    outcomeIdIdx: index("idx_audit_outcome_id").on(table.outcomeCode, table.id),
  }),
);

export type AuditLog = typeof auditLogs.$inferSelect;

export type InsertAuditLog = typeof auditLogs.$inferInsert;

/**
 * أرشيف سجلّ التدقيق البارد (Cold Audit Archive) — مطابق ١:١ لأعمدة `auditLogs` الأساسية
 * مع الاحتفاظ بالمعرّف الجنائي الأصلي `id` دون ترقيم تلقائي، ومحصّن بمشغّلات منع التعديل والحذف.
 */
export const auditLogsArchive = mysqlTable(
  "auditLogsArchive",
  {
    id: bigint("id", { mode: "number" }).primaryKey(),
    userId: int("userId"),
    branchId: bigint("branchId", { mode: "number" }),
    action: varchar("action", { length: 100 }).notNull(),
    entityType: varchar("entityType", { length: 50 }).notNull(),
    entityId: varchar("entityId", { length: 50 }),
    oldValue: json("oldValue"),
    newValue: json("newValue"),
    operation: json("operation"),
    screenPath: varchar("screenPath", { length: 255 }),
    ipAddress: varchar("ipAddress", { length: 45 }),
    createdAt: timestamp("createdAt").notNull(),
    archivedAt: timestamp("archivedAt").defaultNow().notNull(),
  },
  (table) => ({
    createdAtIdIdx: index("idx_audit_archive_created_id").on(
      table.createdAt,
      table.id,
    ),
    actionIdIdx: index("idx_audit_archive_action_id").on(
      table.action,
      table.id,
    ),
    entityIdIdx: index("idx_audit_archive_entity_id").on(
      table.entityType,
      table.entityId,
      table.id,
    ),
    userIdIdx: index("idx_audit_archive_user_id").on(table.userId, table.id),
    branchIdIdx: index("idx_audit_archive_branch_id").on(
      table.branchId,
      table.id,
    ),
  }),
);

export type AuditLogArchive = typeof auditLogsArchive.$inferSelect;

export type InsertAuditLogArchive = typeof auditLogsArchive.$inferInsert;

/* ============================ أجهزة الكشك الخارجية (قارئ الأسعار) ============================ */

/**
 * جهاز كشك خارجي = شاشة قارئ أسعار مستقلّة تتصل بالنظام بـ**رمز جهاز للقراءة فقط**
 * (لا دخول مستخدم، لا بيانات اعتماد مدير على الجهاز). مبادئ الأمان:
 *  - **لا يُخزَّن الرمز الخام إطلاقاً**؛ فقط تجزئته `tokenHash` (sha256 hex) — تسريب القاعدة لا يكشف رمزاً صالحاً.
 *  - **مربوط بفرع واحد** (`branchId`): مصادقة الجهاز تفرض الفرع خادمياً ⇒ لا IDOR عبر فروع أخرى.
 *  - **قابل للإلغاء فوراً** (`isActive=false`): تعطيل الجهاز يُبطل رمزه على الخادم بلا لمس الجهاز.
 *  - نطاق الرمز = قراءة بنر الأسعار + بحث الباركود فقط (بيانات يراها أي زبون واقف في المتجر) — لا تكلفة ولا مخزون ولا أي إجراء مالي.
 */
export const kioskDevices = mysqlTable(
  "kioskDevices",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    branchId: bigint("branchId", { mode: "number" })
      .notNull()
      .references(() => branches.id),
    // اسم وصفي يضعه المدير («شاشة المدخل»، «كاونتر القرطاسية»…).
    label: varchar("label", { length: 120 }).notNull(),
    // sha256(token) بالست عشري — البحث يكون بالتجزئة لا بالرمز الخام.
    tokenHash: varchar("tokenHash", { length: 64 })
      .notNull()
      .unique("uq_kiosk_token_hash"),
    // بادئة الرمز (مثل kde_ab12cd) للعرض/التمييز في لوحة الإدارة — ليست سرّاً.
    tokenPrefix: varchar("tokenPrefix", { length: 16 }).notNull(),
    isActive: boolean("isActive").default(true).notNull(),
    // آخر ظهور/مصادقة ناجحة + الـIP — مراقبة بسيطة لاكتشاف سوء الاستخدام.
    lastSeenAt: timestamp("lastSeenAt"),
    lastSeenIp: varchar("lastSeenIp", { length: 64 }),
    revokedAt: timestamp("revokedAt"),
    createdBy: int("createdBy").references(() => users.id),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  (table) => ({
    branchIdx: index("idx_kiosk_branch").on(table.branchId),
    activeIdx: index("idx_kiosk_active").on(table.isActive),
  }),
);

export type KioskDevice = typeof kioskDevices.$inferSelect;

export type InsertKioskDevice = typeof kioskDevices.$inferInsert;

/* ============================ بنك جهات الاتصال — أشخاص الاتصال B2B (S3، هجرة 0108) ============================ */

/** شَخص اتّصال مَربوط بِعَميل أَو مورّد (لا كِلَيهما — لا قَيد CHECK عَلى MySQL، يُفرَض تَطبيقياً):
 *  جِهة تَواصُل فِعلية داخِل مُؤسَّسة الطَرَف (مُفَوَّض/مُحاسِب/مُدير مُشتَريات…) بِهاتف مُستَقِل.
 *  البَحث لاحِقاً عَلى name/phone مُباشَرةً — بِلا searchNorm (تَعقيد زائِد لِحَجم بَيانات صَغير). */
export const contactPersons = mysqlTable(
  "contactPersons",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    customerId: bigint("customerId", { mode: "number" }).references(
      () => customers.id,
    ),
    supplierId: bigint("supplierId", { mode: "number" }).references(
      () => suppliers.id,
    ),
    name: varchar("name", { length: 160 }).notNull(),
    phone: varchar("phone", { length: 20 }),
    // صِفة نَصّية حُرّة: مُفَوَّض/مُحاسِب/مُدير مُشتَريات…
    role: varchar("role", { length: 60 }),
    isPrimary: boolean("isPrimary").default(false).notNull(),
    notes: varchar("notes", { length: 255 }),
    isActive: boolean("isActive").default(true).notNull(),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  (t) => ({
    customerIdx: index("idx_contact_person_customer").on(t.customerId),
    supplierIdx: index("idx_contact_person_supplier").on(t.supplierId),
    phoneIdx: index("idx_contact_person_phone").on(t.phone),
  }),
);

export type ContactPerson = typeof contactPersons.$inferSelect;

export type InsertContactPerson = typeof contactPersons.$inferInsert;

/** إعدادات الضريبة (صفّ singleton واحد id=1): افتراضي تفعيل الضريبة على الفاتورة الجديدة +
 *  نسبتها + الرقم الضريبي للشركة (يُطبَع على الفاتورة). العراق VAT=0% افتراضياً — enabledByDefault
 *  يبقى false ما لم يُفعِّله المدير صراحةً. يُنشَأ الصفّ كسولاً (get-or-create) عند أول قراءة. */
export const taxSettings = mysqlTable("taxSettings", {
  id: int("id").autoincrement().primaryKey(),
  enabledByDefault: boolean("enabledByDefault").default(false).notNull(),
  defaultTaxRatePercent: decimal("defaultTaxRatePercent", {
    precision: 5,
    scale: 2,
  })
    .default("0")
    .notNull(),
  taxRegistrationNumber: varchar("taxRegistrationNumber", { length: 50 }),
  updatedBy: int("updatedBy").references(() => users.id),
  updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
});

export type TaxSettings = typeof taxSettings.$inferSelect;

export type InsertTaxSettings = typeof taxSettings.$inferInsert;

/** بيانات المنشأة وهويتها المؤسسية (صفّ مفرد singleton id=1، نمط taxSettings):
 *  الاسم الرسمي، اسم الشهرة/العلامة التجارية، الاسم المختصر، الأرقام القانونية
 *  (السجل التجاري، الرقم الضريبي، إجازة الغرفة)، المقر والعنوان، أرقام أقسام التواصل، ورابط الشعار.
 *  يُنشأ الصف كسولاً (get-or-create) بالقيم الافتراضية من shared/companyIdentity.ts إن لم يكن موجوداً بعد. */
export const companyProfile = mysqlTable("companyProfile", {
  id: int("id").autoincrement().primaryKey(),
  name: varchar("name", { length: 255 }).notNull(),
  tradeName: varchar("tradeName", { length: 255 }),
  shortName: varchar("shortName", { length: 100 }),
  legalSubtitle: varchar("legalSubtitle", { length: 255 }),
  commercialRegistry: varchar("commercialRegistry", { length: 100 }),
  taxNumber: varchar("taxNumber", { length: 100 }),
  chamberLicense: varchar("chamberLicense", { length: 100 }),
  address: text("address"),
  phones: json("phones").$type<{ label: string; number: string }[]>(),
  logoUrl: text("logoUrl"),
  footerText: text("footerText"),
  updatedBy: int("updatedBy").references(() => users.id),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
  updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
});

export type CompanyProfile = typeof companyProfile.$inferSelect;

export type InsertCompanyProfile = typeof companyProfile.$inferInsert;

/** «وضع الافتتاح» المؤقّت (صفّ singleton واحد id=1، نمط taxSettings): أثناء إدخال النظام للخدمة يُسمح
 *  ببيع الصنف **غير المُفتتَح** (branchStock.openedAt IS NULL) بالسالب نقدياً حتى يُجرَد جرداً افتتاحياً.
 *  حوكمة صلبة (مراجعة عدائية ١٨/٧): التفعيل يشترط endsAt (إلزامي، ≤ ٦٠ يوماً من لحظة التفعيل)، الكتابة
 *  admin فقط + حدثا تدقيق enable/disable، والحارس الفعلي خادميّ لحظة البيع (الواجهة مرآة فقط). */
export const openingModeSettings = mysqlTable("openingModeSettings", {
  id: int("id").autoincrement().primaryKey(),
  enabled: boolean("enabled").default(false).notNull(),
  /** نهاية النافذة — إلزامي منطقياً عند enabled=true (تحقّق خادمي)؛ انقضاؤه = الوضع مطفأ حكماً. */
  endsAt: timestamp("endsAt"),
  /** سقف كمية السطر الواحد النازل بالسالب (بالوحدة الأساس) — يصدّ خطأ الإدخال والاحتيال معاً. */
  maxNegativeQtyPerLine: int("maxNegativeQtyPerLine").default(100).notNull(),
  updatedBy: int("updatedBy").references(() => users.id),
  updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
});

export type OpeningModeSettings = typeof openingModeSettings.$inferSelect;

export type InsertOpeningModeSettings = typeof openingModeSettings.$inferInsert;

/** اشتراكات Web Push للمستخدم (VAPID) — كل جهاز/متصفّح يشترك مرّة، ويُشطَب لينياً عند إبطال المستخدم
 *  أو انتهاء صلاحية endpoint (404/410 من خدمة الدفع). لا يخزّن أرقام هواتف أو بيانات شخصية عدا
 *  تعريف الجهاز — endpoint نفسه من خدمة الدفع بالمتصفّح (fcm.googleapis / Mozilla) بلا أثر شخصي. */
export const pushSubscriptions = mysqlTable(
  "pushSubscriptions",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    userId: int("userId")
      .notNull()
      .references(() => users.id),
    /** URL الفريد لخدمة دفع المتصفّح لهذا الجهاز — يُبطَل ⇒ 410 عند الإرسال. UNIQUE يمنع
     *  تكرار نفس الجهاز/المتصفّح عند إعادة الاشتراك (نُعيد استعمال الصفّ لا نُنشئ ثانياً). */
    endpoint: varchar("endpoint", { length: 500 }).notNull().unique(),
    /** مفتاح تشفير محتوى الرسالة (p256dh — منحنى ECDH؛ يوفّره المتصفّح). */
    p256dh: text("p256dh").notNull(),
    /** سرّ مصادقة الرسالة (auth — تشفير AES-GCM؛ يوفّره المتصفّح). */
    auth: varchar("auth", { length: 100 }).notNull(),
    /** User-Agent المُختصَر — للتشخيص فقط (مثلاً «Chrome على Android»). لا يُعرَض. */
    userAgent: varchar("userAgent", { length: 255 }),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    /** حين انتهت صلاحية الاشتراك (410 من خدمة الدفع) أو أبطله المستخدم — لا يُحذَف كي يبقى log
     *  الإرسال قابلاً للتتبّع تاريخياً. الاستعلام النشِط يُصفّي `revokedAt IS NULL`. */
    revokedAt: timestamp("revokedAt"),
  },
  (table) => ({
    userIdx: index("idx_push_sub_user").on(table.userId),
  }),
);

export type PushSubscription = typeof pushSubscriptions.$inferSelect;

export type InsertPushSubscription = typeof pushSubscriptions.$inferInsert;

/** Web Push durable outbox. Unlike the legacy fire-and-forget path, a transient push provider
 * failure keeps the row retryable while the in-app notification remains the source of truth. */
export const webPushOutbox = mysqlTable(
  "webPushOutbox",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    userId: int("userId")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    eventKey: varchar("eventKey", { length: 190 }).notNull().unique(),
    payload: json("payload").notNull(),
    status: mysqlEnum("status", [
      "PENDING",
      "PROCESSING",
      "RETRY",
      "SENT",
      "DEAD",
    ])
      .default("PENDING")
      .notNull(),
    attemptCount: int("attemptCount").default(0).notNull(),
    availableAt: timestamp("availableAt").defaultNow().notNull(),
    lockedAt: timestamp("lockedAt"),
    completedAt: timestamp("completedAt"),
    lastError: varchar("lastError", { length: 64 }),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  (table) => ({
    dueIdx: index("idx_web_push_outbox_due").on(
      table.status,
      table.availableAt,
      table.id,
    ),
    userCreatedIdx: index("idx_web_push_outbox_user_created").on(
      table.userId,
      table.createdAt,
    ),
  }),
);

export type WebPushOutboxRow = typeof webPushOutbox.$inferSelect;

export type InsertWebPushOutbox = typeof webPushOutbox.$inferInsert;

/**
 * Transactional outbox for creating the durable in-app notification itself.
 *
 * Producers insert a row in the same transaction as their domain change. The reconciler then
 * calls `createAppNotification`, whose own transaction atomically creates `appNotifications` and
 * `nativePushOutbox`. A failed call remains PENDING with a leased `availableAt`; the unique
 * `eventKey` closes the crash window between notification creation and marking this row DELIVERED.
 */
export const appNotificationOutbox = mysqlTable(
  "appNotificationOutbox",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    branchId: bigint("branchId", { mode: "number" }).references(() => branches.id),
    recipientUserId: int("recipientUserId")
      .notNull()
      .references(() => users.id),
    streamKey: varchar("streamKey", { length: 190 }).notNull(),
    occurrenceId: varchar("occurrenceId", { length: 80 }).notNull(),
    eventKey: varchar("eventKey", { length: 190 }).notNull().unique(),
    payload: json("payload").notNull(),
    status: mysqlEnum("status", ["PENDING", "DELIVERED", "INVALID"])
      .default("PENDING")
      .notNull(),
    attemptCount: int("attemptCount").default(0).notNull(),
    availableAt: timestamp("availableAt").defaultNow().notNull(),
    processedAt: timestamp("processedAt"),
    lastError: varchar("lastError", { length: 500 }),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  (table) => ({
    dueIdx: index("idx_app_notice_outbox_due").on(
      table.status,
      table.availableAt,
      table.id,
    ),
    occurrenceIdx: index("idx_app_notice_outbox_occurrence").on(
      table.occurrenceId,
      table.status,
      table.availableAt,
      table.id,
    ),
    streamIdx: index("idx_app_notice_outbox_stream").on(
      table.streamKey,
      table.status,
      table.id,
    ),
    branchDueIdx: index("idx_app_notice_outbox_branch_due").on(
      table.branchId,
      table.status,
      table.availableAt,
      table.id,
    ),
  }),
);

export type AppNotificationOutboxRow = typeof appNotificationOutbox.$inferSelect;

export type InsertAppNotificationOutbox = typeof appNotificationOutbox.$inferInsert;

/** صندوق الإشعارات داخل السوبر تطبيق — مصدر دائم قابل للقراءة والتدقيق، مستقل عن Web Push.
 *  `eventKey` يجعل إدراج الحدث idempotent حتى لو أعاد العامل/الـwebhook المحاولة. */
export const appNotifications = mysqlTable(
  "appNotifications",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    userId: int("userId")
      .notNull()
      .references(() => users.id),
    kind: varchar("kind", { length: 40 }).notNull(),
    family: mysqlEnum("family", [
      "OPERATIONS",
      "ADMIN",
      "EMPLOYEE",
      "SYSTEM",
      "APPROVAL",
    ])
      .default("SYSTEM")
      .notNull(),
    title: varchar("title", { length: 180 }).notNull(),
    body: varchar("body", { length: 600 }).notNull(),
    route: varchar("route", { length: 255 }).notNull(),
    entityType: varchar("entityType", { length: 60 }),
    entityId: bigint("entityId", { mode: "number" }),
    eventKey: varchar("eventKey", { length: 190 }).notNull().unique(),
    requiresAction: boolean("requiresAction").default(false).notNull(),
    readAt: timestamp("readAt"),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  (table) => ({
    userCreatedIdx: index("idx_app_notice_user_created").on(
      table.userId,
      table.createdAt,
    ),
    userReadIdx: index("idx_app_notice_user_read").on(
      table.userId,
      table.readAt,
    ),
    userFamilyCreatedIdx: index("idx_app_notice_user_family_created").on(
      table.userId,
      table.family,
      table.createdAt,
    ),
  }),
);

export type AppNotification = typeof appNotifications.$inferSelect;

export type InsertAppNotification = typeof appNotifications.$inferInsert;

/** تفضيلات الإشعارات الشخصية. الاشتراك الفعلي بالجهاز يبقى في pushSubscriptions؛ هذا الصف
 *  يحدّد فئات الأحداث التي يسمح المستخدم بإظهارها على شاشة القفل. */
export const appNotificationPreferences = mysqlTable(
  "appNotificationPreferences",
  {
    userId: int("userId")
      .primaryKey()
      .references(() => users.id),
    taskAssigned: boolean("taskAssigned").default(true).notNull(),
    payrollReady: boolean("payrollReady").default(true).notNull(),
    attendance: boolean("attendance").default(true).notNull(),
    leaveStatus: boolean("leaveStatus").default(true).notNull(),
    approvals: boolean("approvals").default(true).notNull(),
    quietHoursStart: varchar("quietHoursStart", { length: 5 }),
    quietHoursEnd: varchar("quietHoursEnd", { length: 5 }),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
);

export type AppNotificationPreference =
  typeof appNotificationPreferences.$inferSelect;

/** سجلّ إرسال الإشعارات — يمنع الإرسال المزدوج (يوم واحد لكل مستخدم لكل نوع) ويوفّر تدقيقاً تاريخياً.
 *  status: SENT ناجح، FAILED_GONE (410=المستخدم أبطل الاشتراك بالمتصفّح، شطبنا الصفّ)،
 *  FAILED_OTHER أعطال شبكة/خادم أخرى (نُبقي الاشتراك ونعيد المحاولة الغد). */
export const pushNotificationLog = mysqlTable(
  "pushNotificationLog",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    userId: int("userId")
      .notNull()
      .references(() => users.id),
    kind: varchar("pushKind", { length: 40 }).notNull(),
    /** JSON مُرسَل (aggregate counts فقط — لا أسماء عملاء) — للتدقيق التاريخي. */
    payload: text("payload").notNull(),
    status: mysqlEnum("pushLogStatus", [
      "SENT",
      "FAILED_GONE",
      "FAILED_OTHER",
    ]).notNull(),
    /** رمز HTTP من خدمة الدفع (201 ناجح، 410 gone…) — nullable قبل الإرسال الفعلي. */
    statusCode: int("statusCode"),
    /** رسالة الخطأ (nullable — يُملأ عند FAILED_*). */
    errorMessage: varchar("errorMessage", { length: 500 }),
    sentAt: timestamp("sentAt").defaultNow().notNull(),
  },
  (table) => ({
    // يُستعلَم يومياً: «هل أُرسل morning brief لهذا المستخدم اليوم؟» ⇒ (userId,sentAt).
    userSentIdx: index("idx_push_log_user_sent").on(table.userId, table.sentAt),
  }),
);

export type PushNotificationLogRow = typeof pushNotificationLog.$inferSelect;

/** حجز إرسال إشعار «برنامج اليوم» ليوم مُحدَّد لمستخدم مُحدَّد — أداة تنسيق ذرّية (INSERT IGNORE).
 *  السبب: نافذة إعادة تشغيل PM2 (reload) قد تشغّل عمليّتين لثوانٍ ⇒ cron يفتح مرّتين. الحجز الأوّل
 *  يفوز والباقي يفشل بسلام (بلا خطأ). PRIMARY KEY يوفّر الذرّية بلا حاجة لـMySQL advisory lock. */
export const pushDailyClaim = mysqlTable(
  "pushDailyClaim",
  {
    userId: int("userId")
      .notNull()
      .references(() => users.id),
    kind: mysqlEnum("pushClaimKind", ["MORNING_BRIEF"]).notNull(),
    claimDay: date("claimDay", { mode: "string" }).notNull(),
    claimedAt: timestamp("claimedAt").defaultNow().notNull(),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.userId, table.kind, table.claimDay] }),
  }),
);

export type PushDailyClaim = typeof pushDailyClaim.$inferSelect;

/**
 * ملفّات الطلاب: بيانات طالب مرتبطة بعميل (للاشتراكات التعليمية).
 */
export const studentProfiles = mysqlTable(
  "studentProfiles",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    customerId: bigint("customerId", { mode: "number" })
      .notNull()
      .references(() => customers.id)
      .unique("uq_student_customer"),
    studentPhone: varchar("studentPhone", { length: 20 })
      .notNull()
      .unique("uq_student_phone"),
    guardianPhone: varchar("guardianPhone", { length: 20 }).notNull(),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  (t) => ({
    guardianIdx: index("idx_student_guardian").on(t.guardianPhone),
  }),
);

export type StudentProfile = typeof studentProfiles.$inferSelect;

export type InsertStudentProfile = typeof studentProfiles.$inferInsert;

/**
 * إعلانات الموظفين الداخلية — الإدارة تنشر، والموظفون المستهدَفون يقرؤون/يُقرّون.
 * (فجوة إصدار حسمها collaboration-contract-audit: API + مفتاح صلاحيات + نموذج إقرار + عقد جمهور.)
 * الجمهور: ALL كل الموظفين · BRANCH فرعٌ بعينه (audienceBranchId) · ROLE دورٌ بعينه (audienceRole).
 */
export const announcements = mysqlTable(
  "announcements",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    title: varchar("title", { length: 200 }).notNull(),
    body: text("body").notNull(),
    priority: mysqlEnum("announcementPriority", [
      "NORMAL",
      "IMPORTANT",
      "CRITICAL",
    ])
      .default("NORMAL")
      .notNull(),
    audienceType: mysqlEnum("announcementAudience", [
      "ALL",
      "BRANCH",
      "ROLE",
    ]).notNull(),
    audienceBranchId: bigint("audienceBranchId", { mode: "number" }).references(
      () => branches.id,
    ),
    audienceRole: varchar("audienceRole", { length: 40 }),
    /** هل يجب على الموظف الإقرار صراحةً بقراءته (لا مجرد فتحه)؟ */
    requiresAck: boolean("requiresAck").default(false).notNull(),
    createdBy: int("createdBy")
      .notNull()
      .references(() => users.id),
    isActive: boolean("isActive").default(true).notNull(),
    expiresAt: timestamp("expiresAt"),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  (table) => ({
    activeIdx: index("idx_announcement_active").on(
      table.isActive,
      table.createdAt,
    ),
    audienceIdx: index("idx_announcement_audience").on(
      table.audienceType,
      table.audienceBranchId,
    ),
  }),
);

export type Announcement = typeof announcements.$inferSelect;

/** سجلّ قراءة/إقرار الموظف للإعلان — صفٌّ واحد لكل (إعلان × مستخدم). acknowledgedAt يُملأ عند الإقرار الصريح. */
export const announcementReads = mysqlTable(
  "announcementReads",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    announcementId: bigint("announcementId", { mode: "number" })
      .notNull()
      .references(() => announcements.id),
    userId: int("userId")
      .notNull()
      .references(() => users.id),
    readAt: timestamp("readAt").defaultNow().notNull(),
    acknowledgedAt: timestamp("acknowledgedAt"),
  },
  (table) => ({
    uniq: unique("uq_announcement_read").on(table.announcementId, table.userId),
    userIdx: index("idx_announcement_read_user").on(table.userId),
  }),
);

export type AnnouncementRead = typeof announcementReads.$inferSelect;

/**
 * 0186 — طابور استرداد المبيعات الأوفلاينية المرفوضة (المسار و-٤، ورقة الإصلاحات ١٦/٨).
 *
 * الجذر: حين يصل بيعٌ نقديّ التُقط أوفلاين **بعد إغلاق ورديته** (أو تجاوز ٧٢ ساعة)، يرفضه
 * الخادم بـ`PRECONDITION_FAILED` ولا يكتب شيئاً — بينما الزبون **دفع فعلاً والبضاعة خرجت**.
 * كان العنصر يبقى في طابور الجهاز وحده ⇒ إيرادٌ ومخزونٌ ونقدٌ خارج الدفتر، تضيع نهائياً
 * إن مُسحت بيانات المتصفّح. رسالة الرفض نفسها كانت تُحيل إلى «مراجعة التسوية اللاحقة» — وهي
 * غير موجودة. هذا الجدول هو تلك المراجعة: يلتقط الحمولة **خادمياً** لحظة الرفض فلا تعتمد
 * نجاتها على جهازٍ قد يُمسح، ثم يُرحّلها المدير بقرارٍ مُدقَّق إلى وردية مفتوحة.
 *
 * ليس دفتراً: صفٌّ هنا **لا يُنشئ أثراً مالياً**. القيد يُكتب فقط عند الترحيل عبر `createSale`.
 */
export const offlineRecoveryItems = mysqlTable(
  "offlineRecoveryItems",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    branchId: bigint("branchId", { mode: "number" }).notNull(),
    deviceId: varchar("deviceId", { length: 64 }),
    /**
     * الكاشير الذي التقط البيع وأرسله. تُعاد إليه نسبة الفاتورة عند الترحيل: محرّك العمولات
     * ينسب الفاتورة بـ`invoices.createdBy` (`commissions/base.ts`)، و`createSale` يكتب فيه
     * الفاعل — أي المدير المُراجِع — فكانت كل عملية استرداد تُحوّل عمولة الكاشير إلى المدير.
     */
    submittedByUserId: int("submittedByUserId"),
    /**
     * قناة الالتقاط. الترحيل الآليّ يدعم RETAIL وحدها (حمولتها هي عقد `replayOfflineSale`)،
     * أمّا PRINT/RECEPTION فتُلتقَط **للرصد ومنع الضياع** وتُسوَّى يدوياً — إخفاؤها أسوأ من
     * عرضها بلا زرّ ترحيل.
     * و`RETURN` (هجرة 0327) **معاكسُ الاتجاه**: نقدٌ خرج للزبون لا دخل منه. تصنيفُه RETAIL
     * كان سيُقرأ بيعاً في طابورٍ عنوانُه «مبيعاتٌ مدفوعة» — والمدير يقرّر على الاتجاه.
     */
    channel: mysqlEnum("recoveryChannel", ["RETAIL", "PRINT", "RECEPTION", "RETURN"])
      .default("RETAIL")
      .notNull(),
    /** مفتاح idempotency الأصليّ — فريدٌ كي لا يتضاعف العنصر بإعادة محاولة الجهاز. */
    clientRequestId: varchar("clientRequestId", { length: 64 }).notNull(),
    offlineReceiptNumber: varchar("offlineReceiptNumber", {
      length: 40,
    }).notNull(),
    capturedAt: timestamp("capturedAt").notNull(),
    /** الحمولة كما أُرسلت (JSON نصّاً) — مصدر الترحيل لاحقاً بلا إعادة إدخال يدويّ. */
    payload: mediumtext("payload").notNull(),
    rejectCode: varchar("rejectCode", { length: 40 }).notNull(),
    rejectReason: text("rejectReason"),
    recoveryStatus: mysqlEnum("recoveryStatus", [
      "PENDING",
      "POSTED",
      "DISCARDED",
    ])
      .default("PENDING")
      .notNull(),
    /** الفاتورة الناتجة عند الترحيل — الرابط بين الاحتجاز والدفتر. */
    invoiceId: bigint("invoiceId", { mode: "number" }),
    reviewedBy: int("reviewedBy"),
    reviewedAt: timestamp("reviewedAt"),
    discardReason: text("discardReason"),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  (table) => ({
    uqRequest: unique("uq_offline_recovery_request").on(table.clientRequestId),
    statusIdx: index("idx_offline_recovery_status").on(
      table.recoveryStatus,
      table.branchId,
    ),
  }),
);

export type OfflineRecoveryItem = typeof offlineRecoveryItems.$inferSelect;

/**
 * عدّادات المستندات (١٨/٨، هجرة 0211) — مصدر الأرقام التسلسلية القصيرة.
 *
 * لماذا جدولٌ مستقلّ بدل مسح `MAX(number)+1` كما كان: المسح `LIKE 'prefix%'` مع `FOR UPDATE`
 * **لا يقفل صفوفاً غير موجودة** في InnoDB (تعليقٌ محفور في numbering.ts) فيقرأ متزامنان نفس
 * القيمة؛ عولج بـGET_LOCK ترقيعاً لمولّدَين فقط، وبقيت سبعةُ مولّدات أخرى بلا حماية. الحجز
 * هنا ذرّيٌّ بعمليةٍ واحدة (`LAST_INSERT_ID` داخل ON DUPLICATE KEY UPDATE) — لا قفلَ صريحاً
 * ولا مسحَ ولا سباقَ ممكناً.
 */
export const documentCounters = mysqlTable("documentCounters", {
  counterKey: varchar("counterKey", { length: 64 }).primaryKey(),
  lastValue: bigint("lastValue", { mode: "number", unsigned: true })
    .notNull()
    .default(0),
  updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
});

export type DocumentCounter = typeof documentCounters.$inferSelect;

/**
 * ═══ documentEffects — سجلّ الأثر المستنديّ (القانون ق٧، هجرة 0329) ═══
 *
 * جدولٌ إلحاقيّ يوثّق كلّ أثرٍ ماليٍّ (مخزون/قيد/رصيد/عهدة/…) نُفّذ في مستندٍ ما.
 * المحرّك `server/services/reversalEngine.ts` يقرأ صفوف `phase=APPLY` ويكتب صفوف
 * `phase=REVERSE` مقابلة في **نفس المعاملة** التي تعكس المستند، وثابته المحروس:
 *   Σ signedAmount   لكل (documentType,documentId,effectKind) = 0 بعد العكس الكامل.
 *   Σ signedQuantity لكل (documentType,documentId,effectKind) = 0 بعد العكس الكامل.
 *
 * ⚠️ لا FK جامدة على الجداول المُتأثّرة (effectTable/effectRowId مرجعيّان بلا قيدٍ
 * ضامن) كي لا يُبطل الحذفُ الرجعيّ السجلَّ ولا يُقيّد الاندماج التدريجيّ مع خدماتٍ لا
 * تعرفه بعد.
 */
export const documentEffects = mysqlTable(
  "documentEffects",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    documentType: varchar("documentType", { length: 40 }).notNull(),
    documentId: bigint("documentId", { mode: "number" }).notNull(),
    effectKind: mysqlEnum("effectKind", [
      "INVENTORY",
      "LEDGER_ENTRY",
      "CUSTOMER_BALANCE",
      "SUPPLIER_BALANCE",
      "DELIVERY_CUSTODY",
      "PAID_AMOUNT",
      "COMMISSION",
      "DEPOSIT",
      "COUPON",
      "GIFT",
      "INSTALLMENT",
      "CARD",
      "CONSIGNMENT",
      "ROUNDING",
      "OFFLINE",
    ]).notNull(),
    phase: mysqlEnum("phase", ["APPLY", "REVERSE"]).notNull(),
    effectTable: varchar("effectTable", { length: 64 }),
    effectRowId: bigint("effectRowId", { mode: "number" }),
    signedAmount: decimal("signedAmount", { precision: 15, scale: 4 })
      .default("0")
      .notNull(),
    signedQuantity: quantityColumn("signedQuantity").default(0).notNull(),
    branchId: bigint("branchId", { mode: "number" }),
    actorUserId: int("actorUserId"),
    reversalOfEffectId: bigint("reversalOfEffectId", { mode: "number" }),
    reason: varchar("reason", { length: 200 }),
    scope: varchar("scope", { length: 40 }),
    payloadJson: json("payloadJson"),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  (t) => ({
    reversalFk: foreignKey({
      columns: [t.reversalOfEffectId],
      foreignColumns: [t.id],
      name: "fk_document_effects_reversal_of",
    }),
    docIdx: index("idx_document_effects_doc").on(t.documentType, t.documentId),
    docKindIdx: index("idx_document_effects_doc_kind").on(
      t.documentType,
      t.documentId,
      t.effectKind,
    ),
    reversalIdx: index("idx_document_effects_reversal_of").on(
      t.reversalOfEffectId,
    ),
    createdIdx: index("idx_document_effects_created").on(t.createdAt),
    reversalShape: check(
      "chk_document_effects_reversal_shape",
      sql`(${t.phase} = 'APPLY' AND ${t.reversalOfEffectId} IS NULL)
           OR (${t.phase} = 'REVERSE' AND ${t.reversalOfEffectId} IS NOT NULL)`,
    ),
  }),
);

export type DocumentEffect = typeof documentEffects.$inferSelect;

export type InsertDocumentEffect = typeof documentEffects.$inferInsert;

/**
 * ═══ recordVersions — اللقطة والاستعادة (م٦ ق٨، هجرة 0330) ═══
 *
 * **المبدأ الحاكم:** لا لقطة ⇒ لا تعديل. كل تعديلٍ لكيانٍ مرجعيٍّ (منتج/عميل/…) يُنشئ صفَّ
 * لقطةٍ داخل نفس المعاملة، يحمل الحمولةَ الكاملة قبل التعديل. الاستعادةُ = تعديلٌ جديدٌ
 * يحمل حمولةَ إصدارٍ قديمٍ ويمرّ بكلّ حرّاس التعديل — لا كتابةٌ خامٌّ للجدول الأصل.
 *
 * ⚠️ بلا FK جامدة: الجدول polymorphic (`entityType`+`entityId`)، وحذفُ الطرف الأمّ يجب
 * ألّا يُقيّده سجلّ التاريخ. الفهارس تكفي للاستعلامات الحاكمة.
 *
 * ⛔ الخدمة `versioning/recordVersion.ts` **لا تكتب** إلّا داخل `Tx`، وتفشل مغلقةً بلا
 * سبب — انظر عقدها هناك.
 */
export const recordVersions = mysqlTable(
  "recordVersions",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    entityType: varchar("entityType", { length: 50 }).notNull(),
    entityId: bigint("entityId", { mode: "number" }).notNull(),
    versionNumber: int("versionNumber").notNull(),
    payloadJson: json("payloadJson").notNull(),
    reason: varchar("reason", { length: 500 }),
    actorUserId: bigint("actorUserId", { mode: "number" }).notNull(),
    branchId: bigint("branchId", { mode: "number" }),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  (t) => ({
    uniqEntityVersion: unique("uniq_entity_version").on(
      t.entityType,
      t.entityId,
      t.versionNumber,
    ),
    entityHistoryIdx: index("idx_entity_history").on(
      t.entityType,
      t.entityId,
      t.createdAt,
    ),
    actorIdx: index("idx_actor").on(t.actorUserId, t.createdAt),
  }),
);

export type RecordVersion = typeof recordVersions.$inferSelect;

export type InsertRecordVersion = typeof recordVersions.$inferInsert;

/* ════════════════════ controlRequests — الجدول الحوكميّ الموحّد (م٧، 0331) ════════════════════
 *
 * جدولٌ واحد لكلّ طلبات القرار في النظام، مفتاحه `decisionKey` من
 * [`shared/decisionRegistry.ts`](../shared/decisionRegistry.ts). يحلّ محلَّ ٣٠ جدول «طلب
 * اعتماد» متشظّية تدريجياً في موجاتٍ لاحقة.
 *
 * **فرضٌ بنيويّ لطلبٍ نشطٍ واحد لكل (قرار، كيان):** العمود المولَّد `activeSlot`
 * (STORED) يحمل بصمة `(decisionKey, entityType, entityId)` حين `PENDING` فقط، وNULL
 * بعد القرار. `UNIQUE(activeSlot)` يمنع الازدواج بلا حدود على المحسومة.
 *
 * ⛔ الخدمة `controlRequests/index.ts` **لا تقرأ `ctx`** — تستقبل `Actor` صريحاً (§٥
 * من `CLAUDE.md`)، وتفشل مغلقةً بلا سبب أو خارج معاملة.
 */
export const controlRequests = mysqlTable(
  "controlRequests",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    /** مفتاحُ القرار — من `DECISION_REGISTRY`. مثال `purchases.approve`. */
    decisionKey: varchar("decisionKey", { length: 80 }).notNull(),
    /** نوعُ الكيان الذي يقع عليه القرار (`purchaseOrder`, `invoice`, `stocktakeSession`, …). */
    entityType: varchar("entityType", { length: 50 }).notNull(),
    /** معرّفُ الكيان في جدوله الأصلي. بلا FK جامدة — polymorphic. */
    entityId: bigint("entityId", { mode: "number" }).notNull(),
    status: mysqlEnum("status", [
      "PENDING",
      "APPROVED",
      "REJECTED",
      "WITHDRAWN",
      "SUPERSEDED",
    ])
      .default("PENDING")
      .notNull(),
    requestedByUserId: bigint("requestedByUserId", { mode: "number" }).notNull(),
    requestedAt: timestamp("requestedAt").defaultNow().notNull(),
    decidedByUserId: bigint("decidedByUserId", { mode: "number" }),
    decidedAt: timestamp("decidedAt"),
    /** سببُ الطلب. **إلزاميّ** (CHECK صمام على مسار الرفض؛ الخدمة تفرضه في كل مسار). */
    reason: varchar("reason", { length: 1000 }).notNull(),
    /** ملاحظةُ القرار. إلزاميّة على `REJECTED` بـCHECK؛ اختيارية على `APPROVED`/`WITHDRAWN`. */
    decisionNote: varchar("decisionNote", { length: 1000 }),
    /** حمولةُ سياقٍ (مبلغ، أرقام، تفاصيل يعرضها المُقرِّر). */
    payloadJson: json("payloadJson"),
    branchId: bigint("branchId", { mode: "number" }),
    /** بصمةُ الطلب النشط: `(decisionKey \t entityType \t entityId)` حين PENDING فقط. */
    activeSlot: varchar("activeSlot", { length: 200 }).generatedAlwaysAs(
      sql`(CASE WHEN status = 'PENDING' THEN CONCAT(decisionKey, '\t', entityType, '\t', CAST(entityId AS CHAR)) ELSE NULL END)`,
      { mode: "stored" },
    ),
  },
  (t) => ({
    activeSlotUq: unique("uniq_active_control_request").on(t.activeSlot),
    pendingByKindIdx: index("idx_control_request_pending_by_kind").on(
      t.decisionKey,
      t.status,
      t.requestedAt,
    ),
    byEntityIdx: index("idx_control_request_by_entity").on(
      t.entityType,
      t.entityId,
      t.requestedAt,
    ),
    byRequesterIdx: index("idx_control_request_by_requester").on(
      t.requestedByUserId,
      t.requestedAt,
    ),
    byDeciderIdx: index("idx_control_request_by_decider").on(
      t.decidedByUserId,
      t.decidedAt,
    ),
    /**
     * شكلُ الحقول حسب الحالة:
     *   PENDING     ⇒ لا مُقرِّر ولا وقت قرار ولا ملاحظة.
     *   APPROVED/REJECTED/SUPERSEDED ⇒ مُقرِّر ووقت قرار (والملاحظة على REJECTED بحارسٍ منفصل).
     *   WITHDRAWN   ⇒ وقت قرار موجود (لحظة السحب)؛ المُقرِّر يبقى NULL بحكم التعريف
     *                 (الساحبُ هو الطالبُ، وهو ما يستثنيه Maker-Checker).
     */
    decisionShape: check(
      "chk_control_request_decision_shape",
      sql`(
        (${t.status} = 'PENDING' AND ${t.decidedByUserId} IS NULL AND ${t.decidedAt} IS NULL AND ${t.decisionNote} IS NULL)
        OR (${t.status} IN ('APPROVED','REJECTED','SUPERSEDED') AND ${t.decidedByUserId} IS NOT NULL AND ${t.decidedAt} IS NOT NULL)
        OR (${t.status} = 'WITHDRAWN' AND ${t.decidedAt} IS NOT NULL)
      )`,
    ),
    /** فصلُ المهام: المُقرِّر ليس المُنشئ. يُستثنى `WITHDRAWN` (الساحب = الطالب بالتعريف). */
    makerChecker: check(
      "chk_control_request_maker_checker",
      sql`${t.decidedByUserId} IS NULL OR ${t.status} = 'WITHDRAWN' OR ${t.decidedByUserId} <> ${t.requestedByUserId}`,
    ),
    /** الرفضُ يلزمه ملاحظةٌ نصّية (تُعرض للطالب فيفهم لماذا رُفض ويصحّح). */
    rejectNeedsNote: check(
      "chk_control_request_reject_needs_note",
      sql`${t.status} <> 'REJECTED' OR (${t.decisionNote} IS NOT NULL AND CHAR_LENGTH(TRIM(${t.decisionNote})) > 0)`,
    ),
  }),
);

export type ControlRequest = typeof controlRequests.$inferSelect;

export type InsertControlRequest = typeof controlRequests.$inferInsert;
