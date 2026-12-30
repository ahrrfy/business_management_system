import { useContext, useEffect, useMemo, useRef, useState } from "react";
import { QueryClientContext } from "@tanstack/react-query";
import { AlertTriangle, Banknote, CheckCircle2, CreditCard, Truck, UserPlus } from "lucide-react";
import { Link } from "wouter";
import { Button } from "@/components/ui/button";
import { AnimatedDeliveryButton } from "@/components/delivery/AnimatedDeliveryButton";
import { WhatsAppStageActionsMenu } from "@/components/delivery/WhatsAppStageActionsMenu";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { MoneyInput } from "@/components/form/MoneyInput";
import { IntlPhoneInput } from "@/components/form/IntlPhoneInput";
import { AppSelect } from "@/components/ui/AppSelect";
import { PaymentReferenceField } from "@/components/pos/PaymentReferenceField";
import { D, fmt, moneyInput, positiveDiff, round2 } from "@/lib/money";
import { newClientRequestId } from "@/lib/countQueue";
import { getDeviceCode } from "@/lib/offline/outbox";
import {
  GOVERNORATES,
  deliveryFeeFor,
  stripLeadingGovernoratePrefixes,
} from "@shared/governorates";
import { DELIVERY_FEE_COLLECTION_DISPATCH_LABEL_AR, canUserWaiveDeliveryFee } from "@shared/deliveryFeeCollection";
import { hasModuleAccess, type PermissionMap } from "@shared/permissions";
import { notify } from "@/lib/notify";
import { trpc, type RouterOutputs } from "@/lib/trpc";
import { cn } from "@/lib/utils";
import { deliveryDriverOptions, requiresDeliveryDriver } from "./driverOptions";
import { CreditCollectionChoice } from "./CreditCollectionChoice";
import { TrackingBarcodeInput } from "./TrackingBarcodeInput";

export interface DispatchableOrder {
  id: number;
  branchId: number | null;
  orderNumber: string;
  title: string;
  sourceType?: string | null;
  customerName?: string | null;
  customerPhone?: string | null;
  salePrice: string;
  deposit?: string | null;
  paymentMode?: string | null;
  deliveryAddress?: string | null;
  governorate?: string | null;
  deliveryPhone?: string | null;
  deliveryFeeCollection?: "COURIER" | "COUNTER" | "SHOP" | null;
  deliveryCost?: string | null;
  notes?: string | null;
}

export type DispatchParty = RouterOutputs["delivery"]["listParties"][number];

export interface DispatchDeliveryFeeTender {
  method: "CASH" | "CARD";
  shiftId?: number | null;
  reference?: string | null;
  externalPaymentAttemptId?: number | null;
  externalPaymentDeviceId?: string | null;
  channel?: "PRINT_POS" | "SALES_COLLECTION";
}

export interface DispatchConfirmArgs {
  partyId: number;
  fee: string;
  feeCollection?: "COURIER" | "COUNTER" | "SHOP";
  recipientName: string;
  recipientPhone: string;
  deliveryAddress?: string;
  governorate?: string;
  notes?: string;
  assignedUserId?: number;
  /** رقم التتبع / المرجع الخارجي من شركة التوصيل (إلزامي للشركات). */
  externalTrackingRef?: string;
  collectCreditOnDelivery?: boolean;
  absorbHeldFeeDifferenceByShop?: boolean;
  deliveryFeeTender?: DispatchDeliveryFeeTender | null;
}

const CARD_COLORS = {
  border: "var(--border)",
  muted: "var(--muted)",
  mutedFg: "var(--muted-foreground)",
  fg: "var(--foreground)",
  amber: "var(--sem-warn)",
  success: "var(--sem-pos)",
};

export interface DispatchDialogProps {
  order: DispatchableOrder | null;
  parties: DispatchParty[];
  pending: boolean;
  externalPaymentChannel?: "PRINT_POS" | "SALES_COLLECTION";
  onClose: () => void;
  onConfirm: (args: DispatchConfirmArgs) => void;
  onDirectHandover?: () => void;
}

type OpenShiftOption = {
  shiftId: number;
  userId: number;
  userName: string;
  shiftType?: string;
};

type SiblingFeeHolder = {
  kind: "WORK_ORDER" | "INVOICE";
  id: number;
  documentNumber: string;
  heldNet: string;
};

interface DispatchDialogContentProps extends DispatchDialogProps {
  currentUserId: number | null;
  canWaiveShipping: boolean;
  canUseReceptionExternal: boolean;
  cashTenderEnabled?: boolean;
  openShifts: OpenShiftOption[];
  siblingFeeHolder: SiblingFeeHolder | null;
  serverHeldNet: string | number | null;
  serverBranchId: number | null;
  extConfirmPending: boolean;
  onInitiateExternalPayment: (vars: {
    branchId: number;
    method: "CARD" | "TRANSFER" | "WALLET";
    channel: "PRINT_POS" | "SALES_COLLECTION";
    amount: string;
    reference: string;
    requestId: string;
    deviceId: string;
  }) => Promise<{ attemptId: number }>;
  onConfirmExternalPayment: (vars: {
    branchId: number;
    attemptId: number;
    deviceId: string;
    channel: "PRINT_POS" | "SALES_COLLECTION";
  }) => Promise<unknown>;
}

