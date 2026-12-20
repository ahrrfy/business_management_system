/**
 * terms — القاموسُ الموحَّد لمفهومَين اثنين لا غير: **القناة** و**طريقة الدفع** (٢/٩/٢٦).
 *
 * ═══════════════════════ لماذا وُجد هذا الملفّ ═══════════════════════
 * القياسُ الذي سبقه (جردٌ على الشيفرة لا تقدير):
 *   · **القناة** مُعرَّفةٌ **سبعَ مرّات** في المخطّط والمشترَك — إحداها **نسخةٌ حرفية** من أخرى
 *     (`tasks.sourceChannel` ≡ `conversations.convChannel`، والتعليقُ فوقها يقولها صراحةً:
 *     «نَفس تِعداد convChannel»). سبعةُ تعدادات ⇒ سبعُ قوائم قيمٍ مختلفة الطول والترتيب.
 *   · **طريقةُ الدفع** مُعرَّفةٌ **١٤ مرّة** في `client/**` وحدها (زائدَ ٣ في `server/**`)،
 *     وقد **انحرفت فعلاً** — لا نظرياً: خمسُ قيمٍ تحمل اسمَين مختلفَين أو أكثر (الجدول أدناه).
 *
 * القاموسُ هذا **إضافةٌ لا هدم**: لم يُحذَف قاموسٌ قائم ولم يُعدَّل. الوصلُ (استهلاكُ الشاشات
 * منه) وتقاعدُ القواميس المنجرفة **موجةٌ لاحقة** — وهذا الجدولُ هو دليلُها.
 *
 * ═══════════════════════ جدول الانحرافات المرصودة ═══════════════════════
 * **أ) طريقة الدفع — قيمةٌ واحدة بأسماءٍ متعدّدة:**
 *
 * | القيمة   | الاسم                | الموضع (file:line)                                                       |
 * |----------|----------------------|--------------------------------------------------------------------------|
 * | CASH     | «نقدي»               | الأغلبيّة — `client/src/lib/paymentMethod.ts:18` وأحدَ عشرَ موضعاً غيره     |
 * | CASH     | «نقداً»              | `client/src/pages/Payroll.tsx:75`                                        |
 * | CASH     | «نقداً من الدرج»     | `client/src/components/hr/EmployeeAdvanceRepaymentPanel.tsx:67` · `client/src/components/returns/ReturnComposer.tsx:40` |
 * | CASH     | «نقداً من الخزينة»   | `client/src/lib/terminationSettlement.ts:96`                             |
 * | CASH     | «النقد»              | `client/src/pages/Reconcile.tsx:839`                                     |
 * | CARD     | «بطاقة»              | الأغلبيّة                                                                 |
 * | CARD     | «بطاقة/حساب مصرفي»   | `client/src/pages/Payroll.tsx:75`                                        |
 * | CARD     | «على البطاقة»        | `client/src/components/returns/ReturnComposer.tsx:40`                    |
 * | CHECK    | «صك»                 | `client/src/lib/paymentMethod.ts:20` · `client/src/lib/printing/shiftRaster.ts:18` · `client/src/pages/CustomerStatement.tsx:73` · `server/services/treasury/helpers.ts:12` |
 * | CHECK    | «صكّ» (بشدّة)         | `client/src/components/vouchers/voucherUiPolicy.ts:74` — **حرفٌ واحد يفرّق** |
 * | TRANSFER | «تحويل»              | الأغلبيّة                                                                 |
 * | TRANSFER | «تحويل مصرفي»        | `client/src/components/vouchers/voucherUiPolicy.ts:75` · `client/src/pages/Payroll.tsx:75` · `EmployeeAdvanceRepaymentPanel.tsx:67` |
 * | WALLET   | «محفظة»              | الأغلبيّة                                                                 |
 * | WALLET   | «محفظة دفع»          | `client/src/pages/Payroll.tsx:75` · `EmployeeAdvanceRepaymentPanel.tsx:67` |
 *
 * **ب) طريقة الدفع — قاموسٌ ناقصٌ أو زائدٌ عن أخيه:**
 *   · `client/src/pages/Expenses.tsx:81` — أضاف **ACCRUAL** («استحقاق») وأسقط **TELECOM**
 *     و**EXCHANGE**. وهو الوحيدُ المحقّ في ACCRUAL: العمود `expenses.expensePaymentMethod`
 *     يحملها فعلاً بينما `receipts.paymentMethod` لا. ⇒ الاتّحادُ يلزمه القيمتان معاً.
 *   · `client/src/pages/PrintPOS.tsx:125` — ثلاثُ قيمٍ فقط (CASH/CARD/TRANSFER) بلا WALLET.
 *   · `client/src/components/financial/FinancialSourceBadge.tsx:44` — **يخلط مفهومَين** في
 *     قاموسٍ واحد: `DRAWER`/`TREASURY`/`BANK`/`STOCK` (مصدرُ المال) مع `CASH`/`CARD`/… (طريقتُه).
 *   · `client/src/pages/Purchases.tsx:57` — الرمزُ `CASH` نفسه يعني هناك **نوع التسوية**
 *     (نقدي مقابل آجل) لا طريقةَ الدفع. ⇒ عند الوصل: لا تُبدَّل هذه بقاموسنا.
 *
 * **ج) القناة — قيمةٌ واحدة باسمَين:**
 *
 * | القيمة  | الاسم           | الموضع                                                   |
 * |---------|-----------------|----------------------------------------------------------|
 * | WALK_IN | «حضوري»         | `shared/receptionChannel.ts:58` · `server/services/reportsProductionService.ts:247` |
 * | WALK_IN | «زيارة مباشرة»  | `shared/salesPipeline.ts:20`                              |
 * | PHONE   | «هاتف»          | `shared/receptionChannel.ts:62`                           |
 * | PHONE   | «اتصال هاتفي»   | `shared/salesPipeline.ts:21`                              |
 * | STORE   | «المتجر»        | `shared/receptionChannel.ts:63`                           |
 * | STORE   | «المتجر الإلكتروني» | `shared/invoiceChannel.ts:20` · `client/src/pages/Offers.tsx:47` |
 * | STORE   | «متجر webhook»  | `client/src/lib/integrationCenter.ts:35`                  |
 * | OTHER   | «أخرى»          | `shared/receptionChannel.ts:64` · `shared/invoiceChannel.ts:21` |
 * | OTHER   | «مصدر آخر»      | `shared/salesPipeline.ts:28`                              |
 *
 * ⇒ الموظّفُ يقرأ **اسمَين لشيءٍ واحد** بحسب الشاشة، وشاشةُ التقارير تُظهر «حضوري» بينما
 *   شاشةُ العملاء المحتملين تُظهر «زيارة مباشرة» لنفس الصفّ المُحوَّل — فيظنّهما مصدرَين.
 *
 * ═══════════════════════ لماذا `compact` بلا تشكيل ═══════════════════════
 * نفسُ سبب [`deliveryTerminology.ts`](./deliveryTerminology.ts) — وهو مقيسٌ لا مُفترَض: خطّ
 * الواجهة (Cairo/Tajawal) تحت 14px يرسم «مُ» كأنّها «ف» و«سُ» كأنّها «ش»، فقرأ موظّفٌ «سُلِّم»
 * «شلَم». الحارسُ `pnpm check:tashkeel` يفرض ذلك على الشارات ورؤوس الجداول.
 * ⇒ البنيةُ الثلاثيّة: `compact` (شارة/رأسُ عمود، بلا تشكيل) · `prose` (عنوان/فقرة، بتشكيل)
 *   · `tooltip` (خاصّية `title`، تظهر بحجمٍ نظاميّ أكبر فالتشكيل فيها مأمون).
 *
 * ⛔ لا إيموجي (حارس `check:emoji`) — الأيقونات أسماءُ `lucide-react` في قواميسها القائمة.
 */

