// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PreflightSaleIntentV4 } from "@/lib/offline/outbox";

const state = vi.hoisted(() => ({
  intents: new Map<string, PreflightSaleIntentV4>(),
  liveIds: new Set<string>(),
  lookup: vi.fn(),
  errBig: vi.fn(),
  ok: vi.fn(),
  warn: vi.fn(),
  nextUuidSeq: 1,
}));

vi.mock("@/lib/countQueue", () => ({
  newClientRequestId: () => `rotated-req-${state.nextUuidSeq++}`,
}));

vi.mock("@/lib/notify", () => ({
  notify: {
    errBig: state.errBig,
    ok: state.ok,
    warn: state.warn,
  },
}));

vi.mock("@/lib/offline/db", () => ({
  offlineDb: {
    outbox: { get: async () => undefined },
  },
}));

vi.mock("@/lib/offline/outbox", () => ({
  clearPreflightSaleIntent: vi.fn(async (id: string) => {
    state.liveIds.delete(id);
    state.intents.delete(id);
    return true;
  }),
  listRecoverablePreflightSaleIntents: vi.fn(
    async (opts?: { branchId?: number | null; viewerUserId?: number | null }) => {
      const intents: PreflightSaleIntentV4[] = [];
      for (const rec of Array.from(state.intents.values())) {
        if (opts?.branchId != null && rec.branchId !== opts.branchId) continue;
        if (rec.status === "IN_FLIGHT" && state.liveIds.has(rec.clientRequestId)) continue;
        intents.push(rec);
      }
      return {
        intents,
        foreignOwnerPendingCount: 0,
        activeInOtherTabCount: 0,
        earliestOtherTabLeaseExpiryMs: null,
      };
    },
  ),
  markPreflightIntentLiveInMemory: vi.fn((id: string) => {
    state.liveIds.add(id);
  }),
  sanitizeSaleInputForPreflightPersistence: vi.fn(
    async (saleInput: Record<string, unknown>) => ({
      sanitizedSaleInput: saleInput,
      hadManagerApprovalAtSubmit: Boolean(saleInput.managerApproval),
      semanticPayloadSha256: "a".repeat(64),
    }),
  ),
  unmarkPreflightIntentLiveInMemory: vi.fn((id: string) => {
    state.liveIds.delete(id);
  }),
  markPreflightSaleIntentUnconfirmed: vi.fn(async (id: string, failureReason: string) => {
    state.liveIds.delete(id);
    const cur = state.intents.get(id);
    if (!cur) return null;
    const next: PreflightSaleIntentV4 = {
      ...cur,
      status: "UNCONFIRMED_SERVER_OUTCOME",
      failureReason,
      updatedAtMs: Date.now(),
      revision: cur.revision + 1,
    };
    state.intents.set(id, next);
    return next;
  }),
  recordPreflightSaleIntent: vi.fn(
    async (input: {
      clientRequestId: string;
      tabId: number;
      branchId: number;
      shiftId: number;
      capturedByUserId: number;
      total: string;
      saleInput: Record<string, unknown>;
      receiptContext?: Record<string, unknown> | null;
    }) => {
      const now = Date.now();
      state.intents.set(input.clientRequestId, {
        clientRequestId: input.clientRequestId,
        tabId: input.tabId,
        branchId: input.branchId,
        shiftId: input.shiftId,
        capturedByUserId: input.capturedByUserId,
        total: input.total,
        hadManagerApprovalAtSubmit: Boolean(input.saleInput.managerApproval),
        semanticPayloadSha256: "a".repeat(64),
        saleInput: input.saleInput,
        receiptContext: input.receiptContext ?? null,
        ownerTabInstanceId: "tab-1",
        liveLeaseUntilMs: now + 15_000,
        commercialPayloadUnavailable: false,
        createdAtIso: new Date(now).toISOString(),
        updatedAtMs: now,
        revision: 1,
        status: "IN_FLIGHT",
        clearedAtMs: null,
        failureReason: null,
      });
      return true;
    },
  ),
}));

