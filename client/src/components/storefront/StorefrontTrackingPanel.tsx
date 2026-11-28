import { money } from "@/components/storefront/storefrontCartMath";
import { type Panel } from "@/components/storefront/storefrontCatalogModel";
import { StorefrontPanelShell } from "@/components/storefront/StorefrontPanelShell";
import { StorefrontQuoteTrackingSection } from "@/components/storefront/StorefrontQuoteTrackingSection";
import { formatQuantity } from "@/lib/money";
import { type GuestTrackingOrder } from "@/lib/storefrontGuestTracking";
import { trpc, type RouterOutputs } from "@/lib/trpc";
import { ACTION_LABELS } from "@shared/actionLabels";
import {
  orderStatusChipClass,
  orderStatusLabelForCustomer,
} from "@shared/onlineOrderStatus";
import { Loader2, MessageCircle, Search, Star, XCircle } from "lucide-react";
import React, { useEffect, useState } from "react";
import { formatStorefrontReservationDeadline } from "./storefrontCatalogModel";

export interface StorefrontTrackingPanelProps {
  setPanel: React.Dispatch<React.SetStateAction<Panel>>;
  trustedTrackingOrders: GuestTrackingOrder[];
  doTrack: (savedToken?: string) => Promise<void>;
  trackState: "error" | "idle" | "loading" | "notfound";
  trackToken: string;
  setTrackToken: React.Dispatch<React.SetStateAction<string>>;
  setTrackError: React.Dispatch<React.SetStateAction<string | null>>;
  setTrackState: React.Dispatch<
    React.SetStateAction<"error" | "idle" | "loading" | "notfound">
  >;
  trackError: string | null;
  settings: RouterOutputs["storefront"]["settings"] | undefined;
  trackResult: RouterOutputs["storefront"]["trackOrderByToken"] | null;
  openProduct: (
    productId: number,
    options?: { openReview?: boolean; orderNumber?: string | null },
  ) => void;
}

