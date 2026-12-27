import { useState } from "react";
import { AlertCircle, Layers, Loader2, Plus, RefreshCw, Trash2 } from "lucide-react";
import { ACTION_LABELS } from "@shared/actionLabels";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { D, formatQuantity } from "@/lib/money";
import { trpc } from "@/lib/trpc";
import type { DraftMaterialInput } from "@shared/workOrderInvoiceContract";

export interface CustomizationMaterialsPickerProps {
  branchId?: number;
  includeConsumables?: boolean;
  value?: DraftMaterialInput[];
  onChange: (next: DraftMaterialInput[] | undefined) => void;
}

export function CustomizationMaterialsPicker({
  branchId,
  includeConsumables,
  value = [],
  onChange,
}: CustomizationMaterialsPickerProps) {
  const [query, setQuery] = useState("");
  const [qtyDrafts, setQtyDrafts] = useState<Record<number, string>>({});

  const searchQ = trpc.workOrders.searchMaterials.useQuery(
    {
      branchId: branchId && branchId > 0 ? branchId : undefined,
      includeConsumables: includeConsumables || undefined,
      query,
      limit: 12,
    },
    {
      enabled: query.trim().length >= 2,
      staleTime: 15_000,
    },
  );

  function addCandidate(cand: NonNullable<typeof searchQ.data>[number]) {
    const factor = D(cand.conversionFactor || "1");
    const stepBase = factor.gt(0) ? factor.toDecimalPlaces(4).toNumber() : 1;
    const label = [cand.productName, cand.variantName].filter(Boolean).join(" — ");
    const existingIdx = value.findIndex((m) => m.variantId === cand.variantId);
    if (existingIdx >= 0) {
      const next = [...value];
      const prev = next[existingIdx]!;
      const nextQty = D(prev.baseQuantity).plus(stepBase).toDecimalPlaces(4).toNumber();
      next[existingIdx] = {
        ...prev,
        baseQuantity: nextQty,
        quantity: String(nextQty),
      };
      // أسقط مسودة الإدخال القديمة كي يعرض الحقل الكمية المزادة فعلياً لا آخر ما كُتب.
      setQtyDrafts((drafts) => {
        if (!(cand.variantId in drafts)) return drafts;
        const { [cand.variantId]: _stale, ...rest } = drafts;
        return rest;
      });
      onChange(next);
    } else {
      onChange([
        ...value,
        {
          variantId: cand.variantId,
          productUnitId: cand.productUnitId,
          baseQuantity: stepBase,
          quantity: String(stepBase),
          labelSnapshot: label,
          unitNameSnapshot: cand.unitName,
          source: "MANUAL",
        },
      ]);
    }
    setQuery("");
  }

  function updateQty(variantId: number, raw: string) {
    setQtyDrafts((prev) => ({ ...prev, [variantId]: raw }));
    const trimmed = raw.trim();
    if (!/^\d*\.?\d{0,4}$/.test(trimmed) || trimmed === "" || trimmed === ".") return;
    const num = Number(trimmed);
    if (!Number.isFinite(num) || num <= 0) return;
    const normalized = D(num).toDecimalPlaces(4).toNumber();
    if (normalized <= 0) return;
    onChange(
      value.map((m) =>
        m.variantId === variantId
          ? { ...m, baseQuantity: normalized, quantity: String(normalized) }
          : m,
      ),
    );
  }

  function removeMaterial(variantId: number) {
    const next = value.filter((m) => m.variantId !== variantId);
    setQtyDrafts((prev) => {
      const copy = { ...prev };
      delete copy[variantId];
      return copy;
    });
    onChange(next.length > 0 ? next : undefined);
  }

  return (
    <div className="space-y-2 rounded-lg border bg-muted/20 p-3">
      <div className="flex items-center justify-between gap-2">
        <Label className="text-xs font-semibold inline-flex items-center gap-1.5">
          <Layers aria-hidden className="size-3.5 text-primary" />
          <span>الخامات والمواد المخزنية المستهلكة في الأمر</span>
        </Label>
        <span className="text-xs text-muted-foreground">
          رولات فلكس · فينيل · ورق · خامات
        </span>
      </div>

      <div className="relative">
        <Input
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          aria-label="بحث عن خامة أو مادة مخزنية"
          placeholder="ابحث باسم الخامة أو SKU لإرفاقها بأمر الشغل..."
          className="h-8 text-xs"
        />
        {query.trim().length >= 2 && searchQ.isLoading && (
          <div className="mt-1 flex items-center gap-1.5 rounded-md border bg-card px-2.5 py-2 text-xs text-muted-foreground">
            <Loader2 aria-hidden className="size-3.5 animate-spin text-primary" />
            <span>{ACTION_LABELS.loading}</span>
          </div>
        )}
        {query.trim().length >= 2 && searchQ.isError && (
          <div
            role="alert"
            className="mt-1 flex items-center justify-between gap-2 rounded-md border border-destructive/40 bg-destructive/5 px-2.5 py-1.5 text-xs text-destructive"
          >
            <span className="inline-flex items-center gap-1 font-semibold">
              <AlertCircle aria-hidden className="size-3.5 shrink-0" />
              <span>تعذّر البحث في الخامات المخزنية</span>
            </span>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => void searchQ.refetch()}
              className="h-6 gap-1 px-2 text-2xs"
            >
              <RefreshCw aria-hidden className="size-3" />
              <span>{ACTION_LABELS.retry}</span>
            </Button>
          </div>
        )}
        {query.trim().length >= 2 && !searchQ.isLoading && !searchQ.isError && (searchQ.data?.length ?? 0) > 0 && (
          <div className="mt-1 max-h-44 overflow-y-auto rounded-md border bg-card p-1 shadow-md space-y-0.5">
            {searchQ.data!.map((cand) => (
              <button
                key={`${cand.variantId}-${cand.productUnitId}`}
                type="button"
                onClick={() => addCandidate(cand)}
                className="flex w-full items-center justify-between gap-2 rounded px-2 py-1.5 text-xs hover:bg-muted text-start"
              >
                <span className="font-medium truncate">
                  {cand.productName}
                  {cand.variantName ? ` (${cand.variantName})` : ""}
                  <span className="ms-1 text-2xs font-mono text-muted-foreground" dir="ltr">
                    {cand.sku}
                  </span>
                </span>
                <span className="inline-flex items-center gap-1 shrink-0 text-2xs text-muted-foreground">
                  <span>المتوفر: {formatQuantity(cand.stockBase)}</span>
                  <Plus aria-hidden className="size-3.5 text-primary" />
                </span>
              </button>
            ))}
          </div>
        )}
      </div>

      {value.length > 0 && (
        <div className="space-y-1.5 pt-1">
          {value.map((m) => (
            <div
              key={m.variantId}
              className="flex items-center justify-between gap-2 rounded border bg-card px-2.5 py-1.5 text-xs"
            >
              <div className="min-w-0 flex-1">
                <div className="font-semibold truncate">
                  {m.labelSnapshot || `خامة #${m.variantId}`}
                </div>
                {m.unitNameSnapshot && (
                  <div className="text-xs text-muted-foreground">
                    الوحدة الأساس: {m.unitNameSnapshot}
                  </div>
                )}
              </div>
              <div className="flex items-center gap-1.5 shrink-0">
                <Input
                  value={qtyDrafts[m.variantId] ?? String(m.baseQuantity)}
                  onChange={(e) => updateQty(m.variantId, e.target.value)}
                  aria-label="كمية الخامة"
                  dir="ltr"
                  className="h-7 w-24 text-xs font-mono text-center tabular-nums"
                />
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className="h-7 w-7 p-0 text-destructive"
                  onClick={() => removeMaterial(m.variantId)}
                  aria-label="حذف الخامة"
                >
                  <Trash2 aria-hidden className="size-3.5" />
                </Button>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
