import { useState, useEffect } from "react";
import { trpc } from "@/lib/trpc";
import {
  AlertTriangle,
  Clock,
  Flame,
  ShieldAlert,
  ChevronDown,
  ChevronUp,
  CheckCircle2,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { EmployeeEarningsWidget } from "./EmployeeEarningsWidget";
import { canLifecycleOperation } from "@/lib/lifecycleOperationAccess";
import { canCheckReceptionDuplicates } from "@shared/receptionDuplicateOrders";
import { ACTION_LABELS } from "@shared/actionLabels";
import type { PermissionMap } from "@shared/permissions";
import { fmtInt } from "@/lib/money";
import { cn } from "@/lib/utils";

const SLA_SECONDS = 15 * 60;

interface ReceptionCommandAlertProps {
  branchId?: number;
  className?: string;
}

function formatDuration(totalSeconds: number): string {
  const clamped = Math.max(0, Math.floor(totalSeconds));
  const hrs = Math.floor(clamped / 3600);
  const mins = Math.floor((clamped % 3600) / 60);
  const secs = clamped % 60;
  if (hrs > 0) {
    return `${String(hrs).padStart(2, "0")}:${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
  }
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

export function ReceptionCommandAlert({ branchId, className }: ReceptionCommandAlertProps) {
  const [collapsed, setCollapsed] = useState(false);
  const [nowMs, setNowMs] = useState<number>(() => Date.now());

  const meQ = trpc.auth.me.useQuery();
  const me = meQ.data;
  const canReadQueueSummary =
    !!me &&
    (me.isOwner ||
      me.role === "admin" ||
      canCheckReceptionDuplicates(
        me.role,
        ((me.permissionsOverride ?? null) as PermissionMap | null),
      ));
  const canSeeEarnings = !!me && canLifecycleOperation(me, "commissions.performance.myStatus", true);
  const summaryQ = trpc.reception.onlineQueueSummary.useQuery(
    { branchId: branchId ?? undefined },
    {
      enabled: canReadQueueSummary,
      refetchInterval: 15_000,
    },
  );
  const pendingOrders = summaryQ.data?.pendingCount ?? 0;
  const processingOrders = summaryQ.data?.processingCount ?? 0;
  const oldestPendingCreatedAt = summaryQ.data?.oldestPendingCreatedAt ?? null;
  const totalActionable = pendingOrders + processingOrders;

  useEffect(() => {
    if (pendingOrders <= 0 || !oldestPendingCreatedAt) return;
    setNowMs(Date.now());
    const timer = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [pendingOrders, oldestPendingCreatedAt]);

  const oldestCreatedMs = oldestPendingCreatedAt ? new Date(oldestPendingCreatedAt).getTime() : Number.NaN;
  const hasValidOldest = pendingOrders > 0 && Number.isFinite(oldestCreatedMs);
  const elapsedSeconds = hasValidOldest ? Math.max(0, Math.floor((nowMs - oldestCreatedMs) / 1000)) : 0;
  const slaRemainingSeconds = Math.max(0, SLA_SECONDS - elapsedSeconds);
  const slaOverdueSeconds = Math.max(0, elapsedSeconds - SLA_SECONDS);
  const isUrgent = pendingOrders > 0;

  if (!canReadQueueSummary) {
    return canSeeEarnings ? (
      <div className={cn("flex items-center justify-end", className)}>
        <EmployeeEarningsWidget compact />
      </div>
    ) : null;
  }

  if (summaryQ.isLoading) {
    return (
      <div
        className={cn(
          "flex items-center justify-between rounded-xl border border-border/60 bg-muted/20 px-3.5 py-2 text-xs text-muted-foreground animate-pulse",
          className,
        )}
      >
        <span>{ACTION_LABELS.loading}</span>
        {canSeeEarnings && <EmployeeEarningsWidget compact />}
      </div>
    );
  }

  if (summaryQ.isError) {
    const errCode = summaryQ.error?.data?.code;
    const isAuthError = errCode === "FORBIDDEN" || errCode === "UNAUTHORIZED";
    if (isAuthError) {
      return canSeeEarnings ? (
        <div className={cn("flex items-center justify-end", className)}>
          <EmployeeEarningsWidget compact />
        </div>
      ) : null;
    }
    return (
      <div
        className={cn(
          "flex items-center justify-between rounded-xl border border-[var(--sem-neg)]/30 bg-[var(--sem-neg-bg)] px-3.5 py-2 text-xs text-[var(--sem-neg)] font-bold",
          className,
        )}
      >
        <div className="flex items-center gap-2">
          <AlertTriangle aria-hidden="true" className="size-4 shrink-0 text-[var(--sem-neg)]" />
          <span>تعذر تحديث ملخص طلبات المتجر للفرع؛ تحقق من الشبكة او اعد المحاولة.</span>
        </div>
        {canSeeEarnings && <EmployeeEarningsWidget compact />}
      </div>
    );
  }

  if (totalActionable === 0 && !isUrgent) {
    return (
      <div
        className={cn(
          "flex items-center justify-between rounded-xl border border-border/60 bg-muted/30 px-3.5 py-2 text-xs text-muted-foreground",
          className,
        )}
      >
        <div className="flex items-center gap-2">
          <CheckCircle2 aria-hidden="true" className="size-4 text-[var(--sem-pos)]" />
          <span className="font-bold text-foreground">
            طابور الطلبات مكتمل — لا توجد طلبات متجر معلقة لهذا الفرع حاليا.
          </span>
        </div>
        {canSeeEarnings && <EmployeeEarningsWidget compact />}
      </div>
    );
  }

  return (
    <div
      role="region"
      aria-label="تنبيه متابعة طلبات المتجر للفرع"
      className={cn(
        "relative overflow-hidden rounded-2xl border-2 transition-all shadow-md",
        isUrgent
          ? "border-[var(--sem-warn)] bg-gradient-to-r from-[var(--sem-warn-bg)] via-card to-card"
          : "border-primary/30 bg-card",
        className,
      )}
    >
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/60 px-4 py-2 bg-background/50">
        <div className="flex items-center gap-2">
          <div
            className={cn(
              "flex size-6 items-center justify-center rounded-full font-black text-xs",
              isUrgent ? "bg-[var(--sem-warn)] text-background" : "bg-primary text-primary-foreground",
            )}
          >
            <Flame aria-hidden className="size-3.5" />
          </div>
          <h2 className="text-xs sm:text-sm font-black text-foreground tracking-tight">
            متابعة طلبات المتجر الالكتروني للفرع
          </h2>
        </div>

        <div className="flex items-center gap-2">
          {hasValidOldest && (
            <div
              className={cn(
                "flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-xs font-black tabular-nums border",
                slaOverdueSeconds > 0 || slaRemainingSeconds < 300
                  ? "border-[var(--sem-neg)] bg-[var(--sem-neg-bg)] text-[var(--sem-neg)]"
                  : "border-border bg-card text-foreground",
              )}
              title="زمن انتظار اقدم طلب معلق مقارنة بمهلة الاستجابة (15 دقيقة)"
            >
              <Clock aria-hidden="true" className="size-3.5" />
              <span>{slaOverdueSeconds > 0 ? "تجاوز مهلة SLA:" : "المتبقي من SLA:"}</span>
              <span dir="ltr">
                {formatDuration(slaOverdueSeconds > 0 ? slaOverdueSeconds : slaRemainingSeconds)}
              </span>
            </div>
          )}

          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => setCollapsed(!collapsed)}
            className="h-7 w-7 p-0"
            aria-label={collapsed ? "توسيع التنبيه" : "طي التنبيه"}
          >
            {collapsed ? (
              <ChevronDown aria-hidden className="size-4" />
            ) : (
              <ChevronUp aria-hidden className="size-4" />
            )}
          </Button>
        </div>
      </div>

      {!collapsed && (
        <div className="p-4 space-y-3.5">
          <div className="grid gap-3 lg:grid-cols-[1.4fr_1fr] items-center">
            <div className="space-y-1.5">
              <div className="flex flex-wrap items-center gap-2">
                {pendingOrders > 0 && (
                  <span className="inline-flex items-center gap-1 rounded-md bg-[var(--sem-warn)]/15 px-2 py-0.5 text-xs font-black text-[var(--sem-warn)]">
                    <AlertTriangle aria-hidden className="size-3.5" />
                    {fmtInt(pendingOrders)} طلب جديد بانتظار التثبيت
                  </span>
                )}
                {processingOrders > 0 && (
                  <span className="text-xs text-muted-foreground font-semibold">
                    {pendingOrders > 0 ? "+ " : ""}{fmtInt(processingOrders)} قيد التجهيز
                  </span>
                )}
              </div>

              <p className="text-xs text-foreground font-medium leading-relaxed">
                راجع الطلبات الواردة الخاصة بفرعك لتحقق توفر الاصناف او اقتراح بديل متاح للعميل قبل اعتماد التجهيز.
              </p>

              <div className="flex flex-wrap items-center gap-2 pt-1">
                <div className="flex items-center gap-1 text-[11px] text-muted-foreground bg-muted/40 px-2 py-1 rounded-md">
                  <ShieldAlert aria-hidden className="size-3 text-muted-foreground" />
                  <span>الغاء طلب المتجر يتطلب توثيق السبب واعتماد المشرف عند اللزوم</span>
                </div>
              </div>
            </div>

            {canSeeEarnings ? (
              <div>
                <EmployeeEarningsWidget />
              </div>
            ) : null}
          </div>
        </div>
      )}
    </div>
  );
}
