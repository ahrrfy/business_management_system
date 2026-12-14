/**
 * shared/atomicPermissions.ts — شجرة الصلاحيات الذرية الشاملة ومصفوفة الحوكمة التشغيلية.
 *
 * كتالوج مفاتيح الصلاحيات الذرية بصيغة Domain.Resource.Action يغطي كافة قطاعات وأدوار
 * شركة الرؤية العربية (الكاشير، الاستقبال، المطبعة والورش، المستودعات، المشتريات،
 * الخزينة والمالية، المبيعات الميدانية، التوصيل، الموارد البشرية، الإدارة والتدقيق).
 *
 * يتضمن:
 *  ١) تعريفات المجالات والموارد والأفعال الذرية (10 قطاعات، 100+ مفتاح ذري).
 *  ٢) مخططات وأنواع Zod (AtomicPermissionKey, AtomicPermissionsMap, OperationalCaps, SensitiveDataMasking).
 *  ٣) القوالب الافتراضية لكافة الأدوار الـ11 الأساسية + أدوار الكاشير الـ3 للأقسام.
 *  ٤) محرك الحل والاشتقاق الهرمي (Resolution Engine) للسقوف والصلاحيات والبيانات الحساسة.
 *  ٥) مساعدات التوافق الرجعي التام 100% مع الوحدات الـ29 القديمة (FULL / READ / NONE).
 */

import { z } from "zod";
import { ALL_PERMISSION_MODULE_KEYS } from "./permissions";
import { normalizeSearchText } from "./searchNormalize";
import {
  ENTERPRISE_ATOMIC_DEFINITIONS,
  ENTERPRISE_RESOURCE_METADATA,
} from "./atomicPermissionExtensions";

// ============================================================================
// ١. تعريفات القطاعات التشغيلية (Domains) والأفعال المعيارية (Standard Actions)
// ============================================================================

export type DomainKey =
  | "pos"
  | "reception"
  | "workshop"
  | "inventory"
  | "purchasing"
  | "treasury"
  | "fieldsales"
  | "delivery"
  | "hr"
  | "governance";

export const ALL_DOMAINS: DomainKey[] = [
  "pos",
  "reception",
  "workshop",
  "inventory",
  "purchasing",
  "treasury",
  "fieldsales",
  "delivery",
  "hr",
  "governance",
];

export interface DomainMetadata {
  key: DomainKey;
  label: string;
  labelAr?: string;
  description: string;
  descriptionAr?: string;
  iconName: string;
  order: number;
}

function domainMeta(input: {
  key: DomainKey;
  order: number;
  iconName: string;
  label: string;
  description: string;
}): DomainMetadata {
  return {
    key: input.key,
    label: input.label,
    labelAr: input.label,
    description: input.description,
    descriptionAr: input.description,
    iconName: input.iconName,
    order: input.order,
  };
}

export const DOMAIN_METADATA: Record<DomainKey, DomainMetadata> = {
  pos: domainMeta({ key: "pos", order: 1, iconName: "Store", label: "الكاشير ونقاط البيع", description: "إدارة ورديات الصندوق، فواتير المبيعات الفورية، المرتجعات، والبطاقات الرقمية" }),
  reception: domainMeta({ key: "reception", order: 2, iconName: "ClipboardList", label: "الاستقبال وأوامر الشغل", description: "استقبال طلبات العملاء، فتح أوامر الشغل الفنية، العربون، واعتماد البروفات" }),
  workshop: domainMeta({ key: "workshop", order: 3, iconName: "Wrench", label: "المطبعة والورش الفنية", description: "أوامر التشغيل والماكينات، استهلاك المواد الخام، إثبات الهالك، وإعادة الطباعة" }),
  inventory: domainMeta({ key: "inventory", order: 4, iconName: "Boxes", label: "المستودعات والمخازن", description: "أرصدة الأصناف، المناقلات بين الفروع، الجرد الدوري والمفاجئ، وتسوية الفروقات" }),
  purchasing: domainMeta({ key: "purchasing", order: 5, iconName: "ShoppingCart", label: "المشتريات والموردين", description: "سجلات الموردين، أوامر الشراء، أذونات الاستلام المخزني، والمطابقة الثلاثية" }),
  treasury: domainMeta({ key: "treasury", order: 6, iconName: "Landmark", label: "الخزينة والمالية", description: "حركة الخزائن والصناديق، سندات القبض والصرف، المصروفات، والتحويلات النقدية" }),
  fieldsales: domainMeta({ key: "fieldsales", order: 7, iconName: "Briefcase", label: "المبيعات الميدانية", description: "زيارات المناديب، عروض الأسعار التفاوضية، طلبيات الجملة، والعملاء التجاريين" }),
  delivery: domainMeta({ key: "delivery", order: 8, iconName: "Truck", label: "التوصيل واللوجستيات", description: "توزيع الشحنات على المناديب، إثبات التسليم، تحصيل مبالغ COD، وتسوية العجز" }),
  hr: domainMeta({ key: "hr", order: 9, iconName: "Users", label: "الموارد البشرية والرواتب", description: "بيانات الموظفين، الحضور والانصراف، مسير الرواتب، الإجازات، وعمولات المبيعات" }),
  governance: domainMeta({ key: "governance", order: 10, iconName: "ShieldCheck", label: "الإدارة والرقابة والحوكمة", description: "سجلات التدقيق الأمني، إدارة المستخدمين والأدوار، تجاوز السقوف، وإعدادات النظام" }),
};

/**
 * الأفعال المعيارية الثمانية المشتركة (Standard Actions).
 */
export type StandardActionType =
  | "view"
  | "create"
  | "edit"
  | "cancel"
  | "print"
  | "reprint"
  | "export"
  | "approve";

export interface StandardActionMeta {
  key: StandardActionType;
  action: StandardActionType;
  label: string;
  labelAr: string;
  iconName: string;
}

export const STANDARD_ACTIONS: StandardActionMeta[] = [
  { key: "view", action: "view", label: "عرض", labelAr: "عرض", iconName: "Eye" },
  { key: "create", action: "create", label: "إضافة", labelAr: "إضافة", iconName: "PlusCircle" },
  { key: "edit", action: "edit", label: "تعديل", labelAr: "تعديل", iconName: "Edit3" },
  { key: "cancel", action: "cancel", label: "إلغاء / عكس", labelAr: "إلغاء / عكس", iconName: "Ban" },
  { key: "print", action: "print", label: "طباعة", labelAr: "طباعة", iconName: "Printer" },
  { key: "reprint", action: "reprint", label: "إعادة طباعة", labelAr: "إعادة طباعة", iconName: "RotateCcw" },
  { key: "export", action: "export", label: "تصدير", labelAr: "تصدير", iconName: "Download" },
  { key: "approve", action: "approve", label: "اعتماد", labelAr: "اعتماد", iconName: "CheckCircle2" },
];

export type PermissionSensitivity = "normal" | "medium" | "high" | "critical";

// ============================================================================
// ٢. تعريفات المفاتيح الذرية (Atomic Permission Definitions)
// ============================================================================

export type AtomicPermissionKey = string;

export interface AtomicPermissionDefinition {
  key: AtomicPermissionKey;
  domain: DomainKey;
  resource: string;
  action: string;
  standardAction?: StandardActionType;
  label: string;
  labelAr: string;
  description: string;
  descriptionAr: string;
  sensitivity: PermissionSensitivity;
  legacyModule: string;
  sodGroup?: string;
  isSpecialOperation?: boolean;
}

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

