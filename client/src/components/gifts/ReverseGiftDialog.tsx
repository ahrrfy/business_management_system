import { useState } from "react";
import { Button } from "@/components/ui/button";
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
import { trpc } from "@/lib/trpc";
import { notify } from "@/lib/notify";

export function ReverseGiftDialog({
  gift,
  onClose,
  onSuccess,
}: {
  gift: { id: number; giftNumber: string; direction: "OUT" | "IN" } | null;
  onClose: () => void;
  onSuccess: () => void;
}) {
  const [reason, setReason] = useState("");
  const mut = trpc.gifts.reverseGift.useMutation({
    onSuccess: (res) => {
      notify.ok(`تم عكس سند الهدية (${res.giftNumber}) وتعديل المخزون والدفتر ذرياً`);
      setReason("");
      onClose();
      onSuccess();
    },
    onError: (e) => notify.err(e),
  });

  return (
    <Dialog open={gift != null} onOpenChange={(o) => { if (!o && !mut.isPending) { setReason(""); onClose(); } }}>
      <DialogContent className="sm:max-w-md" dir="rtl">
        <DialogHeader>
          <DialogTitle>عكس سند هدية معتمد — {gift?.giftNumber}</DialogTitle>
          <DialogDescription>
            {gift?.direction === "OUT"
              ? "سيعيد النظام البضاعة إلى المخزون ويعكس قيد تكلفة الهدايا ويحرر ميزانية الحملة."
              : "سيخرج النظام الكمية الواردة من المخزون (إن كانت قابلة للبيع) ويغلق السند كمعكوس."}
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-1.5">
          <Label htmlFor="reverse-gift-reason">سبب عكس الهدية (5 أحرف على الأقل)</Label>
          <Textarea
            id="reverse-gift-reason"
            rows={3}
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            placeholder="اكتب سبب عكس هذا السند..."
          />
        </div>
        <DialogFooter>
          <Button type="button" variant="outline" onClick={onClose} disabled={mut.isPending}>
            تراجع
          </Button>
          <Button
            type="button"
            variant="destructive"
            disabled={!gift || mut.isPending || reason.trim().length < 5}
            onClick={() => {
              if (!gift) return;
              mut.mutate({
                giftId: gift.id,
                reason: reason.trim(),
                clientRequestId: crypto.randomUUID(),
              });
            }}
          >
            تأكيد العكس
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
