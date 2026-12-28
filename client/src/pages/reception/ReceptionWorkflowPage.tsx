/**
 * DeliveryWorkflowPage - شاشة الإسناد والتوصيل /reception/workflow
 * محطات المسح والإسناد والتحصيل والتصحيح والمعالجة في الصفحة المعتادة.
 */
import React, { useCallback, useEffect, useRef, useState } from "react";
import { useIsMutating } from "@tanstack/react-query";
import { useSessionBranchInference } from "@/hooks/useSessionContext";
import { WorkflowBranchBar } from "@/components/delivery/workflow/WorkflowBranchBar";
import type { WorkflowLegacyReturnSource as ScannedOrder } from "@/components/delivery/workflow/WorkflowLegacyReturnStation";
import { lazyWithRetry } from "@/lib/lazyWithRetry";
import { Skeleton } from "@/components/ui/skeleton";
import {
  explicitWorkflowSection,
  positiveWorkflowParam,
  workflowSection,
  workflowSourceContext,
  workflowSourceBarcode,
  clearWorkflowLookupSearch,
} from "@/components/delivery/workflow/navigation";
import { WorkflowModeNavigation } from "@/components/delivery/workflow/WorkflowModeNavigation";
import {
  browserWorkflowModeStorage,
  persistWorkflowMode,
  readStoredWorkflowMode,
  workflowDefaultSection,
  workflowModeForSection,
  type WorkflowMode,
} from "@/components/delivery/workflow/workflowModes";
import type { WorkflowScanPreview } from "@shared/deliveryWorkflow";
const WorkflowDispatchStation = lazyWithRetry(() =>
  import("@/components/delivery/workflow/WorkflowDispatchStation").then((module) => ({
    default: module.WorkflowDispatchStation,
  })),
);
const WorkflowCollectStation = lazyWithRetry(() =>
  import("@/components/delivery/workflow/WorkflowCollectStation").then((module) => ({
    default: module.WorkflowCollectStation,
  })),
);
const CancelDeliveryAssignmentSection = lazyWithRetry(() =>
  import("@/components/delivery/CancelDeliveryAssignmentSection").then((module) => ({
    default: module.CancelDeliveryAssignmentSection,
  })),
);
const WorkflowEditLookupPanel = lazyWithRetry(() =>
  import("@/components/delivery/workflow/WorkflowEditLookupPanel").then((module) => ({
    default: module.WorkflowEditLookupPanel,
  })),
);
const WorkflowReturnSourceCard = lazyWithRetry(() =>
  import("@/components/delivery/workflow/WorkflowReturnSourceCard").then((module) => ({
    default: module.WorkflowReturnSourceCard,
  })),
);
const WorkflowLegacyReturnStation = lazyWithRetry(() =>
  import("@/components/delivery/workflow/WorkflowLegacyReturnStation").then((module) => ({
    default: module.WorkflowLegacyReturnStation,
  })),
);
const AftercareStation = lazyWithRetry(() =>
  import("@/components/fulfillment/AftercareStation").then((module) => ({
    default: module.AftercareStation,
  })),
);
import { Link, useLocation, useSearch } from "wouter";

import {
  AlertTriangle,
  BadgeDollarSign,
  BarChart3,
  Building2,
  ChevronDown,
  ChevronUp,
  CheckCircle2,
  CheckSquare,
  Clock,
  FilePenLine,
  FileText,
  Info,
  Printer,
  ScanLine,
  Square,
  Truck,
  User,
} from "lucide-react";
import { PageHeader } from "@/components/PageHeader";
import { Card } from "@/components/ui/card";
import { ACTION_LABELS as L } from "@shared/actionLabels";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { AppSelect } from "@/components/ui/AppSelect";
import { Badge } from "@/components/ui/badge";
import { IntlPhoneInput } from "@/components/form/IntlPhoneInput";
import { MoneyInput } from "@/components/form/MoneyInput";
import { fmt } from "@/lib/money";
import { notify } from "@/lib/notify";
import { trpc } from "@/lib/trpc";
import { confirm } from "@/lib/confirm";
import { useBarcodeScanner } from "@/hooks/useBarcodeScanner";
import { UnifiedSearchInput } from "@/components/search/UnifiedSearchInput";
import { parseScan, resolveOrderLookupBarcode } from "@/lib/scanRouter";
import { docBarcode } from "@shared/documentNumber";
import {
  printDeliveryDispatchSlip,
  type DispatchSlipData,
} from "@/lib/printing/printDeliveryDispatchSlip";
import { printReadyOrderLabel } from "@/lib/printing/deliveryDocs";
import { storefrontUrl } from "@/lib/siteHosts";
import { CancelDeliveryAssignmentDialog } from "@/components/delivery/CancelDeliveryAssignmentDialog";
import { DeliveryOperationalIntelligenceBar } from "@/components/delivery/DeliveryOperationalIntelligenceBar";
import { computePartySummaryExposure } from "@/components/delivery/DeliveryPartyExposureBadge";
import {
  invoiceStatusBadgeVariant,
  invoiceStatusLabel,
} from "@shared/invoiceStatus";
import {
  workOrderStatusBadgeCls,
  workOrderStatusLabel,
} from "@shared/workOrderStatus";
import { fmtDateTime } from "@/lib/date";
import { paymentMethodLabel } from "@/lib/paymentMethod";
import {
  WorkflowResetButton,
  WorkflowScanResetScope,
} from "@/components/delivery/workflow/workflowScanReset";
import { CardBrandLogos } from "@/components/ui/CardBrandLogos";

