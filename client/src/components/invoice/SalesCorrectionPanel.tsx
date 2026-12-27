/**
 * لوحة «التصحيح الكامل» لفاتورة البيع — مستخرَجة من SalesInvoiceNew (حارس حجم الصفحة).
 *
 * قرار المالك: الموظّف يعدّل الفاتورة كأنّها جديدة ثم يحفظ؛ النظام يستنتج التسوية من الفرق
 * (كان/أصبح) ولا يطلب لوحة تسوية لكلّ إيصال. هنا عرضٌ للقراءة فقط + مفتاحٌ واحد اختياريّ
 * «استُلم فعلاً / لم يُستلم» لتصحيح الاستنتاج حين يخطئ. لا منطق ماليّ — الخادم هو الحكم.
 */
import { useState } from "react";
import { FileWarning } from "lucide-react";
import { D, fmt, moneyInput, round2 } from "@/lib/money";
import { notify } from "@/lib/notify";
import { getDeviceCode } from "@/lib/offline/outbox";
import { trpc } from "@/lib/trpc";
import { MoneyInput } from "@/components/form/MoneyInput";
import { PaymentReferenceField } from "@/components/pos/PaymentReferenceField";
import { SplitTenderButton } from "@/components/payments/SplitTenderButton";
import type { SplitTenderDraft } from "@/components/payments/useSplitTender";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { isPosPaymentMethodEnabled } from "@shared/posPaymentPolicy";
import { summarizeTenderLegs } from "@shared/tenderBreakdown";
import { PAYMENT_METHODS, PAYMENT_TERMS, type PaymentMethod, type PaymentTerm } from "./types";
import type { PriorReceiptMode } from "./priorReceipt";

export interface CorrectionExternalProof {
  attemptId: number;
  deviceId: string;
  reference: string;
  amount: string;
}

export {
  resolvePriorReceipt,
  computeOriginalCashRefundCap,
  type PriorReceiptMode,
} from "./priorReceipt";

/** Preview only; the server revalidates the linked delivery state before replacing the invoice. */
export function isPendingCodCorrection(invoice: { paymentMode?: string | null; consignmentId?: number | null } | null | undefined): boolean {
  return invoice?.paymentMode === "COD" && invoice.consignmentId != null;
}

export function correctionOutstandingBlockReason(remaining: string, hasCustomer: boolean, pendingCod: boolean): string | null {
  return D(remaining).gt(0) && !hasCustomer && !pendingCod
    ? "المتبقّي بعد التحصيل المقترح ذمّة — اختر عميلاً أو اقترح تحصيل الفرق كاملاً."
    : null;
}

function CorrRow({ label, value, className }: { label: string; value: string; className?: string }) {
  return (
    <div className="flex items-center justify-between gap-2">
      <span className="text-muted-foreground">{label}</span>
      <span className={className ?? "font-semibold tabular-nums"} dir="ltr">{value}</span>
    </div>
  );
}

const termLabel = (t: PaymentTerm) => PAYMENT_TERMS.find((x) => x.value === t)?.label ?? t;

export interface SalesCorrectionPanelProps {
  original: { invoiceNumber?: string | null } | null;
  /** المقبوض المسجَّل على الأصل. */
  recordedPaid: ReturnType<typeof D>;
  /** ما استُلم فعلاً منه (بعد الاستنتاج/المفتاح) — أساس فرق التصحيح. */
  receivedPrior: ReturnType<typeof D>;
  receiptMode: PriorReceiptMode;
  setReceiptMode: (v: PriorReceiptMode) => void;
  inferredNotReceived: boolean;
  customerChanged: boolean;
  originalTerms: PaymentTerm;
  targetTerms: PaymentTerm;
  /** المالك النشط ينفّذ فوراً؛ غيره يرسل طلباً لمراجع مستقل. */
  ownerExecutes: boolean;
  grandTotal: string;
  reason: string;
  setReason: (v: string) => void;
  correctionKind: "REISSUE" | "EXCHANGE";
  allowedKinds?: readonly ("REISSUE" | "EXCHANGE")[];
  setCorrectionKind: (v: "REISSUE" | "EXCHANGE") => void;
  collectNow: string;
  setCollectNow: (v: string) => void;
  paymentMethod: PaymentMethod;
  setPaymentMethod: (v: PaymentMethod) => void;
  overpayHandling: "CREDIT" | "CASH_REFUND";
  setOverpayHandling: (v: "CREDIT" | "CASH_REFUND") => void;
  /** هل يغطّي صافي النقد المقبوض على الأصل مبلغ الفائض ليُسمح بصرفه نقداً من الدرج؟ */
  canCashRefundOverpay?: boolean;
  hasCustomer: boolean;
  pendingCod?: boolean;
  branchId?: number;
  fromReception?: boolean;
  canConfirmExternal?: boolean;
  splitTender?: SplitTenderDraft;
  corrCardProof?: CorrectionExternalProof | null;
  setCorrCardProof?: (v: CorrectionExternalProof | null) => void;
}

