/**
 * قاموس الشاشات والنوافذ العربي الشامل لسجلّ التدقيق.
 * يغطّي 100% من مسارات الواجهة الثابتة والديناميكية وتبويبات المحاور والمسارات التاريخية في الإنتاج.
 */

export interface AuditHubSubscreenSpec {
  readonly param: string;
  readonly values: Readonly<Record<string, string>>;
  readonly wings?: Readonly<Record<string, string>>;
}

export interface AuditDynamicScreenPattern {
  readonly pattern: string;
  readonly regex: RegExp;
  readonly baseLabelAr: string;
  readonly templateAr: string;
  readonly domainAr: string;
}

export const AUDIT_STATIC_SCREENS: Readonly<Record<string, string>> = {
  "/": "لوحة التحكم الرئيسية",
  "/login": "تسجيل الدخول",
  "/account": "حسابي وإعدادات الأمان",
  "/my-work": "مطلوب منّي الآن",
  "/announcements": "إعلانات وتوجيهات الشركة",
  "/print-studio": "استوديو المطبوعات والهوية البصرية",
  "/pos": "نقطة البيع والاستقبال",
  "/pos/print": "نقطة البيع — خدمات الطباعة",
  "/print-pos": "نقطة البيع — خدمات الطباعة",
  "/reception": "محطة استقبال الطلبات",
  "/reception/operations": "مركز عمليات محطة الاستقبال",
  "/reception/orders": "طلبات محطّتي (الاستقبال)",
  "/reception/invoices": "فواتير محطة الاستقبال للتحصيل",
  "/reception/workflow": "التوصيل والإسناد بالباركود (الاستقبال)",
  "/reception/handover": "التسليم المباشر للزبون",
  "/reception/drafts": "الطلبات المحفوظة والمسودات",
  "/reservations": "الحجوزات",
  "/price-checker": "قارئ الأسعار",
  "/shelf-lookup": "استعلام أسعار الرفوف بالباركود",
  "/price-check": "استعلام أسعار الرفوف بالباركود",
  "/kiosk": "جهاز الكشك الخارجي",
  "/cfd": "شاشة عرض العميل المقابلة",
  "/store": "المتجر الإلكتروني العام",
  "/store/mobile-turnstile": "تحقّق أمان تطبيق الهاتف (المتجر)",
  "/store-admin": "إدارة المتجر الإلكتروني",
  "/s/w": "مشاركة قائمة المتجر الإلكتروني",
  "/legal/privacy": "سياسة الخصوصية",
  "/legal/terms": "الشروط والأحكام",
  "/legal/returns": "سياسة الاستبدال والاسترجاع",
  "/legal/delete-account": "طلب حذف الحساب",
  "/apply": "استمارة التقديم على الوظائف",
  "/verify": "بوابة التحقق الرقمي من المستندات",
  "/invoices": "المبيعات والفواتير",
  "/sales/new": "إنشاء فاتورة مبيعات",
  "/returns": "بوابة المرتجعات المركزية",
  "/sales-returns": "مرتجعات المبيعات",
  "/sales-returns/new": "إنشاء مرتجع مبيعات",
  "/purchase-returns": "مرتجعات المشتريات",
  "/purchase-returns/new": "إنشاء مرتجع مشتريات",
  "/crm": "العملاء والعمليات",
  "/customers": "قائمة العملاء",
  "/customers/new": "إضافة عميل جديد",
  "/quotations": "عروض الأسعار والمقايسات",
  "/quotations/new": "إنشاء عرض سعر جديد",
  "/sales-pipeline": "متابعة الصفقات وخط المبيعات",
  "/offers": "العروض والتخفيضات",
  "/inbox": "صندوق الوارد ومحادثات القنوات",
  "/ar-aging": "أعمار الذمم المدينة (العملاء)",
  "/customers-statement": "كشف حساب عميل",
  "/ar-reminders": "تذكيرات الذمم المدينة",
  "/inventory": "المخزون والبضاعة",
  "/inventory/studio": "استوديو صور المنتجات",
  "/catalog/image-studio": "استوديو صور المنتجات",
  "/product-image-studio": "استوديو صور المنتجات",
  "/products": "دليل المنتجات",
  "/products/new": "إضافة منتج جديد",
  "/products/content-drafts": "مسودّات محتوى المنتجات",
  "/categories": "فئات المنتجات",
  "/price-waves": "موجات تحديث الأسعار",
  "/labels/print": "طباعة ملصقات الباركود",
  "/barcode-labels": "طباعة ملصقات الباركود",
  "/inventory-movements": "حركات المخزون",
  "/transfers": "تحويلات المخزون بين الفروع",
  "/stocktakes": "جلسات الجرد والتسوية",
  "/stocktakes/new": "إنشاء جلسة جرد جديدة",
  "/my-stocktake": "مهام الجرد المكلّف بها (جردي)",
  "/purchases": "المشتريات وأوامر الشراء",
  "/purchases/new": "إنشاء أمر شراء جديد",
  "/purchase-requisitions": "طلبات الشراء الداخلية",
  "/purchases/goods-receipts": "سجل استلام البضاعة",
  "/purchases/supplier-invoices": "فواتير الموردين",
  "/purchases/returns-governance": "حوكمة مرتجعات الشراء",
  "/purchases/supplier-payments": "حوكمة سداد الموردين",
  "/purchases/charges": "حوكمة مصاريف الشراء",
  "/purchases/integrity": "نزاهة المشتريات وإقفال الفترة",
  "/purchases/goods-receipt-reversals": "عكس استلام البضاعة وإعادة الاستلام",
  "/purchases/supplier-invoice-approvals": "اعتماد فواتير الموردين",
  "/suppliers": "الموردون والأمانات",
  "/suppliers/new": "إضافة مورّد جديد",
  "/ap-aging": "أعمار الذمم الدائنة (الموردون)",
  "/suppliers-statement": "كشف حساب مورّد",
  "/ap-reminders": "متابعة وتذكيرات الذمم الدائنة",
  "/gifts": "الهدايا والمجانيات",
  "/digital-cards": "البطاقات الرقمية والاشتراكات",
  "/digital-cards/pricing": "تسعير البطاقات الرقمية",
  "/work-orders": "المطبعة والإنتاج (أوامر الشغل)",
  "/work-orders/new": "إنشاء طلب خدمة (الاستقبال)",
  "/work-orders/reception": "استقبال أوامر الشغل",
  "/work-orders/station": "محطة تنفيذ أوامر الشغل",
  "/production": "أوامر الإنتاج والتحويل",
  "/production/new": "إنشاء أمر إنتاج جديد",
  "/production-recipes": "وصفات الإنتاج",
  "/delivery": "مركز التوصيل والشحنات",
  "/delivery/parties": "جهات وشركات التوصيل",
  "/my-deliveries": "توصيلاتي (شاشة المندوب)",
  "/treasury": "الخزينة والمدفوعات",
  "/treasury/transfers": "التحويلات النقدية بين الفروع",
  "/treasury/day-close": "مطابقة إقفال اليوم للنقد",
  "/expenses": "المصروفات اليومية",
  "/expenses/new": "تسجيل مصروف جديد",
  "/expense-categories": "فئات المصروفات",
  "/vouchers": "سندات القبض والصرف",
  "/vouchers/receipt/new": "إنشاء سند قبض جديد",
  "/vouchers/payment/new": "إنشاء سند صرف جديد",
  "/voucher-categories": "فئات السندات",
  "/shifts": "سجل الورديات",
  "/card-account": "حساب البطاقة والبنك",
  "/exchange": "الصيرفة والعملات",
  "/chart-of-accounts": "شجرة الحسابات",
  "/statutory-accounting": "الدليل المحاسبي النظامي",
  "/zakat-sadaqah": "منظومة الزكاة والصدقة",
  "/journal": "سجل القيود اليومية اليدوية",
  "/journal/new": "إنشاء قيد يومية يدوي",
  "/accounting": "المحاسبة والقيود المالية",
  "/assets": "الأصول الثابتة",
  "/assets/new": "إضافة أصل ثابت جديد",
  "/assets/register": "سجل الأصول الثابتة",
  "/assets/custody-report": "تقرير عهد الأصول",
  "/assets/disposal-log": "سجل استبعاد الأصول",
  "/hr": "الموارد البشرية",
  "/hr/employees": "سجل الموظفين",
  "/hr/employees/new": "إضافة موظف جديد",
  "/hr/offboarding": "تصفية خروج الموظف وإخلاء الطرف",
  "/hr/attendance": "الحضور والدوام",
  "/hr/payroll": "مسيّرات الرواتب",
  "/hr/leaves": "الإجازات",
  "/hr/recruitment": "التوظيف والمتقدّمون",
  "/hr/devices": "أجهزة البصمة والحضور",
  "/hr/advances": "سلف الموظفين",
  "/hr/promotions": "الترقيات والتغييرات الوظيفية",
  "/hr/remediation": "المعالجة التصحيحية للموارد البشرية",
  "/reports": "مركز التقارير والكشوفات",
  "/reports/executive": "لوحة المؤشرات التنفيذية",
  "/sales-report": "تقارير المبيعات الموحّدة",
  "/reports/sales-hub": "تقارير المبيعات الموحّدة",
  "/reports/sales-register": "سجل المبيعات المفصّل",
  "/reports/sales-by-dimension": "تقرير المبيعات حسب البُعد",
  "/reports/profitability": "تحليل الربحية الحقيقي",
  "/reports/credit-exposure": "تقرير التعرّض الائتماني للعملاء",
  "/reports/aging-hub": "تقارير أعمار الذمم الموحّدة",
  "/reports/aging-detail": "تفصيل أعمار الذمم",
  "/reports/ar-reminders": "تذكيرات الذمم المدينة الآجلة",
  "/reports/ap-reminders": "متابعة الذمم الدائنة للموردين",
  "/reports/profit-loss": "قائمة الأرباح والخسائر",
  "/reports/general-ledger": "دفتر الأستاذ العام",
  "/reports/trial-balance": "ميزان المراجعة",
  "/reports/balance-sheet": "الميزانية العمومية",
  "/reports/cash-flow": "كشف حركة وسائل الدفع",
  "/reports/purchases": "تقرير المشتريات",
  "/reports/purchase-register": "سجل المشتريات المفصّل",
  "/reports/inventory-valuation": "تقييم المخزون بالتكلفة",
  "/reports/stock-status": "تقرير حالة المخزون وإعادة الطلب",
  "/reports/inventory-ops": "تقارير المخزون التشغيلية",
  "/reports/catalog-anomalies": "تدقيق شذوذ الكتالوج والأسعار",
  "/reports/item-ledger": "بطاقة حركة المنتج",
  "/reports/abc": "تحليل تصنيف المنتجات (ABC)",
  "/reports/treasury": "تقرير ملخّص الخزينة اليومي",
  "/reports/expenses": "تقرير المصروفات",
  "/reports/anomaly-watch": "رقيب الشذوذ المالي والتشغيلي",
  "/reports/offline-sales": "تقرير المبيعات دون اتصال (أوفلاين)",
  "/reports/cash-orphans": "تقرير النقد خارج وردية الكاشير",
  "/reports/cash-remediation": "تشخيص الأرصدة النقدية السالبة التاريخية",
  "/reports/day-close": "مطابقة إقفال اليوم للنقد",
  "/reports/production": "تقرير الإنتاج",
  "/reports/work-orders": "تقرير أوامر الشغل",
  "/reports/whatsapp-hub": "تقارير مركز واتساب",
  "/reports/payroll": "تقرير الرواتب الاستحقاقي",
  "/reports/self-approvals": "تقرير الاعتماد الذاتي للملّاك",
  "/reports/attendance-monthly": "تقرير الحضور الشهري الشامل",
  "/reports/attendance": "تقرير الحضور والانصراف",
  "/reports/leaves": "تقرير أرصدة الإجازات",
  "/reports/hr-changes": "تقرير التغييرات الوظيفية والترقيات",
  "/audit": "سجلّ التدقيق والمراقبة",
  "/closing": "الإقفال والرقابة المالية",
  "/period-lock": "قفل الفترات المحاسبية",
  "/credit-approvals": "موافقات تجاوز الائتمان",
  "/year-end": "إقفال السنة المالية",
  "/wip-report": "تقرير الإنتاج تحت التنفيذ",
  "/reconcile": "تدقيق التوافق المالي والمخزني",
  "/settings": "الإدارة والإعدادات",
  "/settings/integrations": "تكاملات القنوات والربط الخارجي",
  "/company-profile": "بيانات المنشأة والهوية",
  "/kiosk-devices": "إدارة أجهزة قارئ الأسعار",
  "/shelf-qr": "ملصقات QR لأسعار الرفوف",
  "/users": "إدارة المستخدمين",
  "/users/new": "إضافة مستخدم جديد",
  "/roles": "الأدوار والصلاحيات",
  "/roles/new": "إضافة دور مخصّص جديد",
  "/tasks": "إدارة المهام التشغيلية"
};

