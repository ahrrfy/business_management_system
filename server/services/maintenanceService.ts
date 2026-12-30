// خدمة الصيانة: نسخ/استعادة/تصفير + مسار ملفات آمن + حجر الرفع.
// كل العمليات المدمّرة (استعادة/تصفير) تأخذ نسخة أمان تلقائية أولاً (داخل السكربتات).
// الأمان: لا تركيب أوامر شِل (execFile بمصفوفات)، مسار النسخ مُقيَّد داخل مجلّد backups (لا path traversal).
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { request as httpRequest } from "node:http";
import { promisify } from "node:util";
import { chmod, lstat, mkdir, mkdtemp, open, readFile, readdir, rename, rm, rmdir, stat, unlink, utimes, writeFile } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import type { Readable } from "node:stream";
import { SignJWT } from "jose";
import { deriveDomainJwtKey, jwtDomainKid, verifyDomainJwt } from "../auth/jwtKeys";
import { appErrorMessage } from "../../shared/errors";
import {
  inspectBackupReadiness, isBackupSqlName, matchesBackupPrefix, parseBackupDatabaseName, readBackupAttempt,
  resolveRecordedArchive, summarizeRestoreDrill, writeRestoreDrillAttempt, type RestoreDrillAttempt,
} from "../lib/backupEvidence";
import { hasOwnerRestoreFence, ownerRestorePaths } from "../lib/ownerRestoreFiles";

const execFileP = promisify(execFile);

const scriptsDir = () => path.resolve(process.cwd(), "scripts");
export const backupsDir = () => path.resolve(process.cwd(), process.env.BACKUP_DIR ?? "backups");

/** اسم القاعدة الحالية من DATABASE_URL. */
export async function currentDbName(): Promise<string> {
  const m = String(process.env.DATABASE_URL ?? "").match(/\/([^/?]+)(\?.*)?$/);
  return m ? decodeURIComponent(m[1]) : "";
}

/** مضيف:منفذ القاعدة الحالية (للعرض في لوحة معلومات النظام). */
export async function currentDbHost(): Promise<string> {
  const m = String(process.env.DATABASE_URL ?? "").match(/@([^:/]+):(\d+)/);
  return m ? `${m[1]}:${m[2]}` : "—";
}

async function backupFilePrefix(): Promise<string | null> {
  return null;
}

export type BackupFile = { name: string; sizeKb: number; createdAt: string };

export async function listBackupFiles(): Promise<BackupFile[]> {
  let entries: string[];
  try {
    entries = await readdir(backupsDir());
  } catch {
    return []; // المجلّد غير موجود بعد
  }
  // تَعدّد الشركات: كل شَركة تَرى ملَفّاتها فَقط (بادِئة اسم قاعدتها — backup.mjs يُسمّي
  // الملَفّ `<dbName>-<ts>.sql`) — لا تَسريب أَسماء/أَحجام نُسَخ شَركات أُخرى عَبر هذه القائمة.
  const prefix = await backupFilePrefix();
  const out: BackupFile[] = [];
  for (const name of entries.filter((f) => matchesBackupPrefix(f, prefix))) {
    try {
      const s = await lstat(path.join(backupsDir(), name));
      if (!s.isFile()) continue;
      out.push({ name, sizeKb: Math.round(s.size / 1024), createdAt: s.mtime.toISOString() });
    } catch {
      /* تجاهل ملفاً تعذّر فحصه */
    }
  }
  out.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  return out;
}

export async function backupsStats() {
  const files = await listBackupFiles();
  return {
    count: files.length,
    totalKb: files.reduce((s, f) => s + f.sizeKb, 0),
    latest: files[0]?.createdAt ?? null,
  };
}

/**
 * يحلّ اسم نسخة إلى مسار مطلق **داخل مجلّد backups فقط**. يعيد null عند أي اسم غير صالح
 * أو غير موجود (دفاع ضد path traversal: لا فواصل، لا «..»، وامتداد .sql، والمجلّد الأب مطابق).
 */
export async function resolveBackupFile(name: string): Promise<string | null> {
  // قائمة بيضاء صارمة: أحرف/أرقام و . _ - فقط ثم .sql ⇒ ترفض صراحةً الفواصل و«..» وأحرف التحكّم والاقتباس و«:».
  if (!isBackupSqlName(name)) {
    return null;
  }
  // تَعدّد الشركات: مَلَفّ لا يَحمِل بادِئة قاعدة الشَركة الحالية ⇒ كَأَنّه غَير مَوجود (لا
  // كَشف وُجود اسم مَلَفّ شَركة أُخرى، ولا حَذف/تَنزيل/استعادة عَبر تَخمين الاسم).
  const prefix = await backupFilePrefix();
  if (!matchesBackupPrefix(name, prefix)) return null;
  const abs = path.join(backupsDir(), path.basename(name));
  if (path.dirname(abs) !== backupsDir()) return null;
  try {
    const s = await lstat(abs);
    if (!s.isFile()) return null;
  } catch {
    return null;
  }
  return abs;
}

const RETENTION_LOCK_STALE_MS = 30 * 60 * 1000;
const OWNER_RETIRE_TTL_MS = 72 * 60 * 60 * 1000;
const STALE_STARTED_ATTEMPT_MS = 6 * 60 * 60 * 1000;
const MIN_PROTECTED_ENCRYPTED_BACKUPS = 3;

export class BackupDeleteGuardError extends Error {
  constructor(
    readonly code: "FORBIDDEN" | "UNAUTHORIZED" | "PRECONDITION_FAILED" | "BAD_REQUEST",
    message: string,
  ) {
    super(message);
    this.name = "BackupDeleteGuardError";
  }
}

