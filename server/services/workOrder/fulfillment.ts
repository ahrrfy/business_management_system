// اِستقبال (تكامل التوصيل، ٤/٨): تصنيف/إعادة تصنيف طريقة التسليم (استلام مباشر ⇄ توصيل) — قبل
// التسليم/الإرسال فقط. يغطي السيناريو (ج): زبون قال «آتي أستلم» ثم غيّر رأيه (أو العكس).
//
// لا يُعدَّل salePrice هنا أبداً — الفرق السعري عند إعادة التصنيف مسؤولية الموظّف (قرار المالك:
// تنبيهٌ واجهيٌّ غير حاجز فقط، لا تعديل تلقائي لمبلغ التزم به العميل مسبقاً).
import { TRPCError } from "@trpc/server";
import { appErrorMessage } from "@shared/errors";
import { extractUnifiedReceiptBaseCode, hasUnifiedReceiptSiblingSuffix } from "@shared/unifiedReceiptCode";
import { and, asc, desc, eq, inArray, like, ne, or, sql } from "drizzle-orm";
import {
  invoices,
  receipts,
  receptionDrafts,
  workOrderEvents,
  workOrders,
} from "../../../drizzle/schema";
import { extractInsertId } from "../../lib/insertId";
import { createPostingIntent, creditLine, debitLine } from "../accounting/postingEngine";
import {
  assertCashOutAvailable,
  lockMaterializedCashReceiptSourceForWrite,
} from "../cash/cashAvailability";
import { createPendingDeliveryRefundTx } from "../delivery/paymentRefunds";
import { refundHeldInvoiceFeeTx } from "../delivery/returns";
import {
  prelockDeliveryFeeTenderTx,
  recordDeliveryFeeHeldInTx,
  type PrelockedDeliveryFeeTender,
} from "../delivery/feeHeld";
import { detachWorkOrderFromOpenFulfillmentRequestsTx } from "../fulfillment/itemLifecycle";
import { checkIdempotency, idempotencyHash, recordIdempotencyKey } from "../idempotency";
import { postEntry } from "../ledgerService";
import { money, round2, toDbMoney } from "../money";
import type { PosExternalPaymentChannel } from "../posExternalPayment";
import { resolveBranchCashShiftTx } from "../shiftService";
import { type Actor, withTx } from "../tx";
import type { Tx } from "../../db";
import { recordWorkOrderEvent } from "../workOrderEvents";
import {
  invoiceFeeHeldStatsTx,
  refundWorkOrderDeliveryFeeHeld,
  workOrderFeeHeldCashNet,
  workOrderFeeHeldNet,
  workOrderPendingFeeOutTotalTx,
} from "./deliveryFeeRefund";
import { assertNoLiveConsignment, assertWorkOrderBranch, loadWorkOrder } from "./helpers";
import Decimal from "decimal.js";

export interface DeliveryFeeTenderInput {
  method: "CASH" | "CARD";
  shiftId?: number | null;
  reference?: string | null;
  externalPaymentAttemptId?: number | null;
  externalPaymentDeviceId?: string | null;
  channel?: Extract<PosExternalPaymentChannel, "PRINT_POS" | "SALES_COLLECTION"> | null;
}

export interface UpdateWorkOrderDeliveryMethodInput {
  workOrderId: number;
  expectedVersion?: number;
  clientRequestId?: string;
  hasDelivery: boolean;
  deliveryAddress?: string | null;
  deliveryPhone?: string | null;
  governorate?: string | null;
  deliveryCost?: string | null;
  deliveryFeeCollection?: "COURIER" | "COUNTER" | "SHOP";
  paymentMode?: "PREPAID" | "COD" | "CREDIT";
  deliveryFeeTender?: DeliveryFeeTenderInput | null;
  /** درج ردّ أمانة الأجرة عند التحوّل لاستلام مباشر (يُلزَم فقط حين يتعدّد الدرج المفتوح). */
  refundShiftId?: number | null;
  /** تأكيد الكاشير صرفَ الأمانة نقداً للزبون — إلزاميّ حين توجد أمانةٌ تُردّ (لا حركة نقدٍ صامتة). */
  confirmFeeRefund?: boolean;
  /** هوية المدير الثاني الذي تحقق الراوتر من بياناته؛ لا تُختزل إلى boolean كي يبقى فصل المهام قابلاً للتدقيق. */
  approvedByManagerId?: number | null;
}

export interface SiblingFeeHolderInfo {
  kind: "WORK_ORDER" | "INVOICE";
  id: number;
  documentNumber: string;
  heldNet: string;
}

async function invoiceFeeHeldNetTx(tx: Tx, invoiceId: number): Promise<ReturnType<typeof money>> {
  const row = (
    await tx
      .select({
        v: sql<string>`COALESCE(SUM(CASE WHEN ${receipts.direction} = 'IN' THEN ${receipts.amount} ELSE -${receipts.amount} END), 0)`,
      })
      .from(receipts)
      .where(
        and(
          eq(receipts.invoiceId, invoiceId),
          eq(receipts.referenceNumber, `DLV-FEE-INV-${invoiceId}`),
          eq(receipts.status, "COMPLETED"),
        ),
      )
  )[0];
  return round2(money(row?.v ?? "0"));
}

