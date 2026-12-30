/**
 * shared/permissions.ts — نموذج الصلاحيات المشترك بين الخادم والعميل.
 *
 * الأدوار الأحد عشر: admin / manager / accountant / cashier / warehouse /
 *                 purchasing / print_operator / sales_rep / auditor / courier / user
 *
 * كل وحدة لها مستوى وصول: FULL / READ / NONE.
 * التخزين في DB هو فقط الانحرافات عن القالب (permissionsOverride).
 * الإنفاذ الحقيقي في الخادم عبر requireModule() في trpc.ts.
 */

export type AccessLevel = "FULL" | "READ" | "NONE";

export type RoleKey =
  | "admin"
  | "manager"
  | "accountant"
  | "cashier"
  | "warehouse"
  | "purchasing"
  | "print_operator"
  | "sales_rep"
  | "auditor"
  | "courier"
  | "user";

export interface RoleInfo {
  key: RoleKey;
  label: string;
  description: string;
  /** هل يرى هذا الدور التكلفة وهامش الربح؟ */
  canSeeCost?: boolean;
}

export const ROLES: RoleInfo[] = [
  { key: "admin",          label: "مدير النظام",       description: "وصول كامل + إدارة المستخدمين والإعدادات", canSeeCost: true },
  { key: "manager",        label: "مدير فرع",           description: "إدارة العمليات والتقارير بدون تعديل المستخدمين", canSeeCost: true },
  { key: "accountant",     label: "محاسب",              description: "التقارير المالية، الذمم، المصروفات، كشوف الحساب", canSeeCost: true },
  { key: "cashier",        label: "كاشير",               description: "نقطة بيع + مبيعات (لا يرى التكلفة)" },
  { key: "warehouse",      label: "أمين مخزن",           description: "المخزون والجرد والتحويلات" },
  { key: "purchasing",     label: "مسؤول مشتريات",       description: "أوامر شراء وموردون (منفصل عن المخزن)" },
  { key: "print_operator", label: "فني مطبعة",           description: "طلبات خدمة العملاء والطباعة فقط" },
  { key: "sales_rep",      label: "مندوب مبيعات",        description: "عروض أسعار ومتابعة عملاء بلا صندوق" },
  { key: "auditor",        label: "مدقّق / مراجع",       description: "قراءة كل شيء بلا كتابة — للمراجعة الخارجية" },
  { key: "courier",        label: "مندوب توصيل",         description: "توصيل الطلبات وتحصيل المبالغ عند التسليم — شاشة «توصيلاتي» فقط" },
  { key: "user",           label: "مستخدم عام",          description: "قراءة فقط لمعظم الوحدات" },
];

export interface PermissionModule {
  key: string;
  label: string;
  description?: string;
}

