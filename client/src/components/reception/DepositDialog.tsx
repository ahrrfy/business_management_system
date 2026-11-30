import { paymentMethodLabels } from "@shared/terms";
// ش٤ — حوار قبض عربون على طلبٍ محفوظ (م٢: أيّ طريقة، والربح يبقى عند التسليم).
// المرآة الشاشيّة لخدمة reception.collectDeposit: وردية استقبالٍ مُلزَمة («سيدخل درجك أنت»
// للنقد وحده — I15: غير النقد يُسجَّل على الوردية للمحاسبة ولا يدخل الدرج)،
// مرجعٌ لغير النقد، مفتاح idempotency لكل فتح، وسند قبضٍ مطبوعٌ للزبون (ليس إيصال بيع).
import { useEffect, useState } from "react";
import Decimal from "decimal.js";
import { Banknote } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { MoneyInput } from "@/components/form/MoneyInput";
import { IntlPhoneInput } from "@/components/form/IntlPhoneInput";
import { trpc } from "@/lib/trpc";
import { cn } from "@/lib/utils";
import { notify } from "@/lib/notify";
import { printDepositReceipt } from "@/lib/printing/draftTicket";
import { ACTION_LABELS } from "@shared/actionLabels";
import { reservePrintWindow, releaseReservedPrintWindow } from "@/lib/printing/brand";
import { getDeviceCode } from "@/lib/offline/outbox";
import { isPosPaymentMethodEnabled, posPaymentRejectionMessage } from "@shared/posPaymentPolicy";
import { INBOUND_TELECOM_DISABLED_MESSAGE } from "@shared/inboundPaymentPolicy";
import { CardBrandLogos } from "@/components/ui/CardBrandLogos";

const D = (v: string | number) => new Decimal(v || 0);
const round2 = (v: Decimal) => v.toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
const fmt = (n: number | string) => Number(n).toLocaleString("en-US", { maximumFractionDigits: 0 });

