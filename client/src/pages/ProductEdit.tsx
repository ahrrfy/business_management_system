import { canSeeCost } from "@shared/permissions";
import { useCatalogPeopleOperationAccess } from "@/lib/catalogPeopleOperationAccess";
import { useEffect, useMemo, useRef, useState } from "react";
import { useLocation, useParams } from "wouter";
import { Button } from "@/components/ui/button";
import { PageHeader } from "@/components/PageHeader";
import { LoadingState } from "@/components/PageState";
import { RecordForm } from "@/components/form/RecordForm";
import { ProductFormFields, type ProductModelPatch } from "@/components/form/product/ProductFormFields";
import {
  allBarcodes,
  buildUpdateProductPayload,
  channelLabelBaseline,
  emptyProductFormModel,
  productFormModelFromDocument,
  productFormSignature,
  validateProductForm,
  type ChannelLabelBaseline,
  type ProductFormModel,
} from "@/components/form/product/productFormModel";
import { hydrateProductImages } from "@/lib/productImages";
import SimpleProductEditForm from "@/components/product/SimpleProductEditForm";
import { ProductVersionHistory } from "@/components/product/ProductVersionHistory";
import { BarcodeAliasDialog } from "@/components/product/BarcodeAliasDialog";
import { ProductRecipeSaveContext, useProductRecipeFormSave } from "@/components/product/productRecipeDraft";
import { useDebouncedValue } from "@/hooks/useDebouncedValue";
import { bypassUnsavedGuard } from "@/hooks/useUnsavedGuard";
import { exportRows } from "@/lib/export";
import { confirm } from "@/lib/confirm";
import { notify } from "@/lib/notify";
import { trpc } from "@/lib/trpc";
import {
  findForeignBarcodeUsages,
  findTakenEditableBarcodeCodes,
  type EditableBarcodeField,
  type StoredBarcodeUsage,
} from "@/lib/productBarcodeOwnership";

/**
 * تعديل منتج بنموذج المتغيّرات (م٦ ق٤ / D5):
 * يعتمد على المكوّن الموحّد ProductFormFields ونموذج ProductFormModel المشترك مع ProductNew،
 * مع RecordForm لإدارة اختصارات الحفظ وحارس المغادرة، وSimpleProductEditForm للمنتجات البسيطة.
 */
