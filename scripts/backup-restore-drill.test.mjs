// حرّاس تمرين الاستعادة — الجزء الذي يقتل إن أخطأ.
//
// حادثة #309 (٢٢/٧/٢٦): «اختبار استعادة» دمّر قاعدةً حيّة. لذلك تُختبَر هذه الحرّاس وحدها
// بلا قاعدة بيانات: كلٌّ منها يجب أن **يرفض** الحالة الخطرة صراحةً، لا أن يعتمد على انتباه المشغّل.
import assert from "node:assert/strict";
import test from "node:test";
import {
  DRILL_SUFFIX,
  assertDumpComplete,
  assertDumpStaysInSandbox,
  assertNoActiveReplication,
  assertContainerAllowed,
  assertPortAllowed,
  assertSafeDrillDatabase,
  pickLatestBackup,
} from "./backup-restore-drill.mjs";

test("backup restore drill guards", () => {
  // ── اسم قاعدة التمرين ──
  assert.equal(assertSafeDrillDatabase(`erp${DRILL_SUFFIX}`, ["erp"]), `erp${DRILL_SUFFIX}`);

  // اسمٌ بلا وسم = قد يكون قاعدةً حقيقية ⇒ يُرفض.
  assert.throws(() => assertSafeDrillDatabase("erp", ["erp"]), /DRILL_DB_UNMARKED/);
  assert.throws(() => assertSafeDrillDatabase("erp_prod", ["erp"]), /DRILL_DB_UNMARKED/);

  // اسمٌ موسومٌ لكنه يطابق قاعدة عملٍ حيّة (لو سُمّيت هكذا) ⇒ يُرفض.
  assert.throws(
    () => assertSafeDrillDatabase(`erp${DRILL_SUFFIX}`, ["erp", `erp${DRILL_SUFFIX}`]),
    /DRILL_DB_COLLIDES_LIVE/,
  );

  // حقن SQL عبر الاسم ⇒ يُرفض قبل بلوغ أيّ استعلام.
  assert.throws(() => assertSafeDrillDatabase("erp`; DROP DATABASE erp; --", ["erp"]), /DRILL_DB_INVALID/);
  assert.throws(() => assertSafeDrillDatabase("", ["erp"]), /DRILL_DB_INVALID/);

  // ── محتوى النسخة لا يقفز خارج الصندوق ──
  assert.equal(assertDumpStaysInSandbox("-- MySQL dump\nCREATE TABLE `x` (id int);\n"), true);
  assert.throws(() => assertDumpStaysInSandbox("CREATE DATABASE `erp`;\n"), /DUMP_ESCAPES_SANDBOX/);
  assert.throws(() => assertDumpStaysInSandbox("USE `erp`;\n"), /DUMP_ESCAPES_SANDBOX/);
  assert.throws(() => assertDumpStaysInSandbox("DROP DATABASE `erp`;\n"), /DUMP_ESCAPES_SANDBOX/);
  // ذكرُ العبارة داخل تعليقٍ أو نصّ لا يُفزع الحارس (السطر يجب أن يبدأ بها).
  assert.equal(assertDumpStaysInSandbox("-- تعليق يذكر CREATE DATABASE للتوثيق\n"), true);

  // ── المنفذ ──
  assert.equal(assertPortAllowed("3310"), true);
  assert.equal(assertPortAllowed("3307"), true);
  assert.throws(() => assertPortAllowed("3306"), /DRILL_PORT_FORBIDDEN/);
  assert.throws(() => assertPortAllowed("13306"), /DRILL_PORT_FORBIDDEN/);

  // ── الحاوية: حارس مستقل عن المنفذ ويرفض حاوية الانتاج صراحة ──
  assert.equal(assertContainerAllowed("erp-drill-mysql"), "erp-drill-mysql");
  assert.equal(assertContainerAllowed("erp-test-db"), "erp-test-db");
  assert.throws(() => assertContainerAllowed("erp-mysql"), /DRILL_CONTAINER_FORBIDDEN/);
  assert.throws(() => assertContainerAllowed("erp-mysql-prod"), /DRILL_CONTAINER_FORBIDDEN/);
  assert.throws(() => assertContainerAllowed("PROD-db"), /DRILL_CONTAINER_FORBIDDEN/);
  assert.throws(() => assertContainerAllowed("custom-live", "custom-live"), /DRILL_CONTAINER_FORBIDDEN/);
  assert.throws(() => assertContainerAllowed(""), /DRILL_CONTAINER_INVALID/);
  assert.throws(() => assertContainerAllowed("a; rm -rf /"), /DRILL_CONTAINER_INVALID/);

  // ── اكتمال الذيل ومنع النسخ المبتورة أو المتماثلة ──
  assert.equal(
    assertDumpComplete("CREATE TABLE `users` (id int);", "-- Dump completed on 2026-08-16 03:00:00\n"),
    true,
  );
  assert.throws(
    () => assertDumpComplete("CREATE TABLE `users` (id int);", "INSERT INTO `users` VALUES (1);"),
    /DUMP_TRUNCATED/,
  );
  assert.equal(assertNoActiveReplication(""), true);
  assert.throws(() => assertNoActiveReplication("Waiting for source to send event"), /DRILL_REPLICATION_ACTIVE/);

  // ── اختيار أحدث نسخة (مع تجاهل .drill.sql) ──
  assert.equal(
    pickLatestBackup("ignored", ["erp-2026-08-01.sql", "erp-2026-08-16.sql", "erp-2026-08-20.drill.sql", "notes.txt"]),
    "erp-2026-08-16.sql",
  );
  assert.equal(pickLatestBackup("ignored", ["erp-2026-08-16.sql.gpg"]), "erp-2026-08-16.sql.gpg");
  assert.equal(pickLatestBackup("ignored", ["readme.md"]), null);

  console.log("backup restore drill guards: OK");
});
