import { z } from "zod";
import {
  WORKFLOW_SOURCE_KINDS,
  WORKFLOW_STATIONS,
} from "../../shared/deliveryWorkflow";
import { nonNegMoneyString, positiveMoneyString } from "../lib/schemas";
import {
  canSeeCostForUser,
  deliveryCashierProcedure,
  deliveryReadProcedure,
  storeManagerProcedure,
  router,
} from "../trpc";
import {
  previewWorkflowScan,
  previewWorkflowSource,
} from "../services/delivery/workflow/preview";
import {
  dispatchWorkflowBatch,
  previewWorkflowBatch,
} from "../services/delivery/workflow/dispatch";
import { mutateWorkflowAssignment } from "../services/delivery/workflow/assignment";
import { confirmWorkflowDelivery } from "../services/delivery/workflow/collection";
import { retryOnDeadlock } from "../lib/retryDeadlock";
import { receiveWorkflowReturn } from "../services/delivery/workflow/returns";
import { SHORTFALL_REASONS } from "../../shared/shortfallReason";
import { previewPartialDeliverySettlement, settlePartialDeliveryOutcome } from "../services/delivery/workflow/partialOutcome";
import {
  listConsignmentCustodyReviewItems,
  resolveDeliveryCustodyReview,
} from "../services/delivery/custody";

const source = z.object({
  kind: z.enum(WORKFLOW_SOURCE_KINDS),
  id: z.number().int().positive(),
  expectedVersion: z.string().min(1).max(128),
});
const branchId = z.number().int().positive().optional();
const clientRequestId = z.string().trim().min(8).max(56);
import { canUserWaiveDeliveryFee } from "@shared/deliveryFeeCollection";

const inboundPartialTenderLegSchema = z.object({
  method: z.enum(["CASH", "CARD"]),
  amount: positiveMoneyString,
  reference: z.string().trim().max(100).nullish(),
  externalPaymentAttemptId: z.number().int().positive().nullish(),
  externalPaymentDeviceId: z.string().trim().max(64).nullish(),
});

