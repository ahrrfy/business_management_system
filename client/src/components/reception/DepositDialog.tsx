import { paymentMethodLabels } from "@shared/terms";
// ش٤ — حوار قبض عربون على طلبٍ محفوظ (م٢: أيّ طريقة، والربح يبقى عند التسليم).
// المرآة الشاشيّة لخدمة reception.collectDeposit: وردية استقبالٍ مُلزَمة («سيدخل درجك أنت»
// للنقد وحده — I15: غير النقد يُسجَّل على الوردية للمحاسبة ولا يدخل الدرج)،
// مرجعٌ لغير النقد، مفتاح idempotency لكل فتح، وسند قبضٍ مطبوعٌ للزبون (ليس إيصال بيع).
import { useEffect, useRef, useState } from "react";
import Decimal from "decimal.js";
import { Banknote } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { MoneyInput } from "@/components/form/MoneyInput";
import { SplitTenderButton } from "@/components/payments/SplitTenderButton";
import { useSplitTender } from "@/components/payments/useSplitTender";
import { trpc } from "@/lib/trpc";
import { cn } from "@/lib/utils";
import { notify } from "@/lib/notify";
import { printDepositReceipt } from "@/lib/printing/draftTicket";
import { ACTION_LABELS } from "@shared/actionLabels";
import { reservePrintWindow, releaseReservedPrintWindow } from "@/lib/printing/brand";
import { getDeviceCode } from "@/lib/offline/outbox";
import {
  POS_ENABLED_PAYMENT_METHODS,
  isPosPaymentMethodEnabled,
  posPaymentRejectionMessage,
  type PosEnabledPaymentMethod,
} from "@shared/posPaymentPolicy";
import { summarizeTenderLegs, type TenderBreakdownLeg } from "@shared/tenderBreakdown";
import { CardBrandLogos } from "@/components/ui/CardBrandLogos";

const D = (v: string | number) => new Decimal(v || 0);
const round2 = (v: Decimal) => v.toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
const fmt = (n: number | string) => new Decimal(n || 0).toDecimalPlaces(0, Decimal.ROUND_HALF_UP).toFixed(0).replace(/\B(?=(\d{3})+(?!\d))/g, ",");

const METHOD_LABEL: Record<PosEnabledPaymentMethod, string> = paymentMethodLabels(POS_ENABLED_PAYMENT_METHODS);

