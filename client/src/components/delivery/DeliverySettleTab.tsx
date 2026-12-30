import Decimal from "decimal.js";
import { lifecycleActionAllowed } from "@/lib/lifecycleActionPermission";
import { useEffect, useMemo, useRef, useState } from "react";
import { useSearch } from "wouter";
import { Truck, Wallet } from "lucide-react";
import { AppSelect } from "@/components/ui/AppSelect";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/EmptyState";
import { ReturnConsignmentDialog, type ReturnConsignmentTarget } from "@/components/delivery/ReturnConsignmentDialog";
import { ConsignmentTimelineDrawer } from "@/components/delivery/ConsignmentTimelineDrawer";
import { CompanyStatementBox } from "@/components/delivery/CompanyStatementBox";
import { DeliveryManifestButton } from "@/components/delivery/DeliveryManifestButton";
import { DeliveryObligationsCard } from "@/components/delivery/DeliveryObligationsCard";
import { formatPartyObligationOptionLabel } from "@/components/delivery/DeliveryPartyExposureBadge";
import { DeliveryRemittanceHistoryCard } from "@/components/delivery/DeliveryRemittanceHistoryCard";
import { DeliverySettleSummaryCard } from "@/components/delivery/DeliverySettleSummaryCard";
import { DeliveryConsignmentsTable } from "@/components/delivery/DeliveryConsignmentsTable";
import { CompanyStatementScanQueue } from "@/components/delivery/CompanyStatementScanQueue";
import {
  effectiveStatementLineShopFee,
  shipmentStatementCandidates,
  statementClaimSnapshot,
  statementDraftLines,
  statementEffectiveLineCollected,
  statementLineSummary,
  statementShipmentFees,
  parseStatementAmount,
  type StatementDecision,
  type CompanyStatementQueueCandidate,
} from "@/components/delivery/companyStatementQueue";
import { companyStatementPartyTransition } from "@/components/delivery/statementDraft";
import { printRemittanceReceipt } from "@/components/delivery/printRemittanceReceipt";
import { printCompanyStatementReceipt, type CompanyStatementLinePrintRow } from "@/lib/printing/printCompanyStatementReceipt";
import { preopenDocumentWindow } from "@/lib/printing/print";
import { printAssignmentCancelReceipt, printDeliveryFeePaymentReceipt } from "@/lib/printing/cashierLifecycleReceipts";
import { confirm } from "@/lib/confirm";
import { notify } from "@/lib/notify";
import { D, fmt, round2 } from "@/lib/money";
import { UnifiedSearchInput } from "@/components/search/UnifiedSearchInput";
import {
  filterOperationalRows,
  mergeDisplayedSelection,
} from "@/lib/deliveryOperations";
import { statementQueueRemaining } from "@/components/delivery/companyStatementQueue";
import { CompanyStatementImport } from "@/components/delivery/CompanyStatementImport";
import { trpc, type RouterInputs, type RouterOutputs } from "@/lib/trpc";
import { moduleAccessAllowed, type PermissionMap, type RoleKey } from "@shared/permissions";
import { ACTION_LABELS } from "@shared/actionLabels";
import { useRealtimeEvent } from "@/lib/realtime";
import { REALTIME_EVENT_TYPES } from "@shared/realtimeEvents";
import {
  DEFAULT_CASH_TENDER,
  DeliveryInboundTenderPicker,
  type InboundTenderSelection,
} from "@/components/reception/collect/DeliveryInboundTenderPicker";
import { poolBatchFeeWithholding } from "@/components/reception/collect/collectTypesAndHelpers";

type OpenConsignment = RouterOutputs["delivery"]["openConsignments"]["rows"][number];

// ───────────────────────── تبويب: تسوية المناديب ─────────────────────────

