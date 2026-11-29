import type { ImageItem } from "@/components/form/ImageUploader";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { useOperationPermission } from "@/hooks/useOperationPermission";
import { Images, Trash2 } from "lucide-react";
import { lazy, Suspense } from "react";
import { Link } from "wouter";

const LazyProductImageGallery = lazy(() =>
  import("@/components/product-studio/ProductImageGallery").then((m) => ({
    default: m.ProductImageGallery,
  })),
);

interface Props {
  productId?: number;
  description: string;
  onDescriptionChange: (value: string) => void;
  images?: ImageItem[];
  onImagesChange?: (value: ImageItem[]) => void;
  marketingCopy?: string;
  onMarketingCopyChange?: (value: string) => void;
  maxImages?: number;
  title?: string;
  hint?: string;
  offline?: boolean;
  productExists?: boolean;
  captureOnly?: boolean;
}

/** القسم الموحد للصور والمحتوى في الإنشاء والتعديل. */
export function ProductMediaContentSection({
  productId,
  description,
  onDescriptionChange,
  images = [],
  onImagesChange,
  marketingCopy,
  onMarketingCopyChange,
  title = "الصور والمحتوى",
  offline = false,
  productExists = false,
  captureOnly = false,
}: Props) {
  const canStudioManager = useOperationPermission("productStudio.managerImages").allowed;
  const useLiveGallery = productId != null && canStudioManager && !offline;
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">{title}</CardTitle>
        <p className="text-xs text-muted-foreground">
          {useLiveGallery
            ? "إدارة صور المنتج ومتغيراته مباشرة عبر معرض استوديو الصور."
            : "هذه الشاشة لا تنشر بايتات الصور؛ تعرض الصور الحالية وتسمح بإزالتها فقط."}
        </p>
      </CardHeader>
      <CardContent className="space-y-4">
        {!captureOnly && <div className="space-y-1.5">
          <Label htmlFor="product-media-description">الوصف الواضح للمنتج</Label>
          <Textarea
            id="product-media-description"
            rows={3}
            value={description}
            onChange={(event) => onDescriptionChange(event.target.value)}
            maxLength={5_000}
            placeholder="المواصفات، الاستخدام، وما يحتاج الزبون معرفته قبل الشراء"
          />
        </div>}
        {!captureOnly && onMarketingCopyChange && (
          <div className="space-y-1.5">
            <Label htmlFor="product-media-marketing">النص الترويجي</Label>
            <Textarea
              id="product-media-marketing"
              rows={2}
              value={marketingCopy ?? ""}
              onChange={(event) => onMarketingCopyChange(event.target.value)}
              maxLength={3_000}
              placeholder="فائدة مختصرة وصادقة تساعد الزبون على الاختيار"
            />
          </div>
        )}
        <div className="space-y-3">
          <div className="flex flex-col gap-3 rounded-md border bg-muted/30 p-3 sm:flex-row sm:items-center sm:justify-between">
            <div className="min-w-0 text-sm">
              <p className="font-medium">
                إضافة الصور واستبدالها تتم عبر استوديو صور المنتجات.
              </p>
              <p className="mt-1 text-xs text-muted-foreground">
                {productExists
                  ? "أدر الصور من المعرض أدناه أو افتح الاستوديو الكامل."
                  : "احفظ المنتج أولا، ثم افتح الاستوديو لتصويره واعتماد صوره."}
              </p>
            </div>
            <Button
              asChild
              type="button"
              variant="outline"
              className="w-full shrink-0 sm:w-auto"
            >
              <Link href="/catalog/image-studio">
                <Images aria-hidden className="size-4" /> فتح استوديو الصور
              </Link>
            </Button>
          </div>
          {useLiveGallery ? (
            <Suspense fallback={null}>
              <LazyProductImageGallery productId={productId} />
            </Suspense>
          ) : (
            images.length > 0 && (
              <div className="grid grid-cols-2 gap-2 sm:grid-cols-4 md:grid-cols-5">
                {images.map((image, index) => (
                  <div
                    key={image.id}
                    className="overflow-hidden rounded-md border bg-card"
                  >
                    <div className="relative aspect-square bg-muted/30">
                      <img
                        src={image.displayUrl || image.dataUrl || image.url}
                        alt={`صورة المنتج ${index + 1}`}
                        className="size-full object-cover"
                      />
                      {image.isPrimary && (
                        <span className="absolute right-1 top-1 rounded bg-primary px-1.5 py-0.5 text-[10px] text-primary-foreground">
                          رئيسية
                        </span>
                      )}
                    </div>
                    <button
                      type="button"
                      className="flex min-h-9 w-full items-center justify-center gap-1 border-t px-2 py-1 text-xs text-destructive hover:bg-destructive/10"
                      onClick={() =>
                        onImagesChange?.(
                          images.filter((item) => item.id !== image.id),
                        )
                      }
                      disabled={!onImagesChange}
                      aria-label={`إزالة صورة المنتج ${index + 1} عند الحفظ`}
                    >
                      <Trash2 aria-hidden className="size-3.5" /> إزالة عند
                      الحفظ
                    </button>
                  </div>
                ))}
              </div>
            )
          )}
        </div>
      </CardContent>
    </Card>
  );
}
