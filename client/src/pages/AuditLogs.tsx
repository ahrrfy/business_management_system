import {
  AuditForensicDrawer,
  extractAuditEnvelopeMeta,
  fmtAuditDateTime,
  resolveEffectiveAuditActor,
  resolveEffectiveAuditOutcome,
  resolveEffectiveBranchAr,
  type AuditListRow,
  type AuditOperationEnvelopeMeta,
} from "@/components/audit/AuditForensicDrawer";
import { actorLabel } from "@/components/data-table/ActorCell";
import { canUserCrossBranches } from "@/components/form/ScopedBranchSelect";
import { DataTable } from "@/components/data-table/DataTable";
import { FilterField } from "@/components/list/FilterField";
import { ListToolbar } from "@/components/list/ListToolbar";
import { UnifiedSearchInput } from "@/components/search/UnifiedSearchInput";
import { AppSelect } from "@/components/ui/AppSelect";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { useDebouncedValue } from "@/hooks/useDebouncedValue";
import { useUrlFilters } from "@/hooks/useUrlFilters";
import { notify } from "@/lib/notify";
import { printReportDoc } from "@/lib/printing/reportDoc";
import { trpc } from "@/lib/trpc";
import { cn } from "@/lib/utils";
import {
  resolveAuditActionAr,
  resolveAuditCategoryAr,
  resolveAuditEntityAr,
  resolveScreenPathAr,
  summarizeAuditChangeAr,
} from "@shared/auditPresentation";
import { AUDIT_STATIC_SCREENS } from "@shared/auditScreenData";
import type { ColumnDef } from "@tanstack/react-table";
import { AlertTriangle, Bot, CheckCircle2, Clock3, Database, Layers, ShieldCheck, Users } from "lucide-react";
import React, { useEffect, useMemo, useState } from "react";

type AuditRow = AuditListRow;
type AuditScope = "operational" | "automation" | "all";
type AuditOutcomeFilter = "" | "SUCCESS" | "FAILURE" | "UNKNOWN";
type AuditStorageHealth = {
  dataMb: number;
  indexMb: number;
  totalMb: number;
  archiveRows: number;
  coalescingActive: boolean;
};

function formatMegabytesAr(mb: number): string {
  const safe = Number.isFinite(mb) && mb >= 0 ? mb : 0;
  return safe.toLocaleString("en-US", { minimumFractionDigits: 0, maximumFractionDigits: 1 });
}

const EXPORT_BATCH_SIZE = 500;
const EXPORT_MAX_ROWS = 50_000;

/** استخراج مظروف الإسناد الموحّد مع التوافق مع السجلات السابقة. */
function auditOperationMeta(row: Pick<AuditRow, "operation" | "newValue">): AuditOperationEnvelopeMeta {
  return extractAuditEnvelopeMeta(row);
}

function outcomeStatusText(outcome: "SUCCESS" | "FAILURE" | "UNKNOWN"): string {
  if (outcome === "FAILURE") return "فشلت";
  if (outcome === "SUCCESS") return "نجحت";
  return "مسجّلة (تاريخي)";
}

function scopeDescriptionAr(scope: AuditScope): string {
  if (scope === "operational") return "حركات الموظفين والعمليات";
  if (scope === "automation") return "المهام الآلية للنظام";
  return "كل السجلات";
}

function outcomeFilterLabelAr(outcome: AuditOutcomeFilter): string {
  if (outcome === "FAILURE") return "محاولة فاشلة أو مرفوضة";
  if (outcome === "SUCCESS") return "العمليات الناجحة فقط";
  if (outcome === "UNKNOWN") return "سجلات تاريخية (قبل توثيق النتيجة)";
  return "كل النتائج";
}

/** قائمة النوافذ الإدارية الموحّدة لفلتر الشاشة بالعربية (نفضّل المسار النشط الأخير عند تشارك التسمية مع مسارات تحويل قديمة). */
const CANONICAL_SCREEN_OPTIONS: ReadonlyArray<{ path: string; label: string }> = (() => {
  const byLabel = new Map<string, string>();
  for (const [path, label] of Object.entries(AUDIT_STATIC_SCREENS)) {
    byLabel.set(label, path);
  }
  const items = Array.from(byLabel.entries()).map(([label, path]) => ({ path, label }));
  items.sort((a, b) => a.label.localeCompare(b.label, "ar"));
  return items;
})();

