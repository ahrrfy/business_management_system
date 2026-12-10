import type {
  AtomicPermissionDefinition,
  AtomicPermissionKey,
  DomainKey,
  PermissionSensitivity,
  ResourceMetadata,
  StandardActionType,
} from "./atomicPermissions";

const AUTO_STANDARD_ACTIONS = new Set<StandardActionType>([
  "view",
  "create",
  "edit",
  "cancel",
  "print",
  "reprint",
  "export",
  "approve",
]);

interface CompactAtomicPermissionInput {
  key: AtomicPermissionKey;
  legacyModule: string;
  label: string;
  description: string;
  descriptionAr?: string;
  standardAction?: StandardActionType | null;
  sensitivity?: PermissionSensitivity;
  sodGroup?: string;
  isSpecialOperation?: boolean;
}

function perm(input: CompactAtomicPermissionInput): AtomicPermissionDefinition {
  const [domain, resource, action] = input.key.split(".") as [
    DomainKey,
    string,
    string,
  ];
  const resolvedStandardAction =
    input.standardAction === null
      ? undefined
      : input.standardAction !== undefined
        ? input.standardAction
        : AUTO_STANDARD_ACTIONS.has(action as StandardActionType)
          ? (action as StandardActionType)
          : undefined;

  return {
    key: input.key,
    domain,
    resource,
    action,
    ...(resolvedStandardAction !== undefined
      ? { standardAction: resolvedStandardAction }
      : {}),
    label: input.label,
    labelAr: input.label,
    description: input.description,
    descriptionAr: input.descriptionAr ?? input.description,
    sensitivity: input.sensitivity ?? "normal",
    legacyModule: input.legacyModule,
    ...(input.sodGroup !== undefined ? { sodGroup: input.sodGroup } : {}),
    ...(input.isSpecialOperation !== undefined
      ? { isSpecialOperation: input.isSpecialOperation }
      : {}),
  };
}

function res(
  qualifiedKey: string,
  iconName: string,
  label: string,
  description: string,
): [string, ResourceMetadata] {
  const [domain, resource] = qualifiedKey.split(".") as [DomainKey, string];
  return [
    qualifiedKey,
    {
      domain,
      resource,
      label,
      labelAr: label,
      description,
      descriptionAr: description,
      iconName,
    },
  ];
}

