import { useCatalogPeopleOperationAccess } from "@/lib/catalogPeopleOperationAccess";
import { BarcodeDisplay } from "@/components/BarcodeDisplay";
import { DeviceLinkCard } from "@/components/hr/DeviceLinkCard";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { UsagePanel } from "@/components/UsagePanel";
import { DataTable } from "@/components/data-table/DataTable";
import type { ColumnDef } from "@tanstack/react-table";
import { confirm } from "@/lib/confirm";
import { fmtDate } from "@/lib/date";
import { EmpAvatar, EmploymentStatusBadge } from "@/lib/hr/ui";
import { notify } from "@/lib/notify";
import { trpc } from "@/lib/trpc";
import { type EmployeeEducation, payTypeLabel } from "@shared/hr";
import { ACTION_LABELS } from "@shared/actionLabels";
import { lazy, Suspense, useEffect, useState } from "react";
import { AlertTriangle } from "lucide-react";
import { Link, useLocation, useParams, useSearch } from "wouter";
import { PageHeader } from "@/components/PageHeader";

const EmployeeCompensationHubTab = lazy(() =>
  import("@/components/hr/EmployeeCompensationHubTab").then((m) => ({
    default: m.EmployeeCompensationHubTab,
  })),
);
const EmployeeStatementCard = lazy(() =>
  import("@/components/hr/EmployeeStatementCard").then((m) => ({
    default: m.EmployeeStatementCard,
  })),
);
const EmployeeDocumentsTab = lazy(() =>
  import("@/components/hr/EmployeeDocumentsTab").then((m) => ({
    default: m.EmployeeDocumentsTab,
  })),
);
const EmployeeContractsTab = lazy(() =>
  import("@/components/hr/EmployeeContractsTab").then((m) => ({
    default: m.EmployeeContractsTab,
  })),
);
const EmployeeCustodyTab = lazy(() =>
  import("@/components/hr/EmployeeCustodyTab").then((m) => ({
    default: m.EmployeeCustodyTab,
  })),
);
const EmployeeTransfersPanel = lazy(() =>
  import("@/components/hr/EmployeeTransfersPanel").then((m) => ({
    default: m.EmployeeTransfersPanel,
  })),
);

function TabSectionFallback() {
  return <div className="p-4 text-xs text-muted-foreground">{ACTION_LABELS.loading}</div>;
}

/** أعمدة المؤهلات الدراسية — قائمةُ صفوفٍ متجانسة داخل تبويب البيانات الشخصية والوثائق. */
const educationColumns: ColumnDef<EmployeeEducation, unknown>[] = [
  { id: "degree", header: "الشهادة", accessorFn: (r) => r.degree, cell: ({ row }) => row.original.degree },
  { id: "major", header: "التخصص", accessorFn: (r) => r.major ?? "—", cell: ({ row }) => row.original.major ?? "—" },
  { id: "school", header: "الجهة", accessorFn: (r) => r.school ?? "—", meta: { width: "wide" }, cell: ({ row }) => row.original.school ?? "—" },
  { id: "year", header: "السنة", accessorFn: (r) => r.year ?? "—", meta: { kind: "number", align: "start" }, cell: ({ row }) => row.original.year ?? "—" },
  { id: "gpa", header: "التقدير", accessorFn: (r) => r.gpa ?? "—", cell: ({ row }) => row.original.gpa ?? "—" },
];

function Field({ label, value, dir }: { label: string; value: React.ReactNode; dir?: "ltr" | "rtl" }) {
  return (
    <div>
      <div className="text-muted-foreground text-xs">{label}</div>
      <div dir={dir} className={dir === "ltr" ? "text-right tabular-nums" : undefined}>
        {value ?? "—"}
      </div>
    </div>
  );
}

const VALID_EMPLOYEE_TABS = ["compensation", "overview", "contracts", "custody", "profile"] as const;