const unavailableExtPayment = async (): Promise<never> => {
  throw new Error("External payment endpoint unavailable");
};

export function DispatchDialog(props: DispatchDialogProps) {
  const hasQueryClient = Boolean(useContext(QueryClientContext));
  if (!hasQueryClient) {
    return (
      <DispatchDialogContent
        {...props}
        currentUserId={null}
        canWaiveShipping
        canUseReceptionExternal={false}
        cashTenderEnabled={false}
        openShifts={[]}
        siblingFeeHolder={null}
        serverHeldNet={null}
        serverBranchId={props.order?.branchId ?? null}
        extConfirmPending={false}
        onInitiateExternalPayment={unavailableExtPayment}
        onConfirmExternalPayment={unavailableExtPayment}
      />
    );
  }
  return <DispatchDialogConnected {...props} />;
}

function DispatchDialogConnected(props: DispatchDialogProps) {
  const meQ = trpc.auth.me.useQuery();
  const canWaiveShipping = meQ.data ? canUserWaiveDeliveryFee(meQ.data) : true;
  const canUseReceptionExternal = Boolean(
    meQ.data?.role === "admin" ||
      (meQ.data?.role &&
        hasModuleAccess(
          meQ.data.role,
          (meQ.data.permissionsOverride ?? null) as PermissionMap | null,
          "workorders",
          "FULL",
        )),
  );
  const receptionInitExtM = trpc.reception.initiateExternalPayment.useMutation();
  const receptionConfirmExtM = trpc.reception.confirmExternalPayment.useMutation();
  const deliveryInitExtM = trpc.delivery.initiateExternalPayment.useMutation();
  const deliveryConfirmExtM = trpc.delivery.confirmExternalPayment.useMutation();
  const extConfirmPending =
    receptionInitExtM.isPending ||
    receptionConfirmExtM.isPending ||
    deliveryInitExtM.isPending ||
    deliveryConfirmExtM.isPending;

  const isOnlineOrder = props.order?.sourceType === "ONLINE_ORDER";
  const feeHeldQ = trpc.workOrders.deliveryFeeHeld.useQuery(
    { workOrderId: props.order?.id ?? 0 },
    { enabled: Boolean(props.order && !isOnlineOrder), staleTime: 0 },
  );

  return (
    <DispatchDialogContent
      {...props}
      currentUserId={meQ.data?.id ?? null}
      canWaiveShipping={canWaiveShipping}
      canUseReceptionExternal={canUseReceptionExternal}
      cashTenderEnabled
      openShifts={feeHeldQ.data?.openShifts ?? []}
      siblingFeeHolder={feeHeldQ.data?.siblingFeeHolder ?? null}
      serverHeldNet={feeHeldQ.data?.net ?? null}
      serverBranchId={feeHeldQ.data?.branchId ?? props.order?.branchId ?? null}
      extConfirmPending={extConfirmPending}
      onInitiateExternalPayment={(vars) =>
        canUseReceptionExternal
          ? receptionInitExtM.mutateAsync(vars)
          : deliveryInitExtM.mutateAsync(vars)
      }
      onConfirmExternalPayment={(vars) =>
        canUseReceptionExternal
          ? receptionConfirmExtM.mutateAsync(vars)
          : deliveryConfirmExtM.mutateAsync(vars)
      }
    />
  );
}

