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
  datetime,
  json,
  index,
  unique,
  foreignKey,
  check,
  customType,
  type AnyMySqlColumn,
} from "drizzle-orm/mysql-core";
import { sql } from "drizzle-orm";
import { branches, users } from "./coreAndIdentity";
import { shifts } from "./salesAndReturns";
import { accountingEntries, receipts } from "./cashAndAccounting";

/** Raw binary storage for small, validated documents that must travel with DB backups. */
const mediumblob = customType<{ data: Buffer; driverData: Buffer }>({
  dataType: () => "mediumblob",
  fromDriver: (value) => (Buffer.isBuffer(value) ? value : Buffer.from(value)),
});

/* ============================ الموارد البشرية ============================ */

export const employees = mysqlTable(
  "employees",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    userId: int("userId").references(() => users.id),
    branchId: bigint("branchId", { mode: "number" }).references(
      () => branches.id,
    ),
    firstName: varchar("firstName", { length: 100 }).notNull(),
    lastName: varchar("lastName", { length: 100 }).notNull(),
    email: varchar("email", { length: 100 }).unique(),
    phone: varchar("phone", { length: 20 }),
    position: varchar("position", { length: 100 }),
    department: varchar("department", { length: 100 }),
    salary: decimal("salary", { precision: 15, scale: 2 }), // الراتب الأساس (لذوي الراتب الشهري)
    hireDate: date("hireDate", { mode: "string" }),
    isActive: boolean("isActive").default(true),

    // —— HR v1: تفاصيل الموظف الكاملة (كلها اختيارية — هجرة إضافية آمنة) ——
    /** الاسم رباعي: firstName(الأول) + fatherName(الأب) + grandfatherName(الجد) + lastName(اللقب). */
    fatherName: varchar("fatherName", { length: 100 }),
    grandfatherName: varchar("grandfatherName", { length: 100 }),
    /** المدير المباشر (مرجع لموظف آخر — بلا قيد FB لتجنّب دورة تعريف ذاتية؛ يُتحقَّق في الخدمة). */
    managerId: bigint("managerId", { mode: "number" }),
    /** طريقة الأجر: شهري (راتب أساس + بدلات) أو بالساعة (سعر ساعة لكل يوم). */
    payType: mysqlEnum("payType", ["monthly", "hourly"])
      .default("monthly")
      .notNull(),
    allowances: decimal("allowances", { precision: 15, scale: 2 }).default("0"),
    /** سعر الساعة لكل يوم لموظفي الساعة: {"الأحد":5000,...} (أجر اليوم = ساعات × سعر ذلك اليوم). */
    dayRates: json("dayRates"),
    /**
     * جدول الدوام الأسبوعيّ لهذا الموظف: ساعات كل يوم بأسماء الأيام العربية (0139)
     *   {"الأحد":8,"الاثنين":8,"الثلاثاء":8,"الأربعاء":8,"الخميس":8,"الجمعة":4,"السبت":0}
     *
     * **صفر ساعة = يوم راحة** — فالمفهومان (الراحة والساعات) واحدٌ لا اثنان. استبدل
     * `restDays`+`dailyHours` من 0138 لأن الواقع أغنى منهما: الجمعة عند المالك **يوم دوام
     * بساعات أقلّ** يحدّدها، لا راحةً ولا يوماً كاملاً — وهو ما عجز النموذج القديم عن تمثيله.
     *
     * منه يُشتقّ مقام سعر الساعة: مجموع ساعات أيام الشهر وفق هذا الجدول.
     * null = يُستعمل الجدول الافتراضي العامّ في hrAttendanceSettings.
     */
    workSchedule: json("workSchedule"),
    /**
     * إعفاءٌ من الحضور — راتبٌ ثابت (0141، قرار المالك ٣١/٧). للمُلّاك ولمن لا جهاز له.
     * مع تفعيل الأجر بالحضور، غير المُعفى بلا بصمات يُحتسب شهراً كاملاً غياباً فيقبض صفراً.
     * **صريح لا مُخمَّن**: الإعفاء التلقائيّ لمن لا بصمات له كان سيُعفي صامتاً موظفاً
     * تعطّل جهازه فيقبض عن غيابٍ حقيقيّ. الإعفاء من الحضور وحده — الإجازات والسلف تبقى.
     */
    attendanceExempt: boolean("attendanceExempt").default(false).notNull(),
    /** حالة التوظيف (مستقلة عن isActive للحذف الناعم). */
    employmentStatus: mysqlEnum("employmentStatus", [
      "active",
      "leave",
      "terminated",
    ])
      .default("active")
      .notNull(),
    gender: varchar("gender", { length: 10 }),
    birthDate: date("birthDate", { mode: "string" }),
    maritalStatus: varchar("maritalStatus", { length: 20 }),
    nationality: varchar("nationality", { length: 50 }),
    governorate: varchar("governorate", { length: 80 }),
    district: varchar("district", { length: 120 }),
    addressLandmark: varchar("addressLandmark", { length: 255 }),
    // 0018: UNIQUE(nationalId) — يسمح بتعدّد NULL، يفرض التفرّد على القيم الفعلية فقط (حارس بنيوي ضدّ ازدواج الموظف).
    nationalId: varchar("nationalId", { length: 40 }),
    emergencyContactName: varchar("emergencyContactName", { length: 150 }),
    emergencyContactPhone: varchar("emergencyContactPhone", { length: 20 }),
    /** لون شارة/أفاتار الموظف في الواجهة. */
    colorTag: varchar("colorTag", { length: 20 }),
    /** صورة الموظف (base64 مضغوط أو مفتاح — مثل صور المنتجات). */
    photoUrl: mediumtext("photoUrl"),
    /** المؤهلات الدراسية: [{degree,major,school,year,gpa}]. */
    education: json("education"),
    annualLeaveBalance: decimal("annualLeaveBalance", { precision: 12, scale: 2 }).default("0.00"),
    sickLeaveBalance: decimal("sickLeaveBalance", { precision: 12, scale: 2 }).default("0.00"),
    preferredPayoutMethod: mysqlEnum("preferredPayoutMethod", [
      "CASH",
      "CARD",
      "TRANSFER",
      "WALLET",
    ])
      .default("CASH")
      .notNull(),
    terminationDate: date("terminationDate", { mode: "string" }),
    terminationReason: varchar("terminationReason", { length: 255 }),

    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  (table) => ({
    branchIdx: index("idx_emp_branch").on(table.branchId),
    activeIdx: index("idx_emp_active").on(table.isActive),
    statusIdx: index("idx_emp_status").on(table.employmentStatus),
    deptIdx: index("idx_emp_dept").on(table.department),
    // 0018: تفرّد الرقم الوطني (تعدّد NULL مسموح). أُضيف يدوياً في migration 0018.
    nationalIdUq: unique("uq_employee_national_id").on(table.nationalId),
    // 0021: علاقة واحد-لواحد بين الموظف وحساب النظام (تعدّد NULL مسموح ⇒ موظفو «بلا حساب» غير متأثرين).
    userIdUq: unique("uq_employee_user").on(table.userId),
  }),
);

export type Employee = typeof employees.$inferSelect;

export type InsertEmployee = typeof employees.$inferInsert;

export const attendance = mysqlTable(
  "attendance",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    employeeId: bigint("employeeId", { mode: "number" })
      .notNull()
      .references(() => employees.id),
    branchId: bigint("branchId", { mode: "number" })
      .notNull()
      .default(1)
      .references(() => branches.id),
    attendanceDate: date("attendanceDate", { mode: "string" }).notNull(),
    checkIn: timestamp("checkIn"),
    checkOut: timestamp("checkOut"),
    status: mysqlEnum("attendanceStatus", [
      "PRESENT",
      "ABSENT",
      "LATE",
      "LEAVE",
    ]).notNull(),
    notes: text("notes"),
    // HR — نظام الساعات: ساعات اليوم + سعر الساعة (لقطة وقت التسجيل) + الأجر المحسوب + مصدر التسجيل.
    hours: decimal("hours", { precision: 6, scale: 2 }),
    hourlyRate: decimal("hourlyRate", { precision: 15, scale: 2 }),
    amount: decimal("amount", { precision: 15, scale: 2 }),
    source: varchar("source", { length: 20 }).default("fingerprint"), // fingerprint | manual
    /**
     * يومٌ ينقصه إغلاق (عدد بصمات فرديّ) — 0137. لا يُخمَّن أجره ولا يمرّ صامتاً بصفر ساعات:
     * يُوسَم ليصحّحه المدير يدوياً قبل إغلاق الشهر. التصحيح اليدوي يُطفئ الوسم.
     */
    needsReview: boolean("needsReview").default(false).notNull(),
    reviewReason: varchar("reviewReason", { length: 120 }),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  (table) => ({
    employeeIdx: index("idx_att_employee").on(table.employeeId),
    branchIdx: index("idx_attendance_branch").on(table.branchId),
    dateIdx: index("idx_att_date").on(table.attendanceDate),
    // طابور التصحيح: الأيام الناقصة قليلة وسط آلاف الصفوف ⇒ فهرس جزئيّ المعنى على العلم+التاريخ.
    reviewIdx: index("idx_att_review").on(
      table.needsReview,
      table.attendanceDate,
    ),
    // مفتاح فريد ليوم/موظف: يضمن سجلّ حضور واحد لكل (موظف، تاريخ) فيمنع ازدواج
    // الصفوف الذي يضاعف ساعات/مبالغ مسيّر الرواتب (تكامل مالي). يدعم UPSERT الخدمة.
    employeeDateUq: unique("uq_att_employee_date").on(
      table.employeeId,
      table.attendanceDate,
    ),
  }),
);

export type Attendance = typeof attendance.$inferSelect;

export type InsertAttendance = typeof attendance.$inferInsert;

/* ============================ الموارد البشرية — الرواتب/الإجازات/التوظيف/البصمة/الترقيات ============================ */

/* مسيّر الرواتب الشهري (مسودة → معتمد → مدفوع). عند «الدفع» تُرحَّل قيود مصروف رواتب للدفتر (خزينة، لا وردية). */
export const payrollRuns = mysqlTable(
  "payrollRuns",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    period: varchar("period", { length: 7 }).notNull(), // YYYY-MM
    branchId: bigint("branchId", { mode: "number" }).references(
      () => branches.id,
    ),
    status: mysqlEnum("payrollStatus", [
      "draft",
      "approved",
      "paid",
      "cancelled",
    ])
      .default("draft")
      .notNull(),
    /** Immutable approval generation. Reopen increments this before re-approval. */
    revisionNo: int("revisionNo").default(0).notNull(),
    snapshotVersion: int("snapshotVersion").default(2).notNull(),
    /** Civil Baghdad service-period end date used for the accrual journal. */
    accrualDate: date("accrualDate", { mode: "string" }),
    /** Accountant-approved legal inputs, frozen with the run (automatic rates remain off). */
    legalPolicySnapshot: json("legalPolicySnapshot").$type<
      Record<string, unknown>
    >(),
    legalPolicyHash: char("legalPolicyHash", { length: 64 }),
    approvalSnapshotHash: char("approvalSnapshotHash", { length: 64 }),
    employeeCount: int("employeeCount").default(0).notNull(),
    totalGross: decimal("totalGross", { precision: 15, scale: 2 })
      .default("0")
      .notNull(),
    totalOvertime: decimal("totalOvertime", { precision: 15, scale: 2 })
      .default("0")
      .notNull(),
    // commissions (٦/٧/٢٦): مجموع بنود العمولة الملتقطة من تشغيلة العمولات المعتمدة لنفس الشهر
    // (totalNet يشملها أصلاً — عمود مستقل للعرض والتدقيق). هجرة 0051.
    totalCommission: decimal("totalCommission", { precision: 15, scale: 2 })
      .default("0")
      .notNull(),
    totalDeductions: decimal("totalDeductions", { precision: 15, scale: 2 })
      .default("0")
      .notNull(),
    totalNet: decimal("totalNet", { precision: 15, scale: 2 })
      .default("0")
      .notNull(),
    // ── مجاميع المكوّنات القانونية (البند ④، هجرة 0098) — للعرض/التدقيق. 0 ما لم يُفعَّل المكوّن ────
    // حصّتا الموظف (مُتضمَّنتان في totalDeductions) — عمودان مستقلّان للتفصيل.
    totalSocialSecurityEmployee: decimal("totalSocialSecurityEmployee", {
      precision: 15,
      scale: 2,
    })
      .default("0")
      .notNull(),
    totalIncomeTax: decimal("totalIncomeTax", { precision: 15, scale: 2 })
      .default("0")
      .notNull(),
    // كلفة رب العمل + استحقاق نهاية الخدمة (خارج totalNet/totalDeductions — التزامات على الشركة).
    totalSocialSecurityEmployer: decimal("totalSocialSecurityEmployer", {
      precision: 15,
      scale: 2,
    })
      .default("0")
      .notNull(),
    totalEndOfServiceAccrual: decimal("totalEndOfServiceAccrual", {
      precision: 15,
      scale: 2,
    })
      .default("0")
      .notNull(),
    notes: text("notes"),
    createdBy: int("createdBy").references(() => users.id),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    approvedAt: timestamp("approvedAt"),
    // SOD-01/02: مُعتمِد ودافع المسيّر — لإنفاذ «صانع≠مدقّق» وإثبات الهوية في السجلّ المالي الثابت
    // (كان الاعتماد/الدفع لا يُسجّلان مَن نفّذهما ⇒ تعذّر إثبات وجود مُعتمِد مستقلّ).
    approvedBy: int("approvedBy").references(() => users.id),
    paidBy: int("paidBy").references(() => users.id),
    paidAt: timestamp("paidAt"),
    cancelledBy: int("cancelledBy").references(() => users.id),
    cancelledAt: timestamp("cancelledAt"),
    cancelReason: varchar("cancelReason", { length: 255 }),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  (t) => ({
    // HR-PAY-01 (تدقيق ٢٠/٦/٢٦): UNIQUE(period) — نموذج «مسيّر واحد شهريّاً لكل الشركة» (قرار المالك).
    // كان (period,branchId) [G12] يُتيح مسيّراً لكل فرع بينما generatePayroll يُحمّل كل موظّفي الشركة
    // ⇒ فرعان يولّدان مسيّرين كلٌّ يدفع لكل موظّف (دفع مزدوج). التفرّد بالشهر وحده يَمنعه ذرّياً
    // (الفحص المسبق غير قافل؛ القيد الفريد هو الحارس + الراوتر يُحوّل ER_DUP_ENTRY إلى CONFLICT).
    periodUq: unique("uq_payroll_period").on(t.period),
    statusIdx: index("idx_payroll_status").on(t.status),
  }),
);

export type PayrollRun = typeof payrollRuns.$inferSelect;

export type InsertPayrollRun = typeof payrollRuns.$inferInsert;

/* بند مسيّر لكل موظف (لقطة الأجر وقت توليد المسيّر). */
export const payrollItems = mysqlTable(
  "payrollItems",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    runId: bigint("runId", { mode: "number" })
      .notNull()
      .references(() => payrollRuns.id),
    employeeId: bigint("employeeId", { mode: "number" })
      .notNull()
      .references(() => employees.id),
    /** Frozen at generation/approval; null means an explicitly GLOBAL legacy item. */
    branchIdSnapshot: bigint("branchIdSnapshot", { mode: "number" }).references(
      () => branches.id,
    ),
    revisionNo: int("revisionNo").default(0).notNull(),
    snapshotVersion: int("snapshotVersion").default(2).notNull(),
    payType: varchar("payType", { length: 10 }).notNull(), // monthly | hourly
    hours: decimal("hours", { precision: 8, scale: 2 }),
    gross: decimal("gross", { precision: 15, scale: 2 }).default("0").notNull(),
    spotBonus: decimal("spotBonus", { precision: 15, scale: 2 })
      .default("0.00")
      .notNull(),
    leaveEncashment: decimal("leaveEncashment", { precision: 15, scale: 2 })
      .default("0.00")
      .notNull(),
    leaveDeduction: decimal("leaveDeduction", { precision: 15, scale: 2 })
      .default("0.00")
      .notNull(),
    suspensionDeduction: decimal("suspensionDeduction", {
      precision: 15,
      scale: 2,
    })
      .default("0.00")
      .notNull(),
    contractSalarySnapshot: decimal("contractSalarySnapshot", {
      precision: 15,
      scale: 2,
    }),
    allowances: decimal("allowances", { precision: 15, scale: 2 })
      .default("0")
      .notNull(),
    overtime: decimal("overtime", { precision: 15, scale: 2 })
      .default("0")
      .notNull(),
    // commissions (٦/٧/٢٦): عمولة المبيعات الملتقطة من سطر تشغيلة العمولات المعتمدة لنفس الشهر —
    // للقراءة فقط في المسيّر (تعديلها = إعادة احتساب التشغيلة قبل التوليد). net = gross + overtime
    // + commission − deductions. هجرة 0051.
    commission: decimal("commission", { precision: 15, scale: 2 })
      .default("0")
      .notNull(),
    deductions: decimal("deductions", { precision: 15, scale: 2 })
      .default("0")
      .notNull(),
    /** Wage-only reductions; advances and statutory withholdings stay classified below. */
    wageReduction: decimal("wageReduction", { precision: 15, scale: 2 })
      .default("0")
      .notNull(),
    /** False for older items whose penalty breakdown was not captured. */
    penaltySnapshotComplete: boolean("penaltySnapshotComplete")
      .default(false)
      .notNull(),
    // بند 12ج (٧/٧): جزء الاستقطاع الآتي من سلف الموظف (مُتضمَّن في deductions لا إضافة عليها) —
    // يُملأ تلقائياً عند التوليد من employeeAdvances النشطة، وعند صرف التشغيلة يُنقص أرصدتها. هجرة 0056.
    advanceDeduction: decimal("advanceDeduction", { precision: 15, scale: 2 })
      .default("0")
      .notNull(),
    // ── المكوّنات القانونية العراقية (البند ④، هجرة 0098) — لقطة قيمة كل مكوّن وقت التوليد ────────
    // كلها **معطَّلة افتراضياً** (payrollLegalSettings) ⇒ 0 ما لم يُفعّلها المالك ⇒ صفر انحدار.
    // حصّة الموظف من الضمان الاجتماعي (**مُتضمَّنة في deductions** ⇒ تُنقص net). هجرة 0098.
    socialSecurityEmployee: decimal("socialSecurityEmployee", {
      precision: 15,
      scale: 2,
    })
      .default("0")
      .notNull(),
    // ضريبة الدخل المستقطعة (**مُتضمَّنة في deductions** ⇒ تُنقص net). هجرة 0098.
    incomeTax: decimal("incomeTax", { precision: 15, scale: 2 })
      .default("0")
      .notNull(),
    // حصّة رب العمل من الضمان الاجتماعي — **كلفة على الشركة، لا تُخصَم من الموظف** (خارج deductions/net). عرض فقط.
    socialSecurityEmployer: decimal("socialSecurityEmployer", {
      precision: 15,
      scale: 2,
    })
      .default("0")
      .notNull(),
    // استحقاق مكافأة نهاية الخدمة المتراكم لهذا الشهر — **التزام يُعرَض، لا يُخصَم ولا يُصرَف هنا**
    // (الصرف الفعليّ عند الفصل عبر تسوية نهاية الخدمة القائمة — لا ازدواج). عرض فقط، خارج deductions/net.
    endOfServiceAccrual: decimal("endOfServiceAccrual", {
      precision: 15,
      scale: 2,
    })
      .default("0")
      .notNull(),
    net: decimal("net", { precision: 15, scale: 2 }).default("0").notNull(),
    snapshotHash: char("snapshotHash", { length: 64 }),
    note: varchar("note", { length: 255 }),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  (t) => ({
    runIdx: index("idx_payitem_run").on(t.runId),
    empIdx: index("idx_payitem_emp").on(t.employeeId),
    branchRevisionIdx: index("idx_payitem_branch_revision").on(
      t.branchIdSnapshot,
      t.revisionNo,
    ),
    wageReductionNonnegative: check(
      "chk_payitem_wage_reduction_nonnegative",
      sql`${t.wageReduction} >= 0`,
    ),
  }),
);