const BASE_ATOMIC_PERMISSION_DEFINITIONS: AtomicPermissionDefinition[] = [
  // --------------------------------------------------------------------------
  // 1. pos (الكاشير ونقاط البيع)
  // --------------------------------------------------------------------------
  perm({ key: "pos.shift.open", legacyModule: "pos", standardAction: "create", label: "فتح وردية صندوق جديدة", description: "بدء وردية كاشير وإثبات الرصيد الافتتاحي في درج النقد" }),
  perm({ key: "pos.shift.close", legacyModule: "pos", standardAction: "edit", label: "إغلاق الوردية وإجراء الجرد النقدي", description: "إنهاء الوردية وجرد النقدية وإصدار تقرير Z" }),
  perm({ key: "pos.invoice.create", legacyModule: "sales", label: "إصدار فاتورة بيع نقدية جديدة", description: "إنشاء فاتورة بيع فورية في نقطة البيع وتسجيل المدفوعات" }),
  perm({ key: "pos.invoice.view", legacyModule: "sales", label: "استعراض فواتير نقطة البيع", description: "عرض سجل وتفاصيل فواتير البيع المصدرة في الوردية أو الفرع" }),
  perm({ key: "pos.invoice.reprint", legacyModule: "sales", label: "إعادة طباعة إيصال بيع سابق", description: "طباعة نسخة إضافية من إيصال الفاتورة للعميل" }),
  perm({ key: "pos.invoice.print", legacyModule: "sales", label: "طباعة إيصال البيع الفوري", description: "طباعة إيصال الفاتورة فور إصدارها على الطابعة الحرارية" }),
  perm({ key: "pos.invoice.export", legacyModule: "sales", sensitivity: "medium", label: "تصدير فواتير نقطة البيع", description: "تصدير بيانات فواتير البيع إلى ملفات خارجية" }),
  perm({ key: "pos.invoice.void", legacyModule: "sales", standardAction: "cancel", sensitivity: "critical", label: "إلغاء أو شطب فاتورة بيع", description: "إلغاء فاتورة مبيعات صادرة وعكس أثرها المالي والمخزني بالكامل" }),
  perm({ key: "pos.return.create", legacyModule: "sales", sensitivity: "medium", label: "إصدار مرتجع مبيعات فوري", description: "استلام بضاعة مرتجعة من العميل ورد قيمتها النقدية ضمن السقف المسموح" }),
  perm({ key: "pos.discount.apply", legacyModule: "sales", standardAction: "edit", sensitivity: "medium", label: "تطبيق خصم يدوي على الفاتورة", description: "منح خصم تجاري على مستوى البند أو الفاتورة ضمن السقف الرقمي المحدد" }),
  perm({ key: "pos.price.override", legacyModule: "sales", standardAction: "edit", sensitivity: "critical", label: "تعديل سعر بيع الصنف يدوياً", description: "تجاوز السعر النظامي المحدد للصنف في نقطة البيع" }),
  perm({ key: "pos.drawer.open", legacyModule: "treasury", standardAction: "approve", sensitivity: "high", label: "فتح درج النقد يدوياً بدون عملية بيع", description: "فتح صندوق النقدية لأسباب رقابية أو تنظيمية بدون ربطه بفاتورة بيع" }),
  perm({ key: "pos.digital_card.sell", legacyModule: "digital_cards", standardAction: "create", label: "بيع البطاقات الرقمية والاشتراكات", description: "إصدار وتفعيل أكواد الاشتراكات والبطاقات الرقمية للعملاء" }),

  // --------------------------------------------------------------------------
  // 2. reception (الاستقبال وخدمة العملاء وأوامر الشغل)
  // --------------------------------------------------------------------------
  perm({ key: "reception.order.create", legacyModule: "workorders", label: "تسجيل وتثبيت أمر شغل وطلب طباعة", description: "فتح تذكرة طلب جديدة لأعمال المطبعة والنسخ والتصميم" }),
  perm({ key: "reception.order.view", legacyModule: "workorders", label: "استعراض أوامر الشغل ومتابعة مراحلها", description: "متابعة مسار أوامر الشغل وحالاتها ومواعيد تسليمها" }),
  perm({ key: "reception.order.update", legacyModule: "workorders", standardAction: "edit", label: "تعديل مواصفات وتفاصيل أمر الشغل", description: "تعديل القياسات، الكميات، أو المواد المطلوبة لأمر الشغل قبل التشغيل" }),
  perm({ key: "reception.order.cancel", legacyModule: "workorders", sensitivity: "high", label: "إلغاء أمر شغل قيد التنفيذ", description: "إلغاء طلب الشغل وتسوية العرابين أو المواد المستهلكة" }),
  perm({ key: "reception.order.deliver", legacyModule: "workorders", standardAction: "approve", label: "تسليم المنتج المطبوع للعميل وإقفال الطلب", description: "تسليم البضاعة الجاهزة للعميل وتحصيل المتبقي وإقفال أمر الشغل" }),
  perm({ key: "reception.order.print", legacyModule: "workorders", label: "طباعة كارت وتذكرة أمر الشغل", description: "طباعة بطاقة متابعة أمر الشغل لفرق المطبعة والاستقبال" }),
  perm({ key: "reception.deposit.collect", legacyModule: "treasury", standardAction: "create", label: "استلام وقبض عربون دفعة أولى", description: "تحصيل عربون مالي لأمر الشغل وإثباته كأمانة أو دفعة في الصندوق" }),
  perm({ key: "reception.proof.send", legacyModule: "workorders", standardAction: "create", label: "إرسال بروفة التصميم للعميل للموافقة", description: "رفع وإرسال عينة التصميم للعميل للاعتماد قبل المباشرة بالطباعة" }),
  perm({ key: "reception.proof.approve", legacyModule: "workorders", label: "اعتماد موافقة العميل على بروفة التصميم", description: "إثبات موافقة العميل الصريحة على نموذج الطباعة النهائي" }),
  perm({ key: "reception.quote.create", legacyModule: "crm", label: "إصدار عرض سعر أولي لخدمات الطباعة", description: "توليد عرض أسعار تفصيلي للعميل مع احتساب المواد والتشغيل" }),
  perm({ key: "reception.customer.create", legacyModule: "crm", label: "فتح سجل عميل جديد من شباك الاستقبال", description: "تسجيل بيانات عميل جديد في دليل العملاء الموحد" }),

  // --------------------------------------------------------------------------
  // 3. workshop (المطبعة والورش والتصنيع الفني)
  // --------------------------------------------------------------------------
  perm({ key: "workshop.job.view", legacyModule: "workorders", label: "استعراض قائمة أوامر الطباعة والتشغيل الفني", description: "عرض جدول الأعمال المحولة لخطوط الإنتاج والماكينات" }),
  perm({ key: "workshop.job.start", legacyModule: "workorders", standardAction: "edit", label: "بدء تشغيل ماكينة الطباعة أو التجليد", description: "تحويل أمر الشغل لحالة قيد التنفيذ على خط الإنتاج المحدد" }),
  perm({ key: "workshop.job.complete", legacyModule: "workorders", standardAction: "approve", label: "إنهاء مرحلة فنية (طباعة/سلوفان/قص/تجليد)", description: "توثيق إنجاز مرحلة تصنيع وتحويل القطعة للمرحلة التالية أو للاستقبال" }),
  perm({ key: "workshop.material.consume", legacyModule: "inventory", standardAction: "create", label: "إثبات استهلاك الورق والأحبار والمواد الخام", description: "صرف المواد الخام المستهلكة فعلياً من رصيد ورشة العمل" }),
  perm({ key: "workshop.waste.record", legacyModule: "inventory", standardAction: "create", sensitivity: "medium", label: "إثبات الهالك والتالف الفني أثناء التشغيل", description: "توثيق كميات التالف من الورق أو المواد بسبب أعطال أو تجارب ضبط" }),
  perm({ key: "workshop.rework.request", legacyModule: "workorders", standardAction: "create", sensitivity: "medium", sodGroup: "rework", label: "طلب إعادة طباعة أو تشغيل ناتج عن خطأ فني", description: "رفع طلب إعادة تنفيذ أمر شغل تالف مع بيان السبب ومسؤولية التكلفة" }),
  perm({ key: "workshop.rework.approve", legacyModule: "workorders", sensitivity: "high", sodGroup: "rework", label: "اعتماد إعادة الطباعة وتحميل التكلفة", description: "الموافقة على أمر إعادة التشغيل وصرف المواد البديلة وتحديد المسؤولية" }),
  perm({ key: "workshop.queue.reorder", legacyModule: "workorders", standardAction: "edit", sensitivity: "medium", label: "إعادة ترتيب أولوية طابور أوامر الطباعة", description: "تقديم أو تأخير مواعيد تشغيل أوامر الطباعة على الماكينات" }),

  // --------------------------------------------------------------------------
  // 4. inventory (المستودعات والمخازن والأرصدة والجرد)
  // --------------------------------------------------------------------------
  perm({ key: "inventory.balance.view", legacyModule: "inventory", label: "استعلام أرصدة المخزون المتاحة في الفروع", description: "عرض الكميات المتوفرة والمحجوزة للأصناف في مستودعات الشركة" }),
  perm({ key: "inventory.balance.export", legacyModule: "inventory", sensitivity: "medium", label: "تصدير كشف أرصدة المخزون", description: "تصدير كشف كامل بأرصدة المخزون إلى ملفات Excel أو CSV" }),
  perm({ key: "inventory.item.view", legacyModule: "products", label: "استعراض بطاقة الصنف والمواصفات الفنية", description: "معاينة تفاصيل المنتج، الوحدات، الباركودات، والمواصفات بدون التكلفة" }),
  perm({ key: "inventory.transfer.create", legacyModule: "inventory", label: "إنشاء طلب مناقلة بضاعة بين المستودعات", description: "طلب تحويل كميات محددة من مستودع إلى مستودع أو فرع آخر" }),
  perm({ key: "inventory.transfer.dispatch", legacyModule: "inventory", standardAction: "edit", label: "شحن وإرسال البضاعة المنقولة", description: "إخراج البضاعة من المخزن المصدر وتثبيت وضعها كبضاعة قيد النقل" }),
  perm({ key: "inventory.transfer.receive", legacyModule: "inventory", standardAction: "approve", label: "فحص وتأكيد استلام المناقلة في المخزن الوارد", description: "مطابقة الكميات الواردة وإدخالها في رصيد المستودع المستلم" }),
  perm({ key: "inventory.stocktake.create", legacyModule: "inventory", sodGroup: "stocktake", label: "إنشاء جلسة جرد دوري أو مفاجئ للمخزن", description: "بدء جلسة جرد مخزني وتجميد أو حصر الأصناف الخاضعة للجرد" }),
  perm({ key: "inventory.stocktake.record", legacyModule: "inventory", standardAction: "edit", label: "مسح وإدخال الكميات المجرودة فعلياً", description: "إدخال قراءات الباركود والأعداد الفعلية على أرض الواقع" }),
  perm({ key: "inventory.stocktake.approve", legacyModule: "inventory", sensitivity: "critical", sodGroup: "stocktake", label: "اعتماد نتائج ومحاضر الجرد النهائي", description: "الموافقة الرسمية على نتائج الجرد وحصر الفروقات الإجمالية" }),
  perm({ key: "inventory.adjustment.request", legacyModule: "inventory", standardAction: "create", sensitivity: "medium", sodGroup: "adjustment", label: "طلب تسوية فروقات المخزون (عجز/زيادة)", description: "تقديم مذكرة تسوية لتعديل رصيد صنف بناءً على فحص أو جرد (Maker)" }),
  perm({ key: "inventory.adjustment.approve", legacyModule: "inventory", sensitivity: "critical", sodGroup: "adjustment", label: "اعتماد تسوية الفروقات المخزنية وترحيلها", description: "المصادقة الإدارية وترحيل قيود الفروقات المخزنية إلى النظام (Checker)" }),
  perm({ key: "inventory.scrap.write_off", legacyModule: "inventory", standardAction: "cancel", sensitivity: "critical", label: "إتلاف وشطب بضاعة راكدة أو تالفة", description: "إخراج بضاعة تالفة نهائياً من العهدة وتحميل قيمتها لحساب التلف" }),
  perm({ key: "inventory.barcode.print", legacyModule: "inventory", label: "طباعة وتوليد باركودات الأصناف والرفوف", description: "طباعة ملصقات الباركود والأسعار ولواصق الرفوف على الطابعات المخصصة" }),

  // --------------------------------------------------------------------------
  // 5. purchasing (المشتريات والموردين والمطابقة الثلاثية)
  // --------------------------------------------------------------------------
  // --------------------------------------------------------------------------
  // 6. treasury (الخزينة والمالية والسندات والمصروفات)
  // --------------------------------------------------------------------------
  perm({ key: "treasury.cashbox.view", legacyModule: "treasury", label: "استعراض أرصدة الخزائن والصناديق النقدية", description: "الاطلاع على النقد الفعلي المتوفر في الصناديق الرئيسية وحسابات البنوك" }),
  perm({ key: "treasury.voucher_in.create", legacyModule: "treasury", label: "إصدار سند قبض نقدي أو تحويل بنكي", description: "استلام دفعة من عميل أو إيراد متنوع وإيداعها في الصندوق" }),
  perm({ key: "treasury.voucher_in.cancel", legacyModule: "treasury", sensitivity: "high", label: "إلغاء سند قبض معتمد", description: "إلغاء سند قبض صادر وعكس أثره على رصيد الصندوق وكشف حساب العميل" }),
  perm({ key: "treasury.voucher_out.create", legacyModule: "treasury", sensitivity: "medium", sodGroup: "voucher", label: "إنشاء سند صرف نقدي أو بنكي (Maker)", description: "إعداد سند دفع نقدية أو شيك لمورد أو جهة خارجية ضمن السقف المسموح" }),
  perm({ key: "treasury.voucher_out.approve", legacyModule: "treasury", sensitivity: "high", sodGroup: "voucher", label: "اعتماد سند الصرف وإطلاق النقدية (Checker)", description: "المصادقة الإدارية على صرف السند وخروج النقدية من الخزينة" }),
  perm({ key: "treasury.voucher.print", legacyModule: "treasury", label: "طباعة سند القبض أو الصرف", description: "طباعة إيصال السند الرسمي للأطراف المستلمة أو المسلمة" }),
  perm({ key: "treasury.expense.create", legacyModule: "expenses", sodGroup: "expenses", label: "تسجيل مصروف تشغيلي يومي", description: "إثبات بند نثريات أو وقود أو صيانة طارئة ضمن سقف المصاريف" }),
  perm({ key: "treasury.expense.approve", legacyModule: "expenses", sensitivity: "medium", sodGroup: "expenses", label: "اعتماد المصروف اليومي", description: "الموافقة المحاسبية على صحة وتبرير المصروف التشغيلي وترحيله" }),
  perm({ key: "treasury.transfer.execute", legacyModule: "treasury", standardAction: "approve", sensitivity: "high", label: "تحويل نقد بين الخزائن والحسابات المصرفية", description: "نقل سيولة نقدية بين الصناديق الفرعية أو الإيداع في الحسابات البنكية" }),
  perm({ key: "treasury.shift.reconcile", legacyModule: "treasury", standardAction: "approve", label: "توريد نقدية ورديات الكاشير للخزينة الرئيسية", description: "استلام وتدقيق حصيلة ورديات الكاشير وإيداعها في القاصة المركزية" }),
  perm({ key: "treasury.period.lock", legacyModule: "treasury", standardAction: "approve", sensitivity: "critical", label: "إقفال الشهر المالي أو السنة المحاسبية", description: "إغلاق الفترة المحاسبية ومنع أي تعديل أو إضافة على القيود السابقة" }),
  perm({ key: "treasury.period.unlock", legacyModule: "treasury", standardAction: "approve", sensitivity: "critical", label: "إعادة فتح فترة محاسبية مقفلة", description: "إلغاء قفل الفترة المحاسبية للقيام بتسويات استثنائية (صلاحية سيادية)" }),

  // --------------------------------------------------------------------------
  // 7. fieldsales (المبيعات الميدانية والشركات والتعاقدات)
  // --------------------------------------------------------------------------
  perm({ key: "fieldsales.visit.record", legacyModule: "crm", standardAction: "create", label: "توثيق زيارة عميل ميداني والموقع الجغرافي", description: "تسجيل تقرير الزيارة الميدانية مع الإحداثيات وملاحظات العميل" }),
  perm({ key: "fieldsales.quote.create", legacyModule: "sales", label: "إنشاء عرض سعر مخصص لعميل تجاري أو شركة", description: "إعداد عرض أسعار تفاوضي لصفقة تجارية أو مناقصة" }),
  perm({ key: "fieldsales.quote.discount", legacyModule: "sales", standardAction: "edit", sensitivity: "medium", label: "تطبيق خصم تفاوضي لعميل ميداني", description: "منح نسبة خصم تجارية ضمن السقف المتاح لمندوب المبيعات" }),
  perm({ key: "fieldsales.order.submit", legacyModule: "sales", standardAction: "create", label: "تثبيت طلبية مبيعات خارجية للمستودع", description: "إرسال طلبية مؤكدة من الميدان لتجهيزها وشحنها من المستودع" }),
  perm({ key: "fieldsales.customer.create", legacyModule: "crm", label: "تسجيل عميل تجاري جديد في الميدان", description: "فتح سجل لشركة أو مكتبة جديدة مع تحديد الموقع والسجل التجاري" }),
  perm({ key: "fieldsales.statement.view", legacyModule: "collections", label: "استعراض كشف حساب ورصيد العميل الميداني", description: "الاطلاع على الذمم والديون السابقة وفواتير العميل قبل البيع الآجل" }),
  perm({ key: "fieldsales.price_tier.view", legacyModule: "products", label: "استعراض فئات أسعار الجملة والشركات", description: "معاينة لوائح أسعار الجملة، التوزيع، والجهات الحكومية" }),

  // --------------------------------------------------------------------------
  // 8. delivery (اللوجستيات والتوصيل وتحصيل الـCOD)
  // --------------------------------------------------------------------------
  perm({ key: "delivery.dispatch.create", legacyModule: "courier", label: "ترحيل وتوزيع الطرود على المناديب", description: "إسناد الشحنات والطرود لمناديب التوصيل حسب المناطق وخطوط السير" }),
  perm({ key: "delivery.parcel.view", legacyModule: "courier", label: "متابعة شحنات وطرود التوصيل الحالية", description: "متابعة مسار الطرود، حالة التوصيل، وتحديثات المستلمين" }),
  perm({ key: "delivery.proof.confirm", legacyModule: "courier", standardAction: "approve", label: "تسجيل نجاح تسليم الطلب للعميل", description: "توثيق استلام العميل للطلب وإثبات توقيعه أو رمز التسليم" }),
  perm({ key: "delivery.proof.partial", legacyModule: "courier", standardAction: "edit", sensitivity: "medium", label: "تسجيل تسليم جزئي وإعادة بنود مرتجعة", description: "تسليم جزء من الطلبية وإرجاع البنود المتبقية لمخزن الإرجاع" }),
  perm({ key: "delivery.failure.record", legacyModule: "courier", standardAction: "cancel", label: "توثيق تعذر التسليم وسبب الإرجاع", description: "إثبات عدم التمكن من التسليم (رفض العميل، عنوان خاطئ، إغلاق)" }),
  perm({ key: "delivery.cod.settle", legacyModule: "treasury", standardAction: "approve", label: "استلام وتوريد مبالغ الـCOD من المندوب", description: "استلام مبالغ الدفع عند الاستلام من المندوب وإيداعها في الصندوق" }),
  perm({ key: "delivery.shortfall.assign", legacyModule: "collections", standardAction: "create", sensitivity: "medium", label: "تقييد عجز التحصيل كذمة على المندوب", description: "إثبات نقص التحصيل أو فقدان البضاعة كذمة مالية مستحقة على المندوب" }),
  perm({ key: "delivery.shortfall.write_off", legacyModule: "treasury", standardAction: "cancel", sensitivity: "critical", label: "شطب أو إعفاء عجز مالي لمندوب", description: "إسقاط الذمة المالية أو العجز الناتج عن قوة قاهرة بموافقة الإدارة" }),

  // --------------------------------------------------------------------------
  // 9. hr (الموارد البشرية والرواتب والدوام والعمولات)
  // --------------------------------------------------------------------------
  perm({ key: "hr.employee.view", legacyModule: "hr", label: "استعراض قائمة الموظفين والملفات الشخصية", description: "الاطلاع على الهيكل الوظيفي، بيانات الاتصال، وسجلات العمل" }),
  perm({ key: "hr.employee.manage", legacyModule: "hr", standardAction: "edit", sensitivity: "medium", label: "إضافة وتعديل بيانات الموظفين والعقود", description: "تعديل العقود، الرواتب الأساسية، البدلات، والمسميات الوظيفية" }),
  perm({ key: "hr.attendance.record", legacyModule: "hr", standardAction: "create", label: "تسجيل الحضور والانصراف والبصمات", description: "تسجيل أوقات الحضور اليومي والانصراف اليدوي أو الآلي" }),
  perm({ key: "hr.attendance.adjust", legacyModule: "hr", standardAction: "edit", sensitivity: "medium", label: "تعديل ساعات الدوام وتبرير التأخير والغياب", description: "تصحيح سجلات الحضور وإضافة أذونات المغادرة أو العمل الإضافي" }),
  perm({ key: "hr.leave.approve", legacyModule: "hr", label: "اعتماد الإجازات والمغادرات الإدارية", description: "الموافقة الرسمية على طلبات الإجازات السنوية والمرضية والاضطرارية" }),
  perm({ key: "hr.payroll.compute", legacyModule: "hr", standardAction: "create", sensitivity: "medium", sodGroup: "payroll", label: "احتساب مسير الرواتب والاستحقاقات والخصميات", description: "توليد مسير الرواتب الشهري واحتساب ساعات الدوام والخصومات (Maker)" }),
  perm({ key: "hr.payroll.approve", legacyModule: "hr", sensitivity: "high", sodGroup: "payroll", label: "اعتماد مسير الرواتب الشهري النهائي", description: "المصادقة الإدارية العليا على جدول الرواتب وصافي المستحقات (Checker)" }),
  perm({ key: "hr.payroll.disburse", legacyModule: "treasury", standardAction: "approve", sensitivity: "critical", label: "صرف الرواتب وتوليد قيودها المحاسبية", description: "تحويل الرواتب لحسابات الموظفين وإطلاق قيود الصرف المحاسبية" }),
  perm({ key: "hr.commission.compute", legacyModule: "commissions", standardAction: "create", sodGroup: "commissions", label: "احتساب عمولات البائعين والمناديب", description: "حساب العمولات والمكافآت الشهرية بناءً على الأهداف المحققة (Maker)" }),
  perm({ key: "hr.commission.approve", legacyModule: "commissions", sensitivity: "high", sodGroup: "commissions", label: "اعتماد صرف عمولات المبيعات", description: "المصادقة على صرف العمولات وإضافتها لمسير الرواتب (Checker)" }),

  // --------------------------------------------------------------------------
  // 10. governance (الإدارة العامة والتدقيق الأمني والسياسات الحاكمة)
  // --------------------------------------------------------------------------
  perm({ key: "governance.audit.view", legacyModule: "settings", label: "استعراض سجل الرقابة والتدقيق الأمني الشامل", description: "الاطلاع على سجل الأحداث وحركات النظام وتتبع الفاعلين بالتاريخ والساعة" }),
  perm({ key: "governance.audit.export", legacyModule: "settings", sensitivity: "critical", label: "تصدير سجلات التدقيق والعمليات", description: "استخراج ملفات سجل التدقيق للجهات الرقابية والمراجعين الخارجيين" }),
  perm({ key: "governance.user.manage", legacyModule: "users", standardAction: "edit", sensitivity: "high", label: "إدارة الحسابات (إضافة، تعديل، تجميد)", description: "إنشاء مستخدمين جدد، تغيير حالتهم، وربطهم بالفروع والأدوار" }),
  perm({ key: "governance.user.reset_security", legacyModule: "users", standardAction: "edit", sensitivity: "high", label: "تصفير كلمات المرور أو إلغاء 2FA", description: "إعادة ضبط بيانات الدخول وتصفير مفاتيح المصادقة الثنائية للمستخدمين" }),
  perm({ key: "governance.role.manage", legacyModule: "users", standardAction: "edit", sensitivity: "critical", label: "ضبط وتعديل الأدوار ومصفوفة الصلاحيات", description: "تعديل قوالب الأدوار المخصصة وشجرة الصلاحيات والسقوف التشغيلية" }),
  perm({ key: "governance.branch.manage", legacyModule: "settings", standardAction: "edit", sensitivity: "high", label: "إدارة الفروع وتراخيصها وإعداداتها", description: "تهيئة فروع الشركة، بياناتها القانونية، وإعدادات الربط الشبكي", descriptionAr: "إدارة فروع الشركة، بياناتها القانونية، وإعدادات الربط الشبكي" }),
  perm({ key: "governance.settings.manage", legacyModule: "settings", standardAction: "edit", sensitivity: "critical", label: "تعديل إعدادات النظام الحاكمة وسياساته", description: "التحكم في سياسات النظام، أسعار الصرف، خوادم الطباعة، والتكاملات" }),
  perm({ key: "governance.executive.view_kpi", legacyModule: "reports", standardAction: "view", label: "لوحة القيادة والمؤشرات التنفيذية العليا", description: "عرض مؤشرات الأداء الإجمالية، المبيعات الكلية، ونسب النمو" }),
  perm({ key: "governance.cost_margin.view", legacyModule: "reports", sensitivity: "high", label: "رؤية التكاليف الحقيقية وهامش الربح الصافي", description: "كشف تكاليف الشراء وهامش الربح في الفواتير والتقارير والمنتجات" }),
  perm({ key: "governance.limit.override", legacyModule: "settings", standardAction: "approve", sensitivity: "critical", label: "تجاوز السقوف التشغيلية للحسابات (Break-glass)", description: "إجازة العمليات الاستثنائية التي تتجاوز السقوف الرقمية المحددة" }),

  // --- Additional Enterprise Definitions ---
  perm({ key: "pos.shift.view", legacyModule: "pos", label: "استعراض سجل الورديات السابقة", description: "عرض تفاصيل وأرصدة ومبيعات الورديات السابقة في الفرع" }),
  perm({ key: "pos.shift.print", legacyModule: "pos", label: "طباعة تقرير الوردية وجرد النقدية Z-Report", description: "طباعة ملخص مبيعات الوردية والتصفيات النقدية والشبكة" }),
  perm({ key: "pos.shift.variance_approve", legacyModule: "pos", standardAction: "approve", sensitivity: "high", isSpecialOperation: true, label: "اعتماد فروقات العجز والزيادة النقدية بالوردية", description: "الموافقة الإدارية على فروقات الصندوق وترحيلها محاسبياً" }),
  perm({ key: "pos.invoice.edit", legacyModule: "sales", label: "تعديل بنود الفاتورة المفتوحة قبل الدفع", description: "إضافة أو حذف كميات وتعديل بنود السلة في الفاتورة الجارية" }),
  perm({ key: "pos.invoice.approve", legacyModule: "sales", sensitivity: "high", isSpecialOperation: true, label: "اعتماد الفواتير الاستثنائية والآجلة", description: "اعتماد الفواتير التي تتطلب موافقة مشرف المبيعات أو البيع الآجل" }),
  perm({ key: "pos.return.view", legacyModule: "sales", label: "استعراض سجل المرتجعات", description: "عرض وتتبع طلبات وفواتير مرتجع المبيعات في نقطة البيع" }),
  perm({ key: "pos.return.no_invoice", legacyModule: "sales", standardAction: "create", sensitivity: "high", isSpecialOperation: true, label: "إصدار مرتجع بدون أصل فاتورة", description: "استرجاع بضاعة نقدية من العميل دون تقديم رقم الفاتورة الأصلية" }),
  perm({ key: "pos.return.exchange", legacyModule: "sales", standardAction: "edit", sensitivity: "medium", label: "إجراء استبدال أصناف المبيعات", description: "استبدال صنف بآخر مع احتساب ودفع أو رد فرق السعر مباشرة" }),
  perm({ key: "pos.return.approve", legacyModule: "sales", sensitivity: "high", isSpecialOperation: true, label: "اعتماد استرجاع المبالغ فوق السقف المسموح", description: "الموافقة على صرف مبالغ المرتجعات الكبيرة التي تتجاوز سقف الكاشير" }),
  perm({ key: "pos.return.cancel", legacyModule: "sales", sensitivity: "high", label: "إلغاء طلب المرتجع واستعادة الفاتورة", description: "إلغاء إجراء الإرجاع وعكس القيود المخزنية والمالية المترتبة" }),
  perm({ key: "pos.discount.override", legacyModule: "sales", standardAction: "approve", sensitivity: "critical", isSpecialOperation: true, label: "تجاوز السقف الأقصى لخصم نقطة البيع", description: "منح خصم تجاري أعلى من النسبة أو المبلغ المصرح به للكاشير" }),
  perm({ key: "pos.digital_card.view", legacyModule: "digital_cards", label: "استعراض أرصدة وبطاقات الخدمات الرقمية", description: "عرض المخزون الرقمي لبطاقات الإنترنت والشحن والألعاب" }),
  perm({ key: "pos.digital_card.print", legacyModule: "digital_cards", sensitivity: "medium", label: "طباعة كود وبيانات البطاقة الرقمية للعميل", description: "إصدار وطباعة إيصال يحتوي الرقم السري وكود التعبئة للبطاقة" }),
  perm({ key: "pos.operations.hold", legacyModule: "sales", standardAction: "edit", label: "تعليق واسترجاع الفواتير المفتوحة", description: "حفظ سلة عميل مؤقتاً لخدمة عميل آخر ثم استرجاعها لاحقاً" }),
  perm({ key: "pos.operations.split", legacyModule: "sales", standardAction: "edit", label: "تقسيم الفاتورة وتعدد طرق الدفع", description: "تجزئة حساب الفاتورة بين نقد وشبكة أو بين عدة أطراف" }),
  perm({ key: "pos.operations.credit", legacyModule: "sales", standardAction: "create", sensitivity: "high", isSpecialOperation: true, label: "البيع الآجل على الحساب من نقطة البيع", description: "ترحيل قيمة الفاتورة على حساب عميل آجل مسجل بالنظام" }),
  perm({ key: "reception.deposit.refund", legacyModule: "workorders", standardAction: "cancel", sensitivity: "high", isSpecialOperation: true, label: "استرداد أو إلغاء العربون المقدم", description: "إلغاء سند قبض العربون ورد المبلغ للعميل عند إلغاء الطلب" }),
  perm({ key: "reception.proof.view", legacyModule: "workorders", label: "استعراض بروفات وتصاميم أمر الشغل", description: "معاينة الملفات الفنية ونماذج التصميم المرفوعة لأمر الشغل" }),
  perm({ key: "reception.quote.view", legacyModule: "workorders", label: "استعراض عروض أسعار الاستقبال", description: "عرض قائمة عروض الأسعار الصادرة من قسم الاستقبال" }),
  perm({ key: "reception.quote.print", legacyModule: "workorders", label: "طباعة وتصدير عرض سعر الاستقبال", description: "طباعة نسخة ورقية رسمية لعرض السعر لتسليمها للعميل" }),
  perm({ key: "reception.customer.view", legacyModule: "crm", label: "استعراض بيانات عملاء الاستقبال", description: "البحث في سجل العملاء والتواصل معهم بخصوص طلباتهم" }),
  perm({ key: "reception.customer.edit", legacyModule: "crm", label: "تعديل بيانات عميل الاستقبال", description: "تحديث أرقام هواتف وعناوين عملاء قسم الاستقبال" }),
  perm({ key: "workshop.job.create", legacyModule: "workorders", label: "إنشاء بطاقة تشغيل صناعية جديدة", description: "فتح أمر تشغيل إنتاجي مستقل لخطوط الطباعة والتشطيب" }),
  perm({ key: "workshop.job.dispatch", legacyModule: "workorders", standardAction: "edit", isSpecialOperation: true, label: "تعيين أمر التشغيل لماكينة أو فني محدد", description: "إسناد مهام الطباعة والقص والتجليد للماكينات المتاحة" }),
  perm({ key: "workshop.job.cancel", legacyModule: "workorders", sensitivity: "high", label: "إلغاء أمر التشغيل في الورشة", description: "إيقاف تنفيذ بطاقة التشغيل وعكس المواد المصروفة" }),
  perm({ key: "workshop.job.print", legacyModule: "workorders", label: "طباعة بطاقة التشغيل وأمر الماكينة", description: "طباعة كارت العمل الفني مع الباركود والمواصفات للورشة" }),
  perm({ key: "workshop.material.view", legacyModule: "inventory", label: "استعراض المواد الخام المخصصة للتشغيل", description: "عرض كميات الورق والأحبار المطلوبة والمنصرفة للأمر" }),
  perm({ key: "workshop.waste.view", legacyModule: "inventory", label: "استعراض سجل الهالك والتالف الصناعي", description: "متابعة نسب هالك الخامات أثناء الطباعة والتشطيب" }),
  perm({ key: "workshop.waste.approve", legacyModule: "inventory", sensitivity: "high", isSpecialOperation: true, label: "اعتماد شطب هالك الإنتاج والمطبعة", description: "الموافقة الإدارية على شطب المواد التالفة أثناء الإنتاج" }),
  perm({ key: "workshop.rework.view", legacyModule: "workorders", label: "استعراض طلبات إعادة التشغيل والطباعة", description: "متابعة الأوامر التي تحتاج إعادة تنفيذ بسبب عيوب فنية" }),
  perm({ key: "workshop.queue.view", legacyModule: "workorders", label: "استعراض طابور وجدول الإنتاج والماكينات", description: "متابعة أحمال الماكينات ومواعيد تسليم الأعمال الجارية" }),
  perm({ key: "workshop.pricing.view", legacyModule: "workorders", label: "استعراض جداول تكاليف الطباعة والتشطيب", description: "الاطلاع على معادلات حساب تكلفة المتر والورقة والخامات" }),
  perm({ key: "workshop.pricing.manage", legacyModule: "settings", standardAction: "edit", sensitivity: "high", isSpecialOperation: true, label: "تعديل معادلات وتكاليف خدمات الطباعة", description: "ضبط أسعار استهلاك الماكينات وهوامش الربح الفنية" }),
  perm({ key: "inventory.item.create", legacyModule: "inventory", label: "إضافة صنف أو مادة خام جديدة للكتالوج", description: "تسجيل بيانات الصنف الجديد والباركود والوحدات والأسعار" }),
  perm({ key: "inventory.item.edit", legacyModule: "inventory", label: "تعديل بيانات الصنف والأسعار ومستويات الطلب", description: "تحديث مسميات وأسعار بيع وحدود إعادة الطلب للأصناف" }),
  perm({ key: "inventory.item.archive", legacyModule: "inventory", standardAction: "cancel", sensitivity: "high", label: "أرشفة أو حذف الصنف من النظام", description: "تعطيل الصنف ومنع بيعه أو حذفه في حال عدم وجود حركات" }),
  perm({ key: "inventory.item.export", legacyModule: "inventory", sensitivity: "medium", label: "تصدير كتالوج الأصناف وقوائم الأسعار", description: "تصدير بيانات الأصناف إلى ملفات إكسل أو ملفات خارجية" }),
  perm({ key: "inventory.transfer.view", legacyModule: "inventory", label: "استعراض سجل المناقلات والتحويلات المخزنية", description: "متابعة أوامر التحويل بين الفروع وحالة الشحنات المنقولة" }),
  perm({ key: "inventory.transfer.cancel", legacyModule: "inventory", sensitivity: "medium", label: "إلغاء أمر المناقلة المخزنية قبل الإرسال", description: "إلغاء تحويل بضاعة وإعادة حجز الكميات بالمستودع الأصلي" }),
  perm({ key: "inventory.transfer.print", legacyModule: "inventory", label: "طباعة سند ومنافيست التحويل المخزني", description: "طباعة وثيقة المناقلة لتسليمها لسائق الشحنة وأمين المخزن" }),
  perm({ key: "inventory.stocktake.view", legacyModule: "inventory", label: "استعراض جلسات ودورات الجرد المخزني", description: "عرض نتائج دورات الجرد ومقارنة الدفتري بالفعلي" }),
  perm({ key: "inventory.stocktake.reconcile", legacyModule: "inventory", standardAction: "approve", sensitivity: "high", isSpecialOperation: true, label: "تسوية الفروقات واعتماد قيود تسوية الجرد", description: "ترحيل فروقات الجرد محاسبياً وضبط أرصدة الأصناف بالمخازن" }),
  perm({ key: "inventory.stocktake.print", legacyModule: "inventory", label: "طباعة قوائم العد وتقارير الجرد المخزني", description: "طباعة أوراق عد الجرد لأمناء المستودع وتقرير الفروقات" }),
  perm({ key: "inventory.adjustment.view", legacyModule: "inventory", label: "استعراض طلبات وسندات تسوية المخزون", description: "متابعة التعديلات اليدوية المباشرة على كميات الأصناف" }),
  perm({ key: "inventory.scrap.view", legacyModule: "inventory", label: "استعراض سجل الأصناف التالفة والتالف المخزني", description: "عرض كشوفات البضاعة التالفة أو المنتهية الصلاحية" }),
  perm({ key: "inventory.scrap.approve", legacyModule: "inventory", sensitivity: "high", isSpecialOperation: true, label: "اعتماد شطب وإتلاف المخزون التالف", description: "الموافقة الرسمية على شطب الأصناف التالفة وإنزالها من العهدة" }),
  perm({ key: "inventory.consignment.view", legacyModule: "consignments", label: "استعراض بضاعة الأمانة وأرصدتها بالمستودعات", description: "متابعة كميات بضاعة الأمانة المستلمة من الموردين" }),
  perm({ key: "inventory.consignment.manage", legacyModule: "consignments", standardAction: "edit", sensitivity: "high", isSpecialOperation: true, label: "إدارة بضاعة الأمانة وتسوية مبيعاتها وإعادتها", description: "إثبات استلام أمانة جديدة وتصفية المستحقات ورد الفائض" }),
  perm({ key: "treasury.cashbox.transfer", legacyModule: "treasury", standardAction: "create", sensitivity: "high", isSpecialOperation: true, label: "تحويل نقدية بين الخزائن والحسابات البنكية", description: "مناقلة سيولة نقدية من صندوق لآخر أو إيداع بنكي" }),
  perm({ key: "treasury.cashbox.reconcile", legacyModule: "treasury", standardAction: "approve", sensitivity: "high", isSpecialOperation: true, label: "المطابقة والتسوية النقدية والبنكية", description: "مطابقة كشوف الحسابات البنكية وجرد الصناديق الدورية" }),
  perm({ key: "treasury.voucher_in.view", legacyModule: "treasury", label: "استعراض سندات القبض", description: "عرض سجل وتفاصيل سندات القبض النقدية والبنكية الصادرة" }),
  perm({ key: "treasury.voucher_in.print", legacyModule: "treasury", label: "طباعة سند القبض الرسمي", description: "طباعة إيصال سند القبض مع التواقيع لتسليمه للدافع" }),
  perm({ key: "treasury.voucher_out.view", legacyModule: "treasury", label: "استعراض سندات الصرف والمدفوعات", description: "عرض سجل سندات الصرف والشيكات والتحويلات البنكية الصادرة" }),
  perm({ key: "treasury.voucher_out.cancel", legacyModule: "treasury", sensitivity: "high", label: "إلغاء سند الصرف وعكس القيد المالي", description: "إلغاء سند صرف صادر وإعادة المبلغ لرصيد الخزينة" }),
  perm({ key: "treasury.voucher_out.print", legacyModule: "treasury", label: "طباعة سند الصرف مع التواقيع والاعتمادات", description: "طباعة نموذج سند الصرف الرسمي لأرشفة التواقيع المستندية" }),
  perm({ key: "treasury.expense.view", legacyModule: "expenses", label: "استعراض سجل المصروفات والنثريات", description: "متابعة بنود المصروفات التشغيلية ومصروفات الفروع" }),
  perm({ key: "treasury.expense.cancel", legacyModule: "expenses", sensitivity: "medium", label: "إلغاء أو رفض طلب المصروف", description: "رفض طلب الصرف أو إلغاء مصروف مسجل وعكس أثره" }),
  perm({ key: "treasury.transfer.view", legacyModule: "treasury", label: "استعراض سجل المناقلات المالية والبنكية", description: "متابعة حركات التحويل الداخلي بين حسابات وخزائن الشركة" }),
  perm({ key: "treasury.transfer.approve", legacyModule: "treasury", sensitivity: "high", isSpecialOperation: true, label: "اعتماد واستلام التحويلات النقدية والبنكية", description: "تأكيد استلام السيولة المنقولة في الخزينة أو الحساب المستلم" }),
  perm({ key: "treasury.shift.view", legacyModule: "treasury", label: "استعراض تسويات نقدية ورديات الكاشير", description: "متابعة إيرادات الصناديق وجرد النقدية لكل كاشير ووردية" }),
  perm({ key: "treasury.period.view", legacyModule: "settings", label: "استعراض الفترات المالية وحالات القفل المحاسبي", description: "الاطلاع على الشهور المقفلة والمفتوحة للقيود المالية" }),
  perm({ key: "treasury.period.year_end", legacyModule: "settings", standardAction: "approve", sensitivity: "high", isSpecialOperation: true, label: "إجراء إقفال السنة المالية وترحيل الأرباح", description: "إغلاق الحسابات الاسمية وتوليد قيود الإقفال السنوية النهائية" }),
  perm({ key: "fieldsales.visit.view", legacyModule: "crm", label: "استعراض سجل زيارات المناديب الميدانية", description: "متابعة خطط سير وزيارات مناديب المبيعات للعملاء" }),
  perm({ key: "fieldsales.quote.view", legacyModule: "sales", label: "استعراض عروض أسعار المبيعات الميدانية", description: "عرض العروض السعرية المقدمة للشركات والتجار" }),
  perm({ key: "fieldsales.quote.convert", legacyModule: "sales", standardAction: "edit", sensitivity: "high", isSpecialOperation: true, label: "تحويل عرض السعر المعتمد إلى فاتورة بيع", description: "تثبيت الاتفاق وتحويل العرض مباشرة إلى فاتورة مبيعات ملزمة" }),
  perm({ key: "fieldsales.quote.print", legacyModule: "sales", label: "طباعة وتصدير عروض الأسعار التجارية", description: "طباعة العرض الرسمي متضمناً شروط التوريد والدفع" }),
  perm({ key: "fieldsales.order.view", legacyModule: "sales", label: "استعراض طلبيات المبيعات الميدانية", description: "متابعة أوامر البيع وحالات التنفيذ والتسليم للعملاء" }),
  perm({ key: "fieldsales.order.approve", legacyModule: "sales", standardAction: "edit", sensitivity: "high", isSpecialOperation: true, label: "اعتماد طلبيات المبيعات وعقود التوريد", description: "الموافقة التجارية على طلبيات الجملة وعقود الشركات" }),
  perm({ key: "fieldsales.customer.view", legacyModule: "crm", label: "استعراض قاعدة بيانات العملاء التجاريين", description: "الاطلاع على بيانات الشركات والتجار وسجلات الاتصال" }),
  perm({ key: "fieldsales.customer.edit", legacyModule: "crm", label: "تعديل بيانات العميل التجاري وشروط التعامل", description: "تحديث العناوين والمسؤولين وشروط التوريد للعملاء" }),
  perm({ key: "fieldsales.customer.credit_limit", legacyModule: "crm", standardAction: "edit", sensitivity: "high", isSpecialOperation: true, label: "تعديل وتحديد سقف الائتمان للعميل", description: "ضبط الحد الأقصى للمديونية المسموحة وفترة السماح بالسداد" }),
  perm({ key: "fieldsales.statement.print", legacyModule: "crm", label: "طباعة كشف حساب ومطابقة رصيد العميل", description: "طباعة كشف حساب تفصيلي لتسليمه للعميل للمصادقة" }),
  perm({ key: "fieldsales.price_tier.apply", legacyModule: "sales", standardAction: "edit", sensitivity: "medium", label: "تطبيق فئة أو شريحة تسعير خاصة للعميل", description: "ربط العميل بسعر الجملة أو فئة أسعار مخصصة للشركات" }),
  perm({ key: "delivery.dispatch.view", legacyModule: "courier", label: "استعراض سجل إرساليات وبوالص الشحن", description: "متابعة قوافل وإرساليات الشحن الموزعة على السائقين" }),
  perm({ key: "delivery.dispatch.assign", legacyModule: "courier", standardAction: "edit", isSpecialOperation: true, label: "تعيين وإسناد الشحنات للمناديب والسائقين", description: "توزيع الطرود وبوالص الشحن على خطوط سير المناديب" }),
  perm({ key: "delivery.dispatch.print", legacyModule: "courier", label: "طباعة بوالص الشحن ومنافيست التوزيع", description: "طباعة وثائق وبوالص الشحن وملصقات العناوين للطرود" }),
  perm({ key: "delivery.parcel.status_update", legacyModule: "courier", standardAction: "edit", label: "تحديث حالة التوصيل ومرحلة الشحنة", description: "تغيير حالة الطرد (قيد التوصيل، تم الوصول، مؤجل، راجع)" }),
  perm({ key: "delivery.proof.view", legacyModule: "courier", label: "استعراض إثباتات وتسليمات الشحنات", description: "معاينة توقيعات العملاء وصور إثبات التسليم للطرود" }),
  perm({ key: "delivery.failure.view", legacyModule: "courier", label: "استعراض سجل الشحنات المتعثرة والراجعة", description: "متابعة أسباب تعذر التسليم وإعادة جدولة الشحنات" }),
  perm({ key: "delivery.cod.view", legacyModule: "courier", label: "استعراض مبالغ التحصيل عند الاستلام COD", description: "متابعة الذمم المالية والمبالغ المحصلة في عهدة السائقين" }),
  perm({ key: "delivery.cod.receive", legacyModule: "treasury", standardAction: "create", sensitivity: "high", isSpecialOperation: true, label: "استلام وتوريد مبالغ الـ COD للخزينة", description: "توريد المبالغ المحصلة من السائق للصندوق وإصدار سند قبض" }),
  perm({ key: "delivery.shortfall.view", legacyModule: "courier", label: "استعراض سجل فروقات وعجز الشحن اللوجستي", description: "متابعة مبالغ العجز في التحصيل أو فقدان الطرود" }),
  perm({ key: "hr.employee.create", legacyModule: "hr", sensitivity: "high", label: "إضافة ملف موظف جديد وتسجيل عقده", description: "تسجيل بيانات الموظف والراتب والقسم وتاريخ التعيين" }),
  perm({ key: "hr.employee.terminate", legacyModule: "hr", standardAction: "cancel", sensitivity: "high", isSpecialOperation: true, label: "إنهاء خدمة موظف وتصفية مستحقاته", description: "إغلاق الملف الوظيفي، إنهاء العقد، وتوليد تصفية نهاية الخدمة" }),
  perm({ key: "hr.employee.view_salary", legacyModule: "hr", standardAction: "view", sensitivity: "high", isSpecialOperation: true, label: "رؤية تفاصيل الراتب الأساسي والبدلات المالية", description: "الاطلاع على بنود الدخل والرواتب التعاقدية للموظفين" }),
  perm({ key: "hr.attendance.view", legacyModule: "hr", label: "استعراض سجلات الحضور والانصراف والبصمة", description: "متابعة أوقات الدخول والخروج والغياب اليومي للموظفين" }),
  perm({ key: "hr.attendance.override", legacyModule: "hr", standardAction: "approve", sensitivity: "high", isSpecialOperation: true, label: "اعتماد وتبرير الغياب وتعديل أوقات البصمة", description: "تعديل سجل البصمة استثنائياً وقبول مبررات التأخير" }),
  perm({ key: "hr.attendance.device_sync", legacyModule: "hr", standardAction: "edit", sensitivity: "high", isSpecialOperation: true, label: "مزامنة وإدارة أجهزة البصمة البيومترية", description: "سحب الحركات من أجهزة البصمة وتحديث بصمات الموظفين" }),
  perm({ key: "hr.leave.view", legacyModule: "hr", label: "استعراض طلبات الإجازات وأرصدة الموظفين", description: "متابعة الإجازات السنوية والمرضية والاضطرارية للموظفين" }),
  perm({ key: "hr.leave.request", legacyModule: "hr", standardAction: "create", label: "تقديم طلب إجازة أو مغادرة للموظف", description: "تسجيل طلب إجازة وخصمها من الرصيد السنوي المتاح" }),
  perm({ key: "hr.payroll.view", legacyModule: "hr", sensitivity: "high", label: "استعراض مسيرات الرواتب الشهرية", description: "مراجعة كشوفات الرواتب المحتسبة قبل وبعد الاعتماد" }),
  perm({ key: "hr.commission.view", legacyModule: "commissions", label: "استعراض سجل عمولات وحوافز المبيعات", description: "متابعة العمولات المستحقة لمناديب المبيعات والكاشير" }),
  perm({ key: "governance.audit.self_approval", legacyModule: "settings", standardAction: "view", sensitivity: "high", isSpecialOperation: true, label: "تدقيق تقارير الموافقات الذاتية والاستثناءات", description: "فحص الحركات التي قام فيها الموظف باعتماد معاملاته بنفسه" }),
  perm({ key: "governance.user.view", legacyModule: "users", sensitivity: "high", label: "استعراض قائمة وحسابات مستخدمي النظام", description: "عرض بيانات الحسابات وحالات النشاط وتواريخ الدخول" }),
  perm({ key: "governance.user.create", legacyModule: "users", sensitivity: "high", label: "إنشاء حساب مستخدم جديد وتحديد دوره", description: "إضافة مستخدم جديد للنظام وإسناد الفرع والدور الأساسي" }),
  perm({ key: "governance.user.freeze", legacyModule: "users", standardAction: "cancel", sensitivity: "high", isSpecialOperation: true, label: "تجميد الحساب أو إنهاء الجلسات النشطة فوراً", description: "إيقاف صلاحية الدخول وطرد المستخدم من كل جلساته المفتوحة" }),
  perm({ key: "governance.role.view", legacyModule: "users", sensitivity: "high", label: "استعراض الأدوار الوظيفية وقوالب الصلاحيات", description: "الاطلاع على قائمة الأدوار القياسية والمخصصة في الشركة" }),
  perm({ key: "governance.role.create", legacyModule: "users", sensitivity: "high", label: "إنشاء دور وظيفي مخصص جديد", description: "بناء دور جديد وتحديد مصفوفة الصلاحيات والسقوف الخاصة به" }),
  perm({ key: "governance.role.delete", legacyModule: "users", standardAction: "cancel", sensitivity: "high", label: "حذف أو إلغاء دور وظيفي مخصص", description: "إزالة الدور من النظام شريطة عدم ارتباط أي موظف به" }),
  perm({ key: "governance.branch.view", legacyModule: "settings", label: "استعراض بيانات الفروع ومستودعاتها", description: "عرض مواقع الفروع ومراكز التكلفة والمخازن التابعة لها" }),
  perm({ key: "governance.settings.view", legacyModule: "settings", sensitivity: "high", label: "استعراض إعدادات النظام العامة والتكاملات", description: "الاطلاع على سياسات العمل وإعدادات الخوادم والطباعة" }),
  perm({ key: "governance.backup.create", legacyModule: "settings", sensitivity: "high", isSpecialOperation: true, label: "أخذ نسخة احتياطية فورية لقاعدة البيانات", description: "توليد ملف نسخة احتياطية كاملة وتأمينه وتنزيله" }),
  perm({ key: "governance.backup.restore", legacyModule: "settings", standardAction: "approve", sensitivity: "high", isSpecialOperation: true, label: "استعادة نسخة احتياطية سابقة للنظام", description: "إعادة بناء قاعدة البيانات من لقطة احتياطية (صلاحية عليا)" }),
  perm({ key: "governance.decisions.view", legacyModule: "settings", label: "استعراض سجل القرارات والتعاميم الإدارية", description: "الاطلاع على القرارات الإدارية والتعاميم الداخلية المعتمدة" }),
  perm({ key: "governance.decisions.manage", legacyModule: "settings", standardAction: "edit", sensitivity: "high", isSpecialOperation: true, label: "إصدار وإدارة القرارات والتعاميم الرسمية", description: "صياغة وتعميم القرارات الإدارية على المستخدمين والأقسام" }),
];