/** البنيةُ الثلاثيّة لكلّ مصطلح — مطابقةٌ لـ`DeliveryTerm` عمداً (نمطٌ واحد في المستودع). */
export interface Term {
  /** للشارات ورؤوس الأعمدة بحجم < 14px — **بلا تشكيل** (يحرسه `check:tashkeel`). */
  compact: string;
  /** للعناوين والفقرات بحجم متوسّط فأكبر — بتشكيلٍ كامل حيث يُفيد. */
  prose: string;
  /** شرحٌ يظهر عند التحويم (خاصّية `title`) — يقول ما هو المفهوم وأين يُستعمَل. */
  tooltip: string;
}

/* ══════════════════════════════ ١) القناة ══════════════════════════════ */

/**
 * اتّحادُ القيم السبع بعد إزالة التكرار — **١٤ قيمة**.
 *
 * الترتيب مقصود: القنواتُ السبعُ المشتركة أوّلاً (وهي التي تتكرّر في أكثر من تعداد)، ثمّ
 * الأربعُ الخاصّةُ بالعملاء المحتملين، ثمّ الثلاثُ الخاصّةُ بقناة الفاتورة، و`OTHER` أخيراً
 * (المُلتقِطُ دائماً في ذيل أيّ قائمة اختيار).
 *
 * ⚠️ **الاتّحادُ ليس ترخيصاً بالكتابة:** لكلّ عمودٍ تعدادُه الضيّق في المخطّط، وكتابةُ
 * `FACEBOOK` على `workOrders.receptionChannel` تسقط بخطأ قاعدة. هذا القاموس **للعرض
 * والتسمية**؛ التضييقُ يبقى عند العمود (انظر `CHANNEL_SOURCE_ENUMS` أدناه).
 */
export const UNIFIED_CHANNELS = [
  // السبعُ المشتركة (يحملها `convChannel` و`sourceChannel` كاملةً).
  "WALK_IN",
  "PHONE",
  "WHATSAPP",
  "INSTAGRAM",
  "TIKTOK",
  "STORE",
  // الأربعُ الخاصّة بـ`salesLeads.source` (تسويقٌ لا استلامُ طلب).
  "FACEBOOK",
  "WEBSITE",
  "REFERRAL",
  "CAMPAIGN",
  // الثلاثُ الخاصّة بـ`shared/invoiceChannel.ts` (محطّةُ الإصدار لا مصدرُ الزبون).
  "RETAIL",
  "RECEPTION",
  "PRINT",
  "OTHER",
] as const;

export type UnifiedChannel = (typeof UNIFIED_CHANNELS)[number];

/**
 * **من أين جاءت كلُّ قيمة** — سجلٌّ يجعل الاتّحادَ قابلاً للإثبات لا للادّعاء، ويجعل أيَّ
 * توسيعٍ لتعدادٍ في المخطّط بلا تسميةٍ هنا **يسقط في الاختبار** بدل أن يظهر رمزاً إنجليزياً
 * خامّاً على شاشةٍ عربيّة.
 *
 * المفتاحُ اسمُ التعداد كما هو في `drizzle/schema.ts` (أو مسارُ الملفّ المشترَك).
 */