export function StorefrontTrackingPanel({
  setPanel,
  trustedTrackingOrders,
  doTrack,
  trackState,
  trackToken,
  setTrackToken,
  setTrackError,
  setTrackState,
  trackError,
  settings,
  trackResult,
  openProduct,
}: StorefrontTrackingPanelProps) {
  const [confirmCancelOrder, setConfirmCancelOrder] = useState(false);
  const [cancelOrderError, setCancelOrderError] = useState<string | null>(null);
  const [cancelOrderSuccess, setCancelOrderSuccess] = useState<string | null>(null);
  const cancelOrderM = trpc.storefront.cancelOrderByToken.useMutation();

  useEffect(() => {
    setConfirmCancelOrder(false);
    setCancelOrderError(null);
  }, [trackResult?.orderNumber, trackResult?.status]);

  async function handleCancelPendingOrder() {
    const clean = trackToken.trim();
    if (clean.length < 60 || clean.length > 160) return;
    setCancelOrderError(null);
    setCancelOrderSuccess(null);
    try {
      await cancelOrderM.mutateAsync({ trackingToken: clean });
      setConfirmCancelOrder(false);
      setCancelOrderSuccess("تم الغاء الطلب بنجاح وتحرير الحجز.");
      await doTrack(clean);
    } catch (err) {
      setCancelOrderError(err instanceof Error ? err.message : "تعذر الغاء الطلب حاليا.");
    }
  }

  return (
    <StorefrontPanelShell title="تتبع طلبك" onClose={() => setPanel(null)}>
      <div className="space-y-4">
        <p className="text-sm text-slate-600 dark:text-slate-300">
          استخدم طلبا محفوظا بامان على هذا الجهاز، او الصق رمز التتبع من تأكيد الطلب او عرض السعر.
        </p>
        {trustedTrackingOrders.length > 0 && (
          <section
            aria-labelledby="storefront-trusted-orders-title"
            className="space-y-2 rounded-xl bg-white p-4 ring-1 ring-slate-100 dark:bg-slate-900 dark:ring-slate-800"
          >
            <h3
              id="storefront-trusted-orders-title"
              className="text-sm font-extrabold text-slate-900 dark:text-white"
            >
              طلبات موثوقة على هذا الجهاز
            </h3>
            <div className="space-y-2">
              {trustedTrackingOrders.map((order) => (
                <button
                  key={order.trackingToken}
                  type="button"
                  onClick={() => {
                    void doTrack(order.trackingToken);
                  }}
                  disabled={trackState === "loading"}
                  className="flex min-h-11 w-full items-center justify-between gap-3 rounded-xl border border-slate-200 px-3 py-2 text-start transition hover:border-emerald-500 hover:bg-emerald-50 disabled:opacity-50 dark:border-slate-700 dark:hover:bg-emerald-950/20"
                >
                  <span
                    dir="ltr"
                    className="font-extrabold text-slate-900 dark:text-white"
                  >
                    {order.orderNumber}
                  </span>
                  <span className="text-xs text-slate-600 dark:text-slate-300">
                    صالح حتى {formatStorefrontReservationDeadline(order.expiresAt)}
                  </span>
                </button>
              ))}
            </div>
          </section>
        )}
        <form
          noValidate
          onSubmit={(event) => {
            event.preventDefault();
            void doTrack();
          }}
          className="space-y-3 rounded-xl bg-white p-4 ring-1 ring-slate-100 dark:bg-slate-900 dark:ring-slate-800"
        >
          <div className="space-y-1">
            <label
              htmlFor="storefront-track-token"
              className="text-xs font-bold text-slate-600 dark:text-slate-300"
            >
              رمز التتبع{" "}
              <span aria-hidden="true" className="text-rose-700">
                *
              </span>
              <span className="sr-only"> — مطلوب</span>
            </label>
            <input
              id="storefront-track-token"
              dir="ltr"
              value={trackToken}
              onChange={(event) => {
                setTrackToken(event.target.value);
                setTrackError(null);
                setTrackState("idle");
              }}
              required
              autoComplete="off"
              spellCheck={false}
              aria-invalid={Boolean(trackError)}
              aria-describedby={
                trackError
                  ? "storefront-track-token-error"
                  : "storefront-track-token-help"
              }
              placeholder="الصق الرمز الكامل هنا"
              className="w-full rounded-xl border border-slate-200 bg-white px-3 py-2.5 text-sm outline-none focus:border-[var(--store-brand)] dark:border-slate-700 dark:bg-slate-800 dark:text-white"
            />
            {trackError ? (
              <p
                id="storefront-track-token-error"
                role="alert"
                className="text-xs font-bold text-[var(--sem-neg)]"
              >
                {trackError}
              </p>
            ) : (
              <p
                id="storefront-track-token-help"
                className="text-xs text-slate-600 dark:text-slate-300"
              >
                لا نطلب رقم الهاتف ولا نخزن بياناتك الشخصية للتتبع.
              </p>
            )}
          </div>
          <button
            type="submit"
            disabled={trackState === "loading"}
            className="flex w-full items-center justify-center gap-2 rounded-xl bg-[var(--store-brand)] py-3 text-sm font-extrabold text-white transition hover:bg-[var(--store-brand-strong)] disabled:opacity-50"
          >
            {trackState === "loading" ? (
              <Loader2 aria-hidden className="size-4 animate-spin" />
            ) : (
              <Search aria-hidden className="size-4" />
            )}
            تتبع الطلب
          </button>
          {settings?.whatsappNumber && (
            <a
              href={`https://wa.me/${settings.whatsappNumber.replace(/[^\d]/g, "")}`}
              target="_blank"
              rel="noreferrer"
              className="flex min-h-11 items-center justify-center gap-2 rounded-xl border border-slate-200 px-3 py-2 text-sm font-bold text-slate-700 hover:border-[var(--store-brand)] hover:text-[var(--store-brand)] dark:border-slate-700 dark:text-slate-200"
            >
              <MessageCircle aria-hidden className="size-4" /> تواصل مع الدعم اذا فقدت الرمز
            </a>
          )}
        </form>

        <StorefrontQuoteTrackingSection
          trackToken={trackToken}
          trackState={trackState}
          hasOrderResult={Boolean(trackResult)}
          setTrackState={setTrackState}
        />

        {trackState === "error" && (
          <div
            role="alert"
            className="rounded-xl bg-[var(--sem-neg-bg)] p-4 text-center text-sm font-bold text-[var(--sem-neg)] ring-1 ring-[var(--sem-neg)]/40"
          >
            تعذر جلب الحالة الان — حاول مرة اخرى.
          </div>
        )}

        {trackResult && (
          <div
            role="status"
            aria-live="polite"
            aria-atomic="true"
            className="space-y-3 rounded-xl bg-white p-4 ring-1 ring-slate-100 dark:bg-slate-900 dark:ring-slate-800"
          >
            <div className="flex items-center justify-between">
              <span
                className="font-extrabold tracking-wider text-slate-900 dark:text-white"
                dir="ltr"
              >
                {trackResult.orderNumber}
              </span>
              <span
                className={`inline-block rounded-full px-2.5 py-0.5 text-xs font-bold ${orderStatusChipClass(trackResult.status)}`}
              >
                {trackResult.deliveryProgress?.label ??
                  orderStatusLabelForCustomer(trackResult.status)}
              </span>
            </div>
            {trackResult.deliveryHandshakeOtp && (
              <div className="flex items-center justify-between rounded-xl border border-slate-200 bg-[#f5f5f7] p-3 dark:border-slate-700 dark:bg-slate-800/70">
                <div>
                  <p className="text-xs font-black text-slate-900 dark:text-white">
                    رمز تسليم الشحنة للمندوب (Handshake PIN)
                  </p>
                  <p className="text-[10px] font-bold text-slate-500 dark:text-slate-400">
                    سلم هذا الرمز للمندوب يدا بيد عند استلام شحنتك
                  </p>
                </div>
                <span
                  className="font-mono text-base font-black tracking-widest text-[var(--store-brand)] bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 px-3 py-1 rounded-lg shadow-xs"
                  dir="ltr"
                >
                  {trackResult.deliveryHandshakeOtp}
                </span>
              </div>
            )}
            <div className="divide-y divide-slate-100 dark:divide-slate-800">
              {trackResult.items.map((it, i) => (
                <div
                  key={i}
                  className="flex items-center justify-between py-2.5 text-sm gap-2"
                >
                  <div className="min-w-0 flex-1">
                    <span className="truncate text-slate-700 dark:text-slate-200 block font-semibold">
                      {it.productName}{" "}
                      <span className="text-slate-400 font-normal">
                        ×{formatQuantity(it.quantity)}
                      </span>
                    </span>
                    {it.productId && (
                      <button
                        type="button"
                        onClick={() => {
                          openProduct(it.productId!, {
                            openReview: true,
                            orderNumber: trackResult.orderNumber,
                          });
                        }}
                        className="mt-1 inline-flex items-center gap-1 text-[11px] font-bold text-[var(--sem-warn)] hover:underline"
                      >
                        <Star aria-hidden className="size-3 fill-current" />
                        <span>اضف تقييمك وتجربتك لهذا المنتج</span>
                      </button>
                    )}
                  </div>
                  <span
                    className="tabular-nums text-slate-500 shrink-0"
                    dir="ltr"
                  >
                    {money(it.total)} د.ع
                  </span>
                </div>
              ))}
            </div>
            <div className="flex justify-between border-t border-slate-100 pt-2 text-sm dark:border-slate-800">
              <span className="text-slate-500">اجرة التوصيل</span>
              <span
                className={
                  trackResult.deliveryFree
                    ? "font-bold text-[var(--sem-pos)]"
                    : "tabular-nums text-slate-700 dark:text-slate-200"
                }
                dir="ltr"
              >
                {trackResult.deliveryFree
                  ? `مجاني${Number(trackResult.deliveryWaivedAmount ?? 0) > 0 ? ` (وفرت ${money(trackResult.deliveryWaivedAmount)} د.ع)` : ""}`
                  : `${money(trackResult.deliveryFee)} د.ع`}
              </span>
            </div>
            <div className="flex justify-between text-base font-extrabold">
              <span className="text-slate-900 dark:text-white">الاجمالي</span>
              <span
                className="tabular-nums text-[var(--store-brand)]"
                dir="ltr"
              >
                {money(trackResult.total)} د.ع
              </span>
            </div>
            {cancelOrderSuccess && (
              <div className="rounded-xl bg-[var(--sem-pos-bg)] p-3 text-xs font-bold text-[var(--sem-pos)]">
                {cancelOrderSuccess}
              </div>
            )}
            {cancelOrderError && (
              <div role="alert" className="rounded-xl bg-[var(--sem-neg-bg)] p-3 text-xs font-bold text-[var(--sem-neg)]">
                {cancelOrderError}
              </div>
            )}
            {trackResult.status === "PENDING" && trackToken.trim().length >= 60 && (
              <div className="border-t border-slate-100 pt-3 dark:border-slate-800">
                {!confirmCancelOrder ? (
                  <button
                    type="button"
                    onClick={() => setConfirmCancelOrder(true)}
                    className="flex w-full items-center justify-center gap-1.5 rounded-xl border border-[var(--sem-neg)]/40 bg-[var(--sem-neg-bg)] px-3 py-2 text-xs font-extrabold text-[var(--sem-neg)] transition hover:opacity-90"
                  >
                    <XCircle aria-hidden className="size-4" />
                    الغاء الطلب قبل بدء التجهيز
                  </button>
                ) : (
                  <div className="space-y-2 rounded-xl border border-[var(--sem-neg)]/40 bg-[var(--sem-neg-bg)] p-3">
                    <p className="text-xs font-bold text-[var(--sem-neg)]">
                      هل تؤكد الغاء الطلب رقم {trackResult.orderNumber}؟ لا يمكن التراجع بعد الالغاء.
                    </p>
                    <div className="flex gap-2">
                      <button
                        type="button"
                        disabled={cancelOrderM.isPending}
                        onClick={() => void handleCancelPendingOrder()}
                        className="flex-1 rounded-lg bg-[var(--sem-neg)] px-3 py-1.5 text-xs font-extrabold text-background disabled:opacity-50"
                      >
                        {cancelOrderM.isPending ? ACTION_LABELS.cancelling : "تأكيد الغاء الطلب"}
                      </button>
                      <button
                        type="button"
                        disabled={cancelOrderM.isPending}
                        onClick={() => setConfirmCancelOrder(false)}
                        className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-bold text-slate-700 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
                      >
                        تراجع
                      </button>
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>
        )}
      </div>
    </StorefrontPanelShell>
  );
}
