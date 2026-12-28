import { createHash } from "node:crypto";
import { and, eq, inArray, or, sql } from "drizzle-orm";
import type Decimal from "decimal.js";
import {
  customers,
  invoices,
  suppliers,
  users,
  deliveryParties,
  deliveryConsignments,
  deliveryEvents,
  accountingEntries,
  receipts,
  shifts,
} from "../../../drizzle/schema";
import {
  fulfillmentCharges,
  fulfillmentChargePayments,
  fulfillmentRequestItems,
  fulfillmentRequests,
  type FulfillmentCharge,
} from "../../../drizzle/fulfillmentSchema";
import type {
  FulfillmentChargeCategory,
  FulfillmentMutationIdentity,
} from "../../../shared/fulfillment";
import { moduleAccessAllowed } from "../../../shared/permissions";
import type { Tx } from "../../db";
import { extractInsertId } from "../../lib/insertId";
import { retryOnDup } from "../../lib/retryDup";
import { assertCreditLimit } from "../../lib/credit";
import { withTx, type Actor } from "../tx";
import { money, toDbMoney } from "../money";
import { logAuditTx } from "../auditService";
import { findIdempotentRefId } from "../idempotency";
import { reserveExternalRefundConfirmationTx } from "../externalRefundConfirmation";
import { assertOperationAuthorityTx, loadOperationUserTx } from "../authorization/operationAuthority";
import { loadCurrentOperationalAuthorityTx } from "../authorization/currentOperationalAuthority";
import { isServiceChargeWithinCap } from "../../../shared/atomicPermissions";
import {
  adjustCustomerBalance,
  adjustDeliveryBalance,
  adjustSupplierBalance,
  postEntry,
} from "../ledgerService";
import {
  assertCashOutAvailable,
  assertTreasuryOutException,
  computeDrawerCashBalance,
  lockMaterializedCashReceiptSourceForWrite,
  authorizeExternalTreasuryDisbursement,
  assertApprovedTreasuryOutAvailable,
} from "../cash/cashAvailability";
import {
  lockConfirmedExternalPaymentAttempt,
  consumeExternalReceiptAllocationsTx,
} from "../posExternalPayment";
import { shortfallAssignedForConsignmentTx } from "../delivery/openParcelPredicates";
import {
  deliveryDispatchMemoIntent,
  deliveryRemitIntent,
} from "../delivery/posting";
import { syncInvoiceSadaqahInTx } from "../zakatSadaqah/invoiceHook";
import {
  activeConsignmentAssignedChargeIdsTx,
  settleAssignedChargeAtCounterTx,
} from "./chargeDelivery";
import {
  appendDeliveryEvent,
  appendDeliveryLedgerEntry,
  assertConsignmentStatusTransition,
} from "../delivery/lifecycle";
import {
  assertFulfillmentBranch,
  assertFulfillmentVersion,
  fulfillmentError,
  fulfillmentMutationContext,
  findFulfillmentReplayTx,
  recordFulfillmentMutationTx,
  loadFulfillmentChargeTx,
  loadFulfillmentRequestTx,
} from "./core";
import {
  chargeAccrualIntent,
  chargeRecognitionIntent,
  chargeCollectionIntent,
  chargeCostIntent,
  chargeCostReversalIntent,
  chargeCreditIntent,
  chargeRefundIntent,
  chargePayeeIntent,
  chargePayableRole,
  chargeCustodyIntent,
  immediateServiceAccrualIntent,
  immediateServiceIntent,
} from "./chargePosting";
import type {
  CheckoutServiceCharge,
  CheckoutChargeAllocation,
} from "../../../shared/checkoutCharges";
import {
  authorizeCheckoutServicesTx,
  assertCheckoutAuthorityTx,
  type CheckoutAuthorityPath,
} from "../checkoutChargesPolicy";
import {
  fulfillmentCostVisibleTx,
  projectFulfillmentChargeCost,
} from "./visibility";

export type ChargeTender = {
  method: "CASH" | "CARD" | "TRANSFER" | "WALLET";
  cashBucket?: "DRAWER" | "TREASURY" | null;
  shiftId?: number | null;
  reference?: string | null;
  externalPaymentAttemptId?: number | null;
  externalPaymentDeviceId?: string | null;
};
export type CreateFulfillmentChargeInput = {
  branchId: number;
  requestId?: number | null;
  customerId?: number | null;
  category: FulfillmentChargeCategory;
  description: string;
  amount: string;
  externalCost: string;
  payeeSupplierId?: number | null;
  payeePartyId?: number | null;
  payeeUserId?: number | null;
  payeeName?: string | null;
  payeePhone?: string | null;
  reason?: string | null;
  clientRequestId: string;
};
type Transition = FulfillmentMutationIdentity & { id: number };
export type ChargeAllocation = {
  chargeId: number;
  expectedVersion: number;
  amount: string;
};
export type CollectFulfillmentChargesInput = {
  branchId: number;
  clientRequestId: string;
  allocations: ChargeAllocation[];
  amount: string;
  tender: ChargeTender;
  tenders?: Array<{
    amount: string;
    tender: ChargeTender;
  }>;
};
type CourierCollection = {
  branchId: number;
  clientRequestId: string;
  allocations: ChargeAllocation[];
  partyId: number;
  consignmentId: number;
};

const zero = () => money("0");
function positive(raw: string): Decimal {
  if (!/^\d{1,13}(\.\d{1,2})?$/.test(raw))
    throw fulfillmentError("المبلغ غير صالح أو يتجاوز دقة الدينار المعتمدة");
  const value = money(raw);
  if (!value.gt(0)) throw fulfillmentError("المبلغ يجب أن يكون موجباً");
  return value;
}
/** Refunds cancel the refunded part of the claim; they never reopen it for collection. */
export function chargeRemaining(
  row: Pick<FulfillmentCharge, "amount" | "paidAmount">,
): string {
  return toDbMoney(money(row.amount).minus(row.paidAmount));
}
export function assertChargeClassification(
  input: CreateFulfillmentChargeInput,
): void {
  const amount = money(input.amount),
    cost = money(input.externalCost);
  if (
    !amount.isFinite() ||
    !cost.isFinite() ||
    amount.lt(0) ||
    cost.lt(0) ||
    amount.decimalPlaces() > 2 ||
    cost.decimalPlaces() > 2
  )
    throw fulfillmentError("قيمة الأجر أو تكلفة الجهة غير صالحة");
  if (!input.description.trim() || input.description.length > 2000)
    throw fulfillmentError("بيان الأجر مطلوب ولا يتجاوز 2000 محرف");
  if (
    input.category === "SHOP_EXPENSE"
      ? !amount.isZero() || !cost.gt(0)
      : !amount.gt(0) || !input.customerId
  )
    throw fulfillmentError(
      "مصروف المكتبة بلا مطالبة عميل؛ بقية الأجور تحتاج مبلغاً موجباً وعميلاً معروفاً",
    );
  if (input.category === "SERVICE" && !cost.isZero())
    throw fulfillmentError(
      "أجر خدمة المكتبة لا يحمل تكلفة متعهد؛ اختر خدمة منفذة خارجياً",
    );
  if (input.category === "OUTSOURCED" && !cost.gt(0))
    throw fulfillmentError("الخدمة الخارجية تحتاج تكلفة متعهد موجبة");
  if (input.category === "PASS_THROUGH" && (!amount.eq(cost) || !cost.gt(0)))
    throw fulfillmentError(
      "التحصيل بالنيابة يساوي استحقاق المستفيد بالضبط؛ افصل هامش المكتبة في أجر خدمة",
    );
  const identities = [
    input.payeeSupplierId,
    input.payeePartyId,
    input.payeeUserId,
    input.payeeName?.trim(),
  ].filter(Boolean).length;
  if (cost.gt(0) && identities !== 1)
    throw fulfillmentError(
      "حدد مستفيداً واحداً من تكلفة الجهة: مورد أو ناقل أو موظف أو اسم خارجي موثق",
    );
  if (cost.gt(0) && input.payeeName?.trim() && !input.payeePhone?.trim())
    throw fulfillmentError("المستفيد الخارجي المسمى يحتاج هاتفاً موثقاً");
}
export async function assertChargeOperationTx(
  tx: Tx,
  actor: Actor,
  action: string,
  manager = false,
  read = false,
) {
  await assertOperationAuthorityTx(
    tx,
    actor,
    `delivery.fulfillment.charges.${action}`,
    (current) =>
      moduleAccessAllowed(
        current.role ?? "",
        current.persistedPermissionsOverride,
        "store",
        read ? "READ" : "FULL",
        manager ? ["manager"] : ["cashier", "manager"],
      ),
  );
}
function context(
  action: string,
  input: { clientRequestId: string },
  actor: Actor,
  branchId: number,
) {
  return fulfillmentMutationContext(
    `charge.${action}.${branchId}`,
    input,
    input,
    actor,
    branchId,
  );
}
async function audit(
  tx: Tx,
  actor: Actor,
  action: string,
  row: FulfillmentCharge,
  value: unknown,
) {
  await logAuditTx(
    tx,
    { userId: actor.userId, branchId: row.branchId },
    {
      action: `delivery.fulfillment.charges.${action}`,
      entityType: "fulfillmentCharge",
      entityId: row.id,
      newValue: value,
    },
  );
}
async function checkPayeeTx(
  tx: Tx,
  input: CreateFulfillmentChargeInput,
  actor: Actor,
) {
  if (
    input.payeeSupplierId &&
    !(
      await tx
        .select({ id: suppliers.id })
        .from(suppliers)
        .where(eq(suppliers.id, input.payeeSupplierId))
        .for("update")
        .limit(1)
    )[0]
  )
    throw fulfillmentError("المورد المستفيد غير موجود");
  if (input.payeePartyId) {
    const [party] = await tx
      .select()
      .from(deliveryParties)
      .where(eq(deliveryParties.id, input.payeePartyId))
      .for("update")
      .limit(1);
    if (!party || !party.isActive)
      throw fulfillmentError("جهة التوصيل المستفيدة غير متاحة");
    if (party.branchId != null)
      assertFulfillmentBranch(
        { ...actor, branchId: input.branchId, role: "cashier", isOwner: false },
        party.branchId,
      );
  }
  if (input.payeeUserId) {
    const [user] = await tx
      .select()
      .from(users)
      .where(eq(users.id, input.payeeUserId))
      .limit(1);
    if (!user?.isActive || user.branchId !== input.branchId)
      throw fulfillmentError("الموظف المستفيد غير نشط أو يتبع فرعاً آخر");
  }
}
export function createFulfillmentCharge(
  input: CreateFulfillmentChargeInput,
  actor: Actor,
) {
  assertFulfillmentBranch(actor, input.branchId);
  assertChargeClassification(input);
  return retryOnDup(() =>
    withTx(async (tx) => {
      await assertChargeOperationTx(tx, actor, "create");
      const ctx = context("create", input, actor, input.branchId);
      if (input.requestId) {
        const request = await loadFulfillmentRequestTx(
          tx,
          input.requestId,
          actor,
          { lock: true },
        );
        if (
          request.branchId !== input.branchId ||
          request.status === "CANCELLED" ||
          (input.customerId && request.customerId !== input.customerId)
        )
          throw fulfillmentError(
            "عميل أو فرع مستند الأجر لا يطابق طلب التوصيل الحي",
          );
      }
      if (
        input.customerId &&
        !(
          await tx
            .select({ id: customers.id })
            .from(customers)
            .where(eq(customers.id, input.customerId))
            .for("update")
            .limit(1)
        )[0]
      )
        throw fulfillmentError("العميل غير موجود");
      const replay = await findFulfillmentReplayTx(tx, ctx);
      if (replay)
        return projectFulfillmentChargeCost(
          await loadFulfillmentChargeTx(tx, replay, actor),
          await fulfillmentCostVisibleTx(tx, actor),
        );
      await checkPayeeTx(tx, input, actor);
      const result = await tx.insert(fulfillmentCharges).values({
        ...input,
        description: input.description.trim(),
        payeeName: input.payeeName?.trim() || null,
        payeePhone: input.payeePhone?.trim() || null,
        amount: toDbMoney(money(input.amount)),
        externalCost: toDbMoney(money(input.externalCost)),
        createdBy: actor.userId,
        sourceHash: ctx.sourceHash,
      });
      const row = await loadFulfillmentChargeTx(
        tx,
        extractInsertId(result),
        actor,
      );
      await recordFulfillmentMutationTx(tx, ctx, row.id);
      await audit(tx, actor, "create", row, {
        category: row.category,
        amount: row.amount,
        externalCost: row.externalCost,
      });
      return projectFulfillmentChargeCost(
        row,
        await fulfillmentCostVisibleTx(tx, actor),
      );
    }),
  );
}
export function approveFulfillmentCharge(input: Transition, actor: Actor) {
  return retryOnDup(() =>
    withTx(async (tx) => {
      await assertChargeOperationTx(tx, actor, "approve");
      const row = await loadFulfillmentChargeTx(tx, input.id, actor, {
        lock: true,
      });
      const costVisible = await fulfillmentCostVisibleTx(tx, actor);
      if (money(row.externalCost).gt(0) && !costVisible)
        throw fulfillmentError(
          "اعتماد الأجر يتطلب صلاحية عرض التكلفة والربح الحالية",
          "FORBIDDEN",
        );
      const ctx = context("approve", input, actor, row.branchId);
      if (await findFulfillmentReplayTx(tx, ctx))
        return projectFulfillmentChargeCost(row, costVisible);
      assertFulfillmentVersion(row, input.expectedVersion);
      if (row.status !== "DRAFT")
        throw fulfillmentError("مستند الأجر ليس مسودة قابلة للاعتماد");
      const actorAuthority = await loadCurrentOperationalAuthorityTx(
        tx,
        actor.userId,
      );
      if (
        money(row.externalCost).gt(0) &&
        !actorAuthority.isOwner &&
        Number(row.createdBy) === Number(actor.userId)
      )
        throw fulfillmentError(
          "اعتماد المصروف او استحقاق الجهة يحتاج مسؤولا مستقلا عن منشئه",
          "FORBIDDEN",
        );
      if (
        actorAuthority.explicitCaps?.maxServiceChargeAmountIqd !== undefined &&
        !isServiceChargeWithinCap(
          row.amount,
          actorAuthority.explicitCaps,
          actorAuthority.isOwner,
        )
      )
        throw fulfillmentError(
          "قيمة اجر الخدمة تتجاوز سقف الاعتماد المتاح لحسابك",
          "FORBIDDEN",
        );
      assertChargeClassification({
        ...row,
        clientRequestId: input.clientRequestId,
      });
      if (money(row.amount).gt(0)) {
        // The request proves COD eligibility; standalone/deferred claims always follow the existing credit policy.
        let cod = false;
        if (row.requestId) {
          const request = await loadFulfillmentRequestTx(
            tx,
            row.requestId,
            actor,
            { lock: true },
          );
          const [assigned] = await tx
            .select({ id: deliveryEvents.id })
            .from(deliveryEvents)
            .where(
              eq(
                deliveryEvents.eventKey,
                `FULFILLMENT_CHARGES_ASSIGNED:${request.id}`,
              ),
            )
            .for("share")
            .limit(1);
          if (assigned)
            throw fulfillmentError(
              "انطلقت مطالبة هذا الطلب؛ أضف الأجر الجديد بمستند مستقل أو طلب لاحق حتى لا تتغير مطالبة الناقل دون إقرار",
            );
          cod =
            request.status !== "CANCELLED" &&
            request.customerId === row.customerId;
        }
        await assertCreditLimit(
          tx,
          row.customerId!,
          row.amount,
          row.branchId,
          cod ? "COD" : "CREDIT",
        );
        const intent = chargeAccrualIntent(row.category, money(row.amount));
        const deferred =
          row.category === "SERVICE" || row.category === "OUTSOURCED";
        const revenue =
          row.category === "PASS_THROUGH" || deferred
            ? zero()
            : money(row.amount);
        await postEntry(tx, {
          entryType: "ADJUST",
          branchId: row.branchId,
          customerId: row.customerId,
          amount: money(row.amount),
          revenue,
          profit: revenue,
          createdBy: actor.userId,
          dedupeKey: `FULFILLMENT_CHARGE_ACCRUAL:${row.id}`,
          notes: row.description,
          postingIntent: intent,
          postingSourceComponents: {
            roleDebits: { AR: row.amount },
            roleCredits: {
              [row.category === "PASS_THROUGH"
                ? "OTHER_LIABILITY"
                : deferred
                  ? "DEFERRED_REVENUE"
                  : "OTHER_REVENUE"]: row.amount,
            },
          },
        });
        await adjustCustomerBalance(tx, row.customerId!, money(row.amount));
      }
      if (money(row.externalCost).gt(0) && row.category === "SHOP_EXPENSE") {
        const payable = chargePayableRole(row),
          intent = chargeCostIntent(money(row.externalCost), payable);
        await postEntry(tx, {
          entryType: "ADJUST",
          branchId: row.branchId,
          supplierId: row.payeeSupplierId,
          deliveryPartyId: row.payeePartyId,
          amount: money(row.externalCost),
          cost: money(row.externalCost),
          profit: money(row.externalCost).negated(),
          createdBy: actor.userId,
          dedupeKey: `FULFILLMENT_CHARGE_COST:${row.id}`,
          notes: row.description,
          postingIntent: intent,
          postingSourceComponents: {
            roleDebits: { OPERATING_EXPENSE: row.externalCost },
            roleCredits: { [payable]: row.externalCost },
          },
        });
        if (row.payeeSupplierId)
          await adjustSupplierBalance(
            tx,
            row.payeeSupplierId,
            money(row.externalCost),
          );
      }
      await tx
        .update(fulfillmentCharges)
        .set({
          status: "APPROVED",
          approvedBy: actor.userId,
          approvedAt: new Date(),
          version: row.version + 1,
        })
        .where(eq(fulfillmentCharges.id, row.id));
      await recordFulfillmentMutationTx(tx, ctx, row.id);
      await audit(tx, actor, "approve", row, { approvedBy: actor.userId });
      return projectFulfillmentChargeCost(
        await loadFulfillmentChargeTx(tx, row.id, actor),
        costVisible,
      );
    }),
  );
}