export const CHANNEL_SOURCE_ENUMS = {
  /** `workOrders.receptionChannel` — [drizzle/schema.ts:3872]. STORE غائبةٌ عمداً. */
  receptionChannel: ["WALK_IN", "WHATSAPP", "INSTAGRAM", "TIKTOK", "PHONE", "OTHER"],
  /** `conversations.convChannel` — [drizzle/schema.ts:11357]. صندوقُ الوارد. */
  convChannel: ["WHATSAPP", "INSTAGRAM", "TIKTOK", "STORE", "PHONE", "WALK_IN", "OTHER"],
  /** `tasks.sourceChannel` — [drizzle/schema.ts:11702]. **نسخةٌ حرفية** من `convChannel`. */
  sourceChannel: ["WHATSAPP", "INSTAGRAM", "TIKTOK", "STORE", "PHONE", "WALK_IN", "OTHER"],
  /** `channelIntegrations.intChannel` — [drizzle/schema.ts:11484]. تكاملاتٌ لا قنواتُ زبون. */
  intChannel: ["WHATSAPP", "INSTAGRAM", "STORE"],
  /** `reservations.reservationChannel` — [drizzle/schema.ts:14502]. حجزُ البضاعة. */
  reservationChannel: ["PHONE", "WALK_IN", "WHATSAPP", "STORE"],
  /** `salesLeads.source` — [drizzle/schema.ts:16743]. مصدرُ العميل المحتمَل (تسويقيّ). */
  salesLeadSource: [
    "WALK_IN",
    "PHONE",
    "WHATSAPP",
    "INSTAGRAM",
    "FACEBOOK",
    "WEBSITE",
    "REFERRAL",
    "CAMPAIGN",
    "OTHER",
  ],
  /** `shared/invoiceChannel.ts` — اشتقاقٌ لا عمود: محطّةُ إصدار الفاتورة. */
  invoiceChannel: ["RETAIL", "RECEPTION", "PRINT", "STORE", "OTHER"],
} as const satisfies Record<string, readonly UnifiedChannel[]>;

/**
 * الاسمُ العربيُّ **الواحد** لكلّ قناة. حُسمت الأسماءُ المتنازَع عليها هكذا:
 *   · `WALK_IN` ⇒ «حضوري» (لا «زيارة مباشرة»): الأشيعُ في الشيفرة، والأقصرُ لرأس عمود.
 *   · `STORE` ⇒ «المتجر» في `compact` و«المتجر الإلكترونيّ» في `prose`: الطولُ هو الفرقُ
 *     الحقيقيّ بين القاموسَين لا المعنى، فحُفظ كلاهما في موضعه الصحيح بدل الاختيار بينهما.
 *   · `OTHER` ⇒ «أخرى» (لا «مصدر آخر»): محايدةٌ تصلح للقناة وللمصدر معاً.
 */
export const CHANNEL_TERMS: Record<UnifiedChannel, Term> = {
  WALK_IN: {
    compact: "حضوري",
    prose: "حضوريّ (زيارةٌ مباشرة)",
    tooltip: "الزبون جاء إلى المكتبة بنفسه. قناةُ وصولٍ لا علاقةَ لها بطريقة الدفع — الحضوريّ قد يشتري آجلاً.",
  },
  PHONE: {
    compact: "هاتف",
    prose: "اتّصالٌ هاتفيّ",
    tooltip: "الطلب وصل باتّصالٍ هاتفيّ. المعرّفُ المرافق هو رقم المتّصل.",
  },
  WHATSAPP: {
    compact: "واتساب",
    prose: "واتساب",
    tooltip: "الطلب وصل عبر واتساب. المعرّفُ المرافق هو رقم الواتساب الذي راسَلنا منه.",
  },
  INSTAGRAM: {
    compact: "إنستغرام",
    prose: "إنستغرام",
    tooltip: "الطلب وصل عبر رسائل إنستغرام. المعرّفُ المرافق هو اسم الحساب.",
  },
  TIKTOK: {
    compact: "تيك توك",
    prose: "تيك توك",
    tooltip: "الطلب وصل عبر رسائل تيك توك. المعرّفُ المرافق هو اسم الحساب.",
  },
  STORE: {
    compact: "المتجر",
    prose: "المتجر الإلكترونيّ",
    tooltip: "الطلب وصل من متجرنا الإلكترونيّ. المعرّفُ المرافق هو رقم الطلب في المتجر.",
  },
  FACEBOOK: {
    compact: "فيسبوك",
    prose: "فيسبوك",
    tooltip: "مصدرُ عميلٍ محتمَل جاء من فيسبوك. خاصٌّ بمسار العملاء المحتملين لا بأوامر الشغل.",
  },
  WEBSITE: {
    compact: "الموقع",
    prose: "الموقع الإلكترونيّ",
    tooltip: "مصدرُ عميلٍ محتمَل ملأ نموذجاً على الموقع. غيرُ «المتجر»: هذا استفسارٌ لا طلبُ شراء.",
  },
  REFERRAL: {
    compact: "ترشيح",
    prose: "ترشيحٌ من عميل",
    tooltip: "عميلٌ حاليّ رشَّح لنا هذا العميل المحتمَل. يُستعمَل في تقارير جودة المصادر.",
  },
  CAMPAIGN: {
    compact: "حملة",
    prose: "حملةٌ تسويقيّة",
    tooltip: "العميل المحتمَل جاء من حملةٍ تسويقيّة مدفوعة أو موسميّة. يُقاس به عائدُ الحملة.",
  },
  RETAIL: {
    compact: "كاشير التجزئة",
    prose: "كاشير التجزئة",
    tooltip: "الفاتورة صدرت من محطّة كاشير التجزئة. محطّةُ الإصدار لا مصدرُ الزبون.",
  },
  RECEPTION: {
    compact: "الاستقبال",
    prose: "كاشير الاستقبال",
    tooltip: "الفاتورة صدرت من محطّة الاستقبال (أوامر الشغل والخدمات). محطّةُ الإصدار لا مصدرُ الزبون.",
  },
  PRINT: {
    compact: "المطبعة",
    prose: "كاشير المطبعة",
    tooltip: "الفاتورة صدرت من محطّة خدمات المطبعة. محطّةُ الإصدار لا مصدرُ الزبون.",
  },
  OTHER: {
    compact: "أخرى",
    prose: "قناةٌ أخرى",
    tooltip: "قناةٌ لا تندرج تحت المسمّياتِ أعلاه، أو قيمةٌ قديمة قبل ضبط القنوات.",
  },
};

