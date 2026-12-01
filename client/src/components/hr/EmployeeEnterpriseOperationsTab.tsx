import { useCatalogPeopleOperationAccess } from "@/lib/catalogPeopleOperationAccess";
import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { MoneyInput } from "@/components/form/MoneyInput";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { AppSelect } from "@/components/ui/AppSelect";
import { ScrollTableShell } from "@/components/table/ScrollTableShell";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { confirm } from "@/lib/confirm";
import { currentBaghdadMonth } from "@/lib/businessMonth";
import { ACTION_LABELS } from "@shared/actionLabels";
import {
  baghdadTodayYmd,
  CASH_BUCKET_LABELS,
  type LoanCashBucket,
} from "@shared/hr";
import { fmtDate } from "@/lib/date";
import { iqd } from "@/lib/hr/ui";
import { newClientRequestId } from "@/lib/countQueue";
import { D, fmtAr, moneyInput } from "@/lib/money";
import { notify } from "@/lib/notify";
import { trpc, type RouterOutputs } from "@/lib/trpc";
import { ArrowRightLeft, Award, Calculator, Coins, Plus } from "lucide-react";
import {
  AdvanceDisburseDialog,
  type AdvanceDisburseTarget,
} from "./AdvanceDisburseDialog";
import { AdvanceWorkflowStepper } from "./AdvanceWorkflowStepper";
import {
  ExpiredAdvanceRemediationDialog,
  type ExpiredAdvanceTarget,
} from "./ExpiredAdvanceRemediationDialog";

type AdvanceRow = RouterOutputs["payroll"]["advancesList"][number];

function advanceClassificationLabel(row: AdvanceRow): string {
  if (!row.financiallyDisbursed) {
    if (
      row.status === "LEGACY_UNCLASSIFIED" ||
      row.workflowStatus === "LEGACY_UNCLASSIFIED" ||
      !row.payrollPeriod
    ) {
      return "طلب تاريخي غير مصنف — لم يُصرف";
    }
    return `طلب شهر ${row.payrollPeriod} — لم يُصرف`;
  }
  if (row.sourceType === "LEGACY_UNCLASSIFIED") {
    return "ذمة تاريخية غير مصنفة — لا شهر خصم";
  }
  if (row.sourceType === "OTHER_DEDUCTION") {
    return row.monthlyDeduction != null
      ? `ذمة أخرى — الاستقطاع المعتمد ${iqd(row.monthlyDeduction)}`
      : "ذمة أخرى — وفق الاستقطاع المعتمد";
  }
  return row.payrollPeriod
    ? `سلفة راتبية — شهر الخصم ${row.payrollPeriod}`
    : "سلفة راتبية — شهر الخصم غير محدد";
}

