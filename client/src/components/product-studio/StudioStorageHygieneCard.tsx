import React, { useState } from "react";
import {
  AlertCircle,
  CheckCircle2,
  Clock,
  HardDrive,
  Loader2,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  Trash2,
} from "lucide-react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { useOperationPermission } from "@/hooks/useOperationPermission";
import { trpc } from "@/lib/trpc";

export interface StudioStorageHygieneStatus {
  editedOnlyPolicyActive: boolean;
  storageOperational: boolean;
  attachedProductImageOriginals: number;
  attachedJobOriginals: number;
  pendingStagingOriginals: number;
  totalRemainingOriginals: number;
  publishedEditedCount: number;
  publishedEditedBytes: number;
}

export interface StudioPurgeLegacyOriginalsResult {
  detachedImageRefs: number;
  detachedJobRefs: number;
  attemptedR2Deletes: number;
  deletedFromR2: number;
  deferredByBucketLock: number;
  transientErrors: number;
  remainingPendingOriginals: number;
  remainingAttachedRefs: number;
}

function formatCount(value: number): string {
  return Number(value || 0).toLocaleString("en-US");
}

function formatMiB(bytes: number): string {
  return (Number(bytes || 0) / (1024 * 1024)).toLocaleString("en-US", {
    minimumFractionDigits: 1,
    maximumFractionDigits: 1,
  });
}

