import { scanAfter } from "../decisions/scan";
import { TRPCError } from "@trpc/server";
import { and, asc, desc, eq, getTableColumns, inArray, lt, ne, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/mysql-core";
import {
  branches,
  goodsReceiptItems,
  goodsReceipts,
  purchaseOrderControlRequests,
  purchaseOrderEvents,
  purchaseOrderItems,
  purchaseOrders,
  shifts,
  supplierInvoiceMatchAllocations,
  supplierInvoiceMatchRuns,
  supplierInvoices,
  suppliers,
  users,
} from "../../../drizzle/schema";
import { purchaseOrderControlTrigger } from "@shared/approvalTriggers";
import { appErrorMessage } from "@shared/errors";
import {
  assertSupplierInvoiceMatch,
  assertUsdRateSanityTx,
  computePurchaseUnitCostWarningsTx,
} from "./order";
import { extractInsertId } from "../../lib/insertId";
import type { Tx } from "../../db";
import { assertApprover, resolveApprovalActor } from "../approval/ownerGate";
import { autoDecideForActiveOwner } from "../approval/ownerAutoDecision";
import {
  checkIdempotency,
  idempotencyHash,
  payloadHashMatches,
  recordIdempotencyKey,
} from "../idempotency";
import { money, toDbMoney } from "../money";
import { restoreVariantsToActiveOpeningStocktakes } from "../stocktake/openingEligibility";
import { requireDb, withTx, withGovernanceTx, type Actor } from "../tx";
import { assertPurchaseBranch } from "./internal";
import {
  getPurchaseControlSettingsTx,
  hasCompleteRequisitionCoverageTx,
  releasePurchaseOrderRevisionAllocationsTx,
  releaseUnreceivedPurchaseOrderAllocationsTx,
} from "./requisitions";
import { appendPurchaseOrderEventTx } from "./revisions";
import {
  postApprovedPurchaseInvoiceInTx,
  recognizeShippingAndCustomsInTx,
} from "./automaticInvoicePosting";
import { recordedPurchaseShippingPaymentTx } from "./shippingPayment";
import {
  prelockCashPurchaseSettlementInTx,
  readDeclaredPurchaseCashSourceTx,
} from "./supplierPayments";
import { readPurchaseTenderTx } from "./tender";
import { readPurchasePriorPaymentEvidence } from "./priorPayment";
import type { PurchaseCashSourceInput } from "./types";
import {
  computeDrawerCashBalance,
  computeTreasuryCashBalance,
  lockCashSourceForUpdate,
} from "../cash/cashAvailability";

export type PurchaseOrderControlKind =
  | "APPROVE_REVISION"
  | "CANCEL_ORDER"
  | "EMERGENCY_ORDER"
  | "SHORT_CLOSE";

export type PurchaseOrderControlRequestInput = {
  purchaseOrderId: number;
  revisionId?: number | null;
  expectedVersion: number;
  kind: PurchaseOrderControlKind;
  requestKey: string;
  reason: string;
};

function validateReason(reasonRaw: string, label: string): string {
  const reason = reasonRaw.trim();
  if (reason.length < 3 || reason.length > 500) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: `${label} إلزامي (3–500 محرف)`,
    });
  }
  return reason;
}

function validateKey(keyRaw: string, label: string): string {
  const key = keyRaw.trim();
  if (!key || key.length > 120) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: `${label} إلزامي ولا يتجاوز 120 محرفاً`,
    });
  }
  return key;
}

async function findApprovedEmergencyTx(
  tx: Tx,
  purchaseOrderId: number,
  revisionId: number,
) {
  return (
    await tx
      .select()
      .from(purchaseOrderControlRequests)
      .where(
        and(
          eq(purchaseOrderControlRequests.purchaseOrderId, purchaseOrderId),
          eq(purchaseOrderControlRequests.revisionId, revisionId),
          eq(purchaseOrderControlRequests.kind, "EMERGENCY_ORDER"),
          eq(purchaseOrderControlRequests.status, "APPROVED"),
        ),
      )
      .orderBy(desc(purchaseOrderControlRequests.id))
      .limit(1)
  )[0];
}

async function assertRequisitionOrEmergencyTx(
  tx: Tx,
  input: { purchaseOrderId: number; revisionId: number; branchId: number },
) {
  const settings = await getPurchaseControlSettingsTx(tx, input.branchId);
  if (!settings.requireRequisition) return { emergency: null, settings };
  if (await hasCompleteRequisitionCoverageTx(tx, input.revisionId)) {
    return { emergency: null, settings };
  }
  if (!settings.allowEmergencyOrder) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message:
        "إعدادات الفرع تفرض تغطية أمر الشراء بطلبات شراء معتمدة ولا تسمح بطلب طارئ",
    });
  }
  if (!settings.requireEmergencyApproval) return { emergency: null, settings };
  const emergency = await findApprovedEmergencyTx(
    tx,
    input.purchaseOrderId,
    input.revisionId,
  );
  if (!emergency) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message:
        "المراجعة غير مغطاة بطلب شراء؛ أنشئ طلب EMERGENCY_ORDER واعتمده أولاً",
    });
  }
  return { emergency, settings };
}

export interface CashPurchaseGoodsPaymentSummary {
  goodsTotal: string;
  sourceMode: "DRAWER" | "TREASURY" | "CARD" | null;
  shiftId: number | null;
  shiftStatus: string | null;
  cardLastFour: string | null;
  referenceNumber: string | null;
  priorVoucherId: number | null;
  priorVoucherNumber: string | null;
  priorAppliedAmount: string;
  availableCash: string | null;
  remainingPayable: string;
  shortageAmount: string;
  hasShortage: boolean;
  warningMessage: string | null;
  shipping: {
    shippingTotal: string;
    fundingSource: "DRAWER" | "TREASURY" | "ACCRUAL" | null;
    shiftId: number | null;
    recordedReceiptId: number | null;
    voucherStatus: "NONE" | "RECORDED" | "PENDING_DISBURSEMENT" | "CONFLICT";
    availableCash: string | null;
    shortageAmount: string;
    hasShortage: boolean;
  };
}

