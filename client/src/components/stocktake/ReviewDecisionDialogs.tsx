import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import type { RouterOutputs, trpc } from "@/lib/trpc";
import { ACTION_LABELS } from "@shared/actionLabels";
import { nf } from "./ReviewDisplay";
type Review = RouterOutputs["stocktakes"]["review"];
type Row = Review["rows"][number];
type Target = { variantId: number; label: string } | null;
type Pending = { isPending: boolean };
import { variantDisplayName } from "@shared/variantDisplay";
import { Mail, RefreshCw } from "lucide-react";
import { openWhatsApp } from "@/lib/whatsapp";
import { internalUrl } from "@/lib/siteHosts";
interface Props {
  conflictRow: Row | undefined;
  setConflictFor: (value: number | null) => void;
  canOperation: (path: string) => boolean;
  resolveConflict: Pick<
    ReturnType<typeof trpc.stocktakes.resolveConflict.useMutation>,
    "mutate" | "isPending"
  >;
  isOperational: boolean;
  sessionId: number;
  openRecount: (row: Row) => void;
  reopenFor: Target;
  setReopenFor: (target: Target) => void;
  reopenReason: string;
  setReopenReason: (value: string) => void;
  submitReopen: () => void;
  reopenItemReview: Pending;
  recountFor: Target;
  setRecountFor: (target: Target) => void;
  recountReason: string;
  setRecountReason: (value: string) => void;
  submitRecount: () => void;
  requestRecount: Pending;
  sessionMeta?: { code: string; name: string; waNotify: boolean };
}
export function ReviewDecisionDialogs({
  conflictRow,
  setConflictFor,
  canOperation,
  resolveConflict,
  isOperational,
  sessionId,
  openRecount,
  reopenFor,
  setReopenFor,
  reopenReason,
  setReopenReason,
  submitReopen,
  reopenItemReview,
  recountFor,
  setRecountFor,
  recountReason,
  setRecountReason,
  submitRecount,
  requestRecount,
  sessionMeta,
}: Props) {
  return (
    <>
      {/* حوار فصل تعارض العدَّين */}
      <Dialog
        open={conflictRow != null}
        onOpenChange={(o) => {
          if (!o) setConflictFor(null);
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>الفصل في تعارض عدَّين</DialogTitle>
            <DialogDescription>
              {conflictRow && (
                <>
                  المنتج{" "}
                  <b className="text-foreground">
                    {variantDisplayName(conflictRow)}
                  </b>{" "}
                  عُدّ مرتين بكميتين مختلفتين. اعتمد أحد العدَّين أو اطلب عدّاً
                  ثالثاً حاسماً — العدّان يبقيان موثّقَين في السجلّ أياً كان
                  القرار.
                </>
              )}
            </DialogDescription>
          </DialogHeader>
          {conflictRow?.conflict && (
            <div className="space-y-2">
              <div className="grid grid-cols-2 gap-2 text-center text-sm">
                <div className="rounded-lg border bg-muted/40 p-3">
                  <p className="text-xs text-muted-foreground">
                    العدّ الأول — {conflictRow.conflict.by1}
                  </p>
                  <p
                    className="font-mono text-2xl font-bold tabular-nums"
                    dir="ltr"
                  >
                    {nf(conflictRow.conflict.qty1)}
                  </p>
                </div>
                <div className="rounded-lg border bg-muted/40 p-3">
                  <p className="text-xs text-muted-foreground">
                    العدّ التحقّقي — {conflictRow.conflict.by2}
                  </p>
                  <p
                    className="font-mono text-2xl font-bold tabular-nums"
                    dir="ltr"
                  >
                    {nf(conflictRow.conflict.qty2)}
                  </p>
                </div>
              </div>
              <div className="grid grid-cols-2 gap-2">
                <Button
                  variant="outline"
                  disabled={
                    !canOperation("stocktakes.resolveConflict") ||
                    resolveConflict.isPending ||
                    !isOperational ||
                    !!conflictRow.reviewApproved
                  }
                  onClick={() =>
                    canOperation("stocktakes.resolveConflict") &&
                    resolveConflict.mutate({
                      sessionId,
                      variantId: conflictRow.variantId,
                      pick: "FIRST",
                    })
                  }
                >
                  اعتماد عدّ {conflictRow.conflict.by1}
                </Button>
                <Button
                  variant="outline"
                  disabled={
                    !canOperation("stocktakes.resolveConflict") ||
                    resolveConflict.isPending ||
                    !isOperational ||
                    !!conflictRow.reviewApproved
                  }
                  onClick={() =>
                    canOperation("stocktakes.resolveConflict") &&
                    resolveConflict.mutate({
                      sessionId,
                      variantId: conflictRow.variantId,
                      pick: "VERIFY",
                    })
                  }
                >
                  اعتماد عدّ {conflictRow.conflict.by2}
                </Button>
              </div>
              <Button
                variant="ghost"
                className="w-full text-[var(--sec3-ink)]"
                disabled={
                  !canOperation("stocktakes.requestRecount") ||
                  !isOperational ||
                  !!conflictRow.reviewApproved
                }
                onClick={() => {
                  const r = conflictRow;
                  setConflictFor(null);
                  openRecount(r);
                }}
              >
                <RefreshCw aria-hidden className="size-4" /> طلب عدّ ثالث حاسم
                (يمسح التعارض ويحلّ محلّ العدَّين)
              </Button>
            </div>
          )}
          <DialogFooter>
            <Button variant="ghost" onClick={() => setConflictFor(null)}>
              إغلاق
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* حوار إلغاء الاعتماد المرحلي — لا تعديل صامت لصف سبق توقيعه */}
      <Dialog
        open={reopenFor != null}
        onOpenChange={(o) => {
          if (!o) setReopenFor(null);
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>إلغاء الاعتماد المرحلي وإعادة الفتح</DialogTitle>
            <DialogDescription>
              سيعود المنتج <b className="text-foreground">{reopenFor?.label}</b>{" "}
              إلى قائمة المراجعة ويمكن بعدها تغيير القرار. لن يُنشأ طلب إعادة
              عدّ تلقائياً؛ استخدم «إعادة عدّ» إذا كانت الكمية نفسها موضع شك.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-1.5">
            <Label htmlFor="stocktake-reopen-reason">سبب إعادة الفتح (إلزامي — محفوظ داخل معاملة الجرد)</Label>
            <Textarea
              id="stocktake-reopen-reason"
              rows={2}
              value={reopenReason}
              onChange={(e) => setReopenReason(e.target.value)}
              placeholder="مثال: اكتشاف مستند استلام يحتاج إعادة فحص القرار"
            />
          </div>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setReopenFor(null)}>
              إلغاء
            </Button>
            <Button
              variant="destructive"
              onClick={submitReopen}
              disabled={
                !canOperation("stocktakes.reopenItemReview") ||
                reopenItemReview.isPending
              }
            >
              {reopenItemReview.isPending
                ? "جارٍ إعادة الفتح…"
                : "إلغاء الاعتماد وإعادة الفتح"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* حوار طلب إعادة العدّ — سبب إلزامي */}
      <Dialog
        open={recountFor != null}
        onOpenChange={(o) => {
          if (!o) setRecountFor(null);
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>طلب إعادة عدّ ثانية</DialogTitle>
            <DialogDescription>
              سيظهر المنتج{" "}
              <b className="text-foreground">{recountFor?.label}</b> كمهمة إعادة
              عدّ في شاشة العامل، دون كشف الرصيد الدفتري أو سبب الفرق له. عدّ
              الإعادة يحلّ محلّ العدّ الأول في الحساب.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-1.5">
            <Label htmlFor="stocktake-recount-reason">سبب الطلب (إلزامي — يُسجَّل في سجلّ التدقيق)</Label>
            <Textarea
              id="stocktake-recount-reason"
              rows={2}
              value={recountReason}
              onChange={(e) => setRecountReason(e.target.value)}
              placeholder="مثال: فرق عالي القيمة — تأكيد العدّ"
            />
          </div>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setRecountFor(null)}>
              إلغاء
            </Button>
            {sessionMeta?.waNotify && recountFor && (
              <Button
                variant="outline"
                className="text-[var(--brand-whatsapp)]"
                disabled={
                  !canOperation("stocktakes.requestRecount") ||
                  requestRecount.isPending ||
                  recountReason.trim().length < 3
                }
                onClick={() => {
                  const targetLabel = recountFor.label;
                  submitRecount();
                  openWhatsApp(
                    null,
                    [
                      "طلب اعادة عد في الجرد",
                      `الجلسة: ${sessionMeta.name} (${sessionMeta.code})`,
                      `الصنف: ${targetLabel}`,
                      `رابط شاشة العد: ${internalUrl(`/count/${sessionMeta.code}`)}`,
                      "يرجى فتح شاشة العد وتنفيذ مهمة اعادة العد الظاهرة اعلى الشاشة.",
                    ].join("\n"),
                  );
                }}
              >
                <Mail aria-hidden className="size-4" /> ارسال واشعار واتساب
              </Button>
            )}
            <Button
              onClick={submitRecount}
              disabled={
                !canOperation("stocktakes.requestRecount") ||
                requestRecount.isPending
              }
            >
              {requestRecount.isPending
                ? ACTION_LABELS.sending
                : "إرسال الطلب للعامل"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