async function acquireBackupRetentionLock(directory: string): Promise<(() => Promise<void>) | null> {
  await mkdir(directory, { recursive: true });
  const lockPath = path.join(directory, ".retention.lock");
  const owner = `${process.pid}:${randomUUID()}`;
  for (let i = 0; i < 12; i++) {
    try {
      const handle = await open(lockPath, "wx", 0o600);
      await handle.writeFile(`${owner}\n${new Date().toISOString()}\n`);
      await handle.close();
      const heartbeat = setInterval(() => {
        const now = new Date();
        void utimes(lockPath, now, now).catch(() => {});
      }, 60_000);
      heartbeat.unref();
      return async () => {
        clearInterval(heartbeat);
        const cur = (await readFile(lockPath, "utf8").catch(() => "")).split("\n", 1)[0];
        if (cur === owner) await unlink(lockPath).catch(() => {});
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const st = await lstat(lockPath).catch(() => null);
      if (st && Date.now() - st.mtimeMs > RETENTION_LOCK_STALE_MS) {
        // نفشل مغلقين بدلاً من unlink بلا CAS حتى لا يحذف طلبان متزامنان قفل المالك البديل.
        console.error(`Stale backup retention lock requires operator review: ${lockPath}`);
        return null;
      }
      if (i < 11) await delay(150);
    }
  }
  return null;
}

export type DeleteBackupOptions = {
  scope?: "sql" | "entry";
  isOwner?: boolean;
  passwordVerified?: boolean;
  confirmVerified?: boolean;
  actorId?: number;
};

export async function deleteBackup(name: string, options?: DeleteBackupOptions): Promise<boolean> {
  const scope = options?.scope ?? "sql";
  const ownerPaths = ownerRestorePaths();
  if (scope === "sql") {
    const abs = await resolveBackupFile(name);
    if (!abs) return false;
    const release = await acquireBackupRetentionLock(backupsDir());
    if (!release) {
      throw new BackupDeleteGuardError(
        "PRECONDITION_FAILED",
        appErrorMessage({
          what: "تعذر إخلاء ملف SQL حالياً",
          why: "توجد عملية تدوير أو صيانة جارية على سجل النسخ الاحتياطية.",
          doThis: "انتظر بضع ثوان ثم أعد المحاولة.",
        }),
      );
    }
    try {
      if ((await activeRestoreLease()) || (ownerPaths && hasOwnerRestoreFence(ownerPaths.fence))) {
        throw new BackupDeleteGuardError(
          "PRECONDITION_FAILED",
          appErrorMessage({
            what: "تعذر إخلاء ملف SQL أثناء الصيانة",
            why: "توجد عملية استعادة أو تمرين استعادة قيد التنفيذ حالياً.",
            doThis: "انتظر اكتمال العملية الجارية قبل تعديل سجل النسخ.",
          }),
        );
      }
      await unlink(abs);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    } finally {
      await release();
    }
  }

  const prefix = await backupFilePrefix();
  if (!matchesBackupPrefix(name, prefix)) return false;

  const directory = backupsDir();
  const release = await acquireBackupRetentionLock(directory);
  if (!release) {
    throw new BackupDeleteGuardError(
      "PRECONDITION_FAILED",
      appErrorMessage({
        what: "سجل النسخ الاحتياطية قيد التحديث",
        why: "تعمل عملية تدوير أو حذف متزامنة على مجلد النسخ الآن.",
        doThis: "انتظر بضع ثوان ثم أعد المحاولة.",
      }),
    );
  }

  try {
    if ((await activeRestoreLease()) || (ownerPaths && hasOwnerRestoreFence(ownerPaths.fence))) {
      throw new BackupDeleteGuardError(
        "PRECONDITION_FAILED",
        appErrorMessage({
          what: "تعذر حذف سجل النسخة أثناء الصيانة",
          why: "توجد عملية استعادة أو تمرين استعادة قيد التنفيذ حالياً.",
          doThis: "انتظر اكتمال العملية الجارية قبل تعديل سجل النسخ.",
        }),
      );
    }
    const readiness = await inspectBackupReadiness(
      directory,
      process.env.BACKUP_OFFSITE_DIR?.trim(),
      prefix,
      await activeRestoreLease(),
      { limit: null },
    );
    const target = readiness.backups.find((row) => row.name === name);
    if (!target) return false;

    const hasRecordedArchive =
      target.encryption.status === "RECORDED" || target.offsite.status === "RECORDED";
    const hasUnverifiedArchive =
      !hasRecordedArchive &&
      (target.encryption.status === "UNVERIFIED" || target.offsite.status === "UNVERIFIED");
    const hasGpgOnDisk = await stat(path.join(directory, `${name}.gpg`)).then(
      (s) => s.isFile(),
      () => false,
    );

    if (
      target.attempt?.status === "STARTED" &&
      !target.sqlAvailable &&
      !hasRecordedArchive &&
      !hasUnverifiedArchive &&
      Date.now() - Date.parse(target.attempt.startedAt) <= STALE_STARTED_ATTEMPT_MS
    ) {
      throw new BackupDeleteGuardError(
        "PRECONDITION_FAILED",
        appErrorMessage({
          what: "لا يمكن حذف محاولة نسخ قيد التشغيل",
          why: "بدأت هذه المحاولة مؤخراً وقد تكون عملية النسخ جارية الآن.",
          doThis: "انتظر انتهاء النسخ الحالي قبل تنظيف السجل.",
        }),
      );
    }

    if (hasRecordedArchive || hasUnverifiedArchive || hasGpgOnDisk) {
      if (!options?.isOwner) {
        throw new BackupDeleteGuardError(
          "FORBIDDEN",
          appErrorMessage({
            what: "حذف الأرشيف المشفر متاح لمالك النظام فقط",
            why: "الأرشيف المشفر يمثل نسخة استرداد محمية؛ للمدير إخلاء ملف SQL النصي فقط.",
            doThis: "استخدم خيار إخلاء ملف SQL النصي لتفريغ المساحة أو اطلب التنفيذ من مالك النظام.",
          }),
        );
      }
      if (!options.passwordVerified) {
        throw new BackupDeleteGuardError(
          "UNAUTHORIZED",
          appErrorMessage({
            what: "يلزم تأكيد كلمة مرور المالك لحذف أرشيف مشفر",
            why: "حماية نقاط الاسترداد المشفرة تتطلب إعادة التحقق من هوية المالك.",
            doThis: "أكد العملية عبر نافذة كلمة مرور المالك لإرسال النسخة إلى سلة التقاعد (72 ساعة).",
          }),
        );
      }
      if (options.confirmVerified === false) {
        throw new BackupDeleteGuardError(
          "BAD_REQUEST",
          appErrorMessage({
            what: "يلزم تأكيد اسم قاعدة البيانات لتقاعد الأرشيف المشفر",
            why: "لم يرفق رمز تأكيد مطابق لاسم قاعدة البيانات مع طلب تقاعد النسخة المشفرة.",
            doThis: "اكتب اسم قاعدة البيانات بدقة في نافذة التأكيد ثم أعد المحاولة.",
          }),
        );
      }
      const targetDb = parseBackupDatabaseName(name);
      const verifiedRows = readiness.backups.filter(
        (row) =>
          (targetDb === null || parseBackupDatabaseName(row.name) === targetDb) &&
          (row.encryption.status === "RECORDED" || row.offsite.status === "RECORDED"),
      );
      const encryptedRows = readiness.backups.filter(
        (row) =>
          (targetDb === null || parseBackupDatabaseName(row.name) === targetDb) &&
          (row.encryption.status === "RECORDED" ||
            row.offsite.status === "RECORDED" ||
            row.encryption.status === "UNVERIFIED" ||
            row.offsite.status === "UNVERIFIED"),
      );
      if (hasRecordedArchive) {
        if (verifiedRows.length <= MIN_PROTECTED_ENCRYPTED_BACKUPS) {
          throw new BackupDeleteGuardError(
            "PRECONDITION_FAILED",
            appErrorMessage({
              what: "رفض حذف الأرشيف المشفر لحماية الحد الأدنى للاسترداد",
              why: `يوجد الآن ${verifiedRows.length} أرشيفات مشفرة موثقة فقط، والحد الأدنى المحمي هو ${MIN_PROTECTED_ENCRYPTED_BACKUPS}.`,
              doThis: "أنشئ نسخا احتياطية مشفرة جديدة قبل تقاعد النسخ الأقدم.",
            }),
          );
        }
        if (verifiedRows.slice(0, MIN_PROTECTED_ENCRYPTED_BACKUPS).some((row) => row.name === name)) {
          throw new BackupDeleteGuardError(
            "PRECONDITION_FAILED",
            appErrorMessage({
              what: "هذه النسخة محمية ضمن أحدث نقاط الاسترداد",
              why: `يحظر النظام حذف أحدث ${MIN_PROTECTED_ENCRYPTED_BACKUPS} أرشيفات مشفرة موثقة لحماية أحدث البيانات.`,
              doThis: "يمكنك إخلاء ملف SQL النصي لتوفير المساحة مع بقاء الأرشيف المشفر قيد الحماية.",
            }),
          );
        }
      } else {
        if (encryptedRows.length <= MIN_PROTECTED_ENCRYPTED_BACKUPS) {
          throw new BackupDeleteGuardError(
            "PRECONDITION_FAILED",
            appErrorMessage({
              what: "رفض حذف الأرشيف المشفر لحماية الحد الأدنى للاسترداد",
              why: `إجمالي الأرشيفات المشفرة المتوفرة هو ${encryptedRows.length} فقط، والحد الأدنى المحمي هو ${MIN_PROTECTED_ENCRYPTED_BACKUPS}.`,
              doThis: "أنشئ نسخا احتياطية مشفرة جديدة قبل تقاعد هذا الأرشيف.",
            }),
          );
        }
        if (
          verifiedRows.length < MIN_PROTECTED_ENCRYPTED_BACKUPS &&
          encryptedRows.slice(0, MIN_PROTECTED_ENCRYPTED_BACKUPS).some((row) => row.name === name)
        ) {
          throw new BackupDeleteGuardError(
            "PRECONDITION_FAILED",
            appErrorMessage({
              what: "هذه النسخة محمية ضمن أحدث نقاط الاسترداد",
              why: `يحظر النظام حذف أحدث ${MIN_PROTECTED_ENCRYPTED_BACKUPS} أرشيفات مشفرة لحماية استمرارية الاسترداد.`,
              doThis: "أنشئ نسخا مشفرة موثقة أحدث قبل تقاعد هذا الأرشيف.",
            }),
          );
        }
      }
    }

    if (hasRecordedArchive || hasUnverifiedArchive || hasGpgOnDisk) {
      const retiringDir = path.join(directory, ".retiring");
      await mkdir(retiringDir, { recursive: true, mode: 0o700 });
      const now = Date.now();
      const markerPath = path.join(retiringDir, `${name}.retired.json`);
      const tmpMarker = `${markerPath}.${randomUUID()}.tmp`;
      const payload = {
        version: 1,
        file: name,
        reason: "OWNER_RETIRE",
        actorId: options?.actorId ?? null,
        retiredAt: new Date(now).toISOString(),
        expiresAt: new Date(now + OWNER_RETIRE_TTL_MS).toISOString(),
      };
      try {
        await writeFile(tmpMarker, JSON.stringify(payload, null, 2) + "\n", { flag: "wx", mode: 0o600 });
        await rename(tmpMarker, markerPath);
      } finally {
        await unlink(tmpMarker).catch(() => {});
      }
      await unlink(path.join(directory, name)).catch(() => {});
      for (const suffix of [".gpg.manifest.json", ".gpg", ".attempt.json"]) {
        await rename(path.join(directory, `${name}${suffix}`), path.join(retiringDir, `${name}${suffix}`)).catch((err) => {
          if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
        });
      }
      return true;
    }

    // Plain unencrypted SQL or orphan FAILED / stale STARTED attempt: clean removal
    const reportDir = path.join(directory, "restore-reports");
    for (const targetFile of [
      path.join(directory, name),
      path.join(directory, `${name}.attempt.json`),
      path.join(reportDir, `${name}.restore.json`),
      path.join(reportDir, `${name}.drill.json`),
    ]) {
      await unlink(targetFile).catch((err) => {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      });
    }
    return true;
  } finally {
    await release();
  }
}

function getRestoreDrillUiBlockReason(): string | null {
  if (process.env.NODE_ENV === "production") {
    return "يُنفذ تمرين الاستعادة المعزول في الإنتاج تلقائياً عبر خدمة التحقق الخلفية المعزولة دون المساس بقاعدة العمل.";
  }
  return getLocalRestoreBlockReason();
}

export async function backupReadiness() {
  const prefix = await backupFilePrefix();
  return {
    ...(await inspectBackupReadiness(backupsDir(), process.env.BACKUP_OFFSITE_DIR?.trim(), prefix, await activeRestoreLease())),
    encryptedRestoreBlockReason: getEncryptedRestoreBlockReason(),
    restoreDrillBlockReason: getRestoreDrillUiBlockReason(),
  };
}

function requestLocalBackupBroker(socketPath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({ action: "backup-now" });
    const req = httpRequest(
      {
        socketPath,
        path: "/v1/backup-now",
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(body),
        },
      },
      (res) => {
        res.setEncoding("utf8");
        let raw = "";
        res.on("data", (chunk) => {
          raw += chunk;
          if (raw.length > 64 * 1024) req.destroy(new Error("BACKUP_BROKER_RESPONSE_TOO_LARGE"));
        });
        res.on("error", reject);
        res.on("end", () => {
          let parsed: { ok?: boolean; name?: string; error?: string } | null = null;
          try {
            parsed = JSON.parse(raw) as { ok?: boolean; name?: string; error?: string };
          } catch {
            parsed = null;
          }
          if (res.statusCode !== 200 || !parsed?.ok || !parsed.name) {
            reject(
              new Error(
                parsed?.error || "تعذر إتمام النسخة عبر وسيط النسخ المحلي المعزول. راجع حالة خدمة alroya-backup-broker.",
              ),
            );
            return;
          }
          resolve(`ERP_BACKUP_RESULT: ${parsed.name}\n`);
        });
      },
    );
    req.on("error", () =>
      reject(
        new Error("وسيط النسخ المحلي المعزول غير متاح حالياً (/run/alroya-backup/broker.sock). تحقق من خدمة alroya-backup-broker."),
      ),
    );
    req.setTimeout(15 * 60 * 1000, () => req.destroy(new Error("انتهت مهلة انتظار وسيط النسخ المحلي.")));
    req.end(body);
  });
}

