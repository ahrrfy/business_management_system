// حوارات إجراءات التوصيل (قيد التوصيل) — مستخرجة من DeliveryHub.tsx لخفض حجم الصفحة.
import { useState } from "react";
import { CheckCircle2, ShieldCheck, Undo2, XCircle } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { MoneyInput } from "@/components/form/MoneyInput";
import { fmt } from "@/lib/money";
import { cn } from "@/lib/utils";
import {
  SHORTFALL_REASONS,
  SHORTFALL_REASON_LABEL_AR,
  SHORTFALL_REASON_DESCRIPTION_AR,
  type ShortfallReason,
} from "@shared/shortfallReason";
import type { RouterOutputs } from "@/lib/trpc";
import { statementQueueRemaining } from "./companyStatementQueue";

type InTransitRow = RouterOutputs["delivery"]["inTransit"]["rows"][number];

// ───────────────────────── تأكيد التسليم بيد الكاشير ─────────────────────────

/**
 * حوار تأكيد التسليم — مساران مغلقان:
 *   ١) «قَبَض المطلوب كاملاً» — زرٌّ رئيسٌ بلا حقول.
 *   ٢) «مبلغ مختلف» — مبلغ + سبب عجز إلزاميّ من enum.
 */
export function StaffConfirmDialog({ row, pending, onCancel, onConfirm }: { row: InTransitRow; pending: boolean; onCancel: () => void; onConfirm: (collectedAmount: string, evidence: string, shortfallReason: ShortfallReason | undefined, handshakeOtp?: string) => void }) {
  const remaining = statementQueueRemaining(row).toNumber();
  const otpRequired = row.sourceType === "ONLINE_ORDER";
  const [mode, setMode] = useState<"exact" | "different">("exact");
  const [amount, setAmount] = useState(String(remaining));
  const [note, setNote] = useState("");
  const [handshakeOtp, setHandshakeOtp] = useState("");
  const [shortfallReason, setShortfallReason] = useState<ShortfallReason | "">("");
  const QUICK_NOTES = [
    "تأكيد هاتفي مباشر مع العميل",
    "رسالة واتساب موثقة من المندوب",
    "تسليم وتحصيل مباشر بالكاونتر",
  ];
  const amountTrimmed = amount.trim();
  const amountNum = Number(amountTrimmed);
  const isAmountValid = amountTrimmed !== "" && Number.isFinite(amountNum) && amountNum >= 0;
  const effectiveAmount = mode === "exact" ? remaining : (isAmountValid ? amountNum : 0);
  const diff = remaining - effectiveAmount;
  const isShort = diff > 0.005;
  const isOver = diff < -0.005;
  const otpValid = otpRequired
    ? /^\d{4}$/.test(handshakeOtp)
    : handshakeOtp.length === 0 || /^\d{4}$/.test(handshakeOtp);
  const noteValid = note.trim().length >= 3 || (otpRequired && /^\d{4}$/.test(handshakeOtp));
  const reasonRequired = mode === "different" && isShort;
  const reasonValid = !reasonRequired || (shortfallReason !== "" && SHORTFALL_REASONS.includes(shortfallReason as ShortfallReason));
  const canConfirm =
    !pending &&
    otpValid &&
    noteValid &&
    (mode === "exact" || (isAmountValid && !isOver)) &&
    reasonValid;

  const handleConfirm = () => {
    const finalEvidence = note.trim() || "تأكيد برمز تسليم العميل الموثق";
    const reasonArg = isShort && shortfallReason ? (shortfallReason as ShortfallReason) : undefined;
    if (handshakeOtp.length === 4) {
      onConfirm(effectiveAmount.toFixed(2), finalEvidence, reasonArg, handshakeOtp);
    } else {
      onConfirm(effectiveAmount.toFixed(2), finalEvidence, reasonArg);
    }
  };

  return (
    <div className="fixed inset-0 z-[100] flex items-center justify-center bg-[var(--pos-overlay)] p-4" role="dialog" aria-modal="true" aria-label={`تأكيد تسليم ${row.consignmentNumber}`} onClick={onCancel} dir="rtl">
      <div className="w-full max-w-md rounded-2xl bg-card p-5 shadow-xl" onClick={(e) => e.stopPropagation()}>
        <div className="mb-1 flex items-center gap-2 text-base font-bold text-[var(--sem-pos)]">
          <CheckCircle2 aria-hidden className="size-5" />
          تم التسليم — {row.consignmentNumber}
        </div>
        <p className="mb-3 text-xs leading-relaxed text-muted-foreground">
          سُلِّم الطردُ للزبون. المبلغُ يصير عهدةً على {row.partyName ?? "المندوب"} حتى تُوَرَّده لاحقاً في «تسوية المناديب». يُسجَّل التأكيدُ باسمك في سجلّ التدقيق.
        </p>
        <div className="mb-3 grid grid-cols-2 gap-2 rounded-lg border bg-muted/30 p-2 text-xs">
          <span className="text-muted-foreground">المطلوب تحصيله من الزبون</span>
          <span className="text-end font-black tabular-nums" dir="ltr">{fmt(String(remaining))} د.ع</span>
        </div>

        {/* اختيار المسار */}
        <div
          role="tablist"
          aria-label="مسار قبض المبلغ"
          className="mb-3 flex max-w-full flex-nowrap items-center gap-1 overflow-x-auto rounded-xl border border-border/75 bg-[var(--macos-trough-bg,var(--muted))] p-1 shadow-[var(--macos-trough-shadow)] backdrop-blur-lg [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
        >
          <button
            type="button"
            role="tab"
            aria-selected={mode === "exact"}
            onFocus={(e) => e.currentTarget.scrollIntoView?.({ block: "nearest", inline: "nearest" })}
            onClick={() => { setMode("exact"); setAmount(String(remaining)); setShortfallReason(""); }}
            className={cn(
              "min-h-9 flex-1 shrink-0 whitespace-nowrap rounded-lg border px-3 py-1.5 text-sm font-bold transition-[color,background-color,border-color,box-shadow,transform] duration-150 active:scale-[0.985] focus-visible:outline-none focus-visible:border-[var(--macos-focus)] focus-visible:ring-[3px] focus-visible:ring-[var(--macos-focus-ring)]",
              mode === "exact"
                ? "border-border/80 bg-[var(--macos-pill-bg,var(--card))] text-[var(--sem-pos)] shadow-[var(--macos-pill-shadow)] dark:border-[#2a3850]"
                : "border-transparent text-muted-foreground hover:text-foreground",
            )}
          >
            قَبَض المطلوب كاملاً
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={mode === "different"}
            onFocus={(e) => e.currentTarget.scrollIntoView?.({ block: "nearest", inline: "nearest" })}
            hidden={(row.shipmentInvoiceCount ?? 1) > 1}
            disabled={(row.shipmentInvoiceCount ?? 1) > 1}
            onClick={() => setMode("different")}
            className={cn(
              "min-h-9 flex-1 shrink-0 whitespace-nowrap rounded-lg border px-3 py-1.5 text-sm font-bold transition-[color,background-color,border-color,box-shadow,transform] duration-150 active:scale-[0.985] focus-visible:outline-none focus-visible:border-[var(--macos-focus)] focus-visible:ring-[3px] focus-visible:ring-[var(--macos-focus-ring)]",
              mode === "different"
                ? "border-border/80 bg-[var(--macos-pill-bg,var(--card))] text-[var(--sem-warn)] shadow-[var(--macos-pill-shadow)] dark:border-[#2a3850]"
                : "border-transparent text-muted-foreground hover:text-foreground",
            )}
          >
            مبلغ مختلف
          </button>
        </div>

        {mode === "different" && (
          <>
            <Label htmlFor="staff-amount" className="text-xs">المبلغ الذي قبضه المندوب فعلاً</Label>
            <div className="mb-3">
              <MoneyInput id="staff-amount" value={amount} onChange={(v) => setAmount(v)} ariaLabel="المبلغ المقبوض" />
            </div>
            {isOver && (
              <p className="mb-3 rounded-md border border-[var(--sem-neg)]/40 bg-[var(--sem-neg-bg)] p-2 text-xs font-medium text-[var(--sem-neg)]">
                المبلغ أكبر من المطلوب — تحقّق من الرقم أو استعمل مسار الفائض المستقلّ.
              </p>
            )}
            {isShort && (
              <>
                <div className="mb-3 rounded-md border border-[var(--sem-warn)]/40 bg-[var(--sem-warn-bg)] p-2 text-xs">
                  <div className="font-bold text-[var(--sem-warn)]">
                    عجزٌ في التحصيل: {fmt(String(diff))} د.ع
                  </div>
                  <div className="mt-0.5 text-muted-foreground">
                    سيُقيَّد هذا الفرق ذمّةً فوريّة على {row.partyName ?? "المندوب"} — لا يبقى على الزبون.
                  </div>
                </div>
                <Label className="text-xs">سبب العجز <span className="text-[var(--sem-neg)]">*</span></Label>
                <div className="mb-3 grid grid-cols-1 gap-1.5">
                  {SHORTFALL_REASONS.map((r) => (
                    <button
                      key={r}
                      type="button"
                      onClick={() => setShortfallReason(r)}
                      className={cn(
                        "flex items-start gap-2 rounded-md border p-2 text-start text-xs transition",
                        shortfallReason === r
                          ? "border-[var(--sem-warn)] bg-[var(--sem-warn-bg)]"
                          : "border-muted bg-muted/20 hover:bg-accent",
                      )}
                    >
                      <span className="mt-0.5 inline-block size-3 shrink-0 rounded-full border-2"
                        style={{
                          borderColor: shortfallReason === r ? "var(--sem-warn)" : "var(--muted-foreground)",
                          backgroundColor: shortfallReason === r ? "var(--sem-warn)" : "transparent",
                        }}
                      />
                      <div className="flex-1">
                        <div className="font-bold">{SHORTFALL_REASON_LABEL_AR[r]}</div>
                        <div className="text-muted-foreground">{SHORTFALL_REASON_DESCRIPTION_AR[r]}</div>
                      </div>
                    </button>
                  ))}
                </div>
              </>
            )}
          </>
        )}

        {otpRequired && (
          <div className="mb-3 rounded-xl border border-[var(--sem-info)]/40 bg-[var(--sem-info-bg)] p-2.5">
            <Label htmlFor="handshake-otp-input" className="text-xs font-bold text-foreground">
              رمز استلام الطلب (إلزامي لطلبات المتجر)
            </Label>
            <Input
              id="handshake-otp-input"
              value={handshakeOtp}
              onChange={(e) => setHandshakeOtp(e.target.value.replace(/\D/g, "").slice(0, 4))}
              placeholder="ادخل الرمز المكون من 4 ارقام من الزبون"
              maxLength={4}
              dir="ltr"
              className="mt-1 font-mono text-center tracking-widest text-sm font-black bg-background"
            />
          </div>
        )}

        <Label htmlFor="transit-confirm-note" className="text-xs">مصدر التأكيد (اختصار سريع أو نصّ حرّ)</Label>
        <div className="mb-2 flex flex-wrap gap-1.5">
          {QUICK_NOTES.map((n) => (
            <button key={n} type="button" onClick={() => setNote(n)} className={cn(
              "rounded-full px-2.5 py-1 text-xs font-medium transition",
              note === n ? "bg-[var(--sem-pos)] text-background" : "bg-muted text-muted-foreground hover:bg-accent",
            )}>{n}</button>
          ))}
        </div>
        <Input id="transit-confirm-note" aria-label="مصدر التأكيد" value={note} onChange={(e) => setNote(e.target.value)} placeholder="مثلاً: اتصال ٦:٤٥م من المندوب…" className="mb-4" />
        <div className="flex items-center justify-end gap-2">
          <Button variant="ghost" size="sm" onClick={onCancel} disabled={pending}>تراجع</Button>
          <Button size="sm" disabled={!canConfirm} onClick={handleConfirm}>
            {pending ? "جارٍ…" : "تأكيد التسليم"}
          </Button>
        </div>
      </div>
    </div>
  );
}

