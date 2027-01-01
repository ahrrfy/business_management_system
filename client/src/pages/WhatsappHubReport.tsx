// تقارير مركز واتساب (S6، T6.2) — تستهلك الأربعة endpoints التي بناها T6.1
// (server/services/reports/whatsappReports.ts) خلف بوّابة التقارير الحمراء (reportViewerProcedure).
// أربعة أقسام بتبويبات تشترك نطاق تاريخ + منتقي فرع للأدمن (نمط تقارير المركز القائم — ReportShell):
//   ١) الاستجابة والحل — زمن أول ردّ/حلّ P50/P90 + التزام SLA + الحل من أول تواصل + إعادة الفتح.
//   ٢) أحجام الموظفين — **حِمل عمل لا مراقبة أداء** (لا رسائل/زمن اتصال، فقط إسناد/إنجاز/CSAT).
//   ٣) رضا العملاء CSAT — توزيع الدرجات + المتوسط + معدّل الاستجابة.
//   ٤) أداء الحملات — قمع أُرسل→سُلّم→قُرئ لكل حملة + الكلفة التقديرية مقابل الفعلية.
// لا اعتماديات جديدة — القمع/التوزيع بأشرطة CSS بسيطة (لا مكتبة رسوم).
import { useMemo, useState } from "react";
import {
  ScopedBranchSelect,
  resolveScopedBranchFilter,
  resolveScopedBranchLabel,
} from "@/components/form/ScopedBranchSelect";
import { Input } from "@/components/ui/input";
import { trpc, type RouterOutputs } from "@/lib/trpc";
import { ReportShell, type KpiItem, type KpiTone } from "@/components/reports/ReportShell";
import { Card, CardContent } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Tabs, TabsList, TabsTrigger, TabsContent } from "@/components/ui/tabs";
import { LoadingState, ErrorState } from "@/components/PageState";
import { DataTable } from "@/components/data-table/DataTable";
import type { ColumnDef } from "@tanstack/react-table";
import { exportRows } from "@/lib/export";
import { fmtAr, formatIqd } from "@/lib/money";
import { printReportDoc } from "@/lib/printing/reportDoc";
import { notify } from "@/lib/notify";
import { RECEPTION_CHANNELS, receptionChannelLabel, type ReceptionChannel } from "@shared/receptionChannel";
import { WHATSAPP_TASK_KIND_LABELS } from "@shared/terms";
import { Star } from "lucide-react";

const KIND_LABEL: Record<string, string> = WHATSAPP_TASK_KIND_LABELS;
function resolveKindLabel(k: string): string {
  if (KIND_LABEL[k]) return KIND_LABEL[k];
  if ((RECEPTION_CHANNELS as readonly string[]).includes(k)) {
    return receptionChannelLabel(k as ReceptionChannel);
  }
  return k;
}

type TaskResponseData = RouterOutputs["reports"]["whatsappTaskResponse"];
type KindRow = TaskResponseData["byKind"][number];
type AgentVolumeData = RouterOutputs["reports"]["whatsappAgentVolume"];
type AgentRow = AgentVolumeData["rows"][number];
type CsatData = RouterOutputs["reports"]["whatsappCsat"];
type CampaignData = RouterOutputs["reports"]["whatsappCampaignPerformance"];
type CampaignRow = CampaignData["rows"][number];

type TabKey = "response" | "agents" | "csat" | "campaigns";

const selectCls =
  "h-9 rounded-md border border-input bg-transparent px-3 text-sm shadow-xs focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring";
const dateCls = selectCls;

type BadgeVariant = "default" | "secondary" | "destructive" | "outline" | "success" | "warning" | "danger" | "info" | "neutral";

const CAMPAIGN_STATUS_META: Record<string, { label: string; variant: BadgeVariant }> = {
  DRAFT: { label: "مسوّدة", variant: "neutral" },
  PENDING_APPROVAL: { label: "بانتظار الاعتماد", variant: "warning" },
  APPROVED: { label: "معتمدة", variant: "success" },
  RUNNING: { label: "قيد التشغيل", variant: "success" },
  PAUSED: { label: "موقوفة مؤقتاً", variant: "warning" },
  COMPLETED: { label: "مكتملة", variant: "info" },
  CANCELLED: { label: "ملغاة", variant: "neutral" },
};

