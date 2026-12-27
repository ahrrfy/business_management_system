import { useCatalogPeopleOperationAccess } from "@/lib/catalogPeopleOperationAccess";
import { useEffect, useMemo, useRef, useState } from "react";
import { useLocation } from "wouter";
import { Package, X } from "lucide-react";
import { AppSelect } from "@/components/ui/AppSelect";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { MoneyInput } from "@/components/form/MoneyInput";
import { MoneyCoach } from "@/components/form/MoneyCoach";
import { NumberInput } from "@/components/form/NumberInput";
import { formatQuantity } from "@shared/quantityFormat";
import { ProductMediaContentSection } from "@/components/product/ProductMediaContentSection";
import { RecordForm } from "@/components/form/RecordForm";
import { Field, MarginBadge, ScanButton } from "@/components/product/variantBits";
import { BarcodePdfButton } from "@/components/product/BarcodePdfButton";
import { trpc } from "@/lib/trpc";
import { useDebouncedValue } from "@/hooks/useDebouncedValue";
import { barcodeInfo, clampInt, genEan13, onlyDigits, toArabicDigits } from "@/lib/variants";
import { UnitBarcodeAliases, type LocalAlias } from "@/components/product/UnitBarcodeAliases";
import { NameAssistant } from "@/components/product/NameAssistant";
import { AiProductContentAssistant } from "@/components/product/AiProductContentAssistant";
import { ImageFirstProductAssistant } from "@/components/product/ImageFirstProductAssistant";
import { ConsignmentField, type ConsignmentValue } from "@/components/product/ConsignmentField";
import { cn } from "@/lib/utils";
import { categoryOptionElements } from "@/lib/categoryTree";
import {
  PostSaveProductBanner,
  type PostSaveProductSummary,
} from "@/components/product/PostSaveProductBanner";
import { checkVariantSanity } from "@shared/priceSanity";
import { normalizeConversionFactor } from "@shared/productContentAi";
import {
  STOCK_USAGES,
  STOCK_USAGE_DESCRIPTIONS,
  STOCK_USAGE_LABELS,
  isSellableStockUsage,
  type StockUsage,
} from "@shared/stockUsage";

/**
 * SimpleProductForm — إضافة «سلعة بسيطة» بلا ألوان/قياسات: منتجٌ واحد (متغيّر واحد) بعدّة وحدات.
 *
 * شريحة add-simple-product: كثير من أصناف المكتبة (كتاب، ملزمة، دفتر مفرد) بلا متغيّرات لون/قياس،
 * لكنها قد تُباع بوحدات متعددة (قطعة/درزن/كرتون) لكلٍّ باركودها وسعرها. فشاشة «المتغيّرات» تُثقِلها
 * بأعمدة لون/قياس بلا داعٍ. هذا النموذج يُرسِل إلى `catalog.createProduct` **متغيّراً واحداً** (بلا
 * لون/قياس) بقالب وحدات كامل — وهو ما يدعمه العقد الخادميّ أصلاً (units[] + productUnits.barcode).
 *
 * الوحدات: وحدة أساس واحدة (معامل ١) + وحدات أكبر بمعاملها (درزن ×١٢…). لكل وحدة باركودها المستقل
 * وأسعارها، و«بدائل» (باركودات إضافية لنفس الوحدة) تُجمَع محلّياً وتُدرَج ذرّياً مع المنتج عند الحفظ.
 * المسح: تركيز حقل الباركود يجعل ماسح HID يكتب فيه مباشرةً؛ زرّ «المسح» يولّد EAN-13 صالحاً.
 * فحص تكرار حيّ ضدّ القاعدة عبر `catalog.checkBarcodes` (نفس مسار المتغيّرات) يشمل البدائل.
 */

/** وحدة في قالب السلعة البسيطة — باركود وأسعار وبدائل مستقلّة لكل وحدة (وضع محلّي). */
type SimpleUnit = {
  id: number;
  name: string;
  factor: string;
  isBase: boolean;
  sellInStore: boolean;
  barcode: string;
  retail: string;
  wholesale: string;
  government: string;
  aliases: LocalAlias[];
};

/**
 * **priceSanity L1.5 (٣٠/٧):** مرافقٌ حيّ أسفل حقل التكلفة في «سلعة بسيطة جديدة». بلا زرّ «آخر شراء».
 */
function SimpleNewCostCoach({
  costPrice, baseRetail, categoryId, brand, productType,
}: {
  costPrice: string;
  baseRetail: string;
  categoryId: number | null;
  brand: string;
  productType: string;
}) {
  const { can } = useCatalogPeopleOperationAccess();
  const statsQ = trpc.catalog.categoryStats.useQuery(
    { categoryId, brand: brand.trim() || null, productType: productType.trim() || null },
    { enabled: can("catalog.categoryStats") && (categoryId != null || !!brand.trim() || !!productType.trim()), staleTime: 5 * 60 * 1000 }
  );
  return (
    <MoneyCoach
      className="mt-1"
      cost={costPrice.trim()}
      retail={baseRetail.trim()}
      categoryStats={statsQ.data ? {
        minCost: statsQ.data.minCost ?? undefined,
        maxCost: statsQ.data.maxCost ?? undefined,
        medianCost: statsQ.data.medianCost ?? undefined,
        n: statsQ.data.n ?? 0,
      } : undefined}
    />
  );
}