// ───────────────────────── تعذّر التسليم ─────────────────────────

const FAIL_REASONS = [
  "رفض العميل الاستلام",
  "العميل غير متوفّر",
  "عنوان خاطئ",
  "تعذّر التواصل",
  "طلب تأجيل التسليم",
];

export function FailReasonDialog({ count, pending, onCancel, onConfirm }: { count: number; pending: boolean; onCancel: () => void; onConfirm: (reason: string) => void }) {
  const [reason, setReason] = useState("");
  return (
    <div className="fixed inset-0 z-[100] flex items-center justify-center bg-[var(--pos-overlay)] p-4" role="dialog" aria-modal="true" aria-label="تسجيل تعذّر تسليم الطرد" onClick={onCancel} dir="rtl">
      <div className="w-full max-w-md rounded-2xl bg-card p-5 shadow-xl" onClick={(e) => e.stopPropagation()}>
        <div className="mb-1 flex items-center gap-2 text-base font-bold text-[var(--sem-danger)]">
          <XCircle aria-hidden className="size-5" />
          تعذّر تسليم {count > 1 ? `${count} طرداً` : "الطرد"}
        </div>
        <p className="mb-3 text-xs leading-relaxed text-muted-foreground">
          يُسجَّل السبب على كل طرد ويُوسَم متعذّراً. لا حركة مخزون ولا عكس فاتورة الآن — استلامُ الطرد وفحصه لاحقاً هما ما يُشغّلان العكس الكامل.
        </p>
        <div className="mb-2 flex flex-wrap gap-1.5">
          {FAIL_REASONS.map((r) => (
            <button key={r} type="button" onClick={() => setReason(r)} className={cn(
              "rounded-full px-2.5 py-1 text-xs font-medium transition",
              reason === r ? "bg-[var(--sem-danger)] text-background" : "bg-muted text-muted-foreground hover:bg-accent",
            )}>{r}</button>
          ))}
        </div>
        <Input
          aria-label="سبب تعذّر التسليم"
          value={reason}
          onChange={(e) => setReason(e.target.value)}
          placeholder="سبب تعذّر التسليم…"
          className="mb-4"
        />
        <div className="flex items-center justify-end gap-2">
          <Button variant="ghost" size="sm" onClick={onCancel} disabled={pending}>تراجع</Button>
          <Button
            size="sm"
            disabled={pending || reason.trim().length < 2}
            onClick={() => onConfirm(reason.trim())}
          >
            {pending ? "جارٍ…" : `تأكيد تعذّر ${count > 1 ? count : ""}`}
          </Button>
        </div>
      </div>
    </div>
  );
}

