import { beforeEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import type { OperationUser } from "@shared/operationPermissions";

const PNG_1X1 =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const PNG_1X1_ALT =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const WEBP_1X1 =
  "data:image/webp;base64,UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA";

type TableName =
  | "products"
  | "productVariants"
  | "productUnits"
  | "productUnitBarcodes"
  | "productImages"
  | "productImageJobs"
  | "productImageObjectStaging"
  | "productPhotographyLocks"
  | "productStudioCampaigns"
  | "productStudioCampaignAssignees"
  | "auditLogs"
  | "idempotencyKeys"
  | "users"
  | "branches"
  | "appNotifications"
  | "appNotificationOutbox";

type Row = Record<string, unknown>;
type DbState = Record<TableName, Row[]>;

interface Clause {
  __eval?: (rowByTable: Map<string, Row | null>, fallbackRow: Row | undefined) => boolean;
}

interface OrderSpec {
  __orderCol?: unknown;
  __dir?: "asc" | "desc";
}

function createDbState(): DbState {
  return {
    products: [
      {
        id: 100,
        name: "منتج اختبار السعة",
        description: "وصف أولي",
        isActive: true,
        isService: false,
      },
    ],
    productVariants: [],
    productUnits: [
      {
        id: 101,
        variantId: 10,
        unitName: "قطعة",
        conversionFactor: "1",
        isBaseUnit: true,
        barcode: "6291100998877",
        isActive: true,
      },
    ],
    productUnitBarcodes: [],
    productImages: [],
    productImageJobs: [],
    productImageObjectStaging: [],
    productPhotographyLocks: [],
    productStudioCampaigns: [],
    productStudioCampaignAssignees: [],
    auditLogs: [],
    idempotencyKeys: [],
    users: [
      { id: 1, name: "مدير", role: "manager", branchId: 1, isActive: true },
      { id: 2, name: "مصور", role: "cashier", branchId: 1, isActive: true, permissionsOverride: { productStudio: "FULL" } },
      { id: 3, name: "مدير ثان", role: "manager", branchId: 1, isActive: true },
    ],
    branches: [{ id: 1, name: "الرئيسي", code: "MAIN", type: "MAIN", isActive: true }],
    appNotifications: [],
    appNotificationOutbox: [],
  };
}

let state: DbState = createDbState();
let storageOperationalFlag = true;
const storedObjects = new Map<string, { bytes: Buffer; mime: string }>();
const putCalls: string[] = [];
const deleteOutcomes = new Map<string, "DELETED" | "LOCKED_OR_DENIED" | Error>();

const authMocks = vi.hoisted(() => ({
  assertOperationAuthorityTx: vi.fn(),
  loadOperationUserTx: vi.fn(),
}));

function underlyingTableName(target: unknown): string {
  if (!target || typeof target !== "object") return "";
  const record = target as Record<symbol, unknown>;
  const syms = Object.getOwnPropertySymbols(target);
  const baseSym = syms.find((s) => s.description === "drizzle:BaseName");
  if (baseSym && record[baseSym]) return String(record[baseSym]);
  const nameSym = syms.find((s) => s.description === "drizzle:Name");
  return nameSym ? String(record[nameSym]) : "";
}

function tableNameFor(target: unknown): string {
  if (!target || typeof target !== "object") return "";
  const record = target as Record<symbol, unknown>;
  const syms = Object.getOwnPropertySymbols(target);
  const aliasSym = syms.find((s) => s.description === "drizzle:Alias");
  if (aliasSym && record[aliasSym]) return String(record[aliasSym]);
  return underlyingTableName(target);
}

function tableArray(target: unknown): Row[] {
  const name = underlyingTableName(target);
  if (name && name in state) return state[name as TableName];
  return [];
}

function isCol(x: unknown): x is { name: string; table: unknown } {
  return Boolean(x && typeof x === "object" && "name" in x && "table" in x);
}

function resolveCol(
  col: unknown,
  rowByTable: Map<string, Row | null>,
  fallbackRow: Row | undefined,
): unknown {
  if (!isCol(col)) return undefined;
  const tblName = col.table ? tableNameFor(col.table) : "";
  const colName = col.name;
  if (tblName && rowByTable.has(tblName)) {
    const r = rowByTable.get(tblName);
    return r ? r[colName] : undefined;
  }
  return fallbackRow?.[colName];
}

function evalFilter(
  clause: unknown,
  rowByTable: Map<string, Row | null>,
  fallbackRow: Row | undefined,
): boolean {
  if (!clause || typeof clause !== "object") return true;
  const c = clause as Clause;
  if (typeof c.__eval === "function") return c.__eval(rowByTable, fallbackRow);
  return true;
}

function compareValues(a: unknown, b: unknown): number {
  if (a instanceof Date && b instanceof Date) return a.getTime() - b.getTime();
  if (typeof a === "number" && typeof b === "number") return a - b;
  return String(a ?? "").localeCompare(String(b ?? ""));
}

const mockDb = {
  transaction: async <T>(fn: (tx: unknown) => Promise<T>): Promise<T> => fn(mockDb),
  select: (fields?: Record<string, unknown>) => {
    let baseTarget: unknown = null;
    const joins: Array<{ kind: "left" | "inner"; target: unknown; on: unknown }> = [];
    let whereClause: unknown = null;
    let limitCount: number | null = null;
    let orderSpecs: OrderSpec[] = [];

    const builder = {
      from: (target: unknown) => {
        baseTarget = target;
        return builder;
      },
      leftJoin: (target: unknown, on: unknown) => {
        joins.push({ kind: "left", target, on });
        return builder;
      },
      innerJoin: (target: unknown, on: unknown) => {
        joins.push({ kind: "inner", target, on });
        return builder;
      },
      where: (clause: unknown) => {
        whereClause = clause;
        return builder;
      },
      orderBy: (...specs: unknown[]) => {
        orderSpecs = specs.filter((s): s is OrderSpec => Boolean(s && typeof s === "object"));
        return builder;
      },
      groupBy: () => builder,
      limit: (n: number) => {
        limitCount = n;
        return builder;
      },
      for: () => builder,
      then: (resolve: (val: Row[]) => unknown) => {
        const baseName = tableNameFor(baseTarget);
        let combos: Array<Map<string, Row | null>> = tableArray(baseTarget).map(
          (r) => new Map([[baseName, r]]),
        );
        for (const j of joins) {
          const jName = tableNameFor(j.target);
          const jRows = tableArray(j.target);
          const nextCombos: Array<Map<string, Row | null>> = [];
          for (const combo of combos) {
            let matched = false;
            for (const jr of jRows) {
              const candidate = new Map(combo);
              candidate.set(jName, jr);
              if (evalFilter(j.on, candidate, jr)) {
                nextCombos.push(candidate);
                matched = true;
              }
            }
            if (!matched && j.kind === "left") {
              const candidate = new Map(combo);
              candidate.set(jName, null);
              nextCombos.push(candidate);
            }
          }
          combos = nextCombos;
        }
        let filtered = combos.filter((c) => evalFilter(whereClause, c, c.get(baseName) ?? undefined));
        if (orderSpecs.length > 0) {
          filtered = [...filtered].sort((left, right) => {
            for (const spec of orderSpecs) {
              if (!spec.__orderCol) continue;
              const lv = isCol(spec.__orderCol)
                ? resolveCol(spec.__orderCol, left, left.get(baseName) ?? undefined)
                : undefined;
              const rv = isCol(spec.__orderCol)
                ? resolveCol(spec.__orderCol, right, right.get(baseName) ?? undefined)
                : undefined;
              const cmp = compareValues(lv, rv);
              if (cmp !== 0) return spec.__dir === "desc" ? -cmp : cmp;
            }
            return 0;
          });
        }

        if (fields && ("count" in fields || "n" in fields || "totalBytes" in fields)) {
          const totalBytes = filtered.reduce(
            (sum, c) => sum + Number(c.get(baseName)?.bytes ?? 0),
            0,
          );
          return Promise.resolve(
            resolve([{ n: filtered.length, count: filtered.length, totalBytes }]),
          );
        }

        if (limitCount != null) filtered = filtered.slice(0, limitCount);
        const projected = filtered.map((c) => {
          const baseRow = c.get(baseName) ?? {};
          if (!fields) return { ...baseRow };
          const out: Row = {};
          for (const [k, expr] of Object.entries(fields)) {
            if (isCol(expr)) {
              out[k] = resolveCol(expr, c, baseRow);
            } else {
              out[k] = baseRow[k];
            }
          }
          return out;
        });
        return Promise.resolve(resolve(projected));
      },
    };
    return builder;
  },
  insert: (target: unknown) => {
    const table = tableArray(target);
    return {
      values: (val: Row | Row[]) => {
        const rows = Array.isArray(val) ? val : [val];
        let committed = false;
        let inserted: Row[] = [];
        const commit = (onDupSet?: Row) => {
          if (committed) return;
          committed = true;
          inserted = rows.map((r, idx) => {
            if (onDupSet && typeof r.objectKey === "string") {
              const existingIdx = table.findIndex((x) => x.objectKey === r.objectKey);
              if (existingIdx >= 0) {
                table[existingIdx] = { ...table[existingIdx], ...onDupSet };
                return table[existingIdx]!;
              }
            }
            const maxId =
              table.length > 0 ? Math.max(...table.map((x) => Number(x.id ?? 0))) : 0;
            const nextId = r.id ?? maxId + 1 + idx;
            const row: Row = { id: nextId, createdAt: new Date(), updatedAt: new Date(), ...r };
            table.push(row);
            return row;
          });
        };
        return {
          $returningId: () => {
            commit();
            return Promise.resolve(inserted.map((i) => ({ id: Number(i.id) })));
          },
          onDuplicateKeyUpdate: (opts: { set: Row }) => {
            commit(opts.set);
            return Promise.resolve();
          },
          then: (fn: (v: void) => unknown) => {
            commit();
            return Promise.resolve().then(fn);
          },
        };
      },
    };
  },
  update: (target: unknown) => {
    const table = tableArray(target);
    const tName = tableNameFor(target);
    let patch: Row = {};
    let whereClause: unknown = null;
    const builder = {
      set: (vals: Row) => {
        patch = vals;
        return builder;
      },
      where: (clause: unknown) => {
        whereClause = clause;
        return builder;
      },
      then: (resolve: (val: { affectedRows: number }) => unknown) => {
        let count = 0;
        for (let i = 0; i < table.length; i++) {
          const current = table[i]!;
          const map = new Map<string, Row | null>([[tName, current]]);
          if (evalFilter(whereClause, map, current)) {
            const next: Row = { ...current };
            for (const [k, v] of Object.entries(patch)) {
              if (v !== undefined) {
                next[k] =
                  k === "revision" && typeof v === "object" && v !== null
                    ? Number(next.revision ?? 1) + 1
                    : v;
              }
            }
            table[i] = next;
            count++;
          }
        }
        return Promise.resolve(resolve({ affectedRows: count }));
      },
    };
    return builder;
  },
  delete: (target: unknown) => {
    const table = tableArray(target);
    const tName = tableNameFor(target);
    let whereClause: unknown = null;
    const builder = {
      where: (clause: unknown) => {
        whereClause = clause;
        return builder;
      },
      then: (resolve: (val: Array<{ affectedRows: number }>) => unknown) => {
        let affectedRows = 0;
        for (let i = table.length - 1; i >= 0; i--) {
          const current = table[i]!;
          const map = new Map<string, Row | null>([[tName, current]]);
          if (evalFilter(whereClause, map, current)) {
            table.splice(i, 1);
            affectedRows++;
          }
        }
        return Promise.resolve(resolve([{ affectedRows }]));
      },
    };
    return builder;
  },
};

function sqlLikeToRegExp(pattern: string): RegExp {
  const escaped = pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/%/g, ".*");
  return new RegExp(`^${escaped}$`);
}