export async function computeCashPurchaseShortageSummaryTx(
  tx: Tx,
  po: Pick<
    typeof purchaseOrders.$inferSelect,
    | "id"
    | "branchId"
    | "supplierId"
    | "createdBy"
    | "currentRevisionId"
    | "settlementType"
    | "agreedCurrency"
    | "subtotal"
    | "taxAmount"
    | "shippingCost"
    | "customsCost"
    | "shippingFundingSource"
    | "shippingFundingShiftId"
    | "total"
  >,
): Promise<CashPurchaseGoodsPaymentSummary | null> {
  if (po.settlementType !== "CASH" || po.agreedCurrency === "USD") {
    return null;
  }
  const branchId = Number(po.branchId);
  const revisionId =
    po.currentRevisionId == null ? null : Number(po.currentRevisionId);
  const tender = await readPurchaseTenderTx(tx, Number(po.id), revisionId);
  const legacyDeclared = tender
    ? null
    : await readDeclaredPurchaseCashSourceTx(tx, Number(po.id), revisionId);

  const goodsTotalDec = money(po.subtotal ?? "0").plus(
    money(po.taxAmount ?? "0"),
  );
  let priorVoucherId: number | null = null;
  let priorVoucherNumber: string | null = null;
  let priorAppliedDec = money(0);
  if (tender?.previousReceiptId != null) {
    priorVoucherId = Number(tender.previousReceiptId);
    try {
      const priorEv = await readPurchasePriorPaymentEvidence(
        tx,
        priorVoucherId,
        false,
      );
      if (
        !priorEv.native &&
        Number(priorEv.receipt.partyId) === Number(po.supplierId) &&
        Number(priorEv.receipt.branchId) === branchId &&
        money(priorEv.availableAmount).gt(0)
      ) {
        priorVoucherNumber = priorEv.receipt.voucherNumber ?? null;
        const avail = money(priorEv.availableAmount);
        priorAppliedDec = goodsTotalDec.lt(avail) ? goodsTotalDec : avail;
      }
    } catch (err) {
      if (!(err instanceof TRPCError)) throw err;
      priorAppliedDec = money(0);
    }
  }

  const remainingDec = goodsTotalDec.minus(priorAppliedDec).gt(0)
    ? goodsTotalDec.minus(priorAppliedDec)
    : money(0);

  const sourceMode: "DRAWER" | "TREASURY" | "CARD" | null =
    tender?.mode ?? legacyDeclared?.mode ?? null;
  const shiftId =
    sourceMode === "DRAWER"
      ? (tender?.mode === "DRAWER"
          ? (tender.shiftId ?? null)
          : (legacyDeclared?.shiftId ?? null))
      : null;
  let shiftStatus: string | null = null;
  let availableCashDec: ReturnType<typeof money> | null = null;

  if (sourceMode === "DRAWER") {
    if (shiftId != null) {
      const [shiftRow] = await tx
        .select({
          id: shifts.id,
          status: shifts.status,
          branchId: shifts.branchId,
          userId: shifts.userId,
          openingBalance: shifts.openingBalance,
        })
        .from(shifts)
        .where(eq(shifts.id, shiftId))
        .limit(1);
      if (shiftRow) {
        shiftStatus = shiftRow.status;
        if (
          shiftRow.status === "OPEN" &&
          Number(shiftRow.branchId) === branchId &&
          (po.createdBy == null ||
            Number(shiftRow.userId) === Number(po.createdBy))
        ) {
          availableCashDec = await computeDrawerCashBalance(
            tx,
            Number(shiftRow.id),
            shiftRow.openingBalance ?? "0",
          );
        } else {
          availableCashDec = money(0);
        }
      } else {
        availableCashDec = money(0);
      }
    } else {
      availableCashDec = money(0);
    }
  } else if (sourceMode === "TREASURY") {
    availableCashDec = await computeTreasuryCashBalance(tx, branchId);
  } else if (sourceMode === null && remainingDec.gt(0)) {
    availableCashDec = money(0);
  }

  const shortageDec =
    availableCashDec != null && remainingDec.gt(availableCashDec)
      ? remainingDec.minus(availableCashDec)
      : money(0);
  const hasShortage = shortageDec.gt(0);
  const warningMessage = hasShortage
    ? sourceMode === "TREASURY"
      ? `تنبيه عجز نقدي: المتبقي لسداد البضاعة (${toDbMoney(remainingDec)} د.ع) يتجاوز الرصيد المتاح في الخزينة (${toDbMoney(availableCashDec ?? 0)} د.ع) بعجز قدره ${toDbMoney(shortageDec)} د.ع. سيُعاد فحص الرصيد ذرياً عند الاعتماد.`
      : shiftId != null && shiftStatus && shiftStatus !== "OPEN"
        ? `تنبيه: وردية المنشئ المثبّتة (#${shiftId}) في حالة (${shiftStatus}) ومتبقي سداد البضاعة ${toDbMoney(remainingDec)} د.ع؛ صحّح مصدر السداد أو افتح وموّل الوردية قبل الاعتماد.`
        : `تنبيه عجز في الدرج: المتبقي لسداد البضاعة (${toDbMoney(remainingDec)} د.ع) يتجاوز رصيد درج المنشئ المتاح (${toDbMoney(availableCashDec ?? 0)} د.ع) بعجز قدره ${toDbMoney(shortageDec)} د.ع. أُرسل الطلب للاعتماد لكن سيفشل الاعتماد ذرياً ما لم يُموَّل الدرج أولاً.`
    : null;

  const shippingTotalDec = money(po.shippingCost ?? "0").plus(
    money(po.customsCost ?? "0"),
  );
  const shippingFundingSource = po.shippingFundingSource ?? null;
  const shippingShiftId = po.shippingFundingShiftId ?? null;
  let recordedReceiptId: number | null = null;
  let voucherStatus: "NONE" | "RECORDED" | "PENDING_DISBURSEMENT" | "CONFLICT" =
    shippingTotalDec.gt(0) ? "PENDING_DISBURSEMENT" : "NONE";
  if (
    shippingTotalDec.gt(0) &&
    shippingFundingSource === "DRAWER" &&
    po.createdBy != null
  ) {
    try {
      recordedReceiptId = await recordedPurchaseShippingPaymentTx(tx, {
        purchaseOrderId: Number(po.id),
        branchId,
        creatorId: Number(po.createdBy),
        amount: shippingTotalDec.toFixed(2),
        shiftId: shippingShiftId,
      });
      if (recordedReceiptId != null) {
        voucherStatus = "RECORDED";
      }
    } catch (err) {
      if (!(err instanceof TRPCError)) throw err;
      voucherStatus = "CONFLICT";
    }
  }
  let shippingAvailableDec: ReturnType<typeof money> | null = null;
  if (
    shippingTotalDec.gt(0) &&
    voucherStatus === "PENDING_DISBURSEMENT" &&
    shippingFundingSource === "DRAWER"
  ) {
    if (shippingShiftId != null) {
      const [sRow] = await tx
        .select({
          id: shifts.id,
          status: shifts.status,
          branchId: shifts.branchId,
          userId: shifts.userId,
          openingBalance: shifts.openingBalance,
        })
        .from(shifts)
        .where(eq(shifts.id, shippingShiftId))
        .limit(1);
      if (
        sRow &&
        sRow.status === "OPEN" &&
        Number(sRow.branchId) === branchId &&
        (po.createdBy == null || Number(sRow.userId) === Number(po.createdBy))
      ) {
        shippingAvailableDec = await computeDrawerCashBalance(
          tx,
          Number(sRow.id),
          sRow.openingBalance ?? "0",
        );
      } else {
        shippingAvailableDec = money(0);
      }
    } else {
      shippingAvailableDec = money(0);
    }
  }
  const shippingShortageDec =
    shippingAvailableDec != null && shippingTotalDec.gt(shippingAvailableDec)
      ? shippingTotalDec.minus(shippingAvailableDec)
      : money(0);

  return {
    goodsTotal: toDbMoney(goodsTotalDec),
    sourceMode,
    shiftId,
    shiftStatus,
    cardLastFour: tender?.mode === "CARD" ? tender.cardLastFour : null,
    referenceNumber: tender?.mode === "CARD" ? tender.referenceNumber : null,
    priorVoucherId,
    priorVoucherNumber,
    priorAppliedAmount: toDbMoney(priorAppliedDec),
    availableCash:
      availableCashDec != null ? toDbMoney(availableCashDec) : null,
    remainingPayable: toDbMoney(remainingDec),
    shortageAmount: toDbMoney(shortageDec),
    hasShortage,
    warningMessage,
    shipping: {
      shippingTotal: toDbMoney(shippingTotalDec),
      fundingSource: shippingFundingSource,
      shiftId: shippingShiftId,
      recordedReceiptId,
      voucherStatus,
      availableCash:
        shippingAvailableDec != null ? toDbMoney(shippingAvailableDec) : null,
      shortageAmount: toDbMoney(shippingShortageDec),
      hasShortage: shippingShortageDec.gt(0),
    },
  };
}

