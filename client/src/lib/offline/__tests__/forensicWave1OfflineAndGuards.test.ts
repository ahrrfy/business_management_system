import { createRequire } from "node:module";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { OfflineOutboxItem, OfflineProfileRow } from "../db";

const storage = vi.hoisted(() => ({
  meta: new Map<string, string>(),
  rows: new Map<string, OfflineOutboxItem>(),
  profile: null as OfflineProfileRow | null,
  key: null as CryptoKey | null,
  tail: Promise.resolve(),
  transport: vi.fn(),
}));

vi.mock("@/lib/offline/db", () => ({
  getMeta: async (k: string) => storage.meta.get(k) ?? null,
  setMeta: async (k: string, v: string) => {
    storage.meta.set(k, v);
  },
  offlineDb: {
    meta: {
      get: async (key: string) => {
        const val = storage.meta.get(key);
        return val === undefined ? undefined : { key, value: val };
      },
      put: async ({ key, value }: { key: string; value: string }) => {
        storage.meta.set(key, value);
      },
      delete: async (key: string) => {
        storage.meta.delete(key);
      },
    },
    profile: {
      get: async () => (storage.profile ? structuredClone(storage.profile) : undefined),
      put: async (row: OfflineProfileRow) => {
        storage.profile = structuredClone(row);
      },
    },
    keys: {
      get: async () => (storage.key ? { key: storage.key } : undefined),
      put: async ({ key }: { key: CryptoKey }) => {
        storage.key = key;
      },
    },
    outbox: {
      add: async (row: OfflineOutboxItem) => {
        storage.rows.set(row.clientRequestId, structuredClone(row));
      },
      get: async (key: string) => structuredClone(storage.rows.get(key)),
      update: async (key: string, patch: Partial<OfflineOutboxItem>) => {
        const row = storage.rows.get(key);
        if (row) storage.rows.set(key, { ...row, ...patch });
      },
      where: (field: keyof OfflineOutboxItem) => {
        const match = (values: unknown[]) => ({
          toArray: async () =>
            structuredClone(
              Array.from(storage.rows.values()).filter((r) => values.includes(r[field])),
            ),
        });
        return {
          equals: (v: unknown) => match([v]),
          anyOf: (...vs: unknown[]) => match(vs),
        };
      },
    },
    transaction: async (_mode: string, _table: unknown, run: () => Promise<unknown>) => {
      const prev = storage.tail;
      let release!: () => void;
      storage.tail = new Promise<void>((r) => {
        release = r;
      });
      await prev;
      try {
        return await run();
      } finally {
        release();
      }
    },
  },
}));

vi.mock("@/lib/trpc", () => ({
  trpc: {
    invoicePrinting: {
      requestPrint: { useMutation: () => ({ mutateAsync: vi.fn() }) },
      requestReprint: { useMutation: () => ({ mutateAsync: vi.fn() }) },
    },
  },
}));
vi.mock("@/lib/printing/print", () => ({ printReceipt: storage.transport }));
vi.mock("@/lib/printing/brand", () => ({ releaseReservedPrintWindow: vi.fn() }));
vi.mock("@/components/pos/posShared", () => ({
  buildBrandedReceipt: (value: unknown) => value,
}));
vi.mock("@/lib/offline/catalogSync", () => ({
  getLastSyncAt: async () => new Date().toISOString(),
}));
vi.mock("virtual:pwa-register", () => ({ registerSW: vi.fn() }));

import {
  clearOfflinePermSnapshot,
  resolveOfflinePermSnapshot,
  saveOfflinePermSnapshot,
} from "../pinLock";
import { enqueueOfflineSale, setActiveOfflineCaptureGrant } from "../outbox";
import {
  isTemporaryOfflineReceiptSnapshotAllowed,
  useInvoiceReceiptPrinter,
} from "@/hooks/useInvoiceReceiptPrinter";
import { shouldRegisterPwaServiceWorker } from "@/components/PwaUpdateManager";

type GuardStripMod = {
  stripComments: (source: string) => string;
  countCodeLines: (source: string) => number;
  detectOpenBalancePredicate: (source: string) => number;
  detectLocalVocabDicts: (source: string) => number;
};

const loadGuardModule = (relPath: string): Promise<GuardStripMod> =>
  import(/* @vite-ignore */ new URL(relPath, import.meta.url).href) as Promise<GuardStripMod>;

const nodeRequire = createRequire(import.meta.url);
type JsdomModule = {
  JSDOM: new (html: string, opts?: { url?: string }) => {
    window: Window & typeof globalThis;
  };
};

