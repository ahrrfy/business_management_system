/**
 * **عنوانُ أمر الشغل يُشتقّ ولا يُفرَض** (بلاغ المالك ١/٩/٢٦).
 *
 * كان الحقلُ إلزامياً (`disabled={!data.title.trim()}`) ومبذوراً باسم سطر السلّة — فالخدمةُ
 * الحرّة تُبذَر بالاسم العامّ «خدمة / أمر شغل»، وهو نصٌّ **غير فارغ** فيمرّ الحفظُ به كما هو.
 * النتيجة في لوحة أوامر الشغل: بطاقاتٌ عمياء لا يُعرَف صاحبُها ولا شغلُها (ظاهرةٌ في لقطة
 * المالك). فصار الحقلُ اختيارياً ويُشتقّ ما يُحفَظ من سياق الطلب.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  GENERIC_SERVICE_NAME,
  composeCustomizationText,
  deriveWorkOrderTitle,
  emptyCustomization,
  filterCustomizableLinesForTarget,
} from "./CustomizationDialog";
import type { CustomizableLineOption } from "@/components/recipe/RecipeVariantSelectorList";

const base = { title: "", customizationText: "", size: "", material: "" };

describe("اشتقاق عنوان أمر الشغل", () => {
  it("ما كتبه الموظّف يسبق كلَّ شيء", () => {
    expect(
      deriveWorkOrderTitle({ ...base, title: "  درع تكريم  ", customizationText: "نصّ" }, "ختم Oval 55"),
    ).toBe("درع تكريم");
  });

  it("اسمُ المنتج الحقيقيّ دالٌّ بذاته فيُستعمَل عنواناً", () => {
    expect(deriveWorkOrderTitle(base, "ختم Oval 55")).toBe("ختم Oval 55");
  });

  it("⭐ الاسمُ العامّ لا يُقبَل عنواناً — لا مبذوراً ولا مكتوباً", () => {
    // الخدمة الحرّة: اسمُ السطر عامّ، ووصفُ الشغل في نصّ التخصيص.
    expect(
      deriveWorkOrderTitle(
        { ...base, customizationText: "بنر افتتاح مطعم الشام" },
        GENERIC_SERVICE_NAME,
      ),
    ).toBe("بنر افتتاح مطعم الشام");
    // وحتى لو وصل الاسمُ العامّ في حقل العنوان نفسه (بذرةٌ قديمة) يُتخطّى.
    expect(
      deriveWorkOrderTitle(
        { ...base, title: GENERIC_SERVICE_NAME, customizationText: "ختم دائري" },
        GENERIC_SERVICE_NAME,
      ),
    ).toBe("ختم دائري");
  });

  it("يأخذ أوّلَ سطرٍ ذي محتوى من نصّ التخصيص ويقصّه عند ٨٠ محرفاً", () => {
    expect(
      deriveWorkOrderTitle(
        { ...base, customizationText: "\n\n  لافتة محل  \nتفاصيل أخرى" },
        GENERIC_SERVICE_NAME,
      ),
    ).toBe("لافتة محل");

    const long = "ل".repeat(120);
    const out = deriveWorkOrderTitle({ ...base, customizationText: long }, GENERIC_SERVICE_NAME);
    expect(out).toHaveLength(80);
    expect(out.endsWith("…")).toBe(true);
  });

  it("يسقط على المقاس والخامة قبل الاسم العامّ", () => {
    expect(
      deriveWorkOrderTitle({ ...base, size: "1×3 م", material: "فينيل" }, GENERIC_SERVICE_NAME),
    ).toBe("1×3 م — فينيل");
  });

  it("والاسمُ العامّ آخرُ الملاذات — حين لا يوجد شيءٌ إطلاقاً", () => {
    expect(deriveWorkOrderTitle(base, GENERIC_SERVICE_NAME)).toBe(GENERIC_SERVICE_NAME);
  });

  it("⛔ لا يُبذَر الاسمُ العامّ في حقل العنوان أصلاً", () => {
    expect(emptyCustomization(GENERIC_SERVICE_NAME).title).toBe("");
    expect(emptyCustomization("ختم Oval 55").title).toBe("ختم Oval 55");
  });
});

describe("عقد نافذة التخصيص", () => {
  const source = readFileSync(new URL("./CustomizationDialog.tsx", import.meta.url), "utf8");

  it("⭐ العنوان لم يعد يحجب الحفظ، والمحفوظ هو المشتقّ", () => {
    expect(source).not.toContain('disabled={!data.title.trim()}');
    expect(source).not.toContain("عنوان أمر الشغل مطلوب");
    expect(source).toContain("onSave({ ...data, title: derivedTitle })");
    // ويُعرَض حيّاً قبل الحفظ — لا عنوانَ يُفاجئ الموظّف.
    expect(source).toContain("placeholder={derivedTitle}");
  });

  it("⭐ الاسمُ العامّ يُعامَل كفراغٍ في العرض أيضاً (مراجعة Codex P2)", () => {
    // بندٌ قديمٌ محفوظٌ بالاسم العامّ كان يَحجب الـplaceholder ويُخفي المعاينة، ثمّ يُحفَظ
    // بعنوانٍ مشتقٍّ لم يره الموظّف — شاشةٌ تعرض غيرَ ما ستحفظ.
    expect(source).toContain("data.title.trim() === GENERIC_SERVICE_NAME");
    expect(source).toContain('value={titleIsPlaceholder ? "" : data.title}');
    expect(source).toContain("{titleIsPlaceholder && (");
    expect(source).not.toContain("{!data.title.trim() && (");
  });

  it("⭐ الاختياريّ مطويٌّ افتراضاً ويُفتَح تلقائياً متى حمل قيمة", () => {
    expect(source).toContain("تفاصيل إضافية (اختيارية)");
    expect(source).toContain("const [showExtras, setShowExtras] = useState(false)");
    expect(source).toContain("setShowExtras(extrasFilled)");
    // وعدّادٌ يمنع إخفاءَ بياناتٍ مكتوبةٍ بلا أثرٍ ظاهر.
    expect(source).toContain("مُعبَّأة");
  });

  it("يعرض اختيار متغيّر/لون الوصفة فوق طيّ الإضافات ويُلزمه قبل الحفظ", () => {
    const selectorIdx = source.indexOf("<RecipeVariantSelectorList");
    const extrasIdx = source.indexOf("تفاصيل إضافية (اختيارية)");
    expect(selectorIdx).toBeGreaterThan(-1);
    expect(extrasIdx).toBeGreaterThan(selectorIdx);
    expect(source).toContain("areAllCustomizableLinesSelected");

    const text = composeCustomizationText({
      ...emptyCustomization("دفتر"),
      recipeSelections: [
        { recipeLineId: 7, variantId: 22, materialName: "غلاف جلد", label: "أحمر", color: "أحمر", colorHex: "#dc2626" },
      ],
      customizationText: "شعار ذهبي",
    });
    expect(text).toContain("[الألوان/المواد] غلاف جلد: أحمر");
    expect(text).toContain("شعار ذهبي");
  });

  it("لا يمرّر الحفظ أو الإضافة الجاهزة بصمت أثناء تحميل خيارات الألوان أو عند تعذّر جلبها", () => {
    expect(source).toContain("preloadedCustomizableLines");
    expect(source).toContain("preloadedCustomizableLines !== undefined");
    expect(source).toContain("if (customizableLoading)");
    expect(source).toContain("if (customizableFailed)");
    expect(source).toContain("تعذّر تحميل خيارات الألوان والمتغيرات لهذا الصنف");
    expect(source).toContain("!customizableLoading && !customizableFailed");
  });

  it("يعزل استعلام متغيّرات الوصفة عبر skipToken وتصفية الهدف فلا تتسرّب وصفة الكانسون إلى كل أمر شغل", () => {
    expect(source).toContain("skipToken");
    expect(source).toContain("filterCustomizableLinesForTarget");
    const cansonLine: CustomizableLineOption = {
      recipeId: 1,
      outputProductId: 10,
      outputVariantId: 20,
      recipeLineId: 9913,
      inputProductId: 300,
      defaultInputVariantId: 1627,
      materialName: "ورق كانسون قياس 50×70",
      qtyPerOutputBase: "1.0000",
      options: [
        { variantId: 1627, label: "أسود", color: "أسود", colorHex: "#111827", availableBase: 45 },
      ],
    };
    const leatherNotebookLine: CustomizableLineOption = {
      recipeId: 2,
      outputProductId: 30,
      outputVariantId: 40,
      recipeLineId: 9914,
      inputProductId: 400,
      defaultInputVariantId: 1701,
      materialName: "غلاف جلد",
      qtyPerOutputBase: "1.0000",
      options: [
        { variantId: 1701, label: "أحمر", color: "أحمر", colorHex: "#dc2626", availableBase: 12 },
      ],
    };
    const branchLines = [cansonLine, leatherNotebookLine];

    // ١) أمر شغل حرّ («إضافة خدمة / أمر شغل») بلا منتج أو بمتغيّر 0/سالب/NaN => لا خيارات ألوان إطلاقاً
    expect(filterCustomizableLinesForTarget(branchLines, {})).toEqual([]);
    expect(filterCustomizableLinesForTarget(branchLines, { variantId: 0, productId: 0 })).toEqual([]);
    expect(filterCustomizableLinesForTarget(branchLines, { variantId: -1, productId: null })).toEqual([]);
    expect(filterCustomizableLinesForTarget(branchLines, { variantId: Number.NaN, productId: undefined })).toEqual([]);

    // ٢) منتج/أمر شغل بلا ألوان أو اختيارات وصفة => فارغ تماماً ولا يظهر له الكانسون
    expect(filterCustomizableLinesForTarget(branchLines, { productId: 50, variantId: 105 })).toEqual([]);

    // ٣) متغيّر شقيق لنفس المنتج لا يملك وصفة لا يرث وصفة المتغيّر الآخر عند تحديد variantId
    expect(filterCustomizableLinesForTarget(branchLines, { productId: 30, variantId: 41 })).toEqual([]);

    // ٤) كل منتج له متغيّراته الخاصّة به فقط (الدفتر يعرض غلاف الجلد فقط، والكانسون يعرض الكانسون فقط)
    expect(filterCustomizableLinesForTarget(branchLines, { productId: 30, variantId: 40 })).toEqual([
      leatherNotebookLine,
    ]);
    expect(filterCustomizableLinesForTarget(branchLines, { productId: 30 })).toEqual([
      leatherNotebookLine,
    ]);
    expect(filterCustomizableLinesForTarget(branchLines, { productId: 10, variantId: 20 })).toEqual([
      cansonLine,
    ]);
    // ٥) تضارب productId مع variantId لمنتج آخر لا يسرّب وصفة المتغيّر الدخيل
    expect(filterCustomizableLinesForTarget(branchLines, { productId: 50, variantId: 20 })).toEqual([]);
    expect(filterCustomizableLinesForTarget(undefined, { productId: 10, variantId: 20 })).toEqual([]);
    expect(filterCustomizableLinesForTarget([], { productId: 10, variantId: 20 })).toEqual([]);
  });
});
