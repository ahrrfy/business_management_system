/* الشاشة: أجهزة الحضور والمزامنة الحقيقية — الموارد البشرية (client/src/pages/HrDevices.tsx)
 * كل ما يُعرض هنا مُشتق من اتصالات حقيقية: «متصل» = مصافحة/نبض فعلي خلال دقائق (lastSeenAt)،
 * «على خادمك» = الجهاز صافح جسرنا فعلاً (lastHandshakeAt)، والعدادات مما أبلغه الجهاز (devInfo).
 * جهاز مجهول يوجَّه لخادمنا يظهر تلقائياً «بانتظار الاعتماد» — بوابة القبول بيد المدير.
 * الأقسام: حالة الجسر + الهجرة | جدول الأجهزة (+أوامر/ربط) | البصمات الخام (طابور المراجعة).
 * trpc.hrDevices.* — القراءة hr/READ والأزرار الكاتبة hr/FULL. */
import { Button } from "@/components/ui/button";
import { AppSelect } from "@/components/ui/AppSelect";
import { FILTER_LABELS } from "@shared/uiContracts";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { UnifiedSearchInput } from "@/components/search/UnifiedSearchInput";
import {
  PROTOCOL_LABELS,
  emptyForm,
  fmtTime,
  fmtRelativeTime,
  type DeviceFormData,
} from "@/components/hrDevices/hrDeviceTypes";
import { HrDeviceDetailCard } from "@/components/hrDevices/HrDeviceDetailCard";
import { HrDeviceUsersDialog } from "@/components/hrDevices/HrDeviceUsersDialog";
import { HrDeviceGuideDialog } from "@/components/hrDevices/HrDeviceGuideDialog";
import { HrDeviceFormDialog } from "@/components/hrDevices/HrDeviceFormDialog";
import { deviceConnectionFeedback } from "@/components/hrDevices/hrDeviceOperations";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { PageHeader } from "@/components/PageHeader";
import { DataTable } from "@/components/data-table/DataTable";
import { ScrollTableShell } from "@/components/table/ScrollTableShell";
import { MobileDataCard } from "@/components/ui/MobileDataCard";
import type { ColumnDef } from "@tanstack/react-table";
import { RowActions, type RowAction } from "@/components/list/RowActions";
import { FilterField } from "@/components/list/FilterField";
import { confirm } from "@/lib/confirm";
import { exportRows } from "@/lib/export";
import { notify } from "@/lib/notify";
import { trpc } from "@/lib/trpc";
import { HR_FINGERPRINT_TARGET } from "@shared/hr";
import {
  Activity,
  BadgeCheck,
  ChevronLeft,
  Circle,
  Clock3,
  DownloadCloud,
  FileSpreadsheet,
  Fingerprint,
  Link2,
  ListChecks,
  MapPin,
  Pencil,
  Plus,
  RefreshCcw,
  ScanFace,
  Settings2,
  ShieldQuestion,
  Trash2,
  Users,
  Wifi,
  WifiOff,
  X,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { ACTION_LABELS } from "@shared/actionLabels";
import { canUserCrossBranches } from "@/components/form/ScopedBranchSelect";
import { useCatalogPeopleOperationAccess } from "@/lib/catalogPeopleOperationAccess";

const selectCls =
  "h-9 w-full rounded-md border border-input bg-transparent px-2 text-sm shadow-xs focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring";


export default function HrDevices() {
  const utils = trpc.useUtils();
  const me = trpc.auth.me.useQuery();
  const { can } = useCatalogPeopleOperationAccess();
  const canProcessFolds = canUserCrossBranches(me.data) && can("hrDevices.processFolds");
  const canCreateDevice = can("hrDevices.create");
  const canApproveDevice = can("hrDevices.approveDevice");
  const canUpdateDevice = can("hrDevices.update");
  const canMapUsers = can("hrDevices.mapUser");
  const canEnqueueCommand = can("hrDevices.enqueueCommand");
  const canDeleteDevice = can("hrDevices.deleteDevice");
  const canManageOrigins = can("hrDevices.trustOrigin") && can("hrDevices.dismissOrigin");
  // تحديث دوري: أثناء توجيه جهاز على الحائط تتحول حالته هنا «متصل» خلال ثوانٍ بلا إنعاش يدوي.
  const list = trpc.hrDevices.list.useQuery(undefined, {
    refetchInterval: 15_000,
  });
  const bridge = trpc.hrDevices.bridgeStatus.useQuery(undefined, {
    refetchInterval: 15_000,
  });
  const opts = trpc.employees.formOptions.useQuery();

  const [openAdd, setOpenAdd] = useState(false);
  /** null = إضافة جهاز جديد · رقم = تعديل جهازٍ قائم (نفس النموذج، فلا ازدواج شاشات). */
  const [editId, setEditId] = useState<number | null>(null);
  const [form, setForm] = useState({ ...emptyForm });
  const [mapDeviceId, setMapDeviceId] = useState<number | null>(null);
  const mappingLock = useRef(false);
  const [guideOpen, setGuideOpen] = useState(false);
  const [unmatchedOnly, setUnmatchedOnly] = useState(false);
  const [punchOffset, setPunchOffset] = useState(0);
  // فلاتر طابور البصمات — جهاز/موظف/مدى تاريخ (فوق deviceId/unmatchedOnly الموجودَين أصلاً).
  const [punchDeviceId, setPunchDeviceId] = useState("");
  const [punchEmployeeId, setPunchEmployeeId] = useState("");
  const [punchDateFrom, setPunchDateFrom] = useState("");
  const [punchDateTo, setPunchDateTo] = useState("");
  const punchFiltersActive = !!(
    punchDeviceId ||
    punchEmployeeId ||
    punchDateFrom ||
    punchDateTo
  );
  function resetPunchFilters() {
    setPunchDeviceId("");
    setPunchEmployeeId("");
    setPunchDateFrom("");
    setPunchDateTo("");
  }

  const punches = trpc.hrDevices.punchesList.useQuery(
    {
      unmatchedOnly,
      deviceId: punchDeviceId ? Number(punchDeviceId) : undefined,
      employeeId: punchEmployeeId ? Number(punchEmployeeId) : undefined,
      dateFrom: punchDateFrom || undefined,
      dateTo: punchDateTo || undefined,
      limit: 25,
      offset: punchOffset,
    },
    { refetchInterval: 30_000 },
  );
  // أي تغيير فلترٍ يعيد الترقيم إلى الصفحة الأولى.
  useEffect(
    () => setPunchOffset(0),
    [unmatchedOnly, punchDeviceId, punchEmployeeId, punchDateFrom, punchDateTo],
  );

  const deviceUsers = trpc.hrDevices.deviceUsers.useQuery(
    { deviceId: mapDeviceId ?? 0 },
    { enabled: mapDeviceId != null },
  );
  const [deviceUserQuery, setDeviceUserQuery] = useState("");
  const visibleDeviceUsers = useMemo(() => {
    const q = deviceUserQuery.trim().toLocaleLowerCase("ar");
    const rows = deviceUsers.data ?? [];
    return q
      ? rows.filter((u) =>
          [u.name, String(u.enrollId)].some((v) =>
            String(v ?? "")
              .toLocaleLowerCase("ar")
              .includes(q),
          ),
        )
      : rows;
  }, [deviceUsers.data, deviceUserQuery]);

  // طابور المصادر المعلّقة: يُحدَّث كل دقيقة كي يظهر العنوان الجديد بلا انتظار إعادة تحميل —
  // الانقطاع الذي دام ٨ ساعات سببه أنّ الرفض كان يُدفن في ملفّ سجلٍّ لا يراه أحد.
  const originsQuery = trpc.hrDevices.pendingOrigins.useQuery(undefined, {
    refetchInterval: 60_000,
  });
  const pendingOrigins = originsQuery.data ?? [];

  const refresh = async () => {
    await Promise.all([
      utils.hrDevices.list.invalidate(),
      utils.hrDevices.bridgeStatus.invalidate(),
      utils.hrDevices.punchesList.invalidate(),
      utils.hrDevices.deviceUsers.invalidate(),
      utils.hrDevices.pendingOrigins.invalidate(),
    ]);
  };

  const trustOrigin = trpc.hrDevices.trustOrigin.useMutation({
    onSuccess: async (r) => {
      notify.ok(`اعتُمد العنوان ${r.ip} — سيتصل الجهاز خلال ثوانٍ`);
      await refresh();
    },
    onError: (e) => notify.err(e),
  });
  const dismissOrigin = trpc.hrDevices.dismissOrigin.useMutation({
    onSuccess: async () => {
      notify.ok("صُرفت المحاولة");
      await refresh();
    },
    onError: (e) => notify.err(e),
  });

  const create = trpc.hrDevices.create.useMutation({
    onSuccess: async () => {
      notify.ok("تمت إضافة الجهاز — وجّهه لخادمك وسيتصل تلقائياً");
      setOpenAdd(false);
      setForm({ ...emptyForm });
      await refresh();
    },
    onError: (e) => notify.err(e),
  });
  // كان الخادم يملك `update` بلا أيّ شاشة تستدعيها ⇒ تعديل عنوان الجهاز مستحيلٌ من النظام،
  // وهو ما جعل عطل ١١/٨/٢٦ (تغيّر عنوان المتجر) يتطلّب SSH وتعديلاً يدوياً على الإنتاج.
  const update = trpc.hrDevices.update.useMutation({
    onSuccess: async () => {
      notify.ok("حُدِّثت بيانات الجهاز — تسري فوراً بلا إعادة تشغيل");
      setOpenAdd(false);
      setEditId(null);
      setForm({ ...emptyForm });
      await refresh();
    },
    onError: (e) => notify.err(e),
  });
  const approve = trpc.hrDevices.approveDevice.useMutation({
    onSuccess: async () => {
      notify.ok("اعتُمد الجهاز — ستُقبل بصماته من الآن");
      await refresh();
    },
    onError: (e) => notify.err(e),
  });
  const del = trpc.hrDevices.deleteDevice.useMutation({
    onSuccess: async (r) => {
      notify.ok(`حُذف صفّ «${r.name}»`);
      await refresh();
    },
    onError: (e) => notify.err(e),
  });
  const command = trpc.hrDevices.enqueueCommand.useMutation({
    onSuccess: () => notify.ok("أُرسل الأمر — يُنفَّذ لحظة اتصال الجهاز"),
    onError: (e) => notify.err(e),
  });
  const mapUser = trpc.hrDevices.mapUser.useMutation({
    onSettled: () => { mappingLock.current = false; },
    onSuccess: async (r) => {
      notify.ok(
        r.backfilled > 0
          ? `رُبط الموظف وأُلحق بـ${r.backfilled} بصمة سابقة`
          : "رُبط الموظف",
      );
      await refresh();
    },
    onError: (e) => notify.err(e),
  });
  const processFolds = trpc.hrDevices.processFolds.useMutation({
    onSuccess: async (r) => {
      notify.ok(
        `عولجت البصمات: ${r.days} يوم حضور${r.parked ? ` — ${r.parked} مركونة` : ""}`,
      );
      await refresh();
    },
    onError: (e) => notify.err(e),
  });

  const devices = list.data ?? [];
  const [query, setQuery] = useState("");
  const [deviceStatusFilter, setDeviceStatusFilter] = useState("all");
  const [deviceBranchFilter, setDeviceBranchFilter] = useState("all");
  const [deviceActionFilter, setDeviceActionFilter] = useState("all");
  const [selectedDeviceId, setSelectedDeviceId] = useState<number | null>(null);
  const visibleDevices = useMemo(() => {
    const q = query.trim().toLocaleLowerCase("ar");
    return devices.filter((d) => {
      const matchesQuery =
        !q ||
        [
          d.name,
          d.deviceCode,
          d.serialNumber,
          d.ip,
          d.branchName,
          d.location,
          d.model,
          d.status,
        ].some((v) =>
          String(v ?? "")
            .toLocaleLowerCase("ar")
            .includes(q),
        );
      const matchesStatus =
        deviceStatusFilter === "all" ||
        (deviceStatusFilter === "online" &&
          d.enabled &&
          d.status === "online") ||
        (deviceStatusFilter === "offline" &&
          d.enabled &&
          d.status !== "online") ||
        (deviceStatusFilter === "pending" && !d.enabled);
      const matchesBranch =
        deviceBranchFilter === "all" ||
        String(d.branchId ?? "none") === deviceBranchFilter;
      const matchesAction =
        deviceActionFilter === "all" ||
        (deviceActionFilter === "unmatched" && (d.pendingPunches ?? 0) > 0) ||
        (deviceActionFilter === "approval" && !d.enabled) ||
        (deviceActionFilter === "attention" &&
          (!d.enabled || d.status !== "online" || (d.pendingPunches ?? 0) > 0));
      return matchesQuery && matchesStatus && matchesBranch && matchesAction;
    });
  }, [
    devices,
    query,
    deviceStatusFilter,
    deviceBranchFilter,
    deviceActionFilter,
  ]);
  const total = devices.length;
  const bridgeOn = bridge.data?.enabled ?? false;
  const bridgePort = bridge.data?.port ?? HR_FINGERPRINT_TARGET.port;
  const onlineNow = bridge.data?.onlineDeviceIds?.length ?? 0;
  const needsAttention = devices.filter(
    (d) => !d.enabled || d.status !== "online" || (d.pendingPunches ?? 0) > 0,
  ).length;
  const pendingPunchesTotal = devices.reduce(
    (sum, d) => sum + (d.pendingPunches ?? 0),
    0,
  );
  const activeDeviceFilterCount =
    Number(deviceStatusFilter !== "all") +
    Number(deviceBranchFilter !== "all") +
    Number(deviceActionFilter !== "all");
  const selectedDevice = devices.find((d) => d.id === selectedDeviceId) ?? null;

  /** صفّا الجدولين — مشتقّان من مخرَج الاستعلام نفسه فلا ينجرفان عن عقد الخادم. */
  type DeviceRow = (typeof devices)[number];
  type PunchRow = NonNullable<(typeof punches)["data"]>["rows"][number];

  /*
   * أعمدة الأجهزة — داخل المكوّن لأنّها تقرأ الجهاز المختار وتُبدّله.
   *
   * الشاشاتُ الصغيرة: الجدولُ الخامّ كان يُخفي «آخر إشارة» بـ`hidden md:table-cell`
   * و«البصمات المستلمة» بـ`hidden lg:table-cell`، فيبقى على الهاتف أربعةُ أعمدةٍ تسع
   * العرض. ولا مقابلَ لذلك في عقد أعمدة `DataTable` (لا مدخلَ لصنفٍ استجابيّ على
   * `<td>`/`<th>`). وتعليقٌ سابقٌ هنا أحال إلى «منتقي الأعمدة» — وهو **غيرُ متاح**:
   * `embedded` يكتمه (DataTable.tsx: `!embedded && …`)، فلم يبقَ إلّا التمريرُ الأفقيّ
   * على ستّة أعمدة، أي أنّ قارئ الهاتف يجرّ الجدولَ جانبياً ليرى حالةَ جهاز.
   * البديلُ الصحيح هو `mobileCardRenderer` أدناه: كروتٌ دون `md` والجدولُ كاملاً فوقها.
   */
  const deviceColumns = useMemo<ColumnDef<DeviceRow, unknown>[]>(
    () => [
      {
        id: "device",
        header: "الجهاز",
        accessorFn: (d) => d.name,
        meta: { width: "wide" },
        cell: ({ row }) => {
          const d = row.original;
          const selected = d.id === selectedDeviceId;
          return (
            <button
              type="button"
              onClick={() => setSelectedDeviceId(d.id)}
              className="flex w-full items-center gap-2 text-start focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <span
                className={`grid size-8 shrink-0 place-items-center rounded-lg ${selected ? "bg-primary text-primary-foreground" : "bg-muted text-muted-foreground"}`}
              >
                <ScanFace aria-hidden className="size-4.5" />
              </span>
              <span className="min-w-0">
                <span className="block truncate font-semibold">{d.name}</span>
                <span className="block truncate text-[11px] text-muted-foreground" dir="ltr">
                  {d.serialNumber ?? d.model ?? "—"}
                </span>
              </span>
            </button>
          );
        },
      },
      {
        id: "branch",
        header: "الفرع",
        accessorFn: (d) => d.branchName ?? "بلا فرع",
        cell: ({ row }) => (
          <span className="text-xs">
            <span className="block font-medium">{row.original.branchName ?? "بلا فرع"}</span>
            {row.original.location && (
              <span className="block truncate text-[11px] text-muted-foreground">{row.original.location}</span>
            )}
          </span>
        ),
      },
      {
        id: "status",
        header: "الحالة",
        accessorFn: (d) => (!d.enabled ? "بانتظار الاعتماد" : d.status === "online" ? "متصل" : "منقطع"),
        meta: { kind: "status" },
        cell: ({ row }) => {
          const d = row.original;
          const online = d.enabled && d.status === "online";
          return (
            <span
              className={`inline-flex items-center gap-1.5 text-xs font-medium ${!d.enabled ? "text-[var(--sem-warn)]" : online ? "text-[var(--status-active)]" : "text-[var(--sem-neg)]"}`}
            >
              <Circle aria-hidden className="size-2 fill-current" />
              {!d.enabled ? "بانتظار الاعتماد" : online ? "متصل" : "منقطع"}
            </span>
          );
        },
      },
      {
        id: "lastSeen",
        header: "آخر إشارة",
        accessorFn: (d) => fmtRelativeTime(d.lastSeenAt),
        // نصٌّ نسبيّ بالعربية («قبل ٣ دقائق») لا تاريخٌ لاتينيّ ⇒ بلا عزل اتّجاه.
        meta: { align: "center", width: "date" },
        cell: ({ row }) => (
          <span className="text-[11px] text-muted-foreground">{fmtRelativeTime(row.original.lastSeenAt)}</span>
        ),
      },
      {
        id: "punches",
        header: "البصمات المستلمة",
        accessorFn: (d) => (d.receivedPunches ?? 0).toLocaleString("en-US"),
        meta: { kind: "number", align: "center" },
        cell: ({ row }) => (
          <span className="text-xs">
            <span className="font-semibold">{(row.original.receivedPunches ?? 0).toLocaleString("en-US")}</span>
            {(row.original.pendingPunches ?? 0) > 0 && (
              <span className="mt-0.5 block text-[10px] text-[var(--sem-warn)]">
                {row.original.pendingPunches} بلا موظف
              </span>
            )}
          </span>
        ),
      },
      {
        id: "open",
        header: "تفاصيل",
        meta: { kind: "actions" },
        cell: ({ row }) => (
          <button
            type="button"
            aria-label={`عرض تفاصيل ${row.original.name}`}
            onClick={() => setSelectedDeviceId(row.original.id)}
            className="grid size-8 place-items-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <ChevronLeft aria-hidden className="size-4" />
          </button>
        ),
      },
    ],
    [selectedDeviceId],
  );

  /** أعمدة طابور البصمات — كلّها مشتقّة من الصفّ وحده. */
  const punchColumns = useMemo<ColumnDef<PunchRow, unknown>[]>(
    () => [
      {
        id: "punchAt",
        header: "الوقت",
        accessorFn: (p) => String(p.punchAt),
        meta: { kind: "datetime", align: "start" },
        cell: ({ row }) => <span className="text-xs">{String(row.original.punchAt)}</span>,
      },
      {
        id: "device",
        header: "الجهاز",
        accessorFn: (p) => p.deviceName ?? p.serialNumber,
        cell: ({ row }) => <span className="text-xs">{row.original.deviceName ?? row.original.serialNumber}</span>,
      },
      {
        id: "enrollId",
        header: "رقم المستخدم",
        accessorFn: (p) => p.enrollId,
        meta: { kind: "number", align: "center" },
        cell: ({ row }) => <span className="text-xs">{row.original.enrollId}</span>,
      },
      {
        id: "employee",
        header: "الموظف",
        accessorFn: (p) => p.employeeName ?? "غير مربوط — اربطه من زر «الربط»",
        meta: { width: "wide" },
        cell: ({ row }) => (
          <span className="text-xs">
            {row.original.employeeName ?? (
              <span className="text-[var(--sem-warn)]">غير مربوط — اربطه من زر «الربط»</span>
            )}
          </span>
        ),
      },
      {
        id: "mode",
        header: "الوسيلة",
        accessorFn: (p) => p.mode ?? "—",
        meta: { align: "center" },
        cell: ({ row }) => <span className="text-xs">{row.original.mode ?? "—"}</span>,
      },
      {
        id: "processed",
        header: "المعالجة",
        accessorFn: (p) => (p.processedAt ? (p.processNote ? "مركونة" : "في الحضور") : "بالانتظار"),
        meta: { kind: "status" },
        cell: ({ row }) => {
          const p = row.original;
          return (
            <span className="text-xs">
              {p.processedAt ? (
                p.processNote ? (
                  <span className="text-[var(--sem-neg)]" title={p.processNote}>
                    مركونة
                  </span>
                ) : (
                  <span className="text-[var(--sem-pos)]">في الحضور</span>
                )
              ) : (
                <span className="text-muted-foreground">بالانتظار</span>
              )}
            </span>
          );
        },
      },
    ],
    [],
  );
  const unattributedOrigins = pendingOrigins.filter(
    (o) => o.deviceId == null && !o.serialNumber,
  );
  const selectedOrigin = selectedDevice
    ? (pendingOrigins.find(
        (o) =>
          o.deviceId === selectedDevice.id ||
          (!!o.serialNumber && o.serialNumber === selectedDevice.serialNumber),
      ) ??
      unattributedOrigins[0] ??
      null)
    : null;
  // الوجهة التي تُكتب في الجهاز = النطاق الفرعي المملوك (لا مضيف لوحة الويب) — نطاق ثابت
  // يقبل تغيّر عنوان الخادم بتحديث DNS واحد بدل لمس كل جهاز.
  const myHost = HR_FINGERPRINT_TARGET.host;

  const employeeOptions = useMemo(() => opts.data?.managers ?? [], [opts.data]);

  useEffect(() => {
    if (visibleDevices.length === 0) {
      if (selectedDeviceId != null) setSelectedDeviceId(null);
      return;
    }
    if (!visibleDevices.some((d) => d.id === selectedDeviceId))
      setSelectedDeviceId(visibleDevices[0].id);
  }, [selectedDeviceId, visibleDevices]);

  const submit = () => {
    if (!form.name.trim()) {
      notify.warn("اسم الجهاز مطلوب");
      return;
    }
    const emptyOptional = editId != null ? null : undefined;
    const payload = {
      name: form.name.trim(),
      serialNumber: form.serialNumber.trim() || emptyOptional,
      protocol: form.protocol as "AIFACE_WS" | "ZKTECO_PUSH",
      model: form.model.trim() || emptyOptional,
      location: form.location.trim() || emptyOptional,
      branchId: form.branchId ? Number(form.branchId) : emptyOptional,
      deviceCode: form.deviceCode.trim() || emptyOptional,
      ip: form.ip.trim() || emptyOptional,
    };
    if (editId != null) update.mutate({ id: editId, ...payload });
    else create.mutate(payload);
  };

  /** يفتح نفس نموذج الإضافة بحالة تعديل مملوءة من صفّ الجهاز. */
  const startEdit = (d: {
    id: number;
    name: string;
    serialNumber: string | null;
    protocol: string | null;
    model: string | null;
    location: string | null;
    branchId: number | null;
    deviceCode: string | null;
    ip: string | null;
  }) => {
    if (create.isPending || update.isPending) return;
    setForm({
      name: d.name ?? "",
      serialNumber: d.serialNumber ?? "",
      protocol: d.protocol ?? "AIFACE_WS",
      model: d.model ?? "",
      location: d.location ?? "",
      branchId: d.branchId != null ? String(d.branchId) : "",
      deviceCode: d.deviceCode ?? "",
      ip: d.ip ?? "",
    });
    setEditId(d.id);
    setOpenAdd(true);
  };

  const deleteDevice = async (d: (typeof devices)[number]) => {
    const ok = await confirm({
      variant: "danger",
      title: "حذف صفّ الجهاز",
      description: `حذف «${d.name}» (${d.serialNumber ?? "بلا سريال"}). متاح لأنّه غير معتمَد وبلا بصمات — صفوفٌ كهذه تنشأ تلقائياً من فحوص الاتصال.`,
      confirmText: "حذف",
    });
    if (ok) del.mutate({ id: d.id });
  };

  const actionsForDevice = (d: (typeof devices)[number]): RowAction[] => [
    {
      key: "approve",
      kind: "approve",
      label: "اعتماد الجهاز",
      icon: BadgeCheck,
      hidden: d.enabled || !canApproveDevice,
      gate: { module: "hr", level: "FULL" },
      disabled: approve.isPending,
      disabledReason: ACTION_LABELS.saving,
      onSelect: () => approve.mutate({ id: d.id }),
    },
    {
      key: "edit",
      kind: "edit",
      label: "تعديل بيانات الجهاز",
      hidden: !canUpdateDevice,
      disabled: create.isPending || update.isPending,
      icon: Pencil,
      gate: { module: "hr", level: "FULL" },
      onSelect: () => startEdit(d),
    },
    {
      key: "map",
      kind: "edit",
      label: "ربط الموظفين",
      icon: Link2,
      hidden: !d.enabled || !canMapUsers,
      gate: { module: "hr", level: "FULL" },
      onSelect: () => setMapDeviceId(d.id),
    },
    {
      key: "logs",
      kind: "export",
      label: "سحب سجل البصمات",
      icon: DownloadCloud,
      hidden: !d.enabled || !canEnqueueCommand,
      gate: { module: "hr", level: "FULL" },
      disabled: command.isPending,
      disabledReason: "الجهاز ينفّذ أمراً آخر",
      onSelect: () => command.mutate({ deviceId: d.id, cmd: "getalllog" }),
    },
    {
      key: "users",
      kind: "export",
      label: "سحب مستخدمي الجهاز",
      icon: Users,
      hidden: !d.enabled || !canEnqueueCommand || d.protocol === "ZKTECO_PUSH",
      gate: { module: "hr", level: "FULL" },
      disabled: command.isPending,
      disabledReason: "الجهاز ينفّذ أمراً آخر",
      onSelect: () => command.mutate({ deviceId: d.id, cmd: "getuserlist" }),
    },
    {
      key: "time",
      kind: "edit",
      label: "مزامنة ساعة الجهاز",
      icon: Clock3,
      hidden: !d.enabled || !canEnqueueCommand || d.protocol === "ZKTECO_PUSH",
      gate: { module: "hr", level: "FULL" },
      disabled: command.isPending,
      disabledReason: "الجهاز ينفّذ أمراً آخر",
      onSelect: () => command.mutate({ deviceId: d.id, cmd: "settime" }),
    },
    {
      key: "delete",
      kind: "delete",
      label: "حذف الجهاز",
      icon: Trash2,
      variant: "destructive",
      hidden: d.enabled || !canDeleteDevice,
      gate: { module: "hr", level: "FULL" },
      disabled: del.isPending,
      disabledReason: ACTION_LABELS.deleting,
      onSelect: () => void deleteDevice(d),
    },
  ];

  const resetDeviceFilters = () => {
    setQuery("");
    setDeviceStatusFilter("all");
    setDeviceBranchFilter("all");
    setDeviceActionFilter("all");
  };

  const exportDevices = (format: "xlsx" | "csv") => {
    exportRows(visibleDevices, {
      filename: "أجهزة-الحضور",
      sheetName: "الأجهزة",
      format,
      columns: [
        { key: "name", header: "الجهاز" },
        { key: "serialNumber", header: "الرقم التسلسلي" },
        { key: "branchName", header: "الفرع" },
        { key: "location", header: "الموقع" },
        { key: "model", header: "الطراز" },
        { key: "status", header: "الحالة" },
        { key: "lastSeenAt", header: "آخر إشارة" },
        { key: "receivedPunches", header: "البصمات المستلمة" },
      ],
    });
  };

  const showDevicePunches = (deviceId: number) => {
    setPunchDeviceId(String(deviceId));
    setPunchOffset(0);
    window.setTimeout(
      () =>
        document
          .getElementById("device-punches")
          ?.scrollIntoView({ behavior: "smooth", block: "start" }),
      0,
    );
  };

  const testDeviceConnection = async (deviceId: number) => {
    try {
      const result = await list.refetch();
      const feedback = deviceConnectionFeedback(result, deviceId);
      notify[feedback.kind](feedback.message);
    } catch (error) { notify.err(error); }
  };

  return (
    <div className="space-y-3">
      <PageHeader
        title="أجهزة الحضور"
        description="إدارة الأجهزة ومتابعة وصول البصمات وحالات الربط."
        actions={
          <div className="flex gap-2">
            {canProcessFolds && (
              <Button
                variant="outline"
                disabled={processFolds.isPending}
                onClick={() => processFolds.mutate()}
              >
                <ListChecks className="size-4" /> معالجة البصمات الآن
              </Button>
            )}
            {canCreateDevice && (
              <Button disabled={create.isPending || update.isPending} onClick={() => setOpenAdd(true)}>
                <Plus className="size-4" /> جهاز جديد
              </Button>
            )}
          </div>
        }
      />

      <div className="flex flex-wrap items-center gap-x-5 gap-y-2 border-y py-2.5 text-xs">
        <span
          className={`inline-flex items-center gap-2 font-semibold ${bridge.isError || bridge.isLoading ? "text-muted-foreground" : bridgeOn ? "text-[var(--status-active)]" : "text-[var(--sem-neg)]"}`}
        >
          <Circle aria-hidden className="size-2 fill-current" />
          {bridge.isError ? "تعذّر التحقق من خدمة الاستقبال" : bridge.isLoading ? "جارٍ التحقق من خدمة الاستقبال…" : bridgeOn ? "خدمة الاستقبال تعمل" : "خدمة الاستقبال متوقفة"}
        </span>
        <span className="text-muted-foreground">
          <b className="text-foreground tabular-nums">{bridge.isError || bridge.isLoading ? "—" : onlineNow}</b> متصل الآن
        </span>
        <span className="text-muted-foreground">
          <b className="text-[var(--sem-warn)] tabular-nums">
            {needsAttention}
          </b>{" "}
          يحتاج متابعة
        </span>
        <span className="text-muted-foreground">
          <b className="text-foreground tabular-nums">{pendingPunchesTotal}</b>{" "}
          بصمة غير مرتبطة
        </span>
        {pendingOrigins.length > 0 && (
          <span className="inline-flex items-center gap-1.5 text-[var(--sem-warn)]">
            <ShieldQuestion aria-hidden className="size-3.5" />
            {pendingOrigins.length} طلب اتصال جديد
          </span>
        )}
      </div>

      {unattributedOrigins.length > 0 && !selectedDevice && (
        <div role="alert" className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--sem-warn)]/40 bg-[var(--sem-warn-bg)] px-3.5 py-2.5 text-xs text-[var(--sem-warn)]">
          <span>
            رُصدت {unattributedOrigins.length} محاولة اتصال محجوبة من عناوين شبكة غير موثّقة (<span dir="ltr">{unattributedOrigins.map((o) => o.ip).join(" ، ")}</span>). أضف جهاز الفرع أو اختره من الجدول لاعتماد العنوان وربطه بالجهاز.
          </span>
        </div>
      )}

      <div className="grid items-start gap-4 xl:grid-cols-[minmax(0,1fr)_420px]">
        <Card className="min-w-0 overflow-hidden">
          <CardHeader className="border-b p-3">
            <div className="flex flex-wrap items-center gap-2">
              <div className="flex shrink-0 items-baseline gap-2">
                <CardTitle className="text-sm">الأجهزة</CardTitle>
                <span className="text-[11px] text-muted-foreground">
                  {visibleDevices.length} صف
                </span>
              </div>

              <UnifiedSearchInput
                debounceMs={0}
                value={query}
                onChange={setQuery}
                placeholder="ابحث عن جهاز…"
                aria-label="البحث في الأجهزة"
                className="h-8 text-xs"
                wrapperClassName="min-w-36 flex-1"
                barcode={false}
              />

              <AppSelect
                aria-label="حالة الجهاز"
                className={selectCls + " h-8 !w-24 text-xs"}
                value={deviceStatusFilter}
                onValueChange={(next) => setDeviceStatusFilter(next)}
              >
                <option value="all">كل الحالات</option>
                <option value="online">متصل</option>
                <option value="offline">منقطع</option>
                <option value="pending">بانتظار الاعتماد</option>
              </AppSelect>

              <AppSelect
                aria-label="فرع الجهاز"
                className={selectCls + " h-8 !w-28 text-xs"}
                value={deviceBranchFilter}
                onValueChange={(next) => setDeviceBranchFilter(next)}
              >
                <option value="all">كل الفروع</option>
                <option value="none">بلا فرع</option>
                {(opts.data?.branches ?? []).map((branch) => (
                  <option key={branch.id} value={String(branch.id)}>
                    {branch.name}
                  </option>
                ))}
              </AppSelect>

              <AppSelect
                aria-label="الإجراء المطلوب"
                className={selectCls + " h-8 !w-32 text-xs"}
                value={deviceActionFilter}
                onValueChange={(next) => setDeviceActionFilter(next)}
              >
                <option value="all">كل الإجراءات</option>
                <option value="attention">يحتاج متابعة</option>
                <option value="unmatched">بصمات غير مرتبطة</option>
                <option value="approval">بانتظار الاعتماد</option>
              </AppSelect>

              {(activeDeviceFilterCount > 0 || query) && (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  aria-label={FILTER_LABELS.reset}
                  title={FILTER_LABELS.reset}
                  onClick={resetDeviceFilters}
                >
                  <X aria-hidden className="size-3.5" />
                </Button>
              )}

              <Button
                type="button"
                variant="outline"
                size="icon-sm"
                aria-label="تحديث الأجهزة"
                title="تحديث"
                disabled={list.isFetching || bridge.isFetching}
                onClick={() => void refresh()}
              >
                <RefreshCcw
                  aria-hidden
                  className={`size-3.5 ${list.isFetching || bridge.isFetching ? "animate-spin" : ""}`}
                />
              </Button>

              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button
                    type="button"
                    variant="outline"
                    size="icon-sm"
                    aria-label="تصدير الأجهزة"
                    title="تصدير"
                  >
                    <DownloadCloud aria-hidden className="size-3.5" />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="start">
                  <DropdownMenuItem onSelect={() => exportDevices("xlsx")}>
                    <FileSpreadsheet aria-hidden />
                    تصدير Excel
                  </DropdownMenuItem>
                  <DropdownMenuItem onSelect={() => exportDevices("csv")}>
                    <DownloadCloud aria-hidden />
                    تصدير CSV
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </div>
          </CardHeader>
          <CardContent className="p-0">
            {/* مُضمَّن: العدّ والملاحظة في الشريط أسفله وترويسة البطاقة أعلاه — فلا شريطَ حالةٍ ثانٍ. */}
            <DataTable<DeviceRow>
              embedded
              columns={deviceColumns}
              data={visibleDevices}
              /* البحث والفلاتر في ترويسة البطاقة (تُغذّي visibleDevices) — بلا هذا يظهر حقلا
                 بحثٍ متجاوران، وتُعلن الشاشةُ «لا أجهزة بعد» بينما الفلترُ وحده هو الحاجب. */
              searchable={false}
              externalFiltersActive={activeDeviceFilterCount > 0 || query.trim() !== ""}
              pageSize={Infinity}
              loading={list.isLoading}
              errorState={{ isError: list.isError, message: "تعذّر تحميل الأجهزة.", onRetry: () => void list.refetch() }}
              onRowClick={(d) => setSelectedDeviceId(d.id)}
              /* `!` مقصود: `odd:bg-background` على الصفّ أعلى خصوصيّةً من صنفٍ مجرّد ⇒ بلا
                 !important يختفي تمييزُ الجهاز المختار على الصفوف الفردية (وهو المؤشّر الوحيد
                 بعد أن سقط `aria-selected` بالتحويل). */
              getRowClassName={(d) => (d.id === selectedDeviceId ? "!bg-primary/10" : undefined)}
              /*
               * كروتُ الهاتف — بديلُ `hidden md:table-cell` الذي أسقطه التحويل (انظر تعليق
               * `deviceColumns`). دون `md` تُعرَض هذه الكروت وفوقها الجدولُ كاملاً، فلا
               * يُجرّ الجدولُ جانبياً ولا يُخفى عمود.
               * ⚠️ مسارُ الكروت في `DataTable` لا يستدعي `getRowClassName` ⇒ تمييزُ الجهاز
               * المختار يُكتب هنا صراحةً، وإلّا ضاع المؤشّرُ الوحيد على الهاتف.
               */
              mobileCardRenderer={(d) => {
                const online = d.enabled && d.status === "online";
                const serial = d.serialNumber ?? d.model ?? null;
                return (
                  <MobileDataCard
                    key={d.id}
                    title={d.name}
                    /* `dir="ltr"` كما في الجدول الخامّ وفي عمود «الجهاز»: الرقم التسلسليّ
                       قيمةٌ لاتينية داخل صفحة RTL، فبلا عزلٍ تنقلب شرطاتُه وأرقامه في
                       العرض (`AI518-01/24` تُقرأ مقلوبة). */
                    subtitle={serial ? <span dir="ltr">{serial}</span> : undefined}
                    badge={{
                      label: !d.enabled ? "بانتظار الاعتماد" : online ? "متصل" : "منقطع",
                      variant: !d.enabled ? "warning" : online ? "success" : "destructive",
                    }}
                    metadata={[
                      {
                        /* الموقعُ مضمومٌ إلى الفرع بنفس صيغة لوحة التفاصيل أعلاه
                           (`الفرع · الموقع`). عمودُ «الفرع» في الجدول الخامّ كان ظاهراً
                           على الهاتف بسطرَيه، فإسقاطُ الموقع هنا يخسر ما كان مرئياً قبل
                           التحويل — وهو التمييزُ الوحيد بين جهازَي فرعٍ واحد. */
                        label: "الفرع",
                        value: `${d.branchName ?? "بلا فرع"}${d.location ? ` · ${d.location}` : ""}`,
                        icon: MapPin,
                      },
                      { label: "آخر إشارة", value: fmtRelativeTime(d.lastSeenAt), icon: Clock3 },
                      {
                        label: "البصمات المستلمة",
                        value: (d.receivedPunches ?? 0).toLocaleString("en-US"),
                        icon: Fingerprint,
                      },
                      ...((d.pendingPunches ?? 0) > 0
                        ? [{
                            label: "بلا موظف",
                            value: (d.pendingPunches ?? 0).toLocaleString("en-US"),
                            icon: ShieldQuestion,
                          }]
                        : []),
                    ]}
                    onClick={() => setSelectedDeviceId(d.id)}
                    ariaLabel={`عرض تفاصيل ${d.name}`}
                    /* `mx-3`: حاوية البطاقة `CardContent p-0` (صحيحٌ للجدول الممتدّ حافّةً
                       لحافّة) — فبلا هذا الإزاحة تلتصق حوافُّ الكروت المُدوَّرة بحافّة البطاقة. */
                    className={`mx-3 ${d.id === selectedDeviceId ? "border-primary bg-primary/10" : ""}`}
                  />
                );
              }}
              emptyState="لا أجهزة بعد. أضف جهازاً أو وجّهه إلى الخادم ليظهر هنا."
              emptyFilteredState="لا توجد أجهزة مطابقة للبحث والفلاتر."
            />
            <div className="flex flex-wrap items-center justify-between gap-2 border-t px-4 py-2.5 text-[11px] text-muted-foreground">
              <span>
                عرض {visibleDevices.length} من {total} جهاز
              </span>
              <span className="inline-flex items-center gap-1.5">
                <Activity aria-hidden className="size-3.5" /> تحديث تلقائي كل 15
                ثانية
              </span>
            </div>
          </CardContent>
        </Card>

        <HrDeviceDetailCard
          selectedDevice={selectedDevice}
          selectedOrigin={selectedOrigin}
          canApprove={canApproveDevice}
          canMapUsers={canMapUsers}
          canManageOrigins={canManageOrigins}
          actionsForDevice={actionsForDevice}
          onApprove={(id) => approve.mutate({ id })}
          isApprovePending={approve.isPending}
          onShowDevicePunches={showDevicePunches}
          onTestConnection={(id) => void testDeviceConnection(id)}
          onOpenUserMapping={(id) => setMapDeviceId(id)}
          onTrustOrigin={(originId, deviceId) =>
            trustOrigin.mutate({
              id: originId,
              ...(deviceId != null ? { deviceId } : {}),
            })
          }
          isTrustOriginPending={trustOrigin.isPending}
          onDismissOrigin={(id) => dismissOrigin.mutate({ id })}
          isDismissOriginPending={dismissOrigin.isPending}
          onOpenGuide={() => setGuideOpen(true)}
        />
      </div>

      {/* البصمات الخام */}
      <Card id="device-punches" className="scroll-mt-4">
        <CardHeader className="space-y-3">
          <div className="flex items-center justify-between flex-wrap gap-2">
            <CardTitle className="text-base">البصمات الواردة</CardTitle>
            <label className="flex items-center gap-2 text-xs cursor-pointer select-none">
              <input
                type="checkbox"
                className="accent-primary"
                checked={unmatchedOnly}
                onChange={(e) => setUnmatchedOnly(e.target.checked)}
              />
              غير المربوطة بموظف فقط
            </label>
          </div>
          <div className="flex flex-wrap items-end gap-2">
            <FilterField label="الجهاز">
              <AppSelect
                className="h-9"
                value={punchDeviceId}
                onValueChange={(next) => setPunchDeviceId(next)}
                aria-label="الجهاز"
              >
                <option value="">كل الأجهزة</option>
                {devices.map((d) => (
                  <option key={d.id} value={String(d.id)}>
                    {d.name}
                  </option>
                ))}
              </AppSelect>
            </FilterField>
            <FilterField label="الموظف">
              <AppSelect
                className="h-9"
                value={punchEmployeeId}
                onValueChange={(next) => setPunchEmployeeId(next)}
                aria-label="الموظف"
              >
                <option value="">كل الموظفين</option>
                {employeeOptions.map((emp) => (
                  <option key={emp.id} value={String(emp.id)}>
                    {emp.name}
                  </option>
                ))}
              </AppSelect>
            </FilterField>
            <FilterField label="من تاريخ">
              <Input
                type="date"
                dir="ltr"
                value={punchDateFrom}
                onChange={(e) => setPunchDateFrom(e.target.value)}
                className="h-9 w-36"
                aria-label="من تاريخ"
              />
            </FilterField>
            <FilterField label="إلى تاريخ">
              <Input
                type="date"
                dir="ltr"
                value={punchDateTo}
                onChange={(e) => setPunchDateTo(e.target.value)}
                className="h-9 w-36"
                aria-label="إلى تاريخ"
              />
            </FilterField>
            {punchFiltersActive && (
              <Button
                variant="ghost"
                size="sm"
                onClick={resetPunchFilters}
                className="text-muted-foreground"
              >
                <X aria-hidden className="size-4" /> {FILTER_LABELS.reset}
              </Button>
            )}
          </div>
        </CardHeader>
        <CardContent className="p-0">
          {/* ترقيمٌ خادميّ (offset + hasMore) — استبدل زرَّي «الأحدث/الأقدم» اليدويَّين كي لا
             يقفز شريطان بمقدارَين مختلفَين فتُتخطّى صفوفٌ بصمت. */}
          <DataTable<PunchRow>
            columns={punchColumns}
            data={punches.data?.rows ?? []}
            /* الفلاتر في ترويسة البطاقة أعلاه (تُغذّي الاستعلام) — بلا هذا يظهر حقلا بحثٍ متجاوران. */
            searchable={false}
            externalFiltersActive={punchFiltersActive || unmatchedOnly}
            loading={punches.isLoading}
            errorState={{ isError: punches.isError, message: punches.error?.message, onRetry: () => void punches.refetch() }}
            serverPagination={{
              page: Math.floor(punchOffset / 25),
              onPageChange: (next) => setPunchOffset(next * 25),
              pageSize: 25,
              hasMore: punches.data?.hasMore,
              isFetching: punches.isFetching,
            }}
            emptyText="لا بصمات واردة بعد — ستظهر هنا لحظة وصولها من الأجهزة."
          />
        </CardContent>
      </Card>

      <HrDeviceUsersDialog
        open={mapDeviceId != null}
        onClose={() => {
          setMapDeviceId(null);
          setDeviceUserQuery("");
        }}
        deviceUserQuery={deviceUserQuery}
        setDeviceUserQuery={setDeviceUserQuery}
        visibleDeviceUsers={visibleDeviceUsers}
        deviceUsersLoading={deviceUsers.isLoading}
        totalDeviceUsers={deviceUsers.data?.length ?? 0}
        employeeOptions={employeeOptions}
        deviceUsersError={deviceUsers.isError}
        employeeOptionsLoading={opts.isLoading}
        employeeOptionsError={opts.isError}
        isMapping={mapUser.isPending}
        onRetryUsers={() => void deviceUsers.refetch()}
        onRetryEmployees={() => void opts.refetch()}
        onMapUser={(enrollId, employeeId, effectiveFrom) => {
          if (mapDeviceId != null && !mappingLock.current && !mapUser.isPending && !deviceUsers.isError && !opts.isError && opts.isSuccess) {
            mappingLock.current = true;
            mapUser.mutate({
              deviceId: mapDeviceId,
              enrollId,
              employeeId,
              effectiveFrom: effectiveFrom ?? undefined,
            });
          }
        }}
      />

      <HrDeviceGuideDialog
        open={guideOpen}
        onClose={() => setGuideOpen(false)}
        myHost={myHost}
        bridgePort={bridgePort}
      />

      <HrDeviceFormDialog
        open={openAdd}
        onClose={() => {
          if (create.isPending || update.isPending) return;
          setOpenAdd(false);
          setForm({ ...emptyForm });
          setEditId(null);
        }}
        editId={editId}
        form={form}
        setForm={setForm}
        branches={opts.data?.branches ?? []}
        isPending={create.isPending || update.isPending}
        onSubmit={submit}
      />
    </div>
  );
}