beforeEach(async () => {
  const { JSDOM } = nodeRequire("jsdom") as JsdomModule;
  const dom = new JSDOM("<!doctype html><html><body></body></html>", {
    url: "https://srv1548487.hstgr.cloud/pos",
  });
  vi.stubGlobal("window", dom.window);
  vi.stubGlobal("document", dom.window.document);
  vi.stubGlobal("localStorage", dom.window.localStorage);
  vi.stubGlobal("sessionStorage", dom.window.sessionStorage);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  storage.meta.clear();
  storage.rows.clear();
  storage.profile = null;
  storage.transport.mockReset().mockResolvedValue({ ok: true, via: "browser" });
  await clearOfflinePermSnapshot();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("W-04 TypeScript JSX scanner stripComments across quality guards", () => {
  it('preserves code lines and JSX attributes containing "image/*" followed by later comments', async () => {
    const [pageSizeGuard, frictionGuard, vocabGuard] = await Promise.all([
      loadGuardModule("../../../../../scripts/check-page-size.mjs"),
      loadGuardModule("../../../../../scripts/check-friction.mjs"),
      loadGuardModule("../../../../../scripts/check-vocabulary.mjs"),
    ]);
    const jsxWithImageWildcard = [
      "export default function UploadBox() {",
      '  const acceptMime = "image/*"; // inline trailing comment',
      "  const open = total - paidAmount - returnedTotal;",
      '  const M = { CASH: "نقدي", CARD: "بطاقة", TRANSFER: "تحويل", WALLET: "محفظة" };',
      "  try {",
      "    run();",
      "  } catch {",
      "    /* multi-line",
      "       block comment */",
      "  }",
      "  return (",
      "    <div>",
      "      Don't swallow JSX apostrophes",
      '      <input type="file" accept="image/*" />',
      "      {/* multi-line",
      "          jsx comment */}",
      "    </div>",
      "  );",
      "}",
    ].join("\n");

    for (const strip of [
      pageSizeGuard.stripComments,
      frictionGuard.stripComments,
      vocabGuard.stripComments,
    ]) {
      const stripped = strip(jsxWithImageWildcard);
      expect(stripped.split("\n")).toHaveLength(jsxWithImageWildcard.split("\n").length);
      expect(stripped).toContain('accept="image/*"');
      expect(stripped).toContain("paidAmount - returnedTotal");
      expect(stripped).not.toContain("inline trailing comment");
      expect(stripped).not.toContain("block comment");
      expect(stripped).not.toContain("jsx comment");
    }

    expect(pageSizeGuard.countCodeLines(jsxWithImageWildcard)).toBe(15);
    expect(frictionGuard.detectOpenBalancePredicate(jsxWithImageWildcard)).toBe(1);
    expect(vocabGuard.detectLocalVocabDicts(jsxWithImageWildcard)).toBe(1);
  });
});

describe("C-04 offline cold-reload canonical receipt print gate & capturedByUserId binding", () => {
  it("allows temporary offline receipt print after cold reload for authorized canonical cashier while blocking unauthorized operations", async () => {
    await saveOfflinePermSnapshot({
      userId: 42,
      branchId: 3,
      role: "cashier",
      isOwner: false,
      permissionsOverride: null,
      operationPolicyEnabled: true,
      resolvedOperationPolicy: {
        version: 1,
        grants: {
          "operation.invoicePrinting.requestPrint": true,
          "operation.invoicePrinting.requestReprint": false,
        },
      },
      canCreateRetailSale: true,
    });
    storage.meta.set(
      "invoicePrintPolicyMode",
      JSON.stringify({ userId: 42, canonical: true }),
    );

    const resolved = await resolveOfflinePermSnapshot(42, 3);
    expect(
      isTemporaryOfflineReceiptSnapshotAllowed(resolved, "invoicePrinting.requestPrint"),
    ).toBe(true);
    expect(
      isTemporaryOfflineReceiptSnapshotAllowed(resolved, "invoicePrinting.requestReprint"),
    ).toBe(false);

    let printer: ReturnType<typeof useInvoiceReceiptPrinter>;
    function ColdReloadHarness() {
      printer = useInvoiceReceiptPrinter(undefined, 42);
      return null;
    }
    const root = createRoot(document.createElement("div"));
    try {
      await act(async () => root.render(React.createElement(ColdReloadHarness)));
      // First print of temporary offline receipt (invoiceId: 0) succeeds after cold reload (!user)
      await expect(
        printer!.printAuthorizedReceiptData({ invoiceId: 0 } as never, false),
      ).resolves.toMatchObject({ ok: true });
      expect(storage.transport).toHaveBeenCalledTimes(1);

      // Reprint remains denied when canonical policy sets requestReprint: false
      await expect(
        printer!.printAuthorizedReceiptData({ invoiceId: 0 } as never, true),
      ).rejects.toThrow("تعذّر التحقق من صلاحية طباعة الإيصال المؤقت");
      expect(storage.transport).toHaveBeenCalledTimes(1);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("blocks unauthorized canonical users and expired canonical snapshots after cold reload while allowing canonical owners", async () => {
    await saveOfflinePermSnapshot({
      userId: 77,
      branchId: 1,
      role: "cashier",
      isOwner: false,
      permissionsOverride: null,
      operationPolicyEnabled: true,
      resolvedOperationPolicy: { version: 1, grants: {} },
      canCreateRetailSale: false,
    });
    storage.meta.set(
      "invoicePrintPolicyMode",
      JSON.stringify({ userId: 77, canonical: true }),
    );

    let printer: ReturnType<typeof useInvoiceReceiptPrinter>;
    let activeOfflineUserId = 77;
    function Harness() {
      printer = useInvoiceReceiptPrinter(undefined, activeOfflineUserId);
      return null;
    }
    const root = createRoot(document.createElement("div"));
    try {
      await act(async () => root.render(React.createElement(Harness)));
      await expect(
        printer!.printAuthorizedReceiptData({ invoiceId: 0 } as never, false),
      ).rejects.toThrow("تعذّر التحقق من صلاحية طباعة الإيصال المؤقت");

      // Cleared/revoked canonical snapshot must also fail closed even with meta present
      await clearOfflinePermSnapshot();
      await expect(
        printer!.printAuthorizedReceiptData({ invoiceId: 0 } as never, false),
      ).rejects.toThrow("تعذّر التحقق من صلاحية طباعة الإيصال المؤقت");

      // Canonical owner snapshot (saved with resolvedOperationPolicy: null by usePOSOfflineBoot) succeeds
      activeOfflineUserId = 1;
      await saveOfflinePermSnapshot({
        userId: 1,
        branchId: null,
        role: "admin",
        isOwner: true,
        permissionsOverride: null,
        operationPolicyEnabled: true,
        resolvedOperationPolicy: null,
        canCreateRetailSale: true,
      });
      await act(async () => root.render(React.createElement(Harness)));
      await expect(
        printer!.printAuthorizedReceiptData({ invoiceId: 0 } as never, true),
      ).resolves.toMatchObject({ ok: true });
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("binds enqueueOfflineSale to explicit capturedByUserId without reading mutable offlineDb.profile", async () => {
    const now = Date.now();
    await setActiveOfflineCaptureGrant({
      version: 4,
      keyId: "k1",
      grantId: "a1b2c3d4e5f60718293a4b5c6d7e8f90",
      userId: 42,
      branchId: 2,
      shiftId: 15,
      issuedAt: new Date(now).toISOString(),
      issuedAtServerMs: now,
      expiresAtServerMs: now + 48 * 3600_000,
      captureKeyHex: "b7".repeat(32),
      grantToken: "c8".repeat(32),
    });

    storage.profile = {
      key: "profile",
      companyId: 1,
      userId: 999,
      name: "حساب آخر في الملف المحلي",
      role: "cashier",
      branchId: 2,
      pinSalt: null,
      pinHash: null,
      savedAt: "2026-12-10T00:00:00.000Z",
    };

    const basePayload = {
      branchId: 2,
      shiftId: 15,
      priceTier: "RETAIL" as const,
      lines: [{ variantId: 10, productUnitId: 10, quantity: "1", unitPriceOverride: "1000.00" }],
      payment: { amount: "1000.00", method: "CASH" as const },
      cashRoundIQD: true,
    };

    // Without explicit capturedByUserId, fallback to mutated profile (userId 999) mismatches user 42's grant
    const fallbackOk = await enqueueOfflineSale({
      payload: { ...basePayload, clientRequestId: "req-fallback-mutated-profile" },
      offlineReceiptNumber: "OFF-2-dev-0",
      total: "1000.00",
    });
    expect(fallbackOk).toBe(false);

    // With explicit capturedByUserId: 42, capture succeeds and binds directly to user 42
    const ok = await enqueueOfflineSale({
      payload: { ...basePayload, clientRequestId: "req-explicit-user-42" },
      offlineReceiptNumber: "OFF-2-dev-1",
      total: "1000.00",
      capturedByUserId: 42,
    });

    expect(ok).toBe(true);
    expect(storage.rows.get("req-explicit-user-42")?.capturedByUserId).toBe(42);
  });
});

describe("W-05 standalone storefront sw.js registration gate", () => {
  it("enables deferred SW registration for new visitors on public storefront and internal surfaces when serviceWorker is supported", () => {
    expect(
      shouldRegisterPwaServiceWorker({
        hostname: "alarabiya.online",
        pathname: "/store",
        hasServiceWorker: true,
      }),
    ).toBe(true);
    expect(
      shouldRegisterPwaServiceWorker({
        hostname: "alarabiya.online",
        pathname: "/",
        hasServiceWorker: true,
      }),
    ).toBe(true);
    expect(
      shouldRegisterPwaServiceWorker({
        hostname: "srv1548487.hstgr.cloud",
        pathname: "/pos",
        hasServiceWorker: true,
      }),
    ).toBe(true);
    expect(
      shouldRegisterPwaServiceWorker({
        hostname: "alarabiya.online",
        pathname: "/store",
        hasServiceWorker: false,
      }),
    ).toBe(false);
  });
});
