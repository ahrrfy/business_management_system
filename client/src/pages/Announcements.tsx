import { useEffect, useMemo, useRef, useState } from "react";
import { useSearch } from "wouter";
import { ACTION_LABELS } from "@shared/actionLabels";
import { PageHeader } from "@/components/PageHeader";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { UnifiedSearchInput } from "@/components/search/UnifiedSearchInput";
import { Textarea } from "@/components/ui/textarea";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Badge } from "@/components/ui/badge";
import { AppSelect } from "@/components/ui/AppSelect";
import { DataTable } from "@/components/data-table/DataTable";
import type { ColumnDef } from "@tanstack/react-table";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
  DialogDescription,
} from "@/components/ui/dialog";
import { trpc } from "@/lib/trpc";
import { errMsg, notify } from "@/lib/notify";
import { fmtDate } from "@/lib/date";
import { printReportDoc } from "@/lib/printing/reportDoc";
import { playAnnouncementChime } from "@/lib/notifyBeep";
import { ROLES, hasModuleAccess, type PermissionMap } from "@shared/permissions";
import {
  BellRing,
  Plus,
  Radio,
  Eye,
  CheckCircle2,
  Clock,
  Building2,
  ShieldAlert,
  Users,
  AlertTriangle,
  RotateCcw,
  CheckCheck,
  Printer,
  FileText,
} from "lucide-react";

type AnnouncementPriority = "NORMAL" | "IMPORTANT" | "CRITICAL";
type AnnouncementAudienceType = "ALL" | "BRANCH" | "ROLE";

interface AnnouncementRow {
  id: number;
  title: string;
  body: string;
  priority: AnnouncementPriority;
  audienceType: AnnouncementAudienceType;
  audienceBranchId: number | null;
  audienceRole: string | null;
  requiresAck: boolean;
  isActive: boolean;
  createdAt: string | Date;
  expiresAt: string | Date | null;
  readCount: number;
  ackCount: number;
  recipientCount?: number;
}

