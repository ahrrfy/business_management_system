import { useEffect, useRef, useState } from "react";
import { trpc } from "@/lib/trpc";
import { getDeviceCode } from "@/lib/offline/outbox";
import { notify } from "@/lib/notify";
import {
  appliedTenderPayments,
  extraForLeg,
  tenderAmount,
  tenderFingerprint,
  tenderPayments,
  tenderPaymentsWithReference,
  tenderProblem,
  tenderTotals,
  type SplitTenderChannel,
  type TenderPart,
  type TenderProof,
} from "./splitTender";
import { readTenderParts, readTenderProof, storeTender } from "./tenderStorage";

export function useSplitTender(input: {
  branchId: number | null | undefined;
  ownerId?: number;
  sessionKey: string;
  channel: SplitTenderChannel;
  station?: "SALES" | "RECEPTION" | "FULFILLMENT";
  canConfirm: boolean;
  disabled?: boolean;
  additionalFirstPaymentAmount?: string;
  additionalFirstNonCashAmount?: string;
}) {
  const [editorOpen, setEditorOpen] = useState(false);
  const [parts, setParts] = useState<TenderPart[]>([]);
  const [pendingId, setPendingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const requestEpoch = useRef(0);
  const busy = useRef(false);
  const currentInput = useRef(input);
  currentInput.current = input;
  const proofCache = useRef(new Map<string, TenderProof>());
  const scopeBranchKey = input.branchId != null && input.branchId > 0 ? String(input.branchId) : "unassigned";
  const scope = `${input.ownerId ?? 0}:${scopeBranchKey}:${input.channel}:${input.sessionKey}`;
  const draftKey = `split-tender-draft:${scope}`;
  const [readyScope, setReadyScope] = useState("");
  const legExtra = (list: readonly Pick<TenderPart, "method">[], idx: number) =>
    extraForLeg(
      list,
      idx,
      input.additionalFirstPaymentAmount ?? "0",
      input.additionalFirstNonCashAmount ?? "0",
    );
  const currentParts =
    readyScope === scope && input.branchId != null && input.branchId > 0
      ? parts.map((part, index) => ({
          ...part,
          proof:
            part.proof?.fingerprint ===
            tenderFingerprint(input.branchId!, input.channel, part, legExtra(parts, index))
              ? part.proof
              : null,
        }))
      : [];
  const cacheKey = (fingerprint: string) =>
    `split-tender-proof:${scope}:${fingerprint}`;
  const restore = (fingerprint: string): TenderProof | null => {
    return (
      proofCache.current.get(fingerprint) ??
      readTenderProof(cacheKey(fingerprint))
    );
  };
  const remember = (proof: TenderProof, epoch: number) => {
    const latest = currentInput.current;
    const latestBranchKey = latest.branchId != null && latest.branchId > 0 ? String(latest.branchId) : "unassigned";
    if (
      epoch === requestEpoch.current &&
      `${latest.ownerId ?? 0}:${latestBranchKey}:${latest.channel}:${latest.sessionKey}` ===
        scope
    )
      proofCache.current.set(proof.fingerprint, proof);
    storeTender(cacheKey(proof.fingerprint), proof);
  };
  useEffect(() => {
    requestEpoch.current += 1;
    busy.current = false;
    setPendingId(null);
    setEditorOpen(false);
    setParts(readTenderParts(draftKey));
    setReadyScope(scope);
    setError(null);
    proofCache.current.clear();
    return () => {
      requestEpoch.current += 1;
    };
  }, [scope]);
  useEffect(() => {
    if (readyScope === scope) storeTender(draftKey, parts);
  }, [parts, scope, readyScope]);
  const fingerprintFor = (
    part: TenderPart,
    index: number,
    list: readonly Pick<TenderPart, "method">[] = parts,
  ) =>
    input.branchId != null && input.branchId > 0
      ? tenderFingerprint(input.branchId, input.channel, part, legExtra(list, index))
      : "";
  const trpcAny = trpc as unknown as Record<string, any>;
  const usesFulfillmentRouter =
    (input.channel === "DELIVERY_COLLECTION" || input.station === "FULFILLMENT") &&
    Boolean(trpcAny.delivery?.fulfillment?.charges?.initiateExternalPayment);
  const usesVoucherRouter =
    input.channel === "VOUCHER" && Boolean(trpcAny.vouchers?.initiateExternalPayment);
  const router =
    input.channel === "RECEPTION" || input.station === "RECEPTION"
      ? trpc.reception
      : usesFulfillmentRouter
        ? trpcAny.delivery.fulfillment.charges
        : usesVoucherRouter
          ? trpcAny.vouchers
          : trpc.sales;
  const externalChannelArg: { channel?: "POS" | "SALES_COLLECTION" } =
    input.channel === "POS"
      ? { channel: "POS" }
      : input.channel === "RECEPTION" || usesFulfillmentRouter || usesVoucherRouter
        ? {}
        : { channel: "SALES_COLLECTION" };
  const start = router.initiateExternalPayment.useMutation();
  const finish = router.confirmExternalPayment.useMutation();
  function update(
    id: string,
    patch: Partial<Pick<TenderPart, "method" | "amount" | "reference">>,
  ) {
    if (readyScope !== scope) return;
    setError(null);
    setParts((previous) => {
      const nextList = previous.map((part) => (part.id === id ? { ...part, ...patch } : part));
      return nextList.map((next, index) => {
        if (next.id !== id) return next;
        const fingerprint = fingerprintFor(next, index, nextList);
        return {
          ...next,
          proof:
            next.method === "CASH"
              ? null
              : next.proof?.fingerprint === fingerprint
                ? next.proof
                : restore(fingerprint),
        };
      });
    });
  }
  async function confirm(id: string) {
    const part = parts.find((p) => p.id === id);
    if (
      readyScope !== scope ||
      !part ||
      part.method === "CASH" ||
      busy.current ||
      input.disabled
    )
      return;
    if (!input.canConfirm)
      return setError("تأكيد الدفع الخارجي غير مفوّض لحسابك.");
    if (
      !input.branchId ||
      !part.reference.trim() ||
      !tenderAmount(part.amount).gt(0)
    )
      return setError("حدّد الفرع ومبلغ الدفعة ومرجع العملية أولاً.");
    const activeBranchId = input.branchId;
    const fingerprint = fingerprintFor(part,parts.indexOf(part));
    const epoch = requestEpoch.current;
    const stillCurrent = () =>
      epoch === requestEpoch.current &&
      currentInput.current.branchId === input.branchId &&
      currentInput.current.ownerId === input.ownerId &&
      currentInput.current.channel === input.channel &&
      currentInput.current.sessionKey === input.sessionKey &&
      currentInput.current.additionalFirstPaymentAmount === input.additionalFirstPaymentAmount &&
      currentInput.current.additionalFirstNonCashAmount === input.additionalFirstNonCashAmount &&
      currentInput.current.canConfirm &&
      !currentInput.current.disabled;
    busy.current = true;
    setPendingId(id);
    setError(null);
    try {
      let proof =
        part.proof?.fingerprint === fingerprint
          ? part.proof
          : restore(fingerprint);
      const deviceId = proof?.deviceId ?? (await getDeviceCode());
      const requestId = proof?.requestId ?? crypto.randomUUID();
      if (!stillCurrent()) return;
      if (proof?.attemptId == null) {
        proof = {
          attemptId: null,
          requestId,
          deviceId,
          fingerprint,
          confirmed: false,
        };
        remember(proof, epoch);
        const args = {
          branchId: activeBranchId,
          method: part.method,
          amount: tenderAmount(part.amount)
            .plus(tenderAmount(legExtra(parts, parts.indexOf(part))))
            .toFixed(2),
          reference: part.reference.trim(),
          requestId,
          deviceId,
        };
        const startMutate = start.mutateAsync as (
          payload: typeof args & { channel?: "POS" | "SALES_COLLECTION" },
        ) => Promise<{ attemptId: number }>;
        const result = await startMutate({
          ...args,
          ...externalChannelArg,
        });
        proof = {
          attemptId: result.attemptId,
          requestId,
          deviceId,
          fingerprint,
          confirmed: false,
        };
        remember(proof, epoch);
      }
      if (!stillCurrent()) return;
      const attemptId = proof.attemptId;
      if (attemptId == null)
        throw new Error("تعذر استعادة محاولة الدفع؛ أعد التحقق بنفس العملية.");
      if (!proof.confirmed) {
        const finishMutate = finish.mutateAsync as (payload: {
          branchId: number;
          attemptId: number;
          deviceId: string;
          channel?: "POS" | "SALES_COLLECTION";
        }) => Promise<unknown>;
        await finishMutate({
          branchId: activeBranchId,
          attemptId,
          deviceId,
          ...externalChannelArg,
        });
        proof = { ...proof, confirmed: true };
        remember(proof, epoch);
      }
      if (!stillCurrent()) return;
      const confirmed = proof;
      setParts((previous) =>
        previous.map((p,index) =>
          p.id === id &&
          fingerprintFor(p,index) === fingerprint
            ? { ...p, proof: confirmed }
            : p,
        ),
      );
      notify.ok("تأكدت الدفعة الخارجية؛ ستُربط بالفاتورة مرة واحدة عند الحفظ.");
    } catch (cause) {
      if (epoch === requestEpoch.current)
        setError(cause instanceof Error ? cause.message : "تعذر تأكيد الدفعة.");
    } finally {
      if (epoch === requestEpoch.current) {
        busy.current = false;
        setPendingId(null);
      }
    }
  }
  function reset(committed = false) {
    if (committed)
      for (const [index,part] of Array.from(parts.entries())) {
        const fingerprint = fingerprintFor(part,index);
        proofCache.current.delete(fingerprint);
        storeTender(cacheKey(fingerprint), null);
      }
    storeTender(draftKey, null);
    requestEpoch.current += 1;
    busy.current = false;
    setPendingId(null);
    setEditorOpen(false);
    setParts([]);
    setError(null);
  }
  const checkProblem = (due: string): string | null => {
    if (input.branchId == null || input.branchId <= 0) {
      return "حدّد الفرع أولاً قبل تقسيم الدفعة.";
    }
    return tenderProblem(
      currentParts,
      due,
      input.branchId,
      input.channel,
      input.additionalFirstPaymentAmount,
      input.additionalFirstNonCashAmount,
    );
  };
  return {
    proofAmount: (part: TenderPart, index: number) =>
      tenderAmount(part.amount)
        .plus(tenderAmount(legExtra(currentParts, index)))
        .toFixed(2),
    ready: readyScope === scope,
    editorOpen: readyScope === scope && editorOpen,
    setEditorOpen,
    parts: currentParts,
    pendingId,
    error,
    active: currentParts.length > 0,
    tendered: currentParts
      .reduce((sum, p) => sum.plus(tenderAmount(p.amount)), tenderAmount("0"))
      .toFixed(2),
    hasCash: currentParts.some((p) => p.method === "CASH"),
    hasNonCash: currentParts.some((p) => p.method !== "CASH"),
    enable: (due: string) =>
      setParts([
        {
          id: crypto.randomUUID(),
          method: "CASH",
          amount: tenderAmount(due).toFixed(2),
          reference: "",
          proof: null,
        },
        {
          id: crypto.randomUUID(),
          method: "CARD",
          amount: "",
          reference: "",
          proof: null,
        },
      ]),
    add: () =>
      setParts((previous) =>
        previous.length < 10
          ? [
              ...previous,
              {
                id: crypto.randomUUID(),
                method: "CARD",
                amount: "",
                reference: "",
                proof: null,
              },
            ]
          : previous,
      ),
    remove: (id: string) =>
      setParts((previous) => previous.filter((p) => p.id !== id)),
    update,
    confirm,
    reset,
    totals: (due: string) => tenderTotals(currentParts, due),
    problem: checkProblem,
    payments: (due: string) => {
      const problem = checkProblem(due);
      if (problem) {
        setError(problem);
        return null;
      }
      return tenderPayments(currentParts);
    },
    paymentsWithReference: (due: string) => {
      const problem = checkProblem(due);
      if (problem) {
        setError(problem);
        return null;
      }
      return tenderPaymentsWithReference(currentParts);
    },
    appliedPayments: (due: string) => {
      const problem = checkProblem(due);
      if (problem) {
        setError(problem);
        return null;
      }
      return appliedTenderPayments(currentParts, due);
    },
  };
}
export type SplitTenderDraft = ReturnType<typeof useSplitTender>;
