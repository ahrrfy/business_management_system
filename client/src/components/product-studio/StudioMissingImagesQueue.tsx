import React, { useState } from "react";
import {
  Camera,
  ImageOff,
  Layers,
  Loader2,
  Package,
  RefreshCw,
  Search,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { useDebouncedValue } from "@/hooks/useDebouncedValue";
import { trpc } from "@/lib/trpc";

export interface MissingImageVariantChip {
  variantId: number;
  label: string;
  colorHex: string | null;
  barcode: string | null;
}

export interface MissingStudioImageItem {
  productId: number;
  productName: string;
  categoryId: number | null;
  categoryName: string | null;
  isBundle: boolean;
  primaryBarcode: string | null;
  totalActiveVariants?: number;
  totalVariantsCount?: number;
  coveredVariants?: number;
  hasParentImage?: boolean;
  missingVariants: MissingImageVariantChip[];
}

export interface StudioMissingImagesQueueProps {
  categories?: Array<{ id: number; name: string }>;
  onSelectTarget: (target: {
    productId: number;
    variantId?: number | null;
    barcode?: string | null;
  }) => void;
  mockItems?: MissingStudioImageItem[];
}

export function StudioMissingImagesQueue({
  categories = [],
  onSelectTarget,
  mockItems,
}: StudioMissingImagesQueueProps) {
  const [categoryId, setCategoryId] = useState<number | undefined>(undefined);
  const [search, setSearch] = useState("");
  const debouncedSearch = useDebouncedValue(search, 220);

  const queueQuery = trpc.productStudio.missingImagesQueue.useQuery(
    {
      ...(categoryId != null ? { categoryId } : {}),
      ...(debouncedSearch.trim() ? { search: debouncedSearch.trim() } : {}),
      limit: 60,
    },
    {
      enabled: mockItems === undefined,
      staleTime: 15_000,
    },
  );

  const items: MissingStudioImageItem[] = mockItems ?? queueQuery.data?.items ?? [];
  const isLoading = mockItems === undefined && queueQuery.isLoading;

  return (
    <div dir="rtl" className="space-y-4" data-testid="studio-missing-images-queue">
      <Card className="border-border/70 shadow-xs">
        <CardContent className="p-3 sm:p-4 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <ImageOff aria-hidden strokeWidth={1.75} className="size-4 text-primary" />
              <h3 className="text-sm sm:text-base font-bold text-foreground">
                منتجات بلا صور جاهزة للتصوير
              </h3>
              <Badge variant="secondary" className="text-xs font-mono">
                {items.length}
              </Badge>
            </div>
            {mockItems === undefined && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => void queueQuery?.refetch?.()}
                disabled={Boolean(queueQuery?.isFetching)}
                className="h-9 gap-1.5 text-xs"
              >
                <RefreshCw
                  aria-hidden
                  strokeWidth={1.75}
                  className={`size-3.5 ${queueQuery?.isFetching ? "animate-spin" : ""}`}
                />
                <span>تحديث القائمة</span>
              </Button>
            )}
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
            <div className="relative sm:col-span-2">
              <Search
                aria-hidden
                strokeWidth={1.75}
                className="size-4 text-muted-foreground absolute right-3 top-1/2 -translate-y-1/2 pointer-events-none"
              />
              <Input
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                aria-label="بحث باسم المنتج أو الباركود"
                placeholder="ابحث باسم المنتج أو الباركود..."
                data-testid="missing-queue-search-input"
                className="h-10 pr-9 text-xs sm:text-sm"
              />
            </div>

            <select
              value={categoryId ?? ""}
              onChange={(e) =>
                setCategoryId(e.target.value ? Number(e.target.value) : undefined)
              }
              aria-label="تصفية حسب القسم"
              data-testid="missing-queue-category-select"
              className="h-10 rounded-md border border-input bg-background px-3 text-xs sm:text-sm text-foreground"
            >
              <option value="">كل الأقسام</option>
              {categories.map((cat) => (
                <option key={cat.id} value={cat.id}>
                  {cat.name}
                </option>
              ))}
            </select>
          </div>
        </CardContent>
      </Card>

      {isLoading ? (
        <div className="flex items-center justify-center gap-2 rounded-xl border bg-card p-8 text-sm text-muted-foreground">
          <Loader2 aria-hidden strokeWidth={1.75} className="size-5 animate-spin text-primary" />
          <span>جار جلب المنتجات التي تحتاج إلى تصوير...</span>
        </div>
      ) : items.length === 0 ? (
        <div
          data-testid="missing-queue-empty"
          className="rounded-xl border border-dashed bg-card/60 p-8 text-center space-y-1.5"
        >
          <Package aria-hidden strokeWidth={1.75} className="size-8 mx-auto text-muted-foreground" />
          <p className="text-sm font-bold text-foreground">
            لا توجد منتجات ناقصة الصور في هذا الفلتر
          </p>
          <p className="text-xs text-muted-foreground">
            جميع المنتجات النشطة في هذا القسم تملك صوراً معتمدة أو قيد المراجعة حالياً.
          </p>
        </div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
          {items.map((item) => {
            const totalVariants = item.totalActiveVariants ?? item.totalVariantsCount ?? 1;
            const hasMultiVariantChips =
              totalVariants > 1 && item.missingVariants.length > 0;
            const firstVariant = item.missingVariants[0] ?? null;
            return (
              <Card
                key={item.productId}
                data-testid={`missing-queue-card-${item.productId}`}
                className="border-border/70 hover:border-primary/40 transition-colors shadow-xs"
              >
                <CardContent className="p-3.5 space-y-3">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0 space-y-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <h4 className="text-sm font-bold text-foreground leading-snug">
                          {item.productName}
                        </h4>
                        {item.isBundle && (
                          <Badge variant="outline" className="gap-1 text-2xs border-primary/40 text-primary">
                            <Layers aria-hidden strokeWidth={1.75} className="size-3" />
                            <span>بكج</span>
                          </Badge>
                        )}
                      </div>
                      <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                        {item.categoryName && <span>{item.categoryName}</span>}
                        {item.primaryBarcode && (
                          <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-2xs" dir="ltr">
                            {item.primaryBarcode}
                          </code>
                        )}
                      </div>
                    </div>

                    <Button
                      type="button"
                      size="sm"
                      onClick={() =>
                        onSelectTarget({
                          productId: item.productId,
                          variantId: hasMultiVariantChips ? firstVariant?.variantId ?? null : null,
                          barcode:
                            (hasMultiVariantChips ? firstVariant?.barcode : item.primaryBarcode) ??
                            item.primaryBarcode,
                        })
                      }
                      data-testid={`btn-shoot-missing-${item.productId}`}
                      className="min-h-9 shrink-0 gap-1.5 font-semibold text-xs"
                    >
                      <Camera aria-hidden strokeWidth={1.75} className="size-3.5" />
                      <span>صوّر الآن</span>
                    </Button>
                  </div>

                  {hasMultiVariantChips && (
                    <div className="space-y-1.5 border-t border-border/60 pt-2.5">
                      <p className="text-xs font-semibold text-muted-foreground">
                        الألوان أو البدائل الناقصة ({item.missingVariants.length} من {totalVariants}):
                      </p>
                      <div className="flex flex-wrap gap-1.5">
                        {item.missingVariants.map((variant) => (
                          <button
                            key={variant.variantId}
                            type="button"
                            onClick={() =>
                              onSelectTarget({
                                productId: item.productId,
                                variantId: variant.variantId,
                                barcode: variant.barcode ?? item.primaryBarcode,
                              })
                            }
                            data-testid={`btn-shoot-variant-${variant.variantId}`}
                            className="inline-flex items-center gap-1.5 rounded-full border border-border bg-muted/50 hover:bg-primary/10 hover:border-primary/40 px-2.5 py-1 text-xs font-medium text-foreground transition-colors"
                          >
                            {variant.colorHex && (
                              <span
                                aria-hidden
                                className="size-2.5 rounded-full border border-black/15 shrink-0"
                                style={{ backgroundColor: variant.colorHex }}
                              />
                            )}
                            <span>{variant.label}</span>
                            <Camera aria-hidden strokeWidth={1.75} className="size-3 text-primary" />
                          </button>
                        ))}
                      </div>
                    </div>
                  )}
                </CardContent>
              </Card>
            );
          })}
        </div>
      )}
    </div>
  );
}
