import { useEffect, useState, type FormEvent } from "react";
import { MoneyInput } from "@/components/form/MoneyInput";
import { AppSelect } from "@/components/ui/AppSelect";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { SubmitButton } from "@/components/ui/SubmitButton";
import { fmtAr } from "@/lib/money";
import { notify } from "@/lib/notify";
import { trpc } from "@/lib/trpc";
import { ACTION_LABELS } from "@shared/actionLabels";
import { charityBeneficiaryCompact } from "@shared/zakatSadaqahTerms";

export type DisburseTarget =
  | {
      kind: "SADAQAH_RUN";
      month: string;
      runId: number | null;
      suggestedAmount: string;
      title: string;
    }
  | {
      kind: "ZAKAT_ASSESSMENT";
      assessmentId: number;
      assessmentNumber: string;
      suggestedAmount: string;
      title: string;
    };

interface DisburseCharityDialogProps {
  target: DisburseTarget | null;
  onClose: () => void;
}

export function DisburseCharityDialog({
  target,
  onClose,
}: DisburseCharityDialogProps) {
  const utils = trpc.useUtils();
  const beneficiariesQuery = trpc.zakatSadaqah.listBeneficiaries.useQuery(
    { onlyActive: true },
    { enabled: target != null },
  );
  const branchesQuery = trpc.branches.list.useQuery(undefined, {
    enabled: target != null,
  });

  const [beneficiaryId, setBeneficiaryId] = useState("");
  const [customBeneficiaryName, setCustomBeneficiaryName] = useState("");
  const [amount, setAmount] = useState("");
  const [paymentMethod, setPaymentMethod] = useState<
    "CASH" | "TRANSFER" | "CARD" | "WALLET"
  >("CASH");
  const [branchId, setBranchId] = useState("");
  const [referenceNumber, setReferenceNumber] = useState("");
  const [notes, setNotes] = useState("");
  const [clientRequestId, setClientRequestId] = useState(() =>
    crypto.randomUUID(),
  );

  useEffect(() => {
    if (!target) return;
    setAmount(target.suggestedAmount);
    setBeneficiaryId("");
    setCustomBeneficiaryName("");
    setReferenceNumber("");
    setNotes("");
    setClientRequestId(crypto.randomUUID());
  }, [target]);

  const meQ = trpc.auth.me.useQuery();
  const canPickAnyBranch =
    meQ.data?.role === "admin" || meQ.data?.isOwner === true;
  const userBranchId = meQ.data?.branchId != null ? String(meQ.data.branchId) : "";

  useEffect(() => {
    if (!canPickAnyBranch && userBranchId) {
      if (branchId !== userBranchId) setBranchId(userBranchId);
      return;
    }
    if (!branchId && branchesQuery.data?.length) {
      setBranchId(String(branchesQuery.data[0]!.id));
    }
  }, [branchId, branchesQuery.data, canPickAnyBranch, userBranchId]);

  const invalidateAll = async () => {
    await Promise.all([
      utils.zakatSadaqah.overview.invalidate(),
      utils.zakatSadaqah.listMonthlyRuns.invalidate(),
      utils.zakatSadaqah.listAllocations.invalidate(),
      utils.zakatSadaqah.listZakatAssessments.invalidate(),
      utils.zakatSadaqah.listDisbursements.invalidate(),
      utils.reports.financialPosition.invalidate(),
      utils.reports.profitAndLoss.invalidate(),
    ]);
  };

  const disburseSadaqah = trpc.zakatSadaqah.disburseRun.useMutation({
    onSuccess: async (res) => {
      notify.ok(
        "تم إصدار سند الصرف الخيري بنجاح",
        `رقم السند: ${res.voucherNumber} — المستفيد: ${res.beneficiaryName} (${fmtAr(res.amount)})`,
      );
      await invalidateAll();
      onClose();
    },
    onError: (err) => notify.err(err),
  });

  const disburseZakat = trpc.zakatSadaqah.disburseZakat.useMutation({
    onSuccess: async (res) => {
      notify.ok(
        "تم توثيق أداء دفعة الزكاة بنجاح",
        `رقم السند: ${res.voucherNumber} — المستفيد: ${res.beneficiaryName} (${fmtAr(res.amount)})`,
      );
      await invalidateAll();
      onClose();
    },
    onError: (err) => notify.err(err),
  });

  const isPending = disburseSadaqah.isPending || disburseZakat.isPending;

  function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (!target || isPending) return;

    const chosenBenefId = beneficiaryId ? Number(beneficiaryId) : null;
    const chosenName = chosenBenefId ? null : customBeneficiaryName.trim();

    if (target.kind === "SADAQAH_RUN") {
      disburseSadaqah.mutate({
        month: target.month,
        runId: target.runId,
        branchId: branchId ? Number(branchId) : undefined,
        beneficiaryId: chosenBenefId,
        beneficiaryName: chosenName,
        amount,
        paymentMethod,
        cashBucket: paymentMethod === "CASH" ? "TREASURY" : null,
        referenceNumber: paymentMethod === "CASH" ? null : referenceNumber.trim(),
        notes: notes.trim() || null,
        clientRequestId,
      });
    } else {
      disburseZakat.mutate({
        assessmentId: target.assessmentId,
        branchId: branchId ? Number(branchId) : undefined,
        beneficiaryId: chosenBenefId,
        beneficiaryName: chosenName,
        amount,
        paymentMethod,
        cashBucket: paymentMethod === "CASH" ? "TREASURY" : null,
        referenceNumber: paymentMethod === "CASH" ? null : referenceNumber.trim(),
        notes: notes.trim() || null,
        clientRequestId,
      });
    }
  }

  return (
    <Dialog open={target != null} onOpenChange={(v) => !v && onClose()}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader className="text-start sm:text-start">
          <DialogTitle>{target?.title ?? "إصدار سند صرف موثق"}</DialogTitle>
          <DialogDescription className="text-start">
            يُصدر إيصال صرف رسمي (PV) ويُبرئ حساب المخصص المقابل مباشرة دون تكرار
            المصروف في قائمة الدخل.
          </DialogDescription>
        </DialogHeader>

        <form onSubmit={handleSubmit} className="space-y-4">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <Label htmlFor="disb-amount">مبلغ الدفعة (د.ع)</Label>
              <MoneyInput
                id="disb-amount"
                value={amount}
                onChange={setAmount}
                autoFocus
              />
              {target && (
                <p className="text-xs text-muted-foreground">
                  الرصيد المتاح للصرف: {fmtAr(target.suggestedAmount)} (يقبل التجزئة)
                </p>
              )}
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="disb-method">مصدر ووسيلة الصرف</Label>
              <AppSelect
                id="disb-method"
                value={paymentMethod}
                onValueChange={(v) =>
                  setPaymentMethod(v as "CASH" | "TRANSFER" | "CARD" | "WALLET")
                }
              >
                <option value="CASH">نقدي من الخزينة المركزية</option>
                <option value="TRANSFER">حوالة مصرفية</option>
                <option value="CARD">بطاقة مصرفية</option>
                <option value="WALLET">محفظة إلكترونية</option>
              </AppSelect>
            </div>
          </div>

          {canPickAnyBranch && (branchesQuery.data?.length ?? 0) > 1 && (
            <div className="space-y-1.5">
              <Label htmlFor="disb-branch">فرع الخزينة المنفذ</Label>
              <AppSelect
                id="disb-branch"
                value={branchId}
                onValueChange={setBranchId}
              >
                {(branchesQuery.data ?? []).map((b) => (
                  <option key={b.id} value={String(b.id)}>
                    {b.name}
                  </option>
                ))}
              </AppSelect>
            </div>
          )}

          <div className="space-y-1.5">
            <Label htmlFor="disb-beneficiary">الجهة المستحقة (من الدليل)</Label>
            <AppSelect
              id="disb-beneficiary"
              value={beneficiaryId}
              onValueChange={setBeneficiaryId}
              searchable
              searchPlaceholder="ابحث عن عائلة أو جهة خيرية..."
            >
              <option value="">كتابة اسم مستفيد مباشر جديد...</option>
              {(beneficiariesQuery.data ?? []).map((b) => (
                <option key={b.id} value={String(b.id)}>
                  {b.name} — {charityBeneficiaryCompact(b.category)}
                </option>
              ))}
            </AppSelect>
          </div>

          {!beneficiaryId && (
            <div className="space-y-1.5">
              <Label htmlFor="disb-custom-benef">اسم الجهة أو المستفيد المستلم</Label>
              <Input
                id="disb-custom-benef"
                value={customBeneficiaryName}
                onChange={(e) => setCustomBeneficiaryName(e.target.value)}
                placeholder="مثال: كفالة عوائل متعففة — وجبة شهرية"
                required={!beneficiaryId}
              />
            </div>
          )}

          {paymentMethod !== "CASH" && (
            <div className="space-y-1.5">
              <Label htmlFor="disb-ref">رقم إشعار الحوالة / العملية المصرفية</Label>
              <Input
                id="disb-ref"
                value={referenceNumber}
                onChange={(e) => setReferenceNumber(e.target.value)}
                placeholder="أدخل رقم المرجع للمطابقة البنكية"
                dir="ltr"
                required
              />
            </div>
          )}

          <div className="space-y-1.5">
            <Label htmlFor="disb-notes">بيان السند (اختياري)</Label>
            <Input
              id="disb-notes"
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              placeholder="ملاحظة توثيقية تظهر في سند الصرف"
            />
          </div>

          <DialogFooter className="gap-2">
            <Button type="button" variant="outline" onClick={onClose}>
              {ACTION_LABELS.cancel}
            </Button>
            <SubmitButton
              pending={isPending}
              pendingText={ACTION_LABELS.processing}
            >
              تأكيد وإصدار سند الصرف
            </SubmitButton>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
