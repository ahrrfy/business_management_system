/**
 * ReceptionHandoverPage - شاشة التسليم المباشر للزبون
 * المسار: /reception/handover
 * تُفتح من رأس شاشة الاستقبال — مسح باركود → تفاصيل → تحصيل نقدي ذري
 */
import { useCallback, useRef, useState } from "react";

import {
  ArrowLeftRight,
  BadgeDollarSign,
  Banknote,
  CheckCircle2,
  CreditCard,
  Package,
  FileWarning,
  Printer,
  RotateCcw,
  ScanLine,
  User,
  Wallet,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { D, fmt, fmtInt, round2 } from "@/lib/money";
import { notify } from "@/lib/notify";
import { trpc } from "@/lib/trpc";
import { confirm } from "@/lib/confirm";
import { useBarcodeScanner } from "@/hooks/useBarcodeScanner";
import { UnifiedSearchInput } from "@/components/search/UnifiedSearchInput";
import { PageHeader } from "@/components/PageHeader";
import { Card } from "@/components/ui/card";
import { resolveOrderLookupBarcode } from "@/lib/scanRouter";
import { PaymentReferenceField } from "@/components/pos/PaymentReferenceField";
import { getDeviceCode } from "@/lib/offline/outbox";
import { isPosPaymentMethodEnabled, posPaymentRejectionMessage } from "@shared/posPaymentPolicy";
import { summarizeTenderLegs, type TenderBreakdownLeg } from "@shared/tenderBreakdown";
import { SplitTenderButton } from "@/components/payments/SplitTenderButton";
import { useSplitTender } from "@/components/payments/useSplitTender";
import { paymentMethodLabel } from "@/lib/paymentMethod";
import { cn } from "@/lib/utils";
import { ManagerApprovalDialog } from "@/components/reception/ManagerApprovalDialog";
import { useReceptionBranchId } from "@/components/reception/ReceptionBranchGate";
import { CardBrandLogos } from "@/components/ui/CardBrandLogos";
import { useInvoiceReceiptPrinter } from "@/hooks/useInvoiceReceiptPrinter";
import { useInvoiceActionPermissions } from "@/hooks/useInvoiceActionPermissions";
import { preopenDocumentWindow, printReceipt } from "@/lib/printing/print";
import { invoiceToReceipt } from "@/lib/printing/invoiceReceipt";
import { printInvoicePaymentReceipt } from "@/lib/printing/cashierLifecycleReceipts";
import { SalesReturnDrawer } from "@/components/invoice/SalesReturnDrawer";
import { QuickCancelInvoiceDialog } from "@/components/invoice/QuickCancelInvoiceDialog";
import { WorkOrderQuickCancelDialog } from "@/components/workOrders/WorkOrderQuickCancelDialog";
import ReverseDeliveryRequestDialog from "@/components/workOrders/ReverseDeliveryRequestDialog";
import { ReclassifyDeliveryDialog } from "@/components/workOrders/ReclassifyDeliveryDialog";
import { workOrderDetailOperationAccess } from "@/lib/workOrderDetailOperationAccess";
import { workOrderStatusLabel } from "@shared/workOrderStatus";
import { isPartialDispatchRejection } from "@shared/partialDispatch";

const PAYMENT_METHODS = [
  { v: "CASH", label: "نقدي", icon: Banknote },
  { v: "CARD", label: "بطاقة", icon: CreditCard },
] as const;
type ReceptionHandoverMethod = (typeof PAYMENT_METHODS)[number]["v"];

interface SiblingWorkOrder {
  id: number;
  orderNumber: string;
  title: string;
  status: string;
  salePrice: string;
  deposit: string | null;
  extraTotal?: string | null;
  extraPaid?: string | null;
  extraUnpaid?: string | null;
  hasDelivery: boolean;
  customerName: string | null;
  customerPhone: string | null;
  customerCreditPolicy?: "NO_CUSTOMER" | "CASH_ONLY" | "CREDIT_ELIGIBLE" | null;
  creditDirectAllowed?: boolean;
  creditBlockReason?: string | null;
}

interface ScannedOrder {
  id: number;
  kind?: "workOrder" | "invoice" | "onlineOrder";
  alreadyCompleted?: boolean;
  nonReadyStatus?: string;
  linkedInvoiceId?: number | null;
  sourceType?: string | null;
  hasDelivery?: boolean;
  deliveryAddress?: string | null;
  deliveryPhone?: string | null;
  deliveryCost?: string | null;
  orderNumber: string;
  title: string | null;
  customerName: string | null;
  customerPhone: string | null;
  salePrice: string;
  deposit: string | null;
  extraTotal?: string | null;
  extraPaid?: string | null;
  extraUnpaid?: string | null;
  receptionCollectible?: boolean;
  paymentMode?: "PREPAID" | "COD" | "CREDIT" | null;
  customerCreditPolicy?: "NO_CUSTOMER" | "CASH_ONLY" | "CREDIT_ELIGIBLE" | null;
  creditDirectAllowed?: boolean;
  creditBlockReason?: string | null;
}

function siblingToScanned(item: SiblingWorkOrder, fallbackCustomer?: { name?: string | null; phone?: string | null }): ScannedOrder {
  return {
    id: item.id,
    kind: "workOrder",
    hasDelivery: item.hasDelivery,
    orderNumber: item.orderNumber,
    title: item.title,
    customerName: item.customerName ?? fallbackCustomer?.name ?? null,
    customerPhone: item.customerPhone ?? fallbackCustomer?.phone ?? null,
    salePrice: item.salePrice,
    deposit: item.deposit,
    extraTotal: item.extraTotal ?? null,
    extraPaid: item.extraPaid ?? null,
    extraUnpaid: item.extraUnpaid ?? null,
    customerCreditPolicy: item.customerCreditPolicy ?? null,
    creditDirectAllowed: item.creditDirectAllowed ?? false,
    creditBlockReason: item.creditBlockReason ?? null,
  };
}

export default function ReceptionHandoverPage() {
  const [scanned, setScanned] = useState<ScannedOrder | null>(null);
  const [siblingOrders, setSiblingOrders] = useState<SiblingWorkOrder[]>([]);
  const [manualInput, setManualInput] = useState("");
  const [method, setMethod] = useState<ReceptionHandoverMethod>("CASH");
  const [reference, setReference] = useState("");
  const [externalAttempt, setExternalAttempt] = useState<{
    attemptId: number | null;
    requestId: string;
    deviceId: string;
    fingerprint: string;
    confirmed: boolean;
  } | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const [showDebtApproval, setShowDebtApproval] = useState(false);
  const utils = trpc.useUtils();

  const me = trpc.auth.me.useQuery();
  const branchId = useReceptionBranchId(me.data?.branchId);
  const { printAuthorizedDocument } = useInvoiceReceiptPrinter(me.data, me.data?.id);
  const printHandoverInvoice = useCallback(async (invoiceId: number, reprint: boolean, win: Window | null) => {
    try {
      const inv = await utils.sales.get.fetch({ invoiceId });
      if (!inv) { try { win?.close(); } catch { /* noop */ } return; }
      await printAuthorizedDocument(invoiceId, "THERMAL", reprint, () => printReceipt(invoiceToReceipt(inv), { into: win }));
    } catch { try { win?.close(); } catch { /* noop */ } }
  }, [utils.sales.get, printAuthorizedDocument]);
  const { canReprint, canReturnInvoice, canCancelInvoice, canReverseWorkOrder } = useInvoiceActionPermissions(me.data);
  const { canOpenCancellation: canCancelWorkOrder } = workOrderDetailOperationAccess(me.data);
  const [returnInvoiceId, setReturnInvoiceId] = useState<number | null>(null);
  const [cancelInvoiceId, setCancelInvoiceId] = useState<number | null>(null);
  const [cancelWorkOrderId, setCancelWorkOrderId] = useState<number | null>(null);
  const [reverseWorkOrder, setReverseWorkOrder] = useState<{ id: number; orderNumber: string; title: string | null } | null>(null);
  const [showReclassify, setShowReclassify] = useState(false);
  const setDeliveryMethodMut = trpc.workOrders.setDeliveryMethod.useMutation();
  const feeHeldQ = trpc.workOrders.deliveryFeeHeld.useQuery(
    { workOrderId: scanned?.kind === "workOrder" ? scanned.id : 0 },
    { enabled: Boolean(scanned?.kind === "workOrder" && scanned.hasDelivery && !scanned.alreadyCompleted && !scanned.nonReadyStatus), staleTime: 0 },
  );
  const deliverPrintRef = useRef<{ win: Window | null; order: ScannedOrder; amountPaid: string; method: string; reference: string | null; payments?: TenderBreakdownLeg[] } | null>(null);
  const collectPrintRef = useRef<{ win: Window | null; order: ScannedOrder; amountPaid: string; method: string; reference: string | null; payments?: TenderBreakdownLeg[] } | null>(null);
  // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
  const shiftQ = trpc.shifts.current.useQuery(
    { branchId: branchId!, shiftType: "RECEPTION" },
    { enabled: !!branchId },
  );
  const shift = shiftQ.data ?? null;

  const initiateExternal = trpc.reception.initiateExternalPayment.useMutation();
  const confirmExternal = trpc.reception.confirmExternalPayment.useMutation();
  const effectiveBranchForSplit = shift?.branchId ?? branchId ?? null;
  const splitTender = useSplitTender({ branchId: effectiveBranchForSplit, ownerId: me.data?.id, sessionKey: scanned ? `handover:${scanned.kind ?? "wo"}:${scanned.id}` : "handover:idle", channel: "SALES_COLLECTION", station: "RECEPTION", canConfirm: true, disabled: !scanned || !effectiveBranchForSplit });
  const resetPaymentFields = useCallback((committed = false) => { setMethod("CASH"); setReference(""); setExternalAttempt(null); splitTender.reset(committed); }, []);

  // ─── مسح الباركود ────────────────────────────────────────────────────────

  const lookupOrder = useCallback(
    async (raw: string) => {
      const orderNumber = resolveOrderLookupBarcode(raw);
      if (!orderNumber) return;
      try {
        const fetched = await utils.workOrders.getByNumber.fetch({ orderNumber });
        if (!fetched) { notify.err("طلب أو فاتورة غير موجودة: " + orderNumber); return; }
        const wo = fetched as typeof fetched & {
          siblingWorkOrders?: SiblingWorkOrder[];
          activeConsignment?: {
            id: number;
            consignmentNumber: string;
            partyName: string | null;
            parcelStatus: string;
          } | null;
        };
        const readyPickupSiblings = (wo.siblingWorkOrders ?? []).filter((s) => s.status === "READY" && !s.hasDelivery);

        if (wo.kind === "onlineOrder") {
          notify.info(`طلب متجر إلكتروني #${wo.orderNumber} — استخدم شاشة سير عمل التوصيل للإسناد أو التسليم`);
          setManualInput("");
          return;
        }

        if (
          wo.activeConsignment &&
          !["DELIVERED", "RETURNED", "CANCELLED"].includes(wo.activeConsignment.parcelStatus)
        ) {
          notify.warn(
            `المستند مرتبط بإرسالية توصيل نشطة (#${wo.activeConsignment.consignmentNumber}${wo.activeConsignment.partyName ? ` — ${wo.activeConsignment.partyName}` : ""})؛ ألغِ الإسناد أو حصّل عبر التوصيل أولاً`,
          );
          setManualInput("");
          return;
        }

        if (wo.kind === "workOrder") {
          const linkedExtra = wo.linkedInvoice as { extraTotal?: string | null; extraPaid?: string | null; extraUnpaid?: string | null } | null;
          const woExtra = wo as { extraTotal?: string | null; extraPaid?: string | null; extraUnpaid?: string | null };
          const extraFields = {
            extraTotal: linkedExtra?.extraTotal ?? woExtra.extraTotal ?? null,
            extraPaid: linkedExtra?.extraPaid ?? woExtra.extraPaid ?? null,
            extraUnpaid: linkedExtra?.extraUnpaid ?? woExtra.extraUnpaid ?? null,
          };
          if (wo.status === "DELIVERED") {
            if (wo.linkedInvoice?.isUnsettled) {
              notify.info(`الطلب #${wo.orderNumber} مسلّم مسبقاً وله متبقٍ غير مستحصل (${fmt(wo.linkedInvoice.remaining)} د.ع) على فاتورة #${wo.linkedInvoice.invoiceNumber}. تم تحويل الشاشة لتحصيله الآن.`);
              setSiblingOrders(readyPickupSiblings);
              setScanned({
                id: wo.linkedInvoice.id,
                kind: "invoice",
                orderNumber: wo.linkedInvoice.invoiceNumber,
                title: `تحصيل متبقي طلب ${wo.orderNumber} (فاتورة #${wo.linkedInvoice.invoiceNumber})`,
                customerName: wo.customerName,
                customerPhone: wo.customerPhone,
                salePrice: wo.linkedInvoice.total,
                deposit: wo.linkedInvoice.paidAmount,
                ...extraFields,
              });
              setManualInput("");
              resetPaymentFields();
              return;
            }
            if (readyPickupSiblings.length > 0) {
              const firstReady = readyPickupSiblings[0]!;
              setSiblingOrders(readyPickupSiblings);
              setScanned(siblingToScanned(firstReady, { name: wo.customerName, phone: wo.customerPhone }));
              setManualInput("");
              resetPaymentFields();
              return;
            }
            setSiblingOrders([]);
            setScanned({ id: wo.id, kind: "workOrder", alreadyCompleted: true, linkedInvoiceId: wo.linkedInvoice?.id ?? null, orderNumber: wo.orderNumber, title: wo.title, customerName: wo.customerName, customerPhone: wo.customerPhone, salePrice: wo.linkedInvoice ? wo.linkedInvoice.total : wo.salePrice, deposit: wo.linkedInvoice ? wo.linkedInvoice.paidAmount : (wo.deposit ?? wo.salePrice), ...extraFields });
            setManualInput("");
            resetPaymentFields();
            return;
          }
          if (wo.status !== "READY") {
            if (readyPickupSiblings.length > 0) {
              const firstReady = readyPickupSiblings[0]!;
              notify.info(`البند #${wo.orderNumber} حالته «${workOrderStatusLabel(wo.status)}» — فُتح البند الجاهز #${firstReady.orderNumber} ضمن نفس الوصل.`);
              setSiblingOrders(readyPickupSiblings);
              setScanned(siblingToScanned(firstReady, { name: wo.customerName, phone: wo.customerPhone }));
              setManualInput("");
              resetPaymentFields();
              return;
            }
            if (wo.status === "CANCELLED") { notify.err("هذا الطلب ملغى مسبقاً"); return; }
            setSiblingOrders([]);
            setScanned({ id: wo.id, kind: "workOrder", nonReadyStatus: wo.status, orderNumber: wo.orderNumber, title: wo.title, customerName: wo.customerName, customerPhone: wo.customerPhone, salePrice: wo.linkedInvoice ? wo.linkedInvoice.total : wo.salePrice, deposit: wo.linkedInvoice ? wo.linkedInvoice.paidAmount : wo.deposit, ...extraFields });
            setManualInput("");
            resetPaymentFields();
            return;
          }

          const effectiveWoSalePrice = wo.linkedInvoice
            ? wo.linkedInvoice.total
            : wo.salePrice;
          const effectiveWoDeposit = wo.linkedInvoice
            ? wo.linkedInvoice.paidAmount
            : wo.deposit;
          const selfAsSibling: SiblingWorkOrder = {
            id: wo.id,
            orderNumber: wo.orderNumber,
            title: wo.title,
            status: wo.status,
            salePrice: effectiveWoSalePrice,
            deposit: effectiveWoDeposit,
            ...extraFields,
            hasDelivery: Boolean((wo as { hasDelivery?: boolean }).hasDelivery),
            customerName: wo.customerName,
            customerPhone: wo.customerPhone,
          };
          const mergedSiblings = !selfAsSibling.hasDelivery
            ? [
                selfAsSibling,
                ...readyPickupSiblings.filter((s) => s.id !== selfAsSibling.id),
              ]
            : readyPickupSiblings;
          setSiblingOrders(mergedSiblings);
          setScanned({
            id: wo.id,
            kind: "workOrder",
            linkedInvoiceId: wo.linkedInvoice?.id ?? (wo as { invoiceId?: number | null }).invoiceId ?? null,
            hasDelivery: selfAsSibling.hasDelivery,
            deliveryAddress: (wo as { deliveryAddress?: string | null }).deliveryAddress ?? null,
            deliveryPhone: (wo as { deliveryPhone?: string | null }).deliveryPhone ?? null,
            deliveryCost: (wo as { deliveryCost?: string | null }).deliveryCost ?? null,
            orderNumber: wo.orderNumber,
            title: wo.title,
            customerName: wo.customerName,
            customerPhone: wo.customerPhone,
            salePrice: effectiveWoSalePrice,
            deposit: effectiveWoDeposit,
            customerCreditPolicy: (wo as { customerCreditPolicy?: ScannedOrder["customerCreditPolicy"] }).customerCreditPolicy ?? null,
            creditDirectAllowed: Boolean((wo as { creditDirectAllowed?: boolean }).creditDirectAllowed),
            creditBlockReason: (wo as { creditBlockReason?: string | null }).creditBlockReason ?? null,
            ...extraFields,
          });
          setManualInput("");
          resetPaymentFields();
          return;
        } else if (wo.kind === "invoice") {
          if (wo.status === "CANCELLED") {
            notify.err("هذه الفاتورة ملغاة ولا يمكن تسليمها");
            return;
          }
          if (wo.status === "RETURNED") {
            notify.err("هذه الفاتورة مرتجعة بالكامل ولا يمكن تسليمها");
            return;
          }
          if (wo.status === "SUPERSEDED") {
            notify.err("هذه الفاتورة مستبدلة بفاتورة مصححة ولا تقبل التسليم أو التحصيل");
            return;
          }
          const invExtra = wo as { extraTotal?: string | null; extraPaid?: string | null; extraUnpaid?: string | null };
          const rem = round2(D(wo.salePrice).minus(D(wo.deposit ?? "0")));
          if (rem.lte(0)) {
            if (readyPickupSiblings.length > 0) {
              const firstReady = readyPickupSiblings[0]!;
              setSiblingOrders(readyPickupSiblings);
              setScanned(siblingToScanned(firstReady, { name: wo.customerName, phone: wo.customerPhone }));
              setManualInput("");
              resetPaymentFields();
              return;
            }
            if (wo.status === "PAID") {
              setSiblingOrders([]);
              setScanned({ id: wo.id, kind: "invoice", alreadyCompleted: true, sourceType: (wo as { sourceType?: string | null }).sourceType ?? null, orderNumber: wo.orderNumber, title: wo.title, customerName: wo.customerName, customerPhone: wo.customerPhone, salePrice: wo.salePrice, deposit: wo.deposit, extraTotal: invExtra.extraTotal ?? null, extraPaid: invExtra.extraPaid ?? null, extraUnpaid: invExtra.extraUnpaid ?? null });
              setManualInput("");
              resetPaymentFields();
              return;
            }
          }
          setSiblingOrders(readyPickupSiblings);
        } else {
          setSiblingOrders([]);
        }

        const woExtraAny = wo as {
          extraTotal?: string | null;
          extraPaid?: string | null;
          extraUnpaid?: string | null;
          receptionCollectible?: boolean;
          paymentMode?: "PREPAID" | "COD" | "CREDIT" | null;
          customerCreditPolicy?: ScannedOrder["customerCreditPolicy"];
          creditDirectAllowed?: boolean;
          creditBlockReason?: string | null;
        };
        setScanned({
          id: wo.id,
          kind: wo.kind ?? "workOrder",
          sourceType: (wo as { sourceType?: string | null }).sourceType ?? null,
          orderNumber: wo.orderNumber,
          title: wo.title,
          customerName: wo.customerName,
          customerPhone: wo.customerPhone,
          salePrice: wo.salePrice,
          deposit: wo.deposit,
          extraTotal: woExtraAny.extraTotal ?? null,
          extraPaid: woExtraAny.extraPaid ?? null,
          extraUnpaid: woExtraAny.extraUnpaid ?? null,
          receptionCollectible: woExtraAny.receptionCollectible,
          paymentMode: woExtraAny.paymentMode ?? null,
          customerCreditPolicy: woExtraAny.customerCreditPolicy ?? null,
          creditDirectAllowed: Boolean(woExtraAny.creditDirectAllowed),
          creditBlockReason: woExtraAny.creditBlockReason ?? null,
        });
        setManualInput("");
        resetPaymentFields();
      } catch (e) {
        notify.err(e, "تعذّر جلب الطلب");
      }
    },
    [utils, resetPaymentFields],
  );

  useBarcodeScanner(
    useCallback(
      async (raw: string) => { if (!scanned) await lookupOrder(raw); },
      [scanned, lookupOrder],
    ),
    { enabled: !scanned },
  );

  // ─── تسليم ────────────────────────────────────────────────────────────────

  const advanceOrClearAfterHandover = useCallback(
    (deliveredWorkOrderId: number | null, successTitle: string) => {
      const nextSiblings =
        deliveredWorkOrderId != null
          ? siblingOrders.filter((s) => s.id !== deliveredWorkOrderId)
          : siblingOrders;
      setSiblingOrders(nextSiblings);
      resetPaymentFields(true);
      void utils.workOrders.invalidate();
      void shiftQ.refetch();

      const switchedToOtherReadySibling =
        deliveredWorkOrderId != null &&
        scanned?.kind === "workOrder" &&
        scanned.id !== deliveredWorkOrderId &&
        nextSiblings.some((s) => s.id === scanned.id);

      if (switchedToOtherReadySibling) {
        notify.ok(successTitle);
      } else if (nextSiblings.length > 0) {
        const nextItem = nextSiblings[0]!;
        notify.ok(
          successTitle,
          `انتقل تلقائياً إلى البند الجاهز التالي #${nextItem.orderNumber}`,
        );
        setScanned(siblingToScanned(nextItem));
      } else {
        notify.ok(successTitle);
        setScanned(null);
        inputRef.current?.focus();
      }
    },
    [siblingOrders, scanned, resetPaymentFields, utils.workOrders, shiftQ],
  );

  const deliverMut = trpc.workOrders.deliver.useMutation({
    onSuccess: (res, vars) => {
      const snap = deliverPrintRef.current;
      deliverPrintRef.current = null;
      if (snap) {
        const invId = Number((res as { invoiceId?: number } | null)?.invoiceId ?? 0);
        if (invId > 0) {
          void printHandoverInvoice(invId, false, snap.win);
        } else {
          const remAfter = round2(D(snap.order.salePrice).minus(D(snap.order.deposit ?? "0")).minus(D(snap.amountPaid)));
          void printInvoicePaymentReceipt(
            {
              invoiceNumber: (res as { invoiceNumber?: string } | null)?.invoiceNumber ?? snap.order.orderNumber,
              customerName: snap.order.customerName,
              customerPhone: snap.order.customerPhone,
              invoiceTotal: snap.order.salePrice,
              paidBefore: snap.order.deposit ?? "0",
              amountPaid: snap.amountPaid,
              remainingAfter: (remAfter.gt(0) ? remAfter : D(0)).toFixed(2),
              paymentMethod: snap.method,
              reference: snap.reference,
              payments: snap.payments,
              shiftId: shift?.id ?? null,
              cashierName: me.data?.name ?? null,
            },
            snap.win ? { into: snap.win } : undefined,
          );
        }
      }
      const deliveredId = vars.workOrderId;
      const deliveredOrderNumber =
        snap?.order.orderNumber ??
        siblingOrders.find((s) => s.id === vars.workOrderId)?.orderNumber ??
        (scanned?.kind === "workOrder" && scanned.id === vars.workOrderId
          ? scanned.orderNumber
          : String(vars.workOrderId));
      advanceOrClearAfterHandover(
        deliveredId,
        "تمّ تسليم طلب #" + deliveredOrderNumber,
      );
    },
    onError: async (e, vars) => {
      try { deliverPrintRef.current?.win?.close(); } catch { /* noop */ }
      deliverPrintRef.current = null;
      if (isPartialDispatchRejection(e) && !vars.partialDispatchConfirmed && scanned) {
        const confirmPartial = await confirm({
          variant: "warning",
          title: "تأكيد تسليم بند قبل اكتمال بقية الوصل",
          description: `${e.message}\n\nهل تريد تسليم هذا البند الجاهز الآن وبقاء البنود الأخرى قيد التحضير؟`,
          confirmText: "تأكيد التسليم الجزئي",
        });
        if (confirmPartial) {
          deliverPrintRef.current = {
            win: preopenDocumentWindow(),
            order: scanned,
            amountPaid: vars.payment?.amount ?? "0.00",
            method: vars.payment?.method ?? "CASH",
            reference: vars.payment?.reference ?? null,
          };
          deliverMut.mutate({ ...vars, partialDispatchConfirmed: true });
        }
        return;
      }
      notify.err(e, "تعذّر التسليم");
    },
  });

  const collectInvoiceMut = trpc.reception.collectOnInvoice.useMutation({
    onSuccess: () => {
      const snap = collectPrintRef.current;
      collectPrintRef.current = null;
      if (snap) {
        void printInvoicePaymentReceipt(
          {
            invoiceNumber: snap.order.orderNumber,
            customerName: snap.order.customerName,
            customerPhone: snap.order.customerPhone,
            invoiceTotal: snap.order.salePrice,
            paidBefore: snap.order.deposit ?? "0",
            amountPaid: snap.amountPaid,
            remainingAfter: "0.00",
            paymentMethod: snap.method,
            reference: snap.reference,
            payments: snap.payments,
            shiftId: shift?.id ?? null,
            cashierName: me.data?.name ?? null,
          },
          snap.win ? { into: snap.win } : undefined,
        );
      }
      advanceOrClearAfterHandover(
        null,
        "تمّ تحصيل الفاتورة #" + (snap?.order.orderNumber ?? scanned?.orderNumber ?? "") + " وتسليمها بنجاح",
      );
    },
    onError: (e) => {
      try { collectPrintRef.current?.win?.close(); } catch { /* noop */ }
      collectPrintRef.current = null;
      notify.err(e, "تعذّر تحصيل الفاتورة");
    },
  });

  const convertInvoiceToCreditMut = trpc.reception.convertHandoverInvoiceToCredit.useMutation({
    onSuccess: (res) => {
      const invId = res.invoiceId;
      const win = preopenDocumentWindow();
      void printHandoverInvoice(invId, canReprint, win);
      advanceOrClearAfterHandover(
        null,
        `تم ترحيل متبقي الفاتورة #${res.invoiceNumber} (${fmt(res.remainingAmount)} د.ع) إلى ذمة العميل الآجل`,
      );
    },
    onError: (e) => {
      notify.err(e, "تعذّر تحويل الفاتورة إلى آجل");
    },
  });

  async function executeCreditHandover(approval?: Parameters<typeof deliverMut.mutate>[0]["managerApproval"]) {
    if (!scanned || !remainingDue) return;
    if (scanned.kind === "invoice") {
      convertInvoiceToCreditMut.mutate({
        invoiceId: scanned.id,
        managerApproval: approval,
      });
      return;
    }
    const needsAutoPickupConversion = Boolean(scanned.hasDelivery);
    if (needsAutoPickupConversion && Number(feeHeldQ.data?.net ?? "0") > 0) {
      setShowReclassify(true);
      return;
    }
    const win = preopenDocumentWindow();
    if (needsAutoPickupConversion) {
      try {
        await setDeliveryMethodMut.mutateAsync({ workOrderId: scanned.id, hasDelivery: false });
        setScanned((prev) => (prev ? { ...prev, hasDelivery: false } : prev));
      } catch (err) {
        try { win?.close(); } catch { /* noop */ }
        notify.err(err, "تعذّر تحويل الطلب لاستلام مباشر");
        return;
      }
    }
    deliverPrintRef.current = {
      win,
      order: scanned,
      amountPaid: "0.00",
      method: "CASH",
      reference: null,
    };
    deliverMut.mutate({
      workOrderId: scanned.id,
      addToCustomerDebt: true,
      ...(approval ? { managerApproval: approval } : {}),
      clientRequestId: crypto.randomUUID(),
    });
  }

  const remaining = scanned
    ? round2(D(scanned.salePrice).minus(D(scanned.deposit ?? "0")))
    : null;
  const remainingDue = remaining && remaining.gt(0) ? remaining : null;
  const needsShift = remainingDue !== null;
  const needRef = method !== "CASH";
  const normalizedAmount = remainingDue ? remainingDue.toFixed(2) : "0.00";
  const effectiveBranchId = shift?.branchId ?? branchId ?? null;
  const externalFingerprint = effectiveBranchId
    ? `SALES_COLLECTION|${effectiveBranchId}|${method}|${normalizedAmount}|${reference.trim()}`
    : "";
  const externalConfirmed =
    method === "CASH" ||
    (externalAttempt?.confirmed === true &&
      Boolean(externalFingerprint) &&
      externalAttempt.fingerprint === externalFingerprint);

  async function confirmReceptionExternalPayment() {
    const normalizedRef = reference.trim();
    if (!normalizedRef || !remainingDue || method === "CASH" || !effectiveBranchId) return;
    try {
      const prior =
        externalAttempt?.fingerprint === externalFingerprint
          ? externalAttempt
          : null;
      const deviceId = prior?.deviceId ?? (await getDeviceCode());
      const requestId = prior?.requestId ?? crypto.randomUUID();
      let attemptId = prior?.attemptId ?? null;
      if (attemptId == null) {
        const initiated = await initiateExternal.mutateAsync({
          branchId: effectiveBranchId,
          channel: "SALES_COLLECTION",
          method,
          amount: normalizedAmount,
          reference: normalizedRef,
          requestId,
          deviceId,
        });
        attemptId = initiated.attemptId;
        setExternalAttempt({
          attemptId,
          requestId,
          deviceId,
          fingerprint: externalFingerprint,
          confirmed: false,
        });
      }
      await confirmExternal.mutateAsync({
        branchId: effectiveBranchId,
        channel: "SALES_COLLECTION",
        attemptId,
        deviceId,
      });
      setExternalAttempt({
        attemptId,
        requestId,
        deviceId,
        fingerprint: externalFingerprint,
        confirmed: true,
      });
      notify.ok(
        "تأكّد الدفع الخارجي",
        `ثُبّت المرجع ${normalizedRef} وأصبح جاهزاً للاستهلاك.`,
      );
    } catch (error) {
      notify.err(error, "تعذّر تأكيد الدفع الخارجي");
    }
  }

  async function handleHandover() {
    if (!scanned) return;
    const remainingVal = round2(D(scanned.salePrice).minus(D(scanned.deposit ?? "0")));
    if (remainingVal.gt(0) && !shift) {
      notify.err("لا توجد وردية استقبال مفتوحة لتحصيل المبلغ المتبقي");
      return;
    }
    const docLabel = scanned.kind === "invoice" ? "الفاتورة" : "الطلب";
    const splitRes = remainingVal.gt(0) && splitTender.active ? splitTender.appliedPayments(remainingVal.toFixed(2)) : null;
    if (remainingVal.gt(0) && splitTender.active) {
      if (!splitRes) { notify.err(splitTender.problem(remainingVal.toFixed(2)) ?? "أكمل تأكيد الدفعات المقسّمة أولاً"); return; }
      if (!D(splitRes.appliedAmount).eq(remainingVal)) { notify.err(`مجموع الدفعات المقسّمة يجب أن يغطي المتبقي (${fmt(remainingVal.toFixed(2))} د.ع)`); return; }
    }
    const adjustedSplitLegs = splitRes?.legs;
    const splitSummary = adjustedSplitLegs ? summarizeTenderLegs(adjustedSplitLegs) : null;
    const payLabel = splitSummary?.isSplit ? `مقسّم (${splitSummary.compactSummaryAr})` : method === "CASH" ? "نقداً" : `بـ${paymentMethodLabel(method)}`;

    if (remainingVal.gt(0) && !splitTender.active && method !== "CASH") {
      if (!reference.trim()) { notify.err("مرجع العملية مطلوب لدفعة غير نقدية"); return; }
      if (!externalConfirmed) { notify.err("يجب تأكيد الدفع الخارجي أولاً قبل التسليم"); return; }
    }

    const needsAutoPickupConversion = scanned.kind === "workOrder" && Boolean(scanned.hasDelivery);
    if (needsAutoPickupConversion && Number(feeHeldQ.data?.net ?? "0") > 0) {
      setShowReclassify(true);
      return;
    }

    const ok = await confirm({
      title: "تأكيد التسليم المباشر",
      description: [
        `${docLabel}: #${scanned.orderNumber}`,
        "العميل: " + (scanned.customerName ?? scanned.customerPhone ?? "غير محدد"),
        needsAutoPickupConversion ? "سيُحوَّل الطلب تلقائياً من «توصيل» إلى «استلام مباشر بالفرع»." : "",
        remainingVal.gt(0)
          ? `يُحصَّل الآن: ${fmt(remainingVal.toFixed(2))} د.ع ${payLabel}`
          : "مدفوع بالكامل مسبقاً",
        method !== "CASH" && reference.trim() ? `المرجع: ${reference.trim()}` : "",
      ].filter(Boolean).join("\n"),
      confirmText: remainingVal.gt(0)
        ? `سلّم وحصّل ${fmt(remainingVal.toFixed(2))} د.ع`
        : "تسليم",
    });
    if (!ok) return;

    if (scanned.kind === "invoice") {
      if (remainingVal.gt(0)) {
        const effMethod = splitSummary?.isSplit ? "MIXED" : (adjustedSplitLegs?.[0]?.method ?? method);
        const singleSplit = splitRes?.singleLeg ?? null;
        collectPrintRef.current = { win: preopenDocumentWindow(), order: scanned, amountPaid: remainingVal.toFixed(2), method: effMethod, reference: splitSummary ? (splitSummary.cardReferences.join("، ") || null) : (method !== "CASH" ? reference.trim() : null), payments: adjustedSplitLegs };
        collectInvoiceMut.mutate({
          invoiceId: scanned.id, amount: remainingVal.toFixed(2),
          method: singleSplit ? singleSplit.method : (adjustedSplitLegs ? "CASH" : method),
          reference: singleSplit ? singleSplit.reference : (!adjustedSplitLegs && method !== "CASH" ? reference.trim() : undefined),
          ...(adjustedSplitLegs ? { payments: adjustedSplitLegs, ...(singleSplit && singleSplit.method !== "CASH" ? { externalPaymentAttemptId: singleSplit.externalPaymentAttemptId, externalPaymentDeviceId: singleSplit.externalPaymentDeviceId } : {}) }
            : method === "CASH" ? {} : { externalPaymentAttemptId: externalAttempt?.attemptId ?? undefined, externalPaymentDeviceId: externalAttempt?.deviceId ?? undefined }),
          clientRequestId: crypto.randomUUID(),
        } as Parameters<typeof collectInvoiceMut.mutate>[0]);
      } else {
        const win = preopenDocumentWindow();
        void printHandoverInvoice(scanned.id, canReprint, win);
        advanceOrClearAfterHandover(null, "الفاتورة مسدّدة مسبقاً — تمت طباعة نسخة الوصل");
      }
    } else if (scanned.kind === "onlineOrder") {
      notify.err("طلبات المتجر تُسلَّم عبر مسار التوصيل لا التسليم المباشر");
    } else {
      const win = preopenDocumentWindow();
      if (needsAutoPickupConversion) {
        try {
          await setDeliveryMethodMut.mutateAsync({ workOrderId: scanned.id, hasDelivery: false });
          setScanned((prev) => (prev ? { ...prev, hasDelivery: false } : prev));
        } catch (err) {
          try { win?.close(); } catch { /* noop */ }
          notify.err(err, "تعذّر تحويل الطلب لاستلام مباشر");
          return;
        }
      }
      const effWoMethod = splitSummary?.isSplit ? "MIXED" : (adjustedSplitLegs?.[0]?.method ?? method);
      const singleWoSplit = splitRes?.singleLeg ?? null;
      deliverPrintRef.current = { win, order: scanned, amountPaid: remainingVal.gt(0) ? remainingVal.toFixed(2) : "0.00", method: effWoMethod, reference: splitSummary ? (splitSummary.cardReferences.join("، ") || null) : (method !== "CASH" ? reference.trim() : null), payments: adjustedSplitLegs };
      deliverMut.mutate({
        workOrderId: scanned.id,
        ...(adjustedSplitLegs && remainingVal.gt(0) ? { payments: adjustedSplitLegs } : {}),
        payment: remainingVal.gt(0)
          ? adjustedSplitLegs && adjustedSplitLegs.length > 1 ? undefined
            : singleWoSplit ? { amount: singleWoSplit.amount, method: singleWoSplit.method, reference: singleWoSplit.reference, ...(singleWoSplit.method === "CASH" ? {} : { externalPaymentAttemptId: singleWoSplit.externalPaymentAttemptId, externalPaymentDeviceId: singleWoSplit.externalPaymentDeviceId }) }
            : { amount: remainingVal.toFixed(2), method, reference: method !== "CASH" ? reference.trim() : undefined, ...(method === "CASH" ? {} : { externalPaymentAttemptId: externalAttempt?.attemptId ?? undefined, externalPaymentDeviceId: externalAttempt?.deviceId ?? undefined }) }
          : undefined,
        clientRequestId: crypto.randomUUID(),
      } as Parameters<typeof deliverMut.mutate>[0]);
    }
  }

  // ─── JSX ──────────────────────────────────────────────────────────────────

  return (
    <div className="flex h-full flex-col overflow-hidden bg-background" dir="rtl">

      {/* رأس الصفحة */}
      <div className="shrink-0 border-b bg-card px-4 py-3">
        <PageHeader
          title="التسليم المباشر للزبون"
          icon={<CheckCircle2 aria-hidden className="size-5 text-green-600" />}
          backHref="/pos?mode=RECEPTION"
          backLabel="الاستقبال"
          actions={
            shift ? (
              <span className="rounded-full bg-green-100 px-3 py-1 text-xs font-bold text-green-700">
                وردية #{shift.id}
              </span>
            ) : (
              <span className="rounded-full bg-destructive/10 px-3 py-1 text-xs font-bold text-destructive">
                لا وردية
              </span>
            )
          }
        />
      </div>

      {/* المحتوى */}
      <div className="flex flex-1 flex-col items-center gap-6 overflow-auto p-6">

        {/* منطقة المسح — تظهر إذا لم يكن هناك طلب ممسوح */}
        {!scanned && (
          <div className="w-full max-w-lg">
            <div className="rounded-2xl border-2 border-dashed border-green-400 bg-green-50 p-8 text-center">
              <ScanLine aria-hidden className="mx-auto size-14 text-green-500" />
              <p className="mt-4 text-xl font-extrabold text-green-800">
                امسح باركود الطلب الجاهز
              </p>
              <p className="mt-2 text-sm text-muted-foreground">
                وجّه الماسح نحو تذكرة الطلب أو الوصل الموحّد أو أدخل الرقم يدوياً
              </p>
              <div className="mt-6 flex gap-2">
                <UnifiedSearchInput
                  ref={inputRef}
                  value={manualInput}
                  onChange={setManualInput}
                  onScan={(code: string) => void lookupOrder(code)}
                  onSubmit={(val: string) => {
                    if (val.trim()) void lookupOrder(val.trim());
                  }}
                  placeholder="رقم الطلب أو الوصل (Enter للبحث)"
                  className="flex-1 h-12 text-center text-base font-bold"
                  dir="ltr"
                  barcode={true}
                  size="lg"
                  autoFocus
                />
                <Button
                  size="lg"
                  variant="outline"
                  onClick={() => void lookupOrder(manualInput.trim())}
                  disabled={!manualInput.trim()}
                >
                  بحث
                </Button>
              </div>
            </div>

            {!shift && (
              <div className="mt-4 rounded-xl border border-[var(--sem-warn)]/30 bg-[var(--sem-warn-bg)] p-4 text-center">
                <p className="text-sm font-bold text-[var(--sem-warn)]">
                  لا وردية استقبال مفتوحة — يمكنك تسليم الطلبات المدفوعة مسبقاً، أما تحصيل المتبقي فيتطلب فتح وردية أولاً
                </p>
              </div>
            )}
          </div>
        )}

        {/* بطاقة الطلب الممسوح */}
        {scanned && (
          <div className="w-full max-w-lg space-y-3">
            {siblingOrders.length > 1 && (
              <Card className="gap-2 p-3 py-3 shadow-xs">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-extrabold text-foreground">
                    بنود جاهزة ضمن نفس الوصل:
                  </span>
                  <Badge variant="secondary" className="text-xs">
                    {fmtInt(siblingOrders.length)} بنود
                  </Badge>
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {siblingOrders.map((item) => {
                    const active = scanned.kind === "workOrder" && scanned.id === item.id;
                    return (
                      <Button
                        key={item.id}
                        type="button"
                        size="sm"
                        variant={active ? "default" : "outline"}
                        className="h-8 gap-1.5 text-xs font-bold"
                        disabled={deliverMut.isPending || collectInvoiceMut.isPending}
                        onClick={() => {
                          setScanned(siblingToScanned(item));
                          resetPaymentFields();
                        }}
                      >
                        <span dir="ltr">#{item.orderNumber}</span>
                        {item.title && (
                          <span className="max-w-36 truncate font-normal opacity-90">
                            — {item.title}
                          </span>
                        )}
                      </Button>
                    );
                  })}
                </div>
              </Card>
            )}

            <Card className="overflow-hidden gap-0 py-0 shadow-md">

              {/* رأس البطاقة */}
              <div className="border-b bg-green-50 p-5 flex items-center justify-between">
                <div className="flex items-center gap-3">
                  <Package aria-hidden className="size-6 text-green-600" />
                  <div>
                    <div className="flex items-center gap-2">
                      <span className="text-xl font-extrabold">#{scanned.orderNumber}</span>
                      <Badge
                        variant="outline"
                        className="border-green-500 bg-green-50 text-green-700"
                      >
                        {scanned.alreadyCompleted ? "مُسلَّم ومسدّد" : scanned.nonReadyStatus ? workOrderStatusLabel(scanned.nonReadyStatus) : scanned.kind === "invoice" ? "فاتورة جاهزة للتسليم" : "جاهز للتسليم"}
                      </Badge>
                    </div>
                    {scanned.title && (
                      <p className="text-sm text-muted-foreground">{scanned.title}</p>
                    )}
                  </div>
                </div>
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={deliverMut.isPending || collectInvoiceMut.isPending}
                  onClick={() => {
                    setScanned(null);
                    setSiblingOrders([]);
                    setManualInput("");
                    resetPaymentFields();
                  }}
                >
                  مسح آخر
                </Button>
              </div>

              {/* تفاصيل */}
              <div className="space-y-3 p-5">

                {/* العميل */}
                <div className="flex items-center gap-3 rounded-xl border bg-background p-4">
                  <User aria-hidden className="size-5 shrink-0 text-muted-foreground" />
                  <div>
                    <p className="text-xs text-muted-foreground">العميل</p>
                    <p className="text-base font-bold">{scanned.customerName ?? "—"}</p>
                    {scanned.customerPhone && (
                      <p className="text-sm text-muted-foreground" dir="ltr">
                        {scanned.customerPhone}
                      </p>
                    )}
                  </div>
                </div>

                {/* المالي */}
                <div className="flex items-center gap-3 rounded-xl border bg-background p-4">
                  <BadgeDollarSign aria-hidden className="size-5 shrink-0 text-muted-foreground" />
                  <div className="flex-1">
                    <p className="text-xs text-muted-foreground">المالي</p>
                    <div className="flex items-center justify-between">
                      <p className="text-base font-bold">{fmt(scanned.salePrice)} د.ع إجمالاً</p>
                      {D(scanned.deposit ?? "0").gt(0) && (
                        <span className="rounded-full bg-green-50 px-2 py-0.5 text-xs font-bold text-green-600">
                          مدفوع {fmt(scanned.deposit ?? "0")} د.ع
                        </span>
                      )}
                    </div>
                    {D(scanned.extraTotal ?? "0").gt(0) && (
                      <p className="mt-1 text-xs font-semibold text-muted-foreground">
                        شامل أجور إضافية: <span className="tabular-nums font-bold text-foreground">{fmt(scanned.extraTotal ?? "0")} د.ع</span>
                        {D(scanned.extraUnpaid ?? "0").gt(0)
                          ? <> · المتبقي للأجور: <span className="tabular-nums font-bold text-[var(--sem-warn)]">{fmt(scanned.extraUnpaid ?? "0")} د.ع</span></>
                          : " · مدفوعة بالكامل"}
                      </p>
                    )}
                  </div>
                </div>

                {/* اختيار طريقة الدفع عند وجود مبلغ متبقٍ */}
                {!scanned.alreadyCompleted && !scanned.nonReadyStatus && remainingDue && (
                  <div className="space-y-3 rounded-xl border bg-background p-4">
                    <div className="flex items-center justify-between">
                      <span className="text-xs font-bold text-muted-foreground">
                        طريقة تحصيل المتبقي:
                      </span>
                      <span className="inline-flex items-center gap-1.5 text-xs font-extrabold text-foreground">
                        {method === "CARD" && <CardBrandLogos size="xs" />}
                        <span>{paymentMethodLabel(method)}</span>
                      </span>
                    </div>

                    <div className="grid grid-cols-2 gap-2">
                      {PAYMENT_METHODS.map((p) => {
                        const enabled = isPosPaymentMethodEnabled(p.v);
                        const isSelected = !splitTender.active && method === p.v;
                        const Icon = p.icon;
                        return (
                          <button
                            key={p.v}
                            type="button"
                            disabled={!enabled}
                            onClick={() => {
                              if (!enabled) return;
                              splitTender.reset();
                              setMethod(p.v);
                              setReference("");
                              setExternalAttempt(null);
                            }}
                            title={enabled ? p.label : posPaymentRejectionMessage(p.v)}
                            className={cn(
                              "flex flex-col items-center justify-center gap-1.5 rounded-xl border-2 py-3 px-2 text-xs font-extrabold transition-all",
                              isSelected
                                ? "border-primary bg-primary text-primary-foreground shadow-sm"
                                : enabled
                                  ? "border-border bg-card hover:bg-muted text-foreground"
                                  : "cursor-not-allowed bg-muted/40 text-muted-foreground/45",
                            )}
                          >
                            {p.v === "CARD" ? (
                              <CardBrandLogos size="sm" />
                            ) : (
                              <Icon aria-hidden className="size-5" />
                            )}
                            <span>{p.label}</span>
                          </button>
                        );
                      })}
                    </div>

                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <SplitTenderButton draft={splitTender} due={normalizedAmount} disabled={deliverMut.isPending || collectInvoiceMut.isPending} />
                      {splitTender.active && <span className="text-xs font-bold text-primary">{summarizeTenderLegs(splitTender.parts).compactSummaryAr}</span>}
                    </div>

                    {!splitTender.active && needRef && (
                      <div className="border-t pt-3">
                        <PaymentReferenceField
                          value={reference}
                          onChange={(v) => {
                            setReference(v);
                            setExternalAttempt(null);
                          }}
                          method={method}
                          confirmed={externalConfirmed}
                          confirming={initiateExternal.isPending || confirmExternal.isPending}
                          onConfirm={() => void confirmReceptionExternalPayment()}
                          inputId="reception-handover-reference"
                          colors={{
                            border: "var(--border)",
                            muted: "var(--muted)",
                            mutedFg: "var(--muted-foreground)",
                            fg: "var(--foreground)",
                            amber: "var(--sem-warn)",
                            success: "var(--sem-pos)",
                          }}
                        />
                      </div>
                    )}

                    <p className="text-[11px] leading-relaxed text-muted-foreground">
                      {method === "CASH" ? (
                        <>
                          <Banknote aria-hidden className="me-1 inline size-3.5" />
                          يدخل المبلغ <span className="font-bold underline">درجك في الوردية #{shift?.id}</span> نقداً.
                        </>
                      ) : (
                        <>
                          {method === "CARD" ? (
                            <CardBrandLogos size="xs" className="me-1 align-middle" />
                          ) : (
                            <ArrowLeftRight aria-hidden className="me-1 inline size-3.5" />
                          )}
                          يُسجَّل على <span className="font-bold">وردية #{shift?.id}</span> للمحاسبة والمطابقة — لا يدخل درج النقد.
                        </>
                      )}
                    </p>
                  </div>
                )}

                {scanned.alreadyCompleted && (
                  <div className="space-y-2.5 rounded-xl border bg-muted/20 p-4">
                    <p className="text-sm font-bold text-foreground">
                      {scanned.kind === "invoice" ? "هذه الفاتورة مسدّدة ومسلّمة مسبقاً." : "هذا الطلب مُسلَّم ومسدّد بالكامل."}
                    </p>
                    <div className="flex flex-wrap gap-2">
                      {(scanned.kind === "invoice" || scanned.linkedInvoiceId) && (
                        <Button type="button" variant="outline" size="sm" onClick={() => { const invId = scanned.kind === "invoice" ? scanned.id : scanned.linkedInvoiceId!; void printHandoverInvoice(invId, canReprint, preopenDocumentWindow()); }}>
                          <Printer aria-hidden className="me-1 size-4" /> إعادة طباعة الوصل
                        </Button>
                      )}
                      {scanned.kind === "workOrder" && canReverseWorkOrder && (
                        <Button type="button" variant="destructive" size="sm" onClick={() => setReverseWorkOrder({ id: scanned.id, orderNumber: scanned.orderNumber, title: scanned.title })}>
                          <RotateCcw aria-hidden className="me-1 size-4" /> مرتجع / عكس تسليم
                        </Button>
                      )}
                      {scanned.kind === "invoice" && scanned.sourceType !== "WORKORDER" && canReturnInvoice && (
                        <Button type="button" variant="outline" size="sm" onClick={() => setReturnInvoiceId(scanned.id)}>
                          <RotateCcw aria-hidden className="me-1 size-4 text-warning" /> مرتجع
                        </Button>
                      )}
                      {scanned.kind === "invoice" && scanned.sourceType !== "WORKORDER" && canCancelInvoice && (
                        <Button type="button" variant="destructive" size="sm" onClick={() => setCancelInvoiceId(scanned.id)}>
                          <FileWarning aria-hidden className="me-1 size-4" /> إلغاء الفاتورة
                        </Button>
                      )}
                    </div>
                  </div>
                )}
                {scanned.nonReadyStatus && (
                  <div className="space-y-2.5 rounded-xl border border-[var(--sem-warn)]/40 bg-[var(--sem-warn-bg)] p-4">
                    <p className="text-sm font-bold text-[var(--sem-warn)]">
                      الطلب قيد التحضير ({workOrderStatusLabel(scanned.nonReadyStatus)}) — لم يجهز للتسليم بعد.
                    </p>
                    {canCancelWorkOrder && (
                      <Button type="button" variant="destructive" size="sm" onClick={() => setCancelWorkOrderId(scanned.id)}>
                        <FileWarning aria-hidden className="me-1 size-4" /> إلغاء الطلب
                      </Button>
                    )}
                  </div>
                )}
                {!scanned.alreadyCompleted && !scanned.nonReadyStatus && (
                  <>
                {scanned.kind === "invoice" && scanned.receptionCollectible === false && remainingDue && (
                  <div className="space-y-2 rounded-xl border border-[var(--sem-warn)]/50 bg-[var(--sem-warn-bg)] p-4 text-sm">
                    <p className="font-bold text-[var(--sem-warn)]">
                      هذه الفاتورة خارج نطاق محطة الاستقبال (فاتورة تجزئة/مبيعات) — لا يمكن تحصيلها هنا.
                    </p>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      onClick={() => window.open(`/invoices/${scanned.id}`, "_blank", "noopener")}
                    >
                      فتح الفاتورة للتحصيل
                    </Button>
                  </div>
                )}
                {/* مؤشر المبلغ المتبقي */}
                <div
                  className={
                    remainingDue
                      ? "rounded-xl border-2 border-amber-300 bg-amber-50 p-4"
                      : "rounded-xl border-2 border-green-300 bg-green-50 p-4"
                  }
                >
                  <div className="flex items-center justify-between">
                    <span className="text-sm font-bold">
                      {remainingDue
                        ? `يُحصَّل الآن (${paymentMethodLabel(method)}):`
                        : "مدفوع بالكامل مسبقاً"}
                    </span>
                    {!scanned.alreadyCompleted && !scanned.nonReadyStatus && remainingDue && (
                      <span className="text-2xl font-extrabold tabular-nums text-amber-700">
                        {fmt(remainingDue.toFixed(2))} د.ع
                      </span>
                    )}
                  </div>
                </div>

                {/* زر التسليم */}
                <Button
                  className="w-full py-7 text-lg font-extrabold bg-green-600 hover:bg-green-700 text-white"
                  onClick={() => void handleHandover()}
                  disabled={
                    deliverMut.isPending ||
                    collectInvoiceMut.isPending ||
                    convertInvoiceToCreditMut.isPending ||
                    setDeliveryMethodMut.isPending ||
                    (scanned.kind === "invoice" && scanned.receptionCollectible === false && Boolean(remainingDue)) ||
                    (needsShift && !shift) ||
                    Boolean(
                      remainingDue &&
                        (splitTender.active
                          ? splitTender.problem(normalizedAmount) != null ||
                            !splitTender.totals(normalizedAmount).applied.eq(remainingDue)
                          : method !== "CASH" && (!externalConfirmed || !reference.trim())),
                    )
                  }
                >
                  {deliverMut.isPending || collectInvoiceMut.isPending || setDeliveryMethodMut.isPending
                    ? "جارٍ التسليم والتحصيل…"
                    : needsShift && !shift
                    ? "افتح وردية استقبال أولاً"
                    : remainingDue
                    ? `سلّم وحصّل ${fmt(remainingDue.toFixed(2))} د.ع (${paymentMethodLabel(method)})`
                    : "تسليم (مدفوع كاملاً)"}
                </Button>

                  <div className="flex flex-wrap items-center justify-end gap-2 border-t pt-3">
                    {scanned.kind === "workOrder" && !scanned.linkedInvoiceId && canCancelWorkOrder && (
                      <Button type="button" variant="ghost" size="sm" className="text-destructive hover:text-destructive" onClick={() => setCancelWorkOrderId(scanned.id)}>
                        <FileWarning aria-hidden className="me-1 size-3.5" /> إلغاء الطلب
                      </Button>
                    )}
                    {scanned.kind === "workOrder" && Boolean(scanned.linkedInvoiceId) && canReverseWorkOrder && (
                      <Button type="button" variant="ghost" size="sm" className="text-destructive hover:text-destructive" onClick={() => setReverseWorkOrder({ id: scanned.id, orderNumber: scanned.orderNumber, title: scanned.title })}>
                        <RotateCcw aria-hidden className="me-1 size-3.5" /> عكس الفاتورة وإعادة فتح / إلغاء
                      </Button>
                    )}
                    {scanned.kind === "invoice" && scanned.sourceType !== "WORKORDER" && canReturnInvoice && (
                      <Button type="button" variant="ghost" size="sm" onClick={() => setReturnInvoiceId(scanned.id)}>
                        <RotateCcw aria-hidden className="me-1 size-3.5 text-warning" /> مرتجع
                      </Button>
                    )}
                    {scanned.kind === "invoice" && scanned.sourceType !== "WORKORDER" && canCancelInvoice && (
                      <Button type="button" variant="ghost" size="sm" className="text-destructive hover:text-destructive" onClick={() => setCancelInvoiceId(scanned.id)}>
                        <FileWarning aria-hidden className="me-1 size-3.5" /> إلغاء الفاتورة
                      </Button>
                    )}
                  </div>
                  </>
                )}
                {!scanned.alreadyCompleted &&
                  !scanned.nonReadyStatus &&
                  remainingDue &&
                  (scanned.kind === "workOrder" ||
                    (scanned.kind === "invoice" &&
                      scanned.receptionCollectible !== false &&
                      scanned.paymentMode === "COD")) &&
                  scanned.customerCreditPolicy !== "NO_CUSTOMER" && (
                  <Button
                    type="button"
                    variant="outline"
                    className={cn(
                      "w-full text-xs font-bold",
                      scanned.creditDirectAllowed
                        ? "border-[var(--sem-pos)] text-[var(--sem-pos)] hover:bg-[var(--sem-pos)]/10"
                        : "border-[var(--sem-warn)] text-[var(--sem-warn)] hover:bg-[var(--sem-warn-bg)]",
                    )}
                    onClick={async () => {
                      const isElevated = me.data?.role === "admin" || me.data?.role === "manager";
                      const directCredit = Boolean(scanned.creditDirectAllowed);
                      if (!directCredit && !isElevated) {
                        setShowDebtApproval(true);
                        return;
                      }
                      const ok = await confirm({
                        variant: "warning",
                        title:
                          scanned.kind === "invoice"
                            ? "تحويل الفاتورة إلى آجل على ذمة العميل"
                            : "تسليم الطلب وتحويل المتبقي لذمة العميل",
                        description:
                          scanned.kind === "invoice"
                            ? `سيُرحَّل المتبقي (${fmt(remainingDue.toFixed(2))} د.ع) للفاتورة #${scanned.orderNumber} إلى ذمة العميل الآجل. هل تريد المتابعة؟`
                            : `سيُسلَّم الطلب #${scanned.orderNumber} ويُسجَّل المتبقي (${fmt(remainingDue.toFixed(2))} د.ع) في ذمة العميل${directCredit ? " ضمن سقفه الائتماني المعتمد" : " بصلاحيتك الإدارية"}. هل تريد المتابعة؟`,
                        confirmText: "تأكيد التسليم الآجل",
                      });
                      if (!ok) return;
                      await executeCreditHandover();
                    }}
                    disabled={deliverMut.isPending || convertInvoiceToCreditMut.isPending || setDeliveryMethodMut.isPending}
                  >
                    {scanned.creditDirectAllowed
                      ? `تسليم وترحيل المتبقي (${fmt(remainingDue.toFixed(2))} د.ع) لذمة العميل (آجل)`
                      : me.data?.role === "admin" || me.data?.role === "manager"
                        ? `إضافة المتبقي (${fmt(remainingDue.toFixed(2))} د.ع) لذمة العميل (بصلاحيتي الإدارية)`
                        : `إضافة المتبقي (${fmt(remainingDue.toFixed(2))} د.ع) لذمة العميل (اعتماد مسؤول)`}
                  </Button>
                )}
              </div>
            </Card>

            <SalesReturnDrawer
              invoiceId={returnInvoiceId}
              initialMode="FULL"
              onClose={() => setReturnInvoiceId(null)}
              onSuccess={() => { setReturnInvoiceId(null); setScanned(null); setSiblingOrders([]); resetPaymentFields(); }}
            />
            <QuickCancelInvoiceDialog
              invoiceId={cancelInvoiceId}
              open={cancelInvoiceId != null}
              onOpenChange={(v) => { if (!v) setCancelInvoiceId(null); }}
              onSwitchToReturn={(id) => { setCancelInvoiceId(null); setReturnInvoiceId(id); }}
              onSuccess={() => { setCancelInvoiceId(null); setScanned(null); setSiblingOrders([]); resetPaymentFields(); }}
            />
            {cancelWorkOrderId != null && (
              <WorkOrderQuickCancelDialog
                workOrderId={cancelWorkOrderId}
                onOpenChange={(v) => { if (!v) setCancelWorkOrderId(null); }}
                onSuccess={() => { setCancelWorkOrderId(null); setScanned(null); setSiblingOrders([]); resetPaymentFields(); }}
              />
            )}
            {reverseWorkOrder && (
              <ReverseDeliveryRequestDialog
                workOrderId={reverseWorkOrder.id}
                orderNumber={reverseWorkOrder.orderNumber}
                title={reverseWorkOrder.title}
                defaultOpen
                hideTrigger
                onOpenChange={(v) => { if (!v) setReverseWorkOrder(null); }}
                onRequested={() => { setReverseWorkOrder(null); setScanned(null); setSiblingOrders([]); resetPaymentFields(); }}
              />
            )}
            <ReclassifyDeliveryDialog
              order={showReclassify && scanned?.kind === "workOrder" ? {
                id: scanned.id,
                orderNumber: scanned.orderNumber,
                title: scanned.title ?? "",
                hasDelivery: scanned.hasDelivery,
                deliveryAddress: scanned.deliveryAddress,
                deliveryPhone: scanned.deliveryPhone,
                deliveryCost: scanned.deliveryCost,
                customerPhone: scanned.customerPhone,
              } : null}
              pending={setDeliveryMethodMut.isPending}
              onClose={() => setShowReclassify(false)}
              onConfirm={async (payload) => {
                try {
                  await setDeliveryMethodMut.mutateAsync({ workOrderId: scanned.id, ...payload });
                  setShowReclassify(false);
                  setScanned((prev) => (prev ? { ...prev, hasDelivery: payload.hasDelivery } : prev));
                  notify.ok("تم تحديث طريقة التسليم إلى استلام مباشر — يمكنك إتمام التسليم الآن");
                } catch (err) {
                  notify.err(err, "تعذّر تحديث طريقة التسليم");
                }
              }}
            />
            {showDebtApproval && remainingDue && (
              <ManagerApprovalDialog
                zIndexClass="z-[110]"
                title="اعتماد مدير — إضافة متبقي طلب لذمة العميل"
                description={`تسليم الطلب #${scanned.orderNumber} مع بقاء ${fmt(remainingDue.toFixed(2))} د.ع غير مستحصلة يتطلب موافقة المدير لتحويلها إلى ذمة العميل.`}
                onCancel={() => setShowDebtApproval(false)}
                onApprove={(approval) => {
                  setShowDebtApproval(false);
                  void executeCreditHandover(approval);
                }}
              />
            )}
          </div>
        )}
      </div>
    </div>
  );
}
