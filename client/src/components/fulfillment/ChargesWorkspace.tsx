import React, { useEffect, useMemo, useRef, useState } from "react";
import { useSearch } from "wouter";
import type { ColumnDef } from "@tanstack/react-table";
import { trpc, type RouterInputs, type RouterOutputs } from "@/lib/trpc";
import { DataTable } from "@/components/data-table/DataTable";
import { AppSelect } from "@/components/ui/AppSelect";
import { MoneyInput } from "@/components/form/MoneyInput";
import { IntlPhoneInput } from "@/components/form/IntlPhoneInput";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Button } from "@/components/ui/button";
import { SubmitButton } from "@/components/ui/SubmitButton";
import { UnifiedSearchInput } from "@/components/search/UnifiedSearchInput";
import { confirm } from "@/lib/confirm";
import { D, fmt, moneyInput, round2 } from "@/lib/money";
import { SplitTenderButton } from "@/components/payments/SplitTenderButton";
import { useSplitTender } from "@/components/payments/useSplitTender";
import { POS_ENABLED_PAYMENT_METHODS } from "@shared/posPaymentPolicy";
import { summarizeTenderLegs, type TenderBreakdownLeg } from "@shared/tenderBreakdown";
import { lifecycleActionAllowed } from "@/lib/lifecycleActionPermission";
import { moduleAccessAllowed, type PermissionMap } from "@shared/permissions";
import {
  FULFILLMENT_CHARGE_CATEGORIES,
  fulfillmentChargeCategoryLabel,
  fulfillmentChargeStatusLabel,
  type FulfillmentChargeCategory,
} from "@shared/fulfillment";
import { paymentMethodCompact } from "@shared/terms";
import { preopenDocumentWindow } from "@/lib/printing/print";
import {
  printDrawerExpenseReceipt,
  printInvoicePaymentReceipt,
  printOverageRefundReceipt,
} from "@/lib/printing/cashierLifecycleReceipts";

type ChargeApiInput = RouterInputs["delivery"]["fulfillment"]["charges"];
type ChargeApiOutput = RouterOutputs["delivery"]["fulfillment"]["charges"];
type Row = ChargeApiOutput["list"]["rows"][number];
type Action =
  | "create"
  | "approve"
  | "complete"
  | "cancel"
  | "collect"
  | "refund"
  | "refundExcess"
  | "refundCourierExcess"
  | "settlePayee"
  | "recordCourierCollection"
  | "remitCourier";
type Command = {
  [A in Action]: { action: A; input: ChargeApiInput[A] };
}[Action];

export function chargeCompletionAvailable(charge: {
  status: string;
  category: string;
}) {
  return (
    charge.status === "APPROVED" &&
    ["SERVICE", "OUTSOURCED"].includes(charge.category)
  );
}

export function chargeCancelAvailable(charge: {
  status: string;
  paidAmount: string;
  payeePaidAmount: string | null | undefined;
}) {
  if (charge.status === "DRAFT") return true;
  if (charge.status === "APPROVED") {
    return D(charge.paidAmount).eq(0) && D(charge.payeePaidAmount ?? 0).eq(0);
  }
  return false;
}

export function chargeStatusDisplayLabel(charge: {
  status: Row["status"];
  category: FulfillmentChargeCategory;
}): string {
  if (charge.status === "APPROVED") {
    if (charge.category === "PASS_THROUGH")
      return "معتمد — بانتظار التحصيل والسداد";
    if (charge.category === "SHOP_EXPENSE")
      return "معتمد — بانتظار سداد المستفيد";
  }
  return fulfillmentChargeStatusLabel[charge.status];
}

export function completionEvidenceValid(evidence: string) {
  const length = evidence.trim().length;
  return length >= 5 && length <= 2000;
}

export function defaultChargeWorkspaceAction(
  charge: { status: string; category: string },
  canComplete: boolean,
): Exclude<Action, "create"> {
  if (charge.status === "DRAFT") return "approve";
  if (chargeCompletionAvailable(charge) && canComplete) return "complete";
  return charge.category === "SHOP_EXPENSE" ? "settlePayee" : "collect";
}

export function buildChargeCompletionCommand(input: {
  id: number;
  expectedVersion: number;
  clientRequestId: string;
  evidence: string;
}): Extract<Command, { action: "complete" }> {
  const evidence = input.evidence.trim();
  if (!completionEvidenceValid(evidence))
    throw new Error("دليل إنجاز الخدمة غير مكتمل");
  return { action: "complete", input: { ...input, evidence } };
}
const uuid = () => crypto.randomUUID();
function persistentKey(name: string) {
  const old = localStorage.getItem(name);
  if (old) return old;
  const key = uuid();
  localStorage.setItem(name, key);
  return key;
}
function Field({
  label,
  children,
}: {
  label: string;
  children: React.ReactNode;
}) {
  return (
    <label className="grid gap-1 text-sm">
      <span>{label}</span>
      {children}
    </label>
  );
}
const paymentKindLabel: Record<string, string> = {
  COLLECTION: "قبض العميل",
  REFUND: "رد إلى العميل",
  PAYEE_PAYMENT: "سداد المستفيد",
  COURIER_COLLECTION: "قبض بعهدة الناقل",
  COURIER_REMITTANCE: "توريد عهدة الناقل",
};

export type ChargesWorkspaceProps = {
  embedded?: boolean;
  branchId?: number;
  initialChargeId?: number;
};

export function ChargesWorkspace({
  embedded = false,
  branchId: selectedBranchId,
  initialChargeId,
}: ChargesWorkspaceProps = {}) {
  const me = trpc.auth.me.useQuery();
  const urlSearch = useSearch();
  const [chosenBranch, setChosenBranch] = useState(
    () => new URLSearchParams(urlSearch).get("branchId") || "",
  );
  const branchValue = chosenBranch || me.data?.branchId;
  const branchId = embedded
    ? selectedBranchId
    : branchValue
      ? Number(branchValue)
      : undefined;
  return (
    <ChargesWorkspaceContent
      key={`${me.data?.id ?? "anonymous"}:${branchId ?? "unselected"}:${embedded}`}
      embedded={embedded}
      branchId={branchId}
      initialChargeId={initialChargeId}
      onBranchChange={setChosenBranch}
    />
  );
}

