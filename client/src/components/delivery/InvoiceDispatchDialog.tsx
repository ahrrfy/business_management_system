import { useEffect, useMemo, useRef, useState } from "react";
import Decimal from "decimal.js";
import { AlertTriangle, Banknote, CheckCircle2, CreditCard, Truck } from "lucide-react";
import { trpc } from "@/lib/trpc";
import {
  GOVERNORATES,
  deliveryFeeFor,
  stripLeadingGovernoratePrefixes,
} from "@shared/governorates";
import { isPartialDispatchRejection } from "@shared/partialDispatch";
import { notify } from "@/lib/notify";
import { Button } from "@/components/ui/button";
import { AnimatedDeliveryButton } from "@/components/delivery/AnimatedDeliveryButton";
import { WhatsAppStageActionsMenu } from "@/components/delivery/WhatsAppStageActionsMenu";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { AppSelect } from "@/components/ui/AppSelect";
import { IntlPhoneInput } from "@/components/form/IntlPhoneInput";
import { MoneyInput } from "@/components/form/MoneyInput";
import { PaymentReferenceField } from "@/components/pos/PaymentReferenceField";
import { fmt, moneyInput } from "@/lib/money";
import { getDeviceCode } from "@/lib/offline/outbox";
import { printDeliveryFeeHeldReceipt } from "@/lib/printing/cashierLifecycleReceipts";
import { cn } from "@/lib/utils";
import { Checkbox } from "@/components/ui/checkbox";
import { FulfillmentSourceActions } from "@/components/fulfillment/FulfillmentSourceActions";
import { TrackingBarcodeInput } from "./TrackingBarcodeInput";
import { deliveryDriverOptions, requiresDeliveryDriver } from "./driverOptions";
import { useWorkflowDocumentPrinter } from "@/hooks/useWorkflowDocumentPrinter";
import { preopenDocumentWindow } from "@/lib/printing/print";
import { preopenShippingLabelWindow } from "@/lib/printing/shippingLabel";
import { CreditCollectionChoice } from "./CreditCollectionChoice";
import {
  DELIVERY_FEE_COLLECTION_DISPATCH_LABEL_AR,
  canUserWaiveDeliveryFee,
} from "@shared/deliveryFeeCollection";

export interface DispatchableInvoice {
  id: number;
  invoiceNumber: string;
  branchId?: number | null;
  total: string | number;
  paidAmount?: string | number | null;
  returnedTotal?: string | number | null;
  paymentMode?: string | null;
  customerName?: string | null;
  customerPhone?: string | null;
  deliveryAddress?: string | null;
  governorate?: string | null;
  deliveryFee?: string | number | null;
  plannedDeliveryFee?: string | number | null;
  deliveryFeeCollection?: "COURIER" | "COUNTER" | "SHOP" | null;
  deliveryFree?: boolean | null;
  deliveryWaivedAmount?: string | number | null;
  heldDeliveryFee?: string | number | null;
}

const CARD_COLORS = {
  border: "var(--border)",
  muted: "var(--muted)",
  mutedFg: "var(--muted-foreground)",
  fg: "var(--foreground)",
  amber: "var(--sem-warn)",
  success: "var(--sem-pos)",
};