vi.mock("drizzle-orm", async (importActual) => {
  const actual = await importActual<typeof import("drizzle-orm")>();
  const valOf = (
    x: unknown,
    m: Map<string, Row | null>,
    fb: Row | undefined,
  ): unknown => (isCol(x) ? resolveCol(x, m, fb) : x);
  return {
    ...actual,
    eq: (a: unknown, b: unknown): Clause => ({
      __eval: (m, fb) => valOf(a, m, fb) === valOf(b, m, fb),
    }),
    ne: (a: unknown, b: unknown): Clause => ({
      __eval: (m, fb) => valOf(a, m, fb) !== valOf(b, m, fb),
    }),
    gt: (a: unknown, b: unknown): Clause => ({
      __eval: (m, fb) => compareValues(valOf(a, m, fb), valOf(b, m, fb)) > 0,
    }),
    gte: (a: unknown, b: unknown): Clause => ({
      __eval: (m, fb) => compareValues(valOf(a, m, fb), valOf(b, m, fb)) >= 0,
    }),
    lt: (a: unknown, b: unknown): Clause => ({
      __eval: (m, fb) => compareValues(valOf(a, m, fb), valOf(b, m, fb)) < 0,
    }),
    lte: (a: unknown, b: unknown): Clause => ({
      __eval: (m, fb) => compareValues(valOf(a, m, fb), valOf(b, m, fb)) <= 0,
    }),
    isNull: (a: unknown): Clause => ({
      __eval: (m, fb) => valOf(a, m, fb) == null,
    }),
    isNotNull: (a: unknown): Clause => ({
      __eval: (m, fb) => valOf(a, m, fb) != null,
    }),
    inArray: (a: unknown, arr: unknown[]): Clause => ({
      __eval: (m, fb) => arr.includes(valOf(a, m, fb)),
    }),
    notInArray: (a: unknown, arr: unknown[]): Clause => ({
      __eval: (m, fb) => !arr.includes(valOf(a, m, fb)),
    }),
    like: (a: unknown, pattern: string): Clause => {
      const re = sqlLikeToRegExp(pattern);
      return {
        __eval: (m, fb) => {
          const v = valOf(a, m, fb);
          return typeof v === "string" && re.test(v);
        },
      };
    },
    asc: (col: unknown): OrderSpec => ({ __orderCol: col, __dir: "asc" }),
    desc: (col: unknown): OrderSpec => ({ __orderCol: col, __dir: "desc" }),
    and: (...clauses: unknown[]): Clause => ({
      __eval: (m, fb) => clauses.every((c) => evalFilter(c, m, fb)),
    }),
    or: (...clauses: unknown[]): Clause => ({
      __eval: (m, fb) => clauses.some((c) => evalFilter(c, m, fb)),
    }),
  };
});

