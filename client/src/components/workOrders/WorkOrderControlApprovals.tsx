import React, { useState } from "react";
import { AlertTriangle, CheckCircle2, ExternalLink, ShieldCheck, XCircle } from "lucide-react";
import { ErrorState, LoadingState } from "@/components/PageState";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { fmtDateTime } from "@/lib/date";
import { notify } from "@/lib/notify";
import { trpc, type RouterOutputs } from "@/lib/trpc";
import { canLifecycleOperation } from "@/lib/lifecycleOperationAccess";
import type { RefundRail } from "@shared/refundRail";
import {
  ApprovalRefundRailPicker,
  useApprovalRefundChoice,
} from "@/components/workOrders/ApprovalRefundRailPicker";

export type PendingWorkOrderControl = RouterOutputs["workOrders"]["pendingControlRequests"][number];
export type WorkOrderControlDetail = RouterOutputs["workOrders"]["controlRequest"];
export type WorkOrderControlDecision = { id: number; mode: "APPROVE" | "REJECT" };

const CONTROL_TYPE_LABEL: Record<string, string> = {
  COMMERCIAL_EDIT: "تعديل بيانات تجارية",
  MATERIAL_ADJUST: "تعديل مواد الأمر",
  REOPEN_STATUS: "تراجع مرحلة أمر الشغل",
  CANCEL: "إلغاء أمر الشغل",
  REVERSE_DELIVERY: "عكس تسليم أمر الشغل",
};

export function workOrderControlTypeLabel(value: string): string {
  return CONTROL_TYPE_LABEL[value] ?? value;
}

export function formatWorkOrderControlPayload(payload: unknown): string {
  if (payload == null) return "—";
  if (typeof payload === "string") return payload;
  try {
    return JSON.stringify(payload, null, 2);
  } catch {
    return String(payload);
  }
}

type Invalidatable = { invalidate: () => Promise<unknown> | unknown };
export async function invalidateWorkOrderControlCaches(utils: {
  workOrders: {
    pendingControlRequests: Invalidatable;
    controlRequest: Invalidatable;
    list: Invalidatable;
    counts: Invalidatable;
    get: Invalidatable;
    controlPreflight: Invalidatable;
    timeline: Invalidatable;
    eventTimeline?: Invalidatable;
  };
}): Promise<void> {
  await Promise.all([
    utils.workOrders.pendingControlRequests.invalidate(),
    utils.workOrders.controlRequest.invalidate(),
    utils.workOrders.list.invalidate(),
    utils.workOrders.counts.invalidate(),
    utils.workOrders.get.invalidate(),
    utils.workOrders.controlPreflight.invalidate(),
    utils.workOrders.timeline.invalidate(),
    utils.workOrders.eventTimeline?.invalidate(),
  ]);
}

/** لا يركّب استعلامات المراجعة إطلاقاً خارج شاشة المدير/الأدمن. */
export function WorkOrderControlApprovals({
  canReview,
  currentUserId,
}: {
  canReview: boolean;
  currentUserId: number | null | undefined;
}) {
  if (!canReview) return null;
  return <SupervisorWorkOrderControlApprovals currentUserId={currentUserId} />;
}

