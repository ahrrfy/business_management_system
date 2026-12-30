/**
 * CommissionComparisonReport — تقرير مقارنة العمولة (Slice K، ٢٩/٨/٢٦).
 *
 * الغرض: مساعدة المالك على اتّخاذ قرار تفعيل H2 لكلّ جهةٍ ماكنة. Slice H يخزّن العمولة
 * التقديريّة على كلّ توريد؛ هذه الشاشة تجمعها بالمقارنة مع الأجرة الفعليّة المدفوعة.
 *
 * الأعمدة:
 *  - الجهة (+ شارة «مُفعَّل» إن كان H2 مُشغَّلاً عليها)
 *  - عدد التوريدات (النافذة الزمنيّة)
 *  - إجمالي الأجرة (المدفوع فعلاً)
 *  - إجمالي العمولة (لو فُعِّل H2)
 *  - الفرق (وفر متوقَّع للمكتبة عند التفعيل)
 *
 * ⚠️ الفرق تقديريّ لا محقَّق: يعتمد على القاعدة الحاليّة، وتغييرُها يُغيّره أثراً رجعياً.
 */
import { useState } from "react";
import { Banknote, Info, Printer, TrendingUp } from "lucide-react";
import { PageHeader } from "@/components/PageHeader";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { EmptyState } from "@/components/EmptyState";
import { ErrorState } from "@/components/PageState";
import { Button } from "@/components/ui/button";
import { Table, TableHeader, TableBody, TableHead, TableRow, TableCell } from "@/components/ui/table";
import { D, fmt } from "@/lib/money";
import { printReportDoc } from "@/lib/printing/reportDoc";
import { trpc } from "@/lib/trpc";
import { baghdadTodayYmd } from "@shared/hr";
import { ACTION_LABELS as L } from "@shared/actionLabels";

function today() {
  return baghdadTodayYmd();
}
function daysAgo(n: number) {
  const [y, m, d] = baghdadTodayYmd().split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d - n)).toISOString().slice(0, 10);
}