export const AUDIT_HUB_QUERY_SUBSCREENS: Readonly<Record<string, AuditHubSubscreenSpec>> = {
  "/pos": {
    "param": "mode",
    "values": {
      "RETAIL": "نقطة البيع — كاشير التجزئة",
      "PRINT_SERVICES": "نقطة البيع — كاشير خدمات الطباعة",
      "RECEPTION": "نقطة البيع — محطة استقبال الطلبات"
    }
  },
  "/inventory": {
    "param": "tab",
    "values": {
      "stock": "المخزون والبضاعة — الأرصدة",
      "products": "المخزون والبضاعة — المنتجات",
      "movements": "المخزون والبضاعة — حركات المخزون",
      "transfers": "المخزون والبضاعة — التحويلات بين الفروع",
      "stocktakes": "المخزون والبضاعة — الجرد والتسوية",
      "reorder": "المخزون والبضاعة — إعادة الطلب",
      "backorder": "المخزون والبضاعة — المطلوب توريده",
      "season": "المخزون والبضاعة — تخطيط الموسم",
      "categories": "المخزون والبضاعة — الفئات",
      "barcodes": "المخزون والبضاعة — ملصقات الباركود",
      "price-waves": "المخزون والبضاعة — موجات الأسعار",
      "cost-waves": "المخزون والبضاعة — موجات التكلفة"
    }
  },
  "/treasury": {
    "param": "tab",
    "values": {
      "dashboard": "الخزينة — لوحة الخزينة",
      "custody": "الخزينة — العهدة والتمويل",
      "daily-reconciliation": "الخزينة — المطابقة اليومية",
      "cash-variance": "الخزينة — فروقات النقد",
      "transfers": "الخزينة — تحويلات نقدية",
      "expenses": "الخزينة — المصروفات",
      "expense-categories": "الخزينة — فئات المصروفات",
      "vouchers": "الخزينة — السندات",
      "voucher-categories": "الخزينة — فئات السندات",
      "shifts": "الخزينة — الورديات"
    }
  },
  "/crm": {
    "param": "tab",
    "values": {
      "overview": "العملاء والعمليات — لوحة المتابعة العامة",
      "customers": "العملاء والعمليات — قائمة الزبائن",
      "complaints": "العملاء والعمليات — الشكاوى ورضا الزبائن",
      "followups": "العملاء والعمليات — الملاحظات والمتابعات",
      "contacts": "العملاء والعمليات — دليل أرقام وهواتف الزبائن",
      "inbox": "العملاء والعمليات — التواصل والوارد",
      "quotations": "العملاء والعمليات — عروض الأسعار والمقايسات",
      "pipeline": "العملاء والعمليات — متابعة الصفقات والطلبات",
      "contracts": "العملاء والعمليات — أسعار خاصة وعقود الشركات",
      "campaigns": "العملاء والعمليات — الحملات الإعلانية",
      "broadcasts": "العملاء والعمليات — رسائل الواتساب الجماعية",
      "offers": "العملاء والعمليات — العروض والتخفيضات",
      "coupons": "العملاء والعمليات — الكوبونات وقسائم الهدايا",
      "statement": "العملاء والعمليات — كشف حساب الزبون",
      "collections": "العملاء والعمليات — تذكيرات سداد الديون",
      "aging": "العملاء والعمليات — متابعة الديون المتأخرة",
      "installments": "العملاء والعمليات — الأقساط الشهرية"
    },
    "wings": {
      "overview": "العملاء والعمليات — نظرة عامة",
      "care": "العملاء والعمليات — خدمة ورعاية الزبائن",
      "sales": "العملاء والعمليات — المبيعات وعروض الأسعار",
      "marketing": "العملاء والعمليات — التسويق والكوبونات والولاء",
      "finance": "العملاء والعمليات — الحسابات والديون والتحصيل"
    }
  },
  "/purchases": {
    "param": "tab",
    "values": {
      "orders": "المشتريات — أوامر الشراء",
      "requisitions": "المشتريات — طلبات الشراء",
      "approvals": "المشتريات — الاعتمادات",
      "supplier-payments": "المشتريات — سداد الموردين",
      "charges": "المشتريات — مصاريف الشراء",
      "integrity": "المشتريات — نزاهة المشتريات",
      "goods-receipt-reversals": "المشتريات — عكس الاستلام",
      "supplier-invoice-approvals": "المشتريات — اعتماد فواتير الموردين",
      "control-settings": "المشتريات — ضوابط المشتريات"
    }
  },
  "/work-orders": {
    "param": "tab",
    "values": {
      "queue": "المطبعة والإنتاج — أوامر الشغل",
      "station": "المطبعة والإنتاج — محطة التنفيذ",
      "production": "المطبعة والإنتاج — الإنتاج والتحويل",
      "recipes": "المطبعة والإنتاج — وصفات الإنتاج",
      "print-pricing": "المطبعة والإنتاج — حاسبة التسعير",
      "print-pricing-settings": "المطبعة والإنتاج — إعدادات التسعير"
    }
  },
  "/reception/operations": {
    "param": "tab",
    "values": {
      "orders": "عمليات الاستقبال — طلبات المحطة",
      "invoices": "عمليات الاستقبال — فواتير المبيعات",
      "workflow": "عمليات الاستقبال — التوصيل والمعالجة",
      "handover": "عمليات الاستقبال — التسليم المباشر",
      "drafts": "عمليات الاستقبال — الطلبات المحفوظة"
    }
  },
  "/delivery": {
    "param": "tab",
    "values": {
      "workflow": "مركز التوصيل — التنفيذ بالباركود",
      "followup": "مركز التوصيل — المتابعة والاستثناءات",
      "settlement": "مركز التوصيل — تسوية الجهات",
      "fulfillment": "مركز التوصيل — التجهيز المخزني",
      "more": "مركز التوصيل — إعدادات وجهات التوصيل",
      "parties": "مركز التوصيل — جهات وشركات التوصيل",
      "dispatch": "مركز التوصيل — الإرسال والمتابعة",
      "transit": "مركز التوصيل — الشحنات قيد التوصيل",
      "board": "مركز التوصيل — لوحة المتابعة",
      "settle": "مركز التوصيل — تسوية الجهات",
      "pricing": "مركز التوصيل — تسعير التوصيل",
      "commission-comparison": "مركز التوصيل — مقارنة العمولات",
      "performance": "مركز التوصيل — أداء المناديب",
      "aging": "مركز التوصيل — أعمار ذمم التوصيل"
    }
  },
  "/hr": {
    "param": "tab",
    "values": {
      "employees": "الموارد البشرية — الموظفون",
      "attendance": "الموارد البشرية — الحضور والدوام",
      "payroll": "الموارد البشرية — الرواتب",
      "payroll-legal": "الموارد البشرية — المكوّنات القانونية للرواتب",
      "advances": "الموارد البشرية — سلف الموظفين",
      "commissions": "الموارد البشرية — العمولات والأهداف",
      "commission-runs": "الموارد البشرية — تشغيلات العمولات",
      "commission-targets": "الموارد البشرية — أهداف العمولات",
      "commission-plans": "الموارد البشرية — خطط العمولات",
      "leaves": "الموارد البشرية — الإجازات",
      "promotions": "الموارد البشرية — الترقيات",
      "offboarding": "الموارد البشرية — إخلاء الطرف",
      "recruitment": "الموارد البشرية — التوظيف",
      "devices": "الموارد البشرية — أجهزة البصمة",
      "remediation": "الموارد البشرية — المعالجة التصحيحية"
    }
  },
  "/assets": {
    "param": "tab",
    "values": {
      "dashboard": "الأصول الثابتة — لوحة الأصول",
      "register": "الأصول الثابتة — سجل الأصول",
      "custody": "الأصول الثابتة — تقرير العهد",
      "disposal": "الأصول الثابتة — سجل الاستبعاد"
    }
  },
  "/suppliers": {
    "param": "tab",
    "values": {
      "list": "الموردون — قائمة الموردين",
      "consignment-notes": "الموردون — سندات الأمانة",
      "consignment-settlements": "الموردون — تسويات الأمانة",
      "statement": "الموردون — كشف حساب مورّد",
      "aging": "الموردون — أعمار الذمم الدائنة"
    }
  },
  "/digital-cards": {
    "param": "tab",
    "values": {
      "dashboard": "البطاقات الرقمية — ملخص التشغيل",
      "pricing": "البطاقات الرقمية — الأسعار",
      "review": "البطاقات الرقمية — عمليات تحتاج معالجة",
      "offerings": "البطاقات الرقمية — البطاقات والاشتراكات",
      "providers": "البطاقات الرقمية — المزوّدون",
      "wallets": "البطاقات الرقمية — أرصدة أجهزة المزوّدين"
    }
  },
  "/exchange": {
    "param": "tab",
    "values": {
      "accounts": "الصيرفة — حسابات الصيرفة",
      "operations": "الصيرفة — إيداع وسحب وشراء دولار",
      "settle": "الصيرفة — تسديد مورّد",
      "statement": "الصيرفة — كشف الحساب",
      "reconcile": "الصيرفة — مطابقة الأرصدة"
    }
  },
  "/invoices": {
    "param": "tab",
    "values": {
      "invoices": "المبيعات — فواتير المبيعات",
      "controls": "المبيعات — طلبات العمليات والاعتمادات",
      "report": "المبيعات — تقرير المبيعات"
    }
  },
  "/returns": {
    "param": "tab",
    "values": {
      "sales": "بوابة المرتجعات — مرتجعات المبيعات",
      "purchases": "بوابة المرتجعات — مرتجعات المشتريات"
    }
  },
  "/store-admin": {
    "param": "tab",
    "values": {
      "dashboard": "إدارة المتجر — لوحة المتجر",
      "orders": "إدارة المتجر — الطلبات",
      "categories": "إدارة المتجر — الفئات",
      "catalog": "إدارة المتجر — الكتالوج والعرض",
      "promotions": "إدارة المتجر — العروض والتوصيل المجاني",
      "analytics": "إدارة المتجر — التحليلات",
      "banners": "إدارة المتجر — البنرات",
      "loyalty": "إدارة المتجر — الولاء",
      "notifications": "إدارة المتجر — إشعارات العملاء",
      "reviews": "إدارة المتجر — مراجعات العملاء",
      "quote-requests": "إدارة المتجر — طلبات عروض الأسعار",
      "account-deletions": "إدارة المتجر — طلبات حذف الحساب",
      "settings": "إدارة المتجر — الإعدادات"
    }
  },
  "/reports": {
    "param": "tab",
    "values": {
      "overview": "مركز التقارير — النظرة العامة",
      "commission-board": "مركز التقارير — لوحة الإنجاز",
      "catalog": "مركز التقارير — كل التقارير",
      "tools": "مركز التقارير — أدوات المحاسب"
    }
  },
  "/zakat-sadaqah": {
    "param": "tab",
    "values": {
      "sadaqah": "الزكاة والصدقة — صندوق الصدقة الشهري",
      "zakat": "الزكاة والصدقة — فريضة الزكاة السنوية",
      "ledger": "الزكاة والصدقة — المصارف وسندات الصرف"
    }
  },
  "/closing": {
    "param": "tab",
    "values": {
      "monthly": "الإقفال والرقابة — الإقفال الشهري",
      "reconcile": "الإقفال والرقابة — تدقيق التوافق المالي",
      "credit": "الإقفال والرقابة — موافقات الائتمان",
      "wip": "الإقفال والرقابة — الإنتاج تحت التنفيذ",
      "period": "الإقفال والرقابة — إقفال الفترات",
      "yearend": "الإقفال والرقابة — الإقفال السنوي"
    }
  },
  "/settings": {
    "param": "tab",
    "values": {
      "profile": "الإدارة والإعدادات — بيانات المنشأة",
      "settings": "الإدارة والإعدادات — الإعدادات العامة",
      "branches": "الإدارة والإعدادات — الفروع",
      "integrations": "الإدارة والإعدادات — تكاملات القنوات",
      "users": "الإدارة والإعدادات — المستخدمون",
      "roles": "الإدارة والإعدادات — الأدوار والصلاحيات",
      "devices": "الإدارة والإعدادات — أجهزة قارئ الأسعار",
      "shelf-qr": "الإدارة والإعدادات — ملصقات QR للرفوف",
      "audit": "الإدارة والإعدادات — سجلّ التدقيق",
      "system-health": "الإدارة والإعدادات — صحة النظام",
      "delivery-data-repair": "الإدارة والإعدادات — معالجة بيانات التوصيل"
    }
  }
};