export default function Announcements() {
  const utils = trpc.useUtils();
  const me = trpc.auth.me.useQuery();

  const isOwnerOrAdmin = me.data?.role === "admin" || me.data?.isOwner === true;
  const canManage =
    isOwnerOrAdmin ||
    me.data?.role === "manager" ||
    (!!me.data?.role &&
      hasModuleAccess(
        me.data.role,
        me.data.permissionsOverride as PermissionMap | null | undefined,
        "announcements",
        "FULL",
      ));
  const userBranchId = me.data?.branchId != null ? String(me.data.branchId) : "";

  const [includeInactive, setIncludeInactive] = useState(true);
  const [searchQuery, setSearchQuery] = useState("");
  const [priorityFilter, setPriorityFilter] = useState("ALL");
  const [audienceFilter, setAudienceFilter] = useState("ALL_AUDIENCES");

  // نوافذ الحوار
  const [createDialogOpen, setCreateDialogOpen] = useState(false);
  const [readersModalId, setReadersModalId] = useState<number | null>(null);
  const urlSearch = useSearch();
  const appliedUrlIdRef = useRef<string | null>(null);
  useEffect(() => {
    const rawId = new URLSearchParams(urlSearch).get("id");
    if (!rawId || appliedUrlIdRef.current === rawId) return;
    const parsedId = Number(rawId);
    if (Number.isInteger(parsedId) && parsedId > 0) {
      appliedUrlIdRef.current = rawId;
      setReadersModalId(parsedId);
    }
  }, [urlSearch]);

  // حقول نموذج إنشاء إعلان جديد
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [priority, setPriority] = useState<AnnouncementPriority>("IMPORTANT");
  const [audienceType, setAudienceType] = useState<AnnouncementAudienceType>("ALL");
  const [audienceBranchId, setAudienceBranchId] = useState<string>("");
  const [audienceRole, setAudienceRole] = useState<string>("");
  const [requiresAck, setRequiresAck] = useState(false);
  const [expiresAtDate, setExpiresAtDate] = useState<string>("");

  // استعلام الفروع
  const branchesQuery = trpc.branches.list.useQuery();
  const branches = branchesQuery.data || [];

  // استعلام الإعلانات الإداري (حجم كافٍ لتجنب الاقتصاص المبكر)
  const announcementsQuery = trpc.announcements.list.useQuery(
    { includeInactive, limit: 200 },
    { refetchOnWindowFocus: false },
  );

  // استعلام تفاصيل القراء للإعلان المحدد
  const readersQuery = trpc.announcements.get.useQuery(
    { id: readersModalId || 1 },
    { enabled: Boolean(readersModalId) },
  );

  // إجراء النشر
  const createMutation = trpc.announcements.create.useMutation({
    onSuccess: () => {
      notify.ok("تم نشر الإعلان الإداري بنجاح وتعميمه");
      playAnnouncementChime(priority);
      setCreateDialogOpen(false);
      resetForm();
      utils.announcements.list.invalidate();
      utils.announcements.mine.invalidate();
    },
    onError: (err) => {
      notify.err(err.message || "فشل نشر الإعلان");
    },
  });

  // إجراء التفعيل والتعطيل
  const toggleActiveMutation = trpc.announcements.setActive.useMutation({
    onSuccess: () => {
      notify.ok("تم تحديث حالة الإعلان بنجاح");
      utils.announcements.list.invalidate();
      utils.announcements.mine.invalidate();
    },
    onError: (err) => {
      notify.err(err.message || "فشل تغيير حالة الإعلان");
    },
  });

  const resetForm = () => {
    setTitle("");
    setBody("");
    setPriority("IMPORTANT");
    if (isOwnerOrAdmin) {
      setAudienceType("ALL");
      setAudienceBranchId("");
    } else {
      setAudienceType("BRANCH");
      setAudienceBranchId(userBranchId);
    }
    setAudienceRole("");
    setRequiresAck(false);
    setExpiresAtDate("");
  };

  const openCreateDialog = () => {
    resetForm();
    setCreateDialogOpen(true);
  };

  const handleCreateSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!canManage) {
      notify.err("ليست لديك صلاحية نشر إعلانات");
      return;
    }
    if (!title.trim()) {
      notify.err("يرجى إدخال عنوان الإعلان");
      return;
    }
    if (!body.trim()) {
      notify.err("يرجى إدخال نص وتفاصيل الإعلان");
      return;
    }

    // حوكمة الفرع للمدير غير الأدمن
    if (!isOwnerOrAdmin) {
      if (audienceType !== "BRANCH" || audienceBranchId !== userBranchId) {
        notify.err("مدير الفرع يبث إلى فرعه وحده");
        return;
      }
    } else {
      if (audienceType === "BRANCH" && !audienceBranchId) {
        notify.err("يرجى تحديد الفرع المستهدف للإعلان");
        return;
      }
      if (audienceType === "ROLE" && !audienceRole) {
        notify.err("يرجى تحديد الدور الوظيفي المستهدف");
        return;
      }
    }

    let parsedExpires: string | undefined = undefined;
    if (expiresAtDate) {
      // توقيت بغداد القياسي UTC+03:00 (العراق لا يطبّق التوقيت الصيفي)
      const d = new Date(`${expiresAtDate}T23:59:59.999+03:00`);
      if (d.getTime() <= Date.now()) {
        notify.err("تاريخ الانتهاء يجب أن يكون في المستقبل");
        return;
      }
      parsedExpires = d.toISOString();
    }

    createMutation.mutate({
      title: title.trim(),
      body: body.trim(),
      priority,
      audienceType,
      audienceBranchId: audienceType === "BRANCH" ? Number(audienceBranchId) : null,
      audienceRole: audienceType === "ROLE" ? audienceRole : null,
      requiresAck,
      expiresAt: parsedExpires,
    });
  };

  // طباعة وتصدير تقرير الإقرارات الرسمي بنسق PDF
  const handlePrintComplianceReport = (
    announcementData?: {
      id: number;
      title: string;
      body: string;
      priority: AnnouncementPriority;
      audienceType: AnnouncementAudienceType;
      requiresAck: boolean;
      recipientCount?: number;
      createdAt?: string | Date;
    },
    readersList?: Array<{
      userId: number;
      userName: string | null;
      readAt: string | Date;
      acknowledgedAt: string | Date | null;
    }>
  ) => {
    const targetAnnouncement = announcementData || readersQuery.data?.announcement;
    const readers = readersList || readersQuery.data?.readers || [];

    if (!targetAnnouncement) {
      notify.err("بيانات الإعلان غير متوفرة للطباعة");
      return;
    }

    const priorityLabel =
      targetAnnouncement.priority === "CRITICAL"
        ? "عاجل وطارئ"
        : targetAnnouncement.priority === "IMPORTANT"
          ? "توجيه إداري هام"
          : "إعلان داخلي عام";

    const audienceLabel =
      targetAnnouncement.audienceType === "ALL"
        ? "كافة الفروع والموظفين"
        : targetAnnouncement.audienceType === "BRANCH"
          ? "فرع محدد"
          : "دور وظيفي محدد";

    const ackCount = readers.filter((r) => r.acknowledgedAt).length;
    const totalReaders = readers.length;
    const recipientTotal =
      typeof targetAnnouncement.recipientCount === "number" && targetAnnouncement.recipientCount > 0
        ? targetAnnouncement.recipientCount
        : totalReaders;
    const ackRate = targetAnnouncement.requiresAck
      ? recipientTotal > 0
        ? Math.round((ackCount / recipientTotal) * 100)
        : 0
      : recipientTotal > 0
        ? Math.round((totalReaders / recipientTotal) * 100)
        : 0;

    printReportDoc({
      title: "كشف إقرارات واطلاع الموظفين على التوجيه الإداري",
      docNum: `ANN-${targetAnnouncement.id}`,
      headerExtra: [
        { label: "عنوان الإعلان", value: targetAnnouncement.title },
        { label: "مستوى الأولوية", value: priorityLabel },
        { label: "الجمهور المستهدف", value: audienceLabel },
        { label: "طبيعة الإشعار", value: targetAnnouncement.requiresAck ? "إقرار إلزامي بالعلم" : "إشعار عام" },
        { label: "تاريخ النشر", value: targetAnnouncement.createdAt ? fmtDate(targetAnnouncement.createdAt) : "—" },
      ],
      meta: [
        {
          title: "بيانات نص الإعلان والتوجيه الإداري",
          fields: [
            { label: "العنوان المعتمد", value: targetAnnouncement.title },
            { label: "نص التوجيه الإداري", value: targetAnnouncement.body },
          ],
        },
      ],
      summary: [
        { label: "إجمالي المستهدفين", value: `${recipientTotal} موظف`, currency: false },
        { label: "إجمالي المطلعين", value: `${totalReaders} موظف`, currency: false },
        { label: "المقرون بالعلم", value: `${ackCount} موظف`, currency: false },
        {
          label: targetAnnouncement.requiresAck ? "نسبة الالتزام بالإقرار" : "نسبة الاطلاع",
          value: `${ackRate}%`,
          large: true,
          bold: true,
          currency: false,
        },
      ],
      columns: [
        { key: "userName", label: "اسم الموظف" },
        { key: "readAt", label: "تاريخ ووقت الاطلاع" },
        { key: "ackStatus", label: "حالة الإقرار بالعلم" },
        { key: "ackDate", label: "توقيت الإقرار" },
        { key: "signature", label: "المصادقة الرقمية" },
      ],
      rows:
        readers.length > 0
          ? readers.map((r) => ({
              userName: r.userName || `الموظف رقم ${r.userId}`,
              readAt: fmtDate(r.readAt),
              ackStatus: r.acknowledgedAt ? "تم الإقرار بالعلم" : targetAnnouncement.requiresAck ? "بانتظار الإقرار" : "اطلع فقط",
              ackDate: r.acknowledgedAt ? fmtDate(r.acknowledgedAt) : "—",
              signature: r.acknowledgedAt ? "إقرار إلكتروني موثق" : "—",
            }))
          : [
              {
                userName: "لا يوجد اطلاع حتى الآن",
                readAt: "—",
                ackStatus: "—",
                ackDate: "—",
                signature: "—",
              },
            ],
      emptyText: "لم يسجل أي موظف اطلاعه على هذا الإعلان بعد.",
    });
  };

  const handleDirectPrintAnnouncement = async (item: AnnouncementRow) => {
    try {
      const res = await utils.client.announcements.get.query({ id: item.id });
      handlePrintComplianceReport(res.announcement as unknown as Parameters<typeof handlePrintComplianceReport>[0], res.readers);
    } catch {
      notify.err("تعذر جلب سجل القراء لطباعة التقرير");
    }
  };

  const rawRows = (announcementsQuery.data || []) as AnnouncementRow[];

  // تصفية البيانات
  const filteredRows = useMemo(() => {
    return rawRows.filter((item) => {
      if (priorityFilter !== "ALL" && item.priority !== priorityFilter) {
        return false;
      }
      if (audienceFilter !== "ALL_AUDIENCES" && item.audienceType !== audienceFilter) {
        return false;
      }
      if (searchQuery.trim()) {
        const q = searchQuery.toLowerCase();
        const matchesTitle = item.title.toLowerCase().includes(q);
        const matchesBody = item.body.toLowerCase().includes(q);
        if (!matchesTitle && !matchesBody) return false;
      }
      return true;
    });
  }, [rawRows, priorityFilter, audienceFilter, searchQuery]);

  // استبعاد الإعلانات منتهية الصلاحية من المؤشرات النشطة الحقيقية
  const isEffectiveActive = (r: AnnouncementRow) =>
    r.isActive && (!r.expiresAt || new Date(r.expiresAt).getTime() > Date.now());

  const activeCount = rawRows.filter(isEffectiveActive).length;
  const totalReads = rawRows.reduce((acc, r) => acc + (r.readCount || 0), 0);
  const totalAcks = rawRows.reduce((acc, r) => acc + (r.ackCount || 0), 0);
  const criticalCount = rawRows.filter((r) => isEffectiveActive(r) && r.priority === "CRITICAL").length;

  const branchMap = useMemo(() => {
    return new Map<number, string>(branches.map((b) => [b.id, b.name]));
  }, [branches]);

  const roleMap = useMemo(() => {
    return new Map<string, string>(ROLES.map((r) => [r.key, r.label]));
  }, []);

  const columns: ColumnDef<AnnouncementRow>[] = [
    {
      id: "priority",
      header: "مستوى الأولوية",
      cell: ({ row }) => {
        const item = row.original;
        if (item.priority === "CRITICAL") {
          return (
            <Badge variant="outline" className="border-destructive/30 bg-destructive/10 text-destructive font-bold">
              <ShieldAlert className="size-3 me-1" aria-hidden />
              عاجل وطارئ
            </Badge>
          );
        }
        if (item.priority === "IMPORTANT") {
          return (
            <Badge variant="outline" className="border-stock-low/30 bg-stock-low/10 text-stock-low font-bold">
              <AlertTriangle className="size-3 me-1" aria-hidden />
              توجيه إداري
            </Badge>
          );
        }
        return (
          <Badge variant="outline" className="border-primary/30 bg-primary/10 text-primary font-medium">
            <Radio className="size-3 me-1" aria-hidden />
            إعلان داخلي
          </Badge>
        );
      },
    },
    {
      id: "title",
      header: "عنوان الإعلان والتفاصيل",
      cell: ({ row }) => {
        const item = row.original;
        return (
          <div className="max-w-md space-y-1 text-start">
            <div className="font-semibold text-sm text-foreground flex items-center gap-2">
              <span>{item.title}</span>
              {item.requiresAck && (
                <Badge variant="secondary" className="text-2xs font-bold px-1.5 py-0 border">
                  إقرار إلزامي
                </Badge>
              )}
            </div>
            <p className="text-xs text-muted-foreground line-clamp-2 leading-relaxed">
              {item.body}
            </p>
          </div>
        );
      },
    },
    {
      id: "audienceType",
      header: "الجمهور المستهدف",
      cell: ({ row }) => {
        const item = row.original;
        if (item.audienceType === "ALL") {
          return (
            <span className="inline-flex items-center gap-1 text-xs text-foreground font-medium">
              <Users className="size-3.5 text-muted-foreground" aria-hidden />
              كافة الموظفين والفروع
            </span>
          );
        }
        if (item.audienceType === "BRANCH") {
          const bName = (item.audienceBranchId && branchMap.get(item.audienceBranchId)) || `فرع رقم ${item.audienceBranchId}`;
          return (
            <span className="inline-flex items-center gap-1 text-xs text-foreground font-medium">
              <Building2 className="size-3.5 text-muted-foreground" aria-hidden />
              {bName}
            </span>
          );
        }
        const rName = (item.audienceRole && roleMap.get(item.audienceRole)) || item.audienceRole || "دور مخصص";
        return (
          <span className="inline-flex items-center gap-1 text-xs text-foreground font-medium">
            <Users className="size-3.5 text-muted-foreground" aria-hidden />
            {rName}
          </span>
        );
      },
    },
    {
      id: "createdAt",
      header: "تاريخ النشر والانتهاء",
      cell: ({ row }) => {
        const item = row.original;
        const expired = item.expiresAt && new Date(item.expiresAt).getTime() <= Date.now();
        return (
          <div className="text-xs space-y-0.5 text-muted-foreground">
            <div>نُشر: {fmtDate(item.createdAt)}</div>
            {item.expiresAt ? (
              <div className="flex items-center gap-1 text-xs">
                <Clock className="size-3 text-muted-foreground" aria-hidden />
                <span className={expired ? "text-destructive font-semibold" : ""}>
                  ينتهي: {fmtDate(item.expiresAt)}
                </span>
                {expired && <Badge variant="outline" className="text-2xs px-1 py-0 text-destructive border-destructive/30">منتهي</Badge>}
              </div>
            ) : (
              <div className="text-xs">صلاحية دائمة</div>
            )}
          </div>
        );
      },
    },
    {
      id: "readCount",
      header: "القراءات والإقرارات",
      cell: ({ row }) => {
        const item = row.original;
        return (
          <div className="text-xs space-y-1">
            <div className="flex items-center gap-1.5 text-muted-foreground">
              <Eye className="size-3.5 text-primary" aria-hidden />
              <span>{item.readCount.toLocaleString("ar-IQ-u-nu-latn")} قراءة</span>
            </div>
            {item.requiresAck && (
              <div className="flex items-center gap-1.5 font-medium text-money-positive">
                <CheckCheck className="size-3.5 text-money-positive" aria-hidden />
                <span>{item.ackCount.toLocaleString("ar-IQ-u-nu-latn")} إقرار</span>
              </div>
            )}
          </div>
        );
      },
    },
    {
      id: "isActive",
      header: "الحالة",
      cell: ({ row }) => {
        const item = row.original;
        return (
          <div className="flex items-center gap-2">
            <Switch
              checked={item.isActive}
              disabled={!canManage || toggleActiveMutation.isPending}
              onCheckedChange={(checked) => {
                toggleActiveMutation.mutate({ id: item.id, isActive: checked });
              }}
              aria-label="تفعيل أو تعطيل الإعلان"
            />
            <span className="text-xs font-medium text-muted-foreground">
              {item.isActive ? "نشط" : "معطل"}
            </span>
          </div>
        );
      },
    },
    {
      id: "id",
      header: "الإجراءات",
      cell: ({ row }) => {
        const item = row.original;
        return (
          <div className="flex items-center gap-1.5">
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => setReadersModalId(item.id)}
              className="h-8 text-xs font-medium"
            >
              <Eye className="size-3.5 me-1 text-primary" aria-hidden />
              سجل القراء
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => void handleDirectPrintAnnouncement(item)}
              className="h-8 px-2 text-xs font-medium text-muted-foreground hover:text-foreground"
              title="طباعة كشف الإقرارات (PDF)"
              aria-label="طباعة كشف الإقرارات (PDF)"
            >
              <Printer className="size-3.5" aria-hidden />
            </Button>
          </div>
        );
      },
    },
  ];

  return (
    <div className="space-y-2.5" dir="rtl">
      <PageHeader
        title="إدارة ونشر إعلانات الشركة"
        description="نشر التعميمات الإدارية وإعلانات الفروع ومتابعة الاطلاع والإقرارات."
        breadcrumbs={[
          { label: "الرئيسية", href: "/" },
          { label: "الإعلانات والتوجيهات" },
        ]}
        actions={
          canManage ? (
            <Button
              type="button"
              onClick={openCreateDialog}
              className="font-bold flex items-center gap-2"
            >
              <Plus className="size-4" aria-hidden />
              <span>نشر إعلان جديد</span>
            </Button>
          ) : null
        }
      />

      {/* شريط المؤشرات العلوي المدمج */}
      <div className="flex flex-wrap items-center gap-x-5 gap-y-1.5 rounded-xl border bg-muted/20 px-3.5 py-2 text-xs">
        <div className="flex items-center gap-1.5">
          <BellRing className="size-3.5 text-primary" aria-hidden />
          <span className="text-muted-foreground">الإعلانات النشطة:</span>
          <span className="font-extrabold tabular-nums text-foreground">
            {activeCount.toLocaleString("ar-IQ-u-nu-latn")}
          </span>
        </div>
        <span className="text-border">|</span>
        <div className="flex items-center gap-1.5">
          <ShieldAlert className="size-3.5 text-destructive" aria-hidden />
          <span className="text-muted-foreground">توجيهات عاجلة وطارئة:</span>
          <span className="font-extrabold tabular-nums text-destructive">
            {criticalCount.toLocaleString("ar-IQ-u-nu-latn")}
          </span>
        </div>
        <span className="text-border">|</span>
        <div className="flex items-center gap-1.5">
          <Eye className="size-3.5 text-primary" aria-hidden />
          <span className="text-muted-foreground">إجمالي القراءات:</span>
          <span className="font-extrabold tabular-nums text-foreground">
            {totalReads.toLocaleString("ar-IQ-u-nu-latn")}
          </span>
        </div>
        <span className="text-border">|</span>
        <div className="flex items-center gap-1.5">
          <CheckCircle2 className="size-3.5 text-money-positive" aria-hidden />
          <span className="text-muted-foreground">الإقرارات الرسمية بالعلم:</span>
          <span className="font-extrabold tabular-nums text-money-positive">
            {totalAcks.toLocaleString("ar-IQ-u-nu-latn")}
          </span>
        </div>
      </div>

      {/* شريط البحث والتصفية الأفقي الرشيق */}
      <div className="flex flex-wrap items-center gap-2 rounded-xl border border-border/75 bg-muted/35 px-2.5 py-1.5">
        <UnifiedSearchInput
          debounceMs={0}
          placeholder="بحث في عناوين ونصوص الإعلانات…"
          value={searchQuery}
          onChange={setSearchQuery}
          wrapperClassName="flex-1 min-w-[200px]"
          className="h-8 text-xs"
          barcode={false}
        />

        <div className="w-36">
          <AppSelect
            size="sm"
            className="h-8 text-xs"
            value={priorityFilter}
            onValueChange={setPriorityFilter}
            placeholder="كل الأولويات"
            aria-label="تصفية حسب الأولوية"
          >
            <option value="ALL">كل الأولويات</option>
            <option value="CRITICAL">عاجل وطارئ</option>
            <option value="IMPORTANT">توجيه إداري</option>
            <option value="NORMAL">إعلان داخلي</option>
          </AppSelect>
        </div>

        <div className="w-40">
          <AppSelect
            size="sm"
            className="h-8 text-xs"
            value={audienceFilter}
            onValueChange={setAudienceFilter}
            placeholder="كل المستهدفين"
            aria-label="تصفية حسب الجمهور المستهدف"
          >
            <option value="ALL_AUDIENCES">كل المستهدفين</option>
            <option value="ALL">كافة الفروع والموظفين</option>
            <option value="BRANCH">فروع محددة</option>
            <option value="ROLE">أدوار وظيفية</option>
          </AppSelect>
        </div>

        <div className="flex items-center gap-1.5 h-8 px-2.5 rounded-md border text-xs font-medium whitespace-nowrap bg-muted/30">
          <Switch
            id="includeInactiveSwitch"
            checked={includeInactive}
            onCheckedChange={setIncludeInactive}
          />
          <Label htmlFor="includeInactiveSwitch" className="cursor-pointer text-xs">
            عرض المؤرشف
          </Label>
        </div>

        {(searchQuery || priorityFilter !== "ALL" || audienceFilter !== "ALL_AUDIENCES") && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => {
              setSearchQuery("");
              setPriorityFilter("ALL");
              setAudienceFilter("ALL_AUDIENCES");
            }}
            className="h-8 px-2 text-xs"
          >
            <RotateCcw className="size-3.5 me-1" aria-hidden />
            إعادة تعيين
          </Button>
        )}
      </div>

      {/* جدول الإعلانات */}
      <Card>
        <CardContent className="p-0">
          <DataTable<AnnouncementRow>
            columns={columns}
            data={filteredRows}
            searchable={false}
            loading={announcementsQuery.isLoading}
            errorState={{
              isError: announcementsQuery.isError,
              message: announcementsQuery.error ? errMsg(announcementsQuery.error) : undefined,
              onRetry: () => void announcementsQuery.refetch(),
            }}
            emptyText="لا توجد إعلانات إدارية مسجلة بعد — يمكنك نشر أول إعلان عبر الزر أعلاه."
          />
        </CardContent>
      </Card>

      {/* نافذة إنشاء إعلان جديد */}
      <Dialog open={createDialogOpen} onOpenChange={setCreateDialogOpen}>
        <DialogContent className="sm:max-w-lg" dir="rtl">
          <DialogHeader>
            <DialogTitle>نشر إعلان وتوجيه إداري جديد</DialogTitle>
            <DialogDescription>
              يتم بث هذا الإعلان في شريط التبليغات الإدارية وفي لوحة الموظفين المستهدفين فوراً.
            </DialogDescription>
          </DialogHeader>

          <form onSubmit={handleCreateSubmit} className="space-y-4 py-2">
            <div className="space-y-1.5">
              <Label htmlFor="announcementTitle" className="text-xs font-semibold">
                عنوان الإعلان <span className="text-destructive">*</span>
              </Label>
              <Input
                id="announcementTitle"
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder="مثال: تعميم مواعيد دوام مكتبة ومطبعة العربية وجاهزية الفروع"
                required
                dir="auto"
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="announcementBody" className="text-xs font-semibold">
                نص وتفاصيل الإعلان <span className="text-destructive">*</span>
              </Label>
              <Textarea
                id="announcementBody"
                value={body}
                onChange={(e) => setBody(e.target.value)}
                placeholder="اكتب التوجيه الإداري والتعليمات بالتفصيل هنا…"
                rows={4}
                required
                dir="auto"
              />
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div className="space-y-1.5">
                <Label htmlFor="announcementPriority" className="text-xs font-semibold">مستوى الأولوية</Label>
                <AppSelect
                  id="announcementPriority"
                  value={priority}
                  onValueChange={(val) => setPriority(val as AnnouncementPriority)}
                >
                  <option value="CRITICAL">عاجل وطارئ (تنبيه بارز فوري)</option>
                  <option value="IMPORTANT">توجيه إداري هام</option>
                  <option value="NORMAL">إعلان داخلي عام</option>
                </AppSelect>
              </div>

              <div className="space-y-1.5">
                <Label htmlFor="announcementAudienceType" className="text-xs font-semibold">الجمهور المستهدف</Label>
                <AppSelect
                  id="announcementAudienceType"
                  value={audienceType}
                  onValueChange={(val) => {
                    if (!isOwnerOrAdmin && val !== "BRANCH") return;
                    setAudienceType(val as AnnouncementAudienceType);
                    setAudienceBranchId(isOwnerOrAdmin ? "" : userBranchId);
                    setAudienceRole("");
                  }}
                  disabled={!isOwnerOrAdmin}
                >
                  {isOwnerOrAdmin && <option value="ALL">كافة الفروع وكامل الكادر</option>}
                  <option value="BRANCH">فرع محدد بعينه</option>
                  {isOwnerOrAdmin && <option value="ROLE">دور وظيفي محدد</option>}
                </AppSelect>
              </div>
            </div>

            {audienceType === "BRANCH" && (
              <div className="space-y-1.5">
                <Label htmlFor="announcementAudienceBranch" className="text-xs font-semibold">اختر الفرع المستهدف</Label>
                <AppSelect
                  id="announcementAudienceBranch"
                  value={audienceBranchId}
                  onValueChange={setAudienceBranchId}
                  placeholder="اختر الفرع…"
                  disabled={!isOwnerOrAdmin}
                >
                  {isOwnerOrAdmin && <option value="">اختر الفرع…</option>}
                  {branches
                    .filter((b) => isOwnerOrAdmin || String(b.id) === userBranchId)
                    .map((b) => (
                      <option key={b.id} value={String(b.id)}>
                        {b.name}
                      </option>
                    ))}
                </AppSelect>
              </div>
            )}

            {audienceType === "ROLE" && isOwnerOrAdmin && (
              <div className="space-y-1.5">
                <Label htmlFor="announcementAudienceRole" className="text-xs font-semibold">اختر الدور الوظيفي</Label>
                <AppSelect
                  id="announcementAudienceRole"
                  value={audienceRole}
                  onValueChange={setAudienceRole}
                  placeholder="اختر الدور…"
                >
                  <option value="">اختر الدور الوظيفي…</option>
                  {ROLES.map((r) => (
                    <option key={r.key} value={r.key}>
                      {r.label}
                    </option>
                  ))}
                </AppSelect>
              </div>
            )}

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-2">
              <div className="space-y-1.5">
                <Label htmlFor="announcementExpiry" className="text-xs font-semibold">
                  تاريخ انتهاء الصلاحية (اختياري)
                </Label>
                <Input
                  id="announcementExpiry"
                  type="date"
                  value={expiresAtDate}
                  onChange={(e) => setExpiresAtDate(e.target.value)}
                  dir="ltr"
                />
              </div>

              <div className="flex items-center gap-2 pt-6">
                <Switch
                  id="requiresAckSwitch"
                  checked={requiresAck}
                  onCheckedChange={setRequiresAck}
                />
                <Label htmlFor="requiresAckSwitch" className="text-xs cursor-pointer">
                  إلزام الموظف بالإقرار بالعلم
                </Label>
              </div>
            </div>

            <DialogFooter className="gap-2 pt-4">
              <Button
                type="button"
                variant="outline"
                onClick={() => setCreateDialogOpen(false)}
              >
                إلغاء
              </Button>
              <Button
                type="submit"
                disabled={createMutation.isPending}
                className="font-bold"
              >
                {createMutation.isPending ? "جارٍ النشر والتعميم…" : "نشر الإعلان فوراً"}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* نافذة سجل القراء والإقرارات */}
      <Dialog
        open={Boolean(readersModalId)}
        onOpenChange={(open) => {
          if (!open) setReadersModalId(null);
        }}
      >
        <DialogContent className="sm:max-w-lg" dir="rtl">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <Eye className="size-5 text-primary" aria-hidden />
              <span>سجل اطلاع وإقرارات الموظفين</span>
            </DialogTitle>
            <DialogDescription>
              {readersQuery.data?.announcement.title || "تفاصيل قراءة وتأكيد الإعلان"}
            </DialogDescription>
          </DialogHeader>

          <div className="max-h-[60vh] overflow-y-auto space-y-2 py-2">
            {readersQuery.isLoading ? (
              <div className="text-center py-6 text-xs text-muted-foreground">
                {ACTION_LABELS.loading}
              </div>
            ) : readersQuery.isError ? (
              <div className="text-center py-6 text-xs text-destructive space-y-2">
                <div>تعذّر تحميل سجل القراء ({readersQuery.error ? errMsg(readersQuery.error) : "حدث خطأ أثناء جلب البيانات"})</div>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => void readersQuery.refetch()}
                >
                  إعادة المحاولة
                </Button>
              </div>
            ) : !readersQuery.data?.readers || readersQuery.data.readers.length === 0 ? (
              <div className="text-center py-8 text-xs text-muted-foreground">
                لم يطّلع أي موظف على هذا الإعلان حتى الآن.
              </div>
            ) : (
              readersQuery.data.readers.map((reader) => (
                <div
                  key={reader.userId}
                  className="flex items-center justify-between p-2.5 rounded-lg border bg-muted/20 text-xs"
                >
                  <div className="space-y-0.5">
                    <div className="font-semibold text-foreground">
                      {reader.userName || `الموظف رقم ${reader.userId}`}
                    </div>
                    <div className="text-xs text-muted-foreground flex items-center gap-1">
                      <Clock className="size-3" aria-hidden />
                      قرأ في: {fmtDate(reader.readAt)}
                    </div>
                  </div>

                  <div>
                    {reader.acknowledgedAt ? (
                      <Badge variant="outline" className="border-money-positive/30 bg-money-positive/10 text-money-positive font-bold text-xs">
                        <CheckCircle2 className="size-3 me-1" aria-hidden />
                        أقر بالعلم ({fmtDate(reader.acknowledgedAt)})
                      </Badge>
                    ) : readersQuery.data?.announcement.requiresAck ? (
                      <Badge variant="outline" className="text-muted-foreground text-xs">
                        لم يقر بعد
                      </Badge>
                    ) : (
                      <Badge variant="outline" className="text-muted-foreground text-xs">
                        تم الاطلاع
                      </Badge>
                    )}
                  </div>
                </div>
              ))
            )}
          </div>

          <DialogFooter className="flex items-center justify-between sm:justify-between w-full gap-2 pt-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => handlePrintComplianceReport()}
              disabled={!readersQuery.data?.readers || readersQuery.data.readers.length === 0}
              className="gap-1.5 text-xs font-semibold"
            >
              <Printer className="size-3.5" aria-hidden />
              <span>طباعة كشف الإقرارات (PDF)</span>
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => setReadersModalId(null)}
            >
              إغلاق
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