export default function CommissionComparisonReport() {
  const [fromDate, setFromDate] = useState(daysAgo(30));
  const [toDate, setToDate] = useState(today());
  const q = trpc.delivery.commissionComparison.useQuery({ fromDate, toDate });

  const rows = q.data ?? [];
  const totals = rows.reduce(
    (acc, r) => ({
      fees: acc.fees.plus(D(r.feesTotal)),
      commission: acc.commission.plus(D(r.commissionTotal)),
      delta: acc.delta.plus(D(r.delta)),
      count: acc.count + r.consignmentCount,
    }),
    { fees: D(0), commission: D(0), delta: D(0), count: 0 },
  );

  return (
    <div className="space-y-3" dir="rtl">
      <PageHeader
        title="مقارنة الأجرة والعمولة"
        description="مقارنة أجرة التوصيل المدفوعة لكل جهة مقابل العمولة التقديرية عند التفعيل (الفرق الموجب = وفر متوقع — التوقيت الموحّد)."
        icon={<TrendingUp className="size-5" aria-hidden />}
        actions={
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={rows.length === 0}
            onClick={() => {
              printReportDoc({
                title: "تقرير مقارنة أجرة التوصيل والعمولة",
                orientation: "landscape",
                headerExtra: [{ label: "الفترة", value: `${fromDate} — ${toDate}` }],
                columns: [
                  { key: "party", label: "جهة التوصيل" },
                  { key: "enabled", label: "نظام العمولة", align: "center" },
                  { key: "count", label: "عدد التوريدات", align: "left" },
                  { key: "fees", label: "الأجرة المدفوعة (د.ع)", align: "left" },
                  { key: "commission", label: "العمولة التقديرية (د.ع)", align: "left" },
                  { key: "delta", label: "الفرق (د.ع)", align: "left" },
                ],
                rows: rows.map((r) => ({
                  party: r.partyName,
                  enabled: r.effectiveActive ? "مُفعَّل" : r.useCommissionFlag && !r.hasActiveRule ? "مطلوب قاعدة" : "خامل",
                  count: String(r.consignmentCount),
                  fees: fmt(r.feesTotal),
                  commission: fmt(r.commissionTotal),
                  delta: fmt(r.delta),
                })),
                summary: [
                  { label: "إجمالي التوريدات", value: `${totals.count} توريد`, currency: false },
                  { label: "إجمالي الأجرة المدفوعة", value: fmt(totals.fees.toFixed(2)) },
                  { label: "إجمالي العمولة التقديرية", value: fmt(totals.commission.toFixed(2)) },
                  { label: "صافي الفرق التقديري", value: fmt(totals.delta.toFixed(2)), large: true, bold: true },
                ],
              });
            }}
          >
            <Printer aria-hidden className="size-4" />
            طباعة A4
          </Button>
        }
      />

      <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border bg-card px-3 py-2">
        <div className="flex flex-wrap items-center gap-3">
          <div className="flex items-center gap-1.5">
            <Label htmlFor="from-date" className="text-xs text-muted-foreground whitespace-nowrap">من تاريخ</Label>
            <Input id="from-date" type="date" value={fromDate} onChange={(e) => setFromDate(e.target.value)} dir="ltr" className="h-8 w-36 text-xs" />
          </div>
          <div className="flex items-center gap-1.5">
            <Label htmlFor="to-date" className="text-xs text-muted-foreground whitespace-nowrap">إلى تاريخ</Label>
            <Input id="to-date" type="date" value={toDate} onChange={(e) => setToDate(e.target.value)} dir="ltr" className="h-8 w-36 text-xs" />
          </div>
        </div>
        <div className="flex items-center gap-1.5 text-xs text-[var(--sem-info)]">
          <Info className="size-3.5 shrink-0" aria-hidden />
          <span>تُحسَب العمولة التقديرية وفق قاعدة الجهة الحالية على كل إرسالية مسلّمة (الجهات بلا قاعدة فعّالة لا تظهر).</span>
        </div>
      </div>

      {q.isError ? (
        // Codex P2 #3 (٢٩/٨): تمييز الفشل (403/شبكة/قاعدة) عن نافذةٍ فارغة فعلاً.
        <ErrorState
          onRetry={() => void q.refetch()}
          message={q.error instanceof Error ? q.error.message : "تعذّرت قراءة التقرير — أعد المحاولة"}
        />
      ) : q.isLoading ? (
        <div className="rounded-lg border bg-card p-8 text-center text-sm text-muted-foreground">{L.loading}</div>
      ) : rows.length === 0 ? (
        <EmptyState
          icon={Banknote}
          title="لا بياناتٍ في هذه النافذة"
          description="لا إرساليّات مُسلَّمة لجهاتٍ ذاتِ قاعدةِ عمولةٍ فعّالة في الفترة المُختارة. أَضِف قاعدة عمولة من «قاعدة العمولة» في بطاقة الجهة كي تُحسَب."
        />
      ) : (
        <div className="rounded-lg border bg-card">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className="text-right">الجهة</TableHead>
                <TableHead className="text-center">الإرساليّات</TableHead>
                <TableHead className="text-left">الأجرة المدفوعة</TableHead>
                <TableHead className="text-left">العمولة التقديريّة</TableHead>
                <TableHead className="text-left">الفرق (وفر متوقَّع)</TableHead>
                <TableHead className="text-center">حالة التفعيل</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((r) => (
                <TableRow key={r.partyId}>
                  <TableCell className="font-bold">{r.partyName}</TableCell>
                  <TableCell className="text-center tabular-nums">{r.consignmentCount}</TableCell>
                  <TableCell className="text-left tabular-nums" dir="ltr">{fmt(r.feesTotal)}</TableCell>
                  <TableCell className="text-left tabular-nums text-[var(--sem-info)]" dir="ltr">{fmt(r.commissionTotal)}</TableCell>
                  <TableCell className="text-left font-bold tabular-nums" dir="ltr">
                    <span className={D(r.delta).gt(0) ? "text-[var(--sem-pos)]" : D(r.delta).lt(0) ? "text-[var(--sem-warn)]" : ""}>
                      {D(r.delta).gt(0) ? "+" : ""}{fmt(r.delta)}
                    </span>
                  </TableCell>
                  <TableCell className="text-center">
                    {/* Codex P2 #9 (٢٩/٨): «مُفعَّل» تعني H2 يعمل فعلاً = العلَم + قاعدة فعّالة.
                        العلَم بلا قاعدة = «مطلوب قاعدة» — لا كذبٌ بيصريّ. */}
                    {r.effectiveActive
                      ? <Badge variant="secondary" className="bg-[var(--sem-pos-bg)] text-[var(--sem-pos)]">مُفعَّل</Badge>
                      : r.useCommissionFlag && !r.hasActiveRule
                        ? <Badge variant="outline" className="border-[var(--sem-warn)] text-[var(--sem-warn)]" title="خيار العمولة مفعّل لكن القاعدة الفعّالة غير مضافة">مطلوب قاعدة</Badge>
                        : <Badge variant="outline">خامل</Badge>}
                  </TableCell>
                </TableRow>
              ))}
              {/* صفّ الإجماليّات */}
              <TableRow className="border-t-2 border-t-primary/40 bg-muted/40 font-black">
                <TableCell>الإجماليّ</TableCell>
                <TableCell className="text-center tabular-nums">{totals.count}</TableCell>
                <TableCell className="text-left tabular-nums" dir="ltr">{fmt(totals.fees.toFixed(2))}</TableCell>
                <TableCell className="text-left tabular-nums text-[var(--sem-info)]" dir="ltr">{fmt(totals.commission.toFixed(2))}</TableCell>
                <TableCell className="text-left tabular-nums" dir="ltr">
                  <span className={totals.delta.gt(0) ? "text-[var(--sem-pos)]" : totals.delta.lt(0) ? "text-[var(--sem-warn)]" : ""}>
                    {totals.delta.gt(0) ? "+" : ""}{fmt(totals.delta.toFixed(2))}
                  </span>
                </TableCell>
                <TableCell />
              </TableRow>
            </TableBody>
          </Table>
        </div>
      )}
    </div>
  );
}
