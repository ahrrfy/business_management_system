/**
 * client/src/components/printing/BatchBarcodePdfButton.tsx
 *
 * زر تصدير وتحميل قائمة ملصقات الباركود كاملة بصيغة PDF متجهة عالية الدقة (300+ DPI).
 * مخصص لقائمة الطباعة في شاشة طباعة الملصقات.
 */

import { useState } from "react";
import { trpc } from "@/lib/trpc";
import { useCatalogPeopleOperationAccess } from "@/lib/catalogPeopleOperationAccess";
import { downloadBatchBarcodePdf } from "@/lib/printing/barcodePdf";
import type { LabelSize } from "@/lib/printing/print";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { FileDown, ChevronDown, Loader2, Layers, Printer } from "lucide-react";
import { cn } from "@/lib/utils";

export interface BatchItem {
  barcode: string;
  productName: string;
  unitName?: string | null;
  price?: string | null;
  brand?: string | null;
  modelName?: string | null;
  sku?: string;
  count: number;
}

export interface BatchBarcodePdfButtonProps {
  items: BatchItem[];
  size: LabelSize;
  showName?: boolean;
  showPrice?: boolean;
  onBeforeDownload?: () => Promise<boolean>;
  disabled?: boolean;
  className?: string;
}

function stripDupUnit(name?: string | null, unit?: string | null): string | null {
  const u = (unit ?? "").trim();
  if (!u) return null;
  const n = (name ?? "").trim();
  if (!n) return u;
  const escaped = u.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?:^|[\\s·.,،\\-—_/\\\\|()[\\]])${escaped}(?:$|[\\s·.,،\\-—_/\\\\|()[\\]])`).test(n)
    ? null
    : u;
}

export function BatchBarcodePdfButton({
  items,
  size,
  showName = true,
  showPrice = true,
  onBeforeDownload,
  disabled = false,
  className,
}: BatchBarcodePdfButtonProps) {
  const { can } = useCatalogPeopleOperationAccess();
  const canGenerate = can("catalog.generateBarcodeBatchPdf");
  const [isDownloading, setIsDownloading] = useState(false);
  const generateBatchMut = trpc.catalog.generateBarcodeBatchPdf.useMutation();

  const validItems = (items || []).filter(
    (item) => (item.barcode || "").trim().length > 0 && item.count > 0
  );
  const totalLabels = validItems.reduce((s, q) => s + q.count, 0);
  const hasItems = validItems.length > 0;

  const handleDownload = (layout: "individual_pages" | "a4_grid" = "individual_pages") => {
    if (!canGenerate || !hasItems) return;

    downloadBatchBarcodePdf(
      async (input) => {
        if (onBeforeDownload) {
          const ok = await onBeforeDownload();
          if (!ok) throw new Error("تعذر حفظ الباركود في قاعدة البيانات قبل التصدير");
        }
        return generateBatchMut.mutateAsync({ ...input, showName, showPrice });
      },
      {
        items: validItems.map((item) => ({
          barcode: item.barcode,
          productName: showName ? item.productName : null,
          unitName: showName ? stripDupUnit(item.productName, item.unitName) : null,
          retailPrice: showPrice ? item.price : null,
          brand: showName ? item.brand : null,
          modelName: showName ? item.modelName : null,
          sku: showName ? item.sku : null,
          count: item.count,
        })),
        layout,
        widthMm: size.widthMm,
        heightMm: size.heightMm,
      },
      setIsDownloading
    );
  };

  return (
    <div className={cn("inline-flex items-center rounded-md shadow-xs", className)}>
      <Button
        type="button"
        variant="outline"
        onClick={() => handleDownload("individual_pages")}
        disabled={!canGenerate || disabled || !hasItems || isDownloading}
        title={`تحميل ملف PDF يضم كل الملصقات (${totalLabels} ملصق)`}
        className="rounded-e-none gap-1.5"
      >
        {isDownloading ? (
          <Loader2 aria-hidden className="size-4 animate-spin text-primary" />
        ) : (
          <FileDown aria-hidden className="size-4 text-primary" />
        )}
        <span>تحميل PDF للكل ({totalLabels} ملصق)</span>
      </Button>

      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            type="button"
            variant="outline"
            disabled={!canGenerate || disabled || !hasItems || isDownloading}
            aria-label="خيارات تصدير PDF للدفعة"
            title="خيارات تصدير PDF"
            className="rounded-s-none border-s-0 px-2"
          >
            <ChevronDown aria-hidden className="size-3.5" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-72 text-end">
          <DropdownMenuLabel className="text-xs font-semibold text-foreground">
            تصدير {totalLabels} ملصق كملف PDF عالي الدقة
          </DropdownMenuLabel>
          <DropdownMenuSeparator />

          <DropdownMenuItem
            onClick={() => handleDownload("individual_pages")}
            className="flex items-center justify-between text-xs cursor-pointer"
          >
            <div className="flex flex-col text-start">
              <span className="font-medium text-foreground">
                رول طابعة حرارية ({size.widthMm} × {size.heightMm} مم)
              </span>
              <span className="text-xs text-muted-foreground">
                صفحة مستقلة لكل ملصق — جاهزة للطباعة المتتابعة
              </span>
            </div>
            <Printer aria-hidden className="size-4 shrink-0 text-primary ms-2" />
          </DropdownMenuItem>

          <DropdownMenuItem
            onClick={() => handleDownload("a4_grid")}
            className="flex items-center justify-between text-xs cursor-pointer"
          >
            <div className="flex flex-col text-start">
              <span className="font-medium text-foreground">
                ورق A4 مجمّع (24 ملصق لكل ورقة)
              </span>
              <span className="text-xs text-muted-foreground">
                شبكة 3×8 جاهزة للطباعة المكتبية على أوراق الملصقات
              </span>
            </div>
            <Layers aria-hidden className="size-4 shrink-0 text-[var(--sem-pos)] ms-2" />
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}
