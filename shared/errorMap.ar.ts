// خريطة أخطاء عربية موحّدة — يستعملها errorFormatter في tRPC ليرى المستخدم رسالة مفهومة
// بدل رمز فنّي أو «Something went wrong». مشتركة بين الخادم والعميل.
//
// (١٥/٧/٢٦) ترقية تشخيصية بطلب المالك: الرسالة تسمّي «أين» (الحقل/الشاشة) و«ما» (القيمة
// المرفوضة) و«لماذا» (السبب) و«الإجراء» — بدل «هذا السجلّ موجود مسبقاً» العامة:
//   • ER_DUP_ENTRY: يفكّ اسم القيد الفريد عبر سجلّ UNIQUE_AR (كل قيود UNIQUE في المخطط)
//     ويستخرج القيمة المتصادمة من رسالة MySQL.
//   • ER_BAD_NULL_ERROR / ER_NO_REFERENCED_ROW_2 / ER_ROW_IS_REFERENCED_2: يسمّي
//     الحقل/الجدول المعنيّ بالعربية (COLUMN_AR / TABLE_AR).
//   • أخطاء تحقق zod (مدخلات الراوترات): تُترجم بأسماء الحقول بدل «طلب غير صالح» العامة.
// ⚠️ عند إضافة قيد UNIQUE جديد في drizzle/schema.ts أضِف مدخله هنا في UNIQUE_AR.

/** رموز أخطاء MySQL (mysql2) → رسالة عربية (المستوى الاحتياطي حين يتعذّر التفكيك الأدقّ). */
const MYSQL_AR: Record<string, string> = {
  ER_DUP_ENTRY: "هذا السجلّ موجود مسبقاً (قيمة مكرّرة).",
  ER_LOCK_WAIT_TIMEOUT: "العملية مشغولة الآن، أعد المحاولة بعد لحظات.",
  ER_LOCK_DEADLOCK: "تعارض مؤقّت في قاعدة البيانات، أعد المحاولة.",
  ER_NO_REFERENCED_ROW_2: "قيمة مرتبطة غير موجودة (تحقّق من الاختيار).",
  ER_ROW_IS_REFERENCED_2: "لا يمكن الحذف: السجلّ مستعمَل في مكان آخر.",
  ER_DATA_TOO_LONG: "قيمة أطول من المسموح.",
  ER_BAD_NULL_ERROR: "حقل مطلوب تُرك فارغاً.",
  ECONNREFUSED: "تعذّر الاتصال بقاعدة البيانات.",
  PROTOCOL_CONNECTION_LOST: "انقطع الاتصال بقاعدة البيانات، أعد المحاولة.",
  ETIMEDOUT: "انتهت مهلة الاتصال بقاعدة البيانات.",
};

/** أسماء عربية للأعمدة الشائعة — تُعرض في «الحقل …» (تكرار/فارغ/أطول من المسموح/zod). */
const COLUMN_AR: Record<string, string> = {
  url: "الصورة",
  sku: "رمز الصنف",
  name: "الاسم",
  barcode: "الباركود",
  phone: "الهاتف",
  phone2: "الهاتف ٢",
  phone3: "الهاتف ٣",
  whatsapp: "واتساب",
  email: "البريد الإلكتروني",
  address: "العنوان",
  city: "المدينة",
  district: "المنطقة",
  notes: "الملاحظات",
  description: "الوصف",
  caption: "وصف الصورة",
  legacyCode: "الرقم القديم",
  variantName: "اسم المتغيّر",
  unitName: "اسم الوحدة",
  title: "العنوان",
  customizationText: "نصّ التخصيص",
  payee: "جهة الصرف",
  referenceNumber: "الرقم المرجعي",
  // إضافات الترقية التشخيصية (تُستعمل أيضاً لمسارات zod وأخطاء FK):
  quantity: "الكمية",
  baseQuantity: "الكمية بالوحدة الأساس",
  price: "السعر",
  unitPrice: "سعر الوحدة",
  costPrice: "التكلفة",
  conversionFactor: "معامل التحويل",
  branchId: "الفرع",
  customerId: "العميل",
  supplierId: "المورّد",
  productId: "المنتج",
  variantId: "متغيّر المنتج",
  productUnitId: "وحدة المنتج",
  invoiceId: "الفاتورة",
  employeeId: "الموظف",
  userId: "المستخدم",
  categoryId: "الفئة",
  amount: "المبلغ",
  paidAmount: "المبلغ المدفوع",
  total: "الإجمالي",
  discount: "الخصم",
  taxRate: "نسبة الضريبة",
  exchangeRate: "سعر الصرف",
  creditLimit: "سقف الائتمان",
  openingBalance: "الرصيد الافتتاحي",
  period: "الفترة",
  date: "التاريخ",
  dueDate: "تاريخ الاستحقاق",
  password: "كلمة المرور",
  role: "الدور",
  code: "الرمز",
  username: "اسم المستخدم",
  nationalId: "الرقم الوطني",
  firstName: "الاسم الأول",
  lastName: "اللقب",
  fatherName: "اسم الأب",
  position: "المنصب",
  department: "القسم",
  salary: "الراتب",
  hireDate: "تاريخ التعيين",
  items: "البنود",
};

/** أسماء عربية للجداول — تُعرض في أخطاء المفاتيح الأجنبية (حذف/اختيار مرتبط). */
const TABLE_AR: Record<string, string> = {
  products: "المنتجات",
  productVariants: "متغيّرات المنتج",
  productUnits: "وحدات المنتج",
  productUnitBarcodes: "بدائل الباركود",
  productPrices: "أسعار المنتج",
  categories: "فئات المنتجات",
  customers: "العملاء",
  suppliers: "الموردون",
  invoices: "الفواتير",
  invoiceItems: "بنود الفواتير",
  receipts: "السندات",
  quotations: "عروض الأسعار",
  purchaseOrders: "أوامر الشراء",
  purchaseOrderItems: "بنود أوامر الشراء",
  goodsReceipts: "أذونات الاستلام المخزني",
  goodsReceiptItems: "بنود أذونات الاستلام",
  goodsReceiptReversals: "مستندات عكس الاستلام",
  supplierInvoices: "فواتير الموردين",
  supplierInvoiceDraftRevisions: "مراجعات مسودات فواتير الموردين",
  supplierInvoiceLines: "بنود فواتير الموردين",
  purchaseReturnRequests: "طلبات مرتجع الشراء",
  purchaseReturnRequestItems: "بنود طلبات مرتجع الشراء",
  purchaseReturnReversalRequests: "طلبات عكس مرتجع الشراء",
  purchaseReturnReversals: "مستندات عكس مرتجع الشراء",
  supplierPaymentRequests: "طلبات سداد الموردين",
  supplierPaymentRequestAllocations: "تخصيصات طلبات سداد الموردين",
  legacySupplierInvoiceSettlements: "أدلة التسوية الإرثية لفواتير الموردين",
  supplierPayments: "دفعات الموردين",
  supplierPaymentAllocations: "تخصيصات دفعات الموردين",
  supplierPaymentRefundRequests: "طلبات استرداد دفعات الموردين",
  supplierPaymentRefunds: "استردادات دفعات الموردين",
  purchaseCharges: "مصروفات الشراء",
  purchaseChargeAllocations: "تخصيصات مصروفات الشراء",
  purchaseIntegrityCases: "قضايا نزاهة الشراء",
  purchaseIntegrityCaseEvents: "أحداث قضايا نزاهة الشراء",
  deliveryCodWriteOffRequests: "طلبات شطب عجز عهدة التوصيل",
  commissionRunApprovalRequests: "طلبات اعتماد تشغيلات العمولات",
  salesLeads: "العملاء المحتملون",
  salesLeadEvents: "أحداث العملاء المحتملين",
  salesOpportunities: "فرص المبيعات",
  salesOpportunityEvents: "أحداث فرص المبيعات",
  salesControlRequests: "طلبات التحكم بفواتير المبيعات",
  salesExchangeCommands: "أوامر استبدال فواتير المبيعات",
  workOrders: "أوامر الشغل",
  onlineOrders: "طلبات المتجر",
  stockMovements: "حركات المخزون",
  branchStock: "أرصدة المخزون",
  stockTransfers: "التحويلات المخزنية",
  branches: "الفروع",
  users: "المستخدمون",
  employees: "الموظفون",
  accountingEntries: "القيود المحاسبية",
  salesPromotions: "العروض والخصومات",
  bundles: "البكجات",
  fixedAssets: "الأصول الثابتة",
  recipes: "وصفات الإنتاج",
  payrollRuns: "مسيّرات الرواتب",
  commissionRuns: "تشغيلات العمولات",
  exchangeTransactions: "حركات الصيرفة",
  deliveryConsignments: "إرساليات التوصيل",
  deliveryRemittances: "حوالات التوصيل",
  stocktakeSessions: "جلسات الجرد",
  cashMissedDailyCountExceptions: "استثناءات الجرد النقدي اليومي المفقود",
  cashMissedDailyCountExceptionEvents: "أحداث استثناءات الجرد النقدي اليومي المفقود",
  storefrontAccountDeletionRequests: "طلبات حذف حساب المتجر",
  storefrontCustomizationAssets: "ملفات تخصيص طلبات المتجر",
};

/**
 * سجلّ القيود الفريدة (UNIQUE) في المخطط → تشخيص عربي كامل.
 * مدخلان: `{ field, entity, hint? }` لرسالة «قيمة مكرّرة في حقل …»، أو `{ msg }` لرسالة
 * أعمال كاملة جاهزة (للقيود الداخلية/المركّبة حيث «اسم الحقل» لا يفيد المستخدم).
 * الأسماء مأخوذة حرفياً من drizzle/migrations (هي ما يظهر في رسالة MySQL).
 */