export async function requestPurchaseOrderControlTx(
  tx: Tx,
  input: PurchaseOrderControlRequestInput,
  actor: Actor,
  options: { skipEvent?: boolean } = {},
) {
  const reason = validateReason(input.reason, "سبب طلب التحكم");
  const requestKey = validateKey(input.requestKey, "مفتاح طلب التحكم");
  const [po] = await tx
    .select()
    .from(purchaseOrders)
    .where(eq(purchaseOrders.id, input.purchaseOrderId))
    .for("update")
    .limit(1);
  if (!po)
    throw new TRPCError({ code: "NOT_FOUND", message: "أمر الشراء غير موجود" });
  assertPurchaseBranch(po, actor);

  const revisionId = input.revisionId ?? po.currentRevisionId;
  const payloadHash = idempotencyHash({
    purchaseOrderId: input.purchaseOrderId,
    revisionId: revisionId == null ? null : Number(revisionId),
    expectedVersion: input.expectedVersion,
    kind: input.kind,
    reason,
  });
  const [existing] = await tx
    .select()
    .from(purchaseOrderControlRequests)
    .where(eq(purchaseOrderControlRequests.requestKey, requestKey))
    .limit(1);
  if (existing) {
    if (
      !payloadHashMatches(payloadHash, existing.payloadHash) ||
      Number(existing.purchaseOrderId) !== input.purchaseOrderId ||
      existing.kind !== input.kind
    ) {
      throw new TRPCError({
        code: "CONFLICT",
        message: "مفتاح طلب التحكم مستعمل بحمولة مختلفة",
      });
    }
    return {
      requestId: Number(existing.id),
      status: existing.status,
      idempotent: true as const,
    };
  }
  if (Number(po.version) !== input.expectedVersion) {
    throw new TRPCError({
      code: "CONFLICT",
      message: "تغيّر أمر الشراء؛ حدّث الصفحة ثم أعد المحاولة",
    });
  }
  if (
    revisionId == null ||
    Number(revisionId) !== Number(po.currentRevisionId)
  ) {
    throw new TRPCError({
      code: "CONFLICT",
      message: "المراجعة المطلوبة ليست المراجعة الحالية لأمر الشراء",
    });
  }
  if (input.kind === "APPROVE_REVISION") {
    if (po.status !== "SENT") {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "لا يُطلب اعتماد إلا لأمر شراء مُرسَل",
      });
    }
    await assertRequisitionOrEmergencyTx(tx, {
      purchaseOrderId: input.purchaseOrderId,
      revisionId: Number(revisionId),
      branchId: Number(po.branchId),
    });
  } else if (input.kind === "EMERGENCY_ORDER") {
    if (!["DRAFT", "SENT"].includes(po.status)) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "طلب الشراء الطارئ يسبق اعتماد الأمر",
      });
    }
    const settings = await getPurchaseControlSettingsTx(
      tx,
      Number(po.branchId),
    );
    if (!settings.requireRequisition || !settings.allowEmergencyOrder) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "إعدادات الفرع لا تسمح بطلب شراء طارئ لهذا الأمر",
      });
    }
    if (await hasCompleteRequisitionCoverageTx(tx, Number(revisionId))) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "المراجعة مغطاة بالكامل بطلبات شراء؛ لا حاجة لاستثناء طارئ",
      });
    }
  } else if (input.kind === "SHORT_CLOSE") {
    if (po.status !== "CONFIRMED") {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "حالة أمر الشراء لا تقبل الإغلاق الجزئي (SHORT_CLOSE)",
          why: `الحالة الحالية (${po.status}) يجب أن تكون معتمدة (CONFIRMED) مع استلام جزئي فعلي.`,
          doThis: "تأكد من استلام جزء من الكمية فعلياً، أو استخدم الإلغاء الكامل إذا لم يُستلم أي صنف.",
        }),
      });
    }
    const [recAgg] = await tx
      .select({
        netReceived: sql<number>`COALESCE(SUM(GREATEST(0, ${goodsReceiptItems.acceptedBaseQuantity} - ${goodsReceiptItems.reversedBaseQuantity})), 0)`,
      })
      .from(goodsReceiptItems)
      .innerJoin(goodsReceipts, eq(goodsReceipts.id, goodsReceiptItems.goodsReceiptId))
      .where(
        and(
          eq(goodsReceipts.purchaseOrderId, Number(po.id)),
          inArray(goodsReceipts.status, ["POSTED", "PARTIALLY_REVERSED"]),
        ),
      );
    if (Number(recAgg?.netReceived ?? 0) <= 0) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "لا يمكن إغلاق أمر الشراء جزئياً بدون استلام فعلي",
          why: "لم يُستلَم أي صنف على هذا الأمر حتى الآن.",
          doThis: "استخدم مسار «إلغاء أمر الشراء» بدلاً من الإغلاق الجزئي.",
        }),
      });
    }
  } else if (!["DRAFT", "SENT", "CONFIRMED"].includes(po.status)) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "حالة أمر الشراء لا تقبل طلب الإلغاء",
    });
  }

  const pendingGuard = `${input.purchaseOrderId}:${input.kind}:${Number(revisionId)}`;
  const result = await tx.insert(purchaseOrderControlRequests).values({
    requestKey,
    purchaseOrderId: input.purchaseOrderId,
    revisionId: Number(revisionId),
    branchId: po.branchId,
    kind: input.kind,
    baseOrderVersion: input.expectedVersion,
    payloadHash,
    reason,
    pendingGuard,
    requestedBy: actor.userId,
  });
  const requestId = extractInsertId(result);
  if (!options.skipEvent) {
    await appendPurchaseOrderEventTx(tx, {
      eventKey: `PO-CONTROL-REQUEST:${requestKey}`,
      purchaseOrderId: input.purchaseOrderId,
      revisionId: Number(revisionId),
      requestId,
      branchId: Number(po.branchId),
      eventType: `${input.kind}_REQUESTED`,
      reason,
      actorUserId: actor.userId,
      payload: { baseOrderVersion: input.expectedVersion, payloadHash },
    });
  }
  return { requestId, status: "PENDING" as const, idempotent: false as const };
}

/** إنشاء الطلب صفري الأثر: لا يغيّر status أو أي حقل مالي/مخزني. */
export async function requestPurchaseOrderControl(
  input: PurchaseOrderControlRequestInput,
  actor: Actor,
) {
  const result = await withTx((tx) =>
    requestPurchaseOrderControlTx(tx, input, actor),
  );
  // اعتماد المراجعة يثبت واقعةً مستقلة: وصول البضاعة كاملة ومطابقتها. إنشاء الطلب وحده
  // لا يحمل هذا الإقرار، لذلك يبقى بانتظار تأكيد صريح حتى لو كان المنشئ هو المالك.
  if (input.kind === "APPROVE_REVISION") return result;
  const approved = await autoDecideForActiveOwner(actor, {
    kind: "purchase.order.control",
    id: result.requestId,
    reason: input.reason,
  });
  return approved ? { ...result, status: "APPROVED" as const } : result;
}

/** DRAFT → SENT وإنشاء طلب اعتماد المراجعة في معاملة واحدة. */
export async function submitPurchaseOrderForApproval(
  input: {
    purchaseOrderId: number;
    expectedVersion: number;
    reason: string;
    requestKey: string;
    supplierInvoiceTotal?: string | null;
    requireInvoiceMatch?: boolean;
    confirmAnomalousRate?: boolean;
    rateDeviationReason?: string | null;
  },
  actor: Actor,
) {
  const reason = validateReason(input.reason, "سبب الإرسال للاعتماد");
  const requestKey = validateKey(input.requestKey, "مفتاح إرسال أمر الشراء");
  const submitHash = idempotencyHash({
    purchaseOrderId: input.purchaseOrderId,
    expectedVersion: input.expectedVersion,
    reason,
    ...(input.supplierInvoiceTotal !== undefined
      ? { supplierInvoiceTotal: input.supplierInvoiceTotal ?? null }
      : {}),
    ...(input.requireInvoiceMatch ? { requireInvoiceMatch: true } : {}),
    ...(input.confirmAnomalousRate ? { confirmAnomalousRate: true } : {}),
    ...(input.rateDeviationReason ? { rateDeviationReason: input.rateDeviationReason } : {}),
  });
  const result = await withTx(async (tx) => {
    const [po] = await tx
      .select()
      .from(purchaseOrders)
      .where(eq(purchaseOrders.id, input.purchaseOrderId))
      .for("update")
      .limit(1);
    if (!po)
      throw new TRPCError({
        code: "NOT_FOUND",
        message: "أمر الشراء غير موجود",
      });
    assertPurchaseBranch(po, actor);
    const replay = await checkIdempotency(
      tx,
      "purchase.order.submit",
      requestKey,
      submitHash,
      { requireStoredHash: true },
    );
    if (replay != null) {
      const [request] = await tx
        .select()
        .from(purchaseOrderControlRequests)
        .where(eq(purchaseOrderControlRequests.id, replay))
        .limit(1);
      if (
        !request ||
        Number(request.purchaseOrderId) !== input.purchaseOrderId
      ) {
        throw new TRPCError({
          code: "CONFLICT",
          message: "سجل إرسال أمر الشراء غير متسق",
        });
      }
      const replayShortage = await computeCashPurchaseShortageSummaryTx(tx, po);
      const replayItems = await tx
        .select({
          variantId: purchaseOrderItems.variantId,
          baseQuantity: purchaseOrderItems.baseQuantity,
          total: purchaseOrderItems.total,
        })
        .from(purchaseOrderItems)
        .where(eq(purchaseOrderItems.purchaseOrderId, input.purchaseOrderId));
      const replayCostWarnings = await computePurchaseUnitCostWarningsTx(
        tx,
        replayItems,
      );
      return {
        purchaseOrderId: input.purchaseOrderId,
        requestId: replay,
        status: request.status,
        shortageWarning: replayShortage?.hasShortage ? replayShortage : null,
        goodsPaymentSummary: replayShortage,
        unitCostWarnings: replayCostWarnings,
        idempotent: true as const,
      };
    }
    if (po.status !== "DRAFT") {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "لا يُرسل إلا أمر شراء مسودة",
      });
    }
    if (Number(po.version) !== input.expectedVersion) {
      throw new TRPCError({
        code: "CONFLICT",
        message: "تغيّر أمر الشراء؛ حدّث الصفحة ثم أعد المحاولة",
      });
    }
    if (po.currentRevisionId == null) {
      throw new TRPCError({
        code: "CONFLICT",
        message: "أمر الشراء بلا مراجعة ثابتة حالية",
      });
    }
    if (
      input.requireInvoiceMatch &&
      (input.supplierInvoiceTotal == null ||
        String(input.supplierInvoiceTotal).trim() === "")
    ) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "إدخال إجمالي الفاتورة الورقية مطلوب قبل الإرسال للاعتماد",
          why: "التطابق المسبق مع الفاتورة الورقية يمنع ترحيل مبالغ أو أسعار صرف خاطئة",
          doThis: "أدخل المبلغ الإجمالي المثبت في فاتورة المورد ثم أعد الإرسال",
        }),
      });
    }
    if (
      input.supplierInvoiceTotal != null &&
      String(input.supplierInvoiceTotal).trim() !== ""
    ) {
      assertSupplierInvoiceMatch(
        String(input.supplierInvoiceTotal),
        po.agreedCurrency === "USD" ? money(po.usdTotal ?? "0") : money(po.total),
        po.agreedCurrency === "USD" ? "USD" : "IQD",
      );
    }
    let anomalousRateConfirmed = false;
    if (po.agreedCurrency === "USD") {
      let alreadyConfirmedOnRevision = false;
      if (!input.confirmAnomalousRate) {
        const [revEvent] = await tx
          .select({ payloadCanonical: purchaseOrderEvents.payloadCanonical })
          .from(purchaseOrderEvents)
          .where(
            and(
              eq(purchaseOrderEvents.purchaseOrderId, input.purchaseOrderId),
              eq(purchaseOrderEvents.revisionId, Number(po.currentRevisionId)),
              inArray(purchaseOrderEvents.eventType, [
                "ORDER_CREATED",
                "REVISION_CREATED",
              ]),
            ),
          )
          .orderBy(desc(purchaseOrderEvents.id))
          .limit(1);
        if (revEvent?.payloadCanonical) {
          try {
            const parsed = JSON.parse(revEvent.payloadCanonical) as {
              payload?: { anomalousRateConfirmed?: unknown };
            };
            alreadyConfirmedOnRevision =
              parsed.payload?.anomalousRateConfirmed === true;
          } catch {
            alreadyConfirmedOnRevision = false;
          }
        }
      }
      if (!alreadyConfirmedOnRevision) {
        const sanityRes = await assertUsdRateSanityTx(tx, {
          branchId: Number(po.branchId),
          agreedCurrency: "USD",
          agreedRate: po.agreedRate,
          confirmAnomalousRate: input.confirmAnomalousRate,
          rateDeviationReason: input.rateDeviationReason,
          actor,
          excludePurchaseOrderId: Number(po.id),
        });
        anomalousRateConfirmed = sanityRes.anomalousConfirmed;
      }
    }
    const poItems = await tx
      .select({
        variantId: purchaseOrderItems.variantId,
        baseQuantity: purchaseOrderItems.baseQuantity,
        total: purchaseOrderItems.total,
      })
      .from(purchaseOrderItems)
      .where(eq(purchaseOrderItems.purchaseOrderId, input.purchaseOrderId));
    const unitCostWarnings = await computePurchaseUnitCostWarningsTx(
      tx,
      poItems,
    );
    // يفشل الإرسال كله إن كانت سياسة الفرع تتطلب استثناءً طارئاً لم يُعتمد بعد.
    await assertRequisitionOrEmergencyTx(tx, {
      purchaseOrderId: input.purchaseOrderId,
      revisionId: Number(po.currentRevisionId),
      branchId: Number(po.branchId),
    });
    await tx
      .update(purchaseOrders)
      .set({
        status: "SENT",
        submittedBy: actor.userId,
        submittedAt: new Date(),
      })
      .where(eq(purchaseOrders.id, input.purchaseOrderId));
    const [updated] = await tx
      .select({ version: purchaseOrders.version })
      .from(purchaseOrders)
      .where(eq(purchaseOrders.id, input.purchaseOrderId))
      .limit(1);
    const request = await requestPurchaseOrderControlTx(
      tx,
      {
        purchaseOrderId: input.purchaseOrderId,
        revisionId: Number(po.currentRevisionId),
        expectedVersion: Number(updated.version),
        kind: "APPROVE_REVISION",
        requestKey,
        reason,
      },
      actor,
      { skipEvent: true },
    );
    await appendPurchaseOrderEventTx(tx, {
      eventKey: `PO-SUBMITTED:${requestKey}`,
      purchaseOrderId: input.purchaseOrderId,
      revisionId: Number(po.currentRevisionId),
      requestId: request.requestId,
      branchId: Number(po.branchId),
      eventType: "ORDER_SUBMITTED",
      reason,
      actorUserId: actor.userId,
      payload: {
        previousVersion: input.expectedVersion,
        version: Number(updated.version),
        ...(input.supplierInvoiceTotal
          ? { supplierInvoiceTotal: input.supplierInvoiceTotal }
          : {}),
        ...(anomalousRateConfirmed
          ? {
              anomalousRateConfirmed: true,
              rateDeviationReason: input.rateDeviationReason ?? null,
            }
          : {}),
        ...(unitCostWarnings.length > 0 ? { unitCostWarnings } : {}),
      },
    });
    await recordIdempotencyKey(
      tx,
      "purchase.order.submit",
      requestKey,
      request.requestId,
      submitHash,
    );
    const shortageSummary = await computeCashPurchaseShortageSummaryTx(tx, po);
    return {
      purchaseOrderId: input.purchaseOrderId,
      requestId: request.requestId,
      status: "PENDING" as const,
      version: Number(updated.version),
      shortageWarning: shortageSummary?.hasShortage ? shortageSummary : null,
      goodsPaymentSummary: shortageSummary,
      unitCostWarnings,
      idempotent: false as const,
    };
  });
  // لا نختلق إقرار استلام كامل من فعل «إرسال للاعتماد»؛ يظل هذا الطلب حتى يدخل
  // المالك تأكيد الاستلام الصريح من شاشة القرار.
  return result;
}