/* ══════════════════════ ٢) طريقة الدفع ══════════════════════ */

/**
 * اتّحادُ طرق الدفع بعد إزالة التكرار — **٩ قيم**.
 *
 * الترتيب مقصود: الأربعُ المفعَّلةُ للقبض أوّلاً (نقد · بطاقة · تحويل · محفظة — نفسُ ترتيب
 * أزرار الكاشير)، ثمّ المقصورتان بمسارَيهما (`TELECOM` شاشةُ البطاقات الرقميّة، `EXCHANGE`
 * تسديدُ المورّد عبر الصيرفة)، ثمّ `CHECK` المرفوضةُ بقرار المالك، ثمّ القيمتان
 * **المشتقّتان** (`MIXED` و`ACCRUAL`) اللتان لا يختارهما كاشيرٌ من شاشة.
 */
export const UNIFIED_PAYMENT_METHODS = [
  "CASH",
  "CARD",
  "TRANSFER",
  "WALLET",
  "TELECOM",
  "EXCHANGE",
  "CHECK",
  "MIXED",
  "ACCRUAL",
] as const;

export type UnifiedPaymentMethod = (typeof UNIFIED_PAYMENT_METHODS)[number];

/**
 * **من أين جاءت كلُّ قيمة** — نفسُ غرض `CHANNEL_SOURCE_ENUMS`: توسيعُ عمودٍ بلا تسميةٍ هنا
 * يسقط في الاختبار بدل أن يُعرَض رمزاً إنجليزياً خامّاً (وهي العلّةُ التي أصابت `EXCHANGE`
 * فعلاً حتى أُضيفت إلى `client/src/lib/paymentMethod.ts`).
 */
export const PAYMENT_METHOD_SOURCE_ENUMS = {
  /** `receipts.paymentMethod` — [drizzle/schema.ts:2547]. التعدادُ الأوسعُ للإيصالات. */
  receiptPaymentMethod: ["CASH", "CARD", "CHECK", "TRANSFER", "WALLET", "EXCHANGE", "TELECOM"],
  /** `expenses.expensePaymentMethod` — [drizzle/schema.ts:3666]. وحدَه يحمل `ACCRUAL`. */
  expensePaymentMethod: ["CASH", "CARD", "CHECK", "TRANSFER", "WALLET", "ACCRUAL"],
  /** `workOrders.woPaymentMethod` — [drizzle/schema.ts:3890]. طريقةُ **العربون** وحده. */
  woPaymentMethod: ["CASH", "CARD", "TRANSFER", "WALLET", "TELECOM"],
  /** `externalPaymentAttempts.externalPaymentMethod` — [drizzle/schema.ts:3294]. غيرُ النقد. */
  externalPaymentMethod: ["CARD", "CHECK", "TRANSFER", "WALLET"],
  /**
   * `invoices.paymentMethod` — عمودُ `varchar(20)` لا تعداد، تكتبه الخدمة. `MIXED` قيمةُ
   * **عرضٍ مشتقّة** عند تعدّد روافد السداد؛ لا شاشةَ تُرسلها ولا كاشيرَ يختارها.
   */
  invoicePaymentMethod: ["CASH", "CARD", "CHECK", "TRANSFER", "WALLET", "TELECOM", "MIXED"],
} as const satisfies Record<string, readonly UnifiedPaymentMethod[]>;

/**
 * الاسمُ العربيُّ **الواحد** لكلّ طريقة. حُسمت الأسماءُ المتنازَع عليها هكذا:
 *   · `CASH` ⇒ «نقدي» في `compact` — لا «نقداً من الدرج» ولا «نقداً من الخزينة»: هاتان
 *     تخلطان **الطريقة** بـ**الوعاء** (`cashBucket`)، والوعاءُ عمودٌ مستقلٌّ له تسميتُه.
 *   · `CHECK` ⇒ «صك» بلا شدّة (الشدّةُ تشكيلٌ يسقط في الشارة).
 *   · `TRANSFER` ⇒ «تحويل» في `compact` و«تحويل مصرفيّ» في `prose`: الطولُ هو الفرق.
 *   · `CARD` ⇒ «بطاقة» — لا «بطاقة/حساب مصرفي»: الشرطةُ المائلة في رأس عمودٍ تُقرأ خيارَين.
 */
