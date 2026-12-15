import { TRPCError } from "@trpc/server";
import { z } from "zod";
import {
  OPERATIONS_GUIDE_VERSION,
  type OperationsGuideDetail,
  type OperationsGuideSummary,
} from "../../shared/operationsGuideTypes";
import { appErrorMessage } from "../../shared/errors";
import { logAudit } from "../services/auditService";
import {
  GUIDE_ACK_ACTION,
  GUIDE_ACK_ENTITY_TYPE,
  fetchTeamGuideAcknowledgments,
  fetchUserGuideAcknowledgments,
  type ParsedGuideAck,
} from "../services/operationsGuideService";
import {
  OPERATIONAL_GUIDES,
  canUserAccessOperationalGuide,
  getOperationalGuideById,
  isOwnerOrAdminExecutive,
} from "../data/operationsGuideCatalog";
import { buildOwnerConfidentialGuide } from "../data/operationsGuideOwnerSecret";
import {
  announcementsReadProcedure,
  canCrossBranches,
  router,
  selfServiceProcedure,
} from "../trpc";

const GUIDE_ID_SCHEMA = z.enum([
  "hb1-inventory",
  "hb2-purchases",
  "hb3-finance",
  "hb4-sales-crm",
  "hb5-print-delivery",
  "hb6-hr-ops",
  "hb7-owner-confidential",
]);

function toSummary(
  guide: Omit<OperationsGuideDetail, "acknowledgedAt" | "acknowledgedVersion" | "lastPracticeScore">,
  ack?: ParsedGuideAck,
): OperationsGuideSummary {
  return {
    id: guide.id,
    numericId: guide.numericId,
    code: guide.code,
    numberLabel: guide.numberLabel,
    title: guide.title,
    subtitle: guide.subtitle,
    audience: guide.audience,
    confidential: guide.confidential,
    tone: guide.tone,
    version: guide.version,
    nodeCount: guide.nodeCount,
    pinCount: guide.pinCount,
    quizCount: guide.quizCount,
    acknowledgedAt: ack?.acknowledgedAt ?? null,
    acknowledgedVersion: ack?.version ?? null,
    lastPracticeScore: ack?.practiceScore ?? null,
  };
}