export const PERMISSION_MODULES: PermissionModule[] = [
  { key: "crm",          label: "إدارة علاقات العملاء", description: "الملف الموحد للعميل، المتابعات، المحادثات، عروض الأسعار والفرص" },
  { key: "campaigns",    label: "الحملات والعروض والكوبونات", description: "تخطيط الحملات واعتمادها وإدارة العروض والكوبونات وقياس نتائجها" },
  { key: "collections",  label: "التحصيل والذمم", description: "متابعة الاستحقاقات والوعود والتحصيل وربطها بحساب العميل" },
  // ⚠️ صدق التسمية (٢٥/٧): بوّابات أقسام نقطة البيع (POS_STATION_GATES) — كل وحدة تحكم **تبويباً بعينه**:
  // pos ⇐ «خدمات طباعة»، sales ⇐ «تجزئة»، workorders ⇐ «استقبال أوامر شغل». كانت الأسماء العامّة تُضلّل
  // المالك (يختار «نقطة البيع» متوقّعاً التجزئة فيفتح الطباعة) — التسمية الآن تسمّي القسم صراحةً.
  { key: "pos",          label: "كاشير خدمات الطباعة", description: "تبويب «خدمات طباعة» في نقطة البيع: نسخ/تجليد/طباعة فورية." },
  { key: "sales",        label: "كاشير التجزئة والمبيعات", description: "تبويب «تجزئة» في نقطة البيع + الفواتير والمرتجعات والذمم." },
  { key: "purchases",    label: "المشتريات",         description: "فواتير شراء، إضافة مخزنية تلقائية، دفعات موردين" },
  { key: "inventory",    label: "المخزون والأرصدة",  description: "حركات المخزون، التحويلات، الجرد" },
  { key: "workorders",   label: "استقبال أوامر الشغل", description: "تبويب «استقبال أوامر شغل» في نقطة البيع: تصميم/عربون + متابعة طلبات الطباعة والتخصيص." },
  { key: "channels",     label: "القنوات والوارد",     description: "صندوق الوارد الموحّد (واتساب/إنستغرام/المتجر) والمحادثات" },
  { key: "store",        label: "المتجر الإلكتروني",   description: "طلبات المتجر الإلكترونية: تثبيتها وطباعة الملصقات، والبنرات وإعدادات المتجر" },
  { key: "treasury",     label: "الخزينة والمدفوعات",  description: "لوحة الخزينة، السندات، التحويلات النقدية، الورديات" },
  { key: "suppliers",    label: "الموردون",           description: "إدارة الموردين وكشوف الحساب" },
  { key: "products",     label: "المنتجات",           description: "إدارة المنتجات والأسعار والوحدات" },
  { key: "productStudio", label: "استوديو المنتجات", description: "صور المنتجات ومحتواها فقط — بلا أسعار أو تكلفة أو مخزون" },
  { key: "expenses",     label: "المصروفات",          description: "إدخال وتعديل المصروفات اليومية" },
  { key: "reports",      label: "التقارير",           description: "تقارير المبيعات، الأرباح، أعمار الذمم" },
  { key: "assets",       label: "الأصول الثابتة",      description: "سجلّ الأصول، العهدة، الإهلاك، الصيانة، الاستبعاد" },
  { key: "hr",           label: "الموارد البشرية",     description: "الموظفون، الحضور، الرواتب، الإجازات، التوظيف" },
  { key: "commissions",  label: "الأهداف والعمولات",   description: "خطط العمولات، الأهداف الشهرية، احتساب واعتماد عمولات البائعين" },
  { key: "consignments", label: "بضاعة الأمانة",        description: "المودِعون، سندات الإيداع/السحب/الاستبدال، كشوف التسوية — بضاعة برسم البيع" },
  { key: "reservations", label: "الحجوزات",            description: "حجز منتجات للعملاء (استعلام توفّر + حجز بمدّة انتهاء) — حجز ناعم لا يمسّ المخزون الفعلي، يخصم المتاح فقط" },
  { key: "digital_cards", label: "البطاقات الرقمية والاشتراكات", description: "مزوّدو البطاقات والاشتراكات الرقمية، المحافظ، العروض، التسعير والبيع" },
  { key: "gifts",        label: "الهدايا والمجانيات",   description: "الوارد المجّاني من الموردين (صفر تكلفة) والصادر للعملاء (مصروف ترويجيّ بحوكمة اعتماد)" },
  { key: "catalogAnomalies", label: "تدقيق الكتالوج",   description: "لوحة كشف شذوذ التكلفة/السعر/المعامل — يفحص وجود بيانات مغلوطة (SINARLINE-class) بعست عدسات (L1-L6)" },
  { key: "courier",      label: "توصيلاتي (المندوب)",  description: "شاشة المندوب الذاتية: طلباتي، تأكيد التسليم والتحصيل، عهدتي" },
  { key: "announcements", label: "إعلانات الموظفين",    description: "نشر إعلانات داخلية للموظفين واستهدافها (كل/فرع/دور) ومتابعة الإقرار" },
  { key: "users",        label: "المستخدمون",         description: "إدارة المستخدمين والصلاحيات" },
  { key: "settings",     label: "الإعدادات",          description: "إعدادات النظام والفروع" },
];

/**
 * جميع مفاتيح الوحدات المسموح بها في النظام (بما فيها customers للترحيل المتوافق).
 * يُستخدَم لتقييد حقل permissionsOverride ومنع حقن مفاتيح عشوائية (VULN-RBAC-03).
 */
export const ALL_PERMISSION_MODULE_KEYS = [
  "crm",
  "campaigns",
  "collections",
  "pos",
  "sales",
  "purchases",
  "inventory",
  "workorders",
  "channels",
  "tasks",
  "store",
  "treasury",
  "suppliers",
  "products",
  "productStudio",
  "expenses",
  "reports",
  "assets",
  "hr",
  "commissions",
  "consignments",
  "reservations",
  "digital_cards",
  "gifts",
  "catalogAnomalies",
  "courier",
  "announcements",
  "users",
  "settings",
  "customers",
] as const;

export type PermissionModuleKey = (typeof ALL_PERMISSION_MODULE_KEYS)[number];

export type PermissionMap = Record<string, AccessLevel>;