export const PAYMENT_METHOD_TERMS: Record<UnifiedPaymentMethod, Term> = {
  CASH: {
    compact: "نقدي",
    prose: "نقداً",
    tooltip: "قبضٌ أو صرفٌ نقديّ. الوحيدُ الذي يمسّ الدرج أو الخزينة — الوعاءُ يحدّده cashBucket لا الطريقة.",
  },
  CARD: {
    compact: "بطاقة",
    prose: "بطاقةٌ مصرفيّة",
    tooltip: "دفعٌ ببطاقةٍ عبر جهاز نقاط البيع. لا يمسّ درج الكاشير (cashBucket يبقى فارغاً) ويلزمه إثباتٌ بآخر أربعة أرقام.",
  },
  TRANSFER: {
    compact: "تحويل",
    prose: "تحويلٌ مصرفيّ",
    tooltip: "حوالةٌ مصرفيّة إلى حسابنا. لا تمسّ الدرج، ويلزمها مرجعٌ نصّيّ يثبت الحوالة.",
  },
  WALLET: {
    compact: "محفظة",
    prose: "محفظةٌ إلكترونيّة",
    tooltip: "دفعٌ عبر محفظةٍ إلكترونيّة. لا يمسّ الدرج، ويلزمه مرجعُ العمليّة من تطبيق المحفظة.",
  },
  TELECOM: {
    compact: "رصيد زين",
    prose: "رصيد زين",
    tooltip: "أكوادُ كروت شحن زين — «زين حصراً» بنيوياً: لا حقلَ لمزوّدٍ آخر. حسابٌ مشتقّ يُسوّى دورياً ولا يلمس الدرج أبداً.",
  },
  EXCHANGE: {
    compact: "صيرفة",
    prose: "صيرفة",
    tooltip: "سندُ صرفٍ عبر مكتب الصيرفة لتسديد مورّد. طريقةٌ خادميّةٌ بحتة لا يختارها كاشيرٌ من شاشة، ولا تمسّ الدرج ولا الخزينة.",
  },
  CHECK: {
    compact: "صك",
    prose: "صكّ",
    tooltip: "صكٌّ مصرفيّ. مرفوضٌ بقرار المالك «لا تعامل بالصكوك» — يبقى في القاموس لتعريب صفوفٍ قديمة لا لعرضه خياراً.",
  },
  MIXED: {
    compact: "مختلطة",
    prose: "طرقٌ مختلطة",
    tooltip: "الفاتورة سُدّدت بأكثر من رافد (نقدٌ وتحويلٌ مثلاً). قيمةُ عرضٍ مشتقّة تكتبها الخدمة — لا يختارها كاشيرٌ ولا تُرسَل في حمولة دفع.",
  },
  ACCRUAL: {
    compact: "استحقاق",
    prose: "قيدُ استحقاق",
    tooltip: "مصروفٌ اعتُرف به محاسبياً بلا خروج نقدٍ بعد. خاصٌّ بجدول المصروفات وحدَه — لا وجودَ له في الإيصالات.",
  },
};

/* ══════════════════════ دوالُّ الوصول ══════════════════════ */

export function isUnifiedChannel(v: unknown): v is UnifiedChannel {
  return typeof v === "string" && (UNIFIED_CHANNELS as readonly string[]).includes(v);
}

export function isUnifiedPaymentMethod(v: unknown): v is UnifiedPaymentMethod {
  return typeof v === "string" && (UNIFIED_PAYMENT_METHODS as readonly string[]).includes(v);
}

/**
 * مصطلحُ القناة — أو `null` حين تكون القيمةُ فارغة.
 *
 * ⚠️ **لا افتراضَ لـ`WALK_IN` عند NULL هنا** خلافاً لـ`receptionChannelLabel`: ذاك الافتراض
 * ملكُ العمود (`workOrders.receptionChannel` قيمتُه الافتراضيّة `WALK_IN` في المخطّط) لا ملكُ
 * المفهوم. صفٌّ من `tasks.sourceChannel` بـNULL يعني «مهمّةٌ داخليّة بلا قناة» — تسميتُها
 * «حضوري» كذبٌ صريح. كلُّ مستهلكٍ يقرّر افتراضَه بنفسه.
 * والقيمةُ غيرُ المعروفة (صفٌّ قديم) تُطوى إلى `OTHER` بدل عرض رمزٍ إنجليزيّ خامّ.
 */
export function channelTerm(v: string | null | undefined): Term | null {
  if (v == null || v === "") return null;
  return isUnifiedChannel(v) ? CHANNEL_TERMS[v] : CHANNEL_TERMS.OTHER;
}

/** نسخةُ الشارة/رأس العمود (بلا تشكيل) — «—» حين لا قناة. */
export function channelCompact(v: string | null | undefined): string {
  return channelTerm(v)?.compact ?? "—";
}

/** نسخةُ العنوان/الفقرة (بتشكيل) — «—» حين لا قناة. */
export function channelProse(v: string | null | undefined): string {
  return channelTerm(v)?.prose ?? "—";
}

/** شرحُ التحويم (خاصّية `title`) — سلسلةٌ فارغة حين لا قناة (فلا يُعرَض tooltip فارغ). */
export function channelTooltip(v: string | null | undefined): string {
  return channelTerm(v)?.tooltip ?? "";
}

/**
 * خياراتٌ جاهزةٌ لمُنتقٍ — **مرِّر تعدادَ عمودك** (`CHANNEL_SOURCE_ENUMS.receptionChannel`
 * مثلاً) ولا تمرّر الاتّحادَ كلَّه: كتابةُ قيمةٍ خارج تعداد العمود تسقط بخطأ قاعدة.
 */
export function channelTermOptions(
  only?: readonly UnifiedChannel[],
): { value: UnifiedChannel; compact: string; prose: string; tooltip: string }[] {
  return (only ?? UNIFIED_CHANNELS).map((value) => ({ value, ...CHANNEL_TERMS[value] }));
}

/** مصطلحُ طريقة الدفع — `null` حين تكون القيمةُ فارغةً أو غيرَ معروفة. */
export function paymentMethodTerm(v: string | null | undefined): Term | null {
  if (v == null || v === "") return null;
  return isUnifiedPaymentMethod(v) ? PAYMENT_METHOD_TERMS[v] : null;
}

/**
 * نسخةُ الشارة/رأس العمود. السلوكُ عند المجهول **مطابقٌ عمداً** لـ`paymentMethodLabel`
 * القائمة في `client/src/lib/paymentMethod.ts`: «—» للفارغ، والرمزُ نفسُه للمجهول — كي يكون
 * الوصلُ في الموجة اللاحقة **حافظاً للسلوك** لا مُحدِثاً لانحدارٍ صامت في صفوفٍ قديمة.
 */
export function paymentMethodCompact(v: string | null | undefined): string {
  if (v == null || v === "") return "—";
  return paymentMethodTerm(v)?.compact ?? v;
}

/** نسخةُ العنوان/الفقرة (بتشكيل) — نفسُ سياسة المجهول أعلاه. */
export function paymentMethodProse(v: string | null | undefined): string {
  if (v == null || v === "") return "—";
  return paymentMethodTerm(v)?.prose ?? v;
}