export function exportColumns() {
  return [
    { key: "createdAt", header: "التاريخ والوقت", map: (r: AuditRow) => fmtAuditDateTime(r.createdAt as unknown as string) },
    {
      key: "actor",
      header: "من قام",
      map: (r: AuditRow) => actorLabel(resolveEffectiveAuditActor(r, auditOperationMeta(r))),
    },
    { key: "category", header: "القسم الإداري", map: (r: AuditRow) => resolveAuditCategoryAr(r.action, r.entityType) },
    {
      key: "action",
      header: "ماذا فعل",
      map: (r: AuditRow) => {
        const meta = auditOperationMeta(r);
        return resolveAuditActionAr(r.action, resolveEffectiveAuditOutcome(r, meta), r.newValue);
      },
    },
    {
      key: "subject",
      header: "على ماذا",
      map: (r: AuditRow) =>
        (r.resolvedTarget ?? resolveAuditEntityAr(r.entityType, r.entityId, r.action, r.resolvedRefs)).fullLabelAr,
    },
    {
      key: "outcome",
      header: "النتيجة",
      map: (r: AuditRow) => outcomeStatusText(resolveEffectiveAuditOutcome(r, auditOperationMeta(r))),
    },
    {
      key: "change",
      header: "بيان العملية والتغييرات",
      map: (r: AuditRow) => {
        const meta = auditOperationMeta(r);
        return summarizeAuditChangeAr(r.oldValue, r.newValue, {
          action: r.action,
          entityType: r.entityType,
          outcome: resolveEffectiveAuditOutcome(r, meta),
          operation: r.operation,
          resolvedRefs: r.resolvedRefs,
          maxSummaryFields: 8,
        });
      },
    },
    {
      key: "screenPath",
      header: "النافذة",
      map: (r: AuditRow) => {
        const meta = auditOperationMeta(r);
        const actor = resolveEffectiveAuditActor(r, meta);
        return resolveScreenPathAr(r.screenPath ?? meta.screenPath, actor.source, r.action);
      },
    },
    {
      key: "branchName",
      header: "الفرع",
      map: (r: AuditRow) => {
        const actor = resolveEffectiveAuditActor(r, auditOperationMeta(r));
        return resolveEffectiveBranchAr(r, actor.source);
      },
    },
    { key: "ipAddress", header: "عنوان الجهاز IP", map: (r: AuditRow) => r.ipAddress ?? "" },
    { key: "requestId", header: "معرّف الطلب التقني", map: (r: AuditRow) => auditOperationMeta(r).requestId ?? "" },
  ];
}

