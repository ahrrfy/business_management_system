#!/usr/bin/env node
/**
 * أداة أرشفة سجلّ التدقيق البارد (Turnkey Safe DBA Cold-Archiver CLI)
 * =====================================================================
 *
 * الغرض المعماري:
 *   تدوير الصفوف التاريخية الباردة من جدول `auditLogs` الحيّ إلى جدول الأرشيف الجنائي المحصّن
 *   `auditLogsArchive` (مع تصدير اختياري مضغوط `.jsonl.gz` + ملفّ بيان `.manifest.json` موقّع بـ SHA-256)
 *   دون أيّ فقدٍ جنائيّ ودون إغراق `innodb_buffer_pool` أو تعطيل طلبات النظام الحيّة.
 *
 * ضمانات السلامة والحصانة الجنائية:
 *   1. وضع المعاينة الآمنة (`--dry-run`) مفعّل افتراضياً — لا تُكتَب أيّ بيانات ما لم يُمرَّر `--execute`.
 *   2. حدّ أمان أدنى للاحتفاظ الحيّ (`MIN_RETENTION_DAYS = 30`، والافتراضي `--older-than-days=365`).
 *   3. ترقيم دفعات متدرّج عبر المفتاح الأساسي (`id > cursorId ORDER BY id ASC LIMIT batchSize`) بلا `OFFSET`،
 *      مع مهلة تهدئة لطيفة بين الدفعات (`--sleep-ms=50`) لحماية `IO` و `innodb_buffer_pool`.
 *   4. مطابقة جنائية صارمة بعد كلّ دفعة (`count` + `minId/maxId` + بصمة `SHA-256` القياسية صفّاً بصفّ)
 *      بين `auditLogs` و `auditLogsArchive` قبل السماح بأيّ حذف اختياري من الجدول الحيّ.
 *   5. حصانة مشغّل منع الحذف (`trg_auditLogs_immutable_delete`):
 *      - حساب التطبيق `erp_app` محصور بصلاحيات DML بلا `TRIGGER/SUPER` ولا يستطيع حذف صفوف `auditLogs`.
 *      - عند طلب `--purge-hot` لتقليص الجدول الحيّ بعد نجاح النسخ والمطابقة، يجب التشغيل باتصال DBA ممتاز
 *        (`ARCHIVE_DATABASE_URL`) مع `--manage-delete-trigger`؛ حيث يُدار المشغّل داخل كتلة `try / finally`
 *        تُعيد تثبيت `trg_auditLogs_immutable_delete` وتتحقّق من وجوده في `information_schema.TRIGGERS` حتّى عند الطوارئ.
 *
 * أمثلة التشغيل (Runbook):
 *   # ١) معاينة آمنة (افتراضي — بدون أي كتابة أو حذف):
 *   node --env-file=/srv/alroya/data/media/erp-runtime-v4/config/erp-runtime.env \
 *     scripts/archive-cold-audit-logs.mjs --older-than-days=365
 *
 *   # ٢) نسخ الصفوف الباردة إلى auditLogsArchive + تصدير مضغوط .jsonl.gz وبيان SHA-256 (بلا حذف من الحيّ):
 *   node --env-file=/srv/alroya/data/media/erp-runtime-v4/config/erp-runtime.env \
 *     scripts/archive-cold-audit-logs.mjs --execute --older-than-days=365 \
 *     --export-jsonl-gz=/srv/alroya/data/backups/audit-cold
 *
 *   # ٣) تدوير كامل مع تفريغ الصفوف المؤرشفة من الجدول الحيّ عبر اتصال DBA ممتاز وإعادة تثبيت مشغّل الحصانة:
 *   ARCHIVE_DATABASE_URL="mysql://root:<ROOT_PW>@127.0.0.1:3306/erp" \
 *     node scripts/archive-cold-audit-logs.mjs --execute --older-than-days=365 \
 *     --export-jsonl-gz=/srv/alroya/data/backups/audit-cold --purge-hot --manage-delete-trigger
 *
 *   # ملاحظة DBA: يعيد InnoDB استخدام الصفحات المحرّرة داخل auditLogs تلقائياً للإدخالات الجديدة دون الحاجة
 *   # لقفل الجدول؛ وإن رُغب باسترداد المساحة الفيزيائية من ملفّ .ibd بعد تدويرٍ كبير، يُنفَّذ
 *   # `OPTIMIZE LOCAL TABLE auditLogs;` في نافذة صيانة منخفضة الحركة فقط.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { pathToFileURL } from "node:url";

export const MIN_RETENTION_DAYS = 30;
export const DEFAULT_RETENTION_DAYS = 365;
export const MIN_BATCH_SIZE = 100;
export const MAX_BATCH_SIZE = 5000;
export const DEFAULT_BATCH_SIZE = 2000;
export const DEFAULT_SLEEP_MS = 50;
export const MAX_SLEEP_MS = 5000;

export const AUDIT_HOT_DELETE_TRIGGER_NAME = "trg_auditLogs_immutable_delete";
export const AUDIT_ARCHIVE_UPDATE_TRIGGER_NAME = "trg_auditLogsArchive_immutable_update";
export const AUDIT_ARCHIVE_DELETE_TRIGGER_NAME = "trg_auditLogsArchive_immutable_delete";

export const RESTORE_AUDIT_HOT_DELETE_TRIGGER_SQL =
  "CREATE DEFINER='root'@'localhost' TRIGGER `trg_auditLogs_immutable_delete` BEFORE DELETE ON `auditLogs` FOR EACH ROW BEGIN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'auditLogs is append-only and immutable'; END";

export const CREATE_AUDIT_ARCHIVE_UPDATE_TRIGGER_SQL =
  "CREATE DEFINER='root'@'localhost' TRIGGER `trg_auditLogsArchive_immutable_update` BEFORE UPDATE ON `auditLogsArchive` FOR EACH ROW BEGIN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'auditLogsArchive is append-only and immutable'; END";

export const CREATE_AUDIT_ARCHIVE_DELETE_TRIGGER_SQL =
  "CREATE DEFINER='root'@'localhost' TRIGGER `trg_auditLogsArchive_immutable_delete` BEFORE DELETE ON `auditLogsArchive` FOR EACH ROW BEGIN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'auditLogsArchive is append-only and immutable'; END";

export const CLI_HELP_AR = `
أداة أرشفة سجلّ التدقيق البارد (auditLogs -> auditLogsArchive)

الاستخدام:
  node scripts/archive-cold-audit-logs.mjs [الخيارات]

الخيارات:
  --dry-run                     وضع المعاينة الآمنة بلا أي كتابة أو حذف (الافتراضي).
  --execute                     تنفيذ النسخ الجنائي إلى auditLogsArchive والتحقق من تطابق SHA-256.
  --older-than-days=<N>         عمر الصفوف الباردة بالأيام (الافتراضي: ${DEFAULT_RETENTION_DAYS}، الحدّ الأدنى الآمن: ${MIN_RETENTION_DAYS}).
  --batch-size=<N>              حجم الدفعة الواحدة (الافتراضي: ${DEFAULT_BATCH_SIZE}، النطاق: ${MIN_BATCH_SIZE}..${MAX_BATCH_SIZE}).
  --max-batches=<N>             حدّ أقصى اختياري لعدد الدفعات في الجلسة الواحدة.
  --sleep-ms=<N>                مهلة التهدئة بالملي ثانية بين الدفعات لحماية القرص و InnoDB (الافتراضي: ${DEFAULT_SLEEP_MS}).
  --export-jsonl-gz=<DIR>       تصدير نسخة باردة مضغوطة (.jsonl.gz) مع ملفّ بيان (.manifest.json) موثّق بـ SHA-256.
  --export-dir=<DIR>            مرادف لـ --export-jsonl-gz=<DIR>.
  --purge-hot                   حذف الدفعة من auditLogs الحيّ بعد ثبوت تطابق العدد وبصمة SHA-256 في auditLogsArchive.
  --manage-delete-trigger       للاتصال الممتاز عبر ARCHIVE_DATABASE_URL (DBA/root فقط مع --purge-hot): تعليق مشغّل الحصانة
                                trg_auditLogs_immutable_delete مؤقتاً وإعادة تثبيته حتمياً في finally مع التحقق من information_schema.TRIGGERS.
  --help, -h                    عرض هذه المساعدة.
`.trim();

/**
 * تحليل معاملات سطر الأوامر مع التحقق الصارم (Fail-Closed).
 */
