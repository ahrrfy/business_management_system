import { useCatalogPeopleOperationAccess } from "@/lib/catalogPeopleOperationAccess";
// gstack B12 (٧/٧/٢٦): تبويب/قسم تعديل وصفة البكج داخل ProductEdit — كان endpoints
// `bundles.setComponents/getComponents/previewImpact/searchComponents` موجودة بلا مستهلك.
// يعرض المكوّنات الحاليّة + زر حذف + منتقي بحث لإضافة مكوّن + تنبيه أثر التعديل.
import { AlertTriangle, Boxes, Plus, Save, X } from "lucide-react";
import { lazy, Suspense, useMemo, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { UnifiedSearchInput } from "@/components/search/UnifiedSearchInput";
import { useDebouncedValue } from "@/hooks/useDebouncedValue";
import { trpc } from "@/lib/trpc";
import { D, formatIqd, formatQuantity, round2 } from "@/lib/money";
import { ACTION_LABELS } from "@shared/actionLabels";

const LazyBundleKitProductionDialog = lazy(() =>
  import("@/components/production/bundle-kit/BundleKitProductionDialog").then((m) => ({
    default: m.BundleKitProductionDialog,
  })),
);

type Component = {
  componentVariantId: number;
  componentBaseQuantity: number;
  componentUnitId?: number | null;
  sortOrder?: number;
  notes?: string | null;
  productName?: string;
  sku?: string;
  costPrice?: string;
};

export default function BundleRecipeCard({ bundleVariantId }: { bundleVariantId: number }) {
  const { can } = useCatalogPeopleOperationAccess();
  const utils = trpc.useUtils();
  const compQ = trpc.bundles.getComponents.useQuery({ bundleVariantId }, { enabled: can("bundles.getComponents") });
  const impactQ = trpc.bundles.previewImpact.useQuery({ bundleVariantId }, { enabled: can("bundles.previewImpact") });

  const [editing, setEditing] = useState<Component[] | null>(null);
  const [picker, setPicker] = useState("");
  const [error, setError] = useState("");
  const [isKitOpen, setIsKitOpen] = useState(false);

  const rows = useMemo<Component[]>(() => {
    if (editing) return editing;
    return (compQ.data?.components ?? []).map((c, idx) => ({
      componentVariantId: c.componentVariantId,
      componentBaseQuantity: c.componentBaseQuantity,
      componentUnitId: c.componentUnitId ?? null,
      sortOrder: c.sortOrder ?? idx,
      notes: c.notes ?? null,
      productName: c.componentProductName,
      sku: c.componentSku,
      costPrice: c.componentCostPrice,
    }));
  }, [editing, compQ.data]);

  const totalCost = useMemo(() => {
    return rows.reduce((sum, r) => {
      const unitCost = round2(D(r.costPrice ?? "0"));
      return sum.plus(unitCost.mul(r.componentBaseQuantity));
    }, D(0));
  }, [rows]);

  const pickerDeb = useDebouncedValue(picker, 300);
  const searchQ = trpc.bundles.searchComponents.useQuery(
    { q: pickerDeb, limit: 20 },
    { enabled: can("bundles.searchComponents") && (!!editing && pickerDeb.trim().length >= 2), staleTime: 5_000 },
  );

  const setMut = trpc.bundles.setComponents.useMutation({
    onSuccess: async () => {
      await Promise.all([
        utils.bundles.getComponents.invalidate(),
        utils.bundles.previewImpact.invalidate(),
        utils.catalog.getForVariantEdit.invalidate(),
      ]);
      setEditing(null);
      setPicker("");
      setError("");
    },
    onError: (e) => setError(e.message),
  });

  function startEdit() {
    setEditing(rows.map((r) => ({ ...r })));
    setError("");
  }
  function cancelEdit() {
    setEditing(null);
    setPicker("");
    setError("");
  }
  function updateQty(vid: number, qty: number) {
    setEditing((prev) => (prev ?? []).map((r) => (r.componentVariantId === vid ? { ...r, componentBaseQuantity: Math.max(1, Math.trunc(qty)) } : r)));
  }
  function removeRow(vid: number) {
    setEditing((prev) => (prev ?? []).filter((r) => r.componentVariantId !== vid));
  }
  function addRow(vid: number, name: string, sku: string, costPrice?: string, unitId?: number | null) {
    setEditing((prev) => {
      const list = prev ?? [];
      if (list.some((r) => r.componentVariantId === vid)) return list;
      const nextSortOrder = list.reduce((mx, item) => Math.max(mx, item.sortOrder ?? -1), -1) + 1;
      return [
        ...list,
        {
          componentVariantId: vid,
          componentBaseQuantity: 1,
          componentUnitId: unitId ?? null,
          sortOrder: nextSortOrder,
          notes: null,
          productName: name,
          sku,
          costPrice: costPrice ?? "0",
        },
      ];
    });
    setPicker("");
  }
  async function submitBarcodeOrQuery(rawValue: string) {
    const trimmed = rawValue.trim();
    if (trimmed.length < 2) return;
    if (can("bundles.lookupComponentByBarcode")) {
      try {
        const res = await utils.bundles.lookupComponentByBarcode.fetch({ barcode: trimmed });
        if (res?.item) {
          addRow(
            res.item.variantId,
            res.item.variantName ? `${res.item.productName} (${res.item.variantName})` : res.item.productName,
            res.item.sku ?? "",
            res.item.costPrice,
            res.item.productUnitId,
          );
          return;
        }
      } catch {
        // السقوط الامن للبحث النصي
      }
    }
    if (can("bundles.searchComponents")) {
      try {
        const res = await utils.bundles.searchComponents.fetch({ q: trimmed, limit: 5 });
        const first = res?.items?.[0];
        if (first) addRow(first.variantId, first.productName, first.sku ?? "", first.costPrice);
      } catch {
        // تجاهل الخطا العابر
      }
    }
  }
  function save() {
    if (!editing || !editing.length) {
      setError("البكج يحتاج مكونا واحدا على الاقل.");
      return;
    }
    setMut.mutate({
      bundleVariantId,
      components: editing.map((r, idx) => ({
        componentVariantId: r.componentVariantId,
        componentBaseQuantity: r.componentBaseQuantity,
        componentUnitId: r.componentUnitId ?? null,
        sortOrder: r.sortOrder ?? idx,
        notes: r.notes ?? null,
      })),
    });
  }

  const affected = impactQ.data?.affectedInvoiceLineCount ?? 0;

  return (
    <Card>
      <CardHeader className="flex flex-row items-center justify-between">
        <CardTitle className="text-base">وصفة البكج ({rows.length} مكوّن)</CardTitle>
        {!editing ? (
          <div className="flex items-center gap-2">
            <Button
              size="sm"
              variant="outline"
              className="gap-1.5"
              onClick={() => setIsKitOpen(true)}
            >
              <Boxes aria-hidden className="size-4" />
              إنتاج مكونات البكج
            </Button>
            <Button size="sm" variant="outline" onClick={startEdit}>تعديل الوصفة</Button>
          </div>
        ) : (
          <div className="flex gap-2">
            <Button size="sm" variant="ghost" onClick={cancelEdit}>إلغاء</Button>
            <Button size="sm" onClick={save} disabled={!can("bundles.setComponents") || (setMut.isPending)}>
              <Save aria-hidden className="size-4" />
              {setMut.isPending ? ACTION_LABELS.saving : "حفظ"}
            </Button>
          </div>
        )}
      </CardHeader>
      <CardContent className="space-y-3">
        {editing && affected > 0 && (
          <div className="rounded-md border border-[var(--sem-warn)]/40 bg-[var(--sem-warn-bg)] p-3 text-sm flex items-start gap-2">
            <AlertTriangle aria-hidden className="size-4 mt-0.5 shrink-0 text-[var(--sem-warn)]" />
            <div>
              <strong>تنبيه:</strong> يوجد <Badge variant="secondary">{affected}</Badge> بند فاتورة قابل للإرجاع يستعمل هذا البكج.
              الفواتير التي بيعت قبل ٧/٧/٢٦ (بلا لقطة) لن تُرجَع آلياً بعد التعديل — أرجع مكوّناتها فرادى.
            </div>
          </div>
        )}
        {rows.length === 0 && !editing && (
          <div className="text-sm text-muted-foreground py-4 text-center">لا مكوّنات — اضغط «تعديل الوصفة» لإضافة.</div>
        )}
        {rows.length > 0 && (
          <div className="overflow-x-auto rounded-md border">
            <table className="w-full text-sm">
              <thead className="bg-muted/50 text-xs text-muted-foreground">
                <tr>
                  <th className="px-3 py-2 text-right font-medium">المكوّن</th>
                  <th className="px-3 py-2 text-right font-medium">SKU</th>
                  <th className="px-3 py-2 text-right font-medium">الكميّة (بالوحدة الأساس)</th>
                  <th className="px-3 py-2 text-right font-medium">كلفة الوحدة</th>
                  <th className="px-3 py-2 text-right font-medium">إجمالي الكلفة</th>
                  {editing && <th className="px-3 py-2"><span className="sr-only">إجراءات</span></th>}
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => {
                  const unitCost = round2(D(r.costPrice ?? "0"));
                  const lineCost = unitCost.mul(r.componentBaseQuantity);
                  return (
                    <tr key={r.componentVariantId} className="border-t">
                      <td className="px-3 py-2">{r.productName ?? `#${r.componentVariantId}`}</td>
                      <td className="px-3 py-2 text-xs text-muted-foreground">{r.sku ?? "—"}</td>
                      <td className="px-3 py-2">
                        {editing ? (
                          <Input
                            type="number"
                            min={1}
                            step={1}
                            aria-label={`كمية المكوّن ${r.productName ?? r.componentVariantId}`}
                            value={r.componentBaseQuantity}
                            onChange={(e) => updateQty(r.componentVariantId, parseInt(e.target.value || "1", 10))}
                            className="w-24"
                          />
                        ) : (
                          <span>{formatQuantity(r.componentBaseQuantity)}</span>
                        )}
                      </td>
                      <td className="px-3 py-2 text-muted-foreground">{formatIqd(unitCost.toString())}</td>
                      <td className="px-3 py-2 font-medium">{formatIqd(lineCost.toString())}</td>
                      {editing && (
                        <td className="px-3 py-2 text-left">
                          <Button variant="ghost" size="icon" onClick={() => removeRow(r.componentVariantId)} aria-label="حذف">
                            <X aria-hidden className="size-4" />
                          </Button>
                        </td>
                      )}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
        {rows.length > 0 && (
          <div className="flex items-center justify-between p-3 rounded-md bg-muted/40 border text-sm">
            <span className="font-medium text-muted-foreground">إجمالي كلفة البكج المحسوبة:</span>
            <span className="text-base font-bold text-foreground">{formatIqd(totalCost.toString())}</span>
          </div>
        )}
        {editing && (
          <div className="pt-2 border-t space-y-2">
            <div className="text-sm font-medium">إضافة مكوّن جديد</div>
            <div className="relative">
              <UnifiedSearchInput
                barcode={true}
                debounceMs={0}
                value={picker}
                onChange={setPicker}
                onScan={(code) => void submitBarcodeOrQuery(code)}
                onSubmit={(submitted) => void submitBarcodeOrQuery(submitted)}
                placeholder="ابحث بالاسم او SKU او امسح الباركود لاضافة مكون..."
              />
              {picker.trim().length >= 2 && (searchQ.data?.items ?? []).length > 0 && (
                <div className="absolute z-10 mt-1 w-full max-h-64 overflow-auto rounded-md border bg-popover shadow-md">
                  {(searchQ.data?.items ?? []).map((r) => (
                    <button
                      key={r.variantId}
                      type="button"
                      onClick={() => addRow(r.variantId, r.productName, r.sku ?? "", r.costPrice)}
                      className="w-full text-right px-3 py-2 hover:bg-accent focus:bg-accent text-sm flex items-center justify-between gap-2"
                    >
                      <span className="truncate">{r.productName}</span>
                      <span className="text-xs text-muted-foreground shrink-0">{r.sku}</span>
                    </button>
                  ))}
                </div>
              )}
            </div>
            <Button variant="ghost" size="sm" onClick={() => setPicker("")}>
              <Plus aria-hidden className="size-4" />
              زر إغلاق البحث
            </Button>
          </div>
        )}
        {error && (
          <div className="rounded-md border border-[var(--sem-neg)]/40 bg-[var(--sem-neg-bg)] p-2 text-sm">
            {error}
          </div>
        )}
      </CardContent>

      {isKitOpen && (
        <Suspense fallback={null}>
          <LazyBundleKitProductionDialog
            open={isKitOpen}
            onOpenChange={setIsKitOpen}
            initialBundleVariantId={bundleVariantId}
          />
        </Suspense>
      )}
    </Card>
  );
}
