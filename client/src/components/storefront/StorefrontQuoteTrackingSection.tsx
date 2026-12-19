import { formatQuantity } from "@/lib/money";
import { trpc, type RouterOutputs } from "@/lib/trpc";
import { ACTION_LABELS } from "@shared/actionLabels";
import { CheckCircle2, FileCheck2 } from "lucide-react";
import React, { useEffect, useRef, useState } from "react";

type QuoteTrackData = RouterOutputs["storefront"]["trackQuoteRequestByToken"];

function quoteRequestStatusLabel(st: string): string {
  if (st === "CONTACTED") return "جاري اعداد العرض الرسمي";
  if (st === "QUOTED") return "صدر عرض سعر رسمي";
  if (st === "CLOSED") return "مغلق / مكتمل";
  if (st === "CANCELLED") return "ملغى";
  return "بانتظار مراجعة مبيعات الشركات";
}

function officialQuoteStatusLabel(st: string): string {
  if (st === "SENT") return "مرسل وبانتظار اعتمادكم";
  if (st === "ACCEPTED") return "معتمد من قبلكم";
  if (st === "REJECTED") return "مرفوض";
  if (st === "EXPIRED") return "منتهي الصلاحية";
  if (st === "CONVERTED") return "حول الى فاتورة";
  return "قيد المراجعة";
}