async function assertCancellationSafeTx(tx: Tx, purchaseOrderId: number) {
  const items = await tx
    .select({
      variantId: purchaseOrderItems.variantId,
      receivedBaseQuantity: purchaseOrderItems.receivedBaseQuantity,
    })
    .from(purchaseOrderItems)
    .where(eq(purchaseOrderItems.purchaseOrderId, purchaseOrderId));
  if (items.some((item) => Number(item.receivedBaseQuantity ?? 0) > 0)) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "لا يمكن إلغاء أمر استُلمت منه بضاعة؛ استعمل مرتجع شراء",
    });
  }
  return items;
}

export async function decidePurchaseOrderControl(
  input: {
    requestId: number;
    decisionKey: string;
    approve: boolean;
    reason: string;
    confirmedFullReceipt?: boolean;
    cashSource?: PurchaseCashSourceInput | null;
  },
  actor: Actor,
  options: { legacyConfirmOnly?: true } = {},
) {
  const preview = (
    await requireDb()
      .select({
        purchaseOrderId: purchaseOrderControlRequests.purchaseOrderId,
        branchId: purchaseOrderControlRequests.branchId,
        kind: purchaseOrderControlRequests.kind,
        status: purchaseOrderControlRequests.status,
        revisionId: purchaseOrderControlRequests.revisionId,
        baseOrderVersion: purchaseOrderControlRequests.baseOrderVersion,
      })
      .from(purchaseOrderControlRequests)
      .where(eq(purchaseOrderControlRequests.id, input.requestId))
      .limit(1)
  )[0];
  if (!preview)
    throw new TRPCError({ code: "NOT_FOUND", message: "طلب التحكم غير موجود" });
  const reason = validateReason(input.reason, "سبب القرار");
  const decisionKey = validateKey(input.decisionKey, "مفتاح القرار");
  const decisionHash = idempotencyHash({
    requestId: input.requestId,
    approve: input.approve,
    reason,
    confirmedFullReceipt: input.confirmedFullReceipt ?? false,
    legacyConfirmOnly: options.legacyConfirmOnly ?? false,
    ...(input.cashSource !== undefined
      ? {
          cashSource: input.cashSource
            ? {
                mode: input.cashSource.mode,
                shiftId: input.cashSource.shiftId ?? null,
              }
            : null,
        }
      : {}),
  });
  const runTransaction =
    input.approve && preview.kind === "APPROVE_REVISION"
      ? withGovernanceTx
      : withTx;
  return runTransaction(async (tx) => {
    // Documented shipping and CASH invoice settlement lock their cash source
    // before the PO, in the same source -> document order as all cash writers.
    if (
      input.approve &&
      preview.status === "PENDING" &&
      (preview.kind === "CANCEL_ORDER" ||
        (preview.kind === "APPROVE_REVISION" && !options.legacyConfirmOnly))
    ) {
      const [sourcePo] = await tx
        .select()
        .from(purchaseOrders)
        .where(eq(purchaseOrders.id, preview.purchaseOrderId))
        .limit(1);
      if (
        sourcePo &&
        Number(sourcePo.currentRevisionId) === Number(preview.revisionId) &&
        Number(sourcePo.version) === Number(preview.baseOrderVersion)
      ) {
        if (
          sourcePo.shippingFundingSource === "DRAWER" &&
          sourcePo.shippingFundingShiftId != null
        ) {
          const recordedReceiptId = await recordedPurchaseShippingPaymentTx(
            tx,
            {
              purchaseOrderId: Number(sourcePo.id),
              branchId: Number(sourcePo.branchId),
              creatorId: Number(sourcePo.createdBy),
              amount: money(sourcePo.shippingCost ?? "0")
                .plus(money(sourcePo.customsCost ?? "0"))
                .toFixed(2),
              shiftId: sourcePo.shippingFundingShiftId,
            },
          );
          if (recordedReceiptId == null)
            await lockCashSourceForUpdate(tx, {
              branchId: Number(sourcePo.branchId),
              cashBucket: "DRAWER",
              shiftId: Number(sourcePo.shippingFundingShiftId),
            });
        }
        if (
          preview.kind === "APPROVE_REVISION" &&
          sourcePo.settlementType === "CASH" &&
          money(sourcePo.total).gt(0)
        ) {
          try {
            await prelockCashPurchaseSettlementInTx(tx, {
              purchaseOrder: sourcePo,
              reviewer: actor,
              explicitCashSource: input.cashSource,
            });
          } catch (err) {
            if (!(err instanceof TRPCError)) throw err;
            // Defer diagnostic failure until after idempotency/governance/stale checks.
          }
        }
      }
    }
    // استعادة أهلية الصنف للجرد الافتتاحي تعتمد على رؤية كل أوامر الشراء غير الملغاة.
    // لذلك يتشارك الإلغاء المحكوم ترتيب الأقفال نفسه مع إنشاء/تعديل الأمر والجرد:
    // الفرع أولاً ثم أمر الشراء. القفل هو أول قراءة داخل المعاملة كي لا تسبق الانتظارَ
    // لقطةُ REPEATABLE READ قديمة فتُعيد صنفاً بينما يُنشأ له أمر آخر بالتزامن.
    if (preview.kind === "CANCEL_ORDER") {
      const [branch] = await tx
        .select({ id: branches.id })
        .from(branches)
        .where(eq(branches.id, Number(preview.branchId)))
        .for("update")
        .limit(1);
      if (!branch)
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "الفرع غير موجود",
        });
    }
    const [po] = await tx
      .select()
      .from(purchaseOrders)
      .where(eq(purchaseOrders.id, preview.purchaseOrderId))
      .for("update")
      .limit(1);
    if (!po)
      throw new TRPCError({
        code: "NOT_FOUND",
        message: "أمر الشراء غير موجود",
      });
    assertPurchaseBranch(po, actor);
    const [request] = await tx
      .select()
      .from(purchaseOrderControlRequests)
      .where(eq(purchaseOrderControlRequests.id, input.requestId))
      .for("update")
      .limit(1);
    if (!request)
      throw new TRPCError({
        code: "NOT_FOUND",
        message: "طلب التحكم غير موجود",
      });
    if (
      Number(request.purchaseOrderId) !== Number(po.id) ||
      Number(request.branchId) !== Number(po.branchId) ||
      Number(request.branchId) !== Number(preview.branchId) ||
      request.kind !== preview.kind
    ) {
      throw new TRPCError({
        code: "CONFLICT",
        message: "بيانات طلب التحكم لا تطابق أمر الشراء",
      });
    }
    const replay = await checkIdempotency(
      tx,
      "purchase.order.control.decide",
      decisionKey,
      decisionHash,
      { requireStoredHash: true, forUpdate: true },
    );
    if (replay != null) {
      if (replay !== input.requestId)
        throw new TRPCError({
          code: "CONFLICT",
          message: "مفتاح القرار يعود لطلب آخر",
        });
      return {
        requestId: input.requestId,
        status: request.status,
        idempotent: true as const,
      };
    }
    if (request.status !== "PENDING") {
      throw new TRPCError({
        code: "CONFLICT",
        message: "حُسم طلب التحكم مسبقاً",
      });
    }
    // سياسةُ الاعتماد (shared/approvalPolicy.ts): البوّابة **بالفعل لا بالإجراء**. اعتمادُ
    // المراجعة والاستثناءُ الطارئ والرفضُ بلا بوّابة؛ و**إلغاءُ الأمر** وحده محوُ أثر —
    // لأنّه يمحو توقيعَ الجرد الافتتاحيّ (openingEligibility.ts:426). التفصيل ودليلُه في
    // `shared/approvalTriggers.ts`.
    let resolvedActor: Awaited<ReturnType<typeof resolveApprovalActor>>;
    assertApprover({
      actor: (resolvedActor = await resolveApprovalActor(tx, actor)),
      trigger: purchaseOrderControlTrigger(request.kind, input.approve),
      subject: `أمر الشراء ${po.poNumber}`,
      retainLegacy: true,
      legacy: () => {
        if (
          actor.userId === Number(request.requestedBy) ||
          actor.userId === Number(po.createdBy) ||
          actor.userId === Number(po.lastEditedBy)
        ) {
          throw new TRPCError({
            code: "FORBIDDEN",
            message: "يلزم معتمد مستقل عن المنشئ وآخر محرر وصاحب الطلب",
          });
        }
      },
    });
    if (Number(request.baseOrderVersion) !== Number(po.version)) {
      await tx
        .update(purchaseOrderControlRequests)
        .set({
          status: "STALE",
          pendingGuard: null,
          reviewedBy: actor.userId,
          reviewedAt: new Date(),
          reviewReason: "تغيّر أمر الشراء بعد إنشاء طلب التحكم",
        })
        .where(eq(purchaseOrderControlRequests.id, input.requestId));
      await appendPurchaseOrderEventTx(tx, {
        eventKey: `PO-CONTROL-STALE:${decisionKey}`,
        purchaseOrderId: Number(po.id),
        revisionId:
          request.revisionId == null ? null : Number(request.revisionId),
        requestId: input.requestId,
        branchId: Number(po.branchId),
        eventType: `${request.kind}_STALE`,
        reason,
        actorUserId: actor.userId,
        payload: {
          baseOrderVersion: request.baseOrderVersion,
          currentVersion: po.version,
        },
      });
      await recordIdempotencyKey(
        tx,
        "purchase.order.control.decide",
        decisionKey,
        input.requestId,
        decisionHash,
      );
      return {
        requestId: input.requestId,
        status: "STALE" as const,
        idempotent: false as const,
      };
    }
    if (!input.approve) {
      if (request.kind === "APPROVE_REVISION" && po.status === "SENT") {
        // الرفض يعيد المستند إلى منطقة التعديل؛ إبقاؤه SENT سيخلق طريقاً مسدوداً لا يمكن
        // فيه تعديل المراجعة المرفوضة ولا إعادة إرسالها بصدق.
        await tx
          .update(purchaseOrders)
          .set({ status: "DRAFT", submittedBy: null, submittedAt: null })
          .where(eq(purchaseOrders.id, po.id));
      }
      await tx
        .update(purchaseOrderControlRequests)
        .set({
          status: "REJECTED",
          pendingGuard: null,
          reviewedBy: actor.userId,
          reviewedAt: new Date(),
          reviewReason: reason,
        })
        .where(eq(purchaseOrderControlRequests.id, input.requestId));
      const [afterRejection] = await tx
        .select({
          status: purchaseOrders.status,
          version: purchaseOrders.version,
        })
        .from(purchaseOrders)
        .where(eq(purchaseOrders.id, po.id))
        .limit(1);
      await appendPurchaseOrderEventTx(tx, {
        eventKey: `PO-CONTROL-REJECTED:${decisionKey}`,
        purchaseOrderId: Number(po.id),
        revisionId:
          request.revisionId == null ? null : Number(request.revisionId),
        requestId: input.requestId,
        branchId: Number(po.branchId),
        eventType: `${request.kind}_REJECTED`,
        reason,
        actorUserId: actor.userId,
        payload: {
          status: afterRejection.status,
          version: afterRejection.version,
        },
      });
      await recordIdempotencyKey(
        tx,
        "purchase.order.control.decide",
        decisionKey,
        input.requestId,
        decisionHash,
      );
      return {
        requestId: input.requestId,
        status: "REJECTED" as const,
        idempotent: false as const,
      };
    }

    let applicationEvidence: Record<string, unknown> = {};
    if (request.kind === "APPROVE_REVISION") {
      if (!options.legacyConfirmOnly && !input.confirmedFullReceipt) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "يلزم تأكيد وصول كامل كميات الفاتورة قبل الاعتماد والترحيل",
        });
      }
      if (
        po.status !== "SENT" ||
        po.currentRevisionId == null ||
        Number(request.revisionId) !== Number(po.currentRevisionId)
      ) {
        throw new TRPCError({
          code: "CONFLICT",
          message: "حالة الأمر أو مراجعته لم تعد صالحة للاعتماد",
        });
      }
      const gate = await assertRequisitionOrEmergencyTx(tx, {
        purchaseOrderId: Number(po.id),
        revisionId: Number(po.currentRevisionId),
        branchId: Number(po.branchId),
      });
      if (
        gate.emergency?.reviewedBy != null &&
        Number(gate.emergency.reviewedBy) === actor.userId
      ) {
        if (resolvedActor.isOwner) {
          // فصل المهام عند وجود مالك نشط آخر، مع منع الباب المغلق في المنشآت ذات المالك النشط الوحيد
          const [otherActiveOwner] = await tx
            .select({ id: users.id })
            .from(users)
            .where(
              and(
                eq(users.isOwner, true),
                eq(users.isActive, true),
                ne(users.id, actor.userId),
              ),
            )
            .for("share")
            .limit(1);
          if (otherActiveOwner) {
            throw new TRPCError({
              code: "FORBIDDEN",
              message: appErrorMessage({
                what: "معتمد الاستثناء الطارئ لا يعتمد أمر الشراء نفسه",
                why: "يوجد مالك نشط آخر في النظام فيلزم تطبيق فصل المهام بين معتمد الاستثناء الطارئ ومعتمد أمر الشراء",
                doThis: "اطلب من المالك النشط الآخر اعتماد أمر الشراء",
              }),
            });
          }
        } else {
          throw new TRPCError({
            code: "FORBIDDEN",
            message: appErrorMessage({
              what: "معتمد الاستثناء الطارئ لا يعتمد أمر الشراء نفسه",
              why: "يلزم اعتماد ثانٍ مستقل عن معتمد الاستثناء الطارئ لحماية ضوابط المشتريات",
              doThis: "اطلب من مدير آخر أو مالك النظام اعتماد أمر الشراء",
            }),
          });
        }
      }
      await tx
        .update(purchaseOrders)
        .set({
          status: "CONFIRMED",
          approvedRevisionId: Number(po.currentRevisionId),
          approvedBy: actor.userId,
          approvedAt: new Date(),
        })
        .where(eq(purchaseOrders.id, po.id));
      if (options.legacyConfirmOnly) {
        // Internal migration/test seam for historical partial-receipt records.
        // It is intentionally absent from every router and UI contract.
        applicationEvidence = { legacyConfirmOnly: true };
      } else {
        const posting = await postApprovedPurchaseInvoiceInTx(
          tx,
          Number(po.id),
          resolvedActor,
          decisionKey,
          { cashSource: input.cashSource },
        );
        applicationEvidence = {
          automaticInvoicePosting: true,
          fullyReceived: true,
          goodsReceiptId: posting.goodsReceiptId,
          supplierInvoiceId: posting.supplierInvoiceId,
          matchRunId: posting.matchRunId,
          accountingEntryId: posting.accountingEntryId,
          shippingPaymentRequestReceiptId:
            posting.shippingPaymentRequestReceiptId,
          supplierPaymentId: posting.supplierPaymentId,
        };
      }
    } else if (request.kind === "CANCEL_ORDER") {
      if (!["DRAFT", "SENT", "CONFIRMED"].includes(po.status)) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "حالة أمر الشراء لا تقبل الإلغاء",
        });
      }
      if (money(po.paidAmount).gt(0) || money(po.paidUsd ?? "0").gt(0)) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "أمر الشراء عليه دفعة مسجلة؛ لا يمكن إلغاؤه",
        });
      }
      const items = await assertCancellationSafeTx(tx, Number(po.id));
      // Cancellation reverses the goods plan, not cash that already left the
      // creator's drawer. Post only the explicitly declared freight; no GRN/AP.
      const shippingPaymentRequestReceiptId =
        po.shippingFundingSource === "DRAWER"
          ? await recognizeShippingAndCustomsInTx(tx, {
              purchaseOrderId: Number(po.id),
              poNumber: po.poNumber,
              branchId: Number(po.branchId),
              shippingCost: String(po.shippingCost ?? "0"),
              customsCost: String(po.customsCost ?? "0"),
              actor: resolvedActor,
              creatorId: Number(po.createdBy),
              deterministicKey: `cancel-shipping:${decisionKey}`,
              recognizedAt: new Date(),
              evidencePrefix: "PO-CANCELLATION-SHIPPING",
              shippingFundingSource: {
                mode: "DRAWER",
                shiftId: po.shippingFundingShiftId,
              },
            })
          : null;
      const releasedAllocations =
        po.currentRevisionId == null
          ? []
          : await releasePurchaseOrderRevisionAllocationsTx(
              tx,
              Number(po.currentRevisionId),
            );
      await tx
        .update(purchaseOrders)
        .set({ status: "CANCELLED" })
        .where(eq(purchaseOrders.id, po.id));
      await restoreVariantsToActiveOpeningStocktakes(
        tx,
        Number(po.branchId),
        items.map((item) => Number(item.variantId)),
      );
      applicationEvidence = {
        releasedRequisitionAllocations: releasedAllocations,
        shippingPaymentRequestReceiptId,
      };
    } else if (request.kind === "SHORT_CLOSE") {
      if (po.status !== "CONFIRMED") {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: appErrorMessage({
            what: "حالة أمر الشراء لم تعد تقبل الإغلاق الجزئي",
            why: `الحالة الحالية للأمر هي ${po.status}.`,
            doThis: "حدّث الشاشة وراجع حالة أمر الشراء.",
          }),
        });
      }
      const settings = await getPurchaseControlSettingsTx(tx, Number(po.branchId));
      const grnItems = await tx
        .select({
          id: goodsReceiptItems.id,
          netReceived: sql<number>`GREATEST(0, ${goodsReceiptItems.acceptedBaseQuantity} - ${goodsReceiptItems.reversedBaseQuantity} - ${goodsReceiptItems.returnedBaseQuantity})`,
        })
        .from(goodsReceiptItems)
        .innerJoin(goodsReceipts, eq(goodsReceipts.id, goodsReceiptItems.goodsReceiptId))
        .where(
          and(
            eq(goodsReceipts.purchaseOrderId, Number(po.id)),
            inArray(goodsReceipts.status, ["POSTED", "PARTIALLY_REVERSED"]),
          ),
        );
      const totalReceived = grnItems.reduce(
        (sum, r) => sum + Math.max(0, Number(r.netReceived ?? 0)),
        0,
      );
      if (totalReceived <= 0) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: appErrorMessage({
            what: "تعذّر الإغلاق الجزئي لعدم وجود كميات مستلَمة",
            why: "تم عكس أو غياب جميع أذونات الاستلام على هذا الأمر.",
            doThis: "استخدم «إلغاء أمر الشراء» بدلاً من الإغلاق الجزئي.",
          }),
        });
      }
      if (settings.blockUninvoicedReceiptsAtClose) {
        const grnItemIds = grnItems.map((r) => Number(r.id));
        const matchedRows = grnItemIds.length
          ? await tx
              .select({
                goodsReceiptItemId: supplierInvoiceMatchAllocations.goodsReceiptItemId,
                matchedQty: supplierInvoiceMatchAllocations.matchedBaseQuantity,
                supplierInvoiceId: supplierInvoiceMatchRuns.supplierInvoiceId,
                runNo: supplierInvoiceMatchRuns.runNo,
              })
              .from(supplierInvoiceMatchAllocations)
              .innerJoin(
                supplierInvoiceMatchRuns,
                eq(supplierInvoiceMatchRuns.id, supplierInvoiceMatchAllocations.matchRunId),
              )
              .innerJoin(
                supplierInvoices,
                eq(supplierInvoices.id, supplierInvoiceMatchRuns.supplierInvoiceId),
              )
              .where(
                and(
                  inArray(supplierInvoiceMatchAllocations.goodsReceiptItemId, grnItemIds),
                  eq(supplierInvoices.status, "POSTED"),
                  ne(supplierInvoiceMatchRuns.outcome, "HOLD"),
                ),
              )
          : [];
        const latestRunByInv = new Map<number, number>();
        for (const r of matchedRows) {
          const invId = Number(r.supplierInvoiceId);
          if (Number(r.runNo) > (latestRunByInv.get(invId) ?? 0)) {
            latestRunByInv.set(invId, Number(r.runNo));
          }
        }
        const matchedByGrn = new Map<number, number>();
        for (const r of matchedRows) {
          if (Number(r.runNo) !== latestRunByInv.get(Number(r.supplierInvoiceId))) continue;
          const gid = Number(r.goodsReceiptItemId);
          matchedByGrn.set(gid, (matchedByGrn.get(gid) ?? 0) + Number(r.matchedQty ?? 0));
        }
        const uninvoicedQty = grnItems.reduce((sum, item) => {
          const rec = Math.max(0, Number(item.netReceived ?? 0));
          const invd = matchedByGrn.get(Number(item.id)) ?? 0;
          return sum + Math.max(0, rec - invd);
        }, 0);
        if (uninvoicedQty > 0) {
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message: appErrorMessage({
              what: "تعذّر الإغلاق الجزئي لوجود استلامات غير مفوترة من المورّد",
              why: `سياسة الفرع تمنع الإغلاق قبل مطابقة الفواتير — المتبقي غير المفوتر: ${uninvoicedQty} وحدة أساس.`,
              doThis: "ثبّت فاتورة المورّد للكميات المستلَمة فعلياً ثم أعد تنفيذ الإغلاق الجزئي.",
            }),
          });
        }
      }
      const releasedAllocations =
        po.currentRevisionId == null
          ? []
          : await releaseUnreceivedPurchaseOrderAllocationsTx(
              tx,
              Number(po.id),
              Number(po.currentRevisionId),
            );
      await tx
        .update(purchaseOrders)
        .set({ status: "SHORT_CLOSED" })
        .where(eq(purchaseOrders.id, po.id));
      applicationEvidence = {
        releasedRequisitionAllocations: releasedAllocations,
        totalReceivedBaseQuantity: totalReceived,
      };
    } else {
      const settings = await getPurchaseControlSettingsTx(
        tx,
        Number(po.branchId),
      );
      if (!settings.requireRequisition || !settings.allowEmergencyOrder) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "إعدادات الفرع لم تعد تسمح بالاستثناء الطارئ",
        });
      }
      if (
        request.revisionId == null ||
        Number(request.revisionId) !== Number(po.currentRevisionId)
      ) {
        throw new TRPCError({
          code: "CONFLICT",
          message: "تغيّرت مراجعة الأمر بعد طلب الاستثناء",
        });
      }
    }
    const approvedAt = new Date();
    await tx
      .update(purchaseOrderControlRequests)
      .set({
        status: "APPROVED",
        pendingGuard: null,
        reviewedBy: actor.userId,
        reviewedAt: approvedAt,
        reviewReason: reason,
        appliedAt: approvedAt,
      })
      .where(eq(purchaseOrderControlRequests.id, input.requestId));
    // إنهاء أي طلبات تحكّم شقيقة معلّقة على أمر الشراء نفسه عند انتقال حالته حتى لا تبقى معلّقة في /my-work
    if (request.kind !== "EMERGENCY_ORDER") {
      await tx
        .update(purchaseOrderControlRequests)
        .set({
          status: "STALE",
          pendingGuard: null,
          reviewedBy: actor.userId,
          reviewedAt: approvedAt,
          reviewReason: "انتهت صلاحية الطلب تلقائياً بعد اعتماد قرار آخر على أمر الشراء",
        })
        .where(
          and(
            eq(purchaseOrderControlRequests.purchaseOrderId, Number(po.id)),
            eq(purchaseOrderControlRequests.status, "PENDING"),
            ne(purchaseOrderControlRequests.id, input.requestId),
          ),
        );
    }
    const [updated] = await tx
      .select({
        status: purchaseOrders.status,
        version: purchaseOrders.version,
      })
      .from(purchaseOrders)
      .where(eq(purchaseOrders.id, po.id))
      .limit(1);
    await appendPurchaseOrderEventTx(tx, {
      eventKey: `PO-CONTROL-APPROVED:${decisionKey}`,
      purchaseOrderId: Number(po.id),
      revisionId:
        request.revisionId == null ? null : Number(request.revisionId),
      requestId: input.requestId,
      branchId: Number(po.branchId),
      eventType: `${request.kind}_APPROVED`,
      reason,
      actorUserId: actor.userId,
      payload: {
        status: updated.status,
        version: updated.version,
        ...applicationEvidence,
      },
    });
    await recordIdempotencyKey(
      tx,
      "purchase.order.control.decide",
      decisionKey,
      input.requestId,
      decisionHash,
    );
    return {
      requestId: input.requestId,
      status: "APPROVED" as const,
      orderStatus: updated.status,
      version: Number(updated.version),
      idempotent: false as const,
    };
  });
}

