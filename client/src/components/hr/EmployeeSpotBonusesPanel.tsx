import { useState } from "react";
import { Plus, Printer, Receipt, RotateCcw } from "lucide-react";
import { printHrDecisionNotice, printHrDecisionThermal } from "@/lib/printing/printHrDecisionAndPayrollSheet";
import { useSafeHrVoucherPrinter } from "@/lib/printing/triggerHrVoucherPrint";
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
import { fmtDate, toDate, type DateInput } from "@/lib/date";
import { fmt } from "@/lib/money";
import { notify } from "@/lib/notify";
import { trpc, type RouterOutputs } from "@/lib/trpc";
import { SpotBonusGrantAndPayDialog } from "./SpotBonusGrantAndPayDialog";
import { SpotBonusReturnDialog } from "./SpotBonusReturnDialog";

type SpotBonusRow = RouterOutputs["hrEnterprise"]["spotBonuses"]["list"][number];

function iqd(v: string | number | null | undefined): string {
  return fmt(v ?? 0);
}

const BONUS_STATUS_LABELS: Record<string, string> = {
  DRAFT: "مسودة",
  APPROVED: "معتمدة",
  PAID: "مصروفة",
  CANCELLED: "ملغاة",
};

function disbursementSummary(b: SpotBonusRow): string {
  if (b.disbursementType === "PAYROLL_ADDITION") {
    return "إضافة لمسيّر الراتب";
  }
  if (
    b.paymentMethod === "CASH" ||
    b.paymentMethod === "CARD" ||
    b.paymentMethod === "TRANSFER" ||
    b.paymentMethod === "WALLET"
  ) {
    return `صرف مباشر (${paymentMethodProse(b.paymentMethod)})`;
  }
  return "صرف مباشر";
}

const toYearMonth = (v: DateInput): string | null => {
  const d = toDate(v);
  return d ? `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}` : null;
};

