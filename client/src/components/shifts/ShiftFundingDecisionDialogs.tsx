import { Check, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader } from "@/components/ui/card";
import { Textarea } from "@/components/ui/textarea";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from "@/components/ui/dialog";
import { fmt } from "@/lib/money";
import type { RouterOutputs } from "@/lib/trpc";
import { ACTION_LABELS } from "@shared/actionLabels";

type IncomingFundingRow = RouterOutputs["shifts"]["fundingRequests"][number];
type OutgoingFundingRow = RouterOutputs["shifts"]["fundingOutgoing"][number];

export function ShiftPendingFundingBanners({
  incoming,
  outgoing,
  isOwner,
  isRespondPending,
  isCancelPending,
  onAcceptIncoming,
  onRejectIncoming,
  onCancelOutgoing,
}: {
  incoming: readonly IncomingFundingRow[];
  outgoing: readonly OutgoingFundingRow[];
  isOwner: boolean;
  isRespondPending: boolean;
  isCancelPending: boolean;
  onAcceptIncoming: (requestReceiptId: number) => void;
  onRejectIncoming: (requestReceiptId: number) => void;
  onCancelOutgoing: (requestReceiptId: number) => void;
}) {
  return (
    <>
      {incoming.length > 0 && (
        <Card className="border-warning/50">
          <CardHeader className="pb-2">
            <div className="font-bold">عهد نقدية إضافية بانتظار استلامك</div>
            <p className="text-xs text-muted-foreground">
              لا تُضف العهدة إلى رصيد درجك إلا بعد أن تستلم النقد فعلياً وتضغط «استلمت».
            </p>
          </CardHeader>
          <CardContent className="space-y-2">
            {incoming.map((request) => (
              <div
                key={request.requestReceiptId}
                className="flex flex-col gap-3 rounded-lg border bg-background p-3 sm:flex-row sm:items-center sm:justify-between"
              >
                <div className="min-w-0 text-sm">
                  <div className="font-bold">
                    وردية #{request.shiftId} · {fmt(request.amount)} د.ع
                  </div>
                  <div className="mt-1 text-xs text-muted-foreground">
                    سلّمها: {request.requestedByName ?? `#${request.requestedBy}`} · {request.evidenceNote}
                  </div>
                  <div className="mt-1 text-xs text-muted-foreground">
                    المصدر:{" "}
                    {request.sourceKind === "TREASURY"
                      ? "خزينة الفرع"
                      : `سحب من درج وردية #${request.sourceShiftId}`}
                  </div>
                  {request.sourceReferenceNumber && (
                    <div className="mt-1 text-xs text-muted-foreground" dir="ltr">
                      {request.sourceReferenceNumber} · receipt #{request.sourceTreasuryReceiptId}
                    </div>
                  )}
                </div>
                <div className="flex shrink-0 gap-2">
                  <Button
                    size="sm"
                    disabled={isRespondPending}
                    onClick={() => onAcceptIncoming(request.requestReceiptId)}
                  >
                    <Check aria-hidden className="size-4" />
                    استلمت النقد
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={isRespondPending}
                    onClick={() => onRejectIncoming(request.requestReceiptId)}
                  >
                    <X aria-hidden className="size-4" />
                    رفض
                  </Button>
                </div>
              </div>
            ))}
          </CardContent>
        </Card>
      )}

      {isOwner && outgoing.length > 0 && (
        <Card>
          <CardHeader className="pb-2">
            <div className="font-bold">طلبات عهدة أرسلت ولم تُستلم بعد</div>
            <p className="text-xs text-muted-foreground">
              ما تزال صفريّة الأثر. يمكنك إلغاء الطلب إذا تعذّر التسليم؛ يتحرر إيصال السحب المرتبط إن وُجد.
            </p>
          </CardHeader>
          <CardContent className="space-y-2">
            {outgoing.map((request) => (
              <div
                key={request.requestReceiptId}
                className="flex flex-col gap-3 rounded-lg border bg-background p-3 sm:flex-row sm:items-center sm:justify-between"
              >
                <div className="min-w-0 text-sm">
                  <div className="font-bold">
                    وردية #{request.shiftId} — {request.targetUserName ?? `#${request.targetUserId}`} · {fmt(request.amount)} د.ع
                  </div>
                  <div className="mt-1 text-xs text-muted-foreground">
                    {request.sourceKind === "TREASURY"
                      ? "خزينة الفرع"
                      : `${request.sourceReferenceNumber} · سحب من درج وردية #${request.sourceShiftId}`}{" "}
                    · {request.evidenceNote}
                  </div>
                </div>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={isCancelPending}
                  onClick={() => onCancelOutgoing(request.requestReceiptId)}
                >
                  <X aria-hidden className="size-4" />
                  إلغاء الطلب
                </Button>
              </div>
            ))}
          </CardContent>
        </Card>
      )}
    </>
  );
}

