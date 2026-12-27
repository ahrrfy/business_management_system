import { AlertTriangle, RotateCcw, ShieldCheck } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { ShiftOutboxSummary } from "@/lib/offline/outbox";
import type { ManagerApprovalInput } from "@/components/reception/ManagerApprovalDialog";

export interface OutboxReadErrorOverridePanelProps {
  summary: ShiftOutboxSummary;
  isElevatedRole: boolean;
  overrideChecked: boolean;
  onOverrideCheckedChange: (checked: boolean) => void;
  overrideReason: string;
  onOverrideReasonChange: (reason: string) => void;
  managerApproval: ManagerApprovalInput | null;
  onRequestManagerApproval?: () => void;
  onClearManagerApproval?: () => void;
  onRetry: () => void;
}

export function isShiftOutboxUnreadable(summary: ShiftOutboxSummary): boolean {
  return summary.status === "error" || summary.unreadableCount > 0;
}

export function canBypassUnreadableOutbox(params: {
  summary: ShiftOutboxSummary;
  isElevatedRole: boolean;
  overrideChecked: boolean;
  overrideReason: string;
  managerApproval: ManagerApprovalInput | null;
}): boolean {
  if (!isShiftOutboxUnreadable(params.summary)) return true;
  if (!params.overrideChecked || params.overrideReason.trim().length < 5) return false;
  return params.isElevatedRole || params.managerApproval != null;
}

export function buildOutboxOverridePayload(params: {
  summary: ShiftOutboxSummary;
  overrideChecked: boolean;
  overrideReason: string;
}) {
  if (!isShiftOutboxUnreadable(params.summary) || !params.overrideChecked) return undefined;
  return {
    reason: params.overrideReason.trim(),
    errorMessage: params.summary.status === "error" ? params.summary.error : undefined,
    unreadableCount: params.summary.unreadableCount,
  };
}

export function OutboxReadErrorOverridePanel({
  summary,
  isElevatedRole,
  overrideChecked,
  onOverrideCheckedChange,
  overrideReason,
  onOverrideReasonChange,
  managerApproval,
  onRequestManagerApproval,
  onClearManagerApproval,
  onRetry,
}: OutboxReadErrorOverridePanelProps) {
  if (!isShiftOutboxUnreadable(summary)) return null;

  const detail =
    summary.status === "error"
      ? summary.error
      : `تعذّر فك تشفير أو تحديد وردية ${summary.unreadableCount} عملية محلية مخزّنة على هذا الجهاز.`;

  return (
    <div
      role="alert"
      className="my-3 space-y-2.5 rounded-xl border border-destructive/50 bg-destructive/10 p-3 text-xs text-foreground"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 font-extrabold text-destructive">
          <AlertTriangle aria-hidden className="size-4 shrink-0" />
          <span>تعذّر التحقق من طابور الأوفلاين المحلي — الإغلاق العادي موقوف للحماية</span>
        </div>
        <Button type="button" variant="outline" size="sm" className="h-7 text-xs" onClick={onRetry}>
          <RotateCcw aria-hidden className="ml-1 size-3.5" /> إعادة الفحص
        </Button>
      </div>
      <p className="text-muted-foreground">{detail}</p>
      <div className="space-y-2 border-t border-destructive/20 pt-2">
        <label className="flex items-start gap-2 font-semibold">
          <input
            type="checkbox"
            className="mt-0.5 size-4"
            checked={overrideChecked}
            onChange={(e) => onOverrideCheckedChange(e.target.checked)}
          />
          <span>
            تجاوز طارئ موثّق: أؤكد مراجعة الدرج والإيصالات الورقية محلياً والمضي بإغلاق الوردية على مسؤوليتي.
          </span>
        </label>
        {overrideChecked && (
          <div className="space-y-2">
            <input
              type="text"
              aria-label="سبب التجاوز الطارئ لإغلاق الوردية"
              value={overrideReason}
              onChange={(e) => onOverrideReasonChange(e.target.value)}
              placeholder="اكتب سبب التجاوز الطارئ (5 أحرف على الأقل)…"
              className="h-8 w-full rounded-md border border-input bg-background px-2.5 text-xs"
            />
            {!isElevatedRole && onRequestManagerApproval && (
              managerApproval ? (
                <div className="flex items-center justify-between rounded-md border bg-background px-3 py-1.5 text-xs">
                  <span className="inline-flex items-center gap-1.5 font-bold text-[var(--sem-pos)]">
                    <ShieldCheck aria-hidden className="size-4 shrink-0" />
                    تم التحقق من مصادقة المدير للتجاوز الطارئ
                  </span>
                  {onClearManagerApproval && (
                    <Button type="button" variant="ghost" size="sm" className="h-6 text-xs" onClick={onClearManagerApproval}>
                      إلغاء
                    </Button>
                  )}
                </div>
              ) : (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="w-full text-xs font-bold"
                  onClick={onRequestManagerApproval}
                >
                  طلب مصادقة المدير للتجاوز الطارئ
                </Button>
              )
            )}
          </div>
        )}
      </div>
    </div>
  );
}