/** يعود إلى إيصال العملية نفسها حتى عند تزامن النسخ المجدول واليدوي. */
export async function runBackup(): Promise<BackupFile> {
  const brokerSocket = process.env.ALROYA_BACKUP_BROKER_SOCKET?.trim();
  const stdout = brokerSocket
    ? await requestLocalBackupBroker(brokerSocket)
    : (
        await execFileP(process.execPath, [path.join(scriptsDir(), "backup.mjs"), "--print-receipt"], {
          env: { ...process.env, BACKUP_TARGET_URL: process.env.DATABASE_URL },
          encoding: "utf8",
          maxBuffer: 1024 * 1024 * 64,
        })
      ).stdout;
  const name = /^ERP_BACKUP_RESULT: ([A-Za-z0-9_.$-]+\.sql)\r?$/m.exec(stdout)?.[1];
  const prefix = await backupFilePrefix();
  const dir = backupsDir();
  const validName = Boolean(name && isBackupSqlName(name) && matchesBackupPrefix(name, prefix));
  const attempt = validName && name ? await readBackupAttempt(dir, name) : null;
  if (!validName || !name || attempt?.status !== "COMPLETED") {
    throw new Error("تعذّر إثبات ملف النسخة التي طلبتها. راجع سجل النسخ قبل إعادة المحاولة.");
  }
  const abs = await resolveBackupFile(name);
  if (abs) {
    const file = await lstat(abs);
    if (!file.isFile() || file.size < 512) {
      throw new Error("ملف النسخة المطلوبة ناقص. راجع سجل النسخ قبل إعادة المحاولة.");
    }
    return { name, sizeKb: Math.round(file.size / 1024), createdAt: attempt.startedAt };
  }
  const recorded = await resolveRecordedArchive(dir, process.env.BACKUP_OFFSITE_DIR?.trim(), `${name}.gpg`);
  if (!recorded || recorded.manifest.source.size < 512) {
    throw new Error("تعذّر إثبات ملف النسخة التي طلبتها. راجع سجل النسخ قبل إعادة المحاولة.");
  }
  return { name, sizeKb: Math.round(recorded.manifest.source.size / 1024), createdAt: attempt.startedAt };
}