function SupervisorWorkOrderControlApprovals({
  currentUserId,
}: {
  currentUserId: number | null | undefined;
}) {
  const me = trpc.auth.me.useQuery();
  const isOwner = me.data?.isOwner === true;
  const canApprove = canLifecycleOperation(me.data, "workOrders.approveControl", true);
  const canReject = canLifecycleOperation(me.data, "workOrders.rejectControl", true);
  const utils = trpc.useUtils();
  const queue = trpc.workOrders.pendingControlRequests.useQuery();
  const [decision, setDecision] = useState<WorkOrderControlDecision | null>(null);
  const [note, setNote] = useState("");
  const selectedId = decision?.id ?? 1;
  const detail = trpc.workOrders.controlRequest.useQuery(
    { id: selectedId },
    { enabled: decision != null },
  );

  const invalidate = () => invalidateWorkOrderControlCaches(utils);
  const approve = trpc.workOrders.approveControl.useMutation({
    onSuccess: (result) => {
      notify.ok(result.replayed ? "الطلب معتمد سابقاً" : "تم اعتماد الطلب وتطبيقه");
      setDecision(null);
      setNote("");
    },
    onError: (error) => notify.err(error),
    onSettled: () => { void invalidate(); },
  });
  const reject = trpc.workOrders.rejectControl.useMutation({
    onSuccess: (result) => {
      notify.ok(result.replayed ? "الطلب مرفوض سابقاً" : "تم رفض طلب التحكم");
      setDecision(null);
      setNote("");
    },
    onError: (error) => notify.err(error),
    onSettled: () => { void invalidate(); },
  });
  const withdraw = trpc.workOrders.withdrawControl.useMutation({
    onSuccess: (result) => {
      notify.ok(result.replayed ? "الطلب مسحوب سابقاً" : "تم سحب طلب التحكم وإلغاء تعليقه");
    },
    onError: (error) => notify.err(error),
    onSettled: () => { void invalidate(); },
  });

  const openDecision = (row: PendingWorkOrderControl, mode: WorkOrderControlDecision["mode"]) => {
    setNote("");
    setDecision({ id: Number(row.id), mode });
  };
  const closeDecision = () => {
    if (approve.isPending || reject.isPending) return;
    setDecision(null);
    setNote("");
  };

  const rows = queue.data ?? [];
  // إخفاء تلقائي عند الصفر: لا نثقل الشاشة بصندوق فارغ ما لم توجد طلبات معلقة أو حوار قرار مفتوح
  if (rows.length === 0 && !decision) {
    return null;
  }

  return (
    <>
      <WorkOrderControlApprovalsView
        rows={rows}
        currentUserId={currentUserId}
        isOwner={isOwner}
        isLoading={queue.isLoading}
        errorMessage={queue.error?.message ?? null}
        onRetry={() => { void queue.refetch(); }}
        onApprove={(row) => openDecision(row, "APPROVE")}
        onReject={(row) => openDecision(row, "REJECT")}
        onWithdraw={(row) => withdraw.mutate({ id: Number(row.id) })}
        canApprove={canApprove}
        canReject={canReject}
      />
      <WorkOrderControlDecisionDialog
        decision={decision}
        request={detail.data ?? null}
        currentUserId={currentUserId}
        isOwner={isOwner}
        note={note}
        isLoading={detail.isLoading}
        errorMessage={detail.error?.message ?? null}
        isPending={approve.isPending || reject.isPending}
        onNoteChange={setNote}
        onRetry={() => { void detail.refetch(); }}
        onClose={closeDecision}
        onSubmit={(refundOverride) => {
          if (!decision || (decision.mode === "APPROVE" ? !canApprove : !canReject)) return;
          if (decision.mode === "APPROVE") {
            // التجاوزُ يُرسَل **حين يختلف عن اقتراح الطالب وحده** — فلا يمتلئ سجلّ الأمر
            // بتجاوزاتٍ صوريّة تطابق ما طُلب أصلاً.
            approve.mutate({ id: decision.id, note: note.trim() || null, ...(refundOverride ?? {}) });
          } else {
            reject.mutate({ id: decision.id, reason: note.trim() });
          }
        }}
      />
    </>
  );
}

