import { canSeeCost } from "@shared/permissions";
import { useCatalogPeopleOperationAccess } from "@/lib/catalogPeopleOperationAccess";
import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useLocation } from "wouter";
import { Layers, Wrench, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { AppSelect } from "@/components/ui/AppSelect";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { MoneyInput } from "@/components/form/MoneyInput";
import { MoneyCoach } from "@/components/form/MoneyCoach";
import { NumberInput } from "@/components/form/NumberInput";
import { type ImageItem } from "@/components/form/ImageUploader";
import { ProductMediaContentSection } from "@/components/product/ProductMediaContentSection";
import ProductRecipeSection from "@/components/product/ProductRecipeSection";
import { ProductRecipeSaveContext, useProductRecipeFormSave } from "./productRecipeDraft";
import { buildProductImagesPayload, hydrateProductImages } from "@/lib/productImages";
import { PageHeader } from "@/components/PageHeader";
import { Field, MarginBadge, ScanButton } from "@/components/product/variantBits";
import { BarcodePdfButton } from "@/components/product/BarcodePdfButton";
import { UnitBarcodeAliases } from "@/components/product/UnitBarcodeAliases";
import { UnitPriceHistory } from "@/components/product/UnitPriceHistory";
import { ProductVersionHistory } from "@/components/product/ProductVersionHistory";
import { ProductCustomizationTemplateEditor } from "@/components/product/ProductCustomizationTemplateEditor";
import { ProductRelatedProductsEditor } from "@/components/product/ProductRelatedProductsEditor";
import { ACTION_LABELS } from "@shared/actionLabels";
import { classifySeverity } from "@shared/priceSanity";
import { changedChannelLabel } from "@shared/productChannelTitles";
import { RecordForm } from "@/components/form/RecordForm";
import { trpc } from "@/lib/trpc";
import { confirm } from "@/lib/confirm";
import { ConsignmentField, type ConsignmentValue } from "@/components/product/ConsignmentField";
import { NameAssistant } from "@/components/product/NameAssistant";
import { AiProductContentAssistant } from "@/components/product/AiProductContentAssistant";
import { Badge } from "@/components/ui/badge";
import { useDebouncedValue } from "@/hooks/useDebouncedValue";
import { bypassUnsavedGuard } from "@/hooks/useUnsavedGuard";
import { barcodeInfo, clampInt, genEan13, onlyDigits, toArabicDigits } from "@/lib/variants";
import { cn } from "@/lib/utils";
import { categoryOptionElements } from "@/lib/categoryTree";
import {
  findForeignBarcodeUsages,
  findTakenEditableBarcodeCodes,
  type EditableBarcodeField,
} from "@/lib/productBarcodeOwnership";
import { checkStockThresholdsSanity, checkVariantSanity } from "@shared/priceSanity";
import { normalizeConversionFactor } from "@shared/productContentAi";
import { ProductOpenCommitmentsNotice } from "@/components/product/ProductOpenCommitmentsNotice";
import { UnitSplitAndRepairDialog } from "@/components/product/UnitSplitAndRepairDialog";
import {
  STOCK_USAGES,
  STOCK_USAGE_DESCRIPTIONS,
  STOCK_USAGE_LABELS,
  canCarryStockUsage,
  isSellableStockUsage,
  type StockUsage,
} from "@shared/stockUsage";

/**
 * SimpleProductEditForm — تحرير «سلعة بسيطة» (متغيّر واحد بلا لون/قياس) بنفس نظافة شاشة الإضافة.
 *
 * شريحة simple-edit-view: المنتج البسيط (كتاب/ملزمة/دفتر مفرد) كان يُحرَّر عبر جدول المتغيّرات
 * العريض (أعمدة لون/قياس بـ«—») — الباركود موجودٌ وقابلٌ للتعديل هناك لكنّ التجربة ثقيلة. هذا
 * النموذج يعرض حقولاً مباشرة: الاسم + وحدات بباركود لكلٍّ + التكلفة/الأسعار + الحدود + الحالة،
 * ويحفظ عبر `catalog.updateProductVariants` (متغيّر واحد بلا لون/قياس). المخزون قراءة فقط
 * (يُدار عبر الجرد/الحركات). زرّ «التحرير المتقدّم» يفتح محرّر المتغيّرات لإضافة ألوان.
 *
 * صور المنتج العامّة (المشتركة) تُحرَّر هنا مباشرةً (رافع صور — نفس شاشة الإضافة) وتُوفَّق بمطابقة
 * المعرّف عبر `lib/productImages`. صورة اللون المستقلّة (variant.image) تبقى دون مساس (تُدار في المتقدّم).
 */

type EditUnit = { id: number; name: string; factor: string; isBase: boolean; sellInStore: boolean; barcode: string; retail: string; wholesale: string; government: string };

/**
 * **priceSanity L1.5+L1.6 (٣٠/٧):** مرافقٌ حيّ + زرّ «آخر شراء» أسفل حقل التكلفة في «السلعة البسيطة».
 * السلعة البسيطة لها متغيّرٌ واحد ⇒ زرّ آخر شراء ذو معنى مباشر (يملأ الحقل بنقرة).
 */
function SimpleEditCostCoach({
  costPrice, baseRetail, categoryId, brand, productType, productId, variantId, onUseLastPurchase, disabled,
}: {
  costPrice: string;
  baseRetail: string;
  categoryId: number | null;
  brand: string;
  productType: string;
  productId: number;
  variantId: number | null;
  onUseLastPurchase: (cost: string) => void;
  disabled?: boolean;
}) {
  const { can, canViewCost } = useCatalogPeopleOperationAccess();
  const statsQ = trpc.catalog.categoryStats.useQuery(
    { categoryId, brand: brand.trim() || null, productType: productType.trim() || null, excludeProductId: productId },
    { enabled: can("catalog.categoryStats") && (categoryId != null || !!brand.trim() || !!productType.trim()), staleTime: 5 * 60 * 1000 }
  );
  const lastPurchaseQ = trpc.catalog.lastPurchaseCost.useQuery(
    { variantId: variantId ?? 0 },
    { enabled: can("catalog.lastPurchaseCost") && (variantId != null && variantId > 0 && !disabled), staleTime: 60 * 1000 }
  );
  const daysAgo = lastPurchaseQ.data?.receivedAt
    ? Math.floor((Date.now() - new Date(lastPurchaseQ.data.receivedAt).getTime()) / (1000 * 60 * 60 * 24))
    : null;
  return (
    <div className="mt-1 space-y-1">
      <MoneyCoach
        cost={costPrice.trim()}
        retail={baseRetail.trim()}
        categoryStats={statsQ.data ? {
          minCost: statsQ.data.minCost ?? undefined,
          maxCost: statsQ.data.maxCost ?? undefined,
          medianCost: statsQ.data.medianCost ?? undefined,
          n: statsQ.data.n ?? 0,
        } : undefined}
      />
      {!disabled && lastPurchaseQ.data && (
        <button
          type="button"
          onClick={() => onUseLastPurchase(lastPurchaseQ.data!.unitCost)}
          className="text-2xs text-primary hover:underline"
          title={`من فاتورة الشراء #${lastPurchaseQ.data.purchaseOrderId}`}
        >
          استعمل آخر شراء: {Number(lastPurchaseQ.data.unitCost).toLocaleString("en-US")} د.ع
          {daysAgo != null && daysAgo >= 0 && ` — منذ ${daysAgo} يوماً`}
        </button>
      )}
    </div>
  );
}

export default function SimpleProductEditForm({
  productId,
  onAdvanced,
}: {
  productId: number;
  onAdvanced: () => void;
}) {
  const { can, canViewCost } = useCatalogPeopleOperationAccess();
  const utils = trpc.useUtils();
  const update = trpc.catalog.updateProductVariants.useMutation();
  const [isSaving, setIsSaving] = useState(false);
  const savingRef = useRef(false);
  const recipeSave = useProductRecipeFormSave(isSaving || update.isPending);
  const [, navigate] = useLocation();
  const branchesQ = trpc.branches.list.useQuery(undefined, { enabled: can("branches.list") });
  const categoriesQ = trpc.catalog.categories.useQuery(undefined, { enabled: can("catalog.categories") });
  const product = trpc.catalog.getForVariantEdit.useQuery({ productId }, { enabled: can("catalog.getForVariantEdit") && (Number.isFinite(productId)) });

  const [hydrated, setHydrated] = useState(false);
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
  // عناوين القنوات كما حُمّلت لحظة التعبئة (لا product.data الحيّة التي قد تُجلَب مجدّداً دون إعادة تعبئة).
  const loadedChannelLabels = useRef<{
    posLabel: string | null;
    invoiceLabel: string | null;
    storeTitle: string | null;
    shortTitle: string | null;
  } | null>(null);
  const [marketingCopy, setMarketingCopy] = useState("");
  const [subDirty, setSubDirty] = useState({ customization: false, related: false });
  const [categoryId, setCategoryId] = useState<number | "">("");
  const [sku, setSku] = useState("");
  const [costPrice, setCostPrice] = useState("");
  const [costChangeReason, setCostChangeReason] = useState("");
  const [mgrEmail, setMgrEmail] = useState("");
  const [mgrPassword, setMgrPassword] = useState("");
  const [minStock, setMinStock] = useState("0");
  const [reorderPoint, setReorderPoint] = useState("0");
  const [isCustomizable, setIsCustomizable] = useState(false);
  const [allowAutoCartRecommendations, setAllowAutoCartRecommendations] = useState(true);
  const [isActive, setIsActive] = useState(true);
  const [stockUsage, setStockUsage] = useState<StockUsage>("SALE_ONLY");
  const [preserveNullStockUsage, setPreserveNullStockUsage] = useState(false);
  const [unitRepairOpen, setUnitRepairOpen] = useState(false);
  const [showInStore, setShowInStore] = useState(false);
  // «يُباع بالطلب» (0318): يجب أن يكون هنا لا في المحرّر المتقدّم وحده — الصنف أحاديّ المتغيّر
  // (وهو حالة البند المُجهَّز خارجياً بالضبط) يفتح **هذا** المحرّر افتراضياً، فوجودُ التبديل
  // في المتقدّم فقط يعني ميزةً مبنيّةً لا يجدها من يحتاجها.
  const [allowBackorder, setAllowBackorder] = useState(false);
  // صور المنتج العامّة (مشتركة) — تُحمَّل من الخادم وتُحفَظ بمطابقة المعرّف (lib/productImages).
  const [images, setImages] = useState<ImageItem[]>([]);
  const [consignment, setConsignment] = useState<ConsignmentValue>({ isConsignment: false, consignorId: null });

  const unitSeq = useRef(1);
  const [units, setUnits] = useState<EditUnit[]>([]);
  const originalBarcodeCodes = useRef(new Map<string, string | null>());
  // معرّف المتغيّر الوحيد + رصيده الحالي (قراءة فقط). صورة اللون (variant.image) تُترَك دون مساس؛
  // صور المنتج العامّة تُحرَّر عبر حالة `images` أعلاه.
  const variantId = useRef<number | null>(null);
  const baseline = useRef<string | null>(null); // لقطة توقيع النموذج بعد التعبئة (لكشف التعديلات غير المحفوظة)
  const lastServerImagesSigRef = useRef<string | null>(null);
  const currentStock = product.data?.variants[0]?.stockByBranch ?? {};
  const hasStock = useMemo(() => Object.values(currentStock).some((q) => Number(q) !== 0), [currentStock]);
  const isCostLocked = hasStock && !consignment.isConsignment;

  const branches = useMemo(() => (branchesQ.data ?? []).map((b) => ({ id: Number(b.id), name: b.name })), [branchesQ.data]);

  // ── تعبئة من الـAPI مرّة واحدة ──
  useEffect(() => {
    if (!product.data) return;
    if (!hydrated) {
      const d = product.data;
      const v = d.variants[0];
      setName(d.name);
      setProductType(d.productType ?? "");
      setBrand(d.brand ?? "");
      setModelName(d.modelName ?? "");
      setDescription(d.description ?? "");
      setInternalName(d.internalName ?? "");
      setStoreTitle(d.storeTitle ?? "");
      setSeoTitle(d.seoTitle ?? "");
      setShortTitle(d.shortTitle ?? "");
      setPosLabel(d.posLabel ?? "");
      setInvoiceLabel(d.invoiceLabel ?? "");
      loadedChannelLabels.current = {
        posLabel: d.posLabel ?? null,
        invoiceLabel: d.invoiceLabel ?? null,
        storeTitle: d.storeTitle ?? null,
        shortTitle: d.shortTitle ?? null,
      };
      setMarketingCopy(d.marketingCopy ?? "");
      setCategoryId(d.categoryId ?? "");
      setIsCustomizable(d.isCustomizable);
      setAllowAutoCartRecommendations(d.allowAutoCartRecommendations);
      setIsActive(d.isActive);
      const rawUsage = (d as { stockUsage?: StockUsage | null }).stockUsage;
      setPreserveNullStockUsage(rawUsage === null);
      setStockUsage(rawUsage ?? "SALE_ONLY");
      setShowInStore(Boolean((d as { showInStore?: boolean }).showInStore));
      setAllowBackorder(d.allowBackorder);
      if (v) {
        variantId.current = v.id;
        setSku(v.sku);
        setCostPrice(v.costPrice);
        setMinStock(String(v.minStock ?? 0));
        setReorderPoint(String(v.reorderPoint ?? 0));
      }
      const tmpl: EditUnit[] = d.unitTemplate.map((u, i) => ({
        id: i + 1,
        name: u.unitName,
        factor: u.conversionFactor,
        isBase: u.isBaseUnit,
        sellInStore: u.isStoreSaleUnit,
        barcode: v?.unitBarcodes[u.unitName] ?? "",
        retail: u.retail,
        wholesale: u.wholesale,
        government: u.government,
      }));
      originalBarcodeCodes.current = new Map(
        tmpl.map((unit) => [String(unit.id), unit.barcode || null] as const),
      );
      unitSeq.current = tmpl.length + 1;
      setUnits(tmpl.length ? tmpl : [{ id: 1, name: "قطعة", factor: "1", isBase: true, sellInStore: true, barcode: "", retail: "", wholesale: "", government: "" }]);
      const initialImages = hydrateProductImages(d.images);
      lastServerImagesSigRef.current = initialImages
        .map((i) => `${i.id}:${i.isPrimary ? 1 : 0}:${i.dataUrl.length}`)
        .join("|");
      setImages(initialImages);
      setConsignment({ isConsignment: !!d.isConsignment, consignorId: d.consignorId ? Number(d.consignorId) : null, consignorName: d.consignorName });
      setHydrated(true);
      return;
    }
    const nextImages = hydrateProductImages(product.data.images);
    const nextSig = nextImages.map((i) => `${i.id}:${i.isPrimary ? 1 : 0}:${i.dataUrl.length}`).join("|");
    if (nextSig !== lastServerImagesSigRef.current) {
      lastServerImagesSigRef.current = nextSig;
      setImages(nextImages);
      if (baseline.current) {
        try {
          const parsed = JSON.parse(baseline.current) as Record<string, unknown>;
          parsed.imagesSig = nextSig;
          baseline.current = JSON.stringify(parsed);
        } catch {
          baseline.current = null;
        }
      }
    }
  }, [product.data, hydrated]);

  const composedName = useMemo(
    () => [productType, brand, modelName].map((s) => s.trim()).filter(Boolean).join(" "),
    [productType, brand, modelName]
  );
  const finalName = name.trim() || composedName;
  const aiProductFacts = useMemo(() => ({
    finalProductName: finalName || null,
    inputDescription: description.trim() || null,
    category: categoryId === "" ? null : categoriesQ.data?.find((c) => Number(c.id) === Number(categoryId))?.name ?? null,
    productType: productType.trim() || null,
    brand: brand.trim() || null,
    modelName: modelName.trim() || null,
    attributes: {},
    variants: [],
    saleUnits: units
      .filter((u) => u.name.trim())
      .map((u) => ({
        name: u.name.trim(),
        conversionFactor: u.isBase ? "1" : normalizeConversionFactor(u.factor),
      })),
    verifiedClaims: [],
    audience: null,
  }), [finalName, description, categoryId, categoriesQ.data, productType, brand, modelName, units]);

  // توقيع خفيف للصور (لا نُدرِج data URLs الضخمة): المعرّف + الرئيسية + طول البايتات (يكشف الاستبدال).
  const imagesSig = useMemo(
    () => images.map((i) => `${i.id}:${i.isPrimary ? 1 : 0}:${i.dataUrl.length}`).join("|"),
    [images]
  );
  // ── كشف «تعديلات غير محفوظة»: نقارن توقيع النموذج بلقطة الأساس المُلتقَطة بعد التعبئة ──
  const formSig = useMemo(
    // Codex #1010: هويّةُ الأمانة (الوسم + المودِع) جزءٌ من الحالة القابلة للتحرير — بلا إدراجها كان تغييرُها
    // وحده يُبقي `dirty=false` فتضيع بلا تحذيرٍ عند المغادرة. (`consignorName` عرضٌ فلا يدخل البصمة.)
    () => JSON.stringify({ name, productType, brand, modelName, description, internalName, storeTitle, seoTitle, shortTitle, posLabel, invoiceLabel, marketingCopy, categoryId, sku, costPrice, minStock, reorderPoint, isCustomizable, allowAutoCartRecommendations, isActive, stockUsage, showInStore, allowBackorder, isConsignment: consignment.isConsignment, consignorId: consignment.consignorId, units, imagesSig }),
    [name, productType, brand, modelName, description, internalName, storeTitle, seoTitle, shortTitle, posLabel, invoiceLabel, marketingCopy, categoryId, sku, costPrice, minStock, reorderPoint, isCustomizable, allowAutoCartRecommendations, isActive, stockUsage, showInStore, allowBackorder, consignment.isConsignment, consignment.consignorId, units, imagesSig]
  );
  useEffect(() => {
    if (hydrated && baseline.current === null) baseline.current = formSig;
  }, [hydrated, formSig]);
  const dirty = (hydrated && baseline.current !== null && formSig !== baseline.current) || recipeSave.isDirty || subDirty.customization || subDirty.related;
  // الانتقال للتحرير المتقدّم يعيد التحميل من الخادم ⇒ نؤكّد قبل تجاهل تعديلات غير محفوظة.
  const goAdvanced = async () => {
    if (
      dirty &&
      !(await confirm({
        variant: "warning",
        title: "الانتقال للتحرير المتقدّم؟",
        description:
          "لديك تعديلات غير محفوظة ستُتجاهَل عند الانتقال للتحرير المتقدّم. هل تريد المتابعة؟",
        confirmText: "متابعة بلا حفظ",
      }))
    )
      return;
    onAdvanced();
  };

  // ── فحص تكرار الباركود ضدّ القاعدة (live) — نستثني باركودات هذا المنتج نفسه ──
  const barcodeFields = useMemo<EditableBarcodeField[]>(() => {
    return units.flatMap((unit) => {
      const code = unit.barcode.trim();
      if (!code) return [];
      const fieldKey = String(unit.id);
      return [{ fieldKey, code }];
    });
  }, [units]);
  const allCodes = useMemo(() => Array.from(new Set(barcodeFields.map((field) => field.code))), [barcodeFields]);
  const debouncedKey = useDebouncedValue(allCodes.join("\n"), 450);
  const debouncedCodes = useMemo(() => (debouncedKey ? debouncedKey.split("\n") : []), [debouncedKey]);
  const checkQ = trpc.catalog.checkBarcodes.useQuery(
    { codes: debouncedCodes },
    { enabled: can("catalog.checkBarcodes") && (debouncedCodes.length > 0), staleTime: 10_000 }
  );
  const takenInDb = useMemo(
    () => findTakenEditableBarcodeCodes(checkQ.data ?? [], barcodeFields, originalBarcodeCodes.current),
    [checkQ.data, barcodeFields]
  );

  /** بعد حفظٍ أو استعادةٍ ناجحة: إبطالُ الكاش وإعادةُ التعبئة من الخادم (لقطة الأساس تُلتقَط من جديد). */
  async function reloadFromServer() {
    await Promise.all([
      utils.catalog.getForVariantEdit.invalidate({ productId }),
      utils.catalog.productVersions.invalidate({ productId }),
      utils.catalog.posList.invalidate(),
      utils.catalog.adminList.invalidate(),
      utils.catalog.forPurchase.invalidate(),
    ]);
    baseline.current = null; // أعِد التقاط لقطة الأساس بعد إعادة التعبئة (نظافة كشف التعديلات)
    setHydrated(false); // أعد التحميل ليعكس الحالة المحفوظة
  }

  const me = trpc.auth.me.useQuery();
  const actorIsOwner = me.data?.isOwner === true;
  const actorCanSeeCost =
    typeof canViewCost === "function"
      ? canViewCost(canSeeCost(me.data?.role ?? ""))
      : canSeeCost(me.data?.role ?? "");

  /* ── الوحدات ── */
  const addUnit = () =>
    setUnits((u) => [...u, { id: unitSeq.current++, name: "", factor: "", isBase: false, sellInStore: false, barcode: "", retail: "", wholesale: "", government: "" }]);
  const patchUnit = (id: number, patch: Partial<EditUnit>) =>
    setUnits((u) => u.map((x) => (x.id === id ? { ...x, ...patch } : x)));
  const removeUnit = (id: number) =>
    setUnits((u) => {
      if (u.length <= 1) return u;
      const next = u.filter((x) => x.id !== id);
      if (!next.some((x) => x.isBase)) next[0] = { ...next[0], isBase: true, factor: "1" };
      return next;
    });
  const setBaseUnit = (id: number) => setUnits((u) => u.map((x) => ({ ...x, isBase: x.id === id })));

  function validate(): string | null {
    if (!finalName) return "اسم المنتج مطلوب.";
    if (!sku.trim()) return "رمز الصنف مطلوب.";
    if (actorCanSeeCost && !costPrice.trim()) return "سعر التكلفة مطلوب.";
    if (units.some((u) => !u.name.trim())) return "كل وحدة تحتاج اسماً.";
    if (units.filter((u) => u.isBase).length !== 1) return "حدّد وحدة أساس واحدة فقط.";
    if (units.some((u) => !u.isBase && !(Number(u.factor.trim()) > 1)))
      return "معامل التحويل يجب أن يكون أكبر من ١ للوحدة غير الأساس.";
    const unitNames = units.map((u) => u.name.trim().toLowerCase());
    if (new Set(unitNames).size !== unitNames.length) return "اسم وحدة مكرّر — لكل وحدة اسم فريد.";
    const codes = units.map((u) => u.barcode.trim()).filter(Boolean);
    const dup = codes.find((c, i) => codes.indexOf(c) !== i);
    if (dup) return `باركود مكرّر داخل النموذج: ${dup} — لكل وحدة باركود فريد.`;
    if (consignment.isConsignment && !consignment.consignorId) return "صنف الأمانة يلزمه مودِع — اختر المودِع.";
    if (actorCanSeeCost) {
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
      const oldCostVal = product.data?.variants[0]?.costPrice ?? null;
      if (!isCostLocked && hydrated && oldCostVal != null && costPrice.trim() !== String(oldCostVal).trim()) {
        const sev = classifySeverity(costPrice, { oldCost: oldCostVal });
        if ((sev === "blocker" || sev === "catastrophic") && costChangeReason.trim().length < 10) {
          return "تغيير التكلفة الجوهري يتطلب كتابة سبب رقابي حقيقي من 10 احرف على الاقل.";
        }
        if (sev === "catastrophic" && !actorIsOwner && (!mgrEmail.trim() || !mgrPassword)) {
          return "تغيير التكلفة الكارثي (10 اضعاف او اكثر) يتطلب ادخال بيانات اعتماد مدير ثان مستقل.";
        }
      }
    }
    return null;
  }

  /** يُرجع نتيجة الخادم أو يرمي — `RecordForm` يُصنّف المآل ويعرضه (SAVED/CONFLICT/FAILED). */
  async function save(): Promise<unknown> {
    if (savingRef.current) throw new Error("يوجد طلب حفظ قيد التنفيذ");
    savingRef.current = true;
    setIsSaving(true);
    try {
    if (!can("catalog.updateProductVariants")) throw new Error("العملية غير مفوضة لحسابك");
    const err = validate();
    if (err) throw new Error(err);
    // فحص أخير حاسم للباركود ضدّ القاعدة (نستثني ما يخصّ هذا المنتج).
    const codes = Array.from(new Set(units.map((u) => u.barcode.trim()).filter(Boolean)));
    if (codes.length) {
      let taken: Array<{ code: string; takenBy: string }> = [];
      try {
        // مِلكيّةُ الباركود من `main` (findForeignBarcodeUsages + originalBarcodeCodes) — تستثني ملكيّةَ
        // المنتج لباركوده الأصليّ بالحقل نفسه؛ ثمّ يُصنّف `RecordForm` الرميَ (لا setError يدويّ).
        taken = findForeignBarcodeUsages(
          await utils.catalog.checkBarcodes.fetch({ codes }),
          barcodeFields,
          originalBarcodeCodes.current,
        );
      } catch {
        // القيد UNIQUE في القاعدة هو الحارس الأخير.
      }
      if (taken.length) throw new Error(`الباركود ${taken[0].code} مُستخدَم في «${taken[0].takenBy}». غيّره قبل الحفظ.`);
    }
    const unitTemplate = units.map((u) => ({
      unitName: u.name.trim(),
      conversionFactor: u.isBase ? "1" : u.factor.trim() || "1",
      isBaseUnit: u.isBase,
      isStoreSaleUnit: u.sellInStore,
      prices: [
        ...(u.retail.trim() ? [{ priceTier: "RETAIL" as const, price: u.retail.trim() }] : []),
        ...(u.wholesale.trim() ? [{ priceTier: "WHOLESALE" as const, price: u.wholesale.trim() }] : []),
        // GOVERNMENT يجب إعادة إرساله دائماً: upsert يمسح كل أسعار الوحدة ثم يُدرِج المُرسَل فقط،
        // فإغفاله يمحو سعر الحكومي الموجود (تصحيح مراجعة عدائية — فقد بيانات صامت).
        ...(u.government.trim() ? [{ priceTier: "GOVERNMENT" as const, price: u.government.trim() }] : []),
      ],
    }));
    const unitBarcodes: Record<string, string> = {};
    for (const u of units) { const b = u.barcode.trim(); if (b) unitBarcodes[u.name.trim()] = b; }
    const effectiveUsageToSave: StockUsage | null = canCarryStockUsage({
      isService: product.data?.isService,
      isBundle: product.data?.isBundle,
      isConsignment: consignment.isConsignment,
    })
      ? preserveNullStockUsage
        ? null
        : stockUsage
      : null;
    const effectiveShowInStore =
      !product.data?.isService && isSellableStockUsage(effectiveUsageToSave)
        ? showInStore
        : false;
    if (isCustomizable && effectiveShowInStore) {
      const tpl = await utils.catalog.customizationTemplate.fetch({ productId });
      if (!tpl || !tpl.isActive || tpl.fields.filter((f) => f.isActive).length === 0) {
        throw new Error("احفظ حقلا مفعلا واحدا على الاقل في قسم حقول التخصيص قبل نشر صنف قابل للتخصيص في المتجر.");
      }
    }
    const recipeSubmission = recipeSave.prepare();
    const hasMgrApproval = Boolean(mgrEmail.trim() && mgrPassword);
    const res = await update.mutateAsync({
      productId,
      ...(hasMgrApproval ? { managerApproval: { email: mgrEmail.trim(), password: mgrPassword } } : {}),
      name: finalName || null,
      productType: productType.trim() || null,
      brand: brand.trim() || null,
      modelName: modelName.trim() || null,
      description: description.trim() || null,
      internalName: internalName.trim() || null,
      storeTitle: changedChannelLabel(storeTitle, loadedChannelLabels.current?.storeTitle),
      seoTitle: seoTitle.trim() || null,
      shortTitle: changedChannelLabel(shortTitle, loadedChannelLabels.current?.shortTitle),
      // العناوين غير المعدَّلة تُرسَل undefined فتسري مزامنة إعادة التسمية على الخادم (٥/١٢/٢٦).
      posLabel: changedChannelLabel(posLabel, loadedChannelLabels.current?.posLabel),
      invoiceLabel: changedChannelLabel(invoiceLabel, loadedChannelLabels.current?.invoiceLabel),
      marketingCopy: marketingCopy.trim() || null,
      categoryId: categoryId === "" ? null : Number(categoryId),
      isConsignment: consignment.isConsignment,
      consignorId: consignment.consignorId,
      isCustomizable,
      allowAutoCartRecommendations,
      isActive,
      ...(canCarryStockUsage({
        isService: product.data?.isService,
        isBundle: product.data?.isBundle,
        isConsignment: consignment.isConsignment,
      })
        ? { stockUsage: preserveNullStockUsage ? null : stockUsage }
        : {}),
      showInStore:
        !product.data?.isService &&
        isSellableStockUsage(
          canCarryStockUsage({
            isService: product.data?.isService,
            isBundle: product.data?.isBundle,
            isConsignment: consignment.isConsignment,
          })
            ? preserveNullStockUsage
              ? null
              : stockUsage
            : null,
        )
          ? showInStore
          : false,
      allowBackorder,
      unitTemplate,
      variants: [
        {
          id: variantId.current ?? undefined,
          sku: sku.trim(),
          color: null,
          size: null,
          costPrice: costPrice.trim() || "0.00",
          costChangeReason:
            actorCanSeeCost &&
            costPrice.trim() !== String(product.data?.variants[0]?.costPrice ?? "").trim()
              ? costChangeReason.trim() || undefined
              : undefined,
          minStock: clampInt(minStock),
          reorderPoint: clampInt(reorderPoint),
          isActive,
          // صورة اللون (variant.image) لا تُحرَّر هنا: نتركها دون مساس (image=undefined ⇒ الخادم لا يمسّها).
          unitBarcodes,
        },
      ],
      // صور المنتج العامّة: معرّفات وmetadata فقط؛ الفارغة توفّق الحذف ولا تمرّر بايتات.
      images: buildProductImagesPayload(images),
      ...(recipeSubmission ? { recipeChange: recipeSubmission.change } : {}),
    });
    await recipeSubmission?.complete(res);
    await reloadFromServer();
    return res;
    } finally {
      savingRef.current = false;
      setIsSaving(false);
    }
  }

  async function saveAndClose() {
    const res = await save();
    bypassUnsavedGuard();
    navigate("/products");
    return res;
  }

  if (product.isLoading) return <div className="p-10 text-center text-muted-foreground">{ACTION_LABELS.loading}</div>;
  if (!product.data) return <div className="p-10 text-center text-muted-foreground">المنتج غير موجود.</div>;

  const totalStock = Object.values(currentStock).reduce((s, q) => s + (q || 0), 0);
  const unitCost = parseFloat(costPrice) || 0;
  const baseUnitName = units.find((u) => u.isBase)?.name.trim() || "قطعة";
  // سببُ المنع يُعرض نصّاً بجوار الزرّ (SaveBar) — لا زرٌّ ميّتٌ ولا بانرٌ بعد النقر.
  const validationReason = hydrated ? validate() : null;

  return (
    <div className="max-w-4xl mx-auto space-y-4 pb-28">
      <PageHeader
        title="تعديل سلعة بسيطة"
        description="المنتجات / تعديل المنتج"
        actions={
          <div className="flex items-center gap-2">
            <Button type="button" variant="outline" size="sm" onClick={goAdvanced} title="فتح محرّر المتغيّرات لإضافة ألوان/قياسات/صور">
              <Layers aria-hidden className="size-4 me-1" /> التحرير المتقدّم (متغيّرات)
            </Button>
            <Link href="/products" className="text-sm text-muted-foreground hover:text-foreground">← رجوع للمنتجات</Link>
          </div>
        }
      />

      <ProductRecipeSaveContext.Provider value={recipeSave.context}>
      <RecordForm
        mode="edit"
        isDirty={dirty}
        blockedBy={[...(!can("catalog.updateProductVariants") ? ["العملية غير مفوضة لحسابك"] : validationReason ? [validationReason] : []), ...recipeSave.blockedBy]}
        isPending={isSaving || update.isPending || recipeSave.isPending}
        onSave={save}
        onSaveAndClose={saveAndClose}
        onCancel={() => navigate("/products")}
        savedMessage="تم حفظ التعديلات"
        barHint="تعديل سلعة بسيطة — المخزون يُدار عبر الجرد/الحركات."
      >
       <fieldset className="contents" disabled={isSaving || update.isPending || recipeSave.isPending}>
      {!product.data?.isService && !product.data?.isBundle && (
        <ConsignmentField
          value={consignment}
          onChange={(val) => {
            setConsignment(val);
            if (val.isConsignment) setAllowBackorder(false);
          }}
          disabled={hasStock}
          disabledHint="لا يمكن تغيير وسم الأمانة والرصيد غير صفري — صفِّر المخزون أولاً."
        />
      )}

      {/* ── بيانات المنتج ── */}
      <Card>
        <CardHeader><CardTitle className="text-base">بيانات المنتج</CardTitle></CardHeader>
        <CardContent className="grid grid-cols-1 md:grid-cols-3 gap-4">
          <Field label="اسم المنتج" required hint="يظهر في البيع والفواتير والتقارير." className="md:col-span-3">
            <div className="flex items-center gap-2">
              <Input id="simpleedit-name" aria-label="اسم المنتج" value={name} onChange={(e) => setName(e.target.value)} placeholder="اسم المنتج الكامل" dir="auto" />
              {composedName && composedName !== name.trim() && (
                <Button type="button" variant="outline" size="sm" className="shrink-0 whitespace-nowrap" onClick={() => setName(composedName)} title="تركيب الاسم من النوع/الماركة/الموديل">
                  ↻ تركيب من الحقول
                </Button>
              )}
            </div>
            {/* السلعة البسيطة بلا متغيّرات ⇒ اللون في الاسم مشروع — لا warnColors هنا. */}
            <NameAssistant name={finalName} onApply={setName} excludeProductId={productId} />
          </Field>
          <Field label="النوع (اختياري)"><Input aria-label="النوع" value={productType} onChange={(e) => setProductType(e.target.value)} placeholder="كتاب مدرسي" dir="auto" /></Field>
          <Field label="الماركة/الناشر (اختياري)"><Input aria-label="الماركة أو الناشر" value={brand} onChange={(e) => setBrand(e.target.value)} placeholder="دار المعارف" dir="auto" /></Field>
          <Field label="الموديل/الطبعة (اختياري)"><Input aria-label="الموديل أو الطبعة" value={modelName} onChange={(e) => setModelName(e.target.value)} placeholder="ط. ٢٠٢٦" dir="auto" /></Field>
          <Field label="الفئة / التصنيف">
            <AppSelect
              value={String(categoryId)}
              onValueChange={(v) => setCategoryId(v === "" ? "" : Number(v))}
              aria-label="الفئة / التصنيف"
            >
              <option value="">— بلا فئة —</option>
              {categoryOptionElements(categoriesQ.data ?? [])}
            </AppSelect>
          </Field>
          <Field label="رمز الصنف" required className="md:col-span-2">
            <Input id="simpleedit-sku" aria-label="رمز الصنف" value={sku} onChange={(e) => setSku(e.target.value.toUpperCase())} dir="ltr" placeholder="PR-BOOK-ARB" />
          </Field>
          <Field label="التوصيات الآلية" hint="يكمل العلاقات اليدوية بمنتجات متاحة من نفس التصنيف."><div className="flex items-center gap-2 h-9"><Switch aria-label="التوصيات الآلية" checked={allowAutoCartRecommendations} onCheckedChange={setAllowAutoCartRecommendations} /><span className="text-xs text-muted-foreground">{allowAutoCartRecommendations ? "مسموح" : "متوقف"}</span></div></Field>
        </CardContent>
      </Card>

      <AiProductContentAssistant
        facts={aiProductFacts}
        productId={productId}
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

      {/* ── الوحدات والباركود ── */}
      <Card>
        <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2">
          <div>
            <CardTitle className="text-base">الوحدات والباركود والأسعار</CardTitle>
            <p className="text-xs text-muted-foreground mt-0.5">لكل وحدة باركود وسعر مستقل؛ استعمل «تفكيك وتصحيح الوحدات» لتعديل عبوة مستخدمة.</p>
          </div>
          <div className="flex items-center gap-2">
            {!product.data?.isService && !product.data?.isBundle && (
              <Button type="button" variant="secondary" size="sm" onClick={() => setUnitRepairOpen(true)}>
                <Wrench className="me-1.5 size-3.5" />
                تفكيك وتصحيح الوحدات
              </Button>
            )}
            <Button type="button" variant="outline" size="sm" onClick={addUnit}>+ وحدة</Button>
          </div>
        </CardHeader>
        <CardContent className="space-y-3">
          {units.map((u) => {
            const factor = u.isBase ? 1 : parseFloat(u.factor) || 1;
            const uCost = unitCost * factor;
            const code = u.barcode.trim();
            const info = barcodeInfo(code, {
              countInForm: units.filter((x) => x.barcode.trim() === code).length,
              takenInDb: takenInDb.has(code),
            });
            const bcCls =
              info.severity === "blocker" ? "border-[var(--sem-warn)] ring-1 ring-[var(--sem-warn)]"
              : info.severity === "warn"    ? "border-[var(--sem-warn)]"
              : info.severity === "ok"      ? "border-[var(--sem-pos)]/60"
              : info.severity === "info"    ? "border-[var(--sem-info)]/40"
              : "";
            const bcTitle = info.message;
            const bcHelpColor =
              info.severity === "blocker" ? "text-[var(--sem-neg)]"
              : info.severity === "warn"    ? "text-[var(--sem-warn)]"
              : info.severity === "ok"      ? "text-[var(--sem-pos)]"
              : "text-[var(--sem-info)]";
            const symBadgeVariant =
              info.severity === "blocker" ? "destructive"
              : info.severity === "warn"    ? "outline"
              : info.severity === "ok"      ? "default"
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
                    <input type="radio" name="simpleEditBaseUnit" checked={u.isBase} onChange={() => setBaseUnit(u.id)} aria-label="الوحدة الأساس" />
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
                      className={cn("h-8 font-mono text-xs flex-1 min-w-0", bcCls)}
                      dir="ltr"
                      inputMode="numeric"
                      value={u.barcode}
                      onChange={(e) => patchUnit(u.id, { barcode: e.target.value })}
                      placeholder="باركود الوحدة (اختياري)…"
                      title={bcTitle}
                      aria-label="باركود الوحدة"
                      aria-invalid={info.severity === "blocker"}
                      aria-describedby={bcTitle ? `simpleedit-bc-help-${u.id}` : undefined}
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
                    <UnitBarcodeAliases variantId={variantId.current} unitName={u.name} />
                    <UnitPriceHistory
                      variantId={variantId.current}
                      unitName={u.name}
                      variantLabel={finalName || sku}
                    />
                  </div>
                  <MoneyInput ariaLabel="سعر المفرد" className="col-span-4 sm:col-span-2 h-8 text-sm" value={u.retail} onChange={(v) => patchUnit(u.id, { retail: v })} placeholder="مفرد" />
                  <MoneyInput ariaLabel="سعر الجملة" className="col-span-4 sm:col-span-2 h-8 text-sm" value={u.wholesale} onChange={(v) => patchUnit(u.id, { wholesale: v })} placeholder="جملة" />
                  <MoneyInput ariaLabel="سعر المؤسسات والدوائر" className="col-span-4 sm:col-span-2 h-8 text-sm" value={u.government} onChange={(v) => patchUnit(u.id, { government: v })} placeholder="مؤسسات" />
                </div>

                {/* حالة الباركود مرئيّة + مربوطة بـaria-describedby لقارئ الشاشة */}
                {bcTitle && (
                  <p id={`simpleedit-bc-help-${u.id}`} className={cn("text-2xs ps-0.5", bcHelpColor)}>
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
                  {actorCanSeeCost && (
                    <span className="flex items-center gap-1.5">هامش المفرد: <MarginBadge cost={uCost} sell={u.retail} /></span>
                  )}
                </div>
              </div>
            );
          })}
        </CardContent>
      </Card>

      {/* ── التكلفة والضبط ── */}
      <Card>
        <CardHeader><CardTitle className="text-base">التكلفة والضبط</CardTitle></CardHeader>
        <CardContent className="grid grid-cols-2 md:grid-cols-4 gap-4">
          {actorCanSeeCost && (
          <Field
            label={product.data?.isConsignment ? "حصة المودِع (د.ع)" : "سعر التكلفة (د.ع)"}
            required
            hint={product.data?.isConsignment ? "المبلغ المستحقّ للمودِع عند البيع." : "سعر الشراء الموحّد."}
          >
            <MoneyInput
              id="simpleedit-cost"
              ariaLabel={product.data?.isConsignment ? "حصة المودِع" : "سعر التكلفة"}
              value={costPrice}
              onChange={setCostPrice}
              placeholder="150"
              disabled={isCostLocked}
            />
            {isCostLocked && (
              <p className="text-2xs text-[var(--sem-warn)] mt-1 font-medium leading-normal">
                مقفل لوجود رصيد فعلي؛ عدّل التكلفة عبر «إعادة تقييم التكلفة» أو أذون الاستلام.
              </p>
            )}
            {!isCostLocked &&
              hydrated &&
              costPrice.trim() !== String(product.data?.variants[0]?.costPrice ?? "").trim() && (() => {
                const sev = classifySeverity(costPrice, { oldCost: product.data?.variants[0]?.costPrice ?? null });
                const mandatory = sev === "blocker" || sev === "catastrophic";
                return (
                  <div className="mt-1.5 space-y-1.5">
                    <Input
                      aria-label="سبب تعديل التكلفة"
                      value={costChangeReason}
                      onChange={(e) => setCostChangeReason(e.target.value)}
                      placeholder={mandatory ? "سبب تعديل التكلفة الجوهري (الزامي — 10 احرف فاكثر)" : "سبب تعديل التكلفة (للتدقيق)"}
                      className="h-8 text-xs"
                      dir="auto"
                    />
                    {sev === "catastrophic" && !actorIsOwner && (
                      <div className="space-y-1 rounded-md border border-[var(--sem-warn)]/40 bg-[var(--sem-warn-bg)] p-2">
                        <p className="text-2xs font-bold text-[var(--sem-warn)]">تغيير تكلفة كارثي — يتطلب اعتماد مدير ثان مستقل:</p>
                        <Input
                          aria-label="البريد أو اسم المستخدم للمدير المعتمد"
                          value={mgrEmail}
                          onChange={(e) => setMgrEmail(e.target.value)}
                          placeholder="البريد او اسم المستخدم للمدير المعتمد"
                          className="h-7 text-xs"
                          dir="ltr"
                        />
                        <Input
                          type="password"
                          aria-label="كلمة مرور المدير المعتمد"
                          value={mgrPassword}
                          onChange={(e) => setMgrPassword(e.target.value)}
                          placeholder="كلمة مرور المدير المعتمد"
                          className="h-7 text-xs"
                          dir="ltr"
                        />
                      </div>
                    )}
                  </div>
                );
              })()}
            {!isCostLocked && (
              <SimpleEditCostCoach
                costPrice={costPrice}
                baseRetail={units.find((u) => u.isBase)?.retail ?? ""}
                categoryId={categoryId === "" ? null : Number(categoryId)}
                brand={brand}
                productType={productType}
                productId={productId}
                variantId={variantId.current}
                onUseLastPurchase={(cost) => setCostPrice(cost)}
                disabled={isCostLocked}
              />
            )}
          </Field>
          )}
          <Field label="الحد الأدنى" hint="ينبّه عند النزول عنه.">
            <NumberInput value={minStock} onChange={setMinStock} className="text-center" ariaLabel="الحد الأدنى" />
          </Field>
          <Field label="نقطة إعادة الطلب" hint="يقترح الشراء عند بلوغها.">
            <NumberInput value={reorderPoint} onChange={setReorderPoint} className="text-center" ariaLabel="نقطة إعادة الطلب" />
            {(() => {
              const thWarn = checkStockThresholdsSanity(clampInt(minStock), clampInt(reorderPoint))[0];
              return thWarn ? <p className="mt-1 text-2xs text-[var(--sem-warn)]">{thWarn.message}</p> : null;
            })()}
          </Field>
          <Field label="قابل للتخصيص" hint="للأصناف التي يُطبع عليها أو تُخصَّص حسب طلب الزبون.">
            <div className="flex items-center gap-2 h-9">
              <Switch aria-label="قابل للتخصيص" checked={isCustomizable} onCheckedChange={setIsCustomizable} />
              <span className="text-xs text-muted-foreground">{isCustomizable ? "قابل للطباعة أو التخصيص" : "جاهز للبيع المباشر"}</span>
            </div>
          </Field>
          <Field label="الحالة">
            <div className="flex items-center gap-2 h-9">
              <Switch aria-label="حالة تفعيل المنتج" checked={isActive} onCheckedChange={setIsActive} />
              <span className="text-xs text-muted-foreground">{isActive ? "مفعّل" : "معطّل"}</span>
            </div>
          </Field>
          {!product.data?.isService && !product.data?.isBundle && !consignment.isConsignment && (
            <Field
              label="تصنيف الاستخدام المخزني"
              hint={
                preserveNullStockUsage
                  ? "مسموح للبيع المباشر وفي نفس الوقت كخامة في أوامر الشغل والإنتاج."
                  : STOCK_USAGE_DESCRIPTIONS[stockUsage]
              }
            >
              <AppSelect
                value={preserveNullStockUsage ? "__LEGACY_DUAL__" : stockUsage}
                onValueChange={(val) => {
                  if (val === "__LEGACY_DUAL__") {
                    setPreserveNullStockUsage(true);
                    return;
                  }
                  const next = val as StockUsage;
                  setPreserveNullStockUsage(false);
                  setStockUsage(next);
                  if (!isSellableStockUsage(next)) setShowInStore(false);
                }}
                aria-label="تصنيف الاستخدام المخزني"
              >
                {(product.data as { stockUsage?: StockUsage | null } | undefined)?.stockUsage === null && (
                  <option value="__LEGACY_DUAL__">للبيع + كخامة إنتاج (مزدوج)</option>
                )}
                {STOCK_USAGES.map((u) => (
                  <option key={u} value={u}>
                    {STOCK_USAGE_LABELS[u]}
                  </option>
                ))}
              </AppSelect>
              <ProductOpenCommitmentsNotice
                productId={productId}
                savedStockUsage={
                  product.data
                    ? ((product.data as { stockUsage?: StockUsage | null })
                        .stockUsage ?? null)
                    : undefined
                }
                nextStockUsage={preserveNullStockUsage ? null : stockUsage}
              />
            </Field>
          )}
          <Field
            label="النشر في المتجر الإلكتروني"
            hint={
              product.data?.isService || !isSellableStockUsage(!product.data?.isBundle && !consignment.isConsignment ? stockUsage : null)
                ? "غير متاح للخدمات أو الأصناف غير المخصّصة للبيع."
                : showInStore
                  ? "معروض في المتجر عند استيفاء جاهزية السعر والصورة."
                  : "مخفيّ عن المتجر افتراضياً حتى يُفعَّل صراحةً."
            }
          >
            <div className="flex items-center gap-2 h-9">
              <Switch
                aria-label="النشر في المتجر الإلكتروني"
                checked={showInStore && !product.data?.isService && isSellableStockUsage(!product.data?.isBundle && !consignment.isConsignment ? stockUsage : null)}
                onCheckedChange={setShowInStore}
                disabled={Boolean(product.data?.isService) || !isSellableStockUsage(!product.data?.isBundle && !consignment.isConsignment ? stockUsage : null)}
              />
              <span className="text-xs text-muted-foreground">
                {showInStore && !product.data?.isService && isSellableStockUsage(!product.data?.isBundle && !consignment.isConsignment ? stockUsage : null) ? "منشور" : "مخفيّ"}
              </span>
            </div>
          </Field>
          <Field
            label="يُباع بالطلب (قبل التوريد)"
            hint={
              consignment.isConsignment
                ? "غير متاح لبضاعة الأمانة — بيعُ ما لم يُودَع يُنشئ التزاماً كاذباً للمودِع."
                : allowBackorder
                  ? "يُباع ولو كان الرصيد صفراً أو سالباً؛ السالب = عدد الأعمال المُباعة ولم تُورَّد، ويعود صفراً بفاتورة شراء من مورّد أو بإنتاجٍ داخليّ."
                  : "البيع يتوقّف عند نفاد الرصيد (السلوك المعتاد)."
            }
          >
            <div className="flex items-center gap-2 h-9">
              <Switch
                aria-label="يُباع بالطلب قبل التوريد"
                checked={allowBackorder}
                onCheckedChange={setAllowBackorder}
                disabled={consignment.isConsignment}
              />
              <span className="text-xs text-muted-foreground">{allowBackorder ? "مسموح" : "متوقف"}</span>
            </div>
          </Field>
          <Field label="الرصيد الحالي (قراءة فقط)" hint="يُدار عبر الجرد/الحركات.">
            <div className="h-9 flex items-center text-sm tabular-nums">
              <b dir="ltr">{toArabicDigits(totalStock)}</b>
              <span className="text-muted-foreground ms-1">{baseUnitName} (كل الفروع)</span>
            </div>
          </Field>
          {branches.length > 1 && (
            <div className="col-span-2 md:col-span-4 flex flex-wrap gap-x-5 gap-y-1 text-xs text-muted-foreground border-t pt-3">
              {branches.map((b) => (
                <span key={b.id}>{b.name}: <b className="text-foreground" dir="ltr">{toArabicDigits(currentStock[b.id] || 0)}</b></span>
              ))}
            </div>
          )}
        </CardContent>
      </Card>

      <ProductMediaContentSection
        productId={productId}
        description={description}
        onDescriptionChange={setDescription}
        images={images}
        onImagesChange={setImages}
        productExists
      />

      {isCustomizable && (
        <ProductCustomizationTemplateEditor
          productId={productId}
          enabled={isCustomizable}
          onDirtyChange={(d) => setSubDirty((prev) => (prev.customization === d ? prev : { ...prev, customization: d }))}
        />
      )}
      <ProductRelatedProductsEditor
        productId={productId}
        onDirtyChange={(d) => setSubDirty((prev) => (prev.related === d ? prev : { ...prev, related: d }))}
      />

      <ProductRecipeSection
        productId={productId}
        isService={Boolean(product.data?.isService)}
        sellingPrice={units.find((u) => u.isBase)?.retail}
        wholesalePrice={units.find((u) => u.isBase)?.wholesale}
      />

      {/* م٦ ق٨ — السجلّ والاستعادة: بعد استعادةٍ ناجحة نُعيد التعبئة من الخادم (كما بعد الحفظ). */}
      <ProductVersionHistory
        productId={productId}
        onRestored={() => {
          baseline.current = null;
          setHydrated(false);
        }}
      />
      <UnitSplitAndRepairDialog
        open={unitRepairOpen}
        onOpenChange={setUnitRepairOpen}
        productId={productId}
        productName={finalName || product.data?.name || "الصنف"}
        singleVariantId={variantId.current}
        units={units}
        onApplied={() => {
          baseline.current = null;
          setHydrated(false);
        }}
      />
       </fieldset>
      </RecordForm>
      </ProductRecipeSaveContext.Provider>
    </div>
  );
}