export async function listPendingPurchaseOrderControls(
  actor: Actor,
  /**
   * `order: "ASC"` = الأقدم أوّلاً (صندوق القرارات): القصّ بالأحدث يُسقط أكثر الطلبات
   * تأخّراً بالضبط حين يكثر المعلَّق (Codex على #1004). المؤشّر `cursor` يخصّ النزول فقط.
   */
  page: {
    limit: number;
    cursor?: number | null;
    order?: "ASC" | "DESC";
    purchaseOrderId?: number | null;
    branchId?: number | null;
    scan?: import("../decisions/scan").ScanPosition | null;
  },
) {
  const db = requireDb();
  const requesterUser = alias(users, "po_control_requester");
  const creatorUser = alias(users, "po_control_creator");
  const elevated = actor.role === "admin" || actor.isOwner === true;
  const branchCondition =
    elevated
      ? page.branchId != null
        ? eq(purchaseOrderControlRequests.branchId, page.branchId)
        : undefined
      : eq(purchaseOrderControlRequests.branchId, actor.branchId);
  return db
    .select({
      id: purchaseOrderControlRequests.id,
      requestKey: purchaseOrderControlRequests.requestKey,
      purchaseOrderId: purchaseOrderControlRequests.purchaseOrderId,
      poNumber: purchaseOrders.poNumber,
      supplierId: purchaseOrders.supplierId,
      supplierName: suppliers.name,
      total: purchaseOrders.total,
      agreedCurrency: purchaseOrders.agreedCurrency,
      agreedRate: purchaseOrders.agreedRate,
      usdTotal: purchaseOrders.usdTotal,
      settlementType: purchaseOrders.settlementType,
      revisionId: purchaseOrderControlRequests.revisionId,
      branchId: purchaseOrderControlRequests.branchId,
      kind: purchaseOrderControlRequests.kind,
      status: purchaseOrderControlRequests.status,
      reason: purchaseOrderControlRequests.reason,
      baseOrderVersion: purchaseOrderControlRequests.baseOrderVersion,
      requestedBy: purchaseOrderControlRequests.requestedBy,
      requestedByName: requesterUser.name,
      requestedAt: purchaseOrderControlRequests.requestedAt,
      creatorId: purchaseOrders.createdBy,
      creatorName: creatorUser.name,
      lastEditedBy: purchaseOrders.lastEditedBy,
      orderVersion: purchaseOrders.version,
      orderStatus: purchaseOrders.status,
      shippingCost: purchaseOrders.shippingCost,
      shippingFundingSource: purchaseOrders.shippingFundingSource,
      shippingFundingShiftId: purchaseOrders.shippingFundingShiftId,
      customsCost: purchaseOrders.customsCost,
    })
    .from(purchaseOrderControlRequests)
    .innerJoin(
      purchaseOrders,
      eq(purchaseOrderControlRequests.purchaseOrderId, purchaseOrders.id),
    )
    .leftJoin(suppliers, eq(purchaseOrders.supplierId, suppliers.id))
    .leftJoin(requesterUser, eq(purchaseOrderControlRequests.requestedBy, requesterUser.id))
    .leftJoin(creatorUser, eq(purchaseOrders.createdBy, creatorUser.id))
    .where(
      and(
        eq(purchaseOrderControlRequests.status, "PENDING"),
        page.purchaseOrderId != null
          ? eq(purchaseOrderControlRequests.purchaseOrderId, page.purchaseOrderId)
          : undefined,
        scanAfter(purchaseOrderControlRequests.id, page.scan),
        branchCondition,
        page.cursor == null
          ? undefined
          : lt(purchaseOrderControlRequests.id, page.cursor),
      ),
    )
    .orderBy(
      page.order === "ASC"
        ? asc(purchaseOrderControlRequests.id)
        : desc(purchaseOrderControlRequests.id),
    )
    .limit(page.limit + 1);
}

