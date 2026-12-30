import { CopyInline } from "@/components/CopyButton";
import { AppSelect } from "@/components/ui/AppSelect";
import { FilterField } from "@/components/list";
import { PageHeader } from "@/components/PageHeader";
import { TodayPriceChangedLabelsButton } from "@/components/product/TodayPriceChangedLabelsButton";
import { TableEmptyRow } from "@/components/PageState";
import { ScrollTableShell } from "@/components/table/ScrollTableShell";
import { confirm } from "@/lib/confirm";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { D, fmtAr as money } from "@/lib/money";
import { internalBarcode, productBarcodeSvg } from "@/lib/printing/barcode";
import {
  printLabel, isPaired, isWebUsbSupported, pairPrinter, tryReconnectPrinter,
  getLabelSize, setLabelSize, LABEL_PRESETS, presetIdFor,
  type LabelSize, type LabelRenderItem,
} from "@/lib/printing/print";
import { labelDocHtml } from "@/lib/printing/labelDesign";
import { labelName, toLabelItem, TIER_NAME, type LabelTier } from "@/lib/printing/labelItem";
import { labelContentOf, solveLabelLayout, PART_LABEL_AR } from "@/lib/printing/labelLayout";
import { takeLabelQueueSeed } from "@/lib/labelQueueSeed";
import { trpc, type RouterOutputs } from "@/lib/trpc";
import { useDebouncedValue } from "@/hooks/useDebouncedValue";
import { useBarcodeScanner } from "@/hooks/useBarcodeScanner";
import { UnifiedSearchInput } from "@/components/search/UnifiedSearchInput";
import { cn } from "@/lib/utils";
import { useUnsavedGuard } from "@/hooks/useUnsavedGuard";
import { keepPreviousData } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { Check, Info, Layers, Tag, TriangleAlert, X } from "lucide-react";
import { Link, useSearch } from "wouter";
import { canonicalizeBarcodeInput } from "@shared/barcodeNormalize";
import { variantDisplayName, variantDescriptor } from "@shared/variantDisplay";
import { useCatalogPeopleOperationAccess } from "@/lib/catalogPeopleOperationAccess";
import { BarcodePdfButton } from "@/components/product/BarcodePdfButton";
import { PreviewBarcodePdfButton } from "@/components/printing/PreviewBarcodePdfButton";
import { BatchBarcodePdfButton } from "@/components/printing/BatchBarcodePdfButton";

const PX_PER_MM = 96 / 25.4; // ≈3.78 بكسل/مم @96dpi
const PREVIEW_ZOOM = 2.4; // تكبير المعاينة بصرياً للوضوح (المقاس الفعليّ صغير)

type PosRow = RouterOutputs["catalog"]["posList"][number];
type QueueItem = {
  key: number;
  productId: number;
  productUnitId: number;
  productName: string;
  variantName?: string | null;
  variantKind?: string | null;
  // اللون/القياس: كانا مُهمَلين فتخرج ملصقات ألوان المنتج الواحد **متطابقةً نصّياً**
  // (أزرق وأحمر بنفس السطر تماماً). يُدمجان في اسم الملصق عبر `labelName`.
  color: string | null;
  // لون بنك الألوان «#RRGGBB» — يُغذّي رمز اللون في التخطيط المنظّم (null ⇒ لا رمز).
  colorHex: string | null;
  size: string | null;
  unitName: string;
  // معامل التحويل للوحدة الأساس — «عدد النسخ = المخزون» يقسم عليه، وإلّا طبعنا ١٢٠ ملصق
  // «درزن» لرصيدٍ = ١٢٠ قطعة (= ١٠ درزن فقط).
  conversionFactor: string;
  sku: string;
  barcode: string; // الباركود المطبوع فعلاً — قد يكون مولّداً داخلياً أو بديلاً اختاره المستخدم
  primaryBarcode: string | null; // الأساسيّ المحفوظ (يبقى خياراً حتى بعد اختيار بديل)
  price: string | null; // سعر الفئة المختارة (الأصليّ، قبل أيّ عرض)
  // الفئة التي حُسِب بها `price`/`promoPrice` فعلاً. تبديل الفئة يجعل هذا ≠ `tier` المختارة ⇒
  // الصفّ «قديم التسعير». نُعيد تسعير القديم فقط، ونمنع الطباعة قبل اكتمال التسعير (لا ملصق يكذب).
  pricedTier: LabelTier;
  // سعر العرض السَّاري لهذه الوحدة إن وُجد. طباعة `price` وحده تجعل الملصق يكذب أثناء العرض.
  promoPrice: string | null;
  promotionName: string | null;
  stockBase: number; // رصيد المتغيّر بالوحدة الأساس — يغذّي «عدد النسخ = المخزون»
  saved: boolean; // هل الباركود محفوظ في القاعدة (⇒ قابل للمسح في الكاشير)؟
  count: number;
};

/** يبني عنصر قائمة الطباعة من صفّ الكتالوج — نقطة واحدة تلتقط كل حقوله ذات الأثر على الملصق.
 *  `rowTier` = الفئة التي جُلب بها هذا الصفّ فعلاً (يُثبَّت في `pricedTier`). */
function queueItemFromRow(row: PosRow, key: number, rowTier: LabelTier, canAutoGenerate = true): QueueItem {
  const primaryBarcode = row.barcode ? canonicalizeBarcodeInput(row.barcode) || null : null;
  return {
    key,
    productId: row.productId,
    productUnitId: row.productUnitId,
    productName: row.productName,
    variantName: row.variantName,
    variantKind: row.variantKind,
    color: row.color,
    colorHex: row.colorHex,
    size: row.size,
    unitName: row.unitName,
    conversionFactor: row.conversionFactor,
    sku: row.sku,
    barcode: primaryBarcode ?? (canAutoGenerate ? internalBarcode(row.productUnitId) : ""),
    primaryBarcode,
    price: row.price,
    pricedTier: rowTier,
    promoPrice: row.promotionEffectivePrice,
    promotionName: row.promotionName,
    stockBase: row.stockBase,
    saved: primaryBarcode != null,
    count: 1,
  };
}

/**
 * عدد ملصقات «كامل المخزون» لهذه الوحدة = الرصيد (بالوحدة الأساس) ÷ معامل التحويل.
 * ليس مبلغاً ⇒ حساب عدديّ عاديّ (قيد decimal في §٥ على الأموال وحدها).
 */
/** أقصى نسخ لصفٍّ واحد — حاجزٌ ضدّ تجميد المتصفّح بمصفوفةٍ عملاقة، لا قيدٌ تشغيليّ فعليّ. */
const MAX_COPIES_PER_ROW = 500;

/** يحصر عدد النسخ في [1, MAX] بعد تقريبه لصحيحٍ موجب. */
function clampCount(n: number): number {
  return Math.min(MAX_COPIES_PER_ROW, Math.max(1, Math.trunc(n) || 1));
}

function stockCopies(q: QueueItem): number {
  const factor = Number(q.conversionFactor) || 1;
  return Math.min(MAX_COPIES_PER_ROW, Math.max(0, Math.floor(q.stockBase / factor)));
}

/** عنصر الملصق المطبوع لصفٍّ من القائمة — مصدر واحد للمعاينة والطباعة معاً. */
function renderItemFor(q: QueueItem, tier: LabelTier): LabelRenderItem {
  return toLabelItem(
    {
      productName: q.productName,
      variantName: q.variantName,
      variantKind: q.variantKind,
      color: q.color,
      colorHex: q.colorHex,
      size: q.size,
      unitName: q.unitName,
      sku: q.sku,
      price: q.price,
      promotionEffectivePrice: q.promoPrice,
    },
    // لا نطبع أرقاماً عربية أو framing إرثياً، مع إبقاء المسافات الداخلية في Code39 حرفياً.
    canonicalizeBarcodeInput(q.barcode),
    tier,
  );
}

/**
 * مسوّدة قائمة الطباعة في localStorage (نمط مسودة POS — `loadPosTabsDraft`/`savePosTabsDraft`):
 * تنقّلٌ عرَضيّ أو تحديث الصفحة كان يُفرغ عملَ تحضير عشرات المنتجات بلا تحذير. القيمة كاملةً
 * (سعر/باركود/عدد) لقطةٌ وقت الإضافة — قد تصبح قديمة إن تغيّر السعر لاحقاً، مقبولٌ لمسوّدة
 * (يُعاد التحقّق الفعليّ عند الطباعة الفعلية من `printLabels`، لا من التخزين المحليّ).
 */