export const operationsGuideRouter = router({
  /** Returns strictly the handbooks authorized for the authenticated user. */
  catalog: selfServiceProcedure.query(async ({ ctx }) => {
    const acks = await fetchUserGuideAcknowledgments(ctx.user.id);
    const items: OperationsGuideSummary[] = [];

    for (const guide of OPERATIONAL_GUIDES) {
      if (canUserAccessOperationalGuide(ctx.user, guide)) {
        items.push(toSummary(guide, acks.get(guide.id)));
      }
    }

    if (isOwnerOrAdminExecutive(ctx.user)) {
      const ownerGuide = buildOwnerConfidentialGuide();
      items.push(toSummary(ownerGuide, acks.get(ownerGuide.id)));
    }

    const acknowledgedCurrentCount = items.filter(
      (g) => g.acknowledgedVersion === OPERATIONS_GUIDE_VERSION,
    ).length;

    return {
      version: OPERATIONS_GUIDE_VERSION,
      canViewTeamReport:
        isOwnerOrAdminExecutive(ctx.user) ||
        ctx.user.role === "manager" ||
        ctx.user.role === "auditor",
      acknowledgedCurrentCount,
      totalAccessibleCount: items.length,
      items,
    };
  }),

  /** Returns full interactive guide detail with strict server-side RBAC enforcement. */
  get: selfServiceProcedure
    .input(z.object({ guideId: GUIDE_ID_SCHEMA }))
    .query(async ({ ctx, input }): Promise<OperationsGuideDetail> => {
      const acks = await fetchUserGuideAcknowledgments(ctx.user.id);

      if (input.guideId === "hb7-owner-confidential") {
        if (!isOwnerOrAdminExecutive(ctx.user)) {
          throw new TRPCError({
            code: "FORBIDDEN",
            message: appErrorMessage({
              what: "هذا الدليل مخصص للإدارة العليا والمالك فقط",
              why: "تم عزل أدلة الرقابة العليا ومفاتيح التقييم عن الحسابات التشغيلية",
              doThis: "اختر أحد أدلة قسمك الظاهرة في القائمة الجانبية للدليل",
            }),
          });
        }
        const ownerGuide = buildOwnerConfidentialGuide();
        const ack = acks.get(ownerGuide.id);
        return {
          ...ownerGuide,
          acknowledgedAt: ack?.acknowledgedAt ?? null,
          acknowledgedVersion: ack?.version ?? null,
          lastPracticeScore: ack?.practiceScore ?? null,
        };
      }

      const guide = getOperationalGuideById(input.guideId);
      if (!guide || !canUserAccessOperationalGuide(ctx.user, guide)) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: appErrorMessage({
            what: "تعذر فتح هذا الدليل التشغيلي",
            why: "هذا القسم خارج نطاق صلاحيات حسابك الحالي",
            doThis: "ارجع لقائمة أدلة قسمك أو راجع المشرف لتحديث صلاحياتك",
          }),
        });
      }

      const ack = acks.get(guide.id);
      const { allowedRoles: _r, allowedModules: _m, ...publicGuide } = guide;
      return {
        ...publicGuide,
        acknowledgedAt: ack?.acknowledgedAt ?? null,
        acknowledgedVersion: ack?.version ?? null,
        lastPracticeScore: ack?.practiceScore ?? null,
      };
    }),

  /** Records an immutable employee acknowledgment + optional practice quiz score in auditLogs. */
  acknowledge: selfServiceProcedure
    .input(
      z.object({
        guideId: GUIDE_ID_SCHEMA,
        practiceScore: z.number().int().min(0).max(100).optional(),
        exploredNodesCount: z.number().int().min(0).max(50).optional(),
        exploredPinsCount: z.number().int().min(0).max(50).optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      let numericId = 0;
      let guideTitle = "";

      if (input.guideId === "hb7-owner-confidential") {
        if (!isOwnerOrAdminExecutive(ctx.user)) {
          throw new TRPCError({
            code: "FORBIDDEN",
            message: appErrorMessage({
              what: "تعذر تسجيل إقرار هذا الدليل",
              why: "الدليل التنفيذي السري محصور بحساب المالك والإدارة العليا فقط",
              doThis: "اختر أحد أدلة قسمك المصرح بها وسجل إقرارك عليها",
            }),
          });
        }
        numericId = 7;
        guideTitle = "الدليل التنفيذي السري للحوكمة والرقابة العليا";
      } else {
        const guide = getOperationalGuideById(input.guideId);
        if (!guide || !canUserAccessOperationalGuide(ctx.user, guide)) {
          throw new TRPCError({
            code: "FORBIDDEN",
            message: appErrorMessage({
              what: "تعذر تسجيل إقرار هذا الدليل",
              why: "هذا القسم خارج نطاق صلاحيات حسابك الحالي",
              doThis: "اختر دليلاً من قائمة أدلة قسمك المتاحة لك فقط",
            }),
          });
        }
        numericId = guide.numericId;
        guideTitle = guide.title;
      }

      const acknowledgedAt = new Date().toISOString();
      const saved = await logAudit(ctx, {
        action: GUIDE_ACK_ACTION,
        entityType: GUIDE_ACK_ENTITY_TYPE,
        entityId: numericId,
        screenPath: "/operations-guide",
        newValue: {
          guideId: input.guideId,
          guideTitle,
          version: OPERATIONS_GUIDE_VERSION,
          practiceScore: input.practiceScore ?? null,
          exploredNodesCount: input.exploredNodesCount ?? 0,
          exploredPinsCount: input.exploredPinsCount ?? 0,
        },
      });

      if (!saved) {
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: appErrorMessage({
            what: "تعذر حفظ إقرار قراءة الدليل في السجل",
            why: "تعذر تثبيت القيد في سجل التدقيق بسبب عطل مؤقت في قاعدة البيانات",
            doThis: "أعد المحاولة بعد لحظات وتأكد من ظهور شارة تم الإقرار والتوثيق",
          }),
        });
      }

      return {
        ok: true as const,
        guideId: input.guideId,
        version: OPERATIONS_GUIDE_VERSION,
        acknowledgedAt,
      };
    }),

  /** Manager/Admin/Owner compliance & recognition board (strictly branch-scoped for non-admin managers). */
  acknowledgmentReport: announcementsReadProcedure.query(async ({ ctx }) => {
    const rows = await fetchTeamGuideAcknowledgments(ctx.user, canCrossBranches(ctx.user));
    return {
      version: OPERATIONS_GUIDE_VERSION,
      rows,
    };
  }),
});