export function completeFulfillmentCharge(
  input: Transition & { evidence: string },
  actor: Actor,
) {
  return retryOnDup(() =>
    withTx(async (tx) => {
      await assertChargeOperationTx(tx, actor, "complete");
      const row = await loadFulfillmentChargeTx(tx, input.id, actor, {
          lock: true,
        }),
        costVisible = await fulfillmentCostVisibleTx(tx, actor);
      if (money(row.externalCost).gt(0) && !costVisible)
        throw fulfillmentError(
          "إكمال الخدمة الخارجية وترحيل تكلفتها يتطلب صلاحية عرض التكلفة والربح الحالية",
          "FORBIDDEN",
        );
      const ctx = context("complete", input, actor, row.branchId);
      if (await findFulfillmentReplayTx(tx, ctx))
        return projectFulfillmentChargeCost(
          await loadFulfillmentChargeTx(tx, row.id, actor),
          costVisible,
        );
      assertFulfillmentVersion(row, input.expectedVersion);
      const evidence = input.evidence.trim();
      if (
        row.status !== "APPROVED" ||
        !["SERVICE", "OUTSOURCED"].includes(row.category) ||
        evidence.length < 5
      )
        throw fulfillmentError(
          "الإكمال يحتاج خدمة معتمدة ودليلاً تشغيلياً واضحاً",
        );

      // Rows stamped by the migration were already recognized under the legacy
      // approval contract. Completing them changes lifecycle only.
      if (!row.legacyPostedAt) {
        const recognized = money(row.amount).minus(row.refundedAmount);
        if (recognized.gt(0)) {
          await postEntry(tx, {
            entryType: "ADJUST",
            branchId: row.branchId,
            customerId: row.customerId,
            amount: recognized,
            revenue: recognized,
            profit: recognized,
            createdBy: actor.userId,
            dedupeKey: `FULFILLMENT_CHARGE_RECOGNITION:${row.id}`,
            notes: `${row.description} — ${evidence}`,
            postingIntent: chargeRecognitionIntent(recognized),
            postingSourceComponents: {
              roleDebits: { DEFERRED_REVENUE: toDbMoney(recognized) },
              roleCredits: { OTHER_REVENUE: toDbMoney(recognized) },
            },
          });
        }
        if (row.category === "OUTSOURCED" && money(row.externalCost).gt(0)) {
          const payable = chargePayableRole(row),
            cost = money(row.externalCost);
          await postEntry(tx, {
            entryType: "ADJUST",
            branchId: row.branchId,
            supplierId: row.payeeSupplierId,
            deliveryPartyId: row.payeePartyId,
            amount: cost,
            cost,
            profit: cost.negated(),
            createdBy: actor.userId,
            dedupeKey: `FULFILLMENT_CHARGE_COST:${row.id}`,
            notes: `${row.description} — ${evidence}`,
            postingIntent: chargeCostIntent(cost, payable),
            postingSourceComponents: {
              roleDebits: { OPERATING_EXPENSE: row.externalCost },
              roleCredits: { [payable]: row.externalCost },
            },
          });
          if (row.payeeSupplierId)
            await adjustSupplierBalance(tx, row.payeeSupplierId, cost);
        }
      }

      await tx
        .update(fulfillmentCharges)
        .set({
          status: "COMPLETED",
          completedBy: actor.userId,
          completedAt: new Date(),
          completionEvidence: evidence,
          version: row.version + 1,
        })
        .where(eq(fulfillmentCharges.id, row.id));
      await recordFulfillmentMutationTx(tx, ctx, row.id);
      await audit(tx, actor, "complete", row, {
        evidence,
        legacyPostedAt: row.legacyPostedAt,
      });
      return projectFulfillmentChargeCost(
        await loadFulfillmentChargeTx(tx, row.id, actor),
        costVisible,
      );
    }),
  );
}

/**
 * Cancel a DRAFT fulfillment charge (zero GL) or an unpaid APPROVED charge
 * (paidAmount = 0 && payeePaidAmount = 0, reversing accrual/cost GL entries).
 */
export function cancelFulfillmentCharge(
  input: Transition & { reason: string },
  actor: Actor,
) {
  return retryOnDup(() =>
    withTx(async (tx) => {
      await assertChargeOperationTx(tx, actor, "cancel", false);
      const reason = input.reason.trim();
      if (reason.length < 5 || reason.length > 2000)
        throw fulfillmentError(
          "سبب إلغاء مستند الأجر مطلوب (من 5 إلى 2000 محرف)",
        );
      const previewRow = await loadFulfillmentChargeTx(tx, input.id, actor);
      const costVisible = await fulfillmentCostVisibleTx(tx, actor);
      const ctx = context("cancel", input, actor, previewRow.branchId);
      if (await findFulfillmentReplayTx(tx, ctx))
        return projectFulfillmentChargeCost(
          await loadFulfillmentChargeTx(tx, previewRow.id, actor),
          costVisible,
        );
      // C-03 lock order: invoice -> fulfillmentCharge
      await lockChargeInvoiceIfPresentTx(tx, previewRow.invoiceId);
      const row = await loadFulfillmentChargeTx(tx, input.id, actor, {
        lock: true,
      });
      if (await findFulfillmentReplayTx(tx, ctx))
        return projectFulfillmentChargeCost(row, costVisible);
      assertFulfillmentVersion(row, input.expectedVersion);
      if (row.status === "CANCELLED")
        throw fulfillmentError("مستند الأجر ملغى مسبقاً", "CONFLICT");
      if (row.status === "COMPLETED")
        throw fulfillmentError(
          "لا يُلغى مستند أجر مكتمل؛ استخدم مسار الرد الموثق لمعالجة المبالغ المقبوضة",
          "CONFLICT",
        );
      if (row.status !== "DRAFT" && row.status !== "APPROVED")
        throw fulfillmentError("حالة مستند الأجر لا تقبل الإلغاء", "CONFLICT");

      const previousStatus = row.status;
      let reversedAmount = "0.00";
      let reversedCost = "0.00";

      if (row.status === "APPROVED") {
        await assertChargeOperationTx(tx, actor, "cancel", true);
        if (money(row.externalCost).gt(0) && !costVisible)
          throw fulfillmentError(
            "إلغاء أجر معتمد بتكلفة خارجية يتطلب صلاحية عرض التكلفة والربح الحالية",
            "FORBIDDEN",
          );
        const [existingPayment] = await tx
          .select({ id: fulfillmentChargePayments.id })
          .from(fulfillmentChargePayments)
          .where(eq(fulfillmentChargePayments.chargeId, row.id))
          .limit(1);
        if (
          money(row.paidAmount).gt(0) ||
          money(row.refundedAmount).gt(0) ||
          money(row.payeePaidAmount).gt(0) ||
          existingPayment != null
        )
          throw fulfillmentError(
            "لا يُلغى أجر عليه حركات قبض أو رد أو سداد مستفيد؛ استخدم مسار الرد الموثق",
            "CONFLICT",
          );
        const assigned = await activeConsignmentAssignedChargeIdsTx(tx, [
          row.id,
        ]);
        if (assigned.has(row.id))
          throw fulfillmentError(
            "الأجر مُسند حالياً إلى إرسالية توصيل نشطة؛ ألغِ الإسناد أو استلم الرجعة أولاً قبل إلغاء الأجر",
            "CONFLICT",
          );
        if (row.invoiceId != null) {
          const [activeInvoiceCn] = await tx
            .select({ id: deliveryConsignments.id })
            .from(deliveryConsignments)
            .where(
              and(
                eq(deliveryConsignments.invoiceId, row.invoiceId),
                sql`${deliveryConsignments.status} NOT IN ('CANCELLED','RETURNED','WRITTEN_OFF','SETTLED')`,
                sql`${deliveryConsignments.parcelStatus} NOT IN ('DELIVERED','CANCELLED','RETURNED')`,
              ),
            )
            .limit(1);
          if (activeInvoiceCn)
            throw fulfillmentError(
              "الفاتورة المرتبطة بالأجر قيد التوصيل حالياً؛ لا يُلغى الأجر أثناء وجود إرسالية مفتوحة",
              "CONFLICT",
            );
        }

        if (money(row.amount).gt(0)) {
          const accrualKey = `FULFILLMENT_CHARGE_ACCRUAL:${row.id}`;
          const cancelKey = `FULFILLMENT_CHARGE_CANCEL:${row.id}`;
          const [accrualEntry] = await tx
            .select({ id: accountingEntries.id })
            .from(accountingEntries)
            .where(eq(accountingEntries.dedupeKey, accrualKey))
            .limit(1);
          const [cancelEntry] = await tx
            .select({ id: accountingEntries.id })
            .from(accountingEntries)
            .where(eq(accountingEntries.dedupeKey, cancelKey))
            .limit(1);
          if (accrualEntry && !cancelEntry) {
            const amount = money(row.amount);
            const recognized = !!row.legacyPostedAt;
            const debit =
              row.category === "PASS_THROUGH"
                ? "OTHER_LIABILITY"
                : !recognized &&
                    (row.category === "SERVICE" ||
                      row.category === "OUTSOURCED")
                  ? "DEFERRED_REVENUE"
                  : "OTHER_REVENUE";
            const revenue =
              row.category === "PASS_THROUGH" || !recognized
                ? zero()
                : amount.negated();
            await postEntry(tx, {
              entryType: "ADJUST",
              branchId: row.branchId,
              customerId: row.customerId,
              invoiceId: row.invoiceId,
              amount: amount.negated(),
              revenue,
              profit: revenue,
              createdBy: actor.userId,
              dedupeKey: cancelKey,
              notes: `إلغاء أجر غير مسدد: ${reason}`,
              postingIntent: chargeCreditIntent(
                row.category,
                amount,
                recognized,
              ),
              postingSourceComponents: {
                roleDebits: { [debit]: toDbMoney(amount) },
                roleCredits: { AR: toDbMoney(amount) },
              },
            });
            if (row.customerId)
              await adjustCustomerBalance(tx, row.customerId, amount.negated());
            reversedAmount = toDbMoney(amount);
          }
        }

        if (money(row.externalCost).gt(0)) {
          const costKey = `FULFILLMENT_CHARGE_COST:${row.id}`;
          const revKey = `FULFILLMENT_CHARGE_COST_REV:${row.id}`;
          const [accruedCost] = await tx
            .select({ id: accountingEntries.id })
            .from(accountingEntries)
            .where(eq(accountingEntries.dedupeKey, costKey))
            .limit(1);
          const [reversedCostEntry] = await tx
            .select({ id: accountingEntries.id })
            .from(accountingEntries)
            .where(eq(accountingEntries.dedupeKey, revKey))
            .limit(1);
          if (accruedCost && !reversedCostEntry) {
            const payable = chargePayableRole(row);
            const costAmt = money(row.externalCost);
            await postEntry(tx, {
              entryType: "ADJUST",
              branchId: row.branchId,
              supplierId: row.payeeSupplierId,
              deliveryPartyId: row.payeePartyId,
              amount: costAmt.negated(),
              cost: costAmt.negated(),
              profit: costAmt,
              createdBy: actor.userId,
              dedupeKey: revKey,
              notes: `عكس تكلفة أجر ملغى: ${reason}`,
              postingIntent: chargeCostReversalIntent(costAmt, payable),
              postingSourceComponents: {
                roleDebits: { [payable]: toDbMoney(costAmt) },
                roleCredits: { OPERATING_EXPENSE: toDbMoney(costAmt) },
              },
            });
            if (row.payeeSupplierId)
              await adjustSupplierBalance(
                tx,
                row.payeeSupplierId,
                costAmt.negated(),
              );
            reversedCost = toDbMoney(costAmt);
          }
        }
      }

      await tx
        .update(fulfillmentCharges)
        .set({
          status: "CANCELLED",
          cancelledBy: actor.userId,
          cancelledAt: new Date(),
          reason,
          version: row.version + 1,
        })
        .where(eq(fulfillmentCharges.id, row.id));
      await recordFulfillmentMutationTx(tx, ctx, row.id);
      await audit(tx, actor, "cancel", row, {
        previousStatus,
        reason,
        reversedAmount,
        reversedCost,
      });
      if (row.invoiceId != null)
        await syncInvoiceSadaqahInTx(tx, Number(row.invoiceId), actor.userId);
      return projectFulfillmentChargeCost(
        await loadFulfillmentChargeTx(tx, row.id, actor),
        costVisible,
      );
    }),
  );
}

async function resolveChargeRefundCashSourceTx(
  tx: Tx,
  args: {
    branchId: number;
    actorUserId: number;
    amount: Decimal;
    requestedBucket?: "DRAWER" | "TREASURY" | null;
    sourceCashBucket: "DRAWER" | "TREASURY" | null;
    sourceShiftId: number | null;
  },
): Promise<{
  cashBucket: "DRAWER" | "TREASURY";
  shiftId: number | null;
  treasuryFallback: boolean;
}> {
  if (args.requestedBucket === "TREASURY" || args.sourceCashBucket === "TREASURY") {
    return { cashBucket: "TREASURY", shiftId: null, treasuryFallback: true };
  }
  const [origShift] =
    args.sourceShiftId != null
      ? await tx
          .select({ status: shifts.status })
          .from(shifts)
          .where(eq(shifts.id, Number(args.sourceShiftId)))
          .limit(1)
      : [];
  const originalShiftClosed = origShift != null && origShift.status === "CLOSED";
  const [shiftCandidate] = await tx
    .select({
      id: shifts.id,
      openingBalance: shifts.openingBalance,
      status: shifts.status,
      userId: shifts.userId,
      branchId: shifts.branchId,
    })
    .from(shifts)
    .where(
      and(
        eq(shifts.userId, args.actorUserId),
        eq(shifts.branchId, args.branchId),
        eq(shifts.status, "OPEN"),
      ),
    )
    .orderBy(shifts.id)
    .limit(1);
  const shift =
    shiftCandidate &&
    shiftCandidate.status === "OPEN" &&
    Number(shiftCandidate.userId) === Number(args.actorUserId) &&
    Number(shiftCandidate.branchId) === Number(args.branchId)
      ? shiftCandidate
      : undefined;
  if (originalShiftClosed) {
    if (shift?.id != null) {
      const liveDrawerCash = await computeDrawerCashBalance(
        tx,
        Number(shift.id),
        shift.openingBalance,
      );
      if (liveDrawerCash.gte(args.amount)) {
        return { cashBucket: "DRAWER", shiftId: shift.id, treasuryFallback: false };
      }
    }
    return { cashBucket: "TREASURY", shiftId: null, treasuryFallback: true };
  }
  if (shift?.id != null) {
    return { cashBucket: "DRAWER", shiftId: shift.id, treasuryFallback: false };
  }
  return { cashBucket: "TREASURY", shiftId: null, treasuryFallback: true };
}

