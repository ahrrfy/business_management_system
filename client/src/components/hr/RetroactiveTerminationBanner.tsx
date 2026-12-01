import { Link } from "wouter";
import { AlertTriangle, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";

export function RetroactiveTerminationBanner({
  employeeId,
  lastPeriod,
  message,
  onDismiss,
}: {
  employeeId: number;
  lastPeriod: string;
  message: string;
  onDismiss: () => void;
}) {
  return (
    <Card
      role="alert"
      className="border-[var(--sem-warn)]/50 bg-[var(--sem-warn-bg)]"
    >
      <CardContent className="p-3 flex flex-wrap items-center justify-between gap-3 text-xs">
        <div className="flex items-start gap-2">
          <AlertTriangle
            className="size-4 shrink-0 text-[var(--sem-warn)] mt-0.5"
            aria-hidden
          />
          <div className="space-y-1">
            <div className="font-semibold text-[var(--sem-warn)]">
              تعذّر إكمال إنهاء الخدمة لوجود رواتب متداخلة
            </div>
            <p className="text-muted-foreground">{message}</p>
          </div>
        </div>
        <div className="flex items-center gap-2">
          <Link
            href={`/hr?tab=remediation&employee=${employeeId}&period=${encodeURIComponent(lastPeriod)}`}
            className="inline-flex h-8 items-center rounded-md bg-primary px-3 text-xs font-medium text-primary-foreground hover:bg-primary/90"
          >
            الانتقال إلى المعالجة التصحيحية
          </Link>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={onDismiss}
            aria-label="إغلاق التنبيه"
          >
            <X className="size-4" />
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}
