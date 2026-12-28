import { useState } from "react";
import { Award, FileText, Minus, Plus, Printer, Receipt } from "lucide-react";
import { ACTION_LABELS } from "@shared/actionLabels";
import { payTypeLabel, WEEK_DAYS, type PayslipDto } from "@shared/hr";
import { PayslipDocument } from "@/components/payroll/PayslipDocument";
import { ScrollTableShell } from "@/components/table/ScrollTableShell";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { useCatalogPeopleOperationAccess } from "@/lib/catalogPeopleOperationAccess";
import { fmtDate } from "@/lib/date";
import { iqd } from "@/lib/hr/ui";
import { D } from "@/lib/money";
import { printPayslip, printPayslipThermal } from "@/lib/printing/printPayslip";
import { trpc } from "@/lib/trpc";
import { AdvanceGrantDialog } from "./AdvanceGrantDialog";
import { EmployeeCommissionsCard } from "@/components/commissions/EmployeeCommissionsCard";
import { EmployeeAdvancesPanel } from "./EmployeeAdvancesPanel";
import { EmployeeAdvanceRepaymentPanel } from "./EmployeeAdvanceRepaymentPanel";
import { EmployeeLeaveEncashmentPanel } from "./EmployeeLeaveEncashmentPanel";
import { EmployeePenaltiesTab } from "./EmployeePenaltiesTab";
import { EmployeeSpotBonusesPanel } from "./EmployeeSpotBonusesPanel";
import { PenaltyIssueDialog } from "./PenaltyIssueDialog";
import { SpotBonusGrantAndPayDialog } from "./SpotBonusGrantAndPayDialog";

export interface EmployeeCompensationHubTabProps {
  employeeId: number;
  employeeName?: string | null;
  branchName?: string | null;
  jobTitle?: string | null;
  branchId?: number | null;
  payType: string;
  basicSalary?: string | number | null;
  allowances?: string | number | null;
  dayRates?: Record<string, number> | null;
  annualLeaveBalance?: string | number | null;
  currentUserId?: number;
}