export const ROLE_TEMPLATES: Record<RoleKey, PermissionMap> = {
  admin: {
    digital_cards: "FULL",
    reservations: "FULL",
    gifts: "FULL",
    crm: "FULL", campaigns: "FULL", collections: "FULL", store: "FULL",
    assets: "FULL",
    hr: "FULL",
    commissions: "FULL",
    consignments: "FULL",
    pos: "FULL", sales: "FULL", purchases: "FULL", inventory: "FULL", workorders: "FULL", channels: "FULL", treasury: "FULL",
    customers: "FULL", suppliers: "FULL", products: "FULL", expenses: "FULL", reports: "FULL",
    productStudio: "FULL",
    users: "FULL", settings: "FULL",
    catalogAnomalies: "FULL",
    announcements: "FULL",
  },
  manager: {
    digital_cards: "FULL",
    reservations: "FULL",
    gifts: "FULL",
    crm: "FULL", campaigns: "FULL", collections: "FULL",
    store: "FULL",
    assets: "FULL",
    hr: "FULL",
    commissions: "FULL",
    consignments: "FULL",
    pos: "FULL", sales: "FULL", purchases: "FULL", inventory: "FULL", workorders: "FULL", channels: "FULL", treasury: "FULL",
    customers: "FULL", suppliers: "FULL", products: "FULL", expenses: "FULL", reports: "FULL",
    productStudio: "FULL",
    users: "READ", settings: "READ",
    catalogAnomalies: "FULL",
    announcements: "FULL",
  },
  accountant: {
    digital_cards: "FULL",
    reservations: "READ",
    // READ لا FULL (تدقيق Codex P1): إنشاء الهدية يحتاج بحث منتجات (catalog.posList/forPurchase) وهو
    // خلف products≥READ، والمحاسب products=NONE ⇒ نموذج الإنشاء يفشل. المحاسب يراجع الهدايا (READ)؛
    // الإنشاء عمليّ (مخزن/مدير، وكلّهم products≥READ). الأثر الماليّ (GIFT_OUT/WAVG) تلقائيّ يراه بالتقارير.
    gifts: "READ",
    crm: "READ", campaigns: "READ", collections: "FULL",
    store: "READ",
    assets: "READ",
    hr: "READ",
    // READ: يراجع تشغيلات العمولة والأهداف بلا كتابة (الاحتساب/الاعتماد مديريان).
    commissions: "READ",
    // FULL: المحاسب يسجّل سندات الأمانة وينشئ كشوف التسوية؛ اعتماد الصرف مديريّ عبر treasury (الفصل محفوظ).
    consignments: "FULL",
    pos: "NONE", sales: "READ", purchases: "READ", inventory: "READ", workorders: "NONE", channels: "NONE", treasury: "FULL",
    customers: "READ", suppliers: "READ", products: "NONE", expenses: "FULL", reports: "FULL",
    productStudio: "FULL",
    users: "NONE", settings: "NONE",
    catalogAnomalies: "READ",
  },
  cashier: {
    digital_cards: "READ",
    reservations: "FULL",
    gifts: "NONE",
    crm: "FULL", campaigns: "READ", collections: "READ",
    store: "FULL",
    assets: "NONE",
    hr: "NONE",
    // NONE: الكاشير يرى أداءه الذاتي فقط عبر «أدائي» (protectedProcedure) لا عبر الوحدة.
    commissions: "NONE",
    // NONE: بيع صنف الأمانة من POS لا يتطلب الوحدة — الالتزام للمودِع يُشتق خادمياً.
    consignments: "NONE",
    // F2 (تدقيق ٢/٧): workorders READ→FULL — الكاشير ينشئ ويُسلّم أوامر الشغل فعلاً في نظام
    // الاستقبال الهجين (workOrders.create/deliver على cashierProcedure)؛ كان القالب READ سهواً
    // فبعد ربط requireModule("workorders","FULL") كان سيُحجب الكاشير القالبي عن سلوكه القائم.
    pos: "FULL", sales: "FULL", purchases: "NONE", inventory: "READ", workorders: "FULL", channels: "FULL", treasury: "READ",
    customers: "FULL", suppliers: "NONE", products: "READ", expenses: "FULL", reports: "NONE",
    productStudio: "FULL",
    users: "NONE", settings: "NONE",
  },
  warehouse: {
    digital_cards: "NONE",
    reservations: "READ",
    gifts: "FULL",
    crm: "READ", campaigns: "NONE", collections: "NONE",
    assets: "READ",
    hr: "NONE",
    commissions: "NONE",
    // FULL: أمين المخزن يسجّل سندات الإيداع/السحب الكمّية (استلام فعليّ)؛ لا يرى الحصة (ليس canSeeCost).
    consignments: "FULL",
    pos: "NONE", sales: "READ", purchases: "READ", inventory: "FULL", workorders: "READ", channels: "NONE", treasury: "NONE",
    // products: READ لا FULL — كتابة الكتالوج «مدير فأعلى» (productsManagerProcedure)؛ كان القالب
    // يَعِد FULL بينما البوّابة تمنعها فتظهر الصلاحية في المصفوفة ثم تفشل كل كتابة (تدقيق التثبيت
    // #26). صدق القالب (قرار المالك: الخادم هو الحقيقة). أمين المخزن يقرأ المنتجات (مخزون/استلام)
    // ويبحثها للشراء (productsPurchaseProcedure #27) — لا يُنشئ/يُعدّل الكتالوج.
    customers: "READ", suppliers: "FULL", products: "READ", expenses: "NONE", reports: "READ",
    productStudio: "FULL",
    users: "NONE", settings: "NONE",
  },
  purchasing: {
    digital_cards: "NONE",
    reservations: "NONE",
    gifts: "READ",
    crm: "NONE", campaigns: "NONE", collections: "NONE",
    assets: "NONE",
    hr: "NONE",
    commissions: "NONE",
    // READ: يرى المودِعين كي لا يفتح لهم أمر شراء خطأً؛ لا يكتب سندات أمانة.
    consignments: "READ",
    pos: "NONE", sales: "NONE", purchases: "FULL", inventory: "READ", workorders: "NONE", channels: "NONE", treasury: "NONE",
    customers: "NONE", suppliers: "FULL", products: "READ", expenses: "NONE", reports: "READ",
    productStudio: "FULL",
    users: "NONE", settings: "NONE",
  },
  print_operator: {
    // READ: فنّي المطبعة يشغّل محطة الاستقبال فعلياً؛ شبكة البيع لا تُخرج تكلفةً أو هامشاً
    // أو رصيد محفظة، بينما شاشات الإدارة تبقى خلف بوابة المدير المستقلة.
    digital_cards: "READ",
    reservations: "NONE",
    gifts: "NONE",
    // crm=FULL (٨/٨، مراجعة Codex P1): فنّي المطبعة يشغّل محطة الاستقبال فعلياً، وطلبات القنوات
    // (واتساب/انستغرام/تيك توك/اتصال) تُنشئ العميل تلقائياً وتربط سجلّه — وهو طلب المالك الصريح.
    // كان crm=READ يجعل customersCashierProcedure (moduleProcedure يشترط crm=FULL) يرفض الإنشاء
    // فيُجهَض الطلب كلّه رغم إدراج الدور في allowlist. FULL هنا = إنشاء عميل/ملاحظات فقط (التعديل/
    // الحذف manager؛ سقف الائتمان يُثبَّت "0" لغير المرتفع خادمياً) — مطابقٌ لكاشير/مندوب.
    crm: "FULL", campaigns: "READ", collections: "NONE",
    assets: "NONE",
    hr: "NONE",
    commissions: "NONE",
    consignments: "NONE",
    // sales يبقى NONE: طباعة فواتير الاستقبال لا تحتاج فتح وحدة المبيعات كاملةً (كان يكشف عروض
    // الأسعار — مراجعة Codex). الطباعة/الجلب تمرّ ببوّابة invoiceViewProcedure التي تقبل صلاحية
    // الاستقبال (workorders:FULL) نفسها، محميّةً بالفرع.
    pos: "NONE", sales: "NONE", purchases: "NONE", inventory: "NONE", workorders: "FULL", channels: "READ", treasury: "NONE",
    customers: "READ", suppliers: "NONE", products: "READ", expenses: "NONE", reports: "NONE",
    productStudio: "FULL",
    users: "NONE", settings: "NONE",
  },
  sales_rep: {
    digital_cards: "NONE",
    reservations: "FULL",
    gifts: "NONE",
    crm: "FULL", campaigns: "READ", collections: "READ",
    store: "FULL",
    assets: "NONE",
    hr: "NONE",
    // NONE: كالكاشير — أداؤه الذاتي عبر «أدائي»؛ إدارة الخطط والأهداف مديرية.
    commissions: "NONE",
    consignments: "NONE",
    pos: "NONE", sales: "READ", purchases: "NONE", inventory: "NONE", workorders: "NONE", channels: "READ", treasury: "NONE",
    customers: "FULL", suppliers: "NONE", products: "READ", expenses: "NONE", reports: "NONE",
    productStudio: "FULL",
    users: "NONE", settings: "NONE",
  },
  auditor: {
    digital_cards: "READ",
    reservations: "READ",
    gifts: "READ",
    crm: "READ", campaigns: "READ", collections: "READ",
    store: "READ",
    assets: "READ",
    hr: "READ",
    commissions: "READ",
    consignments: "READ",
    pos: "READ", sales: "READ", purchases: "READ", inventory: "READ", workorders: "READ", channels: "READ", treasury: "READ",
    customers: "READ", suppliers: "READ", products: "READ", expenses: "READ", reports: "READ",
    productStudio: "READ",
    users: "READ", settings: "READ",
    catalogAnomalies: "READ",
    announcements: "READ",
  },
  user: {
    digital_cards: "NONE",
    reservations: "NONE",
    gifts: "NONE",
    crm: "READ", campaigns: "NONE", collections: "NONE",
    assets: "NONE",
    hr: "NONE",
    commissions: "NONE",
    consignments: "NONE",
    pos: "NONE", sales: "READ", purchases: "NONE", inventory: "READ", workorders: "READ", channels: "NONE", treasury: "NONE",
    customers: "READ", suppliers: "READ", products: "READ", expenses: "NONE", reports: "READ",
    productStudio: "FULL",
    users: "NONE", settings: "NONE",
  },
  courier: {
    digital_cards: "NONE",
    crm: "NONE", campaigns: "NONE", collections: "NONE",
    // مندوب توصيل ذاتي الخدمة: يرى «توصيلاتي» فقط (courier=FULL). كل الوحدات الأخرى NONE —
    // بياناته (اسم/هاتف/عنوان الزبون + COD) تأتي من نقاط courier الذاتية لا من وحدات العملاء/المبيعات.
    courier: "FULL",
    reservations: "NONE",
    store: "NONE", assets: "NONE", hr: "NONE", commissions: "NONE", consignments: "NONE", gifts: "NONE",
    pos: "NONE", sales: "NONE", purchases: "NONE", inventory: "NONE", workorders: "NONE", channels: "NONE", treasury: "NONE",
    customers: "NONE", suppliers: "NONE", products: "NONE", expenses: "NONE", reports: "NONE",
    productStudio: "NONE",
    users: "NONE", settings: "NONE",
  },
};

