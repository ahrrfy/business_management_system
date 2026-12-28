import { paymentMethodCompact, paymentMethodProse } from "@shared/terms";
import React, { useState } from "react";
import { AlertTriangle, CheckCircle2, ExternalLink } from "lucide-react";
import { AppSelect } from "@/components/ui/AppSelect";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { confirm } from "@/lib/confirm";
import { fmtDateTime } from "@/lib/date";
import { fmtAr } from "@/lib/money";
import { notify } from "@/lib/notify";
import { trpc, type RouterOutputs } from "@/lib/trpc";
import {
  normalizedRefundReference,
  refundApprovalResult,
  refundReferenceError,
} from "@/lib/workOrderRefundPolicy";

export type PendingWorkOrderRefund = RouterOutputs["workOrders"]["pendingCancellationRefunds"][number];



export type WorkOrderRefundApprovalPayload = {
  receiptId: number;
  confirmationReference: string;
  mode?: "EXTERNAL_CONFIRM" | "REJECT" | "ALTERNATIVE_CASH" | "DISMISS";
  alternativeBucket?: "TREASURY" | "DRAWER";
  refundShiftId?: number | null;
  reason?: string;
};

export type OpenReceptionShiftOption = {
  shiftId: number;
  branchId: number;
  userName?: string | null;
  shiftType?: string | null;
};

type ApprovalResult = {
  receiptId: number;
  replayed: boolean;
};

export function buildWorkOrderRefundApprovalPayload(
  receiptId: number,
  reference: string,
): WorkOrderRefundApprovalPayload {
  const error = refundReferenceError(reference);
  if (error) throw new Error(error);
  return { receiptId, confirmationReference: normalizedRefundReference(reference) };
}

export async function invalidateWorkOrderRefundCaches(utils: {
  workOrders: {
    pendingCancellationRefunds: { invalidate: () => Promise<unknown> | unknown };
    cancellationRefundStatus: { invalidate: () => Promise<unknown> | unknown };
  };
}): Promise<void> {
  await Promise.all([
    utils.workOrders.pendingCancellationRefunds.invalidate(),
    utils.workOrders.cancellationRefundStatus.invalidate(),
  ]);
}

/**
 * بوابة العرض نفسها: غير المالك لا يركّب استعلام ownerProcedure أصلاً.
 * ⭐ قرار المالك (٣/٩/٢٦): لا اعتماد ثانٍ بعد المالك — كل مُشاهدي هذه الشاشة مالكون أصلاً
 * (ownerProcedure)، فلا معنى لتعطيل زرّ الاعتماد لأنّ المالك أنشأ طلبه بنفسه.
 */
export function WorkOrderRefundApprovals({ isOwner }: { isOwner: boolean }) {
  if (!isOwner) return null;
  return <OwnerWorkOrderRefundApprovals />;
}

function OwnerWorkOrderRefundApprovals() {
  const utils = trpc.useUtils();
  const queue = trpc.workOrders.pendingCancellationRefunds.useQuery();
  const openShiftsQ = trpc.treasury.getOpenShifts.useQuery(undefined, {
    staleTime: 10_000,
  });
  const [lastResult, setLastResult] = useState<ApprovalResult | null>(null);
  const approve = trpc.workOrders.approveCancellationRefund.useMutation({
    onSuccess: async (result, vars) => {
      setLastResult({ receiptId: Number(result.receiptId), replayed: result.replayed });
      if (vars.mode === "DISMISS") {
        notify.ok("تم إغلاق طلب الرد بلا صرف", "أُزيل الطلب من القائمة وحُفظ السبب في سجل التدقيق.");
      } else if (vars.mode === "REJECT") {
        notify.ok("سجل رفض التحويل الخارجي", "بامكانك الان تسوية ذمة الزبون بمسار بديل من الخزينة او الدرج.");
      } else if (vars.mode === "ALTERNATIVE_CASH") {
        notify.ok("تمت التسوية النقدية البديلة", "صرف المبلغ بمسار بديل واغلقت ذمة الزبون على الامر الملغى.");
      } else {
        notify.ok(result.replayed ? "الطلب معتمد سابقا" : "تم اعتماد رد العربون", refundApprovalResult(result.replayed));
      }
      await invalidateWorkOrderRefundCaches(utils);
    },
    onError: (error) => notify.err(error),
  });

  const rows = queue.data ?? [];
  // إخفاء تلقائي عند الصفر: لا نثقل الشاشة بصندوق فارغ ما لم توجد طلبات معلقة أو نتيجة حديثة
  if (rows.length === 0 && !lastResult) {
    return null;
  }

  const openReceptionShifts: OpenReceptionShiftOption[] = (openShiftsQ.data ?? [])
    .filter((sh) => sh.shiftType === "RECEPTION")
    .map((sh) => ({
      shiftId: Number(sh.shiftId),
      branchId: Number(sh.branchId),
      userName: sh.userName ?? null,
      shiftType: sh.shiftType ?? null,
    }));

  return (
    <WorkOrderRefundApprovalsView
      rows={rows}
      openReceptionShifts={openReceptionShifts}
      isLoading={queue.isLoading}
      errorMessage={queue.error?.message ?? null}
      lastResult={lastResult}
      pendingReceiptId={approve.isPending ? Number(approve.variables?.receiptId) : null}
      onApprove={(payload) => approve.mutate(payload)}
    />
  );
}