function StudioStorageHygieneCardContent({
  canViewStatus,
  canPurge,
}: {
  canViewStatus: boolean;
  canPurge: boolean;
}) {
  const utils = trpc.useUtils();
  const [lastPurgeResult, setLastPurgeResult] =
    useState<StudioPurgeLegacyOriginalsResult | null>(null);

  const statusQuery = trpc.productStudio.storageHygieneStatus.useQuery(
    undefined,
    {
      enabled: canViewStatus,
      staleTime: 15_000,
    },
  );

  const purgeMutation = trpc.productStudio.purgeLegacyOriginals.useMutation({
    onSuccess: (res: StudioPurgeLegacyOriginalsResult) => {
      setLastPurgeResult(res);
      const detachedTotal = res.detachedImageRefs + res.detachedJobRefs;
      if (res.deletedFromR2 > 0 || detachedTotal > 0) {
        toast.success(
          `تم تطهير ${formatCount(res.deletedFromR2)} ملف من التخزين السحابي وفصل ${formatCount(detachedTotal)} مرجع قديم`,
        );
      } else if (res.deferredByBucketLock > 0) {
        toast.info(
          `تم فحص ${formatCount(res.deferredByBucketLock)} ملف محمي بقفل الحاوية؛ ستحذف تلقائيا عند انتهاء فترة القفل`,
        );
      } else {
        toast.success("اكتمل فحص وتنظيف الصور الاصلية السابقة");
      }
      void utils.productStudio.storageHygieneStatus?.invalidate?.();
      void utils.productStudio.invalidate?.();
    },
    onError: (err: { message?: string }) => {
      toast.error(err?.message || "تعذر تنفيذ تطهير الصور الاصلية السابقة");
    },
  });

  const data: StudioStorageHygieneStatus | undefined = statusQuery.data;
  const attachedOriginalsCount = data
    ? data.attachedProductImageOriginals + data.attachedJobOriginals
    : 0;
  const totalCleanableOriginals = data
    ? attachedOriginalsCount + data.pendingStagingOriginals
    : 0;
  const isPurgeDisabled =
    !canPurge ||
    purgeMutation.isPending ||
    !data ||
    !data.storageOperational ||
    totalCleanableOriginals === 0;

  return (
    <Card
      className="border-border/60 text-start"
      data-testid="studio-storage-hygiene-card"
    >
      <CardHeader className="pb-3">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="space-y-1">
            <CardTitle className="flex items-center gap-2 text-base">
              <HardDrive aria-hidden className="size-4 shrink-0 text-primary" />
              <span>ادارة سعة التخزين السحابي للاستوديو</span>
            </CardTitle>
            <CardDescription className="text-xs sm:text-sm">
              الاحتفاظ بالصور المعدلة والمعتمدة فقط في التخزين السحابي وتطهير النسخ الخام السابقة لتوفير المساحة.
            </CardDescription>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <Badge
              variant="success"
              data-testid="storage-hygiene-policy-badge"
              className="gap-1 whitespace-normal text-start"
            >
              <ShieldCheck aria-hidden className="size-3.5 shrink-0" />
              <span>
                حفظ الصور المعدلة واستوديو الذكاء فقط (لا يتم رفع الصور الاصلية)
              </span>
            </Badge>

            {canViewStatus && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                data-testid="storage-hygiene-refresh-btn"
                className="h-8 gap-1.5 text-xs"
                disabled={statusQuery.isLoading || statusQuery.isFetching}
                onClick={() => void statusQuery.refetch()}
              >
                <RefreshCw
                  aria-hidden
                  className={`size-3.5 ${statusQuery.isFetching ? "animate-spin" : ""}`}
                />
                <span>تحديث</span>
              </Button>
            )}
          </div>
        </div>
      </CardHeader>

      <CardContent className="space-y-4">
        {!canViewStatus ? (
          <div
            role="alert"
            className="flex items-center gap-2 rounded-lg border border-border/60 bg-muted/30 p-3 text-xs text-muted-foreground sm:text-sm"
          >
            <AlertCircle aria-hidden className="size-4 shrink-0" />
            <span>لا تتوفر صلاحية عرض مؤشرات سعة التخزين السحابي لهذا الحساب.</span>
          </div>
        ) : statusQuery.isLoading ? (
          <div
            data-testid="storage-hygiene-loading"
            className="space-y-3"
          >
            <div className="flex items-center gap-2 text-xs text-muted-foreground sm:text-sm">
              <Loader2 aria-hidden className="size-4 animate-spin text-primary" />
              <span>جاري تحميل مؤشرات سعة التخزين السحابي...</span>
            </div>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
              <div className="h-20 animate-pulse rounded-lg border border-border/50 bg-muted/40" />
              <div className="h-20 animate-pulse rounded-lg border border-border/50 bg-muted/40" />
              <div className="h-20 animate-pulse rounded-lg border border-border/50 bg-muted/40" />
            </div>
          </div>
        ) : statusQuery.isError || !data ? (
          <div
            role="alert"
            data-testid="storage-hygiene-error"
            className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-destructive/30 bg-destructive/5 p-3"
          >
            <div className="flex items-center gap-2 text-xs text-destructive sm:text-sm">
              <AlertCircle aria-hidden className="size-4 shrink-0" />
              <span>
                {statusQuery.error?.message ||
                  "تعذر جلب مؤشرات سعة التخزين السحابي للاستوديو."}
              </span>
            </div>
            <Button
              type="button"
              variant="outline"
              size="sm"
              data-testid="storage-hygiene-retry-btn"
              onClick={() => void statusQuery.refetch()}
            >
              <RefreshCw aria-hidden className="size-3.5 me-1.5" />
              <span>اعادة المحاولة</span>
            </Button>
          </div>
        ) : (
          <>
            {!data.storageOperational && (
              <div
                role="alert"
                data-testid="storage-hygiene-offline-warning"
                className="flex items-center gap-2 rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-xs text-destructive sm:text-sm"
              >
                <AlertCircle aria-hidden className="size-4 shrink-0" />
                <span>
                  خدمة التخزين السحابي غير متصلة حاليا؛ تم تعطيل زر التطهير حتى استعادة الاتصال بالخادم السحابي.
                </span>
              </div>
            )}

            <div
              data-testid="storage-hygiene-metrics-grid"
              className="grid grid-cols-1 gap-3 sm:grid-cols-3"
            >
              <div
                data-testid="metric-published-edited"
                className="rounded-lg border border-border/60 bg-muted/20 p-3 space-y-1.5"
              >
                <div className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
                  <Sparkles aria-hidden className="size-3.5 shrink-0 text-primary" />
                  <span>الصور المنشورة المعتمدة (المعدلة والذكاء)</span>
                </div>
                <div className="flex items-baseline justify-between gap-2">
                  <span
                    data-testid="metric-published-edited-count"
                    className="text-xl font-bold tabular-nums text-foreground"
                  >
                    {formatCount(data.publishedEditedCount)}
                  </span>
                  <span
                    data-testid="metric-published-edited-mib"
                    className="text-xs font-semibold tabular-nums text-muted-foreground"
                    dir="ltr"
                  >
                    {formatMiB(data.publishedEditedBytes)} MiB
                  </span>
                </div>
              </div>

              <div
                data-testid="metric-attached-originals"
                className="rounded-lg border border-border/60 bg-muted/20 p-3 space-y-1.5"
              >
                <div className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
                  <HardDrive aria-hidden className="size-3.5 shrink-0" />
                  <span>مراجع الصور الاصلية المرتبطة في القاعدة</span>
                </div>
                <div className="flex items-baseline justify-between gap-2">
                  <span
                    data-testid="metric-attached-originals-count"
                    className="text-xl font-bold tabular-nums text-foreground"
                  >
                    {formatCount(attachedOriginalsCount)}
                  </span>
                  <span className="text-[11px] tabular-nums text-muted-foreground">
                    صور: {formatCount(data.attachedProductImageOriginals)} | مهام:{" "}
                    {formatCount(data.attachedJobOriginals)}
                  </span>
                </div>
              </div>

              <div
                data-testid="metric-pending-staging-originals"
                className="rounded-lg border border-border/60 bg-muted/20 p-3 space-y-1.5"
              >
                <div className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
                  <Clock aria-hidden className="size-3.5 shrink-0" />
                  <span>صور اصلية قديمة بانتظار الحذف السحابي</span>
                </div>
                <div className="flex items-baseline justify-between gap-2">
                  <span
                    data-testid="metric-pending-staging-originals-count"
                    className="text-xl font-bold tabular-nums text-foreground"
                  >
                    {formatCount(data.pendingStagingOriginals)}
                  </span>
                  <span className="text-[11px] tabular-nums text-muted-foreground">
                    الاجمالي المتبقي: {formatCount(data.totalRemainingOriginals)}
                  </span>
                </div>
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
              <div className="flex items-center gap-2 text-xs text-muted-foreground">
                {totalCleanableOriginals === 0 && data.storageOperational ? (
                  <span
                    data-testid="storage-hygiene-clean-badge"
                    className="inline-flex items-center gap-1.5 font-medium text-foreground"
                  >
                    <CheckCircle2 aria-hidden className="size-4 shrink-0 text-primary" />
                    <span>لا توجد صور اصلية قديمة متبقية؛ السعة السحابية منظفة بالكامل.</span>
                  </span>
                ) : (
                  <span>
                    يفصل التطهير مراجع النسخ الاصلية القديمة من القاعدة ويحذف ملفاتها غير المقفلة من السحابة.
                  </span>
                )}
              </div>

              {canPurge && (
                <Button
                  type="button"
                  variant="default"
                  size="sm"
                  data-testid="btn-purge-legacy-originals"
                  disabled={isPurgeDisabled}
                  className="min-h-10 gap-2 px-4"
                  onClick={() => purgeMutation.mutate({ batchLimit: 500 })}
                >
                  {purgeMutation.isPending ? (
                    <Loader2 aria-hidden className="size-4 animate-spin" />
                  ) : (
                    <Trash2 aria-hidden className="size-4" />
                  )}
                  <span>تطهير الصور الاصلية السابقة وتحرير السعة</span>
                </Button>
              )}
            </div>
          </>
        )}

        {lastPurgeResult && (
          <div
            role="status"
            data-testid="storage-hygiene-purge-summary"
            className="rounded-lg border border-primary/30 bg-primary/5 p-3 space-y-2 text-xs sm:text-sm"
          >
            <div className="flex items-center gap-2 font-semibold text-foreground">
              <CheckCircle2 aria-hidden className="size-4 shrink-0 text-primary" />
              <span>ملخص اخر عملية تطهير للسعة السحابية</span>
            </div>

            <div className="grid grid-cols-1 gap-2 sm:grid-cols-3 text-xs">
              <div className="rounded bg-background/80 px-2.5 py-1.5">
                <span className="text-muted-foreground">المراجع المفصولة من القاعدة: </span>
                <span
                  data-testid="purge-summary-detached"
                  className="font-bold tabular-nums"
                >
                  {formatCount(
                    lastPurgeResult.detachedImageRefs +
                      lastPurgeResult.detachedJobRefs,
                  )}
                </span>
              </div>

              <div className="rounded bg-background/80 px-2.5 py-1.5">
                <span className="text-muted-foreground">المحذوف فعليا من السحابة: </span>
                <span
                  data-testid="purge-summary-deleted"
                  className="font-bold tabular-nums"
                >
                  {formatCount(lastPurgeResult.deletedFromR2)}
                </span>
              </div>

              <div className="rounded bg-background/80 px-2.5 py-1.5">
                <span className="text-muted-foreground">المتبقي في طابور الحذف: </span>
                <span
                  data-testid="purge-summary-remaining"
                  className="font-bold tabular-nums"
                >
                  {formatCount(lastPurgeResult.remainingPendingOriginals)}
                </span>
              </div>
            </div>

            {lastPurgeResult.deferredByBucketLock > 0 && (
              <div
                data-testid="storage-hygiene-bucket-lock-notice"
                className="flex items-start gap-2 rounded border border-border/60 bg-background/90 p-2.5 text-xs text-muted-foreground leading-relaxed"
              >
                <Clock aria-hidden className="size-4 shrink-0 mt-0.5 text-primary" />
                <span>
                  تم تاجيل حذف{" "}
                  <strong className="font-bold tabular-nums text-foreground">
                    {formatCount(lastPurgeResult.deferredByBucketLock)}
                  </strong>{" "}
                  ملف بسبب حماية قفل الحاوية Cloudflare Bucket Lock لمدة{" "}
                  <span className="tabular-nums">90</span> يوما للملفات المرفوعة حديثا؛ تبقى المراجع مفصولة بامان ويمكن اعادة التطهير بعد انقضاء مدة القفل او عبر نافذة الكنس المعتمد.
                </span>
              </div>
            )}

            {lastPurgeResult.transientErrors > 0 && (
              <div
                data-testid="storage-hygiene-transient-errors"
                className="flex items-center gap-2 text-xs text-destructive"
              >
                <AlertCircle aria-hidden className="size-3.5 shrink-0" />
                <span>
                  تعذر حذف{" "}
                  <strong className="tabular-nums">
                    {formatCount(lastPurgeResult.transientErrors)}
                  </strong>{" "}
                  ملف مؤقتا بسبب الشبكة، وستتم اعادة المحاولة تلقائيا في الدورة القادمة.
                </span>
              </div>
            )}
          </div>
        )}
      </CardContent>
    </Card>
  );
}

export function StudioStorageHygieneCard() {
  const statusPerm = useOperationPermission(
    "productStudio.storageHygieneStatus",
  );
  const purgePerm = useOperationPermission(
    "productStudio.purgeLegacyOriginals",
  );

  const studioRouter = trpc.productStudio as unknown as {
    storageHygieneStatus?: { useQuery?: unknown };
    purgeLegacyOriginals?: { useMutation?: unknown };
  };
  const hasProcedures =
    typeof studioRouter?.storageHygieneStatus?.useQuery === "function" &&
    typeof studioRouter?.purgeLegacyOriginals?.useMutation === "function";

  if (!hasProcedures) return null;
  if (!statusPerm.allowed && !purgePerm.allowed) return null;

  return (
    <StudioStorageHygieneCardContent
      canViewStatus={statusPerm.allowed}
      canPurge={purgePerm.allowed}
    />
  );
}
