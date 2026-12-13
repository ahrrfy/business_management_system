import { useOperationPermission } from "@/hooks/useOperationPermission";
/**
 * لوحة تصدير صور الاستوديو المنشورة — تبث كامل صور الكتالوج المعتمدة في ملف ZIP واحد مباشرة إلى القرص
 * دون سقف 2000 صورة، مع معاينة العدد الفعلي قبل التنزيل، وخيار صورة رئيسية واحدة لكل منتج أو جميع صوره.
 */
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { AppSelect } from "@/components/ui/AppSelect";
import { notify } from "@/lib/notify";
import { trpc } from "@/lib/trpc";
import { AlertTriangle, Download, Image as ImageIcon, Loader2, RefreshCw } from "lucide-react";
import { useEffect, useMemo, useState } from "react";

type ExportScope = "ALL" | "CATEGORY" | "PRODUCTS";
type ImageMode = "ALL_IMAGES" | "PRIMARY_ONLY";

interface CategoryOption {
  id: number;
  name: string;
}

interface ExportSummary {
  totalImages: number;
  distinctProducts: number;
  effectiveRecordScope: "BRANCH" | "OWN";
}

function formatNum(value: number): string {
  return Number(value || 0).toLocaleString("en-US");
}

export function StudioImageExportPanel({ categories }: { categories: CategoryOption[] }) {
  const canExport = useOperationPermission("productStudio.authorizeExport").allowed;
  const utils = trpc.useUtils();
  const [scope, setScope] = useState<ExportScope>("ALL");
  const [imageMode, setImageMode] = useState<ImageMode>("ALL_IMAGES");
  const [categoryId, setCategoryId] = useState("");
  const [productIdsInput, setProductIdsInput] = useState("");
  const [downloading, setDownloading] = useState(false);
  const [summary, setSummary] = useState<ExportSummary | null>(null);
  const [summaryLoading, setSummaryLoading] = useState(false);
  const [summaryError, setSummaryError] = useState<string | null>(null);
  const [summaryReloadTick, setSummaryReloadTick] = useState(0);

  const parsedProductIds = useMemo(() => {
    return productIdsInput
      .split(/[\s,،]+/)
      .map((s) => Number(s.trim()))
      .filter((n) => Number.isSafeInteger(n) && n > 0);
  }, [productIdsInput]);

  const downloadUrl = useMemo(() => {
    const primaryParam = imageMode === "PRIMARY_ONLY" ? "&onlyPrimary=1" : "";
    if (scope === "ALL") return `/api/studio/export.zip?scope=ALL${primaryParam}`;
    if (scope === "CATEGORY") {
      return categoryId
        ? `/api/studio/export.zip?scope=CATEGORY&categoryId=${encodeURIComponent(categoryId)}${primaryParam}`
        : null;
    }
    if (scope === "PRODUCTS") {
      return parsedProductIds.length > 0
        ? `/api/studio/export.zip?scope=PRODUCTS&productIds=${parsedProductIds.join(",")}${primaryParam}`
        : null;
    }
    return null;
  }, [scope, categoryId, parsedProductIds, imageMode]);

  const validInput = canExport && !!downloadUrl && !(scope === "PRODUCTS" && parsedProductIds.length > 500);

  useEffect(() => {
    if (!validInput || !downloadUrl) {
      setSummary(null);
      setSummaryError(null);
      setSummaryLoading(false);
      return;
    }
    const controller = new AbortController();
    setSummaryLoading(true);
    setSummaryError(null);
    const summaryUrl = `${downloadUrl}&preflight=1&summary=1`;
    fetch(summaryUrl, { credentials: "include", signal: controller.signal })
      .then(async (res) => {
        const body = await res.json().catch(() => null);
        if (!res.ok) {
          throw new Error(body?.error ?? `تعذر جلب ملخص التصدير (${res.status})`);
        }
        setSummary((body?.summary as ExportSummary | undefined) ?? null);
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) return;
        setSummary(null);
        setSummaryError(err instanceof Error ? err.message : "تعذر جلب ملخص التصدير");
      })
      .finally(() => {
        if (!controller.signal.aborted) setSummaryLoading(false);
      });

    return () => controller.abort();
  }, [validInput, downloadUrl, summaryReloadTick]);

  const canDownload = validInput && !summaryLoading && (summary == null || summary.totalImages > 0);

  const beginDownload = async () => {
    if (!canExport || !downloadUrl || downloading) return;
    setDownloading(true);
    try {
      await utils.productStudio.authorizeExport.fetch(undefined, { staleTime: 0 });
      const preflightUrl = `${downloadUrl}&preflight=1`;
      const check = await fetch(preflightUrl, { credentials: "include" });
      if (!check.ok) {
        if (check.status === 401) throw new Error("انتهت جلستك — سجل دخولا وأعد المحاولة");
        if (check.status === 403) throw new Error("لا صلاحية لتنزيل الصور — راجع مدير النظام");
        const body = await check.json().catch(() => null);
        throw new Error(body?.error ?? `تعذر تجهيز التنزيل (${check.status})`);
      }
      window.location.assign(downloadUrl);
      notify.ok("بدأ التنزيل المباشر لكامل الصور — تحقق من مجلد التنزيلات");
    } catch (err) {
      notify.err(err);
    } finally {
      setDownloading(false);
    }
  };

  return (
    <Card data-testid="studio-image-export-card">
      <CardHeader className="pb-2">
        <CardTitle className="flex items-center gap-2 text-sm text-muted-foreground">
          <ImageIcon aria-hidden className="size-4" /> تصدير الصور المنشورة
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-3">
        <p className="text-xs text-muted-foreground">
          يبث كامل الصور المعتمدة والمعدلة في ملف ZIP واحد مباشرة إلى جهازك دون اقتطاع، وباسم كل منتج وبديله، مع استبعاد المنتجات الخدمية والصور الخام غير المعدلة.
        </p>

        <div className="grid gap-3 md:grid-cols-3">
          <div className="space-y-1.5">
            <Label htmlFor="studio-export-scope">النطاق</Label>
            <AppSelect
              id="studio-export-scope"
              className="h-11 w-full rounded-md border border-input bg-background px-3 text-sm md:h-9"
              value={scope}
              onValueChange={(v) => setScope(v as ExportScope)}
            >
              <option value="ALL">كل الكتالوج</option>
              <option value="CATEGORY">فئة (بشجرتها الفرعية)</option>
              <option value="PRODUCTS">منتجات محددة</option>
            </AppSelect>
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="studio-export-image-mode">وضع الصور لكل منتج</Label>
            <AppSelect
              id="studio-export-image-mode"
              className="h-11 w-full rounded-md border border-input bg-background px-3 text-sm md:h-9"
              value={imageMode}
              onValueChange={(v) => setImageMode(v as ImageMode)}
            >
              <option value="ALL_IMAGES">جميع الصور المعتمدة للمنتجات</option>
              <option value="PRIMARY_ONLY">الصورة الرئيسية فقط (صورة لكل منتج)</option>
            </AppSelect>
          </div>

          {scope === "CATEGORY" && (
            <div className="space-y-1.5">
              <Label htmlFor="studio-export-category">الفئة</Label>
              <AppSelect
                id="studio-export-category"
                className="h-11 w-full rounded-md border border-input bg-background px-3 text-sm md:h-9"
                value={categoryId}
                onValueChange={setCategoryId}
              >
                <option value="">اختر فئة</option>
                {categories.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </AppSelect>
            </div>
          )}

          {scope === "PRODUCTS" && (
            <div className="space-y-1.5 md:col-span-3">
              <Label htmlFor="studio-export-products">معرفات المنتجات (مفصولة بفواصل أو مسافات)</Label>
              <Input
                id="studio-export-products"
                value={productIdsInput}
                onChange={(e) => setProductIdsInput(e.target.value)}
                placeholder="مثال: 12, 34, 56"
                dir="ltr"
              />
              <p className="text-xs text-muted-foreground tabular-nums">
                {parsedProductIds.length > 0 ? `${formatNum(parsedProductIds.length)} منتج مختار` : "لا منتجات مختارة بعد"}
                {parsedProductIds.length > 500 ? " · تجاوز حد 500 لكل نداء" : ""}
              </p>
            </div>
          )}
        </div>

        {validInput && (
          <div className="rounded-lg border border-border/60 bg-muted/30 p-3 text-xs space-y-2" data-testid="studio-export-summary">
            {summaryLoading ? (
              <div className="flex items-center gap-2 text-muted-foreground">
                <Loader2 aria-hidden className="size-3.5 animate-spin" />
                <span>جاري حساب عدد الصور المؤهلة في هذا النطاق...</span>
              </div>
            ) : summaryError ? (
              <div className="flex flex-wrap items-center justify-between gap-2 text-destructive">
                <span>{summaryError}</span>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="h-7 gap-1 text-xs"
                  onClick={() => setSummaryReloadTick((n) => n + 1)}
                >
                  <RefreshCw aria-hidden className="size-3" /> إعادة المحاولة
                </Button>
              </div>
            ) : summary ? (
              summary.totalImages === 0 ? (
                <div className="text-muted-foreground">لا توجد صور معتمدة ومنشورة في هذا النطاق حاليا.</div>
              ) : (
                <div className="space-y-2">
                  <div className="font-medium text-foreground tabular-nums">
                    الصور المؤهلة للتصدير: {formatNum(summary.totalImages)} صورة موزعة على {formatNum(summary.distinctProducts)} منتج (في ملف ZIP واحد كامل)
                  </div>
                  {summary.effectiveRecordScope === "OWN" && (
                    <div
                      role="alert"
                      className="flex items-start gap-2 rounded-md border border-warning/40 bg-warning/10 p-2 text-foreground"
                    >
                      <AlertTriangle aria-hidden className="mt-0.5 size-4 shrink-0 text-warning" />
                      <span>
                        تنبيه نطاق الصلاحية: تفويض التصدير لهذا الحساب مقيد بنطاق سجلاتك فقط، لذا يشمل التصدير الصور المنجزة بحسابك ({formatNum(summary.totalImages)} صورة). لتصدير كامل صور الكتالوج لجميع المصورين استخدم حساب المدير أو وسع نطاق التفويض إلى الفرع.
                      </span>
                    </div>
                  )}
                </div>
              )
            ) : null}
          </div>
        )}

        <div>
          <Button
            type="button"
            className="min-h-11"
            disabled={!canDownload || downloading}
            onClick={() => void beginDownload()}
            data-testid="studio-export-download-btn"
          >
            {downloading ? (
              <>
                <Loader2 aria-hidden className="size-4 animate-spin" /> جاري تجهيز الأرشيف...
              </>
            ) : (
              <>
                <Download aria-hidden className="size-4" /> نزل الأرشيف
                {summary && summary.totalImages > 0 ? ` (${formatNum(summary.totalImages)} صورة)` : ""}
              </>
            )}
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}
