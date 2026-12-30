import * as React from "react";
import {
  canonicalizeTrackingRef,
  hasArabicScannerLayoutOutput,
  unwrapBarcodeScanEnvelope,
} from "@shared/barcodeScanner";
import {
  UnifiedSearchInput,
  type UnifiedSearchInputProps,
} from "@/components/search/UnifiedSearchInput";
import { cn } from "@/lib/utils";

const IMMEDIATE_CANONICALIZE_RE =
  /[\u0660-\u0669\u06f0-\u06f9\u00ad\u061c\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/;
const AIM_PREFIX_RE = /^\][A-Za-z][A-Za-z0-9]/;
const SHIFTED_BRACKET_PREFIX_RE = /^[{}[\]]{1,4}[-|_]?\d/;

export interface TrackingBarcodeInputProps
  extends Omit<UnifiedSearchInputProps, "onChange" | "barcode" | "debounceMs"> {
  value: string;
  onChange?: (value: string) => void;
  /** مرادف اختياري لـ onChange للتوافق مع حقول النماذج */
  onValueChange?: (value: string) => void;
}

/**
 * حقل إدخال ومسح رقم تتبع / بوليصة شركة التوصيل داخل النوافذ المنبثقة والنماذج.
 * يفك ترميز قارئ الباركود الفيزيائي (HID) حتى عند ضبط لوحة المفاتيح على العربية،
 * ويطبّع الأرقام الهندية وروابط QR، ويمنع مفتاح Enter الملحق بالماسح من إغلاق النافذة أو إرسال النموذج بالخطأ.
 */
export const TrackingBarcodeInput = React.forwardRef<
  HTMLInputElement,
  TrackingBarcodeInputProps
>(function TrackingBarcodeInput(
  {
    value,
    onChange,
    onValueChange,
    onScan,
    onSubmit,
    onBlur,
    onKeyDown: externalOnKeyDown,
    placeholder = "امسح باركود بوليصة الشركة أو أدخل الرقم",
    clearButtonLabel = "مسح رقم التتبع",
    variant = "default",
    size = "default",
    dir = "ltr",
    maxLength = 100,
    scanMinLength = 2,
    f2Shortcut = false,
    wrapperClassName,
    inputClassName,
    ...rest
  },
  forwardedRef,
) {
  const latestValueRef = React.useRef(value);
  latestValueRef.current = value;
  const enterHandledRef = React.useRef(false);

  const emitChange = React.useCallback(
    (next: string) => {
      latestValueRef.current = next;
      (onChange ?? onValueChange)?.(next);
    },
    [onChange, onValueChange],
  );

  const handleRawChange = React.useCallback(
    (rawVal: string) => {
      if (!rawVal) {
        emitChange("");
        return;
      }
      const trimmed = rawVal.trim();
      const forceBracketPrefix = SHIFTED_BRACKET_PREFIX_RE.test(trimmed) && !AIM_PREFIX_RE.test(trimmed);
      if (
        AIM_PREFIX_RE.test(trimmed) ||
        IMMEDIATE_CANONICALIZE_RE.test(rawVal) ||
        hasArabicScannerLayoutOutput(rawVal) ||
        forceBracketPrefix ||
        unwrapBarcodeScanEnvelope(trimmed) !== trimmed
      ) {
        emitChange(
          canonicalizeTrackingRef(rawVal, {
            forcePhysicalBurstLayout: forceBracketPrefix,
          }),
        );
        return;
      }
      latestValueRef.current = rawVal;
      emitChange(rawVal);
    },
    [emitChange],
  );

  const handleScan = React.useCallback(
    (code: string) => {
      enterHandledRef.current = true;
      const clean = canonicalizeTrackingRef(code, {
        forcePhysicalBurstLayout: true,
      });
      emitChange(clean);
      if (onScan) {
        onScan(clean);
      } else {
        onSubmit?.(clean);
      }
    },
    [emitChange, onScan, onSubmit],
  );

  const handleKeyDown = React.useCallback(
    (e: React.KeyboardEvent<HTMLInputElement>) => {
      externalOnKeyDown?.(e);
      if (e.defaultPrevented) {
        if (e.key === "Enter") enterHandledRef.current = true;
        return;
      }

      if (e.key === "Escape" && e.currentTarget.value) {
        e.stopPropagation();
        return;
      }

      if (e.key === "Enter") {
        e.preventDefault();
        e.stopPropagation();
        enterHandledRef.current = true;
        const clean = canonicalizeTrackingRef(e.currentTarget.value);
        if (clean !== latestValueRef.current) {
          emitChange(clean);
        }
        onSubmit?.(clean);
      }
    },
    [emitChange, externalOnKeyDown, onSubmit],
  );

  const handleBlur = React.useCallback(
    (e: React.FocusEvent<HTMLInputElement>) => {
      const clean = canonicalizeTrackingRef(e.currentTarget.value);
      if (clean !== latestValueRef.current) {
        emitChange(clean);
      }
      onBlur?.(e);
    },
    [emitChange, onBlur],
  );

  return (
    <div
      className="w-full min-w-0"
      onKeyDownCapture={(e) => {
        if (e.key === "Enter") {
          enterHandledRef.current = false;
        }
      }}
      onKeyDown={(e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          e.stopPropagation();
          if (!enterHandledRef.current) {
            enterHandledRef.current = true;
            const current = latestValueRef.current;
            const forceBracketPrefix =
              SHIFTED_BRACKET_PREFIX_RE.test(current.trim()) &&
              !AIM_PREFIX_RE.test(current.trim());
            const clean = canonicalizeTrackingRef(current, {
              forcePhysicalBurstLayout: forceBracketPrefix,
            });
            if (clean !== current) {
              emitChange(clean);
            }
            if (onScan) {
              onScan(clean);
            } else {
              onSubmit?.(clean);
            }
          }
        }
      }}
    >
      <UnifiedSearchInput
        {...rest}
        ref={forwardedRef}
        value={value}
        onChange={handleRawChange}
        onScan={handleScan}
        onKeyDown={handleKeyDown}
        onBlur={handleBlur}
        barcode
        debounceMs={0}
        scanMinLength={scanMinLength}
        maxLength={maxLength}
        variant={variant}
        size={size}
        dir={dir}
        f2Shortcut={f2Shortcut}
        placeholder={placeholder}
        clearButtonLabel={clearButtonLabel}
        wrapperClassName={cn("min-w-0 w-full", wrapperClassName)}
        inputClassName={cn("font-mono", inputClassName)}
      />
    </div>
  );
});

export default TrackingBarcodeInput;