export default function ProductEdit() {
  const { can, canViewCost } = useCatalogPeopleOperationAccess();
  const params = useParams<{ id: string }>();
  const productId = Number(params.id);
  const [, navigate] = useLocation();
  const utils = trpc.useUtils();
  const me = trpc.auth.me.useQuery();
  const branchesQ = trpc.branches.list.useQuery(undefined, { enabled: can("branches.list") });
  const categoriesQ = trpc.catalog.categories.useQuery(undefined, { enabled: can("catalog.categories") });
  const product = trpc.catalog.getForVariantEdit.useQuery(
    { productId },
    { enabled: can("catalog.getForVariantEdit") && (Number.isFinite(productId) && productId > 0) },
  );

  const [advanced, setAdvanced] = useState(false);
  const [subDirty, setSubDirty] = useState({ customization: false, related: false });
  const [model, setModel] = useState<ProductFormModel>(() => emptyProductFormModel());
  const patch = (p: ProductModelPatch) => setModel((m) => ({ ...m, ...(typeof p === "function" ? p(m) : p) }));
  const modelRef = useRef(model);
  modelRef.current = model;

  const originalBarcodeCodes = useRef(new Map<string, string | null>());
  // عناوين القنوات المحمّلة: العنوان غير المعدَّل لا يُعاد إرساله فتسري مزامنة الاسم على الخادم.
  const loadedChannelLabels = useRef<ChannelLabelBaseline | undefined>(undefined);
  const [savedSignature, setSavedSignature] = useState<string>("");
  const productIsDirty = savedSignature ? productFormSignature(model) !== savedSignature : false;
  const [hydrated, setHydrated] = useState(false);
  const lastServerImagesSigRef = useRef<string | null>(null);

  useEffect(() => {
    if (!product.data) return;
    if (!hydrated) {
      const initial = productFormModelFromDocument(product.data);
      lastServerImagesSigRef.current = initial.images
        .map((i) => `${i.id}:${i.isPrimary ? 1 : 0}:${i.dataUrl.length}`)
        .join("|");
      setModel(initial);
      setSavedSignature(productFormSignature(initial));
      loadedChannelLabels.current = channelLabelBaseline(initial);

      const initialCodes = new Map<string, string | null>();
      for (const v of product.data.variants) {
        for (const u of initial.units) {
          initialCodes.set(`${v.id}:${u.id}`, v.unitBarcodes[u.name] || null);
          initialCodes.set(`db:${v.id}:${u.id}`, v.unitBarcodes[u.name] || null);
        }
      }
      originalBarcodeCodes.current = initialCodes;
      setHydrated(true);
      return;
    }
    // مزامنة صور المعرض الحيّة بعد تغيّر بيانات الخادم وحدها دون استرجاع تعديلات المستخدم المحليّة
    const nextImages = hydrateProductImages(product.data.images);
    const nextSig = nextImages.map((i) => `${i.id}:${i.isPrimary ? 1 : 0}:${i.dataUrl.length}`).join("|");
    if (nextSig !== lastServerImagesSigRef.current) {
      lastServerImagesSigRef.current = nextSig;
      setModel((m) => ({ ...m, images: nextImages }));
      setSavedSignature((prev) => {
        if (!prev) return prev;
        try {
          const parsed = JSON.parse(prev) as Record<string, unknown>;
          parsed.images = nextImages.map((i) => `${i.id}:${i.isPrimary ? 1 : 0}:${i.dataUrl.length}`);
          return JSON.stringify(parsed);
        } catch {
          return prev;
        }
      });
    }
  }, [product.data, hydrated]);

  const branches = useMemo(() => (branchesQ.data ?? []).map((b) => ({ id: Number(b.id), name: b.name })), [branchesQ.data]);
  const myBranch = me.data?.branchId ?? 1;
  const [pickedBranch, setPickedBranch] = useState<number | null>(null);
  const branchId = pickedBranch ?? branches[0]?.id ?? myBranch;

  const [aliasDialog, setAliasDialog] = useState<{ variantId: number; unitName: string; label: string } | null>(null);

  // فحص تكرار الباركود ضدّ القاعدة (live)
  const barcodeFields = useMemo<EditableBarcodeField[]>(() => {
    const fields: EditableBarcodeField[] = [];
    for (const v of model.variants) {
      for (const u of model.units) {
        const code = (v.unitBarcodes[u.id] || "").trim();
        if (!code) continue;
        const fieldKey = `${v.id}:${u.id}`;
        fields.push({ fieldKey, code });
      }
    }
    return fields;
  }, [model.variants, model.units]);

  const allCodes = useMemo(() => Array.from(new Set(barcodeFields.map((field) => field.code))), [barcodeFields]);
  const debouncedKey = useDebouncedValue(allCodes.join("\n"), 450);
  const debouncedCodes = useMemo(() => (debouncedKey ? debouncedKey.split("\n") : []), [debouncedKey]);
  const checkQ = trpc.catalog.checkBarcodes.useQuery(
    { codes: debouncedCodes },
    { enabled: can("catalog.checkBarcodes") && (debouncedCodes.length > 0), staleTime: 10_000 },
  );
  const takenInDb = useMemo(
    () => findTakenEditableBarcodeCodes(checkQ.data ?? [], barcodeFields, originalBarcodeCodes.current),
    [checkQ.data, barcodeFields],
  );

  const actorIsOwner = me.data?.isOwner === true;
  const actorCanSeeCost =
    typeof canViewCost === "function"
      ? canViewCost(canSeeCost(me.data?.role ?? ""))
      : canSeeCost(me.data?.role ?? "");

  const facts = useMemo(() => {
    if (!product.data) return undefined;
    const totalStock = product.data.variants.reduce((acc, v) => {
      const variantTotal = Object.values(v.stockByBranch ?? {}).reduce((sum, q) => sum + (Number(q) || 0), 0);
      return acc + variantTotal;
    }, 0);
    const hasNonZeroStock = product.data.variants.some((v) =>
      Object.values(v.stockByBranch ?? {}).some((q) => Number(q) !== 0),
    );
    return {
      isBundle: Boolean(product.data.isBundle),
      isConsignment: Boolean(product.data.isConsignment),
      bundleVariantId: product.data.variants?.[0]?.id ?? null,
      totalStock,
      hasNonZeroStock,
      actorIsOwner,
      actorCanSeeCost,
      onUnitStructureChanged: () => setHydrated(false),
      savedStockUsage:
        (product.data as { stockUsage?: ProductFormModel["stockUsage"] | null })
          .stockUsage ?? null,
      onSubEditorDirtyChange: (key: "customization" | "related", d: boolean) =>
        setSubDirty((prev) => (prev[key] === d ? prev : { ...prev, [key]: d })),
    };
  }, [product.data, actorIsOwner, actorCanSeeCost]);

  const update = trpc.catalog.updateProductVariants.useMutation({
    onSuccess: (res) => {
      const aliasWarnings = (res as { aliasWarnings?: string[] }).aliasWarnings ?? [];
      if (aliasWarnings.length) notify.warn(`تنبيه بدائل الباركود: ${aliasWarnings.join(" — ")}`);
    },
  });
  const [isSaving, setIsSaving] = useState(false);
  const savingRef = useRef(false);
  const recipeSave = useProductRecipeFormSave(isSaving || update.isPending);
  const isDirty = productIsDirty || recipeSave.isDirty || subDirty.customization || subDirty.related;

  const blockedBy = useMemo(
    () => [...validateProductForm(model, { actorIsOwner, actorCanSeeCost }), ...recipeSave.blockedBy],
    [model, actorIsOwner, actorCanSeeCost, recipeSave.blockedBy],
  );

  async function save(): Promise<unknown> {
    if (savingRef.current) throw new Error("يوجد طلب حفظ قيد التنفيذ");
    savingRef.current = true;
    setIsSaving(true);
    try {
    if (!can("catalog.updateProductVariants")) throw new Error("العملية غير مفوضة لحسابك");
    if (allCodes.length) {
      let usages: StoredBarcodeUsage[] = [];
      try {
        usages = await utils.catalog.checkBarcodes.fetch({ codes: allCodes });
      } catch {
        // فشل الفحص المسبق لا يمنع الحفظ — قيد UNIQUE في القاعدة يبقى الحارس الأخير.
      }
      const taken = findForeignBarcodeUsages(usages, barcodeFields, originalBarcodeCodes.current);
      if (taken.length) {
        throw new Error(`الباركود ${taken[0].code} مُستخدَم في «${taken[0].takenBy}». غيّره قبل الحفظ.`);
      }
    }
    const submitted = productFormSignature(model);
    const recipeSubmission = recipeSave.prepare();
    const res = await update.mutateAsync({
      ...buildUpdateProductPayload(model, productId, undefined, loadedChannelLabels.current),
      ...(recipeSubmission ? { recipeChange: recipeSubmission.change } : {}),
    });
    await recipeSubmission?.complete(res);
    setSavedSignature(submitted);
    loadedChannelLabels.current = channelLabelBaseline(model);
    await Promise.all([
      utils.catalog.posList.invalidate(),
      utils.catalog.adminList.invalidate(),
      utils.catalog.getForVariantEdit.invalidate({ productId }),
    ]);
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

  function exportExcel() {
    exportRows(model.variants, {
      filename: `منتج-${model.productName || "بمتغيرات"}`,
      sheetName: "المنتجات",
      columns: [
        { key: "name", header: "الاسم الكامل", map: (v) => [model.productName, v.color, v.size].filter(Boolean).join(" ") },
        { key: "color", header: "اللون", map: (v) => v.color },
        { key: "size", header: "القياس", map: (v) => v.size },
        { key: "sku", header: "رمز الصنف", map: (v) => v.sku },
      ],
    });
  }

  if (product.isLoading) return <LoadingState />;
  if (product.isError) return <div className="p-10 text-center text-destructive">تعذّر تحميل المنتج: {product.error.message}</div>;
  if (!product.data) return <div className="p-10 text-center text-muted-foreground">المنتج غير موجود.</div>;

  const isSimple =
    product.data.variants.length === 1 &&
    !product.data.variants[0].color &&
    !product.data.variants[0].size &&
    !product.data.isService &&
    !product.data.isBundle;

  if (isSimple && !advanced) {
    return (
      <SimpleProductEditForm
        productId={productId}
        onAdvanced={() => {
          setHydrated(false);
          setAdvanced(true);
        }}
      />
    );
  }

  return (
    <div className="max-w-6xl mx-auto space-y-4 pb-28">
      <PageHeader
        title="تعديل منتج بمتغيّرات"
        breadcrumbs={[{ label: "المنتجات", href: "/products" }, { label: "تعديل المنتج" }]}
        backHref="/products"
        backLabel="رجوع للمنتجات"
        actions={
          <Button type="button" variant="outline" size="sm" onClick={exportExcel}>
            تصدير المتغيرات (Excel)
          </Button>
        }
      />

      <ProductRecipeSaveContext.Provider value={recipeSave.context}>
      <RecordForm
        mode="edit"
        isDirty={isDirty}
        blockedBy={can("catalog.updateProductVariants") ? blockedBy : [...blockedBy, "العملية غير مفوضة لحسابك"]}
        onSave={save}
        onSaveAndClose={saveAndClose}
        onCancel={() => navigate("/products")}
        isPending={isSaving || update.isPending || recipeSave.isPending}
        savedMessage="تم حفظ التعديلات بنجاح"
      >
        <fieldset className="contents" disabled={isSaving || update.isPending || recipeSave.isPending}>
        <ProductFormFields
          mode="edit"
          model={model}
          onChange={patch}
          productId={productId}
          facts={facts}
          branches={branches}
          branchId={branchId}
          onBranchChange={setPickedBranch}
          categories={categoriesQ.data ?? []}
          takenInDb={takenInDb}
          onOpenAliasDialog={setAliasDialog}
        />
        <ProductVersionHistory
          productId={productId}
          onRestored={() => {
            setHydrated(false);
            void product.refetch();
          }}
        />
        </fieldset>
      </RecordForm>
      </ProductRecipeSaveContext.Provider>

      {aliasDialog && (
        <BarcodeAliasDialog
          variantId={aliasDialog.variantId}
          unitName={aliasDialog.unitName}
          label={aliasDialog.label}
          onClose={() => setAliasDialog(null)}
        />
      )}
    </div>
  );
}
