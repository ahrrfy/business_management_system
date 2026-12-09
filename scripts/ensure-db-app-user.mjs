#!/usr/bin/env node
// ينشئ/يدوّر مستخدم التطبيق بأقل الامتيازات (DML فقط + حصانة auditLogs) ومحصوراً بمضيف محدد.
// يُشغّل يدوياً أثناء النشر؛ لا يستدعيه خادم الويب ولا يمرّر كلمة root أو كلمة التطبيق في argv.
import "dotenv/config";
import { spawn } from "node:child_process";
import { pathToFileURL } from "node:url";

const SAFE_IDENT_RE = /^[A-Za-z0-9_]+$/;
const SAFE_CONTAINER_RE = /^[A-Za-z0-9_.-]+$/;
const SAFE_HOST_RE = /^[A-Za-z0-9._:%-]+$/;
const HEX_PW_RE = /^[a-f0-9]{48,128}$/i;

export const RUNTIME_DML_PRIVILEGES = "SELECT, INSERT, UPDATE, DELETE, EXECUTE";
export const MIGRATION_DDL_PRIVILEGES =
  "SELECT, INSERT, UPDATE, DELETE, CREATE, ALTER, DROP, INDEX, REFERENCES, TRIGGER, EXECUTE";

function assertConfig(condition, message) {
  if (!condition) {
    throw new Error(message);
  }
}

/**
 * يبني خطة SQL لأقل امتيازات ممكنة (Least Privilege) + مشغّلات حصانة سجل التدقيق `auditLogs`.
 * دالة نقية قابلة للاختبار الوحدوي دون تشغيل Docker.
 */
