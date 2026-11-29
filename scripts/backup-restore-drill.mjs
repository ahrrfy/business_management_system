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
import { join } from "node:path";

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

/**
 * حارس النسخة: تفريغُ قاعدةٍ واحدة لا يحوي `CREATE DATABASE`/`USE`. وجودُهما يعني أنّ
 * التفريغ قد **يقفز خارج** صندوق التمرين إلى قاعدةٍ مسمّاة — يُرفض قبل أيّ تنفيذ.
 */
export function assertDumpStaysInSandbox(sqlHead) {
  const text = String(sqlHead ?? "");
  const escapes = [];
  if (/^\s*CREATE\s+DATABASE/im.test(text)) escapes.push("CREATE DATABASE");
  if (/^\s*USE\s+`?[A-Za-z0-9_$-]+`?\s*;/im.test(text)) escapes.push("USE");
  if (/^\s*DROP\s+DATABASE/im.test(text)) escapes.push("DROP DATABASE");
  if (escapes.length) {
    throw new Error(
      `DUMP_ESCAPES_SANDBOX: النسخة تحوي ${escapes.join("/")} فقد تُنفَّذ خارج قاعدة التمرين`,
    );
  }
  return true;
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
if (isMain) main();

function main() {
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
      const dec = spawnSync(
        "gpg",
        [
          "--batch",
          "--yes",
          "--pinentry-mode",
          "loopback",
          "--passphrase-fd",
          "0",
          "-o",
          sqlPath,
          "-d",
          chosen,
        ],
        {
          input: `${pass}\n`,
          stdio: ["pipe", "inherit", "inherit"],
        },
      );
      if (dec.status !== 0) throw new Error("فشل فك تشفير النسخة الاحتياطية.");
    }

    const sqlSize = statSync(sqlPath).size;
    if (sqlSize < 512) {
      throw new Error(`ملف SQL المفكوك صغير بشكل مريب (${sqlSize} بايت).`);
    }
    const headChunk = readFileSliceUtf8(sqlPath, 0, Math.min(65536, sqlSize));
    const tailOffset = Math.max(0, sqlSize - 65536);
    const tailChunk = readFileSliceUtf8(sqlPath, tailOffset, sqlSize - tailOffset);
    assertDumpStaysInSandbox(headChunk);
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
          ["exec", "-i", "--env-file", mysqlEnvPath, container, "mysql", "-uroot", "--default-character-set=utf8mb4", drillDb],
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