export type PayrollItem = typeof payrollItems.$inferSelect;

export type InsertPayrollItem = typeof payrollItems.$inferInsert;

/**
 * Independent payroll sub-ledger. Remaining balances, not journal totals, are
 * the governing operational source for payroll liabilities.
 */
export const payrollObligations = mysqlTable(
  "payrollObligations",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    runId: bigint("runId", { mode: "number" }).references(() => payrollRuns.id),
    itemId: bigint("itemId", { mode: "number" }).references(
      () => payrollItems.id,
    ),
    employeeId: bigint("employeeId", { mode: "number" }).references(
      () => employees.id,
    ),
    /** Explicit source link for end-of-service obligations (0188). */
    terminationId: bigint("terminationId", { mode: "number" }),
    /** Immutable location grain; null is the explicit GLOBAL opening/legacy grain. */
    branchIdSnapshot: bigint("branchIdSnapshot", { mode: "number" }).references(
      () => branches.id,
    ),
    revisionNo: int("revisionNo").default(0).notNull(),
    kind: mysqlEnum("payrollObligationKind", [
      "SALARY_NET",
      "INCOME_TAX",
      "SOCIAL_SECURITY",
      "EOS_PROVISION",
    ]).notNull(),
    originalAmount: decimal("originalAmount", {
      precision: 15,
      scale: 2,
    }).notNull(),
    remainingAmount: decimal("remainingAmount", {
      precision: 15,
      scale: 2,
    }).notNull(),
    dueDate: date("dueDate", { mode: "string" }),
    status: mysqlEnum("payrollObligationStatus", [
      "OPEN",
      "PARTIAL",
      "SETTLED",
      "REVERSED",
    ])
      .default("OPEN")
      .notNull(),
    sourceType: mysqlEnum("payrollObligationSourceType", [
      "PAYROLL_APPROVAL",
      "OPENING_CERTIFICATE",
      "TERMINATION",
    ]).notNull(),
    /** Canonical idempotency key; required even when run/item are absent at opening. */
    sourceKey: varchar("sourceKey", { length: 191 }).notNull(),
    authorityName: varchar("authorityName", { length: 200 }),
    authorityReference: varchar("authorityReference", { length: 191 }),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  (t) => ({
    sourceKeyUq: unique("uq_payroll_obligation_source").on(t.sourceKey),
    approvalRevisionUq: unique("uq_payroll_obligation_revision").on(
      t.runId,
      t.itemId,
      t.revisionNo,
      t.kind,
    ),
    runStatusIdx: index("idx_payroll_obligation_run_status").on(
      t.runId,
      t.revisionNo,
      t.status,
    ),
    employeeKindIdx: index("idx_payroll_obligation_employee_kind").on(
      t.employeeId,
      t.kind,
    ),
    terminationKindUq: unique("uq_payroll_obligation_termination_kind").on(
      t.terminationId,
      t.kind,
    ),
    branchKindIdx: index("idx_payroll_obligation_branch_kind").on(
      t.branchIdSnapshot,
      t.kind,
    ),
    positiveOriginal: check(
      "chk_payroll_obligation_positive_original",
      sql`${t.originalAmount} > 0`,
    ),
    remainingRange: check(
      "chk_payroll_obligation_remaining_range",
      sql`${t.remainingAmount} >= 0 AND ${t.remainingAmount} <= ${t.originalAmount}`,
    ),
    statusBalance: check(
      "chk_payroll_obligation_status_balance",
      sql`(
        (${t.status} = 'OPEN' AND ${t.remainingAmount} = ${t.originalAmount}) OR
        (${t.status} = 'PARTIAL' AND ${t.remainingAmount} > 0 AND ${t.remainingAmount} < ${t.originalAmount}) OR
        (${t.status} IN ('SETTLED','REVERSED') AND ${t.remainingAmount} = 0)
      )`,
    ),
    approvalSource: check(
      "chk_payroll_obligation_approval_source",
      sql`${t.sourceType} <> 'PAYROLL_APPROVAL' OR (${t.runId} IS NOT NULL AND ${t.itemId} IS NOT NULL)`,
    ),
  }),
);

export type PayrollObligation = typeof payrollObligations.$inferSelect;

export type InsertPayrollObligation = typeof payrollObligations.$inferInsert;

/** Maker/checker request that carries tax or social-security money to an authority. */
export const payrollRemittanceRequests = mysqlTable(
  "payrollRemittanceRequests",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    kind: mysqlEnum("payrollRemittanceKind", [
      "INCOME_TAX",
      "SOCIAL_SECURITY",
    ]).notNull(),
    payingBranchId: bigint("payingBranchId", { mode: "number" })
      .notNull()
      .references(() => branches.id),
    requestedAmount: decimal("requestedAmount", {
      precision: 15,
      scale: 2,
    }).notNull(),
    authorityName: varchar("authorityName", { length: 200 }).notNull(),
    referenceNumber: varchar("referenceNumber", { length: 100 }).notNull(),
    supportingDocumentUrl: mediumtext("supportingDocumentUrl").notNull(),
    status: mysqlEnum("payrollRemittanceStatus", [
      "PENDING",
      "APPROVED",
      "PAID",
      "REJECTED",
      "REVERSED",
    ])
      .default("PENDING")
      .notNull(),
    sourceKey: varchar("sourceKey", { length: 191 }).notNull(),
    receiptId: bigint("receiptId", { mode: "number" }).references(
      () => receipts.id,
    ),
    createdBy: int("createdBy")
      .notNull()
      .references(() => users.id),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    approvedBy: int("approvedBy").references(() => users.id),
    approvedAt: timestamp("approvedAt"),
    paidBy: int("paidBy").references(() => users.id),
    paidAt: timestamp("paidAt"),
    rejectedBy: int("rejectedBy").references(() => users.id),
    rejectedAt: timestamp("rejectedAt"),
    rejectionReason: varchar("rejectionReason", { length: 255 }),
    reversedBy: int("reversedBy").references(() => users.id),
    reversedAt: timestamp("reversedAt"),
    reversalReason: varchar("reversalReason", { length: 255 }),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  (t) => ({
    sourceKeyUq: unique("uq_payroll_remittance_source").on(t.sourceKey),
    receiptUq: unique("uq_payroll_remittance_receipt").on(t.receiptId),
    statusKindIdx: index("idx_payroll_remittance_status_kind").on(
      t.status,
      t.kind,
    ),
    branchIdx: index("idx_payroll_remittance_branch").on(t.payingBranchId),
    positiveAmount: check(
      "chk_payroll_remittance_positive_amount",
      sql`${t.requestedAmount} > 0`,
    ),
    // ⭐ قرار المالك (٣/٩/٢٦): لا اعتماد ثانٍ بعد المالك — قيدُ maker-checker السابق
    // (`chk_payroll_remittance_maker_checker`) أُسقط بالهجرة 0333؛ راجع التعليق الموازي
    // على `chk_purchase_return_request_maker_checker`.
  }),
);

export type PayrollRemittanceRequest =
  typeof payrollRemittanceRequests.$inferSelect;

export type InsertPayrollRemittanceRequest =
  typeof payrollRemittanceRequests.$inferInsert;

/** Explicit bridge between a frozen payroll event and its simplified accounting entry. */
export const payrollAccountingEvents = mysqlTable(
  "payrollAccountingEvents",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    runId: bigint("runId", { mode: "number" }).references(() => payrollRuns.id),
    obligationId: bigint("obligationId", { mode: "number" }).references(
      () => payrollObligations.id,
    ),
    remittanceRequestId: bigint("remittanceRequestId", {
      mode: "number",
    }),
    /** End-of-service source link; deferred callback resolves the declaration cycle. */
    terminationId: bigint("terminationId", { mode: "number" }),
    branchIdSnapshot: bigint("branchIdSnapshot", { mode: "number" }).references(
      () => branches.id,
    ),
    revisionNo: int("revisionNo").default(0).notNull(),
    eventKind: mysqlEnum("payrollAccountingEventKind", [
      "ACCRUAL",
      "ACCRUAL_REVERSAL",
      "SALARY_PAYMENT",
      "SALARY_PAYMENT_RETURN",
      "TAX_REMITTANCE",
      "SOCIAL_SECURITY_REMITTANCE",
      "REMITTANCE_RETURN",
      "EOS_SETTLEMENT",
      "EOS_SETTLEMENT_REVERSAL",
    ]).notNull(),
    accountingEntryId: bigint("accountingEntryId", {
      mode: "number",
    }).notNull(),
    receiptId: bigint("receiptId", { mode: "number" }).references(
      () => receipts.id,
    ),
    reversalOfId: bigint("reversalOfId", { mode: "number" }),
    sourceKey: varchar("sourceKey", { length: 191 }).notNull(),
    sourceHash: char("sourceHash", { length: 64 }).notNull(),
    /** Versioned salary settlement evidence; null preserves unclassified legacy events. */
    settlementEvidence: json("settlementEvidence"),
    occurredAt: timestamp("occurredAt").notNull(),
    createdBy: int("createdBy")
      .notNull()
      .references(() => users.id),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  (t) => ({
    sourceKeyUq: unique("uq_payroll_accounting_event_source").on(t.sourceKey),
    accountingEntryUq: unique("uq_payroll_accounting_event_entry").on(
      t.accountingEntryId,
    ),
    reversalUq: unique("uq_payroll_event_reversal_once").on(t.reversalOfId),
    runRevisionIdx: index("idx_payroll_event_run_revision").on(
      t.runId,
      t.revisionNo,
      t.eventKind,
    ),
    obligationIdx: index("idx_payroll_event_obligation").on(t.obligationId),
    remittanceIdx: index("idx_payroll_event_remittance").on(
      t.remittanceRequestId,
    ),
    terminationIdx: index("idx_payroll_event_termination").on(t.terminationId),
    receiptIdx: index("idx_payroll_event_receipt").on(t.receiptId),
    remittanceFk: foreignKey({
      name: "fk_payroll_event_remittance",
      columns: [t.remittanceRequestId],
      foreignColumns: [payrollRemittanceRequests.id],
    }),
    accountingEntryFk: foreignKey({
      name: "fk_payroll_event_entry",
      columns: [t.accountingEntryId],
      foreignColumns: [accountingEntries.id],
    }),
    reversalFk: foreignKey({
      name: "fk_payroll_event_reversal",
      columns: [t.reversalOfId],
      foreignColumns: [t.id],
    }),
    reversalShape: check(
      "chk_payroll_event_reversal_shape",
      sql`(
        (${t.eventKind} IN ('ACCRUAL_REVERSAL','SALARY_PAYMENT_RETURN','REMITTANCE_RETURN','EOS_SETTLEMENT_REVERSAL') AND ${t.reversalOfId} IS NOT NULL) OR
        (${t.eventKind} NOT IN ('ACCRUAL_REVERSAL','SALARY_PAYMENT_RETURN','REMITTANCE_RETURN','EOS_SETTLEMENT_REVERSAL') AND ${t.reversalOfId} IS NULL)
      )`,
    ),
  }),
);

export type PayrollAccountingEvent =
  typeof payrollAccountingEvents.$inferSelect;

export type InsertPayrollAccountingEvent =
  typeof payrollAccountingEvents.$inferInsert;

/** Append-only applications and reversals against payroll obligations. */
export const payrollObligationAllocations = mysqlTable(
  "payrollObligationAllocations",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    obligationId: bigint("obligationId", { mode: "number" }).notNull(),
    accountingEventId: bigint("accountingEventId", {
      mode: "number",
    }).notNull(),
    remittanceRequestId: bigint("remittanceRequestId", {
      mode: "number",
    }),
    direction: mysqlEnum("payrollAllocationDirection", ["APPLY", "REVERSE"])
      .default("APPLY")
      .notNull(),
    amount: decimal("amount", { precision: 15, scale: 2 }).notNull(),
    reversalOfId: bigint("reversalOfId", { mode: "number" }),
    sourceKey: varchar("sourceKey", { length: 191 }).notNull(),
    occurredAt: timestamp("occurredAt").notNull(),
    createdBy: int("createdBy")
      .notNull()
      .references(() => users.id),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  (t) => ({
    sourceKeyUq: unique("uq_payroll_allocation_source").on(t.sourceKey),
    obligationEventUq: unique("uq_payroll_allocation_event").on(
      t.obligationId,
      t.accountingEventId,
      t.direction,
    ),
    reversalUq: unique("uq_payroll_allocation_reversal_once").on(
      t.reversalOfId,
    ),
    obligationTimeIdx: index("idx_payroll_allocation_obligation_time").on(
      t.obligationId,
      t.occurredAt,
    ),
    remittanceIdx: index("idx_payroll_allocation_remittance").on(
      t.remittanceRequestId,
    ),
    obligationFk: foreignKey({
      name: "fk_payroll_allocation_obligation",
      columns: [t.obligationId],
      foreignColumns: [payrollObligations.id],
    }),
    accountingEventFk: foreignKey({
      name: "fk_payroll_allocation_event",
      columns: [t.accountingEventId],
      foreignColumns: [payrollAccountingEvents.id],
    }),
    remittanceFk: foreignKey({
      name: "fk_payroll_allocation_remittance",
      columns: [t.remittanceRequestId],
      foreignColumns: [payrollRemittanceRequests.id],
    }),
    reversalFk: foreignKey({
      name: "fk_payroll_allocation_reversal",
      columns: [t.reversalOfId],
      foreignColumns: [t.id],
    }),
    positiveAmount: check(
      "chk_payroll_allocation_positive_amount",
      sql`${t.amount} > 0`,
    ),
    reversalShape: check(
      "chk_payroll_allocation_reversal_shape",
      sql`(
        (${t.direction} = 'REVERSE' AND ${t.reversalOfId} IS NOT NULL) OR
        (${t.direction} = 'APPLY' AND ${t.reversalOfId} IS NULL)
      )`,
    ),
  }),
);

export type PayrollObligationAllocation =
  typeof payrollObligationAllocations.$inferSelect;

export type InsertPayrollObligationAllocation =
  typeof payrollObligationAllocations.$inferInsert;

/* ============================ الأهداف والعمولات (commissions) ============================ */

/**
 * خطة عمولات: أساس الاحتساب + نمط الشرائح. الأساس المنفَّذ NET_SALES فقط (صافي المبيعات
 * المفوترة − المرتجعات، قرار المالك ٦/٧/٢٦) — COLLECTED/PROFIT محجوزان والمحرّك يرفضهما صراحةً.
 * لا حذف صلب (أسطر التشغيلات المعتمدة والإسنادات التاريخية تُشير إليها) — تعطيل فقط.
 */
