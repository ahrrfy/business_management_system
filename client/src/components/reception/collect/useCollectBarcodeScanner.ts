import { useCallback, useEffect, useRef, type Dispatch, type MutableRefObject, type SetStateAction } from "react";
import type { PredictiveItem } from "@/components/delivery/PredictiveConsignmentSearchInput";
import type { SelectedCourierShipment } from "@/lib/deliveryOperations";
import { D, fmt } from "@/lib/money";
import { notify } from "@/lib/notify";
import { confirm } from "@/lib/confirm";
import { trpc } from "@/lib/trpc";
import { partialDeliveryStatusLabel } from "@shared/consignmentView";
import { docBarcode } from "@shared/documentNumber";
import type { WorkflowScanPreview } from "@shared/deliveryWorkflow";
import type {
  DeliveryPartyRow,
  PartialCollectionPreview,
  PendingCustomerCollectionState,
} from "./collectTypesAndHelpers";

export interface UseCollectBarcodeScannerParams {
  branchId: number;
  scannedBarcode?: string | null;
  onBarcodeConsumed?: () => void;
  onOpenCharge?: (chargeId: number) => void;
  parties: DeliveryPartyRow[];
  selectedPartyId: number | null;
  selectedCourierShipments: SelectedCourierShipment[];
  statementQueueIds: number[];
  selectedStatementLines: Record<number, boolean>;
  returnedCustodyOnly: boolean;
  draftBusyRef: MutableRefObject<boolean>;
  scanSequence: MutableRefObject<number>;
  acceptedGroups: MutableRefObject<Set<string>>;
  scanContextRef: MutableRefObject<HTMLDivElement | null>;
  switchCollectParty: (nextPartyId: number | null, nextPartyType: "INDIVIDUAL" | "COMPANY" | null | undefined) => void;
  setScanContext: Dispatch<SetStateAction<{ preview: WorkflowScanPreview; raw: string } | null>>;
  setPartialCollection: Dispatch<SetStateAction<PartialCollectionPreview | null>>;
  setPendingCustomerCollection: Dispatch<SetStateAction<PendingCustomerCollectionState | null>>;
  setPendingCompanySelection: Dispatch<SetStateAction<{ partyId: number; ids: number[]; groupKey: string } | null>>;
  setSelectedCourierShipments: Dispatch<SetStateAction<SelectedCourierShipment[]>>;
  setSettleMode: Dispatch<SetStateAction<"courier" | "company">>;
  setReturnedCustodyOnly: Dispatch<SetStateAction<boolean>>;
  setParcelFilter: Dispatch<SetStateAction<string>>;
  setIsSearchingCollect: Dispatch<SetStateAction<boolean>>;
}