async function lockTenderTx(
  tx: Tx,
  tender: ChargeTender,
  branchId: number,
  actor: Actor,
  direction: "IN" | "OUT",
  amount: Decimal,
  opts?: {
    skipDrawerOwnerCheck?: boolean;
    skipTreasuryAuthorization?: boolean;
  },
) {
  const bucket =
    tender.method === "CASH" ? (tender.cashBucket ?? "DRAWER") : null;
  if (bucket === "TREASURY" && !opts?.skipTreasuryAuthorization) {
    const current = await loadOperationUserTx(tx, actor.userId);
    if (direction === "OUT") {
      if (!current?.isOwner) {
        throw fulfillmentError(
          "الصرف من خزينة الفرع محصور بحساب مالك نشط؛ استخدم درج ورديتك المفتوح أو ارفع الطلب للمالك",
          "FORBIDDEN",
        );
      }
    } else if (
      !current ||
      (!current.isOwner &&
        current.role !== "admin" &&
        current.role !== "manager" &&
        current.role !== "accountant")
    ) {
      throw fulfillmentError(
        "التعامل المباشر مع الخزينة الرئيسية يتطلب صلاحية خزينة أو إدارة؛ استخدم درج ورديتك المفتوح",
        "FORBIDDEN",
      );
    }
    await assertChargeOperationTx(
      tx,
      actor,
      direction === "OUT" ? "settlePayee" : "collect",
      true,
    );
  }
  if (bucket === "DRAWER" || (bucket === null && tender.shiftId != null)) {
    const [shift] = await tx
      .select()
      .from(shifts)
      .where(eq(shifts.id, tender.shiftId ?? -1))
      .for("update")
      .limit(1);
    if (
      !shift ||
      shift.status !== "OPEN" ||
      shift.branchId !== branchId ||
      (!opts?.skipDrawerOwnerCheck && shift.userId !== actor.userId)
    )
      throw fulfillmentError(
        "اختر ورديتك المفتوحة في فرع المستند لتنفيذ حركة الدرج",
      );
  }
  if (bucket) {
    const lockedSource = await lockMaterializedCashReceiptSourceForWrite(tx, {
      branchId,
      shiftId: tender.shiftId,
      paymentMethod: "CASH",
      cashBucket: bucket,
      status: "COMPLETED",
    });
    if (
      direction === "OUT" &&
      bucket === "TREASURY" &&
      !opts?.skipTreasuryAuthorization
    ) {
      const approval = await authorizeExternalTreasuryDisbursement(tx, {
        actor,
        makerUserIds: [],
        branchIds: [branchId],
        operation: "صرف مستند أجور",
        prelockedTreasurySources: lockedSource ? [lockedSource] : undefined,
      });
      await assertApprovedTreasuryOutAvailable(
        tx,
        { branchId, amount, operation: "صرف مستند أجور" },
        approval,
      );
    } else if (direction === "OUT")
      await assertCashOutAvailable(tx, {
        branchId,
        shiftId: tender.shiftId,
        cashBucket: bucket,
        amount,
        operation: "صرف مستند أجور",
      });
  }
  if (tender.method !== "CASH" && !tender.reference?.trim())
    throw fulfillmentError("مرجع العملية غير النقدية الفعلي مطلوب");
  return bucket;
}
async function lockChargeInvoiceIfPresentTx(
  tx: Tx,
  invoiceId: number | null | undefined,
): Promise<void> {
  if (invoiceId == null) return;
  await tx
    .select({ id: invoices.id })
    .from(invoices)
    .where(eq(invoices.id, Number(invoiceId)))
    .for("update")
    .limit(1);
}

async function writeReceiptTx(
  tx: Tx,
  row: Pick<
    FulfillmentCharge,
    | "id"
    | "branchId"
    | "customerId"
    | "payeeSupplierId"
    | "payeeName"
    | "approvedBy"
  > & { invoiceId?: number | null },
  tender: ChargeTender,
  amount: Decimal,
  actor: Actor,
  direction: "IN" | "OUT",
  description: string,
  customer = true,
  invoiceId: number | null = null,
  tenderOpts?: {
    skipDrawerOwnerCheck?: boolean;
    skipTreasuryAuthorization?: boolean;
    prelockedBucket?: "DRAWER" | "TREASURY" | null;
  },
) {
  const bucket =
    tenderOpts?.prelockedBucket !== undefined
      ? tenderOpts.prelockedBucket
      : await lockTenderTx(
          tx,
          tender,
          row.branchId,
          actor,
          direction,
          amount,
          tenderOpts,
        );
  const result = await tx.insert(receipts).values({
    branchId: row.branchId,
    shiftId: bucket === "TREASURY" ? null : (tender.shiftId ?? null),
    invoiceId: invoiceId ?? null,
    direction,
    amount: toDbMoney(amount),
    paymentMethod: tender.method,
    cashBucket: bucket,
    status: "COMPLETED",
    approvalStatus: "APPROVED",
    partyType: customer
      ? "CUSTOMER"
      : row.payeeSupplierId
        ? "SUPPLIER"
        : "OTHER",
    partyId: customer ? row.customerId : row.payeeSupplierId,
    counterpartyName: customer ? null : row.payeeName,
    referenceNumber: tender.reference?.trim() || `FC-${row.id}`,
    internalNote:
      tender.method === "CASH"
        ? null
        : JSON.stringify({
            externalPaymentReference: tender.reference?.trim(),
            externalPaymentAttemptId: tender.externalPaymentAttemptId ?? null,
          }),
    description,
    createdBy: actor.userId,
    executedBy: actor.userId,
    executedAt: new Date(),
    approvedBy: direction === "OUT" ? row.approvedBy : null,
  });
  return { receiptId: extractInsertId(result), bucket };
}
/** Internal checkout composition. No router accepts policy evidence or posting lines. */
export async function createCheckoutServicesInTx(
  tx: Tx,
  input: {
    branchId: number;
    customerId?: number | null;
    invoiceId?: number | null;
    immediateGuest?: boolean;
    clientRequestId: string;
    services: CheckoutServiceCharge[];
    authorityPath?: CheckoutAuthorityPath;
  },
  actor: Actor,
) {
  const proof = await authorizeCheckoutServicesTx(
    tx,
    actor,
    input.branchId,
    input.services,
    input.authorityPath,
  );
  const isImmediateGuest = input.immediateGuest ?? input.customerId == null;
  if (isImmediateGuest && input.customerId != null) {
    throw fulfillmentError("الخدمة الفورية للزبون العابر لا تخص عميلاً مسجلاً");
  }
  if (!isImmediateGuest && !input.customerId && !input.invoiceId) {
    throw fulfillmentError(
      "الأجر المؤجل أو غير المدفوع بالكامل يحتاج عميلاً مسجلاً أو فاتورة مرتبطة",
    );
  }
  const rows: FulfillmentCharge[] = [];
  if (
    input.customerId &&
    !(
      await tx
        .select({ id: customers.id })
        .from(customers)
        .where(eq(customers.id, input.customerId))
        .for("update")
        .limit(1)
    )[0]
  )
    throw fulfillmentError("العميل غير موجود");
  for (let index = 0; index < input.services.length; index++) {
    const line = input.services[index];
    const identity = {
      branchId: input.branchId,
      customerId: input.customerId,
      clientRequestId: input.clientRequestId,
      services: input.services,
      authorityPath: input.authorityPath,
      index,
    };
    const ctx = context("checkoutService", identity, actor, input.branchId);
    const completedAt = new Date();
    const result = await tx.insert(fulfillmentCharges).values({
      branchId: input.branchId,
      invoiceId: input.invoiceId ?? null,
      customerId: input.customerId ?? null,
      category: "SERVICE",
      status: "COMPLETED",
      description: line.description.trim(),
      amount: toDbMoney(money(line.amount)),
      externalCost: "0.00",
      // Immediate guests collect 100% within this transaction; accrued/invoice-linked charges start unpaid.
      paidAmount: isImmediateGuest ? toDbMoney(money(line.amount)) : "0.00",
      createdBy: actor.userId,
      approvedBy: actor.userId,
      approvedAt: completedAt,
      completedBy: actor.userId,
      completedAt,
      completionEvidence: "خدمة فورية مكتملة ضمن عملية البيع",
      clientRequestId: `CHK-SVC:${ctx.sourceHash}`,
      sourceHash: ctx.sourceHash,
    });
    const row = await loadFulfillmentChargeTx(
      tx,
      extractInsertId(result),
      actor,
      { lock: true },
    );
    if (!isImmediateGuest) {
      const amount = money(row.amount);
      await postEntry(tx, {
        entryType: "ADJUST",
        branchId: row.branchId,
        customerId: row.customerId ?? null,
        amount,
        revenue: amount,
        profit: amount,
        createdBy: actor.userId,
        dedupeKey: `FULFILLMENT_CHARGE_ACCRUAL:${row.id}`,
        notes: row.description,
        postingIntent: immediateServiceAccrualIntent(amount),
        postingSourceComponents: {
          roleDebits: { AR: row.amount },
          roleCredits: { OTHER_REVENUE: row.amount },
        },
      });
      if (row.customerId) {
        await adjustCustomerBalance(tx, row.customerId, amount);
      }
    }
    await audit(tx, actor, "checkoutService", row, {
      ...proof,
      invoiceId: input.invoiceId ?? null,
      immediateGuest: isImmediateGuest,
      description: row.description,
      amount: row.amount,
    });
    rows.push(row);
  }
  return rows;
}

/** Lock approved sources once before receipts or sale effects. Deferred charges always have a real customer. */
export async function lockCheckoutChargeAllocationsTx(
  tx: Tx,
  input: {
    branchId: number;
    customerId?: number | null;
    allocations: ChargeAllocation[];
    authorityPath?: CheckoutAuthorityPath;
  },
  actor: Actor,
) {
  if (!input.allocations.length) return [];
  await assertCheckoutAuthorityTx(
    tx,
    actor,
    input.authorityPath ?? "sales.create",
  );
  const rows = await lockAllocationsTx(
    tx,
    input.allocations,
    actor,
    input.branchId,
  );
  assertAllocations(rows, input.allocations);
  if (rows.some((row) => row.customerId !== input.customerId))
    throw fulfillmentError("أجور القبض المعتمدة يجب أن تخص عميل العملية نفسه");
  return rows;
}

/** Creates a real retained receipt; provider consumption belongs to the whole checkout orchestrator. */
export async function collectCheckoutChargePortionTx(
  tx: Tx,
  input: {
    branchId: number;
    customerId?: number | null;
    invoiceId?: number | null;
    skipCounterSettlement?: boolean;
    clientRequestId: string;
    sourceHash: string;
    paymentIndex: number;
    tender: ChargeTender;
    allocations: Array<{
      row: FulfillmentCharge;
      amount: string;
      immediateGuest?: boolean;
    }>;
  },
  actor: Actor,
): Promise<{ receiptId: number; allocations: CheckoutChargeAllocation[] }> {
  const amount = input.allocations.reduce(
    (sum, item) => sum.plus(positive(item.amount)),
    zero(),
  );
  const first = input.allocations[0]?.row;
  if (!first || !amount.gt(0)) throw fulfillmentError("تخصيص الأجور فارغ");
  const resolvedInvoiceId = input.invoiceId ?? null;
  const { receiptId, bucket } = await writeReceiptTx(
    tx,
    first,
    input.tender,
    amount,
    actor,
    "IN",
    `قبض أجور العملية ${input.clientRequestId}`,
    true,
    resolvedInvoiceId,
  );
  const result: CheckoutChargeAllocation[] = [];
  for (const item of input.allocations) {
    const row = await loadFulfillmentChargeTx(tx, item.row.id, actor, {
      lock: true,
    });
    const value = positive(item.amount),
      guest = item.immediateGuest === true;
    if (
      row.branchId !== input.branchId ||
      row.customerId !== (input.customerId ?? null) ||
      !["APPROVED", "COMPLETED"].includes(row.status) ||
      (guest
        ? row.customerId != null ||
          row.category !== "SERVICE" ||
          !money(row.externalCost).isZero()
        : value.gt(money(chargeRemaining(row))))
    )
      throw fulfillmentError("تغير مصدر الأجر أو تجاوز تخصيص القبض المتبقي");
    const cash = paymentAccountRole(input.tender.method, bucket, "IN");
    await postEntry(tx, {
      entryType: "PAYMENT_IN",
      branchId: row.branchId,
      customerId: row.customerId,
      receiptId,
      amount: value,
      revenue: guest ? value : zero(),
      profit: guest ? value : zero(),
      paymentMethod: input.tender.method,
      createdBy: actor.userId,
      dedupeKey: `CHECKOUT_CHARGE:${row.id}:R:${receiptId}`,
      notes: row.description,
      postingIntent: guest
        ? immediateServiceIntent(value, input.tender.method, bucket)
        : chargeCollectionIntent(value, value, input.tender.method, bucket),
      postingSourceComponents: {
        roleDebits: { [cash]: item.amount },
        roleCredits: { [guest ? "OTHER_REVENUE" : "AR"]: item.amount },
      },
    });
    if (row.customerId)
      await adjustCustomerBalance(tx, row.customerId, value.negated());
    const inserted = await tx.insert(fulfillmentChargePayments).values({
      chargeId: row.id,
      branchId: row.branchId,
      kind: "COLLECTION",
      receiptId,
      amount: toDbMoney(value),
      createdBy: actor.userId,
      clientRequestId: `CHK:${input.sourceHash}:${input.paymentIndex}`,
      sourceHash: input.sourceHash,
    });
    if (!guest)
      await tx
        .update(fulfillmentCharges)
        .set({
          paidAmount: toDbMoney(money(row.paidAmount).plus(value)),
          version: row.version + 1,
        })
        .where(eq(fulfillmentCharges.id, row.id));
    if (!input.skipCounterSettlement) {
      await settleAssignedChargeAtCounterTx(
        tx,
        { chargeId: row.id, amount: toDbMoney(value), receiptId },
        actor,
      );
    }
    result.push({
      chargeId: row.id,
      paymentId: extractInsertId(inserted),
      receiptId,
      paymentIndex: input.paymentIndex,
      amount: toDbMoney(value),
    });
  }
  await tx
    .update(receipts)
    .set({
      internalNote: JSON.stringify({
        externalPaymentReference: input.tender.reference ?? null,
        externalPaymentAttemptId: input.tender.externalPaymentAttemptId ?? null,
        checkoutChargeCollection: {
          requestId: input.clientRequestId,
          sourceHash: input.sourceHash,
          allocatedAmount: toDbMoney(amount),
          allocations: result,
        },
      }),
    })
    .where(eq(receipts.id, receiptId));
  const touchedCheckoutInvoiceIds = Array.from(
    new Set(
      input.allocations
        .map((a) => a.row.invoiceId)
        .filter((id): id is number => id != null && id > 0),
    ),
  );
  for (const invId of touchedCheckoutInvoiceIds) {
    await syncInvoiceSadaqahInTx(
      tx,
      invId,
      actor.userId > 0 ? actor.userId : null,
    );
  }
  return { receiptId, allocations: result };
}