/** شرحُ التحويم — سلسلةٌ فارغة للفارغ والمجهول (فلا يُعرَض tooltip فارغ ولا كاذب). */
export function paymentMethodTooltip(v: string | null | undefined): string {
  return paymentMethodTerm(v)?.tooltip ?? "";
}

/**
 * خياراتٌ جاهزةٌ لمُنتقٍ — **مرِّر تعدادَ عمودك أو سياسةَ القبض**
 * (`INBOUND_ENABLED_PAYMENT_METHODS`) ولا تمرّر الاتّحادَ كلَّه: فيه `MIXED` و`ACCRUAL`
 * المشتقّتان و`CHECK` المرفوضةُ بقرار المالك — عرضُها خيارٌ بصفر مسار نجاح.
 */
export function paymentMethodTermOptions(
  only?: readonly UnifiedPaymentMethod[],
): { value: UnifiedPaymentMethod; compact: string; prose: string; tooltip: string }[] {
  return (only ?? UNIFIED_PAYMENT_METHODS).map((value) => ({ value, ...PAYMENT_METHOD_TERMS[value] }));
}

/** Derive labels without widening a consumer's permitted methods or changing their order. */
export function paymentMethodLabels<T extends readonly UnifiedPaymentMethod[]>(
  methods: T,
): Record<T[number], string> {
  return Object.fromEntries(methods.map((method) => [method, paymentMethodCompact(method)])) as Record<T[number], string>;
}

/** Search spellings are aliases, not alternative display names. */
const CHANNEL_SEARCH_ALIASES: Partial<Record<UnifiedChannel, readonly string[]>> = {
  WHATSAPP: ["واتس اب"],
  INSTAGRAM: ["انستغرام", "انستجرام"],
  STORE: ["متجر webhook"],
};
export function channelSearchText(value: UnifiedChannel): string {
  return [channelCompact(value), ...(CHANNEL_SEARCH_ALIASES[value] ?? [])].join(" ");
}

/** Customer price tiers, shared by editors, statements, search and exports. */
export const PRICE_TIER_LABELS = {
  RETAIL: "مفرد",
  WHOLESALE: "جملة",
  GOVERNMENT: "مؤسسات ودوائر",
} as const;
export type PriceTier = keyof typeof PRICE_TIER_LABELS;
export const PRICE_TIERS = Object.keys(PRICE_TIER_LABELS) as PriceTier[];

export function priceTierLabel(value: string | null | undefined): string {
  if (!value) return "—";
  return PRICE_TIER_LABELS[value as PriceTier] ?? value;
}

/** Product image health and discovery ordering, shared by studio views. */
export const STUDIO_IMAGE_HEALTH_LABELS = {
  HIGH_VALUE_NO_IMAGE: "منتجات ذات أولوية بلا صور",
  CONSIGNMENT_NO_IMAGE: "بضائع أمانة بلا صور",
  HAS_IMAGE_NO_BARCODE: "صور بلا باركود للوحدات",
  CORRUPTED_OR_UNPROCESSED_IMAGE: "صور غير معالجة أو تالفة",
  REDUNDANT_VARIANT_IMAGE: "صور بدائل مكررة",
  NO_IMAGES: "منتجات بلا أي صور",
  BUNDLE_NO_IMAGE: "حزم وبكجات بلا صور",
  SINGLE_IMAGE: "صورة واحدة للأصل",
  PARENT_ONLY_HAS_VARIANTS: "صورة للأصل، وبدائل ناقصة",
  VARIANTS_INCOMPLETE: "بدائل ناقصة صوراً",
  HEALTHY: "مكتمل وسليم",
} as const;

export type StudioImageHealth = keyof typeof STUDIO_IMAGE_HEALTH_LABELS;
export const STUDIO_DISCOVERY_SORT_LABELS = {
  MISSING_MOST: "الأحوج (بدائل ناقصة أولاً)",
  APPROVED_ASC: "الأقلّ صوراً معتمَدة",
  NAME_ASC: "الاسم أ ↔ ي",
  VARIANTS_MISSING_MOST: "الأكثر بدائلَ بلا صور",
} as const;

export type StudioDiscoverySort = keyof typeof STUDIO_DISCOVERY_SORT_LABELS;
/** Product recommendation relations shared by catalog editors and storefront consumers. */
export const PRODUCT_RELATION_LABELS = {
  COMPLETE_KIT: "أكمل التجهيز",
  COMPATIBLE: "مستلزم متوافق",
  SAME_THEME: "نفس المناسبة",
  UPSELL: "اختيار أعلى",
} as const;
export type ProductRelationType = keyof typeof PRODUCT_RELATION_LABELS;

/* ══════════════════════ ٣) قواميس التسميات الموحدة المشتركة (D6) ══════════════════════
 * جميع التسميات المختصرة أدناه خالية تماما من التشكيل والشدة والتنوين التزاما بقاعدة
 * وضوح الخط تحت 14px وحارس check:tashkeel.
 */

/** أنماط تحصيل الفاتورة والطلب (الدفع عند الاستلام / مدفوع مسبقا / حساب آجل). */
export const PAYMENT_MODE_LABELS = {
  COD: "الدفع عند الاستلام",
  PREPAID: "مدفوع مسبقا",
  CREDIT: "حساب آجل",
} as const;
export type PaymentModeCode = keyof typeof PAYMENT_MODE_LABELS;

export function paymentModeLabel(value: string | null | undefined): string {
  if (!value) return PAYMENT_MODE_LABELS.COD;
  return PAYMENT_MODE_LABELS[value as PaymentModeCode] ?? value;
}

/** مصدر إصدار فاتورة البيع. */
export const INVOICE_SOURCE_TYPE_LABELS = {
  POS: "نقطة بيع",
  ONLINE: "متجر إلكتروني",
  ORDER: "طلب",
  WORKORDER: "أمر شغل",
} as const;