export const ATOMIC_PERMISSION_DEFINITIONS: AtomicPermissionDefinition[] = [
  ...BASE_ATOMIC_PERMISSION_DEFINITIONS,
  ...ENTERPRISE_ATOMIC_DEFINITIONS,
];

export const ALL_ATOMIC_PERMISSION_KEYS: AtomicPermissionKey[] =
  ATOMIC_PERMISSION_DEFINITIONS.map((def) => def.key);

export const ATOMIC_PERMISSION_BY_KEY: Record<AtomicPermissionKey, AtomicPermissionDefinition> =
  Object.fromEntries(ATOMIC_PERMISSION_DEFINITIONS.map((def) => [def.key, def]));

const ATOMIC_KEYS_SET = new Set(ALL_ATOMIC_PERMISSION_KEYS);

const ATOMIC_PERMISSION_SEARCH_TEXTS = new Map<AtomicPermissionKey, string>();
for (const def of ATOMIC_PERMISSION_DEFINITIONS) {
  ATOMIC_PERMISSION_SEARCH_TEXTS.set(
    def.key,
    normalizeSearchText(
      `${def.label} ${def.labelAr} ${def.description} ${def.descriptionAr} ${def.key} ${def.resource} ${def.action}`,
    ),
  );
}

// ============================================================================
// ٣. أنواع ومخططات Zod للبيانات والمصفوفة
// ============================================================================

