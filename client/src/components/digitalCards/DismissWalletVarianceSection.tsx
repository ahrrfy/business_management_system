import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { useDigitalGiftOperationAccess } from "@/lib/digitalGiftOperationAccess";
import { confirm } from "@/lib/confirm";
import { notify } from "@/lib/notify";
import { trpc } from "@/lib/trpc";

export function DismissWalletVarianceSection({
  reconciliationId,
  businessDate,
  countedBy,
  currentUserId,
  isOwner,
  hasPendingAdjustment = false,
  pendingCount = 0,
  onDone,
}: {
  reconciliationId: number;
  businessDate: string;
  countedBy: number | null | undefined;
  currentUserId: number | null | undefined;
  isOwner: boolean;
  hasPendingAdjustment?: boolean;
  pendingCount?: number;
  onDone: () => void;
}) {
  const digitalAccess = useDigitalGiftOperationAccess();
  const [reason, setReason] = useState("");
  const [allowRecount, setAllowRecount] = useState(true);
  const [cancelPendingAdjustment, setCancelPendingAdjustment] = useState(true);
  const blockedBySod =
    !isOwner &&
    countedBy != null &&
    currentUserId != null &&
    Number(countedBy) === Number(currentUserId);

  const dismissMut = trpc.digitalCards.wallets.dismissVariance.useMutation({
    onSuccess: (res) => {
      setReason("");
      notify.ok(
        res.mode === "VOIDED"
          ? "تم إلغاء المطابقة الخاطئة ويمكن إعادة العدّ لهذا اليوم"
          : "تم إغلاق فرق المطابقة كخطأ إدخال دون قيد مالي",
      );
      onDone();
    },
    onError: (error) => notify.err(error),
  });

  async function submit() {
    if (reason.trim().length < 5) {
      notify.err("اكتب سبباً واضحاً لا يقل عن 5 محارف لتوثيق خطأ الإدخال");
      return;
    }
    const ok = await confirm({
      variant: "warning",
      title: allowRecount
        ? `إلغاء مطابقة يوم ${businessDate} لإعادة العدّ`
        : `إغلاق فرق مطابقة يوم ${businessDate} كخطأ إدخال`,
      description: allowRecount
        ? "سيُحفظ سجل تدقيق كامل ثم يُحذف صف المطابقة الخاطئ حتى تتمكن من إدخال الرصيد الصحيح لليوم نفسه دون أي قيد مالي."
        : "سيُغلق الفرق المفتوح بحالة معالج مع توثيق السبب دون ترحيل أي قيد تعديل رصيد.",
      confirmText: allowRecount ? "تأكيد الإلغاء وإعادة العدّ" : "تأكيد الإغلاق",
    });
    if (!ok) return;
    dismissMut.mutate({
      reconciliationId,
      reason: reason.trim(),
      allowRecount,
      cancelPendingAdjustment: hasPendingAdjustment && cancelPendingAdjustment,
    });
  }

  return (
    <div className="space-y-2.5 rounded-lg border border-dashed p-3.5 text-sm">
      <div className="font-semibold">خطأ إدخال في الرصيد الفعلي؟ (دون قيد مالي)</div>
      <p className="text-xs text-muted-foreground">
        اذا كان الفرق ناتجا عن خطا مطبعي عند ادخال الرصيد الفعلي وليس فرقا حقيقيا في المحفظة، يمكن للمالك او مدير مستقل اغلاق او الغاء المطابقة دون ترحيل قيد تعديل وهمي.
      </p>
      {blockedBySod ? (
        <p className="text-xs text-destructive">
          انت من سجلت هذه المطابقة؛ يلزم المالك او مدير آخر مستقل لاغلاقها او الغائها دون تعديل مالي.
        </p>
      ) : (
        <>
          <Textarea
            aria-label="سبب اغلاق او الغاء المطابقة الخاطئة"
            value={reason}
            onChange={(event) => setReason(event.target.value)}
            rows={2}
            maxLength={300}
            placeholder="مثال: خطا مطبعي في ادخال الرقم الفعلي 500000 بدلا من 50000..."
          />
          <label className="flex items-center gap-2 text-xs">
            <input
              type="checkbox"
              className="size-4"
              checked={allowRecount}
              onChange={(event) => setAllowRecount(event.target.checked)}
            />
            <span>حذف صف المطابقة الخاطئ لليوم لاتاحة اعادة ادخال المطابقة الصحيحة</span>
          </label>
          {hasPendingAdjustment && (
            <label className="flex items-center gap-2 text-xs">
              <input
                type="checkbox"
                className="size-4"
                checked={cancelPendingAdjustment}
                onChange={(event) => setCancelPendingAdjustment(event.target.checked)}
              />
              <span>
                {pendingCount > 1
                  ? `إلغاء طلبات التصحيح المعلّقة على هذه المحفظة (${pendingCount}) مع إعادة العدّ`
                  : "إلغاء طلب التصحيح المعلّق المرتبط بهذه المحفظة مع إعادة العدّ"}
              </span>
            </label>
          )}
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={
              !digitalAccess.can("digitalCards.wallets.dismissVariance") ||
              dismissMut.isPending ||
              reason.trim().length < 5
            }
            onClick={() => void submit()}
          >
            {dismissMut.isPending
              ? "جارٍ التنفيذ…"
              : allowRecount
                ? "إلغاء المطابقة لإعادة العدّ"
                : "إغلاق الفرق كخطأ إدخال"}
          </Button>
        </>
      )}
    </div>
  );
}
