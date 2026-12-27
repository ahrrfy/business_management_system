import { useCatalogPeopleOperationAccess } from "@/lib/catalogPeopleOperationAccess";
import { useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { Link, useLocation } from "wouter";
import { AlertCircle, Images, ListPlus, Package, Plus, Search, X } from "lucide-react";
import { AppSelect } from "@/components/ui/AppSelect";
import { Button } from "@/components/ui/button";
import { RecordForm } from "@/components/form/RecordForm";
import {
  PostSaveProductBanner,
  type PostSaveProductSummary,
} from "@/components/product/PostSaveProductBanner";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { MoneyInput } from "@/components/form/MoneyInput";
import { Field, MarginBadge, ScanButton } from "@/components/product/variantBits";
import { BarcodePdfButton } from "@/components/product/BarcodePdfButton";
import { trpc } from "@/lib/trpc";
import { useDebouncedValue } from "@/hooks/useDebouncedValue";
import { barcodeInfo, genEan13 } from "@/lib/variants";
import { cn } from "@/lib/utils";
import { categoryOptionElements } from "@/lib/categoryTree";
import { UnifiedSearchInput } from "@/components/search/UnifiedSearchInput";

/**
 * BundleForm — إنشاء «بكج (باندل)»: منتج مركّب من عدّة منتجات بسيطة يُباع كوحدة بباركود وسعر مستقل.
 *
 * القواعد الاحترازية (يفرضها الخادم أيضاً — bundleService + createProduct):
 *  1. متغيّر واحد + وحدة أساس واحدة (البكج بلا ألوان/قياسات ولا وحدات مركّبة كالكرتون).
 *  2. المكوّنات منتجات بسيطة (لا بكج داخل بكج، ولا خدمة كمكوّن).
 *  3. الكميّة صحيحة موجبة (>0) بالوحدة الأساس.
 *  4. البكج بلا مخزون افتتاحي/رصيد ذاتي — مخزونه = مخزون مكوّناته الحيّ.
 *
 * التكلفة تُحسب لحظياً في الواجهة (معاينة) وفي الخادم لحظة البيع من WAVG المكوّنات.
 * السعر يضعه المدير بيده — يُنصَح ≤ Σ(أسعار المكوّنات المفردة) لتحفيز الشراء الجماعي.
 */
type ComponentPick = {
  componentVariantId: number;
  componentBaseQuantity: number;
  // للعرض فقط — لا يُرسَل للخادم
  productName: string;
  sku: string;
  unitCost: string;
};

export default function BundleForm() {
  const { can } = useCatalogPeopleOperationAccess();
  const [, navigate] = useLocation();
  const utils = trpc.useUtils();
  const me = trpc.auth.me.useQuery();
  const categoriesQ = trpc.catalog.categories.useQuery(undefined, { enabled: can("catalog.categories") });

  // ── بيانات المنتج ──
  const [name, setName] = useState("");
  const [productType, setProductType] = useState("");
  const [brand, setBrand] = useState("");
  const [modelName, setModelName] = useState("");
  const [description, setDescription] = useState("");
  const [categoryId, setCategoryId] = useState<number | "">("");

  // ── الباركود + السعر ──
  const [barcode, setBarcode] = useState("");
  const [unitName, setUnitName] = useState("قطعة");
  const [retail, setRetail] = useState("");
  const [wholesale, setWholesale] = useState("");
  const [government, setGovernment] = useState("");
  const [isActive, setIsActive] = useState(true);

  // ── مكوّنات البكج ──
  const [components, setComponents] = useState<ComponentPick[]>([]);
  const [picker, setPicker] = useState("");
  const [pickerCategoryId, setPickerCategoryId] = useState<number | "">("");
  const [flash, setFlash] = useState<"" | "ok" | "err">("");
  const pickerInputRef = useRef<HTMLInputElement>(null);
  const [bulkOpen, setBulkOpen] = useState(false);
  // نخزّن بيانات الصفّ كاملةً لا معرّفاته فقط — كي يعبر التحديد تغييرات الفلترة/البحث
  // في الحوار (الاختيار في نتيجة سابقة لا يُفقد عند تبديل الفئة أو الكتابة).
  type BulkPick = { variantId: number; productName: string; sku: string | null; costPrice: string };
  const [bulkSelected, setBulkSelected] = useState<Map<number, BulkPick>>(new Map());
  const [bulkPicker, setBulkPicker] = useState("");
  const [bulkCategoryId, setBulkCategoryId] = useState<number | "">("");
  const [error, setError] = useState("");
  const [clientRequestId, setClientRequestId] = useState(() => crypto.randomUUID());
  const [autoSkuSuffix, setAutoSkuSuffix] = useState(() => Math.random().toString(36).slice(2, 6).toUpperCase());
  const [lastSaved, setLastSaved] = useState<PostSaveProductSummary | null>(null);
  const formSignature = JSON.stringify({
    name,
    productType,
    brand,
    modelName,
    description,
    categoryId,
    barcode,
    unitName,
    retail,
    wholesale,
    government,
    isActive,
    components: components.map((c) => ({
      id: c.componentVariantId,
      qty: c.componentBaseQuantity,
    })),
  });
  const [initialSig] = useState(formSignature);
  const [savedSig, setSavedSig] = useState<string | null>(null);
  const isDirty = formSignature !== (savedSig ?? initialSig);
  const [leaveTo, setLeaveTo] = useState<string | null>(null);
  useEffect(() => {
    if (leaveTo && !isDirty) navigate(leaveTo);
  }, [leaveTo, isDirty, navigate]);

  const branchId = me.data?.branchId ?? 1;

  // ── تركيب الاسم ──
  const composedName = useMemo(
    () => [productType, brand, modelName].map((s) => s.trim()).filter(Boolean).join(" "),
    [productType, brand, modelName]
  );
  const finalName = name.trim() || composedName;

  // ── فحص الباركود ──
  const code = barcode.trim();
  const debouncedCode = useDebouncedValue(code, 450);
  const checkQ = trpc.catalog.checkBarcodes.useQuery(
    { codes: [debouncedCode] },
    { enabled: can("catalog.checkBarcodes") && (debouncedCode.length > 0), staleTime: 10_000 }
  );
  const taken = useMemo(() => (checkQ.data ?? []).find((r) => r.code === code), [checkQ.data, code]);
  const bcInfo = barcodeInfo(code, { countInForm: 1, takenInDb: !!taken });

  // ── بحث المكوّنات المؤهّلة (نصّ + فئة، مباشرة على الشاشة) ──
  const pickerDeb = useDebouncedValue(picker, 300);
  const hasQuery = pickerDeb.trim().length >= 2;
  const hasCategory = pickerCategoryId !== "";
  const searchQ = trpc.bundles.searchComponents.useQuery(
    {
      q: hasQuery ? pickerDeb : undefined,
      categoryId: hasCategory ? Number(pickerCategoryId) : undefined,
      limit: 30,
    },
    { enabled: can("bundles.searchComponents") && (hasQuery || hasCategory), staleTime: 5_000 }
  );

  // ── بحث موازٍ داخل حوار «إضافة متعدّدة» ──
  const bulkPickerDeb = useDebouncedValue(bulkPicker, 300);
  const bulkHasQuery = bulkPickerDeb.trim().length >= 2;
  const bulkHasCategory = bulkCategoryId !== "";
  const bulkSearchQ = trpc.bundles.searchComponents.useQuery(
    {
      q: bulkHasQuery ? bulkPickerDeb : undefined,
      categoryId: bulkHasCategory ? Number(bulkCategoryId) : undefined,
      limit: 50,
    },
    { enabled: can("bundles.searchComponents") && (bulkOpen && (bulkHasQuery || bulkHasCategory)), staleTime: 5_000 }
  );

  // مؤقّت الوميض المُشترَك — يُلغى قبل جدولة جديدة كي لا يُطفئ مسحٌ سابقٌ وميض مسحٍ لاحق.
  const flashTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  function showFlash(kind: "ok" | "err") {
    if (flashTimerRef.current) clearTimeout(flashTimerRef.current);
    setFlash(kind);
    flashTimerRef.current = setTimeout(() => {
      setFlash("");
      flashTimerRef.current = null;
    }, kind === "ok" ? 700 : 900);
  }

  const [busy, setBusy] = useState(false);
  /** استرجاع مكوّن بالباركود؛ NOT_FOUND وحده يسمح لـEnter اليدويّ بالرجوع إلى بحث الاسم. */
  async function lookupByBarcode(
    code: string,
    options: { quietNotFound?: boolean } = {},
  ): Promise<"ADDED" | "NOT_FOUND" | "FAILED"> {
    if (busy) return "FAILED";
    setBusy(true);
    setError("");
    try {
      const res = await utils.bundles.lookupComponentByBarcode.fetch({ barcode: code });
      if (!res.item) {
        if (!options.quietNotFound) {
          setError(`لا يوجد منتج مؤهّل بالباركود «${code}» (قد يكون بكجاً/خدمة/غير نشط).`);
          showFlash("err");
        }
        return "NOT_FOUND";
      }
      // تكرار = فشل UX (لا وميض أخضر متضارب مع رسالة الخطأ).
      if (components.some((c) => c.componentVariantId === res.item!.variantId)) {
        setError(`المكوّن «${res.item.productName}» مضاف مسبقاً — زد كميّته بدل تكرار السطر.`);
        showFlash("err");
        return "FAILED";
      }
      const initialBaseQty = Math.max(1, Math.round(Number(res.item.conversionFactor) || 1));
      addComponent(res.item.variantId, res.item.productName, res.item.sku ?? "", res.item.costPrice, initialBaseQty);
      setPicker("");
      showFlash("ok");
      pickerInputRef.current?.focus();
      return "ADDED";
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : "تعذّر البحث عن الباركود.";
      setError(msg);
      showFlash("err");
      return "FAILED";
    } finally {
      setBusy(false);
    }
  }
  /** مسح أو إدخال (Enter) على الحقل الذكيّ:
   *  - يجرّب أولاً هوية الباركود الحرفية؛ باركود المورد قد يكون Code39/128 أبجديّاً أو يحوي مسافات.
   *  - عند NOT_FOUND فقط يرجع إلى نتيجة بحث الاسم/SKU المستقرّة. */
  async function handleSmartSubmit(val?: string) {
    const v = (val ?? picker).trim();
    if (!v) return;
    const barcodeResult = await lookupByBarcode(v, { quietNotFound: true });
    if (barcodeResult !== "NOT_FOUND") return;
    const settled = (hasQuery || hasCategory) && pickerDeb.trim() === v && !searchQ.isFetching;
    if (!settled || searchRows.length === 0) {
      setError(`لا يوجد منتج مؤهّل بالباركود أو البحث «${v}».`);
      showFlash("err");
      return;
    }
    const first = searchRows[0];
    if (components.some((c) => c.componentVariantId === first.variantId)) return;
    addComponent(first.variantId, first.productName, first.sku ?? "", first.costPrice);
    setPicker("");
    showFlash("ok");
  }

  // ── حساب التكلفة اللحظية (Σ تكاليف مكوّنات × كمياتها) ──
  const computedCost = useMemo(() => {
    let total = 0;
    for (const c of components) {
      total += (parseFloat(c.unitCost) || 0) * c.componentBaseQuantity;
    }
    return total;
  }, [components]);

  // ── مجموع أسعار المكوّنات مفردةً (للمقارنة مع سعر البكج) ──
  const searchRows = useMemo(() => searchQ.data?.items ?? [], [searchQ.data]);
  const _branchIdUnused = branchId; // reserved for future branch-scoped previews

  function addComponent(
    variantId: number,
    productName: string,
    sku: string,
    cost: string,
    initialBaseQty = 1,
  ) {
    if (components.some((c) => c.componentVariantId === variantId)) {
      setError(`المكوّن «${productName}» مضاف مسبقاً — زد كميّته بدل تكرار السطر.`);
      return;
    }
    setComponents((prev) => [
      ...prev,
      {
        componentVariantId: variantId,
        componentBaseQuantity: Math.max(1, Math.trunc(initialBaseQty)),
        productName,
        sku,
        unitCost: cost,
      },
    ]);
    setPicker("");
    setError("");
  }

  function updateQty(variantId: number, qty: number) {
    setComponents((prev) =>
      prev.map((c) =>
        c.componentVariantId === variantId ? { ...c, componentBaseQuantity: Math.max(1, Math.trunc(qty)) } : c
      )
    );
  }

  function removeComponent(variantId: number) {
    setComponents((prev) => prev.filter((c) => c.componentVariantId !== variantId));
  }

  const create = trpc.catalog.createProduct.useMutation();

  function validate(): string | null {
    if (!finalName) return "اسم البكج مطلوب.";
    if (!unitName.trim()) return "اسم الوحدة مطلوب (عادةً «قطعة»).";
    if (!retail.trim() && !wholesale.trim() && !government.trim()) return "حدّد سعر بيع واحداً على الأقل.";
    if (!components.length) return "أضف مكوّناً واحداً على الأقل للبكج.";
    if (components.some((c) => c.componentBaseQuantity <= 0)) return "كل كميّة يجب أن تكون صحيحة موجبة.";
    return null;
  }

  async function submitBundle(): Promise<{ res: unknown; usedSku: string }> {
    if (!can("catalog.createProduct")) throw new Error("العملية غير مفوضة لحسابك");
    setError("");
    const err = validate();
    if (err) {
      setError(err);
      throw new Error(err);
    }
    if (code) {
      let hit: Array<{ code: string; takenBy: string }> = [];
      try {
        hit = await utils.catalog.checkBarcodes.fetch({ codes: [code] });
      } catch {
        // لا نمنع الحفظ — قيد UNIQUE في DB الحارس الأخير.
      }
      if (hit.length) {
        const msg = `الباركود ${hit[0].code} مُستخدَم في «${hit[0].takenBy}». غيّره قبل الحفظ.`;
        setError(msg);
        throw new Error(msg);
      }
    }
    const prices = [
      ...(retail.trim() ? [{ priceTier: "RETAIL" as const, price: retail.trim() }] : []),
      ...(wholesale.trim() ? [{ priceTier: "WHOLESALE" as const, price: wholesale.trim() }] : []),
      ...(government.trim() ? [{ priceTier: "GOVERNMENT" as const, price: government.trim() }] : []),
    ];
    // SKU مولَّد تلقائياً — البكج نادراً ما يحتاج SKU يدوي.
    const slug = finalName.toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 12);
    const suffix = autoSkuSuffix;
    const usedSku = slug ? `BDL-${slug}-${suffix}` : `BDL-${suffix}`;
    const submitted = formSignature;

    const res = await create.mutateAsync({
      clientRequestId,
      name: finalName,
      productType: productType.trim() || null,
      brand: brand.trim() || null,
      modelName: modelName.trim() || null,
      description: description.trim() || null,
      categoryId: categoryId === "" ? undefined : Number(categoryId),
      isBundle: true,
      showInStore: false,
      // costPrice على متغيّر البكج غير مستعمَل عملياً (تُحسب لحظياً من المكوّنات) — نضع "0".
      variants: [
        {
          sku: usedSku,
          costPrice: "0",
          isActive,
          units: [
            {
              unitName: unitName.trim(),
              conversionFactor: "1",
              barcode: code || undefined,
              isBaseUnit: true,
              prices,
            },
          ],
        },
      ],
      bundleComponents: components.map((c, idx) => ({
        componentVariantId: c.componentVariantId,
        componentBaseQuantity: c.componentBaseQuantity,
        sortOrder: idx,
      })),
    });
    setClientRequestId(crypto.randomUUID());
    setAutoSkuSuffix(Math.random().toString(36).slice(2, 6).toUpperCase());
    setSavedSig(submitted);
    await Promise.all([utils.catalog.posList.invalidate(), utils.catalog.adminList.invalidate()]);
    return { res, usedSku };
  }

  async function save(): Promise<unknown> {
    const { res } = await submitBundle();
    setLeaveTo("/products");
    return res;
  }

  async function saveAndNew(): Promise<unknown> {
    const savedName = finalName;
    const { res, usedSku } = await submitBundle();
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
      });
    }
    setName("");
    setProductType("");
    setBrand("");
    setModelName("");
    setDescription("");
    setCategoryId("");
    setBarcode("");
    setUnitName("قطعة");
    setRetail("");
    setWholesale("");
    setGovernment("");
    setIsActive(true);
    setComponents([]);
    setSavedSig(initialSig);
    return res;
  }

  const validationReason = validate();

  return (
    <div className="space-y-4">
      <PostSaveProductBanner saved={lastSaved} onDismiss={() => setLastSaved(null)} />
      <RecordForm
        mode="create"
        isDirty={isDirty}
        blockedBy={
          !can("catalog.createProduct")
            ? ["العملية غير مفوضة لحسابك"]
            : validationReason
              ? [validationReason]
              : []
        }
        isPending={create.isPending}
        onSave={save}
        onSaveAndNew={saveAndNew}
        onCancel={() => navigate("/products")}
        saveLabel="حفظ البكج"
        savedMessage="تم حفظ البكج"
        barHint={
          <>
            سيُحفظ بكج واحد من <b className="text-foreground" dir="ltr">{components.length}</b> مكوّن.
          </>
        }
      >
      {/* ── بيانات البكج ── */}
      <Card>
        <CardHeader>
          <CardTitle className="text-base flex items-center gap-2">
            <Package aria-hidden className="size-4" /> بيانات البكج
          </CardTitle>
          <p className="text-xs text-muted-foreground mt-1">
            بكجٌ (باندل): منتج مركّب من عدّة منتجات يُباع كوحدة بباركود وسعر مستقلّ. تُحسب تكلفته لحظة البيع من مكوّناته.
          </p>
        </CardHeader>
        <CardContent className="grid grid-cols-1 md:grid-cols-3 gap-4">
          <Field
            label="اسم البكج"
            required
            hint="مثال: «طقم مدرسي أساسي» أو «هدية تخرّج فاخرة»."
            className="md:col-span-3"
          >
            <div className="flex items-center gap-2">
              <Input aria-label="اسم البكج" value={name} onChange={(e) => setName(e.target.value)} placeholder="اسم البكج الكامل" dir="auto" />
              {composedName && composedName !== name.trim() && (
                <Button type="button" variant="outline" size="sm" className="shrink-0 whitespace-nowrap" onClick={() => setName(composedName)}>
                  ↻ تركيب من الحقول
                </Button>
              )}
            </div>
          </Field>
          <Field label="النوع (اختياري)" hint="حقل وصفي.">
            <Input aria-label="النوع" value={productType} onChange={(e) => setProductType(e.target.value)} placeholder="طقم مدرسي" />
          </Field>
          <Field label="الماركة (اختياري)">
            <Input aria-label="الماركة" value={brand} onChange={(e) => setBrand(e.target.value)} placeholder="…" />
          </Field>
          <Field label="الموديل (اختياري)">
            <Input aria-label="الموديل" value={modelName} onChange={(e) => setModelName(e.target.value)} placeholder="…" />
          </Field>
          <Field label="الفئة" className="md:col-span-2">
            <AppSelect
              value={String(categoryId)}
              onValueChange={(val) => setCategoryId(val === "" ? "" : Number(val))}
              aria-label="الفئة"
            >
              <option value="">— بلا فئة —</option>
              {categoryOptionElements(categoriesQ.data ?? [])}
            </AppSelect>
          </Field>
          <Field label="التفعيل">
            <div className="flex items-center gap-2 h-9">
              <Switch aria-label="تفعيل البكج" checked={isActive} onCheckedChange={setIsActive} />
              <span className="text-xs text-muted-foreground">{isActive ? "نشط" : "معطّل"}</span>
            </div>
          </Field>
          <Field label="الوصف (اختياري)" className="md:col-span-3">
            <Textarea aria-label="الوصف" value={description} onChange={(e) => setDescription(e.target.value)} rows={2} />
          </Field>
        </CardContent>
      </Card>

      {/* ── مكوّنات البكج ── */}
      <Card>
        <CardHeader>
          <CardTitle className="text-base">مكوّنات البكج</CardTitle>
          <p className="text-xs text-muted-foreground mt-1">
            امسح باركود المنتج أو ابحث بالاسم أو رمز الصنف، أو استعمل «إضافة متعدّدة».
          </p>
        </CardHeader>
        <CardContent className="space-y-3">
          {/* — الحقل الذكيّ الموحّد (باركود + نصّ) + فئة + إضافة متعدّدة — */}
          <div className="rounded-md border bg-muted/20 p-3 space-y-2">
            <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
              <div className="relative w-full min-w-0 flex-1 sm:min-w-72">
                <UnifiedSearchInput
                  ref={pickerInputRef}
                  value={picker}
                  onChange={setPicker}
                  onSubmit={handleSmartSubmit}
                  onScan={(code: string) => { void lookupByBarcode(code); }}
                  placeholder="ابحث بالباركود أو باسم المنتج…"
                  barcode={true}
                  debounceMs={200}
                  className={cn(
                    "w-full",
                    flash === "ok" && "border-[var(--sem-pos)] ring-1 ring-[var(--sem-pos)]",
                    flash === "err" && "border-[var(--sem-neg)] ring-1 ring-[var(--sem-neg)]",
                  )}
                  aria-label="بحث ذكيّ للمكوّن (باركود أو نصّ)"
                />
              </div>
              <AppSelect
                className="h-9 w-full min-w-[130px] sm:w-auto"
                value={String(pickerCategoryId)}
                onValueChange={(val) => setPickerCategoryId(val === "" ? "" : Number(val))}
                aria-label="فلترة بالفئة"
              >
                <option value="">— كل الفئات —</option>
                {categoryOptionElements(categoriesQ.data ?? [])}
              </AppSelect>
              <Button
                type="button"
                variant="outline"
                onClick={() => { setBulkOpen(true); setBulkSelected(new Map()); setBulkPicker(""); setBulkCategoryId(""); }}
                aria-label="إضافة عدّة مكوّنات دفعةً"
                title="اختر عدّة منتجات دفعةً واحدة (كالفواتير المتقدّمة)"
                className="w-full sm:w-auto"
              >
                <ListPlus aria-hidden className="size-4 me-1" /> إضافة متعدّدة
              </Button>
            </div>

            {(hasQuery || hasCategory) ? (
              <div className="max-h-64 overflow-auto rounded-md border bg-popover">
                {searchQ.isFetching ? (
                  <div className="px-3 py-6 text-center text-xs text-muted-foreground">جارٍ البحث…</div>
                ) : searchRows.length === 0 ? (
                  <div className="px-3 py-6 text-center text-xs text-muted-foreground">
                    لا نتائج — جرّب فئة أخرى أو نصّاً مختلفاً، أو امسح الباركود مباشرةً.
                  </div>
                ) : (
                  <ul>
                    {searchRows.map((r) => {
                      const already = components.some((c) => c.componentVariantId === r.variantId);
                      return (
                        <li key={r.variantId}>
                          <button
                            type="button"
                            disabled={already}
                            onClick={() => {
                              addComponent(r.variantId, r.productName, r.sku ?? "", r.costPrice);
                              setPicker("");
                              showFlash("ok");
                              pickerInputRef.current?.focus();
                            }}
                            className={cn(
                              "w-full text-right px-3 py-2 text-sm flex items-center justify-between gap-2 border-b last:border-b-0",
                              already ? "opacity-50 cursor-not-allowed" : "hover:bg-accent focus:bg-accent",
                            )}
                          >
                            <span className="flex items-center gap-2 truncate">
                              {!already && <Plus aria-hidden className="size-3.5 shrink-0" />}
                              <span className="truncate">{r.productName}</span>
                              {already && <span className="text-xs text-[var(--sem-pos)] shrink-0">مُضاف</span>}
                            </span>
                            <span className="text-xs text-muted-foreground shrink-0 font-mono">{r.sku}</span>
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </div>
            ) : (
              <div className="text-xs text-muted-foreground text-center py-1">
                امسح باركوداً، أو اكتب اسماً أو رمز صنف، أو اختر فئة ثم اضغط Enter.
              </div>
            )}
          </div>

          {components.length === 0 && (
            <div className="text-center text-sm text-muted-foreground py-8 border rounded-md">
              لا مكوّنات بعد — استعمل الحقل أعلاه (باركود، اسم، أو فئة).
            </div>
          )}

          {components.length > 0 && (
            <div className="overflow-x-auto rounded-md border">
              <table className="w-full text-sm">
                <thead className="bg-muted/50 text-xs text-muted-foreground">
                  <tr>
                    <th className="px-3 py-2 text-right font-medium">المكوّن</th>
                    <th className="px-3 py-2 text-right font-medium whitespace-nowrap">رمز الصنف</th>
                    <th className="px-3 py-2 text-right font-medium">التكلفة (لكل قطعة)</th>
                    <th className="px-3 py-2 text-right font-medium">الكميّة</th>
                    <th className="px-3 py-2 text-right font-medium">المجموع</th>
                    <th className="px-3 py-2"><span className="sr-only">إجراءات</span></th>
                  </tr>
                </thead>
                <tbody>
                  {components.map((c) => {
                    const lineTotal = (parseFloat(c.unitCost) || 0) * c.componentBaseQuantity;
                    return (
                      <tr key={c.componentVariantId} className="border-t">
                        <td className="px-3 py-2">{c.productName}</td>
                        <td className="px-3 py-2 text-xs text-muted-foreground">{c.sku}</td>
                        <td className="px-3 py-2">{Number(c.unitCost).toLocaleString("en-US")}</td>
                        <td className="px-3 py-2">
                          <Input
                            type="number"
                            min={1}
                            step={1}
                            aria-label={`كمية المكوّن ${c.sku || c.componentVariantId}`}
                            value={c.componentBaseQuantity}
                            onChange={(e) => updateQty(c.componentVariantId, parseInt(e.target.value || "1", 10))}
                            className="w-20"
                          />
                        </td>
                        <td className="px-3 py-2 font-medium">{lineTotal.toLocaleString("en-US")}</td>
                        <td className="px-3 py-2 text-left">
                          <Button variant="ghost" size="icon" onClick={() => removeComponent(c.componentVariantId)} aria-label="حذف">
                            <X className="size-4" />
                          </Button>
                        </td>
                      </tr>
                    );
                  })}
                  <tr className="border-t bg-muted/30 font-medium">
                    <td colSpan={4} className="px-3 py-2">التكلفة المحسوبة للبكج</td>
                    <td className="px-3 py-2">{computedCost.toLocaleString("en-US")}</td>
                    <td></td>
                  </tr>
                </tbody>
              </table>
            </div>
          )}
        </CardContent>
      </Card>

      {/* ── الباركود والتسعير ── */}
      <Card>
        <CardHeader>
          <CardTitle className="text-base">الباركود والتسعير</CardTitle>
        </CardHeader>
        <CardContent className="grid grid-cols-1 md:grid-cols-4 gap-4">
          <Field label="الوحدة">
            <Input aria-label="الوحدة" value={unitName} onChange={(e) => setUnitName(e.target.value)} placeholder="قطعة" />
          </Field>
          <Field label="الباركود" hint="امسحه بالقارئ أو اكتبه، أو ولّد EAN-13.">
            <div className="flex items-center gap-2">
              <Input
                aria-label="باركود البكج"
                value={barcode}
                onChange={(e) => setBarcode(e.target.value.slice(0, 64))}
                inputMode="text"
                dir="ltr"
                placeholder="EAN-13 أو Code128"
                className={cn(
                  bcInfo.state === "takenInDb"
                    ? "border-[var(--sem-warn)] ring-1 ring-[var(--sem-warn)]"
                    : bcInfo.state === "invalid"
                      ? "border-[var(--sem-warn)]"
                      : bcInfo.state === "valid"
                        ? "border-[var(--sem-pos)]/60"
                        : ""
                )}
              />
              <ScanButton onClick={() => setBarcode(genEan13())} />
              <BarcodePdfButton
                barcode={barcode}
                productName={finalName}
                unitName="بكج"
                retailPrice={retail}
                brand={brand}
              />
            </div>
            {taken && (
              <div className="mt-1 text-xs text-[var(--sem-warn)]">مُستخدَم في «{taken.takenBy}» — غيّره.</div>
            )}
            {!taken && bcInfo.message && (
              <div className="mt-1 text-xs text-muted-foreground">{bcInfo.message}</div>
            )}
          </Field>
          <Field label="سعر المفرد" required hint="سعر البيع الرئيسي للبكج.">
            <MoneyInput ariaLabel="سعر المفرد" value={retail} onChange={setRetail} placeholder="0" />
          </Field>
          <Field label="سعر الجملة">
            <MoneyInput ariaLabel="سعر الجملة" value={wholesale} onChange={setWholesale} placeholder="0" />
          </Field>
          <Field label="سعر الحكومي">
            <MoneyInput ariaLabel="سعر الحكومي" value={government} onChange={setGovernment} placeholder="0" />
          </Field>
          <Field label="هامش الربح (على المفرد)" className="md:col-span-3">
            <div className="flex items-center gap-2 h-9">
              <MarginBadge cost={computedCost} sell={parseFloat(retail) || 0} />
              <span className="text-xs text-muted-foreground">
                التكلفة تحدَّث تلقائياً من مكوّنات البكج ({computedCost.toLocaleString("en-US")} د.ع).
              </span>
            </div>
          </Field>
        </CardContent>
      </Card>

      {/* الصور لا تُنشَر من كاتب الكتالوج؛ البكج يُحفَظ أولاً ثم تُنشأ له مهمة Studio. */}
      <Card>
        <CardHeader>
          <CardTitle className="text-base">صور البكج</CardTitle>
        </CardHeader>
        <CardContent className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <p className="text-sm text-muted-foreground">احفظ البكج أولاً، ثم أضف صورته عبر مهمة مراجعة في استوديو صور المنتجات.</p>
          <Button asChild type="button" variant="outline" className="w-full shrink-0 sm:w-auto">
            <Link href="/catalog/image-studio"><Images aria-hidden className="size-4" /> فتح استوديو الصور</Link>
          </Button>
        </CardContent>
      </Card>

      {error && (
        <div
          role="alert"
          aria-live="assertive"
          className="rounded-md border border-[var(--sem-neg)]/40 bg-[var(--sem-neg-bg)] p-3 text-sm flex items-start gap-2"
        >
          <AlertCircle className="size-4 mt-0.5 shrink-0 text-[var(--sem-neg)]" />
          <div>{error}</div>
        </div>
      )}

      </RecordForm>

      {/* ── حوار «إضافة متعدّدة»: اختر عدّة منتجات دفعةً بمربّعات اختيار ── */}
      <Dialog open={bulkOpen} onOpenChange={setBulkOpen}>
        <DialogContent className="sm:max-w-2xl">
          <DialogHeader>
            <DialogTitle className="text-base flex items-center gap-2">
              <ListPlus aria-hidden className="size-4" /> إضافة عدّة مكوّنات دفعةً
            </DialogTitle>
            <p className="text-xs text-muted-foreground">
              علِّم كلّ منتج تريده — يُضاف بكميّة ١ ويمكنك تعديلها لاحقاً في الجدول. المكوّنات المُضافة سلفاً معطَّلة.
            </p>
          </DialogHeader>
          <div className="space-y-2">
            <div className="grid grid-cols-1 sm:grid-cols-[1fr_180px] gap-2">
              <UnifiedSearchInput
                value={bulkPicker}
                onChange={setBulkPicker}
                onSubmit={() => {
                  const items = bulkSearchQ.data?.items ?? [];
                  const first = items.find((r) =>
                    !components.some((c) => c.componentVariantId === r.variantId) &&
                    !bulkSelected.has(r.variantId),
                  );
                  if (first) {
                    setBulkSelected((prev) => {
                      const next = new Map(prev);
                      next.set(first.variantId, {
                        variantId: first.variantId,
                        productName: first.productName,
                        sku: first.sku,
                        costPrice: first.costPrice,
                      });
                      return next;
                    });
                  }
                }}
                placeholder="اكتب حرفَين أو أكثر للبحث…"
                aria-label="بحث في الحوار"
                autoFocus
                debounceMs={200}
              />
              <AppSelect
                className="h-9"
                value={String(bulkCategoryId)}
                onValueChange={(val) => setBulkCategoryId(val === "" ? "" : Number(val))}
                aria-label="فلترة بالفئة"
              >
                <option value="">— كل الفئات —</option>
                {categoryOptionElements(categoriesQ.data ?? [])}
              </AppSelect>
            </div>
            <div className="max-h-80 overflow-auto rounded-md border bg-popover">
              {!(bulkHasQuery || bulkHasCategory) ? (
                <div className="px-3 py-8 text-center text-xs text-muted-foreground">
                  اختر فئة أو ابدأ الكتابة لعرض المنتجات القابلة للاختيار.
                </div>
              ) : bulkSearchQ.isFetching ? (
                <div className="px-3 py-8 text-center text-xs text-muted-foreground">جارٍ البحث…</div>
              ) : (bulkSearchQ.data?.items.length ?? 0) === 0 ? (
                <div className="px-3 py-8 text-center text-xs text-muted-foreground">لا نتائج مطابقة.</div>
              ) : (
                <ul>
                  {(bulkSearchQ.data?.items ?? []).map((r) => {
                    const already = components.some((c) => c.componentVariantId === r.variantId);
                    const checked = bulkSelected.has(r.variantId);
                    return (
                      <li key={r.variantId} className={cn("border-b last:border-b-0", already && "opacity-50")}>
                        <label className={cn(
                          "flex items-center gap-3 px-3 py-2 text-sm cursor-pointer hover:bg-accent",
                          already && "cursor-not-allowed",
                        )}>
                          <Checkbox
                            checked={checked}
                            disabled={already}
                            onCheckedChange={(v) => {
                              setBulkSelected((prev) => {
                                const next = new Map(prev);
                                if (v) {
                                  next.set(r.variantId, {
                                    variantId: r.variantId,
                                    productName: r.productName,
                                    sku: r.sku,
                                    costPrice: r.costPrice,
                                  });
                                } else {
                                  next.delete(r.variantId);
                                }
                                return next;
                              });
                            }}
                          />
                          <span className="flex-1 flex items-center justify-between gap-2 truncate">
                            <span className="truncate">{r.productName}</span>
                            <span className="text-xs text-muted-foreground shrink-0 font-mono">{r.sku}</span>
                          </span>
                          {already && <span className="text-xs text-[var(--sem-pos)] shrink-0">مُضاف مسبقاً</span>}
                        </label>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
            <div className="text-xs text-muted-foreground" aria-live="polite">
              محدَّد: <b className="text-foreground">{bulkSelected.size}</b>
            </div>
          </div>
          <DialogFooter className="gap-2">
            <Button variant="outline" onClick={() => setBulkOpen(false)}>إلغاء</Button>
            <Button
              disabled={bulkSelected.size === 0}
              onClick={() => {
                // نمرّ على المحدَّد المخزَّن كاملاً — لا على النتائج المفلترة حالياً — كي لا تُفقَد
                // خيارات المستخدم من فلترات سابقة عند تبديل الفئة/الكتابة قبل الحفظ.
                let added = 0;
                for (const r of Array.from(bulkSelected.values())) {
                  if (components.some((c) => c.componentVariantId === r.variantId)) continue;
                  addComponent(r.variantId, r.productName, r.sku ?? "", r.costPrice);
                  added++;
                }
                setBulkOpen(false);
                setBulkSelected(new Map());
                if (added > 0) {
                  setFlash("ok");
                  setTimeout(() => setFlash(""), 700);
                }
              }}
            >
              <Plus aria-hidden className="size-4 me-1" /> أضف المحدَّد ({bulkSelected.size})
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