export function parseArchiverCliArgs(argv = []) {
  let explicitDryRun = false;
  let execute = false;
  let olderThanDays = DEFAULT_RETENTION_DAYS;
  let batchSize = DEFAULT_BATCH_SIZE;
  let maxBatches = null;
  let sleepMs = DEFAULT_SLEEP_MS;
  let exportDir = null;
  let purgeHot = false;
  let manageDeleteTrigger = false;
  let help = false;

  for (const rawArg of argv) {
    const arg = String(rawArg).trim();
    if (!arg) continue;
    if (arg === "--help" || arg === "-h") {
      help = true;
    } else if (arg === "--dry-run") {
      explicitDryRun = true;
    } else if (arg === "--execute") {
      execute = true;
    } else if (arg === "--purge-hot") {
      purgeHot = true;
    } else if (arg === "--manage-delete-trigger") {
      manageDeleteTrigger = true;
    } else if (arg.startsWith("--older-than-days=")) {
      const val = Number(arg.slice("--older-than-days=".length));
      if (!Number.isInteger(val) || val < MIN_RETENTION_DAYS) {
        throw new Error(
          `قيمة --older-than-days غير صالحة (${arg}): يجب أن تكون عدداً صحيحاً >= ${MIN_RETENTION_DAYS} يوماً لحماية السجلّ التشغيلي الحيّ.`,
        );
      }
      olderThanDays = val;
    } else if (arg.startsWith("--batch-size=")) {
      const val = Number(arg.slice("--batch-size=".length));
      if (!Number.isInteger(val) || val < MIN_BATCH_SIZE || val > MAX_BATCH_SIZE) {
        throw new Error(
          `قيمة --batch-size غير صالحة (${arg}): يجب أن تكون بين ${MIN_BATCH_SIZE} و ${MAX_BATCH_SIZE}.`,
        );
      }
      batchSize = val;
    } else if (arg.startsWith("--max-batches=")) {
      const val = Number(arg.slice("--max-batches=".length));
      if (!Number.isInteger(val) || val < 1) {
        throw new Error(`قيمة --max-batches غير صالحة (${arg}): يجب أن تكون عدداً صحيحاً >= 1.`);
      }
      maxBatches = val;
    } else if (arg.startsWith("--sleep-ms=")) {
      const val = Number(arg.slice("--sleep-ms=".length));
      if (!Number.isInteger(val) || val < 0 || val > MAX_SLEEP_MS) {
        throw new Error(`قيمة --sleep-ms غير صالحة (${arg}): يجب أن تكون بين 0 و ${MAX_SLEEP_MS}.`);
      }
      sleepMs = val;
    } else if (arg.startsWith("--export-jsonl-gz=")) {
      const dir = arg.slice("--export-jsonl-gz=".length).trim();
      if (!dir) throw new Error("يجب تحديد مسار المجلد في --export-jsonl-gz=<DIR>.");
      exportDir = dir;
    } else if (arg.startsWith("--export-dir=")) {
      const dir = arg.slice("--export-dir=".length).trim();
      if (!dir) throw new Error("يجب تحديد مسار المجلد في --export-dir=<DIR>.");
      exportDir = dir;
    } else {
      throw new Error(`خيار غير معروف: ${arg} (مرّر --help لعرض الخيارات المدعومة).`);
    }
  }

  if (explicitDryRun && execute) {
    throw new Error("لا يمكن الجمع بين --dry-run و --execute في آنٍ واحد.");
  }
  if (manageDeleteTrigger && !purgeHot) {
    throw new Error("الخيار --manage-delete-trigger لا يُستخدم إلا مع --purge-hot.");
  }
  if (purgeHot && !execute && explicitDryRun) {
    throw new Error("لا يمكن تمرير --purge-hot مع --dry-run الصريح؛ مرّر --execute للتنفيذ الفعلي.");
  }

  return {
    help,
    dryRun: !execute,
    execute,
    olderThanDays,
    batchSize,
    maxBatches,
    sleepMs,
    exportDir,
    purgeHot,
    manageDeleteTrigger,
  };
}

