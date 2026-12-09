import { actorLabel, type OperationActor } from "@/components/data-table/ActorCell";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { fmtDate, toDate } from "@/lib/date";
import { notify } from "@/lib/notify";
import type { RouterOutputs } from "@/lib/trpc";
import { cn } from "@/lib/utils";
import {
  buildAuditDiffRowsAr,
  buildExecutiveAuditSentenceAr,
  parseUserAgentAr,
  resolveAuditActionAr,
  resolveAuditCategoryAr,
  resolveAuditEntityAr,
  resolveScreenPathAr,
  unwrapAuditJson,
  type AuditOutcome,
} from "@shared/auditPresentation";
import { AUDIT_ENUM_AR } from "@shared/auditTaxonomyData";
import {
  AlertTriangle, CheckCircle2, ChevronDown, Clock3, Copy, ExternalLink, Filter, ShieldAlert, Terminal, UserSearch,
} from "lucide-react";
import React, { useState } from "react";
import { Link } from "wouter";

export type AuditListRow = RouterOutputs["audit"]["list"]["rows"][number];

export type AuditOperationEnvelopeMeta = {
  version?: string;
  actor?: { source?: OperationActor["source"]; label?: string | null };
  outcome?: "SUCCESS" | "FAILURE";
  screenPath?: string;
  requestId?: string;
  sessionId?: string;
  userAgent?: string;
  error?: { code?: string; messageAr?: string; message?: string };
};

const pad2 = (n: number) => String(n).padStart(2, "0");

export function fmtAuditDateTime(value: string | Date | null | undefined): string {
  const d = toDate(value);
  return d ? `${fmtDate(d)}، ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}` : "—";
}

