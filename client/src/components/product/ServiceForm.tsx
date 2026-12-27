import { useCatalogPeopleOperationAccess } from "@/lib/catalogPeopleOperationAccess";
import { useEffect, useMemo, useRef, useState } from "react";
import { useLocation } from "wouter";
import { AlertCircle, FileSpreadsheet, Plus, Printer, ReceiptText, ShoppingCart, Users, X, Search } from "lucide-react";
import { AppSelect } from "@/components/ui/AppSelect";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { RecordForm } from "@/components/form/RecordForm";
import {
  PostSaveProductBanner,
  type PostSaveProductSummary,
} from "@/components/product/PostSaveProductBanner";
import { UnifiedSearchInput } from "@/components/search/UnifiedSearchInput";
import { MoneyInput } from "@/components/form/MoneyInput";
import { NumberInput } from "@/components/form/NumberInput";
import { Switch } from "@/components/ui/switch";
import { Badge } from "@/components/ui/badge";
import { Field, MarginBadge } from "@/components/product/variantBits";
import { trpc, type RouterOutputs } from "@/lib/trpc";
import { D, round2 } from "@/lib/money";
import { toArabicDigits } from "@/lib/variants";
import { categoryOptionElements } from "@/lib/categoryTree";
import { checkVariantSanity } from "@shared/priceSanity";

/**
 * ServiceForm — تعريف بند خدمة وتوجيهه لنقطة بيع الطباعة.
 *
 * شريحة print-catalog: المالك يختار «خِدمة» بدل «سلعة»، فيُعرَّف بَند خِدمي أحاديّ المتغيّر
 * (اسم + وحدة + أسعار الفئات) مع:
 *  - توجيه العرض: نقطة بيع الطباعة (productType=PRINT_SERVICE) ⇒ يَظهر فوراً في شبكة الطباعة.
 *  - بند بلا مخزون: تُستهلك وصفته عند البيع.
 *  - ناتج مخزني: يمكن شراؤه أو إنتاجه؛ تُستهلك الوصفة في الإنتاج ويُخصم الناتج عند البيع.
 *
 * يُرسِل إلى `catalog.createProduct` بمتغيّر واحد + الراية printService + recipe[].
 */

type MaterialRow = RouterOutputs["catalog"]["materialsForRecipe"][number];
type RecipeLine = {
  key: number;
  variantId: number | "";
  qty: string;
  /** لقطة اسم المادة المختارة — لعرضها في الحقل بعد الاختيار (typeahead يُفرَّغ). */
  picked: MaterialRow | null;
};

const tierLabel = { RETAIL: "مفرد", WHOLESALE: "جملة", GOVERNMENT: "حكومي" } as const;

/**
 * منتقي مادة خام (typeahead) — بحث ديناميكيّ بدل قائمة أبجدية ثابتة محدودة بـ100.
 * كل نقر يفتح البحث، والمستخدم يكتب «ورق» / «حبر» فيصل للمادة مهما كان الكتالوج كبيراً.
 */
