import { PassThrough, Readable } from "node:stream";
import type { Response } from "express";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ImageStore } from "../../lib/imageStore";
import { ImageStoreUnavailableError, R2ResilienceController } from "../../lib/imageStore/resilience";

const dbMocks = vi.hoisted(() => ({
  aggRow: { totalImages: 0, distinctProducts: 0 },
  pageRows: [] as Array<{
    imageId: number;
    productId: number;
    productName: string;
    variantName: string | null;
    objectKey: string;
    mime: string | null;
    nameRank: number;
  }>,
  assertStudioOperationTx: vi.fn(),
}));

function makeFakeDb() {
  return {
    select(shape: Record<string, unknown>) {
      const isAgg = "totalImages" in shape;
      const chain = {
        from: () => chain,
        innerJoin: () => chain,
        leftJoin: () => chain,
        where: () => {
          if (isAgg) return Promise.resolve([dbMocks.aggRow]);
          return chain;
        },
        orderBy: () => chain,
        limit: () => Promise.resolve(dbMocks.pageRows),
      };
      return chain;
    },
  };
}

vi.mock("../tx", () => ({
  requireDb: () => makeFakeDb(),
  withTx: async (fn: (tx: unknown) => Promise<unknown>) => fn({}),
}));

vi.mock("../authorization/studioOperationAuthority", () => ({
  assertStudioOperationTx: dbMocks.assertStudioOperationTx,
}));

vi.mock("../../logger", () => ({
  logger: {
    warn: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
  },
}));

import {
  MAX_EXPORT_IMAGES,
  fetchExportImageWithRetry,
  getStudioImageExportSummary,
  streamStudioImageExport,
} from "../productStudioImageExport";

function makeFakeStore(
  handler: (key: string, attempt: number) => Promise<Readable | null>,
): ImageStore {
  const attempts = new Map<string, number>();
  return {
    async put() {
      throw new Error("unused");
    },
    async head() {
      return { exists: true };
    },
    async getStream(key: string) {
      const next = (attempts.get(key) ?? 0) + 1;
      attempts.set(key, next);
      return handler(key, next);
    },
    async getBuffer() {
      throw new Error("unused");
    },
    async delete() {
      throw new Error("unused");
    },
    async deleteIfUnlocked() {
      return "DELETED";
    },
    async signedUrl() {
      return "https://example.invalid";
    },
  };
}

function makeMockResponse() {
  const stream = new PassThrough();
  const headers = new Map<string, string>();
  const chunks: Buffer[] = [];
  let statusCode = 200;
  let jsonBody: unknown = null;

  stream.on("data", (chunk: Buffer | string) => {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  });

  const res = Object.assign(stream, {
    headersSent: false,
    setHeader(name: string, value: string) {
      headers.set(name.toLowerCase(), String(value));
      return res;
    },
    getHeader(name: string) {
      return headers.get(name.toLowerCase());
    },
    flushHeaders() {
      res.headersSent = true;
    },
    status(code: number) {
      statusCode = code;
      return res;
    },
    json(payload: unknown) {
      res.headersSent = true;
      jsonBody = payload;
      stream.end();
      return res;
    },
  });

  return {
    res: res as unknown as Response,
    headers,
    getStatus: () => statusCode,
    getJson: () => jsonBody,
    getBuffer: () => Buffer.concat(chunks),
  };
}

