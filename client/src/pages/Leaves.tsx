import { Button } from "@/components/ui/button";
import { DataTable } from "@/components/data-table/DataTable";
import type { ColumnDef } from "@tanstack/react-table";
import { AppSelect } from "@/components/ui/AppSelect";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { PageHeader } from "@/components/PageHeader";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";
import { confirm } from "@/lib/confirm";
import { fetchAllPaged } from "@/lib/fetchAllRows";
import { fmtBaghdadDate, fmtDate } from "@/lib/date";
import { EmpAvatar } from "@/lib/hr/ui";
import { notify } from "@/lib/notify";
import { printReportDoc } from "@/lib/printing/reportDoc";
import { printDoc } from "@/lib/printing/print";
import { trpc } from "@/lib/trpc";
import { ACTION_LABELS } from "@shared/actionLabels";
import {
  baghdadCurrentMonth,
  baghdadTodayYmd,
  getScheduleWorkingDates,
  LEAVE_STATUSES,
  LEAVE_TYPES,
  leaveStatusLabel,
  type HrWorkSchedule,
} from "@shared/hr";
import { CalendarDays, ChevronLeft, ChevronRight, Plus } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { FilterField, ListToolbar, RowActions } from "@/components/list";
import { selectClsSm } from "@/lib/ui/formStyles";
import { useCatalogPeopleOperationAccess } from "@/lib/catalogPeopleOperationAccess";


const STATUS_CLS: Record<string, string> = {
  approved: "badge-status-active",
  pending: "badge-status-pending",
  rejected: "badge-stock-out",
};

function LeaveStatusBadge({ status }: { status: string }) {
  return (
    <span className={`inline-block rounded-full px-2 py-0.5 text-xs whitespace-nowrap ${STATUS_CLS[status] ?? "bg-muted text-muted-foreground"}`}>
      {leaveStatusLabel(status)}
    </span>
  );
}

const today = () => baghdadTodayYmd();

const PAGE_SIZE = 25;

