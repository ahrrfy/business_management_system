import { TRPCError } from "@trpc/server";
import { fulfillmentRouter } from "./fulfillmentRouter";
import { deliveryFeeRefundRouter } from "./deliveryFeeRefundRouter";
import { deliveryWorkflowRouter } from "./deliveryWorkflowRouter";
import { deliveryDocumentsRouter } from "./deliveryDocumentsRouter";
import { and, desc, eq, inArray, sql as dsql } from "drizzle-orm";
import { z } from "zod";
import { isSafeAttachmentUrl } from "@shared/attachmentUrl";
import { type ShortfallReason, SHORTFALL_REASONS } from "@shared/shortfallReason";
import { accountingEntries, deliveryConsignments, deliveryOutbox, deliveryParties, deliveryShipmentMembers, receipts } from "../../drizzle/schema";
import { getDb } from "../db";
import { deliveryAdminProcedure, deliveryCashierProcedure, deliveryExternalPaymentProcedure, deliveryManagerProcedure, deliveryReadProcedure, deliverySettlementProcedure, ownerProcedure, reportViewerProcedure, router, storeFulfillProcedure, storeManagerProcedure } from "../trpc";
import { retryOnDup } from "../lib/retryDup";
import { retryOnDeadlock } from "../lib/retryDeadlock";
import { positiveMoneyString } from "../lib/schemas";
import {
  convertDeliveryShortfallToAdvance,
  createDeliveryParty,
  addDeliveryPartyMember,
  dispatchInvoiceToDelivery,
  dispatchToDelivery,
  getConsignmentTimeline,
  getDeliveryParty,
  getDeliveryPartyStatement,
  getDeliveryPartyFinancials,
  getPartyStoreInTransit,
  listConsignmentsForParty,
  listCourierAccounts,
  listDeliveryPartyMembers,
  listDeliveryParties,
  listInTransitConsignments,
  listPartyObligations,
  listStaleParties,
  recordCompanyStatement,
  recordManualDeliveryProof,
  listOpenConsignments,
  listPartyRemittances,
  countReadyForDispatch,
  listReadyForDispatch,
  payPartyDeliveryFees,
  recordStaffDeliveryConfirmation,
  recordDeliveryRemittance,
  recoverDeliveryWriteOff,
  removeDeliveryPartyMember,
  reassignDeliveryConsignment,
  returnConsignment,
  setDeliveryPartyActive,
  settleDeliveryBalance,
  staffHandoverConsignments,
  staffMarkFailed,
  updateDeliveryParty,
  predictiveSearchConsignments,
} from "../services/deliveryService";
import {
  approveDeliveryCodWriteOff,
  cancelDeliveryCodWriteOffRequest,
  listDeliveryCodWriteOffRequests,
  rejectDeliveryCodWriteOff,
  requestDeliveryCodWriteOff,
} from "../services/delivery/writeoffRequests";
import { reverseDeliveryRemittance } from "../services/delivery/remittance";
import { updateConsignmentFee } from "../services/delivery/fees";
import { reverseCompanyStatementProof } from "../services/delivery/companyStatement";
import { managerApprovalSchema } from "@shared/managerApproval";
import { verifyManagerApproval } from "./saleRouter";
import { declareConsignmentReturn, retractDeclaredReturn } from "../services/delivery/declaredReturn";
import { undoDeliveryConfirmation } from "../services/delivery/undoDeliveryConfirmation";
import { reconcileDeliveryCustomerAr } from "../services/delivery/reconcileDeliveryAr";
import { cancelDeliveryAssignment } from "../services/delivery/cancellation";
import { dispatchInvoiceShipment, listShipmentInvoiceCandidates, getShipmentDetails } from "../services/delivery/shipments";
import { confirmShipmentDelivery, cancelShipmentAssignment, returnShipment, reassignShipmentDriver, markShipmentFailed, declareShipmentReturn, retractShipmentDeclaredReturn } from "../services/delivery/shipmentOperations";
import { routeOperationAuthority } from "../services/authorization/operationAuthority";
import { logAudit } from "../services/auditService";
import { GOVERNORATE_IDS } from "@shared/governorates";
import { appErrorMessage } from "@shared/errors";
import { canUserWaiveDeliveryFee } from "@shared/deliveryFeeCollection";
import { listPartyBoardTx, suggestPartyForZoneTx } from "../services/delivery/board";
import { previewDailySettlementTx, settleDailyTx } from "../services/delivery/dailySettlement";
import { withTx } from "../services/tx";
import { money, toDbMoney } from "../services/money";
import { getInvoiceFeeHeldPreflight, listPartyRemittancesPage } from "../services/delivery/queries";
import { rolloutMode } from "../config/rolloutFlags";
import { dispatchByBarcode } from "../services/delivery/barcodeDispatchService";
import { returnByBarcode } from "../services/delivery/barcodeReturnService";
import {
  confirmExternalPaymentAttempt,
  initiateExternalPaymentAttempt,
  type PosExternalPaymentMethod,
} from "../services/posExternalPayment";
import {
  assertExternalTrackingRefAvailable,
  requireExternalTrackingRef,
  rethrowExternalTrackingRefDuplicate,
} from "../services/delivery/trackingRefPolicy";

const partyKind = z.enum(["INDIVIDUAL", "COMPANY"]);
const moneyStr = z.string().regex(/^\d+(\.\d{1,2})?$/, "مبلغ غير صالح");

const deliveryFeeTenderSchema = z.object({
  method: z.enum(["CASH", "CARD"]),
  shiftId: z.number().int().positive().nullish(),
  reference: z.string().trim().max(100).nullish(),
  externalPaymentAttemptId: z.number().int().positive().nullish(),
  externalPaymentDeviceId: z.string().trim().max(64).nullish(),
  channel: z.enum(["PRINT_POS", "SALES_COLLECTION"]).nullish(),
});

const inboundDeliveryTenderLegSchema = z.object({
  amount: moneyStr,
  method: z.enum(["CASH", "CARD"]),
  reference: z.string().trim().max(100).nullish(),
  externalPaymentAttemptId: z.number().int().positive().nullish(),
  externalPaymentDeviceId: z.string().trim().max(64).nullish(),
});
const deliveryWriteOffInput = z
  .object({
    partyId: z.number().int().positive(),
    branchId: z.number().int().positive().nullish(),
    amount: moneyStr,
    reason: z.string().trim().min(3).max(500),
    evidenceNote: z.string().trim().min(3).max(500).nullish(),
    attachmentUrl: z.string().trim().max(2048).nullish().refine(
      (v) => isSafeAttachmentUrl(v, { allowPdf: true }),
      "رابط المرفق غير آمن أو بصيغة غير مدعومة.",
    ),
    consignmentId: z.number().int().positive().nullish(),
    clientRequestId: z.string().trim().min(8).max(64),
  })
  .refine((input) => Boolean(input.evidenceNote?.trim() || input.attachmentUrl?.trim()), {
    message: "يلزم إثبات وصفي أو رابط مرفق للشطب.",
    path: ["evidenceNote"],
  });

function actorOf(ctx: { user: { id: number; branchId?: number | null; role?: string; isOwner?: boolean | null; resolvedAtomicPermissions?: Record<string, boolean | undefined> | null; atomicPermissions?: unknown } }) {
  return {
    userId: ctx.user.id,
    branchId:
      ctx.user.branchId != null && Number(ctx.user.branchId) > 0
        ? Number(ctx.user.branchId)
        : undefined,
    role: ctx.user.role,
    isOwner: ctx.user.isOwner === true,
    canWaiveShipping: canUserWaiveDeliveryFee(ctx.user),
  };
}
function governanceActorOf(ctx: { user: { id: number; branchId?: number | null; role?: string; isOwner?: boolean | null } }) {
  const actor = actorOf(ctx);
  return { ...actor, branchId: actor.branchId ?? 0, isOwner: ctx.user.isOwner === true, reviewAuthorized: true as const };
}
function isCrossBranchDeliveryUser(user: { role?: string; isOwner?: boolean | null }): boolean {
  return user.role === "admin" || user.isOwner === true;
}
function effectiveBranch(ctx: { user: { role?: string; isOwner?: boolean | null; branchId?: number | null } }, requested?: number | null) {
  const crossBranch = isCrossBranchDeliveryUser(ctx.user);
  return crossBranch ? (requested ?? (ctx.user.branchId != null ? Number(ctx.user.branchId) : 0)) : Number(ctx.user.branchId);
}
function scopedBranchOf(ctx: { user: { role?: string; isOwner?: boolean | null; branchId?: number | null } }): number | null {
  const crossBranch = isCrossBranchDeliveryUser(ctx.user);
  return crossBranch ? null : ctx.user.branchId != null ? Number(ctx.user.branchId) : null;
}

// IDOR (تدقيق ٢/٧): قراءات جهة التوصيل بالمعرّف (getParty/consignments/partyStatement) كانت تمرّر
// partyId بلا التحقّق أن الجهة تخصّ فرع القارئ ⇒ تسريب بيانات جهات فروع أخرى. نتحقّق من الملكية:
// غير المرتفعين (scopedBranchId != null) لا يقرؤون جهة فرعٍ آخر (الجهات ذات الفرع null مشتركة ⇒ مسموحة).
async function assertPartyInScope(partyId: number, scopedBranchId: number | null) {
  const party = await getDeliveryParty(partyId);
  if (!party) throw new TRPCError({ code: "NOT_FOUND", message: "جهة التوصيل غير موجودة" });
  if (scopedBranchId == null) return party; // الأدمن عابر الفروع
  if (party && party.branchId != null && Number(party.branchId) !== scopedBranchId) {
    throw new TRPCError({ code: "FORBIDDEN", message: "جهة التوصيل تخصّ فرعاً آخر" });
  }
  return party;
}

/**
 * فرعُ التسوية اليوميّة (م١ PR-C): فرعُ الفاعل (عزل مدير الفرع — `effectiveBranch`)، وللأدمن بلا
 * فرعٍ مُسنَد فرعُ الجهة نفسها — ولا تسويةَ بلا فرعٍ محدَّد: النقدُ يدخل درجَ فرعٍ بعينه.
 */
function settlementBranchOf(
  ctx: { user: { role?: string; isOwner?: boolean | null; branchId?: number | null } },
  requested: number | null | undefined,
  party: { branchId?: number | null },
): number {
  const own = effectiveBranch(ctx, requested);
  if (own > 0) return own;
  if (party.branchId != null && Number(party.branchId) > 0) return Number(party.branchId);
  throw new TRPCError({
    code: "PRECONDITION_FAILED",
    message: appErrorMessage({
      what: "تعذّر تحديد فرع التسوية اليوميّة",
      why: "حسابك غير مُسنَدٍ إلى فرع، والجهة مشتركة بين الفروع فلا يُعرف درجُ أيّ فرعٍ يستلم النقد",
      doThis: "افتح التسوية من حساب كاشير/مدير الفرع، أو أسنِد حسابك إلى فرعٍ من شاشة المستخدمين ثمّ أعد المحاولة",
    }),
  });
}


async function enrichRemittancesWithFeeTopup<
  T extends { id: number; branchId: number },
>(partyId: number, rows: T[]): Promise<Array<T & { feeTopupPaid: string }>> {
  if (!rows.length) return [];
  const db = getDb();
  if (!db) return rows.map((r) => ({ ...r, feeTopupPaid: "0.00" }));
  const branchIds = Array.from(new Set(rows.map((r) => Number(r.branchId))));
  const idSet = new Set(rows.map((r) => Number(r.id)));
  const topupRows = await db
    .select({
      dedupeKey: accountingEntries.dedupeKey,
      receiptId: accountingEntries.receiptId,
      receiptAmount: receipts.amount,
    })
    .from(accountingEntries)
    .innerJoin(receipts, eq(receipts.id, accountingEntries.receiptId))
    .where(
      and(
        inArray(accountingEntries.branchId, branchIds),
        eq(accountingEntries.deliveryPartyId, partyId),
        dsql`${accountingEntries.dedupeKey} LIKE '%:REMIT_TOPUP:%'`,
      ),
    );
  const seenPairs = new Set<string>();
  const topupByRemitId = new Map<number, string>();
  for (const tr of topupRows) {
    const m = String(tr.dedupeKey ?? "").match(/:REMIT_TOPUP:(\d+):/);
    if (!m || tr.receiptId == null) continue;
    const rid = Number(m[1]);
    if (!idSet.has(rid)) continue;
    const pairKey = `${rid}:${tr.receiptId}`;
    if (seenPairs.has(pairKey)) continue;
    seenPairs.add(pairKey);
    const prev = money(topupByRemitId.get(rid) ?? "0");
    topupByRemitId.set(
      rid,
      toDbMoney(prev.plus(money(tr.receiptAmount ?? "0"))),
    );
  }
  return rows.map((r) => ({
    ...r,
    feeTopupPaid: topupByRemitId.get(Number(r.id)) ?? "0.00",
  }));
}