function ChargesWorkspaceContent({
  embedded,
  branchId,
  initialChargeId,
  onBranchChange,
}: ChargesWorkspaceProps & { onBranchChange: (value: string) => void }) {
  const urlSearch = useSearch();
  const urlParams = useMemo(() => new URLSearchParams(urlSearch), [urlSearch]);
  const linkedRequestId = embedded
    ? 0
    : Number(urlParams.get("requestId") || 0);
  const me = trpc.auth.me.useQuery(),
    branches = trpc.branches.list.useQuery(undefined, { enabled: !embedded }),
    utils = trpc.useUtils();
  const can = (op: Action, managerOnly = false) =>
    lifecycleActionAllowed(
      me.data,
      `delivery.fulfillment.charges.${op}`,
      !!me.data &&
        moduleAccessAllowed(
          me.data.role,
          me.data.permissionsOverride as PermissionMap | null,
          "store",
          "FULL",
          managerOnly ? ["manager"] : ["cashier", "manager"],
        ),
    );
  const [search, setSearch] = useState(""),
    [searchDebounced, setSearchDebounced] = useState(""),
    [page, setPage] = useState(0);
  const [lookupSearch, setLookupSearch] = useState(""),
    [lookupDebounced, setLookupDebounced] = useState("");
  const [selected, setSelected] = useState<number | null>(
      initialChargeId ?? null,
    ),
    [showCreate, setShowCreate] = useState(linkedRequestId > 0);
  const [category, setCategory] =
      useState<FulfillmentChargeCategory>("SERVICE"),
    [customer, setCustomer] = useState(""),
    [request, setRequest] = useState(
      linkedRequestId > 0 ? String(linkedRequestId) : "",
    );
  const [description, setDescription] = useState(""),
    [amount, setAmount] = useState(""),
    [externalCost, setExternalCost] = useState("");
  const [payeeKind, setPayeeKind] = useState("SUPPLIER"),
    [payeeId, setPayeeId] = useState(""),
    [payeeName, setPayeeName] = useState(""),
    [payeePhone, setPayeePhone] = useState("");
  const [action, setAction] = useState<Exclude<Action, "create">>("collect"),
    [paymentAmount, setPaymentAmount] = useState(""),
    [method, setMethod] = useState<"CASH" | "CARD" | "TRANSFER" | "WALLET">(
      "CASH",
    );
  const canUseTreasuryBucket = Boolean(
      me.data &&
        (me.data.isOwner ||
          ["admin", "owner", "manager", "accountant"].includes(me.data.role)),
    ),
    [bucket, setBucket] = useState<"DRAWER" | "TREASURY">("DRAWER"),
    [shift, setShift] = useState(""),
    [reference, setReference] = useState(""),
    [reason, setReason] = useState(""),
    [completionEvidence, setCompletionEvidence] = useState("");
  const [originalPayment, setOriginalPayment] = useState(""),
    [party, setParty] = useState(""),
    [consignment, setConsignment] = useState("");
  const [proof, setProof] = useState<{
    attemptId: number;
    amount: string;
    method: string;
    reference: string;
  } | null>(null);
  const [error, setError] = useState(""),
    [notice, setNotice] = useState(""),
    [busy, setBusy] = useState(false);
  const scope = `fulfillment-charge:${me.data?.id ?? 0}:${branchId}`;
  const [pending, setPending] = useState<Command | null>(() => {
    try {
      const saved = localStorage.getItem(`${scope}:pending`);
      return saved ? JSON.parse(saved) : null;
    } catch {
      return null;
    }
  });
  const openedInitial = useRef<number | undefined>(undefined);
  const initialActionFor = useRef<number | undefined>(undefined);
  useEffect(() => {
    const timer = setTimeout(() => {
      setSearchDebounced(search);
      setPage(0);
    }, 220);
    return () => clearTimeout(timer);
  }, [search]);
  useEffect(() => {
    const timer = setTimeout(() => setLookupDebounced(lookupSearch), 220);
    return () => clearTimeout(timer);
  }, [lookupSearch]);
  useEffect(() => {
    if (!canUseTreasuryBucket && bucket === "TREASURY") setBucket("DRAWER");
  }, [canUseTreasuryBucket, bucket]);
  useEffect(() => {
    setSelected(initialChargeId ?? null);
    setProof(null);
    setError("");
    try {
      const saved = localStorage.getItem(`${scope}:pending`);
      setPending(saved ? JSON.parse(saved) : null);
    } catch {
      setPending(null);
    }
  }, [scope]);
  useEffect(() => {
    if (!pending || pending.action === "create") return;
    const target =
      "id" in pending.input
        ? pending.input.id
        : "allocations" in pending.input
          ? pending.input.allocations[0]?.chargeId
          : undefined;
    if (target) setSelected(target);
    setAction(pending.action);
    if (pending.action === "complete")
      setCompletionEvidence(pending.input.evidence);
    if (pending.action === "cancel") setReason(pending.input.reason);
    setShowCreate(false);
  }, [pending]);
  const list = trpc.delivery.fulfillment.charges.list.useQuery(
    {
      branchId: branchId!,
      search: searchDebounced,
      requestId: linkedRequestId || undefined,
      limit: 25,
      offset: page * 25,
    },
    { enabled: branchId !== undefined && branchId > 0 },
  );
  const lookup = trpc.delivery.fulfillment.charges.lookup.useQuery(
    { branchId: branchId!, search: lookupDebounced },
    { enabled: branchId !== undefined && branchId > 0 },
  );
  const detail = trpc.delivery.fulfillment.charges.get.useQuery(
    { id: selected ?? 0 },
    { enabled: !!selected },
  );
  const linkedRequest = trpc.delivery.fulfillment.requests.get.useQuery(
    { id: Number(request) || 0 },
    { enabled: Number(request) > 0 },
  );
  useEffect(() => {
    const value = linkedRequest.data?.request.customerId;
    if (value) setCustomer(String(value));
  }, [linkedRequest.data?.request.customerId]);
  const row = detail.data?.charge;
  const mutations = {
    create: trpc.delivery.fulfillment.charges.create.useMutation(),
    approve: trpc.delivery.fulfillment.charges.approve.useMutation(),
    complete: trpc.delivery.fulfillment.charges.complete.useMutation(),
    cancel: trpc.delivery.fulfillment.charges.cancel.useMutation(),
    collect: trpc.delivery.fulfillment.charges.collect.useMutation(),
    refund: trpc.delivery.fulfillment.charges.refund.useMutation(),
    refundExcess: trpc.delivery.fulfillment.charges.refundExcess.useMutation(),
    refundCourierExcess:
      trpc.delivery.fulfillment.charges.refundCourierExcess.useMutation(),
    settlePayee: trpc.delivery.fulfillment.charges.settlePayee.useMutation(),
    recordCourierCollection:
      trpc.delivery.fulfillment.charges.recordCourierCollection.useMutation(),
    remitCourier: trpc.delivery.fulfillment.charges.remitCourier.useMutation(),
  };
  const initiate =
      trpc.delivery.fulfillment.charges.initiateExternalPayment.useMutation(),
    confirmProof =
      trpc.delivery.fulfillment.charges.confirmExternalPayment.useMutation();
  const splitTender = useSplitTender({
    branchId: branchId ?? 0,
    ownerId: me.data?.id,
    sessionKey: `charge-collect:${selected ?? 0}`,
    channel: "DELIVERY_COLLECTION",
    station: "FULFILLMENT",
    canConfirm: true,
    disabled: !branchId || !selected || action !== "collect",
  });
  const lastSplitReceiptLegsRef = useRef<TenderBreakdownLeg[] | null>(null);
  useEffect(() => {
    if (
      !initialChargeId ||
      !Number.isSafeInteger(initialChargeId) ||
      initialChargeId <= 0 ||
      openedInitial.current === initialChargeId ||
      busy ||
      pending ||
      proof ||
      initiate.isPending ||
      confirmProof.isPending ||
      localStorage.getItem(`${scope}:pending`)
    )
      return;
    openedInitial.current = initialChargeId;
    setSelected(initialChargeId);
    setAction("collect");
    setShowCreate(false);
    setPaymentAmount("");
    setReference("");
    setCompletionEvidence("");
    setOriginalPayment("");
    setParty("");
    setConsignment("");
    setError("");
    setNotice("");
  }, [
    initialChargeId,
    busy,
    pending,
    proof,
    initiate.isPending,
    confirmProof.isPending,
    scope,
  ]);
  useEffect(() => {
    if (
      !row ||
      row.id !== initialChargeId ||
      initialActionFor.current === row.id ||
      pending ||
      busy ||
      proof
    )
      return;
    initialActionFor.current = row.id;
    setAction(defaultChargeWorkspaceAction(row, can("complete")));
  }, [
    row?.id,
    row?.status,
    row?.category,
    initialChargeId,
    pending,
    busy,
    proof,
  ]);
  async function refresh() {
    await utils.delivery.fulfillment.charges.invalidate();
  }
  async function execute(command: Command, docWin?: Window | null) {
    const needsPrint = ["collect", "refund", "refundExcess", "refundCourierExcess", "settlePayee", "remitCourier"].includes(command.action);
    const targetWin = needsPrint ? (docWin ?? preopenDocumentWindow()) : null;
    setBusy(true);
    setError("");
    setNotice("");
    setPending(command);
    localStorage.setItem(`${scope}:pending`, JSON.stringify(command));
    try {
      switch (command.action) {
        case "create": {
          const value = await mutations.create.mutateAsync(command.input);
          setSelected(value.id);
          setAction("approve");
          setShowCreate(false);
          setDescription("");
          setAmount("");
          setExternalCost("");
          break;
        }
        case "approve":
          await mutations.approve.mutateAsync(command.input);
          setAction(
            defaultChargeWorkspaceAction(
              { status: "APPROVED", category: row?.category ?? "" },
              can("complete"),
            ),
          );
          break;
        case "complete":
          await mutations.complete.mutateAsync(command.input);
          setAction("collect");
          setCompletionEvidence("");
          break;
        case "cancel":
          await mutations.cancel.mutateAsync(command.input);
          setReason("");
          break;
        case "collect":
          await mutations.collect.mutateAsync(command.input);
          break;
        case "refund":
          await mutations.refund.mutateAsync(command.input);
          break;
        case "refundExcess":
          await mutations.refundExcess.mutateAsync(command.input);
          break;
        case "refundCourierExcess":
          await mutations.refundCourierExcess.mutateAsync(command.input);
          break;
        case "settlePayee":
          await mutations.settlePayee.mutateAsync(command.input);
          break;
        case "recordCourierCollection":
          await mutations.recordCourierCollection.mutateAsync(command.input);
          break;
        case "remitCourier":
          await mutations.remitCourier.mutateAsync(command.input);
          break;
      }
      if (command.action === "collect") {
        const persistedLegs: TenderBreakdownLeg[] | null =
          command.input.tenders && command.input.tenders.length > 0
            ? command.input.tenders.map((t) => ({
                amount: t.amount,
                method: t.tender.method === "CARD" ? "CARD" : "CASH",
                reference: t.tender.reference ?? null,
                externalPaymentAttemptId:
                  t.tender.externalPaymentAttemptId ?? null,
                externalPaymentDeviceId:
                  t.tender.externalPaymentDeviceId ?? null,
              }))
            : null;
        const splitLegs = lastSplitReceiptLegsRef.current ?? persistedLegs;
        lastSplitReceiptLegsRef.current = null;
        if (splitTender.active) {
          splitTender.reset(true);
        }
        const summary = splitLegs ? summarizeTenderLegs(splitLegs) : null;
        void printInvoicePaymentReceipt(
          {
            invoiceNumber: `CHG-${row?.id ?? command.input.allocations[0]?.chargeId ?? ""}`,
            customerName: row?.payeeName ?? null,
            amountPaid: summary ? summary.grandTotal : command.input.amount,
            paymentMethod: summary?.isSplit ? "MIXED" : command.input.tender.method,
            reference: summary
              ? (summary.cardReferences.join("، ") || null)
              : (command.input.tender.reference ?? null),
            payments: splitLegs ?? undefined,
            cashBucket: command.input.tender.cashBucket ?? null,
            shiftId: command.input.tender.shiftId ?? null,
            cashierName: me.data?.name ?? null,
          },
          targetWin ? { into: targetWin } : undefined,
        );
      } else if (
        command.action === "refund" ||
        command.action === "refundExcess" ||
        command.action === "refundCourierExcess"
      ) {
        void printOverageRefundReceipt(
          {
            sourceRef: `CHG-${row?.id ?? ("id" in command.input && command.input.id ? command.input.id : "")}`,
            beneficiaryName: row?.payeeName ?? null,
            beneficiaryRole: command.action === "refundCourierExcess" ? "CARRIER" : "CUSTOMER",
            amount: command.input.amount,
            paymentMethod: "tender" in command.input ? command.input.tender.method : method,
            cashierName: me.data?.name ?? null,
            notes: command.input.reason,
          },
          targetWin ? { into: targetWin } : undefined,
        );
      } else if (command.action === "settlePayee") {
        void printDrawerExpenseReceipt(
          {
            expenseNumber: `CHG-PAY-${command.input.id}`,
            categoryName: row ? fulfillmentChargeCategoryLabel[row.category] : "رسوم تنفيذ",
            payeeName: row?.payeeName ?? null,
            amount: command.input.amount,
            paymentMethod: command.input.tender.method,
            shiftId: command.input.tender.shiftId ?? null,
            cashierName: me.data?.name ?? null,
            description: row?.description ?? null,
          },
          targetWin ? { into: targetWin } : undefined,
        );
      } else if (command.action === "remitCourier") {
        void printInvoicePaymentReceipt(
          {
            invoiceNumber: `CHG-REM-${command.input.id}`,
            customerName: row?.payeeName ?? null,
            amountPaid: command.input.amount,
            paymentMethod: command.input.tender.method,
            reference: command.input.tender.reference ?? "توريد عهدة ناقل",
            cashierName: me.data?.name ?? null,
          },
          targetWin ? { into: targetWin } : undefined,
        );
      } else {
        try { targetWin?.close(); } catch { /* noop */ }
      }
      localStorage.removeItem(`${scope}:pending`);
      setPending(null);
      setProof(null);
      setPaymentAmount("");
      setNotice("تم تثبيت الإجراء وإعادة قراءة الأرصدة");
      await refresh();
    } catch (e) {
      try { targetWin?.close(); } catch { /* noop */ }
      setError(
        e instanceof Error
          ? e.message
          : "تعذر إتمام الإجراء؛ أعد المحاولة بالطلب المحفوظ",
      );
    } finally {
      setBusy(false);
    }
  }
  async function submitCreate() {
    if (pending) return;
    if (!branchId) {
      setError("اختر الفرع قبل تسجيل الأجر");
      return;
    }
    const cost = category === "SERVICE" ? "0" : externalCost || "0";
    await execute({
      action: "create",
      input: {
        branchId,
        clientRequestId: uuid(),
        requestId: request ? Number(request) : null,
        customerId:
          category === "SHOP_EXPENSE"
            ? null
            : customer
              ? Number(customer)
              : null,
        category,
        description,
        amount: category === "SHOP_EXPENSE" ? "0" : amount || "0",
        externalCost: cost,
        payeeSupplierId:
          payeeKind === "SUPPLIER" && payeeId ? Number(payeeId) : null,
        payeePartyId: payeeKind === "PARTY" && payeeId ? Number(payeeId) : null,
        payeeUserId: payeeKind === "USER" && payeeId ? Number(payeeId) : null,
        payeeName: payeeKind === "NAMED" ? payeeName : null,
        payeePhone: payeeKind === "NAMED" ? payeePhone : null,
      },
    });
  }
  async function submitAction() {
    if (!row || pending) return;
    if (!branchId || branchId !== row.branchId) {
      setError("اختر فرع المطالبة قبل الإجراء");
      return;
    }
    if (action === "complete" && !completionEvidenceValid(completionEvidence)) {
      setError("أدخل دليلاً واضحاً على إنجاز الخدمة (5 أحرف على الأقل)");
      return;
    }
    if (action === "cancel" && reason.trim().length < 5) {
      setError("أدخل سبباً واضحاً لإلغاء مستند الأجر (5 أحرف على الأقل)");
      return;
    }
    if (
      !(await confirm({
        title: action === "cancel" ? "إلغاء مستند الأجر" : "تثبيت إجراء الأجر",
        description: `${row.description} — ${
          action === "approve"
            ? "اعتماد المطالبة والاستحقاق"
            : action === "complete"
              ? `إثبات إنجاز الخدمة: ${completionEvidence.trim()}`
              : action === "cancel"
                ? `إلغاء المستند: ${reason.trim()}`
                : fmt(paymentAmount || "0") + " د.ع"
        }`,
        variant:
          action === "refund" || action === "cancel" ? "danger" : "warning",
      }))
    )
      return;
    const identity = {
      id: row.id,
      expectedVersion: row.version,
      clientRequestId: uuid(),
    };
    const tender = {
      method,
      cashBucket: method === "CASH" ? bucket : null,
      shiftId: shift ? Number(shift) : null,
      reference: reference || null,
      externalPaymentAttemptId: proof?.attemptId,
      externalPaymentDeviceId: persistentKey("fulfillment-charge-device"),
    };
    if (action === "approve") await execute({ action, input: identity });
    if (action === "complete")
      await execute(
        buildChargeCompletionCommand({
          ...identity,
          evidence: completionEvidence,
        }),
      );
    if (action === "cancel")
      await execute({
        action,
        input: { ...identity, reason: reason.trim() },
      });
    if (action === "collect" && splitTender.active) {
      const splitDue = round2(moneyInput(detail.data?.remainingAmount ?? paymentAmount)).toFixed(2);
      const splitRes = splitTender.appliedPayments(splitDue);
      if (!splitRes || !D(splitRes.appliedAmount).gt(0)) {
        setError(splitTender.problem(splitDue) ?? "أكمل تأكيد الدفعات المقسّمة أولاً");
        return;
      }
      if (splitRes.legs.some((l) => l.method === "CASH") && bucket === "DRAWER" && !shift) {
        setError("اختر ورديتك المفتوحة لدفعة النقد");
        return;
      }
      if (splitRes.legs.length > 1) {
        const totalTenderedD = round2(
          splitRes.legs.reduce((sum, l) => sum.plus(D(l.amount)), D(0)),
        );
        const remChargeD = round2(
          moneyInput(detail.data?.remainingAmount ?? "0"),
        );
        const allocTotalStr = (
          totalTenderedD.lte(remChargeD) ? totalTenderedD : remChargeD
        ).toFixed(2);
        const mappedTenders = splitRes.legs.map((leg) => ({
          amount: leg.amount,
          tender: {
            method: leg.method,
            cashBucket: leg.method === "CASH" ? bucket : null,
            shiftId: leg.method === "CASH" && shift ? Number(shift) : null,
            reference: leg.reference ?? null,
            externalPaymentAttemptId: leg.externalPaymentAttemptId,
            externalPaymentDeviceId:
              leg.externalPaymentDeviceId ??
              persistentKey("fulfillment-charge-device"),
          },
        }));
        lastSplitReceiptLegsRef.current = splitRes.legs;
        await execute({
          action,
          input: {
            branchId,
            clientRequestId: identity.clientRequestId,
            allocations: [
              {
                chargeId: row.id,
                expectedVersion: row.version,
                amount: allocTotalStr,
              },
            ],
            amount: totalTenderedD.toFixed(2),
            tender: mappedTenders[0]!.tender,
            tenders: mappedTenders,
          },
        });
        return;
      }
      const single = splitRes.singleLeg!;
      lastSplitReceiptLegsRef.current = [single];
      await execute({
        action,
        input: {
          branchId,
          clientRequestId: identity.clientRequestId,
          allocations: [
            {
              chargeId: row.id,
              expectedVersion: row.version,
              amount: D(single.amount).lte(moneyInput(detail.data?.remainingAmount))
                ? single.amount
                : (detail.data?.remainingAmount ?? "0"),
            },
          ],
          amount: single.amount,
          tender: {
            method: single.method,
            cashBucket: single.method === "CASH" ? bucket : null,
            shiftId: single.method === "CASH" && shift ? Number(shift) : null,
            reference: single.reference ?? null,
            externalPaymentAttemptId: single.externalPaymentAttemptId,
            externalPaymentDeviceId:
              single.externalPaymentDeviceId ?? persistentKey("fulfillment-charge-device"),
          },
        },
      });
      return;
    }
    if (action === "collect")
      await execute({
        action,
        input: {
          branchId,
          clientRequestId: identity.clientRequestId,
          allocations: [
            {
              chargeId: row.id,
              expectedVersion: row.version,
              amount: moneyInput(paymentAmount).lte(
                moneyInput(detail.data?.remainingAmount),
              )
                ? paymentAmount
                : (detail.data?.remainingAmount ?? "0"),
            },
          ],
          amount: paymentAmount,
          tender,
        },
      });
    if (action === "settlePayee")
      await execute({
        action,
        input: { ...identity, amount: paymentAmount, tender },
      });
    if (action === "refund")
      await execute({
        action,
        input: {
          ...identity,
          amount: paymentAmount,
          originalPaymentId: Number(originalPayment),
          reason,
          reference: reference || null,
        },
      });
    if (action === "refundExcess")
      await execute({
        action,
        input: {
          ...identity,
          amount: paymentAmount,
          originalReceiptId: Number(originalPayment),
          reason,
          reference: reference || null,
        },
      });
    if (action === "refundCourierExcess") {
      const original = detail.data?.excessCollections.find(
        (p) => p.id === Number(originalPayment),
      );
      if (!original) {
        setError("اختر قيد القبض الزائد الأصلي");
        return;
      }
      await execute({
        action,
        input: {
          ...identity,
          amount: paymentAmount,
          originalExcessEntryId: original.id,
          consignmentId: original.consignmentId,
          reason,
          tender,
        },
      });
    }
    if (action === "recordCourierCollection")
      await execute({
        action,
        input: {
          branchId,
          clientRequestId: identity.clientRequestId,
          allocations: [
            {
              chargeId: row.id,
              expectedVersion: row.version,
              amount: paymentAmount,
            },
          ],
          partyId: Number(party),
          consignmentId: Number(consignment),
        },
      });
    if (action === "remitCourier")
      await execute({
        action,
        input: {
          ...identity,
          amount: paymentAmount,
          originalPaymentId: Number(originalPayment),
          tender,
        },
      });
  }
  async function verifyProof() {
    if (!branchId) {
      setError("اختر الفرع قبل إثبات الدفع");
      return;
    }
    try {
      setError("");
      const deviceId = persistentKey("fulfillment-charge-device");
      const attempt = await initiate.mutateAsync({
        branchId,
        method: method as "CARD" | "TRANSFER" | "WALLET",
        amount: paymentAmount,
        reference,
        requestId: persistentKey(
          `${scope}:proof:${selected}:${method}:${paymentAmount}:${reference}`,
        ),
        deviceId,
      });
      const result = await confirmProof.mutateAsync({
        branchId,
        attemptId: attempt.attemptId,
        deviceId,
      });
      if (result.state !== "CONFIRMED")
        throw new Error("لم يؤكد المزوّد عملية القبض بعد");
      setProof({
        attemptId: attempt.attemptId,
        amount: paymentAmount,
        method,
        reference,
      });
    } catch (e) {
      setError(e instanceof Error ? e.message : "تعذر تأكيد الدفع");
    }
  }
  const columns = useMemo<ColumnDef<Row>[]>(() => {
    const result: ColumnDef<Row>[] = [
      { accessorKey: "id", header: "الرقم" },
      { accessorKey: "description", header: "البيان" },
      { accessorKey: "customerName", header: "العميل" },
      {
        id: "category",
        header: "التصنيف",
        cell: ({ row }) =>
          fulfillmentChargeCategoryLabel[row.original.category],
      },
      {
        id: "status",
        header: "الحالة",
        cell: ({ row }) => chargeStatusDisplayLabel(row.original),
      },
      {
        accessorKey: "amount",
        header: "أجر العميل",
        cell: ({ row }) => fmt(row.original.amount),
      },
      {
        accessorKey: "remainingAmount",
        header: "المتبقي",
        cell: ({ row }) => fmt(row.original.remainingAmount),
      },
      {
        id: "payeeRemaining",
        accessorKey: "payeeRemaining",
        header: "مستحق الجهة",
        cell: ({ row }) =>
          row.original.payeeRemaining == null
            ? ""
            : fmt(row.original.payeeRemaining),
      },
      {
        id: "open",
        header: "التفاصيل",
        cell: ({ row }) => (
          <Button
            size="sm"
            variant="outline"
            onClick={() => {
              setSelected(row.original.id);
              setAction(
                defaultChargeWorkspaceAction(
                  row.original,
                  can("complete"),
                ),
              );
              setPaymentAmount(row.original.remainingAmount);
              setOriginalPayment("");
              setProof(null);
              setCompletionEvidence("");
            }}
          >
            عرض وتنفيذ
          </Button>
        ),
      },
    ];
    return list.data?.costVisible
      ? result
      : result.filter((c) => c.id !== "payeeRemaining");
  }, [list.data?.costVisible]);
  const paymentColumns: ColumnDef<
    NonNullable<typeof detail.data>["payments"][number]
  >[] = [
    {
      id: "kind",
      header: "الحركة",
      cell: ({ row }) => paymentKindLabel[row.original.payment.kind],
    },
    {
      id: "amount",
      header: "المبلغ",
      cell: ({ row }) => fmt(row.original.payment.amount),
    },
    {
      id: "receipt",
      header: "الإيصال",
      cell: ({ row }) =>
        row.original.receipt ? (
          <a
            className="underline"
            href={`/vouchers/${row.original.receipt.id}`}
          >
            {row.original.receipt.id}
          </a>
        ) : (
          "بعهدة الناقل"
        ),
    },
    {
      id: "method",
      header: "الوسيلة / المصدر",
      cell: ({ row }) =>
        row.original.receipt
          ? `${paymentMethodCompact(row.original.receipt.paymentMethod)} / ${row.original.receipt.cashBucket === "DRAWER" ? "الدرج" : row.original.receipt.cashBucket === "TREASURY" ? "الخزينة" : "غير نقدي"}`
          : `جهة ${row.original.payment.partyId}`,
    },
  ];
  const disabled = busy || !!pending;
  const opts = lookup.data;
  const externalProofValid =
    proof?.amount === paymentAmount &&
    proof.method === method &&
    proof.reference === reference;
  return (
    <section dir="rtl" className="space-y-3">
      <div className="flex flex-wrap items-end gap-2">
        {!embedded && (
          <Field label="الفرع">
            <AppSelect
              aria-label="الفرع"
              value={String(branchId ?? "")}
              onValueChange={(value) => {
                onBranchChange(value);
              }}
              disabled={busy}
            >
              <option value="">اختر الفرع</option>
              {(branches.data ?? []).map((b) => (
                <option key={b.id} value={String(b.id)}>
                  {b.name}
                </option>
              ))}
            </AppSelect>
          </Field>
        )}
        <Button
          variant="outline"
          disabled={!branchId || disabled || !can("create")}
          onClick={() => setShowCreate((v) => !v)}
        >
          أجر أو مبلغ إضافي جديد
        </Button>
        <Button
          variant="outline"
          disabled={busy}
          onClick={() => void refresh()}
        >
          تحديث الأرصدة
        </Button>
      </div>
      {error && (
        <div
          role="alert"
          className="rounded border border-destructive p-3 text-sm text-destructive whitespace-pre-wrap"
        >
          {error}
        </div>
      )}
      {notice && (
        <p role="status" className="text-sm">
          {notice}
        </p>
      )}
      {pending && (
        <div className="space-y-2 rounded border p-3 text-sm">
          <p>
            يوجد طلب محفوظ لم تصل نتيجته المؤكدة. أعد نفس الطلب لاسترجاع النتيجة
            دون قبض أو صرف مكرر.
          </p>
          <SubmitButton
            type="button"
            pending={busy}
            onClick={() => void execute(pending)}
          >
            إعادة الطلب المحفوظ
          </SubmitButton>
          <Button
            variant="outline"
            disabled={busy}
            onClick={async () => {
              if (
                await confirm({
                  title: "إغلاق الطلب المحفوظ",
                  description:
                    "راجع المستند والإيصالات أولاً. إغلاق الطلب لا يلغي أي إجراء التزم في الخادم.",
                  variant: "warning",
                })
              ) {
                localStorage.removeItem(`${scope}:pending`);
                setPending(null);
                await refresh();
              }
            }}
          >
            راجعت النتيجة؛ إغلاق الطلب المحفوظ
          </Button>
        </div>
      )}
      {showCreate && (
        <form
          className="space-y-3 rounded border p-3"
          onSubmit={(e) => {
            e.preventDefault();
            void submitCreate();
          }}
        >
          <p className="font-medium">
            مستند أجور مستقل — لا ينشئ فاتورة أو حركة مخزون
          </p>
          <UnifiedSearchInput
            value={lookupSearch}
            onChange={setLookupSearch}
            aria-label="بحث عن عميل أو طلب أو مستفيد"
            placeholder="بحث عن عميل أو طلب أو مستفيد"
          />
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
            <Field label="التصنيف">
              <AppSelect
                aria-label="التصنيف"
                value={category}
                onValueChange={(v) =>
                  setCategory(v as FulfillmentChargeCategory)
                }
                disabled={disabled}
              >
                {FULFILLMENT_CHARGE_CATEGORIES.map((v) => (
                  <option key={v} value={v}>
                    {fulfillmentChargeCategoryLabel[v]}
                  </option>
                ))}
              </AppSelect>
            </Field>
            <Field label="طلب التوصيل">
              <AppSelect
                searchable
                aria-label="طلب التوصيل"
                value={request}
                onSearchChange={setLookupSearch}
                onValueChange={(v) => {
                  setRequest(v);
                  const r = opts?.requests.find((r) => r.id === Number(v));
                  if (r?.customerId) setCustomer(String(r.customerId));
                }}
                disabled={disabled}
              >
                <option value="">مستند مستقل</option>
                {linkedRequest.data &&
                  !opts?.requests.some(
                    (r) => r.id === linkedRequest.data.request.id,
                  ) && (
                    <option value={String(linkedRequest.data.request.id)}>
                      {linkedRequest.data.request.requestNumber} —{" "}
                      {linkedRequest.data.request.recipientName}
                    </option>
                  )}
                {opts?.requests.map((r) => (
                  <option key={r.id} value={String(r.id)}>
                    {r.name} — {r.recipientName}
                  </option>
                ))}
              </AppSelect>
            </Field>
            {category !== "SHOP_EXPENSE" && (
              <Field label="العميل">
                <AppSelect
                  searchable
                  aria-label="العميل"
                  value={customer}
                  onSearchChange={setLookupSearch}
                  onValueChange={setCustomer}
                  disabled={disabled}
                >
                  <option value="">اختر عميلاً معروفاً</option>
                  {opts?.customers.map((c) => (
                    <option key={c.id} value={String(c.id)}>
                      {c.name} — {c.phone}
                    </option>
                  ))}
                </AppSelect>
              </Field>
            )}
            <Field label="بيان الأجر">
              <Input
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                required
                maxLength={2000}
                disabled={disabled}
              />
            </Field>
            {category !== "SHOP_EXPENSE" && (
              <Field label="المطلوب من العميل">
                <MoneyInput
                  value={amount}
                  onChange={setAmount}
                  required
                  disabled={disabled}
                />
              </Field>
            )}
            {category !== "SERVICE" && (
              <>
                <Field label="تكلفة أو استحقاق الجهة">
                  <MoneyInput
                    value={externalCost}
                    onChange={setExternalCost}
                    required
                    disabled={disabled}
                  />
                </Field>
                <Field label="نوع المستفيد">
                  <AppSelect
                    aria-label="نوع المستفيد"
                    value={payeeKind}
                    onValueChange={(v) => {
                      setPayeeKind(v);
                      setPayeeId("");
                    }}
                    disabled={disabled}
                  >
                    <option value="SUPPLIER">مورد</option>
                    <option value="PARTY">جهة توصيل</option>
                    <option value="USER">موظف</option>
                    <option value="NAMED">جهة خارجية مسماة</option>
                  </AppSelect>
                </Field>
                {payeeKind === "NAMED" ? (
                  <>
                    <Field label="اسم المستفيد">
                      <Input
                        value={payeeName}
                        onChange={(e) => setPayeeName(e.target.value)}
                        required
                        disabled={disabled}
                      />
                    </Field>
                    <Field label="هاتف المستفيد">
                      <IntlPhoneInput
                        value={payeePhone}
                        onChange={setPayeePhone}
                        disabled={disabled}
                      />
                    </Field>
                  </>
                ) : (
                  <Field label="المستفيد">
                    <AppSelect
                      searchable
                      aria-label="المستفيد"
                      value={payeeId}
                      onSearchChange={setLookupSearch}
                      onValueChange={setPayeeId}
                      disabled={disabled}
                    >
                      <option value="">اختر المستفيد</option>
                      {(payeeKind === "SUPPLIER"
                        ? opts?.suppliers
                        : payeeKind === "PARTY"
                          ? opts?.parties
                          : opts?.users
                      )?.map((p) => (
                        <option key={p.id} value={String(p.id)}>
                          {p.name}
                        </option>
                      ))}
                    </AppSelect>
                  </Field>
                )}
              </>
            )}
          </div>
          <p className="text-xs text-muted-foreground">
            التحصيل بالنيابة: أجر العميل يساوي استحقاق الجهة. مصروف المكتبة لا
            ينشئ مطالبة على العميل. كل تكلفة جهة تحتاج اعتماد مسؤول مستقل.
          </p>
          <SubmitButton pending={busy} disabled={disabled || !can("create")}>
            حفظ المسودة
          </SubmitButton>
        </form>
      )}
      <DataTable
        data={list.data?.rows ?? []}
        columns={columns}
        loading={list.isLoading}
        errorState={{
          isError: list.isError,
          message: list.error?.message,
          onRetry: () => void list.refetch(),
        }}
        serverPagination={{
          page,
          onPageChange: setPage,
          pageSize: 25,
          total: list.data?.total,
          isFetching: list.isFetching,
        }}
        serverSearch={{ value: search, onChange: setSearch }}
        viewKey="fulfillment-charges"
      />
      {row && (
        <div className="space-y-3 rounded border p-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="font-medium">
              أجر {row.id}: {row.description} —{" "}
              {chargeStatusDisplayLabel(row)}
            </p>
            {chargeCancelAvailable(row) &&
              can("cancel", row.status === "APPROVED") && (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={disabled}
                  onClick={() => {
                    setAction("cancel");
                    setOriginalPayment("");
                    setProof(null);
                    setCompletionEvidence("");
                  }}
                >
                  إلغاء المستند
                </Button>
              )}
          </div>
          <div className="grid grid-cols-1 gap-2 text-sm sm:grid-cols-2 lg:grid-cols-4">
            <p>أجر العميل: {fmt(row.amount)}</p>
            <p>
              المقبوض: {fmt(row.paidAmount)} / المردود:{" "}
              {fmt(row.refundedAmount)}
            </p>
            <p>المتبقي: {fmt(detail.data?.remainingAmount ?? "0")}</p>
            {row.externalCost != null &&
              detail.data?.payeeRemaining != null && (
                <p>
                  تكلفة الجهة: {fmt(row.externalCost)} / المستحق:{" "}
                  {fmt(detail.data.payeeRemaining)}
                </p>
              )}
          </div>
          <p className="text-xs text-muted-foreground">
            العميل: {detail.data?.customer?.name ?? "مصروف المكتبة"} / الطلب:{" "}
            {detail.data?.request?.requestNumber ?? "مستقل"} / المستفيد:{" "}
            {row.payeeName ??
              (row.payeeSupplierId
                ? `مورد ${row.payeeSupplierId}`
                : row.payeePartyId
                  ? `جهة توصيل ${row.payeePartyId}`
                  : row.payeeUserId
                    ? `موظف ${row.payeeUserId}`
                    : "لا يوجد")}
          </p>
          <DataTable
            data={detail.data?.payments ?? []}
            columns={paymentColumns}
            pageSize={10}
            bounded={false}
            viewKey="fulfillment-charge-payments"
          />
          {row.status === "CANCELLED" ? (
            <div className="rounded border p-3 text-sm text-muted-foreground">
              هذا المستند ملغى ولا يقبل إجراءات تحصيل أو صرف.
              {row.reason ? ` السبب: ${row.reason}` : ""}
            </div>
          ) : (
            <form
              className="space-y-3 border-t pt-3"
              onSubmit={(e) => {
                e.preventDefault();
                void submitAction();
              }}
            >
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
                <Field label="الإجراء">
                  <AppSelect
                    aria-label="الإجراء"
                    value={action}
                    onValueChange={(v) => {
                      setAction(v as Exclude<Action, "create">);
                      setOriginalPayment("");
                      setProof(null);
                      setCompletionEvidence("");
                      if (["remitCourier", "refundCourierExcess"].includes(v))
                        setMethod("CASH");
                    }}
                    disabled={disabled}
                  >
                    {row.status === "DRAFT" && (
                      <>
                        <option value="approve">
                          اعتماد المطالبة واستحقاق الجهة
                        </option>
                        <option value="cancel">إلغاء المسودة</option>
                      </>
                    )}
                    {chargeCompletionAvailable(row) && (
                      <option value="complete">إثبات إنجاز الخدمة</option>
                    )}
                    {row.status === "APPROVED" &&
                      chargeCancelAvailable(row) &&
                      can("cancel", true) && (
                        <option value="cancel">
                          إلغاء الأجر غير المسدد وعكس قيده
                        </option>
                      )}
                    {row.status !== "DRAFT" && (
                      <>
                        <option value="collect">قبض من العميل</option>
                        <option value="refund">
                          رد إلى العميل من تخصيصه الأصلي
                        </option>
                        <option value="refundExcess">رد أمانة فائض القبض</option>
                        <option value="refundCourierExcess">
                          رد أمانة قبض زائد لدى الناقل
                        </option>
                        {detail.data?.costVisible &&
                          (row.category !== "OUTSOURCED" ||
                            row.status === "COMPLETED" ||
                            !!row.legacyPostedAt) && (
                            <option value="settlePayee">
                              سداد الجهة المستفيدة
                            </option>
                          )}
                        <option value="recordCourierCollection">
                          إثبات قبض بعهدة الناقل
                        </option>
                        <option value="remitCourier">توريد عهدة الناقل</option>
                      </>
                    )}
                  </AppSelect>
                </Field>
                {!["approve", "complete", "cancel"].includes(action) && (
                  <Field label="المبلغ الفعلي">
                    <MoneyInput
                      value={action === "collect" && splitTender.active ? splitTender.tendered : paymentAmount}
                      onChange={(v) => {
                        setPaymentAmount(v);
                        setProof(null);
                      }}
                      required
                      disabled={disabled || (action === "collect" && splitTender.active)}
                    />
                  </Field>
                )}
                {action === "cancel" && (
                  <Field label="سبب إلغاء المستند">
                    <Textarea
                      value={reason}
                      onChange={(e) => setReason(e.target.value)}
                      required
                      minLength={5}
                      maxLength={2000}
                      rows={3}
                      placeholder="اذكر سبب الإلغاء بوضوح (5 أحرف على الأقل)"
                      disabled={disabled}
                    />
                  </Field>
                )}
              {action === "collect" && (
                <div className="flex flex-wrap items-center gap-2 pt-1">
                  <SplitTenderButton
                    draft={splitTender}
                    due={round2(moneyInput(detail.data?.remainingAmount ?? paymentAmount)).toFixed(2)}
                    disabled={disabled || !moneyInput(detail.data?.remainingAmount ?? paymentAmount).gt(0)}
                  />
                  {splitTender.active && (
                    <span className="text-xs font-bold text-primary">
                      {summarizeTenderLegs(splitTender.parts).compactSummaryAr}
                    </span>
                  )}
                </div>
              )}
              {action === "complete" && (
                <Field label="دليل إنجاز الخدمة">
                  <Textarea
                    value={completionEvidence}
                    onChange={(e) => setCompletionEvidence(e.target.value)}
                    required
                    minLength={5}
                    maxLength={2000}
                    rows={3}
                    placeholder="مثال: تم تسليم التجهيز للعميل أو إرفاق إثبات إنجاز الجهة الخارجية"
                    disabled={disabled}
                  />
                </Field>
              )}
              {["refund", "remitCourier"].includes(action) && (
                <Field label="تخصيص القبض الأصلي">
                  <AppSelect
                    aria-label="تخصيص القبض الأصلي"
                    value={originalPayment}
                    onValueChange={setOriginalPayment}
                    disabled={disabled}
                  >
                    <option value="">اختر حركة القبض</option>
                    {detail.data?.payments
                      .filter((p) =>
                        action === "refund"
                          ? ["COLLECTION", "COURIER_REMITTANCE"].includes(
                              p.payment.kind,
                            ) &&
                            p.receipt?.status === "COMPLETED" &&
                            p.receipt.approvalStatus === "APPROVED" &&
                            p.receipt.direction === "IN" &&
                            p.receipt.branchId === row.branchId
                          : p.payment.kind === "COURIER_COLLECTION",
                      )
                      .map((p) => (
                        <option key={p.payment.id} value={String(p.payment.id)}>
                          {paymentKindLabel[p.payment.kind] ?? "حركة"}{" "}
                          {p.payment.id}
                          {p.receipt ? ` — إيصال ${p.receipt.id}` : ""} —{" "}
                          {fmt(p.payment.amount)} —{" "}
                          {p.receipt
                            ? paymentMethodCompact(p.receipt.paymentMethod)
                            : "بعهدة الناقل"}
                        </option>
                      ))}
                  </AppSelect>
                </Field>
              )}
              {action === "refundExcess" && (
                <Field label="إيصال فائض القبض">
                  <AppSelect
                    aria-label="إيصال فائض القبض"
                    value={originalPayment}
                    onValueChange={setOriginalPayment}
                    disabled={disabled}
                  >
                    <option value="">اختر الإيصال الأصلي</option>
                    {detail.data?.payments
                      .filter(
                        (p) => p.payment.kind === "COLLECTION" && p.receipt,
                      )
                      .map((p) => (
                        <option
                          key={p.payment.id}
                          value={String(p.receipt!.id)}
                        >
                          إيصال {p.receipt!.id} — الفعلي{" "}
                          {fmt(p.receipt!.amount)}
                        </option>
                      ))}
                  </AppSelect>
                </Field>
              )}
              {action === "refundCourierExcess" && (
                <Field label="إثبات القبض الزائد الأصلي">
                  <AppSelect
                    aria-label="إثبات القبض الزائد الأصلي"
                    value={originalPayment}
                    onValueChange={setOriginalPayment}
                    disabled={disabled}
                  >
                    <option value="">اختر القبض الموثق</option>
                    {detail.data?.excessCollections.map((p) => (
                      <option key={p.id} value={String(p.id)}>
                        إرسالية {p.consignmentId} —{" "}
                        {new Date(p.createdAt).toLocaleDateString(
                          "ar-IQ-u-nu-latn",
                        )}{" "}
                        — المتاح للرد {fmt(p.remainingAmount)} من{" "}
                        {fmt(p.amount)}
                      </option>
                    ))}
                  </AppSelect>
                </Field>
              )}
              {["refund", "refundExcess", "refundCourierExcess"].includes(
                action,
              ) && (
                <Field label="سبب الرد">
                  <Input
                    value={reason}
                    onChange={(e) => setReason(e.target.value)}
                    required
                    minLength={5}
                    disabled={disabled}
                  />
                </Field>
              )}
              {action === "recordCourierCollection" && (
                <>
                  <Field label="الناقل">
                    <AppSelect
                      searchable
                      aria-label="الناقل"
                      value={party}
                      onValueChange={setParty}
                      disabled={disabled}
                    >
                      <option value="">اختر جهة التوصيل</option>
                      {opts?.parties.map((p) => (
                        <option key={p.id} value={String(p.id)}>
                          {p.name}
                        </option>
                      ))}
                    </AppSelect>
                  </Field>
                  <Field label="الإرسالية المرتبطة بالطلب">
                    <AppSelect
                      aria-label="الإرسالية المرتبطة بالطلب"
                      value={consignment}
                      onValueChange={setConsignment}
                      disabled={disabled}
                    >
                      <option value="">اختر الإرسالية</option>
                      {detail.data?.consignmentIds.map((id) => (
                        <option key={id} value={String(id)}>
                          إرسالية {id}
                        </option>
                      ))}
                    </AppSelect>
                  </Field>
                </>
              )}
              {[
                "collect",
                "settlePayee",
                "remitCourier",
                "refundCourierExcess",
              ].includes(action) && (
                <>
                  <Field label="الوسيلة الفعلية">
                    <AppSelect
                      aria-label="الوسيلة الفعلية"
                      value={method}
                      onValueChange={(v) => {
                        setMethod(v as typeof method);
                        setProof(null);
                      }}
                      disabled={disabled || (action === "collect" && splitTender.active)}
                    >
                      {(["remitCourier", "refundCourierExcess"].includes(action)
                        ? ["CASH"]
                        : action === "collect"
                          ? POS_ENABLED_PAYMENT_METHODS
                          : ["CASH", "CARD", "TRANSFER", "WALLET"]
                      ).map((v) => (
                        <option key={v} value={v}>
                          {paymentMethodCompact(v)}
                        </option>
                      ))}
                    </AppSelect>
                  </Field>
                  {((action === "collect" && splitTender.active && splitTender.hasCash) ||
                    (!(action === "collect" && splitTender.active) && method === "CASH")) && (
                    <>
                      <Field label="مصدر أو وجهة النقد">
                        <AppSelect
                          aria-label="مصدر أو وجهة النقد"
                          value={bucket}
                          onValueChange={(v) => setBucket(v as typeof bucket)}
                          disabled={disabled}
                        >
                          <option value="DRAWER">درج ورديتي</option>
                          {canUseTreasuryBucket && (
                            <option value="TREASURY">
                              الخزينة — صلاحية إدارية
                            </option>
                          )}
                        </AppSelect>
                      </Field>
                      {bucket === "DRAWER" && (
                        <Field label="الوردية المفتوحة">
                          <AppSelect
                            aria-label="الوردية المفتوحة"
                            value={shift}
                            onValueChange={setShift}
                            disabled={disabled}
                          >
                            <option value="">اختر ورديتك</option>
                            {opts?.shifts.map((s) => (
                              <option key={s.id} value={String(s.id)}>
                                وردية {s.id} — {s.shiftType}
                              </option>
                            ))}
                          </AppSelect>
                        </Field>
                      )}
                    </>
                  )}
                </>
              )}
              {(["refund", "refundExcess"].includes(action) ||
                (!(action === "collect" && splitTender.active) && method !== "CASH")) && (
                <Field
                  label={
                    action === "refund"
                      ? "مرجع رد المزوّد (لغير النقد)"
                      : "مرجع الدفع غير النقدي"
                  }
                >
                  <Input
                    value={reference}
                    onChange={(e) => {
                      setReference(e.target.value);
                      setProof(null);
                    }}
                    disabled={disabled}
                  />
                </Field>
              )}
            </div>
            {action === "collect" && !splitTender.active && method !== "CASH" && (
              <div className="space-y-2">
                <Button
                  type="button"
                  variant="outline"
                  disabled={
                    disabled ||
                    !paymentAmount ||
                    !reference ||
                    initiate.isPending ||
                    confirmProof.isPending
                  }
                  onClick={() => void verifyProof()}
                >
                  تأكيد نجاح الدفع لدى المزوّد
                </Button>
                {externalProofValid && (
                  <p className="text-sm">
                    إثبات مقبوض مؤكد {proof?.attemptId} — {fmt(paymentAmount)}.
                    حفظ القبض يخصص الإثبات مرة واحدة.
                  </p>
                )}
              </div>
            )}
            {action === "refundCourierExcess" && (
              <p className="text-sm">
                رد الأمانة يخرج من النقد المتاح في المصدر المختار. قبض الناقل
                يبقى عهدة عليه حتى يورّده كاملاً، ولا تتغير ذمة العميل.
              </p>
            )}
            {action === "complete" && !can("complete") && (
              <p className="text-sm text-muted-foreground">
                إثبات إنجاز الخدمة يحتاج صلاحية مدير مخوّل.
              </p>
            )}
            {action === "complete" &&
              !completionEvidenceValid(completionEvidence) && (
                <p className="text-sm text-muted-foreground">
                  اكتب دليلاً تشغيلياً واضحاً من 5 أحرف على الأقل لتفعيل
                  الإجراء.
                </p>
              )}
            <p className="text-xs text-muted-foreground">
              إثبات الإنجاز يحوّل إيراد الخدمة المؤجل إلى إيراد فعلي مرة واحدة.
              الرد يلغي الجزء المردود من الأجر ويخرج من وسيلة ومصدر القبض
              الأصليين. التوريد يبرئ عهدة الناقل فقط. سداد الجهة لا ينشئ مصروفاً
              ثانياً.
            </p>
            {(action === "settlePayee" ||
              (action === "approve" && row.category !== "SERVICE") ||
              (action === "cancel" &&
                row.status === "APPROVED" &&
                row.category !== "SERVICE")) &&
              !detail.data?.costVisible && (
                <p className="text-sm text-muted-foreground">
                  اعتماد الكلفة وإلغاء التكلفة المعتمدة وسداد المستفيد تحتاج
                  صلاحية عرض التكلفة والربح.
                </p>
              )}
            <SubmitButton
              pending={busy}
              disabled={
                disabled ||
                !can(action, action === "cancel" && row.status === "APPROVED") ||
                (action === "complete" &&
                  !completionEvidenceValid(completionEvidence)) ||
                (action === "cancel" && reason.trim().length < 5) ||
                ((action === "settlePayee" ||
                  (action === "approve" && row.category !== "SERVICE") ||
                  (action === "cancel" &&
                    row.status === "APPROVED" &&
                    row.category !== "SERVICE")) &&
                  !detail.data?.costVisible) ||
                (action === "collect" &&
                  (splitTender.active
                    ? splitTender.problem(
                        round2(moneyInput(detail.data?.remainingAmount ?? paymentAmount)).toFixed(2),
                      ) != null
                    : method !== "CASH" && !externalProofValid))
              }
            >
              تثبيت الإجراء
            </SubmitButton>
          </form>
          )}
          {detail.error && (
            <p role="alert" className="text-destructive">
              {detail.error.message}
            </p>
          )}
        </div>
      )}
    </section>
  );
}