export function getOnlineMaintenanceBlockReason(): string | null {
  if (process.env.NODE_ENV === "production") {
    return "الاستعادة والتصفير عبر الويب معطّلان في الإنتاج. نفّذ الصيانة من الخادم بعد إيقاف عمال الويب.";
  }
  return null;
}

export function isEncryptedRestoreFile(name: string): boolean {
  return /\.sql\.gpg$/i.test(name);
}

const localRestoreTargetMessage = "استعادة النسخة المشفّرة تتطلب قاعدة MySQL محلية.";
const missingBackupKeyMessage = "اضبط عبارة GPG للنسخ الاحتياطية على الخادم المحلي أولاً.";

function getLocalRestoreBlockReason(): string | null {
  const onlineBlock = getOnlineMaintenanceBlockReason();
  if (onlineBlock) return onlineBlock;
  try {
    const target = new URL(process.env.DATABASE_URL ?? "");
    if (target.protocol !== "mysql:" || !["127.0.0.1", "localhost", "[::1]"].includes(target.hostname)) {
      return localRestoreTargetMessage;
    }
  } catch {
    return localRestoreTargetMessage;
  }
  return null;
}

export function getEncryptedRestoreBlockReason(): string | null {
  return getLocalRestoreBlockReason() ?? (process.env.BACKUP_GPG_PASSPHRASE ? null : missingBackupKeyMessage);
}

