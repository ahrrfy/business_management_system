import { useEffect, useMemo, useRef, useState } from "react";
import { skipToken } from "@tanstack/react-query";
import { AlertCircle, Check, ChevronDown, FileText, Image as ImageIcon, Loader2, Package, Palette, RefreshCw, Ruler, Truck, Layers, UserRound } from "lucide-react";
import { ACTION_LABELS } from "@shared/actionLabels";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { MoneyInput } from "@/components/form/MoneyInput";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { ImageUploader, type ImageItem } from "@/components/form/ImageUploader";
import { IntlPhoneInput } from "@/components/form/IntlPhoneInput";
import { confirm } from "@/lib/confirm";
import { D, fmt, formatQuantity } from "@/lib/money";
import { trpc } from "@/lib/trpc";
import { cn } from "@/lib/utils";
import {
  formatRecipeSelectionSummary,
  type RecipeLineSelectionWithMeta,
} from "@shared/recipeVariantSelection";
import {
  areAllCustomizableLinesSelected,
  pruneRecipeSelections,
  RecipeVariantSelectorList,
  type CustomizableLineOption,
} from "@/components/recipe/RecipeVariantSelectorList";
import type { DraftMaterialInput } from "@shared/workOrderInvoiceContract";
import { CustomizationMaterialsPicker } from "@/components/reception/CustomizationMaterialsPicker";

/**
 * نافذة التخصيص — تجمع مواصفات أمر الشغل لصنف مخصّص في سلّة الاستقبال.
 *
 * التسعير **إضافي**: `unitPrice` هنا هو سعر التخصيص/الخدمة الإضافي فقط — يُضاف فوق سعر المنتج
 * الأساس (المُمرَّر عبر prop) لا يستبدله. الإجمالي الفعلي للوحدة = سعر المنتج + unitPrice
 * (إصلاح ٣/٨: كان unitPrice يستبدل سعر المنتج بالكامل فيضيع سعر المنتج الأساس من الفاتورة).
 *
 * المقاس/الخامة يُحفظان كسطرين مهيكلَين في صدر `customizationText` ⇒ تظهران كرقائق في السلّة وفي
 * بطاقة الطابور بلا حقول جديدة في الـschema.
 */
export type CustomizationData = {
  title: string;
  unitPrice: string;
  laborCost: string;
  assignedTo: number | null;
  size: string;
  material: string;
  customizationText: string;
  priority: "LOW" | "NORMAL" | "URGENT";
  dueDate: string; // YYYY-MM-DD
  hasDelivery: boolean;
  deliveryAddress: string;
  deliveryPhone: string;
  deliveryCost: string;
  /** ٥/٨ — مَن يقبض أجرة التوصيل. تمريرٌ لا إيراد: لا تدخل سعر البيع ولا الفاتورة في أيّ حالة.
   *  COURIER (افتراضي) = المندوب يقبضها من الزبون ⇒ لا تمرّ بالدرج ولا بدفترنا.
   *  COUNTER = تُقبض الآن في الكاشير **أمانةً** للمندوب ⇒ تدخل الدرج وتخرج له عند الإرسال.
   *  SHOP    = المكتبة تتحمّلها (توصيل مجّاني) ⇒ لا تُقبض من الزبون وتصير مصروفاً. */
  deliveryFeeCollection: "COURIER" | "COUNTER" | "SHOP";
  designImages: ImageItem[];
  paymentReceiptImages: ImageItem[];
  deposit: string;
  recipeSelections?: RecipeLineSelectionWithMeta[];
  selectedMaterials?: DraftMaterialInput[];
};

/**
 * **الاسمُ العامّ للخدمة الحرّة** — سطرُ السلّة يحتاج اسماً يُعرَض، لكنّه **ليس عنوانَ أمر شغل**.
 * بذرُه في حقل العنوان كان يُنتج بطاقاتٍ عمياء في لوحة أوامر الشغل: «خدمة / أمر شغل» بلا
 * دلالةٍ على العمل ولا صاحبه (بلاغ المالك بالصور ١/٩/٢٦). يُعرَف هنا كي يُستثنى من البذر.
 */
export const GENERIC_SERVICE_NAME = "خدمة / أمر شغل";

/**
 * **عنوانُ أمر الشغل يُشتقّ ولا يُفرَض.** الحقلُ يبقى غيرَ إلزاميّ (لا نقرةَ إضافية على
 * الموظّف)، لكنّ ما يُحفَظ يجب أن يدلّ على العمل:
 *   ١) ما كتبه الموظّف صراحةً — يسبق كلَّ شيء.
 *   ٢) اسمُ المنتج الحقيقيّ (ختم Oval 55…) — دالٌّ بذاته.
 *   ٣) أوّلُ سطرٍ من نصّ التخصيص — وهو وصفُ الشغل فعلاً.
 *   ٤) المقاس/الخامة مركَّبَين.
 *   ٥) وأخيراً الاسم العامّ — لا يبقى إلّا حين لا يوجد شيءٌ آخر إطلاقاً.
 */