vi.mock("../authorization/operationAuthority", async (importActual) => ({
  ...(await importActual<typeof import("../authorization/operationAuthority")>()),
  assertOperationAuthorityTx: authMocks.assertOperationAuthorityTx,
  loadOperationUserTx: authMocks.loadOperationUserTx,
}));

vi.mock("../tx", () => ({
  requireDb: () => mockDb,
  withTx: <T>(fn: (tx: typeof mockDb) => Promise<T>) => fn(mockDb),
  withStudioTx: <T>(fn: (tx: typeof mockDb) => Promise<T>) => fn(mockDb),
}));

vi.mock("../../db", () => ({
  getDb: () => mockDb,
  requireDb: () => mockDb,
}));

function buildMockImageStore() {
  return {
    put: async (key: string, bytes: Buffer, mime: string) => {
      putCalls.push(key);
      const existed = storedObjects.has(key);
      storedObjects.set(key, { bytes, mime });
      return { key, bytes: bytes.length, existed };
    },
    head: async (key: string) => {
      const entry = storedObjects.get(key);
      return entry ? { exists: true, bytes: entry.bytes.length } : { exists: false };
    },
    getStream: async (key: string) => {
      const entry = storedObjects.get(key);
      return entry ? Readable.from([entry.bytes]) : null;
    },
    getBuffer: async (key: string) => storedObjects.get(key)?.bytes ?? null,
    delete: async (key: string) => {
      const configured = deleteOutcomes.get(key);
      if (configured instanceof Error) throw configured;
      storedObjects.delete(key);
    },
    deleteIfUnlocked: async (key: string): Promise<"DELETED" | "LOCKED_OR_DENIED"> => {
      const configured = deleteOutcomes.get(key);
      if (configured instanceof Error) throw configured;
      if (configured === "LOCKED_OR_DENIED") return "LOCKED_OR_DENIED";
      storedObjects.delete(key);
      return "DELETED";
    },
  };
}

vi.mock("../../lib/imageStore", async (importActual) => {
  const actual = await importActual<typeof import("../../lib/imageStore")>();
  return {
    ...actual,
    getImageStore: () => buildMockImageStore(),
    assertImageStoreOperationalConfiguration: () => {
      if (!storageOperationalFlag) throw new Error("R2 unavailable");
    },
    isImageStoreOperational: () => storageOperationalFlag,
  };
});

vi.mock("../lib/imageStore", async (importActual) => {
  const actual = await importActual<typeof import("../../lib/imageStore")>();
  return {
    ...actual,
    getImageStore: () => buildMockImageStore(),
    assertImageStoreOperationalConfiguration: () => {
      if (!storageOperationalFlag) throw new Error("R2 unavailable");
    },
    isImageStoreOperational: () => storageOperationalFlag,
  };
});

vi.mock("../appNotificationService", () => ({
  createAppNotification: vi.fn().mockResolvedValue({ created: true }),
}));

