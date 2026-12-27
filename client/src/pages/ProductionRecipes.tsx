import { PageHeader } from "@/components/PageHeader";
import { AppSelect } from "@/components/ui/AppSelect";
import {
  ScopedBranchSelect,
  canUserCrossBranches,
  resolveScopedBranchFilter,
} from "@/components/form/ScopedBranchSelect";
import { ProductSearchPicker, type PurchaseRow } from "@/components/production/ProductSearchPicker";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { UnifiedSearchInput } from "@/components/search/UnifiedSearchInput";
import { Label } from "@/components/ui/label";
import { confirm, confirmDelete } from "@/lib/confirm";
import { D, fmt, fmtInt, pct, round2 } from "@/lib/money";
import { formatQuantity } from "@shared/quantityFormat";
import { quantityDecimal } from "@shared/quantity";
import { notify } from "@/lib/notify";
import { trpc } from "@/lib/trpc";
import { coefficientBatchMultiple, requiredBatchMultiple } from "@shared/batchDivisibility";
import { normalizeSearchText } from "@shared/searchNormalize";
import { ArrowLeft, ArrowLeftRight, Boxes, ChevronLeft, ChevronRight, Layers, Plus } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { Link } from "wouter";
import { selectClsFull } from "@/lib/ui/formStyles";
import { ACTION_LABELS } from "@shared/actionLabels";
import { BundleKitProductionDialog } from "@/components/production/bundle-kit/BundleKitProductionDialog";
import { MultiRecipeProductionDialog } from "@/components/production/multi-recipe/MultiRecipeProductionDialog";
import { MaterialSubstitutionDialog } from "@/components/production/MaterialSubstitutionDialog";


let _k = 1;
const PAGE_SIZE = 24;
type CompUnit = { productUnitId: number; unitName: string; conversionFactor: string; isBaseUnit?: boolean };
type Comp = {
  key: number;
  inputVariantId: number;
  productName: string;
  sku: string;
  costPriceBase: string;
  units: CompUnit[];
  productUnitId: number | null;
  conversionFactor: string;
  qty: string;
  notes: string;
  allowVariantChoice: boolean;
  activeVariantCount?: number;
};
type OutPick = { variantId: number; productName: string; sku: string; costPriceBase: string; units: PurchaseRow[]; unitId: number; unitName: string };

function compBaseQty(c: Comp) {
  return D(c.qty).times(D(c.conversionFactor || "1"));
}
function compLineCost(c: Comp) {
  return round2(D(c.costPriceBase).times(compBaseQty(c)));
}

function recipeKindMeta(recipe: any) {
  if (recipe.outputIsService) {
    return { label: "وصفة خدمة", className: "bg-[var(--sem-info-bg)] text-[var(--sem-info)]" };
  }
  if (recipe.outputIsBundle) {
    return { label: "بكج غير مدعوم", className: "bg-[var(--sem-warn-bg)] text-[var(--sem-warn)]" };
  }
  return { label: "إنتاج مخزني", className: "bg-[var(--sem-pos-bg)] text-[var(--sem-pos)]" };
}