export function EmployeeEnterpriseOperationsTab({
  employeeId,
  branchId,
  basicSalary,
  allowances,
  annualLeaveBalance,
  currentUserId,
}: {
  employeeId: number;
  branchId?: number;
  basicSalary?: string | number | null;
  allowances?: string | number | null;
  annualLeaveBalance?: string | number | null;
  currentUserId?: number;
}) {
  const { can } = useCatalogPeopleOperationAccess();
  const me = trpc.auth.me.useQuery();
  const utils = trpc.useUtils();
  const [loanPeriod, setLoanPeriod] = useState(() => currentBaghdadMonth());
  const [subTab, setSubTab] = useState("loans");
  const [openLoan, setOpenLoan] = useState(false);

  // Queries
  const loansQ = trpc.payroll.advancesList.useQuery(
    { employeeId, period: loanPeriod || undefined },
    { enabled: can("payroll.advancesList") },
  );
  const advanceCapacityQ = trpc.payroll.advanceBalance.useQuery(
    { employeeId },
    {
      enabled: can("payroll.advanceBalance") && openLoan,
      staleTime: 0,
    },
  );
  const transfersQ = trpc.hrEnterprise.transfers.list.useQuery(
    { employeeId },
    { enabled: can("hrEnterprise.transfers.list") },
  );
  const spotBonusesQ = trpc.hrEnterprise.spotBonuses.list.useQuery(
    { employeeId },
    { enabled: can("hrEnterprise.spotBonuses.list") },
  );
  const leaveEncashmentQ = trpc.hrEnterprise.leaveEncashment.preview.useQuery(
    { employeeId },
    { enabled: can("hrEnterprise.leaveEncashment.preview") },
  );

  // Modal Dialogs
  const [openTransfer, setOpenTransfer] = useState(false);
  const [openSpotBonus, setOpenSpotBonus] = useState(false);
  const branchesQ = trpc.branches.list.useQuery(undefined, { enabled: openTransfer });

  // Loan State
  const [loanAmount, setLoanAmount] = useState("");
  const [loanReason, setLoanReason] = useState("");
  const [loanExecMode, setLoanExecMode] = useState<
    "REQUEST_ONLY" | "REQUEST_AND_DISBURSE"
  >("REQUEST_ONLY");
  const [loanCashBucket, setLoanCashBucket] =
    useState<LoanCashBucket>("TREASURY");
  const [disburseTarget, setDisburseTarget] =
    useState<AdvanceDisburseTarget | null>(null);
  const [expiredTarget, setExpiredTarget] =
    useState<ExpiredAdvanceTarget | null>(null);
  const loanRequestIdRef = useRef(newClientRequestId());
  const effectiveUserId = me.data?.id ?? currentUserId;
  const isOwner = me.data?.isOwner === true;
  const advanceCapacity = advanceCapacityQ.data?.capacity;
  const loanMaxAvailable = D(advanceCapacity?.maxAvailable ?? 0);
  const loanAmountValue = moneyInput(loanAmount);
  const loanAmountValid = loanAmount.trim() !== "" && loanAmountValue.gt(0);
  const loanOverAvailable =
    loanAmountValid && loanAmountValue.gt(loanMaxAvailable);

  useEffect(() => {
    setOpenLoan(false);
    setLoanAmount("");
    setLoanReason("");
    setLoanPeriod(currentBaghdadMonth());
    loanRequestIdRef.current = newClientRequestId();
  }, [employeeId]);

  // Transfer State
  const [toBranchId, setToBranchId] = useState<string>(() => (branchId ? String(branchId) : ""));
  useEffect(() => {
    setToBranchId(branchId ? String(branchId) : "");
  }, [branchId, employeeId]);
  const [toDepartment, setToDepartment] = useState("");
  const [toPosition, setToPosition] = useState("");
  const [transferDate, setTransferDate] = useState(() => baghdadTodayYmd());
  const [transferEffectiveDate, setTransferEffectiveDate] = useState(() =>
    baghdadTodayYmd(),
  );
  const [transferDecisionNo, setTransferDecisionNo] = useState("");
  const [transferReason, setTransferReason] = useState("");

  // Spot Bonus State
  const [bonusAmount, setBonusAmount] = useState("");
  const [bonusReason, setBonusReason] = useState("");
  const [bonusDecisionNo, setBonusDecisionNo] = useState("");
  const [bonusDisbursementType, setBonusDisbursementType] = useState<
    "CASH_TREASURY" | "PAYROLL_ADDITION"
  >("CASH_TREASURY");

  // Mutations
  const createLoanMut = trpc.hrEnterprise.loans.request.useMutation({
    onSuccess: async () => {
      const createdPeriod = currentBaghdadMonth();
      loanRequestIdRef.current = newClientRequestId();
      notify.ok(
        "تم تسجيل طلب السلفة بلا أثر نقدي؛ ينتظر الاعتماد ثم الصرف من درج الوردية",
      );
      setOpenLoan(false);
      setLoanAmount("");
      setLoanReason("");
      setLoanPeriod(createdPeriod);
      await Promise.all([
        utils.payroll.advancesList.invalidate({
          employeeId,
          period: createdPeriod,
        }),
        utils.payroll.advanceBalance.invalidate({ employeeId }),
      ]);
    },
    onError: (err) => notify.err(err),
  });

  const reviewLoanMut = trpc.hrEnterprise.loans.review.useMutation({
    onSuccess: async () => {
      notify.ok("تم تحديث حالة طلب السلفة بنجاح");
      await Promise.all([
        utils.payroll.advancesList.invalidate({
          employeeId,
          period: loanPeriod,
        }),
        utils.payroll.advanceBalance.invalidate({ employeeId }),
      ]);
    },
    onError: (err) => notify.err(err),
  });

  const cancelLoanMut = trpc.hrEnterprise.loans.cancel.useMutation({
    onSuccess: async () => {
      notify.ok("تم إلغاء طلب السلفة قبل الصرف دون أي أثر مالي");
      await Promise.all([
        utils.payroll.advancesList.invalidate({
          employeeId,
          period: loanPeriod,
        }),
        utils.payroll.advanceBalance.invalidate({ employeeId }),
      ]);
    },
    onError: (err) => notify.err(err),
  });

  const requestAndDisburseMut =
    trpc.hrEnterprise.loans.requestAndDisburse.useMutation({
      onSuccess: async () => {
        const createdPeriod = currentBaghdadMonth();
        loanRequestIdRef.current = newClientRequestId();
        notify.ok(
          loanCashBucket === "TREASURY"
            ? "تم طلب واعتماد وصرف السلفة من خزينة الفرع وربطها بمسيّر الشهر"
            : "تم طلب واعتماد وصرف السلفة من درج الوردية وربطها بمسيّر الشهر",
        );
        setOpenLoan(false);
        setLoanAmount("");
        setLoanReason("");
        setLoanExecMode("REQUEST_ONLY");
        setLoanPeriod(createdPeriod);
        await Promise.all([
          utils.payroll.advancesList.invalidate({
            employeeId,
            period: createdPeriod,
          }),
          utils.payroll.advanceBalance.invalidate({ employeeId }),
        ]);
      },
      onError: (err) => notify.err(err),
    });

  const createTransferMut = trpc.hrEnterprise.transfers.request.useMutation({
    onSuccess: async () => {
      notify.ok("تم تسجيل قرار النقل بنجاح وهو بانتظار الاعتماد");
      setOpenTransfer(false);
      setTransferDecisionNo("");
      setTransferReason("");
      await utils.hrEnterprise.transfers.list.invalidate({ employeeId });
    },
    onError: (err) => notify.err(err),
  });

  const approveTransferMut = trpc.hrEnterprise.transfers.approve.useMutation({
    onSuccess: async () => {
      notify.ok(
        "تم اعتماد قرار النقل، وسيتم تحديث فرع وقسم الموظف تلقائيا عند حلول تاريخ النفاذ",
      );
      await Promise.all([
        utils.hrEnterprise.transfers.list.invalidate({ employeeId }),
        utils.employees.get.invalidate({ id: employeeId }),
        utils.employees.list.invalidate(),
      ]);
    },
    onError: (err) => notify.err(err),
  });

  const createBonusMut = trpc.hrEnterprise.spotBonuses.create.useMutation({
    onSuccess: async () => {
      notify.ok("تم تسجيل المكافأة الفورية بنجاح");
      setOpenSpotBonus(false);
      setBonusAmount("");
      setBonusReason("");
      await utils.hrEnterprise.spotBonuses.list.invalidate({ employeeId });
    },
    onError: (err) => notify.err(err),
  });

  const approveBonusMut = trpc.hrEnterprise.spotBonuses.approve.useMutation({
    onSuccess: async () => {
      notify.ok("تم اعتماد المكافأة الفورية");
      await utils.hrEnterprise.spotBonuses.list.invalidate({ employeeId });
    },
    onError: (err) => notify.err(err),
  });

  const payCashBonusMut = trpc.hrEnterprise.spotBonuses.payCash.useMutation({
    onSuccess: async (res) => {
      if ((res as { status?: string })?.status === "PENDING_APPROVAL") {
        notify.ok(
          "تم تسجيل سند صرف المكافأة بانتظار اعتماد المالك لتجاوز سقف الصرف",
        );
      } else {
        notify.ok(
          "تم صرف المكافأة الفورية وإنشاء سند الصرف والقيد المحاسبي",
        );
      }
      await utils.hrEnterprise.spotBonuses.list.invalidate({ employeeId });
    },
    onError: (err) => notify.err(err),
  });

  const cancelBonusMut = trpc.hrEnterprise.spotBonuses.cancel.useMutation({
    onSuccess: async () => {
      notify.ok("تم إلغاء المكافأة الفورية");
      await utils.hrEnterprise.spotBonuses.list.invalidate({ employeeId });
    },
    onError: (err) => notify.err(err),
  });

  return (
    <Card>
      <CardHeader className="pb-3">
        <CardTitle className="text-base">
          العمليات الإدارية والمالية المؤسسية
        </CardTitle>
        <p className="text-xs text-muted-foreground mt-0.5">
          السلف الذاتية، التنقلات الإدارية بين الفروع، المكافآت الاستثنائية،
          وحساب تعويض الإجازات المتراكمة.
        </p>
      </CardHeader>
      <CardContent>
        <Tabs value={subTab} onValueChange={setSubTab}>
          <TabsList className="mb-4">
            <TabsTrigger value="loans" className="gap-1.5">
              <Coins className="h-3.5 w-3.5" />
              طلبات السلف
            </TabsTrigger>
            <TabsTrigger value="transfers" className="gap-1.5">
              <ArrowRightLeft className="h-3.5 w-3.5" />
              التنقلات الإدارية
            </TabsTrigger>
            <TabsTrigger value="bonuses" className="gap-1.5">
              <Award className="h-3.5 w-3.5" />
              المكافآت الفورية
            </TabsTrigger>
            <TabsTrigger value="leaveEncashment" className="gap-1.5">
              <Calculator className="h-3.5 w-3.5" />
              تعويض الإجازات (المادة 77)
            </TabsTrigger>
          </TabsList>

          {/* Sub-tab 1: Loans */}
          <TabsContent value="loans" className="space-y-3">
            <div className="flex items-end justify-between gap-3">
              <span className="text-xs text-muted-foreground">
                السلفة الشهرية المصروفة تُخصم كاملة من راتب شهرها. الذمم
                التاريخية منفصلة ولا تُعاد كسلفة شهر جديد. الحد المتاح مبني على
                الأجر المؤكد حتى اليوم بعد الاستقطاعات.
              </span>
              <div className="flex items-end gap-2 shrink-0">
                <div className="space-y-1">
                  <Label htmlFor="employee-advance-period" className="text-xs">
                    شهر العرض
                  </Label>
                  <Input
                    id="employee-advance-period"
                    type="month"
                    dir="ltr"
                    value={loanPeriod}
                    max={currentBaghdadMonth()}
                    onChange={(event) => setLoanPeriod(event.target.value)}
                    className="h-8 w-36 text-xs"
                  />
                </div>
                <Button
                  size="sm"
                  onClick={() => setOpenLoan(true)}
                  className="gap-1"
                  disabled={!can("hrEnterprise.loans.request")}
                >
                  <Plus className="h-3.5 w-3.5" />
                  طلب سلفة
                </Button>
              </div>
            </div>

            {loansQ.isLoading ? (
              <div className="p-6 text-center text-xs text-muted-foreground">
                جاري تحميل السلف...
              </div>
            ) : loansQ.isError ? (
              <div
                className="p-6 text-center text-xs text-destructive space-y-2"
                role="alert"
              >
                <p>تعذّر تحميل سجل السلف لهذا الشهر.</p>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => void loansQ.refetch()}
                >
                  إعادة المحاولة
                </Button>
              </div>
            ) : !loansQ.data || loansQ.data.length === 0 ? (
              <div className="p-6 text-center text-xs text-muted-foreground">
                لا توجد طلبات أو سلف مسجلة في هذا الشهر.
              </div>
            ) : (
              <ScrollTableShell>
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>مبلغ السلفة</TableHead>
                    <TableHead>التصنيف / شهر الخصم</TableHead>
                    <TableHead>السبب</TableHead>
                    <TableHead>الحالة</TableHead>
                    <TableHead className="w-48">إجراء</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {loansQ.data.map((loan) => (
                    <TableRow
                      key={loan.rowKey}
                    >
                      <TableCell
                        dir="ltr"
                        className="text-start tabular-nums font-medium text-xs"
                      >
                        {iqd(loan.amount)}
                      </TableCell>
                      <TableCell className="text-xs text-muted-foreground">
                        {advanceClassificationLabel(loan)}
                      </TableCell>
                      <TableCell className="text-xs text-muted-foreground max-w-[180px] truncate">
                        {loan.note || "—"}
                      </TableCell>
                      <TableCell>
                        <span className="text-xs">
                          {loan.workflowStatus === "PENDING"
                            ? "بانتظار الاعتماد — بلا أثر مالي"
                            : loan.workflowStatus === "APPROVED"
                              ? "معتمدة ولم تُصرف"
                              : loan.workflowStatus === "REJECTED"
                                ? "مرفوضة — بلا أثر مالي"
                                : loan.workflowStatus === "EXPIRED"
                                  ? "انتهى شهرها — يلزم إلغاؤها أو معالجتها"
                                  : loan.workflowStatus ===
                                      "LEGACY_UNCLASSIFIED"
                                    ? "تاريخية غير مصنفة — محجوبة حتى المراجعة"
                                    : loan.status === "ACTIVE"
                                      ? loan.sourceType === "SALARY_ADVANCE"
                                        ? loan.payrollPeriod
                                          ? `مصروفة — تخصم كاملة في شهر ${loan.payrollPeriod}`
                                          : "مصروفة — شهر الخصم غير محدد"
                                        : loan.sourceType ===
                                            "LEGACY_UNCLASSIFIED"
                                          ? "مصروفة تاريخياً — يلزم مطابقة المصدر والشهر"
                                          : "ذمة أخرى — وفق الاستقطاع المعتمد"
                                      : loan.status === "SETTLED"
                                        ? "مُسوّاة بالكامل"
                                        : loan.status === "CANCELLED"
                                          ? "ملغاة"
                                          : loan.workflowStatus}
                        </span>
                        <AdvanceWorkflowStepper
                          workflowStatus={loan.workflowStatus}
                        />
                      </TableCell>
                      <TableCell>
                        <div className="flex flex-wrap items-center gap-1">
                          {loan.workflowStatus === "PENDING" &&
                            loan.requestId != null &&
                            (isOwner ||
                              Number(loan.createdBy) !==
                                Number(effectiveUserId)) && (
                              <>
                                <Button
                                  variant="ghost"
                                  size="sm"
                                  className="h-7 text-xs text-primary"
                                  disabled={
                                    !can("hrEnterprise.loans.review") ||
                                    reviewLoanMut.isPending
                                  }
                                  onClick={() =>
                                    reviewLoanMut.mutate({
                                      id: loan.requestId!,
                                      action: "APPROVE",
                                    })
                                  }
                                >
                                  موافقة
                                </Button>
                                <Button
                                  variant="ghost"
                                  size="sm"
                                  className="h-7 text-xs text-destructive"
                                  disabled={
                                    !can("hrEnterprise.loans.review") ||
                                    reviewLoanMut.isPending
                                  }
                                  onClick={() =>
                                    reviewLoanMut.mutate({
                                      id: loan.requestId!,
                                      action: "REJECT",
                                      rejectionReason: "تم الرفض من الإدارة",
                                    })
                                  }
                                >
                                  رفض
                                </Button>
                              </>
                            )}
                          {loan.workflowStatus === "APPROVED" &&
                            loan.requestId != null && (
                              <Button
                                variant="outline"
                                size="sm"
                                className="h-7 text-xs"
                                disabled={!can("hrEnterprise.loans.disburse")}
                                onClick={() =>
                                  setDisburseTarget({
                                    requestId: loan.requestId!,
                                    employeeName:
                                      loan.employeeName ??
                                      `الموظف #${employeeId}`,
                                    amount: String(loan.amount),
                                    payrollPeriod: loan.payrollPeriod,
                                  })
                                }
                              >
                                فحص وصرف
                              </Button>
                            )}
                          {loan.workflowStatus === "EXPIRED" &&
                            loan.requestId != null && (
                              <Button
                                variant="outline"
                                size="sm"
                                className="h-7 text-xs"
                                disabled={
                                  !can("hrEnterprise.loans.resolveExpired")
                                }
                                onClick={() =>
                                  setExpiredTarget({
                                    requestId: loan.requestId!,
                                    employeeName:
                                      loan.employeeName ??
                                      `الموظف #${employeeId}`,
                                    amount: String(loan.amount),
                                    payrollPeriod: loan.payrollPeriod,
                                    status: loan.workflowStatus,
                                  })
                                }
                              >
                                معالجة السلفة المنتهية
                              </Button>
                            )}
                          {loan.requestId != null &&
                            [
                              "PENDING",
                              "APPROVED",
                              "EXPIRED",
                              "LEGACY_UNCLASSIFIED",
                            ].includes(loan.workflowStatus) && (
                              <Button
                                variant="ghost"
                                size="sm"
                                className="h-7 text-xs text-destructive"
                                disabled={
                                  !can("hrEnterprise.loans.cancel") ||
                                  cancelLoanMut.isPending
                                }
                                onClick={async () => {
                                  const ok = await confirm({
                                    variant: "danger",
                                    title: "إلغاء طلب السلفة",
                                    description:
                                      "سيُلغى الطلب غير المصروف دون حركة نقدية أو قيد محاسبي.",
                                    confirmText: "إلغاء الطلب",
                                  });
                                  if (ok) {
                                    cancelLoanMut.mutate({
                                      id: loan.requestId!,
                                      reason: "أُلغي من بطاقة الموظف قبل الصرف",
                                    });
                                  }
                                }}
                              >
                                إلغاء الطلب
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
          </TabsContent>

          {/* Sub-tab 2: Transfers */}
          <TabsContent value="transfers" className="space-y-3">
            <div className="flex items-center justify-between">
              <span className="text-xs text-muted-foreground">
                توثيق حركة التنقلات بين الفروع والأقسام مع حفظ كامل الأرشيف
                الوظيفي.
              </span>
              <Button
                size="sm"
                onClick={() => setOpenTransfer(true)}
                className="gap-1"
                disabled={!can("hrEnterprise.transfers.request")}
              >
                <Plus className="h-3.5 w-3.5" />
                تسجيل قرار نقل
              </Button>
            </div>

            {transfersQ.isLoading ? (
              <div className="p-6 text-center text-xs text-muted-foreground">
                جاري تحميل التنقلات...
              </div>
            ) : !transfersQ.data || transfersQ.data.length === 0 ? (
              <div className="p-6 text-center text-xs text-muted-foreground">
                لا توجد تنقلات مسجلة للموظف.
              </div>
            ) : (
              <ScrollTableShell>
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>رقم القرار</TableHead>
                    <TableHead>تاريخ النقل</TableHead>
                    <TableHead>تاريخ النفاذ</TableHead>
                    <TableHead>القسم الجديد</TableHead>
                    <TableHead>المسمى الجديد</TableHead>
                    <TableHead>الحالة</TableHead>
                    <TableHead className="w-24">إجراء</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {transfersQ.data.map((t) => (
                    <TableRow key={t.id}>
                      <TableCell
                        dir="ltr"
                        className="text-start font-mono text-xs"
                      >
                        {t.decisionNumber}
                      </TableCell>
                      <TableCell dir="ltr" className="text-start text-xs">
                        {fmtDate(t.transferDate)}
                      </TableCell>
                      <TableCell dir="ltr" className="text-start text-xs">
                        {fmtDate(t.effectiveDate)}
                      </TableCell>
                      <TableCell className="text-xs">
                        {t.toDepartment || "—"}
                      </TableCell>
                      <TableCell className="text-xs">
                        {t.toPosition || "—"}
                      </TableCell>
                      <TableCell>
                        <span className="text-xs">{t.status}</span>
                      </TableCell>
                      <TableCell>
                        {t.status === "PENDING" && (
                          <div className="flex items-center gap-1">
                            <Button
                              variant="ghost"
                              size="sm"
                              className="h-7 text-xs text-primary"
                              disabled={
                                !can("hrEnterprise.transfers.approve") ||
                                approveTransferMut.isPending
                              }
                              onClick={() =>
                                approveTransferMut.mutate({ id: t.id })
                              }
                            >
                              اعتماد
                            </Button>
                          </div>
                        )}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
              </ScrollTableShell>
            )}
          </TabsContent>

          {/* Sub-tab 3: Spot Bonuses */}
          <TabsContent value="bonuses" className="space-y-3">
            <div className="flex items-center justify-between">
              <span className="text-xs text-muted-foreground">
                المكافآت الفورية الاستثنائية للتميز أو الإنجازات الخاصة.
              </span>
              <Button
                size="sm"
                onClick={() => setOpenSpotBonus(true)}
                className="gap-1"
                disabled={!can("hrEnterprise.spotBonuses.create")}
              >
                <Plus className="h-3.5 w-3.5" />
                منح مكافأة فورية
              </Button>
            </div>

            {spotBonusesQ.isLoading ? (
              <div className="p-6 text-center text-xs text-muted-foreground">
                جاري تحميل المكافآت...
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
                    <TableHead className="w-24">إجراء</TableHead>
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
                        {b.disbursementType === "CASH_TREASURY"
                          ? "سند صرف خزينة"
                          : "إضافة لمسير الراتب"}
                      </TableCell>
                      <TableCell>
                        <span className="text-xs">{b.status}</span>
                      </TableCell>
                      <TableCell>
                        <div className="flex items-center gap-1">
                          {b.status === "DRAFT" && (
                            <Button
                              variant="ghost"
                              size="sm"
                              className="h-7 text-xs text-primary"
                              disabled={
                                !can("hrEnterprise.spotBonuses.approve") ||
                                approveBonusMut.isPending
                              }
                              onClick={() =>
                                approveBonusMut.mutate({ id: b.id })
                              }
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
                                disabled={
                                  !can("hrEnterprise.spotBonuses.payCash") ||
                                  payCashBonusMut.isPending
                                }
                                onClick={async () => {
                                  const cashBucket =
                                    me.data?.isOwner === true
                                      ? "TREASURY"
                                      : "DRAWER";
                                  const ok = await confirm({
                                    title: "صرف مكافأة استثنائية",
                                    description: `هل أنت متأكد من صرف المكافأة #${b.id} (${cashBucket === "TREASURY" ? "من الخزينة" : "من الدرج"}) بمبلغ ${iqd(b.amount)} د.ع؟`,
                                    confirmText:
                                      cashBucket === "TREASURY"
                                        ? "صرف من الخزينة"
                                        : "صرف من الدرج",
                                  });
                                  if (ok)
                                    payCashBonusMut.mutate({
                                      id: b.id,
                                      cashBucket,
                                    });
                                }}
                              >
                                {me.data?.isOwner === true
                                  ? "صرف من الخزينة"
                                  : "صرف من الدرج"}
                              </Button>
                            )}
                          {(b.status === "DRAFT" || b.status === "APPROVED") && (
                            <Button
                              variant="ghost"
                              size="sm"
                              className="h-7 text-xs text-destructive hover:text-destructive"
                              disabled={
                                !can("hrEnterprise.spotBonuses.approve") ||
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
          </TabsContent>

          {/* Sub-tab 4: Leave Encashment Calculator */}
          <TabsContent value="leaveEncashment" className="space-y-4">
            <div className="p-4 rounded-md border border-border bg-muted/30 space-y-3">
              <div className="font-semibold text-sm">
                حساب بدل الإجازات السنوية المستحقة (المادة 77 من قانون العمل رقم
                37 لسنة 2015)
              </div>
              <p className="text-xs text-muted-foreground leading-relaxed">
                يستحق العامل عند انتهاء خدمته تعويضاً نقدياً عن كامل رصيد
                إجازاته السنوية غير المستعملة محسوباً على أساس آخر أجر شهري
                تقاضاه مقسوماً على 30.
              </p>

              <div className="grid grid-cols-2 md:grid-cols-4 gap-3 pt-2">
                <div className="p-3 rounded border bg-background text-center">
                  <div className="text-xs text-muted-foreground">
                    الراتب الشهري الإجمالي
                  </div>
                  <div
                    className="text-sm font-bold tabular-nums mt-1"
                    dir="ltr"
                  >
                    {iqd(D(basicSalary ?? 0).plus(D(allowances ?? 0)).toFixed(2))}
                  </div>
                </div>

                <div className="p-3 rounded border bg-background text-center">
                  <div className="text-xs text-muted-foreground">
                    معدل الأجر اليومي (÷ 30)
                  </div>
                  <div
                    className="text-sm font-bold tabular-nums mt-1 text-primary"
                    dir="ltr"
                  >
                    {iqd(leaveEncashmentQ.data?.dailyWage ?? 0)}
                  </div>
                </div>

                <div className="p-3 rounded border bg-background text-center">
                  <div className="text-xs text-muted-foreground">
                    رصيد الإجازات المتبقي
                  </div>
                  <div className="text-sm font-bold tabular-nums mt-1">
                    {annualLeaveBalance ?? 0} يوم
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
                    {iqd(leaveEncashmentQ.data?.encashmentAmount ?? 0)}
                  </div>
                </div>
              </div>
            </div>
          </TabsContent>
        </Tabs>
      </CardContent>

      {/* Loan Request Dialog */}
      <Dialog open={openLoan} onOpenChange={setOpenLoan}>
        <DialogContent className="sm:max-w-md">
          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (!loanAmountValid) {
                notify.err("يرجى إدخال مبلغ سلفة صحيح");
                return;
              }
              if (
                advanceCapacityQ.isLoading ||
                advanceCapacityQ.isFetching ||
                advanceCapacityQ.isError ||
                !advanceCapacity ||
                advanceCapacity.blocked ||
                !loanMaxAvailable.gt(0)
              ) {
                notify.err("الحد المتاح غير جاهز لطلب سلفة جديدة");
                return;
              }
              if (loanOverAvailable) {
                notify.err(
                  `المبلغ يتجاوز الحد المتاح للموظف (${fmtAr(advanceCapacity.maxAvailable)})`,
                );
                return;
              }
              if (isOwner && loanExecMode === "REQUEST_AND_DISBURSE") {
                requestAndDisburseMut.mutate({
                  employeeId,
                  amount: loanAmountValue.toFixed(2),
                  reason: loanReason.trim() || undefined,
                  cashBucket: loanCashBucket,
                  clientRequestId: loanRequestIdRef.current,
                });
                return;
              }
              createLoanMut.mutate({
                employeeId,
                amount: loanAmountValue.toFixed(2),
                reason: loanReason.trim() || undefined,
                clientRequestId: loanRequestIdRef.current,
              });
            }}
          >
            <DialogHeader>
              <DialogTitle>تقديم طلب سلفة جديدة للموظف</DialogTitle>
            </DialogHeader>
            <div className="space-y-3 py-4 text-sm">
              <div className="space-y-1.5">
                <Label htmlFor="loan-amt">مبلغ السلفة المطلوب (د.ع)</Label>
                <MoneyInput
                  id="loan-amt"
                  placeholder="500,000"
                  value={loanAmount}
                  onChange={setLoanAmount}
                  decimals={0}
                  max={advanceCapacity?.maxAvailable}
                  expectedRange={{
                    min: 1,
                    max: loanMaxAvailable.toNumber(),
                  }}
                />
              </div>

              <div className="p-2.5 rounded bg-muted text-xs space-y-1">
                <div className="flex justify-between gap-3">
                  <span>الحد الأعلى المتاح حتى اليوم:</span>
                  <span className="font-bold tabular-nums" dir="ltr">
                    {fmtAr(advanceCapacity?.maxAvailable ?? 0)}
                  </span>
                </div>
                {advanceCapacityQ.data?.capacity && (
                  <dl className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-3 gap-y-1 border-t pt-2 text-muted-foreground">
                    <dt>الأجر المؤكد حتى اليوم</dt>
                    <dd dir="ltr">
                      {fmtAr(advanceCapacityQ.data.capacity.earnedCompensation)}
                    </dd>
                    <dt>إضافات معتمدة</dt>
                    <dd dir="ltr">
                      + {fmtAr(advanceCapacityQ.data.capacity.approvedAdditions)}
                    </dd>
                    <dt>استقطاعات إلزامية</dt>
                    <dd dir="ltr">
                      − {fmtAr(advanceCapacityQ.data.capacity.mandatoryDeductions)}
                    </dd>
                    <dt>سلف راتبية مصروفة لهذا الشهر</dt>
                    <dd dir="ltr">
                      − {fmtAr(advanceCapacityQ.data.capacity.existingSalaryAdvances)}
                    </dd>
                    <dt>ذمم أخرى وتاريخية محجوزة لحين المطابقة</dt>
                    <dd dir="ltr">
                      − {fmtAr(advanceCapacityQ.data.capacity.otherEmployeeDeductions)}
                    </dd>
                    <dt>طلبات هذا الشهر المحجوزة</dt>
                    <dd dir="ltr">
                      − {fmtAr(advanceCapacityQ.data.capacity.reservedRequests)}
                    </dd>
                  </dl>
                )}
                <p className="text-muted-foreground">
                  يُعاد التحقق عند الصرف، ويُخصم كامل المبلغ من راتب شهر{" "}
                  {advanceCapacityQ.data?.capacity.period || "الشهر الجاري"}.
                </p>
                {!!advanceCapacityQ.data?.capacity.excludedAttendanceDates.length && (
                  <p className="text-[var(--sem-warn)]" role="status">
                    استُبعدت مؤقتاً مساهمة الحضور للأيام المفتوحة أو غير المحسومة (
                    {advanceCapacityQ.data.capacity.excludedAttendanceDates.join(
                      "، ",
                    )}
                    )؛ وتبقى مصادر الأجر المؤكدة الأخرى محسوبة أعلاه.
                  </p>
                )}
                {advanceCapacityQ.data?.capacity.warnings.map((warning) => (
                  <p key={warning} className="text-[var(--sem-warn)]" role="status">
                    {warning}
                  </p>
                ))}
                {advanceCapacityQ.data?.capacity.blockers.map((blocker) => (
                  <p key={blocker} className="text-destructive">
                    {blocker}
                  </p>
                ))}
              </div>

              <div className="space-y-1.5">
                <Label htmlFor="loan-reason">سبب السلفة</Label>
                <Textarea
                  id="loan-reason"
                  placeholder="ظرف طارئ، علاج، مصاريف..."
                  value={loanReason}
                  onChange={(e) => setLoanReason(e.target.value)}
                  rows={2}
                />
              </div>

              {isOwner && (
                <div className="space-y-2 rounded border bg-muted/30 p-2.5">
                  <div className="space-y-1">
                    <Label htmlFor="loan-exec-mode">طريقة التنفيذ (صلاحية المالك)</Label>
                    <AppSelect
                      id="loan-exec-mode"
                      value={loanExecMode}
                      onValueChange={(v) =>
                        setLoanExecMode(
                          v as "REQUEST_ONLY" | "REQUEST_AND_DISBURSE",
                        )
                      }
                      className="w-full"
                    >
                      <option value="REQUEST_ONLY">
                        تسجيل طلب سلفة فقط (بلا صرف نقدي)
                      </option>
                      <option value="REQUEST_AND_DISBURSE">
                        طلب واعتماد وصرف فوري
                      </option>
                    </AppSelect>
                  </div>
                  {loanExecMode === "REQUEST_AND_DISBURSE" && (
                    <div className="space-y-1">
                      <Label htmlFor="loan-exec-bucket">مصدر الصرف الفوري</Label>
                      <AppSelect
                        id="loan-exec-bucket"
                        value={loanCashBucket}
                        onValueChange={(v) =>
                          setLoanCashBucket(v as LoanCashBucket)
                        }
                        className="w-full"
                      >
                        <option value="TREASURY">
                          {CASH_BUCKET_LABELS.TREASURY}
                        </option>
                        <option value="DRAWER">
                          {CASH_BUCKET_LABELS.DRAWER}
                        </option>
                      </AppSelect>
                    </div>
                  )}
                </div>
              )}
            </div>
            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                onClick={() => setOpenLoan(false)}
              >
                إلغاء
              </Button>
              <Button
                type="submit"
                disabled={
                  (isOwner && loanExecMode === "REQUEST_AND_DISBURSE"
                    ? !can("hrEnterprise.loans.requestAndDisburse")
                    : !can("hrEnterprise.loans.request")) ||
                  createLoanMut.isPending ||
                  requestAndDisburseMut.isPending ||
                  advanceCapacityQ.isLoading ||
                  advanceCapacityQ.isFetching ||
                  advanceCapacityQ.isError ||
                  !advanceCapacity ||
                  advanceCapacity.blocked ||
                  !loanMaxAvailable.gt(0) ||
                  !loanAmountValid ||
                  loanOverAvailable
                }
              >
                {createLoanMut.isPending || requestAndDisburseMut.isPending
                  ? ACTION_LABELS.saving
                  : isOwner && loanExecMode === "REQUEST_AND_DISBURSE"
                    ? "طلب واعتماد وصرف فوري"
                    : "ارسال الطلب"}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* Transfer Dialog */}
      <Dialog open={openTransfer} onOpenChange={setOpenTransfer}>
        <DialogContent className="sm:max-w-md">
          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (!transferDecisionNo.trim()) {
                notify.err("يرجى إدخال رقم القرار الإداري");
                return;
              }
              createTransferMut.mutate({
                employeeId,
                toBranchId: toBranchId ? Number(toBranchId) : undefined,
                toDepartment: toDepartment.trim() || undefined,
                toPosition: toPosition.trim() || undefined,
                decisionNumber: transferDecisionNo.trim(),
                transferDate,
                effectiveDate: transferEffectiveDate,
                reason: transferReason.trim() || undefined,
              });
            }}
          >
            <DialogHeader>
              <DialogTitle>تسجيل قرار نقل إداري</DialogTitle>
            </DialogHeader>
            <div className="space-y-3 py-4 text-sm">
              <div className="space-y-1.5">
                <Label htmlFor="transfer-dec">رقم القرار الإداري</Label>
                <Input
                  id="transfer-dec"
                  placeholder="مثال: TRF-2026-05"
                  value={transferDecisionNo}
                  onChange={(e) => setTransferDecisionNo(e.target.value)}
                  dir="ltr"
                  required
                />
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div className="space-y-1.5">
                  <Label htmlFor="trf-date">تاريخ القرار</Label>
                  <Input
                    id="trf-date"
                    type="date"
                    value={transferDate}
                    onChange={(e) => setTransferDate(e.target.value)}
                    required
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="trf-eff">تاريخ النفاذ</Label>
                  <Input
                    id="trf-eff"
                    type="date"
                    value={transferEffectiveDate}
                    onChange={(e) => setTransferEffectiveDate(e.target.value)}
                    required
                  />
                </div>
              </div>

              <div className="space-y-1.5">
                <Label htmlFor="to-branch">الفرع المنقول اليه</Label>
                <AppSelect
                  id="to-branch"
                  value={toBranchId}
                  onValueChange={setToBranchId}
                >
                  <option value="">الفرع الحالي دون تغيير</option>
                  {(branchesQ.data ?? [])
                    .filter((b) => b.isActive !== false)
                    .map((b) => (
                      <option key={b.id} value={String(b.id)}>
                        {b.name}
                      </option>
                    ))}
                </AppSelect>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div className="space-y-1.5">
                  <Label htmlFor="to-dept">القسم الجديد</Label>
                  <Input
                    id="to-dept"
                    placeholder="مثال: الحسابات"
                    value={toDepartment}
                    onChange={(e) => setToDepartment(e.target.value)}
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="to-pos">المسمى الجديد</Label>
                  <Input
                    id="to-pos"
                    placeholder="مثال: محاسب فرع"
                    value={toPosition}
                    onChange={(e) => setToPosition(e.target.value)}
                  />
                </div>
              </div>

              <div className="space-y-1.5">
                <Label htmlFor="trf-reason">أسباب ومبررات النقل</Label>
                <Textarea
                  id="trf-reason"
                  placeholder="حاجة العمل، تدوير وظيفي..."
                  value={transferReason}
                  onChange={(e) => setTransferReason(e.target.value)}
                  rows={2}
                />
              </div>
            </div>
            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                onClick={() => setOpenTransfer(false)}
              >
                إلغاء
              </Button>
              <Button
                type="submit"
                disabled={
                  !can("hrEnterprise.transfers.request") ||
                  createTransferMut.isPending
                }
              >
                {createTransferMut.isPending ? ACTION_LABELS.saving : "تسجيل القرار"}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* Spot Bonus Dialog */}
      <Dialog open={openSpotBonus} onOpenChange={setOpenSpotBonus}>
        <DialogContent className="sm:max-w-md">
          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (
                !bonusAmount ||
                Number(bonusAmount) <= 0 ||
                !bonusReason.trim()
              ) {
                notify.err("يرجى إدخال مبلغ وسبب المكافأة");
                return;
              }
              createBonusMut.mutate({
                employeeId,
                amount: bonusAmount,
                reason: bonusReason.trim(),
                decisionNumber: bonusDecisionNo.trim() || undefined,
                disbursementType: bonusDisbursementType,
              });
            }}
          >
            <DialogHeader>
              <DialogTitle>منح مكافأة فورية استثنائية</DialogTitle>
            </DialogHeader>
            <div className="space-y-3 py-4 text-sm">
              <div className="space-y-1.5">
                <Label htmlFor="bonus-amt">مبلغ المكافأة (د.ع)</Label>
                <MoneyInput
                  id="bonus-amt"
                  placeholder="150,000"
                  value={bonusAmount}
                  onChange={setBonusAmount}
                  decimals={0}
                />
              </div>

              <div className="space-y-1.5">
                <Label htmlFor="bonus-disb">قناة الصرف</Label>
                <AppSelect
                  id="bonus-disb"
                  value={bonusDisbursementType}
                  onValueChange={(v: any) => setBonusDisbursementType(v)}
                >
                  <option value="CASH_TREASURY">
                    صرف نقدي مباشر (درج الوردية أو الخزينة)
                  </option>
                  <option value="PAYROLL_ADDITION">
                    إضافة لبند مكافآت مسير الرواتب الشهري
                  </option>
                </AppSelect>
              </div>

              <div className="space-y-1.5">
                <Label htmlFor="bonus-dec">
                  رقم كتاب الشكر والتقدير / القرار
                </Label>
                <Input
                  id="bonus-dec"
                  placeholder="مثال: APP-2026-11"
                  value={bonusDecisionNo}
                  onChange={(e) => setBonusDecisionNo(e.target.value)}
                  dir="ltr"
                />
              </div>

              <div className="space-y-1.5">
                <Label htmlFor="bonus-rsn">سبب الاستحقاق والإنجاز</Label>
                <Textarea
                  id="bonus-rsn"
                  placeholder="جهود استثنائية في إتمام الجرد، تحقيق مستهدف قياسي..."
                  value={bonusReason}
                  onChange={(e) => setBonusReason(e.target.value)}
                  rows={2}
                  required
                />
              </div>
            </div>
            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                onClick={() => setOpenSpotBonus(false)}
              >
                إلغاء
              </Button>
              <Button
                type="submit"
                disabled={
                  !can("hrEnterprise.spotBonuses.create") ||
                  createBonusMut.isPending
                }
              >
                {createBonusMut.isPending ? "جاري الحفظ..." : "تسجيل المكافأة"}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {disburseTarget && (
        <AdvanceDisburseDialog
          open={!!disburseTarget}
          target={disburseTarget}
          isOwner={isOwner}
          onClose={() => setDisburseTarget(null)}
          onDisbursed={async () => {
            await Promise.all([
              utils.payroll.advancesList.invalidate({
                employeeId,
                period: loanPeriod,
              }),
              utils.payroll.advanceBalance.invalidate({ employeeId }),
            ]);
          }}
        />
      )}

      {expiredTarget && (
        <ExpiredAdvanceRemediationDialog
          open={!!expiredTarget}
          target={expiredTarget}
          isOwner={isOwner}
          onClose={() => setExpiredTarget(null)}
          onResolved={async () => {
            await Promise.all([
              utils.payroll.advancesList.invalidate({
                employeeId,
                period: loanPeriod,
              }),
              utils.payroll.advanceBalance.invalidate({ employeeId }),
            ]);
          }}
        />
      )}
    </Card>
  );
}
