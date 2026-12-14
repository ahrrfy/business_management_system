import { useCallback, useEffect, useRef, useState } from "react";
import type { RouterInputs } from "@/lib/trpc";
import { D, moneyInput, round2 } from "@/lib/money";
import { notify } from "@/lib/notify";
import { trpc } from "@/lib/trpc";
import { useOperationPermission } from "@/hooks/useOperationPermission";
import {
  useWorkflowResetBlocked,
  useWorkflowResetGuard,
} from "@/components/delivery/workflow/workflowScanReset";
import {
  statementQueueRemaining,
  shipmentStatementCandidates,
  statementClaimSnapshot,
  statementShipmentFees,
  parseStatementAmount,
  type StatementDecision,
  type CompanyStatementQueueCandidate,
} from "@/components/delivery/companyStatementQueue";
import { companyStatementPartyTransition } from "@/components/delivery/statementDraft";
import {
  filterOperationalRows,
  type SelectedCourierShipment,
} from "@/lib/deliveryOperations";
import type { WorkflowScanPreview } from "@shared/deliveryWorkflow";
import type {
  FinancialRetry,
  LegacyCodCandidate,
  PartialCollectionPreview,
  PartyObligation,
  PendingCustomerCollectionState,
  ReceptionCollectSectionProps,
} from "./collectTypesAndHelpers";
import { useCollectBarcodeScanner } from "./useCollectBarcodeScanner";
import { useCollectMutations } from "./useCollectMutations";
import { useCollectSettlementActions } from "./useCollectSettlementActions";
import { DEFAULT_CASH_TENDER, type InboundTenderSelection } from "./DeliveryInboundTenderPicker";