export const deliveryRouter = router({
  fulfillment: fulfillmentRouter,
  workflow: deliveryWorkflowRouter,
  documents: deliveryDocumentsRouter,
  paymentRefunds: deliveryFeeRefundRouter,
  // قائمة جهات التوصيل + عهدتها (branch-scoped: غير المرتفعين يَرون فرعهم فقط).
  listParties: deliveryReadProcedure
    .input(
      z.object({
        activeOnly: z.boolean().optional(),
        search: z.string().optional(),
        branchId: z.number().int().positive().optional(),
      }).optional(),
    )
    .query(({ input, ctx }) =>
      listDeliveryParties({
        branchId: ctx.user.role === "admin" ? input?.branchId ?? ctx.scopedBranchId : ctx.scopedBranchId,
        activeOnly: input?.activeOnly,
        search: input?.search,
      }),
    ),

  getParty: deliveryReadProcedure
    .input(z.object({ id: z.number().int().positive() }))
    .query(async ({ input, ctx }) => {
      await assertPartyInScope(input.id, ctx.scopedBranchId);
      return getDeliveryParty(input.id, ctx.scopedBranchId);
    }),

  partyFinancials: deliveryReadProcedure
    .input(z.object({
      partyId: z.number().int().positive(),
      // Tier-2 #1 (٢٥/٨): ترقيمُ الأقسام الفرعيّة الثلاثة كي لا تُقطَع صامتاً عند ٣٠٠ صفٍّ.
      ledgerLimit: z.number().int().positive().max(500).optional(),
      ledgerCursor: z.number().int().positive().optional(),
      allocationsLimit: z.number().int().positive().max(500).optional(),
      allocationsCursor: z.number().int().positive().optional(),
      eventsLimit: z.number().int().positive().max(500).optional(),
      eventsCursor: z.number().int().positive().optional(),
    }))
    .query(async ({ input, ctx }) => {
      await assertPartyInScope(input.partyId, ctx.scopedBranchId);
      return getDeliveryPartyFinancials(input.partyId, {
        ledger: { limit: input.ledgerLimit, cursor: input.ledgerCursor },
        allocations: { limit: input.allocationsLimit, cursor: input.allocationsCursor },
        events: { limit: input.eventsLimit, cursor: input.eventsCursor },
      },
        ctx.scopedBranchId,
      );
    }),

  // حسابات المناديب (دور courier) لربطها بجهة — لمنتقي الربط في نموذج الجهة (مدير).
  courierAccounts: deliveryManagerProcedure.query(({ ctx }) => listCourierAccounts(scopedBranchOf(ctx))),

  partyMembers: deliveryReadProcedure
    .input(z.object({ partyId: z.number().int().positive() }))
    .query(async ({ input, ctx }) => {
      await assertPartyInScope(input.partyId, ctx.scopedBranchId);
      return listDeliveryPartyMembers(input.partyId);
    }),

  addPartyMember: deliveryManagerProcedure
    .input(z.object({
      partyId: z.number().int().positive(),
      userId: z.number().int().positive(),
      memberRole: z.enum(["DRIVER", "MANAGER", "ACCOUNTANT"]),
    }))
    .mutation(async ({ input, ctx }) => {
      await assertPartyInScope(input.partyId, scopedBranchOf(ctx));
      const res = await addDeliveryPartyMember(input, actorOf(ctx));
      await logAudit(ctx, { action: "delivery.party.member.add", entityType: "deliveryParty", entityId: input.partyId, newValue: input });
      return res;
    }),

  removePartyMember: deliveryManagerProcedure
    .input(z.object({ partyId: z.number().int().positive(), userId: z.number().int().positive() }))
    .mutation(async ({ input, ctx }) => {
      await assertPartyInScope(input.partyId, scopedBranchOf(ctx));
      const res = await removeDeliveryPartyMember(input);
      await logAudit(ctx, { action: "delivery.party.member.remove", entityType: "deliveryParty", entityId: input.partyId, newValue: input });
      return res;
    }),

  reassignConsignment: deliveryCashierProcedure
    .input(z.object({
      wholeShipment: z.boolean().optional(),
      partyId: z.number().int().positive(),
      consignmentId: z.number().int().positive(),
      assignedUserId: z.number().int().positive().nullish(),
      externalTrackingRef: z.string().trim().max(100).nullish(),
      collectCreditOnDelivery: z.boolean().optional(),
      expectedClaimVersion: z.number().int().positive().optional(),
      collectionReason: z.string().trim().min(3).max(1000).optional(),
      clientRequestId: z.string().trim().min(8).max(100),
    }))
    .mutation(async ({ input, ctx }) => {
      await assertPartyInScope(input.partyId, scopedBranchOf(ctx));
      const res = await retryOnDeadlock(async () => input.wholeShipment && input.collectCreditOnDelivery == null
        ? reassignShipmentDriver({ ...input, assignedUserId: input.assignedUserId ?? null }, actorOf(ctx))
        : reassignDeliveryConsignment(input, actorOf(ctx)));
      await logAudit(ctx, { action: "delivery.consignment.reassign", entityType: "deliveryConsignment", entityId: input.consignmentId, newValue: { partyId: input.partyId, assignedUserId: input.assignedUserId ?? null } });
      return res;
    }),

  cancelAssignment: deliveryCashierProcedure
    .input(z.object({
      wholeShipment: z.boolean().optional(),
      consignmentId: z.number().int().positive(),
      reason: z.string().trim().min(3).max(500),
      clientRequestId: z.string().trim().min(8).max(100),
      physicalHeldConfirmed: z.boolean().optional(),
      heldFeeDisposition: z.enum(["APPLY_TO_INVOICE_OR_CREDIT", "KEEP_FOR_REDISPATCH"]).nullish(),
      switchToWalkIn: z.boolean().optional(),
    }))
    .mutation(async ({ input, ctx }) => {
      const cancelActor = {
        ...actorOf(ctx),
        operationAuthority: routeOperationAuthority(ctx.user, "delivery.cancelAssignment"),
      };
      const res = await retryOnDeadlock(async () => input.wholeShipment
        ? cancelShipmentAssignment(input, cancelActor)
        : cancelDeliveryAssignment(input, cancelActor));
      await logAudit(ctx, {
        action: "delivery.assignment.cancel",
        entityType: "deliveryConsignment",
        entityId: input.consignmentId,
        newValue: { reason: input.reason, physicalHeldConfirmed: input.physicalHeldConfirmed === true },
      });
      return res;
    }),

  // ٢٢/٨ (Codex P1 #7): حُذف مسار الراوتر المفرد `payFee` لصالح المسار المجمّع `payPartyFees`
  // (`payPartyDeliveryFees`) ومقاصة الأجور التلقائية ضمن التوريد (`FEE_OFFSET`). تبقى خدمة
  // `payDeliveryFee` متاحةً للاستدعاء البرمجي المباشر والاختبارات دون توسيع سطح الراوتر.

  createParty: deliveryManagerProcedure
    .input(
      z.object({
        partyType: partyKind,
        name: z.string().min(1).max(255),
        phone: z.string().max(20).nullish(),
        phone2: z.string().max(20).nullish(),
        userId: z.number().int().positive().nullish(),
        branchId: z.number().int().positive().nullish(),
        nationalId: z.string().max(40).nullish(),
        vehicleInfo: z.string().max(120).nullish(),
        defaultFee: moneyStr.nullish(),
        floatLimit: moneyStr.nullish(),
        notes: z.string().max(1000).nullish(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const scopedBranchId = scopedBranchOf(ctx);
      if (ctx.user.role !== "admin" && scopedBranchId == null) {
        throw new TRPCError({ code: "FORBIDDEN", message: "لا فرع مسند لهذا المدير" });
      }
      const safeInput = ctx.user.role === "admin"
        ? input
        : { ...input, branchId: scopedBranchId };
      const res = await createDeliveryParty(safeInput, actorOf(ctx));
      await logAudit(ctx, { action: "delivery.party.create", entityType: "deliveryParty", entityId: res.id, newValue: { name: input.name, partyType: input.partyType } });
      return res;
    }),

  updateParty: deliveryManagerProcedure
    .input(
      z.object({
        id: z.number().int().positive(),
        partyType: partyKind.optional(),
        name: z.string().min(1).max(255).optional(),
        phone: z.string().max(20).nullish(),
        phone2: z.string().max(20).nullish(),
        userId: z.number().int().positive().nullish(),
        branchId: z.number().int().positive().nullish(),
        nationalId: z.string().max(40).nullish(),
        vehicleInfo: z.string().max(120).nullish(),
        defaultFee: moneyStr.nullish(),
        floatLimit: moneyStr.nullish(),
        notes: z.string().max(1000).nullish(),
        maxOpenParcelAgeDays: z.number().int().min(0).max(365).nullish(),
        /** H2 (٢٩/٨/٢٦): استبدال الأجرة بالعمولة عند التسوية — اختيار لكلّ جهة. */
        useCommissionForSettlement: z.boolean().optional(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const scopedBranchId = scopedBranchOf(ctx);
      await assertPartyInScope(input.id, scopedBranchId);
      const safeInput = ctx.user.role === "admin" || input.branchId === undefined
        ? input
        : { ...input, branchId: scopedBranchId };
      const res = await updateDeliveryParty(safeInput, actorOf(ctx));
      await logAudit(ctx, { action: "delivery.party.update", entityType: "deliveryParty", entityId: input.id, newValue: { id: input.id } });
      return res;
    }),

  setPartyActive: deliveryManagerProcedure
    .input(z.object({ id: z.number().int().positive(), isActive: z.boolean() }))
    .mutation(async ({ input, ctx }) => {
      await assertPartyInScope(input.id, scopedBranchOf(ctx));
      const res = await setDeliveryPartyActive(input.id, input.isActive, actorOf(ctx));
      await logAudit(ctx, { action: "delivery.party.setActive", entityType: "deliveryParty", entityId: input.id, newValue: { isActive: input.isActive } });
      return res;
    }),

  // ─── قراءات الشاشة ───
  readyForDispatch: deliveryReadProcedure.query(({ ctx }) => listReadyForDispatch(ctx.scopedBranchId)),

  // Codex P2 (٢٩/٨) — عدّاد خفيف لشارة القائمة الجانبية. كان الاستهلاك السابق يستدعي
  // `readyForDispatch` (صفوف كاملة بالعنوان والهاتف) لقراءة `length` فقط ⇒ حِمل شبكة وقاعدة
  // بحجم الطابور كاملاً على كلّ موظفٍ مؤهَّل. `SELECT COUNT(*)` بديلٌ مصداقيّ.
  readyForDispatchCount: deliveryReadProcedure.query(({ ctx }) => countReadyForDispatch(ctx.scopedBranchId)),

  /**
   * **قيد التوصيل** — كل الطرود الخارجة التي لم تُغلق بعد، أياً كانت حالة الطرد (بلاغ المالك
   * ١٨/٨). هي الشاشة المفقودة بين «جاهز للإرسال» و«تسوية المناديب»: الطرد الذي قبله المندوب
   * أو خرج به كان يختفي من كليهما فلا يعرف أحدٌ أين هو ولا كم على المندوب أن يُحاسَب عنه.
   */
  // Tier-2 #1 (٢٥/٨): ترقيمُ keyset — الاستجابةُ الآن `{ rows, hasMore, nextCursor }` بحدٍّ ٢٠٠ افتراضياً.
  inTransit: deliveryReadProcedure
    .input(z.object({
      partyId: z.number().int().positive().optional(),
      branchId: z.number().int().positive().optional(),
      limit: z.number().int().positive().max(500).optional(),
      cursor: z.number().int().positive().optional(),
    }).optional())
    .query(({ input, ctx }) => listInTransitConsignments(ctx.user.role === "admin" ? input?.branchId ?? ctx.scopedBranchId : ctx.scopedBranchId, input?.partyId ?? null, { limit: input?.limit, cursor: input?.cursor })),

  openConsignments: deliveryReadProcedure
    .input(z.object({
      partyId: z.number().int().positive(),
      branchId: z.number().int().positive().optional(),
      limit: z.number().int().positive().max(500).optional(),
      cursor: z.number().int().positive().optional(),
    }))
    .query(async ({ input, ctx }) => {
      await assertPartyInScope(input.partyId, ctx.scopedBranchId);
      return listOpenConsignments(input.partyId, ctx.user.role === "admin" ? input.branchId ?? null : ctx.user.branchId, { limit: input.limit, cursor: input.cursor });
    }),

  predictiveSearch: deliveryReadProcedure
    .input(z.object({
      query: z.string().trim().min(2).max(100),
      partyId: z.number().int().positive().optional(),
      branchId: z.number().int().positive().optional(),
      limit: z.number().int().positive().max(30).optional(),
    }))
    .query(async ({ input, ctx }) => {
      if (input.partyId) {
        await assertPartyInScope(input.partyId, ctx.scopedBranchId);
      }
      return predictiveSearchConsignments({
        branchId: ctx.user.role === "admin" ? input.branchId ?? null : ctx.scopedBranchId,
        query: input.query,
        partyId: input.partyId,
        limit: input.limit,
      });
    }),

  consignments: deliveryReadProcedure
    .input(z.object({
      partyId: z.number().int().positive(),
      openOnly: z.boolean().optional(),
      limit: z.number().int().positive().max(500).optional(),
      cursor: z.number().int().positive().optional(),
        query: z.string().max(100).optional(),
        from: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/)
          .optional(),
        to: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/)
          .optional(),
        state: z
          .enum([
            "ALL",
            "IN_TRANSIT",
            "DELIVERED_UNCOLLECTED",
            "COLLECTED_UNREMITTED",
            "RETURN_PENDING",
            "CLOSED",
          ])
          .optional(),
      }))
    .query(async ({ input, ctx }) => {
      await assertPartyInScope(input.partyId, ctx.scopedBranchId);
      return listConsignmentsForParty(input.partyId, input.openOnly ?? false, { limit: input.limit, cursor: input.cursor,
          query: input.query,
          from: input.from,
          to: input.to,
          state: input.state,
        },
        ctx.scopedBranchId,
      );
    }),

  partyStatement: deliveryReadProcedure
    .input(z.object({ partyId: z.number().int().positive(), from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/)
          .optional(), to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional() }))
    .query(async ({ input, ctx }) => {
      await assertPartyInScope(input.partyId, ctx.scopedBranchId);
      return getDeliveryPartyStatement(input.partyId, input.from, input.to,
        ctx.scopedBranchId,
      );
    }),

  // طرود متجر بالطريق لجهة (١٠/٨) — فجوة الرؤية بين توقيتَي العهدة في القناتين.
  storeInTransit: deliveryReadProcedure
    .input(z.object({ partyId: z.number().int().positive() }))
    .query(async ({ input, ctx }) => {
      await assertPartyInScope(input.partyId, ctx.scopedBranchId);
      return getPartyStoreInTransit(input.partyId, ctx.scopedBranchId);
    }),

  /**
   * **خط زمن الإرسالية** (٢٢/٨) — «ماذا حدث لهذا الطرد؟» بإجابةٍ واحدة:
   * صفٌّ مفصّل + كل أحداث `deliveryEvents` باسم فاعلها + قيود دفتر التوصيل. البيانات كلّها
   * كانت مخزَّنة (`appendDeliveryEvent` يكتب لكل انتقال) لكن لا شاشة تعرضها.
   */
  consignmentTimeline: deliveryReadProcedure
    .input(z.object({ consignmentId: z.number().int().positive() }))
    .query(async ({ input, ctx }) => {
      const res = await getConsignmentTimeline(input.consignmentId);
      if (!res) throw new TRPCError({ code: "NOT_FOUND", message: "الإرسالية غير موجودة" });
      // عزل الفرع: مدير فرعٍ لا يقرأ إرسالية فرعٍ آخر (إلا للجهة المشتركة branchId=null).
      if (ctx.scopedBranchId != null && Number(res.consignment.branchId) !== ctx.scopedBranchId) {
        throw new TRPCError({ code: "FORBIDDEN", message: "الإرسالية تخصّ فرعاً آخر" });
      }
      return { ...res, shipment: await getShipmentDetails(input.consignmentId, actorOf(ctx)) };
    }),

  /**
   * **التزامات الجهات مجمّعةً** (٢٢/٨) — رأسُ تبويب التسوية الجديد: كل جهةٍ عليها التزام
   * حيّ (عهدة، أو طرود مفتوحة، أو أجور غير مدفوعة) في صفٍّ واحد بأقدم التزامٍ أولاً.
   * قبله: على المسوّي أن يختار جهة قبل أن يرى شيئاً.
   */
  obligations: deliveryReadProcedure.input(z.object({ branchId: z.number().int().positive().optional() }).optional()).query(({ input, ctx }) => listPartyObligations(ctx.user.role === "admin" ? input?.branchId ?? ctx.scopedBranchId : ctx.scopedBranchId)),

  /**
   * Slice DFP1 (٣٠/٨/٢٦) — قائمة الجهات المتأخّرة (SLA على عمر الطرود المفتوحة). قسم اطّلاعيّ
   * على لوحة التوصيل لإبراز المناديب/الشركات التي تراكم عليها عملٌ بلا توريد. القراءة تكفي
   * لصلاحية القاعدة (deliveryReadProcedure)؛ الحارس التشغيليّ لإسنادٍ جديد يفشل تلقائياً بلا
   * تدخّل مدير (قرار المالك: لا تجاوُز إداريّ).
   */
  staleParties: deliveryReadProcedure.query(({ ctx }) => listStaleParties(ctx.scopedBranchId)),

  // سجل توريدات جهة (٩/٨): أثر التوريد كان إيصالاً حرارياً يُطبع مرة واحدة — الآن يُسرَد ويُتتبَّع.
  remittances: deliveryReadProcedure
    .input(z.object({
      partyId: z.number().int().positive(),
      // YYYY-MM-DD حصراً — نصٌّ حرّ كان يبني Date غير صالح فيتفجّر 500 بدل BAD_REQUEST.
      from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "تاريخ غير صالح").optional(),
      to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "تاريخ غير صالح").optional(),
      limit: z.number().int().positive().max(500).optional(),
        cursor: z.number().int().positive().optional(),
    }))
    .query(async ({ input, ctx }) => {
      await assertPartyInScope(input.partyId, ctx.scopedBranchId);
      const rows = await listPartyRemittances(input.partyId, { from: input.from, to: input.to, limit: input.limit,
        cursor: input.cursor,
        scopedBranchId: ctx.scopedBranchId,
      });
      return enrichRemittancesWithFeeTopup(input.partyId, rows);
    }),

  remittancesPage: deliveryReadProcedure
    .input(
      z.object({
        partyId: z.number().int().positive(),
        from: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/)
          .optional(),
        to: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/)
          .optional(),
        limit: z.number().int().positive().max(500).optional(),
        cursor: z.number().int().positive().optional(),
        shopFeeCursor: z.number().int().positive().optional(),
      }),
    )
    .query(async ({ input, ctx }) => {
      await assertPartyInScope(input.partyId, ctx.scopedBranchId);
      const page = await listPartyRemittancesPage(input.partyId, {
        ...input,
        scopedBranchId: ctx.scopedBranchId,
      });
      return {
        ...page,
        rows: await enrichRemittancesWithFeeTopup(input.partyId, page.rows),
      };
    }),

  // ─── م١ PR-C — لوحة الخمسة أعمدة + التسوية اليوميّة بتأكيدٍ واحد + اقتراح الجهة بالمنطقة ───
  // سطورٌ رقيقة (zod + withTx(خدمة)) — الخدمات في server/services/delivery/{board,dailySettlement}.ts (م١-خادم PR-2).

  /**
   * لكلّ جهةٍ: مُسنَد · بالطريق · سُلِّم ولم يُورَّد · رجع · أُلغي + نقدٌ بيده (دفتر/مخزَّن/انحراف) + أجور + صافٍ
   * + طرود متأخّرة (SLA). `branchScopedProcedure`: المالك/الأدمن يعبُران (scopedBranchId=null ⇒ كلّ الفروع)،
   * وغيرُهما مثبَّتٌ على فرعه — نفس عزل `listParties`.
   */
  partyBoard: deliveryReadProcedure
    .input(z.object({ branchId: z.number().int().positive().nullish() }).optional())
    .query(({ input, ctx }) => {
      const effectiveBranchId = ctx.scopedBranchId ?? input?.branchId ?? null;
      return withTx((tx) =>
        listPartyBoardTx(tx, { branchId: effectiveBranchId, canCrossBranches: effectiveBranchId == null }, actorOf(ctx)),
      );
    }),

  /** المعاينة المحسوبة سلفاً: المتوقَّع · الأجرة المستحقّة · الاستقطاعات · الصافي · الأسطر · المرتجعات المُعلَنة. */
  settlementPreview: deliveryReadProcedure
    .input(z.object({ partyId: z.number().int().positive(), branchId: z.number().int().positive().nullish() }))
    .query(async ({ input, ctx }) => {
      const party = await assertPartyInScope(input.partyId, ctx.scopedBranchId);
      const branchId = settlementBranchOf(ctx, input.branchId, party);
      return withTx((tx) => previewDailySettlementTx(tx, { partyId: input.partyId, branchId }, actorOf(ctx)));
    }),

  /**
   * الإقفال بتأكيدٍ واحد: يجب أن يطابق النقد المستلم الصافي المستحق للطرود المحددة كاملاً؛
   * أي فرق يُرفض قبل التوريد، ويبقى التحقق المالي النهائي تحت أقفال الجهة والإرساليات.
   * البوّابة `deliveryCashierProcedure` (store:FULL بكاشير/مدير) — النقد يدخل الدرج فتُشترط ورديّته.
   */
  settleDaily: deliverySettlementProcedure
    .input(
      z.object({
        partyId: z.number().int().positive(),
        branchId: z.number().int().positive().nullish(),
        countedCash: moneyStr, expectedLines: z.array(z.object({ consignmentId: z.number().int().positive(), remaining: moneyStr })).min(1),
        targetShiftId: z.number().int().positive().nullish(),
        shiftType: z.enum(["RECEPTION", "RETAIL", "PRINT_SERVICES"]).optional(),
        clientRequestId: z.string().trim().min(8).max(64),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      // IDOR كتابة (F7): كاشير فرعٍ لا يُسوّي جهة فرعٍ آخر (نظير recordRemittance/settle).
      const party = await assertPartyInScope(input.partyId, scopedBranchOf(ctx));
      const branchId = settlementBranchOf(ctx, input.branchId, party);
      // retryOnDup (مرآة recordRemittance): نقرتان بنفس المفتاح ⇒ الثانية تعيد النتيجة idempotent بدل خطأٍ للمستخدم.
      const res = await retryOnDeadlock(() => retryOnDup(() =>
        withTx((tx) =>
          settleDailyTx(
            tx,
            {
              partyId: input.partyId,
              branchId,
              countedCash: input.countedCash,
              expectedLines: input.expectedLines,
              targetShiftId: input.targetShiftId ?? null,
              shiftType: input.shiftType,
              clientRequestId: input.clientRequestId,
            },
            actorOf(ctx),
          ),
        ),
      ));
      await logAudit(ctx, {
        action: "delivery.settleDaily",
        entityType: "deliveryRemittance",
        entityId: res.remittanceId,
        newValue: { partyId: input.partyId, countedCash: input.countedCash, status: res.status, shortfallTotal: res.shortfallTotal },
      });
      return res;
    }),

  /**
   * اقتراح الجهة للمحافظة (أتمتة ٤): أكثرُ الجهات إسناداً للمنطقة في هذا الفرع خلال ٩٠ يوماً + أجرة المنطقة —
   * «المستخدم يعدّل لا يبتدئ»؛ `null` بصدقٍ بلا تاريخ. بلا فرعٍ محدَّد (أدمن بلا فرع) لا اقتراح.
   */
  suggestPartyForZone: deliveryReadProcedure
    .input(z.object({ governorate: z.enum(GOVERNORATE_IDS), branchId: z.number().int().positive().nullish() }))
    .query(({ input, ctx }) => {
      const branchId = effectiveBranch(ctx, input.branchId);
      if (!(branchId > 0)) return null;
      return withTx((tx) => suggestPartyForZoneTx(tx, { governorate: input.governorate, branchId }));
    }),

  /**
   * أعلامُ الطرح التدريجيّ التي تحكم واجهةَ التوصيل (Codex #1012 P1/P2) — تُشتقّ من البيئة على الخادم
   * (`server/config/rolloutFlags`) فتصل العميلَ بدل أن يخمّنها: (١) `posDeliveryMode` — بلا ON لا يُعرَض
   * مفتاحُ «توصيل» في الكاشير (الافتراض OFF = وضعٌ واحد كما وثّق السجلّ)؛ (٢) `courierLedgerDerived` —
   * بلا ON تعرض لوحةُ الجهات «نقد بيده» من المخزَّن (`currentBalance`) لا من الدفتر، مطابقاً لمصدر `net`.
   * بوّابةُ `store:READ` تكفي: يملكها كلُّ مشغّلي الكاشير/الاستقبال/التوصيل، فلا فِعلَ ولا رقمَ حسّاس هنا.
   */
  deliveryUiFlags: deliveryReadProcedure.query(() => ({
    posDeliveryMode: rolloutMode("posDeliveryMode") === "ON",
    courierLedgerDerived: rolloutMode("courierLedgerDerived") === "ON",
  })),

  // ─── التحوّلات ───
  initiateExternalPayment: deliveryExternalPaymentProcedure
    .input(
      z.object({
        branchId: z.number().int().positive(),
        method: z.enum(["CARD", "TRANSFER", "WALLET"]),
        amount: positiveMoneyString,
        reference: z.string().trim().min(1).max(100),
        requestId: z.string().trim().min(1).max(80),
        deviceId: z.string().trim().min(1).max(64),
      }),
    )
    .mutation(({ input, ctx }) => {
      const branchId = effectiveBranch(ctx, input.branchId);
      if (!(branchId > 0)) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: appErrorMessage({
            what: "تعذّر بدء الدفع الإلكتروني للتوصيل",
            why: "حسابك غير مرتبط بفرع مُسنَد",
            doThis: "اطلب من الإدارة إسناد فرع لحسابك أو اختر الفرع قبل التحصيل",
          }),
        });
      }
      return initiateExternalPaymentAttempt(
        {
          ...input,
          method: input.method as PosExternalPaymentMethod,
          branchId,
          channel: "SALES_COLLECTION",
        },
        { userId: ctx.user.id, branchId, role: ctx.user.role },
      );
    }),

  confirmExternalPayment: deliveryExternalPaymentProcedure
    .input(
      z.object({
        branchId: z.number().int().positive(),
        attemptId: z.number().int().positive(),
        deviceId: z.string().trim().min(1).max(64),
      }),
    )
    .mutation(({ input, ctx }) => {
      const branchId = effectiveBranch(ctx, input.branchId);
      if (!(branchId > 0)) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: appErrorMessage({
            what: "تعذّر تأكيد الدفع الإلكتروني للتوصيل",
            why: "حسابك غير مرتبط بفرع مُسنَد",
            doThis: "اطلب من الإدارة إسناد فرع لحسابك أو اختر الفرع قبل التأكيد",
          }),
        });
      }
      return confirmExternalPaymentAttempt(
        {
          attemptId: input.attemptId,
          branchId,
          channel: "SALES_COLLECTION",
          deviceId: input.deviceId,
        },
        { userId: ctx.user.id, branchId, role: ctx.user.role },
      );
    }),

  // إرسال طلب جاهز عبر مندوب (يُصدر فاتورة COD + عهدة) — store=FULL بكاشير/مدير أو منح صريح.
  dispatch: deliveryCashierProcedure
    .input(
      z.object({
        workOrderId: z.number().int().positive(),
        partyId: z.number().int().positive(),
        deliveryFee: moneyStr.nullish(),
        feeCollection: z.enum(["COURIER", "COUNTER", "SHOP"]).nullish(),
        deliveryFeeTender: deliveryFeeTenderSchema.nullish(),
        recipientName: z.string().max(255).nullish(),
        recipientPhone: z.string().max(20).nullish(),
        deliveryAddress: z.string().max(1000).nullish(),
        governorate: z.string().max(60).nullish(),
        clientRequestId: z.string().trim().min(8).max(64),
        assignedUserId: z.number().int().positive().nullish(), collectCreditOnDelivery: z.boolean().optional(),
        /** إقرارُ إخراج جزءٍ من طلبٍ إخوتُه لم يجهزوا (ش٥) — يفشل مغلقاً بدونه. */
        partialDispatchConfirmed: z.boolean().optional(),
        /** رقم التتبع / المرجع الخارجي — إلزامي للشركات وتفرضه الخدمة خادمياً. */
        externalTrackingRef: z.string().trim().max(100).nullish(),
        /** ملاحظات التوصيل (اختياري). */
        notes: z.string().max(1000).nullish(),
        absorbHeldFeeDifferenceByShop: z.boolean().optional(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      // IDOR كتابة (F7 تدقيق ٢/٧): كاشير فرعٍ لا يُرسِل على جهة فرعٍ آخر (نظير حارس القراءات).
      await assertPartyInScope(input.partyId, scopedBranchOf(ctx));
      // NUMBERING-RACE (تدقيق ٢/٧): ترقيم الإرسالية يعتمد قيداً فريداً كحارس أخير — نعيد المحاولة على التصادم.
      const res = await retryOnDup(() => dispatchToDelivery(input, actorOf(ctx)));
      await logAudit(ctx, { action: "delivery.dispatch", entityType: "deliveryConsignment", entityId: res.consignmentId, newValue: { workOrderId: input.workOrderId, partyId: input.partyId, codAmount: res.codAmount } });
      return res;
    }),

  // ش١ (٥/٨): receptionQueue انتقل إلى reception.invoiceQueue (راوتر المحطة الجديد) بترقيمٍ
  // keyset وفلاتر — حُذف هنا في نفس الـPR (حارس check:orphans: نقلٌ = حذفُ القديم معاً).

  // 5/8: isnad fatura qa'ima lil-tawseel (bay' mubashir bila amr shughl).
  // بوابة كاشير الاستقبال والإدارة (deliveryCashierProcedure) لإسناد الفواتير لجهات التوصيل.
  invoiceCandidates: deliveryReadProcedure
    .input(z.object({ invoiceId: z.number().int().positive() }))
    .query(({ input, ctx }) => listShipmentInvoiceCandidates(input.invoiceId, actorOf(ctx))),

  invoiceFeeHeldPreflight: deliveryExternalPaymentProcedure
    .input(z.object({ invoiceId: z.number().int().positive() }))
    .query(({ input, ctx }) =>
      getInvoiceFeeHeldPreflight(input.invoiceId, scopedBranchOf(ctx)),
    ),

  dispatchInvoice: deliveryCashierProcedure
    .input(
      z.object({
        invoiceId: z.number().int().positive(),
        invoiceIds: z.array(z.number().int().positive()).min(1).max(30).optional(),
        partyId: z.number().int().positive(),
        deliveryFee: moneyStr.nullish(),
        feeCollection: z.enum(["COURIER", "COUNTER", "SHOP"]).nullish(),
        deliveryFeeTender: deliveryFeeTenderSchema.nullish(),
        recipientName: z.string().max(255).nullish(),
        recipientPhone: z.string().max(20).nullish(),
        deliveryAddress: z.string().max(1000).nullish(),
        governorate: z.string().max(60).nullish(),
        clientRequestId: z.string().trim().min(8).max(64),
        assignedUserId: z.number().int().positive().nullish(), collectCreditOnDelivery: z.boolean().optional(),
        /** إقرارُ إرسال جزءٍ من طلبٍ إخوتُه لم يجهزوا (ش٥) — يفشل مغلقاً بدونه. */
        partialDispatchConfirmed: z.boolean().optional(),
        /** رقم التتبع / المرجع الخارجي من شركة التوصيل (اختياري). */
        externalTrackingRef: z.string().trim().max(100).nullish(),
        /** ملاحظات التوصيل (اختياري). */
        notes: z.string().max(1000).nullish(),
        absorbHeldFeeDifferenceByShop: z.boolean().optional(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      await assertPartyInScope(input.partyId, scopedBranchOf(ctx));
      const res = await retryOnDup(async () => input.invoiceIds
        ? dispatchInvoiceShipment({ ...input, invoiceIds: input.invoiceIds }, actorOf(ctx))
        : dispatchInvoiceToDelivery(input, actorOf(ctx)));
      await logAudit(ctx, {
        action: "delivery.dispatchInvoice",
        entityType: "deliveryConsignment",
        entityId: res.consignmentId,
        newValue: {
          invoiceId: input.invoiceId, partyId: input.partyId, codAmount: res.codAmount, deliveryFee: res.deliveryFee,
          partialDispatchConfirmed: input.partialDispatchConfirmed === true,
        },
      });
      return res;
    }),

  /** إسناد سريع بالباركود (طلب متجر ORD-، أمر شغل WO-، فاتورة INV-) مع إرجاع بيانات الطباعة المباشرة */
  dispatchByBarcode: deliveryCashierProcedure
    .input(
      z.object({
        barcode: z.string().trim().min(1).max(200),
        partyId: z.number().int().positive(),
        deliveryFee: moneyStr.nullish(),
        feeCollection: z.enum(["COURIER", "COUNTER", "SHOP"]).nullish(),
        deliveryFeeTender: deliveryFeeTenderSchema.nullish(),
        assignedUserId: z.number().int().positive().nullish(), collectCreditOnDelivery: z.boolean().optional(),
        externalTrackingRef: z.string().trim().max(100).nullish(),
        clientRequestId: z.string().trim().min(8).max(64),
        partialDispatchConfirmed: z.boolean().optional(),
        deliveryAddress: z.string().max(1000).nullish(),
        governorate: z.string().max(60).nullish(),
        notes: z.string().max(1000).nullish(),
        recipientName: z.string().max(255).nullish(),
        recipientPhone: z.string().max(50).nullish(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      await assertPartyInScope(input.partyId, scopedBranchOf(ctx));
      const res = await retryOnDup(() =>
        dispatchByBarcode(
          {
            barcode: input.barcode,
            partyId: input.partyId,
            deliveryFee: input.deliveryFee,
            feeCollection: input.feeCollection,
            deliveryFeeTender: input.deliveryFeeTender,
            assignedUserId: input.assignedUserId,
            collectCreditOnDelivery: input.collectCreditOnDelivery,
            externalTrackingRef: input.externalTrackingRef,
            clientRequestId: input.clientRequestId,
            partialDispatchConfirmed: input.partialDispatchConfirmed,
            deliveryAddress: input.deliveryAddress,
            notes: input.notes,
            recipientName: input.recipientName,
            recipientPhone: input.recipientPhone,
          },
          actorOf(ctx),
        ),
      );
      await logAudit(ctx, {
        action: "delivery.dispatchByBarcode",
        entityType: "deliveryConsignment",
        entityId: res.consignmentId,
        newValue: {
          barcode: input.barcode,
          sourceType: res.sourceType,
          sourceId: res.sourceId,
          sourceNumber: res.sourceNumber,
          partyId: input.partyId,
          collectCreditOnDelivery: input.collectCreditOnDelivery,
          codAmount: res.codAmount,
          deliveryFee: res.deliveryFee,
        },
      });
      return res;
    }),

  /** تحديث رقم التتبع / المرجع الخارجي لشركة التوصيل على إرسالية موجودة. */
  updateTrackingRef: deliveryCashierProcedure
    .input(
      z.object({
        consignmentId: z.number().int().positive(),
        externalTrackingRef: z.string().trim().max(100).nullish(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const scopedBranchId = scopedBranchOf(ctx);
      const result = await withTx(async (tx) => {
        const member = (await tx.select({ leaderConsignmentId: deliveryShipmentMembers.leaderConsignmentId })
          .from(deliveryShipmentMembers).where(eq(deliveryShipmentMembers.consignmentId, input.consignmentId)).limit(1))[0];
        const consignmentId = Number(member?.leaderConsignmentId ?? input.consignmentId);
        // نقرأ معرّف الجهة أولاً ثم نقفل الجهة قبل الإرسالية، وهو ترتيب الأقفال الموحّد
        // في مسارات التوصيل. وبعد القفل نعيد التحقق من ثبات العلاقة قبل أي كتابة.
        const preview = (
          await tx
            .select({ partyId: deliveryConsignments.partyId })
            .from(deliveryConsignments)
            .where(eq(deliveryConsignments.id, consignmentId))
            .limit(1)
        )[0];
        if (!preview) {
          throw new TRPCError({
            code: "NOT_FOUND",
            message: appErrorMessage({
              what: "تعذّر تعديل الرقم المرجعي للإرسالية",
              why: `الإرسالية رقم #${input.consignmentId} غير موجودة في النظام`,
              doThis: "تحقق من رقم الإرسالية المطلوب تعديلها أو اختر إرسالية من القائمة",
            }),
          });
        }

        const party = (
          await tx
            .select({
              id: deliveryParties.id,
              partyType: deliveryParties.partyType,
              branchId: deliveryParties.branchId,
            })
            .from(deliveryParties)
            .where(eq(deliveryParties.id, Number(preview.partyId)))
            .for("update")
            .limit(1)
        )[0];
        if (!party) {
          throw new TRPCError({
            code: "NOT_FOUND",
            message: appErrorMessage({
              what: "تعذّر تعديل الرقم المرجعي للإرسالية",
              why: `جهة التوصيل رقم ${Number(preview.partyId)} لم تعد موجودة في النظام`,
              doThis: "حدّث الصفحة ثم راجع إسناد الإرسالية إلى جهة توصيل قائمة قبل تعديل البوليصة",
            }),
          });
        }
        if (
          scopedBranchId != null &&
          party.branchId != null &&
          Number(party.branchId) !== scopedBranchId
        ) {
          throw new TRPCError({
            code: "FORBIDDEN",
            message: appErrorMessage({
              what: "تعذّر تعديل الرقم المرجعي للإرسالية",
              why: "جهة التوصيل مرتبطة بفرع آخر خارج نطاق حسابك",
              doThis: "افتح الإرسالية بحساب الفرع الصحيح أو اطلب من مدير النظام تنفيذ التعديل",
            }),
          });
        }

        const cn = (
          await tx
            .select({
              id: deliveryConsignments.id,
              branchId: deliveryConsignments.branchId,
              status: deliveryConsignments.status,
              consignmentNumber: deliveryConsignments.consignmentNumber,
              partyId: deliveryConsignments.partyId,
            })
            .from(deliveryConsignments)
            .where(eq(deliveryConsignments.id, consignmentId))
            .for("update")
            .limit(1)
        )[0];
        if (!cn) {
          throw new TRPCError({
            code: "NOT_FOUND",
            message: appErrorMessage({
              what: "تعذّر تعديل الرقم المرجعي للإرسالية",
              why: `الإرسالية رقم #${input.consignmentId} غير موجودة في النظام`,
              doThis: "تحقق من رقم الإرسالية المطلوب تعديلها أو اختر إرسالية من القائمة",
            }),
          });
        }
        if (Number(cn.partyId) !== Number(party.id)) {
          throw new TRPCError({
            code: "CONFLICT",
            message: appErrorMessage({
              what: "تعذّر تعديل الرقم المرجعي للإرسالية",
              why: "تغيّرت جهة التوصيل المرتبطة بالإرسالية أثناء التعديل",
              doThis: "حدّث الصفحة ثم أعد مسح باركود البوليصة على الجهة الحالية",
            }),
          });
        }
        if (scopedBranchId != null && Number(cn.branchId) !== scopedBranchId) {
          throw new TRPCError({
            code: "FORBIDDEN",
            message: appErrorMessage({
              what: "تعذّر تعديل الرقم المرجعي للإرسالية",
              why: "الإرسالية تخصّ فرعاً آخر غير الفرع المسموح لحسابك",
              doThis: "افتح الإرسالية من حساب الفرع الصحيح أو اطلب من مدير النظام تنفيذ التعديل",
            }),
          });
        }
        // الرقم المرجعي metadata فقط: إصلاحه على صفّ ملغى/طرفي لا يعيد تنشيط الطرد ولا يمسّ
        // حالته أو عُهدته. إبقاء هذا المسار متاحاً ضروري كي يمكن تنظيف التاريخ قبل تحويل الجهة
        // من مندوب إلى شركة، مع بقاء التعديل ضمن نطاق الفرع وسجل التدقيق أدناه.
        // السماح بتفريغ رقم البوليصة على الإرساليات الملغاة لتحرير البوليصة المادية وإعادة استخدامها.
        const externalTrackingRef =
          cn.status === "CANCELLED" && !input.externalTrackingRef?.trim()
            ? null
            : requireExternalTrackingRef(party.partyType, input.externalTrackingRef);
        await assertExternalTrackingRefAvailable(
          tx,
          Number(party.id),
          externalTrackingRef,
          Number(cn.id),
        );
        try {
          await tx
            .update(deliveryConsignments)
            .set({ externalTrackingRef })
            .where(eq(deliveryConsignments.id, consignmentId));
        } catch (error) {
          rethrowExternalTrackingRefDuplicate(error, externalTrackingRef ?? "");
        }

        return { consignmentNumber: cn.consignmentNumber, externalTrackingRef };
      });

      await logAudit(ctx, {
        action: "delivery.updateTrackingRef",
        entityType: "deliveryConsignment",
        entityId: input.consignmentId,
        newValue: { externalTrackingRef: result.externalTrackingRef },
      });
      return { consignmentNumber: result.consignmentNumber };
    }),

  // تسجيل توريد (قبض الصافي) — يتطلّب وردية مفتوحة + store=FULL (النقد يدخل الدرج).
  recordRemittance: deliverySettlementProcedure
    .input(
      z.object({
        partyId: z.number().int().positive(),
        branchId: z.number().int().positive().nullish(),
        shiftType: z.enum(["RECEPTION", "RETAIL", "PRINT_SERVICES"]).optional(),
        /** ش-ISOLATION: الوردية المستلِمة للنقد صراحةً — تُلزَم حين يكون الفرع فيه أكثر من وردية مفتوحة. */
        targetShiftId: z.number().int().positive().nullish(),
        lines: z
          .array(z.object({ consignmentId: z.number().int().positive(), collectedAmount: moneyStr }))
          .min(1)
          .superRefine((lines, ctx) => {
            const seen = new Set<number>();
            lines.forEach((line, index) => {
              if (seen.has(line.consignmentId)) {
                ctx.addIssue({
                  code: z.ZodIssueCode.custom,
                  path: [index, "consignmentId"],
                  message: "الإرسالية مكررة داخل التوريد",
                });
              }
              seen.add(line.consignmentId);
            });
          }),
        countedCash: moneyStr,
        paymentMethod: z.enum(["CASH", "CARD"]).nullish(),
        reference: z.string().trim().max(100).nullish(),
        externalPaymentAttemptId: z.number().int().positive().nullish(),
        externalPaymentDeviceId: z.string().trim().max(64).nullish(),
        payments: z.array(inboundDeliveryTenderLegSchema).min(1).max(4).nullish(),
        customerOverpayCredit: z
          .object({
            invoiceId: z.number().int().positive(),
            customerId: z.number().int().positive(),
            amount: moneyStr,
          })
          .nullish(),
        allowCashRounding: z.boolean().optional(),
        settleFeesSeparately: z.boolean().nullish(),
        payRemainingFeesFromShift: z.boolean().nullish(),
        shortfall: z
          .object({
            reason: z.enum(SHORTFALL_REASONS as readonly [string, ...string[]]),
            notes: z.string().trim().max(500).nullish(),
          })
          .nullish(),
        clientRequestId: z.string().trim().min(8).max(64),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      // IDOR كتابة (F7): كاشير فرعٍ لا يُوَرِّد على جهة فرعٍ آخر.
      const party = await assertPartyInScope(input.partyId, scopedBranchOf(ctx));
      const branchId = settlementBranchOf(ctx, input.branchId, party);
      const res = await retryOnDeadlock(() => retryOnDup(() =>
        recordDeliveryRemittance(
          {
            branchId,
            partyId: input.partyId,
            lines: input.lines,
            countedCash: input.countedCash,
            requireFullShipment: true,
            shiftType: input.shiftType,
            targetShiftId: input.targetShiftId ?? null,
            paymentMethod: input.paymentMethod ?? null,
            reference: input.reference ?? null,
            externalPaymentAttemptId: input.externalPaymentAttemptId ?? null,
            externalPaymentDeviceId: input.externalPaymentDeviceId ?? null,
            payments: input.payments ?? null,
            customerOverpayCredit: input.customerOverpayCredit ?? null,
            allowCashRounding: input.allowCashRounding,
            settleFeesSeparately: input.settleFeesSeparately ?? null,
            payRemainingFeesFromShift: input.payRemainingFeesFromShift ?? null,
            shortfall: input.shortfall as
                | { reason: ShortfallReason; notes?: string | null } | null | undefined,
            clientRequestId: input.clientRequestId,
          },
          actorOf(ctx),
        ),
      ));
      await logAudit(ctx, {
        action: "delivery.remit",
        entityType: "deliveryRemittance",
        entityId: res.remittanceId,
        newValue: {
          partyId: input.partyId,
          collectedTotal: res.collectedTotal,
          feesTotal: res.feesTotal,
          netRemitted: res.netRemitted,
          shortfallTotal: res.shortfallTotal,
        },
      });
      return res;
    }),

  /**
   * **تسجيل كشف شركة التوصيل** (١٩/٨) — مستند التسوية الموحّد: سطرُه يُثبِت التسليم ثمّ
   * التحصيل ثمّ التوريد. هو المسار اليوميّ للشركات التي لا تملك بوابة مندوب (وهي الغالبة)،
   * وكان مالُها يعلق بلا مخرجٍ لأنّ ختم التسليم حصريٌّ ببوّابةٍ لا يملكونها.
   *
   * البوّابة `deliveryCashierProcedure` = **بوّابة وحدة** (`store:FULL` بأدوار كاشير/مدير)
   * لا دورٌ خام: نفس أدوار `recordRemittance` مع إلزام مفتاح الوحدة صراحةً — فلا تُضاف نقطة
   * سلطةٍ بدورٍ خامّ جديدة (حارس `check:authz`). النقد يدخل درج المستلم فعلاً فتُشترط
   * ورديّته (أو الخزينة للمدير)، وعزل الفرع بـ`assertPartyInScope` كنظيره.
   */
  recordCompanyStatement: deliverySettlementProcedure
    .input(
      z.object({
        partyId: z.number().int().positive(),
        branchId: z.number().int().positive().nullish(),
        shiftType: z.enum(["RECEPTION", "RETAIL", "PRINT_SERVICES"]).optional(),
        /** ش-ISOLATION: الوردية المستلِمة للنقد صراحةً — تُلزَم حين يكون الفرع فيه أكثر من وردية مفتوحة. */
        targetShiftId: z.number().int().positive().nullish(),
        statementNumber: z.string().trim().min(2).max(64), appendToStatement: z.boolean().optional(),
        statementDate: z.string().trim().min(8).max(10).nullish(),
        attachmentUrl: z.string().trim().max(2000).nullish().refine(
          (v) => isSafeAttachmentUrl(v, { allowPdf: true }),
          "رابط المرفق غير آمن أو بصيغة غير مدعومة.",
        ),
        deductionsTotal: moneyStr.nullish(),
        notes: z.string().trim().max(500).nullish(),
        lines: z
          .array(z.object({
            consignmentId: z.number().int().positive(),
            collectedAmount: moneyStr,
            shortfallResponsibility: z.enum(["CUSTOMER", "DELIVERY_PARTY", "COURIER_CUSTODY", "SHIPPING_FEE_ON_SHOP"]).nullish(),
            shortfallReason: z.enum(SHORTFALL_REASONS as readonly [string, ...string[]]).nullish(),
            expectedDue: moneyStr.nullish(),
            expectedProven: moneyStr.nullish(),
            zeroDeliveryConfirmed: z.boolean().optional(),
            shippingFeeOnShop: moneyStr.nullish(),
          }))
          .min(1)
          .superRefine((lines, ctx) => {
            const seen = new Set<number>();
            lines.forEach((line, index) => {
              if (seen.has(line.consignmentId)) {
                ctx.addIssue({
                  code: z.ZodIssueCode.custom,
                  path: [index, "consignmentId"],
                  message: "الإرسالية مكررة داخل الكشف",
                });
              }
              seen.add(line.consignmentId);
            });
          }),
        countedCash: moneyStr,
        paymentMethod: z.enum(["CASH", "CARD"]).nullish(),
        reference: z.string().trim().max(100).nullish(),
        externalPaymentAttemptId: z.number().int().positive().nullish(),
        externalPaymentDeviceId: z.string().trim().max(64).nullish(),
        payments: z.array(inboundDeliveryTenderLegSchema).min(1).max(4).nullish(),
        settleFeesSeparately: z.boolean().nullish(),
        payRemainingFeesFromShift: z.boolean().nullish(),
        clientRequestId: z.string().trim().min(8).max(64),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const party = await assertPartyInScope(input.partyId, scopedBranchOf(ctx));
      const branchId = settlementBranchOf(ctx, input.branchId, party);
      const res = await retryOnDeadlock(() => recordCompanyStatement({
        branchId,
        partyId: input.partyId,
        statementNumber: input.statementNumber, appendToStatement: input.appendToStatement,
        statementDate: input.statementDate ?? null,
        attachmentUrl: input.attachmentUrl ?? null,
        deductionsTotal: input.deductionsTotal ?? null,
        notes: input.notes ?? null,
        lines: input.lines,
        countedCash: input.countedCash,
        shiftType: input.shiftType,
        targetShiftId: input.targetShiftId ?? null,  // ش-ISOLATION
        paymentMethod: input.paymentMethod ?? null,
        reference: input.reference ?? null,
        externalPaymentAttemptId: input.externalPaymentAttemptId ?? null,
        externalPaymentDeviceId: input.externalPaymentDeviceId ?? null,
        payments: input.payments ?? null,
        settleFeesSeparately: input.settleFeesSeparately ?? null,
        payRemainingFeesFromShift: input.payRemainingFeesFromShift ?? null,
        clientRequestId: input.clientRequestId,
      }, actorOf(ctx)));
      await logAudit(ctx, {
        action: "delivery.companyStatement",
        entityType: "deliveryRemittance",
        entityId: res.remittanceId,
        newValue: {
          partyId: input.partyId,
          statementNumber: res.statementNumber,
          deliveriesConfirmed: res.deliveriesConfirmed,
          collectedTotal: res.collectedTotal,
          feesTotal: res.feesTotal,
          deductionsTotal: res.deductionsTotal ?? input.deductionsTotal ?? "0.00",
          earnedFeesTotal: res.earnedFeesTotal ?? "0.00",
          netRemitted: res.netRemitted,
        },
      });
      return res;
    }),

  /**
   * **خروج جماعي بيد الموظّف** (٢٢/٨) — «سلّمتُ الطرود للمندوب فعلاً»: يجعل الحالة الإدارية
   * تعكس الواقع لجهات التوصيل بلا حساب بوّابة (الغالبة إنتاجياً)، وينهي كذب طابور «مُسنَد
   * — لم يخرج». تخطٍّ مُعلَّل بلا فشل جزئي — عملية جماعية. عزل الفرع بحكم `deliveryCashierProcedure`.
   */
  staffHandover: deliveryCashierProcedure
    .input(z.object({
      consignmentIds: z.array(z.number().int().positive()).min(1).max(200),
      assignedUserId: z.number().int().positive().nullish(),
      clientRequestId: z.string().trim().min(8).max(100),
    }))
    .mutation(async ({ input, ctx }) => {
      const res = await retryOnDeadlock(() => staffHandoverConsignments(input, actorOf(ctx)));
      await logAudit(ctx, {
        action: "delivery.staffHandover",
        entityType: "deliveryConsignment",
        entityId: input.consignmentIds[0] ?? 0,
        newValue: { count: input.consignmentIds.length, moved: res.moved, skipped: res.skipped.length },
      });
      return res;
    }),

  /**
   * **وسم تعذّر التسليم بيد الموظّف** (٢٢/٨) — «أبلغتني الجهة أن الطرد متعذّر»: يُوسم FAILED
   * برسالةٍ سببها، فيُفرَز في «تعذّر التسليم» بدل الجمود في «مُسنَد». محصورٌ بلا محصَّل جزئي
   * ولا سداد كاونتري (المسار الصحيح لهما هو كشف الشركة).
   */
  staffMarkFailed: deliveryCashierProcedure
    .input(z.object({
      wholeShipment: z.boolean().optional(),
      consignmentId: z.number().int().positive(),
      reason: z.string().trim().min(2).max(500),
      clientRequestId: z.string().trim().min(8).max(100),
    }))
    .mutation(async ({ input, ctx }) => {
      const res = await retryOnDeadlock(async () => input.wholeShipment
        ? markShipmentFailed(input, actorOf(ctx))
        : staffMarkFailed(input, actorOf(ctx)));
      await logAudit(ctx, {
        action: "delivery.staffMarkFailed",
        entityType: "deliveryConsignment",
        entityId: input.consignmentId,
        newValue: { reason: input.reason },
      });
      return res;
    }),

  // ٢٢/٨ (Codex P1 #7): حُذف `recordProof` — استعمال «إثبات محض» يمرّ الآن تلقائياً عبر
  // `recordCompanyStatement` بأسطرَ صفرية وcountedCash=0 (الخادم يشتق `proofOnly` ويعيد
  // remittanceId=null). خدمة `recordDeliveryProof` تبقى مصدَّرة كنقطة API داخلية لأيّ مسار
  // خلفيّ مستقبليّ، فلا فقدَ سلوكيّ وذاكرةُ نقاطٍ يتيمةٍ تنكمش.

  /**
   * **الإثبات اليدويّ الاستثنائيّ** (٢٢/٨، نصّ المالك: «يحتاج دليلاً وموافقة مدير») — لطرد
   * لا كشف له بعد ولا بوّابة تُحرّكه: مديرٌ يوثّق دليلاً مكتوباً ويختم التسليم. يمرّ على نفس
   * جسم `confirmConsignmentDelivery` الماليّ بسلطة `MANUAL_PROOF` مدوَّنة في حدث التسليم.
   * `storeManagerProcedure` (`store=FULL` لمدير فقط) لا دورٌ خام.
   */
  /**
   * **«تم التسليم» بيد الكاشير** (٢٣/٨) — للحالة اليوميّة الشائعة: يتّصل المندوب/الشركة فيقول
   * «سلّمتُ الطرد وقبضتُ المبلغ». الكاشير يضغط زرّاً واحداً بملاحظةٍ موجزة (اسم متّصل / رقم
   * رسالة)، والمسار الماليّ نفسه نفس `confirmConsignmentDelivery`. سلطته `STAFF_CONFIRMED`
   * مدوَّنة في حدث التسليم. يُغني عن انتظار كشف الشركة أو استدعاء المدير للحالة العادية.
   */
  staffConfirm: deliveryCashierProcedure
    .input(z.object({
      wholeShipment: z.boolean().optional(),
      consignmentId: z.number().int().positive(),
      collectedAmount: moneyStr,
      evidence: z.string().trim().min(3).max(255),
      clientRequestId: z.string().trim().min(8).max(64),
        /**
         * Slice DFP1 (٣٠/٨/٢٦): سببُ العجز حين `collectedAmount < remainingOnParcel`.
         * القيمة من enum ثابت `shared/shortfallReason.ts` — الخادم يرفض عجزاً بلا سبب.
         * اختياريّ في المخطّط لأنّ التحصيل الكامل لا يحتاجه؛ الخدمة تُلزمه ديناميكياً.
         */
        shortfallReason: z.enum(SHORTFALL_REASONS as readonly [string, ...string[]]).optional(),
        handshakeOtp: z.string().trim().regex(/^\d{4}$/, "رمز التسليم السري يجب ان يتكون من 4 ارقام").optional(),
    }))
    .mutation(async ({ input, ctx }) => {
      const res = await retryOnDeadlock(async () => input.wholeShipment
        ? confirmShipmentDelivery(input, actorOf(ctx))
        : recordStaffDeliveryConfirmation(input, actorOf(ctx)));
      await logAudit(ctx, {
        action: "delivery.staffConfirm",
        entityType: "deliveryConsignment",
        entityId: input.consignmentId,
        newValue: {
          collectedAmount: input.collectedAmount,
          evidence: input.evidence,
          shortfallReason: input.shortfallReason ?? null,
          ...(input.handshakeOtp ? { handshakeOtpVerified: true } : {}),
        },
      });
      return res;
    }),

  manualProof: storeManagerProcedure
    .input(z.object({
      consignmentId: z.number().int().positive(),
      collectedAmount: moneyStr,
      evidence: z.string().trim().min(4).max(500),
      clientRequestId: z.string().trim().min(8).max(64),
      shortfallReason: z.enum(SHORTFALL_REASONS as readonly [string, ...string[]]).optional(),
    }))
    .mutation(async ({ input, ctx }) => {
      const res = await retryOnDeadlock(() => recordManualDeliveryProof(input, actorOf(ctx)));
      await logAudit(ctx, {
        action: "delivery.manualProof",
        entityType: "deliveryConsignment",
        entityId: input.consignmentId,
        newValue: {
          collectedAmount: input.collectedAmount,
          evidence: input.evidence,
          shortfallReason: input.shortfallReason ?? null,
        },
      });
      return res;
    }),

  /**
   * **صرف أجور الجهة مجمّعةً** (٢٢/٨) — قبل اليوم: صرف بالقطعة لكل إرسالية على حدة (نقرة
   * لكل طرد). بعده: كل الأجور المستحقة تُدفع بسندٍ واحد وقيود FEE_PAID لكل إرسالية.
   */
  payPartyFees: deliverySettlementProcedure
    .input(z.object({
      partyId: z.number().int().positive(),
      branchId: z.number().int().positive().nullish(),
      shiftId: z.number().int().positive(),
      consignmentIds: z.array(z.number().int().positive()).min(1).max(500).optional(),
      clientRequestId: z.string().trim().min(8).max(100),
    }))
    .mutation(async ({ input, ctx }) => {
      const party = await assertPartyInScope(input.partyId, scopedBranchOf(ctx));
      const branchId = settlementBranchOf(ctx, input.branchId, party);
      const res = await retryOnDeadlock(() => payPartyDeliveryFees({
        partyId: input.partyId,
        branchId,
        shiftId: input.shiftId,
        ...(input.consignmentIds ? { consignmentIds: input.consignmentIds } : {}),
        clientRequestId: input.clientRequestId,
      }, actorOf(ctx)));
      await logAudit(ctx, {
        action: "delivery.payPartyFees",
        entityType: "deliveryParty",
        entityId: input.partyId,
        newValue: { paidTotal: res.paidTotal, count: res.count, receiptId: res.receiptId },
      });
      return res;
    }),

  // إرجاع إرسالية (عكس بيع + مخزون + عهدة + ذمّة العميل).
  // قرار المالك (٦/٨/٢٦): **موظّف التسوية يُنفّذها** لا المدير وحده — هذه ليست «مرتجع زبون»
  // (م٧) بل بضاعةٌ لم تُسلَّم أصلاً وعادت مع المندوب، وحصرُها بالمدير كان يوقف التسوية حتى
  // يحضر. الضبط بالإفصاح: كل إرجاعٍ يُسجَّل في التدقيق باسم فاعله (logAudit أدناه)، والعملية
  // محصورةٌ بنيوياً بإرساليةٍ لم يُحصَّل منها شيء وفاتورةٍ لم يُرجَع منها سلفاً.
  //
  // القرار كان **مُعلَّقاً** (أُعيدت مؤقّتاً لـmanagerProcedure) لأنّ الفتح المباشر تركها بلا
  // عزل فرع: بخلاف remit/settle المجاورتين لا تستدعي assertPartyInScope ولا تقارن الخدمةُ
  // actor.branchId بفرع الإرسالية ⇒ كاشير فرعٍ يعكس فاتورة فرعٍ آخر ومخزونه ويسحب من درجه
  // (مراجعة Codex على PR #495). **وقد نُفِّذ الآن بالشكل الصحيح المطلوب حرفياً**:
  //   (١) بوّابة **وحدة** لا دورٍ خام: `storeFulfillProcedure` = مفتاح `store=FULL` (قالب
  //       الكاشير يملكه والمنح/التقييد الصريح يُطاع) + فرعٌ مُسنَد إلزاميّ ⇒ authz-guard أخضر.
  //   (٢) فحص ملكية الفرع **داخل** `returnConsignment` قبل الردّ الـidempotent وقبل المعاملة
  //       المدمِّرة (الجهة تُشتقّ من الإرسالية لا من المدخل، فلا يحميها حارسٌ راوتريّ).
  // تمهيدُ إرجاع الإرسالية صار عبر المنتقي الموحَّد: `refundRails.preflight` بنوع `CONSIGNMENT_RETURN`
  // (نفسُ `consignmentReturnPreflight` + بوّابةُ وحدةٍ لكلّ نوع) — حُذف الإجراءُ المكرَّر هنا (م٢ ق١٠ب).
  returnConsignment: storeFulfillProcedure
    .input(z.object({
      wholeShipment: z.boolean().optional(),
      consignmentId: z.number().int().positive(),
      clientRequestId: z.string().trim().min(8).max(64),
      // اختياري: يُلزَم فقط حين يتعدّد الدرج المفتوح بالفرع ليردّ منه العربون فعلياً.
      refundShiftId: z.number().int().positive().optional(),
      // ١٨/٨: سبب رجوع الطرد — تفرضه الخدمة حين يكون الطرد بيد السائق قبل إرجاعه.
      returnReason: z.string().trim().min(2).max(255).optional(),
      workOrderDisposition: z.enum(["RETURN_TO_READY", "CANCEL_FINAL"]).optional(),
      onlineOrderDisposition: z.enum(["RETURN_TO_PROCESSING", "CANCEL_FINAL"]).optional(),
      cashBucket: z.enum(["DRAWER", "TREASURY"]).optional(),
      courierReturnTripFee: z
        .object({
          earnForCourier: z.boolean(),
          borneBy: z.enum(["SHOP", "CUSTOMER_HELD"]).optional(),
        })
        .nullish(),
    }))
    .mutation(async ({ input, ctx }) => {
      const res = await retryOnDeadlock(async () => input.wholeShipment
        ? returnShipment({ ...input, reason: input.returnReason ?? "", courierReturnTripFee: input.courierReturnTripFee ?? null }, actorOf(ctx))
        : returnConsignment(input.consignmentId, {
        ...actorOf(ctx),
        clientRequestId: input.clientRequestId,
        refundShiftId: input.refundShiftId ?? null,
        returnReason: input.returnReason ?? null,
        workOrderDisposition: input.workOrderDisposition ?? null,
        onlineOrderDisposition: input.onlineOrderDisposition ?? null,
        cashBucket: input.cashBucket ?? null,
        courierReturnTripFee: input.courierReturnTripFee ?? null,
      }));
      await logAudit(ctx, { action: "delivery.return", entityType: "deliveryConsignment", entityId: input.consignmentId, newValue: { invoiceId: (res as { invoiceId?: number }).invoiceId } });
      return res;
    }),

  /** استلام مرتجع سريع بالباركود (CN-، أو الرقم الخارجي، أو INV-، أو ORD-، أو WO-) */
  returnByBarcode: storeFulfillProcedure
    .input(
      z.object({
        barcode: z.string().trim().min(1).max(200),
        returnReason: z.string().trim().min(2).max(255).optional(),
        workOrderDisposition: z.enum(["RETURN_TO_READY", "CANCEL_FINAL"]).optional(),
        onlineOrderDisposition: z.enum(["RETURN_TO_PROCESSING", "CANCEL_FINAL"]).optional(),
        cashBucket: z.enum(["DRAWER", "TREASURY"]).optional(),
        refundShiftId: z.number().int().positive().optional(),
        clientRequestId: z.string().trim().min(8).max(64),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const res = await retryOnDeadlock(() =>
        returnByBarcode(
          {
            barcode: input.barcode,
            returnReason: input.returnReason,
            workOrderDisposition: input.workOrderDisposition ?? null,
            onlineOrderDisposition: input.onlineOrderDisposition ?? null,
            cashBucket: input.cashBucket ?? null,
            refundShiftId: input.refundShiftId,
            clientRequestId: input.clientRequestId,
          },
          actorOf(ctx),
        ),
      );
      await logAudit(ctx, {
        action: "delivery.returnByBarcode",
        entityType: "deliveryConsignment",
        entityId: res.consignmentId,
        newValue: {
          barcode: input.barcode,
          consignmentNumber: res.consignmentNumber,
          invoiceId: res.invoiceId,
          reversed: res.reversed,
        },
      });
      return res;
    }),

  /**
   * **إعلانُ رجوع طرد** — الشركةُ تقول «راجعٌ إليكم» قبل أن يصل (0246).
   *
   * `storeFulfillProcedure` كنظيره `returnConsignment`: كلاهما يمسّ تعرّضَ جهة التوصيل.
   * لكنّ هذا **لا يمسّ مخزوناً ولا فاتورةً ولا نقداً** — فلا يلزمه درجٌ ولا وردية.
   */
  declareReturn: storeFulfillProcedure
    .input(z.object({
      consignmentId: z.number().int().positive(),
      wholeShipment: z.boolean().optional(),
      reason: z.string().trim().min(3).max(500),
      /** رقمُ كشف الشركة الذي أُعلن فيه الرجوع — توثيقيّ. */
      statementNumber: z.string().trim().max(64).optional(),
      clientRequestId: z.string().trim().min(8).max(64).optional(),
    }))
    .mutation(async ({ input, ctx }) => {
      const declaration = {
        consignmentId: input.consignmentId,
        reason: input.reason,
        statementNumber: input.statementNumber ?? null,
        clientRequestId: input.clientRequestId ?? null,
      };
      const res = input.wholeShipment
        ? await retryOnDeadlock(() => declareShipmentReturn(declaration, actorOf(ctx)))
        : await retryOnDeadlock(() => declareConsignmentReturn(declaration, actorOf(ctx)));
      await logAudit(ctx, {
        action: "delivery.declareReturn",
        entityType: "deliveryConsignment",
        entityId: input.consignmentId,
        newValue: { reason: input.reason, statementNumber: input.statementNumber ?? null, wholeShipment: input.wholeShipment ?? false },
      });
      return { ...res, releasedExposure: "releasedExposure" in res ? res.releasedExposure : undefined };
    }),

  /** D1 (PR #5): التراجع عن إعلان رجوع طردٍ (أو شحنة مجمّعة) سُجِّل بالخطأ قبل استلامه فعلياً. */
  retractDeclaredReturn: storeFulfillProcedure
    .input(
      z.object({
        consignmentId: z.number().int().positive(),
        wholeShipment: z.boolean().optional(),
        reason: z.string().trim().min(3).max(500),
        clientRequestId: z.string().trim().min(8).max(64).optional(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const payload = {
        consignmentId: input.consignmentId,
        reason: input.reason,
        clientRequestId: input.clientRequestId ?? null,
      };
      const res = input.wholeShipment
        ? await retryOnDeadlock(() => retractShipmentDeclaredReturn(payload, actorOf(ctx)))
        : await retryOnDeadlock(() => retractDeclaredReturn(payload, actorOf(ctx)));
      await logAudit(ctx, {
        action: "delivery.retractDeclaredReturn",
        entityType: "deliveryConsignment",
        entityId: input.consignmentId,
        newValue: { reason: input.reason, wholeShipment: input.wholeShipment ?? false },
      });
      return res;
    }),

  /** عكس سند توريد توصيل موثّق (مدير/مالك) مع إعادة الإرساليات وتحرير رقم كشف الشركة. */
  reverseRemittance: deliveryManagerProcedure
    .input(
      z.object({
        remittanceId: z.number().int().positive(),
        reason: z.string().trim().min(3).max(500),
        clientRequestId: z.string().trim().min(8).max(64),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const res = await retryOnDeadlock(() =>
        reverseDeliveryRemittance(input, actorOf(ctx)),
      );
      await logAudit(ctx, {
        action: "delivery.reverseRemittance",
        entityType: "deliveryRemittance",
        entityId: input.remittanceId,
        newValue: { reason: input.reason },
      });
      return res;
    }),

  /** عكس كشف إثبات صفري (بلا سند توريد نقدي) لتحرير رقم الكشف والإرساليات المرتبطة. */
  reverseStatementProof: deliveryManagerProcedure
    .input(
      z.object({
        statementId: z.number().int().positive(),
        reason: z.string().trim().min(3).max(500),
        clientRequestId: z.string().trim().min(8).max(64).optional(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const res = await retryOnDeadlock(() =>
        reverseCompanyStatementProof(input, actorOf(ctx)),
      );
      await logAudit(ctx, {
        action: "delivery.reverseStatementProof",
        entityType: "deliveryCompanyStatement",
        entityId: input.statementId,
        newValue: { reason: input.reason },
      });
      return res;
    }),

  /** تعديل أجرة الإرسالية وطريقة تحمّلها (على المكتبة SHOP أو يقبضها المندوب COURIER) قبل التسوية المالية. */
  updateConsignmentFee: deliveryCashierProcedure
    .input(
      z.object({
        consignmentId: z.number().int().positive(),
        deliveryFee: moneyStr,
        feeCollection: z.enum(["COURIER", "SHOP"]),
        reason: z.string().trim().max(300).nullish(),
        managerApproval: managerApprovalSchema.optional(),
        clientRequestId: z.string().trim().min(8).max(64),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const db = getDb();
      const [cnPreview] = db
        ? await db
            .select({ branchId: deliveryConsignments.branchId })
            .from(deliveryConsignments)
            .where(eq(deliveryConsignments.id, input.consignmentId))
            .limit(1)
        : [];
      const targetBranchId = Number(
        cnPreview?.branchId ?? scopedBranchOf(ctx) ?? ctx.user.branchId ?? 0,
      );
      let approvedBy: number | null = null;
      if (input.managerApproval) {
        approvedBy = await verifyManagerApproval(
          input.managerApproval,
          ctx,
          targetBranchId > 0 ? targetBranchId : undefined,
        );
      }
      const actor = {
        ...actorOf(ctx),
        canWaiveShipping: canUserWaiveDeliveryFee(ctx.user) || approvedBy != null,
      };
      const res = await retryOnDeadlock(() =>
        updateConsignmentFee(
          {
            consignmentId: input.consignmentId,
            deliveryFee: input.deliveryFee,
            feeCollection: input.feeCollection,
            reason: input.reason ?? null,
            clientRequestId: input.clientRequestId,
          },
          actor,
        ),
      );
      await logAudit(ctx, {
        action: "delivery.updateConsignmentFee",
        entityType: "deliveryConsignment",
        entityId: input.consignmentId,
        newValue: {
          deliveryFee: res.deliveryFee,
          feeCollection: res.feeCollection,
          reason: input.reason ?? null,
          ...(approvedBy != null ? { approvedByManagerId: approvedBy } : {}),
        },
      });
      return res;
    }),

  /** D3 (PR #5): التراجع الذري عن تأكيد تسليم إرسالية مستقلة أُكّدت بالخطأ (مدير/مالك). */
  undoDeliveryConfirmation: deliveryManagerProcedure
    .input(
      z.object({
        consignmentId: z.number().int().positive(),
        reason: z.string().trim().min(5).max(500),
        clientRequestId: z.string().trim().min(8).max(64).optional(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      return retryOnDeadlock(() =>
        undoDeliveryConfirmation(
          {
            consignmentId: input.consignmentId,
            reason: input.reason,
            clientRequestId: input.clientRequestId ?? null,
          },
          {
            ...actorOf(ctx),
            isOwner: Boolean((ctx.user as { isOwner?: boolean }).isOwner),
          },
        ),
      );
    }),

  /** E3 (PR #5): معاينة وتنفيذ تسوية ذمم العملاء التاريخية العالقة لفواتير مستحصلة عبر التوصيل (مالك فقط). */
  reconcileCustomerAr: ownerProcedure
    .input(
      z.object({
        dryRun: z.boolean().default(true),
        branchId: z.number().int().positive().nullish(),
        customerId: z.number().int().positive().nullish(),
        consignmentIds: z.array(z.number().int().positive()).max(500).optional(),
        reason: z.string().trim().max(500).optional(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      return retryOnDeadlock(() =>
        reconcileDeliveryCustomerAr(
          {
            dryRun: input.dryRun,
            branchId: input.branchId ?? null,
            customerId: input.customerId ?? null,
            consignmentIds: input.consignmentIds,
            reason: input.reason,
          },
          {
            userId: ctx.user.id,
            branchId: ctx.user.branchId != null ? Number(ctx.user.branchId) : 0,
            isOwner: Boolean((ctx.user as { isOwner?: boolean }).isOwner),
          },
        ),
      );
    }),

  // الجهة تدفع عجزاً نقداً — يتطلّب وردية + store=FULL.
  settle: deliverySettlementProcedure
    .input(
      z.object({
        partyId: z.number().int().positive(),
        branchId: z.number().int().positive().nullish(),
        amount: moneyStr,
        shiftType: z.enum(["RECEPTION", "RETAIL", "PRINT_SERVICES"]).optional(),
        /** ش-ISOLATION: الوردية المستلِمة للنقد صراحةً — تُلزَم حين يكون الفرع فيه أكثر من وردية مفتوحة. */
        targetShiftId: z.number().int().positive().nullish(),
        paymentMethod: z.enum(["CASH", "CARD"]).nullish(),
        reference: z.string().trim().max(100).nullish(),
        externalPaymentAttemptId: z.number().int().positive().nullish(),
        externalPaymentDeviceId: z.string().trim().max(64).nullish(),
        payments: z.array(inboundDeliveryTenderLegSchema).min(1).max(4).nullish(),
        notes: z.string().max(500).nullish(),
        clientRequestId: z.string().trim().min(8).max(64),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      // IDOR كتابة (F7): كاشير فرعٍ لا يُسوّي عهدة جهة فرعٍ آخر (وإلا يُحوّل نقدها لدرجه ويصفّر عهدتها).
      const party = await assertPartyInScope(input.partyId, scopedBranchOf(ctx));
      const branchId = settlementBranchOf(ctx, input.branchId, party);
      const res = await retryOnDup(() =>
        settleDeliveryBalance(
          {
            branchId,
            partyId: input.partyId,
            amount: input.amount,
            shiftType: input.shiftType,
            targetShiftId: input.targetShiftId ?? null,
            paymentMethod: input.paymentMethod ?? null,
            reference: input.reference ?? null,
            externalPaymentAttemptId: input.externalPaymentAttemptId ?? null,
            externalPaymentDeviceId: input.externalPaymentDeviceId ?? null,
            payments: input.payments ?? null,
            notes: input.notes,
            clientRequestId: input.clientRequestId,
          },
          actorOf(ctx),
        ),
      );
      await logAudit(ctx, { action: "delivery.settle", entityType: "deliveryParty", entityId: input.partyId, newValue: { amount: input.amount } });
      return res;
    }),

  convertShortfallToAdvance: deliveryManagerProcedure
    .input(
      z.object({
        partyId: z.number().int().positive(),
        branchId: z.number().int().positive().nullish(),
        amount: positiveMoneyString,
        monthlyDeduction: positiveMoneyString.nullish(),
        reason: z.string().trim().min(3).max(255),
        clientRequestId: z.string().trim().min(8).max(64),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const party = await assertPartyInScope(input.partyId, scopedBranchOf(ctx));
      const branchId = settlementBranchOf(ctx, input.branchId, party);
      return retryOnDeadlock(() =>
        retryOnDup(() =>
          convertDeliveryShortfallToAdvance(
            {
              userId: ctx.user.id,
              branchId,
              role: ctx.user.role,
              isOwner: ctx.user.isOwner === true,
            },
            {
              partyId: input.partyId,
              branchId,
              amount: input.amount,
              monthlyDeduction: input.monthlyDeduction ?? null,
              reason: input.reason,
              clientRequestId: input.clientRequestId,
            },
          ),
        ),
      );
    }),

  // ينشئ طلب شطب صفر الأثر. لا يتغير رصيد/إرسالية/فاتورة قبل اعتماد مراجع مستقل مخول.
  writeOff: deliveryAdminProcedure
    .input(deliveryWriteOffInput)
    .mutation(async ({ input, ctx }) => {
      const party = await assertPartyInScope(input.partyId, scopedBranchOf(ctx));
      const branchId = settlementBranchOf(ctx, input.branchId, party);
      const res = await retryOnDeadlock(() => requestDeliveryCodWriteOff({
        requestKey: input.clientRequestId,
        branchId,
        partyId: input.partyId,
        amount: input.amount,
        reason: input.reason,
        evidenceNote: input.evidenceNote,
        attachmentUrl: input.attachmentUrl,
        consignmentId: input.consignmentId,
      }, governanceActorOf(ctx)));
      await logAudit(ctx, {
        action: "delivery.writeOffRequest",
        entityType: "deliveryCodWriteOffRequest",
        entityId: res.id,
        newValue: {
          partyId: input.partyId,
          amount: input.amount,
          reason: input.reason,
          evidenceNote: input.evidenceNote ?? null,
          attachmentUrl: input.attachmentUrl ?? null,
          consignmentId: input.consignmentId ?? null,
        },
      });
      return res;
    }),

  listWriteOffRequests: deliveryManagerProcedure
    .input(z.object({
      status: z.enum(["PENDING", "APPROVED", "REJECTED", "STALE"]).optional(),
      branchId: z.number().int().positive().optional(),
    }).optional())
    .query(({ input, ctx }) => listDeliveryCodWriteOffRequests(governanceActorOf(ctx), input)),

  approveWriteOffRequest: deliveryManagerProcedure
    .input(z.object({
      id: z.number().int().positive(),
      expectedVersion: z.number().int().positive(),
      decisionKey: z.string().trim().min(8).max(120),
      reviewNote: z.string().trim().max(500).nullish(),
    }))
    .mutation(async ({ input, ctx }) => {
      const res = await retryOnDeadlock(() => approveDeliveryCodWriteOff(input, governanceActorOf(ctx)));
      await logAudit(ctx, {
        action: "delivery.writeOffApprove",
        entityType: "deliveryCodWriteOffRequest",
        entityId: input.id,
        newValue: { expectedVersion: input.expectedVersion, decisionKey: input.decisionKey },
      });
      return res;
    }),

  rejectWriteOffRequest: deliveryManagerProcedure
    .input(z.object({
      id: z.number().int().positive(),
      expectedVersion: z.number().int().positive(),
      decisionKey: z.string().trim().min(8).max(120),
      reason: z.string().trim().min(3).max(500),
    }))
    .mutation(async ({ input, ctx }) => {
      const res = await rejectDeliveryCodWriteOff(input, governanceActorOf(ctx));
      await logAudit(ctx, {
        action: "delivery.writeOffReject",
        entityType: "deliveryCodWriteOffRequest",
        entityId: input.id,
        newValue: { expectedVersion: input.expectedVersion, reason: input.reason },
      });
      return res;
    }),

  cancelWriteOffRequest: deliveryManagerProcedure
    .input(z.object({
      id: z.number().int().positive(),
      expectedVersion: z.number().int().positive(),
      decisionKey: z.string().trim().min(8).max(120),
      reason: z.string().trim().min(3).max(500),
    }))
    .mutation(async ({ input, ctx }) => {
      const res = await cancelDeliveryCodWriteOffRequest(input, governanceActorOf(ctx));
      await logAudit(ctx, {
        action: "delivery.writeOffCancel",
        entityType: "deliveryCodWriteOffRequest",
        entityId: input.id,
        newValue: { expectedVersion: input.expectedVersion, reason: input.reason },
      });
      return res;
    }),

  // استرداد عجز مشطوب (٩/٨) — نقدٌ عاد بعد شطبه (لم يكن له أي مسار: settle يرفض تجاوز العهدة
  // الصفرية والتوريد يرفض الإرسالية المغلقة). يعكس الخسارة ويُدخل النقد الدرج. بوّابة مُبوَّبة
  // بوحدة (store FULL + manager) لا دوراً خاماً — نمط authz-guard المعتمد للنقاط الجديدة.
  /**
   * (Tier-1 #1، ٢٥/٨) قائمةُ رسائل outbox المستنفَدة (DEAD_LETTER) — أدمن فقط. تُعرَض في شاشة
   * صحّة النظام كي لا تختفي محاولاتُ الإشعار السامّة صامتاً بلا اكتشاف.
   */
  listDeadLetterOutbox: deliveryAdminProcedure
    .input(z.object({ limit: z.number().int().positive().max(200).default(50) }).optional())
    .query(async ({ input }) => {
      const db = getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "قاعدة البيانات غير متاحة" });
      const limit = input?.limit ?? 50;
      const rows = await db.select({
        id: deliveryOutbox.id,
        eventId: deliveryOutbox.eventId,
        topic: deliveryOutbox.topic,
        attempts: deliveryOutbox.attempts,
        lastError: deliveryOutbox.lastError,
        deadLetteredAt: deliveryOutbox.deadLetteredAt,
        createdAt: deliveryOutbox.createdAt,
      }).from(deliveryOutbox)
        .where(eq(deliveryOutbox.status, "DEAD_LETTER"))
        .orderBy(desc(deliveryOutbox.deadLetteredAt))
        .limit(limit);
      return rows;
    }),

  /**
   * إعادةُ صفٍّ إلى الطابور بعد إصلاح السبب الجذريّ — تصفير `attempts` و`status='PENDING'`.
   * إجراءٌ إداريّ صريح لأنّ إعادة صفٍّ سامٍّ بلا إصلاحٍ تعيده إلى DEAD_LETTER بعد ~٥٠ دقيقة.
   */
  requeueDeadLetter: deliveryAdminProcedure
    .input(z.object({ id: z.number().int().positive() }))
    .mutation(async ({ input, ctx }) => {
      const db = getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "قاعدة البيانات غير متاحة" });
      const res = await db.update(deliveryOutbox).set({
        status: "PENDING",
        attempts: 0,
        deadLetteredAt: null,
        availableAt: dsql`NOW()`,
        lastError: null,
      }).where(and(eq(deliveryOutbox.id, input.id), eq(deliveryOutbox.status, "DEAD_LETTER")));
      await logAudit(ctx, { action: "delivery.requeueDeadLetter", entityType: "deliveryOutbox", entityId: input.id, newValue: null });
      return { requeued: (res as unknown as { affectedRows?: number }).affectedRows ?? 0 };
    }),

  recoverWriteOff: deliveryCashierProcedure
    .input(
      z.object({
        partyId: z.number().int().positive(),
        branchId: z.number().int().positive().nullish(),
        amount: moneyStr,
        shiftType: z.enum(["RECEPTION", "RETAIL", "PRINT_SERVICES"]).optional(),
        /** ش-ISOLATION: الوردية المستلِمة للنقد المستردّ صراحةً — تُلزَم حين يكون الفرع فيه أكثر من وردية مفتوحة. */
        targetShiftId: z.number().int().positive().nullish(),
        notes: z.string().max(500).nullish(),
        clientRequestId: z.string().trim().min(8).max(64),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const party = await assertPartyInScope(input.partyId, scopedBranchOf(ctx));
      const branchId = settlementBranchOf(ctx, input.branchId, party);
      // retryOnDup (مراجعة نهائية ١٠/٨): كنظير settle — إعادة محاولة idempotent على سباق المفتاح.
      const res = await retryOnDup(() => recoverDeliveryWriteOff({ branchId, partyId: input.partyId, amount: input.amount, shiftType: input.shiftType, targetShiftId: input.targetShiftId ?? null, notes: input.notes, clientRequestId: input.clientRequestId }, actorOf(ctx)));
      await logAudit(ctx, { action: "delivery.recoverWriteOff", entityType: "deliveryParty", entityId: input.partyId, newValue: { amount: input.amount } });
      return res;
    }),

  // ─── قواعد عمولة المندوب (Slice G، ٢٩/٨/٢٦) ─── بلاغ المالك: «محاسبياً لا تتم التسوية على
  // المندوب والشركة يجب أن يكون كل شيء مؤتمتاً تلقائياً». هذه الطبقة الأولى: إدخال القاعدة
  // ومعاينة العمولة لكلّ إرسالية. القيدُ المحاسبيّ التلقائيّ يأتي في Slice I بعد إذن المالك.
  listCommissionRules: deliveryManagerProcedure
    .input(z.object({ partyId: z.number().int().positive() }))
    .query(async ({ input, ctx }) => {
      await assertPartyInScope(input.partyId, scopedBranchOf(ctx));
      const db = getDb();
      if (!db) return [];
      return db.transaction(async (tx) => {
        const { listCommissionRulesForParty } = await import("../services/delivery/commissionRules");
        return listCommissionRulesForParty(tx as never, input.partyId);
      });
    }),

  saveCommissionRule: deliveryManagerProcedure
    .input(
      z.object({
        id: z.number().int().positive().nullish(),
        partyId: z.number().int().positive().nullish(),
        ruleType: z.enum(["FLAT_PER_DELIVERY", "PERCENT_OF_FEE", "PERCENT_OF_ORDER", "HYBRID"]),
        flatAmount: moneyStr.nullish(),
        percentValue: z.string().regex(/^\d+(\.\d{1,2})?$/).nullish(),
        minGuarantee: moneyStr.nullish(),
        maxCap: moneyStr.nullish(),
        isActive: z.boolean().optional(),
        notes: z.string().max(500).nullish(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const scopedBranchId = scopedBranchOf(ctx);
      const { getCommissionRuleById, saveCommissionRule } = await import("../services/delivery/commissionRules");
      if (input.id != null) {
        const existing = await getCommissionRuleById(input.id);
        if (!existing) {
          throw new TRPCError({
            code: "NOT_FOUND",
            message: appErrorMessage({
              what: "قاعدة العمولة غير موجودة",
              why: "لم يتم العثور على سجل قاعدة العمولة المطلوب تعديله",
              doThis: "حدث الصفحة وتحقق من بقاء القاعدة قبل إعادة المحاولة",
            }),
          });
        }
        if (scopedBranchId != null) {
          if (existing.partyId == null || (existing.branchId != null && Number(existing.branchId) !== scopedBranchId)) {
            throw new TRPCError({
              code: "FORBIDDEN",
              message: appErrorMessage({
                what: "لا صلاحية لتعديل قاعدة العمولة",
                why: "هذه القاعدة عامة للشركة أو تابعة لفرع آخر خارج نطاق فرعك",
                doThis: "عدل قواعد جهات التوصيل المخصصة لفرعك فقط أو راجع الإدارة العامة",
              }),
            });
          }
          const existingParty = await assertPartyInScope(Number(existing.partyId), scopedBranchId);
          if (existingParty.branchId == null) {
            throw new TRPCError({
              code: "FORBIDDEN",
              message: appErrorMessage({
                what: "لا صلاحية لتعديل عمولة جهة توصيل مشتركة",
                why: "جهة التوصيل المشتركة بين الفروع تدار قواعد عمولتها مركزيا من الإدارة العامة",
                doThis: "اطلب تعديل القاعدة من المدير العام أو المالك",
              }),
            });
          }
        }
      }
      let ruleBranchId: number | null = null;
      if (input.partyId == null) {
        if (scopedBranchId != null) {
          throw new TRPCError({
            code: "FORBIDDEN",
            message: appErrorMessage({
              what: "لا صلاحية لإدارة قواعد العمولة العامة",
              why: "القواعد الافتراضية العامة تسري على جميع الفروع ومقصورة على الإدارة العامة",
              doThis: "اختر جهة توصيل مخصصة لفرعك أو اطلب من الإدارة العامة ضبط القاعدة الافتراضية",
            }),
          });
        }
      } else {
        const party = await assertPartyInScope(input.partyId, scopedBranchId);
        if (scopedBranchId != null && party.branchId == null) {
          throw new TRPCError({
            code: "FORBIDDEN",
            message: appErrorMessage({
              what: "لا صلاحية لضبط عمولة جهة توصيل مشتركة",
              why: "جهة التوصيل هذه مشتركة على مستوى الشركة وتدار قواعدها مركزيا",
              doThis: "اختر جهة توصيل تابعة لفرعك أو راجع الإدارة العامة",
            }),
          });
        }
        ruleBranchId = party.branchId != null ? Number(party.branchId) : null;
      }
      const res = await saveCommissionRule({ ...input, branchId: ruleBranchId });
      await logAudit(ctx, {
        action: input.id ? "delivery.updateCommissionRule" : "delivery.createCommissionRule",
        entityType: "courierCommissionRule",
        entityId: res.id,
        newValue: { ...input, branchId: ruleBranchId } as never,
      });
      return res;
    }),

  deleteCommissionRule: deliveryManagerProcedure
    .input(z.object({ id: z.number().int().positive() }))
    .mutation(async ({ input, ctx }) => {
      const scopedBranchId = scopedBranchOf(ctx);
      const { deleteCommissionRule, getCommissionRuleById } = await import("../services/delivery/commissionRules");
      const existing = await getCommissionRuleById(input.id);
      if (!existing) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: appErrorMessage({
            what: "قاعدة العمولة غير موجودة",
            why: "لم يتم العثور على سجل قاعدة العمولة المطلوب حذفه",
            doThis: "حدث الصفحة وتحقق من السجلات الحالية",
          }),
        });
      }
      if (scopedBranchId != null) {
        if (existing.partyId == null || (existing.branchId != null && Number(existing.branchId) !== scopedBranchId)) {
          throw new TRPCError({
            code: "FORBIDDEN",
            message: appErrorMessage({
              what: "لا صلاحية لحذف قاعدة العمولة",
              why: "هذه القاعدة عامة للشركة أو تابعة لفرع آخر خارج نطاق صلاحياتك",
              doThis: "احذف قواعد جهات التوصيل التابعة لفرعك فقط أو راجع الإدارة العامة",
            }),
          });
        }
        const existingParty = await assertPartyInScope(Number(existing.partyId), scopedBranchId);
        if (existingParty.branchId == null) {
          throw new TRPCError({
            code: "FORBIDDEN",
            message: appErrorMessage({
              what: "لا صلاحية لحذف عمولة جهة توصيل مشتركة",
              why: "قواعد الجهات المشتركة بين الفروع تدار مركزيا من الإدارة العامة",
              doThis: "اطلب الحذف من المدير العام أو المالك",
            }),
          });
        }
      }
      const res = await deleteCommissionRule(input.id);
      await logAudit(ctx, { action: "delivery.deleteCommissionRule", entityType: "courierCommissionRule", entityId: input.id, newValue: null });
      return res;
    }),

  previewCommission: deliveryReadProcedure
    .input(z.object({ partyId: z.number().int().positive(), deliveryFee: z.number(), orderTotal: z.number() }))
    .query(async ({ input, ctx }) => {
      await assertPartyInScope(input.partyId, scopedBranchOf(ctx));
      const db = getDb();
      if (!db) return null;
      return db.transaction(async (tx) => {
        const { previewCommission } = await import("../services/delivery/commissionRules");
        return previewCommission(tx as never, input.partyId, input.deliveryFee, input.orderTotal);
      });
    }),

  // ─── قواعد تسعير التوصيل بالمنطقة (Slice I، ٢٩/٨/٢٦) ─── الجدول والحسابيّة موجودان
  // منذ Slice 7 (هجرة 0279)، هذه الطبقة تُغلق الفجوة بواجهةٍ إدارية للمدير.
  listZones: deliveryReadProcedure.query(async () => {
    const db = getDb();
    if (!db) return [];
    return db.transaction(async (tx) => {
      const { listDeliveryZones } = await import("../services/delivery/pricingRules");
      return listDeliveryZones(tx as never);
    });
  }),

  listPricingRules: deliveryReadProcedure
    .input(z.object({ zoneId: z.number().int().positive() }))
    .query(async ({ input }) => {
      const db = getDb();
      if (!db) return [];
      return db.transaction(async (tx) => {
        const { listPricingRulesForZone } = await import("../services/delivery/pricingRules");
        return listPricingRulesForZone(tx as never, input.zoneId);
      });
    }),

  saveZone: deliveryAdminProcedure
    .input(
      z.object({
        id: z.number().int().positive().nullish(),
        code: z.string().min(1).max(60),
        name: z.string().min(1).max(120),
        preferredBranchId: z.number().int().positive().nullish(),
        isActive: z.boolean().optional(),
        displayOrder: z.number().int().min(0).optional(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const { saveDeliveryZone } = await import("../services/delivery/pricingRules");
      const res = await saveDeliveryZone(input);
      await logAudit(ctx, { action: input.id ? "delivery.updateZone" : "delivery.createZone", entityType: "deliveryZone", entityId: res.id, newValue: input as never });
      return res;
    }),

  deleteZone: deliveryAdminProcedure
    .input(z.object({ id: z.number().int().positive() }))
    .mutation(async ({ input, ctx }) => {
      const { deleteDeliveryZone } = await import("../services/delivery/pricingRules");
      const res = await deleteDeliveryZone(input.id);
      await logAudit(ctx, { action: "delivery.deleteZone", entityType: "deliveryZone", entityId: input.id, newValue: null });
      return res;
    }),

  savePricingRule: deliveryAdminProcedure
    .input(
      z.object({
        id: z.number().int().positive().nullish(),
        zoneId: z.number().int().positive(),
        ruleType: z.enum(["FLAT_FEE", "PER_KM", "WEIGHT"]),
        baseFee: moneyStr,
        perKmFee: moneyStr.nullish(),
        perKgFee: moneyStr.nullish(),
        minFee: moneyStr.nullish(),
        maxFee: moneyStr.nullish(),
        isActive: z.boolean().optional(),
        notes: z.string().max(500).nullish(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const { savePricingRule } = await import("../services/delivery/pricingRules");
      const res = await savePricingRule(input);
      await logAudit(ctx, { action: input.id ? "delivery.updatePricingRule" : "delivery.createPricingRule", entityType: "deliveryPricingRule", entityId: res.id, newValue: input as never });
      return res;
    }),

  deletePricingRule: deliveryAdminProcedure
    .input(z.object({ id: z.number().int().positive() }))
    .mutation(async ({ input, ctx }) => {
      const { deletePricingRule } = await import("../services/delivery/pricingRules");
      const res = await deletePricingRule(input.id);
      await logAudit(ctx, { action: "delivery.deletePricingRule", entityType: "deliveryPricingRule", entityId: input.id, newValue: null });
      return res;
    }),

  previewDeliveryQuote: deliveryReadProcedure
    .input(z.object({
      zoneId: z.number().int().positive(),
      distanceKm: z.number().nullish(),
      weightKg: z.number().nullish(),
    }))
    .query(async ({ input }) => {
      const db = getDb();
      if (!db) return null;
      return db.transaction(async (tx) => {
        const { previewDeliveryQuote } = await import("../services/delivery/pricingRules");
        return previewDeliveryQuote(tx as never, input.zoneId, input.distanceKm, input.weightKg);
      });
    }),

  // Slice L (٣٠/٨/٢٦) — بحث المنطقة بـcode (رمز المحافظة من `shared/governorates.ts`) ثمّ حساب
  // الأجرة. يُغني كاشير المطبعة عن جلب `listZones` كاملةً ثمّ البحث محلّياً — استعلامٌ واحد.
  // fallback مقصود: زون غير مبذور ⇒ null (الشاشة تعرض الأجرة الافتراضية من `governorates.ts`).
  previewDeliveryQuoteByGovernorate: deliveryReadProcedure
    .input(z.object({
      governorate: z.string().min(1).max(60),
      distanceKm: z.number().nullish(),
      weightKg: z.number().nullish(),
    }))
    .query(async ({ input }) => {
      const db = getDb();
      if (!db) return null;
      const { deliveryZones } = await import("../../drizzle/schema");
      const zone = (await db.select({ id: deliveryZones.id, isActive: deliveryZones.isActive })
        .from(deliveryZones).where(eq(deliveryZones.code, input.governorate)).limit(1))[0];
      if (!zone || !zone.isActive) return null;
      return db.transaction(async (tx) => {
        const { previewDeliveryQuote } = await import("../services/delivery/pricingRules");
        return previewDeliveryQuote(tx as never, Number(zone.id), input.distanceKm, input.weightKg);
      });
    }),

  // ─── تقرير مقارنة العمولة (Slice K، ٢٩/٨/٢٦) ─── يساعد المالكَ على اتّخاذ قرار تفعيل H2
  // لكلّ جهةٍ: يقارن الأجرة الفعليّة المدفوعة بالعمولة التقديريّة (المخزَّنة منذ Slice H) في نافذةٍ
  // زمنيّة. الفرق الموجب = وفر متوقَّع للمكتبة عند التفعيل. مؤشّرٌ نصّيّ فقط — لا قيدَ محاسبيّ.
  // Codex P2 #5 (٢٩/٨): ماليٌّ حسّاس ⇒ `reportViewerProcedure` (admin/manager/accountant/auditor
  // + `reports:READ`). الكاشير كان يحمل `store:READ` FULL افتراضياً ⇒ يستطيع الاستدعاء المباشر.
  // Codex P2 #6: نقل المنطق كلّه إلى خدمة `commissionComparison` (البنية router↔service).
  // Codex P2 #7: التاريخ المقلوب مرفوضٌ برسالةٍ صريحة (لا نتيجةٌ فارغة تُضلّل).
  commissionComparison: reportViewerProcedure
    .input(z.object({
      fromDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullish(),
      toDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullish(),
    }).optional().refine(
      (v) => !v || !v.fromDate || !v.toDate || v.fromDate <= v.toDate,
      { message: "نطاق التاريخ مقلوب: «من» أكبر من «إلى»" },
    ))
    .query(async ({ input, ctx }) => {
      const { commissionComparison } = await import("../services/delivery/commissionComparison");
      // `reportViewerProcedure` لا يوفّر `scopedBranchId` صراحةً — نشتقّه بنفس مبدأ
      // `scopedBranchOf` (المالك/الأدمن يعبُران، غيرهم مثبَّت على فرعهم).
      const scopedBranchId = scopedBranchOf(ctx);
      return commissionComparison({
        scopedBranchId,
        fromDate: input?.fromDate,
        toDate: input?.toDate,
      });
    }),

  listLegacyCodChargeCandidates: deliveryManagerProcedure
    .input(
      z
        .object({
          partyId: z.number().int().positive().optional(),
        })
        .optional(),
    )
    .query(async ({ input, ctx }) => {
      const { listLegacyCodChargeCandidates } = await import(
        "../services/delivery/reconcileLegacyExtraCharges"
      );
      if (input?.partyId != null) {
        await assertPartyInScope(input.partyId, scopedBranchOf(ctx));
      }
      return listLegacyCodChargeCandidates({
        partyId: input?.partyId,
        branchId: scopedBranchOf(ctx),
      });
    }),

  reconcileLegacyCodCharges: deliveryManagerProcedure
    .input(
      z.object({
        consignmentId: z.number().int().positive(),
        dryRun: z.boolean().optional(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const { reconcileLegacyCodCharges } = await import(
        "../services/delivery/reconcileLegacyExtraCharges"
      );
      return retryOnDeadlock(() =>
        retryOnDup(() =>
          reconcileLegacyCodCharges(
            {
              consignmentId: input.consignmentId,
              dryRun: input.dryRun,
              scopedBranchId: scopedBranchOf(ctx),
            },
            actorOf(ctx),
          ),
        ),
      );
    }),

  settleLegacyReclassLiability: ownerProcedure
    .input(
      z.object({
        consignmentId: z.number().int().positive(),
        chargeId: z.number().int().positive(),
        reason: z.string().trim().min(5).max(500),
        dryRun: z.boolean().optional(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const { settleLegacyReclassLiability } = await import(
        "../services/delivery/reconcileLegacyExtraCharges"
      );
      return retryOnDeadlock(() =>
        retryOnDup(() =>
          settleLegacyReclassLiability(input, {
            userId: ctx.user.id,
            branchId: ctx.user.branchId != null ? Number(ctx.user.branchId) : 0,
            isOwner: Boolean((ctx.user as { isOwner?: boolean }).isOwner),
          }),
        ),
      );
    }),
});
