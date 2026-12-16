import { CheckCircle2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { fmtDateTime } from "@/lib/date";
import { CancelPendingCashDropButton } from "@/components/treasury/CancelPendingCashDropButton";

export interface PendingHandoverItem {
  id: number;
  referenceNumber: string | null;
  source: string;
  sourceEmployeeName?: string | null;
  sourceShiftId?: number | null;
  createdAt: Date | string;
  hasVarianceCount?: boolean;
  latestCountByUserId?: number | null;
}

export function PendingHandoverRow({
  handover,
  currentUserId,
  accepting,
  canAcceptHandover,
  acceptPending,
  onAccept,
}: {
  handover: PendingHandoverItem;
  currentUserId: number | null;
  accepting: boolean;
  canAcceptHandover: boolean;
  acceptPending: boolean;
  onAccept: () => void;
}) {
  const hasVarianceCount = Boolean(handover.hasVarianceCount);
  const sameUserAlreadyCounted =
    hasVarianceCount &&
    handover.latestCountByUserId != null &&
    currentUserId != null &&
    Number(handover.latestCountByUserId) === Number(currentUserId);

  return (
    <div className="flex flex-wrap items-center gap-3 rounded-md border bg-card px-3 py-2.5">
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-semibold tabular-nums" dir="ltr">
            {handover.referenceNumber}
          </span>
          <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground" dir="ltr">
            #{handover.id}
          </span>
          <span className="text-xs text-muted-foreground">
            {handover.source === "CASH_DROP" ? "سحب أثناء الوردية" : "تسليم إغلاق وردية"}
          </span>
          {hasVarianceCount && (
            <span className="rounded bg-[var(--sem-warn)]/15 px-1.5 py-0.5 text-xs font-bold text-[var(--sem-warn)]">
              مسجّل فرق عدّ — رقم المصدر #{handover.id}
            </span>
          )}
        </div>
        <div className="mt-1 text-xs text-muted-foreground">
          <div>
            الموظف الذي سُحب من ورديته:{" "}
            <span className="font-medium text-foreground">
              {handover.sourceEmployeeName ?? "غير مسجّل"}
            </span>
            {handover.sourceShiftId != null && <> · وردية #{handover.sourceShiftId}</>}
          </div>
          <div className="mt-0.5 tabular-nums" dir="ltr">
            وقت السحب: {fmtDateTime(handover.createdAt)}
          </div>
        </div>
      </div>
      <div className="text-xs text-muted-foreground">
        {sameUserAlreadyCounted
          ? "بانتظار مراجعة فرق العد أو إعادة الإسناد لمستلم مستقل"
          : "المبلغ المعلن مخفي حتى العد المستقل"}
      </div>
      <Button
        size="sm"
        onClick={onAccept}
        disabled={!canAcceptHandover || acceptPending || sameUserAlreadyCounted}
        title={sameUserAlreadyCounted ? "سجّلت فرق عدّ مسبقاً — يلزم معالجة قضية الفرق أو إعادة الإسناد" : undefined}
        className="gap-1.5"
      >
        <CheckCircle2 className="h-4 w-4" />
        {accepting ? "جارٍ القبول…" : "عدّ واستلام"}
      </Button>
      {!hasVarianceCount &&
        handover.source === "CASH_DROP" &&
        handover.referenceNumber?.startsWith("CD-") && (
          <CancelPendingCashDropButton
            inReceiptId={Number(handover.id)}
            referenceNumber={handover.referenceNumber}
          />
        )}
    </div>
  );
}
