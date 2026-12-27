/**
 * ProductFormFields — حقولُ منتجٍ بمتغيّرات، **مكوّنٌ واحد للإنشاء والتعديل** (م٦ ق٤ / D5).
 *
 * قرار المالك: «شاشةُ التعديل تُظهر شاشة الإنشاء مطابقة». كانت `ProductNew`/`ProductEdit` تكتبان
 * البطاقات نفسها بيدين، فانجرفتا (٨ حقولٍ في إحداهما دون الأخرى — خطّ أساس `check:form-parity`).
 * الآن الشاشتان تُصيّران هذا المكوّن نفسَه بـ`mode` مختلف؛ والفرقُ الوحيد بين الوضعين هو ما
 * **يستحيل** في الإنشاء بحكم الطبيعة (مساعداتٌ تحتاج سجلاً محفوظاً: قالب التخصيص، المنتجات
 * المرتبطة، وصفة البكج، صورُ الاستوديو) — وتُعرض حين يُمرَّر `productId` لا حسب الوضع.
 *
 * موقعُه `components/form/` كي **يتبعه** حارس التناظر (يقيس حقول المكوّن المشترك في الشاشتين).
 * الحالةُ يملكها النموذج (`ProductFormModel`) عبر `onChange(patch)` — لا `useState` للحقول هنا.
 * الأرقامُ لاتينية (لا تحويلَ إلى الهندية) — قرار المالك.
 */
import { lazy, Suspense } from "react";
import { AppSelect } from "@/components/ui/AppSelect";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { MoneyCoach } from "@/components/form/MoneyCoach";
import { MoneyInput } from "@/components/form/MoneyInput";
import { NumberInput } from "@/components/form/NumberInput";
import { AiProductContentAssistant } from "@/components/product/AiProductContentAssistant";
import BundleRecipeCard from "@/components/product/BundleRecipeCard";
import ProductRecipeSection from "@/components/product/ProductRecipeSection";
import { ConsignmentField } from "@/components/product/ConsignmentField";
import { NameAssistant } from "@/components/product/NameAssistant";
import { ProductMediaContentSection } from "@/components/product/ProductMediaContentSection";
import { ProductRelatedProductsEditor } from "@/components/product/ProductRelatedProductsEditor";

const ProductCustomizationTemplateEditor = lazy(() =>
  import("@/components/product/ProductCustomizationTemplateEditor").then((m) => ({
    default: m.ProductCustomizationTemplateEditor,
  })),
);
import { ColorDot, Field } from "@/components/product/variantBits";
import { categoryOptionElements, type CategoryLite } from "@/lib/categoryTree";
import { clampInt } from "@/lib/variants";
import { trpc } from "@/lib/trpc";
import { RefreshCw } from "lucide-react";
import { ProductVariantsFields } from "@/components/form/product/ProductVariantsFields";
import { ProductOpenCommitmentsNotice } from "@/components/product/ProductOpenCommitmentsNotice";
import {
  STOCK_USAGES,
  STOCK_USAGE_DESCRIPTIONS,
  STOCK_USAGE_LABELS,
  isSellableStockUsage,
  type StockUsage,
} from "@shared/stockUsage";
import {
  composedName,
  evaluateProductCostChangeGovernance,
  finalName,
  type ProductFormMode,
  type ProductFormModel,
} from "./productFormModel";

export type ProductModelPatch =
  | Partial<ProductFormModel>
  | ((m: ProductFormModel) => Partial<ProductFormModel>);