export default function SimpleProductForm({
  rawMaterialPreset = false,
}: {
  rawMaterialPreset?: boolean;
} = {}) {
  const { can } = useCatalogPeopleOperationAccess();
  const [, navigate] = useLocation();
  const utils = trpc.useUtils();
  const branchesQ = trpc.branches.list.useQuery(undefined, { enabled: can("branches.list") });
  const categoriesQ = trpc.catalog.categories.useQuery(undefined, { enabled: can("catalog.categories") });

  // ── بيانات المنتج ──
  const [name, setName] = useState("");
  const [productType, setProductType] = useState("");
  const [brand, setBrand] = useState("");
  const [modelName, setModelName] = useState("");
  const [description, setDescription] = useState("");
  const [internalName, setInternalName] = useState("");
  const [storeTitle, setStoreTitle] = useState("");
  const [seoTitle, setSeoTitle] = useState("");
  const [shortTitle, setShortTitle] = useState("");
  const [posLabel, setPosLabel] = useState("");
  const [invoiceLabel, setInvoiceLabel] = useState("");
  const [marketingCopy, setMarketingCopy] = useState("");
  const [categoryId, setCategoryId] = useState<number | "">("");
  const [sku, setSku] = useState("");

  // ── قالب الوحدات (باركود + أسعار + بدائل لكلّ) — الافتراضي وحدة أساس واحدة (قطعة) ──
  const unitSeq = useRef(2);
  const [units, setUnits] = useState<SimpleUnit[]>([
    { id: 1, name: "قطعة", factor: "1", isBase: true, sellInStore: true, barcode: "", retail: "", wholesale: "", government: "", aliases: [] },
  ]);

  // ── التكلفة المشتركة (على مستوى المتغيّر، لا الوحدة) + المخزون الافتتاحي + الضبط ──
  const [costPrice, setCostPrice] = useState("");
  const [stockByBranch, setStockByBranch] = useState<Record<number, string>>({});
  const [minStock, setMinStock] = useState("0");
  const [reorderPoint, setReorderPoint] = useState("0");
  const [isCustomizable, setIsCustomizable] = useState(rawMaterialPreset);
  const [isActive, setIsActive] = useState(true);
  const [stockUsage, setStockUsage] = useState<StockUsage>(
    rawMaterialPreset ? "MATERIAL_ONLY" : "SALE_ONLY",
  );
  const [showInStore, setShowInStore] = useState(false);
  const [allowBackorder, setAllowBackorder] = useState(false);
  const [clientRequestId, setClientRequestId] = useState(() => crypto.randomUUID());
  const [autoSkuSuffix, setAutoSkuSuffix] = useState(() => Math.random().toString(36).slice(2, 6).toUpperCase());
  const [lastSaved, setLastSaved] = useState<PostSaveProductSummary | null>(null);
  // بضاعة الأمانة (٢٠/٧): وسم السلعة البسيطة + مودِعها (الحصة في costPrice).
  const [consignment, setConsignment] = useState<ConsignmentValue>({ isConsignment: false, consignorId: null });

  // لقطةُ الاتّساخ المرجعية: الحالةُ الأوّلية، ثمّ **ما أُرسل فعلاً** بعد حفظٍ ناجح (سباق Codex #978).
  const formSignature = JSON.stringify({ name, productType, brand, modelName, description, internalName, storeTitle, seoTitle, shortTitle, posLabel, invoiceLabel, marketingCopy, categoryId, sku, units, costPrice, stockByBranch, minStock, reorderPoint, isCustomizable, isActive, stockUsage, showInStore, allowBackorder, consignment });
  const liveSigRef = useRef(formSignature);
  liveSigRef.current = formSignature;
  const [initialSignature] = useState(formSignature);
  const [savedSignature, setSavedSignature] = useState<string | null>(null);
  const isDirty = formSignature !== (savedSignature ?? initialSignature);
  // بعد حفظٍ ناجح نغادر إلى القائمة بعد أن يرى الحارس أنّ النموذج لم يعد متّسخاً (وإلّا سأل).
  const [leaveTo, setLeaveTo] = useState<string | null>(null);
  useEffect(() => {
    if (leaveTo && !isDirty) navigate(leaveTo);
  }, [leaveTo, isDirty, navigate]);

  const branches = useMemo(
    () => (branchesQ.data ?? []).map((b) => ({ id: Number(b.id), name: b.name })),
    [branchesQ.data]
  );

  const composedName = useMemo(
    () => [productType, brand, modelName].map((s) => s.trim()).filter(Boolean).join(" "),
    [productType, brand, modelName]
  );
  const finalName = name.trim() || composedName;
  const aiProductFacts = useMemo(() => ({
    finalProductName: name.trim() || composedName || null,
    inputDescription: description.trim() || null,
    category: categoryId === "" ? null : categoriesQ.data?.find((c) => Number(c.id) === Number(categoryId))?.name ?? null,
    productType: productType.trim() || null,
    brand: brand.trim() || null,
    modelName: modelName.trim() || null,
    attributes: {},
    variants: [{ color: null, size: null }],
    saleUnits: units.filter((u) => u.name.trim()).map((u) => ({ name: u.name.trim(), conversionFactor: u.isBase ? "1" : normalizeConversionFactor(u.factor) })),
    verifiedClaims: [],
    audience: null,
  }), [brand, categoriesQ.data, categoryId, modelName, productType, units]);
  const baseUnit = units.find((u) => u.isBase);
  const baseBarcode = baseUnit?.barcode.trim() ?? "";
  const baseUnitName = baseUnit?.name.trim() || "قطعة";

  // ── فحص تكرار الباركود ضدّ القاعدة (live، debounced) — يشمل باركودات الوحدات وبدائلها ──
  const allCodes = useMemo(() => {
    const set = new Set<string>();
    for (const u of units) {
      const c = u.barcode.trim();
      if (c) set.add(c);
      for (const a of u.aliases) {
        const ac = (a.barcode || "").trim();
        if (ac) set.add(ac);
      }
    }
    return Array.from(set);
  }, [units]);
  // عدّاد ظهور باركود في كامل النموذج (باركودات الوحدات + بدائلها) — يطابق فضاء تفرّد الحفظ،
  // فيومض التكرار حيّاً حتى حين يصطدم الأساسيّ ببديلٍ في وحدة أخرى (لا الأساسيّات وحدها).
  const codeCountInForm = (c: string) => {
    if (!c) return 0;
    let n = 0;
    for (const u of units) {
      if (u.barcode.trim() === c) n++;
      for (const a of u.aliases) if ((a.barcode || "").trim() === c) n++;
    }
    return n;
  };
  const debouncedKey = useDebouncedValue(allCodes.join("\n"), 450);
  const debouncedCodes = useMemo(() => (debouncedKey ? debouncedKey.split("\n") : []), [debouncedKey]);
  const checkQ = trpc.catalog.checkBarcodes.useQuery(
    { codes: debouncedCodes },
    { enabled: can("catalog.checkBarcodes") && (debouncedCodes.length > 0), staleTime: 10_000 }
  );
  const takenInDb = useMemo(() => new Set((checkQ.data ?? []).map((r) => r.code)), [checkQ.data]);

  const create = trpc.catalog.createProduct.useMutation();

  const totalStock = useMemo(
    () => Object.values(stockByBranch).reduce((s, q) => s + (parseInt(q, 10) || 0), 0),
    [stockByBranch]
  );

  /* ── الوحدات ── */
  const addUnit = () =>
    setUnits((u) => [
      ...u,
      { id: unitSeq.current++, name: "", factor: "", isBase: false, sellInStore: false, barcode: "", retail: "", wholesale: "", government: "", aliases: [] },
    ]);
  const patchUnit = (id: number, patch: Partial<SimpleUnit>) =>
    setUnits((u) => u.map((x) => (x.id === id ? { ...x, ...patch } : x)));
  const removeUnit = (id: number) =>
    setUnits((u) => {
      if (u.length <= 1) return u;
      const next = u.filter((x) => x.id !== id);
      // إن حُذفت وحدة الأساس، رقِّ الأولى الباقية أساساً — وإلّا بقي النموذج بلا أساس ويُحجَب الحفظ.
      if (!next.some((x) => x.isBase)) next[0] = { ...next[0], isBase: true };
      return next;
    });
  const setBaseUnit = (id: number) => setUnits((u) => u.map((x) => ({ ...x, isBase: x.id === id })));

  /**
   * SKU صريح إن وُجد، وإلا يُولَّد فريداً. الأسماء العربية الخالصة تُجرَّد إلى فراغ بعد إسقاط
   * غير [A-Z0-9]، فنُلحِق لاحقةً عشوائية قصيرة لضمان التفرّد. باركود وحدة الأساس (فريدٌ أصلاً)
   * بديلٌ صالح حين يغيب مقطع الاسم اللاتيني.
   */
  function autoSku(): string {
    const explicit = sku.trim().toUpperCase().replace(/[^A-Z0-9-]/g, "");
    if (explicit) return explicit;
    const slug = finalName.toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 12);
    const suffix = autoSkuSuffix;
    if (slug) return `PR-${slug}-${suffix}`;
    if (baseBarcode) return baseBarcode;
    return `PR-${suffix}`;
  }

  function validate(): string | null {
    if (!finalName) return "اسم المنتج مطلوب (اكتبه مباشرةً أو املأ النوع/الماركة/الموديل).";
    if (units.some((u) => !u.name.trim())) return "كل وحدة تحتاج اسماً (قطعة / درزن / علبة…).";
    // اسم الوحدة مفتاحُ مطابقةٍ في مسار التعديل (getForVariantEdit/upsertVariantUnits يطابقان بالاسم)
    // ⇒ وحدتان بنفس الاسم تتداخلان فيُطمَس باركود/سعر إحداهما عند أوّل تعديل. امنع التكرار عند الإنشاء.
    const unitNames = units.map((u) => u.name.trim());
    const dupUnitName = unitNames.find((n, i) => n && unitNames.indexOf(n) !== i);
    if (dupUnitName) return `اسم وحدة مكرّر: «${dupUnitName}» — لكل وحدة اسمٌ فريد (قطعة/درزن/كرتون).`;
    if (units.filter((u) => u.isBase).length !== 1) return "حدّد وحدة أساس واحدة فقط.";
    // كل وحدة غير أساس أكبر من الأساس ⇒ معامل تحويلها صحيحٌ أكبر من ١ (درزن=١٢). بلا هذا الحارس
    // يُرسَل المعامل الفارغ كـ«١» صامتاً فيُخصَم الدرزن قطعةً واحدةً من المخزون (§٥ baseQuantity).
    if (units.some((u) => !u.isBase && !(Number(u.factor.trim()) > 1)))
      return "الوحدة الأكبر من الأساس (درزن/كرتون) تحتاج معامل تحويل صحيحاً أكبر من ١ (درزن = ١٢).";
    if (!costPrice.trim()) return "سعر التكلفة مطلوب.";
    const effectiveUsage: StockUsage | null = consignment.isConsignment ? null : stockUsage;
    const anyPrice = units.some((u) => u.retail.trim() || u.wholesale.trim() || u.government.trim());
    if (isSellableStockUsage(effectiveUsage) && !anyPrice) {
      return "حدّد سعر بيع واحداً على الأقل (المفرد افتراضاً).";
    }
    // تكرار الباركود داخل النموذج (وحدات + بدائل) ضمن فضاء تفرّد واحد.
    const codes: string[] = [];
    for (const u of units) {
      const c = u.barcode.trim();
      if (c) codes.push(c);
      for (const a of u.aliases) {
        const ac = (a.barcode || "").trim();
        if (ac) codes.push(ac);
      }
    }
    const dup = codes.find((c, i) => codes.indexOf(c) !== i);
    if (dup) return `باركود مكرّر داخل النموذج: ${dup} — لكل وحدة/بديل باركود فريد.`;
    // بضاعة الأمانة: التلازم يُتحقَّق خادمياً، لكن رسالة أبكر أوضح.
    if (consignment.isConsignment && !consignment.consignorId)
      return "صنف الأمانة يلزمه مودِع — اختر المودِع أو أطفئ «بضاعة أمانة».";
    // حرّاس عقلانية الأسعار — يمنع «حادثة SINARLINE ٣٠/٧». المصدر: shared/priceSanity.ts.
    const unitPricings = units.map((u) => ({
      unitName: u.name.trim() || (u.isBase ? "الأساس" : "وحدة"),
      conversionFactor: u.isBase ? 1 : Number((u.factor ?? "").trim()) || 1,
      retail: u.retail || null,
      wholesale: u.wholesale || null,
      government: u.government || null,
    }));
    const issues = checkVariantSanity(costPrice, unitPricings);
    const blocker = issues.find((i) => i.level === "blocker");
    if (blocker) return blocker.message;
    return null;
  }

  /** يُرجع نتيجة الخادم أو يرمي — `RecordForm` يُصنّف المآل ويعرضه (SAVED/CONFLICT/FAILED). */
  async function submitCreate(): Promise<{ res: unknown; submitted: string; usedSku: string }> {
    if (!can("catalog.createProduct")) throw new Error("العملية غير مفوضة لحسابك");
    const err = validate();
    if (err) throw new Error(err);
    // فحص أخير حاسم للباركود ضدّ القاعدة (لا نعتمد على توقيت الـdebounce) — يشمل البدائل.
    const codes = Array.from(
      new Set(
        units
          .flatMap((u) => [u.barcode.trim(), ...u.aliases.map((a) => (a.barcode || "").trim())])
          .filter(Boolean)
      )
    );
    if (codes.length) {
      let hit: Array<{ code: string; takenBy: string }> = [];
      try {
        hit = await utils.catalog.checkBarcodes.fetch({ codes });
      } catch {
        // فشل الفحص المسبق لا يمنع الحفظ — قيد UNIQUE في القاعدة يبقى الحارس الأخير.
      }
      if (hit.length) {
        document.getElementById("simple-barcode")?.focus();
        throw new Error(`الباركود ${hit[0].code} مُستخدَم في «${hit[0].takenBy}». غيّره قبل الحفظ.`);
      }
    }
    const unitsPayload = units.map((u) => {
      const aliases = u.aliases
        .map((a) => ({ barcode: (a.barcode || "").trim(), note: a.note ?? null }))
        .filter((a) => a.barcode);
      return {
        unitName: u.name.trim(),
        conversionFactor: u.isBase ? "1" : u.factor.trim() || "1",
        barcode: u.barcode.trim() || undefined,
        isBaseUnit: u.isBase,
        isStoreSaleUnit: u.sellInStore,
        prices: [
          ...(u.retail.trim() ? [{ priceTier: "RETAIL" as const, price: u.retail.trim() }] : []),
          ...(u.wholesale.trim() ? [{ priceTier: "WHOLESALE" as const, price: u.wholesale.trim() }] : []),
          ...(u.government.trim() ? [{ priceTier: "GOVERNMENT" as const, price: u.government.trim() }] : []),
        ],
        barcodeAliases: aliases.length ? aliases : undefined,
      };
    });
    const submitted = formSignature;
    const usedSku = autoSku();
    const effectiveUsage = consignment.isConsignment ? null : stockUsage;
    const res = await create.mutateAsync({
      clientRequestId,
      name: finalName,
      productType: productType.trim() || null,
      brand: brand.trim() || null,
      modelName: modelName.trim() || null,
      description: description.trim() || null,
      internalName: internalName.trim() || null,
      storeTitle: storeTitle.trim() || null,
      seoTitle: seoTitle.trim() || null,
      shortTitle: shortTitle.trim() || null,
      posLabel: posLabel.trim() || null,
      invoiceLabel: invoiceLabel.trim() || null,
      marketingCopy: marketingCopy.trim() || null,
      categoryId: categoryId === "" ? undefined : Number(categoryId),
      isCustomizable,
      isService: false,
      allowBackorder: consignment.isConsignment ? false : allowBackorder,
      stockUsage: effectiveUsage,
      rawMaterial: effectiveUsage === "MATERIAL_ONLY",
      showInStore: isSellableStockUsage(effectiveUsage) ? showInStore : false,
      isConsignment: consignment.isConsignment,
      consignorId: consignment.isConsignment ? consignment.consignorId : null,
      variants: [
        {
          sku: usedSku,
          costPrice: costPrice.trim(),
          minStock: clampInt(minStock),
          reorderPoint: clampInt(reorderPoint),
          isActive,
          openingStockByBranch: [],
          units: unitsPayload,
        },
      ],
    });
    setClientRequestId(crypto.randomUUID());
    setAutoSkuSuffix(Math.random().toString(36).slice(2, 6).toUpperCase());
    setSavedSignature(submitted);
    await Promise.all([
      utils.catalog.posList.invalidate(),
      utils.catalog.adminList.invalidate(),
      utils.catalog.forPurchase.invalidate(),
      utils.catalog.materialsForRecipe.invalidate(),
    ]);
    return { res, submitted, usedSku };
  }

  async function save(): Promise<unknown> {
    const { res } = await submitCreate();
    setLeaveTo("/products");
    return res;
  }

  async function saveAndNew(): Promise<unknown> {
    const savedName = finalName;
    const savedUsage = consignment.isConsignment ? undefined : stockUsage;
    const { res, submitted, usedSku } = await submitCreate();
    const createdId = Number(
      (res as { productId?: number; id?: number })?.productId ??
        (res as { id?: number })?.id ??
        0,
    );
    if (createdId > 0) {
      setLastSaved({
        productId: createdId,
        name: savedName,
        sku: usedSku,
        stockUsage: savedUsage,
      });
    }
    if (liveSigRef.current === submitted) {
      const resetUnits: SimpleUnit[] = [
        { id: 1, name: "قطعة", factor: "1", isBase: true, sellInStore: true, barcode: "", retail: "", wholesale: "", government: "", aliases: [] },
      ];
      unitSeq.current = 2;
      const nextUsage: StockUsage = rawMaterialPreset ? "MATERIAL_ONLY" : "SALE_ONLY";
      setName("");
      setProductType("");
      setBrand("");
      setModelName("");
      setDescription("");
      setInternalName("");
      setStoreTitle("");
      setSeoTitle("");
      setShortTitle("");
      setPosLabel("");
      setInvoiceLabel("");
      setMarketingCopy("");
      setCategoryId("");
      setSku("");
      setUnits(resetUnits);
      setCostPrice("");
      setStockByBranch({});
      setMinStock("0");
      setReorderPoint("0");
      setIsCustomizable(rawMaterialPreset);
      setIsActive(true);
      setStockUsage(nextUsage);
      setShowInStore(false);
      setAllowBackorder(false);
      setConsignment({ isConsignment: false, consignorId: null });
      setSavedSignature(
        JSON.stringify({
          name: "",
          productType: "",
          brand: "",
          modelName: "",
          description: "",
          internalName: "",
          storeTitle: "",
          seoTitle: "",
          shortTitle: "",
          posLabel: "",
          invoiceLabel: "",
          marketingCopy: "",
          categoryId: "",
          sku: "",
          units: resetUnits,
          costPrice: "",
          stockByBranch: {},
          minStock: "0",
          reorderPoint: "0",
          isCustomizable: rawMaterialPreset,
          isActive: true,
          stockUsage: nextUsage,
          showInStore: false,
          allowBackorder: false,
          consignment: { isConsignment: false, consignorId: null },
        }),
      );
    }
    return res;
  }

  const unitCost = parseFloat(costPrice) || 0;
  const validationReason = validate();

  return (
    <div className="space-y-3">
      <PostSaveProductBanner saved={lastSaved} onDismiss={() => setLastSaved(null)} />
      <RecordForm
        mode="create"
        isDirty={isDirty}
        blockedBy={!can("catalog.createProduct") ? ["العملية غير مفوضة لحسابك"] : validationReason ? [validationReason] : []}
        isPending={create.isPending}
        onSave={save}
        onSaveAndNew={saveAndNew}
        onCancel={() => navigate("/products")}
        saveLabel="حفظ المنتج"
        savedMessage="تم حفظ المنتج"
        barHint={
          <>
            سيُحفظ منتج بسيط واحد بـ<b className="text-foreground" dir="ltr">{units.length}</b> وحدة
            {baseBarcode ? " (بباركود)" : " (بلا باركود)"}
            {totalStock > 0 && <> — رصيد افتتاحيّ <b className="text-foreground" dir="ltr">{formatQuantity(totalStock)}</b> {baseUnitName}</>}.
          </>
        }
      >
      {/* م٣ — تدفّق «صورة أوّلاً» للموظّف الذي لا يعرف كيف يصف: ارفع صورة ⇒ اقتراح الحقول
          الأساسية ⇒ يطبّق على الفارغ فقط. لا تُطمس أيّ قيمةٍ كتبها الموظّف بنفسه. */}
      <ImageFirstProductAssistant
        currentFields={{ name, productType, brand, modelName, description }}
        onApply={(f) => {
          // «الفارغ فقط»: احترام كتابة الموظّف قاعدةٌ صلبة. النموذج مصدر الحقيقة، والاقتراح رافد.
          if (!name.trim() && f.suggestedName) setName(f.suggestedName);
          if (!productType.trim() && f.productType) setProductType(f.productType);
          if (!brand.trim() && f.brand) setBrand(f.brand);
          if (!modelName.trim() && f.modelHint) setModelName(f.modelHint);
          if (!description.trim() && f.description) setDescription(f.description);
        }}
      />

      {/* ── بيانات المنتج ── */}
      <Card>
        <CardHeader className="pb-2">
          <CardTitle className="text-base flex items-center gap-2">
            <Package aria-hidden className="size-4" /> بيانات المنتج
          </CardTitle>
          <p className="text-xs text-muted-foreground mt-0.5">
            منتج مفرد بلا ألوان أو قياسات، بوحدة بيع واحدة أو أكثر.
          </p>
        </CardHeader>
        <CardContent className="grid grid-cols-1 md:grid-cols-3 gap-3.5">
          <Field
            label="اسم المنتج"
            required
            hint="يظهر في البيع والفواتير والتقارير."
            className="md:col-span-3"
          >
            <div className="flex items-center gap-2">
              <Input id="simple-name" aria-label="اسم المنتج" value={name} onChange={(e) => setName(e.target.value)} placeholder="اسم المنتج الكامل" dir="auto" />
              {composedName && composedName !== name.trim() && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="shrink-0 whitespace-nowrap"
                  onClick={() => setName(composedName)}
                  title="تركيب الاسم من النوع/الماركة/الموديل"
                >
                  ↻ تركيب من الحقول
                </Button>
              )}
            </div>
            {/* السلعة البسيطة بلا متغيّرات ⇒ اللون في الاسم مشروع — لا warnColors هنا. */}
            <NameAssistant name={finalName} onApply={setName} />
            <AiProductContentAssistant
              facts={aiProductFacts}
              onApply={(draft) => {
                if (!name.trim()) setName(draft.seoTitle || draft.shortTitle);
                setDescription(draft.description);
                setSeoTitle(draft.seoTitle);
                setStoreTitle(draft.seoTitle);
                setShortTitle(draft.shortTitle);
                setPosLabel(draft.posLabel);
                setInvoiceLabel(draft.invoiceLabel);
                setMarketingCopy(draft.marketingCopy);
              }}
            />
          </Field>
          <Field label="النوع (اختياري)" hint="حقول وصفية للبحث/التصنيف — لا تغيّر الاسم تلقائياً.">
            <Input aria-label="النوع" value={productType} onChange={(e) => setProductType(e.target.value)} placeholder="كتاب مدرسي" dir="auto" />
          </Field>
          <Field label="الماركة/الناشر (اختياري)">
            <Input aria-label="الماركة أو الناشر" value={brand} onChange={(e) => setBrand(e.target.value)} placeholder="دار المعارف" dir="auto" />
          </Field>
          <Field label="الموديل/الطبعة (اختياري)">
            <Input aria-label="الموديل أو الطبعة" value={modelName} onChange={(e) => setModelName(e.target.value)} placeholder="ط. ٢٠٢٦" dir="auto" />
          </Field>
          <Field label="الفئة / التصنيف">
            <AppSelect
              value={String(categoryId)}
              onValueChange={(val) => setCategoryId(val === "" ? "" : Number(val))}
              aria-label="الفئة / التصنيف"
            >
              <option value="">— بلا فئة —</option>
              {categoryOptionElements(categoriesQ.data ?? [])}
            </AppSelect>
          </Field>
          <Field label="رمز الصنف" hint="يُولَّد تلقائياً إن تُرك فارغاً." className="md:col-span-2">
            <Input id="simple-sku" aria-label="رمز الصنف" value={sku} onChange={(e) => setSku(e.target.value.toUpperCase())} dir="ltr" placeholder="PR-BOOK-ARB" />
          </Field>
        </CardContent>
      </Card>

      {/* ── بضاعة الأمانة (وسم + مودِع) ── */}
      <ConsignmentField value={consignment} onChange={setConsignment} />

      {/* ── الوحدات والباركود والأسعار ── */}
      <Card>
        <CardHeader className="flex flex-row items-center justify-between">
          <div>
            <CardTitle className="text-base">الوحدات والباركود والأسعار</CardTitle>
            <p className="text-xs text-muted-foreground mt-0.5">
              لكل وحدة باركود وسعر مستقل، ويمكن إضافة وحدات أكبر بمعامل تحويل.
            </p>
          </div>
          <Button type="button" variant="outline" size="sm" onClick={addUnit}>+ وحدة</Button>
        </CardHeader>
        <CardContent className="space-y-3">
          {units.map((u, idx) => {
            const factor = u.isBase ? 1 : parseFloat(u.factor) || 1;
            const uCost = unitCost * factor;
            const code = u.barcode.trim();
            const info = barcodeInfo(code, {
              countInForm: codeCountInForm(code),
              takenInDb: takenInDb.has(code),
            });
            const st = info.state;
            // إطار الحقل يعكس شدّة الحالة (a11y — لا نكتفي بـaria-invalid): حاصر أحمر، تحذير كهرماني، ok أخضر، معلومة زرقاء.
            const bcCls =
              info.severity === "blocker"
                ? "border-[var(--sem-warn)] ring-1 ring-[var(--sem-warn)]"
                : info.severity === "warn"
                  ? "border-[var(--sem-warn)]"
                  : info.severity === "ok"
                    ? "border-[var(--sem-pos)]/60"
                    : info.severity === "info"
                      ? "border-[var(--sem-info)]/40"
                      : "";
            const bcTitle = info.message;
            const bcHelpColor =
              info.severity === "blocker"
                ? "text-[var(--sem-neg)]"
                : info.severity === "warn"
                  ? "text-[var(--sem-warn)]"
                  : info.severity === "ok"
                    ? "text-[var(--sem-pos)]"
                    : "text-[var(--sem-info)]";
            // بادج نوع الترميز — يُعرض عند وجود باركود (يكشف EAN-13/UPC-A/EAN-8/ITF-14/ISBN/Code128/داخلي…).
            const symBadgeVariant =
              info.severity === "blocker" ? "destructive"
              : info.severity === "warn" ? "outline"
              : info.severity === "ok" ? "default"
              : "secondary";
            return (
              <div key={u.id} className="rounded-lg border bg-muted/20 p-3 space-y-2">
                {/* هوية الوحدة: الاسم + المعامل + وحدة الأساس + الحذف — شبكة محاذاة واحدة */}
                <div className="grid grid-cols-12 gap-2 items-center">
                  <Input
                    className="col-span-12 sm:col-span-4 h-8 text-sm"
                    value={u.name}
                    onChange={(e) => patchUnit(u.id, { name: e.target.value })}
                    placeholder="اسم الوحدة (قطعة / درزن / كرتون)"
                    dir="auto"
                    aria-label="اسم الوحدة"
                  />
                  <div className="col-span-5 sm:col-span-3 flex items-center gap-1.5">
                    <span className="text-xs text-muted-foreground whitespace-nowrap">عدد القطع ×</span>
                    <NumberInput
                      className="h-8 text-sm text-center"
                      disabled={u.isBase}
                      value={u.isBase ? "1" : u.factor}
                      onChange={(val) => patchUnit(u.id, { factor: val })}
                      placeholder="12"
                      decimals={4}
                      ariaLabel="عدد القطع بالعبوة"
                    />
                  </div>
                  <label className="col-span-3 sm:col-span-2 flex items-center gap-1.5 text-xs cursor-pointer whitespace-nowrap">
                    <input type="radio" name="simpleBaseUnit" checked={u.isBase} onChange={() => setBaseUnit(u.id)} aria-label="الوحدة الأساس" />
                    وحدة أساس
                  </label>
                  <label className="col-span-4 sm:col-span-2 flex items-center gap-1.5 text-xs cursor-pointer whitespace-nowrap">
                    <input type="checkbox" checked={u.sellInStore} onChange={(e) => patchUnit(u.id, { sellInStore: e.target.checked })} aria-label="بيع في المتجر" />
                    بيع بالمتجر
                  </label>
                  <div className="col-span-2 sm:col-span-1 flex justify-end">
                    <button
                      type="button"
                      onClick={() => removeUnit(u.id)}
                      disabled={units.length <= 1}
                      className="inline-flex h-8 items-center text-muted-foreground hover:text-destructive disabled:opacity-30"
                      aria-label="حذف الوحدة"
                      title="حذف الوحدة"
                    >
                      <X aria-hidden className="size-4" />
                    </button>
                  </div>
                </div>

                {/* الباركود (بعرض معقول) + مسح + بدائل، والأسعار — في شبكة واحدة محاذاة */}
                <div className="grid grid-cols-12 gap-2 items-center">
                  <div className="col-span-12 sm:col-span-6 flex items-center gap-1.5">
                    <Input
                      id={idx === 0 ? "simple-barcode" : undefined}
                      className={cn("h-8 font-mono text-xs flex-1 min-w-0", bcCls)}
                      dir="ltr"
                      inputMode="numeric"
                      value={u.barcode}
                      onChange={(e) => patchUnit(u.id, { barcode: e.target.value })}
                      placeholder="باركود الوحدة (اختياري)…"
                      title={bcTitle}
                      aria-label="باركود الوحدة"
                      aria-invalid={info.severity === "blocker"}
                      aria-describedby={bcTitle ? `simple-bc-help-${u.id}` : undefined}
                    />
                    <ScanButton onClick={() => patchUnit(u.id, { barcode: genEan13("200") })} title="توليد باركود EAN-13 داخليّ (نطاق GS1 المخصَّص للاستخدام الداخلي)" />
                    <BarcodePdfButton
                      barcode={u.barcode}
                      productName={finalName}
                      unitName={u.name}
                      retailPrice={u.retail}
                      brand={brand}
                      modelName={modelName}
                      sku={sku}
                    />
                    {info.symbology.label && (
                      <Badge variant={symBadgeVariant} className="text-2xs whitespace-nowrap px-1.5 py-0" title={`نوع الترميز: ${info.symbology.label}`}>
                        {info.symbology.label}
                      </Badge>
                    )}
                    <UnitBarcodeAliases
                      unitName={u.name || "قطعة"}
                      localAliases={u.aliases}
                      onLocalChange={(next) => patchUnit(u.id, { aliases: next })}
                    />
                  </div>
                  <MoneyInput ariaLabel="سعر المفرد" className="col-span-4 sm:col-span-2 h-8 text-sm" value={u.retail} onChange={(v) => patchUnit(u.id, { retail: v })} placeholder="مفرد" />
                  <MoneyInput ariaLabel="سعر الجملة" className="col-span-4 sm:col-span-2 h-8 text-sm" value={u.wholesale} onChange={(v) => patchUnit(u.id, { wholesale: v })} placeholder="جملة" />
                  <MoneyInput ariaLabel="سعر المؤسسات والدوائر" className="col-span-4 sm:col-span-2 h-8 text-sm" value={u.government} onChange={(v) => patchUnit(u.id, { government: v })} placeholder="مؤسسات" />
                </div>

                {/* حالة الباركود مرئيّة (لا لون الحدّ وحده) + مربوطة بـaria-describedby لقارئ الشاشة */}
                {bcTitle && (
                  <p id={`simple-bc-help-${u.id}`} className={cn("text-2xs ps-0.5", bcHelpColor)}>
                    {bcTitle}
                  </p>
                )}

                {/* سطر تلميح خفيف: تسمية أعمدة السعر + هامش المفرد */}
                <div className="flex flex-wrap items-center justify-between gap-2 text-2xs text-muted-foreground ps-0.5">
                  <span className="hidden sm:block">
                    الأسعار: مفرد · جملة · مؤسسات ودوائر (د.ع)
                    {!u.isBase && factor > 1 && parseFloat(u.retail) > 0 && (
                      <b className="ms-2 text-foreground">
                        (= {(Math.round((parseFloat(u.retail) / factor) * 100) / 100).toLocaleString("en-US")} د.ع للقطعة)
                      </b>
                    )}
                  </span>
                  <span className="flex items-center gap-1.5">هامش المفرد: <MarginBadge cost={uCost} sell={u.retail} /></span>
                </div>
              </div>
            );
          })}
        </CardContent>
      </Card>

      {/* ── التكلفة والمخزون الافتتاحي والضبط ── */}
      <Card>
        <CardHeader>
          <CardTitle className="text-base">التكلفة والمخزون الافتتاحي</CardTitle>
          <p className="text-xs text-muted-foreground mt-0.5">
            التكلفة للوحدة الأساس؛ اترك الرصيد صفراً عند عدم توفره.
          </p>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
            <Field
              label={consignment.isConsignment ? "حصة المودِع (د.ع)" : "سعر التكلفة (د.ع)"}
              required
              hint={consignment.isConsignment ? "المبلغ الذي يستحقه المودِع عند بيع القطعة." : "سعر شراء الوحدة الأساس."}
            >
              <MoneyInput id="simple-cost" ariaLabel={consignment.isConsignment ? "حصة المودِع" : "سعر التكلفة"} value={costPrice} onChange={setCostPrice} placeholder="150" />
              <SimpleNewCostCoach
                costPrice={costPrice}
                baseRetail={units.find((u) => u.isBase)?.retail ?? ""}
                categoryId={categoryId === "" ? null : Number(categoryId)}
                brand={brand}
                productType={productType}
              />
            </Field>
            <Field label="الحد الأدنى" hint="ينبّه عند النزول عنه.">
              <NumberInput value={minStock} onChange={setMinStock} className="text-center" ariaLabel="الحد الأدنى" />
            </Field>
            <Field label="نقطة إعادة الطلب" hint="يقترح الشراء عند بلوغها.">
              <NumberInput value={reorderPoint} onChange={setReorderPoint} className="text-center" ariaLabel="نقطة إعادة الطلب" />
            </Field>
            <Field label="قابل للتخصيص" hint="للأصناف التي يُطبع عليها أو تُخصَّص حسب طلب الزبون.">
              <div className="flex items-center gap-2 h-9">
                <Switch aria-label="قابل للتخصيص" checked={isCustomizable} onCheckedChange={setIsCustomizable} />
                <span className="text-xs text-muted-foreground">{isCustomizable ? "قابل للطباعة أو التخصيص" : "جاهز للبيع المباشر"}</span>
              </div>
            </Field>
            {!consignment.isConsignment && (
              <Field
                label="تصنيف الاستخدام المخزني"
                hint={STOCK_USAGE_DESCRIPTIONS[stockUsage]}
              >
                <AppSelect
                  value={stockUsage}
                  onValueChange={(val) => {
                    const next = val as StockUsage;
                    setStockUsage(next);
                    if (!isSellableStockUsage(next)) setShowInStore(false);
                  }}
                  aria-label="تصنيف الاستخدام المخزني"
                >
                  {STOCK_USAGES.map((u) => (
                    <option key={u} value={u}>
                      {STOCK_USAGE_LABELS[u]}
                    </option>
                  ))}
                </AppSelect>
              </Field>
            )}
            <Field
              label="النشر في المتجر الإلكتروني"
              hint={
                !isSellableStockUsage(consignment.isConsignment ? null : stockUsage)
                  ? "غير متاح للمادة الخام أو مستلزمات التشغيل الداخلي."
                  : showInStore
                    ? "معروض في المتجر عند استيفاء جاهزية السعر والصورة."
                    : "مخفيّ عن المتجر افتراضياً حتى يُفعَّل صراحةً."
              }
            >
              <div className="flex items-center gap-2 h-9">
                <Switch
                  aria-label="النشر في المتجر الإلكتروني"
                  checked={showInStore && isSellableStockUsage(consignment.isConsignment ? null : stockUsage)}
                  onCheckedChange={setShowInStore}
                  disabled={!isSellableStockUsage(consignment.isConsignment ? null : stockUsage)}
                />
                <span className="text-xs text-muted-foreground">
                  {showInStore && isSellableStockUsage(consignment.isConsignment ? null : stockUsage) ? "منشور" : "مخفيّ"}
                </span>
              </div>
            </Field>
            <Field
              label="يُباع بالطلب (قبل التوريد)"
              hint={
                consignment.isConsignment
                  ? "غير متاح لبضاعة الأمانة."
                  : allowBackorder
                    ? "يُسمح ببيعه حتى مع رصيد صفري ويُغطّى بالتوريد اللاحق."
                    : "البيع يتوقّف عند نفاد الرصيد."
              }
            >
              <div className="flex items-center gap-2 h-9">
                <Switch
                  aria-label="يُباع بالطلب قبل التوريد"
                  checked={allowBackorder && !consignment.isConsignment}
                  onCheckedChange={setAllowBackorder}
                  disabled={consignment.isConsignment}
                />
                <span className="text-xs text-muted-foreground">{allowBackorder && !consignment.isConsignment ? "مسموح" : "متوقف"}</span>
              </div>
            </Field>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-3 border-t pt-4">
            <div className="rounded-md border bg-[var(--sem-info-bg)] px-3 py-2 text-xs text-[var(--sem-info)] max-w-2xl">
              يعرف الصنف الجديد برصيد افتتاحي صفري وفق القاعدة المحاسبية. بعد الحفظ يمكنك تثبيت الرصيد الفعلي عبر فاتورة شراء او جرد افتتاحي معتمد او تسوية مخزون.
            </div>
            <Field label="الحالة">
              <div className="flex items-center gap-2 h-9">
                <Switch aria-label="حالة تفعيل المنتج" checked={isActive} onCheckedChange={setIsActive} />
                <span className="text-xs text-muted-foreground">{isActive ? "مفعّل" : "مخفي"}</span>
              </div>
            </Field>
          </div>
        </CardContent>
      </Card>

      <ProductMediaContentSection
        description={description}
        onDescriptionChange={setDescription}
      />

      </RecordForm>
    </div>
  );
}