export async function findSiblingFeeContextTx(
  tx: Tx,
  wo: { id: number; branchId: number; draftId: number | null; invoiceId: number | null; orderNumber: string },
  opts: { lock?: boolean } = {},
): Promise<{
  siblingsTotal: number;
  siblingFeeHolder: SiblingFeeHolderInfo | null;
}> {
  let siblingRows: Array<{ id: number; orderNumber: string; invoiceId: number | null }> = [];
  if (wo.draftId != null) {
    const q = tx
      .select({ id: workOrders.id, orderNumber: workOrders.orderNumber, invoiceId: workOrders.invoiceId })
      .from(workOrders)
      .where(and(eq(workOrders.draftId, Number(wo.draftId)), ne(workOrders.status, "CANCELLED")))
      .orderBy(asc(workOrders.id));
    siblingRows = opts.lock ? await q.for("update") : await q;
  } else {
    const baseCode = extractUnifiedReceiptBaseCode(wo.orderNumber);
    const hasSiblingShape = hasUnifiedReceiptSiblingSuffix(wo.orderNumber) || wo.invoiceId != null;
    if (baseCode && hasSiblingShape) {
      const q = tx
        .select({ id: workOrders.id, orderNumber: workOrders.orderNumber, invoiceId: workOrders.invoiceId })
        .from(workOrders)
        .where(
          and(
            eq(workOrders.branchId, Number(wo.branchId)),
            ne(workOrders.status, "CANCELLED"),
            or(
              eq(workOrders.orderNumber, baseCode),
              like(workOrders.orderNumber, `${baseCode}-%`),
              ...(wo.invoiceId != null ? [eq(workOrders.invoiceId, Number(wo.invoiceId))] : []),
            ),
          ),
        )
        .orderBy(asc(workOrders.id));
      siblingRows = opts.lock ? await q.for("update") : await q;
    } else if (wo.invoiceId != null) {
      const q = tx
        .select({ id: workOrders.id, orderNumber: workOrders.orderNumber, invoiceId: workOrders.invoiceId })
        .from(workOrders)
        .where(and(eq(workOrders.invoiceId, Number(wo.invoiceId)), ne(workOrders.status, "CANCELLED")))
        .orderBy(asc(workOrders.id));
      siblingRows = opts.lock ? await q.for("update") : await q;
    }
  }

  const candidateInvoiceIds = new Set<number>();
  if (wo.invoiceId != null && siblingRows.length > 1) candidateInvoiceIds.add(Number(wo.invoiceId));
  for (const s of siblingRows) {
    if (Number(s.id) !== Number(wo.id) && s.invoiceId != null) candidateInvoiceIds.add(Number(s.invoiceId));
  }
  if (wo.draftId != null) {
    const [draft] = await tx
      .select({ committedInvoiceId: receptionDrafts.committedInvoiceId })
      .from(receptionDrafts)
      .where(eq(receptionDrafts.id, Number(wo.draftId)))
      .limit(1);
    if (draft?.committedInvoiceId != null) {
      candidateInvoiceIds.add(Number(draft.committedInvoiceId));
    }
    const baseCode = extractUnifiedReceiptBaseCode(wo.orderNumber);
    if (baseCode) {
      const invRows = await tx
        .select({ id: invoices.id })
        .from(invoices)
        .where(
          and(
            eq(invoices.branchId, Number(wo.branchId)),
            or(eq(invoices.invoiceNumber, baseCode), like(invoices.invoiceNumber, `${baseCode}-%`)),
          ),
        )
        .limit(10);
      for (const inv of invRows) candidateInvoiceIds.add(Number(inv.id));
    }
  }

  for (const sib of siblingRows) {
    if (Number(sib.id) === Number(wo.id)) continue;
    const net = await workOrderFeeHeldNet(tx, Number(sib.id));
    if (net.gt(0)) {
      return {
        siblingsTotal: Math.max(siblingRows.length, 1),
        siblingFeeHolder: {
          kind: "WORK_ORDER",
          id: Number(sib.id),
          documentNumber: sib.orderNumber,
          heldNet: net.toFixed(2),
        },
      };
    }
  }

  if (candidateInvoiceIds.size > 0) {
    const invIds = Array.from(candidateInvoiceIds).sort((a, b) => a - b);
    const invRows = await tx
      .select({ id: invoices.id, invoiceNumber: invoices.invoiceNumber })
      .from(invoices)
      .where(inArray(invoices.id, invIds));
    for (const inv of invRows) {
      const net = await invoiceFeeHeldNetTx(tx, Number(inv.id));
      if (net.gt(0)) {
        return {
          siblingsTotal: Math.max(siblingRows.length, 1),
          siblingFeeHolder: {
            kind: "INVOICE",
            id: Number(inv.id),
            documentNumber: inv.invoiceNumber,
            heldNet: net.toFixed(2),
          },
        };
      }
    }
  }

  return {
    siblingsTotal: Math.max(siblingRows.length, 1),
    siblingFeeHolder: null,
  };
}