export default function EmployeeDetail() {
  const { can } = useCatalogPeopleOperationAccess();
  const params = useParams();
  const id = Number(params.id);
  const [, navigate] = useLocation();
  const search = useSearch();
  const utils = trpc.useUtils();
  const q = trpc.employees.get.useQuery({ id }, { enabled: can("employees.get") && Number.isFinite(id) });
  const usage = trpc.employees.usage.useQuery({ id }, { enabled: can("employees.usage") && Number.isFinite(id) });
  const me = trpc.auth.me.useQuery();
  const isAdmin = me.data?.role === "admin";
  const isOwner = me.data?.isOwner === true;
  const parseTabFromSearch = (s: string) => {
    const requested = new URLSearchParams(s).get("tab");
    return requested && (VALID_EMPLOYEE_TABS as readonly string[]).includes(requested)
      ? requested
      : "compensation";
  };
  const [tab, setTabState] = useState(() => parseTabFromSearch(search));
  useEffect(() => {
    const next = parseTabFromSearch(search);
    setTabState(next);
  }, [search]);
  const setTab = (next: string) => {
    setTabState(next);
    if (typeof window !== "undefined") {
      const sp = new URLSearchParams(window.location.search);
      if (next === "compensation") sp.delete("tab");
      else sp.set("tab", next);
      const qs = sp.toString();
      window.history.replaceState(null, "", qs ? `${window.location.pathname}?${qs}` : window.location.pathname);
    }
  };

  const refresh = async () => {
    await Promise.all([utils.employees.get.invalidate({ id }), utils.employees.list.invalidate()]);
  };
  const setStatus = trpc.employees.setStatus.useMutation({
    onSuccess: async (r) => {
      const restored = r?.deviceLinksRestored ?? 0;
      notify.ok(`تم تحديث حالة التوظيف${restored ? ` — وأُعيد تفعيل ربطه بجهاز الحضور (${restored})` : ""}`);
      await refresh();
    },
    onError: (e) => notify.err(e),
  });
  const del = trpc.employees.delete.useMutation({
    onSuccess: async () => {
      notify.ok("تم حذف الموظف نهائياً");
      await utils.employees.list.invalidate();
      navigate("/hr/employees");
    },
    onError: (e) => notify.err(e),
  });

  if (q.isLoading) return <div className="p-10 text-center text-muted-foreground">{ACTION_LABELS.loading}</div>;
  if (q.error) return <div className="p-10 text-center text-destructive">تعذّر تحميل الموظف: {q.error.message}</div>;
  const e = q.data;
  if (!e) return <div className="p-10 text-center text-muted-foreground">الموظف غير موجود. <Link href="/hr/employees" className="text-primary">رجوع للقائمة</Link></div>;

  const dayRates = (e.dayRates && typeof e.dayRates === "object" ? e.dayRates : {}) as Record<string, number>;
  const education = (Array.isArray(e.education) ? e.education : []) as EmployeeEducation[];
  const isTerminated = e.employmentStatus === "terminated";

  return (
    <div className="space-y-3 max-w-7xl">
      <PageHeader
        title="بطاقة الموظف"
        backHref="/hr/employees"
        backLabel="رجوع للموظفين"
      />

      {/* ترويسة الموظف */}
      <Card>
        <CardContent className="p-3 flex items-center justify-between flex-wrap gap-2.5">
          <div className="flex items-center gap-2.5">
            <EmpAvatar name={e.fullName} color={e.colorTag} photoUrl={e.photoUrl} sizePx={44} />
            <div>
              <div className="text-base font-bold leading-tight">{e.fullName}</div>
              <div className="flex items-center gap-1.5 mt-0.5 text-xs text-muted-foreground flex-wrap">
                {e.position && <span>{e.position}</span>}
                {e.department && <><span>·</span><span>{e.department}</span></>}
                {e.branchName && <><span>·</span><span>{e.branchName}</span></>}
                <span>·</span>
                <EmploymentStatusBadge status={e.employmentStatus} />
              </div>
            </div>
          </div>
          <div className="flex items-center gap-1.5 flex-wrap">
            {can("employees.update") && (
              <Button asChild variant="outline" size="sm">
                <Link href={`/hr/employees/${id}/edit`}>تعديل</Link>
              </Button>
            )}
            {can("employees.clearance") && (
              <Button asChild variant="outline" size="sm">
                <Link href={`/hr/offboarding?employee=${id}`}>فحص إخلاء الطرف</Link>
              </Button>
            )}
            {e.employmentStatus === "active" ? (
              <Button
                variant="outline"
                size="sm"
                disabled={!can("employees.setStatus") || setStatus.isPending}
                onClick={async () => {
                  if (!(await confirm({
                    variant: "warning",
                    title: "وضع الموظف في إجازة",
                    description: `سيُوسَم «${e.fullName}» «في إجازة»: يختفي من منتقي تسجيل الحضور اليدوي ومن قائمة المدراء المرشّحين، ويُمنع تسجيل عهدة جديدة عليه. أعِده من الزرّ نفسه متى رجع.`,
                    confirmText: "وضع بإجازة",
                  }))) return;
                  setStatus.mutate({ id, status: "leave" });
                }}
              >وضع بإجازة</Button>
            ) : (
              <Button
                variant="outline"
                size="sm"
                disabled={!can("employees.setStatus") || setStatus.isPending}
                onClick={async () => {
                  if (!(await confirm({
                    variant: "info",
                    title: "إعادة الموظف للعمل",
                    description: isTerminated
                      ? `إعادة «${e.fullName}» إلى الخدمة الفعّالة؟ يُرفَع حدُّ ربطه بجهاز الحضور فتعود بصماته تُسجَّل.`
                      : `إنهاء إجازة «${e.fullName}» وإعادته إلى رأس العمل؟ يعود إلى منتقي الحضور اليدوي وقائمة المدراء المرشّحين، ويُسمح بتسجيل العهدة عليه.`,
                    confirmText: "إعادة للعمل",
                  }))) return;
                  setStatus.mutate({ id, status: "active" });
                }}
              >إعادة للعمل</Button>
            )}
            {!isTerminated && can("promotions.createTermination") && (
              <Button asChild variant="outline" size="sm" className="text-destructive">
                <Link
                  href={`/hr?tab=promotions&sub=terminations&employee=${id}`}
                  title="يُنفَّذ من مسار إنهاء الخدمة الرسميّ — بتسوية مستحقات واعتماد ثانٍ"
                >
                  إنهاء الخدمة
                </Link>
              </Button>
            )}
          </div>
        </CardContent>
      </Card>

      {e.pendingTermination && (
        <Card
          role="region"
          aria-label="إجراء إنهاء خدمة قيد التنفيذ"
          className="border-[var(--sem-warn)]/40 bg-[var(--sem-warn-bg)]"
        >
          <CardContent className="p-3 flex flex-wrap items-center justify-between gap-2 text-xs">
            <div className="flex items-center gap-2 font-medium text-[var(--sem-warn)]">
              <AlertTriangle className="size-4 shrink-0" aria-hidden />
              <span>
                يوجد إجراء إنهاء خدمة قيد التنفيذ — آخر يوم عمل:{" "}
                <span dir="ltr" className="tabular-nums">
                  {e.pendingTermination.lastDay}
                </span>
              </span>
            </div>
            <Link
              href={`/hr?tab=promotions&sub=terminations&employee=${id}`}
              className="font-medium text-primary underline underline-offset-2"
            >
              مراجعة وإكمال إنهاء الخدمة
            </Link>
          </CardContent>
        </Card>
      )}

      {/* 5 تبويبات مسطّحة نظيفة (قرار المالك 6) */}
      <Tabs value={tab} onValueChange={setTab}>
        <TabsList>
          <TabsTrigger value="compensation">الراتب والسلف والعمليات</TabsTrigger>
          <TabsTrigger value="overview">نظرة عامة والحضور</TabsTrigger>
          <TabsTrigger value="contracts">العقود والتنقلات</TabsTrigger>
          <TabsTrigger value="custody">العهد والمعدات</TabsTrigger>
          <TabsTrigger value="profile">البيانات الشخصية والوثائق</TabsTrigger>
        </TabsList>

        <TabsContent value="compensation" className="space-y-3">
          <Suspense fallback={<TabSectionFallback />}>
            <EmployeeCompensationHubTab
              employeeId={id}
              employeeName={e.fullName}
              branchName={e.branchName ?? null}
              jobTitle={e.position ?? null}
              branchId={e.branchId ?? null}
              payType={e.payType}
              basicSalary={e.salary}
              allowances={e.allowances}
              dayRates={dayRates}
              annualLeaveBalance={e.annualLeaveBalance}
              currentUserId={me.data?.id}
            />
          </Suspense>
        </TabsContent>

        <TabsContent value="overview" className="space-y-3">
          <div className="grid grid-cols-1 lg:grid-cols-3 gap-3">
            <Card className="lg:col-span-2">
              <CardContent className="p-3.5 grid grid-cols-2 md:grid-cols-3 gap-3 text-sm">
                <Field label="القسم" value={e.department} />
                <Field label="المسمى الوظيفي" value={e.position} />
                <Field label="الفرع" value={e.branchName} />
                <Field label="المدير المباشر" value={e.managerName} />
                <Field label="تاريخ المباشرة" value={fmtDate(e.hireDate)} dir="ltr" />
                <Field label="طريقة الأجر" value={payTypeLabel(e.payType)} />
                <Field label="الهاتف" value={e.phone} dir="ltr" />
                <Field label="البريد الإلكتروني" value={e.email} dir="ltr" />
                <Field label="العنوان" value={[e.governorate, e.district, e.addressLandmark].filter(Boolean).join(" / ") || "—"} />
                <Field label="رصيد الإجازة السنوية" value={`${e.annualLeaveBalance ?? 0} يوم`} />
                <Field label="رصيد الإجازة المرضية" value={`${e.sickLeaveBalance ?? 0} يوم`} />
                {isTerminated && <Field label="تاريخ إنهاء الخدمة" value={fmtDate(e.terminationDate)} dir="ltr" />}
                {isTerminated && e.terminationReason && <Field label="سبب إنهاء الخدمة" value={e.terminationReason} />}
              </CardContent>
            </Card>
            <Card>
              <CardHeader className="py-2.5"><CardTitle className="text-sm">بطاقة الموظف</CardTitle></CardHeader>
              <CardContent className="flex flex-col items-center gap-2 py-2">
                <BarcodeDisplay barcodeSet={{ barcode128: `EMP-${e.id}`, qrPayload: `EMP-${e.id}`, displayLabel: `${e.fullName}\nEMP-${e.id}` }} size="md" showCode128={false} />
              </CardContent>
            </Card>
          </div>

          <Suspense fallback={<TabSectionFallback />}>
            <EmployeeStatementCard employeeId={id} phone={e.phone} />
          </Suspense>

          <DeviceLinkCard employeeId={id} employeeName={e.fullName} hireDate={e.hireDate} links={e.deviceLinks ?? []} isTerminated={isTerminated} onChanged={refresh} />

          <Card className="border-destructive/40">
            <CardHeader className="py-2.5"><CardTitle className="text-sm text-destructive">أدوات الموظف — الحذف النهائي</CardTitle></CardHeader>
            <CardContent className="space-y-2.5 p-3.5 pt-0">
              {e.userId ? (
                <div className="flex items-center gap-2 text-xs">
                  <span className="text-muted-foreground">حساب المستخدم المرتبط:</span>
                  {isAdmin ? (
                    <Link href={`/users/${e.userId}/edit`} className="text-primary underline">فتح حساب المستخدم #{e.userId}</Link>
                  ) : (
                    <span>مستخدم #{e.userId} <span className="text-xs text-muted-foreground">(إدارته للإدارة فقط)</span></span>
                  )}
                </div>
              ) : (
                <p className="text-xs text-muted-foreground">لا حساب مستخدم مرتبط بهذا الموظف.</p>
              )}
              <p className="text-xs text-muted-foreground">
                الحذف النهائي متاح فقط لسجل موظف بلا حركات (حضور، عُهد، رواتب، إجازات، أو ترقيات)؛ لغيره استعمل «إنهاء الخدمة» أعلاه.
              </p>
              <UsagePanel usage={usage.data} />
              <Button
                variant="outline"
                size="sm"
                className="text-destructive border-destructive/50 hover:bg-destructive/10"
                disabled={!can("employees.delete") || usage.isLoading || !usage.data?.clean || del.isPending}
                onClick={() => void (async () => {
                  if (!usage.data?.clean) return;
                  if (!(await confirm({ variant: "danger", title: "حذف الموظف نهائياً", description: `سيُحذف «${e.fullName}» نهائياً من القاعدة ولا يمكن التراجع. (متاح لأنّه نظيف بلا نشاط.) هل تتابع؟`, confirmText: "حذف نهائياً" }))) return;
                  del.mutate({ id });
                })()}
              >
                {del.isPending ? ACTION_LABELS.deleting : "حذف نهائياً"}
              </Button>
            </CardContent>
          </Card>
        </TabsContent>

        <TabsContent value="contracts" className="space-y-3">
          <Suspense fallback={<TabSectionFallback />}>
            <EmployeeContractsTab
              employeeId={id}
              defaultSalary={e.salary}
              defaultAllowances={e.allowances}
              defaultJobTitle={e.position}
            />
            <Card>
              <CardHeader className="py-3">
                <CardTitle className="text-sm font-bold">التنقلات الإدارية بين الفروع والأقسام</CardTitle>
              </CardHeader>
              <CardContent>
                <EmployeeTransfersPanel
                  employeeId={id}
                  branchId={e.branchId ?? undefined}
                  effectiveUserId={me.data?.id}
                  isOwner={isOwner}
                  can={can}
                />
              </CardContent>
            </Card>
          </Suspense>
        </TabsContent>

        <TabsContent value="custody">
          <Suspense fallback={<TabSectionFallback />}>
            <EmployeeCustodyTab employeeId={id} branchId={e.branchId ?? undefined} />
          </Suspense>
        </TabsContent>

        <TabsContent value="profile" className="space-y-3">
          <Card>
            <CardHeader className="py-3">
              <CardTitle className="text-sm font-bold">البيانات الشخصية</CardTitle>
            </CardHeader>
            <CardContent className="p-4 pt-0 grid grid-cols-2 md:grid-cols-3 gap-4 text-sm">
              <Field label="الجنس" value={e.gender} />
              <Field label="تاريخ الميلاد" value={fmtDate(e.birthDate)} dir="ltr" />
              <Field label="الحالة الاجتماعية" value={e.maritalStatus} />
              <Field label="الجنسية" value={e.nationality} />
              <Field label="رقم الهوية الوطنية" value={e.nationalId} dir="ltr" />
              <Field label="جهة الطوارئ" value={e.emergencyContactName} />
              <Field label="هاتف الطوارئ" value={e.emergencyContactPhone} dir="ltr" />
            </CardContent>
          </Card>

          <Card>
            <CardHeader className="py-3">
              <CardTitle className="text-sm font-bold">المؤهلات الدراسية ({education.length})</CardTitle>
            </CardHeader>
            <CardContent className="p-0">
              <DataTable<EmployeeEducation>
                embedded
                searchable={false}
                bounded={false}
                pageSize={Infinity}
                data={education}
                columns={educationColumns}
                emptyText="لا مؤهلات مسجّلة."
              />
            </CardContent>
          </Card>

          <Suspense fallback={<TabSectionFallback />}>
            <EmployeeDocumentsTab employeeId={id} />
          </Suspense>
        </TabsContent>
      </Tabs>
    </div>
  );
}