export function SalesCorrectionPanel(p: SalesCorrectionPanelProps) {
  const diff = D(p.grandTotal).minus(p.receivedPrior); // موجب=نقص يُحصَّل، سالب=فائض يُردّ/يُرصَّد
  const isShort = diff.gt(0);
  const isOver = diff.lt(0);
  const splitActive = Boolean(p.splitTender?.active);
  const splitDueStr = round2(diff.clamp(0, Infinity)).toFixed(2);
  const collect = splitActive && p.splitTender
    ? p.splitTender.totals(splitDueStr).applied
    : moneyInput(p.collectNow);
  const remainingCredit = isShort ? diff.minus(collect) : D("0");
  const notReceived = p.recordedPaid.minus(p.receivedPrior);
  const hasPrior = p.recordedPaid.gt(0);
  const totalReducedBelowRecorded = hasPrior && D(p.grandTotal).lt(p.recordedPaid);
  const cashRefundAllowed = p.canCashRefundOverpay !== false;
  const [corrRef, setCorrRef] = useState("");
  const [corrAttempt, setCorrAttempt] = useState<{ attemptId: number | null; requestId: string; deviceId: string; fingerprint: string } | null>(null);
  const extRouter = p.fromReception && trpc.reception ? trpc.reception : trpc.sales;
  const extInit = extRouter.initiateExternalPayment.useMutation();
  const extConf = extRouter.confirmExternalPayment.useMutation();

  const normalizedCollectStr = round2(collect.clamp(0, Infinity)).toFixed(2);
  const corrBranchKey = p.branchId != null && p.branchId > 0 ? String(p.branchId) : "unassigned";
  const corrFingerprint = `SALES_COLLECTION|${corrBranchKey}|${p.paymentMethod}|${normalizedCollectStr}|${corrRef.trim()}`;
  const corrConfirmed =
    p.corrCardProof != null &&
    p.corrCardProof.amount === normalizedCollectStr &&
    p.corrCardProof.reference === corrRef.trim();

  async function confirmCorrectionCard() {
    if (!p.canConfirmExternal) { notify.warn("تأكيد الدفع الخارجي غير مفوّض لحسابك."); return; }
    if (!p.branchId || !corrRef.trim() || !collect.gt(0)) { notify.err("أدخل مبلغ التحصيل ورقم إيصال البطاقة أولاً."); return; }
    try {
      const prior = corrAttempt?.fingerprint === corrFingerprint ? corrAttempt : null;
      const deviceId = prior?.deviceId ?? (await getDeviceCode());
      const requestId = prior?.requestId ?? crypto.randomUUID();
      let attemptId = prior?.attemptId ?? null;
      if (attemptId == null) {
        setCorrAttempt({ attemptId: null, requestId, deviceId, fingerprint: corrFingerprint });
        const init = await extInit.mutateAsync({ branchId: p.branchId, channel: "SALES_COLLECTION", method: "CARD", amount: normalizedCollectStr, reference: corrRef.trim(), requestId, deviceId });
        attemptId = init.attemptId;
        setCorrAttempt({ attemptId, requestId, deviceId, fingerprint: corrFingerprint });
      }
      await extConf.mutateAsync({ branchId: p.branchId, channel: "SALES_COLLECTION", attemptId, deviceId });
      p.setCorrCardProof?.({ attemptId, deviceId, reference: corrRef.trim(), amount: normalizedCollectStr });
      notify.ok("تأكّد دفع البطاقة لفرق التصحيح", `ثُبّت المرجع ${corrRef.trim()}`);
    } catch (e) {
      notify.err(e, "تعذّر تأكيد عملية البطاقة");
    }
  }

  return (
    <div dir="rtl" className="space-y-3 rounded-lg border border-primary/40 bg-primary/5 p-3 text-sm">
      <div className="flex items-center gap-2 font-bold text-primary">
        <FileWarning aria-hidden className="size-4 shrink-0" />
        <span>تصحيح موثَّق{p.original?.invoiceNumber ? ` — ${p.original.invoiceNumber}` : ""}</span>
      </div>
      <p className="text-xs leading-relaxed text-muted-foreground">
        {p.ownerExecutes
          ? "بصفتك المالك يُنفَّذ التصحيح عند الحفظ مباشرة: يُعكس الأصل وتصدر الفاتورة البديلة وتسوى الفروق في معاملة واحدة."
          : !hasPrior
            ? "لا يوجد مبلغ مقبوض على الأصل؛ لا استرداد مالي. يتحقّق الخادم عند الحفظ من أهلية التعديل المباشر، وتظهر الفاتورة الحالية بعد نجاحه."
            : "يحفظ النظام التعديل حسب صلاحيتك وحالة الفاتورة. إن احتاج اعتماداً يظهر رقم الطلب بوضوح، ولا يتحرك المال أو المخزون قبل تنفيذه."}
      </p>

      <div className="grid grid-cols-2 gap-2" role="radiogroup" aria-label="نوع العملية">
        {(!p.allowedKinds || p.allowedKinds.includes("REISSUE")) && <Button type="button" variant={p.correctionKind === "REISSUE" ? "default" : "outline"}
          onClick={() => p.setCorrectionKind("REISSUE")} aria-pressed={p.correctionKind === "REISSUE"}>
          تصحيح وإعادة إصدار
        </Button>}
        {(!p.allowedKinds || p.allowedKinds.includes("EXCHANGE")) && <Button type="button" variant={p.correctionKind === "EXCHANGE" ? "default" : "outline"}
          onClick={() => p.setCorrectionKind("EXCHANGE")} aria-pressed={p.correctionKind === "EXCHANGE"}>
          استبدال للعميل
        </Button>}
      </div>

      <div className="space-y-1">
        <Label htmlFor="sales-correction-reason" className="text-xs font-semibold">
          سبب التصحيح <span className="text-destructive">*</span>
        </Label>
        <Textarea id="sales-correction-reason" aria-label="سبب التصحيح" value={p.reason} onChange={(e) => p.setReason(e.target.value)} rows={2}
          placeholder="مثال: صُحِّحت الكمية بعد مراجعة الطلب" className="text-sm" />
      </div>

      {/* ملخّص كان/أصبح — للقراءة فقط؛ كلّ ما فيه مستنتَجٌ من تعديلات الفاتورة نفسها. */}
      <Card className="space-y-1 p-2 text-xs">
        <CorrRow label="شروط الدفع" value={p.pendingCod ? "عند الاستلام (COD)" : p.originalTerms === p.targetTerms
          ? termLabel(p.targetTerms)
          : `${termLabel(p.originalTerms)} ← ${termLabel(p.targetTerms)}`} className="font-semibold" />
        {p.customerChanged && <CorrRow label="العميل" value="تغيّر — يُنقل الحساب للعميل الجديد" className="font-semibold" />}
        <CorrRow label="مقبوضٌ مسجَّل على الأصل" value={fmt(p.recordedPaid.toString())} />
        {hasPrior && notReceived.gt(0) && (
          <CorrRow label="لم يُستلم فعلاً — يُعكس من ورديته" value={fmt(notReceived.toString())}
            className="font-bold tabular-nums text-money-negative" />
        )}
        {hasPrior && p.receivedPrior.gt(0) && (p.customerChanged || notReceived.gt(0)) && (
          <CorrRow label="مستلَمٌ يُحمَل إلى البديلة" value={fmt(p.receivedPrior.toString())} />
        )}
        <CorrRow label="إجمالي بعد التصحيح" value={fmt(p.grandTotal)} />
        <div className="my-1 h-px bg-border" />
        {diff.isZero() ? (
          <div className="font-semibold text-money-positive">لا فرق ماليّ — التصحيح متوازن.</div>
        ) : isShort ? (
          <CorrRow label={hasPrior ? "فرقٌ مستحقّ (نقص)" : "المطلوب من العميل بعد التعديل"} value={fmt(diff.toString())} className="font-bold tabular-nums text-money-negative" />
        ) : (
          <CorrRow label="فائضٌ للزبون" value={fmt(diff.abs().toString())} className="font-bold tabular-nums text-money-positive" />
        )}
      </Card>

      {hasPrior && (
        <div className="space-y-1.5">
          <Label className="text-xs font-semibold">المقبوض المسجَّل على الأصل</Label>
          <RadioGroup value={p.receiptMode} onValueChange={(v) => p.setReceiptMode(v as PriorReceiptMode)} className="gap-2">
            <label className="flex cursor-pointer items-center gap-2 text-xs">
              <RadioGroupItem value="AUTO" />
              {p.inferredNotReceived ? "يستنتجه النظام: لم يُستلم (صارت آجلة)" : "يستنتجه النظام: استُلم كامل المسجَّل"}
            </label>
            {totalReducedBelowRecorded && (
              <label className="flex cursor-pointer items-center gap-2 rounded-md border border-primary/30 bg-primary/10 px-2 py-1.5 text-xs font-semibold text-primary">
                <RadioGroupItem value="NET_AFTER_EDIT" />
                <span>
                  الزبون دفع الصافي بعد التعديل/الخصم فقط ({fmt(p.grandTotal)} د.ع — تصحيح الإيصال بلا خروج نقدي)
                </span>
              </label>
            )}
            <label className="flex cursor-pointer items-center gap-2 text-xs">
              <RadioGroupItem value="RECEIVED" /> استُلم كامل المسجَّل ({fmt(p.recordedPaid.toString())} د.ع)
            </label>
            <label className="flex cursor-pointer items-center gap-2 text-xs">
              <RadioGroupItem value="NOT_RECEIVED" /> لم يُستلم أي مبلغ (تحويل إلى ذمّة)
            </label>
          </RadioGroup>
          {notReceived.gt(0) && (
            <p className="text-xs text-muted-foreground">
              يُعلَّم الإيصال الأصليّ معكوساً بقيدٍ معاكس في ورديته؛ إن كانت مغلقة يُوثَّق تعديلٌ بعد الإغلاق يسدّ عجزها دون إعادة فتح تقرير Z.
            </p>
          )}
        </div>
      )}

      {isShort && (
        <div className="space-y-1.5">
          <Label className="text-xs font-semibold">قبض مبلغ مع التعديل (اختياري)</Label>
          <MoneyInput
            value={splitActive && p.splitTender ? p.splitTender.tendered : p.collectNow}
            onChange={(v) => { p.setCollectNow(v); p.setCorrCardProof?.(null); }}
            disabled={splitActive}
            placeholder="0"
            ariaLabel="قبض مبلغ مع التعديل"
          />
          {p.splitTender && (
            <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
              <SplitTenderButton draft={p.splitTender} due={splitDueStr} disabled={!p.branchId} />
              {splitActive && (
                <span className="text-xs font-bold text-primary">
                  {summarizeTenderLegs(p.splitTender.parts).compactSummaryAr}
                </span>
              )}
            </div>
          )}
          {!splitActive && collect.gt(0) && (
            <div className="space-y-1.5 pt-1">
              <Label className="text-xs font-semibold">طريقة القبض</Label>
              <div className="flex flex-wrap gap-1.5">
                {PAYMENT_METHODS.filter((m) => isPosPaymentMethodEnabled(m.value)).map((m) => {
                  const MIcon = m.icon;
                  const active = p.paymentMethod === m.value;
                  return (
                    <button key={m.value} type="button" onClick={() => { p.setPaymentMethod(m.value); p.setCorrCardProof?.(null); }} aria-pressed={active}
                      className={`flex items-center gap-1.5 rounded-md border px-2.5 py-1.5 text-xs font-bold transition outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                        active ? "border-primary bg-primary/10 text-primary" : "border-input bg-card text-foreground hover:bg-muted"
                      }`}>
                      <MIcon aria-hidden className="size-4" />
                      {m.label}
                    </button>
                  );
                })}
              </div>
              {p.paymentMethod !== "CASH" && (
                <div className="rounded-md border bg-card p-2.5">
                  <PaymentReferenceField
                    value={corrRef}
                    onChange={(val) => { setCorrRef(val); p.setCorrCardProof?.(null); }}
                    method={p.paymentMethod}
                    confirmed={corrConfirmed}
                    confirming={extInit.isPending || extConf.isPending}
                    onConfirm={() => void confirmCorrectionCard()}
                    inputId="sales-correction-card-reference"
                    colors={{ border: "var(--border)", muted: "var(--muted)", mutedFg: "var(--muted-foreground)", fg: "var(--foreground)", amber: "var(--sem-warn)", success: "var(--sem-pos)" }}
                  />
                </div>
              )}
            </div>
          )}
          {remainingCredit.gt(0) && (
            <p className={`text-xs ${p.hasCustomer || p.pendingCod ? "text-muted-foreground" : "text-destructive"}`}>
              {p.pendingCod
                ? "يبقى المبلغ مطلوباً عند التسليم عبر التوصيل؛ لا يُسجّل ذمّة على زبون عابر."
                : p.hasCustomer
                ? `المتبقّي ${fmt(remainingCredit.toString())} يُسجَّل ذمّةً على العميل.`
                : `المتبقّي ${fmt(remainingCredit.toString())} ذمّة — اختر عميلاً أو حصِّل الفرق كاملاً.`}
            </p>
          )}
        </div>
      )}

      {isOver && (
        <div className="space-y-1.5">
          <Label className="text-xs font-semibold">معالجة الفائض</Label>
          <RadioGroup value={p.overpayHandling} onValueChange={(v) => p.setOverpayHandling(v as "CREDIT" | "CASH_REFUND")} className="gap-2">
            <label className={`flex items-center gap-2 text-xs ${cashRefundAllowed ? "cursor-pointer" : "cursor-not-allowed opacity-50"}`}>
              <RadioGroupItem value="CASH_REFUND" disabled={!cashRefundAllowed} />
              <span>
                استرداد نقديّ من الدرج{!cashRefundAllowed ? " (غير متاح — الأصل غير نقدي)" : ""}
              </span>
            </label>
            <label className="flex cursor-pointer items-center gap-2 text-xs">
              <RadioGroupItem value="CREDIT" /> رصيدٌ دائنٌ للعميل
            </label>
          </RadioGroup>
          {!cashRefundAllowed && (
            <p className="text-xs text-[var(--sem-warn)]">
              الفاتورة الأصلية مدفوعة بغير النقد (بطاقة/حوالة) ولم يدخل درج النقد منها رصيدٌ يكفي للصرف؛ اختر «رصيد دائن للعميل» أو اختر أعلاه «الزبون دفع الصافي بعد التعديل/الخصم فقط» لتصحيح الإيصال بلا خروج نقدي.
            </p>
          )}
          {p.overpayHandling === "CREDIT" && !p.hasCustomer && (
            <p className="text-xs text-destructive">الرصيد الدائن يتطلّب عميلاً — اختر عميلاً أو اختر أعلاه «الزبون دفع الصافي بعد التعديل/الخصم فقط».</p>
          )}
          {p.overpayHandling === "CASH_REFUND" && cashRefundAllowed && (
            <p className="text-xs text-muted-foreground">
              {p.ownerExecutes
                ? "يُصرف الاسترداد من الدرج المفتوح الآن."
                : "يُردّ المقبوض المتبقي من درج ورديتك المفتوحة ضمن سقفك ورصيد الدرج. عند الحاجة إلى مراجعة يبقى الطلب بلا صرف حتى اعتماده."}
            </p>
          )}
        </div>
      )}
    </div>
  );
}