async function refundInvoiceLevelFeeForWoSwitchTx(
  tx: Tx,
  params: {
    workOrderId: number;
    invoiceId: number;
    branchId: number;
    amount: Decimal;
    actor: Actor & { role?: string };
    refundShiftId?: number | null;
    approvedByManagerId?: number | null;
    reason: string;
  },
): Promise<{ refunded: string; pendingRefundRequested: boolean }> {
  const { workOrderId, invoiceId, branchId, amount, actor, refundShiftId, approvedByManagerId, reason } = params;
  const target = round2(amount);
  if (!target.gt(0)) return { refunded: "0.00", pendingRefundRequested: false };
  const invStats = await invoiceFeeHeldStatsTx(tx, invoiceId, { lock: true });
  const invToRefund = round2(Decimal.min(target, invStats.remainingNet));
  if (!invToRefund.gt(0)) return { refunded: "0.00", pendingRefundRequested: false };

  const pendingWoOut = await workOrderPendingFeeOutTotalTx(tx, workOrderId);
  const invCashNeed = round2(Decimal.min(invToRefund, invStats.cashNet));
  const cashShift = invCashNeed.gt(0)
    ? await resolveBranchCashShiftTx(tx, branchId, refundShiftId ?? null)
    : null;

  if (pendingWoOut.isZero()) {
    const [invRow] = await tx
      .select({ invoiceNumber: invoices.invoiceNumber })
      .from(invoices)
      .where(eq(invoices.id, invoiceId))
      .limit(1);
    const res = await refundHeldInvoiceFeeTx(
      tx,
      {
        invoiceId,
        workOrderId,
        branchId,
        sourceNumber: invRow?.invoiceNumber ?? String(invoiceId),
        reason,
        approvedByManagerId: approvedByManagerId ?? null,
        refundAmount: invToRefund,
      },
      { userId: actor.userId, branchId, role: actor.role },
      cashShift ? { shiftId: cashShift.shiftId, cashBucket: "DRAWER" } : null,
    );
    return {
      refunded: res.feeRefunded ? toDbMoney(invCashNeed) : "0.00",
      pendingRefundRequested: res.pendingFeeRefundReceiptId != null,
    };
  }

  let refundedCashD = money(0);
  if (invCashNeed.gt(0) && cashShift) {
    await assertCashOutAvailable(tx, {
      branchId,
      cashBucket: "DRAWER",
      shiftId: cashShift.shiftId,
      amount: invCashNeed,
      operation: "رد أمانة أجرة توصيل الفاتورة",
    });
    const feeOut = await tx.insert(receipts).values({
      branchId,
      shiftId: cashShift.shiftId,
      invoiceId,
      direction: "OUT",
      amount: toDbMoney(invCashNeed),
      paymentMethod: "CASH",
      cashBucket: "DRAWER",
      status: "COMPLETED",
      approvalStatus: "APPROVED",
      partyType: "OTHER",
      referenceNumber: `DLV-FEE-INV-${invoiceId}`,
      description: reason,
      createdBy: actor.userId,
      ...(approvedByManagerId == null
        ? {}
        : { approvedBy: approvedByManagerId, approvedAt: new Date() }),
    });
    const feeOutId = extractInsertId(feeOut);
    await postEntry(tx, {
      entryType: "DELIVERY_FEE_HELD",
      dedupeKey: `DELIVERY_FEE_HELD_REFUND:INV:${invoiceId}:R:${feeOutId}`,
      branchId,
      invoiceId,
      receiptId: feeOutId,
      amount: invCashNeed.neg(),
      notes: reason,
      postingSourceComponents: {
        roleDebits: { COURIER_PAYABLE: invCashNeed },
        roleCredits: { CASH: invCashNeed },
      },
      postingIntent: createPostingIntent(
        "DELIVERY_FEE_HELD_PAYOUT",
        "DELIVERY_FEE_HELD",
        [debitLine("COURIER_PAYABLE", invCashNeed), creditLine("CASH", invCashNeed)],
        {
          roleDebits: { COURIER_PAYABLE: invCashNeed },
          roleCredits: { CASH: invCashNeed },
        },
      ),
    });
    refundedCashD = invCashNeed;
  }

  let pendingRequested = false;
  const nonCashTarget = round2(Decimal.max(0, invToRefund.minus(refundedCashD)));
  if (nonCashTarget.gt(0)) {
    const [invRow] = await tx
      .select({ invoiceNumber: invoices.invoiceNumber, customerId: invoices.customerId })
      .from(invoices)
      .where(eq(invoices.id, invoiceId))
      .limit(1);
    const invRows = await tx
      .select({ id: receipts.id, amount: receipts.amount, paymentMethod: receipts.paymentMethod })
      .from(receipts)
      .where(
        and(
          eq(receipts.invoiceId, invoiceId),
          eq(receipts.referenceNumber, `DLV-FEE-INV-${invoiceId}`),
          eq(receipts.direction, "IN"),
          eq(receipts.status, "COMPLETED"),
          eq(receipts.approvalStatus, "APPROVED"),
        ),
      )
      .orderBy(asc(receipts.id))
      .for("update");
    let rem = nonCashTarget;
    for (const src of invRows) {
      if (rem.lte(0)) break;
      if (src.paymentMethod === "CASH") continue;
      if (!["CARD", "TRANSFER", "WALLET", "CHECK"].includes(src.paymentMethod)) continue;
      const take = round2(Decimal.min(rem, money(src.amount)));
      if (take.lte(0)) continue;
      rem = round2(rem.minus(take));
      await createPendingDeliveryRefundTx(
        tx,
        {
          invoiceSource: {
            invoiceId,
            branchId,
            sourceNumber: invRow?.invoiceNumber ?? String(invoiceId),
          },
          kind: "FEE",
          method: src.paymentMethod as "CARD" | "TRANSFER" | "WALLET" | "CHECK",
          amount: toDbMoney(take),
          sourceReceiptIds: [Number(src.id)],
          customerId: invRow?.customerId != null ? Number(invRow.customerId) : null,
        },
        { userId: actor.userId, branchId, role: actor.role },
      );
      pendingRequested = true;
    }
  }
  return { refunded: toDbMoney(refundedCashD), pendingRefundRequested: pendingRequested };
}

