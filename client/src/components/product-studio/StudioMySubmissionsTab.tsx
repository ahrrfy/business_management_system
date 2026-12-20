import React, { useMemo, useState } from "react";
import {
  AlertCircle,
  Camera,
  CheckCircle2,
  Clock,
  Image as ImageIcon,
  Loader2,
  RefreshCw,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { trpc } from "@/lib/trpc";

export interface PhotographerSubmissionItem {
  id: number;
  productId: number | null;
  productName: string | null;
  variantId?: number | null;
  variantName?: string | null;
  variantColor?: string | null;
  status: string;
  rejectionReason?: string | null;
  previewThumbUrl?: string | null;
  submittedAt?: Date | string | null;
  reviewedAt?: Date | string | null;
  updatedAt?: Date | string | null;
}

export interface StudioMySubmissionsTabProps {
  onRetakeTarget: (target: { productId: number; variantId?: number | null }) => void;
  mockTasks?: PhotographerSubmissionItem[];
}

type FilterStatus = "ALL" | "PENDING_REVIEW" | "REJECTED" | "APPROVED";

export function StudioMySubmissionsTab({
  onRetakeTarget,
  mockTasks,
}: StudioMySubmissionsTabProps) {
  const [filter, setFilter] = useState<FilterStatus>("ALL");

  const tasksQuery = trpc.productStudio?.tasks?.useQuery?.(
    {
      scope: "MINE",
      statuses: ["PENDING_REVIEW", "REJECTED", "APPROVED"],
      limit: 60,
    },
    {
      enabled: mockTasks === undefined,
      staleTime: 15_000,
    },
  );

  const allItems: PhotographerSubmissionItem[] = useMemo(() => {
    if (mockTasks !== undefined) return mockTasks;
    const raw = tasksQuery?.data;
    if (Array.isArray(raw)) return raw as PhotographerSubmissionItem[];
    return ((raw as { items?: PhotographerSubmissionItem[] } | undefined)?.items ?? []);
  }, [mockTasks, tasksQuery?.data]);

  const counts = useMemo(() => {
    let pending = 0;
    let rejected = 0;
    let approved = 0;
    for (const row of allItems) {
      if (row.status === "PENDING_REVIEW") pending += 1;
      else if (row.status === "REJECTED") rejected += 1;
      else if (row.status === "APPROVED") approved += 1;
    }
    return { total: allItems.length, pending, rejected, approved };
  }, [allItems]);

  const filteredItems = useMemo(() => {
    if (filter === "ALL") return allItems;
    return allItems.filter((item) => item.status === filter);
  }, [allItems, filter]);

  const isLoading = mockTasks === undefined && Boolean(tasksQuery?.isLoading);

  return (
    <div dir="rtl" className="space-y-4" data-testid="studio-my-submissions-tab">
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border/70 bg-card p-3">
        <div className="flex flex-wrap items-center gap-1.5">
          {(
            [
              { key: "ALL", label: "كل لقطاتي", count: counts.total },
              { key: "REJECTED", label: "مرفوضة وتحتاج إعادة", count: counts.rejected },
              { key: "PENDING_REVIEW", label: "بانتظار المراجعة", count: counts.pending },
              { key: "APPROVED", label: "معتمدة", count: counts.approved },
            ] as const
          ).map((chip) => {
            const active = filter === chip.key;
            return (
              <button
                key={chip.key}
                type="button"
                onClick={() => setFilter(chip.key)}
                data-testid={`my-submissions-filter-${chip.key}`}
                className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-semibold transition-colors ${
                  active
                    ? "bg-primary text-primary-foreground shadow-xs"
                    : "bg-muted/60 text-muted-foreground hover:text-foreground"
                }`}
              >
                <span>{chip.label}</span>
                <span className="rounded bg-background/20 px-1.5 py-0.5 font-mono text-[11px]">
                  {chip.count}
                </span>
              </button>
            );
          })}
        </div>

        {mockTasks === undefined && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => void tasksQuery?.refetch?.()}
            disabled={Boolean(tasksQuery?.isFetching)}
            className="h-9 gap-1.5 text-xs"
          >
            <RefreshCw
              aria-hidden
              strokeWidth={1.75}
              className={`size-3.5 ${tasksQuery?.isFetching ? "animate-spin" : ""}`}
            />
            <span>تحديث</span>
          </Button>
        )}
      </div>

      {isLoading ? (
        <div className="flex items-center justify-center gap-2 rounded-xl border bg-card p-8 text-sm text-muted-foreground">
          <Loader2 aria-hidden strokeWidth={1.75} className="size-5 animate-spin text-primary" />
          <span>جار تحميل لقطاتك وحالة مراجعتها...</span>
        </div>
      ) : filteredItems.length === 0 ? (
        <div
          data-testid="my-submissions-empty"
          className="rounded-xl border border-dashed bg-card/60 p-8 text-center space-y-1.5"
        >
          <ImageIcon aria-hidden strokeWidth={1.75} className="size-8 mx-auto text-muted-foreground" />
          <p className="text-sm font-bold text-foreground">لا توجد لقطات في هذا التصنيف</p>
          <p className="text-xs text-muted-foreground">
            ستظهر هنا كل صورة ترفعها مع نتيجة مراجعة المشرف وسبب الرفض إن وُجد.
          </p>
        </div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
          {filteredItems.map((item) => {
            const thumbSrc = item.previewThumbUrl || null;
            const variantTitle = item.variantColor || item.variantName || null;
            const isRejected = item.status === "REJECTED";
            const isApproved = item.status === "APPROVED";

            return (
              <Card
                key={item.id}
                data-testid={`my-submission-card-${item.id}`}
                className={`border transition-colors shadow-xs ${
                  isRejected ? "border-destructive/50 bg-destructive/5" : "border-border/70"
                }`}
              >
                <CardContent className="p-3.5 space-y-3">
                  <div className="flex items-start gap-3">
                    <div className="flex size-16 shrink-0 items-center justify-center overflow-hidden rounded-lg border bg-muted/40">
                      {thumbSrc ? (
                        <img
                          src={thumbSrc}
                          alt={item.productName ?? "معاينة اللقطة"}
                          className="h-full w-full object-cover"
                        />
                      ) : (
                        <ImageIcon
                          aria-hidden
                          strokeWidth={1.75}
                          className="size-6 text-muted-foreground"
                        />
                      )}
                    </div>

                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex flex-wrap items-center justify-between gap-1.5">
                        <h4 className="text-sm font-bold text-foreground truncate">
                          {item.productName ?? `منتج #${item.productId ?? ""}`}
                        </h4>
                        {isRejected ? (
                          <Badge variant="destructive" className="gap-1 text-[11px]">
                            <AlertCircle aria-hidden strokeWidth={1.75} className="size-3" />
                            <span>مرفوضة</span>
                          </Badge>
                        ) : isApproved ? (
                          <Badge variant="secondary" className="gap-1 text-[11px] text-emerald-700 dark:text-emerald-400">
                            <CheckCircle2 aria-hidden strokeWidth={1.75} className="size-3" />
                            <span>معتمدة</span>
                          </Badge>
                        ) : (
                          <Badge variant="outline" className="gap-1 text-[11px]">
                            <Clock aria-hidden strokeWidth={1.75} className="size-3" />
                            <span>قيد المراجعة</span>
                          </Badge>
                        )}
                      </div>

                      {variantTitle && (
                        <p className="text-xs font-medium text-primary">
                          اللون / البديل: {variantTitle}
                        </p>
                      )}
                    </div>
                  </div>

                  {isRejected && item.rejectionReason && (
                    <div
                      data-testid={`rejection-reason-${item.id}`}
                      className="rounded-lg border border-destructive/30 bg-background/90 p-2.5 text-xs space-y-0.5"
                    >
                      <span className="font-bold text-destructive">سبب الرفض من المشرف: </span>
                      <span className="text-foreground">{item.rejectionReason}</span>
                    </div>
                  )}

                  {isRejected && item.productId != null && (
                    <div className="flex justify-end">
                      <Button
                        type="button"
                        size="sm"
                        onClick={() =>
                          onRetakeTarget({
                            productId: Number(item.productId),
                            variantId: item.variantId ?? null,
                          })
                        }
                        data-testid={`btn-retake-rejected-${item.id}`}
                        className="min-h-9 gap-1.5 text-xs font-semibold"
                      >
                        <Camera aria-hidden strokeWidth={1.75} className="size-3.5" />
                        <span>إعادة تصوير الآن</span>
                      </Button>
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