/**
 * جميع أدوار موظفي الشركة المخوّلين بالتقاط صور المنتجات ورفعها للاعتماد في استوديو المنتجات
 * (عدا مندوب التوصيل `courier` غير المشمول).
 */
export const STUDIO_ACCESS_ROLES: RoleKey[] = [
  "admin",
  "manager",
  "accountant",
  "cashier",
  "warehouse",
  "purchasing",
  "print_operator",
  "sales_rep",
  "auditor",
  "user",
];

/**
 * أدوار قسم الكاشير الجاهزة (٢٣/٧/٢٦) — «كاشير تجزئة» و«كاشير طباعة»: دورا `cashier` مخصّصان يحصر
 * كلٌّ منهما في **تبويب قسمه الواحد**، مع بقاء سائر قدرات الكاشير (وردية/عملاء/مصروفات/متجر…).
 * تُبذَر في جدول `roles` (baseRole=cashier + خريطة كاملة) فتُحَلّ في context إلى permissionsOverride
 * مشتقّ ⇒ تعمل كل بوّابات الخادم بلا تغيير. العزل: تجزئة⇐`sales`، طباعة⇐`pos`، استقبال⇐`workorders`.
 *  - «كاشير تجزئة»: يبيع التجزئة فقط ⇒ pos=NONE (لا خدمات طباعة) + workorders=NONE (لا استقبال).
 *  - «كاشير طباعة»: يبيع خدمات الطباعة فقط ⇒ sales=NONE (لا تجزئة) + workorders=NONE (لا استقبال).
 */
