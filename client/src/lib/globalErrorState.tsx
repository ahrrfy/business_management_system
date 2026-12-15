import { TRPCClientError } from "@trpc/client";
import { WifiOff, RotateCcw } from "lucide-react";
import { useSyncExternalStore } from "react";
import { Button } from "@/components/ui/button";
import { UNAUTHED_ERR_MSG } from "@shared/const";

/**
 * تصنيف أخطاء الشبكة/الاتصال العابرة (تبديل الكهرباء مع بقاء Wi-Fi متصلاً أو 502/503/504)
 * لتوجيهها لشريط حالة WAN هادئ بدل عاصفة تنبيهات Toast (H4).
 */
export function isTransientNetworkError(error: unknown): boolean {
  if (!error) return false;
  if (error instanceof TRPCClientError) {
    const httpStatus = (error.data as { httpStatus?: number } | null | undefined)?.httpStatus;
    if (httpStatus === 502 || httpStatus === 503 || httpStatus === 504) {
      return true;
    }
    const code = (error.data as { code?: string } | null | undefined)?.code;
    if (!code) {
      const msg = (error.message || "").toLowerCase();
      if (
        msg.includes("failed to fetch") ||
        msg.includes("networkerror") ||
        msg.includes("load failed") ||
        msg.includes("network request failed") ||
        msg.includes("err_network") ||
        msg.includes("timeout")
      ) {
        return true;
      }
    }
    return false;
  }
  if (error instanceof TypeError) {
    const msg = (error.message || "").toLowerCase();
    return (
      msg.includes("failed to fetch") ||
      msg.includes("networkerror") ||
      msg.includes("load failed")
    );
  }
  return false;
}

export function isSessionExpiredError(error: unknown): boolean {
  if (!(error instanceof TRPCClientError)) return false;
  const code = (error.data as { code?: string } | null | undefined)?.code;
  return (
    code === "UNAUTHORIZED" &&
    (error.message === UNAUTHED_ERR_MSG || error.message === "يجب تسجيل الدخول.")
  );
}

let consecutiveNetworkFailures = 0;
let lastQueryErrorToastAt = 0;
const listeners = new Set<() => void>();

function emit() {
  listeners.forEach((listener) => listener());
}

export function recordNetworkFailure(): void {
  consecutiveNetworkFailures += 1;
  emit();
}

export function recordNetworkSuccess(): void {
  if (consecutiveNetworkFailures === 0) return;
  consecutiveNetworkFailures = 0;
  emit();
}

export function getConsecutiveNetworkFailures(): number {
  return consecutiveNetworkFailures;
}

export function shouldEmitThrottledQueryErrorToast(
  nowMs: number = Date.now(),
  cooldownMs: number = 10_000,
): boolean {
  if (nowMs - lastQueryErrorToastAt < cooldownMs) return false;
  lastQueryErrorToastAt = nowMs;
  return true;
}

export function resetGlobalErrorStateForTest(): void {
  consecutiveNetworkFailures = 0;
  lastQueryErrorToastAt = 0;
  emit();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function GlobalNetworkBanner({
  hidden = false,
  onRetry,
}: {
  hidden?: boolean;
  onRetry: () => void;
}) {
  const failures = useSyncExternalStore(
    subscribe,
    getConsecutiveNetworkFailures,
    () => 0,
  );
  if (hidden || failures <= 0) return null;
  const severe = failures >= 3;
  return (
    <div
      role="status"
      aria-live="polite"
      dir="rtl"
      className={
        severe
          ? "fixed inset-x-0 top-0 z-[95] flex flex-wrap items-center justify-center gap-3 border-b border-destructive/50 bg-destructive px-4 py-2 text-xs font-bold text-destructive-foreground shadow-sm"
          : "fixed inset-x-0 top-0 z-[95] flex flex-wrap items-center justify-center gap-3 border-b border-[var(--sem-warn)]/40 bg-background/95 px-4 py-2 text-xs font-semibold text-foreground shadow-sm backdrop-blur"
      }
    >
      <span className="inline-flex items-center gap-1.5">
        <WifiOff aria-hidden className="size-3.5 shrink-0" />
        {severe
          ? "انقطاع مستمر في الاتصال بالخادم — تحقق من الإنترنت أو الكهرباء ثم أعد المحاولة"
          : "تقطع مؤقت في الاتصال بالخادم — جارٍ استعادة الاتصال…"}
      </span>
      <Button
        type="button"
        size="sm"
        variant={severe ? "secondary" : "outline"}
        className="h-6 px-2.5 text-[11px]"
        onClick={onRetry}
      >
        <RotateCcw aria-hidden className="ml-1 size-3" /> إعادة المحاولة الآن
      </Button>
    </div>
  );
}