export const AUDIT_DYNAMIC_SCREEN_PATTERNS: readonly AuditDynamicScreenPattern[] = [
  { pattern: "/products/:id/edit", regex: new RegExp("^/products/([^/]+)/edit$"), baseLabelAr: "تعديل منتج", templateAr: "تعديل منتج (#$1)", domainAr: "المخزون والمنتجات" },
  { pattern: "/products/:id", regex: new RegExp("^/products/([^/]+)$"), baseLabelAr: "بطاقة منتج", templateAr: "بطاقة منتج (#$1)", domainAr: "المخزون والمنتجات" },
  { pattern: "/invoices/:id/correct", regex: new RegExp("^/invoices/([^/]+)/correct$"), baseLabelAr: "تصحيح فاتورة مبيعات", templateAr: "تصحيح فاتورة مبيعات (#$1)", domainAr: "المبيعات" },
  { pattern: "/invoices/:id", regex: new RegExp("^/invoices/([^/]+)$"), baseLabelAr: "تفاصيل فاتورة مبيعات", templateAr: "تفاصيل فاتورة مبيعات (#$1)", domainAr: "المبيعات" },
  { pattern: "/quotations/:id/edit", regex: new RegExp("^/quotations/([^/]+)/edit$"), baseLabelAr: "تعديل عرض سعر", templateAr: "تعديل عرض سعر (#$1)", domainAr: "المبيعات والعملاء" },
  { pattern: "/quotations/:id", regex: new RegExp("^/quotations/([^/]+)$"), baseLabelAr: "تفاصيل عرض سعر", templateAr: "تفاصيل عرض سعر (#$1)", domainAr: "المبيعات والعملاء" },
  { pattern: "/customers/:id/edit", regex: new RegExp("^/customers/([^/]+)/edit$"), baseLabelAr: "تعديل بيانات عميل", templateAr: "تعديل بيانات عميل (#$1)", domainAr: "العملاء والتسويق" },
  { pattern: "/customers/:id", regex: new RegExp("^/customers/([^/]+)$"), baseLabelAr: "ملف عميل", templateAr: "ملف عميل (#$1)", domainAr: "العملاء والتسويق" },
  { pattern: "/purchase-returns/:id", regex: new RegExp("^/purchase-returns/([^/]+)$"), baseLabelAr: "تفاصيل مرتجع مشتريات", templateAr: "تفاصيل مرتجع مشتريات (#$1)", domainAr: "المرتجعات" },
  { pattern: "/purchases/:id/receive", regex: new RegExp("^/purchases/([^/]+)/receive$"), baseLabelAr: "استلام أمر شراء", templateAr: "استلام أمر شراء (#$1)", domainAr: "المشتريات" },
  { pattern: "/purchases/:id/edit", regex: new RegExp("^/purchases/([^/]+)/edit$"), baseLabelAr: "تعديل أمر شراء", templateAr: "تعديل أمر شراء (#$1)", domainAr: "المشتريات" },
  { pattern: "/purchases/:id", regex: new RegExp("^/purchases/([^/]+)$"), baseLabelAr: "تفاصيل أمر شراء", templateAr: "تفاصيل أمر شراء (#$1)", domainAr: "المشتريات" },
  { pattern: "/suppliers/:id/edit", regex: new RegExp("^/suppliers/([^/]+)/edit$"), baseLabelAr: "تعديل بيانات مورّد", templateAr: "تعديل بيانات مورّد (#$1)", domainAr: "الموردون" },
  { pattern: "/suppliers/:id", regex: new RegExp("^/suppliers/([^/]+)$"), baseLabelAr: "ملف مورّد", templateAr: "ملف مورّد (#$1)", domainAr: "الموردون" },
  { pattern: "/stocktakes/:id/remaining", regex: new RegExp("^/stocktakes/([^/]+)/remaining$"), baseLabelAr: "المنتجات المتبقية في الجرد", templateAr: "المنتجات المتبقية في الجرد (#$1)", domainAr: "الجرد والمخزون" },
  { pattern: "/stocktakes/:id/review", regex: new RegExp("^/stocktakes/([^/]+)/review$"), baseLabelAr: "مراجعة وتدقيق الجرد", templateAr: "مراجعة وتدقيق الجرد (#$1)", domainAr: "الجرد والمخزون" },
  { pattern: "/stocktakes/:id/report", regex: new RegExp("^/stocktakes/([^/]+)/report$"), baseLabelAr: "محضر وتقرير الجرد", templateAr: "محضر وتقرير الجرد (#$1)", domainAr: "الجرد والمخزون" },
  { pattern: "/stocktakes/:id/sheets", regex: new RegExp("^/stocktakes/([^/]+)/sheets$"), baseLabelAr: "قوائم العدّ الورقية للجرد", templateAr: "قوائم العدّ الورقية للجرد (#$1)", domainAr: "الجرد والمخزون" },
  { pattern: "/stocktakes/:id", regex: new RegExp("^/stocktakes/([^/]+)$"), baseLabelAr: "متابعة جلسة الجرد", templateAr: "متابعة جلسة الجرد (#$1)", domainAr: "الجرد والمخزون" },
  { pattern: "/count/:code", regex: new RegExp("^/count/([^/]+)$"), baseLabelAr: "بوابة العدّ الميداني للجرد", templateAr: "بوابة العدّ الميداني للجرد ($1)", domainAr: "الجرد والمخزون" },
  { pattern: "/my-stocktake/:code", regex: new RegExp("^/my-stocktake/([^/]+)$"), baseLabelAr: "مساحة عمل الجرد المكلّف به", templateAr: "مساحة عمل الجرد المكلّف به ($1)", domainAr: "الجرد والمخزون" },
  { pattern: "/work-orders/:id", regex: new RegExp("^/work-orders/([^/]+)$"), baseLabelAr: "تفاصيل أمر شغل", templateAr: "تفاصيل أمر شغل (#$1)", domainAr: "المطبعة والإنتاج" },
  { pattern: "/production/:id", regex: new RegExp("^/production/([^/]+)$"), baseLabelAr: "تفاصيل مستند إنتاج", templateAr: "تفاصيل مستند إنتاج (#$1)", domainAr: "المطبعة والإنتاج" },
  { pattern: "/assets/:id/edit", regex: new RegExp("^/assets/([^/]+)/edit$"), baseLabelAr: "تعديل أصل ثابت", templateAr: "تعديل أصل ثابت (#$1)", domainAr: "الأصول الثابتة" },
  { pattern: "/assets/:id", regex: new RegExp("^/assets/([^/]+)$"), baseLabelAr: "بطاقة أصل ثابت", templateAr: "بطاقة أصل ثابت (#$1)", domainAr: "الأصول الثابتة" },
  { pattern: "/hr/employees/:id/edit", regex: new RegExp("^/hr/employees/([^/]+)/edit$"), baseLabelAr: "تعديل بيانات موظف", templateAr: "تعديل بيانات موظف (#$1)", domainAr: "الموارد البشرية" },
  { pattern: "/hr/employees/:id", regex: new RegExp("^/hr/employees/([^/]+)$"), baseLabelAr: "بطاقة موظف", templateAr: "بطاقة موظف (#$1)", domainAr: "الموارد البشرية" },
  { pattern: "/hr/payslip/:runId", regex: new RegExp("^/hr/payslip/([^/]+)$"), baseLabelAr: "قسيمة الراتب الإلكترونية", templateAr: "قسيمة الراتب الإلكترونية (مسير #$1)", domainAr: "الموارد البشرية" },
  { pattern: "/users/:id/edit", regex: new RegExp("^/users/([^/]+)/edit$"), baseLabelAr: "تعديل حساب مستخدم", templateAr: "تعديل حساب مستخدم (#$1)", domainAr: "الإدارة" },
  { pattern: "/roles/:id/edit", regex: new RegExp("^/roles/([^/]+)/edit$"), baseLabelAr: "تعديل دور وصلاحيات", templateAr: "تعديل دور وصلاحيات (#$1)", domainAr: "الإدارة" },
  { pattern: "/store/product/:productId", regex: new RegExp("^/store/product/([^/]+)$"), baseLabelAr: "المتجر الإلكتروني — صفحة منتج", templateAr: "المتجر الإلكتروني — صفحة منتج (#$1)", domainAr: "المتجر الإلكتروني" },
  { pattern: "/store/category/:categoryId", regex: new RegExp("^/store/category/([^/]+)$"), baseLabelAr: "المتجر الإلكتروني — قسم منتجات", templateAr: "المتجر الإلكتروني — قسم منتجات (#$1)", domainAr: "المتجر الإلكتروني" },
  { pattern: "/verify/:id", regex: new RegExp("^/verify/([^/]+)$"), baseLabelAr: "بوابة التحقق الرقمي من المستند", templateAr: "بوابة التحقق الرقمي من المستند ($1)", domainAr: "التحقق الرقمي" },
  { pattern: "/s/w/:token", regex: new RegExp("^/s/w/([^/]+)$"), baseLabelAr: "مشاركة سلة/مفضّلة المتجر", templateAr: "مشاركة سلة/مفضّلة المتجر", domainAr: "المتجر الإلكتروني" },
  { pattern: "/tasks/:id", regex: new RegExp("^/tasks/([^/]+)$"), baseLabelAr: "تفاصيل مهمّة تشغيلية", templateAr: "تفاصيل مهمّة تشغيلية (#$1)", domainAr: "التشغيل والمهام" },
];