export async function updateWorkOrderDeliveryMethod(
  input: UpdateWorkOrderDeliveryMethodInput,
  actor: Actor & { role?: string },
) {
  return withTx(async (tx) => {
    const clientRequestId = input.clientRequestId?.trim() || null;
    const requestFingerprint = clientRequestId
      ? idempotencyHash({
          workOrderId: Number(input.workOrderId),
          hasDelivery: Boolean(input.hasDelivery),
          deliveryAddress: input.deliveryAddress?.trim() || null,
          deliveryPhone: input.deliveryPhone?.trim() || null,
          governorate: input.governorate?.trim() || null,
          deliveryCost:
            input.deliveryCost !== undefined
              ? input.deliveryCost
                ? round2(money(input.deliveryCost)).toFixed(2)
                : "0.00"
              : null,
          deliveryFeeCollection: input.deliveryFeeCollection ?? null,
          paymentMode: input.paymentMode ?? null,
          deliveryFeeTender: input.deliveryFeeTender ?? null,
          confirmFeeRefund: input.confirmFeeRefund === true,
          refundShiftId: input.refundShiftId ?? null,
        })
      : null;

    if (clientRequestId) {
      const existingId = await checkIdempotency(
        tx,
        "workOrder.setDeliveryMethod",
        clientRequestId,
        requestFingerprint,
        { requireStoredHash: true },
      );
      if (existingId != null) {
        if (Number(existingId) !== Number(input.workOrderId)) {
          throw new TRPCError({
            code: "CONFLICT",
            message: appErrorMessage({
              what: "تعذّر تحديث طريقة التسليم",
              why: `مفتاح العملية مستعمَل لأمر شغل آخر (#${existingId})`,
              doThis: "أغلق النافذة وأعد المحاولة من صفحة أمر الشغل الحالية",
            }),
          });
        }
        const [replayedWo] = await tx
          .select({ id: workOrders.id, hasDelivery: workOrders.hasDelivery })
          .from(workOrders)
          .where(eq(workOrders.id, Number(input.workOrderId)))
          .limit(1);
        const [replayEv] = await tx
          .select({ payload: workOrderEvents.payload })
          .from(workOrderEvents)
          .where(
            and(
              eq(workOrderEvents.workOrderId, Number(input.workOrderId)),
              eq(workOrderEvents.eventType, "DELIVERY_RECLASSIFIED"),
            ),
          )
          .orderBy(desc(workOrderEvents.id))
          .limit(1);
        const evPayload = (replayEv?.payload ?? {}) as {
          collectedFee?: string;
          refundedFee?: string;
          feeReceiptId?: number | null;
          pendingFeeRefundRequested?: boolean;
        };
        return {
          workOrderId: Number(replayedWo?.id ?? input.workOrderId),
          hasDelivery: Boolean(replayedWo?.hasDelivery ?? input.hasDelivery),
          collectedFee: evPayload.collectedFee ?? "0.00",
          refundedFee: evPayload.refundedFee ?? "0.00",
          feeReceiptId: evPayload.feeReceiptId ?? null,
          pendingFeeRefundRequested: Boolean(evPayload.pendingFeeRefundRequested),
          idempotentReplay: true as const,
        };
      }
    }

    // ─── Preview read before acquiring any row locks (canonical lock order: tender/cash -> workOrders -> invoices -> receipts) ───
    const [previewWo] = await tx
      .select({
        id: workOrders.id,
        branchId: workOrders.branchId,
        status: workOrders.status,
        draftId: workOrders.draftId,
        invoiceId: workOrders.invoiceId,
        orderNumber: workOrders.orderNumber,
        deliveryCost: workOrders.deliveryCost,
        deliveryFeeCollection: workOrders.deliveryFeeCollection,
      })
      .from(workOrders)
      .where(eq(workOrders.id, input.workOrderId))
      .limit(1);
    if (!previewWo) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "أمر الشغل غير موجود",
          why: `لا يوجد أمر شغل مسجّل بالرقم #${input.workOrderId}`,
          doThis: "حدّث قائمة أوامر الشغل واختر أمراً قائماً",
        }),
      });
    }
    assertWorkOrderBranch(previewWo, actor);

    const previewCostStr =
      input.deliveryCost !== undefined
        ? input.deliveryCost
          ? round2(money(input.deliveryCost)).toFixed(2)
          : "0.00"
        : String(previewWo.deliveryCost ?? "0.00");
    const previewCostD = round2(money(previewCostStr));
    const previewFeeCollection = input.deliveryFeeCollection ?? previewWo.deliveryFeeCollection;
    const previewWoHeld = await workOrderFeeHeldNet(tx, Number(previewWo.id));
    const previewInvStats =
      previewWo.invoiceId != null
        ? await invoiceFeeHeldStatsTx(tx, Number(previewWo.invoiceId))
        : null;
    const previewTotalHeld = round2(previewWoHeld.plus(previewInvStats?.remainingNet ?? money(0)));
    const previewSibContext = await findSiblingFeeContextTx(tx, {
      id: Number(previewWo.id),
      branchId: Number(previewWo.branchId),
      draftId: previewWo.draftId == null ? null : Number(previewWo.draftId),
      invoiceId: previewWo.invoiceId == null ? null : Number(previewWo.invoiceId),
      orderNumber: previewWo.orderNumber,
    });

    let prelockedTender: PrelockedDeliveryFeeTender | null = null;
    if (
      input.hasDelivery &&
      previewFeeCollection === "COUNTER" &&
      previewCostD.gt(previewTotalHeld) &&
      previewSibContext.siblingFeeHolder == null
    ) {
      const previewDelta = round2(previewCostD.minus(previewTotalHeld));
      if (!input.deliveryFeeTender) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: appErrorMessage({
            what: "تعذّر تفعيل تحصيل أجرة التوصيل بالكاونتر",
            why: `يلزم قبض أمانة أجرة توصيل بقيمة ${previewDelta.toFixed(2)} د.ع من الزبون الآن (نقداً أو بالبطاقة)`,
            doThis: "اختر وسيلة قبض الأجرة وأكمل بيانات الدفع ثم أعد الحفظ",
          }),
        });
      }
      prelockedTender = await prelockDeliveryFeeTenderTx(tx, {
        branchId: Number(previewWo.branchId),
        amount: previewDelta,
        tender: {
          method: input.deliveryFeeTender.method,
          shiftId: input.deliveryFeeTender.shiftId ?? null,
          reference: input.deliveryFeeTender.reference ?? null,
          externalPaymentAttemptId: input.deliveryFeeTender.externalPaymentAttemptId ?? null,
          externalPaymentDeviceId: input.deliveryFeeTender.externalPaymentDeviceId ?? null,
          channel: input.deliveryFeeTender.channel ?? "PRINT_POS",
        },
        actor,
        defaultChannel: "PRINT_POS",
        preferredShiftType: "RECEPTION",
      });
    } else if (input.confirmFeeRefund === true) {
      const previewCashNet = round2(
        (await workOrderFeeHeldCashNet(tx, Number(previewWo.id))).plus(previewInvStats?.cashNet ?? money(0)),
      );
      const needsRefund =
        previewCashNet.gt(0) &&
        (!input.hasDelivery ||
          previewFeeCollection !== "COUNTER" ||
          (previewFeeCollection === "COUNTER" && previewCostD.lt(previewTotalHeld)));
      if (needsRefund) {
        const cashShift = await resolveBranchCashShiftTx(
          tx,
          Number(previewWo.branchId),
          input.refundShiftId ?? null,
        );
        await lockMaterializedCashReceiptSourceForWrite(tx, {
          branchId: Number(previewWo.branchId),
          shiftId: cashShift.shiftId,
          cashBucket: "DRAWER",
          paymentMethod: "CASH",
          status: "COMPLETED",
          approvalStatus: "APPROVED",
        });
      }
    }

    // ─── Lock sibling workOrders in canonical ascending ID order ───
    const sibContext = await findSiblingFeeContextTx(
      tx,
      {
        id: Number(previewWo.id),
        branchId: Number(previewWo.branchId),
        draftId: previewWo.draftId == null ? null : Number(previewWo.draftId),
        invoiceId: previewWo.invoiceId == null ? null : Number(previewWo.invoiceId),
        orderNumber: previewWo.orderNumber,
      },
      { lock: true },
    );

    const wo = await loadWorkOrder(tx, input.workOrderId);
    assertWorkOrderBranch(wo, actor);
    if (
      input.expectedVersion != null &&
      Number(wo.version) !== Number(input.expectedVersion)
    ) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "تعذّر تحديث طريقة التسليم",
          why: "تغيّر أمر الشغل منذ فتحه في شاشتك",
          doThis: "حدّث الصفحة ثم أعد ضبط طريقة التسليم",
        }),
      });
    }
    if (wo.status === "DELIVERED" || wo.status === "CANCELLED") {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message:
          wo.status === "DELIVERED"
            ? "الأمر مُسلَّم/مُرسَل بالفعل — استخدم مسار تحويل الفاتورة للتوصيل"
            : "لا يمكن تعديل أمرٍ ملغى",
      });
    }
    await assertNoLiveConsignment(tx, input.workOrderId, "reclassify", wo.invoiceId);
    if (input.hasDelivery && !input.deliveryAddress?.trim()) {
      throw new TRPCError({ code: "BAD_REQUEST", message: "عنوان التوصيل مطلوب عند تفعيل التوصيل" });
    }

    const deliveryCost =
      input.deliveryCost !== undefined
        ? input.deliveryCost
          ? round2(money(input.deliveryCost)).toFixed(2)
          : "0.00"
        : wo.deliveryCost;
    const targetCostD = round2(money(deliveryCost ?? "0"));
    const targetFeeCollection = input.deliveryFeeCollection ?? wo.deliveryFeeCollection;

    if (input.hasDelivery && targetFeeCollection === "COUNTER" && !targetCostD.gt(0)) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "أجرة التوصيل مطلوبة عند التحصيل بالكاونتر",
          why: "اختيار «مقبوضة مسبقاً عند الاستقبال» يتطلب تحديد أجرة توصيل موجبة أكبر من صفر",
          doThis: "أدخل قيمة أجرة التوصيل أو اختر «يدفعها الزبون للمندوب» / «توصيل مجاني (على المكتبة)»",
        }),
      });
    }

    const currentHeld = await workOrderFeeHeldNet(tx, Number(wo.id));
    const currentInvStats =
      wo.invoiceId != null ? await invoiceFeeHeldStatsTx(tx, Number(wo.invoiceId), { lock: true }) : null;
    const currentInvHeld = currentInvStats?.remainingNet ?? money(0);
    const totalHeld = round2(currentHeld.plus(currentInvHeld));
    let refundedFee = "0.00";
    let collectedFee = "0.00";
    let feeReceiptId: number | null = null;
    let pendingFeeRefundRequested = false;

    if (!input.hasDelivery) {
      await detachWorkOrderFromOpenFulfillmentRequestsTx(tx, {
        workOrderId: Number(wo.id),
        invoiceId: wo.invoiceId == null ? null : Number(wo.invoiceId),
        actorUserId: actor.userId,
        reason: "تحويل أمر الشغل إلى استلام مباشر بالفرع",
      });
      if (totalHeld.gt(0)) {
        if (input.confirmFeeRefund !== true) {
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message: appErrorMessage({
              what: "تعذّر التحويل إلى استلام مباشر قبل ردّ أمانة أجرة التوصيل",
              why: `على الطلب أمانة أجرة توصيل مقبوضة بقيمة ${totalHeld.toFixed(2)} د.ع`,
              doThis: "فعّل خيار تأكيد ردّ الأمانة للزبون ثم أعد الحفظ",
            }),
          });
        }
        let refundedD = money(0);
        if (currentHeld.gt(0)) {
          const r = await refundWorkOrderDeliveryFeeHeld(tx, {
            workOrderId: Number(wo.id),
            invoiceId: wo.invoiceId == null ? null : Number(wo.invoiceId),
            branchId: Number(wo.branchId),
            actor,
            refundShiftId: input.refundShiftId ?? null,
            approvedByManagerId: input.approvedByManagerId ?? null,
            reason: "ردّ أمانة أجرة توصيل (تحوّل لاستلام مباشر)",
          });
          refundedD = refundedD.plus(money(r.refunded));
          pendingFeeRefundRequested = pendingFeeRefundRequested || Boolean(r.pendingRefundRequested);
        }
        if (currentInvHeld.gt(0) && wo.invoiceId != null) {
          const rInv = await refundInvoiceLevelFeeForWoSwitchTx(tx, {
            workOrderId: Number(wo.id),
            invoiceId: Number(wo.invoiceId),
            branchId: Number(wo.branchId),
            amount: currentInvHeld,
            actor,
            refundShiftId: input.refundShiftId ?? null,
            approvedByManagerId: input.approvedByManagerId ?? null,
            reason: "ردّ أمانة أجرة توصيل الفاتورة (تحوّل لاستلام مباشر)",
          });
          refundedD = refundedD.plus(money(rInv.refunded));
          pendingFeeRefundRequested = pendingFeeRefundRequested || rInv.pendingRefundRequested;
        }
        refundedFee = toDbMoney(refundedD);
      }
    } else if (targetFeeCollection !== "COUNTER") {
      if (totalHeld.gt(0)) {
        if (input.confirmFeeRefund !== true) {
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message: appErrorMessage({
              what: "تعذّر تغيير جهة تحصيل أجرة التوصيل قبل تصفية الأمانة المقبوضة",
              why: `توجد أمانة أجرة توصيل مقبوضة بالكاشير بقيمة ${totalHeld.toFixed(2)} د.ع ولا يجوز تحويل التحصيل إلى ${targetFeeCollection === "COURIER" ? "المندوب" : "المكتبة"} دون ردّها أولاً.`,
              doThis: "أكّد ردّ أمانة أجرة التوصيل للزبون ثم أعد الحفظ.",
            }),
          });
        }
        let refundedD = money(0);
        if (currentHeld.gt(0)) {
          const r = await refundWorkOrderDeliveryFeeHeld(tx, {
            workOrderId: Number(wo.id),
            invoiceId: wo.invoiceId == null ? null : Number(wo.invoiceId),
            branchId: Number(wo.branchId),
            actor,
            refundShiftId: input.refundShiftId ?? null,
            approvedByManagerId: input.approvedByManagerId ?? null,
            reason: `ردّ أمانة أجرة توصيل قبل تغيير سياسة التحصيل إلى ${targetFeeCollection}`,
          });
          refundedD = refundedD.plus(money(r.refunded));
          pendingFeeRefundRequested = pendingFeeRefundRequested || Boolean(r.pendingRefundRequested);
        }
        if (currentInvHeld.gt(0) && wo.invoiceId != null) {
          const rInv = await refundInvoiceLevelFeeForWoSwitchTx(tx, {
            workOrderId: Number(wo.id),
            invoiceId: Number(wo.invoiceId),
            branchId: Number(wo.branchId),
            amount: currentInvHeld,
            actor,
            refundShiftId: input.refundShiftId ?? null,
            approvedByManagerId: input.approvedByManagerId ?? null,
            reason: `ردّ أمانة أجرة توصيل الفاتورة قبل تغيير سياسة التحصيل إلى ${targetFeeCollection}`,
          });
          refundedD = refundedD.plus(money(rInv.refunded));
          pendingFeeRefundRequested = pendingFeeRefundRequested || rInv.pendingRefundRequested;
        }
        refundedFee = toDbMoney(refundedD);
      }
    } else {
      // input.hasDelivery === true && targetFeeCollection === "COUNTER"
      if (sibContext.siblingFeeHolder != null) {
        if (targetCostD.gt(totalHeld)) {
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message: appErrorMessage({
              what: "أمانة أجرة التوصيل محصّلة مسبقاً على المستند الرئيسي للطلب الموحّد",
              why: `المستند الشقيق (${sibContext.siblingFeeHolder.documentNumber}) يحمل أمانة أجرة توصيل بقيمة ${sibContext.siblingFeeHolder.heldNet} د.ع؛ لا يجوز تكرار قبض الأجرة على أمر شقيق.`,
              doThis: "اترك تحصيل الأجرة على المندوب أو على المكتبة لهذا الأمر الشقيق، أو عدّل الأجرة على المستند الرئيسي.",
            }),
          });
        }
      } else if (targetCostD.gt(totalHeld)) {
        const delta = round2(targetCostD.minus(totalHeld));
        if (!input.deliveryFeeTender) {
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message: appErrorMessage({
              what: "تعذّر تفعيل تحصيل أجرة التوصيل بالكاونتر",
              why: `يلزم قبض أمانة أجرة توصيل بقيمة ${delta.toFixed(2)} د.ع من الزبون الآن`,
              doThis: "اختر الدفع نقداً أو بالبطاقة وأكمل التحصيل ثم أعد الحفظ",
            }),
          });
        }
        if (prelockedTender == null) {
          prelockedTender = await prelockDeliveryFeeTenderTx(tx, {
            branchId: Number(wo.branchId),
            amount: delta,
            tender: {
              method: input.deliveryFeeTender.method,
              shiftId: input.deliveryFeeTender.shiftId ?? null,
              reference: input.deliveryFeeTender.reference ?? null,
              externalPaymentAttemptId: input.deliveryFeeTender.externalPaymentAttemptId ?? null,
              externalPaymentDeviceId: input.deliveryFeeTender.externalPaymentDeviceId ?? null,
              channel: input.deliveryFeeTender.channel ?? "PRINT_POS",
            },
            actor,
            defaultChannel: "PRINT_POS",
            preferredShiftType: "RECEPTION",
          });
        } else if (
          prelockedTender.attempt != null &&
          !round2(money(prelockedTender.attempt.amount)).eq(delta)
        ) {
          throw new TRPCError({
            code: "CONFLICT",
            message: appErrorMessage({
              what: "تغيّر مبلغ فرق أمانة التوصيل أثناء الحفظ",
              why: `المبلغ المؤكَّد على البطاقة (${prelockedTender.attempt.amount}) لا يطابق الفرق الحالي (${delta.toFixed(2)})`,
              doThis: "أعد فتح نافذة التعديل وتحقّق من المبلغ قبل التأكيد",
            }),
          });
        }
        const rec = await recordDeliveryFeeHeldInTx(tx, {
          branchId: Number(wo.branchId),
          shiftId: prelockedTender.shiftId,
          workOrderId: Number(wo.id),
          tender: {
            method: input.deliveryFeeTender.method,
            shiftId: input.deliveryFeeTender.shiftId ?? null,
            reference: input.deliveryFeeTender.reference ?? null,
            externalPaymentAttemptId: input.deliveryFeeTender.externalPaymentAttemptId ?? null,
            externalPaymentDeviceId: input.deliveryFeeTender.externalPaymentDeviceId ?? null,
            channel: input.deliveryFeeTender.channel ?? "PRINT_POS",
          },
          prelockedTender,
          amount: delta,
          actorUserId: actor.userId,
          actorRole: actor.role,
          preferredShiftType: "RECEPTION",
          bindExternalAttempt: input.deliveryFeeTender.method !== "CASH",
          description: `أجرة توصيل مقبوضة أمانةً للمندوب — طلب ${wo.orderNumber}`,
        });
        collectedFee = delta.toFixed(2);
        feeReceiptId = rec.receiptId;
      } else if (targetCostD.lt(totalHeld)) {
        const excess = round2(totalHeld.minus(targetCostD));
        if (input.confirmFeeRefund !== true) {
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message: appErrorMessage({
              what: "تخفيض أجرة التوصيل المقبوضة يتطلّب ردّ الفرق للزبون",
              why: `الأمانة المقبوضة حالياً ${totalHeld.toFixed(2)} د.ع والأجرة الجديدة ${targetCostD.toFixed(2)} د.ع — يلزم ردّ الفائض (${excess.toFixed(2)} د.ع).`,
              doThis: "أكّد ردّ فرق الأمانة للزبون ثم أعد الحفظ",
            }),
          });
        }
        let refundedD = money(0);
        const woTake = round2(Decimal.min(excess, currentHeld));
        if (woTake.gt(0)) {
          const partialWo = await refundWorkOrderDeliveryFeeHeld(tx, {
            workOrderId: Number(wo.id),
            invoiceId: wo.invoiceId == null ? null : Number(wo.invoiceId),
            branchId: Number(wo.branchId),
            amount: woTake,
            actor,
            refundShiftId: input.refundShiftId ?? null,
            approvedByManagerId: input.approvedByManagerId ?? null,
            reason: "ردّ فائض أمانة أجرة توصيل بعد تخفيض الأجرة",
          });
          refundedD = refundedD.plus(money(partialWo.refunded));
          pendingFeeRefundRequested =
            pendingFeeRefundRequested || Boolean(partialWo.pendingRefundRequested);
        }
        const invTake = round2(excess.minus(woTake));
        if (invTake.gt(0) && wo.invoiceId != null) {
          const partialInv = await refundInvoiceLevelFeeForWoSwitchTx(tx, {
            workOrderId: Number(wo.id),
            invoiceId: Number(wo.invoiceId),
            branchId: Number(wo.branchId),
            amount: invTake,
            actor,
            refundShiftId: input.refundShiftId ?? null,
            approvedByManagerId: input.approvedByManagerId ?? null,
            reason: "ردّ فائض أمانة أجرة توصيل الفاتورة بعد تخفيض الأجرة",
          });
          refundedD = refundedD.plus(money(partialInv.refunded));
          pendingFeeRefundRequested = pendingFeeRefundRequested || partialInv.pendingRefundRequested;
        }
        refundedFee = toDbMoney(refundedD);
      }
    }

    const resolvedFeeCollection =
      !input.hasDelivery && (money(refundedFee).gt(0) || pendingFeeRefundRequested)
        ? ("COURIER" as const)
        : input.hasDelivery && input.deliveryFeeCollection
          ? pendingFeeRefundRequested && wo.deliveryFeeCollection === "COUNTER"
            ? ("COUNTER" as const)
            : input.deliveryFeeCollection
          : undefined;
    const resolvedPaymentMode =
      input.paymentMode && (!input.hasDelivery ? input.paymentMode !== "COD" : true)
        ? input.paymentMode
        : !input.hasDelivery && wo.paymentMode === "COD"
          ? ("PREPAID" as const)
          : undefined;

    await tx
      .update(workOrders)
      .set({
        hasDelivery: !!input.hasDelivery,
        deliveryAddress: input.hasDelivery ? (input.deliveryAddress?.trim() || null) : null,
        deliveryPhone: input.hasDelivery ? (input.deliveryPhone?.trim() || null) : null,
        deliveryCost: input.hasDelivery ? deliveryCost : "0.00",
        ...(resolvedFeeCollection ? { deliveryFeeCollection: resolvedFeeCollection } : {}),
        ...(resolvedPaymentMode ? { paymentMode: resolvedPaymentMode } : {}),
      })
      .where(eq(workOrders.id, Number(wo.id)));

    if (wo.invoiceId != null) {
      await tx
        .update(invoices)
        .set({
          hasDelivery: !!input.hasDelivery,
          deliveryAddress: input.hasDelivery ? (input.deliveryAddress?.trim() || null) : null,
          deliveryPhone: input.hasDelivery ? (input.deliveryPhone?.trim() || null) : null,
          deliveryGovernorate: input.hasDelivery ? (input.governorate?.trim() || null) : null,
          plannedDeliveryFee: input.hasDelivery ? (deliveryCost ?? "0.00") : "0.00",
          deliveryFeeCollection:
            resolvedFeeCollection ?? (input.hasDelivery ? targetFeeCollection : "COURIER"),
        })
        .where(eq(invoices.id, Number(wo.invoiceId)));
    }

    await recordWorkOrderEvent(tx, {
      workOrderId: Number(wo.id),
      eventType: "DELIVERY_RECLASSIFIED",
      payload: {
        fromHasDelivery: Boolean(wo.hasDelivery),
        toHasDelivery: Boolean(input.hasDelivery),
        governorate: input.hasDelivery ? (input.governorate?.trim() || null) : null,
        deliveryCost: input.hasDelivery ? deliveryCost : "0.00",
        deliveryFeeCollection: resolvedFeeCollection ?? wo.deliveryFeeCollection,
        paymentMode: resolvedPaymentMode ?? wo.paymentMode,
        collectedFee,
        refundedFee,
        feeReceiptId,
        pendingFeeRefundRequested,
        clientRequestId,
      },
      actorUserId: actor.userId,
      branchId: Number(wo.branchId),
      seq: clientRequestId || `reclassify-v${Number(wo.version)}`,
    });

    if (clientRequestId) {
      await recordIdempotencyKey(
        tx,
        "workOrder.setDeliveryMethod",
        clientRequestId,
        Number(wo.id),
        requestFingerprint,
      );
    }

    return {
      workOrderId: Number(wo.id),
      hasDelivery: !!input.hasDelivery,
      collectedFee,
      refundedFee,
      feeReceiptId,
      pendingFeeRefundRequested,
    };
  });
}