/** حالة الوردية النقدية ومحطة الوردية وحالة مطابقة الجرد. */
export const SHIFT_STATUS_LABELS = {
  OPEN: "مفتوحة",
  CLOSED: "مغلقة",
} as const;
export type ShiftStatusCode = keyof typeof SHIFT_STATUS_LABELS;

export const SHIFT_STATION_TYPE_LABELS = {
  RETAIL: "كاشير التجزئة",
  RECEPTION: "كاشير الاستقبال",
  PRINT_SERVICES: "كاشير الطباعة والاستنساخ",
  COLLECTION: "محفظة تحصيل الذمم",
} as const;
export type ShiftStationTypeCode = keyof typeof SHIFT_STATION_TYPE_LABELS;

export const SHIFT_RECONCILIATION_LABELS = {
  MATCHED: "مطابقة",
  EXPLAINED: "فرق مفسر",
  MANAGER_APPROVED: "معتمدة إداريا",
} as const;

/** تصنيف جهة التوصيل وحالات التحقق من الإرسالية. */
export const DELIVERY_PARTY_TYPE_LABELS = {
  INDIVIDUAL: "مندوب",
  COMPANY: "شركة توصيل",
} as const;

export const CONSIGNMENT_VERIFICATION_STATUS_LABELS = {
  PENDING: "قيد الإعداد",
  DISPATCHED: "قيد التوصيل",
  DELIVERED: "تم التسليم",
  SETTLED: "مسواة ماليا",
  RETURNED: "مرتجعة",
  CANCELLED: "ملغاة",
} as const;

/** أولويات أوامر الشغل وطلبات الشراء ومراحل سير أمر الشغل. */
export const WORK_PRIORITY_LABELS = {
  LOW: "منخفض",
  NORMAL: "عادي",
  URGENT: "عاجل",
} as const;

export const WORK_PRIORITY_FEMININE_LABELS = {
  LOW: "منخفضة",
  NORMAL: "عادية",
  URGENT: "عاجلة",
} as const;

export const WORK_ORDER_SECTION_PRIORITY_LABELS = {
  LOW: "أولوية منخفضة",
  NORMAL: "أولوية عادية",
  URGENT: "عاجل",
} as const;

export const WORK_ORDER_FLOW_STEP_STATE_LABELS = {
  DONE: "منجزة",
  CURRENT: "الخطوة الحالية",
  BLOCKED: "متوقفة",
  PENDING: "لاحقة",
} as const;

/** حالات طلبات الشراء وحوكمة المشتريات وعكس الاستلام وأدلة سداد الموردين. */
export const PURCHASE_REQUISITION_STATUS_LABELS = {
  DRAFT: "مسودة",
  SUBMITTED: "مرسل للاعتماد",
  APPROVED: "معتمد",
  PARTIALLY_ORDERED: "مرتبط جزئيا بأمر",
  FULLY_ORDERED: "مرتبط بالكامل بأمر",
  FULFILLED: "مكتمل الاستلام",
  REJECTED: "مرفوض",
  CANCELLED: "ملغى",
} as const;

export const PURCHASE_GOVERNANCE_STATUS_LABELS = {
  PENDING: "بانتظار اعتماد مستقل",
  APPROVED: "معتمد ومطبق",
  REJECTED: "مرفوض بلا أثر",
  STALE: "منتهي الصلاحية بلا أثر",
  CANCELLED: "ملغى بلا أثر",
} as const;

export const GOODS_RECEIPT_REVERSAL_STATUS_LABELS = {
  POSTED: "مستلم بالكامل",
  PARTIALLY_REVERSED: "عكس جزئيا",
  REVERSED: "معكوس بالكامل",
} as const;

export const SUPPLIER_PAYMENT_EVIDENCE_LABELS = {
  CASH_ACKNOWLEDGEMENT: "إشعار استلام نقدي",
  BANK_ADVICE: "إشعار مصرفي",
  TRANSFER_RECEIPT: "إيصال تحويل",
  PAYMENT_ORDER: "أمر دفع معتمد",
  DOCUMENT_IMAGE: "صورة مستند",
  PDF: "ملف PDF",
  OTHER: "مستند آخر",
} as const;

/** تصنيفات الحسابات المحاسبية وأطراف القيود والذمم. */
export const STATUTORY_CHART_STATUS_LABELS = {
  DRAFT: "مسودة",
  ACTIVE: "نافذ",
  RETIRED: "موقوف",
} as const;

export const ACCOUNT_CATEGORY_PLURAL_LABELS = {
  ASSET: "أصول",
  LIABILITY: "التزامات",
  EQUITY: "حقوق ملكية",
  REVENUE: "إيرادات",
  EXPENSE: "مصروفات",
} as const;

export const ACCOUNT_CATEGORY_SINGULAR_LABELS = {
  ASSET: "أصل",
  LIABILITY: "التزام",
  EQUITY: "حقوق ملكية",
  REVENUE: "إيراد",
  EXPENSE: "مصروف",
} as const;

export const LEDGER_BALANCE_SIDE_LABELS = {
  DEBIT: "مدين",
  CREDIT: "دائن",
  ZERO: "صفر",
} as const;

export const AGING_SIDE_LABELS = {
  AR: "ذمم مدينة (لنا عليهم)",
  AP: "ذمم دائنة (لهم علينا)",
} as const;

/** اتجاهات السندات وأطرافها وتحذيرات وحالات الخزينة والتحويلات وفروقات النقد. */
export const VOUCHER_DIRECTION_LABELS = {
  IN: "قبض",
  OUT: "صرف",
} as const;

export const VOUCHER_CATEGORY_DIRECTION_LABELS = {
  IN: "قبض فقط",
  OUT: "صرف فقط",
  BOTH: "قبض وصرف",
} as const;