export interface SectionRoleSpec {
  key: string;
  label: string;
  description: string;
  baseRole: RoleKey;
  permissions: PermissionMap;
  /** قسم POS المرتبط بالدور (تلميح عرض في منتقي الدور — الحقيقة مشتقّة). */
  station?: PosStation;
  canSeeCost?: boolean;
}

/**
 * الأدوار القياسية المرتبطة بأقسام POS (٢٣/٧ + ش٣ ٢٤/٧) — دورا كاشير القسمين + **موظف الاستقبال**
 * الجديد. تُبذَر صفوف `isSystem=true` محميّة من الحذف/تغيير الفئة، قابلة للتحرير المُدقَّق، وأيّ دور
 * دقيق يُبنى «انسخ ثم عدّل» منها. baseRole=cashier ⇒ تُحَلّ في context إلى permissionsOverride مشتقّ
 * فتعمل كل بوّابات الخادم بلا تغيير. العزل: تجزئة⇐`sales`، طباعة⇐`pos`، استقبال⇐`workorders`.
 */
export const SECTION_CASHIER_ROLES: SectionRoleSpec[] = [
  {
    key: "retail_cashier",
    label: "كاشير تجزئة",
    description: "كاشير مخصّص لقسم التجزئة فقط — لا يرى «خدمات طباعة» ولا «استقبال أوامر شغل».",
    baseRole: "cashier",
    permissions: { ...ROLE_TEMPLATES.cashier, pos: "NONE", workorders: "NONE" },
    station: "RETAIL",
  },
  {
    key: "print_cashier",
    label: "كاشير طباعة",
    description: "كاشير مخصّص لقسم خدمات الطباعة والاستنساخ فقط — لا يرى «التجزئة» ولا «استقبال أوامر شغل».",
    baseRole: "cashier",
    permissions: { ...ROLE_TEMPLATES.cashier, sales: "NONE", workorders: "NONE" },
    station: "PRINT_SERVICES",
  },
  {
    // ش٣ (قرار المالك): دور جديد يسدّ فجوة — كان موظف الاستقبال يُجبَر على «كاشير» الأوسع أو تخصيصٍ
    // يدويّ (فخّ سوء الإسناد نفسه). استقبال أوامر الشغل (عربون/تصميم) بلا تجزئة ولا خدمات طباعة.
    key: "reception_clerk",
    label: "موظف استقبال",
    description: "موظف استقبال أوامر الشغل وطلبات المتجر الإلكتروني والتوصيل والحجوزات — لا يرى «التجزئة» ولا «خدمات الطباعة».",
    baseRole: "cashier",
    // قراءة الفواتير فقط: يرى فاتورة طلبه بعد التسليم/الإرسال من دون أن يفتح
    // كاشير التجزئة أو يستطيع إصدار مبيعات مستقلة.
    permissions: { ...ROLE_TEMPLATES.cashier, sales: "READ", pos: "NONE" },
    station: "RECEPTION",
  },
];

export const HR_SPECIALIST_ROLE: SectionRoleSpec = {
  key: "hr_specialist",
  label: "مسؤول موارد بشرية",
  description: "إدارة شؤون الموظفين والحضور والإجازات والتوظيف والسلف دون فتح المبيعات أو الخزينة العامة.",
  baseRole: "manager",
  permissions: {
    ...Object.fromEntries(ALL_PERMISSION_MODULE_KEYS.map((k) => [k, "NONE" as AccessLevel])),
    hr: "FULL",
    announcements: "READ",
  },
  canSeeCost: false,
};

export const PRODUCT_PHOTOGRAPHER_ROLE: SectionRoleSpec = {
  key: "product_photographer",
  label: "مصوّر منتجات",
  description: "حساب مخصّص ومركّز لتصوير المنتجات وطابور المنتجات بلا صور فقط، دون ربط باركود أو تعديل أسعار أو قوائم أخرى.",
  baseRole: "user",
  permissions: {
    ...Object.fromEntries(ALL_PERMISSION_MODULE_KEYS.map((k) => [k, "NONE" as AccessLevel])),
    productStudio: "FULL",
  },
  canSeeCost: false,
};

export const CATALOG_MEDIA_SUPERVISOR_ROLE: SectionRoleSpec = {
  key: "catalog_media_supervisor",
  label: "مشرف استوديو ومحتوى منتجات",
  description: "مراجعة واعتماد صور المصوّرين ومكتبة الاستوديو ومسودات المحتوى وأوصاف وباركودات المنتجات دون كشف سعر التكلفة أو الربح.",
  baseRole: "user",
  permissions: {
    ...Object.fromEntries(ALL_PERMISSION_MODULE_KEYS.map((k) => [k, "NONE" as AccessLevel])),
    products: "FULL",
    productStudio: "FULL",
    announcements: "READ",
  },
  canSeeCost: false,
};