/** Counter/invoice payment collection across unpaid invoice-linked charges (supports guest COD & customer invoices). */
export async function collectInvoiceChargesInTx(
  tx: Tx,
  input: {
    branchId: number;
    invoiceId: number;
    customerId?: number | null;
    clientRequestId: string;
    sourceHash: string;
    paymentIndex: number;
    tender?: ChargeTender;
    allocations: Array<{ chargeId: number; amount: string }>;
    skipCounterSettlement?: boolean;
    /** Used by allocateVoucherToInvoiceTx when the caller's voucher already owns the receipt, GL entry, and AR balance delta. */
    existingVoucherAllocation?: {
      receiptId?: number | null;
      allowInterBranchClearing?: boolean;
    };
  },
  actor: Actor,
): Promise<{
  receiptId: number;
  totalCollected: string;
  allocations: Array<{ chargeId: number; paymentId: number; receiptId: number; amount: string }>;
}> {
  if (!input.allocations.length)
    throw fulfillmentError("تخصيصات قبض أجور الفاتورة فارغة");
  const totalAmount = input.allocations.reduce(
    (sum, item) => sum.plus(positive(item.amount)),
    zero(),
  );
  if (!totalAmount.gt(0)) throw fulfillmentError("مبلغ قبض الأجور يجب أن يكون موجباً");

  if (input.existingVoucherAllocation) {
    const voucherReceiptId =
      input.existingVoucherAllocation.receiptId != null &&
      input.existingVoucherAllocation.receiptId > 0
        ? Number(input.existingVoucherAllocation.receiptId)
        : null;
    const sortedIds = Array.from(
      new Set(input.allocations.map((a) => a.chargeId)),
    ).sort((a, b) => a - b);
    const lockedRows = new Map<number, FulfillmentCharge>();
    for (const id of sortedIds) {
      const [row] = await tx
        .select()
        .from(fulfillmentCharges)
        .where(eq(fulfillmentCharges.id, id))
        .for("update")
        .limit(1);
      if (
        !row ||
        (!input.existingVoucherAllocation.allowInterBranchClearing &&
          row.branchId !== input.branchId) ||
        row.invoiceId !== input.invoiceId ||
        !["APPROVED", "COMPLETED"].includes(row.status)
      ) {
        throw fulfillmentError("أجر الفاتورة غير صالح للقبض");
      }
      lockedRows.set(id, row);
    }
    const result: Array<{
      chargeId: number;
      paymentId: number;
      receiptId: number;
      amount: string;
    }> = [];
    for (let idx = 0; idx < input.allocations.length; idx++) {
      const item = input.allocations[idx]!;
      const row = lockedRows.get(item.chargeId)!;
      const value = positive(item.amount);
      if (value.gt(money(chargeRemaining(row)))) {
        throw fulfillmentError("مبلغ القبض يتجاوز المتبقي من أجر الفاتورة");
      }
      const createdByUserId = actor.userId > 0 ? actor.userId : row.createdBy;
      const inserted = await tx.insert(fulfillmentChargePayments).values({
        chargeId: row.id,
        branchId: row.branchId,
        kind: "COLLECTION",
        receiptId: voucherReceiptId,
        amount: toDbMoney(value),
        createdBy: createdByUserId,
        clientRequestId: `VCH-CHG:${input.sourceHash.slice(0, 40)}:${input.paymentIndex}:${idx}`,
        sourceHash: input.sourceHash,
      });
      const nextPaid = money(row.paidAmount).plus(value);
      const nextVersion = row.version + 1;
      await tx
        .update(fulfillmentCharges)
        .set({
          paidAmount: toDbMoney(nextPaid),
          version: nextVersion,
        })
        .where(eq(fulfillmentCharges.id, row.id));
      lockedRows.set(row.id, {
        ...row,
        paidAmount: toDbMoney(nextPaid),
        version: nextVersion,
      });
      if (!input.skipCounterSettlement && voucherReceiptId != null) {
        await settleAssignedChargeAtCounterTx(
          tx,
          {
            chargeId: row.id,
            amount: toDbMoney(value),
            receiptId: voucherReceiptId,
          },
          { ...actor, userId: createdByUserId, branchId: row.branchId },
        );
      }
      result.push({
        chargeId: row.id,
        paymentId: extractInsertId(inserted),
        receiptId: voucherReceiptId ?? 0,
        amount: toDbMoney(value),
      });
    }
    await syncInvoiceSadaqahInTx(
      tx,
      input.invoiceId,
      actor.userId > 0 ? actor.userId : null,
    );
    return {
      receiptId: voucherReceiptId ?? 0,
      totalCollected: toDbMoney(totalAmount),
      allocations: result,
    };
  }

  if (!input.tender) {
    throw fulfillmentError("وسيلة القبض مطلوبة لتحصيل أجور الفاتورة");
  }
  const tender = input.tender;
  // C-03: الترتيب القياسي الموحد للأقفال: shift/cashSource -> invoice -> fulfillmentCharge -> receipt
  const prelockedBucket = await lockTenderTx(
    tx,
    tender,
    input.branchId,
    actor,
    "IN",
    totalAmount,
  );
  await lockChargeInvoiceIfPresentTx(tx, input.invoiceId);
  const sortedIds = Array.from(
    new Set(input.allocations.map((a) => a.chargeId)),
  ).sort((a, b) => a - b);
  const lockedRows = new Map<number, FulfillmentCharge>();
  for (const id of sortedIds) {
    const row = await loadFulfillmentChargeTx(tx, id, actor, { lock: true });
    if (
      row.branchId !== input.branchId ||
      row.invoiceId !== input.invoiceId ||
      !["APPROVED", "COMPLETED"].includes(row.status)
    ) {
      throw fulfillmentError("أجر الفاتورة غير صالح للقبض");
    }
    lockedRows.set(id, row);
  }
  const first = lockedRows.get(input.allocations[0].chargeId)!;
  const { receiptId, bucket } = await writeReceiptTx(
    tx,
    first,
    tender,
    totalAmount,
    actor,
    "IN",
    `قبض أجور فاتورة #${input.invoiceId} — ${input.clientRequestId}`,
    true,
    input.invoiceId,
    { prelockedBucket },
  );
  const cash = paymentAccountRole(tender.method, bucket, "IN");
  const result: Array<{
    chargeId: number;
    paymentId: number;
    receiptId: number;
    amount: string;
  }> = [];
  for (const item of input.allocations) {
    const row = lockedRows.get(item.chargeId)!;
    const value = positive(item.amount);
    if (value.gt(money(chargeRemaining(row)))) {
      throw fulfillmentError("مبلغ القبض يتجاوز المتبقي من أجر الفاتورة");
    }
    await postEntry(tx, {
      entryType: "PAYMENT_IN",
      branchId: row.branchId,
      customerId: row.customerId,
      invoiceId: input.invoiceId,
      receiptId,
      amount: value,
      revenue: zero(),
      profit: zero(),
      paymentMethod: tender.method,
      createdBy: actor.userId,
      dedupeKey: `INVOICE_CHARGE_COLLECTION:${row.id}:R:${receiptId}`,
      notes: row.description,
      postingIntent: chargeCollectionIntent(
        value,
        value,
        tender.method,
        bucket,
      ),
      postingSourceComponents: {
        roleDebits: { [cash]: toDbMoney(value) },
        roleCredits: { AR: toDbMoney(value) },
      },
    });
    if (row.customerId) {
      await adjustCustomerBalance(tx, row.customerId, value.negated());
    }
    const inserted = await tx.insert(fulfillmentChargePayments).values({
      chargeId: row.id,
      branchId: row.branchId,
      kind: "COLLECTION",
      receiptId,
      amount: toDbMoney(value),
      createdBy: actor.userId,
      clientRequestId: `INV-PAY:${input.sourceHash}:${input.paymentIndex}`,
      sourceHash: input.sourceHash,
    });
    const nextPaid = money(row.paidAmount).plus(value);
    const nextVersion = row.version + 1;
    await tx
      .update(fulfillmentCharges)
      .set({
        paidAmount: toDbMoney(nextPaid),
        version: nextVersion,
      })
      .where(eq(fulfillmentCharges.id, row.id));
    lockedRows.set(row.id, {
      ...row,
      paidAmount: toDbMoney(nextPaid),
      version: nextVersion,
    });
    if (!input.skipCounterSettlement) {
      await settleAssignedChargeAtCounterTx(
        tx,
        { chargeId: row.id, amount: toDbMoney(value), receiptId },
        actor,
      );
    }
    result.push({
      chargeId: row.id,
      paymentId: extractInsertId(inserted),
      receiptId,
      amount: toDbMoney(value),
    });
  }
  await tx
    .update(receipts)
    .set({
      internalNote: JSON.stringify({
        externalPaymentReference: tender.reference ?? null,
        externalPaymentAttemptId: tender.externalPaymentAttemptId ?? null,
        invoiceChargeCollection: {
          invoiceId: input.invoiceId,
          requestId: input.clientRequestId,
          allocatedAmount: toDbMoney(totalAmount),
          allocations: result,
        },
      }),
    })
    .where(eq(receipts.id, receiptId));
  await syncInvoiceSadaqahInTx(
    tx,
    input.invoiceId,
    actor.userId > 0 ? actor.userId : null,
  );
  return { receiptId, totalCollected: toDbMoney(totalAmount), allocations: result };
}
/** Reserve the actual OUT receipt globally before any refund ledger/allocation effect. */
async function reserveChargeRefundConfirmationTx(
  tx: Tx,
  receiptId: number,
  tender: ChargeTender,
) {
  if (tender.method === "CASH") return;
  const reference = tender.reference?.trim();
  if (!reference)
    throw fulfillmentError(
      "سجل مرجع رد المزوّد المنفذ على وسيلة القبض الأصلية",
    );
  await reserveExternalRefundConfirmationTx(tx, {
    receiptId,
    method: tender.method,
    reference,
  });
}
async function lockAllocationsTx(
  tx: Tx,
  allocations: ChargeAllocation[],
  actor: Actor,
  branchId: number,
) {
  if (
    !allocations.length ||
    allocations.length > 50 ||
    new Set(allocations.map((a) => a.chargeId)).size !== allocations.length
  )
    throw fulfillmentError("حدد من 1 إلى 50 مطالبة دون تكرار");
  const rows: FulfillmentCharge[] = [];
  for (const id of allocations.map((a) => a.chargeId).sort((a, b) => a - b)) {
    const row = await loadFulfillmentChargeTx(tx, id, actor, { lock: true });
    if (row.branchId !== branchId)
      throw fulfillmentError("كل تخصيصات القبض يجب أن تتبع الفرع نفسه");
    rows.push(row);
  }
  if (new Set(rows.map((r) => r.customerId)).size !== 1 || !rows[0].customerId)
    throw fulfillmentError("تخصيصات القبض تحتاج عميلاً معروفاً واحداً");
  return rows;
}
function assertAllocations(
  rows: FulfillmentCharge[],
  allocations: ChargeAllocation[],
) {
  for (const row of rows) {
    const allocation = allocations.find((a) => a.chargeId === row.id)!;
    assertFulfillmentVersion(row, allocation.expectedVersion);
    if (
      !["APPROVED", "COMPLETED"].includes(row.status) ||
      positive(allocation.amount).gt(money(chargeRemaining(row)))
    )
      throw fulfillmentError(
        "تخصيص القبض يتجاوز المتبقي أو يستهدف مستنداً غير معتمد",
      );
  }
}
async function collectFulfillmentChargesSingleLegInTx(
  tx: Tx,
  input: Omit<CollectFulfillmentChargesInput, "tenders">,
  actor: Actor,
): Promise<{ receiptId: number; replayed: boolean }> {
  const ctx = context("collect", input, actor, input.branchId);
  const replay = await findFulfillmentReplayTx(tx, ctx);
  if (replay) return { receiptId: replay, replayed: true };
  const allocated = input.allocations.reduce(
      (sum, a) => sum.plus(positive(a.amount)),
      zero(),
    ),
    amount = positive(input.amount);
  if (amount.lt(allocated))
    throw fulfillmentError("المقبوض الفعلي أقل من مجموع التخصيصات");
  let tender = input.tender;
  if (tender.method !== "CASH") {
    const proof = await lockConfirmedExternalPaymentAttempt(
      tx,
      {
        branchId: input.branchId,
        channel: "SALES_COLLECTION",
        method: tender.method,
        amount: toDbMoney(amount),
        attemptId: tender.externalPaymentAttemptId,
        deviceId: tender.externalPaymentDeviceId,
      },
      actor,
    );
    tender = { ...tender, reference: proof.externalReference };
  }
  // C-03: قفل الوردية/الخزينة ثم الفاتورة قبل قفل الرسوم (shift/cashSource -> invoice -> fulfillmentCharge -> receipt)
  const prelockedBucket = await lockTenderTx(
    tx,
    tender,
    input.branchId,
    actor,
    "IN",
    amount,
  );
  const previewInvoiceIds = new Set<number>();
  for (const id of input.allocations.map((a) => a.chargeId).sort((a, b) => a - b)) {
    const preview = await loadFulfillmentChargeTx(tx, id, actor);
    if (preview.invoiceId != null) {
      previewInvoiceIds.add(Number(preview.invoiceId));
    }
  }
  for (const invId of Array.from(previewInvoiceIds).sort((a, b) => a - b)) {
    await lockChargeInvoiceIfPresentTx(tx, invId);
  }
  const rows = await lockAllocationsTx(
      tx,
      input.allocations,
      actor,
      input.branchId,
    ),
    first = rows[0];
  assertAllocations(rows, input.allocations);
  const distinctInvoiceIds = new Set(
    rows.map((r) => r.invoiceId).filter((id): id is number => id != null),
  );
  const receiptInvoiceId =
    rows.every((r) => r.invoiceId != null) && distinctInvoiceIds.size === 1
      ? Array.from(distinctInvoiceIds)[0]!
      : null;
  const { receiptId, bucket } = await writeReceiptTx(
    tx,
    first,
    tender,
    amount,
    actor,
    "IN",
    `قبض أجور الطلب — ${input.allocations.map((a) => a.chargeId).join(", ")}`,
    true,
    receiptInvoiceId,
    { prelockedBucket },
  );
  const cash = paymentAccountRole(tender.method, bucket, "IN");
  const excess = amount.minus(allocated),
    intent = chargeCollectionIntent(
      amount,
      allocated,
      tender.method,
      bucket,
    );
  await tx
    .update(receipts)
    .set({
      internalNote: JSON.stringify({
        externalPaymentReference: tender.reference ?? null,
        externalPaymentAttemptId: tender.externalPaymentAttemptId ?? null,
        fulfillmentChargeCollection: {
          allocatedAmount: toDbMoney(allocated),
          excessLiabilityAmount: toDbMoney(excess),
        },
      }),
    })
    .where(eq(receipts.id, receiptId));
  await postEntry(tx, {
    entryType: "PAYMENT_IN",
    branchId: input.branchId,
    customerId: first.customerId,
    receiptId,
    amount,
    paymentMethod: tender.method,
    createdBy: actor.userId,
    dedupeKey: `FULFILLMENT_CHARGE_COLLECTION:R:${receiptId}`,
    notes: `قبض أجور؛ فائض أمانة عميل ${toDbMoney(excess)}`,
    postingIntent: intent,
    postingSourceComponents: {
      roleDebits: { [cash]: input.amount },
      roleCredits: {
        AR: toDbMoney(allocated),
        ...(excess.gt(0) ? { OTHER_LIABILITY: toDbMoney(excess) } : {}),
      },
    },
  });
  await adjustCustomerBalance(tx, first.customerId!, allocated.negated());
  for (const row of rows) {
    const amount = positive(
      input.allocations.find((a) => a.chargeId === row.id)!.amount,
    );
    await tx.insert(fulfillmentChargePayments).values({
      chargeId: row.id,
      branchId: row.branchId,
      kind: "COLLECTION",
      receiptId,
      amount: toDbMoney(amount),
      createdBy: actor.userId,
      clientRequestId: input.clientRequestId,
      sourceHash: ctx.sourceHash,
    });
    await tx
      .update(fulfillmentCharges)
      .set({
        paidAmount: toDbMoney(money(row.paidAmount).plus(amount)),
        version: row.version + 1,
      })
      .where(eq(fulfillmentCharges.id, row.id));
    await settleAssignedChargeAtCounterTx(
      tx,
      { chargeId: row.id, amount: toDbMoney(amount), receiptId },
      actor,
    );
    await audit(tx, actor, "collect", row, {
      receiptId,
      amount: toDbMoney(amount),
      excess: toDbMoney(excess),
    });
  }
  if (tender.method !== "CASH")
    await consumeExternalReceiptAllocationsTx(
      tx,
      {
        branchId: input.branchId,
        channel: "SALES_COLLECTION",
        method: tender.method,
        amount: toDbMoney(amount),
        attemptId: tender.externalPaymentAttemptId,
        deviceId: tender.externalPaymentDeviceId,
      },
      [receiptId],
      actor,
    );
  await recordFulfillmentMutationTx(tx, ctx, receiptId);
  const touchedInvoiceIds = Array.from(
    new Set(
      rows
        .map((r) => r.invoiceId)
        .filter((id): id is number => id != null && id > 0),
    ),
  );
  for (const invId of touchedInvoiceIds) {
    await syncInvoiceSadaqahInTx(tx, invId, actor.userId);
  }
  return { receiptId, replayed: false };
}

export function collectFulfillmentCharges(
  input: CollectFulfillmentChargesInput,
  actor: Actor,
) {
  return retryOnDup(() =>
    withTx(async (tx) => {
      await assertChargeOperationTx(tx, actor, "collect");
      assertFulfillmentBranch(actor, input.branchId);
      if (!input.tenders || input.tenders.length <= 1) {
        if (
          (await findIdempotentRefId(
            tx,
            `fulfillment.charge.collect.split.${input.branchId}`,
            input.clientRequestId,
          )) != null
        ) {
          throw fulfillmentError(
            "مفتاح الطلب مستخدم مسبقاً لقبض أجر مقسّم ولا يقبل إعادة إرسال فردية",
          );
        }
        const singleLeg = input.tenders?.[0];
        return collectFulfillmentChargesSingleLegInTx(
          tx,
          {
            branchId: input.branchId,
            clientRequestId: input.clientRequestId,
            allocations: input.allocations,
            amount: singleLeg?.amount ?? input.amount,
            tender: singleLeg?.tender ?? input.tender,
          },
          actor,
        );
      }
      if (
        (await findIdempotentRefId(
          tx,
          `fulfillment.charge.collect.${input.branchId}`,
          input.clientRequestId,
        )) != null
      ) {
        throw fulfillmentError(
          "مفتاح الطلب مستخدم مسبقاً لقبض أجر فردي ولا يقبل إعادة إرسال مقسّمة",
        );
      }
      const splitCtx = context("collect.split", input, actor, input.branchId);
      const splitReplay = await findFulfillmentReplayTx(tx, splitCtx);
      const totalAllocated = input.allocations.reduce(
        (sum, a) => sum.plus(positive(a.amount)),
        zero(),
      );
      const totalTendered = input.tenders.reduce(
        (sum, leg) => sum.plus(positive(leg.amount)),
        zero(),
      );
      if (totalTendered.lt(totalAllocated)) {
        throw fulfillmentError("مجموع أشطر الدفع المقسّم أقل من مجموع تخصيصات الأجور");
      }
      const remByCharge = input.allocations.map((a) => ({
        chargeId: a.chargeId,
        nextVersion: a.expectedVersion,
        remaining: positive(a.amount),
      }));
      const receiptIds: number[] = [];
      let allReplayed = true;
      for (let idx = 0; idx < input.tenders.length; idx++) {
        const leg = input.tenders[idx]!;
        let legLeft = positive(leg.amount);
        const legAllocations: ChargeAllocation[] = [];
        for (const item of remByCharge) {
          if (!legLeft.gt(0)) break;
          if (!item.remaining.gt(0)) continue;
          const take = item.remaining.lte(legLeft) ? item.remaining : legLeft;
          if (!take.gt(0)) continue;
          legAllocations.push({
            chargeId: item.chargeId,
            expectedVersion: item.nextVersion,
            amount: toDbMoney(take),
          });
          item.remaining = item.remaining.minus(take);
          item.nextVersion += 1;
          legLeft = legLeft.minus(take);
        }
        if (legAllocations.length === 0) {
          throw fulfillmentError("أحد أشطر الدفع المقسّم لا يقابله تخصيص متبقٍ على الأجر");
        }
        const legKey = `${input.clientRequestId}:leg-${idx}`;
        const legRes = await collectFulfillmentChargesSingleLegInTx(
          tx,
          {
            branchId: input.branchId,
            clientRequestId: legKey,
            allocations: legAllocations,
            amount: leg.amount,
            tender: leg.tender,
          },
          actor,
        );
        receiptIds.push(legRes.receiptId);
        if (!legRes.replayed) allReplayed = false;
      }
      if (!splitReplay) {
        await recordFulfillmentMutationTx(tx, splitCtx, receiptIds[0]!);
      }
      return {
        receiptId: receiptIds[0]!,
        receiptIds,
        replayed: Boolean(splitReplay) || allReplayed,
      };
    }),
  );
}