function assertEncryptedRestoreReady() {
  const reason = getEncryptedRestoreBlockReason();
  if (reason) throw new RestoreUploadValidationError(reason);
}

export async function resolveStoredRestoreFile(name: string): Promise<string | null> {
  if (!isEncryptedRestoreFile(name)) return resolveBackupFile(name);
  assertOnlineMaintenanceAllowed();
  assertEncryptedRestoreReady();
  return (await resolveRecordedArchive(backupsDir(), process.env.BACKUP_OFFSITE_DIR?.trim(), name))?.file ?? null;
}

export async function startRestoreDrill(name: string) {
  const reason = getLocalRestoreBlockReason();
  if (reason) throw new OnlineMaintenanceBlockedError(reason);
  const directory = backupsDir();
  const archive = isBackupSqlName(name)
    ? await resolveRecordedArchive(directory, process.env.BACKUP_OFFSITE_DIR?.trim(), `${name}.gpg`)
    : null;
  if (!archive) throw new RestoreUploadValidationError("اختر نسخة مشفّرة موثّقة من سجل النسخ.");

  const releaseLock = await acquireRestoreLock();
  let scratch: string | undefined;
  try {
    const lease = await activeRestoreLease();
    if (!lease) throw Error("تعذّر إثبات قفل التمرين.");
    const scratchDirectory = await mkdtemp(path.join(tmpdir(), "erp-restore-drill-"));
    scratch = scratchDirectory;
    const evidence = path.join(scratchDirectory, "evidence");
    const attempt: RestoreDrillAttempt = {
      version: 1, file: name, source: { size: archive.manifest.size, sha256: archive.manifest.sha256 },
      lease, startedAt: new Date().toISOString(), finishedAt: null, result: null,
    };
    await writeRestoreDrillAttempt(directory, attempt);
    const context = process.env.BACKUP_DRILL_DOCKER_CONTEXT?.trim() || (process.platform === "win32" ? "desktop-linux" : "default");
    const args = [path.join(scriptsDir(), "isolated-local-restore.mjs"), "--screen-exercise",
      "--encrypted", archive.file, "--context", context, "--evidence", evidence];
    const mirror = process.env.BACKUP_ATTACHMENT_MIRROR_DIR?.trim();
    if (mirror) args.push("--attachment-mirror", mirror);
    const env: NodeJS.ProcessEnv = {};
    for (const key of ["PATH", "PATHEXT", "SystemRoot", "WINDIR", "COMSPEC", "ProgramFiles", "USERPROFILE",
      "HOME", "APPDATA", "LOCALAPPDATA", "TEMP", "TMP", "TMPDIR", "DOCKER_CONFIG", "BACKUP_GPG_PASSPHRASE",
      "INTEGRATIONS_ENCRYPTION_KEY", "INTEGRATIONS_ENCRYPTION_KEYRING"]) {
      if (process.env[key] !== undefined) env[key] = process.env[key];
    }
    const work = async () => {
      let workerSucceeded = true;
      try {
        await execFileP(process.execPath, args, { env, encoding: "utf8", maxBuffer: 64 * 1024, windowsHide: true });
      } catch {
        workerSucceeded = false; // A blocked attempt can still produce valid evidence.
      }
      const reportFile = path.join(evidence, "report.json");
      let report: unknown;
      try {
        const metadata = await lstat(reportFile);
        if (metadata.isFile() && metadata.size <= 64 * 1024) report = JSON.parse(await readFile(reportFile, "utf8"));
      } catch { /* Missing or invalid worker report. */ }
      await writeRestoreDrillAttempt(directory, {
        ...attempt, finishedAt: new Date().toISOString(),
        result: summarizeRestoreDrill(report, archive.manifest, workerSucceeded),
      });
    };
    void work().finally(async () => {
      for (const file of ["report.json", "exercise-target", "exercise-target.next"]) {
        await unlink(path.join(evidence, file)).catch(() => {});
      }
      await rmdir(evidence).catch(() => {});
      await rmdir(scratchDirectory).catch(() => {});
      await releaseLock();
    }).catch(() => console.error("Failed to record isolated restore exercise"));
    return { ok: true as const, name };
  } catch (error) {
    if (scratch) await rmdir(scratch).catch(() => {});
    await releaseLock();
    throw error;
  }
}

export class OnlineMaintenanceBlockedError extends Error {}

function assertOnlineMaintenanceAllowed() {
  const reason = getOnlineMaintenanceBlockReason();
  if (reason) throw new OnlineMaintenanceBlockedError(reason);
}

/**
 * ⛔ مُعطَّلتان بِالكامِل في وَضع تَعدّد الشركات (`isMultiTenantModeActive()`) — يُتحقَّق مِن
 * هذا عِند حدود التصريح والاستقبال، ويُعاد فحصه قبل تشغيل السكربت.
 *
 * السَبب: `restore.mjs`/`reset.mjs` يُنفّذان عَبر `docker exec ... mysql -uroot` (صَلاحية
 * كامِلة عَلى كُل قَواعِد الخادِم، لا مُقيَّدة بِقاعِدة الشَركة) واستِعادة `restoreUpload`
 * تَحديداً تُنفّذ SQL خام يَحمِل عِبارات `CREATE DATABASE`/`USE` **مِن داخِل الملَفّ نَفسه** لا
 * مِن رابِط الاتّصال المُتوقَّع — أَي مَلَفّ (مَرفوع أَو حَتى نُسخة شَركة أُخرى مَحفوظة سَلَفاً)
 * يُمكِن أَن يَكتُب فِعلياً في قاعِدة شَركة أُخرى عَلى نَفس خادِم MySQL المُشترَك. تَطويق هذا
 * بِفحص اسم مَلَفّ فَقط غَير كافٍ (لا يَضمَن مُحتوى المَلَفّ)، وإصلاحه الحَقيقي (تَبديل
 * المُستخدَم الجَذري بِمُستخدَم الشَركة الأَقلّ امتيازاً عَبر كامِل السِلسِلة، بِما فيها
 * إعادة البَذرة الفَرعية داخِل reset.mjs --seed) خارِج نِطاق هذه المَرحلة — قَرار مَعماري
 * واعٍ لا نَقص مُؤجَّل: عَمَليات إعادة الكِتابة الكامِلة لِقاعِدة بَيانات لا تُناسِب الخِدمة
 * الذاتية في نِظام مُتعدِّد المُستأجِرين أَصلاً؛ تَبقى مُتاحة عَبر أَدوات المُشغِّل المُباشِرة
 * (`pnpm db:backup:all-companies` + استِعادة يَدوية مَوجَّهة لِقاعِدة الشَركة تَحديداً).
 */