export const COLLECTIONS_OFFICER_ROLE: SectionRoleSpec = {
  key: "collections_officer",
  label: "محصّل ذمم ومتابعة عملاء",
  description: "متابعة ذمم الزبائن والوعود بالدفع وتحصيل المبالغ بسندات قبض ضمن محفظة تحصيل يومية دون فتح شاشات البيع أو التكلفة.",
  baseRole: "accountant",
  permissions: {
    ...Object.fromEntries(ALL_PERMISSION_MODULE_KEYS.map((k) => [k, "NONE" as AccessLevel])),
    crm: "FULL",
    customers: "FULL",
    collections: "FULL",
    sales: "READ",
    treasury: "FULL",
    announcements: "READ",
  },
  canSeeCost: false,
};

export const SYSTEM_PRESET_ROLES: SectionRoleSpec[] = [
  ...SECTION_CASHIER_ROLES,
  HR_SPECIALIST_ROLE,
  PRODUCT_PHOTOGRAPHER_ROLE,
  CATALOG_MEDIA_SUPERVISOR_ROLE,
  COLLECTIONS_OFFICER_ROLE,
];

export function resolvePermissions(
  role: RoleKey,
  override: PermissionMap | null | undefined
): PermissionMap {
  return applyPermissionOverrides(ROLE_TEMPLATES[role] ?? ROLE_TEMPLATES.user, override);
}

/** يطبّق استثناءات على أي خريطة أساس، بما فيها خريطة دور مخصّص. */
export function applyPermissionOverrides(
  base: PermissionMap,
  override: PermissionMap | null | undefined,
): PermissionMap {
  if (!override) return { ...base };
  const out: PermissionMap = { ...base };
  // ترحيل ناعم: أي تخصيص قديم لوحدة customers يظلّ حاكماً لـCRM إلى أن يُحفظ تخصيص CRM صريح.
  // بهذا لا تمنح الترقية وصولاً لعميل حُجب عنه العملاء سابقاً، مع إزالة الوحدة المكررة من المصفوفة.
  const legacyCustomer = override.customers;
  const explicitCrm = override.crm;
  if (legacyCustomer === "FULL" || legacyCustomer === "READ" || legacyCustomer === "NONE") {
    out.customers = legacyCustomer;
  }
  if (!(explicitCrm === "FULL" || explicitCrm === "READ" || explicitCrm === "NONE") &&
      (legacyCustomer === "FULL" || legacyCustomer === "READ" || legacyCustomer === "NONE")) {
    out.crm = legacyCustomer;
  }
  for (const m of PERMISSION_MODULES) {
    const v = override[m.key];
    if (v === "FULL" || v === "READ" || v === "NONE") out[m.key] = v;
  }
  return out;
}

export function diffFromTemplate(
  role: RoleKey,
  permissions: PermissionMap
): PermissionMap | null {
  return diffFromPermissions(ROLE_TEMPLATES[role] ?? ROLE_TEMPLATES.user, permissions);
}

/** فرق الصلاحيات عن خريطة أساس محددة (مثلاً الدور المخصّص المسنَد للمستخدم). */
export function diffFromPermissions(
  base: PermissionMap,
  permissions: PermissionMap,
): PermissionMap | null {
  const diff: PermissionMap = {};
  let changed = 0;
  const legacyCustomers = permissions.customers;
  if ((legacyCustomers === "FULL" || legacyCustomers === "READ" || legacyCustomers === "NONE") &&
      legacyCustomers !== base.customers) {
    diff.customers = legacyCustomers;
    changed++;
  }
  for (const m of PERMISSION_MODULES) {
    // المفتاح الغائب = NONE («منع افتراضي») — توحيد الدلالات الثلاث (مراجعة عدائية ٢٤/٧):
    // كانت خرائط الأدوار المخصّصة المخزَّنة قبل إضافة وحدة جديدة إلى PERMISSION_MODULES تُحَلّ
    // هنا إلى قيمة **القالب الحالي** (المفتاح الغائب يُتخطّى ⇒ لا override) بينما محرّر الأدوار
    // يعرضه «لا وصول» وnormalizePermissions يخزّنه NONE عند أول حفظ ⇒ إنفاذٌ يكذب على مصفوفة
    // التدقيق ثم ينقلب صامتاً. الغائب الآن NONE في كل الطبقات؛ فتح وحدة جديدة لدور مخزَّن قرارٌ
    // صريح من شاشة «الأدوار والصلاحيات» لا أثرٌ جانبيّ لتوسّع القالب.
    const raw = permissions[m.key];
    const v: AccessLevel = raw === "FULL" || raw === "READ" || raw === "NONE" ? raw : "NONE";
    const b: AccessLevel = base[m.key] ?? "NONE";
    if (v !== b) { diff[m.key] = v; changed++; }
  }
  return changed > 0 ? diff : null;
}

/** هل يحقّق مستوى محسوب المستوى الأدنى المطلوب؟ (FULL يشمل READ.) */
export function levelSatisfies(level: AccessLevel | undefined | null, minLevel: AccessLevel): boolean {
  if (level === "FULL") return minLevel === "FULL" || minLevel === "READ";
  if (level === "READ") return minLevel === "READ";
  return false;
}