export type AtomicPermissionsMap = Record<AtomicPermissionKey, boolean>;

export const atomicPermissionKeySchema = z
  .string()
  .min(3)
  .regex(/^[a-z_]+\.[a-z_]+\.[a-z_]+$/, "يجب أن يكون المفتاح بصيغة domain.resource.action")
  .refine((val) => ATOMIC_KEYS_SET.has(val), {
    message: "المفتاح غير مسجل في كتالوج الصلاحيات الذرية",
  });

export const atomicPermissionsMapSchema = z.record(z.string(), z.boolean());

export interface OperationalCaps {
  maxDiscountPercent?: number | null;
  maxDiscountAmountIqd?: string | null;
  maxCreditSaleLimitIqd?: string | null;
  maxPaymentVoucherAmountIqd?: string | null;
  maxExpenseVoucherAmountIqd?: string | null;
  maxRefundAmountIqd?: string | null;
  /** Missing/null/zero requires independent SERVICE approval. */
  maxServiceChargeAmountIqd?: string | null;
}

const moneyCapStringSchema = z
  .string()
  .regex(/^\d+(\.\d{1,2})?$/, "يجب أن يكون المبلغ المالي عدداً غير سالب بمنزلتين عشريتين كحد أقصى")
  .nullable()
  .optional();

export const operationalCapsSchema = z.object({
  maxDiscountPercent: z.number().min(0).max(100).nullable().optional(),
  maxDiscountAmountIqd: moneyCapStringSchema,
  maxCreditSaleLimitIqd: moneyCapStringSchema,
  maxPaymentVoucherAmountIqd: moneyCapStringSchema,
  maxExpenseVoucherAmountIqd: moneyCapStringSchema,
  maxRefundAmountIqd: moneyCapStringSchema,
  maxServiceChargeAmountIqd: moneyCapStringSchema,
});

export interface PermissionEnvelope {
  modules?: Record<string, "FULL" | "READ" | "NONE">;
  atomic?: AtomicPermissionsMap;
  caps?: OperationalCaps;
}

export const permissionEnvelopeSchema = z.object({
  modules: z.record(z.string(), z.enum(["FULL", "READ", "NONE"])).optional(),
  atomic: atomicPermissionsMapSchema.optional(),
  caps: operationalCapsSchema.optional(),
});

// ============================================================================
// ٤. القيم الافتراضية والقوالب للأدوار الـ11 + أدوار الكاشير الـ3
// ============================================================================

export const DEFAULT_ZERO_CAPS: Required<OperationalCaps> = {
  maxServiceChargeAmountIqd: "0.00",
  maxDiscountPercent: 0,
  maxDiscountAmountIqd: "0.00",
  maxCreditSaleLimitIqd: "0.00",
  maxPaymentVoucherAmountIqd: "0.00",
  maxExpenseVoucherAmountIqd: "0.00",
  maxRefundAmountIqd: "0.00",
};

export const DEFAULT_UNLIMITED_CAPS: Required<OperationalCaps> = {
  maxServiceChargeAmountIqd: null,
  maxDiscountPercent: 100,
  maxDiscountAmountIqd: null,
  maxCreditSaleLimitIqd: null,
  maxPaymentVoucherAmountIqd: null,
  maxExpenseVoucherAmountIqd: null,
  maxRefundAmountIqd: null,
};


function createEmptyAtomicMap(): AtomicPermissionsMap {
  const map: AtomicPermissionsMap = {};
  for (const def of ATOMIC_PERMISSION_DEFINITIONS) {
    map[def.key] = false;
  }
  return map;
}

function buildAtomicPreset(grantedKeys: AtomicPermissionKey[]): AtomicPermissionsMap {
  const map = createEmptyAtomicMap();
  for (const k of grantedKeys) {
    if (k in map) {
      map[k] = true;
    }
  }
  return map;
}

// ----------------------------------------------------------------------------
// القوالب الافتراضية للأدوار (Atomic Role Presets)
// ----------------------------------------------------------------------------

const ADMIN_KEYS = ALL_ATOMIC_PERMISSION_KEYS;