export async function getPurchaseOrderControlRequest(
  requestId: number,
  actor: Actor,
) {
  const db = requireDb();
  const [request] = await db
    .select()
    .from(purchaseOrderControlRequests)
    .where(eq(purchaseOrderControlRequests.id, requestId))
    .limit(1);
  if (!request)
    throw new TRPCError({ code: "NOT_FOUND", message: "طلب التحكم غير موجود" });
  assertPurchaseBranch(request, actor);
  return request;
}

export async function listPurchaseOrderEvents(
  purchaseOrderId: number,
  actor: Actor,
) {
  const [po] = await requireDb()
    .select({ branchId: purchaseOrders.branchId })
    .from(purchaseOrders)
    .where(eq(purchaseOrders.id, purchaseOrderId))
    .limit(1);
  if (!po)
    throw new TRPCError({ code: "NOT_FOUND", message: "أمر الشراء غير موجود" });
  assertPurchaseBranch(po, actor);
  const rows = await requireDb()
    .select({
      ...getTableColumns(purchaseOrderEvents),
      actorName: users.name,
    })
    .from(purchaseOrderEvents)
    .leftJoin(users, eq(purchaseOrderEvents.actorUserId, users.id))
    .where(eq(purchaseOrderEvents.purchaseOrderId, purchaseOrderId))
    .orderBy(desc(purchaseOrderEvents.id));
  const submittedKeys = new Set(
    rows
      .filter((r) => r.eventType === "ORDER_SUBMITTED" && r.requestId != null)
      .map((r) => `${Number(r.requestId)}:${r.reason ?? ""}`),
  );
  return rows.filter(
    (r) =>
      !(
        r.eventType === "APPROVE_REVISION_REQUESTED" &&
        r.requestId != null &&
        submittedKeys.has(`${Number(r.requestId)}:${r.reason ?? ""}`)
      ),
  );
}

