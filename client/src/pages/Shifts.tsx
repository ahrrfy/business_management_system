import { FilterField, ListToolbar, RowActions } from "@/components/list";
import { treasuryOperationAllowed } from "@/lib/treasuryOperationAccess";
import { AppSelect } from "@/components/ui/AppSelect";
import {
  ScopedBranchSelect,
  canUserCrossBranches,
  resolveScopedBranchFilter,
  resolveScopedBranchLabel,
} from "@/components/form/ScopedBranchSelect";
import { DataTable } from "@/components/data-table/DataTable";
import { Card, CardContent, CardHeader } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { ShiftPendingFundingBanners } from "@/components/shifts/ShiftFundingDecisionDialogs";
import {
  LongOpenShiftsBanner,
  ShiftRowLifecycleBadges,
} from "@/components/shifts/ShiftCarryoverBadges";
import { type RecountShiftTarget } from "@/components/shifts/ShiftRecountDialog";
import { CardTerminalReconciliationBanner } from "@/components/treasury/CardTerminalReconciliationBanner";
import { ShiftsModalsCluster } from "@/components/shifts/ShiftsModalsCluster";
import {
  adaptShiftCashReconciliation,
  FinancialCellProvenanceHover,
} from "@/components/financial";
import { useClipboard } from "@/hooks/useClipboard";
import { formatZReportAsText } from "@/lib/copy/formatters";
import { fmtBaghdadDateTime } from "@/lib/date";
import { D, fmt, formatIqd } from "@/lib/money";
import { notify, notifyPrintFailure } from "@/lib/notify";
import { releaseReservedPrintWindow, reservePrintWindow } from "@/lib/printing/brand";
import { printCashDropReceipt } from "@/lib/printing/cashierLifecycleReceipts";
import { printShiftClose } from "@/lib/printing/print";
import { printVisibleShiftsReport } from "@/components/shifts/printVisibleShifts";
import { fetchAllPaged } from "@/lib/fetchAllRows";
import { keepPreviousData } from "@tanstack/react-query";
import { trpc, type RouterOutputs } from "@/lib/trpc";
import { useDebouncedValue } from "@/hooks/useDebouncedValue";
import { CircleDollarSign, Copy, Lock, Printer, Receipt, RotateCcw } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useSearch } from "wouter";
import { moduleAccessAllowed } from "@shared/permissions";
import { toBaghdadParts } from "@shared/shiftCarryover";
import { SHIFT_STATION_TYPE_LABELS, SHIFT_STATUS_LABELS } from "@shared/terms";

/* ═══════════ سجلّ الورديات + إعادة طباعة Z-report ═══════════ */

const PAGE = 50;
const STATUS_LABEL: Record<string, string> = SHIFT_STATUS_LABELS;
const STATUS_CLS: Record<string, string> = { OPEN: "badge-status-pending", CLOSED: "badge-status-active" };
const SHIFT_TYPE_LABEL: Record<string, string> = SHIFT_STATION_TYPE_LABELS;
const fmtDT = (d: string | number | Date | null | undefined) => fmtBaghdadDateTime(d);
type Row = RouterOutputs["shifts"]["list"]["rows"][number];

const BLIND_COUNT_REDACTED_LABEL = "محجوب للجرد الأعمى";

function isBlindCountProtectedRow(row: Row): boolean {
  return (row as Row & { blindCountProtected?: boolean }).blindCountProtected === true;
}

import { buildShiftCloseBreakdownProps } from "@/lib/printing/shiftRaster";