export function buildAppUserProvisioningPlan(env = process.env) {
  const container = env.DB_CONTAINER ?? "erp-mysql";
  const db = env.DB_NAME ?? "erp";
  const user = env.DB_APP_USER ?? "erp_app";
  const appHost = (env.DB_APP_HOST ?? "127.0.0.1").trim();
  const allowWildcardHost = env.ALLOW_WILDCARD_DB_HOST === "1";
  const rootPassword = env.DB_ROOT_PW ?? "";
  const appPassword = env.DB_APP_PW ?? "";

  const controlUrl = env.CONTROL_DATABASE_URL?.trim() ?? "";
  const controlDb = env.DB_CONTROL_NAME?.trim() ?? "";
  const controlUser = env.DB_CONTROL_USER?.trim() ?? "";
  const controlPassword = env.DB_CONTROL_PW?.trim() ?? "";

  const migrationUser = env.DB_MIGRATION_USER?.trim() ?? "";
  const migrationPassword = env.DB_MIGRATION_PW?.trim() ?? "";
  const migrationHost = (env.DB_MIGRATION_HOST ?? "127.0.0.1").trim();

  assertConfig(SAFE_CONTAINER_RE.test(container), "DB_CONTAINER غير صالح.");
  assertConfig(SAFE_IDENT_RE.test(db), "DB_NAME غير صالح.");
  assertConfig(SAFE_IDENT_RE.test(user) && user !== "root", "DB_APP_USER غير صالح.");
  assertConfig(
    SAFE_HOST_RE.test(appHost) && (appHost !== "%" || allowWildcardHost),
    "DB_APP_HOST غير صالح أو يستخدم '%' (اضبط 127.0.0.1 أو شبكة Docker محددة مثل 172.20.0.%).",
  );
  assertConfig(Boolean(rootPassword) && rootPassword !== "CHANGE_ME", "DB_ROOT_PW مفقودة أو افتراضية.");
  assertConfig(
    HEX_PW_RE.test(appPassword),
    "DB_APP_PW يجب أن تكون 48–128 خانة hex (مثال: openssl rand -hex 24).",
  );
  assertConfig(appPassword !== rootPassword, "DB_APP_PW يجب أن تختلف عن DB_ROOT_PW.");

  let mainUrl;
  try {
    mainUrl = new URL(env.DATABASE_URL ?? "");
  } catch {
    throw new Error("DATABASE_URL غير صالح.");
  }
  assertConfig(
    decodeURIComponent(mainUrl.username) === user &&
      decodeURIComponent(mainUrl.password) === appPassword &&
      mainUrl.pathname.replace(/^\//, "") === db,
    "DATABASE_URL يجب أن يطابق DB_APP_USER/DB_APP_PW/DB_NAME، لا حساب root.",
  );

  const controlRequested = Boolean(controlUrl || controlDb || controlUser || controlPassword);
  if (controlRequested) {
    assertConfig(
      Boolean(controlUrl && controlDb && controlUser && controlPassword),
      "تفعيل تعدد الشركات يتطلب CONTROL_DATABASE_URL وDB_CONTROL_NAME/USER/PW معاً.",
    );
    assertConfig(SAFE_IDENT_RE.test(controlDb), "DB_CONTROL_NAME غير صالح.");
    assertConfig(SAFE_IDENT_RE.test(controlUser) && controlUser !== "root", "DB_CONTROL_USER غير صالح.");
    assertConfig(HEX_PW_RE.test(controlPassword), "DB_CONTROL_PW يجب أن تكون 48–128 خانة hex.");
    assertConfig(
      controlPassword !== rootPassword && controlPassword !== appPassword,
      "DB_CONTROL_PW يجب أن تختلف عن كلمتي root والتطبيق.",
    );
    let parsedControl;
    try {
      parsedControl = new URL(controlUrl);
    } catch {
      throw new Error("CONTROL_DATABASE_URL غير صالح.");
    }
    assertConfig(
      decodeURIComponent(parsedControl.username) === controlUser &&
        decodeURIComponent(parsedControl.password) === controlPassword &&
        parsedControl.pathname.replace(/^\//, "") === controlDb,
      "CONTROL_DATABASE_URL يجب أن يطابق DB_CONTROL_USER/PW/NAME، لا حساب root.",
    );
  }

  const migrationRequested = Boolean(migrationUser || migrationPassword);
  if (migrationRequested) {
    assertConfig(
      Boolean(migrationUser && migrationPassword),
      "حساب الهجرات يتطلب DB_MIGRATION_USER و DB_MIGRATION_PW معاً.",
    );
    assertConfig(
      SAFE_IDENT_RE.test(migrationUser) && migrationUser !== "root" && migrationUser !== user,
      "DB_MIGRATION_USER غير صالح أو مطابق لحساب التطبيق.",
    );
    assertConfig(
      SAFE_HOST_RE.test(migrationHost) && migrationHost !== "%",
      "DB_MIGRATION_HOST يجب أن يكون مضيفاً محدداً (مثل 127.0.0.1).",
    );
    assertConfig(HEX_PW_RE.test(migrationPassword), "DB_MIGRATION_PW يجب أن تكون 48–128 خانة hex.");
    assertConfig(
      migrationPassword !== rootPassword && migrationPassword !== appPassword,
      "DB_MIGRATION_PW يجب أن تختلف عن كلمتي root والتطبيق.",
    );
  }

  const statements = [
    `CREATE USER IF NOT EXISTS '${user}'@'${appHost}' IDENTIFIED BY '${appPassword}';`,
    `ALTER USER '${user}'@'${appHost}' IDENTIFIED BY '${appPassword}';`,
    `REVOKE ALL PRIVILEGES, GRANT OPTION FROM '${user}'@'${appHost}';`,
    `GRANT ${RUNTIME_DML_PRIVILEGES} ON \`${db}\`.* TO '${user}'@'${appHost}';`,
  ];
  // أزل الحساب الإرثي ذي القناع '%' عند تشديد المضيف حتى لا يبقى مسار مصادقة واسع مفتوحاً.
  if (appHost !== "%") {
    statements.push(`DROP USER IF EXISTS '${user}'@'%';`);
  }

  if (controlRequested) {
    statements.push(
      `CREATE DATABASE IF NOT EXISTS \`${controlDb}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;`,
      `CREATE USER IF NOT EXISTS '${controlUser}'@'${appHost}' IDENTIFIED BY '${controlPassword}';`,
      `ALTER USER '${controlUser}'@'${appHost}' IDENTIFIED BY '${controlPassword}';`,
      `REVOKE ALL PRIVILEGES, GRANT OPTION FROM '${controlUser}'@'${appHost}';`,
      `GRANT ${RUNTIME_DML_PRIVILEGES} ON \`${controlDb}\`.* TO '${controlUser}'@'${appHost}';`,
    );
    if (appHost !== "%") {
      statements.push(`DROP USER IF EXISTS '${controlUser}'@'%';`);
    }
  }

  if (migrationRequested) {
    statements.push(
      `CREATE USER IF NOT EXISTS '${migrationUser}'@'${migrationHost}' IDENTIFIED BY '${migrationPassword}';`,
      `ALTER USER '${migrationUser}'@'${migrationHost}' IDENTIFIED BY '${migrationPassword}';`,
      `REVOKE ALL PRIVILEGES, GRANT OPTION FROM '${migrationUser}'@'${migrationHost}';`,
      `GRANT ${MIGRATION_DDL_PRIVILEGES} ON \`${db}\`.* TO '${migrationUser}'@'${migrationHost}';`,
    );
  }

  statements.push("FLUSH PRIVILEGES;");

  // حصانة سجل التدقيق `auditLogs` وأرشيفه البارد `auditLogsArchive` على مستوى محرك MySQL (مملوكة لـ root؛ حساب التطبيق لا يملك TRIGGER/SUPER):
  const auditImmutabilitySql = [
    `USE \`${db}\`;`,
    "DROP TRIGGER IF EXISTS `trg_auditLogs_immutable_update`;",
    "DROP TRIGGER IF EXISTS `trg_auditLogs_immutable_delete`;",
    "DELIMITER $$",
    "CREATE DEFINER='root'@'localhost' TRIGGER `trg_auditLogs_immutable_update` BEFORE UPDATE ON `auditLogs` FOR EACH ROW BEGIN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'auditLogs is append-only and immutable'; END$$",
    "CREATE DEFINER='root'@'localhost' TRIGGER `trg_auditLogs_immutable_delete` BEFORE DELETE ON `auditLogs` FOR EACH ROW BEGIN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'auditLogs is append-only and immutable'; END$$",
    "DELIMITER ;",
    [
      "CREATE TABLE IF NOT EXISTS `auditLogsArchive` (",
      "  `id` BIGINT NOT NULL,",
      "  `userId` INT NULL,",
      "  `branchId` BIGINT NULL,",
      "  `action` VARCHAR(100) NOT NULL,",
      "  `entityType` VARCHAR(50) NOT NULL,",
      "  `entityId` VARCHAR(50) NULL,",
      "  `oldValue` JSON NULL,",
      "  `newValue` JSON NULL,",
      "  `operation` JSON NULL,",
      "  `screenPath` VARCHAR(255) NULL,",
      "  `ipAddress` VARCHAR(45) NULL,",
      "  `createdAt` TIMESTAMP NOT NULL,",
      "  `archivedAt` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,",
      "  PRIMARY KEY (`id`),",
      "  INDEX `idx_audit_archive_created_id` (`createdAt`, `id`),",
      "  INDEX `idx_audit_archive_action_id` (`action`, `id`),",
      "  INDEX `idx_audit_archive_entity_id` (`entityType`, `entityId`, `id`),",
      "  INDEX `idx_audit_archive_user_id` (`userId`, `id`),",
      "  INDEX `idx_audit_archive_branch_id` (`branchId`, `id`)",
      ") ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;",
    ].join("\n"),
    "DROP TRIGGER IF EXISTS `trg_auditLogsArchive_immutable_update`;",
    "DROP TRIGGER IF EXISTS `trg_auditLogsArchive_immutable_delete`;",
    "DELIMITER $$",
    "CREATE DEFINER='root'@'localhost' TRIGGER `trg_auditLogsArchive_immutable_update` BEFORE UPDATE ON `auditLogsArchive` FOR EACH ROW BEGIN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'auditLogsArchive is append-only and immutable'; END$$",
    "CREATE DEFINER='root'@'localhost' TRIGGER `trg_auditLogsArchive_immutable_delete` BEFORE DELETE ON `auditLogsArchive` FOR EACH ROW BEGIN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'auditLogsArchive is append-only and immutable'; END$$",
    "DELIMITER ;",
  ].join("\n");

  const perfGrantSql = [
    "SET SESSION sql_log_bin = 0;",
    `GRANT SELECT ON \`performance_schema\`.* TO '${user}'@'${appHost}';`,
    ...(controlRequested
      ? [`GRANT SELECT ON \`performance_schema\`.* TO '${controlUser}'@'${appHost}';`]
      : []),
    "FLUSH PRIVILEGES;",
  ].join("\n");

  return {
    container,
    db,
    user,
    appHost,
    rootPassword,
    controlRequested,
    controlDb,
    controlUser,
    migrationRequested,
    migrationUser,
    migrationHost,
    mainSql: statements.join("\n"),
    auditImmutabilitySql,
    perfGrantSql,
  };
}

function fail(message) {
  console.error(`✗ ${message}`);
  process.exit(1);
}

function runMysqlSql(container, rootPassword, sqlText, { ignoreStdout = false } = {}) {
  return new Promise((resolve, reject) => {
    let stderrBuf = "";
    const child = spawn(
      "docker",
      ["exec", "-i", "-e", "MYSQL_PWD", container, "mysql", "-uroot", "--binary-mode=1"],
      {
        stdio: ["pipe", ignoreStdout ? "ignore" : "inherit", "pipe"],
        env: { ...process.env, MYSQL_PWD: rootPassword },
      },
    );
    child.on("error", (error) => reject(error));
    child.stderr?.on("data", (chunk) => {
      stderrBuf += String(chunk);
    });
    child.stdin.end(sqlText);
    child.on("exit", (code) => {
      if (code === 0) resolve();
      else reject(new Error(stderrBuf.trim().split(/\r?\n/)[0] || `code ${code ?? "unknown"}`));
    });
  });
}

async function main() {
  let plan;
  try {
    plan = buildAppUserProvisioningPlan(process.env);
  } catch (error) {
    fail(error?.message ?? String(error));
  }

  try {
    await runMysqlSql(plan.container, plan.rootPassword, plan.mainSql);
  } catch (error) {
    fail(`فشل إنشاء مستخدم التطبيق: ${error?.message ?? error}`);
  }

  console.log(
    `✓ المستخدم '${plan.user}'@'${plan.appHost}' محصور بصلاحيات DML فقط على قاعدة ${plan.db} وجاهز لـDATABASE_URL.`,
  );
  if (plan.controlRequested) {
    console.log(
      `✓ المستخدم '${plan.controlUser}'@'${plan.appHost}' محصور بصلاحيات DML فقط على قاعدة ${plan.controlDb}.`,
    );
  }
  if (plan.migrationRequested) {
    console.log(
      `✓ مستخدم الهجرات المنفصل '${plan.migrationUser}'@'${plan.migrationHost}' جاهز لعمليات DDL خارج الويب.`,
    );
  }

  try {
    await runMysqlSql(plan.container, plan.rootPassword, plan.auditImmutabilitySql, {
      ignoreStdout: true,
    });
    console.log(`✓ تم تثبيت مشغّلات حصانة سجل التدقيق (auditLogs append-only triggers) على ${plan.db}.`);
  } catch (error) {
    console.warn(
      `تنبيه: تعذّر تثبيت مشغّلات حصانة auditLogs (قد يكون الجدول قبل أول هجرة): ${error?.message ?? error}`,
    );
  }

  try {
    await runMysqlSql(plan.container, plan.rootPassword, plan.perfGrantSql, {
      ignoreStdout: true,
    });
  } catch (error) {
    console.warn(
      `تنبيه: تعذر منح صلاحية القراءة على performance_schema (${error?.message ?? error}).`,
    );
  }
}

const invokedDirectly =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
  void main();
}