/**
 * سحب أو إلغاء ذاتي من المنشئ أو مدير الفرع لأمر شراء غير مستلم (DRAFT أو SENT قبل أي إذن استلام GRN أو دفعة).
 * يفك الطريق المسدود حين يرسل الموظف الأمر للاعتماد ثم يكتشف خطأ أو حاجة لإلغائه قبل وصول أي بضاعة.
 */
export async function withdrawPurchaseOrder(
  input: {
    purchaseOrderId: number;
    expectedVersion: number;
    requestKey: string;
    reason: string;
    action: "RETURN_TO_DRAFT" | "CANCEL";
  },
  actor: Actor,
) {
  const reason = validateReason(
    input.reason,
    input.action === "RETURN_TO_DRAFT" ? "سبب سحب الامر للمسودة" : "سبب سحب والغاء الامر",
  );
  const requestKey = validateKey(input.requestKey, "مفتاح سحب الامر");
  const payloadHash = idempotencyHash({
    purchaseOrderId: input.purchaseOrderId,
    expectedVersion: input.expectedVersion,
    action: input.action,
    reason,
  });

  return withTx(async (tx) => {
    if (input.action === "CANCEL") {
      const [previewPo] = await tx
        .select({ branchId: purchaseOrders.branchId })
        .from(purchaseOrders)
        .where(eq(purchaseOrders.id, input.purchaseOrderId))
        .limit(1);
      if (previewPo) {
        await tx
          .select({ id: branches.id })
          .from(branches)
          .where(eq(branches.id, Number(previewPo.branchId)))
          .for("update")
          .limit(1);
      }
    }

    const [po] = await tx
      .select()
      .from(purchaseOrders)
      .where(eq(purchaseOrders.id, input.purchaseOrderId))
      .for("update")
      .limit(1);
    if (!po) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "تعذر سحب امر الشراء",
          why: `امر الشراء رقم ${input.purchaseOrderId} غير موجود او ازيل`,
          doThis: "ارجع الى قائمة اوامر الشراء واختر الامر المطلوب",
        }),
      });
    }
    assertPurchaseBranch(po, actor);

    const replay = await checkIdempotency(
      tx,
      "purchase.order.withdraw",
      requestKey,
      payloadHash,
      { requireStoredHash: true },
    );
    if (replay != null) {
      return {
        purchaseOrderId: Number(po.id),
        orderStatus: po.status,
        idempotent: true as const,
      };
    }

    const isMaker =
      (po.createdBy != null && Number(po.createdBy) === actor.userId) ||
      (po.submittedBy != null && Number(po.submittedBy) === actor.userId);
    const isManagerOrElevated =
      actor.isOwner === true ||
      actor.role === "admin" ||
      actor.role === "manager";
    if (!isMaker && !isManagerOrElevated) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: appErrorMessage({
          what: "تعذر سحب امر الشراء",
          why: "سحب او الغاء الامر قبل الاستلام متاح لمنشئ الامر او مدير الفرع فقط",
          doThis: "اطلب من منشئ الامر او مدير الفرع سحب الامر او الغاءه",
        }),
      });
    }

    if (Number(po.version) !== input.expectedVersion) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "تعذر سحب امر الشراء",
          why: "تغيرت نسخة امر الشراء اثناء فتح الشاشة",
          doThis: "حدث صفحة امر الشراء لقراءة احدث نسخة ثم اعد المحاولة",
        }),
      });
    }

    if (input.action === "RETURN_TO_DRAFT" && po.status !== "SENT") {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعذر اعادة الامر الى المسودة",
          why: `الحالة الحالية (${po.status}) ليست مرسلة بانتظار الاعتماد`,
          doThis: "حدث الصفحة لمراجعة حالة امر الشراء الحالية",
        }),
      });
    }

    if (input.action === "CANCEL" && !["DRAFT", "SENT"].includes(po.status)) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعذر السحب والالغاء المباشر لامر الشراء",
          why: `الامر في حالة (${po.status})؛ السحب المباشر مخصص للمسودات والاوامر المرسلة قبل الاعتماد والاستلام`,
          doThis: "استخدم طلب الغاء الامر المحكوم او الاغلاق الجزئي حسب حالة الاستلام",
        }),
      });
    }

    if (money(po.paidAmount).gt(0) || money(po.paidUsd ?? "0").gt(0)) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعذر سحب او الغاء امر الشراء مباشرة",
          why: "امر الشراء عليه دفعة مالية مسجلة للمورد",
          doThis: "استخدم مسار تسوية او الغاء الدفعة وطلب الالغاء المحكوم",
        }),
      });
    }

    const items = await assertCancellationSafeTx(tx, Number(po.id));
    const [existingGrn] = await tx
      .select({ id: goodsReceipts.id })
      .from(goodsReceipts)
      .where(
        and(
          eq(goodsReceipts.purchaseOrderId, Number(po.id)),
          inArray(goodsReceipts.status, ["POSTED", "PARTIALLY_REVERSED"]),
        ),
      )
      .limit(1);
    if (existingGrn) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعذر سحب او الغاء امر الشراء",
          why: "صدر لامر الشراء اذن استلام مخزني فعلي",
          doThis: "استخدم شاشة عكس استلام البضاعة او الاغلاق الجزئي حسب الحاجة",
        }),
      });
    }

    if (
      input.action === "CANCEL" &&
      po.shippingFundingSource === "DRAWER" &&
      po.createdBy != null &&
      money(po.shippingCost ?? "0").plus(money(po.customsCost ?? "0")).gt(0)
    ) {
      const recordedShippingReceiptId = await recordedPurchaseShippingPaymentTx(tx, {
        purchaseOrderId: Number(po.id),
        branchId: Number(po.branchId),
        creatorId: Number(po.createdBy),
        amount: money(po.shippingCost ?? "0")
          .plus(money(po.customsCost ?? "0"))
          .toFixed(2),
        shiftId: po.shippingFundingShiftId,
      });
      if (recordedShippingReceiptId != null) {
        throw new TRPCError({
          code: "CONFLICT",
          message: appErrorMessage({
            what: "تعذر الالغاء الذاتي لامر الشراء",
            why: "تم تسجيل صرف نقدي لاجور الشحن من الدرج على هذا الامر",
            doThis: "استخدم مسار طلب الغاء الامر المحكوم لمعالجة سند الشحن نظاميا",
          }),
        });
      }
    }

    const now = new Date();
    const pendingRequests = await tx
      .select({
        id: purchaseOrderControlRequests.id,
        kind: purchaseOrderControlRequests.kind,
        revisionId: purchaseOrderControlRequests.revisionId,
      })
      .from(purchaseOrderControlRequests)
      .where(
        and(
          eq(purchaseOrderControlRequests.purchaseOrderId, Number(po.id)),
          eq(purchaseOrderControlRequests.status, "PENDING"),
        ),
      )
      .for("update");

    for (const pending of pendingRequests) {
      await tx
        .update(purchaseOrderControlRequests)
        .set({
          status: "REJECTED",
          pendingGuard: null,
          reviewedBy: actor.userId,
          reviewedAt: now,
          reviewReason: reason,
        })
        .where(eq(purchaseOrderControlRequests.id, Number(pending.id)));
    }

    if (input.action === "RETURN_TO_DRAFT") {
      await tx
        .update(purchaseOrders)
        .set({ status: "DRAFT", submittedBy: null, submittedAt: null })
        .where(eq(purchaseOrders.id, po.id));
      const [afterDraft] = await tx
        .select({ version: purchaseOrders.version })
        .from(purchaseOrders)
        .where(eq(purchaseOrders.id, po.id))
        .limit(1);
      await appendPurchaseOrderEventTx(tx, {
        eventKey: `PO-WITHDRAWN-TO-DRAFT:${requestKey}`,
        purchaseOrderId: Number(po.id),
        revisionId: po.currentRevisionId == null ? null : Number(po.currentRevisionId),
        requestId: pendingRequests[0] ? Number(pendingRequests[0].id) : null,
        branchId: Number(po.branchId),
        eventType: "APPROVE_REVISION_REJECTED",
        reason,
        actorUserId: actor.userId,
        payload: {
          withdrawnByMakerOrManager: true,
          status: "DRAFT",
          version: Number(afterDraft?.version ?? Number(po.version) + 1),
        },
      });
      await recordIdempotencyKey(
        tx,
        "purchase.order.withdraw",
        requestKey,
        Number(po.id),
        payloadHash,
      );
      return {
        purchaseOrderId: Number(po.id),
        orderStatus: "DRAFT" as const,
        idempotent: false as const,
      };
    }

    const releasedAllocations =
      po.currentRevisionId == null
        ? []
        : await releasePurchaseOrderRevisionAllocationsTx(
            tx,
            Number(po.currentRevisionId),
          );
    await tx
      .update(purchaseOrders)
      .set({ status: "CANCELLED" })
      .where(eq(purchaseOrders.id, po.id));
    await restoreVariantsToActiveOpeningStocktakes(
      tx,
      Number(po.branchId),
      items.map((item) => Number(item.variantId)),
    );
    await appendPurchaseOrderEventTx(tx, {
      eventKey: `PO-WITHDRAWN-CANCELLED:${requestKey}`,
      purchaseOrderId: Number(po.id),
      revisionId: po.currentRevisionId == null ? null : Number(po.currentRevisionId),
      requestId: pendingRequests[0] ? Number(pendingRequests[0].id) : null,
      branchId: Number(po.branchId),
      eventType: "CANCEL_ORDER_APPROVED",
      reason,
      actorUserId: actor.userId,
      payload: {
        withdrawnByMakerOrManager: true,
        releasedRequisitionAllocations: releasedAllocations,
      },
    });
    await recordIdempotencyKey(
      tx,
      "purchase.order.withdraw",
      requestKey,
      Number(po.id),
      payloadHash,
    );
    return {
      purchaseOrderId: Number(po.id),
      orderStatus: "CANCELLED" as const,
      idempotent: false as const,
    };
  });
}
