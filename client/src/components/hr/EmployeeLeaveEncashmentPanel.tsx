import { useState } from "react";
import { Banknote, RotateCcw } from "lucide-react";
import { ACTION_LABELS } from "@shared/actionLabels";
import { paymentMethodProse } from "@shared/terms";
import { ScrollTableShell } from "@/components/table/ScrollTableShell";
import { Button } from "@/components/ui/button";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { confirm } from "@/lib/confirm";
import { iqd } from "@/lib/hr/ui";
import { D } from "@/lib/money";
import { notify } from "@/lib/notify";
import { trpc, type RouterOutputs } from "@/lib/trpc";
import { LeaveEncashmentExecuteDialog } from "./LeaveEncashmentExecuteDialog";

type LeaveEncashmentRow =
  RouterOutputs["hrEnterprise"]["leaveEncashment"]["list"][number];

function encashmentStatusText(status: string): string {
  if (status === "PAID") return "مصروف";
  if (status === "CANCELLED") return "ملغى — استُعيد الرصيد";
  return "معتمد لمسيّر الرواتب";
}

function encashmentChannelText(row: LeaveEncashmentRow): string {
  if (row.disbursementType === "PAYROLL_ADDITION") {
    return row.payrollPeriod
      ? `إضافة لمسيّر ${row.payrollPeriod}`
      : "إضافة لمسيّر الرواتب";
  }
  if (
    row.paymentMethod === "CASH" ||
    row.paymentMethod === "CARD" ||
    row.paymentMethod === "TRANSFER" ||
    row.paymentMethod === "WALLET"
  ) {
    return `صرف مباشر (${paymentMethodProse(row.paymentMethod)})`;
  }
  return "صرف مباشر";
}