/**
 * تطبيع قياسي لقيم JSON (ترتيب المفاتيح أبجدياً بعمق) كي لا تؤثّر إعادة ترتيب مفاتيح JSON
 * الداخلية في MySQL 8.0 على بصمة SHA-256 بينما يُكشَف أيّ اختلاف فعلي في القيم أو الأنواع فوراً.
 */
export function canonicalizeJsonValue(value, isRoot = true) {
  if (value === undefined || value === null) return null;
  if (typeof value === "string") {
    if (!isRoot) return value;
    const trimmed = value.trim();
    if (
      (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
      (trimmed.startsWith("[") && trimmed.endsWith("]"))
    ) {
      try {
        return canonicalizeJsonValue(JSON.parse(trimmed), false);
      } catch {
        return value;
      }
    }
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeJsonValue(item, false));
  }
  if (typeof value === "object") {
    const sortedKeys = Object.keys(value).sort();
    const out = {};
    for (const k of sortedKeys) {
      const v = value[k];
      if (v !== undefined) {
        out[k] = canonicalizeJsonValue(v, false);
      }
    }
    return out;
  }
  return value;
}

/**
 * تطبيع الطابع الزمني `createdAt` إلى ملي ثانية UTC حتمية.
 */
export function normalizeAuditTimestampMs(ts) {
  if (ts instanceof Date) {
    const ms = ts.getTime();
    if (!Number.isFinite(ms)) throw new Error("طابع زمني غير صالح في صفّ التدقيق (Date NaN).");
    return ms;
  }
  if (typeof ts === "number" && Number.isFinite(ts)) {
    return ts;
  }
  const raw = String(ts ?? "").trim();
  if (!raw) throw new Error("طابع زمني مفقود في صفّ التدقيق (createdAt).");
  const iso =
    raw.endsWith("Z") || /[+-]\d{2}:\d{2}$/.test(raw)
      ? raw
      : `${raw.replace(" ", "T")}Z`;
  const ms = new Date(iso).getTime();
  if (!Number.isFinite(ms)) {
    throw new Error(`تعذّر تحليل الطابع الزمني لصفّ التدقيق: ${raw}`);
  }
  return ms;
}