// ───────────────────────── إعلان رجوع ─────────────────────────

const DECLARE_REASONS = [
  "رفض العميل",
  "عنوان خاطئ",
  "لم يُعثر عليه",
  "تعذّر التواصل",
];

export function DeclareReturnDialog({ row, pending, onCancel, onConfirm }: { row: InTransitRow; pending: boolean; onCancel: () => void; onConfirm: (reason: string, statementNumber: string) => void }) {
  const [reason, setReason] = useState("");
  const [statementNumber, setStatementNumber] = useState("");
  return (
    <div className="fixed inset-0 z-[100] flex items-center justify-center bg-[var(--pos-overlay)] p-4" role="dialog" aria-modal="true" aria-label={`إعلان رجوع ${row.consignmentNumber ?? row.id}`} onClick={onCancel} dir="rtl">
      <div className="w-full max-w-md rounded-2xl bg-card p-5 shadow-xl" onClick={(e) => e.stopPropagation()}>
        <div className="mb-1 flex items-center gap-2 text-base font-bold text-[var(--sem-warn)]">
          <Undo2 aria-hidden className="size-5" />
          إعلان رجوع {row.consignmentNumber ?? `#${row.id}`}
        </div>
        <p className="mb-3 text-xs leading-relaxed text-muted-foreground">
          يُغلق توقّع التحصيل على الجهة فوراً، ويضع الطرد في «بانتظار المرتجع». لا تعود البضاعة للمخزون ولا تُرجَع الفاتورة — ذلك يقع عند الاستلام والفحص في الفرع.
        </p>
        <div className="mb-3 flex flex-wrap gap-1.5">
          {DECLARE_REASONS.map((r) => (
            <button key={r} type="button" onClick={() => setReason(r)} className={cn(
              "rounded-full px-2.5 py-1 text-xs font-medium transition",
              reason === r ? "bg-[var(--sem-warn)] text-background" : "bg-muted text-muted-foreground hover:bg-accent",
            )}>{r}</button>
          ))}
        </div>
        <Input aria-label="سبب إعلان الرجوع" value={reason} onChange={(e) => setReason(e.target.value)} placeholder="أو اكتب سبباً حرّاً…" className="mb-2" />
        <Label htmlFor="declare-stmt" className="text-xs">رقم كشف الشركة (اختياريّ)</Label>
        <Input id="declare-stmt" value={statementNumber} onChange={(e) => setStatementNumber(e.target.value)} dir="ltr" placeholder="STMT-…" className="mb-4" />
        <div className="flex items-center justify-end gap-2">
          <Button variant="ghost" size="sm" onClick={onCancel} disabled={pending}>تراجع</Button>
          <Button size="sm" disabled={pending || reason.trim().length < 3} onClick={() => onConfirm(reason.trim(), statementNumber.trim())}>
            {pending ? "جارٍ…" : "تأكيد إعلان الرجوع"}
          </Button>
        </div>
      </div>
    </div>
  );
}