export function WorkOrderRefundApprovalsView({
  rows,
  openReceptionShifts = [],
  isLoading,
  errorMessage,
  lastResult,
  pendingReceiptId,
  onApprove,
}: {
  rows: PendingWorkOrderRefund[];
  openReceptionShifts?: OpenReceptionShiftOption[];
  isLoading: boolean;
  errorMessage: string | null;
  lastResult: ApprovalResult | null;
  pendingReceiptId: number | null;
  onApprove: (payload: WorkOrderRefundApprovalPayload) => void;
}) {
  const [references, setReferences] = useState<Record<number, string>>({});
  const [reasons, setReasons] = useState<Record<number, string>>({});
  const [selectedShiftIds, setSelectedShiftIds] = useState<Record<number, string>>({});

  async function dismissRequest(row: PendingWorkOrderRefund, reason: string) {
    const trimmed = reason.trim();
    if (trimmed.length < 3) {
      notify.warn("سبب الإغلاق مطلوب", "اكتب سبب إغلاق طلب الرد بلا صرف (3 محارف على الأقل).");
      return;
    }
    const ok = await confirm({
      variant: "warning",
      title: "إغلاق طلب الرد بلا صرف",
      description: `سيُغلق طلب الرد رقم #${row.receiptId} بقيمة ${fmtAr(row.amount)} د.ع دون صرف نقدي أو خارجي، ويبقى العربون الأصلي كما هو.`,
      confirmText: "تأكيد الإغلاق بلا صرف",
      cancelText: "تراجع",
    });
    if (!ok) return;
    onApprove({
      receiptId: Number(row.receiptId),
      confirmationReference: "",
      mode: "DISMISS",
      reason: trimmed,
    });
  }

  async function rejectExternal(row: PendingWorkOrderRefund, reason: string) {
    const trimmed = reason.trim();
    if (trimmed.length < 3) {
      notify.warn("سبب الرفض مطلوب", "اكتب سبب تعذر التحويل الخارجي (3 محارف على الاقل).");
      return;
    }
    const ok = await confirm({
      variant: "warning",
      title: "تسجيل تعذر الرد على الوسيلة الاصلية",
      description: `سيبقى مبلغ ${fmtAr(row.amount)} د.ع مستحقا للعميل مع اتاحة صرفه فورا من الخزينة الادارية او درج الاستقبال.`,
      confirmText: "تسجيل التعذر واتاحة البديل",
      cancelText: "تراجع",
    });
    if (!ok) return;
    onApprove({
      receiptId: Number(row.receiptId),
      confirmationReference: "",
      mode: "REJECT",
      reason: trimmed,
    });
  }

  async function settleAlternative(
    row: PendingWorkOrderRefund,
    bucket: "TREASURY" | "DRAWER",
    reason: string,
    refundShiftId?: number | null,
  ) {
    const receiptId = Number(row.receiptId);
    const rowBranchId =
      row.branchId != null && Number.isFinite(Number(row.branchId))
        ? Number(row.branchId)
        : null;
    const branchShifts =
      rowBranchId == null
        ? []
        : openReceptionShifts.filter((sh) => Number(sh.branchId) === rowBranchId);
    const resolvedShiftId =
      bucket === "DRAWER"
        ? (refundShiftId ??
            (selectedShiftIds[receiptId]
              ? Number(selectedShiftIds[receiptId])
              : branchShifts.length === 1
                ? branchShifts[0]!.shiftId
                : null))
        : null;
    if (bucket === "DRAWER" && branchShifts.length > 1 && resolvedShiftId == null) {
      notify.warn("اختر وردية الاستقبال أولاً", "توجد أكثر من وردية استقبال مفتوحة في الفرع؛ اختر الدرج الذي سيُصرف منه المبلغ.");
      return;
    }
    const label = bucket === "TREASURY" ? "الخزينة الادارية" : resolvedShiftId ? `درج الاستقبال (وردية #${resolvedShiftId})` : "درج الاستقبال";
    const ok = await confirm({
      variant: "danger",
      title: `تأكيد التسوية البديلة من ${label}`,
      description: `سيصرف مبلغ ${fmtAr(row.amount)} د.ع نقدا من ${label} بديلا عن الرد غير النقدي المتعذر وتغلق ذمة العميل بقيد PAYMENT_OUT نظامي.`,
      confirmText: `تنفيذ الصرف من ${label}`,
      cancelText: "تراجع",
    });
    if (!ok) return;
    onApprove({
      receiptId,
      confirmationReference: "",
      mode: "ALTERNATIVE_CASH",
      alternativeBucket: bucket,
      ...(bucket === "DRAWER" && resolvedShiftId != null ? { refundShiftId: resolvedShiftId } : {}),
      reason: reason.trim() || "تعذر الاسترداد على الوسيلة الاصلية",
    });
  }

  async function submit(row: PendingWorkOrderRefund, reference: string) {
    const error = refundReferenceError(reference);
    if (error) {
      notify.warn("مرجع التنفيذ غير مكتمل", error);
      return;
    }
    const approved = await confirm({
      variant: "danger",
      title: "تأكيد تنفيذ رد العربون خارج النظام",
      description: `هل نُفّذ فعلياً رد ${fmtAr(row.amount)} د.ع بطريقة ${row.paymentMethod ? paymentMethodProse(row.paymentMethod) : "غير محددة"} إلى ${row.customerName ?? `العميل #${row.customerId ?? "—"}`}؟ الاعتماد يثبت إيصال الصرف وقيد PAYMENT_OUT ولا يعني مجرد الموافقة الإدارية.`,
      confirmText: "نعم، نُفّذ الرد واعتمده",
      cancelText: "تراجع",
      requireText: "نُفّذ",
    });
    if (!approved) return;
    onApprove(buildWorkOrderRefundApprovalPayload(Number(row.receiptId), reference));
  }

  return (
    <Card className="border-[var(--sem-warn)]/40 bg-[var(--sem-warn-bg)]/30">
      <CardHeader className="pb-3">
        <CardTitle className="flex flex-wrap items-center justify-between gap-2 text-base">
          <span className="inline-flex items-center gap-2">
            <AlertTriangle aria-hidden className="size-4 text-[var(--sem-warn)]" />
            طلبات رد عربون غير نقدية بانتظار التنفيذ والاعتماد
          </span>
          <span className="rounded-md border bg-background px-2 py-1 text-xs font-semibold tabular-nums">
            {rows.length} معلّق
          </span>
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-3">
        <p className="text-sm text-muted-foreground">
          لا تعتمد الطلب قبل تنفيذ التحويل أو الدفع الخارجي فعلياً. الطلب المعلّق بلا أثر نقدي أو قيد دفع حتى الاعتماد.
        </p>

        {lastResult && (
          <div role="status" className="flex items-start gap-2 rounded-md border border-[var(--sem-pos)]/30 bg-[var(--sem-pos-bg)] p-3 text-sm">
            <CheckCircle2 aria-hidden className="mt-0.5 size-4 shrink-0 text-[var(--sem-pos)]" />
            <div>
              <div className="font-semibold">نتيجة الطلب #{lastResult.receiptId}</div>
              <div className="text-muted-foreground">{refundApprovalResult(lastResult.replayed)}</div>
            </div>
          </div>
        )}

        {isLoading && <div className="rounded-md border bg-background p-4 text-center text-sm text-muted-foreground">جارٍ تحميل طلبات الرد…</div>}
        {errorMessage && <div className="rounded-md border border-destructive/40 bg-destructive/5 p-3 text-sm text-destructive">تعذّر تحميل طلبات الرد: {errorMessage}</div>}
        {!isLoading && !errorMessage && rows.length === 0 && (
          <div className="rounded-md border bg-background p-4 text-center text-sm text-muted-foreground">لا توجد طلبات رد عربون غير نقدية معلّقة.</div>
        )}

        {rows.map((row) => {
          const receiptId = Number(row.receiptId);
          const rowBranchId =
            row.branchId != null && Number.isFinite(Number(row.branchId))
              ? Number(row.branchId)
              : null;
          const branchShifts =
            rowBranchId == null
              ? []
              : openReceptionShifts.filter((sh) => Number(sh.branchId) === rowBranchId);
          return (
            <WorkOrderRefundApprovalRow
              key={receiptId}
              row={row}
              branchReceptionShifts={branchShifts}
              selectedShiftId={selectedShiftIds[receiptId] ?? (branchShifts.length === 1 ? String(branchShifts[0]!.shiftId) : "")}
              onShiftChange={(val) => setSelectedShiftIds((cur) => ({ ...cur, [receiptId]: val }))}
              reference={references[receiptId] ?? ""}
              reason={reasons[receiptId] ?? ""}
              isPending={pendingReceiptId === receiptId}
              anyApprovalPending={pendingReceiptId != null}
              onReferenceChange={(value) => setReferences((current) => ({ ...current, [receiptId]: value }))}
              onReasonChange={(value) => setReasons((current) => ({ ...current, [receiptId]: value }))}
              onSubmit={submit}
              onReject={rejectExternal}
              onDismiss={dismissRequest}
              onAlternativeSettle={settleAlternative}
            />
          );
        })}
      </CardContent>
    </Card>
  );
}