export const commissionPlans = mysqlTable(
  "commissionPlans",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    name: varchar("name", { length: 120 }).notNull(),
    basis: mysqlEnum("commissionBasis", ["NET_SALES", "COLLECTED", "PROFIT"])
      .default("NET_SALES")
      .notNull(),
    // TARGET_PCT: عتبة الشريحة = نسبة تحقيق الهدف الشهري ٪ ؛ AMOUNT_SLAB: العتبة = صافي مبيعات بالدينار.
    tierMode: mysqlEnum("commissionTierMode", ["TARGET_PCT", "AMOUNT_SLAB"])
      .default("TARGET_PCT")
      .notNull(),
    /** مبلغ مقطوع لكل فاتورة مؤهّلة (بديل أو مكمّل للنسبة المئوية — قرار المالك). */
    perInvoiceFixedAmount: decimal("perInvoiceFixedAmount", { precision: 15, scale: 2 })
      .default("0.00")
      .notNull(),
    /** الحد الأدنى لصافي الفاتورة المؤهّلة لاستحقاق المبلغ المقطوع لكل فاتورة. */
    perInvoiceMinNetAmount: decimal("perInvoiceMinNetAmount", { precision: 15, scale: 2 })
      .default("0.00")
      .notNull(),
    /** مكافأة مقطوعة لكل أمر شغل منجز/مفوتر. */
    bountyPerWorkOrder: decimal("bountyPerWorkOrder", { precision: 15, scale: 2 })
      .default("0.00")
      .notNull(),
    /** مكافأة مقطوعة لكل طلب متجر إلكتروني مجهّز. */
    bountyPerOnlineOrder: decimal("bountyPerOnlineOrder", { precision: 15, scale: 2 })
      .default("0.00")
      .notNull(),
    /** حافز انضباط الكاشير الشهري عند بقاء العجز تحت العتبة. */
    cashierBalancingAllowance: decimal("cashierBalancingAllowance", { precision: 15, scale: 2 })
      .default("0.00")
      .notNull(),
    /** عتبة العجز التراكمي الشهري التي تُسقط حافز انضباط الكاشير. */
    cashierDisqualificationThreshold: decimal("cashierDisqualificationThreshold", { precision: 15, scale: 2 })
      .default("0.00")
      .notNull(),
    isActive: boolean("isActive").default(true).notNull(),
    notes: varchar("notes", { length: 255 }),
    createdBy: int("createdBy").references(() => users.id),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  (t) => ({
    activeIdx: index("idx_cplan_active").on(t.isActive),
  }),
);

export type CommissionPlan = typeof commissionPlans.$inferSelect;

export type InsertCommissionPlan = typeof commissionPlans.$inferInsert;

/**
 * سياسات توزيع نسب الإسناد بين الأدوار (فرع محدد أو السياسة العامة scopeKey = 0).
 */
export const commissionAttributionPolicies = mysqlTable(
  "commissionAttributionPolicies",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    branchId: bigint("branchId", { mode: "number" }).references(() => branches.id),
    scopeKey: bigint("scopeKey", { mode: "number" })
      .generatedAlwaysAs(sql`(COALESCE(\`branchId\`, 0))`, { mode: "stored" })
      .notNull(),
    workOrderTechnicianPct: decimal("workOrderTechnicianPct", { precision: 5, scale: 2 })
      .default("0.00")
      .notNull(),
    receptionDraftSplitPct: decimal("receptionDraftSplitPct", { precision: 5, scale: 2 })
      .default("50.00")
      .notNull(),
    updatedBy: int("updatedBy").references(() => users.id),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  (t) => ({
    scopeUq: unique("uq_comm_attr_policy_scope").on(t.scopeKey),
    branchIdx: index("idx_comm_attr_policy_branch").on(t.branchId),
  }),
);

export type CommissionAttributionPolicy = typeof commissionAttributionPolicies.$inferSelect;

/**
 * شرائح الخطة (تصاعدية بالعتبة): بلوغ العتبة يمنح ratePct على **كامل** الأساس الفعلي + مكافأة
 * مقطوعة — لا شرائح هامشية (بساطة يفهمها الموظف). رتابة النِّسَب/المكافآت تُفرَض في الخدمة
 * (منع «بِع أكثر تربح أقل»).
 */
export const commissionPlanTiers = mysqlTable(
  "commissionPlanTiers",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    planId: bigint("planId", { mode: "number" })
      .notNull()
      .references(() => commissionPlans.id, { onDelete: "cascade" }),
    sort: int("sort").notNull(), // 0..n تصاعدياً مع threshold — يُخزَّن في لقطة السطر (tierIndex).
    threshold: decimal("threshold", { precision: 15, scale: 2 }).notNull(),
    ratePct: decimal("ratePct", { precision: 7, scale: 4 })
      .default("0")
      .notNull(),
    fixedBonus: decimal("fixedBonus", { precision: 15, scale: 2 })
      .default("0")
      .notNull(),
  },
  (t) => ({
    planSortUq: unique("uq_ctier_plan_sort").on(t.planId, t.sort),
    planThresholdUq: unique("uq_ctier_plan_threshold").on(
      t.planId,
      t.threshold,
    ),
  }),
);

export type CommissionPlanTier = typeof commissionPlanTiers.$inferSelect;

export type InsertCommissionPlanTier = typeof commissionPlanTiers.$inferInsert;

/**
 * إسناد خطة لموظف بفترات شهرية [effectiveFrom..effectiveTo] شاملةً، effectiveTo=NULL = مفتوح.
 * إسناد مفتوح واحد لكل موظف — التداخل يُمنع تطبيقياً تحت قفل FOR UPDATE على صفّ الموظف
 * (MySQL بلا قيد استبعاد مدى). يشترط employees.userId (نسبة المبيعات تتبع users.id في الدفتر).
 */
export const commissionAssignments = mysqlTable(
  "commissionAssignments",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    employeeId: bigint("employeeId", { mode: "number" })
      .notNull()
      .references(() => employees.id),
    planId: bigint("planId", { mode: "number" })
      .notNull()
      .references(() => commissionPlans.id),
    effectiveFrom: varchar("effectiveFrom", { length: 7 }).notNull(), // YYYY-MM
    effectiveTo: varchar("effectiveTo", { length: 7 }), // NULL = مفتوح
    createdBy: int("createdBy").references(() => users.id),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  (t) => ({
    empFromIdx: index("idx_cassign_emp_from").on(t.employeeId, t.effectiveFrom),
    planIdx: index("idx_cassign_plan").on(t.planId),
  }),
);

export type CommissionAssignment = typeof commissionAssignments.$inferSelect;

export type InsertCommissionAssignment =
  typeof commissionAssignments.$inferInsert;

/** هدف مبيعات شهري لموظف (دينار، صافي مبيعات). هدف واحد لكل (موظف × شهر). */
export const salesTargets = mysqlTable(
  "salesTargets",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    employeeId: bigint("employeeId", { mode: "number" })
      .notNull()
      .references(() => employees.id),
    period: varchar("period", { length: 7 }).notNull(), // YYYY-MM
    targetAmount: decimal("targetAmount", {
      precision: 15,
      scale: 2,
    }).notNull(),
    notes: varchar("notes", { length: 255 }),
    createdBy: int("createdBy").references(() => users.id),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  (t) => ({
    empPeriodUq: unique("uq_target_emp_period").on(t.employeeId, t.period),
    periodIdx: index("idx_target_period").on(t.period),
  }),
);

export type SalesTarget = typeof salesTargets.$inferSelect;

export type InsertSalesTarget = typeof salesTargets.$inferInsert;

/** هدف مبيعات شهري اختياري على مستوى الفرع (دينار، صافي مبيعات). هدف واحد لكل (فرع × شهر). */
export const branchSalesTargets = mysqlTable(
  "branchSalesTargets",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    branchId: bigint("branchId", { mode: "number" })
      .notNull()
      .references(() => branches.id),
    period: varchar("period", { length: 7 }).notNull(), // YYYY-MM
    targetAmount: decimal("targetAmount", {
      precision: 15,
      scale: 2,
    }).notNull(),
    notes: varchar("notes", { length: 255 }),
    createdBy: int("createdBy").references(() => users.id),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  (t) => ({
    branchPeriodUq: unique("uq_branch_target_period").on(t.branchId, t.period),
    periodIdx: index("idx_branch_target_period").on(t.period),
  }),
);

export type BranchSalesTarget = typeof branchSalesTargets.$inferSelect;

export type InsertBranchSalesTarget = typeof branchSalesTargets.$inferInsert;

/**
 * تشغيلة عمولات شهرية (مسودة → معتمدة) — مرآة مسيّر الرواتب: UNIQUE(period) شركةً كاملةً
 * (يطابق uq_payroll_period كي يلتقطها مسيّر الشهر نفسه)، SOD (المعتمِد ≠ المحتسِب)،
 * والدفع ليس هنا — payrollRunId يُثبَّت داخل معاملة توليد المسيّر عند الالتقاط
 * (ON DELETE SET NULL ⇒ حذف مسودة المسيّر يفكّ الربط فيُلتقط مجدداً بلا ازدواج).
 */
export const commissionRuns = mysqlTable(
  "commissionRuns",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    period: varchar("period", { length: 7 }).notNull(), // YYYY-MM
    status: mysqlEnum("commissionRunStatus", ["draft", "approved"])
      .default("draft")
      .notNull(),
    version: int("version").default(1).notNull(),
    employeeCount: int("employeeCount").default(0).notNull(),
    totalBaseSales: decimal("totalBaseSales", { precision: 15, scale: 2 })
      .default("0")
      .notNull(),
    totalBaseReturns: decimal("totalBaseReturns", { precision: 15, scale: 2 })
      .default("0")
      .notNull(),
    totalCommission: decimal("totalCommission", { precision: 15, scale: 2 })
      .default("0")
      .notNull(),
    payrollRunId: bigint("payrollRunId", { mode: "number" }).references(
      () => payrollRuns.id,
      { onDelete: "set null" },
    ),
    computedAt: timestamp("computedAt").defaultNow().notNull(), // يُحدَّث عند كل إعادة احتساب.
    notes: text("notes"),
    createdBy: int("createdBy").references(() => users.id),
    approvedBy: int("approvedBy").references(() => users.id),
    approvedAt: timestamp("approvedAt"),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  (t) => ({
    periodUq: unique("uq_commission_period").on(t.period),
    statusIdx: index("idx_commission_status").on(t.status),
  }),
);

export type CommissionRun = typeof commissionRuns.$inferSelect;

export type InsertCommissionRun = typeof commissionRuns.$inferInsert;

/**
 * سطر تشغيلة لموظف — **لقطة كاملة** وقت الاحتساب (الأساس/الهدف/الشريحة/النِّسَب) لا مراجع حيّة:
 * تعديل الخطط/الأهداف لاحقاً لا يغيّر تشغيلة معتمدة. الترحيل السالب: carryOut(P) ≤ 0 يصبح
 * carryIn(P+1) — استرداد المرتجعات بلا عكس رواتب. يُكتب سطر لكل موظف مؤهَّل حتى بصفر نشاط
 * (يحفظ سلسلة الترحيل واكتمال الالتقاط في المسيّر).
 */
export const commissionRunLines = mysqlTable(
  "commissionRunLines",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    runId: bigint("runId", { mode: "number" })
      .notNull()
      .references(() => commissionRuns.id),
    employeeId: bigint("employeeId", { mode: "number" })
      .notNull()
      .references(() => employees.id),
    userId: int("userId").notNull(), // لقطة users.id المنسوب إليه البيع وقت الاحتساب.
    branchId: bigint("branchId", { mode: "number" }), // لقطة employees.branchId وقت الاحتساب.
    baseSales: decimal("baseSales", { precision: 15, scale: 2 })
      .default("0")
      .notNull(), // Σ SALE.revenue (موجب)
    baseReturns: decimal("baseReturns", { precision: 15, scale: 2 })
      .default("0")
      .notNull(), // Σ |RETURN.revenue| (موجب)
    // بضاعة الأمانة (ش٣، هجرة 0094): لقطة خصم حصص المودِعين من الوعاء (العمولة على الهامش فقط).
    baseConsignDeduction: decimal("baseConsignDeduction", {
      precision: 15,
      scale: 2,
    })
      .default("0")
      .notNull(),
    carryIn: decimal("carryIn", { precision: 15, scale: 2 })
      .default("0")
      .notNull(), // موقَّع (≤ 0 من عجز سابق)
    effectiveBase: decimal("effectiveBase", { precision: 15, scale: 2 })
      .default("0")
      .notNull(),
    carryOut: decimal("carryOut", { precision: 15, scale: 2 })
      .default("0")
      .notNull(), // موقَّع (≤ 0)
    targetAmount: decimal("targetAmount", { precision: 15, scale: 2 }), // لقطة؛ NULL = لا هدف لهذا الشهر.
    achievementPct: decimal("achievementPct", { precision: 9, scale: 2 }), // NULL حين لا هدف.
    planId: bigint("planId", { mode: "number" })
      .notNull()
      .references(() => commissionPlans.id), // لقطة.
    tierIndex: int("tierIndex"), // sort الشريحة المطبَّقة؛ NULL = لم تُبلَغ أي شريحة.
    ratePct: decimal("ratePct", { precision: 7, scale: 4 })
      .default("0")
      .notNull(), // لقطة.
    fixedBonus: decimal("fixedBonus", { precision: 15, scale: 2 })
      .default("0")
      .notNull(), // لقطة.
    commissionAmount: decimal("commissionAmount", { precision: 15, scale: 2 })
      .default("0")
      .notNull(),
    // تفكيك للواجهة/التدقيق: {invoiceCount, returnCount, planName, tierThreshold, formula}.
    detail: json("detail"),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  (t) => ({
    runEmpUq: unique("uq_cline_run_emp").on(t.runId, t.employeeId),
    empIdx: index("idx_cline_emp").on(t.employeeId),
  }),
);

export type CommissionRunLine = typeof commissionRunLines.$inferSelect;

export type InsertCommissionRunLine = typeof commissionRunLines.$inferInsert;

/* طلبات الإجازات (تخصم من رصيد الموظف عند الموافقة على المدفوعة منها). */
export const leaveRequests = mysqlTable(
  "leaveRequests",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    employeeId: bigint("employeeId", { mode: "number" })
      .notNull()
      .references(() => employees.id),
    leaveType: varchar("leaveType", { length: 30 }).notNull(), // سنوية | مرضية | أمومة | بدون راتب
    paid: boolean("paid").default(true).notNull(),
    fromDate: date("fromDate", { mode: "string" }).notNull(),
    toDate: date("toDate", { mode: "string" }).notNull(),
    days: int("days").notNull(),
    status: mysqlEnum("leaveStatus", ["pending", "approved", "rejected"])
      .default("pending")
      .notNull(),
    reason: text("reason"),
    requestedAt: timestamp("requestedAt").defaultNow().notNull(),
    decidedBy: int("decidedBy").references(() => users.id),
    decidedAt: timestamp("decidedAt"),
  },
  (t) => ({
    empIdx: index("idx_leave_emp").on(t.employeeId),
    statusIdx: index("idx_leave_status").on(t.status),
  }),
);

export type LeaveRequest = typeof leaveRequests.$inferSelect;

export type InsertLeaveRequest = typeof leaveRequests.$inferInsert;

/* الوظائف الشاغرة — معرض التوظيف العام (/apply): يُنشئها فريق HR، يُنشَر منها ما هو مفتوح للتقديم. */
export const jobVacancies = mysqlTable(
  "jobVacancies",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    title: varchar("title", { length: 200 }).notNull(),
    department: varchar("department", { length: 120 }),
    employmentType: varchar("employmentType", { length: 30 })
      .default("full_time")
      .notNull(),
    location: varchar("location", { length: 200 }),
    branchId: bigint("branchId", { mode: "number" }).references(
      () => branches.id,
    ),
    // سطرٌ تشويقي قصير يظهر على البطاقة قبل التفاصيل.
    summary: varchar("summary", { length: 400 }),
    description: text("description"),
    requirements: text("requirements"),
    // عدد الشواغر المتاحة لهذه الوظيفة (لأغراض العرض الداخلي فقط).
    openings: int("openings").default(1).notNull(),
    // صورة الوظيفة (data URL مضغوط) — MEDIUMTEXT يتّسع لها بهامش واسع كصور المنتجات.
    imageUrl: mediumtext("imageUrl"),
    isPublished: boolean("isPublished").default(false).notNull(),
    // ترتيب يدوي للعرض على المعرض (الأصغر أولاً).
    sortOrder: int("sortOrder").default(0).notNull(),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  (t) => ({ pubIdx: index("idx_vacancy_published").on(t.isPublished) }),
);

export type JobVacancy = typeof jobVacancies.$inferSelect;

export type InsertJobVacancy = typeof jobVacancies.$inferInsert;