/** Refund a single fulfillment charge payment inside an existing transaction (supports guest immediate, guest accrued invoice-linked, and customer charges). */
export async function refundFulfillmentChargeInTx(
  tx: Tx,
  input: Transition & {
    originalPaymentId: number;
    amount: string;
    reason: string;
    reference?: string | null;
    cashBucket?: "DRAWER" | "TREASURY" | null;
    tenderOverride?: ChargeTender;
    skipExternalRefundConfirmation?: boolean;
    skipBranchCheck?: boolean;
    skipDrawerOwnerCheck?: boolean;
    skipTreasuryAuthorization?: boolean;
  },
  actor: Actor,
): Promise<{ receiptId: number }> {
  const previewRow = input.skipBranchCheck
    ? (
        await tx
          .select()
          .from(fulfillmentCharges)
          .where(eq(fulfillmentCharges.id, input.id))
          .limit(1)
      )[0]
    : await loadFulfillmentChargeTx(tx, input.id, actor);
  if (!previewRow) throw fulfillmentError("مستند الأجور غير موجود", "NOT_FOUND");
  const ctx = context("refund", input, actor, previewRow.branchId);
  const replay = await findFulfillmentReplayTx(tx, ctx);
  if (replay) return { receiptId: replay };
  assertFulfillmentVersion(previewRow, input.expectedVersion);
  if (
    !["APPROVED", "COMPLETED"].includes(previewRow.status) ||
    input.reason.trim().length < 3
  )
    throw fulfillmentError("الرد يحتاج أجرًا معتمداً وسبباً موثقاً");
  const [originalPreview] = await tx
    .select()
    .from(fulfillmentChargePayments)
    .where(eq(fulfillmentChargePayments.id, input.originalPaymentId))
    .limit(1);
  if (
    !originalPreview ||
    originalPreview.chargeId !== previewRow.id ||
    !["COLLECTION", "COURIER_REMITTANCE"].includes(originalPreview.kind) ||
    !originalPreview.receiptId
  )
    throw fulfillmentError(
      "الرد يحتاج تخصيص قبض أصلياً؛ ورد عهدة المندوب أولاً إن لم يكن قد وردها",
    );
  const [receipt] = await tx
    .select()
    .from(receipts)
    .where(eq(receipts.id, originalPreview.receiptId))
    .limit(1);
  if (
    !receipt ||
    receipt.branchId !== previewRow.branchId ||
    receipt.direction !== "IN" ||
    receipt.status !== "COMPLETED" ||
    receipt.approvalStatus !== "APPROVED"
  )
    throw fulfillmentError("إيصال القبض الأصلي غير صالح للرد");
  const amount = positive(input.amount);
  let tender: ChargeTender;
  let treasuryRefundFallback = false;
  if (input.tenderOverride) {
    tender = input.tenderOverride;
  } else {
    // توريد شركة التوصيل بالبطاقة/التحويل لا يغيّر سكة الزبون النقدية عند الاستلام (COD -> CASH)
    const customerRefundMethod =
      originalPreview.kind === "COURIER_REMITTANCE"
        ? "CASH"
        : receipt.paymentMethod;
    if (
      !["CASH", "CARD", "TRANSFER", "WALLET"].includes(customerRefundMethod)
    )
      throw fulfillmentError("وسيلة القبض الأصلية تحتاج مسار رد متخصص");
    let shiftId: number | null = null;
    let resolvedCashBucket: "DRAWER" | "TREASURY" | null =
      originalPreview.kind === "COURIER_REMITTANCE" ? null : receipt.cashBucket;
    if (customerRefundMethod === "CASH") {
      const resolved = await resolveChargeRefundCashSourceTx(tx, {
        branchId: previewRow.branchId,
        actorUserId: actor.userId,
        amount,
        requestedBucket: input.cashBucket,
        sourceCashBucket:
          originalPreview.kind === "COURIER_REMITTANCE"
            ? null
            : receipt.cashBucket,
        sourceShiftId:
          originalPreview.kind === "COURIER_REMITTANCE"
            ? null
            : receipt.shiftId != null
              ? Number(receipt.shiftId)
              : null,
      });
      resolvedCashBucket = resolved.cashBucket;
      shiftId = resolved.shiftId;
      treasuryRefundFallback = resolved.treasuryFallback;
    }
    tender = {
      method: customerRefundMethod as ChargeTender["method"],
      cashBucket: resolvedCashBucket,
      shiftId,
      reference: input.reference,
    };
  }
  if (treasuryRefundFallback) {
    assertTreasuryOutException("WORK_ORDER_CANCELLATION_COMPENSATION");
  }
  if (tender.method !== "CASH" && !tender.reference?.trim())
    throw fulfillmentError(
      "سجل مرجع رد المزوّد المنفذ على وسيلة القبض الأصلية",
    );
  const previewInvoiceId = previewRow.invoiceId ?? receipt.invoiceId ?? null;
  const tenderOpts = {
    skipDrawerOwnerCheck: input.skipDrawerOwnerCheck,
    skipTreasuryAuthorization: input.skipTreasuryAuthorization,
  };
  // C-03: الترتيب القياسي للأقفال: shift/cashSource -> invoice -> fulfillmentCharge -> payment
  const prelockedBucket = await lockTenderTx(
    tx,
    tender,
    previewRow.branchId,
    actor,
    "OUT",
    amount,
    tenderOpts,
  );
  await lockChargeInvoiceIfPresentTx(tx, previewInvoiceId);
  const row = input.skipBranchCheck
    ? (
        await tx
          .select()
          .from(fulfillmentCharges)
          .where(eq(fulfillmentCharges.id, input.id))
          .for("update")
          .limit(1)
      )[0]
    : await loadFulfillmentChargeTx(tx, input.id, actor, {
        lock: true,
      });
  if (!row) throw fulfillmentError("مستند الأجور غير موجود", "NOT_FOUND");
  assertFulfillmentVersion(row, input.expectedVersion);
  if (!["APPROVED", "COMPLETED"].includes(row.status))
    throw fulfillmentError("الرد يحتاج أجرًا معتمداً وسبباً موثقاً");
  const [original] = await tx
    .select()
    .from(fulfillmentChargePayments)
    .where(eq(fulfillmentChargePayments.id, input.originalPaymentId))
    .for("update")
    .limit(1);
  if (
    !original ||
    original.chargeId !== row.id ||
    !["COLLECTION", "COURIER_REMITTANCE"].includes(original.kind) ||
    !original.receiptId
  )
    throw fulfillmentError(
      "الرد يحتاج تخصيص قبض أصلياً؛ ورد عهدة المندوب أولاً إن لم يكن قد وردها",
    );
  const previous = await tx
    .select({ amount: fulfillmentChargePayments.amount })
    .from(fulfillmentChargePayments)
    .where(
      and(
        eq(fulfillmentChargePayments.originalPaymentId, original.id),
        eq(fulfillmentChargePayments.kind, "REFUND"),
      ),
    );
  const refunded = previous.reduce((s, p) => s.plus(money(p.amount)), zero());
  if (
    amount.plus(refunded).gt(money(original.amount)) ||
    amount.plus(money(row.refundedAmount)).gt(money(row.paidAmount))
  )
    throw fulfillmentError("مبلغ الرد يتجاوز صافي تخصيص القبض الأصلي");
  if (
    row.category === "PASS_THROUGH" &&
    money(row.externalCost)
      .minus(row.payeePaidAmount)
      .lt(amount.plus(row.refundedAmount))
  )
    throw fulfillmentError(
      "دُفع هذا الجزء للمستفيد؛ وثق استعادته من الجهة قبل رد الأمانة",
    );
  const resolvedInvoiceId = row.invoiceId ?? receipt.invoiceId ?? null;
  const { receiptId, bucket } = await writeReceiptTx(
    tx,
    row,
    tender,
    amount,
    actor,
    "OUT",
    `رد أجر ${row.id} من تخصيص ${original.id} / إيصال ${receipt.id}: ${input.reason}`,
    true,
    resolvedInvoiceId,
    {
      ...tenderOpts,
      prelockedBucket,
    },
  );
  if (!input.skipExternalRefundConfirmation) {
    await reserveChargeRefundConfirmationTx(tx, receiptId, tender);
  }
  const recognized = row.status === "COMPLETED" || !!row.legacyPostedAt;
  const debit =
    row.category === "PASS_THROUGH"
      ? "OTHER_LIABILITY"
      : !recognized &&
          (row.category === "SERVICE" || row.category === "OUTSOURCED")
        ? "DEFERRED_REVENUE"
        : "OTHER_REVENUE";
  const credit = chargeCreditIntent(row.category, amount, recognized),
    intent = chargeRefundIntent(amount, tender.method, bucket);
  const revenue =
    row.category === "PASS_THROUGH" || !recognized
      ? zero()
      : amount.negated();
  let isImmediateGuest = !row.customerId;
  if (!row.customerId && resolvedInvoiceId != null) {
    const [accrualEntry] = await tx
      .select({ id: accountingEntries.id })
      .from(accountingEntries)
      .where(eq(accountingEntries.dedupeKey, `FULFILLMENT_CHARGE_ACCRUAL:${row.id}`))
      .limit(1);
    if (accrualEntry) {
      isImmediateGuest = false;
    }
  }
  if (isImmediateGuest) {
    if (row.category !== "SERVICE" || !money(row.externalCost).isZero())
      throw fulfillmentError(
        "رد أجر عابر يتطلب خدمة مكتبة مدفوعة بلا تكلفة خارجية",
      );
    const cash = paymentAccountRole(tender.method, bucket, "OUT");
    await postEntry(tx, {
      entryType: "PAYMENT_OUT",
      branchId: row.branchId,
      invoiceId: resolvedInvoiceId,
      receiptId,
      amount,
      revenue,
      profit: revenue,
      paymentMethod: tender.method,
      createdBy: actor.userId,
      dedupeKey: `FULFILLMENT_SERVICE_REFUND:R:${receiptId}`,
      notes: input.reason,
      postingIntent: immediateServiceIntent(
        amount,
        tender.method,
        bucket,
        true,
      ),
      postingSourceComponents: {
        roleDebits: { OTHER_REVENUE: toDbMoney(amount) },
        roleCredits: { [cash]: toDbMoney(amount) },
      },
    });
  } else {
    await postEntry(tx, {
      entryType: "ADJUST",
      branchId: row.branchId,
      customerId: row.customerId,
      invoiceId: resolvedInvoiceId,
      amount: amount.negated(),
      revenue,
      profit: revenue,
      createdBy: actor.userId,
      dedupeKey: `FULFILLMENT_CHARGE_CREDIT:R:${receiptId}`,
      notes: input.reason,
      postingIntent: credit,
      postingSourceComponents: {
        roleDebits: { [debit]: toDbMoney(amount) },
        roleCredits: { AR: toDbMoney(amount) },
      },
    });
    await postEntry(tx, {
      entryType: "PAYMENT_OUT",
      branchId: row.branchId,
      customerId: row.customerId,
      invoiceId: resolvedInvoiceId,
      receiptId,
      amount,
      paymentMethod: tender.method,
      createdBy: actor.userId,
      dedupeKey: `FULFILLMENT_CHARGE_REFUND:R:${receiptId}`,
      notes: input.reason,
      postingIntent: intent,
      postingSourceComponents: {
        roleDebits: { AR: toDbMoney(amount) },
        roleCredits: {
          [paymentAccountRole(tender.method, bucket, "OUT")]: toDbMoney(amount),
        },
      },
    });
  }
  await tx.insert(fulfillmentChargePayments).values({
    chargeId: row.id,
    branchId: row.branchId,
    kind: "REFUND",
    originalPaymentId: original.id,
    receiptId,
    amount: toDbMoney(amount),
    createdBy: actor.userId,
    clientRequestId: input.clientRequestId,
    sourceHash: ctx.sourceHash,
  });
  const nextRefunded = money(row.refundedAmount).plus(amount);
  const autoCompletePassThrough =
    row.status === "APPROVED" &&
    row.category === "PASS_THROUGH" &&
    money(row.paidAmount).eq(money(row.amount)) &&
    nextRefunded.plus(row.payeePaidAmount).eq(money(row.externalCost));
  await tx
    .update(fulfillmentCharges)
    .set({
      refundedAmount: toDbMoney(nextRefunded),
      ...(autoCompletePassThrough
        ? {
            status: "COMPLETED" as const,
            completedBy: actor.userId,
            completedAt: new Date(),
            completionEvidence: `اكتملت تسوية التحصيل بالنيابة بالرد للعميل بالإيصال #${receiptId}`,
          }
        : {}),
      version: row.version + 1,
    })
    .where(eq(fulfillmentCharges.id, row.id));
  await recordFulfillmentMutationTx(tx, ctx, receiptId);
  await audit(tx, actor, "refund", row, {
    originalPaymentId: original.id,
    receiptId,
    amount: toDbMoney(amount),
    reason: input.reason,
  });
  if (row.invoiceId != null) {
    await syncInvoiceSadaqahInTx(tx, Number(row.invoiceId), actor.userId);
  }
  return { receiptId };
}

/** Cancel the unpaid accrued portion of an invoice-linked fulfillment charge during invoice cancellation. */
export async function cancelUnpaidInvoiceChargeInTx(
  tx: Tx,
  input: {
    id: number;
    reason: string;
    skipBranchCheck?: boolean;
  },
  actor: Actor,
): Promise<{ reversedUnpaid: string; cancelled: boolean }> {
  const row = input.skipBranchCheck
    ? (
        await tx
          .select()
          .from(fulfillmentCharges)
          .where(eq(fulfillmentCharges.id, input.id))
          .for("update")
          .limit(1)
      )[0]
    : await loadFulfillmentChargeTx(tx, input.id, actor, {
        lock: true,
      });
  if (!row) throw fulfillmentError("مستند الأجور غير موجود", "NOT_FOUND");
  if (row.status === "CANCELLED") {
    return { reversedUnpaid: "0.00", cancelled: true };
  }
  const unpaid = money(row.amount).minus(row.paidAmount);
  if (unpaid.gt(0)) {
    const recognized = row.status === "COMPLETED" || !!row.legacyPostedAt;
    const debit =
      row.category === "PASS_THROUGH"
        ? "OTHER_LIABILITY"
        : !recognized &&
            (row.category === "SERVICE" || row.category === "OUTSOURCED")
          ? "DEFERRED_REVENUE"
          : "OTHER_REVENUE";
    const revenue =
      row.category === "PASS_THROUGH" || !recognized
        ? zero()
        : unpaid.negated();
    await postEntry(tx, {
      entryType: "ADJUST",
      branchId: row.branchId,
      customerId: row.customerId,
      invoiceId: row.invoiceId,
      amount: unpaid.negated(),
      revenue,
      profit: revenue,
      createdBy: actor.userId,
      dedupeKey: `FULFILLMENT_CHARGE_CANCEL:${row.id}`,
      notes: input.reason,
      postingIntent: chargeCreditIntent(row.category, unpaid, recognized),
      postingSourceComponents: {
        roleDebits: { [debit]: toDbMoney(unpaid) },
        roleCredits: { AR: toDbMoney(unpaid) },
      },
    });
    if (row.customerId) {
      await adjustCustomerBalance(tx, row.customerId, unpaid.negated());
    }
  }
  const canMarkCancelled = money(row.paidAmount).eq(money(row.refundedAmount));
  const shouldRetireUnpaidAmount =
    !canMarkCancelled &&
    unpaid.gt(0) &&
    (row.category === "SERVICE" || row.category === "OUTSOURCED");
  if (canMarkCancelled) {
    // عكس تكلفة مصروف المتجر غير المنجز فقط؛ أما الخدمة الخارجية المنجزة فيبقى استحقاق موردها قائماً.
    if (
      row.category === "SHOP_EXPENSE" &&
      row.status === "APPROVED" &&
      money(row.externalCost).gt(0)
    ) {
      const costKey = `FULFILLMENT_CHARGE_COST:${row.id}`;
      const revKey = `FULFILLMENT_CHARGE_COST_REV:${row.id}`;
      const [accruedCost] = await tx
        .select({ id: accountingEntries.id })
        .from(accountingEntries)
        .where(eq(accountingEntries.dedupeKey, costKey))
        .limit(1);
      const [reversedCost] = await tx
        .select({ id: accountingEntries.id })
        .from(accountingEntries)
        .where(eq(accountingEntries.dedupeKey, revKey))
        .limit(1);
      if (accruedCost && !reversedCost) {
        const payable = chargePayableRole(row);
        const costAmt = money(row.externalCost);
        await postEntry(tx, {
          entryType: "ADJUST",
          branchId: row.branchId,
          supplierId: row.payeeSupplierId,
          deliveryPartyId: row.payeePartyId,
          amount: costAmt.negated(),
          cost: costAmt.negated(),
          profit: costAmt,
          createdBy: actor.userId,
          dedupeKey: revKey,
          notes: `عكس تكلفة غير منجزة: ${input.reason}`,
          postingIntent: chargeCostReversalIntent(costAmt, payable),
          postingSourceComponents: {
            roleDebits: { [payable]: costAmt },
            roleCredits: { OPERATING_EXPENSE: costAmt },
          },
        });
        if (row.payeeSupplierId) {
          await adjustSupplierBalance(tx, row.payeeSupplierId, costAmt.negated());
        }
      }
    }
    await tx
      .update(fulfillmentCharges)
      .set({
        status: "CANCELLED",
        cancelledBy: actor.userId,
        cancelledAt: new Date(),
        reason: input.reason,
        version: row.version + 1,
      })
      .where(eq(fulfillmentCharges.id, row.id));
  } else {
    await tx
      .update(fulfillmentCharges)
      .set({
        ...(shouldRetireUnpaidAmount ? { amount: row.paidAmount } : {}),
        version: row.version + 1,
      })
      .where(eq(fulfillmentCharges.id, row.id));
  }
  await audit(tx, actor, "cancelInvoiceCharge", row, {
    invoiceId: row.invoiceId,
    reversedUnpaid: toDbMoney(unpaid.gt(0) ? unpaid : zero()),
    cancelled: canMarkCancelled,
    reason: input.reason,
  });
  if (row.invoiceId != null) {
    await syncInvoiceSadaqahInTx(tx, Number(row.invoiceId), actor.userId);
  }
  return {
    reversedUnpaid: toDbMoney(unpaid.gt(0) ? unpaid : zero()),
    cancelled: canMarkCancelled,
  };
}

