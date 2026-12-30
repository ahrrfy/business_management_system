import { partialDeliveryStatusLabel } from "@shared/consignmentView";
import { invoiceDetailPrintData } from "@/lib/printing/invoiceDetailPrintData";
import { fetchDigitalReceiptDetails, hasAnyDigitalInvoiceLine, isDigitalInvoiceLine, isPureDigitalInvoice, mapSaleDetailsToDigitalReceiptDetails, withCreditFallbackOnReceiptSource, type DigitalReceiptDetail } from "@/lib/printing/digitalReceiptLines";
import { useInvoiceActionPermissions } from "@/hooks/useInvoiceActionPermissions";
import { isInvoiceCodInTransit } from "@shared/invoiceDeliveryCollection";
import { deriveInvoiceChannel, invoiceChannelLabel, invoiceChannelOptions } from "@shared/invoiceChannel";
import InvoiceChannelBadge from "@/components/InvoiceChannelBadge";
import { CopyInline } from "@/components/CopyButton";
import { beginInvoicePrintAttempt, completeInvoicePrintAttempt, hasPendingFirstInvoicePrint } from "@/lib/printing/invoicePrintAttempt";
import { DataTable } from "@/components/data-table/DataTable";
import { StackedEntityCell } from "@/components/data-table/StackedEntityCell";
import { ListToolbar, RowActions, SelectionBar, useRowSelection } from "@/components/list";
import { AppSelect } from "@/components/ui/AppSelect";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { UnifiedSearchInput } from "@/components/search/UnifiedSearchInput";
import { Label } from "@/components/ui/label";
import { PeriodFilter, type PeriodValue, type PresetKey } from "@/components/reports/PeriodFilter";
import { CopyAsMenu } from "@/lib/copy/CopyAsMenu";
import { formatTableAsTSV } from "@/lib/copy/formatters";
import { fmtDate } from "@/lib/date";
import { exportRows, type ExportColumn } from "@/lib/export";
import { D, fmt, round2 } from "@/lib/money";
import { notify } from "@/lib/notify";
import { printInvoiceA4 } from "@/lib/printing/printTemplates";
import { printSelectedSalesInvoices } from "@/lib/printing/invoiceSelectionBatchPrint";
import { printReceipt } from "@/lib/printing/print";
import { reservePrintWindow, releaseReservedPrintWindow } from "@/lib/printing/brand";
import { invoiceToReceipt } from "@/lib/printing/invoiceReceipt";
import { allocateLineTax, derivePaymentTerms } from "@/components/invoice";
import { InvoiceCustomerFilter as CustomerFilter } from "@/components/invoice/InvoiceCustomerFilter";
import { variantDisplayName } from "@shared/variantDisplay";
import { CardBrandLogos, CardBrandIcon } from "@/components/ui/CardBrandLogos";
import { trpc, type RouterOutputs } from "@/lib/trpc";
import { keepPreviousData } from "@tanstack/react-query";
import type { ColumnDef } from "@tanstack/react-table";
import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useLocation } from "wouter";
import { useDebouncedValue } from "@/hooks/useDebouncedValue";
import { useUrlFilters } from "@/hooks/useUrlFilters";
import { fetchAllPaged } from "@/lib/fetchAllRows";
import { paymentMethodLabel, paymentMethodClass, POS_METHODS, type InvoiceFilterMethod } from "@/lib/paymentMethod";
import { sourceTypeLabel, SOURCE_TYPE_AR } from "@/lib/labels";
import { INVOICE_STATUSES, invoiceStatusLabel, invoiceStatusBadgeVariant } from "@shared/invoiceStatus";
import { moduleAccessAllowed, type PermissionMap, type RoleKey } from "@shared/permissions";
import { salesOperationAllowed, salesDigitalAllowed } from "@/lib/salesOperationAccess";
import { MobileDataCard } from "@/components/ui/MobileDataCard";
import { ArrowLeftRight, Calendar, CreditCard, Download, FileWarning, MapPin, Phone, Printer, Truck, User, X } from "lucide-react";
import { downloadOfficialPdf } from "@/lib/exportPdf";
import {
  canSwitchInvoiceDelivery,
  InvoiceDeliveryDialogs,
} from "@/components/delivery/InvoiceDeliverySwitchDialog";
import { CancelDeliveryAssignmentDialog } from "@/components/delivery/CancelDeliveryAssignmentDialog";
import { buildInvoiceMessage } from "@/lib/whatsapp";
import { normalizeKnownSystemBarcode } from "@/lib/barcodeScannerInput";
import { InvoiceDetailDrawer } from "@/components/invoice/InvoiceDetailDrawer";
import { canUserReadModule } from "@/components/invoice/InvoiceCrossLinksBar";
import { QuickSalesPaymentDialog, resolveInvoiceListPayState } from "@/components/invoice/QuickSalesPaymentDialog";

import { QuickCancelInvoiceDialog } from "@/components/invoice/QuickCancelInvoiceDialog";

type Row = RouterOutputs["sales"]["list"][number];

/** حجم صفحة القائمة — الخادم يُرقّم، والمعروض هو المُحمَّل. */
const PAGE_SIZE = 50;

// التعريب من `@shared/invoiceStatus` وحده (مصدر الحقيقة) — النسخة المحلّية هنا كانت قد صُحِّحت
// يدوياً فوافقت المشترك، لكن بقاءها يُعيد الانجراف عند أوّل قيمةٍ جديدة في الـenum.
// PENDING شارةٌ معلوماتية (أزرق) لا شارةُ مستندٍ ميت: كانت `badge-status-cancelled` — نفس رمادي
// «ملغاة/مستبدلة» تماماً — فذمّةٌ حيّة قابلة للتحصيل تبدو كورقةٍ انتهت. التوكن مُعرَّف وغير مستعمَل.
const STATUS_CLS: Record<string, string> = {
  PAID: "badge-status-active",
  PARTIALLY_PAID: "badge-stock-low",
  PENDING: "badge-status-pending",
  RETURNED: "badge-stock-out",
  CANCELLED: "badge-stock-out",
  SUPERSEDED: "badge-status-cancelled",
};
const BALANCE_FILTER = {
  DEPOSIT_DUE: "عربون — متبقّي للتحصيل",
  OUTSTANDING: "عليها مبلغ متبقٍ",
  UNPAID: "غير مدفوعة",
  SETTLED: "مسوّاة بالكامل",
} as const;
// فلتر التوصيل (٩/٨) — يطابق enum الخادم في salesListInput.delivery حرفياً.
const DELIVERY_FILTER = {
  OPEN: "توصيل — بيد المندوب (لم تُورَّد)",
  SETTLED: "توصيل — سُلِّمت وسُوِّيت",
  RETURNED: "توصيل — أُرجعت",
  ANY: "كل فواتير التوصيل",
  NONE: "بلا توصيل",
} as const;
// حالة الإرسالية كما تعود من الخادم — شارة عمود «التوصيل».
const CONSIGNMENT_STATUS: Record<string, { label: string; cls: string }> = {
  DISPATCHED: { label: "بالطريق", cls: "badge-stock-low" },
  PARTIAL: { label: "حُصِّل جزئياً", cls: "badge-stock-low" },
  DELIVERED: { label: "سُلِّمت", cls: "badge-status-active" },
  RETURNED: { label: "أُرجعت", cls: "badge-stock-out" },
  WRITTEN_OFF: { label: "شُطبت", cls: "badge-stock-out" },
  CANCELLED: { label: "أُلغي التوصيل", cls: "badge-stock-out" },
};

function isDepositDue(row: Pick<Row, "sourceType" | "total" | "paidAmount" | "returnedTotal" | "status">) {
  if (row.status === "CANCELLED" || row.status === "RETURNED") return false;
  if (row.sourceType !== "ORDER" && row.sourceType !== "WORKORDER") return false;
  return D(row.paidAmount).gt(0) && D(row.total).minus(D(row.paidAmount)).minus(D(row.returnedTotal ?? "0")).gt(0);
}

// تعريب التصدير موحّد عبر قاموس labels المركزي — صار يغطّي CONFIRMED وSUPERSEDED معاً، فسقط
// الترقيع المحلّي الذي كان يستكمل CONFIRMED (رمزٌ ميت) ويترك SUPERSEDED (حيّة) تتسرّب خاماً.
const exportStatusLabel = (s: string) => invoiceStatusLabel(s);
// فاتورة بلا عميل مسجَّل = بيع نقدي مباشر — المصطلح المعتمد «عميل نقدي» (لا شرطة غامضة).
const custName = (n: string | null | undefined) => n ?? "عميل نقدي";
// خلية التوصيل للتصدير/النسخ: «بالطريق — فلان (CN-…/ORD-…)» أو فارغة لغير الموصَّلة.
// ١٠/٨: المفتاح consignmentStatus (موحَّد خادمياً) — يشمل طلبات المتجر المُسنَدة بلا إرسالية.
const deliveryLabel = (r: Row) => partialDeliveryStatusLabel({ status: r.consignmentStatus, parcelStatus: r.consignmentParcelStatus, partialReturnReceived: r.consignmentPartialReturnReceived, hasPartialReturn: D(r.returnedTotal ?? 0).gt(0) && D(r.returnedTotal ?? 0).lt(D(r.total)) }) ?? (CONSIGNMENT_STATUS[r.consignmentStatus ?? ""]?.label ?? r.consignmentStatus ?? "—");
const deliveryCell = (r: Row) =>
  r.consignmentStatus ? `${deliveryLabel(r)} — ${r.deliveryPartyName ?? ""}${r.consignmentNumber ? ` (${r.consignmentNumber})` : ""}` : "";
