import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import zlib from "node:zlib";
import { afterEach, beforeAll, describe, expect, it } from "vitest";

interface ArchiverCliOptions {
  help: boolean;
  dryRun: boolean;
  execute: boolean;
  olderThanDays: number;
  batchSize: number;
  maxBatches: number | null;
  sleepMs: number;
  exportDir: string | null;
  purgeHot: boolean;
  manageDeleteTrigger: boolean;
}

interface CanonicalAuditRow {
  id: number;
  userId: number | null;
  branchId: number | null;
  action: string;
  entityType: string;
  entityId: string | null;
  oldValue: unknown;
  newValue: unknown;
  operation: unknown;
  screenPath: string | null;
  ipAddress: string | null;
  createdAtMs: number;
}

interface AuditBatchDigest {
  count: number;
  minId: number | null;
  maxId: number | null;
  sha256: string;
  rowDigests: Map<number, string>;
  canonicalRows: CanonicalAuditRow[];
}

interface ColdCandidateSummary {
  totalCandidates: number;
  minId: number | null;
  maxId: number | null;
  oldestAt: string | null;
  newestAt: string | null;
}

interface ArchiverDbAdapter {
  ensureArchiveTableExists(): Promise<boolean>;
  hasArchiveImmutabilityTriggers?(): Promise<boolean>;
  ensureArchiveImmutabilityTriggers?(): Promise<void>;
  inspectColdCandidates(cutoffDate: Date): Promise<ColdCandidateSummary>;
  fetchHotBatch(cutoffDate: Date, afterId: number, limit: number): Promise<unknown[]>;
  copyBatchToArchive(ids: number[]): Promise<number>;
  fetchArchiveRowsByIds(ids: number[]): Promise<unknown[]>;
  hasHotDeleteTrigger(): Promise<boolean>;
  dropHotDeleteTrigger(): Promise<void>;
  restoreHotDeleteTrigger(): Promise<void>;
  deleteHotRowsByIds(ids: number[]): Promise<number>;
  close(): Promise<void>;
}

interface ColdArchiverResult {
  mode: "dry-run" | "execute";
  archiveTableReady?: boolean;
  cutoffIso: string;
  olderThanDays: number;
  candidates: ColdCandidateSummary;
  archivedRows: number;
  purgedHotRows: number;
  firstId?: number | null;
  lastId?: number | null;
  batchCount: number;
  overallSha256: string | null;
  manifestPath: string | null;
  jsonlGzPath: string | null;
  triggerTemporarilySuspended?: boolean;
}

interface ColdArchiverModule {
  MIN_RETENTION_DAYS: number;
  CLI_HELP_AR: string;
  parseArchiverCliArgs(argv?: string[]): ArchiverCliOptions;
  canonicalizeAuditRowForDigest(row: unknown): CanonicalAuditRow;
  sha256Hex(input: string | Buffer): string;
  computeAuditBatchDigest(rows: unknown[]): AuditBatchDigest;
  verifyBatchParity(hotDigest: AuditBatchDigest, archiveDigest: AuditBatchDigest): boolean;
  runColdAuditArchiver(
    options: ArchiverCliOptions,
    deps?: {
      adapter: ArchiverDbAdapter;
      now?: Date;
      sleep?: (ms: number) => Promise<void>;
      logger?: { log: (...args: unknown[]) => void };
    },
  ): Promise<ColdArchiverResult>;
}

const archiverModuleUrl = pathToFileURL(
  path.resolve(import.meta.dirname, "../archive-cold-audit-logs.mjs"),
).href;
let CLI_HELP_AR: ColdArchiverModule["CLI_HELP_AR"];
let MIN_RETENTION_DAYS: ColdArchiverModule["MIN_RETENTION_DAYS"];
let canonicalizeAuditRowForDigest: ColdArchiverModule["canonicalizeAuditRowForDigest"];
let computeAuditBatchDigest: ColdArchiverModule["computeAuditBatchDigest"];
let parseArchiverCliArgs: ColdArchiverModule["parseArchiverCliArgs"];
let runColdAuditArchiver: ColdArchiverModule["runColdAuditArchiver"];
let sha256Hex: ColdArchiverModule["sha256Hex"];
let verifyBatchParity: ColdArchiverModule["verifyBatchParity"];