/** Release unremitted courier-collected extra charge when its delivery consignment custody is reversed on invoice cancellation. */
export async function releaseUnremittedCourierCollectionOnCancelTx(
  tx: Tx,
  input: {
    id: number;
    originalPaymentId: number;
    consignmentId?: number | null;
    partyId?: number | null;
    amount: string;
    reason: string;
    clientRequestId: string;
    skipBranchCheck?: boolean;
  },
  actor: Actor,
): Promise<{ releasedAmount: string }> {
  const row = input.skipBranchCheck
    ? (
        await tx
          .select()
          .from(fulfillmentCharges)
          .where(eq(fulfillmentCharges.id, input.id))
          .for("update")
          .limit(1)
      )[0]
    : await loadFulfillmentChargeTx(tx, input.id, actor, {
        lock: true,
      });
  if (!row) throw fulfillmentError("مستند الأجور غير موجود", "NOT_FOUND");
  if (row.status === "CANCELLED") return { releasedAmount: "0.00" };
  const amount = positive(input.amount);
  const netPaidRemaining = money(row.paidAmount).minus(row.refundedAmount);
  if (amount.gt(netPaidRemaining)) {
    throw fulfillmentError("مبلغ عكس تحصيل المندوب يتجاوز صافي المدفوع للأجر");
  }
  if (
    row.category === "PASS_THROUGH" &&
    money(row.externalCost)
      .minus(row.payeePaidAmount)
      .lt(amount.plus(row.refundedAmount))
  ) {
    throw fulfillmentError(
      "دُفع هذا الجزء للمستفيد؛ وثق استعادته من الجهة قبل رد الأمانة",
    );
  }
  const recognized = row.status === "COMPLETED" || !!row.legacyPostedAt;
  const debit =
    row.category === "PASS_THROUGH"
      ? "OTHER_LIABILITY"
      : !recognized &&
          (row.category === "SERVICE" || row.category === "OUTSOURCED")
        ? "DEFERRED_REVENUE"
        : "OTHER_REVENUE";
  const revenue =
    row.category === "PASS_THROUGH" || !recognized
      ? zero()
      : amount.negated();
  await postEntry(tx, {
    entryType: "ADJUST",
    branchId: row.branchId,
    customerId: row.customerId,
    invoiceId: row.invoiceId,
    amount: amount.negated(),
    revenue,
    profit: revenue,
    createdBy: actor.userId,
    dedupeKey: input.clientRequestId
      ? `FULFILLMENT_CHARGE_COURIER_CANCEL:${row.id}:${input.originalPaymentId}:${createHash("sha256").update(input.clientRequestId).digest("hex").slice(0, 16)}`
      : `FULFILLMENT_CHARGE_COURIER_CANCEL:${row.id}:${input.originalPaymentId}`,
    notes: input.reason,
    postingIntent: chargeCreditIntent(row.category, amount, recognized),
    postingSourceComponents: {
      roleDebits: { [debit]: toDbMoney(amount) },
      roleCredits: { AR: toDbMoney(amount) },
    },
  });
  if (row.customerId) {
    await adjustCustomerBalance(tx, row.customerId, amount.negated());
  }
  const sourceHash = fulfillmentMutationContext(
    `charge.courierCancel.${row.branchId}`,
    { clientRequestId: input.clientRequestId },
    input,
    actor,
    row.branchId,
  ).sourceHash;
  await tx.insert(fulfillmentChargePayments).values({
    chargeId: row.id,
    branchId: row.branchId,
    kind: "REFUND",
    originalPaymentId: input.originalPaymentId,
    consignmentId: input.consignmentId ?? null,
    partyId: input.partyId ?? null,
    receiptId: null,
    amount: toDbMoney(amount),
    createdBy: actor.userId,
    clientRequestId: input.clientRequestId,
    sourceHash,
  });
  const nextRefunded = money(row.refundedAmount).plus(amount);
  await tx
    .update(fulfillmentCharges)
    .set({
      refundedAmount: toDbMoney(nextRefunded),
      version: row.version + 1,
    })
    .where(eq(fulfillmentCharges.id, row.id));
  await audit(tx, actor, "courierCancelInvoiceCharge", row, {
    invoiceId: row.invoiceId,
    originalPaymentId: input.originalPaymentId,
    releasedAmount: toDbMoney(amount),
    reason: input.reason,
  });
  if (row.invoiceId != null) {
    await syncInvoiceSadaqahInTx(tx, Number(row.invoiceId), actor.userId);
  }
  return { releasedAmount: toDbMoney(amount) };
}

/** Release courier-assigned shortfall settled on an extra charge (which incremented paidAmount without creating a fulfillmentChargePayments row). */
export async function releaseCourierShortfallOnChargeTx(
  tx: Tx,
  input: {
    id: number;
    amount: string;
    reason: string;
    clientRequestId: string;
    skipBranchCheck?: boolean;
  },
  actor: Actor,
): Promise<{ releasedAmount: string; entryId: number }> {
  const row = input.skipBranchCheck
    ? (
        await tx
          .select()
          .from(fulfillmentCharges)
          .where(eq(fulfillmentCharges.id, input.id))
          .for("update")
          .limit(1)
      )[0]
    : await loadFulfillmentChargeTx(tx, input.id, actor, {
        lock: true,
      });
  if (!row) throw fulfillmentError("مستند الأجور غير موجود", "NOT_FOUND");
  if (row.status === "CANCELLED") return { releasedAmount: "0.00", entryId: 0 };
  const amount = positive(input.amount);
  const netPaidRemaining = money(row.paidAmount).minus(row.refundedAmount);
  if (amount.gt(netPaidRemaining)) {
    throw fulfillmentError("مبلغ عكس عجز المندوب يتجاوز صافي المدفوع للأجر");
  }
  if (
    row.category === "PASS_THROUGH" &&
    money(row.externalCost)
      .minus(row.payeePaidAmount)
      .lt(amount.plus(row.refundedAmount))
  ) {
    throw fulfillmentError(
      "دُفع هذا الجزء للمستفيد؛ وثق استعادته من الجهة قبل رد الأمانة",
    );
  }
  const recognized = row.status === "COMPLETED" || !!row.legacyPostedAt;
  const debit =
    row.category === "PASS_THROUGH"
      ? "OTHER_LIABILITY"
      : !recognized &&
          (row.category === "SERVICE" || row.category === "OUTSOURCED")
        ? "DEFERRED_REVENUE"
        : "OTHER_REVENUE";
  const revenue =
    row.category === "PASS_THROUGH" || !recognized
      ? zero()
      : amount.negated();
  const reqDigest = createHash("sha256")
    .update(input.clientRequestId)
    .digest("hex")
    .slice(0, 16);
  const entryId = await postEntry(tx, {
    entryType: "ADJUST",
    branchId: row.branchId,
    customerId: row.customerId,
    invoiceId: row.invoiceId,
    amount: amount.negated(),
    revenue,
    profit: revenue,
    createdBy: actor.userId,
    dedupeKey: `FULFILLMENT_CHARGE_SHORTFALL_CANCEL:${row.id}:${reqDigest}`,
    notes: input.reason,
    postingIntent: chargeCreditIntent(row.category, amount, recognized),
    postingSourceComponents: {
      roleDebits: { [debit]: toDbMoney(amount) },
      roleCredits: { AR: toDbMoney(amount) },
    },
  });
  if (row.customerId) {
    await adjustCustomerBalance(tx, row.customerId, amount.negated());
  }
  const nextRefunded = money(row.refundedAmount).plus(amount);
  await tx
    .update(fulfillmentCharges)
    .set({
      refundedAmount: toDbMoney(nextRefunded),
      version: row.version + 1,
    })
    .where(eq(fulfillmentCharges.id, row.id));
  await audit(tx, actor, "courierShortfallCancelInvoiceCharge", row, {
    invoiceId: row.invoiceId,
    releasedAmount: toDbMoney(amount),
    reason: input.reason,
  });
  if (row.invoiceId != null) {
    await syncInvoiceSadaqahInTx(tx, Number(row.invoiceId), actor.userId);
  }
  return { releasedAmount: toDbMoney(amount), entryId };
}

/** Retire a store-collected extra charge payment into customer store credit (no cash/card payout). */
export async function retireChargePaymentToStoreCreditInTx(
  tx: Tx,
  input: {
    id: number;
    originalPaymentId: number;
    customerId: number | null;
    amount: string;
    reason: string;
    clientRequestId: string;
    skipBranchCheck?: boolean;
  },
  actor: Actor,
): Promise<{ creditedAmount: string; entryId: number }> {
  const row = input.skipBranchCheck
    ? (
        await tx
          .select()
          .from(fulfillmentCharges)
          .where(eq(fulfillmentCharges.id, input.id))
          .for("update")
          .limit(1)
      )[0]
    : await loadFulfillmentChargeTx(tx, input.id, actor, {
        lock: true,
      });
  if (!row) throw fulfillmentError("مستند الأجور غير موجود", "NOT_FOUND");
  if (row.status === "CANCELLED") return { creditedAmount: "0.00", entryId: 0 };
  const amount = positive(input.amount);
  const netPaidRemaining = money(row.paidAmount).minus(row.refundedAmount);
  if (amount.gt(netPaidRemaining)) {
    throw fulfillmentError("مبلغ إيداع رصيد المتجر يتجاوز صافي المدفوع للأجر");
  }
  if (
    row.category === "PASS_THROUGH" &&
    money(row.externalCost)
      .minus(row.payeePaidAmount)
      .lt(amount.plus(row.refundedAmount))
  ) {
    throw fulfillmentError(
      "دُفع هذا الجزء للمستفيد؛ وثق استعادته من الجهة قبل رد الأمانة",
    );
  }
  const recognized = row.status === "COMPLETED" || !!row.legacyPostedAt;
  const debit =
    row.category === "PASS_THROUGH"
      ? "OTHER_LIABILITY"
      : !recognized &&
          (row.category === "SERVICE" || row.category === "OUTSOURCED")
        ? "DEFERRED_REVENUE"
        : "OTHER_REVENUE";
  const revenue =
    row.category === "PASS_THROUGH" || !recognized
      ? zero()
      : amount.negated();
  const normalizedReqId = input.clientRequestId.slice(0, 80);
  const reqDigest = createHash("sha256")
    .update(normalizedReqId)
    .digest("hex")
    .slice(0, 16);
  const entryId = await postEntry(tx, {
    entryType: "ADJUST",
    branchId: row.branchId,
    customerId: input.customerId,
    invoiceId: row.invoiceId,
    amount: amount.negated(),
    revenue,
    profit: revenue,
    createdBy: actor.userId,
    dedupeKey: `FULFILLMENT_CHARGE_STORE_CREDIT:${row.id}:${input.originalPaymentId}:${reqDigest}`,
    notes: input.reason,
    postingIntent: chargeCreditIntent(row.category, amount, recognized),
    postingSourceComponents: {
      roleDebits: { [debit]: toDbMoney(amount) },
      roleCredits: { AR: toDbMoney(amount) },
    },
  });
  if (input.customerId != null) {
    await adjustCustomerBalance(tx, input.customerId, amount.negated());
  }
  const sourceHash = fulfillmentMutationContext(
    `charge.storeCredit.${row.branchId}`,
    { clientRequestId: normalizedReqId },
    input,
    actor,
    row.branchId,
  ).sourceHash;
  await tx.insert(fulfillmentChargePayments).values({
    chargeId: row.id,
    branchId: row.branchId,
    kind: "REFUND",
    originalPaymentId: input.originalPaymentId,
    consignmentId: null,
    partyId: null,
    receiptId: null,
    amount: toDbMoney(amount),
    createdBy: actor.userId,
    clientRequestId: normalizedReqId,
    sourceHash,
  });
  const nextRefunded = money(row.refundedAmount).plus(amount);
  await tx
    .update(fulfillmentCharges)
    .set({
      refundedAmount: toDbMoney(nextRefunded),
      version: row.version + 1,
    })
    .where(eq(fulfillmentCharges.id, row.id));
  await audit(tx, actor, "storeCreditInvoiceCharge", row, {
    invoiceId: row.invoiceId,
    customerId: input.customerId,
    originalPaymentId: input.originalPaymentId,
    creditedAmount: toDbMoney(amount),
    reason: input.reason,
  });
  return { creditedAmount: toDbMoney(amount), entryId };
}

export function refundFulfillmentCharge(
  input: Transition & {
    originalPaymentId: number;
    amount: string;
    reason: string;
    reference?: string | null;
  },
  actor: Actor,
) {
  return retryOnDup(() =>
    withTx(async (tx) => {
      await assertChargeOperationTx(tx, actor, "refund");
      return refundFulfillmentChargeInTx(tx, input, actor);
    }),
  );
}