export function DeliverySettleTab() {
  const utils = trpc.useUtils();
  const me = trpc.auth.me.useQuery();
  const settleSearch = useSearch();
  const rawUrlBranch = Number(new URLSearchParams(settleSearch).get("branchId"));
  const branchId = me.data?.branchId ? Number(me.data.branchId) : rawUrlBranch > 0 ? rawUrlBranch : 0;
  const currentShift = trpc.shifts.current.useQuery(
    { branchId, shiftType: "RECEPTION" },
    { enabled: branchId > 0 },
  );
  const fallbackShift = trpc.shifts.current.useQuery(
    { branchId },
    { enabled: branchId > 0 && currentShift.isSuccess && !currentShift.data },
  );
  const activeShift = currentShift.data ?? fallbackShift.data ?? null;
  const canRemit = lifecycleActionAllowed(me.data, "delivery.recordRemittance", !!me.data
    && moduleAccessAllowed(
      me.data.role as RoleKey,
      (me.data.permissionsOverride ?? null) as PermissionMap | null,
      "store",
      "FULL",
      ["cashier", "manager"],
    ));
  const canReturn = lifecycleActionAllowed(me.data, "delivery.returnConsignment", !!me.data
    && moduleAccessAllowed(
      me.data.role as RoleKey,
      (me.data.permissionsOverride ?? null) as PermissionMap | null,
      "store",
      "FULL",
      ["manager", "cashier", "sales_rep"],
    ));

  const canRecordStatement = lifecycleActionAllowed(me.data, "delivery.recordCompanyStatement", canRemit);
  const canPayPartyFees = lifecycleActionAllowed(me.data, "delivery.payPartyFees", canRemit);
  const [partyId, setPartyId] = useState<string>(() => new URLSearchParams(settleSearch).get("party") ?? "");
  const [returnTarget, setReturnTarget] = useState<ReturnConsignmentTarget | null>(null);
  const obligations = trpc.delivery.obligations.useQuery(branchId > 0 ? { branchId } : undefined);
  const partiesListQ = trpc.delivery?.listParties?.useQuery?.(
    { activeOnly: false },
    { staleTime: 60_000 },
  );
  const staleParties = trpc.delivery.staleParties.useQuery(undefined);

  useRealtimeEvent(
    [
      REALTIME_EVENT_TYPES.DELIVERY_DISPATCHED,
      REALTIME_EVENT_TYPES.DELIVERY_COMPLETED,
      REALTIME_EVENT_TYPES.SHORTFALL_ASSIGNED,
    ],
    () => {
      void utils.delivery.obligations.invalidate();
      void utils.delivery.staleParties.invalidate();
      if (partyId) {
        void utils.delivery.openConsignments.invalidate();
        void utils.delivery.remittances.invalidate();
      }
    },
  );

  const cons = trpc.delivery.openConsignments.useInfiniteQuery(
    { partyId: Number(partyId), ...(branchId > 0 ? { branchId } : {}), limit: 500 },
    {
      enabled: !!partyId,
      getNextPageParam: (last) => last.nextCursor ?? undefined,
    },
  );

  useEffect(() => {
    if (cons.hasNextPage && !cons.isFetchingNextPage&& !cons.isError) void cons.fetchNextPage();
  }, [cons.hasNextPage, cons.isFetchingNextPage, cons.isError,
    cons.fetchNextPage,
  ]);

  const remittances = trpc.delivery.remittances.useQuery({ partyId: Number(partyId), limit: 20 }, { enabled: !!partyId });
  const [rows, setRows] = useState<Record<number, { outcome: "COLLECTED" | "NONE"; collected: string }>>({});
  const [claimSnapshots, setClaimSnapshots] = useState<Record<number, string>>({});
  const [statementDecisions, setStatementDecisions] = useState<Record<number, StatementDecision>>({});
  const [statementQueueIds, setStatementQueueIds] = useState<number[]>([]);
  const [pendingStatement, setPendingStatement] = useState<RouterInputs["delivery"]["recordCompanyStatement"] | null>(null);
  const [pendingRemittance, setPendingRemittance] = useState<RouterInputs["delivery"]["recordRemittance"] | null>(null);
  const [pendingFeePayout, setPendingFeePayout] = useState<RouterInputs["delivery"]["payPartyFees"] | null>(null);
  const [countedBreakdown, setCountedBreakdown] = useState<Record<number, number>>({});
  const [countedCash, setCountedCash] = useState(0);
  const [remitReqId, setRemitReqId] = useState(() => crypto.randomUUID());
  const [drawerId, setDrawerId] = useState<number | null>(null);
  const [statementNumber, setStatementNumber] = useState("");
  const [appendToStatement, setAppendToStatement] = useState(false);
  const [parcelFilter, setParcelFilter] = useState("");
  const [statementDate, setStatementDate] = useState("");
  const [statementDeductions, setStatementDeductions] = useState("");
  const [statementNotes, setStatementNotes] = useState("");
  const [payRemainingFeesFromShift, setPayRemainingFeesFromShift] = useState(false);
  const [settleTender, setSettleTender] = useState<InboundTenderSelection>(DEFAULT_CASH_TENDER);
  const [allowCashRounding, setAllowCashRounding] = useState(false);

  const draftBusyRef = useRef(false);
  const switchParty = (nextPartyId: string) => {
    if (draftBusyRef.current) return;
    const reset = companyStatementPartyTransition(partyId, nextPartyId, "");
    if (!reset) return;

    setPartyId(reset.partyId);
    setParcelFilter("");
    setRows(reset.selections);
    setClaimSnapshots({});
    setStatementDecisions({});
    setStatementQueueIds(reset.queueIds);
    setCountedBreakdown(reset.countedBreakdown);
    setCountedCash(0);
    setStatementNumber(reset.statementNumber);
    setAppendToStatement(false);
    setStatementDate(reset.statementDate);
    setStatementDeductions(reset.statementDeductions);
    setStatementNotes(reset.statementNotes);
    setPayRemainingFeesFromShift(false);
    setSettleTender(DEFAULT_CASH_TENDER);
    setAllowCashRounding(false);
    setRemitReqId(crypto.randomUUID());
  };

  useEffect(() => {
    const p = new URLSearchParams(settleSearch).get("party");
    if (p) switchParty(p);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [settleSearch]);

  const resetAfterSettle = () => {
    setPendingStatement(null);
    setPendingRemittance(null);
    setPendingFeePayout(null);
    queuedFeePayoutRef.current = null;
    setRows({});
    setClaimSnapshots({});
    setStatementDecisions({});
    setStatementQueueIds([]);
    setCountedBreakdown({});
    setCountedCash(0);
    setStatementNumber("");
    setAppendToStatement(false);
    setStatementDate("");
    setStatementDeductions("");
    setStatementNotes("");
    setPayRemainingFeesFromShift(false);
    setSettleTender(DEFAULT_CASH_TENDER);
    setAllowCashRounding(false);
    setRemitReqId(crypto.randomUUID());
    utils.delivery.openConsignments.invalidate();
    utils.delivery.inTransit.invalidate();
    utils.delivery.listParties.invalidate();
    utils.delivery.obligations.invalidate();
    utils.delivery.remittances.invalidate();
  };

  const stmtWinRef = useRef<{
    win: Window | null;
    count: number;
    declaredDeductions: string;
    computedFees: string;
    payoutFees: string;
    lines: CompanyStatementLinePrintRow[];
  } | null>(null);
  const remitWinRef = useRef<Window | null>(null);
  const feeWinRef = useRef<Window | null>(null);
  const queuedFeePayoutRef = useRef<RouterInputs["delivery"]["payPartyFees"] | null>(null);
  const retWinRef = useRef<{ win: Window | null; row: OpenConsignment | undefined; consignmentId: number } | null>(null);

  const companyStatement = trpc.delivery.recordCompanyStatement.useMutation({
    onSuccess: (r) => {
      const snap = stmtWinRef.current;
      stmtWinRef.current = null;
      const proofNote = r.remittanceNumber ? `سند التوريد ${r.remittanceNumber} — صافٍ ${fmt(r.netRemitted)} د.ع` : "كشف إثبات محض — لا سند توريد";
      notify.ok(`سُجِّل كشف الشركة ${r.statementNumber}`, `${proofNote}${r.deliveriesConfirmed > 0 ? ` · أثبت تسليم ${r.deliveriesConfirmed} طرداً` : ""}`);
      const pName = obligations.data?.find((p) => String(p.partyId) === partyId)?.name ?? "شركة التوصيل";
      const collectedD = round2(D(r.collectedTotal ?? 0));
      const realFeesD = round2(D(r.feesTotal ?? 0));
      const netD = round2(D(r.netRemitted ?? 0));
      const computedD = snap ? round2(D(snap.computedFees || 0)) : realFeesD;
      const extraDeductionsD = r.deductionsTotal != null ? round2(Decimal.max(0, D(r.deductionsTotal))) : round2(Decimal.max(0, collectedD.minus(realFeesD).minus(netD)));
      const remainingFeeDueD = r.unpaidFeesRemaining != null
        ? round2(Decimal.max(0, D(r.unpaidFeesRemaining)))
        : r.remittanceId == null && r.earnedFeesTotal != null
          ? round2(Decimal.max(0, D(r.earnedFeesTotal)))
          : round2(Decimal.max(D(snap?.payoutFees ?? 0), Decimal.max(0, computedD.minus(realFeesD))));
      void printCompanyStatementReceipt(
        {
          companyName: pName,
          statementNumber: r.statementNumber,
          remittanceNumber: r.remittanceNumber,
          deliveriesConfirmed: r.deliveriesConfirmed,
          statementConsignmentCount: snap?.count,
          collectedTotal: r.collectedTotal,
          feesTotal: r.feesTotal,
          extraDeductionsTotal: extraDeductionsD.toFixed(2),
          deductionsTotal: round2(realFeesD.plus(extraDeductionsD)).toFixed(2),
          ...(remainingFeeDueD.gt(0)
            ? { remainingFeeDueToCompany: remainingFeeDueD.toFixed(2) }
            : {}),
          ...((r as { feeTopupPaid?: string | null }).feeTopupPaid &&
          D((r as { feeTopupPaid?: string | null }).feeTopupPaid ?? 0).gt(0)
            ? { feeTopupPaid: round2(D((r as { feeTopupPaid?: string | null }).feeTopupPaid!)).toFixed(2) }
            : {}),
          ...(snap?.lines?.length ? { lines: snap.lines } : {}),
          netRemitted: r.netRemitted,
          cashRemitted: r.cashRemitted,
          cardRemitted: r.cardRemitted,
          paymentMethod: r.paymentMethod,
          notes: statementNotes.trim() || null,
        },
        snap?.win ? { into: snap.win } : undefined,
      );
      resetAfterSettle();
    },
    onError: (e) => {
      try { stmtWinRef.current?.win?.close(); } catch { /* noop */ }
      stmtWinRef.current = null;
      const status = e.data?.httpStatus;
      if (status != null && status >= 400 && status < 500 && status !== 408 && status !== 499) setPendingStatement(null);
      notify.err(e, "إذا انقطع الاتصال فاستخدم استعادة نتيجة الكشف بالطلب المحفوظ");
    },
  });

  const remit = trpc.delivery.recordRemittance.useMutation({
    onSuccess: (r) => {
      const win = remitWinRef.current;
      remitWinRef.current = null;
      const commissionNote = r.courierCommissionAmount != null
        ? ` · عمولة القاعدة ${fmt(r.courierCommissionAmount)} (فرقٌ ${fmt(D(r.feesTotal).minus(D(r.courierCommissionAmount)).toFixed(2))})`
          : "";
      notify.ok(
        "سُجِّل التوريد",
        `${r.remittanceNumber} — صافٍ ${fmt(r.netRemitted)} د.ع${D(r.shortfallTotal).gt(0) ? ` (عجز ${fmt(r.shortfallTotal)})` : ""}${commissionNote}`,
      );
      const pName = obligations.data?.find((p) => String(p.partyId) === partyId)?.name ?? "";
      printRemittanceReceipt(pName, r, win ? { into: win } : undefined);
      const nextFeePayout = queuedFeePayoutRef.current;
      queuedFeePayoutRef.current = null;
      if (nextFeePayout) {
        setPendingRemittance(null);
        setPendingFeePayout(nextFeePayout);
        payPartyFees.mutate(nextFeePayout);
        return;
      }
      resetAfterSettle();
    },
    onError: (e) => {
      try { if (remitWinRef.current && !remitWinRef.current.closed) remitWinRef.current.close(); } catch { /* noop */ }
      remitWinRef.current = null;
      try { if (feeWinRef.current && !feeWinRef.current.closed) feeWinRef.current.close(); } catch { /* noop */ }
      feeWinRef.current = null;
      const status = e.data?.httpStatus;
      if (status != null && status >= 400 && status < 500 && status !== 408 && status !== 499) {
        setPendingRemittance(null);
        queuedFeePayoutRef.current = null;
      }
      notify.err(e, "إذا انقطع الاتصال فاستخدم استعادة نتيجة التوريد بالطلب المحفوظ");
    },
  });

  const payPartyFees = trpc.delivery.payPartyFees.useMutation({
    onSuccess: (r) => {
      const win = feeWinRef.current;
      feeWinRef.current = null;
      notify.ok(`صُرفت ${r.count} أجرة`, `المجموع ${fmt(r.paidTotal)} د.ع — بسند واحد`);
      const pName = obligations.data?.find((p) => String(p.partyId) === partyId)?.name ?? "جهة التوصيل";
      void printDeliveryFeePaymentReceipt(
        {
          voucherNumber: `PF-${partyId}-${Date.now()}`,
          partyName: pName,
          amount: r.paidTotal,
          paymentMethod: "CASH",
          cashierName: me.data?.name ?? null,
          shiftId: activeShift?.id ?? null,
          notes: `صرف أجور ${r.count} إرسالية`,
        },
        win ? { into: win } : undefined,
      );
      resetAfterSettle();
      void utils.delivery.invalidate();
    },
    onError: (e) => {
      try { feeWinRef.current?.close(); } catch { /* noop */ }
      feeWinRef.current = null;
      const status = e.data?.httpStatus;
      if (status != null && status >= 400 && status < 500 && status !== 408 && status !== 499 && pendingFeePayout) {
        setPendingFeePayout(null);
        resetAfterSettle();
      }
      notify.err(e, pendingFeePayout ? "التوريد مثبت؛ إذا انقطع الاتصال فاستعد صرف فرق الأجور بالطلب المحفوظ أو من زر صرف كل الأجور" : undefined);
    },
  });

  const ret = trpc.delivery.returnConsignment.useMutation({
    onSuccess: (_, variables) => {
      const snap = retWinRef.current;
      retWinRef.current = null;
      notify.ok("أُرجعت الإرسالية");
      if (snap) {
        void printAssignmentCancelReceipt(
          {
            action: "cancelAssignment",
            consignmentNumber: snap.row?.consignmentNumber ?? String(snap.consignmentId),
            sourceRef: snap.row?.orderNumber ?? snap.row?.invoiceNumber ?? null,
            partyName: obligations.data?.find((p) => String(p.partyId) === partyId)?.name ?? null,
            recipientName: snap.row?.recipientName ?? snap.row?.customerName ?? null,
            codAmount: snap.row?.codAmount ?? "0",
            reason: "استلام مرتجع إرسالية من شاشة التسوية",
            cashierName: me.data?.name ?? null,
          },
          snap.win ? { into: snap.win } : undefined,
        );
      }
      setReturnTarget(null);
      setRows((current) => {
        const next = { ...current };
        delete next[variables.consignmentId];
        return next;
      });
      setStatementQueueIds((current) =>
        current.filter((id) => id !== variables.consignmentId),
      );
      void utils.delivery.invalidate();
    },
    onError: (e) => {
      try { retWinRef.current?.win?.close(); } catch { /* noop */ }
      retWinRef.current = null;
      notify.err(e);
    },
  });

  draftBusyRef.current =
    companyStatement.isPending ||
    remit.isPending ||
    pendingStatement != null ||
    pendingRemittance != null ||
    pendingFeePayout != null ||
    ret.isPending ||
    payPartyFees.isPending;

  const list = useMemo(
    () => (cons.data?.pages ?? []).flatMap((p) => p.rows),
    [cons.data],
  );
  const listStillLoading = cons.isLoading ||
    cons.hasNextPage || cons.isFetchingNextPage||
    cons.isError;
  const displayedStatementRows = filterOperationalRows(list, parcelFilter);
  const partyName = obligations.data?.find((p) => String(p.partyId) === partyId)?.name ?? "";
  const partyRow = obligations.data?.find((p) => String(p.partyId) === partyId);
  const partyDefaultFee = useMemo(() => {
    const found = (partiesListQ?.data ?? []).find(
      (p: { id?: number; defaultFee?: string | number | null }) => String(p.id) === partyId,
    );
    return found?.defaultFee ?? null;
  }, [partiesListQ?.data, partyId]);

  const remainingOf = (c: OpenConsignment) => statementQueueRemaining(c);
  const remittableOf = (c: OpenConsignment) => {
    const rem = remainingOf(c);
    if (Boolean(c.physicalReturnReceived) && c.parcelStatus !== "DELIVERED") {
      return D(c.cashInCourierCustody ?? 0);
    }
    return c.cashInCourierCustody != null
      ? Decimal.min(rem, D(c.cashInCourierCustody))
      : rem;
  };
  const isRemittable = (c: OpenConsignment) =>
    ((c.moneyStatus === "UNSETTLED" || c.moneyStatus === "PARTIAL") &&
      ((c.parcelStatus === "DELIVERED" &&
        (c.cashInCourierCustody == null || D(c.cashInCourierCustody).gt(0)) &&
        remainingOf(c).gt(0)) ||
        (Boolean(c.physicalReturnReceived) && D(c.cashInCourierCustody ?? 0).gt(0)))) ||
    (c.parcelStatus === "DELIVERED" &&
      !c.feeSettledAt &&
      D(c.feeWithholdingCash ?? "0").gt(0));

  const statementMode = partyRow?.partyType === "COMPANY" || statementNumber.trim().length > 0;
  const isStatementConfirmable = (c: OpenConsignment) => {
    const st = (c as { consignmentStatus?: string | null }).consignmentStatus ?? c.status;
    if (
      c.returnDeclaredAt != null ||
      c.parcelStatus === "CANCELLED" ||
      c.parcelStatus === "RETURNED"
    ) {
      return false;
    }
    if (c.sourceType === "AFTERCARE_EXECUTION") {
      return (
        st === "DISPATCHED" ||
        (c.parcelStatus === "DELIVERED" &&
          !c.feeSettledAt &&
          (D(c.feeWithholdingCash ?? "0").gt(0) || D(c.deliveryFee ?? "0").gt(0)))
      );
    }
    return (
      (((st === "DISPATCHED" || st === "PARTIAL") &&
        (c.moneyStatus === "UNSETTLED" || c.moneyStatus === "PARTIAL" || c.moneyStatus === "NOT_APPLICABLE")) ||
        (c.parcelStatus === "DELIVERED" &&
          !c.feeSettledAt &&
          (D(c.feeWithholdingCash ?? "0").gt(0) ||
            (D(c.codAmount ?? "0").isZero() && D(c.deliveryFee ?? "0").gt(0)))))
    );
  };
  const isSettleable = (c: OpenConsignment) => isRemittable(c) || (statementMode && isStatementConfirmable(c));

  const get = (c: OpenConsignment) => rows[c.id] ?? { outcome: "NONE" as const, collected: "0" };
  const amountsMap = useMemo(
    () => Object.fromEntries(Object.entries(rows).map(([id, row]) => [Number(id), row.collected])),
    [rows],
  );
  const feePreview = useMemo(
    () =>
      statementShipmentFees(
        list.filter((c) => isSettleable(c) && get(c).outcome === "COLLECTED"),
        amountsMap,
        statementDecisions,
        partyDefaultFee,
      ),
    [list, amountsMap, statementDecisions, partyDefaultFee, statementMode], // eslint-disable-line react-hooks/exhaustive-deps
  );
  const hasExplicitDeduction = statementDeductions.trim().length > 0;
  const parsedDeduction = hasExplicitDeduction ? parseStatementAmount(statementDeductions) : null;
  const deductionInputInvalid = statementMode && hasExplicitDeduction && parsedDeduction == null;
  const effectiveStatementDeduction = hasExplicitDeduction ? (parsedDeduction ?? D(0)) : feePreview.total;
  const feeNeedsExplicit = statementMode && feePreview.needsExplicit && !hasExplicitDeduction;

  const useCommissionForSettlement = (
    partyRow as { useCommissionForSettlement?: boolean | null } | undefined
  )?.useCommissionForSettlement;

  const totals = useMemo(() => {
    const selectedRows: OpenConsignment[] = [];
    let collected = D(0), expected = D(0), leftInTransit = 0, selectedCount = 0;
    for (const c of list) {
      if (!isSettleable(c)) {
        if (remainingOf(c).gt(0)) leftInTransit += 1;
        continue;
      }
      const remaining = statementMode ? remainingOf(c) : remittableOf(c);
      const st = get(c);
      if (st.outcome === "COLLECTED") {
        selectedCount += 1;
        selectedRows.push(c);
        expected = expected.plus(remaining);
        const amount = statementMode
          ? statementEffectiveLineCollected(
              c as CompanyStatementQueueCandidate,
              st.collected,
              statementDecisions[c.id],
            )
          : remaining;
        collected = collected.plus(amount);
      } else if (remaining.gt(0)) leftInTransit += 1;
    }
    const effectiveSelectedRows = statementMode
      ? selectedRows.map((c) => {
          const effFee = effectiveStatementLineShopFee(
            c as CompanyStatementQueueCandidate,
            rows[c.id]?.collected,
            statementDecisions[c.id],
            partyDefaultFee,
          );
          return !effFee.eq(round2(D(c.feeWithholdingCash ?? 0)))
            ? {
                ...c,
                deliveryFee: effFee.toFixed(2),
                feeWithholdingCash: effFee.toFixed(2),
              }
            : c;
        })
      : selectedRows;
    const pooled = poolBatchFeeWithholding({
      rows: effectiveSelectedRows,
      collectedTotal: collected,
      useCommissionForSettlement,
      explicitDeduction: statementMode && hasExplicitDeduction ? (parsedDeduction ?? D(0)) : null,
      feeUncertain: statementMode && feePreview.needsExplicit,
    });
    const payoutFees = pooled.payoutFees;
    // Existing summary/cash-counter presentation contract is numeric; calculations stay Decimal.
    return {
      collected: collected.toNumber(),
      fees: pooled.feesWithheld.toNumber(),
      payoutFees: payoutFees.toNumber(),
      net: pooled.netExpectedCash.toNumber(),
      deductions: statementMode ? pooled.extraDeductionsWithheld.toNumber() : 0,
      shortfall: expected.minus(collected).toNumber(),
      expected: expected.toNumber(),
      leftInTransit,
      selectedCount,
    };
  }, [list, rows, statementDecisions, partyDefaultFee, statementMode, statementDeductions, feePreview.total, feePreview.needsExplicit, hasExplicitDeduction, parsedDeduction, useCommissionForSettlement]); // eslint-disable-line react-hooks/exhaustive-deps
  const statementBlockedReason = !statementMode
    ? null
    : deductionInputInvalid
      ? "أدخل مبلغ أجور الشحنات بصيغة رقمية صحيحة"
      : feeNeedsExplicit
        ? "أدخل أجور الشحنات المثبتة في كشف الشركة (أو 0 عند عدم الاستقطاع)"
        : null;

  const cashLegTarget = useMemo(() => {
    if (!D(totals.net).gt(0)) return 0;
    if (settleTender.mode === "CARD") return 0;
    if (settleTender.mode === "SPLIT") {
      return (settleTender.payments ?? [])
        .filter((leg) => leg.method === "CASH")
        .reduce((sum, leg) => sum.plus(D(leg.amount || 0)), D(0))
        .toNumber();
    }
    return totals.net;
  }, [settleTender.mode, settleTender.payments, totals.net]);

  const moneyDestinationLabel = useMemo(() => {
    if (settleTender.mode === "CARD") return "حساب البطاقة المصرفية";
    if (settleTender.mode === "SPLIT") {
      return activeShift?.id && cashLegTarget > 0
        ? `تقسيم: درج الوردية + البطاقة (#${activeShift.id})`
        : "تقسيم: درج الوردية + البطاقة";
    }
    return activeShift?.id
      ? `درج الوردية #${activeShift.id}`
      : "درج الوردية المفتوحة";
  }, [activeShift?.id, cashLegTarget, settleTender.mode]);

  const countedBreakdownRef = useRef(countedBreakdown);
  countedBreakdownRef.current = countedBreakdown;

  useEffect(() => {
    if (!D(totals.net).gt(0)) {
      if (
        settleTender.mode !== "CASH" ||
        !settleTender.ready ||
        Boolean(settleTender.payments?.length) ||
        Boolean(settleTender.reference) ||
        settleTender.externalPaymentAttemptId != null
      ) {
        setSettleTender(DEFAULT_CASH_TENDER);
      }
      setCountedBreakdown((prev) =>
        Object.keys(prev).length === 0 ? prev : {},
      );
      setCountedCash(0);
      setAllowCashRounding(false);
      return;
    }
    if (settleTender.mode !== "CASH") {
      setAllowCashRounding(false);
      if (cashLegTarget <= 0) {
        setCountedBreakdown((prev) =>
          Object.keys(prev).length === 0 ? prev : {},
        );
        setCountedCash(0);
      } else if (
        Object.keys(countedBreakdownRef.current).length === 0 &&
        countedCash > cashLegTarget
      ) {
        setCountedCash(0);
      }
    }
  }, [
    cashLegTarget,
    countedCash,
    settleTender.mode,
    settleTender.ready,
    settleTender.payments?.length,
    settleTender.reference,
    settleTender.externalPaymentAttemptId,
    totals.net,
  ]);

  const submit = async () => {
    if (pendingStatement && !companyStatement.isPending) { companyStatement.mutate(pendingStatement); return; }
    if (pendingRemittance && !remit.isPending) {
      if (!remitWinRef.current || remitWinRef.current.closed) remitWinRef.current = preopenDocumentWindow();
      feeWinRef.current = null;
      remit.mutate(pendingRemittance);
      return;
    }
    if (pendingFeePayout && !payPartyFees.isPending) {
      if (!feeWinRef.current || feeWinRef.current.closed) feeWinRef.current = preopenDocumentWindow();
      payPartyFees.mutate(pendingFeePayout);
      return;
    }
    const hasFeePayout = !statementMode && D(totals.payoutFees).gt(0);
    const isFeePayoutOnly = hasFeePayout && D(totals.collected).isZero();
    const hasCoexistingFeePayout = hasFeePayout && D(totals.collected).gt(0);
    if (!(statementMode ? canRecordStatement : isFeePayoutOnly ? canPayPartyFees : hasCoexistingFeePayout ? (canRemit && canPayPartyFees) : canRemit)) {
      notify.err(hasFeePayout && !canPayPartyFees ? "صلاحية صرف أجور جهة التوصيل غير ممنوحة لحسابك" : "صلاحية تسجيل الكشف أو التوريد غير ممنوحة لحسابك");
      return;
    }
    if (listStillLoading) {
      notify.err("لا يمكن التسوية قبل اكتمال تحميل قائمة الإرساليات");
      return;
    }
    if (partyRow?.partyType === "COMPANY" && statementNumber.trim().length < 2) {
      notify.err("رقم كشف شركة التوصيل مطلوب", "أدخل رقم الكشف ثم امسح باركود كل بوليصة وردت فيه.");
      return;
    }
    const selected = list
      .filter((c) => isSettleable(c) && get(c).outcome === "COLLECTED",
    )
      ;
    if (Object.values(rows).filter((row) => row.outcome === "COLLECTED").length !== selected.length) {
      notify.err("تغيرت قائمة الفواتير المحددة؛ حدّث البيانات وأعد اختيار الشحنة قبل الحفظ");
      return;
    }
    if (selected.some((row) => row.feeWithholdingBlocked) && !(statementMode && hasExplicitDeduction)) {
      notify.err("راجع قيود أجرة الشحنة وجهتها وفرعها وقاعدة العمولة قبل التوريد");
      return;
    }
    if (statementBlockedReason) {
      notify.err(statementBlockedReason);
      return;
    }
    const amounts = Object.fromEntries(Object.entries(rows).map(([id, row]) => [Number(id), row.collected]));
    const statementLines = statementMode ? statementDraftLines(selected, amounts, claimSnapshots, statementDecisions) : null;
    if (statementMode && !statementLines) {
      const needsZeroConfirm = selected.some((c) => {
        const amt = parseStatementAmount(amounts[c.id]);
        return amt != null && amt.isZero() && (remainingOf(c).gt(0) || c.parcelStatus !== "DELIVERED") && !statementDecisions[c.id]?.zeroDeliveryConfirmed;
      });
      notify.err(
        needsZeroConfirm
          ? "أكّد تسليم الطرود الصفرية أو المجانية من خانة التأكيد في طابور كشف الشركة قبل الحفظ"
          : "راجع مبالغ الكشف ومسؤولية الفروق أو بيانات الفاتورة المتغيرة قبل الحفظ",
      );
      return;
    }
    const lines = selected.map((c) => ({ consignmentId: c.id, collectedAmount: remittableOf(c).toFixed(2) }));
    const validLines = statementMode
      ? statementLines!
      : lines.filter((line) => {
          if (D(line.collectedAmount).gt(0)) return true;
          const matched = selected.find((x) => x.id === line.consignmentId);
          return D(matched?.feeWithholdingCash ?? "0").gt(0);
        });
    if (validLines.length === 0) {
      notify.err("لا أسطر للتسوية — حدّد ما حُصِّل فعلاً");
      return;
    }
    if (isFeePayoutOnly) {
      if (!activeShift?.id) {
        notify.err("افتح وردية لصرف أجور المندوب من درج موثّق");
        return;
      }
      const okFee = await confirm({
        title: "تأكيد صرف أجور الشحنات المدفوعة مسبقاً",
        description: `لا نقدَ محصّلاً بيد المندوب في هذه الشحنات (${validLines.length} شحنة). سيتم صرف أجور المندوب المستحقة ${fmt(String(totals.payoutFees))} د.ع عن ${partyName} من درج الوردية #${activeShift.id}.`,
        confirmText: "صرف الأجور",
      });
      if (!okFee) return;
      const effectiveSettleBranchId =
        branchId > 0
          ? branchId
          : (partyRow as { branchId?: number | null } | undefined)?.branchId ??
            (activeShift as { branchId?: number | null } | null)?.branchId ??
            undefined;
      feeWinRef.current = preopenDocumentWindow();
      const feePayload = {
        partyId: Number(partyId),
        ...(effectiveSettleBranchId ? { branchId: Number(effectiveSettleBranchId) } : {}),
        shiftId: activeShift.id,
        consignmentIds: validLines.map((line) => line.consignmentId),
        clientRequestId: remitReqId,
      };
      setPendingFeePayout(feePayload);
      payPartyFees.mutate(feePayload);
      return;
    }
    if (hasCoexistingFeePayout && !activeShift?.id) {
      notify.err("افتح وردية لصرف فرق أجور المندوب المتبقي من درج موثّق");
      return;
    }
    const hasPositiveNet = D(totals.net).gt(0);
    if (hasPositiveNet && !settleTender.ready) {
      notify.err(settleTender.problem ?? "أكمل تأكيد وسيلة الدفع قبل الحفظ");
      return;
    }
    const cashDiff = D(cashLegTarget).minus(D(countedCash)).abs();
    const cashLegMatched =
      D(cashLegTarget).lte(0) ||
      (D(countedCash).gt(0) &&
        (D(countedCash).eq(D(cashLegTarget)) ||
          (allowCashRounding &&
            hasPositiveNet &&
            settleTender.mode === "CASH" &&
            cashDiff.lte(250))));
    if (!cashLegMatched) {
      notify.err(
        `النقد المعدود لا يطابق الصافي المتوقع. المعدود ${fmt(String(countedCash))} والمتوقع ${fmt(String(cashLegTarget))} د.ع`,
      );
      return;
    }
    const effectiveCounted =
      !hasPositiveNet || settleTender.mode !== "CASH"
        ? D(totals.net)
        : D(countedCash);
    const tenderFields = !hasPositiveNet
      ? {}
      : settleTender.mode === "SPLIT" && settleTender.payments?.length
        ? { payments: settleTender.payments }
        : settleTender.mode === "CARD"
          ? {
              paymentMethod: "CARD" as const,
              ...(settleTender.reference ? { reference: settleTender.reference } : {}),
              ...(settleTender.externalPaymentAttemptId != null
                ? { externalPaymentAttemptId: settleTender.externalPaymentAttemptId }
                : {}),
              ...(settleTender.externalPaymentDeviceId
                ? { externalPaymentDeviceId: settleTender.externalPaymentDeviceId }
                : {}),
            }
          : {};
    const useCashShift = !hasPositiveNet || settleTender.hasCashLeg || (statementMode && D(totals.payoutFees).gt(0) && payRemainingFeesFromShift);
    if (statementMode && D(totals.payoutFees).gt(0) && payRemainingFeesFromShift && !activeShift?.id) {
      notify.err("افتح وردية الاستقبال/الكاشير أولاً لصرف فرق أجور الكشف من درج مفتوح، أو اختر قيد الرصيد مستحقاً للشركة");
      return;
    }
    const ok = await confirm({
      variant: "danger",
      title: "تأكيد تسوية تحصيلات المندوب",
      description: [statementMode ? (appendToStatement ? `إكمال الكشف ${statementNumber} بدفعة جديدة` : `تسجيل أول دفعة للكشف ${statementNumber}`) : "توريد الشحنات المحددة",
        `عدد الفواتير المحددة: ${validLines.length}. تحصيل المندوب ${fmt(String(totals.collected))} − أجوره بالمقاصة ${fmt(String(totals.fees + totals.deductions))} = الصافي المسلم ${fmt(effectiveCounted.toFixed(2))} د.ع.`,
        ...(statementMode && D(totals.payoutFees).gt(0)
          ? [payRemainingFeesFromShift
              ? `المصروف نقداً فوراً من درج الوردية لجهة التوصيل: ${fmt(String(totals.payoutFees))} د.ع.`
              : `صافي مستحق يقيد لذمة جهة التوصيل بعد هذه الدفعة: ${fmt(String(totals.payoutFees))} د.ع.`]
          : []),
        ...(hasCoexistingFeePayout && activeShift?.id
          ? [`وسيُصرف فرق أجور المندوب المتبقي (${fmt(String(totals.payoutFees))} د.ع) بسند صرف مستقل من درج الوردية #${activeShift.id}.`]
          : []),
        ...validLines.map((line) => statementLineSummary(selected.find((c) => c.id === line.consignmentId)!, line.collectedAmount, statementDecisions[line.consignmentId])),
        "تبقى الشحنات غير المحددة خارج هذا التوريد."].join("\n"),
      confirmText: "تأكيد التسوية",
    });
    if (!ok) return;
    const resolvedMutationBranchId =
      branchId > 0
        ? branchId
        : (partyRow as { branchId?: number | null } | undefined)?.branchId ??
          (activeShift as { branchId?: number | null } | null)?.branchId ??
          undefined;
    if (statementMode) {
      const payloadDeductionsTotal =
        hasExplicitDeduction && parsedDeduction != null
          ? round2(parsedDeduction).toFixed(2)
          : undefined;
      const receiptLines: CompanyStatementLinePrintRow[] = validLines.map((line) => {
        const matched = selected.find((c) => c.id === line.consignmentId);
        const dec = statementDecisions[line.consignmentId];
        const effCod = matched
          ? statementEffectiveLineCollected(
              matched as CompanyStatementQueueCandidate,
              line.collectedAmount,
              dec,
            ).toFixed(2)
          : line.collectedAmount;
        const effFeeD = matched
          ? effectiveStatementLineShopFee(
              matched as CompanyStatementQueueCandidate,
              line.collectedAmount,
              dec,
              partyDefaultFee,
            )
          : D(0);
        return {
          reference: matched?.invoiceNumber ?? matched?.orderNumber ?? matched?.consignmentNumber ?? `#${line.consignmentId}`,
          customerName: matched?.customerName ?? matched?.recipientName ?? null,
          codAmount: effCod,
          feeAmount: effFeeD.gt(0) ? effFeeD.toFixed(2) : null,
          isFreeDelivery:
            Boolean((matched as { deliveryFree?: boolean | null } | undefined)?.deliveryFree) ||
            dec?.shortfallResponsibility === "SHIPPING_FEE_ON_SHOP" ||
            (effFeeD.gt(0) && D(effCod).isZero() && matched?.feeCollection !== "COUNTER"),
        };
      });
      stmtWinRef.current = {
        win: preopenDocumentWindow(),
        count: validLines.length,
        declaredDeductions: round2(effectiveStatementDeduction).toFixed(2),
        computedFees: feePreview.total.toFixed(2),
        payoutFees: round2(D(totals.payoutFees)).toFixed(2),
        lines: receiptLines,
      };
      const submitted = {
        partyId: Number(partyId),
        ...(resolvedMutationBranchId ? { branchId: Number(resolvedMutationBranchId) } : {}),
        ...(activeShift?.id && useCashShift ? { targetShiftId: activeShift.id } : {}),
        statementNumber: statementNumber.trim(),
        appendToStatement,
        statementDate: appendToStatement ? null : statementDate || null,
        ...(payloadDeductionsTotal !== undefined ? { deductionsTotal: payloadDeductionsTotal } : {}),
        ...(D(totals.payoutFees).gt(0) && payRemainingFeesFromShift
          ? { payRemainingFeesFromShift: true }
          : {}),
        notes: statementNotes.trim() || null,
        lines: validLines,
        countedCash: effectiveCounted.toFixed(2),
        ...tenderFields,
        clientRequestId: remitReqId,
      };
      setPendingStatement(submitted);
      companyStatement.mutate(submitted);
      return;
    }
    remitWinRef.current = preopenDocumentWindow();
    feeWinRef.current = null;
    if (hasCoexistingFeePayout && activeShift?.id) {
      queuedFeePayoutRef.current = {
        partyId: Number(partyId),
        ...(resolvedMutationBranchId ? { branchId: Number(resolvedMutationBranchId) } : {}),
        shiftId: activeShift.id,
        consignmentIds: validLines.map((line) => line.consignmentId),
        clientRequestId: `${remitReqId}:fee-payout`,
      };
    } else {
      queuedFeePayoutRef.current = null;
    }
    const submitted = {
      partyId: Number(partyId),
      ...(resolvedMutationBranchId ? { branchId: Number(resolvedMutationBranchId) } : {}),
      ...(activeShift?.id && useCashShift ? { targetShiftId: activeShift.id } : {}),
      lines: validLines,
      countedCash: effectiveCounted.toFixed(2),
      ...(allowCashRounding && hasPositiveNet && settleTender.hasCashLeg ? { allowCashRounding: true } : {}),
      ...tenderFields,
      clientRequestId: remitReqId,
    };
    setPendingRemittance(submitted);
    remit.mutate(submitted);
  };

  const displayedEligible = Array.from(new Map(displayedStatementRows.filter(isSettleable)
    .flatMap((row) => shipmentStatementCandidates(list.filter(isSettleable), row.id))
    .map((row) => [row.id, row])).values());
  const selectAll = () => {
    setClaimSnapshots((current) => ({ ...current, ...Object.fromEntries(displayedEligible
      .filter((c) => rows[c.id]?.outcome !== "COLLECTED")
      .map((c) => [c.id, statementClaimSnapshot(c)])) }));
    setRows((current) =>
      mergeDisplayedSelection(current, displayedEligible, (id) =>
        current[id]?.outcome === "COLLECTED"
          ? current[id]
          : { outcome: "COLLECTED" as const,
              collected: (statementMode ? remainingOf(list.find((c)=> c.id=== id)!) : remittableOf(list.find((c)=> c.id=== id)!)).toFixed(2),
            },
      ),
    );
    setStatementQueueIds((current) => Array.from(new Set([...current, ...displayedEligible.map((c) => c.id)])));

  };
  const clearDisplayed = () => {
    const visible = new Set(displayedEligible.map((c) => c.id));
    setRows((current) =>
      mergeDisplayedSelection(current, displayedEligible, () => ({ outcome: "NONE" as const, collected: "0",
      })) );
    setStatementQueueIds((current) => current.filter((id) => !visible.has(id)));
    setStatementDecisions((current) => Object.fromEntries(Object.entries(current).filter(([id]) => !visible.has(Number(id)))));
  };

  return (
    <div className="space-y-4">
      {/* ─── بطاقة التزامات الجهات والجهات المتأخرة ─── */}
      <DeliveryObligationsCard
        obligations={obligations}
        staleParties={staleParties}
        partyId={partyId}
        onSelectParty={switchParty}
      />

      {/* ─── تسوية الجهة المختارة ─── */}
      {(pendingStatement || pendingRemittance || pendingFeePayout) && <div role="alert" className="rounded border p-3 text-sm space-y-2">
        <p>نتيجة العملية غير مؤكدة. استعدها بإعادة إرسال الطلب الأصلي نفسه قبل إجراء تسوية أخرى.</p>
        <Button type="button" disabled={companyStatement.isPending || remit.isPending || payPartyFees.isPending} onClick={() => void submit()}>استعادة نتيجة التوريد</Button>
      </div>}
      <div className="rounded-xl border bg-card p-4">
        <label htmlFor="delivery-settle-party" className="mb-1.5 block text-sm font-bold">اختر جهة التوصيل</label>
        <div className="flex flex-wrap items-center gap-2">
          <AppSelect
            disabled={
              companyStatement.isPending ||
              remit.isPending ||
              ret.isPending ||
              payPartyFees.isPending
            }
            id="delivery-settle-party"
            className="w-auto min-w-64 max-w-md"
            value={partyId}
            onValueChange={switchParty}
          >
            <option value="">— اختر —</option>
            {(obligations.data ?? []).map((p) => (
              <option key={p.partyId} value={p.partyId}>{formatPartyObligationOptionLabel(p.name, p.partyType === "COMPANY" ? "شركة" : "مندوب", p)}</option>
            ))}
          </AppSelect>
          {partyId && partyName && (
            <>
              <DeliveryManifestButton partyId={Number(partyId)} partyName={partyName} />
              {partyRow && D(partyRow.feeDueTotal) .gt(0 ) && (
                <Button
                  size="sm"
                  variant="outline"
                  disabled={!canPayPartyFees || payPartyFees.isPending || !activeShift?.id}
                  title={!activeShift?.id ? "افتح وردية لصرف الأجور من درج موثَّق" : `صرف ${fmt(partyRow.feeDueTotal)} د.ع مستحقة`}
                  onClick={async () => {
                    const ok = await confirm({
                      title: "صرف كل الأجور المستحقة",
                      description: `صرف ${fmt(partyRow.feeDueTotal)} د.ع عن ${partyName} بسندٍ واحد من الوردية #${activeShift?.id}.`,
                      confirmText: "صرف",
                    });
                    if (!ok || !activeShift?.id) return;
                    feeWinRef.current = preopenDocumentWindow();
                    payPartyFees.mutate({ partyId: Number(partyId), shiftId: activeShift.id, clientRequestId: crypto.randomUUID() });
                  }}
                >
                  <Wallet aria-hidden className="size-3.5" />
                  صرف كل الأجور ({fmt(partyRow.feeDueTotal)} د.ع)
                </Button>
              )}
            </>
          )}
        </div>
      </div>

      {partyId && partyRow && D(partyRow.shortfallOwedAmount ?? 0).gt(0) && (
        <div className="rounded-lg border border-destructive/40 bg-destructive/10 px-3.5 py-2.5 text-xs font-bold text-destructive tabular-nums">
          {list.length === 0
            ? `عهدة طرود: 0 · عجز مستحق على الجهة: ${fmt(partyRow.shortfallOwedAmount)} د.ع`
            : `عجز سابق مستحق على الجهة: ${fmt(partyRow.shortfallOwedAmount)} د.ع`}
        </div>
      )}

      {partyId && partyRow && (D(partyRow.feeDueTotal).gt(0) || list.some((c) => (c.feeCollection === "SHOP" || c.feeCollection === "COUNTER") && D(c.deliveryFee).gt(0))) && (
        <div className="rounded-lg border border-primary/30 bg-primary/5 px-3 py-2.5 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="space-y-0.5">
              <p className="font-black text-foreground">
                أجور التوصيل المستحقة للمقاصة مع {partyName}
              </p>
              <p className="text-muted-foreground">
                الأجور التي تتحملها المكتبة أو المدفوعة مسبقا تستقطع تلقائيا من تحصيل الطرود المسلمة، أو تصرف بسند صرف مستقل عبر زر «صرف كل الأجور» أعلاه إذا لم يوجد تحصيل يغطيها.
              </p>
            </div>
            <div className="flex flex-wrap gap-2">
              {D(partyRow.feeDueTotal).gt(0) && (
                <span className="rounded border border-[var(--sem-warn)]/40 bg-[var(--sem-warn-bg)] px-2.5 py-1 font-bold text-[var(--sem-warn)]">
                  مستحق صرف/استقطاع الآن: <span dir="ltr" className="tabular-nums">{fmt(partyRow.feeDueTotal)}</span> د.ع
                </span>
              )}
              {(() => {
                const pendingShopTotal = list
                  .filter((c) => c.feeCollection === "SHOP" && c.parcelStatus !== "DELIVERED" && !c.feeSettledAt)
                  .reduce((s, c) => s.plus(D(c.deliveryFee || 0)), D(0));
                return pendingShopTotal.gt(0) ? (
                  <span className="rounded border bg-background px-2.5 py-1 font-bold text-muted-foreground">
                    أجور على المكتبة قيد التوصيل: <span dir="ltr" className="tabular-nums">{fmt(pendingShopTotal.toFixed(2))}</span> د.ع
                  </span>
                ) : null;
              })()}
            </div>
          </div>
        </div>
      )}

      {!partyId ? null : cons.isLoading ? (
        <div className="p-8 text-center text-muted-foreground">{ACTION_LABELS.loading}</div>
      ) : cons.isError && list.length === 0 ? (
        <div role="alert" className="rounded border p-4 text-sm">
          تعذر تحميل الإرساليات.{" "}
          <Button
            size="sm"
            variant="outline"
            onClick={() => void cons.refetch()}
          >
            إعادة المحاولة
          </Button>
        </div>
      ) : list.length === 0 ? (
        <EmptyState icon={Truck} title="لا التزامات مفتوحة" description="لا توجد مبالغ للتوريد أو أجور للدفع أو إرساليات قابلة للإرجاع لهذه الجهة." />
      ) : (
        <>
          <div className="space-y-4 xl:grid xl:grid-cols-[minmax(0,1fr)_400px] xl:items-start xl:gap-4 xl:space-y-0">
            <div className="min-w-0 space-y-3">
              {partyRow?.partyType === "COMPANY" && (
                <>
                  <CompanyStatementBox
                    required
                    partyId={partyId}
                    disabled={companyStatement.isPending || remit.isPending || pendingStatement != null || pendingRemittance != null}
                    statementNumber={statementNumber} onStatementNumberChange={setStatementNumber}
                    statementDate={statementDate} onStatementDateChange={setStatementDate}
                    deductions={statementDeductions} onDeductionsChange={setStatementDeductions}
                    computedFees={feePreview.total}
                    feeBreakdown={feePreview.breakdown}
                    needsExplicitFee={feeNeedsExplicit}
                    feeUncertain={feePreview.needsExplicit}
                    deductionInvalid={deductionInputInvalid}
                    payoutFees={totals.payoutFees}
                    notes={statementNotes} onNotesChange={setStatementNotes}
                    onSelectAll={selectAll}
                    onClearSelection={clearDisplayed}
                    displayedCount={displayedEligible.length}
                    selectionDisabled={listStillLoading || companyStatement.isPending || remit.isPending || pendingStatement != null || pendingRemittance != null}
                    lines={list.filter((c) => isSettleable(c)).map((c) => ({ consignmentId: c.id, consignmentNumber: c.consignmentNumber, remaining: (statementMode ? remainingOf(c) : remittableOf(c)).toFixed(2), selected: get(c).outcome === "COLLECTED", collected: get(c).outcome === "COLLECTED" ? (parseStatementAmount(get(c).collected)?.toFixed(2) ?? "0") : "0" }))}
                  />

                  <label className="flex items-start gap-2 text-sm">
                    <input type="checkbox" checked={appendToStatement} disabled={companyStatement.isPending || remit.isPending || pendingStatement != null || pendingRemittance != null}
                      onChange={(event) => setAppendToStatement(event.target.checked)} />
                    <span>إكمال كشف مسجّل سابقاً: أضف الشحنات المحددة إلى الكشف الأصلي كدفعة مستقلة.</span>
                  </label>

                  <CompanyStatementScanQueue
                    candidates={list.filter((candidate) => isSettleable(candidate)) as CompanyStatementQueueCandidate[]}
                    queuedIds={statementQueueIds}
                    collectedById={amountsMap}
                    claimSnapshots={claimSnapshots}
                    decisionsById={statementDecisions}
                    partyDefaultFee={partyDefaultFee}
                    disabled={
                      listStillLoading ||
                      companyStatement.isPending ||
                      pendingStatement != null ||
                      pendingRemittance != null
                    }
                    onQueue={(candidate, collected) => {
                      setClaimSnapshots((current) => ({ ...current, [candidate.id]: statementClaimSnapshot(candidate) }));
                      setStatementQueueIds((ids) => ids.includes(candidate.id) ? ids : [...ids, candidate.id]);
                      setRows((current) => ({ ...current, [candidate.id]: { outcome: "COLLECTED", collected } }));
                    }}
                    onRemove={(consignmentId) => {
                      const memberIds = shipmentStatementCandidates(list, consignmentId).map((row) => row.id);
                      setStatementQueueIds((ids) => ids.filter((id) => !memberIds.includes(id)));
                      setRows((current) => ({ ...current, ...Object.fromEntries(memberIds.map((id) => [id, { outcome: "NONE" as const, collected: "0" }])) }));
                      setStatementDecisions((current) => Object.fromEntries(Object.entries(current).filter(([key]) => !memberIds.includes(Number(key)))));
                    }}
                    onCollectedChange={(consignmentId, collected) => {
                      setRows((current) => ({ ...current, [consignmentId]: { outcome: "COLLECTED", collected } }));
                      setStatementDecisions((current) => ({ ...current, [consignmentId]: {} }));
                    }}
                    onDecisionChange={(consignmentId, decision) => setStatementDecisions((current) => ({ ...current, [consignmentId]: decision }))}
                  />

                  <CompanyStatementImport
                    key={partyId}
                    partyId={Number(partyId)}
                    candidates={list.filter(isSettleable)}
                    selectedIds={list
                      .filter((candidate) => get(candidate).outcome === "COLLECTED")
                      .map((candidate) => candidate.id)}
                    disabled={
                      listStillLoading ||
                      companyStatement.isPending ||
                      pendingStatement != null ||
                      pendingRemittance != null
                    }
                    onDeclaredFeeTotal={(declaredTotal) => setStatementDeductions(declaredTotal)}
                    onApply={(lines, meta) => {
                      const expanded = lines;
                      if (meta?.declaredFeeTotal != null) {
                        setStatementDeductions(meta.declaredFeeTotal);
                      }
                      setClaimSnapshots((current) => ({ ...current, ...Object.fromEntries(lines.flatMap((line) => {
                        const candidate = list.find((row) => row.id === line.consignmentId);
                        return candidate ? [[candidate.id, statementClaimSnapshot(candidate)]] : [];
                      })) }));
                      setRows((current) => ({
                        ...current,
                        ...Object.fromEntries(
                          expanded.map((line) => [
                            line.consignmentId,
                            {
                              outcome: "COLLECTED" as const,
                              collected: line.collectedAmount,
                            },
                          ]),
                        ),
                      }));
                      setStatementQueueIds((current) => Array.from(new Set([...current, ...expanded.map((line) => line.consignmentId)])));
                    }}
                  />
                </>
              )}

              <UnifiedSearchInput
                value={parcelFilter}
                onChange={setParcelFilter}
                placeholder="بحث بالاسم والهاتف والفاتورة والبوليصة…"
                aria-label="تصفية إرساليات التسوية"
              />
              <p className="text-xs text-muted-foreground">
                المعروض: {displayedStatementRows.length} من {list.length} · التحديد
                المحفوظ يشمل النتائج المخفية؛ راجعه قبل التأكيد.
              </p>
              {cons.isError && (
                <p role="alert" className="text-sm text-destructive">
                  تعذر تحميل قائمة الإرساليات كاملة. التحديد محفوظ؛ أعد المحاولة قبل
                  التسوية.{" "}
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => void cons.refetch()}
                  >
                    إعادة المحاولة
                  </Button>
                </p>
              )}
              <DeliveryConsignmentsTable
                list={displayedStatementRows}
                rows={rows}
                statementMode={statementMode}
                canReturn={canReturn}
                onOutcomeToggle={(id, current) => {
                  if (draftBusyRef.current) return;
                  const members = shipmentStatementCandidates(list.filter(isSettleable), id);
                  const memberIds = members.map((row) => row.id);
                  if (current !== "COLLECTED") setClaimSnapshots((snapshots) => ({ ...snapshots, ...Object.fromEntries(members.filter((member) => rows[member.id]?.outcome !== "COLLECTED").map((member) => [member.id, statementClaimSnapshot(member)])) }));
                  else setStatementDecisions((decisions) => Object.fromEntries(Object.entries(decisions).filter(([key]) => !memberIds.includes(Number(key)))));
                  if (statementMode) {
                    setStatementQueueIds((ids) => current === "COLLECTED"
                      ? ids.filter((queuedId) => !memberIds.includes(queuedId))
                      : Array.from(new Set([...ids, ...memberIds])));
                  }
                  setRows((r) => ({
                    ...r,
                    ...Object.fromEntries(members.filter((member) => current === "COLLECTED" || r[member.id]?.outcome !== "COLLECTED").map((member) => [member.id, {
                      outcome: current === "COLLECTED" ? "NONE" : "COLLECTED",
                      collected: current === "COLLECTED" ? "0" : (statementMode ? remainingOf(member) : remittableOf(member)).toFixed(2),
                    }] as const)),
                  }));
                }}
                onCollectedChange={(id, value) => {
                  if (draftBusyRef.current) return;
                  setRows((r) => ({ ...r, [id]: { outcome: "COLLECTED", collected: value } }));
                }}
                onReturn={setReturnTarget}
                onOpenTimeline={setDrawerId}
              />
            </div>

            <div className="space-y-3 xl:sticky xl:top-3">
              <div
                data-testid="settlement-money-destination-banner"
                className="flex items-center justify-between rounded-xl border border-primary/25 bg-primary/5 px-3.5 py-2.5 text-xs"
              >
                <span className="inline-flex items-center gap-1.5 font-bold text-muted-foreground">
                  <Wallet aria-hidden className="size-3.5 text-primary" />
                  وجهة قيد التوريد
                </span>
                <span className="font-extrabold text-foreground">
                  {moneyDestinationLabel}
                </span>
              </div>

              {totals.selectedCount > 0 && (
                <div className="rounded-xl border border-primary/30 bg-card p-3.5 space-y-2.5">
                  <div className="text-xs font-bold tabular-nums">
                    تحصيل المندوب {fmt(String(totals.collected))} − أجوره المستحقة بالمقاصة{" "}
                    {fmt(String(totals.fees + totals.deductions))} = الصافي المسلم{" "}
                    <span className="text-[var(--sem-pos)] font-extrabold">
                      {fmt(String(totals.net))} د.ع
                    </span>
                    {totals.payoutFees > 0 && (
                      <span className="ms-1 text-[var(--sem-warn)]">
                        · صافي مستحق للجهة {fmt(String(totals.payoutFees))} د.ع
                      </span>
                    )}
                  </div>
                  {statementMode && totals.payoutFees > 0 && (
                    <div role="radiogroup" aria-label="معالجة الرصيد المستحق لشركة التوصيل" className="space-y-1.5 rounded-lg border border-[var(--sem-warn)]/40 bg-background p-2.5 text-xs">
                      <label className="flex items-start gap-2 cursor-pointer">
                        <input
                          type="radio"
                          name="settle-tab-fee-payout-mode"
                          checked={!payRemainingFeesFromShift}
                          disabled={draftBusyRef.current}
                          onChange={() => setPayRemainingFeesFromShift(false)}
                          className="mt-0.5"
                        />
                        <span>
                          <strong className="block text-foreground">قيد الرصيد مستحقاً لشركة التوصيل</strong>
                          <span className="text-muted-foreground">يُقيَّد مبلغ {fmt(String(totals.payoutFees))} د.ع لذمة الشركة دون سحب نقد من الدرج الآن.</span>
                        </span>
                      </label>
                      <label className="flex items-start gap-2 cursor-pointer">
                        <input
                          type="radio"
                          name="settle-tab-fee-payout-mode"
                          checked={payRemainingFeesFromShift}
                          disabled={draftBusyRef.current}
                          onChange={() => setPayRemainingFeesFromShift(true)}
                          className="mt-0.5"
                        />
                        <span>
                          <strong className="block text-foreground">صرف الفرق فوراً من درج الوردية المفتوحة</strong>
                          <span className="text-muted-foreground">يُصرف مبلغ {fmt(String(totals.payoutFees))} د.ع نقداً من درج الوردية وتُغلق أجور الكشف بالكامل.</span>
                        </span>
                      </label>
                    </div>
                  )}
                  {D(totals.net).gt(0) && branchId != null && branchId > 0 && (
                    <DeliveryInboundTenderPicker
                      branchId={branchId}
                      sessionKey={`settle-tab:${partyId}:${remitReqId}`}
                      due={D(totals.net).toFixed(2)}
                      disabled={draftBusyRef.current}
                      value={settleTender}
                      onChange={setSettleTender}
                    />
                  )}
                  {settleTender.mode === "CASH" && D(totals.net).gt(0) && !statementMode && (
                    <label className="flex items-center gap-2 text-xs text-muted-foreground">
                      <input
                        type="checkbox"
                        checked={allowCashRounding}
                        disabled={draftBusyRef.current}
                        onChange={(e) => setAllowCashRounding(e.target.checked)}
                      />
                      <span>السماح بتقريب فكة الدينار النقدية (حتى 250 د.ع)</span>
                    </label>
                  )}
                </div>
              )}

              <DeliverySettleSummaryCard
                totals={totals}
                countedCash={countedCash}
                countedBreakdown={countedBreakdown}
                onCountedChange={(c, total) => { if (draftBusyRef.current) return; setCountedBreakdown(c); setCountedCash(D(total).toNumber()); }}
                cashLegTarget={cashLegTarget}
                allowCashRounding={allowCashRounding && settleTender.mode === "CASH" && !statementMode}
                onMatchExactNet={() => { if (draftBusyRef.current) return; setCountedBreakdown({}); setCountedCash(cashLegTarget); }}
                canRemit={statementMode ? canRecordStatement : (totals.payoutFees > 0 ? (totals.collected === 0 ? canPayPartyFees : canRemit && canPayPartyFees) : canRemit)}
                submitBlockedReason={statementBlockedReason}
                isPending={remit.isPending || companyStatement.isPending || payPartyFees.isPending || pendingStatement != null || pendingRemittance != null || pendingFeePayout != null}
                listStillLoading={listStillLoading}
                statementMode={statementMode}
                statementNumber={statementNumber}
                onSubmit={submit}
              />
              {statementMode && feePreview.perShipmentInsufficient && !feePreview.batchInsufficient && (
                <p className="text-xs font-medium text-muted-foreground">
                  ملاحظة: أُجريت مقاصة أجور الشحنات المجانية/الجزئية عبر مجموع حصيلة الدفعة.
                </p>
              )}
            </div>
          </div>

          <DeliveryRemittanceHistoryCard
            partyName={partyName}
            remittances={remittances}
          />
        </>
      )}

      <ReturnConsignmentDialog
        target={returnTarget}
        pending={ret.isPending}
        onClose={() => setReturnTarget(null)}
        onConfirm={({
          consignmentId,
          refundShiftId,
          cashBucket,
          returnReason,
          workOrderDisposition,
          onlineOrderDisposition,
          courierReturnTripFee,
        }) => {
          const row = list.find((c) => Number(c.id) === Number(consignmentId));
          retWinRef.current = { win: preopenDocumentWindow(), row, consignmentId };
          ret.mutate({
            consignmentId,
            clientRequestId: crypto.randomUUID(),
            refundShiftId,
            ...(cashBucket ? { cashBucket } : {}),
            ...(returnReason ? { returnReason } : {}),
            ...(workOrderDisposition ? { workOrderDisposition } : {}),
            ...(onlineOrderDisposition ? { onlineOrderDisposition } : {}),
            ...(courierReturnTripFee ? { courierReturnTripFee } : {}),
          });
        }}
      />

      <ConsignmentTimelineDrawer consignmentId={drawerId} onClose={() => setDrawerId(null)} />
    </div>
  );
}
