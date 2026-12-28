import { DeliverySourceLink } from "@/components/delivery/DeliverySourceLink";
/**
 * MyDeliveries — شاشة المندوب الذاتية «توصيلاتي» (دور courier، جوّال أولاً).
 *
 * المندوب يرى طلباته المُسنَدة (قيد التوصيل)، يتّصل/يراسل العميل، وعند التسليم يضغط «تم التسليم
 * والتحصيل» فتُسدَّد الفاتورة (ذمّة العميل↓) ويرتفع النقد بذمّته (عهدة) حتى يُورّده للمتجر.
 * عزل ذاتي خادمي: كل نقطة تحلّ المندوب من الجلسة (courier.myDeliveries/confirmDelivery).
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AlertCircle, Banknote, CheckCircle2, Info, KeyRound, Loader2, MapPin, MessageCircle, PackageCheck, Phone, RotateCcw, Search, Truck, X, XCircle } from "lucide-react";
import { trpc, type RouterOutputs } from "@/lib/trpc";
import { D, fmtInt } from "@/lib/money";
import { MoneyInput } from "@/components/form/MoneyInput";
import { Input } from "@/components/ui/input";
import { fmtDateTime } from "@/lib/date";
import { notify } from "@/lib/notify";
import { confirm } from "@/lib/confirm";
import { openWhatsApp } from "@/lib/whatsapp";
import { PageHeader } from "@/components/PageHeader";
import { ErrorState } from "@/components/PageState";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import {
  CONSIGNMENT_VIEW_AR,
  CONSIGNMENT_VIEW_CLS,
  deriveConsignmentView,
} from "@shared/consignmentView";
import { SHORTFALL_REASONS, SHORTFALL_REASON_LABEL_AR, type ShortfallReason } from "@shared/shortfallReason";
import { ACTION_LABELS } from "@shared/actionLabels";
import { useRealtimeEvent } from "@/lib/realtime";
import {
  REALTIME_EVENT_TYPES,
  type DeliveryDispatchedPayload,
} from "@shared/realtimeEvents";

type MyDeliveries = RouterOutputs["courier"]["myDeliveries"];
type DeliveryRow = MyDeliveries["toDeliver"][number];

function money(v: string | number | null | undefined): string {
  return v == null || v === "" ? "0" : fmtInt(v);
}

function claimMoney(v: string): string {
  const [whole, fraction] = D(v).toFixed(2).split(".");
  return whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",") + (fraction === "00" ? "" : `.${fraction}`);
}

// مفتاح فريد يجمع المصدر مع المعرّف — معرّفات onlineOrders وdeliveryConsignments مستقلّة فقد
// تتصادم (طلبٌ id=5 وإرساليةٌ id=5)، فالمفتاح المركّب يمنع تصادم مفاتيح React واختلاط الحالة.
function rowKey(row: DeliveryRow): string {
  return `${row.kind}-${row.id}`;
}

/** Keep the invoice amounts that were actually returned with the displayed row. */
function viewedConsignmentClaim(row: DeliveryRow) {
  const ids = row.consignmentIds ?? [row.id];
  const claims = row.consignmentClaims;
  const validAmount = (value: unknown): value is string => typeof value === "string" && /^(?:\d+|\d*\.\d{1,2})$/.test(value);
  if (row.codClaimVersion == null || !validAmount(row.codDue) || !claims?.length ||
      ids.length !== claims.length || new Set(ids).size !== ids.length ||
      ids.some((id) => !Number.isSafeInteger(id) || id <= 0) ||
      claims.some((claim) => !claim || !Number.isSafeInteger(claim.consignmentId) || !validAmount(claim.amount)) ||
      new Set(claims.map((claim) => claim.consignmentId)).size !== claims.length ||
      claims.some((claim) => !ids.includes(claim.consignmentId)) ||
      !claims.reduce((sum, claim) => sum.plus(D(claim.amount)), D(0)).eq(D(row.codDue))) return null;
  return {
    consignmentId: row.id,
    expectedClaimVersion: row.codClaimVersion,
    expectedConsignmentIds: ids,
    expectedClaimAmount: row.codDue,
    expectedConsignmentClaims: claims.map(({ consignmentId, amount }) => ({ consignmentId, amount })),
  };
}