const MANAGER_KEYS: AtomicPermissionKey[] = [
  "pos.shift.open",
  "pos.shift.close",
  "pos.invoice.create",
  "pos.invoice.view",
  "pos.invoice.reprint",
  "pos.invoice.print",
  "pos.invoice.export",
  "pos.invoice.void",
  "pos.return.create",
  "pos.discount.apply",
  "pos.price.override",
  "pos.drawer.open",
  "pos.digital_card.sell",
  "reception.order.create",
  "reception.order.view",
  "reception.order.update",
  "reception.order.cancel",
  "reception.order.deliver",
  "reception.order.print",
  "reception.deposit.collect",
  "reception.proof.send",
  "reception.proof.approve",
  "reception.quote.create",
  "reception.customer.create",
  "workshop.job.view",
  "workshop.job.start",
  "workshop.job.complete",
  "workshop.material.consume",
  "workshop.waste.record",
  "workshop.rework.request",
  "workshop.rework.approve",
  "workshop.queue.reorder",
  "inventory.balance.view",
  "inventory.balance.export",
  "inventory.item.view",
  "inventory.transfer.create",
  "inventory.transfer.dispatch",
  "inventory.transfer.receive",
  "inventory.stocktake.create",
  "inventory.stocktake.record",
  "inventory.stocktake.approve",
  "inventory.adjustment.request",
  "inventory.adjustment.approve",
  "inventory.scrap.write_off",
  "inventory.barcode.print",
  "purchasing.goods_receipt_reversal.view",
  "purchasing.goods_receipt_reversal.create",
  "purchasing.goods_receipt_reversal.approve",
  "purchasing.supplier_invoice_approval.view",
  "purchasing.supplier_invoice_approval.approve",
  "purchasing.supplier_invoice_approval.reject",
  "purchasing.supplier_invoice_approval.audit",
  "purchasing.integrity.view",
  "purchasing.integrity.audit_run",
  "purchasing.integrity.resolve_anomaly",
  "treasury.cashbox.view",
  "treasury.voucher_in.create",
  "treasury.voucher_in.cancel",
  "treasury.voucher_out.create",
  "treasury.voucher_out.approve",
  "treasury.voucher.print",
  "treasury.expense.create",
  "treasury.expense.approve",
  "treasury.transfer.execute",
  "treasury.shift.reconcile",
  "treasury.exchange.view",
  "treasury.exchange.create",
  "treasury.exchange.exchange_rate",
  "treasury.exchange.settle",
  "treasury.exchange.statement",
  "fieldsales.visit.record",
  "fieldsales.quote.create",
  "fieldsales.quote.discount",
  "fieldsales.order.submit",
  "fieldsales.customer.create",
  "fieldsales.statement.view",
  "fieldsales.price_tier.view",
  "delivery.dispatch.create",
  "delivery.parcel.view",
  "delivery.proof.confirm",
  "delivery.proof.partial",
  "delivery.failure.record",
  "delivery.cod.settle",
  "delivery.shortfall.assign",
  "delivery.fee.waive_shipping",
  "hr.employee.view",
  "hr.attendance.record",
  "hr.attendance.adjust",
  "hr.leave.approve",
  "hr.commission.compute",
  "hr.commission.approve",
  "governance.audit.view",
  "governance.executive.view_kpi",
  "governance.cost_margin.view",
  "governance.limit.override",
];

const ACCOUNTANT_KEYS: AtomicPermissionKey[] = [
  "pos.invoice.view",
  "pos.invoice.reprint",
  "pos.invoice.export",
  "reception.order.view",
  "reception.quote.create",
  "workshop.job.view",
  "workshop.waste.record",
  "inventory.balance.view",
  "inventory.balance.export",
  "inventory.item.view",
  "inventory.stocktake.record",
  "inventory.stocktake.approve",
  "inventory.adjustment.approve",
  "purchasing.goods_receipt_reversal.view",
  "purchasing.supplier_invoice_approval.view",
  "purchasing.supplier_invoice_approval.approve",
  "purchasing.supplier_invoice_approval.reject",
  "purchasing.supplier_invoice_approval.audit",
  "purchasing.integrity.view",
  "treasury.cashbox.view",
  "treasury.voucher_in.create",
  "treasury.voucher_in.cancel",
  "treasury.voucher_out.create",
  "treasury.voucher_out.approve",
  "treasury.voucher.print",
  "treasury.expense.create",
  "treasury.expense.approve",
  "treasury.transfer.execute",
  "treasury.shift.reconcile",
  "treasury.period.lock",
  "treasury.exchange.view",
  "treasury.exchange.create",
  "treasury.exchange.exchange_rate",
  "treasury.exchange.settle",
  "treasury.exchange.statement",
  "fieldsales.statement.view",
  "fieldsales.price_tier.view",
  "delivery.cod.settle",
  "delivery.shortfall.assign",
  "hr.employee.view",
  "hr.payroll.compute",
  "hr.payroll.approve",
  "hr.payroll.disburse",
  "hr.commission.compute",
  "hr.commission.approve",
  "governance.audit.view",
  "governance.audit.export",
  "governance.executive.view_kpi",
  "governance.cost_margin.view",
];

const CASHIER_KEYS: AtomicPermissionKey[] = [
  "pos.shift.open",
  "pos.shift.close",
  "pos.invoice.create",
  "pos.invoice.view",
  "pos.invoice.print",
  "pos.invoice.reprint",
  "pos.return.create",
  "pos.discount.apply",
  "pos.digital_card.sell",
  "reception.order.create",
  "reception.order.view",
  "reception.order.update",
  "reception.order.cancel",
  "reception.order.deliver",
  "reception.order.print",
  "reception.deposit.collect",
  "reception.customer.create",
  "delivery.dispatch.create",
  "delivery.parcel.view",
  "delivery.proof.confirm",
  "delivery.failure.record",
  "delivery.cod.settle",
  "inventory.balance.view",
  "inventory.item.view",
  "inventory.barcode.print",
];

const RETAIL_CASHIER_KEYS: AtomicPermissionKey[] = [
  "pos.shift.open",
  "pos.shift.close",
  "pos.invoice.create",
  "pos.invoice.view",
  "pos.invoice.print",
  "pos.invoice.reprint",
  "pos.return.create",
  "pos.discount.apply",
  "pos.digital_card.sell",
  "inventory.balance.view",
  "inventory.item.view",
  "inventory.barcode.print",
];

const PRINT_CASHIER_KEYS: AtomicPermissionKey[] = [
  "pos.shift.open",
  "pos.shift.close",
  "pos.invoice.create",
  "pos.invoice.view",
  "pos.invoice.print",
  "pos.invoice.reprint",
  "pos.return.create",
  "pos.discount.apply",
  "pos.digital_card.sell",
  "reception.order.view",
  "workshop.job.view",
  "inventory.balance.view",
];

const RECEPTION_CLERK_KEYS: AtomicPermissionKey[] = [
  "reception.order.create",
  "reception.order.view",
  "reception.order.update",
  "reception.order.cancel",
  "reception.order.deliver",
  "reception.order.print",
  "reception.deposit.collect",
  "reception.proof.send",
  "reception.proof.approve",
  "reception.quote.create",
  "reception.customer.create",
  "pos.invoice.view",
  "pos.invoice.print",
  "pos.invoice.reprint",
  "pos.return.create",
  "workshop.job.view",
  "inventory.balance.view",
  "inventory.item.view",
];

const WAREHOUSE_KEYS: AtomicPermissionKey[] = [
  "inventory.balance.view",
  "inventory.balance.export",
  "inventory.item.view",
  "inventory.transfer.create",
  "inventory.transfer.dispatch",
  "inventory.transfer.receive",
  "inventory.stocktake.create",
  "inventory.stocktake.record",
  "inventory.adjustment.request",
  "inventory.barcode.print",
  "workshop.material.consume",
];

const PURCHASING_KEYS: AtomicPermissionKey[] = [
  "purchasing.goods_receipt_reversal.view",
  "purchasing.goods_receipt_reversal.create",
  "purchasing.supplier_invoice_approval.view",
  "purchasing.integrity.view",
  "inventory.balance.view",
  "inventory.item.view",
];

const PRINT_OPERATOR_KEYS: AtomicPermissionKey[] = [
  "workshop.job.view",
  "workshop.job.start",
  "workshop.job.complete",
  "workshop.material.consume",
  "workshop.waste.record",
  "workshop.rework.request",
  "workshop.queue.reorder",
  "reception.order.view",
  "reception.proof.send",
  "inventory.balance.view",
  "inventory.item.view",
];

const SALES_REP_KEYS: AtomicPermissionKey[] = [
  "fieldsales.visit.record",
  "fieldsales.quote.create",
  "fieldsales.quote.discount",
  "fieldsales.order.submit",
  "fieldsales.customer.create",
  "fieldsales.statement.view",
  "fieldsales.price_tier.view",
  "inventory.balance.view",
  "inventory.item.view",
  "reception.quote.create",
  "reception.customer.create",
];

const COURIER_KEYS: AtomicPermissionKey[] = [
  "delivery.parcel.view",
  "delivery.proof.confirm",
  "delivery.proof.partial",
  "delivery.failure.record",
  "delivery.cod.settle",
];

// المدقق: استعراض وقراءة فقط حصراً (لا طباعة ولا تصدير ولا كتابة)
const AUDITOR_KEYS: AtomicPermissionKey[] = [
  "pos.invoice.view",
  "reception.order.view",
  "workshop.job.view",
  "inventory.balance.view",
  "inventory.item.view",
  "purchasing.goods_receipt_reversal.view",
  "purchasing.supplier_invoice_approval.view",
  "purchasing.integrity.view",
  "treasury.cashbox.view",
  "treasury.exchange.view",
  "fieldsales.statement.view",
  "fieldsales.price_tier.view",
  "delivery.parcel.view",
  "hr.employee.view",
  "governance.audit.view",
  "governance.executive.view_kpi",
  "governance.cost_margin.view",
];

const USER_KEYS: AtomicPermissionKey[] = [
  "inventory.balance.view",
  "inventory.item.view",
];

export const ROLE_DEFAULT_ATOMIC_PERMISSIONS: Record<string, AtomicPermissionsMap> = {
  admin: buildAtomicPreset(ADMIN_KEYS),
  manager: buildAtomicPreset(MANAGER_KEYS),
  accountant: buildAtomicPreset(ACCOUNTANT_KEYS),
  cashier: buildAtomicPreset(CASHIER_KEYS),
  retail_cashier: buildAtomicPreset(RETAIL_CASHIER_KEYS),
  print_cashier: buildAtomicPreset(PRINT_CASHIER_KEYS),
  reception_clerk: buildAtomicPreset(RECEPTION_CLERK_KEYS),
  warehouse: buildAtomicPreset(WAREHOUSE_KEYS),
  purchasing: buildAtomicPreset(PURCHASING_KEYS),
  print_operator: buildAtomicPreset(PRINT_OPERATOR_KEYS),
  sales_rep: buildAtomicPreset(SALES_REP_KEYS),
  courier: buildAtomicPreset(COURIER_KEYS),
  auditor: buildAtomicPreset(AUDITOR_KEYS),
  user: buildAtomicPreset(USER_KEYS),
};

export const ROLE_DEFAULT_ATOMIC_TEMPLATES = ROLE_DEFAULT_ATOMIC_PERMISSIONS;

const roleCaps = (overrides: Partial<OperationalCaps>): Required<OperationalCaps> => ({
  ...DEFAULT_ZERO_CAPS,
  ...overrides,
});

export const ROLE_DEFAULT_OPERATIONAL_CAPS: Record<string, Required<OperationalCaps>> = {
  admin: { ...DEFAULT_UNLIMITED_CAPS },
  manager: roleCaps({ maxDiscountPercent: 30, maxDiscountAmountIqd: "500000.00", maxCreditSaleLimitIqd: "5000000.00", maxPaymentVoucherAmountIqd: "10000000.00", maxExpenseVoucherAmountIqd: "2500000.00", maxRefundAmountIqd: "1000000.00", maxServiceChargeAmountIqd: null }),
  accountant: roleCaps({ maxPaymentVoucherAmountIqd: "1000000.00", maxExpenseVoucherAmountIqd: "500000.00" }),
  cashier: roleCaps({ maxDiscountPercent: 5, maxDiscountAmountIqd: "25000.00", maxRefundAmountIqd: "25000.00", maxServiceChargeAmountIqd: null }),
  retail_cashier: roleCaps({ maxDiscountPercent: 5, maxDiscountAmountIqd: "25000.00", maxRefundAmountIqd: "25000.00", maxServiceChargeAmountIqd: null }),
  print_cashier: roleCaps({ maxDiscountPercent: 5, maxDiscountAmountIqd: "25000.00", maxRefundAmountIqd: "25000.00", maxServiceChargeAmountIqd: null }),
  reception_clerk: roleCaps({ maxDiscountPercent: 10, maxDiscountAmountIqd: "50000.00", maxCreditSaleLimitIqd: "50000.00", maxRefundAmountIqd: "50000.00", maxServiceChargeAmountIqd: null }),
  sales_rep: roleCaps({ maxDiscountPercent: 15, maxDiscountAmountIqd: "150000.00", maxCreditSaleLimitIqd: "500000.00" }),
  warehouse: { ...DEFAULT_ZERO_CAPS },
  purchasing: { ...DEFAULT_ZERO_CAPS },
  print_operator: { ...DEFAULT_ZERO_CAPS },
  courier: { ...DEFAULT_ZERO_CAPS },
  auditor: { ...DEFAULT_ZERO_CAPS },
  user: { ...DEFAULT_ZERO_CAPS },
};


// ============================================================================
// ٥. دوال حل واشتقاق الصلاحيات والسقوف (Resolution Engine)
// ============================================================================

export function resolveAtomicPermissions(
  role: string,
  customRoleAtomic?: AtomicPermissionsMap | null,
  userAtomicOverrides?: AtomicPermissionsMap | null,
): AtomicPermissionsMap {
  const basePreset =
    ROLE_DEFAULT_ATOMIC_PERMISSIONS[role] ?? ROLE_DEFAULT_ATOMIC_PERMISSIONS.user;
  const resolved: AtomicPermissionsMap = { ...basePreset };

  if (customRoleAtomic && typeof customRoleAtomic === "object") {
    for (const [key, val] of Object.entries(customRoleAtomic)) {
      if (typeof val === "boolean") {
        resolved[key] = val;
      }
    }
  }

  if (userAtomicOverrides && typeof userAtomicOverrides === "object") {
    for (const [key, val] of Object.entries(userAtomicOverrides)) {
      if (typeof val === "boolean") {
        resolved[key] = val;
      }
    }
  }

  return resolved;
}

export function resolveOperationalCaps(
  role: string,
  roleCaps?: OperationalCaps | null,
  userCapsOverrides?: OperationalCaps | null,
  fallbackRole?: string | null,
): Required<OperationalCaps> {
  const baseCaps =
    ROLE_DEFAULT_OPERATIONAL_CAPS[role] ??
    (fallbackRole ? ROLE_DEFAULT_OPERATIONAL_CAPS[fallbackRole] : undefined) ??
    DEFAULT_ZERO_CAPS;
  const resolved: Required<OperationalCaps> = { ...baseCaps };

  if (roleCaps && typeof roleCaps === "object") {
    if (roleCaps.maxServiceChargeAmountIqd !== undefined) {
      resolved.maxServiceChargeAmountIqd = roleCaps.maxServiceChargeAmountIqd;
    }
    if (roleCaps.maxDiscountPercent !== undefined) {
      resolved.maxDiscountPercent = roleCaps.maxDiscountPercent;
    }
    if (roleCaps.maxDiscountAmountIqd !== undefined) {
      resolved.maxDiscountAmountIqd = roleCaps.maxDiscountAmountIqd;
    }
    if (roleCaps.maxCreditSaleLimitIqd !== undefined) {
      resolved.maxCreditSaleLimitIqd = roleCaps.maxCreditSaleLimitIqd;
    }
    if (roleCaps.maxPaymentVoucherAmountIqd !== undefined) {
      resolved.maxPaymentVoucherAmountIqd = roleCaps.maxPaymentVoucherAmountIqd;
    }
    if (roleCaps.maxExpenseVoucherAmountIqd !== undefined) {
      resolved.maxExpenseVoucherAmountIqd = roleCaps.maxExpenseVoucherAmountIqd;
    }
    if (roleCaps.maxRefundAmountIqd !== undefined) {
      resolved.maxRefundAmountIqd = roleCaps.maxRefundAmountIqd;
    }
  }

  if (userCapsOverrides && typeof userCapsOverrides === "object") {
    if (userCapsOverrides.maxServiceChargeAmountIqd !== undefined) {
      resolved.maxServiceChargeAmountIqd = userCapsOverrides.maxServiceChargeAmountIqd;
    }
    if (userCapsOverrides.maxDiscountPercent !== undefined) {
      resolved.maxDiscountPercent = userCapsOverrides.maxDiscountPercent;
    }
    if (userCapsOverrides.maxDiscountAmountIqd !== undefined) {
      resolved.maxDiscountAmountIqd = userCapsOverrides.maxDiscountAmountIqd;
    }
    if (userCapsOverrides.maxCreditSaleLimitIqd !== undefined) {
      resolved.maxCreditSaleLimitIqd = userCapsOverrides.maxCreditSaleLimitIqd;
    }
    if (userCapsOverrides.maxPaymentVoucherAmountIqd !== undefined) {
      resolved.maxPaymentVoucherAmountIqd = userCapsOverrides.maxPaymentVoucherAmountIqd;
    }
    if (userCapsOverrides.maxExpenseVoucherAmountIqd !== undefined) {
      resolved.maxExpenseVoucherAmountIqd = userCapsOverrides.maxExpenseVoucherAmountIqd;
    }
    if (userCapsOverrides.maxRefundAmountIqd !== undefined) {
      resolved.maxRefundAmountIqd = userCapsOverrides.maxRefundAmountIqd;
    }
  }

  return resolved;
}