export const VOUCHER_PARTY_TYPE_LABELS = {
  CUSTOMER: "عميل",
  SUPPLIER: "مورد",
  OTHER: "متفرق",
} as const;

export const TREASURY_PERIOD_LABELS = {
  today: "اليوم",
  yesterday: "أمس",
  week: "آخر ٧ أيام",
  month: "آخر ٣٠ يوما",
} as const;

export const TREASURY_MOVEMENT_WARNING_LABELS = {
  DESCRIPTION_MISSING: "لا يوجد شرح للعملية",
  ACTOR_MISSING: "منفذ العملية غير موثق",
  CASH_SOURCE_MISSING: "مصدر النقد غير محدد",
  DRAWER_WITHOUT_SHIFT: "حركة درج بلا وردية",
  TREASURY_WITH_SHIFT: "حركة خزينة مرتبطة بوردية",
  LEDGER_ENTRY_MISSING: "لا يوجد قيد محاسبي مرتبط",
} as const;

export const TREASURY_TRANSFER_STATUS_LABELS = {
  IN_TRANSIT: "في الطريق",
  RECEIVED: "مستلم",
  CANCELLED: "ملغى",
} as const;

export const TREASURY_TRANSFER_WARNING_LABELS = {
  SENT_RECEIPT_MISSING: "إيصال الإرسال مفقود",
  SENDER_MISSING: "المرسل غير موثق",
  RECEIVED_RECEIPT_MISSING: "إيصال الاستلام مفقود",
  RECEIVER_MISSING: "المستلم أو وقت الاستلام غير موثق",
  REVERSAL_RECEIPT_MISSING: "إيصال عكس الإلغاء مفقود",
  CANCELLER_MISSING: "منفذ الإلغاء غير موثق",
  CANCELLATION_REASON_MISSING: "سبب الإلغاء غير موثق",
} as const;

export const CASH_VARIANCE_STATUS_LABELS = {
  PROPOSED: "بانتظار الاعتماد",
  APPROVED: "معتمدة",
  REJECTED: "مرفوضة",
} as const;

/** تصنيفات مهام واتساب وأسباب تخطي الإرسال الآلي لتذكيرات الذمم. */
export const WHATSAPP_TASK_KIND_LABELS = {
  SERVICE_REQUEST: "طلب خدمة",
  SUPPORT: "دعم",
  INQUIRY: "استفسار",
  FOLLOW_UP: "متابعة",
  INTERNAL: "داخلية",
} as const;

export const WA_AR_SEND_SKIP_REASON_LABELS = {
  kill_switch: "الإرسال الآلي متوقف مؤقتا (إيقاف الطوارئ) — فعله من إعدادات مركز واتساب.",
  disabled: "الإرسال الآلي معطل — فعله من إعدادات المركز (مفتاح تذكير الذمم).",
  no_integration: "لا تكامل واتساب فعال على هذا الفرع.",
  no_phone: "لا رقم هاتف مسجل.",
  opted_out: "العميل ألغى الاشتراك في رسائل واتساب.",
  template_unavailable: "القالب غير معتمد بعد عند Meta — زامنه من إعدادات المركز.",
  error: "تعذر الإرسال — حاول لاحقا.",
} as const;

export const WA_AP_SEND_SKIP_REASON_LABELS = {
  kill_switch: "الإرسال الآلي متوقف مؤقتا (إيقاف الطوارئ) — فعله من إعدادات مركز واتساب.",
  disabled: "الإرسال الآلي معطل — فعله من إعدادات المركز (مفتاح تذكير الذمم).",
  no_integration: "لا تكامل واتساب فعال على هذا الفرع.",
  no_phone: "لا رقم هاتف مسجل.",
  opted_out: "المورد ألغى الاشتراك في رسائل واتساب.",
  template_unavailable: "القالب غير معتمد بعد عند Meta — زامنه من إعدادات المركز.",
  error: "تعذر الإرسال — حاول لاحقا.",
} as const;

/** حالات وأنواع طلبات عروض أسعار المتجر وبرامج الولاء والمراجعات والكوبونات. */
export const STORE_QUOTE_REQUEST_STATUS_LABELS = {
  PENDING: "وارد جديد",
  CONTACTED: "تم التواصل",
  QUOTED: "أرسل عرض رسمي",
  CLOSED: "مكتمل",
  CANCELLED: "ملغى",
} as const;

export const STORE_QUOTE_REQUEST_TYPE_LABELS = {
  BULK: "طلب كمية",
  CUSTOM_PRINT: "طباعة وتخصيص",
  BUSINESS: "شركة أو مكتب",
  GENERAL: "طلب مبيعات",
} as const;

export const LOYALTY_PROGRAM_STATUS_LABELS = {
  DRAFT: "مسودة",
  ACTIVE: "نشط",
  PAUSED: "موقوف",
} as const;

export const LOYALTY_LEDGER_ENTRY_TYPE_LABELS = {
  ORDER_EARN: "اكتساب طلب",
  ORDER_REVERSE: "استرداد مرتجع/تصحيح",
  REDEEM: "استبدال بقسيمة",
  ADJUSTMENT: "تسوية يدوية",
  MANUAL_ADJUST: "تسوية يدوية",
  EXPIRE: "انتهاء صلاحية",
} as const;

export const STORE_PRODUCT_REVIEW_STATUS_LABELS = {
  PENDING: "بانتظار الاعتماد",
  APPROVED: "منشورة",
  REJECTED: "مرفوضة",
} as const;

export const COUPON_PROGRAM_STATUS_LABELS = {
  DRAFT: "مسودة",
  ACTIVE: "نشط",
  PAUSED: "موقوف",
  ENDED: "منتهي",
} as const;

export const COUPON_VOUCHER_STATUS_LABELS = {
  ACTIVE: "نشط",
  REDEEMED: "مستخدم",
  VOID: "ملغى",
} as const;