// ───────────────────────── إثبات تسليم يدويّ ─────────────────────────

export function ManualProofDialog({
  row,
  pending,
  onCancel,
  onConfirm,
}: {
  row: InTransitRow;
  pending: boolean;
  onCancel: () => void;
  onConfirm: (
    collectedAmount: string,
    evidence: string,
    shortfallReason?: ShortfallReason,
  ) => void;
}) {
  const remaining = statementQueueRemaining(row).toNumber();
  const [amount, setAmount] = useState(String(remaining));
  const [evidence, setEvidence] = useState("");
  const [shortfallReason, setShortfallReason] = useState<ShortfallReason | "">("");
  const amountNum = Number(amount);
  const amountValid = amount.trim() !== "" && Number.isFinite(amountNum) && amountNum >= 0 && amountNum <= remaining + 0.005;
  const isShort = amountValid && remaining - amountNum > 0.005;
  const reasonValid =
    !isShort ||
    (shortfallReason !== "" &&
      SHORTFALL_REASONS.includes(shortfallReason as ShortfallReason));
  return (
    <div className="fixed inset-0 z-[100] flex items-center justify-center bg-[var(--pos-overlay)] p-4" role="dialog" aria-modal="true" aria-label={`إثبات تسليم يدوي ${row.consignmentNumber}`} onClick={onCancel} dir="rtl">
      <div className="w-full max-w-md rounded-2xl bg-card p-5 shadow-xl" onClick={(e) => e.stopPropagation()}>
        <div className="mb-1 flex items-center gap-2 text-base font-bold text-[var(--sem-info)]">
          <ShieldCheck aria-hidden className="size-5" />
          إثبات تسليم يدوي — {row.consignmentNumber}
        </div>
        <p className="mb-3 text-xs leading-relaxed text-muted-foreground">
          سلطة استثنائية للمدير: لطرد لا بوابة له ولا كشف بعد. يثبت التسليم بدليل مكتوب وتدون هوية الفاعل والدليل في سجل التدقيق. عند تحصيل مبلغ أقل من المطلوب يلزم اختيار سبب العجز ويقيد الفرق عجزاً على جهة التوصيل مع تبرئة ذمة العميل بالكامل.
        </p>
        <div className="mb-3 grid grid-cols-2 gap-2 rounded-lg border bg-muted/30 p-2 text-xs">
          <span className="text-muted-foreground">المطلوب تحصيله</span>
          <span className="text-end font-black tabular-nums" dir="ltr">{fmt(String(remaining))} د.ع</span>
        </div>
        <Label htmlFor="proof-amount" className="text-xs">المعلن تحصيله فعلا</Label>
        <div className="mb-3">
          <MoneyInput id="proof-amount" value={amount} onChange={(v) => setAmount(v)} ariaLabel="المبلغ المعلن تحصيله" />
        </div>
        {isShort && (
          <div className="mb-3 space-y-1.5 rounded-lg border border-[var(--sem-warn)]/40 bg-[var(--sem-warn-bg)]/50 p-2.5">
            <Label className="text-xs font-bold text-[var(--sem-warn)]">
              سبب نقص التحصيل ({fmt(String(Math.max(0, remaining - amountNum).toFixed(2)))} د.ع) *
            </Label>
            <div className="grid grid-cols-1 gap-1.5">
              {SHORTFALL_REASONS.map((r) => (
                <button
                  key={r}
                  type="button"
                  disabled={pending}
                  onClick={() => setShortfallReason(r)}
                  className={cn(
                    "rounded-lg border px-2.5 py-1.5 text-start text-xs transition",
                    shortfallReason === r
                      ? "border-[var(--sem-warn)] bg-[var(--sem-warn-bg)] font-bold text-[var(--sem-warn)]"
                      : "bg-card text-foreground hover:bg-muted",
                  )}
                >
                  <div>{SHORTFALL_REASON_LABEL_AR[r]}</div>
                  <div className="text-2xs text-muted-foreground">
                    {SHORTFALL_REASON_DESCRIPTION_AR[r]}
                  </div>
                </button>
              ))}
            </div>
          </div>
        )}
        <Label htmlFor="proof-ev" className="text-xs">الدليل (إلزامي — 4 حروف فأكثر)</Label>
        <Input id="proof-ev" value={evidence} onChange={(e) => setEvidence(e.target.value)} placeholder="مصدر الدليل — مكالمة/صورة/شهادة..." className="mb-4" />
        <div className="flex items-center justify-end gap-2">
          <Button variant="ghost" size="sm" onClick={onCancel} disabled={pending}>تراجع</Button>
          <Button
            size="sm"
            disabled={pending || evidence.trim().length < 4 || !amountValid || !reasonValid}
            onClick={() =>
              onConfirm(
                String(amountNum.toFixed(2)),
                evidence.trim(),
                isShort ? (shortfallReason as ShortfallReason) : undefined,
              )
            }
          >
            {pending ? "جارٍ…" : "تسجيل الإثبات"}
          </Button>
        </div>
      </div>
    </div>
  );
}