function DispatchDialogContent({
  order,
  parties,
  pending,
  externalPaymentChannel,
  onClose,
  onConfirm,
  onDirectHandover,
  currentUserId,
  canWaiveShipping,
  canUseReceptionExternal,
  cashTenderEnabled = true,
  openShifts,
  siblingFeeHolder,
  serverHeldNet,
  serverBranchId,
  extConfirmPending,
  onInitiateExternalPayment,
  onConfirmExternalPayment,
}: DispatchDialogContentProps) {
  const [partyId, setPartyId] = useState<string>("");
  const [fee, setFee] = useState<string>("0");
  const [feeCollection, setFeeCollection] = useState<"COURIER" | "COUNTER" | "SHOP">("COURIER");
  const [recipientName, setRecipientName] = useState("");
  const [recipientPhone, setRecipientPhone] = useState("");
  const [deliveryAddress, setDeliveryAddress] = useState("");
  const [governorate, setGovernorate] = useState("");
  const [notes, setNotes] = useState("");
  const [assignedUserId, setAssignedUserId] = useState("");
  const [externalTrackingRef, setExternalTrackingRef] = useState("");
  const [collectCreditOnDelivery, setCollectCreditOnDelivery] = useState<boolean>();
  const [absorbHeldDiff, setAbsorbHeldDiff] = useState(false);
  const [tenderMethod, setTenderMethod] = useState<"CASH" | "CARD">("CASH");
  const [feeShiftId, setFeeShiftId] = useState<number | null>(null);
  const [cardRef, setCardRef] = useState("");
  const [extProof, setExtProof] = useState<{
    attemptId: number;
    deviceId: string;
    fingerprint: string;
  } | null>(null);
  const [extError, setExtError] = useState<string | null>(null);
  const sessionReqRef = useRef<string>(newClientRequestId());

  const effectiveChannel: "PRINT_POS" | "SALES_COLLECTION" =
    canUseReceptionExternal ? (externalPaymentChannel ?? "PRINT_POS") : "SALES_COLLECTION";
  const isOnlineOrder = order?.sourceType === "ONLINE_ORDER";

  const selectedParty = parties.find((p) => String(p.id) === partyId);
  const driverChoices = order?.branchId != null ? deliveryDriverOptions(selectedParty, order.branchId) : [];
  const requiresDriver = requiresDeliveryDriver(selectedParty);
  const invalidDriver = assignedUserId !== "" && !driverChoices.some((driver) => driver.userId === Number(assignedUserId));

  useMemo(() => {
    if (order) {
      sessionReqRef.current = newClientRequestId();
      setPartyId("");
      const parsedAddr = stripLeadingGovernoratePrefixes(order.deliveryAddress ?? "");
      const initGov = order.governorate?.trim() || parsedAddr.detectedGov;
      const initGovQuote = initGov ? deliveryFeeFor(initGov) : 0;
      const savedCostD = D(order.deliveryCost);
      const isPrepaidOrder =
        positiveDiff(order.salePrice, order.deposit).isZero() &&
        order.paymentMode !== "CREDIT";
      setFee(
        savedCostD.gt(0)
          ? savedCostD.toFixed(2)
          : initGovQuote > 0
            ? D(initGovQuote).toFixed(2)
            : "0.00",
      );
      setFeeCollection(
        order.deliveryFeeCollection ?? (isPrepaidOrder ? "SHOP" : "COURIER"),
      );
      setRecipientName(order.customerName?.trim() || "");
      setRecipientPhone(order.deliveryPhone?.trim() || order.customerPhone?.trim() || "");
      setDeliveryAddress(parsedAddr.cleanAddress || order.deliveryAddress?.trim() || "");
      setGovernorate(initGov);
      setNotes(order.notes?.trim() || "");
      setAssignedUserId("");
      setExternalTrackingRef("");
      setCollectCreditOnDelivery(undefined);
      setAbsorbHeldDiff(false);
      setTenderMethod("CASH");
      setFeeShiftId(null);
      setCardRef("");
      setExtProof(null);
      setExtError(null);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [order?.id, order?.sourceType]);

  useEffect(() => {
    if (openShifts.length === 1) {
      setFeeShiftId(openShifts[0]!.shiftId);
    } else if (openShifts.length > 1 && feeShiftId == null) {
      const ownShift = openShifts.find(
        (s) => s.userId === currentUserId && s.shiftType === "RECEPTION",
      );
      if (ownShift) setFeeShiftId(ownShift.shiftId);
    }
  }, [openShifts.length, currentUserId]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!order) return null;

  const fixedOnlineFee = isOnlineOrder;
  const remaining = positiveDiff(order.salePrice, order.deposit);
  const creditChoiceRequired = order.paymentMode === "CREDIT" && remaining.gt(0);
  const cod = creditChoiceRequired && collectCreditOnDelivery !== true ? D(0) : remaining;
  const feeNum = moneyInput(fee).isPositive() ? moneyInput(fee) : D(0);

  const serverHeldNetD = round2(D(serverHeldNet ?? 0));
  const savedCounterFeeD = serverHeldNetD.gt(0)
    ? serverHeldNetD
    : order.deliveryFeeCollection === "COUNTER"
      ? round2(D(order.deliveryCost ?? 0))
      : D(0);
  const effectiveFeeCollection = savedCounterFeeD.gt(0) ? "COUNTER" : feeCollection;
  const counterHeldDiffD =
    effectiveFeeCollection === "COUNTER" && savedCounterFeeD.gt(0) && feeNum.gt(savedCounterFeeD)
      ? round2(feeNum.minus(savedCounterFeeD))
      : D(0);
  const needsHeldDiffAbsorption = counterHeldDiffD.gt(0);
  const counterBlockedBySibling = siblingFeeHolder != null && savedCounterFeeD.lte(0);

  const counterDeltaD =
    !fixedOnlineFee &&
    effectiveFeeCollection === "COUNTER" &&
    !counterBlockedBySibling &&
    !absorbHeldDiff &&
    feeNum.gt(savedCounterFeeD)
      ? round2(feeNum.minus(savedCounterFeeD))
      : D(0);
  const needFeePayment = counterDeltaD.gt(0);
  const needShiftPick = needFeePayment && tenderMethod === "CASH" && openShifts.length > 1;
  const branchIdForExt = serverBranchId ?? order.branchId;
  const cardFingerprint =
    branchIdForExt != null && counterDeltaD.gt(0)
      ? `${branchIdForExt}|CARD|${counterDeltaD.toFixed(2)}|${cardRef.trim().toUpperCase()}`
      : "";
  const cardConfirmed =
    tenderMethod === "CARD" &&
    counterDeltaD.gt(0) &&
    extProof != null &&
    extProof.fingerprint === cardFingerprint;

  const customerPaysCourier = effectiveFeeCollection === "COURIER" ? cod.plus(feeNum) : cod;
  const feeCollectionLabel =
    effectiveFeeCollection === "COURIER"
      ? "المندوب يقبض الأجرة"
      : effectiveFeeCollection === "COUNTER"
        ? "الأجرة مقبوضة بالكاونتر"
        : "المكتبة تتحمّل الأجرة";

  const pickParty = (id: string) => {
    setPartyId(id);
    setAssignedUserId("");
    setExternalTrackingRef("");
    const p = parties.find((x) => String(x.id) === id);
    if (p && !fixedOnlineFee && effectiveFeeCollection !== "COUNTER") {
      const partyDef = D(p.defaultFee ?? 0);
      const savedOrderFee = D(order.deliveryCost ?? 0);
      if (partyDef.gt(0) || savedOrderFee.lte(0)) {
        setFee(partyDef.toFixed(2));
      }
    }
  };

  const handleConfirmExternal = async () => {
    setExtError(null);
    if (branchIdForExt == null || !counterDeltaD.gt(0) || !cardRef.trim()) return;
    try {
      const deviceId = await getDeviceCode();
      const amt = counterDeltaD.toFixed(2);
      const reqId = `${sessionReqRef.current}:CARD:${amt}`;
      const init = await onInitiateExternalPayment({
        branchId: Number(branchIdForExt),
        method: "CARD",
        channel: effectiveChannel,
        amount: amt,
        reference: cardRef.trim(),
        requestId: reqId,
        deviceId,
      });
      await onConfirmExternalPayment({
        branchId: Number(branchIdForExt),
        attemptId: init.attemptId,
        deviceId,
        channel: effectiveChannel,
      });
      setExtProof({
        attemptId: init.attemptId,
        deviceId,
        fingerprint: `${branchIdForExt}|CARD|${amt}|${cardRef.trim().toUpperCase()}`,
      });
    } catch (err) {
      setExtError(err instanceof Error ? err.message : "تعذّر تأكيد الدفع بالبطاقة");
    }
  };

  const submit = () => {
    if (creditChoiceRequired && collectCreditOnDelivery == null) {
      notify.err("اختر طريقة تحصيل الرصيد الآجل");
      return;
    }
    if (!partyId) {
      notify.err("اختر جهة التوصيل");
      return;
    }
    if ((requiresDriver && !assignedUserId) || invalidDriver) {
      notify.err("اختر مندوباً موظفاً نشطاً من فرع الطلب صراحةً");
      return;
    }
    if (selectedParty?.partyType === "COMPANY" && !externalTrackingRef.trim()) {
      notify.err("رقم بوليصة شركة التوصيل مطلوب", "امسح باركود البوليصة أو أدخل الرقم المطبوع أسفله.");
      return;
    }
    if ((effectiveFeeCollection === "SHOP" || effectiveFeeCollection === "COUNTER") && feeNum.lte(0)) {
      notify.err(
        "أدخل أجرة جهة التوصيل",
        effectiveFeeCollection === "SHOP"
          ? "التوصيل على المكتبة يتطلب تحديد أجرة جهة التوصيل (أكبر من صفر) ليتم استقطاعها أو دفعها للجهة."
          : "التحصيل بالكاونتر يتطلب أجرة توصيل موجبة أكبر من صفر.",
      );
      return;
    }
    if (effectiveFeeCollection === "COUNTER" && counterBlockedBySibling) {
      notify.err("أمانة أجرة التوصيل محصّلة مسبقاً على المستند الرئيسي للطلب الموحّد");
      return;
    }
    if (needShiftPick && feeShiftId == null) {
      notify.err("اختر الوردية المستلمة لأجرة التوصيل");
      return;
    }
    if (needFeePayment && tenderMethod === "CASH" && !cashTenderEnabled) {
      notify.err("يتعذّر تحصيل فرق الأجرة نقداً خارج جلسة الخادم");
      return;
    }
    if (needFeePayment && tenderMethod === "CARD" && !cardConfirmed) {
      notify.err("أكّد نجاح الدفع بالبطاقة أولاً");
      return;
    }
    const resolvedCashShiftId =
      feeShiftId ?? (openShifts.length === 1 ? openShifts[0]!.shiftId : null);
    const tenderPayload: DispatchDeliveryFeeTender | undefined = needFeePayment
      ? tenderMethod === "CASH"
        ? {
            method: "CASH",
            shiftId: resolvedCashShiftId,
            channel: effectiveChannel,
          }
        : {
            method: "CARD",
            reference: cardRef.trim(),
            externalPaymentAttemptId: extProof?.attemptId ?? null,
            externalPaymentDeviceId: extProof?.deviceId ?? null,
            channel: effectiveChannel,
          }
      : undefined;

    onConfirm({
      partyId: Number(partyId),
      fee: fee || "0",
      feeCollection: effectiveFeeCollection,
      recipientName: recipientName.trim(),
      recipientPhone: recipientPhone.trim(),
      deliveryAddress: deliveryAddress.trim() || undefined,
      ...(governorate ? { governorate } : {}),
      notes: notes.trim() || undefined,
      assignedUserId: assignedUserId ? Number(assignedUserId) : undefined,
      externalTrackingRef:
        selectedParty?.partyType === "COMPANY" && externalTrackingRef.trim()
          ? externalTrackingRef.trim()
          : undefined,
      ...(creditChoiceRequired ? { collectCreditOnDelivery } : {}),
      ...(needsHeldDiffAbsorption && absorbHeldDiff ? { absorbHeldFeeDifferenceByShop: true } : {}),
      ...(tenderPayload ? { deliveryFeeTender: tenderPayload } : {}),
    });
  };

  return (
    <div className="fixed inset-0 z-[100] flex items-center justify-center bg-[var(--pos-overlay)] backdrop-blur-sm p-4" dir="rtl" onClick={onClose}>
      <div
        role="dialog"
        aria-modal="true"
        data-state="open"
        aria-labelledby="dispatch-dialog-title"
        className="w-full max-w-md max-h-[90vh] overflow-y-auto rounded-2xl border border-border/80 bg-card p-6 shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <h3 id="dispatch-dialog-title" className="mb-1 text-lg font-extrabold">تسليم «{order.title}»</h3>
        <p className="mb-4 text-xs text-muted-foreground">{order.orderNumber} — {order.customerName ?? "عميل نقدي"}</p>

        {onDirectHandover && (
          <div className="mb-5 rounded-xl border-2 border-[var(--sem-pos)]/40 bg-[var(--sem-pos-bg)] p-3.5">
            <div className="flex items-center justify-between gap-3">
              <div>
                <h4 className="text-sm font-black text-[var(--sem-pos)]">تسليم مباشر للزبون الآن</h4>
                <p className="text-xs text-muted-foreground">الزبون حاضر في المحل · تحصيل نقدي فوري وإغلاق الأمر من اللوحة</p>
              </div>
              <Button
                type="button"
                variant="default"
                className="shrink-0 bg-[var(--sem-pos)] font-black text-background hover:bg-[var(--sem-pos-hover)]"
                disabled={pending}
                onClick={onDirectHandover}
              >
                <CheckCircle2 aria-hidden className="size-4 me-1.5" />
                تسليم مباشر (نقدي)
              </Button>
            </div>
          </div>
        )}

        <div className="mb-2 text-xs font-bold text-muted-foreground">أو إسناد لشركة/مندوب توصيل:</div>
        <div className="mb-3 grid gap-3 sm:grid-cols-2">
          <div>
            <label htmlFor="dispatch-party-select" className="mb-1.5 block text-sm font-bold">جهة التوصيل</label>
            {parties.length === 0 ? (
              <div className="flex flex-col items-start gap-2 rounded-md border border-[var(--sem-warn)]/50 bg-[var(--sem-warn-bg)] p-3 text-xs">
                <div className="flex items-center gap-1.5 font-bold text-[var(--sem-warn)]">
                  <Truck aria-hidden className="size-3.5" />
                  لا مناديب أو شركات توصيل مُعرَّفون بعد
                </div>
                <div className="text-muted-foreground">
                  أضِف مندوباً أو شركة توصيل أوّلاً من صفحة «جهات التوصيل» ثمّ عُدْ لتسليم هذا الطلب.
                </div>
                <Link href="/delivery/parties" onClick={onClose}>
                  <Button size="sm" variant="outline" className="mt-1">
                    <UserPlus aria-hidden className="size-3.5" /> فتح صفحة جهات التوصيل
                  </Button>
                </Link>
              </div>
            ) : (
              <AppSelect id="dispatch-party-select" aria-label="جهة التوصيل" value={partyId} onValueChange={pickParty} placeholder="— اختر —" className="h-11">
                {parties.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name} ({p.partyType === "COMPANY" ? "شركة" : "مندوب"}){p.hasPortalAccess === false ? " — بلا حساب بوابة" : ""}
                  </option>
                ))}
              </AppSelect>
            )}
          </div>
          <div>
            <label className="mb-1.5 block text-sm font-bold">أجرة التوصيل (د.ع)</label>
            {fixedOnlineFee ? (
              <div role="status" aria-label="أجرة التوصيل المثبتة" className="flex h-11 items-center justify-end rounded-md border px-3 tabular-nums">{fmt(fee)} د.ع</div>
            ) : (
              <MoneyInput
                value={fee}
                onChange={(next) => {
                  setFee(next);
                  setAbsorbHeldDiff(false);
                }}
                className="h-11 text-end tabular-nums"
                ariaLabel="أجرة التوصيل"
              />
            )}
          </div>
        </div>

        {!fixedOnlineFee && (
          <div className="mb-3">
            <label htmlFor="dispatch-fee-collection" className="mb-1.5 block text-sm font-bold">تحصيل أجرة التوصيل</label>
            <AppSelect
              id="dispatch-fee-collection"
              aria-label="تحصيل أجرة التوصيل"
              value={effectiveFeeCollection}
              disabled={savedCounterFeeD.gt(0)}
              onValueChange={(v) => {
                const next = v as "COURIER" | "COUNTER" | "SHOP";
                if (next === "SHOP" && !canWaiveShipping) return;
                setFeeCollection(next);
                setAbsorbHeldDiff(false);
                setExtProof(null);
                setExtError(null);
              }}
              className="h-11"
            >
              <option value="COURIER">{DELIVERY_FEE_COLLECTION_DISPATCH_LABEL_AR.COURIER}</option>
              <option value="COUNTER" disabled={counterBlockedBySibling}>
                {counterBlockedBySibling
                  ? "مقبوضة بالكاونتر (محصّلة على المستند الشقيق)"
                  : DELIVERY_FEE_COLLECTION_DISPATCH_LABEL_AR.COUNTER}
              </option>
              {(canWaiveShipping || effectiveFeeCollection === "SHOP") && (
                <option value="SHOP">{DELIVERY_FEE_COLLECTION_DISPATCH_LABEL_AR.SHOP}</option>
              )}
            </AppSelect>
          </div>
        )}

        <div className="mb-3 grid gap-3 sm:grid-cols-2">
          <div>
            <label htmlFor="dispatch-recipient-name" className="mb-1.5 block text-sm font-bold">اسم المستلم</label>
            <Input id="dispatch-recipient-name" aria-label="اسم المستلم" value={recipientName} onChange={(e) => setRecipientName(e.target.value)} placeholder="اسم من يستلم الطلب" className="h-11" />
          </div>
          <div>
            <label className="mb-1.5 block text-sm font-bold">هاتف المستلم</label>
            <IntlPhoneInput value={recipientPhone} onChange={setRecipientPhone} ariaLabel="هاتف المستلم" className="h-11" />
          </div>
        </div>

        {savedCounterFeeD.gt(0) && effectiveFeeCollection === "COUNTER" && (
          <div
            role="status"
            className="mb-3 space-y-2 rounded-md border border-[var(--sem-warn)]/40 bg-[var(--sem-warn-bg)] p-2.5 text-xs font-semibold text-[var(--sem-warn)]"
          >
            <div className="flex items-start gap-2">
              <CheckCircle2 aria-hidden className="mt-0.5 size-4 shrink-0" />
              <span>
                أجرة التوصيل مقبوضة مسبقاً في الاستقبال ({fmt(savedCounterFeeD.toFixed(2))} د.ع) — لا تطلب الأجرة من الزبون عند التسليم
              </span>
            </div>
            {needsHeldDiffAbsorption && (
              <label className="flex cursor-pointer items-start gap-2 border-t border-[var(--sem-warn)]/30 pt-2 text-xs font-bold text-foreground">
                <input
                  type="checkbox"
                  checked={absorbHeldDiff}
                  onChange={(e) => setAbsorbHeldDiff(e.target.checked)}
                  className="mt-0.5 size-4 accent-primary"
                />
                <span>
                  تحمّل المكتبة فرق الأجرة ({fmt(counterHeldDiffD.toFixed(2))} د.ع) بدلاً من قبض الفرق الآن
                </span>
              </label>
            )}
          </div>
        )}

        {needFeePayment && (
          <div className="mb-3 space-y-2.5 rounded-xl border border-primary/30 bg-primary/5 p-3">
            <div className="flex items-center justify-between text-xs font-bold">
              <span>{savedCounterFeeD.gt(0) ? "فرق الأجرة المطلوب قبضه الآن:" : "أجرة التوصيل المطلوب قبضها الآن:"}</span>
              <span dir="ltr" className="text-sm font-black tabular-nums text-primary">
                {fmt(counterDeltaD.toFixed(2))} د.ع
              </span>
            </div>
            <div className="grid grid-cols-2 gap-2">
              <button
                type="button"
                onClick={() => {
                  setTenderMethod("CASH");
                  setExtError(null);
                }}
                className={cn(
                  "flex items-center justify-center gap-1.5 rounded-lg border py-2 text-xs font-bold transition-colors",
                  tenderMethod === "CASH"
                    ? "border-primary bg-primary text-primary-foreground"
                    : "border-border bg-card text-foreground hover:bg-muted",
                )}
              >
                <Banknote aria-hidden className="size-3.5" /> نقداً (CASH)
              </button>
              <button
                type="button"
                onClick={() => {
                  setTenderMethod("CARD");
                  setExtError(null);
                }}
                className={cn(
                  "flex items-center justify-center gap-1.5 rounded-lg border py-2 text-xs font-bold transition-colors",
                  tenderMethod === "CARD"
                    ? "border-primary bg-primary text-primary-foreground"
                    : "border-border bg-card text-foreground hover:bg-muted",
                )}
              >
                <CreditCard aria-hidden className="size-3.5" /> بطاقة (CARD)
              </button>
            </div>
            {tenderMethod === "CASH" && openShifts.length > 1 && (
              <div className="space-y-1">
                <Label htmlFor="dispatch-fee-shift" className="text-xs font-bold">
                  الوردية المستلمة لأجرة التوصيل
                </Label>
                <AppSelect
                  id="dispatch-fee-shift"
                  aria-label="الوردية المستلمة لأجرة التوصيل"
                  value={feeShiftId != null ? String(feeShiftId) : ""}
                  onValueChange={(v) => setFeeShiftId(v ? Number(v) : null)}
                >
                  <option value="">اختر الوردية...</option>
                  {openShifts.map((sh) => (
                    <option key={sh.shiftId} value={String(sh.shiftId)}>
                      {sh.userName} — وردية #{sh.shiftId}
                    </option>
                  ))}
                </AppSelect>
              </div>
            )}
            {tenderMethod === "CASH" && openShifts.length === 1 && (
              <p className="text-2xs text-muted-foreground">
                الدرج المستلم: {openShifts[0]!.userName} — وردية #{openShifts[0]!.shiftId}
              </p>
            )}
            {tenderMethod === "CARD" && (
              <div className="space-y-1.5">
                <PaymentReferenceField
                  inputId="dispatch-fee-card-ref"
                  value={cardRef}
                  onChange={setCardRef}
                  method="CARD"
                  confirmed={cardConfirmed}
                  confirming={extConfirmPending}
                  onConfirm={() => void handleConfirmExternal()}
                  colors={CARD_COLORS}
                />
                {extError && <p className="text-xs font-semibold text-destructive">{extError}</p>}
              </div>
            )}
          </div>
        )}

        {effectiveFeeCollection === "SHOP" && (
          <div
            role="status"
            className="mb-3 flex items-start gap-2 rounded-md border border-[var(--sem-pos)]/40 bg-[var(--sem-pos-bg)] p-2.5 text-xs font-semibold text-[var(--sem-pos)]"
          >
            <CheckCircle2 aria-hidden className="mt-0.5 size-4 shrink-0" />
            <span>
              {cod.isZero()
                ? "الطلب مسدّد مسبقاً — ضُبطت أجرة التوصيل على المكتبة لحفظ حق جهة التوصيل دون مطالبة الزبون"
                : "التوصيل مجاني للزبون — التوصيل 0 د.ع على الزبون، وأجرة المندوب على المكتبة"}
            </span>
          </div>
        )}
        <div className="mb-3 grid gap-3 sm:grid-cols-2">
          <div>
            <label htmlFor="dispatch-gov" className="mb-1.5 block text-sm font-bold">المحافظة</label>
            <AppSelect
              id="dispatch-gov"
              value={governorate}
              onValueChange={(value) => {
                const prevQuote = governorate ? deliveryFeeFor(governorate) : 0;
                const partyDef = round2(D(selectedParty?.defaultFee ?? 0));
                const curFeeD = moneyInput(fee);
                const matchesPrevQuote = prevQuote > 0 && curFeeD.eq(prevQuote);
                const matchesPartyDef = partyDef.gt(0) && curFeeD.eq(partyDef);
                setGovernorate(value);
                if (
                  value &&
                  !fixedOnlineFee &&
                  (curFeeD.lte(0) || matchesPrevQuote || matchesPartyDef)
                ) {
                  const quote = deliveryFeeFor(value);
                  if (quote > 0) setFee(D(quote).toFixed(2));
                }
              }}
              aria-label="المحافظة"
              className="h-11"
            >
              <option value="">اختر المحافظة (اختياري)</option>
              {GOVERNORATES.map((g) => (
                <option key={g.id} value={g.id}>
                  {g.name}
                </option>
              ))}
            </AppSelect>
          </div>
          <div>
            <label htmlFor="dispatch-address" className="mb-1.5 block text-sm font-bold">عنوان التوصيل</label>
            <Input id="dispatch-address" aria-label="عنوان التوصيل" value={deliveryAddress} onChange={(e) => setDeliveryAddress(e.target.value)} placeholder="المدينة - الحي - أقرب نقطة دالة…" className="h-11" />
          </div>
        </div>
        <div className="mb-3">
          <label htmlFor="dispatch-notes" className="mb-1.5 block text-sm font-bold">ملاحظات التوصيل</label>
          <Input id="dispatch-notes" aria-label="ملاحظات التوصيل" value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="أي تعليمات للمندوب أو وقت التسليم المفضل…" className="h-11" />
        </div>
        <div className="mb-4 space-y-1 rounded-md border bg-muted/30 p-3 text-sm">
          <div className="flex justify-between"><span className="text-muted-foreground">سعر البيع</span><span dir="ltr" className="tabular-nums">{fmt(order.salePrice)} د.ع</span></div>
          {D(order.deposit).isPositive() && <div className="flex justify-between"><span className="text-muted-foreground">العربون المقبوض</span><span dir="ltr" className="tabular-nums text-[var(--sem-pos)]">−{fmt(order.deposit ?? "0")} د.ع</span></div>}
          <div className="flex justify-between border-t pt-1"><span className="text-muted-foreground">مبلغ التحصيل (COD)</span><span dir="ltr" className="tabular-nums">{fmt(String(cod))} د.ع</span></div>
          {feeNum.isPositive() && (
            <div className="flex justify-between text-xs"><span className="text-muted-foreground">أجرة التوصيل — {feeCollectionLabel}</span><span dir="ltr" className="tabular-nums">{fmt(String(feeNum))} د.ع</span></div>
          )}
          <div className="flex justify-between border-t border-[var(--sem-info)] pt-2 mt-1 text-base font-black text-[var(--sem-info)]">
            <span>يدفعه العميل للمندوب</span>
            <span dir="ltr" className="tabular-nums">{fmt(String(customerPaysCourier))} د.ع</span>
          </div>
        </div>
        {(requiresDriver || (selectedParty?.partyType === "COMPANY" && driverChoices.length > 0)) && (
          <div className="mb-3">
            <label className="mb-1.5 block text-sm font-bold">{requiresDriver ? "المندوب الموظف المحدد" : "السائق داخل الشركة"}</label>
            <AppSelect
              value={assignedUserId}
              onValueChange={setAssignedUserId}
              aria-label={requiresDriver ? "المندوب الموظف المحدد" : "السائق داخل الشركة"}
              className="h-11"
            >
              <option value="">{requiresDriver ? "اختر موظفاً نشطاً من الفرع صراحة" : "طابور الشركة — يطالب به أول سائق"}</option>
              {driverChoices.map((driver) => (
                <option key={driver.userId} value={driver.userId}>{driver.name}</option>
              ))}
            </AppSelect>
            {requiresDriver && driverChoices.length === 0 && <p className="text-xs text-destructive">لا يوجد حساب مندوب نشط مؤهل في فرع الطلب؛ راجع ربط جهة التوصيل قبل الإسناد.</p>}
          </div>
        )}
        {selectedParty?.partyType === "COMPANY" && (
          <div className="mb-3">
            <label htmlFor="dispatch-tracking-ref" className="mb-1.5 block text-sm font-bold">
              رقم تتبّع / بوليصة الشركة
              <span className="mr-1.5 text-destructive">*</span>
            </label>
            <TrackingBarcodeInput
              id="dispatch-tracking-ref"
              aria-label="رقم تتبع أو بوليصة الشركة"
              value={externalTrackingRef}
              onChange={setExternalTrackingRef}
              placeholder="امسح باركود بوليصة الشركة أو أدخل الرقم…"
              maxLength={100}
              inputClassName="h-9 text-sm font-mono"
            />
          </div>
        )}
        {selectedParty?.hasPortalAccess === false && (
          <p className="mb-3 rounded-md border border-[var(--sem-warn)]/40 bg-[var(--sem-warn-bg)] p-2 text-xs font-medium text-[var(--sem-warn)]">
            هذه الجهة بلا حساب بوابة؛ سيُسجَّل الإسناد إدارياً لكنها لن ترى الطلب في «توصيلاتي» حتى تربط حساباً بها.
          </p>
        )}
        {creditChoiceRequired && <div className="mb-3"><CreditCollectionChoice creditAmount={remaining.toFixed(2)} fee={fee} feeCollection={effectiveFeeCollection} value={collectCreditOnDelivery} onChange={setCollectCreditOnDelivery} disabled={pending} /></div>}
        <div className="mb-3 flex justify-end">
          <WhatsAppStageActionsMenu
            data={{
              orderNumber: order.orderNumber,
              title: order.title,
              customerName: recipientName || order.customerName,
              customerPhone: recipientPhone || order.deliveryPhone || order.customerPhone,
              deliveryAddress: deliveryAddress || order.deliveryAddress,
              courierName: selectedParty?.name,
              codAmount: cod.toFixed(2),
              deliveryFee: feeNum.toFixed(2),
              feeCollection: effectiveFeeCollection,
            }}
            size="sm"
            label="معاينة رسائل واتساب للطلب"
          />
        </div>
        <p className="mb-4 flex items-start gap-1.5 text-xs text-destructive">
          <AlertTriangle aria-hidden className="mt-0.5 size-3.5 shrink-0" />
          <span>ستُسنَد مطالبة بضاعة بقيمة {fmt(String(cod))} د.ع إلى «{selectedParty?.name ?? "المندوب"}». لا يُثبت الإسناد قبض المبلغ من العميل.</span>
        </p>
        <div className="flex gap-2.5">
          <Button variant="outline" className="flex-1" onClick={onClose} disabled={pending}>إلغاء</Button>
          <AnimatedDeliveryButton
            variant="destructive"
            className="flex-1"
            onClick={submit}
            disabled={
              pending ||
              !partyId ||
              ((effectiveFeeCollection === "SHOP" || effectiveFeeCollection === "COUNTER") && feeNum.lte(0)) ||
              (effectiveFeeCollection === "COUNTER" && counterBlockedBySibling) ||
              (needFeePayment && tenderMethod === "CASH" && !cashTenderEnabled) ||
              (needFeePayment && tenderMethod === "CARD" && !cardConfirmed) ||
              (needShiftPick && feeShiftId == null) ||
              (creditChoiceRequired && collectCreditOnDelivery == null) ||
              (requiresDriver && !assignedUserId) ||
              invalidDriver ||
              (selectedParty?.partyType === "COMPANY" && !externalTrackingRef.trim())
            }
            isDispatching={pending}
            label="تأكيد التسليم للمندوب"
          />
        </div>
      </div>
    </div>
  );
}
