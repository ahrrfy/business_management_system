import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  CheckCircle2,
  Printer,
  ScanLine,
  Trash2,
  Truck,
} from "lucide-react";
import { trpc, type RouterOutputs } from "@/lib/trpc";
import {
  GOVERNORATES,
  deliveryFeeFor,
  formatAddressWithGovernorate,
  stripLeadingGovernoratePrefixes,
} from "@shared/governorates";
import { useIsMutating } from "@tanstack/react-query";
import { RequestsWorkspace } from "@/components/fulfillment/RequestsWorkspace";
import {
  deliveryDriverOptions,
  requiresDeliveryDriver,
} from "../driverOptions";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { AppSelect } from "@/components/ui/AppSelect";
import { SubmitButton } from "@/components/ui/SubmitButton";
import { MoneyInput } from "@/components/form/MoneyInput";
import { IntlPhoneInput } from "@/components/form/IntlPhoneInput";
import { UnifiedSearchInput } from "@/components/search/UnifiedSearchInput";
import { TrackingBarcodeInput } from "@/components/delivery/TrackingBarcodeInput";
import { useBarcodeScanner } from "@/hooks/useBarcodeScanner";
import { notify } from "@/lib/notify";
import { confirm } from "@/lib/confirm";
import { D, fmt, round2 } from "@/lib/money";
import { CreditCollectionChoice } from "../CreditCollectionChoice";
import { useWorkflowDocumentPrinter } from "@/hooks/useWorkflowDocumentPrinter";
import { preopenDocumentWindow } from "@/lib/printing/print";
import { preopenShippingLabelWindow } from "@/lib/printing/shippingLabel";
import {
  WorkflowResetButton,
  useWorkflowResetBlocked,
  useWorkflowResetGuard,
} from "./workflowScanReset";
import { WorkflowInquirySummaryCard } from "./WorkflowInquirySummaryCard";
import type {
  WorkflowDispatchBatchInput,
  WorkflowDispatchBatchResult,
  WorkflowScanPreview,
} from "@shared/deliveryWorkflow";
import {
  appendDispatchDraftCode,
  commitDispatchDraft,
  detectDispatchGovernorateFromAddress,
  dispatchRestorePlan,
  readDispatchDraft,
  writeDispatchDraft,
  emptyDispatchDraft,
  type WorkflowDispatchDraft,
} from "./dispatchDraft";

type Party = RouterOutputs["delivery"]["listParties"][number];
type Scanned = { raw: string; preview: WorkflowScanPreview };

const definitiveErrors = new Set([
  "BAD_REQUEST",
  "FORBIDDEN",
  "UNAUTHORIZED",
  "NOT_FOUND",
  "CONFLICT",
  "PRECONDITION_FAILED",
]);