export function EmployeeLeaveEncashmentPanel({
  employeeId,
  branchId,
  basicSalary,
  allowances,
  annualLeaveBalance,
  isOwner,
  can,
}: {
  employeeId: number;
  branchId?: number | null;
  basicSalary?: string | number | null;
  allowances?: string | number | null;
  annualLeaveBalance?: string | number | null;
  isOwner: boolean;
  can: (path: string) => boolean;
}) {
  const utils = trpc.useUtils();
  const [openExecute, setOpenExecute] = useState(false);

  const previewQ = trpc.hrEnterprise.leaveEncashment.preview.useQuery(
    { employeeId },
    { enabled: can("hrEnterprise.leaveEncashment.preview") },
  );
  const listQ = trpc.hrEnterprise.leaveEncashment.list.useQuery(
    { employeeId },
    { enabled: can("hrEnterprise.leaveEncashment.list") },
  );

  const unusedDays = Math.max(
    0,
    Math.floor(Number(previewQ.data?.unusedDays ?? annualLeaveBalance ?? 0)),
  );
  const dailyWage = D(previewQ.data?.dailyWage ?? 0);

  const refreshAll = async () => {
    await Promise.all([
      utils.hrEnterprise.leaveEncashment.preview.invalidate({ employeeId }),
      utils.hrEnterprise.leaveEncashment.list.invalidate({ employeeId }),
      utils.employees.get.invalidate({ id: employeeId }),
      utils.employees.list.invalidate(),
      utils.payroll?.list?.invalidate?.(),
      utils.payroll?.get?.invalidate?.(),
      utils.payroll?.preflightReadiness?.invalidate?.(),
    ]);
  };

  const cancelMut = trpc.hrEnterprise.leaveEncashment.cancel.useMutation({
    onSuccess: async () => {
      notify.ok("تم إلغاء تعويض الإجازات واستعادة رصيد الإجازات السنوية");
      await refreshAll();
    },
    onError: (err) => notify.err(err),
  });

  return (
    <div className="space-y-4">
      <div className="p-4 rounded-md border border-border bg-muted/30 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <div className="font-semibold text-sm">
              حساب وصرف بدل الإجازات السنوية المستحقة (المادة 77)
            </div>
            <p className="text-xs text-muted-foreground leading-relaxed mt-0.5">
              يُحتسب الأجر اليومي على أساس أجر الموظف الشهري مقسوماً على 30 (أو
              ساعات اليوم المجدولة × أجر الساعة للساعيين)، مع تخفيض فوري لرصيد
              الإجازات السنوية عند التنفيذ.
            </p>
          </div>
          <Button
            size="sm"
            className="gap-1.5"
            disabled={
              !can("hrEnterprise.leaveEncashment.execute") ||
              unusedDays <= 0 ||
              !dailyWage.gt(0)
            }
            onClick={() => setOpenExecute(true)}
          >
            <Banknote aria-hidden className="h-3.5 w-3.5" />
            صرف تعويض إجازات
          </Button>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-4 gap-3 pt-1">
          <div className="p-3 rounded border bg-background text-center">
            <div className="text-xs text-muted-foreground">
              الأجر المرجعي المسجّل
            </div>
            <div className="text-sm font-bold tabular-nums mt-1" dir="ltr">
              {iqd(D(basicSalary ?? 0).plus(D(allowances ?? 0)).toFixed(2))}
            </div>
          </div>

          <div className="p-3 rounded border bg-background text-center">
            <div className="text-xs text-muted-foreground">
              معدل الأجر اليومي الفعلي
            </div>
            <div
              className="text-sm font-bold tabular-nums mt-1 text-primary"
              dir="ltr"
            >
              {iqd(previewQ.data?.dailyWage ?? 0)}
            </div>
          </div>

          <div className="p-3 rounded border bg-background text-center">
            <div className="text-xs text-muted-foreground">
              رصيد الإجازات القابل للتعويض
            </div>
            <div className="text-sm font-bold tabular-nums mt-1">
              {unusedDays} يوم
            </div>
          </div>

          <div className="p-3 rounded border bg-background text-center border-primary/40">
            <div className="text-xs text-muted-foreground">
              إجمالي التعويض المستحق
            </div>
            <div
              className="text-base font-bold tabular-nums mt-1 text-primary"
              dir="ltr"
            >
              {iqd(previewQ.data?.encashmentAmount ?? 0)}
            </div>
          </div>
        </div>
      </div>

      {listQ.isLoading ? (
        <div className="p-6 text-center text-xs text-muted-foreground">
          {ACTION_LABELS.loading}
        </div>
      ) : !listQ.data || listQ.data.length === 0 ? (
        <div className="p-6 text-center text-xs text-muted-foreground">
          لا توجد عمليات تعويض إجازات منفّذة لهذا الموظف.
        </div>
      ) : (
        <ScrollTableShell>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>الأيام</TableHead>
                <TableHead>معدل اليوم</TableHead>
                <TableHead>المبلغ</TableHead>
                <TableHead>قناة التنفيذ</TableHead>
                <TableHead>السبب</TableHead>
                <TableHead>الحالة</TableHead>
                <TableHead className="w-28">إجراء</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {listQ.data.map((row) => (
                <TableRow key={row.id}>
                  <TableCell className="text-xs tabular-nums">
                    {row.days} يوم
                  </TableCell>
                  <TableCell dir="ltr" className="text-start tabular-nums text-xs">
                    {iqd(row.dailyWage)}
                  </TableCell>
                  <TableCell
                    dir="ltr"
                    className="text-start tabular-nums font-medium text-xs"
                  >
                    {iqd(row.amount)}
                  </TableCell>
                  <TableCell className="text-xs">
                    {encashmentChannelText(row)}
                  </TableCell>
                  <TableCell className="text-xs text-muted-foreground max-w-[180px] truncate">
                    {row.userReason || "—"}
                  </TableCell>
                  <TableCell className="text-xs">
                    {encashmentStatusText(row.status)}
                  </TableCell>
                  <TableCell>
                    {row.canCancel && (
                      <Button
                        variant="ghost"
                        size="sm"
                        className="h-7 gap-1 text-xs text-destructive"
                        disabled={
                          !can("hrEnterprise.leaveEncashment.cancel") ||
                          cancelMut.isPending
                        }
                        onClick={async () => {
                          const ok = await confirm({
                            variant: "danger",
                            title: "إلغاء تعويض الإجازات",
                            description: `سيُلغى تعويض (${row.days} يوم) غير المسوّى ويُعاد الرصيد إلى بطاقة الموظف.`,
                            confirmText: "إلغاء واستعادة الرصيد",
                          });
                          if (!ok) return;
                          cancelMut.mutate({
                            id: row.id,
                            reason: "أُلغي قبل اعتماد مسيّر الرواتب",
                          });
                        }}
                      >
                        <RotateCcw aria-hidden className="h-3 w-3" />
                        إلغاء
                      </Button>
                    )}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </ScrollTableShell>
      )}

      <LeaveEncashmentExecuteDialog
        open={openExecute}
        employeeId={employeeId}
        branchId={branchId}
        unusedDays={unusedDays}
        dailyWageStr={previewQ.data?.dailyWage ?? 0}
        isOwner={isOwner}
        can={can}
        onClose={() => setOpenExecute(false)}
        onCompleted={refreshAll}
      />
    </div>
  );
}
