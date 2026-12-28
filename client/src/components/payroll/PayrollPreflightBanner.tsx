import { useMemo, useState } from "react";
import { ACTION_LABELS } from "@shared/actionLabels";
import type { PayrollPreflightPendingTermination } from "@shared/hr";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { iqd } from "@/lib/hr/ui";
import { trpc } from "@/lib/trpc";
import { AlertTriangle, CheckCircle2, ChevronDown, ChevronUp, RefreshCcw } from "lucide-react";
import { Link } from "wouter";

interface PayrollPreflightBannerProps {
  period: string;
  enabled?: boolean;
  mode: "generate" | "draft";
  onResolved?: () => Promise<void> | void;
  /** Kept optional for backward compatibility; biometric-exempt employees are never blocked or warned (decision A2). */
  confirmedZeroAttendanceEmployeeIds?: number[];
  onToggleZeroAttendanceEmployee?: (employeeId: number, checked: boolean) => void;
}

export function PayrollPreflightBanner({
  period,
  enabled = true,
  mode,
  onResolved,
}: PayrollPreflightBannerProps) {
  const validPeriod = Boolean(period && /^\d{4}-\d{2}$/.test(period));
  const [termsExpanded, setTermsExpanded] = useState(true);
  const preflightQ = trpc.payroll.preflightReadiness.useQuery(
    { period },
    { enabled: enabled && validPeriod },
  );

  const groupedPendingTerminations = useMemo(() => {
    const raw = preflightQ.data?.pendingTerminations ?? [];
    const byEmp = new Map<
      number,
      {
        employeeId: number;
        employeeName: string;
        items: PayrollPreflightPendingTermination[];
        lastDays: string[];
      }
    >();
    for (const t of raw) {
      const existing = byEmp.get(t.employeeId);
      if (existing) {
        existing.items.push(t);
        if (!existing.lastDays.includes(t.lastDay)) {
          existing.lastDays.push(t.lastDay);
        }
      } else {
        byEmp.set(t.employeeId, {
          employeeId: t.employeeId,
          employeeName: t.employeeName,
          items: [t],
          lastDays: [t.lastDay],
        });
      }
    }
    return Array.from(byEmp.values());
  }, [preflightQ.data?.pendingTerminations]);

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
  const hasAnyWarning =
    hasLoans ||
    hasReceipts ||
    hasTerminations ||
    hasTerminatedInDraft;

  if (!hasAnyWarning) {
    if (mode === "draft") return null;
    return (
      <div className="flex items-center gap-2 rounded-md border border-[var(--sem-pos)]/35 bg-[var(--sem-pos-bg)] p-2.5 text-xs text-[var(--sem-pos)]">
        <CheckCircle2
          className="size-4 shrink-0 text-[var(--sem-pos)]"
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
            <ul className="space-y-1 pr-5 list-disc text-2xs max-h-40 overflow-y-auto">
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
            <ul className="space-y-1 pr-5 list-disc text-2xs max-h-40 overflow-y-auto">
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
            <div className="flex items-center justify-between gap-2">
              <div className="font-medium">
                إجراءات إنهاء خدمة معلّقة ({data.pendingTerminations.length}
                {groupedPendingTerminations.length !== data.pendingTerminations.length
                  ? ` — ${groupedPendingTerminations.length} موظف`
                  : ""}
                ):
              </div>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className="h-6 px-1.5 text-2xs"
                onClick={() => setTermsExpanded((prev) => !prev)}
                aria-expanded={termsExpanded}
              >
                {termsExpanded ? (
                  <>
                    <ChevronUp className="size-3" aria-hidden /> إخفاء القائمة
                  </>
                ) : (
                  <>
                    <ChevronDown className="size-3" aria-hidden /> عرض القائمة
                  </>
                )}
              </Button>
            </div>
            {termsExpanded && (
              <ul className="space-y-1 pr-5 list-disc text-2xs max-h-48 overflow-y-auto">
                {groupedPendingTerminations.map((g) => (
                  <li
                    key={g.employeeId}
                    className="flex flex-wrap items-center justify-between gap-2"
                  >
                    <span>
                      <b>{g.employeeName}</b>
                      {g.items.length > 1 && (
                        <span className="ms-1.5 inline-flex rounded-full bg-destructive/15 px-1.5 py-0.5 text-2xs font-semibold text-destructive">
                          {g.items.length} طلبات مكررة
                        </span>
                      )}{" "}
                      — آخر يوم عمل{" "}
                      <span dir="ltr" className="tabular-nums">
                        {g.lastDays.join("، ")}
                      </span>
                    </span>
                    <span className="flex items-center gap-2">
                      <Link
                        href={`/hr?tab=promotions&sub=terminations&employee=${g.employeeId}`}
                        className="text-primary underline underline-offset-2"
                      >
                        استكمال إنهاء الخدمة
                      </Link>
                      <Link
                        href={`/hr/employees/${g.employeeId}`}
                        className="text-primary underline underline-offset-2"
                      >
                        ملف الموظف
                      </Link>
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}

        {hasTerminatedInDraft && (
          <div className="space-y-1">
            <div className="font-medium text-destructive">
              موظفون منتهية خدمتهم داخل مسوّدة المسير ({terminatedInDraft.length}):
            </div>
            <div className="text-2xs text-muted-foreground">
              أُنهيت خدمة الموظفين التاليين قبل هذا الشهر بعد توليد المسوّدة — احذف المسوّدة وأعد توليد المسيّر لاستبعادهم قبل الاعتماد:
            </div>
            <ul className="space-y-1 pr-5 list-disc text-2xs max-h-40 overflow-y-auto">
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
      </CardContent>
    </Card>
  );
}
