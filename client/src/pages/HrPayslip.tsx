import { useParams } from "wouter";
import { AlertCircle, CheckCircle2, Clock, FileText, Printer } from "lucide-react";
import { ACTION_LABELS } from "@shared/actionLabels";
import { PageHeader } from "@/components/PageHeader";
import { PayslipDocument } from "@/components/payroll/PayslipDocument";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { D } from "@/lib/money";
import { normalizeToPayslipDto } from "@/lib/payrollPayslipBreakdown";
import { printPayslip, printPayslipThermal } from "@/lib/printing/printPayslip";
import { notify, errMsg } from "@/lib/notify";
import { trpc } from "@/lib/trpc";

export default function HrPayslip() {
  const { runId } = useParams<{ runId: string }>();
  const idNum = Number(runId);

  const q = trpc.payroll.myPayslip.useQuery(
    { runId: idNum },
    { enabled: Number.isInteger(idNum) && idNum > 0 },
  );

  if (q.isLoading) {
    return (
      <div className="container max-w-4xl py-8 space-y-4">
        <div className="p-8 text-center text-sm text-muted-foreground animate-pulse">
          {ACTION_LABELS.loading}
        </div>
      </div>
    );
  }

  if (q.isError || !q.data) {
    return (
      <div className="container max-w-4xl py-8 space-y-4">
        <Card className="border-destructive/30">
          <CardContent className="p-6 text-center space-y-3">
            <AlertCircle className="w-10 h-10 text-destructive mx-auto" />
            <h2 className="text-base font-semibold">تعذّر عرض قسيمة الراتب</h2>
            <p className="text-xs text-muted-foreground max-w-md mx-auto">
              {q.error
                ? errMsg(q.error)
                : "لا توجد قسيمة راتب مطابقة لهذا المعرّف أو ليس لديك صلاحية للاطلاع عليها."}
            </p>
          </CardContent>
        </Card>
      </div>
    );
  }

  const dto = normalizeToPayslipDto(q.data);
  const netMatches = D(dto.grossEarnedTotal)
    .minus(D(dto.totalDeductionsAndAdvances))
    .eq(D(dto.accountingNet));
  const isSettledOrPaid =
    dto.statusKey === "paid" || dto.statusKey === "settled_zero_net";

  const handlePrint = () => {
    const ok = printPayslip(dto);
    if (!ok) notify.err("تعذّر فتح نافذة الطباعة — تحقّق من مانع النوافذ المنبثقة");
  };
  const handlePrintThermal = () => {
    void printPayslipThermal(dto)
      .then((res) => {
        if (!res.ok) notify.err("تعذّر الطباعة الحرارية — تحقّق من الطابعة أو مانع النوافذ المنبثقة");
      })
      .catch((err) => notify.err(err));
  };

  return (
    <div className="container max-w-4xl py-6 space-y-2.5">
      <PageHeader
        title={
          <div className="flex items-center gap-2 flex-wrap">
            <span>قسيمة الراتب الإلكترونية</span>
            <span
              className={`inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-xs font-medium ${
                isSettledOrPaid
                  ? "badge-status-active"
                  : dto.statusKey === "cancelled" || dto.statusKey === "reversed"
                    ? "badge-status-cancelled"
                    : dto.statusKey === "approved"
                      ? "bg-primary/10 text-primary"
                      : "badge-status-pending"
              }`}
            >
              {isSettledOrPaid ? (
                <CheckCircle2 className="h-3 w-3" />
              ) : (
                <Clock className="h-3 w-3" />
              )}
              {dto.statusLabel}
            </span>
          </div>
        }
        icon={<FileText className="h-5 w-5 text-primary" />}
        description={`كشف استحقاق واقتطاعات الأجر الشهري للفترة ${dto.period}`}
        backHref="/account"
        backLabel="رجوع لحسابي"
        actions={
          <div className="flex items-center gap-2">
            <Button type="button" variant="outline" onClick={handlePrintThermal} className="gap-1.5">
              <Printer aria-hidden className="h-4 w-4" />
              إيصال 80مم
            </Button>
            <Button type="button" onClick={handlePrint} className="gap-1.5">
              <Printer aria-hidden className="h-4 w-4" />
              طباعة كشف الراتب A4
            </Button>
          </div>
        }
      />

      {!netMatches && (
        <p className="text-xs text-destructive" role="alert">
          الصافي المحفوظ لا يطابق معادلة القسيمة. راجع قسم الموارد البشرية قبل الاعتماد على الكشف.
        </p>
      )}

      <PayslipDocument dto={dto} />
    </div>
  );
}