describe("productStudioImageExport resilience & full-catalog streaming", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    dbMocks.aggRow = { totalImages: 0, distinctProducts: 0 };
    dbMocks.pageRows = [];
  });

  it("يرفع سقف الأمان لتصدير كامل الكتالوج في ملف ZIP واحد دون قص عند 2000 صورة", () => {
    expect(MAX_EXPORT_IMAGES).toBeGreaterThanOrEqual(100_000);
  });

  it("يتعافى من فتح القاطع المؤقت (circuit_open) وضغط الطابور (queue_full) وانقطاع التدفق دون تخطي الصورة", async () => {
    const store = makeFakeStore(async (key, attempt) => {
      if (key === "circuit-key" && attempt <= 3) {
        throw new ImageStoreUnavailableError("circuit_open", "get");
      }
      if (key === "midstream-reset" && attempt === 1) {
        const broken = new Readable({
          read() {
            this.push(Buffer.from("partial"));
            this.destroy(Object.assign(new Error("socket reset"), { code: "ECONNRESET" }));
          },
        });
        return broken;
      }
      return Readable.from([Buffer.from(`ok:${key}:${attempt}`, "utf8")]);
    });

    const signal = new AbortController().signal;
    const r1 = await fetchExportImageWithRetry(store, "circuit-key", signal, {
      maxAttempts: 4,
      baseBackoffMs: 1,
      circuitOpenWaitMs: 2,
    });
    expect(r1.kind).toBe("ok");
    if (r1.kind === "ok") {
      expect(r1.buffer.toString("utf8")).toBe("ok:circuit-key:4");
    }

    const r2 = await fetchExportImageWithRetry(store, "midstream-reset", signal, {
      maxAttempts: 4,
      baseBackoffMs: 1,
      circuitOpenWaitMs: 2,
    });
    expect(r2.kind).toBe("ok");
    if (r2.kind === "ok") {
      expect(r2.buffer.toString("utf8")).toBe("ok:midstream-reset:2");
    }
  });

  it("يعيد المحاولة عند تغليف خطأ الشبكة العابر داخل ImageStoreUnavailableError(upstream) من R2ResilienceController الحقيقي", async () => {
    const resilience = new R2ResilienceController({
      maxConcurrency: 4,
      maxQueue: 8,
      queueTimeoutMs: 1_000,
      failureThreshold: 5,
      openMs: 5_000,
    });
    let calls = 0;
    const store: ImageStore = {
      async put() {
        throw new Error("unused");
      },
      async head() {
        return { exists: true };
      },
      async getStream(key, options) {
        return resilience.runStream(
          "get",
          async () => {
            calls++;
            if (calls <= 2) {
              throw Object.assign(new Error(`upstream reset on ${key}`), { code: "ECONNRESET" });
            }
            return Readable.from([Buffer.from(`recovered:${key}:${calls}`, "utf8")]);
          },
          { signal: options?.signal },
        );
      },
      async getBuffer() {
        throw new Error("unused");
      },
      async delete() {
        throw new Error("unused");
      },
      async deleteIfUnlocked() {
        return "DELETED";
      },
      async signedUrl() {
        return "https://example.invalid";
      },
    };

    const res = await fetchExportImageWithRetry(store, "wrapped-upstream.jpg", new AbortController().signal, {
      maxAttempts: 4,
      baseBackoffMs: 1,
      circuitOpenWaitMs: 2,
    });
    expect(res.kind).toBe("ok");
    if (res.kind === "ok") {
      expect(res.buffer.toString("utf8")).toBe("recovered:wrapped-upstream.jpg:3");
    }
    expect(calls).toBe(3);
  });

  it("لا يستنزف محاولات الصورة الثانية في الدفعة المتوازية أثناء فحص half-open probe للصورة الأولى", async () => {
    const resilience = new R2ResilienceController({
      maxConcurrency: 4,
      maxQueue: 8,
      queueTimeoutMs: 1_000,
      failureThreshold: 2,
      openMs: 35,
    });
    let healthy = false;
    const store: ImageStore = {
      async put() {
        throw new Error("unused");
      },
      async head() {
        return { exists: true };
      },
      async getStream(key, options) {
        return resilience.runStream(
          "get",
          async () => {
            if (!healthy) {
              throw Object.assign(new Error("upstream down"), { code: "ECONNRESET" });
            }
            // محاكاة مسبار half-open يستغرق 20ms بحيث تُرفض الصورة المرافقة بـ circuit_open أثناء الفحص
            await new Promise((r) => setTimeout(r, 20));
            return Readable.from([Buffer.from(`ok:${key}`, "utf8")]);
          },
          { signal: options?.signal },
        );
      },
      async getBuffer() {
        throw new Error("unused");
      },
      async delete() {
        throw new Error("unused");
      },
      async deleteIfUnlocked() {
        return "DELETED";
      },
      async signedUrl() {
        return "https://example.invalid";
      },
    };

    // فتح القاطع فعليا بعد خطأين عابرين
    await expect(store.getStream("trip-1")).rejects.toThrow();
    await expect(store.getStream("trip-2")).rejects.toThrow();
    expect(resilience.snapshot().state).toBe("open");
    healthy = true;

    const signal = new AbortController().signal;
    const policy = {
      maxAttempts: 4,
      maxAdmissionWaits: 10,
      baseBackoffMs: 5,
      circuitOpenWaitMs: 12,
    };
    const [first, second] = await Promise.all([
      fetchExportImageWithRetry(store, "batch-a.jpg", signal, policy),
      fetchExportImageWithRetry(store, "batch-b.jpg", signal, policy),
    ]);

    expect(first.kind).toBe("ok");
    expect(second.kind).toBe("ok");
    if (first.kind === "ok" && second.kind === "ok") {
      expect(first.buffer.toString("utf8")).toBe("ok:batch-a.jpg");
      expect(second.buffer.toString("utf8")).toBe("ok:batch-b.jpg");
    }
  });

  it("لا يعيد المحاولة عبثا عند غياب الكائن الفعلي (404 null)", async () => {
    let calls = 0;
    const store = makeFakeStore(async () => {
      calls++;
      return null;
    });
    const out = await fetchExportImageWithRetry(store, "missing.webp", new AbortController().signal, {
      maxAttempts: 4,
      baseBackoffMs: 1,
    });
    expect(out).toEqual({ kind: "not_found" });
    expect(calls).toBe(1);
  });

  it("يبث أكثر من 2500 صورة كاملة في أرشيف واحد ويتجاوز ذروة circuit_open عند الصورة 482 دون فقدان بقية الكتالوج", async () => {
    const total = 2_505;
    dbMocks.aggRow = { totalImages: total, distinctProducts: 2_100 };
    dbMocks.pageRows = Array.from({ length: total }, (_, idx) => ({
      imageId: idx + 1,
      productId: (idx % 2_100) + 1,
      productName: `منتج رقم ${(idx % 2_100) + 1}`,
      variantName: null,
      objectKey: `single/studio/processed/p/00/img-${idx + 1}.jpg`,
      mime: "image/jpeg",
      nameRank: idx >= 2_100 ? 2 : 1,
    }));

    const store = makeFakeStore(async (key, attempt) => {
      // محاكاة الذروة عند الصورة #483..#490 (فتح القاطع وضغط الطابور) التي كانت تتخطى بقية الصور سابقا
      const num = Number(key.split("img-")[1]?.split(".")[0] ?? "0");
      if (num >= 483 && num <= 490 && attempt <= 2) {
        throw new ImageStoreUnavailableError(
          num % 2 === 0 ? "circuit_open" : "queue_full",
          "get",
        );
      }
      return Readable.from([Buffer.from(`JFIF-${num}`, "utf8")]);
    });

    const actor = {
      userId: 1,
      branchId: 1,
      role: "admin",
      isOwner: true,
      scopedOwnerId: null,
    };

    const summary = await getStudioImageExportSummary(actor, { kind: "ALL" });
    expect(summary).toEqual({
      totalImages: 2_505,
      distinctProducts: 2_100,
      effectiveRecordScope: "BRANCH",
    });

    const mock = makeMockResponse();
    await streamStudioImageExport(
      actor,
      { kind: "ALL" },
      mock.res,
      {
        store,
        maxAttempts: 4,
        baseBackoffMs: 1,
        circuitOpenWaitMs: 1,
        concurrency: 2,
      },
    );

    expect(mock.headers.get("x-accel-buffering")).toBe("no");
    expect(mock.headers.get("x-studio-export-total")).toBe("2505");
    expect(mock.headers.has("x-studio-export-truncated")).toBe(false);

    // الأرشيف بوضع store: true يحفظ نص _index.txt خام غير مضغوط في نهاية ملف الـ ZIP
    const zipBytes = mock.getBuffer().toString("utf8");
    expect(zipBytes).toContain("إجمالي المؤهلات في النطاق: 2505 صورة (2100 منتج)");
    expect(zipBytes).toContain("أضيفت للأرشيف: 2505");
    expect(zipBytes).toContain("تعذر جلبها من المخزن بعد إعادة المحاولة: 0");
  });
});