export function WorkOrderControlApprovalsView({
  rows,
  currentUserId,
  isOwner = false,
  isLoading,
  errorMessage,
  onRetry,
  onApprove,
  onReject,
  onWithdraw,
  canApprove = true,
  canReject = true,
}: {
  rows: PendingWorkOrderControl[];
  currentUserId: number | null | undefined;
  isOwner?: boolean;
  isLoading: boolean;
  errorMessage: string | null;
  onRetry: () => void;
  onApprove: (row: PendingWorkOrderControl) => void;
  onReject: (row: PendingWorkOrderControl) => void;
  onWithdraw?: (row: PendingWorkOrderControl) => void;
  canApprove?: boolean;
  canReject?: boolean;
}) {
  return (
    <Card className="border-[var(--sem-warn)]/40 bg-[var(--sem-warn-bg)]/20">
      <CardHeader className="pb-3">
        <CardTitle className="flex flex-wrap items-center justify-between gap-2 text-base">
          <span className="inline-flex items-center gap-2">
            <ShieldCheck aria-hidden className="size-4 text-[var(--sem-warn)]" />
            طلبات التحكم الإداري بانتظار المراجعة
          </span>
          <span className="rounded-md border bg-background px-2 py-1 text-xs font-semibold tabular-nums">
            {isLoading || errorMessage ? "—" : rows.length} معلّق
          </span>
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-3">
        <p className="text-sm text-muted-foreground">
          الطلب المعلّق لا يغيّر أمر الشغل. افحص السبب والحمولة والنسخة قبل الاعتماد؛ النظام يمنع منشئ الطلب من حسم طلبه بنفسه.
        </p>
        {isLoading && <LoadingState className="rounded-md border bg-background p-5" message="جارٍ تحميل طلبات التحكم…" />}
        {errorMessage && (
          <ErrorState
            className="rounded-md border border-destructive/40 bg-background p-5"
            message={<>تعذّر تحميل طلبات التحكم: {errorMessage}. لا يمكن افتراض عدم وجود طلبات معلّقة.</>}
            onRetry={onRetry}
          />
        )}
        {!isLoading && !errorMessage && rows.length === 0 && (
          <div role="status" className="rounded-md border bg-background p-4 text-center text-sm text-muted-foreground">
            لا توجد طلبات تحكم معلّقة في نطاقك.
          </div>
        )}
        {!isLoading && !errorMessage && rows.map((row) => (
          <WorkOrderControlApprovalRow
            key={Number(row.id)}
            row={row}
            currentUserId={currentUserId}
            isOwner={isOwner}
            onApprove={onApprove}
            onReject={onReject}
            onWithdraw={onWithdraw}
            canApprove={canApprove}
            canReject={canReject}
          />
        ))}
      </CardContent>
    </Card>
  );
}

