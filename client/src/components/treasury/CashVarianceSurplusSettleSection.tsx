import { useState } from "react";
import { trpc } from "@/lib/trpc";
import { newClientRequestId } from "@/lib/countQueue";
import { formatIqd } from "@/lib/money";
import { notify } from "@/lib/notify";
import { confirm } from "@/lib/confirm";
import { AppSelect } from "@/components/ui/AppSelect";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { MoneyInput } from "@/components/form/MoneyInput";
import { ACTION_LABELS } from "@shared/actionLabels";

interface Props {
  caseId: number;
  sourceKind?: "CASE" | "SHIFT";
  varianceAmount: string;
  onSettled: () => Promise<void>;
}

export function CashVarianceSurplusSettleSection({
  caseId,
  sourceKind = "CASE",
  varianceAmount,
  onSettled,
}: Props) {
  const [action, setAction] = useState<"REFUND_TO_CLAIMANT" | "RECLASSIFY_TO_REVENUE">(
    "RECLASSIFY_TO_REVENUE",
  );
  const [claimantName, setClaimantName] = useState("");
  const [amount, setAmount] = useState("");
  const [reason, setReason] = useState("");

  const settleM = trpc.treasury.cashVariance.settleVariance.useMutation({
    onSuccess: async (res) => {
      notify.ok(
        "سُوّي فائض النقد المعلق",
        `المبلغ المسوّى: ${formatIqd(res.settledAmount)} — المتبقي المعلق: ${formatIqd(res.remainingSurplus)}`,
      );
      setClaimantName("");
      setAmount("");
      setReason("");
      await onSettled();
    },
    onError: (err) => notify.err(err),
  });

  const needsClaimant = action === "REFUND_TO_CLAIMANT";
  const canSubmit =
    !settleM.isPending &&
    reason.trim().length >= 10 &&
    (!needsClaimant || claimantName.trim().length >= 2);

  return (
    <div className="space-y-2 border-t pt-3">
      <div className="text-sm font-bold">
        تسوية فائض النقد المعلق في الأمانات ({formatIqd(varianceAmount)})
      </div>
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
        <AppSelect
          aria-label="إجراء تسوية فائض النقد"
          value={action}
          onValueChange={(v) =>
            setAction(v as "REFUND_TO_CLAIMANT" | "RECLASSIFY_TO_REVENUE")
          }
        >
          <option value="RECLASSIFY_TO_REVENUE">
            ترحيل لإيرادات أخرى (غير مطالب به)
          </option>
          <option value="REFUND_TO_CLAIMANT">
            رد نقدي من الخزينة لصاحب الحق
          </option>
        </AppSelect>
        <MoneyInput
          ariaLabel="مبلغ تسوية الفائض"
          value={amount}
          onChange={setAmount}
          placeholder="المبلغ (اتركه فارغا لتسوية المتبقي كاملا)"
        />
        {needsClaimant ? (
          <Input
            aria-label="اسم المطالب المستلم"
            value={claimantName}
            onChange={(e) => setClaimantName(e.target.value)}
            placeholder="اسم المطالب المستلم (إلزامي)"
          />
        ) : null}
      </div>
      <Textarea
        aria-label="سبب ومستند تسوية الفائض"
        value={reason}
        onChange={(e) => setReason(e.target.value)}
        rows={2}
        placeholder="سبب ومستند تسوية الفائض (10 أحرف على الأقل)"
      />
      <Button
        type="button"
        size="sm"
        disabled={!canSubmit}
        onClick={async () => {
          const ok = await confirm({
            variant: "warning",
            title: sourceKind === "SHIFT" ? `تسوية فائض الوردية #${caseId}` : `تسوية فائض القضية #${caseId}`,
            description:
              action === "REFUND_TO_CLAIMANT"
                ? `سيُصرف الفائض من خزينة الفرع إلى (${claimantName.trim()}) ويُقفل التزام الأمانات.`
                : "سيُقفل التزام فائض الأمانات ويُرحَّل إلى حساب الإيرادات الأخرى دون تغيير النقد الفعلي بالخزينة.",
            confirmText: "تنفيذ التسوية",
          });
          if (!ok) return;
          settleM.mutate({
            sourceKind,
            sourceId: caseId,
            action,
            ...(amount.trim() ? { amount: amount.trim() } : {}),
            claimantName: needsClaimant ? claimantName.trim() : null,
            reason: reason.trim(),
            clientRequestId: newClientRequestId(),
          });
        }}
      >
        {settleM.isPending ? ACTION_LABELS.saving : "اعتماد تسوية الفائض"}
      </Button>
    </div>
  );
}
