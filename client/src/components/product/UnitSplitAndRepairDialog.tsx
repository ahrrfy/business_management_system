import { useEffect, useMemo, useState } from "react";
import { Wrench } from "lucide-react";
import { MoneyInput } from "@/components/form/MoneyInput";
import { NumberInput } from "@/components/form/NumberInput";
import { AppSelect } from "@/components/ui/AppSelect";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { notify } from "@/lib/notify";
import { trpc } from "@/lib/trpc";

export interface UnitSummaryForRepair {
  name: string;
  factor: string;
  isBase: boolean;
  sellInStore: boolean;
  retail: string;
  wholesale: string;
  government: string;
  barcode?: string;
}

interface UnitSplitAndRepairDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  productId: number;
  productName: string;
  singleVariantId?: number | null;
  units: ReadonlyArray<UnitSummaryForRepair>;
  onApplied: () => void;
}

type RepairTab = "split" | "supersede" | "rename";

function buildTierPrices(retail: string, wholesale: string, government: string) {
  const rows: Array<{ priceTier: "RETAIL" | "WHOLESALE" | "GOVERNMENT"; price: string }> = [];
  if (retail.trim()) rows.push({ priceTier: "RETAIL", price: retail.trim() });
  if (wholesale.trim()) rows.push({ priceTier: "WHOLESALE", price: wholesale.trim() });
  if (government.trim()) rows.push({ priceTier: "GOVERNMENT", price: government.trim() });
  return rows;
}