/** Refund an overcollection liability, without changing the claim or AR a second time. */
export function refundFulfillmentChargeExcess(
  input: Transition & {
    originalReceiptId: number;
    amount: string;
    reason: string;
    reference?: string | null;
    cashBucket?: "DRAWER" | "TREASURY" | null;
  },
  actor: Actor,
) {
  return retryOnDup(() =>
    withTx(async (tx) => {
      await assertChargeOperationTx(tx, actor, "refundExcess");
      const previewRow = await loadFulfillmentChargeTx(tx, input.id, actor),
        ctx = context("excessRefund", input, actor, previewRow.branchId);
      const replay = await findFulfillmentReplayTx(tx, ctx);
      if (replay) return { receiptId: replay };
      assertFulfillmentVersion(previewRow, input.expectedVersion);
      const [sourcePreview] = await tx
        .select()
        .from(receipts)
        .where(eq(receipts.id, input.originalReceiptId))
        .limit(1);
      if (
        !sourcePreview ||
        sourcePreview.branchId !== previewRow.branchId ||
        sourcePreview.partyType !== "CUSTOMER" ||
        sourcePreview.partyId !== previewRow.customerId ||
        sourcePreview.direction !== "IN" ||
        sourcePreview.status !== "COMPLETED" ||
        sourcePreview.approvalStatus !== "APPROVED"
      )
        throw fulfillmentError(
          "حدد إيصال قبض الأجور الأصلي لهذا العميل والفرع",
        );
      if (
        !["CASH", "CARD", "TRANSFER", "WALLET"].includes(
          sourcePreview.paymentMethod,
        )
      )
        throw fulfillmentError("وسيلة الأصل تحتاج مسار رد متخصص");
      const amount = positive(input.amount);
      if (input.reason.trim().length < 5)
        throw fulfillmentError(
          "الرد يتجاوز فائض القبض غير المردود أو يفتقد سبباً موثقاً",
        );
      let excessShiftId: number | null = null;
      let excessCashBucket = sourcePreview.cashBucket;
      let excessTreasuryFallback = false;
      if (sourcePreview.paymentMethod === "CASH") {
        const resolved = await resolveChargeRefundCashSourceTx(tx, {
          branchId: previewRow.branchId,
          actorUserId: actor.userId,
          amount,
          requestedBucket: input.cashBucket,
          sourceCashBucket: sourcePreview.cashBucket,
          sourceShiftId:
            sourcePreview.shiftId != null ? Number(sourcePreview.shiftId) : null,
        });
        excessCashBucket = resolved.cashBucket;
        excessShiftId = resolved.shiftId;
        excessTreasuryFallback = resolved.treasuryFallback;
      }
      if (excessTreasuryFallback) {
        assertTreasuryOutException("WORK_ORDER_CANCELLATION_COMPENSATION");
      }
      const tender: ChargeTender = {
        method: sourcePreview.paymentMethod as ChargeTender["method"],
        cashBucket: excessCashBucket,
        shiftId: excessShiftId,
        reference: input.reference,
      };
      // C-03: الترتيب القياسي للأقفال: shift/cashSource -> invoice -> fulfillmentCharge -> receipt
      const prelockedBucket = await lockTenderTx(
        tx,
        tender,
        previewRow.branchId,
        actor,
        "OUT",
        amount,
      );
      await lockChargeInvoiceIfPresentTx(
        tx,
        previewRow.invoiceId ?? sourcePreview.invoiceId ?? null,
      );
      const row = await loadFulfillmentChargeTx(tx, input.id, actor, {
        lock: true,
      });
      assertFulfillmentVersion(row, input.expectedVersion);
      const [source] = await tx
        .select()
        .from(receipts)
        .where(eq(receipts.id, input.originalReceiptId))
        .for("update")
        .limit(1);
      if (
        !source ||
        source.branchId !== row.branchId ||
        source.partyType !== "CUSTOMER" ||
        source.partyId !== row.customerId ||
        source.direction !== "IN" ||
        source.status !== "COMPLETED" ||
        source.approvalStatus !== "APPROVED"
      )
        throw fulfillmentError(
          "حدد إيصال قبض الأجور الأصلي لهذا العميل والفرع",
        );
      const allocated = await tx
        .select()
        .from(fulfillmentChargePayments)
        .where(
          and(
            eq(fulfillmentChargePayments.receiptId, source.id),
            eq(fulfillmentChargePayments.kind, "COLLECTION"),
          ),
        );
      if (!allocated.some((a) => a.chargeId === row.id))
        throw fulfillmentError("الإيصال لا يتضمن تخصيصاً لهذا الأجر");
      const prior = await tx
        .select({ amount: receipts.amount })
        .from(receipts)
        .where(
          and(
            eq(receipts.referenceNumber, `FC-EXCESS-${source.id}`),
            eq(receipts.direction, "OUT"),
            eq(receipts.status, "COMPLETED"),
          ),
        );
      const expectedCollectionKey = `FULFILLMENT_CHARGE_COLLECTION:R:${source.id}`;
      const [collectionEntry] = await tx
        .select({
          amount: accountingEntries.amount,
          dedupeKey: accountingEntries.dedupeKey,
        })
        .from(accountingEntries)
        .where(
          and(
            eq(accountingEntries.receiptId, source.id),
            eq(accountingEntries.entryType, "PAYMENT_IN"),
            eq(accountingEntries.dedupeKey, expectedCollectionKey),
          ),
        )
        .limit(1);
      if (!collectionEntry || collectionEntry.dedupeKey !== expectedCollectionKey)
        throw fulfillmentError(
          "هذا الإيصال يخص مبيعات فاتورة وليس إيصال قبض أجور منفرداً بفائض أمانة؛ لا يمكن صرف حصة البضاعة كفائض أجور",
          "CONFLICT",
        );
      const excess = money(collectionEntry.amount)
        .minus(allocated.reduce((s, a) => s.plus(money(a.amount)), zero()))
        .minus(prior.reduce((s, a) => s.plus(money(a.amount)), zero()));
      if (amount.gt(excess))
        throw fulfillmentError(
          "الرد يتجاوز فائض القبض غير المردود أو يفتقد سبباً موثقاً",
        );
      const { receiptId, bucket } = await writeReceiptTx(
        tx,
        row,
        tender,
        amount,
        actor,
        "OUT",
        `رد فائض إيصال ${source.id}: ${input.reason}`,
        false,
        null,
        { prelockedBucket },
      );
      await reserveChargeRefundConfirmationTx(tx, receiptId, tender);
      await tx
        .update(receipts)
        .set({
          partyType: "OTHER",
          partyId: null,
          referenceNumber: `FC-EXCESS-${source.id}`,
          counterpartyName: `عميل ${row.customerId}`,
          internalNote: JSON.stringify({
            originalReceiptId: source.id,
            providerRefundReference: input.reference ?? null,
          }),
        })
        .where(eq(receipts.id, receiptId));
      const cash = paymentAccountRole(tender.method, bucket, "OUT");
      const intent = createPostingIntent(
        "FULFILLMENT_CHARGE_EXCESS_REFUND",
        "PAYMENT_OUT",
        [debitLine("OTHER_LIABILITY", amount), creditLine(cash, amount)],
        {
          roleDebits: { OTHER_LIABILITY: amount },
          roleCredits: { [cash]: amount },
        },
      );
      await postEntry(tx, {
        entryType: "PAYMENT_OUT",
        branchId: row.branchId,
        customerId: row.customerId,
        receiptId,
        amount,
        createdBy: actor.userId,
        paymentMethod: tender.method,
        dedupeKey: `FULFILLMENT_CHARGE_EXCESS_REFUND:R:${receiptId}`,
        notes: `FC-EXCESS-${source.id}: ${input.reason}`,
        postingIntent: intent,
        postingSourceComponents: {
          roleDebits: { OTHER_LIABILITY: input.amount },
          roleCredits: { [cash]: input.amount },
        },
      });
      await tx
        .update(fulfillmentCharges)
        .set({ version: row.version + 1 })
        .where(eq(fulfillmentCharges.id, row.id));
      await recordFulfillmentMutationTx(tx, ctx, receiptId);
      await audit(tx, actor, "refundExcess", row, {
        originalReceiptId: source.id,
        receiptId,
        amount: input.amount,
      });
      return { receiptId };
    }),
  );
}

/** The courier's excess remains an asset until remittance, even if the shop refunds the customer first. */
export function refundFulfillmentCourierExcess(
  input: Omit<Transition, "id"> & {
    id?: number;
    fulfillmentRequestId?: number;
    originalExcessEntryId: number;
    consignmentId: number;
    amount: string;
    reason: string;
    tender: ChargeTender;
  },
  actor: Actor,
) {
  return retryOnDup(() =>
    withTx(async (tx) => {
      await assertChargeOperationTx(tx, actor, "refundCourierExcess");
      if ((input.id == null) === (input.fulfillmentRequestId == null))
        throw fulfillmentError("حدد مصدر رد واحداً: أجر أو طلب توصيل حقيقي");
      const charge =
        input.id != null
          ? await loadFulfillmentChargeTx(tx, input.id, actor, { lock: true })
          : null;
      const request =
        input.fulfillmentRequestId != null
          ? await loadFulfillmentRequestTx(
              tx,
              input.fulfillmentRequestId,
              actor,
              { lock: true },
            )
          : null;
      const source = charge ?? request;
      if (!source) throw fulfillmentError("مصدر رد الأمانة غير موجود");
      const requestId = charge?.requestId ?? request?.id;
      if (!requestId)
        throw fulfillmentError("رد الأمانة يتطلب طلب توصيل حقيقياً");
      const row = {
        id: source.id,
        branchId: source.branchId,
        customerId: source.customerId,
        payeeSupplierId: null,
        payeeName: null,
        approvedBy: charge?.approvedBy ?? null,
      };
      const ctx = context("cxRefund", input, actor, row.branchId);
      const replay = await findFulfillmentReplayTx(tx, ctx);
      if (replay) return { receiptId: replay };
      assertFulfillmentVersion(source, input.expectedVersion);
      if (input.tender.method !== "CASH" || input.reason.trim().length < 5)
        throw fulfillmentError(
          "أصل القبض الزائد بعهدة المندوب نقدي؛ الرد يحتاج مصدراً نقدياً متاحاً وسبباً موثقاً",
        );
      const [cn] = await tx
        .select()
        .from(deliveryConsignments)
        .where(eq(deliveryConsignments.id, input.consignmentId))
        .for("update")
        .limit(1);
      const [evidence] = await tx
        .select()
        .from(accountingEntries)
        .where(eq(accountingEntries.id, input.originalExcessEntryId))
        .for("update")
        .limit(1);
      if (
        !cn ||
        cn.branchId !== row.branchId ||
        cn.fulfillmentRequestId !== requestId ||
        (cn.endCustomerId != null && cn.endCustomerId !== row.customerId) ||
        !evidence ||
        evidence.entryType !== "PAYMENT_IN" ||
        evidence.branchId !== row.branchId ||
        evidence.customerId !== row.customerId ||
        !evidence.dedupeKey?.startsWith(
          `FULFILLMENT_COURIER_EXCESS:${cn.id}:`,
        ) ||
        !money(evidence.amount).gt(0) ||
        evidence.entryDate.getTime() > Date.now()
      )
        throw fulfillmentError(
          "قيد القبض الزائد الأصلي لا يطابق العميل أو الفرع أو الإرسالية أو التاريخ",
        );
      const ref = `FC-COURIER-EXCESS:${evidence.id}`;
      const previous = await tx
        .select({ amount: receipts.amount })
        .from(receipts)
        .where(
          and(
            eq(receipts.referenceNumber, ref),
            eq(receipts.direction, "OUT"),
            sql`${receipts.status} IN ('COMPLETED','REVERSED')`,
          ),
        );
      const amount = positive(input.amount),
        refunded = previous.reduce(
          (sum, p) => sum.plus(money(p.amount)),
          zero(),
        );
      if (amount.plus(refunded).gt(money(evidence.amount)))
        throw fulfillmentError("الرد يتجاوز صافي أمانة القبض الزائد الأصلية");
      // Check if delivery confirmation was undone and excess liability already reversed
      const [undoAgg] = await tx
        .select({
          netExcess: sql<string>`COALESCE(SUM(${accountingEntries.amount}), 0)`,
        })
        .from(accountingEntries)
        .where(
          or(
            sql`${accountingEntries.dedupeKey} LIKE ${`FULFILLMENT_COURIER_EXCESS:${cn.id}:%`}`,
            sql`${accountingEntries.dedupeKey} LIKE ${`FULFILLMENT_COURIER_EXCESS_UNDO:${cn.id}:%`}`,
          ),
        );
      const netAvailableExcess = money(undoAgg?.netExcess ?? "0");
      if (netAvailableExcess.lte(0)) {
        throw fulfillmentError(
          "تم التراجع عن تأكيد التسليم وعكس فائض المندوب؛ لا يمكن صرفه مرة ثانية",
        );
      }
      if (amount.plus(refunded).gt(netAvailableExcess)) {
        throw fulfillmentError(
          "الرد يتجاوز صافي أمانة القبض الزائد المتبقية بعد التراجع",
        );
      }
      const { receiptId, bucket } = await writeReceiptTx(
        tx,
        row,
        input.tender,
        amount,
        actor,
        "OUT",
        `رد أمانة قبض زائد / إرسالية ${cn.consignmentNumber} / قيد ${evidence.id}: ${input.reason}`,
        false,
      );
      await tx
        .update(receipts)
        .set({
          partyType: "OTHER",
          partyId: null,
          counterpartyName:
            request?.recipientName ??
            cn.recipientName ??
            `مستلم ${cn.consignmentNumber}`,
          referenceNumber: ref,
          internalNote: JSON.stringify({
            originalExcessEntryId: evidence.id,
            fulfillmentRequestId: requestId,
            consignmentId: cn.id,
            originalPaymentMethod: "CASH",
            reason: input.reason,
          }),
        })
        .where(eq(receipts.id, receiptId));
      const cash = paymentAccountRole("CASH", bucket, "OUT");
      await postEntry(tx, {
        entryType: "PAYMENT_OUT",
        branchId: row.branchId,
        customerId: row.customerId,
        receiptId,
        amount,
        createdBy: actor.userId,
        paymentMethod: "CASH",
        dedupeKey: `FULFILLMENT_CHARGE_EXCESS_REFUND:R:${receiptId}`,
        notes: `${ref}: ${input.reason}`,
        postingIntent: createPostingIntent(
          "FULFILLMENT_CHARGE_EXCESS_REFUND",
          "PAYMENT_OUT",
          [debitLine("OTHER_LIABILITY", amount), creditLine(cash, amount)],
          {
            roleDebits: { OTHER_LIABILITY: amount },
            roleCredits: { [cash]: amount },
          },
        ),
        postingSourceComponents: {
          roleDebits: { OTHER_LIABILITY: input.amount },
          roleCredits: { [cash]: input.amount },
        },
      });
      if (charge)
        await tx
          .update(fulfillmentCharges)
          .set({ version: charge.version + 1 })
          .where(eq(fulfillmentCharges.id, charge.id));
      else if (request)
        await tx
          .update(fulfillmentRequests)
          .set({ version: request.version + 1 })
          .where(eq(fulfillmentRequests.id, request.id));
      await recordFulfillmentMutationTx(tx, ctx, receiptId);
      await logAuditTx(
        tx,
        { userId: actor.userId, branchId: row.branchId },
        {
          action: "delivery.fulfillment.charges.refundCourierExcess",
          entityType: charge ? "fulfillmentCharge" : "fulfillmentRequest",
          entityId: source.id,
          newValue: {
            receiptId,
            originalExcessEntryId: evidence.id,
            consignmentId: cn.id,
            amount: input.amount,
            reason: input.reason,
          },
        },
      );
      return { receiptId };
    }),
  );
}