function ymdLocal(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${dd}`;
}
function defaultFrom(): string {
  const d = new Date();
  d.setDate(d.getDate() - 30);
  return ymdLocal(d);
}

/** ١٢.٣٠ ⇒ "12.3" بلا صفر عشري زائد. */
function trimNum(n: number): string {
  const r = Math.round(n * 10) / 10;
  return Number.isInteger(r) ? String(r) : r.toFixed(1);
}
/** دقائق → عرض مقروء: أقلّ من ساعة بالدقائق، وإلا بالساعات. null ⇒ «—» (لم تُلتقط بعد). */
function fmtMinutes(v: string | null): string {
  if (v == null) return "—";
  const n = Number(v);
  if (!Number.isFinite(n)) return "—";
  if (n < 60) return `${trimNum(n)} د`;
  return `${trimNum(n / 60)} س`;
}
/** نِسَب الخادم مُنسَّقة سلفاً "12.34" (٠-١٠٠) — عرضٌ مباشر بلا إعادة حساب. */
function fmtPctStr(v: string | null): string {
  return v == null ? "—" : `${v}%`;
}
function pctTone(v: string | null, goodAt = 90, warnAt = 70): KpiTone {
  if (v == null) return "default";
  const n = Number(v);
  if (!Number.isFinite(n)) return "default";
  if (n >= goodAt) return "positive";
  if (n >= warnAt) return "warning";
  return "negative";
}

const TASK_RESPONSE_NOTE =
  "يُحسب زمن أول رد وزمن الحل منذ إنشاء المهمة. يشمل «الالتزام بالمهلة» المهام المحلولة ذات موعد الاستحقاق، ويعني «الحل من أول تواصل» إنهاء المهمة دون إعادة فتح.";
const AGENT_VOLUME_NOTE =
  "قياس حمل العمل وجودة الخدمة استناداً إلى المهام المسندة والمحلولة وتقييم رضا العملاء.";

/**
 * جداولُ هذه الشاشة كلٌّ داخل بطاقةِ تبويبٍ تحمل عنوانَه وشرحَه ⇒ `embedded` يكتم شريط
 * الحالة. و`pageSize: Infinity` لازمٌ معه: شريط الحالة يحمل أزرار الترقيم، فبلا ذلك
 * تُحبَس الصفوف بعد الخمسين. والارتفاع كما كان في ScrollTableShell.
 */
const TAB_TABLE = {
  embedded: true,
  searchable: false,
  pageSize: Infinity,
  maxHeightClass: "max-h-[calc(100dvh-15rem)]",
} as const;

const kindColumns: ColumnDef<KindRow, unknown>[] = [
  {
    id: "kind",
    header: "النوع",
    accessorFn: (k) => resolveKindLabel(k.kind),
    cell: ({ row }) => <span className="font-medium">{resolveKindLabel(row.original.kind)}</span>,
  },
  { id: "totalTasks", header: "المهام", accessorFn: (k) => fmtAr(k.totalTasks), meta: { kind: "number" }, cell: ({ row }) => fmtAr(row.original.totalTasks) },
  {
    id: "firstResponse",
    header: "أول ردّ (متوسط)",
    accessorFn: (k) => fmtMinutes(k.firstResponseAvgMinutes),
    meta: { kind: "number" },
    cell: ({ row }) => fmtMinutes(row.original.firstResponseAvgMinutes),
  },
  {
    id: "resolution",
    header: "زمن الحلّ (متوسط)",
    accessorFn: (k) => fmtMinutes(k.resolutionAvgMinutes),
    meta: { kind: "number" },
    cell: ({ row }) => fmtMinutes(row.original.resolutionAvgMinutes),
  },
  { id: "sla", header: "الالتزام بالمهلة", accessorFn: (k) => fmtPctStr(k.slaCompliancePct), meta: { kind: "number" }, cell: ({ row }) => fmtPctStr(row.original.slaCompliancePct) },
  {
    id: "fcr",
    header: "الحلّ من أوّل تواصل",
    accessorFn: (k) => fmtPctStr(k.firstContactResolutionPct),
    meta: { kind: "number" },
    cell: ({ row }) => fmtPctStr(row.original.firstContactResolutionPct),
  },
  { id: "reopened", header: "إعادة الفتح", accessorFn: (k) => fmtPctStr(k.reopenedPct), meta: { kind: "number" }, cell: ({ row }) => fmtPctStr(row.original.reopenedPct) },
];

const agentColumns: ColumnDef<AgentRow, unknown>[] = [
  { id: "userName", header: "الموظف", accessorFn: (r) => r.userName, meta: { kind: "actor" }, cell: ({ row }) => <span className="font-medium">{row.original.userName}</span> },
  { id: "assigned", header: "المسنَدة", accessorFn: (r) => fmtAr(r.assigned), meta: { kind: "number" }, cell: ({ row }) => fmtAr(row.original.assigned) },
  {
    id: "resolved",
    header: "المحلولة",
    accessorFn: (r) => fmtAr(r.resolved),
    meta: { kind: "number" },
    cell: ({ row }) => <span className="text-money-positive">{fmtAr(row.original.resolved)}</span>,
  },
  {
    id: "open",
    header: "المفتوحة",
    accessorFn: (r) => (r.open > 0 ? fmtAr(r.open) : "—"),
    meta: { kind: "number" },
    cell: ({ row }) => (row.original.open > 0 ? fmtAr(row.original.open) : "—"),
  },
  {
    id: "avgResolution",
    header: "متوسط زمن الحلّ",
    accessorFn: (r) => fmtMinutes(r.avgResolutionMinutes),
    meta: { kind: "number" },
    cell: ({ row }) => fmtMinutes(row.original.avgResolutionMinutes),
  },
  {
    id: "avgCsat",
    header: "متوسط رضا العملاء",
    accessorFn: (r) => (r.avgCsat != null ? `${r.avgCsat} / 5 (${fmtAr(r.csatCount)})` : "—"),
    meta: { kind: "number" },
    cell: ({ row }) => (row.original.avgCsat != null ? `${row.original.avgCsat} / 5 (${fmtAr(row.original.csatCount)})` : "—"),
  },
];

/** أعمدة الحملات — دالّةٌ لأنّها تحتاج مُترجِم اسم الفرع القادم من الشاشة. */
function campaignColumns(branchName: (id: number | null) => string): ColumnDef<CampaignRow, unknown>[] {
  return [
    { id: "name", header: "الحملة", accessorFn: (r) => r.name, meta: { width: "wide" }, cell: ({ row }) => <span className="font-medium">{row.original.name}</span> },
    {
      id: "branch",
      header: "الفرع",
      accessorFn: (r) => branchName(r.branchId),
      cell: ({ row }) => <span className="text-muted-foreground">{branchName(row.original.branchId)}</span>,
    },
    {
      id: "status",
      header: "الحالة",
      accessorFn: (r) => CAMPAIGN_STATUS_META[r.broadcastStatus]?.label ?? r.broadcastStatus,
      meta: { kind: "status" },
      cell: ({ row }) => {
        const meta = CAMPAIGN_STATUS_META[row.original.broadcastStatus] ?? { label: row.original.broadcastStatus, variant: "neutral" as const };
        return <Badge variant={meta.variant}>{meta.label}</Badge>;
      },
    },
    { id: "audienceCount", header: "الجمهور", accessorFn: (r) => fmtAr(r.audienceCount), meta: { kind: "number" }, cell: ({ row }) => fmtAr(row.original.audienceCount) },
    { id: "sent", header: "أُرسل", accessorFn: (r) => fmtAr(r.sent), meta: { kind: "number" }, cell: ({ row }) => fmtAr(row.original.sent) },
    { id: "delivered", header: "سُلّم", accessorFn: (r) => fmtAr(r.delivered), meta: { kind: "number" }, cell: ({ row }) => fmtAr(row.original.delivered) },
    { id: "read", header: "قُرئ", accessorFn: (r) => fmtAr(r.read), meta: { kind: "number" }, cell: ({ row }) => fmtAr(row.original.read) },
    {
      id: "failed",
      header: "فشل",
      accessorFn: (r) => (r.failed > 0 ? fmtAr(r.failed) : "—"),
      meta: { kind: "number" },
      cell: ({ row }) => <span className="text-money-negative">{row.original.failed > 0 ? fmtAr(row.original.failed) : "—"}</span>,
    },
    {
      id: "skippedOptout",
      header: "انسحب",
      accessorFn: (r) => (r.skippedOptout > 0 ? fmtAr(r.skippedOptout) : "—"),
      meta: { kind: "number" },
      cell: ({ row }) => <span className="text-muted-foreground">{row.original.skippedOptout > 0 ? fmtAr(row.original.skippedOptout) : "—"}</span>,
    },
    {
      id: "deliveryRate",
      header: "معدّل التسليم",
      accessorFn: (r) => fmtPctStr(r.deliveryRatePct),
      meta: { kind: "number" },
      cell: ({ row }) => fmtPctStr(row.original.deliveryRatePct),
    },
    {
      id: "actualCost",
      header: "كلفة المرسل (تقديرية)",
      accessorFn: (r) => formatIqd(r.actualCost),
      meta: { kind: "money" },
      cell: ({ row }) => formatIqd(row.original.actualCost),
    },
  ];
}

export default function WhatsappHubReport() {
  const [from, setFrom] = useState<string>(defaultFrom);
  const [to, setTo] = useState<string>(() => ymdLocal(new Date()));
  const [branchId, setBranchId] = useState<number | "">("");
  const [tab, setTab] = useState<TabKey>("response");

  const me = trpc.auth.me.useQuery();
  const branches = trpc.branches.list.useQuery();
  const input = { from, to, branchId: resolveScopedBranchFilter(me.data, branchId) };

  const taskResponseQ = trpc.reports.whatsappTaskResponse.useQuery(input, { staleTime: 60_000 });
  const agentVolumeQ = trpc.reports.whatsappAgentVolume.useQuery(input, { staleTime: 60_000 });
  const csatQ = trpc.reports.whatsappCsat.useQuery(input, { staleTime: 60_000 });
  const campaignQ = trpc.reports.whatsappCampaignPerformance.useQuery(input, { staleTime: 60_000 });

  const branchLabel = resolveScopedBranchLabel(me.data, branches.data, branchId, "الكل");
  const branchName = (id: number | null): string => {
    if (id == null) return "عام (كل الفروع)";
    return branches.data?.find((b) => b.id === id)?.name ?? String(id);
  };

  const kpis: KpiItem[] = useMemo(() => {
    if (tab === "response") {
      const o = taskResponseQ.data?.overall;
      if (!o) return [];
      return [
        { label: "إجمالي المهام", value: fmtAr(o.totalTasks) },
        { label: "أول رد (الوسيط)", value: fmtMinutes(o.firstResponseP50Minutes), tone: "info" },
        { label: "أول رد (شريحة 90٪)", value: fmtMinutes(o.firstResponseP90Minutes), tone: "info" },
        { label: "زمن الحل (الوسيط)", value: fmtMinutes(o.resolutionP50Minutes), tone: "info" },
        { label: "زمن الحل (شريحة 90٪)", value: fmtMinutes(o.resolutionP90Minutes), tone: "info" },
        {
          label: "الالتزام بالمهلة",
          value: fmtPctStr(o.slaCompliancePct),
          tone: pctTone(o.slaCompliancePct),
          hint: `${o.slaMet} من ${o.slaEligible} مؤهَّلة`,
        },
        { label: "الحلّ من أوّل تواصل", value: fmtPctStr(o.firstContactResolutionPct), tone: pctTone(o.firstContactResolutionPct, 80, 50) },
        {
          label: "إعادة الفتح",
          value: fmtPctStr(o.reopenedPct),
          tone: o.reopenedCount > 0 ? "warning" : "default",
          hint: `${o.reopenedCount} مهمّة`,
        },
      ];
    }
    if (tab === "agents") {
      const rows = agentVolumeQ.data?.rows ?? [];
      if (!agentVolumeQ.data) return [];
      const totalAssigned = rows.reduce((s, r) => s + r.assigned, 0);
      const totalResolved = rows.reduce((s, r) => s + r.resolved, 0);
      const totalOpen = rows.reduce((s, r) => s + r.open, 0);
      return [
        { label: "موظفون نشطون", value: fmtAr(rows.length) },
        { label: "إجمالي المُسنَد", value: fmtAr(totalAssigned) },
        { label: "إجمالي المحلول", value: fmtAr(totalResolved), tone: "positive" },
        { label: "مفتوحة الآن", value: fmtAr(totalOpen), tone: totalOpen > 0 ? "warning" : "default" },
      ];
    }
    if (tab === "csat") {
      const d = csatQ.data;
      if (!d) return [];
      return [
        { label: "طُلب تقييمها", value: fmtAr(d.requested) },
        { label: "أُجيبت", value: fmtAr(d.answered), tone: "info" },
        { label: "معدّل الاستجابة", value: fmtPctStr(d.responseRatePct), tone: pctTone(d.responseRatePct, 50, 25) },
        {
          label: "متوسط الدرجة",
          value: d.average ? `${d.average} / 5` : "—",
          tone: d.average ? (Number(d.average) >= 4 ? "positive" : Number(d.average) >= 3 ? "warning" : "negative") : "default",
        },
      ];
    }
    const s = campaignQ.data?.summary;
    if (!s) return [];
    return [
      { label: "حملات", value: fmtAr(s.campaigns) },
      { label: "مستلمون", value: fmtAr(s.totalRecipients) },
      { label: "معدّل التسليم", value: fmtPctStr(s.deliveryRatePct), tone: pctTone(s.deliveryRatePct, 80, 50) },
      { label: "معدّل القراءة", value: fmtPctStr(s.readRatePct), tone: "info" },
      { label: "معدّل الفشل", value: fmtPctStr(s.failureRatePct), tone: Number(s.failureRatePct) > 10 ? "negative" : "default" },
      { label: "كلفة المرسل (تقديرية)", value: formatIqd(s.actualCost), tone: "info", hint: `الجمهور المستهدف ${formatIqd(s.costEstimate)}` },
    ];
  }, [tab, taskResponseQ.data, agentVolumeQ.data, csatQ.data, campaignQ.data]);

  function onExport() {
    const periodMeta = [
      { label: "الفترة", value: `${from} — ${to}` },
      { label: "الفرع", value: branchLabel },
    ];
    if (tab === "response") {
      const rows = taskResponseQ.data?.byKind ?? [];
      exportRows(rows, {
        filename: `تقارير-واتساب-الاستجابة-والحل-${from}-${to}`,
        title: "تقارير مركز واتساب — الاستجابة والحل",
        meta: periodMeta,
        columns: [
          { key: "kind", header: "النوع", map: (r) => resolveKindLabel(r.kind) },
          { key: "totalTasks", header: "المهام", map: (r) => r.totalTasks },
          { key: "firstResponseAvgMinutes", header: "أول ردّ (متوسط)", map: (r) => fmtMinutes(r.firstResponseAvgMinutes) },
          { key: "firstResponseP50Minutes", header: "أول رد (الوسيط)", map: (r) => fmtMinutes(r.firstResponseP50Minutes) },
          { key: "firstResponseP90Minutes", header: "أول رد (شريحة 90٪)", map: (r) => fmtMinutes(r.firstResponseP90Minutes) },
          { key: "resolutionAvgMinutes", header: "زمن الحلّ (متوسط)", map: (r) => fmtMinutes(r.resolutionAvgMinutes) },
          { key: "slaCompliancePct", header: "الالتزام بالمهلة %", map: (r) => fmtPctStr(r.slaCompliancePct) },
          { key: "firstContactResolutionPct", header: "الحلّ من أوّل تواصل %", map: (r) => fmtPctStr(r.firstContactResolutionPct) },
          { key: "reopenedPct", header: "إعادة الفتح %", map: (r) => fmtPctStr(r.reopenedPct) },
        ],
      });
    } else if (tab === "agents") {
      const rows = agentVolumeQ.data?.rows ?? [];
      exportRows(rows, {
        filename: `تقارير-واتساب-أحجام-الموظفين-${from}-${to}`,
        title: "تقارير مركز واتساب — أحجام الموظفين",
        meta: periodMeta,
        columns: [
          { key: "userName", header: "الموظف" },
          { key: "assigned", header: "المسنَدة" },
          { key: "resolved", header: "المحلولة" },
          { key: "open", header: "المفتوحة" },
          { key: "avgResolutionMinutes", header: "متوسط زمن الحلّ", map: (r) => fmtMinutes(r.avgResolutionMinutes) },
          { key: "avgCsat", header: "متوسط رضا العملاء", map: (r) => r.avgCsat ?? "" },
          { key: "csatCount", header: "عدد تقييمات الرضا" },
        ],
      });
    } else if (tab === "csat") {
      const rows = csatQ.data?.distribution ?? [];
      exportRows(rows, {
        filename: `تقارير-واتساب-رضا-العملاء-${from}-${to}`,
        title: "تقارير مركز واتساب — رضا العملاء",
        meta: [
          ...periodMeta,
          { label: "طُلب تقييمها", value: String(csatQ.data?.requested ?? 0) },
          { label: "أُجيبت", value: String(csatQ.data?.answered ?? 0) },
          { label: "متوسط الدرجة", value: csatQ.data?.average ?? "—" },
        ],
        columns: [
          { key: "score", header: "الدرجة" },
          { key: "count", header: "عدد التقييمات" },
        ],
      });
    } else {
      const rows = campaignQ.data?.rows ?? [];
      exportRows(rows, {
        filename: `تقارير-واتساب-أداء-الحملات-${from}-${to}`,
        title: "تقارير مركز واتساب — أداء الحملات",
        meta: periodMeta,
        columns: [
          { key: "name", header: "الحملة" },
          { key: "branchId", header: "الفرع", map: (r) => branchName(r.branchId) },
          { key: "broadcastStatus", header: "الحالة", map: (r) => CAMPAIGN_STATUS_META[r.broadcastStatus]?.label ?? r.broadcastStatus },
          { key: "audienceCount", header: "الجمهور" },
          { key: "totalRecipients", header: "المستلمون" },
          { key: "sent", header: "أُرسل" },
          { key: "delivered", header: "سُلّم" },
          { key: "read", header: "قُرئ" },
          { key: "failed", header: "فشل" },
          { key: "skippedOptout", header: "انسحب" },
          { key: "deliveryRatePct", header: "معدّل التسليم %", map: (r) => r.deliveryRatePct },
          { key: "readRatePct", header: "معدّل القراءة %", map: (r) => r.readRatePct },
          { key: "costEstimate", header: "كلفة الجمهور التقديرية", money: true, map: (r) => Number(r.costEstimate) },
          { key: "actualCost", header: "كلفة المرسل (تقديرية)", money: true, map: (r) => Number(r.actualCost) },
        ],
        totalsRow: campaignQ.data?.summary
          ? {
              name: "الإجمالي",
              audienceCount: campaignQ.data.summary.audienceCount,
              totalRecipients: campaignQ.data.summary.totalRecipients,
              sent: campaignQ.data.summary.sent,
              delivered: campaignQ.data.summary.delivered,
              read: campaignQ.data.summary.read,
              failed: campaignQ.data.summary.failed,
              skippedOptout: campaignQ.data.summary.skippedOptout,
              costEstimate: Number(campaignQ.data.summary.costEstimate),
              actualCost: Number(campaignQ.data.summary.actualCost),
            }
          : undefined,
      });
    }
  }

  const exportDisabled =
    (tab === "response" && !(taskResponseQ.data?.byKind.length)) ||
    (tab === "agents" && !(agentVolumeQ.data?.rows.length)) ||
    (tab === "csat" && !(csatQ.data?.requested)) ||
    (tab === "campaigns" && !(campaignQ.data?.rows.length));

  /** طباعة A4 موحّدة (printReportDoc) — قسم التبويب النشط فقط، بنفس أعمدة/بيانات onExport أعلاه
   *  لكن بقيم مُنسَّقة جاهزة للعرض. */
  function onPrint() {
    const headerExtra = [
      { label: "الفترة", value: `${from} — ${to}` },
      { label: "الفرع", value: branchLabel },
    ];
    let ok: boolean;
    if (tab === "response") {
      const rows = taskResponseQ.data?.byKind ?? [];
      ok = printReportDoc({
        title: "تقارير مركز واتساب — الاستجابة والحل",
        note: TASK_RESPONSE_NOTE,
        headerExtra,
        columns: [
          { key: "kind", label: "النوع" },
          { key: "totalTasks", label: "المهام", align: "left" },
          { key: "firstResponseAvg", label: "أول ردّ (متوسط)", align: "left" },
          { key: "resolutionAvg", label: "زمن الحلّ (متوسط)", align: "left" },
          { key: "sla", label: "الالتزام بالمهلة", align: "left" },
          { key: "fcr", label: "الحلّ من أوّل تواصل", align: "left" },
          { key: "reopened", label: "إعادة الفتح", align: "left" },
        ],
        rows: rows.map((r) => ({
          kind: resolveKindLabel(r.kind),
          totalTasks: fmtAr(r.totalTasks),
          firstResponseAvg: fmtMinutes(r.firstResponseAvgMinutes),
          resolutionAvg: fmtMinutes(r.resolutionAvgMinutes),
          sla: fmtPctStr(r.slaCompliancePct),
          fcr: fmtPctStr(r.firstContactResolutionPct),
          reopened: fmtPctStr(r.reopenedPct),
        })),
        emptyText: "لا مهام في هذا النطاق.",
      });
    } else if (tab === "agents") {
      const rows = agentVolumeQ.data?.rows ?? [];
      ok = printReportDoc({
        title: "تقارير مركز واتساب — أحجام الموظفين",
        note: AGENT_VOLUME_NOTE,
        headerExtra,
        columns: [
          { key: "userName", label: "الموظف" },
          { key: "assigned", label: "المسنَدة", align: "left" },
          { key: "resolved", label: "المحلولة", align: "left" },
          { key: "open", label: "المفتوحة", align: "left" },
          { key: "avgResolution", label: "متوسط زمن الحلّ", align: "left" },
          { key: "avgCsat", label: "متوسط رضا العملاء", align: "left" },
        ],
        rows: rows.map((r) => ({
          userName: r.userName,
          assigned: fmtAr(r.assigned),
          resolved: fmtAr(r.resolved),
          open: fmtAr(r.open),
          avgResolution: fmtMinutes(r.avgResolutionMinutes),
          avgCsat: r.avgCsat != null ? `${r.avgCsat} / 5 (${fmtAr(r.csatCount)})` : "—",
        })),
        emptyText: "لا مهام مُسنَدة في هذا النطاق.",
      });
    } else if (tab === "csat") {
      const d = csatQ.data;
      const rows = d?.distribution ?? [];
      ok = printReportDoc({
        title: "تقارير مركز واتساب — رضا العملاء",
        headerExtra,
        columns: [
          { key: "score", label: "الدرجة", align: "left" },
          { key: "count", label: "عدد التقييمات", align: "left" },
        ],
        rows: rows.map((r) => ({ score: `${r.score} / 5`, count: fmtAr(r.count) })),
        summary: d
          ? [
              { label: "طُلب تقييمها", value: fmtAr(d.requested), currency: false },
              { label: "أُجيبت", value: fmtAr(d.answered), currency: false },
              { label: "معدّل الاستجابة", value: fmtPctStr(d.responseRatePct), currency: false },
              { label: "متوسط الدرجة", value: d.average ? `${d.average} / 5` : "—", large: true, bold: true, currency: false },
            ]
          : undefined,
        emptyText: "لا استطلاعات رضا مطلوبة في هذا النطاق.",
      });
    } else {
      const rows = campaignQ.data?.rows ?? [];
      const s = campaignQ.data?.summary;
      ok = printReportDoc({
        title: "تقارير مركز واتساب — أداء الحملات",
        headerExtra,
        orientation: "landscape",
        columns: [
          { key: "name", label: "الحملة" },
          { key: "branchName", label: "الفرع" },
          { key: "status", label: "الحالة" },
          { key: "audienceCount", label: "الجمهور", align: "left" },
          { key: "sent", label: "أُرسل", align: "left" },
          { key: "delivered", label: "سُلّم", align: "left" },
          { key: "read", label: "قُرئ", align: "left" },
          { key: "failed", label: "فشل", align: "left" },
          { key: "deliveryRate", label: "معدل التسليم", align: "left" },
          { key: "actualCost", label: "كلفة المرسل (تقديرية)", align: "left" },
        ],
        rows: rows.map((r) => ({
          name: r.name,
          branchName: branchName(r.branchId),
          status: CAMPAIGN_STATUS_META[r.broadcastStatus]?.label ?? r.broadcastStatus,
          audienceCount: fmtAr(r.audienceCount),
          sent: fmtAr(r.sent),
          delivered: fmtAr(r.delivered),
          read: fmtAr(r.read),
          failed: fmtAr(r.failed),
          deliveryRate: fmtPctStr(r.deliveryRatePct),
          actualCost: formatIqd(r.actualCost),
        })),
        summary: s
          ? [
              { label: "مستلمون", value: fmtAr(s.totalRecipients) },
              { label: "معدّل التسليم", value: fmtPctStr(s.deliveryRatePct) },
              { label: "كلفة المرسل (تقديرية)", value: formatIqd(s.actualCost), large: true, bold: true },
            ]
          : undefined,
        emptyText: "لا حملات في هذا النطاق.",
      });
    }
    if (!ok) notify.err("اسمح بالنوافذ المنبثقة للطباعة");
  }

  return (
    <ReportShell
      title="تقارير مركز واتساب"
      description="أداء مهام واتساب: سرعة الاستجابة والحل وحمل الموظفين ورضا العملاء والحملات."
      kpis={kpis}
      onExport={onExport}
      onPrint={onPrint}
      exportDisabled={exportDisabled}
      printDisabled={exportDisabled}
      filters={
        <div className="flex flex-wrap items-end gap-4">
          <div className="flex flex-col gap-1">
            <label htmlFor="wa-report-from" className="text-2xs text-muted-foreground">من</label>
            <Input id="wa-report-from" aria-label="من تاريخ" type="date" className={dateCls} value={from} max={to} onChange={(e) => setFrom(e.target.value)} />
          </div>
          <div className="flex flex-col gap-1">
            <label htmlFor="wa-report-to" className="text-2xs text-muted-foreground">إلى</label>
            <Input id="wa-report-to" aria-label="إلى تاريخ" type="date" className={dateCls} value={to} min={from} onChange={(e) => setTo(e.target.value)} />
          </div>
          <div className="flex flex-col gap-1">
            <label htmlFor="wa-report-branch" className="text-2xs text-muted-foreground">الفرع</label>
            <ScopedBranchSelect
              id="wa-report-branch"
              className="h-9"
              user={me.data}
              branches={branches.data}
              value={String(branchId)}
              onValueChange={(next) => setBranchId(next ? Number(next) : "")}
              allOptionLabel="الكل"
            />
          </div>
        </div>
      }
    >
      {((tab === "response" && taskResponseQ.data?.truncated) ||
        (tab === "agents" && agentVolumeQ.data?.truncated) ||
        (tab === "csat" && csatQ.data?.truncated) ||
        (tab === "campaigns" && campaignQ.data?.truncated)) && (
        <div
          role="status"
          className="mb-3 rounded-xl border border-[var(--sem-warn)]/40 bg-[var(--sem-warn)]/10 px-3.5 py-2.5 text-xs font-semibold text-foreground"
        >
          تنبيه اقتطاع: تجاوزت السجلات في هذه الفترة حدّ الفحص الأقصى للتقرير؛ ضيّق نطاق التاريخ أو الفرع للحصول على قراءة غير مقتطعة.
        </div>
      )}
      <Tabs value={tab} onValueChange={(v) => setTab(v as TabKey)} className="w-full">
        <TabsList>
          <TabsTrigger value="response">الاستجابة والحل</TabsTrigger>
          <TabsTrigger value="agents">أحجام الموظفين</TabsTrigger>
          <TabsTrigger value="csat">رضا العملاء</TabsTrigger>
          <TabsTrigger value="campaigns">أداء الحملات</TabsTrigger>
        </TabsList>

        <TabsContent value="response" className="mt-3">
          <TaskResponseSection data={taskResponseQ.data} isLoading={taskResponseQ.isLoading} isError={taskResponseQ.isError} errorMessage={taskResponseQ.error?.message} onRetry={() => taskResponseQ.refetch()} />
        </TabsContent>
        <TabsContent value="agents" className="mt-3">
          <AgentVolumeSection data={agentVolumeQ.data} isLoading={agentVolumeQ.isLoading} isError={agentVolumeQ.isError} errorMessage={agentVolumeQ.error?.message} onRetry={() => agentVolumeQ.refetch()} />
        </TabsContent>
        <TabsContent value="csat" className="mt-3">
          <CsatSection data={csatQ.data} isLoading={csatQ.isLoading} isError={csatQ.isError} errorMessage={csatQ.error?.message} onRetry={() => csatQ.refetch()} />
        </TabsContent>
        <TabsContent value="campaigns" className="mt-3">
          <CampaignSection data={campaignQ.data} isLoading={campaignQ.isLoading} isError={campaignQ.isError} errorMessage={campaignQ.error?.message} onRetry={() => campaignQ.refetch()} branchName={branchName} />
        </TabsContent>
      </Tabs>
    </ReportShell>
  );
}

interface SectionProps<T> {
  data: T | undefined;
  isLoading: boolean;
  isError: boolean;
  errorMessage?: string;
  onRetry: () => void;
}

function TaskResponseSection({ data, isLoading, isError, errorMessage, onRetry }: SectionProps<TaskResponseData>) {
  const rows: KindRow[] = data?.byKind ?? [];
  return (
    <Card>
      <CardContent className="space-y-2 p-3">
        <p className="text-xs text-muted-foreground">{TASK_RESPONSE_NOTE}</p>
        {isError ? (
          <ErrorState message={errorMessage} onRetry={onRetry} />
        ) : (
          <DataTable<KindRow> {...TAB_TABLE} data={rows} columns={kindColumns} loading={isLoading} emptyText="لا مهام في هذا النطاق." />
        )}
      </CardContent>
    </Card>
  );
}

function AgentVolumeSection({ data, isLoading, isError, errorMessage, onRetry }: SectionProps<AgentVolumeData>) {
  const rows: AgentRow[] = data?.rows ?? [];
  return (
    <Card>
      <CardContent className="space-y-2 p-3">
        <p className="text-xs text-muted-foreground">{AGENT_VOLUME_NOTE}</p>
        {isError ? (
          <ErrorState message={errorMessage} onRetry={onRetry} />
        ) : (
          <DataTable<AgentRow> {...TAB_TABLE} data={rows} columns={agentColumns} loading={isLoading} emptyText="لا مهام مُسنَدة في هذا النطاق." />
        )}
      </CardContent>
    </Card>
  );
}

const DELIVERY_MODE_LABELS: Record<"COURIER" | "DIRECT_PICKUP" | "POS_DIRECT", string> = {
  COURIER: "توصيل عبر المندوب / الشركة",
  DIRECT_PICKUP: "استلام مباشر من المكتبة",
  POS_DIRECT: "كاشير الاستقبال والتجزئة (عملاء مسجّلون)",
};

function CsatSection({ data, isLoading, isError, errorMessage, onRetry }: SectionProps<CsatData>) {
  const maxCount = data ? Math.max(1, ...data.distribution.map((d) => d.count)) : 1;
  const pd = data?.postDelivery;
  const hasAny = Boolean(data && (data.requested > 0 || (pd && (pd.sent > 0 || pd.googleReviewInvitesSent > 0))));
  return (
    <Card>
      <CardContent className="space-y-4 p-4">
        {isLoading ? (
          <LoadingState />
        ) : isError ? (
          <ErrorState message={errorMessage} onRetry={onRetry} />
        ) : !hasAny || !data ? (
          <p className="p-6 text-center text-sm text-muted-foreground">لا استطلاعات رضا مطلوبة في هذا النطاق.</p>
        ) : (
          <>
            {data.requested > 0 && (
              <>
                <p className="text-xs text-muted-foreground">
                  {fmtAr(data.answered)} من {fmtAr(data.requested)} طلب تقييم محادثة أُجيب ({fmtPctStr(data.responseRatePct)})
                  {data.average && <> — متوسط الدرجة {data.average} / 5</>}
                </p>
                <div className="space-y-2">
                  {data.distribution.map((d) => {
                    const widthPct = Math.max(2, Math.round((d.count / maxCount) * 100));
                    return (
                      <div key={d.score} className="flex items-center gap-2">
                        <span className="flex w-12 shrink-0 items-center gap-0.5 text-xs tabular-nums" dir="ltr">
                          {d.score} <Star aria-hidden className="size-3 fill-current" />
                        </span>
                        <div className="h-4 flex-1 overflow-hidden rounded bg-muted">
                          <div
                            className="h-full rounded bg-primary/70"
                            style={{ width: `${d.count > 0 ? widthPct : 0}%` }}
                          />
                        </div>
                        <span className="w-10 shrink-0 text-end text-xs tabular-nums" dir="ltr">{fmtAr(d.count)}</span>
                      </div>
                    );
                  })}
                </div>
              </>
            )}

            {pd && (pd.sent > 0 || pd.googleReviewInvitesSent > 0 || pd.byDeliveryMode.length > 0) && (
              <div className="space-y-3 border-t pt-4">
                <div className="text-xs font-medium">استبيان ما بعد التسليم (24 ساعة) ودعوات تقييم Google Maps</div>
                <div className="grid gap-2 sm:grid-cols-3">
                  <div className="rounded-md border p-3">
                    <div className="text-xs text-muted-foreground">استبيانات مُرسلة</div>
                    <div className="mt-1 text-lg font-bold tabular-nums">{fmtAr(pd.sent)}</div>
                  </div>
                  <div className="rounded-md border p-3">
                    <div className="text-xs text-muted-foreground">نسبة الاستجابة</div>
                    <div className="mt-1 text-lg font-bold tabular-nums">
                      {fmtAr(pd.answered)} ({fmtPctStr(pd.responseRatePct)})
                    </div>
                  </div>
                  <div className="rounded-md border p-3">
                    <div className="text-xs text-muted-foreground">دعوات تقييم Google Maps ($0.00)</div>
                    <div className="mt-1 text-lg font-bold tabular-nums">{fmtAr(pd.googleReviewInvitesSent)}</div>
                  </div>
                </div>
                {pd.byDeliveryMode.length > 0 && (
                  <div className="space-y-1.5">
                    <div className="text-xs text-muted-foreground">مقارنة رضا العملاء حسب قناة الاستلام</div>
                    <div className="grid gap-2 sm:grid-cols-3">
                      {pd.byDeliveryMode.map((row) => (
                        <div key={row.deliveryMode} className="flex items-center justify-between rounded-md border px-3 py-2 text-xs">
                          <span>{DELIVERY_MODE_LABELS[row.deliveryMode]}</span>
                          <span className="font-semibold tabular-nums" dir="ltr">
                            {row.average ? `${row.average} / 5` : "—"} ({fmtAr(row.count)})
                          </span>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            )}
          </>
        )}
      </CardContent>
    </Card>
  );
}

const FUNNEL_STAGES: { key: "sent" | "delivered" | "read"; label: string }[] = [
  { key: "sent", label: "أُرسل" },
  { key: "delivered", label: "سُلّم" },
  { key: "read", label: "قُرئ" },
];

function CampaignSection({
  data,
  isLoading,
  isError,
  errorMessage,
  onRetry,
  branchName,
}: SectionProps<CampaignData> & { branchName: (id: number | null) => string }) {
  const rows: CampaignRow[] = data?.rows ?? [];
  const summary = data?.summary;
  return (
    <Card>
      <CardContent className="space-y-3 p-3">
        {isLoading ? (
          <LoadingState />
        ) : isError ? (
          <ErrorState message={errorMessage} onRetry={onRetry} />
        ) : (
          <>
            {summary && summary.totalRecipients > 0 && (
              <div className="space-y-1.5 rounded-md border p-2.5">
                {FUNNEL_STAGES.map((stage) => {
                  const val = summary[stage.key];
                  const widthPct = Math.max(2, Math.round((val / summary.totalRecipients) * 100));
                  return (
                    <div key={stage.key} className="flex items-center gap-2 text-xs">
                      <span className="w-10 shrink-0 text-muted-foreground">{stage.label}</span>
                      <div className="h-5 flex-1 overflow-hidden rounded bg-muted">
                        <div
                          className="flex h-full items-center justify-end rounded bg-primary/70 px-1.5 text-2xs tabular-nums text-primary-foreground"
                          dir="ltr"
                          style={{ width: `${widthPct}%` }}
                        >
                          {fmtAr(val)}
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
            <DataTable<CampaignRow>
              {...TAB_TABLE}
              data={rows}
              columns={campaignColumns(branchName)}
              emptyText="لا حملات في هذا النطاق."
            />
          </>
        )}
      </CardContent>
    </Card>
  );
}