export function translateActorSystemLabelAr(rawLabel: string | null | undefined, source?: OperationActor["source"]): string | null {
  const trimmed = rawLabel?.trim();
  if (!trimmed) return null;
  if (/^[\u0600-\u06FF0-9\s#.,:()«»\-–—/]+$/.test(trimmed)) return trimmed;
  if (/forensic-remediation/i.test(trimmed)) return "معالجة تدقيقية معتمدة";
  if (/Root-authorized operator/i.test(trimmed)) return "مشغّل نظام مفوّض من الإدارة";
  if (/External owner confirmation/i.test(trimmed)) return "توثيق إقرار مالك معتمد";
  if (source === "system") return "عامل النظام";
  if (source === "external") return "قناة عامة غير مؤكدة";
  return trimmed;
}

export function extractAuditEnvelopeMeta(row: Pick<AuditListRow, "operation" | "newValue">): AuditOperationEnvelopeMeta {
  const direct = unwrapAuditJson(row.operation);
  if (direct !== null && typeof direct === "object" && !Array.isArray(direct)) return direct as AuditOperationEnvelopeMeta;
  const nv = unwrapAuditJson(row.newValue);
  if (nv === null || typeof nv !== "object" || Array.isArray(nv)) return {};
  const raw = (nv as Record<string, unknown>)._operation;
  return raw !== null && typeof raw === "object" && !Array.isArray(raw) ? (raw as AuditOperationEnvelopeMeta) : {};
}

export function resolveEffectiveAuditOutcome(row: Pick<AuditListRow, "action">, meta: AuditOperationEnvelopeMeta): AuditOutcome {
  if (meta.outcome === "FAILURE" || meta.outcome === "SUCCESS") return meta.outcome;
  return row.action.endsWith(".failed") || row.action.endsWith(".fail") ? "FAILURE" : "UNKNOWN";
}

export function resolveEffectiveAuditActor(
  row: Pick<AuditListRow, "userId" | "userName" | "action">,
  meta: AuditOperationEnvelopeMeta,
): OperationActor {
  if (row.userId != null) return { userId: Number(row.userId), name: row.userName, source: "user" };
  if (meta.actor?.source) return { name: translateActorSystemLabelAr(meta.actor.label, meta.actor.source), source: meta.actor.source };
  if (row.action.startsWith("system.")) return { name: "عامل النظام", source: "system" };
  return { name: "سجل تاريخي", source: "legacy" };
}

export function resolveEffectiveBranchAr(
  row: Pick<AuditListRow, "branchId" | "branchName" | "action">,
  actorSource?: OperationActor["source"],
): string {
  if (row.branchName?.trim()) return row.branchName.trim();
  if (row.branchId != null && Number(row.branchId) > 0) return `فرع #${row.branchId}`;
  if (actorSource === "system" || row.action.startsWith("system.job.")) return "تلقائي (النظام)";
  return actorSource === "external" ? "قناة عامة" : "مركزي / عام";
}

function actorSourceRoleAr(source?: OperationActor["source"]): string {
  if (source === "user") return "موظف مسجّل الدخول";
  if (source === "system") return "عامل النظام الآلي";
  if (source === "external") return "قناة عامة / خارجية";
  if (source === "device") return "جهاز طرفي مربوط";
  if (source === "platform") return "مدير المنصّة";
  return "سجل تاريخي قبل توثيق الجلسة";
}

function extractFailureDiagnosis(row: AuditListRow, meta: AuditOperationEnvelopeMeta) {
  const nv = unwrapAuditJson(row.newValue);
  const nvObj = nv && typeof nv === "object" && !Array.isArray(nv) ? (nv as Record<string, unknown>) : null;
  const rawCode =
    meta.error?.code ??
    (typeof nvObj?.errorCode === "string" ? nvObj.errorCode : undefined) ??
    (typeof nvObj?.failureCode === "string" ? nvObj.failureCode : undefined);
  const codeAr = rawCode ? (AUDIT_ENUM_AR[rawCode] ?? AUDIT_ENUM_AR[rawCode.toUpperCase()] ?? null) : null;
  const candidates = [meta.error?.messageAr, nvObj?.errorMessage, nvObj?.messageAr, nvObj?.failureReason, nvObj?.reason, meta.error?.message];
  for (const c of candidates) {
    if (typeof c === "string" && c.trim() && /[\u0600-\u06FF]/.test(c)) return { codeAr, reasonAr: c.trim() };
  }
  return { codeAr, reasonAr: codeAr ?? "رُفضت العملية من الخادم (سجل قبل تفعيل حفظ رسالة الخطأ التفصيلية)." };
}

function extractUserAgent(row: AuditListRow, meta: AuditOperationEnvelopeMeta): string | null {
  if (meta.userAgent?.trim()) return meta.userAgent.trim();
  const nv = unwrapAuditJson(row.newValue);
  if (nv && typeof nv === "object" && !Array.isArray(nv)) {
    const ua = (nv as Record<string, unknown>).userAgent;
    if (typeof ua === "string" && ua.trim()) return ua.trim();
  }
  return null;
}

export function AuditForensicDrawer({
  row,
  onClose,
  onFilterEntity,
  onFilterUser,
}: {
  row: AuditListRow | null;
  onClose: () => void;
  onFilterEntity?: (entityType: string, entityId: string) => void;
  onFilterUser?: (userId: number) => void;
}) {
  const [techOpen, setTechOpen] = useState(false);
  if (!row) return null;

  const meta = extractAuditEnvelopeMeta(row);
  const outcome = resolveEffectiveAuditOutcome(row, meta);
  const actor = resolveEffectiveAuditActor(row, meta);
  const actorName = actorLabel(actor);
  const branchAr = resolveEffectiveBranchAr(row, actor.source);
  const rawScreenPath = row.screenPath ?? meta.screenPath ?? null;
  const screenAr = resolveScreenPathAr(rawScreenPath, actor.source, row.action);
  const actionAr = resolveAuditActionAr(row.action, outcome, row.newValue);
  const categoryAr = resolveAuditCategoryAr(row.action, row.entityType);
  const target = row.resolvedTarget ?? resolveAuditEntityAr(row.entityType, row.entityId, row.action, row.resolvedRefs);
  const atFormatted = fmtAuditDateTime(row.createdAt);

  const executiveSentence = buildExecutiveAuditSentenceAr({
    actorName,
    branchName: row.branchName ?? null,
    screenPath: rawScreenPath,
    actorSource: actor.source,
    action: row.action,
    entityType: row.entityType,
    entityId: row.entityId,
    outcome: outcome === "UNKNOWN" ? undefined : outcome,
    atFormatted,
    resolvedRefs: row.resolvedRefs,
  });

  const diffRows = buildAuditDiffRowsAr(row.oldValue, row.newValue, {
    action: row.action,
    entityType: row.entityType,
    outcome,
    operation: row.operation,
    resolvedRefs: row.resolvedRefs,
  });
  const businessRows = diffRows.filter((r) => !r.isTechnical);
  const technicalRows = diffRows.filter((r) => r.isTechnical);
  const isDiffComparison = row.oldValue != null && row.newValue != null;
  const failureInfo = outcome === "FAILURE" ? extractFailureDiagnosis(row, meta) : null;
  const parsedDevice = parseUserAgentAr(extractUserAgent(row, meta));

  function handleCopyTechnicalJson() {
    const payload = {
      id: Number(row!.id),
      createdAt: row!.createdAt,
      action: row!.action,
      entityType: row!.entityType,
      entityId: row!.entityId,
      userId: row!.userId,
      branchId: row!.branchId,
      screenPath: rawScreenPath,
      ipAddress: row!.ipAddress,
      operation: unwrapAuditJson(row!.operation),
      oldValue: unwrapAuditJson(row!.oldValue),
      newValue: unwrapAuditJson(row!.newValue),
    };
    void navigator.clipboard
      ?.writeText(JSON.stringify(payload, null, 2))
      .then(() => notify.ok("تم نسخ البصمة التقنية للسجل"))
      .catch(() => notify.err("تعذّر النسخ إلى الحافظة"));
  }

  return (
    <Sheet open={row != null} onOpenChange={(open) => !open && onClose()}>
      <SheetContent side="left" dir="rtl" className="flex w-[min(96vw,44rem)] flex-col gap-0 p-0 sm:max-w-2xl">
        <SheetHeader className="border-b bg-muted/30 px-5 py-4 text-start">
          <div className="flex flex-wrap items-center gap-2">
            <span className="rounded-md border bg-background px-2 py-0.5 text-xs font-semibold text-muted-foreground">{categoryAr}</span>
            {outcome === "FAILURE" ? (
              <span className="inline-flex items-center gap-1 rounded-full border border-[var(--sem-danger)]/35 bg-[var(--sem-danger-bg)] px-2.5 py-0.5 text-xs font-bold text-[var(--sem-danger)]">
                <AlertTriangle aria-hidden className="size-3.5" /> فشلت المحاولة
              </span>
            ) : outcome === "SUCCESS" ? (
              <span className="inline-flex items-center gap-1 rounded-full border border-[var(--sem-pos)]/35 bg-[var(--sem-pos-bg)] px-2.5 py-0.5 text-xs font-bold text-[var(--sem-pos)]">
                <CheckCircle2 aria-hidden className="size-3.5" /> نجحت العملية
              </span>
            ) : (
              <span className="inline-flex items-center gap-1 rounded-full border bg-muted px-2.5 py-0.5 text-xs font-semibold text-muted-foreground">
                <Clock3 aria-hidden className="size-3.5" /> مسجّلة (سجل تاريخي)
              </span>
            )}
            <span className="ms-auto font-mono text-xs text-muted-foreground" dir="ltr">#{String(row.id)}</span>
          </div>
          <SheetTitle className="mt-1 text-base font-bold leading-snug">بطاقة التحقيق والتفاصيل الكاملة — {actionAr}</SheetTitle>
          <SheetDescription className="text-xs">
            التوقيت الموثّق: <bdi dir="ltr" className="font-medium tabular-nums">{atFormatted}</bdi>
          </SheetDescription>
        </SheetHeader>

        <div className="flex-1 space-y-4 overflow-y-auto p-5">
          <section className="space-y-3 rounded-xl border bg-card p-4 shadow-2xs">
            <div className="text-xs font-bold text-primary">ملخّص الواقعة التنفيذي</div>
            <p className="text-sm font-medium leading-relaxed text-foreground">{executiveSentence}</p>
            <div className="flex flex-wrap items-center gap-2 pt-1">
              {target.defaultHref && (
                <Button asChild size="sm" className="h-8 gap-1.5 text-xs">
                  <Link href={target.defaultHref} onClick={onClose}>
                    <ExternalLink aria-hidden className="size-3.5" /> فتح السجلّ الأصلي
                  </Link>
                </Button>
              )}
              {onFilterEntity && row.entityType && row.entityId && (
                <Button type="button" size="sm" variant="outline" className="h-8 gap-1.5 text-xs" onClick={() => { onFilterEntity(row.entityType, String(row.entityId)); onClose(); }}>
                  <Filter aria-hidden className="size-3.5" /> تتبّع كل حركات هذا السجل
                </Button>
              )}
              {onFilterUser && row.userId != null && (
                <Button type="button" size="sm" variant="ghost" className="h-8 gap-1.5 text-xs" onClick={() => { onFilterUser(Number(row.userId)); onClose(); }}>
                  <UserSearch aria-hidden className="size-3.5" /> كل حركات «{actorName}»
                </Button>
              )}
            </div>
          </section>

          {failureInfo && (
            <section role="alert" className="space-y-1.5 rounded-xl border border-[var(--sem-danger)]/40 bg-[var(--sem-danger-bg)] p-4">
              <div className="flex items-center gap-2 text-xs font-bold text-[var(--sem-danger)]">
                <ShieldAlert aria-hidden className="size-4 shrink-0" />
                <span>تشخيص سبب الفشل أو الرفض</span>
                {failureInfo.codeAr && <span className="ms-auto rounded border border-[var(--sem-danger)]/30 bg-background/80 px-2 py-0.5 text-[11px]">{failureInfo.codeAr}</span>}
              </div>
              <p className="text-sm font-medium leading-relaxed text-foreground">{failureInfo.reasonAr}</p>
            </section>
          )}

          <section className="space-y-2">
            <div className="flex items-center justify-between">
              <h3 className="text-xs font-bold text-foreground">
                {isDiffComparison ? "جدول المقارنة التفصيلي (قبل ← بعد)" : "بيانات وتفاصيل العملية المسجّلة"}
              </h3>
              {businessRows.length > 0 && <span className="text-[11px] text-muted-foreground">{businessRows.length.toLocaleString("ar-IQ-u-nu-latn")} حقل</span>}
            </div>
            {businessRows.length === 0 ? (
              <div className="rounded-lg border border-dashed p-4 text-center text-xs text-muted-foreground">
                لا توجد حقول أعمال تفصيلية إضافية مسجّلة على هذه الحركة.
              </div>
            ) : (
              <div className="overflow-hidden rounded-xl border">
                <table className="w-full border-collapse text-xs">
                  <thead>
                    <tr className="border-b bg-muted/60 text-start">
                      <th className="w-1/3 px-3 py-2 text-start font-bold">الحقل</th>
                      {isDiffComparison && <th className="w-1/3 border-s px-3 py-2 text-start font-bold">القيمة السابقة</th>}
                      <th className="border-s px-3 py-2 text-start font-bold">{isDiffComparison ? "القيمة الجديدة" : "القيمة المسجّلة"}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {businessRows.map((item) => (
                      <tr key={item.key} className={cn("border-b last:border-b-0", isDiffComparison && item.changed ? "bg-primary/5" : "odd:bg-background even:bg-muted/15")}>
                        <td className="px-3 py-2 align-top font-semibold text-foreground">{item.labelAr}</td>
                        {isDiffComparison && <td className="border-s px-3 py-2 align-top text-muted-foreground [overflow-wrap:anywhere]">{item.beforeAr ?? "—"}</td>}
                        <td className={cn("border-s px-3 py-2 align-top [overflow-wrap:anywhere]", isDiffComparison && item.changed ? "font-bold text-foreground" : "text-foreground/90")}>
                          {item.afterAr ?? "—"}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          <section className="space-y-2.5 rounded-xl border bg-card p-4">
            <h3 className="text-xs font-bold text-foreground">بيانات المنفّذ والجلسة والجهاز</h3>
            <dl className="grid grid-cols-1 gap-2.5 text-xs sm:grid-cols-2">
              <div className="rounded-lg bg-muted/30 p-2.5">
                <dt className="text-[11px] text-muted-foreground">المنفّذ وصفة الهوية</dt>
                <dd className="mt-0.5 font-semibold">{actorName}</dd>
                <dd className="text-[11px] text-muted-foreground">{actorSourceRoleAr(actor.source)}</dd>
              </div>
              <div className="rounded-lg bg-muted/30 p-2.5">
                <dt className="text-[11px] text-muted-foreground">الفرع</dt>
                <dd className="mt-0.5 font-semibold">{branchAr}</dd>
              </div>
              <div className="rounded-lg bg-muted/30 p-2.5">
                <dt className="text-[11px] text-muted-foreground">النافذة المبلّغ عنها</dt>
                <dd className="mt-0.5 font-semibold">{screenAr}</dd>
                {rawScreenPath && <dd className="mt-0.5 font-mono text-[11px] text-muted-foreground"><bdi dir="ltr">{rawScreenPath}</bdi></dd>}
              </div>
              <div className="rounded-lg bg-muted/30 p-2.5">
                <dt className="text-[11px] text-muted-foreground">عنوان الشبكة والجهاز</dt>
                <dd className="mt-0.5 font-mono font-semibold"><bdi dir="ltr">{row.ipAddress ?? "غير متاح"}</bdi></dd>
                <dd className="text-[11px] text-muted-foreground">{parsedDevice ?? "بصمة المتصفح غير مسجّلة في هذا السجل"}</dd>
              </div>
            </dl>
          </section>

          <Collapsible open={techOpen} onOpenChange={setTechOpen} className="rounded-xl border bg-muted/20">
            <CollapsibleTrigger className="flex w-full items-center justify-between px-4 py-3 text-xs font-semibold text-muted-foreground hover:text-foreground">
              <span className="inline-flex items-center gap-2">
                <Terminal aria-hidden className="size-4" /> البيانات التقنية للمحقق الجنائي (المعرّفات والبصمة الخام)
              </span>
              <ChevronDown aria-hidden className={cn("size-4 transition-transform", techOpen && "rotate-180")} />
            </CollapsibleTrigger>
            <CollapsibleContent className="space-y-3 border-t px-4 py-3 text-xs">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11px] text-muted-foreground">مخصّص للمراجعة الجنائية ومطابقة سجلات الخادم</span>
                <Button type="button" size="sm" variant="outline" className="h-7 gap-1.5 text-[11px]" onClick={handleCopyTechnicalJson}>
                  <Copy aria-hidden className="size-3" /> نسخ JSON التقني
                </Button>
              </div>
              <div className="grid grid-cols-1 gap-1.5 font-mono text-[11px] sm:grid-cols-2" dir="ltr">
                <div>auditId: #{String(row.id)}</div>
                <div>action: {row.action}</div>
                <div>entity: {row.entityType}{row.entityId ? ` / ${row.entityId}` : ""}</div>
                {meta.requestId && <div>requestId: {meta.requestId}</div>}
                {meta.sessionId && <div>sessionId: {meta.sessionId}</div>}
                {rawScreenPath && <div>screenPath: {rawScreenPath}</div>}
              </div>
              {technicalRows.length > 0 && (
                <div className="space-y-1 border-t pt-2">
                  <div className="text-[11px] font-semibold text-muted-foreground">مفاتيح التتبّع التقنية:</div>
                  {technicalRows.map((tr) => (
                    <div key={tr.key} className="flex flex-wrap justify-between gap-2 text-[11px]">
                      <span className="text-muted-foreground">{tr.labelAr}:</span>
                      <bdi dir="ltr" className="font-mono">{tr.afterAr ?? tr.beforeAr ?? "—"}</bdi>
                    </div>
                  ))}
                </div>
              )}
              <pre dir="ltr" className="max-h-60 overflow-auto rounded-lg border bg-background p-2.5 font-mono text-[11px] leading-relaxed">
                {JSON.stringify({ oldValue: unwrapAuditJson(row.oldValue), newValue: unwrapAuditJson(row.newValue), operation: unwrapAuditJson(row.operation) }, null, 2)}
              </pre>
            </CollapsibleContent>
          </Collapsible>
        </div>
      </SheetContent>
    </Sheet>
  );
}
