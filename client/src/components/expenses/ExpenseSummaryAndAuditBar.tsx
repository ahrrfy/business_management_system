import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import {
  AlertTriangle,
  CircleDollarSign,
  Landmark,
  ShieldAlert,
  WalletCards,
} from "lucide-react";
import {
  metric,
  type AuditFocus,
  type ExpenseTotals,
} from "@/components/expenses/expenseView";

export interface ExpenseAuditBreakdown {
  DESCRIPTION: number;
  PAYEE: number;
  SOURCE: number;
  DRAWER: number;
}

export function ExpenseSummaryAndAuditBar({
  totals,
  pageNeedsAudit,
  auditBreakdown,
  auditOnly,
  auditFocus,
  onToggleAuditOnly,
  onToggleAuditFocus,
}: {
  totals: ExpenseTotals;
  pageNeedsAudit: number;
  auditBreakdown: ExpenseAuditBreakdown;
  auditOnly: boolean;
  auditFocus: AuditFocus | null;
  onToggleAuditOnly: () => void;
  onToggleAuditFocus: (key: AuditFocus) => void;
}) {
  const needsAuditTotal = Number(totals.needsAudit ?? pageNeedsAudit);

  return (
    <>
      <section
        aria-label="ملخص المصروفات"
        className="grid gap-2 sm:grid-cols-2 xl:grid-cols-4"
      >
        <Card className="gap-0 overflow-hidden py-0">
          <CardContent className="flex items-start justify-between gap-2 px-3 py-2">
            <div>
              <p className="text-2xs text-muted-foreground">إجمالي النافذ</p>
              <p className="text-lg font-bold tabular-nums" dir="ltr">
                {metric(totals.active ?? 0)}
              </p>
              <p className="text-2xs text-muted-foreground">
                {Number(totals.count ?? 0).toLocaleString("ar-IQ-u-nu-latn")}{" "}
                إجمالي السجلات ضمن الفلتر
              </p>
            </div>
            <span className="rounded-md bg-primary/10 p-1.5 text-primary">
              <CircleDollarSign aria-hidden className="size-3.5" />
            </span>
          </CardContent>
        </Card>
        <Card className="gap-0 overflow-hidden py-0">
          <CardContent className="flex items-start justify-between gap-2 px-3 py-2">
            <div>
              <p className="text-2xs text-muted-foreground">من الأدراج</p>
              <p className="text-lg font-bold tabular-nums" dir="ltr">
                {metric(totals.drawer)}
              </p>
              <p className="text-2xs text-muted-foreground">
                غير نقدي: <span dir="ltr">{metric(totals.nonCash)}</span> ·
                مستحق غير مدفوع:{" "}
                <span dir="ltr">{metric(totals.accruedUnpaid)}</span>
              </p>
            </div>
            <span className="rounded-md bg-[var(--sem-pos-bg)] p-1.5 text-[var(--sem-pos)]">
              <WalletCards aria-hidden className="size-3.5" />
            </span>
          </CardContent>
        </Card>
        <Card className="gap-0 overflow-hidden py-0">
          <CardContent className="flex items-start justify-between gap-2 px-3 py-2">
            <div>
              <p className="text-2xs text-muted-foreground">من الخزينة</p>
              <p className="text-lg font-bold tabular-nums" dir="ltr">
                {metric(totals.treasury)}
              </p>
              <p className="text-2xs text-muted-foreground">
                من المخزون: <span dir="ltr">{metric(totals.stock)}</span> ·
                استحقاق مسوى:{" "}
                <span dir="ltr">{metric(totals.accruedPaid)}</span>
              </p>
            </div>
            <span className="rounded-md bg-[var(--sem-info-bg)] p-1.5 text-[var(--sem-info)]">
              <Landmark aria-hidden className="size-3.5" />
            </span>
          </CardContent>
        </Card>
        <Card className="gap-0 overflow-hidden py-0">
          <CardContent className="flex items-start justify-between gap-2 px-3 py-2">
            <div>
              <p className="text-2xs text-muted-foreground">يحتاج تدقيقا</p>
              <p className="text-lg font-bold tabular-nums" dir="ltr">
                {needsAuditTotal.toLocaleString("ar-IQ-u-nu-latn")}
              </p>
              <p className="text-2xs text-muted-foreground">
                بانتظار الاعتماد:{" "}
                <span dir="ltr">{metric(totals.pendingApproval)}</span>
                {" · "}مرفوض: <span dir="ltr">{metric(totals.rejected)}</span>
                {" · "}ملغى: <span dir="ltr">{metric(totals.cancelled)}</span>
                {totals.needsAudit == null ? " · المحسوب من الصفحة" : ""}
              </p>
            </div>
            <span className="rounded-md bg-[var(--sem-warn-bg)] p-1.5 text-[var(--sem-warn)]">
              <ShieldAlert aria-hidden className="size-3.5" />
            </span>
          </CardContent>
        </Card>
      </section>

      {(needsAuditTotal > 0 || auditOnly) && (
        <div
          className="flex flex-col gap-3 rounded-lg border border-[var(--sem-warn)]/30 bg-[var(--sem-warn-bg)] px-4 py-3 text-[var(--sem-warn)] sm:flex-row sm:items-center sm:justify-between"
          role="status"
        >
          <div className="flex items-start gap-2">
            <AlertTriangle aria-hidden className="mt-0.5 size-4 shrink-0" />
            <div>
              <p className="text-sm font-semibold">
                توجد عمليات تحتاج مراجعة بيانات المصدر أو الشرح
              </p>
              <p className="text-xs opacity-90">
                {pageNeedsAudit} في الصفحة الحالية؛ يشمل غياب الشرح أو المستفيد
                أو ربط الدرج والوردية.
              </p>
            </div>
          </div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={onToggleAuditOnly}
          >
            {auditOnly ? "عرض كل النتائج" : "عرض حالات التدقيق"}
          </Button>
        </div>
      )}

      {needsAuditTotal > 0 && (
        <section
          aria-label="تفصيل استثناءات تدقيق المصروفات"
          className="grid gap-2 sm:grid-cols-2 xl:grid-cols-4"
        >
          {(
            [
              {
                key: "DESCRIPTION",
                label: "مصروفات بلا شرح",
                count: Number(
                  totals.missingDescription ?? auditBreakdown.DESCRIPTION,
                ),
              },
              {
                key: "PAYEE",
                label: "مصروفات بلا مستفيد",
                count: Number(totals.missingPayee ?? auditBreakdown.PAYEE),
              },
              {
                key: "SOURCE",
                label: "اختلاف المصدر أو الإيصال",
                count: Number(totals.sourceMismatch ?? auditBreakdown.SOURCE),
              },
              {
                key: "DRAWER",
                label: "درج أو وردية غير مكتملة",
                count: Number(totals.drawerMismatch ?? auditBreakdown.DRAWER),
              },
            ] as const
          ).map((item) => (
            <button
              key={item.key}
              type="button"
              aria-pressed={auditFocus === item.key}
              onClick={() => onToggleAuditFocus(item.key)}
              className={`flex min-h-14 items-center justify-between rounded-lg border px-3 py-2 text-start transition-colors hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                auditFocus === item.key
                  ? "border-primary bg-primary/5"
                  : "bg-card"
              }`}
            >
              <span>
                <span className="block text-xs font-semibold">
                  {item.label}
                </span>
                <span className="text-2xs text-primary">عرض السجلات</span>
              </span>
              <span className="text-xl font-bold tabular-nums" dir="ltr">
                {item.count.toLocaleString("ar-IQ-u-nu-latn")}
              </span>
            </button>
          ))}
        </section>
      )}
    </>
  );
}
