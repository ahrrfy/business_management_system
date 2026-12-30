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
import {
  printCompanyStatementReceipt,
  type CompanyStatementLinePrintRow,
} from "@/lib/printing/printCompanyStatementReceipt";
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
import { poolBatchFeeWithholding } from "@/components/reception/collect/collectTypesAndHelpers";
import {
  generateAutoStatementNumber,
  parseStatementAmount,
} from "@/components/delivery/companyStatementQueue";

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
      printLines?: CompanyStatementLinePrintRow[];
    };

type ShiftTypeOption = "RECEPTION" | "RETAIL" | "PRINT_SERVICES";

function cleanMoneyStr(value: Decimal | string | number | null | undefined): string {
  const fixed = round2(value instanceof Decimal ? value : D(value)).toFixed(2);
  return fixed.replace(/\.00$/, "").replace(/(\.\d)0$/, "$1");
}

export function formatCollectSuccessToast(
  submitted: Pick<SubmittedRemittance, "kind" | "payload">,
  res: {
    statementNumber?: string | null;
    remittanceNumber?: string | null;
    remittanceId?: number | null;
    netRemitted?: string | number | null;
    cashRemitted?: string | number | null;
    cardRemitted?: string | number | null;
    paymentMethod?: string | null;
    shortfallTotal?: string | number | null;
    feeTopupPaid?: string | number | null;
    unpaidFeesRemaining?: string | number | null;
  },
): { title: string; description: string } {
  const netD = round2(D(res.netRemitted ?? 0));
  const payload = submitted.payload as {
    targetShiftId?: number | null;
    paymentMethod?: string | null;
    payments?: ReadonlyArray<{ method: string; amount: string | number }> | null;
  };
  const hasShiftDrawer = payload.targetShiftId != null;
  const effectiveMethod =
    res.paymentMethod ??
    (payload.payments && payload.payments.length > 0
      ? "SPLIT"
      : payload.paymentMethod ?? "CASH");
  const isMixedMethod = effectiveMethod === "SPLIT" || effectiveMethod === "MIXED";
  const cashD =
    res.cashRemitted != null
      ? round2(D(res.cashRemitted))
      : effectiveMethod === "CARD"
        ? D(0)
        : isMixedMethod
          ? round2(
              (payload.payments ?? [])
                .filter((leg) => leg.method === "CASH")
                .reduce((sum, leg) => sum.plus(D(leg.amount || 0)), D(0)),
            )
          : netD;
  const cardD =
    res.cardRemitted != null
      ? round2(D(res.cardRemitted))
      : effectiveMethod === "CARD"
        ? netD
        : isMixedMethod
          ? round2(Decimal.max(0, netD.minus(cashD)))
          : D(0);
  const feeTopupD = round2(D(res.feeTopupPaid ?? 0));
  const remFeeDueD = round2(D(res.unpaidFeesRemaining ?? 0));
  const isCardOnly = effectiveMethod === "CARD" || (cardD.gt(0) && !cashD.gt(0));
  const isSplit = isMixedMethod || (cashD.gt(0) && cardD.gt(0));

  let moneyClause: string;
  if (!netD.gt(0)) {
    if (feeTopupD.gt(0)) {
      moneyClause = `صرف فرق أجور ${fmt(feeTopupD.toFixed(2))} د.ع من الدرج`;
    } else if (remFeeDueD.gt(0)) {
      moneyClause = `قيد رصيد مستحق للشركة ${fmt(remFeeDueD.toFixed(2))} د.ع (بلا قبض نقدي)`;
    } else {
      moneyClause = "بلا قبض نقدي (صافي التسوية 0 د.ع)";
    }
  } else if (isCardOnly) {
    moneyClause = `تحصيل بالبطاقة المصرفية ${fmt(netD.toFixed(2))} د.ع`;
  } else if (isSplit) {
    const cashDest = hasShiftDrawer ? "دخل الدرج" : "أودع في الخزينة";
    moneyClause = `${cashDest} ${fmt(cashD.toFixed(2))} د.ع + بطاقة ${fmt(cardD.toFixed(2))} د.ع`;
  } else if (hasShiftDrawer) {
    moneyClause = `دخل الدرج ${fmt(netD.toFixed(2))} د.ع`;
  } else {
    moneyClause = `أودع في الخزينة ${fmt(netD.toFixed(2))} د.ع`;
  }

  const voucherRef = res.remittanceNumber ?? res.remittanceId;
  const voucherPart = voucherRef != null ? `سند التوريد #${voucherRef}` : null;

  if (submitted.kind === "COMPANY_STATEMENT") {
    const title = !netD.gt(0)
      ? "تم تسجيل كشف الشركة بنجاح"
      : isCardOnly
        ? "تم تسجيل كشف الشركة والتحصيل بالبطاقة بنجاح"
        : !hasShiftDrawer && !isSplit
          ? "تم تسجيل كشف الشركة والتوريد للخزينة بنجاح"
          : "تم تسجيل كشف الشركة وتوريد المبلغ بنجاح";
    const parts = [
      res.statementNumber ? `كشف ${res.statementNumber}` : null,
      voucherPart,
      moneyClause,
    ].filter(Boolean);
    return { title, description: parts.join(" — ") };
  }

  const title = !netD.gt(0)
    ? "تم تسجيل التوريد بنجاح"
    : isCardOnly
      ? "تم تسجيل التوريد والتحصيل بالبطاقة بنجاح"
      : !hasShiftDrawer && !isSplit
        ? "تم تسجيل التوريد للخزينة بنجاح"
        : "تم تسجيل التوريد وقبض المبلغ بنجاح";
  const shortfallPart = D(res.shortfallTotal ?? 0).gt(0)
    ? ` (عجز: ${fmt(res.shortfallTotal)} د.ع)`
    : "";
  const parts = [voucherPart, `${moneyClause}${shortfallPart}`].filter(Boolean);
  return { title, description: parts.join(" — ") };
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
  const [statementDeductions, setStatementDeductions] = useState("");
  const [payRemainingFeesFromShift, setPayRemainingFeesFromShift] = useState(false);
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
  const partyDefaultFeeDec = useMemo(
    () => round2(Decimal.max(0, D((partyQ.data as { defaultFee?: string | number | null } | undefined)?.defaultFee ?? 0))),
    [partyQ.data],
  );
  const allOpenRows = useMemo(() => {
    const rows = (openCn.data?.pages ?? []).flatMap((page) => page.rows);
    const isComp = partyQ.data?.partyType === "COMPANY";
    return rows.map((r) => {
      const cod = D(r.codAmount ?? 0);
      const collected = D(r.collectedAmount ?? 0);
      const counter = D(r.counterSettledAmount ?? 0);
      const shortfall = D(r.shortfallAssigned ?? 0);
      const invoiceRemainingDec =
        r.sourceType === "AFTERCARE_EXECUTION"
          ? D(0)
          : Decimal.max(0, round2(cod.minus(collected).minus(counter).minus(shortfall)));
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
      const baseFeeDec =
        !(r as { feeSettledAt?: unknown }).feeSettledAt && !r.feeWithholdingBlocked
          ? round2(Decimal.max(0, D(r.feeWithholdingCash ?? 0)))
          : D(0);
      const fallbackZeroCodFee =
        isComp &&
        !(r as { feeSettledAt?: unknown }).feeSettledAt &&
        !r.feeWithholdingBlocked &&
        remainingDec.isZero() &&
        r.feeCollection !== "COUNTER"
          ? round2(
              Decimal.max(
                D(r.deliveryFee ?? 0),
                D((r as { deliveryWaivedAmount?: string | number | null }).deliveryWaivedAmount ?? 0),
                partyDefaultFeeDec,
              ),
            )
          : D(0);
      const rawFeeDec = baseFeeDec.gt(0) ? baseFeeDec : fallbackZeroCodFee;
      const isDeliveredZeroCodFee =
        remainingDec.isZero() &&
        r.parcelStatus === "DELIVERED" &&
        !Boolean((r as { returnDeclaredAt?: unknown }).returnDeclaredAt) &&
        rawFeeDec.gt(0);
      return {
        ...r,
        feeWithholdingCash: rawFeeDec.gt(0) ? rawFeeDec.toFixed(2) : r.feeWithholdingCash,
        remainingDec,
        remainingDue: remainingDec.toNumber(),
        isReturnedWithCustody,
        hasProvenCustody,
        rawFeeDec,
        isDeliveredZeroCodFee,
      };
    });
  }, [openCn.data, partyQ.data?.partyType, partyDefaultFeeDec]);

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

  const isCompanyParty = partyQ.data?.partyType === "COMPANY";

  const singleNeedsConfirmFirst = useMemo(
    () =>
      (singleTargetRows.length > 0 || (isCompanyParty && shipmentOpenRows.length > 0)) &&
      singleShipmentBlockReason == null &&
      shipmentOpenRows.every(
        (r) => r.parcelStatus !== "DELIVERED" && !r.isReturnedWithCustody && !Boolean(r.physicalReturnReceived),
      ),
    [isCompanyParty, shipmentOpenRows, singleTargetRows, singleShipmentBlockReason],
  );

  // الطرود المسلمة الجاهزة للتوريد الشامل (شاملة طرود COD=0 المجانية غير المسددة الأجرة، مع استبعاد المسلم الآجل والشحنات المجمعة غير المكتملة)
  const deliveredRows = useMemo(() => {
    const positiveCandidates = remittableRows.filter((row) => row.hasProvenCustody && !row.feeWithholdingBlocked);
    const positiveIds = new Set(positiveCandidates.map((row) => row.id));
    const readyPositive = positiveCandidates.filter((row) => {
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
      return allShipmentOwing.every((sibling) => positiveIds.has(sibling.id));
    });
    if (readyPositive.length === 0) return [];
    const zeroFeeDelivered = allOpenRows.filter((row) => {
      if (!row.isDeliveredZeroCodFee) return false;
      if (row.shipmentLeaderConsignmentId == null) return true;
      const allShipmentOpen = allOpenRows.filter(
        (sibling) => sibling.shipmentLeaderConsignmentId === row.shipmentLeaderConsignmentId,
      );
      return allShipmentOpen.every(
        (s) =>
          !s.feeWithholdingBlocked &&
          !Boolean((s as { returnDeclaredAt?: unknown }).returnDeclaredAt) &&
          (s.parcelStatus === "DELIVERED" || Boolean(s.physicalReturnReceived)),
      );
    });
    return [...readyPositive, ...zeroFeeDelivered];
  }, [allOpenRows, remittableRows]);

  // طرود شركة التوصيل المفتوحة القابلة للتسوية بكشف الشركة في خطوة واحدة
  const companyOpenReadyRows = useMemo(() => {
    if (!isCompanyParty) return [];
    const isRowEligible = (r: (typeof allOpenRows)[number]) => {
      const st = (r as { consignmentStatus?: string | null; status?: string | null }).consignmentStatus ?? r.status;
      if (
        r.sourceType === "AFTERCARE_EXECUTION" ||
        r.feeWithholdingBlocked ||
        Boolean((r as { returnDeclaredAt?: unknown }).returnDeclaredAt) ||
        Boolean(r.physicalReturnReceived) ||
        r.parcelStatus === "CANCELLED" ||
        r.parcelStatus === "RETURNED"
      ) {
        return false;
      }
      if (st != null && st !== "DISPATCHED" && st !== "PARTIAL" && !r.isDeliveredZeroCodFee) {
        return false;
      }
      if (r.parcelStatus === "DELIVERED" && r.remainingDec.gt(0) && !r.hasProvenCustody) {
        return false;
      }
      return true;
    };
    return allOpenRows.filter((row) => {
      if (!isRowEligible(row)) return false;
      if (row.shipmentLeaderConsignmentId == null) return true;
      const allShipmentOpen = allOpenRows.filter(
        (sibling) => sibling.shipmentLeaderConsignmentId === row.shipmentLeaderConsignmentId,
      );
      return allShipmentOpen.every(isRowEligible);
    });
  }, [allOpenRows, isCompanyParty]);

  const companyAllPartyTargetRows = useMemo(
    () =>
      companyOpenReadyRows.filter(
        (row) => row.remainingDec.gt(0) || row.rawFeeDec.gt(0) || row.parcelStatus !== "DELIVERED",
      ),
    [companyOpenReadyRows],
  );

  const effectiveAllPartyRows =
    isCompanyParty && deliveredRows.length === 0 ? companyAllPartyTargetRows : deliveredRows;

  const useCompanyStatement =
    isCompanyParty &&
    ((settleScope === "SINGLE" && (singleNeedsConfirmFirst || (singleTargetRows.length === 0 && shipmentOpenRows.some((r) => r.rawFeeDec.gt(0))))) ||
      (settleScope === "ALL_PARTY" && deliveredRows.length === 0 && companyAllPartyTargetRows.length > 0));

  const useCommissionForSettlement = (
    partyQ.data as { useCommissionForSettlement?: boolean | null } | undefined
  )?.useCommissionForSettlement;

  const hasExplicitStatementDeductions = statementDeductions.trim().length > 0;
  const parsedStatementDeductions = hasExplicitStatementDeductions
    ? parseStatementAmount(statementDeductions)
    : null;
  const statementDeductionsInvalid =
    useCompanyStatement && hasExplicitStatementDeductions && parsedStatementDeductions == null;

  // حساب المتبقي والأجرة وصافي التوريد للطرد/الشحنة المستهدفة (تجميع الأجور على مستوى الدفعة دون سقف فردي لكل سطر)
  const singleGrossDueDec = useMemo(
    () => round2(singleTargetRows.reduce((sum, r) => sum.plus(r.remainingDec), D(0))),
    [singleTargetRows],
  );
  const singleFeePooling = useMemo(
    () =>
      poolBatchFeeWithholding({
        rows: shipmentOpenRows,
        collectedTotal: singleGrossDueDec,
        useCommissionForSettlement,
        explicitDeduction:
          useCompanyStatement && hasExplicitStatementDeductions
            ? (parsedStatementDeductions ?? D(0))
            : null,
      }),
    [
      shipmentOpenRows,
      singleGrossDueDec,
      useCommissionForSettlement,
      useCompanyStatement,
      hasExplicitStatementDeductions,
      parsedStatementDeductions,
    ],
  );
  const singleFeeExpectedDec = singleFeePooling.actualWithheldFromCod;
  const singleNetExpectedDec = singleFeePooling.netExpectedCash;

  // صافي التوريد لجميع طرود الجهة الجاهزة (تجميع الأجور على مستوى الدفعة 1:1 مع الخادم)
  const allPartyGrossDueDec = useMemo(
    () => round2(effectiveAllPartyRows.reduce((sum, r) => sum.plus(r.remainingDec), D(0))),
    [effectiveAllPartyRows],
  );
  const allPartyFeePooling = useMemo(
    () =>
      poolBatchFeeWithholding({
        rows: effectiveAllPartyRows,
        collectedTotal: allPartyGrossDueDec,
        useCommissionForSettlement,
        explicitDeduction:
          useCompanyStatement && hasExplicitStatementDeductions
            ? (parsedStatementDeductions ?? D(0))
            : null,
      }),
    [
      effectiveAllPartyRows,
      allPartyGrossDueDec,
      useCommissionForSettlement,
      useCompanyStatement,
      hasExplicitStatementDeductions,
      parsedStatementDeductions,
    ],
  );
  const allPartyFeeExpectedDec = allPartyFeePooling.actualWithheldFromCod;
  const allPartyNetExpectedDec = allPartyFeePooling.netExpectedCash;

  const activeGrossDueDec = settleScope === "SINGLE" ? singleGrossDueDec : allPartyGrossDueDec;
  const activeFeeExpectedDec = settleScope === "SINGLE" ? singleFeeExpectedDec : allPartyFeeExpectedDec;
  const activeAutoFeesDec =
    settleScope === "SINGLE" ? singleFeePooling.quotedTotal : allPartyFeePooling.quotedTotal;
  const activePayoutFeesDec =
    settleScope === "SINGLE" ? singleFeePooling.payoutFees : allPartyFeePooling.payoutFees;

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
    setStatementDeductions("");
    setPayRemainingFeesFromShift(false);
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
        const toast = formatCollectSuccessToast(submitted, res);
        notify.ok(toast.title, toast.description);
        try {
          const feesD = round2(Decimal.max(0, D(res.feesTotal ?? 0)));
          const extraD = round2(Decimal.max(0, D(res.deductionsTotal ?? 0)));
          const remFeeDueD = round2(Decimal.max(0, D(res.unpaidFeesRemaining ?? 0)));
          void printCompanyStatementReceipt(
            {
              companyName: submitted.partyLabel,
              statementNumber: res.statementNumber,
              remittanceNumber: res.remittanceNumber,
              deliveriesConfirmed: res.deliveriesConfirmed,
              statementConsignmentCount: submitted.payload.lines.length,
              collectedTotal: res.collectedTotal,
              feesTotal: res.feesTotal,
              extraDeductionsTotal: extraD.toFixed(2),
              deductionsTotal: round2(feesD.plus(extraD)).toFixed(2),
              ...(remFeeDueD.gt(0) ? { remainingFeeDueToCompany: remFeeDueD.toFixed(2) } : {}),
              ...((res as { feeTopupPaid?: string | null }).feeTopupPaid &&
              D((res as { feeTopupPaid?: string | null }).feeTopupPaid ?? 0).gt(0)
                ? { feeTopupPaid: round2(D((res as { feeTopupPaid?: string | null }).feeTopupPaid!)).toFixed(2) }
                : {}),
              ...(submitted.printLines?.length ? { lines: submitted.printLines } : {}),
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
        const toast = formatCollectSuccessToast(submitted, res);
        notify.ok(toast.title, toast.description);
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
    if (obligationsLoading || (!useCompanyStatement && expectedTotalDec.lte(0))) {
      notify.err("انتظر تحميل الذمة الحالية قبل تأكيد التوريد");
      return;
    }
    if (statementDeductionsInvalid) {
      notify.err("أدخل مبلغ أجور واستقطاعات الكشف بصيغة رقمية صحيحة (أو اتركه فارغاً)");
      return;
    }
    if (useCompanyStatement && activePayoutFeesDec.gt(0) && payRemainingFeesFromShift && !activeShift.data?.id) {
      notify.err("افتح وردية الاستقبال/الكاشير أولاً لصرف فرق أجور الكشف من درج مفتوح، أو اختر قيد الرصيد مستحقاً للشركة");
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
    const hasPositiveNet = expectedTotalDec.gt(0);
    if (hasPositiveNet && !tender.ready) {
      notify.err(tender.problem ?? "أكمل تأكيد دفعة البطاقة قبل الحفظ");
      return;
    }
    if (hasPositiveNet && tender.mode !== "CASH" && !countedDec.eq(expectedTotalDec)) {
      setCountedCash(expectedTotalStr);
      notify.err("مبلغ التسوية لا يطابق إجمالي دفعة البطاقة أو التقسيم؛ جرت إعادة مزامنته، أعد التأكيد");
      return;
    }
    if (
      hasPositiveNet &&
      tender.mode === "SPLIT" &&
      tender.payments?.length &&
      !round2(tender.payments.reduce((acc, l) => acc.plus(D(l.amount)), D(0))).eq(countedDec)
    ) {
      notify.err("مجموع أشطر التقسيم لا يطابق الصافي المتوقع للتوريد");
      return;
    }

    const tenderPayload = !hasPositiveNet
      ? {}
      : tender.mode === "SPLIT" && tender.payments?.length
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
        const scopedOpenRows = settleScope === "SINGLE" ? shipmentOpenRows : companyAllPartyTargetRows;
        const scopedPositiveRows = scopedOpenRows.filter((r) => r.remainingDec.gt(0));
        const scopedZeroRows = scopedOpenRows.filter(
          (r) => r.remainingDec.isZero() && (r.parcelStatus !== "DELIVERED" || r.rawFeeDec.gt(0)),
        );
        if (scopedPositiveRows.length === 0 && scopedZeroRows.length === 0) {
          throw new Error("لم يتم تحديد الإرساليات القابلة للتسوية");
        }
        const statementLines = [
          ...scopedPositiveRows.map((r) => ({
            consignmentId: r.id,
            collectedAmount: cleanMoneyStr(r.remainingDec),
            expectedDue: r.remainingDec.toFixed(2),
            expectedProven: round2(D(r.cashInCourierCustody ?? 0)).toFixed(2),
          })),
          ...scopedZeroRows.map((r) => ({
            consignmentId: r.id,
            collectedAmount: "0.00",
            expectedDue: "0.00",
            expectedProven: "0.00",
            ...(r.parcelStatus !== "DELIVERED" ? { zeroDeliveryConfirmed: true } : {}),
          })),
        ];
        const resolvedCollectBranchId =
          partyQ.data?.branchId ??
          (activeShift.data as { branchId?: number | null } | null)?.branchId ??
          me.data?.branchId ??
          undefined;
        const printLines: CompanyStatementLinePrintRow[] = [
          ...scopedPositiveRows.map((r) => ({
            reference:
              (r as { invoiceNumber?: string | null }).invoiceNumber ??
              (r as { orderNumber?: string | null }).orderNumber ??
              r.consignmentNumber ??
              `#${r.id}`,
            customerName: r.customerName ?? r.recipientName ?? null,
            codAmount: r.remainingDec.toFixed(2),
            feeAmount: r.rawFeeDec.gt(0) ? r.rawFeeDec.toFixed(2) : null,
            isFreeDelivery: Boolean((r as { deliveryFree?: boolean | null }).deliveryFree),
          })),
          ...scopedZeroRows.map((r) => ({
            reference:
              (r as { invoiceNumber?: string | null }).invoiceNumber ??
              (r as { orderNumber?: string | null }).orderNumber ??
              r.consignmentNumber ??
              `#${r.id}`,
            customerName: r.customerName ?? r.recipientName ?? null,
            codAmount: "0.00",
            feeAmount: r.rawFeeDec.gt(0) ? r.rawFeeDec.toFixed(2) : null,
            isFreeDelivery:
              Boolean((r as { deliveryFree?: boolean | null }).deliveryFree) ||
              (r.feeCollection === "SHOP" && r.rawFeeDec.gt(0)),
          })),
        ];
        await submitRemittance({
          kind: "COMPANY_STATEMENT",
          payload: {
            partyId: effectivePartyId,
            ...(resolvedCollectBranchId != null && Number(resolvedCollectBranchId) > 0
              ? { branchId: Number(resolvedCollectBranchId) }
              : {}),
            shiftType,
            ...(activeShift.data?.id &&
            (!hasPositiveNet || tender.hasCashLeg || (activePayoutFeesDec.gt(0) && payRemainingFeesFromShift))
              ? { targetShiftId: activeShift.data.id }
              : {}),
            statementNumber: statementNumber.trim(),
            ...(hasExplicitStatementDeductions && parsedStatementDeductions != null
              ? { deductionsTotal: parsedStatementDeductions.toFixed(2) }
              : {}),
            ...(activePayoutFeesDec.gt(0) && payRemainingFeesFromShift
              ? { payRemainingFeesFromShift: true }
              : {}),
            lines: statementLines,
            countedCash: cleanMoneyStr(countedDec),
            ...tenderPayload,
            clientRequestId,
          },
          partyLabel,
          printLines,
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
        const singleZeroFeeRows = shipmentOpenRows.filter((r) => r.remainingDec.isZero() && r.rawFeeDec.gt(0));
        lines = [
          ...singleTargetRows.map((r) => ({
            consignmentId: r.id,
            collectedAmount: cleanMoneyStr(r.remainingDec),
          })),
          ...singleZeroFeeRows.map((r) => ({
            consignmentId: r.id,
            collectedAmount: "0.00",
          })),
        ];
      } else {
        if (deliveredRows.length === 0) {
          try { remitWinRef.current?.close(); } catch { /* noop */ }
          remitWinRef.current = null;
          notify.err("لا توجد طرود مسلّمة بانتظار التوريد لهذه الجهة");
          return;
        }
        lines = deliveredRows.map((r) => ({
          consignmentId: r.id,
          collectedAmount: r.remainingDec.gt(0) ? cleanMoneyStr(r.remainingDec) : "0.00",
        }));
      }

      // الإبقاء على الأسطر الموجبة + طرود التوصيل المجاني (COD=0) ذات الأجرة غير المسواة
      const zeroFeeIds = new Set(allOpenRows.filter((r) => r.rawFeeDec.gt(0)).map((r) => r.id));
      const activeLines = lines.filter(
        (l) => D(l.collectedAmount).gt(0) || zeroFeeIds.has(l.consignmentId),
      );
      if (!activeLines.some((l) => D(l.collectedAmount).gt(0)) && countedDec.gt(0)) {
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
                <div className="flex flex-wrap items-center gap-1">
                  {!statementNumber.trim() && (
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      disabled={intentLocked}
                      onClick={() => setStatementNumber(generateAutoStatementNumber(effectivePartyId))}
                      className="h-7 px-2 text-xs font-bold text-primary"
                    >
                      توليد رقم تلقائي
                    </Button>
                  )}
                  <Button size="sm" variant="ghost" className="h-7 px-2 text-xs" asChild onClick={() => onOpenChange(false)}>
                    <Link href={`/delivery?tab=settlement&party=${effectivePartyId}`}>
                      فتح كشف التسوية التفصيلي
                    </Link>
                  </Button>
                </div>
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
              <div className="space-y-1">
                <Label htmlFor="company-statement-deductions" className="font-bold text-foreground block">
                  أجور واستقطاعات كشف الشركة (د.ع)
                </Label>
                <MoneyInput
                  id="company-statement-deductions"
                  value={statementDeductions}
                  disabled={intentLocked}
                  onChange={setStatementDeductions}
                  placeholder={activeAutoFeesDec.gt(0) ? fmt(cleanMoneyStr(activeAutoFeesDec)) : "0"}
                  className="h-9 bg-background"
                />
                {statementDeductionsInvalid && (
                  <p role="alert" className="text-destructive font-bold">
                    أدخل مبلغ أجور واستقطاعات الكشف بصيغة رقمية صحيحة.
                  </p>
                )}
              </div>
              {activePayoutFeesDec.gt(0) && (
                <div role="radiogroup" aria-label="معالجة الرصيد المستحق لشركة التوصيل" className="space-y-1.5 rounded-lg border border-[var(--sem-warn)]/45 bg-background p-2.5">
                  <p className="font-bold text-[var(--sem-warn)]">
                    صافي مستحق لشركة التوصيل: {fmt(cleanMoneyStr(activePayoutFeesDec))} د.ع
                  </p>
                  <label className="flex items-start gap-2 cursor-pointer">
                    <input
                      type="radio"
                      name="collect-dlg-fee-payout-mode"
                      checked={!payRemainingFeesFromShift}
                      disabled={intentLocked}
                      onChange={() => setPayRemainingFeesFromShift(false)}
                      className="mt-0.5"
                    />
                    <span>قيد الرصيد مستحقاً لشركة التوصيل دون سحب نقد الآن</span>
                  </label>
                  <label className="flex items-start gap-2 cursor-pointer">
                    <input
                      type="radio"
                      name="collect-dlg-fee-payout-mode"
                      checked={payRemainingFeesFromShift}
                      disabled={intentLocked}
                      onChange={() => setPayRemainingFeesFromShift(true)}
                      className="mt-0.5"
                    />
                    <span>صرف الفرق فوراً من درج الوردية المفتوحة</span>
                  </label>
                </div>
              )}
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
              statementDeductionsInvalid ||
              (useCompanyStatement && statementNumber.trim().length < 2) ||
              (!useCompanyStatement &&
                settleScope === "SINGLE" &&
                singleNeedsConfirmFirst &&
                (!confirmDeliveryFirst || !canConfirmDelivery)) ||
              isPending ||
              (expectedTotalDec.gt(0) && !tender.ready) ||
              (useCompanyStatement ? countedDec.lt(0) : countedDec.lte(0)) ||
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
