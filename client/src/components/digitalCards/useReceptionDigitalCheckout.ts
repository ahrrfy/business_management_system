import { confirm as confirmDialog } from "@/lib/confirm";
import { useCallback, useEffect, useRef, useState } from "react";
import type { ManagerApprovalInput } from "@/components/reception/ManagerApprovalDialog";
import { D } from "@/lib/money";
import { trpc, type RouterInputs, type RouterOutputs } from "@/lib/trpc";
import { getDeviceCode } from "@/lib/offline/outbox";
import {
  financialIntentScopeKey,
  inspectRawFinancialIntentDigest,
  isDefinitiveIntentRejection,
  loadFinancialIntent,
  quarantineUnreadableFinancialIntent,
  reserveFinancialIntent,
  resolveFinancialIntent,
  type FinancialIntent,
  type FinancialIntentScope,
} from "@/lib/persistedFinancialIntent";

type Prepare = RouterInputs["digitalCards"]["sales"]["prepare"];
type Finalized = RouterOutputs["digitalCards"]["sales"]["finalize"];
export type ReceptionDigitalCommand = {
  version: 1;
  prepare: Omit<Prepare, "externalPaymentAttemptId" | "externalPaymentDeviceId" | "managerApproval"> & { paymentMethod: "CASH" | "CARD" | "CREDIT" };
  amount: string;
  tenderedAmount?: string;
  customerName: string | null;
  captureConfirmed: boolean;
  reference: string | null;
  deviceId: string | null;
};
type Active = { scope: FinancialIntentScope; envelope: FinancialIntent<ReceptionDigitalCommand>; intentId: number | null; attemptId: number | null };
type CachedReceptionScope = { active: Active | null; unreadableError: string | null };

