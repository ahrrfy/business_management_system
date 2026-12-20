import React from "react";
import { History, Loader2 } from "lucide-react";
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

export function PermissionAuditHistoryCard({ userId }: { userId: number }) {
  const historyQuery = trpc.users.permissionAuditHistory.useQuery(
    { userId },
    { enabled: userId > 0, staleTime: 20_000 },
  );

  const entries = historyQuery.data ?? [];

  return (
    <Card dir="rtl" data-testid="permission-audit-history-card">
      <CardHeader className="pb-2.5">
        <CardTitle className="flex items-center gap-2 text-base">
          <History aria-hidden strokeWidth={1.75} className="size-4 text-primary" />
          <span>سجل تغييرات الصلاحيات والأمان لهذا الحساب</span>
        </CardTitle>
      </CardHeader>
      <CardContent>
        {historyQuery.isLoading ? (
          <div className="flex items-center gap-2 py-4 text-xs text-muted-foreground">
            <Loader2 aria-hidden strokeWidth={1.75} className="size-4 animate-spin" />
            <span>جار تحميل السجل الرقابي...</span>
          </div>
        ) : entries.length === 0 ? (
          <p className="text-xs text-muted-foreground py-2">
            لا توجد سجلات تعديل مسجّلة على هذا الحساب بعد.
          </p>
        ) : (
          <div className="max-h-64 overflow-y-auto divide-y divide-border/60 rounded-lg border">
            {entries.map((entry) => (
              <div
                key={entry.id}
                className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs"
              >
                <div className="space-y-0.5">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Badge variant="outline" className="text-[11px] font-semibold">
                      {AUDIT_ACTION_LABELS[entry.action] ?? entry.action}
                    </Badge>
                    <span className="text-muted-foreground">
                      بواسطة: <strong className="text-foreground">{entry.actorName}</strong>
                    </span>
                  </div>
                </div>
                <span className="text-[11px] text-muted-foreground font-mono">
                  {fmtDateTime(entry.createdAt)}
                </span>
              </div>
            ))}
          </div>
        )}
      </CardContent>
    </Card>
  );
}