vi.mock("../appNotificationOutboxService", () => ({
  enqueueAppNotificationOutbox: vi.fn().mockResolvedValue(undefined),
  reconcileAppNotificationOutbox: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("../productContentAiService", () => ({
  generateAndSaveContentDraftForProduct: vi.fn().mockResolvedValue({ draftId: null, reason: "SKIPPED" }),
}));

import { routeOperationAuthority } from "../authorization/operationAuthority";
import {
  approveStudioTask,
  assignStudioTask,
  bulkApproveStudioTasks,
  cleanupStudioStaging,
  getStudioCandidatePreview,
  getStudioSourcePreview,
  getStudioStorageHygieneStatus,
  purgeLegacyStudioOriginals,
  quickSaveBarcodeProductImage,
  revertStudioTask,
  submitStudioCandidate,
  sweepLegacyStudioOriginalsSystem,
  type ProductStudioActor,
} from "../productStudioService";
import { sweepProductStudioStagingOnce } from "../productStudioStagingWorker";

const manager: ProductStudioActor = { userId: 1, branchId: 1, role: "manager", name: "مدير" };
const reviewerManager: ProductStudioActor = { userId: 3, branchId: 1, role: "manager", name: "مدير ثان" };
const photographer: ProductStudioActor = { userId: 2, branchId: 1, role: "cashier", name: "مصور" };

function delegatedActor(path: string, role = "cashier"): ProductStudioActor {
  const user: OperationUser & { id: number } = {
    id: 2,
    role,
    operationPolicyEnabled: true,
    resolvedOperationPolicy: {
      version: 1,
      grants: { [`operation.${path}`]: true },
    },
  };
  return {
    userId: 2,
    branchId: 1,
    role,
    operationAuthority: routeOperationAuthority(user, path),
  };
}

function bytesOfDataUrl(dataUrl: string): Buffer {
  return Buffer.from(dataUrl.slice(dataUrl.indexOf(",") + 1), "base64");
}

function sha256Hex(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

describe("Product Studio R2 Edited-Only Policy & Retroactive Storage Hygiene", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state = createDbState();
    storageOperationalFlag = true;
    storedObjects.clear();
    putCalls.length = 0;
    deleteOutcomes.clear();
    authMocks.assertOperationAuthorityTx.mockResolvedValue(true);
    authMocks.loadOperationUserTx.mockImplementation(async (_tx: unknown, userId: number) => {
      const u = state.users.find((row) => Number(row.id) === Number(userId));
      return u ?? { id: userId, role: "cashier", permissionsOverride: { productStudio: "FULL" } };
    });
  });

  it("quickSaveBarcodeProductImage never uploads raw originals across ORIGINAL/FLATTEN/replace paths", async () => {
    // 1) Manager auto-approve in ORIGINAL mode stores ONLY single/studio/candidate/*
    const savedOriginalMode = await quickSaveBarcodeProductImage(manager, {
      productId: 100,
      originalDataUrl: PNG_1X1,
      processedDataUrl: PNG_1X1_ALT,
      thumbnailDataUrl: WEBP_1X1,
      mode: "ORIGINAL",
      setAsPrimary: true,
    });
    expect(savedOriginalMode.autoApproved).toBe(true);
    expect(putCalls).toHaveLength(1);
    expect(putCalls[0]).toMatch(/^single\/studio\/candidate\//);
    expect(putCalls.some((k) => k.includes("/studio/original/"))).toBe(false);

    const publishedImg = state.productImages.find((r) => Number(r.id) === savedOriginalMode.imageId);
    const publishedJob = state.productImageJobs.find((r) => Number(r.id) === savedOriginalMode.jobId);
    expect(publishedImg?.originalKey).toBeNull();
    expect(publishedJob?.originalObjectKey).toBeNull();

    // 2) Replacing an inline data:image/* catalog image decodes hash in memory without uploading studio/original/*
    putCalls.length = 0;
    state.productImages.push({
      id: 201,
      productId: 100,
      variantId: null,
      url: PNG_1X1,
      objectKey: null,
      originalKey: "single/studio/original/legacy-inline.png",
      contentHash: null,
      mime: "image/png",
      isPrimary: false,
      sortOrder: 2,
      reviewStatus: "APPROVED",
    });

    const photogReplace = await quickSaveBarcodeProductImage(photographer, {
      productId: 100,
      processedDataUrl: PNG_1X1_ALT,
      thumbnailDataUrl: WEBP_1X1,
      mode: "CUT",
      replaceImageId: 201,
    });
    expect(photogReplace.autoApproved).toBe(false);
    expect(putCalls).toHaveLength(1);
    expect(putCalls[0]).toMatch(/^single\/studio\/candidate\//);

    const pendingJob = state.productImageJobs.find((r) => Number(r.id) === photogReplace.jobId);
    expect(pendingJob?.originalObjectKey).toBeNull();
    expect(pendingJob?.sourceContentHash).toBe(sha256Hex(bytesOfDataUrl(PNG_1X1)));

    const approved = await approveStudioTask(reviewerManager, photogReplace.jobId);
    const replacedRow = state.productImages.find((r) => Number(r.id) === approved.imageId);
    expect(replacedRow?.originalKey).toBeNull();
  });

  it("assignStudioTask, sourcePreview, submitStudioCandidate, candidatePreview, bulkApprove, and revertStudioTask uphold edited-only storage", async () => {
    // A) Inline data:image/* catalog source image: zero studio/original/* uploads + functional getStudioSourcePreview
    state.productImages.push({
      id: 301,
      productId: 100,
      variantId: null,
      url: PNG_1X1,
      objectKey: null,
      originalKey: null,
      contentHash: null,
      mime: "image/png",
      isPrimary: true,
      sortOrder: 0,
      reviewStatus: "APPROVED",
    });

    const inlineTask = await assignStudioTask(manager, {
      productId: 100,
      assigneeId: photographer.userId,
      sourceImageId: 301,
    });
    expect(putCalls).toEqual([]);
    const inlineJob = state.productImageJobs.find((j) => Number(j.id) === inlineTask.taskId);
    expect(inlineJob?.originalObjectKey).toBeNull();
    expect(inlineJob?.sourceContentHash).toBe(sha256Hex(bytesOfDataUrl(PNG_1X1)));

    const sourcePreview = await getStudioSourcePreview(photographer, inlineTask.taskId);
    expect(sourcePreview).toEqual({
      base64: bytesOfDataUrl(PNG_1X1).toString("base64"),
      mime: "image/png",
    });

    // Submit without originalDataUrl
    await submitStudioCandidate(photographer, {
      taskId: inlineTask.taskId,
      processedDataUrl: PNG_1X1_ALT,
      thumbnailDataUrl: WEBP_1X1,
      mode: "FLATTEN",
    });
    expect(putCalls).toHaveLength(1);
    expect(putCalls[0]).toMatch(/^single\/studio\/candidate\//);

    const candPreview = await getStudioCandidatePreview(reviewerManager, inlineTask.taskId);
    expect(candPreview.originalBase64).toBeNull();
    expect(candPreview.originalMime).toBeNull();
    expect(candPreview.processedBase64).toBe(bytesOfDataUrl(PNG_1X1_ALT).toString("base64"));

    // Approve converts image 301 to a published candidate image with originalKey = null
    await approveStudioTask(reviewerManager, inlineTask.taskId);
    const published301 = state.productImages.find((r) => Number(r.id) === 301);
    expect(published301?.objectKey).toMatch(/^single\/studio\/candidate\//);
    expect(published301?.originalKey).toBeNull();

    // B) Re-editing published candidate image 301 keeps candidate originalObjectKey (0 new puts) and supports revertStudioTask
    putCalls.length = 0;
    const secondTask = await assignStudioTask(manager, {
      productId: 100,
      assigneeId: photographer.userId,
      sourceImageId: 301,
    });
    expect(putCalls).toEqual([]);

    await submitStudioCandidate(photographer, {
      taskId: secondTask.taskId,
      processedDataUrl: PNG_1X1,
      thumbnailDataUrl: WEBP_1X1,
      mode: "CUT",
    });
    const previewWithCandSource = await getStudioCandidatePreview(reviewerManager, secondTask.taskId);
    expect(previewWithCandSource.originalBase64).toBe(bytesOfDataUrl(PNG_1X1_ALT).toString("base64"));
    expect(previewWithCandSource.processedBase64).toBe(bytesOfDataUrl(PNG_1X1).toString("base64"));

    await approveStudioTask(reviewerManager, secondTask.taskId);
    const reverted = await revertStudioTask(reviewerManager, secondTask.taskId);
    expect(reverted.imageId).toBe(301);
    const afterRevert = state.productImages.find((r) => Number(r.id) === 301);
    expect(afterRevert?.contentHash).toBe(sha256Hex(bytesOfDataUrl(PNG_1X1_ALT)));
    expect(afterRevert?.originalKey).toBeNull();

    // C) bulkApproveStudioTasks clears legacy raw originalObjectKey on jobs and sets productImages.originalKey = null
    const candBytes = bytesOfDataUrl(PNG_1X1);
    const candHash = sha256Hex(candBytes);
    const candKey = `single/studio/candidate/ab/${candHash}.png`;
    storedObjects.set(candKey, { bytes: candBytes, mime: "image/png" });
    state.productImageJobs.push({
      id: 990,
      productId: 100,
      variantId: null,
      branchId: 1,
      sourceImageId: null,
      originalObjectKey: "single/studio/original/ab/legacy-raw.png",
      processedObjectKey: candKey,
      processedContentHash: candHash,
      processedMime: "image/png",
      processedBytes: candBytes.length,
      processedWidth: 1,
      processedHeight: 1,
      processedUrl: WEBP_1X1,
      mode: "AI",
      status: "PENDING_REVIEW",
      assignedTo: photographer.userId,
      submittedBy: photographer.userId,
      activeSlot: 1,
      revision: 1,
    });

    const bulkRes = await bulkApproveStudioTasks(reviewerManager, { taskIds: [990] });
    expect(bulkRes.approvedCount).toBe(1);
    const bulkJob = state.productImageJobs.find((j) => Number(j.id) === 990);
    expect(bulkJob?.originalObjectKey).toBeNull();
    const bulkImg = state.productImages.find((r) => Number(r.publishedStudioJobId) === 990);
    expect(bulkImg?.originalKey).toBeNull();
  });

  it("enforces RBAC + transactional operation authority on storageHygieneStatus and purgeLegacyOriginals", async () => {
    await expect(getStudioStorageHygieneStatus(photographer)).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    await expect(purgeLegacyStudioOriginals(photographer)).rejects.toMatchObject({
      code: "FORBIDDEN",
    });

    // Delegated status grant cannot call purge
    const statusReader = delegatedActor("productStudio.storageHygieneStatus");
    const status = await getStudioStorageHygieneStatus(statusReader);
    expect(status.editedOnlyPolicyActive).toBe(true);
    await expect(purgeLegacyStudioOriginals(statusReader)).rejects.toMatchObject({
      code: "FORBIDDEN",
    });

    // Mid-session revoked delegated status grant fails closed inside assertStudioOperationTx
    authMocks.assertOperationAuthorityTx.mockRejectedValueOnce(new Error("status_authority_revoked"));
    await expect(getStudioStorageHygieneStatus(statusReader)).rejects.toThrow(
      "status_authority_revoked",
    );

    // Revoked delegated purge authority fails closed before touching DB rows
    state.productImages.push({
      id: 401,
      productId: 100,
      url: "/api/img/product/401",
      objectKey: "single/studio/candidate/401.webp",
      originalKey: "single/studio/original/401-raw.png",
      reviewStatus: "APPROVED",
    });
    authMocks.assertOperationAuthorityTx.mockRejectedValueOnce(new Error("authority_revoked"));
    const purger = delegatedActor("productStudio.purgeLegacyOriginals");
    await expect(purgeLegacyStudioOriginals(purger)).rejects.toThrow("authority_revoked");
    expect(state.productImages.find((r) => Number(r.id) === 401)?.originalKey).toBe(
      "single/studio/original/401-raw.png",
    );
  });

  it("detaches legacy originals into PENDING staging, handles DELETED / LOCKED_OR_DENIED / TRANSIENT_ERROR outcomes, and logs audit", async () => {
    const rawUnlocked = "single/studio/original/aa/unlocked-old.png";
    const rawLocked = "single/studio/original/bb/locked-recent.png";
    const rawTransient = "company-2/studio/original/cc/transient-503.png";
    const rawOrphanStaging = "single/studio/original/dd/referenced-staging.png";
    const candPublishedA = "single/studio/candidate/ee/published-a.webp";
    const candPublishedB = "single/studio/candidate/ff/published-b.webp";

    for (const k of [
      rawUnlocked,
      rawLocked,
      rawTransient,
      rawOrphanStaging,
      candPublishedA,
      candPublishedB,
    ]) {
      storedObjects.set(k, { bytes: Buffer.from(k), mime: "image/png" });
    }

    deleteOutcomes.set(rawUnlocked, "DELETED");
    deleteOutcomes.set(rawLocked, "LOCKED_OR_DENIED");
    deleteOutcomes.set(rawTransient, new Error("ServiceUnavailable: slow down"));
    deleteOutcomes.set(rawOrphanStaging, "DELETED");

    state.productImages.push(
      {
        id: 501,
        productId: 100,
        url: "/api/img/product/501",
        objectKey: candPublishedA,
        originalKey: rawUnlocked,
        bytes: 42_000,
        reviewStatus: "APPROVED",
      },
      {
        id: 502,
        productId: 100,
        url: "/api/img/product/502",
        objectKey: candPublishedB,
        originalKey: rawLocked,
        bytes: 58_000,
        reviewStatus: "APPROVED",
      },
    );
    state.productImageJobs.push(
      {
        id: 601,
        productId: 100,
        status: "APPROVED",
        originalObjectKey: rawUnlocked, // duplicates 501's key to verify deduplicated staging & count
        processedObjectKey: candPublishedA,
      },
      {
        id: 602,
        productId: 100,
        status: "APPROVED",
        originalObjectKey: rawTransient,
        processedObjectKey: candPublishedB,
      },
      {
        id: 603,
        productId: 100,
        status: "APPROVED",
        // Non-raw candidate rollback snapshot MUST NOT be detached!
        originalObjectKey: candPublishedA,
        processedObjectKey: candPublishedB,
      },
    );
    state.productImageObjectStaging.push({
      objectKey: rawOrphanStaging,
      state: "REFERENCED",
      touchedAt: new Date("2026-01-10T00:00:00.000Z"),
    });

    const beforeStatus = await getStudioStorageHygieneStatus(manager);
    expect(beforeStatus).toEqual({
      editedOnlyPolicyActive: true,
      storageOperational: true,
      attachedProductImageOriginals: 2,
      attachedJobOriginals: 2,
      pendingStagingOriginals: 1,
      totalRemainingOriginals: 4, // distinct: rawUnlocked, rawLocked, rawTransient, rawOrphanStaging
      publishedEditedCount: 2,
      publishedEditedBytes: 100_000,
    });

    const purgeResult = await purgeLegacyStudioOriginals(manager, { batchLimit: 250 });
    expect(purgeResult).toEqual({
      detachedImageRefs: 2,
      detachedJobRefs: 2,
      attemptedR2Deletes: 4,
      deletedFromR2: 2, // rawUnlocked + rawOrphanStaging
      deferredByBucketLock: 1, // rawLocked
      transientErrors: 1, // rawTransient
      remainingPendingOriginals: 2, // rawLocked + rawTransient remain PENDING for future hourly sweeps
      remainingAttachedRefs: 0,
    });

    // All productImages.originalKey and raw job.originalObjectKey are NULL, while candidate rollback snapshot on job 603 is untouched
    expect(state.productImages.every((r) => r.originalKey === null)).toBe(true);
    expect(state.productImageJobs.find((j) => Number(j.id) === 601)?.originalObjectKey).toBeNull();
    expect(state.productImageJobs.find((j) => Number(j.id) === 602)?.originalObjectKey).toBeNull();
    expect(state.productImageJobs.find((j) => Number(j.id) === 603)?.originalObjectKey).toBe(
      candPublishedA,
    );

    // Candidate objects remain untouched in R2; unlocked originals deleted; locked/transient kept in R2 + PENDING staging
    expect(storedObjects.has(candPublishedA)).toBe(true);
    expect(storedObjects.has(candPublishedB)).toBe(true);
    expect(storedObjects.has(rawUnlocked)).toBe(false);
    expect(storedObjects.has(rawOrphanStaging)).toBe(false);
    expect(storedObjects.has(rawLocked)).toBe(true);
    expect(storedObjects.has(rawTransient)).toBe(true);

    const remainingStagingKeys = state.productImageObjectStaging.map((r) => r.objectKey).sort();
    expect(remainingStagingKeys).toEqual([rawTransient, rawLocked].sort());
    expect(state.productImageObjectStaging.every((r) => r.state === "PENDING")).toBe(true);

    // Audit log written
    const purgeAudit = state.auditLogs.find(
      (a) => a.action === "productStudio.purgeLegacyOriginals",
    );
    expect(purgeAudit).toBeDefined();
    expect(purgeAudit?.newValue).toEqual(purgeResult);

    // Default R2_GC_MODE=audit keeps automatic background sweep strictly non-destructive
    const auditSwept = await sweepProductStudioStagingOnce({
      env: { R2_GC_MODE: "audit" },
    });
    expect(auditSwept).toBe(0);
    expect(storedObjects.has(rawLocked)).toBe(true);
    expect(storedObjects.has(rawTransient)).toBe(true);

    // Under R2_GC_MODE=delete + authorization, <90d rows are deferred by retention window, and >=90d rows are swept once unlocked
    deleteOutcomes.set(rawLocked, "DELETED");
    deleteOutcomes.set(rawTransient, "DELETED");
    const preRetentionSwept = await sweepProductStudioStagingOnce({
      env: { R2_GC_MODE: "delete", R2_GC_DELETE_CONFIRM: "DELETE_RETAINED_R2_OBJECTS" },
      loadDeletionAuthorization: async () => ({ authorize: () => {} }),
    });
    expect(preRetentionSwept).toBe(0);
    expect(storedObjects.has(rawLocked)).toBe(true);

    const ninetyOneDaysLater = new Date(Date.now() + 91 * 24 * 60 * 60_000);
    // Global manifest/DR proof failure fails closed without deleting anything
    await expect(
      sweepLegacyStudioOriginalsSystem(200, {
        env: { R2_GC_MODE: "delete", R2_GC_DELETE_CONFIRM: "DELETE_RETAINED_R2_OBJECTS" },
        now: ninetyOneDaysLater,
        loadDeletionAuthorization: async () => {
          throw new Error("R2_GC_MIRROR_MANIFEST_REQUIRED");
        },
      }),
    ).rejects.toThrow("R2_GC_MIRROR_MANIFEST_REQUIRED");
    expect(storedObjects.has(rawLocked)).toBe(true);

    // Historical company-N/studio/original/* keys and per-key unproven keys are deferred + rescheduled
    // without blocking eligible single/studio/original/* keys in the same batch!
    const authorizedKeys: string[] = [];
    const sweptCount = await sweepProductStudioStagingOnce({
      env: { R2_GC_MODE: "delete", R2_GC_DELETE_CONFIRM: "DELETE_RETAINED_R2_OBJECTS" },
      now: ninetyOneDaysLater,
      loadDeletionAuthorization: async () => ({
        authorize: (objectKey: string) => {
          if (!objectKey.startsWith("single/studio/")) {
            throw new Error("R2_GC_OBJECT_TENANT_SCOPE_MISMATCH");
          }
          authorizedKeys.push(objectKey);
        },
      }),
    });
    expect(sweptCount).toBe(1);
    expect(authorizedKeys).toEqual([rawLocked]);
    expect(storedObjects.has(rawLocked)).toBe(false);
    // Out-of-scope company-2/studio/original/* key remains preserved & rescheduled in PENDING staging until explicit manager purge
    expect(storedObjects.has(rawTransient)).toBe(true);
    const rescheduledCompanyRow = state.productImageObjectStaging.find(
      (r) => r.objectKey === rawTransient,
    );
    expect(rescheduledCompanyRow?.touchedAt).toEqual(ninetyOneDaysLater);

    // Explicit manager purge reclaims the remaining company-2/studio/original/* key
    const finalManagerPurge = await purgeLegacyStudioOriginals(manager, { batchLimit: 50 });
    expect(finalManagerPurge.deletedFromR2).toBe(1);
    expect(storedObjects.has(rawTransient)).toBe(false);

    const afterStatus = await getStudioStorageHygieneStatus(manager);
    expect(afterStatus).toEqual({
      editedOnlyPolicyActive: true,
      storageOperational: true,
      attachedProductImageOriginals: 0,
      attachedJobOriginals: 0,
      pendingStagingOriginals: 0,
      totalRemainingOriginals: 0,
      publishedEditedCount: 2,
      publishedEditedBytes: 100_000,
    });
  });

  it("protects live published objectKey/processedObjectKey even under studio/original/*, avoids head-of-line blocking, preserves Bucket-Locked staging rows in cleanupStudioStaging, and serializes concurrent cron + UI purges", async () => {
    const prevGcMode = process.env.R2_GC_MODE;
    const prevGcConfirm = process.env.R2_GC_DELETE_CONFIRM;
    try {
      const livePublishedRawKey = "single/studio/original/11/live-published.png";
      const activeJobProcessedRawKey = "single/studio/original/22/active-processed.png";
      const lockedRecentRawKey = "single/studio/original/33/locked-recent.png";
      const unlockedRawKey = "single/studio/original/44/unlocked.png";
      const customizerLogoKey = "single/storefront-customizer/logo/55/customer-logo.png";

      for (const k of [
        livePublishedRawKey,
        activeJobProcessedRawKey,
        lockedRecentRawKey,
        unlockedRawKey,
        customizerLogoKey,
      ]) {
        storedObjects.set(k, { bytes: Buffer.from(k), mime: "image/png" });
      }
      deleteOutcomes.set(lockedRecentRawKey, "LOCKED_OR_DENIED");
      deleteOutcomes.set(unlockedRawKey, "DELETED");

      state.productImages.push({
        id: 701,
        productId: 100,
        url: "/api/img/product/701",
        objectKey: livePublishedRawKey,
        originalKey: livePublishedRawKey,
        reviewStatus: "APPROVED",
      });
      state.productImageJobs.push(
        {
          id: 801,
          productId: 100,
          status: "PENDING_REVIEW",
          originalObjectKey: lockedRecentRawKey,
          processedObjectKey: activeJobProcessedRawKey,
        },
        {
          id: 802,
          productId: 100,
          status: "APPROVED",
          originalObjectKey: unlockedRawKey,
          processedObjectKey: "single/studio/candidate/66/published.webp",
        },
      );
      const hundredDaysAgo = new Date(Date.now() - 100 * 24 * 60 * 60_000);
      state.productImageObjectStaging.push(
        {
          objectKey: livePublishedRawKey,
          state: "PENDING",
          referencedAt: hundredDaysAgo,
          touchedAt: hundredDaysAgo,
        },
        {
          objectKey: activeJobProcessedRawKey,
          state: "PENDING",
          referencedAt: hundredDaysAgo,
          touchedAt: hundredDaysAgo,
        },
      );

      // Concurrent authorized GC cron sweep + manager UI purge serialize cleanly without double-counting or races
      const [cronRes, managerRes] = await Promise.all([
        sweepLegacyStudioOriginalsSystem(1, {
          env: { R2_GC_MODE: "delete", R2_GC_DELETE_CONFIRM: "DELETE_RETAINED_R2_OBJECTS" },
          now: new Date(Date.now() + 91 * 24 * 60 * 60_000),
          loadDeletionAuthorization: async () => ({ authorize: () => {} }),
        }),
        purgeLegacyStudioOriginals(manager, { batchLimit: 10 }),
      ]);

      expect(cronRes.detachedImageRefs + managerRes.detachedImageRefs).toBe(1);
      expect(cronRes.detachedJobRefs + managerRes.detachedJobRefs).toBe(2);
      expect(cronRes.deletedFromR2 + managerRes.deletedFromR2).toBe(1); // only unlockedRawKey deleted

      // Live published objectKey, active job processedObjectKey, customizer asset, and Bucket-Locked original remain intact
      expect(storedObjects.has(livePublishedRawKey)).toBe(true);
      expect(storedObjects.has(activeJobProcessedRawKey)).toBe(true);
      expect(storedObjects.has(customizerLogoKey)).toBe(true);
      expect(storedObjects.has(lockedRecentRawKey)).toBe(true);
      expect(storedObjects.has(unlockedRawKey)).toBe(false);

      // Even under R2_GC_MODE=delete, cleanupStudioStaging MUST NOT delete livePublishedRawKey, activeJobProcessedRawKey,
      // or drop the staging row of a Bucket-Locked 100-day-old original when R2 returns 403 LOCKED_OR_DENIED!
      const lockedStagingRow = state.productImageObjectStaging.find(
        (r) => r.objectKey === lockedRecentRawKey,
      );
      expect(lockedStagingRow).toBeDefined();
      lockedStagingRow!.referencedAt = hundredDaysAgo;
      lockedStagingRow!.touchedAt = hundredDaysAgo;

      process.env.R2_GC_MODE = "delete";
      process.env.R2_GC_DELETE_CONFIRM = "DELETE_RETAINED_R2_OBJECTS";
      const gcRemoved = await cleanupStudioStaging(10, {
        loadDeletionAuthorization: async () => ({ authorize: () => {} }),
      });
      expect(gcRemoved).toBe(0);
      expect(storedObjects.has(livePublishedRawKey)).toBe(true);
      expect(storedObjects.has(activeJobProcessedRawKey)).toBe(true);
      expect(storedObjects.has(lockedRecentRawKey)).toBe(true);
      expect(
        state.productImageObjectStaging.some((r) => r.objectKey === lockedRecentRawKey),
      ).toBe(true);

      // Hygiene status excludes live-protected raw keys from cleanable pending count (only lockedRecentRawKey remains pending)
      const status = await getStudioStorageHygieneStatus(manager);
      expect(status.attachedProductImageOriginals).toBe(0);
      expect(status.attachedJobOriginals).toBe(0);
      expect(status.pendingStagingOriginals).toBe(1);
      expect(status.totalRemainingOriginals).toBe(1);
    } finally {
      process.env.R2_GC_MODE = prevGcMode;
      process.env.R2_GC_DELETE_CONFIRM = prevGcConfirm;
    }
  });

  it("resets 90-day retention start when detaching REFERENCED originals while preserving retention start on already-PENDING originals", async () => {
    const t0 = new Date("2026-12-09T15:00:00.000Z");
    const hundredTwentyDaysBefore = new Date(t0.getTime() - 120 * 24 * 60 * 60_000);
    const attachedReferencedKey = "single/studio/original/77/attached-referenced.png";
    const standaloneReferencedKey = "single/studio/original/88/standalone-referenced.png";
    const alreadyPendingOldKey = "single/studio/original/99/already-pending-old.png";

    for (const k of [attachedReferencedKey, standaloneReferencedKey, alreadyPendingOldKey]) {
      storedObjects.set(k, { bytes: Buffer.from(k), mime: "image/png" });
      deleteOutcomes.set(k, "DELETED");
    }

    state.productImages.push({
      id: 901,
      productId: 100,
      url: "/api/img/product/901",
      objectKey: "single/studio/candidate/99/published-901.webp",
      originalKey: attachedReferencedKey,
      reviewStatus: "APPROVED",
    });
    state.productImageObjectStaging.push(
      {
        objectKey: attachedReferencedKey,
        state: "REFERENCED",
        referencedAt: hundredTwentyDaysBefore,
        touchedAt: hundredTwentyDaysBefore,
      },
      {
        objectKey: standaloneReferencedKey,
        state: "REFERENCED",
        referencedAt: hundredTwentyDaysBefore,
        touchedAt: hundredTwentyDaysBefore,
      },
      {
        objectKey: alreadyPendingOldKey,
        state: "PENDING",
        referencedAt: hundredTwentyDaysBefore,
        touchedAt: hundredTwentyDaysBefore,
      },
    );

    const gcEnv = {
      R2_GC_MODE: "delete",
      R2_GC_DELETE_CONFIRM: "DELETE_RETAINED_R2_OBJECTS",
    };

    // Pass 1 at t0: alreadyPendingOldKey (>=90d unreferenced) is deleted immediately,
    // whereas both REFERENCED keys reset referencedAt to t0 upon detaching to PENDING and are deferred!
    const pass1 = await sweepLegacyStudioOriginalsSystem(50, {
      env: gcEnv,
      now: t0,
      loadDeletionAuthorization: async () => ({ authorize: () => {} }),
    });
    expect(pass1.detachedImageRefs).toBe(1);
    expect(pass1.deletedFromR2).toBe(1);
    expect(storedObjects.has(alreadyPendingOldKey)).toBe(false);
    expect(storedObjects.has(attachedReferencedKey)).toBe(true);
    expect(storedObjects.has(standaloneReferencedKey)).toBe(true);

    const stagedAttached = state.productImageObjectStaging.find(
      (r) => r.objectKey === attachedReferencedKey,
    );
    const stagedStandalone = state.productImageObjectStaging.find(
      (r) => r.objectKey === standaloneReferencedKey,
    );
    expect(stagedAttached?.state).toBe("PENDING");
    expect(stagedAttached?.referencedAt).toEqual(t0);
    expect(stagedStandalone?.state).toBe("PENDING");
    expect(stagedStandalone?.referencedAt).toEqual(t0);

    // Pass 2 at t0 + 91 days: both detached keys have completed their 90-day post-detach window and are deleted
    const pass2 = await sweepLegacyStudioOriginalsSystem(50, {
      env: gcEnv,
      now: new Date(t0.getTime() + 91 * 24 * 60 * 60_000),
      loadDeletionAuthorization: async () => ({ authorize: () => {} }),
    });
    expect(pass2.deletedFromR2).toBe(2);
    expect(storedObjects.has(attachedReferencedKey)).toBe(false);
    expect(storedObjects.has(standaloneReferencedKey)).toBe(false);
  });
});