type UniqueInfo = { field: string; entity: string; hint?: string } | { msg: string };
/** مُصدَّر للاختبار الحارس (errorMap.ar.test.ts) الذي يضمن تغطية كل قيود UNIQUE في الهجرات. */
export const UNIQUE_AR: Record<string, UniqueInfo> = {
  uq_promo_tier_min_qty: { msg: "عتبة الكمية لهذه الشريحة مسجّلة مسبقاً في هذا العرض — عدّل الشريحة القائمة بدلاً من تكرارها." },
  uq_sbs_adoption_key: { msg: "طلب ربط تسديد المورد مسجل مسبقاً؛ حدّث نتيجة الطلب الحالي." },
  uq_sbs_entry: { msg: "هذا القيد مرتبط بتسوية مورد مسبقاً؛ لا يمكن تخصيصه مرتين." },
  uq_sbs_exchange: { msg: "حركة الصيرفة مرتبطة بتسوية مورد مسبقاً." },
  uq_sbs_receipt: { msg: "سند الصرف مرتبط بتسوية مورد مسبقاً؛ افتح السند الحالي." },
  uq_customer_receipt_settlement: { msg: "سند القبض موزع مسبقاً؛ افتح السند الحالي دون تسجيل قبض جديد." },
  uq_customer_receipt_invoice: { msg: "حصة سند القبض لهذه الفاتورة مسجلة مسبقاً." },
  uq_customer_receipt_reversal: { msg: "السند العكسي مستخدم بالفعل لإلغاء قبض آخر." },
  uq_customer_credit_use: { msg: "رد الرصيد مربوط بمصدر القبض مسبقاً؛ لا تصرف المبلغ مرة أخرى." },
  uq_sbsa_invoice: { msg: "تخصيص هذا المصدر لفاتورة المورد مسجل مسبقاً." },
  uq_sbsa_opening: { msg: "تخصيص هذا المصدر لرصيد المورد الافتتاحي مسجل مسبقاً." },
  uq_custom_template_product: { msg: "قالب التخصيص لهذا المنتج موجود مسبقاً." },
  uq_custom_field_template_key: { msg: "مفتاح حقل التخصيص مستخدم مسبقاً داخل هذا القالب." },
  uq_prod_related_pair: { msg: "هذا المنتج مرتبط مسبقاً بهذا المنتج المكمل — عدّل العلاقة الموجودة بدل تكرارها." },
  uq_loyalty_program_customer: { msg: "حساب الولاء لهذا العميل في هذا البرنامج موجود مسبقاً." },
  uq_loyalty_ledger_idempotency: { msg: "حركة نقاط الولاء هذه مسجّلة مسبقاً." },
  uq_storefront_push_token_hash: { msg: "هذا الجهاز مسجّل مسبقاً لإشعارات المتجر." },
  uq_storefront_push_delivery: { msg: "تم إنشاء تسليم هذه الحملة لهذا الجهاز مسبقاً." },
  uq_coupon_reservation_order: {
    msg: "هذا الطلب مرتبط بحجز قسيمة مسبقاً — حدّث الطلب ولا تعِد إنشاء الحجز.",
  },
  uq_online_order_guest_tracking_hash: {
    msg: "تعارض نادر عند إنشاء رمز تتبّع الضيف — أعد المحاولة لتوليد رمز جديد.",
  },
  uq_online_order_guest_tracking_public_id: {
    msg: "تعارض نادر عند إنشاء معرّف تتبّع الضيف — أعد المحاولة لتوليد معرّف جديد.",
  },
  uq_store_quote_request_number: {
    msg: "تعارض نادر عند إنشاء رقم طلب عرض السعر — أعد الإرسال وستظهر لك النتيجة المحفوظة.",
  },
  uq_store_quote_request_client_request: {
    msg: "هذا الإرسال مرتبط بطلب عرض سعر قائم — حدّث الصفحة لعرض رقم الطلب بدلاً من إنشاء طلب مكرر.",
  },
  uq_store_quote_request_official_quotation: {
    msg: "صدر لطلب عرض السعر هذا عرض رسمي بالفعل — افتح العرض المرتبط بدلاً من إنشاء عرض مكرر.",
  },
  uq_store_quote_request_guest_tracking_hash: {
    msg: "تعارض نادر عند إنشاء رمز تتبع طلب عرض السعر — أعد المحاولة لتوليد رمز جديد.",
  },
  uq_store_quote_request_guest_tracking_public_id: {
    msg: "تعارض نادر عند إنشاء معرّف تتبع طلب عرض السعر — أعد المحاولة لتوليد معرّف جديد.",
  },
  uq_storefront_review_order_product: {
    msg: "أرسلتَ مراجعةً لهذا المنتج من هذا الطلب مسبقاً — عدّل المراجعة الموجودة بدلاً من إرسال أخرى.",
  },
  uq_storefront_wishlist_share_token: {
    msg: "تعارض نادر عند إنشاء رابط مشاركة قائمة الرغبات — أعد المحاولة لتوليد رابط جديد.",
  },
  uq_storefront_cart_share_token: {
    msg: "تعارض نادر عند إنشاء رابط مشاركة السلة — أعد المحاولة لتوليد رابط جديد.",
  },
  // ── موجات الأسعار (0226) ──
  // يُصاب حين يضغط مديران «تراجع» على الموجة نفسها في اللحظة ذاتها: الخدمة تفحص أوّلاً
  // وتردّ برسالةٍ واضحة، لكنّ السباق قد يبلغ القيدَ نفسه ⇒ هذه رسالتُه بدل خطأ MySQL خامّ.
  uq_wave_reverts: { msg: "سبق التراجع عن هذه الموجة — حدّث الصفحة لترى موجة التراجع المسجَّلة." },
  uq_image_studio_usage_daily_service: { msg: "سجلّ حصة خدمة الاستوديو لهذا اليوم موجود مسبقاً." },
  // 0268 (٢٥/٨): استُبدل `uq_pijob_product_active` بـ`uq_pijob_product_variant_active`
  // ليعزل كل (منتج، متغيّر). الرسالة أدناه غطّت العزل الجديد.
  uq_pijob_product_variant_active: {
    msg: "توجد مهمّةُ استوديو نشطةٌ لهذا البديل بالفعل — افتح المهمّة الحالية بدل إنشاء مهمّةٍ مكرّرة.",
  },
  uq_pssq_user_day: { msg: "سجلّ سقف إرسال الاستوديو لهذا الموظف اليوم موجود مسبقاً." },
  uq_pscp_campaign_product: { msg: "هذا المنتج مُدرَجٌ في نطاق الحملة بالفعل." },
  uq_psca_campaign_user: { msg: "هذا الموظف من مصوّري الحملة بالفعل." },
  uq_pscc_campaign_category: { msg: "هذه الفئة مُدرَجةٌ في نطاق الحملة بالفعل." },
  // ── الرواتب/الإقفال/الاستحقاقات (0185–0194) ──
  uq_payroll_obligation_source: { msg: "التزام الرواتب لهذا المصدر مسجّل مسبقاً." },
  uq_payroll_obligation_revision: { msg: "مراجعة التزام الرواتب مسجّلة مسبقاً." },
  uq_payroll_remittance_source: { msg: "طلب التحويل القانوني لهذا المصدر مسجّل مسبقاً." },
  uq_payroll_remittance_receipt: { msg: "هذا الإيصال مرتبط بتحويل قانوني آخر." },
  uq_payroll_accounting_event_source: { msg: "حدث الرواتب المحاسبي لهذا المصدر مسجّل مسبقاً." },
  uq_payroll_accounting_event_entry: { msg: "هذا القيد مرتبط بحدث رواتب آخر." },
  uq_payroll_allocation_source: { msg: "تخصيص الرواتب لهذا المصدر مسجّل مسبقاً." },
  uq_payroll_allocation_event: { msg: "حدث تخصيص الرواتب مسجّل مسبقاً." },
  uq_paypenalty_penalty_run: { msg: "هذا القرار مرتبط بمسيّر الرواتب نفسه مسبقاً؛ راجع التخصيص قبل إعادة المحاولة." },
  uq_paypenalty_penalty_term: { msg: "هذا القرار مرتبط بتسوية نهاية الخدمة نفسها مسبقاً؛ راجع التخصيص قبل إعادة المحاولة." },
  uq_paypenalty_reversal: { msg: "تخصيص العقوبة في التسوية النهائية معكوس مسبقاً." },
  uq_advsettle_source: { msg: "تسوية السلفة لهذا المصدر مسجّلة مسبقاً." },
  uq_branch_target_period: { msg: "يوجد هدف مبيعات مسجّل لهذا الفرع في الفترة نفسها مسبقاً — عدّل الهدف القائم بدلاً من إنشاء هدف مكرّر." },
  uq_payroll_event_reversal_once: { msg: "حدث الرواتب معكوس مسبقاً." },
  uq_payroll_allocation_reversal_once: { msg: "تخصيص الرواتب معكوس مسبقاً." },
  uq_period_close_revision: { msg: "مراجعة إقفال هذه الفترة مسجّلة مسبقاً." },
  uq_year_scope_revision: { msg: "مراجعة إقفال هذه السنة مسجّلة مسبقاً." },
  uq_month_close_certificate_number: { msg: "رقم شهادة الإقفال الشهري مستخدم مسبقاً." },
  uq_month_close_certificate_request: { msg: "طلب الإقفال مرتبط بشهادة أخرى." },
  uq_month_close_certificate_period: { msg: "شهادة مراجعة هذه الفترة مسجّلة مسبقاً." },
  uq_month_close_certificate_hash: { msg: "بصمة شهادة الإقفال مسجّلة مسبقاً." },
  uq_month_close_certificate_revision: { msg: "مراجعة شهادة الإقفال مسجّلة مسبقاً." },
  uq_month_close_event_key: { msg: "حدث الإقفال بهذا المفتاح مسجّل مسبقاً." },
  uq_month_close_event_hash: { msg: "بصمة حدث الإقفال مسجّلة مسبقاً." },
  uq_termadv_source: { msg: "استرداد السلفة في التسوية النهائية مسجّل مسبقاً." },
  uq_termadv_reversal: { msg: "استرداد سلفة التسوية النهائية معكوس مسبقاً." },
  uq_advsettle_reversal_once: { msg: "تسوية السلفة معكوسة مسبقاً." },
  uq_advrep_req_source: { msg: "طلب سداد السلفة لهذا المصدر مسجّل مسبقاً." },
  uq_advrep_req_external_ref: { msg: "مرجع سداد السلفة مستخدم مسبقاً." },
  uq_advrep_req_receipt: { msg: "إيصال سداد السلفة مرتبط بطلب آخر." },
  uq_advrep_req_entry: { msg: "قيد سداد السلفة مرتبط بطلب آخر." },
  uq_advrep_alloc_source: { msg: "تخصيص سداد السلفة لهذا المصدر مسجّل مسبقاً." },
  uq_advrep_alloc_reversal: { msg: "تخصيص سداد السلفة معكوس مسبقاً." },
  uq_advhist_source: { msg: "إثبات التسوية التاريخية للسلفة لهذا المصدر مسجّل مسبقاً." },
  uq_advhist_reverse: { msg: "إثبات التسوية التاريخية للسلفة معكوس مسبقاً." },
  uq_advperiod_source: {
    msg: "تصنيف شهر السلفة بهذه البصمة مسجّل مسبقاً — حدّث السجل ولا تُنشئ تصنيفاً مكرراً.",
  },
  uq_advperiod_reverse: {
    msg: "تصنيف شهر السلفة هذا معكوس مسبقاً — راجع سجل العكس القائم ولا تعكسه مرة ثانية.",
  },
  uq_asset_client_req: { msg: "طلب إنشاء الأصل مسجّل مسبقاً." },
  uq_maint_client_req: { msg: "طلب صيانة الأصل مسجّل مسبقاً." },
  uq_accrual_obligation_source: { msg: "التزام الاستحقاق لهذا المصدر مسجّل مسبقاً." },
  uq_accrual_obligation_request: { msg: "طلب إنشاء التزام الاستحقاق مسجّل مسبقاً." },
  uq_accrual_event_dedupe: { msg: "حدث الاستحقاق مسجّل مسبقاً." },
  uq_accrual_event_entry: { msg: "قيد الاستحقاق مرتبط بحدث آخر." },
  uq_accrual_correction_request: { msg: "طلب تصحيح الاستحقاق مسجّل مسبقاً." },
  uq_yerr_client_request: { msg: "طلب إعادة فتح السنة مسجّل مسبقاً." },
  uq_yerr_pending_snapshot: { msg: "يوجد طلب إعادة فتح معلّق لهذه اللقطة." },
  uq_yerr_reversal_entry: { msg: "قيد عكس إقفال السنة مستخدم مسبقاً." },
  uq_yerr_reopen_event: { msg: "حدث إعادة فتح السنة مسجّل مسبقاً." },
  // محاولات الدفع الخارجية (0183): المرجع أحادي الاستعمال عالمياً، والربط أحادي.
  uq_extpay_reference: { msg: "مرجع الدفع الخارجي مستخدَم في محاولة أخرى — لا يمكن تسجيل القبض مرتين." },
  uq_extpay_request: { msg: "طلب محاولة الدفع هذا سُجّل مسبقاً — أعد تحميل حالته ولا تنشئ محاولة ثانية." },
  uq_extpay_receipt: { msg: "هذا الإيصال مرتبط بمحاولة دفع خارجية أخرى بالفعل." },
  // التوصيل الموحد والمعالجة: التكرار لا يسمح بقبض أو صرف أو تخصيص قطعة ثانية.
  uq_fr_key: { msg: "طلب التوصيل بهذا المعرّف مسجّل مسبقاً — حدّث قائمة الطلبات وافتح الطلب الموجود، ولا تنشئ طلباً ثانياً لإعادة المحاولة." },
  uq_fr_number: { field: "رقم طلب التوصيل", entity: "طلبات التوصيل", hint: "الرقم مستخدم لطلب آخر — حدّث القائمة للتحقق من الطلب، ثم أعد المحاولة بالمُعرّف نفسه إذا لم يُحفظ طلبك." },
  uq_fri_active_invoice: { msg: "الفاتورة مرتبطة بطلب توصيل نشط آخر — افتح طلبها الحالي وأكمل إرساله أو ألغِ ارتباطه بالطريقة المعتمدة قبل إضافتها لطلب آخر." },
  uq_fri_active_order: { msg: "أمر الشغل مرتبط بطلب توصيل نشط آخر — افتح طلبه الحالي وأكمل تجهيزه أو ألغِ ارتباطه بالطريقة المعتمدة قبل إضافته لطلب آخر." },
  uq_fri_request_invoice: { msg: "الفاتورة مضافة مسبقاً إلى طلب التوصيل نفسه — راجع قائمة مستنداته ولا تضف الفاتورة مرتين." },
  uq_fri_request_order: { msg: "أمر الشغل مضاف مسبقاً إلى طلب التوصيل نفسه — راجع قائمة مستنداته ولا تضف الأمر مرتين." },
  uq_fc_key: { msg: "مستند الأجر بهذا المعرّف مسجّل مسبقاً — حدّث الأجور وافتح المستند الموجود، ولا تنشئ مطالبة مالية ثانية لإعادة المحاولة." },
  uq_fcp_key: { msg: "عملية تخصيص الأجر بهذا المعرّف مسجّلة مسبقاً — راجع الإيصال وتخصيصاته قبل المحاولة، ولا تعِد القبض أو الرد أو السداد بمعرّف جديد." },
  uq_fcp_allocation: { msg: "حصة هذا الإيصال مسجّلة مسبقاً على مستند الأجر لنوع العملية نفسه — افتح تخصيصات الإيصال ولا تسجّل الحصة مرة ثانية." },
  uq_ac_key: { msg: "حالة المعالجة بهذا المعرّف مسجّلة مسبقاً — حدّث قائمة المعالجات وافتح الحالة الموجودة، ولا تنشئ حالة ثانية لإعادة المحاولة." },
  uq_ac_number: { field: "رقم حالة المعالجة", entity: "معالجات ما بعد البيع", hint: "الرقم مستخدم لحالة أخرى — حدّث القائمة للتحقق من الحالة، ثم أعد المحاولة بالمُعرّف نفسه إذا لم تُحفظ حالتك." },
  uq_ae_key: { msg: "دفعة المعالجة بهذا المعرّف مسجّلة مسبقاً — افتح دفعات الحالة وراجع التنفيذ الموجود، ولا تكرر صرف القطع أو الخامات بمعرّف جديد." },
  uq_ae_consignment: { msg: "الإرسالية مرتبطة بدفعة معالجة أخرى بالفعل — افتح الإرسالية ودفعتها الأصلية، ولا تربط بها دفعة تنفيذ ثانية." },
  uq_ael_movement: { msg: "حركة صرف المخزون مرتبطة بسطر معالجة مسبقاً — راجع دفعة التنفيذ وحركتها ولا تخصم القطعة أو الخامة مرة ثانية." },
  uq_ael_output: { msg: "بند الأصل مدرج مسبقاً ضمن ناتج دفعة المعالجة نفسها — راجع كمية البند والدفعة ولا تكرر احتساب الكمية المستحقة." },
  uq_ael_reused_from: { msg: "القطعة العائدة من دفعة المعالجة خُصصت مسبقاً لتنفيذ آخر — راجع سجل عودتها وعهدتها، ولا تُعد تخصيص القطعة نفسها مرتين." },
  uq_acs_case: { msg: "توجد تسوية نشطة لهذه القضية — افتح تسويتها الحالية أو اسحب الطلب غير المرحل قبل طلب آخر." },
  uq_acs_key: { msg: "طلب التسوية محفوظ بهذا المعرف — استعد الطلب نفسه ولا تنشئ تسوية ثانية." },
  uq_acsl_line: { msg: "سطر التنفيذ مسوى مسبقاً — راجع التسوية والكميات المعادة قبل أي حركة أخرى." },
  uq_acsl_movement: { msg: "حركة الاستلام مرتبطة بتسوية قائمة — لا تعد المخزون مرتين." },
  uq_component_rights_adjustment_request: { msg: "تسوية حق العميل محفوظة بهذا المعرف — استعد نتيجتها دون تكرار المرتجع أو الاسترداد." },
  uq_component_rights_adjustment_settlement_right: { msg: "حق هذا المكون منفذ ضمن التسوية — راجع مستنده الأصلي ولا تسجله ثانية." },
  uq_component_rights_refund_provider: { msg: "مرجع المزود مستخدم لاسترداد آخر — تحقق من إثبات التنفيذ الفعلي لكل استرداد." },
  uq_component_rights_refund_receipt: { msg: "إيصال الاسترداد مخصص مسبقاً لحق آخر — راجع تخصيصاته ولا تكرر الرد." },
  uq_instplan_active_invoice: { msg: "توجد خطة أقساط نشطة لهذه الفاتورة — أغلقها أو أكملها قبل إنشاء خطة أخرى." },
  uq_dsi_extpay_attempt: { msg: "محاولة دفع البطاقة مرتبطة بنيّة بيع رقمي أخرى بالفعل." },
  // ── استعادة كلمات المرور والسير الذاتية للمتقدمين (0174–0175) ──
  passwordResetTokens_lookupId_unique: {
    msg: "رمز استعادة كلمة المرور مسجّل مسبقاً — اطلب إصدار رمز جديد.",
  },
  passwordResetTokens_tokenHash_unique: {
    msg: "رمز استعادة كلمة المرور مكرّر داخلياً — اطلب إصدار رمز جديد.",
  },
  uq_jobApplicantCv_applicant: {
    msg: "يوجد ملف سيرة ذاتية محفوظ لهذا المتقدّم — استبدل الملف الحالي بدلاً من إضافة ملف ثانٍ.",
  },
  uq_jobApplicantCv_publicKey: {
    msg: "حدث تعارض نادر في معرّف ملف السيرة الذاتية — أعد رفع الملف.",
  },
  // ── عمليات العدّ غير المتصلة في الجرد (0162) ──
  uq_stkcountop_request: {
    msg: "طلب العدّ هذا مسجّل مسبقًا في جلسة الجرد — حدّث الشاشة لعرض النتيجة المحفوظة بدل إعادة إرساله.",
  },
  // ── الباركود المجهول في الجرد (0250) ──
  uq_stkunknown_request: {
    msg: "هذا المسح مسجّل مسبقًا في طابور الباركود المجهول لهذه الجلسة — لا حاجة لإعادة إرساله.",
  },
  // ── معالجة عمليات بيع البطاقات والاشتراكات (0161) ──
  uq_dsrr_intent: {
    msg: "توجد معالجة مسجلة لهذه العملية بالفعل — افتح المعالجة الحالية بدلاً من إنشاء معالجة مكررة.",
  },
  uq_dsrri_item: {
    msg: "نتيجة هذا البند مسجلة ضمن المعالجة بالفعل — عدّل السطر الموجود بدلاً من إضافته مرة ثانية.",
  },
  // ── إشعارات السوبر تطبيق الأصلية (0159–0160) ──
  nativePushDevices_tokenHash_unique: {
    msg: "رمز إشعارات هذا الجهاز مسجّل مسبقاً — أعد تفعيل الإشعارات من الجهاز نفسه.",
  },
  nativePushOutbox_eventKey_unique: {
    msg: "حدث الإشعار سبق إدراجه للتسليم — لم يُنشأ إرسال مكرّر.",
  },
  superAppExpoPushDevices_tokenHash_unique: {
    msg: "رمز إشعارات هذا الجهاز مسجّل مسبقاً — أعد تفعيل الإشعارات من الجهاز نفسه.",
  },
  superAppExpoPushOutbox_eventKey_unique: {
    msg: "حدث إشعار سوبر العربية سبق إدراجه للتسليم — ستُستكمل المحاولة القائمة دون تكرار.",
  },
  webPushOutbox_eventKey_unique: {
    msg: "حدث إشعار الويب سبق إدراجه للتسليم — ستستمر المحاولة القائمة دون تكرار.",
  },
  storefrontPushCampaigns_eventKey_unique: {
    msg: "تحديث العميل هذا مسجّل مسبقاً — لم يُنشأ إشعار متجر مكرّر.",
  },
  appNotificationOutbox_eventKey_unique: {
    msg: "نية إشعار التطبيق لهذا الحدث مسجّلة مسبقاً — ستُستكمل المحاولة القائمة دون تكرار.",
  },
  appNotifications_eventKey_unique: {
    msg: "هذا الإشعار سبق تسجيله — لم يُنشأ إشعار مكرّر.",
  },
  // ── سجلّ أحداث أمر الشغل (Slice 6 — 0278) ──
  workOrderEvents_eventKey_unique: {
    msg: "حدث دورة الحياة سبق تسجيله لهذا الأمر — إعادةُ محاولةٍ نظيفةٌ لا تُنشئ سطراً مكرّراً في الخطّ الزمنيّ.",
  },
  workOrderControlRequests_requestKey_unique: {
    msg: "طلب التحكم هذا مسجّل مسبقاً — أعد فتح الطلب القائم بدل إنشاء قرارٍ مكرّر.",
  },
  workOrderDesignApprovals_requestKey_unique: {
    msg: "طلب اعتماد نسخة التصميم مسجّل مسبقاً — افتح الطلب القائم بدل إنشاء نسخة قرار مكررة.",
  },
  workOrderDesignApprovals_decisionKey_unique: {
    msg: "قرار اعتماد التصميم سبق تسجيله — أعد تحميل نتيجته بدل إنشاء قرار ثانٍ.",
  },
  uq_wo_design_revision: {
    msg: "رقم نسخة التصميم مستخدم لهذا الأمر — أعد تحميل النسخة الحالية قبل الحفظ.",
  },
  uq_wo_design_approval_revision: {
    msg: "لهذه النسخة طلب اعتماد قائم أو محسوم — لا يُنشأ طلب ثانٍ للنسخة نفسها.",
  },
  uq_po_current_revision: { msg: "نسخة أمر الشراء الحالية مرتبطة بأمر آخر — أعد تحميل الأمر." },
  uq_po_approved_revision: { msg: "نسخة أمر الشراء المعتمدة مرتبطة بأمر آخر — أعد تحميل الأمر." },
  uq_po_revision_no: { msg: "رقم مراجعة أمر الشراء مستخدم مسبقاً — أعد تحميل سجل المراجعات." },
  uq_po_revision_hash: { msg: "محتوى مراجعة أمر الشراء محفوظ مسبقاً — لا حاجة لإنشاء نسخة مطابقة." },
  uq_po_revision_line: { msg: "رقم بند مراجعة أمر الشراء مكرر داخل النسخة." },
  uq_po_control_request_key: { msg: "طلب التحكم بأمر الشراء مسجل مسبقاً — افتح الطلب القائم." },
  uq_po_control_pending: { msg: "يوجد طلب تحكم معلّق من النوع نفسه لهذا الأمر." },
  uq_po_event_key: { msg: "حدث أمر الشراء مسجل مسبقاً — أعد تحميل سجل الأحداث." },
  uq_po_event_hash: { msg: "بصمة حدث أمر الشراء مسجلة مسبقاً." },
  uq_purchase_req_number: { msg: "رقم طلب الشراء مستخدم مسبقاً." },
  uq_purchase_req_line: { msg: "رقم بند طلب الشراء مكرر داخل الطلب." },
  uq_purchase_req_control_request_key: { msg: "طلب اعتماد طلب الشراء مسجل مسبقاً — افتح الطلب القائم." },
  uq_purchase_req_control_pending: { msg: "يوجد قرار معلّق من النوع نفسه لطلب الشراء." },
  uq_po_req_allocation_pair: { msg: "هذا البند موزع مسبقاً على بند طلب الشراء نفسه." },
  // ── الاستلام المخزني / GRNI / فواتير المورد والمطابقة الثلاثية (0301–0302) ──
  uq_goods_receipt_number: { msg: "رقم إذن الاستلام مستخدم مسبقاً — أعد المحاولة لتوليد رقم جديد." },
  uq_goods_receipt_request: { msg: "طلب الاستلام مسجل مسبقاً — افتح إذن الاستلام القائم." },
  uq_goods_receipt_request_hash: { msg: "بصمة طلب الاستلام مسجلة مسبقاً لهذا المفتاح." },
  uq_goods_receipt_inventory_movement: { msg: "حركة المخزون مرتبطة ببند استلام آخر — راجع الإذن المسجل." },
  uq_goods_receipt_line: { msg: "رقم بند الاستلام مكرر داخل الإذن نفسه." },
  uq_goods_receipt_order_item: { msg: "بند أمر الشراء مضاف مسبقاً إلى إذن الاستلام نفسه." },
  uq_grn_reversal_request_key: { msg: "طلب عكس الاستلام مسجل مسبقاً — افتح الطلب القائم." },
  uq_grn_reversal_pending: { msg: "يوجد طلب عكس معلّق لإذن الاستلام نفسه." },
  uq_grn_reversal_decision_key: { msg: "قرار عكس الاستلام مسجل مسبقاً — أعد تحميل نتيجته." },
  uq_grn_reversal_request_item: { msg: "بند الاستلام مكرر داخل طلب العكس." },
  uq_grn_reversal_number: { msg: "رقم مستند عكس الاستلام مستخدم مسبقاً — أعد المحاولة." },
  uq_grn_reversal_request: { msg: "طلب عكس الاستلام نُفذ مسبقاً بمستند عكس." },
  uq_grn_reversal_hash: { msg: "بصمة مستند عكس الاستلام مسجلة مسبقاً." },
  uq_grn_reversal_inventory_movement: { msg: "حركة المخزون مرتبطة ببند عكس استلام آخر." },
  uq_grn_reversal_item: { msg: "بند الاستلام معكوس مسبقاً داخل مستند العكس نفسه." },
  uq_grn_accounting_link_key: { msg: "رابط قيد الاستلام المحاسبي مسجل مسبقاً." },
  uq_grn_accounting_entry: { msg: "القيد المحاسبي مرتبط بإذن استلام أو عكس آخر." },
  uq_supplier_invoice_number: { msg: "رقم فاتورة المورد الداخلي مستخدم مسبقاً — أعد المحاولة." },
  uq_supplier_invoice_request: { msg: "طلب تسجيل فاتورة المورد مسجل مسبقاً — افتح الفاتورة القائمة." },
  uq_supplier_invoice_posting_entry: { msg: "قيد ترحيل فاتورة المورد مرتبط بفاتورة أخرى." },
  uq_supplier_invoice_reversal_entry: { msg: "قيد عكس فاتورة المورد مرتبط بفاتورة أخرى." },
  uq_supplier_invoice_external: { msg: "رقم فاتورة المورد مسجل مسبقاً لهذا المورد — افتح الفاتورة القائمة." },
  uq_supplier_invoice_request_hash: { msg: "بصمة فاتورة المورد مسجلة مسبقاً لهذا الطلب." },
  uq_supplier_invoice_line: { msg: "رقم بند فاتورة المورد مكرر داخل الفاتورة." },
  uq_supplier_invoice_match_key: { msg: "تشغيل المطابقة الثلاثية مسجل مسبقاً — افتح النتيجة القائمة." },
  uq_supplier_invoice_match_run: { msg: "رقم تشغيل المطابقة مستخدم مسبقاً لهذه الفاتورة — أعد تحميل سجل المطابقات." },
  uq_supplier_invoice_match_evidence: { msg: "لقطة المطابقة نفسها فُحصت مسبقاً لهذه الفاتورة." },
  uq_supplier_invoice_match_allocation: { msg: "هذا الربط الثلاثي بين الفاتورة والاستلام مكرر داخل التشغيل." },
  uq_supplier_invoice_approval_request: { msg: "طلب اعتماد فاتورة المورد مسجل مسبقاً — افتح الطلب القائم." },
  uq_supplier_invoice_approval_pending: { msg: "يوجد طلب اعتماد معلّق من النوع نفسه لهذه الفاتورة." },
  uq_supplier_invoice_approval_decision: { msg: "قرار اعتماد فاتورة المورد مسجل مسبقاً — أعد تحميل نتيجته." },
  // ── مرتجع الشراء الموثق وعكسه (0303) ──
  uq_purchase_return_request_key: { msg: "طلب مرتجع الشراء مسجل مسبقاً — افتح الطلب القائم." },
  uq_purchase_return_pending: { msg: "يوجد طلب مرتجع معلّق للمصدر نفسه." },
  uq_purchase_return_decision: { msg: "قرار طلب مرتجع الشراء مسجل مسبقاً — أعد تحميل نتيجته." },
  uq_purchase_return_request_evidence: { msg: "دليل المرتجع نفسه مرتبط بهذه الفاتورة مسبقاً." },
  uq_purchase_return_exception_evidence: { msg: "دليل استثناء مرتجع المورد مسجل مسبقاً — افتح طلب الاستثناء القائم وراجع نتيجته." },
  uq_ira_effect_line: { msg: "أثر السند مخصص لهذا القسط مسبقاً — حدّث كشف الأقساط وراجع التخصيص القائم." },
  uq_ira_previous: { msg: "تخصيص القسط له متابعة مسجلة مسبقاً — حدّث الكشف واستعمل آخر تخصيص في السلسلة." },
  uq_ira_reverse: { msg: "تخصيص القسط معكوس مسبقاً — حدّث الكشف وراجع سند العكس القائم." },
  uq_purchase_return_request_line: { msg: "رقم بند طلب المرتجع مكرر داخل الطلب." },
  uq_purchase_return_request_allocation: { msg: "تخصيص المطابقة هذا مضاف مسبقاً إلى طلب المرتجع." },
  uq_purchase_return_request_source: { msg: "مصدر بند المرتجع نفسه مكرر داخل الطلب." },
  uq_purchase_return_request: { msg: "طلب المرتجع نُفذ مسبقاً بمستند مرتجع." },
  uq_purchase_return_cash_receipt: { msg: "إيصال استرداد المورد مرتبط بمرتجع شراء آخر." },
  uq_purchase_return_inventory_movement: { msg: "حركة المخزون مرتبطة ببند مرتجع شراء آخر." },
  uq_purchase_return_reversal_request_key: { msg: "طلب عكس مرتجع الشراء مسجل مسبقاً." },
  uq_purchase_return_reversal_pending: { msg: "يوجد طلب عكس معلّق لهذا المرتجع." },
  uq_purchase_return_reversal_decision: { msg: "قرار عكس مرتجع الشراء مسجل مسبقاً." },
  uq_purchase_return_reversal_req_item: { msg: "بند المرتجع مكرر داخل طلب العكس." },
  uq_purchase_return_reversal_number: { msg: "رقم مستند عكس المرتجع مستخدم مسبقاً." },
  uq_purchase_return_reversal_request: { msg: "طلب عكس المرتجع نُفذ مسبقاً." },
  uq_purchase_return_reversal_entry: { msg: "قيد عكس المرتجع مرتبط بمستند آخر." },
  uq_purchase_return_reversal_receipt: { msg: "إيصال رد مبلغ العكس مرتبط بمستند آخر." },
  uq_purchase_return_reversal_hash: { msg: "بصمة مستند عكس المرتجع مسجلة مسبقاً." },
  uq_purchase_return_reversal_movement: { msg: "حركة المخزون مرتبطة ببند عكس مرتجع آخر." },
  uq_purchase_return_reversal_item: { msg: "بند المرتجع مكرر داخل مستند العكس." },
  // ── سداد فواتير المورد وتخصيصاته واسترداده (0304) ──
  uq_supplier_payment_request_key: { msg: "طلب سداد المورد مسجل مسبقاً — افتح الطلب القائم." },
  uq_legacy_supplier_settlement_entry: { msg: "قيد التسوية الإرثي مرتبط مسبقاً بفاتورة مورد محددة." },
  uq_legacy_supplier_settlement_evidence: { msg: "دليل التسوية الإرثي نفسه مسجل مسبقاً." },
  uq_supplier_invoice_draft_revision_no: { msg: "رقم مراجعة مسودة فاتورة المورد مستخدم مسبقاً." },
  uq_supplier_invoice_draft_revision_version: { msg: "هذه النسخة من مسودة فاتورة المورد محفوظة مسبقاً." },
  uq_supplier_invoice_draft_request_key: { msg: "طلب تعديل مسودة فاتورة المورد مسجل مسبقاً." },
  uq_supplier_payment_pending: { msg: "يوجد طلب سداد معلّق للمجموعة نفسها من فواتير المورد." },
  uq_supplier_payment_decision: { msg: "قرار سداد المورد مسجل مسبقاً — أعد تحميل نتيجته." },
  uq_supplier_payment_request_evidence: { msg: "دليل السداد نفسه مسجل مسبقاً لهذا المورد." },
  uq_supplier_payment_req_invoice: { msg: "فاتورة المورد مخصصة مسبقاً داخل طلب السداد نفسه." },
  uq_supplier_payment_active_invoice: { msg: "توجد مطالبة سداد حية لهذه الفاتورة — احسم الطلب القائم قبل إنشاء طلب آخر." },
  uq_supplier_payment_number: { msg: "رقم دفعة المورد مستخدم مسبقاً." },
  uq_supplier_payment_request: { msg: "طلب السداد نُفذ مسبقاً بدفعة مورد." },
  uq_supplier_payment_receipt: { msg: "سند صرف المورد مرتبط بدفعة أخرى." },
  uq_supplier_payment_entry: { msg: "قيد سداد المورد مرتبط بدفعة أخرى." },
  uq_supplier_payment_hash: { msg: "بصمة دفعة المورد مسجلة مسبقاً." },
  uq_supplier_payment_request_allocation: { msg: "تخصيص الطلب نُفذ مسبقاً ضمن دفعة مورد." },
  uq_supplier_payment_allocation_invoice: { msg: "فاتورة المورد مخصصة مسبقاً داخل الدفعة نفسها." },
  uq_supplier_payment_refund_request_key: { msg: "طلب استرداد دفعة المورد مسجل مسبقاً." },
  uq_supplier_payment_refund_pending: { msg: "يوجد طلب استرداد معلّق لهذه الدفعة." },
  uq_supplier_payment_refund_decision: { msg: "قرار استرداد دفعة المورد مسجل مسبقاً." },
  uq_supplier_payment_refund_req_alloc: { msg: "تخصيص الدفعة مكرر داخل طلب الاسترداد." },
  uq_supplier_payment_refund_number: { msg: "رقم استرداد دفعة المورد مستخدم مسبقاً." },
  uq_supplier_payment_refund_request: { msg: "طلب الاسترداد نُفذ مسبقاً." },
  uq_supplier_payment_refund_receipt: { msg: "إيصال استرداد دفعة المورد مرتبط بمستند آخر." },
  uq_supplier_payment_refund_entry: { msg: "قيد استرداد دفعة المورد مرتبط بمستند آخر." },
  uq_supplier_payment_refund_hash: { msg: "بصمة استرداد دفعة المورد مسجلة مسبقاً." },
  uq_supplier_payment_refund_allocation: { msg: "تخصيص الدفعة مكرر داخل مستند الاسترداد." },
  // ── مصروفات الشراء (0305) ──
  uq_purchase_charge_number: { msg: "رقم مصروف الشراء مستخدم مسبقاً." },
  uq_purchase_charge_request: { msg: "طلب إنشاء مصروف الشراء مسجل مسبقاً." },
  uq_purchase_charge_posting_entry: { msg: "قيد مصروف الشراء مرتبط بمستند آخر." },
  uq_purchase_charge_payment_receipt: { msg: "إيصال دفع المصروف مرتبط بمستند آخر." },
  uq_purchase_charge_reversal_entry: { msg: "قيد عكس المصروف مرتبط بمستند آخر." },
  uq_purchase_charge_reversal_receipt: { msg: "إيصال عكس المصروف مرتبط بمستند آخر." },
  uq_purchase_charge_evidence: { msg: "دليل مصروف الشراء نفسه مسجل مسبقاً لهذا الطرف." },
  uq_purchase_charge_allocation_line: { msg: "رقم تخصيص المصروف مكرر داخل المستند." },
  uq_purchase_charge_allocation_source: { msg: "مصدر تخصيص المصروف مكرر داخل المستند." },
  uq_purchase_charge_control_request: { msg: "طلب التحكم بمصروف الشراء مسجل مسبقاً." },
  uq_purchase_charge_control_pending: { msg: "يوجد طلب تحكم معلّق لهذا المصروف." },
  uq_purchase_charge_control_decision: { msg: "قرار التحكم بمصروف الشراء مسجل مسبقاً." },
  // ── قضايا نزاهة الشراء (0306) ──
  uq_purchase_integrity_case_number: { msg: "رقم قضية نزاهة الشراء مستخدم مسبقاً." },
  uq_purchase_integrity_case_key: { msg: "قضية نزاهة الشراء لهذه الواقعة مسجلة مسبقاً." },
  uq_purchase_integrity_open_guard: { msg: "توجد قضية نزاهة مفتوحة لهذه الواقعة." },
  uq_purchase_integrity_resolution_request: { msg: "طلب حل قضية النزاهة مسجل مسبقاً." },
  uq_purchase_integrity_resolution_pending: { msg: "يوجد طلب حل معلّق لهذه القضية." },
  uq_purchase_integrity_resolution_decision: { msg: "قرار حل قضية النزاهة مسجل مسبقاً." },
  uq_purchase_integrity_case_evidence: { msg: "دليل قضية النزاهة نفسه مسجل مسبقاً." },
  uq_purchase_integrity_event_key: { msg: "حدث قضية نزاهة الشراء مسجل مسبقاً." },
  uq_purchase_integrity_event_hash: { msg: "بصمة حدث قضية النزاهة مسجلة مسبقاً." },
  // ── حوكمة COD والعمولات ومسار المبيعات (0309–0313) ──
  uq_delivery_cod_writeoff_request_key: { msg: "طلب شطب عجز التوصيل مسجل مسبقاً — افتح الطلب القائم." },
  uq_delivery_cod_writeoff_pending: { msg: "يوجد طلب شطب عجز معلّق لهذه الجهة." },
  uq_delivery_cod_writeoff_decision: { msg: "قرار شطب عجز التوصيل مسجل مسبقاً — أعد تحميل النتيجة." },
  uq_commission_run_approval_request_key: { msg: "طلب اعتماد تشغيلة العمولات مسجل مسبقاً." },
  uq_commission_run_approval_pending: { msg: "يوجد طلب اعتماد معلّق لهذه التشغيلة والنطاق." },
  uq_commission_run_approval_decision: { msg: "قرار اعتماد تشغيلة العمولات مسجل مسبقاً." },
  uq_comm_attr_policy_scope: { msg: "توجد سياسة إسناد عمولات مسجّلة مسبقاً لهذا النطاق (الفرع أو السياسة العامة) — حدّث السياسة القائمة بدلاً من إنشاء نسخة مكرّرة." },
  uq_sales_lead_number: { msg: "رقم العميل المحتمل مستخدم مسبقاً." },
  uq_sales_lead_create_key: { msg: "طلب إنشاء العميل المحتمل مسجل مسبقاً — افتح السجل القائم." },
  uq_sales_lead_event_key: { msg: "حدث العميل المحتمل مسجل مسبقاً." },
  uq_sales_opp_number: { msg: "رقم فرصة المبيعات مستخدم مسبقاً." },
  uq_sales_opp_create_key: { msg: "طلب إنشاء فرصة المبيعات مسجل مسبقاً." },
  uq_sales_opp_lead: { msg: "هذا العميل المحتمل مرتبط بفرصة مبيعات بالفعل." },
  uq_sales_opp_quotation: { msg: "عرض السعر مرتبط بفرصة مبيعات أخرى." },
  uq_sales_opp_invoice: { msg: "الفاتورة مرتبطة بفرصة مبيعات أخرى." },
  uq_sales_opp_event_key: { msg: "حدث فرصة المبيعات مسجل مسبقاً." },
  salesControlRequests_requestKey_unique: { msg: "طلب التحكم بفاتورة البيع مسجل مسبقاً — افتح الطلب القائم." },
  salesControlRequests_active_invoice_unique: { msg: "يوجد طلب تحكم معلّق لهذه الفاتورة — احسمه قبل إنشاء طلب آخر." },
  salesExchangeCommands_controlRequest_unique: { msg: "طلب التحكم نُفذ مسبقاً بأمر استبدال." },
  salesExchangeCommands_commandKey_unique: { msg: "أمر استبدال فاتورة البيع مسجل مسبقاً." },
  salesExchangeCommands_replacement_unique: { msg: "الفاتورة البديلة مرتبطة بأمر استبدال آخر." },
  invoiceEvents_eventKey_unique: {
    msg: "حدث دورة حياة الفاتورة سبق تسجيله — إعادةُ محاولةٍ نظيفةٌ لا تُنشئ سطراً مكرّراً.",
  },
  // ── مناطق التوصيل + تسعيره (Slice 7 — 0279) ──
  deliveryZones_code_unique: {
    field: "رمز المنطقة",
    entity: "مناطق التوصيل",
    hint: "منطقة توصيل أخرى مسجّلة بنفس الرمز — اختر رمزاً مختلفاً أو حرِّر المنطقة القائمة.",
  },
  // ── مسوّدات محطة خدمة الزبائن (ش٢ — 0152) ──
  uq_draft_number: { field: "رقم المسوّدة", entity: "مسوّدات المحطة", hint: "تعارضٌ نادر في ترقيم المسوّدة — أعد المحاولة." },
  uq_draft_commit_request: { msg: "مفتاح تثبيت المسوّدة مستعمَل — أعد فتح المسوّدة وحاول ثانية." },
  uq_draft_committed_invoice: { msg: "هذه الفاتورة مربوطة بمسوّدةٍ أخرى مثبَّتة — لا يُعاد ربطها." },
  // ── عرابين المسوّدات (ش٤ — 0153) ──
  uq_orderpay_receipt: { msg: "هذا الإيصال مربوطٌ بعربونٍ آخر — لا يُعاد ربطه." },
  uq_orderpay_request: { msg: "طلب قبض/ردّ العربون هذا سبق تنفيذه — لم يُكرَّر، راجع سجلّ عرابين الطلب." },
  // ── شجرة الحسابات (الدفتر المزدوج) ──
  uq_account_code: { field: "رمز الحساب", entity: "شجرة الحسابات", hint: "رمز الحساب مستعمل لحسابٍ آخر — اختر رمزاً فريداً." },
  uq_account_system_role: { field: "الدور النظاميّ للحساب", entity: "شجرة الحسابات", hint: "هذا الدور النظاميّ مرتبطٌ بحسابٍ آخر — كل دورٍ نظاميّ لحسابٍ واحد فقط." },
  uq_journal_entry: { msg: "قيدٌ مزدوجٌ مكرّرٌ لنفس الحدث المالي — الحدث مُرحَّلٌ مسبقاً في دفتر القيود (حماية من الازدواج)." },
  uq_journal_source_key: { msg: "مصدر يومية الدفتر مسجّل مسبقاً — لم يُكرّر الرصيد الافتتاحي." },
  uq_stat_profile_key_version: { msg: "يوجد إصدار نظامي بنفس المفتاح ورقم الإصدار — افتح الإصدار الموجود أو اختر رقماً أعلى." },
  uq_stat_profile_active_guard: { msg: "أصبح إصدار نظامي آخر نافذاً أثناء الاعتماد — حدّث الصفحة وراجع الإصدار النافذ قبل إعادة المحاولة." },
  uq_stat_account_profile_code: { msg: "رمز الحساب النظامي مكرّر داخل الإصدار نفسه — لكل حساب في الإصدار رمز فريد." },
  uq_stat_mapping_internal: { msg: "الحساب التشغيلي مربوط مسبقاً داخل هذا الإصدار — عدّل الربط الموجود بدل إضافة ربط ثانٍ." },
  uq_month_close_pending: { msg: "يوجد طلب إقفالٍ معلَّقٌ لهذا الشهر — اعتمِده أو ارفُضه قبل تقديم طلبٍ جديد." },
  // ── الكتالوج ──
  productUnits_barcode_unique: {
    field: "الباركود",
    entity: "المنتجات / وحدات المنتج",
    hint: "الباركود مستعمل لسلعة/وحدة أخرى — امسحه في البحث العالمي لمعرفة السلعة الحاملة له، أو غيّره.",
  },
  uq_unit_barcode_alias: {
    field: "الباركود البديل",
    entity: "المنتجات / بدائل الباركود",
    hint: "الباركود مستعمل (أساسياً أو بديلاً) لسلعة أخرى — امسحه في البحث العالمي لمعرفة صاحبه، أو غيّره.",
  },
  uq_price_unit_tier: { msg: "لهذه الوحدة سعر مسجّل مسبقاً لنفس فئة التسعير — عدّل السعر الموجود بدل إضافة سطر جديد." },
  categories_name_unique: { field: "اسم الفئة", entity: "فئات المنتجات" },
  uq_recipe_name: { field: "اسم الوصفة", entity: "وصفات الإنتاج" },
  uq_recipe_active_output: { msg: "لهذا الناتج وصفة فعّالة أخرى — عطّل الوصفة الحالية أولاً ثم فعّل الوصفة المطلوبة." },
  uq_bundle_component: { msg: "هذا المكوّن مُضاف مسبقاً لنفس البكج — عدّل كمية السطر الموجود بدل إضافته مرّة ثانية." },
  uq_stlbc_line_component: { msg: "لقطة مكوّن البكج مثبتة مسبقاً على سطر التحويل — أعد تحميل السند قبل المحاولة مجدداً." },

  // ── تسعير الطباعة الرقمية ──
  uq_print_face_price: { msg: "لهذا المقاس والنمط سعر وجه مسجّل مسبقاً — عدّل السعر الموجود بدل إضافة سطر جديد." },

  // ── الأطراف (عملاء/موردون/صيرفة) ──
  uq_customer_legacy: { field: "الرقم القديم", entity: "العملاء", hint: "عميل آخر مسجّل بنفس الرقم القديم — ابحث به في شاشة العملاء." },
  uq_supplier_legacy: { field: "الرقم القديم", entity: "الموردون", hint: "مورّد آخر مسجّل بنفس الرقم القديم — ابحث به في شاشة الموردين." },
  uq_exchange_legacy: { field: "الرقم القديم", entity: "جهات الصيرفة" },
  uq_customer_client_request: { msg: "طلب إنشاء العميل نُفِّذ مسبقاً (حماية من التكرار) — ابحث عن العميل في القائمة بدل إعادة الإرسال." },
  uq_supplier_client_request: { msg: "طلب إنشاء المورّد نُفِّذ مسبقاً (حماية من التكرار) — ابحث عن المورّد في القائمة بدل إعادة الإرسال." },
  // اللقطة والاستعادة (م٦ ق٨، هجرة 0330):
  uniq_entity_version: { msg: "رقمُ إصدارٍ للكيان مُسجَّلٌ مسبقاً (سباقُ تعديلَين متزامنَين) — أعِد المحاولة، سيُخصَّص رقمٌ جديد تلقائياً." },
  // طلبات الحوكمة الموحّدة (م٧، هجرة 0331):
  uniq_active_control_request: { msg: "يوجد طلبُ حوكمةٍ نشطٌ على نفس القرار والكيان — انتظر قرارَه أو اسحبه إن كنتَ مُنشئه، ثم أعِد المحاولة." },
  // بضاعة الأمانة (ش٢، هجرة 0092):
  uq_consign_note_number: { field: "رقم السند", entity: "سندات الأمانة", hint: "سند أمانة آخر مسجّل بنفس الرقم — أعِد المحاولة (يُولَّد رقمٌ جديد)." },
  uq_consign_note_request: { msg: "طلب إنشاء سند الأمانة نُفِّذ مسبقاً (حماية من التكرار) — ابحث عن السند في القائمة بدل إعادة الإرسال." },
  // إعلانات الموظفين (هجرة 0180):
  uq_announcement_read: { msg: "سُجّلت قراءتك لهذا الإعلان مسبقاً — التكرار بلا أثر." },

  // ── المستخدمون والموظفون ──
  users_email_unique: { field: "البريد الإلكتروني", entity: "المستخدمون", hint: "مستخدم آخر مسجّل بنفس البريد — استعمل بريداً مختلفاً أو عدّل حساب المستخدم الموجود." },
  users_username_unique: { field: "اسم المستخدم", entity: "المستخدمون", hint: "اسم الدخول محجوز لمستخدم آخر — اختر اسماً مختلفاً." },
  users_badgeBarcode_unique: { field: "باركود شارة المدير", entity: "المستخدمون", hint: "رمز الشارة هذا مسجل لمدير آخر بالفعل — قم بتوليد رمز باركود جديد." },
  users_openId_unique: { msg: "معرّف مستخدم داخلي مكرّر (خطأ داخلي) — أعد المحاولة، وإن تكرّر أبلغ الدعم." },
  roles_key_unique: { field: "رمز الدور", entity: "الأدوار المخصّصة" },
  employees_email_unique: { field: "البريد الإلكتروني", entity: "الموظفون" },
  uq_employee_national_id: { field: "الرقم الوطني", entity: "الموظفون", hint: "موظف آخر مسجّل بنفس الرقم الوطني — تحقّق من عدم تكرار الملف." },
  uq_employee_user: { msg: "حساب المستخدم مربوط بموظف آخر — لكل حساب دخول ملفُّ موظفٍ واحد؛ اختر حساباً آخر أو فكّ الربط القديم." },
  uq_emp_loan_req_client: { msg: "طلب السلفة هذا مسجّل مسبقاً — حدّث قائمة سلف الموظف ولا تُعِد الإرسال." },
  uq_delivery_party_user: { msg: "حساب المستخدم مربوط بمندوب توصيل آخر — اختر حساباً آخر أو فكّ الربط القديم." },
  uq_delivery_party_member: { msg: "هذا المستخدم عضو في جهة التوصيل نفسها مسبقاً — عدّل العضوية الموجودة بدل إضافتها من جديد." },
  uq_delivery_party_member_user: { msg: "حساب المستخدم مربوط بعضوية جهة توصيل أخرى — انقل العضوية أو عطّلها أولاً." },
  uq_att_employee_date: { msg: "سُجّل حضور لهذا الموظف في نفس اليوم مسبقاً — عدّل سجلّ الحضور الموجود بدل إضافة سجلّ جديد." },
  uq_fpdev_serial: { field: "الرقم التسلسلي", entity: "أجهزة الحضور", hint: "جهاز آخر مسجّل بنفس الرقم التسلسلي (SN) — لكل جهاز رقمٌ فريد." },
  uq_punch_sn_enroll_time: { msg: "هذه البصمة مستلَمة مسبقاً من الجهاز — تكرارها بلا أثر (الجهاز يعيد الدفع بعد الانقطاع)." },
  uq_hr_origin_sn_ip: { msg: "محاولة الاتصال من هذا العنوان مُسجَّلة مسبقاً لهذا الجهاز — يُرفَع عدّادها ولا يُنشأ صفٌّ جديد." },
  uq_devuser_device_enroll: { msg: "رقم المستخدم هذا مسجّل مسبقاً على الجهاز — عدّل ربطه بدل إضافته من جديد." },
  uq_devuser_device_employee: {
    msg: "هذا الموظف مربوط برقمٍ آخر على الجهاز نفسه — لكل موظف رقمٌ واحد لكل جهاز. افكك الربط القديم أولاً (رقمان لموظفٍ واحد يُنتجان يومَي حضور منفصلين ويُضاعفان ساعاته في الراتب).",
  },
  // ── priceSanity L2.2: استثناءات لوحة تدقيق شذوذ الكتالوج ──
  uq_anomaly_override: { msg: "هذا المتغيّر له استثناء مسجّل مسبقاً لنفس العدسة — عدّل الاستثناء الموجود بدل إضافة صفٍّ جديد." },

  // ── الفروع والتشغيل ──
  branches_code_unique: { field: "رمز الفرع", entity: "الفروع" },
  uq_shift_open_guard: { msg: "توجد وردية مفتوحة من نفس النوع لهذا الموظف على هذا الفرع — أغلق الوردية المفتوحة أولاً ثم افتح الجديدة." },
  uq_shift_funding_link_request: { msg: "طلب تمويل الوردية مرتبط بمصدر نقدي مسبقاً — حدّث القائمة ولا تُعد إرسال الطلب." },
  uq_shift_funding_link_active_source: { msg: "مصدر النقد المحدد محجوز أو استُهلك في طلب تمويل آخر — اختر مصدراً متاحاً." },
  uq_shift_funding_link_active_target: { msg: "توجد معاملة تمويل إضافي معلّقة لهذه الوردية — أكملها أو ألغها قبل إنشاء طلب جديد." },
  uq_cash_daily_branch_date: { msg: "توجد مطابقة نقدية مسجّلة لهذا الفرع في يوم العمل نفسه — حدّث الشاشة وافتح المطابقة القائمة." },
  uq_kiosk_token_hash: { msg: "رمز الكشك مستعمل مسبقاً — ولّد رمزاً جديداً." },
  pushSubscriptions_endpoint_unique: { msg: "اشتراك الإشعارات مسجّل مسبقاً لهذا المتصفح — لا حاجة لإعادة التفعيل." },

  // ── الترقيم التسلسلي للمستندات (تصادم لحظي — الراوتر يعيد المحاولة تلقائياً) ──
  invoices_invoiceNumber_unique: { field: "رقم الفاتورة", entity: "الفواتير", hint: "تصادم ترقيم لحظي بين عمليتين متزامنتين — أعد المحاولة، وإن تكرّر أبلغ الدعم." },
  quotations_quoteNumber_unique: { field: "رقم عرض السعر", entity: "عروض الأسعار", hint: "تصادم ترقيم لحظي — أعد المحاولة." },
  receipts_voucherNumber_unique: { field: "رقم السند", entity: "السندات", hint: "تصادم ترقيم لحظي — أعد المحاولة." },
  purchaseOrders_poNumber_unique: { field: "رقم أمر الشراء", entity: "أوامر الشراء", hint: "تصادم ترقيم لحظي — أعد المحاولة." },
  purchaseReturns_returnNumber_unique: { field: "رقم مرتجع الشراء", entity: "مرتجعات الشراء", hint: "تصادم ترقيم لحظي — أعد المحاولة." },
  purchaseReturns_clientRequestId_unique: { msg: "طلب مرتجع الشراء هذا مسجّل مسبقاً — أعد تحميل المستند بدل تكرار العملية." },
  purchaseReturns_accountingEntryId_unique: { msg: "قيد مرتجع الشراء مرتبط بمستند مرتجع آخر — راجع المستند المسجّل." },
  uq_print_event_request_outcome: { msg: "نتيجة طلب الطباعة هذه مسجّلة مسبقاً — لم يُكرّر سجل التدقيق." },
  workOrders_orderNumber_unique: { field: "رقم أمر الشغل", entity: "أوامر الشغل", hint: "تصادم ترقيم لحظي — أعد المحاولة." },
  onlineOrders_orderNumber_unique: { field: "رقم طلب المتجر", entity: "طلبات المتجر", hint: "تصادم ترقيم لحظي — أعد المحاولة." },
  cashTransfers_transferNumber_unique: { field: "رقم التحويل النقدي", entity: "التحويلات النقدية", hint: "تصادم ترقيم لحظي — أعد المحاولة." },
  uq_transfer_number: { field: "رقم التحويل المخزني", entity: "التحويلات بين الفروع", hint: "تصادم ترقيم لحظي — أعد المحاولة." },
  exchangeTransactions_txnNumber_unique: { field: "رقم حركة الصيرفة", entity: "الصيرفة", hint: "تصادم ترقيم لحظي — أعد المحاولة." },
  deliveryRemittances_remittanceNumber_unique: { field: "رقم الحوالة", entity: "حوالات التوصيل", hint: "تصادم ترقيم لحظي — أعد المحاولة." },
  deliveryConsignments_consignmentNumber_unique: { field: "رقم الإرسالية", entity: "إرساليات التوصيل", hint: "تصادم ترقيم لحظي — أعد المحاولة." },
  uq_production_docnum: { field: "رقم مستند الإنتاج", entity: "الإنتاج", hint: "تصادم ترقيم لحظي — أعد المحاولة." },
  stocktakeSessions_code_unique: { field: "رمز جلسة الجرد", entity: "الجرد", hint: "تصادم ترقيم لحظي — أعد المحاولة." },
  fixedAssets_code_unique: { field: "رمز الأصل", entity: "الأصول الثابتة" },

  // ── حمايات التكرار الداخلية (idempotency) — «مكرّر» هنا يعني: العملية نُفِّذت فعلاً ──
  uq_invoice_source: { msg: "هذه العملية نُفِّذت مسبقاً (حماية من الازدواج) — تحقّق من وجود الفاتورة في القائمة بدل إعادة الإرسال." },
  uq_idempotency_op_key: { msg: "هذه العملية نُفِّذت مسبقاً (حماية من الازدواج) — تحقّق من نتيجتها في القوائم بدل إعادة الإرسال." },
  uq_online_order_client_req: { msg: "الطلب مُسجَّل مسبقاً (حماية من الازدواج) — لا حاجة لإعادة الإرسال." },
  uq_cash_custody_count_request: { msg: "محاولة عدّ هذه العهدة مسجّلة مسبقاً — حدّث طابور الاستلام ولا تُعد إرسالها." },
  uq_cash_daily_request: { msg: "طلب عدّ الخزينة هذا مستعمل مسبقاً — حدّث المطابقة قبل إعادة المحاولة." },
  uq_cash_daily_close_request: { msg: "طلب إقفال المطابقة هذا مسجّل مسبقاً — حدّث الشاشة للتحقق من نتيجة الإقفال." },
  uq_cash_missed_daily_active_date: { msg: "يوجد طلب استثناء معلّق أو معتمد لهذا الفرع واليوم — افتح الطلب القائم ولا تنشئ مساراً موازياً." },
  uq_cash_missed_daily_request: { msg: "مفتاح طلب استثناء الجرد مستخدم مسبقاً — حدّث الشاشة للتحقق من نتيجة الطلب." },
  uq_cash_missed_daily_decision: { msg: "مفتاح قرار استثناء الجرد مستخدم مسبقاً — حدّث الشاشة للتحقق من نتيجة القرار." },
  uq_cash_missed_daily_event_request: { msg: "مفتاح حدث استثناء الجرد مستخدم مسبقاً — راجع سلسلة الأحداث ولا تكرر الحدث." },
  uq_cash_missed_daily_event_version: { msg: "تغيّر إصدار استثناء الجرد — حدّث الشاشة قبل اتخاذ القرار." },
  uq_cash_variance_proposal_request: { msg: "مفتاح اقتراح فرق النقد مستخدم مسبقاً — حدّث قائمة الحالات للتحقق من نتيجة الطلب." },
  uq_cash_variance_active_custody_count: { msg: "يوجد اقتراح تسوية نشط لهذا العدّ المستقل بالفعل — اعتمد أو ارفض الحالة القائمة قبل إنشاء اقتراح جديد." },
  uq_cash_variance_daily_version: { msg: "يوجد اقتراح تسوية لهذه المطابقة وهذا الإصدار بالفعل — حدّث المطابقة وافتح الحالة القائمة." },
  uq_cash_variance_event_request: { msg: "مفتاح قرار فرق النقد مستخدم مسبقاً — حدّث الحالة للتحقق من نتيجة القرار." },
  uq_cash_variance_adjustment_receipt: { msg: "سند تعديل النقد مرتبط بحالة فرق نقد أخرى — راجع سجل الحالة ولا تُكرر السند." },
  uq_cash_variance_accounting_entry: { msg: "قيد تسوية النقد مرتبط بحالة فرق نقد أخرى — راجع دفتر القيود ولا تُكرر الترحيل." },
  uq_cash_variance_case_version: { msg: "تغيّر إصدار حالة فرق النقد — حدّث الشاشة قبل اعتماد القرار أو رفضه." },
  uq_cash_variance_advance: { msg: "ذمة الموظف مرتبطة بحالة فرق نقد أخرى — راجع القضية والقيد ولا تُكرر الاستحقاق." },
  uq_cash_variance_evidence_branch_hash: { msg: "ملف الدليل نفسه مسجل مسبقاً لهذا الفرع — افتح الدليل القائم ولا تُكرر رفعه." },
  uq_cash_variance_evidence_request: { msg: "مفتاح رفع دليل فرق النقد مستخدم مسبقاً — حدّث الحالة للتحقق من نتيجة الطلب." },
  // 0185 (المسار أ): تفرّد رقم السحب النقديّ لكل (رقم × اتجاه). اصطدامه يعني محاولة تسجيل
  // ساقٍ ثانية لسحبٍ قائم — لا خطأ إدخال، بل حمايةٌ من عهدةٍ مزدوجة.
  uq_receipt_cash_drop: {
    msg: "رقم السحب النقديّ مُسجَّل سلفاً بهذا الاتجاه — راجع سند السحب بدل إعادة تسجيله.",
  },
  uq_entry_dedupe: { msg: "قيد محاسبي مكرّر لنفس العملية — العملية مسجّلة مسبقاً في الدفتر (حماية من الازدواج)." },
  // 0186 (و-٤): العنصر المرفوض يُلتقط مرّةً واحدة مهما أعاد الجهاز المحاولة ⇒ الطابور يعكس
  // عدد العمليات لا عدد المحاولات. اصطدامه ليس خطأ مستخدم بل تأكيدُ أنّ الالتقاط تمّ سلفاً.
  uq_offline_recovery_request: {
    msg: "هذه العملية الأوفلاينية مُسجَّلة سلفاً في طابور الاسترداد — راجعها من تقرير المبيعات الأوفلاين.",
  },
  uq_stkcount_request: { msg: "طلب العدّ نُفِّذ مسبقاً (حماية من الازدواج) — لا حاجة لإعادة الإرسال." },

  // ── قيود «سجلّ واحد لكل …» المركّبة ──
  uq_stock_id: { msg: "معرّف سجل رصيد المخزون مستخدم مسبقاً (خطأ داخلي في تهيئة الرصيد) — أبلغ الدعم." },
  uq_tline_transfer_variant: { msg: "المتغيّر مُدرَج مسبقاً في نفس التحويل — عدّل كمية السطر الموجود بدل إضافته مرّة ثانية." },
  uq_vbt_variant_branch: { msg: "لهذا المتغيّر عتبةٌ مخصّصة سلفاً لهذا الفرع — عدّل القيمة الموجودة بدل إنشاءِ صفٍّ ثانٍ (خطأ داخليّ في upsert؛ أبلغ الدعم)." },
  uq_valuation_period_scope: { msg: "لهذه الفترة لقطةُ تقييمٍ للنطاق نفسه مسجّلةٌ سلفاً — لقطةٌ واحدةٌ لكل (فترة × نطاق). إن أردت إعادة الالتقاط، ألغِ الإقفال (revision جديد) أوّلاً." },
  uq_stkitem_session_variant: { msg: "الصنف مُدرَج مسبقاً في نفس جلسة الجرد — عدّل السطر الموجود." },
  uq_stkdecision_session_variant: { msg: "قرار الجرد مسجّل مسبقاً لهذا الصنف في نفس الجلسة." },
  uq_costwave_item_variant: { msg: "الصنف مُدرَج مسبقاً في موجة التكلفة نفسها — أعد إنشاء المعاينة قبل الإرسال." },
  uq_costwave_approval_actor: { msg: "قرار هذا المعتمد مسجّل مسبقاً للموجة — يلزم معتمد آخر مختلف لإكمال الاعتمادين." },
  uq_wo_invoice: { msg: "لأمر الشغل هذا فاتورة صادرة مسبقاً — لا يمكن إصدار فاتورة ثانية لنفس الأمر." },
  uq_role_branch: { msg: "الفرع مُدرَج مسبقاً لهذا الدور (نطاق الفرع)." },
  tracking_ref_preflight_0358: { msg: "توجد بوالص شركة توصيل قديمة متكررة بعد توحيد صيغة الرقم — صحّح التكرار قبل متابعة ترقية قاعدة البيانات." },
  uq_consignment_invoice: { msg: "لهذه الفاتورة إرسالية توصيل مسبقاً — راجع شاشة التوصيل." },
  uq_consignment_source: { msg: "لهذا الطلب إرسالية توصيل مسبقاً — راجع شاشة التوصيل بدل إنشاء إرسالية ثانية." },
  uq_consignment_party_tracking_ref: { msg: "رقم بوليصة شركة التوصيل مستخدم مسبقاً لدى الجهة نفسها — صحّح الرقم أو افتح الإرسالية السابقة." },
  uq_delivery_remittance_line: { msg: "هذه الإرسالية مدرجة مسبقاً في سند التوريد نفسه — عدّل السطر الموجود." },
  uq_remittance_party_statement: { msg: "كشف الشركة بهذا الرقم مُسجَّلٌ سلفاً لهذه الجهة — راجع سند التوريد الصادر عنه بدل إدخاله مرّةً ثانية." },
  uq_delivery_company_statement_party_number: { msg: "كشف الشركة بهذا الرقم مسجّل مسبقاً لهذه الجهة — افتح الكشف لإضافة دفعة إليه." },
  // ── منظومة الزكاة والصدقة الجارية (0436) ──
  uq_sad_run_month_scope: { msg: "يوجد مسيّر صدقة شهري مسجّل مسبقاً لهذا الشهر والنطاق — افتح المسيّر القائم وحدّث احتسابه." },
  uq_sad_alloc_invoice: { msg: "استقطاع الصدقة لهذه الفاتورة مسجّل مسبقاً — تُحدَّث الفاتورة تلقائياً ولا يُنشأ صف مكرر." },
  uq_zakat_cert_num: { msg: "رقم شهادة الزكاة مستخدم مسبقاً — أعد المحاولة لتوليد رقم جديد." },
  uq_charity_disb_receipt: { msg: "سند الصرف مرتبط بدفعة زكاة أو صدقة أخرى مسبقاً." },
  uq_charity_disb_entry: { msg: "القيد المحاسبي مرتبط بدفعة زكاة أو صدقة أخرى مسبقاً." },
  uq_charity_disb_req: { msg: "طلب الصرف الخيري هذا نُفِّذ مسبقاً (حماية من التكرار) — حدّث سجل السندات لعرض الإيصال الصادر." },
  uq_delivery_statement_batch_remittance: { msg: "سند التوريد مرتبط بكشف شركة مسبقاً — راجع الدفعة المسجّلة." },
  uq_delivery_ledger_event: { msg: "قيد حركة التوصيل لهذه العملية مسجّل مسبقاً (حماية من الازدواج)." },
  uq_delivery_event_key: { msg: "حدث التوصيل لهذه العملية مسجّل مسبقاً (حماية من الازدواج)." },
  uq_dci_source_line: { msg: "سطر عهدة التوصيل لهذا المصدر مسجّل مسبقاً — افتح العهدة القائمة." },
  uq_dce_event_key: { msg: "انتقال عهدة التوصيل لهذه العملية مسجّل مسبقاً — أعد تحميل النتيجة." },
  uq_dds_number: { msg: "رقم مستند التوصيل مستخدم مسبقاً — أعد تحميل الحزمة المثبتة." },
  uq_dds_event_document: { msg: "لقطة هذا المستند مثبتة مسبقاً للحدث — استعمل إعادة الطباعة." },
  uq_ddp_request: { msg: "طلب الطباعة مسجّل مسبقاً — استعد نتيجة الطلب نفسها." },
  uq_payroll_period: { msg: "يوجد مسيّر رواتب لنفس الفترة — افتح المسيّر الموجود أو احذفه (إن كان مسودة) قبل إنشاء جديد." },
  uq_target_emp_period: { msg: "للموظف هدف مسجّل لنفس الشهر — عدّل الهدف الموجود بدل إضافة جديد." },
  uq_commission_period: { msg: "توجد تشغيلة عمولات لنفس الفترة — راجع التشغيلة الموجودة." },
  uq_cline_run_emp: { msg: "سطر عمولة الموظف موجود مسبقاً في هذه التشغيلة (حماية من الازدواج)." },
  uq_ctier_plan_sort: { msg: "ترتيب الشريحة مكرّر داخل خطة العمولة — لكل شريحة ترتيب فريد." },
  uq_ctier_plan_threshold: { msg: "عتبة الشريحة مكرّرة داخل خطة العمولة — لكل شريحة عتبة مختلفة." },
  uq_contract_customer_unit: { msg: "يوجد سعر تعاقدي لنفس العميل ونفس الوحدة — عدّل السعر التعاقدي الموجود بدل إضافة جديد." },
  uq_conv_channel_handle: { msg: "توجد محادثة مفتوحة لنفس جهة الاتصال على هذه القناة — افتح المحادثة الموجودة." },
  uq_msg_external: { msg: "الرسالة الواردة مسجّلة مسبقاً (حماية من الازدواج)." },
  uq_int_branch_channel_slot: { msg: "يوجد تكامل مفعّل لنفس القناة والدور على هذا الفرع — عدّل التكامل الموجود أو اختر دوراً آخر." },
  // مركز واتساب الأعمال — نواة Cloud API (هجرة 0106):
  uq_wa_outbox_dedupe: { msg: "طلب إرسال واتساب مكرّر (حماية من الازدواج) — لا حاجة لإعادة الإرسال." },
  uq_wa_outbox_provider_attempt: { msg: "محاولة إرسال واتساب مسجّلة مسبقاً — حدّث سجل الرسائل وتحقق من حالتها قبل إعادة المحاولة." },
  uq_wa_media_message: { msg: "وسائط هذه الرسالة محفوظة مسبقاً — لا حاجة لإعادة الجلب." },
  uq_wa_fb_source: { msg: "استبيان ما بعد التسليم لهذه العملية مجدول مسبقاً (حماية من التكرار)." },
  // نظام المهام الموحّد — الأساس (هجرة 0107):
  uq_task_number: { field: "رقم المهمة", entity: "المهام والتذاكر", hint: "مهمة أخرى مسجّلة بنفس الرقم — أعِد المحاولة (يُولَّد رقمٌ جديد)." },
  uq_service_type_name: { field: "اسم نوع الخدمة", entity: "أنواع الخدمة" },
  // قوالب Meta — مركز واتساب الأعمال (هجرة 0109):
  uq_wa_template_name_lang: { msg: "قالب واتساب بنفس الاسم واللغة موجود مسبقاً — المزامنة idempotent (تُحدِّث الموجود بدل التكرار)؛ إن ظهر هذا الخطأ فهو تعارض داخلي في المزامنة، أعد المحاولة." },
  // البث التسويقي — واتساب (هجرة 0110):
  uq_wa_broadcast_recipient: { msg: "هذا المستلم مُدرَج مسبقاً في نفس البثّ (حماية من الازدواج) — لا حاجة لإعادة الإدراج." },

  // ── الحجوزات (هجرة 0117) ──
  uq_reservation_number: { field: "رقم الحجز", entity: "الحجوزات", hint: "تصادم ترقيم لحظي بين عمليتين متزامنتين — أعد المحاولة." },
  uq_reservation_stock_variant_branch: { msg: "رصيد الحجز لهذا المتغيّر مهيّأ مسبقاً لهذا الفرع (خطأ داخلي في تهيئة المحجوز) — أبلغ الدعم." },

  // ── الهدايا/المجانيات (هجرة 0116) ──
  uq_gift_number: { field: "رقم سند الهدية", entity: "سندات الهدايا", hint: "تصادم ترقيم لحظيّ بين عمليتين متزامنتين — أعد المحاولة." },
  // ── حملات الهدايا (هجرة 0119) ──
  uq_gift_campaign_name: { field: "اسم الحملة", entity: "حملات الهدايا", hint: "حملة أخرى مسجّلة بنفس الاسم — اختر اسماً مختلفاً." },

  // ── السندات ──
  uq_vchcat_name: { field: "اسم الفئة", entity: "فئات السندات" },

  // ── فئات المصروفات المُدارة (هجرة 0203) ──
  // الخدمة تفحص الاسم مسبقاً برسالة ودّية، وهذا القيد هو الحارس الأخير: طلبان متزامنان
  // بنفس الاسم يمرّان الفحص معاً ويصطدم أحدهما بالقيد ⇒ يلزمه ترجمةٌ عربية لا خطأ خام.
  uq_expcat_name: {
    field: "اسم الفئة",
    entity: "فئات المصروفات",
    hint: "قد تكون الفئة موجودة معطّلة — فعّلها من «الخزينة ← فئات المصروفات» بدل إنشاء نسخة ثانية.",
  },

  // ── الكوبونات (هجرة 0078) ──
  uq_coupon_code: { field: "رمز الكوبون", entity: "الكوبونات", hint: "كوبون آخر يحمل نفس الرمز — ولّد رمزاً مختلفاً." },
  uq_coupon_hash: { msg: "رمز الكوبون مستعمل مسبقاً (تطابق البصمة) — ولّد رمزاً مختلفاً." },
  uq_coupon_redemption_invoice: { msg: "لهذه الفاتورة كوبون مستخدَم مسبقاً — كوبون واحد لكل فاتورة." },
  uq_coupon_redemption_coupon_invoice: { msg: "هذا الكوبون مستخدَم مسبقاً على نفس الفاتورة (حماية من الازدواج)." },
  uq_store_first_coupon_program_customer: { msg: "طلب هذا العميل كوبون الطلب الأول من هذا البرنامج مسبقاً." },
  uq_store_first_coupon_claim_coupon: { msg: "هذا الكوبون مرتبط بطلب كوبون أول سابق ولا يمكن ربطه مرة أخرى." },

  // ── البطاقات الرقمية والاشتراكات (هجرات 0126/0127/0128) ──
  // التعريفات (مزوّد/محفظة/بطاقة):
  uq_digital_provider_supplier: { msg: "هذا المورّد مُعرَّف مزوّداً رقمياً مسبقاً — لكل مورّد مزوّدٌ واحد. عدّل المزوّد القائم بدل إنشاء ثانٍ." },
  uq_drefund_operation: { msg: "لهذه العملية محاولة رد محفوظة؛ طابق دليلها واستكمل المحاولة القائمة دون صرف المبلغ مرتين." },
  uq_drefund_receipt: { msg: "سند الصرف مرتبط برد كرت مسجل؛ راجع الرد المرتبط بالسند قبل متابعة التسوية." },
  uq_drefund_reference: { msg: "مرجع رد البطاقة مسجل سابقاً؛ طابق عملية الرد القائمة قبل متابعة التسوية." },
  uq_drefunditem_detail: { msg: "هذا الكرت مرتبط بمحاولة رد قائمة؛ استكمل معالجتها ولا تصرف قيمته مرة ثانية." },
  uq_dsettlement_collection: { msg: "سند القبض مرتبط بتسوية كروت مسجلة؛ راجع التسوية المرتبطة به." },
  uq_dsettlement_intent: { msg: "لهذه العملية تسوية قبض محفوظة؛ استكمل التسوية القائمة دون إنشاء قبض أو رد مكرر." },
  uq_wallet_provider_branch_code: { field: "رمز المحفظة", entity: "محافظ المزوّدين", hint: "محفظة أخرى لنفس المزوّد في نفس الفرع تحمل هذا الرمز — اختر رمزاً مختلفاً." },
  uq_doffering_variant: { msg: "متغيّر المنتج هذا مرتبطٌ ببطاقة رقمية أخرى — لكل بطاقة متغيّرها الخاص (خطأ داخلي في الإنشاء، أبلغ الدعم)." },
  uq_doffering_unit: { msg: "وحدة المنتج هذه مرتبطة ببطاقة رقمية أخرى — لكل بطاقة وحدتها الخاصة (خطأ داخلي في الإنشاء، أبلغ الدعم)." },

  // حركات المحفظة:
  uq_dwt_number: { field: "رقم حركة المحفظة", entity: "حركات المحافظ", hint: "تصادم ترقيم لحظيّ بين عمليتين متزامنتين — أعد المحاولة." },
  uq_dwt_wallet_client: { msg: "هذه الحركة مسجّلة مسبقاً على المحفظة (حماية من الازدواج عند النقر المتكرّر) — لا تُعِد الإرسال، راجع كشف الحساب." },
  uq_dwr_wallet_intent: { msg: "لهذه العملية حجزٌ قائم على المحفظة نفسها — الحجز يُنشأ مرّةً واحدة (خطأ داخلي، أعد المحاولة)." },
  uq_diir_intent_source_stock: { msg: "حجز مخزون هذا المصدر مسجّل مسبقاً داخل عملية الكروت نفسها — راجع العملية القائمة ولا تُنشئ حجزاً مكرراً." },
  uq_dwrecon_wallet_variance_open: { msg: "يوجد فرق مطابقة مفتوح غير معالج على هذه المحفظة — عالج الفرق القائم أو ألغه لإعادة العدّ من تبويب «عمليات تحتاج معالجة» قبل تسجيل مطابقة جديدة." },

  // التسعير اليوميّ:
  uq_dpv_batch_offering: { msg: "لهذه البطاقة سعرٌ مُدخَل في نفس الدُفعة — لا يتكرّر السعر داخل الدُفعة الواحدة." },
  uq_dpbatch_draft: { msg: "توجد مسودّة أسعار مفتوحة لنفس الفرع والمزوّد وهذا اليوم — أكمِل المسودّة القائمة أو ألغِها بدل فتح ثانية." },
  uq_dpbatch_published: { msg: "توجد دُفعة أسعار منشورة سارية لنفس الفرع والمزوّد — النشر يُسوّد السابقة تلقائياً؛ إن ظهر هذا الخطأ فهو تعارضٌ لحظيّ بين نشرين متزامنين، أعد المحاولة." },

  // الطلاب:
  uq_student_customer: { msg: "هذا العميل له ملفّ طالب مسبقاً — لكل عميل ملفٌّ واحد. ابحث عن الملفّ القائم بدل إنشاء ثانٍ." },
  uq_student_phone: { field: "هاتف الطالب", entity: "ملفّات الطلاب", hint: "طالبٌ آخر مسجّل بنفس الهاتف — ابحث عنه واربط البيع بملفّه، ولا تُسجّل الإخوة بهاتفٍ واحد." },

  // نيّة البيع والتنفيذ الخارجيّ:
  uq_dsi_client_request: { msg: "هذه العملية مسجّلة مسبقاً (حماية من الازدواج عند النقر المتكرّر) — لا تُعِد الإرسال، راجع طابور العمليات." },
  uq_dsi_invoice: { msg: "هذه الفاتورة مرتبطة بعملية بيعٍ رقميّ أخرى — لا تُثبَّت الفاتورة مرّتين." },
  uq_dsii_intent_line: { msg: "هذا السطر مُدرَج مسبقاً في العملية نفسها (حماية من الازدواج) — راجع سطور السلة." },
  uq_dsii_basket_owner_target: { msg: "تعذر ربط بطاقات السلة بعملية المزود — حدّث السلة وتحقق من رقم العملية." },
  uq_dsii_provider_ref: { msg: "مرجع التنفيذ هذا مسجَّل مسبقاً لدى المزوّد نفسه — الكرت لا يُسجَّل مرّتين. تحقّق من الرقم أو راجع الكرت السابق." },
  uq_dsec_claim_token: { msg: "رمز قفل إصدار البطاقة مستخدم في مطالبة أخرى — أعد المحاولة لبدء إصدار آمن جديد." },
  uq_dsec_provider_idempotency_key: { msg: "مفتاح منع تكرار إصدار البطاقة مستخدم مسبقاً — راجع العملية القائمة ولا تُصدر الكرت مرةً ثانية." },
  uq_dsd_invoice_item: { msg: "بند الفاتورة هذا مربوطٌ بتفاصيل كرتٍ مسبقاً (حماية من الازدواج) — لا حاجة لإعادة التثبيت." },
  uq_dsub_invoice_item: { msg: "بند الفاتورة هذا مرتبط بعقد اشتراك مسبقاً (حماية من الازدواج) — لا حاجة لإعادة التثبيت." },
  uq_dsd_intent_item: { msg: "هذا الكرت مثبَّتٌ في فاتورةٍ مسبقاً — لا يُثبَّت الكرت الواحد مرّتين." },
  uq_iism_item_material: { msg: "مادة الخدمة هذه محتسبة مسبقاً على بند الفاتورة نفسه — لا تُكرر استهلاكها." },
  uq_wom_one_base_material: { msg: "مادة المنتج الأساس مسجّلة مسبقاً على أمر الشغل — عدّل السطر القائم بدل تكراره." },
  uq_sf_acct_del_req_num: { msg: "تعارض نادر عند إنشاء رقم طلب حذف الحساب — أعد الإرسال لتوليد رقم جديد." },
  uq_sf_custom_asset_key: { msg: "ملف التخصيص هذا مسجّل مسبقاً بالمفتاح نفسه — لا حاجة لإعادة رفعه." },
};