import { POSUnconfirmedSaleBanner } from "../POSUnconfirmedSaleBanner";
import {
  AUTO_SAME_KEY_REPLAY_MAX_AGE_MS,
  isAmbiguousPreflightTransportError,
  isLegacyPost4xxStuckIntent,
  isManagerApprovalPromptSaleError,
  shouldAutoReplayUnconfirmedIntent,
  usePOSPreflightReconciliation,
} from "../usePOSPreflightReconciliation";

describe("POS preflight reconciliation & anti-deadlock state machine", () => {
  let root: Root | null = null;
  let container: HTMLDivElement | null = null;
  let api: ReturnType<typeof usePOSPreflightReconciliation>;
  const patchTab = vi.fn();
  const setCreditPrompt = vi.fn();
  const setSaleError = vi.fn();
  const setLastInv = vi.fn();
  const releaseReservedPrintWindow = vi.fn();
  const onTriggerSameKeyReplay = vi.fn();

  function Harness(props: { offline?: boolean; isSalePending?: boolean }) {
    const utils = React.useMemo(
      () =>
        ({
          offline: {
            lookupPreflightSaleOutcome: {
              fetch: state.lookup,
            },
          },
        }) as unknown as Parameters<typeof usePOSPreflightReconciliation>[0]["utils"],
      [],
    );
    api = usePOSPreflightReconciliation({
      branchId: 1,
      offline: props.offline ?? false,
      viewerUserId: 35,
      hasAuthenticatedUser: true,
      viewerCanAdminReconcile: false,
      isSalePending: props.isSalePending ?? false,
      utils,
      setLastInv,
      patchTab,
      setCreditPrompt,
      setSaleError,
      releaseReservedPrintWindow,
      onTriggerSameKeyReplay,
    });
    return (
      <POSUnconfirmedSaleBanner
        unconfirmedSaleIntents={api.unconfirmedSaleIntents}
        foreignOwnerPendingCount={api.foreignOwnerPendingCount}
        activeInOtherTabCount={api.activeInOtherTabCount}
        canServerFence={!(props.offline ?? false)}
        canReplayPrimaryIntent={api.canReplayPrimaryIntent}
        isReplaying={props.isSalePending ?? false}
        onFenceIntent={(intent) => void api.fenceAndCancelUnconfirmedIntent(intent)}
        onReplayIntent={(intent) => api.replayUnconfirmedIntentManually(intent)}
      />
    );
  }

  async function flushMicrotasks() {
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await new Promise((r) => setTimeout(r, 20));
    });
  }

  beforeEach(() => {
    vi.stubGlobal("React", React);
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.clearAllMocks();
    state.intents.clear();
    state.liveIds.clear();
    state.nextUuidSeq = 1;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root?.unmount();
      });
    }
    container?.remove();
    root = null;
    container = null;
  });

  it("classifies transport vs definitive 4xx errors and manager prompts accurately", () => {
    expect(isAmbiguousPreflightTransportError(null)).toBe(true);
    expect(isAmbiguousPreflightTransportError({})).toBe(true);
    expect(isAmbiguousPreflightTransportError({ code: "INTERNAL_SERVER_ERROR", httpStatus: 500 })).toBe(true);
    expect(isAmbiguousPreflightTransportError({ code: "TIMEOUT", httpStatus: 408 })).toBe(true);
    expect(isAmbiguousPreflightTransportError({ code: "BAD_REQUEST", httpStatus: 400 })).toBe(false);
    expect(isAmbiguousPreflightTransportError({ code: "PRECONDITION_FAILED", httpStatus: 412 })).toBe(false);
    expect(isAmbiguousPreflightTransportError({ code: "FORBIDDEN", httpStatus: 403 })).toBe(false);

    expect(isManagerApprovalPromptSaleError("الوردية مغلقة — لا يمكن ترحيل بيع إليها")).toBe(false);
    expect(isManagerApprovalPromptSaleError("بيع بأقل من التكلفة يتطلب موافقة مدير.")).toBe(true);
    expect(isManagerApprovalPromptSaleError("البيع الاجل يتجاوز السقف التشغيلي — يتطلب موافقة مدير")).toBe(true);

    expect(
      isLegacyPost4xxStuckIntent({
        failureReason: "تعذّر إثبات نتيجة الطلب الأصلي على الخادم بعد رد غير حاسم",
      }),
    ).toBe(true);
    expect(
      isLegacyPost4xxStuckIntent({
        failureReason: "انقطع الرد من الخادم ولا تقبل هذه العملية الالتقاط دون اتصال",
      }),
    ).toBe(false);
  });

  it("clears preflight intent immediately on definitive 4xx uncommitted rejection without showing unconfirmed banner", async () => {
    state.lookup.mockResolvedValue({ outcome: "UNKNOWN" });
    await act(async () => {
      root!.render(<Harness />);
    });
    await flushMicrotasks();

    await act(async () => {
      await api.recordAndDispatchPreflightSale({
        clientRequestId: "req-4xx-stock",
        tabId: 2,
        shiftId: 1697,
        total: "15000.00",
        saleInput: { branchId: 1, shiftId: 1697, lines: [{ variantId: 1, quantity: "1" }] },
        onPersistFailed: vi.fn(),
        dispatch: () => {
          api.handleMutationError({
            err: {
              data: { code: "PRECONDITION_FAILED", httpStatus: 412 },
              message: "الوردية مغلقة — لا يمكن ترحيل بيع إليها بعد الإقفال.",
            },
            reqId: "req-4xx-stock",
            tabId: 2,
            offlineCapturable: false,
            captureOfflineSale: async () => false,
            clearPendingSaleCtx: vi.fn(),
          });
        },
      });
    });
    await flushMicrotasks();

    expect(setCreditPrompt).not.toHaveBeenCalled();
    expect(setSaleError).toHaveBeenCalledWith(
      "الوردية مغلقة — لا يمكن ترحيل بيع إليها بعد الإقفال.",
    );
    expect(state.intents.has("req-4xx-stock")).toBe(false);
    expect(api.hasBlockingConflict).toBe(false);
    expect(patchTab).toHaveBeenCalledWith(2, { clientRequestId: "rotated-req-1" });
    expect(container!.querySelector('[data-testid="pos-unconfirmed-sale-banner"]')).toBeNull();
  });

  it("opens manager credit prompt on genuine approval error while clearing uncommitted preflight lock", async () => {
    state.lookup.mockResolvedValue({ outcome: "UNKNOWN" });
    await act(async () => {
      root!.render(<Harness />);
    });
    await flushMicrotasks();

    await act(async () => {
      await api.recordAndDispatchPreflightSale({
        clientRequestId: "req-credit-gate",
        tabId: 1,
        shiftId: 1697,
        total: "50000.00",
        saleInput: { branchId: 1, shiftId: 1697, lines: [{ variantId: 1, quantity: "1" }] },
        onPersistFailed: vi.fn(),
        dispatch: () => {
          api.handleMutationError({
            err: {
              data: { code: "FORBIDDEN", httpStatus: 403 },
              message: "بيع بأقل من التكلفة يتطلب موافقة مدير.",
            },
            reqId: "req-credit-gate",
            tabId: 1,
            offlineCapturable: false,
            captureOfflineSale: async () => false,
            clearPendingSaleCtx: vi.fn(),
          });
        },
      });
    });
    await flushMicrotasks();

    expect(setCreditPrompt).toHaveBeenCalledWith("بيع بأقل من التكلفة يتطلب موافقة مدير.");
    expect(state.intents.has("req-credit-gate")).toBe(false);
    expect(api.hasBlockingConflict).toBe(false);
  });

  it("self-heals legacy post-4xx stuck intents (e.g. ccad0f0f-d1bd-499a-8545-6156e08906f7) automatically via server fence", async () => {
    const stuckId = "ccad0f0f-d1bd-499a-8545-6156e08906f7";
    const sixHoursAgo = Date.now() - 6 * 3600_000;
    state.intents.set(stuckId, {
      clientRequestId: stuckId,
      tabId: 1,
      branchId: 1,
      shiftId: 1697,
      capturedByUserId: 35,
      total: "25000.00",
      hadManagerApprovalAtSubmit: false,
      semanticPayloadSha256: "b".repeat(64),
      saleInput: { branchId: 1, shiftId: 1697, lines: [{ variantId: 9, quantity: "1" }] },
      receiptContext: null,
      ownerTabInstanceId: "old-tab",
      liveLeaseUntilMs: 0,
      commercialPayloadUnavailable: false,
      createdAtIso: new Date(sixHoursAgo).toISOString(),
      updatedAtMs: sixHoursAgo,
      revision: 2,
      status: "UNCONFIRMED_SERVER_OUTCOME",
      clearedAtMs: null,
      failureReason: "تعذّر إثبات نتيجة الطلب الأصلي على الخادم بعد رد غير حاسم",
    });

    state.lookup
      .mockResolvedValueOnce({ outcome: "UNKNOWN" })
      .mockResolvedValueOnce({ outcome: "FENCED_NOT_COMMITTED" });

    await act(async () => {
      root!.render(<Harness />);
    });
    await flushMicrotasks();

    expect(onTriggerSameKeyReplay).not.toHaveBeenCalled();
    expect(state.lookup).toHaveBeenNthCalledWith(1, {
      branchId: 1,
      clientRequestId: stuckId,
      expectedSemanticSha256: "b".repeat(64),
      mode: "OBSERVE",
    });
    expect(state.lookup).toHaveBeenNthCalledWith(2, {
      branchId: 1,
      clientRequestId: stuckId,
      expectedSemanticSha256: "b".repeat(64),
      mode: "FENCE_IF_UNCOMMITTED",
    });
    expect(state.intents.has(stuckId)).toBe(false);
    expect(api.hasBlockingConflict).toBe(false);
    expect(container!.querySelector('[data-testid="pos-unconfirmed-sale-banner"]')).toBeNull();
  });

  it("does not silently auto-replay stale (> 90s) network-dropped intents, exposing manual replay & fence buttons instead", async () => {
    const staleId = "stale-network-drop-1";
    const tenMinAgo = Date.now() - (AUTO_SAME_KEY_REPLAY_MAX_AGE_MS + 500_000);
    const staleIntent: PreflightSaleIntentV4 = {
      clientRequestId: staleId,
      tabId: 1,
      branchId: 1,
      shiftId: 1697,
      capturedByUserId: 35,
      total: "12000.00",
      hadManagerApprovalAtSubmit: false,
      semanticPayloadSha256: "c".repeat(64),
      saleInput: { branchId: 1, shiftId: 1697, lines: [{ variantId: 5, quantity: "1" }] },
      receiptContext: null,
      ownerTabInstanceId: "old-tab",
      liveLeaseUntilMs: 0,
      commercialPayloadUnavailable: false,
      createdAtIso: new Date(tenMinAgo).toISOString(),
      updatedAtMs: tenMinAgo,
      revision: 2,
      status: "UNCONFIRMED_SERVER_OUTCOME",
      clearedAtMs: null,
      failureReason: "انقطع الرد من الخادم ولا تقبل هذه العملية الالتقاط دون اتصال",
    };
    expect(
      shouldAutoReplayUnconfirmedIntent({
        intent: staleIntent,
        viewerUserId: 35,
        alreadyAttempted: false,
      }),
    ).toBe(false);

    state.intents.set(staleId, staleIntent);
    state.lookup.mockResolvedValue({ outcome: "UNKNOWN" });

    await act(async () => {
      root!.render(<Harness />);
    });
    await flushMicrotasks();

    expect(onTriggerSameKeyReplay).not.toHaveBeenCalled();
    expect(container!.querySelector('[data-testid="pos-unconfirmed-sale-banner"]')).not.toBeNull();
    const replayBtn = container!.querySelector(
      '[data-testid="pos-replay-unconfirmed-sale-btn"]',
    ) as HTMLButtonElement | null;
    const fenceBtn = container!.querySelector(
      '[data-testid="pos-fence-unconfirmed-sale-btn"]',
    ) as HTMLButtonElement | null;
    expect(replayBtn).not.toBeNull();
    expect(fenceBtn).not.toBeNull();

    await act(async () => {
      replayBtn!.click();
    });
    expect(onTriggerSameKeyReplay).toHaveBeenCalledWith(staleIntent);
  });

  it("passes expectedSemanticSha256 on error lookup and preserves unsold cart on semantic CONFLICT", async () => {
    state.lookup.mockRejectedValueOnce({
      data: { code: "CONFLICT", httpStatus: 409 },
      message: "تعارض في البصمة الدلالية للفاتورة الملتزمة",
    });

    await act(async () => {
      root!.render(<Harness />);
    });
    await flushMicrotasks();

    await act(async () => {
      await api.recordAndDispatchPreflightSale({
        clientRequestId: "reused-req-id-1",
        tabId: 3,
        shiftId: 1697,
        total: "42000.00",
        saleInput: { branchId: 1, shiftId: 1697, lines: [{ variantId: 77, quantity: "2" }] },
        onPersistFailed: vi.fn(),
        dispatch: () => {
          api.handleMutationError({
            err: {
              data: { code: "CONFLICT", httpStatus: 409 },
              message: "تعارض في البصمة الدلالية للطلب المكرر",
            },
            reqId: "reused-req-id-1",
            tabId: 3,
            offlineCapturable: false,
            captureOfflineSale: async () => false,
            clearPendingSaleCtx: vi.fn(),
          });
        },
      });
    });
    await flushMicrotasks();

    expect(state.lookup).toHaveBeenCalledWith({
      branchId: 1,
      clientRequestId: "reused-req-id-1",
      expectedSemanticSha256: "a".repeat(64),
      mode: "OBSERVE",
    });
    expect(setLastInv).not.toHaveBeenCalled();
    expect(patchTab).not.toHaveBeenCalledWith(
      3,
      expect.objectContaining({ cart: [] }),
    );
    expect(patchTab).toHaveBeenCalledWith(3, { clientRequestId: "rotated-req-1" });
    expect(state.intents.has("reused-req-id-1")).toBe(false);
    expect(api.hasBlockingConflict).toBe(false);
  });

  it("blocks premature retries while slow post-rejection lookup is in flight", async () => {
    let resolveLookup!: (v: { outcome: "UNKNOWN" }) => void;
    state.lookup.mockImplementationOnce(
      () =>
        new Promise<{ outcome: "UNKNOWN" }>((resolve) => {
          resolveLookup = resolve;
        }),
    );

    await act(async () => {
      root!.render(<Harness />);
    });
    await flushMicrotasks();

    await act(async () => {
      await api.recordAndDispatchPreflightSale({
        clientRequestId: "slow-lookup-req-1",
        tabId: 1,
        shiftId: 1697,
        total: "18000.00",
        saleInput: { branchId: 1, shiftId: 1697, lines: [{ variantId: 12, quantity: "1" }] },
        onPersistFailed: vi.fn(),
        dispatch: () => {
          api.handleMutationError({
            err: {
              data: { code: "BAD_REQUEST", httpStatus: 400 },
              message: "الكمية المطلوبة غير متوفرة",
            },
            reqId: "slow-lookup-req-1",
            tabId: 1,
            offlineCapturable: false,
            captureOfflineSale: async () => false,
            clearPendingSaleCtx: vi.fn(),
          });
        },
      });
    });

    expect(api.isVerifyingRejection).toBe(true);
    expect(api.hasBlockingConflict).toBe(true);

    await act(async () => {
      resolveLookup({ outcome: "UNKNOWN" });
    });
    await flushMicrotasks();

    expect(api.isVerifyingRejection).toBe(false);
    expect(api.hasBlockingConflict).toBe(false);
    expect(state.intents.has("slow-lookup-req-1")).toBe(false);
  });
});
