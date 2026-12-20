import { z } from "zod";
import { operationDecision, type OperationUser } from "@shared/operationPermissions";
import { STUDIO_REVIEW_READ_OPERATIONS, STUDIO_TASK_MANAGEMENT_OPERATIONS } from "../services/authorization/studioOperationAuthority";
import { routeOperationAuthority } from "../services/authorization/operationAuthority";
import { productStudioManagerProcedure, productStudioReadProcedure, productStudioWriteProcedure, requireRole, router, usersAdminProcedure } from "../trpc";
import { barcodeString, optionalBarcodeString } from "../lib/schemas";
import {
  approveStudioTask,
  createPermanentStudioPhotographer,
  createTemporaryStudioPhotographer,
  listMissingStudioImagesQueue,
  listPermanentStudioPhotographers,
  listTemporaryStudioPhotographers,
  revokeTemporaryStudioPhotographer,
  setStudioPhotographerAutoPublish,
  getStudioCandidatePreview,
  listStudioProductImages,
  listStudioTasks,
  rejectStudioTask,
  resolveStudioBarcode,
  getStudioProductVariantMatrix,
  quickBarcodeLookup,
  quickSaveBarcodeProductImage,
  quickAiTransform,
  acquireOrCheckLock,
  heartbeatLock,
  releaseLock,
  bulkApproveStudioTasks,
  bulkRejectStudioTasks,
  getStudioStorageHygieneStatus,
  purgeLegacyStudioOriginals,
  type ProductStudioActor,
} from "../services/productStudioService";
import { deleteProductImage, listProductImagesForManager, reorderProductImages, setPrimaryProductImage } from "../services/productStudioImageManager";

function actor(ctx: {
  user: OperationUser & {
    id: number;
    branchId?: number | null;
    role: string;
    isOwner?: boolean;
    name?: string | null;
    email?: string | null;
  };
}, path: string): ProductStudioActor {
  const managementPath = STUDIO_REVIEW_READ_OPERATIONS.has(path)
    ? Array.from(STUDIO_TASK_MANAGEMENT_OPERATIONS).find(operation => operationDecision(ctx.user, operation).allowed)
    : undefined;
  return {
    userId: Number(ctx.user.id),
    branchId: ctx.user.branchId == null ? null : Number(ctx.user.branchId),
    role: ctx.user.role,
    isOwner: ctx.user.isOwner === true,
    name: ctx.user.name ?? undefined,
    email: ctx.user.email ?? undefined,
    operationAuthority: routeOperationAuthority(ctx.user, path),
    managementAuthority: managementPath ? routeOperationAuthority(ctx.user, managementPath) : undefined,
  };
}

const taskId = z.number().int().positive();
const expectedRevision = z.number().int().positive();
const priority = z.enum(["LOW", "NORMAL", "HIGH", "URGENT"]);
const campaignId = z.number().int().positive();
const adminOverrideReason = z.string().trim().min(5).max(500).optional();

