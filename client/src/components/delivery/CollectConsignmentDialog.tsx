import Decimal from "decimal.js";
import { lifecycleActionAllowed } from "@/lib/lifecycleActionPermission";
import { useEffect, useMemo, useRef, useState } from "react";
import { Link } from "wouter";
import {
  AlertTriangle,
  Banknote,
  CheckCircle2,
  Receipt,
  Truck,
  Wallet,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { MoneyInput } from "@/components/form/MoneyInput";
import { AppSelect } from "@/components/ui/AppSelect";
import { trpc, type RouterInputs } from "@/lib/trpc";
import { notify } from "@/lib/notify";
import { D, fmt, round2 } from "@/lib/money";
import { printRemittanceReceipt } from "@/components/delivery/printRemittanceReceipt";
import { printCompanyStatementReceipt } from "@/lib/printing/printCompanyStatementReceipt";
import { preopenDocumentWindow } from "@/lib/printing/print";
import {
  SHORTFALL_REASONS,
  SHORTFALL_REASON_LABEL_AR,
  type ShortfallReason,
} from "@shared/shortfallReason";
import {
  DEFAULT_CASH_TENDER,
  DeliveryInboundTenderPicker,
  type InboundTenderSelection,
} from "@/components/reception/collect/DeliveryInboundTenderPicker";

export interface TargetConsignment {
  id: number;
  consignmentNumber?: string | null;
  partyId: number;
  partyName?: string | null;
  orderNumber?: string | null;
  invoiceNumber?: string | null;
  customerName?: string | null;
  recipientPhone?: string | null;
  codDue?: string | number | null;
  codAmount?: string | number | null;
  collectedAmount?: string | number | null;
  parcelStatus?: string | null;
  shipmentLeaderConsignmentId?: number | null;
  shipmentInvoiceCount?: number | null;
  shipmentNumber?: string | null;
  shipmentTrackingRef?: string | null;
}

export interface CollectConsignmentDialogProps {
  consignment?: TargetConsignment | null;
  partyId?: number | null;
  partyName?: string | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCompleted?: () => void;
}

type SubmittedRemittance =
  | {
      kind: "REMITTANCE";
      payload: RouterInputs["delivery"]["recordRemittance"];
      partyLabel: string;
    }
  | {
      kind: "COMPANY_STATEMENT";
      payload: RouterInputs["delivery"]["recordCompanyStatement"];
      partyLabel: string;
    };

type ShiftTypeOption = "RECEPTION" | "RETAIL" | "PRINT_SERVICES";

function cleanMoneyStr(value: Decimal | string | number | null | undefined): string {
  const fixed = round2(value instanceof Decimal ? value : D(value)).toFixed(2);
  return fixed.replace(/\.00$/, "").replace(/(\.\d)0$/, "$1");
}

export function CollectConsignmentDialog({
  consignment,
  partyId,
  partyName,
  open,
  onOpenChange,
  onCompleted,
}: CollectConsignmentDialogProps) {
  const utils = trpc.useUtils();
  const explicitPartyId =
    consignment?.partyId && consignment.partyId > 0
      ? consignment.partyId
      : partyId && partyId > 0
      ? partyId
      : null;

  // في حال فتح الحوار من مستند لم يمرر partyId صريحاً (مثل مسارات قديمة)، نشتقه من الإرسالية مباشرة
  const timelineFallback = trpc.delivery.consignmentTimeline.useQuery(
    { consignmentId: consignment?.id ?? 0 },
    {
      enabled: open && explicitPartyId == null && Boolean(consignment?.id && consignment.id > 0),
      staleTime: 30_000,
      retry: false,
    },
  );
  const effectivePartyId =
    explicitPartyId ??
    (timelineFallback.data?.consignment?.partyId
      ? Number(timelineFallback.data.consignment.partyId)
      : null);

  // استعلام الطرود المفتوحة للجهة لمعرفة كل ما بذمتها
  const openCn = trpc.delivery.openConsignments.useInfiniteQuery(
    { partyId: effectivePartyId ?? 0, limit: 500 },
    {
      enabled: open && effectivePartyId != null && effectivePartyId > 0,
      staleTime: 0,
      getNextPageParam: (last) => last.nextCursor ?? undefined,
    },
  );
  useEffect(() => {
    if (open && openCn.hasNextPage && !openCn.isFetching && !openCn.isError) void openCn.fetchNextPage();
  }, [open, openCn.hasNextPage, openCn.isFetching, openCn.isError, openCn.fetchNextPage]);
  const obligationsLoading =
    timelineFallback.isFetching ||
    !openCn.data ||
    openCn.isFetching ||
    openCn.hasNextPage ||
    openCn.isError;

  // استعلام بيانات الفاعل
  const me = trpc.auth.me.useQuery(undefined, { enabled: open });
  const canRemit = lifecycleActionAllowed(me.data, "delivery.recordRemittance", true);
  const canRecordStatement = lifecycleActionAllowed(me.data, "delivery.recordCompanyStatement", canRemit);
  const canConfirmDelivery = lifecycleActionAllowed(me.data, "delivery.staffConfirm", true);
  const isAdmin = me.data?.role === "admin";
  const isManager = me.data?.role === "manager" || isAdmin;

  // وضع التحصيل: تحصيل هذا الطرد/الشحنة فقط أو تحصيل وتصفير كامل رصيد المندوب
  const [settleScope, setSettleScope] = useState<"SINGLE" | "ALL_PARTY">(() =>
    consignment ? "SINGLE" : "ALL_PARTY",
  );

  // هل نؤكد التسليم أولاً إن لم يكن الطرد مختوماً DELIVERED؟
  const [confirmDeliveryFirst, setConfirmDeliveryFirst] = useState(false);

  // النقد المعدود ورقم كشف شركة التوصيل (عند التحصيل الفوري من شركة توصيل)
  const [countedCash, setCountedCash] = useState("0");
  const [statementNumber, setStatementNumber] = useState("");
  const [shiftType, setShiftType] = useState<ShiftTypeOption>("RECEPTION");
  const [tender, setTender] = useState<InboundTenderSelection>(DEFAULT_CASH_TENDER);
  const [clientRequestId, setClientRequestId] = useState(() => crypto.randomUUID());
  const [submittedRemittance, setSubmittedRemittance] = useState<SubmittedRemittance | null>(null);
  const [submittingRemittance, setSubmittingRemittance] = useState(false);
  const remittanceInFlight = useRef(false);

  // استعلام بيانات الجهة لمعرفة فرعها ونوعها (مندوب أم شركة)
  const partyQ = trpc.delivery.getParty.useQuery(
    { id: effectivePartyId ?? 0 },
    { enabled: open && effectivePartyId != null && effectivePartyId > 0, staleTime: 60_000 },
  );

  // استعلام الوردية النشطة
  const effectiveBranchId =
    partyQ.data?.branchId != null
      ? Number(partyQ.data.branchId)
      : me.data?.branchId != null
      ? Number(me.data.branchId)
      : undefined;

  const activeShift = trpc.shifts.current.useQuery(
    {
      shiftType,
      branchId: effectiveBranchId,
    },
    {
      enabled: open && effectiveBranchId != null,
      staleTime: 30_000,
      retry: false,
    },
  );

  // كافة الطرود المفتوحة بحساب Decimal الدقيق (قبل استبعاد الصفرية حتى لا تضيع قيادة الشحنة المجمعة)
  const allOpenRows = useMemo(() => {
    const rows = (openCn.data?.pages ?? []).flatMap((page) => page.rows);
    return rows.map((r) => {
      const cod = D(r.codAmount ?? 0);
      const collected = D(r.collectedAmount ?? 0);
      const counter = D(r.counterSettledAmount ?? 0);
      const shortfall = D(r.shortfallAssigned ?? 0);
      const invoiceRemainingDec = Decimal.max(0, round2(cod.minus(collected).minus(counter).minus(shortfall)));
      const isReturnedWithCustody =
        Boolean(r.physicalReturnReceived) &&
        r.parcelStatus !== "DELIVERED" &&
        D(r.cashInCourierCustody ?? 0).gt(0);
      const remainingDec = isReturnedWithCustody ? round2(D(r.cashInCourierCustody ?? 0)) : invoiceRemainingDec;
      const hasProvenCustody =
        isReturnedWithCustody ||
        (r.parcelStatus === "DELIVERED" &&
          !Boolean((r as { returnDeclaredAt?: unknown }).returnDeclaredAt) &&
          (r.cashInCourierCustody == null || D(r.cashInCourierCustody).gt(0)));
      return {
        ...r,
        remainingDec,
        remainingDue: remainingDec.toNumber(),
        isReturnedWithCustody,
        hasProvenCustody,
      };
    });
  }, [openCn.data]);

  // الطرود ذات المتبقي النقدي الموجب القابل للتوريد
  const remittableRows = useMemo(
    () => allOpenRows.filter((r) => r.remainingDec.gt(0)),
    [allOpenRows],
  );

  const targetShipmentLeaderId =
    (consignment as { shipmentLeaderConsignmentId?: number | null } | null)?.shipmentLeaderConsignmentId ?? null;

  const currentConsignment = useMemo(() => {
    if (!consignment) return null;
    return (
      allOpenRows.find((row) => row.id === consignment.id) ??
      (targetShipmentLeaderId != null
        ? allOpenRows.find((row) => row.shipmentLeaderConsignmentId === targetShipmentLeaderId)
        : null) ??
      null
    );
  }, [allOpenRows, consignment, targetShipmentLeaderId]);

  // كافة أعضاء الشحنة المفتوحة (بما فيها الفواتير الآجلة/المدفوعة الصفرية للتحقق من الحالة والأجور)
  const shipmentOpenRows = useMemo(() => {
    if (!currentConsignment) return [];
    if (currentConsignment.shipmentLeaderConsignmentId != null) {
      return allOpenRows.filter(
        (row) => row.shipmentLeaderConsignmentId === currentConsignment.shipmentLeaderConsignmentId,
      );
    }
    return [currentConsignment];
  }, [allOpenRows, currentConsignment]);

  // أعضاء الشحنة ذوو المطالبة النقدية الموجبة للتوريد الفعلي
  const singleTargetRows = useMemo(
    () => shipmentOpenRows.filter((row) => row.remainingDec.gt(0)),
    [shipmentOpenRows],
  );

  const shipmentInvoiceCount = currentConsignment?.shipmentInvoiceCount ?? shipmentOpenRows.length;
  const isGroupedShipment = shipmentInvoiceCount > 1;

  // التحقق من جاهزية الشحنة متعددة الفواتير للتوريد الكامل أو التأكيد الجماعي + التوريد
  const singleShipmentBlockReason = useMemo(() => {
    if (!currentConsignment) return null;
    if (shipmentOpenRows.some((r) => r.feeWithholdingBlocked)) {
      return "توجد قيود على أجرة هذه الشحنة أو قاعدة عمولتها؛ عالجها من شاشة تسوية المناديب.";
    }
    if (shipmentOpenRows.some((r) => Boolean((r as { returnDeclaredAt?: unknown }).returnDeclaredAt))) {
      return "تم إعلان رجوع على هذه الشحنة؛ عالج المرتجع من شاشة تسوية المناديب.";
    }
    if (singleTargetRows.length === 0) {
      if (
        !isGroupedShipment &&
        currentConsignment.parcelStatus === "DELIVERED" &&
        !currentConsignment.hasProvenCustody
      ) {
        return "هذا الطرد مسلّم بالآجل دون نقد مقبوض بيد المندوب؛ يُحصّل من ذمة العميل لا من توريد المندوب.";
      }
      if (isGroupedShipment && shipmentOpenRows.every((r) => r.parcelStatus === "DELIVERED")) {
        return "هذه الشحنة مسلّمة دون نقد مقبوض بيد المندوب؛ تُحصّل الذمم الآجلة من حساب العميل.";
      }
      return null;
    }
    const allReadyWithCustody =
      singleTargetRows.every((r) => r.hasProvenCustody) &&
      shipmentOpenRows.every((r) => r.parcelStatus === "DELIVERED" || Boolean(r.physicalReturnReceived));
    const allUnconfirmedInTransit = shipmentOpenRows.every(
      (r) => r.parcelStatus !== "DELIVERED" && !r.isReturnedWithCustody && !Boolean(r.physicalReturnReceived),
    );
    if (!allReadyWithCustody && !allUnconfirmedInTransit) {
      if (
        !isGroupedShipment &&
        currentConsignment.parcelStatus === "DELIVERED" &&
        !currentConsignment.hasProvenCustody
      ) {
        return "هذا الطرد مسلّم بالآجل دون نقد مقبوض بيد المندوب؛ يُحصّل من ذمة العميل لا من توريد المندوب.";
      }
      return "بعض فواتير هذه الشحنة بحالات تسليم مختلفة أو مسلّمة بالآجل؛ استخدم شاشة تسوية المناديب لمعالجتها.";
    }
    return null;
  }, [currentConsignment, isGroupedShipment, shipmentOpenRows, singleTargetRows]);

  const singleNeedsConfirmFirst = useMemo(
    () =>
      singleTargetRows.length > 0 &&
      singleShipmentBlockReason == null &&
      shipmentOpenRows.every(
        (r) => r.parcelStatus !== "DELIVERED" && !r.isReturnedWithCustody && !Boolean(r.physicalReturnReceived),
      ),
    [shipmentOpenRows, singleTargetRows, singleShipmentBlockReason],
  );

  // الطرود المسلمة الجاهزة للتوريد الشامل (مع استبعاد المسلم الآجل والشحنات المجمعة غير المكتملة)
  const deliveredRows = useMemo(() => {
    const candidates = remittableRows.filter((row) => row.hasProvenCustody && !row.feeWithholdingBlocked);
    const candidateIds = new Set(candidates.map((row) => row.id));
    return candidates.filter((row) => {
      if (row.shipmentLeaderConsignmentId == null) return true;
      const allShipmentOpen = allOpenRows.filter(
        (sibling) => sibling.shipmentLeaderConsignmentId === row.shipmentLeaderConsignmentId,
      );
      if (
        allShipmentOpen.some(
          (s) =>
            s.feeWithholdingBlocked ||
            Boolean((s as { returnDeclaredAt?: unknown }).returnDeclaredAt) ||
            (s.parcelStatus !== "DELIVERED" && !Boolean(s.physicalReturnReceived)),
        )
      ) {
        return false;
      }
      const allShipmentOwing = remittableRows.filter(
        (sibling) => sibling.shipmentLeaderConsignmentId === row.shipmentLeaderConsignmentId,
      );
      return allShipmentOwing.every((sibling) => candidateIds.has(sibling.id));
    });
  }, [allOpenRows, remittableRows]);

  const isCompanyParty = partyQ.data?.partyType === "COMPANY";

  // طرود شركة التوصيل المفتوحة القابلة للتسوية بكشف الشركة في خطوة واحدة
  const companyOpenReadyRows = useMemo(() => {
    if (!isCompanyParty) return [];
    return allOpenRows.filter((row) => {
      if (
        row.feeWithholdingBlocked ||
        Boolean((row as { returnDeclaredAt?: unknown }).returnDeclaredAt) ||
        Boolean(row.physicalReturnReceived)
      ) {
        return false;
      }
      if (row.shipmentLeaderConsignmentId == null) return true;
      const allShipmentOpen = allOpenRows.filter(
        (sibling) => sibling.shipmentLeaderConsignmentId === row.shipmentLeaderConsignmentId,
      );
      return allShipmentOpen.every(
        (sibling) =>
          !sibling.feeWithholdingBlocked &&
          !Boolean((sibling as { returnDeclaredAt?: unknown }).returnDeclaredAt) &&
          !Boolean(sibling.physicalReturnReceived),
      );
    });
  }, [allOpenRows, isCompanyParty]);

  const companyAllPartyTargetRows = useMemo(
    () => companyOpenReadyRows.filter((row) => row.remainingDec.gt(0)),
    [companyOpenReadyRows],
  );

  const effectiveAllPartyRows =
    isCompanyParty && deliveredRows.length === 0 ? companyAllPartyTargetRows : deliveredRows;

  const useCompanyStatement =
    isCompanyParty &&
    ((settleScope === "SINGLE" && singleNeedsConfirmFirst) ||
      (settleScope === "ALL_PARTY" && deliveredRows.length === 0 && companyAllPartyTargetRows.length > 0));

  const rowFeeExpectedDec = (row: (typeof remittableRows)[number]) =>
    Decimal.min(row.remainingDec, Decimal.max(0, D(row.feeWithholdingCash ?? 0)));

  const rowNetExpectedDec = (row: (typeof remittableRows)[number]) =>
    round2(row.remainingDec.minus(rowFeeExpectedDec(row)));

  // حساب المتبقي والأجرة وصافي التوريد للطرد/الشحنة المستهدفة
  const singleGrossDueDec = useMemo(
    () => round2(singleTargetRows.reduce((sum, r) => sum.plus(r.remainingDec), D(0))),
    [singleTargetRows],
  );
  const singleFeeExpectedDec = useMemo(
    () => round2(singleTargetRows.reduce((sum, r) => sum.plus(rowFeeExpectedDec(r)), D(0))),
    [singleTargetRows],
  );
  const singleNetExpectedDec = useMemo(
    () => round2(singleTargetRows.reduce((sum, r) => sum.plus(rowNetExpectedDec(r)), D(0))),
    [singleTargetRows],
  );

  // صافي التوريد لجميع طرود الجهة الجاهزة
  const allPartyGrossDueDec = useMemo(
    () => round2(effectiveAllPartyRows.reduce((sum, r) => sum.plus(r.remainingDec), D(0))),
    [effectiveAllPartyRows],
  );
  const allPartyFeeExpectedDec = useMemo(
    () => round2(effectiveAllPartyRows.reduce((sum, r) => sum.plus(rowFeeExpectedDec(r)), D(0))),
    [effectiveAllPartyRows],
  );
  const allPartyNetExpectedDec = useMemo(
    () => round2(effectiveAllPartyRows.reduce((sum, r) => sum.plus(rowNetExpectedDec(r)), D(0))),
    [effectiveAllPartyRows],
  );

  const activeGrossDueDec = settleScope === "SINGLE" ? singleGrossDueDec : allPartyGrossDueDec;
  const activeFeeExpectedDec = settleScope === "SINGLE" ? singleFeeExpectedDec : allPartyFeeExpectedDec;

  // المبلغ الصافي المتوقع توريده بناءً على النطاق المختار
  const expectedTotalDec = settleScope === "SINGLE" ? singleNetExpectedDec : allPartyNetExpectedDec;
  const expectedTotalStr = cleanMoneyStr(expectedTotalDec);
  const partyShortfallDec = round2(
    D((partyQ.data as { shortfallOwedAmount?: string | number | null } | undefined)?.shortfallOwedAmount ?? 0),
  );

  // إعادة الضبط عند الفتح
  useEffect(() => {
    if (!open || submittedRemittance) return;
    const initialScope = consignment ? "SINGLE" : "ALL_PARTY";
    setSettleScope(initialScope);
    setConfirmDeliveryFirst(Boolean(consignment && consignment.parcelStatus !== "DELIVERED"));
    setStatementNumber("");
    setTender(DEFAULT_CASH_TENDER);
    setClientRequestId(crypto.randomUUID());
  }, [open, consignment?.id, submittedRemittance]);

  // إذا اتضح بعد جلب القائمة أن الشحنة غير مختومة بالتسليم بعد، نفعل خيار التأكيد المسبق تلقائياً
  useEffect(() => {
    if (!open || submittedRemittance) return;
    if (singleNeedsConfirmFirst && (canConfirmDelivery || isCompanyParty)) {
      setConfirmDeliveryFirst(true);
    }
  }, [open, singleNeedsConfirmFirst, canConfirmDelivery, isCompanyParty, submittedRemittance]);

  // تحديث النقد المعدود تلقائياً ليتطابق مع المبلغ المتوقع بدقة Decimal (وقفل التزامن عند البطاقة/التقسيم)
  useEffect(() => {
    if (!open || submittedRemittance) return;
    setCountedCash(expectedTotalStr);
  }, [open, expectedTotalStr, tender.mode, submittedRemittance]);

  // حساب الفرق والعجز بدقة Decimal
  const countedDec = useMemo(() => {
    try {
      return round2(D(countedCash?.trim() ? countedCash : "0"));
    } catch {
      return D(0);
    }
  }, [countedCash]);
  const isExcess = countedDec.gt(expectedTotalDec);

  // طفرة تأكيد التسليم اليدوي بيد الموظف
  const staffConfirm = trpc.delivery.staffConfirm.useMutation();

  // طفرة تسجيل التوريد المالي
  const recordRemittance = trpc.delivery.recordRemittance.useMutation();

  // طفرة تسجيل كشف شركة التوصيل في خطوة واحدة
  const recordCompanyStatement = trpc.delivery.recordCompanyStatement.useMutation();

  const isPending =
    staffConfirm.isPending ||
    recordRemittance.isPending ||
    recordCompanyStatement.isPending ||
    submittingRemittance;
  const intentLocked = isPending || submittedRemittance != null;
  const canExecuteCurrentMode = useCompanyStatement ? canRecordStatement : canRemit;

  // A committed remittance can disappear from the live obligations before its response arrives.
  // Recovery must replay this exact payload/key, without delivery confirmation or fresh amounts.
  const remitWinRef = useRef<Window | null>(null);
  const submitRemittance = async (submitted: SubmittedRemittance) => {
    if (remittanceInFlight.current) return;
    remittanceInFlight.current = true;
    setSubmittingRemittance(true);
    setSubmittedRemittance(submitted);
    if (!remitWinRef.current) remitWinRef.current = preopenDocumentWindow();
    const remitWin = remitWinRef.current;
    remitWinRef.current = null;
    try {
      if (submitted.kind === "COMPANY_STATEMENT") {
        const res = await recordCompanyStatement.mutateAsync(submitted.payload);
        notify.ok(
          "تم تسجيل كشف الشركة وقبض النقد بنجاح",
          `كشف ${res.statementNumber} — سند التوريد #${res.remittanceNumber ?? res.remittanceId} — دخل الدرج ${fmt(res.netRemitted)} د.ع`,
        );
        try {
          void printCompanyStatementReceipt(
            {
              companyName: submitted.partyLabel,
              statementNumber: res.statementNumber,
              remittanceNumber: res.remittanceNumber,
              deliveriesConfirmed: res.deliveriesConfirmed,
              statementConsignmentCount: submitted.payload.lines.length,
              collectedTotal: res.collectedTotal,
              feesTotal: res.feesTotal,
              deductionsTotal: res.feesTotal ?? submitted.payload.deductionsTotal ?? "0",
              netRemitted: res.netRemitted,
              cashRemitted: res.cashRemitted,
              cardRemitted: res.cardRemitted,
              paymentMethod: res.paymentMethod,
            },
            remitWin ? { into: remitWin } : undefined,
          );
        } catch {
          // Printing does not change the acknowledged financial result.
        }
      } else {
        const res = await recordRemittance.mutateAsync(submitted.payload);
        notify.ok(
          "تم تسجيل التوريد وقبض النقد بنجاح",
          `سند التوريد #${res.remittanceNumber ?? res.remittanceId} — دخل الدرج ${fmt(res.netRemitted)} د.ع${
            D(res.shortfallTotal ?? 0).gt(0) ? ` (عجز: ${fmt(res.shortfallTotal)} د.ع)` : ""
          }`,
        );
        try {
          if (remitWin) printRemittanceReceipt(submitted.partyLabel, res, { into: remitWin });
          else printRemittanceReceipt(submitted.partyLabel, res);
        } catch {
          // Printing does not change the acknowledged financial result.
        }
      }
      setSubmittedRemittance(null);
      setTender(DEFAULT_CASH_TENDER);
      setClientRequestId(crypto.randomUUID());
      onOpenChange(false);
      onCompleted?.();
      void Promise.all([
        utils.delivery.invalidate(),
        utils.shifts.invalidate(),
        utils.treasury.invalidate(),
        utils.sales.invalidate(),
        utils.workOrders.invalidate(),
      ]).catch(() => {});
    } catch (err: unknown) {
      try { remitWin?.close(); } catch { /* noop */ }
      const status = (err as { data?: { httpStatus?: number } } | null)?.data?.httpStatus;
      // A definite rejection permits correction; timeouts/transport/5xx keep the original intent.
      if (status != null && status >= 400 && status < 500 && status !== 408 && status !== 499) {
        setSubmittedRemittance(null);
        setClientRequestId(crypto.randomUUID());
      }
      notify.err(err);
    } finally {
      remittanceInFlight.current = false;
      setSubmittingRemittance(false);
    }
  };

  const handleSettle = async () => {
    if (intentLocked) return;
    if (obligationsLoading || expectedTotalDec.lte(0)) {
      notify.err("انتظر تحميل الذمة الحالية قبل تأكيد التوريد");
      return;
    }
    if (
      !canExecuteCurrentMode ||
      (!useCompanyStatement &&
        settleScope === "SINGLE" &&
        singleNeedsConfirmFirst &&
        (!confirmDeliveryFirst || !canConfirmDelivery))
    ) {
      notify.err("صلاحية تنفيذ التحصيل أو تأكيد التسليم غير ممنوحة لحسابك");
      return;
    }
    if (useCompanyStatement && statementNumber.trim().length < 2) {
      notify.err("أدخل رقم كشف شركة التوصيل (حرفان أو رقمان على الأقل)");
      return;
    }
    if (effectivePartyId == null || effectivePartyId <= 0) {
      notify.err("لم يتم تحديد جهة التوصيل");
      return;
    }
    if (settleScope === "SINGLE" && singleShipmentBlockReason) {
      notify.err(singleShipmentBlockReason);
      return;
    }
    if (isExcess) {
      notify.err("المبلغ المقبوض أكبر من الصافي المتوقع للتوريد");
      return;
    }
    if (!tender.ready) {
      notify.err(tender.problem ?? "أكمل تأكيد دفعة البطاقة قبل الحفظ");
      return;
    }
    if (tender.mode !== "CASH" && !countedDec.eq(expectedTotalDec)) {
      setCountedCash(expectedTotalStr);
      notify.err("مبلغ التسوية لا يطابق إجمالي دفعة البطاقة أو التقسيم؛ جرت إعادة مزامنته، أعد التأكيد");
      return;
    }
    if (
      tender.mode === "SPLIT" &&
      tender.payments?.length &&
      !round2(tender.payments.reduce((acc, l) => acc.plus(D(l.amount)), D(0))).eq(countedDec)
    ) {
      notify.err("مجموع أشطر التقسيم لا يطابق الصافي المتوقع للتوريد");
      return;
    }

    const tenderPayload =
      tender.mode === "SPLIT" && tender.payments?.length
        ? { payments: tender.payments }
        : tender.mode === "CARD"
          ? {
              paymentMethod: "CARD" as const,
              ...(tender.reference ? { reference: tender.reference } : {}),
              ...(tender.externalPaymentAttemptId != null
                ? { externalPaymentAttemptId: tender.externalPaymentAttemptId }
                : {}),
              ...(tender.externalPaymentDeviceId
                ? { externalPaymentDeviceId: tender.externalPaymentDeviceId }
                : {}),
            }
          : {};

    remitWinRef.current = preopenDocumentWindow();
    try {
      const partyLabel = consignment?.partyName ?? partyName ?? partyQ.data?.name ?? "جهة التوصيل";

      if (useCompanyStatement) {
        const scopedOpenRows = settleScope === "SINGLE" ? shipmentOpenRows : companyOpenReadyRows;
        const scopedPositiveRows = settleScope === "SINGLE" ? singleTargetRows : companyAllPartyTargetRows;
        if (scopedPositiveRows.length === 0) throw new Error("لم يتم تحديد الإرساليات القابلة للتسوية");
        const scopedZeroInTransitRows = scopedOpenRows.filter(
          (r) => r.remainingDec.isZero() && r.parcelStatus !== "DELIVERED",
        );
        const statementLines = [
          ...scopedPositiveRows.map((r) => ({
            consignmentId: r.id,
            collectedAmount: cleanMoneyStr(r.remainingDec),
            expectedDue: r.remainingDec.toFixed(2),
            expectedProven: round2(D(r.cashInCourierCustody ?? 0)).toFixed(2),
          })),
          ...scopedZeroInTransitRows.map((r) => ({
            consignmentId: r.id,
            collectedAmount: "0.00",
            expectedDue: "0.00",
            expectedProven: "0.00",
            zeroDeliveryConfirmed: true,
          })),
        ];
        const feeDec = settleScope === "SINGLE" ? singleFeeExpectedDec : allPartyFeeExpectedDec;
        const resolvedCollectBranchId =
          partyQ.data?.branchId ??
          (activeShift.data as { branchId?: number | null } | null)?.branchId ??
          me.data?.branchId ??
          undefined;
        await submitRemittance({
          kind: "COMPANY_STATEMENT",
          payload: {
            partyId: effectivePartyId,
            ...(resolvedCollectBranchId != null && Number(resolvedCollectBranchId) > 0
              ? { branchId: Number(resolvedCollectBranchId) }
              : {}),
            shiftType,
            ...(activeShift.data?.id && tender.hasCashLeg ? { targetShiftId: activeShift.data.id } : {}),
            statementNumber: statementNumber.trim(),
            deductionsTotal: feeDec.gt(0) ? cleanMoneyStr(feeDec) : null,
            lines: statementLines,
            countedCash: cleanMoneyStr(countedDec),
            ...tenderPayload,
            clientRequestId,
          },
          partyLabel,
        });
        return;
      }

      // 1. إذا كان الطرد أو الشحنة المجمعة غير مسلّمة وطُلب تأكيد تسليمها أولاً (للمندوب):
      if (settleScope === "SINGLE" && currentConsignment && singleNeedsConfirmFirst && confirmDeliveryFirst) {
        await staffConfirm.mutateAsync({
          ...(isGroupedShipment
            ? {
                wholeShipment: true,
                consignmentId: currentConsignment.shipmentLeaderConsignmentId ?? currentConsignment.id,
              }
            : {
                consignmentId: currentConsignment.id,
              }),
          collectedAmount: cleanMoneyStr(singleGrossDueDec),
          evidence: "تسليم وتحصيل مباشر بالكاونتر",
          clientRequestId: crypto.randomUUID(),
        });
      }

      // 2. تجهيز أسطر التوريد
      let lines: Array<{ consignmentId: number; collectedAmount: string }> = [];

      if (settleScope === "SINGLE") {
        if (!consignment || singleTargetRows.length === 0) throw new Error("لم يتم تحديد الإرسالية");
        lines = singleTargetRows.map((r) => ({
          consignmentId: r.id,
          collectedAmount: cleanMoneyStr(r.remainingDec),
        }));
      } else {
        if (deliveredRows.length === 0) {
          try { remitWinRef.current?.close(); } catch { /* noop */ }
          remitWinRef.current = null;
          notify.err("لا توجد طرود مسلّمة بانتظار التوريد لهذه الجهة");
          return;
        }
        lines = deliveredRows.map((r) => ({
          consignmentId: r.id,
          collectedAmount: cleanMoneyStr(r.remainingDec),
        }));
      }

      // استبعاد الأسطر الصفرية
      const activeLines = lines.filter((l) => D(l.collectedAmount).gt(0));
      if (activeLines.length === 0 && countedDec.gt(0)) {
        throw new Error("تعذر توزيع المبلغ المقبوض على الإرساليات");
      }

      // 3. تنفيذ التوريد المالي الذري
      const resolvedRemitBranchId =
        partyQ.data?.branchId ??
        (activeShift.data as { branchId?: number | null } | null)?.branchId ??
        me.data?.branchId ??
        undefined;
      await submitRemittance({
        kind: "REMITTANCE",
        payload: {
          partyId: effectivePartyId,
          ...(resolvedRemitBranchId != null && Number(resolvedRemitBranchId) > 0
            ? { branchId: Number(resolvedRemitBranchId) }
            : {}),
          shiftType,
          ...(activeShift.data?.id && tender.hasCashLeg ? { targetShiftId: activeShift.data.id } : {}),
          lines: activeLines,
          countedCash: cleanMoneyStr(countedDec),
          shortfall: null,
          ...tenderPayload,
          clientRequestId,
        },
        partyLabel,
      });
    } catch (err: unknown) {
      try { remitWinRef.current?.close(); } catch { /* noop */ }
      remitWinRef.current = null;
      notify.err(err);
    }
  };

  const displayName = consignment?.partyName ?? partyName ?? partyQ.data?.name ?? "المندوب";

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next && intentLocked) return; onOpenChange(next); }}>
      <DialogContent dir="rtl" className="sm:max-w-xl max-h-[92dvh] flex flex-col overflow-hidden p-0 gap-0" showCloseButton={!intentLocked}>
        <DialogHeader className="px-6 pt-6 pb-3 shrink-0 border-b bg-background">
          <DialogTitle className="flex items-center gap-2 text-xl font-black">
            <Wallet aria-hidden className="size-6 text-[var(--sem-pos)]" />
            {isCompanyParty ? "قبض النقد وتوريد شحنات شركة التوصيل" : "قبض النقد وتوريد عهدة المندوب"}
          </DialogTitle>
          <DialogDescription className="text-start leading-6">
            تسجيل استلام المبالغ المحصلة من جهة التوصيل وإدخال الصافي فوراً في درج الوردية بعد حسم الأجور المستحقة وتصفير الذمة المرتبطة بالسند.
          </DialogDescription>
        </DialogHeader>

        <div className="flex-1 min-h-0 overflow-y-auto px-6 py-4 space-y-4">
          {submittedRemittance && (
            <div role="alert" className="rounded-md border border-[var(--sem-warn)]/40 bg-[var(--sem-warn-bg)]/30 p-3 text-sm">
              أُرسل طلب توريد بقيمة {fmt(submittedRemittance.payload.countedCash)} د.ع. استعد نتيجته بنفس الطلب قبل إجراء تحصيل آخر؛ قد تكون الذمة الحالية تغيّرت بعد تسجيله.
            </div>
          )}

          {isCompanyParty && useCompanyStatement && effectivePartyId != null && (
            <div className="rounded-xl border border-[var(--sem-warn)]/40 bg-[var(--sem-warn-bg)] p-3 text-xs space-y-2.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <Label htmlFor="company-statement-number" className="font-bold text-foreground">
                  رقم كشف شركة التوصيل *
                </Label>
                <Button size="sm" variant="ghost" className="h-7 px-2 text-xs" asChild onClick={() => onOpenChange(false)}>
                  <Link href={`/delivery?tab=settlement&party=${effectivePartyId}`}>
                    فتح كشف التسوية التفصيلي
                  </Link>
                </Button>
              </div>
              <Input
                id="company-statement-number"
                value={statementNumber}
                disabled={intentLocked}
                onChange={(e) => setStatementNumber(e.target.value)}
                placeholder="أدخل رقم كشف شركة التوصيل (مثال: STMT-2026-01)"
                className="h-9 text-sm bg-background font-mono placeholder:font-sans"
                dir={statementNumber ? "ltr" : "rtl"}
                maxLength={64}
              />
              <p className="text-2xs text-muted-foreground leading-5">
                سيُختَم تسليم جميع فواتير الشحنة وتُحسَم أجرة التوصيل المستحقة تلقائياً ويدخل الصافي في الدرج بخطوة واحدة.
              </p>
            </div>
          )}

          {/* بطاقة معلومات جهة التوصيل */}
          <div className="rounded-xl border bg-muted/40 p-3.5 space-y-2">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <Truck className="size-4 text-primary" />
                <span className="font-extrabold text-base">{displayName}</span>
              </div>
              <Badge variant="outline" className="text-xs tabular-nums">
                {effectiveAllPartyRows.length} طرد جاهز للتوريد
              </Badge>
            </div>
            {partyShortfallDec.gt(0) && (
              <p className="text-xs font-bold text-destructive tabular-nums">
                {effectiveAllPartyRows.length === 0
                  ? `عهدة طرود: 0 · عجز مستحق على الجهة: ${fmt(partyShortfallDec.toFixed(2))} د.ع`
                  : `عجز سابق مستحق على الجهة: ${fmt(partyShortfallDec.toFixed(2))} د.ع`}
              </p>
            )}

            {consignment && (
              <div className="mt-2 pt-2 border-t text-xs grid grid-cols-1 sm:grid-cols-2 gap-2 text-muted-foreground">
                <div>
                  الإرسالية:{" "}
                  <span className="font-mono font-bold text-foreground">
                    {currentConsignment?.shipmentNumber ?? consignment.shipmentNumber ?? consignment.consignmentNumber ?? `#${consignment.id}`}
                  </span>
                  {isGroupedShipment && (
                    <span className="ms-1 text-2xs font-bold text-primary tabular-nums">
                      (شحنة {shipmentInvoiceCount} فواتير)
                    </span>
                  )}
                </div>
                <div>
                  المستلم: <span className="font-bold text-foreground">{consignment.customerName ?? "عميل نقدي"}</span>
                </div>
                {consignment.orderNumber && (
                  <div>
                    الطلب: <span className="font-mono text-foreground">{consignment.orderNumber}</span>
                  </div>
                )}
                {consignment.recipientPhone && (
                  <div dir="ltr" className="text-start">
                    {consignment.recipientPhone}
                  </div>
                )}
              </div>
            )}
          </div>

          {/* خيار نطاق التوريد إذا فتح من طرد فردي أو شحنة */}
          {consignment && (
            <div role="radiogroup" aria-label="نطاق التوريد" className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              <button
                type="button"
                role="radio"
                aria-checked={settleScope === "SINGLE"}
                disabled={intentLocked}
                className={`flex flex-col items-start p-3 rounded-xl border text-start transition-all ${
                  settleScope === "SINGLE"
                    ? "border-[var(--sem-pos)] bg-[var(--sem-pos-bg)] shadow-sm"
                    : "border-border hover:bg-muted/50"
                }`}
                onClick={() => setSettleScope("SINGLE")}
              >
                <span className="text-xs font-bold text-muted-foreground">
                  {isGroupedShipment ? `تحصيل هذه الشحنة كاملة (${shipmentInvoiceCount} فواتير)` : "تحصيل هذا الطرد فقط"}
                </span>
                <span className="text-lg font-black text-[var(--sem-pos)] mt-1 tabular-nums" dir="ltr">
                  {fmt(cleanMoneyStr(singleNetExpectedDec))} د.ع
                </span>
                <span className="text-2xs text-muted-foreground mt-0.5">
                  {isGroupedShipment
                    ? `إجمالي الفواتير: ${fmt(cleanMoneyStr(singleGrossDueDec))} د.ع${singleFeeExpectedDec.gt(0) ? ` · أجرة: ${fmt(cleanMoneyStr(singleFeeExpectedDec))} د.ع` : ""}`
                    : `طرد #${consignment.consignmentNumber ?? consignment.id}`}
                </span>
              </button>

              <button
                type="button"
                role="radio"
                aria-checked={settleScope === "ALL_PARTY"}
                disabled={intentLocked}
                className={`flex flex-col items-start p-3 rounded-xl border text-start transition-all ${
                  settleScope === "ALL_PARTY"
                    ? "border-[var(--sem-pos)] bg-[var(--sem-pos-bg)] shadow-sm"
                    : "border-border hover:bg-muted/50"
                }`}
                onClick={() => setSettleScope("ALL_PARTY")}
              >
                <span className="text-xs font-bold text-muted-foreground">
                  {isCompanyParty ? "تصفير كامل ذمة الشركة الجاهزة" : "تصفير كامل ذمة المندوب"}
                </span>
                <span className="text-lg font-black text-foreground mt-1 tabular-nums" dir="ltr">
                  {fmt(cleanMoneyStr(allPartyNetExpectedDec))} د.ع
                </span>
                <span className="text-2xs text-muted-foreground mt-0.5">
                  جميع الطرود الجاهزة ({effectiveAllPartyRows.length} طرد)
                </span>
              </button>
            </div>
          )}

          {/* تفصيل فواتير الشحنة متعددة الفواتير */}
          {settleScope === "SINGLE" && isGroupedShipment && shipmentOpenRows.length > 0 && (
            <div className="rounded-xl border bg-muted/20 p-3 space-y-2 text-xs">
              <div className="flex items-center justify-between font-bold text-foreground">
                <span>فواتير الشحنة المشمولة بالتحصيل ({shipmentOpenRows.length})</span>
                {singleFeeExpectedDec.gt(0) && (
                  <span className="text-muted-foreground tabular-nums" dir="ltr">
                    حسم أجرة الشحنة: -{fmt(cleanMoneyStr(singleFeeExpectedDec))} د.ع
                  </span>
                )}
              </div>
              <div className="divide-y">
                {shipmentOpenRows.map((member) => (
                  <div key={member.id} className="flex items-center justify-between gap-2 py-1.5">
                    <span className="font-mono font-semibold text-foreground" dir="ltr">
                      {(member as { invoiceNumber?: string | null }).invoiceNumber ??
                        (member as { orderNumber?: string | null }).orderNumber ??
                        member.consignmentNumber ??
                        `#${member.id}`}
                    </span>
                    <span className="tabular-nums font-bold" dir="ltr">
                      {member.remainingDec.gt(0) ? `${fmt(cleanMoneyStr(member.remainingDec))} د.ع` : "مسددة / آجل (0 د.ع)"}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* تأكيد التسليم المسبق للمندوب إذا لم يكن مسلماً بعد */}
          {settleScope === "SINGLE" && singleNeedsConfirmFirst && !useCompanyStatement && (
            <div className="flex items-start gap-2.5 rounded-xl border border-[var(--sem-warn)]/35 bg-[var(--sem-warn-bg)] p-3 text-xs">
              <input
                type="checkbox"
                id="confirm-first-check"
                checked={confirmDeliveryFirst}
                disabled={!canConfirmDelivery || intentLocked}
                onChange={(e) => setConfirmDeliveryFirst(e.target.checked)}
                className="mt-0.5 rounded border-[var(--sem-warn)] accent-primary"
              />
              <label htmlFor="confirm-first-check" className="cursor-pointer font-bold leading-5">
                {isGroupedShipment
                  ? `تأكيد تسليم جميع فواتير الشحنة (${shipmentOpenRows.length}) للعميل وقبض ثمنها ثم توريدها فوراً`
                  : "تأكيد وصول الطرد للعميل وقبض ثمنه أولاً (تأكيد تسليم + توريد فوري في خطوة واحدة)"}
              </label>
            </div>
          )}

          {settleScope === "SINGLE" && singleShipmentBlockReason && (
            <p role="alert" className="text-sm font-bold text-destructive">
              {singleShipmentBlockReason}
            </p>
          )}

          {/* تحديد الوردية والدرج */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <Label htmlFor="collect-shift-type" className="text-xs font-bold mb-1 block">وردية إيداع النقد</Label>
              <AppSelect
                id="collect-shift-type"
                aria-label="وردية إيداع النقد"
                value={shiftType}
                disabled={intentLocked}
                onValueChange={(val) => setShiftType(val as ShiftTypeOption)}
                className="h-10 text-sm"
              >
                <option value="RECEPTION">وردية الاستقبال (كاونتر المبيعات)</option>
                <option value="RETAIL">وردية التجزئة</option>
                <option value="PRINT_SERVICES">وردية خدمات الطباعة</option>
              </AppSelect>
            </div>

            <div>
              <Label className="text-xs font-bold mb-1 block">حالة الدرج المستلم</Label>
              <div className="h-10 px-3 flex items-center rounded-md border bg-muted/20 text-xs font-medium">
                {activeShift.data ? (
                  <span className="text-[var(--sem-pos)] flex items-center gap-1 font-bold">
                    <CheckCircle2 aria-hidden className="size-3.5" /> وردية نشطة #{activeShift.data.id} (الدرج مفتوح)
                  </span>
                ) : isManager ? (
                  <span className="text-muted-foreground">الخزينة الإدارية (تلقائي للأدوار الإدارية)</span>
                ) : (
                  <span className="text-destructive font-bold">لا توجد وردية مفتوحة</span>
                )}
              </div>
            </div>
          </div>

          {/* معادلة المقاصة الحية ووسيلة الاستلام */}
          {expectedTotalDec.gt(0) && (
            <div className="rounded-xl border border-[var(--sem-pos)]/35 bg-[var(--sem-pos-bg)] p-3 space-y-2.5">
              <div className="text-xs font-bold tabular-nums">
                تحصيل المندوب {fmt(cleanMoneyStr(activeGrossDueDec))} − أجوره المستحقة بالمقاصة{" "}
                {fmt(cleanMoneyStr(activeFeeExpectedDec))} = الصافي المسلم{" "}
                <span className="text-[var(--sem-pos)] font-extrabold">
                  {fmt(expectedTotalStr)} د.ع
                </span>
              </div>
              {effectiveBranchId != null && effectiveBranchId > 0 && (
                <DeliveryInboundTenderPicker
                  branchId={effectiveBranchId}
                  sessionKey={`collect-dlg:${effectivePartyId ?? 0}:${consignment?.id ?? "all"}:${clientRequestId}`}
                  due={expectedTotalDec.toFixed(2)}
                  disabled={intentLocked}
                  value={tender}
                  onChange={setTender}
                />
              )}
            </div>
          )}

          {/* حقل النقد المستلم الفعلي */}
          <div className="rounded-xl border p-3.5 space-y-2 bg-card">
            <div className="flex items-center justify-between">
              <Label htmlFor="counted-cash-input" className="text-sm font-extrabold flex items-center gap-1.5">
                <Banknote aria-hidden className="size-4 text-[var(--sem-pos)]" />
                المبلغ المقبوض وعده الكاشير (د.ع)
              </Label>
              <span className="text-xs text-muted-foreground">
                المتوقع: <b className="text-foreground tabular-nums">{fmt(expectedTotalStr)}</b> د.ع
              </span>
            </div>

            <MoneyInput
              id="counted-cash-input"
              value={countedCash}
              disabled
              onChange={setCountedCash}
              className="h-12 text-lg font-black text-end tabular-nums border-2 border-[var(--sem-pos)]/35 focus-visible:border-[var(--sem-pos)]"
              ariaLabel="المبلغ المقبوض"
            />

            {isExcess && !submittedRemittance && (
              <div className="rounded-lg border border-destructive/40 bg-destructive/10 p-2.5 text-xs text-destructive font-bold flex items-center gap-1.5">
                <AlertTriangle className="size-4 shrink-0" />
                المبلغ المقبوض أكبر من الصافي المطلوب ({fmt(expectedTotalStr)} د.ع)؛ لا يقبل قبض زيادة عن الذمة.
              </div>
            )}
          </div>
        </div>

        <DialogFooter className="gap-2 sm:justify-start px-6 py-3.5 shrink-0 border-t bg-muted/20">
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={intentLocked}>
            إلغاء
          </Button>

          <Button
            className="gap-2 bg-[var(--sem-pos)] text-background hover:bg-[var(--sem-pos-hover)] font-black px-6"
            disabled={
              !canExecuteCurrentMode ||
              submittedRemittance != null ||
              obligationsLoading ||
              (useCompanyStatement && statementNumber.trim().length < 2) ||
              (!useCompanyStatement &&
                settleScope === "SINGLE" &&
                singleNeedsConfirmFirst &&
                (!confirmDeliveryFirst || !canConfirmDelivery)) ||
              isPending ||
              !tender.ready ||
              countedDec.lte(0) ||
              isExcess ||
              (settleScope === "SINGLE" && singleShipmentBlockReason != null) ||
              (settleScope === "SINGLE" && !consignment)
            }
            onClick={() => void handleSettle()}
          >
            {isPending ? (
              "جارٍ تسجيل التوريد والقبض..."
            ) : (
              <>
                <Receipt className="size-4" />
                تأكيد القبض وإصدار سند التوريد ({fmt(countedCash)} د.ع)
              </>
            )}
          </Button>
          {submittedRemittance && (
            <Button disabled={!canExecuteCurrentMode || isPending} onClick={() => void submitRemittance(submittedRemittance)}>
              {isPending ? "جارٍ التحقق من نتيجة التوريد…" : "استعادة نتيجة التوريد"}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