export function deriveWorkOrderTitle(
  data: Pick<CustomizationData, "title" | "customizationText" | "size" | "material">,
  productName: string,
): string {
  const typed = data.title.trim();
  if (typed && typed !== GENERIC_SERVICE_NAME) return typed;

  const product = productName.trim();
  if (product && product !== GENERIC_SERVICE_NAME) return product;

  const firstLine = data.customizationText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find(Boolean);
  if (firstLine) return firstLine.length > 80 ? `${firstLine.slice(0, 79)}…` : firstLine;

  const spec = [data.size.trim(), data.material.trim()].filter(Boolean).join(" — ");
  if (spec) return spec;

  return GENERIC_SERVICE_NAME;
}

export function emptyCustomization(productName: string): CustomizationData {
  return {
    // ⛔ لا نبذر الاسمَ العامّ عنواناً — يُشتقّ عند الحفظ (`deriveWorkOrderTitle`).
    title: productName.trim() === GENERIC_SERVICE_NAME ? "" : productName,
    unitPrice: "0",
    laborCost: "0",
    assignedTo: null,
    size: "",
    material: "",
    customizationText: "",
    priority: "NORMAL",
    dueDate: "",
    hasDelivery: false,
    deliveryAddress: "",
    deliveryPhone: "",
    deliveryCost: "0",
    deliveryFeeCollection: "COURIER",
    designImages: [],
    paymentReceiptImages: [],
    deposit: "0",
  };
}

function positiveIntOrNull(value: number | null | undefined): number | null {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isInteger(n) && n > 0 ? n : null;
}

/**
 * يحصر خيارات متغيّرات الوصفة بالمنتج/المتغيّر المستهدف فقط، ويمنع تسرّب
 * وصفات الفرع العامّة إلى أمر الشغل الحرّ (`variantId=0` / بلا منتج أساس) أو إلى صنف آخر.
 */
export function filterCustomizableLinesForTarget(
  lines: readonly CustomizableLineOption[] | undefined,
  target: { productId?: number | null; variantId?: number | null },
): CustomizableLineOption[] {
  if (!lines?.length) return [];
  const targetVariantId = positiveIntOrNull(target.variantId);
  const targetProductId = positiveIntOrNull(target.productId);
  if (targetVariantId != null) {
    return lines.filter(
      (line) =>
        Number(line.outputVariantId) === targetVariantId &&
        (targetProductId == null || Number(line.outputProductId) === targetProductId),
    );
  }
  if (targetProductId != null) {
    return lines.filter((line) => Number(line.outputProductId) === targetProductId);
  }
  return [];
}

/** تركيب نصّ التخصيص النهائي مع رؤوس مهيكلة (مقاس/خامة/توصيل) + ملاحظة العميل. */
export function composeCustomizationText(d: CustomizationData): string {
  const lines: string[] = [];
  const selectionSummary = formatRecipeSelectionSummary(d.recipeSelections);
  if (selectionSummary) lines.push(`[الألوان/المواد] ${selectionSummary}`);
  if (d.size.trim()) lines.push(`[المقاس] ${d.size.trim()}`);
  if (d.material.trim()) lines.push(`[الخامة] ${d.material.trim()}`);
  if (d.hasDelivery) {
    const phoneSuffix = d.deliveryPhone.trim() ? ` — هاتف المستلم: ${d.deliveryPhone.trim()}` : "";
    lines.push(`[توصيل] ${d.deliveryAddress.trim() || "—"}${phoneSuffix}`);
  }
  if (d.customizationText.trim()) {
    if (lines.length) lines.push("---");
    lines.push(d.customizationText.trim());
  }
  return lines.join("\n");
}

const SIZE_CHIPS = ["A4", "A3", "A5", "1×3 م", "2×3 م", "1×2 م", "50×70 سم"];
const MATERIAL_CHIPS = ["فينيل لامع 340غ", "ستيكر شفاف 500", "كرتون لامع 300غ", "فلكس 510غ", "أكريليك"];
const PRIORITIES: { v: CustomizationData["priority"]; label: string; cls: string }[] = [
  { v: "LOW", label: "منخفض", cls: "bg-[var(--sem-pos-bg)]0/10 text-[var(--sem-pos)] border-[var(--sem-pos)]/30 hover:bg-[var(--sem-pos-bg)]0/20" },
  { v: "NORMAL", label: "عادي", cls: "bg-[var(--sem-info)]/10 text-[var(--sem-info)] border-[var(--sem-info)]/30 hover:bg-[var(--sem-info)]/20" },
  { v: "URGENT", label: "عاجل", cls: "bg-destructive/10 text-destructive border-destructive/30 hover:bg-destructive/20" },
];

