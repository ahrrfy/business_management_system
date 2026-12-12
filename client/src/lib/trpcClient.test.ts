import http from "node:http";
import zlib from "node:zlib";
import compression from "compression";
import express from "express";
import superjson from "superjson";
import { initTRPC } from "@trpc/server";
import { createExpressMiddleware } from "@trpc/server/adapters/express";
import { createTRPCClient, httpBatchStreamLink, splitLink } from "@trpc/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { sendTrpcError } from "../../../server/middleware/trpcError";
import {
  createErpTrpcClient,
  isHeaderSettingErpQuery,
  isHeavyErpProcedure,
  isPublicStorefrontProcedure,
  resolveErpTrpcLane,
} from "./trpcClient";

afterEach(() => vi.unstubAllGlobals());

function singleBatchStreamJsonlResponse(jsonValue: unknown): Response {
  const lines = [
    JSON.stringify({ json: { "0": [[0], [null, 0, 0]] } }),
    JSON.stringify({ json: [0, 0, [[{ result: 0 }], ["result", 0, 1]]] }),
    JSON.stringify({ json: [1, 0, [[{ data: 0 }], ["data", 0, 2]]] }),
    JSON.stringify({ json: [2, 0, [[jsonValue]]] }),
    "",
  ].join("\n");
  return new Response(lines, {
    status: 200,
    headers: { "content-type": "application/jsonl" },
  });
}