/* المتقدّمون للوظائف (رابط خارجي عام + استمارة ورقية تُدخَل يدوياً) + مسار مراحل. */
export const jobApplicants = mysqlTable(
  "jobApplicants",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    name: varchar("name", { length: 200 }).notNull(),
    jobTitle: varchar("jobTitle", { length: 200 }),
    // ملكية مستقرة للمتقدّم حتى عند التقديم العام أو حذف الوظيفة لاحقاً؛
    // لا تُشتق الصلاحية من vacancyId الاختياري لأنه قد يصبح NULL.
    branchId: bigint("branchId", { mode: "number" }).references(
      () => branches.id,
      { onDelete: "set null" },
    ),
    // ربط اختياري بالوظيفة الشاغرة التي قدّم المتقدّم عليها (إن قدّم عبر بطاقة في المعرض).
    vacancyId: bigint("vacancyId", { mode: "number" }).references(
      () => jobVacancies.id,
    ),
    source: varchar("source", { length: 20 }).default("external").notNull(), // external | paper | archive
    stage: mysqlEnum("applicantStage", [
      "new",
      "review",
      "interview",
      "accepted",
      "rejected",
      "archived",
    ])
      .default("new")
      .notNull(),
    appliedDate: date("appliedDate", { mode: "string" }),
    phone: varchar("phone", { length: 20 }),
    whatsappPhone: varchar("whatsappPhone", { length: 20 }),
    email: varchar("email", { length: 120 }),
    birthDate: date("birthDate", { mode: "string" }),
    gender: varchar("gender", { length: 16 }),
    maritalStatus: varchar("maritalStatus", { length: 24 }),
    governorate: varchar("governorate", { length: 80 }),
    district: varchar("district", { length: 120 }),
    degree: varchar("degree", { length: 40 }),
    major: varchar("major", { length: 160 }),
    availabilityStatus: varchar("availabilityStatus", { length: 30 }),
    experience: varchar("experience", { length: 120 }),
    previousEmployer: varchar("previousEmployer", { length: 200 }),
    education: varchar("education", { length: 200 }),
    skills: varchar("skills", { length: 500 }),
    residentialAddress: varchar("residentialAddress", { length: 300 }),
    department: varchar("department", { length: 120 }),
    preferredBranch: varchar("preferredBranch", { length: 120 }),
    employmentType: varchar("employmentType", { length: 30 }),
    shiftPreference: varchar("shiftPreference", { length: 30 }),
    expectedSalary: decimal("expectedSalary", { precision: 15, scale: 2 }),
    availableFrom: date("availableFrom", { mode: "string" }),
    portfolioUrl: varchar("portfolioUrl", { length: 500 }),
    // 0018: DB-level CHECK (rating BETWEEN 0 AND 5، يسمح بـNULL) أُضيف في migration 0018.
    rating: int("rating").default(0),
    interviewDate: date("interviewDate", { mode: "string" }),
    rejectionReason: varchar("rejectionReason", { length: 500 }),
    convertedEmployeeId: int("convertedEmployeeId"),
    notes: text("notes"),
    hrNotes: text("hrNotes"),
    cvFileKey: varchar("cvFileKey", { length: 512 }),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  (t) => ({
    stageIdx: index("idx_applicant_stage").on(t.stage),
    branchIdx: index("idx_applicant_branch").on(t.branchId, t.createdAt),
  }),
);

export type JobApplicant = typeof jobApplicants.$inferSelect;

export type InsertJobApplicant = typeof jobApplicants.$inferInsert;

/**
 * CV bytes are isolated from applicant list queries so normal HR screens never
 * pull multi-megabyte blobs. `publicKey` is random and non-sequential; download
 * still requires an authenticated HR reader and vacancy-branch authorization.
 */
export const jobApplicantCvFiles = mysqlTable(
  "jobApplicantCvFiles",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    applicantId: bigint("applicantId", { mode: "number" })
      .notNull()
      .references(() => jobApplicants.id, { onDelete: "cascade" }),
    publicKey: char("publicKey", { length: 43 }).notNull(),
    fileName: varchar("fileName", { length: 180 }).notNull(),
    mimeType: varchar("mimeType", { length: 100 }).notNull(),
    sizeBytes: int("sizeBytes").notNull(),
    bytes: mediumblob("bytes").notNull(),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  (t) => ({
    applicantUnique: unique("uq_jobApplicantCv_applicant").on(t.applicantId),
    publicKeyUnique: unique("uq_jobApplicantCv_publicKey").on(t.publicKey),
  }),
);

export type JobApplicantCvFile = typeof jobApplicantCvFiles.$inferSelect;

export type InsertJobApplicantCvFile = typeof jobApplicantCvFiles.$inferInsert;

/* أجهزة البصمة (الموارد البشرية) + شاشة الهجرة من المزوّد المدفوع إلى خادم الرؤية. */
/**
 * إعدادات احتساب الحضور (صفّ مفرد id=1) — 0137.
 * الوردية الليلية العابرة منتصف الليل نادرة في المطبعة (قرار مالك) ⇒ **معطَّلة افتراضياً**:
 * تفعيلها يجعل بصمة الفجر تُغلق وردية أمس بدل أن تفتح يوماً جديداً بصفر ساعات.
 */
export const hrAttendanceSettings = mysqlTable("hrAttendanceSettings", {
  id: int("id").primaryKey().default(1),
  /**
   * سقف الساعات المعقولة لليوم (0139): «لا توجد ساعات عمل ٢٠ ولا ١٨ ولا حتى ١٦» (قرار
   * المالك). يومٌ يتجاوزه يُقصّ عنده ويُوسَم «يحتاج تصحيح» — بصمةٌ منسيّة أو خللُ ساعةٍ
   * في الجهاز يُنتج فترةً وهمية تُدفَع أجرَ عملٍ لم يقع.
   */
  maxDailyHours: decimal("maxDailyHours", { precision: 5, scale: 2 })
    .default("12.00")
    .notNull(),
  /**
   * الأجر بالحضور (0138) — قرار مالك: «الذي يحضر له راتب، والذي غاب لا راتب لغيابه»،
   * والاحتساب **بالساعات**: سعر ساعة الشهريّ = راتبه ÷ ساعات دوامه في الشهر،
   * وأجرُه = ساعات حضوره الفعلية × ذلك السعر.
   * **معطَّل افتراضياً**: تفعيله بأثرٍ رجعيّ قبل تشغيل الجهاز يُظهر الجميع غائبين
   * ويُصفّر رواتبهم — لذا يلزمه تاريخُ سريانٍ صريح ولا يُخصَم قبله إطلاقاً.
   */
  attendancePayEnabled: boolean("attendancePayEnabled")
    .default(false)
    .notNull(),
  attendancePayFrom: date("attendancePayFrom", { mode: "string" }),
  /**
   * الوردية الليلية العابرة منتصف الليل (0185) — **معطَّلة افتراضياً** (قرار مالك: نادرة
   * في المطبعة). كان هذا المفتاح موصوفاً في تعليقات المخطط والخدمة والموجّه والواجهة
   * **بلا عمودٍ ولا تنفيذ** — أي ميزةٌ موثَّقة معدومة (تدقيق ١٧/٨): وردية 22:00→06:00
   * تُسجَّل يومين ببصمةٍ واحدة لكلٍّ ⇒ صفر ساعات وصفر أجر لليلة عملٍ كاملة.
   *
   * تغييرُه **لا يعيد حساب الماضي** — الأيام المطويّة تبقى كما هي؛ وما يصل بعده يُحتسب
   * بالسياسة الجديدة (مسيّرات سابقة قد تكون بُنيت على الأرقام القديمة).
   */
  nightShiftEnabled: boolean("nightShiftEnabled").default(false).notNull(),
  /** ساعةُ الفصل (0-23): بصمةٌ قبلها تُغلق وردية اليوم السابق ولا تفتح يوماً جديداً. */
  nightShiftCutoffHour: int("nightShiftCutoffHour").default(8).notNull(),
  updatedBy: int("updatedBy").references(() => users.id),
  updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
});

export type HrAttendanceSettings = typeof hrAttendanceSettings.$inferSelect;

export const hrFingerprintDevices = mysqlTable(
  "hrFingerprintDevices",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    name: varchar("name", { length: 200 }).notNull(),
    model: varchar("model", { length: 120 }),
    location: varchar("location", { length: 200 }),
    branchId: bigint("branchId", { mode: "number" }).references(
      () => branches.id,
    ),
    deviceCode: varchar("deviceCode", { length: 60 }),
    ip: varchar("ip", { length: 64 }),
    port: int("port"),
    /** الخادم الحالي الذي يرفع له الجهاز (المزوّد المدفوع قبل الهجرة، خادم الرؤية بعدها). */
    serverHost: varchar("serverHost", { length: 120 }),
    serverPort: int("serverPort"),
    migrated: boolean("migrated").default(false).notNull(),
    status: varchar("status", { length: 12 }).default("offline"), // online | offline
    usersCount: int("usersCount").default(0),
    recordsCount: int("recordsCount").default(0),
    firmware: varchar("firmware", { length: 60 }),
    /* —— مزامنة حقيقية (0089) —— */
    /** الرقم التسلسلي الفعلي الذي يعرّف الجهاز نفسه به في المصافحة (SN) — مفتاح التوثيق الوحيد. */
    serialNumber: varchar("serialNumber", { length: 64 }),
    /** بروتوكول الجهاز: AIFACE_WS (عائلة AI518/AiFace — WebSocket JSON) | ZKTECO_PUSH (iclock HTTP). */
    protocol: varchar("protocol", { length: 20 })
      .default("AIFACE_WS")
      .notNull(),
    /** بوابة القبول: جهاز مجهول SN يُسجَّل تلقائياً معطَّلاً ولا تُقبل بصماته حتى يعتمده مدير. */
    enabled: boolean("enabled").default(true).notNull(),
    /** آخر إشارة حياة (مصافحة/نبض/دفعة) — مصدر حالة متصل/منقطع الحقيقية في الشاشة. */
    lastSeenAt: timestamp("lastSeenAt"),
    lastHandshakeAt: timestamp("lastHandshakeAt"),
    /** آخر بصمة مستلمة (توقيت الجهاز المحلي كنص). */
    lastPunchAt: datetime("lastPunchAt", { mode: "string" }),
    /** ما أبلغه الجهاز عن نفسه في المصافحة (موديل/عدادات/فيرموير) — عرضٌ صادق بدل الإدخال اليدوي. */
    devInfo: json("devInfo"),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  (t) => ({
    migratedIdx: index("idx_fpdev_migrated").on(t.migrated),
    // تفرّد SN على القيم الفعلية فقط (NULL متعدد مسموح للصفوف اليدوية القديمة).
    serialUq: unique("uq_fpdev_serial").on(t.serialNumber),
  }),
);

export type HrFingerprintDevice = typeof hrFingerprintDevices.$inferSelect;

export type InsertHrFingerprintDevice =
  typeof hrFingerprintDevices.$inferInsert;

/**
 * محاولات الاتصال الواردة من **مصدر (عنوان) غير موثوق** — أساس مبدأ «العنوان يُتعلَّم لا يُكتَب».
 *
 * سبب الوجود (عطل ١١/٨/٢٦): مزوّد الإنترنت يغيّر عنوان المتجر العامّ دورياً (‎.9.235 ⇒ ‎.10.138
 * ⇒ ‎.10.103)، فتصدّ بوّابتا الأمان الجهازَ **بصمت**؛ ولأنّ العنوان الموثوق مكتوبٌ يدوياً في
 * مكانين (‎.env بلا شاشة + عمود ip بلا شاشة) كان التعافي يتطلّب SSH. هذا الجدول يحوّل المحاولة
 * المرفوضة من سطرِ سجلٍّ يُدفن إلى **واقعةٍ مرئية قابلة للحسم**: تُعتمَد تلقائياً متى عزّزتها
 * جلسةُ موظّفٍ مُصادَقٍ من العنوان نفسه (نفس حدّ الثقة، مُحدَّثاً بدل أن يتعفّن)، وإلّا ظهرت
 * في الشاشة لاعتمادٍ بنقرة.
 *
 * القيد الفريد (serialNumber, ip) = صفٌّ واحد لكلّ مصدر مهما تكرّرت المحاولات — الجهاز يقرع
 * كلّ ~٢٠٠م.ث عند الرفض، فلولاه لأُغرق الجدول بآلاف الصفوف في ساعة.
 */
export const hrDeviceOriginAttempts = mysqlTable(
  "hrDeviceOriginAttempts",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    /** الجهاز المطابق للرقم التسلسلي إن وُجد (null = رقم تسلسليّ مجهول تماماً). */
    deviceId: bigint("deviceId", { mode: "number" }).references(
      () => hrFingerprintDevices.id,
    ),
    serialNumber: varchar("serialNumber", { length: 64 }).notNull(),
    ip: varchar("ip", { length: 64 }).notNull(),
    /** قرار البوّابة وقت آخر محاولة: IP_MISMATCH | UNBOUND | NETWORK_BLOCKED | SERIAL_MISMATCH… */
    decision: varchar("decision", { length: 32 }).notNull(),
    attemptCount: int("attemptCount").default(1).notNull(),
    firstSeenAt: timestamp("firstSeenAt").defaultNow().notNull(),
    lastSeenAt: timestamp("lastSeenAt").defaultNow().notNull(),
    /** null = معلّقة تنتظر قراراً؛ غير null = حُسمت (اعتماداً أو صرفاً). */
    resolvedAt: timestamp("resolvedAt"),
    /** AUTO = اعتُمد بقرينة جلسة مُصادَقة · MANUAL = اعتمده مدير من الشاشة · DISMISSED = صُرف. */
    resolution: varchar("resolution", { length: 16 }),
    resolvedBy: int("resolvedBy").references(() => users.id),
  },
  (t) => ({
    originUq: unique("uq_hr_origin_sn_ip").on(t.serialNumber, t.ip),
    pendingIdx: index("idx_hr_origin_pending").on(t.resolvedAt, t.lastSeenAt),
  }),
);

export type HrDeviceOriginAttempt = typeof hrDeviceOriginAttempts.$inferSelect;

/**
 * البصمات الخام كما وصلت من الأجهزة — «التخزين الخام أولاً»: لا تضيع بصمة أبداً ولا تتكرّر.
 * القيد الفريد (serialNumber, enrollId, punchAt) = idempotency: الجهاز يعيد دفع سجلاته
 * بعد كل انقطاع، والإدراج المكرَّر يُهمَل بصمت (نمط uq_invoice_source في المبيعات).
 * punchAt توقيت حائط محلي من ساعة الجهاز (datetime نصي — لا تحويل مناطق زمنية، §businessDay).
 */
export const hrAttendancePunches = mysqlTable(
  "hrAttendancePunches",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    deviceId: bigint("deviceId", { mode: "number" }).references(
      () => hrFingerprintDevices.id,
    ),
    serialNumber: varchar("serialNumber", { length: 64 }).notNull(),
    /** رقم المستخدم داخل الجهاز (enrollid/PIN) — يُحلّ إلى موظف عبر hrDeviceUsers.employeeId. */
    enrollId: int("enrollId").notNull(),
    punchAt: datetime("punchAt", { mode: "string" }).notNull(),
    /** وسيلة التحقق كما أبلغها الجهاز: face | card | pwd | fp | غيرها. */
    mode: varchar("mode", { length: 12 }),
    /** اتجاه التسجيل إن أبلغه الجهاز: in | out (كثير من الأجهزة لا تفرّق — تبقى null). */
    inOut: varchar("inOut", { length: 8 }),
    /** الموظف المحلول لحظة الاستلام (null = غير مربوط ⇒ طابور مراجعة، لا يُرمى). */
    employeeId: bigint("employeeId", { mode: "number" }).references(
      () => employees.id,
    ),
    /** لحظة الطيّ في سجل attendance (null = بانتظار المعالجة). */
    processedAt: timestamp("processedAt"),
    /** سبب تعذّر الطيّ إن حدث (موظف منتهي الخدمة، غير مربوط...) — تشخيص لا تخمين. */
    processNote: varchar("processNote", { length: 200 }),
    /** الحمولة الأصلية كما وصلت (تشخيص/إعادة معالجة عند تحسين السائقين). */
    raw: json("raw"),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  (t) => ({
    punchUq: unique("uq_punch_sn_enroll_time").on(
      t.serialNumber,
      t.enrollId,
      t.punchAt,
    ),
    unprocessedIdx: index("idx_punch_unprocessed").on(t.processedAt),
    employeeDateIdx: index("idx_punch_employee_time").on(
      t.employeeId,
      t.punchAt,
    ),
    deviceIdx: index("idx_punch_device").on(t.deviceId),
  }),
);

export type HrAttendancePunch = typeof hrAttendancePunches.$inferSelect;

/**
 * مرآة مستخدمي كل جهاز + نسخة احتياطية من قوالبهم (وجه/بصمة/بطاقة) + الربط بالموظف.
 * الربط (deviceId, enrollId) → employeeId هو مصدر حقيقة تحويل البصمة إلى حضور،
 * والنسخة الاحتياطية للقوالب تعني: جهاز تالف ⇒ جهاز جديد + دفع القوالب إليه، لا إعادة تسجيل أحد.
 */
