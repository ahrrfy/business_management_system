import { CreditCard } from "lucide-react";
import { Card, CardContent } from "@/components/ui/card";
import { D, fmt, fmtAr } from "@/lib/money";

export interface CardTerminalReconciliationData {
  netTotal: string;
  inTotal: string;
  inCount: number;
  outTotal: string;
  outCount: number;
  shiftNetTotal: string;
  shiftInCount: number;
  shiftOutCount: number;
  shiftlessNetTotal: string;
  shiftlessInCount: number;
  shiftlessOutCount: number;
}

export function CardTerminalReconciliationBanner({
  data,
  shiftlessNetTotal,
  periodLabel,
  fromYmd,
  toYmd,
  compact = false,
}: {
  data: CardTerminalReconciliationData;
  shiftlessNetTotal: string;
  periodLabel?: string;
  fromYmd: string;
  toYmd: string;
  compact?: boolean;
}) {
  const dateRange = fromYmd === toYmd ? fromYmd : `${fromYmd} — ${toYmd}`;
  if (compact) {
    return (
      <Card>
        <CardContent className="flex flex-wrap items-center justify-between gap-3 py-3">
          <div className="flex items-center gap-2">
            <CreditCard aria-hidden className="size-4 text-primary" />
            <div>
              <div className="text-sm font-bold">مطابقة جهاز البطاقة (الماستر) للفرع</div>
              <div className="text-xs text-muted-foreground">
                الفترة: <span className="tabular-nums" dir="ltr">{dateRange}</span> · تشمل حركات البطاقة داخل الورديات وسندات القبض الإدارية خارج الورديات
              </div>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-4 text-xs">
            <div>
              <span className="text-muted-foreground">عبر الورديات: </span>
              <span className="font-bold tabular-nums">{fmt(data.shiftNetTotal)} د.ع</span>
            </div>
            <div>
              <span className="text-muted-foreground">إدارية خارج الورديات: </span>
              <span className="font-bold tabular-nums">{fmt(shiftlessNetTotal)} د.ع</span>
            </div>
            <div className="rounded-md border bg-muted/40 px-2.5 py-1">
              <span className="text-muted-foreground">إجمالي شريط الماستر: </span>
              <span className="font-bold tabular-nums">{fmt(data.netTotal)} د.ع</span>
            </div>
          </div>
        </CardContent>
      </Card>
    );
  }

  return (
    <section className="rounded-md border bg-card p-3.5">
      <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <CreditCard aria-hidden className="h-4 w-4 text-primary" />
          <div>
            <h3 className="text-sm font-bold">
              مطابقة جهاز البطاقة (الماستر){periodLabel ? ` — ${periodLabel}` : ""}
            </h3>
            <p className="text-xs text-muted-foreground">
              تشمل مقبوضات البطاقة المسجّلة عبر الورديات وسندات القبض الإدارية خارج الورديات لمطابقة شريط الجهاز دون فجوة.
            </p>
          </div>
        </div>
        <div className="text-xs text-muted-foreground tabular-nums" dir="ltr">
          {dateRange}
        </div>
      </div>
      <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
        <div className="rounded-md border bg-background px-3 py-2">
          <div className="text-xs text-muted-foreground">إجمالي صافي شريط البطاقة</div>
          <div className="mt-0.5 text-base font-bold tabular-nums">{fmtAr(data.netTotal)} د.ع</div>
          <div className="mt-0.5 text-[11px] text-muted-foreground tabular-nums">
            وارد {fmtAr(data.inTotal)} ({data.inCount.toLocaleString("ar-IQ-u-nu-latn")}) · صادر {fmtAr(data.outTotal)} ({data.outCount.toLocaleString("ar-IQ-u-nu-latn")})
          </div>
        </div>
        <div className="rounded-md border bg-background px-3 py-2">
          <div className="text-xs text-muted-foreground">مقبوضات البطاقة عبر الورديات</div>
          <div className="mt-0.5 text-base font-bold tabular-nums">{fmtAr(data.shiftNetTotal)} د.ع</div>
          <div className="mt-0.5 text-[11px] text-muted-foreground tabular-nums">
            {(data.shiftInCount + data.shiftOutCount).toLocaleString("ar-IQ-u-nu-latn")} حركة على تقارير الورديات (Z)
          </div>
        </div>
        <div
          className={`rounded-md border px-3 py-2 ${
            !D(shiftlessNetTotal).isZero() || data.shiftlessInCount + data.shiftlessOutCount > 0
              ? "border-primary/40 bg-primary/5"
              : "bg-background"
          }`}
        >
          <div className="text-xs text-muted-foreground">حركات بطاقة إدارية خارج الورديات</div>
          <div className="mt-0.5 text-base font-bold tabular-nums">{fmtAr(shiftlessNetTotal)} د.ع</div>
          <div className="mt-0.5 text-[11px] text-muted-foreground tabular-nums">
            {(data.shiftlessInCount + data.shiftlessOutCount).toLocaleString("ar-IQ-u-nu-latn")} حركة بلا وردية (سندات قبض/صرف مباشرة)
          </div>
        </div>
      </div>
    </section>
  );
}