function actorOf(ctx: {
  user: {
    id: number;
    branchId?: number | null;
    role?: string;
    isOwner?: boolean | null;
    resolvedAtomicPermissions?: Record<string, boolean | undefined> | null;
    atomicPermissions?: unknown;
  };
}) {
  return {
    userId: ctx.user.id,
    branchId: ctx.user.branchId ?? 0,
    role: ctx.user.role,
    isOwner: ctx.user.isOwner === true,
    canWaiveShipping: canUserWaiveDeliveryFee(ctx.user),
  };
}
export const deliveryWorkflowRouter = router({
  previewPartialOutcome: deliveryReadProcedure
    .input(z.object({ consignmentId: z.number().int().positive() }))
    .query(({ input, ctx }) => previewPartialDeliverySettlement(input, actorOf(ctx))),
  settlePartialOutcome: storeManagerProcedure
    .input(z.object({
      consignmentId: z.number().int().positive(),
      expectedVersion: z.string().min(1).max(128),
      cashReceivedAmount: nonNegMoneyString,
      targetShiftId: z.number().int().positive().optional(),
      paymentMethod: z.enum(["CASH", "CARD"]).nullish(),
      reference: z.string().trim().max(100).nullish(),
      externalPaymentAttemptId: z.number().int().positive().nullish(),
      externalPaymentDeviceId: z.string().trim().max(64).nullish(),
      payments: z.array(inboundPartialTenderLegSchema).min(1).max(4).nullish(),
      evidence: z.string().trim().min(5).max(2000),
      clientRequestId,
    }))
    .mutation(({ input, ctx }) => retryOnDeadlock(() => settlePartialDeliveryOutcome(input, actorOf(ctx)))),
  listCustodyReviews: deliveryReadProcedure
    .input(z.object({ consignmentId: z.number().int().positive() }))
    .query(({ input, ctx }) =>
      listConsignmentCustodyReviewItems(input.consignmentId, actorOf(ctx), {
        includeCost: canSeeCostForUser(ctx.user),
      }),
    ),
  resolveCustodyReview: storeManagerProcedure
    .input(
      z.object({
        custodyItemId: z.number().int().positive(),
        expectedVersion: z.number().int().positive(),
        reviewNote: z.string().trim().min(3).max(500),
        verifiedUnitCost: nonNegMoneyString.nullish(),
        clientRequestId,
      }),
    )
    .mutation(({ input, ctx }) =>
      retryOnDeadlock(() => resolveDeliveryCustodyReview(input, actorOf(ctx))),
    ),
  receiveReturn: deliveryCashierProcedure
    .input(
      z.object({
        source,
        branchId,
        evidence: z.string().trim().min(5).max(2000),
        inspected: z.literal(true),
        feeEarned: z.boolean().optional(),
        receivedLines: z.array(z.object({ consignmentId: z.number().int().positive(), invoiceItemId: z.number().int().positive(), baseQuantity: z.number().int().positive() })).min(1).max(500).optional(),
        receivedConsignmentIds: z
          .array(z.number().int().positive())
          .min(1)
          .max(30)
          .optional(),
        clientRequestId,
      }),
    )
    .mutation(({ input, ctx }) =>
      retryOnDeadlock(() => receiveWorkflowReturn(input, actorOf(ctx))),
    ),
  confirmDelivery: deliveryCashierProcedure
    .input(
      z.object({
        source,
        branchId,
        evidence: z.string().trim().min(3).max(255),
        collectedAmount: nonNegMoneyString.optional(),
        shortfallReason: z
          .enum(SHORTFALL_REASONS as readonly [string, ...string[]])
          .optional(),
        clientRequestId,
      }),
    )
    .mutation(({ input, ctx }) =>
      retryOnDeadlock(() => confirmWorkflowDelivery(input, actorOf(ctx))),
    ),
  previewBySource: deliveryReadProcedure
    .input(
      z.object({
        source: z.object({
          kind: z.enum(WORKFLOW_SOURCE_KINDS),
          id: z.number().int().positive(),
        }),
        station: z.enum(WORKFLOW_STATIONS),
        branchId,
      }),
    )
    .query(({ input, ctx }) => previewWorkflowSource(input, actorOf(ctx))),
  preview: deliveryReadProcedure
    .input(
      z.object({
        raw: z.string().trim().min(1).max(2048),
        station: z.enum(WORKFLOW_STATIONS),
        branchId,
      }),
    )
    .query(({ input, ctx }) => previewWorkflowScan(input, actorOf(ctx))),
  previewBatch: deliveryReadProcedure
    .input(
      z.object({
        sources: z.array(source).min(1).max(30),
        branchId,
        deliveryFee: nonNegMoneyString.optional(), collectCreditOnDelivery: z.boolean().optional(),
        feeCollection: z.enum(["COURIER", "COUNTER", "SHOP"]).optional(),
      }),
    )
    .query(({ input, ctx }) => previewWorkflowBatch(input, actorOf(ctx))),
  dispatchBatch: deliveryCashierProcedure
    .input(
      z.object({
        sources: z.array(source).min(1).max(30),
        branchId,
        partyId: z.number().int().positive(),
        assignedUserId: z.number().int().positive().optional(),
        deliveryFee: nonNegMoneyString, collectCreditOnDelivery: z.boolean().optional(),
        feeCollection: z.enum(["COURIER", "COUNTER", "SHOP"]),
        recipientName: z.string().trim().min(2).max(255),
        recipientPhone: z.string().trim().min(5).max(32),
        deliveryAddress: z.string().trim().min(3).max(2000),
        externalTrackingRef: z.string().trim().max(100).optional(),
        notes: z.string().max(2000).optional(),
        clientRequestId,
      }),
    )
    .mutation(({ input, ctx }) =>
      retryOnDeadlock(() => dispatchWorkflowBatch(input, actorOf(ctx))),
    ),
  assignment: deliveryCashierProcedure
    .input(
      z.object({
        source,
        branchId,
        action: z.enum(["cancelAssignment", "reassign", "declareReturn", "retractDeclaredReturn"]),
        reason: z.string().trim().min(3).max(500),
        clientRequestId,
        partyId: z.number().int().positive().optional(),
        assignedUserId: z.number().int().positive().optional(),
        externalTrackingRef: z.string().trim().max(100).optional(),
        physicalHeldConfirmed: z.boolean().optional(),
        heldFeeDisposition: z
          .enum(["APPLY_TO_INVOICE_OR_CREDIT", "KEEP_FOR_REDISPATCH"])
          .nullish(),
        switchToWalkIn: z.boolean().optional(),
      }),
    )
    .mutation(({ input, ctx }) =>
      retryOnDeadlock(() => mutateWorkflowAssignment(input, actorOf(ctx))),
    ),
});
