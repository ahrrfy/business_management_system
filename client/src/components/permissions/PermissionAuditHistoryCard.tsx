import React from "react";
import { History, Loader2 } from "lucide-react";
import { ACTION_LABELS } from "@shared/actionLabels";
import { resolveAuditActionAr } from "@shared/auditPresentation";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { fmtDateTime } from "@/lib/date";
import { trpc } from "@/lib/trpc";

const AUDIT_ACTION_LABELS: Record<string, string> = {
  "user.create": "إنشاء الحساب",
  "user.update": "تعديل بيانات أو صلاحيات الحساب",
  "operationPolicy.update": "تحديث مصفوفة الصلاحيات التشغيلية",
  "user.setPasswordDirect": "تعيين كلمة مرور مباشرة",
  "user.issuePasswordResetToken": "إصدار رمز استعادة كلمة المرور",
  "user.issueInPersonResumeCode": "إصدار رمز استئناف حضوري (6 أرقام)",
  "user.unlockLockout": "فك القفل المؤقت عن الحساب",
  "user.extendTempPassword": "تمديد مهلة كلمة المرور المؤقتة (72 ساعة)",
  "user.activate": "إعادة تفعيل الحساب",
  "user.deactivate": "تعطيل الحساب",
  "user.setPin": "تعيين رمز PIN الإشرافي",
  "user.clearPin": "إلغاء رمز PIN الإشرافي",
  "user.generateBadgeBarcode": "إصدار شارة اعتماد المدير",
  "user.clearBadgeBarcode": "إلغاء شارة اعتماد المدير",
};

function resolveHistoryBadgeTone(action: string): string {
  if (action === "auth.login" || action === "user.activate") {
    return "border-[var(--sem-pos)]/30 bg-[var(--sem-pos-bg)] text-[var(--sem-pos)]";
  }
  if (action === "auth.logout") {
    return "border-border/75 bg-muted/55 text-muted-foreground";
  }
  if (action.includes("failed") || action === "user.deactivate") {
    return "border-[var(--sem-neg)]/30 bg-[var(--sem-neg-bg)] text-[var(--sem-neg)]";
  }
  return "border-[var(--sem-info)]/30 bg-[var(--sem-info-bg)] text-[var(--sem-info)]";
}

export function PermissionAuditHistoryCard({ userId }: { userId: number }) {
  const historyQuery = trpc.users.permissionAuditHistory.useQuery(
    { userId },
    { enabled: userId > 0, staleTime: 20_000 },
  );

  const entries = historyQuery.data ?? [];

  return (
    <Card dir="rtl" data-testid="permission-audit-history-card">
      <CardHeader className="pb-2">
        <CardTitle className="flex items-center gap-2 text-base">
          <History aria-hidden strokeWidth={1.75} className="size-4 text-primary" />
          <span>سجل تغييرات الصلاحيات والأمان لهذا الحساب</span>
        </CardTitle>
      </CardHeader>
      <CardContent>
        {historyQuery.isLoading ? (
          <div className="flex items-center gap-2 py-4 text-xs text-muted-foreground">
            <Loader2 aria-hidden strokeWidth={1.75} className="size-4 animate-spin" />
            <span>{ACTION_LABELS.loading}</span>
          </div>
        ) : entries.length === 0 ? (
          <p className="py-2 text-xs text-muted-foreground">
            لا توجد سجلات تعديل مسجّلة على هذا الحساب بعد.
          </p>
        ) : (
          <div className="max-h-72 overflow-y-auto divide-y divide-border/60 rounded-xl border border-border/75 bg-background/50">
            {entries.map((entry) => {
              const arabicActionLabel =
                AUDIT_ACTION_LABELS[entry.action] ?? resolveAuditActionAr(entry.action);
              return (
                <div
                  key={entry.id}
                  className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs transition-colors hover:bg-muted/25"
                >
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge
                      variant="outline"
                      className={`text-[11px] font-bold ${resolveHistoryBadgeTone(entry.action)}`}
                    >
                      {arabicActionLabel}
                    </Badge>
                    <span className="text-muted-foreground">
                      بواسطة: <strong className="font-bold text-foreground">{entry.actorName}</strong>
                    </span>
                  </div>
                  <span className="text-[11px] tabular-nums text-muted-foreground" dir="ltr">
                    {fmtDateTime(entry.createdAt)}
                  </span>
                </div>
              );
            })}
          </div>
        )}
      </CardContent>
    </Card>
  );
}
