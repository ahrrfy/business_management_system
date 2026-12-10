import { useRef, useState } from "react";
import { hasUnresolvedWorkflowError } from "@/components/delivery/workflow/workflowScanReset";
import { confirm } from "@/lib/confirm";
import { D, fmt } from "@/lib/money";
import { trpc, type RouterInputs } from "@/lib/trpc";
import {
  allocateOfflineReceiptNumber,
  assertCanCapture,
  enqueueOfflineReturn,
  isOfflineSaleEnabled,
} from "@/lib/offline/outbox";
import { notify } from "@/lib/notify";
import { invalidateFinancialQueries } from "@/lib/realtime/financialQueries";
import { preopenDocumentWindow } from "@/lib/printing/print";
import { buildExecutedReturnReceiptPayload, printOrderCancellationReceipt } from "@/lib/printing/cashierLifecycleReceipts";
import { ReturnComposerProps } from "./returnComposerTypes";
import type { useReturnComposerState } from "./useReturnComposerState";
import type { useReturnComposerSettlement } from "./useReturnComposerSettlement";
export function useReturnComposerMutations(
  ctx: Pick<
    ReturnType<typeof useReturnComposerState> &
      ReturnType<typeof useReturnComposerSettlement> &
      ReturnComposerProps,
    | "queryClient"
    | "me"
    | "setQty"
    | "setManualAmount"
    | "setRailState"
    | "setReason"
    | "setError"
    | "setDone"
    | "setClientRequestId"
    | "clientRequestId"
    | "inv"
    | "pending"
    | "approvingRequestId"
    | "canWithdrawPending"
    | "onDone"
  >,
) {
  const {
    queryClient,
    me,
    setQty,
    setManualAmount,
    setRailState,
    setReason,
    setError,
    setDone,
    setClientRequestId,
    clientRequestId,
    inv,
    pending,
    approvingRequestId,
    canWithdrawPending,
    onDone,
  } = ctx;

  const printWinRef = useRef<Window | null>(null);
  const [unresolvedRequests, setUnresolvedRequests] = useState<
    ReadonlySet<string>
  >(new Set());
  const [unresolvedApprovals, setUnresolvedApprovals] = useState<ReadonlySet<number>>(new Set());
  function resolveRequest(requestId: string | undefined) {
    setUnresolvedRequests((previous) => {
      const next = new Set(previous);
      next.delete(requestId ?? "current");
      return next;
    });
  }
  function closePrintWin() {
    try {
      if (printWinRef.current && !printWinRef.current.closed) {
        printWinRef.current.close();
      }
    } catch {
      /* noop */
    }
    printWinRef.current = null;
  }

  // اعتماد طلبٍ قائم — يشارك نفس معالجات النجاح/الخطأ (سلوكٌ واحد للمستخدم).
  const rawApprove = trpc.returns.approveRequest.useMutation({
    onSuccess: async (res, vars) => {
      setUnresolvedApprovals(previous => { const next = new Set(previous); next.delete(vars.requestId); return next; });
      const win = printWinRef.current;
      printWinRef.current = null;
      setDone("اعتُمد الطلب ونُفِّذ المرتجع.");
      setQty({});
      setManualAmount(null);
      setReason("");
      setClientRequestId(crypto.randomUUID());
      void printOrderCancellationReceipt(
        {




          ...buildExecutedReturnReceiptPayload({
  
  
  
            documentNumber: inv?.invoiceNumber ?? `#${inv?.id ?? ""}`,
            customerName: inv?.customerName ?? null,
            originalTotal: inv?.total ?? null,
            returnedTotal: res.returnedTotal ?? "0",
            requestedRefundAmount: vars.refund?.amount ?? vars.resolution?.amount ?? "0",
            refundMethod: vars.refund?.method ?? vars.resolution?.method ?? null,
            pendingRefundAmount: res.pendingRefundAmount ?? "0",
            pendingRefundVoucherNumber: res.pendingRefundVoucherNumber ?? null,
            reason: pending?.reason ?? "مرتجع مبيعات معتمد",
            cashierName: (me.data as { name?: string | null } | undefined)?.name ?? null,
  
  
          }),
        },
        ...(win ? [{ into: win }] : []),
      ).catch(() => {});
      await invalidateFinancialQueries(queryClient, inv?.branchId);
      onDone?.({
        fullyReturned: !!res.fullyReturned,
        returnedTotal: String(res.returnedTotal ?? "0"),
      });
    },
    onError: (e, vars) => {
      if (hasUnresolvedWorkflowError(e)) setUnresolvedApprovals(previous => new Set(previous).add(vars.requestId));
      closePrintWin();
      setError(e.message);
    },
  });
  const approve: typeof rawApprove = {
    ...rawApprove,
    mutate: (input, opts) => {
      closePrintWin();
      printWinRef.current = preopenDocumentWindow("width=420,height=760");
      rawApprove.mutate(input, opts);
    },
  };

  /**
   * ⭐ **التقاطُ مرتجعٍ نقديّ عند فشل النقل فعلاً** (تدقيق ١/٩/٢٦ — البند الرابع).
   *
   * كان الأوفلاين بلا مرتجعٍ ولا طابور، فالزبونُ يعود ببضاعته أثناء الانقطاع ولا مسارَ أمام
   * الموظّف إلّا الدفعُ من خارج النظام والتسجيلُ لاحقاً — مصدرُ النقد اليتيم والعجز غير
   * المفسَّر في Z-report. الالتقاطُ يجعل الدينارَ موثَّقاً من لحظته.
   *
   * ⛔ **حدودٌ صريحة، ولا واحدٌ منها تجميليّ:**
   *  · **عند فشل النقل حصراً** (`Failed to fetch`) لا بالاختيار — نفس عقد الكاشير.
   *  · **نقدٌ فقط** (`method === "CASH"`) — البطاقة تحتاج جهازاً والآجل يحتاج سقفاً حيّاً.
   *  · **المالك وحده**: التنفيذ الفوريّ سلطتُه، والتقاطُ «طلبٍ» يترك النقدَ بلا مستند.
   *  · صمّاما الكاشير نفساهما: عمرُ اللقطة ≤٤٨س وسقفُ الطابور (`assertCanCapture`).
   *  · **السقفُ الماليّ يُقيَّم خادمياً عند الترحيل** — رفضُه يُعلّق العنصر في طابور
   *    الاسترداد بقناة RETURN لمراجعة المدير، فيصير العجزُ موثَّقاً بمستندٍ لا ضياعاً صامتاً.
   */
  async function captureOfflineReturn(
    submission: RouterInputs["returns"]["create"],
    snapshot: { branchId?: number; isOwner: boolean; userId?: number } | undefined,
  ): Promise<boolean> {
    const capturedRefund =
      submission.refund ??
      (submission.resolution?.kind === "IMMEDIATE_REFUND"
        ? submission.resolution
        : undefined);
    if (
      !snapshot?.branchId ||
      !snapshot.isOwner ||
      capturedRefund?.method !== "CASH" ||
      !D(capturedRefund.amount).gt(0)
    )
      return false;
    const capturedShiftId = capturedRefund.shiftId ?? null;
    if (!(await isOfflineSaleEnabled())) {
      notify.errBig(
        "العمل دون اتصال مُعطَّل على هذا الجهاز",
        "عُطِّل يدوياً من «إعدادات الجهاز» في شارة المزامنة — أعِد تفعيله ليقبل المرتجع أثناء الانقطاع.",
      );
      return false;
    }
    const gate = await assertCanCapture(D(capturedRefund.amount).toNumber(), "RETURN");
    if (!gate.ok) {
      notify.errBig(gate.reason);
      return false;
    }
    const receiptNumber = await allocateOfflineReceiptNumber(snapshot.branchId);
    const capturedByUserId =
      snapshot?.userId ?? (me.data?.id != null ? Number(me.data.id) : undefined);
    const ok = await enqueueOfflineReturn({
      payload: {
        branchId: snapshot.branchId,
        shiftId: capturedShiftId,
        invoiceId: submission.invoiceId,
        lines: submission.lines,
        refund: {
          amount: capturedRefund.amount,
          method: "CASH",
          ...(capturedShiftId != null ? { shiftId: capturedShiftId } : {}),
        },
        restock:
          submission.resolution?.kind === "IMMEDIATE_REFUND"
            ? submission.resolution.disposition === "RESTOCK"
            : (submission.restock ?? true),
        reason:
          submission.reason ??
          (submission.resolution?.kind === "IMMEDIATE_REFUND"
            ? submission.resolution.reason
            : ""),
        clientRequestId: submission.clientRequestId!,
      },
      offlineReceiptNumber: receiptNumber,
      total: capturedRefund.amount,
      capturedByUserId,
    });
    if (!ok) {
      notify.errBig(
        "تعذّر حفظ المرتجع في طابور المزامنة — لا تُسلّم النقد قبل نجاح الحفظ.",
      );
      return false;
    }
    resolveRequest(submission.clientRequestId);
    setDone(
      `التُقط المرتجع دون اتصال برقم ${receiptNumber} — يُرحَّل تلقائياً عند عودة الشبكة.`,
    );
    setQty({});
    setManualAmount(null);
    setReason("");
    setClientRequestId(crypto.randomUUID());
    return true;
  }

  const rawCreate = trpc.returns.create.useMutation({
    onMutate: () => ({
      branchId: inv?.branchId,
      isOwner: me.data?.isOwner === true,
      userId: me.data?.id != null ? Number(me.data.id) : undefined,
    }),
    onSuccess: async (res, vars) => {
      resolveRequest(vars.clientRequestId);
      const win = printWinRef.current;
      printWinRef.current = null;
      /**
       * العائدُ نوعٌ مُميَّزٌ بـ`mode` (قرار المالك ١/٩/٢٦): المالكُ يُنفَّذ مرتجعُه فوراً،
       * وغيرُه يُرسل طلباً. الشاشة تقول أيَّهما وقع — لا نصّاً واحداً يصف الحالتين.
       */
      const isExecuted =
        res.mode === "EXECUTED" ||
        (res as { status?: string }).status === "APPROVED";
      if (isExecuted) {
        const total =
          "returnedTotal" in res && res.returnedTotal
            ? ` بقيمة ${fmt(String(res.returnedTotal))} د.ع`
            : "";
        setDone(`نُفِّذ المرتجع فعلاً${total} واكتمل تحديث الفاتورة وآثاره.`);
      } else {
        setDone(
          `أُرسل طلب المرتجع #${res.requestId} للاعتماد — لم يتغيّر المخزون أو المال بعد.`,
        );
      }
      setQty({});
      setManualAmount(null);
      setReason("");
      setClientRequestId(crypto.randomUUID());
      await invalidateFinancialQueries(queryClient, inv?.branchId);
      if (isExecuted) {
        void printOrderCancellationReceipt(
          {
            ...buildExecutedReturnReceiptPayload({
              documentNumber: inv?.invoiceNumber ?? `#${inv?.id ?? ""}`,
              customerName: inv?.customerName ?? null,
              originalTotal: inv?.total ?? null,
              returnedTotal: "returnedTotal" in res ? (res.returnedTotal ?? "0") : "0",
              requestedRefundAmount: vars.refund?.amount ?? vars.resolution?.amount ?? "0",
              refundMethod: vars.refund?.method ?? vars.resolution?.method ?? null,
              pendingRefundAmount: "pendingRefundAmount" in res ? (res.pendingRefundAmount ?? "0") : "0",
              pendingRefundVoucherNumber: "pendingRefundVoucherNumber" in res ? (res.pendingRefundVoucherNumber ?? null) : null,
              reason: vars.reason ?? vars.resolution?.reason ?? "مرتجع مبيعات منفذ فوراً",
              cashierName: (me.data as { name?: string | null } | undefined)?.name ?? null,
    
            }),
          },
          ...(win ? [{ into: win }] : []),
        ).catch(() => {});
        onDone?.({
          fullyReturned: "fullyReturned" in res ? !!res.fullyReturned : false,
          returnedTotal:
            "returnedTotal" in res ? String(res.returnedTotal ?? "0") : "0",
        });
      } else {
        try { win?.close(); } catch { /* noop */ }
      }
    },
    onError: (e, submission, snapshot) => {
      if (hasUnresolvedWorkflowError(e))
        setUnresolvedRequests((previous) =>
          new Set(previous).add(submission.clientRequestId ?? "current"),
        );
      closePrintWin();
      // انقطاعُ الشبكة ≠ رفضُ أعمال: الأوّل يُلتقَط، والثاني يُعرَض. الخلطُ بينهما يبتلع
      // رفضاً مشروعاً في طابورٍ أو يُفقد نقداً خرج فعلاً.
      const isTransport =
        /Failed to fetch|NetworkError|Load failed|ERR_INTERNET_DISCONNECTED/i.test(
          e.message,
        );
      if (isTransport) {
        void captureOfflineReturn(submission, snapshot).then((captured) => {
          if (!captured) setError(e.message);
        });
        return;
      }
      setError(e.message);
    },
  });
  const create: typeof rawCreate = {
    ...rawCreate,
    mutate: (submission, opts) => {
      closePrintWin();
      if (me.data?.isOwner === true || submission.directExecution === true) {
        printWinRef.current = preopenDocumentWindow("width=420,height=760");
      }
      rawCreate.mutate(submission, opts);
    },
  };

  async function afterWithdrawal(_result?: unknown, variables?: { requestId: number }) {
    resolveRequest(clientRequestId);
    const requestId = variables?.requestId ?? pending?.id;
    if (requestId != null) setUnresolvedApprovals(previous => { const next = new Set(previous); next.delete(requestId); return next; });
    // Withdrawal starts a new intent; never reuse the bound key of the withdrawn request.
    setClientRequestId(crypto.randomUUID());
    setRailState(null);
    setError("");
    setDone("سُحب طلبك السابق — راجع البنود ثم نفّذ المرتجع الجديد.");
    await invalidateFinancialQueries(queryClient, inv?.branchId);
  }

  const withdrawControl = trpc.salesControl.withdraw.useMutation({
    onSuccess: afterWithdrawal,
    onError: (e) => setError(e.message),
  });

  const withdrawLegacy = trpc.returns.withdrawRequest.useMutation({
    onSuccess: afterWithdrawal,
    onError: (e) => setError(e.message),
  });

  async function withdrawPending() {
    if (!pending?.isMine || !canWithdrawPending) return;
    if (
      !(await confirm({
        variant: "warning",
        title: `سحب طلبي #${pending.id}`,
        description:
          "يُغلق طلبك السابق بلا حركة مخزون أو مال. تبقى اختياراتك الحالية للمراجعة قبل إرسال مرتجع جديد.",
        confirmText: "سحب طلبي",
      }))
    )
      return;
    const mutation =
      pending.source === "CONTROL" ? withdrawControl : withdrawLegacy;
    try {
      await mutation.mutateAsync({
        requestId: pending.id,
        reason: "سحب الطالب لإعادة إعداد المرتجع",
      });
    } catch {
      /* The mutation displays the server reason and leaves the pending request intact. */
    }
  }

  const rejectRequest = trpc.returns.rejectRequest.useMutation({
    onSuccess: async () => {
      if (approvingRequestId != null) {
        setUnresolvedApprovals((previous) => {
          const next = new Set(previous);
          next.delete(approvingRequestId);
          return next;
        });
      }
      setError("");
      setDone("تم رفض طلب المرتجع وتوثيق سبب الرفض.");
      await invalidateFinancialQueries(queryClient, inv?.branchId);
      onDone?.({
        fullyReturned: false,
        returnedTotal: String(inv?.returnedTotal ?? "0"),
      });
    },
    onError: (e) => setError(e.message),
  });

  async function submitRejectRequest(rejectReason: string) {
    if (!approvingRequestId) return false;
    const clean = rejectReason.trim();
    if (clean.length < 3) {
      setError("ادخل سبب رفض واضح (3 احرف على الاقل).");
      return false;
    }
    try {
      await rejectRequest.mutateAsync({ requestId: approvingRequestId, reason: clean });
      return true;
    } catch {
      return false;
    }
  }

  const withdrawing = withdrawControl.isPending || withdrawLegacy.isPending;
  return {
    unresolvedMutation: unresolvedApprovals.size > 0 || unresolvedRequests.size > 0,
    approve,
    rejectRequest,
    submitRejectRequest,
    captureOfflineReturn,
    create,
    afterWithdrawal,
    withdrawControl,
    withdrawLegacy,
    withdrawPending,
    withdrawing,
  };
}