// ============================================================================
// ٦. دوال التوافق الرجعي 100% مع الوحدات الـ29 (Backward Compatibility)
// ============================================================================

export type LegacyAccessLevel = "FULL" | "READ" | "NONE";

export function deriveLegacyModulesFromAtomic(
  atomicMap?: AtomicPermissionsMap | null,
  baseRole?: string,
): Record<string, LegacyAccessLevel> {
  const map = atomicMap ?? {};
  const result: Record<string, LegacyAccessLevel> = {};

  const hasAdminAuthority = Boolean(
    baseRole === "admin" ||
    (map["governance.user.manage"] === true &&
     map["governance.branch.manage"] === true &&
     map["governance.settings.manage"] === true),
  );

  const hasManagerAuthority =
    hasAdminAuthority ||
    Boolean(
      baseRole === "manager" ||
      map["governance.limit.override"] === true ||
      map["governance.branch.manage"] === true ||
      map["governance.settings.manage"] === true,
    );

  const initialModuleKeys = Array.from(
    new Set(ATOMIC_PERMISSION_DEFINITIONS.map((def) => def.legacyModule)),
  );

  for (const mod of initialModuleKeys) {
    const defs = ATOMIC_PERMISSION_DEFINITIONS.filter((def) => def.legacyModule === mod);
    let hasWrite = false;
    let hasRead = false;
    const writeDefs = defs.filter(
      (def) =>
        def.standardAction === "create" ||
        def.standardAction === "edit" ||
        def.standardAction === "cancel" ||
        def.standardAction === "approve",
    );

    for (const def of defs) {
      if (map[def.key] === true) {
        if (
          def.standardAction === "create" ||
          def.standardAction === "edit" ||
          def.standardAction === "cancel" ||
          def.standardAction === "approve"
        ) {
          hasWrite = true;
        } else {
          hasRead = true;
        }
      }
    }

    // إذا كانت كل أفعال الكتابة معطلة صراحة (false) ⇒ لا يُمنح FULL إطلاقاً
    if (writeDefs.length > 0 && writeDefs.every((def) => map[def.key] === false)) {
      hasWrite = false;
    }

    if (hasWrite) {
      result[mod] = "FULL";
    } else if (hasRead) {
      result[mod] = "READ";
    } else {
      result[mod] = "NONE";
    }
  }

  // products
  if (hasManagerAuthority) {
    result.products = "FULL";
  } else if (map["inventory.item.view"] === true || map["fieldsales.price_tier.view"] === true) {
    result.products = "READ";
  } else {
    result.products = "NONE";
  }

  // reports
  if (hasManagerAuthority) {
    result.reports = "FULL";
  } else if (map["governance.audit.export"] === true && map["treasury.expense.approve"] === true) {
    result.reports = "FULL";
  } else if (map["governance.executive.view_kpi"] === true || map["governance.cost_margin.view"] === true) {
    result.reports = "READ";
  } else {
    result.reports = "NONE";
  }

  // customers (alias for crm) & suppliers (derived with purchases)
  result.customers = result.crm ?? "NONE";
  result.suppliers = result.suppliers ?? result.purchases ?? "NONE";

  // channels
  if (hasManagerAuthority || map["pos.invoice.create"] === true || map["reception.order.create"] === true) {
    result.channels = "FULL";
  } else if (map["reception.order.view"] === true || map["pos.invoice.view"] === true) {
    result.channels = "READ";
  } else {
    result.channels = "NONE";
  }

  // campaigns
  if (hasManagerAuthority) {
    result.campaigns = "FULL";
  } else if (
    map["pos.discount.apply"] === true ||
    map["fieldsales.quote.discount"] === true ||
    map["reception.order.view"] === true ||
    map["governance.audit.view"] === true ||
    map["pos.invoice.view"] === true
  ) {
    result.campaigns = "READ";
  } else {
    result.campaigns = "NONE";
  }

  // store
  if (hasManagerAuthority || map["pos.invoice.create"] === true) {
    result.store = "FULL";
  } else if (
    map["delivery.parcel.view"] === true ||
    map["governance.audit.view"] === true ||
    map["pos.invoice.view"] === true
  ) {
    result.store = "READ";
  } else {
    result.store = "NONE";
  }

  // productStudio
  if (hasManagerAuthority) {
    result.productStudio = "FULL";
  } else if (map["governance.audit.view"] === true && !map["pos.invoice.create"]) {
    result.productStudio = "READ";
  } else {
    result.productStudio = "NONE";
  }

  // assets
  if (hasManagerAuthority) {
    result.assets = "FULL";
  } else if (
    map["inventory.balance.export"] === true ||
    map["inventory.stocktake.create"] === true ||
    map["governance.audit.view"] === true
  ) {
    result.assets = "READ";
  } else {
    result.assets = "NONE";
  }

  // consignments
  if (hasManagerAuthority) {
    result.consignments = "FULL";
  } else if (
    (map["inventory.stocktake.record"] === true && map["inventory.balance.view"] === true) ||
    map["inventory.transfer.create"] === true
  ) {
    result.consignments = "FULL";
  } else if (map["purchasing.integrity.view"] === true || map["governance.audit.view"] === true) {
    result.consignments = "READ";
  } else {
    result.consignments = "NONE";
  }

  // reservations
  if (hasManagerAuthority || map["pos.invoice.create"] === true) {
    result.reservations = "FULL";
  } else if (map["inventory.balance.view"] === true || map["governance.audit.view"] === true) {
    result.reservations = "READ";
  } else {
    result.reservations = "NONE";
  }

  // gifts
  if (hasManagerAuthority) {
    result.gifts = "FULL";
  } else if (
    (map["inventory.scrap.write_off"] === true || map["inventory.transfer.dispatch"] === true) &&
    !map["pos.invoice.create"]
  ) {
    result.gifts = "FULL";
  } else if (map["purchasing.integrity.view"] === true || map["governance.audit.view"] === true) {
    result.gifts = "READ";
  } else {
    result.gifts = "NONE";
  }

  // catalogAnomalies
  if (hasManagerAuthority) {
    result.catalogAnomalies = "FULL";
  } else if (map["governance.cost_margin.view"] === true || map["governance.audit.view"] === true) {
    result.catalogAnomalies = "READ";
  } else {
    result.catalogAnomalies = "NONE";
  }

  // announcements & tasks
  const hasAnyActive = Object.values(map).some((v) => v === true);
  if (hasManagerAuthority) {
    result.announcements = "FULL";
    result.tasks = "FULL";
  } else if (hasAnyActive) {
    result.announcements = "READ";
    result.tasks = "READ";
  } else {
    result.announcements = "NONE";
    result.tasks = "NONE";
  }

  // If admin authority, guarantee FULL for every legacy module
  if (hasAdminAuthority) {
    for (const k of ALL_PERMISSION_MODULE_KEYS) {
      result[k] = "FULL";
    }
  }

  // Ensure all 30 legacy modules from ALL_PERMISSION_MODULE_KEYS exist in result
  for (const k of ALL_PERMISSION_MODULE_KEYS) {
    if (!result[k]) {
      result[k] = "NONE";
    }
  }

  return result;
}

export function deriveAtomicFromLegacyModules(
  legacyModules?: Record<string, LegacyAccessLevel> | null,
  baseRole = "user",
): AtomicPermissionsMap {
  const mods = legacyModules ?? {};
  const baseMap =
    ROLE_DEFAULT_ATOMIC_PERMISSIONS[baseRole] ?? ROLE_DEFAULT_ATOMIC_PERMISSIONS.user;
  const derived: AtomicPermissionsMap = { ...baseMap };

  for (const def of ATOMIC_PERMISSION_DEFINITIONS) {
    const modLevel = mods[def.legacyModule];
    if (modLevel === "FULL") {
      if (def.sensitivity === "critical" && baseRole !== "admin") {
        derived[def.key] = baseMap[def.key] ?? false;
      } else {
        derived[def.key] = true;
      }
    } else if (modLevel === "READ") {
      derived[def.key] = def.standardAction === "view";
    } else if (modLevel === "NONE") {
      derived[def.key] = false;
    }
  }

  return derived;
}

export function isPermissionEnvelope(value: unknown): value is PermissionEnvelope {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const obj = value as Record<string, unknown>;
  return (
    "atomic" in obj || "caps" in obj || "modules" in obj
  );
}

export function normalizePermissionsInput(
  input: unknown,
  baseRole = "user",
): {
  legacy: Record<string, LegacyAccessLevel>;
  legacyModules: Record<string, LegacyAccessLevel>;
  atomic: AtomicPermissionsMap;
  caps: Required<OperationalCaps>;
} {
  const defaultCaps =
    ROLE_DEFAULT_OPERATIONAL_CAPS[baseRole] ?? DEFAULT_ZERO_CAPS;

  if (!input || typeof input !== "object" || Array.isArray(input)) {
    const atomic = resolveAtomicPermissions(baseRole);
    const legacy = deriveLegacyModulesFromAtomic(atomic, baseRole);
    return {
      legacy,
      legacyModules: legacy,
      atomic,
      caps: defaultCaps,
    };
  }

  const obj = input as Record<string, unknown>;
  const keys = Object.keys(obj);

  // Fix 2: Handle empty object {}
  if (keys.length === 0) {
    const atomic = resolveAtomicPermissions(baseRole);
    const legacy = deriveLegacyModulesFromAtomic(atomic, baseRole);
    return {
      legacy,
      legacyModules: legacy,
      atomic,
      caps: defaultCaps,
    };
  }

  if (isPermissionEnvelope(input)) {
    const atomic = resolveAtomicPermissions(
      baseRole,
      input.atomic as AtomicPermissionsMap,
    );
    const caps = resolveOperationalCaps(
      baseRole,
      input.caps,
    );
    const legacy = input.modules ?? deriveLegacyModulesFromAtomic(atomic, baseRole);
    return { legacy, legacyModules: legacy, atomic, caps };
  }

  const isAtomicFlat = keys.some((k) => k.includes("."));

  if (isAtomicFlat) {
    const atomic = resolveAtomicPermissions(baseRole, obj as AtomicPermissionsMap);
    const legacy = deriveLegacyModulesFromAtomic(atomic, baseRole);
    return {
      legacy,
      legacyModules: legacy,
      atomic,
      caps: defaultCaps,
    };
  }

  const legacy = obj as Record<string, LegacyAccessLevel>;
  const atomic = deriveAtomicFromLegacyModules(legacy, baseRole);
  return {
    legacy,
    legacyModules: legacy,
    atomic,
    caps: defaultCaps,
  };
}

// ============================================================================
// ٧. مساعدات واجهة مصفوفة الصلاحيات والحوكمة (UI & Ergonomics Helpers)
// ============================================================================

export function getAtomicPermissionsByDomain(domain: DomainKey): AtomicPermissionDefinition[] {
  return ATOMIC_PERMISSION_DEFINITIONS.filter((def) => def.domain === domain);
}

export function getAtomicPermissionsByResource(
  domain: DomainKey,
  resource: string,
): AtomicPermissionDefinition[] {
  return ATOMIC_PERMISSION_DEFINITIONS.filter(
    (def) => def.domain === domain && def.resource === resource,
  );
}

export function searchAtomicPermissions(query?: string | null): AtomicPermissionDefinition[] {
  if (!query) return [...ATOMIC_PERMISSION_DEFINITIONS];
  const qTrim = query.trim();
  if (!qTrim) return [...ATOMIC_PERMISSION_DEFINITIONS];

  const normQ = normalizeSearchText(qTrim);
  const rawQ = qTrim.toLowerCase();

  // إذا كان الاستعلام يطابق مفتاحاً ذرياً كاملاً بدقة
  if (ATOMIC_PERMISSION_BY_KEY[rawQ]) {
    return [ATOMIC_PERMISSION_BY_KEY[rawQ]!];
  }

  return ATOMIC_PERMISSION_DEFINITIONS.filter((def) => {
    const normText = ATOMIC_PERMISSION_SEARCH_TEXTS.get(def.key);
    if (normText && normText.includes(normQ)) return true;

    return (
      def.key.toLowerCase().includes(rawQ) ||
      def.resource.toLowerCase().includes(rawQ) ||
      def.action.toLowerCase().includes(rawQ) ||
      def.label.toLowerCase().includes(rawQ) ||
      def.description.toLowerCase().includes(rawQ)
    );
  });
}

export function getDomainStats(
  arg1?: DomainKey | AtomicPermissionsMap | null,
  arg2?: DomainKey | AtomicPermissionsMap | null,
): {
  total: number;
  totalCount: number;
  granted: number;
  grantedCount: number;
  percent: number;
  percentage: number;
} {
  const domain = (typeof arg1 === "string" ? arg1 : typeof arg2 === "string" ? arg2 : "pos") as DomainKey;
  const permissions = (typeof arg1 === "object" && arg1 !== null ? arg1 : typeof arg2 === "object" && arg2 !== null ? arg2 : {}) as AtomicPermissionsMap;
  const defs = getAtomicPermissionsByDomain(domain);
  const total = defs.length;
  if (total === 0) {
    return {
      total: 0,
      totalCount: 0,
      granted: 0,
      grantedCount: 0,
      percent: 0,
      percentage: 0,
    };
  }

  const granted = defs.filter((d) => permissions && permissions[d.key] === true).length;
  const percent = Math.round((granted / total) * 100);
  return {
    total,
    totalCount: total,
    granted,
    grantedCount: granted,
    percent,
    percentage: percent,
  };
}

export interface AtomicOverrideDetail {
  overridden: boolean;
  granted: boolean;
  baseGranted: boolean;
}

export type AtomicOverrideStatus = AtomicOverrideDetail;

export function filterAtomicOverrides(
  current?: AtomicPermissionsMap | null,
  base?: AtomicPermissionsMap | null,
): Record<AtomicPermissionKey, AtomicOverrideDetail> {
  const result = {} as Record<AtomicPermissionKey, AtomicOverrideDetail>;
  const cur = current ?? {};
  const bas = base ?? {};

  for (const def of ATOMIC_PERMISSION_DEFINITIONS) {
    const baseVal = Boolean(bas[def.key]);
    const curVal = Boolean(cur[def.key]);
    const isOverridden = curVal !== baseVal;
    result[def.key] = {
      overridden: isOverridden,
      granted: curVal,
      baseGranted: baseVal,
    };
  }

  return result;
}

export function checkSodConflicts(
  permissions?: AtomicPermissionsMap | null,
): Array<{ group: string; conflictingKeys: [AtomicPermissionKey, AtomicPermissionKey];
}> {
  if (!permissions) return [];
  const conflicts: Array<{
    group: string;
    conflictingKeys: [AtomicPermissionKey, AtomicPermissionKey];
  }> = [];

  const groups = Array.from(
    new Set(ATOMIC_PERMISSION_DEFINITIONS.filter((d) => Boolean(d.sodGroup)).map((d) => d.sodGroup!)),
  );

  for (const grp of groups) {
    const groupedDefs = ATOMIC_PERMISSION_DEFINITIONS.filter((d) => d.sodGroup === grp);
    const active = groupedDefs.filter((d) => permissions[d.key] === true);

    if (active.length >= 2) {
      conflicts.push({
        group: grp,
        conflictingKeys: [active[0].key, active[1].key],
      });
    }
  }

  return conflicts;
}

// ============================================================================
// ٨. دوال التحقق من السقوف الرقمية (Caps Enforcement Helpers — Decimal Exact)
// ============================================================================

import Decimal from "decimal.js";

const STRICT_MONEY_INPUT_RE = /^\d+(\.\d+)?$/;