export default function MyDeliveries() {
  const q = trpc.courier.myDeliveries.useQuery(undefined, { refetchOnWindowFocus: true });
  const utils = trpc.useUtils();
  const operationKeys = useRef(new Map<string, string>());
  function requestKey(action: string, payload: object) {
    const fingerprint = `${action}:${JSON.stringify(payload)}`;
    const key = operationKeys.current.get(fingerprint) ?? crypto.randomUUID();
    operationKeys.current.set(fingerprint, key);
    return key;
  }

  useRealtimeEvent(
    [
      REALTIME_EVENT_TYPES.DELIVERY_DISPATCHED,
      REALTIME_EVENT_TYPES.DELIVERY_COMPLETED,
      REALTIME_EVENT_TYPES.SHORTFALL_ASSIGNED,
    ],
    (event) => {
      void utils.courier.myDeliveries.invalidate();
      if (event.type === REALTIME_EVENT_TYPES.DELIVERY_DISPATCHED) {
        const p = event.payload as DeliveryDispatchedPayload;
        notify.info(`طرد جديد مُسنَد للتوصيل: ${p?.trackingNumber ?? ""}`);
      } else if (event.type === REALTIME_EVENT_TYPES.SHORTFALL_ASSIGNED) {
        notify.warn("تنبيه: تم قيد نقص أو تسوية في العهدة");
      }
    },
  );
  const [confirmingKey, setConfirmingKey] = useState<string | null>(null);
  const [failTarget, setFailTarget] = useState<DeliveryRow | null>(null);
  const [partialTarget, setPartialTarget] = useState<DeliveryRow | null>(null);
  const [onlineDeliveryTarget, setOnlineDeliveryTarget] = useState<DeliveryRow | null>(null);
  const [toDeliverFilter, setToDeliverFilter] = useState<"ALL" | "UNRECEIVED" | "IN_TRANSIT">("ALL");
  const [searchQuery, setSearchQuery] = useState("");

  // طلب متجر: يُحصّل COD ويرفع العهدة (confirmDelivery).
  const confirmM = trpc.courier.confirmDelivery.useMutation({
    onSuccess: (res) => {
      notify.ok(
        Number(res.collected) > 0
          ? `تم تسليم ${res.orderNumber} وتحصيل ${money(res.collected)} د.ع`
          : `تم تسليم ${res.orderNumber}`,
      );
      setOnlineDeliveryTarget(null);
      void utils.courier.myDeliveries.invalidate();
    },
    onError: (e) => notify.err(e),
    onSettled: () => setConfirmingKey(null),
  });

  const claimAckM = trpc.courier.acknowledgeConsignmentClaim.useMutation({
    onSuccess: () => { notify.ok("تم تسجيل إقرار مبلغ التحصيل"); void utils.courier.myDeliveries.invalidate(); },
    onError: (error) => { notify.err(error); if (error.data?.code === "CONFLICT") void utils.courier.myDeliveries.invalidate(); },
  });

  function acknowledgeClaim(row: DeliveryRow) {
    if (row.kind !== "consignment") return;
    const payload = viewedConsignmentClaim(row);
    if (!payload) {
      notify.warn("تعذّر إقرار المطالبة", "حدّث توصيلاتي لعرض المطالبة ومبالغ فواتيرها الحالية.");
      void utils.courier.myDeliveries.invalidate();
      return;
    }
    claimAckM.mutate({ ...payload, clientRequestId: requestKey("ack", payload) });
  }

  // ختم التسليم يثبت التحصيل في عهدة الجهة؛ التوريد للدرج يتم لاحقاً عند الموظف.
  const confirmCnM = trpc.courier.confirmConsignmentDelivery.useMutation({
    onSuccess: (res) => {
      notify.ok(`تم تسجيل تسليم ${res.consignmentNumber}`);
      setPartialTarget(null);
      setOnlineDeliveryTarget(null);
      void utils.courier.myDeliveries.invalidate();
    },
    onError: (e) => {
      if (e.data?.code === "CONFLICT") {
        if (partialTarget) {
          setPartialTarget(null);
          notify.warn("تغيرت المطالبة", "راجع المبلغ الحالي وأعد إدخال المبلغ المقبوض قبل التأكيد.");
        } else notify.err(e);
        void utils.courier.myDeliveries.invalidate();
      } else notify.err(e);
    },
    onSettled: () => setConfirmingKey(null),
  });

  const failM = trpc.courier.failDelivery.useMutation({
    onSuccess: (res) => {
      notify.ok(`سُجّل تعذّر ${res.orderNumber} وطُلب رجوع الطرد؛ لا يتحرك المخزون قبل الاستلام والفحص`);
      setFailTarget(null);
      void utils.courier.myDeliveries.invalidate();
    },
    onError: (e) => notify.err(e),
  });

  const transitionM = trpc.courier.parcelTransition.useMutation({
    onSuccess: () => {
      notify.ok("تم تحديث حالة الطرد");
      setFailTarget(null);
      void utils.courier.myDeliveries.invalidate();
    },
    onError: (e) => notify.err(e),
  });

  function transitionParcel(row: DeliveryRow, toStatus: "ASSIGNED" | "ACCEPTED" | "PICKED_UP" | "OUT_FOR_DELIVERY" | "FAILED", reason?: string) {
    const payload = { consignmentId: row.id, toStatus, reason: reason ?? null };
    transitionM.mutate({
      ...payload,
      clientRequestId: requestKey("parcelTransition", payload),
    });
  }

  async function doConfirm(row: DeliveryRow) {
    // التسليم يحوّل COD المحصّل إلى عهدة الجهة حتى توريده للمتجر.
    if (row.kind === "consignment") {
      const payload = viewedConsignmentClaim(row);
      if (!payload) {
        notify.warn("تعذر تأكيد التسليم", "حدث توصيلاتي لعرض المطالبة ومبالغ فواتيرها الحالية.");
        void utils.courier.myDeliveries.invalidate();
        return;
      }
      if (row.requiresHandshakeOtp) {
        setOnlineDeliveryTarget(row);
        return;
      }
      const isFree = row.deliveryFree || row.feeCollection === "SHOP";
      const feeAmount = row.consignmentDeliveryFee ?? row.deliveryWaivedAmount;
      const desc = isFree
        ? `أكّد تسليم الإرسالية ${row.orderNumber} للزبون. (توصيل مجاني: لا تُحصّل أي أجرة توصيل من الزبون، المطلوب فقط قيمة البضاعة ${claimMoney(row.codDue)} د.ع — وأجرتك ${Number(feeAmount) > 0 ? `بمبلغ ${money(feeAmount)} د.ع ` : ""}مستحقة لك على المتجر وتُسوّى في حسابك).`
        : `أكّد تسليم الإرسالية ${row.orderNumber} للزبون وتحصيل مبلغها ${claimMoney(row.codDue)} د.ع${Number(row.courierFee) > 0 ? ` (+ أجرتك ${money(row.courierFee)} د.ع تقبضها من الزبون)` : ""}. سيُسجَّل المبلغ في عهدة جهة التوصيل حتى توريده للمتجر.`;
      const ok = await confirm({
        variant: "info",
        title: "تأكيد التسليم",
        description: desc,
        confirmText: "تم التسليم",
      });
      if (!ok) return;
      setConfirmingKey(rowKey(row));
      confirmCnM.mutate({ ...payload, clientRequestId: requestKey("confirm", payload) });
      return;
    }
    // طلب متجر: فتح حوار إدخال رمز استلام الزبون (Handshake OTP) ومراجعة التحصيل.
    setOnlineDeliveryTarget(row);
  }

  function doPartialConfirm(row: DeliveryRow, collectedAmount: string, reason?: ShortfallReason, collectionEvidence?: string, handshakeOtp?: string) {
    const viewedClaim = viewedConsignmentClaim(row);
    if (!viewedClaim) {
      setPartialTarget(null);
      notify.warn("تعذر تأكيد التسليم", "حدث توصيلاتي لعرض المطالبة ومبالغ فواتيرها الحالية.");
      void utils.courier.myDeliveries.invalidate();
      return;
    }
    setConfirmingKey(rowKey(row));
    const payload = {
      ...viewedClaim,
      collectedAmount,
      ...(collectionEvidence ? { collectionEvidence } : {}),
      ...(reason ? { shortfallReason: reason } : {}),
      ...(handshakeOtp ? { handshakeOtp } : {}),
    };
    confirmCnM.mutate({ ...payload, clientRequestId: requestKey("actualCollection", payload) });
  }

  const data = q.data;
  const linked = data?.linked ?? false;
  const readOnly = data?.memberRole === "ACCOUNTANT";
  const ownScope = data?.memberRole === "DRIVER";

  const unreceivedRows = (data?.toDeliver ?? []).filter((r) => r.status === "ASSIGNED");
  const inTransitRows = (data?.toDeliver ?? []).filter((r) => r.status !== "ASSIGNED");
  const statusFilteredToDeliver = toDeliverFilter === "UNRECEIVED"
    ? unreceivedRows
    : toDeliverFilter === "IN_TRANSIT"
    ? inTransitRows
    : (data?.toDeliver ?? []);

  const normalizedNeedle = searchQuery.trim().toLowerCase();
  const matchesCourierQuery = useCallback(
    (row: DeliveryRow) => {
      if (!normalizedNeedle) return true;
      const haystack = [
        row.orderNumber,
        row.customerName,
        row.customerPhone,
        row.externalTrackingRef,
        row.governorate,
        row.address,
        ...(row.invoiceReferences ?? []),
      ]
        .filter(Boolean)
        .join(" ")
        .toLowerCase();
      return haystack.includes(normalizedNeedle);
    },
    [normalizedNeedle],
  );

  const displayedToDeliver = useMemo(
    () => statusFilteredToDeliver.filter(matchesCourierQuery),
    [statusFilteredToDeliver, matchesCourierQuery],
  );
  const displayedDelivered = useMemo(
    () => (data?.delivered ?? []).filter(matchesCourierQuery),
    [data?.delivered, matchesCourierQuery],
  );

  if (q.isError) return <div className="p-6"><ErrorState onRetry={() => q.refetch()} /></div>;

  return (
    <div className="space-y-3" dir="rtl">
      <PageHeader
        title="توصيلاتي"
        description="طلباتك المُسنَدة للتوصيل — أكّد التسليم وسجّل التحصيل النقدي."
        icon={
          <img
            src="/icons/home/myDeliveries.webp"
            alt=""
            aria-hidden
            draggable={false}
            className="h-6 w-6 object-contain"
          />
        }
      />

      {q.isLoading ? (
        <div role="status" aria-label={ACTION_LABELS.loading} className="py-16 text-center text-muted-foreground"><Loader2 aria-hidden className="mx-auto size-7 animate-spin text-primary" /></div>
      ) : !linked ? (
        <CourierEmptyCard
          title="حسابك غير مرتبط بمندوب توصيل"
          description="راجع المدير لربط حسابك بجهة توصيل حتى تظهر طلباتك ومسارات التسليم هنا."
        />
      ) : (
        <>
          {/* شريط مالي وتشغيلي علوي مدمج واحد */}
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2 rounded-xl border border-border/80 bg-card/95 px-3.5 py-2.5 text-xs shadow-2xs">
            <div className="flex items-center gap-1.5">
              <Banknote aria-hidden className={cn("size-4 shrink-0", Number(data!.custodyBalance) > 0 ? "text-[var(--sem-warn)]" : "text-[var(--sem-pos)]")} />
              <span className="text-muted-foreground">{ownScope ? "تحصيل نقدي بذمتي:" : "تحصيل نقدي بذمة الجهة:"}</span>
              <span dir="ltr" className={cn("font-extrabold tabular-nums text-sm", Number(data!.custodyBalance) > 0 ? "text-[var(--sem-warn)]" : "text-foreground")}>
                {money(data!.financialSummary?.cashInCustody ?? data!.custodyBalance)} د.ع
              </span>
            </div>
            <span className="hidden h-4 w-px bg-border sm:inline-block" aria-hidden />
            <div className="flex items-center gap-1.5">
              <span className="text-muted-foreground">مطلوب تحصيل نقدي:</span>
              <span dir="ltr" className="font-bold tabular-nums text-foreground">
                {money(data!.financialSummary?.codOutstanding)} د.ع
              </span>
            </div>
            <span className="hidden h-4 w-px bg-border sm:inline-block" aria-hidden />
            <div className="flex items-center gap-1.5">
              <span className="text-muted-foreground">أجرة مكتسبة:</span>
              <span dir="ltr" className="font-bold tabular-nums text-[var(--sem-pos)]">
                {money(data!.financialSummary?.feeEarned)} د.ع
              </span>
            </div>
            <span className="hidden h-4 w-px bg-border sm:inline-block" aria-hidden />
            <div className="flex items-center gap-1.5">
              <span className="text-muted-foreground">{ownScope ? "أجرة مستحقة لي:" : "أجرة مستحقة للجهة:"}</span>
              <span dir="ltr" className="font-bold tabular-nums text-foreground">
                {money(data!.financialSummary?.feeDue)} د.ع
              </span>
            </div>
            <div className="ms-auto flex items-center gap-2">
              <span className="inline-flex items-center gap-1 rounded-full bg-muted px-2.5 py-0.5 font-semibold text-foreground">
                <Truck aria-hidden className="size-3.5 text-primary" />
                قيد التوصيل: {data!.toDeliver.length}
              </span>
              <span className="inline-flex items-center gap-1 rounded-full bg-muted px-2.5 py-0.5 font-semibold text-foreground">
                <PackageCheck aria-hidden className="size-3.5 text-[var(--sem-pos)]" />
                بانتظار التحاسب: {data!.delivered.length}
              </span>
            </div>
          </div>

          {data!.financialSummary?.hasFinancialAnomaly && (
            <p className="rounded-xl border border-destructive/30 bg-destructive/10 p-3 text-xs font-medium text-destructive">
              يوجد انحراف مالي يحتاج مراجعة المدير: أحد أرصدة العهدة أو الأجرة أصبح سالباً. أوقِف التسوية اليدوية حتى المطابقة.
            </p>
          )}

          {/* حقل البحث الفوري للمندوب — مريح للمس باليد الواحدة */}
          <div className="relative">
            <Search aria-hidden className="pointer-events-none absolute start-3.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
            <Input
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="ابحث فوراً بالاسم أو رقم الهاتف أو رقم الطلب…"
              aria-label="بحث في توصيلاتي بالاسم أو الهاتف أو رقم الطلب"
              className="h-11 rounded-xl ps-10 pe-10 text-sm shadow-2xs"
            />
            {searchQuery && (
              <button
                type="button"
                onClick={() => setSearchQuery("")}
                aria-label="مسح البحث"
                className="absolute end-1.5 top-1/2 grid size-8 -translate-y-1/2 place-items-center rounded-lg text-muted-foreground hover:bg-muted hover:text-foreground"
              >
                <X aria-hidden className="size-4" />
              </button>
            )}
          </div>

          {/* قيد التوصيل */}
          <section className="space-y-2.5">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-sm font-extrabold text-foreground">قيد التوصيل ({data!.toDeliver.length})</h2>
              {data!.toDeliver.length > 0 && unreceivedRows.length > 0 && (
                <div
                  role="tablist"
                  aria-label="تصفية الطرود قيد التوصيل"
                  className="inline-flex max-w-full flex-nowrap items-center gap-1 overflow-x-auto rounded-xl border border-border/75 bg-[var(--macos-trough-bg,var(--muted))] p-1 text-xs shadow-[var(--macos-trough-shadow)] backdrop-blur-lg [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
                >
                  <button
                    type="button"
                    role="tab"
                    aria-selected={toDeliverFilter === "ALL"}
                    onFocus={(e) => e.currentTarget.scrollIntoView?.({ block: "nearest", inline: "nearest" })}
                    onClick={() => setToDeliverFilter("ALL")}
                    className={cn(
                      "inline-flex min-h-8 shrink-0 items-center whitespace-nowrap rounded-lg border px-3 py-1 font-bold transition-[color,background-color,border-color,box-shadow,transform] duration-150 touch-manipulation active:scale-[0.985] focus-visible:outline-none focus-visible:border-[var(--macos-focus)] focus-visible:ring-[3px] focus-visible:ring-[var(--macos-focus-ring)]",
                      toDeliverFilter === "ALL"
                        ? "border-border/80 bg-[var(--macos-pill-bg,var(--card))] text-foreground shadow-[var(--macos-pill-shadow)] dark:border-[#2a3850]"
                        : "border-transparent text-muted-foreground hover:text-foreground",
                    )}
                  >
                    الكل ({data!.toDeliver.length})
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={toDeliverFilter === "UNRECEIVED"}
                    onFocus={(e) => e.currentTarget.scrollIntoView?.({ block: "nearest", inline: "nearest" })}
                    onClick={() => setToDeliverFilter("UNRECEIVED")}
                    className={cn(
                      "inline-flex min-h-8 shrink-0 items-center whitespace-nowrap rounded-lg border px-3 py-1 font-bold transition-[color,background-color,border-color,box-shadow,transform] duration-150 touch-manipulation active:scale-[0.985] focus-visible:outline-none focus-visible:border-[var(--macos-focus)] focus-visible:ring-[3px] focus-visible:ring-[var(--macos-focus-ring)]",
                      toDeliverFilter === "UNRECEIVED"
                        ? "border-border/80 bg-[var(--macos-pill-bg,var(--card))] text-foreground shadow-[var(--macos-pill-shadow)] dark:border-[#2a3850]"
                        : "border-transparent text-muted-foreground hover:text-foreground",
                    )}
                  >
                    غير مستلم ({unreceivedRows.length})
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={toDeliverFilter === "IN_TRANSIT"}
                    onFocus={(e) => e.currentTarget.scrollIntoView?.({ block: "nearest", inline: "nearest" })}
                    onClick={() => setToDeliverFilter("IN_TRANSIT")}
                    className={cn(
                      "inline-flex min-h-8 shrink-0 items-center whitespace-nowrap rounded-lg border px-3 py-1 font-bold transition-[color,background-color,border-color,box-shadow,transform] duration-150 touch-manipulation active:scale-[0.985] focus-visible:outline-none focus-visible:border-[var(--macos-focus)] focus-visible:ring-[3px] focus-visible:ring-[var(--macos-focus-ring)]",
                      toDeliverFilter === "IN_TRANSIT"
                        ? "border-border/80 bg-[var(--macos-pill-bg,var(--card))] text-foreground shadow-[var(--macos-pill-shadow)] dark:border-[#2a3850]"
                        : "border-transparent text-muted-foreground hover:text-foreground",
                    )}
                  >
                    مستلم / بالطريق ({inTransitRows.length})
                  </button>
                </div>
              )}
            </div>
            {data!.toDeliver.length === 0 ? (
              <CourierEmptyCard
                title="لا طلبات قيد التوصيل حالياً"
                description="ستظهر هنا الشحنات والطلبات فور إسنادها إليك مع إشعار لحظي."
              />
            ) : displayedToDeliver.length === 0 ? (
              <CourierEmptyCard
                title="لا طلبات تطابق البحث أو الفلتر"
                description="أزِل كلمات البحث أو اعرض جميع الطلبات المسندة إليك."
                onReset={() => {
                  setSearchQuery("");
                  setToDeliverFilter("ALL");
                }}
              />
            ) : (
              displayedToDeliver.map((row) => (
                <DeliveryCard
                  key={rowKey(row)}
                  row={row}
                  busy={confirmingKey === rowKey(row) || confirmM.isPending || confirmCnM.isPending || failM.isPending || transitionM.isPending || claimAckM.isPending}
                  onConfirm={() => doConfirm(row)}
                  onAcknowledge={() => acknowledgeClaim(row)}
                  onPartial={() => setPartialTarget(row)}
                  onFail={() => setFailTarget(row)}
                  onTransition={(toStatus) => transitionParcel(row, toStatus)}
                  readOnly={readOnly}
                />
              ))
            )}
          </section>

          {/* سُلّمت — بانتظار التحاسب */}
          {displayedDelivered.length > 0 && (
            <section className="space-y-2">
              <h2 className="flex items-center gap-1.5 text-sm font-bold text-muted-foreground">
                سُلّمت — بانتظار التحاسب ({displayedDelivered.length})
                <span title="الطلبات المُسلَّمة للزبائن والتي لم يتم التحاسب عليها أو توريد نقدها للمتجر بعد. تختفي تلقائياً بمجرد إثبات التوريد.">
                  <Info aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
                </span>
              </h2>
              {displayedDelivered.map((row) => {
                const isPartial = row.moneyStatus === "PARTIAL" || (Number(row.collectedAmount ?? 0) > 0 && Number(row.codDue) > 0);
                return (
                  <div
                    key={rowKey(row)}
                    className={cn(
                      "flex items-center justify-between rounded-xl border p-3 text-sm transition",
                      isPartial
                        ? "border-[var(--sem-warn)]/40 bg-[var(--sem-warn-bg)]/40"
                        : "border-[var(--sem-pos)]/25 bg-[var(--sem-pos)]/5",
                    )}
                  >
                    <span className="flex items-center gap-2 font-medium">
                      {isPartial ? (
                        <AlertCircle aria-hidden className="size-4 shrink-0 text-[var(--sem-warn)]" />
                      ) : (
                        <CheckCircle2 aria-hidden className="size-4 shrink-0 text-[var(--sem-pos)]" />
                      )}
                      <span dir="ltr" className="font-bold tracking-wider text-foreground">{row.orderNumber}</span>
                      <SourceTag kind={row.kind} />
                      {isPartial ? (
                        <span className="rounded-md border border-[var(--sem-warn)]/40 bg-[var(--sem-warn-bg)] px-1.5 py-0.5 text-2xs font-bold text-[var(--sem-warn)]">
                          تسليم جزئي
                        </span>
                      ) : (
                        <span className="rounded-md border border-[var(--sem-pos)]/40 bg-[var(--sem-pos)]/10 px-1.5 py-0.5 text-2xs font-bold text-[var(--sem-pos)]">
                          تسليم كامل
                        </span>
                      )}
                      <span className="text-xs text-muted-foreground">{row.customerName ?? ""}</span>
                    </span>

                    <span className="flex flex-col items-end">
                      {isPartial ? (
                        <>
                          <span className="tabular-nums font-bold text-foreground" dir="ltr">
                            قيمة الفاتورة: {money(row.orderTotal)} د.ع
                          </span>
                          <span className="tabular-nums text-2xs font-bold text-[var(--sem-warn)]" dir="ltr">
                            المتبقي للتسوية: {claimMoney(row.codDue)} د.ع
                          </span>
                        </>
                      ) : (
                        <>
                          <span className="tabular-nums font-bold text-foreground" dir="ltr">
                            {claimMoney(row.codDue)} د.ع
                          </span>
                          <span className="text-2xs text-muted-foreground">قبضته بالكامل عند الباب</span>
                        </>
                      )}
                    </span>
                  </div>
                );
              })}
            </section>
          )}
        </>
      )}

      {partialTarget && (
        <PartialModal
          row={partialTarget}
          pending={confirmCnM.isPending}
          onCancel={() => !confirmCnM.isPending && setPartialTarget(null)}
          onConfirm={(amount, reason, evidence, handshakeOtp) =>
            doPartialConfirm(partialTarget, amount, reason, evidence, handshakeOtp)
          }
        />
      )}

      {failTarget && (
        <FailModal
          row={failTarget}
          pending={failM.isPending || transitionM.isPending}
          onCancel={() => !(failM.isPending || transitionM.isPending) && setFailTarget(null)}
          onConfirm={(reason) => failTarget.kind === "consignment"
            ? transitionParcel(failTarget, "FAILED", reason)
            : failM.mutate({ onlineOrderId: failTarget.id, reason })}
        />
      )}

      {onlineDeliveryTarget && (
        <OnlineDeliveryModal
          row={onlineDeliveryTarget}
          pending={confirmM.isPending || confirmCnM.isPending}
          onCancel={() => !(confirmM.isPending || confirmCnM.isPending) && setOnlineDeliveryTarget(null)}
          onConfirm={(handshakeOtp) => {
            if (!handshakeOtp) return;
            setConfirmingKey(rowKey(onlineDeliveryTarget));
            if (onlineDeliveryTarget.kind === "consignment") {
              const payload = viewedConsignmentClaim(onlineDeliveryTarget);
              if (!payload) {
                setOnlineDeliveryTarget(null);
                notify.warn("تعذر تأكيد التسليم", "حدث توصيلاتي لعرض المطالبة ومبالغ فواتيرها الحالية.");
                void utils.courier.myDeliveries.invalidate();
                return;
              }
              const reqPayload = { ...payload, handshakeOtp };
              confirmCnM.mutate({ ...reqPayload, clientRequestId: requestKey("confirm", reqPayload) });
              return;
            }
            confirmM.mutate({ onlineOrderId: onlineDeliveryTarget.id, handshakeOtp });
          }}
        />
      )}
    </div>
  );
}

