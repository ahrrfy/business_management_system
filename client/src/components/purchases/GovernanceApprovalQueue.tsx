import { useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  FileCheck2,
  RotateCcw,
  Undo2,
  XCircle,
} from "lucide-react";
import { ACTION_LABELS } from "@shared/actionLabels";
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
import { SubmitButton } from "@/components/ui/SubmitButton";
import { Textarea } from "@/components/ui/textarea";
import { fmtDateTime } from "@/lib/date";
import {
  canReviewGovernanceRequest,
  newGovernanceKey,
} from "./purchaseGovernanceUiPolicy";
import { GovernanceRequestNotice } from "./GovernanceRequestNotice";

export type GovernanceQueueRow = {
  id: number;
  requestedBy: number | string;
  requestedByName?: string | null;
  requestedAt: Date | string;
  title: string;
  reference: string;
  reason: string;
  amount?: string | null;
  evidence?: string | null;
  details?: Array<{ label: string; value: React.ReactNode }>;
};

type Decision = {
  row: GovernanceQueueRow;
  action: "APPROVE" | "REJECT" | "WITHDRAW";
} | null;

export function GovernanceApprovalQueue({
  title,
  scope,
  rows,
  currentUserId,
  isOwner,
  loading,
  fetching,
  error,
  pending,
  withdrawPending = false,
  reviewAllowed = true,
  reviewBlockedReason,
  onRetry,
  onDecide,
  onWithdraw,
}: {
  title: string;
  scope: string;
  rows: GovernanceQueueRow[];
  currentUserId: number | null | undefined;
  /** ⭐ قرار المالك (٣/٩/٢٦): لا اعتماد ثانٍ بعد المالك — مالكٌ نشط يقرّر طلبه بنفسه. */
  isOwner?: boolean;
  loading: boolean;
  fetching?: boolean;
  error?: unknown;
  pending: boolean;
  withdrawPending?: boolean;
  reviewAllowed?: boolean;
  reviewBlockedReason?: string;
  onRetry: () => void;
  onDecide: (input: {
    requestId: number;
    action: "APPROVE" | "REJECT";
    reviewReason: string;
    decisionKey: string;
  }) => Promise<unknown>;
  onWithdraw?: (input: {
    requestId: number;
    reason?: string;
  }) => Promise<unknown>;
}) {
  const [decision, setDecision] = useState<Decision>(null);
  const [reviewReason, setReviewReason] = useState("");
  const busy = pending || withdrawPending;

  function close() {
    if (busy) return;
    setDecision(null);
    setReviewReason("");
  }

  async function submit() {
    if (!decision) return;
    if (decision.action === "WITHDRAW") {
      if (!onWithdraw) return;
      try {
        await onWithdraw({
          requestId: decision.row.id,
          reason: reviewReason.trim() || undefined,
        });
        setDecision(null);
        setReviewReason("");
      } catch {
        // مالك الاستدعاء يعرض خطأ الخادم؛ نبقي الحوار مفتوحاً للتصحيح وإعادة المحاولة.
      }
      return;
    }
    if (reviewReason.trim().length < 3) return;
    try {
      await onDecide({
        requestId: decision.row.id,
        action: decision.action,
        reviewReason: reviewReason.trim(),
        decisionKey: newGovernanceKey(
          `${scope}-${decision.row.id}-${decision.action.toLowerCase()}`,
        ),
      });
      setDecision(null);
      setReviewReason("");
    } catch {
      // مالك الاستدعاء يعرض خطأ الخادم؛ نبقي الحوار مفتوحاً للتصحيح وإعادة المحاولة.
    }
  }

  return (
    <>
      <Card>
        <CardHeader className="pb-2">
          <CardTitle className="flex flex-wrap items-center justify-between gap-2 text-sm font-bold">
            <span className="inline-flex items-center gap-2">
              <FileCheck2 aria-hidden className="size-4" />
              {title}
            </span>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={fetching}
              onClick={onRetry}
            >
              <RotateCcw aria-hidden className="size-4" />
              {ACTION_LABELS.refresh}
            </Button>
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-2">
          <GovernanceRequestNotice />
          {loading ? <LoadingState /> : null}
          {error ? (
            <ErrorState
              message="تعذّر تحميل قائمة الاعتماد. لا تُعامل القائمة كأنها فارغة."
              onRetry={onRetry}
            />
          ) : null}
          {!loading && !error && rows.length === 0 ? (
            <div
              role="status"
              className="rounded-md border bg-muted/20 p-4 text-center text-sm text-muted-foreground"
            >
              لا توجد طلبات معلّقة في نطاقك.
            </div>
          ) : null}
          {!loading && !error
            ? rows.map((row) => {
                const canReview =
                  reviewAllowed &&
                  (isOwner === true ||
                    canReviewGovernanceRequest(currentUserId, row.requestedBy));
                const isOwnRequest =
                  currentUserId != null &&
                  Number(row.requestedBy) === Number(currentUserId);
                const canWithdraw = Boolean(onWithdraw) && isOwnRequest;
                return (
                  <section
                    key={row.id}
                    className="space-y-2 rounded-md border bg-background p-3"
                  >
                    <div className="flex flex-wrap items-start justify-between gap-2.5">
                      <div className="min-w-0 space-y-1.5">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-bold text-sm">{row.title}</span>
                          <span className="rounded bg-muted px-2 py-0.5 text-xs">
                            طلب #{row.id}
                          </span>
                          <bdi dir="ltr" className="font-mono text-xs">
                            {row.reference}
                          </bdi>
                        </div>
                        <dl className="grid gap-1.5 text-xs sm:grid-cols-2 xl:grid-cols-4">
                          <div>
                            <dt className="text-xs text-muted-foreground">
                              سبب الطلب
                            </dt>
                            <dd>{row.reason}</dd>
                          </div>
                          <div>
                            <dt className="text-xs text-muted-foreground">
                              طالب الإجراء
                            </dt>
                            <dd>
                              {row.requestedByName?.trim() ||
                                `مستخدم #${Number(row.requestedBy)}`}
                            </dd>
                          </div>
                          <div>
                            <dt className="text-xs text-muted-foreground">
                              وقت الطلب
                            </dt>
                            <dd dir="ltr" className="text-end">
                              {fmtDateTime(row.requestedAt)}
                            </dd>
                          </div>
                          {row.amount ? (
                            <div>
                              <dt className="text-xs text-muted-foreground">
                                المبلغ
                              </dt>
                              <dd dir="ltr" className="font-semibold">
                                {row.amount}
                              </dd>
                            </div>
                          ) : null}
                          {row.evidence ? (
                            <div>
                              <dt className="text-xs text-muted-foreground">
                                مرجع الدليل
                              </dt>
                              <dd className="break-all">{row.evidence}</dd>
                            </div>
                          ) : null}
                          {(row.details ?? []).map((detail) => (
                            <div key={detail.label}>
                              <dt className="text-xs text-muted-foreground">
                                {detail.label}
                              </dt>
                              <dd>{detail.value}</dd>
                            </div>
                          ))}
                        </dl>
                      </div>
                      <div className="flex flex-wrap gap-1.5">
                        {canWithdraw ? (
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            disabled={busy}
                            onClick={() => {
                              setReviewReason("");
                              setDecision({ row, action: "WITHDRAW" });
                            }}
                          >
                            <Undo2 aria-hidden className="size-4" />
                            سحب طلبي
                          </Button>
                        ) : null}
                        <Button
                          type="button"
                          size="sm"
                          disabled={!canReview || busy}
                          onClick={() => {
                            setReviewReason("");
                            setDecision({ row, action: "APPROVE" });
                          }}
                        >
                          <CheckCircle2 aria-hidden className="size-4" />
                          {ACTION_LABELS.approve}
                        </Button>
                        <Button
                          type="button"
                          size="sm"
                          variant="destructive"
                          disabled={!canReview || busy}
                          onClick={() => {
                            setReviewReason("");
                            setDecision({ row, action: "REJECT" });
                          }}
                        >
                          <XCircle aria-hidden className="size-4" />
                          {ACTION_LABELS.reject}
                        </Button>
                      </div>
                    </div>
                    {!canReview ? (
                      <div
                        role="note"
                        className="flex items-start gap-2 rounded-md border bg-muted/30 p-2 text-xs"
                      >
                        <AlertTriangle
                          aria-hidden
                          className="mt-0.5 size-4 shrink-0"
                        />
                        {!reviewAllowed && reviewBlockedReason
                          ? reviewBlockedReason
                          : currentUserId == null
                          ? "اوقف القرار حتى يكتمل تحميل هوية المستخدم."
                          : canWithdraw
                          ? "لا يستطيع طالب الاجراء اعتماد طلبه. يمكنك سحب طلبك بزر «سحب طلبي» او انتظار مستخدم مستقل."
                          : "لا يستطيع طالب الاجراء اعتماد طلبه. يلزم مستخدم مستقل، والخادم هو الحكم النهائي."}
                      </div>
                    ) : null}
                  </section>
                );
              })
            : null}
        </CardContent>
      </Card>

      <Dialog open={decision != null} onOpenChange={(open) => !open && close()}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              {decision?.action === "APPROVE"
                ? "اعتماد الطلب وتطبيقه"
                : decision?.action === "WITHDRAW"
                  ? "سحب الطلب المعلّق"
                  : "رفض الطلب"}
            </DialogTitle>
            <DialogDescription>
              {decision?.action === "WITHDRAW"
                ? "سحب طلبك يلغيه فوراً دون أثر مالي ويحرر المستندات المحجوزة."
                : "القرار يُثبت باسم حسابك. يعيد الخادم فحص النسخة والأرصدة والكميات قبل أي أثر."}
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-2">
            <Label htmlFor={`${scope}-review-reason`}>
              {decision?.action === "WITHDRAW" ? "سبب السحب (اختياري)" : "سبب القرار"}
            </Label>
            <Textarea
              id={`${scope}-review-reason`}
              value={reviewReason}
              rows={4}
              maxLength={500}
              onChange={(event) => setReviewReason(event.target.value)}
              placeholder={
                decision?.action === "WITHDRAW"
                  ? "اكتب سبب سحب الطلب ان رغبت"
                  : "اكتب نتيجة مراجعة المستند والدليل والمبالغ"
              }
            />
            {decision?.action !== "WITHDRAW" ? (
              <p className="text-xs text-muted-foreground">مطلوب: 3–500 محرف.</p>
            ) : null}
          </div>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              disabled={busy}
              onClick={close}
            >
              تراجع
            </Button>
            <SubmitButton
              type="button"
              pending={busy}
              pendingText={ACTION_LABELS.processing}
              variant={
                decision?.action === "APPROVE"
                  ? "default"
                  : decision?.action === "WITHDRAW"
                    ? "secondary"
                    : "destructive"
              }
              disabled={
                decision?.action !== "WITHDRAW" && reviewReason.trim().length < 3
              }
              onClick={() => void submit()}
            >
              {decision?.action === "APPROVE"
                ? "اعتماد وتطبيق"
                : decision?.action === "WITHDRAW"
                  ? "تأكيد السحب"
                  : "تأكيد الرفض"}
            </SubmitButton>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
