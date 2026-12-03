import { EventEmitter } from "node:events";
import type { Request, Response } from "express";
import { describe, expect, it, vi } from "vitest";
import {
  createResourceAdmission,
  STOREFRONT_RESOURCE_CANDIDATE,
} from "../../lib/resourceAdmission";
import {
  publicBatchCost,
  storefrontResourceAdmission,
  withStorefrontProcedureWork,
} from "../storefrontAdmission";

describe("public batch classification", () => {
  it("starts in observe by default", () => {
    expect(storefrontResourceAdmission().policy.mode).toBe("observe");
  });
  it.each([
    "storefront.submitProductReview",
    "storefront.submitPublicProductReview",
  ])(
    "adds the whole-operation review peak for %s to concurrent batch work",
    (path) => {
      expect(publicBatchCost([path, "storefront.catalog"])).toEqual({
        lane: "public-read",
        cost: 5,
      });
      expect(publicBatchCost([path, path])).toEqual({
        lane: "public-read",
        cost: 6,
      });
    },
  );
  it("charges each repeated order procedure", () => {
    expect(
      publicBatchCost(["storefront.createOrder", "storefront.createOrder"]),
    ).toEqual({ lane: "public-order", cost: 2 });
  });
  it("demotes mixed authenticated-admin batches, including private members", () => {
    expect(publicBatchCost(["storefront.catalog", "reports.summary"])).toEqual({
      lane: "public-read",
      cost: 3,
    });
    expect(publicBatchCost(["storefront.createOrder", "sales.create"])).toEqual(
      { lane: "public-read", cost: 2, mixedOrder: true },
    );
    expect(publicBatchCost(["sales.create"])).toBeNull();
  });
  it("reserves the once-per-request two-read auth peak without charging every member", () => {
    expect(publicBatchCost(["storefront.offers"])).toEqual({
      lane: "public-read",
      cost: 2,
    });
    expect(publicBatchCost(["storefront.createOrder"])).toEqual({
      lane: "public-order",
      cost: 2,
    });
    expect(
      publicBatchCost(["storefront.offers", "storefront.banners"]),
    ).toEqual({ lane: "public-read", cost: 2 });
    expect(publicBatchCost(["storefront.quoteOrderPrivate"])).toEqual({
      lane: "public-order",
      cost: 2,
    });
  });
});
import { publicBatchCost as checkoutBatchCost } from "../storefrontAdmission";
describe("checkout quotation classification", () => {
  it("protects both quote transports and rejects mixed quote/read batches", () => {
    for (const path of [
      "storefront.quoteOrder",
      "storefront.quoteOrderPrivate",
    ])
      expect(checkoutBatchCost([path])).toMatchObject({
        lane: "public-order",
        cost: 2,
      });
    expect(
      checkoutBatchCost(["storefront.quoteOrder", "storefront.catalog"]),
    ).toMatchObject({ mixedOrder: true });
  });
});

describe("staff batch headroom and listener cleanup", () => {
  it("admits concurrent 20-procedure staff batches without self-throttling", async () => {
    expect(STOREFRONT_RESOURCE_CANDIDATE).toMatchObject({
      maxActiveCost: 64,
      maxQueued: 32,
      queueTimeoutMs: 2500,
    });
    const gate = createResourceAdmission({
      mode: "enforce",
      ...STOREFRONT_RESOURCE_CANDIDATE,
    });
    const tickets = await Promise.all(
      Array.from({ length: 40 }, () => gate.acquire("staff", 1)),
    );
    expect(gate.snapshot()).toMatchObject({
      activeCost: 40,
      rejected: 0,
      timedOut: 0,
    });
    for (const ticket of tickets) ticket.release();
    expect(gate.snapshot().activeCost).toBe(0);
  });

  it("removes finish, close, and aborted listeners after a 20-procedure staff batch without MaxListenersExceededWarning", async () => {
    const gate = createResourceAdmission({
      mode: "enforce",
      ...STOREFRONT_RESOURCE_CANDIDATE,
    });
    const req = Object.assign(new EventEmitter(), {
      aborted: false,
    }) as unknown as Request;
    const res = Object.assign(new EventEmitter(), {
      destroyed: false,
      writableEnded: false,
      headersSent: false,
    }) as unknown as Response;
    const reqOffSpy = vi.spyOn(req, "off");
    const resOffSpy = vi.spyOn(res, "off");
    const warnings: Error[] = [];
    const onWarning = (warning: Error) => {
      if (warning.name === "MaxListenersExceededWarning") warnings.push(warning);
    };
    process.on("warning", onWarning);
    try {
      let unblock!: () => void;
      const barrier = new Promise<void>((resolve) => {
        unblock = resolve;
      });
      const batch = Array.from({ length: 20 }, (_, i) =>
        withStorefrontProcedureWork(
          req,
          res,
          `treasury.proc${i}`,
          true,
          async () => {
            await barrier;
            return i;
          },
          gate,
        ),
      );
      await new Promise((resolve) => setImmediate(resolve));
      expect(req.listenerCount("aborted")).toBeLessThanOrEqual(1);
      expect(res.listenerCount("finish")).toBeLessThanOrEqual(1);
      expect(res.listenerCount("close")).toBeLessThanOrEqual(1);
      unblock();
      const results = await Promise.all(batch);
      expect(results).toHaveLength(20);
      expect(warnings).toEqual([]);
      expect(req.listenerCount("aborted")).toBe(0);
      expect(res.listenerCount("finish")).toBe(0);
      expect(res.listenerCount("close")).toBe(0);
      expect(reqOffSpy).toHaveBeenCalledWith("aborted", expect.any(Function));
      expect(resOffSpy).toHaveBeenCalledWith("finish", expect.any(Function));
      expect(resOffSpy).toHaveBeenCalledWith("close", expect.any(Function));
      expect(gate.snapshot().activeCost).toBe(0);
    } finally {
      process.off("warning", onWarning);
    }
  });
});