export const ENTERPRISE_ATOMIC_DEFINITIONS: AtomicPermissionDefinition[] = [
  // 1. pos.kiosk (أكشاك الخدمة الذاتية)
  perm({ key: "pos.kiosk.view", legacyModule: "pos", label: "استعراض أكشاك الخدمة الذاتية", description: "متابعة حالة واتصال أكشاك الخدمة الذاتية في الفروع" }),
  perm({ key: "pos.kiosk.manage", legacyModule: "pos", standardAction: "edit", sensitivity: "medium", label: "إدارة وتكوين أكشاك الخدمة", description: "ضبط خيارات وقوائم العرض والشاشات التفاعلية للأكشاك" }),
  perm({ key: "pos.kiosk.reboot", legacyModule: "pos", standardAction: "cancel", sensitivity: "high", label: "إعادة تشغيل أو قفل الكشك", description: "إعادة تشغيل جهاز الكشك عن بُعد أو تفعيله وقفله في الصيانة" }),
  perm({ key: "pos.kiosk.reconcile", legacyModule: "pos", standardAction: "edit", sensitivity: "high", isSpecialOperation: true, label: "تسوية ومطابقة عمليات الكشك", description: "مطابقة فواتير وإيصالات الكشك مع الخزينة والمخزون" }),

  // 2. fieldsales.sales_pipeline (مسار وفرص المبيعات)
  perm({ key: "fieldsales.sales_pipeline.view", legacyModule: "sales", label: "استعراض مسار وفرص المبيعات", description: "متابعة مراحل الصفقات التجارية وقيمة خط أنابيب المبيعات" }),
  perm({ key: "fieldsales.sales_pipeline.create", legacyModule: "sales", label: "إضافة فرصة بيعية جديدة", description: "تسجيل صفقة أو فرصة بيع جديدة وتعيين العميل والمسؤول" }),
  perm({ key: "fieldsales.sales_pipeline.edit", legacyModule: "sales", label: "تحديث مرحلة وقيمة الصفقة", description: "نقل الصفقة بين المراحل وتعديل القيمة المتوقعة والاحتمالية" }),
  perm({ key: "fieldsales.sales_pipeline.cancel", legacyModule: "sales", sensitivity: "high", label: "إلغاء أو خسارة الصفقة", description: "إغلاق الصفقة كخاسرة وتوثيق أسباب الخسارة أو الإلغاء" }),
  perm({ key: "fieldsales.sales_pipeline.export", legacyModule: "sales", sensitivity: "high", label: "تصدير تقرير خط أنابيب المبيعات", description: "تصدير بيانات الصفقات ومؤشرات الأداء البيعي إلى إكسل" }),

  // 3. fieldsales.contact (بنك جهات الاتصال 360°)
  perm({ key: "fieldsales.contact.view", legacyModule: "crm", label: "استعراض بنك جهات الاتصال", description: "البحث في جهات الاتصال والشركاء وبطاقة العميل الموحدة 360°" }),
  perm({ key: "fieldsales.contact.create", legacyModule: "crm", label: "إضافة جهة اتصال جديدة", description: "تسجيل بيانات شخص اتصال جديد وربطه بالعميل التجاري" }),
  perm({ key: "fieldsales.contact.edit", legacyModule: "crm", label: "تعديل بيانات جهة الاتصال", description: "تحديث أرقام الهواتف والمناصب والعناوين لجهات الاتصال" }),
  perm({ key: "fieldsales.contact.cancel", legacyModule: "crm", sensitivity: "high", label: "حذف أو أرشفة جهة اتصال", description: "حذف جهة اتصال أو إيقاف ربطها بالمنشأة" }),
  perm({ key: "fieldsales.contact.export", legacyModule: "crm", sensitivity: "high", label: "تصدير دليل جهات الاتصال", description: "تصدير أرقام وعناوين جهات الاتصال المجمعة" }),
  perm({ key: "fieldsales.contact.deduplicate", legacyModule: "crm", standardAction: "edit", sensitivity: "medium", isSpecialOperation: true, label: "كشف وازدواج ودمج جهات الاتصال", description: "فحص وتوحيد السجلات المكررة لجهات الاتصال والعملاء" }),

  // 4. fieldsales.customer_note (سجل متابعات وملاحظات العملاء)
  perm({ key: "fieldsales.customer_note.view", legacyModule: "crm", label: "استعراض ملاحظات وتاريخ العملاء", description: "قراءة الملاحظات والاتصالات السابقة المسجلة على ملف العميل" }),
  perm({ key: "fieldsales.customer_note.create", legacyModule: "crm", label: "تدوين ملاحظة جديدة على العميل", description: "إضافة ملخص مكالمة أو زيارة أو تنبيه إداري على حساب العميل" }),
  perm({ key: "fieldsales.customer_note.edit", legacyModule: "crm", label: "تعديل ملاحظة مسجلة", description: "تحديث نص الملاحظة السابقة وتصحيح تفاصيلها" }),
  perm({ key: "fieldsales.customer_note.cancel", legacyModule: "crm", sensitivity: "medium", label: "حذف ملاحظة من سجل العميل", description: "إزالة ملاحظة مسجلة سابقاً من ملف العميل" }),
  perm({ key: "fieldsales.customer_note.export", legacyModule: "crm", sensitivity: "high", label: "تصدير سجل ملاحظات العملاء", description: "تصدير تقرير تاريخ الاتصالات والملاحظات للعملاء" }),

  // 5. fieldsales.ar_reminder (مطالبات وتنبيهات الذمم المدينة)
  perm({ key: "fieldsales.ar_reminder.view", legacyModule: "collections", label: "استعراض تنبيهات الذمم المدينة", description: "متابعة ديون العملاء المستحقة وجداول المطالبات المالية" }),
  perm({ key: "fieldsales.ar_reminder.create", legacyModule: "collections", label: "إنشاء مطالبة سداد للعميل", description: "تحرير إشعار مطالبة مالية لعميل مدين بمبلغ محدد" }),
  perm({ key: "fieldsales.ar_reminder.edit", legacyModule: "collections", label: "جدولة وتعديل مواعيد المطالبات", description: "تغيير تاريخ الاستحقاق وتحديث شروط اتفاقية السداد" }),
  perm({ key: "fieldsales.ar_reminder.cancel", legacyModule: "collections", sensitivity: "medium", label: "إلغاء أو تعليق مطالبة مالية", description: "إلغاء تذكير مالي أو تعليق إجراءات التحصيل للعميل" }),
  perm({ key: "fieldsales.ar_reminder.send", legacyModule: "collections", standardAction: "create", isSpecialOperation: true, label: "إرسال رسالة تذكير بالدين للعميل", description: "إرسال تنبيه آلي أو يدوي عبر واتساب/SMS بالرصيد المستحق" }),

  // 6. fieldsales.promotion (العروض الترويجية والكوبونات)
  perm({ key: "fieldsales.promotion.view", legacyModule: "campaigns", label: "استعراض العروض والخصومات الترويجية", description: "متابعة العروض النشطة، الخصومات المجمعة، والكوبونات المتاحة" }),
  perm({ key: "fieldsales.promotion.create", legacyModule: "campaigns", sensitivity: "medium", label: "إنشاء عرض ترويجي أو كود خصم", description: "تصميم حملة خصومات أو إصدار أكواد قسائم جديدة" }),
  perm({ key: "fieldsales.promotion.edit", legacyModule: "campaigns", sensitivity: "medium", label: "تعديل شروط ونسب العرض", description: "تعديل فترة سريان العرض، الحد الأدنى للشراء، أو المنتجات المشمولة" }),
  perm({ key: "fieldsales.promotion.cancel", legacyModule: "campaigns", sensitivity: "high", label: "إلغاء أو إيقاف العرض الترويجي", description: "إيقاف سريان كود الخصم أو إلغاء العرض في نقاط البيع فوراً" }),
  perm({ key: "fieldsales.promotion.print", legacyModule: "campaigns", label: "طباعة كوبونات وقسائم العروض", description: "طباعة قسائم التخفيضات والكوبونات التسويقية للعملاء" }),
  perm({ key: "fieldsales.promotion.export", legacyModule: "campaigns", sensitivity: "high", label: "تصدير تقرير استخدام العروض", description: "تصدير إحصائيات استخدام الكوبونات والأثر المالي للخصومات" }),
  perm({ key: "fieldsales.promotion.approve", legacyModule: "campaigns", standardAction: null, sensitivity: "high", isSpecialOperation: true, label: "اعتماد إطلاق العرض الترويجي", description: "الموافقة الرسمية على تفعيل الخصم ونشره في النظام" }),

  // 7. fieldsales.broadcast (البث التسويقي ورسائل الواتساب الجماعية)
  perm({ key: "fieldsales.broadcast.view", legacyModule: "campaigns", label: "استعراض حملات البث التسويقي", description: "متابعة حملات الرسائل الجماعية عبر واتساب ومعدلات الوصول" }),
  perm({ key: "fieldsales.broadcast.create", legacyModule: "campaigns", sensitivity: "medium", label: "إنشاء حملة بث جديدة", description: "صياغة نص الرسالة واختيار الشريحة المستهدفة للعملاء" }),
  perm({ key: "fieldsales.broadcast.edit", legacyModule: "campaigns", sensitivity: "medium", label: "تعديل مسودة وتوقيت البث", description: "تعديل محتوى رسالة البث وجدولة موعد الإرسال" }),
  perm({ key: "fieldsales.broadcast.cancel", legacyModule: "campaigns", sensitivity: "high", label: "إلغاء أو إيقاف حملة البث", description: "إلغاء طابور إرسال الرسائل قبل خروجها للعملاء" }),
  perm({ key: "fieldsales.broadcast.send", legacyModule: "campaigns", standardAction: "create", sensitivity: "high", isSpecialOperation: true, label: "إطلاق وإرسال رسائل البث", description: "البدء الفعلي بإرسال الرسائل الجماعية لحسابات العملاء" }),
  perm({ key: "fieldsales.broadcast.approve", legacyModule: "campaigns", standardAction: null, sensitivity: "high", isSpecialOperation: true, label: "اعتماد موازنة ومحتوى البث", description: "الموافقة الرقابية على الحملة قبل الشروع في الإرسال" }),

  // 8. fieldsales.conversation (صندوق محادثات العملاء الموحد)
  perm({ key: "fieldsales.conversation.view", legacyModule: "crm", label: "استعراض محادثات العملاء الموحدة", description: "قراءة الرسائل الواردة من واتساب وانستغرام والمتجر" }),
  perm({ key: "fieldsales.conversation.reply", legacyModule: "crm", standardAction: "create", label: "الرد على استفسارات ومحادثات العملاء", description: "كتابة وإرسال الردود للعميل من خلال نافذة الشات الموحدة" }),
  perm({ key: "fieldsales.conversation.assign", legacyModule: "crm", standardAction: "edit", label: "إحالة وتعيين المحادثة لموظف", description: "تحويل تذكرة المحادثة لموظف مبيعات أو فني محدد للمتابعة" }),
  perm({ key: "fieldsales.conversation.close", legacyModule: "crm", standardAction: "cancel", label: "إغلاق وأرشفة المحادثة", description: "إنهاء خدمة المحادثة وأرشفتها بعد إتمام طلب العميل" }),
  perm({ key: "fieldsales.conversation.export", legacyModule: "crm", sensitivity: "high", label: "تصدير سجل المحادثة", description: "تصدير النص الكامل لتاريخ المراسلات مع العميل" }),

  // 9. workshop.design_approval (تدقيق واعتماد تصاميم الطباعة)
  // 10. workshop.production (خطوط الإنتاج والطباعة الرقمية والأوفست)
  perm({ key: "workshop.production.view", legacyModule: "workorders", label: "استعراض خطوط ومراحل الإنتاج", description: "متابعة أوامر الإنتاج الجارية وحالة الماكينات والأحمال التشغيلية" }),
  perm({ key: "workshop.production.start_run", legacyModule: "workorders", standardAction: "create", label: "بدء تشغيل أمر إنتاج", description: "إعطاء أمر بدء الطباعة الفعلي على خط الماكينة وتثبيت العداد" }),
  perm({ key: "workshop.production.pause_run", legacyModule: "workorders", standardAction: "edit", label: "إيقاف مؤقت لأمر التشغيل", description: "تعليق الماكينة للصيانة أو تبديل الرول والخامات" }),
  perm({ key: "workshop.production.complete_run", legacyModule: "workorders", standardAction: "edit", sensitivity: "medium", isSpecialOperation: true, label: "إتمام أمر الإنتاج الفني", description: "إثبات انتهاء دورة الطباعة وتسجيل الكميات المطبوعة الجاهزة" }),
  perm({ key: "workshop.production.inspect", legacyModule: "workorders", standardAction: "approve", sensitivity: "medium", isSpecialOperation: true, label: "فحص ومعايرة الجودة للإنتاج", description: "إجراء اختبار الجودة وسحب العينة العشوائية والتوقيع عليها" }),

  // 11. workshop.pricing_engine (حاسبة تسعير الطباعة الرقمية والبارامترية)
  perm({ key: "workshop.pricing_engine.view", legacyModule: "workorders", label: "استعراض حاسبة تسعير الطباعة", description: "استخدام حاسبة التكاليف وحساب أسعار الورق والقص والتجليد" }),
  perm({ key: "workshop.pricing_engine.calculate", legacyModule: "workorders", standardAction: "create", label: "احتساب تكلفة أمر عمل طباعي", description: "تطبيق قواعد التسعير واستخراج تكلفة الإنتاج والسعر المقترح" }),
  perm({ key: "workshop.pricing_engine.edit_formulas", legacyModule: "workorders", standardAction: "edit", sensitivity: "high", label: "تعديل معادلات وبارامترات التسعير", description: "تغيير أسعار الجراماج، تكلفة ضربة الماكينة، وهوامش الربح" }),
  perm({ key: "workshop.pricing_engine.override", legacyModule: "workorders", standardAction: "edit", sensitivity: "critical", isSpecialOperation: true, label: "تجاوز السعر المحتسب تلقائياً", description: "تثبيت سعر استثنائي لأمر الطباعة يتجاوز السعر النظامي للحاسبة" }),

  // 12. workshop.product_studio (استوديو المنتجات ومعالجة الصور)
  perm({ key: "workshop.product_studio.view", legacyModule: "productStudio", label: "استعراض استوديو المنتجات والتصوير", description: "معاينة مكتبة صور المنتجات وخلفيات العرض" }),
  perm({ key: "workshop.product_studio.upload", legacyModule: "productStudio", standardAction: "create", label: "رفع صور وتصاميم المنتجات", description: "رفع لقطات تصوير المنتجات الخام إلى الاستوديو الرقمي" }),
  perm({ key: "workshop.product_studio.edit", legacyModule: "productStudio", label: "معالجة وتعديل أبعاد وخلفيات الصور", description: "إزالة الخلفيات، ضبط الإضاءة، وتحسين ألوان صور المنتجات" }),
  perm({ key: "workshop.product_studio.render", legacyModule: "productStudio", standardAction: "create", isSpecialOperation: true, label: "توليد وتصدير العينات البصرية", description: "توليد موك-أب وعينات العرض المجمعة للمتجر والكتالوج" }),

  // 13. inventory.bundle (البضاعة المركبة والبكجات ووصفات المنتجات)
  perm({ key: "inventory.bundle.view", legacyModule: "products", label: "استعراض المنتجات المركبة والبكجات", description: "معاينة مكونات البكجات والحزم وقوائم مواد التجميع" }),
  perm({ key: "inventory.bundle.create", legacyModule: "products", label: "إنشاء بكج أو منتج مركب جديد", description: "تعريف صنف مجمع وتحديد مكوناته الفرعية وأسعار الحزمة" }),
  perm({ key: "inventory.bundle.edit", legacyModule: "products", label: "تعديل وصفة ومكونات البكج", description: "تغيير كميات أو أصناف المواد الداخلة في تركيب البكج" }),
  perm({ key: "inventory.bundle.cancel", legacyModule: "products", sensitivity: "medium", label: "إلغاء أو تفكيك بكج مركب", description: "إلغاء تجميع البكج وإعادة مكوناته للأرصدة المستقلة" }),
  perm({ key: "inventory.bundle.decompose", legacyModule: "products", standardAction: "edit", sensitivity: "medium", isSpecialOperation: true, label: "فك الحزمة التجميعية يدوياً", description: "إجراء تسوية فك التجميع ونقل الأرصدة إلى المخزن الفردي" }),

  // 14. inventory.price_wave (موجات وتحديثات الأسعار الشاملة)
  perm({ key: "inventory.price_wave.view", legacyModule: "products", label: "استعراض موجات تحديث الأسعار", description: "متابعة سجل وتاريخ التعديلات الشاملة على أسعار المنتجات" }),
  perm({ key: "inventory.price_wave.create", legacyModule: "products", sensitivity: "medium", label: "إنشاء مسودة موجة تسعير جماعية", description: "إعداد تعديل شامل بنسبة مئوية أو قيمة ثابتة على فئة أصناف" }),
  perm({ key: "inventory.price_wave.preview", legacyModule: "products", standardAction: "view", sensitivity: "medium", isSpecialOperation: true, label: "معاينة الأثر المالي لموجة الأسعار", description: "فحص الفروقات قبل الاعتماد ومقارنة هوامش الربح المتوقعة" }),
  perm({ key: "inventory.price_wave.apply", legacyModule: "products", standardAction: "edit", sensitivity: "high", label: "تطبيق موجة الأسعار وتحديث الكتالوج", description: "التطبيق الفعلي للأسعار الجديدة وتحديث نقاط البيع والمستودعات" }),
  perm({ key: "inventory.price_wave.rollback", legacyModule: "products", standardAction: "cancel", sensitivity: "high", label: "التراجع عن موجة أسعار سابقة", description: "استعادة الأسعار السابقة وإلغاء أثر الموجة بالكامل" }),

  // 15. inventory.reservation (حجوزات البضاعة المرنة ومخزون ATP)
  perm({ key: "inventory.reservation.view", legacyModule: "reservations", label: "استعراض حجوزات البضاعة المرنة", description: "متابعة الكميات المحجوزة للعملاء ورصيد البضاعة المتاح للوعد (ATP)" }),
  perm({ key: "inventory.reservation.create", legacyModule: "reservations", label: "حجز كميات بضاعة لعميل", description: "تثبيت حجز كميات محددة لعميل لفترة زمنية محددة دون سحب فعلي" }),
  perm({ key: "inventory.reservation.edit", legacyModule: "reservations", label: "تمديد أو تعديل كمية الحجز", description: "تغيير تاريخ انتهاء الحجز أو تعديل عدد القطع المحجوزة" }),
  perm({ key: "inventory.reservation.cancel", legacyModule: "reservations", sensitivity: "medium", label: "إلغاء حجز البضاعة وإعادتها للبيع", description: "إلغاء وثيقة الحجز وتحرير الكميات فوراً للبيع العام" }),
  perm({ key: "inventory.reservation.release", legacyModule: "reservations", standardAction: "cancel", isSpecialOperation: true, label: "تحويل الحجز لفاتورة بيع فعلية", description: "صرف البضاعة المحجوزة وتوليد فاتورة مبيعات للعميل" }),

  // 16. inventory.shelf_analytics (تحليلات مواقع الرفوف والتخزين)
  perm({ key: "inventory.shelf_analytics.view", legacyModule: "inventory", label: "استعراض خريطة الرفوف والتخزين", description: "معاينة مواقع وأماكن حفظ الأصناف في ممرات ورفوف المستودع" }),
  perm({ key: "inventory.shelf_analytics.map_shelf", legacyModule: "inventory", standardAction: "edit", label: "تعيين وتحديث أماكن الأصناف على الرفوف", description: "ربط الباركود بموقع الرف وإعادة ترتيب أماكن المواد في المستودع" }),
  perm({ key: "inventory.shelf_analytics.optimize", legacyModule: "inventory", standardAction: "edit", sensitivity: "medium", isSpecialOperation: true, label: "تحسين المسارات اللوجستية للمستودع", description: "إعادة توزيع الأصناف السريعة الحركة بالقرب من بوابات الصرف" }),
  perm({ key: "inventory.shelf_analytics.export", legacyModule: "inventory", sensitivity: "high", label: "تصدير خريطة وتوزيعات المستودع", description: "تصدير كشف مواقع التخزين وقوائم التجهيز اللوجستي" }),

  // 17. inventory.storefront (المتجر الإلكتروني وإدارة الكتالوج الرقمي)
  perm({ key: "inventory.storefront.view", legacyModule: "store", label: "استعراض متجر التجزئة الإلكتروني", description: "متابعة المنتجات المعروضة بالمتجر الرقمي والطلبيات عبر الإنترنت" }),
  perm({ key: "inventory.storefront.sync_catalog", legacyModule: "store", standardAction: "create", sensitivity: "medium", label: "مزامنة الأصناف والمخزون مع المتجر", description: "تحديث أرصدة المتجر الإلكتروني تلقائياً من مخزون الفروع" }),
  perm({ key: "inventory.storefront.publish", legacyModule: "store", standardAction: "edit", label: "نشر وتفعيل ظهور المنتج على المتجر", description: "التحكم في إظهار أو إخفاء صنف محدد على واجهة المتجر للجمهور" }),
  perm({ key: "inventory.storefront.edit_prices", legacyModule: "store", standardAction: "edit", sensitivity: "medium", isSpecialOperation: true, label: "تعديل أسعار العرض بالمتجر الإلكتروني", description: "تخصيص أسعار خاصة للبيع عبر المتجر تختلف عن أسعار الفروع" }),
  perm({ key: "inventory.storefront.manage_orders", legacyModule: "store", standardAction: "edit", isSpecialOperation: true, label: "استلام وتجهيز طلبيات المتجر", description: "قبول طلبات الشراء عبر الإنترنت وتحويلها لقسم التجهيز والشحن" }),

  // 18. purchasing.goods_receipt_reversal (عكس وإلغاء أذونات استلام البضاعة)
  perm({ key: "purchasing.goods_receipt_reversal.view", legacyModule: "purchases", label: "استعراض طلبات عكس أذونات الاستلام", description: "متابعة سندات استبعاد البضاعة المرفوضة بعد دخولها المستودع" }),
  perm({ key: "purchasing.goods_receipt_reversal.create", legacyModule: "purchases", sensitivity: "high", sodGroup: "goods_receipt_reversal", label: "إنشاء طلب عكس إذن استلام بضاعة", description: "تحرير مستند عكس استلام وإثبات عيوب الشحنة الموردة" }),
  perm({ key: "purchasing.goods_receipt_reversal.approve", legacyModule: "purchases", sensitivity: "critical", sodGroup: "goods_receipt_reversal", label: "اعتماد عكس الاستلام وإخراج البضاعة", description: "الموافقة الرقابية على خصم الكميات من المخزون وإلغاء التزام المورد" }),

  // 19. purchasing.supplier_invoice_approval (اعتمادات وتدقيق فواتير الموردين)
  perm({ key: "purchasing.supplier_invoice_approval.view", legacyModule: "purchases", label: "استعراض فواتير الموردين قيد الاعتماد", description: "فحص الفواتير المرفوعة للتدقيق المالي قبل الصرف" }),
  perm({ key: "purchasing.supplier_invoice_approval.approve", legacyModule: "purchases", sensitivity: "high", label: "اعتماد فاتورة المورد وإحالتها للصرف", description: "إقرار صحة أسعار وكميات الفاتورة والإذن للمحاسبة بالسداد" }),
  perm({ key: "purchasing.supplier_invoice_approval.reject", legacyModule: "purchases", standardAction: "cancel", sensitivity: "medium", label: "رفض فاتورة المورد وإعادتها للتدقيق", description: "رفض الفاتورة لوجود تباين في الأسعار أو الكميات مع أمر الشراء" }),
  perm({ key: "purchasing.supplier_invoice_approval.audit", legacyModule: "purchases", standardAction: "approve", sensitivity: "medium", isSpecialOperation: true, label: "تدقيق المطابقة الثلاثية التفصيلية", description: "مطابقة كل بند في الفاتورة مع إذن الاستلام وأمر الشراء" }),

  // 20. purchasing.integrity (نزاهة ومطابقة المشتريات الثلاثية)
  perm({ key: "purchasing.integrity.view", legacyModule: "purchases", label: "استعراض تقارير نزاهة المشتريات", description: "كشف حالات عدم التوافق بين أوامر الشراء والاستلامات والفواتير" }),
  perm({ key: "purchasing.integrity.audit_run", legacyModule: "purchases", standardAction: "edit", sensitivity: "high", label: "تشغيل فحص النزاهة التلقائي", description: "إجراء مسح رقابي شامل على مشتريات الفترة لكشف أي اختلال" }),
  perm({ key: "purchasing.integrity.resolve_anomaly", legacyModule: "purchases", standardAction: "approve", sensitivity: "high", label: "تسوية انحراف المشتريات واعتماد الفارق", description: "إجازة الفروقات المقبولة وإغلاق حالة الانحراف الرقابي" }),

  // 21. purchasing.ap_reminder (تنبيهات وجدولة ذمم الموردين)
  // 22. treasury.exchange (الصيرفة ومحافظ العملات دينار/دولار والتسديد الخارجي)
  perm({ key: "treasury.exchange.view", legacyModule: "treasury", label: "استعراض حسابات الصيرفة ومحافظ العملات", description: "متابعة أرصدة الصرافين، المحفظتين بالدينار والدولار، والحوالات" }),
  perm({ key: "treasury.exchange.create", legacyModule: "treasury", sensitivity: "high", label: "تحرير حوالة صيرفة أو تسديد مورد", description: "إرسال دفعة للمورد عبر الصراف وتسجيل عمولة التحويل" }),
  perm({ key: "treasury.exchange.exchange_rate", legacyModule: "treasury", standardAction: "edit", sensitivity: "high", label: "تثبيت وتحديث أسعار الصرف بالسوق", description: "تعديل سعر صرف الدولار مقابل الدينار المعتمد في التحويلات" }),
  perm({ key: "treasury.exchange.settle", legacyModule: "treasury", standardAction: "edit", sensitivity: "high", isSpecialOperation: true, label: "تسوية ومطابقة حساب الصراف", description: "إقفال رصيد الحوالات المعلقة ومطابقة كشف حساب شركة الصرافة" }),
  perm({ key: "treasury.exchange.statement", legacyModule: "treasury", standardAction: "export", sensitivity: "high", label: "استخراج كشف حساب الصيرفة الموحد", description: "تصدير كشف الحركات النقدية والعملات الأجنبية للصيرفة" }),

  // 23. treasury.card_account (حسابات البطاقات وأجهزة POS ومطابقة كشوفات البنك)
  perm({ key: "treasury.card_account.view", legacyModule: "treasury", label: "استعراض حسابات البطاقات وأجهزة الدفع", description: "متابعة مقبوضات بطاقات الدفع الإلكتروني وأجهزة POS البنكية" }),
  perm({ key: "treasury.card_account.import_statement", legacyModule: "treasury", standardAction: "create", sensitivity: "medium", label: "استيراد كشف حساب البنك أو بوابة الدفع", description: "رفع كشف الحساب البنكي بصيغة Excel/CSV للمطابقة الآلية" }),
  perm({ key: "treasury.card_account.match", legacyModule: "treasury", standardAction: "edit", sensitivity: "medium", label: "مطابقة عمليات نقاط البيع مع البنك", description: "ربط إيصالات الدفع بعمليات الإيداع البنكي الفعلية" }),
  perm({ key: "treasury.card_account.reconcile", legacyModule: "treasury", standardAction: "edit", sensitivity: "high", isSpecialOperation: true, label: "تسوية الفروقات البنكية وعمولات الدفع", description: "إثبات خصم عمولات بوابة الدفع وتسوية الفروقات المعلقة" }),
  perm({ key: "treasury.card_account.adjust", legacyModule: "treasury", standardAction: "edit", sensitivity: "high", isSpecialOperation: true, label: "إثبات قيود تسوية أرصدة البنك", description: "تعديل رصيد حساب البطاقات بما يطابق رصيد البنك الرسمي" }),

  // 24. treasury.cash_remediation (تسوية ومعالجة عجز وفروقات النقدية)
  perm({ key: "treasury.cash_remediation.view", legacyModule: "treasury", label: "استعراض سجل فروقات وعجز الصناديق", description: "متابعة حالات العجز أو الزيادة النقدية المحالة للتحقيق والرقابة" }),
  perm({ key: "treasury.cash_remediation.investigate", legacyModule: "treasury", standardAction: "edit", sensitivity: "medium", label: "التحقيق وتوثيق سبب العجز النقدي", description: "تسجيل نتائج مراجعة الكاميرات وإيصالات الصندوق مع الكاشير" }),
  perm({ key: "treasury.cash_remediation.write_off", legacyModule: "treasury", standardAction: "cancel", sensitivity: "critical", label: "شطب وتحميل العجز النقدي", description: "تحميل الفارق المالي على عهدة أمين الصندوق أو شطبه كخسارة تشغيلية" }),
  perm({ key: "treasury.cash_remediation.approve", legacyModule: "treasury", sensitivity: "critical", label: "اعتماد تسوية فروقات الصندوق", description: "الموافقة الرسمية على قيد معالجة وتسوية عجز الصندوق في الدفاتر" }),

  // 25. treasury.installment (مبيعات الأقساط وجداول السداد والتعثر)
  perm({ key: "treasury.installment.view", legacyModule: "sales", label: "استعراض عقود وجداول بيع الأقساط", description: "متابعة عقود البيع بالتقسيط، مواعيد الأقساط، ونسب السداد" }),
  perm({ key: "treasury.installment.create", legacyModule: "sales", sensitivity: "high", label: "تحرير عقد بيع بالتقسيط وجدول السداد", description: "إنشاء خطة تقسيط، تحديد الدفعة الأولى، واحتساب الأقساط الشهرية" }),
  perm({ key: "treasury.installment.edit", legacyModule: "sales", sensitivity: "high", label: "تعديل جدول ومواعيد الأقساط", description: "تغيير تاريخ استحقاق قسط أو دمج وتجزئة الأقساط المتبقية" }),
  perm({ key: "treasury.installment.cancel", legacyModule: "sales", sensitivity: "critical", label: "إلغاء أو فسخ عقد التقسيط", description: "فسخ عقد التقسيط وإعادة البضاعة أو تسوية المديونية بالكامل" }),
  perm({ key: "treasury.installment.print", legacyModule: "sales", label: "طباعة عقود وكمبيالات التقسيط", description: "طباعة عقد التقسيط القانوني وسندات لأمر وجدول الدفعات" }),
  perm({ key: "treasury.installment.collect", legacyModule: "sales", standardAction: "create", isSpecialOperation: true, label: "تحصيل وإثبات سداد القسط الشهري", description: "قبض قيمة القسط، إصدار سند القبض، وتحديث رصيد العقد" }),
  perm({ key: "treasury.installment.reschedule", legacyModule: "sales", standardAction: "edit", sensitivity: "high", isSpecialOperation: true, label: "معالجة التعثر وإعادة الهيكلة الائتمانية", description: "إعادة هيكلة خطة الأقساط للمتعثرين واعتماد التسوية الودية" }),

  // 26. treasury.assets (الأصول الثابتة وحساب الإهلاك السنوي)
  perm({ key: "treasury.assets.view", legacyModule: "assets", label: "استعراض سجل الأصول الثابتة والمعدات", description: "متابعة أصول الشركة (ماكينات الطباعة، أجهزة الكومبيوتر، والمقرات)" }),
  perm({ key: "treasury.assets.create", legacyModule: "assets", sensitivity: "high", label: "إثبات وإضافة أصل ثابت جديد", description: "تسجيل شراء أصل رأسمالي وتحديد قيمة الشراء والعمر الإنتاجي" }),
  perm({ key: "treasury.assets.edit", legacyModule: "assets", sensitivity: "medium", label: "تعديل بيانات الأصل والموقع ومسؤول العهدة", description: "تحديث موقع الماكينة أو تعيين الموظف المسؤول عن العهدة" }),
  perm({ key: "treasury.assets.cancel", legacyModule: "assets", sensitivity: "critical", label: "شطب أو استبعاد أصل ثابت", description: "استبعاد الأصل من سجل الأصول الثابتة وإثبات التخريد" }),
  perm({ key: "treasury.assets.depreciate", legacyModule: "assets", standardAction: "edit", sensitivity: "high", isSpecialOperation: true, label: "احتساب وترحيل قيد الإهلاك الدوري", description: "توليد قيود الإهلاك المحاسبي الشهري والسنوي لمعدات المطبعة" }),
  perm({ key: "treasury.assets.dispose", legacyModule: "assets", standardAction: "cancel", sensitivity: "high", isSpecialOperation: true, label: "بيع الأصل الثابت وإثبات الأرباح/الخسائر", description: "إثبات بيع ماكينة أو أصل مستعمل وتسجيل الأثر المحاسبي في الأرباح" }),

  // 27. treasury.statutory_accounting (شجرة الحسابات العامة ودفتر الأستاذ)
  perm({ key: "treasury.statutory_accounting.view", legacyModule: "treasury", label: "استعراض شجرة الحسابات وميزان المراجعة", description: "معاينة الدليل المحاسبي الشجري، دفتر الأستاذ العام، والأرصدة" }),
  perm({ key: "treasury.statutory_accounting.create_account", legacyModule: "treasury", standardAction: "create", sensitivity: "high", label: "إضافة حساب جديد في شجرة الحسابات", description: "فتح حساب فرعي أو رئيسي جديد تحت الأصول أو الخصوم أو المصاريف" }),
  perm({ key: "treasury.statutory_accounting.edit_account", legacyModule: "treasury", standardAction: "edit", sensitivity: "high", label: "تعديل بيانات وتصنيف الحسابات", description: "تعديل اسم أو رقم الحساب وضبط خصائص الترحيل والتقارير" }),
  perm({ key: "treasury.statutory_accounting.trial_balance", legacyModule: "treasury", standardAction: "export", sensitivity: "high", label: "استخراج وتصدير ميزان المراجعة", description: "توليد ميزان المراجعة بالأرصدة والمجاميع وتصديره للتدقيق" }),
  perm({ key: "treasury.statutory_accounting.income_statement", legacyModule: "treasury", standardAction: "view", sensitivity: "high", isSpecialOperation: true, label: "استخراج قائمة الدخل والأرباح والخسائر", description: "عرض وتصدير تقرير الإيرادات والمصروفات وصافي ربح الفترة" }),
  perm({ key: "treasury.statutory_accounting.balance_sheet", legacyModule: "treasury", standardAction: "view", sensitivity: "high", isSpecialOperation: true, label: "استخراج الميزانية العمومية والمركز المالي", description: "عرض الميزانية العمومية الشاملة وحقوق الملكية والتزامات الشركة" }),
  perm({ key: "treasury.statutory_accounting.export", legacyModule: "treasury", sensitivity: "critical", label: "تصدير الدفاتر والقيود المحاسبية القانونية", description: "تصدير الدفاتر المحاسبية الرسمية وسجل اليومية العامة للمدقق الخارجي" }),

  // 28. treasury.year_end (الإقفال السنوي وترحيل الأرصدة)
  perm({ key: "treasury.year_end.view", legacyModule: "treasury", label: "استعراض جاهزية الإقفال المالي السنوي", description: "فحص قيود التسوية الختامية ومراجعة الأرصدة قبل إقفال السنة المالية" }),
  perm({ key: "treasury.year_end.preview", legacyModule: "treasury", standardAction: "view", sensitivity: "high", isSpecialOperation: true, label: "معاينة قيود ترحيل الأرباح المحتجزة", description: "محاكاة قيد الإقفال السنوي وترحيل نتيجة النشاط لحساب الأرباح" }),
  perm({ key: "treasury.year_end.lock", legacyModule: "treasury", standardAction: "cancel", sensitivity: "critical", label: "تنفيذ الإقفال المالي السنوي وترحيل الأرصدة", description: "قفل السنة المالية نهائياً وتوليد الأرصدة الافتتاحية للسنة الجديدة" }),
  perm({ key: "treasury.year_end.unlock", legacyModule: "treasury", standardAction: "edit", sensitivity: "critical", label: "التراجع الاستثنائي عن الإقفال السنوي", description: "إلغاء قيود الإقفال السنوي وإعادة فتح السنة المالية بعد تدقيق الإدارة" }),

  // 29. delivery.courier (شاشة المندوب الذاتية وتأكيد التسليمات)
  perm({ key: "delivery.courier.view", legacyModule: "courier", label: "استعراض شاشة المندوب الذاتية", description: "دخول المندوب لشاشته الخاصة واستعراض الطرود المسندة إليه للتوصيل" }),
  perm({ key: "delivery.courier.accept", legacyModule: "courier", standardAction: "create", label: "قبول واستلام الطرود من الفرع", description: "مسح باركود الشحنة وتأكيد استلام المندوب للعهدة لبدء التوصيل" }),
  perm({ key: "delivery.courier.confirm_delivery", legacyModule: "courier", standardAction: "edit", label: "تأكيد تسليم الشحنة للعميل وتحصيل المبلغ", description: "إثبات استلام العميل للطلب في موقعه وإغلاق حالة التوصيل" }),
  perm({ key: "delivery.courier.record_failure", legacyModule: "courier", standardAction: "cancel", isSpecialOperation: true, label: "إثبات تعذر التوصيل وذكر السبب", description: "توثيق عدم رد العميل أو رفض الاستلام لجدولة إعادة المحاولة" }),

  // 30. delivery.document_delivery (تسليم الوثائق والمستندات الرسمية)
  perm({ key: "delivery.document_delivery.view", legacyModule: "courier", label: "استعراض سجل تسليم الوثائق والمستندات", description: "متابعة تسليم العقود، الفواتير الضريبية، ومستندات الطباعة الرسمية" }),
  perm({ key: "delivery.document_delivery.dispatch", legacyModule: "courier", standardAction: "create", label: "إرسال وثيقة رسمية مع مندوب", description: "توليد إذن تسليم مستند رسمي وتعيين المندوب المكلف بالتسليم" }),
  perm({ key: "delivery.document_delivery.track", legacyModule: "courier", standardAction: "edit", label: "تتبع حالة ومسار تسليم المستند", description: "متابعة توقيع الاستلام وخط سير المندوب لدى الجهة المستلمة" }),
  perm({ key: "delivery.document_delivery.confirm_receipt", legacyModule: "courier", standardAction: "edit", isSpecialOperation: true, label: "إثبات استلام وتوقيع العميل على المستند", description: "أرشفة صورة التوقيع والختم الرسمي للعميل أو الدائرة الحكومية" }),

  // 31. hr.hr_device (أجهزة البصمة والربط البيومتري)
  perm({ key: "hr.hr_device.view", legacyModule: "hr", label: "استعراض أجهزة البصمة والحضور", description: "متابعة حالة اتصال ومزامنة أجهزة البصمة البيومترية في الفروع" }),
  perm({ key: "hr.hr_device.sync", legacyModule: "hr", standardAction: "create", sensitivity: "medium", label: "سحب ومزامنة حركات البصمة فوراً", description: "سحب سجلات الحضور والانصراف من أجهزة البصمة وتحديث السجلات" }),
  perm({ key: "hr.hr_device.configure", legacyModule: "hr", standardAction: "edit", sensitivity: "high", label: "ضبط إعدادات واتصال أجهزة البصمة", description: "تعديل عناوين IP، منافذ الاتصال، وكلمات سر الاتصال بأجهزة الدوام" }),
  perm({ key: "hr.hr_device.test_connection", legacyModule: "hr", standardAction: "view", isSpecialOperation: true, label: "فحص واختبار اتصال جهاز البصمة", description: "إجراء Ping واختبار استجابة أجهزة الدوام عبر الشبكة" }),

  // 32. hr.recruitment (التوظيف والتقديمات والمقابلات)
  perm({ key: "hr.recruitment.view", legacyModule: "hr", label: "استعراض وظائف وطلبات التوظيف", description: "متابعة شواغر العمل والسير الذاتية المقدمة من المترشحين" }),
  perm({ key: "hr.recruitment.create_job", legacyModule: "hr", standardAction: "create", label: "نشر وإعلان شاغر وظيفي جديد", description: "إنشاء توصيف وظيفي وتحديد متطلبات الخبرة والراتب المتوقع" }),
  perm({ key: "hr.recruitment.review_applicant", legacyModule: "hr", standardAction: "edit", label: "تقييم وتصنيف المتقدمين للوظائف", description: "فرز السير الذاتية، تدوين درجات التقييم، وتحديد القائمة المختصرة" }),
  perm({ key: "hr.recruitment.interview", legacyModule: "hr", standardAction: "edit", isSpecialOperation: true, label: "جدولة وتدوين نتائج المقابلات الشخصية", description: "تنسيق موعد المقابلة وتسجيل ملاحظات اللجنة والموافقة المبدئية" }),
  perm({ key: "hr.recruitment.hire", legacyModule: "hr", standardAction: "create", sensitivity: "high", isSpecialOperation: true, label: "إصدار عرض العمل وإتمام التعيين", description: "الموافقة النهائية على تعيين الموظف وإنشاء سجله الوظيفي" }),

  // 33. hr.announcement (إعلانات وتعاميم الموظفين الداخلية)
  perm({ key: "hr.announcement.view", legacyModule: "announcements", label: "استعراض الإعلانات والتعاميم الداخلية", description: "الاطلاع على التعاميم الإدارية وقرارات الموارد البشرية المنشورة" }),
  perm({ key: "hr.announcement.create", legacyModule: "announcements", label: "صياغة إعلان داخلي جديد", description: "إنشاء تعميم رسمي أو قرار إداري وتحديد الفروع المستهدفة" }),
  perm({ key: "hr.announcement.edit", legacyModule: "announcements", label: "تعديل نص وتصنيف التعميم الداخلي", description: "تحديث صياغة القرار وتعديل صلاحية وتاريخ ظهوره للموظفين" }),
  perm({ key: "hr.announcement.cancel", legacyModule: "announcements", sensitivity: "medium", label: "إلغاء أو أرشفة تعميم داخلي", description: "إلغاء نشر الإعلان أو سحبه من لوحة إعلانات الموظفين" }),
  perm({ key: "hr.announcement.publish", legacyModule: "announcements", standardAction: "create", sensitivity: "medium", isSpecialOperation: true, label: "نشر وتعميم الإعلان على الموظفين", description: "تفعيل ظهور الإعلان وإرسال إشعار فوري لجميع الكوادر" }),
  perm({ key: "hr.announcement.acknowledge", legacyModule: "announcements", standardAction: "edit", isSpecialOperation: true, label: "متابعة إقرارات الموظفين بالاطلاع", description: "استعراض كشف بأسماء الموظفين الذين قرؤوا التعميم ووقعوا عليه إلكترونياً" }),

  // 34. governance.print_audit (تدقيق وتوثيق المطبوعات الرسمية)
  perm({ key: "governance.print_audit.view", legacyModule: "reports", label: "استعراض سجل تدقيق المطبوعات", description: "متابعة وتدقيق كل عملية طباعة أو إعادة طباعة تمت في فروع الشركة" }),
  perm({ key: "governance.print_audit.export", legacyModule: "reports", sensitivity: "high", label: "تصدير سجل رقابة المطبوعات", description: "تصدير تقرير رقابي مفصل للمطبوعات وتكرار الإيصالات" }),
  perm({ key: "governance.print_audit.reprint_approval", legacyModule: "reports", standardAction: "approve", sensitivity: "high", isSpecialOperation: true, label: "اعتماد وإجازة إعادة طباعة مستند رسمي", description: "إعطاء تفويض استثنائي لإعادة طباعة مستند مالي أو أمني حساس" }),

  // 35. governance.self_approval_audit (تدقيق ومتابعة الاعتماد الذاتي التعويضي)
  perm({ key: "governance.self_approval_audit.view", legacyModule: "reports", label: "استعراض تقرير تدقيق الاعتماد الذاتي", description: "متابعة العمليات التي اعتمدها المالك أو المدير لنفسه كضابط تعويضي" }),
  perm({ key: "governance.self_approval_audit.audit_trail", legacyModule: "reports", standardAction: "edit", sensitivity: "medium", label: "فحص وتوثيق التسلسل الرقابي للاعتماد", description: "تدقيق السند والمستندات الداعمة للاعتماد الذاتي وتوثيق الملاحظات" }),
  perm({ key: "governance.self_approval_audit.export", legacyModule: "reports", sensitivity: "high", label: "تصدير تقرير الاعتمادات الذاتية للرقابة", description: "تصدير كشف شامل بالعمليات الذاتية المعتمدة لتدقيق الحوكمة" }),

  // ==========================================================================
  // Comprehensive Granular Operational Transactions across all 10 Domains
  // ==========================================================================
  // --------------------------------------------------------------------------
  // Domain 1: pos (الكاشير ونقاط البيع والمعارض)
  // --------------------------------------------------------------------------
  perm({ key: "pos.invoice.void_line", legacyModule: "sales", standardAction: "cancel", sensitivity: "high", isSpecialOperation: true, label: "إلغاء أو حذف سطر من فاتورة البيع", description: "حذف بند من الفاتورة أثناء عملية البيع قبل الطباعة لمنع التلاعب" }),
  perm({ key: "pos.drawer.open_no_sale", legacyModule: "treasury", standardAction: "approve", sensitivity: "high", isSpecialOperation: true, label: "فتح درج النقد بدون عملية بيع (No Sale)", description: "فتح درج الكاشير لتبديل العملات أو الفحص الرقابي بدون إصدار فاتورة" }),
  perm({ key: "pos.shift.handover", legacyModule: "pos", standardAction: "edit", sensitivity: "medium", isSpecialOperation: true, label: "تسليم واستلام وردية الصندوق", description: "نقل عهدة الكاشير والرصيد النقدي الفعلي بين ورديتين متعاقبتين" }),
  perm({ key: "pos.price.below_cost", legacyModule: "sales", standardAction: "approve", sensitivity: "critical", isSpecialOperation: true, label: "تجاوز البيع بأقل من سعر التكلفة (WAC)", description: "التصريح ببيع الصنف بسعر يقل عن متوسط التكلفة المرجح لغايات التصفية" }),
  perm({ key: "pos.return.cash_refund", legacyModule: "sales", standardAction: "approve", sensitivity: "high", isSpecialOperation: true, label: "صرف استرداد نقدي فوري للمرتجع", description: "رد قيمة البضاعة المرجعة نقداً من درج الكاشير للعميل" }),
  perm({ key: "pos.return.store_credit", legacyModule: "sales", standardAction: "create", isSpecialOperation: true, label: "إصدار رصيد متجر أو قسيمة دائنة لمرتجع", description: "تحويل قيمة المرتجع إلى رصيد دائن أو قسيمة مشتريات للمتجر" }),
  perm({ key: "pos.drawer.cash_in", legacyModule: "treasury", standardAction: "create", sensitivity: "medium", isSpecialOperation: true, label: "إيداع نقدي طارئ في الدرج (تغذية)", description: "إثبات توريد نقدية إضافية لصندوق الكاشير لتوفير الفكة" }),
  perm({ key: "pos.drawer.cash_out", legacyModule: "treasury", standardAction: "cancel", sensitivity: "high", isSpecialOperation: true, label: "سحب نقدي طارئ من الدرج (مصروف فوري)", description: "سحب نقدية من صندوق الكاشير لمصروف نثريات مع توثيق السند" }),
  perm({ key: "pos.hold.park_bill", legacyModule: "sales", standardAction: "create", isSpecialOperation: true, label: "تعليق فاتورة بيع مؤقتاً (Park Bill)", description: "حفظ مسودة الفاتورة الحالية والانتقال لخدمة عميل آخر في الطابور" }),
  perm({ key: "pos.hold.resume_bill", legacyModule: "sales", standardAction: "edit", isSpecialOperation: true, label: "استرجاع فاتورة معلقة واستئناف البيع", description: "إعادة تحميل الفاتورة المعلقة إلى شاشة البيع لإتمام الدفع والطباعة" }),
  perm({ key: "pos.price.view_cost", legacyModule: "sales", standardAction: "view", sensitivity: "high", isSpecialOperation: true, label: "إظهار سعر التكلفة وهوامش الربح للكاشير", description: "عرض تكلفة الشراء وهامش الربح للصنف على شاشة نقطة البيع" }),
  perm({ key: "pos.split.split_bill", legacyModule: "sales", standardAction: "edit", isSpecialOperation: true, label: "تقسيم وتجزئة فاتورة البيع", description: "توزيع بنود الفاتورة على عدة مدفوعات نقدية وإلكترونية أو عملاء متعددين" }),
  perm({ key: "pos.offline.sync", legacyModule: "pos", standardAction: "approve", sensitivity: "medium", isSpecialOperation: true, label: "مزامنة مبيعات الوضع غير المتصل (Offline Sync)", description: "ترحيل الفواتير المخزنة محلياً عند انقطاع الإنترنت إلى السيرفر المركزي" }),
  perm({ key: "pos.offline.emergency_sale", legacyModule: "pos", standardAction: "create", sensitivity: "high", isSpecialOperation: true, label: "تفعيل البيع بوضع الطوارئ دون اتصال", description: "السماح بإصدار فواتير بوضع عدم الاتصال وتخطي الاستعلام المباشر عن الأرصدة" }),

  // --------------------------------------------------------------------------
  // Domain 2: reception (الاستقبال وأوامر الشغل الفنية)
  // --------------------------------------------------------------------------
  perm({ key: "reception.specs.edit", legacyModule: "workorders", sensitivity: "high", isSpecialOperation: true, label: "تعديل المواصفات الفنية بعد بدء التشغيل", description: "تغيير أبعاد أو خامات أو متطلبات العمل الفني بعد دخوله خط الإنتاج" }),
  perm({ key: "reception.deposit.exempt", legacyModule: "workorders", standardAction: "approve", sensitivity: "high", isSpecialOperation: true, label: "الإعفاء من دفع العربون الإلزامي", description: "السماح بالبدء في تنفيذ أمر الشغل دون تحصيل الدفعة المقدمة النظامية" }),
  perm({ key: "reception.proof.bypass", legacyModule: "workorders", standardAction: "approve", sensitivity: "high", isSpecialOperation: true, label: "تجاوز اعتماد البروفة والطباعة المباشرة", description: "تخطي مرحلة إرسال وموافقة العميل على البروفة والتشغيل الفوري تحت مسؤولية الموظف" }),
  perm({ key: "reception.order.rush", legacyModule: "workorders", standardAction: "edit", sensitivity: "medium", isSpecialOperation: true, label: "تصنيف أمر الشغل كطلب مستعجل وفوري (Rush/VIP)", description: "منح الطلب أولوية قصوى على خطوط الإنتاج وتسريع موعد التسليم" }),
  perm({ key: "reception.order.split", legacyModule: "workorders", standardAction: "edit", isSpecialOperation: true, label: "تجزئة أمر الشغل إلى أوامر فرعية", description: "فصل بنود ومراحل الطلب الفني المتعدد إلى بطاقات عمل مستقلة" }),
  perm({ key: "reception.customer.claim_reopen", legacyModule: "workorders", standardAction: "approve", sensitivity: "high", isSpecialOperation: true, label: "إعادة فتح أمر شغل مقفل بناء على شكوى عميل", description: "استئناف معالجة طلب منجز ومقفل لمراجعة عيوب تصنيعية أو عدم مطابقة" }),
  perm({ key: "reception.quote.discount", legacyModule: "crm", standardAction: "edit", sensitivity: "medium", isSpecialOperation: true, label: "منح خصم استثنائي على عرض السعر الفني", description: "تطبيق تخفيض على تكلفة تصميم أو إنتاج خدمات المطبعة للعملاء" }),
  perm({ key: "reception.order.cancel_approved", legacyModule: "workorders", standardAction: "cancel", sensitivity: "critical", isSpecialOperation: true, label: "إلغاء أمر شغل بعد موافقة العميل واعتماده", description: "إيقاف وإلغاء طلب معتمد وتحميل تكاليف الخامات المستهلكة جزئياً" }),

  // --------------------------------------------------------------------------
  // Domain 3: workshop (المطبعة والورش الفنية وخطوط الإنتاج)
  // --------------------------------------------------------------------------
  perm({ key: "workshop.bom.modify_consumption", legacyModule: "workorders", standardAction: "edit", sensitivity: "critical", isSpecialOperation: true, label: "تعديل نسب ومعادلات استهلاك المواد (BOM)", description: "تغيير نسب استهلاك الورق والأحبار والمواد الخام للمنتجات المطبوعة" }),
  perm({ key: "workshop.reprint.authorize", legacyModule: "workorders", standardAction: "approve", sensitivity: "high", isSpecialOperation: true, label: "التصريح بإعادة الطباعة الاستثنائية", description: "إجازة تشغيل أمر إعادة طباعة لتعويض عيوب فنية وصرف خامات بديلة" }),
  perm({ key: "workshop.qc.inspect_pass", legacyModule: "workorders", standardAction: "approve", isSpecialOperation: true, label: "فحص الجودة واعتماد سلامة المنتج النهائي", description: "إجراء الفحص البصري والفني والموافقة على جاهزية المنتج للتسليم" }),
  perm({ key: "workshop.qc.reject", legacyModule: "workorders", standardAction: "cancel", sensitivity: "medium", isSpecialOperation: true, label: "رفض المنتج في فحص الجودة وإعادته للتشغيل", description: "استبعاد المطبوعات غير المطابقة للمواصفات وتوثيق سبب عدم القبول" }),
  perm({ key: "workshop.machine.calibrate", legacyModule: "workorders", standardAction: "edit", sensitivity: "medium", isSpecialOperation: true, label: "معايرة وضبط ماكينات الطباعة والقص", description: "ضبط ألوان الماكينات، معايرة سكاكين القص، وتحديث مقاييس الدقة" }),
  perm({ key: "workshop.machine.log_maintenance", legacyModule: "workorders", standardAction: "create", sensitivity: "medium", isSpecialOperation: true, label: "إثبات صيانة وتوقف طارئ للماكينة", description: "توثيق أعطال الماكينات وإيقاف جدولتها وتحويل الأوامر لخطوط بديلة" }),
  perm({ key: "workshop.production.batch_release", legacyModule: "workorders", standardAction: "approve", isSpecialOperation: true, label: "الإفراج عن دفعة إنتاج مجمعة", description: "اعتماد وتخريج دفعة تصنيع متكاملة من الورشة إلى مرحلة التعبئة والشحن" }),
  perm({ key: "workshop.material.direct_scrap", legacyModule: "inventory", standardAction: "cancel", sensitivity: "high", isSpecialOperation: true, label: "إتلاف مباشر لخامات المطبعة بدون أمر شغل", description: "شطب رولات أو أوراق تالفة بسبب الرطوبة أو سوء التخزين في الورشة" }),
  perm({ key: "workshop.job.assign_operator", legacyModule: "workorders", standardAction: "edit", isSpecialOperation: true, label: "إسناد أو تغيير الفني المشغل للماكينة", description: "تعيين فني الطباعة المسؤول عن تشغيل أمر الإنتاج والمساءلة الفنية" }),
  perm({ key: "workshop.shift.log_meters", legacyModule: "workorders", standardAction: "create", isSpecialOperation: true, label: "تسجيل قراءات عدادات الماكينات بالوردية", description: "إثبات أرقام عدادات النسخ والانطباعات لمطابقتها مع الاستهلاك الفعلي" }),

  // --------------------------------------------------------------------------
  // Domain 4: inventory (المستودعات والمخازن)
  // --------------------------------------------------------------------------
  perm({ key: "inventory.receipt.create", legacyModule: "inventory", isSpecialOperation: true, label: "إنشاء سند استلام مخزني مباشر (GRN)", description: "إثبات دخول بضاعة للمستودع وتوليد سند استلام مخزني وإضافتها للأرصدة" }),
  perm({ key: "inventory.issue.direct", legacyModule: "inventory", standardAction: "create", sensitivity: "medium", isSpecialOperation: true, label: "صرف مخزني مباشر", description: "إخراج بضاعة من المستودع لأغراض تشغيلية أو نماذج تجارية بسند رسمي" }),
  perm({ key: "inventory.issue.internal_use", legacyModule: "inventory", standardAction: "create", isSpecialOperation: true, label: "صرف بضاعة للاستخدام الإداري والداخلي", description: "صرف قرطاسية ومستلزمات مكتبية لأقسام وفروع الشركة وتحميلها كمصروف" }),
  perm({ key: "inventory.count.blind_perform", legacyModule: "inventory", standardAction: "create", sensitivity: "medium", isSpecialOperation: true, label: "إجراء جرد أعمى بدون معرفة الرصيد الدفتري", description: "إلزام أمين المستودع بإدخال الكميات الفعلية دون إظهار الرصيد المسجل بالنظام" }),
  perm({ key: "inventory.cost.view_wac", legacyModule: "inventory", standardAction: "view", sensitivity: "high", isSpecialOperation: true, label: "الاطلاع على متوسط التكلفة المرجح (WAC)", description: "كشف تكلفة المخزون المحاسبية ومتوسطات أسعار الشراء للأصناف" }),
  perm({ key: "inventory.valuation.override", legacyModule: "inventory", standardAction: "approve", sensitivity: "critical", isSpecialOperation: true, label: "تعديل وإعادة تقييم المخزون دفترياً", description: "إعادة تقييم القيمة الدفترية للأصناف وتمرير فروقات تقييم البضاعة محاسبياً" }),
  perm({ key: "inventory.reorder.adjust_threshold", legacyModule: "inventory", standardAction: "edit", sensitivity: "medium", isSpecialOperation: true, label: "تعديل حدود إعادة الطلب والحد الأدنى للمخزون", description: "تحديث مستويات نقطة الطلب والحد الأقصى والأمان لتفادي نفاد البضاعة" }),
  perm({ key: "inventory.item.merge", legacyModule: "inventory", standardAction: "approve", sensitivity: "critical", isSpecialOperation: true, label: "دمج صنفين مكررين في الكتالوج", description: "توحيد صنفين مكررين في بطاقة واحدة ونقل الحركات والأرصدة التاريخية" }),
  perm({ key: "inventory.batch.expire_freeze", legacyModule: "inventory", standardAction: "edit", sensitivity: "high", isSpecialOperation: true, label: "تجميد دفعة بضاعة قاربت على الانتهاء أو غير صالحة", description: "إيقاف بيع أو صرف دفعة معينة من الصنف في نقاط البيع والفروع" }),

  // --------------------------------------------------------------------------
  // Domain 5: purchasing (المشتريات والموردين)
  // --------------------------------------------------------------------------
  // --------------------------------------------------------------------------
  // Domain 6: treasury (الخزينة والمحاسبة والمالية)
  // --------------------------------------------------------------------------
  perm({ key: "treasury.transfer.inter_safe", legacyModule: "treasury", standardAction: "approve", sensitivity: "high", isSpecialOperation: true, label: "تحويل نقدية بين الخزائن والفروع", description: "نقل أموال نقدية من الخزينة الرئيسية إلى خزائن الفروع أو العكس مع المصادقة" }),
  perm({ key: "treasury.bank.deposit", legacyModule: "treasury", standardAction: "create", sensitivity: "high", isSpecialOperation: true, label: "إيداع نقدية في الحساب البنكي", description: "توثيق إخراج نقدية من الصندوق وإيداعها في الحساب المصرفي للشركة" }),
  perm({ key: "treasury.bank.reconcile", legacyModule: "treasury", standardAction: "approve", sensitivity: "high", isSpecialOperation: true, label: "إجراء التسوية والمطابقة البنكية", description: "مطابقة كشوف الحسابات المصرفية مع القيود المسجلة وإثبات الفروقات" }),
  perm({ key: "treasury.expense.approve_unbudgeted", legacyModule: "expenses", standardAction: "approve", sensitivity: "critical", isSpecialOperation: true, label: "اعتماد مصروف خارج الموازنة التقديرية", description: "الموافقة على صرف نفقات استثنائية لم ترد في الخطة المالية السنوية" }),
  perm({ key: "treasury.custody.issue", legacyModule: "treasury", standardAction: "create", sensitivity: "medium", isSpecialOperation: true, label: "صرف عهدة مالية مؤقتة أو مستديمة لموظف", description: "تسليم سلفة نقدية تشغيلية لموظف لتمويل مشتريات أو مصاريف الورشة" }),
  perm({ key: "treasury.custody.settle", legacyModule: "treasury", standardAction: "approve", sensitivity: "medium", isSpecialOperation: true, label: "تصفية وتسوية العهدة المالية للموظف", description: "تدقيق فواتير المصاريف وإقفال عهدة الموظف ورد المتبقي للخزينة" }),
  perm({ key: "treasury.journal.post", legacyModule: "treasury", standardAction: "approve", sensitivity: "critical", isSpecialOperation: true, label: "ترحيل القيود اليومية في دفتر الأستاذ العام", description: "تثبيت وترحيل قيود اليومية النهائية إلى الحسابات الختامية للنظام" }),
  perm({ key: "treasury.period.reopen", legacyModule: "treasury", standardAction: "approve", sensitivity: "critical", isSpecialOperation: true, label: "إعادة فتح فترة محاسبية مقفلة", description: "إلغاء قفل شهر أو سنة مالية مقفلة لإجراء تصحيحات جوهرية" }),
  perm({ key: "treasury.cheque.endorse", legacyModule: "treasury", standardAction: "edit", sensitivity: "high", isSpecialOperation: true, label: "تجيير أو تظهير شيك بنكي", description: "تحويل ملكية شيك مقبوض من عميل إلى مورد لسداد مستحقات" }),
  perm({ key: "treasury.credit_note.issue", legacyModule: "treasury", standardAction: "create", sensitivity: "medium", isSpecialOperation: true, label: "إصدار إشعار دائن محاسبي للعميل", description: "تخفيض مستحقات العميل محاسبياً لخصم تجاري أو تسوية مطالبات" }),
  perm({ key: "treasury.debit_note.issue", legacyModule: "treasury", standardAction: "create", sensitivity: "medium", isSpecialOperation: true, label: "إصدار إشعار مدين محاسبي للمورد", description: "مطالبة المورد بفروقات أسعار أو غرامات توريد وتخفيض رصيده الدائن" }),
  perm({ key: "treasury.write_off.bad_debt", legacyModule: "treasury", standardAction: "approve", sensitivity: "critical", isSpecialOperation: true, label: "شطب الديون المعدومة واعتماد خسارتها", description: "إعدام رصيد عميل متعثر بعد استنفاد إجراءات التحصيل وتوليد قيد الخسارة" }),

  // --------------------------------------------------------------------------
  // Domain 7: fieldsales (المبيعات الميدانية والتسويق وإدارة العملاء)
  // --------------------------------------------------------------------------
  perm({ key: "fieldsales.customer.set_credit_limit", legacyModule: "crm", standardAction: "edit", sensitivity: "high", isSpecialOperation: true, label: "تحديد أو زيادة سقف الائتمان للعميل", description: "تحديد الحد الأقصى لمشتريات العميل بالآجل وتعديل سقفه المالي" }),
  perm({ key: "fieldsales.customer.block_credit", legacyModule: "crm", standardAction: "cancel", sensitivity: "high", isSpecialOperation: true, label: "إيقاف البيع الآجل وحظر العميل ائتمانياً", description: "منع إصدار فواتير بيع بالآجل للعميل لتعثره في السداد أو تجاوز السقف" }),
  perm({ key: "fieldsales.customer.export", legacyModule: "crm", sensitivity: "high", label: "تصدير بيانات وسجلات العملاء وقوائم الاتصال", description: "تنزيل قاعدة بيانات العملاء وأرقام هواتفهم ومعلوماتهم التجارية إلى إكسل" }),
  perm({ key: "fieldsales.quote.convert_to_order", legacyModule: "sales", standardAction: "approve", isSpecialOperation: true, label: "تحويل عرض السعر إلى أمر مبيعات معتمد", description: "إقرار موافقة العميل على عرض السعر وتوليد طلبية مبيعات ملزمة للتنفيذ" }),
  perm({ key: "fieldsales.discount.special_contract", legacyModule: "sales", standardAction: "edit", sensitivity: "high", isSpecialOperation: true, label: "منح خصم تعاقدي خاص لعميل رئيسي (B2B)", description: "تطبيق شروط أسعار وخصومات تفضيلية للمؤسسات والشركات الكبرى" }),
  perm({ key: "fieldsales.commission.calculate", legacyModule: "crm", standardAction: "approve", sensitivity: "medium", isSpecialOperation: true, label: "احتساب وتدقيق عمولات مندوبي المبيعات", description: "مراجعة تقارير مبيعات المناديب والتحصيلات وتوليد استحقاقات العمولات" }),
  perm({ key: "fieldsales.target.assign", legacyModule: "crm", standardAction: "edit", sensitivity: "medium", isSpecialOperation: true, label: "تحديد وتوزيع المستهدفات البيعية الشهرية والربعية", description: "إسناد أهداف المبيعات الرقمية للمناديب والأفرع ومتابعة نسب الإنجاز" }),
  perm({ key: "fieldsales.route.assign_plan", legacyModule: "crm", standardAction: "edit", isSpecialOperation: true, label: "إسناد خطة سير وزيارات جغرافية للمندوب", description: "تخطيط مسارات الزيارات الميدانية للمناديب ومتابعة الجولات اليومية" }),
  perm({ key: "fieldsales.contract.approve_term", legacyModule: "crm", standardAction: "approve", sensitivity: "high", isSpecialOperation: true, label: "اعتماد شروط سداد تفضيلية وتسهيلات ائتمانية للعميل", description: "تمديد مهلة سداد الفواتير الآجلة لعملاء المشاريع إلى 60 أو 90 يوماً" }),

  // --------------------------------------------------------------------------
  // Domain 8: delivery (التوصيل والشحن واللوجستيات)
  // --------------------------------------------------------------------------
  perm({ key: "delivery.parcel.assign_courier", legacyModule: "courier", standardAction: "edit", isSpecialOperation: true, label: "إسناد الطرد أو الشحنة لمندوب التوصيل", description: "ربط الشحنة بسائق معين وتوليد إشعار الاستلام والتسليم للمندوب" }),
  perm({ key: "delivery.cod.collect", legacyModule: "treasury", standardAction: "create", sensitivity: "high", isSpecialOperation: true, label: "تحصيل وتوريد مبالغ الدفع عند الاستلام (COD)", description: "استلام النقدية المحصلة من السائق عن الطرود المسلمة وتوريدها للخزينة" }),
  perm({ key: "delivery.settlement.clear_driver", legacyModule: "courier", standardAction: "approve", sensitivity: "high", isSpecialOperation: true, label: "إجراء المحاسبة وتصفية عهدة المندوب اليومية", description: "مطابقة الطرود المسلمة والراجعة مع النقدية وإبراء ذمة السائق عن اليوم" }),
  perm({ key: "delivery.fee.waive_shipping", legacyModule: "courier", standardAction: "edit", sensitivity: "medium", isSpecialOperation: true, label: "الإعفاء من رسوم الشحن والتوصيل", description: "منح توصيل مجاني للعميل وإلغاء أجور النقل من إجمالي الفاتورة" }),
  perm({ key: "delivery.manifest.generate", legacyModule: "courier", standardAction: "print", isSpecialOperation: true, label: "توليد مانيفتست وبيان شحنات التوصيل", description: "طباعة كشف حمولة الشاحنة أو دراجة التوصيل مع توقيع الاستلام" }),
  perm({ key: "delivery.route.optimize", legacyModule: "courier", standardAction: "edit", isSpecialOperation: true, label: "تخطيط وإعادة ترتيب مسارات التوصيل للمناديب", description: "ترتيب تسلسل محطات التوصيل الجغرافية لتوفير الوقود وسرعة الوصول" }),
  perm({ key: "delivery.failed.reschedule", legacyModule: "courier", standardAction: "edit", isSpecialOperation: true, label: "إعادة جدولة الشحنات المتعثرة وتحديد موعد بديل", description: "تحديد وقت تسليم جديد للشحنات التي تعذر تسليمها لعدم تواجد العميل" }),
  perm({ key: "delivery.damage.compensate", legacyModule: "courier", standardAction: "approve", sensitivity: "high", isSpecialOperation: true, label: "إقرار تعويض العميل عن طرد تالف أو مفقود أثناء التوصيل", description: "اعتماد صرف تعويض مالي أو إعادة تجهيز الطلب مجاناً بسبب أخطاء الشحن" }),
  perm({ key: "delivery.driver.block", legacyModule: "courier", standardAction: "cancel", sensitivity: "high", isSpecialOperation: true, label: "حظر سائق أو مندوب توصيل مؤقتاً", description: "إيقاف إسناد شحنات جديدة لسائق لحين تسوية عهدته النقدية أو حل شكاوى" }),

  // --------------------------------------------------------------------------
  // Domain 9: hr (الموارد البشرية والرواتب)
  // --------------------------------------------------------------------------
  perm({ key: "hr.attendance.pull_logs", legacyModule: "hr", standardAction: "create", isSpecialOperation: true, label: "سحب سجلات الحضور والانصراف من أجهزة البصمة", description: "مزامنة حركات الدخول والخروج من ماكينات البصمة الحيوية إلى قاعدة البيانات" }),
  perm({ key: "hr.attendance.manual_entry", legacyModule: "hr", standardAction: "edit", sensitivity: "medium", isSpecialOperation: true, label: "التعديل أو الإدخال اليدوي لحركات الحضور والانصراف", description: "تسجيل بصمة دوام يدوية للموظف في حالة النسيان أو المهام الخارجية" }),
  perm({ key: "hr.loan.approve", legacyModule: "hr", sensitivity: "high", isSpecialOperation: true, label: "الموافقة على صرف سلفة أو قرض لموظف", description: "اعتماد طلب السلفة وتحديد جدول خصم الأقساط من الراتب الشهري" }),
  perm({ key: "hr.data.view_salaries", legacyModule: "hr", standardAction: "view", sensitivity: "critical", isSpecialOperation: true, label: "الاطلاع على رواتب ومكافآت الموظفين (بيانات حساسة)", description: "كشف الرواتب الأساسية والبدلات والمكافآت الفردية لكوادر الشركة" }),
  perm({ key: "hr.penalty.issue", legacyModule: "hr", standardAction: "cancel", sensitivity: "high", isSpecialOperation: true, label: "إصدار عقوبة أو خصم إداري على موظف", description: "توثيق لفت نظر أو إنذار أو خصم أيام من الراتب بسبب مخالفة لائحة العمل" }),
  perm({ key: "hr.overtime.approve", legacyModule: "hr", sensitivity: "medium", isSpecialOperation: true, label: "اعتماد ساعات العمل الإضافي", description: "الموافقة على ساعات الدوام الإضافية للموظفين واحتساب بدل الساعات الإضافية" }),
  perm({ key: "hr.appraisal.submit", legacyModule: "hr", standardAction: "create", sensitivity: "medium", isSpecialOperation: true, label: "إجراء وتوثيق تقييم الأداء السنوي للموظف", description: "رصد درجات الكفاءة وتقييم الأهداف السنوية للموظف وترقية الدرجات" }),
  perm({ key: "hr.contract.renew", legacyModule: "hr", standardAction: "edit", sensitivity: "high", isSpecialOperation: true, label: "تجديد عقود العمل وتعديل المزايا والدرجات", description: "تمديد مدة العقد وتحديث المسمى الوظيفي وسلم الرواتب والبدلات" }),

  // --------------------------------------------------------------------------
  // Domain 10: governance (الحوكمة والأمان وإدارة النظام)
  // --------------------------------------------------------------------------
  perm({ key: "governance.audit.export_logs", legacyModule: "settings", standardAction: "export", sensitivity: "critical", isSpecialOperation: true, label: "تصدير سجلات التدقيق الأمني والرقابي", description: "تنزيل سجل العمليات والمحاولات الحساسة للمستخدمين بصيغة مشفرة" }),
  perm({ key: "governance.session.terminate_all", legacyModule: "users", standardAction: "cancel", sensitivity: "critical", isSpecialOperation: true, label: "إنهاء كافة الجلسات النشطة لجميع المستخدمين فورياً", description: "تسجيل خروج إجباري لكافة الموظفين وإلغاء صلاحية التوكنات لأسباب أمنية" }),
  perm({ key: "governance.integration.rotate_keys", legacyModule: "settings", standardAction: "edit", sensitivity: "critical", isSpecialOperation: true, label: "تدوير وإعادة توليد مفاتيح واجهات API الخارجية", description: "إلغاء المفاتيح القديمة وتوليد رموز سرية جديدة للربط مع المنصات" }),
  perm({ key: "governance.permission.override_emergency", legacyModule: "settings", standardAction: "approve", sensitivity: "critical", isSpecialOperation: true, label: "تفعيل كسر الحماية الطارئ (Break-Glass Override)", description: "تخطي قيود الصلاحيات مؤقتاً في حالات الطوارئ التشغيلية مع التسجيل الجنائي" }),
  perm({ key: "governance.role.clone", legacyModule: "settings", standardAction: "create", sensitivity: "medium", isSpecialOperation: true, label: "استنساخ قالب دور وظيفي موجود", description: "إنشاء دور جديد بنسخ مصفوفة صلاحيات وسقوف دور سابق للتعديل عليه" }),
  perm({ key: "governance.ip_allowlist.modify", legacyModule: "settings", standardAction: "edit", sensitivity: "critical", isSpecialOperation: true, label: "تعديل القائمة البيضاء لعناوين IP المسموح لها بالدخول", description: "حصر تسجيل الدخول للنظام من شبكات وفروع ومواقع محددة جغرافياً" }),
  perm({ key: "governance.policy.update_security", legacyModule: "settings", standardAction: "edit", sensitivity: "critical", isSpecialOperation: true, label: "تحديث سياسات الأمان وكلمات المرور وانتهاء الجلسة", description: "ضبط متطلبات قوة كلمة المرور، المصادقة الثنائية 2FA، ومدة خمول الجلسة" }),
];