beforeAll(async () => {
  const mod = (await import(archiverModuleUrl)) as ColdArchiverModule;
  CLI_HELP_AR = mod.CLI_HELP_AR;
  MIN_RETENTION_DAYS = mod.MIN_RETENTION_DAYS;
  canonicalizeAuditRowForDigest = mod.canonicalizeAuditRowForDigest;
  computeAuditBatchDigest = mod.computeAuditBatchDigest;
  parseArchiverCliArgs = mod.parseArchiverCliArgs;
  runColdAuditArchiver = mod.runColdAuditArchiver;
  sha256Hex = mod.sha256Hex;
  verifyBatchParity = mod.verifyBatchParity;
});

type SimAuditRow = {
  id: number;
  userId: number | null;
  branchId: number | null;
  action: string;
  entityType: string;
  entityId: string | null;
  oldValue: unknown;
  newValue: unknown;
  operation: unknown;
  screenPath: string | null;
  ipAddress: string | null;
  createdAt: Date | string;
};

function createInMemoryArchiverAdapter(
  initialHotRows: SimAuditRow[],
  opts: {
    archiveTableExists?: boolean;
    archiveTriggersActive?: boolean;
    canInstallArchiveTriggers?: boolean;
    hotDeleteTriggerActive?: boolean;
    corruptArchiveRowId?: number;
    failDeleteOnBatch?: number;
  } = {},
) {
  const hotMap = new Map<number, SimAuditRow>(
    initialHotRows.map((r) => [r.id, structuredClone(r)]),
  );
  const archiveMap = new Map<number, SimAuditRow>();
  let archiveExists = opts.archiveTableExists ?? true;
  let archiveTriggersActive = opts.archiveTriggersActive ?? true;
  const canInstallArchiveTriggers = opts.canInstallArchiveTriggers ?? true;
  let triggerActive = opts.hotDeleteTriggerActive ?? true;
  let deleteCalls = 0;

  return {
    getHotMap: () => hotMap,
    getArchiveMap: () => archiveMap,
    isTriggerActive: () => triggerActive,
    areArchiveTriggersActive: () => archiveTriggersActive,

    async ensureArchiveTableExists() {
      return archiveExists;
    },

    async hasArchiveImmutabilityTriggers() {
      return archiveTriggersActive;
    },

    async ensureArchiveImmutabilityTriggers() {
      if (canInstallArchiveTriggers) {
        archiveTriggersActive = true;
      }
    },

    async inspectColdCandidates(cutoffDate: Date) {
      const cutoffMs = cutoffDate.getTime();
      const matching = Array.from(hotMap.values())
        .filter((r) => new Date(r.createdAt).getTime() < cutoffMs)
        .sort((a, b) => a.id - b.id);
      return {
        totalCandidates: matching.length,
        minId: matching.length ? matching[0].id : null,
        maxId: matching.length ? matching[matching.length - 1].id : null,
        oldestAt: matching.length ? new Date(matching[0].createdAt).toISOString() : null,
        newestAt: matching.length
          ? new Date(matching[matching.length - 1].createdAt).toISOString()
          : null,
      };
    },

    async fetchHotBatch(cutoffDate: Date, afterId: number, limit: number) {
      const cutoffMs = cutoffDate.getTime();
      return Array.from(hotMap.values())
        .filter((r) => r.id > afterId && new Date(r.createdAt).getTime() < cutoffMs)
        .sort((a, b) => a.id - b.id)
        .slice(0, limit)
        .map((r) => structuredClone(r));
    },

    async copyBatchToArchive(ids: number[]) {
      let inserted = 0;
      for (const id of ids) {
        if (archiveMap.has(id)) continue;
        const row = hotMap.get(id);
        if (!row) continue;
        const copy = structuredClone(row);
        // محاكاة إعادة ترتيب مفاتيح JSON في محرك MySQL 8.0 عند الإدخال في عمود JSON:
        if (copy.newValue && typeof copy.newValue === "object" && !Array.isArray(copy.newValue)) {
          const reversedEntries = Object.entries(copy.newValue as Record<string, unknown>).reverse();
          copy.newValue = Object.fromEntries(reversedEntries);
        }
        if (opts.corruptArchiveRowId === id) {
          copy.action = `${copy.action}.corrupted`;
        }
        archiveMap.set(id, copy);
        inserted += 1;
      }
      return inserted;
    },

    async fetchArchiveRowsByIds(ids: number[]) {
      return ids
        .map((id) => archiveMap.get(id))
        .filter((r): r is SimAuditRow => r != null)
        .sort((a, b) => a.id - b.id)
        .map((r) => structuredClone(r));
    },

    async hasHotDeleteTrigger() {
      return triggerActive;
    },

    async dropHotDeleteTrigger() {
      triggerActive = false;
    },

    async restoreHotDeleteTrigger() {
      triggerActive = true;
    },

    async deleteHotRowsByIds(ids: number[]) {
      deleteCalls += 1;
      if (triggerActive) {
        throw new Error("auditLogs is append-only and immutable");
      }
      if (opts.failDeleteOnBatch === deleteCalls) {
        throw new Error("Simulated mid-purge I/O failure");
      }
      let deleted = 0;
      for (const id of ids) {
        if (hotMap.delete(id)) deleted += 1;
      }
      return deleted;
    },

    async close() {},
  };
}