// Shipping state cannot turn approved customer credit into a courier collection obligation.
const codInTransit = isInvoiceCodInTransit;
const paymentLabel = (r: Pick<Row, "consignmentStatus" | "consignmentCodAmount" | "paymentMode" | "collectCreditOnDelivery" | "paymentMethod" | "paidAmount" | "status">) =>
  r.paymentMode === "CREDIT" && !r.collectCreditOnDelivery ? `آجل — على حساب العميل${D(r.paidAmount).gt(0) ? ` · دفعة ${paymentMethodLabel(r.paymentMethod)}` : ""}`
    : codInTransit(r) ? (D(r.paidAmount).gt(0) ? `الدفع عند الاستلام — عربون ${paymentMethodLabel(r.paymentMethod)}` : "الدفع عند الاستلام") : paymentMethodLabel(r.paymentMethod);

const INVOICE_EXPORT_COLUMNS: ExportColumn<Row>[] = [
  { key: "invoiceNumber", header: "رقم الفاتورة" },
  { key: "invoiceDate", header: "التاريخ", map: (r) => fmtDate(r.invoiceDate) },
  { key: "customerName", header: "العميل", map: (r) => custName(r.customerName) },
  { key: "sourceType", header: "المصدر", map: (r) => sourceTypeLabel(r.sourceType) },
  { key: "channel", header: "القناة", map: (r) => invoiceChannelLabel(deriveInvoiceChannel(r)) },
  { key: "workOrderNumber", header: "رقم أمر الشغل", map: (r) => r.workOrderNumber ?? r.onlineOrderNumber ?? "" },
  { key: "consignmentStatus", header: "التوصيل", map: (r) => deliveryCell(r) },
  { key: "salespersonName", header: "موظف المبيعات", map: (r) => r.salespersonName ?? "" },
  { key: "shiftId", header: "رقم الوردية", map: (r) => r.shiftId ?? "" },
  { key: "deviceId", header: "محطة البيع", map: (r) => r.deviceId ?? "" },
  { key: "total", header: "الإجمالي", map: (r) => Number(r.total) },
  { key: "paidAmount", header: "المدفوع", map: (r) => Number(r.paidAmount) },
  { key: "remainingAmount", header: "المتبقي", map: (r) => Number(resolveInvoiceListPayState(r).remainingAmount) },
  { key: "paymentMethod", header: "طريقة الدفع", map: (r) => paymentLabel(r) },
  { key: "status", header: "الحالة", map: (r) => exportStatusLabel(r.status) },
];