export default function DepositDialog({
  branchId,
  draftId,
  draftNumber,
  contactName,
  orderTotal,
  heldTotal,
  suggestedAmount,
  currentShiftId,
  branchName,
  cashierName,
  onClose,
  onCollected,
}: {
  branchId: number;
  draftId: number;
  draftNumber: string;
  contactName?: string | null;
  orderTotal: string;
  heldTotal: string;
  suggestedAmount: string;
  currentShiftId: number | null;
  branchName: string;
  cashierName?: string | null;
  onClose: () => void;
  /** النجاح يعيد صافي المقبوض الجديد على الطلب — الشاشة تحدّث «مقبوض سلفاً» فوراً. */
  onCollected: (collectedTotal: string, hasNonCash?: boolean) => void;
}) {
  const [amount, setAmount] = useState(suggestedAmount);
  const [method, setMethod] = useState<PosEnabledPaymentMethod>("CASH");
  const [reference, setReference] = useState("");
  const [clientRequestId] = useState(() => crypto.randomUUID());
  const [externalProof, setExternalProof] = useState<{ attemptId: number; deviceId: string; fingerprint: string } | null>(null);
  const [externalError, setExternalError] = useState<string | null>(null);
  const lastSubmittedLegsRef = useRef<TenderBreakdownLeg[] | null>(null);
  const initiateExternalM = trpc.reception.initiateExternalPayment.useMutation();
  const confirmExternalM = trpc.reception.confirmExternalPayment.useMutation();
  const splitTender = useSplitTender({
    branchId,
    sessionKey: `deposit:${draftId}:${clientRequestId}`,
    channel: "RECEPTION",
    canConfirm: true,
    disabled: !branchId,
  });

  useEffect(() => {
    if (!isPosPaymentMethodEnabled(method)) {
      setMethod("CASH");
      setReference("");
    }
  }, [method]);

  const remainingCap = round2(D(orderTotal).minus(D(heldTotal)));
  const rawAmountD = D(amount || 0);
  const splitDueStr = round2(rawAmountD.gt(0) ? rawAmountD : remainingCap).toFixed(2);
  const splitTotals = splitTender.totals(splitDueStr);
  const effectiveAmountD = splitTender.active ? round2(D(splitTender.tendered)) : round2(rawAmountD);

  const collect = trpc.reception.collectDeposit.useMutation({
    onSuccess: (r) => {
      const shiftNo = "shiftId" in r && r.shiftId ? r.shiftId : currentShiftId ?? "";
      const legs = lastSubmittedLegsRef.current ?? [
        {
          method,
          amount: effectiveAmountD.toFixed(2),
          reference: method === "CASH" ? null : reference.trim(),
        },
      ];
      const legSummary = summarizeTenderLegs(legs);
      splitTender.reset(true);
      notify.ok(
        `قُبض عربون ${fmt(effectiveAmountD.toFixed(2))} د.ع على ${draftNumber}`,
        `إجمالي المقبوض على الطلب: ${fmt(r.collectedTotal)} د.ع — ${
          legSummary.isSplit
            ? `${legSummary.compactSummaryAr} (وردية #${shiftNo})`
            : method === "CASH"
              ? `دخل درج وردية #${shiftNo}`
              : `سُجِّل على وردية #${shiftNo} (لا يدخل درج النقد)`
        }`,
      );
      onCollected(
        String(r.collectedTotal),
        legs.some((l) => l.method !== "CASH"),
      );
      void printDepositReceipt({
        draftNumber,
        date: new Date().toLocaleString("ar-IQ-u-nu-latn"),
        contactName,
        amount: effectiveAmountD.toFixed(2),
        methodLabel: legSummary.isSplit
          ? "مقسّم (نقدي + بطاقة)"
          : (METHOD_LABEL[method] ?? method),
        paymentMethod: legSummary.effectiveMethod,
        reference: legSummary.isSplit
          ? (legSummary.cardReferences.join("، ") || null)
          : (method === "CASH" ? null : reference.trim()),
        payments: legs,
        shiftId: shiftNo || null,
        branchName,
        collectedTotal: String(r.collectedTotal),
        orderTotal,
        cashierName,
      }).catch(() => notify.warn("تعذّرت طباعة سند القبض", "العملية مسجّلة — أعد الطباعة من سجلّ العرابين")).finally(() => releaseReservedPrintWindow());
      onClose();
    },
    onError: (e) => { releaseReservedPrintWindow(); notify.err(e); },
  });

  const needRef = !splitTender.active && method !== "CASH";
  const amountD = effectiveAmountD;
  const exceeds = amountD.gt(remainingCap);
  const requiresExternalProof = !splitTender.active && method !== "CASH";
  const expectedFingerprint = `${branchId}|${method}|${round2(amountD).toFixed(2)}|${reference.trim().toUpperCase()}`;
  const externalConfirmed = !requiresExternalProof || externalProof?.fingerprint === expectedFingerprint;
  const externalPending = initiateExternalM.isPending || confirmExternalM.isPending || splitTender.pendingId != null;

  async function handleConfirmExternal() {
    setExternalError(null);
    if (!requiresExternalProof || amountD.lte(0) || !reference.trim()) {
      setExternalError("ادخل مبلغ العربون ومرجع العملية اولا.");
      return;
    }
    try {
      const deviceId = await getDeviceCode();
      const refKey = reference.trim().toUpperCase().replace(/[^A-Z0-9_-]/g, "").slice(0, 24);
      const initiated = await initiateExternalM.mutateAsync({
        branchId,
        method,
        channel: "PRINT_POS",
        amount: round2(amountD).toFixed(2),
        reference: reference.trim(),
        requestId: `${clientRequestId}:${method}:${round2(amountD).toFixed(2)}:${refKey}`,
        deviceId,
      });
      await confirmExternalM.mutateAsync({
        branchId,
        attemptId: initiated.attemptId,
        deviceId,
        channel: "PRINT_POS",
      });
      setExternalProof({ attemptId: initiated.attemptId, deviceId, fingerprint: expectedFingerprint });
    } catch (err) {
      setExternalError(err instanceof Error ? err.message : "تعذر تاكيد عملية الدفع الخارجي");
    }
  }

  return (
    <div className="fixed inset-0 z-50 grid place-items-center bg-black/40 p-4" dir="rtl" onClick={onClose}>
      <div className="w-full max-w-sm space-y-3 rounded-2xl bg-card p-4 shadow-2xl" onClick={(e) => e.stopPropagation()}>
        <h3 className="text-sm font-extrabold">قبض عربون — {draftNumber}</h3>
        <div className="flex items-center justify-between rounded-lg border bg-muted/40 px-3 py-2 text-xs">
          <span className="text-muted-foreground">قيمة الطلب</span>
          <span className="font-extrabold tabular-nums" dir="ltr">{fmt(orderTotal)} د.ع</span>
        </div>
        {D(heldTotal).gt(0) && (
          <div className="flex items-center justify-between rounded-lg border border-[var(--sem-warn)]/40 bg-[var(--sem-warn-bg)] px-3 py-2 text-xs">
            <span className="font-bold text-[var(--sem-warn)]">مقبوض سلفاً</span>
            <span className="font-extrabold tabular-nums text-[var(--sem-warn)]" dir="ltr">{fmt(heldTotal)} د.ع</span>
          </div>
        )}
        <div className="space-y-1">
          <Label className="text-xs">مبلغ العربون</Label>
          <MoneyInput
            value={splitTender.active ? splitTender.tendered : amount}
            onChange={setAmount}
            disabled={splitTender.active}
            ariaLabel="مبلغ العربون"
            className="h-10 text-sm font-bold"
          />
          {exceeds && (
            <p className="text-xs font-bold text-destructive" role="alert">
              يتجاوز المتبقّي من قيمة الطلب ({fmt(remainingCap.toFixed(2))} د.ع)
            </p>
          )}
        </div>
        <div className="grid grid-cols-2 gap-2">
          {POS_ENABLED_PAYMENT_METHODS.map((v) => {
            const active = !splitTender.active && method === v;
            const isCash = v === "CASH";
            return (
              <button
                key={v}
                type="button"
                onClick={() => {
                  if (!isPosPaymentMethodEnabled(v)) return;
                  splitTender.reset();
                  setMethod(v);
                }}
                disabled={!isPosPaymentMethodEnabled(v)}
                title={isPosPaymentMethodEnabled(v) ? METHOD_LABEL[v] : posPaymentRejectionMessage(v)}
                className={cn(
                  "inline-flex min-h-[42px] items-center justify-center gap-1.5 rounded-lg border-2 px-3 text-xs font-black transition-all",
                  !isPosPaymentMethodEnabled(v)
                    ? "cursor-not-allowed bg-muted/40 text-muted-foreground/45"
                    : isCash
                      ? active
                        ? "border-[var(--pos-cash)] bg-[var(--pos-cash)] text-white shadow-sm"
                        : "border-[var(--pos-cash)]/45 bg-[var(--pos-cash-soft)] text-[var(--pos-cash)]"
                      : active
                        ? "border-[var(--pos-card-pay)] bg-[var(--pos-card-pay)] text-white shadow-sm"
                        : "border-[var(--pos-card-pay)]/45 bg-[var(--pos-card-pay-soft)] text-[var(--pos-card-pay)]",
                )}
              >
                {v === "CARD" && <CardBrandLogos size="xs" pill={active} />}
                <span>{METHOD_LABEL[v]}</span>
              </button>
            );
          })}
        </div>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <SplitTenderButton
            draft={splitTender}
            due={splitDueStr}
            disabled={collect.isPending || remainingCap.lte(0)}
          />
          {splitTender.active && (
            <span className="text-xs font-bold text-primary">
              {summarizeTenderLegs(splitTender.parts).compactSummaryAr}
            </span>
          )}
        </div>
        {needRef && (
          <div className="space-y-2">
            <Input
              value={reference}
              onChange={(e) => { setReference(e.target.value); setExternalError(null); }}
              aria-label="رقم عملية البطاقة"
              placeholder="رقم عملية البطاقة"
              className="h-9 text-xs"
              dir="ltr"
            />
            {requiresExternalProof && (
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border px-2.5 py-1.5 text-xs">
                <span className="text-muted-foreground">
                  {externalConfirmed ? "تم تاكيد عملية الدفع على الجهاز" : "اكد نجاح عملية الدفع قبل حفظ السند"}
                </span>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={externalPending || externalConfirmed || amountD.lte(0) || !reference.trim()}
                  onClick={() => void handleConfirmExternal()}
                >
                  {externalConfirmed ? "الدفع مؤكد" : externalPending ? ACTION_LABELS.processing : "تاكيد الدفع"}
                </Button>
              </div>
            )}
            {externalError && (
              <p role="alert" className="text-xs font-bold text-destructive">{externalError}</p>
            )}
          </div>
        )}
        {/* I15: «سيدخل درجك» للنقد وحده — لغيره الوردية للمحاسبة ولا يدخل الدرج. */}
        <p className="rounded-md border border-[var(--sem-warn)]/40 bg-[var(--sem-warn-bg)] px-2.5 py-1.5 text-2xs font-bold text-[var(--sem-warn)]">
          <Banknote aria-hidden className="me-1 inline size-3.5" />
          {splitTender.active ? (
            <>
              يدخل النقد درجك ويُسجَّل مبلغ البطاقة على ورديتك{currentShiftId ? ` #${currentShiftId}` : " (لا وردية استقبال مفتوحة — سيُرفض)"} · {branchName}
            </>
          ) : method === "CASH" ? (
            <>
              سيدخل المبلغ <span className="underline">درجك أنت</span>
              {currentShiftId ? ` — وردية #${currentShiftId}` : " (لا وردية استقبال مفتوحة — سيُرفض)"} · {branchName}
            </>
          ) : (
            <>
              يُسجَّل على ورديتك{currentShiftId ? ` #${currentShiftId}` : " (لا وردية استقبال مفتوحة — سيُرفض)"} للمحاسبة — لا يدخل درج النقد · {branchName}
            </>
          )}
        </p>
        <div className="flex gap-2">
          <Button variant="outline" className="flex-1" onClick={onClose}>إلغاء</Button>
          <Button
            className="flex-1"
            disabled={
              collect.isPending ||
              amountD.lte(0) ||
              exceeds ||
              (splitTender.active
                ? splitTender.problem(splitDueStr) != null || splitTotals.change.gt(0)
                : (needRef && !reference.trim()) || !externalConfirmed)
            }
            onClick={() => {
              if (splitTender.active) {
                const rawLegs = splitTender.paymentsWithReference(splitDueStr);
                if (!rawLegs) return;
                const cleanLegs = rawLegs.map((leg) => ({
                  method: leg.method === "CARD" ? ("CARD" as const) : ("CASH" as const),
                  amount: leg.amount,
                  ...(leg.reference ? { reference: leg.reference } : {}),
                  ...(leg.externalPaymentAttemptId != null
                    ? { externalPaymentAttemptId: leg.externalPaymentAttemptId }
                    : {}),
                  ...(leg.externalPaymentDeviceId
                    ? { externalPaymentDeviceId: leg.externalPaymentDeviceId }
                    : {}),
                }));
                lastSubmittedLegsRef.current = cleanLegs;
                const single = cleanLegs.length === 1 ? cleanLegs[0] : null;
                reservePrintWindow();
                collect.mutate({
                  draftId,
                  amount: effectiveAmountD.toFixed(2),
                  method: single ? single.method : "CASH",
                  ...(single?.reference ? { reference: single.reference } : {}),
                  ...(single && single.method === "CARD"
                    ? {
                        externalPaymentAttemptId: single.externalPaymentAttemptId,
                        externalPaymentDeviceId: single.externalPaymentDeviceId,
                      }
                    : {}),
                  payments: cleanLegs,
                  clientRequestId,
                } as Parameters<typeof collect.mutate>[0]);
                return;
              }
              lastSubmittedLegsRef.current = [
                {
                  method,
                  amount: round2(amountD).toFixed(2),
                  reference: needRef ? reference.trim() : null,
                },
              ];
              reservePrintWindow();
              collect.mutate({
                draftId,
                amount: round2(amountD).toFixed(2),
                method,
                reference: needRef ? reference.trim() : undefined,
                ...(requiresExternalProof && externalProof
                  ? {
                      externalPaymentAttemptId: externalProof.attemptId,
                      externalPaymentDeviceId: externalProof.deviceId,
                    }
                  : {}),
                clientRequestId,
              });
            }}
          >
            {collect.isPending ? "جارٍ القبض…" : "قبض وطباعة سند"}
          </Button>
        </div>
      </div>
    </div>
  );
}