export function EmployeeSpotBonusesPanel({
  employeeId,
  employeeName,
  branchName,
  jobTitle,
  branchId,
  isOwner,
  can,
}: {
  employeeId: number;
  employeeName?: string | null;
  branchName?: string | null;
  jobTitle?: string | null;
  branchId?: number | null;
  isOwner: boolean;
  can: (path: string) => boolean;
}) {
  const utils = trpc.useUtils();
  const printVoucher = useSafeHrVoucherPrinter(can);
  const [openCreate, setOpenCreate] = useState(false);
  const [payTarget, setPayTarget] = useState<SpotBonusRow | null>(null);
  const [returnTarget, setReturnTarget] = useState<SpotBonusRow | null>(null);

  const refreshSpotBonusesAndPayroll = async () => {
    await Promise.all([
      utils.hrEnterprise.spotBonuses.list.invalidate({ employeeId }),
      utils.payroll?.list?.invalidate?.(),
      utils.payroll?.get?.invalidate?.(),
      utils.payroll?.preflightReadiness?.invalidate?.(),
    ]);
  };

  const spotBonusesQ = trpc.hrEnterprise.spotBonuses.list.useQuery(
    { employeeId },
    { enabled: can("hrEnterprise.spotBonuses.list") },
  );

  const approveBonusMut = trpc.hrEnterprise.spotBonuses.approve.useMutation({
    onSuccess: async () => {
      notify.ok("تم اعتماد المكافأة الفورية");
      await refreshSpotBonusesAndPayroll();
    },
    onError: (err) => notify.err(err),
  });

  const cancelBonusMut = trpc.hrEnterprise.spotBonuses.cancel.useMutation({
    onSuccess: async () => {
      notify.ok("تم إلغاء المكافأة الفورية");
      await refreshSpotBonusesAndPayroll();
    },
    onError: (err) => notify.err(err),
  });

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between">
        <span className="text-xs text-muted-foreground">
          المكافآت الفورية الاستثنائية للتميز أو الإنجازات الخاصة.
        </span>
        <Button
          size="sm"
          onClick={() => setOpenCreate(true)}
          className="gap-1"
          disabled={!can("hrEnterprise.spotBonuses.create")}
        >
          <Plus aria-hidden className="h-3.5 w-3.5" />
          منح مكافأة فورية
        </Button>
      </div>

      {spotBonusesQ.isLoading ? (
        <div className="p-6 text-center text-xs text-muted-foreground">
          {ACTION_LABELS.loading}
        </div>
      ) : !spotBonusesQ.data || spotBonusesQ.data.length === 0 ? (
        <div className="p-6 text-center text-xs text-muted-foreground">
          لا توجد مكافآت مسجلة.
        </div>
      ) : (
        <ScrollTableShell>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>المبلغ</TableHead>
                <TableHead>سبب المكافأة</TableHead>
                <TableHead>طريقة الصرف</TableHead>
                <TableHead>الحالة</TableHead>
                <TableHead className="w-36">إجراء</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {spotBonusesQ.data.map((b) => (
                <TableRow key={b.id}>
                  <TableCell
                    dir="ltr"
                    className="text-start tabular-nums font-medium text-xs"
                  >
                    {iqd(b.amount)}
                  </TableCell>
                  <TableCell className="text-xs">{b.reason}</TableCell>
                  <TableCell className="text-xs">
                    {disbursementSummary(b)}
                  </TableCell>
                  <TableCell>
                    <span className="text-xs">
                      {BONUS_STATUS_LABELS[b.status] ?? b.status}
                    </span>
                  </TableCell>
                  <TableCell>
                    <div className="flex flex-wrap items-center gap-1">
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="h-7 px-2 text-xs gap-1"
                        aria-label="طباعة حرارية 80مم"
                        title="طباعة حرارية 80مم"
                        onClick={() => {
                          const rid = (b as { receiptId?: number | null }).receiptId;
                          if (b.status === "PAID" && rid) {
                            void printVoucher(rid, undefined, "thermal");
                            return;
                          }
                          void printHrDecisionThermal({
                            kind: "SPOT_BONUS",
                            decisionId: b.id,
                            decisionNumber: b.decisionNumber || `BON-${b.id}`,
                            decisionDate: fmtDate(b.createdAt),
                            employeeName:
                              employeeName ||
                              (b as { employeeName?: string }).employeeName ||
                              `موظف #${employeeId}`,
                            employeeId,
                            branchName: branchName ?? null,
                            jobTitle: jobTitle ?? null,
                            disbursementLabel: disbursementSummary(b),
                            amount: String(b.amount),
                            payrollPeriod: toYearMonth(b.createdAt),
                            reason: b.reason,
                          });
                        }}
                      >
                        <Receipt aria-hidden className="size-3" /> 80مم
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="h-7 px-2 text-xs"
                        aria-label="طباعة قرار المكافأة A4"
                        title="طباعة قرار المكافأة A4"
                        onClick={() =>
                          printHrDecisionNotice({
                            kind: "SPOT_BONUS",
                            decisionId: b.id,
                            decisionNumber: b.decisionNumber || `BON-${b.id}`,
                            decisionDate: fmtDate(b.createdAt),
                            employeeName:
                              employeeName ||
                              (b as { employeeName?: string }).employeeName ||
                              `موظف #${employeeId}`,
                            employeeId,
                            branchName: branchName ?? null,
                            jobTitle: jobTitle ?? null,
                            disbursementLabel: disbursementSummary(b),
                            amount: String(b.amount),
                            payrollPeriod: toYearMonth(b.createdAt),
                            reason: b.reason,
                          })
                        }
                      >
                        <Printer aria-hidden className="size-3.5" />
                      </Button>
                      {b.status === "DRAFT" && (
                        <Button
                          variant="ghost"
                          size="sm"
                          className="h-7 text-xs text-primary"
                          disabled={
                            !can("hrEnterprise.spotBonuses.approve") ||
                            approveBonusMut.isPending
                          }
                          onClick={() => approveBonusMut.mutate({ id: b.id })}
                        >
                          اعتماد
                        </Button>
                      )}
                      {b.status === "APPROVED" &&
                        b.disbursementType === "CASH_TREASURY" && (
                          <Button
                            variant="outline"
                            size="sm"
                            className="h-7 text-xs text-primary"
                            disabled={!can("hrEnterprise.spotBonuses.payCash")}
                            onClick={() => setPayTarget(b)}
                          >
                            صرف المكافأة
                          </Button>
                        )}
                      {b.status === "PAID" &&
                        b.disbursementType === "CASH_TREASURY" && (
                          <Button
                            variant="outline"
                            size="sm"
                            className="h-7 gap-1 text-xs"
                            disabled={
                              !can("hrEnterprise.spotBonuses.returnCash")
                            }
                            onClick={() => setReturnTarget(b)}
                          >
                            <RotateCcw aria-hidden className="size-3" />
                            استرداد
                          </Button>
                        )}
                      {(b.status === "DRAFT" || b.status === "APPROVED") && (
                        <Button
                          variant="ghost"
                          size="sm"
                          className="h-7 text-xs text-destructive hover:text-destructive"
                          disabled={
                            !can("hrEnterprise.spotBonuses.cancel") ||
                            cancelBonusMut.isPending
                          }
                          onClick={async () => {
                            const ok = await confirm({
                              title: "إلغاء المكافأة الفورية",
                              description: `هل أنت متأكد من إلغاء المكافأة #${b.id}؟`,
                              confirmText: "إلغاء المكافأة",
                              variant: "danger",
                            });
                            if (ok) cancelBonusMut.mutate({ id: b.id });
                          }}
                        >
                          إلغاء
                        </Button>
                      )}
                    </div>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </ScrollTableShell>
      )}

      <SpotBonusGrantAndPayDialog
        mode="create"
        open={openCreate}
        employeeId={employeeId}
        branchId={branchId}
        isOwner={isOwner}
        can={can}
        onClose={() => setOpenCreate(false)}
        onCompleted={refreshSpotBonusesAndPayroll}
      />

      <SpotBonusGrantAndPayDialog
        mode="pay"
        open={Boolean(payTarget)}
        employeeId={employeeId}
        branchId={branchId}
        target={payTarget}
        isOwner={isOwner}
        can={can}
        onClose={() => setPayTarget(null)}
        onCompleted={refreshSpotBonusesAndPayroll}
      />

      {returnTarget && (
        <SpotBonusReturnDialog
          bonus={returnTarget}
          employeeId={employeeId}
          isOwner={isOwner}
          onClose={() => setReturnTarget(null)}
        />
      )}
    </div>
  );
}