export function WorkOrderControlApprovalRow({
  row,
  currentUserId,
  isOwner = false,
  onApprove,
  onReject,
  onWithdraw,
  canApprove = true,
  canReject = true,
}: {
  row: PendingWorkOrderControl;
  currentUserId: number | null | undefined;
  isOwner?: boolean;
  onApprove: (row: PendingWorkOrderControl) => void;
  onReject: (row: PendingWorkOrderControl) => void;
  onWithdraw?: (row: PendingWorkOrderControl) => void;
  canApprove?: boolean;
  canReject?: boolean;
}) {
  const requestId = Number(row.id);
  const workOrderId = Number(row.workOrderId);
  // الحقول الوصفية تُعاد من قائمة المراجعة عند توفر إثراء الخادم، مع fallback آمن
  // للصفوف القديمة/المخبأة كي لا تختفي هوية الأمر أو الطالب.
  const display = row as PendingWorkOrderControl & {
    orderNumber?: string | null;
    title?: string | null;
    requestedByName?: string | null;
  };
  const orderNumber = display.orderNumber?.trim() || `#${workOrderId}`;
  const requester = display.requestedByName?.trim() || `مستخدم #${Number(row.requestedBy)}`;
  const ownRequest = currentUserId != null && Number(row.requestedBy) === Number(currentUserId);
  const ownBlocked = ownRequest && !isOwner;
  return (
    <section className="rounded-md border bg-background p-4" aria-labelledby={`control-request-title-${requestId}`}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 space-y-2">
          <div className="flex flex-wrap items-center gap-2">
            <span id={`control-request-title-${requestId}`} className="font-bold">
              {workOrderControlTypeLabel(row.requestType)}
            </span>
            <span className="rounded-md bg-muted px-2 py-0.5 text-xs">طلب #{requestId}</span>
            <a href={`/work-orders/${workOrderId}`} className="inline-flex items-center gap-1 text-sm font-semibold text-primary hover:underline">
              رقم الأمر {orderNumber}
              <ExternalLink aria-hidden className="size-3.5" />
            </a>
            {display.title?.trim() && <span className="text-sm text-muted-foreground">{display.title}</span>}
          </div>
          <dl className="grid gap-x-6 gap-y-2 text-sm sm:grid-cols-2 lg:grid-cols-4">
            <div><dt className="text-xs text-muted-foreground">سبب الطلب</dt><dd className="font-medium whitespace-pre-wrap">{row.reason}</dd></div>
            <div><dt className="text-xs text-muted-foreground">الطالب</dt><dd>{requester}</dd></div>
            <div><dt className="text-xs text-muted-foreground">نسخة الأمر الأساس</dt><dd dir="ltr" className="text-end font-mono">v{Number(row.baseVersion)}</dd></div>
            <div><dt className="text-xs text-muted-foreground">تاريخ الطلب</dt><dd dir="ltr" className="text-end">{fmtDateTime(row.createdAt)}</dd></div>
          </dl>
        </div>
        <div className="flex shrink-0 flex-wrap gap-2">
          {canApprove && <Button size="sm" onClick={() => onApprove(row)} disabled={ownBlocked}>
            <CheckCircle2 aria-hidden className="size-4" /> اعتماد وتطبيق
          </Button>}
          {canReject && <Button size="sm" variant="destructive" onClick={() => onReject(row)} disabled={ownBlocked}>
            <XCircle aria-hidden className="size-4" /> رفض
          </Button>}
          {ownRequest && onWithdraw && (
            <Button size="sm" variant="outline" onClick={() => onWithdraw(row)}>
              سحب الطلب
            </Button>
          )}
        </div>
      </div>
      {ownBlocked && (
        <div role="note" className="mt-3 flex items-start gap-2 rounded-md border border-[var(--sem-warn)]/30 bg-[var(--sem-warn-bg)] p-3 text-sm font-medium text-[var(--sem-warn)]">
          <AlertTriangle aria-hidden className="mt-0.5 size-4 shrink-0" />
          هذا الطلب أنشأه حسابك؛ لا يمكنك اعتماده أو رفضه. يجب أن يحسمه مدير أو أدمن آخر.
        </div>
      )}
      <details className="mt-3 rounded-md border bg-muted/20 p-3 text-sm">
        <summary className="cursor-pointer font-semibold">الحمولة المطلوب تطبيقها</summary>
        <pre dir="ltr" className="mt-2 max-h-56 overflow-auto whitespace-pre-wrap break-words rounded bg-background p-3 text-start text-xs">
          {formatWorkOrderControlPayload(row.payload)}
        </pre>
      </details>
    </section>
  );
}

