import { confirm as confirmDialog } from "@/lib/confirm";
import React, { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { ManagerApprovalDialog, type ManagerApprovalInput } from "@/components/reception/ManagerApprovalDialog";
import { D } from "@/lib/money";
import { trpc, type RouterInputs, type RouterOutputs } from "@/lib/trpc";
import {
  digitalWorkspaceScopes,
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
export type DigitalWorkspaceCommand = {
  prepare: Omit<Prepare, "managerApproval">;
  amount: string;
  received: string;
  customerName?: string;
  proof?: { requestId: string; reference: string; deviceId: string };
};
type Active = { scope: FinancialIntentScope; envelope: FinancialIntent<DigitalWorkspaceCommand> };
type CachedScopeState = { active: Active | null; unreadableError: string | null; unreadableScopes?: FinancialIntentScope[] };

export function useDurableDigitalSale(
  scope: FinancialIntentScope | null,
  callbacks: {
    onCompleted: (sale: Finalized, command: DigitalWorkspaceCommand, originScope: FinancialIntentScope) => void;
    onRefunded?: (originScope: FinancialIntentScope, meta?: { releasedToReview?: boolean; intentId?: number; quarantined?: boolean }) => void;
    onNotAdmitted?: (cause?: unknown, originScope?: FinancialIntentScope) => void;
    onPrepared?: () => void;
    onError?: (error: unknown) => void;
  },
) {
  const key = scope ? financialIntentScopeKey(scope) : "";
  const scopeKey = useRef(key);
  scopeKey.current = key;
  const cb = useRef(callbacks);
  cb.current = callbacks;
  const held = useRef<Active | null>(null);
  const running = useRef(false);
  const unreadableRef = useRef(false);
  const unreadableScopesRef = useRef<FinancialIntentScope[]>([]);
  const scopeCacheRef = useRef(new Map<string, CachedScopeState>());
  const readyWaitersRef = useRef<Array<(state: { locked: boolean }) => void>>([]);

  const [readyKey, setReadyKey] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [unreadable, setUnreadable] = useState(false);
  const [needsManager, setNeedsManager] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [intentId, setIntentId] = useState<number | null>(null);

  const prepare = trpc.digitalCards.sales.prepare.useMutation();
  const finalize = trpc.digitalCards.sales.finalize.useMutation();
  const cancelMut = trpc.digitalCards.sales.cancelIntent?.useMutation?.() ?? ({
    isPending: false,
    mutateAsync: async () => {
      throw Error("خدمة إلغاء العملية الرقمية غير مهيأة");
    },
  } as unknown as ReturnType<typeof trpc.digitalCards.sales.cancelIntent.useMutation>);
  const initiate = trpc.sales.initiateExternalPayment.useMutation();
  const confirm = trpc.sales.confirmExternalPayment.useMutation();
  const utils = trpc.useUtils();

  function flushReadyWaiters(locked: boolean) {
    const waiters = readyWaitersRef.current.splice(0);
    for (const resolve of waiters) resolve({ locked });
  }

  useEffect(() => {
    let cancelled = false;
    setIntentId(null);
    setNeedsManager(false);
    if (!scope) {
      held.current = null;
      unreadableRef.current = false;
      unreadableScopesRef.current = [];
      setPending(false);
      setUnreadable(false);
      setError(null);
      setReadyKey(null);
      flushReadyWaiters(false);
      return;
    }

    const cached = scopeCacheRef.current.get(key);
    if (cached) {
      held.current = cached.active;
      unreadableRef.current = cached.unreadableError != null;
      unreadableScopesRef.current = cached.unreadableScopes ?? (cached.unreadableError != null ? [scope] : []);
      setPending(cached.active != null);
      setUnreadable(cached.unreadableError != null);
      setError(cached.unreadableError);
      setReadyKey(key);
      flushReadyWaiters(Boolean(cached.active || cached.unreadableError != null));
      return;
    }

    held.current = null;
    unreadableRef.current = false;
    unreadableScopesRef.current = [];
    setPending(false);
    setUnreadable(false);
    setError(null);
    setReadyKey(null);

    void (async () => {
      let candidateScopes: FinancialIntentScope[] = [scope];
      try {
        const matches = scope.operation === "DIGITAL_INVOICE" ? await digitalWorkspaceScopes(scope) : [];
        if (matches.length) candidateScopes = matches;
        if (matches.length > 1) throw Error("توجد أكثر من عملية محفوظة لهذا التبويب؛ راجع الفرع قبل الاستمرار");
        const original = matches[0] ?? scope;
        const envelope = await loadFinancialIntent<DigitalWorkspaceCommand>(original);
        if (cancelled) return;
        const nextActive = envelope ? { scope: original, envelope } : null;
        held.current = nextActive;
        unreadableRef.current = false;
        unreadableScopesRef.current = [];
        scopeCacheRef.current.set(key, { active: nextActive, unreadableError: null, unreadableScopes: [] });
        setPending(nextActive != null);
        setUnreadable(false);
        setReadyKey(key);
        flushReadyWaiters(nextActive != null);
      } catch (err) {
        if (cancelled) return;
        const msg = err instanceof Error ? err.message : "تعذّرت قراءة أمر البيع المحفوظ";
        held.current = null;
        unreadableRef.current = true;
        unreadableScopesRef.current = candidateScopes;
        scopeCacheRef.current.set(key, { active: null, unreadableError: msg, unreadableScopes: candidateScopes });
        setPending(false);
        setUnreadable(true);
        setError(msg);
        setReadyKey(key);
        flushReadyWaiters(true);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [key]);

  function whenReady(): Promise<{ locked: boolean }> {
    if (!key) return Promise.resolve({ locked: false });
    if (readyKey === key || scopeCacheRef.current.has(key)) {
      const cached = scopeCacheRef.current.get(key);
      const locked = cached
        ? Boolean(cached.active || cached.unreadableError != null)
        : Boolean(held.current || unreadableRef.current);
      return Promise.resolve({ locked });
    }
    return new Promise((resolve) => {
      readyWaitersRef.current.push(resolve);
    });
  }

  function clearHeldLocalState(saved: Active) {
    const savedKey = financialIntentScopeKey(saved.scope);
    scopeCacheRef.current.set(savedKey, { active: null, unreadableError: null });
    if ( scopeKey.current === key ) {
      scopeCacheRef.current.set(key, { active: null, unreadableError: null });
    }
    if (held.current === saved) {
      held.current = null;
      unreadableRef.current = false;
      setIntentId(null);
      setPending(false);
      setUnreadable(false);
      setNeedsManager(false);
      setError(null);
    }
  }

  async function complete(saved: Active, id: number) {
    const c = saved.envelope.payload;
    const sale = await finalize.mutateAsync({
      intentId: id,
      clientRequestId: saved.envelope.id,
      paymentAmount: c.prepare.paymentMethod === "CREDIT" ? "0.00" : c.amount,
      paymentMethod: c.prepare.paymentMethod as "CASH" | "CREDIT" | "CARD",
      customerId: c.prepare.customerId,
    });
    if (sale.intentId !== id || !sale.invoiceId || !(await resolveFinancialIntent(saved.scope, saved.envelope.id))) {
      throw Error("لم تتطابق الفاتورة مع أمر البيع المحفوظ");
    }
    clearHeldLocalState(saved);
    cb.current.onCompleted(sale, c, saved.scope);
  }

  async function settleIntentView(saved: Active, id: number, cause?: unknown) {
    const c = saved.envelope.payload;
    const view = await utils.digitalCards.sales.getIntent.fetch({ intentId: id });
    const cancelledPreExec = Boolean(
      view.intent.status === "CANCELLED" &&
      (view.noAdmissionClosed || (view as { cancelledWithoutExecution?: boolean }).cancelledWithoutExecution),
    );
    if (cancelledPreExec) {
      if (!(await resolveFinancialIntent(saved.scope, saved.envelope.id))) throw Error("تعذّر تحرير الطلب المغلق");
      clearHeldLocalState(saved);
      cb.current.onNotAdmitted?.(cause, saved.scope);
      return true;
    }
    if (view.intent.status === "FINALIZED") {
      await complete(saved, id);
      return true;
    }
    const fullRefund =
      view.intent.status === "CANCELLED" &&
      view.financialSettlement?.status === "COMPLETED" &&
      view.financialSettlement.saleAmount === "0.00" &&
      D(view.financialSettlement.refundAmount).eq(c.amount);
    if (fullRefund || (view as { terminalClosed?: boolean }).terminalClosed) {
      if (!(await resolveFinancialIntent(saved.scope, saved.envelope.id))) throw Error("تعذّر تحرير الأمر الأصلي");
      clearHeldLocalState(saved);
      cb.current.onRefunded?.(saved.scope);
      return true;
    }
    if (!["PREPARED", "EXECUTING", "EXECUTED"].includes(view.intent.status)) {
      if (held.current === saved) setNeedsManager(true);
      throw Error("العملية تحتاج مراجعة المدير؛ اضغط «معالجة وفك القفل باعتماد المدير» أو عالجها من شاشة الكروت");
    }
    if (held.current === saved) {
      setNeedsManager(false);
      cb.current.onPrepared?.();
      setIntentId(id);
    }
    return false;
  }

  async function closeUnadmittedOnServer(saved: Active, cause?: unknown) {
    const c = saved.envelope.payload;
    try {
      const r = await prepare.mutateAsync({
        ...c.prepare,
        closeRejectedWithoutPayment: true,
        externalPaymentAttemptId: undefined,
        externalPaymentDeviceId: undefined,
      });
      return await settleIntentView(saved, r.intentId, cause);
    } catch (closeErr) {
      // Fallback for closed yesterday shifts or pre-validation failures where prepare cannot run
      const fallback = await cancelMut.mutateAsync({
        clientRequestId: saved.envelope.id,
        branchId: c.prepare.branchId,
        shiftId: c.prepare.shiftId,
        paymentMethod: c.prepare.paymentMethod as "CASH" | "CARD" | "CREDIT",
        sourceType: c.prepare.sourceType,
        cartFingerprint: c.prepare.cartFingerprint,
        reason: cause instanceof Error ? cause.message.slice(0, 280) : "rejected-admission-fallback",
      });
      if (fallback.outcome === "FINALIZED") {
        await complete(saved, fallback.intentId);
        return true;
      }
      if (fallback.outcome === "CANCELLED") {
        if (!(await resolveFinancialIntent(saved.scope, saved.envelope.id))) throw Error("تعذّر تحرير الطلب المغلق");
        clearHeldLocalState(saved);
        if (fallback.terminalClosed && fallback.preserveCart === false) cb.current.onRefunded?.(saved.scope);
        else cb.current.onNotAdmitted?.(cause, saved.scope);
        return true;
      }
      throw closeErr;
    }
  }

  async function resume(saved: Active, approval?: Prepare["managerApproval"], closeRejectedWithoutPayment?: true) {
    const c = saved.envelope.payload;
    const invoice = saved.scope.operation === "DIGITAL_INVOICE";
    if (
      c.prepare.clientRequestId !== saved.envelope.id ||
      c.prepare.branchId !== saved.scope.branchId ||
      c.prepare.sourceType !== (invoice ? "INVOICE" : "POS") ||
      !(invoice ? ["CASH", "CREDIT"] : ["CASH", "CARD", "CREDIT"]).includes(c.prepare.paymentMethod)
    ) {
      throw Error("طريقة الدفع أو هوية أمر البيع المحفوظ غير مدعومة");
    }
    if (closeRejectedWithoutPayment) {
      await closeUnadmittedOnServer(saved);
      return;
    }
    let attemptId = c.prepare.externalPaymentAttemptId;
    if (c.prepare.paymentMethod === "CARD") {
      const p = c.proof;
      if (invoice || !p || p.requestId !== saved.envelope.id + ":card") throw Error("إثبات قبض البطاقة غير مطابق للأمر");
      try {
        await utils.digitalCards.pos?.preflightSale?.fetch?.({
          branchId: saved.scope.branchId,
          paymentMethod: "CARD",
          customerId: c.prepare.customerId ?? null,
          expectedTotal: c.amount,
          lines: c.prepare.lines.map((l) => ({
            offeringId: l.offeringId,
            priceVersionId: l.priceVersionId,
            expectedSellPrice: l.expectedSellPrice,
            providerReference: l.providerReference,
            providerBasketKey: l.providerBasketKey,
          })),
        });
      } catch (preErr) {
        if (isDefinitiveIntentRejection(preErr)) {
          let closed = false;
          try {
            closed = await closeUnadmittedOnServer(saved, preErr);
          } catch {
            /* Retain durable envelope until server proof succeeds. */
          }
          if (closed) {
            cb.current.onError?.(preErr);
            return;
          }
        }
        throw preErr;
      }
      let proof;
      try {
        proof = await initiate.mutateAsync({ branchId: saved.scope.branchId, channel: "POS", method: "CARD", amount: c.amount, ...p });
      } catch (initErr) {
        if (isDefinitiveIntentRejection(initErr)) {
          let closed = false;
          try {
            closed = await closeUnadmittedOnServer(saved, initErr);
          } catch {
            /* Retain durable envelope until server proof succeeds. */
          }
          if (closed) {
            cb.current.onError?.(initErr);
            return;
          }
        }
        throw initErr;
      }
      if (proof.state === "INITIATED") {
        await confirm.mutateAsync({ branchId: saved.scope.branchId, channel: "POS", attemptId: proof.attemptId, deviceId: p.deviceId });
      } else if (proof.state === "REVERSED" || proof.state === "FAILED") {
        const probe = await utils.digitalCards.sales.getIntent.fetch({
          clientRequestId: saved.envelope.id,
          branchId: saved.scope.branchId,
          shiftId: c.prepare.shiftId,
        });
        if (probe.intent.id > 0) {
          await settleIntentView(saved, probe.intent.id);
          return;
        }
        const cancelled = await cancelMut.mutateAsync({
          clientRequestId: saved.envelope.id,
          branchId: saved.scope.branchId,
          shiftId: c.prepare.shiftId,
          paymentMethod: "CARD",
          sourceType: c.prepare.sourceType,
          cartFingerprint: c.prepare.cartFingerprint,
          reason: `card-attempt-${proof.state.toLowerCase()}`,
        });
        if (cancelled.outcome === "CANCELLED") {
          if (!(await resolveFinancialIntent(saved.scope, saved.envelope.id))) throw Error("تعذّر تحرير الأمر الأصلي");
          clearHeldLocalState(saved);
          cb.current.onRefunded?.(saved.scope);
          return;
        }
        throw Error("إثبات البطاقة معكوس أو فاشل؛ استخدم باب اعتماد المدير لفك القفل");
      } else if (proof.state !== "CONFIRMED") {
        throw Error("إثبات البطاقة غير محسوم؛ لا تُعد القبض");
      }
      attemptId = proof.attemptId;
    }
    const r = await prepare.mutateAsync({
      ...c.prepare,
      externalPaymentAttemptId: attemptId,
      externalPaymentDeviceId: c.proof?.deviceId,
      ...(c.proof ? { capturedDigitalPayment: { confirmed: true as const, amount: c.amount, deviceId: c.proof.deviceId } } : {}),
      ...(approval ? { managerApproval: approval } : {}),
    });
    await settleIntentView(saved, r.intentId);
  }

  async function perform(fn: () => Promise<void>, opts?: { rethrow?: boolean }) {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (err) {
      setError(err instanceof Error ? err.message : "تعذّرت استعادة البيع الرقمي");
      cb.current.onError?.(err);
      if (opts?.rethrow) throw err;
    } finally {
      running.current = false;
      setBusy(false);
    }
  }

  async function start(proposed: DigitalWorkspaceCommand, approval?: Prepare["managerApproval"]) {
    if (!scope || readyKey !== key || unreadableRef.current) return;
    await perform(async () => {
      if (held.current) {
        await resume(held.current, approval);
        return;
      }
      // Never serialize credentials, including properties passed through structural typing.
      if (scope.operation === "DIGITAL_INVOICE" && sessionStorage.getItem("advanced-sales-payment-session:" + scope.userId) !== proposed.prepare.clientRequestId) {
        throw Error("تعذّر حفظ هوية تبويب الفاتورة؛ لا يبدأ إصدار رقمي حتى يتاح التخزين");
      }
      if (scope.operation === "DIGITAL_INVOICE" && !["CASH", "CREDIT"].includes(proposed.prepare.paymentMethod)) {
        throw Error("طريقة دفع غير مدعومة لفاتورة الكروت؛ لم يبدأ قبض خارجي");
      }
      const { managerApproval: _private, ...safe } = proposed.prepare as Prepare;
      void _private;
      const envelope = await reserveFinancialIntent(scope, {
        id: safe.clientRequestId,
        createdAt: new Date().toISOString(),
        payload: { ...proposed, prepare: safe },
      });
      if (scopeKey.current !== key) return;
      const saved = { scope, envelope };
      held.current = saved;
      scopeCacheRef.current.set(key, { active: saved, unreadableError: null });
      setPending(true);
      await resume(saved, approval);
    });
  }

  async function cancelWorkspace() {
    if (!held.current) return;
    const confirmed = await confirmDialog({
      title: "إلغاء المحاولة الرقمية وفك التبويب",
      description:
        "أؤكد أنه لم يُقبض أي مبلغ من الزبون لهذه المحاولة (أو أُعيد إليه فوراً) ولم يصدر أي كرت. يتحقق الخادم ذرياً؛ وإذا كانت هناك دفعة مؤكدة أو كرت صادر فسيحفظها لطابور الإدارة دون ضياع.",
      variant: "warning",
      confirmText: "تأكيد الإلغاء وفحص الخادم",
    });
    if (!confirmed) return;
    await perform(async () => {
      const saved = held.current;
      if (!saved) return;
      const c = saved.envelope.payload;
      const res = await cancelMut.mutateAsync({
        ...(intentId != null ? { intentId } : {}),
        clientRequestId: saved.envelope.id,
        branchId: c.prepare.branchId,
        shiftId: c.prepare.shiftId,
        paymentMethod: c.prepare.paymentMethod as "CASH" | "CARD" | "CREDIT",
        sourceType: c.prepare.sourceType,
        cartFingerprint: c.prepare.cartFingerprint,
        reason: "cashier-workspace-cancel",
      });
      if (res.outcome === "FINALIZED") {
        await complete(saved, res.intentId);
        return;
      }
      if (res.outcome === "CANCELLED") {
        if (!(await resolveFinancialIntent(saved.scope, saved.envelope.id))) throw Error("تعذّر تحرير الطلب المحفوظ");
        clearHeldLocalState(saved);
        if (res.terminalClosed && res.preserveCart === false) cb.current.onRefunded?.(saved.scope);
        else cb.current.onNotAdmitted?.(undefined, saved.scope);
        return;
      }
      setNeedsManager(true);
      throw Error("توجد دفعة مؤكدة أو بطاقة صادرة لهذه العملية؛ استخدم زر «معالجة وفك القفل باعتماد المدير»");
    });
  }

  async function managerResolveWorkspace(
    approval: ManagerApprovalInput,
    options?: { reason?: string; excludeClientRequestIds?: string[] },
  ) {
    if (!scope) return;
    await perform(async () => {
      if (unreadableRef.current) {
        const cleanReason = (options?.reason ?? "").trim() || "عزل سجل عملية رقمية محلي تالف باعتماد المدير";
        const targetScopes = unreadableScopesRef.current.length ? unreadableScopesRef.current : [scope];
        for (const targetScope of targetScopes) {
          const rawInfo = await inspectRawFinancialIntentDigest(targetScope);
          await cancelMut.mutateAsync({
            branchId: targetScope.branchId,
            reason: cleanReason,
            managerApproval: approval,
            unreadableOverride: {
              scopeKey: rawInfo.scopeKey,
              rawSha256: rawInfo.rawSha256,
              excludeClientRequestIds: options?.excludeClientRequestIds ?? [],
            },
          });
        }
        for (const targetScope of targetScopes) {
          await quarantineUnreadableFinancialIntent(targetScope);
          scopeCacheRef.current.set(financialIntentScopeKey(targetScope), { active: null, unreadableError: null, unreadableScopes: [] });
        }
        unreadableRef.current = false;
        unreadableScopesRef.current = [];
        scopeCacheRef.current.set(key, { active: null, unreadableError: null, unreadableScopes: [] });
        setUnreadable(false);
        setPending(false);
        setNeedsManager(false);
        setError(null);
        cb.current.onRefunded?.(targetScopes[0] ?? scope, { quarantined: true });
        return;
      }

      const saved = held.current;
      if (!saved) return;
      const c = saved.envelope.payload;
      const res = await cancelMut.mutateAsync({
        ...(intentId != null ? { intentId } : {}),
        clientRequestId: saved.envelope.id,
        branchId: c.prepare.branchId,
        shiftId: c.prepare.shiftId,
        paymentMethod: c.prepare.paymentMethod as "CASH" | "CARD" | "CREDIT",
        sourceType: c.prepare.sourceType,
        cartFingerprint: c.prepare.cartFingerprint,
        reason: (options?.reason ?? "").trim() || "manager-workspace-release-to-review",
        managerApproval: approval,
        releaseWorkspaceAfterReview: true,
      });

      if (res.outcome === "FINALIZED") {
        if (res.sale) {
          if (!(await resolveFinancialIntent(saved.scope, saved.envelope.id))) throw Error("لم تتطابق الفاتورة مع أمر البيع المحفوظ");
          clearHeldLocalState(saved);
          cb.current.onCompleted(res.sale, c, saved.scope);
          return;
        }
        await complete(saved, res.intentId);
        return;
      }

      if (res.outcome === "CANCELLED") {
        if (!(await resolveFinancialIntent(saved.scope, saved.envelope.id))) throw Error("تعذّر تحرير الطلب المحفوظ");
        clearHeldLocalState(saved);
        if (res.preserveCart === false) cb.current.onRefunded?.(saved.scope);
        else cb.current.onNotAdmitted?.(undefined, saved.scope);
        return;
      }

      if (res.outcome === "NEEDS_REVIEW" && res.releasedToReview) {
        if (!(await resolveFinancialIntent(saved.scope, saved.envelope.id))) throw Error("تعذّر تحرير التبويب بعد ترحيل المراجعة");
        clearHeldLocalState(saved);
        cb.current.onRefunded?.(saved.scope, { releasedToReview: true, intentId: res.intentId });
        return;
      }

      throw Error("تعذّر فك قفل التبويب؛ راجع العملية من شاشة معالجة الكروت الرقمية");
    }, { rethrow: true });
  }

  return {
    start,
    whenReady,
    canCloseRejected: pending && !!error,
    closeRejected: () =>
      perform(async () => {
        if (!held.current) return;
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
        await resume(held.current, undefined, true);
      }),
    cancelWorkspace,
    managerResolveWorkspace,
    syncCancelledIntent: (id: number) =>
      perform(async () => {
        if (held.current) await settleIntentView(held.current, id);
      }),
    ready: !!key && readyKey === key,
    pending,
    unreadable,
    needsManager,
    busy,
    error,
    intentId,
    retry: (approval?: Prepare["managerApproval"]) =>
      perform(async () => {
        if (held.current) await resume(held.current, approval);
      }),
    finish: (id: number) =>
      perform(async () => {
        if (!held.current || intentId !== id) throw Error("استعد الأمر الأصلي أولاً");
        await complete(held.current, id);
      }),
    dismiss: () => setIntentId(null),
  };
}

export type DigitalWorkspaceControllerLike = {
  error: string | null;
  ready?: boolean;
  busy: boolean;
  unreadable?: boolean;
  needsManager?: boolean;
  canCloseRejected?: boolean;
  retry: () => Promise<unknown> | void;
  closeRejected?: () => Promise<unknown> | void;
  cancelWorkspace?: () => Promise<unknown> | void;
  managerResolveWorkspace?: (
    approval: ManagerApprovalInput,
    optsOrReason?: never,
  ) => Promise<unknown>;
};

export function guardDigitalWorkspaceAction<T>(
  opts: {
    locked: boolean;
    busy: boolean;
    waitReady: boolean;
    whenReady: () => Promise<{ locked: boolean }>;
    onWarn: () => void;
  },
  fn: (arg: T) => void,
): (arg: T) => void {
  return (arg: T) => {
    if (opts.locked || opts.busy) {
      opts.onWarn();
      return;
    }
    if (opts.waitReady) {
      void opts.whenReady().then(({ locked }) => {
        if (locked) opts.onWarn();
        else fn(arg);
      });
      return;
    }
    fn(arg);
  };
}

export function notifyDigitalWorkspaceNotAdmitted(
  notifier: { ok: (title: string, desc?: string) => void },
  cause: unknown,
  cartEmpty: boolean,
  emptyMsg: string,
  retryMsg: string,
): void {
  if (!cause) notifier.ok(cartEmpty ? emptyMsg : retryMsg);
}

export function notifyDigitalWorkspaceRefunded(
  notifier: { ok: (title: string, desc?: string) => void },
  meta: { releasedToReview?: boolean; quarantined?: boolean; intentId?: number } | undefined,
  opts: { releasedTitle: (id: number | string) => string; releasedDesc?: string; quarantinedTitle: string; fallbackTitle: string },
): void {
  if (meta?.releasedToReview) notifier.ok(opts.releasedTitle(meta.intentId ?? ""), opts.releasedDesc);
  else if (meta?.quarantined) notifier.ok(opts.quarantinedTitle);
  else notifier.ok(opts.fallbackTitle);
}

export function DigitalWorkspaceRecovery({
  workspace,
  excludeClientRequestIds,
  onReleasePrint,
  onError,
  message: messageProp,
  busy: busyProp,
  unreadable: unreadableProp,
  needsManager: needsManagerProp,
  retry: retryProp,
  closeRejected: closeRejectedProp,
  onCancelWorkspace: onCancelWorkspaceProp,
  onManagerResolve: onManagerResolveProp,
  onBeforeManagerAction,
}: {
  workspace?: {
    error: string | null;
    ready?: boolean;
    busy: boolean;
    unreadable?: boolean;
    needsManager?: boolean;
    canCloseRejected?: boolean;
    retry: () => Promise<unknown> | void;
    closeRejected?: () => Promise<unknown> | void;
    cancelWorkspace?: () => Promise<unknown> | void;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    managerResolveWorkspace?: (approval: ManagerApprovalInput, arg?: any) => Promise<unknown>;
  };
  excludeClientRequestIds?: string[];
  onReleasePrint?: () => void;
  onError?: (err: unknown) => void;
  message?: string | null;
  busy?: boolean;
  unreadable?: boolean;
  needsManager?: boolean;
  retry?: () => void;
  closeRejected?: () => void;
  onCancelWorkspace?: () => void;
  onManagerResolve?: (approval: ManagerApprovalInput, reason: string) => Promise<void> | void;
  onBeforeManagerAction?: () => void;
}) {
  const [managerOpen, setManagerOpen] = useState(false);
  const [reason, setReason] = useState("");
  const [managerErr, setManagerErr] = useState<string | null>(null);

  const message = messageProp !== undefined ? messageProp : (workspace?.error ?? null);
  const busy = busyProp !== undefined ? busyProp : Boolean((workspace?.ready === false) || workspace?.busy);
  const unreadable = unreadableProp !== undefined ? unreadableProp : Boolean(workspace?.unreadable);
  const needsManager = needsManagerProp !== undefined ? needsManagerProp : Boolean(workspace?.needsManager);

  const retry =
    retryProp ??
    (() => {
      onBeforeManagerAction?.();
      void Promise.resolve(workspace?.retry()).catch((err) => {
        onReleasePrint?.();
        onError?.(err);
      });
    });

  const cancelHandler =
    onCancelWorkspaceProp ??
    closeRejectedProp ??
    (workspace?.cancelWorkspace
      ? () => void Promise.resolve(workspace.cancelWorkspace!()).catch((err) => onError?.(err))
      : workspace?.canCloseRejected && workspace?.closeRejected
        ? () => void Promise.resolve(workspace.closeRejected!()).catch((err) => onError?.(err))
        : undefined);

  const onManagerResolve =
    onManagerResolveProp ??
    (workspace?.managerResolveWorkspace
      ? (approval: ManagerApprovalInput, cleanReason: string) => {
          const secondArg =
            workspace.managerResolveWorkspace!.length >= 2 && excludeClientRequestIds !== undefined
              ? { reason: cleanReason, excludeClientRequestIds }
              : excludeClientRequestIds !== undefined
                ? { reason: cleanReason, excludeClientRequestIds }
                : workspace.ready !== undefined && "intentId" in workspace
                  ? { reason: cleanReason }
                  : cleanReason;
          return workspace.managerResolveWorkspace!(approval, secondArg).catch((err) => {
            onReleasePrint?.();
            throw err;
          });
        }
      : undefined);

  return (
    <div className="m-3 space-y-3 rounded-xl border border-[var(--sem-warn)]/40 bg-card p-4 shadow-sm" dir="rtl">
      <div className="space-y-1">
        <p className="text-sm font-extrabold text-foreground">
          {unreadable
            ? "تعذّرت قراءة سجل العملية الرقمية المحفوظ في هذا المتصفح."
            : "توجد عملية بيع رقمي محفوظة في هذا التبويب. استعد العملية الأصلية أو احسمها قبل بدء بيع جديد."}
        </p>
        {message && (
          <p role="alert" className="rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs font-bold text-destructive">
            {message}
          </p>
        )}
      </div>

      {unreadable && (
        <div className="space-y-1">
          <label htmlFor="durable-quarantine-reason" className="block text-xs font-bold text-foreground">سبب عزل السجل التالف (إلزامي، 5 أحرف على الأقل)</label>
          <Input
            id="durable-quarantine-reason"
            aria-label="سبب عزل السجل التالف"
            value={reason}
            disabled={busy}
            onChange={(e) => setReason(e.target.value)}
            placeholder="مثال: تلف بيانات المتصفح بعد انقطاع الكهرباء ومطابقة جهاز المزوّد"
            className="h-11 text-sm"
          />
        </div>
      )}

      <div className="flex flex-wrap items-center gap-2">
        {!unreadable && (
          <Button type="button" className="min-h-11" disabled={busy} onClick={retry}>
            استعادة عملية البيع
          </Button>
        )}

        {!unreadable && cancelHandler && (
          <Button type="button" variant="outline" className="min-h-11" disabled={busy} onClick={cancelHandler}>
            إلغاء المحاولة وفك التبويب
          </Button>
        )}

        {onManagerResolve && (
          <Button
            type="button"
            variant={unreadable || needsManager ? "default" : "secondary"}
            className="min-h-11"
            disabled={busy || (unreadable && reason.trim().length < 5)}
            onClick={() => {
              setManagerErr(null);
              setManagerOpen(true);
            }}
          >
            معالجة وفك القفل باعتماد المدير
          </Button>
        )}
      </div>

      {managerOpen && onManagerResolve && (
        <ManagerApprovalDialog
          title={unreadable ? "اعتماد المدير لعزل السجل المحلي التالف" : "اعتماد المدير لمعالجة العملية الرقمية وفك القفل"}
          description={
            unreadable
              ? "يتحقق الخادم من ترحيل أي نية مفتوحة أو قبض مؤكد إلى طابور المراجعة قبل عزل السجل التالف وفك الشاشة."
              : "إذا اكتملت كل البطاقات والوردية مفتوحة ستُثبَّت الفاتورة فوراً؛ وإلا تُحفظ العملية في طابور معالجة الكروت ويُفتح التبويب للكاشير."
          }
          loading={busy}
          error={managerErr ?? message}
          onCancel={() => {
            if (!busy) setManagerOpen(false);
          }}
          onApprove={(approval) => {
            onBeforeManagerAction?.();
            setManagerErr(null);
            void Promise.resolve(onManagerResolve(approval, reason.trim()))
              .then(() => {
                setManagerOpen(false);
              })
              .catch((err) => {
                setManagerErr(err instanceof Error ? err.message : "تعذّر اعتماد المعالجة");
              });
          }}
        />
      )}
    </div>
  );
}