/** بطاقة حالة فارغة أو غير مربوطة بأيقونة ثلاثية الأبعاد واضحة داخل كبسولة macOS أنيقة */
function CourierEmptyCard({
  title,
  description,
  onReset,
}: {
  title: string;
  description: string;
  onReset?: () => void;
}) {
  return (
    <div className="flex flex-col items-center justify-center rounded-2xl border border-border/80 bg-gradient-to-b from-card to-muted/25 px-5 py-10 text-center shadow-2xs">
      <div className="mb-4 grid size-24 place-items-center rounded-[24px] border border-border/75 bg-gradient-to-b from-background to-muted/55 shadow-[0_12px_28px_-10px_rgba(10,107,83,0.18),inset_0_1px_0_rgba(255,255,255,0.8)]">
        <img
          src="/icons/home/myDeliveries.webp"
          alt=""
          aria-hidden
          draggable={false}
          className="h-16 w-16 object-contain drop-shadow-sm"
        />
      </div>
      <h3 className="text-base font-extrabold text-foreground">{title}</h3>
      <p className="mt-1.5 max-w-md text-xs leading-relaxed text-muted-foreground">
        {description}
      </p>
      {onReset && (
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={onReset}
          className="mt-4 min-h-10 rounded-xl px-4 text-xs font-bold touch-manipulation"
        >
          <RotateCcw aria-hidden className="me-1.5 size-3.5" />
          عرض كل الطلبات
        </Button>
      )}
    </div>
  );
}