function MaterialPicker({
  value,
  onPick,
}: {
  value: MaterialRow | null;
  onPick: (m: MaterialRow) => void;
}) {
  const { can } = useCatalogPeopleOperationAccess();
  const [q, setQ] = useState("");
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  // إغلاق عند النقر خارج المنتقي.
  useEffect(() => {
    function onDoc(e: MouseEvent) {
      if (!ref.current) return;
      if (!ref.current.contains(e.target as Node)) setOpen(false);
    }
    document.addEventListener("mousedown", onDoc);
    return () => document.removeEventListener("mousedown", onDoc);
  }, []);

  const res = trpc.catalog.materialsForRecipe.useQuery(
    { query: q.trim(), limit: 50 },
    { enabled: can("catalog.materialsForRecipe") && (open) }
  );

  const items = res.data ?? [];
  const label = value
    ? `${value.productName}${value.variantName ? ` — ${value.variantName}` : ""} (${value.unitName})`
    : "";

  return (
    <div ref={ref} className="relative md:col-span-7">
      <UnifiedSearchInput
        value={open ? q : label}
        onFocus={() => setOpen(true)}
        onChange={(val) => {
          setQ(val);
          setOpen(true);
        }}
        placeholder={value ? "" : "ابحث عن مادة خام (ورق/حبر/…)"}
        aria-label="بحث عن مادة خام"
        size="compact"
        debounceMs={180}
        barcode={false}
      />
      {open && (
        <div className="absolute z-20 mt-1 w-full min-w-[260px] max-h-64 overflow-auto rounded-md border bg-popover shadow-md">
          {res.isFetching && (
            <div className="p-2 text-center text-2xs text-muted-foreground">جارٍ البحث…</div>
          )}
          {!res.isFetching && items.length === 0 && (
            <div className="p-3 text-center text-2xs text-muted-foreground">
              {q.trim() ? "لا نتائج — جرّب كلمة أخرى." : "اكتب للبحث عن مادةٍ خامّة (سلعة مخزنيّة)."}
            </div>
          )}
          {items.map((m) => (
            <button
              key={m.variantId}
              type="button"
              onClick={() => {
                onPick(m);
                setQ("");
                setOpen(false);
              }}
              className="block w-full px-3 py-2 text-right text-sm hover:bg-accent"
            >
              <div className="font-medium">
                {m.productName}
                {m.variantName ? <span className="text-muted-foreground"> — {m.variantName}</span> : null}
              </div>
              <div className="mt-0.5 flex justify-between text-2xs text-muted-foreground" dir="ltr">
                <span>{m.sku}</span>
                <span>{m.unitName}</span>
              </div>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

export default function ServiceForm() {
  const { can } = useCatalogPeopleOperationAccess();
  const [, navigate] = useLocation();
  const utils = trpc.useUtils();
  const categoriesQ = trpc.catalog.categories.useQuery(undefined, { enabled: can("catalog.categories") });

  const [name, setName] = useState("");
  const [categoryId, setCategoryId] = useState<number | "">("");
  const [unitName, setUnitName] = useState("خدمة");
  const [sku, setSku] = useState("");
  const [retail, setRetail] = useState("");
  const [wholesale, setWholesale] = useState("");
  const [government, setGovernment] = useState("");
  const [directCost, setDirectCost] = useState("");
  const [isStockedOutput, setIsStockedOutput] = useState(false);
  const [isCustomizable, setIsCustomizable] = useState(true);
  // «يُباع بالطلب» (0318): الناتج المخزنيّ الذي يُباع **قبل** توريده — الحالة الحاكمة عملُ
  // طباعةٍ يُباع للزبون ثمّ يُشترى جاهزاً من مطبعةٍ أخرى أو يُنتَج داخلياً بالوصفة.
  const [allowBackorder, setAllowBackorder] = useState(false);
  const [showInPrintPos, setShowInPrintPos] = useState(true);
  const [showInReception, setShowInReception] = useState(false);
  const [showInQuotations, setShowInQuotations] = useState(false);
  const [showInAdvancedSales, setShowInAdvancedSales] = useState(true);
  const [consumesMaterials, setConsumesMaterials] = useState(false);
  const [lineSeq, setLineSeq] = useState(2);
  const [lines, setLines] = useState<RecipeLine[]>([{ key: 1, variantId: "", qty: "1", picked: null }]);
  const [error, setError] = useState("");
  const [clientRequestId, setClientRequestId] = useState(() => crypto.randomUUID());
  const [autoSkuSuffix, setAutoSkuSuffix] = useState(() =>
    crypto.randomUUID().replace(/-/g, "").slice(0, 6).toUpperCase(),
  );
  const [lastSaved, setLastSaved] = useState<PostSaveProductSummary | null>(null);
  const formSignature = JSON.stringify({
    name,
    categoryId,
    unitName,
    sku,
    retail,
    wholesale,
    government,
    directCost,
    isStockedOutput,
    isCustomizable,
    allowBackorder,
    showInPrintPos,
    showInReception,
    showInQuotations,
    showInAdvancedSales,
    consumesMaterials,
    lines: lines.map((l) => ({ variantId: l.variantId, qty: l.qty })),
  });
  const [initialSig] = useState(formSignature);
  const [savedSig, setSavedSig] = useState<string | null>(null);
  const isDirty = formSignature !== (savedSig ?? initialSig);
  const [leaveTo, setLeaveTo] = useState<string | null>(null);
  useEffect(() => {
    if (leaveTo && !isDirty) navigate(leaveTo);
  }, [leaveTo, isDirty, navigate]);

  const materialsCostDec = useMemo(() => {
    if (!consumesMaterials) return D(0);
    return lines.reduce((sum, l) => {
      if (l.variantId === "" || !l.picked) return sum;
      const q = D(l.qty);
      if (q.lte(0)) return sum;
      return sum.plus(D(l.picked.costPrice ?? "0").times(q));
    }, D(0));
  }, [consumesMaterials, lines]);
  const materialsCost = round2(materialsCostDec).toNumber();
  const totalCostDec = round2(D(directCost.trim() || "0").plus(materialsCostDec));
  const totalCost = totalCostDec.toNumber();
  const resolvedServiceCost = directCost.trim()
    ? round2(D(directCost.trim())).toFixed(2)
    : !isStockedOutput && consumesMaterials && materialsCostDec.gt(0)
      ? round2(materialsCostDec).toFixed(2)
      : "0";

  const create = trpc.catalog.createProduct.useMutation();

  const addLine = () => {
    setLines((ls) => [...ls, { key: lineSeq, variantId: "", qty: "1", picked: null }]);
    setLineSeq((s) => s + 1);
  };
  const patchLine = (key: number, patch: Partial<RecipeLine>) =>
    setLines((ls) => ls.map((l) => (l.key === key ? { ...l, ...patch } : l)));
  const removeLine = (key: number) => setLines((ls) => (ls.length <= 1 ? ls : ls.filter((l) => l.key !== key)));

  function autoSku(): string {
    const explicit = sku.trim().toUpperCase().replace(/[^A-Z0-9-]/g, "");
    if (explicit) return explicit;
    const slug = name.trim().toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 8);
    return slug ? `SVC-${slug}-${autoSkuSuffix}` : `SVC-${autoSkuSuffix}`;
  }

  function validate(): string | null {
    if (!name.trim()) return "اسم الخدمة مطلوب.";
    if (!unitName.trim()) return "وحدة الخدمة مطلوبة (مثل: ورقة / صورة / خدمة).";
    if (!retail.trim() && !wholesale.trim() && !government.trim()) return "حدد سعر بيع واحدا على الأقل.";
    if (consumesMaterials) {
      const chosen = lines.filter((l) => l.variantId !== "");
      if (!chosen.length) return "اختر مادة واحدة على الأقل أو أوقف خيار تستهلك مواد خام.";
      for (const l of chosen) {
        if (!D(l.qty).gt(0)) return "كمية كل مادة يجب أن تكون أكبر من صفر.";
      }
      const ids = chosen.map((l) => l.variantId);
      if (new Set(ids).size !== ids.length) return "مادة مكررة في الوصفة — ادمج كميتها في سطر واحد.";
    }
    const sanityCost =
      !directCost.trim() && consumesMaterials && materialsCostDec.gt(0)
        ? round2(materialsCostDec).toFixed(2)
        : resolvedServiceCost;
    const issues = checkVariantSanity(sanityCost, [
      {
        unitName: unitName.trim() || "خدمة",
        conversionFactor: 1,
        retail: retail.trim() || null,
        wholesale: wholesale.trim() || null,
        government: government.trim() || null,
      },
    ]);
    const blocker = issues.find((i) => i.level === "blocker");
    if (blocker) return blocker.message;
    return null;
  }

  async function submitService(): Promise<{ res: unknown; usedSku: string }> {
    if (!can("catalog.createProduct")) throw new Error("العملية غير مفوضة لحسابك");
    setError("");
    const err = validate();
    if (err) {
      setError(err);
      throw new Error(err);
    }
    const prices = [
      ...(retail.trim() ? [{ priceTier: "RETAIL" as const, price: retail.trim() }] : []),
      ...(wholesale.trim() ? [{ priceTier: "WHOLESALE" as const, price: wholesale.trim() }] : []),
      ...(government.trim() ? [{ priceTier: "GOVERNMENT" as const, price: government.trim() }] : []),
    ];
    const recipe = consumesMaterials
      ? lines
          .filter((l) => l.variantId !== "" && D(l.qty).gt(0))
          .map((l) => ({ inputVariantId: l.variantId as number, qtyPerOutputBase: l.qty.trim() }))
      : undefined;
    const variantCost = resolvedServiceCost;
    const usedSku = autoSku();
    const submitted = formSignature;
    const res = await create.mutateAsync({
      clientRequestId,
      name: name.trim(),
      categoryId: categoryId === "" ? undefined : Number(categoryId),
      isService: !isStockedOutput,
      isCustomizable,
      showInStore: false,
      allowBackorder: isStockedOutput && allowBackorder,
      printService: !isStockedOutput && showInPrintPos,
      showInPrintPos,
      showInReception,
      showInQuotations,
      showInAdvancedSales,
      recipe,
      variants: [
        {
          sku: usedSku,
          costPrice: variantCost,
          isActive: true,
          units: [{ unitName: unitName.trim(), conversionFactor: "1", isBaseUnit: true, prices }],
        },
      ],
    });
    setClientRequestId(crypto.randomUUID());
    setAutoSkuSuffix(crypto.randomUUID().replace(/-/g, "").slice(0, 6).toUpperCase());
    setSavedSig(submitted);
    await Promise.all([
      utils.catalog.posList.invalidate(),
      utils.catalog.adminList.invalidate(),
      utils.catalog.forPurchase.invalidate(),
      utils.printPos.services.invalidate(),
    ]);
    return { res, usedSku };
  }

  async function save(): Promise<unknown> {
    const { res } = await submitService();
    setLeaveTo("/products");
    return res;
  }

  async function saveAndNew(): Promise<unknown> {
    const savedName = name.trim();
    const { res, usedSku } = await submitService();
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
    setCategoryId("");
    setUnitName("خدمة");
    setSku("");
    setRetail("");
    setWholesale("");
    setGovernment("");
    setDirectCost("");
    setIsStockedOutput(false);
    setIsCustomizable(true);
    setAllowBackorder(false);
    setShowInPrintPos(true);
    setShowInReception(false);
    setShowInQuotations(false);
    setShowInAdvancedSales(true);
    setConsumesMaterials(false);
    setLines([{ key: 1, variantId: "", qty: "1", picked: null }]);
    setLineSeq(2);
    setSavedSig(initialSig);
    return res;
  }

  const anyMaterialPicked = lines.some((l) => l.variantId !== "");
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
        saveLabel="حفظ البند"
        savedMessage="تم حفظ البند"
        barHint={
          <span className="inline-flex flex-wrap items-center gap-1.5">
            <span>سيُحفظ بند واحد</span>
            {isStockedOutput && <Badge variant="secondary">مخزني: شراء أو إنتاج</Badge>}
            {isStockedOutput && allowBackorder && (
              <Badge variant="secondary" className="bg-[var(--sem-warn-bg)] text-[var(--sem-warn)]">يُباع بالطلب</Badge>
            )}
            {showInPrintPos && <Badge variant="secondary" className="bg-[var(--sem-info-bg)] text-[var(--sem-info)]">نقطة الطباعة</Badge>}
            {showInReception && <Badge variant="secondary" className="bg-[var(--sem-info-bg)] text-[var(--sem-info)]">الاستقبال</Badge>}
            {showInQuotations && <Badge variant="secondary" className="bg-[var(--sem-info-bg)] text-[var(--sem-info)]">عروض الأسعار</Badge>}
            {showInAdvancedSales && <Badge variant="secondary" className="bg-[var(--sem-info-bg)] text-[var(--sem-info)]">المبيعات المتقدمة</Badge>}
            {consumesMaterials && anyMaterialPicked && (
              <Badge variant="secondary" className="bg-[var(--sem-pos-bg)] text-[var(--sem-pos)]">
                {toArabicDigits(lines.filter((l) => l.variantId !== "").length)} مادة
              </Badge>
            )}
          </span>
        }
      >
      {/* ── بيانات الخدمة ── */}
      <Card>
        <CardHeader>
          <CardTitle className="text-base">بيانات المنتج أو الخدمة</CardTitle>
          <p className="text-xs text-muted-foreground mt-1">
            {isStockedOutput
              ? "ناتج واحد يمكن شراؤه جاهزاً من مورد أو إنتاجه داخلياً، ثم بيعه من الرصيد نفسه."
              : "خدمة فورية بلا مخزون (تصوير، تجليد، تصميم…) تُحاسَب عليها كوحدة واحدة."}
          </p>
        </CardHeader>
        <CardContent className="grid grid-cols-1 md:grid-cols-3 gap-4">
          <Field label="اسم الخدمة" required className="md:col-span-2" hint="يظهر في شبكة نقطة البيع والفاتورة.">
            <Input aria-label="اسم الخدمة" value={name} onChange={(e) => setName(e.target.value)} placeholder="تصوير A4 أبيض/أسود" dir="auto" />
          </Field>
          <Field label="الفئة / التبويب" hint="تُجمَّع الخدمات بتبويبات حسب الفئة في الشاشة.">
            <AppSelect
              value={String(categoryId)}
              onValueChange={(val) => setCategoryId(val === "" ? "" : Number(val))}
              aria-label="الفئة / التبويب"
            >
              <option value="">— بلا فئة —</option>
              {categoryOptionElements(categoriesQ.data ?? [])}
            </AppSelect>
          </Field>
          <Field label="الوحدة" required hint="ورقة / صورة / نسخة / خدمة…">
            <Input aria-label="الوحدة" value={unitName} onChange={(e) => setUnitName(e.target.value)} placeholder="ورقة" dir="auto" />
          </Field>
          <Field label="رمز الصنف" hint="يُولَّد تلقائياً من الاسم إن تُرك فارغاً.">
            <Input aria-label="رمز الصنف" value={sku} onChange={(e) => setSku(e.target.value.toUpperCase())} dir="ltr" placeholder="PSVC-CP-A4-BW" />
          </Field>
        </CardContent>
      </Card>

      {/* ── توجيه العرض ── */}
      <Card>
        <CardHeader><CardTitle className="text-base">توجيه العرض (أين تُباع الخدمة؟)</CardTitle></CardHeader>
        <CardContent className="space-y-2">
          <label className="flex items-start gap-3 rounded-lg border p-3 cursor-pointer hover:bg-muted/30">
            <Switch
              checked={isStockedOutput}
              onCheckedChange={(next) => {
                setIsStockedOutput(next);
                if (!next) setIsCustomizable(true);
              }}
              className="mt-0.5"
            />
            <span className="text-sm">
              <b>ناتج مخزني قابل للشراء والإنتاج</b>
              <span className="block text-xs text-muted-foreground">
                {isStockedOutput
                  ? "الشراء والإنتاج يزيدان رصيد المنتج نفسه، والبيع يخصم منه. الوصفة تُنفّذ عند الإنتاج فقط."
                  : "خدمة فورية بلا رصيد؛ إن كانت لها وصفة فتُستهلك موادها عند البيع."}
              </span>
            </span>
          </label>
          <label className="flex items-start gap-3 rounded-lg border p-3 cursor-pointer hover:bg-muted/30">
            <Switch checked={isCustomizable} onCheckedChange={setIsCustomizable} className="mt-0.5" />
            <span className="text-sm">
              <b>قابل للتخصيص (تفاصيل وأمر شغل في الاستقبال)</b>
              <span className="block text-xs text-muted-foreground">
                {isCustomizable
                  ? "مفعّل تلقائياً للخدمات ليفتح نافذة تفاصيل التخصيص وأمر الشغل في الاستقبال؛ ولا يبطئ كاشير الطباعة السريع."
                  : "خدمة فورية تُضاف مباشرةً في الاستقبال دون فتح نافذة أمر شغل."}
              </span>
            </span>
          </label>
          {isStockedOutput && (
            <label className="flex items-start gap-3 rounded-lg border p-3 cursor-pointer hover:bg-muted/30">
              <Switch checked={allowBackorder} onCheckedChange={setAllowBackorder} className="mt-0.5" />
              <span className="text-sm">
                <b>يُباع بالطلب (قبل التوريد)</b>
                <span className="block text-xs text-muted-foreground">
                  {allowBackorder
                    ? "يُباع للزبون ولو كان الرصيد صفراً. الرصيد السالب = عدد الأعمال المُباعة ولم تُورَّد بعد، ويعود صفراً بفاتورة الشراء من المطبعة أو بأمر إنتاج داخليّ."
                    : "البيع يتوقّف عند نفاد الرصيد — يلزم توريده أوّلاً (شراءً أو إنتاجاً) قبل بيعه."}
                </span>
              </span>
            </label>
          )}
          <label className="flex items-start gap-3 rounded-lg border p-3 cursor-pointer hover:bg-muted/30">
            <Switch checked={showInPrintPos} onCheckedChange={setShowInPrintPos} className="mt-0.5" />
            <span className="flex items-center gap-2 text-sm">
              <Printer aria-hidden className="size-4 text-[var(--sem-info)]" />
              <span>
                <b>نقطة بيع الطباعة والاستنساخ</b>
                <span className="block text-xs text-muted-foreground">
                  {showInPrintPos
                    ? "يَظهر هذا البند في شبكة «خدمات طباعة» ويُباع عبر كاشير الطباعة."
                    : "لن يَظهر في شبكة خدمات الطباعة."}
                </span>
              </span>
            </span>
          </label>
          <label className="flex items-start gap-3 rounded-lg border p-3 cursor-pointer hover:bg-muted/30">
            <Switch checked={showInReception} onCheckedChange={setShowInReception} className="mt-0.5" />
            <span className="flex items-center gap-2 text-sm">
              <Users aria-hidden className="size-4 text-[var(--sec3-icon)]" />
              <span>
                <b>خدمة العملاء (الاستقبال)</b>
                <span className="block text-xs text-muted-foreground">
                  {showInReception
                    ? isStockedOutput
                      ? "يَظهر أيضاً في كاشير الاستقبال ويُخصم من رصيد الناتج."
                      : "يَظهر أيضاً في كاشير الاستقبال وتُستهلك وصفته عند البيع."
                    : "لن يَظهر في كاشير الاستقبال."}
                </span>
              </span>
            </span>
          </label>
          <label className="flex items-start gap-3 rounded-lg border p-3 cursor-pointer hover:bg-muted/30">
            <Switch checked={showInQuotations} onCheckedChange={setShowInQuotations} className="mt-0.5" />
            <span className="flex items-center gap-2 text-sm">
              <FileSpreadsheet aria-hidden className="size-4 text-[var(--sem-warn)]" />
              <span>
                <b>عروض الأسعار</b>
                <span className="block text-xs text-muted-foreground">
                  {showInQuotations
                    ? "يَظهر هذا البند في بحث عروض الأسعار ويمكن إدراجه في عروض الأسعار للعملاء."
                    : "لن يَظهر في عروض الأسعار."}
                </span>
              </span>
            </span>
          </label>
          <label className="flex items-start gap-3 rounded-lg border p-3 cursor-pointer hover:bg-muted/30">
            <Switch checked={showInAdvancedSales} onCheckedChange={setShowInAdvancedSales} className="mt-0.5" />
            <span className="flex items-center gap-2 text-sm">
              <ReceiptText aria-hidden className="size-4 text-[var(--sem-pos)]" />
              <span>
                <b>فواتير المبيعات المتقدمة</b>
                <span className="block text-xs text-muted-foreground">
                  {showInAdvancedSales
                    ? isStockedOutput
                      ? "يَظهر في فواتير المبيعات المتقدّمة ويُخصم من رصيد الناتج المخزني."
                      : "يَظهر في فواتير المبيعات المتقدّمة وتُستهلك مواد الوصفة ذرّياً عند البيع."
                    : "لن يَظهر في فواتير المبيعات المتقدّمة."}
                </span>
              </span>
            </span>
          </label>
          {showInAdvancedSales && (
            <div className="rounded-md border border-[var(--sem-pos)]/40 bg-[var(--sem-pos-bg)] px-3 py-2 text-2xs text-[var(--sem-pos)]">
              {isStockedOutput
                ? "في البيع المتقدّم تُخصم الناتج المخزني نفسه وتُحتسب كلفته بالمتوسط المرجّح."
                : "في البيع المتقدّم يمكن جمع الخدمة مع السلع، وتُستهلك مواد الوصفة ذرّياً عند البيع."}
            </div>
          )}
        </CardContent>
      </Card>

      {/* ── التسعير والتكلفة ── */}
      <Card>
        <CardHeader>
          <CardTitle className="text-base flex items-center gap-2">
            <ShoppingCart aria-hidden className="size-4" /> الأسعار والتكلفة
          </CardTitle>
        </CardHeader>
        <CardContent className="grid grid-cols-2 md:grid-cols-4 gap-4">
          <Field label="سعر المفرد (د.ع)" required hint="السعر الافتراضي للبيع.">
            <MoneyInput value={retail} onChange={setRetail} placeholder="250" ariaLabel="سعر المفرد" />
          </Field>
          <Field label="سعر الجملة (اختياري)">
            <MoneyInput value={wholesale} onChange={setWholesale} placeholder="—" ariaLabel="سعر الجملة" />
          </Field>
          <Field label="سعر الحكومي (اختياري)">
            <MoneyInput value={government} onChange={setGovernment} placeholder="—" ariaLabel="سعر الحكومي" />
          </Field>
          <Field
            label="تكلفة مباشرة (اختياري)"
            hint={
              isStockedOutput
                ? "قيمة ابتدائية فقط؛ تتحدّث بالكلفة الفعلية عند الشراء أو الإنتاج."
                : consumesMaterials && materialsCost > 0 && !directCost.trim()
                  ? `متروك فارغاً ⇒ ستُحفَظ كلفة المواد تلقائياً (${toArabicDigits(Math.round(materialsCost))} د.ع).`
                  : "كلفة لا تأتي من مادة مخزنية (عمالة/تشغيل)."
            }
          >
            <MoneyInput value={directCost} onChange={setDirectCost} placeholder="0" ariaLabel="تكلفة مباشرة" />
          </Field>
          <div className="col-span-2 md:col-span-4 flex flex-wrap items-center gap-x-6 gap-y-1 text-xs text-muted-foreground border-t pt-3">
            <span>كلفة المواد المُقدَّرة: <b className="text-foreground" dir="ltr">{toArabicDigits(Math.round(materialsCost))}</b> د.ع</span>
            <span>إجمالي التكلفة/وحدة: <b className="text-foreground" dir="ltr">{toArabicDigits(Math.round(totalCost))}</b> د.ع</span>
            <span className="flex items-center gap-1">الهامش على المفرد: <MarginBadge cost={totalCost} sell={retail} /></span>
          </div>
        </CardContent>
      </Card>

      {/* ── المواد الخام (الوصفة) ── */}
      <Card>
        <CardHeader className="flex flex-row items-start justify-between gap-2">
          <div>
            <CardTitle className="text-base">وصفة المواد الخام</CardTitle>
            <p className="text-xs text-muted-foreground mt-1">
              {isStockedOutput
                ? "مواد الإنتاج الداخلي فقط؛ لا تُستهلك عند شراء المنتج جاهزاً ولا عند بيعه."
                : "مواد تُخصم تلقائياً عند كل بيع للخدمة وتُحتسب كلفتها."}
            </p>
          </div>
          <div className="flex items-center gap-2 h-9 shrink-0">
            <Switch aria-label="تستهلك مواد أولية" checked={consumesMaterials} onCheckedChange={setConsumesMaterials} />
            <span className="text-xs text-muted-foreground">{consumesMaterials ? "نعم" : "لا"}</span>
          </div>
        </CardHeader>
        {consumesMaterials && (
          <CardContent className="space-y-2">
            <div className="rounded-md border border-[var(--sem-info)]/30 bg-[var(--sem-info-bg)] px-3 py-2 text-2xs text-[var(--sem-info)]">
              اكتب اسم المادة في كل سطر (ورق، حبر، توسيط…). البحث يشمل كل الكتالوج المخزنيّ (بلا الخدمات
              والبكجات وبضاعة الأمانة). لا تَظهر مادة في القائمة؟ أضِفها من «سلعة» أوّلاً ثم ارجع للوصفة.
            </div>
            <div className="hidden md:grid grid-cols-12 gap-2 px-1 text-2xs font-semibold text-muted-foreground">
              <span className="col-span-7">المادة</span>
              <span className="col-span-3">الكمية لكل وحدة خدمة</span>
              <span className="col-span-2 text-center">حذف</span>
            </div>
            {lines.map((l) => (
              <div key={l.key} className="grid grid-cols-2 md:grid-cols-12 gap-2 items-center border-t pt-2 md:border-0 md:pt-0">
                <MaterialPicker
                  value={l.picked}
                  onPick={(m) => patchLine(l.key, { variantId: m.variantId, picked: m })}
                />
                <div className="md:col-span-3 flex items-center gap-1.5">
                  <NumberInput
                    className="h-8 text-sm"
                    decimals={4}
                    value={l.qty}
                    onChange={(val) => patchLine(l.key, { qty: val })}
                    placeholder="1"
                    ariaLabel="كمية المادة الخام"
                  />
                  {l.picked && <span className="text-2xs text-muted-foreground whitespace-nowrap">{l.picked.unitName}</span>}
                </div>
                <div className="md:col-span-2 flex items-center justify-center">
                  <button
                    type="button"
                    onClick={() => removeLine(l.key)}
                    disabled={lines.length <= 1}
                    className="text-muted-foreground hover:text-destructive disabled:opacity-30"
                    aria-label="حذف المادة"
                  >
                    <X aria-hidden className="size-4" />
                  </button>
                </div>
              </div>
            ))}
            <Button type="button" variant="outline" size="sm" onClick={addLine} className="mt-1">
              <Plus aria-hidden className="size-4 me-1" /> مادة أخرى
            </Button>
          </CardContent>
        )}
      </Card>

      {error && (
        <div role="alert" className="flex items-start gap-2 rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2 text-sm text-destructive">
          <AlertCircle className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
          <span className="whitespace-pre-wrap break-words">{error}</span>
        </div>
      )}

      </RecordForm>
    </div>
  );
}
