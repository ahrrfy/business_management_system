import { useState } from "react";
import { ACTION_LABELS } from "@shared/actionLabels";
import { CASH_BUCKET_LABELS } from "@shared/hr";
import { paymentMethodProse } from "@shared/terms";
import { AppSelect } from "@/components/ui/AppSelect";
import { Button } from "@/components/ui/button";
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
import { fmt } from "@/lib/money";
import { notify } from "@/lib/notify";
import { trpc, type RouterOutputs } from "@/lib/trpc";

type SpotBonusRow = RouterOutputs["hrEnterprise"]["spotBonuses"]["list"][number];
type ReturnPaymentMethod = "CASH" | "CARD" | "TRANSFER" | "WALLET";

export function SpotBonusReturnDialog({
  bonus,
  employeeId,
  isOwner,
  onClose,
}: {
  bonus: SpotBonusRow;
  employeeId: number;
  isOwner: boolean;
  onClose: () => void;
}) {
  const utils = trpc.useUtils();
  const [paymentMethod, setPaymentMethod] =
    useState<ReturnPaymentMethod>("CASH");
  const [cashBucket, setCashBucket] = useState<"TREASURY" | "DRAWER">(
    isOwner ? "TREASURY" : "DRAWER",
  );
  const [shiftIdText, setShiftIdText] = useState("");
  const [referenceNumber, setReferenceNumber] = useState("");
  const [cardLastFour, setCardLastFour] = useState("");
  const [reason, setReason] = useState("");
  const [clientRequestId] = useState(() => crypto.randomUUID());

  const returnCashMut = trpc.hrEnterprise.spotBonuses.returnCash.useMutation({
    onSuccess: async () => {
      notify.ok("تم استرداد المكافأة الفورية وتوثيق سند القبض والقيد العكسي");
      await utils.hrEnterprise.spotBonuses.list.invalidate({ employeeId });
      onClose();
    },
    onError: (err) => notify.err(err),
  });

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmedReason = reason.trim();
    if (trimmedReason.length < 3) {
      notify.err("يرجى إدخال سبب الاسترداد (3 أحرف على الأقل)");
      return;
    }
    const parsedShift =
      paymentMethod === "CASH" && cashBucket === "DRAWER" && shiftIdText.trim()
        ? Number(shiftIdText.trim())
        : null;
    returnCashMut.mutate({
      id: Number(bonus.id),
      paymentMethod,
      cashBucket: paymentMethod === "CASH" ? cashBucket : null,
      shiftId:
        parsedShift != null && Number.isInteger(parsedShift) && parsedShift > 0
          ? parsedShift
          : null,
      referenceNumber: referenceNumber.trim() || null,
      cardLastFour:
        paymentMethod === "CARD" && cardLastFour.trim()
          ? cardLastFour.trim()
          : null,
      reason: trimmedReason,
      clientRequestId,
    });
  };

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="sm:max-w-md">
        <form onSubmit={handleSubmit}>
          <DialogHeader>
            <DialogTitle>
              استرداد مكافأة مصروفة #{bonus.id} ({fmt(bonus.amount ?? 0)} د.ع)
            </DialogTitle>
          </DialogHeader>
          <div className="space-y-3 py-4 text-sm">
            <div className="space-y-1.5">
              <Label htmlFor="bonus-ret-method">طريقة قبض المبلغ المسترد</Label>
              <AppSelect
                id="bonus-ret-method"
                value={paymentMethod}
                onValueChange={(v) => setPaymentMethod(v as ReturnPaymentMethod)}
              >
                <option value="CASH">{paymentMethodProse("CASH")}</option>
                <option value="CARD">{paymentMethodProse("CARD")}</option>
                <option value="TRANSFER">
                  {paymentMethodProse("TRANSFER")}
                </option>
                <option value="WALLET">{paymentMethodProse("WALLET")}</option>
              </AppSelect>
            </div>

            {paymentMethod === "CASH" && (
              <>
                <div className="space-y-1.5">
                  <Label htmlFor="bonus-ret-bucket">وعاء النقد المستلم</Label>
                  <AppSelect
                    id="bonus-ret-bucket"
                    value={cashBucket}
                    onValueChange={(v) =>
                      setCashBucket(v as "TREASURY" | "DRAWER")
                    }
                  >
                    <option value="TREASURY">
                      {CASH_BUCKET_LABELS.TREASURY}
                    </option>
                    <option value="DRAWER">{CASH_BUCKET_LABELS.DRAWER}</option>
                  </AppSelect>
                </div>
                {cashBucket === "DRAWER" && (
                  <div className="space-y-1.5">
                    <Label htmlFor="bonus-ret-shift">
                      رقم الوردية المفتوحة (اتركه فارغاً لورديتك الحالية)
                    </Label>
                    <Input
                      id="bonus-ret-shift"
                      dir="ltr"
                      inputMode="numeric"
                      value={shiftIdText}
                      onChange={(e) => setShiftIdText(e.target.value)}
                      placeholder="تلقائي من ورديتك المفتوحة"
                    />
                  </div>
                )}
              </>
            )}

            {paymentMethod === "CARD" && (
              <div className="space-y-1.5">
                <Label htmlFor="bonus-ret-last4">آخر 4 أرقام من البطاقة</Label>
                <Input
                  id="bonus-ret-last4"
                  dir="ltr"
                  maxLength={4}
                  inputMode="numeric"
                  value={cardLastFour}
                  onChange={(e) => setCardLastFour(e.target.value)}
                  placeholder="1234"
                />
              </div>
            )}

            {paymentMethod !== "CASH" && (
              <div className="space-y-1.5">
                <Label htmlFor="bonus-ret-ref">رقم مرجع العملية</Label>
                <Input
                  id="bonus-ret-ref"
                  dir="ltr"
                  value={referenceNumber}
                  onChange={(e) => setReferenceNumber(e.target.value)}
                  placeholder="TRX-..."
                  required={paymentMethod !== "CARD"}
                />
              </div>
            )}

            <div className="space-y-1.5">
              <Label htmlFor="bonus-ret-reason">سبب الاسترداد الموثّق</Label>
              <Textarea
                id="bonus-ret-reason"
                value={reason}
                onChange={(e) => setReason(e.target.value)}
                rows={2}
                placeholder="إرجاع المبلغ لخطأ في الاحتساب أو عدول القرار..."
                required
              />
            </div>
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose}>
              إلغاء
            </Button>
            <Button type="submit" disabled={returnCashMut.isPending}>
              {returnCashMut.isPending
                ? ACTION_LABELS.saving
                : "تأكيد الاسترداد"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
