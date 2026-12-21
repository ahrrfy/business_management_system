import { Banknote, Split } from "lucide-react";
import { CardBrandLogos } from "@/components/ui/CardBrandLogos";
import { MoneyInput } from "@/components/form/MoneyInput";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { fmtAr } from "@/lib/money";
import type { SplitTenderDraft } from "./useSplitTender";
import { remainingTenderPart, tenderAmount } from "./splitTender";

export function SplitTenderButton({
  draft,
  due,
  disabled = false,
  reason,
  compact = false,
}: {
  draft: SplitTenderDraft;
  due: string;
  disabled?: boolean;
  reason?: string | null;
  compact?: boolean;
}) {
  const open = draft.editorOpen;
  const setOpen = draft.setEditorOpen;
  const total = draft.totals(due);
  return (
    <>
      <span title={reason ?? undefined}>
        <Button
          type="button"
          size="sm"
          data-compact-control={compact ? "" : undefined}
          className={compact ? "h-7 gap-1 px-2 text-[11px] font-bold" : undefined}
          variant={draft.active ? "default" : "outline"}
          disabled={disabled}
          onClick={() => {
            if (!draft.active) draft.enable(due);
            setOpen(true);
          }}
        >
          <Split aria-hidden className="size-3.5" />
          {draft.active
            ? `دفع مقسّم · ${fmtAr(draft.tendered)} د.ع`
            : compact
              ? "تقسيم الدفع"
              : "تقسيم الدفع (نقدي + بطاقة)"}
        </Button>
      </span>
      {open ? (
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent
          className="sm:max-w-lg max-h-[90dvh] overflow-y-auto"
          dir="rtl"
          data-split-tender-editor=""
        >
          <DialogHeader>
            <DialogTitle>تقسيم الدفع (نقدي + بطاقة)</DialogTitle>
            <DialogDescription>
              أدخل مبلغ النقد (يدخل الدرج) ومبلغ البطاقة مع مرجع الجهاز المؤكّد.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            {draft.parts.map((part, index) => {
              const isCash = part.method === "CASH";
              return (
                <section
                  key={part.id}
                  className={
                    isCash
                      ? "rounded-lg border-2 border-[var(--pos-cash)]/40 bg-[var(--pos-cash-soft)] p-3 space-y-2"
                      : "rounded-lg border-2 border-[var(--pos-card-pay)]/40 bg-[var(--pos-card-pay-soft)] p-3 space-y-2"
                  }
                  aria-label={`الدفعة ${index + 1}`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span
                      className={
                        isCash
                          ? "inline-flex items-center gap-1.5 rounded-md bg-[var(--pos-cash)] px-2.5 py-1 text-xs font-black text-white"
                          : "inline-flex items-center gap-1.5 rounded-md bg-[var(--pos-card-pay)] px-2.5 py-1 text-xs font-black text-white"
                      }
                    >
                      {isCash ? (
                        <>
                          <Banknote aria-hidden className="size-3.5" />
                          <span>نقدي (درج الكاشير)</span>
                        </>
                      ) : (
                        <>
                          <CardBrandLogos size="xs" pill />
                          <span>بطاقة (جهاز الدفع)</span>
                        </>
                      )}
                    </span>
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={draft.pendingId != null}
                      onClick={() =>
                        draft.update(part.id, {
                          amount: remainingTenderPart(draft.parts, due, part.id),
                        })
                      }
                    >
                      = المتبقي
                    </Button>
                  </div>
                  {draft.proofAmount(part, index) !== tenderAmount(part.amount).toFixed(2) && (
                    <p className="text-xs font-bold">
                      القبض الفعلي مع الأجور:{" "}
                      <strong dir="ltr">{fmtAr(draft.proofAmount(part, index))}</strong> د.ع
                    </p>
                  )}
                  <div className="space-y-1">
                    <Label>المبلغ</Label>
                    <MoneyInput
                      ariaLabel={`مبلغ الدفعة ${index + 1}`}
                      value={part.amount}
                      onChange={(amount) => {
                        draft.update(part.id, { amount });
                        if (
                          index === 0 &&
                          draft.parts.length === 2 &&
                          draft.parts[1] &&
                          !draft.parts[1].proof?.confirmed
                        ) {
                          const nextParts = [
                            { ...part, amount },
                            draft.parts[1],
                          ];
                          draft.update(draft.parts[1].id, {
                            amount: remainingTenderPart(
                              nextParts,
                              due,
                              draft.parts[1].id,
                            ),
                          });
                        }
                      }}
                      disabled={draft.pendingId != null}
                    />
                  </div>
                  {!isCash && (
                    <div className="space-y-2">
                      <Label htmlFor={`split-ref-${part.id}`}>
                        رقم إيصال جهاز البطاقة (POS Reference)
                      </Label>
                      <div className="flex flex-wrap items-center gap-2">
                        <Input
                          id={`split-ref-${part.id}`}
                          dir="ltr"
                          className="flex-1 min-w-[160px]"
                          placeholder="رقم عملية البطاقة…"
                          value={part.reference}
                          maxLength={100}
                          disabled={draft.pendingId != null}
                          onChange={(event) =>
                            draft.update(part.id, { reference: event.target.value })
                          }
                        />
                        <Button
                          type="button"
                          size="sm"
                          variant={part.proof?.confirmed ? "secondary" : "default"}
                          disabled={
                            draft.pendingId != null ||
                            part.proof?.confirmed === true
                          }
                          onClick={() => void draft.confirm(part.id)}
                        >
                          {draft.pendingId === part.id
                            ? "جارٍ التحقق…"
                            : part.proof?.confirmed
                              ? "الدفعة مؤكدة"
                              : "تأكيد عملية البطاقة"}
                        </Button>
                      </div>
                    </div>
                  )}
                </section>
              );
            })}
          </div>
          <div className="rounded-md border bg-muted/30 p-3 text-sm space-y-1">
            <div className="flex justify-between">
              <span>المستحق الآن:</span>
              <b dir="ltr">{fmtAr(due)} د.ع</b>
            </div>
            <div className="flex justify-between">
              <span>مجموع الدفعات:</span>
              <b dir="ltr">{fmtAr(draft.tendered)} د.ع</b>
            </div>
            {total.change.gt(0) ? (
              <div className="flex justify-between text-money-positive">
                <span>الفكة من النقد:</span>
                <b dir="ltr">{fmtAr(total.change.toFixed(2))} د.ع</b>
              </div>
            ) : (
              <div className="flex justify-between">
                <span>المتبقي:</span>
                <b dir="ltr">{fmtAr(total.remaining.toFixed(2))} د.ع</b>
              </div>
            )}
          </div>
          {draft.error && (
            <p role="alert" className="text-sm text-destructive font-bold">
              {draft.error}
            </p>
          )}
          <DialogFooter className="flex-wrap gap-2">
            <Button
              variant="outline"
              disabled={draft.pendingId != null}
              onClick={() => {
                draft.reset();
                setOpen(false);
              }}
            >
              إلغاء التقسيم
            </Button>
            <Button
              disabled={draft.pendingId != null}
              onClick={() => {
                if (draft.payments(due)) setOpen(false);
              }}
            >
              اعتماد التقسيم
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      ) : null}
    </>
  );
}
