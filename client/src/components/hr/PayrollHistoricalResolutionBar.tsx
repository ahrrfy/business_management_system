import { useState } from "react";
import { Link } from "wouter";
import { ShieldCheck, TriangleAlert } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { MoneyInput } from "@/components/form/MoneyInput";
import { newClientRequestId } from "@/lib/countQueue";
import { iqd } from "@/lib/hr/ui";
import { D } from "@/lib/money";
import { notify } from "@/lib/notify";
import { trpc } from "@/lib/trpc";

export function PayrollHistoricalResolutionBar({
  period,
  isDraft,
  isOwner,
  employeeIds,
  items,
  onResolved,
}: {
  period: string;
  isDraft: boolean;
  isOwner: boolean;
  employeeIds: number[];
  items: Array<{ id: number | string; employeeId: number | string; employeeName: string }>;
  onResolved: () => Promise<void> | void;
}) {
  const legacyQ = trpc.payroll.advancesList.useQuery(
    { status: "LEGACY_UNCLASSIFIED" },
    { enabled: isOwner && isDraft },
  );
  const [attestOpen, setAttestOpen] = useState(false);
  const [penaltyIdInput, setPenaltyIdInput] = useState("");
  const [selectedItemId, setSelectedItemId] = useState("");
  const [requestKey, setRequestKey] = useState(() => newClientRequestId());
  const [reportedPayout, setReportedPayout] = useState("");
  const [evidenceStatement, setEvidenceStatement] = useState("");
  const [evidenceReference, setEvidenceReference] = useState("");
  const [confirmedHash, setConfirmedHash] = useState<string | null>(null);

  const empSet = new Set(employeeIds.map(Number));
  const blockingLegacy = (legacyQ.data ?? []).filter(
    (r) =>
      empSet.has(Number(r.employeeId)) &&
      r.financiallyDisbursed &&
      r.sourceType === "LEGACY_UNCLASSIFIED" &&
      r.status === "ACTIVE",
  );

  const parsedPenaltyId = Number(penaltyIdInput);
  const validPenaltyId = Number.isInteger(parsedPenaltyId) && parsedPenaltyId > 0;
  const parsedItemId = selectedItemId ? Number(selectedItemId) : undefined;

  const previewQ = trpc.payroll.historicalPenaltyPreview.useQuery(
    { penaltyId: validPenaltyId ? parsedPenaltyId : 0, itemId: parsedItemId },
    { enabled: isOwner && attestOpen && validPenaltyId },
  );
  const attestMut = trpc.payroll.attestHistoricalPenalty.useMutation({
    onSuccess: async (res) => {
      notify.ok(
        res.mode === "REPLAY_VERIFIED"
          ? "الاقرار مسجل سابقا وينتظر المطابقة"
          : "تم تسجيل اقرار العقوبة التاريخية للمطابقة",
      );
      setAttestOpen(false);
      await onResolved();
    },
    onError: (err) => notify.err(err),
  });

  const preview =
    validPenaltyId && previewQ.data?.snapshot.penaltyId === parsedPenaltyId
      ? previewQ.data
      : null;
  const validPayout = /^\d+(\.\d{1,2})?$/.test(reportedPayout);
  const payoutDiff =
    preview && validPayout
      ? D(preview.snapshot.recordedPayout).minus(D(reportedPayout))
      : null;
  const payoutMatches =
    !!preview &&
    payoutDiff != null &&
    payoutDiff.eq(D(preview.snapshot.penaltyAmount));
  const canSubmit =
    isOwner &&
    !!preview &&
    preview.existingAuditId == null &&
    preview.snapshot.cashBucket === "TREASURY" &&
    validPayout &&
    payoutMatches &&
    evidenceStatement.trim().length >= 10 &&
    evidenceReference.trim().length >= 5 &&
    confirmedHash === preview.sourceHash &&
    !attestMut.isPending;

  if (!isOwner) return null;

  return (
    <>
      {isDraft && blockingLegacy.length > 0 && (
        <Card className="border-[var(--sem-warn)]/40 bg-[var(--sem-warn-bg)]">
          <CardContent className="p-3 flex flex-wrap items-center justify-between gap-2 text-xs">
            <div className="flex items-start gap-2">
              <TriangleAlert
                aria-hidden
                className="size-4 mt-0.5 shrink-0 text-[var(--sem-warn)]"
              />
              <div>
                <span className="font-semibold text-[var(--sem-warn)]">
                  سلف تاريخية غير مصنفة ({blockingLegacy.length}) توقف اعتماد مسير {period}
                </span>{" "}
                — يجب مراجعة السلف المصروفة قديما بلا شهر خصم محدد ({blockingLegacy
                  .slice(0, 4)
                  .map((r) => r.employeeName)
                  .join("، ")}) من سجل السلف او ملف الموظف قبل الاعتماد.
              </div>
            </div>
            <Link
              href="/hr?tab=advances"
              className="font-medium text-primary hover:underline shrink-0"
            >
              فتح سلف الموظفين للمراجعة
            </Link>
          </CardContent>
        </Card>
      )}

      <div className="flex items-center justify-end">
        <Button
          variant="outline"
          size="sm"
          onClick={() => {
            setPenaltyIdInput("");
            setSelectedItemId("");
            setReportedPayout("");
            setEvidenceStatement("");
            setEvidenceReference("");
            setConfirmedHash(null);
            setRequestKey(newClientRequestId());
            setAttestOpen(true);
          }}
        >
          <ShieldCheck className="size-3.5" /> اقرار عقوبة تاريخية
        </Button>
      </div>

      <Dialog
        open={attestOpen}
        onOpenChange={(open) => {
          if (!open && !attestMut.isPending) setAttestOpen(false);
        }}
      >
        <DialogContent className="sm:max-w-xl" dir="rtl">
          <DialogHeader>
            <DialogTitle>اقرار حسم عقوبة تاريخية على مسير {period}</DialogTitle>
          </DialogHeader>
          <div className="space-y-3 text-sm">
            <p className="text-xs text-muted-foreground">
              معاينة وتسجيل اقرار المالك لقرار خصم تاريخي لم يدرج في المسير وقت الصرف من الخزينة.
            </p>
            <div className="grid gap-2 sm:grid-cols-2">
              <div className="space-y-1">
                <Label htmlFor="payroll-hist-penalty-id">معرف قرار العقوبة (#ID)</Label>
                <Input
                  id="payroll-hist-penalty-id"
                  value={penaltyIdInput}
                  onChange={(e) => {
                    setPenaltyIdInput(e.target.value.replace(/\D/g, ""));
                    setConfirmedHash(null);
                  }}
                  dir="ltr"
                  inputMode="numeric"
                  placeholder="مثال: 12"
                />
              </div>
              <div className="space-y-1">
                <Label htmlFor="payroll-hist-item-id">بند المسير (اختياري)</Label>
                <Input
                  id="payroll-hist-item-id"
                  value={selectedItemId}
                  onChange={(e) => {
                    setSelectedItemId(e.target.value.replace(/\D/g, ""));
                    setConfirmedHash(null);
                  }}
                  dir="ltr"
                  inputMode="numeric"
                  placeholder={items[0] ? `تلقائي او مثل ${items[0].id}` : "تلقائي"}
                />
              </div>
            </div>

            {validPenaltyId && previewQ.isLoading && (
              <p className="text-xs text-muted-foreground">جار تحميل معاينة القرار...</p>
            )}
            {validPenaltyId && previewQ.isError && (
              <p className="text-xs text-destructive" role="alert">
                {previewQ.error?.message || "تعذر تحميل معاينة العقوبة التاريخية"}
              </p>
            )}
            {preview && (
              <div className="space-y-3">
                <div className="rounded border p-3 space-y-1 text-xs bg-muted/30">
                  <div>
                    الموظف: <strong>{preview.snapshot.employeeName}</strong>
                  </div>
                  <div>
                    المسير: <span dir="ltr">{preview.snapshot.period}</span> · السند #{preview.snapshot.receiptId}
                  </div>
                  <div>
                    مبلغ القرار: <span dir="ltr">{iqd(preview.snapshot.penaltyAmount)}</span> د.ع
                  </div>
                  <div>
                    مبلغ الصرف المسجل في السند:{" "}
                    <span dir="ltr">{iqd(preview.snapshot.recordedPayout)}</span> د.ع
                  </div>
                  <div>
                    مصدر السند:{" "}
                    {preview.snapshot.cashBucket === "TREASURY"
                      ? "الخزينة"
                      : "مصدر اخر غير مؤهل لهذا الاقرار"}
                  </div>
                </div>
                {preview.existingAuditId != null ? (
                  <p className="text-xs text-muted-foreground">
                    يوجد اقرار مسجل سابقا لهذا القرار وينتظر المطابقة.
                  </p>
                ) : (
                  <>
                    <div className="space-y-1">
                      <Label htmlFor="payroll-hist-payout">المبلغ المصروف فعليا (د.ع)</Label>
                      <MoneyInput
                        id="payroll-hist-payout"
                        value={reportedPayout}
                        onChange={(v) => {
                          setReportedPayout(v);
                          setConfirmedHash(null);
                        }}
                      />
                      {payoutDiff != null && (
                        <p className="text-xs">
                          الفرق عن السند: <span dir="ltr">{iqd(payoutDiff.toFixed(2))}</span>
                          {!payoutMatches && " - لا يطابق مبلغ القرار."}
                        </p>
                      )}
                    </div>
                    <div className="space-y-1">
                      <Label htmlFor="payroll-hist-stmt">نص الاقرار بالواقعة (10 احرف على الاقل)</Label>
                      <Textarea
                        id="payroll-hist-stmt"
                        value={evidenceStatement}
                        onChange={(e) => {
                          setEvidenceStatement(e.target.value);
                          setConfirmedHash(null);
                        }}
                        maxLength={500}
                      />
                    </div>
                    <div className="space-y-1">
                      <Label htmlFor="payroll-hist-ref">مرجع المراجعة (5 احرف على الاقل)</Label>
                      <Input
                        id="payroll-hist-ref"
                        value={evidenceReference}
                        onChange={(e) => {
                          setEvidenceReference(e.target.value);
                          setConfirmedHash(null);
                        }}
                        maxLength={300}
                      />
                    </div>
                    <div className="flex items-start gap-2">
                      <Checkbox
                        id="payroll-hist-confirm"
                        checked={confirmedHash === preview.sourceHash}
                        onCheckedChange={(c) =>
                          setConfirmedHash(c === true ? preview.sourceHash : null)
                        }
                      />
                      <Label htmlFor="payroll-hist-confirm" className="leading-relaxed text-xs">
                        اقر بوقوع الحسم اليدوي فعلا وبصحة مبلغ الصرف والمصدر والمرجع.
                      </Label>
                    </div>
                  </>
                )}
              </div>
            )}
          </div>
          <DialogFooter>
            <Button
              variant="outline"
              disabled={attestMut.isPending}
              onClick={() => setAttestOpen(false)}
            >
              اغلاق
            </Button>
            {preview?.existingAuditId == null && (
              <Button
                disabled={!canSubmit}
                onClick={() => {
                  if (!preview) return;
                  attestMut.mutate({
                    penaltyId: parsedPenaltyId,
                    itemId: preview.snapshot.itemId,
                    sourceHash: preview.sourceHash,
                    requestKey,
                    reportedActualPayout: reportedPayout,
                    reportedCashSource: "TREASURY",
                    evidenceStatement: evidenceStatement.trim(),
                    evidenceReference: evidenceReference.trim(),
                  });
                }}
              >
                {attestMut.isPending ? "جار الحفظ..." : "تسجيل الاقرار للمطابقة"}
              </Button>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