export function EmployeeCompensationHubTab({
  employeeId,
  employeeName,
  branchName,
  jobTitle,
  branchId,
  payType,
  basicSalary,
  allowances,
  dayRates,
  annualLeaveBalance,
  currentUserId,
}: EmployeeCompensationHubTabProps) {
  const { can } = useCatalogPeopleOperationAccess();
  const utils = trpc.useUtils();
  const me = trpc.auth.me.useQuery();
  const isOwner = me.data?.isOwner === true;

  const [grantAdvanceOpen, setGrantAdvanceOpen] = useState(false);
  const [grantBonusOpen, setGrantBonusOpen] = useState(false);
  const [issuePenaltyOpen, setIssuePenaltyOpen] = useState(false);
  const [previewSlip, setPreviewSlip] = useState<PayslipDto | null>(null);

  const canViewPayslips = can("payroll.employeePayslips", isOwner);
  const payslipsQ = trpc.payroll.employeePayslips.useQuery(
    { employeeId },
    { enabled: canViewPayslips && Number.isFinite(employeeId), retry: false },
  );

  const grossMonthly = D(basicSalary ?? 0).plus(D(allowances ?? 0)).toFixed(2);
  const rates = dayRates ?? {};

  const refreshFinancialHub = async () => {
    await Promise.all([
      utils.payroll.employeePayslips.invalidate({ employeeId }),
      utils.payroll.advancesList.invalidate(),
      utils.payroll.advanceBalance.invalidate({ employeeId }),
      utils.hrEnterprise.spotBonuses.list.invalidate({ employeeId }),
      utils.hrEnterprise.penalties.list.invalidate({ employeeId }),
      utils.employees.get.invalidate({ id: employeeId }),
    ]);
  };

  const handlePrintSlip = (dto: PayslipDto) => {
    printPayslip(dto);
  };

  return (
    <div className="space-y-4">
      <Card>
        <CardContent className="p-4 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b pb-3">
            <div>
              <div className="text-sm font-bold text-foreground">
                المركز المالي الموحّد — {payTypeLabel(payType)}
              </div>
              <div className="text-xs text-muted-foreground mt-0.5">
                إدارة الأجر التعاقدي، قسائم الرواتب، السلف والقروض، المكافآت، والجزاءات من مكان واحد.
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <Button size="sm" className="gap-1.5" disabled={!can("payroll.advanceGrant")} onClick={() => setGrantAdvanceOpen(true)}>
                <Plus aria-hidden className="size-3.5" />صرف سلفة / قرض
              </Button>
              <Button size="sm" variant="outline" className="gap-1.5" disabled={!can("hrEnterprise.spotBonuses.create")} onClick={() => setGrantBonusOpen(true)}>
                <Award aria-hidden className="size-3.5" />منح مكافأة
              </Button>
              <Button
                size="sm"
                variant="outline"
                className="gap-1.5 text-destructive border-destructive/40 hover:bg-destructive/10"
                disabled={!can("hrEnterprise.penalties.create")}
                onClick={() => setIssuePenaltyOpen(true)}
              >
                <Minus aria-hidden className="size-3.5" />تسجيل خصم / جزاء
              </Button>
            </div>
          </div>

          {payType === "monthly" ? (
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 text-sm">
              <div className="rounded border bg-muted/20 p-2.5">
                <div className="text-xs text-muted-foreground">الراتب الأساسي التعاقدي</div>
                <div className="font-bold tabular-nums mt-0.5" dir="ltr">{iqd(basicSalary ?? 0)} د.ع</div>
              </div>
              <div className="rounded border bg-muted/20 p-2.5">
                <div className="text-xs text-muted-foreground">البدلات الثابتة</div>
                <div className="font-bold tabular-nums mt-0.5" dir="ltr">{iqd(allowances ?? 0)} د.ع</div>
              </div>
              <div className="rounded border bg-primary/5 border-primary/20 p-2.5">
                <div className="text-xs text-muted-foreground">الإجمالي الشهري التعاقدي</div>
                <div className="font-extrabold text-primary tabular-nums mt-0.5" dir="ltr">{iqd(grossMonthly)} د.ع</div>
              </div>
            </div>
          ) : (
            <div className="space-y-1.5 text-sm">
              <div className="text-xs text-muted-foreground">
                سعر الساعة لكل يوم (أجر اليوم = ساعات × سعر ذلك اليوم):
              </div>
              <div className="grid grid-cols-2 sm:grid-cols-4 md:grid-cols-7 gap-2">
                {WEEK_DAYS.map((d) => (
                  <div key={d} className="rounded-md border p-2 text-center">
                    <div className="text-xs text-muted-foreground">{d}</div>
                    <div className="tabular-nums font-medium" dir="ltr">{iqd(rates[d] ?? 0)}</div>
                  </div>
                ))}
              </div>
            </div>
          )}
        </CardContent>
      </Card>

      {canViewPayslips && !payslipsQ.isError && (
      <Card>
        <CardHeader className="py-3">
          <CardTitle className="text-sm font-bold flex items-center gap-1.5">
            <FileText aria-hidden className="size-4 text-primary" />
            قسائم رواتب الموظف المعتمدة والمصروفة
          </CardTitle>
        </CardHeader>
        <CardContent className="p-0">
          {payslipsQ.isLoading ? (
            <div className="p-6 text-center text-xs text-muted-foreground">{ACTION_LABELS.loading}</div>
          ) : !payslipsQ.data || payslipsQ.data.length === 0 ? (
            <div className="p-6 text-center text-xs text-muted-foreground">
              لا توجد قسائم رواتب معتمدة أو مصروفة لهذا الموظف بعد.
            </div>
          ) : (
            <ScrollTableShell>
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>الشهر</TableHead>
                    <TableHead className="text-end">إجمالي الاستحقاق</TableHead>
                    <TableHead className="text-end">الاستقطاعات والسلف</TableHead>
                    <TableHead className="text-end">الصافي</TableHead>
                    <TableHead>الحالة</TableHead>
                    <TableHead className="w-48">إجراء</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {payslipsQ.data.map((slip) => (
                    <TableRow key={slip.itemId}>
                      <TableCell className="text-xs font-medium" dir="ltr">{slip.period}</TableCell>
                      <TableCell className="text-xs text-end tabular-nums" dir="ltr">{iqd(slip.grossEarnedTotal)}</TableCell>
                      <TableCell className="text-xs text-end tabular-nums text-money-negative" dir="ltr">
                        {D(slip.totalDeductionsAndAdvances).gt(0) ? `-${iqd(slip.totalDeductionsAndAdvances)}` : "—"}
                      </TableCell>
                      <TableCell className="text-xs text-end font-bold tabular-nums" dir="ltr">{iqd(slip.netPaidAmount)}</TableCell>
                      <TableCell className="text-xs">
                        <span
                          className={`inline-block rounded-full px-2 py-0.5 text-xs font-medium ${
                            slip.statusKey === "paid" || slip.statusKey === "settled_zero_net"
                              ? "badge-status-active"
                              : "bg-primary/10 text-primary"
                          }`}
                        >
                          {slip.statusLabel}
                        </span>
                        {(slip.paidAt || slip.settledZeroNetAt) && (
                          <span className="ms-1.5 text-2xs text-muted-foreground" dir="ltr">
                            {fmtDate(slip.paidAt ?? slip.settledZeroNetAt!)}
                          </span>
                        )}
                      </TableCell>
                      <TableCell>
                        <div className="flex items-center gap-1">
                          <Button variant="outline" size="sm" className="h-7 text-xs gap-1" onClick={() => setPreviewSlip(slip)}>
                            <FileText aria-hidden className="size-3" />القسيمة
                          </Button>
                          <Button variant="outline" size="sm" className="h-7 px-2 text-xs gap-1" aria-label="طباعة القسيمة حرارياً 80مم" title="طباعة حرارية 80مم" onClick={() => void printPayslipThermal(slip)}>
                            <Receipt aria-hidden className="size-3" />80مم
                          </Button>
                          <Button variant="ghost" size="sm" className="h-7 px-2 text-xs" aria-label="طباعة القسيمة A4" title="طباعة A4" onClick={() => handlePrintSlip(slip)}>
                            <Printer aria-hidden className="size-3.5" />
                          </Button>
                        </div>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </ScrollTableShell>
          )}
        </CardContent>
      </Card>
      )}

      <EmployeeAdvancesPanel
        employeeId={employeeId}
        employeeName={employeeName}
        branchId={branchId}
        isOwner={isOwner}
        onChanged={refreshFinancialHub}
      />

      <EmployeeAdvanceRepaymentPanel employeeId={employeeId} />

      <EmployeeCommissionsCard employeeId={employeeId} />

      <Card>
        <CardHeader className="py-3">
          <CardTitle className="text-sm font-bold">المكافآت الفورية الاستثنائية</CardTitle>
        </CardHeader>
        <CardContent>
          <EmployeeSpotBonusesPanel
            employeeId={employeeId}
            employeeName={employeeName}
            branchName={branchName}
            jobTitle={jobTitle}
            branchId={branchId}
            isOwner={isOwner}
            can={can}
          />
        </CardContent>
      </Card>

      <EmployeePenaltiesTab
        employeeId={employeeId}
        employeeName={employeeName}
        branchName={branchName}
        jobTitle={jobTitle}
        branchId={branchId ?? undefined}
        currentUserId={currentUserId}
      />

      <Card>
        <CardHeader className="py-3">
          <CardTitle className="text-sm font-bold">تعويض رصيد الإجازات السنوية (المادة 77)</CardTitle>
        </CardHeader>
        <CardContent>
          <EmployeeLeaveEncashmentPanel
            employeeId={employeeId}
            branchId={branchId}
            basicSalary={basicSalary}
            allowances={allowances}
            annualLeaveBalance={annualLeaveBalance}
            isOwner={isOwner}
            can={can}
          />
        </CardContent>
      </Card>

      <AdvanceGrantDialog
        open={grantAdvanceOpen}
        isOwner={isOwner}
        defaultEmployeeId={employeeId}
        lockedEmployeeId={employeeId}
        defaultBranchId={branchId}
        onClose={() => setGrantAdvanceOpen(false)}
        onDone={() => void refreshFinancialHub()}
      />

      <SpotBonusGrantAndPayDialog
        mode="create"
        open={grantBonusOpen}
        employeeId={employeeId}
        branchId={branchId}
        isOwner={isOwner}
        can={can}
        onClose={() => setGrantBonusOpen(false)}
        onCompleted={refreshFinancialHub}
      />

      <PenaltyIssueDialog
        open={issuePenaltyOpen}
        onOpenChange={(next) => {
          setIssuePenaltyOpen(next);
          if (!next) void refreshFinancialHub();
        }}
        employeeId={employeeId}
        branchId={branchId}
        canCreate={can("hrEnterprise.penalties.create")}
      />

      <Dialog open={!!previewSlip} onOpenChange={(next) => !next && setPreviewSlip(null)}>
        <DialogContent className="sm:max-w-3xl max-h-[90dvh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>ورقة دفع راتب الموظف — {previewSlip?.period}</DialogTitle>
          </DialogHeader>
          {previewSlip && <PayslipDocument dto={previewSlip} />}
          <DialogFooter>
            <Button variant="outline" onClick={() => setPreviewSlip(null)}>إغلاق</Button>
            {previewSlip && (
              <>
                <Button variant="outline" className="gap-1.5" onClick={() => void printPayslipThermal(previewSlip)}>
                  <Receipt aria-hidden className="size-4" />طباعة حرارية 80مم
                </Button>
                <Button className="gap-1.5" onClick={() => handlePrintSlip(previewSlip)}>
                  <Printer aria-hidden className="size-4" />طباعة كشف الراتب (A4)
                </Button>
              </>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