export const hrDeviceUsers = mysqlTable(
  "hrDeviceUsers",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    deviceId: bigint("deviceId", { mode: "number" })
      .notNull()
      .references(() => hrFingerprintDevices.id),
    enrollId: int("enrollId").notNull(),
    /** الاسم كما هو مخزّن في الجهاز (قد يختلف عن اسم الموظف الرسمي). */
    name: varchar("name", { length: 120 }),
    isAdmin: boolean("isAdmin").default(false).notNull(),
    cardNo: varchar("cardNo", { length: 40 }),
    /** قوالب التحقق المسحوبة احتياطياً: { "<backupnum>": record } — وجه/بصمة/كلمة مرور. */
    backupData: json("backupData"),
    /** الموظف المربوط — التحويل بصمة→حضور يمرّ حصراً من هنا. */
    employeeId: bigint("employeeId", { mode: "number" }).references(
      () => employees.id,
    ),
    /**
     * سريان الربط: لا تُنسَب للموظف أيّ بصمة أقدم من هذا التاريخ (0136).
     * ضروري لأن أرقام الأجهزة تُعاد استعمالها — رقم ٧ كان لموظف غادر ثم أُعطي لموظف جديد،
     * وبلا هذا الحدّ كان سحب تاريخ الجهاز (getalllog) ينسب حضور السابق للاحق فيدخل راتبه.
     * null = بلا حدّ (سلوك ما قبل 0136 — يُستعمل فقط حين لا يُعرف تاريخ المباشرة).
     */
    effectiveFrom: date("effectiveFrom", { mode: "string" }),
    /**
     * انتهاء سريان الربط (0207) — **مرآةُ `effectiveFrom`، والطرفُ الذي كان مفقوداً**.
     *
     * كان إنهاءُ الخدمة يُصفّر `employeeId` **فوراً** أياً كان تاريخ الإنهاء، وهو الطبيعيّ أن
     * يقع يومَ العمل الأخير نفسه ⇒ بصماتُ ذلك اليوم تصل بلا صاحبٍ فتُسجَّل **صفر ساعات**،
     * ولا أحد يلاحظ لأن أجر شهر الفصل يُكتب يدوياً في تسوية نهاية الخدمة (تدقيق ١٧/٨، بند ٢١).
     *
     * فبدل قطع الربط، يُحدّ: تُنسَب البصمات حتى هذا التاريخ **شاملاً**، وما بعده لا يُنسَب —
     * فيُحفظ اليوم الأخير ويبقى الحارسُ ضدّ إعادة استعمال رقم الجهاز قائماً.
     * null = ربطٌ سارٍ بلا نهاية (الحالة الطبيعية لموظفٍ على رأس العمل).
     */
    effectiveTo: date("effectiveTo", { mode: "string" }),
    syncedAt: timestamp("syncedAt"),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  (t) => ({
    deviceEnrollUq: unique("uq_devuser_device_enroll").on(
      t.deviceId,
      t.enrollId,
    ),
    // 0136: تقابل أحاديّ لكل جهاز — موظفٌ واحد لكل رقم (uq أعلاه) ورقمٌ واحد لكل موظف (هنا).
    // بدونه يُربط الموظف برقمين على الجهاز نفسه ⇒ الطيّ يُنتج يومَي حضور منفصلين لنفس الشخص
    // فتتضاعف ساعاته في مسيّر الرواتب. تعدّد NULL مسموح ⇒ صفوف غير مربوطة لا تتأثر.
    deviceEmployeeUq: unique("uq_devuser_device_employee").on(
      t.deviceId,
      t.employeeId,
    ),
    employeeIdx: index("idx_devuser_employee").on(t.employeeId),
  }),
);

export type HrDeviceUser = typeof hrDeviceUsers.$inferSelect;

/**
 * طابور أوامر الخادم→الجهاز (مزامنة وقت، سحب السجل الكامل، سحب/دفع مستخدمين، إعادة تشغيل).
 * الجهاز عميلٌ يبادر بالاتصال (خلف NAT) ⇒ الأوامر تُصفّ هنا وتُدفع إليه لحظة اتصاله/نبضه.
 */
export const hrDeviceCommands = mysqlTable(
  "hrDeviceCommands",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    deviceId: bigint("deviceId", { mode: "number" })
      .notNull()
      .references(() => hrFingerprintDevices.id),
    cmd: varchar("cmd", { length: 30 }).notNull(),
    payload: json("payload"),
    status: mysqlEnum("status", ["queued", "sent", "done", "failed"])
      .default("queued")
      .notNull(),
    result: json("result"),
    error: text("error"),
    createdBy: int("createdBy").references(() => users.id),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    sentAt: timestamp("sentAt"),
    doneAt: timestamp("doneAt"),
  },
  (t) => ({
    deviceStatusIdx: index("idx_devcmd_device_status").on(t.deviceId, t.status),
  }),
);

export type HrDeviceCommand = typeof hrDeviceCommands.$inferSelect;

/* الترقيات (اعتمادها يحدّث مسمّى/راتب الموظف). */
export const employeePromotions = mysqlTable(
  "employeePromotions",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    employeeId: bigint("employeeId", { mode: "number" })
      .notNull()
      .references(() => employees.id),
    fromTitle: varchar("fromTitle", { length: 150 }),
    toTitle: varchar("toTitle", { length: 150 }).notNull(),
    fromSalary: decimal("fromSalary", { precision: 15, scale: 2 }),
    toSalary: decimal("toSalary", { precision: 15, scale: 2 }),
    effectiveDate: date("effectiveDate", { mode: "string" }).notNull(),
    reason: varchar("reason", { length: 255 }),
    status: mysqlEnum("promotionStatus", [
      "pending",
      "approved",
      "cancelled",
      "rejected",
    ])
      .default("pending")
      .notNull(),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    approvedAt: timestamp("approvedAt"),
    approvedBy: int("approvedBy").references(() => users.id),
    cancelledBy: int("cancelledBy"),
    cancelledAt: timestamp("cancelledAt"),
    cancelReason: varchar("cancelReason", { length: 255 }),
    // SOD (تدقيق ١٧/٧): مُنشئ الترقية لفرض «المعتمِد ≠ المُنشئ»؛ appliedAt يميّز المطبَّقة على راتب
    // الموظف عن المؤجَّلة (effectiveDate مستقبليّ) التي تُطبَّق عند بلوغ تاريخها.
    createdBy: int("createdBy").references(() => users.id),
    appliedAt: timestamp("appliedAt"),
    // حزمة الأجر (0143): البصمة الأجرية الكاملة قبل/بعد — الراتب والبدلات وجدول الدوام
    // وأسعار الأيام والإعفاء وطريقة الأجر. كانت الترقية تحمل الراتب وحده، فبقيت بقيةُ
    // الحقول الحاملة للأجر بلا مسارِ تغييرٍ مزدوج الاعتماد. `toWage` هو **الهدف كاملاً**
    // لا رقعةً جزئية ⇒ تطبيقُه عند الاعتماد قطعيٌّ لا يحتاج دمجاً بحالةٍ تغيّرت بينهما.
    fromWage: json("fromWage"),
    toWage: json("toWage"),
  },
  (t) => ({
    empIdx: index("idx_promo_emp").on(t.employeeId),
    cancelledByIdx: index("idx_promo_cancelled_by").on(t.cancelledBy),
    cancelledByFk: foreignKey({
      columns: [t.cancelledBy],
      foreignColumns: [users.id],
      name: "fk_emp_promo_cancelled_by",
    }).onDelete("no action"),
  }),
);

export type EmployeePromotion = typeof employeePromotions.$inferSelect;

export type InsertEmployeePromotion = typeof employeePromotions.$inferInsert;

/* إنهاء الخدمات (إكماله يضع الموظف «منتهي الخدمة» + تاريخ + تسوية). */
export const employeeTerminations = mysqlTable(
  "employeeTerminations",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    employeeId: bigint("employeeId", { mode: "number" })
      .notNull()
      .references(() => employees.id),
    terminationType: varchar("terminationType", { length: 30 }).notNull(), // انتهاء عقد | استقالة | فصل
    lastDay: date("lastDay", { mode: "string" }).notNull(),
    settlement: decimal("settlement", { precision: 15, scale: 2 })
      .default("0")
      .notNull(),
    // 0190: gross-to-net values are explicit human-approved inputs; no legal
    // rate is inferred. settlement remains the server-derived cash payout.
    earnedGrossWages: decimal("earnedGrossWages", {
      precision: 15,
      scale: 2,
    })
      .default("0")
      .notNull(),
    wageReductions: decimal("wageReductions", { precision: 15, scale: 2 })
      .default("0")
      .notNull(),
    advanceRecovery: decimal("advanceRecovery", { precision: 15, scale: 2 })
      .default("0")
      .notNull(),
    penaltyRecovery: decimal("penaltyRecovery", { precision: 15, scale: 2 })
      .default("0.00")
      .notNull(),
    commissionClawbackRecovery: decimal("commissionClawbackRecovery", {
      precision: 15,
      scale: 2,
    })
      .default("0.00")
      .notNull(),
    /** Immutable active-advance balance immediately after recognition; bound into settlementSnapshotHash. */
    remainingAdvanceAtRecognition: decimal("remainingAdvanceAtRecognition", {
      precision: 15,
      scale: 2,
    })
      .default("0")
      .notNull(),
    incomeTax: decimal("incomeTax", { precision: 15, scale: 2 })
      .default("0")
      .notNull(),
    employeeSocialSecurity: decimal("employeeSocialSecurity", {
      precision: 15,
      scale: 2,
    })
      .default("0")
      .notNull(),
    employerSocialSecurity: decimal("employerSocialSecurity", {
      precision: 15,
      scale: 2,
    })
      .default("0")
      .notNull(),
    leaveCompensation: decimal("leaveCompensation", {
      precision: 15,
      scale: 2,
    })
      .default("0")
      .notNull(),
    noticeCompensation: decimal("noticeCompensation", {
      precision: 15,
      scale: 2,
    })
      .default("0")
      .notNull(),
    eosBenefit: decimal("eosBenefit", { precision: 15, scale: 2 })
      .default("0")
      .notNull(),
    otherSettlement: decimal("otherSettlement", { precision: 15, scale: 2 })
      .default("0")
      .notNull(),
    otherSettlementLabel: varchar("otherSettlementLabel", { length: 120 }),
    settlementEvidenceNote: varchar("settlementEvidenceNote", {
      length: 500,
    }).notNull(),
    zeroAmountsAttested: boolean("zeroAmountsAttested")
      .default(false)
      .notNull(),
    settlementPaymentMethod: varchar("settlementPaymentMethod", { length: 20 })
      .default("CASH")
      .notNull(),
    settlementCashBucket: varchar("settlementCashBucket", { length: 20 }),
    settlementShiftId: bigint("settlementShiftId", { mode: "number" }),
    settlementPaymentReference: varchar("settlementPaymentReference", {
      length: 120,
    }),
    excessDebtHandling: varchar("excessDebtHandling", { length: 40 }),
    excessDebtWaivedAmount: decimal("excessDebtWaivedAmount", {
      precision: 15,
      scale: 2,
    })
      .default("0.00")
      .notNull(),
    settlementSnapshotHash: char("settlementSnapshotHash", { length: 64 }),
    // Frozen provision split at recognition: used for the award, released surplus, and expensed shortfall.
    eosProvisionAvailable: decimal("eosProvisionAvailable", {
      precision: 15,
      scale: 2,
    })
      .default("0")
      .notNull(),
    eosProvisionConsumed: decimal("eosProvisionConsumed", {
      precision: 15,
      scale: 2,
    })
      .default("0")
      .notNull(),
    eosProvisionReleased: decimal("eosProvisionReleased", {
      precision: 15,
      scale: 2,
    })
      .default("0")
      .notNull(),
    eosExpenseRecognized: decimal("eosExpenseRecognized", {
      precision: 15,
      scale: 2,
    })
      .default("0")
      .notNull(),
    reason: varchar("reason", { length: 255 }),
    status: mysqlEnum("terminationStatus", ["pending", "completed"])
      .default("pending")
      .notNull(),
    createdBy: int("createdBy").references(() => users.id),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    recognizedAt: timestamp("recognizedAt"),
    recognizedBy: int("recognizedBy").references(() => users.id),
    recognitionEventId: bigint("recognitionEventId", { mode: "number" }),
    paymentReversedAt: timestamp("paymentReversedAt"),
    paymentReversedBy: int("paymentReversedBy").references(() => users.id),
    paymentReversalReason: varchar("paymentReversalReason", { length: 255 }),
    recognitionReversedAt: timestamp("recognitionReversedAt"),
    recognitionReversedBy: int("recognitionReversedBy").references(
      () => users.id,
    ),
    recognitionReversalReason: varchar("recognitionReversalReason", {
      length: 255,
    }),
    recognitionReversalEventId: bigint("recognitionReversalEventId", {
      mode: "number",
    }),
  },
  (t) => ({
    empIdx: index("idx_term_emp").on(t.employeeId),
    recognitionIdx: index("idx_term_recognition").on(t.status, t.recognizedAt),
    settlementShiftIdx: index("idx_emp_term_shift").on(t.settlementShiftId),
    settlementShiftFk: foreignKey({
      columns: [t.settlementShiftId],
      foreignColumns: [shifts.id],
      name: "fk_emp_term_shift",
    }).onDelete("no action"),
    grossToNetNonnegative: check(
      "chk_term_gross_net_nonnegative",
      sql`${t.earnedGrossWages} >= 0 AND ${t.wageReductions} >= 0 AND ${t.advanceRecovery} >= 0 AND ${t.penaltyRecovery} >= 0 AND ${t.commissionClawbackRecovery} >= 0 AND ${t.incomeTax} >= 0 AND ${t.employeeSocialSecurity} >= 0 AND ${t.employerSocialSecurity} >= 0`,
    ),
    earnedNetNonnegative: check(
      "chk_term_earned_net_nonnegative",
      sql`${t.earnedGrossWages} >= ${t.wageReductions} + ${t.incomeTax} + ${t.employeeSocialSecurity}`,
    ),
    advanceSnapshotNonnegative: check(
      "chk_term_advance_snapshot_nonnegative",
      sql`${t.remainingAdvanceAtRecognition} >= 0`,
    ),
    payoutDerived: check(
      "chk_term_payout_derived",
      sql`${t.settlement} >= 0 AND ${t.settlement} = ${t.earnedGrossWages} - ${t.wageReductions} - ${t.advanceRecovery} - ${t.penaltyRecovery} - ${t.commissionClawbackRecovery} - ${t.incomeTax} - ${t.employeeSocialSecurity} + ${t.leaveCompensation} + ${t.noticeCompensation} + ${t.eosBenefit} + ${t.otherSettlement}`,
    ),
    evidenceAttested: check(
      "chk_term_evidence_attested",
      sql`${t.zeroAmountsAttested} = 1 AND CHAR_LENGTH(TRIM(${t.settlementEvidenceNote})) >= 10`,
    ),
    // `chk_term_recognition_maker_checker` أُسقط بالهجرة 0336 كي يستطيع المالك
    // إكمال الإنهاء الذي أنشأه، بعد تحقق الخدمة من نشاطه وملكيته.
    recognitionLifecycle: check(
      "chk_term_recognition_lifecycle",
      sql`(
        (${t.recognizedAt} IS NULL AND ${t.recognizedBy} IS NULL AND ${t.settlementSnapshotHash} IS NULL AND ${t.recognitionEventId} IS NULL) OR
        (${t.recognizedAt} IS NOT NULL AND ${t.recognizedBy} IS NOT NULL AND ${t.settlementSnapshotHash} IS NOT NULL)
      )`,
    ),
    paymentReversalLifecycle: check(
      "chk_term_payment_reversal_lifecycle",
      sql`(
        (${t.paymentReversedAt} IS NULL AND ${t.paymentReversedBy} IS NULL AND ${t.paymentReversalReason} IS NULL) OR
        (${t.paymentReversedAt} IS NOT NULL AND ${t.paymentReversedBy} IS NOT NULL AND CHAR_LENGTH(TRIM(${t.paymentReversalReason})) >= 5)
      )`,
    ),
    recognitionReversalLifecycle: check(
      "chk_term_recognition_reversal_lifecycle",
      sql`(
        (${t.recognitionReversedAt} IS NULL AND ${t.recognitionReversedBy} IS NULL AND ${t.recognitionReversalReason} IS NULL AND ${t.recognitionReversalEventId} IS NULL) OR
        (${t.recognitionReversedAt} IS NOT NULL AND ${t.recognitionReversedBy} IS NOT NULL AND CHAR_LENGTH(TRIM(${t.recognitionReversalReason})) >= 5 AND ${t.recognitionReversalEventId} IS NOT NULL)
      )`,
    ),
  }),
);

export type EmployeeTermination = typeof employeeTerminations.$inferSelect;

export type InsertEmployeeTermination =
  typeof employeeTerminations.$inferInsert;

/* ============================ الموارد البشرية — المستندات/العقوبات/العقود/المكافآت/التنقلات/السلف/العهد ============================ */

/** مستندات الموظف الرسمية (جوازات سفر، إقامات العمالة الأجنبية، إجازات العمل، الفحوصات الطبية، الهويات). */
export const employeeDocuments = mysqlTable(
  "employeeDocuments",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    employeeId: bigint("employeeId", { mode: "number" })
      .notNull()
      .references(() => employees.id),
    documentType: mysqlEnum("documentType", [
      "PASSPORT",
      "RESIDENCY_VISA",
      "WORK_PERMIT",
      "NATIONAL_ID",
      "HEALTH_CERTIFICATE",
      "EDUCATION_CERTIFICATE",
      "CONTRACT_SCAN",
      "OTHER",
    ]).notNull(),
    title: varchar("title", { length: 200 }).notNull(),
    documentNumber: varchar("documentNumber", { length: 100 }),
    issueDate: date("issueDate", { mode: "string" }),
    expiryDate: date("expiryDate", { mode: "string" }),
    fileUrl: mediumtext("fileUrl"),
    fileSize: int("fileSize"),
    mimeType: varchar("mimeType", { length: 100 }),
    notes: text("notes"),
    status: mysqlEnum("status", [
      "ACTIVE",
      "EXPIRED",
      "EXPIRING_SOON",
    ])
      .default("ACTIVE")
      .notNull(),
    alertDaysBefore: int("alertDaysBefore").default(30).notNull(),
    createdById: int("createdById").references(() => users.id),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  (t) => ({
    empIdx: index("idx_emp_doc_employee").on(t.employeeId),
    typeIdx: index("idx_emp_doc_type").on(t.documentType),
    expiryIdx: index("idx_emp_doc_expiry").on(t.expiryDate),
    statusIdx: index("idx_emp_doc_status").on(t.status),
  }),
);

export type EmployeeDocument = typeof employeeDocuments.$inferSelect;

export type InsertEmployeeDocument = typeof employeeDocuments.$inferInsert;