/** فحص بخريطة الوحدة المحلولة (قالب + override) — يطابق دلالة requireModule في الخادم. */
export function hasModuleAccess(
  role: string,
  override: PermissionMap | null | undefined,
  moduleKey: string,
  minLevel: AccessLevel
): boolean {
  if (role === "admin") return true;
  const map = resolvePermissions(role as RoleKey, override);
  return levelSatisfies(map[moduleKey] ?? "NONE", minLevel);
}

/**
 * قاعدة البوّابة الموحّدة (خادم + واجهة) — إصلاح «فتحتُ صلاحيات لحساب ولم تُطبَّق»:
 *  - admin يمرّ دائماً.
 *  - دور ضمن قائمة البوّابة ⇒ يمرّ إن حقّقت **خريطته المحلولة** المستوى (إنفاذ F2:
 *    override مُقيِّد يُنفَّذ حتى على الأدوار المسموحة).
 *  - دور خارج القائمة ⇒ يمرّ فقط إن مُنح **صراحةً** (override فردي أو دور مخصّص)
 *    مستوى الوحدة المطلوب — القالب وحده لا يفتح بوّابة أضيق من وعده عمداً
 *    (توسيع القوالب قرار سياسة يُتّخذ بوّابةً-بوّابة لا هنا).
 */
export function moduleAccessAllowed(
  role: string,
  override: PermissionMap | null | undefined,
  moduleKey: string,
  minLevel: AccessLevel,
  allowedRoles: readonly string[]
): boolean {
  if (role === "admin") return true;
  if (allowedRoles.includes(role)) {
    return hasModuleAccess(role, override, moduleKey, minLevel);
  }
  return levelSatisfies(override?.[moduleKey], minLevel);
}

export function canSeeCost(role: string): boolean {
  const info = ROLES.find((r) => r.key === role);
  return info?.canSeeCost === true;
}

/* ============================ الأثر الفعليّ (طبقة الشفافية — ش١ RBAC) ============================
 * «العرض يقول الحقيقة عن السلوك». هذه الدوال تشتقّ من الخريطة المحلولة **ما سيراه/يستطيعه الحساب فعلاً**
 * (لا من الـdiff الخام) — مصدرٌ واحد يستهلكه الخادم (users.effectivePermissions) والعميل (عمود «القسم
 * الفعليّ» + معاينة الإسناد الحيّة) فيستحيل أن ينحرف العرض عن الإنفاذ. الإنفاذ يبقى خادمياً كما هو. */

/** أقسام نقطة البيع الثلاثة — كلٌّ محروسٌ بوحدته الخادمية بالضبط (مرآة posModeGates/بوّابات الخادم). */
export type PosStation = "RETAIL" | "PRINT_SERVICES" | "RECEPTION";

/** بوّابة كل قسم: الوحدة الحارسة + الأدوار القالبية المسموح لها (خارجها: منحٌ صريح). مصدر حقيقة واحد
 *  يستهلكه posModeGates (العميل) وderiveEffectiveAccess (الخادم+العميل) — لا تعريفان متباينان. */
export const POS_STATION_GATES: Record<PosStation, { module: string; allowedRoles: RoleKey[] }> = {
  RETAIL: { module: "sales", allowedRoles: ["cashier", "manager"] },
  PRINT_SERVICES: { module: "pos", allowedRoles: ["cashier", "manager"] },
  // ش٣ (قرار المالك): فنّي المطبعة يُضاف لمحطة الاستقبال — اتّساقاً مع قالبه workorders=FULL ومع
  // workordersExecProcedure الخادميّة التي تسرده أصلاً (كان يُحجب عن تبويب RECEPTION رغم صلاحيته).
  RECEPTION: { module: "workorders", allowedRoles: ["cashier", "manager", "print_operator"] },
};

export const POS_STATION_LABEL: Record<PosStation, string> = {
  RETAIL: "تجزئة",
  PRINT_SERVICES: "خدمات طباعة",
  RECEPTION: "استقبال أوامر شغل",
};

/** هل يستطيع هذا (الدور + الأوفررايد) استخدام هذا القسم فعلاً؟ — موحَّدة مع moduleAccessAllowed. */
export function canUseStation(
  station: PosStation,
  role: string | undefined,
  override?: PermissionMap | null,
): boolean {
  if (!role) return false;
  const g = POS_STATION_GATES[station];
  return moduleAccessAllowed(role, override ?? null, g.module, "FULL", g.allowedRoles);
}

export const DIGITAL_ACCOUNTING_ISSUANCE_ROLES: RoleKey[] = [
  "admin",
  "manager",
  "accountant",
];

/**
 * صلاحية إصدار البطاقات والاشتراكات بالهدايا وبالنثرية التشغيلية ومن مركز البطاقات:
 * «محاسب فما فوق» (`accountant`, `manager`, `admin`, `owner`) أو منح صريح `digital_cards = FULL`.
 */
export function canIssueDigitalGiftOrExpense(
  role: string | undefined,
  override?: PermissionMap | null,
): boolean {
  if (!role) return false;
  return moduleAccessAllowed(
    role,
    override ?? null,
    "digital_cards",
    "FULL",
    DIGITAL_ACCOUNTING_ISSUANCE_ROLES,
  );
}

