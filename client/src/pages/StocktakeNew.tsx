import { STOCKTAKE_SCOPE_LABEL as SCOPE_TYPE_LABEL } from "@shared/inventoryTerms";
import { canLifecycleOperation } from "@/lib/lifecycleOperationAccess";
/**
 * StocktakeNew — معالج إنشاء جلسة جرد جديدة (/stocktakes/new).
 *
 * شريحة «الجرد والتسوية» (W3) — مرجع التصميم: jrd-wizard.jsx من حزمة التسليم.
 * ثلاث خطوات: (١) النطاق والفرع ← (٢) عمّال الجرد وتقسيم المناطق ← (٣) إعدادات التدقيق والتأكيد،
 * ثم شاشة «روابط العدّ ورموز الدخول» (PIN يظهر مرة واحدة + رابط /count/<code> + نسخ/واتساب).
 *
 * prefill: ?variants=1,2,3&name=… (من بطاقة الجرد الدوري/انحرافات reconcile) ⇒ نطاق MANUAL مُعبّأ.
 *
 * قرارات معتمدة (README §١٢): جرد أعمى مُثبَّت دائماً؛ الحدود الافتراضية 5٪ / 25,000 / 150,000 د.ع
 * (تعديلها للمدير+ فقط — الخادم يتجاهلها لغيره)؛ العدّ المكرر VERIFY افتراضياً؛ البيع لا يتوقف.
 *
 * مصادر البيانات:
 *  - عدّاد النطاق (FULL/MOVING/CATEGORY): trpc.stocktakes.previewScopeCount — يعكس ما ستُنشأ به
 *    الجلسة فعلاً (نفس منطق resolveScope في create.ts). كان يعتمد onHand.length ⇒ يعدّ صفوف
 *    branchStock السابقة فقط ⇒ يُخفي الأصناف التي لم تُلامَس بحركة بعد ⇒ فارقٌ قاتلٌ في الجرد
 *    الافتتاحي (يعرض ٤٩٠ بدل الآلاف).
 *  - منتقي MANUAL: trpc.stocktakes.pickerVariants (يحترم عزل الفرع خادمياً) — يبدأ من الكتالوج
 *    بـLEFT JOIN على branchStock فيُظهر حتى المنتجات بلا صفّ رصيدٍ للفرع (يعرضها الكاشير «مخزون 0»).
 *    كان الاستخدام السابق trpc.inventory.onHand يبدأ من branchStock بـINNER JOIN فيُخفيها ⇒ فارقٌ
 *    قاتلٌ (المستخدم يرى المنتج في الكاشير ولا يجده في اختيار الجرد لتصحيحه — بلاغ المالك ٢٤/٨).
 *  - المستخدمون (تكليف USER): trpc.stocktakes.assignableUsers — warehouseProcedure، قائمة منسدلة
 *    لكل الأدوار المخوّلة؛ الإدخال اليدوي لمعرّف الحساب يبقى بديلاً عند فشل التحميل.
 *  - الفئات (CATEGORY): trpc.catalog.categories — النطاق مفعَّل، والخادم يحلّ منتجات الفئات لحظة الإنشاء.
 *
 * جميع العاملين يرون نطاق الجرد المشترك نفسه؛ المنطقة وصفٌ للتوجيه الميداني فقط.
 */
import { AppSelect } from "@/components/ui/AppSelect";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { PageHeader } from "@/components/PageHeader";
import { UnifiedSearchInput } from "@/components/search/UnifiedSearchInput";
import { InferredBranchField } from "@/components/form/InferredField";
import { formatIqd } from "@/lib/money";
import { notify } from "@/lib/notify";
import { internalUrl } from "@/lib/siteHosts";
import { trpc } from "@/lib/trpc";
import { openWhatsApp } from "@/lib/whatsapp";
import { useDebouncedValue } from "@/hooks/useDebouncedValue";
import { useUnsavedGuard } from "@/hooks/useUnsavedGuard";
import { useEffect, useMemo, useState } from "react";
import { Link, useLocation } from "wouter";
import { Check, AlertTriangle, Printer, ScanBarcode, CheckCircle2 } from "lucide-react";

/* ───────────────────────── ثوابت ───────────────────────── */

type StScope = "FULL" | "MOVING" | "CATEGORY" | "MANUAL";
type Method = "PIN" | "USER";
type DupPolicy = "VERIFY" | "BLOCK";



/** تسمية دور الحساب في منتقي تكليف USER (مخرج assignableUsers: {id,name,role}). */
const USER_ROLE_LABEL: Record<string, string> = {
  admin: "مدير النظام",
  manager: "مدير فرع",
  warehouse: "أمين مخزن",
  cashier: "كاشير",
};

/** الحدود الافتراضية المعتمدة من المالك (README §١٢). */
const DEFAULT_THRESHOLD_PCT = "5";
const DEFAULT_THRESHOLD_VALUE = "25000";
const DEFAULT_DUAL_THRESHOLD = "150000";
const PICKER_PAGE_SIZE = 200;

const selectCls =
  "h-9 w-full rounded-md border border-input bg-transparent px-2 text-sm shadow-xs focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring";

const nf = (n: number | null | undefined) => Number(n ?? 0).toLocaleString("ar-IQ-u-nu-latn");

/** مبلغ صحيح/عشري حتى منزلتين — يُرسَل نصاً (عقد §٣: thresholds strings). */
const isMoneyStr = (s: string) => /^\d+(\.\d{1,2})?$/.test(s.trim());

const fmtMoneyLabel = (s: string) => (isMoneyStr(s) ? formatIqd(s) : "—");

interface WorkerRow {
  key: string;
  name: string;
  method: Method;
  userId: string; // نصّ خام من المدخل — يُحوَّل عند الإرسال (ليس مالاً)
  zone: string;
}

/** مخرج create حسب العقد §٣. */
interface CreateResult {
  sessionId: number;
  code: string;
  itemCount: number;
  assignments: Array<{
    assignmentId: number;
    name: string;
    method: Method;
    zone: string | null;
    /** يظهر مرة واحدة فقط — لا يُخزَّن إلا hash في الخادم. */
    pin?: string;
    itemCount: number;
  }>;
}

/** يحوّل نصاً «id,id,…» إلى قائمة معرّفات فريدة صحيحة موجبة. */
function parseIds(csv: string): number[] {
  const ids = csv
    .split(",")
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isInteger(n) && n > 0);
  return Array.from(new Set(ids));
}

/**
 * قراءة prefill مرة واحدة من شريط العنوان: ?variants=1,2&name=…
 * أو — لقوائم كبيرة (تفادي URL عملاق) — ?prefillKey=<مفتاح> تشير لقائمة محفوظة في sessionStorage.
 * prefillKey له الأولوية إن وُجد.
 */
function readPrefill(): { variantIds: number[]; name: string } {
  try {
    const p = new URLSearchParams(window.location.search);
    const name = p.get("name") ?? "";
    const key = p.get("prefillKey");
    if (key) {
      const raw = sessionStorage.getItem(key);
      if (raw) {
        try {
          const arr = JSON.parse(raw);
          const ids = Array.isArray(arr)
            ? Array.from(new Set(arr.map((n: unknown) => Number(n)).filter((n) => Number.isInteger(n) && n > 0)))
            : [];
          return { variantIds: ids, name };
        } catch {
          /* مفتاح تالف — نسقط إلى variants */
        }
      }
    }
    return { variantIds: parseIds(p.get("variants") ?? ""), name };
  } catch {
    return { variantIds: [], name: "" };
  }
}

/* ───────────────────────── الصفحة ───────────────────────── */

