import React from "react";
import { Camera, CheckCircle2, Clock, Palette } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { trpc } from "@/lib/trpc";

export interface StudioVariantChipItem {
  variantId: number;
  variantName: string;
  color: string | null;
  colorHex: string | null;
  size: string | null;
  primaryBarcode: string | null;
  status: "COVERED" | "IN_PROGRESS" | "MISSING";
}

export function formatStudioVariantDisplayLabel(item: {
  variantName?: string | null;
  color?: string | null;
  size?: string | null;
}): string {
  const parts = [item.color?.trim(), item.size?.trim()].filter(Boolean);
  if (parts.length > 0) return parts.join(" · ");
  return item.variantName?.trim() || "البديل الأساسي";
}

export function findNextUnphotographedVariantId(
  variants: readonly StudioVariantChipItem[],
  justHandledVariantId: number | null | undefined,
): number | null {
  if (variants.length <= 1) return null;
  const missing = variants.filter(
    (v) => v.status === "MISSING" && v.variantId !== justHandledVariantId,
  );
  return missing[0]?.variantId ?? null;
}

export interface StudioVariantColorStripProps {
  productId: number;
  activeVariantId: number | null | undefined;
  onSelectVariant: (variant: StudioVariantChipItem) => void;
  disabled?: boolean;
  mockVariants?: StudioVariantChipItem[];
}

export function StudioVariantColorStrip({
  productId,
  activeVariantId,
  onSelectVariant,
  disabled = false,
  mockVariants,
}: StudioVariantColorStripProps) {
  const matrixQuery = trpc.productStudio?.variantMatrix?.useQuery?.(
    { productId },
    {
      enabled: mockVariants === undefined && productId > 0,
      staleTime: 15_000,
    },
  );

  const variants: StudioVariantChipItem[] =
    mockVariants ??
    ((matrixQuery?.data as { items?: StudioVariantChipItem[] } | undefined)?.items ?? []);

  if (variants.length <= 1) return null;

  const activeVariant =
    variants.find((v) => v.variantId === activeVariantId) ?? variants[0] ?? null;

  return (
    <div
      dir="rtl"
      data-testid="studio-variant-color-strip"
      className="rounded-xl border border-primary/30 bg-primary/5 p-3 space-y-2.5"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 text-xs sm:text-sm font-bold text-foreground">
          <Palette aria-hidden strokeWidth={1.75} className="size-4 text-primary shrink-0" />
          <span>تصوير اللون أو البديل الآن:</span>
          {activeVariant && (
            <Badge
              data-testid="studio-active-variant-badge"
              variant="default"
              className="gap-1.5 text-xs font-bold"
            >
              {activeVariant.colorHex && (
                <span
                  aria-hidden
                  className="size-2.5 rounded-full border border-white/50 shrink-0"
                  style={{ backgroundColor: activeVariant.colorHex }}
                />
              )}
              <span>{formatStudioVariantDisplayLabel(activeVariant)}</span>
            </Badge>
          )}
        </div>
        <span className="text-xs text-muted-foreground">
          اختر اللون المطابق للقطعة التي أمام الكاميرا لمنع خلط الصور
        </span>
      </div>

      <div className="flex items-center gap-1.5 overflow-x-auto pb-1">
        {variants.map((variant) => {
          const isSelected = activeVariant?.variantId === variant.variantId;
          const label = formatStudioVariantDisplayLabel(variant);
          return (
            <button
              key={variant.variantId}
              type="button"
              disabled={disabled}
              onClick={() => onSelectVariant(variant)}
              data-testid={`studio-variant-chip-${variant.variantId}`}
              className={`inline-flex shrink-0 items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs font-semibold transition-all ${
                isSelected
                  ? "border-primary bg-background text-primary ring-2 ring-primary/20 shadow-xs"
                  : "border-border/70 bg-background/70 text-foreground hover:border-primary/40"
              }`}
            >
              {variant.colorHex && (
                <span
                  aria-hidden
                  className="size-3 rounded-full border border-black/15 shrink-0"
                  style={{ backgroundColor: variant.colorHex }}
                />
              )}
              <span>{label}</span>
              {variant.status === "COVERED" ? (
                <CheckCircle2
                  aria-hidden
                  strokeWidth={1.75}
                  className="size-3.5 text-[var(--sem-pos)] shrink-0"
                />
              ) : variant.status === "IN_PROGRESS" ? (
                <Clock
                  aria-hidden
                  strokeWidth={1.75}
                  className="size-3.5 text-[var(--sem-warn)] shrink-0"
                />
              ) : (
                <Camera
                  aria-hidden
                  strokeWidth={1.75}
                  className="size-3.5 text-muted-foreground shrink-0"
                />
              )}
            </button>
          );
        })}
      </div>
    </div>
  );
}