export function WorkflowDispatchStation({
  branchId,
  userId,
  parties,
  scannedBarcode,
  onBarcodeConsumed,
  onLookupReset,
  onAftercare,
  onRefunds,
  onNavigateToStation,
}: {
  branchId: number;
  userId: number;
  parties: Party[];
  scannedBarcode?: string | null;
  onBarcodeConsumed?: () => void;
  onLookupReset?: () => void;
  onAftercare?: (raw: string) => void;
  onRefunds?: (codes: string[]) => void;
  onNavigateToStation?: (
    station: "cancelAssignment" | "collect" | "return" | "edit",
    raw: string,
  ) => void;
}) {
  const [draft, setDraft] = useState(() => readDispatchDraft(userId, branchId));
  const draftRef = useRef(draft);
  const submitLock = useRef(false);
  const queuedCodes = useRef(new Set<string>());
  const [rows, setRows] = useState<Scanned[]>([]);
  const [input, setInput] = useState("");
  const [requestContext, setRequestContext] = useState<{
    requestId?: number;
  } | null>(null);
  const requestBusy = useIsMutating() > 0;
  const [pendingScans, setPendingScans] = useState(0);
  const [message, setMessage] = useState("");
  const [committed, setCommitted] =
    useState<WorkflowDispatchBatchResult | null>(
      () => draft.lastCommitted?.result ?? null,
    );
  const documentPrinter = useWorkflowDocumentPrinter(branchId);
  const printing = documentPrinter.busy;
  const [printMessage, setPrintMessage] = useState("");
  const [confirming, setConfirming] = useState(false);
  const rowsRef = useRef<Scanned[]>([]);
  const queue = useRef<Promise<void>>(Promise.resolve());
  const generation = useRef(0);
  const mounted = useRef(true);
  const restored = useRef<number | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const utils = trpc.useUtils();
  const dispatch = trpc.delivery.workflow.dispatchBatch.useMutation();
  const availableParties = parties.filter(
    (party) => party.branchId == null || party.branchId === branchId,
  );
  const selectedParty = availableParties.find(
    (p) => String(p.id) === draft.partyId,
  );
  const frozen = draft.pending != null;
  const formFrozen = frozen || confirming || dispatch.isPending;
  const resetBlocked = useWorkflowResetBlocked();
  useWorkflowResetGuard(formFrozen || requestBusy);
  const references = rows.map(({ preview }) => ({
    kind: preview.source.kind,
    id: preview.source.id,
    expectedVersion: preview.source.version,
  }));
  const aftercare =
    rows.length === 1 && rows[0].preview.source.kind === "aftercareExecution";
  const isFreeShipping =
    !aftercare &&
    rows.some(
      (row) =>
        row.preview.money.feeCollection === "SHOP" &&
        row.preview.source.kind !== "aftercareExecution",
    );
  const lockedShopFee = aftercare || isFreeShipping;
  const hasHeldCounterFee =
    !aftercare &&
    !lockedShopFee &&
    rows.some((row) => D(row.preview.money.heldDeliveryFee ?? 0).gt(0));
  const lockedFeeCollection = lockedShopFee
    ? ("SHOP" as const)
    : hasHeldCounterFee
      ? ("COUNTER" as const)
      : null;
  const batch = trpc.delivery.workflow.previewBatch.useQuery(
    {
      sources: references,
      branchId,
      deliveryFee: draft.deliveryFee,
      feeCollection: lockedFeeCollection ?? draft.feeCollection,
      ...(draft.collectCreditOnDelivery == null ? {} : { collectCreditOnDelivery: draft.collectCreditOnDelivery }),
    },
    { enabled: references.length > 0 && pendingScans === 0 && !frozen },
  );
  const blocked = batch.data?.blockedReasons ?? [];
  const summary = batch.data?.summary;
  const creditAmount = (batch.data?.sources ?? rows.map((row) => row.preview)).reduce((sum, preview) => sum.plus(
    "creditRemainingAmount" in preview.money ? String(preview.money.creditRemainingAmount ?? "0")
      : preview.money.paymentMode === "CREDIT" ? preview.money.remainingAmount : "0",
  ), D(0));
  const creditChoiceRequired = creditAmount.gt(0);
  const otherCollection = D(summary?.codAmount).minus(draft.feeCollection === "COURIER" ? draft.deliveryFee : 0).minus(draft.collectCreditOnDelivery === true ? creditAmount : 0);
  const unresolvedCodes = draft.codes.filter(
    (code) => !rows.some((row) => row.raw === code),
  );
  useEffect(() => {
    const freshSources = batch.data?.sources;
    if (!freshSources?.length || submitLock.current) return;
    const byKey = new Map(
      freshSources.map((src) => [src.source.canonicalKey, src]),
    );
    const changed = rowsRef.current.some((row) => {
      const fresh = byKey.get(row.preview.source.canonicalKey);
      return (
        fresh &&
        (fresh.source.version !== row.preview.source.version ||
          fresh.status !== row.preview.status ||
          JSON.stringify(fresh.actions) !== JSON.stringify(row.preview.actions))
      );
    });
    if (!changed) return;
    const updated = rowsRef.current.map((row) => ({
      ...row,
      preview: byKey.get(row.preview.source.canonicalKey) ?? row.preview,
    }));
    rowsRef.current = updated;
    setRows(updated);
  }, [batch.data?.sources]);

  const drivers = deliveryDriverOptions(selectedParty, branchId);
  const needsDriver = requiresDeliveryDriver(selectedParty, branchId);

  const persistDraft = useCallback(
    (update: (current: WorkflowDispatchDraft) => WorkflowDispatchDraft) => {
      const next = update(draftRef.current);
      draftRef.current = next;
      writeDispatchDraft(userId, branchId, next);
      setDraft(next);
    },
    [userId, branchId],
  );
  function resetLookup() {
    if (
      resetBlocked ||
      submitLock.current ||
      confirming ||
      dispatch.isPending ||
      draftRef.current.pending ||
      requestBusy
    )
      return;
    generation.current++;
    restored.current = generation.current;
    queuedCodes.current.clear();
    queue.current = Promise.resolve();
    rowsRef.current = [];
    setRows([]);
    setPendingScans(0);
    setInput("");
    setMessage("");
    setRequestContext(null);
    setCommitted(null);
    setPrintMessage("");
    persistDraft((old) => ({
      ...emptyDispatchDraft(),
      partyId: old.partyId,
      driverId: old.driverId,
      lastCommitted: old.lastCommitted,
    }));
    onBarcodeConsumed?.();
    onLookupReset?.();
    inputRef.current?.focus();
  }
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      generation.current += 1;
    };
  }, []);
  const change = useCallback(
    <K extends keyof WorkflowDispatchDraft>(
      key: K,
      value: WorkflowDispatchDraft[K],
    ) => {
      if (submitLock.current) return;
      persistDraft((old) => (old.pending ? old : { ...old, [key]: value }));
    },
    [persistDraft],
  );
  const syncRows = useCallback(
    (next: Scanned[], pruneCodes = false) => {
      if (pruneCodes && submitLock.current) return;
      rowsRef.current = next;
      setRows(next);
      if (pruneCodes) {
        queuedCodes.current = new Set(next.map((row) => row.raw));
        persistDraft((old) => ({
          ...old,
          codes: next.map((row) => row.raw),
          collectCreditOnDelivery: undefined,
          ...(next.length === 0
            ? { name: "", phone: "", governorate: "", address: "", tracking: "", notes: "" }
            : {}),
        }));
      }
    },
    [persistDraft],
  );

  const enqueue = useCallback(
    (raw: string, restore = false) => {
      const code = raw.trim();
      if (
        !code ||
        requestContext != null ||
        draftRef.current.pending ||
        submitLock.current ||
        dispatch.isPending
      )
        return false;
      if (queuedCodes.current.has(code)) {
        const existing = rowsRef.current.find((row) => row.raw === code);
        setMessage(
          existing
            ? `المستند ${existing.preview.source.number} موجود في القائمة؛ لم يضف ثانية`
            : "المستند قيد القراءة؛ احتفظنا بالمسحة الأولى",
        );
        setInput("");
        return true;
      }
      if (
        !draftRef.current.codes.includes(code) &&
        draftRef.current.codes.length >= 30
      ) {
        setMessage("القائمة مكتملة؛ الحد 30 مستنداً");
        return false;
      }
      queuedCodes.current.add(code);
      if (!restore) persistDraft((old) => appendDispatchDraftCode(old, code));
      const currentGeneration = generation.current;
      setPendingScans((value) => value + 1);
      queue.current = queue.current
        .then(async () => {
          const forgetCode = () => {
            queuedCodes.current.delete(code);
            persistDraft((old) => ({
              ...old,
              codes: old.codes.filter((saved) => saved !== code),
            }));
          };
          try {
            if (!mounted.current || currentGeneration !== generation.current)
              return;
            const preview = await utils.delivery.workflow.preview.fetch({
              raw: code,
              station: "dispatch",
              branchId,
            });
            if (!mounted.current || currentGeneration !== generation.current)
              return;
            const key = preview.group?.key ?? preview.source.canonicalKey;
            if (
              rowsRef.current.some(
                (row) =>
                  (row.preview.group?.key ??
                    row.preview.source.canonicalKey) === key,
              )
            ) {
              setMessage(
                `المستند ${preview.source.number} موجود في القائمة؛ لم يضف ثانية`,
              );
              forgetCode();
              return;
            }
            if (rowsRef.current.length >= 30) {
              setMessage("القائمة مكتملة؛ الحد 30 مستنداً");
              forgetCode();
              return;
            }
            const first = rowsRef.current[0]?.preview;
            if (
              first &&
              (first.source.branchId !== preview.source.branchId ||
                first.recipient.customerId !== preview.recipient.customerId ||
                (first.recipient.customerId == null &&
                  first.recipient.phone !== preview.recipient.phone))
            ) {
              setMessage(
                "لم يضف المستند: العميل أو هاتف المستلم أو الفرع يختلف عن القائمة الحالية",
              );
              forgetCode();
              return;
            }
            syncRows([...rowsRef.current, { raw: code, preview }]);
            if (!first)
              persistDraft((old) => {
                const isPrepaidFirst =
                  preview.source.kind !== "aftercareExecution" &&
                  D(preview.money.remainingAmount ?? 0).isZero() &&
                  D(preview.money.heldDeliveryFee ?? 0).lte(0) &&
                  preview.money.paymentMode !== "CREDIT";
                const pickedParty = availableParties.find(
                  (p) => String(p.id) === old.partyId,
                );
                const partyDefFee = D(pickedParty?.defaultFee ?? 0);
                const previewFeeD = D(preview.money.deliveryFee ?? 0);
                const parsedAddr = stripLeadingGovernoratePrefixes(
                  preview.recipient.address ?? "",
                );
                const detectedGov =
                  preview.recipient.governorate?.trim() ||
                  parsedAddr.detectedGov ||
                  detectDispatchGovernorateFromAddress(
                    preview.recipient.address ?? "",
                  );
                const resolvedGov = restore
                  ? old.governorate || detectedGov
                  : (detectedGov || old.governorate);
                const govQuote = resolvedGov ? deliveryFeeFor(resolvedGov) : 0;
                const autoFee =
                  previewFeeD.gt(0)
                    ? preview.money.deliveryFee
                    : govQuote > 0
                      ? D(govQuote).toFixed(2)
                      : partyDefFee.gt(0)
                        ? partyDefFee.toFixed(2)
                        : preview.money.deliveryFee;
                const cleanRecipientAddr =
                  parsedAddr.cleanAddress || preview.recipient.address || "";
                return {
                  ...old,
                  name: restore
                    ? old.name || preview.recipient.name || ""
                    : (preview.recipient.name ?? ""),
                  phone: restore
                    ? old.phone || preview.recipient.phone || ""
                    : (preview.recipient.phone ?? ""),
                  governorate: resolvedGov,
                  address: restore
                    ? old.address || cleanRecipientAddr
                    : cleanRecipientAddr,
                  deliveryFee: restore ? old.deliveryFee : autoFee,
                  feeCollection: restore
                    ? old.feeCollection
                    : preview.source.kind === "aftercareExecution"
                      ? "SHOP"
                      : isPrepaidFirst && preview.money.feeCollection === "COURIER"
                        ? "SHOP"
                        : preview.money.feeCollection,
                };
              });
            else
              persistDraft((old) => ({
                ...old,
                name: old.name || preview.recipient.name || "",
                phone: old.phone || preview.recipient.phone || "",
                address: old.address || preview.recipient.address || "",
              }));
            setMessage(`أضيف ${preview.source.number}`);
            setInput("");
            inputRef.current?.focus();
          } catch (error) {
            if (mounted.current && currentGeneration === generation.current) {
              queuedCodes.current.delete(code);
              setInput(code);
              notify.err(
                error,
                "تعذر قراءة المستند؛ بقي الرمز محفوظاً لإعادة المحاولة",
              );
            }
          } finally {
            if (mounted.current && currentGeneration === generation.current)
              setPendingScans((value) => Math.max(0, value - 1));
          }
        })
        .catch(() => undefined);
      return true;
    },
    [
      branchId,
      dispatch.isPending,
      persistDraft,
      requestContext,
      syncRows,
      utils,
    ],
  );

  useEffect(() => {
    if (dispatch.isPending || confirming || submitLock.current) return;
    const plan = dispatchRestorePlan(
      restored.current,
      generation.current,
      draftRef.current,
    );
    if (!plan) return;
    restored.current = plan.generation;
    queuedCodes.current.clear();
    rowsRef.current = [];
    setRows([]);
    setPendingScans(0);
    queue.current = Promise.resolve();
    if (plan.requiresRecovery) {
      setMessage(
        "توجد عملية إسناد لم تحسم نتيجتها؛ استعد النتيجة نفسها قبل بدء عملية أخرى",
      );
      return;
    }
    for (const raw of plan.codes) enqueue(raw, true);
  }, [draft.codes, draft.pending, enqueue, dispatch.isPending, confirming]);
  const externalScan = useRef<{ raw: string; generation: number } | null>(null);
  useEffect(() => {
    if (!scannedBarcode) {
      externalScan.current = null;
      return;
    }
    if (
      externalScan.current?.raw === scannedBarcode &&
      externalScan.current.generation === generation.current
    )
      return;
    if (enqueue(scannedBarcode)) {
      externalScan.current = {
        raw: scannedBarcode,
        generation: generation.current,
      };
      onBarcodeConsumed?.();
    }
  }, [
    scannedBarcode,
    enqueue,
    onBarcodeConsumed,
    confirming,
    frozen,
    dispatch.isPending,
  ]);
  useBarcodeScanner(enqueue, {
    enabled:
      !frozen && !dispatch.isPending && !confirming && requestContext == null,
    ignoreInputFields: true,
  });

  async function printResult(
    result: Pick<WorkflowDispatchBatchResult, "consignmentId">,
    packWindow?: Window | null,
    labelWindow?: Window | null,
  ) {
    await documentPrinter.printShipmentAndLabel(
      result.consignmentId,
      packWindow ?? null,
      labelWindow ?? null,
    );
  }

  async function send(
    pending: WorkflowDispatchBatchInput,
    packWindow?: Window | null,
    labelWindow?: Window | null,
  ) {
    persistDraft((old) => ({ ...old, pending }));
    try {
      const result = await dispatch.mutateAsync(pending);
      persistDraft((old) =>
        commitDispatchDraft(
          old,
          result,
          branchId,
          parties.find((party) => party.id === pending.partyId)?.name ?? "",
        ),
      );
      if (!mounted.current) return;
      setCommitted(result);
      queuedCodes.current.clear();
      rowsRef.current = [];
      setRows([]);
      setInput("");
      setMessage(`تم الإسناد ${result.consignmentNumber}`);
      void utils.delivery.invalidate();
      void utils.workOrders.invalidate();
      setPrintMessage("تم الإسناد؛ مطبوعاته متاحة دون إعادة الإسناد");
      if (packWindow !== undefined || labelWindow !== undefined) {
        // الاستعادة idempotent قد تعني أن الخادم ثبّت الإسناد ثم انقطع الرد
        // قبل الطباعة. الطباعة أثر مستقل وآمن، لذلك تُستعاد من نفس النتيجة.
        await printResult(result, packWindow, labelWindow);
      }
    } catch (error) {
      if (packWindow && !packWindow.closed) packWindow.close();
      if (labelWindow && !labelWindow.closed) labelWindow.close();
      const code = (error as { data?: { code?: string } }).data?.code;
      if (code && definitiveErrors.has(code)) {
        restored.current = null;
        persistDraft((old) => ({ ...old, pending: null }));
        setMessage("لم يثبت الإسناد؛ راجع السبب وحدث المعاينة قبل التأكيد");
        void batch.refetch();
      } else
        setMessage(
          "لم تصل نتيجة مؤكدة؛ استعد نفس العملية بالمفتاح المحفوظ، ولا تبدأ إسناداً آخر",
        );
      notify.err(error, "تعذر تأكيد نتيجة الإسناد");
    }
  }

  async function submit() {
    if (submitLock.current || dispatch.isPending) return;
    submitLock.current = true;
    try {
      if (draftRef.current.pending) {
        const packWin = preopenDocumentWindow();
        const labelWin = preopenShippingLabelWindow();
        await send(draftRef.current.pending, packWin, labelWin);
        return;
      }
      if (
        !rows.length ||
        pendingScans ||
        unresolvedCodes.length ||
        blocked.length ||
        !batch.data ||
        batch.isFetching
      )
        return;
      if (!selectedParty) {
        setMessage("اختر جهة التوصيل صراحة قبل التأكيد");
        return;
      }
      if (creditChoiceRequired && draft.collectCreditOnDelivery == null) {
        setMessage("اختر تحصيل الرصيد الآجل مع المندوب أو إبقاءه على حساب العميل");
        return;
      }
      if (needsDriver && !draft.driverId) {
        setMessage("اختر الموظف المندوب المرتبط بالجهة");
        return;
      }
      if (selectedParty.partyType === "COMPANY" && !draft.tracking.trim()) {
        setMessage("امسح رقم بوليصة شركة التوصيل");
        return;
      }
      if (
        !aftercare &&
        (lockedShopFee || draft.feeCollection === "SHOP" || draft.feeCollection === "COUNTER") &&
        D(draft.deliveryFee).lte(0)
      ) {
        setMessage("أدخل أجرة التوصيل الفعلية للناقل (أكبر من صفر) قبل الإسناد");
        return;
      }
      if (
        draft.name.trim().length < 2 ||
        draft.phone.trim().length < 5 ||
        draft.address.trim().length < 3
      ) {
        setMessage("أكمل اسم المستلم وهاتفه وعنوانه داخل البطاقة");
        return;
      }
      const currentGeneration = generation.current;
      const quote = batch.data;
      const snapshot = draftRef.current;
      setConfirming(true);
      const ok = await confirm({
        title: "تأكيد الإسناد",
        description: `${rows.length} مستند — ${selectedParty.name}\nالمستلم: ${draft.name} — ${draft.phone}\nالعنوان: ${draft.address}\nالمتبقي: ${fmt(summary?.codAmount ?? "0")} د.ع\nأجرة واحدة: ${fmt(snapshot.deliveryFee)} د.ع`,
        confirmText: "تأكيد الإسناد",
      });
      if (!ok || !mounted.current || currentGeneration !== generation.current)
        return;
      const packWindow = preopenDocumentWindow();
      const labelWindow = preopenShippingLabelWindow();
      const normalizedAddress =
        formatAddressWithGovernorate(snapshot.governorate, snapshot.address) ??
        snapshot.address.trim();
      await send({
        sources: quote.sources.map(({ source }) => ({
          kind: source.kind,
          id: source.id,
          expectedVersion: source.version,
        })),
        branchId,
        partyId: selectedParty.id,
        ...(snapshot.driverId
          ? { assignedUserId: Number(snapshot.driverId) }
          : {}),
        recipientName: snapshot.name.trim(),
        recipientPhone: snapshot.phone.trim(),
        deliveryAddress: normalizedAddress,
        deliveryFee: snapshot.deliveryFee,
        feeCollection: lockedFeeCollection ?? snapshot.feeCollection,
        ...(creditChoiceRequired ? { collectCreditOnDelivery: snapshot.collectCreditOnDelivery } : {}),
        externalTrackingRef: snapshot.tracking.trim() || undefined,
        notes: snapshot.notes.trim() || undefined,
        clientRequestId: crypto.randomUUID(),
      }, packWindow, labelWindow);
    } finally {
      submitLock.current = false;
      if (mounted.current) setConfirming(false);
    }
  }

  async function refreshRows() {
    const currentGeneration = generation.current;
    try {
      const next = await Promise.all(
        rowsRef.current.map(async (row) => ({
          raw: row.raw,
          preview: await utils.delivery.workflow.previewBySource.fetch({
            source: {
              kind: row.preview.source.kind,
              id: row.preview.source.id,
            },
            station: "dispatch",
            branchId,
          }),
        })),
      );
      if (mounted.current && currentGeneration === generation.current) {
        rowsRef.current = next;
        setRows(next);
      }
    } catch (error) {
      notify.err(error, "تعذر تحديث الجاهزية؛ المسودة محفوظة");
    }
  }
  if (requestContext)
    return (
      <RequestsWorkspace
        embedded
        branchId={branchId}
        requestId={requestContext.requestId}
        onClose={requestBusy || resetBlocked ? undefined : resetLookup}
        onChanged={(id) => {
          if (id) setRequestContext({ requestId: id });
          void refreshRows();
        }}
        onPrintConsignment={(id) => {
          const packWindow = preopenDocumentWindow();
          const labelWindow = preopenShippingLabelWindow();
          void printResult({ consignmentId: id }, packWindow, labelWindow);
        }}
      />
    );

  return (
    <div className="mx-auto max-w-7xl space-y-3">
      {committed && (
        <Card className="gap-2 p-3" role="status">
          <div className="flex flex-wrap items-center gap-2">
            <CheckCircle2 className="size-4 text-primary" aria-hidden />
            <strong>تم الإسناد {committed.consignmentNumber}</strong>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="ms-auto gap-1"
              disabled={printing}
              onClick={() => {
                const packWindow = preopenDocumentWindow();
                const labelWindow = preopenShippingLabelWindow();
                void printResult(committed, packWindow, labelWindow);
              }}
            >
              <Printer className="size-4" aria-hidden />
              طباعة حزمة الإسناد
            </Button>
          </div>
          <p className="text-sm text-muted-foreground" role="status">{documentPrinter.message || printMessage}</p>
          <div className="flex flex-wrap gap-2">
            <Button type="button" variant="outline" size="sm" disabled={printing} onClick={() => { const window = preopenShippingLabelWindow(); void documentPrinter.printLabel(committed.consignmentId, window); }}>ملصق الشحنة</Button>
            {committed.invoiceIds.map((id) => <div key={id} className="flex flex-wrap gap-1">
              <Button type="button" variant="outline" size="sm" disabled={printing || !documentPrinter.canInvoice} title={!documentPrinter.canInvoice ? "تحتاج صلاحية طباعة الفاتورة أو إعادة طباعتها" : undefined} onClick={() => { const window = preopenDocumentWindow(); void documentPrinter.printInvoice(id, window); }}>فاتورة {committed.invoiceIds.length > 1 ? `#${id} ` : ""}حرارية</Button>
              <Button type="button" variant="outline" size="sm" disabled={printing || !documentPrinter.canInvoice} onClick={() => { const window = preopenDocumentWindow(); void documentPrinter.printA4(id, window); }}>فاتورة {committed.invoiceIds.length > 1 ? `#${id} ` : ""}A4</Button>
            </div>)}
          </div>
        </Card>
      )}
      <div className="grid grid-cols-1 items-start gap-3 xl:grid-cols-[minmax(360px,0.95fr)_minmax(440px,1.25fr)]">
      <Card className="gap-2.5 p-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2 font-semibold">
            <ScanLine className="size-4" aria-hidden />
            امسح المستندات تباعاً لإسناد واحد
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={formFrozen || pendingScans > 0}
              onClick={() => setRequestContext({})}
            >
              طلبات التجهيز والتسليم الجزئي
            </Button>
            <WorkflowResetButton
              onReset={resetLookup}
              disabled={formFrozen || requestBusy}
            />
          </div>
        </div>
        <UnifiedSearchInput
          ref={inputRef}
          value={input}
          onChange={setInput}
          onScan={enqueue}
          onSubmit={enqueue}
          disabled={frozen || dispatch.isPending || confirming}
          placeholder="باركود الفاتورة أو أمر الشغل أو دفعة المعالجة"
          debounceMs={0}
          barcode
          aria-label="مسح مستندات الإسناد"
        />
        <p role="status" className="break-words text-xs text-muted-foreground">
          {message ||
            "المسح يجهز القائمة فقط؛ الإرسال يتم بعد مراجعة الملخص والتأكيد."}
        </p>
        {rows.length > 0 && (
          <ul
            className="divide-y rounded-md border"
            aria-label="مستندات الإسناد"
          >
            {rows.map(({ raw, preview }) => (
              <li
                key={preview.source.canonicalKey}
                className="space-y-2 p-2.5 text-sm"
              >
                <div className="flex items-start gap-2">
                  <WorkflowInquirySummaryCard
                    preview={preview}
                    compact
                    className="min-w-0 flex-1 border-0 p-0 shadow-none"
                  />
                  <Button
                    type="button"
                    size="icon"
                    variant="ghost"
                    aria-label={`حذف ${preview.source.number} من قائمة الإسناد`}
                    disabled={formFrozen || pendingScans > 0}
                    onClick={() =>
                      syncRows(
                        rowsRef.current.filter(
                          (row) =>
                            row.preview.source.canonicalKey !==
                            preview.source.canonicalKey,
                        ),
                        true,
                      )
                    }
                  >
                    <Trash2 className="size-4" aria-hidden />
                  </Button>
                </div>
                {!preview.actions.find((a) => a.action === "dispatch")
                  ?.allowed && (
                  <p className="text-xs font-semibold text-destructive">
                    {
                      preview.actions.find((a) => a.action === "dispatch")
                        ?.reason
                    }
                  </p>
                )}
                <div className="flex flex-wrap items-center gap-1.5">
                {(preview.source.kind === "fulfillmentRequest" ||
                  preview.relations.fulfillmentRequestId != null) && (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={formFrozen}
                    onClick={() =>
                      setRequestContext({
                        requestId:
                          preview.relations.fulfillmentRequestId ??
                          preview.source.id,
                      })
                    }
                  >
                    التجهيز والدفعات
                  </Button>
                )}
                {preview.relations.consignmentId != null && (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={printing || formFrozen}
                    onClick={() => {
                      if (!preview.relations.consignmentId) return;
                      const packWindow = preopenDocumentWindow();
                      const labelWindow = preopenShippingLabelWindow();
                      void printResult(
                        { consignmentId: preview.relations.consignmentId },
                        packWindow,
                        labelWindow,
                      );
                    }}
                  >
                    <Printer className="size-4" aria-hidden />
                    طباعة الحزمة
                  </Button>
                )}
                {preview.actions.find((a) => a.action === "aftercare")
                  ?.allowed && (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={formFrozen}
                    onClick={() => onAftercare?.(raw)}
                  >
                    نقص / تعويض
                  </Button>
                )}
                {onNavigateToStation &&
                  !preview.actions.find((a) => a.action === "dispatch")
                    ?.allowed && (
                    <div className="flex flex-wrap items-center gap-1">
                      {preview.actions.some(
                        (a) => a.action === "collect" && a.allowed,
                      ) && (
                        <Button
                          type="button"
                          size="sm"
                          variant="secondary"
                          className="h-7 px-2 text-xs"
                          disabled={formFrozen}
                          onClick={() => {
                            syncRows(
                              rowsRef.current.filter(
                                (r) =>
                                  r.preview.source.canonicalKey !==
                                  preview.source.canonicalKey,
                              ),
                              true,
                            );
                            onNavigateToStation("collect", raw);
                          }}
                        >
                          التحصيل والتوريد
                        </Button>
                      )}
                      {preview.actions.some(
                        (a) =>
                          (a.action === "cancelAssignment" ||
                            a.action === "declareReturn" ||
                            a.action === "reassign") &&
                          a.allowed,
                      ) && (
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          className="h-7 px-2 text-xs"
                          disabled={formFrozen}
                          onClick={() => {
                            syncRows(
                              rowsRef.current.filter(
                                (r) =>
                                  r.preview.source.canonicalKey !==
                                  preview.source.canonicalKey,
                              ),
                              true,
                            );
                            onNavigateToStation("cancelAssignment", raw);
                          }}
                        >
                          إلغاء / إعادة إسناد
                        </Button>
                      )}
                      {(preview.actions.some(
                        (a) => a.action === "return" && a.allowed,
                      ) ||
                        preview.returnState?.members.some(
                          (m) => m.canReceive,
                        ) ||
                        preview.returnState?.postDeliveryCommercialEligible) && (
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          className="h-7 px-2 text-xs"
                          disabled={formFrozen}
                          onClick={() => {
                            syncRows(
                              rowsRef.current.filter(
                                (r) =>
                                  r.preview.source.canonicalKey !==
                                  preview.source.canonicalKey,
                              ),
                              true,
                            );
                            onNavigateToStation("return", raw);
                          }}
                        >
                          استلام المرتجع
                        </Button>
                      )}
                      {preview.actions.some(
                        (a) => a.action === "edit" && a.allowed,
                      ) && (
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          className="h-7 px-2 text-xs"
                          disabled={formFrozen}
                          onClick={() => {
                            syncRows(
                              rowsRef.current.filter(
                                (r) =>
                                  r.preview.source.canonicalKey !==
                                  preview.source.canonicalKey,
                              ),
                              true,
                            );
                            onNavigateToStation("edit", raw);
                          }}
                        >
                          تصحيح الفاتورة
                        </Button>
                      )}
                    </div>
                  )}
                </div>
              </li>
            ))}
          </ul>
        )}
        {!pendingScans && unresolvedCodes.length > 0 && (
          <div className="rounded-md border p-3 space-y-2">
            <p className="text-sm text-muted-foreground">
              لم تحسم قراءة بعض الرموز؛ أعد قراءتها أو أزلها صراحةً قبل الإسناد.
            </p>
            {unresolvedCodes.map((code) => (
              <div
                key={code}
                className="flex flex-wrap items-center gap-2 text-sm"
              >
                <code className="min-w-0 flex-1 break-all" dir="ltr">
                  {code}
                </code>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={formFrozen}
                  onClick={() => enqueue(code, true)}
                >
                  إعادة القراءة
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  disabled={formFrozen}
                  onClick={() => {
                    if (submitLock.current) return;
                    queuedCodes.current.delete(code);
                    persistDraft((old) => ({
                      ...old,
                      codes: old.codes.filter((saved) => saved !== code),
                    }));
                  }}
                >
                  إزالة الرمز من المسودة
                </Button>
              </div>
            ))}
          </div>
        )}
        {creditChoiceRequired && <CreditCollectionChoice creditAmount={creditAmount.toFixed(2)} otherGoodsAmount={(otherCollection.gt(0) ? otherCollection : D(0)).toFixed(2)} fee={draft.deliveryFee} feeCollection={draft.feeCollection} value={draft.collectCreditOnDelivery} onChange={(value) => change("collectCreditOnDelivery", value)} disabled={formFrozen} />}
        {summary && (
          <div className="grid grid-cols-2 gap-2 rounded-md bg-muted/40 p-3 text-sm sm:grid-cols-4">
            <div>
              المستندات
              <strong className="block tabular-nums">{rows.length}</strong>
            </div>
            <div>
              المتبقي للتحصيل
              <strong className="block tabular-nums">
                {fmt(summary.codAmount)} د.ع
              </strong>
            </div>
            <div>
              أمانة توصيل مقبوضة
              <strong className="block tabular-nums">
                {fmt(summary.heldDeliveryFee)} د.ع
              </strong>
            </div>
            <div>
              أجور مرتبطة
              <strong className="block tabular-nums">
                {fmt(summary.serviceCharges)} د.ع
              </strong>
            </div>
          </div>
        )}
        {blocked.map((reason) => (
          <p key={reason} className="text-sm text-destructive">
            {reason}
          </p>
        ))}
        {batch.error && (
          <p className="text-sm text-destructive">
            {batch.error.message}
            <Button
              type="button"
              variant="link"
              size="sm"
              onClick={() => void batch.refetch()}
            >
              تحديث المعاينة
            </Button>
          </p>
        )}
        {batch.data?.feeRequirement?.reason && (
          <div className="rounded-md border p-3 text-sm space-y-1">
            <p>{batch.data.feeRequirement.reason}</p>
            <p>
              الزائد المطلوب رده فعلياً:{" "}
              <strong>
                {fmt(batch.data.feeRequirement.refundRequired)} د.ع
              </strong>
            </p>
            <p className="break-words">
              إيصالات الأمانة الأصلية:{" "}
              {batch.data.feeRequirement.receiptIds.join("، ") || "—"}
            </p>
          </div>
        )}
        {(!!batch.data?.feeRequirement?.reason ||
          rows.some(
            (row) =>
              row.preview.money.pendingRefundReceiptIds.length > 0 ||
              row.preview.money.heldReceipts.length > 1,
          )) && (
          <Button
            type="button"
            variant="outline"
            disabled={formFrozen}
            onClick={() => onRefunds?.(rows.map((row) => row.raw))}
          >
            مراجعة أمانات التوصيل ورد الزائد
          </Button>
        )}
      </Card>
      <Card className="gap-3 p-3">
        <div className="flex items-center gap-2 font-semibold">
          <Truck className="size-4" aria-hidden />
          الإسناد والمستلم
        </div>
        {isFreeShipping && (
          <div
            role="status"
            className="flex items-start gap-2 rounded-md border border-[var(--sem-pos)]/40 bg-[var(--sem-pos-bg)] p-2.5 text-xs font-semibold text-[var(--sem-pos)]"
          >
            <CheckCircle2 aria-hidden className="mt-0.5 size-4 shrink-0" />
            <span>
              الطلب مشمول بعرض التوصيل المجاني — التوصيل 0 د.ع على الزبون، وأجرة المندوب على المكتبة
            </span>
          </div>
        )}
        <div className="grid gap-2.5 sm:grid-cols-2">
          <label
            className={
              selectedParty && needsDriver
                ? "space-y-1 text-sm"
                : "space-y-1 text-sm sm:col-span-2"
            }
          >
            جهة التوصيل
            <AppSelect
              value={draft.partyId}
              disabled={formFrozen}
              onValueChange={(value) => {
                change("partyId", value);
                change("driverId", "");
                const picked = availableParties.find((p) => String(p.id) === value);
                if (picked && !aftercare && D(draft.deliveryFee).lte(0) && D(picked.defaultFee ?? 0).gt(0)) {
                  change("deliveryFee", D(picked.defaultFee).toFixed(2));
                }
              }}
            >
              <option value="">اختر الجهة</option>
              {availableParties.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name} ({p.partyType === "COMPANY" ? "شركة" : "مندوب"})
                </option>
              ))}
            </AppSelect>
          </label>
          {selectedParty && needsDriver && (
            <label className="space-y-1 text-sm">
              الموظف المندوب
              <AppSelect
                value={draft.driverId}
                disabled={formFrozen}
                onValueChange={(value) => change("driverId", value)}
              >
                <option value="">اختر الموظف المندوب</option>
                {drivers.map((m) => (
                  <option key={m.userId} value={m.userId}>
                    {m.name}
                  </option>
                ))}
              </AppSelect>
              {!drivers.length && (
                <span className="text-destructive">
                  لا يوجد موظف توصيل نشط في فرع العمل؛ راجع مسؤول المناديب
                  لتصحيح الربط.
                </span>
              )}
            </label>
          )}
          <label className="space-y-1 text-sm">
            اسم المستلم
            <Input
              value={draft.name}
              disabled={formFrozen}
              onChange={(e) => change("name", e.target.value)}
              maxLength={255}
            />
          </label>
          <label className="space-y-1 text-sm">
            هاتف المستلم
            <IntlPhoneInput
              value={draft.phone}
              disabled={formFrozen}
              onChange={(value) => change("phone", value)}
              ariaLabel="هاتف مستلم الإسناد"
            />
          </label>
          <label className="space-y-1 text-sm">
            المحافظة
            <AppSelect
              value={draft.governorate}
              disabled={formFrozen}
              onValueChange={(value) => {
                if (submitLock.current) return;
                persistDraft((old) => {
                  if (old.pending) return old;
                  const prevQuote = old.governorate
                    ? deliveryFeeFor(old.governorate)
                    : 0;
                  const picked = availableParties.find(
                    (p) => String(p.id) === old.partyId,
                  );
                  const partyDef = round2(D(picked?.defaultFee ?? 0));
                  const curFeeD = round2(D(old.deliveryFee || 0));
                  const matchesPrevQuote =
                    prevQuote > 0 && curFeeD.eq(prevQuote);
                  const matchesPartyDef =
                    partyDef.gt(0) && curFeeD.eq(partyDef);
                  let nextFee = old.deliveryFee;
                  if (
                    value &&
                    !aftercare &&
                    (curFeeD.lte(0) || matchesPrevQuote || matchesPartyDef)
                  ) {
                    const quote = deliveryFeeFor(value);
                    if (quote > 0) nextFee = D(quote).toFixed(2);
                  }
                  return {
                    ...old,
                    governorate: value,
                    deliveryFee: nextFee,
                  };
                });
              }}
            >
              <option value="">اختر المحافظة (اختياري)</option>
              {GOVERNORATES.map((g) => (
                <option key={g.id} value={g.id}>
                  {g.name}
                </option>
              ))}
            </AppSelect>
          </label>
          <label className="space-y-1 text-sm">
            عنوان التوصيل
            <Input
              value={draft.address}
              disabled={formFrozen}
              onChange={(e) => change("address", e.target.value)}
              maxLength={2000}
            />
          </label>
          <label className="space-y-1 text-sm">
            أجرة الشحنة
            <MoneyInput
              value={draft.deliveryFee}
              disabled={formFrozen || aftercare}
              onChange={(value) => change("deliveryFee", value || "0")}
            />
          </label>
          <label className="space-y-1 text-sm sm:col-span-2">
            تحمل وقبض الأجرة
            <AppSelect
              value={lockedFeeCollection ?? draft.feeCollection}
              disabled={formFrozen || lockedFeeCollection != null}
              onValueChange={(value) => {
                if (
                  lockedFeeCollection == null &&
                  (value === "COURIER" ||
                    value === "COUNTER" ||
                    value === "SHOP")
                )
                  change("feeCollection", value);
              }}
            >
              <option value="COURIER">يدفعها الزبون للمندوب عند التسليم</option>
              <option value="COUNTER">مدفوعة مسبقا مع الفاتورة (امانة للمندوب)</option>
              <option value="SHOP">مجانا للزبون (تتحملها المكتبة)</option>
            </AppSelect>
          </label>
          {selectedParty?.partyType === "COMPANY" && (
            <label className="space-y-1 text-sm sm:col-span-2">
              رقم بوليصة شركة التوصيل
              <TrackingBarcodeInput
                value={draft.tracking}
                disabled={formFrozen}
                onChange={(value) => change("tracking", value)}
                onScan={(value) => change("tracking", value.trim())}
                onSubmit={(value) => change("tracking", value.trim())}
                placeholder="امسح أو أدخل رقم البوليصة"
                aria-label="رقم بوليصة شركة التوصيل"
              />
            </label>
          )}
          <label className="space-y-1 text-sm sm:col-span-2">
            ملاحظات التوصيل
            <Input
              value={draft.notes}
              disabled={formFrozen}
              onChange={(e) => change("notes", e.target.value)}
              maxLength={2000}
            />
          </label>
        </div>
        {frozen && (
          <p className="text-sm text-primary">
            المسودة مثبتة لاستعادة نتيجة العملية نفسها؛ لا تعاد الفوترة أو حركة
            المخزون.
          </p>
        )}
        <div className="sticky bottom-0 z-10 -mx-3 -mb-3 border-t border-border/80 bg-card/88 px-3 py-2.5 backdrop-blur-xl supports-[backdrop-filter]:bg-card/82">
          {rows.length > 0 && summary && (
            <p
              data-testid="workflow-dispatch-summary-equation"
              className="mb-2 flex flex-wrap items-center justify-between gap-x-2 gap-y-0.5 rounded-md border border-border/70 bg-muted/50 px-2.5 py-1.5 text-xs font-bold tabular-nums"
            >
              <span>
                المطلوب قبضه من الزبون:{" "}
                <span dir="ltr">{fmt(round2(D(summary.codAmount)).toFixed(2))}</span> د.ع
              </span>
              <span aria-hidden className="text-muted-foreground">|</span>
              <span>
                أجرة شركة التوصيل على المكتبة:{" "}
                <span dir="ltr">
                  {fmt(
                    (
                      (lockedFeeCollection ?? draft.feeCollection) === "SHOP"
                        ? round2(D(draft.deliveryFee || 0))
                        : D(0)
                    ).toFixed(2),
                  )}
                </span>{" "}
                د.ع
              </span>
            </p>
          )}
          <SubmitButton
            type="button"
            className="w-full"
            pending={dispatch.isPending}
            disabled={
              confirming ||
              (!frozen &&
                (!rows.length ||
                  unresolvedCodes.length > 0 ||
                  pendingScans > 0 ||
                  batch.isFetching ||
                  !batch.data ||
                  blocked.length > 0 ||
                  (creditChoiceRequired && draft.collectCreditOnDelivery == null) ||
                  !selectedParty))
            }
            onClick={() => void submit()}
          >
            {frozen ? "استعادة نتيجة الإسناد" : "تأكيد الإسناد وطباعة"}
          </SubmitButton>
        </div>
      </Card>
      </div>
    </div>
  );
}
