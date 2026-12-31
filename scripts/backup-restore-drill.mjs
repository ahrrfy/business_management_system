// تمرين استعادة النسخ الاحتياطي (restore drill) — «نسخةٌ لم تُستعَد قط ليست نسخة».
//
// يستعيد أحدث نسخةٍ احتياطية إلى **قاعدة تمرينٍ معزولة تُنشأ وتُحذف**، ثم يتحقّق أنّ
// المحتوى سليمٌ فعلاً (جداول أساسية + صفوف + سلامة الترميز العربي)، ويُخرج تقريراً.
// لا يمسّ قاعدة العمل إطلاقاً.
//
// ⚠️ خلفية الحرّاس (حادثة #309، ٢٢/٧/٢٦): «اختبار استعادة» سابق دمّر قاعدةً حيّة لأنّه
// اتّبع `DATABASE_URL`. لذلك هنا: القاعدة الهدف تُشتقّ باسمٍ موسومٍ لا يُقرأ من البيئة،
// وكل حارسٍ أدناه **يفشل مغلقاً** — الرفض هو الافتراضي عند أدنى شكّ.
//
// الاستخدام:
//   pnpm db:restore-drill                 # أحدث نسخة من BACKUP_DIR
//   node scripts/backup-restore-drill.mjs --file backups/erp-....sql
//   ... --keep                            # أبقِ قاعدة التمرين للفحص اليدويّ (تُحذف افتراضياً)
//
// المتغيّرات (‎.env): DB_CONTAINER, DB_NAME, DB_ROOT_PW, BACKUP_DIR, BACKUP_GPG_PASSPHRASE
import "dotenv/config";
import { execFileSync, spawnSync } from "node:child_process";
import {
  closeSync,
  createReadStream,
  existsSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { decryptBackupWithOwnedAgent } from "./lib/backup-gpg.mjs";
import { gpgForPlatform } from "./decrypt-restore-archive.mjs";

/** لاحقة قاعدة التمرين — بصمتها هي ما يمنع الكتابة على قاعدةٍ حقيقية. */
export const DRILL_SUFFIX = "_restore_drill";

/**
 * حارس اسم قاعدة التمرين. يُصدّر للاختبار لأنّ **هذا** هو الجزء الذي يقتل إن أخطأ.
 * يرفض: الاسم غير الموسوم، ومطابقة قاعدة العمل، والحروف غير الآمنة.
 */
export function assertSafeDrillDatabase(drillDb, protectedNames = []) {
  if (typeof drillDb !== "string" || !drillDb) {
    throw new Error("DRILL_DB_INVALID: اسم قاعدة التمرين فارغ");
  }
  if (!/^[A-Za-z0-9_$-]+$/.test(drillDb)) {
    throw new Error("DRILL_DB_INVALID: اسم قاعدة التمرين يحوي محارف غير آمنة");
  }
  if (!drillDb.endsWith(DRILL_SUFFIX)) {
    throw new Error(`DRILL_DB_UNMARKED: قاعدة التمرين يجب أن تنتهي بـ${DRILL_SUFFIX}`);
  }
  for (const name of protectedNames) {
    if (name && drillDb === name) {
      throw new Error(`DRILL_DB_COLLIDES_LIVE: «${drillDb}» هي قاعدة عملٍ حيّة — رُفض التمرين`);
    }
  }
  return drillDb;
}

const MAX_DRILL_SQL_BYTES = 2 * 1024 ** 3;
const MAX_STATEMENT_BUFFER_CHARS = 32 * 1024 * 1024;

const SANDBOX_FORBIDDEN_PATTERNS = [
  ["CREATE DATABASE", /\bCREATE\s+(?:DATABASE|SCHEMA)\b/i],
  ["DROP DATABASE", /\bDROP\s+(?:DATABASE|SCHEMA)\b/i],
  ["ALTER DATABASE", /\bALTER\s+(?:DATABASE|SCHEMA)\b/i],
  ["USE", /^USE\b/i],
  ["GRANT/REVOKE", /\b(?:GRANT|REVOKE)\b/i],
  [
    "SET GLOBAL",
    /\bSET\s+(?:GLOBAL|PERSIST|PERSIST_ONLY|PASSWORD|DEFAULT\s+ROLE|ROLE|RESOURCE\s+GROUP)\b|@@(?:GLOBAL|PERSIST|PERSIST_ONLY)\s*\./i,
  ],
  ["INTO OUTFILE/DUMPFILE", /\bINTO\s+(?:OUTFILE|DUMPFILE)\b/i],
  ["LOAD DATA", /\bLOAD\s+(?:DATA|XML|INDEX)\b|\bLOAD_FILE\s*\(/i],
  [
    "PRIVILEGED ADMIN",
    /\b(?:INSTALL|UNINSTALL)\s+(?:PLUGIN|COMPONENT)\b|\b(?:CREATE|ALTER|DROP|RENAME)\s+(?:DEFINER\s*=\s*[^\s]+(?:\s*@\s*[^\s]+)?\s+)?(?:IF\s+(?:NOT\s+)?EXISTS\s+)?(?:INSTANCE|USER|ROLE|SERVER|TABLESPACE|UNDO\s+TABLESPACE|LOGFILE\s+GROUP|RESOURCE\s+GROUP)\b|\bCREATE\s+(?:OR\s+REPLACE\s+)?(?:DEFINER\s*=\s*[^\s]+(?:\s*@\s*[^\s]+)?\s+)?(?:AGGREGATE\s+)?FUNCTION\b[\s\S]*?\bSONAME\b|\b(?:RESTART|SHUTDOWN|CLONE|KILL|RESET\s+(?:MASTER|SLAVE|REPLICA|PERSIST)|CHANGE\s+(?:MASTER|REPLICATION)|(?:START|STOP)\s+(?:SLAVE|REPLICA|GROUP_REPLICATION)|PURGE\s+BINARY\s+LOGS|BINLOG)\b/i,
  ],
];

const MAX_RAW_INSPECT_CHARS = 8192;

const LEXER_ALTERING_SQL_MODES = new Set([
  "NO_BACKSLASH_ESCAPES",
  "ANSI_QUOTES",
  "ANSI",
  "POSTGRESQL",
  "ORACLE",
  "MSSQL",
  "DB2",
  "MAXDB",
]);

function splitTopLevel(str, sep) {
  const parts = [];
  let start = 0;
  let q = null;
  let depth = 0;
  for (let i = 0; i < str.length; i += 1) {
    const ch = str[i];
    if (q !== null) {
      if (ch === "\\" && q !== "`") {
        i += 1;
        continue;
      }
      if (ch === q) {
        if (str[i + 1] === q) {
          i += 1;
          continue;
        }
        q = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      q = ch;
    } else if (ch === "(") {
      depth += 1;
    } else if (ch === ")" && depth > 0) {
      depth -= 1;
    } else if (ch === sep && depth === 0) {
      parts.push(str.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(str.slice(start));
  return parts;
}

function splitAssignment(part) {
  let q = null;
  for (let i = 0; i < part.length; i += 1) {
    const ch = part[i];
    if (q !== null) {
      if (ch === "\\" && q !== "`") {
        i += 1;
        continue;
      }
      if (ch === q) {
        if (part[i + 1] === q) {
          i += 1;
          continue;
        }
        q = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      q = ch;
    } else if (ch === ":" && part[i + 1] === "=") {
      return [part.slice(0, i), part.slice(i + 2)];
    } else if (ch === "=") {
      return [part.slice(0, i), part.slice(i + 1)];
    }
  }
  return null;
}

const CLIENT_META_LINE_RE =
  /^\s*(?:\\.|(?:charset|source|system|connect|ego|go|edit|exit|quit|nopager|notee|pager|print|prompt|rehash|status|tee|warnings)(?:\s|;|$))/i;

function createSandboxSqlScanner() {
  let inRegularComment = false;
  let versionedCommentDepth = 0;
  let quote = null;
  let currentDelimiter = ";";
  let statementBuffer = "";
  let rawStatementBuffer = "";
  let rawStatementTruncated = false;
  const safeSqlModeVars = new Set();

  const appendRaw = (chunk) => {
    if (rawStatementTruncated) return;
    if (rawStatementBuffer.length + chunk.length > MAX_RAW_INSPECT_CHARS) {
      rawStatementTruncated = true;
      return;
    }
    rawStatementBuffer += chunk;
  };

  const reject = (reasons) => {
    throw new Error(
      `DUMP_ESCAPES_SANDBOX: النسخة تحوي ${reasons.join("/")} فقد تُنفَّذ خارج قاعدة التمرين`,
    );
  };

  const inspectSqlModeStatement = (stmt, rawUnstrippedStmt, isRawTruncated) => {
    if (!/^SET\b/i.test(stmt)) {
      for (const m of stmt.matchAll(/(@[A-Za-z0-9_.$]+)\s*:=/g)) {
        safeSqlModeVars.delete(m[1].toLowerCase());
      }
      if (/(?:^|[\s,]|@@(?:(?:SESSION|LOCAL)\s*\.\s*)?|(?:SESSION|LOCAL)\s+)`?SQL_MODE`?\s*(?:=|:=)/i.test(stmt)) {
        reject(["UNSAFE SQL_MODE"]);
      }
      return;
    }
    if (!/\bSQL_MODE\b/i.test(stmt) && safeSqlModeVars.size === 0) return;
    if (isRawTruncated) reject(["UNSAFE SQL_MODE"]);

    const body = rawUnstrippedStmt.trim().replace(/^SET\b/i, "").trim();
    for (const part of splitTopLevel(body, ",")) {
      const assigned = splitAssignment(part);
      if (!assigned) {
        if (/\bSQL_MODE\b/i.test(part)) reject(["UNSAFE SQL_MODE"]);
        continue;
      }
      const lhsNorm = assigned[0].trim().replace(/`/g, "").replace(/\s+/g, " ");
      const rhsVal = assigned[1].trim();
      if (/^@[A-Za-z0-9_.$]+$/.test(lhsNorm)) {
        const rhsNorm = rhsVal.replace(/`/g, "").replace(/\s+/g, "");
        if (/^@@(?:(?:SESSION|LOCAL)\.)?SQL_MODE$/i.test(rhsNorm)) {
          safeSqlModeVars.add(lhsNorm.toLowerCase());
        } else {
          safeSqlModeVars.delete(lhsNorm.toLowerCase());
        }
        continue;
      }
      if (/^(?:(?:SESSION|LOCAL)\s+|@@(?:(?:SESSION|LOCAL)\s*\.\s*)?)?SQL_MODE$/i.test(lhsNorm)) {
        if (/^@[A-Za-z0-9_.$]+$/.test(rhsVal)) {
          if (!safeSqlModeVars.has(rhsVal.toLowerCase())) {
            reject(["UNSAFE SQL_MODE"]);
          }
          continue;
        }
        if (/^'[^'\\]*'$/.test(rhsVal) || /^"[^"\\]*"$/.test(rhsVal)) {
          const inner = rhsVal.slice(1, -1).trim();
          if (inner !== "") {
            for (const mode of inner.split(",")) {
              const tok = mode.trim().toUpperCase();
              if (!/^[A-Z0-9_]+$/.test(tok) || LEXER_ALTERING_SQL_MODES.has(tok)) {
                reject(["UNSAFE SQL_MODE"]);
              }
            }
          }
          continue;
        }
        reject(["UNSAFE SQL_MODE"]);
      }
    }
  };

  const inspectStatement = (rawStmt, rawUnstrippedStmt = "", isRawTruncated = false) => {
    const stmt = rawStmt.replace(/\s+/g, " ").trim();
    if (!stmt) return;
    if (/^(?:DELIMITER|SYSTEM|CHARSET|SOURCE)\b|\bDELIMITER\b|\\[A-Za-z!?.]/i.test(stmt)) {
      reject(["CLIENT COMMAND"]);
    }
    const hits = [];
    for (const [label, pattern] of SANDBOX_FORBIDDEN_PATTERNS) {
      if (pattern.test(stmt)) hits.push(label);
    }
    if (hits.length > 0) reject(hits);
    inspectSqlModeStatement(stmt, rawUnstrippedStmt, isRawTruncated);
  };

  const flushStatement = () => {
    inspectStatement(statementBuffer, rawStatementBuffer, rawStatementTruncated);
    if (currentDelimiter !== ";") {
      const subStmts = statementBuffer.split(";");
      const subRaws = splitTopLevel(rawStatementBuffer, ";");
      for (let idx = 0; idx < subStmts.length; idx += 1) {
        inspectStatement(subStmts[idx], subRaws[idx] ?? "", rawStatementTruncated);
      }
    }
    statementBuffer = "";
    rawStatementBuffer = "";
    rawStatementTruncated = false;
  };

  return {
    feedLine(line) {
      if (!inRegularComment && quote === null && versionedCommentDepth === 0) {
        if (CLIENT_META_LINE_RE.test(line)) {
          reject(["CLIENT COMMAND"]);
        }
        if (/^\s*DELIMITER(?:\s|$)/i.test(line)) {
          if (statementBuffer.trim() !== "") reject(["DELIMITER"]);
          const delimMatch = line.match(/^\s*DELIMITER\s+([;/$|!~^:]{1,16})\s*$/i);
          if (!delimMatch) reject(["DELIMITER"]);
          currentDelimiter = delimMatch[1];
          return;
        }
      }
      let i = 0;
      const len = line.length;
      while (i < len) {
        const ch = line[i];
        const next = line[i + 1];

        if (inRegularComment) {
          if (ch === "*" && next === "/") {
            inRegularComment = false;
            statementBuffer += " ";
            appendRaw(" ");
            i += 2;
          } else {
            i += 1;
          }
          continue;
        }

        if (quote !== null) {
          // في MySQL لا يعمل المحرف `\` كهروب داخل معرّفات الباكتيك (`...`).
          if (ch === "\\" && quote !== "`") {
            if (i + 1 < len) {
              appendRaw(ch + next);
              i += 2;
            } else {
              appendRaw(ch);
              i += 1;
            }
            continue;
          }
          if (ch === quote) {
            if (next === quote) {
              appendRaw(ch + next);
              i += 2;
              continue;
            }
            if (quote === "`") statementBuffer += "`";
            appendRaw(ch);
            quote = null;
            i += 1;
            continue;
          }
          if (quote === "`") statementBuffer += ch;
          appendRaw(ch);
          i += 1;
          continue;
        }

        if (versionedCommentDepth > 0 && ch === "*" && next === "/") {
          versionedCommentDepth -= 1;
          statementBuffer += " ";
          appendRaw(" ");
          i += 2;
          continue;
        }

        if (ch === "/" && next === "*") {
          const isMysqlConditional = line[i + 2] === "!";
          const isMariaConditional =
            (line[i + 2] === "M" || line[i + 2] === "m") && line[i + 3] === "!";
          if (isMysqlConditional || isMariaConditional) {
            versionedCommentDepth += 1;
            i += isMariaConditional ? 4 : 3;
            while (i < len && /[0-9]/.test(line[i])) i += 1;
            statementBuffer += " ";
            appendRaw(" ");
            continue;
          }
          inRegularComment = true;
          statementBuffer += " ";
          appendRaw(" ");
          i += 2;
          continue;
        }

        if (
          (ch === "-" &&
            next === "-" &&
            (line[i + 2] === undefined || line.charCodeAt(i + 2) <= 0x20)) ||
          ch === "#"
        ) {
          break;
        }

        if (ch === "'" || ch === '"' || ch === "`") {
          quote = ch;
          statementBuffer += ch === "`" ? "`" : "''";
          appendRaw(ch);
          i += 1;
          continue;
        }

        if (ch === "\\") {
          reject(["CLIENT COMMAND"]);
        }

        if (line.startsWith(currentDelimiter, i)) {
          flushStatement();
          i += currentDelimiter.length;
          continue;
        }

        if (ch.charCodeAt(0) <= 0x20) {
          if (statementBuffer.length > 0 && !statementBuffer.endsWith(" ")) {
            statementBuffer += " ";
          }
          if (rawStatementBuffer.length > 0 && !rawStatementBuffer.endsWith(" ")) {
            appendRaw(" ");
          }
        } else {
          statementBuffer += ch;
          appendRaw(ch);
        }
        i += 1;
      }

      if (!inRegularComment && quote === null) {
        if (statementBuffer.length > 0 && !statementBuffer.endsWith(" ")) {
          statementBuffer += " ";
        }
        if (rawStatementBuffer.length > 0 && !rawStatementBuffer.endsWith(" ")) {
          appendRaw(" ");
        }
        if (statementBuffer.length > MAX_STATEMENT_BUFFER_CHARS) {
          reject(["OVERSIZED STATEMENT"]);
        }
      }
    },
    finish() {
      if (inRegularComment || versionedCommentDepth > 0 || quote !== null || currentDelimiter !== ";") {
        reject(["UNTERMINATED SQL STATE"]);
      }
      if (statementBuffer.trim()) flushStatement();
      return true;
    },
  };
}

/**
 * حارس النسخة: تفريغُ قاعدةٍ واحدة لا يحوي `CREATE DATABASE`/`USE` أو توجيهات امتيازية.
 * وجودُها يعني أنّ التفريغ قد **يقفز خارج** صندوق التمرين إلى قاعدةٍ مسمّاة — يُرفض قبل أيّ تنفيذ.
 */
export function assertDumpStaysInSandbox(sqlText) {
  const scanner = createSandboxSqlScanner();
  for (const line of String(sqlText ?? "").split(/\r?\n/)) {
    scanner.feedLine(line);
  }
  return scanner.finish();
}

/** مسح بثّي لكامل ملف SQL المفكوك بذاكرة ثابتة O(1) لاكتشاف أي هروب بعد أول 64 KiB. */
export async function assertDumpFileStaysInSandbox(filePath) {
  const scanner = createSandboxSqlScanner();
  const lines = createInterface({
    input: createReadStream(filePath, { encoding: "utf8" }),
    crlfDelay: Infinity,
  });
  for await (const line of lines) {
    scanner.feedLine(line);
  }
  return scanner.finish();
}

const FORBIDDEN_PORTS = new Set(["3306", "13306"]);
const FORBIDDEN_PROD_CONTAINERS = new Set(["erp-mysql", "alroya-mysql", "mysql-prod"]);

/** المنفذ 3306 و 13306 مخصصان للانتاج ومرآته — يمنع التمرين عليهما قطعيا. */
export function assertPortAllowed(port) {
  const normalized = String(port ?? "").trim();
  if (FORBIDDEN_PORTS.has(normalized)) {
    throw new Error(`DRILL_PORT_FORBIDDEN: المنفذ ${normalized} مخصص للانتاج او مرآته — لا يجرى التمرين عليه`);
  }
  return true;
}

export function assertContainerAllowed(container, liveContainerName = "") {
  const name = String(container ?? "").trim();
  if (!name) throw new Error("DRILL_CONTAINER_INVALID: اسم الحاوية فارغ");
  if (!/^[A-Za-z0-9_.-]+$/.test(name)) {
    throw new Error("DRILL_CONTAINER_INVALID: اسم الحاوية يحوي محارف غير آمنة");
  }
  const lower = name.toLowerCase();
  if (
    /prod/i.test(name) ||
    FORBIDDEN_PROD_CONTAINERS.has(lower) ||
    (liveContainerName && lower === String(liveContainerName).trim().toLowerCase())
  ) {
    throw new Error(`DRILL_CONTAINER_FORBIDDEN: «${name}» حاوية انتاج او مرآته — يلزم حاوية تمرين معزولة`);
  }
  return name;
}

export function assertDumpComplete(sqlHead, sqlTail) {
  const head = String(sqlHead ?? "");
  const tail = String(sqlTail ?? "");
  if (!/CREATE\s+TABLE/i.test(head)) {
    throw new Error("DUMP_MISSING_SCHEMA: رأس النسخة الاحتياطية يخلو من تعريفات CREATE TABLE");
  }
  if (!/Dump completed/i.test(tail)) {
    throw new Error("DUMP_TRUNCATED: ذيل النسخة الاحتياطية يخلو من علامة الاكتمال Dump completed");
  }
  return true;
}

export function assertNoActiveReplication(statusOutput) {
  const text = String(statusOutput ?? "").trim();
  if (text.length > 0) {
    throw new Error("DRILL_REPLICATION_ACTIVE: الحاوية المستهدفة مرتبطة بقناة نسخ متماثل نشطة — يرفض التمرين");
  }
  return true;
}

function readFileSliceUtf8(filePath, offset, length) {
  const fd = openSync(filePath, "r");
  try {
    const buf = Buffer.alloc(length);
    const bytesRead = readSync(fd, buf, 0, length, offset);
    return buf.subarray(0, bytesRead).toString("utf8");
  } finally {
    closeSync(fd);
  }
}

/** احدث ملف نسخة (.sql او .sql.gpg) في المجلد مع استثناء اي ملفات .drill.sql. */
export function pickLatestBackup(dir, entries) {
  const files = (entries ?? (existsSync(dir) ? readdirSync(dir) : []))
    .filter((f) => !f.endsWith(".drill.sql") && (f.endsWith(".sql") || f.endsWith(".sql.gpg")))
    .map((f) => ({ f, t: entries ? 0 : statSync(join(dir, f)).mtimeMs }))
    .sort((a, b) => (entries ? b.f.localeCompare(a.f) : b.t - a.t));
  return files[0]?.f ?? null;
}

/* ─────────────────────────── التنفيذ (لا يعمل عند الاستيراد) ─────────────────────────── */

const isMain = process.argv[1] && process.argv[1].endsWith("backup-restore-drill.mjs");
if (isMain) void main();

async function main() {
  const argv = process.argv.slice(2);
  const flag = (f) => argv.includes(f);
  const valueOf = (f) => { const i = argv.indexOf(f); return i >= 0 ? argv[i + 1] : undefined; };
  const fail = (m) => { console.error("✗", m); process.exit(1); };

  const container = valueOf("--container") ?? process.env.DRILL_DB_CONTAINER ?? process.env.DB_CONTAINER ?? "";
  const liveContainer = process.env.MYSQL_CONTAINER ?? "";
  const rootPw = process.env.DB_ROOT_PW ?? "";
  const liveDb = process.env.DB_NAME ?? "erp";
  const urlDb = (String(process.env.DATABASE_URL ?? "").match(/\/([^/?]+)(\?.*)?$/) || [])[1];
  const port = (String(process.env.DATABASE_URL ?? "").match(/:(\d+)\//) || [])[1] ?? "";
  const backupDir = process.env.BACKUP_DIR ?? "backups";

  if (!rootPw) fail("متغير DB_ROOT_PW مطلوب لتنفيذ تمرين الاستعادة بأمان.");

  let drillDb;
  try {
    if (port) assertPortAllowed(port);
    assertContainerAllowed(container, liveContainer);
    drillDb = assertSafeDrillDatabase(`${liveDb}${DRILL_SUFFIX}`, [
      liveDb,
      urlDb ? decodeURIComponent(urlDb) : "",
    ]);
  } catch (error) {
    fail(error.message);
  }

  const chosen = valueOf("--file") ?? (() => {
    const latest = pickLatestBackup(backupDir);
    return latest ? join(backupDir, latest) : null;
  })();
  if (!chosen) fail(`لا نسخة احتياطية في «${backupDir}» — شغّل pnpm db:backup أولاً.`);
  if (!existsSync(chosen)) fail(`الملف غير موجود: ${chosen}`);
  const size = statSync(chosen).size;
  if (size < 512) fail(`النسخة صغيرة بشكل مريب (${size} بايت) — تالفة أو فارغة.`);

  console.log(`▶ تمرين استعادة — النسخة: ${chosen} (${(size / 1048576).toFixed(1)} م.ب)`);
  console.log(`▶ قاعدة التمرين: ${drillDb} (تُحذف في النهاية${flag("--keep") ? " — مُعطَّل بـ--keep" : ""})`);

  const scratchDir = mkdtempSync(join(tmpdir(), "alroya-drill-"));
  const cleanupScratch = () => {
    try {
      rmSync(scratchDir, { recursive: true, force: true });
    } catch {
      /* ignore cleanup error */
    }
  };
  const onSignal = (sig) => {
    cleanupScratch();
    process.exit(sig === "SIGINT" ? 130 : 143);
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);

  let exitCode = 0;
  try {
    const mysqlEnvPath = join(scratchDir, "mysql.env");
    writeFileSync(mysqlEnvPath, `MYSQL_PWD=${rootPw}\n`, { mode: 0o600 });

    let sqlPath = chosen;
    if (chosen.endsWith(".gpg")) {
      const pass = process.env.BACKUP_GPG_PASSPHRASE;
      if (!pass) throw new Error("النسخة مشفرة وBACKUP_GPG_PASSPHRASE غير مضبوط.");
      sqlPath = join(scratchDir, "decrypted-restore.sql");
      await decryptBackupWithOwnedAgent({
        ...gpgForPlatform(),
        archive: resolve(chosen),
        sqlFile: sqlPath,
        passphrase: pass,
        maxBytes: MAX_DRILL_SQL_BYTES,
      });
    }

    const sqlSize = statSync(sqlPath).size;
    if (sqlSize < 512) {
      throw new Error(`ملف SQL المفكوك صغير بشكل مريب (${sqlSize} بايت).`);
    }
    const headChunk = readFileSliceUtf8(sqlPath, 0, Math.min(65536, sqlSize));
    const tailOffset = Math.max(0, sqlSize - 65536);
    const tailChunk = readFileSliceUtf8(sqlPath, tailOffset, sqlSize - tailOffset);
    await assertDumpFileStaysInSandbox(sqlPath);
    assertDumpComplete(headChunk, tailChunk);

    // التحقق من منافذ الحاوية المعروضة على المضيف ومن عدم وجود نسخ متماثل نشط
    const portMappingRes = spawnSync("docker", ["port", container], { encoding: "utf8" });
    if (portMappingRes.status === 0 && portMappingRes.stdout) {
      for (const line of portMappingRes.stdout.split("\n")) {
        const m = line.match(/:(\d+)\s*$/);
        if (m) assertPortAllowed(m[1]);
      }
    }

    const mysql = (sql, db) =>
      execFileSync(
        "docker",
        [
          "exec",
          "-i",
          "--env-file",
          mysqlEnvPath,
          container,
          "mysql",
          "-uroot",
          "--default-character-set=utf8mb4",
          ...(db ? [db] : []),
          "-N",
          "-B",
          "-e",
          sql,
        ],
        { encoding: "utf8" },
      );

    const replCheck = spawnSync(
      "docker",
      [
        "exec",
        "-i",
        "--env-file",
        mysqlEnvPath,
        container,
        "mysql",
        "-uroot",
        "-N",
        "-B",
        "-e",
        "SHOW REPLICA STATUS",
      ],
      { encoding: "utf8" },
    );
    const replRows = replCheck.status === 0
      ? replCheck.stdout
      : mysql("SELECT SERVICE_STATE FROM performance_schema.replication_connection_status WHERE SERVICE_STATE='ON';");
    assertNoActiveReplication(replRows);

    function tryDrop() {
      try {
        assertSafeDrillDatabase(drillDb, [liveDb, urlDb ? decodeURIComponent(urlDb) : ""]);
        mysql(`DROP DATABASE IF EXISTS \`${drillDb}\`;`);
        console.log(`▶ حذفت قاعدة التمرين ${drillDb}.`);
      } catch (dropErr) {
        console.error("تعذر حذف قاعدة التمرين:", dropErr.message);
      }
    }

    try {
      mysql(`DROP DATABASE IF EXISTS \`${drillDb}\`; CREATE DATABASE \`${drillDb}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;`);
      console.log("▶ استعادة…");
      const sqlFd = openSync(sqlPath, "r");
      let restoreStatus = 1;
      try {
        const restore = spawnSync(
          "docker",
          [
            "exec",
            "-i",
            "--env-file",
            mysqlEnvPath,
            container,
            "mysql",
            "-uroot",
            "--binary-mode=1",
            "--local-infile=0",
            "--skip-force",
            "--default-character-set=utf8mb4",
            drillDb,
          ],
          { stdio: [sqlFd, "inherit", "inherit"] },
        );
        restoreStatus = restore.status ?? 1;
      } finally {
        closeSync(sqlFd);
      }
      if (restoreStatus !== 0) throw new Error("فشلت الاستعادة داخل قاعدة التمرين.");

      const tables = Number(mysql(`SELECT COUNT(*) FROM information_schema.tables WHERE table_schema='${drillDb}';`).trim());
      if (tables < 50) throw new Error(`عدد الجداول ${tables} اقل من المتوقع — النسخة ناقصة.`);

      const core = ["invoices", "receipts", "accountingEntries", "products", "customers"];
      const counts = {};
      for (const t of core) {
        const exists = Number(mysql(`SELECT COUNT(*) FROM information_schema.tables WHERE table_schema='${drillDb}' AND table_name='${t}';`).trim());
        if (!exists) throw new Error(`الجدول الاساسي «${t}» غائب عن النسخة.`);
        counts[t] = Number(mysql(`SELECT COUNT(*) FROM \`${t}\`;`, drillDb).trim());
      }

      const arabicOk = Number(
        mysql(`SELECT COUNT(*) FROM \`products\` WHERE \`name\` REGEXP '[؀-ۿ]';`, drillDb).trim() || "0",
      );

      console.log("\n✓ نجح تمرين الاستعادة");
      console.log(`   الجداول: ${tables}`);
      for (const [t, n] of Object.entries(counts)) console.log(`   ${t}: ${n}`);
      console.log(`   اسماء عربية سليمة: ${arabicOk}`);
      if (counts.invoices === 0 && counts.products === 0) {
        console.warn("   النسخة استعيدت لكنها فارغة من بيانات الاعمال — تحقق من مصدرها.");
      }
      if (!flag("--keep")) tryDrop();
    } catch (innerErr) {
      if (!flag("--keep")) tryDrop();
      throw innerErr;
    }
  } catch (error) {
    console.error("✗", error.message);
    exitCode = 1;
  } finally {
    process.removeListener("SIGINT", onSignal);
    process.removeListener("SIGTERM", onSignal);
    cleanupScratch();
  }
  process.exit(exitCode);
}