export default function StocktakeNew() {
  const [, navigate] = useLocation();
  const [prefill] = useState(readPrefill);

  const me = trpc.auth.me.useQuery();
  const canOperation = (path: string) => canLifecycleOperation(me.data, path, true);
  const role = me.data?.role ?? "";
  const isManagerPlus = role === "admin" || role === "manager" || me.data?.isOwner === true;
  const isWarehouseOnly = !isManagerPlus;

  const branchesQ = trpc.branches.list.useQuery();

  /* ─── حالة المعالج ─── */
  const [step, setStep] = useState(0);
  const [name, setName] = useState(prefill.name);
  // ⛔ لا نبدأ الحالةَ بـ0 لأنّ `?? 1`/`|| firstBranch` كان بابَ IDOR (`check:branch`):
  //    `<InferredBranchField>` أدناه يُسندها من الاستنتاج الخادميّ، والأدمن/المالك يتجاوز بقصدٍ صريح.
  const [branchId, setBranchId] = useState<number | null>(null);
  const [scopeType, setScopeType] = useState<StScope>(prefill.variantIds.length > 0 ? "MANUAL" : "FULL");
  const [movingDays, setMovingDays] = useState("30");
  const [manualIds, setManualIds] = useState<number[]>(prefill.variantIds);
  const [categoryIds, setCategoryIds] = useState<number[]>([]);
  const [pickQ, setPickQ] = useState("");
  const [pickPage, setPickPage] = useState(0);

  const [workers, setWorkers] = useState<WorkerRow[]>([
    { key: "w1", name: "", method: "USER", userId: "", zone: "" },
  ]);

  const [thresholdPct, setThresholdPct] = useState(DEFAULT_THRESHOLD_PCT);
  const [thresholdValue, setThresholdValue] = useState(DEFAULT_THRESHOLD_VALUE);
  const [dualThreshold, setDualThreshold] = useState(DEFAULT_DUAL_THRESHOLD);
  const [directUnderThreshold, setDirectUnderThreshold] = useState(true);
  const [waNotify, setWaNotify] = useState(true);
  const [dupPolicy, setDupPolicy] = useState<DupPolicy>("VERIFY");
  // المسح الإلزامي اختياريّ (يُفعّله المدير) حتى تحديث تطبيق أندرويد ليُرسل دليل المسح — إذ لا
  // يستطيع عمّاله عدّ جلسة SCAN_REQUIRED بعد (مراجعة Codex #4). الافتراض FREE = سلوك اليوم بلا كسر.
  const [scanRequired, setScanRequired] = useState(false);
  // حوكمة م٥: إلزام إعادة العدّ فعلياً لكل صنفٍ فوق الحدّ قبل الاعتماد (قرار المدير وحده لا يكفي).
  // الافتراض false = سلوك اليوم بلا كسر.
  const [requireRecountOverThreshold, setRequireRecountOverThreshold] = useState(false);
  const [notes, setNotes] = useState("");

  /* «جرد افتتاحي» (الافتتاح التدريجي ١٨/٧): متاح لمدير فأعلى وضمن نافذة وضع الافتتاح الفعّالة فقط —
     المفتاح يظهر معطَّلاً خارجهما والخادم يفرض الشرطين بأي حال. */
  const [isOpeningSession, setIsOpeningSession] = useState(false);
  const openingModeQ = trpc.system.getOpeningMode.useQuery();
  const openingWindowActive = openingModeQ.data?.active === true;

  const [created, setCreated] = useState<CreateResult | null>(null);

  // حارس مغادرة أثناء معالجٍ جارٍ: خطوةٌ متقدّمة أو تحديدٌ فعليّ (اسم/عمّال/منتجات) يعني عملاً
  // لم يُحفظ بعد — إغلاق التبويب/تحديث الصفحة سيهدره (الجلسة تُنشأ فقط عند «إنشاء الجلسة»).
  const isWizardDirty =
    !created &&
    (step > 0 ||
      name.trim() !== "" ||
      manualIds.length > 0 ||
      categoryIds.length > 0 ||
      workers.some((w) => w.name.trim() !== ""));
  useUnsavedGuard(isWizardDirty);

  /* الفرع: مصدرُه استنتاجُ الجلسة (`<InferredBranchField>` يُسند `branchId` أوّل ما يصل)؛
     دور المخزن مُقيَّد بفرعه — الخادمُ يُجبره أيضاً، والاستنتاجُ يعرضه قراءةً فقط له.
     [منع] لا نمرّر رقماً افتراضياً هنا (`?? 1`/`|| firstBranch` كان بابَ IDOR — `check:branch`).
        القيمةُ الرقميّة الوحيدة قبل الاستنتاج هي **الصفر الحارس**: كلّ استعلامٍ يستهلكه يعطّل
        نفسه بـ`> 0`. الاستخدام: `branchIdOrZero`، ولا يُذكر مصطلح «استنتاج فرع» في اسمه كي لا
        يُلبَس على قارئٍ لاحق. */
  const branches = branchesQ.data ?? [];
  const branchIdOrZero = branchId === null ? 0 : branchId;
  const effectiveBranchId = branchIdOrZero;
  const branchName = branches.find((b) => b.id === effectiveBranchId)?.name ?? "—";

  /* منتجات الفرع — لمنتقي MANUAL فقط. بحثٌ خادميّ + صفحات حقيقية؛ نطلب صفاً إضافياً
     لاكتشاف الصفحة التالية بلا COUNT كامل، ونُظهر ٢٠٠ صف في كل صفحة.
     `stocktakes.pickerVariants` يبدأ من الكتالوج بـLEFT JOIN على branchStock ⇒ يُظهر حتى
     المنتجات بلا صفّ رصيدٍ للفرع (يعرضها الكاشير «مخزون 0» بنفس النمط). الاستخدام السابق
     `inventory.onHand` يبدأ من branchStock بـINNER JOIN ⇒ كان يُخفيها فيختفي الصنف من اختيار
     الجرد فلا يستطيع المستخدم تصحيح رصيده (بلاغ المالك ٢٤/٨).
     عدّاد النطاق يُحسب خادمياً عبر `stocktakes.previewScopeCount` بنفس منطق resolveScope حرفياً. */
  const debouncedPickQ = useDebouncedValue(pickQ, 250);
  useEffect(() => setPickPage(0), [effectiveBranchId, scopeType]);
  const onHandQ = trpc.stocktakes.pickerVariants.useQuery(
    {
      branchId: effectiveBranchId,
      q: debouncedPickQ.trim() || undefined,
      limit: PICKER_PAGE_SIZE + 1,
      offset: pickPage * PICKER_PAGE_SIZE,
    },
    { enabled: (effectiveBranchId > 0 && scopeType === "MANUAL") && canOperation("stocktakes.pickerVariants") }
  );
  const onHandQData = canOperation("stocktakes.pickerVariants") ? onHandQ.data : undefined;
  const onHand = onHandQData ?? [];

  /* قائمة الفئات (لنطاق CATEGORY). */
  const categoriesQ = trpc.catalog.categories.useQuery(undefined, { enabled: (scopeType === "CATEGORY") && canOperation("catalog.categories") });
  const categoriesQData = canOperation("catalog.categories") ? categoriesQ.data : undefined;
  const categoryOptions = categoriesQData ?? [];

  /* حسابات قابلة للتكليف (USER) — warehouseProcedure: متاحة لكل الأدوار المخوّلة. */
  const wantsUser = workers.some((w) => w.method === "USER");
  const usersQ = trpc.stocktakes.assignableUsers.useQuery(undefined, { enabled: (wantsUser) && canOperation("stocktakes.assignableUsers") });
  const usersQData = canOperation("stocktakes.assignableUsers") ? usersQ.data : undefined;
  const userOptions = usersQData ?? [];

  /* عدّاد النطاق الحقيقي (يعكس ما سيُنشأ فعلاً عند الضغط على «إنشاء»):
     FULL/MOVING/CATEGORY يُحسبان خادمياً؛ MANUAL يُحسب في العميل من الاختيار.
     يستبعد المُفتتَح والمرتبط بالمشتريات في OPENING، والبكج دائماً، والأمانة في OPENING فقط — مطابقة كاملة
     لـcreate.ts:resolveScope. الشرط `enabled`: CATEGORY لا يُستدعى إلا بعد اختيار فئة (يوفّر
     roundtrip فارغاً) — MANUAL محلي فيتخطّى الاستعلام. */
  const previewCountQ = trpc.stocktakes.previewScopeCount.useQuery(
    {
      branchId: effectiveBranchId,
      sessionType: isOpeningSession ? "OPENING" : "NORMAL",
      scopeType: scopeType === "MANUAL" ? "FULL" : (scopeType as "FULL" | "MOVING" | "CATEGORY"),
      movingDays: scopeType === "MOVING" ? Number(movingDays) || 30 : undefined,
      categoryIds: scopeType === "CATEGORY" ? categoryIds : undefined,
    },
    {
      enabled:
        (effectiveBranchId > 0 &&
        scopeType !== "MANUAL" &&
        (scopeType !== "CATEGORY" || categoryIds.length > 0)) && canOperation("stocktakes.previewScopeCount"),
    },
  );
  const previewCountQData = canOperation("stocktakes.previewScopeCount") ? previewCountQ.data : undefined;
  const previewCount = previewCountQData ?? null;

  // تغطية الباركود لنطاق MANUAL (متغيّرات مختارة صراحةً) — نطاقات FULL/MOVING/CATEGORY
  // تأتي تغطيتها ضمن previewCount.coverage. بوّابة جاهزية م٢.
  const manualCoverageQ = trpc.stocktakes.barcodeCoverage.useQuery(
    { variantIds: manualIds },
    { enabled: (scopeType === "MANUAL" && manualIds.length > 0) && canOperation("stocktakes.barcodeCoverage") },
  );
  const manualCoverageQData = canOperation("stocktakes.barcodeCoverage") ? manualCoverageQ.data : undefined;
  const coverage =
    scopeType === "MANUAL" ? (manualCoverageQData ?? null) : (previewCount?.coverage ?? null);

  const scopeCount: number | null =
    scopeType === "MANUAL"
      ? manualIds.length
      : scopeType === "CATEGORY" && categoryIds.length === 0
        ? 0
        : previewCountQ.isLoading
          ? null
          : (previewCount?.variantCount ?? null);

  /* قائمة المنتقي (MANUAL) — البحث خادميّ الآن (onHandQ أعلاه)، فالنتيجة جاهزة بلا فلترة محلية. */
  const pickList = onHand.slice(0, PICKER_PAGE_SIZE);
  const hasNextPickPage = onHand.length > PICKER_PAGE_SIZE;

  /* منتجات مختارة خارج الصفحة/البحث الحالي (اختيار سابق أو prefill من شاشة أخرى). */
  const selectedOutsidePage = useMemo(() => {
    const known = new Set(pickList.map((r) => Number(r.variantId)));
    return manualIds.filter((id) => !known.has(id));
  }, [pickList, manualIds]);

  const validWorkers = workers.filter((w) => w.name.trim() !== "");

  /* ─── التحقق لكل خطوة ─── */
  const stepError = (): string | null => {
    if (step === 0) {
      if (!effectiveBranchId) return "اختر الفرع.";
      if (scopeType === "CATEGORY" && categoryIds.length === 0) return "اختر فئة واحدة على الأقل.";
      if (scopeType === "MANUAL" && manualIds.length === 0) return "اختر منتجاً واحداً على الأقل.";
      // فحص الفراغ الحقيقي: النطاق الفعليّ (previewCount) — لا onHand (الذي كان يمنع الجرد
      // الافتتاحي المشروع عندما لم يكن للفرع أيّ رصيد سابق بعد).
      if ((scopeType === "FULL" || scopeType === "MOVING") && previewCount && previewCount.variantCount === 0) {
        return isOpeningSession
          ? "لا شيء يُجرَد افتتاحياً — كلّ المنتجات مُفتتَحة سلفاً أو الكتالوج فارغ."
          : "لا منتجات ضمن هذا النطاق — راجع النطاق أو الفرع.";
      }
      return null;
    }
    if (step === 1) {
      if (validWorkers.length === 0) return "أضف عاملاً واحداً على الأقل (بالاسم).";
      for (const w of validWorkers) {
        if (w.method === "USER") {
          const id = Number(w.userId);
          if (!Number.isInteger(id) || id <= 0)
            return `حدّد حساب المستخدم للعامل «${w.name.trim()}» (تكليف بحساب داخل النظام).`;
        }
      }
      return null;
    }
    if (isManagerPlus) {
      if (!isMoneyStr(thresholdPct)) return "حدّ النسبة غير صالح — رقم موجب حتى منزلتين.";
      if (!isMoneyStr(thresholdValue)) return "حدّ القيمة غير صالح — رقم موجب حتى منزلتين.";
      if (!isMoneyStr(dualThreshold)) return "حدّ الاعتماد المزدوج غير صالح — رقم موجب حتى منزلتين.";
    }
    return null;
  };
  const canNext = stepError() === null;

  /* ─── الإنشاء ─── */
  const utils = trpc.useUtils();
  const createMut = trpc.stocktakes.create.useMutation({
    onSuccess: (res) => {
      utils.stocktakes.list.invalidate();
      utils.stocktakes.stats.invalidate();
      setCreated(res as unknown as CreateResult);
      notify.ok(`أُنشئت جلسة الجرد ${(res as unknown as CreateResult).code}`);
    },
    onError: (e) => notify.err(e),
  });

  function handleCreate() {
    if (!canOperation("stocktakes.create")) return;
    const err = stepError();
    if (err) {
      notify.warn(err);
      return;
    }
    const assignments = validWorkers.map((w) => ({
      name: w.name.trim(),
      method: w.method,
      userId: w.method === "USER" ? Number(w.userId) : undefined,
      zone: w.zone.trim() || undefined,
    }));

    (canOperation("stocktakes.create") && createMut.mutate({
      name: name.trim() || `${SCOPE_TYPE_LABEL[scopeType]} — ${branchName}`,
      branchId: effectiveBranchId,
      sessionType: isOpeningSession ? "OPENING" : undefined,
      scopeType,
      movingDays: scopeType === "MOVING" ? Number(movingDays) : undefined,
      categoryIds: scopeType === "CATEGORY" ? categoryIds : undefined,
      variantIds: scopeType === "MANUAL" ? manualIds : undefined,
      blind: true, // مُثبَّت — قرار معتمد (README §١٢)
      // الحدود تُرسَل للمدير+ فقط؛ الخادم يتجاهلها لغيره ويطبّق الافتراضيات (عقد §٣).
      ...(isManagerPlus
        ? {
            thresholdPct: thresholdPct.trim(),
            thresholdValue: thresholdValue.trim(),
            dualThreshold: dualThreshold.trim(),
          }
        : {}),
      directUnderThreshold,
      // حوكمة م٥: يُرسَل للمدير+ فقط (الخادم يتجاهله لدور المخزن).
      ...(isManagerPlus ? { requireRecountOverThreshold } : {}),
      waNotify,
      dupPolicy,
      // المسح الإلزامي حين يفعّله المدير صراحةً؛ وإلا FREE (الافتراض الآمن حتى تحديث أندرويد).
      countMethod: isManagerPlus && scanRequired ? "SCAN_REQUIRED" : "FREE",
      notes: notes.trim() || undefined,
      assignments,
    }));
  }

  /* ─── شاشة النجاح: الروابط ورموز الدخول ─── */
  if (created && canOperation("stocktakes.create")) {
    return <CreatedLinksScreen created={created} sessionName={name.trim() || `${SCOPE_TYPE_LABEL[scopeType]} — ${branchName}`} waNotify={waNotify} />;
  }

  const steps = ["النطاق والفرع", "عمّال الجرد وتقسيم المناطق", "إعدادات التدقيق والتأكيد"];

  return (
    <div className="space-y-2.5">
      {/* شريط الرجوع اليدويّ («→ جلسات الجرد / جلسة جرد جديدة») صار `backHref` داخل الرأس نفسه:
          سهمٌ موحّد بدل محرفٍ خامّ، والقطعة الأخيرة كانت تكرّر العنوان الذي تحتها حرفياً. */}
      <PageHeader title="جلسة جرد جديدة" backHref="/stocktakes" backLabel="جلسات الجرد" />
      {!isManagerPlus && <p className="text-xs text-muted-foreground">إنشاء الجلسة مفوّض لك؛ إعدادات الحوكمة المتقدمة والجرد الافتتاحي مخصصة للإدارة.</p>}

      {/* مؤشر الخطوات */}
      <div className="flex items-center gap-2">
        {steps.map((s, i) => (
          <span key={s} className={`flex items-center gap-2 ${i > 0 ? "flex-1" : ""}`}>
            {i > 0 && <span className={`h-px flex-1 ${i <= step ? "bg-primary" : "bg-border"}`} />}
            <span className="flex items-center gap-1.5">
              <span
                className={`grid size-6 place-items-center rounded-full text-xs font-bold ${
                  i < step
                    ? "bg-[var(--sem-pos)] text-background"
                    : i === step
                      ? "bg-primary text-primary-foreground"
                      : "bg-muted text-muted-foreground"
                }`}
              >
                {i < step ? <Check aria-hidden className="size-3.5" /> : nf(i + 1)}
              </span>
              <span className={`text-xs font-semibold ${i === step ? "" : "text-muted-foreground"}`}>{s}</span>
            </span>
          </span>
        ))}
      </div>

      {/* ───── الخطوة ١: النطاق ───── */}
      {step === 0 && (
        <Card>
          <CardContent className="space-y-3.5 p-3.5">
            {isManagerPlus && (
              <div
                className={`flex items-start justify-between gap-3 rounded-lg border p-3 ${
                  isOpeningSession ? "border-[var(--sem-warn)]/50 bg-[var(--sem-warn-bg)]" : ""
                }`}
              >
                <div className="space-y-0.5">
                  <Label htmlFor="stk-opening" className="text-sm font-bold">
                    جرد افتتاحي (تأسيس الأرصدة)
                  </Label>
                  <p className="text-xs text-muted-foreground">
                    يثبّت العدّ كرصيد افتتاحي بلا قيود عجز/زيادة على الأرباح، ويُقفل البيع بالسالب على كل
                    منتج يُجرد. توقيعان إلزاميان، والمنتجات المجرودة افتتاحياً سابقاً تُستبعد تلقائياً.
                    {!openingWindowActive && " — يتطلب تفعيل «وضع الافتتاح» من الإعدادات أولاً."}
                  </p>
                </div>
                <Switch
                  id="stk-opening"
                  checked={isOpeningSession}
                  disabled={!openingWindowActive}
                  onCheckedChange={setIsOpeningSession}
                  aria-label="جرد افتتاحي"
                />
              </div>
            )}
            <div className="grid gap-4 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label htmlFor="stocktake-session-name">اسم الجلسة (اختياري)</Label>
                <Input id="stocktake-session-name" value={name} onChange={(e) => setName(e.target.value)} placeholder="مثال: الجرد النصف سنوي" />
              </div>
              <div className="space-y-1.5">
                {/* الفرعُ مُستنتَجٌ من الجلسة — دورُ المخزن يراه قراءةً فقط (الخادمُ يُلزمه بفرعه)،
                    والأدمن/المالك يرى «تغيير» لعبور الفروع بقصدٍ مشروع. */}
                <InferredBranchField
                  label="الفرع"
                  value={branchId}
                  onChange={(next) => setBranchId(next)}
                  disabled={isWarehouseOnly}
                />
                {isWarehouseOnly && (
                  <p className="text-2xs text-muted-foreground">دور المخزن مُقيَّد بفرعه — يُطبَّق خادمياً.</p>
                )}
              </div>
            </div>

            <div className="space-y-1.5">
              <span id="stocktake-scope-group" className="block text-sm font-medium leading-none">نطاق الجرد</span>
              <p className="text-xs text-muted-foreground">يُلتقط الرصيد الدفتري لحظة بدء الجلسة كأساس للمقارنة.</p>
              <div role="radiogroup" aria-labelledby="stocktake-scope-group" className="grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
                {(
                  [
                    ["FULL", "جرد شامل للفرع", "كل منتجات الفرع — مناسب للجرد الدوري الكبير", false],
                    ["MOVING", "المنتجات المتحركة فقط", "ما عليه حركة بيع/شراء خلال فترة — أسرع وأعلى أثراً", false],
                    ["CATEGORY", "حسب الفئة / القسم", "فئات محددة مثل الورق أو الأحبار — يحلّ الخادم منتجاتها لحظة الإنشاء", false],
                    ["MANUAL", "منتجات مختارة يدوياً", "قائمة تُنتقى منتجاً منتجاً", false],
                  ] as Array<[StScope, string, string, boolean]>
                ).map(([key, label, desc, disabled]) => (
                  <button
                    key={key}
                    type="button"
                    role="radio"
                    aria-checked={scopeType === key}
                    disabled={disabled}
                    title={disabled ? "يُفعَّل فور توفّر قائمة الفئات — استعمل «منتجات مختارة يدوياً»" : ""}
                    onClick={() => setScopeType(key)}
                    className={`rounded-lg border p-3 text-right transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${
                      scopeType === key
                        ? "border-primary bg-primary/5 ring-1 ring-primary/30"
                        : "border-border hover:bg-muted/50"
                    }`}
                  >
                    <p className="text-sm font-bold">{label}</p>
                    <p className="mt-0.5 text-xs text-muted-foreground">{desc}</p>
                  </button>
                ))}
              </div>
            </div>

            {scopeType === "MOVING" && (
              <div className="space-y-1.5">
                <Label htmlFor="stocktake-moving-days">فترة الحركة</Label>
                <AppSelect
                  id="stocktake-moving-days"
                  aria-label="فترة الحركة"
                  className="max-w-xs"
                  value={movingDays}
                  onValueChange={setMovingDays}
                >
                  <option value="7">آخر 7 أيام</option>
                  <option value="30">آخر 30 يوماً</option>
                  <option value="90">آخر 90 يوماً</option>
                </AppSelect>
              </div>
            )}

            {scopeType === "CATEGORY" && (
              <div className="space-y-1.5">
                <span id="stocktake-categories-group" className="block text-sm font-medium leading-none">الفئات المشمولة</span>
                {categoriesQ.isLoading ? (
                  <p className="text-xs text-muted-foreground">جارٍ تحميل الفئات…</p>
                ) : categoryOptions.length === 0 ? (
                  <p className="text-xs text-[var(--stock-low)]">لا فئات معرّفة في النظام — استعمل «منتجات مختارة يدوياً».</p>
                ) : (
                  <div role="group" aria-labelledby="stocktake-categories-group" className="flex flex-wrap gap-2">
                    {categoryOptions.map((c) => {
                      const id = Number(c.id);
                      const on = categoryIds.includes(id);
                      return (
                        <button
                          key={id}
                          type="button"
                          aria-pressed={on}
                          onClick={() =>
                            setCategoryIds((prev) => (on ? prev.filter((x) => x !== id) : [...prev, id]))
                          }
                          className={`inline-flex items-center gap-1 rounded-full border px-3 py-1.5 text-sm transition-colors ${
                            on
                              ? "border-primary bg-primary/10 font-semibold text-primary"
                              : "border-border hover:bg-muted/50"
                          }`}
                        >
                          {on ? <Check aria-hidden className="size-3.5" /> : null}
                          {c.name}
                        </button>
                      );
                    })}
                  </div>
                )}
                <p className="text-2xs text-muted-foreground">
                  منتجات الفئات تُحلّ خادمياً لحظة الإنشاء (اللقطة الدفترية) وتُوزَّع كتلاً متساوية على كل العمّال.
                </p>
              </div>
            )}

            {scopeType === "MANUAL" && (
              <div className="space-y-1.5">
                <Label htmlFor="stocktake-manual-search">اختيار المنتجات</Label>
                <div className="flex flex-wrap items-center gap-2">
                  <UnifiedSearchInput
                    id="stocktake-manual-search"
                    value={pickQ}
                    onChange={(v) => { setPickQ(v); setPickPage(0); }}
                    debounceMs={0}
                    placeholder="بحث بالاسم أو رمز الصنف أو أي باركود…"
                    className="max-w-sm"
                  />
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={pickList.length === 0}
                    onClick={() =>
                      setManualIds((prev) => Array.from(new Set([...prev, ...pickList.map((r) => Number(r.variantId))])))
                    }
                  >
                    تحديد المعروض ({nf(pickList.length)})
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    disabled={manualIds.length === 0}
                    onClick={() => setManualIds([])}
                  >
                    مسح التحديد
                  </Button>
                </div>
                <div className="max-h-56 overflow-auto rounded-lg border">
                  {onHandQ.isLoading && (
                    <p className="p-4 text-center text-sm text-muted-foreground">جارٍ تحميل منتجات الفرع…</p>
                  )}
                  {pickList.map((r) => {
                    const vid = Number(r.variantId);
                    const on = manualIds.includes(vid);
                    return (
                      <label
                        key={vid}
                        className="flex cursor-pointer items-center gap-2.5 border-b px-3 py-2 text-sm last:border-0 hover:bg-muted/50"
                      >
                        <input
                          type="checkbox"
                          className="size-4"
                          checked={on}
                          onChange={() =>
                            setManualIds(on ? manualIds.filter((x) => x !== vid) : [...manualIds, vid])
                          }
                        />
                        <span className="font-semibold">{r.productName}</span>
                        <span className="text-xs text-muted-foreground">
                          {[r.variantName, r.color, r.size].filter(Boolean).join(" / ")}
                        </span>
                        <span className="mr-auto font-mono text-xs text-muted-foreground" dir="ltr">
                          {r.sku}
                        </span>
                      </label>
                    );
                  })}
                  {!onHandQ.isLoading && pickList.length === 0 && (
                    <p className="p-4 text-center text-sm text-muted-foreground">لا منتجات مطابقة للبحث.</p>
                  )}
                </div>
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs text-muted-foreground">
                    الصفحة {nf(pickPage + 1)} · {nf(pickList.length)} منتج معروض
                  </span>
                  <div className="flex gap-2">
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={pickPage === 0 || onHandQ.isFetching}
                      onClick={() => setPickPage((page) => Math.max(0, page - 1))}
                    >
                      السابق
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={!hasNextPickPage || onHandQ.isFetching}
                      onClick={() => setPickPage((page) => page + 1)}
                    >
                      التالي
                    </Button>
                  </div>
                </div>
                {selectedOutsidePage.length > 0 && (
                  <p className="rounded-md px-3 py-2 text-xs badge-stock-low">
                    {nf(selectedOutsidePage.length)} من المنتجات المختارة خارج الصفحة أو البحث الحالي — تبقى
                    محددة ضمن النطاق ويتحقق الخادم منها عند الإنشاء.
                  </p>
                )}
              </div>
            )}

            <div className="space-y-2 rounded-lg bg-muted/60 px-4 py-3 text-sm">
              <div className="flex items-center justify-between">
                <span className="font-semibold">منتجات ضمن النطاق:</span>
                {scopeCount == null ? (
                  <span className="inline-block rounded-full border bg-muted px-2.5 py-0.5 text-xs font-semibold text-muted-foreground">
                    جارٍ الحساب…
                  </span>
                ) : (
                  <span
                    className={`inline-block rounded-full px-2.5 py-0.5 text-xs font-semibold ${
                      scopeCount > 0 ? "badge-status-pending" : "badge-stock-out"
                    }`}
                  >
                    {nf(scopeCount)} منتجاً (متغيّراً)
                  </span>
                )}
              </div>
              {/* السطر الثاني: تفصيل المنتج/المتغيّر لتوضيح الحبيبة (خصوصاً في FULL) — يساعد المستخدم
                  يفهم أن ١٤٥٣ منتجاً قد يعطي أكثر من ذلك بعدد المتغيّرات (لون/قياس). */}
              {previewCount && previewCount.productCount > 0 && (
                <p className="text-xs text-muted-foreground">
                  {nf(previewCount.productCount)} منتجاً أمّاً × متوسّط {(
                    previewCount.variantCount / Math.max(previewCount.productCount, 1)
                  ).toFixed(1)} متغيّر لكل منتج
                </p>
              )}
              {/* البدائل (باركودات إضافيّة تشير لنفس productUnit): لا تُعدّ منفصلةً لأنها تشترك
                  في نفس صفّ المخزون مع الأصل — الجرد الشامل يشملها حكماً ضمن سلعتها. */}
              {scopeType === "FULL" && (
                <p className="text-xs text-muted-foreground">
                  الباركودات البديلة تُجرَد ضمن سلعتها الأصليّة (مخزونها موحّد مع الأصل).
                </p>
              )}
              {/* استبعاد OPENING: شفافيّة — لماذا العدد أقلّ من المتوقّع في الجرد الافتتاحي. */}
              {isOpeningSession && previewCount && previewCount.excludedOpened > 0 && (
                <p className="text-xs text-muted-foreground">
                  استُبعد {nf(previewCount.excludedOpened)} منتجاً مُفتتَحاً مسبقاً — يُجرَد جرداً دورياً لا افتتاحياً.
                </p>
              )}
              {isOpeningSession && previewCount && previewCount.excludedPurchased > 0 && (
                <p className="text-xs text-muted-foreground">
                  استُبعد {nf(previewCount.excludedPurchased)} صنفاً مرتبطاً بقائمة مشتريات غير ملغاة في هذا الفرع — لا يدخل الجرد الافتتاحي.
                </p>
              )}
              {isOpeningSession && scopeType === "FULL" && previewCount && (previewCount.excludedBundle > 0 || previewCount.excludedConsignment > 0) && (
                <p className="text-xs text-muted-foreground">
                  استُبعد أيضاً: {previewCount.excludedBundle > 0 ? `${nf(previewCount.excludedBundle)} منتجاً بكجاً` : ""}
                  {previewCount.excludedBundle > 0 && previewCount.excludedConsignment > 0 ? " · " : ""}
                  {previewCount.excludedConsignment > 0 ? `${nf(previewCount.excludedConsignment)} منتج أمانة (يُفتتَح بسند إيداع)` : ""}.
                </p>
              )}

              {/* بوّابة جاهزية التغطية (م٢): المسح الإلزامي ينجح بقدر ما تكون البضاعة ملصَّقة. */}
              {coverage && coverage.total > 0 && (
                <div
                  className={`mt-1 rounded-lg border p-3 text-sm ${
                    coverage.missing === 0 ? "badge-status-done" : "badge-status-pending"
                  }`}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="inline-flex items-center gap-1.5 font-bold">
                      <ScanBarcode aria-hidden className="size-4" />
                      تغطية الباركود: {nf(coverage.coveragePct)}٪
                    </span>
                    {coverage.missing === 0 ? (
                      <span className="inline-flex items-center gap-1 text-xs font-semibold">
                        <CheckCircle2 aria-hidden className="size-3.5" /> كل الأصناف قابلة للمسح
                      </span>
                    ) : (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className="h-8 gap-1.5 text-xs"
                        onClick={() => {
                          if (!coverage.missingUnitIds.length) return;
                          try {
                            // مراجعة Codex #3: نحمل فرعَ الجرد مع التسليم كي تطبع شاشةُ الملصقات
                            // أسعار/عروض هذا الفرع لا فرعها الحاليّ. و#8: كلّ المعرّفات بلا اقتطاع.
                            sessionStorage.setItem(
                              "barcodeLabelsPrefill",
                              JSON.stringify({
                                branchId: effectiveBranchId,
                                unitIds: coverage.missingUnitIds,
                              }),
                            );
                          } catch {
                            /* وضع خاص/امتلاء — نتابع للتنقّل على أي حال */
                          }
                          navigate("/inventory?tab=barcodes");
                        }}
                      >
                        <Printer aria-hidden className="size-3.5" /> اطبع ملصقات الناقص ({nf(coverage.missing)})
                      </Button>
                    )}
                  </div>
                  {coverage.missing > 0 && (
                    <p className="mt-1.5 text-xs">
                      {nf(coverage.missing)} صنفاً بلا باركود قابل للمسح. في جلسة المسح الإلزامي لن
                      يُفتح عدّها إلا بمسح — اطبع ملصقاتها الآن أو استعمل «إدخال يدويّ بإذن» ميدانياً.
                      {coverage.missingSample.length > 0 && (
                        <> مثال: {coverage.missingSample.slice(0, 3).map((m) => m.productName).join("، ")}
                        {coverage.missing > 3 ? "…" : ""}</>
                      )}
                    </p>
                  )}
                </div>
              )}
            </div>
          </CardContent>
        </Card>
      )}

      {/* ───── الخطوة ٢: العمّال والمناطق ───── */}
      {step === 1 && (
        <Card>
          <CardContent className="space-y-3 p-3.5">
            <p className="text-sm text-muted-foreground">
              لا تُقسَّم المنتجات على العاملين: كل عامل يرى النطاق نفسه، وتستخدم المنطقة لتوجيهه ميدانياً.
              عامل «الرابط الخارجي» يدخل برمز PIN دون حساب — مناسب للعمّال الموسميين.
            </p>
            {workers.map((w, idx) => {
              return (
                <div key={w.key} className="space-y-3 rounded-lg border p-4">
                  <div className="flex flex-wrap items-end gap-3">
                    <div className="space-y-1.5">
                      <Label htmlFor={`stocktake-worker-name-${w.key}`}>العامل {nf(idx + 1)}</Label>
                      <Input
                        id={`stocktake-worker-name-${w.key}`}
                        value={w.name}
                        placeholder="اسم عامل الجرد"
                        className="w-56"
                        onChange={(e) =>
                          setWorkers(workers.map((x) => (x.key === w.key ? { ...x, name: e.target.value } : x)))
                        }
                      />
                    </div>
                    <div className="space-y-1.5">
                      <Label htmlFor={`stocktake-worker-method-${w.key}`}>طريقة الدخول</Label>
                      <AppSelect
                        id={`stocktake-worker-method-${w.key}`}
                        className="w-64"
                        value={w.method}
                        onValueChange={(v) =>
                          setWorkers(
                            workers.map((x) =>
                              x.key === w.key ? { ...x, method: v as Method, userId: "" } : x
                            )
                          )
                        }
                      >
                        <option value="PIN">رابط خارجي + رمز PIN (بلا حساب)</option>
                        <option value="USER">حساب مستخدم داخل النظام</option>
                      </AppSelect>
                    </div>
                    <div className="space-y-1.5">
                      <Label htmlFor={`stocktake-worker-zone-${w.key}`}>المنطقة (وصف مكاني)</Label>
                      <Input
                        id={`stocktake-worker-zone-${w.key}`}
                        value={w.zone}
                        placeholder="مثال: الرفوف الأمامية"
                        className="w-48"
                        onChange={(e) =>
                          setWorkers(workers.map((x) => (x.key === w.key ? { ...x, zone: e.target.value } : x)))
                        }
                      />
                    </div>
                    <div className="mr-auto flex items-center gap-2 pb-1">
                      <span className="inline-block rounded-full px-2.5 py-0.5 text-xs font-semibold badge-status-pending">
                        {w.name.trim() === ""
                          ? "—"
                          : "يرى جميع المنتجات المشتركة"}
                      </span>
                      {workers.length > 1 && (
                        <Button
                          size="sm"
                          variant="ghost"
                          onClick={() => setWorkers(workers.filter((x) => x.key !== w.key))}
                        >
                          حذف
                        </Button>
                      )}
                    </div>
                  </div>

                  {w.method === "USER" && (
                    <div className="space-y-1.5">
                      <Label htmlFor={`stocktake-worker-user-${w.key}`}>حساب المستخدم</Label>
                      <AppSelect
                        id={`stocktake-worker-user-${w.key}`}
                        aria-label="حساب المستخدم"
                        className="max-w-sm"
                        value={w.userId}
                        onValueChange={(v) =>
                          setWorkers(
                            workers.map((x) => {
                              if (x.key !== w.key) return x;
                              // يكفي اختيار الحساب في التكليف الداخلي؛ ننسخ اسمه
                              // تلقائياً ما لم يكتب المسؤول اسماً مخصصاً للعرض.
                              const selectedUser = userOptions.find((u) => String(u.id) === v);
                              return { ...x, userId: v, name: x.name.trim() || selectedUser?.name || "" };
                            }),
                          )
                        }
                      >
                        <option value="">— اختر حساباً —</option>
                        {userOptions.map((u) => (
                          <option key={u.id} value={u.id}>
                            {u.name} ({USER_ROLE_LABEL[u.role] ?? u.role})
                          </option>
                        ))}
                      </AppSelect>
                      {usersQ.isLoading ? (
                        <p className="text-2xs text-muted-foreground">جارٍ تحميل الحسابات…</p>
                      ) : usersQ.isError ? (
                        <p className="text-2xs text-[var(--stock-low)]">
                          تعذّر تحميل قائمة الحسابات — أعد المحاولة، أو استعمل رابط PIN الخارجي بدل الحساب.
                        </p>
                      ) : null}
                    </div>
                  )}
                </div>
              );
            })}
            <Button
              variant="outline"
              size="sm"
              onClick={() =>
                setWorkers([
                  ...workers,
                  { key: `w${workers.length + 1}-${Date.now()}`, name: "", method: "USER", userId: "", zone: "" },
                ])
              }
            >
              + إضافة عامل
            </Button>
            {scopeType !== "MANUAL" && validWorkers.length > 1 && (
              <p className="rounded-md px-3 py-2 text-xs badge-status-pending">
                نطاق «{SCOPE_TYPE_LABEL[scopeType]}» يحلّه الخادم لحظة الإنشاء ويوزّعه كتلاً متساوية على كل
                العمّال تلقائياً.
              </p>
            )}
          </CardContent>
        </Card>
      )}

      {/* ───── الخطوة ٣: الإعدادات والتأكيد ───── */}
      {step === 2 && (
        <div className="space-y-2.5">
          <Card>
            <CardContent className="space-y-3.5 p-3.5">
              <div className="grid gap-4 lg:grid-cols-3 items-start">
                {/* جرد أعمى — مُثبَّت دائماً (قرار معتمد) */}
                <div className="flex items-start justify-between gap-4 rounded-lg border p-3">
                  <div>
                    <p className="text-sm font-bold">
                      جرد أعمى (موصى به){" "}
                      <span className="mr-1 inline-block rounded-full border bg-muted px-2 py-0.5 text-2xs font-semibold text-muted-foreground">
                        مُثبَّت دائماً
                      </span>
                    </p>
                    <p className="mt-0.5 text-xs text-muted-foreground">
                      يُخفي الرصيد الدفتري عن عامل الجرد — يكشف الفروقات الحقيقية ويمنع نسخ الرقم الدفتري.
                    </p>
                  </div>
                  <Switch checked disabled aria-label="جرد أعمى" />
                </div>

                {/* المسح الإلزامي — لا يُفتح العدّ إلا بمسح باركود الصنف (قرار المالك ٢٢/٨).
                    «الحر» استثناءٌ محصورٌ بمدير فأعلى، ويفرض الخادم القيد بأي حال. */}
                {isManagerPlus && (
                  <div className="flex flex-col gap-2 rounded-lg border p-3">
                    <div className="flex items-start justify-between gap-4">
                      <div>
                        <p className="text-sm font-bold">المسح الإلزامي (اختياريّ)</p>
                        <p className="mt-0.5 text-xs text-muted-foreground">
                          لا تُفتح بطاقة العدّ إلا بمسح باركود الصنف (قارئ أو كاميرا) — يمنع اختيار
                          أي منتج وكتابة رقم اعتباطي. الإدخال اليدويّ يبقى استثناءً بإذن مسؤول.
                        </p>
                      </div>
                      <Switch
                        checked={scanRequired}
                        onCheckedChange={setScanRequired}
                        aria-label="المسح الإلزامي"
                      />
                    </div>
                    {scanRequired && (
                      <p className="inline-flex items-start gap-1.5 rounded-md badge-status-pending px-2.5 py-1.5 text-2xs font-semibold leading-relaxed">
                        <AlertTriangle aria-hidden className="mt-0.5 size-3.5 shrink-0" />
                        عمّال تطبيق أندرويد لا يستطيعون عدّ جلسة المسح الإلزامي حتى تحديث التطبيق —
                        استعمل بوابة العدّ (الويب) لهذه الجلسة، أو أبقِها عدّاً حرّاً.
                      </p>
                    )}
                  </div>
                )}

                <div className="flex items-start justify-between gap-4 rounded-lg border p-3">
                  <div>
                    <p className="text-sm font-bold">تسوية مباشرة للفروقات ضمن الحدّ</p>
                    <p className="mt-0.5 text-xs text-muted-foreground">
                      الفروقات الصغيرة تُعلَّم للاعتماد تلقائياً، وما يتجاوز الحدّ يستوجب قرار مشرف صراحةً.
                    </p>
                  </div>
                  <Switch
                    aria-label="تسوية مباشرة للفروقات ضمن الحدّ"
                    checked={directUnderThreshold}
                    onCheckedChange={setDirectUnderThreshold}
                  />
                </div>

                {isManagerPlus && (
                  <div className="flex items-start justify-between gap-4 rounded-lg border p-3">
                    <div>
                      <p className="text-sm font-bold">إلزام إعادة العدّ فوق الحدّ (اختياريّ)</p>
                      <p className="mt-0.5 text-xs text-muted-foreground">
                        أيّ صنفٍ يتجاوز حدّ الفرق لا تُعتمد الجلسة حتى يُعاد عدّه فعلياً — قرار المشرف
                        وحده لا يكفي فوق الحدّ. يقطع «التمرير الأعمى» لفروقاتٍ كبيرة بلا تحقّق ميدانيّ.
                      </p>
                    </div>
                    <Switch
                      checked={requireRecountOverThreshold}
                      onCheckedChange={setRequireRecountOverThreshold}
                      aria-label="إلزام إعادة العدّ فوق الحدّ"
                    />
                  </div>
                )}

                <div className="flex items-start justify-between gap-4 rounded-lg border p-3">
                  <div>
                    <p className="text-sm font-bold">إشعارات واتساب</p>
                    <p className="mt-0.5 text-xs text-muted-foreground">
                      للمسؤول عند تسليم العدّ واكتمال الجلسة، وللعامل عند طلب إعادة العدّ — عبر أزرار wa.me.
                    </p>
                  </div>
                  <Switch
                    aria-label="إشعارات واتساب"
                    checked={waNotify}
                    onCheckedChange={setWaNotify}
                  />
                </div>
              </div>

              {/* الحدود الثلاثة — تظهر وتُعدَّل للمدير+ فقط */}
              {isManagerPlus ? (
                <div className={`grid gap-4 sm:grid-cols-2 lg:grid-cols-3 ${!directUnderThreshold ? "pointer-events-none opacity-40" : ""}`}>
                  <div className="space-y-1.5">
                    <Label htmlFor="stocktake-threshold-pct">حدّ النسبة</Label>
                    <div className="flex items-center gap-2">
                      <Input
                        id="stocktake-threshold-pct"
                        value={thresholdPct}
                        onChange={(e) => setThresholdPct(e.target.value)}
                        className="w-24 text-center"
                        dir="ltr"
                        inputMode="decimal"
                      />
                      <span className="text-sm text-muted-foreground">٪</span>
                    </div>
                    <p className="text-2xs text-muted-foreground">
                      فرق أعلى من هذه النسبة من الرصيد الدفتري = يتجاوز الحدّ
                    </p>
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="stocktake-threshold-val">حدّ القيمة</Label>
                    <div className="flex items-center gap-2">
                      <Input
                        id="stocktake-threshold-val"
                        value={thresholdValue}
                        onChange={(e) => setThresholdValue(e.target.value)}
                        className="w-32 text-center"
                        dir="ltr"
                        inputMode="decimal"
                      />
                      <span className="text-sm text-muted-foreground">د.ع</span>
                    </div>
                    <p className="text-2xs text-muted-foreground">
                      فرق قيمته بالتكلفة أعلى من هذا المبلغ = يتجاوز الحدّ
                    </p>
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="stocktake-dual-threshold">حدّ الاعتماد المزدوج (توقيعان)</Label>
                    <div className="flex items-center gap-2">
                      <Input
                        id="stocktake-dual-threshold"
                        value={dualThreshold}
                        onChange={(e) => setDualThreshold(e.target.value)}
                        className="w-36 text-center"
                        dir="ltr"
                        inputMode="decimal"
                      />
                      <span className="text-sm text-muted-foreground">د.ع</span>
                    </div>
                    <p className="text-2xs text-muted-foreground">
                      فرق تتجاوز قيمته هذا المبلغ يستوجب توقيع مسؤولَين مختلفَين قبل التنفيذ — حماية للجميع
                    </p>
                  </div>
                </div>
              ) : (
                <p className="rounded-md px-3 py-2 text-xs badge-stock-low">
                  تعديل الحدود صلاحية مشرف فأعلى — تُطبَّق القيم الافتراضية المعتمدة (5٪ أو 25,000 د.ع للتسوية
                  المباشرة، و150,000 د.ع للتوقيعين).
                </p>
              )}

              {/* سياسة العدّ المكرر */}
              <div className="space-y-1.5">
                <span id="stocktake-dup-policy-group" className="block text-sm font-medium leading-none">العدّ المكرر — منتج عدّه زميل سابقاً</span>
                <p className="text-xs text-muted-foreground">
                  العدّ التحقّقي لا يستبدل عدّ الزميل: إن تطابقا زادت الموثوقية، وإن اختلفا يُرفع تعارض يفصل فيه
                  المسؤول
                </p>
                <div role="radiogroup" aria-labelledby="stocktake-dup-policy-group" className="grid gap-2 sm:grid-cols-2">
                  {(
                    [
                      [
                        "VERIFY",
                        "سماح كعدّ تحقّقي (موصى به)",
                        "يُسجّل عدّاً ثانياً مستقلاً ويُقارن آلياً — التعارض يُرفع للمراجعة",
                      ],
                      ["BLOCK", "منع تام", "المنتج المعدود يُقفل على بقية العمّال نهائياً"],
                    ] as Array<[DupPolicy, string, string]>
                  ).map(([key, label, desc]) => (
                    <button
                      key={key}
                      type="button"
                      role="radio"
                      aria-checked={dupPolicy === key}
                      onClick={() => setDupPolicy(key)}
                      className={`rounded-lg border p-3 text-right transition-colors ${
                        dupPolicy === key
                          ? "border-primary bg-primary/5 ring-1 ring-primary/30"
                          : "border-border hover:bg-muted/50"
                      }`}
                    >
                      <p className="text-sm font-bold">{label}</p>
                      <p className="mt-0.5 text-xs text-muted-foreground">{desc}</p>
                    </button>
                  ))}
                </div>
              </div>

              <div className="space-y-1.5">
                <Label htmlFor="stocktake-session-notes">ملاحظات (اختياري)</Label>
                <Input id="stocktake-session-notes" value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="ملاحظة تُحفظ مع الجلسة" />
              </div>

              <div className="rounded-lg border bg-muted/40 p-3.5 text-sm">
                <p className="font-bold">الحركة أثناء الجرد: البيع مستمر، بلا إيقاف.</p>
                <p className="mt-0.5 text-xs text-muted-foreground">
                  أيّ بيع/شراء يقع بعد عدّ المنتج يُرصَد ويُصحَّح آلياً في شاشة المراجعة مع تنبيه واضح — لا توقف
                  للعمل ولا فروقات زائفة.
                </p>
              </div>
            </CardContent>
          </Card>

          {/* ملخّص قبل الإنشاء */}
          <Card>
            <CardHeader>
              <p className="text-sm font-bold">ملخّص الجلسة قبل الإنشاء</p>
            </CardHeader>
            <CardContent className="pt-0">
              <dl className="grid gap-x-6 gap-y-2 text-sm sm:grid-cols-2">
                <SummaryRow k="الفرع" v={branchName} />
                <SummaryRow
                  k="النطاق"
                  v={
                    scopeType === "MOVING"
                      ? `${SCOPE_TYPE_LABEL.MOVING} — آخر ${nf(Number(movingDays))} يوماً${
                          scopeCount != null ? ` (${nf(scopeCount)} منتجاً)` : ""
                        }`
                      : scopeCount == null
                        ? SCOPE_TYPE_LABEL[scopeType]
                        : `${SCOPE_TYPE_LABEL[scopeType]} — ${nf(scopeCount)} منتجاً`
                  }
                />
                <SummaryRow k="عمّال الجرد" v={validWorkers.map((w) => w.name.trim()).join("، ") || "—"} />
                <SummaryRow k="الجرد الأعمى" v="مُفعَّل (مُثبَّت)" />
                <SummaryRow
                  k="أسلوب العدّ"
                  v={isManagerPlus && scanRequired ? "مسح إلزامي" : "عدّ حر (بالنقر)"}
                />
                <SummaryRow
                  k="الاعتماد المباشر"
                  v={
                    directUnderThreshold
                      ? isManagerPlus
                        ? `ضمن ${nf(Number(thresholdPct))}٪ أو ${fmtMoneyLabel(thresholdValue)}`
                        : "ضمن الحدود الافتراضية"
                      : "مراجعة إلزامية للكل"
                  }
                />
                <SummaryRow k="توقيعان فوق" v={isManagerPlus ? fmtMoneyLabel(dualThreshold) : "الحدّ الافتراضي (150,000 د.ع)"} />
                {isManagerPlus && requireRecountOverThreshold && (
                  <SummaryRow k="فوق الحدّ" v="إعادة عدّ إلزامية" />
                )}
                <SummaryRow k="العدّ المكرر" v={dupPolicy === "VERIFY" ? "عدّ تحقّقي" : "منع تام"} />
                <SummaryRow k="إشعارات واتساب" v={waNotify ? "مُفعَّلة" : "متوقفة"} />
              </dl>
            </CardContent>
          </Card>
        </div>
      )}

      {/* أزرار التنقّل */}
      <div className="flex items-center justify-between">
        <Button variant="ghost" onClick={() => (step === 0 ? navigate("/stocktakes") : setStep(step - 1))}>
          {step === 0 ? "إلغاء" : "→ السابق"}
        </Button>
        {step < 2 ? (
          <Button
            disabled={!canNext}
            title={stepError() ?? ""}
            onClick={() => {
              const err = stepError();
              if (err) {
                notify.warn(err);
                return;
              }
              setStep(step + 1);
            }}
          >
            التالي ←
          </Button>
        ) : (
          <Button size="lg" disabled={!canOperation("stocktakes.create") || (!canNext || createMut.isPending)} onClick={handleCreate}>
            {createMut.isPending ? "جارٍ الإنشاء…" : "إنشاء الجلسة وبدء العدّ"}
          </Button>
        )}
      </div>
    </div>
  );
}