type Section = ReturnType<typeof workflowSection>;

export default function DeliveryWorkflowPage() {
  const pageSearch = useSearch();
  const [location, navigate] = useLocation();
  const isDeliveryModule = location.startsWith("/delivery");
  const [activeSection, setActiveSection] = useState<Section>(() => {
    const explicitSection = explicitWorkflowSection(pageSearch);
    if (explicitSection) return explicitSection;
    const storedMode = readStoredWorkflowMode(browserWorkflowModeStorage());
    return workflowDefaultSection(storedMode ?? "assignment");
  });
  const pendingMutations = useIsMutating();
  const [stationLocked, setStationLocked] = useState(false);
  const resetBlocked = pendingMutations > 0 || stationLocked;
  const resetBlockedRef = useRef(resetBlocked);
  resetBlockedRef.current = resetBlocked;
  const lookupGeneration = useRef(0);
  const pageParams = new URLSearchParams(pageSearch);
  const [cancelScannedCode, setCancelScannedCode] = useState<string | null>(
    null,
  );
  const [dispatchScannedCode, setDispatchScannedCode] = useState<string | null>(
    null,
  );
  const [aftercareScannedCode, setAftercareScannedCode] = useState<
    string | null
  >(null);
  const [showKpis, setShowKpis] = useState(false);
  const [returnWorkflow, setReturnWorkflow] =
    useState<WorkflowScanPreview | null>(null);
  const [refundCodes, setRefundCodes] = useState<string[]>([]);
  const [collectScannedCode, setCollectScannedCode] = useState<string | null>(
    null,
  );
  const [returnScannedCode, setReturnScannedCode] = useState<string | null>(
    null,
  );
  const [editScannedCode, setEditScannedCode] = useState<string | null>(null);
  const [editInvoiceNumber, setEditInvoiceNumber] = useState<string | null>(
    null,
  );
  const [editScanContext, setEditScanContext] =
    useState<WorkflowScanPreview | null>(null);
  const [editBarcodeInput, setEditBarcodeInput] = useState("");
  const [returnScanned, setReturnScanned] = useState<ScannedOrder | null>(null);
  const [returnBarcodeInput, setReturnBarcodeInput] = useState("");
  const [returnType, setReturnType] = useState<"FULL" | "PARTIAL">("FULL");
  const [cancellingConsignment, setCancellingConsignment] = useState<{
    id: number;
    number: string;
  } | null>(null);
  const editRef = useRef<HTMLInputElement>(null);
  const returnRef = useRef<HTMLInputElement>(null);
  const utils = trpc.useUtils();
  // Keep the scanned key, not a copy of the result: financial events refresh these observers.
  const editPreview = trpc.sales.lookupForCorrection.useQuery(
    { invoiceNumber: editInvoiceNumber ?? "" },
    { enabled: editInvoiceNumber != null },
  );
  const editScanned = editInvoiceNumber ? editPreview.data : undefined;
  const me = trpc.auth.me.useQuery();
  const branchContext = useSessionBranchInference();
  const [chosenBranch, setChosenBranch] = useState(() =>
    positiveWorkflowParam(new URLSearchParams(pageSearch), "branchId"),
  );
  const invalidBranch =
    pageParams.has("branchId") &&
    !positiveWorkflowParam(pageParams, "branchId");
  const branchId = invalidBranch
    ? undefined
    : chosenBranch
      ? branchContext.canOverride
        ? branchContext.branches.some((branch) => branch.id === chosenBranch)
          ? chosenBranch
          : undefined
        : chosenBranch === branchContext.branchId
          ? chosenBranch
          : undefined
      : (branchContext.branchId ?? undefined);
  const lookupContext = useRef({ branchId, section: activeSection });
  lookupContext.current = { branchId, section: activeSection };
  useEffect(() => {
    lookupGeneration.current++;
    const explicit = positiveWorkflowParam(
      new URLSearchParams(pageSearch),
      "branchId",
    );
    if (explicit) setChosenBranch(explicit);
  }, [pageSearch, branchContext.canOverride]);
  useEffect(() => {
    setReturnScanned(null);
    lookupGeneration.current++;
    setReturnWorkflow(null);
    setEditInvoiceNumber(null);
    setEditScanContext(null);
    setDispatchScannedCode(null);
    setCancelScannedCode(null);
    setCollectScannedCode(null);
    setReturnScannedCode(null);
    setEditScannedCode(null);
    setAftercareScannedCode(null);
  }, [branchId]);
  const editWorkflow = trpc.delivery.workflow.previewBySource.useQuery(
    {
      source: { kind: "invoice", id: editScanned?.id ?? 0 },
      station: "edit",
      branchId,
    },
    { enabled: editScanned != null && branchId != null },
  );
  const currentEditContext = editWorkflow.data ?? editScanContext;
  const workflowEditAction = currentEditContext?.actions.find(
    (action) => action.action === "edit",
  );
  const editBlockReason =
    editScanned?.blockReason ??
    (workflowEditAction?.allowed === false ? workflowEditAction.reason : null);
  function chooseSection(section: Section, extra?: Record<string, string>) {
    if (resetBlocked) return;
    lookupGeneration.current++;
    lookupGeneration.current++;
    lookupContext.current = { branchId, section };
    setActiveSection(section);
    const params = new URLSearchParams(pageSearch);
    for (const key of [
      "caseId",
      "executionId",
      "requestId",
      "chargeId",
      "invoiceId",
      "workOrderId",
      "consignmentId",
      "onlineOrderId",
      "invoice",
      "action",
    ])
      params.delete(key);
    params.set("section", section);
    if (location.startsWith("/delivery")) params.set("tab", "workflow");
    if (extra)
      for (const [key, value] of Object.entries(extra)) params.set(key, value);
    navigate(location + "?" + params.toString(), { replace: true });
  }
  function chooseMode(mode: WorkflowMode) {
    chooseSection(workflowDefaultSection(mode));
  }
  function openAftercare(context: {
    raw?: string;
    caseId?: number;
    executionId?: number;
  }) {
    if (resetBlockedRef.current) return;
    if (context.raw) setAftercareScannedCode(context.raw);
    const extra: Record<string, string> = {};
    if (context.caseId) extra.caseId = String(context.caseId);
    if (context.executionId) extra.executionId = String(context.executionId);
    chooseSection("aftercare", extra);
  }
  function setCollectAction(action: string | null, chargeId?: number) {
    const params = new URLSearchParams(pageSearch);
    params.set("section", "collect");
    if (isDeliveryModule) params.set("tab", "workflow");
    if (action) params.set("action", action);
    else params.delete("action");
    if (chargeId) params.set("chargeId", String(chargeId));
    else params.delete("chargeId");
    if (branchId) params.set("branchId", String(branchId));
    navigate(location + "?" + params.toString(), { replace: true });
  }
  function navigateToStationWithBarcode(
    target: "dispatch" | "cancelAssignment" | "collect" | "return" | "edit",
    raw: string,
  ) {
    if (resetBlockedRef.current) return;
    const cleaned = raw.trim();
    if (!cleaned) return;
    if (target === "dispatch") {
      setDispatchScannedCode(cleaned);
      chooseSection("dispatch");
    } else if (target === "cancelAssignment") {
      setCancelScannedCode(cleaned);
      chooseSection("cancelAssignment");
    } else if (target === "collect") {
      setCollectScannedCode(cleaned);
      chooseSection("collect");
    } else if (target === "return") {
      setReturnScannedCode(cleaned);
      chooseSection("return");
    } else if (target === "edit") {
      setEditScannedCode(cleaned);
      chooseSection("edit");
    }
  }
  useEffect(() => {
    const explicitSection = explicitWorkflowSection(pageSearch);
    if (explicitSection) setActiveSection(explicitSection);
  }, [pageSearch]);
  useEffect(() => {
    persistWorkflowMode(
      browserWorkflowModeStorage(),
      workflowModeForSection(activeSection),
    );
  }, [activeSection]);
  // enabled: !!branchId يمنع الاستعلام حتى يصل me.data — لا سقوط صامت على فرع افتراضي (§ G3)
  // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
  const shiftQ = trpc.shifts.current.useQuery(
    { branchId: branchId!, shiftType: "RECEPTION" },
    { enabled: !!branchId },
  );
  const anyShiftQ = trpc.shifts.current.useQuery({ branchId: branchId! }, { enabled: !!branchId && shiftQ.isSuccess && !shiftQ.data });
  const fallbackStationShift =
    anyShiftQ.data && anyShiftQ.data.shiftType !== "COLLECTION"
      ? { ...anyShiftQ.data, shiftType: anyShiftQ.data.shiftType }
      : null;
  const shift =
    shiftQ.data && shiftQ.data.shiftType !== "COLLECTION"
      ? { ...shiftQ.data, shiftType: shiftQ.data.shiftType }
      : fallbackStationShift;
  const partiesQ = trpc.delivery.listParties.useQuery(
    { activeOnly: true },
    { staleTime: 60_000 },
  );
  const allParties = (partiesQ.data ?? []).filter(
    (p) => p.branchId == null || p.branchId === branchId,
  );
  const lookupWorkOrder = useCallback(
    async (raw: string) => {
      if (resetBlockedRef.current) return;
      const orderNumber = resolveOrderLookupBarcode(raw);
      if (!orderNumber || !branchId) return;
      const generation = ++lookupGeneration.current;
      try {
        const preview = await utils.delivery.workflow.preview.fetch({
          raw: orderNumber,
          station: "return",
          branchId,
        });
        if (
          generation !== lookupGeneration.current ||
          lookupContext.current.branchId !== branchId ||
          lookupContext.current.section !== "return"
        )
          return;
        if (
          preview.source.kind === "consignment" ||
          preview.source.kind === "aftercareExecution" ||
          preview.source.kind === "fulfillmentRequest" ||
          preview.source.kind === "charge" ||
          preview.relations.consignmentId != null ||
          preview.relations.fulfillmentRequestId != null ||
          preview.relations.aftercareExecutionId != null
        ) {
          setReturnWorkflow(preview);
          setReturnScanned(null);
          setReturnBarcodeInput("");
          return;
        }
        if (preview.source.kind === "invoice") {
          setReturnScanned({
            id: preview.source.id,
            kind: "invoice",
            orderNumber: preview.source.number,
            title: null,
            status: preview.status ?? null,
            branchId: preview.source.branchId,
            customerName: preview.recipient.name,
            customerPhone: preview.recipient.phone,
            salePrice: preview.money.currentTotal,
            deposit: preview.money.paidAmount,
            deliveryAddress: preview.recipient.address,
            deliveryPhone: preview.recipient.phone,
            deliveryCost: preview.money.deliveryFee,
            version: 1,
            invoiceId: preview.source.id,
            activeConsignment: null,
          });
          setReturnWorkflow(null);
          setReturnBarcodeInput("");
          return;
        }
        const wo = await utils.workOrders.getByNumber.fetch({ orderNumber });
        if (
          generation !== lookupGeneration.current ||
          lookupContext.current.branchId !== branchId ||
          lookupContext.current.section !== "return"
        )
          return;
        if (!wo) {
          notify.err("المستند غير موجود في فرع العمل");
          return;
        }
        const activeCn = (
          wo as { activeConsignment?: ScannedOrder["activeConsignment"] }
        ).activeConsignment;
        setReturnScanned({
          id: wo.id,
          kind: wo.kind ?? "workOrder",
          orderNumber: wo.orderNumber,
          title: wo.title,
          status: wo.status ?? null,
          branchId: wo.branchId ? Number(wo.branchId) : null,
          customerName: wo.customerName,
          customerPhone: wo.customerPhone,
          salePrice: wo.salePrice,
          deposit: wo.deposit,
          deliveryAddress: wo.deliveryAddress,
          deliveryPhone: wo.deliveryPhone,
          deliveryCost: wo.deliveryCost,
          version: (wo as { version?: number }).version ?? 1,
          invoiceId: (wo as { invoiceId?: number | null }).invoiceId ?? null,
          activeConsignment: activeCn ?? null,
        });
        setReturnWorkflow(null);
        setReturnBarcodeInput("");
      } catch (error) {
        if (generation === lookupGeneration.current)
        notify.err(error, "تعذر قراءة مصدر المرتجع");
      }
    },
    [branchId, utils],
  );

  const lookupInvoiceForEdit = useCallback(
    async (raw: string) => {
      if (resetBlockedRef.current) return;
      if (!raw.trim() || !branchId) return;
      const generation = ++lookupGeneration.current;
      try {
        const preview = await utils.delivery.workflow.preview.fetch({
          raw,
          station: "edit",
          branchId,
        });
        if (
          generation !== lookupGeneration.current ||
          lookupContext.current.branchId !== branchId ||
          lookupContext.current.section !== "edit"
        )
          return;
        setEditScanContext(preview);
        const invoiceId =
          preview.source.kind === "invoice"
            ? preview.source.id
            : preview.relations.invoiceId;
        if (!invoiceId) {
          notify.warn(
            preview.actions.find((action) => action.action === "edit")
              ?.reason ??
              "هذا المستند لا يحمل فاتورة قابلة للتصحيح؛ راجع محطته المرتبطة",
          );
          return;
        }
        const invoiceSource =
          preview.source.kind === "invoice"
            ? preview
            : await utils.delivery.workflow.previewBySource.fetch({
                source: { kind: "invoice", id: invoiceId },
                station: "edit",
                branchId,
              });
        const invoiceNumber = invoiceSource.source.number;
        const invoice = await utils.sales.lookupForCorrection.fetch({
          invoiceNumber,
        });
        if (
          generation !== lookupGeneration.current ||
          lookupContext.current.branchId !== branchId ||
          lookupContext.current.section !== "edit"
        )
          return;
        if (!invoice) {
          notify.err(`لم توجد فاتورة بهذا الرقم في فرعك: ${invoiceNumber}`);
          return;
        }
        setEditInvoiceNumber(invoiceNumber);
        setEditBarcodeInput("");
      } catch (error) {
        if (generation === lookupGeneration.current)
        notify.err(error, "تعذّر جلب الفاتورة");
      }
    },
    [branchId, utils],
  );

  const directInvoiceLookupRef = useRef<string | null>(null);
  useEffect(() => {
    const invoiceNumber = new URLSearchParams(pageSearch)
      .get("invoice")
      ?.trim();
    const key = `${branchId}:${invoiceNumber}`;
    if (
      activeSection !== "edit" ||
      !invoiceNumber ||
      directInvoiceLookupRef.current === key
    )
      return;
    directInvoiceLookupRef.current = key;
    void lookupInvoiceForEdit(invoiceNumber);
  }, [activeSection, branchId, lookupInvoiceForEdit, pageSearch]);

  useEffect(() => {
    if (activeSection !== "return" || !returnScannedCode || !branchId) return;
    const explicit = explicitWorkflowSection(pageSearch);
    if (explicit && explicit !== "return") return;
    const code = returnScannedCode;
    setReturnScannedCode(null);
    void lookupWorkOrder(code);
  }, [activeSection, returnScannedCode, branchId, pageSearch, lookupWorkOrder]);

  useEffect(() => {
    if (activeSection !== "edit" || !editScannedCode || !branchId) return;
    const explicit = explicitWorkflowSection(pageSearch);
    if (explicit && explicit !== "edit") return;
    const code = editScannedCode;
    setEditScannedCode(null);
    void lookupInvoiceForEdit(code);
  }, [activeSection, editScannedCode, branchId, pageSearch, lookupInvoiceForEdit]);

  const cancelAssignmentEnabled = activeSection === "cancelAssignment";
  const returnEnabled = activeSection === "return";
  const collectEnabled =
    activeSection === "collect" && !pageParams.get("action");
  const editEnabled = activeSection === "edit";
  const aftercareEnabled = activeSection === "aftercare";
  useBarcodeScanner(
    useCallback(
      async (raw: string) => {
        if (resetBlockedRef.current) return;
        if (cancelAssignmentEnabled) setCancelScannedCode(raw.trim());
        else if (returnEnabled) await lookupWorkOrder(raw);
        else if (collectEnabled) setCollectScannedCode(raw.trim());
        else if (editEnabled) await lookupInvoiceForEdit(raw);
        else if (aftercareEnabled) setAftercareScannedCode(raw.trim());
      },
      [
        cancelAssignmentEnabled,
        returnEnabled,
        collectEnabled,
        editEnabled,
        aftercareEnabled,
        lookupWorkOrder,
        lookupInvoiceForEdit,
      ],
    ),
    {
      enabled:
        !resetBlocked &&
        (cancelAssignmentEnabled ||
          returnEnabled ||
          collectEnabled ||
          editEnabled ||
          aftercareEnabled),
      ignoreInputFields: true,
    },
  );
  useEffect(() => {
    if (returnEnabled && !returnScanned && !returnWorkflow) returnRef.current?.focus();
    else if (editEnabled && !editInvoiceNumber) editRef.current?.focus();
  }, [returnEnabled, returnScanned, returnWorkflow, editEnabled, editInvoiceNumber]);
  const sourceContextKey = useRef<string | null>(null);
  function clearLookup() {
    if (resetBlocked) return;
    lookupGeneration.current++;
    sourceContextKey.current = null;
    directInvoiceLookupRef.current = null;
    setReturnWorkflow(null);
    setReturnScanned(null);
    setReturnBarcodeInput("");
    setEditInvoiceNumber(null);
    setEditScanContext(null);
    setEditBarcodeInput("");
    setDispatchScannedCode(null);
    setCancelScannedCode(null);
    setCollectScannedCode(null);
    setReturnScannedCode(null);
    setEditScannedCode(null);
    setAftercareScannedCode(null);
    const search = clearWorkflowLookupSearch(pageSearch);
    navigate(location + (search ? "?" + search : ""), { replace: true });
    requestAnimationFrame(() => {
      if (activeSection === "edit") editRef.current?.focus();
      else if (activeSection === "return") returnRef.current?.focus();
    });
  }
  useEffect(() => {
    if (!branchId || activeSection === "aftercare") return;
    const source = workflowSourceContext(pageSearch);
    if (!source) return;
    const key =
      branchId + ":" + activeSection + ":" + source.kind + ":" + source.id;
    if (sourceContextKey.current === key) return;
    let current = true;
    const generation = lookupGeneration.current;
    void utils.delivery.workflow.previewBySource
      .fetch({ source, station: activeSection, branchId })
      .then((preview) => {
        if (!current || generation !== lookupGeneration.current) return;
        sourceContextKey.current = key;
        const raw = workflowSourceBarcode(preview.source);
        if (activeSection === "dispatch") setDispatchScannedCode(raw);
        else if (activeSection === "cancelAssignment")
          setCancelScannedCode(raw);
        else if (activeSection === "collect") setCollectScannedCode(raw);
        else if (activeSection === "return") void lookupWorkOrder(raw);
        else void lookupInvoiceForEdit(raw);
      })
      .catch((error) => {
        if (current && generation === lookupGeneration.current) {
          sourceContextKey.current = null;
          notify.err(error, "تعذر فتح المستند المرتبط");
        }
      });
    return () => {
      current = false;
    };
  }, [
    activeSection,
    branchId,
    pageSearch,
    utils,
    lookupInvoiceForEdit,
    lookupWorkOrder,
  ]);

  return (
    <WorkflowScanResetScope onBlockedChange={setStationLocked}>
    <div
      className="flex h-full min-h-0 flex-col overflow-hidden bg-background"
      dir="rtl"
    >
      <div className="shrink-0 border-b bg-card px-3 py-1.5">
        <PageHeader
          title={
            isDeliveryModule ? "تنفيذ التوصيل بالباركود" : "التوصيل والإسناد"
          }
          description={
            isDeliveryModule
              ? "مسح المستندات وإسنادها وتحصيلها ومعالجة المرتجعات."
              : undefined
          }
          icon={<Truck aria-hidden className="size-5 text-primary" />}
          backHref={isDeliveryModule ? undefined : "/pos?mode=RECEPTION"}
          backLabel={isDeliveryModule ? undefined : "الاستقبال"}
          actions={
            <div className="flex flex-wrap items-center gap-2">
              <WorkflowBranchBar
                inline
                branchId={branchId}
                resetBlocked={resetBlocked}
                branchContext={branchContext}
                onBranchSelected={(nextBranchId) => {
                  setChosenBranch(nextBranchId);
                  setReturnScanned(null);
                  setReturnWorkflow(null);
                  setEditInvoiceNumber(null);
                  const params = new URLSearchParams(pageSearch);
                  params.set("branchId", String(nextBranchId));
                  for (const key of [
                    "invoiceId",
                    "workOrderId",
                    "consignmentId",
                    "onlineOrderId",
                    "requestId",
                    "caseId",
                    "executionId",
                    "chargeId",
                    "invoice",
                  ])
                    params.delete(key);
                  navigate(location + "?" + params.toString(), { replace: true });
                }}
              />
              {allParties.length > 0 && (
                <button
                  type="button"
                  aria-expanded={showKpis}
                  onClick={() => setShowKpis((v) => !v)}
                  className="inline-flex h-8 items-center gap-1.5 rounded-full border bg-muted/40 px-2.5 text-xs font-bold text-foreground hover:bg-muted transition-colors"
                >
                  <BarChart3 aria-hidden className="size-3.5 text-primary" />
                  <span>
                    {allParties.length} جهات ·{" "}
                    {allParties.reduce((s, p) => s + Number(p.openConsignments ?? 0), 0)} طرد ·{" "}
                    <span dir="ltr" className="tabular-nums">
                      {fmt(
                        allParties.reduce(
                          (s, p) => s + computePartySummaryExposure(p).totalExposureAmount,
                          0,
                        ),
                      )}
                    </span>{" "}
                    د.ع
                  </span>
                  {showKpis ? (
                    <ChevronUp aria-hidden className="size-3.5 text-muted-foreground" />
                  ) : (
                    <ChevronDown aria-hidden className="size-3.5 text-muted-foreground" />
                  )}
                </button>
              )}
              {shift ? (
                <span className="rounded-full bg-[var(--sem-pos-bg)] px-2.5 py-1 text-xs font-bold text-[var(--sem-pos)]">
                  وردية #{shift.id}
                </span>
              ) : (
                <span className="rounded-full bg-destructive/10 px-2.5 py-1 text-xs font-bold text-destructive">
                  لا وردية
                </span>
              )}
              {isDeliveryModule && (
                <Button
                  variant="outline"
                  size="sm"
                  asChild
                  className="gap-1.5 font-bold text-xs"
                >
                  <Link
                    href={
                      branchId
                        ? `/delivery?tab=dispatch&branchId=${branchId}`
                        : "/delivery?tab=dispatch"
                    }
                  >
                    لوحة وجداول التوصيل
                  </Link>
                </Button>
              )}
            </div>
          }
        />
      </div>

      <WorkflowModeNavigation
        activeSection={activeSection}
          disabled={resetBlocked}
        disabledReason="توجد عملية قيد الحفظ حالياً."
        nextStep="انتظر اكتمال الحفظ قبل تغيير المحطة."
        onModeChange={chooseMode}
        onSectionChange={chooseSection}
        activeCollectAction={pageParams.get("action")}
        onCollectActionChange={(action) => setCollectAction(action)}
      />

      <div
        id="workflow-active-panel"
        role="tabpanel"
        aria-labelledby={`workflow-tab-${activeSection}`}
        className="min-h-0 flex-1 overflow-y-auto p-3"
      >
        {showKpis && allParties.length > 0 && (
          <div className="mx-auto max-w-7xl mb-3">
            <DeliveryOperationalIntelligenceBar parties={allParties} />
          </div>
        )}
        {activeSection === "dispatch" && branchId && me.data && (
          <React.Suspense
            fallback={
              <div role="status" aria-label="تحميل محطة الإسناد">
                <Skeleton className="mx-auto h-28 max-w-4xl" />
              </div>
            }
          >
            <WorkflowDispatchStation
              key={me.data.id + ":" + branchId}
              branchId={branchId}
              userId={me.data.id}
              parties={allParties}
              scannedBarcode={dispatchScannedCode}
              onBarcodeConsumed={() => setDispatchScannedCode(null)}
              onLookupReset={clearLookup}
              onAftercare={(raw) => openAftercare({ raw })}
              onNavigateToStation={navigateToStationWithBarcode}
              onRefunds={(codes) => {
                setRefundCodes(codes);
                chooseSection("collect", { action: "refunds" });
              }}
            />
          </React.Suspense>
        )}

        {activeSection === "cancelAssignment" && branchId && (
          <React.Suspense
            fallback={
              <div role="status" aria-label="تحميل محطة إلغاء الإسناد">
                <Skeleton className="mx-auto h-28 max-w-4xl" />
              </div>
            }
          >
            <CancelDeliveryAssignmentSection
              key={(me.data?.id ?? 0) + ":" + branchId}
              branchId={branchId}
              scannedBarcode={cancelScannedCode}
              onBarcodeConsumed={() => setCancelScannedCode(null)}
              onLookupReset={clearLookup}
              onAssignmentCancelled={() => {
                void utils.delivery.invalidate();
              }}
              onNavigateToDispatchBarcode={(raw) => {
                setDispatchScannedCode(raw);
                chooseSection("dispatch");
              }}
              onNavigateToAftercare={openAftercare}
              onNavigateToReturnBarcode={(raw) =>
                navigateToStationWithBarcode("return", raw)
              }
              onNavigateToCollectBarcode={(raw) =>
                navigateToStationWithBarcode("collect", raw)
              }
              onOpenCharge={(chargeId) => setCollectAction("charges", chargeId)}
            />
          </React.Suspense>
        )}
        {activeSection === "collect" && branchId && (
          <React.Suspense
            fallback={
              <div role="status" aria-label="تحميل محطة التحصيل">
                <Skeleton className="mx-auto h-28 max-w-4xl" />
              </div>
            }
          >
            <WorkflowCollectStation
              key={(me.data?.id ?? 0) + ":" + branchId}
              branchId={branchId}
              shift={shift}
              scannedBarcode={collectScannedCode}
              onBarcodeConsumed={() => setCollectScannedCode(null)}
              onLookupReset={clearLookup}
              action={pageParams.get("action")}
              hideActionSwitch
              chargeId={positiveWorkflowParam(pageParams, "chargeId")}
              refundCodes={refundCodes}
              onNavigateToAftercare={openAftercare}
              onNavigateToDispatchBarcode={(raw) =>
                navigateToStationWithBarcode("dispatch", raw)
              }
              onNavigateToReturnBarcode={(raw) =>
                navigateToStationWithBarcode("return", raw)
              }
              onNavigateToCancelAssignmentBarcode={(raw) =>
                navigateToStationWithBarcode("cancelAssignment", raw)
              }
              onAction={setCollectAction}
            />
          </React.Suspense>
        )}
        {activeSection === "aftercare" && branchId && (
          <React.Suspense
            fallback={
              <div role="status" aria-label="تحميل محطة المعالجة">
                <Skeleton className="mx-auto h-28 max-w-4xl" />
              </div>
            }
          >
            <AftercareStation
              key={String(branchId)}
              branchId={branchId}
              caseId={positiveWorkflowParam(pageParams, "caseId")}
              executionId={positiveWorkflowParam(pageParams, "executionId")}
              scannedBarcode={aftercareScannedCode}
              onBarcodeConsumed={() => setAftercareScannedCode(null)}
              onLookupReset={clearLookup}
            />
          </React.Suspense>
        )}

        {activeSection === "edit" && (
          <React.Suspense
            fallback={
              <div role="status" aria-label="تحميل محطة التصحيح">
                <Skeleton className="mx-auto h-28 max-w-4xl" />
              </div>
            }
          >
            <WorkflowEditLookupPanel
              branchId={branchId}
              editRef={editRef}
              editBarcodeInput={editBarcodeInput}
              setEditBarcodeInput={setEditBarcodeInput}
              editInvoiceNumber={editInvoiceNumber}
              editScanned={editScanned ?? null}
              editPreviewError={editPreview.error}
              editPreviewFetching={editPreview.isFetching}
              editWorkflowFetching={editWorkflow.isFetching}
              editWorkflowError={editWorkflow.error}
              editScanContext={editScanContext ?? null}
              currentEditContext={currentEditContext ?? null}
              editBlockReason={editBlockReason}
              resetBlocked={resetBlocked}
              clearLookup={clearLookup}
              lookupInvoiceForEdit={lookupInvoiceForEdit}
              onReviewCancelAssignment={(raw) => {
                setCancelScannedCode(raw);
                chooseSection("cancelAssignment");
              }}
              onOpenAftercare={openAftercare}
              onStartEdit={(invoiceId) => {
                const returnParams = new URLSearchParams();
                if (isDeliveryModule) returnParams.set("tab", "workflow");
                returnParams.set("section", "edit");
                if (branchId) returnParams.set("branchId", String(branchId));
                const returnTo = encodeURIComponent(
                  `${location}?${returnParams.toString()}`,
                );
                navigate(
                  `/invoices/${invoiceId}/correct?from=reception-edit&returnTo=${returnTo}`,
                );
              }}
            />
          </React.Suspense>
        )}

        {activeSection === "return" && returnWorkflow && branchId && (
          <React.Suspense
            fallback={
              <div role="status" aria-label="تحميل بطاقة المرتجع">
                <Skeleton className="mx-auto h-28 max-w-4xl" />
              </div>
            }
          >
            <WorkflowReturnSourceCard
              key={`${branchId}:${returnWorkflow.source.canonicalKey}`}
              branchId={branchId}
              shiftId={shift?.id}
              preview={returnWorkflow}
              onClear={clearLookup}
              onAftercare={openAftercare}
              onChanged={(value) => setReturnWorkflow(value)}
              onCollect={(raw) => {
                setCollectScannedCode(raw);
                chooseSection("collect");
              }}
            />
          </React.Suspense>
        )}
        {activeSection === "return" && !returnWorkflow && (
          <React.Suspense
            fallback={
              <div role="status" aria-label="تحميل محطة المرتجع">
                <Skeleton className="mx-auto h-28 max-w-4xl" />
              </div>
            }
          >
            <WorkflowLegacyReturnStation
              source={returnScanned}
              branchId={branchId}
              actorId={me.data?.id}
              barcode={returnBarcodeInput}
              inputRef={returnRef}
              mode={returnType}
              onModeChange={setReturnType}
              onBarcodeChange={setReturnBarcodeInput}
              onLookup={lookupWorkOrder}
              onClear={clearLookup}
            />
          </React.Suspense>
        )}
      </div>

      <CancelDeliveryAssignmentDialog
        consignment={cancellingConsignment}
        open={Boolean(cancellingConsignment)}
        onOpenChange={(open) => {
          if (!open) setCancellingConsignment(null);
        }}
        onCompleted={() => {
          setCancellingConsignment(null);
          void utils.delivery.invalidate();
          void utils.workOrders.invalidate();
        }}
      />
    </div>
    </WorkflowScanResetScope>
  );
}