export function StorefrontQuoteTrackingSection({
  trackToken,
  trackState,
  hasOrderResult,
  setTrackState,
}: {
  trackToken: string;
  trackState: "error" | "idle" | "loading" | "notfound";
  hasOrderResult: boolean;
  setTrackState: React.Dispatch<React.SetStateAction<"error" | "idle" | "loading" | "notfound">>;
}) {
  const [quoteResult, setQuoteResult] = useState<QuoteTrackData | null>(null);
  const [lookupBusy, setLookupBusy] = useState(false);
  const [actionNotice, setActionNotice] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const attemptedTokenRef = useRef<string | null>(null);

  const trackQuoteM = trpc.storefront.trackQuoteRequestByToken.useMutation();
  const acceptQuoteM = trpc.storefront.acceptQuoteRequestByToken.useMutation();

  useEffect(() => {
    const clean = trackToken.trim();
    if (!clean || hasOrderResult) {
      setQuoteResult(null);
      setActionNotice(null);
      setActionError(null);
      if (!clean) attemptedTokenRef.current = null;
      return;
    }
    if (attemptedTokenRef.current && attemptedTokenRef.current !== clean) {
      setQuoteResult(null);
      setActionNotice(null);
      setActionError(null);
      attemptedTokenRef.current = null;
    }
    if (
      trackState === "notfound" &&
      clean.length >= 60 &&
      clean.length <= 160 &&
      attemptedTokenRef.current !== clean
    ) {
      attemptedTokenRef.current = clean;
      setLookupBusy(true);
      setActionError(null);
      setActionNotice(null);
      trackQuoteM
        .mutateAsync({ trackingToken: clean })
        .then((res) => {
          setQuoteResult(res);
          setTrackState("idle");
        })
        .catch(() => {
          setQuoteResult(null);
        })
        .finally(() => {
          setLookupBusy(false);
        });
    }
  }, [trackToken, trackState, hasOrderResult, setTrackState]);

  async function handleAccept() {
    const clean = trackToken.trim();
    if (clean.length < 60 || clean.length > 160) return;
    setActionError(null);
    setActionNotice(null);
    try {
      const outcomeRes = await acceptQuoteM.mutateAsync({ trackingToken: clean });
      const refreshed = await trackQuoteM.mutateAsync({ trackingToken: clean });
      setQuoteResult(refreshed);
      if (outcomeRes.outcome === "REQUOTE_REQUIRED") {
        const reasons = outcomeRes.reasons ?? [];
        const reasonAr = reasons.includes("EXPIRED")
          ? "لانتهاء مدة صلاحية العرض السابق"
          : reasons.includes("PRICE_CHANGED")
            ? "لتغيّر أسعار أحد الأصناف منذ إصدار العرض"
            : reasons.includes("UNAVAILABLE")
              ? "لنفاد أو تغيّر الكمية المتاحة لأحد الأصناف"
              : "لتغيّر شروط التسعير أو التوفّر";
        setActionError(
          `يحتاج هذا العرض إلى تحديث رسمي (${reasonAr}). تم إشعار فريق مبيعات المؤسسات لإصدار عرض سعر محدّث لكم.`,
        );
        return;
      }
      setActionNotice(
        "تم اعتماد عرض السعر الرسمي بنجاح وسيتواصل معكم فريق مبيعات الشركات لإتمام التجهيز.",
      );
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "تعذر اعتماد عرض السعر حاليا.");
    }
  }

  if (lookupBusy) {
    return (
      <div className="rounded-xl bg-white p-4 text-center text-sm font-bold text-slate-600 ring-1 ring-slate-100 dark:bg-slate-900 dark:text-slate-300 dark:ring-slate-800">
        {ACTION_LABELS.loading}
      </div>
    );
  }

  if (trackState === "notfound" && !quoteResult) {
    return (
      <div
        role="alert"
        className="rounded-xl bg-[var(--sem-warn-bg)] p-4 text-center text-sm font-bold text-[var(--sem-warn)] ring-1 ring-[var(--sem-warn)]/40"
      >
        رمز التتبع غير صالح او انتهت صلاحيته. استخدم الرمز من تأكيد الطلب او تواصل مع الدعم.
      </div>
    );
  }

  if (!quoteResult) return null;

  return (
    <div
      role="status"
      aria-live="polite"
      className="space-y-3 rounded-xl bg-white p-4 ring-1 ring-slate-100 dark:bg-slate-900 dark:ring-slate-800"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5">
          <FileCheck2 aria-hidden className="size-4 text-[var(--store-brand)]" />
          <span className="font-mono text-sm font-black text-slate-900 dark:text-white" dir="ltr">
            {quoteResult.requestNumber}
          </span>
        </div>
        <span className="rounded-full bg-[var(--sem-info-bg)] px-2.5 py-0.5 text-xs font-bold text-[var(--sem-info)]">
          {quoteRequestStatusLabel(quoteResult.status)}
        </span>
      </div>

      {quoteResult.companyName && (
        <div className="text-xs text-slate-600 dark:text-slate-300">
          الجهة الطالبة: <span className="font-bold">{quoteResult.companyName}</span>
        </div>
      )}

      <div className="divide-y divide-slate-100 dark:divide-slate-800">
        {quoteResult.items.map((item, idx) => (
          <div key={idx} className="flex items-center justify-between py-2 text-xs gap-2">
            <span className="font-semibold text-slate-800 dark:text-slate-200">
              {item.productName}
              {item.variantLabel ? ` — ${item.variantLabel}` : ""}
            </span>
            <span className="font-mono text-slate-500 shrink-0">
              {formatQuantity(item.quantity)} {item.unitName}
            </span>
          </div>
        ))}
      </div>

      {quoteResult.officialQuotation && (
        <div className="rounded-xl border border-slate-200 bg-slate-50 p-3 space-y-2 dark:border-slate-700 dark:bg-slate-800/70">
          <div className="flex items-center justify-between text-xs">
            <span className="font-bold text-slate-700 dark:text-slate-200">
              عرض السعر الرسمي:{" "}
              <span className="font-mono" dir="ltr">
                {quoteResult.officialQuotation.quoteNumber}
              </span>
            </span>
            <span className="font-bold text-[var(--store-brand)]">
              {officialQuoteStatusLabel(quoteResult.officialQuotation.status)}
            </span>
          </div>
          {quoteResult.officialQuotation.status === "SENT" && (
            <button
              type="button"
              disabled={acceptQuoteM.isPending}
              onClick={() => void handleAccept()}
              className="flex w-full items-center justify-center gap-1.5 rounded-xl bg-[var(--sem-pos)] py-2.5 text-xs font-extrabold text-background transition hover:opacity-90 disabled:opacity-50"
            >
              <CheckCircle2 aria-hidden className="size-4" />
              {acceptQuoteM.isPending ? ACTION_LABELS.approving : "اعتماد عرض السعر الرسمي"}
            </button>
          )}
        </div>
      )}

      {actionNotice && (
        <div className="rounded-xl bg-[var(--sem-pos-bg)] p-3 text-xs font-bold text-[var(--sem-pos)]">
          {actionNotice}
        </div>
      )}
      {actionError && (
        <div role="alert" className="rounded-xl bg-[var(--sem-neg-bg)] p-3 text-xs font-bold text-[var(--sem-neg)]">
          {actionError}
        </div>
      )}
    </div>
  );
}