export const ENTERPRISE_RESOURCE_METADATA: Record<string, ResourceMetadata> =
  Object.fromEntries([
  res("pos.kiosk", "Monitor", "أكشاك الخدمة الذاتية", "متابعة، تكوين، تسوية، وإعادة تشغيل أجهزة الخدمة الذاتية للزبائن"),
  res("fieldsales.sales_pipeline", "GitMerge", "مسار وفرص المبيعات", "إدارة ومتابعة مراحل الصفقات التجارية وخط أنابيب المبيعات"),
  res("fieldsales.contact", "Contact", "بنك جهات الاتصال 360°", "دليل موحد لجهات الاتصال، أرقام الشركاء، وكشف الازدواج"),
  res("fieldsales.customer_note", "FileSpreadsheet", "سجل متابعات وملاحظات العملاء", "تدوين ومتابعة الملاحظات والاتصالات السابقة على ملفات العملاء"),
  res("fieldsales.ar_reminder", "BellRing", "مطالبات وتنبيهات الذمم المدينة", "متابعة استحقاق الديون، جدولة المطالبات، وإرسال تنبيهات السداد"),
  res("fieldsales.promotion", "BadgePercent", "العروض الترويجية والكوبونات", "تصميم، اعتماد، نشر، وطباعة أكواد الخصومات والعروض التسويقية"),
  res("fieldsales.broadcast", "Send", "البث التسويقي ورسائل الواتساب", "إدارة وإطلاق حملات الرسائل الجماعية واستهدف شرائح العملاء"),
  res("fieldsales.conversation", "MessageSquare", "صندوق محادثات العملاء الموحد", "متابعة والرد على رسائل العملاء عبر واتساب وانستغرام والمتجر"),
  res("workshop.production", "Factory", "خطوط الإنتاج والتشغيل الطباعي", "بدء وإتمام أوامر التشغيل الصناعي ومتابعة عدادات الماكينات"),
  res("workshop.pricing_engine", "Calculator", "حاسبة تسعير الطباعة الرقمية", "احتساب تكاليف الإنتاج، تسعير الورق والخدمات، وتجاوز الأسعار"),
  res("workshop.product_studio", "Camera", "استوديو المنتجات ومعالجة الصور", "رفع وتحسين ومعالجة صور وتصاميم المنتجات وتوليد العينات"),
  res("inventory.bundle", "Layers", "البضاعة المركبة والبكجات", "إدارة الحزم المجمعة، وصفات المنتجات، وتفكيك وتجميع البكج"),
  res("inventory.price_wave", "TrendingUp", "موجات وتحديثات الأسعار الشاملة", "إعداد وتطبيق والتراجع عن التعديلات الشاملة لأسعار الكتالوج"),
  res("inventory.reservation", "BookmarkCheck", "حجوزات البضاعة ومخزون ATP", "حجز كميات الأصناف للعملاء دون سحب فعلي وإدارتها بمرونة"),
  res("inventory.shelf_analytics", "Grid", "تحليلات مواقع الرفوف والتخزين", "تخطيط ممرات ورفوف المستودع وتحسين المسارات اللوجستية للصرف"),
  res("inventory.storefront", "ShoppingBag", "المتجر الإلكتروني والكتالوج الرقمي", "مزامنة المخزون والأسعار وإدارة الطلبيات على متجر التجزئة الرقمي"),
  res("purchasing.goods_receipt_reversal", "Undo", "عكس وإلغاء أذونات الاستلام", "إنشاء واعتماد إلغاء إذن استلام بضاعة بعد دخولها المستودع"),
  res("purchasing.supplier_invoice_approval", "CheckCheck", "اعتمادات فواتير الموردين", "تدقيق واعتماد أو رفض فواتير المشتريات ومطابقتها قبل السداد"),
  res("purchasing.integrity", "ShieldCheck", "نزاهة ومطابقة المشتريات الثلاثية", "كشف انحرافات الأسعار والكميات بين أوامر الشراء والاستلام والفواتير"),
  res("treasury.exchange", "Coins", "الصيرفة ومحافظ العملات (دينار/دولار)", "تسديدات الموردين عبر الصرافين، أسعار الصرف، والمحافظ الثنائية"),
  res("treasury.card_account", "CreditCard", "حسابات البطاقات ومطابقة البنك", "استيراد كشوف البنك، مطابقة مبيعات أجهزة POS، وتسوية العمولات"),
  res("treasury.cash_remediation", "Scale", "تسوية عجز وفروقات النقدية", "التحقيق في عجز الصناديق والورديات، شطب الفروقات، واعتماد التسوية"),
  res("treasury.installment", "CalendarRange", "مبيعات الأقساط وجداول السداد", "إدارة عقود التقسيط، تحصيل الأقساط الشهرية، ومعالجة التعثر"),
  res("treasury.assets", "Building2", "الأصول الثابتة وحساب الإهلاك", "إثبات الأصول الرأسمالية والماكينات، احتساب الإهلاك، وتخريد وبيع الأصول"),
  res("treasury.statutory_accounting", "BookOpen", "شجرة الحسابات والتقارير القانونية", "دليل الحسابات العام، ميزان المراجعة، قائمة الدخل، والميزانية العمومية"),
  res("treasury.year_end", "Lock", "الإقفال المالي السنوي وترحيل الأرصدة", "تنفيذ إقفال السنة المالية، ترحيل الأرباح المحتجزة، والتراجع الاستثنائي"),
  res("delivery.courier", "Bike", "شاشة المندوب الذاتية «توصيلاتي»", "استلام الطرود من الفرع، تأكيد تسليم الشحنة، وتسجيل تعذر التسليم"),
  res("delivery.document_delivery", "FileCheck", "تسليم الوثائق والمستندات الرسمية", "إرسال وتتبع وتوثيق توقيع العميل على العقود والمستندات الرسمية"),
  res("hr.hr_device", "Fingerprint", "أجهزة البصمة والدوام البيومتري", "مزامنة حركات الدوام، تكوين أجهزة البصمة، وفحص الاتصال بالشبكة"),
  res("hr.recruitment", "UserPlus", "التوظيف والتقديمات والمقابلات", "نشر شواغر الوظائف، فرز السير الذاتية، المقابلات، وإصدار عروض التعيين"),
  res("hr.announcement", "Megaphone", "الإعلانات والتعاميم الداخلية", "صياغة ونشر القرارات الإدارية للموظفين ومتابعة إقرارات الاطلاع"),
  res("governance.print_audit", "FileSearch", "تدقيق وتوثيق المطبوعات الرسمية", "تدقيق سجل طباعة وإعادة طباعة المستندات والفواتير الحساسة"),
  res("governance.self_approval_audit", "ShieldAlert", "تدقيق الاعتماد الذاتي التعويضي", "فحص وتتبع قرارات الاعتماد الذاتي للمالك والمدير للرقابة الإدارية"),
  res("pos.hold", "PauseCircle", "تعليق واسترجاع الفواتير", "تعليق فواتير البيع مؤقتاً في الطابور واسترجاعها لاستكمال البيع"),
  res("pos.split", "Split", "تجزئة وتقسيم الفواتير", "تقسيم وتجزئة فواتير البيع على عدة عملاء أو طرق دفع متعددة"),
  res("pos.offline", "WifiOff", "البيع بوضع عدم الاتصال (Offline)", "تشغيل البيع في وضع الطوارئ دون اتصال ومزامنة الفواتير لاحقاً"),
  res("reception.specs", "Sliders", "المواصفات الفنية لأوامر الشغل", "تعديل المواصفات الفنية والأبعاد والخامات بعد بدء التشغيل"),
  res("workshop.bom", "FileSpreadsheet", "معادلات استهلاك المواد (BOM)", "تعديل نسب ومعادلات استهلاك المواد الخام والورق والأحبار"),
  res("workshop.reprint", "RotateCcw", "إعادة الطباعة الاستثنائية", "التصريح بتشغيل أمر إعادة طباعة لتعويض العيوب وصرف الخامات"),
  res("workshop.qc", "CheckCircle2", "فحص ومراقبة الجودة", "فحص جودة المنتج المطبوع واعتماد تسليمه أو رفضه وإعادته"),
  res("workshop.machine", "Cpu", "ماكينات الطباعة والإنتاج", "الإيقاف الطارئ لخطوط الإنتاج، معايرة الماكينات، وجدولة الصيانة"),
  res("workshop.shift", "Users", "ورديات وفنيو التشغيل", "تعيين المشغلين والفنيين على الماكينات وتدوير الورديات الفنية"),
  res("inventory.receipt", "Download", "أذونات الاستلام المخزني", "إنشاء واعتماد أذونات الاستلام المباشر للبضاعة بالمستودعات"),
  res("inventory.issue", "Upload", "أذونات الصرف المخزني", "إنشاء واعتماد أذونات الصرف المباشر والاستخدام الداخلي للأصناف"),
  res("inventory.count", "FileCheck", "الجرد المخزني الأعمى والتدقيق", "تنفيذ الجرد الأعمى وإعادة العد ومطابقة فروقات الأصناف"),
  res("inventory.cost", "DollarSign", "تكاليف المخزون وسعر WAC", "الاطلاع على التكلفة المرجحة وتفاصيل تقييم المخزون المالي"),
  res("inventory.valuation", "TrendingUp", "إعادة تقييم المخزون", "تجاوز وإعادة تقييم أسعار وتكاليف المخزون المستندية"),
  res("inventory.reorder", "AlertCircle", "حدود الطلب ونقاط التخزين", "تحديث مستويات إعادة الطلب وحدود الأمان التخزينية للأصناف"),
  res("inventory.batch", "Boxes", "تشغيلات وللوتات المخزون", "حجر وفك حجر التشغيلات واللوتات المخزنية ومتابعة الصلاحية"),
  res("treasury.bank", "Landmark", "الحسابات والإيداعات البنكية", "إيداع النقدية بالبنوك، مطابقة الكشوف، وتسوية الفروقات المصرفية"),
  res("treasury.custody", "Wallet", "العهد المالية النقدية", "صرف وتصفية وتسوية العهد النقدية المؤقتة والدائمة للموظفين"),
  res("treasury.journal", "BookOpen", "قيود اليومية العامة", "ترحيل وعكس وتدقيق قيود اليومية العامة في دفتر الأستاذ"),
  res("treasury.cheque", "FileText", "محفظة الشيكات البنكية", "إيداع الشيكات برسم التحصيل ومعالجة الشيكات المرتدة وتسويتها"),
  res("treasury.credit_note", "FileMinus", "الإشعارات الدائنة (Credit Notes)", "إصدار وتطبيق الإشعارات الدائنة على حسابات العملاء"),
  res("treasury.debit_note", "FilePlus2", "الإشعارات المدينة (Debit Notes)", "إصدار وتطبيق الإشعارات المدينة على حسابات الموردين والعملاء"),
  res("treasury.write_off", "Trash2", "شطب الديون المعدومة", "إعدام الديون المتعثرة والمعدومة واعتماد خسائرها محاسبياً"),
  res("fieldsales.discount", "Percent", "خصومات المبيعات الميدانية", "تجاوز شرائح الخصم المصرح بها لمندوبي المبيعات الميدانية"),
  res("fieldsales.commission", "Award", "سجلات وعمولات المناديب", "استعراض عمولات المبيعات الذاتية وعمولات الفريق البيعي"),
  res("fieldsales.target", "Target", "المستهدفات والخطط البيعية", "تحديد ومتابعة مؤشرات الأداء البيعي والأهداف الشهرية للمناديب"),
  res("fieldsales.route", "MapPin", "مسارات وخطط السير الميدانية", "تخطيط مسارات الزيارات وتجاوز التحقق الجغرافي بالـ GPS"),
  res("fieldsales.contract", "FileSignature", "عقود التوريد الميدانية", "صياغة واعتماد شروط عقود التوريد والاتفاقيات مع كبار العملاء"),
  res("delivery.settlement", "Scale", "تصفية عهدة السائقين النقدية", "إخلاء طرف السائقين ومطابقة مبالغ الدفع عند الاستلام المسلمة"),
  res("delivery.fee", "BadgePercent", "رسوم وأجور التوصيل", "الإعفاء وتجاوز رسوم الشحن والتوصيل المقررة للعملاء"),
  res("delivery.manifest", "ClipboardList", "منافست شحن وتوزيع الطرود", "توليد وإقفال منافست الشحنات المجمعة لخطوط التوزيع"),
  res("delivery.route", "Navigation", "تخطيط وتحسين مسارات التوزيع", "تحسين وتوزيع مسارات الشاحنات وسيارات التوصيل الذكية"),
  res("delivery.failed", "AlertTriangle", "الشحنات المتعثرة والراجعة", "حجر الشحنات المتعثرة بمستودع الراجع وإعادة جدولتها للعميل"),
  res("delivery.damage", "FileWarning", "تلفيات ومطالبات الشحن", "توثيق تلفيات الشحنات أثناء النقل وتسجيل مطالبات التعويض"),
  res("delivery.driver", "Car", "ورديات وسيارات التوصيل", "قفل وفتح ورديات وسيارات السائقين في تطبيق التوصيل"),
  res("hr.loan", "Coins", "السلف والقروض الشخصية", "طلب واعتماد قروض وسلف الموظفين وجدولة أقساط الخصم"),
  res("hr.data", "Lock", "بيانات الرواتب السرية", "الاطلاع على سلم الرواتب والبيانات المالية الحساسة للموظفين"),
  res("hr.penalty", "AlertOctagon", "الجزاءات والعقوبات الإدارية", "إصدار وإلغاء الإنذارات الإدارية والخصومات والجزاءات"),
  res("hr.overtime", "Clock", "العمل الإضافي والمكافآت", "طلب واعتماد ساعات العمل الإضافي واحتساب بدلات الدوام"),
  res("hr.appraisal", "Star", "تقييم الأداء الدوري والسنوي", "إجراء واعتماد استمارات تقييم الكفاءة والترقيات للموظفين"),
  res("hr.contract", "FileSignature", "عقود العمل وتجديد التعيين", "تجديد وإنهاء عقود التوظيف والشروط التعاقدية للكوادر"),
  res("governance.session", "Laptop", "جلسات العمل والأجهزة النشطة", "متابعة وإنهاء جلسات المستخدمين الإجباري وإلغاء التوكنات"),
  res("governance.integration", "Key", "واجهات الربط والتكامل (API)", "تدوير وإعادة توليد مفاتيح الربط الخارجي وتصاريح التكامل"),
  res("governance.permission", "ShieldAlert", "كسر وتجاوز الصلاحيات (Override)", "تفعيل كسر الحماية الطارئ (Break-Glass) مع التسجيل الجنائي"),
  res("governance.ip_allowlist", "Globe", "القائمة البيضاء لعناوين IP", "تعديل وحصر تسجيل الدخول من شبكات وفروع وعناوين IP محددة"),
  res("governance.policy", "ShieldCheck", "سياسات الأمان وكلمات المرور", "تحديث معايير كلمات المرور، مدة الجلسات، والمصادقة الثنائية"),
  ]);