function buildSampleRows(nowMs: number) {
  const rows: SimAuditRow[] = [];
  const coldBaseMs = nowMs - 400 * 24 * 60 * 60 * 1000;
  for (let i = 1; i <= 250; i++) {
    rows.push({
      id: i,
      userId: (i % 5) + 1,
      branchId: (i % 2) + 1,
      action: i % 10 === 0 ? "sale.create" : "system.job.web_push_outbox",
      entityType: i % 10 === 0 ? "invoice" : "systemJob",
      entityId: String(1000 + i),
      oldValue: null,
      newValue: { zKey: `val-${i}`, aCount: i, nested: { second: 2, first: 1 } },
      operation: { v: 1, outcome: "SUCCESS", actor: { source: i % 10 === 0 ? "user" : "system" } },
      screenPath: i % 10 === 0 ? "/pos" : null,
      ipAddress: "127.0.0.1",
      createdAt: new Date(coldBaseMs + i * 60_000),
    });
  }
  const hotBaseMs = nowMs - 5 * 24 * 60 * 60 * 1000;
  for (let i = 251; i <= 280; i++) {
    rows.push({
      id: i,
      userId: 2,
      branchId: 1,
      action: "invoice.print_authorized",
      entityType: "invoice",
      entityId: String(5000 + i),
      oldValue: null,
      newValue: { purpose: "ORIGINAL" },
      operation: { v: 1, outcome: "SUCCESS", actor: { source: "user" } },
      screenPath: "/sales-invoices",
      ipAddress: "10.0.0.5",
      createdAt: new Date(hotBaseMs + i * 60_000),
    });
  }
  return rows;
}

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("archive-cold-audit-logs CLI & forensic SHA-256 parity engine", () => {
  it("defaults to --dry-run and enforces retention/batch/trigger safety invariants", () => {
    const defaults = parseArchiverCliArgs([]);
    expect(defaults.dryRun).toBe(true);
    expect(defaults.execute).toBe(false);
    expect(defaults.olderThanDays).toBe(365);
    expect(defaults.batchSize).toBe(2000);
    expect(defaults.purgeHot).toBe(false);
    expect(defaults.manageDeleteTrigger).toBe(false);
    expect(CLI_HELP_AR).toContain("trg_auditLogs_immutable_delete");

    expect(() => parseArchiverCliArgs([`--older-than-days=${MIN_RETENTION_DAYS - 1}`])).toThrow(
      /older-than-days/,
    );
    expect(() => parseArchiverCliArgs(["--batch-size=50"])).toThrow(/batch-size/);
    expect(() => parseArchiverCliArgs(["--batch-size=9000"])).toThrow(/batch-size/);
    expect(() => parseArchiverCliArgs(["--dry-run", "--execute"])).toThrow(/--dry-run/);
    expect(() => parseArchiverCliArgs(["--execute", "--manage-delete-trigger"])).toThrow(
      /--manage-delete-trigger/,
    );
  });

  it("produces identical SHA-256 digests across MySQL JSON key reordering and UTC date formats, and pinpoints tampering", () => {
    const rowFromHot: SimAuditRow = {
      id: 42,
      userId: 7,
      branchId: 1,
      action: "sale.create",
      entityType: "invoice",
      entityId: "52737",
      oldValue: JSON.stringify({ total: 15000, status: "DRAFT" }),
      newValue: { b: "two", a: { y: 2, x: [1, { d: 4, c: 3 }] } },
      operation: { outcome: "SUCCESS", v: 1 },
      screenPath: "/pos",
      ipAddress: "192.168.1.10",
      createdAt: new Date("2025-04-01T11:22:33.000Z"),
    };

    const rowFromArchive: SimAuditRow = {
      ...rowFromHot,
      oldValue: { status: "DRAFT", total: 15000 },
      newValue: JSON.stringify({ a: { x: [1, { c: 3, d: 4 }], y: 2 }, b: "two" }),
      operation: JSON.stringify({ v: 1, outcome: "SUCCESS" }),
      createdAt: "2025-04-01 11:22:33",
    };

    expect(canonicalizeAuditRowForDigest(rowFromHot)).toEqual(
      canonicalizeAuditRowForDigest(rowFromArchive),
    );

    const d1 = computeAuditBatchDigest([rowFromHot]);
    const d2 = computeAuditBatchDigest([rowFromArchive]);
    expect(d1.sha256).toBe(d2.sha256);
    expect(verifyBatchParity(d1, d2)).toBe(true);

    const tampered = computeAuditBatchDigest([{ ...rowFromArchive, entityId: "52738" }]);
    expect(() => verifyBatchParity(d1, tampered)).toThrow(/#42/);
  });

  it("runs --dry-run safely with zero mutations to auditLogs or auditLogsArchive", async () => {
    const now = new Date("2026-12-09T18:00:00.000Z");
    const adapter = createInMemoryArchiverAdapter(buildSampleRows(now.getTime()));
    const opts = parseArchiverCliArgs(["--older-than-days=365"]);

    const res = await runColdAuditArchiver(opts, {
      adapter,
      now,
      logger: { log: () => {} },
    });

    expect(res.mode).toBe("dry-run");
    expect(res.candidates.totalCandidates).toBe(250);
    expect(res.archivedRows).toBe(0);
    expect(adapter.getArchiveMap().size).toBe(0);
    expect(adapter.getHotMap().size).toBe(280);
  });

  it("copies cold batches 1:1 with gentle inter-batch yield and writes verified .jsonl.gz + manifest", async () => {
    const now = new Date("2026-12-09T18:00:00.000Z");
    const exportDir = fs.mkdtempSync(path.join(os.tmpdir(), "audit-cold-test-"));
    tempDirs.push(exportDir);

    const adapter = createInMemoryArchiverAdapter(buildSampleRows(now.getTime()));
    const sleepCalls: number[] = [];
    const opts = parseArchiverCliArgs([
      "--execute",
      "--older-than-days=365",
      "--batch-size=100",
      "--sleep-ms=25",
      `--export-jsonl-gz=${exportDir}`,
    ]);

    const res = await runColdAuditArchiver(opts, {
      adapter,
      now,
      sleep: async (ms: number) => {
        sleepCalls.push(ms);
      },
      logger: { log: () => {} },
    });

    expect(res.mode).toBe("execute");
    expect(res.batchCount).toBe(3);
    expect(res.archivedRows).toBe(250);
    expect(res.purgedHotRows).toBe(0);
    expect(res.firstId).toBe(1);
    expect(res.lastId).toBe(250);
    // ٣ دفعات (100 + 100 + 50): التهدئة تُستدعى بعد الدفعتين الكاملتين الأولى والثانية
    expect(sleepCalls).toEqual([25, 25]);
    expect(adapter.getArchiveMap().size).toBe(250);
    expect(adapter.getHotMap().size).toBe(280);

    expect(res.jsonlGzPath && fs.existsSync(res.jsonlGzPath)).toBe(true);
    expect(res.manifestPath && fs.existsSync(res.manifestPath)).toBe(true);

    const gzBytes = fs.readFileSync(res.jsonlGzPath!);
    const manifest = JSON.parse(fs.readFileSync(res.manifestPath!, "utf8"));
    expect(manifest.totalRows).toBe(250);
    expect(manifest.jsonlGzFileSha256).toBe(sha256Hex(gzBytes));
    expect(manifest.overallSha256).toBe(res.overallSha256);

    const decompressedLines = zlib
      .gunzipSync(gzBytes)
      .toString("utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(decompressedLines).toHaveLength(250);
    expect(decompressedLines[0].id).toBe(1);
    expect(decompressedLines[249].id).toBe(250);
  });

  it("aborts immediately on archive parity mismatch without deleting any hot rows or leaving temp export files", async () => {
    const now = new Date("2026-12-09T18:00:00.000Z");
    const exportDir = fs.mkdtempSync(path.join(os.tmpdir(), "audit-cold-corrupt-"));
    tempDirs.push(exportDir);

    const adapter = createInMemoryArchiverAdapter(buildSampleRows(now.getTime()), {
      corruptArchiveRowId: 155,
    });
    const opts = parseArchiverCliArgs([
      "--execute",
      "--older-than-days=365",
      "--batch-size=100",
      "--sleep-ms=0",
      `--export-jsonl-gz=${exportDir}`,
      "--purge-hot",
      "--manage-delete-trigger",
    ]);

    await expect(
      runColdAuditArchiver(opts, {
        adapter,
        now,
        logger: { log: () => {} },
      }),
    ).rejects.toThrow(/#155/);

    // لم يُحذف الصفّ المتأثّر ولا دفعته (الدفعة ١ نجحت مطابقتها فحُذفت ١٠٠ صفّ، والدفعة ٢ توقّفت قبل أي حذف!)
    expect(adapter.getHotMap().has(155)).toBe(true);
    // مشغّل الحصانة أُعيد تثبيته حتمياً في finally رغم الفشل!
    expect(adapter.isTriggerActive()).toBe(true);
    // لا ملفات .tmp يتيمة في مجلد التصدير
    expect(fs.readdirSync(exportDir)).toEqual([]);
  });

  it("enforces trigger-safe --purge-hot rotation and restores trg_auditLogs_immutable_delete even on mid-purge failure", async () => {
    const now = new Date("2026-12-09T18:00:00.000Z");

    // ١) بدون --manage-delete-trigger يرفض الحذف قبل المساس بالجدول
    const guardedAdapter = createInMemoryArchiverAdapter(buildSampleRows(now.getTime()));
    await expect(
      runColdAuditArchiver(
        parseArchiverCliArgs(["--execute", "--older-than-days=365", "--purge-hot"]),
        { adapter: guardedAdapter, now, logger: { log: () => {} } },
      ),
    ).rejects.toThrow(/trg_auditLogs_immutable_delete/);
    expect(guardedAdapter.getHotMap().size).toBe(280);

    // ٢) عند فشل منتصف الحذف مع --manage-delete-trigger يُعاد تثبيت المشغّل في finally حتمياً
    const failingAdapter = createInMemoryArchiverAdapter(buildSampleRows(now.getTime()), {
      failDeleteOnBatch: 2,
    });
    await expect(
      runColdAuditArchiver(
        parseArchiverCliArgs([
          "--execute",
          "--older-than-days=365",
          "--batch-size=100",
          "--sleep-ms=0",
          "--purge-hot",
          "--manage-delete-trigger",
        ]),
        { adapter: failingAdapter, now, logger: { log: () => {} } },
      ),
    ).rejects.toThrow(/Simulated mid-purge I\/O failure/);
    expect(failingAdapter.isTriggerActive()).toBe(true);

    // ٣) التدوير الكامل الناجح يفرغ الـ ٢٥٠ صفّاً الباردة فقط ويبقي الـ ٣٠ صفّاً الحيّة ومشغّل الحصانة فعّالاً
    const cleanAdapter = createInMemoryArchiverAdapter(buildSampleRows(now.getTime()));
    const done = await runColdAuditArchiver(
      parseArchiverCliArgs([
        "--execute",
        "--older-than-days=365",
        "--batch-size=100",
        "--sleep-ms=0",
        "--purge-hot",
        "--manage-delete-trigger",
      ]),
      { adapter: cleanAdapter, now, logger: { log: () => {} } },
    );
    expect(done.archivedRows).toBe(250);
    expect(done.purgedHotRows).toBe(250);
    expect(cleanAdapter.getArchiveMap().size).toBe(250);
    expect(cleanAdapter.getHotMap().size).toBe(30);
    expect(Array.from(cleanAdapter.getHotMap().keys())[0]).toBe(251);
    expect(cleanAdapter.isTriggerActive()).toBe(true);
    expect(cleanAdapter.areArchiveTriggersActive()).toBe(true);

    // ٤) رفض --purge-hot بحزم إذا كان جدول auditLogsArchive بلا مشغّلات حصانة وتعذّر تثبيتها
    const unprotectedArchiveAdapter = createInMemoryArchiverAdapter(buildSampleRows(now.getTime()), {
      archiveTriggersActive: false,
      canInstallArchiveTriggers: false,
      hotDeleteTriggerActive: false,
    });
    await expect(
      runColdAuditArchiver(
        parseArchiverCliArgs(["--execute", "--older-than-days=365", "--purge-hot"]),
        { adapter: unprotectedArchiveAdapter, now, logger: { log: () => {} } },
      ),
    ).rejects.toThrow(/trg_auditLogsArchive_immutable_update/);
    expect(unprotectedArchiveAdapter.getHotMap().size).toBe(280);
  });
});
