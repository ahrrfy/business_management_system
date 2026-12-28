import { useCatalogPeopleOperationAccess } from "@/lib/catalogPeopleOperationAccess";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { MoneyInput } from "@/components/form/MoneyInput";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { AppSelect } from "@/components/ui/AppSelect";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { fmtDate } from "@/lib/date";
import { baghdadTodayYmd } from "@shared/hr";
import { iqd } from "@/lib/hr/ui";
import { notify } from "@/lib/notify";
import { trpc } from "@/lib/trpc";
import { ACTION_LABELS } from "@shared/actionLabels";
import { Briefcase, Plus } from "lucide-react";

const CONTRACT_TYPE_LABELS: Record<string, string> = {
  FIXED_TERM: "محدد المدة",
  INDEFINITE: "غير محدد المدة",
  PROBATION: "فترة تجربة",
  SEASONAL: "عمل موسمي",
  FULL_TIME: "دوام كامل",
  PART_TIME: "دوام جزئي",
};

export function EmployeeContractsTab({
  employeeId,
  defaultSalary,
  defaultAllowances,
  defaultJobTitle,
}: {
  employeeId: number;
  defaultSalary?: string | number | null;
  defaultAllowances?: string | number | null;
  defaultJobTitle?: string | null;
}) {
  const { can } = useCatalogPeopleOperationAccess();
  const utils = trpc.useUtils();
  const q = trpc.hrEnterprise.contracts.list.useQuery({ employeeId }, { enabled: can("hrEnterprise.contracts.list") });
  const empQ = trpc.employees.get.useQuery(
    { id: employeeId },
    { enabled: can("employees.get") && (defaultAllowances === undefined || defaultJobTitle === undefined) },
  );
  const resolvedDefaultSalary = defaultSalary !== undefined ? String(defaultSalary ?? "") : String(empQ.data?.salary ?? "");
  const resolvedDefaultAllowances = defaultAllowances !== undefined ? String(defaultAllowances ?? "0") : String(empQ.data?.allowances ?? "0");
  const resolvedDefaultJobTitle = defaultJobTitle !== undefined ? String(defaultJobTitle ?? "") : String(empQ.data?.position ?? "");
  const [open, setOpen] = useState(false);
  const [renewOpen, setRenewOpen] = useState(false);
  const [terminateOpen, setTerminateOpen] = useState(false);
  const [cancelDraftOpen, setCancelDraftOpen] = useState(false);
  const [selectedContract, setSelectedContract] = useState<any>(null);
  const [renewEndDate, setRenewEndDate] = useState("");
  const [renewStartDate, setRenewStartDate] = useState("");
  const [renewBasicSalary, setRenewBasicSalary] = useState("");
  const [renewJobTitle, setRenewJobTitle] = useState("");
  const [terminateReason, setTerminateReason] = useState("");
  const [cancelDraftReason, setCancelDraftReason] = useState("");
  const [contractType, setContractType] = useState<string>("FIXED_TERM");
  const [contractNumber, setContractNumber] = useState("");
  const [startDate, setStartDate] = useState(() => baghdadTodayYmd());
  const [endDate, setEndDate] = useState("");
  const [probationEndDate, setProbationEndDate] = useState("");
  const [jobTitle, setJobTitle] = useState(resolvedDefaultJobTitle);
  const [basicSalary, setBasicSalary] = useState(resolvedDefaultSalary);
  const [allowances, setAllowances] = useState(resolvedDefaultAllowances);
  const [terms, setTerms] = useState("");
  const cancellingScheduled = selectedContract?.status === "DRAFT" && selectedContract.approvedAt != null;

  const createMut = trpc.hrEnterprise.contracts.create.useMutation({
    onSuccess: async () => {
      notify.ok("تم تسجيل العقد بنجاح");
      setOpen(false);
      setContractNumber("");
      setTerms("");
      await utils.hrEnterprise.contracts.list.invalidate({ employeeId });
    },
    onError: (err) => notify.err(err),
  });

  const approveMut = trpc.hrEnterprise.contracts.approve.useMutation({
    onSuccess: async (result) => {
      notify.ok(result.status === "SCHEDULED" ? "تم اعتماد العقد؛ يبدأ تطبيقه عند حلول تاريخ السريان" : "تم تفعيل واعتماد العقد بنجاح");
      await Promise.all([
        utils.hrEnterprise.contracts.list.invalidate({ employeeId }),
        utils.employees.get.invalidate({ id: employeeId }),
        utils.decisions?.inbox?.invalidate?.(),
      ]);
    },
    onError: (err) => notify.err(err),
  });

  const cancelDraftMut = trpc.hrEnterprise.contracts.cancel.useMutation({
    onSuccess: async () => {
      notify.ok("تم إلغاء مسودة العقد بنجاح");
      setCancelDraftOpen(false);
      setSelectedContract(null);
      setCancelDraftReason("");
      await Promise.all([
        utils.hrEnterprise.contracts.list.invalidate({ employeeId }),
        utils.decisions?.inbox?.invalidate?.(),
      ]);
    },
    onError: (err) => notify.err(err),
  });

  const renewMut = trpc.hrEnterprise.contracts.renew.useMutation({
    onSuccess: async () => {
      notify.ok("تم حفظ مسودة التجديد؛ يلزم اعتمادها قبل تطبيق الأجر في تاريخ السريان");
      setRenewOpen(false);
      setSelectedContract(null);
      await utils.hrEnterprise.contracts.list.invalidate({ employeeId });
    },
    onError: (err) => notify.err(err),
  });

  const terminateMut = trpc.hrEnterprise.contracts.terminate.useMutation({
    onSuccess: async (result) => {
      notify.ok(result.cancelledScheduled ? "تم إلغاء العقد المؤجل دون تغيير الأجر الحالي" : "تم إنهاء العقد بنجاح");
      setTerminateOpen(false);
      setSelectedContract(null);
      await Promise.all([
        utils.hrEnterprise.contracts.list.invalidate({ employeeId }),
        utils.employees.get.invalidate({ id: employeeId }),
      ]);
    },
    onError: (err) => notify.err(err),
  });

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!startDate) {
      notify.err("يرجى تحديد تاريخ بداية العقد");
      return;
    }
    createMut.mutate({
      employeeId,
      contractType: contractType as any,
      contractNumber: contractNumber.trim() || undefined,
      startDate,
      endDate: endDate || undefined,
      probationEndDate: probationEndDate || undefined,
      jobTitle: jobTitle.trim() || undefined,
      basicSalary: basicSalary || undefined,
      allowances: allowances !== "" ? allowances : resolvedDefaultAllowances,
      terms: terms.trim() || undefined,
    });
  };

  const getStatusBadge = (status: string, approvedAt?: unknown) => {
    switch (status) {
      case "ACTIVE":
        return <span className="inline-flex items-center px-2 py-0.5 rounded text-xs font-medium badge-status-active">ساري</span>;
      case "DRAFT":
        return <span className="inline-flex items-center px-2 py-0.5 rounded text-xs font-medium badge-status-pending">مسودة</span>;
      case "SCHEDULED":
        return <span className="inline-flex items-center px-2 py-0.5 rounded text-xs font-medium badge-status-pending">معتمد بانتظار السريان</span>;
      case "DUE":
        return <span className="inline-flex items-center px-2 py-0.5 rounded text-xs font-medium badge-status-pending">معتمد بانتظار معالجة السريان</span>;
      case "RENEWED":
        return <span className="inline-flex items-center px-2 py-0.5 rounded text-xs font-medium bg-primary/10 text-primary">مجدد</span>;
      case "TERMINATED":
        return (
          <span className="inline-flex items-center px-2 py-0.5 rounded text-xs font-medium badge-status-cancelled">
            {approvedAt == null ? "مسودة ملغاة" : "منتهي"}
          </span>
        );
      case "EXPIRED":
        return <span className="inline-flex items-center px-2 py-0.5 rounded text-xs font-medium badge-status-cancelled">منتهي</span>;
      default:
        return <span>{status}</span>;
    }
  };

  return (
    <Card>
      <CardHeader className="flex flex-row items-center justify-between pb-3">
        <div>
          <CardTitle className="text-base flex items-center gap-2">
            <Briefcase className="h-4 w-4 text-primary" />
            عقود العمل وفترات التجربة
          </CardTitle>
          <p className="text-xs text-muted-foreground mt-1">
            حوكمة عقود العمل وتتبع فترات التجربة القانونية (الحد الأقصى 3 أشهر بموجب المادة 33 من قانون العمل العراقي).
          </p>
        </div>
        <Button
          size="sm"
          onClick={() => {
            setBasicSalary(resolvedDefaultSalary);
            setAllowances(resolvedDefaultAllowances);
            setJobTitle(resolvedDefaultJobTitle);
            setOpen(true);
          }}
          className="gap-1.5"
          disabled={!can("hrEnterprise.contracts.create")}
        >
          <Plus className="h-4 w-4" />
          تسجيل عقد جديد
        </Button>
      </CardHeader>
      <CardContent className="p-0">
        {q.isLoading ? (
          <div className="p-6 text-center text-sm text-muted-foreground">جاري تحميل العقود...</div>
        ) : !q.data || q.data.length === 0 ? (
          <div className="p-8 text-center text-sm text-muted-foreground">
            لا توجد عقود مسجلة لهذا الموظف حتى الآن.
          </div>
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>نوع العقد</TableHead>
                <TableHead>رقم العقد</TableHead>
                <TableHead>تاريخ البداية</TableHead>
                <TableHead>تاريخ الانتهاء</TableHead>
                <TableHead>نهاية التجربة</TableHead>
                <TableHead>الراتب الأساسي</TableHead>
                <TableHead>الحالة</TableHead>
                <TableHead className="w-36">إجراء</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {q.data.map((c) => (
                <TableRow key={c.id}>
                  <TableCell className="font-medium text-xs">
                    {CONTRACT_TYPE_LABELS[c.contractType] ?? c.contractType}
                  </TableCell>
                  <TableCell dir="ltr" className="text-start font-mono text-xs">
                    {c.contractNumber || "—"}
                  </TableCell>
                  <TableCell dir="ltr" className="text-start text-xs">
                    {fmtDate(c.startDate)}
                  </TableCell>
                  <TableCell dir="ltr" className="text-start text-xs">
                    {fmtDate(c.endDate)}
                  </TableCell>
                  <TableCell dir="ltr" className="text-start text-xs">
                    {fmtDate(c.probationEndDate)}
                  </TableCell>
                  <TableCell dir="ltr" className="text-start text-xs tabular-nums">
                    {c.basicSalary ? iqd(c.basicSalary) : "—"}
                  </TableCell>
                  <TableCell>{getStatusBadge(c.displayStatus, c.approvedAt)}</TableCell>
                  <TableCell>
                    <div className="flex items-center gap-1">
                      {c.status === "DRAFT" && !c.approvedAt && (
                        <>
                          <Button
                            variant="outline"
                            size="sm"
                            className="h-7 text-xs"
                            disabled={!can("hrEnterprise.contracts.approve") || (approveMut.isPending)}
                            onClick={() => approveMut.mutate({ id: c.id })}
                          >
                            اعتماد
                          </Button>
                          <Button
                            variant="ghost"
                            size="sm"
                            className="h-7 text-xs text-destructive hover:text-destructive"
                            disabled={
                              !(can("hrEnterprise.contracts.cancel") || can("hrEnterprise.contracts.terminate")) ||
                              cancelDraftMut.isPending
                            }
                            onClick={() => {
                              setSelectedContract(c);
                              setCancelDraftReason("");
                              setCancelDraftOpen(true);
                            }}
                          >
                            إلغاء المسودة
                          </Button>
                        </>
                      )}
                      {(c.status === "ACTIVE" || c.status === "EXPIRED") && (
                        <Button
                          variant="outline"
                          size="sm"
                          className="h-7 text-xs"
                          onClick={() => {
                            setSelectedContract(c);
                            setRenewStartDate(c.endDate || new Date().toISOString().slice(0, 10));
                            setRenewEndDate("");
                            setRenewBasicSalary(c.basicSalary || "");
                            setRenewJobTitle(c.jobTitle || "");
                            setRenewOpen(true);
                          }} disabled={!can("hrEnterprise.contracts.renew")}
                        >
                          تجديد
                        </Button>
                      )}
                      {(c.status === "ACTIVE" || (c.status === "DRAFT" && c.approvedAt != null)) && (
                        <Button
                          variant="ghost"
                          size="sm"
                          className="h-7 text-xs text-destructive hover:text-destructive"
                          onClick={() => {
                            setSelectedContract(c);
                            setTerminateReason("");
                            setTerminateOpen(true);
                          }} disabled={!can("hrEnterprise.contracts.terminate")}
                        >
                          {c.status === "DRAFT" ? "إلغاء العقد المؤجل" : "إنهاء"}
                        </Button>
                      )}
                    </div>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </CardContent>

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="sm:max-w-lg">
          <form onSubmit={handleSubmit}>
            <DialogHeader>
              <DialogTitle>تسجيل عقد عمل جديد</DialogTitle>
            </DialogHeader>
            <div className="space-y-3 py-4 text-sm">
              <div className="grid grid-cols-2 gap-3">
                <div className="space-y-1.5">
                  <Label htmlFor="contract-type">نوع العقد</Label>
                  <AppSelect id="contract-type" value={contractType} onValueChange={setContractType}>
                    <option value="FIXED_TERM">محدد المدة</option>
                    <option value="INDEFINITE">غير محدد المدة (دائمي)</option>
                    <option value="PROBATION">عقد تجربة أولي</option>
                    <option value="SEASONAL">موسمي / مؤقت</option>
                  </AppSelect>
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="contract-no">رقم العقد</Label>
                  <Input
                    id="contract-no"
                    placeholder="مثال: CNT-2026-001"
                    value={contractNumber}
                    onChange={(e) => setContractNumber(e.target.value)}
                    dir="ltr"
                  />
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div className="space-y-1.5">
                  <Label htmlFor="contract-start">تاريخ بداية العقد</Label>
                  <Input
                    id="contract-start"
                    type="date"
                    value={startDate}
                    onChange={(e) => setStartDate(e.target.value)}
                    required
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="contract-end">تاريخ الانتهاء</Label>
                  <Input
                    id="contract-end"
                    type="date"
                    value={endDate}
                    onChange={(e) => setEndDate(e.target.value)}
                  />
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div className="space-y-1.5">
                  <Label htmlFor="contract-job-title">المسمى الوظيفي في العقد</Label>
                  <Input
                    id="contract-job-title"
                    placeholder="مثال: محاسب فرع"
                    value={jobTitle}
                    onChange={(e) => setJobTitle(e.target.value)}
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="contract-probation">
                    نهاية التجربة (اقصاها 3 اشهر)
                  </Label>
                  <Input
                    id="contract-probation"
                    type="date"
                    value={probationEndDate}
                    onChange={(e) => setProbationEndDate(e.target.value)}
                  />
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div className="space-y-1.5">
                  <Label htmlFor="contract-salary">الراتب الأساسي الشهري (د.ع)</Label>
                  <MoneyInput
                    id="contract-salary"
                    placeholder="900,000"
                    value={basicSalary}
                    onChange={setBasicSalary}
                    decimals={0}
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="contract-allowances">البدلات الشهرية (د.ع)</Label>
                  <MoneyInput
                    id="contract-allowances"
                    placeholder="150,000"
                    value={allowances}
                    onChange={setAllowances}
                    decimals={0}
                  />
                </div>
              </div>

              <div className="space-y-1.5">
                <Label htmlFor="contract-terms">الشروط والأحكام الخاصة</Label>
                <Textarea
                  id="contract-terms"
                  placeholder="أي بنود أو شروط إضافية ملحقة بالعقد"
                  value={terms}
                  onChange={(e) => setTerms(e.target.value)}
                  rows={2}
                />
              </div>
            </div>
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setOpen(false)}>إلغاء</Button>
              <Button type="submit" disabled={!can("hrEnterprise.contracts.create") || (createMut.isPending)}>{createMut.isPending ? "جاري الحفظ..." : "تسجيل العقد"}</Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      <Dialog open={renewOpen} onOpenChange={setRenewOpen}>
        <DialogContent className="sm:max-w-md">
          <form onSubmit={(e) => {
            e.preventDefault();
            if (!selectedContract) return;
            renewMut.mutate({
              id: selectedContract.id,
              startDate: renewStartDate || undefined,
              endDate: renewEndDate || undefined,
              basicSalary: renewBasicSalary || undefined,
              jobTitle: renewJobTitle.trim() || undefined,
            });
          }}>
            <DialogHeader><DialogTitle>تجديد عقد العمل</DialogTitle></DialogHeader>
            <div className="space-y-3 py-4 text-sm">
              <p className="text-muted-foreground text-xs">يُحفظ التجديد مسودة للمراجعة المستقلة، ويُطبّق الأجر بعد الاعتماد عند حلول تاريخ السريان.</p>
              <div className="space-y-1.5">
                <Label htmlFor="renew-start">تاريخ سريان التجديد</Label>
                <Input id="renew-start" type="date" value={renewStartDate} onChange={(e) => setRenewStartDate(e.target.value)} required />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="renew-end">تاريخ الانتهاء الجديد</Label>
                <Input id="renew-end" type="date" min={renewStartDate || undefined} value={renewEndDate} onChange={(e) => setRenewEndDate(e.target.value)} />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="renew-salary">الراتب الأساسي الجديد (اختياري)</Label>
                <MoneyInput id="renew-salary" value={renewBasicSalary} onChange={setRenewBasicSalary} decimals={0} />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="renew-title">المسمى الوظيفي الجديد (اختياري)</Label>
                <Input id="renew-title" value={renewJobTitle} onChange={(e) => setRenewJobTitle(e.target.value)} />
              </div>
            </div>
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setRenewOpen(false)}>إلغاء</Button>
              <Button type="submit" disabled={!can("hrEnterprise.contracts.renew") || (renewMut.isPending)}>{renewMut.isPending ? "جاري التجديد..." : "تأكيد التجديد"}</Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      <Dialog
        open={cancelDraftOpen}
        onOpenChange={(next) => {
          if (!next && !cancelDraftMut.isPending) {
            setCancelDraftOpen(false);
            setCancelDraftReason("");
          }
        }}
      >
        <DialogContent className="sm:max-w-md" dir="rtl">
          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (!selectedContract || cancelDraftReason.trim().length < 3) return;
              cancelDraftMut.mutate({
                id: selectedContract.id,
                reason: cancelDraftReason.trim(),
              });
            }}
          >
            <DialogHeader>
              <DialogTitle>إلغاء مسودة العقد</DialogTitle>
            </DialogHeader>
            <div className="space-y-3 py-4 text-sm">
              <p className="text-muted-foreground text-xs">
                تُلغى مسودة العقد غير المعتمدة دون التأثير على العقد الساري أو بيانات الراتب الحالية للموظف.
              </p>
              <div className="space-y-1.5">
                <Label htmlFor="cancel-draft-reason">سبب إلغاء المسودة</Label>
                <Textarea
                  id="cancel-draft-reason"
                  placeholder="اكتب سبب إلغاء مسودة العقد (3 أحرف على الأقل)"
                  value={cancelDraftReason}
                  onChange={(e) => setCancelDraftReason(e.target.value)}
                  rows={3}
                  maxLength={500}
                  required
                />
              </div>
            </div>
            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                disabled={cancelDraftMut.isPending}
                onClick={() => {
                  setCancelDraftOpen(false);
                  setCancelDraftReason("");
                }}
              >
                تراجع
              </Button>
              <Button
                type="submit"
                variant="destructive"
                disabled={
                  !(can("hrEnterprise.contracts.cancel") || can("hrEnterprise.contracts.terminate")) ||
                  cancelDraftMut.isPending ||
                  cancelDraftReason.trim().length < 3
                }
              >
                {cancelDraftMut.isPending ? ACTION_LABELS.saving : "تأكيد إلغاء المسودة"}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      <Dialog open={terminateOpen} onOpenChange={setTerminateOpen}>
        <DialogContent className="sm:max-w-md">
          <form onSubmit={(e) => {
            e.preventDefault();
            if (!selectedContract) return;
            terminateMut.mutate({ id: selectedContract.id, reason: terminateReason.trim() || undefined, cancelScheduledOnly: cancellingScheduled });
          }}>
            <DialogHeader><DialogTitle>{cancellingScheduled ? "إلغاء العقد المؤجل" : "إنهاء عقد العمل"}</DialogTitle></DialogHeader>
            <div className="space-y-3 py-4 text-sm">
              <p className="text-muted-foreground text-xs">{cancellingScheduled ? "سيُلغى هذا العقد المؤجل مع توثيق السبب، ويبقى الأجر والعقد الساري كما هما." : "سيُنهى العقد بتاريخ اليوم وتُلغى مسودات وتجديدات الموظف المؤجلة المرتبطة به لمنع تطبيقها لاحقاً."}</p>
              <div className="space-y-1.5">
                <Label htmlFor="terminate-reason">{cancellingScheduled ? "سبب إلغاء العقد المؤجل" : "سبب الإنهاء (اختياري)"}</Label>
                <Textarea id="terminate-reason" placeholder="سبب إنهاء العقد أو الملاحظات" value={terminateReason} onChange={(e) => setTerminateReason(e.target.value)} rows={2} required={cancellingScheduled} />
              </div>
            </div>
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setTerminateOpen(false)}>إلغاء</Button>
              <Button type="submit" variant="destructive" disabled={!can("hrEnterprise.contracts.terminate") || (terminateMut.isPending)}>{terminateMut.isPending ? "جاري الإنهاء..." : cancellingScheduled ? "تأكيد إلغاء العقد المؤجل" : "تأكيد إنهاء العقد"}</Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </Card>
  );
}