/* ───────────── شاشة النجاح: الروابط ورموز الدخول ───────────── */

function CreatedLinksScreen({ created, sessionName, waNotify }: { created: CreateResult; sessionName: string; waNotify: boolean }) {
  const countLink = internalUrl(`/count/${created.code}`); // بوّابة عدّ داخلية ⇒ دومين الشركة حتماً

  async function copyText(text: string, okMsg: string) {
    try {
      await navigator.clipboard.writeText(text);
      notify.ok(okMsg);
    } catch {
      notify.warn("تعذّر النسخ التلقائي — انسخ النص يدوياً.");
    }
  }

  function waMessage(a: CreateResult["assignments"][number]): string {
    const lines = [
      `*جلسة جرد — ${sessionName}*`,
      `العامل: ${a.name}`,
      `المنطقة: ${a.zone || "كامل النطاق"} · ${nf(a.itemCount)} منتجاً`,
      "",
      "رابط العدّ:",
      countLink,
      a.pin ? `رمز الدخول PIN: ${a.pin}` : "ادخل بحسابك في النظام — ستظهر لك مهمة العدّ.",
      "",
      "يُدخَل العدد الفعلي المعدود فقط — دون النظر لأي رقم دفتري.",
    ];
    return lines.join("\n");
  }

  return (
    <div className="mx-auto max-w-4xl space-y-4">
      <Card>
        <CardContent className="p-8 text-center">
          <div className="mx-auto grid size-14 place-items-center rounded-full badge-status-active">
            <Check aria-hidden className="size-7" />
          </div>
          <h1 className="mt-3 text-xl font-bold">
            أُنشئت الجلسة <span className="font-mono" dir="ltr">{created.code}</span>
          </h1>
          <p className="mt-1 text-sm text-muted-foreground">
            شارك روابط العدّ مع العمّال — كلٌّ يرى منتجات منطقته فقط، دون الرصيد الدفتري.
            النطاق: {nf(created.itemCount)} منتجاً.
          </p>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <p className="text-base font-semibold">روابط العدّ ورموز الدخول</p>
          <p className="inline-flex items-start gap-1 text-xs text-[var(--stock-low)]">
            <AlertTriangle aria-hidden className="mt-0.5 size-3.5 shrink-0" />
            <span>رموز PIN تظهر هنا مرة واحدة فقط — انسخها الآن. يمكن إعادة توليد رمز عامل من شاشة المتابعة.</span>
          </p>
        </CardHeader>
        <CardContent className="p-0">
          <div className="divide-y">
            {created.assignments.map((a) => (
              <div key={a.assignmentId} className="flex flex-wrap items-center justify-between gap-3 p-4">
                <div>
                  <p className="font-bold">{a.name}</p>
                  <p className="text-xs text-muted-foreground">
                    {a.zone || "كامل النطاق"} · {nf(a.itemCount)} منتجاً
                  </p>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <span
                    className="max-w-[260px] truncate rounded-md border border-dashed bg-muted px-2.5 py-1.5 font-mono text-xs"
                    dir="ltr"
                    title={countLink}
                  >
                    {countLink}
                  </span>
                  {a.method === "PIN" && a.pin ? (
                    <span className="rounded-md bg-primary/10 px-2.5 py-1.5 font-mono text-sm font-bold text-primary" dir="ltr">
                      PIN {a.pin}
                    </span>
                  ) : (
                    <span className="inline-block rounded-full border bg-muted px-2.5 py-0.5 text-xs font-semibold text-muted-foreground">
                      يدخل بحسابه — تظهر له مهمة العدّ
                    </span>
                  )}
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() =>
                      copyText(
                        a.pin ? `${countLink}\nرمز الدخول PIN: ${a.pin}` : countLink,
                        `نُسخ رابط العدّ${a.pin ? " ورمز PIN" : ""} للعامل ${a.name}`
                      )
                    }
                  >
                    نسخ
                  </Button>
                  {waNotify && (
                    <Button size="sm" variant="outline" className="text-[var(--sem-pos)]" onClick={() => openWhatsApp(null, waMessage(a))}>
                      واتساب
                    </Button>
                  )}
                </div>
              </div>
            ))}
          </div>
        </CardContent>
      </Card>

      <div className="flex flex-wrap justify-center gap-2">
        <Button asChild variant="outline">
          <Link href="/stocktakes">العودة للقائمة</Link>
        </Button>
        <Button asChild variant="outline">
          <Link href={`/stocktakes/${created.sessionId}/sheets`}>
            <Printer aria-hidden className="size-4" /> قوائم عدّ ورقية
          </Link>
        </Button>
        <Button asChild>
          <Link href={`/stocktakes/${created.sessionId}`}>متابعة العدّ الحيّ</Link>
        </Button>
      </div>
    </div>
  );
}

function SummaryRow({ k, v }: { k: string; v: string }) {
  return (
    <div className="flex items-baseline justify-between gap-3 border-b border-dashed pb-1.5">
      <dt className="text-muted-foreground">{k}</dt>
      <dd className="font-semibold">{v}</dd>
    </div>
  );
}