interface Props {
  open: boolean;
  productName: string;
  price: string;
  quantity?: number;
  productId?: number;
  variantId?: number;
  branchId?: number;
  isService?: boolean;
  offline?: boolean;
  conversionFactor?: number;
  initial?: CustomizationData;
  preloadedCustomizableLines?: readonly CustomizableLineOption[];
  staff?: Array<{ id: number; name: string | null; role?: string | null }>;
  canEditInternalCost?: boolean;
  /** إضافة الصنف بلا تخصيص (بسعره العادي، كصنفٍ جاهز) — غير مُمرَّرة عند تعديل تخصيصٍ موجود. */
  onAddPlain?: (recipeSelections?: RecipeLineSelectionWithMeta[]) => void;
  onCancel: () => void;
  onSave: (data: CustomizationData) => void;
}

export function CustomizationDialog({ open, productName, price, quantity = 1, productId, variantId, branchId, isService = true, offline = false, conversionFactor = 1, initial, preloadedCustomizableLines, staff = [], canEditInternalCost = false, onAddPlain, onCancel, onSave }: Props) {
  const targetVariantId = positiveIntOrNull(variantId);
  const targetProductId = positiveIntOrNull(productId);
  const targetBranchId = positiveIntOrNull(branchId);
  const hasTargetCatalogItem =
    isService !== false && (targetVariantId != null || targetProductId != null);
  const [data, setData] = useState<CustomizationData>(() => {
    const rawInit = initial ?? emptyCustomization(productName);
    return !hasTargetCatalogItem && rawInit.recipeSelections !== undefined
      ? { ...rawInit, recipeSelections: undefined }
      : rawInit;
  });
  // لقطة القيمة الأساس عند الفتح — لكشف «تغييرات غير محفوظة» قبل الإغلاق بالخطأ.
  const baselineRef = useRef<string>("");
  const customizableQueryEnabled = open && !offline && hasTargetCatalogItem;

  const customizableQ = trpc.production.recipes.customizableLineOptions.useQuery(
    customizableQueryEnabled
      ? {
          ...(targetProductId != null ? { productId: targetProductId } : {}),
          ...(targetVariantId != null ? { variantId: targetVariantId } : {}),
          ...(targetBranchId != null ? { branchId: targetBranchId } : {}),
        }
      : skipToken,
    {
      enabled: customizableQueryEnabled,
      staleTime: 30_000,
    },
  );
  const hasPreloadedLines = preloadedCustomizableLines !== undefined;
  const rawCustomizableLines = hasTargetCatalogItem
    ? (customizableQ.data?.lines ??
      (preloadedCustomizableLines ? [...preloadedCustomizableLines] : []))
    : [];
  const customizableLines = useMemo(
    () =>
      filterCustomizableLinesForTarget(rawCustomizableLines, {
        productId: targetProductId,
        variantId: targetVariantId,
      }),
    [rawCustomizableLines, targetProductId, targetVariantId],
  );
  const customizableLoading =
    customizableQueryEnabled && customizableQ.isLoading && !hasPreloadedLines;
  const customizableFailed =
    !hasPreloadedLines &&
    ((customizableQueryEnabled && customizableQ.isError) ||
      (open && offline && hasTargetCatalogItem));

  useEffect(() => {
    if (open) {
      const rawInit = initial ?? emptyCustomization(productName);
      const init =
        !hasTargetCatalogItem && rawInit.recipeSelections !== undefined
          ? { ...rawInit, recipeSelections: undefined }
          : rawInit;
      setData(init);
      baselineRef.current = JSON.stringify(init);
      setSaveError(null);
    }
  }, [open, productName, initial, hasTargetCatalogItem, targetVariantId, targetProductId]);

  const canPruneSelections =
    !hasTargetCatalogItem ||
    customizableQ.isSuccess ||
    (offline && hasPreloadedLines && !customizableFailed);

  useEffect(() => {
    if (!open || !canPruneSelections) return;
    setData((d) => {
      if (!d.recipeSelections?.length) return d;
      const pruned = pruneRecipeSelections(d.recipeSelections, customizableLines);
      if (pruned.length === d.recipeSelections.length) return d;
      const wasUntouched = JSON.stringify(d) === baselineRef.current;
      const next = { ...d, recipeSelections: pruned.length > 0 ? pruned : undefined };
      if (wasUntouched) {
        baselineRef.current = JSON.stringify(next);
      }
      return next;
    });
  }, [open, canPruneSelections, customizableLines]);

  // حارس فقد البيانات: عند محاولة إغلاق نافذة أمر شغل طويلة وفيها تعديلات، أكّد قبل التجاهل.
  async function requestClose() {
    if (JSON.stringify(data) !== baselineRef.current) {
      const ok = await confirm({
        variant: "warning",
        title: "تجاهل التغييرات؟",
        description: "لديك بيانات غير محفوظة في أمر الشغل. الإغلاق سيتجاهلها.",
        confirmText: "تجاهل والإغلاق",
        cancelText: "متابعة التحرير",
      });
      if (!ok) return;
    }
    onCancel();
  }

  const upd = <K extends keyof CustomizationData>(k: K, v: CustomizationData[K]) =>
    setData((d) => ({ ...d, [k]: v }));

  const today = new Date().toISOString().slice(0, 10);
  // الإجمالي **إضافي**: سعر المنتج الأساس + سعر التخصيص، لكل وحدة، مضروباً بالكمية.
  // ٥/٨ — أجرة التوصيل **لم تعد** تُجمَع هنا: هي تمريرٌ للمندوب لا بيعٌ، فلا تدخل سعر أمر الشغل
  // ولا الفاتورة ولا الإيراد (كانت تُجمَع فتصير إيراداً بهامش ١٠٠٪ ونقداً يُحاسَب عليه الموظّف).
  const unitTotal = D(price || 0).plus(D(data.unitPrice || 0));
  const orderTotal = unitTotal.times(Math.max(1, quantity));

  const [saveError, setSaveError] = useState<string | null>(null);

  /**
   * **الافتراضُ إخفاءُ ما لا يلزم** (بلاغ المالك ١/٩/٢٦: «النافذة طويلة ومزدحمة»). أربعةَ عشرَ
   * حقلاً دفعةً واحدة تجعل الاختياريَّ يبدو مطلوباً، والموظّفُ يتردّد أمام نموذجٍ لا يعرف أين
   * ينتهي. الإلزاميُّ حقلان، فليكن الظاهرُ افتراضاً هو الإلزاميّ وما يصف الشغل.
   *
   * ⚠️ **ويُفتَح تلقائياً متى حمل المطويُّ قيمةً** — إخفاءُ بياناتٍ مكتوبةٍ خلف طيٍّ مغلق
   * أسوأ من الازدحام: يعدّل الموظّف بنداً فلا يرى مقاسَه ولا موعدَه فيظنّهما فارغَين.
   */
  const extrasFilled =
    data.size.trim() !== "" ||
    data.material.trim() !== "" ||
    data.dueDate !== "" ||
    data.priority !== "NORMAL" ||
    data.assignedTo != null ||
    data.hasDelivery ||
    D(data.laborCost || 0).gt(0) ||
    data.designImages.length > 0;
  const [showExtras, setShowExtras] = useState(false);
  useEffect(() => { if (open) setShowExtras(extrasFilled); }, [open]); // eslint-disable-line react-hooks/exhaustive-deps
  const extrasCount =
    (data.size.trim() ? 1 : 0) +
    (data.material.trim() ? 1 : 0) +
    (data.dueDate ? 1 : 0) +
    (data.priority !== "NORMAL" ? 1 : 0) +
    (data.assignedTo != null ? 1 : 0) +
    (data.hasDelivery ? 1 : 0) +
    (D(data.laborCost || 0).gt(0) ? 1 : 0) +
    data.designImages.length;

  /** ما سيُحفَظ فعلاً — يُعرَض حيّاً في الحقل كي لا يُفاجَأ الموظّف بعنوانٍ لم يكتبه. */
  const derivedTitle = deriveWorkOrderTitle(data, productName);
  /**
   * **الاسمُ العامّ يُعامَل كفراغٍ في العرض أيضاً** (مراجعة Codex P2) — لا في الاشتقاق وحده.
   *
   * بندٌ قديمٌ محفوظٌ بعنوان «خدمة / أمر شغل» — وهو بالضبط السجلّ الذي تستهدفه هذه الشريحة —
   * يصل بقيمةٍ **غير فارغة**، فتحجب القيمةُ الـplaceholder ويختفي سطرُ المعاينة، بينما
   * `deriveWorkOrderTitle` تتخطّاه عند الحفظ وتكتب المشتقّ. النتيجة: يفتح الموظّف البند فيرى
   * الاسمَ العامّ، يحفظ، فيتغيّر عنوانُ الأمر إلى نصٍّ **لم يره قطّ**. وهو عينُ العطب الذي
   * تعالجه الشريحة: شاشةٌ تعرض غيرَ ما ستحفظ.
   */
  const titleIsPlaceholder =
    data.title.trim() === "" || data.title.trim() === GENERIC_SERVICE_NAME;

  function handleSave() {
    setSaveError(null);
    if (customizableLoading) {
      setSaveError("يرجى الانتظار حتى يكتمل تحميل خيارات الألوان والمتغيرات للمادة");
      return;
    }
    if (customizableFailed) {
      setSaveError("تعذّر تحميل خيارات الألوان والمتغيرات للمادة؛ اضغط إعادة المحاولة قبل الحفظ");
      return;
    }
    const cleanedSelections = canPruneSelections
      ? pruneRecipeSelections(data.recipeSelections, customizableLines)
      : (data.recipeSelections ?? []);
    if (customizableLines.length > 0 && !areAllCustomizableLinesSelected(customizableLines, cleanedSelections)) {
      setSaveError("اختر اللون/المتغير المطلوب لكل مادة قبل الحفظ");
      return;
    }
    // ⛔ العنوانُ لم يعد حاجزاً (بلاغ المالك ١/٩/٢٦): يُشتقّ من سياق الطلب بدل أن يُطلَب.
    if (unitTotal.lte(0)) {
      setSaveError("السعر الإجمالي للوحدة (سعر المنتج + سعر التخصيص) يجب أن يكون أكبر من صفر");
      return;
    }
    if (D(data.laborCost || 0).lt(0)) {
      setSaveError("تكلفة العمل لا يمكن أن تكون سالبة");
      return;
    }
    if (D(data.deliveryCost || 0).lt(0)) {
      setSaveError("تكلفة التوصيل لا يمكن أن تكون سالبة");
      return;
    }
    if (
      data.hasDelivery &&
      (data.deliveryFeeCollection === "SHOP" || data.deliveryFeeCollection === "COUNTER") &&
      D(data.deliveryCost || 0).lte(0)
    ) {
      setSaveError(
        data.deliveryFeeCollection === "SHOP"
          ? "التوصيل على المكتبة يتطلب إدخال أجرة جهة التوصيل (أكبر من صفر) ليتم استقطاعها أو دفعها للجهة"
          : "قبض الأجرة الآن في الاستقبال يتطلب إدخال مبلغ أجرة أكبر من صفر",
      );
      return;
    }
    if (cleanedSelections.length === 0 && data.recipeSelections === undefined) {
      onSave({ ...data, title: derivedTitle });
      return;
    }
    const { recipeSelections: _prevSelections, ...baseData } = data;
    onSave({
      ...baseData,
      title: derivedTitle,
      ...(cleanedSelections.length > 0 ? { recipeSelections: cleanedSelections } : {}),
    });
  }

  return (
    <Dialog open={open} onOpenChange={(o) => { if (!o) void requestClose(); }}>
      <DialogContent dir="rtl" className="sm:max-w-2xl max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-base">
            <span className="grid size-5 place-items-center rounded-full bg-primary text-[10px] text-primary-foreground">٣</span>
            <Palette aria-hidden className="size-5 text-violet-600" />
            تفاصيل الخدمة وأمر الشغل: {productName}
          </DialogTitle>
        </DialogHeader>

        <div className="space-y-4 py-2">
          {/* العنوان */}
          <div className="space-y-1.5">
            <Label htmlFor="cz-title" className="text-xs">عنوان أمر الشغل</Label>
            <Input
              id="cz-title"
              value={titleIsPlaceholder ? "" : data.title}
              onChange={(e) => upd("title", e.target.value)}
              placeholder={derivedTitle}
              className="text-sm"
            />
            {titleIsPlaceholder && (
              <p className="text-[11px] text-muted-foreground">
                سيُحفَظ باسم «{derivedTitle}» — اكتب عنواناً إن أردت غيره.
              </p>
            )}
          </div>

          {/* السعر — الحقل الإلزاميّ الوحيد بعد العنوان. */}
          <div className="grid grid-cols-1 gap-3">
            <div className="space-y-1.5">
              <Label htmlFor="cz-price" className="text-xs">أجرة التخصيص للقطعة *</Label>
              <MoneyInput
                id="cz-price"
                value={data.unitPrice}
                onChange={(v) => upd("unitPrice", v)}
                ariaLabel="أجرة التخصيص للقطعة"
                className="text-sm"
              />
              <p className="text-[11px] text-muted-foreground">
                فوق سعر المنتج ({fmt(price || "0")} د.ع) = <span className="font-bold tabular-nums" dir="ltr">{fmt(unitTotal.toString())}</span> د.ع / وحدة
              </p>
            </div>
          </div>

          {/* اختيار ألوان/متغيرات المواد عند الطلب أو الخامات المستهلكة للخدمات المخصصة */}
          {customizableLoading && (
            <div className="flex items-center gap-2 rounded-lg border bg-muted/20 px-3 py-2.5 text-xs text-muted-foreground">
              <Loader2 aria-hidden className="size-4 animate-spin text-primary" />
              <span>{ACTION_LABELS.loading}</span>
            </div>
          )}
          {customizableFailed && (
            <div
              role="alert"
              className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-destructive/40 bg-destructive/5 px-3 py-2.5 text-xs text-destructive"
            >
              <span className="inline-flex items-center gap-1.5 font-semibold">
                <AlertCircle aria-hidden className="size-4 shrink-0" />
                <span>تعذّر تحميل خيارات الألوان والمتغيرات لهذا الصنف</span>
              </span>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => void customizableQ.refetch()}
                className="h-7 gap-1 px-2 text-xs"
              >
                <RefreshCw aria-hidden className="size-3.5" />
                <span>{ACTION_LABELS.retry}</span>
              </Button>
            </div>
          )}
          {customizableLines.length > 0 && (
            <RecipeVariantSelectorList
              lines={customizableLines}
              selections={data.recipeSelections}
              onChange={(next) => upd("recipeSelections", next)}
              quantity={quantity}
              conversionFactor={conversionFactor}
              allowShortageIntake
            />
          )}
          {!customizableLoading && !customizableFailed && (!variantId || variantId === 0 || customizableLines.length === 0) && (
            <CustomizationMaterialsPicker
              branchId={branchId}
              value={data.selectedMaterials}
              onChange={(next) => upd("selectedMaterials", next)}
            />
          )}

          {/* نصّ التخصيص */}
          <div className="space-y-1.5">
            <Label htmlFor="cz-text" className="text-xs inline-flex items-center gap-1">
              <FileText aria-hidden className="size-3.5" /> نصّ التخصيص / تفاصيل العمل المطلوب
            </Label>
            <Textarea
              id="cz-text"
              value={data.customizationText}
              onChange={(e) => upd("customizationText", e.target.value)}
              placeholder="مثال: تصميم الافتتاح الكبير + خصومات 30% + شعار المطعم + موقع وهاتف."
              rows={4}
              className="text-sm resize-y"
            />
          </div>

          {/* ── تفاصيل إضافية — مطويّةٌ افتراضاً ─────────────────────────────── */}
          <div className="rounded-lg border">
            <button
              type="button"
              onClick={() => setShowExtras((v) => !v)}
              aria-expanded={showExtras}
              className="flex w-full items-center justify-between px-3 py-2 text-xs font-bold hover:bg-muted/50"
            >
              <span className="inline-flex items-center gap-1.5">
                <ChevronDown aria-hidden className={cn("size-4 transition-transform", showExtras && "rotate-180")} />
                تفاصيل إضافية (اختيارية)
              </span>
              {!showExtras && extrasCount > 0 && (
                <span className="rounded-full bg-primary/10 px-2 py-0.5 text-[11px] font-extrabold text-primary">
                  {extrasCount} مُعبَّأة
                </span>
              )}
              {!showExtras && extrasCount === 0 && (
                <span className="text-[11px] font-normal text-muted-foreground">مقاس · خامة · موعد · أولوية · منفّذ · توصيل · صور</span>
              )}
            </button>
            {showExtras && (
              <div className="space-y-4 border-t p-3">
                <div className={cn("grid grid-cols-1 gap-3", canEditInternalCost ? "sm:grid-cols-2" : "")}>
            {canEditInternalCost && (
              <div className="space-y-1.5">
                <Label htmlFor="cz-labor" className="text-xs">تكلفة العمل الداخلية</Label>
                <MoneyInput
                  id="cz-labor"
                  value={data.laborCost}
                  onChange={(v) => upd("laborCost", v)}
                  ariaLabel="تكلفة العمل الداخلية"
                  className="text-sm"
                />
              </div>
            )}
            <div className="space-y-1.5">
              <Label htmlFor="cz-assignee" className="inline-flex items-center gap-1 text-xs">
                <UserRound aria-hidden className="size-3.5" /> المنفّذ المسؤول
              </Label>
              <select
                id="cz-assignee"
                value={data.assignedTo ?? ""}
                onChange={(e) => upd("assignedTo", e.target.value ? Number(e.target.value) : null)}
                className="h-9 w-full rounded-md border border-input bg-transparent px-3 text-sm shadow-xs"
              >
                <option value="">غير مسند — يسحبه فني المطبعة من محطة التنفيذ</option>
                {staff.map((member) => (
                  <option key={member.id} value={member.id}>
                    {member.name ?? `موظف #${member.id}`}
                  </option>
                ))}
              </select>
            </div>
                </div>
          {/* المقاس + الخامة */}
          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <Label htmlFor="cz-size" className="text-xs inline-flex items-center gap-1">
                <Ruler aria-hidden className="size-3.5" /> المقاس
              </Label>
              <Input
                id="cz-size"
                value={data.size}
                onChange={(e) => upd("size", e.target.value)}
                placeholder="1×3 م"
                className="text-sm"
              />
              <div className="flex flex-wrap gap-1.5 pt-1">
                {SIZE_CHIPS.map((s) => (
                  <button
                    key={s}
                    type="button"
                    onClick={() => upd("size", s)}
                    className="px-2 py-0.5 text-[11px] border rounded-md bg-muted/40 hover:bg-muted"
                  >
                    {s}
                  </button>
                ))}
              </div>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="cz-material" className="text-xs inline-flex items-center gap-1">
                <Layers aria-hidden className="size-3.5" /> الخامة
              </Label>
              <Input
                id="cz-material"
                value={data.material}
                onChange={(e) => upd("material", e.target.value)}
                placeholder="فينيل لامع 340غ"
                className="text-sm"
              />
              <div className="flex flex-wrap gap-1.5 pt-1">
                {MATERIAL_CHIPS.map((m) => (
                  <button
                    key={m}
                    type="button"
                    onClick={() => upd("material", m)}
                    className="px-2 py-0.5 text-[11px] border rounded-md bg-muted/40 hover:bg-muted"
                  >
                    {m}
                  </button>
                ))}
              </div>
            </div>
          </div>

          {/* الأولوية + موعد التسليم */}
          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <Label className="text-xs">الأولوية</Label>
              <div className="flex gap-1.5">
                {PRIORITIES.map((p) => (
                  <button
                    key={p.v}
                    type="button"
                    onClick={() => upd("priority", p.v)}
                    className={cn(
                      "flex-1 px-3 py-1.5 text-xs font-bold border rounded-md transition-colors",
                      p.cls,
                      data.priority === p.v ? "ring-2 ring-offset-1" : "opacity-70",
                    )}
                  >
                    {p.label}
                  </button>
                ))}
              </div>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="cz-due" className="text-xs">موعد التسليم</Label>
              <Input
                id="cz-due"
                type="date"
                min={today}
                value={data.dueDate}
                onChange={(e) => upd("dueDate", e.target.value)}
                className="text-sm"
                dir="ltr"
              />
            </div>
          </div>

          {/* التوصيل */}
          <div className="space-y-2 rounded-lg border p-3 bg-muted/30">
            <label className="flex items-center gap-2 text-xs font-semibold cursor-pointer select-none">
              <input
                type="checkbox"
                checked={data.hasDelivery}
                onChange={(e) => upd("hasDelivery", e.target.checked)}
                className="size-4"
              />
              <Truck aria-hidden className="size-4" /> توصيل للعميل
            </label>
            {data.hasDelivery && (
              <div className="space-y-2 pt-1">
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                  <Input
                    value={data.deliveryAddress}
                    onChange={(e) => upd("deliveryAddress", e.target.value)}
                    placeholder="عنوان التوصيل"
                    className="text-sm sm:col-span-2"
                  />
                  <MoneyInput
                    value={data.deliveryCost}
                    onChange={(v) => upd("deliveryCost", v)}
                    placeholder="أجرة التوصيل"
                    className="text-sm"
                    ariaLabel="أجرة التوصيل"
                  />
                </div>
                {/* ٥/٨ — مَن يقبض الأجرة: قرارٌ لكلّ طلب. الأجرة **لا** تدخل الفاتورة أبداً؛
                    هذا المفتاح يحدّد أين يمرّ نقدُها فقط، فيبقى الدرج مطابقاً عند الإغلاق. */}
                <div className="space-y-1">
                  <Label className="text-[11px] font-normal text-muted-foreground">مَن يقبض الأجرة؟</Label>
                  <div className="flex gap-1.5">
                    {(
                      [
                        { v: "COURIER" as const, label: "يدفعها الزبون للمندوب", hint: "عند التسليم" },
                        { v: "COUNTER" as const, label: "يدفعها الزبون الان", hint: "مع الفاتورة (امانة للمندوب)" },
                        ...(canEditInternalCost
                          ? [{ v: "SHOP" as const, label: "مجانا للزبون", hint: "تتحملها المكتبة" }]
                          : data.deliveryFeeCollection === "SHOP"
                            ? [{ v: "SHOP" as const, label: "مجانا للزبون", hint: "تتحملها المكتبة" }]
                            : []),
                      ]
                    ).map((opt) => (
                      <button
                        key={opt.v}
                        type="button"
                        onClick={() => upd("deliveryFeeCollection", opt.v)}
                        aria-pressed={data.deliveryFeeCollection === opt.v}
                        className={`flex-1 rounded-md border-[1.5px] px-2 py-1.5 text-[11px] font-bold leading-tight ${
                          data.deliveryFeeCollection === opt.v
                            ? "border-primary bg-primary/10 text-primary"
                            : "bg-card hover:bg-muted"
                        }`}
                      >
                        {opt.label}
                        <span className="block text-[10px] font-normal text-muted-foreground">{opt.hint}</span>
                      </button>
                    ))}
                  </div>
                </div>
                <div className="space-y-1">
                  <Label htmlFor="cz-delivery-phone" className="text-[11px] font-normal text-muted-foreground">
                    هاتف المستلم <span className="text-muted-foreground/70">(إن اختلف عن هاتف العميل)</span>
                  </Label>
                  <IntlPhoneInput
                    id="cz-delivery-phone"
                    value={data.deliveryPhone}
                    onChange={(v) => upd("deliveryPhone", v)}
                    ariaLabel="هاتف مستلم التوصيل"
                    className="text-sm"
                  />
                </div>
              </div>
            )}
          </div>

          {/* صور النموذج */}
          <div className="space-y-1.5">
            <Label className="text-xs flex items-center justify-between">
              <span className="inline-flex items-center gap-1">
                <ImageIcon aria-hidden className="size-3.5" /> صور النموذج / المرفقات
              </span>
              <span className="text-[10px] text-muted-foreground font-normal">حد أقصى ١٠ صور</span>
            </Label>
            <ImageUploader value={data.designImages} onChange={(v) => upd("designImages", v)} maxItems={10} />
          </div>

              </div>
            )}
          </div>

          {/* الدفع يُحصّل مرة واحدة من لوحة الطلب، لا داخل كل بند. */}
          <div className="rounded-lg border bg-primary/5 p-3 space-y-2">
            <div className="flex items-center justify-between text-xs">
              <span className="text-muted-foreground">سعر الوحدة: منتج {fmt(price || "0")} + تخصيص {fmt(data.unitPrice || "0")} =</span>
              <span className="font-bold tabular-nums" dir="ltr">{fmt(unitTotal.toString())} د.ع</span>
            </div>
            <div className="flex items-center justify-between text-xs">
              <span className="text-muted-foreground">قطع مخصصة: {formatQuantity(quantity)} · إجمالي البند:</span>
              <span className="font-bold tabular-nums" dir="ltr">{fmt(orderTotal.toString())} د.ع</span>
            </div>
            {data.hasDelivery && D(data.deliveryCost || 0).gt(0) && (
              <div className="flex items-center justify-between border-t pt-2 text-xs">
                <span className="text-muted-foreground">
                  أجرة توصيل ({data.deliveryFeeCollection === "COUNTER" ? "تُقبض الآن أمانةً" : data.deliveryFeeCollection === "SHOP" ? "على المكتبة" : "يقبضها المندوب"}) — خارج الفاتورة:
                </span>
                <span className="font-bold tabular-nums text-muted-foreground" dir="ltr">{fmt(data.deliveryCost)} د.ع</span>
              </div>
            )}
            <p className="border-t pt-2 text-[11px] text-muted-foreground">
              الدفع والتسوية عند الاستلام مباشرةً أو عبر مندوب التوصيل.
            </p>
          </div>
        </div>

        {saveError && (
          <div role="alert" className="rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2 text-xs font-bold text-destructive">
            {saveError}
          </div>
        )}

        <DialogFooter className="gap-2 sm:gap-2">
          <Button variant="outline" onClick={onCancel} size="sm">إلغاء</Button>
          {onAddPlain && (
            <Button
              type="button"
              variant="outline"
              onClick={() => {
                if (customizableLoading) {
                  setSaveError("يرجى الانتظار حتى يكتمل تحميل خيارات الألوان والمتغيرات للمادة");
                  return;
                }
                if (customizableFailed) {
                  setSaveError("تعذّر تحميل خيارات الألوان والمتغيرات للمادة؛ اضغط إعادة المحاولة قبل الإضافة");
                  return;
                }
                const cleanedPlainSelections = canPruneSelections
                  ? pruneRecipeSelections(data.recipeSelections, customizableLines)
                  : (data.recipeSelections ?? []);
                if (customizableLines.length > 0 && !areAllCustomizableLinesSelected(customizableLines, cleanedPlainSelections)) {
                  setSaveError("اختر اللون/المتغير المطلوب لكل مادة قبل الإضافة");
                  return;
                }
                onAddPlain(cleanedPlainSelections.length ? cleanedPlainSelections : undefined);
              }}
              size="sm"
              className="inline-flex items-center gap-1"
              title={`إضافة القطعة كصنفٍ جاهز بسعرها العادي (${fmt(price || "0")} د.ع) بلا تخصيص`}
            >
              <Package aria-hidden className="size-4" /> إضافة بلا تخصيص ({fmt(price || "0")})
            </Button>
          )}
          <Button onClick={handleSave} size="sm" className="inline-flex items-center gap-1">
            <Check aria-hidden className="size-4" /> حفظ التخصيص
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