export function useReceptionCollectModel(props: ReceptionCollectSectionProps) {
  const { onLookupReset, branchId, shift, scannedBarcode, onBarcodeConsumed, onNavigateToAftercare, onOpenCharge } = props;

  const [selectedPartyId, setSelectedPartyId] = useState<number | null>(null);
  const [searchReset, setSearchReset] = useState(0);
  const resetBlocked = useWorkflowResetBlocked();
  const [returnedCustodyOnly, setReturnedCustodyOnly] = useState(false);
  const [settleMode, setSettleMode] = useState<"courier" | "company">("courier");
  const [statementNumber, setStatementNumber] = useState("");
  const [appendToStatement, setAppendToStatement] = useState(false);
  const [statementDeductions, setStatementDeductions] = useState("");
  const [statementNotes, setStatementNotes] = useState("");
  const [selectedStatementLines, setSelectedStatementLines] = useState<Record<number, boolean>>({});
  const [statementAmounts, setStatementAmounts] = useState<Record<number, string>>({});
  const [claimSnapshots, setClaimSnapshots] = useState<Record<number, string>>({});
  const [statementDecisions, setStatementDecisions] = useState<Record<number, StatementDecision>>({});
  const [pendingCompanySelection, setPendingCompanySelection] = useState<{ partyId: number; ids: number[]; groupKey: string } | null>(null);
  const [statementQueueIds, setStatementQueueIds] = useState<number[]>([]);
  const [selectedCourierShipments, setSelectedCourierShipments] = useState<SelectedCourierShipment[]>([]);
  const [pendingRemittance, setPendingRemittance] = useState<RouterInputs["delivery"]["recordRemittance"] | null>(null);
  const [pendingStatement, setPendingStatement] = useState<RouterInputs["delivery"]["recordCompanyStatement"] | null>(null);
  const [parcelFilter, setParcelFilter] = useState("");
  const [isSearchingCollect, setIsSearchingCollect] = useState(false);
  const [remittanceTender, setRemittanceTender] = useState<InboundTenderSelection>(DEFAULT_CASH_TENDER);
  const [allowCashRounding, setAllowCashRounding] = useState(false);
  const [statementTender, setStatementTender] = useState<InboundTenderSelection>(DEFAULT_CASH_TENDER);
  const [remitSessionNonce, setRemitSessionNonce] = useState(() => crypto.randomUUID());
  const [statementSessionNonce, setStatementSessionNonce] = useState(() => crypto.randomUUID());

  const remittanceRetry = useRef<FinancialRetry | null>(null);
  const statementRetry = useRef<FinancialRetry | null>(null);
  const me = trpc.auth.me.useQuery();
  const canCollectWithoutShift = me.data?.role === "admin" || me.data?.role === "manager";
  const canReceiveCash = Boolean(shift) || canCollectWithoutShift;
  const canProvePartial = useOperationPermission("delivery.manualProof").allowed;
  const canRemitPartial = useOperationPermission("delivery.recordRemittance").allowed;
  const canSettlePartial = useOperationPermission("delivery.workflow.settlePartialOutcome").allowed;
  const canCompletePartial = canProvePartial && canRemitPartial && canSettlePartial;
  const canRecordCompanyStatement = useOperationPermission("delivery.recordCompanyStatement").allowed;
  const canStaffConfirm = useOperationPermission("delivery.staffConfirm").allowed;
  const canWorkflowConfirm = useOperationPermission("delivery.workflow.confirmDelivery").allowed;
  const canReconcileLegacy = useOperationPermission("delivery.reconcileLegacyCodCharges").allowed && canCollectWithoutShift;

  const scanContextRef = useRef<HTMLDivElement | null>(null);
  const remittanceBoxRef = useRef<HTMLDivElement | null>(null);
  const [scanContext, setScanContext] = useState<{ preview: WorkflowScanPreview; raw: string } | null>(null);
  const [partialCollection, setPartialCollection] = useState<PartialCollectionPreview | null>(null);
  const [partialSettlementOpen, setPartialSettlementOpen] = useState(false);
  const [pendingCustomerCollection, setPendingCustomerCollection] = useState<PendingCustomerCollectionState | null>(null);
  const scanSequence = useRef(0);
  const acceptedGroups = useRef(new Set<string>());
  const confirmRetry = useRef<{ signature: string; key: string } | null>(null);
  const [confirmationUnresolved, setConfirmationUnresolved] = useState(false);

  useEffect(() => {
    scanSequence.current++;
    acceptedGroups.current.clear();
    setScanContext(null);
    setPartialCollection(null);
    setPartialSettlementOpen(false);
    setPendingCustomerCollection(null);
    setSelectedCourierShipments([]);
    setReturnedCustodyOnly(false);
    return () => {
      scanSequence.current++;
    };
  }, [branchId, shift?.id]);

  const draftBusyRef = useRef(false);
  const switchCollectParty = useCallback(
    (nextPartyId: number | null, nextPartyType: "INDIVIDUAL" | "COMPANY" | null | undefined) => {
      if (draftBusyRef.current) return;
      const reset = companyStatementPartyTransition(selectedPartyId, nextPartyId, "");
      if (reset) {
        acceptedGroups.current.clear();
        setSelectedPartyId(reset.partyId);
        setStatementNumber(reset.statementNumber);
        setAppendToStatement(false);
        setStatementDeductions(reset.statementDeductions);
        setStatementNotes(reset.statementNotes);
        setSelectedStatementLines(reset.selections);
        setStatementAmounts(reset.amounts);
        setClaimSnapshots({});
        setStatementDecisions({});
        setPendingCompanySelection(null);
        setStatementQueueIds(reset.queueIds);
        setSelectedCourierShipments([]);
        setReturnedCustodyOnly(false);
        setRemittanceTender(DEFAULT_CASH_TENDER);
        setAllowCashRounding(false);
        setStatementTender(DEFAULT_CASH_TENDER);
        setRemitSessionNonce(crypto.randomUUID());
        setStatementSessionNonce(crypto.randomUUID());
      }
      setSettleMode(nextPartyType === "COMPANY" ? "company" : "courier");
    },
    [selectedPartyId],
  );

  const partiesQ = trpc.delivery.listParties.useQuery({ activeOnly: true }, { staleTime: 60_000 });
  const obligationsQ = trpc.delivery.obligations.useQuery({ branchId }, { staleTime: 10_000, refetchInterval: false });
  const openConsQ = trpc.delivery.openConsignments.useInfiniteQuery(
    { partyId: selectedPartyId ?? 0, branchId, limit: 500 },
    { enabled: !!selectedPartyId, staleTime: 10_000, refetchInterval: false, getNextPageParam: (last) => last.nextCursor ?? undefined },
  );
  useEffect(() => {
    if (openConsQ.hasNextPage && !openConsQ.isFetchingNextPage && !openConsQ.isError) {
      void openConsQ.fetchNextPage();
    }
  }, [openConsQ.hasNextPage, openConsQ.isFetchingNextPage, openConsQ.isError, openConsQ.fetchNextPage]);

  const legacyCandidatesQ = trpc.delivery.listLegacyCodChargeCandidates.useQuery(
    { partyId: selectedPartyId ?? undefined },
    { enabled: canReconcileLegacy && !!selectedPartyId, staleTime: 15_000, refetchInterval: false },
  );
  const legacyCandidates = (legacyCandidatesQ.data ?? []) as LegacyCodCandidate[];

  const selectedParty = (obligationsQ.data ?? []).find((p: PartyObligation) => p.partyId === selectedPartyId);
  const partyInfo = (partiesQ.data ?? []).find((p) => p.id === selectedPartyId);
  const isCompany = partyInfo?.partyType === "COMPANY";
  const allCollectParties = (partiesQ.data ?? []).filter((party) => party.branchId == null || party.branchId === branchId);
  const collectIndividualCouriers = allCollectParties.filter((p) => p.partyType === "INDIVIDUAL");
  const collectCompanyCouriers = allCollectParties.filter((p) => p.partyType === "COMPANY");
  const totalObligation = selectedParty ? round2(D(selectedParty.codDueTotal ?? "0")).toNumber() : 0;
  const inTransitAmount = selectedParty ? round2(D(selectedParty.parcelsInTransitAmount ?? "0")).toNumber() : 0;
  const shortfallOwed = round2(D(selectedParty?.shortfallOwedAmount ?? partyInfo?.shortfallOwedAmount ?? "0"));
  const feeDue = round2(D(selectedParty?.feeDueTotal ?? "0"));

  const openRows = (openConsQ.data?.pages ?? []).flatMap((page) => page.rows);
  const openConsStillLoading =
    Boolean(openConsQ.isLoading) || Boolean(openConsQ.isFetching) || Boolean(openConsQ.hasNextPage) ||
    Boolean(openConsQ.isFetchingNextPage) || Boolean(openConsQ.isError);

  useEffect(() => {
    if (!pendingCompanySelection || selectedPartyId !== pendingCompanySelection.partyId || openConsStillLoading) return;
    const available = (openConsQ.data?.pages ?? [])
      .flatMap((page) => page.rows)
      .filter(
        (row) =>
          pendingCompanySelection.ids.includes(row.id) &&
          row.sourceType !== "AFTERCARE_EXECUTION" &&
          ((row.parcelStatus === "DELIVERED" && (row.moneyStatus === "UNSETTLED" || row.moneyStatus === "PARTIAL")) ||
            (row.status === "DISPATCHED" && row.returnDeclaredAt == null && row.parcelStatus !== "CANCELLED" &&
              row.parcelStatus !== "RETURNED" &&
              (row.moneyStatus === "UNSETTLED" || row.moneyStatus === "PARTIAL" || row.moneyStatus === "NOT_APPLICABLE"))),
      );
    if (!available.length) {
      acceptedGroups.current.delete(pendingCompanySelection.groupKey);
      notify.err("لم تظهر فواتير الشحنة المفتوحة؛ حدّث قائمة الشركة وأعد المسح");
    } else {
      setParcelFilter("");
      setSelectedStatementLines((cur) => ({ ...cur, ...Object.fromEntries(available.map((row) => [row.id, true])) }));
      setStatementAmounts((cur) => ({
        ...cur,
        ...Object.fromEntries(available.filter((row) => !selectedStatementLines[row.id]).map((row) => [row.id, statementQueueRemaining(row).toFixed(2)])),
      }));
      setClaimSnapshots((cur) => ({
        ...cur,
        ...Object.fromEntries(available.filter((row) => !selectedStatementLines[row.id]).map((row) => [row.id, statementClaimSnapshot(row)])),
      }));
      setStatementQueueIds((cur) => Array.from(new Set([...cur, ...available.map((row) => row.id)])));
    }
    setPendingCompanySelection(null);
  }, [pendingCompanySelection, selectedPartyId, openConsStillLoading, openConsQ.data, selectedStatementLines]);

  const statementRows = openRows
    .filter((row) => row.sourceType !== "AFTERCARE_EXECUTION")
    .filter(
      (row) =>
        (row.parcelStatus === "DELIVERED" && (row.moneyStatus === "UNSETTLED" || row.moneyStatus === "PARTIAL")) ||
        (row.status === "DISPATCHED" && row.returnDeclaredAt == null && row.parcelStatus !== "CANCELLED" &&
          row.parcelStatus !== "RETURNED" &&
          (row.moneyStatus === "UNSETTLED" || row.moneyStatus === "PARTIAL" || row.moneyStatus === "NOT_APPLICABLE")),
    );
  const displayedStatementRows = filterOperationalRows(statementRows, parcelFilter);
  const displayedStatementGroups = Array.from(
    new Map(displayedStatementRows.flatMap((row) => shipmentStatementCandidates(statementRows, row.id)).map((row) => [row.id, row])).values(),
  );
  const displayedOpenRows = filterOperationalRows(openRows, parcelFilter);

  const releaseStatementGroupKeys = useCallback(
    (rowsToRelease: ReadonlyArray<{ id: number; shipmentLeaderConsignmentId?: number | null }>) => {
      for (const r of rowsToRelease) {
        const leader = r.shipmentLeaderConsignmentId ?? r.id;
        acceptedGroups.current.delete(`shipment:${leader}`);
        acceptedGroups.current.delete(`consignment:${leader}`);
        acceptedGroups.current.delete(`consignment:${r.id}`);
      }
    },
    [],
  );

  const remittableRows = openRows.filter(
    (r) =>
      (r.parcelStatus === "DELIVERED" || r.physicalReturnReceived) &&
      D(r.cashInCourierCustody ?? "0").gt(0) &&
      (!returnedCustodyOnly || r.physicalReturnReceived) &&
      r.sourceType !== "AFTERCARE_EXECUTION",
  );
  const zeroCodFeeRows = openRows.filter(
    (r) =>
      r.parcelStatus === "DELIVERED" &&
      D(r.cashInCourierCustody ?? "0").lte(0) &&
      D(r.feeWithholdingCash ?? "0").gt(0) &&
      !r.feeSettledAt &&
      !r.feeWithholdingBlocked &&
      r.sourceType !== "AFTERCARE_EXECUTION",
  );
  const remittableTotal = round2(remittableRows.reduce((sum, r) => sum.plus(D(r.cashInCourierCustody ?? "0")), D(0))).toNumber();

  const statementSelectedRows = statementRows.filter((r) => selectedStatementLines[r.id]);
  const statementFeePreview = statementShipmentFees(statementSelectedRows, statementAmounts);
  const statementFeeBlocked = statementSelectedRows.some((row) => row.feeWithholdingBlocked) || statementFeePreview.insufficient;
  const statementExpectedTotal = statementSelectedRows.reduce(
    (sum, row) => sum.plus(statementQueueRemaining(row as CompanyStatementQueueCandidate)),
    D(0),
  );
  const statementSelectedCodTotal = statementSelectedRows.reduce(
    (sum, row) => sum.plus(parseStatementAmount(statementAmounts[row.id]) ?? D(0)),
    D(0),
  );
  const statementDeductionsNum = moneyInput(statementDeductions);
  const statementAutomaticFees = statementFeePreview.total;
  const statementFeeNeedsExplicit = statementFeePreview.needsExplicit && statementDeductionsNum.isZero();
  const statementFeeMismatch =
    !statementFeePreview.needsExplicit && statementDeductionsNum.gt(0) && !statementDeductionsNum.eq(statementAutomaticFees);
  const statementNetRaw = statementSelectedCodTotal.minus(
    statementDeductionsNum.gt(0) ? statementDeductionsNum : statementAutomaticFees,
  );
  const statementNetExpected = statementNetRaw.isNegative() ? D(0) : statementNetRaw;

  const muts = useCollectMutations({
    branchId, shiftId: shift?.id, selectedParty, partyInfo, acceptedGroups, remittanceRetry, statementRetry,
    setConfirmationUnresolved, setSelectedCourierShipments, setPendingRemittance, setPendingStatement,
    setStatementNumber, setAppendToStatement, setStatementDeductions, setStatementNotes,
    setSelectedStatementLines, setStatementAmounts, setClaimSnapshots, setStatementDecisions,
    setPendingCompanySelection, setStatementQueueIds,
    onRemittanceCommitted: () => {
      setRemittanceTender(DEFAULT_CASH_TENDER);
      setAllowCashRounding(false);
      setRemitSessionNonce(crypto.randomUUID());
    },
    onCompanyStatementCommitted: () => {
      setStatementTender(DEFAULT_CASH_TENDER);
      setStatementSessionNonce(crypto.randomUUID());
    },
    refetchAll: () => {
      void legacyCandidatesQ.refetch();
      void obligationsQ.refetch();
      void openConsQ.refetch();
    },
  });

  draftBusyRef.current =
    confirmationUnresolved || partialSettlementOpen || muts.companyStatementMut.isPending || muts.remitMut.isPending ||
    pendingRemittance != null || pendingStatement != null || muts.staffConfirmMut.isPending || muts.workflowConfirmMut.isPending;
  useWorkflowResetGuard(draftBusyRef.current);

  const scanner = useCollectBarcodeScanner({
    branchId, scannedBarcode, onBarcodeConsumed, onOpenCharge, parties: partiesQ.data ?? [],
    selectedPartyId, selectedCourierShipments, statementQueueIds, selectedStatementLines, returnedCustodyOnly,
    draftBusyRef, scanSequence, acceptedGroups, scanContextRef, switchCollectParty,
    setScanContext, setPartialCollection, setPendingCustomerCollection, setPendingCompanySelection,
    setSelectedCourierShipments, setSettleMode, setReturnedCustodyOnly, setParcelFilter, setIsSearchingCollect,
  });

  const actions = useCollectSettlementActions({
    branchId, shift, cashierName: me.data?.name ?? null, canReceiveCash, canReconcileLegacy,
    selectedPartyId, selectedParty, partyInfo, openRows, remittableRows, zeroCodFeeRows, statementRows, statementSelectedRows,
    openConsStillLoading, selectedCourierShipments, selectedStatementLines, statementAmounts, claimSnapshots,
    statementDecisions, statementNumber, appendToStatement, statementNotes, statementFeeBlocked,
    statementFeeNeedsExplicit, statementFeeMismatch, statementDeductionsNum, statementExpectedTotal,
    statementSelectedCodTotal, statementNetExpected, remittanceTender, allowCashRounding, statementTender,
    pendingRemittance, pendingStatement,
    setPendingRemittance, setPendingStatement, scanSequence, remittanceRetry, statementRetry,
    staffConfirmPrintContext: muts.staffConfirmPrintContext, remittancePrintContext: muts.remittancePrintContext,
    statementPrintContext: muts.statementPrintContext, reconcileLegacyMut: muts.reconcileLegacyMut,
    staffConfirmMut: muts.staffConfirmMut, remitMut: muts.remitMut, companyStatementMut: muts.companyStatementMut,
    handleCollectBarcode: scanner.handleCollectBarcode, onNavigateToAftercare,
  });

  function resetLookup() {
    if (draftBusyRef.current || resetBlocked) return;
    scanSequence.current++;
    acceptedGroups.current.clear();
    setScanContext(null);
    setPartialCollection(null);
    setPendingCustomerCollection(null);
    setPendingCompanySelection(null);
    setSelectedPartyId(null);
    setSelectedCourierShipments([]);
    setSelectedStatementLines({});
    setStatementAmounts({});
    setClaimSnapshots({});
    setStatementDecisions({});
    setStatementQueueIds([]);
    setStatementNumber("");
    setAppendToStatement(false);
    setStatementDeductions("");
    setStatementNotes("");
    setParcelFilter("");
    setReturnedCustodyOnly(false);
    setSettleMode("courier");
    setIsSearchingCollect(false);
    setRemittanceTender(DEFAULT_CASH_TENDER);
    setAllowCashRounding(false);
    setStatementTender(DEFAULT_CASH_TENDER);
    setRemitSessionNonce(crypto.randomUUID());
    setStatementSessionNonce(crypto.randomUUID());
    remittanceRetry.current = null;
    statementRetry.current = null;
    confirmRetry.current = null;
    setSearchReset((v) => v + 1);
    onBarcodeConsumed?.();
    onLookupReset?.();
  }

  return {
    selectedPartyId, setSelectedPartyId, searchReset, returnedCustodyOnly, setReturnedCustodyOnly,
    settleMode, setSettleMode, statementNumber, setStatementNumber, appendToStatement, setAppendToStatement,
    statementDeductions, setStatementDeductions, statementNotes, setStatementNotes,
    selectedStatementLines, setSelectedStatementLines, statementAmounts, setStatementAmounts,
    claimSnapshots, setClaimSnapshots, statementDecisions, setStatementDecisions,
    statementQueueIds, setStatementQueueIds, selectedCourierShipments, setSelectedCourierShipments,
    pendingRemittance, pendingStatement, parcelFilter, setParcelFilter, isSearchingCollect,
    canCollectWithoutShift, canReceiveCash, canCompletePartial, canRecordCompanyStatement,
    canStaffConfirm, canWorkflowConfirm, canReconcileLegacy, cashierName: me.data?.name ?? null,
    scanContextRef, remittanceBoxRef, confirmRetry, acceptedGroups, draftBusyRef,
    scanContext, setScanContext, partialCollection, setPartialCollection, setPartialSettlementOpen,
    pendingCustomerCollection, setPendingCustomerCollection, confirmationUnresolved,
    partiesQ, obligationsQ, openConsQ, openConsStillLoading, legacyCandidates,
    selectedParty, partyInfo, isCompany, collectIndividualCouriers, collectCompanyCouriers,
    totalObligation, inTransitAmount, shortfallOwed, feeDue, openRows, statementRows, displayedStatementRows,
    displayedStatementGroups, displayedOpenRows, releaseStatementGroupKeys, remittableRows, zeroCodFeeRows, remittableTotal,
    statementSelectedRows, statementFeeBlocked, statementFeeNeedsExplicit, statementFeeMismatch,
    statementDeductionsNum, statementAutomaticFees, statementSelectedCodTotal, statementNetExpected,
    remittanceTender, setRemittanceTender, allowCashRounding, setAllowCashRounding,
    statementTender, setStatementTender, remitSessionNonce, statementSessionNonce,
    switchCollectParty, resetLookup, ...muts, ...scanner, ...actions,
  };
}