// ── مستخرجات من سلسلة الأسباب (Drizzle يلفّ خطأ mysql2 داخل cause) ──────────

/** يمشي على سلسلة cause ويعيد sqlMessage الخام إن وُجد. */
function sqlMessageFrom(err: unknown): string | null {
  let e: any = err;
  for (let i = 0; i < 5 && e; i++) {
    if (typeof e?.sqlMessage === "string") return e.sqlMessage;
    e = e?.cause;
  }
  return null;
}

/** يستخرج اسم العمود من sqlMessage لخطأ ER_DATA_TOO_LONG (مثل: Data too long for column 'url' at row 1). */
function dataTooLongColumnFrom(err: unknown): string | null {
  const m = /Data too long for column '([^']+)'/.exec(sqlMessageFrom(err) ?? "");
  return m ? m[1] : null;
}

/** يقصّ القيمة المعروضة في الرسالة (باركود/رقم طويل يكفي منه طرفه للتعرّف عليه). */
function truncateValue(v: string, max = 48): string {
  return v.length > max ? `${v.slice(0, max)}…` : v;
}

/** اسم الحقل بالعربية (وإلا الاسم التقني كما هو — أفضل من لا شيء). */
function fieldLabel(col: string): string {
  return COLUMN_AR[col] ?? col;
}

