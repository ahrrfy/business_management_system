import { ACTION_LABELS } from "@shared/actionLabels";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { iqd } from "@/lib/hr/ui";
import { trpc } from "@/lib/trpc";
import { AlertTriangle, CheckCircle2, RefreshCcw } from "lucide-react";
import { Link } from "wouter";

interface PayrollPreflightBannerProps {
  period: string;
  enabled?: boolean;
  mode: "generate" | "draft";
  onResolved?: () => Promise<void> | void;
  confirmedZeroAttendanceEmployeeIds?: number[];
  onToggleZeroAttendanceEmployee?: (employeeId: number, checked: boolean) => void;
}

export function PayrollPreflightBanner({
  period,
  enabled = true,
  mode,
  onResolved,
  confirmedZeroAttendanceEmployeeIds,
  onToggleZeroAttendanceEmployee,
}: PayrollPreflightBannerProps) {
  const validPeriod = Boolean(period && /^\d{4}-\d{2}$/.test(period));
  const preflightQ = trpc.payroll.preflightReadiness.useQuery(
    { period },
    { enabled: enabled && validPeriod },
  );

  if (!enabled || !validPeriod) return null;

  if (preflightQ.isLoading) {
    return (
      <div
        role="status"
        className="flex items-center gap-2 rounded-md border border-muted p-2.5 text-xs text-muted-foreground"
      >
        <span>جارٍ فحص جاهزية السلف والطلبات المعلقة لشهر {period}…</span>
      </div>
    );
  }

  if (preflightQ.isError) {
    return (
      <div
        role="alert"
        className="flex items-center justify-between gap-2 rounded-md border border-destructive/30 bg-destructive/5 p-2.5 text-xs text-destructive"
      >
        <span className="flex items-center gap-1.5">
          <AlertTriangle className="size-4 shrink-0" aria-hidden />
          تعذّر فحص جاهزية السلف لشهر {period}؛ لا يمكن افتراض خلوّه من سلف معلّقة.
        </span>
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="h-6 px-2 text-xs"
          onClick={() => void preflightQ.refetch()}
        >
          <RefreshCcw className="size-3" aria-hidden /> {ACTION_LABELS.retry}
        </Button>
      </div>
    );
  }

  const data = preflightQ.data;
  if (!data) return null;

  const terminatedInDraft = data.terminatedInDraftEmployees ?? [];
  const hasLoans = data.pendingLoanRequests.length > 0;
  const hasReceipts = data.pendingAdvanceReceipts.length > 0;
  const hasTerminations = data.pendingTerminations.length > 0;
  const hasTerminatedInDraft = terminatedInDraft.length > 0;
  const hasZeroExempt = data.zeroAttendanceExemptEmployees.length > 0;
  const hasAnyWarning =
    hasLoans ||
    hasReceipts ||
    hasTerminations ||
    hasTerminatedInDraft ||
    hasZeroExempt;
  const confirmedSet = new Set(confirmedZeroAttendanceEmployeeIds ?? []);

  if (!hasAnyWarning) {
    if (mode === "draft") return null;
    return (
      <div className="flex items-center gap-2 rounded-md border border-emerald-500/30 bg-emerald-500/5 p-2.5 text-xs text-emerald-800 dark:text-emerald-300">
        <CheckCircle2
          className="size-4 shrink-0 text-emerald-600"
          aria-hidden
        />
        <span>لا توجد طلبات أو سندات سلف معلّقة غير مصروفة لشهر {period}.</span>
      </div>
    );
  }

  return (
    <Card
      role="region"
      aria-label="فحص ما قبل مسيّر الرواتب"
      className="border-[var(--sem-warn)]/40 bg-[var(--sem-warn-bg)]"
    >
      <CardContent className="p-3 space-y-2 text-xs">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 font-medium text-[var(--sem-warn)]">
            <AlertTriangle className="size-4 shrink-0" aria-hidden />
            <span>
              تنبيه ما قبل اعتماد مسيّر {period}: توجد عناصر معلّقة تستوجب الحسم
            </span>
          </div>
          <div className="flex items-center gap-2">
            {onResolved && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-6 px-2 text-xs"
                onClick={async () => {
                  await preflightQ.refetch();
                  await onResolved();
                }}
              >
                <RefreshCcw className="size-3" aria-hidden /> تحديث الفحص
              </Button>
            )}
            {(hasLoans || hasReceipts) && (
              <Link
                href="/hr?tab=advances"
                className="whitespace-nowrap font-medium text-primary hover:underline"
              >
                صرف أو إلغاء الطلب
              </Link>
            )}
            {hasTerminations && (
              <Link
                href="/hr?tab=promotions&sub=terminations"
                className="whitespace-nowrap font-medium text-primary hover:underline"
              >
                مراجعة إنهاءات الخدمة
              </Link>
            )}
            <Link
              href={`/hr?tab=remediation&period=${encodeURIComponent(period)}`}
              className="whitespace-nowrap font-medium text-primary hover:underline"
            >
              المعالجة التصحيحية
            </Link>
          </div>
        </div>

        {hasLoans && (
          <div className="space-y-1">
            <div className="font-medium">
              طلبات سلف غير مصروفة ({data.pendingLoanRequests.length}):
            </div>
            <ul className="space-y-1 pr-5 list-disc text-[11px]">
              {data.pendingLoanRequests.map((loan) => (
                <li
                  key={loan.requestId}
                  className="flex flex-wrap items-center justify-between gap-2"
                >
                  <span>
                    <b>{loan.employeeName}</b> —{" "}
                    <span dir="ltr" className="tabular-nums">
                      {iqd(loan.amount)}
                    </span>{" "}
                    د.ع (
                    {loan.status === "APPROVED"
                      ? "معتمدة ولم تُصرف"
                      : "بانتظار الاعتماد"}
                    )
                  </span>
                  <Link
                    href={`/hr/employees/${loan.employeeId}`}
                    className="text-primary underline underline-offset-2"
                  >
                    ملف الموظف
                  </Link>
                </li>
              ))}
            </ul>
          </div>
        )}

        {hasReceipts && (
          <div className="space-y-1">
            <div className="font-medium">
              سندات صرف سلف معلّقة بانتظار اعتماد المالك (
              {data.pendingAdvanceReceipts.length}):
            </div>
            <ul className="space-y-1 pr-5 list-disc text-[11px]">
              {data.pendingAdvanceReceipts.map((r) => (
                <li
                  key={r.receiptId}
                  className="flex flex-wrap items-center justify-between gap-2"
                >
                  <span>
                    {r.employeeName ?? "موظف"} — سند{" "}
                    <span dir="ltr" className="tabular-nums">
                      {r.voucherNumber ?? r.referenceNumber ?? `#${r.receiptId}`}
                    </span>{" "}
                    (
                    <span dir="ltr" className="tabular-nums">
                      {iqd(r.amount)}
                    </span>{" "}
                    د.ع)
                  </span>
                  <Link
                    href="/vouchers"
                    className="text-primary underline underline-offset-2"
                  >
                    اعتماد السند
                  </Link>
                </li>
              ))}
            </ul>
          </div>
        )}

        {hasTerminations && (
          <div className="space-y-1">
            <div className="font-medium">
              إجراءات إنهاء خدمة معلّقة ({data.pendingTerminations.length}):
            </div>
            <ul className="space-y-1 pr-5 list-disc text-[11px]">
              {data.pendingTerminations.map((t) => (
                <li
                  key={t.terminationId}
                  className="flex flex-wrap items-center justify-between gap-2"
                >
                  <span>
                    <b>{t.employeeName}</b> — آخر يوم عمل{" "}
                    <span dir="ltr" className="tabular-nums">
                      {t.lastDay}
                    </span>
                  </span>
                  <span className="flex items-center gap-2">
                    <Link
                      href={`/hr?tab=promotions&sub=terminations&employee=${t.employeeId}`}
                      className="text-primary underline underline-offset-2"
                    >
                      استكمال إنهاء الخدمة
                    </Link>
                    <Link
                      href={`/hr/employees/${t.employeeId}`}
                      className="text-primary underline underline-offset-2"
                    >
                      ملف الموظف
                    </Link>
                  </span>
                </li>
              ))}
            </ul>
          </div>
        )}

        {hasTerminatedInDraft && (
          <div className="space-y-1">
            <div className="font-medium text-destructive">
              موظفون منتهية خدمتهم داخل مسوّدة المسير ({terminatedInDraft.length}):
            </div>
            <div className="text-[11px] text-muted-foreground">
              أُنهيت خدمة الموظفين التاليين قبل هذا الشهر بعد توليد المسوّدة — احذف المسوّدة وأعد توليد المسيّر لاستبعادهم قبل الاعتماد:
            </div>
            <ul className="space-y-1 pr-5 list-disc text-[11px]">
              {terminatedInDraft.map((e) => (
                <li
                  key={e.employeeId}
                  className="flex flex-wrap items-center justify-between gap-2"
                >
                  <span>
                    <b>{e.employeeName}</b>
                    {e.terminationDate ? (
                      <>
                        {" "}
                        — تاريخ الإنهاء{" "}
                        <span dir="ltr" className="tabular-nums">
                          {e.terminationDate}
                        </span>
                      </>
                    ) : (
                      " — منتهي الخدمة"
                    )}
                  </span>
                  <Link
                    href={`/hr/employees/${e.employeeId}`}
                    className="text-primary underline underline-offset-2"
                  >
                    ملف الموظف
                  </Link>
                </li>
              ))}
            </ul>
          </div>
        )}

        {hasZeroExempt && (
          <div className="space-y-1.5">
            <div className="font-medium">
              موظفو راتب ثابت بصفر حضور ({data.zeroAttendanceExemptEmployees.length}):
            </div>
            <ul className="space-y-1.5 pr-5 list-disc text-[11px]">
              {data.zeroAttendanceExemptEmployees.map((e) => {
                const checkboxId = `zero-exempt-confirm-${e.employeeId}`;
                return (
                  <li key={e.employeeId} className="space-y-1">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span>
                        <b>{e.employeeName}</b> — غياب {e.absentDays} يوم (
                        <span dir="ltr" className="tabular-nums">
                          {e.scheduledHours}
                        </span>{" "}
                        ساعة مجدولة)
                      </span>
                      <span className="flex items-center gap-2">
                        <Link
                          href={`/hr/employees/${e.employeeId}`}
                          className="text-primary underline underline-offset-2"
                        >
                          ملف الموظف
                        </Link>
                        <Link
                          href={`/hr?tab=promotions&sub=terminations&employee=${e.employeeId}`}
                          className="text-primary underline underline-offset-2"
                        >
                          إنهاء الخدمة
                        </Link>
                      </span>
                    </div>
                    {mode === "draft" && onToggleZeroAttendanceEmployee && (
                      <div className="flex items-center gap-2">
                        <Checkbox
                          id={checkboxId}
                          checked={confirmedSet.has(e.employeeId)}
                          onCheckedChange={(checked) =>
                            onToggleZeroAttendanceEmployee(e.employeeId, checked === true)
                          }
                        />
                        <label htmlFor={checkboxId} className="cursor-pointer select-none">
                          تأكيد بقاء الموظف على رأس العمل رغم غياب البصمات
                        </label>
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
