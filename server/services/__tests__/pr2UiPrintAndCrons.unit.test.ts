import { describe, expect, it, vi, beforeEach } from "vitest";
import { TRPCClientError } from "@trpc/client";
import { EscPos } from "../../../client/src/lib/printing/escpos";
import {
  markErrorNotified,
  wasErrorNotified,
} from "../../../client/src/lib/notify";
import {
  getConsecutiveNetworkFailures,
  isTransientNetworkError,
  recordNetworkFailure,
  recordNetworkSuccess,
  resetGlobalErrorStateForTest,
  shouldEmitThrottledQueryErrorToast,
} from "../../../client/src/lib/globalErrorState";

describe("PR #2: Global Error Handling, Thermal Printing B7 & Truncation Hardening", () => {
  beforeEach(() => {
    resetGlobalErrorStateForTest();
  });

  it("B7: EscPos.raster splits tall bitmaps into <=256px GS v 0 bands while preserving short bitmaps", () => {
    const shortBytes = new EscPos()
      .raster({ width: 8, height: 1, data: new Uint8Array([0xaa]) })
      .bytes();
    expect(Array.from(shortBytes)).toEqual([0x1d, 0x76, 0x30, 0x00, 1, 0, 1, 0, 0xaa]);

    const tallHeight = 600;
    const widthBytes = 2; // 16px wide
    const tallData = new Uint8Array(widthBytes * tallHeight).fill(0x55);
    const encoded = new EscPos()
      .raster({ width: 16, height: tallHeight, data: tallData })
      .bytes();

    // Parse GS v 0 headers sequentially
    const bandHeights: number[] = [];
    let offset = 0;
    while (offset < encoded.length) {
      expect(Array.from(encoded.slice(offset, offset + 4))).toEqual([0x1d, 0x76, 0x30, 0x00]);
      const xL = encoded[offset + 4];
      const xH = encoded[offset + 5];
      const yL = encoded[offset + 6];
      const yH = encoded[offset + 7];
      const wb = xL | (xH << 8);
      const bh = yL | (yH << 8);
      expect(wb).toBe(widthBytes);
      expect(bh).toBeLessThanOrEqual(256);
      bandHeights.push(bh);
      offset += 8 + wb * bh;
    }
    expect(bandHeights).toEqual([256, 256, 88]);
    expect(offset).toBe(encoded.length);
  });

  it("H4: tracks notified error objects via WeakSet to prevent duplicate MutationCache toasts", () => {
    const err = new Error("duplicate check");
    expect(wasErrorNotified(err)).toBe(false);
    markErrorNotified(err);
    expect(wasErrorNotified(err)).toBe(true);
    expect(wasErrorNotified("string error")).toBe(false);
  });

  it("H4: classifies WAN/502/503/504 errors as transient network errors and throttles server toasts", () => {
    expect(isTransientNetworkError(new TypeError("Failed to fetch"))).toBe(true);
    const err503 = new TRPCClientError("Service Unavailable", {
      result: { error: { code: -32603, message: "Service Unavailable", data: { httpStatus: 503 } } },
    });
    expect(isTransientNetworkError(err503)).toBe(true);
    const err400 = new TRPCClientError("Bad Request", {
      result: { error: { code: -32600, message: "Bad Request", data: { code: "BAD_REQUEST", httpStatus: 400 } } },
    });
    expect(isTransientNetworkError(err400)).toBe(false);

    recordNetworkFailure();
    recordNetworkFailure();
    expect(getConsecutiveNetworkFailures()).toBe(2);
    recordNetworkSuccess();
    expect(getConsecutiveNetworkFailures()).toBe(0);

    expect(shouldEmitThrottledQueryErrorToast(10_000, 10_000)).toBe(true);
    expect(shouldEmitThrottledQueryErrorToast(15_000, 10_000)).toBe(false);
    expect(shouldEmitThrottledQueryErrorToast(20_001, 10_000)).toBe(true);
  });

  it("B7: thermal.ts excludes remembered label printer from receipt reconnect and chunks >16KB USB writes", async () => {
    const store = new Map<string, string>([
      ["thermalPrinter.label", JSON.stringify({ vendorId: 0x1111, productId: 0x2222 })],
    ]);
    const origLocalStorage = (globalThis as { localStorage?: unknown }).localStorage;
    const origNavigator = (globalThis as { navigator?: unknown }).navigator;

    const labelTransfer = vi.fn(async () => undefined);
    const receiptTransfer = vi.fn(async () => undefined);
    const makeDev = (vendorId: number, productId: number, transferOut: typeof receiptTransfer) => ({
      vendorId,
      productId,
      serialNumber: `SN-${vendorId}`,
      configuration: {
        interfaces: [
          {
            interfaceNumber: 0,
            alternate: { endpoints: [{ direction: "out", type: "bulk", endpointNumber: 1 }] },
          },
        ],
      },
      open: vi.fn(async () => undefined),
      selectConfiguration: vi.fn(async () => undefined),
      claimInterface: vi.fn(async () => undefined),
      close: vi.fn(async () => undefined),
      transferOut,
    });

    const labelDev = makeDev(0x1111, 0x2222, labelTransfer);
    const receiptDev = makeDev(0x3333, 0x4444, receiptTransfer);

    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => store.set(k, v),
      },
    });
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: {
        usb: {
          getDevices: async () => [labelDev, receiptDev],
          addEventListener: () => undefined,
        },
      },
    });

    try {
      const thermal = await import("../../../client/src/lib/printing/thermal");
      const ok = await thermal.tryReconnectPrinter("receipt");
      expect(ok).toBe(true);
      expect(labelDev.open).not.toHaveBeenCalled();
      expect(receiptDev.open).toHaveBeenCalledTimes(1);

      const bigPayload = new Uint8Array(40_000).fill(0x7f);
      await thermal.sendBytes(bigPayload, "receipt");
      expect(receiptTransfer).toHaveBeenCalledTimes(3);
      expect((receiptTransfer.mock.calls[0] as unknown as [number, Uint8Array])[1].byteLength).toBe(16_384);
      expect((receiptTransfer.mock.calls[1] as unknown as [number, Uint8Array])[1].byteLength).toBe(16_384);
      expect((receiptTransfer.mock.calls[2] as unknown as [number, Uint8Array])[1].byteLength).toBe(7_232);
    } finally {
      Object.defineProperty(globalThis, "localStorage", { configurable: true, value: origLocalStorage });
      Object.defineProperty(globalThis, "navigator", { configurable: true, value: origNavigator });
    }
  });
});