export default function ProductionRecipes() {
  const me = trpc.auth.me.useQuery();
  const canCross = canUserCrossBranches(me.data);
  const branchesQ = trpc.branches.list.useQuery(undefined, { enabled: canCross });
  const [pickedBranchId, setPickedBranchId] = useState<string>("");
  const branchId = resolveScopedBranchFilter(me.data, pickedBranchId || me.data?.branchId) ?? null;
  const utils = trpc.useUtils();
  // فلتر «فقط النشطة» — جاهز خادمياً (production.recipes.list يقبل activeOnly) لكنه لم يكن
  // مكشوفاً بالواجهة فتُجلَب كل الوصفات دائماً (بما فيها المعطَّلة) وتُفلتَر بحثاً محلياً فقط.
  const [activeOnly, setActiveOnly] = useState(false);
  const list = trpc.production.recipes.list.useQuery({ activeOnly: activeOnly || undefined });

  const [editId, setEditId] = useState<number | null>(null);
  const [expectedFingerprint, setExpectedFingerprint] = useState<string | null>(null);
  const [createAsInactive, setCreateAsInactive] = useState(false);
  const [name, setName] = useState("");
  const [out, setOut] = useState<OutPick | null>(null);
  const [labor, setLabor] = useState("0");
  const [wastePct, setWastePct] = useState("0"); // كنسبة مئوية للعرض (5 = 5%)
  const [notes, setNotes] = useState("");
  const [comps, setComps] = useState<Comp[]>([]);
  const [error, setError] = useState("");
  const [showForm, setShowForm] = useState(false);
  const [q, setQ] = useState("");
  const [page, setPage] = useState(1);
  const [isBundleKitOpen, setIsBundleKitOpen] = useState(false);
  const [selectedRecipeIds, setSelectedRecipeIds] = useState<Set<number>>(new Set());
  const [isMultiRecipeOpen, setIsMultiRecipeOpen] = useState(false);
  const [substitutingComp, setSubstitutingComp] = useState<{
    variantId: number;
    productName: string;
    sku: string | null;
    qty: string;
    unitName?: string;
    costPrice?: string | null;
  } | null>(null);

  function toggleSelectRecipe(id: number) {
    setSelectedRecipeIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function resetForm() {
    setEditId(null); setExpectedFingerprint(null); setCreateAsInactive(false); setName(""); setOut(null); setLabor("0"); setWastePct("0"); setNotes(""); setComps([]); setError(""); setShowForm(false);
  }

  function pickComp(v: PurchaseRow, units: PurchaseRow[]) {
    const us: CompUnit[] = (units.length ? units : [v]).map((u) => ({
      productUnitId: u.productUnitId, unitName: u.unitName, conversionFactor: String(u.conversionFactor ?? "1"), isBaseUnit: u.isBaseUnit,
    }));
    const base = us.find((u) => u.isBaseUnit) ?? us[0];
    setComps((p) => [...p, {
      key: _k++, inputVariantId: v.variantId, productName: v.productName, sku: v.sku,
      costPriceBase: String(v.costPriceBase ?? "0"), units: us,
      productUnitId: base?.productUnitId ?? v.productUnitId, conversionFactor: base?.conversionFactor ?? "1", qty: "1",
      notes: "",
      allowVariantChoice: false,
    }]);
  }

  async function startEdit(id: number) {
    const r: any = await utils.production.recipes.get.fetch({ id });
    setEditId(id);
    setExpectedFingerprint(r.recipeFingerprint ?? null);
    setCreateAsInactive(false);
    setName(r.name);
    setOut({ variantId: r.outputVariantId, productName: r.outputProductName ?? `#${r.outputVariantId}`, sku: r.outputSku ?? "", costPriceBase: String(r.outputCostPrice ?? "0"), units: [], unitId: r.outputProductUnitId, unitName: r.outputUnitName ?? "" });
    setLabor(String(r.laborPerOutputBase ?? "0"));
    setWastePct(D(r.wasteStdPct ?? 0).times(100).toDecimalPlaces(4).toString());
    setNotes(String(r.notes ?? ""));
    setComps((r.lines ?? []).map((l: any) => {
      const units: CompUnit[] = (l.units ?? []).map((u: any) => ({ productUnitId: u.productUnitId, unitName: u.unitName, conversionFactor: String(u.conversionFactor), isBaseUnit: u.isBaseUnit }));
      // أعِد بناء الوحدة المخزّنة: إن وُجد inputProductUnitId استعمله، وإلّا الوحدة الأساس (معامل 1).
      const stored = units.find((u) => u.productUnitId === l.inputProductUnitId);
      const chosen = stored ?? units.find((u) => u.isBaseUnit) ?? units[0] ?? { productUnitId: l.inputProductUnitId ?? 0, unitName: "أساس", conversionFactor: "1" };
      const factor = D(chosen.conversionFactor || "1");
      const qty = factor.gt(0) ? D(l.qtyPerOutputBase).div(factor) : D(l.qtyPerOutputBase);
      return {
        key: _k++, inputVariantId: l.inputVariantId, productName: l.inputProductName ?? `#${l.inputVariantId}`, sku: l.inputSku ?? "",
        costPriceBase: String(l.inputCostPrice ?? "0"), units: units.length ? units : [chosen],
        productUnitId: chosen.productUnitId, conversionFactor: chosen.conversionFactor || "1", qty: qty.toString(),
        notes: String(l.notes ?? ""),
        allowVariantChoice: Boolean(l.allowVariantChoice),
        activeVariantCount: l.activeVariantCount != null ? Number(l.activeVariantCount) : undefined,
      };
    }));
    setShowForm(true);
  }

  async function duplicate(r: any) {
    await startEdit(Number(r.id));
    setEditId(null);
    setExpectedFingerprint(null);
    setCreateAsInactive(true);
    setName((r.name ?? "") + " (نسخة)");
  }

  const saveMut = trpc.production.recipes.create.useMutation();
  const updateMut = trpc.production.recipes.update.useMutation();
  const setActive = trpc.production.recipes.setActive.useMutation({
    onSuccess: async () => {
      await Promise.all([
        utils.production.recipes.list.invalidate(),
        utils.production.recipes.listRunnable.invalidate(),
      ]);
    },
    onError: (e) => notify.err(e),
  });
  const remove = trpc.production.recipes.remove.useMutation({
    onSuccess: async () => {
      notify.ok("حُذفت الوصفة");
      await Promise.all([
        utils.production.recipes.list.invalidate(),
        utils.production.recipes.listRunnable.invalidate(),
      ]);
    },
    onError: (e) => notify.err(e),
  });

  // لوحة الكلفة المعيارية الحيّة.
  const cost = useMemo(() => {
    const materials = comps.reduce((acc, c) => acc.plus(compLineCost(c)), D(0));
    const lab = D(labor);
    const direct = round2(materials.plus(lab));
    const waste = D(wastePct).div(100);
    const stdUnit = waste.lt(1) ? round2(direct.div(D(1).minus(waste))) : direct;
    const absorb = round2(stdUnit.minus(direct));
    const stored = out ? D(out.costPriceBase) : null;
    const delta = stored && stored.gt(0) ? round2(stdUnit.minus(stored)) : null;
    return { materials: round2(materials), labor: round2(lab), direct, waste, stdUnit, absorb, stored, delta };
  }, [comps, labor, wastePct, out]);

  /*
   * **قيدُ الدفعة يُعلَن وقتَ تأليف الوصفة، لا وقتَ فشل التشغيل.** استهلاك المكوّن =
   * `qtyPerOutputBase × الدفعة`، والمخزون عددٌ صحيح بالوحدة الأساس ⇒ المعامِل الكسريّ
   * يجعل دفعاتٍ بعينها صالحةً وغيرَها لا. وهو قيدٌ **غير تصاعديّ**: معامِل 0.01 يقبل 100
   * و200 ويرفض 50 — فيبدو للمستعمل أنّ النظام «لا يقبل إلا 100» والمواد وافرة.
   * الحسبة هنا هي نفسها في الخادم (`shared/batchDivisibility`) ⇒ ما يُحذَّر منه هو
   * ما سيُرفض بالضبط. تحذيرٌ لا حجب: المعامِل الكسريّ مشروع، وإنّما يلزم أن يُعرَف.
   */
  const compCoefficients = comps.map((c) => compBaseQty(c).toFixed(4));
  const recipeBatchMultiple = requiredBatchMultiple(compCoefficients);
  const fractionalComps = comps.filter((c) => coefficientBatchMultiple(compBaseQty(c).toFixed(4)) > 1);

  function validate(): string | null {
    if (!name.trim()) return "اسم الوصفة مطلوب.";
    if (!out) return "اختر المنتج الناتج.";
    if (comps.length === 0) return "أضِف مكوّناً واحداً على الأقل.";
    if (D(wastePct).lt(0) || D(wastePct).gte(100)) return "الهدر المعياري يجب أن يكون بين 0% وأقل من 100%.";
    for (const c of comps) {
      if (c.inputVariantId === out.variantId) return "المنتج الناتج لا يكون مكوّناً من نفسه.";
      if (compBaseQty(c).lte(0)) return `كمية المكوّن «${c.productName}» يجب أن تكون موجبة.`;
      try { quantityDecimal(compBaseQty(c)); } catch { return `كمية المكوّن «${c.productName}» يجب أن تقبل الحفظ بأربع منازل عشرية ضمن الحد المسموح دون تقريب.`; }
    }
    return null;
  }

  async function save() {
    const err = validate();
    if (err) { setError(err); return; }
    if (editId && !expectedFingerprint) {
      setError("تعذر التحقق من بصمة التزامن للوصفة، اغلق النموذج واعد فتحه.");
      return;
    }
    setError("");
    const payload = {
      name: name.trim(),
      outputVariantId: out!.variantId,
      outputProductUnitId: out!.unitId,
      laborPerOutputBase: D(labor).toFixed(2),
      wasteStdPct: D(wastePct).div(100).toFixed(6),
      notes: notes.trim() || null,
      ...(createAsInactive ? { isActive: false } : {}),
      lines: comps.map((c) => ({
        inputVariantId: c.inputVariantId,
        inputProductUnitId: c.productUnitId,
        qtyPerOutputBase: compBaseQty(c).toFixed(4),
        notes: c.notes.trim() || null,
        allowVariantChoice: Boolean(c.allowVariantChoice),
      })),
    };
    try {
      if (editId) await updateMut.mutateAsync({ id: editId, expectedFingerprint: expectedFingerprint!, ...payload });
      else await saveMut.mutateAsync(payload);
      notify.ok(editId ? "حُدِّثت الوصفة" : createAsInactive ? "أُنشئت النسخة كمسودة معطّلة" : "أُنشئت الوصفة");
      await Promise.all([
        utils.production.recipes.list.invalidate(),
        utils.production.recipes.listRunnable.invalidate(),
      ]);
      resetForm();
    } catch (e: any) {
      setError(e?.message ?? "تعذّر الحفظ");
      notify.err(e);
    }
  }

  const busy = saveMut.isPending || updateMut.isPending;
  const rows: any[] = list.data ?? [];
  // تطبيع عربي (طيّ الهمزات/الأرقام الهندية) — بحث «ملازم» يجد «ملازِم» ولا يفوّت رقماً هندياً.
  const normQ = normalizeSearchText(q.trim());
  const filtered = rows.filter((r) => !normQ || normalizeSearchText(String(r.name)).includes(normQ));

  useEffect(() => {
    setPage(1);
  }, [normQ, branchId, activeOnly]);

  const totalFiltered = filtered.length;
  const totalPages = Math.max(1, Math.ceil(totalFiltered / PAGE_SIZE));
  const currentPage = Math.min(page, totalPages);
  const pageStartIdx = (currentPage - 1) * PAGE_SIZE;
  const pagedRecipes = filtered.slice(pageStartIdx, pageStartIdx + PAGE_SIZE);
  const rangeFrom = totalFiltered === 0 ? 0 : pageStartIdx + 1;
  const rangeTo = Math.min(pageStartIdx + PAGE_SIZE, totalFiltered);

  // تصفية الوصفات المحددة الصالحة فقط واستبعاد أي وصفة معطلة أو غير مؤهلة
  const validSelectedRecipeIds = useMemo(() => {
    const validSet = new Set(
      rows
        .filter((r) => r.isActive && r.canRunProduction && !r.outputIsService && !r.outputIsBundle)
        .map((r) => Number(r.id))
    );
    const result = new Set<number>();
    selectedRecipeIds.forEach((id) => {
      if (validSet.has(id)) result.add(id);
    });
    return result;
  }, [rows, selectedRecipeIds]);

  const selectedCount = validSelectedRecipeIds.size;
  const countLabel =
    selectedCount === 1
      ? "وصفة واحدة"
      : selectedCount === 2
        ? "وصفتان"
        : selectedCount <= 10
          ? `${selectedCount} وصفات`
          : `${selectedCount} وصفة`;

  return (
    <div className={`space-y-3 ${selectedCount > 0 ? "pb-20" : ""}`} dir="rtl">
      <PageHeader
        title="وصفات الإنتاج"
        description="تعريف مكوّنات وكلفة الإنتاج المخزني واستهلاك الخدمات."
      />

      {/* شريط أدوات أفقي موحّد بنمط macOS */}
      <div className="flex flex-wrap items-center gap-2 rounded-xl border border-border/70 bg-card/90 px-3 py-2 shadow-2xs lg:flex-nowrap">
        {!showForm && (
          <>
            <UnifiedSearchInput
              debounceMs={0}
              size="compact"
              wrapperClassName="w-full sm:w-56 lg:w-64 min-w-0 flex-1 max-w-xs"
              value={q}
              onChange={(val) => {
                setQ(val);
                setPage(1);
              }}
              placeholder="ابحث في الوصفات…"
              dir="auto"
              barcode={false}
            />
            <label className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg border border-border/70 bg-muted/30 px-2.5 text-xs font-medium text-foreground cursor-pointer select-none hover:bg-muted/60 transition-colors">
              <input
                type="checkbox"
                checked={activeOnly}
                onChange={(e) => {
                  setActiveOnly(e.target.checked);
                  setPage(1);
                }}
                className="size-3.5 accent-primary rounded"
              />
              <span>فقط النشطة</span>
            </label>
          </>
        )}

        {canCross && (
          <ScopedBranchSelect
            user={me.data}
            branches={branchesQ.data}
            value={branchId != null ? String(branchId) : pickedBranchId}
            onValueChange={(val) => {
              setPickedBranchId(val);
              setPage(1);
            }}
            allOptionLabel="— فرع التشغيل —"
            ariaLabel="فرع التشغيل"
            className="h-8 w-40 shrink-0 text-xs"
          />
        )}

        {!showForm && (
          <span className="inline-flex h-6 shrink-0 items-center rounded-full bg-muted px-2.5 text-xs font-semibold tabular-nums text-muted-foreground">
            {fmtInt(totalFiltered)} وصفة
          </span>
        )}

        <div className="ms-auto flex shrink-0 items-center gap-2">
          <Button
            variant="outline"
            size="sm"
            className="h-8 gap-1.5 text-xs"
            onClick={() => {
              if (branchId == null && !canCross) {
                notify.err("لا يوجد فرع مسند لحسابك لتشغيل انتاج البكج");
                return;
              }
              setIsBundleKitOpen(true);
            }}
          >
            <Boxes aria-hidden className="size-3.5" />
            إنتاج مكونات بكج
          </Button>
          {!showForm && (
            <Button
              size="sm"
              className="h-8 gap-1.5 text-xs"
              onClick={() => {
                resetForm();
                setShowForm(true);
              }}
            >
              <Plus aria-hidden className="size-3.5" />
              وصفة جديدة
            </Button>
          )}
        </div>
      </div>

      {showForm && (
        <div className="grid grid-cols-1 lg:grid-cols-[1fr_330px] gap-4 items-start">
          {/* العمود الرئيسي */}
          <div className="space-y-4 min-w-0">
            <Card>
              <CardHeader><CardTitle className="text-base">{editId ? "تعديل وصفة" : "وصفة جديدة"}</CardTitle></CardHeader>
              <CardContent className="space-y-4">
                <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                  <div className="space-y-1">
                    <Label htmlFor="recipe-name">اسم الوصفة *</Label>
                    <Input id="recipe-name" value={name} onChange={(e) => setName(e.target.value)} placeholder="مثال: ملزمة منهج الرياضيات" />
                  </div>
                  <div className="space-y-1">
                    <Label>المنتج الناتج *</Label>
                    {out ? (
                      <div className="flex items-center justify-between rounded-md border p-2 text-sm h-9">
                        <div className="truncate"><span className="font-medium">{out.productName}</span> <span className="text-xs text-muted-foreground font-mono" dir="ltr">{out.sku}</span></div>
                        <div className="flex items-center gap-2 shrink-0">
                          {out.units.length > 0 && (
                            <AppSelect aria-label="وحدة المنتج الناتج" className={selectClsFull + " w-auto"} value={String(out.unitId)} onValueChange={(next) => setOut({ ...out, unitId: Number(next) })}>
                              {out.units.map((u) => <option key={u.productUnitId} value={u.productUnitId}>{u.unitName}{u.isBaseUnit ? " (أساس)" : ""}</option>)}
                            </AppSelect>
                          )}
                          <button type="button" className="text-[var(--sem-neg)] text-sm" onClick={() => setOut(null)}>تغيير</button>
                        </div>
                      </div>
                    ) : branchId != null ? (
                      <ProductSearchPicker branchId={branchId} excludeOperatingSupply={true} placeholder="ابحث عن المنتج الناتج…" onPick={(v, u) => setOut({ variantId: v.variantId, productName: v.productName, sku: v.sku, costPriceBase: String(v.costPriceBase ?? "0"), units: u.length ? u : [v], unitId: v.productUnitId, unitName: v.unitName })} />
                    ) : (
                      <div className="rounded-md border p-2 text-xs text-muted-foreground">اختر فرعا لعرض الاصناف</div>
                    )}
                  </div>
                </div>
                <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                  <div className="space-y-1">
                    <Label htmlFor="recipe-labor">عمالة مقطوعة / وحدة ناتج (اختياري)</Label>
                    <Input id="recipe-labor" dir="ltr" value={labor} onChange={(e) => setLabor(e.target.value)} placeholder="0" />
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor="recipe-waste-pct" className="flex items-center gap-1">
                      عامل الهدر المعياري %
                      <span title="نسبة الوحدات التي تخرج تالفة عادةً في التشغيل. تُحمَّل تلقائياً على كلفة الوحدة السليمة؛ ما يتجاوزها يُسجَّل خسارة منفصلة." className="inline-grid place-items-center w-4 h-4 rounded-full bg-muted text-2xs text-muted-foreground cursor-help">؟</span>
                    </Label>
                    <div className="relative">
                      <Input id="recipe-waste-pct" dir="ltr" value={wastePct} onChange={(e) => setWastePct(e.target.value)} placeholder="5" className="pl-7" />
                      <span className="absolute start-3 top-1/2 -translate-y-1/2 text-muted-foreground font-semibold text-sm">%</span>
                    </div>
                  </div>
                </div>
                <div className="space-y-1">
                  <Label htmlFor="recipe-notes">ملاحظات الوصفة وسجل الاستبدال (اختياري)</Label>
                  <Input
                    id="recipe-notes"
                    value={notes}
                    onChange={(e) => setNotes(e.target.value)}
                    placeholder="ملاحظات فنية او توثيق استبدال المواد"
                  />
                </div>
              </CardContent>
            </Card>

            <Card>
              <CardHeader>
                <CardTitle className="text-base">المكوّنات</CardTitle>
                <p className="text-xs text-muted-foreground">الكمية لكل وحدة ناتج واحدة. اختر وحدة المكوّن (ورقة / ربطة / غرام…).</p>
              </CardHeader>
              <CardContent className="space-y-2">
                {branchId != null ? (
                  <ProductSearchPicker branchId={branchId} materialOnly={true} placeholder="اضف مكونا (ورق، غلاف، غراء)..." onPick={pickComp} />
                ) : (
                  <div className="rounded-md border p-2 text-xs text-muted-foreground">اختر فرعا لاضافة المكونات</div>
                )}
                {comps.map((c) => (
                  <div key={c.key} className="grid grid-cols-12 gap-2 items-center border rounded-md p-2">
                    <div className="col-span-12 md:col-span-4">
                      <div className="font-medium text-sm">{c.productName}</div>
                      <div className="text-xs text-muted-foreground font-mono" dir="ltr">{c.sku} · كلفة {fmt(c.costPriceBase)}</div>
                      {(c.activeVariantCount == null || c.activeVariantCount > 1 || c.allowVariantChoice) && (
                        <label className="mt-1 inline-flex items-center gap-1.5 text-xs text-muted-foreground cursor-pointer select-none">
                          <input
                            type="checkbox"
                            className="size-3.5 accent-primary rounded"
                            checked={Boolean(c.allowVariantChoice)}
                            onChange={(e) => setComps((p) => p.map((x) => x.key === c.key ? { ...x, allowVariantChoice: e.target.checked } : x))}
                          />
                          <span>تحديد اللون/المتغير عند الطلب</span>
                        </label>
                      )}
                    </div>
                    <div className="col-span-4 md:col-span-2">
                      <Input aria-label={`كمية ${c.productName}`} dir="ltr" value={c.qty} onChange={(e) => setComps((p) => p.map((x) => x.key === c.key ? { ...x, qty: e.target.value } : x))} placeholder="كمية" />
                    </div>
                    <div className="col-span-4 md:col-span-3">
                      <AppSelect aria-label={`وحدة ${c.productName}`} className="h-9" value={String(c.productUnitId ?? "")} onValueChange={(next) => {
                        const u = c.units.find((x) => x.productUnitId === Number(next));
                        setComps((p) => p.map((x) => x.key === c.key ? { ...x, productUnitId: Number(next), conversionFactor: u?.conversionFactor ?? "1" } : x));
                      }}>
                        {c.units.map((u) => <option key={u.productUnitId} value={u.productUnitId}>{u.unitName}{Number(u.conversionFactor) !== 1 ? ` ×${u.conversionFactor}` : ""}</option>)}
                      </AppSelect>
                    </div>
                    <div className="col-span-2 md:col-span-1 text-left text-sm font-semibold tabular-nums" dir="ltr">{fmt(compLineCost(c).toString())}</div>
                    <div className="col-span-2 md:col-span-2 text-start flex items-center gap-2">
                      {editId != null && (
                        <button
                          type="button"
                          className="text-primary hover:text-primary/80 text-xs font-semibold flex items-center gap-1"
                          title="استبدال المادة ببديل مع الحفظ الدائم للوصفة"
                          onClick={() => {
                            setSubstitutingComp({
                              variantId: c.inputVariantId,
                              productName: c.productName,
                              sku: c.sku,
                              qty: compBaseQty(c).toFixed(4),
                              unitName: c.units.find((u) => u.isBaseUnit)?.unitName ?? undefined,
                              costPrice: c.costPriceBase,
                            });
                          }}
                        >
                          <ArrowLeftRight aria-hidden className="size-3" />
                          <span>استبدال</span>
                        </button>
                      )}
                      <button type="button" className="text-[var(--sem-neg)] text-sm" onClick={() => setComps((p) => p.filter((x) => x.key !== c.key))}>حذف</button>
                    </div>
                    <div className="col-span-12">
                      <Input
                        className="h-8 text-xs"
                        aria-label={`ملاحظة السطر للمكوّن ${c.productName}`}
                        value={c.notes}
                        onChange={(e) => setComps((p) => p.map((x) => x.key === c.key ? { ...x, notes: e.target.value } : x))}
                        placeholder="ملاحظة السطر او سبب الاستبدال (اختياري)"
                      />
                    </div>
                  </div>
                ))}
                {comps.length === 0 && <p className="text-xs text-muted-foreground">لا مكوّنات بعد — ابحث وأضِف أعلاه.</p>}
              </CardContent>
            </Card>

            {recipeBatchMultiple > 1 && (
              <div className="rounded-md border border-[var(--sem-warn)]/40 bg-[var(--sem-warn-bg)] p-2.5 text-sm space-y-1">
                <div className="font-medium text-[var(--sem-warn)]">
                  تنبيه: هذه الوصفة ستقبل دفعاتٍ مضاعفةً لـ{recipeBatchMultiple} فقط
                </div>
                <div className="text-xs text-muted-foreground">
                  ({recipeBatchMultiple} · {recipeBatchMultiple * 2} · {recipeBatchMultiple * 3} …) — وأيّ دفعةٍ أخرى تُرفَض عند التشغيل
                  ولو كانت المواد وافرة، لأنّ المخزون يُخصَم بوحداتٍ صحيحة ولا يُخصَم جزءُ وحدة.
                </div>
                <ul className="list-disc ps-4 text-xs text-muted-foreground space-y-0.5">
                  {fractionalComps.map((c) => (
                    <li key={c.key}>
                      «{c.productName}» = <span dir="ltr" className="tabular-nums">{formatQuantity(compBaseQty(c).toString())}</span> بالوحدة الأساس
                      {" — "}اجعلها عدداً صحيحاً لتعمل كل الدفعات.
                    </li>
                  ))}
                </ul>
              </div>
            )}
            {error && <p className="text-sm text-destructive">{error}</p>}
            <div className="flex gap-2">
              <Button onClick={save} disabled={busy}>{busy ? ACTION_LABELS.saving : "حفظ الوصفة"}</Button>
              <Button variant="outline" onClick={resetForm}>إلغاء</Button>
            </div>
          </div>

          {/* العمود الجانبي: كلفة حيّة + معاينة BOM */}
          <div className="space-y-4 lg:sticky lg:top-4">
            <Card className="border-[var(--sem-info)]">
              <CardHeader>
                <CardTitle className="text-base">الكلفة المعيارية — بأسعار اليوم</CardTitle>
                <p className="text-xs text-muted-foreground">تُحدَّث فوراً مع كل تعديل. تشمل امتصاص الهدر الطبيعي ({pct(cost.waste.toString())}).</p>
              </CardHeader>
              <CardContent className="space-y-2 text-sm">
                <div className="flex justify-between"><span className="text-muted-foreground">كلفة المواد / وحدة</span><b dir="ltr">{fmt(cost.materials.toString())}</b></div>
                <div className="flex justify-between"><span className="text-muted-foreground">العمالة / وحدة</span><b dir="ltr">{fmt(cost.labor.toString())}</b></div>
                <div className="flex justify-between border-t border-dashed pt-2"><span className="font-semibold">كلفة مباشرة (بلا هدر)</span><b dir="ltr">{fmt(cost.direct.toString())}</b></div>
                <div className="flex justify-between text-[var(--sem-warn)]"><span>+ امتصاص الهدر الطبيعي ({pct(cost.waste.toString())})</span><b dir="ltr">{fmt(cost.absorb.toString())}</b></div>
                <div className="flex justify-between items-center mt-2 px-3 py-2 rounded-md bg-[var(--sem-info-bg)]">
                  <span className="font-semibold">الكلفة المعيارية / وحدة</span>
                  <b className="text-lg text-[var(--sem-info)]" dir="ltr">{fmt(cost.stdUnit.toString())}</b>
                </div>
                {cost.delta != null && (
                  <div className={`text-xs text-center ${cost.delta.gt(0) ? "text-money-negative" : cost.delta.lt(0) ? "text-money-positive" : "text-muted-foreground"}`}>
                    {cost.delta.eq(0) ? "مطابِقة لكلفة المنتج الحالية" : <>الكلفة الحالية المخزّنة <span dir="ltr">{fmt(cost.stored!.toString())}</span> · فرق <span dir="ltr">{cost.delta.gt(0) ? "+" : ""}{fmt(cost.delta.toString())}</span></>}
                  </div>
                )}
              </CardContent>
            </Card>

            <Card>
              <CardHeader><CardTitle className="text-base">معاينة الوصفة</CardTitle></CardHeader>
              <CardContent className="space-y-2">
                <div className="flex items-center gap-2 text-sm font-semibold">
                  <span className="inline-block rounded-full px-2 py-0.5 text-xs bg-[var(--sem-info-bg)] text-[var(--sem-info)]">ناتج</span>
                  <span>{out?.productName ?? "—"} {out && <span className="text-xs text-muted-foreground font-normal">(1 {out.unitName})</span>}</span>
                </div>
                <div className="text-center text-xs text-muted-foreground">↑ يتطلّب</div>
                <ul className="space-y-1">
                  {comps.map((c) => (
                    <li key={c.key} className="text-sm px-3 py-2 rounded bg-muted/50">
                      <span dir="ltr">{formatQuantity(c.qty)} {c.units.find((u) => u.productUnitId === c.productUnitId)?.unitName ?? ""}</span> {c.productName}{" "}
                      <span className="text-xs text-muted-foreground" dir="ltr">= {formatQuantity(compBaseQty(c).toString())} أساس</span>
                    </li>
                  ))}
                  {comps.length === 0 && <li className="text-xs text-muted-foreground text-center">—</li>}
                </ul>
              </CardContent>
            </Card>
          </div>
        </div>
      )}

      {/* قائمة البطاقات */}
      {!showForm && (
        <>
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
            {pagedRecipes.map((r) => {
              const kind = recipeKindMeta(r);
              const isSelected = selectedRecipeIds.has(Number(r.id));
              const canSelect = r.isActive && r.canRunProduction && !r.outputIsService && !r.outputIsBundle;

              return <Card
                key={Number(r.id)}
                className={`transition-all ${
                  isSelected
                    ? "border-primary ring-2 ring-primary/30 bg-primary/5"
                    : r.isActive
                      ? ""
                      : "opacity-60"
                }`}
              >
                <CardContent className="pt-4 space-y-3">
                  <div className="flex items-start justify-between gap-2">
                    <div
                      className={`flex items-center gap-2 min-w-0 ${canSelect ? "cursor-pointer select-none" : ""}`}
                      onClick={canSelect ? () => toggleSelectRecipe(Number(r.id)) : undefined}
                    >
                      {canSelect && (
                        <input
                          type="checkbox"
                          className="size-4 rounded border-input text-primary focus:ring-primary shrink-0 cursor-pointer"
                          checked={isSelected}
                          onChange={(e) => {
                            e.stopPropagation();
                            toggleSelectRecipe(Number(r.id));
                          }}
                          aria-label={`تحديد وصفة ${r.name}`}
                        />
                      )}
                      <div className="font-semibold leading-snug truncate">{r.name}</div>
                    </div>
                    <div className="flex flex-wrap justify-end gap-1 shrink-0">
                      <span className={`shrink-0 inline-block rounded-full px-2 py-0.5 text-xs ${kind.className}`}>{kind.label}</span>
                      <span className={`shrink-0 inline-block rounded-full px-2 py-0.5 text-xs ${r.isActive ? "badge-status-active" : "bg-muted text-muted-foreground"}`}>{r.isActive ? "مفعّلة" : "معطّلة"}</span>
                    </div>
                  </div>
                  <div className="text-sm text-muted-foreground">→ {r.outputProductName} <span className="text-xs">({r.outputUnitName})</span></div>
                  <div className="grid grid-cols-3 gap-2 border-y py-2 text-center">
                    <div><div className="text-xs text-muted-foreground font-semibold">كلفة المنتج</div><b className="text-sm tabular-nums" dir="ltr">{fmt(r.outputCostPrice)}</b></div>
                    <div><div className="text-xs text-muted-foreground font-semibold">مكوّنات</div><b className="text-sm tabular-nums" dir="ltr">{r.linesCount}</b></div>
                    <div><div className="text-xs text-muted-foreground font-semibold">هدر معياري</div><b className="text-sm tabular-nums" dir="ltr">{pct(r.wasteStdPct ?? 0)}</b></div>
                  </div>
                  <div className="flex items-center gap-2 flex-wrap">
                    {r.outputIsService
                      ? <span className="text-xs font-semibold text-[var(--sem-info)]">تُستهلك عند بيع الخدمة</span>
                      : r.outputIsBundle
                        ? <span className="text-xs font-semibold text-[var(--sem-warn)]">البكج يُوسَّع عند البيع</span>
                        : r.isActive && r.canRunProduction
                          ? <Link href={`/production/new?recipe=${Number(r.id)}`}><Button size="sm">إنتاج بهذه الوصفة ←</Button></Link>
                          : <Button size="sm" disabled>{r.isActive ? "غير جاهزة للإنتاج" : "إنتاج بهذه الوصفة ←"}</Button>}
                    <button className="text-primary text-xs font-semibold" onClick={() => startEdit(Number(r.id))}>تعديل</button>
                    <button className="text-muted-foreground hover:text-primary text-xs font-semibold" onClick={() => duplicate(r)}>تكرار</button>
                    <button className="text-[var(--sem-warn)] text-xs font-semibold" onClick={async () => {
                      if (r.isActive && !(await confirm({ variant: "warning", title: "تعطيل الوصفة", description: `تعطيل وصفة «${r.name}»؟ الوصفات المعطَّلة لا تُستخدم للإنتاج. متابعة؟`, confirmText: "تعطيل" }))) return;
                      setActive.mutate({ id: Number(r.id), active: !r.isActive });
                    }}>{r.isActive ? "تعطيل" : "تفعيل"}</button>
                    <button className="text-[var(--sem-neg)] text-xs font-semibold" onClick={async () => {
                      if (!(await confirmDelete({ description: `حذف وصفة «${r.name}» نهائياً؟ الحذف نهائي ولا يُسترجَع.`, confirmText: "حذف نهائي" }))) return;
                      remove.mutate({ id: Number(r.id) });
                    }}>حذف</button>
                  </div>
                </CardContent>
              </Card>;
            })}
          </div>
          {!list.isLoading && totalFiltered === 0 && (
            <Card><CardContent className="p-6 text-center text-muted-foreground">{q.trim() ? "لا نتائج." : "لا وصفات بعد."}</CardContent></Card>
          )}

          {totalFiltered > 0 && (
            <div
              className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border/70 bg-card/90 px-3.5 py-2 text-xs shadow-2xs"
              aria-label="ترقيم صفحات الوصفات"
            >
              <span className="font-medium text-muted-foreground tabular-nums">
                عرض {fmtInt(rangeFrom)}–{fmtInt(rangeTo)} من {fmtInt(totalFiltered)} وصفة
              </span>
              <div className="flex items-center gap-1.5">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="h-7 gap-1 px-2.5 text-xs"
                  disabled={currentPage <= 1}
                  onClick={() => {
                    setPage((p) => Math.max(1, Math.min(p, totalPages) - 1));
                    if (typeof window !== "undefined") window.scrollTo({ top: 0, behavior: "smooth" });
                  }}
                >
                  <ChevronRight aria-hidden className="size-3.5" />
                  <span>السابق</span>
                </Button>
                <span className="px-2 font-semibold tabular-nums text-foreground">
                  {fmtInt(currentPage)} / {fmtInt(totalPages)}
                </span>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="h-7 gap-1 px-2.5 text-xs"
                  disabled={currentPage >= totalPages}
                  onClick={() => {
                    setPage((p) => Math.min(totalPages, Math.min(p, totalPages) + 1));
                    if (typeof window !== "undefined") window.scrollTo({ top: 0, behavior: "smooth" });
                  }}
                >
                  <span>التالي</span>
                  <ChevronLeft aria-hidden className="size-3.5" />
                </Button>
              </div>
            </div>
          )}

          {/* شريط عائم عند تحديد وصفات متعددة */}
          {selectedCount > 0 && (
            <div className="fixed bottom-6 left-1/2 -translate-x-1/2 z-40 max-w-[calc(100vw-2rem)] bg-card/95 backdrop-blur-md border border-border/80 shadow-2xl rounded-2xl px-4 sm:px-5 py-3 flex items-center justify-between sm:justify-start gap-3 sm:gap-4 animate-in fade-in slide-in-from-bottom-4">
              <div className="flex items-center gap-2 text-sm font-medium">
                <Layers aria-hidden className="size-4 text-primary shrink-0" />
                <span className="whitespace-nowrap">تم تحديد {countLabel}</span>
              </div>

              <div className="flex items-center gap-2">
                <Button
                  variant="ghost"
                  size="sm"
                  className="text-xs text-muted-foreground hover:text-foreground h-8"
                  onClick={() => setSelectedRecipeIds(new Set())}
                >
                  إلغاء التحديد
                </Button>

                <Button
                  size="sm"
                  className="gap-2 h-8"
                  onClick={() => setIsMultiRecipeOpen(true)}
                >
                  <span>إنتاج الوصفات المحددة ({countLabel})</span>
                  <ArrowLeft aria-hidden className="size-3.5" />
                </Button>
              </div>
            </div>
          )}
        </>
      )}

      <BundleKitProductionDialog
        open={isBundleKitOpen}
        onOpenChange={setIsBundleKitOpen}
        branchId={branchId}
      />

      <MultiRecipeProductionDialog
        open={isMultiRecipeOpen}
        onOpenChange={setIsMultiRecipeOpen}
        recipeIds={Array.from(validSelectedRecipeIds)}
        onRemoveRecipeId={(id) => {
          setSelectedRecipeIds((prev) => {
            const next = new Set(prev);
            next.delete(id);
            return next;
          });
        }}
        onClearSelection={() => setSelectedRecipeIds(new Set())}
        branchId={branchId ?? undefined}
      />

      {substitutingComp && editId != null && (
        <MaterialSubstitutionDialog
          open={Boolean(substitutingComp)}
          onOpenChange={(open) => {
            if (!open) setSubstitutingComp(null);
          }}
          recipeId={editId}
          recipeName={name}
          originalVariantId={substitutingComp.variantId}
          originalProductName={substitutingComp.productName}
          originalSku={substitutingComp.sku}
          originalQtyPerOutputBase={substitutingComp.qty}
          originalUnitName={substitutingComp.unitName}
          originalCostPrice={substitutingComp.costPrice}
          branchId={branchId}
          defaultScope="permanent"
          onPermanentSuccess={() => {
            setSubstitutingComp(null);
            if (editId) startEdit(editId);
          }}
        />
      )}
    </div>
  );
}