export async function runRestore(absFile: string, { requireArchiveManifest = true } = {}): Promise<void> {
  assertOnlineMaintenanceAllowed();
  let sqlFile = absFile;
  const encrypted = isEncryptedRestoreFile(absFile);
  if (encrypted) {
    assertEncryptedRestoreReady();
    sqlFile = path.join(await mkdtemp(path.join(tmpdir(), "erp-restore-decrypted-")), "decrypted.sql");
  }
  try {
    if (encrypted) {
      const args = [path.join(scriptsDir(), "decrypt-restore-archive.mjs"), absFile, sqlFile];
      if (requireArchiveManifest) args.push("--require-manifest");
      try {
        await execFileP(process.execPath, args, { encoding: "utf8", maxBuffer: 64 * 1024 });
      } catch (error) {
        const code = (error as { stderr?: string }).stderr?.trim();
        if (code === "BACKUP_RESTORE_SQL_TOO_LARGE") {
          throw new RestoreUploadValidationError("الملف بعد فك التشفير يتجاوز الحدّ المسموح (2 غ.ب).", 413);
        }
        if (code === "BACKUP_MANIFEST_INVALID" || code === "DECRYPTED_SQL_FINGERPRINT_MISMATCH" || code === "BACKUP_ARCHIVE_CHANGED") {
          throw new RestoreUploadValidationError("تعذّر مطابقة النسخة المشفّرة مع بيانها.");
        }
        throw new RestoreUploadValidationError("تعذّر تجهيز النسخة المشفّرة. تحقق من الملف وعبارة GPG على الخادم المحلي.");
      }
      assertEncryptedRestoreReady();
    }
    await execFileP(process.execPath, [path.join(scriptsDir(), "restore.mjs"), sqlFile, "--confirm", "RESTORE"], {
      env: { ...process.env, MAINTENANCE_LOCK_HELD_BY_PARENT: "1" },
      maxBuffer: 1024 * 1024 * 16,
    });
  } finally {
    if (encrypted) await cleanupTmp(sqlFile);
  }
}

/** تصفير «نظام فارغ» (reset.mjs يأخذ نسخة أمان أولاً). ⛔ راجع تحذير runRestore أعلاه — نفس القيد. */
export async function runReset(seed: boolean): Promise<void> {
  assertOnlineMaintenanceAllowed();
  const args = [path.join(scriptsDir(), "reset.mjs"), "--confirm", "RESET"];
  if (seed) args.push("--seed");
  await execFileP(process.execPath, args, {
    env: { ...process.env, MAINTENANCE_LOCK_HELD_BY_PARENT: "1" },
    maxBuffer: 1024 * 1024 * 64,
  });
}

export const MAX_RESTORE_UPLOAD_BYTES = 200 * 1024 * 1024;
const MIN_SQL_RESTORE_BYTES = 512;
const RESTORE_TICKET_ISSUER = "business-management-system";
const RESTORE_TICKET_AUDIENCE = "restore-upload";
const RESTORE_LOCK_STALE_MS = 5 * 60 * 1000;
const RESTORE_LOCK_HEARTBEAT_MS = 60 * 1000;

export function restoreLockDir(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.ERP_MAINTENANCE_LOCK_DIR?.trim();
  return configured ? path.resolve(configured) : path.resolve(process.cwd(), ".runtime/locks");
}

/** Remove only old, exact restore artifacts left by a killed worker. */
export async function sweepStaleRestoreArtifacts(now = Date.now()): Promise<number> {
  const base = tmpdir();
  const entries = await readdir(base).catch(() => [] as string[]);
  const currentUid = typeof process.getuid === "function" ? process.getuid() : null;
  let removed = 0;
  for (const name of entries) {
    const isUploadDir = /^erp-restore-(?:upload|decrypted)-[A-Za-z0-9_-]+$/.test(name);
    const isUsedMarker = /^erp-restore-ticket-[0-9a-f-]{36}\.used$/i.test(name);
    if (!isUploadDir && !isUsedMarker) continue;
    const target = path.join(base, name);
    if (path.dirname(target) !== path.resolve(base)) continue;
    const info = await lstat(target).catch(() => null);
    if (!info || info.isSymbolicLink() || now - info.mtimeMs < 24 * 60 * 60 * 1000) continue;
    if (currentUid !== null && info.uid !== currentUid) continue;
    if (isUploadDir && !info.isDirectory()) continue;
    if (isUsedMarker && !info.isFile()) continue;
    try {
      await rm(target, { recursive: isUploadDir, force: true });
      removed += 1;
    } catch {
      /* skip single entry failure so remaining legitimate artifacts still get cleaned */
    }
  }
  return removed;
}

export function restoreLockPath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(
    restoreLockDir(env),
    `erp-restore-${createHash("sha256").update(process.cwd()).digest("hex").slice(0, 12)}.lock`,
  );
}

async function activeRestoreLease(): Promise<string | undefined> {
  const lockPath = restoreLockPath();
  const info = await lstat(lockPath).catch(() => null);
  const currentUid = typeof process.getuid === "function" ? process.getuid() : null;
  if (
    !info ||
    info.isSymbolicLink() ||
    !info.isFile() ||
    info.size > 1024 ||
    (currentUid !== null && info.uid !== currentUid) ||
    Date.now() - info.mtimeMs > RESTORE_LOCK_STALE_MS
  ) {
    return undefined;
  }
  return (await readFile(lockPath, "utf8").catch(() => "")).split("\n", 1)[0] || undefined;
}

