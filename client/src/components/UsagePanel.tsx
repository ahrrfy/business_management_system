/**
 * UsagePanel — يعرض ملخّص نشاط كيان (مستخدم/موظف) عبر النظام.
 *
 * يخدم غرضين: (١) إظهار «البيانات الفعلية» لما فعله الكيان (يُستعمل أيضاً عند مسح كوده)،
 * و(٢) توضيح سبب منع الحذف النهائي حين يكون غير نظيف.
 */
import { Check } from "lucide-react";

export interface UsageSummaryView {
  clean: boolean;
  total: number;
  categories: { key: string; label: string; count: number }[];
}

export function UsagePanel({
  usage,
  cleanText = "لا نشاط مسجّل — نظيف، يمكن حذفه نهائياً.",
}: {
  usage?: UsageSummaryView;
  cleanText?: string;
}) {
  if (!usage) return <p className="text-xs text-muted-foreground">جارٍ حساب النشاط…</p>;
  if (usage.clean) return (
    <p className="text-sm text-[var(--sem-pos)] flex items-center gap-1.5">
      <Check aria-hidden className="size-4" />
      <span>{cleanText}</span>
    </p>
  );
  const active = usage.categories.filter((c) => c.count > 0);
  return (
    <div className="space-y-1.5">
      <p className="text-xs font-semibold text-[var(--sem-warn)]">مرتبط بسجلّات في النظام (لا يمكن الحذف النهائي):</p>
      <div className="flex flex-wrap gap-1.5">
        {active.map((c) => (
          <span
            key={c.key}
            className="inline-flex items-center gap-1 rounded-md border border-border/70 bg-muted/45 px-2 py-0.5 text-[11px] text-foreground"
          >
            <span className="text-muted-foreground">{c.label}:</span>
            <span dir="ltr" className="tabular-nums font-bold">
              {c.count.toLocaleString("ar-IQ-u-nu-latn")}
            </span>
          </span>
        ))}
      </div>
    </div>
  );
}
