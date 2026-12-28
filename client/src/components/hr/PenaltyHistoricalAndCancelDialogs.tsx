import { useState } from "react";
import { newClientRequestId } from "@/lib/countQueue";
import { MoneyInput } from "@/components/form/MoneyInput";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { iqd } from "@/lib/hr/ui";
import { D } from "@/lib/money";
import { notify } from "@/lib/notify";
import { trpc } from "@/lib/trpc";
import { ACTION_LABELS } from "@shared/actionLabels";

export function PenaltyHistoricalAttestationDialog({
  target,
  onClose,
  employeeId,
  isOwner,
}: {
  target: { id: number; decisionNumber: string; requestKey: string } | null;
  onClose: () => void;
  employeeId: number;
  isOwner: boolean;
}) {
  const utils = trpc.useUtils();
  const [reportedPayout, setReportedPayout] = useState("");
  const [evidenceStatement, setEvidenceStatement] = useState("");
  const [evidenceReference, setEvidenceReference] = useState("");
  const [confirmedSourceHash, setConfirmedSourceHash] = useState<string | null>(null);

  const historicalPreview = trpc.payroll.historicalPenaltyPreview.useQuery(
    { penaltyId: target?.id ?? 0 },
    { enabled: isOwner && target != null },
  );
  const historicalMutation = trpc.payroll.attestHistoricalPenalty.useMutation({
    onSuccess: async (result) => {
      notify.ok(
        result.mode === "REPLAY_VERIFIED"
          ? "الإقرار مسجّل سابقاً وينتظر المطابقة"
          : "سُجّل الإقرار وينتظر المطابقة؛ لم يُعدّل المسير أو السند",
      );
      onClose();
      await utils.hrEnterprise.penalties.list.invalidate({ employeeId });
    },
    onError: (err) => notify.err(err),
  });

  const preview = historicalPreview.data?.snapshot.penaltyId === target?.id ? historicalPreview.data : null;
  const validPayout = /^\d+(\.\d{1,2})?$/.test(reportedPayout);
  const payoutDifference =
    preview && validPayout ? D(preview.snapshot.recordedPayout).minus(D(reportedPayout)) : null;
  const payoutMatches =
    !!preview && payoutDifference != null && payoutDifference.eq(D(preview.snapshot.penaltyAmount));
  const canRecordHistorical =
    isOwner &&
    !!preview &&
    preview.existingAuditId == null &&
    preview.snapshot.cashBucket === "TREASURY" &&
    validPayout &&
    payoutMatches &&
    evidenceStatement.trim().length >= 10 &&
    evidenceReference.trim().length >= 5 &&
    confirmedSourceHash === preview.sourceHash &&
    !historicalMutation.isPending;

  return (
    <Dialog
      open={target != null}
      onOpenChange={(open) => {
        if (!open && !historicalMutation.isPending) onClose();
      }}
    >
      <DialogContent className="sm:max-w-xl" dir="rtl">
        <DialogHeader>
          <DialogTitle>إقرار حسم تاريخي — قرار {target?.decisionNumber}</DialogTitle>
        </DialogHeader>
        <p className="text-xs text-muted-foreground">
          إقرار يحتاج مطابقة السند والخزينة؛ لا يُغيّر السند أو المسير ولا يُنشئ صرفاً.
        </p>
        <p className="text-xs text-muted-foreground">
          سبب المراجعة: مطابقة الحسم اليدوي المراد إثباته مع سند الراتب والخزينة.
        </p>
        {historicalPreview.isLoading ? (
          <p className="text-sm text-muted-foreground">{ACTION_LABELS.loading}</p>
        ) : historicalPreview.isError ? (
          <p className="text-sm text-destructive" role="alert">
            {historicalPreview.error?.message || "تعذّر تحميل مصدر الإقرار. راجع قرار العقوبة ومسير الشهر."}
          </p>
        ) : !preview ? (
          <p className="text-sm text-muted-foreground">تعذّر مطابقة مصدر الإقرار.</p>
        ) : (
          <div className="space-y-3 text-sm">
            <div className="rounded border p-3 space-y-1 text-xs">
              <div>
                الموظف: <strong>{preview.snapshot.employeeName}</strong>
              </div>
              <div>
                المسير: <span dir="ltr">{preview.snapshot.period}</span> · السند #{preview.snapshot.receiptId}
              </div>
              <div>
                مبلغ القرار: <span dir="ltr">{iqd(preview.snapshot.penaltyAmount)}</span>
              </div>
              <div>
                مبلغ الصرف المسجّل في السند: <span dir="ltr">{iqd(preview.snapshot.recordedPayout)}</span>
              </div>
              <div>
                مصدر السند:{" "}
                {preview.snapshot.cashBucket === "TREASURY" ? "الخزينة" : "مصدر آخر — لا يقبل هذا الإقرار"}
              </div>
            </div>
            {preview.existingAuditId != null ? (
              <p className="text-xs text-muted-foreground">
                يوجد إقرار سابق لهذا القرار، وهو بانتظار المطابقة.
              </p>
            ) : (
              <>
                <div className="space-y-1">
                  <Label htmlFor="historical-actual-payout">المبلغ المصروف فعلياً كما تقرّ به (د.ع)</Label>
                  <MoneyInput
                    id="historical-actual-payout"
                    value={reportedPayout}
                    onChange={(value) => {
                      setReportedPayout(value);
                      setConfirmedSourceHash(null);
                    }}
                  />
                </div>
                {payoutDifference != null && (
                  <p className="text-xs">
                    الفرق بين السند والمبلغ المقرّ: <span dir="ltr">{iqd(payoutDifference.toFixed(2))}</span>
                    {!payoutMatches && " — لا يطابق مبلغ القرار."}
                  </p>
                )}
                <div className="space-y-1">
                  <Label htmlFor="historical-statement">نص إقرارك بالواقعة</Label>
                  <Textarea
                    id="historical-statement"
                    value={evidenceStatement}
                    onChange={(e) => {
                      setEvidenceStatement(e.target.value);
                      setConfirmedSourceHash(null);
                    }}
                    maxLength={500}
                    placeholder="اكتب ما تؤكده من واقع السجلات"
                  />
                </div>
                <div className="space-y-1">
                  <Label htmlFor="historical-reference">مرجع المراجعة</Label>
                  <Input
                    id="historical-reference"
                    value={evidenceReference}
                    onChange={(e) => {
                      setEvidenceReference(e.target.value);
                      setConfirmedSourceHash(null);
                    }}
                    maxLength={300}
                    placeholder="مرجع أو وصف دليل المراجعة"
                  />
                </div>
                <div className="flex items-start gap-2">
                  <Checkbox
                    id="historical-confirm"
                    checked={confirmedSourceHash === preview.sourceHash}
                    onCheckedChange={(checked) =>
                      setConfirmedSourceHash(checked === true ? preview.sourceHash : null)
                    }
                  />
                  <Label htmlFor="historical-confirm" className="leading-relaxed">
                    أقر بوقوع الحسم اليدوي فعلاً وبصحة مبلغ الصرف والمصدر والنص والمرجع وفق ما راجعته.
                  </Label>
                </div>
              </>
            )}
          </div>
        )}
        <DialogFooter>
          <Button type="button" variant="outline" disabled={historicalMutation.isPending} onClick={onClose}>
            إغلاق
          </Button>
          {preview?.existingAuditId == null && (
            <Button
              type="button"
              disabled={!canRecordHistorical}
              onClick={() => {
                if (!canRecordHistorical || !preview || !target) return;
                historicalMutation.mutate({
                  penaltyId: target.id,
                  itemId: preview.snapshot.itemId,
                  sourceHash: preview.sourceHash,
                  requestKey: target.requestKey || newClientRequestId(),
                  reportedActualPayout: reportedPayout,
                  reportedCashSource: "TREASURY",
                  evidenceStatement: evidenceStatement.trim(),
                  evidenceReference: evidenceReference.trim(),
                });
              }}
            >
              تسجيل الإقرار للمطابقة
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function PenaltyCancelDialog({
  target,
  onClose,
  employeeId,
}: {
  target: { id: number; decisionNumber: string } | null;
  onClose: () => void;
  employeeId: number;
}) {
  const utils = trpc.useUtils();
  const [cancelReason, setCancelReason] = useState("");
  const cancelMut = trpc.hrEnterprise.penalties.cancel.useMutation({
    onSuccess: async () => {
      notify.ok("تم إلغاء العقوبة بنجاح");
      setCancelReason("");
      onClose();
      await Promise.all([
        utils.hrEnterprise.penalties.list.invalidate({ employeeId }),
        utils.payroll.list.invalidate(),
        utils.decisions?.inbox?.invalidate?.(),
      ]);
    },
    onError: (err) => notify.err(err),
  });

  return (
    <Dialog
      open={target != null}
      onOpenChange={(next) => {
        if (!next && !cancelMut.isPending) {
          setCancelReason("");
          onClose();
        }
      }}
    >
      <DialogContent className="sm:max-w-md" dir="rtl">
        <DialogHeader>
          <DialogTitle>إلغاء القرار الانضباطي — {target?.decisionNumber}</DialogTitle>
        </DialogHeader>
        <div className="space-y-2 py-2 text-sm">
          <Label htmlFor="penalty-cancel-reason">سبب الإلغاء الموثق</Label>
          <Textarea
            id="penalty-cancel-reason"
            rows={3}
            value={cancelReason}
            onChange={(e) => setCancelReason(e.target.value)}
            placeholder="اكتب سبب إلغاء القرار الانضباطي (3 أحرف على الأقل)"
          />
        </div>
        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            disabled={cancelMut.isPending}
            onClick={() => {
              setCancelReason("");
              onClose();
            }}
          >
            تراجع
          </Button>
          <Button
            type="button"
            variant="destructive"
            disabled={cancelMut.isPending || cancelReason.trim().length < 3}
            onClick={() => {
              if (!target || cancelReason.trim().length < 3) return;
              cancelMut.mutate({ id: target.id, reason: cancelReason.trim() });
            }}
          >
            {cancelMut.isPending ? ACTION_LABELS.saving : "تأكيد إلغاء القرار"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function PenaltyResolveHistoricalDialog({
  target,
  onClose,
  employeeId,
}: {
  target: {
    id: number;
    decisionNumber: string;
    period: string;
    deductionAmount: string;
  } | null;
  onClose: () => void;
  employeeId: number;
}) {
  const utils = trpc.useUtils();
  const [resolution, setResolution] = useState<"MARK_APPLIED_HISTORICAL" | "CANCEL_DRAFT">(
    "MARK_APPLIED_HISTORICAL",
  );
  const [note, setNote] = useState("");
  const resolveMut = trpc.hrEnterprise.penalties.resolveHistoricalAttestation.useMutation({
    onSuccess: async (_result, variables) => {
      notify.ok(
        variables.resolution === "MARK_APPLIED_HISTORICAL"
          ? "تم تثبيت المطابقة التاريخية وإغلاق القرار دون خصم مكرر"
          : "تم إلغاء المسودة التاريخية بنجاح",
      );
      setNote("");
      onClose();
      await Promise.all([
        utils.hrEnterprise.penalties.list.invalidate({ employeeId }),
        utils.payroll.list.invalidate(),
        utils.decisions?.inbox?.invalidate?.(),
      ]);
    },
    onError: (err) => notify.err(err),
  });

  const canSubmit = target != null && note.trim().length >= 5 && !resolveMut.isPending;

  return (
    <Dialog
      open={target != null}
      onOpenChange={(next) => {
        if (!next && !resolveMut.isPending) {
          setNote("");
          onClose();
        }
      }}
    >
      <DialogContent className="sm:max-w-lg" dir="rtl">
        <DialogHeader>
          <DialogTitle>حسم المطابقة التاريخية — قرار {target?.decisionNumber}</DialogTitle>
        </DialogHeader>
        <div className="space-y-3 py-2 text-sm">
          {target && (
            <div className="rounded border p-3 space-y-1 text-xs">
              <div>
                فترة الإقرار التاريخي: <span dir="ltr">{target.period}</span>
              </div>
              <div>
                مبلغ القرار: <span dir="ltr">{iqd(target.deductionAmount)}</span>
              </div>
              <p className="text-muted-foreground pt-1">
                يُنهي هذا الإجراء حالة المسودة المعلقة للإقرار التاريخي دون إنشاء خصم مكرر في مسير الرواتب أو تعديل القيود السابقة.
              </p>
            </div>
          )}

          <div className="space-y-2" role="radiogroup" aria-label="إجراء حسم المطابقة التاريخية">
            <label className="flex items-start gap-2 rounded border p-2.5 cursor-pointer text-xs">
              <input
                type="radio"
                name="historical-resolution"
                className="mt-0.5"
                checked={resolution === "MARK_APPLIED_HISTORICAL"}
                onChange={() => setResolution("MARK_APPLIED_HISTORICAL")}
              />
              <span>
                <strong className="block text-foreground">تثبيت وإغلاق كمطابقة تاريخية</strong>
                <span className="text-muted-foreground">
                  إغلاق القرار كحسم تاريخي مطابق دون خصم إضافي من الرواتب القادمة.
                </span>
              </span>
            </label>

            <label className="flex items-start gap-2 rounded border p-2.5 cursor-pointer text-xs">
              <input
                type="radio"
                name="historical-resolution"
                className="mt-0.5"
                checked={resolution === "CANCEL_DRAFT"}
                onChange={() => setResolution("CANCEL_DRAFT")}
              />
              <span>
                <strong className="block text-foreground">إلغاء المسودة التاريخية</strong>
                <span className="text-muted-foreground">
                  تحويل مسودة القرار التاريخي إلى ملغاة مع توثيق السبب في سجل التدقيق.
                </span>
              </span>
            </label>
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="historical-resolve-note">ملاحظة الحسم والتدقيق</Label>
            <Textarea
              id="historical-resolve-note"
              rows={3}
              maxLength={500}
              value={note}
              onChange={(e) => setNote(e.target.value)}
              placeholder="اكتب نتيجة مراجعة السند والخزينة وسبب الحسم (5 أحرف على الأقل)"
            />
          </div>
        </div>
        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            disabled={resolveMut.isPending}
            onClick={() => {
              setNote("");
              onClose();
            }}
          >
            تراجع
          </Button>
          <Button
            type="button"
            variant={resolution === "CANCEL_DRAFT" ? "destructive" : "default"}
            disabled={!canSubmit}
            onClick={() => {
              if (!canSubmit || !target) return;
              resolveMut.mutate({
                id: target.id,
                resolution,
                note: note.trim(),
              });
            }}
          >
            {resolveMut.isPending
              ? ACTION_LABELS.saving
              : resolution === "MARK_APPLIED_HISTORICAL"
                ? "تثبيت وإغلاق كمطابقة تاريخية"
                : "إلغاء المسودة التاريخية"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