export default function Invoices() {
  const utils = trpc.useUtils();
  const [, navigate] = useLocation();
  // فلاتر خادمية (لا فلترة محلية تُخفي صفحات الخادم) محفوظة في querystring عبر useUrlFilters —
  // تعيش مع فتح التفاصيل والرجوع وتُشارَك رابطاً. كل القيم نصوص (تُحوَّل عند حدود الـAPI).
  const [f, setF, resetF] = useUrlFilters({
    from: "",
    to: "",
    preset: "",
    status: "",
    sourceType: "",
    channel: "",
    balanceState: "",
    salespersonId: "",
    paymentMethod: "",
    branchId: "",
    customerId: "",
    delivery: "",
    deliveryPartyId: "",
    variantId: "",
    productId: "",
    q: "",
  });
  // البحث خادميّ (رقم الفاتورة/اسم العميل): كان محلّياً على الصفحة المُحمَّلة وحدها ⇒ يقول
  // «لا نتائج» عن فاتورة موجودة خارج السقف. debounce ليكتب المستخدم بلا طلب لكل حرف.
  const qDebounced = useDebouncedValue(f.q.trim(), 300);

  // يصلح أيضاً رابطاً محفوظاً من قبل الإصلاح وفيه ÷آ{ بدلاً من INV.
  useEffect(() => {
    const normalized = normalizeKnownSystemBarcode(f.q);
    if (normalized !== f.q) setF({ q: normalized });
  }, [f.q, setF]);

  // الترقيم خادميّ: الصفحة المعروضة فقط تُحمَّل (كان يُحمَّل ٢٠٠ صفّاً دفعةً بلا وصول لما بعدها).
  const [page, setPage] = useState(0);

  // تَحديد مُتَعَدِّد لِلصُفوف (نَسخ/تَصدير المُحَدَّد فَقَط).
  const sel = useRowSelection<number>();

  const [printingReceiptId, setPrintingReceiptId] = useState<number | null>(null);
  const [dispatchTarget, setDispatchTarget] = useState<Row | null>(null);
  const [switchTarget, setSwitchTarget] = useState<Row | null>(null);
  const [cancelDeliveryTarget, setCancelDeliveryTarget] = useState<Row | null>(null);
  const [drawerInvoiceId, setDrawerInvoiceId] = useState<number | null>(null);
  const [payTarget, setPayTarget] = useState<Row | null>(null);

  const [cancelInvoiceId, setCancelInvoiceId] = useState<number | null>(null);
  const [pureDigitalIds, setPureDigitalIds] = useState<Set<number>>(() => new Set());

  // الرقم الضريبي للشركة (إعدادات النظام) — يُطبع على A4 بجانب رقم العميل الضريبي إن وُجد.
  const taxSettings = trpc.system.getTaxSettings.useQuery();
  const me = trpc.auth.me.useQuery();
  const { canReadDigital, canReadDigitalSaleDetails } = useInvoiceActionPermissions(me.data);
  const salespeople = trpc.sales.salespeople.useQuery(undefined, { enabled: salesOperationAllowed(me.data, "sales.salespeople", true) });
  // جهات التوصيل — لفلتر «جهة التوصيل». تُجلب فقط حين يُفعَّل فلتر توصيل (لا طلب زائد لكل فتح
  // شاشة)، وretry:false لأن بعض الأدوار بلا صلاحية store:READ (يُخفى المنتقي بدل خطأ متكرر).
  const deliveryParties = trpc.delivery.listParties.useQuery(
    {},
    {
      enabled: (!!f.delivery || !!f.deliveryPartyId) && salesOperationAllowed(me.data, "delivery.listParties", true),
      retry: false,
      staleTime: 60_000,
    },
  );

  // فلتر الفرع وعموده — للمرتفعين العابرين للفروع فقط (الخادم يتجاهل branchId لغيرهم أصلاً:
  // scopedBranchId الحاكم مقدَّم في buildSalesListConds، فالإخفاء هنا عرضيّ لا أمنيّ).
  const isElevated = me.data?.role === "admin" || me.data?.role === "manager";
  const branches = trpc.branches.list.useQuery(undefined, {
    enabled: isElevated && salesOperationAllowed(me.data, "branches.list", true),
  });
  const branchNames = useMemo(() => new Map((branches.data ?? []).map((b) => [b.id, b.name])), [branches.data]);
  // عمود «الفرع» يظهر فقط حين يعرض الجدول أكثر من فرع فعلاً (الفلتر على «كل الفروع»).
  const showBranchCol = isElevated && !f.branchId;

  // بوّابة «+ فاتورة جديدة» — تطابق حارس المسار حرفياً (App.tsx:277 sales:FULL على admin/manager/cashier)
  // وتحترم `permissionsOverride` بكلا الاتجاهين: قالبٌ مسموحٌ مُنِح `sales=NONE` ⇒ يُخفى؛ ودورٌ آخر
  // مُنِح `sales:FULL` صراحةً ⇒ يظهر. الفحص الأمنيّ يبقى خادميّاً بأي حال (RequireRole + راوتر البيع).
  const canCreateSale =
    salesOperationAllowed(me.data, "sales.create", !!me.data?.role && moduleAccessAllowed(me.data.role as RoleKey, (me.data.permissionsOverride ?? undefined) as PermissionMap | undefined, "sales", "FULL", ["admin", "manager", "cashier"]));
  // ٢٤/٨ (Codex P2 على PR #744): `/customers-statement` تحت `reports=READ` — لغيرِهم يُعيد
  // التوجيه إلى تبويبٍ محذوف يختار PageTabs غيرَه صامتاً. نُخفي رابط الاسم عن الأدوار بلا الوصول.
  const canOpenStatement =
    salesOperationAllowed(me.data, "reports.customerStatement", !!me.data?.role &&
    moduleAccessAllowed(me.data.role as RoleKey, (me.data.permissionsOverride ?? undefined) as PermissionMap | undefined, "reports", "READ", ["admin", "manager", "accountant", "auditor"]));

  // مدخلات الفلترة المشتركة (بلا limit/offset) — للقائمة وللمجاميع وللتصدير الشامل ⇒ الثلاثة
  // ترى نفس المجموعة حتماً (لا تصدير يخالف ما على الشاشة).
  const filterInput = useMemo(
    () => ({
      from: f.from || undefined,
      to: f.to || undefined,
      status: (f.status || undefined) as Row["status"] | undefined,
      sourceType: (f.sourceType || undefined) as Row["sourceType"] | undefined,
      channel: (f.channel || undefined) as "RETAIL" | "RECEPTION" | "PRINT" | "STORE" | "OTHER" | undefined,
      balanceState: (f.balanceState || undefined) as keyof typeof BALANCE_FILTER | undefined,
      salespersonId: f.salespersonId ? Number(f.salespersonId) : undefined,
      // "NONE" = آجل (IS NULL خادمياً) — قيمةٌ إضافية على قائمة الفلترة لا عضوٌ في `PaymentMethod`.
      paymentMethod: (f.paymentMethod || undefined) as InvoiceFilterMethod | "NONE" | undefined,
      branchId: f.branchId ? Number(f.branchId) : undefined,
      customerId: f.customerId ? Number(f.customerId) : undefined,
      delivery: (f.delivery || undefined) as keyof typeof DELIVERY_FILTER | undefined,
      deliveryPartyId: f.deliveryPartyId ? Number(f.deliveryPartyId) : undefined,
      variantId: f.variantId ? Number(f.variantId) : undefined,
      productId: f.productId ? Number(f.productId) : undefined,
      q: qDebounced || undefined,
    }),
    [f.from, f.to, f.status, f.sourceType, f.channel, f.balanceState, f.salespersonId, f.paymentMethod, f.branchId, f.customerId, f.delivery, f.deliveryPartyId, f.variantId, f.productId, qDebounced],
  );

  // عدّاد الفلاتر المفعّلة (بلا حقل البحث — اتفاقية ListToolbar) لزرّ «مسح الفلاتر».
  const activeFilterCount = [
    f.from || f.to,
    f.status,
    f.sourceType,
    f.channel,
    f.balanceState,
    f.salespersonId,
    f.paymentMethod,
    f.customerId,
    f.delivery,
    f.deliveryPartyId,
    f.variantId || f.productId,
    isElevated ? f.branchId : "",
  ].filter(Boolean).length;

  // منتقي الفترة السريع — «فارغ» = كل التواريخ (بخلاف التقارير لا نفرض شهراً افتراضياً هنا).
  const periodValue: PeriodValue = {
    from: f.from,
    to: f.to,
    preset: (f.preset || "custom") as PresetKey,
  };

  // أي تغيير في الفلاتر/البحث يعيدنا للصفحة الأولى (وإلا بقي offset قديماً على مجموعة أصغر
  // فظهرت صفحة فارغة).
  useEffect(() => {
    setPage(0);
  }, [filterInput]);

  useEffect(() => {
    sel.clear();
  }, [filterInput, page, sel.clear]);

  const rows = trpc.sales.list.useQuery(
    {
      ...filterInput,
      limit: PAGE_SIZE,
      offset: page * PAGE_SIZE,
    },
    {
      enabled: salesOperationAllowed(me.data, "sales.list", true),
      placeholderData: keepPreviousData,
    },
  );
  const data = salesOperationAllowed(me.data, "sales.list", true) ? rows.data ?? [] : [];

  // مجاميع كل النتائج المطابقة للفلتر (خادمياً، لا الصفحة المعروضة فقط) — نفس قيم فلتر list حتماً.
  // count منها = إجمالي الترقيم (نفس buildSalesListConds ⇒ مطابقة مضمونة بالبناء).
  const summary = trpc.sales.listSummary.useQuery(filterInput, {
    enabled: salesOperationAllowed(me.data, "sales.listSummary", true),
    placeholderData: keepPreviousData,
  });
  const total = salesOperationAllowed(me.data, "sales.listSummary", true) ? summary.data?.count : undefined;

  const fetchInvoiceDigitalPrintDetails = (invoiceId: number, invoiceDate?: string | Date | null) =>
    fetchDigitalReceiptDetails(utils.digitalCards.sales, { invoiceId, invoiceDate, canReadDigital, canReadDigitalSaleDetails });

  function recordPureDigitalIfApplicable(doc: NonNullable<RouterOutputs["sales"]["get"]>, digitalDetails: ReadonlyArray<DigitalReceiptDetail>): boolean {
    const pure = isPureDigitalInvoice(doc, digitalDetails);
    if (pure) setPureDigitalIds((prev) => (prev.has(doc.id) ? prev : new Set(prev).add(doc.id)));
    return pure;
  }

  function isRowPureDigital(r: Row): boolean {
    if (pureDigitalIds.has(r.id) || isPureDigitalInvoice(r as unknown as { sourceType?: string | null; allLinesDigital?: boolean | number | null }, null)) return true;
    const cachedDoc = utils.sales.get.getData({ invoiceId: r.id });
    if (!cachedDoc) return false;
    const cachedDigital = utils.digitalCards.sales.printDetails.getData({ invoiceId: r.id })
      ?? mapSaleDetailsToDigitalReceiptDetails(utils.digitalCards.sales.saleDetails.getData({ invoiceId: r.id }), cachedDoc.invoiceDate);
    return isPureDigitalInvoice(cachedDoc, cachedDigital);
  }

  const redirectToDigitalSection = (invoiceId: number) => {
    notify.warn("فاتورة بطاقات واشتراكات رقمية بالكامل", "افتح قسم الكروت والبطاقات والاشتراكات لمعالجة البطاقة نظامياً.");
    navigate(`/invoices/${invoiceId}#invoice-digital-cards-section`);
  };

  async function guardPhysicalActionOnRow(r: Row, onAllowed: () => void, blockAnyDigital = false): Promise<void> {
    if (isRowPureDigital(r)) return redirectToDigitalSection(r.id);
    let d = utils.sales.get.getData({ invoiceId: r.id }) ?? null;
    if (!d && salesOperationAllowed(me.data, "sales.get", true)) d = await utils.sales.get.fetch({ invoiceId: r.id }).catch(() => null);
    if (d) {
      const digitalDetails = await fetchInvoiceDigitalPrintDetails(d.id, d.invoiceDate);
      if (recordPureDigitalIfApplicable(d, digitalDetails) || (blockAnyDigital && hasAnyDigitalInvoiceLine(d, digitalDetails))) {
        return redirectToDigitalSection(r.id);
      }
    }
    onAllowed();
  }

  // طباعة A4 من القائمة: نجلب التفاصيل (sales.get) ثم نطبع بنفس قالب شاشة الفاتورة.
  async function printA4(invoiceId: number) {
    if (!salesOperationAllowed(me.data, "sales.get", true) || !salesOperationAllowed(me.data, "invoicePrinting.requestPrint", true) || !me.data) return notify.warn("طباعة الفاتورة غير مفوّضة لحسابك.");
    reservePrintWindow();
    try {
      const d = await utils.sales.get.fetch({ invoiceId });
      if (!d) { notify.err("تعذّر جلب الفاتورة"); return; }
      const digitalDetails = await fetchInvoiceDigitalPrintDetails(invoiceId, d.invoiceDate);
      recordPureDigitalIfApplicable(d, digitalDetails);
      const attempt = beginInvoicePrintAttempt(me.data.id, invoiceId, "A4", false);
      await utils.client.invoicePrinting.requestPrint.mutate({ invoiceId, requestId: attempt.requestId, purpose: "A4" });
      const opened = await printInvoiceA4(invoiceDetailPrintData(d, taxSettings.data?.taxRegistrationNumber ?? null, digitalDetails));
      if (opened) completeInvoicePrintAttempt(attempt);
    } catch (e) { notify.err(e); } finally { releaseReservedPrintWindow(); }
  }

  const canRetryThermal = (invoiceId: number) => salesOperationAllowed(me.data, "invoicePrinting.requestReprint", true) ||
    (salesOperationAllowed(me.data, "invoicePrinting.requestPrint", true) && hasPendingFirstInvoicePrint(me.data?.id, invoiceId, "THERMAL"));

  async function reprintThermal(invoiceId: number) {
    if (!salesOperationAllowed(me.data, "sales.get", true) || !canRetryThermal(invoiceId)) return notify.warn("إعادة طباعة الفاتورة غير مفوّضة لحسابك.");
    if (printingReceiptId != null || !me.data) return;
    reservePrintWindow();
    setPrintingReceiptId(invoiceId);
    try {
      const attempt = beginInvoicePrintAttempt(me.data.id, invoiceId, "THERMAL", true, salesOperationAllowed(me.data, "invoicePrinting.requestPrint", true));
      await utils.client.invoicePrinting[attempt.mode === "PRINT" ? "requestPrint" : "requestReprint"].mutate({ invoiceId, requestId: attempt.requestId, purpose: "THERMAL" });
      const rawDoc = await utils.sales.get.fetch({ invoiceId });
      if (!rawDoc) { notify.err("تعذّر جلب الفاتورة"); return; }
      const d = withCreditFallbackOnReceiptSource(rawDoc);
      const digitalDetails = await fetchInvoiceDigitalPrintDetails(invoiceId, d.invoiceDate);
      recordPureDigitalIfApplicable(rawDoc, digitalDetails);
      const result = digitalDetails.length > 0
        ? await printReceipt({ ...invoiceToReceipt(d), digitalDetails }, { openDrawer: false })
        : await printReceipt(invoiceToReceipt(d), { openDrawer: false });
      if (result.ok) completeInvoicePrintAttempt(attempt);
      if (!result.ok) notify.err("تعذّرت الطباعة", "حجب المتصفح نافذة الطباعة البديلة؛ اسمح بالنوافذ المنبثقة ثم أعد المحاولة");
      else if (result.via === "server") notify.ok("تمت إعادة الطباعة", `أُرسلت الفاتورة ${d.invoiceNumber} إلى طابعة الكاشير`);
      else if (result.via === "thermal") notify.ok("تمت إعادة الطباعة الحرارية", `أُرسلت الفاتورة ${d.invoiceNumber} إلى الطابعة المربوطة`);
      else notify.warn("الطابعة المباشرة غير متاحة", "افتُتحت نافذة الطباعة الحرارية البديلة");
    } catch (e) { notify.err(e); } finally { releaseReservedPrintWindow(); setPrintingReceiptId(null); }
  }

  // نسخ لفاتورة جديدة: نجلب التفاصيل ونزرعها في sessionStorage (تُقرأ مرة واحدة في /sales/new).
  // ننسخ الكمية الأصلية كاملة (الفاتورة الجديدة تعيد بيع السلّة — المرتجعات لا تنقصها)،
  // وشكل كل سطر يطابق InvoiceLine في محرّر الفواتير حرفياً.
  //
  // ⚠️ `paymentTerms` جزءٌ إلزاميّ من البذرة: بدونه تسقط الشاشة على افتراضيّ «نقدي»، و«نقدي»
  // مع حقل المدفوع الفارغ تعني في `computePaidStr()` سداداً كاملاً ⇒ نسخُ فاتورةٍ آجلة كان
  // يُنتج فاتورةً «مسدَّدة نقداً» بإيصال درج لمالٍ لم يُقبض (عجزٌ عند Z + ذمّةٌ تبخّرت).
  // تاريخ الاستحقاق **لا يُنسخ** عمداً: النسخة بيعٌ جديد، واستحقاق الأصل قد يكون ماضياً
  // فيُعمِّر ذمّةً وليدةً متأخّرةً فوراً — يضبطه الموظّف من حقلٍ يظهر لأنّ الشروط صارت آجلة.
  async function duplicateInvoice(invoiceId: number) {
    if (!canCreateSale || !salesOperationAllowed(me.data, "sales.get", true)) return notify.warn("نسخ الفاتورة وإنشاء بيع جديد غير مفوّض لحسابك.");
    try {
      const d = await utils.sales.get.fetch({ invoiceId });
      if (!d) return notify.err("تعذّر جلب الفاتورة");
      const digitalDetails = await fetchInvoiceDigitalPrintDetails(invoiceId, d.invoiceDate);
      if (recordPureDigitalIfApplicable(d, digitalDetails)) {
        return notify.warn("لا يمكن نسخ فاتورة بطاقات رقمية مباشرة", "أصدر البطاقة أو جدّد الاشتراك برقم عملية جديد من شاشة البطاقات أو نقطة البيع.");
      }
      const digitalItemIds = new Set(digitalDetails.map((item) => Number(item.invoiceItemId)).filter((id) => Number.isFinite(id)));
      const copyableItems = d.items.filter((it) => !isDigitalInvoiceLine(it, digitalItemIds));
      if (copyableItems.length === 0) return notify.warn("لا يمكن نسخ فاتورة بطاقات رقمية مباشرة", "أصدر البطاقة أو جدّد الاشتراك برقم عملية جديد.");
      if (copyableItems.length < d.items.length) notify.info("نُسخت البنود المخزنية فقط؛ البطاقات الرقمية تُضاف برقم عملية جديد.");
      sessionStorage.setItem(
        "invoice-seed",
        JSON.stringify({
          customerId: d.customerId,
          tier: d.priceTier,
          paymentTerms: derivePaymentTerms(d),
          items: copyableItems.map((it) => ({
            productId: it.productId ?? 0, variantId: it.variantId, productUnitId: it.productUnitId,
            name: variantDisplayName({ ...it, productName: it.productName ?? "" }),
            variantName: it.variantName, color: it.color, size: it.size, colorHex: it.colorHex, variantKind: it.variantKind,
            sku: it.sku ?? "", barcode: null, unit: it.unitName ?? "",
            // qty رقم في InvoiceLine (كمية لا مال) — التحويل عبر Decimal ثم toNumber.
            qty: D(it.quantity).toNumber(),
            // استرجاع معامل التحويل من baseQuantity ÷ quantity (مخزون النظام بالوحدة الأساس).
            conversionFactor: D(it.quantity).gt(0) ? D(it.baseQuantity).div(D(it.quantity)).toString() : "1",
            stockBase: 0,
            price: it.unitPrice,
            costBase: "0",
            // خصم السطر المحفوظ مبلغٌ مطلق ⇒ يُنسخ كنوع "amount".
            discount: D(it.discountAmount ?? 0).gt(0) ? String(it.discountAmount) : "0",
            discountType: "amount",
            note: "",
            ...((it as { recipeSelections?: unknown[] }).recipeSelections?.length
              ? { recipeSelections: (it as { recipeSelections?: unknown[] }).recipeSelections }
              : {}),
          })),
        }),
      );
      navigate("/sales/new");
    } catch (e) {
      notify.err(e);
    }
  }

  const columns = useMemo<ColumnDef<Row, unknown>[]>(
    () => [
      {
        id: "customerAndInvoice",
        header: "العميل / رقم الفاتورة",
        accessorFn: (r) => [r.customerName ?? "عميل نقدي", r.invoiceNumber].filter(Boolean).join(" · "),
        meta: { width: "stacked" },
        cell: ({ row }) => {
          const r = row.original;
          const n = r.customerName;
          const id = r.customerId;
          return (
            <StackedEntityCell
              primary={
                <div className="flex flex-col gap-0.5">
                  <span className="inline-flex items-center gap-1.5 flex-wrap">
                    {n && id && canOpenStatement ? (
                      <Link href={`/customers-statement?id=${id}`} className="text-primary hover:underline font-semibold" title={n ? `${n} (فتح كشف حساب العميل)` : "فتح كشف حساب العميل"}>
                        {n}
                      </Link>
                    ) : (
                      <span className="font-semibold">{custName(n)}</span>
                    )}
                    {r.customerPhone && (
                      <span className="inline-flex items-center gap-0.5 font-mono text-2xs text-muted-foreground" dir="ltr">
                        <Phone className="size-2.5 text-muted-foreground" />
                        <span>{r.customerPhone}</span>
                      </span>
                    )}
                  </span>
                  {r.customerAddress && (
                    <span className="inline-flex items-center gap-1 text-2xs text-muted-foreground truncate max-w-[200px]" title={r.customerAddress}>
                      <MapPin className="size-2.5 text-muted-foreground shrink-0" />
                      <span className="truncate">{r.customerAddress}</span>
                    </span>
                  )}
                </div>
              }
              primaryTitle={n ?? undefined}
              secondary={r.invoiceNumber}
              secondaryTitle="معاينة تفاصيل الفاتورة"
              onSecondaryClick={salesOperationAllowed(me.data, "sales.get", true) ? () => setDrawerInvoiceId(r.id) : undefined}
              copyValue={r.invoiceNumber}
              copyTitle="نسخ رقم الفاتورة"
              secondaryBadge={
                r.correctedByInvoiceId != null || r.correctionOfInvoiceId != null ? (
                  <span className="inline-flex items-center gap-1 shrink-0">
                    {r.correctedByInvoiceId != null && <span className="rounded bg-[var(--sem-warn-bg)] px-1 py-px text-2xs font-bold text-[var(--sem-warn)]">مُستبدَلة</span>}
                    {r.correctionOfInvoiceId != null && <span className="rounded bg-[var(--sem-info-bg)] px-1 py-px text-2xs font-bold text-[var(--sem-info)]">تصحيح</span>}
                  </span>
                ) : undefined
              }
            />
          );
        },
      },
      {
        accessorKey: "invoiceDate",
        header: "التاريخ",
        meta: { kind: "date" },
        cell: (c) => fmtDate(c.getValue() as string),
      },
      {
        id: "financialSummary",
        header: "المبالغ (الإجمالي / المتبقي)",
        accessorFn: (r) => `${fmt(r.total)} (مدفوع: ${fmt(r.paidAmount)})`,
        meta: { kind: "money" },
        sortDescFirst: true,
        sortingFn: (a, b) => D(a.original.total || 0).cmp(D(b.original.total || 0)),
        cell: ({ row }) => {
          const r = row.original;
          const total = D(r.total ?? 0);
          const paid = D(r.paidAmount ?? 0);
          const returned = D(r.returnedTotal ?? 0);
          const payState = resolveInvoiceListPayState(r);
          const remaining = D(payState.remainingAmount);
          const isSettled = payState.settled && total.gt(0);
          return (
            <div className="flex flex-col items-end gap-0.5 whitespace-nowrap">
              <span className="font-semibold tabular-nums whitespace-nowrap" dir="ltr">{fmt(total.toFixed(2))}</span>
              {returned.gt(0) && <span className="text-2xs text-muted-foreground whitespace-nowrap">مرتجع: {fmt(returned.toFixed(2))} · الصافي: {fmt(total.minus(returned).toFixed(2))}</span>}
              <div className="flex items-center gap-1.5 text-2xs tabular-nums whitespace-nowrap">
                {remaining.gt(0) && paid.gt(0) && (
                  <span className="text-muted-foreground whitespace-nowrap" title="المدفوع">مدفوع: {fmt(paid.toFixed(2))}</span>
                )}
                {remaining.gt(0) ? (
                  <span className="font-medium text-money-negative whitespace-nowrap" title="المتبقي للتحصيل">متبقٍ: {fmt(remaining.toFixed(2))}</span>
                ) : isSettled ? (
                  <span className="font-medium text-money-positive whitespace-nowrap" title="مسدد بالكامل">مسدد</span>
                ) : null}
              </div>
            </div>
          );
        },
      },
      {
        id: "paymentAndCollection",
        header: "طريقة الدفع والتحصيل",
        accessorFn: (r) => paymentLabel(r),
        cell: ({ row }) => {
          const r = row.original;
          const depositDue = isDepositDue(r);
          return (
            <div className="flex flex-col items-start gap-1">
              {r.paymentMode === "CREDIT" && !r.collectCreditOnDelivery ? (
                <span className="inline-block rounded-full px-2 py-0.5 text-xs font-semibold badge-stock-low">آجل — على حساب العميل</span>
              ) : codInTransit(r) ? (
                <span className="inline-block rounded-full px-2 py-0.5 text-xs font-semibold badge-stock-low">الدفع عند الاستلام</span>
              ) : r.paymentMethod ? (
                <span className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-semibold ${paymentMethodClass(r.paymentMethod)}`}>{r.paymentMethod === "CARD" && <CardBrandLogos size="xs" />}{paymentMethodLabel(r.paymentMethod)}</span>
              ) : (
                <span className="text-muted-foreground text-xs">—</span>
              )}
              {depositDue && <span className="inline-block rounded-full px-1.5 py-0.5 text-2xs font-bold badge-stock-low">{r.paymentMode === "CREDIT" && !r.collectCreditOnDelivery ? "دفعة مسبقة — متبقٍ آجل" : "عربون — متبقٍ للتحصيل"}</span>}
              {r.paymentMode === "CREDIT" && D(r.paidAmount).gt(0) && r.paymentMethod && <span className="text-2xs text-muted-foreground">الدفعة: {paymentMethodLabel(r.paymentMethod)}</span>}
              {codInTransit(r) && D(r.paidAmount).gt(0) && r.paymentMethod && (
                <span className="inline-flex items-center gap-1 text-2xs text-muted-foreground">عربون: {r.paymentMethod === "CARD" && <CardBrandLogos size="xs" />}{paymentMethodLabel(r.paymentMethod)}</span>
              )}
            </div>
          );
        },
      },
      {
        accessorKey: "status",
        header: "الحالة",
        meta: { kind: "status" },
        cell: (c) => {
          const s = c.getValue() as string;
          return (
            <span className={`inline-block rounded-full px-2 py-0.5 text-xs ${STATUS_CLS[s] ?? "bg-muted"}`}>
              {invoiceStatusLabel(s)}
            </span>
          );
        },
      },
      // عمود «الفرع» — للمرتفعين حين الفلتر «كل الفروع» فقط (سطر واحد لكل فرع لا معنى لتمييزه).
      ...(showBranchCol
        ? [{
            id: "branch",
            header: "الفرع",
            accessorFn: (r: Row) => branchNames.get(r.branchId) ?? `#${r.branchId}`,
            meta: { kind: "text" as const },
            cell: ({ row }: { row: { original: Row } }) => branchNames.get(row.original.branchId) ?? `#${row.original.branchId}`,
          } as ColumnDef<Row, unknown>]
        : []),
      {
        id: "channel",
        header: "القناة",
        accessorFn: (r) => invoiceChannelLabel(deriveInvoiceChannel(r)),
        meta: { kind: "text" },
        cell: ({ row }) => {
          const r = row.original;
          return (
            <div className="flex min-w-0 flex-col items-start gap-0.5">
              <InvoiceChannelBadge row={r} />
              {r.workOrderNumber ? (canUserReadModule(me.data, "workorders")
                ? <button type="button" onClick={() => navigate(`/work-orders/${r.workOrderId}`)} className="font-mono text-2xs text-muted-foreground underline-offset-2 hover:underline" dir="ltr" title="فتح أمر الشغل">{r.workOrderNumber}</button>
                : <span className="font-mono text-2xs text-muted-foreground" dir="ltr">{r.workOrderNumber}</span>
              ) : r.onlineOrderNumber ? (
                <button type="button" onClick={() => navigate(`/store-admin?tab=orders&search=${encodeURIComponent(r.onlineOrderNumber!)}`)} className="font-mono text-2xs text-muted-foreground underline-offset-2 hover:underline" dir="ltr" title="فتح طلب المتجر">
                  {r.onlineOrderNumber}
                </button>
              ) : null}
            </div>
          );
        },
      },
      {
        id: "delivery",
        header: "التوصيل",
        accessorFn: deliveryLabel,
        meta: { kind: "status" },
        cell: ({ row }) => {
          const r = row.original;
          if (!r.consignmentStatus) return <span className="text-muted-foreground">—</span>;
          const st = CONSIGNMENT_STATUS[r.consignmentStatus] ?? { label: r.consignmentStatus, cls: "bg-muted" };
          return (
            <div className="flex flex-col items-start gap-0.5">
              <span className={`inline-block rounded-full px-2 py-0.5 text-xs font-semibold ${st.cls}`}>توصيل — {deliveryLabel(r)}</span>
              <span className="text-2xs text-muted-foreground">{r.deliveryPartyName ?? "—"}{r.consignmentNumber ? <span className="ms-1 font-mono" dir="ltr">{r.consignmentNumber}</span> : null}</span>
            </div>
          );
        },
      },
      {
        accessorKey: "salespersonName",
        header: "موظف المبيعات",
        meta: { kind: "text" },
        cell: (c) => (c.getValue() as string) ?? "—",
      },
      {
        id: "shiftDevice",
        header: "الوردية / المحطة",
        accessorFn: (r) => [r.shiftId ? `#${r.shiftId}` : "", r.deviceId ?? ""].filter(Boolean).join(" "),
        meta: { kind: "code" },
        cell: ({ row }) => {
          const stationTip = row.original.deviceId ? `المحطة: ${row.original.deviceId}` : undefined;
          return (
            <span className="inline-block whitespace-nowrap text-xs" title={stationTip}>
              {row.original.shiftId ? (
                canUserReadModule(me.data, "treasury") ? (
                  <Link href={`/treasury?tab=shifts&shiftId=${row.original.shiftId}`} className="font-mono text-primary hover:underline" title={stationTip}>
                    #{row.original.shiftId}
                  </Link>
                ) : (
                  <span className="font-mono">#{row.original.shiftId}</span>
                )
              ) : (
                "—"
              )}
            </span>
          );
        },
      },
      {
        id: "action",
        header: "إجراء",
        enableSorting: false,
        meta: { kind: "actions", stickyActions: true },
        cell: (c) => {
          const r = c.row.original;
          const { settled } = resolveInvoiceListPayState(r);
          const hasRemainingExtra = Boolean((r as { hasRemainingExtraCharges?: boolean }).hasRemainingExtraCharges);
          const rowPureDigital = isRowPureDigital(r);
          const returnable = !rowPureDigital && r.status !== "CANCELLED" && (r.status !== "RETURNED" || hasRemainingExtra) && r.status !== "SUPERSEDED" && r.sourceType !== "WORKORDER";
          const canPayRow = !settled && salesOperationAllowed(me.data, "sales.pay", false);
          const canThermalRow = salesOperationAllowed(me.data, "sales.get", true);
          return (
            <div className="flex items-center justify-end gap-1">
              {canPayRow && (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="h-7 px-2 text-xs font-bold"
                  onClick={() => setPayTarget(r)}
                >
                  تسديد
                </Button>
              )}
              {canThermalRow && (
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className="h-7 px-2 text-xs"
                  disabled={printingReceiptId != null}
                  onClick={() => void reprintThermal(r.id)}
                >
                  طباعة
                </Button>
              )}
              <RowActions
                mode="menu"
              contact={{
                phone: r.customerPhone,
                label: `واتساب ${custName(r.customerName)}`,
                message: buildInvoiceMessage({
                  invoiceNumber: r.invoiceNumber,
                  invoiceDate: r.invoiceDate ? String(r.invoiceDate) : null,
                  customerName: r.customerName,
                  total: r.total,
                  paidAmount: r.paidAmount,
                  // المرتجَع يُطرح من «المتبقّي» في الرسالة — بدونه تُطالِب برسالةٍ بمالٍ رُدَّ فعلاً.
                  returnedTotal: r.returnedTotal,
                  status: r.status,
                }),
                disabledReason: "لا يوجد رقم واتساب مرتبط بهذه الفاتورة",
                gate: { module: "sales", level: "READ" },
              }}
              actions={[
                {
                  key: "view",
                  kind: "view",
                  label: "معاينة الفاتورة",
                  onSelect: () => setDrawerInvoiceId(r.id),
                  gate: {operations: ["sales.get"],  module: "sales", level: "READ" },
                },
                {
                  key: "thermal-print",
                  kind: "print",
                  label: printingReceiptId === r.id ? "جارٍ إعادة الطباعة…" : "إعادة طباعة حرارية",
                  onSelect: () => void reprintThermal(r.id),
                  disabled: printingReceiptId != null,
                  disabledReason: "توجد عملية طباعة قيد التنفيذ",
                  hidden: !salesOperationAllowed(me.data, "sales.get", true),
                  gate: {operations: [hasPendingFirstInvoicePrint(me.data?.id, r.id, "THERMAL") && salesOperationAllowed(me.data, "invoicePrinting.requestPrint", true) ? "invoicePrinting.requestPrint" : "invoicePrinting.requestReprint"], module: "sales", level: "READ" },
                },
                {
                  key: "print",
                  kind: "print",
                  label: "طباعة A4",
                  onSelect: () => void printA4(r.id),
                  hidden: !salesOperationAllowed(me.data, "sales.get", true),
                  gate: {operations: ["invoicePrinting.requestPrint"], module: "sales", level: "READ" },
                },
                {
                  key: "download-pdf",
                  kind: "export",
                  icon: Download,
                  label: "تنزيل PDF",
                  onSelect: () =>
                    downloadOfficialPdf({
                      kind: "INVOICE",
                      documentId: r.id,
                      documentNumber: r.invoiceNumber,
                      fetcher: (params) => utils.client.documentDelivery.downloadPdf.mutate(params),
                    }),
                  gate: {operations: ["documentDelivery.downloadPdf"],  module: "sales", level: "READ" },
                },
                {
                  key: "correct", kind: "correct", icon: FileWarning, label: "تعديل / استبدال موثّق",
                  onSelect: () => void guardPhysicalActionOnRow(r, () => navigate(`/invoices/${r.id}/correct`), true),
                  hidden: rowPureDigital || !salesOperationAllowed(me.data, "sales.get", true) || ["CANCELLED", "RETURNED", "SUPERSEDED"].includes(r.status) || r.sourceType === "WORKORDER" || (!!r.consignmentStatus && r.consignmentStatus !== "CANCELLED") || !D(r.returnedTotal ?? "0").isZero(),
                  gate: { operations: ["sales.reissue", "salesControl.requestExchange"], roles: ["manager"], module: "sales", level: "FULL" },
                },
                {
                  key: "digital-cards-section", kind: "view", icon: CreditCard, label: "قسم الكروت والبطاقات والاشتراكات",
                  href: `/invoices/${r.id}#invoice-digital-cards-section`,
                  hidden: !rowPureDigital || !salesOperationAllowed(me.data, "sales.get", true),
                  gate: { operations: ["sales.get"], module: "sales", level: "READ" },
                },
                {
                  key: "dispatch", kind: "transfer", icon: Truck, label: "إسناد للتوصيل",
                  onSelect: () => void guardPhysicalActionOnRow(r, () => setDispatchTarget(r)),
                  hidden: rowPureDigital || (!!r.consignmentStatus && r.consignmentStatus !== "CANCELLED" && r.consignmentStatus !== "RETURNED") || ["CANCELLED", "RETURNED", "SUPERSEDED"].includes(r.status) || r.sourceType === "ONLINE",
                  gate: { operations: ["delivery.dispatchInvoice"], roles: ["manager", "cashier"], module: "store", level: "FULL" },
                },
                {
                  key: "switch-delivery", kind: "edit", icon: ArrowLeftRight, label: "تحويل / تعديل التوصيل",
                  onSelect: () => void guardPhysicalActionOnRow(r, () => setSwitchTarget(r)),
                  hidden: rowPureDigital || !canSwitchInvoiceDelivery(me.data, r),
                  gate: { operations: ["sales.switchDeliveryMethod"], anyOf: [{ roles: ["cashier", "manager"], module: "sales", level: "FULL" }, { roles: ["cashier", "manager"], module: "workorders", level: "FULL" }] },
                },
                {
                  key: "cancel-delivery", kind: "cancel", label: "إلغاء إسناد التوصيل", onSelect: () => setCancelDeliveryTarget(r), variant: "destructive",
                  hidden: r.consignmentId == null || !["ASSIGNED", "ACCEPTED", "OUT_FOR_DELIVERY", "FAILED"].includes(r.consignmentParcelStatus ?? ""),
                  gate: { operations: ["delivery.cancelAssignment"], roles: ["manager", "cashier"], module: "store", level: "FULL" },
                },
                {
                  key: "duplicate", kind: "duplicate", label: "نسخ لفاتورة جديدة", onSelect: () => void duplicateInvoice(r.id),
                  hidden: rowPureDigital || !salesOperationAllowed(me.data, "sales.get", true),
                  gate: { operations: ["sales.create"], roles: ["cashier", "manager"], module: "sales", level: "FULL" },
                },
                {
                  key: "pay", kind: "pay", label: "تسديد دفعة", onSelect: () => setPayTarget(r), hidden: settled,
                  gate: { operations: ["sales.pay"], roles: ["cashier", "manager"], module: "sales", level: "FULL" },
                },
                { key: "return", kind: "reverse", label: "مرتجع", href: `/returns?portal=sales&invoice=${encodeURIComponent(r.invoiceNumber)}`, hidden: !returnable, gate: { operations: ["returns.create", "returns.executeSalesReturnCart"], ...{ anyOf: [{ roles: ["cashier", "manager"], module: "sales", level: "FULL" }, { roles: ["cashier", "manager", "print_operator"], module: "workorders", level: "FULL" }, { roles: ["cashier", "manager", "print_operator"], module: "pos", level: "FULL" }] } } },
                { key: "cancel", kind: "cancel", variant: "destructive", label: "إلغاء الفاتورة", onSelect: () => void guardPhysicalActionOnRow(r, () => setCancelInvoiceId(r.id), true), hidden: !returnable || r.consignmentStatus === "DELIVERED" || r.consignmentStatus === "PARTIAL", gate: { operations: ["sales.cancel", "sales.cancelUnpaidCod"], ...{ anyOf: [{ roles: ["cashier", "manager"], module: "sales", level: "FULL" }, { roles: ["cashier", "manager", "print_operator"], module: "workorders", level: "FULL" }, { roles: ["cashier", "manager", "print_operator"], module: "pos", level: "FULL" }] } } },
              ]}
            />
            </div>
          );
        },
      },
    ],
    [printingReceiptId, showBranchCol, branchNames, canOpenStatement, me.data, pureDigitalIds],
  );
  const invoiceOperation = useMemo(() => ({
    getOperation: (invoice: Row) => ({
      actor: {
        userId: invoice.createdBy,
        name: invoice.salespersonName,
        source: invoice.createdBy == null ? "legacy" as const : "user" as const,
      },
      action: { code: "sale.create", label: "إنشاء فاتورة مبيعات" },
      subject: { type: "invoice", label: "فاتورة", id: invoice.invoiceNumber },
      at: invoice.createdAt,
    }),
    label: "تتبّع الإنشاء",
  }), []);

  // الصُفوف المُحَدَّدة + تَجهيز نَصّ TSV ومُلَخَّص واتساب لِزِرّ «نَسخ المُحَدَّد كَـ».
  // الفِكرة: TSV لِلَّصق في Excel، ومُلَخَّص نَصّي مُكَثَّف لِواتساب الإدارة.
  const TSV_HEADERS = useMemo(() => ["رقم الفاتورة", "التاريخ", "العميل", "المصدر", "القناة", "رقم أمر الشغل", "التوصيل", "موظف المبيعات", "الوردية", "محطة البيع", "الإجمالي", "المدفوع", "المتبقي", "طريقة الدفع", "الحالة"], []);
  const selectedRows = useMemo(() => data.filter((r) => sel.isSelected(r.id)), [data, sel]);
  const selectedTsv = useMemo(() => {
    if (!selectedRows.length) return "";
    const rows = selectedRows.map((r) => ({
      "رقم الفاتورة": r.invoiceNumber,
      التاريخ: fmtDate(r.invoiceDate),
      العميل: custName(r.customerName),
      المصدر: sourceTypeLabel(r.sourceType),
      القناة: invoiceChannelLabel(deriveInvoiceChannel(r)),
      "رقم أمر الشغل": r.workOrderNumber ?? r.onlineOrderNumber ?? "",
      التوصيل: deliveryCell(r),
      "موظف المبيعات": r.salespersonName ?? "",
      الوردية: r.shiftId ?? "",
      "محطة البيع": r.deviceId ?? "",
      الإجمالي: Number(r.total),
      المدفوع: Number(r.paidAmount),
      المتبقي: Number(D(r.total).minus(D(r.paidAmount)).minus(D(r.returnedTotal ?? "0")).toFixed(2)),
      "طريقة الدفع": paymentLabel(r),
      الحالة: exportStatusLabel(r.status),
    }));
    return formatTableAsTSV(TSV_HEADERS, rows);
  }, [selectedRows, TSV_HEADERS]);
  const selectedWhatsApp = useMemo(() => {
    if (!selectedRows.length) return "";
    const lines: string[] = [];
    lines.push(`ملخّص الفواتير (${selectedRows.length.toLocaleString("ar-IQ-u-nu-latn")})`);
    let sumTotal = D(0);
    let sumPaid = D(0);
    let sumReturned = D(0);
    let sumRemaining = D(0);
    for (const r of selectedRows) {
      const t = D(r.total);
      const p = D(r.paidAmount);
      const ret = D((r as { returnedTotal?: string | null }).returnedTotal ?? 0);
      const rawRem = t.minus(ret).minus(p);
      const rem = rawRem.gt(0) ? rawRem : D(0);
      sumTotal = sumTotal.plus(t);
      sumPaid = sumPaid.plus(p);
      sumReturned = sumReturned.plus(ret);
      sumRemaining = sumRemaining.plus(rem);
      const customer = custName(r.customerName);
      const st = exportStatusLabel(r.status);
      const salesperson = r.salespersonName ?? "—";
      lines.push(`• ${r.invoiceNumber} — ${customer} — ${salesperson} — ${fmt(r.total)} (${st})`);
    }
    lines.push("");
    lines.push(`الإجمالي: ${fmt(sumTotal.toString())}`);
    if (sumReturned.gt(0)) lines.push(`المرتجع: ${fmt(sumReturned.toString())}`);
    lines.push(`المسدَّد: ${fmt(sumPaid.toString())}`);
    lines.push(`المتبقي: ${fmt(sumRemaining.toString())}`);
    return lines.join("\n");
  }, [selectedRows]);

  const canFirstPrintBatch = salesOperationAllowed(me.data, "invoicePrinting.requestPrint", true);
  const canReprintBatch = salesOperationAllowed(me.data, "invoicePrinting.requestReprint", true);
  const canPrintBatch = salesOperationAllowed(me.data, "sales.get", true) && (canReprintBatch || (canFirstPrintBatch && selectedRows.length > 0 && selectedRows.every((r) => hasPendingFirstInvoicePrint(me.data?.id, r.id, "A4"))));
  const printSelectedInvoices = () => {
    if (!selectedRows.length || !canPrintBatch || !me.data) return;
    void printSelectedSalesInvoices({ selectedIds: selectedRows.map((r) => r.id), utils, userId: me.data.id, userName: me.data.name, companyTaxId: taxSettings.data?.taxRegistrationNumber ?? null, canFirstPrint: canFirstPrintBatch, canReprint: canReprintBatch });
  };

  return (
    <div className="space-y-2.5">
      <ListToolbar
        title="المبيعات"
        pageTitle
        count={total}
        loading={rows.isLoading}
        search={{
          value: f.q,
          onChange: (value) => setF({ q: value }),
          placeholder: "رقم الفاتورة أو العميل…",
          barcode: true,
          autoFocus: true,
        }}
        quickFilters={
          <PeriodFilter
            value={periodValue}
            onChange={(v) =>
              setF({
                from: v.from,
                to: v.to,
                preset: v.preset === "custom" ? "" : v.preset,
              })
            }
          />
        }
        activeFilterCount={activeFilterCount}
        onResetFilters={resetF}
        exportSpec={{
          filename: "المبيعات",
          rows: data,
          columns: INVOICE_EXPORT_COLUMNS,
          fetchAll: () =>
            fetchAllPaged<Row>((offset, limit) => utils.sales.list.fetch({ ...filterInput, limit, offset }).then((result) => ({ rows: (result ?? []) as Row[] })), { pageSize: 500 }),
        }}
        add={canCreateSale || salesDigitalAllowed(me.data) ? { onClick: () => navigate("/sales/new"), label: "فاتورة جديدة" } : undefined}
        secondaryActions={
          salesOperationAllowed(me.data, "reports.salesByDimension", me.data?.role === "admin" || me.data?.role === "manager")
            ? [{ label: "تقرير الموظفين", onSelect: () => navigate("/reports/sales-by-dimension") }]
            : undefined
        }
        filters={
          <div className="grid grid-cols-1 gap-3 md:grid-cols-3 xl:grid-cols-4">
            <div className="space-y-1">
              <Label htmlFor="inv-f-status" className="text-xs">
                الحالة
              </Label>
              {/* قيمة «ALL» الحارسة: Radix يرفض بند القيمة الفارغة، فتبقى الحالة "" في الـURL نظيفة. */}
              <AppSelect id="inv-f-status" value={f.status || "ALL"} onValueChange={(v) => setF({ status: v === "ALL" ? "" : v })}>
                <option value="ALL">— كل الحالات —</option>
                {INVOICE_STATUSES.map((k) => (
                  <option key={k} value={k}>
                    {invoiceStatusLabel(k)}
                  </option>
                ))}
              </AppSelect>
            </div>
            <div className="space-y-1">
              <Label htmlFor="inv-f-method" className="text-xs">
                طريقة الدفع
              </Label>
              <AppSelect id="inv-f-method" value={f.paymentMethod || "ALL"} onValueChange={(v) => setF({ paymentMethod: v === "ALL" ? "" : v })}>
                <option value="ALL">— كل الطرق —</option>
                {POS_METHODS.map((m) => (
                  <option key={m.v} value={m.v}>
                    {m.label}
                  </option>
                ))}
                <option value="MIXED">مقسّم (نقدي + بطاقة)</option>
                <option value="NONE">آجل / غير مسدّدة</option>
              </AppSelect>
            </div>
            <div className="space-y-1">
              <Label htmlFor="inv-f-salesperson" className="text-xs">
                موظف المبيعات
              </Label>
              <AppSelect id="inv-f-salesperson" value={f.salespersonId || "ALL"} onValueChange={(v) => setF({ salespersonId: v === "ALL" ? "" : v })}>
                <option value="ALL">— كل الموظفين —</option>
                {(salespeople.data ?? []).map((u) =>
                  u.id != null ? (
                    <option key={u.id} value={String(u.id)}>
                      {u.name}
                    </option>
                  ) : null,
                )}
              </AppSelect>
            </div>
            <div className="space-y-1">
              <Label htmlFor="inv-f-channel" className="text-xs">
                القناة
              </Label>
              <AppSelect id="inv-f-channel" value={f.channel || "ALL"} onValueChange={(v) => setF({ channel: v === "ALL" ? "" : v })}>
                <option value="ALL">— كل القنوات —</option>
                {invoiceChannelOptions().map((c) => (
                  <option key={c.value} value={c.value}>
                    {c.label}
                  </option>
                ))}
              </AppSelect>
            </div>
            <div className="space-y-1">
              <Label htmlFor="inv-f-source" className="text-xs">
                نوع العملية
              </Label>
              <AppSelect id="inv-f-source" value={f.sourceType || "ALL"} onValueChange={(v) => setF({ sourceType: v === "ALL" ? "" : v })}>
                <option value="ALL">— كل الأنواع —</option>
                {Object.entries(SOURCE_TYPE_AR).map(([k, v]) => (
                  <option key={k} value={k}>
                    {v}
                  </option>
                ))}
              </AppSelect>
            </div>
            <div className="space-y-1">
              <Label htmlFor="inv-f-balance" className="text-xs">
                حالة التحصيل
              </Label>
              <AppSelect id="inv-f-balance" value={f.balanceState || "ALL"} onValueChange={(v) => setF({ balanceState: v === "ALL" ? "" : v })}>
                <option value="ALL">— كل حالات التحصيل —</option>
                {Object.entries(BALANCE_FILTER).map(([k, v]) => (
                  <option key={k} value={k}>
                    {v}
                  </option>
                ))}
              </AppSelect>
            </div>
            <div className="space-y-1">
              <Label htmlFor="inv-f-delivery" className="text-xs">
                التوصيل
              </Label>
              <AppSelect id="inv-f-delivery" value={f.delivery || "ALL"} onValueChange={(v) => setF({ delivery: v === "ALL" ? "" : v })}>
                <option value="ALL">— الكل (مع وبلا توصيل) —</option>
                {Object.entries(DELIVERY_FILTER).map(([k, v]) => (
                  <option key={k} value={k}>
                    {v}
                  </option>
                ))}
              </AppSelect>
            </div>
            {(f.delivery || f.deliveryPartyId) && !deliveryParties.isError && (
              <div className="space-y-1">
                <Label htmlFor="inv-f-delivery-party" className="text-xs">
                  جهة التوصيل
                </Label>
                <AppSelect id="inv-f-delivery-party" value={f.deliveryPartyId || "ALL"} onValueChange={(v) => setF({ deliveryPartyId: v === "ALL" ? "" : v })}>
                  <option value="ALL">— كل الجهات —</option>
                  {(deliveryParties.data ?? []).map((p) => (
                    <option key={p.id} value={String(p.id)}>
                      {p.name}
                    </option>
                  ))}
                </AppSelect>
              </div>
            )}
            {isElevated && (
              <div className="space-y-1">
                <Label htmlFor="inv-f-branch" className="text-xs">
                  الفرع
                </Label>
                <AppSelect id="inv-f-branch" value={f.branchId || "ALL"} onValueChange={(v) => setF({ branchId: v === "ALL" ? "" : v })}>
                  <option value="ALL">— كل الفروع —</option>
                  {(branches.data ?? []).map((b) => (
                    <option key={b.id} value={String(b.id)}>
                      {b.name}
                    </option>
                  ))}
                </AppSelect>
              </div>
            )}
            <div className="space-y-1 md:col-span-2">
              <Label className="text-xs">العميل</Label>
              <CustomerFilter customerId={f.customerId ? Number(f.customerId) : null} onChange={(id) => setF({ customerId: id != null ? String(id) : "" })} />
            </div>
          </div>
        }
      />

      <DataTable
        columns={columns}
        data={data}
        operation={invoiceOperation}
        searchable={false}
        loading={rows.isLoading}
        // صدق الخطأ: الرفض ٤٠٣/انقطاع الشبكة كان يُعرَض «لا فواتير مطابقة» فيُقرأ «لا فواتير لي».
        errorState={{
          isError: rows.isError,
          message: rows.error?.message,
          onRetry: () => void rows.refetch(),
        }}
        emptyText="لا فواتير مطابقة."
        selection={sel}
        getRowId={(r) => r.id}
        getRowSelectionLabel={(r) => `تحديد الفاتورة ${r.invoiceNumber}`}
        getRowClassName={(r) => (isDepositDue(r) ? "bg-[var(--sem-warn-bg)] shadow-[inset_-3px_0_0_var(--sem-warn)]" : undefined)}
        serverSearch={{ value: f.q, onChange: (v) => setF({ q: v }) }}
        serverPagination={{
          page,
          onPageChange: setPage,
          pageSize: PAGE_SIZE,
          total,
          isFetching: rows.isFetching,
        }}
        statusSummary={
          salesOperationAllowed(me.data, "sales.listSummary", true) && summary.data ? (
            <>
              <span>
                الفواتير: <b className="tabular-nums" dir="ltr">{summary.data.count.toLocaleString("ar-IQ-u-nu-latn")}</b>
              </span>
              <span>
                الإجمالي: <b className="tabular-nums" dir="ltr">{fmt(summary.data.totalAmount)}</b>
              </span>
              <span>
                المسدَّد: <b className="tabular-nums text-money-positive" dir="ltr">{fmt(summary.data.paidAmount)}</b>
              </span>
              <span>
                المتبقي: <b className="tabular-nums text-[var(--stock-low)]" dir="ltr">{fmt(summary.data.dueAmount)}</b>
              </span>
            </>
          ) : undefined
        }
        mobileCardRenderer={(r) => {
          const stLabel = invoiceStatusLabel(r.status);
          // خريطة variant من المصدر الوحيد (shared/invoiceStatus) — كانت محلّية هنا بـdestructive/secondary
          // بينما ReceptionInvoiceQueue.tsx كانت default/secondary/outline والحاصل: PAID بلونٍ مختلف
          // بصرياً على شاشتَي «الفواتير» و«طابور الاستقبال» رغم أنّها الحالة نفسها.
          const badgeVariant = invoiceStatusBadgeVariant(r.status);

          const due = D(r.total)
            .minus(D(r.paidAmount))
            .minus(D(r.returnedTotal ?? "0"));
          const hasDue = due.gt(0) && r.status !== "CANCELLED" && r.status !== "RETURNED";

          return (
            <MobileDataCard
              key={r.id}
              title={r.invoiceNumber}
              subtitle={custName(r.customerName) + (r.salespersonName ? ` · ${r.salespersonName}` : "")}
              badge={{
                label: stLabel,
                variant: badgeVariant,
              }}
              amount={{
                value: fmt(r.total),
                label: hasDue ? `متبقٍ: ${fmt(due.toString())}` : undefined,
                positive: r.status === "PAID",
                negative: r.status === "RETURNED" || r.status === "CANCELLED",
              }}
              metadata={[
                {
                  label: "التاريخ",
                  value: fmtDate(r.invoiceDate),
                  icon: Calendar,
                },
                { label: "الدفع", value: paymentLabel(r), icon: !codInTransit(r) && r.paymentMethod === "CARD" ? CardBrandIcon : CreditCard },
                { label: "النوع", value: sourceTypeLabel(r.sourceType) },
                ...(r.consignmentStatus
                  ? [
                      {
                        label: "التوصيل",
                        value: CONSIGNMENT_STATUS[r.consignmentStatus]?.label ?? r.consignmentStatus,
                        icon: Truck,
                      },
                    ]
                  : []),
              ]}
              onClick={salesOperationAllowed(me.data, "sales.get", true) ? () => navigate(`/invoices/${r.id}`) : undefined}
              primaryAction={salesOperationAllowed(me.data, "sales.get", true) && canRetryThermal(r.id) ? {
                label: "وصل",
                icon: Printer,
                disabled: printingReceiptId === r.id,
                onClick: () => void reprintThermal(r.id),
              } : undefined}
            />
          );
        }}
      />

      {/* شَريط التَحديد المُتَعَدِّد — يَظهَر عِند تَحديد صَفّ واحِد فَأَكثَر. */}
      <SelectionBar
        count={sel.count}
        onClear={sel.clear}
        onPrint={canPrintBatch ? () => void printSelectedInvoices() : undefined}
        onExport={() => {
          if (!selectedRows.length) return;
          exportRows(selectedRows, {
            filename: "المبيعات-المُحَدَّدة",
            columns: [
              { key: "invoiceNumber", header: "رقم الفاتورة" },
              { key: "invoiceDate", header: "التاريخ", map: (r) => fmtDate(r.invoiceDate) },
              { key: "customerName", header: "العميل", map: (r) => custName(r.customerName) },
              { key: "sourceType", header: "المصدر", map: (r) => sourceTypeLabel(r.sourceType) },
              { key: "consignmentStatus", header: "التوصيل", map: (r) => deliveryCell(r) },
              { key: "salespersonName", header: "موظف المبيعات", map: (r) => r.salespersonName ?? "" },
              { key: "shiftId", header: "رقم الوردية", map: (r) => r.shiftId ?? "" },
              { key: "deviceId", header: "محطة البيع", map: (r) => r.deviceId ?? "" },
              { key: "total", header: "الإجمالي", map: (r) => Number(r.total) },
              { key: "paidAmount", header: "المدفوع", map: (r) => Number(r.paidAmount) },
              { key: "paymentMethod", header: "طريقة الدفع", map: (r) => paymentLabel(r) },
              { key: "status", header: "الحالة", map: (r) => exportStatusLabel(r.status) },
            ],
          });
        }}
      />
      {/* زِرّ «نَسخ المُحَدَّد كَـ» — يَظهَر بِجانب شَريط التَحديد بِنَفس الشَرط. */}
      {sel.count > 0 && (
        <div className="sticky bottom-16 z-20 mx-auto flex w-fit items-center justify-center">
          <CopyAsMenu label="نسخ المُحَدَّد" tsv={selectedTsv} whatsapp={selectedWhatsApp} />
        </div>
      )}

      <InvoiceDeliveryDialogs
        dispatchInvoice={dispatchTarget}
        onDispatchOpenChange={(open) => { if (!open) setDispatchTarget(null); }}
        switchInvoice={switchTarget}
        onSwitchOpenChange={(open) => { if (!open) setSwitchTarget(null); }}
        onCompleted={() => {
          setDispatchTarget(null);
          setSwitchTarget(null);
          void utils.sales.list.invalidate();
          void utils.sales.listPage.invalidate();
        }}
      />
      <CancelDeliveryAssignmentDialog
        open={cancelDeliveryTarget != null}
        onOpenChange={(open) => {
          if (!open) setCancelDeliveryTarget(null);
        }}
        consignment={
          cancelDeliveryTarget?.consignmentId
            ? {
                id: cancelDeliveryTarget.consignmentId,
                number: cancelDeliveryTarget.consignmentNumber ?? `#${cancelDeliveryTarget.consignmentId}`,
              }
            : null
        }
      />
      <InvoiceDetailDrawer invoiceId={drawerInvoiceId} onClose={() => setDrawerInvoiceId(null)} onPrintThermal={(id) => void reprintThermal(id)} onPrintA4={(id) => void printA4(id)} />

      <QuickCancelInvoiceDialog invoiceId={cancelInvoiceId} open={cancelInvoiceId != null} onOpenChange={(v) => { if (!v) setCancelInvoiceId(null); }} onSwitchToReturn={(id) => { const target = data.find((x) => x.id === id); if (target) navigate(`/returns?portal=sales&invoice=${encodeURIComponent(target.invoiceNumber)}`); else setDrawerInvoiceId(id); }} onSuccess={() => { setCancelInvoiceId(null); void utils.sales.list.invalidate(); void utils.sales.listPage.invalidate(); void utils.sales.listSummary.invalidate(); }} />
      {payTarget ? (
        <QuickSalesPaymentDialog
          open={payTarget != null}
          onClose={() => setPayTarget(null)}
          invoiceId={payTarget.id}
          invoiceNumber={payTarget.invoiceNumber}
          customerName={payTarget.customerName}
          remainingAmount={resolveInvoiceListPayState(payTarget).remainingAmount}
          totalAmount={payTarget.total}
          paidAmount={payTarget.paidAmount}
          branchId={Number(payTarget.branchId)}
          consignmentStatus={payTarget.consignmentStatus ?? null}
          consignmentParcelStatus={payTarget.consignmentParcelStatus ?? null}
          onSuccess={() => {
            void utils.sales.list.invalidate();
            void utils.sales.listSummary.invalidate();
          }}
        />
      ) : null}
    </div>
  );
}