/** حقائقُ الخادم التي لا يملكها النموذج (تعطيلٌ وتسميات) — فارغةٌ في الإنشاء. */
export type ProductFormFacts = {
  isBundle?: boolean;
  /** وسمُ الأمانة المحفوظ (يُعيد تسمية «التكلفة» إلى «حصة المودِع»). */
  isConsignment?: boolean;
  bundleVariantId?: number | null;
  /** مجموعُ الرصيد عبر الفروع — يقفل وسم الأمانة حين لا يكون صفراً. */
  totalStock?: number;
  /** وجود اي رصيد فرعي غير صفري (موجب او سالب) في اي فرع. */
  hasNonZeroStock?: boolean;
  /** الاستخدام المخزنيّ المحفوظ للمنتج عند فتح شاشة التعديل. */
  savedStockUsage?: StockUsage | null;
  /** إعفاء المالك الحقيقي من كلمة مرور مدير ثانٍ عند تغيير التكلفة الكارثي. */
  actorIsOwner?: boolean;
  /** صلاحية رؤية التكلفة والربح (عند false يُخفى حقل التكلفة في التعديل ويحمي الخادم القيمة المخزّنة). */
  actorCanSeeCost?: boolean;
  /** إعادة تهيئة النموذج بعد تنفيذ تفكيك أو تصحيح الوحدات من النافذة المخصّصة. */
  onUnitStructureChanged?: () => void;
  /** ابلاغ النموذج الاب باتساخ المحررات الفرعية (التخصيص / العلاقات). */
  onSubEditorDirtyChange?: (key: "customization" | "related", dirty: boolean) => void;
};

export type ProductFormFieldsProps = {
  mode: ProductFormMode;
  model: ProductFormModel;
  onChange: (patch: ProductModelPatch) => void;
  /** في التعديل: معرّف المنتج — المساعداتُ التي تحتاج سجلاً محفوظاً تُعرض بوجوده لا بالوضع. */
  productId?: number;
  facts?: ProductFormFacts;
  branches: Array<{ id: number; name: string }>;
  branchId: number;
  onBranchChange: (id: number) => void;
  categories: CategoryLite[];
  /** باركوداتٌ محجوزة في القاعدة لمنتجٍ آخر (فحصٌ حيّ) — لتلوين الخلايا. */
  takenInDb: Set<string>;
  /** في التعديل: فتحُ حوار بدائل الباركود لوحدةٍ محفوظة. */
  onOpenAliasDialog?: (target: { variantId: number; unitName: string; label: string }) => void;
};

/**
 * **priceSanity L1.5 (٣٠/٧):** مرافقٌ حيّ أسفل حقل التكلفة — الهامش والنسبة ومعيار الفئة. في التعديل
 * يستثني المنتج نفسه من الإحصاء (`excludeProductId`).
 */