export class RestoreUploadValidationError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 413 = 400,
  ) {
    super(message);
    this.name = "RestoreUploadValidationError";
  }
}

const RESTORE_TICKET_SECRET_ERR = "JWT_SECRET is required for restore upload tickets";

function restoreTicketRawSecret(): string {
  const secret = process.env.JWT_SECRET;
  if (!secret || secret.length < 32) throw new Error(RESTORE_TICKET_SECRET_ERR);
  return secret;
}

export function normalizeRestoreFileName(fileName: string): string {
  const name = fileName.trim();
  if (
    name.length < 5 ||
    name.length > 128 ||
    name !== path.basename(name) ||
    name.includes("..") ||
    !/^[A-Za-z0-9._-]+\.sql(?:\.gpg)?$/i.test(name)
  ) {
    throw new RestoreUploadValidationError("اسم الملف غير صالح. اختر ملف .sql أو .sql.gpg باسم بسيط.");
  }
  return name;
}

export type RestoreUploadTicket = {
  ticketId?: string;
  userId: number;
  sessionId: number;
  dbName: string;
  fileName: string;
  fileSize: number;
};

/** تذكرة قصيرة العمر: تفصل إعادة التحقّق الصغيرة عن دفق الملف الكبير. */
export async function issueRestoreUploadTicket(input: RestoreUploadTicket): Promise<string> {
  const fileName = normalizeRestoreFileName(input.fileName);
  const encrypted = isEncryptedRestoreFile(fileName);
  if (encrypted) assertEncryptedRestoreReady();
  if (!Number.isSafeInteger(input.fileSize) || input.fileSize < (encrypted ? 1 : MIN_SQL_RESTORE_BYTES)) {
    throw new RestoreUploadValidationError("الملف صغير أو تالف.");
  }
  if (input.fileSize > MAX_RESTORE_UPLOAD_BYTES) {
    throw new RestoreUploadValidationError("الملف أكبر من الحدّ المسموح (200 م.ب).", 413);
  }
  const rawSecret = restoreTicketRawSecret();
  return new SignJWT({
    purpose: RESTORE_TICKET_AUDIENCE,
    uid: input.userId,
    sid: input.sessionId,
    db: input.dbName,
    name: fileName,
    size: input.fileSize,
  })
    .setProtectedHeader({ alg: "HS256", typ: "JWT", kid: jwtDomainKid("maintenance_restore") })
    .setIssuer(RESTORE_TICKET_ISSUER)
    .setAudience(RESTORE_TICKET_AUDIENCE)
    .setJti(randomUUID())
    .setIssuedAt()
    .setExpirationTime("2m")
    .sign(deriveDomainJwtKey(rawSecret, "maintenance_restore"));
}

export async function verifyRestoreUploadTicket(token: string): Promise<RestoreUploadTicket | null> {
  try {
    restoreTicketRawSecret();
    const { payload } = await verifyDomainJwt(
      token,
      "maintenance_restore",
      {
        algorithms: ["HS256"],
        issuer: RESTORE_TICKET_ISSUER,
        audience: RESTORE_TICKET_AUDIENCE,
        clockTolerance: 5,
      },
      RESTORE_TICKET_SECRET_ERR,
    );
    if (payload.purpose !== RESTORE_TICKET_AUDIENCE) return null;
    const ticketId = typeof payload.jti === "string" && /^[0-9a-f-]{36}$/i.test(payload.jti)
      ? payload.jti
      : "";
    const userId = Number(payload.uid);
    const rawSid = payload.sid;
    const sessionId = Number(rawSid);
    const dbName = typeof payload.db === "string" ? payload.db : "";
    const fileName = typeof payload.name === "string" ? normalizeRestoreFileName(payload.name) : "";
    const fileSize = Number(payload.size);
    if (!ticketId || !Number.isInteger(userId) || userId <= 0) return null;
    if (!Number.isInteger(sessionId) || sessionId <= 0) return null;
    if (!dbName || !fileName || !Number.isSafeInteger(fileSize)) return null;
    if (fileSize < (isEncryptedRestoreFile(fileName) ? 1 : MIN_SQL_RESTORE_BYTES) || fileSize > MAX_RESTORE_UPLOAD_BYTES) return null;
    return { ticketId, userId, sessionId, dbName, fileName, fileSize };
  } catch {
    return null;
  }
}

/** استهلاك ذري للتذكرة بين عمال PM2؛ إعادة تشغيل نفس التذكرة تُرفض. */
export async function consumeRestoreUploadTicket(ticketId: string): Promise<boolean> {
  if (!/^[0-9a-f-]{36}$/i.test(ticketId)) return false;
  const marker = path.join(tmpdir(), `erp-restore-ticket-${ticketId}.used`);
  try {
    const handle = await open(marker, "wx", 0o600);
    await handle.writeFile(new Date().toISOString());
    await handle.close();
    const timer = setTimeout(() => void unlink(marker).catch(() => {}), 10 * 60 * 1000);
    timer.unref();
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  }
}

/**
 * يحفظ SQL كدفق في ملف حصري خارج webroot. لا Base64 ولا تجميع في الذاكرة؛ الحارس
 * يعدّ البايتات أثناء الكتابة ويحذف أي ملف ناقص/زائد/غير صالح.
 */