/** Saves the exact command before confirming payment or issuing a provider code. */
export function useReceptionDigitalCheckout(input: {
  scope: FinancialIntentScope | null;
  onPrepared: (intentId: number) => void;
  onCompleted: (result: Finalized, command: ReceptionDigitalCommand) => void;
  onRefunded?: (amount: string, meta?: { releasedToReview?: boolean; intentId?: number; quarantined?: boolean }) => void;
  onNotAdmitted?: (cause?: unknown) => void;
}) {
  const callbacks = useRef(input);
  callbacks.current = input;
  const scopeKey = input.scope ? financialIntentScopeKey(input.scope) : "";
  const currentKey = useRef(scopeKey);
  currentKey.current = scopeKey;
  const active = useRef<Active | null>(null);
  const unreadableRef = useRef(false);
  const running = useRef(false);
  const scopeCacheRef = useRef(new Map<string, CachedReceptionScope>());
  const readyWaitersRef = useRef<Array<(state: { locked: boolean }) => void>>([]);

  const [loadedKey, setLoadedKey] = useState("");
  const [pendingKey, setPendingKey] = useState("");
  const [unreadable, setUnreadable] = useState(false);
  const [needsManager, setNeedsManager] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const prepare = trpc.digitalCards.sales.prepare.useMutation();
  const finalize = trpc.digitalCards.sales.finalize.useMutation();
  const cancelMut = trpc.digitalCards.sales.cancelIntent?.useMutation?.() ?? ({
    isPending: false,
    mutateAsync: async () => {
      throw new Error("خدمة إلغاء العملية الرقمية غير مهيأة");
    },
  } as unknown as ReturnType<typeof trpc.digitalCards.sales.cancelIntent.useMutation>);
  const initiate = trpc.reception.initiateExternalPayment.useMutation();
  const confirm = trpc.reception.confirmExternalPayment.useMutation();
  const utils = trpc.useUtils();

  const flushReadyWaiters = useCallback((locked: boolean) => {
    const waiters = readyWaitersRef.current.splice(0);
    for (const resolve of waiters) resolve({ locked });
  }, []);

  const clearSavedState = useCallback((key: string) => {
    scopeCacheRef.current.set(key, { active: null, unreadableError: null });
    if (currentKey.current === key) {
      active.current = null;
      unreadableRef.current = false;
      setPendingKey("");
      setUnreadable(false);
      setNeedsManager(false);
      setError(null);
    }
  }, []);

  const finish = useCallback(
    async (saved: Active) => {
      const key = financialIntentScopeKey(saved.scope);
      if (currentKey.current !== key) return;
      if (saved.intentId == null) throw new Error("استعد النيّة الأصلية قبل التثبيت");
      const command = saved.envelope.payload;
      const result = await finalize.mutateAsync({
        intentId: saved.intentId,
        clientRequestId: saved.envelope.id,
        paymentAmount: command.prepare.paymentMethod === "CREDIT" ? "0.00" : command.amount,
        paymentMethod: command.prepare.paymentMethod,
        customerId: command.prepare.customerId,
      });
      await resolveFinancialIntent(saved.scope, saved.envelope.id);
      if (currentKey.current === key) {
        clearSavedState(key);
        callbacks.current.onCompleted(result, command);
      }
    },
    [finalize.mutateAsync, clearSavedState],
  );

  const settleIntentView = useCallback(
    async (saved: Active, key: string, intentId: number, cause?: unknown) => {
      const command = saved.envelope.payload;
      saved.intentId = intentId;
      const view = await utils.digitalCards.sales.getIntent.fetch({ intentId });
      const cancelledPreExec = Boolean(
        view.intent.status === "CANCELLED" &&
        (view.noAdmissionClosed || (view as { cancelledWithoutExecution?: boolean }).cancelledWithoutExecution),
      );
      if (cancelledPreExec) {
        await resolveFinancialIntent(saved.scope, saved.envelope.id);
        if (currentKey.current === key) {
          clearSavedState(key);
          callbacks.current.onNotAdmitted?.(cause);
        }
        return true;
      }
      if (view.intent.status === "FINALIZED") {
        await finish(saved);
        return true;
      }
      const fullRefund =
        view.intent.status === "CANCELLED" &&
        view.financialSettlement?.status === "COMPLETED" &&
        view.financialSettlement.saleAmount === "0.00" &&
        D(view.financialSettlement.refundAmount).eq(command.amount);
      if (fullRefund || (view as { terminalClosed?: boolean }).terminalClosed) {
        await resolveFinancialIntent(saved.scope, saved.envelope.id);
        if (currentKey.current === key) {
          clearSavedState(key);
          callbacks.current.onRefunded?.(view.financialSettlement?.refundAmount ?? "0.00");
        }
        return true;
      }
      if (["NEEDS_REVIEW", "CANCELLED", "EXPIRED", "WRITEOFF_PENDING", "WRITTEN_OFF"].includes(view.intent.status)) {
        if (currentKey.current === key) setNeedsManager(true);
        throw new Error("العملية الأصلية تحتاج مراجعة المدير؛ استخدم زر اعتماد المدير لفك القفل أو عالجها من شاشة الكروت");
      }
      if (currentKey.current === key) {
        setNeedsManager(false);
        callbacks.current.onPrepared(intentId);
      }
      return false;
    },
    [utils.digitalCards.sales.getIntent.fetch, finish, clearSavedState],
  );

  const closeUnadmittedOnServer = useCallback(
    async (saved: Active, key: string, cause?: unknown) => {
      try {
        const result = await prepare.mutateAsync({ ...saved.envelope.payload.prepare, closeRejectedWithoutPayment: true });
        return await settleIntentView(saved, key, result.intentId, cause);
      } catch (closeErr) {
        const cmd = saved.envelope.payload;
        const fallback = await cancelMut.mutateAsync({
          clientRequestId: saved.envelope.id,
          branchId: cmd.prepare.branchId,
          shiftId: cmd.prepare.shiftId,
          paymentMethod: cmd.prepare.paymentMethod,
          sourceType: "RECEPTION",
          cartFingerprint: cmd.prepare.cartFingerprint,
          reason: cause instanceof Error ? cause.message.slice(0, 280) : "reception-rejected-admission-fallback",
        });
        if (fallback.outcome === "FINALIZED") {
          saved.intentId = fallback.intentId;
          await finish(saved);
          return true;
        }
        if (fallback.outcome === "CANCELLED") {
          await resolveFinancialIntent(saved.scope, saved.envelope.id);
          if (currentKey.current === key) {
            clearSavedState(key);
            if (fallback.terminalClosed && fallback.preserveCart === false) callbacks.current.onRefunded?.("0.00");
            else callbacks.current.onNotAdmitted?.(cause);
          }
          return true;
        }
        throw closeErr;
      }
    },
    [prepare.mutateAsync, cancelMut.mutateAsync, settleIntentView, clearSavedState],
  );

  const resume = useCallback(
    async (saved: Active, closeRejectedWithoutPayment?: true, approval?: ManagerApprovalInput) => {
      const key = financialIntentScopeKey(saved.scope);
      if (currentKey.current !== key) return;
      const command = saved.envelope.payload;
      const isCredit = command.prepare.paymentMethod === "CREDIT";
      if (
        command.version !== 1 ||
        (!isCredit && !command.captureConfirmed) ||
        command.prepare.sourceType !== "RECEPTION" ||
        command.prepare.branchId !== saved.scope.branchId ||
        command.prepare.clientRequestId !== saved.envelope.id ||
        !["CASH", "CARD", "CREDIT"].includes(command.prepare.paymentMethod)
      ) {
        throw new Error("الأمر المحفوظ غير متوافق؛ أبقه للمراجعة دون إصدار أو قبض جديد");
      }
      if (closeRejectedWithoutPayment) {
        await closeUnadmittedOnServer(saved, key);
        return;
      }
      if (command.prepare.paymentMethod === "CARD" && D(command.amount).gt(0)) {
        if (!command.deviceId || !command.reference) {
          throw new Error("إثبات القبض المحفوظ غير مكتمل؛ راجع العملية دون تمرير البطاقة ثانيةً");
        }
        try {
          await utils.digitalCards.pos?.preflightSale?.fetch?.({
            branchId: saved.scope.branchId,
            paymentMethod: "CARD",
            customerId: command.prepare.customerId ?? null,
            expectedTotal: command.amount,
            lines: command.prepare.lines.map((l) => ({
              offeringId: l.offeringId,
              priceVersionId: l.priceVersionId,
              expectedSellPrice: l.expectedSellPrice,
              providerReference: l.providerReference,
              providerBasketKey: l.providerBasketKey,
            })),
          });
        } catch (preErr) {
          if (isDefinitiveIntentRejection(preErr)) {
            try {
              await closeUnadmittedOnServer(saved, key, preErr);
            } catch {
              /* Retain durable envelope until server proof succeeds. */
            }
          }
          throw preErr;
        }
        let proof;
        try {
          proof = await initiate.mutateAsync({
            branchId: saved.scope.branchId,
            method: "CARD",
            amount: command.amount,
            reference: command.reference,
            requestId: `${saved.envelope.id}:card`,
            deviceId: command.deviceId,
          });
        } catch (initErr) {
          if (isDefinitiveIntentRejection(initErr)) {
            try {
              await closeUnadmittedOnServer(saved, key, initErr);
            } catch {
              /* Retain durable envelope until server proof succeeds. */
            }
          }
          throw initErr;
        }
        if (proof.state === "REVERSED" || proof.state === "FAILED") {
          const probe = await utils.digitalCards.sales.getIntent.fetch({
            clientRequestId: saved.envelope.id,
            branchId: saved.scope.branchId,
            shiftId: command.prepare.shiftId,
          });
          if (probe.intent.id > 0) {
            await settleIntentView(saved, key, probe.intent.id);
            return;
          }
          const cancelled = await cancelMut.mutateAsync({
            clientRequestId: saved.envelope.id,
            branchId: saved.scope.branchId,
            shiftId: command.prepare.shiftId,
            paymentMethod: "CARD",
            sourceType: "RECEPTION",
            cartFingerprint: command.prepare.cartFingerprint,
            reason: `reception-card-attempt-${proof.state.toLowerCase()}`,
          });
          if (cancelled.outcome === "CANCELLED") {
            await resolveFinancialIntent(saved.scope, saved.envelope.id);
            clearSavedState(key);
            callbacks.current.onRefunded?.("0.00");
            return;
          }
          throw new Error("إثبات البطاقة معكوس أو فاشل؛ استخدم باب اعتماد المدير لفك القفل");
        }
        if (proof.state !== "CONFIRMED") {
          await confirm.mutateAsync({ branchId: saved.scope.branchId, attemptId: proof.attemptId, deviceId: command.deviceId });
        }
        saved.attemptId = proof.attemptId;
      }
      if (currentKey.current !== key) return;
      const hasCapturedMoney = !isCredit && D(command.amount).gt(0);
      const result = await prepare.mutateAsync({
        ...command.prepare,
        ...(hasCapturedMoney
          ? {
              capturedDigitalPayment: {
                amount: command.amount,
                confirmed: true,
                deviceId: command.deviceId ?? (await getDeviceCode()),
              },
            }
          : {}),
        externalPaymentAttemptId: saved.attemptId ?? undefined,
        externalPaymentDeviceId: command.prepare.paymentMethod === "CARD" && hasCapturedMoney ? command.deviceId ?? undefined : undefined,
        ...(approval ? { managerApproval: approval } : {}),
      });
      await settleIntentView(saved, key, result.intentId);
    },
    [initiate.mutateAsync, confirm.mutateAsync, prepare.mutateAsync, cancelMut.mutateAsync, utils.digitalCards.sales.getIntent.fetch, utils.digitalCards.pos, settleIntentView, closeUnadmittedOnServer, clearSavedState],
  );

  useEffect(() => {
    setNeedsManager(false);
    if (!input.scope) {
      active.current = null;
      unreadableRef.current = false;
      setPendingKey("");
      setUnreadable(false);
      setError(null);
      flushReadyWaiters(false);
      return;
    }

    const cached = scopeCacheRef.current.get(scopeKey);
    if (cached) {
      active.current = cached.active;
      unreadableRef.current = cached.unreadableError != null;
      setPendingKey(cached.active ? scopeKey : "");
      setUnreadable(cached.unreadableError != null);
      setError(cached.unreadableError);
      setLoadedKey(scopeKey);
      flushReadyWaiters(Boolean(cached.active || cached.unreadableError != null));
      return;
    }

    const capturedScope = input.scope;
    let cancelled = false;
    setError(null);
    setUnreadable(false);
    unreadableRef.current = false;
    active.current = null;
    void (async () => {
      try {
        const envelope = await loadFinancialIntent<ReceptionDigitalCommand>(capturedScope);
        if (cancelled || currentKey.current !== scopeKey) return;
        const nextActive = envelope ? { scope: capturedScope, envelope, intentId: null, attemptId: null } : null;
        active.current = nextActive;
        unreadableRef.current = false;
        scopeCacheRef.current.set(scopeKey, { active: nextActive, unreadableError: null });
        setPendingKey(nextActive ? scopeKey : "");
        setUnreadable(false);
        setLoadedKey(scopeKey);
        flushReadyWaiters(nextActive != null);
      } catch (failure) {
        if (cancelled || currentKey.current !== scopeKey) return;
        const msg = failure instanceof Error ? failure.message : "تعذّرت قراءة عملية الكروت المحفوظة";
        active.current = null;
        unreadableRef.current = true;
        scopeCacheRef.current.set(scopeKey, { active: null, unreadableError: msg });
        setPendingKey("");
        setUnreadable(true);
        setError(msg);
        setLoadedKey(scopeKey);
        flushReadyWaiters(true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [scopeKey, flushReadyWaiters]);

  function whenReady(): Promise<{ locked: boolean }> {
    if (!scopeKey) return Promise.resolve({ locked: false });
    if (loadedKey === scopeKey || scopeCacheRef.current.has(scopeKey)) {
      const cached = scopeCacheRef.current.get(scopeKey);
      const locked = cached
        ? Boolean(cached.active || cached.unreadableError != null)
        : Boolean(active.current || unreadableRef.current);
      return Promise.resolve({ locked });
    }
    return new Promise((resolve) => {
      readyWaitersRef.current.push(resolve);
    });
  }

  async function perform(action: () => Promise<void>) {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    setError(null);
    try {
      await action();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "تعذّر استكمال العملية؛ احتفظ بالأصل دون تكرار القبض أو الإصدار");
      throw failure;
    } finally {
      running.current = false;
      setBusy(false);
    }
  }

  async function start(candidate: Omit<ReceptionDigitalCommand, "version" | "deviceId">, approval?: ManagerApprovalInput) {
    if (!input.scope || loadedKey !== scopeKey || unreadableRef.current) {
      throw new Error("انتظر قراءة سجل العمليات المحفوظة قبل بدء قبض جديد");
    }
    return perform(async () => {
      if (active.current && financialIntentScopeKey(active.current.scope) === scopeKey) {
        await resume(active.current, undefined, approval);
        return;
      }
      const capturedScope = input.scope!;
      const proposed: FinancialIntent<ReceptionDigitalCommand> = {
        id: candidate.prepare.clientRequestId,
        createdAt: new Date().toISOString(),
        payload: { ...candidate, version: 1, deviceId: await getDeviceCode() },
      };
      const envelope = await reserveFinancialIntent(capturedScope, proposed);
      const saved: Active = { scope: capturedScope, envelope, intentId: null, attemptId: null };
      active.current = saved;
      scopeCacheRef.current.set(scopeKey, { active: saved, unreadableError: null });
      setPendingKey(scopeKey);
      await resume(saved, undefined, approval);
    });
  }

  async function retry() {
    const saved = active.current;
    if (!saved || financialIntentScopeKey(saved.scope) !== scopeKey) return;
    return perform(() => resume(saved));
  }

  async function closeRejected() {
    const saved = active.current;
    if (!saved || financialIntentScopeKey(saved.scope) !== scopeKey) return;
    if (
      !(await confirmDialog({
        title: "إغلاق طلب مرفوض بلا قبض",
        description:
          "أؤكد أنه لم يُقبض أي نقد أو دفع خارجي لهذا الطلب ولم يصدر أي كرت. يتحقق الخادم من الرفض وعدم وجود نيّة تنفيذ؛ لا تستخدم هذا الخيار إذا قبضت المال.",
        variant: "warning",
        confirmText: "أؤكد عدم القبض وأطلب الإغلاق",
      }))
    )
      return;
    return perform(() => resume(saved, true));
  }

  async function cancelWorkspace() {
    const saved = active.current;
    if (!saved || financialIntentScopeKey(saved.scope) !== scopeKey) return;
    if (
      !(await confirmDialog({
        title: "إلغاء المحاولة الرقمية وفك قفل الاستقبال",
        description:
          "أؤكد أنه لم يُقبض أي مبلغ من الزبون لهذه المحاولة (أو أُعيد إليه فوراً) ولم يصدر أي كرت. يتحقق الخادم ذرياً؛ وإذا كانت هناك دفعة مؤكدة أو كرت صادر فسيحفظها لطابور الإدارة.",
        variant: "warning",
        confirmText: "تأكيد الإلغاء وفحص الخادم",
      }))
    )
      return;
    return perform(async () => {
      const cmd = saved.envelope.payload;
      const res = await cancelMut.mutateAsync({
        ...(saved.intentId != null ? { intentId: saved.intentId } : {}),
        clientRequestId: saved.envelope.id,
        branchId: cmd.prepare.branchId,
        shiftId: cmd.prepare.shiftId,
        paymentMethod: cmd.prepare.paymentMethod,
        sourceType: "RECEPTION",
        cartFingerprint: cmd.prepare.cartFingerprint,
        reason: "reception-workspace-cancel",
      });
      if (res.outcome === "FINALIZED") {
        saved.intentId = res.intentId;
        await finish(saved);
        return;
      }
      if (res.outcome === "CANCELLED") {
        await resolveFinancialIntent(saved.scope, saved.envelope.id);
        clearSavedState(scopeKey);
        if (res.terminalClosed && res.preserveCart === false) callbacks.current.onRefunded?.("0.00");
        else callbacks.current.onNotAdmitted?.();
        return;
      }
      setNeedsManager(true);
      throw new Error("توجد دفعة مؤكدة أو بطاقة صادرة لهذه العملية؛ استخدم زر «معالجة وفك القفل باعتماد المدير»");
    });
  }

  async function managerResolveWorkspace(approval: ManagerApprovalInput, reason?: string) {
    if (!input.scope) return;
    return perform(async () => {
      const capturedScope = input.scope!;
      if (unreadableRef.current) {
        const cleanReason = (reason ?? "").trim() || "عزل سجل استقبال رقمي محلي تالف باعتماد المدير";
        const rawInfo = await inspectRawFinancialIntentDigest(capturedScope);
        await cancelMut.mutateAsync({
          branchId: capturedScope.branchId,
          reason: cleanReason,
          managerApproval: approval,
          unreadableOverride: {
            scopeKey: rawInfo.scopeKey,
            rawSha256: rawInfo.rawSha256,
            excludeClientRequestIds: [],
          },
        });
        await quarantineUnreadableFinancialIntent(capturedScope);
        clearSavedState(scopeKey);
        callbacks.current.onRefunded?.("0.00", { quarantined: true });
        return;
      }

      const saved = active.current;
      if (!saved || financialIntentScopeKey(saved.scope) !== scopeKey) return;
      const cmd = saved.envelope.payload;
      const res = await cancelMut.mutateAsync({
        ...(saved.intentId != null ? { intentId: saved.intentId } : {}),
        clientRequestId: saved.envelope.id,
        branchId: cmd.prepare.branchId,
        shiftId: cmd.prepare.shiftId,
        paymentMethod: cmd.prepare.paymentMethod,
        sourceType: "RECEPTION",
        cartFingerprint: cmd.prepare.cartFingerprint,
        reason: (reason ?? "").trim() || "reception-manager-release-to-review",
        managerApproval: approval,
        releaseWorkspaceAfterReview: true,
      });

      if (res.outcome === "FINALIZED") {
        if (res.sale) {
          await resolveFinancialIntent(saved.scope, saved.envelope.id);
          clearSavedState(scopeKey);
          callbacks.current.onCompleted(res.sale, cmd);
          return;
        }
        saved.intentId = res.intentId;
        await finish(saved);
        return;
      }

      if (res.outcome === "CANCELLED") {
        await resolveFinancialIntent(saved.scope, saved.envelope.id);
        clearSavedState(scopeKey);
        if (res.preserveCart === false) callbacks.current.onRefunded?.("0.00");
        else callbacks.current.onNotAdmitted?.();
        return;
      }

      if (res.outcome === "NEEDS_REVIEW" && res.releasedToReview) {
        await resolveFinancialIntent(saved.scope, saved.envelope.id);
        clearSavedState(scopeKey);
        callbacks.current.onRefunded?.("0.00", { releasedToReview: true, intentId: res.intentId });
        return;
      }

      throw new Error("تعذّر فك قفل الاستقبال؛ راجع العملية من شاشة معالجة الكروت الرقمية");
    });
  }

  async function finalizePrepared(intentId: number) {
    const saved = active.current;
    if (!saved || saved.intentId !== intentId || financialIntentScopeKey(saved.scope) !== scopeKey) {
      throw new Error("استعد أمر البيع الأصلي قبل التثبيت");
    }
    return perform(() => finish(saved));
  }

  async function syncCancelledIntent(intentId: number) {
    const saved = active.current;
    if (!saved || financialIntentScopeKey(saved.scope) !== scopeKey) return;
    return perform(async () => {
      await settleIntentView(saved, scopeKey, intentId);
    });
  }

  const isPending = pendingKey === scopeKey && !!scopeKey;
  return {
    start,
    whenReady,
    retry,
    closeRejected,
    cancelWorkspace,
    managerResolveWorkspace,
    syncCancelledIntent,
    canCloseRejected: isPending && !!error,
    finalizePrepared,
    busy,
    error,
    unreadable,
    needsManager,
    ready: !!scopeKey && loadedKey === scopeKey,
    pending: isPending,
  };
}
