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
    !splitTender?.active &&
    !deferred &&
    !hasCustom &&
    !props.orderDelivery &&
    paid <= 0 &&
    !props.payInput.trim();
  const showCodButton = !splitTender?.active && !deferred;
  const effectiveUpfrontPaid = paid + (props.upfrontExtra ?? 0);
  const codAlreadyFullyPaid =
    props.expectedNow > 0 &&
    props.remaining <= 0 &&
    effectiveUpfrontPaid >= props.expectedNow;
  const codNeedsExternalProof = effectiveUpfrontPaid > 0 || props.payInput.trim() !== "" || props.heldDelivery > 0;
  const canCod = !baseDisabled && !codAlreadyFullyPaid && (!codNeedsExternalProof || externalProofConfirmed);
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
            codAlreadyFullyPaid
              ? "المبلغ مغطّى بالكامل — اضغط «حفظ الفاتورة وطباعة» لإتمام البيع"
              : props.orderDelivery
                ? "تثبيت الطلب للتوصيل مع تحصيل المتبقي عند الاستلام"
                : paid > 0
                  ? "تثبيت العربون المدخل وتجهيز الطلب للاستلام من المكتبة (الدفع عند الحضور)"
                  : "تجهيز الطلب للاستلام من المكتبة مع الدفع عند حضور الزبون"
          }
          className="inline-flex h-11 items-center justify-center gap-1.5 rounded-lg border-2 border-primary/80 bg-primary/5 px-3.5 text-xs font-black text-primary shadow-xs transition-colors hover:bg-primary/15 disabled:cursor-not-allowed disabled:border-transparent disabled:bg-muted disabled:text-muted-foreground disabled:shadow-none"
        >
          <BookmarkCheck aria-hidden className="size-4" />
          <span>
            {props.orderDelivery
              ? "تثبيت للتوصيل (الدفع عند الاستلام)"
              : "تجهيز للاستلام من المكتبة (الدفع عند الحضور)"}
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