export default function Leaves() {
  const utils = trpc.useUtils();
  const me = trpc.auth.me.useQuery();
  const { can } = useCatalogPeopleOperationAccess();
  const canAccrueMonthly = Boolean(me.data?.isOwner) && can("leaves.accrueMonth");
  const canCreateLeave = can("leaves.create");
  const canDecideLeave = can("leaves.decide");
  const canCancelLeave = can("leaves.cancel");
  const canShortenLeave = can("leaves.shorten");
  const [status, setStatus] = useState("");
  const [type, setType] = useState("");
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState(false);
  const [accrueOpen, setAccrueOpen] = useState(false);
  const [accrueMonth, setAccrueMonth] = useState(() => baghdadCurrentMonth());
  const [shortenTarget, setShortenTarget] = useState<{
    id: number;
    employeeName: string;
    fromDate: string;
    toDate: string;
  } | null>(null);
  const [shortenToDate, setShortenToDate] = useState("");
  const [shortenReason, setShortenReason] = useState("");

  // فلاتر القائمة (منفصلة عن نموذج الطلب الجديد أدناه — تتشارك الاسم لولا هذا الفصل).
  const [empFilter, setEmpFilter] = useState("");
  const [filterFrom, setFilterFrom] = useState("");
  const [filterTo, setFilterTo] = useState("");
  const [offset, setOffset] = useState(0);

  // نموذج الطلب الجديد
  const [employeeId, setEmployeeId] = useState("");
  const [leaveType, setLeaveType] = useState<string>(LEAVE_TYPES[0].key);
  const [fromDate, setFromDate] = useState(today());
  const [toDate, setToDate] = useState(today());
  const [reason, setReason] = useState("");

  const trimmedQuery = query.trim();
  const input = useMemo(
    () => ({
      status: (status || undefined) as never,
      type: (type || undefined) as never,
      employeeId: empFilter ? Number(empFilter) : undefined,
      from: filterFrom || undefined,
      to: filterTo || undefined,
      q: trimmedQuery || undefined,
      limit: PAGE_SIZE,
      offset,
    }),
    [status, type, empFilter, filterFrom, filterTo, trimmedQuery, offset],
  );
  const list = trpc.leaves.list.useQuery(input);
  const balances = trpc.leaves.balances.useQuery();
  const empOpts = trpc.employees.formOptions.useQuery();

  const leaveEmployees = useMemo(() => {
    const byId = new Map<
      number,
      {
        id: number;
        name: string;
        position?: string | null;
        employmentStatus?: string | null;
        workSchedule?: HrWorkSchedule | null;
      }
    >();
    for (const b of balances.data ?? []) {
      byId.set(b.id, {
        id: b.id,
        name: b.name,
        position: b.position ?? null,
        employmentStatus: b.employmentStatus ?? "active",
        workSchedule: b.workSchedule ?? null,
      });
    }
    for (const m of empOpts.data?.managers ?? []) {
      if (!byId.has(m.id)) {
        byId.set(m.id, {
          id: m.id,
          name: m.name,
          position: m.position ?? null,
          employmentStatus: "active",
          workSchedule: null,
        });
      }
    }
    return Array.from(byId.values());
  }, [balances.data, empOpts.data?.managers]);

  const selectedEmpSchedule = useMemo(
    () => leaveEmployees.find((m) => String(m.id) === employeeId)?.workSchedule ?? null,
    [leaveEmployees, employeeId],
  );
  const days = useMemo(
    () => getScheduleWorkingDates(fromDate, toDate, selectedEmpSchedule).length,
    [fromDate, toDate, selectedEmpSchedule],
  );

  // أي تغيير بحث أو فلترٍ يعيد الترقيم إلى الصفحة الأولى — وإلا قد يفتح على صفحة خارج نطاق النتائج الجديدة.
  useEffect(() => setOffset(0), [status, type, empFilter, filterFrom, filterTo, trimmedQuery]);

  const rows = list.data?.rows ?? [];
  const visibleRows = rows;
  const externalFiltersActive = Boolean(
    trimmedQuery || status || type || empFilter || filterFrom || filterTo,
  );
  type LeaveRow = (typeof visibleRows)[number];
  type BalanceRow = NonNullable<(typeof balances)["data"]>[number];

  /** أعمدة أرصدة الإجازات — جدولٌ مُضمَّن في بطاقةٍ تحمل عنوانه وعدَّه. */
  const balanceColumns: ColumnDef<BalanceRow, unknown>[] = [
    {
      id: "name",
      header: "الموظف",
      accessorFn: (b) => b.name,
      meta: { width: "wide", wrap: true },
      cell: ({ row }) => (
        <div className="flex items-center gap-2">
          <EmpAvatar name={row.original.name} color={row.original.colorTag} photoUrl={row.original.photoUrl} sizePx={28} />
          <span className="font-medium">{row.original.name}</span>
        </div>
      ),
    },
    {
      id: "department",
      header: "القسم",
      accessorFn: (b) => b.department ?? "—",
      cell: ({ row }) => <span className="text-xs text-muted-foreground">{row.original.department ?? "—"}</span>,
    },
    {
      id: "annual",
      header: "سنوية",
      accessorFn: (b) => Number(b.annualLeaveBalance ?? 0),
      meta: { kind: "number", align: "center" },
      cell: ({ row }) => row.original.annualLeaveBalance,
    },
    {
      id: "sick",
      header: "مرضية",
      accessorFn: (b) => Number(b.sickLeaveBalance ?? 0),
      meta: { kind: "number", align: "center" },
      cell: ({ row }) => row.original.sickLeaveBalance,
    },
  ];

  // مؤشّرات: قيد الموافقة، موافق عليها، أيام إجازة هذا الشهر — تُحسب خادمياً على كامل المجموعة
  // المفلترة (لا على الصفحة المعروضة وحدها) كي تبقى صحيحة عبر كل الصفحات.
  const kpiPending = list.data?.counts.pending ?? 0;
  const kpiApproved = list.data?.counts.approved ?? 0;
  const kpiMonthDays = list.data?.counts.monthDays ?? 0;

  const refresh = async () => {
    await Promise.all([utils.leaves.list.invalidate(), utils.leaves.balances.invalidate()]);
  };

  const create = trpc.leaves.create.useMutation({
    onSuccess: async () => {
      notify.ok("تم تقديم طلب الإجازة");
      setOpen(false);
      setEmployeeId("");
      setLeaveType(LEAVE_TYPES[0].key);
      setFromDate(today());
      setToDate(today());
      setReason("");
      await refresh();
    },
    onError: (e) => notify.err(e),
  });

  const decide = trpc.leaves.decide.useMutation({
    onSuccess: async (_d, vars) => {
      notify.ok(vars.decision === "approved" ? "تمت الموافقة على الإجازة" : "تم رفض الطلب");
      await refresh();
    },
    onError: (e) => notify.err(e),
  });

  const cancel = trpc.leaves.cancel.useMutation({
    onSuccess: async () => {
      notify.ok("أُلغيت الإجازة واستُرِدّ الرصيد");
      await refresh();
    },
    onError: (e) => notify.err(e),
  });

  const shorten = trpc.leaves.shorten.useMutation({
    onSuccess: async () => {
      notify.ok("تم تسجيل العودة المبكرة وتحديث رصيد الاجازة");
      setShortenTarget(null);
      setShortenToDate("");
      setShortenReason("");
      await refresh();
    },
    onError: (e) => notify.err(e),
  });

  const accrueMonthMut = trpc.leaves.accrueMonth.useMutation({
    onSuccess: async (res) => {
      notify.ok(
        `تم تدوير واحتساب رصيد الاجازات لشهر ${res.month} بنجاح (${res.employeesAccrued} موظف، اجمالي ${res.totalDaysAccrued} يوم)`,
      );
      if ((res.missingHireDateCount ?? 0) > 0) {
        notify.warn(
          `تنبيه: يوجد ${res.missingHireDateCount} موظف نشط بلا تاريخ مباشرة مسجل؛ يرجى استكمال تاريخ المباشرة في بطاقاتهم.`,
        );
      }
      setAccrueOpen(false);
      await refresh();
    },
    onError: (e) => notify.err(e),
  });

  const submit = () => {
    if (!employeeId) { notify.warn("اختر الموظف"); return; }
    if (days <= 0) { notify.warn("نطاق التواريخ غير صالح"); return; }
    create.mutate({
      employeeId: Number(employeeId),
      leaveType: leaveType as never,
      fromDate,
      toDate,
      days,
      reason: reason.trim() || undefined,
    });
  };
  /**
   * أعمدة طلبات الإجازة — منقولة حرفياً.
   * ⚠️ «الموظف» هنا **موضوع** السجلّ لا فاعله (صاحب الإجازة)، فلا يُسمّى «نفّذها»:
   * الفاعل هو من وافق/رفض وهو غير معروضٍ في هذا الجدول (راجع حارس check:row-attribution).
   */
  const leaveColumns = useMemo<ColumnDef<LeaveRow, unknown>[]>(() => [
    {
      id: "employee", header: "الموظف",
      accessorFn: (l) => l.employeeName || "—",
      cell: ({ row }) => (
        <div className="flex items-center gap-2">
          <EmpAvatar name={row.original.employeeName} color={row.original.colorTag} photoUrl={row.original.photoUrl} sizePx={28} />
          <span className="font-medium">{row.original.employeeName || "—"}</span>
        </div>
      ),
      meta: { kind: "text", wrap: true },
    },
    {
      id: "leaveType", header: "النوع",
      accessorFn: (l) => l.leaveType,
      cell: ({ row }) => (
        <span className="text-xs">
          {row.original.leaveType}
          {!row.original.paid && <span className="text-muted-foreground"> · غير مدفوعة</span>}
        </span>
      ),
      meta: { kind: "text" },
    },
    { id: "fromDate", header: "من", accessorFn: (l) => String(l.fromDate ?? ""), cell: ({ row }) => fmtDate(row.original.fromDate), meta: { kind: "date" } },
    { id: "toDate", header: "إلى", accessorFn: (l) => String(l.toDate ?? ""), cell: ({ row }) => fmtDate(row.original.toDate), meta: { kind: "date" } },
    { id: "days", header: "الأيام", accessorFn: (l) => Number(l.days ?? 0), meta: { kind: "number" } },
    {
      id: "reason", header: "السبب",
      accessorFn: (l) => l.reason ?? "—",
      cell: ({ row }) => <span className="text-xs text-muted-foreground">{row.original.reason ?? "—"}</span>,
      meta: { kind: "text", wrap: true },
    },
    {
      id: "status", header: "الحالة",
      accessorFn: (l) => l.status,
      cell: ({ row }) => (
        <div>
          <LeaveStatusBadge status={row.original.status} />
          {(row.original.decidedByName || row.original.decidedAt) && (
            <div className="text-2xs text-muted-foreground mt-0.5">
              {row.original.decidedByName ?? (row.original.decidedBy ? `#${row.original.decidedBy}` : "")}
              {row.original.decidedAt ? ` · ${fmtDate(row.original.decidedAt)}` : ""}
            </div>
          )}
        </div>
      ),
      meta: { kind: "status" },
    },
    {
      id: "actions", header: "إجراء",
      cell: ({ row }) => {
        const l = row.original;
        const isSelfPending =
          !me.data?.isOwner &&
          me.data?.id != null &&
          Number(l.employeeUserId) === Number(me.data.id);
        return (
          <RowActions
            mode="inline"
            actions={[
              {
                key: "approve", kind: "approve", label: "موافقة",
                hidden: !canDecideLeave || l.status !== "pending", disabled: decide.isPending || isSelfPending,
                disabledReason: isSelfPending
                  ? "لا يمكنك البتّ في طلب إجازتك بنفسك — يلزم مراجع آخر أو المالك"
                  : "توجد عملية قرار قيد التنفيذ",
                onSelect: () => void (async () => {
                  if (!(await confirm({ variant: "info", title: "الموافقة على الإجازة", description: `الموافقة على إجازة «${l.employeeName || "الموظف"}» (${l.days} يوم) وخصم رصيدها؟`, confirmText: "موافقة" }))) return;
                  decide.mutate({ id: l.id, decision: "approved" });
                })(),
                gate: { module: "hr", level: "FULL" },
              },
              {
                key: "reject", kind: "reverse", label: "رفض", variant: "destructive",
                hidden: !canDecideLeave || l.status !== "pending", disabled: decide.isPending || isSelfPending,
                disabledReason: isSelfPending
                  ? "لا يمكنك البتّ في طلب إجازتك بنفسك — يلزم مراجع آخر أو المالك"
                  : "توجد عملية قرار قيد التنفيذ",
                onSelect: () => void (async () => {
                  if (!(await confirm({ variant: "warning", title: "رفض الطلب", description: `رفض طلب إجازة «${l.employeeName || "الموظف"}» (${l.days} يوم)؟`, confirmText: "رفض" }))) return;
                  decide.mutate({ id: l.id, decision: "rejected" });
                })(),
                gate: { module: "hr", level: "FULL" },
              },
              {
                key: "withdraw", kind: "reverse", label: "سحب الطلب", variant: "destructive",
                hidden: !canCancelLeave || l.status !== "pending",
                disabled: cancel.isPending,
                disabledReason: "توجد عملية الغاء قيد التنفيذ",
                onSelect: () => void (async () => {
                  if (!(await confirm({ variant: "warning", title: "سحب طلب الاجازة", description: "هل تريد سحب طلب الاجازة المعلق قبل البت فيه؟", confirmText: "سحب الطلب" }))) return;
                  cancel.mutate({ id: l.id });
                })(),
                gate: { module: "hr", level: "FULL" },
              },
              {
                key: "print-a4",
                kind: "print",
                label: "أمر إجازة A4",
                hidden: l.status !== "approved",
                gate: { module: "hr", level: "READ" },
                onSelect: () => {
                  const leaveTypeLabel =
                    l.paid || /بدون\s*راتب|غير\s*مدفوع/.test(l.leaveType)
                      ? l.leaveType
                      : `${l.leaveType} (غير مدفوعة)`;
                  const ok = printReportDoc({
                    title: "أمر إجازة معتمدة",
                    notifyOnBlock: false,
                    docNum: `LV-${l.id}`,
                    docDate: fmtBaghdadDate(l.fromDate),
                    headerExtra: [
                      { label: "الموظف", value: l.employeeName || "الموظف" },
                      { label: "الحالة", value: leaveStatusLabel(l.status) },
                    ],
                    meta: [
                      {
                        title: "بيانات الإجازة",
                        fields: [
                          { label: "نوع الإجازة", value: leaveTypeLabel },
                          { label: "من تاريخ", value: fmtBaghdadDate(l.fromDate) },
                          { label: "إلى تاريخ", value: fmtBaghdadDate(l.toDate) },
                          { label: "عدد الأيام", value: `${l.days} يوم` },
                          ...(l.reason ? [{ label: "السبب", value: l.reason }] : []),
                        ],
                      },
                    ],
                    columns: [
                      { key: "field", label: "البند" },
                      { key: "value", label: "القيمة" },
                    ],
                    rows: [
                      { field: "الموظف", value: l.employeeName || "—" },
                      { field: "نوع الإجازة", value: leaveTypeLabel },
                      { field: "الفترة", value: `${fmtBaghdadDate(l.fromDate)} — ${fmtBaghdadDate(l.toDate)}` },
                      { field: "عدد الأيام", value: `${l.days} يوم` },
                      { field: "الحالة", value: leaveStatusLabel(l.status) },
                      ...(l.decidedByName ? [{ field: "المُعتمِد", value: l.decidedByName }] : []),
                    ],
                    note: "وثيقة إدارية معتمدة — توقيع الموظف: ____________   توقيع المدير: ____________",
                  });
                  if (!ok) notify.err("تعذّر فتح نافذة الطباعة — تحقّق من مانع النوافذ المنبثقة");
                },
              },
              {
                key: "print-80mm",
                kind: "print",
                label: "أمر إجازة 80مم",
                hidden: l.status !== "approved",
                gate: { module: "hr", level: "READ" },
                onSelect: () => {
                  const leaveTypeLabel =
                    l.paid || /بدون\s*راتب|غير\s*مدفوع/.test(l.leaveType)
                      ? l.leaveType
                      : `${l.leaveType} (غير مدفوعة)`;
                  void printDoc({
                    kind: "opening",
                    title: "أمر إجازة معتمدة",
                    meta: [
                      `رقم الأمر: LV-${l.id}`,
                      `الموظف: ${l.employeeName || "الموظف"}`,
                      `النوع: ${leaveTypeLabel}`,
                      `الفترة: ${fmtBaghdadDate(l.fromDate)} ← ${fmtBaghdadDate(l.toDate)}`,
                      `المدة: ${l.days} يوم`,
                      `الحالة: ${leaveStatusLabel(l.status)}`,
                      ...(l.reason ? [`السبب: ${l.reason}`] : []),
                    ],
                    footer: "توقيع الموظف: ___________   المدير: ___________",
                  }).then((res) => {
                    if (!res.ok) notify.err("تعذّر الطباعة الحرارية — تحقّق من الطابعة أو مانع النوافذ المنبثقة");
                  }).catch((e) => notify.err(e));
                },
              },
              {
                key: "shorten", kind: "edit", label: "عودة مبكرة",
                hidden:
                  !canShortenLeave ||
                  l.status !== "approved" ||
                  String(l.fromDate) >= String(l.toDate),
                disabled: shorten.isPending || isSelfPending,
                disabledReason: isSelfPending
                  ? "لا يمكنك تعديل مدة اجازتك المعتمدة بنفسك"
                  : "توجد عملية تعديل قيد التنفيذ",
                onSelect: () => {
                  setShortenTarget({
                    id: l.id,
                    employeeName: l.employeeName || "الموظف",
                    fromDate: String(l.fromDate),
                    toDate: String(l.toDate),
                  });
                  setShortenToDate(String(l.fromDate));
                  setShortenReason("");
                },
                gate: { module: "hr", level: "FULL" },
              },
              {
                key: "cancel", kind: "reverse", label: "الغاء الاجازة", variant: "destructive",
                hidden: !canCancelLeave || l.status !== "approved", disabled: cancel.isPending,
                disabledReason: "توجد عملية الغاء قيد التنفيذ",
                onSelect: () => void (async () => {
                  if (!(await confirm({ variant: "danger", title: "الغاء الاجازة", description: `الغاء اجازة «${l.employeeName || "الموظف"}» (${l.days} يوم) واسترداد الايام؟`, confirmText: "الغاء الاجازة" }))) return;
                  cancel.mutate({ id: l.id });
                })(),
                gate: { module: "hr", level: "FULL" },
              },
            ]}
          />
        );
      },
      meta: { kind: "actions" },
    },
  ], [decide.isPending, cancel.isPending, shorten.isPending, canDecideLeave, canCancelLeave, canShortenLeave, me.data?.id, me.data?.isOwner]);

  // طباعة A4 بهوية المستند بدل window.print() (كان يطبع الشاشة ببطاقات المؤشّرات والتبويبات
  // وشريط الأدوات وأزرار الموافقة/الرفض). الصفوف هي المعروضة نفسها في تبويب «الطلبات»
  // (صفحة الخادم بعد البحث المحلّي) بلا استعلامٍ جديد؛ والمؤشّرات الثلاثة تبقى على الورق
  // كما كانت تظهر أعلى الصفحة — وهي محسوبة خادمياً على كامل المجموعة المفلترة لا على الصفحة.
  function printLeaveRequests() {
    const empName = leaveEmployees.find((m) => String(m.id) === empFilter)?.name;
    printReportDoc({
      title: "طلبات الإجازة",
      headerExtra: [
        { label: "النطاق", value: `الصفحة المعروضة — ${visibleRows.length.toLocaleString("ar-IQ-u-nu-latn")} من ${(list.data?.total ?? visibleRows.length).toLocaleString("ar-IQ-u-nu-latn")}` },
        { label: "الفترة", value: filterFrom || filterTo ? `${filterFrom || "البداية"} — ${filterTo || "اليوم"}` : "كل الفترات" },
        { label: "النوع", value: type || "كل الأنواع" },
        { label: "الحالة", value: status ? leaveStatusLabel(status) : "كل الحالات" },
        { label: "الموظف", value: empName ?? "كل الموظفين" },
      ],
      meta: [
        {
          title: "مؤشّرات النطاق المفلتَر",
          fields: [
            { label: "طلبات قيد الموافقة", value: kpiPending.toLocaleString("ar-IQ-u-nu-latn") },
            { label: "موافق عليها", value: kpiApproved.toLocaleString("ar-IQ-u-nu-latn") },
            { label: "أيام إجازة هذا الشهر", value: kpiMonthDays.toLocaleString("ar-IQ-u-nu-latn") },
          ],
        },
      ],
      columns: [
        { key: "employee", label: "الموظف" },
        { key: "leaveType", label: "النوع" },
        { key: "fromDate", label: "من" },
        { key: "toDate", label: "إلى" },
        { key: "days", label: "الأيام", align: "center" },
        { key: "reason", label: "السبب" },
        { key: "status", label: "الحالة", align: "center" },
      ],
      rows: visibleRows.map((l) => ({
        employee: l.employeeName || "—",
        // «غير مدفوعة» لاحقةٌ معروضة في خليّة النوع على الشاشة — تبقى على الورق.
        leaveType:
          l.paid || /بدون\s*راتب|غير\s*مدفوع/.test(l.leaveType)
            ? l.leaveType
            : `${l.leaveType} · غير مدفوعة`,
        fromDate: fmtBaghdadDate(l.fromDate),
        toDate: fmtBaghdadDate(l.toDate),
        days: String(l.days ?? 0),
        reason: l.reason ?? "—",
        status: leaveStatusLabel(l.status),
      })),
      emptyText: "لا طلبات إجازة مطابقة.",
    });
  }

  return (
    <div className="space-y-2.5">
      <PageHeader
        title="الإجازات"
        description="طلبات الإجازات وأرصدتها — سنوية، مرضية، أمومة، بدون راتب."
        actions={
          <div className="flex items-center gap-2">
            {canAccrueMonthly && (
              <Button variant="outline" onClick={() => setAccrueOpen(true)}>
                <CalendarDays className="size-4" /> تدوير الإجازات الشهرية
              </Button>
            )}
            {canCreateLeave && (
              <Button onClick={() => setOpen(true)}><Plus className="size-4" /> طلب إجازة جديد</Button>
            )}
          </div>
        }
      />

      {/* شريط المؤشّرات المدمج */}
      <div className="flex flex-wrap items-center gap-x-5 gap-y-1.5 rounded-xl border bg-muted/20 px-3.5 py-2 text-xs">
        <div className="flex items-center gap-1.5">
          <span className="text-muted-foreground">طلبات قيد الموافقة:</span>
          <span className="font-extrabold tabular-nums" dir="ltr">{kpiPending}</span>
        </div>
        <span className="text-border">|</span>
        <div className="flex items-center gap-1.5">
          <span className="text-muted-foreground">موافق عليها:</span>
          <span className="font-extrabold tabular-nums" dir="ltr">{kpiApproved}</span>
        </div>
        <span className="text-border">|</span>
        <div className="flex items-center gap-1.5">
          <span className="text-muted-foreground">أيام إجازة هذا الشهر:</span>
          <span className="font-extrabold tabular-nums" dir="ltr">{kpiMonthDays}</span>
        </div>
      </div>

      <Tabs defaultValue="requests">
        <TabsList>
          <TabsTrigger value="requests">الطلبات</TabsTrigger>
          <TabsTrigger value="balances">الأرصدة</TabsTrigger>
        </TabsList>

        {/* الطلبات */}
        <TabsContent value="requests">
          <Card>
            <CardHeader>
              <ListToolbar
                title="طلبات الإجازة"
                count={list.data?.total ?? visibleRows.length}
                loading={list.isLoading}
                search={{
                  value: query,
                  onChange: (next) => {
                    setQuery(next);
                    setOffset(0);
                  },
                  placeholder: "الموظف، النوع، السبب أو الحالة…",
                }}
                activeFilterCount={(status ? 1 : 0) + (type ? 1 : 0) + (empFilter ? 1 : 0) + (filterFrom ? 1 : 0) + (filterTo ? 1 : 0)}
                onResetFilters={() => { setQuery(""); setStatus(""); setType(""); setEmpFilter(""); setFilterFrom(""); setFilterTo(""); setOffset(0); }}
                onRefresh={() => void refresh()}
                refreshing={list.isFetching || balances.isFetching}
                onPrint={printLeaveRequests}
                exportSpec={{
                  filename: "طلبات-الإجازات",
                  rows: visibleRows,
                  formats: ["xlsx", "csv"],
                  columns: [
                    { key: "employeeName", header: "الموظف" }, { key: "leaveType", header: "النوع" },
                    { key: "fromDate", header: "من" }, { key: "toDate", header: "إلى" },
                    { key: "days", header: "الأيام" }, { key: "reason", header: "السبب" },
                    { key: "status", header: "الحالة", map: (l) => leaveStatusLabel(l.status) },
                  ],
                  fetchAll: () =>
                    fetchAllPaged(
                      (off, lim) =>
                        utils.leaves.list
                          .fetch({ ...input, offset: off, limit: lim })
                          .then((r) => ({ rows: r.rows, total: r.total })),
                      { pageSize: 200 },
                    ),
                }}
                filters={<div className="flex items-end gap-2 flex-wrap">
                  <FilterField label="النوع">
                    <AppSelect className="h-9" value={type} onValueChange={(next) => { setType(next); setOffset(0); }} aria-label="النوع">
                      <option value="">كل الأنواع</option>
                      {LEAVE_TYPES.map((t) => <option key={t.key} value={t.key}>{t.key}</option>)}
                    </AppSelect>
                  </FilterField>
                  <FilterField label="الحالة">
                    <AppSelect className="h-9" value={status} onValueChange={(next) => { setStatus(next); setOffset(0); }} aria-label="الحالة">
                      <option value="">كل الحالات</option>
                      {LEAVE_STATUSES.map((s) => <option key={s.key} value={s.key}>{s.label}</option>)}
                    </AppSelect>
                  </FilterField>
                  <FilterField label="الموظف">
                    <AppSelect className="h-9" value={empFilter} onValueChange={(next) => { setEmpFilter(next); setOffset(0); }} aria-label="الموظف">
                      <option value="">كل الموظفين</option>
                      {leaveEmployees.map((m) => (
                        <option key={m.id} value={String(m.id)}>
                          {m.name}{m.employmentStatus === "leave" ? " (في اجازة)" : ""}
                        </option>
                      ))}
                    </AppSelect>
                  </FilterField>
                  <FilterField label="من تاريخ">
                    <Input type="date" dir="ltr" value={filterFrom} onChange={(e) => { setFilterFrom(e.target.value); setOffset(0); }} className="h-8 w-36" aria-label="من تاريخ" />
                  </FilterField>
                  <FilterField label="إلى تاريخ">
                    <Input type="date" dir="ltr" value={filterTo} onChange={(e) => { setFilterTo(e.target.value); setOffset(0); }} className="h-8 w-36" aria-label="إلى تاريخ" />
                  </FilterField>
                </div>}
              />
            </CardHeader>
            <CardContent className="p-0">
              <DataTable
                columns={leaveColumns}
                data={visibleRows}
                loading={list.isLoading}
                searchable={false}
                externalFiltersActive={externalFiltersActive}
                emptyFilteredState="لا طلبات إجازة مطابقة للبحث أو الفلاتر."
                errorState={{ isError: list.isError, message: "تعذّر تحميل الطلبات.", onRetry: () => void list.refetch() }}
                emptyText="لا طلبات إجازة مسجلة بعد. أضف طلباً جديداً للبدء."
                /*
                 * الترقيم خادميّ (offset/limit) ⇒ يجب إعلامُ DataTable.
                 * بدونه يظنّ الصفحةَ الحاضرة كاملَ البيانات فيُفعّل فرزاً يرتّب ٢٥ صفّاً فقط،
                 * فتُنتج الصفحةُ التالية شريحةً مفروزةً مستقلّة لا فرزاً شاملاً (Codex P2).
                 * ومع serverPagination بلا serverSorting يُعطّل DataTable الفرزَ من نفسه.
                 */
                serverPagination={{
                  page: Math.floor(offset / PAGE_SIZE),
                  onPageChange: (p) => setOffset(p * PAGE_SIZE),
                  pageSize: PAGE_SIZE,
                  total: list.data?.total,
                }}
              />
              {/* الترقيم يُصيّره DataTable نفسه عبر serverPagination — شريطٌ واحد لا اثنان. */}
            </CardContent>
          </Card>
        </TabsContent>

        {/* الأرصدة */}
        <TabsContent value="balances">
          <Card>
            <CardHeader><CardTitle className="text-base">أرصدة الإجازات <span className="text-muted-foreground font-normal">({balances.data?.length ?? 0})</span></CardTitle></CardHeader>
            <CardContent className="p-0">
              {/* مُضمَّن: البطاقة تحمل العنوان والعدّ ⇒ بلا شريط حالةٍ ولا بحثٍ ولا ترقيم. */}
              <DataTable<BalanceRow>
                embedded
                searchable={false}
                pageSize={Infinity}
                columns={balanceColumns}
                data={balances.data ?? []}
                loading={balances.isLoading}
                errorState={{ isError: balances.isError, message: "تعذّر تحميل الأرصدة.", onRetry: () => void balances.refetch() }}
                emptyText="لا موظفين على رأس العمل."
              />
            </CardContent>
          </Card>
        </TabsContent>
      </Tabs>

      {/* نافذة طلب إجازة جديد */}
      <Dialog open={open} onOpenChange={(o) => { setOpen(o); }}>
        <DialogContent>
          <DialogHeader><DialogTitle>طلب إجازة جديد</DialogTitle></DialogHeader>
          <div className="space-y-3">
            <div className="space-y-1">
              <Label htmlFor="lv-emp">الموظف</Label>
              <AppSelect id="lv-emp" className={selectClsSm + " w-full h-9"} value={employeeId} onValueChange={(next) => setEmployeeId(next)}>
                <option value="">— اختر الموظف —</option>
                {leaveEmployees.map((m) => (
                  <option key={m.id} value={String(m.id)}>
                    {m.name}{m.position ? ` — ${m.position}` : ""}{m.employmentStatus === "leave" ? " (في اجازة)" : ""}
                  </option>
                ))}
              </AppSelect>
            </div>
            <div className="space-y-1">
              <Label htmlFor="lv-type">نوع الإجازة</Label>
              <AppSelect id="lv-type" className={selectClsSm + " w-full h-9"} value={leaveType} onValueChange={(next) => setLeaveType(next)}>
                {LEAVE_TYPES.map((t) => <option key={t.key} value={t.key}>{t.key}{t.paid ? "" : " (غير مدفوعة)"}</option>)}
              </AppSelect>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1">
                <Label htmlFor="lv-from">من تاريخ</Label>
                <Input id="lv-from" type="date" dir="ltr" value={fromDate} onChange={(e) => setFromDate(e.target.value)} />
              </div>
              <div className="space-y-1">
                <Label htmlFor="lv-to">إلى تاريخ</Label>
                <Input id="lv-to" type="date" dir="ltr" value={toDate} onChange={(e) => setToDate(e.target.value)} />
              </div>
            </div>
            <div className="text-sm text-muted-foreground">
              عدد الأيام: <span className="font-bold text-foreground tabular-nums" dir="ltr">{days}</span>
            </div>
            <div className="space-y-1">
              <Label htmlFor="lv-reason">السبب (اختياري)</Label>
              <Textarea id="lv-reason" rows={2} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="سفر عائلي، وعكة صحية…" />
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setOpen(false)}>إلغاء</Button>
            <Button disabled={create.isPending || !employeeId || days <= 0} onClick={submit}>
              {create.isPending ? "جارٍ…" : "تقديم الطلب"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* نافذة تدوير واحتساب الإجازات الشهرية — المادة 67 */}
      <Dialog open={accrueOpen} onOpenChange={setAccrueOpen}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>تدوير واحتساب الإجازات الشهرية (المادة 67)</DialogTitle>
          </DialogHeader>
          <div className="space-y-4 py-2">
            <p className="text-xs text-muted-foreground leading-relaxed">
              وفق المادة 67 من قانون العمل رقم 37 لسنة 2015، يستحق العامل إجازة سنوية مدفوعة الأجر قدرها (20) يوماً عن كل سنة خدمة (بمعدل 1.67 يوماً شهرياً).
            </p>
            <div className="space-y-1.5">
              <Label htmlFor="accrue-month">شهر الاستحقاق (YYYY-MM)</Label>
              <Input
                id="accrue-month"
                type="month"
                max={baghdadCurrentMonth()}
                value={accrueMonth}
                onChange={(e) => setAccrueMonth(e.target.value)}
              />
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setAccrueOpen(false)}>إلغاء</Button>
            <Button
              disabled={accrueMonthMut.isPending || !accrueMonth}
              onClick={async () => {
                const ok = await confirm({
                  variant: "warning",
                  title: "تأكيد تدوير الإجازات الشهرية",
                  description: `هل أنت متأكد من تدوير واحتساب رصيد الإجازات السنوية لجميع الموظفين النشطين لشهر ${accrueMonth} بمعدل 1.67 يوماً؟ هذه العملية غير قابلة للتكرار لنفس الشهر.`,
                  confirmText: "تنفيذ التدوير",
                });
                if (ok) {
                  accrueMonthMut.mutate({ month: accrueMonth });
                }
              }}
            >
              {accrueMonthMut.isPending ? "جاري التدوير..." : "تنفيذ التدوير"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog
        open={shortenTarget !== null}
        onOpenChange={(o) => {
          if (!o) {
            setShortenTarget(null);
            setShortenToDate("");
            setShortenReason("");
          }
        }}
      >
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>
              تسجيل عودة مبكرة وقطع الاجازة — {shortenTarget?.employeeName}
            </DialogTitle>
          </DialogHeader>
          <div className="space-y-3 py-2">
            <p className="text-xs text-muted-foreground leading-relaxed">
              تاريخ الاجازة الحالي من {shortenTarget?.fromDate} الى {shortenTarget?.toDate}. اختر اخر يوم اجازة فعلي قبل عودة الموظف للدوام لاسترداد الايام المتبقية.
            </p>
            <div className="space-y-1">
              <Label htmlFor="lv-shorten-to">اخر يوم اجازة فعلي</Label>
              <Input
                id="lv-shorten-to"
                type="date"
                dir="ltr"
                min={shortenTarget?.fromDate}
                max={shortenTarget?.toDate}
                value={shortenToDate}
                onChange={(e) => setShortenToDate(e.target.value)}
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="lv-shorten-reason">ملاحظة العودة المبكرة (اختياري)</Label>
              <Textarea
                id="lv-shorten-reason"
                rows={2}
                value={shortenReason}
                onChange={(e) => setShortenReason(e.target.value)}
                placeholder="مباشرة العمل قبل انتهاء الاجازة..."
              />
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setShortenTarget(null)}>
              إلغاء
            </Button>
            <Button
              disabled={
                shorten.isPending ||
                !shortenTarget ||
                !shortenToDate ||
                shortenToDate < shortenTarget.fromDate ||
                shortenToDate >= shortenTarget.toDate
              }
              onClick={() => {
                if (!shortenTarget) return;
                shorten.mutate({
                  id: shortenTarget.id,
                  newToDate: shortenToDate,
                  reason: shortenReason.trim() || null,
                });
              }}
            >
              {shorten.isPending ? ACTION_LABELS.saving : "تثبيت العودة المبكرة"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