export const productStudioRouter = router({
  authorizeExport: productStudioReadProcedure.use(requireRole("manager")).query(({ ctx }) => {
    return { authorized: true, scope: ctx.scopedOwnerId == null ? "BRANCH" as const : "OWN" as const };
  }),
  autoPublishOwnCapture: productStudioWriteProcedure.use(requireRole("manager")).query(() => {
    return { enabled: true as const };
  }),
  missingImagesQueue: productStudioReadProcedure
    .input(
      z
        .object({
          categoryId: z.number().int().positive().nullish(),
          search: z.string().trim().max(80).nullish(),
          limit: z.number().int().min(1).max(120).optional(),
        })
        .optional(),
    )
    .query(({ ctx, input }) =>
      listMissingStudioImagesQueue(actor(ctx, "productStudio.missingImagesQueue"), input ?? {}),
    ),
  resolveBarcode: productStudioReadProcedure
    .input(z.object({ barcode: barcodeString }))
    .query(({ ctx, input }) => resolveStudioBarcode(actor(ctx, "productStudio.resolveBarcode"), input.barcode)),
  productImages: productStudioReadProcedure
    .input(z.object({ productId: z.number().int().positive() }))
    .query(({ ctx, input }) => listStudioProductImages(actor(ctx, "productStudio.productImages"), input.productId)),
  variantMatrix: productStudioReadProcedure
    .input(z.object({ productId: z.number().int().positive() }))
    .query(({ ctx, input }) => getStudioProductVariantMatrix(actor(ctx, "productStudio.variantMatrix"), input.productId)),
  managerImages: productStudioManagerProcedure
    .input(z.object({ productId: z.number().int().positive() }))
    .query(({ ctx, input }) => listProductImagesForManager(actor(ctx, "productStudio.managerImages"), input.productId)),
  deleteImage: productStudioManagerProcedure
    .input(z.object({ imageId: z.number().int().positive(), reason: z.string().trim().max(500).optional() }))
    .mutation(({ ctx, input }) => deleteProductImage(actor(ctx, "productStudio.deleteImage"), input)),
  setImagePrimary: productStudioManagerProcedure
    .input(z.object({ imageId: z.number().int().positive() }))
    .mutation(({ ctx, input }) => setPrimaryProductImage(actor(ctx, "productStudio.setImagePrimary"), input.imageId)),
  reorderImages: productStudioManagerProcedure
    .input(z.object({ productId: z.number().int().positive(), orderedImageIds: z.array(z.number().int().positive()).min(1).max(200) }))
    .mutation(({ ctx, input }) => reorderProductImages(actor(ctx, "productStudio.reorderImages"), input)),
  tasks: productStudioReadProcedure
    .input(
      z.object({
        scope: z.enum(["QUEUE", "MINE", "REVIEW", "HISTORY"]),
        limit: z.number().int().min(1).max(100).default(50),
        cursor: z.string().max(1_000).nullable().optional(),
        statuses: z
          .array(z.enum(["ASSIGNED", "IN_PROGRESS", "PENDING_REVIEW", "APPROVED", "REJECTED", "FAILED", "REVERTED", "CANCELLED"]))
          .max(8)
          .optional(),
        priority: z.array(priority).max(4).optional(),
        overdue: z.boolean().optional(),
        assigneeId: z.number().int().positive().optional(),
        productId: z.number().int().positive().optional(),
        taskId: taskId.optional(),
        campaignId: campaignId.optional(),
        unassigned: z.boolean().optional(),
        search: z.string().trim().max(80).optional(),
        hideClosedCampaigns: z.boolean().optional(),
      }),
    )
    .query(({ ctx, input }) => listStudioTasks(actor(ctx, "productStudio.tasks"), input)),
  listTemporaryStudioPhotographers: productStudioManagerProcedure
    .query(({ ctx }) => listTemporaryStudioPhotographers(actor(ctx, "productStudio.listTemporaryStudioPhotographers"))),
  createTemporaryStudioPhotographer: productStudioManagerProcedure
    .input(z.object({ name: z.string().trim().min(3).max(80), hoursValid: z.number().int().min(1).max(720).optional() }))
    .mutation(({ ctx, input }) => createTemporaryStudioPhotographer(actor(ctx, "productStudio.createTemporaryStudioPhotographer"), input)),
  revokeTemporaryStudioPhotographer: productStudioManagerProcedure
    .input(z.object({ userId: z.number().int().positive() }))
    .mutation(({ ctx, input }) => revokeTemporaryStudioPhotographer(actor(ctx, "productStudio.revokeTemporaryStudioPhotographer"), input.userId)),
  listPermanentPhotographers: productStudioManagerProcedure
    .query(({ ctx }) => listPermanentStudioPhotographers(actor(ctx, "productStudio.listPermanentPhotographers"))),
  createPermanentPhotographer: usersAdminProcedure
    .input(
      z.object({
        name: z.string().trim().min(3).max(80),
        username: z.string().trim().min(3).max(40),
        password: z.string().min(8).max(128),
        branchId: z.number().int().positive(),
        mustChangePassword: z.boolean().optional(),
        trustedAutoPublish: z.boolean().optional(),
      }),
    )
    .mutation(({ ctx, input }) =>
      createPermanentStudioPhotographer(actor(ctx, "productStudio.createPermanentPhotographer"), input),
    ),
  setPhotographerAutoPublish: usersAdminProcedure
    .input(z.object({ userId: z.number().int().positive(), trustedAutoPublish: z.boolean() }))
    .mutation(({ ctx, input }) =>
      setStudioPhotographerAutoPublish(actor(ctx, "productStudio.setPhotographerAutoPublish"), input),
    ),
  candidatePreview: productStudioReadProcedure.input(z.object({ taskId })).query(({ ctx, input }) => {
    ctx.res.setHeader("Cache-Control", "private, no-store, max-age=0");
    ctx.res.setHeader("Pragma", "no-cache");
    return getStudioCandidatePreview(actor(ctx, "productStudio.candidatePreview"), input.taskId);
  }),
  approve: productStudioManagerProcedure
    .input(z.object({ taskId, adminOverrideReason, expectedRevision, replaceImageId: z.number().int().positive().optional() }))
    .mutation(({ ctx, input }) => approveStudioTask(actor(ctx, "productStudio.approve"), input.taskId, input.adminOverrideReason, input.expectedRevision, input.replaceImageId)),
  reject: productStudioManagerProcedure
    .input(
      z.object({
        taskId,
        reason: z.string().trim().min(5).max(500),
        adminOverrideReason,
        expectedRevision,
      }),
    )
    .mutation(({ ctx, input }) => rejectStudioTask(actor(ctx, "productStudio.reject"), input.taskId, input.reason, input.adminOverrideReason, input.expectedRevision)),
  quickBarcodeLookup: productStudioReadProcedure
    .input(
      z.object({
        barcode: optionalBarcodeString,
        productId: z.number().int().positive().optional(),
        variantId: z.number().int().positive().nullable().optional(),
        search: z.string().trim().max(80).optional(),
      }),
    )
    .query(({ ctx, input }) => quickBarcodeLookup(actor(ctx, "productStudio.quickBarcodeLookup"), input)),
  acquireOrCheckLock: productStudioWriteProcedure
    .input(
      z.object({
        productId: z.number().int().positive(),
        variantId: z.number().int().positive().optional(),
      }),
    )
    .mutation(({ ctx, input }) => acquireOrCheckLock(actor(ctx, "productStudio.acquireOrCheckLock"), input)),
  heartbeatLock: productStudioWriteProcedure
    .input(
      z.object({
        productId: z.number().int().positive(),
        variantId: z.number().int().positive().optional(),
      }),
    )
    .mutation(({ ctx, input }) => heartbeatLock(actor(ctx, "productStudio.heartbeatLock"), input)),
  releaseLock: productStudioWriteProcedure
    .input(
      z.object({
        productId: z.number().int().positive(),
        variantId: z.number().int().positive().optional(),
      }),
    )
    .mutation(({ ctx, input }) => releaseLock(actor(ctx, "productStudio.releaseLock"), input)),
  quickSaveBarcodeProductImage: productStudioWriteProcedure
    .input(
      z.object({
        productId: z.number().int().positive(),
        variantId: z.number().int().positive().nullable().optional(),
        barcode: optionalBarcodeString,
        originalDataUrl: z.string().max(1_300_000).nullable().optional(),
        processedDataUrl: z.string().max(1_300_000),
        thumbnailDataUrl: z.string().max(180_000),
        mode: z.enum(["FLATTEN", "CUT", "PRO", "AI", "ORIGINAL"]).default("FLATTEN"),
        setAsPrimary: z.boolean().optional(),
        replaceImageId: z.number().int().positive().optional(),
        adminOverrideReason,
        clientRequestId: z.string().trim().min(8).max(64).optional(),
      }),
    )
    .mutation(({ ctx, input }) => quickSaveBarcodeProductImage(actor(ctx, "productStudio.quickSaveBarcodeProductImage"), input)),
  quickAiTransform: productStudioWriteProcedure
    .input(
      z.object({
        imageDataUrl: z.string().min(1).max(6_000_000),
        mode: z.enum(["AI", "REMOVEBG"]).default("AI"),
        isPreview: z.boolean().optional(),
        productId: z.number().int().positive().optional(),
        barcode: optionalBarcodeString,
        adminOverrideReason,
      }),
    )
    .mutation(({ ctx, input }) => quickAiTransform(actor(ctx, "productStudio.quickAiTransform"), input)),
  bulkApproveStudioTasks: productStudioManagerProcedure
    .input(
      z.object({
        taskIds: z.array(z.number().int().positive()).min(1).max(500),
        primaryTaskIds: z.array(z.number().int().positive()).max(500).optional(),
        adminOverrideReason,
      }),
    )
    .mutation(({ ctx, input }) => bulkApproveStudioTasks(actor(ctx, "productStudio.bulkApproveStudioTasks"), input)),
  bulkRejectStudioTasks: productStudioManagerProcedure
    .input(
      z.object({
        taskIds: z.array(z.number().int().positive()).min(1).max(500),
        reason: z.string().trim().min(5).max(500),
        adminOverrideReason,
      }),
    )
    .mutation(({ ctx, input }) => bulkRejectStudioTasks(actor(ctx, "productStudio.bulkRejectStudioTasks"), input)),
  storageHygieneStatus: productStudioManagerProcedure
    .query(({ ctx }) => getStudioStorageHygieneStatus(actor(ctx, "productStudio.storageHygieneStatus"))),
  purgeLegacyOriginals: productStudioManagerProcedure
    .input(z.object({ batchLimit: z.number().int().min(1).max(1000).default(250) }).optional())
    .mutation(({ ctx, input }) => purgeLegacyStudioOriginals(actor(ctx, "productStudio.purgeLegacyOriginals"), input)),
});