/**
 * تمثيل قياسي موحّد لأعمدة صفّ التدقيق الـ ١٢ الأساسية لحساب بصمة SHA-256 والتصدير البارد.
 */
export function canonicalizeAuditRowForDigest(row) {
  const id = Number(row.id);
  if (!Number.isInteger(id) || id <= 0) {
    throw new Error(`معرّف صفّ تدقيق غير صالح أثناء الحساب الجنائي: ${String(row.id)}`);
  }
  return {
    id,
    userId: row.userId == null ? null : Number(row.userId),
    branchId: row.branchId == null ? null : Number(row.branchId),
    action: String(row.action ?? ""),
    entityType: String(row.entityType ?? ""),
    entityId: row.entityId == null ? null : String(row.entityId),
    oldValue: row.oldValue == null ? null : canonicalizeJsonValue(row.oldValue),
    newValue: row.newValue == null ? null : canonicalizeJsonValue(row.newValue),
    operation: row.operation == null ? null : canonicalizeJsonValue(row.operation),
    screenPath: row.screenPath == null ? null : String(row.screenPath),
    ipAddress: row.ipAddress == null ? null : String(row.ipAddress),
    createdAtMs: normalizeAuditTimestampMs(row.createdAt),
  };
}

export function sha256Hex(input) {
  return crypto.createHash("sha256").update(input).digest("hex");
}

export function computeAuditRowSha256(row) {
  const canonical = canonicalizeAuditRowForDigest(row);
  return {
    id: canonical.id,
    canonical,
    digest: sha256Hex(JSON.stringify(canonical)),
  };
}

/**
 * حساب بصمة SHA-256 القياسية لدفعة من صفوف التدقيق مرتّبة تصاعدياً حسب `id`.
 */
export function computeAuditBatchDigest(rows) {
  if (!Array.isArray(rows) || rows.length === 0) {
    return {
      count: 0,
      minId: null,
      maxId: null,
      sha256: sha256Hex(""),
      rowDigests: new Map(),
      canonicalRows: [],
    };
  }
  const sorted = [...rows].sort((a, b) => Number(a.id) - Number(b.id));
  const rowDigests = new Map();
  const canonicalRows = [];
  const lines = [];

  for (const row of sorted) {
    const { id, canonical, digest } = computeAuditRowSha256(row);
    if (rowDigests.has(id)) {
      throw new Error(`تكرار غير متوقّع للمعرّف الجنائي #${id} داخل الدفعة الواحدة.`);
    }
    rowDigests.set(id, digest);
    canonicalRows.push(canonical);
    lines.push(`${id}:${digest}`);
  }

  return {
    count: sorted.length,
    minId: canonicalRows[0].id,
    maxId: canonicalRows[canonicalRows.length - 1].id,
    sha256: sha256Hex(lines.join("\n")),
    rowDigests,
    canonicalRows,
  };
}

/**
 * مطابقة جنائية صارمة بين دفعة الجدول الحيّ `auditLogs` ودفعة الأرشيف `auditLogsArchive`.
 * تُلقي خطأً فوريّاً محدِّداً رقم الصفّ عند أيّ انحراف قبل أيّ حذفٍ من الجدول الحيّ.
 */