export function InvoiceDispatchDialog({
  invoice,
  open,
  onOpenChange,
  onCompleted,
}: {
  invoice: DispatchableInvoice | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCompleted?: () => void;
}) {
  const utils = trpc.useUtils();
  const meQ = trpc.auth?.me?.useQuery ? trpc.auth.me.useQuery(undefined, { staleTime: 60_000 }) : null;
  const canWaiveShipping = meQ?.data ? canUserWaiveDeliveryFee(meQ.data) : true;
  const partiesQ = trpc.delivery.listParties.useQuery(
    { activeOnly: true },
    { enabled: open, staleTime: 60_000, retry: false },
  );
  const [partyId, setPartyId] = useState("");
  const [fee, setFee] = useState("0");
  const [feeCollection, setFeeCollection] = useState<"COURIER" | "SHOP" | "COUNTER">(
    "COURIER",
  );
  const [name, setName] = useState("");
  const [phone, setPhone] = useState("");
  const [address, setAddress] = useState("");
  const [governorate, setGovernorate] = useState("");
  const [assignedUserId, setAssignedUserId] = useState("");
  const [externalTrackingRef, setExternalTrackingRef] = useState("");
  const [absorbHeldDiff, setAbsorbHeldDiff] = useState(false);
  const [heldDiffNotice, setHeldDiffNotice] = useState<string | null>(null);
  const [tenderMethod, setTenderMethod] = useState<"CASH" | "CARD">("CASH");
  const [feeShiftId, setFeeShiftId] = useState<number | null>(null);
  const [cardRef, setCardRef] = useState("");
  const [extProof, setExtProof] = useState<{ attemptId: number; deviceId: string; fingerprint: string } | null>(null);
  const [extError, setExtError] = useState<string | null>(null);
  const feeValid = /^(?:\d+|\d*\.\d{1,2})$/.test(fee);
  const [invoiceIds, setInvoiceIds] = useState<number[]>([]);
  const [collectCreditOnDelivery, setCollectCreditOnDelivery] = useState<boolean>();
  const request = useRef({ fingerprint: "", key: crypto.randomUUID() });
  const autoPrefilledPartyKey = useRef<string>("");
  const trpcDelivery = trpc.delivery as typeof trpc.delivery & {
    invoiceFeeHeldPreflight?: typeof trpc.delivery.invoiceFeeHeldPreflight;
    initiateExternalPayment?: typeof trpc.delivery.initiateExternalPayment;
    confirmExternalPayment?: typeof trpc.delivery.confirmExternalPayment;
  };
  const preflightQ = trpcDelivery?.invoiceFeeHeldPreflight?.useQuery
    ? trpcDelivery.invoiceFeeHeldPreflight.useQuery(
        { invoiceId: invoice?.id ?? 0 },
        { enabled: open && invoice != null, staleTime: 0, retry: false },
      )
    : { data: undefined };
  const openShifts = preflightQ.data?.openShifts ?? [];
  const initExtM = trpcDelivery?.initiateExternalPayment?.useMutation
    ? trpcDelivery.initiateExternalPayment.useMutation()
    : {
        mutateAsync: async () => {
          throw new Error("تأكيد الدفع بالبطاقة غير متاح حالياً");
        },
        isPending: false,
      };
  const confirmExtM = trpcDelivery?.confirmExternalPayment?.useMutation
    ? trpcDelivery.confirmExternalPayment.useMutation()
    : { mutateAsync: async () => ({}), isPending: false };
  const extConfirmPending = initExtM.isPending || confirmExtM.isPending;
  const candidatesQ = trpc.delivery.invoiceCandidates.useQuery(
    { invoiceId: invoice?.id ?? 0 },
    { enabled: open && invoice != null, staleTime: 0, retry: false },
  );
  const availableInvoices = useMemo(() => {
    const data = candidatesQ.data;
    if (!data) return invoice ? [invoice] : [];
    return Array.from(new Map([data.anchor, ...data.candidates].map((row) => [row.id, row])).values());
  }, [candidatesQ.data, invoice]);
  const isFreeShipping = useMemo(
    () =>
      Boolean(candidatesQ.data?.anchor.deliveryFree ?? invoice?.deliveryFree) ||
      availableInvoices.some(
        (row) =>
          invoiceIds.includes(row.id) &&
          "deliveryFree" in row &&
          Boolean(row.deliveryFree),
      ),
    [availableInvoices, candidatesQ.data?.anchor.deliveryFree, invoice?.deliveryFree, invoiceIds],
  );
  const heldDeliveryFeeD = useMemo(() => {
    const selectedRows = availableInvoices.filter((row) => invoiceIds.includes(row.id));
    if (selectedRows.length > 0) {
      const summed = selectedRows.reduce(
        (sum, row) =>
          sum.plus(
            Decimal.max(
              0,
              new Decimal(
                ("heldDeliveryFee" in row ? row.heldDeliveryFee : null) ?? 0,
              ),
            ),
          ),
        new Decimal(0),
      );
      if (selectedRows.length === 1 && preflightQ.data?.net != null) {
        return Decimal.max(summed, new Decimal(preflightQ.data.net));
      }
      return summed;
    }
    return Decimal.max(
      0,
      new Decimal(
        preflightQ.data?.net ??
          (candidatesQ.data?.anchor as { heldDeliveryFee?: string | null } | undefined)?.heldDeliveryFee ??
          invoice?.heldDeliveryFee ??
          0,
      ),
    );
  }, [availableInvoices, candidatesQ.data?.anchor, invoice?.heldDeliveryFee, invoiceIds, preflightQ.data?.net]);
  const headerBilledFeeD = useMemo(() => {
    if (isFreeShipping || heldDeliveryFeeD.gt(0)) return new Decimal(0);
    const anchorHeader = new Decimal(candidatesQ.data?.anchor.deliveryFee ?? invoice?.deliveryFee ?? 0);
    return Decimal.max(0, anchorHeader);
  }, [candidatesQ.data?.anchor.deliveryFee, heldDeliveryFeeD, invoice?.deliveryFee, isFreeShipping]);
  const hasAutoHeldFee = heldDeliveryFeeD.gt(0);
  const hasHeaderBilledFee = headerBilledFeeD.gt(0);
  useEffect(() => {
    if (!open || !candidatesQ.data) return;
    setInvoiceIds((prev) =>
      candidatesQ.data.requiredInvoiceIds.length
        ? candidatesQ.data.requiredInvoiceIds
        : prev.length > 0
          ? prev
          : [candidatesQ.data.anchor.id],
    );
    const anchorHeld = Decimal.max(
      0,
      new Decimal(
        (candidatesQ.data.anchor as { heldDeliveryFee?: string | null }).heldDeliveryFee ?? 0,
      ),
    );
    const anchorHeaderFee = Decimal.max(0, new Decimal(candidatesQ.data.anchor.deliveryFee ?? 0));
    const source = candidatesQ.data.retainedDispatch;
    if (anchorHeld.gt(0)) {
      if (source) {
        setPartyId(String(source.partyId));
        setExternalTrackingRef(source.externalTrackingRef ?? "");
      }
      setFeeCollection("COUNTER");
      setFee(anchorHeld.toFixed(2));
    } else if (source) {
      setPartyId(String(source.partyId));
      setFee(source.deliveryFee);
      setFeeCollection(
        candidatesQ.data.anchor.deliveryFree || anchorHeaderFee.gt(0)
          ? "SHOP"
          : (source.feeCollection ?? "COURIER"),
      );
      setExternalTrackingRef(source.externalTrackingRef ?? "");
    } else if (candidatesQ.data.anchor.deliveryFree) {
      setFeeCollection("SHOP");
      const waived = new Decimal(candidatesQ.data.anchor.deliveryWaivedAmount ?? 0);
      if (waived.gt(0)) setFee(waived.toFixed(2));
    } else if (anchorHeaderFee.gt(0)) {
      setFeeCollection("SHOP");
      setFee(anchorHeaderFee.toFixed(2));
    } else {
      const anchorGov =
        (candidatesQ.data.anchor as { governorate?: string | null }).governorate ??
        invoice?.governorate ??
        "";
      const anchorRem = Decimal.max(
        0,
        new Decimal(candidatesQ.data.anchor.total || 0)
          .minus(candidatesQ.data.anchor.paidAmount || 0)
          .minus(candidatesQ.data.anchor.returnedTotal || 0),
      );
      if (
        anchorRem.isZero() &&
        candidatesQ.data.anchor.paymentMode !== "CREDIT" &&
        invoice?.deliveryFeeCollection == null
      ) {
        setFeeCollection("SHOP");
      }
      if (anchorGov && moneyInput(fee).lte(0)) {
        const quote = deliveryFeeFor(anchorGov);
        if (quote > 0) setFee(new Decimal(quote).toFixed(2));
      }
    }
  }, [open, candidatesQ.data]);
  useEffect(() => {
    if (hasAutoHeldFee) {
      if (feeCollection !== "COUNTER") setFeeCollection("COUNTER");
      if (moneyInput(fee).lte(0)) setFee(heldDeliveryFeeD.toFixed(2));
      return;
    }
    if ((isFreeShipping || hasHeaderBilledFee) && feeCollection !== "SHOP") {
      setFeeCollection("SHOP");
      if (hasHeaderBilledFee && moneyInput(fee).lte(0)) {
        setFee(headerBilledFeeD.toFixed(2));
      }
    }
  }, [fee, feeCollection, hasAutoHeldFee, hasHeaderBilledFee, headerBilledFeeD, heldDeliveryFeeD, isFreeShipping]);

  const parties = partiesQ.data ?? [];
  const party = parties.find((p) => String(p.id) === partyId);
  useEffect(() => {
    if (!open || !invoice) {
      autoPrefilledPartyKey.current = "";
      return;
    }
    if (partyId || parties.length === 0) return;
    const key = `${invoice.id}`;
    if (autoPrefilledPartyKey.current === key) return;
    const preferred =
      parties.length === 1
        ? parties[0]
        : parties.find((p) => Boolean((p as { isDefault?: boolean }).isDefault));
    if (!preferred) return;
    autoPrefilledPartyKey.current = key;
    setPartyId(String(preferred.id));
    const def = new Decimal(preferred.defaultFee ?? 0);
    if (def.gt(0) && moneyInput(fee).lte(0)) {
      setFee(def.toFixed(2));
    }
  }, [fee, invoice, open, parties, partyId]);
  const driverBranchId = candidatesQ.data?.anchor.branchId ?? invoice?.branchId;
  const driverChoices = driverBranchId == null ? [] : deliveryDriverOptions(party, driverBranchId);
  const requiresDriver = requiresDeliveryDriver(party);
  const invalidDriver = assignedUserId !== "" && !driverChoices.some(driver=>driver.userId===Number(assignedUserId));
  const remaining = useMemo(() => {
    return availableInvoices.filter((row) => invoiceIds.includes(row.id)).reduce(
      (sum, row) => sum.plus(Decimal.max(0, new Decimal(row.total || 0).minus(row.paidAmount || 0).minus(row.returnedTotal || 0))),
      new Decimal(0),
    );
  }, [availableInvoices, invoiceIds]);
  const creditRemaining = availableInvoices.filter((row) => invoiceIds.includes(row.id) && "paymentMode" in row && row.paymentMode === "CREDIT").reduce(
    (sum, row) => sum.plus(Decimal.max(0, new Decimal(row.total || 0).minus(row.paidAmount || 0).minus(row.returnedTotal || 0))), new Decimal(0),
  );
  const creditChoiceRequired = creditRemaining.gt(0);
  const otherGoods = remaining.minus(creditRemaining);
  const courierGoods = otherGoods.plus(collectCreditOnDelivery === true ? creditRemaining : 0);
  useEffect(() => {
    setCollectCreditOnDelivery(undefined);
    setPartialConfirmed(false);
    setPartialNotice(null);
    setAbsorbHeldDiff(false);
    setHeldDiffNotice(null);
  }, [open, invoice?.id, invoiceIds.join(",")]);

  /**
   * ش٥: الخادم يرفض إرسالَ فاتورةٍ لطلبٍ إخوتُه لم يجهزوا. لا نُظهر خانةَ إقرارٍ **مسبقاً**
   * (فتُنقَر بلا قراءة ويصير الحارس شكلياً) — بل نُظهر رسالته بأرقام الإخوة، ثمّ زرَّ إقرارٍ
   * صريحاً بجوارها. الحمولة لا تحمل العَلَم إلّا بعد أن يقرأ الموظّف ماذا يترك خلفه.
   */
  const [partialNotice, setPartialNotice] = useState<string | null>(null);
  const [partialConfirmed, setPartialConfirmed] = useState(false);
  const workflowPrinter = useWorkflowDocumentPrinter(driverBranchId ?? 0);
  const dispatchWinsRef = useRef<{ pack: Window | null; label: Window | null; branchId: number } | null>(null);

  useEffect(() => {
    if (openShifts.length === 1) {
      setFeeShiftId(openShifts[0]!.shiftId);
    } else if (openShifts.length > 1 && feeShiftId == null) {
      const ownShift = openShifts.find((s) => s.userId === meQ?.data?.id);
      if (ownShift) setFeeShiftId(ownShift.shiftId);
    }
  }, [openShifts.length, meQ?.data?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!open || !invoice) return;
    setTenderMethod("CASH");
    setFeeShiftId(null);
    setCardRef("");
    setExtProof(null);
    setExtError(null);
  }, [open, invoice?.id]);

  const dispatch = trpc.delivery.dispatchInvoice.useMutation({
    onSuccess: async (result) => {
      const wins = dispatchWinsRef.current; dispatchWinsRef.current = null;
      setPartialNotice(null);
      setPartialConfirmed(false);
      setAbsorbHeldDiff(false);
      setHeldDiffNotice(null);
      const collectedFeeAmt =
        "collectedFee" in result && result.collectedFee != null
          ? String(result.collectedFee)
          : "0.00";
      const collectedFeeRcpt =
        "feeReceiptId" in result ? (result.feeReceiptId as number | null | undefined) : null;
      if (new Decimal(collectedFeeAmt).gt(0) && collectedFeeRcpt != null && invoice) {
        const usedShift = openShifts.find((s) => s.shiftId === feeShiftId);
        await printDeliveryFeeHeldReceipt({
          receiptNumber: `DLV-FEE-${collectedFeeRcpt}`,
          documentNumber: invoice.invoiceNumber,
          documentKind: "INVOICE",
          customerName: name || invoice.customerName || null,
          recipientPhone: phone || invoice.customerPhone || null,
          deliveryAddress: address || invoice.deliveryAddress || null,
          deliveryGovernorate: governorate || invoice.governorate || null,
          amount: collectedFeeAmt,
          paymentMethod: tenderMethod,
          paymentReference: tenderMethod === "CARD" ? cardRef.trim() || null : null,
          cashBucket: tenderMethod === "CASH" ? "DRAWER" : null,
          shiftId: tenderMethod === "CASH" ? feeShiftId : null,
          cashierName: usedShift?.userName ?? meQ?.data?.name ?? null,
          collectedAt: new Date(),
        }).catch(() => {});
      }
      notify.ok(
        invoiceIds.length > 1 ? "تم إسناد الفواتير في شحنة واحدة" : "تم إسناد الفاتورة للتوصيل",
        `الإرسالية ${result.consignmentNumber}`,
      );
      if (result.consignmentId && (wins?.branchId || driverBranchId)) {
        void workflowPrinter.printShipmentAndLabel(
          result.consignmentId,
          wins?.pack ?? null,
          wins?.label ?? null,
          wins?.branchId || driverBranchId || 0,
        );
      } else {
        if (wins?.pack && !wins.pack.closed) wins.pack.close();
        if (wins?.label && !wins.label.closed) wins.label.close();
      }
      await Promise.all([
        utils.sales.list.invalidate(),
        utils.sales.listPage.invalidate(),
        utils.sales.get.invalidate(),
        utils.delivery.invalidate(),
        utils.reception.invalidate(),
        utils.workOrders.invalidate(),
        utils.printPos.invalidate(),
      ]);
      onOpenChange(false);
      onCompleted?.();
    },
    onError: (error) => {
      const wins = dispatchWinsRef.current; dispatchWinsRef.current = null;
      if (wins?.pack && !wins.pack.closed) wins.pack.close();
      if (wins?.label && !wins.label.closed) wins.label.close();
      if (isPartialDispatchRejection(error)) {
        setPartialNotice(error.message);
        return;
      }
      if (
        error.message.includes("absorbHeldFeeDifferenceByShop") ||
        error.message.includes("أمانة التوصيل المحتجزة") ||
        error.message.includes("تحمّل المكتبة لفرق الأجرة") ||
        error.message.includes("تحمل المكتبة لفرق الأجرة")
      ) {
        setHeldDiffNotice(error.message);
      }
      notify.err(error);
    },
  });

  const effectiveFeeCollection = hasAutoHeldFee
    ? "COUNTER"
    : isFreeShipping || hasHeaderBilledFee
      ? "SHOP"
      : feeCollection;

  const feeNum = moneyInput(fee).isPositive() ? moneyInput(fee) : new Decimal(0);
  const counterDeltaD =
    effectiveFeeCollection === "COUNTER" &&
    !absorbHeldDiff &&
    feeNum.gt(heldDeliveryFeeD)
      ? feeNum.minus(heldDeliveryFeeD).toDecimalPlaces(2)
      : new Decimal(0);
  const needFeePayment = counterDeltaD.gt(0);
  const needShiftPick = needFeePayment && tenderMethod === "CASH" && openShifts.length > 1;
  const branchIdForExt = preflightQ.data?.branchId ?? driverBranchId ?? invoice?.branchId ?? null;
  const cardFingerprint =
    branchIdForExt != null && counterDeltaD.gt(0)
      ? `${branchIdForExt}|CARD|${counterDeltaD.toFixed(2)}|${cardRef.trim().toUpperCase()}`
      : "";
  const cardConfirmed =
    tenderMethod === "CARD" &&
    counterDeltaD.gt(0) &&
    extProof != null &&
    extProof.fingerprint === cardFingerprint;

  const handleConfirmExternal = async () => {
    setExtError(null);
    if (branchIdForExt == null || !counterDeltaD.gt(0) || !cardRef.trim()) return;
    try {
      const deviceId = await getDeviceCode();
      const amt = counterDeltaD.toFixed(2);
      const reqId = `${request.current.key}:CARD:${amt}`;
      const init = await initExtM.mutateAsync({
        branchId: Number(branchIdForExt),
        method: "CARD",
        amount: amt,
        reference: cardRef.trim(),
        requestId: reqId,
        deviceId,
      });
      await confirmExtM.mutateAsync({
        branchId: Number(branchIdForExt),
        attemptId: init.attemptId,
        deviceId,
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

  const submit = (partialDispatchConfirmed?: boolean, forceAbsorbHeldDiff?: boolean) => {
    if (!invoice || !candidatesQ.data || !feeValid || (requiresDriver && !assignedUserId) || invalidDriver) return;
    if (creditChoiceRequired && collectCreditOnDelivery == null) { notify.err("اختر طريقة تحصيل الرصيد الآجل"); return; }
    if (party?.partyType === "COMPANY" && !externalTrackingRef.trim()) {
      notify.err("رقم بوليصة شركة التوصيل مطلوب", "امسح الباركود المطبوع على البوليصة قبل الإسناد.");
      return;
    }
    if ((effectiveFeeCollection === "SHOP" || effectiveFeeCollection === "COUNTER") && moneyInput(fee).lte(0)) {
      notify.err(
        "أدخل أجرة جهة التوصيل",
        effectiveFeeCollection === "SHOP"
          ? "التوصيل على المكتبة يتطلب مبلغ أجرة أكبر من صفر ليتم استقطاعها أو دفعها للجهة."
          : "الأجرة المقبوضة في الاستقبال تتطلب مبلغاً أكبر من صفر.",
      );
      return;
    }
    const useAbsorb = forceAbsorbHeldDiff ?? absorbHeldDiff;
    if (!useAbsorb && needShiftPick && feeShiftId == null) {
      notify.err("اختر الوردية المستلمة لأجرة التوصيل");
      return;
    }
    if (!useAbsorb && needFeePayment && tenderMethod === "CARD" && !cardConfirmed) {
      notify.err("أكّد نجاح الدفع بالبطاقة أولاً");
      return;
    }
    const usePartial = partialDispatchConfirmed ?? partialConfirmed;
    const resolvedCashShiftId =
      feeShiftId ?? (openShifts.length === 1 ? openShifts[0]!.shiftId : null);
    const tenderPayload =
      !useAbsorb && needFeePayment
        ? tenderMethod === "CASH"
          ? {
              method: "CASH" as const,
              shiftId: resolvedCashShiftId,
              channel: "SALES_COLLECTION" as const,
            }
          : {
              method: "CARD" as const,
              reference: cardRef.trim(),
              externalPaymentAttemptId: extProof?.attemptId ?? null,
              externalPaymentDeviceId: extProof?.deviceId ?? null,
              channel: "SALES_COLLECTION" as const,
            }
        : undefined;
    const payload = {
      invoiceId: invoice.id,
      ...(invoiceIds.length > 1 || candidatesQ.data?.requiredInvoiceIds.length ? { invoiceIds } : {}),
      partyId: Number(partyId),
      deliveryFee: new Decimal(fee || 0).toDecimalPlaces(2).toFixed(2),
      feeCollection: effectiveFeeCollection,
      ...(tenderPayload ? { deliveryFeeTender: tenderPayload } : {}),
      ...(creditChoiceRequired ? { collectCreditOnDelivery } : {}),
      recipientName: name.trim(),
      recipientPhone: phone.trim(),
      deliveryAddress: address.trim(),
      ...(governorate ? { governorate } : {}),
      assignedUserId: assignedUserId ? Number(assignedUserId) : undefined,
      externalTrackingRef: externalTrackingRef.trim() || undefined,
      ...(usePartial ? { partialDispatchConfirmed: true } : {}),
      ...(useAbsorb ? { absorbHeldFeeDifferenceByShop: true } : {}),
    };
    const fingerprint = JSON.stringify(payload);
    if (request.current.fingerprint !== fingerprint) request.current = { fingerprint, key: crypto.randomUUID() };
    dispatchWinsRef.current = {
      pack: preopenDocumentWindow(),
      label: preopenShippingLabelWindow(),
      branchId: driverBranchId ?? 0,
    };
    dispatch.mutate({ ...payload, clientRequestId: request.current.key });
  };

  useEffect(() => {
    if (!open || !invoice) return;
    setPartialNotice(null);
    setHeldDiffNotice(null);
    setAbsorbHeldDiff(false);
    const source = candidatesQ.data?.retainedDispatch;
    const isFreeOnShop = Boolean(candidatesQ.data?.anchor.deliveryFree ?? invoice.deliveryFree);
    const waivedFee = new Decimal(candidatesQ.data?.anchor.deliveryWaivedAmount ?? invoice.deliveryWaivedAmount ?? 0);
    const initHeld = Decimal.max(
      0,
      new Decimal(
        (candidatesQ.data?.anchor as { heldDeliveryFee?: string | null } | undefined)?.heldDeliveryFee ??
          invoice.heldDeliveryFee ??
          0,
      ),
    );
    const initHeaderFee = !isFreeOnShop && initHeld.lte(0)
      ? Decimal.max(0, new Decimal(candidatesQ.data?.anchor.deliveryFee ?? invoice.deliveryFee ?? 0))
      : new Decimal(0);
    const parsedAddr = stripLeadingGovernoratePrefixes(invoice.deliveryAddress ?? "");
    const initGov =
      (candidatesQ.data?.anchor as { governorate?: string | null } | undefined)?.governorate ??
      invoice.governorate ??
      parsedAddr.detectedGov;
    const initGovQuote = initGov ? deliveryFeeFor(initGov) : 0;
    autoPrefilledPartyKey.current = "";
    setPartyId(source ? String(source.partyId) : "");
    const plannedFee = Decimal.max(0, new Decimal(invoice.plannedDeliveryFee ?? 0));
    setFee(
      initHeld.gt(0)
        ? initHeld.toFixed(2)
        : source?.deliveryFee ??
          (isFreeOnShop && waivedFee.gt(0)
            ? waivedFee.toFixed(2)
            : initHeaderFee.gt(0)
              ? initHeaderFee.toFixed(2)
              : plannedFee.gt(0)
                ? plannedFee.toFixed(2)
                : initGovQuote > 0
                  ? new Decimal(initGovQuote).toFixed(2)
                  : "0"),
    );
    const isPrepaidInvoice =
      Decimal.max(
        0,
        new Decimal(invoice.total || 0)
          .minus(invoice.paidAmount || 0)
          .minus(invoice.returnedTotal || 0),
      ).isZero() && invoice.paymentMode !== "CREDIT";
    setFeeCollection(
      initHeld.gt(0)
        ? "COUNTER"
        : isFreeOnShop || initHeaderFee.gt(0)
          ? "SHOP"
          : (source?.feeCollection ??
              invoice.deliveryFeeCollection ??
              (isPrepaidInvoice ? "SHOP" : "COURIER")),
    );
    setName(invoice.customerName ?? "");
    setPhone(invoice.customerPhone ?? "");
    setAddress(parsedAddr.cleanAddress || (invoice.deliveryAddress ?? ""));
    setGovernorate(initGov);
    setAssignedUserId("");
    setExternalTrackingRef(source?.externalTrackingRef ?? "");
    setInvoiceIds(candidatesQ.data?.requiredInvoiceIds.length ? candidatesQ.data.requiredInvoiceIds : [invoice.id]);
    request.current = { fingerprint: "", key: crypto.randomUUID() };
  }, [invoice?.id, open]);

  function resetFromInvoice(nextOpen: boolean) {
    onOpenChange(nextOpen);
  }

  return (
    <Dialog open={open} onOpenChange={resetFromInvoice}>
      <DialogContent dir="rtl" className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Truck aria-hidden className="size-4" /> إسناد الفاتورة{" "}
            {invoice?.invoiceNumber ?? ""} للتوصيل
          </DialogTitle>
          <DialogDescription>
            اختر فواتير الزبون التي ستصل معاً. شحنة واحدة وبوليصة واحدة وأجرة واحدة، مع حفظ حساب كل فاتورة.
          </DialogDescription>
        </DialogHeader>

        <div className="grid gap-3 py-1">
          {availableInvoices.length > 1 && (
            <fieldset className="space-y-2 rounded-md border p-3">
              <legend className="px-1 text-sm font-bold">فواتير الزبون في الشحنة ({invoiceIds.length})</legend>
              <div className="max-h-40 space-y-2 overflow-y-auto">
                {availableInvoices.map((row) => (
                  <label key={row.id} className="flex cursor-pointer items-center gap-2 text-sm">
                    <Checkbox
                      checked={invoiceIds.includes(row.id)}
                      disabled={row.id === invoice?.id || candidatesQ.data?.requiredInvoiceIds.includes(row.id) || dispatch.isPending}
                      onCheckedChange={(checked) => {
                        setPartialNotice(null);
      setPartialConfirmed(false);
      setAbsorbHeldDiff(false);
      setHeldDiffNotice(null);
                        setInvoiceIds((ids) => checked === true ? [...ids, row.id] : ids.filter((id) => id !== row.id));
                      }}
                    />
                    <span className="font-mono" dir="ltr">{row.invoiceNumber}</span>
                    <span className="ms-auto tabular-nums" dir="ltr">{fmt(Decimal.max(0, new Decimal(row.total || 0).minus(row.paidAmount || 0).minus(row.returnedTotal || 0)).toFixed(2))} د.ع</span>
                  </label>
                ))}
              </div>
              <p className="text-xs text-muted-foreground">المبالغ الظاهرة هي المتبقي للتحصيل. الأجرة أدناه تخص الشحنة كلها.</p>
            </fieldset>
          )}
          {candidatesQ.isError && <p className="text-xs text-destructive">تعذر تحميل فواتير الزبون. <Button variant="link" size="sm" onClick={() => void candidatesQ.refetch()}>إعادة المحاولة</Button></p>}
          <div className="space-y-1">
            <Label>جهة التوصيل</Label>
            <AppSelect
              value={partyId}
              onValueChange={(value) => {
                setPartyId(value);
                setAssignedUserId("");
                setExternalTrackingRef("");
                const selected = parties.find((p) => String(p.id) === value);
                if (selected && !hasAutoHeldFee && !hasHeaderBilledFee) {
                  const def = new Decimal(selected.defaultFee ?? 0);
                  if (def.gt(0) || moneyInput(fee).lte(0)) {
                    setFee(def.toFixed(2));
                  }
                }
              }}
              aria-label="جهة التوصيل"
              disabled={partiesQ.isLoading}
            >
              <option value="">
                {partiesQ.isLoading
                  ? "جارٍ تحميل الجهات…"
                  : "اختر مندوباً أو شركة"}
              </option>
              {parties.map((p) => (
                <option key={p.id} value={String(p.id)}>
                  {p.name}
                </option>
              ))}
            </AppSelect>
          </div>

          {(requiresDriver || (party?.partyType === "COMPANY" && driverChoices.length > 0)) && (
              <div className="space-y-1">
                <Label>{requiresDriver ? "المندوب الموظف المحدد" : "السائق داخل الشركة"}</Label>
                <AppSelect
                  value={assignedUserId}
                  onValueChange={setAssignedUserId}
                  aria-label={requiresDriver ? "المندوب الموظف المحدد" : "السائق داخل الشركة"}
                >
                  <option value="">{requiresDriver ? "اختر موظفاً نشطاً من الفرع صراحة" : "طابور الشركة — دون موظف محدد"}</option>
                  {driverChoices.map((driver) => (
                    <option key={driver.userId} value={String(driver.userId)}>
                      {driver.name}
                    </option>
                  ))}
                </AppSelect>
                {requiresDriver && driverChoices.length === 0 && <p className="text-xs text-destructive">لا يوجد حساب مندوب نشط مؤهل في فرع الفاتورة؛ راجع ربط جهة التوصيل قبل الإسناد.</p>}
              </div>
            )}

          {party?.partyType === "COMPANY" && (
            <div className="space-y-1">
              <Label htmlFor="invoice-dispatch-tracking">
                رقم تتبّع / بوليصة الشركة <span className="text-destructive">*</span>
              </Label>
              <TrackingBarcodeInput
                id="invoice-dispatch-tracking"
                aria-label="رقم تتبع أو بوليصة الشركة"
                value={externalTrackingRef}
                onChange={setExternalTrackingRef}
                placeholder="امسح باركود بوليصة الشركة أو أدخل الرقم"
                maxLength={100}
              />
            </div>
          )}

          {hasAutoHeldFee && (
            <div
              role="status"
              data-testid="invoice-dispatch-auto-held-banner"
              className="flex items-start gap-2 rounded-md border border-[var(--sem-pos)]/40 bg-[var(--sem-pos-bg)] p-2.5 text-xs font-semibold text-[var(--sem-pos)]"
            >
              <CheckCircle2 aria-hidden className="mt-0.5 size-4 shrink-0" />
              <span>
                اجرة التوصيل (<span dir="ltr">{fmt(heldDeliveryFeeD.toFixed(2))}</span> د.ع) مقبوضة مسبقا مع الفاتورة — تم ضبطها تلقائيا امانة للمندوب ولا تطلب من الزبون مرة ثانية
              </span>
            </div>
          )}
          {hasHeaderBilledFee && (
            <div
              role="status"
              data-testid="invoice-dispatch-header-fee-banner"
              className="flex items-start gap-2 rounded-md border border-[var(--sem-pos)]/40 bg-[var(--sem-pos-bg)] p-2.5 text-xs font-semibold text-[var(--sem-pos)]"
            >
              <CheckCircle2 aria-hidden className="mt-0.5 size-4 shrink-0" />
              <span>
                اجرة التوصيل (<span dir="ltr">{fmt(headerBilledFeeD.toFixed(2))}</span> د.ع) مدرجة ضمن اجمالي الفاتورة — تم ضبطها تلقائيا لصالح المندوب دون مطالبة الزبون مرة ثانية
              </span>
            </div>
          )}
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1">
              <Label htmlFor="inv-dispatch-name">اسم المستلم</Label>
              <Input id="inv-dispatch-name" aria-label="اسم المستلم" value={name} onChange={(e) => setName(e.target.value)} />
            </div>
            <div className="space-y-1">
              <Label>هاتف المستلم</Label>
              <IntlPhoneInput
                value={phone}
                onChange={setPhone}
                ariaLabel="هاتف المستلم"
              />
            </div>
          </div>
          {isFreeShipping && (
            <div
              role="status"
              className="flex items-start gap-2 rounded-md border border-[var(--sem-pos)]/40 bg-[var(--sem-pos-bg)] p-2.5 text-xs font-semibold text-[var(--sem-pos)]"
            >
              <CheckCircle2 aria-hidden className="mt-0.5 size-4 shrink-0" />
              <span>
                الطلب مشمول بعرض التوصيل المجاني — التوصيل 0 د.ع على الزبون، وأجرة المندوب على المكتبة
              </span>
            </div>
          )}
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1">
              <Label htmlFor="inv-dispatch-gov">المحافظة</Label>
              <AppSelect
                id="inv-dispatch-gov"
                value={governorate}
                onValueChange={(value) => {
                  const prevQuote = governorate ? deliveryFeeFor(governorate) : 0;
                  const partyDef = new Decimal(party?.defaultFee ?? 0).toDecimalPlaces(2);
                  const curFeeD = moneyInput(fee);
                  const matchesPrevQuote = prevQuote > 0 && curFeeD.eq(prevQuote);
                  const matchesPartyDef = partyDef.gt(0) && curFeeD.eq(partyDef);
                  setGovernorate(value);
                  if (
                    value &&
                    !hasAutoHeldFee &&
                    !hasHeaderBilledFee &&
                    (curFeeD.lte(0) || matchesPrevQuote || matchesPartyDef)
                  ) {
                    const quote = deliveryFeeFor(value);
                    if (quote > 0) setFee(new Decimal(quote).toFixed(2));
                  }
                }}
                aria-label="المحافظة"
              >
                <option value="">اختر المحافظة (اختياري)</option>
                {GOVERNORATES.map((g) => (
                  <option key={g.id} value={g.id}>
                    {g.name}
                  </option>
                ))}
              </AppSelect>
            </div>
            <div className="space-y-1">
              <Label htmlFor="inv-dispatch-address">عنوان التوصيل</Label>
              <Input
                id="inv-dispatch-address"
                aria-label="عنوان التوصيل"
                value={address}
                onChange={(e) => setAddress(e.target.value)}
              />
            </div>
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1">
              <Label>أجرة التوصيل</Label>
              <MoneyInput
                value={fee}
                onChange={setFee}
                ariaLabel="أجرة التوصيل"
              />
            </div>
            <div className="space-y-1">
              <Label>تحصيل أجرة التوصيل</Label>
              <AppSelect
                value={effectiveFeeCollection}
                disabled={isFreeShipping || hasAutoHeldFee || hasHeaderBilledFee}
                onValueChange={(v) => {
                  if (!isFreeShipping && !hasAutoHeldFee && !hasHeaderBilledFee) {
                    const next = v as "COURIER" | "SHOP" | "COUNTER";
                    if (next === "SHOP" && !canWaiveShipping) return;
                    setFeeCollection(next);
                  }
                }}
                aria-label="من يقبض أجرة التوصيل"
              >
                <option value="COURIER">{DELIVERY_FEE_COLLECTION_DISPATCH_LABEL_AR.COURIER}</option>
                <option value="COUNTER">{DELIVERY_FEE_COLLECTION_DISPATCH_LABEL_AR.COUNTER}</option>
                {(isFreeShipping || hasHeaderBilledFee || canWaiveShipping || effectiveFeeCollection === "SHOP") && (
                  <option value="SHOP">{DELIVERY_FEE_COLLECTION_DISPATCH_LABEL_AR.SHOP}</option>
                )}
              </AppSelect>
              {effectiveFeeCollection === "COUNTER" && !needFeePayment && <p className="text-xs text-muted-foreground">الأجرة مقبوضة سابقاً مع الفاتورة؛ تطابق مع إيصالها ولا تقبض من الزبون مرة ثانية.</p>}
            </div>
          </div>
          {needFeePayment && (
            <div className="space-y-2.5 rounded-lg border border-primary/30 bg-card p-3">
              <div className="flex items-center justify-between text-xs font-bold">
                <span>
                  {heldDeliveryFeeD.gt(0)
                    ? "تحصيل فرق أمانة أجرة التوصيل الآن:"
                    : "تحصيل أمانة أجرة التوصيل بالاستقبال الآن:"}
                </span>
                <span className="font-mono text-primary" dir="ltr">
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
                  <Label htmlFor="inv-dispatch-fee-shift" className="text-xs font-bold">
                    الوردية المستلمة لأجرة التوصيل
                  </Label>
                  <AppSelect
                    id="inv-dispatch-fee-shift"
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
                    inputId="inv-dispatch-fee-card-ref"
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
          {creditChoiceRequired && <CreditCollectionChoice creditAmount={creditRemaining.toFixed(2)} otherGoodsAmount={otherGoods.toFixed(2)} fee={fee} feeCollection={effectiveFeeCollection} value={collectCreditOnDelivery} onChange={setCollectCreditOnDelivery} disabled={dispatch.isPending} />}
          {!creditChoiceRequired && <div className="rounded-md border bg-muted/35 p-2 text-xs leading-6 text-muted-foreground">
            {remaining.isZero() ? (
              <>
                الفاتورة <strong className="text-[var(--sem-pos)]">مدفوعة مسبقاً بالكامل</strong> (متبقي البضاعة: 0 د.ع).
                {effectiveFeeCollection === "COURIER" ? (
                  <> المطلوب من الزبون عند الاستلام: <strong className="tabular-nums text-foreground" dir="ltr">{fmt(moneyInput(fee).toFixed(2))} د.ع</strong> (أجرة التوصيل فقط للمندوب).</>
                ) : effectiveFeeCollection === "COUNTER" ? (
                  <> لا مبالغ مطلوبة عند الاستلام؛ الأجرة مقبوضة مسبقاً في الاستقبال.</>
                ) : (
                  <> لا مبالغ مطلوبة من الزبون عند الاستلام (الأجرة لا يدفعها الزبون).</>
                )}
              </>
            ) : (
              <>
                المتبقي الذي يحصله المندوب للمكتبة:{" "}
                <strong className="tabular-nums text-foreground" dir="ltr">
                  {fmt(remaining.toFixed(2))} د.ع
                </strong>
                . أجرة التوصيل مستقلة ولا تضاف إلى إيراد الفاتورة.
                {effectiveFeeCollection === "COURIER" && moneyInput(fee).gt(0) && (
                  <> إجمالي ما يدفعه الزبون للمندوب: <strong className="tabular-nums text-foreground" dir="ltr">{fmt(remaining.plus(moneyInput(fee)).toFixed(2))} د.ع</strong> شامل التوصيل.</>
                )}
              </>
            )}
          </div>}
        </div>

        {heldDiffNotice && (
          <div className="rounded-md border border-[var(--sem-warn)] bg-[var(--sem-warn-bg)] p-3 space-y-2">
            <p className="flex items-start gap-2 text-xs font-bold leading-relaxed text-[var(--sem-warn)]">
              <AlertTriangle aria-hidden className="mt-0.5 size-4 shrink-0" />
              {heldDiffNotice}
            </p>
            <Button
              size="sm"
              variant="outline"
              disabled={dispatch.isPending}
              onClick={() => {
                setAbsorbHeldDiff(true);
                submit(undefined, true);
              }}
            >
              تحمل فرق الأجرة على حساب المكتبة والمتابعة
            </Button>
          </div>
        )}

        {partialNotice && (
          <div className="rounded-md border border-[var(--sem-warn)] bg-[var(--sem-warn-bg)] p-3">
            <p className="flex items-start gap-2 text-2xs font-bold leading-relaxed text-[var(--sem-warn)]">
              <AlertTriangle aria-hidden className="mt-0.5 size-4 shrink-0" />
              {partialNotice}
            </p>
            <Button
              size="sm"
              variant="outline"
              className="mt-2"
              disabled={dispatch.isPending}
              onClick={() => {
                setPartialConfirmed(true);
                submit(true);
              }}
            >
              أقرّ الإرسال الجزئيّ وأرسل الآن
            </Button>
          </div>
        )}

        <div className="mb-2 flex justify-end">
          {invoice && (
            <WhatsAppStageActionsMenu
              data={{
                orderNumber: invoice.invoiceNumber,
                customerName: name || invoice.customerName,
                customerPhone: phone || invoice.customerPhone,
                deliveryAddress: address || invoice.deliveryAddress,
                courierName: party?.name,
                codAmount: courierGoods.toFixed(2),
                deliveryFee: fee,
                feeCollection: effectiveFeeCollection,
              }}
              size="sm"
              label="معاينة رسائل واتساب"
            />
          )}
        </div>

        <DialogFooter className="gap-2 sm:justify-start">
          {invoice && <FulfillmentSourceActions invoiceId={invoice.id} aftercare={false} />}
          <Button
            variant="outline"
            onClick={() => onOpenChange(false)}
            disabled={dispatch.isPending}
          >
            إلغاء
          </Button>
          <AnimatedDeliveryButton
            disabled={
              !invoice ||
              !candidatesQ.data ||
              !feeValid ||
              ((effectiveFeeCollection === "SHOP" || effectiveFeeCollection === "COUNTER") && moneyInput(fee).lte(0)) ||
              !partyId ||
              (creditChoiceRequired && collectCreditOnDelivery == null) ||
              !name.trim() ||
              !phone.trim() ||
              !address.trim() ||
              (party?.partyType === "COMPANY" && !externalTrackingRef.trim()) ||
              (requiresDriver && !assignedUserId) || invalidDriver ||
              (needFeePayment && tenderMethod === "CASH" && openShifts.length > 1 && feeShiftId == null) ||
              (needFeePayment && tenderMethod === "CARD" && !cardConfirmed) ||
              extConfirmPending ||
              dispatch.isPending
            }
            isDispatching={dispatch.isPending}
            label={invoiceIds.length > 1 ? `إسناد ${invoiceIds.length} فواتير بشحنة واحدة` : "تأكيد التسليم للمندوب"}
            onClick={() => submit()}
          />
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
