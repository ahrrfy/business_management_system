import { BookmarkCheck, Check, Save } from "lucide-react";
import type { PaymentPanelProps } from "./PaymentPanel";

export function ReceptionPaymentActions(
  props: PaymentPanelProps & {
    submitAllowed: boolean;
    externalProofConfirmed?: boolean;
    noCollectionNow: boolean;
  },
) {
  const {
    splitTender,
    deferred,
    deferredAvailable,
    paid,
    hasCustom,
    submitting,
    cartEmpty,
    hasShift,
    submitAllowed,
    saveOnlyDisabled = false,
    saveOnlyDisabledReason,
    onSubmit,
  } = props;

  const externalProofConfirmed = props.externalProofConfirmed ?? true;
  const baseDisabled =
    !submitAllowed ||
    cartEmpty ||
    submitting ||
    !hasShift ||
    (deferred && !deferredAvailable);
  const implicitQuickFull =
    !splitTender?.active && !deferred && !hasCustom && paid <= 0 && !props.payInput.trim();
  const showCodButton = !splitTender?.active && !deferred;
  const codBlockedByDirectDeposit = !hasCustom && paid > 0;
  const codNeedsExternalProof = paid > 0 || props.payInput.trim() !== "" || props.heldDelivery > 0;
  const canCod = !baseDisabled && !codBlockedByDirectDeposit && (!codNeedsExternalProof || externalProofConfirmed);
  const canSaveOnly = !baseDisabled && !saveOnlyDisabled && externalProofConfirmed;
  const canPrimary = !baseDisabled && externalProofConfirmed;

  const primaryLabel = deferred
    ? "حفظ الفاتورة (آجل) وطباعة"
    : "حفظ الفاتورة وطباعة";

  return (
    <div className="ms-auto flex flex-wrap items-center gap-2">
      {showCodButton && (
        <button
          type="button"
          disabled={!canCod}
          onClick={() => onSubmit({ quickFullPay: false, isReservation: true })}
          title={
            codBlockedByDirectDeposit
              ? "امسح المبلغ المدفوع أو استخدم «حفظ الفاتورة» لتحصيل العربون المدخل"
              : hasCustom && paid > 0
                ? "حفظ بدون عربون وتأجيل كامل المبلغ للدفع عند الاستلام"
                : "تأكيد الطلب للدفع عند الاستلام أو عبر التوصيل"
          }
          className="inline-flex h-11 items-center justify-center gap-1.5 rounded-lg border-2 border-primary/80 bg-primary/5 px-3.5 text-xs font-black text-primary shadow-xs transition-colors hover:bg-primary/15 disabled:cursor-not-allowed disabled:border-transparent disabled:bg-muted disabled:text-muted-foreground disabled:shadow-none"
        >
          <BookmarkCheck aria-hidden className="size-4" />
          <span>
            {hasCustom && paid > 0
              ? "دفع عند الاستلام (بلا عربون)"
              : "الدفع عند الاستلام"}
          </span>
        </button>
      )}

      <button
        type="button"
        disabled={!canSaveOnly}
        onClick={() =>
          onSubmit({ quickFullPay: implicitQuickFull, skipPrint: true })
        }
        title={
          saveOnlyDisabled && saveOnlyDisabledReason
            ? saveOnlyDisabledReason
            : "حفظ العملية في النظام بدون طباعة إيصال"
        }
        className="inline-flex h-11 items-center justify-center gap-1.5 rounded-lg border-2 border-border bg-card px-3.5 text-xs font-black text-foreground shadow-xs transition-colors hover:border-primary/60 hover:bg-muted/60 disabled:cursor-not-allowed disabled:border-transparent disabled:bg-muted disabled:text-muted-foreground disabled:shadow-none"
      >
        <Save aria-hidden className="size-4" />
        <span>حفظ فقط</span>
      </button>

      <button
        type="button"
        disabled={!canPrimary}
        onClick={() => onSubmit({ quickFullPay: implicitQuickFull })}
        title={`${primaryLabel} (F4)`}
        className="inline-flex h-11 min-w-48 items-center justify-center gap-2 rounded-lg bg-[var(--pos-cash)] px-5 text-sm font-black text-white shadow-md transition-colors hover:opacity-95 disabled:cursor-not-allowed disabled:bg-muted disabled:text-muted-foreground disabled:shadow-none"
      >
        {submitting ? (
          "جارٍ الإرسال…"
        ) : (
          <>
            <Check aria-hidden className="size-4" />
            <span>{primaryLabel}</span>
            <kbd className="ms-1 rounded bg-white/25 px-1.5 py-0.5 font-mono text-[10px] font-extrabold text-white">
              F4
            </kbd>
          </>
        )}
      </button>
    </div>
  );
}