export function verifyBatchParity(hotDigest, archiveDigest) {
  if (hotDigest.count !== archiveDigest.count) {
    throw new Error(
      `فشل مطابقة الأرشيف البارد: عدد الصفوف في auditLogs (${hotDigest.count}) لا يطابق auditLogsArchive (${archiveDigest.count}).`,
    );
  }
  for (const [id, expectedHash] of hotDigest.rowDigests.entries()) {
    const actualHash = archiveDigest.rowDigests.get(id);
    if (!actualHash) {
      throw new Error(`فشل مطابقة الأرشيف البارد: الصفّ الجنائي #${id} مفقود من auditLogsArchive.`);
    }
    if (actualHash !== expectedHash) {
      throw new Error(
        `فشل مطابقة البصمة الجنائية SHA-256 للصفّ #${id}: متوقّع ${expectedHash}، الفعلي ${actualHash}.`,
      );
    }
  }
  if (hotDigest.minId !== archiveDigest.minId || hotDigest.maxId !== archiveDigest.maxId) {
    throw new Error(
      `فشل مطابقة حدود المعرّفات: (${hotDigest.minId}..${hotDigest.maxId}) مقابل (${archiveDigest.minId}..${archiveDigest.maxId}).`,
    );
  }
  if (hotDigest.sha256 !== archiveDigest.sha256) {
    throw new Error(
      `فشل مطابقة بصمة الدفعة الإجمالية SHA-256: متوقّع ${hotDigest.sha256}، الفعلي ${archiveDigest.sha256}.`,
    );
  }
  return true;
}