/** العقوبات والإنذارات الانضباطية والاستقطاعات بموجب قانون العمل العراقي رقم 37 لسنة 2015. */
export const employeePenalties = mysqlTable(
  "employeePenalties",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    employeeId: bigint("employeeId", { mode: "number" })
      .notNull()
      .references(() => employees.id),
    branchId: bigint("branchId", { mode: "number" }).references(
      () => branches.id,
    ),
    penaltyType: mysqlEnum("penaltyType", [
      "ATTENTION",
      "WARNING",
      "SALARY_DEDUCTION",
      "SUSPENSION",
      "DISMISSAL",
    ]).notNull(),
    decisionNumber: varchar("decisionNumber", { length: 100 }).notNull(),
    decisionDate: date("decisionDate", { mode: "string" }).notNull(),
    reason: text("reason").notNull(),
    deductionDays: decimal("deductionDays", { precision: 5, scale: 2 })
      .default("0")
      .notNull(),
    deductionAmount: decimal("deductionAmount", { precision: 15, scale: 2 })
      .default("0")
      .notNull(),
    suspensionFrom: date("suspensionFrom", { mode: "string" }),
    suspensionTo: date("suspensionTo", { mode: "string" }),
    waivedAmount: decimal("waivedAmount", { precision: 15, scale: 2 })
      .default("0.00")
      .notNull(),
    waivedById: int("waivedById"),
    waivedAt: timestamp("waivedAt"),
    waiverReason: varchar("waiverReason", { length: 255 }),
    payrollRunId: bigint("payrollRunId", { mode: "number" }).references(
      () => payrollRuns.id,
    ),
    status: mysqlEnum("status", [
      "DRAFT",
      "APPROVED",
      "APPLIED",
      "CANCELLED",
    ])
      .default("DRAFT")
      .notNull(),
    approvedById: int("approvedById").references(() => users.id),
    approvedAt: timestamp("approvedAt"),
    createdById: int("createdById")
      .notNull()
      .references(() => users.id),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  (t) => ({
    empIdx: index("idx_emp_penalty_employee").on(t.employeeId),
    statusIdx: index("idx_emp_penalty_status").on(t.status),
    payrollRunIdx: index("idx_emp_penalty_payroll_run").on(t.payrollRunId),
    waivedByIdx: index("idx_emp_penalty_waived_by").on(t.waivedById),
    waivedByFk: foreignKey({
      columns: [t.waivedById],
      foreignColumns: [users.id],
      name: "fk_emp_penalty_waived_by",
    }).onDelete("no action"),
  }),
);

export type EmployeePenalty = typeof employeePenalties.$inferSelect;

export type InsertEmployeePenalty = typeof employeePenalties.$inferInsert;

/** Captured penalty amount for one payroll item or EOS termination, including a considered zero. */
export const payrollPenaltyAllocations = mysqlTable(
  "payrollPenaltyAllocations",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    penaltyId: bigint("penaltyId", { mode: "number" })
      .notNull()
      .references(() => employeePenalties.id),
    runId: bigint("runId", { mode: "number" }).references(() => payrollRuns.id),
    itemId: bigint("itemId", { mode: "number" }).references(
      () => payrollItems.id,
    ),
    terminationId: bigint("terminationId", { mode: "number" }),
    direction: mysqlEnum("paypenaltyDirection", ["APPLY", "REVERSE"])
      .default("APPLY")
      .notNull(),
    reversalOfId: bigint("reversalOfId", { mode: "number" }),
    amount: decimal("amount", { precision: 15, scale: 2 }).notNull(),
    decisionNumberSnapshot: varchar("decisionNumberSnapshot", { length: 100 }).notNull(),
    decisionDateSnapshot: date("decisionDateSnapshot", { mode: "string" }).notNull(),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  (t) => ({
    penaltyRunUq: unique("uq_paypenalty_penalty_run").on(t.penaltyId, t.runId),
    penaltyTermUq: unique("uq_paypenalty_penalty_term").on(
      t.penaltyId,
      t.terminationId,
      t.direction,
    ),
    reversalUq: unique("uq_paypenalty_reversal").on(t.reversalOfId),
    runIdx: index("idx_paypenalty_run").on(t.runId),
    itemIdx: index("idx_paypenalty_item").on(t.itemId),
    terminationIdx: index("idx_paypenalty_termination").on(t.terminationId),
    terminationFk: foreignKey({
      columns: [t.terminationId],
      foreignColumns: [employeeTerminations.id],
      name: "fk_paypenalty_termination",
    }).onDelete("no action"),
    reversalFk: foreignKey({
      columns: [t.reversalOfId],
      foreignColumns: [t.id],
      name: "fk_paypenalty_reversal",
    }).onDelete("no action"),
    amountNonnegative: check("chk_paypenalty_amount_nonnegative", sql`${t.amount} >= 0`),
    ownerShape: check(
      "chk_paypenalty_owner_shape",
      sql`(${t.runId} IS NOT NULL AND ${t.itemId} IS NOT NULL AND ${t.terminationId} IS NULL) OR (${t.runId} IS NULL AND ${t.itemId} IS NULL AND ${t.terminationId} IS NOT NULL)`,
    ),
    reversalShape: check(
      "chk_paypenalty_reversal_shape",
      sql`(${t.direction} = 'APPLY' AND ${t.reversalOfId} IS NULL) OR (${t.direction} = 'REVERSE' AND ${t.reversalOfId} IS NOT NULL)`,
    ),
  }),
);

export type PayrollPenaltyAllocation = typeof payrollPenaltyAllocations.$inferSelect;

export type InsertPayrollPenaltyAllocation = typeof payrollPenaltyAllocations.$inferInsert;

/** عقود العمل وفترة التجربة ومواعيد تجديد العقود. */
export const employeeContracts = mysqlTable(
  "employeeContracts",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    employeeId: bigint("employeeId", { mode: "number" })
      .notNull()
      .references(() => employees.id),
    branchId: bigint("branchId", { mode: "number" }).references(
      () => branches.id,
    ),
    contractType: mysqlEnum("contractType", [
      "FIXED_TERM",
      "INDEFINITE",
      "PROBATION",
      "SEASONAL",
    ])
      .default("FIXED_TERM")
      .notNull(),
    contractNumber: varchar("contractNumber", { length: 100 }),
    renewedFromId: bigint("renewedFromId", { mode: "number" }),
    startDate: date("startDate", { mode: "string" }).notNull(),
    endDate: date("endDate", { mode: "string" }),
    probationEndDate: date("probationEndDate", { mode: "string" }),
    jobTitle: varchar("jobTitle", { length: 150 }),
    basicSalary: decimal("basicSalary", { precision: 15, scale: 2 }),
    allowances: decimal("allowances", { precision: 15, scale: 2 }).default("0"),
    terms: text("terms"),
    status: mysqlEnum("status", [
      "DRAFT",
      "ACTIVE",
      "RENEWED",
      "TERMINATED",
      "EXPIRED",
    ])
      .default("DRAFT")
      .notNull(),
    fileUrl: mediumtext("fileUrl"),
    createdById: int("createdById")
      .notNull()
      .references(() => users.id),
    approvedById: int("approvedById").references(() => users.id),
    approvedAt: timestamp("approvedAt"),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  (t) => ({
    empIdx: index("idx_emp_contract_employee").on(t.employeeId),
    renewedFromIdx: index("idx_emp_contract_renewed_from").on(t.renewedFromId),
    renewedFromFk: foreignKey({
      name: "fk_employee_contract_renewed_from",
      columns: [t.renewedFromId],
      foreignColumns: [t.id],
    }),
    statusIdx: index("idx_emp_contract_status").on(t.status),
    probationIdx: index("idx_emp_contract_probation").on(t.probationEndDate),
    endIdx: index("idx_emp_contract_end").on(t.endDate),
  }),
);

export type EmployeeContract = typeof employeeContracts.$inferSelect;

export type InsertEmployeeContract = typeof employeeContracts.$inferInsert;

/** المكافآت الفورية الاستثنائية المرتبطة بسندات صرف الخزينة المباشرة أو مسيّر الرواتب. */
export const employeeSpotBonuses = mysqlTable(
  "employeeSpotBonuses",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    employeeId: bigint("employeeId", { mode: "number" })
      .notNull()
      .references(() => employees.id),
    branchId: bigint("branchId", { mode: "number" })
      .notNull()
      .references(() => branches.id),
    amount: decimal("amount", { precision: 15, scale: 2 }).notNull(),
    reason: varchar("reason", { length: 255 }).notNull(),
    decisionNumber: varchar("decisionNumber", { length: 100 }),
    disbursementType: mysqlEnum("disbursementType", [
      "CASH_TREASURY",
      "PAYROLL_ADDITION",
    ])
      .default("CASH_TREASURY")
      .notNull(),
    voucherId: bigint("voucherId", { mode: "number" }),
    paymentMethod: varchar("paymentMethod", { length: 20 }),
    cashBucket: varchar("cashBucket", { length: 20 }),
    shiftId: bigint("shiftId", { mode: "number" }),
    referenceNumber: varchar("referenceNumber", { length: 100 }),
    cardLastFour: varchar("cardLastFour", { length: 4 }),
    returnReceiptId: bigint("returnReceiptId", { mode: "number" }),
    returnedAt: timestamp("returnedAt"),
    returnedById: int("returnedById"),
    returnReason: varchar("returnReason", { length: 255 }),
    payrollRunId: bigint("payrollRunId", { mode: "number" }).references(
      () => payrollRuns.id,
    ),
    status: mysqlEnum("status", [
      "DRAFT",
      "APPROVED",
      "PAID",
      "CANCELLED",
    ])
      .default("DRAFT")
      .notNull(),
    createdById: int("createdById")
      .notNull()
      .references(() => users.id),
    approvedById: int("approvedById").references(() => users.id),
    approvedAt: timestamp("approvedAt"),
    paidAt: timestamp("paidAt"),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  (t) => ({
    empIdx: index("idx_spot_bonus_employee").on(t.employeeId),
    branchIdx: index("idx_spot_bonus_branch").on(t.branchId),
    statusIdx: index("idx_spot_bonus_status").on(t.status),
    shiftIdx: index("idx_spot_bonus_shift").on(t.shiftId),
    returnReceiptIdx: index("idx_spot_bonus_return_receipt").on(
      t.returnReceiptId,
    ),
    returnedByIdx: index("idx_spot_bonus_returned_by").on(t.returnedById),
    shiftFk: foreignKey({
      columns: [t.shiftId],
      foreignColumns: [shifts.id],
      name: "fk_spot_bonus_shift",
    }).onDelete("no action"),
    returnReceiptFk: foreignKey({
      columns: [t.returnReceiptId],
      foreignColumns: [receipts.id],
      name: "fk_spot_bonus_return_receipt",
    }).onDelete("no action"),
    returnedByFk: foreignKey({
      columns: [t.returnedById],
      foreignColumns: [users.id],
      name: "fk_spot_bonus_returned_by",
    }).onDelete("no action"),
  }),
);

export type EmployeeSpotBonus = typeof employeeSpotBonuses.$inferSelect;

export type InsertEmployeeSpotBonus = typeof employeeSpotBonuses.$inferInsert;

/** سجل التنقلات الإدارية بين الفروع والأقسام مع حفظ التاريخ الوظيفي. */
export const employeeTransfers = mysqlTable(
  "employeeTransfers",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    employeeId: bigint("employeeId", { mode: "number" })
      .notNull()
      .references(() => employees.id),
    fromBranchId: bigint("fromBranchId", { mode: "number" }).references(
      () => branches.id,
    ),
    toBranchId: bigint("toBranchId", { mode: "number" }).references(
      () => branches.id,
    ),
    fromDepartment: varchar("fromDepartment", { length: 100 }),
    toDepartment: varchar("toDepartment", { length: 100 }),
    fromPosition: varchar("fromPosition", { length: 100 }),
    toPosition: varchar("toPosition", { length: 100 }),
    decisionNumber: varchar("decisionNumber", { length: 100 }).notNull(),
    transferDate: date("transferDate", { mode: "string" }).notNull(),
    effectiveDate: date("effectiveDate", { mode: "string" }).notNull(),
    reason: varchar("reason", { length: 255 }),
    notes: text("notes"),
    status: mysqlEnum("status", [
      "PENDING",
      "APPROVED",
      "EFFECTIVE",
      "CANCELLED",
    ])
      .default("PENDING")
      .notNull(),
    createdById: int("createdById")
      .notNull()
      .references(() => users.id),
    approvedById: int("approvedById").references(() => users.id),
    approvedAt: timestamp("approvedAt"),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  (t) => ({
    empIdx: index("idx_emp_transfer_employee").on(t.employeeId),
    statusIdx: index("idx_emp_transfer_status").on(t.status),
    effectiveDateIdx: index("idx_emp_transfer_effective").on(t.effectiveDate),
  }),
);

export type EmployeeTransfer = typeof employeeTransfers.$inferSelect;

export type InsertEmployeeTransfer = typeof employeeTransfers.$inferInsert;

/** طلبات السلف والقروض الذاتية للموظفين مع التحقق من سقف الاستقطاع القانوني (المادة 51). */
export const employeeLoanRequests = mysqlTable(
  "employeeLoanRequests",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    employeeId: bigint("employeeId", { mode: "number" })
      .notNull()
      .references(() => employees.id),
    branchId: bigint("branchId", { mode: "number" })
      .notNull()
      .references(() => branches.id),
    amount: decimal("amount", { precision: 15, scale: 2 }).notNull(),
    installmentsCount: int("installmentsCount").default(1).notNull(),
    monthlyDeduction: decimal("monthlyDeduction", {
      precision: 15,
      scale: 2,
    }).notNull(),
    /** شهر الاستحقاق الإلزامي للسلفة. السلف الجديدة تُسدَّد كاملةً في هذا الشهر ولا تُرحَّل. */
    payrollPeriod: varchar("payrollPeriod", { length: 7 }),
    /** مفتاح إعادة إرسال من الواجهة؛ nullable فقط للطلبات التاريخية السابقة للهجرة 0417. */
    clientRequestId: varchar("clientRequestId", { length: 80 }),
    reason: varchar("reason", { length: 255 }),
    status: mysqlEnum("status", [
      "PENDING",
      "APPROVED",
      "REJECTED",
      "CANCELLED",
      "DISBURSED",
    ])
      .default("PENDING")
      .notNull(),
    advanceId: bigint("advanceId", { mode: "number" }).references(
      () => employeeAdvances.id,
    ),
    rejectionReason: varchar("rejectionReason", { length: 255 }),
    createdById: int("createdById")
      .notNull()
      .references(() => users.id),
    reviewedById: int("reviewedById").references(() => users.id),
    reviewedAt: timestamp("reviewedAt"),
    disbursedById: int("disbursedById").references(() => users.id),
    disbursedAt: timestamp("disbursedAt"),
    receiptId: bigint("receiptId", { mode: "number" }).references(
      () => receipts.id,
    ),
    paymentMethod: varchar("paymentMethod", { length: 20 }),
    cashBucket: varchar("cashBucket", { length: 20 }),
    shiftId: bigint("shiftId", { mode: "number" }),
    referenceNumber: varchar("referenceNumber", { length: 100 }),
    cardLastFour: varchar("cardLastFour", { length: 4 }),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  (t) => ({
    empStatusIdx: index("idx_emp_loan_req_employee_status").on(
      t.employeeId,
      t.status,
    ),
    branchIdx: index("idx_emp_loan_req_branch").on(t.branchId),
    periodStatusIdx: index("idx_emp_loan_req_period_status").on(
      t.employeeId,
      t.payrollPeriod,
      t.status,
    ),
    shiftIdx: index("idx_emp_loan_req_shift").on(t.shiftId),
    shiftFk: foreignKey({
      columns: [t.shiftId],
      foreignColumns: [shifts.id],
      name: "fk_emp_loan_req_shift",
    }).onDelete("no action"),
    clientRequestUq: unique("uq_emp_loan_req_client").on(t.clientRequestId),
    payrollPeriodShape: check(
      "chk_emp_loan_req_period",
      sql`${t.payrollPeriod} IS NULL OR ${t.payrollPeriod} REGEXP '^[0-9]{4}-(0[1-9]|1[0-2])$'`,
    ),
  }),
);

export type EmployeeLoanRequest = typeof employeeLoanRequests.$inferSelect;

export type InsertEmployeeLoanRequest = typeof employeeLoanRequests.$inferInsert;

/** سجل العهد العينية والأدوات ومعدات العمل المسلمة للموظف وحوكمة إرجاعها قبل المخالصة. */
export const employeeCustody = mysqlTable(
  "employeeCustody",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    employeeId: bigint("employeeId", { mode: "number" })
      .notNull()
      .references(() => employees.id),
    branchId: bigint("branchId", { mode: "number" })
      .notNull()
      .references(() => branches.id),
    itemType: mysqlEnum("itemType", [
      "TOOL",
      "DEVICE",
      "VEHICLE",
      "KEY",
      "DOCUMENT",
      "UNIFORM",
      "OTHER",
    ])
      .default("TOOL")
      .notNull(),
    itemName: varchar("itemName", { length: 200 }).notNull(),
    itemCode: varchar("itemCode", { length: 100 }),
    serialNumber: varchar("serialNumber", { length: 100 }),
    quantity: int("quantity").default(1).notNull(),
    conditionAtHandover: varchar("conditionAtHandover", { length: 100 }),
    handoverDate: date("handoverDate", { mode: "string" }).notNull(),
    expectedReturnDate: date("expectedReturnDate", { mode: "string" }),
    actualReturnDate: date("actualReturnDate", { mode: "string" }),
    conditionAtReturn: varchar("conditionAtReturn", { length: 100 }),
    returnNotes: text("returnNotes"),
    status: mysqlEnum("status", [
      "HELD",
      "RETURNED",
      "DAMAGED",
      "LOST",
    ])
      .default("HELD")
      .notNull(),
    notes: text("notes"),
    createdById: int("createdById")
      .notNull()
      .references(() => users.id),
    receivedById: int("receivedById").references(() => users.id),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  (t) => ({
    empIdx: index("idx_emp_custody_employee").on(t.employeeId),
    branchIdx: index("idx_emp_custody_branch").on(t.branchId),
    statusIdx: index("idx_emp_custody_status").on(t.status),
  }),
);