export function settleFulfillmentChargePayee(
  input: Transition & { amount: string; tender: ChargeTender },
  actor: Actor,
) {
  return retryOnDup(() =>
    withTx(async (tx) => {
      await assertChargeOperationTx(tx, actor, "settlePayee");
      if (!(await fulfillmentCostVisibleTx(tx, actor)))
        throw fulfillmentError(
          "سداد المستفيد يتطلب صلاحية عرض التكلفة والربح الحالية",
          "FORBIDDEN",
        );
      const previewRow = await loadFulfillmentChargeTx(tx, input.id, actor),
        ctx = context("payee", input, actor, previewRow.branchId);
      const replay = await findFulfillmentReplayTx(tx, ctx);
      if (replay) return { receiptId: replay };
      assertFulfillmentVersion(previewRow, input.expectedVersion);
      const isAccruedCancelledPayable = async (target: FulfillmentCharge) => {
        if (target.status !== "CANCELLED") return false;
        const performed =
          target.category === "OUTSOURCED"
            ? target.completedAt != null || !!target.legacyPostedAt
            : target.approvedAt != null;
        if (!performed) return false;
        const [accrued] = await tx
          .select({ id: accountingEntries.id })
          .from(accountingEntries)
          .where(eq(accountingEntries.dedupeKey, `FULFILLMENT_CHARGE_COST:${target.id}`))
          .limit(1);
        const [reversed] = await tx
          .select({ id: accountingEntries.id })
          .from(accountingEntries)
          .where(eq(accountingEntries.dedupeKey, `FULFILLMENT_CHARGE_COST_REV:${target.id}`))
          .limit(1);
        return Boolean(accrued && !reversed);
      };
      const previewPayableReady =
        (previewRow.category === "OUTSOURCED"
          ? previewRow.status === "COMPLETED" || !!previewRow.legacyPostedAt
          : ["APPROVED", "COMPLETED"].includes(previewRow.status)) ||
        (await isAccruedCancelledPayable(previewRow));
      const selfApproved =
        previewRow.approvedBy != null &&
        Number(previewRow.approvedBy) === Number(previewRow.createdBy);
      const approverIsActiveOwner = selfApproved
        ? Boolean(
            (
              await loadCurrentOperationalAuthorityTx(
                tx,
                Number(previewRow.approvedBy),
              ).catch((err) => {
                if (
                  err &&
                  typeof err === "object" &&
                  "code" in err &&
                  (err as { code?: string }).code === "FORBIDDEN"
                ) {
                  return null;
                }
                throw err;
              })
            )?.isOwner,
          )
        : false;
      if (
        !previewPayableReady ||
        !previewRow.approvedBy ||
        (selfApproved && !approverIsActiveOwner)
      )
        throw fulfillmentError(
          "سداد الجهة يحتاج استحقاقاً معتمداً من مسؤول مستقل عن منشئه",
        );
      const amount = positive(input.amount);
      // C-03: الترتيب القياسي للأقفال: shift/cashSource -> invoice -> fulfillmentCharge -> receipt
      const prelockedBucket = await lockTenderTx(
        tx,
        input.tender,
        previewRow.branchId,
        actor,
        "OUT",
        amount,
      );
      await lockChargeInvoiceIfPresentTx(tx, previewRow.invoiceId);
      const row = await loadFulfillmentChargeTx(tx, input.id, actor, {
        lock: true,
      });
      assertFulfillmentVersion(row, input.expectedVersion);
      const payableReady =
        (row.category === "OUTSOURCED"
          ? row.status === "COMPLETED" || !!row.legacyPostedAt
          : ["APPROVED", "COMPLETED"].includes(row.status)) ||
        (await isAccruedCancelledPayable(row));
      if (!payableReady || !row.approvedBy)
        throw fulfillmentError(
          "سداد الجهة يحتاج استحقاقاً معتمداً من مسؤول مستقل عن منشئه",
        );
      const available = money(row.externalCost)
        .minus(row.payeePaidAmount)
        .minus(row.category === "PASS_THROUGH" ? row.refundedAmount : "0");
      if (amount.gt(available))
        throw fulfillmentError("السداد يتجاوز استحقاق المستفيد غير المبرأ");
      if (
        row.category === "PASS_THROUGH" &&
        amount.gt(
          money(row.paidAmount)
            .minus(row.refundedAmount)
            .minus(row.payeePaidAmount),
        )
      )
        throw fulfillmentError("لا تسدد أمانة لم تُقبض فعلياً من العميل");
      const { receiptId, bucket } = await writeReceiptTx(
        tx,
        row,
        input.tender,
        amount,
        actor,
        "OUT",
        `سداد مستفيد أجر ${row.id}: ${row.description}`,
        false,
        null,
        { prelockedBucket },
      );
      const payable =
        row.category === "PASS_THROUGH"
          ? "OTHER_LIABILITY"
          : chargePayableRole(row);
      // The pass-through liability belongs to the charge's named payee, never to supplier trade AP.
      const intent =
        row.category === "PASS_THROUGH"
          ? chargePassThroughPayeeIntent(amount, input.tender.method, bucket)
          : chargePayeeIntent(
              amount,
              chargePayableRole(row),
              input.tender.method,
              bucket,
            );
      const cash = paymentAccountRole(input.tender.method, bucket, "OUT");
      await postEntry(tx, {
        entryType: "PAYMENT_OUT",
        branchId: row.branchId,
        receiptId,
        supplierId:
          row.category === "PASS_THROUGH" ? null : row.payeeSupplierId,
        deliveryPartyId: row.payeePartyId,
        amount,
        paymentMethod: input.tender.method,
        createdBy: actor.userId,
        dedupeKey: `FULFILLMENT_CHARGE_PAYEE:R:${receiptId}`,
        notes: row.description,
        postingIntent: intent,
        postingSourceComponents: {
          roleDebits: { [payable]: input.amount },
          roleCredits: { [cash]: input.amount },
        },
      });
      if (row.payeeSupplierId && row.category !== "PASS_THROUGH")
        await adjustSupplierBalance(tx, row.payeeSupplierId, amount.negated());
      await tx.insert(fulfillmentChargePayments).values({
        chargeId: row.id,
        branchId: row.branchId,
        kind: "PAYEE_PAYMENT",
        receiptId,
        amount: toDbMoney(amount),
        createdBy: actor.userId,
        clientRequestId: input.clientRequestId,
        sourceHash: ctx.sourceHash,
      });
      const nextPayeePaid = money(row.payeePaidAmount).plus(amount);
      const autoComplete =
        row.status === "APPROVED" &&
        ((row.category === "SHOP_EXPENSE" &&
          nextPayeePaid.eq(money(row.externalCost))) ||
          (row.category === "PASS_THROUGH" &&
            money(row.paidAmount).eq(money(row.amount)) &&
            nextPayeePaid
              .plus(row.refundedAmount)
              .eq(money(row.externalCost))));
      await tx
        .update(fulfillmentCharges)
        .set({
          payeePaidAmount: toDbMoney(nextPayeePaid),
          ...(autoComplete
            ? {
                status: "COMPLETED" as const,
                completedBy: actor.userId,
                completedAt: new Date(),
                completionEvidence:
                  row.category === "SHOP_EXPENSE"
                    ? `اكتمل سداد مصروف المكتبة للمستفيد بالإيصال #${receiptId}`
                    : `اكتمل تحصيل وسداد التحصيل بالنيابة بالإيصال #${receiptId}`,
              }
            : {}),
          version: row.version + 1,
        })
        .where(eq(fulfillmentCharges.id, row.id));
      await recordFulfillmentMutationTx(tx, ctx, receiptId);
      await audit(tx, actor, "settlePayee", row, {
        receiptId,
        amount: input.amount,
      });
      return { receiptId };
    }),
  );
}

import {
  createPostingIntent,
  debitLine,
  creditLine,
} from "../accounting/postingEngine";
import { paymentAccountRole } from "../delivery/posting";
function chargePassThroughPayeeIntent(
  amount: Decimal,
  method: string,
  bucket: "DRAWER" | "TREASURY" | null,
) {
  const cash = paymentAccountRole(method, bucket, "OUT");
  return createPostingIntent(
    "FULFILLMENT_CHARGE_PAYEE",
    "PAYMENT_OUT",
    [debitLine("OTHER_LIABILITY", amount), creditLine(cash, amount)],
    {
      roleDebits: { OTHER_LIABILITY: amount },
      roleCredits: { [cash]: amount },
    },
  );
}

export function recordFulfillmentChargeCourierCollection(
  input: CourierCollection,
  actor: Actor,
) {
  return retryOnDup(() =>
    withTx(async (tx) => {
      await assertChargeOperationTx(tx, actor, "recordCourierCollection");
      const rows = await lockAllocationsTx(
          tx,
          input.allocations,
          actor,
          input.branchId,
        ),
        ctx = context("custody", input, actor, input.branchId);
      if (await findFulfillmentReplayTx(tx, ctx))
        return { chargeId: rows[0].id, replayed: true };
      assertAllocations(rows, input.allocations);
      const [consignment] = await tx
        .select()
        .from(deliveryConsignments)
        .where(eq(deliveryConsignments.id, input.consignmentId))
        .for("update")
        .limit(1);
      if (
        !consignment ||
        consignment.branchId !== input.branchId ||
        consignment.partyId !== input.partyId ||
        ["CANCELLED", "RETURNED"].includes(consignment.status)
      )
        throw fulfillmentError(
          "إرسالية التحصيل لا تطابق جهة التوصيل أو الفرع أو الحالة",
        );
      const links = await tx
        .select({ requestId: fulfillmentRequestItems.requestId })
        .from(fulfillmentRequestItems)
        .where(eq(fulfillmentRequestItems.consignmentId, input.consignmentId));
      const linked = new Set(links.map((l) => l.requestId));
      if (consignment.fulfillmentRequestId != null)
        linked.add(consignment.fulfillmentRequestId);
      if (rows.some((r) => !r.requestId || !linked.has(r.requestId)))
        throw fulfillmentError("مطالبة الأجر ليست من طلبات هذه الإرسالية");
      const total = input.allocations.reduce(
          (s, a) => s.plus(positive(a.amount)),
          zero(),
        ),
        intent = chargeCustodyIntent(total);
      await postEntry(tx, {
        entryType: "PAYMENT_IN",
        branchId: input.branchId,
        customerId: rows[0].customerId,
        deliveryPartyId: input.partyId,
        amount: total,
        createdBy: actor.userId,
        dedupeKey: `FULFILLMENT_CHARGE_CUSTODY:${input.branchId}:${input.clientRequestId}`,
        notes: `تحصيل أجور بعهدة الناقل / إرسالية ${input.consignmentId}`,
        postingIntent: intent,
        postingSourceComponents: {
          roleDebits: { DELIVERY_FLOAT: toDbMoney(total) },
          roleCredits: { AR: toDbMoney(total) },
        },
      });
      await postEntry(tx, {
        entryType: "DELIVERY_DISPATCH",
        postingIntent: deliveryDispatchMemoIntent(),
        branchId: input.branchId,
        deliveryPartyId: input.partyId,
        amount: total,
        createdBy: actor.userId,
        dedupeKey: `DELIVERY_DISPATCH:CHARGE_CUSTODY:${input.branchId}:${input.clientRequestId}`,
        notes: `مذكرة عهدة تحصيل أجور الناقل / إرسالية ${input.consignmentId}`,
      });
      await adjustCustomerBalance(tx, rows[0].customerId!, total.negated());
      await adjustDeliveryBalance(tx, input.partyId, total);
      await appendDeliveryLedgerEntry(tx, {
        eventKey: `CN:${input.consignmentId}:CHARGE_COLLECTED:${ctx.sourceHash.slice(0, 32)}`,
        partyId: input.partyId,
        consignmentId: input.consignmentId,
        branchId: input.branchId,
        entryType: "COD_COLLECTED",
        amount: toDbMoney(total),
        actorUserId: actor.userId,
      });
      await tx
        .update(deliveryConsignments)
        .set({
          custodyRecognizedAt: consignment.custodyRecognizedAt ?? new Date(),
        })
        .where(eq(deliveryConsignments.id, input.consignmentId));
      for (const row of rows) {
        const amount = positive(
          input.allocations.find((a) => a.chargeId === row.id)!.amount,
        );
        await tx.insert(fulfillmentChargePayments).values({
          chargeId: row.id,
          branchId: row.branchId,
          kind: "COURIER_COLLECTION",
          partyId: input.partyId,
          consignmentId: input.consignmentId,
          amount: toDbMoney(amount),
          createdBy: actor.userId,
          clientRequestId: input.clientRequestId,
          sourceHash: ctx.sourceHash,
        });
        await tx
          .update(fulfillmentCharges)
          .set({
            paidAmount: toDbMoney(money(row.paidAmount).plus(amount)),
            version: row.version + 1,
          })
          .where(eq(fulfillmentCharges.id, row.id));
        await audit(tx, actor, "recordCourierCollection", row, {
          partyId: input.partyId,
          consignmentId: input.consignmentId,
          amount: toDbMoney(amount),
        });
      }
      await recordFulfillmentMutationTx(tx, ctx, rows[0].id);
      const touchedCourierInvoiceIds = Array.from(
        new Set(
          rows
            .map((r) => r.invoiceId)
            .filter((id): id is number => id != null && id > 0),
        ),
      );
      for (const invId of touchedCourierInvoiceIds) {
        await syncInvoiceSadaqahInTx(tx, invId, actor.userId);
      }
      return { chargeId: rows[0].id, replayed: false };
    }),
  );
}
export function remitFulfillmentChargeCourier(
  input: Transition & {
    originalPaymentId: number;
    amount: string;
    tender: ChargeTender;
  },
  actor: Actor,
) {
  return retryOnDup(() =>
    withTx(async (tx) => {
      await assertChargeOperationTx(tx, actor, "remitCourier");
      const previewRow = await loadFulfillmentChargeTx(tx, input.id, actor),
        ctx = context("remit", input, actor, previewRow.branchId);
      const replay = await findFulfillmentReplayTx(tx, ctx);
      if (replay) return { receiptId: replay };
      assertFulfillmentVersion(previewRow, input.expectedVersion);
      const amount = positive(input.amount);
      if (input.tender.method !== "CASH")
        throw fulfillmentError(
          "توريد المندوب يتطلب النقد الفعلي؛ التحويل يحتاج مسار إثبات مستقل",
        );
      // C-03: الترتيب القياسي للأقفال: shift/cashSource -> invoice -> fulfillmentCharge -> payment
      const prelockedBucket = await lockTenderTx(
        tx,
        input.tender,
        previewRow.branchId,
        actor,
        "IN",
        amount,
      );
      await lockChargeInvoiceIfPresentTx(tx, previewRow.invoiceId);
      const row = await loadFulfillmentChargeTx(tx, input.id, actor, {
        lock: true,
      });
      assertFulfillmentVersion(row, input.expectedVersion);
      const [original] = await tx
        .select()
        .from(fulfillmentChargePayments)
        .where(eq(fulfillmentChargePayments.id, input.originalPaymentId))
        .for("update")
        .limit(1);
      if (
        !original ||
        original.chargeId !== row.id ||
        original.kind !== "COURIER_COLLECTION" ||
        !original.partyId
      )
        throw fulfillmentError("حدد تحصيل الجهة الأصلي قبل التوريد");
      const remittances = await tx
        .select({ amount: fulfillmentChargePayments.amount })
        .from(fulfillmentChargePayments)
        .where(
          and(
            eq(fulfillmentChargePayments.chargeId, row.id),
            eq(
              fulfillmentChargePayments.consignmentId,
              original.consignmentId!,
            ),
            eq(fulfillmentChargePayments.kind, "COURIER_REMITTANCE"),
          ),
        );
      const collections = await tx
        .select({ amount: fulfillmentChargePayments.amount })
        .from(fulfillmentChargePayments)
        .where(
          and(
            eq(fulfillmentChargePayments.chargeId, row.id),
            eq(
              fulfillmentChargePayments.consignmentId,
              original.consignmentId!,
            ),
            eq(fulfillmentChargePayments.kind, "COURIER_COLLECTION"),
          ),
        );
      if (
        amount
          .plus(remittances.reduce((s, r) => s.plus(money(r.amount)), zero()))
          .gt(collections.reduce((sum, p) => sum.plus(money(p.amount)), zero()))
      )
        throw fulfillmentError("التوريد يتجاوز العهدة غير الموردة");
      const { receiptId, bucket } = await writeReceiptTx(
        tx,
        row,
        input.tender,
        amount,
        actor,
        "IN",
        `توريد عهدة أجور ${row.id} من الجهة ${original.partyId}`,
        false,
        null,
        { prelockedBucket },
      );
      // Remittance is a transfer of custody. It never creates a second customer collection.
      await tx
        .update(receipts)
        .set({
          partyType: "OTHER",
          partyId: null,
          counterpartyName: `جهة توصيل ${original.partyId}`,
        })
        .where(eq(receipts.id, receiptId));
      const intent = deliveryRemitIntent(amount, bucket!);
      await postEntry(tx, {
        entryType: "DELIVERY_REMIT",
        branchId: row.branchId,
        deliveryPartyId: original.partyId,
        receiptId,
        amount,
        createdBy: actor.userId,
        dedupeKey: `FULFILLMENT_CHARGE_REMIT:R:${receiptId}`,
        notes: `توريد تخصيص أجر ${original.id}`,
        postingIntent: intent,
        postingSourceComponents: {
          roleDebits: {
            [bucket === "TREASURY" ? "TREASURY_CASH" : "CASH"]: input.amount,
          },
          roleCredits: { DELIVERY_FLOAT: input.amount },
        },
      });
      await adjustDeliveryBalance(tx, original.partyId, amount.negated());
      if (original.consignmentId != null) {
        const [cn] = await tx
          .select()
          .from(deliveryConsignments)
          .where(eq(deliveryConsignments.id, original.consignmentId))
          .for("update")
          .limit(1);
        if (
          !cn ||
          cn.branchId !== row.branchId ||
          cn.partyId !== original.partyId
        )
          throw fulfillmentError("مصدر عهدة الأجر لا يطابق جهة التوريد");
        const newCollected = money(cn.collectedAmount).plus(amount);
        const shortfallAssigned = await shortfallAssignedForConsignmentTx(
          tx,
          cn.id,
        );
        const financiallySettled = newCollected
          .plus(cn.counterSettledAmount ?? "0")
          .plus(shortfallAssigned)
          .gte(money(cn.codAmount));
        const nextStatus =
          financiallySettled && cn.parcelStatus === "DELIVERED"
            ? "DELIVERED"
            : "PARTIAL";
        assertConsignmentStatusTransition(cn.status, nextStatus);
        await tx
          .update(deliveryConsignments)
          .set({
            collectedAmount: toDbMoney(newCollected),
            status: nextStatus,
            moneyStatus: financiallySettled ? "SETTLED" : "PARTIAL",
            settledAt: financiallySettled ? (cn.settledAt ?? new Date()) : null,
          })
          .where(eq(deliveryConsignments.id, cn.id));
        await appendDeliveryLedgerEntry(tx, {
          eventKey: `CN:${cn.id}:CHARGE_REMITTED:${receiptId}`,
          partyId: cn.partyId,
          consignmentId: cn.id,
          branchId: cn.branchId,
          entryType: "COD_REMITTED",
          amount: toDbMoney(amount),
          actorUserId: actor.userId,
        });
      }
      await tx.insert(fulfillmentChargePayments).values({
        chargeId: row.id,
        branchId: row.branchId,
        kind: "COURIER_REMITTANCE",
        originalPaymentId: original.id,
        partyId: original.partyId,
        consignmentId: original.consignmentId,
        receiptId,
        amount: toDbMoney(amount),
        createdBy: actor.userId,
        clientRequestId: input.clientRequestId,
        sourceHash: ctx.sourceHash,
      });
      await tx
        .update(fulfillmentCharges)
        .set({ version: row.version + 1 })
        .where(eq(fulfillmentCharges.id, row.id));
      await recordFulfillmentMutationTx(tx, ctx, receiptId);
      await audit(tx, actor, "remitCourier", row, {
        receiptId,
        originalPaymentId: original.id,
        amount: input.amount,
      });
      if (row.invoiceId != null) {
        await syncInvoiceSadaqahInTx(tx, Number(row.invoiceId), actor.userId);
      }
      return { receiptId };
    }),
  );
}