/**
 * يفكّ ER_DUP_ENTRY إلى رسالة تشخيصية: الحقل + الشاشة + القيمة + السبب + الإجراء.
 * صيغة MySQL: Duplicate entry 'VALUE' for key 'table.key_name' (قد يغيب بادئ الجدول).
 */
function decodeDupEntry(cause: unknown): string | null {
  const m = /Duplicate entry '([\s\S]*)' for key '([^']+)'/.exec(sqlMessageFrom(cause) ?? "");
  if (!m) return null;
  const value = truncateValue(m[1]);
  const key = m[2].includes(".") ? m[2].split(".").pop()! : m[2];

  if (key === "PRIMARY") {
    return "سجلّ بنفس المعرّف الداخلي موجود مسبقاً (تعارض لحظي) — أعد المحاولة، وإن تكرّر أبلغ الدعم.";
  }

  const info = UNIQUE_AR[key];
  if (!info) {
    return (
      `قيمة مكرّرة: «${value}» — سجلّ آخر موجود مسبقاً بنفس القيمة (القيد: ${key}).\n` +
      "الإجراء: عدّل القيمة أو ابحث بها في النظام للوصول إلى السجلّ الحامل لها."
    );
  }
  if ("msg" in info) return info.msg;
  return (
    `قيمة مكرّرة في حقل «${info.field}» (${info.entity}): «${value}».\n` +
    "السبب: سجلّ آخر موجود مسبقاً بنفس القيمة، والنظام يشترط تفرّدها.\n" +
    `الإجراء: ${info.hint ?? "عدّل القيمة، أو ابحث بها في النظام للوصول إلى السجلّ الحامل لها."}`
  );
}

