import { Router, type Request, type Response } from "express";
import { TRPCError } from "@trpc/server";
import { resolvePermissions, type PermissionMap, type RoleKey } from "@shared/permissions";
import { hasOperationPolicy, operationDecision } from "@shared/operationPermissions";
import { authenticateExpressRequest } from "../auth/expressAuth";
import { logger } from "../logger";
import { logAudit } from "../services/auditService";
import { companyBranchScope } from "../services/companyBranchScope";
import {
  buildCvDownloadHeaders,
  getJobApplicantCvByKey,
} from "../services/jobApplicantCvService";

/**
 * Binary CV download endpoint. Files are never exposed as static assets or
 * rendered inline: every request revalidates session, HR permission and branch.
 */
export function jobApplicantCvRouter(): Router {
  const router = Router();

  router.get("/:publicKey", async (req: Request, res: Response) => {
    const publicKey = typeof req.params.publicKey === "string" ? req.params.publicKey : "";
    let authedUser: Awaited<ReturnType<typeof authenticateExpressRequest>> extends infer R
      ? R extends { ok: true; user: infer U } ? U : null
      : null = null;
    try {
      const auth = await authenticateExpressRequest(req);
      if (!auth.ok) {
        return res.status(auth.status).json({ error: auth.error });
      }
      const user = auth.user;
      authedUser = user;

      const denyCv = async () => {
        await logAudit(
          { user, req },
          {
            action: "recruitment.downloadCv",
            entityType: "jobApplication",
            entityId: publicKey.slice(0, 50) || null,
            outcome: "FAILURE",
            error: { code: "FORBIDDEN", messageAr: "لا توجد صلاحية لقراءة ملفات التوظيف" },
          },
        );
        return res.status(403).json({ error: "لا توجد صلاحية لقراءة ملفات التوظيف" });
      };

      if (hasOperationPolicy(user)) {
        if (
          !operationDecision(user, "recruitment.list").allowed &&
          !operationDecision(user, "recruitment.get").allowed
        ) {
          return denyCv();
        }
      } else if (user.role !== "admin") {
        const permissions = resolvePermissions(
          user.role as RoleKey,
          (user.permissionsOverride as PermissionMap | null) ?? null,
        );
        if ((permissions.hr ?? "NONE") === "NONE") {
          return denyCv();
        }
      }

      const file = await getJobApplicantCvByKey(publicKey, companyBranchScope(user));
      // Cross-branch and nonexistent keys intentionally share the same response.
      if (!file) return res.status(404).end();

      await logAudit(
        { user, req },
        {
          action: "recruitment.downloadCv",
          entityType: "jobApplication",
          entityId: publicKey.slice(0, 50) || null,
          newValue: { fileName: file.fileName, mimeType: file.mimeType, sizeBytes: file.sizeBytes },
        },
      );
      res.set(buildCvDownloadHeaders(file));
      return res.end(file.bytes);
    } catch (error) {
      if (error instanceof TRPCError && error.code === "FORBIDDEN") {
        if (authedUser) {
          await logAudit(
            { user: authedUser, req },
            {
              action: "recruitment.downloadCv",
              entityType: "jobApplication",
              entityId: publicKey.slice(0, 50) || null,
              outcome: "FAILURE",
              error: { code: "FORBIDDEN", messageAr: "لا توجد صلاحية لقراءة ملفات التوظيف" },
            },
          );
        }
        return res.status(403).json({ error: "لا توجد صلاحية لقراءة ملفات التوظيف" });
      }
      logger.error({ err: error }, "job-applicant-cv: download failed");
      return res.status(500).end();
    }
  });

  return router;
}
