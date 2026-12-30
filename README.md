# نظام إدارة الأعمال المتكامل — الرؤية العربية (`v2.0`)

[![CI](https://github.com/ahrrfy/business_management_system/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/ahrrfy/business_management_system/actions/workflows/ci.yml)
[![CodeQL](https://github.com/ahrrfy/business_management_system/actions/workflows/codeql.yml/badge.svg?branch=main)](https://github.com/ahrrfy/business_management_system/actions/workflows/codeql.yml)
[![Security](https://github.com/ahrrfy/business_management_system/actions/workflows/security.yml/badge.svg?branch=main)](https://github.com/ahrrfy/business_management_system/actions/workflows/security.yml)
![Version](https://img.shields.io/badge/version-2.0.0-0f766e)
![Node](https://img.shields.io/badge/Node.js-24.22.3-339933?logo=nodedotjs&logoColor=white)
![TypeScript](https://img.shields.io/badge/TypeScript-5.9-3178C6?logo=typescript&logoColor=white)
![React](https://img.shields.io/badge/React-19.3-087EA4?logo=react&logoColor=white)
![MySQL](https://img.shields.io/badge/MySQL-8.0-4479A1?logo=mysql&logoColor=white)
![License](https://img.shields.io/badge/License-MIT-475569)

منصة **ERP وPOS مؤسسية متكاملة** صُمِّمت وبُنيت من الصفر (`v2.0 Clean-Slate Architecture`) لإدارة عمليات **الرؤية العربية للتجارة العامة — المكتبة العربية للطباعة والقرطاسية** عبر تعدد الفروع والقنوات، مع ضبطٍ محاسبي ذرّي، وعزلٍ صارم للصلاحيات والفروع، وتشغيلٍ مستمر يشمل البيع النقدي دون اتصال (`Offline-Resilient POS`) والمتجر الإلكتروني التقدمي ([alarabiya.online](https://alarabiya.online)).

---

## أبرز المؤشرات المعمارية الحيّة

| المحور | الواقع الهندسي في المستودع |
| --- | --- |
| **شاشات الواجهة (`client/src/pages`)** | **267+ شاشة** عربية (`RTL`) متجاوبة بأرقام لاتينية موحّدة (`ar-IQ-u-nu-latn`) |
| **طبقة الـ API (`server/routers`)** | **96 راوتر `tRPC v11`** بعقود `Zod` صارمة و**114 إجراء تفويض خادمي** |
| **منطق الأعمال (`server/services`)** | **820+ وحدة خدمة** تعمل حصراً داخل معاملات ذرية (`withTx`) |
| **نموذج البيانات (`drizzle/schema.ts`)** | **345+ جدولاً** في `MySQL 8` (~19,500 سطر مخطط) وهجرات SQL محكومة |
| **حراس البنية الآليون (`pnpm check:guards`)** | **49 حارساً آلياً** تفشل البناء فوراً عند أي انحراف مالي أو معماري أو بصري |
| **منظومة الاختبارات (`Vitest` + `Playwright`)** | **1,650+ ملف اختبار** (منها **827** اختبار وحدة سريعة + **8 شاردات CI** معزولة) |

---

## المنظومات التشغيلية والمالية المدعومة

1. **نقاط البيع الموحّدة والاستقبال والعمل دون اتصال (`POS & Offline Resilience`)**
   - كاشير سريع داعم لقارئات الباركود (`ScanBurstDetector`) دون بتر المسافات العربية أثناء البحث الحي.
   - استمرارية البيع النقدي تلقائياً عند انقطاع الشبكة عبر مخزن محلي (`Dexie / IndexedDB`) بلقطات أسعار موقّعة ومحدّدة العمر، ومزامنة ذرية محمية بـ `clientRequestId` لمنع التكرار.
2. **إدارة المطبعة الرقمية وأوامر الشغل (`Digital Print & Work Orders`)**
   - دورة متكاملة من الاستقبال والتسعير وحساب الخامات الكسرية بدقة `decimal(15,4)` إلى موافقات التصميم، والتنفيذ، والتسليم، ومسار العكس المحكوم (`reverseDelivery`) مع معالجة هدر المواد قيدياً دون تشويه الأرصدة المخزنية.
3. **المحاسبة، الخزينة، وحوكمة النقد اليومي (`Financial Ledger & Treasury`)**
   - حسابات مالية مبنية كلياً على `decimal.js` (`HALF_UP`) بلا أي عمليات فاصلة عائمة (`Float`).
   - التزام كامل بالمبدأ المالي الحاكم: **كل مبلغ يدخل أو يخرج يمتلك إيصالاً بمصدره، وقيد دفتر مصنّفاً، وأثراً في تسوية الدرج (`Z-Report`)، وطرفاً منسوباً إليه، وتقريراً رقابياً يربطه بمستنده وفاعله**.
   - دعم تعدد وسائل القبض المعتمدة (`CASH`, `CARD`, `TRANSFER`, `WALLET`) مع فصل غير النقد عن وعاء درج الكاشير، ودعم الدفتر المزدوج وإقفال الفترات المحاسبية.
4. **المخزون، المستودعات، الجرد، وبضاعة الأمانة (`Inventory, WAVG & Stocktake`)**
   - تكلفة المتوسط المرجّح (`WAVG`) على مستوى (`Variant × Branch`) تحت أقفال `FOR UPDATE`.
   - هيكل أصناف رباعي الطبقات: منتج ← متغير (لون/قياس) ← وحدات متعدّدة بمعاملات تحويل وباركود مستقل ← شرائح تسعير صريحة (`RETAIL` / `WHOLESALE` / `GOVERNMENT`)، مع دعم البكجات، وموجات الأسعار المحمية بحارس البيع تحت التكلفة، والبيع بالطلب (`Backorder`)، وبضاعة الأمانة، وجلسات الجرد المحكومة.
5. **المشتريات وسلسلة التوريد والمطابقة الثلاثية (`Procurement & 3-Way Matching`)**
   - دورة شراء ذرية محكومة: طلب شراء (`DRAFT/SENT`) ← استلام مخزني (`GRN`) ← وسيط استلام (`GRNI`) ← مطابقة وترحيل فاتورة المورد بتسعير مزدوج (`IQD` بمنزلتين و`USD` بأربع منازل).
   - حوكمة سداد الموردين عبر مسار طلب واعتماد مستقل (`Maker-Checker`) وتتبّع الدفعات المقدّمة واستردادها ذرياً.
6. **التوصيل، الشحنات، وتحصيل الدفع عند الاستلام (`Delivery & COD Operations`)**
   - إدارة الإرساليات وشركات التوصيل والمناديب، وتحصيل مبالغ الدفع عند الاستلام والرسوم الإضافية، ومعالجة العجز المبرّر (`SHORTFALL_ASSIGNED`)، ومراقبة التعرّض المالي للمناديب واتفاقيات مستوى الخدمة للطرود المفتوحة (`SLA`)، مع واجهة مناديب عبر متصفح الويب (`Web PWA`).
7. **المتجر الإلكتروني التقدمي واستوديو صور المنتجات (`Storefront PWA & AI Image Studio`)**
   - متجر إلكتروني للعملاء (`PWA`) يدعم السلة الهجينة، والكوبونات، والعروض المجمّعة، مع عزل صارم للنطاق العام عن النطاق الإداري الداخلي عبر سياسة `HostPolicy`.
   - استوديو معالجة صور المنتجات بالمتصفح (إزالة الخلفية عبر `@imgly/background-removal` وتحسين الصور) مع تخزين سحابي هجين ومرايا باردة على `Cloudflare R2`.
8. **الموارد البشرية، الحضور، ومسيّرات الرواتب (`HR, Attendance & Payroll`)**
   - إدارة الموظفين والورديات وجسر أجهزة الحضور (`hr-bridge-worker`)، ومحرك احتساب الأجور والعمولات والاستقطاعات، وتجميد الأشهر المصروفة، وتسويات نهاية الخدمة، مع مدقق رواتب رقابي مستقل (`pnpm audit:payroll`).
9. **مصفوفة الصلاحيات الذرّية، عزل الفروع، وفصل المهام (`Atomic RBAC, Caps & SoD`)**
   - مصفوفة صلاحيات هجينة تشمل **10 مجالات تشغيلية و75+ مفتاحاً ذرياً** (`Domain.Resource.Action`) متوافقة رجعياً مع بوابات الوحدات، مع قوالب جاهزة لـ 11 دوراً نظامياً و3 أدوار كاشير تخصصية.
   - سقوف تشغيلية رقمية لكل دور أو مستخدم (`OperationalCaps` لنسب ومبالغ الخصم، والائتمان، والسندات، والمرتجعات)، وحجب البيانات الحساسة (التكلفة، هامش الربح، بيانات الموردين/العملاء)، وفصل المهام الإلزامي (`SoD` يمنع اتحاد المنشئ والمعتمد).
10. **سجل التدقيق الجنائي ذو الأبعاد الثمانية (`Immutable 8D Forensic Audit Log`)**
    - سجل تدقيق غير قابل للتعديل أو الحذف على مستوى قاعدة البيانات (`MySQL BEFORE UPDATE/DELETE Triggers`) بقاموس إداري عربي كامل يوضح من النظرة الأولى: **متى، من قام، ماذا فعل، على ماذا، النتيجة، بيان التغييرات قبل/بعد، النافذة، والفرع وعنوان الجهاز**.
    - كفاءة موارد عالية عبر التجميع الذكي للمهام الخلفية الدورية دون فقدان بيانات، وفهارس `MySQL 8 VIRTUAL GENERATED` فورية بصفر عبء تخزيني على الصفوف، وأداة أرشفة باردة مشفّرة البصمات (`SHA-256` + `.jsonl.gz`) إلى جدول `auditLogsArchive` المحصّن.
11. **محرك الطباعة متعدد النواقل (`Multi-Transport Thermal & Document Printing`)**
    - طباعة إيصالات حرارية `80mm` بهوية موحّدة عبر راسم نقطي (`receiptRaster`) وقوالب `A4/PDF` متقنة المحاذاة العربية (`BiDi`) بأولوية نقل: جسر الخادم ← `WebUSB` ← المتصفح، مع تدقيق كامل لصلاحيات الطباعة وإعادة الطباعة.

---

## المعمارية الهندسية ومسار الطلب

يفصل النظام فصلاً قاطعاً بين طبقاته لمنع تسرب منطق الأعمال أو تجاوز بوابات التفويض، بحيث تبقى طبقة الخدمات قابلة للاستدعاء الآمن من الويب أو الطوابير الخلفية أو مسارات المزامنة:

```mermaid
flowchart TD
    UI["واجهة المستخدم (React 19 + Tailwind v4 + TanStack Query)<br/>267+ شاشة عربية RTL + مخزن Offline Dexie"]
    TRPC["عميل الاتصال المطبّع (tRPC v11 + SuperJSON)"]
    ROUTERS["طبقة الراوترات (server/routers — 96 راوتراً)<br/>تحقق Zod + 114 إجراء تفويض وعزل فروع (بلا منطق أعمال)"]
    SERVICES["طبقة منطق الأعمال (server/services — 820+ خدمة)<br/>تستقبل Actor معزولاً وتنفّذ ذرياً داخل withTx"]
    AUDIT["سجل التدقيق الجنائي السياقي (logAuditTx)<br/>توثيق ذرّي داخل نفس المعاملة"]
    SCHEMA["طبقة البيانات (Drizzle ORM — 345+ جدولاً)"]
    MYSQL[("MySQL 8.0<br/>أقفال FOR UPDATE + قوادح عدم القابلية للتعديل + فهارس افتراضية")]
    R2[("Cloudflare R2<br/>تخزين وسائط المنتجات والمرايا الباردة")]

    UI -->|"POST /api/trpc"| TRPC
    TRPC --> ROUTERS
    ROUTERS -->|"Actor { userId, branchId, role }"| SERVICES
    SERVICES --> AUDIT
    SERVICES --> SCHEMA
    AUDIT --> SCHEMA
    SCHEMA --> MYSQL
    SERVICES --> R2
```

### القواعد المعمارية الحاكمة
- **الراوتر بلا منطق أعمال، والخدمة لا تقرأ `ctx`**: الراوتر يتحقق من المدخلات عبر `Zod` ويفرض بوابة التفويض (`moduleProcedure` / `branchScopedProcedure`)، بينما تستقبل الخدمة كائن `Actor` الصرف وتنفذ كامل آثارها داخل `withTx` (`ROLLBACK` كامل عند أي فشل).
- **إنفاذ الصلاحيات وعزل الفروع خادمي دائماً**: تُحقن `scopedBranchId` و`scopedOwnerId` في سياق الإجراء الخادمي لمنع ثغرات `IDOR` أو افتراض الفرع الصامت.
- **اكتمال الشريحة الرأسية (`Definition of Done`)**: لا تُعد أي ميزة مكتملة إلا باكتمال عقد البيانات، والخدمة الذرية، والراوتر المفوّض، والشاشة المتجاوبة المربوطة بالتنقل، واجتياز فحص الأنواع والحراس والاختبارات.

---

## التكديس التقني (`Tech Stack`)

| الطبقة | التقنيات المعتمدة |
| --- | --- |
| **الواجهة الأمامية** | `React 19.3` · `TypeScript 5.9` · `Vite 7.3` · `Tailwind CSS 4.3` · `Radix UI / shadcn/ui` · `wouter` · `TanStack Query v5` · `TanStack Table v8` · `Lucide Icons` · `Dexie (IndexedDB)` · `Workbox PWA` |
| **الخادم والـ API** | `Node.js 24.22.3` · `Express 4.22` · `tRPC v11.36` · `Zod v4` · `jose (JWT)` + `scrypt` · `Helmet` · `Pino` · `esbuild` |
| **قاعدة البيانات والمال** | `MySQL 8.0 / 8.4` · `Drizzle ORM 0.45` · `mysql2` · `decimal.js` (`HALF_UP` صارم للعملات والكميات الكسرية) |
| **الطباعة والملفات والوسائط** | `pdf-lib` + `@pdf-lib/fontkit` · `ExcelJS` · `PapaParse` · `QRCode` · `@zxing/library` · `@imgly/background-removal` · `@aws-sdk/client-s3 (Cloudflare R2)` |
| **الجودة والأمان والـ CI** | `Vitest 4` · `Playwright` · `ESLint 9` · `Prettier` · `Husky` · `GitHub Actions (8 DB Shards)` · `CodeQL` · `OSV-Scanner` · `Sentry` |

---

## هيكل المستودع (`Repository Structure`)

```text
business_management_system/
├── client/                  # تطبيق الواجهة الأمامية (React 19 + Tailwind v4 + PWA)
│   └── src/
│       ├── pages/           # 267+ شاشة تشغيلية وإدارية ومتجر إلكتروني
│       ├── components/      # مكونات التصميم الموحدة (DataTable, AppSelect, MoneyInput, PermissionMatrix...)
│       └── lib/             # عميل tRPC، محرك الطباعة، تنسيق العملات، مخزن الأوفلاين، وسياسة النطاقات
├── server/                  # الخادم الخلفي (Express + tRPC v11)
│   ├── routers/             # 96 راوتر tRPC (تحقق المدخلات وتفويض الصلاحيات فقط)
│   ├── services/            # 820+ خدمة منطق أعمال ذرية (withTx) ومحركات المحاسبة والمخزون والتدقيق
│   ├── config/              # سياسات البذر والإعدادات البيئية المحروسة
│   └── hr-bridge-worker.ts  # عامل مزامنة أجهزة الحضور والبصمة المستقل
├── shared/                  # العقود المشتركة بين الخادم والعميل (الصلاحيات، قواميس الحالات، الأخطاء، تصنيف التدقيق)
├── drizzle/                 # مخطط قاعدة البيانات (schema.ts — 345+ جدولاً) وهجرات SQL المحكومة
├── scripts/                 # 49+ حارساً معمارياً، أدوات الهجرة الآمنة، الأرشفة الباردة، النشر، وتنسيق الجلسات
├── deploy/                  # قوالب التشغيل والنشر والخدمات المساندة
├── tests/                   # اختبارات التكامل واختبارات المتجر من الطرف إلى الطرف (Playwright)
└── docs/                    # الوثائق الهندسية، العقود التشغيلية، وأدلة التعافي من الكوارث
```

---

## دليل التشغيل السريع للتطوير المحلي (`Quick Start`)

### 1. المتطلبات الأساسية
- **Node.js**: الإصدار `24.22.3` (مطابق لملف `.node-version` وحارس `runtime:verify`).
- **pnpm**: الإصدار `9.15.9` (`corepack enable`).
- **Docker + MySQL**: حاوية `MySQL 8.0` محلية مخصّصة للتطوير بمعرّف حاوية ووسوم تطوير صريحة ومنفذ حلقة محلية منفصل خارج `3306/3307` (راجع خطوات إنشاء الحاوية في [`docs/local-inventory-init.md`](docs/local-inventory-init.md))، وقاعدة اختبار منفصلة على المنفذ `3310` عند تشغيل اختبارات التكامل.

### 2. إعداد متغيرات البيئة وحاوية التطوير

انسخ ملف المثال `.env.example` إلى `.env` واضبط وضع التطوير المحلي (`NODE_ENV=development` بدلاً من القيمة الإنتاجية الافتراضية في القالب) مع رابط قاعدة التطوير المخصّصة ومفتاح الجلسة وكلمة مرور المدير:

```bash
cp .env.example .env
# اضبط داخل .env:
# NODE_ENV=development
# DATABASE_URL="<رابط اتصال حاوية MySQL المحلية على 127.0.0.1 — راجع docs/local-inventory-init.md>"
# JWT_SECRET="<STRONG_RANDOM_SECRET>"
# ADMIN_PASSWORD="<STRONG_ADMIN_PASSWORD>"
```

> [!IMPORTANT]
> - يرفض حارس `scripts/db-push-guard.mjs` تشغيل `pnpm db:push` ما لم يكن `NODE_ENV=development` صراحةً.
> - ترفض سياسة البذر المحروسة (`server/config/seedPolicy.ts`) كلمات المرور الافتراضية المنشورة أو الضعيفة (أقل من 10 خانات). اضبط قيمة `ADMIN_PASSWORD` قوية داخل `.env`، **واحرص على وضعها بين علامتَي اقتباس مزدوجتين `"..."` إذا احتوت على الرمز `#`** حتى لا يقتطعها محلل `dotenv`.

### 3. تثبيت الاعتماديات وتهيئة المخطط والبذر وجاهزية المخزون

بعد تجهيز حاوية التطوير المخصّصة واستخراج معرّف الخادم `@@server_uuid` وفق [`docs/local-inventory-init.md`](docs/local-inventory-init.md)، نفّذ التسلسل التالي لتفعيل جاهزية إسقاطات المخزون (`db:dev:inventory:init`) قبل تشغيل الخادم:

```bash
pnpm install
pnpm db:push
CONFIRM_SAMPLE_DATA_SEED=1 pnpm seed
pnpm db:dev:inventory:init \
  --container "$DEV_INVENTORY_CONTAINER" \
  --server-uuid "$DEV_INVENTORY_SERVER_UUID" \
  --confirm-local-development
pnpm dev
```

يعمل خادم التطوير المحلي افتراضياً على `http://localhost:3000` (حساب المدير الافتراضي للتطوير: `admin@alroya.local` بكلمة المرور المضبوطة في `ADMIN_PASSWORD`).

---

## بوابات التحقق والجودة والأوامر المرجعية

| الأمر | الوظيفة |
| --- | --- |
| `pnpm check` | فحص إصدار `Node.js` + فحص أنواع `TypeScript` الكامل للإنتاج (`tsc --noEmit`) |
| `pnpm check:test-types` | فحص أنواع شجرة الاختبارات بالكامل عبر `tsconfig.test.json` |
| `pnpm check:guards` | تشغيل حزمة الحراس المعماريين الآليين (**49 حارساً**) قبل الالتزام والدفع |
| `pnpm test:unit` | تشغيل حزمة اختبارات الوحدة السريعة (**827 ملف اختبار** بدون اتصال قاعدة بيانات) |
| `pnpm test:db:init` | تهيئة قاعدة الاختبار المحلية الطازجة على المنفذ `3310` (محمية من لمس منفذ `3306`) |
| `pnpm test` | تشغيل حزمة الاختبارات الشاملة (`TZ=UTC` إلزامياً — وحدات + تكامل قاعدة البيانات) |
| `pnpm test:storefront:e2e` | تشغيل اختبارات المتجر الإلكتروني عبر `Playwright` |
| `pnpm build && pnpm start` | بناء حزم الإنتاج (`Vite` + `esbuild` للخادم وعامل الحضور) وتشغيلها من `dist/` |

> [!TIP]
> لتشغيل ملف اختبار واحد بسرعة أثناء التطوير بدلاً من الحزمة الكاملة:
> ```bash
> pnpm exec cross-env TZ=UTC vitest run server/services/__tests__/sale.test.ts
> ```

---

## حزمة الحراس الآليين (`Automated Ratchet Guards`)

يُحرس المستودع بـ **49 فحصاً آلياً** ضمن `pnpm check:guards` وخط أنابيب `GitHub Actions CI` لمنع التراجع الهندسي، ومن أبرزها:

- **السلامة المالية والمحاسبية**: منع `z.string()` العارية على الحقول المالية (`check:money-schemas`)، ومنع حدود التوقيت المحلي بدلاً من يوم العمل القياسي `UTC` (`check:date-boundaries`)، وفحص سلامة البطاقات الرقمية ووسيط الاستلام (`audit:grni`) ومسيّرات الرواتب (`audit:payroll`).
- **الأمان وعزل الصلاحيات والفروع**: منع افتراض الفرع الصامت `?? 1` (`check:branch`)، ومطابقة جرد نقاط النهاية وبوابات التفويض (`check:authz` / `authz-guard-diff`)، وفحص حدود استيراد الطبقات (`check:layer-imports`)، وفحص تبعيات `Zod` ومحلل `HTTP` وثغرات `OSV` و`CodeQL`.
- **سلامة الهجرات والمخطط**: كشف تصادم أرقام وطوابع الهجرات مع `origin/main` قبل الدفع (`check:migrations`) والتحقق الحي من تطابق المخطط (`db:verify`) وتزامن الحقائق المعمارية (`check:arch-facts`).
- **اتساق تجربة المستخدم العربية (`RTL & Design System`)**: فرض الأرقام اللاتينية `ar-IQ-u-nu-latn` بصفر تسامح (`check:locale-numbers`)، ومنع الإيموجي في الشاشات لصالح `lucide-react` (`check:emoji`)، وحراسة تعامد جداول البيانات في `RTL` (`check:table-integrity`)، والتجاوب مع الهواتف واللوحيات (`check:responsive-layout`)، وتطابق حقول الإنشاء والتعديل (`check:form-parity`).

---

## فهرس الوثائق الهندسية والتشغيلية

- [`CLAUDE.md`](CLAUDE.md) — المرجع الهندسي الشامل، وقواعد الطبقات، والقرارات التشغيلية السارية.
- [`PROJECT.md`](PROJECT.md) — معمارية مصفوفة الصلاحيات الذرية والسقوف التشغيلية (`OperationalCaps`).
- [`TEST_INFRA.md`](TEST_INFRA.md) — بنية الاختبارات وعزل قواعد بيانات الاختبار والشاردات.
- [`docs/DESIGN_SYSTEM.md`](docs/DESIGN_SYSTEM.md) — نظام التصميم البصري، التوكنز الدلالية، ومكونات الواجهة الموحدة.
- [`docs/cash-core-design.md`](docs/cash-core-design.md) — تصميم النواة النقدية، الخزينة، وتسوية الورديات.
- [`docs/grni-three-way-matching-playbook.md`](docs/grni-three-way-matching-playbook.md) — دليل المطابقة الثلاثية للمشتريات وحساب `GRNI`.
- [`docs/stocktake-contract.md`](docs/stocktake-contract.md) — عقد جلسات الجرد المخزني والاعتماد المرحلي والتسويات.
- [`docs/delivery-fulfillment-aftercare-operations.md`](docs/delivery-fulfillment-aftercare-operations.md) — عمليات التجهيز، التوصيل، التحصيل، وخدمة ما بعد البيع.
- [`docs/media-storage-r2.md`](docs/media-storage-r2.md) — معمارية تخزين وسائط المنتجات الهجينة عبر `Cloudflare R2`.
- [`docs/local-test-db.md`](docs/local-test-db.md) و[`docs/local-inventory-init.md`](docs/local-inventory-init.md) — تهيئة قواعد التطوير والاختبار المحلية المعزولة.
- [`docs/disaster-recovery.md`](docs/disaster-recovery.md) — خطة التعافي من الكوارث، النسخ الاحتياطي المشفّر، وتدريبات الاستعادة (`db:restore-drill`).
- [`docs/playbook.md`](docs/playbook.md) — دليل تنسيق الجلسات المتوازية (`coord`) وحوكمة الدمج الآمن.

---

## الأمان والترخيص

- يُحظر تضمين أي مفاتيح سرية أو شهادات أو نسخ قواعد بيانات داخل المستودع؛ تُدار جميع الأسرار عبر ملفات بيئية محلية معزولة الصلاحيات خارج نطاق `Git`.
- هذا المشروع مرخّص بموجب رخصة **MIT** (كما هو محدد في [`package.json`](package.json)).