export type EmployeeCustody = typeof employeeCustody.$inferSelect;

export type InsertEmployeeCustody = typeof employeeCustody.$inferInsert;

/** شريحة تصاعدية لضريبة الدخل: `upTo` حدّ أعلى للشريحة (سلسلة مالية) أو null للشريحة المفتوحة
 *  العليا («فما فوق»)، `rate` نسبة مئوية (سلسلة). الاحتساب حدّيّ تصاعديّ (كل جزء بنسبة شريحته). */
export type IncomeTaxBracket = { upTo: string | null; rate: string };

/** إعدادات المكوّنات القانونية العراقية للرواتب (صفّ singleton id=1، نمط taxSettings) — البند ④.
 *  ثلاثة مكوّنات كلٌّ بمفتاح تفعيل مستقلّ **معطَّل افتراضياً**: ضمان اجتماعي + ضريبة دخل مستقطعة +
 *  مكافأة نهاية خدمة. **ما لم يُفعَّل المكوّن ⇒ صفر أثر على الرواتب (net/deductions كما هي اليوم).**
 *  ⚠️ النِّسب/الشرائح **إعداداتٌ يضبطها المالك مع محاسبه القانونيّ** — القيم الافتراضية توضيحية فقط
 *  (كلها صفر/معطَّلة ابتداءً). يُنشَأ الصفّ كسولاً (ensure-row) عند أوّل تحديث. هجرة 0098. */
export const payrollLegalSettings = mysqlTable("payrollLegalSettings", {
  id: int("id").autoincrement().primaryKey(),
  // ── الضمان الاجتماعي ───────────────────────────────────────────────────────────
  socialSecurityEnabled: boolean("socialSecurityEnabled")
    .default(false)
    .notNull(),
  /** نسبة حصّة الموظف (٪) — تُخصَم من أجره. توضيحيّ ~٥٪. */
  socialSecurityEmployeeRate: decimal("socialSecurityEmployeeRate", {
    precision: 5,
    scale: 2,
  })
    .default("0")
    .notNull(),
  /** نسبة حصّة رب العمل (٪) — كلفة على الشركة لا تُخصَم من الموظف. توضيحيّ ~١٢٪. */
  socialSecurityEmployerRate: decimal("socialSecurityEmployerRate", {
    precision: 5,
    scale: 2,
  })
    .default("0")
    .notNull(),
  /** وعاء احتساب الضمان: الأساسيّ (الراتب الأساس) أو الإجماليّ (أساسيّ + مخصّصات). */
  socialSecurityBase: mysqlEnum("socialSecurityBase", ["basic", "gross"])
    .default("basic")
    .notNull(),
  // ── ضريبة الدخل المستقطعة ──────────────────────────────────────────────────────
  incomeTaxEnabled: boolean("incomeTaxEnabled").default(false).notNull(),
  /** شرائح تصاعدية قابلة للضبط (قائمة: حدّ + نسبة). null = بلا شرائح مضبوطة بعد. الوعاء الضريبيّ =
   *  الإجماليّ − حصّة الموظف من الضمان − الإعفاء. */
  incomeTaxBrackets: json("incomeTaxBrackets").$type<IncomeTaxBracket[]>(),
  /** إعفاء شخصيّ/عائليّ (مبلغ شهريّ) يُطرح من الوعاء قبل تطبيق الشرائح. */
  incomeTaxExemption: decimal("incomeTaxExemption", { precision: 15, scale: 2 })
    .default("0")
    .notNull(),
  // ── مكافأة نهاية الخدمة (استحقاق متراكم) ───────────────────────────────────────
  endOfServiceEnabled: boolean("endOfServiceEnabled").default(false).notNull(),
  /** عدد أيام آخر راتب المستحقّة **لكل سنة خدمة** (المعدّل اليوميّ = الأساسيّ÷٣٠). الاستحقاق الشهريّ
   *  المتراكم = (أيام × المعدّل اليوميّ) ÷ ١٢. توضيحيّ (مثلاً ٢١). عرض/التزام فقط — لا يُصرَف هنا. */
  endOfServiceDaysPerYear: decimal("endOfServiceDaysPerYear", {
    precision: 6,
    scale: 2,
  })
    .default("0")
    .notNull(),
  enforceTenPercentPenaltyCap: boolean("enforceTenPercentPenaltyCap")
    .default(false)
    .notNull(),
  updatedBy: int("updatedBy").references(() => users.id),
  updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
});

export type PayrollLegalSettings = typeof payrollLegalSettings.$inferSelect;

export type InsertPayrollLegalSettings =
  typeof payrollLegalSettings.$inferInsert;

/* ============================ بند 12ج (٧/٧): سلف الموظفين ============================ */

/**
 * التزام موظف مرتبط بسند صرف. السلفة الراتبية الجديدة تحمل شهرها صراحةً وتُخصم كاملةً
 * في مسيّر الشهر نفسه؛ الصفوف التاريخية غير المثبت نوعها تبقى LEGACY_UNCLASSIFIED ولا
 * يعاد تصنيفها زمنياً بلا دليل رابط بالمصدر.
 */
export const employeeAdvances = mysqlTable(
  "employeeAdvances",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    employeeId: bigint("employeeId", { mode: "number" })
      .notNull()
      .references(() => employees.id),
    branchId: bigint("branchId", { mode: "number" })
      .notNull()
      .references(() => branches.id),
    amount: decimal("amount", { precision: 15, scale: 2 }).notNull(),
    remaining: decimal("remaining", { precision: 15, scale: 2 }).notNull(),
    installmentsCount: int("installmentsCount").default(1).notNull(),
    monthlyDeduction: decimal("monthlyDeduction", { precision: 15, scale: 2 }),
    /** يميّز سلفة الراتب الشهرية عن القروض المقسّطة وديون الموظف الأخرى (عجز درج/عهدة/توصيل). */
    sourceType: mysqlEnum("advanceSourceType", [
      "SALARY_ADVANCE",
      "INSTALLMENT_LOAN",
      "OTHER_DEDUCTION",
      "LEGACY_UNCLASSIFIED",
    ])
      .default("LEGACY_UNCLASSIFIED")
      .notNull(),
    /** شهر الخصم الكامل للسلفة الراتبية؛ nullable للقروض المقسّطة والديون الأخرى والصفوف التاريخية. */
    payrollPeriod: varchar("payrollPeriod", { length: 7 }),
    deferredForPeriod: varchar("deferredForPeriod", { length: 7 }),
    status: mysqlEnum("advanceStatus", ["ACTIVE", "SETTLED", "CANCELLED"])
      .default("ACTIVE")
      .notNull(),
    cancelledAt: timestamp("cancelledAt"),
    receiptId: bigint("receiptId", { mode: "number" }),
    sourceEntryId: bigint("sourceEntryId", { mode: "number" }),
    originAdvanceId: bigint("originAdvanceId", { mode: "number" }),
    note: varchar("note", { length: 255 }),
    createdBy: bigint("createdBy", { mode: "number" }).notNull(),
    grantedAt: timestamp("grantedAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  (t) => ({
    empStatusIdx: index("idx_advance_emp_status").on(t.employeeId, t.status),
    empPeriodStatusIdx: index("idx_advance_emp_period_status").on(
      t.employeeId,
      t.payrollPeriod,
      t.status,
      t.id,
    ),
    periodSourceStatusIdx: index("idx_advance_period_source_status").on(
      t.sourceType,
      t.payrollPeriod,
      t.status,
      t.id,
    ),
    originAdvanceIdx: index("idx_emp_adv_origin_adv").on(t.originAdvanceId),
    originAdvanceFk: foreignKey({
      columns: [t.originAdvanceId],
      foreignColumns: [t.id],
      name: "fk_emp_adv_origin_adv",
    }).onDelete("no action"),
    payrollPeriodShape: check(
      "chk_employee_advance_period",
      sql`${t.payrollPeriod} IS NULL OR ${t.payrollPeriod} REGEXP '^[0-9]{4}-(0[1-9]|1[0-2])$'`,
    ),
    sourcePeriodShape: check(
      "chk_employee_advance_source_period",
      sql`(${t.sourceType} = 'SALARY_ADVANCE' AND ${t.payrollPeriod} IS NOT NULL) OR (${t.sourceType} IN ('INSTALLMENT_LOAN','OTHER_DEDUCTION','LEGACY_UNCLASSIFIED') AND ${t.payrollPeriod} IS NULL)`,
    ),
  }),
);

/**
 * إثباتٌ append-only لمبلغ سلفة استُرد تاريخياً قبل الفترة المحددة بتأكيد المالك.
 * لا يُنشئ سنداً أو مسيّر رواتب أو قيد GL؛ والتصحيح يكون بصف REVERSE لا بتعديل الأصل.
 */
export const employeeAdvanceHistoricalRecoveries = mysqlTable(
  "employeeAdvanceHistoricalRecoveries",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    advanceId: bigint("advanceId", { mode: "number" }).notNull(),
    employeeId: bigint("employeeId", { mode: "number" }).notNull(),
    branchId: bigint("branchId", { mode: "number" }).notNull(),
    amount: decimal("amount", { precision: 15, scale: 2 }).notNull(),
    direction: mysqlEnum("historicalAdvanceRecoveryDirection", [
      "APPLY",
      "REVERSE",
    ]).notNull(),
    reversalOfId: bigint("reversalOfId", { mode: "number" }),
    sourceKey: varchar("sourceKey", { length: 191 }).notNull(),
    sourceHash: char("sourceHash", { length: 64 }).notNull(),
    evidenceKind: mysqlEnum("historicalAdvanceRecoveryEvidenceKind", [
      "OWNER_ATTESTATION",
    ]).notNull(),
    evidenceReference: varchar("evidenceReference", { length: 500 }).notNull(),
    evidenceHash: char("evidenceHash", { length: 64 }).notNull(),
    priorToPeriod: varchar("priorToPeriod", { length: 7 }).notNull(),
    createdBy: int("createdBy").notNull(),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  (t) => ({
    sourceUq: unique("uq_advhist_source").on(t.sourceKey),
    reversalUq: unique("uq_advhist_reverse").on(t.reversalOfId),
    advanceDirectionIdx: index("idx_advhist_advance_direction_id").on(
      t.advanceId,
      t.direction,
      t.id,
    ),
    advanceFk: foreignKey({
      columns: [t.advanceId],
      foreignColumns: [employeeAdvances.id],
      name: "fk_advhist_advance",
    }).onDelete("no action"),
    employeeFk: foreignKey({
      columns: [t.employeeId],
      foreignColumns: [employees.id],
      name: "fk_advhist_employee",
    }).onDelete("no action"),
    branchFk: foreignKey({
      columns: [t.branchId],
      foreignColumns: [branches.id],
      name: "fk_advhist_branch",
    }).onDelete("no action"),
    reversalFk: foreignKey({
      columns: [t.reversalOfId],
      foreignColumns: [t.id],
      name: "fk_advhist_reverse",
    }).onDelete("no action"),
    actorFk: foreignKey({
      columns: [t.createdBy],
      foreignColumns: [users.id],
      name: "fk_advhist_actor",
    }).onDelete("no action"),
    positiveAmount: check("chk_advhist_positive", sql`${t.amount} > 0`),
    reversalShape: check(
      "chk_advhist_reversal_shape",
      sql`(${t.direction} = 'APPLY' AND ${t.reversalOfId} IS NULL) OR (${t.direction} = 'REVERSE' AND ${t.reversalOfId} IS NOT NULL)`,
    ),
    priorPeriodShape: check(
      "chk_advhist_prior_period",
      sql`${t.priorToPeriod} REGEXP '^[0-9]{4}-(0[1-9]|1[0-2])$'`,
    ),
  }),
);

export type EmployeeAdvanceHistoricalRecovery =
  typeof employeeAdvanceHistoricalRecoveries.$inferSelect;

/**
 * دليلٌ append-only لإعادة تصنيف سلفة قديمة مثبتة المصدر إلى شهر راتب محدد.
 * التصنيف لا يغيّر المبلغ/الرصيد ولا ينشئ قبضاً أو قيداً أو مسيراً؛ وهو منفصل عن
 * employeeAdvanceHistoricalRecoveries الذي يصفّر رصيداً استُرد فعلياً في الماضي.
 */
export const employeeAdvancePeriodClassifications = mysqlTable(
  "employeeAdvancePeriodClassifications",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    advanceId: bigint("advanceId", { mode: "number" }).notNull(),
    employeeId: bigint("employeeId", { mode: "number" }).notNull(),
    branchId: bigint("branchId", { mode: "number" }).notNull(),
    amount: decimal("amount", { precision: 15, scale: 2 }).notNull(),
    remaining: decimal("remaining", { precision: 15, scale: 2 }).notNull(),
    direction: mysqlEnum("advancePeriodClassificationDirection", [
      "APPLY",
      "REVERSE",
    ]).notNull(),
    reversalOfId: bigint("reversalOfId", { mode: "number" }),
    payrollPeriod: varchar("payrollPeriod", { length: 7 }).notNull(),
    sourceKey: varchar("sourceKey", { length: 191 }).notNull(),
    sourceHash: char("sourceHash", { length: 64 }).notNull(),
    evidenceKind: mysqlEnum("advancePeriodClassificationEvidenceKind", [
      "OWNER_ATTESTATION",
    ]).notNull(),
    evidenceReference: varchar("evidenceReference", { length: 500 }).notNull(),
    evidenceHash: char("evidenceHash", { length: 64 }).notNull(),
    createdBy: int("createdBy").notNull(),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  (t) => ({
    sourceUq: unique("uq_advperiod_source").on(t.sourceKey),
    reversalUq: unique("uq_advperiod_reverse").on(t.reversalOfId),
    advanceDirectionIdx: index("idx_advperiod_advance_direction_id").on(
      t.advanceId,
      t.direction,
      t.id,
    ),
    periodDirectionIdx: index("idx_advperiod_period_direction_id").on(
      t.payrollPeriod,
      t.direction,
      t.id,
    ),
    advanceFk: foreignKey({
      columns: [t.advanceId],
      foreignColumns: [employeeAdvances.id],
      name: "fk_advperiod_advance",
    }).onDelete("no action"),
    employeeFk: foreignKey({
      columns: [t.employeeId],
      foreignColumns: [employees.id],
      name: "fk_advperiod_employee",
    }).onDelete("no action"),
    branchFk: foreignKey({
      columns: [t.branchId],
      foreignColumns: [branches.id],
      name: "fk_advperiod_branch",
    }).onDelete("no action"),
    reversalFk: foreignKey({
      columns: [t.reversalOfId],
      foreignColumns: [t.id],
      name: "fk_advperiod_reverse",
    }).onDelete("no action"),
    actorFk: foreignKey({
      columns: [t.createdBy],
      foreignColumns: [users.id],
      name: "fk_advperiod_actor",
    }).onDelete("no action"),
    positiveAmount: check("chk_advperiod_positive", sql`${t.amount} > 0`),
    remainingRange: check(
      "chk_advperiod_remaining",
      sql`${t.remaining} > 0 AND ${t.remaining} <= ${t.amount}`,
    ),
    reversalShape: check(
      "chk_advperiod_reversal_shape",
      sql`(${t.direction} = 'APPLY' AND ${t.reversalOfId} IS NULL) OR (${t.direction} = 'REVERSE' AND ${t.reversalOfId} IS NOT NULL)`,
    ),
    periodShape: check(
      "chk_advperiod_period",
      sql`${t.payrollPeriod} REGEXP '^[0-9]{4}-(0[1-9]|1[0-2])$'`,
    ),
  }),
);

export type EmployeeAdvancePeriodClassification =
  typeof employeeAdvancePeriodClassifications.$inferSelect;

/**
 * تسويات السلف المرتبطة بمسيّر الرواتب (تدقيق ١٧/٧) — لمنع الخصم المضاعف. تُكتب صفٌّ لكل سلفة
 * تُسوّى عند دفع المسيّر (settleAdvancesOnPayTx)؛ وتُستعاد أرصدتها عند **حذف** المسيّر (لا عكسه).
 */
/**
 * 0190: append-only application/reversal of employee advances inside a
 * human-approved termination gross-to-net settlement. Kept separate from
 * advanceSettlements because that ledger is structurally owned by payrollRun.
 */
/**
 * 0191 maker/checker requests for actual advance repayments and returns.
 * A PENDING row is deliberately zero-effect; APPROVED is the only state that
 * may reference a materialized receipt and accounting entry.
 */
