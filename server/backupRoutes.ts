// مسار تنزيل النسخ الاحتياطية إلى جهاز المدير (GET stream). محمي: مدير فقط + مسار آمن داخل backups.
//   GET /api/backups/download?name=<file.sql>
import { Router, type Request, type Response } from "express";
import compression from "compression";
import path from "node:path";
import { authenticateExpressRequest } from "./auth/expressAuth";
import {
  acquireRestoreLock,
  backupsDir,
  cleanupTmp,
  consumeRestoreUploadTicket,
  currentDbName,
  getEncryptedRestoreBlockReason,
  getOnlineMaintenanceBlockReason,
  isEncryptedRestoreFile,
  OnlineMaintenanceBlockedError,
  quarantineUploadStream,
  resolveBackupFile,
  RestoreUploadValidationError,
  runRestore,
  verifyRestoreUploadTicket,
} from "./services/maintenanceService";
import { logAudit } from "./services/auditService";
import { logger } from "./logger";
import { BackupDownloadError, getBackupDownload } from "./services/backupDownloadService";

export function backupRouter(): Router {
  // يجب أن يطابق canonical Nginx location حرفياً؛ Router الافتراضي غير حساس للحالة
  // فيجعل RESTORE-UPLOAD يتجاوز حد restore ثم يصل هنا.
  const r = Router({ caseSensitive: true, strict: true });

  r.use(compression({
    level: 1,
    // application/sql is omitted by the default compression MIME filter.
    // Keep byte ranges uncompressed so offsets refer to the stored SQL file.
    filter: (req, res) => !req.headers.range && res.getHeader("Content-Type") === "application/sql",
  }));

  r.get("/download", async (req: Request, res: Response) => {
    const auth = await authenticateExpressRequest(req);
    if (!auth.ok) {
      return res
        .status(403)
        .json({ error: auth.status === 401 ? "تنزيل النسخ متاح للمدير فقط." : auth.error });
    }
    const user = auth.user;
    const name = String(req.query.name ?? "");
    if (user.role !== "admin" && !user.isOwner) {
      await logAudit(
        { user, req },
        {
          action: "system.backup.download",
          entityType: "system",
          entityId: path.basename(name).slice(0, 50) || null,
          outcome: "FAILURE",
          error: { code: "FORBIDDEN", messageAr: "تنزيل النسخ متاح للمدير فقط." },
          newValue: { reason: "forbidden_role" },
        },
      );
      return res.status(403).json({ error: "تنزيل النسخ متاح للمدير فقط." });
    }
    try {
      const downloadId = String(req.query.downloadId ?? "");
      const abs = downloadId ? undefined : await resolveBackupFile(name);
      if (!downloadId && !abs) {
        await logAudit(
          { user, req },
          {
            action: "system.backup.download",
            entityType: "system",
            entityId: name.slice(0, 50) || null,
            outcome: "FAILURE",
            error: { code: "BAD_REQUEST", messageAr: "اسم نسخة غير صالح أو غير موجود." },
            newValue: { reason: "invalid_backup_name" },
          },
        );
        return res
          .status(400)
          .json({ error: "اسم نسخة غير صالح أو غير موجود." });
      }
      const file = await getBackupDownload({ directory: backupsDir(), sourcePath: abs ?? undefined, name, userId: user.id, companyId: null, downloadId: downloadId || undefined });
      // The final URL pins native browser retries as well as streamed saves.
      if (!downloadId) {
        res.setHeader("Cache-Control", "no-store");
        return res.redirect(307, `${req.baseUrl}/download?name=${encodeURIComponent(name)}&downloadId=${file.id}`);
      }
      if (!req.headers.range) {
        await logAudit(
          { user, req },
          {
            action: "system.backup.download",
            entityType: "system",
            entityId: path.basename(name).slice(0, 50) || file.id.slice(0, 50),
            newValue: { fileName: path.basename(name), sizeBytes: file.size, downloadId: file.id },
          },
        );
      }
      res.setHeader("Content-Type", "application/sql");
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("X-Backup-Size", String(file.size));
      res.setHeader("X-Backup-Download-Id", file.id);
      res.setHeader("X-Accel-Buffering", "no");
      // Express supplies the exact Content-Length, byte ranges and validators.
      // The browser can detect a cut-off response and resume its native download.
      res.download(
        file.path,
        path.basename(name),
        { cacheControl: false, dotfiles: "allow" },
        (error) => {
          if (!error) return;
          logger.error(
            { err: error, backup: name },
            "backup download stream failed",
          );
          if (res.headersSent) res.destroy();
          else {
            res.removeHeader("Content-Disposition");
            res
              .status(500)
              .json({ error: "تعذّر إرسال النسخة كاملة؛ أعد محاولة التنزيل." });
          }
        },
      );
    } catch (error) {
      await logAudit(
        { user, req },
        {
          action: "system.backup.download",
          entityType: "system",
          entityId: path.basename(name).slice(0, 50) || null,
          outcome: "FAILURE",
          newValue: { fileName: path.basename(name).slice(0, 255) },
        },
      );
      logger.error({ err: error, backup: name }, "backup download failed");
      if (!res.headersSent)
        res.status(error instanceof BackupDownloadError ? error.status : 500).json({ error: error instanceof BackupDownloadError ? error.message : "تعذّر قراءة النسخة؛ أعد المحاولة." });
      else res.destroy();
    }
  });

  r.post("/restore-upload", async (req: Request, res: Response) => {
    // التحقّق يحدث قبل تركيب أي body parser/مستهلك للدفق. الطلب المجهول يُرفض فوراً
    // ولا يستطيع إجبار Node على تجميع ملف الاستعادة في الذاكرة أو على القرص.
    const auth = await authenticateExpressRequest(req);
    if (!auth.ok) {
      return res
        .status(403)
        .json({ error: auth.status === 401 ? "استعادة النسخ متاحة للمالك فقط." : auth.error });
    }
    const session = { user: auth.user, sessionId: auth.sessionId };
    if (session.user?.isOwner !== true) {
      return res.status(403).json({ error: "استعادة النسخ متاحة للمالك فقط." });
    }
    const blockedReason = getOnlineMaintenanceBlockReason();
    if (blockedReason) return res.status(403).json({ error: blockedReason });

    const rawAuthorization = req.get("authorization") ?? "";
    const token = rawAuthorization.startsWith("Bearer ") ? rawAuthorization.slice(7).trim() : "";
    const ticket = token ? await verifyRestoreUploadTicket(token) : null;
    const currentName = ticket ? await currentDbName() : "";
    if (
      !ticket ||
      session.sessionId == null ||
      ticket.userId !== session.user.id ||
      ticket.sessionId !== session.sessionId ||
      ticket.dbName !== currentName
    ) {
      return res.status(401).json({ error: "تصريح رفع الاستعادة غير صالح أو منتهي." });
    }
    const encrypted = isEncryptedRestoreFile(ticket.fileName);
    const encryptedBlock = encrypted ? getEncryptedRestoreBlockReason() : null;
    if (encryptedBlock) return res.status(400).json({ error: encryptedBlock });
    const contentType = encrypted ? "application/octet-stream" : "application/sql";
    if (req.get("content-type")?.split(";", 1)[0].trim().toLowerCase() !== contentType) {
      return res.status(415).json({ error: `نوع الملف لا يطابق تصريح الاستعادة. النوع المطلوب ${contentType}.` });
    }
    const contentLength = Number(req.get("content-length"));
    if (!Number.isSafeInteger(contentLength) || contentLength !== ticket.fileSize) {
      return res.status(400).json({ error: "حجم الملف لا يطابق تصريح الرفع." });
    }
    if (!ticket.ticketId || !(await consumeRestoreUploadTicket(ticket.ticketId))) {
      return res.status(409).json({ error: "استُخدم تصريح الرفع مسبقاً؛ أعد التأكيد للمحاولة من جديد." });
    }

    let releaseLock: (() => Promise<void>) | null = null;
    let tmp: string | null = null;
    try {
      releaseLock = await acquireRestoreLock();
      tmp = await quarantineUploadStream(req, ticket.fileSize, encrypted);
      await logAudit(
        { user: session.user, req },
        { action: "system.restore.upload.begin", entityType: "system", entityId: ticket.fileName },
      );
      await runRestore(tmp, { requireArchiveManifest: false });
      await logAudit(
        { user: session.user, req },
        { action: "system.restore.upload", entityType: "system", entityId: ticket.fileName },
      );
      res.setHeader("Cache-Control", "no-store");
      return res.json({ ok: true, source: ticket.fileName });
    } catch (error) {
      await logAudit(
        { user: session.user, req },
        {
          action: "system.restore.upload",
          entityType: "system",
          entityId: ticket.fileName,
          outcome: "FAILURE",
        },
      );
      if (error instanceof OnlineMaintenanceBlockedError) {
        return res.status(403).json({ error: error.message });
      }
      if (error instanceof RestoreUploadValidationError) {
        return res.status(error.status).json({ error: error.message });
      }
      logger.error({ err: error, userId: session.user.id }, "restore upload failed");
      return res.status(500).json({ error: "فشلت الاستعادة من الملف." });
    } finally {
      if (tmp) await cleanupTmp(tmp);
      if (releaseLock) await releaseLock();
    }
  });

  return r;
}