function parseMoneyDecimal(amount: string | number): Decimal | null {
  if (typeof amount === "number") {
    if (Number.isNaN(amount) || !Number.isFinite(amount) || amount < 0) return null;
    try {
      return new Decimal(amount);
    } catch {
      return null;
    }
  }
  if (typeof amount !== "string") return null;
  const trimmed = amount.trim();
  if (!trimmed || !STRICT_MONEY_INPUT_RE.test(trimmed)) return null;
  try {
    const dec = new Decimal(trimmed);
    return dec.isFinite() && !dec.isNegative() ? dec : null;
  } catch {
    return null;
  }
}

export function isDiscountPercentWithinCap(
  percent: number,
  caps?: OperationalCaps | null,
): boolean {
  if (typeof percent !== "number" || Number.isNaN(percent) || !Number.isFinite(percent) || percent < 0 || percent > 100) {
    return false;
  }
  if (!caps || caps.maxDiscountPercent === null || caps.maxDiscountPercent === undefined) return true;
  if (
    typeof caps.maxDiscountPercent !== "number" ||
    Number.isNaN(caps.maxDiscountPercent) ||
    !Number.isFinite(caps.maxDiscountPercent) ||
    caps.maxDiscountPercent < 0
  ) {
    return false;
  }
  return new Decimal(percent).lte(new Decimal(caps.maxDiscountPercent));
}

export function isDiscountAmountWithinCap(
  amountIqd: string | number,
  caps?: OperationalCaps | null,
): boolean {
  const num = parseMoneyDecimal(amountIqd);
  if (!num) return false;
  if (!caps || caps.maxDiscountAmountIqd === null || caps.maxDiscountAmountIqd === undefined) return true;
  const cap = parseMoneyDecimal(caps.maxDiscountAmountIqd);
  if (!cap) return false;
  return num.lte(cap);
}

export function isCreditSaleWithinCap(
  creditAmountIqd: string | number,
  caps?: OperationalCaps | null,
): boolean {
  const num = parseMoneyDecimal(creditAmountIqd);
  if (!num) return false;
  if (!caps || caps.maxCreditSaleLimitIqd === null || caps.maxCreditSaleLimitIqd === undefined) return true;
  const cap = parseMoneyDecimal(caps.maxCreditSaleLimitIqd);
  if (!cap) return false;
  return num.lte(cap);
}

export function isPaymentVoucherWithinCap(
  voucherAmountIqd: string | number,
  caps?: OperationalCaps | null,
): boolean {
  const num = parseMoneyDecimal(voucherAmountIqd);
  if (!num) return false;
  if (!caps || caps.maxPaymentVoucherAmountIqd === null || caps.maxPaymentVoucherAmountIqd === undefined) return true;
  const cap = parseMoneyDecimal(caps.maxPaymentVoucherAmountIqd);
  if (!cap) return false;
  return num.lte(cap);
}

export function isExpenseWithinCap(
  expenseAmountIqd: string | number,
  caps?: OperationalCaps | null,
): boolean {
  const num = parseMoneyDecimal(expenseAmountIqd);
  if (!num) return false;
  if (!caps || caps.maxExpenseVoucherAmountIqd === null || caps.maxExpenseVoucherAmountIqd === undefined) return true;
  const cap = parseMoneyDecimal(caps.maxExpenseVoucherAmountIqd);
  if (!cap) return false;
  return num.lte(cap);
}

export function isRefundWithinCap(
  refundAmountIqd: string | number,
  caps?: OperationalCaps | null,
): boolean {
  const num = parseMoneyDecimal(refundAmountIqd);
  if (!num) return false;
  if (!caps || caps.maxRefundAmountIqd === null || caps.maxRefundAmountIqd === undefined) return true;
  const cap = parseMoneyDecimal(caps.maxRefundAmountIqd);
  if (!cap) return false;
  return num.lte(cap);
}

export function isServiceChargeWithinCap(
  chargeAmountIqd: string | number,
  caps?: OperationalCaps | null,
  isOwner = false,
): boolean {
  const num = parseMoneyDecimal(chargeAmountIqd);
  if (!num) return false;
  if (num.eq(0)) return true;
  if (isOwner) return true;
  if (!caps || caps.maxServiceChargeAmountIqd == null) return true;
  const cap = parseMoneyDecimal(caps.maxServiceChargeAmountIqd);
  if (!cap || !cap.gt(0)) return false;
  return num.lte(cap);
}


export interface ResourceMetadata {
  domain: DomainKey;
  resource: string;
  label: string;
  labelAr: string;
  description: string;
  descriptionAr: string;
  iconName: string;
}