export function useCollectBarcodeScanner(p: UseCollectBarcodeScannerParams) {
  const {
    branchId, scannedBarcode, onBarcodeConsumed, onOpenCharge, parties, selectedPartyId,
    selectedCourierShipments, statementQueueIds, selectedStatementLines, returnedCustodyOnly,
    draftBusyRef, scanSequence, acceptedGroups, scanContextRef, switchCollectParty,
    setScanContext, setPartialCollection, setPendingCustomerCollection, setPendingCompanySelection,
    setSelectedCourierShipments, setSettleMode, setReturnedCustodyOnly, setParcelFilter, setIsSearchingCollect,
  } = p;
  const utils = trpc.useUtils();
  const scrollScanIntoView = () =>
    setTimeout(() => scanContextRef.current?.scrollIntoView?.({ behavior: "smooth", block: "nearest" }), 40);

  const handleCollectBarcode = useCallback(
    async (raw: string) => {
      if (draftBusyRef.current || !raw.trim()) return;
      const generation = ++scanSequence.current;
      setPartialCollection(null);
      setIsSearchingCollect(true);
      try {
        const preview = await utils.delivery.workflow.preview.fetch({ raw, station: "collect", branchId });
        if (generation !== scanSequence.current || draftBusyRef.current) return;
        setScanContext({ preview, raw });
        if (preview.relations.aftercareExecutionId != null) {
          notify.info("دفعة معالجة بلا دفع عند الاستلام من العميل", "افتح المعالجة لإثبات التسليم أو تسوية أجرة الناقل، دون سند قبض عميل.");
          onBarcodeConsumed?.();
          return;
        }
        if (preview.relations.chargeId != null && preview.group?.leaderConsignmentId == null) {
          onOpenCharge?.(preview.relations.chargeId);
          onBarcodeConsumed?.();
          return;
        }
        const leaderId = preview.group?.leaderConsignmentId ?? preview.relations.consignmentId;
        if (leaderId == null) {
          notify.info("لا توجد إرسالية قائمة لهذا المصدر؛ افتحه في محطة الإرسال أو الأجور");
          onBarcodeConsumed?.();
          return;
        }
        const timeline = await utils.delivery.consignmentTimeline.fetch({ consignmentId: leaderId });
        if (generation !== scanSequence.current || draftBusyRef.current) return;
        const partyId = preview.group?.partyId ?? timeline.consignment.partyId;
        const cn = timeline.consignment;
        const pInfo = parties.find((pt) => pt.id === partyId);
        const effectivePartyType = (pInfo?.partyType ?? (cn as { partyType?: string | null }).partyType) as "INDIVIDUAL" | "COMPANY" | undefined;
        const effectivePartyName = pInfo?.name ?? (cn as { partyName?: string | null }).partyName ?? undefined;
        const groupKey = preview.group?.key ?? `consignment:${leaderId}`;
        const heldIds = new Set(
          preview.returnState?.members.filter((row) => row.received).map((row) => row.consignmentId) ?? [],
        );
        const hasDirtyDraft =
          selectedPartyId != null &&
          selectedPartyId !== partyId &&
          (selectedCourierShipments.length > 0 || statementQueueIds.length > 0 || Object.values(selectedStatementLines).some(Boolean));
        if (hasDirtyDraft) {
          const okSwitch = await confirm({
            title: "تغيير جهة التوصيل ومسح المسودة الحالية؟",
            description: `الباركود الممسوح يتبع لجهة أخرى (${effectivePartyName ?? `#${partyId}`}). الانتقال سيمسح الطرود المحددة حالياً قبل الحفظ.`,
            confirmText: "نعم، انتقل للجهة الجديدة",
          });
          if (!okSwitch || generation !== scanSequence.current || draftBusyRef.current) {
            onBarcodeConsumed?.();
            return;
          }
        }
        const partialLabel = partialDeliveryStatusLabel({
          ...cn,
          hasPartialReturn: D(cn.invoiceReturnedTotal ?? 0).gt(0) && D(cn.invoiceTotal ?? 0).gt(cn.invoiceReturnedTotal ?? 0),
        });
        const collectActionCheck = (preview.actions ?? preview.allowedActions)?.find((a) => a.action === "collect");
        if (partialLabel && timeline.shipment.members.length === 1 && cn.parcelStatus !== "DELIVERED" && cn.returnDeclaredAt == null) {
          const partial = await utils.delivery.workflow.previewPartialOutcome.fetch({ consignmentId: leaderId });
          if (generation !== scanSequence.current || draftBusyRef.current) return;
          const operational = timeline.shipment.members.filter((row) => row.operational);
          const normalCollectionAllowed =
            heldIds.size === 0 &&
            operational.length > 0 &&
            operational.every((row) => ["ASSIGNED", "ACCEPTED", "PICKED_UP", "OUT_FOR_DELIVERY"].includes(row.parcelStatus)) &&
            preview.allowedActions.some((a) => a.action === "collect" && a.allowed);
          if (partial.allowed || !normalCollectionAllowed) {
            switchCollectParty(partyId, effectivePartyType);
            acceptedGroups.current.delete(groupKey);
            setPendingCustomerCollection(null);
            setPartialCollection(partial);
            onBarcodeConsumed?.();
            scrollScanIntoView();
            return;
          }
        }
        if (acceptedGroups.current.has(groupKey)) {
          notify.info("هذه الشحنة محددة بالفعل؛ مسح أحد أعضائها لا يكرر الاختيار");
          onBarcodeConsumed?.();
          return;
        }
        const operationalMembers = timeline.shipment.members.filter((row) => row.operational);
        const hasOperationalMembers = operationalMembers.length > 0;
        const groupMembers = timeline.shipment.members.filter((row) => row.operational || heldIds.has(row.id));
        const returnedAmount = (preview.returnState?.members ?? [])
          .filter((row) => row.received)
          .reduce((sum, row) => sum.plus(row.cashInCourierCustody), D(0));
        const returnedCash = heldIds.size > 0 && returnedAmount.gt(0);
        const pureReturnedCash = !hasOperationalMembers && returnedCash;

        if (!hasOperationalMembers && heldIds.size === 0) {
          setPendingCustomerCollection(null);
          if (cn.status === "DELIVERED" || cn.moneyStatus === "SETTLED") {
            notify.info("هذه الإرسالية مسدّدة ومُغلقة مالياً بالكامل");
          } else if (cn.status === "CANCELLED" || cn.parcelStatus === "CANCELLED") {
            notify.warn("هذه الإرسالية ملغاة؛ لا توجد ذمة قابلة للتحصيل");
          } else if (cn.status === "WRITTEN_OFF") {
            notify.warn("هذه الإرسالية مشطوبة محاسبياً؛ راجع تفاصيل الجهة للاسترداد");
          } else if (cn.status === "RETURNED" || cn.parcelStatus === "RETURNED") {
            notify.info("هذا الطرد مرتجع ومُغلق بدون نقد بعهدة الناقل");
          } else {
            notify.info(collectActionCheck?.reason ?? "لا توجد مطالبة تحصيل مفتوحة على هذه الإرسالية حالياً");
          }
          onBarcodeConsumed?.();
          scrollScanIntoView();
          return;
        }

        if (cn.returnDeclaredAt != null && cn.parcelStatus !== "DELIVERED" && !pureReturnedCash) {
          switchCollectParty(partyId, effectivePartyType);
          setPendingCustomerCollection(null);
          notify.warn("تم إعلان رجوع على هذه الشحنة؛ استلم المرتجع المادي بدلاً من تأكيد التسليم");
          onBarcodeConsumed?.();
          scrollScanIntoView();
          return;
        }

        if (effectivePartyType !== "COMPANY" && selectedPartyId === partyId && selectedCourierShipments.length > 0) {
          if (pureReturnedCash && !returnedCustodyOnly) {
            notify.warn("أكمل توريد الشحنات المسلّمة المحددة أولاً قبل مسح عهدة طرد عائد");
            onBarcodeConsumed?.();
            return;
          }
          if (!pureReturnedCash && (hasOperationalMembers || heldIds.size === 0) && returnedCustodyOnly) {
            notify.warn("أكمل توريد عهدة الطرود العائدة المحددة أولاً قبل مسح شحنة عادية");
            onBarcodeConsumed?.();
            return;
          }
        }
        switchCollectParty(partyId, effectivePartyType);
        acceptedGroups.current.add(groupKey);
        if (pureReturnedCash || (effectivePartyType === "COMPANY" && returnedCustodyOnly && returnedCash)) {
          setSettleMode("courier");
          setReturnedCustodyOnly(true);
          setParcelFilter("");
          setSelectedCourierShipments((cur) => [
            ...cur,
            { key: groupKey, memberIds: Array.from(heldIds), expectedCash: returnedAmount.toFixed(2) },
          ]);
          notify.ok(`الطرود مستلمة فعلياً — النقد المثبت بعهدة الناقل ${fmt(returnedAmount.toFixed(2))} د.ع؛ توريده لا يعيد قبض العميل`);
        } else if (!hasOperationalMembers && heldIds.size > 0) {
          acceptedGroups.current.delete(groupKey);
          notify.info("الطرود مستلمة ولا تحمل نقداً مثبتاً بعهدة الناقل؛ راجع الأجرة أو المرتجع التجاري من المصدر دون قبض عميل جديد");
        } else if (effectivePartyType === "COMPANY") {
          setPendingCompanySelection({ partyId, ids: operationalMembers.map((row) => row.id), groupKey });
        } else if (operationalMembers.some((row) => row.parcelStatus !== "DELIVERED")) {
          if (
            collectActionCheck?.allowed === false ||
            operationalMembers.some((row) => ["FAILED", "RETURNED", "CANCELLED"].includes(row.parcelStatus))
          ) {
            acceptedGroups.current.delete(groupKey);
            setPendingCustomerCollection(null);
            notify.warn(collectActionCheck?.reason ?? "لا يمكن إثبات تسليم هذه الشحنة في حالتها الحالية؛ راجع المرتجع أو الإسناد");
          } else {
            setPendingCustomerCollection({ preview, groupKey, partyName: effectivePartyName });
            notify.info("تمت قراءة الشحنة بلا أثر مالي", "راجع تحصيل العميل ثم اضغط التأكيد؛ توريد الجهة يبقى إجراءً مستقلاً.");
          }
        } else if (D(preview.money.cashInCourierCustody).gt(0)) {
          setParcelFilter("");
          setSelectedCourierShipments((cur) => [
            ...cur,
            { key: groupKey, memberIds: groupMembers.map((row) => row.id), expectedCash: preview.money.cashInCourierCustody },
          ]);
          notify.ok(`الشحنة مسلمة — النقد المثبت بعهدة الناقل ${fmt(preview.money.cashInCourierCustody)} د.ع`);
        } else {
          acceptedGroups.current.delete(groupKey);
          if (D(preview.money.codAmount).gt(0)) {
            notify.warn("الشحنة مختومة بالتسليم لكن لا يوجد نقد مثبت بعهدة الناقل؛ راجع ذمة العميل أو التسوية");
          } else {
            notify.ok("الشحنة مسلّمة بالآجل / مسددة — لا يوجد نقد بعهدة الناقل");
          }
        }
        scrollScanIntoView();
        onBarcodeConsumed?.();
      } catch (error) {
        if (generation === scanSequence.current) {
          notify.err(error, "تعذر قراءة المطالبة الحالية؛ احتفظ بالمسح وأعد المحاولة");
        }
      } finally {
        if (generation === scanSequence.current) setIsSearchingCollect(false);
      }
    },
    [
      utils, branchId, parties, selectedPartyId, selectedCourierShipments.length,
      statementQueueIds.length, selectedStatementLines, returnedCustodyOnly, switchCollectParty,
      onOpenCharge, onBarcodeConsumed, draftBusyRef, scanSequence, acceptedGroups, scanContextRef,
      setScanContext, setPartialCollection, setPendingCustomerCollection, setPendingCompanySelection,
      setSelectedCourierShipments, setSettleMode, setReturnedCustodyOnly, setParcelFilter, setIsSearchingCollect,
    ],
  );

  const handleSelectPredictiveParcel = useCallback(
    (item: PredictiveItem) => handleCollectBarcode(docBarcode("CN", item.consignmentNumber)),
    [handleCollectBarcode],
  );

  const externalScan = useRef<string | null>(null);
  useEffect(() => {
    if (!scannedBarcode) {
      externalScan.current = null;
      return;
    }
    if (externalScan.current === scannedBarcode || draftBusyRef.current) return;
    externalScan.current = scannedBarcode;
    void handleCollectBarcode(scannedBarcode);
  }, [scannedBarcode, handleCollectBarcode, draftBusyRef]);

  return { handleCollectBarcode, handleSelectPredictiveParcel };
}