export default function AuditLogs() {
  const utils = trpc.useUtils();
  const [selectedRow, setSelectedRow] = useState<AuditRow | null>(null);

  const [f, setF, resetF] = useUrlFilters({
    scope: "operational",
    outcome: "",
    q: "",
    action: "",
    entityType: "",
    entityId: "",
    screenPath: "",
    userId: "",
    branchId: "",
    from: "",
    to: "",
    page: "0",
  });

  const [searchDraft, setSearchDraft] = useState(f.q);
  useEffect(() => {
    setSearchDraft(f.q);
  }, [f.q]);
  const debouncedSearch = useDebouncedValue(searchDraft.trim(), 250);
  useEffect(() => {
    if (debouncedSearch !== f.q) {
      setF({ q: debouncedSearch, page: "0" });
    }
  }, [debouncedSearch, f.q, setF]);

  const rawScope: AuditScope =
    f.scope === "all" || f.scope === "automation" || f.scope === "operational"
      ? f.scope
      : "operational";
  // إن اختار المستخدم فعلاً آلياً صريحاً (system.job.*) مع بقاء النطاق الافتراضي، نوسّع النطاق تلقائياً كي لا تختفي النتائج.
  const effectiveScope: AuditScope =
    rawScope === "operational" && f.action.startsWith("system.job.") ? "all" : rawScope;
  const outcomeFilter: AuditOutcomeFilter =
    f.outcome === "SUCCESS" || f.outcome === "FAILURE" || f.outcome === "UNKNOWN" ? f.outcome : "";

  const userId = f.userId ? Number(f.userId) : undefined;
  const branchId = f.branchId ? Number(f.branchId) : undefined;
  const page = Number(f.page) || 0;
  const limit = 50;

  function setPage(updater: number | ((p: number) => number)) {
    const next = typeof updater === "function" ? updater(page) : updater;
    setF({ page: String(Math.max(0, next)) });
  }

  const filterInput = useMemo(
    () => ({
      scope: effectiveScope,
      outcome: outcomeFilter || undefined,
      q: debouncedSearch || undefined,
      action: f.action || undefined,
      entityType: f.entityType || undefined,
      entityId: f.entityId.trim() || undefined,
      screenPath: f.screenPath.trim() || undefined,
      userId,
      branchId,
      from: f.from || undefined,
      to: f.to || undefined,
    }),
    [effectiveScope, outcomeFilter, debouncedSearch, f.action, f.entityType, f.entityId, f.screenPath, userId, branchId, f.from, f.to],
  );

  const me = trpc.auth?.me?.useQuery ? trpc.auth.me.useQuery() : { data: undefined };
  const canPickAnyAuditBranch =
    canUserCrossBranches(me.data) ||
    (me.data?.role === "auditor" && me.data?.branchId == null);
  const facets = trpc.audit.facets.useQuery();
  const storageHealth = (facets.data as { storageHealth?: AuditStorageHealth } | undefined)?.storageHealth;
  const branches = trpc.branches.list.useQuery(undefined, { enabled: canPickAnyAuditBranch });
  const list = trpc.audit.list.useQuery({ ...filterInput, limit, offset: page * limit });
  const rows = list.data?.rows ?? [];
  const total = list.data?.total ?? 0;

  const activeFilterCount = [
    rawScope !== "operational" ? rawScope : "",
    outcomeFilter,
    f.action,
    f.entityType,
    f.entityId.trim(),
    f.screenPath.trim(),
    f.userId,
    f.branchId,
    f.from,
    f.to,
  ].filter(Boolean).length;

  const sortedActionOptions = useMemo(() => {
    const codes = facets.data?.actions ?? [];
    const labelCounts = new Map<string, number>();
    const rawItems = codes.map((code) => {
      const label = resolveAuditActionAr(code);
      labelCounts.set(label, (labelCounts.get(label) ?? 0) + 1);
      return { code, label, category: resolveAuditCategoryAr(code) };
    });
    return rawItems
      .map((item) => ({
        code: item.code,
        display: (labelCounts.get(item.label) ?? 0) > 1 ? `${item.label} (${item.category})` : item.label,
      }))
      .sort((a, b) => a.display.localeCompare(b.display, "ar"));
  }, [facets.data?.actions]);

  const sortedEntityOptions = useMemo(() => {
    const types = facets.data?.entityTypes ?? [];
    const labelCounts = new Map<string, number>();
    const items = types.map((type) => {
      const label = resolveAuditEntityAr(type).typeLabelAr;
      labelCounts.set(label, (labelCounts.get(label) ?? 0) + 1);
      return { type, label };
    });
    return items
      .map((item) => ({
        type: item.type,
        display: item.label,
      }))
      .sort((a, b) => a.display.localeCompare(b.display, "ar"));
  }, [facets.data?.entityTypes]);

  const screenOptions = useMemo(() => {
    const current = f.screenPath.trim();
    if (!current || CANONICAL_SCREEN_OPTIONS.some((opt) => opt.path === current)) {
      return CANONICAL_SCREEN_OPTIONS;
    }
    return [{ path: current, label: resolveScreenPathAr(current) }, ...CANONICAL_SCREEN_OPTIONS];
  }, [f.screenPath]);

  async function fetchAllAuditRowsByCursor(): Promise<AuditRow[]> {
    const collected: AuditRow[] = [];
    let cursor: number | undefined = undefined;
    while (collected.length < EXPORT_MAX_ROWS) {
      const batchLen = Math.min(EXPORT_BATCH_SIZE, EXPORT_MAX_ROWS - collected.length);
      const res = await utils.audit.list.fetch({
        ...filterInput,
        limit: batchLen,
        cursor,
      });
      const pageRows = (res.rows ?? []) as AuditRow[];
      if (pageRows.length === 0) break;
      collected.push(...pageRows);
      if (!res.hasMore || res.nextCursor == null) break;
      cursor = Number(res.nextCursor);
    }
    if (collected.length >= EXPORT_MAX_ROWS && total > EXPORT_MAX_ROWS) {
      notify.warn(
        `تم تصدير أحدث ${EXPORT_MAX_ROWS.toLocaleString("ar-IQ-u-nu-latn")} سجل مطابق — ضيّق الفترة الزمنية لتصدير دفعات أقدم.`,
      );
    }
    return collected;
  }

  function printAuditLog() {
    const branchName = (branches.data ?? []).find((b) => String(b.id) === f.branchId)?.name;
    const userName = (facets.data?.users ?? []).find((u) => String(u.id) === f.userId)?.name;
    printReportDoc({
      title: "سجلّ التدقيق",
      orientation: "landscape",
      headerExtra: [
        { label: "النطاق", value: `الصفحة المعروضة — ${rows.length.toLocaleString("ar-IQ-u-nu-latn")} من ${total.toLocaleString("ar-IQ-u-nu-latn")}` },
        { label: "تصنيف السجلات", value: scopeDescriptionAr(effectiveScope) },
        { label: "النتيجة", value: outcomeFilterLabelAr(outcomeFilter) },
        { label: "الفترة", value: f.from || f.to ? `${f.from || "البداية"} — ${f.to || "اليوم"}` : "كل الفترات" },
        { label: "الفرع", value: branchName ?? (f.branchId ? `فرع #${f.branchId}` : "كل الفروع") },
        { label: "المستخدم", value: userName ?? (f.userId ? `#${f.userId}` : "كل المستخدمين") },
        { label: "الفعل", value: f.action ? resolveAuditActionAr(f.action) : "كل الأفعال" },
        { label: "الكيان", value: f.entityType ? resolveAuditEntityAr(f.entityType).typeLabelAr : "كل الكيانات" },
        ...(debouncedSearch ? [{ label: "البحث", value: debouncedSearch }] : []),
        ...(f.entityId.trim() ? [{ label: "معرّف الكيان", value: f.entityId.trim() }] : []),
        ...(f.screenPath.trim() ? [{ label: "النافذة", value: resolveScreenPathAr(f.screenPath.trim()) }] : []),
      ],
      columns: [
        { key: "at", label: "متى", width: "118px" },
        { key: "actor", label: "من قام", width: "118px" },
        { key: "action", label: "ماذا فعل", width: "155px" },
        { key: "subject", label: "على ماذا", width: "148px" },
        { key: "outcome", label: "النتيجة", width: "74px", align: "center" },
        { key: "change", label: "بيان العملية والتغييرات" },
        { key: "screenPath", label: "النافذة", width: "125px" },
        { key: "branch", label: "الفرع", width: "88px" },
      ],
      rows: rows.map((r) => {
        const meta = auditOperationMeta(r);
        const outcome = resolveEffectiveAuditOutcome(r, meta);
        const actor = resolveEffectiveAuditActor(r, meta);
        const target = r.resolvedTarget ?? resolveAuditEntityAr(r.entityType, r.entityId, r.action, r.resolvedRefs);
        return {
          at: fmtAuditDateTime(r.createdAt as unknown as string),
          actor: actorLabel(actor),
          action: resolveAuditActionAr(r.action, outcome, r.newValue),
          subject: target.fullLabelAr,
          outcome: outcomeStatusText(outcome),
          change: summarizeAuditChangeAr(r.oldValue, r.newValue, {
            action: r.action,
            entityType: r.entityType,
            outcome,
            operation: r.operation,
            resolvedRefs: r.resolvedRefs,
          }),
          screenPath: resolveScreenPathAr(r.screenPath ?? meta.screenPath, actor.source, r.action),
          branch: resolveEffectiveBranchAr(r, actor.source),
        };
      }),
      emptyText: "لا سجلّات مطابقة.",
    });
  }

  const columns = useMemo<ColumnDef<AuditRow, unknown>[]>(() => [
    {
      id: "outcome",
      header: "النتيجة",
      accessorFn: (row) => outcomeStatusText(resolveEffectiveAuditOutcome(row, auditOperationMeta(row))),
      cell: ({ row }) => {
        const outcome = resolveEffectiveAuditOutcome(row.original, auditOperationMeta(row.original));
        if (outcome === "FAILURE") {
          return (
            <span className="inline-flex items-center gap-1 rounded-full border border-[var(--sem-danger)]/35 bg-[var(--sem-danger-bg)] px-2 py-0.5 text-xs font-bold text-[var(--sem-danger)]">
              <AlertTriangle aria-hidden className="size-3" /> فشلت
            </span>
          );
        }
        if (outcome === "SUCCESS") {
          return (
            <span className="inline-flex items-center gap-1 rounded-full border border-[var(--sem-pos)]/35 bg-[var(--sem-pos-bg)] px-2 py-0.5 text-xs font-bold text-[var(--sem-pos)]">
              <CheckCircle2 aria-hidden className="size-3" /> نجحت
            </span>
          );
        }
        return (
          <span
            className="inline-flex items-center gap-1 rounded-full border bg-muted px-2 py-0.5 text-xs font-medium text-muted-foreground"
            title="عملية مسجّلة قبل تفعيل حقل النتيجة التفصيلي"
          >
            <Clock3 aria-hidden className="size-3" /> مسجّلة
          </span>
        );
      },
      enableSorting: false,
      meta: { kind: "text", align: "center" },
    },
    {
      id: "change",
      header: "بيان العملية والتغييرات",
      accessorFn: (row) => {
        const meta = auditOperationMeta(row);
        return summarizeAuditChangeAr(row.oldValue, row.newValue, {
          action: row.action,
          entityType: row.entityType,
          outcome: resolveEffectiveAuditOutcome(row, meta),
          operation: row.operation,
          resolvedRefs: row.resolvedRefs,
        });
      },
      cell: ({ row }) => {
        const record = row.original;
        const meta = auditOperationMeta(record);
        const outcome = resolveEffectiveAuditOutcome(record, meta);
        const summary = summarizeAuditChangeAr(record.oldValue, record.newValue, {
          action: record.action,
          entityType: record.entityType,
          outcome,
          operation: record.operation,
          resolvedRefs: record.resolvedRefs,
        });
        return (
          <span
            className={cn(
              "block max-w-72 whitespace-normal text-xs leading-relaxed [overflow-wrap:anywhere]",
              outcome === "FAILURE" ? "font-medium text-[var(--sem-danger)]" : "text-foreground/85",
            )}
            title="اضغط على الصف لعرض بطاقة التحقيق وجدول المقارنة الكامل"
          >
            {summary}
          </span>
        );
      },
      enableSorting: false,
      meta: { kind: "text", width: "wide", wrap: true },
    },
    {
      id: "screenPath",
      header: "النافذة",
      accessorFn: (row) => {
        const meta = auditOperationMeta(row);
        const actor = resolveEffectiveAuditActor(row, meta);
        return resolveScreenPathAr(row.screenPath ?? meta.screenPath, actor.source, row.action);
      },
      cell: ({ row }) => {
        const record = row.original;
        const meta = auditOperationMeta(record);
        const actor = resolveEffectiveAuditActor(record, meta);
        const rawPath = record.screenPath ?? meta.screenPath ?? null;
        const labelAr = resolveScreenPathAr(rawPath, actor.source, record.action);
        const isUnrecorded = !rawPath && actor.source !== "system" && actor.source !== "device" && !record.action.startsWith("system.job.");
        return (
          <span
            className={cn(
              "block max-w-44 whitespace-normal text-xs leading-snug",
              isUnrecorded ? "text-muted-foreground" : "font-medium text-foreground",
            )}
            title={rawPath ? `${labelAr} (${rawPath})` : labelAr}
          >
            {labelAr}
          </span>
        );
      },
      enableSorting: false,
      meta: { kind: "text", wrap: true },
    },
    {
      id: "branchName",
      header: "الفرع",
      accessorFn: (row) => resolveEffectiveBranchAr(row, resolveEffectiveAuditActor(row, auditOperationMeta(row)).source),
      cell: ({ row }) => {
        const record = row.original;
        const actor = resolveEffectiveAuditActor(record, auditOperationMeta(record));
        const label = resolveEffectiveBranchAr(record, actor.source);
        return (
          <span className={cn("text-xs", record.branchName ? "font-medium text-foreground" : "text-muted-foreground")}>
            {label}
          </span>
        );
      },
      enableSorting: false,
      meta: { kind: "text" },
    },
    {
      id: "ipAddress",
      accessorKey: "ipAddress",
      header: "عنوان الجهاز IP",
      cell: ({ row }) => row.original.ipAddress ?? "غير متاح",
      enableSorting: false,
      meta: { kind: "code" },
    },
  ], []);

  const operation = useMemo(() => ({
    mode: "columns" as const,
    getOperation: (row: AuditRow) => {
      const meta = auditOperationMeta(row);
      const outcome = resolveEffectiveAuditOutcome(row, meta);
      const actor = resolveEffectiveAuditActor(row, meta);
      const target = row.resolvedTarget ?? resolveAuditEntityAr(row.entityType, row.entityId, row.action, row.resolvedRefs);
      return {
        actor,
        action: {
          code: row.action,
          label: resolveAuditActionAr(row.action, outcome, row.newValue),
          category: resolveAuditCategoryAr(row.action, row.entityType),
        },
        subject: {
          type: row.entityType,
          label: target.typeLabelAr,
          id: row.entityId,
          displayId: target.displayId,
          fullLabel: target.fullLabelAr,
          href: target.defaultHref,
        },
        at: row.createdAt,
        atFormatted: fmtAuditDateTime(row.createdAt as unknown as string),
      };
    },
    labels: { time: "متى", actor: "من قام", action: "ماذا فعل", subject: "على ماذا" },
  }), []);

  const isOperationalPill = effectiveScope === "operational" && outcomeFilter === "";
  const isFailuresPill = outcomeFilter === "FAILURE";
  const isAutomationPill = effectiveScope === "automation" && outcomeFilter === "";
  const isAllPill = effectiveScope === "all" && outcomeFilter === "";

  const quickScopePills = (
    <div className="flex flex-wrap items-center gap-1" role="group" aria-label="تصفية سريعة لسجل التدقيق">
      <Button
        type="button"
        size="sm"
        variant={isOperationalPill ? "default" : "outline"}
        className="h-8 gap-1.5 text-xs"
        onClick={() => setF({ scope: "operational", outcome: "", page: "0" })}
      >
        <Users aria-hidden className="size-3.5" />
        حركات الموظفين والعمليات
      </Button>
      <Button
        type="button"
        size="sm"
        variant={isFailuresPill ? "destructive" : "outline"}
        className="h-8 gap-1.5 text-xs"
        onClick={() => setF({ scope: "all", outcome: "FAILURE", page: "0" })}
      >
        <AlertTriangle aria-hidden className="size-3.5" />
        المحاولات الفاشلة والمرفوضة
      </Button>
      <Button
        type="button"
        size="sm"
        variant={isAutomationPill ? "default" : "outline"}
        className="h-8 gap-1.5 text-xs"
        onClick={() => setF({ scope: "automation", outcome: "", page: "0" })}
      >
        <Bot aria-hidden className="size-3.5" />
        المهام الآلية للنظام
      </Button>
      <Button
        type="button"
        size="sm"
        variant={isAllPill ? "default" : "outline"}
        className="h-8 gap-1.5 text-xs"
        onClick={() => setF({ scope: "all", outcome: "", page: "0" })}
      >
        <Layers aria-hidden className="size-3.5" />
        كل السجلات
      </Button>
    </div>
  );

  return (
    <div className="space-y-4">
      <Card>
        <CardHeader className="space-y-2.5">
          <ListToolbar
            title="سجلّ التدقيق"
            pageTitle
            count={total}
            loading={list.isLoading}
            search={{
              value: searchDraft,
              onChange: (v) => setSearchDraft(v),
              placeholder: "ابحث باسم الموظف، نوع العملية بالعربية، رقم المستند، أو عنوان IP...",
              ariaLabel: "بحث في سجل التدقيق",
            }}
            quickFilters={quickScopePills}
            filters={
              <>
                <FilterField label="تصنيف السجلات">
                  <AppSelect
                    size="sm"
                    value={effectiveScope}
                    onValueChange={(v) => { setF({ scope: v, page: "0" }); }}
                    aria-label="تصنيف السجلات"
                    className="h-8 w-full"
                  >
                    <option value="operational">حركات الموظفين والعمليات</option>
                    <option value="automation">المهام الآلية للنظام</option>
                    <option value="all">كل السجلات (شامل المهام الآلية)</option>
                  </AppSelect>
                </FilterField>
                <FilterField label="النتيجة">
                  <AppSelect
                    size="sm"
                    value={outcomeFilter || "ALL"}
                    onValueChange={(v) => { setF({ outcome: v === "ALL" ? "" : v, page: "0" }); }}
                    aria-label="النتيجة"
                    className="h-8 w-full"
                  >
                    <option value="ALL">كل النتائج</option>
                    <option value="SUCCESS">نجحت فقط</option>
                    <option value="FAILURE">محاولة فاشلة أو مرفوضة</option>
                    <option value="UNKNOWN">مسجّلة تاريخياً (قبل توثيق النتيجة)</option>
                  </AppSelect>
                </FilterField>
                <FilterField label="الفعل">
                  <AppSelect
                    size="sm"
                    value={f.action || "ALL"}
                    onValueChange={(v) => {
                      const nextAction = v === "ALL" ? "" : v;
                      const nextScope = nextAction.startsWith("system.job.") && rawScope === "operational" ? "all" : rawScope;
                      setF({ action: nextAction, scope: nextScope, page: "0" });
                    }}
                    aria-label="الفعل"
                    searchable
                    searchPlaceholder="ابحث في الأفعال بالعربية..."
                    className="h-8 w-full"
                  >
                    <option value="ALL">كل الأفعال</option>
                    {sortedActionOptions.map((item) => (
                      <option key={item.code} value={item.code}>{item.display}</option>
                    ))}
                  </AppSelect>
                </FilterField>
                <FilterField label="نوع الكيان">
                  <AppSelect
                    size="sm"
                    value={f.entityType || "ALL"}
                    onValueChange={(v) => { setF({ entityType: v === "ALL" ? "" : v, page: "0" }); }}
                    aria-label="نوع الكيان"
                    searchable
                    searchPlaceholder="ابحث عن كيان بالعربية..."
                    className="h-8 w-full"
                  >
                    <option value="ALL">كل الكيانات</option>
                    {sortedEntityOptions.map((item) => (
                      <option key={item.type} value={item.type}>{item.display}</option>
                    ))}
                  </AppSelect>
                </FilterField>
                <FilterField label="معرّف الهدف">
                  <UnifiedSearchInput
                    value={f.entityId}
                    onChange={(v) => { setF({ entityId: v, page: "0" }); }}
                    placeholder="رقم السجل"
                    barcode={false}
                    debounceMs={0}
                    size="compact"
                    className="w-full"
                    dir="ltr"
                    aria-label="معرّف الهدف"
                  />
                </FilterField>
                <FilterField label="النافذة">
                  <AppSelect
                    size="sm"
                    value={f.screenPath || "ALL"}
                    onValueChange={(v) => { setF({ screenPath: v === "ALL" ? "" : v, page: "0" }); }}
                    aria-label="النافذة"
                    searchable
                    searchPlaceholder="ابحث عن نافذة بالعربية..."
                    className="h-8 w-full"
                  >
                    <option value="ALL">كل النوافذ</option>
                    {screenOptions.map((opt) => (
                      <option key={opt.path} value={opt.path}>{opt.label}</option>
                    ))}
                  </AppSelect>
                </FilterField>
                <FilterField label="المستخدم">
                  <AppSelect
                    size="sm"
                    value={f.userId || "ALL"}
                    onValueChange={(v) => { setF({ userId: v === "ALL" ? "" : v, page: "0" }); }}
                    aria-label="المستخدم"
                    searchable
                    searchPlaceholder="ابحث عن مستخدم..."
                    className="h-8 w-full"
                  >
                    <option value="ALL">كل المستخدمين</option>
                    {(facets.data?.users ?? []).map((u) => (
                      <option key={u.id} value={String(u.id)}>{u.name}</option>
                    ))}
                  </AppSelect>
                </FilterField>
                {canPickAnyAuditBranch && (
                  <FilterField label="الفرع">
                    <AppSelect
                      size="sm"
                      value={f.branchId || "ALL"}
                      onValueChange={(v) => { setF({ branchId: v === "ALL" ? "" : v, page: "0" }); }}
                      aria-label="الفرع"
                      className="h-8 w-full"
                    >
                      <option value="ALL">كل الفروع</option>
                      {(branches.data ?? []).map((b) => (
                        <option key={b.id} value={String(b.id)}>{b.name}</option>
                      ))}
                    </AppSelect>
                  </FilterField>
                )}
                <FilterField label="من تاريخ">
                  <Input
                    type="date"
                    dir="ltr"
                    value={f.from}
                    onChange={(e) => { setF({ from: e.target.value, page: "0" }); }}
                    className="h-8 w-full"
                    aria-label="من تاريخ"
                  />
                </FilterField>
                <FilterField label="إلى تاريخ">
                  <Input
                    type="date"
                    dir="ltr"
                    value={f.to}
                    onChange={(e) => { setF({ to: e.target.value, page: "0" }); }}
                    className="h-8 w-full"
                    aria-label="إلى تاريخ"
                  />
                </FilterField>
              </>
            }
            activeFilterCount={activeFilterCount}
            onResetFilters={() => {
              setSearchDraft("");
              resetF();
            }}
            onRefresh={() => void list.refetch()}
            refreshing={list.isFetching}
            onPrint={printAuditLog}
            exportSpec={{
              filename: `سجلّ-التدقيق${f.from ? `-${f.from}` : ""}${f.to ? `-${f.to}` : ""}`,
              rows,
              formats: ["xlsx", "csv"],
              columns: exportColumns(),
              fetchAll: fetchAllAuditRowsByCursor,
            }}
          />
        </CardHeader>
        <CardContent className="p-0">
          <DataTable
            columns={columns}
            data={rows}
            operation={operation}
            defaultColumnVisibility={{ ipAddress: false }}
            searchable={false}
            externalFiltersActive={activeFilterCount > 0 || Boolean(debouncedSearch)}
            loading={list.isLoading}
            errorState={{ isError: list.isError, message: "تعذّر تحميل سجلّ التدقيق.", onRetry: () => void list.refetch() }}
            emptyText="لا سجلّات مطابقة."
            viewKey="audit-log-v2"
            getRowId={(row) => String(row.id)}
            onRowClick={(row) => setSelectedRow(row)}
            getRowClassName={(row) =>
              resolveEffectiveAuditOutcome(row, auditOperationMeta(row)) === "FAILURE"
                ? "bg-[var(--sem-danger-bg)]/45"
                : undefined
            }
            serverPagination={{
              page,
              onPageChange: setPage,
              pageSize: limit,
              total,
              isFetching: list.isFetching,
            }}
          />
          {storageHealth && (
            <div
              role="status"
              data-testid="audit-storage-efficiency"
              title={`لا يُحمّل المتصفح سوى 50 صفاً في الصفحة، وتُجمَّع نبضات الطوابير الخلفية تلقائياً لمنع تضخم القاعدة والنسخ الاحتياطية — البيانات: ${formatMegabytesAr(storageHealth.dataMb)} م.ب · الفهارس: ${formatMegabytesAr(storageHealth.indexMb)} م.ب`}
              className="flex flex-wrap items-center gap-1 border-t border-border/50 px-3 py-1.5 text-xs text-muted-foreground/80"
            >
              <Database aria-hidden className="size-3 shrink-0 opacity-60" />
              <span>
                كفاءة التخزين:{" "}
                <bdi dir="ltr" className="tabular-nums">
                  {formatMegabytesAr(storageHealth.totalMb)}
                </bdi>{" "}
                م.ب
              </span>
              <span aria-hidden> · </span>
              <span>
                تحميل جزئي (<bdi dir="ltr" className="tabular-nums">{limit.toLocaleString("en-US")}</bdi>/صفحة)
              </span>
              {storageHealth.coalescingActive && (
                <>
                  <span aria-hidden> · </span>
                  <span className="inline-flex items-center gap-1">
                    <ShieldCheck aria-hidden className="size-3 shrink-0 opacity-60" />
                    تجميع النبضات مفعل
                  </span>
                </>
              )}
              {storageHealth.archiveRows > 0 && (
                <>
                  <span aria-hidden> · </span>
                  <span>
                    الأرشيف البارد:{" "}
                    <bdi dir="ltr" className="tabular-nums">
                      {storageHealth.archiveRows.toLocaleString("en-US")}
                    </bdi>{" "}
                    سجل
                  </span>
                </>
              )}
            </div>
          )}
        </CardContent>
      </Card>

      <AuditForensicDrawer
        row={selectedRow}
        onClose={() => setSelectedRow(null)}
        onFilterEntity={(entityType, entityId) => {
          setSearchDraft("");
          setF({
            scope: "all",
            outcome: "",
            action: "",
            screenPath: "",
            userId: "",
            q: "",
            entityType,
            entityId,
            page: "0",
          });
        }}
        onFilterUser={(uid) => {
          setSearchDraft("");
          setF({
            scope: "all",
            outcome: "",
            action: "",
            entityType: "",
            entityId: "",
            screenPath: "",
            q: "",
            userId: String(uid),
            page: "0",
          });
        }}
      />
    </div>
  );
}