const BASE_RESOURCE_METADATA: Record<string, ResourceMetadata> = {
  // pos
  "pos.shift": { domain: "pos", resource: "shift", label: "ورديات الصندوق وجرد Z", labelAr: "ورديات الصندوق وجرد Z", description: "فتح وإغلاق الورديات، جرد النقدية، وتقارير Z اليومية", descriptionAr: "فتح وإغلاق الورديات، جرد النقدية، وتقارير Z اليومية", iconName: "Clock" },
  "pos.invoice": { domain: "pos", resource: "invoice", label: "فواتير المبيعات الفورية", labelAr: "فواتير المبيعات الفورية", description: "إصدار، تعديل، إلغاء، طباعة، وتصدير إيصالات وفواتير الكاشير", descriptionAr: "إصدار، تعديل، إلغاء، طباعة، وتصدير إيصالات وفواتير الكاشير", iconName: "Receipt" },
  "pos.return": { domain: "pos", resource: "return", label: "المرتجع والاستبدال الفوري", labelAr: "المرتجع والاستبدال الفوري", description: "إصدار مرتجع مبيعات بفاتورة أو بدون، استبدال الأصناف، واعتماد الاسترداد", descriptionAr: "إصدار مرتجع مبيعات بفاتورة أو بدون، استبدال الأصناف، واعتماد الاسترداد", iconName: "RotateCcw" },
  "pos.discount": { domain: "pos", resource: "discount", label: "خصومات نقطة البيع", labelAr: "خصومات نقطة البيع", description: "تطبيق الخصم التجاري اليدوي وتجاوز سقف الخصم المصرح به", descriptionAr: "تطبيق الخصم التجاري اليدوي وتجاوز سقف الخصم المصرح به", iconName: "Percent" },
  "pos.price": { domain: "pos", resource: "price", label: "تسعير وبنود الفاتورة", labelAr: "تسعير وبنود الفاتورة", description: "تعديل أسعار بيع الأصناف يدوياً وتجاوز السعر النظامي بالوردية", descriptionAr: "تعديل أسعار بيع الأصناف يدوياً وتجاوز السعر النظامي بالوردية", iconName: "Tag" },
  "pos.drawer": { domain: "pos", resource: "drawer", label: "درج النقدية والخزينة", labelAr: "درج النقدية والخزينة", description: "فتح درج النقدية يدوياً بدون عملية بيع ومطابقة النقدية", descriptionAr: "فتح درج النقدية يدوياً بدون عملية بيع ومطابقة النقدية", iconName: "DollarSign" },
  "pos.digital_card": { domain: "pos", resource: "digital_card", label: "البطاقات الرقمية والشحن", labelAr: "البطاقات الرقمية والشحن", description: "بيع وشحن وطباعة أكواد بطاقات الإنترنت والاتصالات", descriptionAr: "بيع وشحن وطباعة أكواد بطاقات الإنترنت والاتصالات", iconName: "CreditCard" },
  "pos.operations": { domain: "pos", resource: "operations", label: "العمليات الاستثنائية للكاشير", labelAr: "العمليات الاستثنائية للكاشير", description: "تعليق واسترجاع الفواتير، تقسيم الفاتورة، والبيع الآجل على الحساب", descriptionAr: "تعليق واسترجاع الفواتير، تقسيم الفاتورة، والبيع الآجل على الحساب", iconName: "Sliders" },

  // reception
  "reception.order": { domain: "reception", resource: "order", label: "أوامر الشغل وطلبات العملاء", labelAr: "أوامر الشغل وطلبات العملاء", description: "فتح، تعديل، إلغاء، طباعة، وتسليم أوامر الشغل الفنية للعميل", descriptionAr: "فتح، تعديل، إلغاء، طباعة، وتسليم أوامر الشغل الفنية للعميل", iconName: "ClipboardList" },
  "reception.deposit": { domain: "reception", resource: "deposit", label: "العربون والدفعات المقدمة", labelAr: "العربون والدفعات المقدمة", description: "قبض العربون، ترحيل الدفعة المقدمة، واسترداد أو إلغاء العربون", descriptionAr: "قبض العربون، ترحيل الدفعة المقدمة، واسترداد أو إلغاء العربون", iconName: "Coins" },
  "reception.proof": { domain: "reception", resource: "proof", label: "البروفات والتصاميم الفنية", labelAr: "البروفات والتصاميم الفنية", description: "رفع واستعراض نماذج التصميم واعتماد بروفة الطباعة قبل التنفيذ", descriptionAr: "رفع واستعراض نماذج التصميم واعتماد بروفة الطباعة قبل التنفيذ", iconName: "Image" },
  "reception.quote": { domain: "reception", resource: "quote", label: "عروض أسعار الاستقبال", labelAr: "عروض أسعار الاستقبال", description: "إنشاء وطباعة عروض الأسعار التقديرية لخدمات الطباعة والتصميم", descriptionAr: "إنشاء وطباعة عروض الأسعار التقديرية لخدمات الطباعة والتصميم", iconName: "FileText" },
  "reception.customer": { domain: "reception", resource: "customer", label: "عملاء الاستقبال والزيارات", labelAr: "عملاء الاستقبال والزيارات", description: "تسجيل بيانات العملاء الجدد ومتابعة متطلباتهم الفنية", descriptionAr: "تسجيل بيانات العملاء الجدد ومتابعة متطلباتهم الفنية", iconName: "UserCheck" },

  // workshop
  "workshop.job": { domain: "workshop", resource: "job", label: "أوامر التشغيل والماكينات", labelAr: "أوامر التشغيل والماكينات", description: "جدولة، تشغيل، تعيين الماكينات والفنيين، وإتمام أوامر الإنتاج الصناعي", descriptionAr: "جدولة، تشغيل، تعيين الماكينات والفنيين، وإتمام أوامر الإنتاج الصناعي", iconName: "Wrench" },
  "workshop.material": { domain: "workshop", resource: "material", label: "استهلاك المواد الخام", labelAr: "استهلاك المواد الخام", description: "صرف وإثبات استهلاك الورق والأحبار والخامات من المستودع", descriptionAr: "صرف وإثبات استهلاك الورق والأحبار والخامات من المستودع", iconName: "Layers" },
  "workshop.waste": { domain: "workshop", resource: "waste", label: "الهالك والتالف الصناعي", labelAr: "الهالك والتالف الصناعي", description: "إثبات وتوثيق هالك الطباعة والتالف واعتماد نسب الفاقد", descriptionAr: "إثبات وتوثيق هالك الطباعة والتالف واعتماد نسب الفاقد", iconName: "Trash2" },
  "workshop.rework": { domain: "workshop", resource: "rework", label: "إعادة التشغيل والجودة", labelAr: "إعادة التشغيل والجودة", description: "طلب واعتماد إعادة الطباعة وفحص ومعايرة الجودة قبل التسليم", descriptionAr: "طلب واعتماد إعادة الطباعة وفحص ومعايرة الجودة قبل التسليم", iconName: "RefreshCw" },
  "workshop.queue": { domain: "workshop", resource: "queue", label: "خطوط الإنتاج والجدولة", labelAr: "خطوط الإنتاج والجدولة", description: "إعادة ترتيب أولويات التشغيل وجدولة مواعيد التسليم الفني", descriptionAr: "إعادة ترتيب أولويات التشغيل وجدولة مواعيد التسليم الفني", iconName: "ListOrdered" },
  "workshop.pricing": { domain: "workshop", resource: "pricing", label: "معادلات تسعير الطباعة", labelAr: "معادلات تسعير الطباعة", description: "استعراض وتعديل تكاليف التشغيل وجداول تسعير خدمات المطبعة", descriptionAr: "استعراض وتعديل تكاليف التشغيل وجداول تسعير خدمات المطبعة", iconName: "Calculator" },

  // inventory
  "inventory.item": { domain: "inventory", resource: "item", label: "كتالوج الأصناف والمنتجات", labelAr: "كتالوج الأصناف والمنتجات", description: "إضافة، تعديل، أرشفة، وتصدير الأصناف وتوليد ملصقات الباركود", descriptionAr: "إضافة، تعديل، أرشفة، وتصدير الأصناف وتوليد ملصقات الباركود", iconName: "Package" },
  "inventory.balance": { domain: "inventory", resource: "balance", label: "الأرصدة وحركات المخزون", labelAr: "الأرصدة وحركات المخزون", description: "استعراض كميات وأرصدة الفروع، تتبع حركات الصنف، وتصدير كشف الجرد", descriptionAr: "استعراض كميات وأرصدة الفروع، تتبع حركات الصنف، وتصدير كشف الجرد", iconName: "BarChart3" },
  "inventory.transfer": { domain: "inventory", resource: "transfer", label: "المناقلات بين الفروع", labelAr: "المناقلات بين الفروع", description: "إنشاء، إرسال، شحن، واستلام بضاعة المناقلات بين المستودعات", descriptionAr: "إنشاء، إرسال، شحن، واستلام بضاعة المناقلات بين المستودعات", iconName: "ArrowLeftRight" },
  "inventory.stocktake": { domain: "inventory", resource: "stocktake", label: "الجرد الدوري والمفاجئ", labelAr: "الجرد الدوري والمفاجئ", description: "فتح دورات الجرد، تسجيل العد الفعلي، اعتماد الفروقات، وتسوية المخزون", descriptionAr: "فتح دورات الجرد، تسجيل العد الفعلي، اعتماد الفروقات، وتسوية المخزون", iconName: "CheckSquare" },
  "inventory.adjustment": { domain: "inventory", resource: "adjustment", label: "تسويات المخزون المباشرة", labelAr: "تسويات المخزون المباشرة", description: "إجراء تسويات مخزنية مباشرة للكميات وتعديل الأرصدة المستندية", descriptionAr: "إجراء تسويات مخزنية مباشرة للكميات وتعديل الأرصدة المستندية", iconName: "SlidersHorizontal" },
  "inventory.scrap": { domain: "inventory", resource: "scrap", label: "الهالك وإتلاف المخزون", labelAr: "الهالك وإتلاف المخزون", description: "إثبات واعتماد شطب وإتلاف الأصناف التالفة والمنتهية الصلاحية", descriptionAr: "إثبات واعتماد شطب وإتلاف الأصناف التالفة والمنتهية الصلاحية", iconName: "ArchiveX" },
  "inventory.barcode": { domain: "inventory", resource: "barcode", label: "طباعة ملصقات الباركود", labelAr: "طباعة ملصقات الباركود", description: "تصميم وطباعة ملصقات الباركود وباركود الرفوف للأصناف", descriptionAr: "تصميم وطباعة ملصقات الباركود وباركود الرفوف للأصناف", iconName: "ScanLine" },
  "inventory.consignment": { domain: "inventory", resource: "consignment", label: "بضاعة الأمانة", labelAr: "بضاعة الأمانة", description: "استلام بضاعة أمانة من الموردين، تسوية مبيعاتها، وإعادتها", descriptionAr: "استلام بضاعة أمانة من الموردين، تسوية مبيعاتها، وإعادتها", iconName: "HandCoins" },

  // purchasing
  "purchasing.supplier": { domain: "purchasing", resource: "supplier", label: "سجل الموردين والتجار", labelAr: "سجل الموردين والتجار", description: "إضافة وتعديل بيانات الموردين، كشوف الحسابات، وحظر التعامل", descriptionAr: "إضافة وتعديل بيانات الموردين، كشوف الحسابات، وحظر التعامل", iconName: "Truck" },
  "purchasing.po": { domain: "purchasing", resource: "po", label: "أوامر الشراء الرسمية", labelAr: "أوامر الشراء الرسمية", description: "إنشاء، تعديل، إلغاء، اعتماد، وطباعة أوامر الشراء للموردين", descriptionAr: "إنشاء، تعديل، إلغاء، اعتماد، وطباعة أوامر الشراء للموردين", iconName: "FileCheck2" },
  "purchasing.grn": { domain: "purchasing", resource: "grn", label: "أذونات استلام البضاعة GRN", labelAr: "أذونات استلام البضاعة GRN", description: "إثبات استلام الشحنات، فحص الجودة، وعكس أذونات الاستلام", descriptionAr: "إثبات استلام الشحنات، فحص الجودة، وعكس أذونات الاستلام", iconName: "PackageCheck" },
  "purchasing.invoice": { domain: "purchasing", resource: "invoice", label: "فواتير المشتريات والمطابقة", labelAr: "فواتير المشتريات والمطابقة", description: "تسجيل فواتير الموردين، المطابقة الثلاثية، واعتماد الفواتير للصرف", descriptionAr: "تسجيل فواتير الموردين، المطابقة الثلاثية، واعتماد الفواتير للصرف", iconName: "FileSpreadsheet" },
  "purchasing.return": { domain: "purchasing", resource: "return", label: "مرتجعات المشتريات للموردين", labelAr: "مرتجعات المشتريات للموردين", description: "إنشاء مرتجع بضاعة للمورد، إصدار إشعار مدين، واعتماد الاسترداد", descriptionAr: "إنشاء مرتجع بضاعة للمورد، إصدار إشعار مدين، واعتماد الاسترداد", iconName: "Undo2" },
  "purchasing.payment": { domain: "purchasing", resource: "payment", label: "مدفوعات ومستحقات الموردين", labelAr: "مدفوعات ومستحقات الموردين", description: "طلب واعتماد مدفوعات الموردين وجدولة الديون والتحويلات", descriptionAr: "طلب واعتماد مدفوعات الموردين وجدولة الديون والتحويلات", iconName: "Wallet" },
  "purchasing.charges": { domain: "purchasing", resource: "charges", label: "تكاليف الشحن والجمارك", labelAr: "تكاليف الشحن والجمارك", description: "توزيع مصاريف الشحن والتخليص الجمركي على تكلفة المخزون", descriptionAr: "توزيع مصاريف الشحن والتخليص الجمركي على تكلفة المخزون", iconName: "Ship" },

  // treasury
  "treasury.cashbox": { domain: "treasury", resource: "cashbox", label: "الخزائن والصناديق والأرصدة", labelAr: "الخزائن والصناديق والأرصدة", description: "استعراض أرصدة الخزائن والبنوك، التحويل النقدي، والمطابقة الدورية", descriptionAr: "استعراض أرصدة الخزائن والبنوك، التحويل النقدي، والمطابقة الدورية", iconName: "Landmark" },
  "treasury.voucher_in": { domain: "treasury", resource: "voucher_in", label: "سندات القبض النقدية والبنكية", labelAr: "سندات القبض النقدية والبنكية", description: "تحرير، طباعة، وإلغاء سندات القبض النقدية والبنكية", descriptionAr: "تحرير، طباعة، وإلغاء سندات القبض النقدية والبنكية", iconName: "ArrowDownToLine" },
  "treasury.voucher_out": { domain: "treasury", resource: "voucher_out", label: "سندات الصرف والمدفوعات", labelAr: "سندات الصرف والمدفوعات", description: "تحرير، اعتماد، طباعة، وإلغاء سندات الصرف والشيكات", descriptionAr: "تحرير، اعتماد، طباعة، وإلغاء سندات الصرف والشيكات", iconName: "ArrowUpFromLine" },
  "treasury.voucher": { domain: "treasury", resource: "voucher", label: "طباعة وأرشفة السندات", labelAr: "طباعة وأرشفة السندات", description: "طباعة وتصدير نماذج السندات المالية الرسمية المعتمدة", descriptionAr: "طباعة وتصدير نماذج السندات المالية الرسمية المعتمدة", iconName: "Printer" },
  "treasury.expense": { domain: "treasury", resource: "expense", label: "المصروفات التشغيلية والنثريات", labelAr: "المصروفات التشغيلية والنثريات", description: "تسجيل، تصنيف، واعتماد طلبات المصروفات التشغيلية والإدارية", descriptionAr: "تسجيل، تصنيف، واعتماد طلبات المصروفات التشغيلية والإدارية", iconName: "CreditCard" },
  "treasury.transfer": { domain: "treasury", resource: "transfer", label: "المناقلات والتحويلات المالية", labelAr: "المناقلات والتحويلات المالية", description: "تنفيذ واعتماد التحويلات المالية بين الصناديق والحسابات البنكية", descriptionAr: "تنفيذ واعتماد التحويلات المالية بين الصناديق والحسابات البنكية", iconName: "Repeat" },
  "treasury.shift": { domain: "treasury", resource: "shift", label: "تسوية وتصفية الورديات", labelAr: "تسوية وتصفية الورديات", description: "مطابقة إيرادات الورديات مع نقدية الصندوق وترحيل الفروقات", descriptionAr: "مطابقة إيرادات الورديات مع نقدية الصندوق وترحيل الفروقات", iconName: "Scale" },
  "treasury.period": { domain: "treasury", resource: "period", label: "إقفال الفترات والسنة المالية", labelAr: "إقفال الفترات والسنة المالية", description: "قفل الشهر المحاسبي، إعادة فتح الفترات، وإجراء إقفال السنة المالية", descriptionAr: "إقفال الشهر المحاسبي، إعادة فتح الفترات، وإجراء إقفال السنة المالية", iconName: "Lock" },

  // fieldsales
  "fieldsales.customer": { domain: "fieldsales", resource: "customer", label: "العملاء والحسابات التجارية", labelAr: "العملاء والحسابات التجارية", description: "إضافة وتعديل العملاء، استخراج كشف الحساب، وتحديد سقف الائتمان", descriptionAr: "إضافة وتعديل العملاء، استخراج كشف الحساب، وتحديد سقف الائتمان", iconName: "Building2" },
  "fieldsales.quote": { domain: "fieldsales", resource: "quote", label: "عروض الأسعار والمفاوضات", labelAr: "عروض الأسعار والمفاوضات", description: "إنشاء، تعديل، تطبيق الخصم، طباعة، وتحويل عروض الأسعار لفواتير", descriptionAr: "إنشاء، تعديل، تطبيق الخصم، طباعة، وتحويل عروض الأسعار لفواتير", iconName: "FileSignature" },
  "fieldsales.order": { domain: "fieldsales", resource: "order", label: "طلبيات المبيعات وعقود التوريد", labelAr: "طلبيات المبيعات وعقود التوريد", description: "إنشاء، اعتماد، وتنفيذ طلبيات البيع التجارية وعقود التوريد", descriptionAr: "إنشاء، اعتماد، وتنفيذ طلبيات البيع التجارية وعقود التوريد", iconName: "ShoppingBag" },
  "fieldsales.visit": { domain: "fieldsales", resource: "visit", label: "الزيارات الميدانية والمتابعة", labelAr: "الزيارات الميدانية والمتابعة", description: "تسجيل زيارات المناديب للعملاء، متابعة التحصيل، وخطط السير", descriptionAr: "تسجيل زيارات المناديب للعملاء، متابعة التحصيل، وخطط السير", iconName: "MapPin" },
  "fieldsales.statement": { domain: "fieldsales", resource: "statement", label: "كشوفات الحساب والمطابقات", labelAr: "كشوفات الحساب والمطابقات", description: "استعراض وطباعة كشوفات حساب العملاء ومطابقة الأرصدة", descriptionAr: "استعراض وطباعة كشوفات حساب العملاء ومطابقة الأرصدة", iconName: "FileText" },
  "fieldsales.price_tier": { domain: "fieldsales", resource: "price_tier", label: "شرائح الأسعار والخصومات", labelAr: "شرائح الأسعار والخصومات", description: "استعراض وتطبيق فئات الأسعار الخاصة بالجملة والتجار", descriptionAr: "استعراض وتطبيق فئات الأسعار الخاصة بالجملة والتجار", iconName: "Tags" },

  // delivery
  "delivery.dispatch": { domain: "delivery", resource: "dispatch", label: "بوالص الشحن والإرساليات", labelAr: "بوالص الشحن والإرساليات", description: "إنشاء بوالص الشحن، تعيين السائق، طباعة البوليصة، وإلغاء الشحنة", descriptionAr: "إنشاء بوالص الشحن، تعيين السائق، طباعة البوليصة، وإلغاء الشحنة", iconName: "Navigation" },
  "delivery.parcel": { domain: "delivery", resource: "parcel", label: "تتبع الطرود والشحنات", labelAr: "تتبع الطرود والشحنات", description: "متابعة مسار الشحنات، تحديث مراحل التسليم، وتوثيق محاولات التوصيل", descriptionAr: "متابعة مسار الشحنات، تحديث مراحل التسليم، وتوثيق محاولات التوصيل", iconName: "Box" },
  "delivery.proof": { domain: "delivery", resource: "proof", label: "إثبات التسليم للعميل", labelAr: "إثبات التسليم للعميل", description: "تأكيد التسليم التام، إثبات التسليم الجزئي، وتوثيق التوقيع والصورة", descriptionAr: "تأكيد التسليم التام، إثبات التسليم الجزئي، وتوثيق التوقيع والصورة", iconName: "BadgeCheck" },
  "delivery.failure": { domain: "delivery", resource: "failure", label: "الشحنات الراجعة والمتعثرة", labelAr: "الشحنات الراجعة والمتعثرة", description: "تسجيل أسباب تعذر التسليم، إرجاع الشحنة للمستودع، وجدولة إعادة التوصيل", descriptionAr: "تسجيل أسباب تعذر التسليم، إرجاع الشحنة للمستودع، وجدولة إعادة التوصيل", iconName: "AlertOctagon" },
  "delivery.cod": { domain: "delivery", resource: "cod", label: "مبالغ الدفع عند الاستلام COD", labelAr: "مبالغ الدفع عند الاستلام COD", description: "استعراض وتوريد مبالغ الـ COD المحصلة من السائقين للخزينة", descriptionAr: "استعراض وتوريد مبالغ الـ COD المحصلة من السائقين للخزينة", iconName: "Banknote" },
  "delivery.shortfall": { domain: "delivery", resource: "shortfall", label: "تسوية عجز وفروقات التوصيل", labelAr: "تسوية عجز وفروقات التوصيل", description: "إثبات وتعيين عجز السائقين وتسوية أو شطب الفروقات اللوجستية", descriptionAr: "إثبات وتعيين عجز السائقين وتسوية أو شطب الفروقات اللوجستية", iconName: "AlertTriangle" },

  // hr
  "hr.employee": { domain: "hr", resource: "employee", label: "ملفات الموظفين والكوادر", labelAr: "ملفات الموظفين والكوادر", description: "إضافة، تعديل، إنهاء الخدمة، إدارة الوثائق، ورؤية تفاصيل الرواتب", descriptionAr: "إضافة، تعديل، إنهاء الخدمة، إدارة الوثائق، ورؤية تفاصيل الرواتب", iconName: "Users" },
  "hr.attendance": { domain: "hr", resource: "attendance", label: "الحضور وأجهزة البصمة", labelAr: "الحضور وأجهزة البصمة", description: "سجلات البصمة، التعديل اليدوي، اعتماد التجاوزات، ومزامنة أجهزة الحضور", descriptionAr: "سجلات البصمة، التعديل اليدوي، اعتماد التجاوزات، ومزامنة أجهزة الحضور", iconName: "Fingerprint" },
  "hr.leave": { domain: "hr", resource: "leave", label: "الإجازات والمغادرات", labelAr: "الإجازات والمغادرات", description: "تقديم طلبات الإجازات، استعراض الأرصدة، واعتماد أو رفض الإجازات", descriptionAr: "تقديم طلبات الإجازات، استعراض الأرصدة، واعتماد أو رفض الإجازات", iconName: "CalendarDays" },
  "hr.payroll": { domain: "hr", resource: "payroll", label: "مسير الرواتب والأجور والسلف", labelAr: "مسير الرواتب والأجور والسلف", description: "احتساب مسير الرواتب، خصم الغيابات، اعتماد وصرف الرواتب، وإدارة السلف", descriptionAr: "احتساب مسير الرواتب، خصم الغيابات، اعتماد وصرف الرواتب، وإدارة السلف", iconName: "BadgeDollarSign" },
  "hr.commission": { domain: "hr", resource: "commission", label: "عمولات وحوافز المبيعات", labelAr: "عمولات وحوافز المبيعات", description: "احتساب عمولات المناديب، اعتماد الترحيل، وصرف الحوافز", descriptionAr: "احتساب عمولات المناديب، اعتماد الترحيل، وصرف الحوافز", iconName: "Award" },

  // governance
  "governance.user": { domain: "governance", resource: "user", label: "إدارة المستخدمين والحسابات", labelAr: "إدارة المستخدمين والحسابات", description: "إضافة وتعديل الحسابات، تجميد المستخدم، وإعادة تعيين كلمات المرور و2FA", descriptionAr: "إضافة وتعديل الحسابات، تجميد المستخدم، وإعادة تعيين كلمات المرور و2FA", iconName: "UserCog" },
  "governance.role": { domain: "governance", resource: "role", label: "مصفوفة الأدوار والصلاحيات", labelAr: "مصفوفة الأدوار والصلاحيات", description: "إنشاء، تعديل، تخصيص، وحذف الأدوار ومصفوفات الصلاحيات والسقوف", descriptionAr: "إنشاء، تعديل، تخصيص، وحذف الأدوار ومصفوفات الصلاحيات والسقوف", iconName: "Shield" },
  "governance.branch": { domain: "governance", resource: "branch", label: "الفروع ومراكز التكلفة", labelAr: "الفروع ومراكز التكلفة", description: "إضافة وتعديل بيانات الفروع، المستودعات، وتراخيص التشغيل", descriptionAr: "إضافة وتعديل بيانات الفروع، المستودعات، وتراخيص التشغيل", iconName: "Building" },
  "governance.audit": { domain: "governance", resource: "audit", label: "سجلات التدقيق الأمني والرقابة", labelAr: "سجلات التدقيق الأمني والرقابة", description: "استعراض سجل الحركات، تدقيق الموافقات الذاتية، وتصدير التقارير الرقابية", descriptionAr: "استعراض سجل الحركات، تدقيق الموافقات الذاتية، وتصدير التقارير الرقابية", iconName: "ShieldAlert" },
  "governance.settings": { domain: "governance", resource: "settings", label: "إعدادات النظام وسياسات العمل", labelAr: "إعدادات النظام وسياسات العمل", description: "التحكم في سياسات النظام، أسعار الصرف، خوادم الطباعة، والتكاملات", descriptionAr: "التحكم في سياسات النظام، أسعار الصرف، خوادم الطباعة، والتكاملات", iconName: "Settings" },
  "governance.backup": { domain: "governance", resource: "backup", label: "النسخ الاحتياطي والاستعادة", labelAr: "النسخ الاحتياطي والاستعادة", description: "توليد وتأمين وتنزيل النسخ الاحتياطية وإجراء الاستعادة", descriptionAr: "توليد وتأمين وتنزيل النسخ الاحتياطية وإجراء الاستعادة", iconName: "DatabaseBackup" },
  "governance.decisions": { domain: "governance", resource: "decisions", label: "القرارات والتعاميم الإدارية", labelAr: "القرارات والتعاميم الإدارية", description: "إصدار وإدارة القرارات والتعاميم الإدارية الرسمية للشركة", descriptionAr: "إصدار وإدارة القرارات والتعاميم الإدارية الرسمية للشركة", iconName: "ScrollText" },
  "governance.executive": { domain: "governance", resource: "executive", label: "اللوحات والمؤشرات التنفيذية", labelAr: "اللوحات والمؤشرات التنفيذية", description: "استعراض مؤشرات الأداء العليا KPI وتقارير المبيعات الشاملة", descriptionAr: "استعراض مؤشرات الأداء العليا KPI وتقارير المبيعات الشاملة", iconName: "TrendingUp" },
  "governance.cost_margin": { domain: "governance", resource: "cost_margin", label: "أسعار التكلفة وهوامش الأرباح", labelAr: "أسعار التكلفة وهوامش الأرباح", description: "كشف تكاليف الشراء وهوامش الربح الصافية بالفواتير والمنتجات", descriptionAr: "كشف تكاليف الشراء وهوامش الربح الصافية بالفواتير والمنتجات", iconName: "BadgePercent" },
  "governance.limit": { domain: "governance", resource: "limit", label: "تجاوز السقوف والضوابط (Break-Glass)", labelAr: "تجاوز السقوف والضوابط (Break-Glass)", description: "إجازة وتمرير العمليات الاستثنائية التي تتجاوز السقوف الرقمية المحددة", descriptionAr: "إجازة وتمرير العمليات الاستثنائية التي تتجاوز السقوف الرقمية المحددة", iconName: "KeyRound" },
};

export const RESOURCE_METADATA: Record<string, ResourceMetadata> = {
  ...BASE_RESOURCE_METADATA,
  ...ENTERPRISE_RESOURCE_METADATA,
};