export function WorkOrderControlDecisionDialog({
  decision,
  request,
  currentUserId,
  isOwner = false,
  note,
  isLoading,
  errorMessage,
  isPending,
  onNoteChange,
  onRetry,
  onClose,
  onSubmit,
}: {
  decision: WorkOrderControlDecision | null;
  request: WorkOrderControlDetail | null;
  currentUserId: number | null | undefined;
  isOwner?: boolean;
  note: string;
  isLoading: boolean;
  errorMessage: string | null;
  isPending: boolean;
  onNoteChange: (value: string) => void;
  onRetry: () => void;
  onClose: () => void;
  onSubmit: (refundOverride?: {
    refundRail: RefundRail;
    refundShiftId: number | null;
    refundReference: string | null;
  }) => void;
}) {
  const rejecting = decision?.mode === "REJECT";
  /**
   * **الأرصدة الحيّة قبل الضغط.** حمولةُ الطلب تحمل اقتراحَ الطالب ساعةَ الطلب، وقد مضت
   * ساعات؛ فالتمهيدُ يُقرأ الآن لا من الحمولة (بلاغ المالك ٢/٩/٢٦).
   */
  const refundRequest =
    request?.requestType === "CANCEL" ||
    request?.requestType === "REVERSE_DELIVERY" ||
    request?.requestType === "COMMERCIAL_EDIT"
      ? request
      : null;
  const refundPreflight = trpc.workOrders.refundPreflight.useQuery(
    { workOrderId: Number(refundRequest?.workOrderId ?? 0), operation: refundRequest?.requestType === "REVERSE_DELIVERY" ? "REVERSE_DELIVERY" : "CANCEL" },
    { enabled: refundRequest != null && decision?.mode === "APPROVE", staleTime: 0 },
  );
  const requestedPayload = (refundRequest?.payload ?? null) as
    | { refundRail?: RefundRail | null; refundShiftId?: number | null; refundReference?: string | null }
    | null;
  const refundChoice = useApprovalRefundChoice({
    open: refundRequest != null && decision?.mode === "APPROVE",
    preflight: refundPreflight.data ?? null,
    requestedRail: requestedPayload?.refundRail ?? null,
    requestedShiftId: requestedPayload?.refundShiftId ?? null,
    // مرجعُ البطاقة يمرّ كاملاً — إسقاطُه كان يمنع اعتمادَ الطلب كما قُدِّم (مراجعة Codex P2).
    requestedReference: requestedPayload?.refundReference ?? null,
  });
  const ownRequest = !isOwner && request != null
    && currentUserId != null
    && Number(request.requestedBy) === Number(currentUserId);
  const trimmed = note.trim();
  const invalidNote = note.length > 500 || (rejecting && trimmed.length < 3);

  return (
    <Dialog open={decision != null} onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent className="sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>{rejecting ? "رفض طلب التحكم" : "اعتماد طلب التحكم وتطبيقه"}</DialogTitle>
          <DialogDescription>
            {rejecting
              ? "اكتب سبباً واضحاً للرفض؛ سيُحفظ في سجل أمر الشغل."
              : "راجع الحمولة والنسخة. الاعتماد يطبّق التغيير على أمر الشغل فوراً إذا بقيت النسخة مطابقة."}
          </DialogDescription>
        </DialogHeader>

        {isLoading ? (
          <LoadingState className="p-6" message="جارٍ تحميل النسخة الحالية من الطلب…" />
        ) : errorMessage ? (
          <ErrorState
            className="p-6"
            message={<>تعذّر تحميل تفاصيل طلب التحكم: {errorMessage}. أُوقف القرار حتى نجاح التحميل.</>}
            onRetry={onRetry}
          />
        ) : request ? (
          <div className="space-y-4">
            <div className="rounded-md border bg-muted/20 p-3 text-sm">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-bold">{workOrderControlTypeLabel(request.requestType)}</span>
                <a href={`/work-orders/${Number(request.workOrderId)}`} className="font-semibold text-primary hover:underline">
                  رقم الأمر #{Number(request.workOrderId)}
                </a>
              </div>
              <dl className="mt-3 grid gap-2 sm:grid-cols-3">
                <div><dt className="text-xs text-muted-foreground">السبب</dt><dd>{request.reason}</dd></div>
                <div>
                  <dt className="text-xs text-muted-foreground">الطالب</dt>
                  <dd>
                    {(request as PendingWorkOrderControl & { requestedByName?: string | null }).requestedByName?.trim() ||
                      `مستخدم #${Number(request.requestedBy)}`}
                  </dd>
                </div>
                <div><dt className="text-xs text-muted-foreground">النسخة</dt><dd dir="ltr" className="text-end font-mono">v{Number(request.baseVersion)}</dd></div>
              </dl>
              <pre dir="ltr" className="mt-3 max-h-52 overflow-auto whitespace-pre-wrap break-words rounded border bg-background p-3 text-start text-xs">
                {formatWorkOrderControlPayload(request.payload)}
              </pre>
            </div>

            {ownRequest && (
              <div role="alert" className="flex items-start gap-2 rounded-md border border-[var(--sem-warn)]/40 bg-[var(--sem-warn-bg)] p-3 text-sm font-medium text-[var(--sem-warn)]">
                <AlertTriangle aria-hidden className="mt-0.5 size-4 shrink-0" />
                أُوقف القرار: هذا الطلب أنشأه حسابك، ويلزم مراجع آخر.
              </div>
            )}

            {!rejecting && refundRequest && (
              (refundPreflight.isLoading || refundPreflight.isFetching) ? (
                <p className="rounded-md border p-3 text-sm text-muted-foreground">
                  جارٍ قراءة الأرصدة الحيّة…
                </p>
              ) : refundPreflight.isError ? (
                <div role="alert" className="rounded-md border border-destructive/40 bg-destructive/5 p-3 text-sm text-destructive">
                  تعذّر قراءة أرصدة الردّ؛ أُوقف الاعتماد حتى نجاح القراءة.
                  <Button type="button" variant="outline" size="sm" className="mt-2" onClick={() => void refundPreflight.refetch()}>
                    إعادة المحاولة
                  </Button>
                </div>
              ) : (
                <ApprovalRefundRailPicker preflight={refundPreflight.data ?? null} choice={refundChoice} workOrderId={Number(refundRequest?.workOrderId ?? 0)} operation={refundRequest?.requestType === "REVERSE_DELIVERY" ? "WORKORDER_REVERSE_DELIVERY" : "WORKORDER_CANCEL"} />
              )
            )}

            <div className="space-y-2">
              <Label htmlFor="work-order-control-review-note">
                {rejecting ? "سبب الرفض (مطلوب)" : "ملاحظة الاعتماد (اختيارية)"}
              </Label>
              <Textarea
                id="work-order-control-review-note"
                value={note}
                maxLength={500}
                rows={4}
                aria-invalid={invalidNote}
                placeholder={rejecting ? "مثال: الحمولة لا تطابق المستند المرفق…" : "ملاحظة تدقيقية مختصرة…"}
                onChange={(event) => onNoteChange(event.target.value)}
              />
              <p className={invalidNote ? "text-xs text-destructive" : "text-xs text-muted-foreground"}>
                {rejecting && trimmed.length < 3
                  ? "سبب الرفض مطلوب وبحد أدنى 3 محارف."
                  : `${note.length}/500 محرف`}
              </p>
            </div>
          </div>
        ) : null}

        <DialogFooter>
          {!rejecting && refundChoice.blockReason && (
            <span className="text-2xs font-bold text-[var(--sem-warn)] sm:me-auto">{refundChoice.blockReason}</span>
          )}
          <Button variant="outline" onClick={onClose} disabled={isPending}>تراجع</Button>
          <Button
            variant={rejecting ? "destructive" : "default"}
            disabled={
              !request || !!errorMessage || isLoading || isPending || ownRequest || invalidNote
              // ⚠️ `isFetching` لا `isLoading` وحده (مراجعة Codex P2): مع بياناتٍ مخبّأة
              // و`staleTime: 0` تبدأ إعادةُ جلبٍ في الخلفية و`isLoading === false` — فيبقى
              // الزرُّ مفعَّلاً على **أرصدةٍ قديمة**، وهو عينُ ما بُني هذا الحوار ليمنعه.
              || (!rejecting && refundRequest != null && (refundPreflight.isLoading || refundPreflight.isFetching || refundPreflight.isError))
              || (!rejecting && refundChoice.blockReason != null)
            }
            onClick={() => onSubmit(refundChoice.changed
              ? { refundRail: refundChoice.rail, refundShiftId: refundChoice.shiftId ?? null, refundReference: refundChoice.reference.trim() || null }
              : undefined)}
          >
            {isPending
              ? "جارٍ تثبيت القرار…"
              : rejecting ? "تأكيد الرفض" : "اعتماد وتطبيق الآن"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