/**
 * البطاقات الرقمية منتج بيع وإصدار، لذا تُتاح في محطتي التجزئة والاستقبال ولصلاحيات محاسب فما فوق.
 * صلاحية وحدة digital_cards نفسها تُفحَص منفصلةً في الخادم؛ هذه الدالة لا تفتح محطة الطباعة.
 */
export function canUseDigitalCardsSellingStation(
  role: string | undefined,
  override?: PermissionMap | null,
): boolean {
  return (
    canUseStation("RETAIL", role, override) ||
    canUseStation("RECEPTION", role, override) ||
    canIssueDigitalGiftOrExpense(role, override)
  );
}

/** الأقسام التي يفتحها الحساب فعلاً (بالترتيب الثابت تجزئة→طباعة→استقبال). */
export function visibleStations(role: string | undefined, override?: PermissionMap | null): PosStation[] {
  return (Object.keys(POS_STATION_GATES) as PosStation[]).filter((s) => canUseStation(s, role, override));
}

export interface EffectiveAccessSummary {
  /** الخريطة المحلولة الكاملة (قالب + أوفررايد) — القيمة الفعّالة لكل وحدة. */
  resolved: PermissionMap;
  /** القسم الفعليّ المشتقّ: قسمٌ واحد بعينه، أو MULTI (أكثر من قسم/مدير)، أو NONE (لا قسم بيع). */
  station: PosStation | "MULTI" | "NONE";
  /** كل الأقسام المرئية (لتفصيل «سيرى: تجزئة + استقبال»). */
  stations: PosStation[];
  /** هل يرى التكلفة/الربح؟ */
  canSeeCost: boolean;
}

/**
 * يشتقّ «الأثر الفعليّ» لحساب من دوره الفعّال (baseRole للأدوار المخصّصة) وأوفررايده المحلول.
 * ⚠️ للأدوار المخصّصة: مرّر role=baseRole وoverride=diffFromTemplate(baseRole, roleMap) — أي المُحلَّل
 * كما يفعل السياق تماماً، لا العمود الخام. الخادم يوفّر هذا عبر computeEffectivePermissions.
 */
export function deriveEffectiveAccess(
  role: string | undefined,
  override?: PermissionMap | null,
): EffectiveAccessSummary {
  const resolved = role ? resolvePermissions(role as RoleKey, override ?? null) : {};
  const stations = visibleStations(role, override);
  const station: PosStation | "MULTI" | "NONE" =
    stations.length === 0 ? "NONE" : stations.length === 1 ? stations[0] : "MULTI";
  return { resolved, station, stations, canSeeCost: canSeeCost(role ?? "") };
}

/** وصفٌ عربيّ موجز للقسم الفعليّ (للعرض في القوائم والمعاينة). */
export function effectiveStationLabel(summary: EffectiveAccessSummary): string {
  if (summary.station === "NONE") return "لا قسم بيع";
  if (summary.station === "MULTI") return summary.stations.map((s) => POS_STATION_LABEL[s]).join(" + ");
  return POS_STATION_LABEL[summary.station];
}

export function accessLabel(a: AccessLevel): string {
  return a === "FULL" ? "كامل" : a === "READ" ? "قراءة" : "لا وصول";
}

/** قائمة الأدوار المصرَّح بها (للتحقق في الخادم). */
export const ALL_ROLES: RoleKey[] = ROLES.map((r) => r.key);

/** هل المستخدم ينتمي حصرياً لدور الاستقبال أو خدمة الزبائن لتلقي وطباعة قصاصات تنبيه طلبات المتجر؟ */
export function isStoreOrderAlertRecipientUser(
  user:
    | {
        role?: string | null;
        isOwner?: boolean;
        roleLockedByInactiveCustomRole?: boolean;
        customRoleKey?: string | null;
        customRoleLabel?: string | null;
        jobTitle?: string | null;
        permissionsOverride?: unknown;
      }
    | null
    | undefined,
): boolean {
  if (!user || user.roleLockedByInactiveCustomRole || user.isOwner) return false;
  if (user.role === "admin" || user.role === "manager") return false;
  const key = (user.customRoleKey ?? "").trim().toLowerCase();
  const label = (user.customRoleLabel ?? "").trim();
  const jobTitle = (user.jobTitle ?? "").trim();
  if (
    key === "reception_clerk" ||
    key === "customer_service" ||
    label.includes("استقبال") ||
    label.includes("خدمة الزبائن") ||
    label.includes("خدمة العملاء") ||
    label.includes("خدمة عملاء")
  ) {
    return true;
  }
  if (!user.role) return false;
  const override =
    user.permissionsOverride && typeof user.permissionsOverride === "object"
      ? (user.permissionsOverride as PermissionMap)
      : null;
  const perms = resolvePermissions(user.role as RoleKey, override);
  if (
    perms.store !== "NONE" &&
    (jobTitle.includes("استقبال") ||
      jobTitle.includes("خدمة الزبائن") ||
      jobTitle.includes("خدمة العملاء") ||
      jobTitle.includes("خدمة عملاء"))
  ) {
    return true;
  }
  return (
    perms.workorders === "FULL" &&
    perms.store !== "NONE" &&
    perms.pos === "NONE" &&
    perms.sales !== "FULL"
  );
}