/** يفكّ ER_NO_REFERENCED_ROW_2: القيمة المختارة تشير لسجلّ محذوف/غير موجود — يسمّي الحقل والجدول. */
function decodeFkMissing(cause: unknown): string | null {
  const m = /CONSTRAINT `[^`]+` FOREIGN KEY \(`([^`]+)`\) REFERENCES `([^`]+)`/.exec(sqlMessageFrom(cause) ?? "");
  if (!m) return null;
  const table = TABLE_AR[m[2]] ?? m[2];
  return `القيمة المختارة في «${fieldLabel(m[1])}» تشير إلى سجلّ غير موجود في «${table}» (ربما حُذف أو تغيّر) — حدّث الصفحة وأعد الاختيار.`;
}

/** يفكّ ER_ROW_IS_REFERENCED_2: الحذف مرفوض لأن السجلّ مستعمَل — يسمّي الجدول المستعمِل. */
function decodeFkInUse(cause: unknown): string | null {
  const m = /constraint fails \(`[^`]+`\.`([^`]+)`, CONSTRAINT/.exec(sqlMessageFrom(cause) ?? "");
  if (!m) return null;
  const table = TABLE_AR[m[1]] ?? m[1];
  return `لا يمكن الحذف: السجلّ مستعمَل في «${table}» — أزل الارتباط أولاً، أو عطّل السجلّ بدل حذفه.`;
}

// ── ترجمة أخطاء تحقق zod (مدخلات الراوترات) بأسماء الحقول ─────────────────────

// يغطي شكلَي zod v3 وv4 معاً: v3 يحمل received/type/validation، وv4 يحمل origin/format/values
// ولا يحمل received (الغياب يُستدَل عليه من نص الرسالة «received undefined»).
type ZodIssueLite = {
  code?: string;
  path?: Array<string | number>;
  message?: string;
  expected?: unknown;
  received?: unknown;
  minimum?: unknown;
  maximum?: unknown;
  type?: string; // v3
  origin?: string; // v4
  validation?: unknown; // v3
  format?: unknown; // v4
};

/** يلتقط ZodError (الملاحظات + رسالته الذاتية) من سلسلة cause بلا اعتماد على صنف zod نفسه. */
function zodErrorFrom(err: unknown): { issues: ZodIssueLite[]; message: string | null } | null {
  let e: any = err;
  for (let i = 0; i < 5 && e; i++) {
    if (e?.name === "ZodError" && Array.isArray(e.issues) && e.issues.length) {
      return { issues: e.issues, message: typeof e.message === "string" ? e.message : null };
    }
    e = e?.cause;
  }
  return null;
}

const ZOD_TYPE_AR: Record<string, string> = {
  string: "نص",
  number: "رقم",
  integer: "عدد صحيح",
  boolean: "نعم/لا",
  date: "تاريخ",
  array: "قائمة",
  object: "كائن",
};

function zodIssueReason(issue: ZodIssueLite): string {
  // رسالة عربية صريحة من المخطط (message مخصّصة في zod) تُعرض كما هي.
  if (issue.message && /[؀-ۿ]/.test(issue.message)) return issue.message;
  const kind = issue.type ?? issue.origin; // v3: type، v4: origin
  switch (issue.code) {
    case "invalid_type": {
      // v3: received="undefined"؛ v4: لا received — الغياب في نص الرسالة «received undefined».
      const missing =
        issue.received === "undefined" ||
        issue.received === "null" ||
        /received (undefined|null)/i.test(issue.message ?? "");
      return missing
        ? "حقل مطلوب تُرك فارغاً"
        : `نوع القيمة غير صالح (المطلوب: ${ZOD_TYPE_AR[String(issue.expected)] ?? String(issue.expected)})`;
    }
    case "too_small":
      if (kind === "string") return `النص أقصر من الحدّ الأدنى (${String(issue.minimum)})`;
      if (kind === "array") return `عدد العناصر أقل من المطلوب (${String(issue.minimum)})`;
      return `القيمة أصغر من الحدّ المسموح (${String(issue.minimum)})`;
    case "too_big":
      if (kind === "string") return `النص أطول من الحدّ الأقصى (${String(issue.maximum)})`;
      if (kind === "array") return `عدد العناصر أكثر من المسموح (${String(issue.maximum)})`;
      return `القيمة أكبر من الحدّ المسموح (${String(issue.maximum)})`;
    case "invalid_string": // v3
    case "invalid_format": { // v4
      const fmt = issue.validation ?? issue.format;
      if (fmt === "email") return "بريد إلكتروني غير صالح";
      if (fmt === "url") return "رابط غير صالح";
      return "صيغة النص غير صالحة";
    }
    case "invalid_enum_value": // v3
    case "invalid_value": // v4
      return "القيمة خارج الخيارات المسموحة";
    default:
      return "قيمة غير صالحة";
  }
}

/** «حقل «الكمية» — السطر ٣» من مسار zod مثل ["items", 2, "quantity"]. */
function zodIssueWhere(path: Array<string | number>): string {
  const lastField = [...path].reverse().find((p): p is string => typeof p === "string");
  const rowIdx = path.find((p): p is number => typeof p === "number");
  if (lastField == null) return "";
  const row = rowIdx != null ? ` — السطر ${rowIdx + 1}` : "";
  return `حقل «${fieldLabel(lastField)}»${row}: `;
}

/** يبني رسالة عربية من ملاحظات zod: يسمّي كل حقل وسبب رفضه (حتى ٣ ملاحظات). */
function zodToArabic(issues: ZodIssueLite[]): string {
  const lines = issues.slice(0, 3).map((i) => `— ${zodIssueWhere(i.path ?? [])}${zodIssueReason(i)}`);
  const extra = issues.length > 3 ? `\n… و${issues.length - 3} ملاحظات أخرى.` : "";
  return `مدخلات غير صالحة — راجع:\n${lines.join("\n")}${extra}`;
}

// ── الواجهة العامة ────────────────────────────────────────────────────────────

/** رسائل عامة بحسب كود tRPC حين لا تتوفّر رسالة عربية أدقّ. */
const TRPC_CODE_AR: Record<string, string> = {
  BAD_REQUEST: "طلب غير صالح — تحقّق من المدخلات.",
  UNAUTHORIZED: "يجب تسجيل الدخول.",
  FORBIDDEN: "ليست لديك صلاحية لهذا الإجراء.",
  NOT_FOUND: "العنصر المطلوب غير موجود.",
  TIMEOUT: "انتهت مهلة العملية.",
  CONFLICT: "تعارض مع الحالة الحالية للبيانات.",
  TOO_MANY_REQUESTS: "محاولات كثيرة، انتظر قليلاً ثم أعد المحاولة.",
  INTERNAL_SERVER_ERROR: "حدث خطأ غير متوقّع في النظام.",
};

/** الرسالة العامة غير التشخيصية — يقارنها errorFormatter ليُلحق «رمز المتابعة» بها وحدها
 *  (رفض قواعد الأعمال برسالة عربية مفهومة لا يحتاج دعماً؛ إلحاق الرمز بكل شيء = ضجيج). */
export const GENERIC_INTERNAL_AR = TRPC_CODE_AR.INTERNAL_SERVER_ERROR;

/** أرقام أخطاء MySQL التي تُطبَّع إلى رمزها النصّي حين يصل الخطأ بلا `code` نصّي —
 *  بعض الأغلفة تُبقي `errno`/`sqlState` فقط، فيعمى كاشفا الإعادة (isDupEntry/isDeadlock)
 *  عن خطأ قابلٍ للإعادة ويصل المستخدمَ 500 بدل محاولةٍ ثانية صامتة (فحص الحمل ٣٠/٨/٢٦). */
const MYSQL_ERRNO_TO_CODE: Record<number, string> = {
  1062: "ER_DUP_ENTRY",
  1213: "ER_LOCK_DEADLOCK",
  1205: "ER_LOCK_WAIT_TIMEOUT",
};

/** يحاول استخراج رمز خطأ MySQL من سلسلة الأسباب (code نصّي ← errno رقمي ← sqlState). */
export function mysqlCodeFrom(err: unknown): string | null {
  let e: any = err;
  for (let i = 0; i < 5 && e; i++) {
    if (typeof e?.code === "string" && (MYSQL_AR[e.code] || /^ER_|^E[A-Z]+$/.test(e.code))) return e.code;
    if (typeof e?.errno === "number" && MYSQL_ERRNO_TO_CODE[e.errno]) return MYSQL_ERRNO_TO_CODE[e.errno];
    // SQLSTATE 40001 = فشل تسلسل (ضحية deadlock) بحسب المعيار — يعادل ER_LOCK_DEADLOCK.
    if (e?.sqlState === "40001") return "ER_LOCK_DEADLOCK";
    e = e?.cause;
  }
  return null;
}

/**
 * هل الخطأ انتهاك قيد فريد (Duplicate entry)؟
 *
 * ⚠️ **الفحص الآمن الوحيد:** Drizzle 0.45.x يلفّ خطأ mysql2 داخل `DrizzleQueryError`،
 * فيصبح `e.code` على المستوى الأعلى `undefined` والرمز الحقيقي على `e.cause.code`
 * (أو أعمق). الفحص العاري `e?.code === "ER_DUP_ENTRY"` **لا يلتقطه أبداً** ⇒ تموت
 * شبكة إعادة المحاولة. استعمل هذه الدالة (تمشي على سلسلة `cause`) لا الفحص المباشر.
 */
export function isDupEntry(err: unknown): boolean {
  return mysqlCodeFrom(err) === "ER_DUP_ENTRY";
}

/** هل الخطأ deadlock أو انتظار قفل انتهت مهلته؟ (قابل لإعادة المحاولة، عبر سلسلة cause). */
export function isDeadlock(err: unknown): boolean {
  const code = mysqlCodeFrom(err);
  return code === "ER_LOCK_DEADLOCK" || code === "ER_LOCK_WAIT_TIMEOUT";
}

/** أخطاء قاعدة البيانات القابلة لإعادة المحاولة الآمنة (تكرار مفتاح أو تعارض قفل مؤقّت). */
export function isRetryableDbError(err: unknown): boolean {
  return isDupEntry(err) || isDeadlock(err);
}

/**
 * يحوّل أي خطأ إلى رسالة عربية تشخيصية.
 * الأولوية: رسالة الأعمال الصريحة ← zod (بأسماء الحقول) ← تفكيك MySQL (الحقل/القيمة/السبب)
 * ← خريطة رموز MySQL ← كود tRPC ← عام.
 */
export function toArabicMessage(opts: {
  trpcCode?: string;
  originalMessage?: string;
  cause?: unknown;
}): string {
  const { trpcCode, originalMessage, cause } = opts;

  // أخطاء تحقق المدخلات (zod) تُفكّ **قبل** ممرّ «الرسالة العربية الصريحة»: في zod v4 رسالة
  // ZodError نفسها = JSON.stringify(issues) الخام، وحين يحمل المخطط رسالة عربية مخصّصة
  // (مثل min(1, "الاسم مطلوب")) يحوي الـJSON حرفاً عربياً فيخدع الممرّ ويتسرّب JSON كاملاً
  // للمستخدم (مراجعة عدائية ١٥/٧). الاستثناء الوحيد: رسالة أعمال عربية متعمَّدة مغايرة
  // لرسالة ZodError الذاتية وليست JSON — تلك تمرّ كما هي.
  const zodErr = zodErrorFrom(cause);
  if (zodErr) {
    const explicitBusiness =
      !!originalMessage &&
      /[؀-ۿ]/.test(originalMessage) &&
      !/^\s*\[/.test(originalMessage) &&
      originalMessage !== zodErr.message;
    if (!explicitBusiness) return zodToArabic(zodErr.issues);
  }

  // رسالة أعمال عربية صريحة من الخدمات (تحتوي حرفاً عربياً) ⇒ نستعملها كما هي.
  // استثناء: «Failed query: …» غلاف Drizzle الخام — قد يحمل معاملات عربية (مثل «قطعة»)
  // فيخدع الكشف ويُسرّب نصّ SQL والقيم للمستخدم؛ نحيله لخريطة رموز MySQL أدناه.
  const isRawQueryError = !!originalMessage && /^Failed query:/i.test(originalMessage);
  if (originalMessage && !isRawQueryError && /[؀-ۿ]/.test(originalMessage)) return originalMessage;

  const code = mysqlCodeFrom(cause);

  // ER_DUP_ENTRY: تفكيك كامل (الحقل + الشاشة + القيمة + السبب + الإجراء) عبر سجلّ القيود.
  if (code === "ER_DUP_ENTRY") {
    const decoded = decodeDupEntry(cause);
    if (decoded) return decoded;
  }

  // ER_DATA_TOO_LONG: نسمّي الحقل المقصود بالعربية بدل رسالة عامة لا تدلّ المستخدم على شيء.
  if (code === "ER_DATA_TOO_LONG") {
    const col = dataTooLongColumnFrom(cause);
    if (col) return `قيمة أطول من المسموح في الحقل «${fieldLabel(col)}».`;
  }

  // ER_BAD_NULL_ERROR: نسمّي الحقل الفارغ.
  if (code === "ER_BAD_NULL_ERROR") {
    const m = /Column '([^']+)' cannot be null/.exec(sqlMessageFrom(cause) ?? "");
    if (m) return `حقل مطلوب تُرك فارغاً: «${fieldLabel(m[1])}».`;
  }

  // أخطاء المفاتيح الأجنبية: نسمّي الحقل/الجدول المعنيّ.
  if (code === "ER_NO_REFERENCED_ROW_2") {
    const decoded = decodeFkMissing(cause);
    if (decoded) return decoded;
  }
  if (code === "ER_ROW_IS_REFERENCED_2") {
    const decoded = decodeFkInUse(cause);
    if (decoded) return decoded;
  }

  if (code && MYSQL_AR[code]) return MYSQL_AR[code];

  if (trpcCode && TRPC_CODE_AR[trpcCode]) return TRPC_CODE_AR[trpcCode];

  return TRPC_CODE_AR.INTERNAL_SERVER_ERROR;
}