function queueStorageKey(userId?: number | null, branchId?: number | null): string {
  return `barcodeLabels.queue.v2.u${userId ?? "anon"}.b${branchId ?? "none"}`;
}

function loadQueueDraft(storageKey: string): QueueItem[] {
  try {
    const raw = localStorage.getItem(storageKey);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed)
      ? (parsed as QueueItem[]).map((item) => ({
          ...item,
          barcode: canonicalizeBarcodeInput(item.barcode),
          primaryBarcode: item.primaryBarcode ? canonicalizeBarcodeInput(item.primaryBarcode) || null : null,
        }))
      : [];
  } catch {
    return [];
  }
}

function saveQueueDraft(storageKey: string, queue: QueueItem[]): void {
  try {
    if (queue.length === 0) localStorage.removeItem(storageKey);
    else localStorage.setItem(storageKey, JSON.stringify(queue));
  } catch {
    /* تخزين محلي ممتلئ او محجوب */
  }
}

export default function BarcodeLabels() {
  const me = trpc.auth.me.useQuery();
  const { can: canCatalogOp } = useCatalogPeopleOperationAccess();
  const canAssignBarcode = canCatalogOp("catalog.assignBarcode");
  const canPickBranch = me.data?.role === "admin";
  const [pickedBranch, setPickedBranch] = useState<number | "">("");
  const branchesQ = trpc.branches.list.useQuery(undefined, { enabled: canPickBranch });
  const branchId = pickedBranch === "" ? (me.data?.branchId != null ? Number(me.data.branchId) : null) : Number(pickedBranch);
  const scopedQueueKey = queueStorageKey(me.data?.id ?? null, branchId);
  const utils = trpc.useUtils();

  const [search, setSearch] = useState("");
  const searchRef = useRef<HTMLInputElement>(null);
  // التركيز التلقائي ⇒ الماسح يكتب في الحقل مباشرةً بدل تسريب الضربات للوثيقة (وفتح Ctrl+K/`/`).
  useEffect(() => { searchRef.current?.focus(); }, []);
  // بحث ذكي: تأجيل ١٨٠ms لطلب واحد بعد استقرار الكتابة (مطابق POS).
  const debouncedSearch = useDebouncedValue(search, 180);
  const term = debouncedSearch.trim();
  const canSearch = term.length >= 2;
  // تحميل كسول غير محدود: نبدأ بصفحة ونزيدها بالتمرير ⇒ لا قصّ صامت لنتائج البحث.
  const SEARCH_PAGE = 200;
  const [searchLimit, setSearchLimit] = useState(SEARCH_PAGE);
  // مسوّدة محفوظة محلياً (نمط مسودة POS) — تُحمَّل مرّةً عند فتح الشاشة فلا يفقدها تحديثٌ عرَضيّ.
  const [queue, setQueue] = useState<QueueItem[]>(() => loadQueueDraft(scopedQueueKey));
  const hydratedScopeRef = useRef(scopedQueueKey);
  useEffect(() => {
    if (hydratedScopeRef.current === scopedQueueKey) return;
    hydratedScopeRef.current = scopedQueueKey;
    const next = loadQueueDraft(scopedQueueKey);
    setQueue(next);
    seqRef.current = 1 + next.reduce((m, q) => Math.max(m, q.key), 0);
  }, [scopedQueueKey]);
  const queueRef = useRef<QueueItem[]>(queue);
  queueRef.current = queue;
  const seqRef = useRef(1 + queue.reduce((m, q) => Math.max(m, q.key), 0));

  useEffect(() => {
    if (hydratedScopeRef.current === scopedQueueKey) {
      saveQueueDraft(scopedQueueKey, queue);
    }
  }, [scopedQueueKey, queue]);
  useUnsavedGuard(queue.length > 0);
  const [showName, setShowName] = useState(true);
  const [showPrice, setShowPrice] = useState(true);
  // فئة السعر المطبوع. كانت مسمَّرةً على RETAIL ⇒ تعذّرت طباعة ملصق رفٍّ بسعر جملة/حكومي
  // رغم أنّ `productPrices` يحمل سعراً صريحاً لكل (وحدة × فئة) والعقد يقبل الفئة أصلاً.
  const [tier, setTier] = useState<LabelTier>("RETAIL");
  const [error, setError] = useState("");
  const [info, setInfo] = useState("");
  // مسوّدات نصّية لحقول عدد النسخ (تسمح بالإفراغ/التحرير الطبيعي ثم تُحصَر عند الـblur).
  const [countDraft, setCountDraft] = useState<Record<number, string>>({});

  // مقاس الملصق (محفوظ محلياً، مشترك مع باقي شاشات الطباعة).
  const [size, setSize] = useState<LabelSize>(() => getLabelSize());
  const [wStr, setWStr] = useState(() => String(size.widthMm));
  const [hStr, setHStr] = useState(() => String(size.heightMm));
  const activePreset = presetIdFor(size);

  // معاينة حيّة بنفس تصميم الطباعة (نفس labelDocHtml ⇒ ما تراه هو ما يُطبع) — أوّل منتج في القائمة
  // أو عيّنة عند الفراغ، متفاعلةً مع المقاس وخياري الاسم/السعر. تُحسَب مرّةً (useMemo) فلا تُعاد
  // بناؤها مع كل ضغطة بحث؛ تُعرَض في iframe بمقاس مليمتريّ فعليّ ثمّ تُكبَّر بصرياً للوضوح.
  // عنصر المعاينة (أوّل منتج أو عيّنة) — مصدرٌ واحد للمعاينة الحيّة ولتقرير الملاءمة معاً.
  const previewItem = useMemo<LabelRenderItem>(
    () =>
      queue.length
        ? renderItemFor(queue[0], tier)
        : {
            name: "قلم جاف أزرق — درزن",
            sku: "PR-BLU",
            price: "500",
            barcode: "6212442744532",
            // عيّنة بخصائص منظّمة لتُظهر المعاينة التخطيط الاحترافي + رمز اللون على المقاسات الواسعة.
            attrs: { baseName: "قلم جاف", tags: ["أزرق"], colorHex: "#1D4ED8", unitName: "درزن" },
          },
    [queue, tier],
  );
  const previewHtml = useMemo(
    () => labelDocHtml([previewItem], size, { showName, showPrice }, false),
    [previewItem, size, showName, showPrice],
  );
  // تقرير ملاءمة المقاس — **نفس الحلّال الذي يقرّر ما يظهر فعلياً** على الملصق ⇒ نُنذر المستخدم
  // بما سيُخفى (بدل قصٍّ صامت يُفاجئه باختفاء الاسم) ونقترح ارتفاعاً يُظهر الكلّ.
  const previewFit = useMemo(
    () => solveLabelLayout(size, labelContentOf(previewItem), { name: showName, price: showPrice }),
    [previewItem, size, showName, showPrice],
  );
  const pxW = Math.round(size.widthMm * PX_PER_MM);
  const pxH = Math.round(size.heightMm * PX_PER_MM);

  // طابعة الملصقات (WebUSB، دور "label" منفصل عن طابعة الكاشير).
  const usbSupported = isWebUsbSupported();
  const [labelPrinterReady, setLabelPrinterReady] = useState(() => isPaired("label"));

  useEffect(() => {
    const refresh = () => setLabelPrinterReady(isPaired("label"));
    tryReconnectPrinter("label").then((ok) => { if (ok) setLabelPrinterReady(true); }).catch(() => { /* تجاهل */ });
    if (!usbSupported) return;
    const usb = (navigator as { usb?: { addEventListener?: (t: string, h: () => void) => void; removeEventListener?: (t: string, h: () => void) => void } }).usb;
    if (!usb?.addEventListener) return;
    const onConnect = () => { tryReconnectPrinter("label").then(refresh).catch(() => { /* تجاهل */ }); };
    const onDisconnect = () => refresh(); // مستمع thermal يصفّر الدور أولاً ⇒ يعكس isPaired الواقع
    usb.addEventListener("connect", onConnect);
    usb.addEventListener("disconnect", onDisconnect);
    return () => {
      usb.removeEventListener?.("connect", onConnect);
      usb.removeEventListener?.("disconnect", onDisconnect);
    };
  }, [usbSupported]);

  function applySize(next: LabelSize) {
    const saved = setLabelSize(next);
    setSize(saved);
    setWStr(String(saved.widthMm));
    setHStr(String(saved.heightMm));
  }
  function commitCustom() {
    applySize({ widthMm: Number(wStr) || size.widthMm, heightMm: Number(hStr) || size.heightMm });
  }
  async function pairLabelPrinter() {
    setError(""); setInfo("");
    try {
      await pairPrinter("label");
      setLabelPrinterReady(true);
      setInfo("تم ربط طابعة الملصقات");
    } catch (e) {
      setError(e instanceof Error ? e.message : "تعذّر ربط طابعة الملصقات");
    }
  }
  async function testPrint() {
    setError(""); setInfo("");
    const r = await printLabel(
      [{ name: "ملصق تجريبي — الرؤية العربية", sku: "TEST", price: "1000", barcode: "ALR0000001" }],
      { showName, showPrice },
      size,
    );
    if (r.via === "thermal") setInfo("طُبع ملصق تجريبي عبر الطابعة المربوطة");
    else if (r.ok) setInfo("فُتحت نافذة طباعة الملصق التجريبي.");
    else setError("تعذّر فتح نافذة الطباعة — اسمح بالنوافذ المنبثقة لهذا الموقع.");
  }

  const results = trpc.catalog.warehouseList.useQuery(
    { branchId: branchId ?? 0, tier, query: term, limit: searchLimit, includeBundles: true, includeServices: true },
    { enabled: canSearch && branchId != null, placeholderData: keepPreviousData, staleTime: 15_000 }
  );
  const maybeMoreSearch = (results.data?.length ?? 0) >= searchLimit;
  function handleSearchScroll(e: React.UIEvent<HTMLDivElement>) {
    if (results.isFetching || !maybeMoreSearch) return;
    const el = e.currentTarget;
    if (el.scrollTop + el.clientHeight >= el.scrollHeight - 60) {
      setSearchLimit((l) => l + SEARCH_PAGE);
    }
  }

  const assign = trpc.catalog.assignBarcode.useMutation({
    onError: (e) => setError(e.message),
  });

  // تبديل الفئة يُبطل أسعار ما أُضيف سلفاً ⇒ نُعيد تسعير الصفوف «قديمة التسعير» من الخادم على
  // **نفس خطّ الكاشير** (فئة ← تعاقديّ ← بكج ← عروض). بلا هذا تُطبع أسعار الفئة السابقة صامتاً.
  //
  // الأثر يتتبّع `stalePricingKey` (معرّفات الصفوف التي `pricedTier ≠ tier`) لا `queue` كاملةً:
  // تعديلٌ لا يُدخل صفّاً قديم التسعير (تغيير عدد نسخة، اختيار باركود) لا يُعيد تشغيل الجلب ولا يُلغيه
  // (كان الحارس السابق يُلغيه نهائياً فتبقى الأسعار عالقةً صامتاً — أمسكته المراجعة العدائية).
  const staleTargets = queue.filter((q) => q.pricedTier !== tier);
  const stalePricingKey = staleTargets.map((q) => q.productUnitId).join(",");
  const isRepricing = staleTargets.length > 0;
  useEffect(() => {
    if (!stalePricingKey || branchId == null) return;
    const bId = branchId;
    const ids = stalePricingKey.split(",").map(Number);
    let cancelled = false;
    void (async () => {
      try {
        const rows = await utils.catalog.labelsByUnitIds.fetch({ branchId: bId, tier, productUnitIds: ids });
        if (cancelled) return;
        const byUnit = new Map(rows.map((r) => [r.productUnitId, r]));
        let missingCount = 0;
        setQueue((prev) =>
          prev
            .map((q) => {
              if (q.pricedTier === tier) return q;
              const r = byUnit.get(q.productUnitId);
              if (r) {
                return { ...q, price: r.price, promoPrice: r.promotionEffectivePrice, promotionName: r.promotionName, pricedTier: tier };
              }
              missingCount += 1;
              return null;
            })
            .filter((q): q is QueueItem => q !== null)
        );
        if (missingCount > 0) {
          setError(`تم استبعاد ${missingCount} صنف معطّل أو محذوف من قائمة الطباعة المحفوظة.`);
        }
      } catch {
        if (!cancelled) setError("تعذّر إعادة تسعير بعض المنتجات لهذه الفئة — بدّل الفئة ثانيةً لإعادة المحاولة.");
      }
    })();
    return () => { cancelled = true; };
  }, [stalePricingKey, tier, branchId, utils]);

  /**
   * يُدرج صفوفاً في القائمة متخطّياً المكرّر، ويعيد عدد المُضاف **فعلاً**.
   *
   * العدّ يُحسَب من `queueRef` تزامنياً لا من داخل مُحدِّث `setQueue`: المُحدِّث يُنفَّذ لاحقاً
   * (بعد رجوع الدالّة) ⇒ كان العدّاد يعود صفراً دائماً فتقول رسالةُ «كل الألوان» «مضافة أصلاً»
   * بينما أضافت أربعة صفوف — كذبةٌ أمسكتها الجولة الحيّة.
   */
  function addRows(
    rows: PosRow[],
    rowTier: LabelTier,
    countsByUnitId?: Record<number, number>,
  ): number {
    const seen = new Set(queueRef.current.map((q) => q.productUnitId));
    const fresh: QueueItem[] = [];
    for (const row of rows) {
      if (seen.has(row.productUnitId)) continue;
      seen.add(row.productUnitId);
      const item = queueItemFromRow(row, seqRef.current++, rowTier, canAssignBarcode);
      const seededCount = countsByUnitId?.[row.productUnitId];
      if (seededCount != null && seededCount > 0) {
        item.count = clampCount(seededCount);
      }
      fresh.push(item);
    }
    if (!fresh.length) return 0;
    // نُقدّم المرآة تزامنياً كي يدَعمَ نداءان متتاليان في نفس اللحظة إزالةَ التكرار بينهما.
    queueRef.current = [...queueRef.current, ...fresh];
    setQueue(queueRef.current);
    return fresh.length;
  }

  // تسليم «اطبع ملصقات الناقص» من معالج الجرد (م٢): يقرأ وحدات الأصناف بلا باركود من
  // sessionStorage مرّةً، يجلبها عبر byUnitIds ويضيفها للقائمة كي تُحفَظ باركوداتها وتُطبَع.
  const prefillDone = useRef(false);
  useEffect(() => {
    if (prefillDone.current || branchId == null) return;
    let raw: string | null = null;
    try {
      raw = sessionStorage.getItem("barcodeLabelsPrefill");
    } catch {
      /* وضع خاص — نتجاوز */
    }
    if (!raw) return; // لا تسليم — لا تُقفل المحاولة (قد يصل branchId لاحقاً)
    prefillDone.current = true;
    try {
      sessionStorage.removeItem("barcodeLabelsPrefill");
    } catch {
      /* تجاهل */
    }
    let ids: number[] = [];
    let srcBranch: number | null = null;
    try {
      const parsed: unknown = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && Array.isArray((parsed as { unitIds?: unknown }).unitIds)) {
        const p = parsed as { unitIds: unknown[]; branchId?: unknown };
        // مراجعة Codex #8: كلّ المعرّفات بلا اقتطاع صامت.
        ids = p.unitIds.map(Number).filter((n) => Number.isInteger(n) && n > 0);
        if (Number.isInteger(p.branchId) && Number(p.branchId) > 0) srcBranch = Number(p.branchId);
      }
    } catch {
      /* حمولة غير صالحة */
    }
    if (!ids.length) return;
    if (srcBranch != null && canPickBranch && srcBranch !== branchId) setPickedBranch(srcBranch);
    const bId = srcBranch != null && canPickBranch ? srcBranch : branchId;
    void (async () => {
      try {
        let total = 0;
        for (let i = 0; i < ids.length; i += 200) {
          const part = ids.slice(i, i + 200);
          const rows = await utils.catalog.labelsByUnitIds.fetch({ branchId: bId, tier, productUnitIds: part });
          total += addRows(rows, tier);
        }
        setInfo(
          total > 0
            ? `أُضيف ${total} صنفاً بلا باركود من جلسة الجرد — احفظ باركوداتها (أو اطبع مباشرةً فيُحفَظ تلقائياً).`
            : "أصناف الجرد الناقصة مضافةٌ سلفاً في القائمة.",
        );
      } catch {
        setError("تعذّر جلب الأصناف الناقصة من جلسة الجرد — ابحث وأضِفها يدوياً.");
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [branchId, tier]);

  /**
   * بذرةٌ واردة من شاشةٍ أخرى (موجات الأسعار): «هذه الأصناف تغيّرت أسعارها ⇒ ملصقات رفّها تكذب الآن».
   * نجلب صفوفها **حيّةً** بمسار التسعير نفسه ثم نمرّرها على `addRows` — لا مسار بناءٍ ثانٍ لعنصر
   * الطابور، ولا سعرٌ منسوخ من الشاشة الباعثة. تُقرَأ مرّةً وتُمحى (لا تتكرّر مع إعادة التحميل).
   */
  const urlSearchStr = useSearch();
  const lastPrefilledPidRef = useRef<number | null>(null);
  useEffect(() => {
    if (branchId == null) return;
    if (typeof window === "undefined") return;
    const params = new URLSearchParams(urlSearchStr || window.location.search);
    const rawPid = params.get("productId");
    const pid = rawPid ? Number(rawPid) : 0;
    if (!Number.isInteger(pid) || pid <= 0 || lastPrefilledPidRef.current === pid) return;
    lastPrefilledPidRef.current = pid;
    params.delete("productId");
    const nextSearch = params.toString();
    const cleanUrl = window.location.pathname + (nextSearch ? `?${nextSearch}` : "") + window.location.hash;
    window.history.replaceState(window.history.state, "", cleanUrl);
    const bId = branchId;
    const fetchTier = tier;
    void (async () => {
      try {
        const rows = await utils.catalog.labelsByProductIds.fetch({
          branchId: bId,
          tier: fetchTier,
          productIds: [pid],
        });
        const added = addRows(rows, fetchTier);
        if (added > 0) {
          setInfo(`اضيف ${added} صفا من الصنف المحفوظ الى طابور الطباعة.`);
        }
      } catch {
        setError("تعذر جلب وحدات الصنف لطباعة الملصق — ابحث عنه واضفه يدويا.");
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [branchId, urlSearchStr]);

  const seedConsumedRef = useRef(false);
  useEffect(() => {
    if (seedConsumedRef.current || branchId == null) return;
    const seed = takeLabelQueueSeed();
    if (!seed) { seedConsumedRef.current = true; return; }
    seedConsumedRef.current = true;
    const bId = branchId;
    const fetchTier = tier;
    // الفئة تأتي من الباعث: موجةٌ على «الجملة» تُطبَع بأسعار الجملة، وإلّا طبعنا «المفرد»
    // (الفئة الافتراضية) فخرجت ملصقاتٌ لا علاقة لها بالسعر الذي تغيّر أصلاً.
    if (seed.tier && seed.tier !== fetchTier) setTier(seed.tier);
    void (async () => {
      try {
        const unitRows = seed.productUnitIds.length
          ? await utils.catalog.labelsByUnitIds.fetch(
              { branchId: bId, tier: fetchTier, productUnitIds: seed.productUnitIds },
              { staleTime: 0 },
            )
          : [];
        const fallbackRows = seed.productIds?.length
          ? await utils.catalog.labelsByProductIds.fetch(
              { branchId: bId, tier: fetchTier, productIds: seed.productIds },
              { staleTime: 0 },
            )
          : [];
        const added = addRows([...unitRows, ...fallbackRows], fetchTier, seed.countsByUnitId);
        const rest = seed.remaining ?? 0;
        setInfo(
          (added
            ? `أُضيف ${added} صنفاً إلى قائمة الطباعة${seed.note ? ` — ${seed.note}` : ""}. راجع الأسعار ثم اطبع.`
            : "أصناف الموجة مضافة أصلاً إلى قائمة الطباعة.") +
            (rest ? ` وبقي ${rest} صنفاً في دفعةٍ تالية — عُد إلى هذا التبويب بعد الطباعة لتحميلها.` : ""),
        );
      } catch {
        setError("تعذّر جلب أصناف الموجة — أضِفها يدوياً بالبحث.");
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [branchId]);

  function addRow(row: PosRow) {
    setError("");
    // `row` جاء من نتائج البحث المجلوبة بالفئة الحاليّة ⇒ نُثبّتها فئةَ تسعيره.
    addRows([row], tier);
    setSearch("");
    setTimeout(() => searchRef.current?.focus(), 0);
  }

  /** «أضِف كلّ الألوان/الوحدات»: كلّ صفوف (متغيّر × وحدة) لهذا المنتج دفعةً واحدة. */
  async function addWholeProduct(row: PosRow) {
    setError(""); setInfo("");
    if (branchId == null) { setError("اختر الفرع أولاً."); return; }
    // نلتقط الفئة وقت الطلب: لو بدّلها المستخدم أثناء الجلب، نُثبّت الصفوف بفئة جلبها الحقيقيّة
    // فيلتقطها أثر إعادة التسعير لاحقاً بدل وسمها بفئةٍ لم تُسعَّر بها.
    const fetchTier = tier;
    try {
      const rows = await utils.catalog.labelsByProductIds.fetch({ branchId, tier: fetchTier, productIds: [row.productId] });
      const added = addRows(rows, fetchTier);
      setInfo(added ? `أُضيف ${added} صفّاً من «${row.productName}» (كلّ الألوان والوحدات).` : "كلّ صفوف هذا المنتج مضافة أصلاً.");
    } catch {
      setError("تعذّر جلب ألوان/وحدات المنتج — تحقّق من الاتصال.");
    }
    setSearch("");
    setTimeout(() => searchRef.current?.focus(), 0);
  }

  // Enter في حقل البحث: نتيجة وحيدة ⇒ تُضاف، وإلا نحاول حلّ الباركود حرفياً.
  async function tryResolveBarcode(code: string) {
    // Enter/المسح فعلٌ صريح؛ لا نحصر هوية المورد في regex أضيق من عقد barcodeString
    // (Code39/128 يسمحان بـ`.` و`$` و`/` و`+` و`%` والمسافة الداخلية).
    const clean = canonicalizeBarcodeInput(code);
    if (!clean || clean.length > 64) return false;
    if (branchId == null) { setError("اختر الفرع أولاً."); return false; }
    try {
      const row = await utils.catalog.warehouseByBarcode.fetch({ barcode: clean, branchId, tier, includeBundles: true, includeServices: true });
      if (row) { addRow(row); return true; }
      setError(`الباركود غير معروف: ${clean}`);
    } catch {
      setError("تعذّر الاتصال بالخادم");
    }
    return false;
  }
  function handleSearchSubmit() {
    const data = results.data;
    // النتائج مطابقة للنص المستقر ⇒ نتيجة وحيدة = إضافة مباشرة بأمان.
    if (term === search.trim() && data && data.length === 1 && !results.isFetching) {
      addRow(data[0]);
      return;
    }
    const code = search.trim();
    if (code) void tryResolveBarcode(code);
  }
  // الماسح يضرب على document حين لا يكون الحقل مركَّزاً ⇒ نمرّر الكود للحقل ثم نحلّه.
  useBarcodeScanner((raw) => {
    setSearch(raw);
    void tryResolveBarcode(raw);
  });

  const patch = (key: number, p: Partial<QueueItem>) =>
    setQueue((prev) => prev.map((q) => (q.key === key ? { ...q, ...p } : q)));

  /** خيارات الباركود المطبوع: الأساسيّ + البدائل + القيمة الحاليّة (الداخليّ المولَّد) إن لم تكن منها. */
  function barcodeOptions(q: QueueItem): Array<{ code: string; label: string }> {
    const alts = aliasMap[q.productUnitId] ?? [];
    const opts: Array<{ code: string; label: string }> = [];
    const primary = canonicalizeBarcodeInput(q.primaryBarcode ?? "");
    if (primary) opts.push({ code: primary, label: "أساسيّ" });
    for (const a of alts) {
      const code = canonicalizeBarcodeInput(a.barcode);
      if (code && !opts.some((option) => option.code === code)) {
        opts.push({ code, label: a.note?.trim() || "بديل" });
      }
    }
    const selected = canonicalizeBarcodeInput(q.barcode);
    if (selected && !opts.some((o) => o.code === selected)) {
      opts.unshift({ code: selected, label: q.saved ? "محفوظ" : "داخليّ غير محفوظ" });
    }
    return opts;
  }

  /** اختيار الباركود المطبوع. `saved` يتبع الواقع: البديل محفوظٌ في القاعدة ⇒ يمسحه الكاشير. */
  function pickBarcode(q: QueueItem, code: string) {
    const alts = aliasMap[q.productUnitId] ?? [];
    const clean = canonicalizeBarcodeInput(code);
    const inDb = clean === canonicalizeBarcodeInput(q.primaryBarcode ?? "")
      || alts.some((a) => canonicalizeBarcodeInput(a.barcode) === clean);
    patch(q.key, { barcode: clean, saved: inDb });
  }
  const remove = (key: number) => setQueue((prev) => prev.filter((q) => q.key !== key));
  function commitCount(key: number) {
    const raw = countDraft[key];
    // سقفٌ لكل صفّ: إدخالٌ يدويّ ضخم (٩٩٩٩٩) كان يبني مصفوفةً عملاقة ويُنقّط كل عنصر ⇒ تجميد
    // المتصفّح. صفّ مطبعةٍ نادراً ما يتجاوز بضع مئات؛ نحصر بحدٍّ آمنٍ عالٍ بلا إعاقة الاستعمال.
    if (raw !== undefined) patch(key, { count: clampCount(Number(raw) || 1) });
    setCountDraft((d) => { const rest = { ...d }; delete rest[key]; return rest; });
  }

  /** «عدد النسخ = المخزون». تُمسَح المسوّدة النصّية أيضاً، وإلّا ظلّ الحقل يعرض القيمة القديمة. */
  function setCountToStock(q: QueueItem) {
    const n = stockCopies(q);
    if (n < 1) return;
    setCountDraft((d) => { const rest = { ...d }; delete rest[q.key]; return rest; });
    patch(q.key, { count: n });
  }

  /** ملء أعداد القائمة كلّها من المخزون — تدفّق «وصلت شحنة ⇒ اطبع ملصقات كل ما فيها». */
  function setAllCountsToStock() {
    setCountDraft({});
    setQueue((prev) => prev.map((q) => { const n = stockCopies(q); return n >= 1 ? { ...q, count: n } : q; }));
  }

  async function saveBarcode(item: QueueItem) {
    setError("");
    if (!(await confirm({
      variant: "warning",
      title: "حفظ الباركود",
      description: `حفظ الباركود «${item.barcode}» للمنتج «${item.productName} — ${item.unitName}» يجعله قابلاً للمسح وقد يستبدل باركوداً قائماً. متابعة؟`,
      confirmText: "حفظ الباركود",
    }))) return;
    try {
      await assign.mutateAsync({ productUnitId: item.productUnitId, barcode: item.barcode });
      // الحفظ يجعله الأساسيّ فعلاً ⇒ نُحدّث الأساسيّ المحلّي وإلّا بقي منتقي الباركود يعرض حالةً قديمة.
      patch(item.key, { saved: true, primaryBarcode: item.barcode });
      await Promise.all([
        utils.catalog.posList.invalidate(),
        utils.catalog.byBarcode.invalidate(),
        utils.catalog.byProductIds.invalidate(),
        utils.catalog.labelsByProductIds.invalidate(),
        utils.catalog.byUnitIds.invalidate(),
        utils.catalog.labelsByUnitIds.invalidate(),
        utils.catalog.warehouseList.invalidate(),
        utils.catalog.warehouseByBarcode.invalidate(),
      ]);
    } catch {
      /* الخطأ يُعرض عبر onError */
    }
  }

  async function ensureBarcodesSaved(targets: QueueItem[]): Promise<boolean> {
    if (targets.some((q) => !q.barcode)) {
      setError("توجد اصناف بلا باركود محفوظ في القائمة وحسابك لا يملك صلاحية اسناد باركود جديد.");
      return false;
    }
    const unsaved = targets.filter((q) => !q.saved && !!q.barcode);
    if (!unsaved.length) return true;
    if (!canAssignBarcode) {
      setError("حفظ الباركود يحتاج صلاحية مدير المنتجات — اطلب من مدير حفظ باركودات هذه الاصناف اولا.");
      return false;
    }
    try {
      for (const u of unsaved) {
        await assign.mutateAsync({ productUnitId: u.productUnitId, barcode: u.barcode });
        patch(u.key, { saved: true, primaryBarcode: u.barcode });
      }
      return true;
    } catch (e) {
      const code = (e as { data?: { code?: string } | null })?.data?.code;
      setError(
        code === "FORBIDDEN" || code === "UNAUTHORIZED"
          ? "حفظ الباركود يحتاج صلاحية مدير المنتجات — اطلب من مدير حفظ باركودات هذه الاصناف ثم اطبع."
          : "تعذر حفظ باركود قبل الطباعة او التصدير — راجع تعارض الباركود ثم اعد المحاولة.",
      );
      return false;
    }
  }

  const stripDuplicateUnit = (name: string | null | undefined, unit: string | null | undefined) => {
    const u = (unit ?? "").trim();
    if (!u) return undefined;
    const n = (name ?? "").trim();
    if (!n) return u;
    const escaped = u.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`(?:^|[\\s·.,،\\-—_/\\\\|()[\\]])${escaped}(?:$|[\\s·.,،\\-—_/\\\\|()[\\]])`).test(n)
      ? undefined
      : u;
  };

  const batchPdfItems = useMemo(
    () =>
      queue
        .filter((q) => Boolean(q.barcode))
        .map((q) => {
          const rendered = renderItemFor(q, tier);
          const productName = rendered.name ?? variantDisplayName(q);
          return {
            barcode: rendered.barcode,
            productName,
            unitName: stripDuplicateUnit(productName, q.unitName) ?? null,
            price: rendered.price != null ? String(rendered.price) : null,
            sku: q.sku,
            count: q.count,
          };
        }),
    [queue, tier],
  );

  async function printLabels() {
    setError(""); setInfo("");
    if (!queue.length) { setError("أضِف منتجاً واحداً على الأقل."); return; }
    // حاجز الصحّة: لا نطبع وبعض الأصناف ما زالت بسعر الفئة السابقة (إعادة تسعيرٍ جارية) —
    // وإلّا خرج ملصقٌ بسعرٍ لا يطابق الكاشير. الأثر أعلاه يُنهي التسعير فيرفع الحظر.
    if (isRepricing) { setError("جارٍ تحديث الأسعار للفئة المختارة — انتظر لحظةً ثم اطبع."); return; }
    // م٢ (فجوة ALR): لا يخرج ملصقٌ بباركودٍ غير محفوظ — فمسحه لاحقاً يفشل. نحفظ كل باركودٍ غير
    // محفوظ (ومنه الداخليّ ALR المولَّد) عبر assignBarcode قبل الطباعة؛ فإن تعذّر الحفظ لا نطبع
    // ملصقاً غير قابل للمسح.
    if (queue.some((q) => !q.barcode)) {
      setError("توجد اصناف بلا باركود محفوظ في القائمة وحسابك لا يملك صلاحية اسناد باركود جديد.");
      return;
    }
    if (!(await ensureBarcodesSaved(queue))) return;
    const expanded = queue.flatMap((item) => {
      const rendered = renderItemFor(item, tier);
      return Array.from({ length: item.count }, () => rendered);
    });
    // نفس تقنية الكاشير: WebUSB(label) إن رُبطت الطابعة، وإلا نافذة المتصفّح بمقاس الملصق.
    const r = await printLabel(expanded, { showName, showPrice }, size);
    if (r.via === "thermal") setInfo(`تم إرسال ${expanded.length} ملصق للطابعة المربوطة`);
    else if (r.ok) setInfo(`فُتحت نافذة الطباعة (${expanded.length} ملصق).`);
    else setError("تعذّر فتح نافذة الطباعة — اسمح بالنوافذ المنبثقة لهذا الموقع، أو اربط طابعة الملصقات.");
  }

  const totalLabels = queue.reduce((s, q) => s + q.count, 0);

  // بدائل الباركود لكلّ وحدات القائمة في **استعلامٍ واحد**: الوحدة قد تحمل عدّة باركودات لنفس
  // السلعة (مصنّعيّ + داخليّ)، والملصق كان يطبع الأساسيّ حصراً بلا خيار. الوحدات بلا بدائل تغيب
  // عن الخريطة ⇒ لا يظهر منتقٍ حيث لا خيار.
  const queueUnitIds = useMemo(() => queue.map((q) => q.productUnitId), [queue]);
  const aliasesQ = trpc.catalog.listUnitBarcodesMany.useQuery(
    { productUnitIds: queueUnitIds },
    { enabled: queueUnitIds.length > 0, staleTime: 60_000 }
  );
  const aliasMap = aliasesQ.data ?? {};

  return (
    <div className="space-y-2.5">
      <PageHeader
        title="طباعة ملصقات الباركود"
        description="ابحث عن منتج وأضفه. للمنتجات بلا باركود مصنّعي يُولَّد باركود داخلي (ALR…) — احفظه ليصبح قابلاً للمسح في الكاشير، ثم اطبع الملصقات."
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <TodayPriceChangedLabelsButton
              branchId={branchId}
              tier={tier}
              onAddRows={(rows) => addRows(rows, tier)}
              onInfo={setInfo}
              onError={setError}
            />
            {canPickBranch && (
              <FilterField label="الفرع" hint="يصحّح المخزون المعروض" className="w-44">
                <AppSelect
                  aria-label="الفرع"
                  className="h-8"
                  value={pickedBranch === "" ? "" : String(pickedBranch)}
                  onValueChange={(v) => setPickedBranch(v === "" ? "" : Number(v))}
                >
                  <option value="">
                    {me.data?.branchId != null ? "— فرعي —" : "— اختر —"}
                  </option>
                  {(branchesQ.data ?? []).map((b) => (
                    <option key={Number(b.id)} value={Number(b.id)}>{b.name}</option>
                  ))}
                </AppSelect>
              </FilterField>
            )}
            <Link href="/products" className="text-xs text-muted-foreground">المنتجات ←</Link>
          </div>
        }
      />

      {branchId == null && (
        <div role="alert" className="rounded-md border border-[var(--sem-warn)]/40 bg-[var(--sem-warn-bg)] px-3 py-1.5 text-xs text-[var(--sem-warn)]">
          {canPickBranch ? "اختر الفرع أعلاه أولاً — يحدّد مخزون «= المخزون» ونتائج البحث." : "لا فرع مُسنَد لحسابك — تواصل مع الإدارة."}
        </div>
      )}

      {/* الإعدادات | المعاينة — عمودان على ≥lg */}
      <div className="grid gap-3 lg:grid-cols-2 items-start">
        {/* مقاس الملصق + خيارات المحتوى + الطابعة */}
        <Card>
          <CardHeader><CardTitle className="text-sm font-bold">مقاس الملصق والطابعة</CardTitle></CardHeader>
          <CardContent className="space-y-3">
            <div className="space-y-1.5">
              <span id="barcode-size-presets-label" className="block text-xs font-medium leading-none">المقاس (عرض الطابعة الأقصى 58مم)</span>
              <div role="group" aria-labelledby="barcode-size-presets-label" className="flex flex-wrap gap-1.5">
                {LABEL_PRESETS.map((p) => (
                  <Button
                    key={p.id}
                    type="button"
                    variant={activePreset === p.id ? "default" : "outline"}
                    size="sm"
                    onClick={() => applySize(p.size)}
                  >
                    {p.label}
                  </Button>
                ))}
                <span className={`inline-flex items-center px-2 text-xs rounded-md border ${activePreset === "custom" ? "border-primary text-primary" : "border-transparent text-muted-foreground"}`}>
                  مخصّص:
                </span>
                <div className="flex items-center gap-1" dir="ltr">
                  <Input className="h-7 w-14 text-center text-xs" inputMode="numeric" value={wStr}
                    onChange={(e) => setWStr(e.target.value)} onBlur={commitCustom}
                    onKeyDown={(e) => { if (e.key === "Enter") commitCustom(); }} aria-label="العرض مم" />
                  <span className="text-muted-foreground text-xs">×</span>
                  <Input className="h-7 w-14 text-center text-xs" inputMode="numeric" value={hStr}
                    onChange={(e) => setHStr(e.target.value)} onBlur={commitCustom}
                    onKeyDown={(e) => { if (e.key === "Enter") commitCustom(); }} aria-label="الارتفاع مم" />
                  <span className="text-muted-foreground text-xs">مم</span>
                </div>
              </div>
              <p className="text-2xs text-muted-foreground">المقاس الحالي: {size.widthMm} × {size.heightMm} مم (يُطبَّق في كل شاشات الطباعة).</p>
            </div>

            {/* فئة السعر المطبوع — تُعيد تسعير قائمة الطباعة كاملةً فوراً */}
            {!previewFit.barcodeOnly && <div className="space-y-1.5 border-t pt-2.5">
              <span id="barcode-price-tier-label" className="block text-xs font-medium leading-none">فئة السعر المطبوع</span>
              <div role="group" aria-labelledby="barcode-price-tier-label" className="flex flex-wrap gap-1.5">
                {(["RETAIL", "WHOLESALE", "GOVERNMENT"] as const).map((t) => (
                  <Button
                    key={t}
                    type="button"
                    aria-pressed={tier === t}
                    variant={tier === t ? "default" : "outline"}
                    size="sm"
                    onClick={() => setTier(t)}
                  >
                    {TIER_NAME[t]}
                  </Button>
                ))}
              </div>
              <p className="text-2xs text-muted-foreground">
                يُطبع سعر هذه الفئة لكلّ وحدة. تبديلها يُعيد تسعير القائمة كاملةً، وتُوسَم ملصقات الجملة/الحكومي بشارة الفئة كي لا تُخلَط بملصق الرفّ.
              </p>
            </div>}

            {/* خيارات التفاصيل تخصّ المقاسات التي تتّسع لها. */}
            {!previewFit.barcodeOnly && <div className="flex flex-wrap gap-4 border-t pt-2.5 text-xs">
              <label className="flex items-center gap-1"><input type="checkbox" checked={showName} onChange={(e) => setShowName(e.target.checked)} /> اسم المنتج</label>
              <label className="flex items-center gap-1"><input type="checkbox" checked={showPrice} onChange={(e) => setShowPrice(e.target.checked)} /> السعر</label>
            </div>}

            {/* طابعة الملصقات */}
            <div className="border-t pt-2.5 space-y-1.5">
              <div className="flex items-center gap-2 flex-wrap">
                {!usbSupported ? (
                  <span className="text-xs text-muted-foreground">المتصفّح لا يدعم الطباعة المباشرة (WebUSB) — ستُفتح نافذة الطباعة. استخدم Chrome/Edge للطباعة الصامتة.</span>
                ) : labelPrinterReady ? (
                  <>
                    <span className="text-xs text-money-positive inline-flex items-center gap-1"><Check aria-hidden className="size-3.5" />طابعة الملصقات مربوطة</span>
                    <Button type="button" variant="outline" size="sm" onClick={pairLabelPrinter}>تغيير الطابعة</Button>
                  </>
                ) : (
                  <>
                    <span className="text-xs text-muted-foreground">طابعة الملصقات غير مربوطة (ستُفتح نافذة الطباعة عبر تعريف Windows).</span>
                    <Button type="button" variant="outline" size="sm" onClick={pairLabelPrinter}>ربط طابعة الملصقات</Button>
                  </>
                )}
                <Button type="button" variant="ghost" size="sm" onClick={testPrint}>طباعة ملصق تجريبي</Button>
              </div>
              <p className="text-2xs text-muted-foreground">
                للملصقات المقصوصة (die-cut): الأفضل تركها <span className="font-medium">غير مربوطة</span> لتُطبع عبر تعريف Windows الذي يحاذي فجوات الملصقات تلقائياً. اربط الطابعة (WebUSB) للورق المتّصل (continuous) أو للطباعة الصامتة السريعة.
              </p>
            </div>
          </CardContent>
        </Card>

        {/* معاينة حيّة بنفس تصميم الطباعة تماماً (HTML/SVG مباشر بلا تحويل لصورة) */}
        <Card>
          <CardHeader className="flex flex-row items-center justify-between gap-2 pb-2">
            <CardTitle className="text-sm font-bold">معاينة حيّة</CardTitle>
            <PreviewBarcodePdfButton
              item={previewItem}
              size={size}
              showName={showName}
              showPrice={showPrice}
              onBeforeDownload={() => (queue.length ? ensureBarcodesSaved([queue[0]]) : Promise.resolve(true))}
            />
          </CardHeader>
          <CardContent>
            <div className="flex items-start gap-3 flex-wrap">
              {/* dir="ltr" + position:relative ⇒ يُثبَّت iframe في الزاوية العليا اليسرى للحاوية حتى داخل
                  مستندٍ RTL؛ بدونه كان iframe (block أضيق) يُحاذى لليمين فيُسرّب التكبير محتواه خارج
                  الحدّ الأيمن وتُقَصّ المعاينة بصرياً. overflow:hidden احترازي على الحوافّ الكسرية. */}
              <div
                dir="ltr"
                className="shrink-0 rounded bg-white relative overflow-hidden"
                style={{ width: pxW * PREVIEW_ZOOM, height: pxH * PREVIEW_ZOOM, outline: "1px dashed var(--border)" }}
              >
                <iframe
                  title="معاينة الملصق"
                  srcDoc={previewHtml}
                  sandbox=""
                  scrolling="no"
                  style={{
                    width: pxW, height: pxH, border: 0, display: "block", background: "#fff",
                    position: "absolute", top: 0, left: 0,
                    transform: `scale(${PREVIEW_ZOOM})`, transformOrigin: "top left",
                  }}
                />
              </div>
              <div className="text-xs text-muted-foreground space-y-1 min-w-[12rem] flex-1">
                <p className="font-medium text-foreground">معاينة فعلية بمقاس الملصق (مكبّرة ×{PREVIEW_ZOOM})</p>
                {previewFit.barcodeOnly ? (
                  <p>باركود فقط: خطوط سوداء على خلفية بيضاء، بأكبر ارتفاع متاح وهوامش بيضاء محفوظة. لا يُطبع اسم أو سعر أو رمز أو أرقام أسفل القضبان.</p>
                ) : (
                  <p>التصميم نفسه الذي يُطبع تماماً: اسمٌ يتكيّف مع طوله، قضبان تملأ العرض، وخطوط ثقيلة واضحة بلا خطوط رفيعة.</p>
                )}
                <p>تُطبع مباشرةً (HTML/SVG) بلا تحويلٍ إلى صورة. عدّل المقاس لتُحدَّث المعاينة فوراً.</p>
              </div>
            </div>

            {/* المجموعة الإلزامية (الاسم/اللون/الوحدة/السعر/الباركود) لا تختفي أبداً — نطمئن المستخدم
                بذلك، ونُبلّغه بلطف بما يُخفى (رقم الباركود/الرمز فقط) وبأصغر ارتفاعٍ مريح. إنذارٌ كهرمانيّ
                فقط في الحالة القصوى النادرة (مقاسٌ ضئيلٌ جداً قد يقتطع طرف الاسم). */}
            {previewFit.barcodeOnly ? (
              <p role="status" className="mt-2.5 border-t pt-2.5 text-xs text-muted-foreground">
                الملصقات بارتفاع أقل من 15 مم مخصّصة للباركود فقط لزيادة مساحة الترميز ووضوحه. للرموز الطويلة اختر ملصقاً أعرض للحصول على خطوط أثخن.
              </p>
            ) : previewFit.overflow ? (
              <div
                role="alert"
                className="mt-2.5 flex items-start gap-2 rounded-md border border-[var(--sem-warn)]/50 bg-[var(--sem-warn-bg)] px-2.5 py-1.5 text-xs text-[var(--sem-warn)]"
              >
                <TriangleAlert aria-hidden className="size-4 shrink-0 mt-0.5" />
                <p>
                  المقاس {size.widthMm}×{size.heightMm}مم ضئيلٌ جداً — قد يُقتطع طرف الاسم الطويل. استخدم ارتفاعاً ≥{" "}
                  {previewFit.minHeightMmForAll}مم أو ملصقاً أعرض ليظهر كلّ شيء كاملاً.
                </p>
              </div>
            ) : (
              (previewFit.tiny || previewFit.dropped.length > 0) && (
                <div
                  role="status"
                  aria-live="polite"
                  className="mt-2.5 flex items-start gap-2 rounded-md border bg-muted/40 px-2.5 py-1.5 text-xs text-muted-foreground"
                >
                  <Info aria-hidden className="size-4 shrink-0 mt-0.5" />
                  <div className="space-y-0.5">
                    <p className="text-foreground">
                      كلّ المعلومات الأساسية ظاهرة: الاسم واللون والوحدة والسعر والباركود
                      {previewFit.tiny ? " (بخطٍّ مصغّر مقروء)" : ""}.
                    </p>
                    {previewFit.dropped.length > 0 && (
                      <p>
                        على هذا المقاس يُخفى فقط {previewFit.dropped.map((p) => PART_LABEL_AR[p]).join("، ")} — والباركود
                        نفسه يبقى قابلاً للمسح. لعرضٍ أوسع استخدم ارتفاعاً ≥ {previewFit.minHeightMmForAll}مم.
                      </p>
                    )}
                    {previewFit.dropped.length === 0 && previewFit.tiny && (
                      <p>لوضوحٍ أكبر استخدم ارتفاعاً ≥ {previewFit.minHeightMmForAll}مم.</p>
                    )}
                  </div>
                </div>
              )
            )}
          </CardContent>
        </Card>
      </div>

      {/* منطقة العمل: بحث + قائمة الطباعة — بعرض كامل */}
      <Card>
        <CardHeader><CardTitle className="text-sm font-bold">قائمة الطباعة ({totalLabels} ملصق)</CardTitle></CardHeader>
        <CardContent className="space-y-2.5">
          <div className="relative">
            <UnifiedSearchInput
              ref={searchRef}
              value={search}
              onChange={(val) => {
                setSearch(val);
                setSearchLimit(SEARCH_PAGE);
              }}
              onScan={(code) => {
                setSearch(code);
                void tryResolveBarcode(code);
              }}
              onSubmit={handleSearchSubmit}
              placeholder={branchId == null ? "اختر الفرع أولاً…" : "ابحث بالاسم أو رمز الصنف أو امسح الباركود… (F2)"}
              disabled={branchId == null}
              autoFocus
              debounceMs={180}
              barcode={true}
              size="default"
            />
            {search.trim() && (
              <div
                className="absolute z-10 mt-1 w-full bg-popover border rounded-md shadow max-h-72 overflow-auto"
                onScroll={handleSearchScroll}
              >
                {!canSearch && (
                  <div className="px-3 py-2 text-center text-xs text-muted-foreground">اكتب حرفين فأكثر للبحث…</div>
                )}
                {canSearch && (results.data?.length ?? 0) === 0 && (
                  <div className="px-3 py-2 text-center text-xs text-muted-foreground">
                    {results.isFetching ? "جارٍ البحث…" : <>لا نتائج لـ «{search.trim()}» — جرّب اسماً أقصر أو امسح الباركود</>}
                  </div>
                )}
                {(results.data ?? []).map((row) => (
                  <div key={row.productUnitId} className="flex items-center gap-1 px-1 hover:bg-accent">
                    <button
                      type="button"
                      className="flex-1 min-w-0 text-right px-2 py-2 text-sm"
                      onClick={() => addRow(row)}
                    >
                      {/* نفس `labelName` ⇒ ما تراه في المنسدلة هو ما يُطبع (بحارس تكرار اللون نفسه). */}
                      {labelName({ productName: row.productName, variantName: row.variantName, color: row.color, size: row.size, variantKind: row.variantKind })}
                      <span className="text-muted-foreground"> ({row.unitName})</span>
                      <span className="text-xs text-muted-foreground font-mono" dir="ltr"> — {row.sku}{row.barcode ? ` · ${row.barcode}` : " · بلا باركود"}</span>
                    </button>
                    {/* شحنة وصلت ⇒ ملصقات كلّ ألوانها بضغطةٍ واحدة بدل بحثٍ يدويٍّ صفّاً صفّاً. */}
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="shrink-0 text-xs gap-1"
                      title={`أضِف كلّ ألوان ووحدات «${row.productName}»`}
                      onClick={() => void addWholeProduct(row)}
                    >
                      <Layers aria-hidden className="size-3.5" />كل الألوان
                    </Button>
                  </div>
                ))}
                {canSearch && (results.data?.length ?? 0) > 0 && (
                  <div className="px-3 py-2 text-center text-2xs text-muted-foreground">
                    {maybeMoreSearch
                      ? (results.isFetching ? "جارٍ تحميل المزيد…" : "مرّر لأسفل لتحميل المزيد…")
                      : `كل النتائج (${results.data!.length})`}
                  </div>
                )}
              </div>
            )}
          </div>

          {/* شبكةُ تحرير لا عرض: كل صفٍّ يحمل عدّاد ملصقاتٍ ومنتقي باركودٍ وزرَّ حذف —
              `DataTable` أداةُ عرضٍ فيبقى طابور الطباعة خامّاً عن قصد. */}
          <ScrollTableShell bordered={false}>
            <table className="w-full text-sm">
              <thead className="bg-muted/50">
                <tr>
                  <th className="p-2 text-right">المنتج</th>
                  <th className="p-2 text-right">الباركود</th>
                  <th className="p-2 text-right">السعر</th>
                  <th className="p-2 text-right w-48">عدد الملصقات</th>
                  <th className="p-2 text-center">معاينة</th>
                  <th className="p-2 w-10 text-center"><span className="sr-only">إجراءات</span></th>
                </tr>
              </thead>
              <tbody>
                {queue.map((q) => {
                  let preview = "";
                  try {
                    preview = productBarcodeSvg(canonicalizeBarcodeInput(q.barcode), { moduleWidth: 1.4, height: 34, showText: false }).svg;
                  } catch {
                    preview = "";
                  }
                  const hasActivePromo =
                    q.promoPrice != null &&
                    q.price != null &&
                    D(q.promoPrice).gt(0) &&
                    D(q.promoPrice).lt(D(q.price));
                  return (
                    <tr key={q.key} className="border-t align-middle">
                      <td className="p-2">
                        <div className="font-medium">{variantDisplayName(q)}</div>
                        <div className="text-xs text-muted-foreground">
                          {[variantDescriptor(q), q.unitName].filter(Boolean).join(" · ")}
                        </div>
                      </td>
                      <td className="p-2">
                        <div className="flex items-center gap-2 flex-wrap">
                          <CopyInline value={q.barcode} />
                          <BarcodePdfButton
                            barcode={q.barcode}
                            productName={renderItemFor(q, tier).name ?? variantDisplayName(q)}
                            unitName={stripDuplicateUnit(renderItemFor(q, tier).name ?? variantDisplayName(q), q.unitName)}
                            retailPrice={(hasActivePromo ? q.promoPrice : q.price) ?? undefined}
                            sku={q.sku}
                            showName={showName}
                            showPrice={showPrice}
                            onBeforeDownload={() => ensureBarcodesSaved([q])}
                          />
                          {!q.saved && q.barcode && canAssignBarcode && (
                            <Button variant="outline" size="sm" disabled={assign.isPending} onClick={() => saveBarcode(q)}>
                              حفظ الباركود
                            </Button>
                          )}
                          {!q.barcode && (
                            <span className="text-xs text-[var(--sem-warn)]">بلا باركود محفوظ</span>
                          )}
                          {q.saved && <span className="text-xs text-money-positive inline-flex items-center gap-1"><Check aria-hidden className="size-3.5" />محفوظ</span>}
                          {/* وحدةٌ بعدّة باركودات (مصنّعيّ + داخليّ) ⇒ اختر أيّها يُطبع. يظهر فقط حين يوجد خيار. */}
                          {barcodeOptions(q).length > 1 && (
                            <AppSelect
                              dir="ltr"
                              className="h-8 px-1 text-xs font-mono"
                              value={q.barcode}
                              onValueChange={(v) => pickBarcode(q, v)}
                              aria-label={`الباركود المطبوع لـ${q.productName}`}
                              title="اختر أيّ باركود يُطبع على الملصق"
                            >
                              {barcodeOptions(q).map((o) => (
                                <option key={o.code} value={o.code}>{o.code} — {o.label}</option>
                              ))}
                            </AppSelect>
                          )}
                        </div>
                      </td>
                      {/* عرضٌ سارٍ ⇒ المطبوع هو السعر الفعّال والأصليّ مشطوب (الملصق لا يكذب على الزبون). */}
                      <td className="p-2 text-right tabular-nums" dir="ltr">
                        {hasActivePromo ? (
                          <span className="inline-flex items-center gap-1" title={q.promotionName ?? "عرض سارٍ"}>
                            <s className="text-muted-foreground text-xs">{money(q.price!)}</s>
                            <span className="text-money-positive font-medium">{money(q.promoPrice!)}</span>
                            <Tag aria-hidden className="size-3 text-money-positive" />
                          </span>
                        ) : q.price != null ? (
                          money(q.price)
                        ) : (
                          "—"
                        )}
                      </td>
                      <td className="p-2">
                        <div className="flex items-center gap-1">
                          <Input dir="ltr" inputMode="numeric" className="h-8 w-16 text-center"
                            aria-label={`عدد الملصقات للصنف ${q.productName}`}
                            value={countDraft[q.key] ?? String(q.count)}
                            onChange={(e) => setCountDraft((d) => ({ ...d, [q.key]: e.target.value }))}
                            onBlur={() => commitCount(q.key)}
                            onKeyDown={(e) => { if (e.key === "Enter") commitCount(q.key); }} />
                          <Button
                            variant="ghost"
                            size="sm"
                            className="text-xs whitespace-nowrap"
                            disabled={stockCopies(q) < 1}
                            title={`رصيد الفرع بوحدة «${q.unitName}»: ${stockCopies(q)}`}
                            onClick={() => setCountToStock(q)}
                          >
                            = المخزون ({stockCopies(q)})
                          </Button>
                        </div>
                      </td>
                      <td className="p-2 text-center" dangerouslySetInnerHTML={{ __html: preview }} />
                      <td className="p-2 text-center"><Button variant="ghost" size="sm" onClick={() => remove(q.key)} aria-label="حذف"><X aria-hidden className="size-4" /></Button></td>
                    </tr>
                  );
                })}
                {queue.length === 0 && (
                  <TableEmptyRow colSpan={6} message="ابحث أعلاه لإضافة منتجات للطباعة." />
                )}
              </tbody>
            </table>
          </ScrollTableShell>

          {error && <p className="text-sm text-destructive">{error}</p>}
          {info && <p className="text-sm text-money-positive">{info}</p>}
          <div className="flex flex-wrap gap-2 border-t pt-3">
            <Button onClick={printLabels} disabled={queue.length === 0 || isRepricing}>
              {isRepricing ? "جارٍ تحديث الأسعار…" : `طباعة ${totalLabels} ملصق`}
            </Button>
            <BatchBarcodePdfButton
              items={batchPdfItems}
              size={size}
              showName={showName}
              showPrice={showPrice}
              onBeforeDownload={() => ensureBarcodesSaved(queue)}
              disabled={batchPdfItems.length === 0 || isRepricing}
            />
            <Button variant="outline" onClick={setAllCountsToStock} disabled={queue.length === 0}>
              عدد الكلّ = المخزون
            </Button>
            <Button
              variant="outline"
              onClick={async () => {
                if (!(await confirm({
                  variant: "warning",
                  title: "تفريغ قائمة الطباعة",
                  description: `تفريغ كل قائمة الطباعة (${queue.length} منتج / ${totalLabels} ملصق)؟`,
                  confirmText: "تفريغ القائمة",
                }))) return;
                setQueue([]);
              }}
              disabled={queue.length === 0}
            >
              تفريغ القائمة
            </Button>
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