export function UnitSplitAndRepairDialog({
  open,
  onOpenChange,
  productId,
  productName,
  singleVariantId,
  units,
  onApplied,
}: UnitSplitAndRepairDialogProps) {
  const utils = trpc.useUtils();
  const baseUnit = useMemo(() => units.find((u) => u.isBase) ?? units[0], [units]);
  const subUnits = useMemo(() => units.filter((u) => !u.isBase && u.name.trim()), [units]);

  const [tab, setTab] = useState<RepairTab>("split");

  // ── 1) حالة تفكيك وحدة الأساس إلى وحدتين ──
  const [splitFactor, setSplitFactor] = useState("12");
  const [newBaseName, setNewBaseName] = useState("قطعة");
  const [packName, setPackName] = useState("باكيت");
  const [baseRetail, setBaseRetail] = useState("");
  const [baseWholesale, setBaseWholesale] = useState("");
  const [baseGov, setBaseGov] = useState("");
  const [packRetail, setPackRetail] = useState("");
  const [packWholesale, setPackWholesale] = useState("");
  const [packGov, setPackGov] = useState("");
  const [transferBarcodeToPack, setTransferBarcodeToPack] = useState(true);
  const [packSellInStore, setPackSellInStore] = useState(false);
  const [pieceBarcode, setPieceBarcode] = useState("");
  const [packBarcode, setPackBarcode] = useState("");
  const [splitReason, setSplitReason] = useState("");

  // ── 2) حالة تعديل عبوة فرعية ──
  const [targetSubName, setTargetSubName] = useState("");
  const [nextSubName, setNextSubName] = useState("");
  const [nextSubFactor, setNextSubFactor] = useState("12");
  const [subRetail, setSubRetail] = useState("");
  const [subWholesale, setSubWholesale] = useState("");
  const [subGov, setSubGov] = useState("");
  const [subSellInStore, setSubSellInStore] = useState(false);
  const [subBarcode, setSubBarcode] = useState("");
  const [subReason, setSubReason] = useState("");

  // ── 3) حالة تصحيح اسم وحدة ──
  const [renameTarget, setRenameTarget] = useState("");
  const [renameValue, setRenameValue] = useState("");
  const [renameReason, setRenameReason] = useState("");

  useEffect(() => {
    if (!open) return;
    const curBase = baseUnit?.name?.trim() || "قطعة";
    setNewBaseName("قطعة");
    setPackName(curBase !== "قطعة" ? curBase : "باكيت");
    setPackRetail(baseUnit?.retail ?? "");
    setPackWholesale(baseUnit?.wholesale ?? "");
    setPackGov(baseUnit?.government ?? "");
    setBaseRetail("");
    setBaseWholesale("");
    setBaseGov("");
    setTransferBarcodeToPack(Boolean(baseUnit?.barcode));
    setPieceBarcode("");
    setPackBarcode(baseUnit?.barcode ?? "");
    setSplitReason("");

    const firstSub = subUnits[0];
    if (firstSub) {
      setTargetSubName(firstSub.name);
      setNextSubName(firstSub.name);
      setNextSubFactor(firstSub.factor || "12");
      setSubRetail(firstSub.retail || "");
      setSubWholesale(firstSub.wholesale || "");
      setSubGov(firstSub.government || "");
      setSubSellInStore(firstSub.sellInStore);
      setSubBarcode(firstSub.barcode ?? "");
    } else {
      setTargetSubName("");
    }
    setSubReason("");

    setRenameTarget(curBase);
    setRenameValue(curBase);
    setRenameReason("");
  }, [open, baseUnit, subUnits]);

  const numericSplitFactor = Number(splitFactor.trim());
  const validSplitFactor = Number.isInteger(numericSplitFactor) && numericSplitFactor >= 2;

  const previewQ = trpc.catalog.previewSplitBaseUnit.useQuery(
    {
      productId,
      splitFactor: validSplitFactor ? String(numericSplitFactor) : "2",
      newBaseUnitName: newBaseName.trim() || "قطعة",
      packUnitName: packName.trim() || "باكيت",
      basePrices: baseRetail.trim() ? buildTierPrices(baseRetail, baseWholesale, baseGov) : undefined,
      packPrices: packRetail.trim() ? buildTierPrices(packRetail, packWholesale, packGov) : undefined,
    },
    {
      enabled: open && tab === "split" && validSplitFactor && productId > 0,
      staleTime: 3000,
    },
  );

  async function refreshAll() {
    await Promise.all([
      utils.catalog.getForVariantEdit.invalidate({ productId }),
      utils.catalog.adminList.invalidate(),
      utils.catalog.posList.invalidate(),
      utils.catalog.productVersions.invalidate({ productId }),
    ]);
    onApplied();
    onOpenChange(false);
  }

  const splitMut = trpc.catalog.splitBaseUnit.useMutation({
    onSuccess: async (res) => {
      notify.ok(`تم تفكيك الوحدة بنجاح (×${res.splitFactor}) وتحديث الأرصدة والأسعار`);
      await refreshAll();
    },
    onError: (err) => notify.err(err.message),
  });

  const supersedeMut = trpc.catalog.supersedeSubUnit.useMutation({
    onSuccess: async (res) => {
      const modeMsg =
        res.superseded > 0
          ? "مع حفظ تاريخ الفواتير السابقة وإنشاء العبوة المصححة"
          : "في مكانها بنجاح";
      notify.ok(`تم تحديث العبوة الفرعية ${modeMsg}`);
      await refreshAll();
    },
    onError: (err) => notify.err(err.message),
  });

  const renameMut = trpc.catalog.renameProductUnit.useMutation({
    onSuccess: async () => {
      notify.ok("تم تصحيح اسم الوحدة بنجاح");
      await refreshAll();
    },
    onError: (err) => notify.err(err.message),
  });

  const packDerivedPiecePrice = useMemo(() => {
    const pr = parseFloat(packRetail);
    if (!validSplitFactor || !(pr > 0)) return null;
    return Math.round((pr / numericSplitFactor) * 100) / 100;
  }, [packRetail, validSplitFactor, numericSplitFactor]);

  const subDerivedPiecePrice = useMemo(() => {
    const f = Number(nextSubFactor.trim());
    const pr = parseFloat(subRetail);
    if (!(f > 1) || !(pr > 0)) return null;
    return Math.round((pr / f) * 100) / 100;
  }, [nextSubFactor, subRetail]);

  function handleSelectSubTarget(name: string) {
    setTargetSubName(name);
    const found = subUnits.find((u) => u.name === name);
    if (!found) return;
    setNextSubName(found.name);
    setNextSubFactor(found.factor || "12");
    setSubRetail(found.retail || "");
    setSubWholesale(found.wholesale || "");
    setSubGov(found.government || "");
    setSubSellInStore(found.sellInStore);
    setSubBarcode(found.barcode ?? "");
  }

  function submitSplit() {
    if (!validSplitFactor) {
      notify.err("عدد القطع داخل العبوة يجب أن يكون عدداً صحيحاً (2 فأكثر)");
      return;
    }
    if (!newBaseName.trim() || !packName.trim()) {
      notify.err("أدخل اسم وحدة القطعة واسم وحدة العبوة");
      return;
    }
    if (!baseRetail.trim() || !(parseFloat(baseRetail) > 0)) {
      notify.err("أدخل سعر المفرد للقطعة الواحدة");
      return;
    }
    if (!packRetail.trim() || !(parseFloat(packRetail) > 0)) {
      notify.err("أدخل سعر المفرد للعبوة الكبرى");
      return;
    }
    if (splitReason.trim().length < 5) {
      notify.err("اكتب سبب التفكيك والتصحيح (5 أحرف على الأقل)");
      return;
    }
    const vKey = singleVariantId != null ? String(singleVariantId) : null;
    const trimmedPieceBc = pieceBarcode.trim();
    const trimmedPackBc = packBarcode.trim();
    splitMut.mutate({
      productId,
      splitFactor: String(numericSplitFactor),
      newBaseUnitName: newBaseName.trim(),
      packUnitName: packName.trim(),
      packIsStoreSaleUnit: packSellInStore,
      transferExistingBarcodeToPack: transferBarcodeToPack,
      basePrices: buildTierPrices(baseRetail, baseWholesale, baseGov),
      packPrices: buildTierPrices(packRetail, packWholesale, packGov),
      ...(vKey && trimmedPieceBc ? { baseBarcodes: { [vKey]: trimmedPieceBc } } : {}),
      ...(vKey && trimmedPackBc ? { packBarcodes: { [vKey]: trimmedPackBc } } : {}),
      reason: splitReason.trim(),
    });
  }

  function submitSupersede() {
    if (!targetSubName) {
      notify.err("اختر العبوة الفرعية المراد تعديلها");
      return;
    }
    const f = Number(nextSubFactor.trim());
    if (!Number.isInteger(f) || f <= 1) {
      notify.err("عدد القطع بالعبوة يجب أن يكون عدداً صحيحاً أكبر من 1");
      return;
    }
    if (!subRetail.trim() || !(parseFloat(subRetail) > 0)) {
      notify.err("أدخل سعر البيع المفرد للعبوة");
      return;
    }
    const vKey = singleVariantId != null ? String(singleVariantId) : null;
    const targetSummary = subUnits.find((u) => u.name === targetSubName);
    const trimmedSubBc = subBarcode.trim();
    const shouldSendSubBarcodeOverride =
      Boolean(vKey) && (trimmedSubBc !== "" || targetSummary?.barcode != null);
    supersedeMut.mutate({
      productId,
      targetUnitName: targetSubName,
      newUnitName: nextSubName.trim() || targetSubName,
      newConversionFactor: String(f),
      isStoreSaleUnit: subSellInStore,
      prices: buildTierPrices(subRetail, subWholesale, subGov),
      ...(shouldSendSubBarcodeOverride && vKey ? { unitBarcodes: { [vKey]: trimmedSubBc } } : {}),
      reason: subReason.trim() || null,
    });
  }

  function submitRename() {
    if (!renameTarget || !renameValue.trim()) {
      notify.err("أدخل الاسم الجديد للوحدة");
      return;
    }
    renameMut.mutate({
      productId,
      oldUnitName: renameTarget,
      newUnitName: renameValue.trim(),
      reason: renameReason.trim() || null,
    });
  }

  const isBusy = splitMut.isPending || supersedeMut.isPending || renameMut.isPending;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-2xl max-h-[90vh] overflow-y-auto" dir="rtl">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-base">
            <Wrench className="size-4 text-primary" />
            تفكيك وتصحيح الوحدات والأسعار — «{productName}»
          </DialogTitle>
          <DialogDescription className="text-xs">
            معالجة أخطاء إدخال الوحدات بأمان محاسبي كامل دون كسر الفواتير السابقة أو تقييم المخزون.
          </DialogDescription>
        </DialogHeader>

        {/* شريط التبويبات الثلاثة */}
        <div
          role="tablist"
          aria-label="نوع معالجة الوحدة"
          className="inline-flex w-full max-w-full flex-nowrap items-center gap-1 overflow-x-auto rounded-xl border border-border/75 bg-[var(--macos-trough-bg,var(--muted))] p-1 text-xs shadow-[var(--macos-trough-shadow)] backdrop-blur-lg [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
        >
          <button
            type="button"
            role="tab"
            aria-selected={tab === "split"}
            onClick={() => setTab("split")}
            className={`flex-1 min-h-8 shrink-0 whitespace-nowrap rounded-lg border px-2.5 py-1.5 font-medium transition-[color,background-color,border-color,box-shadow,transform] duration-150 active:scale-[0.985] ${
              tab === "split"
                ? "border-border/80 bg-[var(--macos-pill-bg,var(--card))] font-semibold text-foreground shadow-[var(--macos-pill-shadow)] dark:border-[#2a3850]"
                : "border-transparent text-muted-foreground hover:text-foreground"
            }`}
          >
            تفكيك وحدة إلى وحدتين
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "supersede"}
            onClick={() => setTab("supersede")}
            className={`flex-1 min-h-8 shrink-0 whitespace-nowrap rounded-lg border px-2.5 py-1.5 font-medium transition-[color,background-color,border-color,box-shadow,transform] duration-150 active:scale-[0.985] ${
              tab === "supersede"
                ? "border-border/80 bg-[var(--macos-pill-bg,var(--card))] font-semibold text-foreground shadow-[var(--macos-pill-shadow)] dark:border-[#2a3850]"
                : "border-transparent text-muted-foreground hover:text-foreground"
            }`}
          >
            تعديل عبوة ومعاملها
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "rename"}
            onClick={() => setTab("rename")}
            className={`flex-1 min-h-8 shrink-0 whitespace-nowrap rounded-lg border px-2.5 py-1.5 font-medium transition-[color,background-color,border-color,box-shadow,transform] duration-150 active:scale-[0.985] ${
              tab === "rename"
                ? "border-border/80 bg-[var(--macos-pill-bg,var(--card))] font-semibold text-foreground shadow-[var(--macos-pill-shadow)] dark:border-[#2a3850]"
                : "border-transparent text-muted-foreground hover:text-foreground"
            }`}
          >
            تصحيح اسم وحدة
          </button>
        </div>

        {tab === "split" && (
          <div className="space-y-3 text-xs">
            <div className="rounded-md border bg-muted/30 p-2.5 leading-relaxed text-muted-foreground">
              يُستعمل عندما أُدخل الصنف سابقاً بوحدة واحدة هي العبوة الكبرى (الحالية: <b className="text-foreground">{baseUnit?.name || "قطعة"}</b>)،
              وتريد تحويلها إلى <b>وحدتين</b>: وحدة قطعة أساس (معامل 1) + وحدة عبوة كبرى بمعاملها وأسعار كلٍّ منهما مع تحويل الرصيد والتكلفة ذرياً.
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
              <div>
                <label htmlFor="unit-split-base-name" className="mb-1 block font-medium">اسم وحدة القطعة (الأساس) *</label>
                <Input id="unit-split-base-name" value={newBaseName} onChange={(e) => setNewBaseName(e.target.value)} placeholder="قطعة" className="h-8 text-xs" />
              </div>
              <div>
                <label htmlFor="unit-split-pack-name" className="mb-1 block font-medium">اسم وحدة العبوة الكبرى *</label>
                <Input id="unit-split-pack-name" value={packName} onChange={(e) => setPackName(e.target.value)} placeholder="كرتون / باكيت / درزن" className="h-8 text-xs" />
              </div>
              <div>
                <span className="mb-1 block font-medium">عدد القطع بالعبوة *</span>
                <NumberInput value={splitFactor} onChange={setSplitFactor} placeholder="12" className="h-8 text-center text-xs" ariaLabel="عدد القطع بالعبوة" />
              </div>
            </div>

            {/* أسعار القطعة المفردة */}
            <div className="rounded-lg border p-3 space-y-2">
              <div className="flex items-center justify-between">
                <span className="font-semibold text-foreground">1) أسعار «{newBaseName || "القطعة"}» (معامل 1)</span>
                {packDerivedPiecePrice != null && !baseRetail.trim() && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="h-6 px-2 text-2xs"
                    onClick={() => setBaseRetail(String(Math.round(packDerivedPiecePrice)))}
                  >
                    تعبئة من قسمة العبوة ({packDerivedPiecePrice.toLocaleString("en-US")} د.ع)
                  </Button>
                )}
              </div>
              <div className="grid grid-cols-3 gap-2">
                <div>
                  <label htmlFor="unit-split-base-retail" className="mb-1 block text-2xs text-muted-foreground">سعر المفرد (د.ع) *</label>
                  <MoneyInput id="unit-split-base-retail" value={baseRetail} onChange={setBaseRetail} placeholder="مفرد القطعة" className="h-8 text-xs" ariaLabel="سعر مفرد القطعة" />
                </div>
                <div>
                  <label htmlFor="unit-split-base-wholesale" className="mb-1 block text-2xs text-muted-foreground">سعر الجملة (د.ع)</label>
                  <MoneyInput id="unit-split-base-wholesale" value={baseWholesale} onChange={setBaseWholesale} placeholder="اختياري" className="h-8 text-xs" ariaLabel="سعر جملة القطعة" />
                </div>
                <div>
                  <label htmlFor="unit-split-base-gov" className="mb-1 block text-2xs text-muted-foreground">مؤسسات ودوائر (د.ع)</label>
                  <MoneyInput id="unit-split-base-gov" value={baseGov} onChange={setBaseGov} placeholder="اختياري" className="h-8 text-xs" ariaLabel="سعر مؤسسات القطعة" />
                </div>
              </div>
              {singleVariantId != null && (
                <div>
                  <label htmlFor="unit-split-piece-barcode" className="mb-1 block text-2xs text-muted-foreground">باركود القطعة المفردة (اختياري)</label>
                  <Input id="unit-split-piece-barcode" dir="ltr" value={pieceBarcode} onChange={(e) => setPieceBarcode(e.target.value)} placeholder="اتركه فارغاً أو امسح باركود القطعة" className="h-8 font-mono text-xs" />
                </div>
              )}
            </div>

            {/* أسعار العبوة الكبرى */}
            <div className="rounded-lg border p-3 space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-semibold text-foreground">
                  2) أسعار «{packName || "العبوة"}» ({validSplitFactor ? `${numericSplitFactor} ${newBaseName || "قطعة"}` : "—"})
                </span>
                {packDerivedPiecePrice != null && (
                  <Badge variant="secondary" className="text-2xs">
                    = تكافئ {packDerivedPiecePrice.toLocaleString("en-US")} د.ع للقطعة الواحدة
                  </Badge>
                )}
              </div>
              <div className="grid grid-cols-3 gap-2">
                <div>
                  <label htmlFor="unit-split-pack-retail" className="mb-1 block text-2xs text-muted-foreground">سعر المفرد (د.ع) *</label>
                  <MoneyInput id="unit-split-pack-retail" value={packRetail} onChange={setPackRetail} placeholder="مفرد العبوة" className="h-8 text-xs" ariaLabel="سعر مفرد العبوة" />
                </div>
                <div>
                  <label htmlFor="unit-split-pack-wholesale" className="mb-1 block text-2xs text-muted-foreground">سعر الجملة (د.ع)</label>
                  <MoneyInput id="unit-split-pack-wholesale" value={packWholesale} onChange={setPackWholesale} placeholder="اختياري" className="h-8 text-xs" ariaLabel="سعر جملة العبوة" />
                </div>
                <div>
                  <label htmlFor="unit-split-pack-gov" className="mb-1 block text-2xs text-muted-foreground">مؤسسات ودوائر (د.ع)</label>
                  <MoneyInput id="unit-split-pack-gov" value={packGov} onChange={setPackGov} placeholder="اختياري" className="h-8 text-xs" ariaLabel="سعر مؤسسات العبوة" />
                </div>
              </div>
              {singleVariantId != null && (
                <div>
                  <label htmlFor="unit-split-pack-barcode" className="mb-1 block text-2xs text-muted-foreground">باركود العبوة الكبرى (اختياري)</label>
                  <Input id="unit-split-pack-barcode" dir="ltr" value={packBarcode} onChange={(e) => setPackBarcode(e.target.value)} placeholder="باركود الكرتون أو الباكيت" className="h-8 font-mono text-xs" />
                </div>
              )}
              <div className="flex flex-wrap items-center gap-4 pt-1">
                <label className="flex items-center gap-1.5 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={transferBarcodeToPack}
                    onChange={(e) => {
                      const checked = e.target.checked;
                      setTransferBarcodeToPack(checked);
                      if (singleVariantId != null && baseUnit?.barcode) {
                        if (checked) {
                          setPackBarcode(baseUnit.barcode);
                          if (pieceBarcode === baseUnit.barcode) setPieceBarcode("");
                        } else {
                          setPieceBarcode(baseUnit.barcode);
                          if (packBarcode === baseUnit.barcode) setPackBarcode("");
                        }
                      }
                    }}
                  />
                  <span>نقل الباركود المسجّل سابقاً إلى العبوة الكبرى</span>
                </label>
                <label className="flex items-center gap-1.5 cursor-pointer">
                  <input type="checkbox" checked={packSellInStore} onChange={(e) => setPackSellInStore(e.target.checked)} />
                  <span>إتاحة بيع العبوة في المتجر الإلكتروني</span>
                </label>
              </div>
            </div>

            {/* معاينة حسابية مباشرة */}
            {previewQ.data && (
              <div className="rounded-lg border border-primary/30 bg-primary/5 p-3 space-y-2">
                <div className="font-semibold text-foreground">المعاينة الحسابية قبل التنفيذ:</div>
                {previewQ.data.variants.map((v) => (
                  <div key={v.variantId} className="flex flex-wrap items-center justify-between gap-2 text-2xs">
                    <span>تكلفة ({v.sku}):</span>
                    <span dir="ltr" className="font-mono">
                      {Number(v.oldCostPrice).toLocaleString("en-US")} د.ع &rarr; <b>{Number(v.newCostPrice).toLocaleString("en-US")} د.ع / {newBaseName || "قطعة"}</b>
                    </span>
                  </div>
                ))}
                {previewQ.data.branchRows.length > 0 ? (
                  <div className="space-y-1 border-t pt-1.5 text-2xs">
                    {previewQ.data.branchRows.map((r) => (
                      <div key={`${r.branchId}-${r.variantId}`} className="flex items-center justify-between">
                        <span>رصيد الفرع #{r.branchId} ({r.sku}):</span>
                        <span>
                          <b>{r.oldQuantity}</b> {previewQ.data?.currentBaseUnitName} &times; {previewQ.data?.splitFactor} ={" "}
                          <b className="text-primary">{r.newQuantity} {newBaseName || "قطعة"}</b>
                        </span>
                      </div>
                    ))}
                    <div className="flex items-center justify-between pt-1 font-medium">
                      <span>إجمالي قيمة المخزون الدفترية:</span>
                      <span dir="ltr" className="font-mono">
                        {Number(previewQ.data.totalOldValuationIqd).toLocaleString("en-US")} &rarr; {Number(previewQ.data.totalNewValuationIqd).toLocaleString("en-US")} د.ع
                      </span>
                    </div>
                  </div>
                ) : (
                  <div className="text-2xs text-muted-foreground">الرصيد المخزني الحالي صفري — سيُضبط هيكل الوحدتين والتكلفة والأسعار فوراً.</div>
                )}
                {previewQ.data.warnings.length > 0 && (
                  <div className="rounded border border-[var(--sem-warn)]/40 bg-[var(--sem-warn-bg)] p-2 text-2xs text-[var(--sem-warn)] space-y-0.5">
                    {previewQ.data.warnings.map((w, idx) => (
                      <div key={idx}>• {w}</div>
                    ))}
                  </div>
                )}
              </div>
            )}

            <div>
              <label htmlFor="unit-split-reason" className="mb-1 block font-medium">سبب التفكيك والتصحيح (إلزامي للتدقيق) *</label>
              <Input
                id="unit-split-reason"
                value={splitReason}
                onChange={(e) => setSplitReason(e.target.value)}
                placeholder="مثال: أُدخل الصنف بالكرتون (12 قطعة) والصحيح بيعه بالقطعة وبالكرتون"
                className="h-8 text-xs"
              />
            </div>
          </div>
        )}

        {tab === "supersede" && (
          <div className="space-y-3 text-xs">
            {subUnits.length === 0 ? (
              <div className="rounded-md border bg-muted/30 p-4 text-center text-muted-foreground">
                لا توجد حالياً عبوة فرعية ثانية على هذا الصنف. إذا أُدخل الصنف بوحدة واحدة وتريد تقسيمها إلى قطعة وعبوة، اختر تبويب <b>«تفكيك وحدة إلى وحدتين»</b>.
              </div>
            ) : (
              <>
                <div className="rounded-md border bg-muted/30 p-2.5 text-muted-foreground leading-relaxed">
                  يتيح تصحيح <b>عدد القطع بالعبوة</b> وأسعارها حتى لو صدرت فواتير سابقة عليها (يحفظ النظام الفواتير القديمة بمعاملها التاريخي ويعتمد العبوة المصححة للمبيعات الجديدة).
                </div>
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                  <div>
                    <label htmlFor="unit-supersede-current" className="mb-1 block font-medium">العبوة الحالية</label>
                    <AppSelect id="unit-supersede-current" aria-label="العبوة الحالية" value={targetSubName} onValueChange={handleSelectSubTarget} className="h-8 text-xs">
                      {subUnits.map((u) => (
                        <option key={u.name} value={u.name}>
                          {u.name} (×{u.factor})
                        </option>
                      ))}
                    </AppSelect>
                  </div>
                  <div>
                    <label htmlFor="unit-supersede-name" className="mb-1 block font-medium">الاسم المصحّح للعبوة *</label>
                    <Input id="unit-supersede-name" value={nextSubName} onChange={(e) => setNextSubName(e.target.value)} className="h-8 text-xs" />
                  </div>
                  <div>
                    <span className="mb-1 block font-medium">عدد القطع بالعبوة *</span>
                    <NumberInput value={nextSubFactor} onChange={setNextSubFactor} className="h-8 text-center text-xs" ariaLabel="عدد القطع بالعبوة" />
                  </div>
                </div>
                <div className="rounded-lg border p-3 space-y-2">
                  <div className="flex items-center justify-between">
                    <span className="font-semibold">أسعار العبوة المصحّحة</span>
                    {subDerivedPiecePrice != null && (
                      <Badge variant="secondary" className="text-2xs">
                        = تكافئ {subDerivedPiecePrice.toLocaleString("en-US")} د.ع للقطعة
                      </Badge>
                    )}
                  </div>
                  <div className="grid grid-cols-3 gap-2">
                    <div>
                      <label htmlFor="unit-supersede-retail" className="mb-1 block text-2xs text-muted-foreground">سعر المفرد (د.ع) *</label>
                      <MoneyInput id="unit-supersede-retail" value={subRetail} onChange={setSubRetail} className="h-8 text-xs" ariaLabel="سعر مفرد العبوة" />
                    </div>
                    <div>
                      <label htmlFor="unit-supersede-wholesale" className="mb-1 block text-2xs text-muted-foreground">سعر الجملة (د.ع)</label>
                      <MoneyInput id="unit-supersede-wholesale" value={subWholesale} onChange={setSubWholesale} className="h-8 text-xs" ariaLabel="سعر جملة العبوة" />
                    </div>
                    <div>
                      <label htmlFor="unit-supersede-gov" className="mb-1 block text-2xs text-muted-foreground">مؤسسات ودوائر (د.ع)</label>
                      <MoneyInput id="unit-supersede-gov" value={subGov} onChange={setSubGov} className="h-8 text-xs" ariaLabel="سعر مؤسسات العبوة" />
                    </div>
                  </div>
                  {singleVariantId != null && (
                    <div>
                      <label htmlFor="unit-supersede-barcode" className="mb-1 block text-2xs text-muted-foreground">باركود العبوة (اختياري)</label>
                      <Input id="unit-supersede-barcode" dir="ltr" value={subBarcode} onChange={(e) => setSubBarcode(e.target.value)} className="h-8 font-mono text-xs" />
                    </div>
                  )}
                  <label className="flex items-center gap-1.5 pt-1 cursor-pointer">
                    <input type="checkbox" checked={subSellInStore} onChange={(e) => setSubSellInStore(e.target.checked)} />
                    <span>متاحة للبيع في المتجر الإلكتروني</span>
                  </label>
                </div>
                <div>
                  <label htmlFor="unit-supersede-reason" className="mb-1 block font-medium">سبب التعديل (اختياري)</label>
                  <Input id="unit-supersede-reason" value={subReason} onChange={(e) => setSubReason(e.target.value)} placeholder="مثال: العبوة الفعلية من المورّد تحتوي 12 قطعة بدلاً من 10" className="h-8 text-xs" />
                </div>
              </>
            )}
          </div>
        )}

        {tab === "rename" && (
          <div className="space-y-3 text-xs">
            <div className="rounded-md border bg-muted/30 p-2.5 text-muted-foreground leading-relaxed">
              يصحّح الاسم الإملائي لأي وحدة (سواء كانت وحدة الأساس أو عبوة فرعية) في مكانها مباشرةً دون المساس بالأرصدة أو الأسعار أو الباركود.
            </div>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div>
                <label htmlFor="unit-rename-target" className="mb-1 block font-medium">الوحدة المراد تصحيح اسمها</label>
                <AppSelect
                  id="unit-rename-target"
                  aria-label="الوحدة المراد تصحيح اسمها"
                  value={renameTarget}
                  onValueChange={(val) => {
                    setRenameTarget(val);
                    setRenameValue(val);
                  }}
                  className="h-8 text-xs"
                >
                  {units.filter((u) => u.name.trim()).map((u) => (
                    <option key={u.name} value={u.name}>
                      {u.name} {u.isBase ? "(وحدة الأساس)" : `(×${u.factor})`}
                    </option>
                  ))}
                </AppSelect>
              </div>
              <div>
                <label htmlFor="unit-rename-value" className="mb-1 block font-medium">الاسم الصحيح الجديد *</label>
                <Input id="unit-rename-value" value={renameValue} onChange={(e) => setRenameValue(e.target.value)} placeholder="قطعة / باكيت / رزمة / كرتون" className="h-8 text-xs" />
              </div>
            </div>
            <div>
              <label htmlFor="unit-rename-reason" className="mb-1 block font-medium">ملاحظة التدقيق (اختياري)</label>
              <Input id="unit-rename-reason" value={renameReason} onChange={(e) => setRenameReason(e.target.value)} placeholder="تصحيح مسمّى الوحدة" className="h-8 text-xs" />
            </div>
          </div>
        )}

        <DialogFooter className="gap-2 sm:justify-between">
          <Button type="button" variant="outline" size="sm" onClick={() => onOpenChange(false)} disabled={isBusy}>
            إغلاق
          </Button>
          {tab === "split" && (
            <Button type="button" size="sm" onClick={submitSplit} disabled={isBusy}>
              {splitMut.isPending ? "جارٍ التفكيك والتحديث…" : "تنفيذ التفكيك وتثبيت الوحدتين والأسعار"}
            </Button>
          )}
          {tab === "supersede" && subUnits.length > 0 && (
            <Button type="button" size="sm" onClick={submitSupersede} disabled={isBusy}>
              {supersedeMut.isPending ? "جارٍ الحفظ…" : "حفظ العبوة المصحّحة والأسعار"}
            </Button>
          )}
          {tab === "rename" && (
            <Button type="button" size="sm" onClick={submitRename} disabled={isBusy}>
              {renameMut.isPending ? "جارٍ التصحيح…" : "حفظ الاسم الجديد"}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