export async function quarantineUploadStream(input: Readable, expectedBytes: number, encrypted = false): Promise<string> {
  if (!Number.isSafeInteger(expectedBytes) || expectedBytes < (encrypted ? 1 : MIN_SQL_RESTORE_BYTES)) {
    throw new RestoreUploadValidationError("الملف صغير أو تالف.");
  }
  if (expectedBytes > MAX_RESTORE_UPLOAD_BYTES) {
    throw new RestoreUploadValidationError("الملف أكبر من الحدّ المسموح (200 م.ب).", 413);
  }

  const dir = await mkdtemp(path.join(tmpdir(), "erp-restore-upload-"));
  const tmp = path.join(dir, encrypted ? "upload.sql.gpg" : "upload.sql");
  const handle = await open(tmp, "wx", 0o600);
  let bytes = 0;
  let head = Buffer.alloc(0);

  try {
    for await (const rawChunk of input) {
      const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
      bytes += chunk.length;
      if (bytes > MAX_RESTORE_UPLOAD_BYTES || bytes > expectedBytes) {
        throw new RestoreUploadValidationError("تجاوز دفق الملف الحجم المصرّح به.", 413);
      }
      if (!encrypted && head.length < 4096) {
        head = Buffer.concat([head, chunk.subarray(0, 4096 - head.length)]);
      }
      let offset = 0;
      while (offset < chunk.length) {
        const { bytesWritten } = await handle.write(chunk, offset, chunk.length - offset);
        if (bytesWritten <= 0) throw new Error("تعذّرت كتابة دفق الاستعادة كاملاً.");
        offset += bytesWritten;
      }
    }
    await handle.sync();
    await handle.close();
    if (bytes !== expectedBytes) {
      throw new RestoreUploadValidationError("حجم الملف المستلم لا يطابق الحجم المصرّح به.");
    }
    if (!encrypted && !/ALROYA_DB_NEUTRAL_BACKUP|MySQL dump|CREATE TABLE|INSERT INTO|CREATE DATABASE/i.test(head.toString("utf8"))) {
      throw new RestoreUploadValidationError("الملف لا يبدو ناتج mysqldump صالحاً (.sql).");
    }
    return tmp;
  } catch (error) {
    await handle.close().catch(() => {});
    await cleanupTmp(tmp);
    throw error;
  }
}

/** قفل ذري مشترك بين عمال PM2؛ يمنع استعادتي قاعدة متزامنتين. */
export async function acquireRestoreLock(): Promise<() => Promise<void>> {
  const lockDir = restoreLockDir();
  await mkdir(lockDir, { recursive: true, mode: 0o700 });
  const dirInfo = await lstat(lockDir);
  if (!dirInfo.isDirectory() || dirInfo.isSymbolicLink()) {
    throw new RestoreUploadValidationError("مجلد قفل الصيانة غير آمن.");
  }
  if (typeof process.getuid === "function" && dirInfo.uid !== process.getuid()) {
    throw new RestoreUploadValidationError("مجلد قفل الصيانة غير مملوك للعملية الحالية.");
  }
  if (process.platform !== "win32" && (dirInfo.mode & 0o777) !== 0o700) {
    await chmod(lockDir, 0o700);
  }
  const lockPath = restoreLockPath();
  const owner = `${process.pid}:${randomUUID()}`;
  const acquire = async () => {
    try {
      return await open(lockPath, "wx", 0o600);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const lockStat = await lstat(lockPath).catch(() => null);
      if (lockStat && Date.now() - lockStat.mtimeMs > RESTORE_LOCK_STALE_MS) {
        console.error(`Stale restore lock requires operator review: ${lockPath}`);
        // لا نحذف قفلاً stale من داخل طلب ويب: unlink+open بلا CAS يسمح لطلبين متزامنين
        // بحذف قفل بعضهما. موت العملية حالة نادرة ويُعالجها المشغّل بإزالة الملف بعد التحقق
        // من عدم وجود restore، بينما السلامة هنا تفشل مغلقة دائماً.
        throw new RestoreUploadValidationError(
          "يوجد قفل استعادة قديم. تحقّق تشغيلياً من عدم وجود عملية restore ثم أزل ملف القفل يدوياً.",
        );
      }
      throw new RestoreUploadValidationError("توجد عملية استعادة أخرى قيد التنفيذ حالياً.");
    }
  };
  const handle = await acquire();
  await handle.writeFile(`${owner}\n${new Date().toISOString()}\n`);
  await handle.close();
  // نبضة تجعل كشف القفل اليتيم مرتبطاً بحيوية العملية، لا بمدة الاستعادة. لذلك حتى dump
  // بطيء يتجاوز ساعات لا يُحذف قفله، بينما قفل عملية ماتت يُسترد بعد دقائق قليلة.
  const heartbeat = setInterval(() => {
    const now = new Date();
    void utimes(lockPath, now, now).catch(() => {});
  }, RESTORE_LOCK_HEARTBEAT_MS);
  heartbeat.unref();
  const releaseRestore = async () => {
    clearInterval(heartbeat);
    // إن استعاد عامل آخر قفلاً قديماً فلا يحق للمالك القديم حذف القفل الجديد عند انتهائه.
    const currentOwner = (await readFile(lockPath, "utf8").catch(() => "")).split("\n", 1)[0];
    if (currentOwner !== owner) return;
    await unlink(lockPath).catch(() => {});
  };
  // حاجز تزامن مع `.retention.lock` يمنع أي تدوير أو حذف جارٍ من إزالة ملف الاستعادة بعد التحقق منه.
  const bDir = backupsDir();
  if ((await lstat(bDir).catch(() => null))?.isDirectory()) {
    const releaseRetention = await acquireBackupRetentionLock(bDir);
    if (!releaseRetention) {
      await releaseRestore();
      throw new RestoreUploadValidationError("توجد عملية تدوير أو حذف نسخ جارية حالياً؛ انتظر لحظات ثم أعد المحاولة.");
    }
    await releaseRetention();
  }
  return releaseRestore;
}

export async function cleanupTmp(p: string): Promise<void> {
  const directory = path.dirname(p);
  const name = path.basename(p);
  const parent = path.basename(directory);
  const upload = parent.startsWith("erp-restore-upload-") && (name === "upload.sql" || name === "upload.sql.gpg");
  const decrypted = parent.startsWith("erp-restore-decrypted-") && name === "decrypted.sql";
  if (path.dirname(directory) !== path.resolve(tmpdir()) || (!upload && !decrypted)) return;
  await unlink(p).catch(error => {
    if (decrypted && error.code !== "ENOENT") console.error("Decrypted restore temporary file requires cleanup");
  });
  await rmdir(directory).catch(() => {});
}