/** وسم المصدر: طلب متجر (onlineOrders) أو إرسالية استقبال (deliveryConsignments). */
function SourceTag({ kind }: { kind: DeliveryRow["kind"] }) {
  const isStore = kind === "online";
  return (
    <span
      className={`shrink-0 rounded-full border px-2 py-0.5 text-2xs font-bold ${
        isStore
          ? "border-[var(--sem-info)]/30 bg-[var(--sem-info-bg)] text-[var(--sem-info)]"
          : "border-[var(--sec3-chipbd)] bg-[var(--sec3-chip)] text-[var(--sec3-ink)]"
      }`}
    >
      {isStore ? "طلب متجر" : "استلام"}
    </span>
  );
}

/**
 * ٢٢/٨ — قاموس الحالة المحلّي حُذف واستُبدل بـ`@shared/consignmentView` (`deriveConsignmentView`
 * + `CONSIGNMENT_VIEW_AR` + `CONSIGNMENT_VIEW_CLS`) — لا شاشة تُعيد تعريف قاموس حالة بعد اليوم.
 * المندوب على البوّابة دائماً ⇒ نمرّر `partyHasPortal: 1`.
 */
function courierParcelBadge(parcelStatus: string | null | undefined) {
  const key = deriveConsignmentView({
    parcelStatus: parcelStatus ?? null,
    status: "DISPATCHED",
    moneyStatus: null,
    returnDeclaredAt: null,
    partyHasPortal: 1,
  });
  return { label: CONSIGNMENT_VIEW_AR[key], cls: CONSIGNMENT_VIEW_CLS[key] };
}