export const employeeAdvanceRepaymentRequests = mysqlTable(
  "employeeAdvanceRepaymentRequests",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    requestKind: mysqlEnum("advanceRepaymentRequestKind", [
      "REPAYMENT",
      "RETURN",
    ]).notNull(),
    status: mysqlEnum("advanceRepaymentRequestStatus", [
      "PENDING",
      "APPROVED",
      "REJECTED",
    ])
      .default("PENDING")
      .notNull(),
    employeeId: bigint("employeeId", { mode: "number" }).notNull(),
    branchId: bigint("branchId", { mode: "number" }).notNull(),
    targetAdvanceId: bigint("targetAdvanceId", { mode: "number" }),
    originalRequestId: bigint("originalRequestId", { mode: "number" }),
    amount: decimal("amount", { precision: 15, scale: 2 }).notNull(),
    paymentMethod: mysqlEnum("advanceRepaymentPaymentMethod", [
      "CASH",
      "CARD",
      "TRANSFER",
      "WALLET",
    ]).notNull(),
    cashBucket: mysqlEnum("advanceRepaymentCashBucket", ["DRAWER", "TREASURY"]),
    shiftId: bigint("shiftId", { mode: "number" }),
    referenceNumber: varchar("referenceNumber", { length: 100 }),
    cardLastFour: varchar("cardLastFour", { length: 4 }),
    transactionDate: date("transactionDate").notNull(),
    evidenceNote: varchar("evidenceNote", { length: 500 }).notNull(),
    clientRequestId: varchar("clientRequestId", { length: 80 }).notNull(),
    sourceKey: varchar("sourceKey", { length: 191 }).notNull(),
    sourceHash: char("sourceHash", { length: 64 }).notNull(),
    evidenceHash: char("evidenceHash", { length: 64 }).notNull(),
    receiptId: bigint("receiptId", { mode: "number" }),
    accountingEntryId: bigint("accountingEntryId", { mode: "number" }),
    createdBy: int("createdBy").notNull(),
    reviewedBy: int("reviewedBy"),
    reviewedAt: timestamp("reviewedAt"),
    rejectionReason: varchar("rejectionReason", { length: 255 }),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
    updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  },
  (t) => ({
    sourceUq: unique("uq_advrep_req_source").on(t.sourceKey),
    externalRefUq: unique("uq_advrep_req_external_ref").on(
      t.branchId,
      t.requestKind,
      t.paymentMethod,
      t.referenceNumber,
    ),
    receiptUq: unique("uq_advrep_req_receipt").on(t.receiptId),
    entryUq: unique("uq_advrep_req_entry").on(t.accountingEntryId),
    employeeStatusIdx: index("idx_advrep_req_employee_status").on(
      t.employeeId,
      t.status,
    ),
    branchStatusIdx: index("idx_advrep_req_branch_status").on(
      t.branchId,
      t.status,
    ),
    originalIdx: index("idx_advrep_req_original").on(t.originalRequestId),
    targetAdvanceIdx: index("idx_advrep_req_target_adv").on(t.targetAdvanceId),
    employeeFk: foreignKey({
      columns: [t.employeeId],
      foreignColumns: [employees.id],
      name: "fk_advrep_req_employee",
    }).onDelete("no action"),
    branchFk: foreignKey({
      columns: [t.branchId],
      foreignColumns: [branches.id],
      name: "fk_advrep_req_branch",
    }).onDelete("no action"),
    targetAdvanceFk: foreignKey({
      columns: [t.targetAdvanceId],
      foreignColumns: [employeeAdvances.id],
      name: "fk_advrep_req_target_adv",
    }).onDelete("no action"),
    originalFk: foreignKey({
      columns: [t.originalRequestId],
      foreignColumns: [t.id],
      name: "fk_advrep_req_original",
    }).onDelete("no action"),
    shiftFk: foreignKey({
      columns: [t.shiftId],
      foreignColumns: [shifts.id],
      name: "fk_advrep_req_shift",
    }).onDelete("no action"),
    receiptFk: foreignKey({
      columns: [t.receiptId],
      foreignColumns: [receipts.id],
      name: "fk_advrep_req_receipt",
    }).onDelete("no action"),
    entryFk: foreignKey({
      columns: [t.accountingEntryId],
      foreignColumns: [accountingEntries.id],
      name: "fk_advrep_req_entry",
    }).onDelete("no action"),
    makerFk: foreignKey({
      columns: [t.createdBy],
      foreignColumns: [users.id],
      name: "fk_advrep_req_maker",
    }).onDelete("no action"),
    reviewerFk: foreignKey({
      columns: [t.reviewedBy],
      foreignColumns: [users.id],
      name: "fk_advrep_req_reviewer",
    }).onDelete("no action"),
    positiveAmount: check("chk_advrep_req_positive", sql`${t.amount} > 0`),
    originalShape: check(
      "chk_advrep_req_original_shape",
      sql`(${t.requestKind} = 'REPAYMENT' AND ${t.originalRequestId} IS NULL) OR (${t.requestKind} = 'RETURN' AND ${t.originalRequestId} IS NOT NULL)`,
    ),
    evidenceShape: check(
      "chk_advrep_req_evidence",
      sql`(
      ${t.paymentMethod} = 'CASH' AND ${t.cashBucket} = 'DRAWER' AND ${t.shiftId} IS NOT NULL AND ${t.referenceNumber} IS NULL AND ${t.cardLastFour} IS NULL
    ) OR (
      ${t.paymentMethod} = 'CASH' AND ${t.cashBucket} = 'TREASURY' AND ${t.shiftId} IS NULL AND ${t.referenceNumber} IS NULL AND ${t.cardLastFour} IS NULL
    ) OR (
      ${t.paymentMethod} = 'CARD' AND ${t.cashBucket} IS NULL AND ${t.shiftId} IS NULL AND CHAR_LENGTH(TRIM(${t.referenceNumber})) > 0 AND ${t.cardLastFour} REGEXP '^[0-9]{4}$'
    ) OR (
      ${t.paymentMethod} IN ('TRANSFER','WALLET') AND ${t.cashBucket} IS NULL AND ${t.shiftId} IS NULL AND CHAR_LENGTH(TRIM(${t.referenceNumber})) > 0 AND ${t.cardLastFour} IS NULL
    )`,
    ),
    lifecycleShape: check(
      "chk_advrep_req_lifecycle",
      sql`(
      ${t.status} = 'PENDING' AND ${t.reviewedBy} IS NULL AND ${t.reviewedAt} IS NULL AND ${t.receiptId} IS NULL AND ${t.accountingEntryId} IS NULL AND ${t.rejectionReason} IS NULL
    ) OR (
      ${t.status} = 'APPROVED' AND ${t.reviewedBy} IS NOT NULL AND ${t.reviewedAt} IS NOT NULL AND ${t.receiptId} IS NOT NULL AND ${t.accountingEntryId} IS NOT NULL AND ${t.rejectionReason} IS NULL
    ) OR (
      ${t.status} = 'REJECTED' AND ${t.reviewedBy} IS NOT NULL AND ${t.reviewedAt} IS NOT NULL AND ${t.receiptId} IS NULL AND ${t.accountingEntryId} IS NULL AND CHAR_LENGTH(TRIM(${t.rejectionReason})) >= 5
    )`,
    ),
  }),
);

export type EmployeeAdvanceRepaymentRequest =
  typeof employeeAdvanceRepaymentRequests.$inferSelect;

/** Append-only subledger; a correction is a REVERSE row, never an edit/delete. */
export const employeeAdvanceRepaymentAllocations = mysqlTable(
  "employeeAdvanceRepaymentAllocations",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    requestId: bigint("requestId", { mode: "number" }).notNull(),
    advanceId: bigint("advanceId", { mode: "number" }).notNull(),
    direction: mysqlEnum("advanceRepaymentAllocationDirection", [
      "APPLY",
      "REVERSE",
    ]).notNull(),
    amount: decimal("amount", { precision: 15, scale: 2 }).notNull(),
    reversalOfId: bigint("reversalOfId", { mode: "number" }),
    receiptId: bigint("receiptId", { mode: "number" }).notNull(),
    accountingEntryId: bigint("accountingEntryId", {
      mode: "number",
    }).notNull(),
    sourceKey: varchar("sourceKey", { length: 191 }).notNull(),
    occurredAt: timestamp("occurredAt").notNull(),
    createdBy: int("createdBy").notNull(),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  (t) => ({
    sourceUq: unique("uq_advrep_alloc_source").on(t.sourceKey),
    reversalUq: unique("uq_advrep_alloc_reversal").on(t.reversalOfId),
    requestIdx: index("idx_advrep_alloc_request").on(t.requestId),
    advanceIdx: index("idx_advrep_alloc_advance").on(t.advanceId),
    requestFk: foreignKey({
      columns: [t.requestId],
      foreignColumns: [employeeAdvanceRepaymentRequests.id],
      name: "fk_advrep_alloc_request",
    }).onDelete("no action"),
    advanceFk: foreignKey({
      columns: [t.advanceId],
      foreignColumns: [employeeAdvances.id],
      name: "fk_advrep_alloc_advance",
    }).onDelete("no action"),
    reversalFk: foreignKey({
      columns: [t.reversalOfId],
      foreignColumns: [t.id],
      name: "fk_advrep_alloc_reversal",
    }).onDelete("no action"),
    receiptFk: foreignKey({
      columns: [t.receiptId],
      foreignColumns: [receipts.id],
      name: "fk_advrep_alloc_receipt",
    }).onDelete("no action"),
    entryFk: foreignKey({
      columns: [t.accountingEntryId],
      foreignColumns: [accountingEntries.id],
      name: "fk_advrep_alloc_entry",
    }).onDelete("no action"),
    actorFk: foreignKey({
      columns: [t.createdBy],
      foreignColumns: [users.id],
      name: "fk_advrep_alloc_actor",
    }).onDelete("no action"),
    positiveAmount: check("chk_advrep_alloc_positive", sql`${t.amount} > 0`),
    reversalShape: check(
      "chk_advrep_alloc_reversal_shape",
      sql`(${t.direction} = 'APPLY' AND ${t.reversalOfId} IS NULL) OR (${t.direction} = 'REVERSE' AND ${t.reversalOfId} IS NOT NULL)`,
    ),
  }),
);

export type EmployeeAdvanceRepaymentAllocation =
  typeof employeeAdvanceRepaymentAllocations.$inferSelect;

export const terminationAdvanceAllocations = mysqlTable(
  "terminationAdvanceAllocations",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    terminationId: bigint("terminationId", { mode: "number" }).notNull(),
    advanceId: bigint("advanceId", { mode: "number" }).notNull(),
    accountingEventId: bigint("accountingEventId", {
      mode: "number",
    }).notNull(),
    direction: mysqlEnum("terminationAdvanceDirection", ["APPLY", "REVERSE"])
      .default("APPLY")
      .notNull(),
    amount: decimal("amount", { precision: 15, scale: 2 }).notNull(),
    reversalOfId: bigint("reversalOfId", { mode: "number" }),
    sourceKey: varchar("sourceKey", { length: 191 }).notNull(),
    occurredAt: timestamp("occurredAt").defaultNow().notNull(),
    createdBy: int("createdBy").notNull(),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  (t) => ({
    terminationIdx: index("idx_termadv_term").on(t.terminationId),
    advanceIdx: index("idx_termadv_adv").on(t.advanceId),
    eventIdx: index("idx_termadv_event").on(t.accountingEventId),
    sourceKeyUq: unique("uq_termadv_source").on(t.sourceKey),
    reversalUq: unique("uq_termadv_reversal").on(t.reversalOfId),
    terminationFk: foreignKey({
      columns: [t.terminationId],
      foreignColumns: [employeeTerminations.id],
      name: "fk_termadv_term",
    }).onDelete("no action"),
    advanceFk: foreignKey({
      columns: [t.advanceId],
      foreignColumns: [employeeAdvances.id],
      name: "fk_termadv_advance",
    }).onDelete("no action"),
    eventFk: foreignKey({
      columns: [t.accountingEventId],
      foreignColumns: [payrollAccountingEvents.id],
      name: "fk_termadv_event",
    }).onDelete("no action"),
    reversalFk: foreignKey({
      columns: [t.reversalOfId],
      foreignColumns: [t.id],
      name: "fk_termadv_reversal",
    }).onDelete("no action"),
    actorFk: foreignKey({
      columns: [t.createdBy],
      foreignColumns: [users.id],
      name: "fk_termadv_actor",
    }).onDelete("no action"),
    positiveAmount: check("chk_termadv_positive", sql`${t.amount} > 0`),
    reversalShape: check(
      "chk_termadv_reversal_shape",
      sql`(${t.direction} = 'APPLY' AND ${t.reversalOfId} IS NULL) OR (${t.direction} = 'REVERSE' AND ${t.reversalOfId} IS NOT NULL)`,
    ),
  }),
);

export type TerminationAdvanceAllocation =
  typeof terminationAdvanceAllocations.$inferSelect;

export const advanceSettlements = mysqlTable(
  "advanceSettlements",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    runId: bigint("runId", { mode: "number" })
      .notNull()
      .references(() => payrollRuns.id),
    advanceId: bigint("advanceId", { mode: "number" })
      .notNull()
      .references(() => employeeAdvances.id),
    employeeId: bigint("employeeId", { mode: "number" }).notNull(),
    amount: decimal("amount", { precision: 15, scale: 2 }).notNull(),
    revisionNo: int("revisionNo").default(0).notNull(),
    direction: mysqlEnum("advanceSettlementDirection", [
      "APPLY",
      "REVERSE",
      "CARRYOVER_OUT",
    ])
      .default("APPLY")
      .notNull(),
    reversalOfId: bigint("reversalOfId", { mode: "number" }).references(
      (): AnyMySqlColumn => advanceSettlements.id,
    ),
    /** Nullable only for the legacy writer until the 0185 lifecycle is activated. */
    sourceKey: varchar("sourceKey", { length: 191 }),
    createdBy: int("createdBy").references(() => users.id),
    occurredAt: timestamp("occurredAt").defaultNow().notNull(),
    createdAt: timestamp("createdAt").defaultNow().notNull(),
  },
  (t) => ({
    runIdx: index("idx_advsettle_run").on(t.runId),
    runRevisionIdx: index("idx_advsettle_run_revision").on(
      t.runId,
      t.revisionNo,
    ),
    advanceIdx: index("idx_advsettle_advance").on(t.advanceId),
    sourceKeyUq: unique("uq_advsettle_source").on(t.sourceKey),
    reversalOnceUq: unique("uq_advsettle_reversal_once").on(t.reversalOfId),
    positiveAmount: check(
      "chk_advsettle_positive_amount",
      sql`${t.amount} > 0`,
    ),
    reversalShape: check(
      "chk_advsettle_reversal_shape",
      sql`(
        (${t.direction} = 'REVERSE' AND ${t.reversalOfId} IS NOT NULL) OR
        (${t.direction} IN ('APPLY', 'CARRYOVER_OUT') AND ${t.reversalOfId} IS NULL)
      )`,
    ),
  }),
);

export type AdvanceSettlement = typeof advanceSettlements.$inferSelect;

export type EmployeeAdvance = typeof employeeAdvances.$inferSelect;

export const commissionRunApprovalRequests = mysqlTable(
  "commissionRunApprovalRequests",
  {
    id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
    requestKey: varchar("requestKey", { length: 120 }).notNull(),
    runId: bigint("runId", { mode: "number" }).notNull().references(() => commissionRuns.id, { onDelete: "restrict" }),
    scopeBranchId: bigint("scopeBranchId", { mode: "number" }).references(() => branches.id),
    status: mysqlEnum("status", ["PENDING", "APPROVED", "REJECTED", "STALE"]).default("PENDING").notNull(),
    baseRunVersion: int("baseRunVersion").notNull(),
    payload: json("payload").notNull(),
    payloadHash: char("payloadHash", { length: 64 }).notNull(),
    reason: varchar("reason", { length: 500 }).notNull(),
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
    requestKeyUq: unique("uq_commission_run_approval_request_key").on(t.requestKey),
    pendingUq: unique("uq_commission_run_approval_pending").on(t.pendingGuard),
    decisionUq: unique("uq_commission_run_approval_decision").on(t.decisionKey),
    runStatusIdx: index("idx_commission_run_approval_run_status").on(t.runId, t.status),
    scopeStatusIdx: index("idx_commission_run_approval_scope_status").on(t.scopeBranchId, t.status),
    requesterIdx: index("idx_commission_run_approval_requester").on(t.requestedBy),
    reviewerIdx: index("idx_commission_run_approval_reviewer").on(t.reviewedBy),
    decisionShape: check("chk_commission_run_approval_decision", sql`(
      (${t.status} = 'PENDING' AND ${t.pendingGuard} IS NOT NULL AND ${t.reviewedBy} IS NULL AND ${t.reviewedAt} IS NULL AND ${t.decisionKey} IS NULL AND ${t.decisionHash} IS NULL AND ${t.appliedAt} IS NULL)
      OR (${t.status} = 'APPROVED' AND ${t.pendingGuard} IS NULL AND ${t.reviewedBy} IS NOT NULL AND ${t.reviewedAt} IS NOT NULL AND ${t.decisionKey} IS NOT NULL AND ${t.decisionHash} IS NOT NULL AND ${t.appliedAt} IS NOT NULL)
      OR (${t.status} IN ('REJECTED','STALE') AND ${t.pendingGuard} IS NULL AND ${t.reviewedBy} IS NOT NULL AND ${t.reviewedAt} IS NOT NULL AND ${t.decisionKey} IS NOT NULL AND ${t.decisionHash} IS NOT NULL AND ${t.appliedAt} IS NULL)
    )`),
    // `chk_commission_run_approval_maker_checker` أُسقط بالهجرة 0336؛ الحارس الخادمي باقٍ لغير المالك.
  }),
);

export type CommissionRunApprovalRequest = typeof commissionRunApprovalRequests.$inferSelect;

export type InsertCommissionRunApprovalRequest = typeof commissionRunApprovalRequests.$inferInsert;