const METHOD_LABEL: Record<"CASH" | "CARD", string> = paymentMethodLabels(["CASH", "CARD"] as const);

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
  onCollected: (collectedTotal: string) => void;
}) {
  const [amount, setAmount] = useState(suggestedAmount);
  const [method, setMethod] = useState<"CASH" | "CARD" | "TRANSFER" | "WALLET" | "TELECOM">("CASH");
  const [reference, setReference] = useState("");
  // ش٥: رصيد زين — تأكيدٌ ثانٍ صريح (لا مُثبِت خارجيّ) + هاتف مُرسِلٍ اختياريّ للتحويل المباشر.
  const [telecomConfirmed, setTelecomConfirmed] = useState(false);
  const [senderPhone, setSenderPhone] = useState("");
  const [clientRequestId] = useState(() => crypto.randomUUID());
  const [externalProof, setExternalProof] = useState<{ attemptId: number; deviceId: string; fingerprint: string } | null>(null);
  const [externalError, setExternalError] = useState<string | null>(null);
  const initiateExternalM = trpc.reception.initiateExternalPayment.useMutation();
  const confirmExternalM = trpc.reception.confirmExternalPayment.useMutation();

  useEffect(() => {
    if (!isPosPaymentMethodEnabled(method)) {
      setMethod("CASH");
      setReference("");
      setTelecomConfirmed(false);
      setSenderPhone("");
    }
  }, [method]);

  const remainingCap = round2(D(orderTotal).minus(D(heldTotal)));

  const collect = trpc.reception.collectDeposit.useMutation({
    onSuccess: (r) => {
      // I15: غير النقد لا يدخل الدرج — الوردية للمحاسبة فقط (مراجعة عدائية ٦/٨).
      const shiftNo = "shiftId" in r && r.shiftId ? r.shiftId : currentShiftId ?? "";
      notify.ok(
        `قُبض عربون ${fmt(amount)} د.ع على ${draftNumber}`,
        `إجمالي المقبوض على الطلب: ${fmt(r.collectedTotal)} د.ع — ${method === "CASH" ? `دخل درج وردية #${shiftNo}` : `سُجِّل على وردية #${shiftNo} (لا يدخل درج النقد)`}`,
      );
      onCollected(String(r.collectedTotal));
      void printDepositReceipt({
        draftNumber,
        date: new Date().toLocaleString("ar-IQ-u-nu-latn"),
        contactName,
        amount: round2(D(amount)).toFixed(2),
        methodLabel: (METHOD_LABEL as Record<string, string>)[method] ?? method,
        reference: method === "CASH" ? null : reference.trim(),
        collectedTotal: String(r.collectedTotal),
        orderTotal,
        cashierName,
      }).catch(() => notify.warn("تعذّرت طباعة سند القبض", "العملية مسجّلة — أعد الطباعة من سجلّ العرابين")).finally(() => releaseReservedPrintWindow());
      onClose();
    },
    onError: (e) => { releaseReservedPrintWindow(); notify.err(e); },
  });

  const needRef = method !== "CASH";
  const amountD = D(amount || 0);
  const exceeds = amountD.gt(remainingCap);
  const requiresExternalProof = method !== "CASH" && method !== "TELECOM";
  const expectedFingerprint = `${branchId}|${method}|${round2(amountD).toFixed(2)}|${reference.trim().toUpperCase()}`;
  const externalConfirmed = !requiresExternalProof || externalProof?.fingerprint === expectedFingerprint;
  const externalPending = initiateExternalM.isPending || confirmExternalM.isPending;

  async function handleConfirmExternal() {
    setExternalError(null);
    if (!requiresExternalProof || amountD.lte(0) || !reference.trim()) {
      setExternalError("ادخل مبلغ العربون ومرجع العملية اولا.");
      return;
    }
    try {
      const deviceId = await getDeviceCode();
      const initiated = await initiateExternalM.mutateAsync({
        branchId,
        method,
        channel: "PRINT_POS",
        amount: round2(amountD).toFixed(2),
        reference: reference.trim(),
        requestId: `${clientRequestId}:${method}:${round2(amountD).toFixed(2)}`,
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
          <Label className="text-[11px]">مبلغ العربون</Label>
          <MoneyInput value={amount} onChange={setAmount} ariaLabel="مبلغ العربون" className="h-10 text-sm font-bold" />
          {exceeds && (
            <p className="text-[11px] font-bold text-destructive" role="alert">
              يتجاوز المتبقّي من قيمة الطلب ({fmt(remainingCap.toNumber())} د.ع)
            </p>
          )}
        </div>
        <div className="grid grid-cols-2 gap-2">
          {(Object.keys(METHOD_LABEL) as Array<keyof typeof METHOD_LABEL>).map((v) => {
            const active = method === v;
            const isCash = v === "CASH";
            return (
              <button
                key={v}
                type="button"
                onClick={() => {
                  if (!isPosPaymentMethodEnabled(v)) return;
                  setMethod(v);
                  setTelecomConfirmed(false);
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
        {needRef && (
          <div className="space-y-2">
            <Input
              value={reference}
              onChange={(e) => { setReference(e.target.value); setExternalError(null); if (method === "TELECOM") setTelecomConfirmed(false); }}
              placeholder={
                method === "CARD" ? "رقم عملية البطاقة"
                : method === "WALLET" ? "رقم عملية المحفظة"
                : method === "TELECOM" ? "أرقام كارت شحن زين (الكود)"
                : "رقم مرجع التحويل"
              }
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
        {method === "TELECOM" && (
          <>
            {/* حارس حقول الهاتف: المكوّن الموحّد لا Input عارياً — يُثبّت +964 ويُطبّع الرقم،
                وهو ما يعتمده تطبيع E.164 خادمياً في قيد (رقم، يوم، مبلغ) لمنع تسجيلٍ مزدوج. */}
            <IntlPhoneInput
              value={senderPhone}
              onChange={setSenderPhone}
              ariaLabel="هاتف المُرسِل (اختياري — لتحويل الرصيد المباشر)"
              className="text-xs"
            />
            <label className="flex items-start gap-2 rounded-md border border-[var(--sem-warn)]/40 bg-[var(--sem-warn-bg)] px-2.5 py-1.5 text-[11px] font-bold text-[var(--sem-warn)]">
              <input
                type="checkbox"
                checked={telecomConfirmed}
                onChange={(e) => setTelecomConfirmed(e.target.checked)}
                className="mt-0.5 size-3.5"
              />
              <span>تحقّقتُ أن الرصيد وصل فعلاً — الكود يُقبل مرّةً واحدة ولا يدخل درج النقد.</span>
            </label>
          </>
        )}
        {/* I15: «سيدخل درجك» للنقد وحده — لغيره الوردية للمحاسبة ولا يدخل الدرج (لا تناقض مع سطر زين). */}
        <p className="rounded-md border border-[var(--sem-warn)]/40 bg-[var(--sem-warn-bg)] px-2.5 py-1.5 text-[11px] font-bold text-[var(--sem-warn)]">
          <Banknote aria-hidden className="me-1 inline size-3.5" />
          {method === "CASH" ? (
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
            disabled={collect.isPending || amountD.lte(0) || exceeds || (needRef && !reference.trim()) || !externalConfirmed || (method === "TELECOM" && !telecomConfirmed)}
            onClick={() => {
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
                telecomSenderPhone: method === "TELECOM" && senderPhone.trim() ? senderPhone.trim() : undefined,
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