export function WorkOrderRefundApprovalRow({
  row,
  branchReceptionShifts = [],
  selectedShiftId = "",
  onShiftChange,
  reference,
  reason = "",
  isPending,
  anyApprovalPending,
  onReferenceChange,
  onReasonChange,
  onSubmit,
  onReject,
  onDismiss,
  onAlternativeSettle,
}: {
  row: PendingWorkOrderRefund;
  branchReceptionShifts?: OpenReceptionShiftOption[];
  selectedShiftId?: string;
  onShiftChange?: (value: string) => void;
  reference: string;
  reason?: string;
  isPending: boolean;
  anyApprovalPending: boolean;
  onReferenceChange: (value: string) => void;
  onReasonChange?: (value: string) => void;
  onSubmit: (row: PendingWorkOrderRefund, reference: string) => void | Promise<void>;
  onReject?: (row: PendingWorkOrderRefund, reason: string) => void | Promise<void>;
  onDismiss?: (row: PendingWorkOrderRefund, reason: string) => void | Promise<void>;
  onAlternativeSettle?: (
    row: PendingWorkOrderRefund,
    bucket: "TREASURY" | "DRAWER",
    reason: string,
    refundShiftId?: number | null,
  ) => void | Promise<void>;
}) {
  const receiptId = Number(row.receiptId);
  const isRejected = row.approvalStatus === "REJECTED" || row.status === "FAILED";
  const canDismiss = Boolean((row as { canDismiss?: boolean }).canDismiss);
  const referenceError = reference.length > 0 ? refundReferenceError(reference) : null;
  return (
    <section className="rounded-md border bg-background p-4" aria-labelledby={`refund-title-${receiptId}`}>
      <div className="grid gap-3 lg:grid-cols-[minmax(0,1fr)_minmax(260px,0.7fr)]">
        <div className="space-y-2 text-sm">
          <div className="flex flex-wrap items-center gap-2">
            {row.workOrderId != null ? (
              <a id={`refund-title-${receiptId}`} href={`/work-orders/${row.workOrderId}`} className="font-bold text-primary hover:underline">
                أمر الشغل {row.orderNumber ?? `#${row.workOrderId}`}
              </a>
            ) : (
              <span id={`refund-title-${receiptId}`} className="font-bold text-primary">
                عربون مسوّدة {row.orderNumber ?? `#${receiptId}`}
              </span>
            )}
            {row.workOrderId != null && <ExternalLink aria-hidden className="size-3.5 text-muted-foreground" />}
            <span className="rounded-md bg-muted px-2 py-0.5 text-xs">طلب صرف #{receiptId}</span>
          </div>
          <dl className="grid grid-cols-2 gap-x-5 gap-y-2 sm:grid-cols-3">
            <div><dt className="text-xs text-muted-foreground">المبلغ</dt><dd dir="ltr" className="font-bold tabular-nums text-end">{fmtAr(row.amount)} د.ع</dd></div>
            <div><dt className="text-xs text-muted-foreground">طريقة الرد</dt><dd className="font-medium">{paymentMethodCompact(row.paymentMethod)}</dd></div>
            <div><dt className="text-xs text-muted-foreground">الطرف</dt><dd className="font-medium">{row.customerName ?? `عميل #${row.customerId ?? "—"}`}</dd></div>
            <div><dt className="text-xs text-muted-foreground">أنشأ الطلب</dt><dd>{row.creatorName ?? `مستخدم #${row.createdBy ?? "—"}`}</dd></div>
            <div><dt className="text-xs text-muted-foreground">وقت الطلب</dt><dd dir="ltr" className="text-end">{fmtDateTime(row.createdAt)}</dd></div>
            <div><dt className="text-xs text-muted-foreground">الحالة</dt><dd className={isRejected ? "font-semibold text-destructive" : "font-semibold text-[var(--sem-warn)]"}>{isRejected ? "رفض خارجيا — بانتظار تسوية بديلة" : "بانتظار اعتماد المالك"}</dd></div>
          </dl>
        </div>

        <div className="space-y-2 border-t pt-3 lg:border-s lg:border-t-0 lg:ps-4 lg:pt-0">
          <Label htmlFor={`refund-reference-${receiptId}`}>مرجع تنفيذ الاسترداد الخارجي</Label>
          <Input
            id={`refund-reference-${receiptId}`}
            dir="ltr"
            value={reference}
            maxLength={100}
            placeholder="رقم التحويل أو إشعار الدفع"
            aria-invalid={referenceError != null}
            aria-describedby={`refund-help-${receiptId}`}
            onChange={(event) => onReferenceChange(event.target.value)}
          />
          <p id={`refund-help-${receiptId}`} className={referenceError ? "text-xs text-destructive" : "text-xs text-muted-foreground"}>
            {referenceError ?? "مرجع فريد من كشف البنك أو البطاقة أو المحفظة (3–100 محرف)."}
          </p>
          <Button
            className="w-full"
            disabled={anyApprovalPending || refundReferenceError(reference) != null}
            onClick={() => void onSubmit(row, reference)}
          >
            {isPending ? "جار تثبيت الرد..." : "تأكيد التنفيذ واعتماد الرد"}
          </Button>
          {(onReject || onDismiss || onAlternativeSettle) && (
            <div className="space-y-2 border-t pt-2">
              <Input
                value={reason}
                maxLength={200}
                aria-label="سبب تعذر الرد الخارجي أو ملاحظة التسوية البديلة"
                placeholder="سبب تعذر الرد الخارجي / إغلاق الطلب / التسوية البديلة"
                onChange={(e) => onReasonChange?.(e.target.value)}
              />
              {onAlternativeSettle && branchReceptionShifts.length > 0 && (
                <div className="space-y-1">
                  <Label htmlFor={`refund-alt-shift-${receiptId}`} className="text-xs">
                    وردية الاستقبال للصرف النقدي البديل (الدرج)
                  </Label>
                  <AppSelect
                    id={`refund-alt-shift-${receiptId}`}
                    size="sm"
                    value={selectedShiftId}
                    onValueChange={(val) => onShiftChange?.(val)}
                    placeholder="اختر وردية استقبال مفتوحة..."
                  >
                    {branchReceptionShifts.map((sh) => (
                      <option key={sh.shiftId} value={String(sh.shiftId)}>
                        وردية #{sh.shiftId} — {sh.userName ?? "كاشير استقبال"}
                      </option>
                    ))}
                  </AppSelect>
                </div>
              )}
              <div className="flex flex-wrap gap-1.5">
                {!isRejected && onReject && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={anyApprovalPending}
                    onClick={() => void onReject(row, reason)}
                  >
                    تعذر الرد الخارجي
                  </Button>
                )}
                {canDismiss && onDismiss && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={anyApprovalPending}
                    onClick={() => void onDismiss(row, reason)}
                  >
                    إغلاق الطلب بلا صرف
                  </Button>
                )}
                {onAlternativeSettle && (
                  <>
                    <Button
                      type="button"
                      variant="secondary"
                      size="sm"
                      disabled={anyApprovalPending}
                      onClick={() => void onAlternativeSettle(row, "TREASURY", reason)}
                    >
                      سند صرف خزينة بديل
                    </Button>
                    <Button
                      type="button"
                      variant="secondary"
                      size="sm"
                      disabled={anyApprovalPending || (branchReceptionShifts.length > 1 && !selectedShiftId)}
                      onClick={() =>
                        void onAlternativeSettle(
                          row,
                          "DRAWER",
                          reason,
                          selectedShiftId ? Number(selectedShiftId) : null,
                        )
                      }
                    >
                      رد نقدي بديل (درج)
                    </Button>
                  </>
                )}
              </div>
            </div>
          )}
        </div>
      </div>
    </section>
  );
}