function ProductCostCoach({
  costPrice, baseRetail, categoryId, brand, productType, productId,
}: {
  costPrice: string;
  baseRetail: string;
  categoryId: number | null;
  brand: string;
  productType: string;
  productId?: number;
}) {
  const statsQ = trpc.catalog.categoryStats.useQuery(
    { categoryId, brand: brand.trim() || null, productType: productType.trim() || null, excludeProductId: productId },
    { enabled: categoryId != null || !!brand.trim() || !!productType.trim(), staleTime: 5 * 60 * 1000 },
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

export function ProductFormFields({
  mode,
  model,
  onChange,
  productId,
  facts,
  branches,
  branchId,
  onBranchChange,
  categories,
  takenInDb,
  onOpenAliasDialog,
}: ProductFormFieldsProps) {
  const set = (patch: Partial<ProductFormModel>) => onChange(patch);
  const composed = composedName(model);
  const name = finalName(model);
  const isEdit = mode === "edit";
  const primaryImage = model.images.find((i) => i.isPrimary) ?? model.images[0];
  const activeCount = model.variants.filter((v) => v.isActive).length;
  const hasAnyBranchStock =
    facts?.hasNonZeroStock ??
    (isEdit &&
      model.variants.some(
        (v) =>
          v.id.startsWith("db:") &&
          Object.values(v.stockByBranch ?? {}).some((q) => Number(q) !== 0),
      ));
  const hasNonOverrideDbStock =
    isEdit &&
    model.variants.some(
      (v) =>
        v.id.startsWith("db:") &&
        !(v.priceOverride && v.costPrice.trim() !== "") &&
        Object.values(v.stockByBranch ?? {}).some((q) => Number(q) !== 0),
    );
  const consignmentLocked = isEdit && hasAnyBranchStock;
  const sharedCostLocked =
    !!facts?.isBundle ||
    model.isBundle ||
    (isEdit && hasNonOverrideDbStock && !model.consignment.isConsignment && !facts?.isConsignment);
  const costLabel = model.consignment.isConsignment || facts?.isConsignment ? "حصة المودِع (د.ع)" : "سعر التكلفة (د.ع)";
  const backorderBlocked = model.isService || !!facts?.isBundle || model.consignment.isConsignment;
  const effectiveUsage: StockUsage | null =
    model.isService || model.isBundle || facts?.isBundle || model.consignment.isConsignment
      ? null
      : model.preserveNullStockUsage
        ? null
        : model.stockUsage;
  const isSellableGood =
    !model.isService && (model.isBundle || Boolean(facts?.isBundle) || isSellableStockUsage(effectiveUsage));
  const printPosBlocked =
    Boolean(model.isBundle || facts?.isBundle) ||
    (!model.isService && !isSellableStockUsage(effectiveUsage));

  const aiProductFacts = {
    finalProductName: name || null,
    inputDescription: model.description.trim() || null,
    category: model.categoryId === "" ? null : categories.find((c) => Number(c.id) === Number(model.categoryId))?.name ?? null,
    productType: model.productType.trim() || null,
    brand: model.brand.trim() || null,
    modelName: model.modelName.trim() || null,
    attributes: {},
    variants: model.variants.map((v) => ({ color: v.color.trim() || null, size: v.size.trim() || null })),
    saleUnits: model.units.filter((u) => u.name.trim()).map((u) => ({ name: u.name.trim(), conversionFactor: u.isBase ? "1" : u.factor.trim() || "1" })),
    verifiedClaims: [],
    audience: null,
  };

  return (
    <div className="space-y-4" data-slot="product-form-fields" data-mode={mode}>
      <AiProductContentAssistant
        productId={productId}
        facts={aiProductFacts}
        onApply={(draft) =>
          set({
            description: draft.description,
            seoTitle: draft.seoTitle,
            storeTitle: draft.seoTitle,
            shortTitle: draft.shortTitle,
            posLabel: draft.posLabel,
            invoiceLabel: draft.invoiceLabel,
            marketingCopy: draft.marketingCopy,
            ...(model.productName.trim() ? {} : { productName: draft.seoTitle || draft.shortTitle }),
          })
        }
      />

      {/* بضاعة الأمانة: يُقفل حين يكون للمنتج رصيد؛ ولا معنى له لخدمةٍ أو بكج. */}
      {!facts?.isBundle && !model.isService && (
        <ConsignmentField
          value={model.consignment}
          // Codex #1010: تفعيلُ الأمانة يمسح «يُباع بالطلب» (التبديلُ يُعطَّل فلا يبلغه المستخدم، والخادم يرفض التركيبة).
          onChange={(consignment) => set({ consignment, ...(consignment.isConsignment ? { allowBackorder: false } : {}) })}
          disabled={consignmentLocked}
          disabledHint="لا يمكن تغيير وسم الأمانة والرصيد غير صفري — صفِّر المخزون أولاً."
        />
      )}

      {/* اسم مركّب + معاينة */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
        <Card className="lg:col-span-2">
          <CardHeader><CardTitle className="text-base">اسم المنتج وبياناته</CardTitle></CardHeader>
          <CardContent className="grid grid-cols-1 gap-4 md:grid-cols-3">
            <Field
              label="اسم المنتج"
              required
              hint="يظهر في البيع والفواتير والتقارير."
              className="md:col-span-3"
            >
              <div className="flex items-center gap-2">
                <Input id="product-name" aria-label="اسم المنتج" value={model.productName} onChange={(e) => set({ productName: e.target.value })} placeholder="اسم المنتج الكامل" dir="auto" />
                {composed && composed !== model.productName.trim() && (
                  <Button type="button" variant="outline" size="sm" className="shrink-0 whitespace-nowrap" onClick={() => set({ productName: composed })} title="تركيب الاسم من النوع/الماركة/الموديل">
                    <RefreshCw aria-hidden className="size-3.5" />
                    تركيب من الحقول
                  </Button>
                )}
              </div>
              <NameAssistant name={name} onApply={(productName) => set({ productName })} excludeProductId={productId} warnColors />
            </Field>
            <Field label="النوع (اختياري)" hint="حقول وصفية للبحث/التصنيف — لا تغيّر الاسم تلقائياً.">
              <Input value={model.productType} onChange={(e) => set({ productType: e.target.value })} placeholder="قلم جاف" />
            </Field>
            <Field label="الماركة (اختياري)">
              <Input value={model.brand} onChange={(e) => set({ brand: e.target.value })} placeholder="Pilot" dir="auto" />
            </Field>
            <Field label="الموديل (اختياري)">
              <Input value={model.modelName} onChange={(e) => set({ modelName: e.target.value })} placeholder="G-2" dir="auto" />
            </Field>
            <Field label="الفئة / التصنيف">
              <AppSelect
                value={String(model.categoryId)}
                onValueChange={(next) => set({ categoryId: next === "" ? "" : Number(next) })}
                className="h-9 border-input px-3 text-sm"
              >
                <option value="">— بلا فئة —</option>
                {categoryOptionElements(categories)}
              </AppSelect>
            </Field>
            <Field label="رمز الصنف الأساس" hint="تُشتقّ منه رموز المتغيّرات الجديدة تلقائياً." className="md:col-span-2">
              <Input value={model.baseSku} onChange={(e) => set({ baseSku: e.target.value.toUpperCase() })} dir="ltr" placeholder="PG-G2" />
            </Field>
          </CardContent>
        </Card>

        <Card>
          <CardHeader><CardTitle className="text-base">معاينة الكاتالوج</CardTitle></CardHeader>
          <CardContent>
            <div className="overflow-hidden rounded-lg border bg-muted/30">
              {primaryImage ? (
                <div className="aspect-[4/3] bg-card">
                  <img src={primaryImage.displayUrl || primaryImage.dataUrl || primaryImage.url} alt={name || "صورة المنتج"} className="h-full w-full object-cover" />
                </div>
              ) : (
                <div className="flex aspect-[4/3] items-center justify-center bg-card px-3 text-center font-mono text-xs text-muted-foreground">
                  {isEdit ? (name || "—") : "— تُضاف الصورة بعد الحفظ عبر الاستوديو —"}
                </div>
              )}
              <div className="space-y-2 p-3">
                <div className="text-sm font-semibold">{name || <span className="text-muted-foreground">— اسم المنتج —</span>}</div>
                <div className="flex flex-wrap gap-1">{model.baseSku && <Badge variant="outline" dir="ltr">{model.baseSku}</Badge>}</div>
                {model.variants.length > 0 && (
                  <div className="flex flex-wrap items-center gap-1.5 border-t pt-1">
                    <span className="text-xs text-muted-foreground" dir="ltr">{model.variants.length} متغيّر ({activeCount} مفعّل):</span>
                    {model.variants.slice(0, 10).map((v) => <ColorDot key={v.id} name={v.color} hex={v.colorHex} />)}
                  </div>
                )}
              </div>
            </div>
          </CardContent>
        </Card>
      </div>

      {/* التسعير والتصنيف · مشترك */}
      <Card>
        <CardHeader><CardTitle className="text-base">التسعير والتصنيف · مشترك</CardTitle></CardHeader>
        <CardContent className="grid grid-cols-2 gap-4 md:grid-cols-4">
          {facts?.actorCanSeeCost !== false && (
          <Field
            label={facts?.isBundle ? "تكلفة البكج (د.ع)" : costLabel}
            required={!facts?.isBundle}
            hint={
              facts?.isBundle
                ? "تُحسب وتُحدَّث تلقائياً وبشكل مباشر من مجموع مكوّنات البكج."
                : model.consignment.isConsignment
                  ? "المبلغ المستحقّ للمودِع عند البيع."
                  : "موحّد لكل الألوان إلا ما له سعر خاص."
            }
          >
            <MoneyInput
              id="product-cost"
              ariaLabel={facts?.isBundle ? "تكلفة البكج (د.ع)" : costLabel}
              value={model.costPrice}
              onChange={(costPrice) => set({ costPrice })}
              placeholder={facts?.isBundle || model.isBundle ? "محسوبة آلياً" : "150"}
              disabled={sharedCostLocked}
            />
            {isEdit && hasNonOverrideDbStock && !model.consignment.isConsignment && !facts?.isConsignment && !facts?.isBundle && !model.isBundle && (
              <p className="mt-1 text-xs font-medium leading-normal text-[var(--sem-warn)]">
                مقفل لوجود رصيد فعلي؛ للمتغيّرات الصفرية استعمل «استثناء بسعر خاص»، وللمخزون القائم استعمل إعادة تقييم التكلفة.
              </p>
            )}
            {isEdit &&
              !facts?.isBundle &&
              !model.isBundle && (() => {
                const costGov = evaluateProductCostChangeGovernance(model);
                if (!costGov.changed) return null;
                const sev = costGov.severity;
                const mandatory = sev === "blocker" || sev === "catastrophic";
                return (
                  <div className="mt-1.5 space-y-1.5">
                    <Input
                      aria-label="سبب تعديل التكلفة"
                      value={model.costChangeReason}
                      onChange={(e) => set({ costChangeReason: e.target.value })}
                      placeholder={mandatory ? "سبب تعديل التكلفة الجوهري (الزامي — 10 احرف فاكثر)" : "سبب تعديل التكلفة (للتدقيق)"}
                      className="h-8 text-xs"
                      dir="auto"
                    />
                    {sev === "catastrophic" && !facts?.actorIsOwner && (
                      <div className="space-y-1 rounded-md border border-[var(--sem-warn)]/40 bg-[var(--sem-warn-bg)] p-2">
                        <p className="text-xs font-bold text-[var(--sem-warn)]">تغيير تكلفة كارثي — يتطلب اعتماد مدير ثان مستقل:</p>
                        <Input
                          aria-label="البريد او اسم المستخدم للمدير المعتمد"
                          value={model.managerApprovalEmail ?? ""}
                          onChange={(e) => set({ managerApprovalEmail: e.target.value })}
                          placeholder="البريد او اسم المستخدم للمدير المعتمد"
                          className="h-7 text-xs"
                          dir="ltr"
                        />
                        <Input
                          type="password"
                          aria-label="كلمة مرور المدير المعتمد"
                          value={model.managerApprovalPassword ?? ""}
                          onChange={(e) => set({ managerApprovalPassword: e.target.value })}
                          placeholder="كلمة مرور المدير المعتمد"
                          className="h-7 text-xs"
                          dir="ltr"
                        />
                      </div>
                    )}
                  </div>
                );
              })()}
            {!facts?.isBundle && (
              <ProductCostCoach
                costPrice={model.costPrice}
                baseRetail={model.units.find((u) => u.isBase)?.retail ?? ""}
                categoryId={model.categoryId === "" ? null : Number(model.categoryId)}
                brand={model.brand}
                productType={model.productType}
                productId={productId}
              />
            )}
          </Field>
          )}
          <Field label="الحد الادنى الافتراضي" hint="لتعبئة الحد الادنى لكافة المتغيرات وتلقائيا للجديدة.">
            <div className="flex items-center gap-1.5">
              <NumberInput value={model.defaultMin} onChange={(defaultMin) => set({ defaultMin })} className="text-center" ariaLabel="الحد الادنى الافتراضي" />
              {model.variants.length > 0 && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="shrink-0 px-2.5 text-xs"
                  onClick={() => {
                    const nextMin = String(clampInt(model.defaultMin || "0"));
                    onChange((m) => ({
                      variants: m.variants.map((v) => ({ ...v, minStock: nextMin })),
                    }));
                  }}
                >
                  تعبئة للكل
                </Button>
              )}
            </div>
          </Field>
          <Field label="خِدمة (بِلا مَخزون)" hint={isEdit ? "لا يَخصُم مَخزوناً ولا يَنزل سالباً. تحويلُ سلعةٍ برصيد إلى خدمة يُرفَض." : "لخدمةٍ بوصفةٍ وموادّ استعمل تبويب «خِدمة»؛ هنا التبديل للتصنيف فقط."}>
            <div className="flex h-9 items-center gap-2">
              {/* Codex #1010: تفعيلُ الخدمة يمسح «يُباع بالطلب» **والأمانة** معاً — حقلُ الأمانة يختفي (لا خدمةَ أمانة)
                  لكنّ علمَه يبقى في النموذج فيرسله الحفظ ويرفضه `assertConsignmentValid`. */}
              <Switch
                aria-label="خدمة بلا مخزون"
                checked={model.isService}
                onCheckedChange={(isService) =>
                  set({
                    isService,
                    ...(isService
                      ? {
                          isCustomizable: true,
                          allowBackorder: false,
                          consignment: { isConsignment: false, consignorId: null },
                        }
                      : {}),
                  })
                }
              />
              <span className="text-xs text-muted-foreground">{model.isService ? "خِدمة" : "سِلعة"}</span>
            </div>
          </Field>
          <Field
            label="يُباع بالطلب (قبل التوريد)"
            hint={
              backorderBlocked
                ? "غير متاح: يخصّ السلع المخزنية وحدها (لا خدمة ولا بكج ولا أمانة)."
                : model.allowBackorder
                  ? "يُسمح بالبيع عند نفاد الرصيد ويُسوّى بشراء أو إنتاج."
                  : "البيع يتوقّف عند نفاد الرصيد (السلوك المعتاد)."
            }
          >
            <div className="flex h-9 items-center gap-2">
              <Switch aria-label="يباع بالطلب قبل التوريد" checked={model.allowBackorder} onCheckedChange={(allowBackorder) => set({ allowBackorder })} disabled={backorderBlocked} />
              <span className="text-xs text-muted-foreground">{model.allowBackorder ? "مسموح" : "متوقف"}</span>
            </div>
          </Field>
          {model.isService && (
            <Field
              label="تنفيذ أمر شغل خدمي بلا خامات"
              hint="يسمح بإكمال أمر الشغل للخدمات الذهنية (مثل التصميم أو الصف الطباعي) دون إلزام صرف مواد خام."
            >
              <div className="flex h-9 items-center gap-2">
                <Switch
                  aria-label="تنفيذ أمر شغل خدمي بلا خامات"
                  checked={model.allowZeroMaterialsWorkOrder}
                  onCheckedChange={(allowZeroMaterialsWorkOrder) => set({ allowZeroMaterialsWorkOrder })}
                />
                <span className="text-xs text-muted-foreground">
                  {model.allowZeroMaterialsWorkOrder ? "مسموح بلا خامات" : "يشترط صرف خامات"}
                </span>
              </div>
            </Field>
          )}
          <Field
            label="قابل للتخصيص"
            hint={
              model.isService
                ? "مفعّل تلقائياً للخدمات ليفتح نافذة تفاصيل أمر الشغل في الاستقبال؛ أطفئه فقط للخدمات الفورية السريعة."
                : "يُفعَّل للأصناف التي يُطبع عليها أو تُخصَّص باسم أو قياس حسب طلب الزبون."
            }
          >
            <div className="flex h-9 items-center gap-2">
              <Switch aria-label="قابل للتخصيص" checked={model.isCustomizable} onCheckedChange={(isCustomizable) => set({ isCustomizable })} />
              <span className="text-xs text-muted-foreground">{model.isCustomizable ? "قابل للطباعة أو التخصيص" : "جاهز للبيع المباشر"}</span>
            </div>
          </Field>
          <Field label="التوصيات الآلية" hint="يكمل العلاقات اليدوية بمنتجات متاحة من نفس التصنيف.">
            <div className="flex h-9 items-center gap-2">
              <Switch aria-label="التوصيات الآلية" checked={model.allowAutoCartRecommendations} onCheckedChange={(allowAutoCartRecommendations) => set({ allowAutoCartRecommendations })} />
              <span className="text-xs text-muted-foreground">{model.allowAutoCartRecommendations ? "مسموح" : "متوقف"}</span>
            </div>
          </Field>
          <Field label="حالة المنتج">
            <div className="flex h-9 items-center gap-2">
              <Switch aria-label="حالة المنتج" checked={model.isActive} onCheckedChange={(isActive) => set({ isActive })} />
              <span className="text-xs text-muted-foreground">{model.isActive ? "مفعّل" : "معطّل"}</span>
            </div>
          </Field>
          {!model.isService && !model.isBundle && !facts?.isBundle && !model.consignment.isConsignment && (
            <Field
              label="تصنيف الاستخدام المخزني"
              hint={
                model.preserveNullStockUsage
                  ? "مسموح للبيع المباشر وفي نفس الوقت كخامة في أوامر الشغل والإنتاج."
                  : STOCK_USAGE_DESCRIPTIONS[model.stockUsage]
              }
            >
              <AppSelect
                value={model.preserveNullStockUsage ? "__LEGACY_DUAL__" : model.stockUsage}
                onValueChange={(next) => {
                  if (next === "__LEGACY_DUAL__") {
                    set({ preserveNullStockUsage: true });
                    return;
                  }
                  const usage = next as StockUsage;
                  set({
                    stockUsage: usage,
                    preserveNullStockUsage: false,
                    ...(!isSellableStockUsage(usage) ? { showInStore: false, showInPrintPos: false } : {}),
                  });
                }}
                aria-label="تصنيف الاستخدام المخزني"
              >
                {facts?.savedStockUsage === null && (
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
                savedStockUsage={facts?.savedStockUsage}
                nextStockUsage={effectiveUsage}
              />
            </Field>
          )}
          <Field
            label="النشر في المتجر الإلكتروني"
            hint={
              !isSellableGood
                ? "غير متاح للخدمات أو الأصناف غير المخصّصة للبيع."
                : model.showInStore
                  ? "معروض في المتجر عند استيفاء جاهزية السعر والصورة."
                  : "مخفيّ عن المتجر افتراضياً حتى يُفعَّل صراحةً."
            }
          >
            <div className="flex h-9 items-center gap-2">
              <Switch
                aria-label="النشر في المتجر الإلكتروني"
                checked={model.showInStore && isSellableGood}
                onCheckedChange={(showInStore) => set({ showInStore })}
                disabled={!isSellableGood}
              />
              <span className="text-xs text-muted-foreground">
                {model.showInStore && isSellableGood ? "منشور" : "مخفيّ"}
              </span>
            </div>
          </Field>
          <Field
            label="نقطة الطباعة والاستنساخ"
            hint={
              printPosBlocked
                ? "غير متاح للبكجات أو المواد الخام ومستلزمات التشغيل."
                : model.showInPrintPos
                  ? "يَظهر في شبكة «خدمات طباعة» ويُباع عبر كاشير الطباعة."
                  : "لن يَظهر في شبكة خدمات الطباعة."
            }
          >
            {!printPosBlocked ? (
              <div className="flex h-9 items-center gap-2">
                <Switch
                  aria-label="نقطة الطباعة والاستنساخ"
                  checked={model.showInPrintPos}
                  onCheckedChange={(showInPrintPos) => set({ showInPrintPos })}
                />
                <span className="text-xs text-muted-foreground">{model.showInPrintPos ? "يظهر" : "مخفيّ"}</span>
              </div>
            ) : (
              <div className="flex h-9 items-center">
                <Badge variant="outline" className="text-xs">
                  غير متاح للبكجات أو الخامات
                </Badge>
              </div>
            )}
          </Field>
          <Field
            label="كاشير الاستقبال"
            hint={
              model.isService
                ? model.showInReception
                  ? "تظهر هذه الخدمة في بحث كاشير الاستقبال."
                  : "خدمة مخفية عن كاشير الاستقبال."
                : isSellableGood
                  ? "السلع المخصّصة للبيع تظهر تلقائياً في كاشير الاستقبال."
                  : "محجوب تلقائياً لأنه مادة خام أو مستلزم تشغيل داخلي."
            }
          >
            {model.isService ? (
              <div className="flex h-9 items-center gap-2">
                <Switch aria-label="كاشير الاستقبال" checked={model.showInReception} onCheckedChange={(showInReception) => set({ showInReception })} />
                <span className="text-xs text-muted-foreground">{model.showInReception ? "يظهر" : "مخفيّ"}</span>
              </div>
            ) : (
              <div className="flex h-9 items-center">
                <Badge variant={isSellableGood ? "secondary" : "outline"} className="text-xs">
                  {isSellableGood ? "يظهر تلقائياً (سلعة للبيع)" : "محجوب تلقائياً (خامة / تشغيل)"}
                </Badge>
              </div>
            )}
          </Field>
          <Field
            label="عروض الأسعار"
            hint={
              model.isService
                ? model.showInQuotations
                  ? "تظهر هذه الخدمة في بحث عروض الأسعار."
                  : "خدمة مخفية عن عروض الأسعار."
                : isSellableGood
                  ? "السلع المخصّصة للبيع تظهر تلقائياً في عروض الأسعار."
                  : "محجوب تلقائياً لأنه مادة خام أو مستلزم تشغيل داخلي."
            }
          >
            {model.isService ? (
              <div className="flex h-9 items-center gap-2">
                <Switch aria-label="عروض الأسعار" checked={model.showInQuotations} onCheckedChange={(showInQuotations) => set({ showInQuotations })} />
                <span className="text-xs text-muted-foreground">{model.showInQuotations ? "يظهر" : "مخفيّ"}</span>
              </div>
            ) : (
              <div className="flex h-9 items-center">
                <Badge variant={isSellableGood ? "secondary" : "outline"} className="text-xs">
                  {isSellableGood ? "يظهر تلقائياً (سلعة للبيع)" : "محجوب تلقائياً (خامة / تشغيل)"}
                </Badge>
              </div>
            )}
          </Field>
          <Field
            label="فواتير المبيعات المتقدمة"
            hint={
              model.isService
                ? model.showInAdvancedSales
                  ? "تظهر هذه الخدمة في فواتير المبيعات المتقدّمة."
                  : "خدمة مخفية عن فواتير المبيعات المتقدّمة."
                : isSellableGood
                  ? "السلع المخصّصة للبيع تظهر تلقائياً في المبيعات المتقدّمة."
                  : "محجوب تلقائياً لأنه مادة خام أو مستلزم تشغيل داخلي."
            }
          >
            {model.isService ? (
              <div className="flex h-9 items-center gap-2">
                <Switch aria-label="فواتير المبيعات المتقدمة" checked={model.showInAdvancedSales} onCheckedChange={(showInAdvancedSales) => set({ showInAdvancedSales })} />
                <span className="text-xs text-muted-foreground">{model.showInAdvancedSales ? "يظهر" : "مخفيّ"}</span>
              </div>
            ) : (
              <div className="flex h-9 items-center">
                <Badge variant={isSellableGood ? "secondary" : "outline"} className="text-xs">
                  {isSellableGood ? "يظهر تلقائياً (سلعة للبيع)" : "محجوب تلقائياً (خامة / تشغيل)"}
                </Badge>
              </div>
            )}
          </Field>
        </CardContent>
      </Card>

      {/* مساعداتٌ تحتاج سجلاً محفوظاً — تُعرض بوجود المعرّف لا بالوضع (هذا هو الفرق الوحيد المشروع). */}
      {productId != null && (
        <>
          {!model.isService && (
            <Suspense fallback={null}>
              <ProductCustomizationTemplateEditor productId={productId}
                enabled={model.isCustomizable}
                onDirtyChange={(d) => facts?.onSubEditorDirtyChange?.("customization", d)}
              />
            </Suspense>
          )}
          {!model.isService && (
            <ProductRelatedProductsEditor productId={productId}
              onDirtyChange={(d) => facts?.onSubEditorDirtyChange?.("related", d)}
            />
          )}
        </>
      )}

      <ProductVariantsFields
        mode={mode}
        model={model}
        onChange={onChange}
        productId={productId}
        onUnitStructureChanged={facts?.onUnitStructureChanged}
        branches={branches}
        branchId={branchId}
        onBranchChange={onBranchChange}
        takenInDb={takenInDb}
        onOpenAliasDialog={onOpenAliasDialog}
      />

      {/* الصور تُنشر بعد الحفظ عبر الاستوديو (الخادم يرفض بايتاتٍ عند الإنشاء — fail-closed). */}
      <ProductMediaContentSection
        productId={productId}
        description={model.description}
        onDescriptionChange={(description) => set({ description })}
        images={isEdit ? model.images : undefined}
        onImagesChange={isEdit ? (images) => set({ images }) : undefined}
        productExists={isEdit}
      />

      {facts?.isBundle && facts.bundleVariantId != null && (
        <BundleRecipeCard bundleVariantId={Number(facts.bundleVariantId)} />
      )}

      {productId != null && !facts?.isBundle && (
        <ProductRecipeSection
          productId={productId}
          isService={model.isService}
          branchId={branchId}
          sellingPrice={model.units.find((u) => u.isBase)?.retail || model.variants[0]?.retail}
          wholesalePrice={model.units.find((u) => u.isBase)?.wholesale}
        />
      )}
    </div>
  );
}