describe("tRPC browser transport", () => {
  it("يرسل معاينة 115 بطاقة في جسم POST ولا يتجاوز حد سطر طلب Nginx", async () => {
    const requests: Array<{ url: string; init?: RequestInit }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        requests.push({ url, init });
        if ((init?.method ?? "GET") === "GET" && url.length > 8_192) {
          throw new TypeError("Failed to fetch");
        }
        return singleBatchStreamJsonlResponse([]);
      }),
    );

    const client = createErpTrpcClient();
    const lines = Array.from({ length: 115 }, (_, index) => ({
      offeringId: index + 1,
      providerShare: "435000.00",
      sellPrice: "450000.00",
    }));

    await expect(
      client.digitalCards.pricing.preview.query({
        branchId: 1,
        providerId: 1,
        lines,
      }),
    ).resolves.toEqual([]);

    expect(requests).toHaveLength(1);
    expect(requests[0]?.init?.method).toBe("POST");
    expect(requests[0]?.url.length).toBeLessThan(1_000);
    expect(String(requests[0]?.init?.body)).toContain('"offeringId":115');
  });

  it("يصنف المسارات في ثلاث حارات معزولة (المتجر العام، التفاعلي السريع، والتحليلات والشارات الثقيلة)", () => {
    expect(resolveErpTrpcLane("storefront.createOrder")).toBe("storefront_single");
    expect(resolveErpTrpcLane("storefront.settings")).toBe("storefront_public");
    expect(resolveErpTrpcLane("storefront.catalog")).toBe("storefront_public");
    expect(isPublicStorefrontProcedure("recruitment.openVacancies")).toBe(true);
    expect(isPublicStorefrontProcedure("kiosk.publicBranches")).toBe(true);
    expect(isPublicStorefrontProcedure("barcode.verify")).toBe(true);

    for (const fastPath of [
      "auth.me",
      "system.getCompanyProfile",
      "branches.list",
      "vouchers.list",
      "expenses.list",
      "sales.list",
      "inventory.onHand",
      "employees.list",
      "treasury.getDashboard",
      "shifts.list",
    ]) {
      expect(resolveErpTrpcLane(fastPath)).toBe("erp_fast");
      expect(isHeavyErpProcedure(fastPath)).toBe(false);
    }

    for (const heavyPath of [
      "reports.cashFlow",
      "reports.financialPosition",
      "vouchers.aggregate",
      "sales.listSummary",
      "inventory.planningSummary",
      "inventory.movementsRich",
      "inventory.lowStock",
      "offline.catalogSnapshot",
      "workOrders.counts",
      "delivery.readyForDispatchCount",
      "delivery.partyBoard",
      "storeAdmin.orders.counts",
      "count.mine",
      "zakatSadaqah.summary",
      "globalSearch.search",
      "treasury.getCashFlowSeries",
      "treasury.getKpiTrends",
      "voucherCategories.unclassifiedOther",
      "expenses.categories.unclassifiedCount",
    ]) {
      expect(resolveErpTrpcLane(heavyPath)).toBe("erp_heavy");
      expect(isHeavyErpProcedure(heavyPath)).toBe(true);
    }
  });

  it("يفصل طلبات الحارة التفاعلية عن الحارة الثقيلة والمتجر العام في دفعات HTTP مستقلة", async () => {
    const batchedUrls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        batchedUrls.push(url);
        const headers = new Headers(init?.headers);
        expect(headers.get("x-erp-csrf")).toBe("1");
        expect(init?.credentials).toBe("include");
        const parsed = new URL(url, "https://erp.alarabiya.online");
        const procs = parsed.pathname.replace(/^\/api\/trpc\//, "").split(",");
        if (procs.every((p) => p.startsWith("storefront."))) {
          return new Response(
            JSON.stringify(
              procs.map(() => ({ result: { data: { json: { ok: true } } } })),
            ),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        const head: Record<string, unknown> = {};
        const chunks: string[] = [];
        procs.forEach((_p, idx) => {
          const base = idx * 3;
          head[String(idx)] = [[0], [null, 0, base]];
          chunks.push(
            JSON.stringify({
              json: [base, 0, [[{ result: 0 }], ["result", 0, base + 1]]],
            }),
          );
          chunks.push(
            JSON.stringify({
              json: [base + 1, 0, [[{ data: 0 }], ["data", 0, base + 2]]],
            }),
          );
          chunks.push(
            JSON.stringify({
              json: [base + 2, 0, [[superjson.serialize({ ok: true })]]],
            }),
          );
        });
        return new Response(
          [JSON.stringify({ json: head }), ...chunks, ""].join("\n"),
          { status: 200, headers: { "content-type": "application/jsonl" } },
        );
      }),
    );

    const client = createErpTrpcClient(() => ({ "X-ERP-Screen": "/treasury" }));
    await Promise.all([
      client.storefront.settings.query(),
      client.auth.me.query(),
      client.branches.list.query(),
      client.vouchers.aggregate.query({}),
      client.treasury.getKpiTrends.query({}),
    ]);

    expect(batchedUrls).toHaveLength(3);
    expect(batchedUrls).toContain("/api/trpc/storefront.settings?batch=1");
    expect(batchedUrls).toContain("/api/trpc/auth.me,branches.list?batch=1");
    expect(batchedUrls).toContain(
      "/api/trpc/vouchers.aggregate,treasury.getKpiTrends?batch=1",
    );
  });

  it("يبث نتائج httpBatchStreamLink تدريجيا مع Express createExpressMiddleware و superjson وترويسات CSRF و sendTrpcError", async () => {
    const t = initTRPC.create({ transformer: superjson });
    const testRouter = t.router({
      fastRead: t.procedure.query(async () => ({
        tag: "fast",
        at: new Date("2026-12-03T00:00:00.000Z"),
      })),
      slowRead: t.procedure.query(async () => {
        await new Promise((resolve) => setTimeout(resolve, 180));
        return { tag: "slow" };
      }),
      guardedErr: t.procedure.query(async () => ({ ok: false })),
    });

    const seenHeaders: Array<http.IncomingHttpHeaders> = [];
    const app = express();
    app.use((req, res, next) => {
      const acceptEncoding = req.headers["accept-encoding"];
      if (typeof acceptEncoding === "string" && /\bgzip\b/i.test(acceptEncoding)) {
        req.headers["accept-encoding"] = "gzip";
      }
      return compression({
        level: 1,
        flush: zlib.constants.Z_SYNC_FLUSH,
      })(req, res, next);
    });
    app.use("/api/trpc/guardedErr", (_req, res) => {
      sendTrpcError(res, {
        httpStatus: 429,
        code: "TOO_MANY_REQUESTS",
        message: "انتظر لحظة قبل المحاولة",
      });
    });
    app.use(
      "/api/trpc",
      (req, _res, next) => {
        seenHeaders.push(req.headers);
        next();
      },
      createExpressMiddleware({
        router: testRouter,
        allowMethodOverride: true,
        maxBatchSize: 20,
      }),
    );

    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;

    try {
      const baseUrl = `http://127.0.0.1:${port}/api/trpc`;
      const shared = {
        url: baseUrl,
        transformer: superjson,
        methodOverride: "POST" as const,
        headers: () => ({
          "X-ERP-CSRF": "1",
          Cookie: "erp_sid=test-session",
        }),
      };
      const streamClient = createTRPCClient<typeof testRouter>({
        links: [
          splitLink({
            condition: (op) => op.path === "guardedErr",
            true: httpBatchStreamLink(shared),
            false: httpBatchStreamLink(shared),
          }),
        ],
      });

      const resolvedOrder: string[] = [];
      const startedAt = Date.now();
      let fastElapsedMs = 0;

      const slowPromise = streamClient.slowRead.query().then((res) => {
        resolvedOrder.push(res.tag);
        return res;
      });
      const fastPromise = streamClient.fastRead.query().then((res) => {
        fastElapsedMs = Date.now() - startedAt;
        resolvedOrder.push(res.tag);
        return res;
      });

      const [slowVal, fastVal] = await Promise.all([slowPromise, fastPromise]);
      expect(resolvedOrder).toEqual(["fast", "slow"]);
      expect(fastElapsedMs).toBeLessThan(150);
      expect(fastVal.at).toBeInstanceOf(Date);
      expect(slowVal.tag).toBe("slow");
      expect(seenHeaders[0]?.["x-erp-csrf"]).toBe("1");
      expect(seenHeaders[0]?.cookie).toContain("erp_sid=test-session");

      await expect(streamClient.guardedErr.query()).rejects.toMatchObject({
        message: "انتظر لحظة قبل المحاولة",
        data: { code: "TOO_MANY_REQUESTS", httpStatus: 429 },
      });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("يرسل جميع الطفرات والاستعلامات التي تضبط الكوكيز أو الترويسات عبر مسار غير متدفق لمنع ERR_HTTP_HEADERS_SENT", async () => {
    expect(resolveErpTrpcLane("auth.login", "mutation")).toBe("storefront_single");
    expect(resolveErpTrpcLane("auth.logout", "mutation")).toBe("storefront_single");
    expect(resolveErpTrpcLane("auth.changePassword", "mutation")).toBe("storefront_single");
    expect(isHeaderSettingErpQuery("productStudio.candidatePreview")).toBe(true);

    const t = initTRPC
      .context<{ res: express.Response }>()
      .create({ transformer: superjson });
    const cookieRouter = t.router({
      auth: t.router({
        login: t.procedure.mutation(async ({ ctx }) => {
          await new Promise((resolve) => setTimeout(resolve, 15));
          ctx.res.cookie("erp_sid", "fresh-token", { httpOnly: true, path: "/" });
          return { ok: true };
        }),
      }),
      productStudio: t.router({
        candidatePreview: t.procedure.query(async ({ ctx }) => {
          await new Promise((resolve) => setTimeout(resolve, 10));
          ctx.res.setHeader("Cache-Control", "private, no-store, max-age=0");
          return { preview: "ok" };
        }),
      }),
    });

    const app = express();
    app.use(
      "/api/trpc",
      createExpressMiddleware({
        router: cookieRouter,
        createContext: ({ res }) => ({ res }),
        allowMethodOverride: true,
      }),
    );
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;

    let lastSetCookie: string | null = null;
    let lastCacheControl: string | null = null;
    const realFetch = globalThis.fetch;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const rawUrl = String(input);
        const rewritten = rawUrl.startsWith("/api/trpc")
          ? `http://127.0.0.1:${port}${rawUrl}`
          : rawUrl;
        const res = await realFetch(rewritten, init);
        if (rewritten.includes("auth.login")) {
          lastSetCookie = res.headers.get("set-cookie");
        }
        if (rewritten.includes("productStudio.candidatePreview")) {
          lastCacheControl = res.headers.get("cache-control");
        }
        return res;
      }),
    );

    try {
      const client = createErpTrpcClient() as unknown as ReturnType<
        typeof createTRPCClient<typeof cookieRouter>
      >;
      await expect(client.auth.login.mutate()).resolves.toEqual({ ok: true });
      expect(lastSetCookie).toContain("erp_sid=fresh-token");

      await expect(client.productStudio.candidatePreview.query()).resolves.toEqual({
        preview: "ok",
      });
      expect(lastCacheControl).toBe("private, no-store, max-age=0");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