export const AUDIT_PREFIX_FALLBACK_AR: Readonly<Record<string, string>> = {
  "pos": "نقطة البيع",
  "reception": "محطة الاستقبال",
  "inventory": "المخزون والبضاعة",
  "products": "المنتجات",
  "catalog": "كتالوج المنتجات",
  "stocktakes": "الجرد والتسوية",
  "count": "بوابة العدّ الميداني",
  "my-stocktake": "مهام الجرد",
  "invoices": "فواتير المبيعات",
  "sales": "المبيعات",
  "returns": "بوابة المرتجعات",
  "quotations": "عروض الأسعار",
  "crm": "العملاء والعمليات",
  "customers": "العملاء",
  "purchases": "المشتريات",
  "purchase-returns": "مرتجعات المشتريات",
  "suppliers": "الموردون",
  "gifts": "الهدايا والمجانيات",
  "digital-cards": "البطاقات الرقمية",
  "work-orders": "أوامر الشغل والمطبعة",
  "production": "الإنتاج",
  "delivery": "التوصيل والشحنات",
  "my-deliveries": "توصيلاتي",
  "treasury": "الخزينة والمدفوعات",
  "vouchers": "السندات المالية",
  "expenses": "المصروفات",
  "exchange": "الصيرفة",
  "accounting": "المحاسبة",
  "journal": "القيود اليومية",
  "zakat-sadaqah": "الزكاة والصدقة",
  "assets": "الأصول الثابتة",
  "hr": "الموارد البشرية",
  "reports": "التقارير والكشوفات",
  "closing": "الإقفال والرقابة",
  "settings": "الإدارة والإعدادات",
  "users": "إدارة المستخدمين",
  "roles": "الأدوار والصلاحيات",
  "audit": "سجلّ التدقيق",
  "store": "المتجر الإلكتروني",
  "store-admin": "إدارة المتجر الإلكتروني",
  "legal": "الصفحات القانونية",
  "verify": "التحقق الرقمي من المستندات"
};
