import { useState } from "react";
import { RotateCcw } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { AppSelect } from "@/components/ui/AppSelect";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { trpc } from "@/lib/trpc";
import { notify } from "@/lib/notify";

export function AftercareFallbackRefundButton({
  receiptId,
  branchId,
  voucherLabel,
  onSuccess,
}: {
  receiptId: number;
  branchId?: number;
  voucherLabel: string;
  onSuccess: () => Promise<void> | void;
}) {
  const [open, setOpen] = useState(false);
  const [fallbackMode, setFallbackMode] = useState<"CASH" | "CUSTOMER_CREDIT">("CASH");
  const [cashBucket, setCashBucket] = useState<"TREASURY" | "DRAWER">("TREASURY");
  const [reason, setReason] = useState("");
  const mut = trpc.delivery.fulfillment.aftercare.rightsFallbackRefund.useMutation({
    onSuccess: async () => {
      notify.ok("تم تحويل الرد المرفوض بنجاح وإغلاق الإيصال المعلق");
      setOpen(false);
      setReason("");
      await onSuccess();
    },
    onError: (e) => notify.err(e),
  });

  return (
    <>
      <Button
        type="button"
        size="sm"
        variant="outline"
        onClick={() => setOpen(true)}
        className="gap-1.5"
      >
        <RotateCcw className="size-3.5" aria-hidden />
        تحويل الرد المرفوض (نقدي / رصيد عميل)
      </Button>
      <Dialog open={open} onOpenChange={(o) => { if (!mut.isPending) setOpen(o); }}>
        <DialogContent className="sm:max-w-md" dir="rtl">
          <DialogHeader>
            <DialogTitle>معالجة رد إلكتروني مرفوض — {voucherLabel}</DialogTitle>
            <DialogDescription>
              إذا رفض البنك أو المزود الرد على البطاقة الأصلية، حوّله هنا ذرياً إلى صرف نقدي أو رصيد دائن للعميل.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <div className="space-y-1">
              <Label htmlFor={`ac-fb-mode-${receiptId}`}>البديل المعتمد</Label>
              <AppSelect
                id={`ac-fb-mode-${receiptId}`}
                value={fallbackMode}
                onValueChange={(v) => setFallbackMode(v as "CASH" | "CUSTOMER_CREDIT")}
              >
                <option value="CASH">رد نقدي مباشر للعميل</option>
                <option value="CUSTOMER_CREDIT">إيداع رصيد دائن في حساب العميل</option>
              </AppSelect>
            </div>
            {fallbackMode === "CASH" && (
              <div className="space-y-1">
                <Label htmlFor={`ac-fb-bucket-${receiptId}`}>مصدر الصرف النقدي</Label>
                <AppSelect
                  id={`ac-fb-bucket-${receiptId}`}
                  value={cashBucket}
                  onValueChange={(v) => setCashBucket(v as "TREASURY" | "DRAWER")}
                >
                  <option value="TREASURY">الخزينة الإدارية</option>
                  <option value="DRAWER">درج الوردية المفتوحة</option>
                </AppSelect>
              </div>
            )}
            <div className="space-y-1">
              <Label htmlFor={`ac-fb-reason-${receiptId}`}>سبب رفض الرد الإلكتروني</Label>
              <Textarea
                id={`ac-fb-reason-${receiptId}`}
                rows={3}
                value={reason}
                onChange={(e) => setReason(e.target.value)}
                placeholder="مثال: البطاقة منتهية أو رفض البنك عكس العملية..."
              />
            </div>
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setOpen(false)} disabled={mut.isPending}>
              تراجع
            </Button>
            <Button
              type="button"
              disabled={mut.isPending || reason.trim().length < 5}
              onClick={() =>
                mut.mutate({
                  receiptId,
                  branchId,
                  reason: reason.trim(),
                  fallbackMode,
                  cashBucket: fallbackMode === "CASH" ? cashBucket : null,
                  clientRequestId: crypto.randomUUID(),
                })
              }
            >
              تأكيد التحويل
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