export interface ShiftFundingDecisionDialogsProps {
  rejectFundingId: number | null;
  fundingRejectionReason: string;
  setFundingRejectionReason: (v: string) => void;
  onCloseReject: () => void;
  onConfirmReject: () => void;
  isRejectPending: boolean;

  cancelFundingId: number | null;
  fundingCancellationReason: string;
  setFundingCancellationReason: (v: string) => void;
  onCloseCancel: () => void;
  onConfirmCancel: () => void;
  isCancelPending: boolean;
}

export function ShiftFundingDecisionDialogs({
  rejectFundingId,
  fundingRejectionReason,
  setFundingRejectionReason,
  onCloseReject,
  onConfirmReject,
  isRejectPending,
  cancelFundingId,
  fundingCancellationReason,
  setFundingCancellationReason,
  onCloseCancel,
  onConfirmCancel,
  isCancelPending,
}: ShiftFundingDecisionDialogsProps) {
  return (
    <>
      <Dialog
        open={rejectFundingId != null}
        onOpenChange={(open) => {
          if (!open) onCloseReject();
        }}
      >
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>رفض استلام العهدة النقدية</DialogTitle>
          </DialogHeader>
          <div className="space-y-2">
            <label htmlFor="shift-funding-rejection" className="text-sm font-bold">
              سبب عدم الاستلام
            </label>
            <Textarea
              id="shift-funding-rejection"
              rows={3}
              maxLength={500}
              value={fundingRejectionReason}
              onChange={(event) => setFundingRejectionReason(event.target.value)}
              placeholder="لم أستلم النقد فعلياً أو المبلغ لا يطابق الطلب"
            />
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={onCloseReject}>
              رجوع
            </Button>
            <Button
              variant="destructive"
              disabled={isRejectPending || fundingRejectionReason.trim().length < 5}
              onClick={onConfirmReject}
            >
              {isRejectPending ? ACTION_LABELS.rejecting : "تأكيد الرفض بلا أثر نقدي"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog
        open={cancelFundingId != null}
        onOpenChange={(open) => {
          if (!open) onCloseCancel();
        }}
      >
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>إلغاء طلب تسليم العهدة</DialogTitle>
          </DialogHeader>
          <div className="space-y-2">
            <p className="text-xs text-muted-foreground">
              الإلغاء لا يغيّر الخزينة أو الدرج، ويعيد إتاحة سحب المصدر لطلب صحيح لاحقاً.
            </p>
            <label htmlFor="shift-funding-cancellation" className="text-sm font-bold">
              سبب الإلغاء
            </label>
            <Textarea
              id="shift-funding-cancellation"
              rows={3}
              maxLength={500}
              value={fundingCancellationReason}
              onChange={(event) => setFundingCancellationReason(event.target.value)}
              placeholder="تعذّر التسليم الفعلي أو لم تعد الوردية تحتاج المبلغ"
            />
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={onCloseCancel}>
              رجوع
            </Button>
            <Button
              variant="destructive"
              disabled={isCancelPending || fundingCancellationReason.trim().length < 5}
              onClick={onConfirmCancel}
            >
              {isCancelPending ? ACTION_LABELS.cancelling : "إلغاء الطلب بلا أثر نقدي"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
