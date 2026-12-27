import { useEffect, useRef, useState, type ChangeEvent, type ClipboardEvent } from "react";
import { cn } from "@/lib/utils";

/**
 * حقل هاتف عراقي لمسي موحّد (+964):
 * - يقبل الكتابة أو اللصق محلياً (`0770...` أو `770...`) أو دولياً (`+964770...` / `00964770...`)
 * - يطبع القيمة المنبعثة إلى الصيغة المحلية `07xxxxxxxxx` (11 رقماً) للحفاظ على توافق كل النماذج
 * - يعرض داخل الحقل 10 أرقام بعد `+964` (`770 123 4567`) بلمس مريح `h-11` بدل 11 مربعاً ضيقاً.
 */

const LEN = 11;
/** رقم موبايل عراقيّ: يبدأ بـ07 ويتكوّن من ١١ رقماً. (لا نُقيّد مُشغّلاً بعينه كي لا نرفض أرقاماً صحيحة.) */
export const isValidIqMobile = (d: string) => /^07\d{9}$/.test(d);

const asciiDigits = (value: string) => value
  .replace(/[٠-٩]/g, (digit) => String("٠١٢٣٤٥٦٧٨٩".indexOf(digit)))
  .replace(/[۰-۹]/g, (digit) => String("۰۱۲۳۴۵۶۷۸۹".indexOf(digit)))
  .replace(/\D/g, "");

/** يقبل اللصق محلياً أو دولياً ثم يعيد دائماً 07xxxxxxxxx للـ١١ خانة. */
export const toLocalIqMobileDigits = (value: string): string => {
  let digits = asciiDigits(value);
  if (digits.startsWith("00964")) digits = digits.slice(2);
  if (/^9647/.test(digits)) digits = `0${digits.slice(3)}`;
  else if (/^7\d{0,9}$/.test(digits)) digits = `0${digits}`;
  return digits.slice(0, LEN);
};

const toDisplayNational = (localOrRaw: string): string => {
  const local = toLocalIqMobileDigits(localOrRaw);
  const national = local.startsWith("0") ? local.slice(1) : local;
  return national.slice(0, 10);
};

const formatDisplayGroups = (national: string): string => {
  if (national.length <= 3) return national;
  if (national.length <= 6) return `${national.slice(0, 3)} ${national.slice(3)}`;
  return `${national.slice(0, 3)} ${national.slice(3, 6)} ${national.slice(6, 10)}`;
};

interface PhoneDigitsInputProps {
  id?: string;
  /** أرقامٌ فقط (حتى ١١). */
  value: string;
  onChange: (digits: string) => void;
  className?: string;
  ariaLabel?: string;
  "aria-label"?: string;
  "aria-describedby"?: string;
  compact?: boolean;
}

export function PhoneDigitsInput({
  id,
  value,
  onChange,
  className,
  ariaLabel,
  "aria-label": ariaLabelAttr,
  "aria-describedby": ariaDescribedBy,
  compact = false,
}: PhoneDigitsInputProps) {
  const [national, setNational] = useState<string>(() => toDisplayNational(value || ""));
  const emittedRef = useRef<string>(toLocalIqMobileDigits(value || ""));

  useEffect(() => {
    const compact = toLocalIqMobileDigits(value || "");
    if (compact !== emittedRef.current) {
      emittedRef.current = compact;
      setNational(toDisplayNational(compact));
    }
  }, [value]);

  const emitFromRaw = (raw: string) => {
    const local = toLocalIqMobileDigits(raw);
    const nextNational = toDisplayNational(local);
    setNational(nextNational);
    emittedRef.current = local;
    onChange(local);
  };

  const handleChange = (e: ChangeEvent<HTMLInputElement>) => {
    emitFromRaw(e.target.value);
  };

  const handlePaste = (e: ClipboardEvent<HTMLInputElement>) => {
    e.preventDefault();
    emitFromRaw(e.clipboardData.getData("text"));
  };

  const valid = isValidIqMobile(emittedRef.current || toLocalIqMobileDigits(national));

  return (
    <div
      dir="ltr"
      role="group"
      aria-label={ariaLabel ?? ariaLabelAttr ?? "رقم الهاتف العراقي"}
      className={cn("inline-flex items-center", className)}
    >
      <span
        aria-hidden
        className={cn(
          "inline-flex shrink-0 items-center rounded-l-[var(--ui-radius-control)] border border-r-0 px-2 font-mono text-xs font-black tabular-nums",
          compact ? "h-8" : "h-11",
          valid
            ? "border-[var(--sem-pos)] bg-[var(--sem-pos-bg)] text-[var(--sem-pos)]"
            : "border-input bg-muted/50 text-muted-foreground",
        )}
      >
        +964
      </span>
      <input
        id={id}
        type="tel"
        inputMode="numeric"
        autoComplete="tel-national"
        data-compact-control={compact ? "" : undefined}
        value={formatDisplayGroups(national)}
        placeholder="770 123 4567"
        aria-label={ariaLabel ?? ariaLabelAttr ?? "رقم الهاتف العراقي (10 أرقام بعد +964)"}
        aria-describedby={ariaDescribedBy}
        onChange={handleChange}
        onPaste={handlePaste}
        className={cn(
          "w-[162px] rounded-r-[var(--ui-radius-control)] border px-2 font-mono text-sm font-bold tracking-wide tabular-nums outline-none transition-[color,border-color,box-shadow] duration-150",
          compact ? "h-8" : "h-11",
          "focus-visible:border-[var(--macos-focus,#007aff)] focus-visible:ring-[3px] focus-visible:ring-[var(--macos-focus-ring,rgba(0,122,255,0.24))]",
          valid
            ? "border-[var(--sem-pos)] bg-[var(--sem-pos-bg)] text-[var(--sem-pos)]"
            : "border-input bg-[var(--macos-well-bg,var(--card))] text-foreground shadow-[var(--macos-well-shadow)]",
        )}
      />
    </div>
  );
}
