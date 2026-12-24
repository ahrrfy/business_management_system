// @vitest-environment jsdom
import React, { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  byBarcodeFetch: vi.fn(),
  warn: vi.fn(),
  err: vi.fn(),
  ok: vi.fn(),
  scannerHandler: null as ((raw: string) => Promise<void> | void) | null,
}));

vi.mock("@/hooks/useBarcodeScanner", () => ({
  useBarcodeScanner: (handler: (raw: string) => Promise<void> | void) => {
    mocks.scannerHandler = handler;
  },
}));

vi.mock("@/lib/offline/catalogSync", () => ({
  getLastSyncAt: async () => null,
  offlineFindByBarcode: async () => null,
  offlineSearchCatalog: async () => [],
}));

vi.mock("@/lib/notify", () => ({
  notify: {
    warn: mocks.warn,
    err: mocks.err,
    ok: mocks.ok,
  },
}));

vi.mock("@/lib/trpc", () => ({
  trpc: {
    useUtils: () => ({
      catalog: {
        byBarcode: {
          fetch: mocks.byBarcodeFetch,
        },
      },
    }),
    catalog: {
      posList: {
        useQuery: () => ({ data: [], isFetching: false }),
      },
    },
  },
}));

import { usePOSCatalogSearch } from "../usePOSCatalogSearch";
import type { PosRow } from "../posShared";

const SAMPLE_ROW = {
  productId: 101,
  variantId: 202,
  productUnitId: 303,
  productName: "دفتر عربي 100 ورقة",
  unitName: "قطعة",
  barcode: "6281000000123",
  price: "1500.00",
} as unknown as PosRow;

describe("usePOSCatalogSearch mount-to-ready & tab-switch regression", () => {
  let root: Root;
  let container: HTMLDivElement;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.clearAllMocks();
    mocks.scannerHandler = null;
    mocks.byBarcodeFetch.mockResolvedValue(SAMPLE_ROW);
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  it("never freezes on initial Render #1 !durable.ready closure when durable.ready becomes true without changing customerId/branchId", async () => {
    let latestApi!: ReturnType<typeof usePOSCatalogSearch>;
    let setReady!: (ready: boolean) => void;
    let setLocked!: (locked: boolean) => void;
    const addedByTab: Record<number, PosRow[]> = { 1: [], 2: [] };
    let selectedCustId: number | null = null;
    let setActiveTab!: (id: number) => void;
    let resolveReadyGate!: (state: { locked: boolean }) => void;
    const readyGate = new Promise<{ locked: boolean }>((resolve) => {
      resolveReadyGate = resolve;
    });

    function PosMountHarness() {
      const [search, setSearch] = useState("");
      const [ready, updateReady] = useState(false);
      const [locked, updateLocked] = useState(false);
      const [activeTab, updateTab] = useState(1);
      setReady = updateReady;
      setLocked = updateLocked;
      setActiveTab = updateTab;

      const guardedAddRow = (row: PosRow) => {
        if (locked) {
          mocks.warn("استكمل العملية الرقمية المحفوظة في هذا التبويب أو انتقل لتبويب آخر");
          return;
        }
        if (!ready) {
          void readyGate.then(({ locked: gateLocked }) => {
            if (gateLocked) mocks.warn("استكمل العملية الرقمية المحفوظة في هذا التبويب أو انتقل لتبويب آخر");
            else addedByTab[activeTab].push(row);
          });
          return;
        }
        addedByTab[activeTab].push(row);
      };

      latestApi = usePOSCatalogSearch({
        search,
        setSearch,
        branchId: 1,
        effectiveTier: "RETAIL",
        customerId: null,
        offline: false,
        addRow: guardedAddRow,
        setCustId: (id) => {
          if (locked) {
            mocks.warn("استكمل العملية الرقمية المحفوظة في هذا التبويب أو انتقل لتبويب آخر");
            return;
          }
          selectedCustId = id;
        },
        scannerEnabled: !locked,
      });
      return null;
    }

    // Render #1: durable.ready is FALSE (IndexedDB still reading), customerId is null
    await act(async () => {
      root.render(<PosMountHarness />);
    });

    // Simulate IndexedDB finishing milliseconds later: ready flips true while [branchId, effectiveTier, customerId, offline] DO NOT CHANGE
    await act(async () => {
      setReady(true);
      resolveReadyGate({ locked: false });
    });

    // 1) F2 barcode lookup must add product to Tab 1 without warning toast
    await act(async () => {
      await latestApi.lookupBarcode("6281000000123");
    });
    expect(mocks.warn).not.toHaveBeenCalled();
    expect(addedByTab[1]).toHaveLength(1);

    // 2) USB HID scanner must also add product and select customer barcode cleanly
    await act(async () => {
      await mocks.scannerHandler?.("6281000000123");
      await mocks.scannerHandler?.("CUST-42");
    });
    expect(mocks.warn).not.toHaveBeenCalled();
    expect(addedByTab[1]).toHaveLength(2);
    expect(selectedCustId).toBe(42);

    // 3) Lock Tab 1 -> scan on Tab 1 must warn and not mutate Tab 1
    await act(async () => {
      setLocked(true);
    });
    await act(async () => {
      await latestApi.lookupBarcode("6281000000123");
    });
    expect(mocks.warn).toHaveBeenCalledTimes(1);
    expect(addedByTab[1]).toHaveLength(2);

    // 4) Switch to unlocked Tab 2 (customerId still null!) -> scan must add directly into Tab 2!
    mocks.warn.mockClear();
    await act(async () => {
      setActiveTab(2);
      setLocked(false);
    });
    await act(async () => {
      await mocks.scannerHandler?.("6281000000123");
    });
    expect(mocks.warn).not.toHaveBeenCalled();
    expect(addedByTab[2]).toHaveLength(1);
  });

  it("queues a fast USB barcode scan during initial !durable.ready window and commits once ready resolves unlocked", async () => {
    const added: PosRow[] = [];
    let resolveReady!: (state: { locked: boolean }) => void;
    const whenReady = () =>
      new Promise<{ locked: boolean }>((r) => {
        resolveReady = r;
      });

    function FastScanHarness() {
      const [search, setSearch] = useState("");
      usePOSCatalogSearch({
        search,
        setSearch,
        branchId: 1,
        effectiveTier: "RETAIL",
        customerId: null,
        offline: false,
        addRow: (row) => {
          void whenReady().then(({ locked }) => {
            if (locked) mocks.warn("locked");
            else added.push(row);
          });
        },
        setCustId: () => {},
        scannerEnabled: true,
      });
      return null;
    }

    await act(async () => {
      root.render(<FastScanHarness />);
    });

    await act(async () => {
      await mocks.scannerHandler?.("6281000000123");
    });
    expect(added).toHaveLength(0);

    await act(async () => {
      resolveReady({ locked: false });
    });
    expect(added).toHaveLength(1);
    expect(mocks.warn).not.toHaveBeenCalled();
  });
});
