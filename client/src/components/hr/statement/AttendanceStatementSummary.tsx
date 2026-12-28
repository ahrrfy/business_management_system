import { iqd } from "@/lib/hr/ui";
import { D } from "@/lib/money";
import { HandCoins, Info, Lock, TriangleAlert } from "lucide-react";
import type { EmployeeStatementModel } from "./useEmployeeStatement";

export function AttendanceStatementSummary({
  model,
}: {
  model: EmployeeStatementModel;
}) {
  const { totalDue, snap, advances, advancesTotal, estimatedNetAfterAdvances } = model;
  const d = model.d!;
  const showAdvances =
    !!advances &&
    (advances.lines.length > 0 || D(advances.totalDue || 0).gt(0) || D(advances.totalDeducted || 0).gt(0));
  return (
    <>
      {/*
       * الشهر المصروف (ق٣) — أوّل ما يُقرأ: كلُّ ما تحته تفصيلٌ يشرح كيف حُسِب، لا رقمٌ
       * يُنافس المصروف. ونُظهر الاشتقاق الحيّ **عند اختلافه فقط** ومسمّى بأنه لا يُصرف:
       * إخفاؤه يجعل الفرق يظهر لاحقاً بلا تفسير، وإظهارُه دائماً يُنافس الرقم المجمَّد.
       */}
      {snap && (
        <div className="rounded-md border border-[var(--sem-info,var(--primary))]/40 bg-primary/5 p-2.5 space-y-1.5">
          <div className="flex items-start gap-2 text-xs">
            <Lock aria-hidden className="size-4 mt-0.5 shrink-0 text-primary" />
            <span>
              <span className="font-medium text-primary">
                الشهر {snap.status === "paid" ? "مدفوع" : "معتمد"} — الأرقام
                مثبتة من مسيّر الرواتب.
              </span>{" "}
              لا تتغيّر بتعديلٍ لاحق على الراتب أو الجدول أو إعدادات الحضور.
              الجدول أدناه تفصيلٌ للاطّلاع.
            </span>
          </div>
          <div className="grid grid-cols-2 md:grid-cols-5 gap-1.5 text-2xs">
            {[
              { l: "الأجر الإجمالي", v: snap.gross },
              { l: "العمل الإضافي (أوفر تايم)", v: snap.overtime },
              { l: "العمولة", v: snap.commission },
              { l: "الاستقطاعات", v: snap.deductions },
              { l: "الصافي المصروف", v: snap.net, strong: true },
            ].map((x) => (
              <div key={x.l} className="rounded border bg-background p-1.5">
                <div className="text-muted-foreground">{x.l}</div>
                <div
                  className={`tabular-nums ${x.strong ? "font-bold" : ""}`}
                  dir="ltr"
                >
                  {iqd(x.v)}
                </div>
              </div>
            ))}
          </div>
          {Number(d.liveAmountDue) !== totalDue && (
            <div className="text-2xs text-muted-foreground">
              الاشتقاق ببيانات اليوم يُعطي{" "}
              <bdi dir="ltr" className="tabular-nums">
                {iqd(d.liveAmountDue)}
              </bdi>{" "}
              د.ع — الفرق أثرُ ما تغيّر بعد الاعتماد (ترقيةٌ أو تصحيحُ بصمة أو
              تبديلُ جدول)، <b>ولا يُصرف</b>.
            </div>
          )}
        </div>
      )}
      {showAdvances && (
        <div className="rounded-md border border-[var(--sem-neg)]/35 bg-[var(--sem-neg-bg)]/50 p-2.5 space-y-2 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 font-bold text-[var(--sem-neg)]">
              <HandCoins aria-hidden className="size-4 shrink-0" />
              السلف والاستقطاعات للشهر ({d.period})
            </span>
            <div className="flex flex-wrap items-center gap-3">
              <span>
                الإجمالي:{" "}
                <bdi dir="ltr" className="font-bold tabular-nums text-[var(--sem-neg)]">
                  −{iqd(advancesTotal)} د.ع
                </bdi>
              </span>
              <span>
                {snap ? "الصافي المصروف:" : "الصافي المتوقع بعد السلف:"}{" "}
                <bdi dir="ltr" className="font-extrabold tabular-nums text-foreground">
                  {iqd(estimatedNetAfterAdvances)} د.ع
                </bdi>
              </span>
            </div>
          </div>
          {advances!.lines.length > 0 && (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5">
              {advances!.lines.map((line, idx) => (
                <div
                  key={line.id ?? line.voucherNumber ?? idx}
                  className="flex items-center justify-between gap-2 rounded border bg-background px-2 py-1 text-2xs"
                >
                  <div className="min-w-0 truncate">
                    <span className="font-mono font-semibold" dir="ltr">
                      {line.voucherNumber || (line.id != null ? `ADV-${line.id}` : "سلفة")}
                    </span>
                    {line.note && (
                      <span className="ms-1.5 text-muted-foreground">— {line.note}</span>
                    )}
                  </div>
                  <bdi dir="ltr" className="tabular-nums font-bold text-[var(--sem-neg)] shrink-0">
                    −{iqd(
                      snap
                        ? (line.deductedInRun ?? line.deducted ?? line.dueAmount ?? line.amount ?? 0)
                        : (line.dueAmount ?? line.deducted ?? line.deductedInRun ?? line.amount ?? 0),
                    )} د.ع
                  </bdi>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
      {d.employee.attendanceExempt && (
        <p className="text-xs rounded-md border border-[var(--sem-warn)]/40 bg-[var(--sem-warn-bg)] p-2 leading-relaxed">
          <span className="font-medium text-[var(--sem-warn)]">
            راتب ثابت — لا يخضع للحضور.
          </span>{" "}
          يُصرف راتبه ومخصّصاته كاملةً بلا احتساب ساعات. الجدول أدناه للاطّلاع
          فقط ولا يؤثّر في مسيّره.
        </p>
      )}
      {!d.attendancePayEnabled && !d.employee.attendanceExempt && (
        <p className="text-xs text-muted-foreground rounded-md border p-2">
          الأجر بالحضور غير مفعَّل — الكشف يعرض الساعات والأسعار للمراجعة، لكنّ
          المسيّر ما زال يحتسب الراتب الثابت.
        </p>
      )}
      {d.totals.openDays > 0 && (
        <div className="flex items-start gap-2 rounded-md border border-[var(--sem-neg)]/40 bg-[var(--sem-neg-bg)] p-2.5 text-xs">
          <TriangleAlert
            aria-hidden
            className="size-4 mt-0.5 shrink-0 text-[var(--sem-neg)]"
          />
          <span>
            <span className="font-medium text-[var(--sem-neg)]">
              {d.totals.openDays} يوم ببصمة دخولٍ بلا انصراف
            </span>{" "}
            — ساعاتها مجهولةٌ لا صفر، ولذلك تُعرَض «بصمة انصراف ناقصة» لا
            «غياب». صحّحها من زرّ «تصحيح» في صفّها؛{" "}
            <span className="font-medium">
              توليد مسيّر هذا الشهر متوقّف حتى تُحسم
            </span>{" "}
            كي لا يُخصَم أجر يومٍ كامل بلا وجه.
          </span>
        </div>
      )}
      {d.totals.reviewDays > 0 && (
        <div className="flex items-start gap-2 rounded-md border border-[var(--sem-warn)]/40 bg-[var(--sem-warn-bg)] p-2.5 text-xs">
          <TriangleAlert
            aria-hidden
            className="size-4 mt-0.5 shrink-0 text-[var(--sem-warn)]"
          />
          <span>
            <span className="font-medium text-[var(--sem-warn)]">
              {d.totals.reviewDays} يوم يحتاج مراجعة
            </span>{" "}
            — بصمةُ خروجٍ ناقصة (أو عودةٌ لفترة ثانية بلا انصراف) أو ساعاتٌ
            تجاوزت السقف المعقول. اضغط «تصحيح» أمام اليوم لمراجعته وحسمه.
          </span>
        </div>
      )}

      <div className="grid grid-cols-2 md:grid-cols-4 gap-2 text-sm">
        {[
          {
            l: d.totals.isPartialMonth
              ? "ساعات الدوام المطلوبة حتى اليوم"
              : "ساعات الدوام المطلوبة",
            sub: d.totals.isPartialMonth
              ? `من أصل ${d.totals.scheduledHours} س للشهر`
              : "حسب جدول الموظف للشهر",
            num: d.totals.isPartialMonth
              ? (d.totals.scheduledHoursToDate ?? d.totals.scheduledHours)
              : d.totals.scheduledHours,
            unit: "س",
          },
          {
            l: "الساعات المدفوعة المستحقّة",
            sub: "الداخلة في أجر الدوام الأساس",
            num: d.totals.payableHours,
            unit: "س",
          },
          {
            l: "الساعات الإضافية (أوفر تايم)",
            sub: "ما زاد عن المطلوب اليومي",
            num: d.totals.overtimeHours,
            unit: "س",
          },
          {
            l: "أيام الغياب",
            sub: "أيام عمل بلا حضور أو إجازة",
            num: String(d.totals.absentDays),
            unit: "يوم",
          },
        ].map((x) => (
          <div key={x.l} className="rounded-md border p-2.5 bg-muted/15">
            <div className="text-xs font-medium text-foreground">{x.l}</div>
            <div className="text-2xs text-muted-foreground mb-1">
              {x.sub}
            </div>
            <div className="font-bold text-base">
              <bdi dir="ltr" className="tabular-nums">
                {x.num}
              </bdi>{" "}
              <span className="text-sm font-semibold">{x.unit}</span>
            </div>
          </div>
        ))}
      </div>

      {/* دليل مبسّط يوضّح المصطلحات والدوام المجزّأ والاستراحة/الزمنية */}
      <div className="rounded-md border bg-muted/20 px-3 py-2 text-2xs text-muted-foreground flex flex-wrap items-center gap-x-4 gap-y-1">
        <span className="inline-flex items-center gap-1 font-medium text-foreground">
          <Info aria-hidden className="size-3.5 text-primary" />
          توضيح الأعمدة:
        </span>
        <span>
          <b className="text-foreground">المطلوب:</b> ساعات اليوم في جدول الموظف
        </span>
        <span>
          <b className="text-foreground">صافي العمل:</b> ساعات الدوام الأساس بعد
          طرح أي استراحة/زمنية
        </span>
        <span>
          <b className="text-foreground">إضافي:</b> ما زاد عن المطلوب اليومي
        </span>
        <span>
          <b className="text-foreground">دوام فترتين (استراحة/زمنية):</b> عند
          الخروج والعودة في نفس اليوم تُجمع فترات العمل الفعلي وتُطرح الاستراحة
          تلقائياً
        </span>
      </div>
    </>
  );
}