function defaultSleep(ms) {
  if (!ms || ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * محوّل قاعدة البيانات الفعلي عبر اتصال `mysql2/promise` واحد مخصّص ومضبوط على UTC (`timezone: "Z"`).
 */
export async function createMysqlArchiverAdapter(connectionUri) {
  const mysql = (await import("mysql2/promise")).default;
  const conn = await mysql.createConnection({
    uri: connectionUri,
    timezone: "Z",
    allowPublicKeyRetrieval: true,
    dateStrings: false,
  });

  const BASE_COLS =
    "`id`, `userId`, `branchId`, `action`, `entityType`, `entityId`, `oldValue`, `newValue`, `operation`, `screenPath`, `ipAddress`, `createdAt`";

  return {
    async inspectColdCandidates(cutoffDate) {
      const [rows] = await conn.query(
        `SELECT COUNT(*) AS totalCandidates, MIN(\`id\`) AS minId, MAX(\`id\`) AS maxId, MIN(\`createdAt\`) AS oldestAt, MAX(\`createdAt\`) AS newestAt
         FROM \`auditLogs\`
         WHERE \`createdAt\` < ?`,
        [cutoffDate],
      );
      const r = rows[0] ?? {};
      return {
        totalCandidates: Number(r.totalCandidates ?? 0),
        minId: r.minId == null ? null : Number(r.minId),
        maxId: r.maxId == null ? null : Number(r.maxId),
        oldestAt: r.oldestAt ? new Date(r.oldestAt).toISOString() : null,
        newestAt: r.newestAt ? new Date(r.newestAt).toISOString() : null,
      };
    },

    async ensureArchiveTableExists() {
      const [rows] = await conn.query(
        `SELECT COUNT(*) AS cnt FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'auditLogsArchive'`,
      );
      return Number(rows[0]?.cnt ?? 0) > 0;
    },

    async fetchHotBatch(cutoffDate, afterId, limit) {
      const [rows] = await conn.query(
        `SELECT ${BASE_COLS}
         FROM \`auditLogs\`
         WHERE \`id\` > ? AND \`createdAt\` < ?
         ORDER BY \`id\` ASC
         LIMIT ?`,
        [afterId, cutoffDate, limit],
      );
      return rows;
    },

    async copyBatchToArchive(ids) {
      if (!ids.length) return 0;
      const [res] = await conn.query(
        `INSERT IGNORE INTO \`auditLogsArchive\` (${BASE_COLS})
         SELECT ${BASE_COLS}
         FROM \`auditLogs\`
         WHERE \`id\` IN (?)
         ORDER BY \`id\` ASC`,
        [ids],
      );
      return Number(res.affectedRows ?? 0);
    },

    async fetchArchiveRowsByIds(ids) {
      if (!ids.length) return [];
      const [rows] = await conn.query(
        `SELECT ${BASE_COLS}
         FROM \`auditLogsArchive\`
         WHERE \`id\` IN (?)
         ORDER BY \`id\` ASC`,
        [ids],
      );
      return rows;
    },

    async hasArchiveImmutabilityTriggers() {
      const [rows] = await conn.query(
        `SELECT COUNT(DISTINCT TRIGGER_NAME) AS cnt
         FROM information_schema.TRIGGERS
         WHERE TRIGGER_SCHEMA = DATABASE()
           AND EVENT_OBJECT_TABLE = 'auditLogsArchive'
           AND TRIGGER_NAME IN (?, ?)`,
        [AUDIT_ARCHIVE_UPDATE_TRIGGER_NAME, AUDIT_ARCHIVE_DELETE_TRIGGER_NAME],
      );
      return Number(rows[0]?.cnt ?? 0) === 2;
    },

    async ensureArchiveImmutabilityTriggers() {
      const [existingRows] = await conn.query(
        `SELECT TRIGGER_NAME
         FROM information_schema.TRIGGERS
         WHERE TRIGGER_SCHEMA = DATABASE()
           AND EVENT_OBJECT_TABLE = 'auditLogsArchive'
           AND TRIGGER_NAME IN (?, ?)`,
        [AUDIT_ARCHIVE_UPDATE_TRIGGER_NAME, AUDIT_ARCHIVE_DELETE_TRIGGER_NAME],
      );
      const existing = new Set(existingRows.map((r) => String(r.TRIGGER_NAME)));
      if (!existing.has(AUDIT_ARCHIVE_UPDATE_TRIGGER_NAME)) {
        await conn.query(CREATE_AUDIT_ARCHIVE_UPDATE_TRIGGER_SQL);
      }
      if (!existing.has(AUDIT_ARCHIVE_DELETE_TRIGGER_NAME)) {
        await conn.query(CREATE_AUDIT_ARCHIVE_DELETE_TRIGGER_SQL);
      }
    },

    async hasHotDeleteTrigger() {
      const [rows] = await conn.query(
        `SELECT COUNT(*) AS cnt
         FROM information_schema.TRIGGERS
         WHERE TRIGGER_SCHEMA = DATABASE()
           AND EVENT_OBJECT_TABLE = 'auditLogs'
           AND TRIGGER_NAME = ?`,
        [AUDIT_HOT_DELETE_TRIGGER_NAME],
      );
      return Number(rows[0]?.cnt ?? 0) > 0;
    },

    async dropHotDeleteTrigger() {
      await conn.query(`DROP TRIGGER IF EXISTS \`${AUDIT_HOT_DELETE_TRIGGER_NAME}\``);
    },

    async restoreHotDeleteTrigger() {
      await conn.query(`DROP TRIGGER IF EXISTS \`${AUDIT_HOT_DELETE_TRIGGER_NAME}\``);
      await conn.query(RESTORE_AUDIT_HOT_DELETE_TRIGGER_SQL);
    },

    async deleteHotRowsByIds(ids) {
      if (!ids.length) return 0;
      const [res] = await conn.query(`DELETE FROM \`auditLogs\` WHERE \`id\` IN (?)`, [ids]);
      return Number(res.affectedRows ?? 0);
    },

    async close() {
      await conn.end();
    },
  };
}

/**
 * المحرّك الرئيسي لأرشفة الصفوف الباردة — قابل للاختبار الحتمي بحقن `adapter` و `now`.
 */
export async function runColdAuditArchiver(options, deps = {}) {
  const {
    adapter,
    now = new Date(),
    sleep = defaultSleep,
    logger = console,
  } = deps;

  if (!adapter) {
    throw new Error("محوّل قاعدة البيانات مطلوب لتشغيل أداة الأرشفة الباردة.");
  }

  const cutoffMs = now.getTime() - options.olderThanDays * 24 * 60 * 60 * 1000;
  const cutoffDate = new Date(cutoffMs);
  const cutoffIso = cutoffDate.toISOString();

  const archiveExists = await adapter.ensureArchiveTableExists();
  const summary = await adapter.inspectColdCandidates(cutoffDate);

  if (options.dryRun) {
    logger.log(
      `[معاينة آمنة --dry-run] عتبة البرودة: أقدم من ${options.olderThanDays} يوماً (< ${cutoffIso}) — الصفوف المرشّحة: ${summary.totalCandidates} | جاهزية auditLogsArchive: ${archiveExists ? "نعم" : "لا (طبّق 0443 قبل --execute)"}`,
    );
    return {
      mode: "dry-run",
      archiveTableReady: archiveExists,
      cutoffIso,
      olderThanDays: options.olderThanDays,
      candidates: summary,
      archivedRows: 0,
      purgedHotRows: 0,
      batchCount: 0,
      overallSha256: null,
      manifestPath: null,
      jsonlGzPath: null,
    };
  }

  if (!archiveExists) {
    throw new Error(
      "جدول الأرشيف البارد `auditLogsArchive` غير موجود بعد — طبّق الهجرة 0443 أولاً قبل تشغيل الأرشيف.",
    );
  }

  if (options.manageDeleteTrigger && typeof adapter.ensureArchiveImmutabilityTriggers === "function") {
    await adapter.ensureArchiveImmutabilityTriggers();
  }

  if (options.purgeHot) {
    const archiveImmutable =
      typeof adapter.hasArchiveImmutabilityTriggers === "function"
        ? await adapter.hasArchiveImmutabilityTriggers()
        : false;
    if (!archiveImmutable) {
      throw new Error(
        "رفض تفريغ الصفوف الحيّة (`--purge-hot`): جدول الأرشيف البارد `auditLogsArchive` غير محصّن بمشغّلَي منع التعديل والحذف (`trg_auditLogsArchive_immutable_update` و `trg_auditLogsArchive_immutable_delete`). ثبّتهما عبر `scripts/ensure-db-app-user.mjs` أو شغّل الأداة باتصال DBA ممتاز مع `--manage-delete-trigger`.",
      );
    }
  }

  if (options.purgeHot && !options.manageDeleteTrigger) {
    const triggerActive = await adapter.hasHotDeleteTrigger();
    if (triggerActive) {
      throw new Error(
        "الجدول الحيّ `auditLogs` محميّ بمشغّل الحصانة `trg_auditLogs_immutable_delete`. لتفريغ الصفوف الحيّة بعد نسخها والتحقق منها، شغّل باتصال DBA ممتاز (ARCHIVE_DATABASE_URL) مع تمرير `--manage-delete-trigger` كي يُدار المشغّل ويُعاد تثبيته آلياً.",
      );
    }
  }

  const runStamp = now.toISOString().replace(/[:.]/g, "-");
  let tmpGzPath = null;
  let gzFileHash = null;
  let gzTotalBytes = 0;
  if (options.exportDir) {
    fs.mkdirSync(options.exportDir, { recursive: true });
    tmpGzPath = path.join(
      options.exportDir,
      `.audit-logs-cold-${runStamp}-${process.pid}.jsonl.gz.tmp`,
    );
    fs.writeFileSync(tmpGzPath, Buffer.alloc(0));
    gzFileHash = crypto.createHash("sha256");
  }

  let cursorId = 0;
  let batchCount = 0;
  let archivedRows = 0;
  let purgedHotRows = 0;
  let firstId = null;
  let lastId = null;
  const batchManifests = [];
  const cumulativeBatchHashes = [];
  let triggerTemporarilySuspended = false;
  let succeeded = false;
  let stopRequested = false;
  const onStopSignal = () => {
    stopRequested = true;
  };
  if (options.purgeHot && options.manageDeleteTrigger) {
    process.on("SIGINT", onStopSignal);
    process.on("SIGTERM", onStopSignal);
  }

  try {
    if (options.purgeHot && options.manageDeleteTrigger) {
      const hadTrigger = await adapter.hasHotDeleteTrigger();
      if (hadTrigger) {
        await adapter.dropHotDeleteTrigger();
        triggerTemporarilySuspended = true;
      }
    }

    while (!stopRequested) {
      if (options.maxBatches != null && batchCount >= options.maxBatches) {
        break;
      }

      const hotRows = await adapter.fetchHotBatch(cutoffDate, cursorId, options.batchSize);
      if (!hotRows.length) {
        break;
      }

      const hotDigest = computeAuditBatchDigest(hotRows);
      const ids = hotDigest.canonicalRows.map((r) => r.id);

      await adapter.copyBatchToArchive(ids);
      const archiveRows = await adapter.fetchArchiveRowsByIds(ids);
      const archiveDigest = computeAuditBatchDigest(archiveRows);

      // حارس عدم الفقد الجنائي: أيّ اختلاف يوقف الأداة فوراً قبل أيّ حذف أو تقدّم!
      verifyBatchParity(hotDigest, archiveDigest);

      if (tmpGzPath && gzFileHash) {
        const jsonlText =
          hotDigest.canonicalRows
            .map((r) =>
              JSON.stringify({
                ...r,
                createdAt: new Date(r.createdAtMs).toISOString(),
              }),
            )
            .join("\n") + "\n";
        // أعضاء gzip المتتالية صالحة ١٠٠٪ وفق RFC 1952 وتُفكّ عبر gunzip/zcat/zlib.gunzipSync بذاكرة ثابتة O(batchSize).
        const gzChunk = zlib.gzipSync(Buffer.from(jsonlText, "utf8"), {
          level: zlib.constants.Z_BEST_COMPRESSION,
        });
        fs.appendFileSync(tmpGzPath, gzChunk);
        gzFileHash.update(gzChunk);
        gzTotalBytes += gzChunk.byteLength;
      }

      if (options.purgeHot) {
        const deleted = await adapter.deleteHotRowsByIds(ids);
        if (deleted !== ids.length) {
          throw new Error(
            `انحراف في حذف الدفعة الحيّة بعد الأرشفة: حُذف ${deleted} صفّاً من أصل ${ids.length}.`,
          );
        }
        purgedHotRows += deleted;
      }

      batchCount += 1;
      archivedRows += hotDigest.count;
      if (firstId == null) firstId = hotDigest.minId;
      lastId = hotDigest.maxId;
      cursorId = hotDigest.maxId;
      cumulativeBatchHashes.push(`${batchCount}:${hotDigest.minId}-${hotDigest.maxId}:${hotDigest.sha256}`);
      batchManifests.push({
        batchIndex: batchCount,
        count: hotDigest.count,
        minId: hotDigest.minId,
        maxId: hotDigest.maxId,
        sha256: hotDigest.sha256,
      });

      if (hotRows.length < options.batchSize) {
        break;
      }
      if (options.sleepMs > 0) {
        await sleep(options.sleepMs);
      }
    }
    succeeded = true;
  } finally {
    if (!succeeded && tmpGzPath && fs.existsSync(tmpGzPath)) {
      try {
        fs.unlinkSync(tmpGzPath);
      } catch {
        // تجاهل خطأ تنظيف الملف المؤقت
      }
    }
    if (options.purgeHot && options.manageDeleteTrigger) {
      process.off("SIGINT", onStopSignal);
      process.off("SIGTERM", onStopSignal);
    }
    if (triggerTemporarilySuspended) {
      await adapter.restoreHotDeleteTrigger();
      const restored = await adapter.hasHotDeleteTrigger();
      if (!restored) {
        throw new Error(
          "خطأ حرج: تعذّر التأكّد من إعادة تثبيت مشغّل الحصانة `trg_auditLogs_immutable_delete` على `auditLogs`!",
        );
      }
      triggerTemporarilySuspended = false;
    }
  }

  const overallSha256 = sha256Hex(cumulativeBatchHashes.join("\n"));
  let jsonlGzPath = null;
  let manifestPath = null;

  if (options.exportDir && tmpGzPath && gzFileHash) {
    if (archivedRows > 0) {
      const baseName = `audit-logs-cold-${runStamp}-${firstId}-${lastId}`;
      jsonlGzPath = path.join(options.exportDir, `${baseName}.jsonl.gz`);
      manifestPath = path.join(options.exportDir, `${baseName}.manifest.json`);

      fs.renameSync(tmpGzPath, jsonlGzPath);
      const jsonlGzFileSha256 = gzFileHash.digest("hex");

      const manifest = {
        schemaVersion: 1,
        generatedAt: now.toISOString(),
        cutoffIso,
        olderThanDays: options.olderThanDays,
        totalRows: archivedRows,
        purgedHotRows,
        firstId,
        lastId,
        batchCount,
        batchSize: options.batchSize,
        overallSha256,
        jsonlGzFile: path.basename(jsonlGzPath),
        jsonlGzBytes: gzTotalBytes,
        jsonlGzFileSha256,
        batches: batchManifests,
      };
      fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
    } else if (fs.existsSync(tmpGzPath)) {
      fs.unlinkSync(tmpGzPath);
    }
  }

  logger.log(
    `[اكتملت الأرشفة الباردة] دُفعات: ${batchCount} | صفوف موثّقة في auditLogsArchive: ${archivedRows} | صفوف محذوفة من الحيّ: ${purgedHotRows} | SHA-256: ${overallSha256}`,
  );

  return {
    mode: "execute",
    cutoffIso,
    olderThanDays: options.olderThanDays,
    candidates: summary,
    archivedRows,
    purgedHotRows,
    firstId,
    lastId,
    batchCount,
    overallSha256,
    manifestPath,
    jsonlGzPath,
    triggerTemporarilySuspended,
  };
}

async function main() {
  let options;
  try {
    options = parseArchiverCliArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`✗ ${err?.message ?? String(err)}`);
    process.exit(1);
  }

  if (options.help) {
    console.log(CLI_HELP_AR);
    process.exit(0);
  }

  const connectionUri =
    (options.purgeHot && process.env.ARCHIVE_DATABASE_URL) ||
    process.env.ARCHIVE_DATABASE_URL ||
    process.env.DATABASE_URL;

  if (!connectionUri) {
    console.error(
      "✗ المتغيّر DATABASE_URL (أو ARCHIVE_DATABASE_URL للتدوير الممتاز) مطلوب لتشغيل أداة الأرشفة الباردة.",
    );
    process.exit(1);
  }

  let adapter;
  try {
    adapter = await createMysqlArchiverAdapter(connectionUri);
    const result = await runColdAuditArchiver(options, { adapter });
    console.log(JSON.stringify(result, null, 2));
  } catch (err) {
    console.error(`✗ فشل تشغيل أداة الأرشفة الباردة: ${err?.message ?? String(err)}`);
    process.exit(1);
  } finally {
    if (adapter) {
      await adapter.close().catch(() => {});
    }
  }
}

const invokedDirectly =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
  void main();
}