function DeliveryCard({ row, busy, onConfirm, onPartial, onFail, onAcknowledge, onTransition, readOnly }: { row: DeliveryRow; busy: boolean; onConfirm: () => void; onPartial: () => void; onFail: () => void; onAcknowledge: () => void; onTransition: (toStatus: "ACCEPTED" | "PICKED_UP" | "OUT_FOR_DELIVERY") => void; readOnly: boolean }) {
  const needsClaimAck = row.kind === "consignment" && row.codClaimVersion != null && row.codClaimVersion > 1 && row.codClaimVersion > (row.courierAckClaimVersion ?? 0) && Number(row.codDue) > 0;
  const phone = row.customerPhone;
  const waMsg = `مرحباً${row.customerName ? " " + row.customerName : ""}، أنا مندوب توصيل مكتبة ومطبعة العربية بخصوص طلبك ${row.orderNumber}. أنا في الطريق إليك.`;
  return (
    <div className="rounded-2xl border border-border bg-card p-4 shadow-sm">
      <div className="mb-2 flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <span className="font-bold tracking-wider" dir="ltr">{row.orderNumber}</span>
            <SourceTag kind={row.kind} />
            {row.kind === "consignment" && (() => {
              const b = courierParcelBadge(row.status);
              return <span className={cn("rounded-md border px-1.5 py-0.5 text-2xs font-extrabold", b.cls)}>{b.label}</span>;
            })()}
            {row.externalTrackingRef && (
              <span className="rounded-md border border-muted-foreground/30 bg-muted/60 px-1.5 py-0.5 text-2xs font-mono text-muted-foreground" dir="ltr" title="مرجع إيصال الشركة">
                {row.externalTrackingRef}
              </span>
            )}
          </div>
          <div className="truncate text-sm text-muted-foreground">{row.customerName ?? "عميل"}</div>
          {row.kind === "consignment" && <DeliverySourceLink source={row} />}
          {(row.shipmentMemberCount ?? 1) > 1 && <div className="mt-1 text-xs text-muted-foreground">شحنة واحدة · {row.shipmentMemberCount} فواتير: {row.invoiceReferences?.join("، ")}</div>}
        </div>
        <div className="shrink-0 text-left">
          <div className="text-2xs text-muted-foreground">تحصيل نقدي مطلوب</div>
          <div className="text-lg font-extrabold tabular-nums text-money-positive" dir="ltr">{claimMoney(row.codDue)} د.ع</div>
          {/* توصيل مجاني: الزبون لا يدفع أجرة — الأجرة مستحقة للمندوب على المتجر */}
          {row.deliveryFree || row.feeCollection === "SHOP" ? (
            <div
              className="mt-1 inline-flex items-center gap-1 rounded-md border border-[var(--sem-pos)]/30 bg-[var(--sem-pos-bg)] px-1.5 py-0.5 text-2xs font-bold text-[var(--sem-pos)]"
              title="الزبون لا يدفع أجرة توصيل — الأجرة مستحقة لك على المتجر وتُسوّى في حسابك"
            >
              <Truck aria-hidden className="size-3 shrink-0" />
              توصيل مجاني (الأجرة على المتجر: {money(row.consignmentDeliveryFee ?? row.deliveryWaivedAmount)} د.ع)
            </div>
          ) : Number(row.courierFee) > 0 ? (
            <div className="text-2xs font-bold text-muted-foreground" dir="rtl">+ أجرتك: <span dir="ltr" className="tabular-nums">{money(row.courierFee)}</span> (تبقى لك)</div>
          ) : null}
        </div>
      </div>

      {row.kind === "consignment" && row.consignmentIds?.length && row.consignmentClaims?.length ? (
        <ul aria-label="مطالبات فواتير الشحنة" className="mb-3 space-y-1 rounded-md border p-2 text-xs">
          {row.consignmentClaims.map((claim) => (
            <li key={claim.consignmentId} className="flex justify-between gap-3">
              <span>{claim.invoiceNumber ? `فاتورة ${claim.invoiceNumber}` : `طرد ${claim.consignmentId}`}</span>
              <span dir="ltr" className="tabular-nums">{claimMoney(claim.amount)} د.ع</span>
            </li>
          ))}
        </ul>
      ) : null}

      {row.kind === "consignment" && row.codClaimVersion != null && (
        <div className="mb-3 flex flex-wrap items-center gap-2 rounded-md border p-2 text-xs">
          <span>نسخة مطالبة التحصيل {row.codClaimVersion} · المتبقي الحالي {claimMoney(row.codDue)} د.ع</span>
          {needsClaimAck && !readOnly ? <Button type="button" size="sm" variant="outline" disabled={busy} onClick={onAcknowledge}>أقرّ مبلغ التحصيل الحالي</Button> : <span className="text-muted-foreground">{Number(row.codDue) === 0 ? "لا تحصيل من العميل" : "مبلغ التحصيل مقَرّ"}</span>}
          {needsClaimAck && <span className="text-muted-foreground">راجع المبلغ الحالي قبل مطالبة العميل؛ الإقرار لا يسجل قبضاً أو تسليماً.</span>}
        </div>
      )}

      {(row.governorate || row.address || (row.latitude && row.longitude)) && (
        <div className="mb-3 flex items-start gap-1.5 text-xs text-muted-foreground">
          <MapPin aria-hidden className="mt-0.5 size-3.5 shrink-0" />
          <div className="leading-relaxed">
            {(row.governorate || row.address) && <div>{[row.governorate, row.address].filter(Boolean).join(" — ")}</div>}
            {row.latitude && row.longitude && (
              <a
                href={`https://www.google.com/maps?q=${encodeURIComponent(`${row.latitude},${row.longitude}`)}`}
                target="_blank"
                rel="noreferrer"
                className="font-bold text-primary hover:underline"
              >فتح الموقع على الخريطة</a>
            )}
          </div>
        </div>
      )}

      {row.kind === "consignment" && (row.acceptedAt || row.pickedUpAt || row.outForDeliveryAt || row.failureReason) && (
        <div className="mb-3 flex flex-wrap gap-x-3 gap-y-1 text-2xs text-muted-foreground">
          {row.acceptedAt && <span>قُبل: {fmtDateTime(row.acceptedAt)}</span>}
          {row.pickedUpAt && <span>استُلم: {fmtDateTime(row.pickedUpAt)}</span>}
          {row.outForDeliveryAt && <span>خرج: {fmtDateTime(row.outForDeliveryAt)}</span>}
          {row.failureReason && <span className="text-destructive">السبب: {row.failureReason}</span>}
        </div>
      )}

      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/60 pt-3">
        {/* أزرار التواصل (اتصال + واتساب) — بارتفاع مريح للمس باليد الواحدة */}
        <div className="flex items-center gap-2">
          {phone && (
            <>
              <a
                href={`tel:${phone}`}
                className="inline-flex min-h-10 items-center gap-1.5 rounded-xl border border-border bg-muted/25 px-3.5 py-2 text-xs font-extrabold transition touch-manipulation hover:bg-accent active:scale-[0.98]"
              >
                <Phone aria-hidden className="size-3.5" /> اتّصال
              </a>
              <button
                type="button"
                onClick={() => openWhatsApp(phone, waMsg)}
                className="inline-flex min-h-10 items-center gap-1.5 rounded-xl border border-[var(--brand-whatsapp)]/40 bg-[var(--brand-whatsapp)]/10 px-3.5 py-2 text-xs font-extrabold text-[var(--brand-whatsapp)] transition touch-manipulation hover:bg-[var(--brand-whatsapp)]/20 active:scale-[0.98]"
              >
                <MessageCircle aria-hidden className="size-3.5" /> واتساب
              </button>
            </>
          )}
        </div>

        {/* أزرار الإجراء المباشرة الصريحة — مريحة للإبهام باليد الواحدة */}
        {!readOnly && (
          <div className="ms-auto flex flex-wrap items-center gap-2">
            {row.kind === "consignment" && row.status === "ASSIGNED" && (
              <button
                type="button"
                onClick={() => onTransition("ACCEPTED")}
                disabled={busy}
                className="inline-flex min-h-10 items-center gap-1.5 rounded-xl border border-[var(--sem-info)]/40 bg-[var(--sem-info-bg)] px-3.5 py-2 text-xs font-extrabold text-[var(--sem-info)] transition touch-manipulation hover:opacity-90 active:scale-[0.98] disabled:opacity-50"
              >
                <Truck aria-hidden className="size-3.5" /> قبول المهمة
              </button>
            )}
            {row.kind === "consignment" && (row.status === "ASSIGNED" || row.status === "ACCEPTED") && (
              <button
                type="button"
                onClick={() => onTransition("PICKED_UP")}
                disabled={busy}
                className="inline-flex min-h-10 items-center gap-1.5 rounded-xl border border-[var(--sem-info)]/40 bg-[var(--sem-info-bg)] px-3.5 py-2 text-xs font-extrabold text-[var(--sem-info)] transition touch-manipulation hover:opacity-90 active:scale-[0.98] disabled:opacity-50"
              >
                <PackageCheck aria-hidden className="size-3.5" /> استلمت الطرد
              </button>
            )}
            {row.kind === "consignment" && row.status === "PICKED_UP" && (
              <button
                type="button"
                onClick={() => onTransition("OUT_FOR_DELIVERY")}
                disabled={busy}
                className="inline-flex min-h-10 items-center gap-1.5 rounded-xl border border-[var(--sem-pos)]/40 bg-[var(--sem-pos-bg)] px-3.5 py-2 text-xs font-extrabold text-[var(--sem-pos)] transition touch-manipulation hover:opacity-90 active:scale-[0.98] disabled:opacity-50"
              >
                <Truck aria-hidden className="size-3.5" /> خرجت للتوصيل
              </button>
            )}

            {row.kind === "consignment" && row.status === "FAILED" && (
              <button
                type="button"
                onClick={() => onTransition("OUT_FOR_DELIVERY")}
                disabled={busy}
                className="inline-flex min-h-10 items-center gap-1.5 rounded-xl border border-[var(--sem-pos)]/40 bg-[var(--sem-pos-bg)] px-3.5 py-2 text-xs font-extrabold text-[var(--sem-pos)] transition touch-manipulation hover:opacity-90 active:scale-[0.98] disabled:opacity-50"
              >
                <Truck aria-hidden className="size-3.5" /> إعادة محاولة التوصيل
              </button>
            )}

            {/* تعذّر التسليم */}
            {(row.kind === "online" || (row.kind === "consignment" && row.status !== "FAILED")) && (
              <button
                type="button"
                onClick={onFail}
                disabled={busy}
                className="inline-flex min-h-10 items-center gap-1.5 rounded-xl border border-[var(--sem-neg)]/40 px-3 py-2 text-xs font-extrabold text-[var(--sem-neg)] transition touch-manipulation hover:bg-[var(--sem-neg-bg)] active:scale-[0.98] disabled:opacity-50"
              >
                <XCircle aria-hidden className="size-3.5" /> تعذر التسليم
              </button>
            )}

            {/* تسليم جزئي — متاح للإرساليات التي عليها مبلغ مطلوب (غير المتعثرة) */}
            {row.kind === "consignment" && row.status !== "FAILED" && (row.shipmentMemberCount ?? 1) <= 1 && row.sourceType !== "AFTERCARE_EXECUTION" && (Number(row.codDue) > 0 || row.fulfillmentRequestId != null || row.sourceType === "FULFILLMENT_REQUEST") && (
              <button
                type="button"
                disabled={busy}
                onClick={onPartial}
                className="inline-flex min-h-10 items-center gap-1.5 rounded-xl border border-[var(--sem-warn)]/50 bg-[var(--sem-warn-bg)] px-3.5 py-2 text-xs font-extrabold text-[var(--sem-warn)] transition touch-manipulation hover:bg-[var(--sem-warn)]/20 active:scale-[0.98] disabled:opacity-50"
              >
                <AlertCircle aria-hidden className="size-3.5" /> {row.fulfillmentRequestId != null || row.sourceType === "FULFILLMENT_REQUEST" ? "سجل المقبوض الفعلي" : "تسليم جزئي"}
              </button>
            )}

            {/* تم التسليم بالكامل — يختفي عند FAILED حتى يعاد الإخراج للتوصيل */}
            {(row.kind === "online" || row.status !== "FAILED") && (
              <button
                type="button"
                onClick={onConfirm}
                disabled={busy || needsClaimAck}
                className="inline-flex min-h-10 items-center gap-1.5 rounded-xl bg-primary px-4 py-2 text-xs font-extrabold text-primary-foreground shadow-xs transition touch-manipulation hover:bg-primary/90 active:scale-[0.98] disabled:opacity-50"
              >
                {busy ? <Loader2 aria-hidden className="size-3.5 animate-spin" /> : <CheckCircle2 aria-hidden className="size-3.5" />}
                تم التسليم
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

/** حوار «تسليم جزئي»: إدخال المبلغ المقبوض فعلياً واختيار سبب العجز. z-[100]. */
function PartialModal({
  row,
  pending,
  onCancel,
  onConfirm,
}: {
  row: DeliveryRow;
  pending: boolean;
  onCancel: () => void;
  onConfirm: (amount: string, reason?: ShortfallReason, evidence?: string, handshakeOtp?: string) => void;
}) {
  const dueD = D(row.codDue ?? row.orderTotal ?? 0);
  const due = dueD.toFixed(2);
  const isRequest = row.fulfillmentRequestId != null || row.sourceType === "FULFILLMENT_REQUEST";
  const requiresOtp = Boolean(row.requiresHandshakeOtp);
  const [amountStr, setAmountStr] = useState("");
  const [evidence, setEvidence] = useState("");
  const [otp, setOtp] = useState("");
  const [reason, setReason] = useState<ShortfallReason>("PARTIAL_REFUSAL");

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !pending) onCancel();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [pending, onCancel]);

  const validMoney = /^(?:\d+|\d*\.\d{1,2})$/.test(amountStr);
  const actual = validMoney ? D(amountStr) : D(0);
  const excess = actual.gt(dueD) ? actual.minus(dueD) : D(0);
  const cleanOtp = otp.trim();
  const isValidOtp = !requiresOtp || /^\d{4}$/.test(cleanOtp);
  const isValidAmount = validMoney && actual.gte(0) && (isRequest || actual.lt(dueD)) && (!excess.gt(0) || evidence.trim().length >= 5) && isValidOtp;
  const shortage = actual.lt(dueD) ? dueD.minus(actual).toFixed(2) : "0.00";

  return (
    <div
      className="fixed inset-0 z-[100] flex items-center justify-center bg-[var(--pos-overlay)] p-4"
      role="dialog"
      aria-modal="true"
      aria-label="تسليم جزئي"
      onClick={onCancel}
      dir="rtl"
    >
      <div
        className="w-full max-w-md rounded-2xl bg-card p-5 shadow-xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="mb-2 flex items-center gap-2 text-base font-bold text-[var(--sem-warn)]">
          <AlertCircle aria-hidden className="size-5" />
          {isRequest ? "تسجيل المقبوض الفعلي للطرد" : "تسليم جزئي للطرد"} <span dir="ltr" className="tracking-wider">{row.orderNumber}</span>
        </div>

        <p className="mb-3 text-xs leading-relaxed text-muted-foreground">
          أدخل ما قبضته فعلياً. يُخصص المستحق لمستنداته ويُسجل العجز على جهة التوصيل بسبب معتمد؛ زيادة المقبوض على مطالبة الطلب تبقى التزاماً للعميل دون بيع جديد.
        </p>

        <div className="mb-4 rounded-lg border border-border bg-muted/40 p-3 text-xs space-y-1">
          <div className="flex justify-between">
            <span className="text-muted-foreground">المبلغ المطلوب كاملاً:</span>
            <span className="font-bold tabular-nums" dir="ltr">{claimMoney(due)} د.ع</span>
          </div>
          {isValidAmount && (
            <>
              <div className="flex justify-between font-medium text-[var(--sem-pos)]">
                <span>المقبوض:</span>
                <span className="tabular-nums" dir="ltr">{claimMoney(actual.toFixed(2))} د.ع</span>
              </div>
              <div className="flex justify-between font-bold text-[var(--sem-warn)]">
                <span>عجز التحصيل:</span>
                <span className="tabular-nums" dir="ltr">{claimMoney(shortage)} د.ع</span>
              </div>
            </>
          )}
        </div>

        <div className="space-y-3">
          <div>
            <label className="mb-1 block text-xs font-bold text-foreground">
              المبلغ المقبوض فعلياً (د.ع) <span className="text-destructive">*</span>
            </label>
            <MoneyInput
              value={amountStr}
              onChange={setAmountStr}
              ariaLabel="المبلغ المقبوض فعلياً"
              placeholder={isRequest ? "المبلغ الفعلي مع إثبات الزيادة" : `أقل من ${claimMoney(due)}`}
              className="w-full"
            />
            {excess.gt(0) && <p className="mt-1 text-xs text-muted-foreground">زيادة مقبوضة {claimMoney(excess.toFixed(2))} د.ع — يلزم إثبات، وتُحفظ للعميل دون زيادة المبيعات.</p>}
            {isRequest && <Input value={evidence} onChange={(event) => setEvidence(event.target.value)} placeholder="دليل القبض الفعلي (إلزامي عند الزيادة)" aria-label="دليل القبض الفعلي" className="mt-2" maxLength={2000} />}

          </div>

          <div>
            <label className="mb-1 block text-xs font-medium text-muted-foreground">
              سبب العجز / النقص
            </label>
            <div className="flex flex-wrap gap-1.5">
              {SHORTFALL_REASONS.map((r) => (
                <button
                  key={r}
                  type="button"
                  onClick={() => setReason(r)}
                  className={cn(
                    "rounded-full px-2.5 py-1 text-xs font-medium transition",
                    reason === r
                      ? "bg-[var(--sem-warn)] text-background"
                      : "bg-muted text-muted-foreground hover:bg-accent",
                  )}
                >
                  {SHORTFALL_REASON_LABEL_AR[r]}
                </button>
              ))}
            </div>
          </div>
          {requiresOtp && (
            <div>
              <label htmlFor="partial-delivery-otp" className="mb-1 block text-xs font-bold text-foreground">
                رمز تسليم العميل السري (PIN - 4 ارقام) <span className="text-destructive">*</span>
              </label>
              <Input
                id="partial-delivery-otp"
                aria-label="رمز تسليم العميل السري"
                value={otp}
                onChange={(e) => setOtp(e.target.value.replace(/\D/g, "").slice(0, 4))}
                placeholder="ادخل الرمز المكون من 4 ارقام من العميل"
                maxLength={4}
                dir="ltr"
                className="text-center font-mono font-bold tracking-widest"
              />
            </div>
          )}
        </div>

        <div className="mt-5 flex items-center justify-end gap-2">
          <button
            type="button"
            onClick={onCancel}
            disabled={pending}
            className="rounded-lg px-3 py-2 text-sm font-medium text-muted-foreground transition hover:bg-accent disabled:opacity-50"
          >
            تراجع
          </button>
          <button
            type="button"
            onClick={() => isValidAmount && onConfirm(actual.toFixed(2), actual.lt(dueD) ? reason : undefined, evidence.trim() || undefined, requiresOtp ? cleanOtp : undefined)}
            disabled={pending || !isValidAmount}
            className="flex items-center gap-1.5 rounded-lg bg-[var(--sem-warn)] px-4 py-2 text-sm font-bold text-background transition hover:bg-[var(--sem-warn-hover)] disabled:opacity-50"
          >
            {pending ? (
              <Loader2 aria-hidden className="size-4 animate-spin" />
            ) : (
              <CheckCircle2 aria-hidden className="size-4" />
            )}
            تأكيد التسليم الجزئي
          </button>
        </div>
      </div>
    </div>
  );
}

/** حوار «تعذّر التسليم»: سبب إلزامي ثم وسم الطرد وطلب رجوعه بلا عكس مالي أو مخزني. z-[100]. */
function FailModal({ row, pending, onCancel, onConfirm }: { row: DeliveryRow; pending: boolean; onCancel: () => void; onConfirm: (reason: string) => void }) {
  const [reason, setReason] = useState("");
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape" && !pending) onCancel(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [pending, onCancel]);
  const REASONS = ["رفض العميل الاستلام", "العميل غير متوفّر", "عنوان خاطئ", "تعذّر التواصل"];
  return (
    <div className="fixed inset-0 z-[100] flex items-center justify-center bg-[var(--pos-overlay)] p-4" role="dialog" aria-modal="true" aria-label="تعذّر التسليم" onClick={onCancel} dir="rtl">
      <div className="w-full max-w-md rounded-2xl bg-card p-5 shadow-xl" onClick={(e) => e.stopPropagation()}>
        <div className="mb-1 flex items-center gap-2 text-base font-bold text-[var(--sem-neg)]">
          <XCircle aria-hidden className="size-5" />
          تعذّر تسليم <span dir="ltr" className="tracking-wider">{row.orderNumber}</span>
        </div>
        <p className="mb-3 text-xs leading-relaxed text-muted-foreground">
          {row.kind === "consignment"
            ? "سيُسجَّل تعذّر المحاولة مع السبب، ويبقى الطرد قابلاً لإعادة المحاولة أو الإرجاع من الإدارة. لن يُلغى البيع أو يتحرك المخزون الآن."
            : "سيُسجَّل تعذّر المحاولة ويُطلب رجوع الطرد إلى الفرع. لن يُلغى البيع أو تتحرك الذمّة أو يعود المخزون قبل الاستلام والفحص."}
        </p>
        <div className="mb-2 flex flex-wrap gap-1.5">
          {REASONS.map((r) => (
            <button key={r} type="button" onClick={() => setReason(r)} className={`rounded-full px-2.5 py-1 text-xs font-medium transition ${reason === r ? "bg-[var(--sem-neg)] text-background" : "bg-muted text-muted-foreground hover:bg-accent"}`}>
              {r}
            </button>
          ))}
        </div>
        <textarea
          aria-label="سبب تعذّر التسليم"
          value={reason}
          onChange={(e) => setReason(e.target.value)}
          placeholder="سبب تعذّر التسليم…"
          rows={2}
          className="mb-4 w-full rounded-lg border border-border bg-transparent px-3 py-2 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
        />
        <div className="flex items-center justify-end gap-2">
          <button onClick={onCancel} disabled={pending} className="rounded-lg px-3 py-2 text-sm font-medium text-muted-foreground transition hover:bg-accent disabled:opacity-50">تراجع</button>
          <button
            onClick={() => reason.trim().length >= 3 && onConfirm(reason.trim())}
            disabled={pending || reason.trim().length < 3}
            className="flex items-center gap-1.5 rounded-lg bg-[var(--sem-neg)] px-4 py-2 text-sm font-bold text-background transition hover:bg-[var(--sem-neg-hover)] disabled:opacity-50"
          >
            {pending ? <Loader2 aria-hidden className="size-4 animate-spin" /> : <XCircle aria-hidden className="size-4" />}
            تأكيد التعذّر
          </button>
        </div>
      </div>
    </div>
  );
}

/** حوار «تأكيد تسليم طلب متجر»: إدخال رمز استلام الزبون (Handshake OTP) وتأكيد تحصيل COD. z-[100]. */
function OnlineDeliveryModal({
  row,
  pending,
  onCancel,
  onConfirm,
}: {
  row: DeliveryRow;
  pending: boolean;
  onCancel: () => void;
  onConfirm: (handshakeOtp?: string) => void;
}) {
  const [otp, setOtp] = useState("");
  const due = Number(row.codDue);
  const fee = Number(row.courierFee ?? 0);
  const isOnlineFree = row.deliveryFree === true;

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !pending) onCancel();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [pending, onCancel]);

  const cleanOtp = otp.trim();
  const isValidOtp = /^\d{4}$/.test(cleanOtp);

  return (
    <div
      className="fixed inset-0 z-[100] flex items-center justify-center bg-[var(--pos-overlay)] p-4"
      role="dialog"
      aria-modal="true"
      aria-label="تأكيد تسليم الطلب"
      onClick={onCancel}
      dir="rtl"
    >
      <div
        className="w-full max-w-md rounded-2xl bg-card p-5 shadow-xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="mb-2 flex items-center gap-2 text-base font-bold text-primary">
          <PackageCheck aria-hidden className="size-5" />
          تأكيد تسليم الطلب <span dir="ltr" className="tracking-wider">{row.orderNumber}</span>
        </div>

        <div className="mb-4 space-y-2 rounded-xl border border-border/80 bg-muted/30 p-3 text-xs leading-relaxed">
          {isOnlineFree && (
            <div className="flex items-center gap-1.5 font-bold text-[var(--sem-pos)]">
              <Truck aria-hidden className="size-4 shrink-0" />
              توصيل مجاني: لا تقبض أجرة التوصيل من الزبون، وأجرتك مستحقة على المتجر.
            </div>
          )}
          {due > 0 ? (
            <div>
              المطلوب تحصيله نقداً: <span className="font-extrabold tabular-nums text-money-positive">{claimMoney(row.codDue)} د.ع</span>
              {!isOnlineFree && fee > 0 && <span className="text-muted-foreground"> (+ أجرتك {money(row.courierFee)} د.ع تقبضها من الزبون)</span>}
              . سيُضاف مبلغ التوريد إلى عهدتك حتى تُورّده للمتجر.
            </div>
          ) : (
            <div className="text-muted-foreground">الطلب مدفوع مسبقاً — لا تحصيل نقدي مطلوب.</div>
          )}
        </div>

        {/* حقل رمز استلام العميل (Delivery Handshake OTP) */}
        <div className="mb-4">
          <label htmlFor="online-delivery-otp" className="mb-1.5 flex items-center justify-between text-xs font-bold text-foreground">
            <span className="flex items-center gap-1">
              <KeyRound aria-hidden className="size-3.5 text-primary" />
              رمز استلام الطلب
            </span>
            <span className="text-2xs font-semibold text-destructive">(الزامي - 4 ارقام)</span>
          </label>
          <input
            id="online-delivery-otp"
            aria-label="رمز استلام الطلب"
            type="text"
            inputMode="numeric"
            maxLength={4}
            value={otp}
            onChange={(e) => setOtp(e.target.value.replace(/\D/g, "").slice(0, 4))}
            placeholder="مثال: 5432 (4 أرقام)"
            dir="ltr"
            className="w-full rounded-lg border border-border bg-background px-3 py-2 text-center text-lg font-bold tracking-widest tabular-nums focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
          />
          <p className="mt-1 text-2xs text-muted-foreground">
            الرمز المكون من 4 أرقام الظاهر في شاشة تتبع الطلب لدى العميل لإثبات التسليم الفعلي يداً بيد.
          </p>
        </div>

        <div className="flex items-center justify-end gap-2">
          <button
            type="button"
            onClick={onCancel}
            disabled={pending}
            className="min-h-11 rounded-xl px-4 py-2 text-sm font-bold text-muted-foreground transition touch-manipulation hover:bg-accent disabled:opacity-50"
          >
            تراجع
          </button>
          <button
            type="button"
            onClick={() => isValidOtp && onConfirm(cleanOtp || undefined)}
            disabled={pending || !isValidOtp}
            className="inline-flex min-h-11 items-center gap-1.5 rounded-xl bg-primary px-4 py-2 text-sm font-extrabold text-primary-foreground shadow-xs transition touch-manipulation hover:bg-primary/90 disabled:opacity-50"
          >
            {pending ? (
              <Loader2 aria-hidden className="size-4 animate-spin" />
            ) : (
              <CheckCircle2 aria-hidden className="size-4" />
            )}
            تأكيد التسليم والتحصيل
          </button>
        </div>
      </div>
    </div>
  );
}
