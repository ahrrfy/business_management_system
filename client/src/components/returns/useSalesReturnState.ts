import { useOperationPermission } from "@/hooks/useOperationPermission";
/**
 * SalesReturnPortal — المنفذ الأول: مرتجعات المبيعات (العملاء والتجزئة)
 *
 * يشمل:
 *  - مسح الباركود السريع وسلة المنتجات التفاعلية
 *  - الفاتورة الأصلية (اختيارية) مع زر فحص
 *  - العميل المرتبط بـ CRM (ذكي واختياري)
 *  - المسار المخزني للصنف: رجوع للرف (Restock) أو تالف مسجل خسارة (Damaged)
 *  - طرق الاسترداد المالي: نقدي (درج الكاشير)، بطاقة، أو رصيد متجر
 *  - طباعة حرارية فورية 80مم/58مم
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { D } from "@/lib/money";
import { invalidateFinancialQueries } from "@/lib/realtime/financialQueries";
import { notify } from "@/lib/notify";
import { confirm } from "@/lib/confirm";
import { trpc } from "@/lib/trpc";
import { useDebouncedValue } from "@/hooks/useDebouncedValue";
import {
  SalesReturnPortalProps,
  SalesCartItem,
  InspectedInvoice,
  SALES_RETURN_TREASURY_CHOICE,
} from "./salesReturnPortalTypes";

export function useSalesReturnState(props: SalesReturnPortalProps) {
  const { initialInvoiceNo, initialMode, onReturnSuccess } = props;

  const utils = trpc.useUtils();

  const queryClient = useQueryClient();

  const me = trpc.auth.me.useQuery();

  const operationPermission = useOperationPermission(
    "returns.executeSalesReturnCart",
  );

  const controlWithdrawPermission = useOperationPermission(
    "salesControl.withdraw",
  );

  const legacyWithdrawPermission = useOperationPermission(
    "returns.withdrawRequest",
  );

  const [clientRequestId, setClientRequestId] = useState(() =>
    crypto.randomUUID(),
  );

  const branches = trpc.branches.list.useQuery();

  const activeBranchId = me.data?.branchId
    ? Number(me.data.branchId)
    : Number(branches.data?.[0]?.id || 1);

  const [salesInvoiceNo, setSalesInvoiceNo] = useState(initialInvoiceNo ?? "");

  const debouncedInvoiceNo = useDebouncedValue(salesInvoiceNo.trim(), 400);

  const [salesCustomerName, setSalesCustomerName] = useState("");

  const [salesCustomerPhone, setSalesCustomerPhone] = useState("");

  const [salesCustomerId, setSalesCustomerId] = useState<number | null>(null);

  const [lastAddedId, setLastAddedId] = useState<string | null>(null);

  const [salesCustomerSearch, setSalesCustomerSearch] = useState("");

  const debouncedCustomerSearch = useDebouncedValue(
    salesCustomerSearch.trim(),
    300,
  );

  const customersQuery = trpc.customers.smartSearch.useQuery(
    { q: debouncedCustomerSearch, limit: 6 },
    { enabled: debouncedCustomerSearch.length >= 2 },
  );

  const [salesDisposition, setSalesDisposition] = useState<
    "RESTOCK" | "DAMAGED"
  >("RESTOCK");

  const [salesCart, setSalesCart] = useState<SalesCartItem[]>([]);

  const [salesRefundMethod, setSalesRefundMethod] = useState<
    "CASH" | "CARD" | "SPLIT" | "STORE_CREDIT" | "CREDIT_OFFSET"
  >("CASH");

  const [salesCardRef, setSalesCardRef] = useState("");
  const [splitCardAmount, setSplitCardAmount] = useState("");
  const [splitCashAmount, setSplitCashAmount] = useState("");

  const [salesReason, setSalesReason] = useState("");

  const openDrawersQ = trpc.returns.getOpenRefundDrawers.useQuery(undefined, {
    refetchInterval: false,
  });

  const [selectedShiftId, setSelectedShiftId] = useState<number | null>(null);

  const [inspectionSelection, setInspectedInvoice] =
    useState<InspectedInvoice | null>(null);

  const currentInspection = trpc.returns.inspectInvoiceForReturn.useQuery(
    { invoiceNumber: inspectionSelection?.invoiceNumber ?? "" },
    { enabled: inspectionSelection != null },
  );

  const inspectedInvoice = inspectionSelection
    ? (currentInspection.data ?? inspectionSelection)
    : null;

  const canUseTreasury =
    inspectedInvoice?.canUseTreasury ??
    Boolean(
      me.data?.role === "admin" ||
        me.data?.role === "manager" ||
        me.data?.isOwner,
    );

  const openDrawers = useMemo(() => {
    const sourceSet = new Set(inspectedInvoice?.sourceShiftIds ?? []);
    return (openDrawersQ.data ?? []).map((d) => ({
      ...d,
      isSourceShift: sourceSet.has(d.shiftId),
    }));
  }, [openDrawersQ.data, inspectedInvoice?.sourceShiftIds]);

  useEffect(() => {
    if (selectedShiftId != null) return;
    if (openDrawers.length > 0) {
      const sourceShift = openDrawers.find((d) => d.isSourceShift);
      const mine = openDrawers.find((d) => d.isMine);
      if (sourceShift && (canUseTreasury || sourceShift.isMine)) {
        setSelectedShiftId(sourceShift.shiftId);
      } else if (mine) {
        setSelectedShiftId(mine.shiftId);
      } else {
        setSelectedShiftId(openDrawers[0].shiftId);
      }
    } else if (canUseTreasury) {
      setSelectedShiftId(SALES_RETURN_TREASURY_CHOICE);
    }
  }, [openDrawers, selectedShiftId, canUseTreasury]);

  const invoiceState = trpc.returns.getInvoice.useQuery(
    { invoiceId: inspectedInvoice?.id ?? 0 },
    { enabled: inspectedInvoice != null },
  );

  const pending = invoiceState.data?.pendingRequest ?? null;

  useEffect(() => {
    setClientRequestId(crypto.randomUUID());
  }, [inspectedInvoice?.id]);

  const withdrawControl = trpc.salesControl.withdraw.useMutation();

  const withdrawLegacy = trpc.returns.withdrawRequest.useMutation();

  const withdrawing = withdrawControl.isPending || withdrawLegacy.isPending;

  const canWithdraw =
    pending?.isMine &&
    (pending.source === "CONTROL"
      ? controlWithdrawPermission.allowed
      : legacyWithdrawPermission.allowed);

  const invoiceStateBlockReason = !inspectedInvoice
    ? null
    : currentInspection.error
      ? currentInspection.error.message
      : !currentInspection.data
        ? "جارٍ التحقق من قيم الفاتورة الحالية…"
        : inspectionSelection?.id !== inspectedInvoice.id
          ? "تغيّرت نسخة الفاتورة؛ أعد فحصها لتحميل البنود الحالية."
          : salesCart.some((line) => {
                if (line.extraChargeId != null) {
                  const extra = inspectedInvoice.extraCharges?.lines.find(
                    (c) => c.chargeId === line.extraChargeId,
                  );
                  return !extra || D(line.unitPrice).gt(D(extra.remainingAmount));
                }
                const item = inspectedInvoice.items.find(
                  (item) => item.invoiceItemId === line.invoiceItemId,
                );
                const selectedItem = inspectionSelection?.items.find(
                  (item) => item.invoiceItemId === line.invoiceItemId,
                );
                return (
                  !item ||
                  line.quantity > item.remainingQuantity ||
                  !selectedItem ||
                  !D(
                    selectedItem.effectiveUnitPrice || selectedItem.unitPrice,
                  ).eq(item.effectiveUnitPrice || item.unitPrice)
                );
              })
            ? "تغيّرت بنود الفاتورة؛ أعد فحصها وراجع الكميات والأسعار قبل تأكيد المرتجع."
            : !invoiceState.data
              ? (invoiceState.error?.message ??
                "جارٍ التحقق من حالة الفاتورة وطلباتها…")
              : invoiceState.data.id !== inspectedInvoice.id
                ? "تغيّرت نسخة الفاتورة؛ أعد فحصها لتحميل البنود الحالية."
                : pending
                  ? `يوجد طلب معلّق #${pending.id}؛ عالجه قبل تنفيذ مرتجع جديد.`
                  : null;

  async function withdrawPending() {
    if (!pending?.isMine || !canWithdraw) return;
    if (
      !(await confirm({
        title: `سحب طلبي #${pending.id}`,
        description:
          "يُغلق الطلب السابق بلا حركة مال أو مخزون، ثم يمكنك مراجعة المرتجع الحالي وتنفيذه.",
        confirmText: "سحب طلبي",
        variant: "warning",
      }))
    )
      return;
    try {
      await (
        pending.source === "CONTROL" ? withdrawControl : withdrawLegacy
      ).mutateAsync({
        requestId: pending.id,
        reason: "سحب الطالب لإعادة إعداد المرتجع",
      });
      setClientRequestId(crypto.randomUUID());
      await invalidateFinancialQueries(queryClient, inspectedInvoice?.branchId);
      notify.ok("سُحب طلبك السابق؛ راجع المرتجع ثم أكّد تنفيذه.");
    } catch (error) {
      notify.err(error);
    }
  }
  return {
    initialInvoiceNo,
    initialMode,
    onReturnSuccess,
    utils,
    queryClient,
    me,
    operationPermission,
    controlWithdrawPermission,
    legacyWithdrawPermission,
    clientRequestId,
    setClientRequestId,
    branches,
    activeBranchId,
    salesInvoiceNo,
    setSalesInvoiceNo,
    debouncedInvoiceNo,
    salesCustomerName,
    setSalesCustomerName,
    salesCustomerPhone,
    setSalesCustomerPhone,
    salesCustomerId,
    setSalesCustomerId,
    lastAddedId,
    setLastAddedId,
    salesCustomerSearch,
    setSalesCustomerSearch,
    debouncedCustomerSearch,
    customersQuery,
    salesDisposition,
    setSalesDisposition,
    salesCart,
    setSalesCart,
    salesRefundMethod,
    setSalesRefundMethod,
    salesCardRef,
    setSalesCardRef,
    splitCardAmount,
    setSplitCardAmount,
    splitCashAmount,
    setSplitCashAmount,
    salesReason,
    setSalesReason,
    openDrawersQ,
    openDrawers,
    selectedShiftId,
    setSelectedShiftId,
    inspectionSelection,
    setInspectedInvoice,
    currentInspection,
    inspectedInvoice,
    invoiceState,
    pending,
    withdrawControl,
    withdrawLegacy,
    withdrawing,
    canWithdraw,
    invoiceStateBlockReason,
    withdrawPending,
  };
}
