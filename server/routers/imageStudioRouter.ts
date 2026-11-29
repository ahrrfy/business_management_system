import { z } from "zod";
import { AI_STUDIO_PROVIDERS, MAX_STUDIO_PROMPT_LEN } from "@shared/imageStudio/aiPrompt";
import { adminProcedure, protectedProcedure, router } from "../trpc";
import {
  getAiImageStudioSettings,
  getAiStudioConfig,
  getImageStudioSettings,
  updateAiImageStudioSettings,
  updateImageStudioSettings,
  verifyAiConnection,
  verifyRemovebgConnection,
} from "../services/imageStudioSettingsService";
import { logAudit } from "../services/auditService";

/**
 * إعدادات استوديو صور المنتجات وفحص اتصال مزودي الذكاء الاصطناعي و remove.bg.
 */
export const imageStudioRouter = router({
  settings: adminProcedure.query(() => getImageStudioSettings()),

  updateSettings: adminProcedure
    .input(
      z.object({
        proEnabled: z.boolean().optional(),
        /** undefined=لا تغير؛ null=امسح؛ string=مفتاح جديد. */
        removebgKey: z.string().max(200).nullable().optional(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      await updateImageStudioSettings(input, Number(ctx.user.id));
      await logAudit(ctx, {
        action: "imageStudio.updateSettings",
        entityType: "imageStudioSettings",
        entityId: 1,
        newValue: { proEnabled: input.proEnabled, keyChanged: input.removebgKey !== undefined },
      });
      return { ok: true };
    }),

  verifyConnection: adminProcedure.mutation(async ({ ctx }) => {
    const result = await verifyRemovebgConnection();
    await logAudit(ctx, {
      action: "imageStudio.verifyConnection",
      entityType: "imageStudioSettings",
      entityId: 1,
      newValue: { ok: result.ok },
    });
    return result;
  }),

  aiSettings: adminProcedure.query(() => getAiImageStudioSettings()),

  updateAiSettings: adminProcedure
    .input(
      z.object({
        aiEnabled: z.boolean().optional(),
        aiKey: z.string().max(400).nullable().optional(),
        aiModel: z.string().max(80).nullable().optional(),
        aiStudioPrompt: z.string().max(MAX_STUDIO_PROMPT_LEN).nullable().optional(),
        aiProvider: z.enum(AI_STUDIO_PROVIDERS).optional(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      await updateAiImageStudioSettings(input, Number(ctx.user.id));
      await logAudit(ctx, {
        action: "imageStudio.updateAiSettings",
        entityType: "imageStudioSettings",
        entityId: 1,
        newValue: {
          aiEnabled: input.aiEnabled,
          keyChanged: input.aiKey !== undefined,
          modelChanged: input.aiModel !== undefined,
          promptChanged: input.aiStudioPrompt !== undefined,
          aiProvider: input.aiProvider,
        },
      });
      return { ok: true };
    }),

  verifyAiConnection: adminProcedure.mutation(async ({ ctx }) => {
    const result = await verifyAiConnection();
    await logAudit(ctx, {
      action: "imageStudio.verifyAiConnection",
      entityType: "imageStudioSettings",
      entityId: 1,
      newValue: { ok: result.ok },
    });
    return result;
  }),

  aiConfig: protectedProcedure.query(() => getAiStudioConfig()),
});
