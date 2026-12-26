import { REGEXP_ONLY_DIGITS } from "input-otp";
import { KeyRound, ShieldCheck } from "lucide-react";
import { ACTION_LABELS } from "@shared/actionLabels";
import { Button } from "@/components/ui/button";
import { InputOTP, InputOTPGroup, InputOTPSlot } from "@/components/ui/input-otp";

export function CountPortalPinScreen({
  code,
  pin,
  authErr,
  isPending,
  onPinChange,
  onSubmitPin,
}: {
  code: string;
  pin: string;
  authErr: string | null;
  isPending: boolean;
  onPinChange: (nextPin: string) => void;
  onSubmitPin: (pinValue: string) => void;
}) {
  return (
    <div className="flex flex-1 flex-col items-center justify-center bg-[radial-gradient(ellipse_at_top,rgba(10,107,83,0.08),transparent_60%)] px-5 py-8">
      <div className="relative w-full max-w-sm overflow-hidden rounded-3xl border border-border/85 bg-card p-6 text-center shadow-[0_18px_42px_-16px_rgba(15,23,42,0.16)]">
        <span
          aria-hidden
          className="absolute inset-x-0 top-0 h-1 bg-gradient-to-l from-[#0A6B53] via-[#0E8A6B] to-[#C8940A]"
        />

        <div className="mb-4 flex flex-col items-center gap-2">
          <img
            src="/logo.png"
            alt="مكتبة ومطبعة العربية"
            className="h-12 w-auto object-contain"
          />
          <span className="text-xs font-extrabold text-[#0A6B53] dark:text-[#34D399]">
            مكتبة ومطبعة العربية
          </span>
        </div>

        <div className="mx-auto mb-3 grid size-14 place-items-center rounded-2xl border border-[#0A6B53]/20 bg-gradient-to-b from-background to-[#0A6B53]/10 shadow-2xs">
          <img
            src="/icons/home/inventory.webp"
            alt=""
            aria-hidden
            width={40}
            height={40}
            decoding="async"
            draggable={false}
            className="h-10 w-10 object-contain drop-shadow-xs"
          />
        </div>

        <p className="text-lg font-black text-foreground">بوابة جرد المخزون</p>
        <div className="mt-1.5 inline-flex items-center gap-1.5 rounded-full border border-border/80 bg-muted/55 px-3 py-1 text-xs font-bold text-muted-foreground">
          <span>جلسة</span>
          <span className="font-mono font-black text-foreground" dir="ltr">
            {code}
          </span>
        </div>

        <p className="mt-3.5 flex items-center justify-center gap-1.5 text-xs font-bold text-foreground">
          <KeyRound aria-hidden className="size-3.5 text-[#C8940A]" />
          <span>أدخل رمز الدخول (PIN) المكوّن من 4 أرقام</span>
        </p>

        <div dir="ltr" className="my-4">
          <InputOTP
            maxLength={4}
            value={pin}
            onChange={onPinChange}
            onComplete={(v: string) => onSubmitPin(v)}
            pattern={REGEXP_ONLY_DIGITS}
            inputMode="numeric"
            autoFocus
            disabled={isPending}
            containerClassName="justify-center"
          >
            <InputOTPGroup className="gap-2.5">
              {[0, 1, 2, 3].map((idx) => (
                <InputOTPSlot
                  key={idx}
                  index={idx}
                  className="h-14 w-14 rounded-2xl border-2 border-border/90 bg-muted/35 text-2xl font-black tabular-nums shadow-2xs transition-all first:rounded-l-2xl last:rounded-r-2xl data-[active=true]:border-[#0A6B53] data-[active=true]:bg-background data-[active=true]:ring-4 data-[active=true]:ring-[#0A6B53]/15"
                />
              ))}
            </InputOTPGroup>
          </InputOTP>
        </div>

        {authErr && (
          <p
            role="alert"
            className="mb-3 rounded-xl border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs font-bold text-destructive"
          >
            {authErr}
          </p>
        )}

        <Button
          size="lg"
          className="h-12 w-full rounded-xl bg-[#0A6B53] text-base font-extrabold text-white shadow-[0_8px_18px_-6px_rgba(10,107,83,0.45)] hover:bg-[#085743]"
          disabled={pin.length !== 4 || isPending}
          onClick={() => onSubmitPin(pin)}
        >
          {isPending ? ACTION_LABELS.verifying : "دخول"}
        </Button>

        <p className="mt-4 flex items-center justify-center gap-1 text-[11px] leading-relaxed text-muted-foreground">
          <ShieldCheck aria-hidden className="size-3.5 shrink-0 text-[#0A6B53] dark:text-[#34D399]" />
          <span>جلسة مقيّدة بمنطقتك — كل عدّة تُوثَّق باسمك ووقتها.</span>
        </p>
      </div>
    </div>
  );
}