export default function Shifts() {
  const searchStr = useSearch();
  const initialStatus = useMemo<"" | "OPEN" | "CLOSED">(() => {
    try {
      const sp = new URLSearchParams(searchStr);
      const s = sp.get("status")?.toUpperCase();
      if (s === "OPEN" || s === "CLOSED") return s;
      if (s === "ALL") return "";
      const sid = Number(sp.get("shiftId"));
      if (Number.isInteger(sid) && sid > 0) return "";
    } catch {}
    return "OPEN";
  }, [searchStr]);
  const initialUrlParams = useMemo(() => {
    try {
      const sp = new URLSearchParams(searchStr);
      const b = Number(sp.get("branch"));
      const sid = Number(sp.get("shiftId"));
      const validShiftId = Number.isInteger(sid) && sid > 0 ? sid : null;
      return {
        branch: (Number.isInteger(b) && b > 0 ? b : "") as number | "",
        from: sp.get("from")?.trim() ?? "",
        to: sp.get("to")?.trim() ?? "",
        q: sp.get("q")?.trim() || (validShiftId ? String(validShiftId) : ""),
        shiftId: validShiftId,
      };
    } catch {
      return { branch: "" as const, from: "", to: "", q: "", shiftId: null as number | null };
    }
  }, [searchStr]);

  const [query, setQuery] = useState(initialUrlParams.q);
  const debouncedQuery = useDebouncedValue(query.trim(), 250);
  const [branchId, setBranchId] = useState<number | "">(initialUrlParams.branch);
  const [status, setStatus] = useState<"" | "OPEN" | "CLOSED">(initialStatus);
  const [shiftType, setShiftType] = useState<
    "" | "RETAIL" | "RECEPTION" | "PRINT_SERVICES"
  >("");
  const [varianceState, setVarianceState] = useState<
    "" | "WITH_VARIANCE" | "MATCHED" | "UNRECONCILED"
  >("");
  // فلتر الفترة خادمي (openedAt) — أسماء dateFrom/dateTo لتفادي تصادم from/to الترقيم أدناه.
  const [dateFrom, setDateFrom] = useState(initialUrlParams.from);
  const [dateTo, setDateTo] = useState(initialUrlParams.to);
  const [page, setPage] = useState(0);

  useEffect(() => {
    try {
      const sp = new URLSearchParams(searchStr);
      const s = sp.get("status")?.toUpperCase();
      if (s === "OPEN" || s === "CLOSED") {
        setStatus(s);
      } else if (s === "ALL") {
        setStatus("");
      }
      if (sp.has("branch")) {
        const b = Number(sp.get("branch"));
        setBranchId(Number.isInteger(b) && b > 0 ? b : "");
      }
      if (sp.has("from")) setDateFrom(sp.get("from")?.trim() ?? "");
      if (sp.has("to")) setDateTo(sp.get("to")?.trim() ?? "");
      if (sp.has("q")) setQuery(sp.get("q")?.trim() ?? "");
      if (sp.has("shiftId")) {
        const sid = Number(sp.get("shiftId"));
        if (Number.isInteger(sid) && sid > 0) {
          setQuery(String(sid));
          setPage(0);
          if (!sp.has("status")) setStatus("");
          if (sp.get("view") === "invoices") setInvoicesShiftId(sid);
        }
      }
    } catch {}
  }, [searchStr]);
  const [printing, setPrinting] = useState<number | null>(null);
  const [copying, setCopying] = useState<number | null>(null);
  const [closingShiftId, setClosingShiftId] = useState<number | null>(null);
  const [surplusShiftTarget, setSurplusShiftTarget] = useState<{ id: number; variance: string } | null>(null);
  const [recountTarget, setRecountTarget] = useState<RecountShiftTarget | null>(null);
  const [closeCounted, setCloseCounted] = useState("");
  const [legacyEvidenceNote, setLegacyEvidenceNote] = useState("");
  const [legacySourceReceiptId, setLegacySourceReceiptId] = useState("");
  const [legacyConfirmedZero, setLegacyConfirmedZero] = useState(false);
  const [legacyClientRequestId, setLegacyClientRequestId] = useState("");
  const [fundingShiftId, setFundingShiftId] = useState<number | null>(null);
  const [fundingAmount, setFundingAmount] = useState("");
  const [fundingNote, setFundingNote] = useState("");
  const [fundingSourceReceiptId, setFundingSourceReceiptId] = useState("TREASURY");
  const [fundingClientRequestId, setFundingClientRequestId] = useState("");
  const [fundingSourceCursor, setFundingSourceCursor] = useState<number | null>(null);
  const [fundingSourceCursorHistory, setFundingSourceCursorHistory] = useState<Array<number | null>>([]);
  const [rejectFundingId, setRejectFundingId] = useState<number | null>(null);
  const [fundingRejectionReason, setFundingRejectionReason] = useState("");
  const [cancelFundingId, setCancelFundingId] = useState<number | null>(null);
  const [fundingCancellationReason, setFundingCancellationReason] = useState("");
  // فواتير الوردية — لتحقيق فروقات النقد (فتح قائمة مضمَّنة بدل الانتقال لشاشة مبيعات منفصلة).
  const [invoicesShiftId, setInvoicesShiftId] = useState<number | null>(null);
  const { copy } = useClipboard({ successMessage: "نُسِخ تقرير Z" });

  const utils = trpc.useUtils();
  const me = trpc.auth.me.useQuery();
  // إدارة أي وردية مفتوحة عن بُعد (كاشير نسي إغلاقها) — بنفس صلاحيات closeShift الخادمية
  // (admin أي فرع، manager فرعه فقط)؛ الكاشير لا يرى الزرّ أصلاً (والخادم يرفضه لو حاول).
  const canCloseShift = treasuryOperationAllowed(me.data, "shifts.close", me.data?.role === "admin" || me.data?.role === "manager" || Boolean(me.data?.isOwner));
  const canRecountShift = treasuryOperationAllowed(me.data, "shifts.recountClosed", me.data?.role === "admin" || me.data?.role === "manager" || Boolean(me.data?.isOwner));
  const todayBaghdadYmd = useMemo(() => toBaghdadParts(new Date())?.ymd ?? new Date().toISOString().slice(0, 10), []);
  const branches = trpc.branches.list.useQuery();
  const effectiveBranchId = resolveScopedBranchFilter(me.data, branchId);
  const list = trpc.shifts.list.useQuery({
    branchId: effectiveBranchId,
    status: status || undefined,
    shiftType: shiftType || undefined,
    varianceState: varianceState || undefined,
    q: debouncedQuery || undefined,
    from: dateFrom || undefined,
    to: dateTo || undefined,
    limit: PAGE,
    offset: page * PAGE,
  }, {
    enabled: treasuryOperationAllowed(me.data, "shifts.list", true),
    placeholderData: keepPreviousData,
  });
  const fundingRequestsQ = trpc.shifts.fundingRequests.useQuery();
  const todayUtcYmd = useMemo(() => new Date().toISOString().slice(0, 10), []);
  const cardSummaryFrom = dateFrom || todayUtcYmd;
  const cardSummaryTo = dateTo || dateFrom || todayUtcYmd;
  const userRole = me.data?.role ?? "";
  const overrideMap =
    (me.data as { permissionsOverride?: Record<string, "NONE" | "READ" | "FULL"> | null } | undefined)
      ?.permissionsOverride ?? null;
  const canViewCardTerminalSummary =
    me.data != null &&
    treasuryOperationAllowed(
      me.data,
      "reports.treasurySummary",
      userRole === "admin" ||
        Boolean(me.data?.isOwner) ||
        moduleAccessAllowed(userRole, overrideMap, "reports", "READ", ["manager", "accountant", "auditor"]),
    );
  const cardSummaryQ = trpc.reports?.treasurySummary?.useQuery?.(
    {
      from: cardSummaryFrom,
      to: cardSummaryTo,
      branchId: effectiveBranchId,
    },
    { staleTime: 60_000, enabled: canViewCardTerminalSummary },
  ) ?? { data: undefined };
  const cardRecon = canViewCardTerminalSummary ? cardSummaryQ.data?.cardReconciliation : undefined;

  const rows = list.data?.rows ?? [];
  const total = list.data?.total ?? 0;

  const branchName = useMemo(() => {
    const m = new Map((branches.data ?? []).map((b) => [Number(b.id), b.name]));
    return (id: number | null | undefined) =>
      id != null ? (m.get(Number(id)) ?? `#${id}`) : "—";
  }, [branches.data]);

  const setFilter = <T,>(fn: (v: T) => void, v: T) => {
    fn(v);
    setPage(0);
  };

  // الفرق: موجب = فائض (أخضر)، سالب = عجز (أحمر)، صفر/غير محسوب = محايد.
  const varianceCls = (v: string | null) => {
    if (v == null) return "text-muted-foreground";
    const d = D(v);
    if (d.gt(0)) return "text-money-positive";
    if (d.lt(0)) return "text-money-negative";
    return "text-foreground";
  };

  // فواتير الوردية — قائمة مضمَّنة (بدل التنقّل لشاشة المبيعات) لتحقيق فروقات النقد سطراً بسطر.
  const invoicesShiftQ = trpc.sales.list.useQuery(
    { shiftId: invoicesShiftId ?? 0, limit: 200 },
    { enabled: invoicesShiftId != null },
  );
  const invoicesShiftRow = rows.find((r) => r.id === invoicesShiftId) ?? null;

  // إغلاق وردية عن بُعد (نسيها كاشيرها مفتوحة) — نفس منطق نوافذ POS/الاستقبال/الطباعة:
  // المتوقع = الافتتاحي + نقد وارد − نقد صادر، ولا يُقبل إغلاقٌ بفرق (نفس حوكمة closeShift الخادمية).
  const closingRow = rows.find((r) => r.id === closingShiftId) ?? null;
  const closeReportQ = trpc.shifts.report.useQuery(
    { shiftId: closingShiftId ?? 0 },
    { enabled: closingShiftId != null },
  );
  const [blindClosePreview, setBlindClosePreview] = useState<{
    shiftId: number;
    expectedCash: string;
    variance: string;
  } | null>(null);
  const activeBlindPreview =
    blindClosePreview != null && blindClosePreview.shiftId === closingShiftId
      ? blindClosePreview
      : null;
  const closeBlindMode =
    activeBlindPreview == null &&
    Boolean(
      closeReportQ.data?.blindMode ||
        closeReportQ.data?.blindCountProtected ||
        (closeReportQ.data != null && closeReportQ.data.expectedCash == null),
    );
  const closeExpected =
    activeBlindPreview != null
      ? D(activeBlindPreview.expectedCash)
      : !closeBlindMode && closeReportQ.data?.expectedCash != null
        ? D(closeReportQ.data.expectedCash)
        : null;
  const closeDiff =
    closeExpected != null && closeCounted
      ? D(closeCounted).minus(closeExpected)
      : null;
  const closeHasVariance = closeDiff != null && closeDiff.abs().gt("0.005");
  const isLegacyNegative = !closeBlindMode && (closeExpected?.lt(0) ?? false);
  const isOwner = me.data?.isOwner === true;
  const fundingSourcesQ = trpc.shifts.fundingSources.useQuery(
    {
      targetShiftId: fundingShiftId ?? 0,
      cursorReceiptId: fundingSourceCursor,
    },
    { enabled: isOwner && fundingShiftId != null },
  );
  const fundingOutgoingQ = trpc.shifts.fundingOutgoing.useQuery(undefined, {
    enabled: isOwner,
  });
  const closeReconciliation = closeBlindMode
    ? null
    : adaptShiftCashReconciliation(closeReportQ.data, {
        countedCash: closeCounted || null,
        variance: closeDiff?.toFixed(2) ?? null,
        isMatched: closeDiff == null ? null : !closeHasVariance,
      });

  const closingSnapRef = useRef<{ shiftId: number; row: Row | null; report: RouterOutputs["shifts"]["report"] | undefined; counted: string } | null>(null);
  const pendingBlindSubmitRef = useRef<{
    shiftId: number;
    countedCash: string;
    countedBreakdown?: Record<string, number>;
    outboxReadErrorOverride?: { reason: string; errorMessage?: string; unreadableCount?: number };
  } | null>(null);
  const closeShiftM = trpc.shifts.close.useMutation({
    onSuccess: async (result) => {
      if ("previewOnly" in result) {
        const pending = pendingBlindSubmitRef.current;
        pendingBlindSubmitRef.current = null;
        const previewVariance = D(result.variance ?? "0");
        if (previewVariance.abs().lte("0.005") && pending) {
          closeShiftM.mutate({
            shiftId: pending.shiftId,
            countedCash: pending.countedCash,
            countedBreakdown: pending.countedBreakdown,
            outboxReadErrorOverride: pending.outboxReadErrorOverride,
          });
          return;
        }
        releaseReservedPrintWindow();
        setBlindClosePreview({
          shiftId: pending?.shiftId ?? closingShiftId ?? 0,
          expectedCash: String(result.expectedCash ?? "0"),
          variance: String(result.variance ?? "0"),
        });
        notify.info(
          `تم كشف فرق نقدي (${formatIqd(previewVariance.abs().toFixed(2))}) — اختر سبب الفرق وأكمل موافقة المدير ثم أعد الإغلاق`,
        );
        return;
      }
      const snap = closingSnapRef.current; closingSnapRef.current = null;
      const sId = "shiftId" in result && typeof result.shiftId === "number" ? result.shiftId : (snap?.shiftId ?? 0);
      const row = snap?.row;
      if (sId > 0) {
        const freshRep =
          (await utils.shifts.report.fetch({ shiftId: sId }).catch(() => null)) ??
          snap?.report;
        const rep = freshRep;
        void printShiftClose({
          shiftId: sId, openedAt: row?.openedAt ?? rep?.shift?.openedAt ?? null, closedAt: new Date(),
          cashierName: row?.userName ?? me.data?.name ?? `#${sId}`, branchName: branchName(row?.branchId),
          departmentName: row?.shiftType ? SHIFT_TYPE_LABEL[row.shiftType] ?? row.shiftType : undefined,
          openingBalance: "openingBalance" in result && result.openingBalance != null ? String(result.openingBalance) : String(row?.openingBalance ?? rep?.shift?.openingBalance ?? "0"),
          invoiceCount: rep?.invoiceCount ?? 0, salesTotal: rep?.salesTotal ?? "0", discountsTotal: rep?.discountTotal ?? "0", returnsTotal: rep?.returnsTotal ?? "0", heldDepositsCount: rep?.heldDepositsCount ?? 0, heldDepositsTotal: rep?.heldDepositsTotal ?? "0",
          payments: (rep?.payments ?? []).map((p) => ({ method: p.method, direction: p.direction as "IN" | "OUT", count: Number(p.count), total: p.total })),
          expectedCash: "expectedCash" in result && result.expectedCash != null ? String(result.expectedCash) : (rep?.expectedCash ?? "0"),
          countedCash: "countedCash" in result && result.countedCash != null ? String(result.countedCash) : (snap?.counted ?? "0"),
          variance: "variance" in result && result.variance != null ? String(result.variance) : "0",
          ...buildShiftCloseBreakdownProps(rep),
          treasuryReturn: !("legacyNegativeRemediation" in result) && result.treasuryReturn ? { amount: result.countedCash, referenceNumber: result.treasuryReturn.handoverNumber } : null,
        }).catch(notifyPrintFailure).finally(() => releaseReservedPrintWindow());
      } else { releaseReservedPrintWindow(); }
      notify.ok(
        "legacyNegativeRemediation" in result
          ? "مُوّلت الوردية من الخزنة بالقيمة الدقيقة، وصُفّرت وأُغلقت"
          : result.treasuryReturn
            ? `أُغلقت الوردية ورُحّل ${formatIqd(result.countedCash)} إلى الخزينة تلقائياً`
            : "أُغلقت الوردية",
        result.treasuryReturn ? `سند الترحيل ${result.treasuryReturn.handoverNumber}` : undefined,
      );
      setClosingShiftId(null);
      setBlindClosePreview(null);
      setCloseCounted("");
      setLegacyEvidenceNote("");
      setLegacySourceReceiptId("");
      setLegacyConfirmedZero(false);
      setLegacyClientRequestId("");
      await utils.shifts.list.invalidate();
    },
    onError: (e) => { closingSnapRef.current = null; releaseReservedPrintWindow(); notify.errBig(e); },
  });

  const fundingRow = rows.find((r) => r.id === fundingShiftId) ?? null;
  const fundingSources = fundingSourcesQ.data?.items ?? [];
  const fundingReportQ = trpc.shifts.report.useQuery(
    { shiftId: fundingShiftId ?? 0 },
    { enabled: fundingShiftId != null },
  );
  const fundingBlindHidden = Boolean(
    fundingReportQ.data?.blindMode ||
      fundingReportQ.data?.blindCountProtected ||
      fundingReportQ.data?.expectedCash == null,
  );
  const fundingExpected =
    !fundingBlindHidden && fundingReportQ.data?.expectedCash != null
      ? D(fundingReportQ.data.expectedCash)
      : null;
  const requestFundingM = trpc.shifts.requestFunding.useMutation({
    onSuccess: async () => {
      notify.ok("أُنشئ طلب العهدة؛ لن تتحرك الخزنة حتى يؤكد صاحب الوردية الاستلام");
      setFundingShiftId(null);
      setFundingAmount("");
      setFundingNote("");
      setFundingSourceReceiptId("");
      setFundingClientRequestId("");
      setFundingSourceCursor(null);
      setFundingSourceCursorHistory([]);
      await Promise.all([
        fundingRequestsQ.refetch(),
        utils.shifts.fundingSources.invalidate(),
        fundingOutgoingQ.refetch(),
      ]);
    },
    onError: (error) => notify.errBig(error),
  });
  const respondFundingM = trpc.shifts.respondFunding.useMutation({
    onSuccess: async (result) => {
      if (result.status === "COMPLETED") {
        const bId = "branchId" in result && typeof result.branchId === "number" ? result.branchId : rows.find((r) => r.id === result.shiftId)?.branchId;
        void printCashDropReceipt({ dropNumber: result.referenceNumber, shiftId: result.shiftId, amount: result.amount, destinationLabel: "تمويل مستلم في عهدة الدرج", branchName: bId != null ? branchName(bId) : undefined, cashierName: me.data?.name, reason: `سند استلام تمويل عهدة — ${result.evidenceNote}` }).catch(notifyPrintFailure).finally(() => releaseReservedPrintWindow());
      } else { releaseReservedPrintWindow(); }
      notify.ok(
        result.status === "COMPLETED"
          ? `ثُبّت استلام ${fmt(result.amount)} د.ع في الوردية #${result.shiftId}`
          : "رُفض طلب العهدة بلا أي أثر نقدي",
      );
      setRejectFundingId(null);
      setFundingRejectionReason("");
      await Promise.all([
        fundingRequestsQ.refetch(),
        utils.shifts.list.invalidate(),
      ]);
    },
    onError: (error) => { releaseReservedPrintWindow(); notify.errBig(error); },
  });
  const cancelFundingM = trpc.shifts.cancelFunding.useMutation({
    onSuccess: async () => {
      notify.ok("أُلغي طلب العهدة بلا أثر نقدي وأصبح سحب المصدر متاحاً من جديد");
      setCancelFundingId(null);
      setFundingCancellationReason("");
      await Promise.all([
        fundingOutgoingQ.refetch(),
        utils.shifts.fundingSources.invalidate(),
        fundingRequestsQ.refetch(),
      ]);
    },
    onError: (error) => notify.errBig(error),
  });

  function openFundingDialog(shiftId: number) {
    setFundingAmount("");
    setFundingNote("");
    setFundingSourceReceiptId("TREASURY");
    setFundingSourceCursor(null);
    setFundingSourceCursorHistory([]);
    setFundingClientRequestId(
      globalThis.crypto?.randomUUID?.() ??
        `shift-funding-${shiftId}-${Date.now()}-${Math.random().toString(16).slice(2)}`,
    );
    setFundingShiftId(shiftId);
  }

  function openCloseDialog(shiftId: number) {
    setCloseCounted("");
    setLegacyEvidenceNote("");
    setLegacySourceReceiptId("");
    setLegacyConfirmedZero(false);
    setLegacyClientRequestId(
      globalThis.crypto?.randomUUID?.() ??
        `legacy-${shiftId}-${Date.now()}-${Math.random().toString(16).slice(2)}`,
    );
    setClosingShiftId(shiftId);
  }

  async function reprintZ(shiftId: number) {
    reservePrintWindow();
    setPrinting(shiftId);
    try {
      const rep = await utils.shifts.report.fetch({ shiftId });
      if (!rep) {
        notify.err("تعذّر جلب تقرير الوردية");
        return;
      }
      const sh = rep.shift as {
        openingBalance: string;
        expectedCash: string | null;
        countedCash: string | null;
        variance: string | null;
        status: string;
        openedAt: string | Date;
        closedAt: string | Date | null;
      };
      const open = sh.status === "OPEN";
      // اسم الكاشير واسم الفرع من صف الوردية المعروض
      const row = rows.find((r) => r.id === shiftId);
      const cashierName = row?.userName ?? `#${shiftId}`;
      const bName = branchName(row?.branchId);

      const payments = (rep.payments ?? []).map((p) => ({
        method: p.method,
        direction: p.direction as "IN" | "OUT",
        count: Number(p.count),
        total: p.total,
      }));

      if (open) {
        notify.err("الوردية لا تزال مفتوحة — كشف الإغلاق يُطبع بعد العدّ والإغلاق الفعلي فقط حفاظاً على الجرد الأعمى");
        return;
      }
      await printShiftClose({
        shiftId,
        openedAt: sh.openedAt,
        closedAt: sh.closedAt ? new Date(sh.closedAt) : new Date(),
        cashierName,
        branchName: bName,
        openingBalance: sh.openingBalance,
        invoiceCount: rep.invoiceCount,
        salesTotal: rep.salesTotal, discountsTotal: rep.discountTotal ?? "0", returnsTotal: rep.returnsTotal ?? "0", heldDepositsCount: rep.heldDepositsCount ?? 0, heldDepositsTotal: rep.heldDepositsTotal ?? "0",
        payments,
        expectedCash: sh.expectedCash ?? "0",
        countedCash: sh.countedCash ?? "0",
        variance: sh.variance ?? "0",
        ...buildShiftCloseBreakdownProps(rep),
      });
    } catch (e) {
      notify.err(e);
    } finally {
      releaseReservedPrintWindow();
      setPrinting(null);
    }
  }

  // نَسخ مُلَخَّص Z نَصّياً (للَصق في واتساب/مُلاحَظة الإدارة) — يَجلب نَفس تَقرير الطباعة ويُمَرِّرُه إلى formatZReportAsText.
  async function copyZ(shiftId: number) {
    setCopying(shiftId);
    try {
      const rep = await utils.shifts.report.fetch({ shiftId });
      if (!rep) {
        notify.err("تعذّر جلب تقرير الوردية");
        return;
      }
      const sh = rep.shift as {
        status?: string;
        openingBalance: string;
        expectedCash: string | null;
        countedCash: string | null;
        variance: string | null;
        openedAt: string | Date;
        closedAt: string | Date | null;
      };
      if (sh.status === "OPEN") {
        notify.err("الوردية لا تزال مفتوحة — لا يمكن نسخ ملخص النقد المتوقع قبل الإغلاق");
        return;
      }
      // النَقد الداخل/الخارج = مَجموع الحَركات النَقدِية (CASH) حَسَب الاتجاه.
      let cashIn = D(0);
      let cashOut = D(0);
      for (const p of rep.payments ?? []) {
        if (p.method !== "CASH") continue;
        if (p.direction === "IN") cashIn = cashIn.plus(D(p.total));
        else if (p.direction === "OUT") cashOut = cashOut.plus(D(p.total));
      }
      const text = formatZReportAsText({
        shiftId,
        opened: sh.openedAt,
        closed: sh.closedAt ?? undefined,
        openingFloat: sh.openingBalance,
        cashIn: cashIn.toFixed(2),
        cashOut: cashOut.toFixed(2),
        expectedCash: rep.expectedCash ?? sh.expectedCash ?? "0",
        countedCash: sh.countedCash,
        variance: sh.variance,
      });
      await copy(text);
    } catch (e) {
      notify.err(e);
    } finally {
      setCopying(null);
    }
  }

  const activeFilterCount = [
    canUserCrossBranches(me.data) ? branchId : "",
    status !== "OPEN" ? (status || "ALL") : "",
    shiftType,
    varianceState,
    dateFrom,
    dateTo,
  ].filter((value) => value !== "").length;
  const anyFilter = query.trim() !== "" || activeFilterCount > 0 || status !== "";

  function resetFilters() {
    setQuery("");
    setBranchId("");
    setStatus("OPEN");
    setShiftType("");
    setVarianceState("");
    setDateFrom("");
    setDateTo("");
    setPage(0);
  }

  function printVisibleShifts() {
    const opened = printVisibleShiftsReport({
      rows,
      total,
      from,
      to,
      branchLabel: resolveScopedBranchLabel(me.data, branches.data, branchId, "كل الفروع"),
      dateFrom,
      dateTo,
      query,
      status,
      shiftType,
      varianceState,
      branchName,
      isBlindProtected: isBlindCountProtectedRow,
      blindLabel: BLIND_COUNT_REDACTED_LABEL,
    });
    if (!opened)
      notify.err(
        "حجب المتصفح نافذة الطباعة. اسمح بالنوافذ المنبثقة ثم أعد المحاولة.",
      );
  }
  const from = total === 0 ? 0 : page * PAGE + 1;
  const to = Math.min((page + 1) * PAGE, total);

  return (
    <div className="space-y-2.5">

      <ShiftPendingFundingBanners
        incoming={fundingRequestsQ.data ?? []}
        outgoing={fundingOutgoingQ.data ?? []}
        isOwner={isOwner}
        isRespondPending={respondFundingM.isPending}
        isCancelPending={cancelFundingM.isPending}
        onAcceptIncoming={(requestReceiptId) => {
          reservePrintWindow();
          respondFundingM.mutate({ requestReceiptId, decision: "ACCEPT" });
        }}
        onRejectIncoming={(requestReceiptId) => {
          setFundingRejectionReason("");
          setRejectFundingId(requestReceiptId);
        }}
        onCancelOutgoing={(requestReceiptId) => {
          setFundingCancellationReason("");
          setCancelFundingId(requestReceiptId);
        }}
      />

      {canViewCardTerminalSummary && cardRecon && (
        <CardTerminalReconciliationBanner
          data={cardRecon}
          shiftlessNetTotal={cardRecon.shiftlessNetTotal}
          fromYmd={cardSummaryFrom}
          toYmd={cardSummaryTo}
          compact
        />
      )}

      <LongOpenShiftsBanner shifts={rows} onCloseShift={canCloseShift ? openCloseDialog : undefined} />

      <Card>
        <CardHeader>
          <ListToolbar
            title="سجلّ الورديات"
            pageTitle
            count={total}
            loading={list.isLoading}
            search={{
              value: query,
              onChange: (value) => setFilter(setQuery, value),
              placeholder: "اسم الموظف أو رقم الوردية…",
              ariaLabel: "البحث في الورديات باسم الموظف أو رقم الوردية",
            }}
            activeFilterCount={activeFilterCount}
            onResetFilters={resetFilters}
            onRefresh={() => void list.refetch()}
            refreshing={list.isFetching}
            onPrint={printVisibleShifts}
            printLabel="طباعة القائمة"
            printDisabled={rows.length === 0}
            filters={
              <>
                <FilterField label="الحالة">
                  <AppSelect
                    aria-label="الحالة"
                    className="h-9"
                    value={status}
                    onValueChange={(value) =>
                      setFilter(
                        setStatus,
                        value as "" | "OPEN" | "CLOSED",
                      )
                    }
                  >
                    <option value="OPEN">مفتوحة (جارية)</option>
                    <option value="CLOSED">مغلقة</option>
                    <option value="">كل الورديات</option>
                  </AppSelect>
                </FilterField>
                <FilterField label="نوع الوردية">
                  <AppSelect
                    aria-label="نوع الوردية"
                    className="h-9"
                    value={shiftType}
                    onValueChange={(value) =>
                      setFilter(
                        setShiftType,
                        value as
                          | ""
                          | "RETAIL"
                          | "RECEPTION"
                          | "PRINT_SERVICES",
                      )
                    }
                  >
                    <option value="">الكل</option>
                    <option value="RETAIL">تجزئة</option>
                    <option value="RECEPTION">خدمة العملاء</option>
                    <option value="PRINT_SERVICES">خدمات طباعة</option>
                  </AppSelect>
                </FilterField>
                <FilterField label="المطابقة النقدية">
                  <AppSelect
                    aria-label="المطابقة النقدية"
                    className="h-9"
                    value={varianceState}
                    onValueChange={(value) =>
                      setFilter(
                        setVarianceState,
                        value as
                          | ""
                          | "WITH_VARIANCE"
                          | "MATCHED"
                          | "UNRECONCILED",
                      )
                    }
                  >
                    <option value="">الكل</option>
                    <option value="WITH_VARIANCE">بفرق نقدي</option>
                    <option value="MATCHED">مطابقة</option>
                    <option value="UNRECONCILED">غير محسوبة</option>
                  </AppSelect>
                </FilterField>
                <FilterField label="الفرع">
                  <ScopedBranchSelect
                    className="h-9"
                    user={me.data}
                    branches={branches.data}
                    value={String(branchId)}
                    onValueChange={(value) =>
                      setFilter(
                        setBranchId,
                        value ? Number(value) : "",
                      )
                    }
                    allOptionLabel="كل الفروع"
                  />
                </FilterField>
                <FilterField label="من تاريخ">
                  <Input
                    type="date"
                    dir="ltr"
                    aria-label="من تاريخ"
                    className="h-8 w-36"
                    value={dateFrom}
                    onChange={(e) => {
                      const value = e.target.value;
                      setFilter(setDateFrom, value);
                      if (value && dateTo && value > dateTo) setDateTo(value);
                    }}
                  />
                </FilterField>
                <FilterField label="إلى تاريخ">
                  <Input
                    type="date"
                    dir="ltr"
                    aria-label="إلى تاريخ"
                    className="h-8 w-36"
                    value={dateTo}
                    onChange={(e) => {
                      const value = e.target.value;
                      setFilter(setDateTo, value);
                      if (value && dateFrom && value < dateFrom)
                        setDateFrom(value);
                    }}
                  />
                </FilterField>
              </>
            }
            exportSpec={{
              filename: "سجلّ-الورديات",
              rows,
              // تصدير كل النتائج المطابقة للفلاتر الحالية (لا الصفحة المعروضة فقط) — pageSize=200 (سقف الخادم).
              fetchAll: () =>
                fetchAllPaged<Row>(
                  (offset, limit) =>
                    utils.shifts.list
                      .fetch({
                        branchId: effectiveBranchId,
                        status: status || undefined,
                        shiftType: shiftType || undefined,
                        varianceState: varianceState || undefined,
                        q: debouncedQuery || undefined,
                        from: dateFrom || undefined,
                        to: dateTo || undefined,
                        limit,
                        offset,
                      })
                      .then((r) => ({
                        rows: (r.rows ?? []) as Row[],
                        total: r.total,
                      })),
                  { pageSize: 200 },
                ),
              columns: [
                { key: "id", header: "رقم الوردية" },
                {
                  key: "userName",
                  header: "الموظف",
                  map: (r) => r.userName ?? `#${r.userId}`,
                },
                {
                  key: "branch",
                  header: "الفرع",
                  map: (r) => branchName(r.branchId),
                },
                {
                  key: "shiftType",
                  header: "نوع الوردية",
                  map: (r) => SHIFT_TYPE_LABEL[r.shiftType] ?? r.shiftType,
                },
                {
                  key: "openedAt",
                  header: "فُتحت",
                  map: (r) => fmtDT(r.openedAt),
                },
                {
                  key: "closedAt",
                  header: "أُغلقت",
                  map: (r) => fmtDT(r.closedAt),
                },
                {
                  key: "openingBalance",
                  header: "الافتتاحي",
                  map: (r) => Number(r.openingBalance ?? 0),
                },
                {
                  key: "expectedCash",
                  header: "المتوقع",
                  map: (r) =>
                    isBlindCountProtectedRow(r)
                      ? BLIND_COUNT_REDACTED_LABEL
                      : r.expectedCash != null
                        ? r.expectedCash
                        : "",
                },
                {
                  key: "countedCash",
                  header: "المعدود",
                  map: (r) =>
                    isBlindCountProtectedRow(r)
                      ? BLIND_COUNT_REDACTED_LABEL
                      : r.countedCash != null
                        ? r.countedCash
                        : "",
                },
                {
                  key: "variance",
                  header: "الفرق",
                  map: (r) =>
                    isBlindCountProtectedRow(r)
                      ? BLIND_COUNT_REDACTED_LABEL
                      : r.variance != null
                        ? r.variance
                        : "",
                },
                {
                  key: "status",
                  header: "الحالة",
                  map: (r) => STATUS_LABEL[r.status] ?? r.status,
                },
              ],
            }}
          />
        </CardHeader>
        <CardContent className="p-0">
          <DataTable<Row>
            data={rows}
            loading={list.isLoading}
            errorState={{ isError: list.isError, message: list.error?.message, onRetry: () => void list.refetch() }}
            /* البحث والفلاتر في ListToolbar أعلاه (تغذّي الاستعلام) — بلا هذا يظهر حقلا بحثٍ متجاوران. */
            searchable={false}
            externalFiltersActive={anyFilter}
            /* الترقيم خادميّ (limit/offset + total) ⇒ شريطٌ واحد داخل الجدول بدل شريطٍ يدويّ تحته. */
            serverPagination={{ page, onPageChange: setPage, pageSize: PAGE, total, isFetching: list.isFetching }}
            emptyState="لا ورديات بعد. تُفتح الورديات من نقطة البيع."
            emptyFilteredState={status === "OPEN" ? "لا توجد ورديات مفتوحة حالياً. يمكنك تغيير فلتر الحالة لعرض كل الورديات أو الورديات المغلقة." : "لا ورديات مطابقة. غيّر الفلتر."}
            columns={[
              {
                id: "id",
                header: "#",
                accessorFn: (r) => r.id,
                meta: { kind: "number", width: "id" },
                cell: ({ row }) => row.original.id,
              },
              {
                id: "user",
                header: "الموظف",
                accessorFn: (r) => r.userName ?? `#${r.userId}`,
                meta: { width: "actor" },
                cell: ({ row }) => <span className="font-medium">{row.original.userName ?? `#${row.original.userId}`}</span>,
              },
              {
                id: "branch",
                header: "الفرع",
                accessorFn: (r) => branchName(r.branchId),
                cell: ({ row }) => branchName(row.original.branchId),
              },
              {
                id: "shiftType",
                header: "النوع",
                // التسمية المعروضة لا الرمز الخامّ — «نسخ القيمة» يجب أن يطابق ما يقرأه المستعمِل.
                accessorFn: (r) => SHIFT_TYPE_LABEL[r.shiftType] ?? r.shiftType,
                cell: ({ row }) => (
                  <span className="text-xs">{SHIFT_TYPE_LABEL[row.original.shiftType] ?? row.original.shiftType}</span>
                ),
              },
              {
                id: "openedAt",
                header: "فُتحت",
                accessorFn: (r) => fmtDT(r.openedAt),
                meta: { kind: "datetime" },
                cell: ({ row }) => <span className="text-xs">{fmtDT(row.original.openedAt)}</span>,
              },
              {
                id: "closedAt",
                header: "أُغلقت",
                accessorFn: (r) => fmtDT(r.closedAt),
                meta: { kind: "datetime" },
                cell: ({ row }) => (
                  <div className="space-y-0.5">
                    <span className="text-xs block">{fmtDT(row.original.closedAt)}</span>
                    <ShiftRowLifecycleBadges status={row.original.status} openedAt={row.original.openedAt} closedAt={row.original.closedAt} />
                  </div>
                ),
              },
              {
                id: "openingBalance",
                header: "الافتتاحي",
                accessorFn: (r) => fmt(r.openingBalance),
                meta: { kind: "money" },
                cell: ({ row }) => (
                  <FinancialCellProvenanceHover data={(row.original as any).provenance}>
                    <span className="tabular-nums font-bold text-end block w-full hover:underline cursor-pointer">
                      {fmt(row.original.openingBalance)}
                    </span>
                  </FinancialCellProvenanceHover>
                ),
              },
              {
                id: "expectedCash",
                header: "المتوقع",
                accessorFn: (r) =>
                  isBlindCountProtectedRow(r)
                    ? BLIND_COUNT_REDACTED_LABEL
                    : r.expectedCash != null
                      ? fmt(r.expectedCash)
                      : "—",
                meta: { kind: "money" },
                cell: ({ row }) =>
                  isBlindCountProtectedRow(row.original) ? (
                    <span className="text-xs text-muted-foreground block text-end">
                      {BLIND_COUNT_REDACTED_LABEL}
                    </span>
                  ) : (
                    <FinancialCellProvenanceHover data={(row.original as any).provenance}>
                      <span className="tabular-nums font-bold text-end block w-full hover:underline cursor-pointer">
                        {row.original.expectedCash != null ? fmt(row.original.expectedCash) : "—"}
                      </span>
                    </FinancialCellProvenanceHover>
                  ),
              },
              {
                id: "countedCash",
                header: "المعدود",
                accessorFn: (r) =>
                  isBlindCountProtectedRow(r)
                    ? BLIND_COUNT_REDACTED_LABEL
                    : r.countedCash != null
                      ? fmt(r.countedCash)
                      : "—",
                meta: { kind: "money" },
                cell: ({ row }) =>
                  isBlindCountProtectedRow(row.original) ? (
                    <span className="text-xs text-muted-foreground block text-end">
                      {BLIND_COUNT_REDACTED_LABEL}
                    </span>
                  ) : (
                    <FinancialCellProvenanceHover data={(row.original as any).countedProvenance ?? (row.original as any).provenance}>
                      <span className="tabular-nums font-bold text-end block w-full hover:underline cursor-pointer">
                        {row.original.countedCash != null ? fmt(row.original.countedCash) : "—"}
                      </span>
                    </FinancialCellProvenanceHover>
                  ),
              },
              {
                id: "variance",
                header: "الفرق",
                accessorFn: (r) =>
                  isBlindCountProtectedRow(r)
                    ? BLIND_COUNT_REDACTED_LABEL
                    : r.variance != null
                      ? fmt(r.variance)
                      : "—",
                meta: { kind: "money" },
                cell: ({ row }) =>
                  isBlindCountProtectedRow(row.original) ? (
                    <span className="text-xs text-muted-foreground block text-end">
                      {BLIND_COUNT_REDACTED_LABEL}
                    </span>
                  ) : (
                    <FinancialCellProvenanceHover data={(row.original as any).provenance}>
                      <span className={`tabular-nums font-semibold text-end block w-full hover:underline cursor-pointer ${varianceCls(row.original.variance)}`}>
                        {row.original.variance != null ? fmt(row.original.variance) : "—"}
                      </span>
                    </FinancialCellProvenanceHover>
                  ),
              },
              {
                id: "status",
                header: "الحالة",
                accessorFn: (r) => STATUS_LABEL[r.status] ?? r.status,
                meta: { kind: "status" },
                cell: ({ row }) => (
                  <span className={`inline-block rounded-full px-2 py-0.5 text-xs ${STATUS_CLS[row.original.status] ?? "bg-muted"}`}>
                    {STATUS_LABEL[row.original.status] ?? row.original.status}
                  </span>
                ),
              },
              {
                id: "actions",
                header: "إجراء",
                enableSorting: false,
                meta: { kind: "actions", stickyActions: true },
                cell: ({ row }) => {
                  const r = row.original;
                  return (
                    /* زر Z-report + نَسخ مُلَخَّص نَصّي (RowActions inline). */
                    <RowActions
                      mode="inline"
                      actions={[
                        {
                          key: "invoices",
                          kind: "view",
                          label: "الفواتير",
                          icon: Receipt,
                          onSelect: () => setInvoicesShiftId(r.id),
                          gate: { operations: ["sales.list"], module: "sales", level: "READ" },
                        },
                        {
                          key: "zreport",
                          kind: "print",
                          label: printing === r.id ? "جارٍ…" : "كشف الإغلاق",
                          icon: Printer,
                          hidden: r.status === "OPEN",
                          disabled: printing === r.id,
                          disabledReason: "التقرير قيد التحضير",
                          onSelect: () => void reprintZ(r.id),
                          gate: { operations: ["shifts.report"], module: "treasury", level: "READ" },
                        },
                        {
                          key: "copy",
                          kind: "export",
                          label: copying === r.id ? "جارٍ…" : "نسخ الملخص",
                          icon: Copy,
                          hidden: r.status === "OPEN",
                          disabled: copying === r.id,
                          disabledReason: "الملخص قيد التحضير",
                          onSelect: () => void copyZ(r.id),
                          gate: { operations: ["shifts.report"], module: "treasury", level: "READ" },
                        },
                        {
                          key: "funding",
                          kind: "transfer",
                          label: "تمويل إضافي",
                          icon: CircleDollarSign,
                          hidden: r.status !== "OPEN" || !isOwner || Number(r.userId) === Number(me.data?.id),
                          onSelect: () => openFundingDialog(r.id),
                          gate: { module: "treasury", level: "FULL" },
                        },
                        {
                          key: "settle-surplus",
                          kind: "approve",
                          label: "تسوية فائض",
                          icon: CircleDollarSign,
                          hidden: r.status !== "CLOSED" || !isOwner || !D(r.variance ?? "0").gt(0),
                          onSelect: () =>
                            setSurplusShiftTarget({
                              id: Number(r.id),
                              variance: String(r.variance ?? "0"),
                            }),
                          gate: { module: "treasury", level: "FULL" },
                        },
                        {
                          key: "recount",
                          kind: "edit",
                          label: "إعادة عدّ وتصحيح وردية مغلقة بالخطأ",
                          icon: RotateCcw,
                          hidden: r.status !== "CLOSED" || !canRecountShift || toBaghdadParts(r.closedAt)?.ymd !== todayBaghdadYmd,
                          onSelect: () => setRecountTarget({ id: Number(r.id), userName: r.userName, expectedCash: r.expectedCash, countedCash: r.countedCash, variance: r.variance }),
                          gate: { operations: ["shifts.recountClosed"], module: "treasury", level: "FULL" },
                        },
                        {
                          key: "close",
                          kind: "reverse",
                          label: "إغلاق",
                          icon: Lock,
                          hidden:
                            r.status !== "OPEN" ||
                            !canCloseShift ||
                            (me.data?.role !== "admin" &&
                              me.data?.role !== "manager" &&
                              !isOwner &&
                              Number(r.userId) !== Number(me.data?.id)),
                          onSelect: () => {
                            setBlindClosePreview(null);
                            openCloseDialog(r.id);
                          },
                          gate: {
                            operations: ["shifts.close"],
                            roles: ["cashier", "manager"],
                            module: "treasury",
                            level: "READ",
                          },
                        },
                      ]}
                    />
                  );
                },
              },
            ]}
          />
        </CardContent>
      </Card>

      <ShiftsModalsCluster
        fundingProps={{
          fundingShiftId,
          fundingRowUserName: fundingRow?.userName,
          fundingReportLoading: fundingReportQ.isLoading,
          fundingExpected,
          fundingSources,
          fundingSourcesLoading: fundingSourcesQ.isFetching,
          treasuryAvailable: fundingSourcesQ.data?.treasuryAvailable,
          fundingSourcesError: fundingSourcesQ.error?.message,
          fundingSourcesNextCursor: fundingSourcesQ.data?.nextCursor,
          fundingSourceReceiptId,
          setFundingSourceReceiptId: (val) => {
            setFundingSourceReceiptId(val);
            const selected = fundingSources.find((s) => Number(s.receiptId) === Number(val));
            setFundingAmount(selected?.amount ?? "");
          },
          fundingAmount,
          setFundingAmount,
          fundingNote,
          setFundingNote,
          fundingSourceCursor,
          setFundingSourceCursor,
          fundingSourceCursorHistory,
          setFundingSourceCursorHistory,
          fundingClientRequestId,
          isPending: requestFundingM.isPending,
          onClose: () => { setFundingShiftId(null); setFundingAmount(""); setFundingNote(""); setFundingSourceReceiptId(""); setFundingClientRequestId(""); setFundingSourceCursor(null); setFundingSourceCursorHistory([]); },
          onSubmit: () => {
            if (fundingShiftId == null) return;
            requestFundingM.mutate({ shiftId: fundingShiftId, amount: D(fundingAmount).toFixed(2), evidenceNote: fundingNote.trim(), sourceKind: fundingSourceReceiptId === "TREASURY" ? "TREASURY" : "CASH_DROP", sourceTreasuryReceiptId: fundingSourceReceiptId === "TREASURY" ? null : Number(fundingSourceReceiptId), clientRequestId: fundingClientRequestId });
          },
        }}
        fundingDecisionProps={{
          rejectFundingId,
          fundingRejectionReason,
          setFundingRejectionReason,
          onCloseReject: () => { setRejectFundingId(null); setFundingRejectionReason(""); },
          onConfirmReject: () => { if (rejectFundingId != null) respondFundingM.mutate({ requestReceiptId: rejectFundingId, decision: "REJECT", rejectionReason: fundingRejectionReason.trim() }); },
          isRejectPending: respondFundingM.isPending,
          cancelFundingId,
          fundingCancellationReason,
          setFundingCancellationReason,
          onCloseCancel: () => { setCancelFundingId(null); setFundingCancellationReason(""); },
          onConfirmCancel: () => { if (cancelFundingId != null) cancelFundingM.mutate({ requestReceiptId: cancelFundingId, cancellationReason: fundingCancellationReason.trim() }); },
          isCancelPending: cancelFundingM.isPending,
        }}
        closeProps={{
          closingShiftId,
          closingRowUserId: closingRow?.userId ?? null,
          closingRowUserName: closingRow?.userName,
          currentUserId: me.data?.id ?? null,
          currentUserRole: me.data?.role ?? null,
          isLoading: closeReportQ.isLoading,
          isReportError: closeReportQ.isError,
          onRetryReport: () => void closeReportQ.refetch(),
          closeReportData: closeReportQ.data,
          isBlindMode: closeBlindMode,
          closeReconciliation,
          isLegacyNegative,
          isOwner,
          closeExpected,
          closeCounted,
          setCloseCounted,
          closeDiff,
          closeHasVariance,
          varianceCls,
          legacySourceReceiptId,
          setLegacySourceReceiptId,
          legacyEvidenceNote,
          setLegacyEvidenceNote,
          legacyConfirmedZero,
          setLegacyConfirmedZero,
          legacyClientRequestId,
          isPending: closeShiftM.isPending,
          onClose: () => { setClosingShiftId(null); setBlindClosePreview(null); setCloseCounted(""); setLegacyEvidenceNote(""); setLegacySourceReceiptId(""); setLegacyConfirmedZero(false); setLegacyClientRequestId(""); },
          onSubmit: ({ isLegacyNegative: isNeg, closingShiftId: sId, closeExpected, legacySourceReceiptId: srcId, legacyEvidenceNote: note, legacyClientRequestId: reqId, closeCounted: counted, countedBreakdown, varianceReasonCode, varianceReason, managerApproval, outboxReadErrorOverride }) => {
            closingSnapRef.current = { shiftId: sId, row: closingRow, report: closeReportQ.data, counted: isNeg ? "0" : counted };
            reservePrintWindow();
            if (isNeg) { closeShiftM.mutate({ shiftId: sId, countedCash: "0", legacyNegativeRemediation: { expectedCash: closeExpected.toFixed(2), sourceTreasuryReceiptId: srcId ? Number(srcId) : undefined, evidenceNote: note.trim(), confirmDrawerCountedZero: true, clientRequestId: reqId } }); return; }
            if (closeBlindMode && activeBlindPreview == null) {
              pendingBlindSubmitRef.current = { shiftId: sId, countedCash: counted, countedBreakdown, outboxReadErrorOverride };
              closeShiftM.mutate({ shiftId: sId, countedCash: counted, countedBreakdown, previewOnly: true, outboxReadErrorOverride });
              return;
            }
            closeShiftM.mutate({ shiftId: sId, countedCash: counted, countedBreakdown, varianceReasonCode, varianceReason, managerApproval, outboxReadErrorOverride });
          },
        }}
        invoicesProps={{
          invoicesShiftId,
          invoicesShiftRowUserName: invoicesShiftRow?.userName,
          isLoading: invoicesShiftQ.isLoading,
          isError: invoicesShiftQ.isError,
          errorMessage: invoicesShiftQ.error?.message,
          invoices: invoicesShiftQ.data ?? [],
          onRetry: () => void invoicesShiftQ.refetch(),
          onClose: () => setInvoicesShiftId(null),
        }}
        surplusProps={{
          target: surplusShiftTarget,
          onClose: () => setSurplusShiftTarget(null),
          onSettled: async () => { setSurplusShiftTarget(null); await utils.shifts.list.invalidate(); },
        }}
        recountProps={{
          target: recountTarget,
          onClose: () => setRecountTarget(null),
          onRecounted: async () => { setRecountTarget(null); await utils.shifts.list.invalidate(); },
        }}
      />
    </div>
  );
}
