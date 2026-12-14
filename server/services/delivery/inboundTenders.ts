import Decimal from "decimal.js";
import { TRPCError } from "@trpc/server";
import { eq } from "drizzle-orm";
import { appErrorMessage } from "@shared/errors";
import { externalPaymentAttempts, receipts } from "../../../drizzle/schema";
import type { Tx } from "../../db";
import { extractInsertId } from "../../lib/insertId";
import { lockMaterializedCashReceiptSourceForWrite } from "../cash/cashAvailability";
import { money, round2, toDbMoney } from "../money";
import {
  consumeExternalReceiptAllocationsTx,
  lockConfirmedExternalPaymentAttempt,
  type ExternalPaymentBindingInput,
  type PosExternalPaymentChannel,
} from "../posExternalPayment";
import type { DeliveryTxActor } from "./types";

export interface InboundDeliveryTenderLegInput {
  amount: string;
  method: "CASH" | "CARD";
  reference?: string | null;
  externalPaymentAttemptId?: number | null;
  externalPaymentDeviceId?: string | null;
}

export interface InboundDeliveryTenderFields {
  paymentMethod?: "CASH" | "CARD" | null;
  reference?: string | null;
  externalPaymentAttemptId?: number | null;
  externalPaymentDeviceId?: string | null;
  payments?: InboundDeliveryTenderLegInput[] | null;
}

export interface NormalizedInboundDeliveryTenderPlan {
  cashTotal: Decimal;
  cardTotal: Decimal;
  grandTotal: Decimal;
  effectiveMethod: "CASH" | "CARD" | "MIXED";
  cardLegs: Array<{
    amount: Decimal;
    reference: string | null;
    externalPaymentAttemptId: number | null;
    externalPaymentDeviceId: string | null;
  }>;
}

export interface LockedCardAttemptBinding {
  binding: ExternalPaymentBindingInput;
  amount: Decimal;
  reference: string;
}

const ALLOWED_EXTERNAL_CHANNELS: readonly PosExternalPaymentChannel[] = [
  "SALES_COLLECTION",
  "PRINT_POS",
  "POS",
];

export function normalizeInboundDeliveryTenders(
  defaultTotal: Decimal,
  fields: InboundDeliveryTenderFields,
): NormalizedInboundDeliveryTenderPlan {
  const expected = round2(defaultTotal);
  if (fields.payments && fields.payments.length > 0) {
    let cashTotal = money(0);
    let cardTotal = money(0);
    const cardLegs: NormalizedInboundDeliveryTenderPlan["cardLegs"] = [];
    for (const rawLeg of fields.payments) {
      if (rawLeg.method !== "CASH" && rawLeg.method !== "CARD") {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: appErrorMessage({
            what: "تعذر قبول وسيلة الدفع",
            why: "وسائل القبض المعتمدة تشغيلياً هي النقدي والبطاقة فقط",
            doThis: "اختر «نقدي» أو «بطاقة» أو تقسيم المبلغ بينهما ثم أعد التأكيد",
          }),
        });
      }
      const amt = round2(money(rawLeg.amount));
      if (amt.lt(0)) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: appErrorMessage({
            what: "تعذر قبول شطر دفع سالب",
            why: `قيمة أحد أشطر الدفع سالبة (${amt.toFixed(2)})`,
            doThis: "أدخل مبالغ موجبة لكل شطر في تقسيم الدفع",
          }),
        });
      }
      if (amt.isZero()) continue;
      if (rawLeg.method === "CASH") {
        cashTotal = round2(cashTotal.plus(amt));
      } else {
        cardTotal = round2(cardTotal.plus(amt));
        cardLegs.push({
          amount: amt,
          reference: rawLeg.reference?.trim() || null,
          externalPaymentAttemptId: rawLeg.externalPaymentAttemptId ?? null,
          externalPaymentDeviceId:
            rawLeg.externalPaymentDeviceId?.trim() || null,
        });
      }
    }
    const grandTotal = round2(cashTotal.plus(cardTotal));
    if (
      expected.gt(0) &&
      !grandTotal.eq(expected) &&
      !cashTotal.eq(expected)
    ) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "مجموع تقسيم الدفع لا يطابق المبلغ المستلم",
          why: `مجموع أشطر الدفع (${grandTotal.toFixed(2)} د.ع) لا يطابق المبلغ المحدد (${expected.toFixed(2)} د.ع)`,
          doThis: "اضبط مبالغ النقدي والبطاقة ليتساوى مجموعهما مع صافي المبلغ المستلم",
        }),
      });
    }
    const effectiveMethod: "CASH" | "CARD" | "MIXED" =
      cashTotal.gt(0) && cardTotal.gt(0)
        ? "MIXED"
        : cardTotal.gt(0)
          ? "CARD"
          : "CASH";
    return { cashTotal, cardTotal, grandTotal, effectiveMethod, cardLegs };
  }

  const singleMethod = fields.paymentMethod ?? "CASH";
  if (singleMethod !== "CASH" && singleMethod !== "CARD") {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "تعذر قبول وسيلة الدفع",
        why: "وسائل القبض المعتمدة تشغيلياً هي النقدي والبطاقة فقط",
        doThis: "اختر «نقدي» أو «بطاقة» ثم أعد المحاولة",
      }),
    });
  }
  if (singleMethod === "CARD") {
    return {
      cashTotal: money(0),
      cardTotal: expected,
      grandTotal: expected,
      effectiveMethod: "CARD",
      cardLegs: expected.gt(0)
        ? [
            {
              amount: expected,
              reference: fields.reference?.trim() || null,
              externalPaymentAttemptId:
                fields.externalPaymentAttemptId ?? null,
              externalPaymentDeviceId:
                fields.externalPaymentDeviceId?.trim() || null,
            },
          ]
        : [],
    };
  }
  return {
    cashTotal: expected,
    cardTotal: money(0),
    grandTotal: expected,
    effectiveMethod: "CASH",
    cardLegs: [],
  };
}

export async function lockInboundCardAttemptsTx(
  tx: Tx,
  branchId: number,
  cardLegs: NormalizedInboundDeliveryTenderPlan["cardLegs"],
  actor: DeliveryTxActor,
): Promise<LockedCardAttemptBinding[]> {
  if (!cardLegs.length) return [];
  const sorted = [...cardLegs].sort(
    (a, b) =>
      Number(a.externalPaymentAttemptId ?? 0) -
      Number(b.externalPaymentAttemptId ?? 0),
  );
  const locked: LockedCardAttemptBinding[] = [];
  for (const leg of sorted) {
    let channel: PosExternalPaymentChannel = "SALES_COLLECTION";
    if (leg.externalPaymentAttemptId != null) {
      const [row] = await tx
        .select({ channel: externalPaymentAttempts.channel })
        .from(externalPaymentAttempts)
        .where(eq(externalPaymentAttempts.id, leg.externalPaymentAttemptId))
        .limit(1);
      if (
        row?.channel &&
        (ALLOWED_EXTERNAL_CHANNELS as readonly string[]).includes(row.channel)
      ) {
        channel = row.channel as PosExternalPaymentChannel;
      }
    }
    const binding: ExternalPaymentBindingInput = {
      branchId,
      channel,
      method: "CARD",
      amount: toDbMoney(leg.amount),
      attemptId: leg.externalPaymentAttemptId,
      deviceId: leg.externalPaymentDeviceId,
    };
    const attempt = await lockConfirmedExternalPaymentAttempt(
      tx,
      binding,
      {
        userId: actor.userId,
        branchId: actor.branchId ?? branchId,
        role: actor.role,
      },
    );
    locked.push({
      binding,
      amount: leg.amount,
      reference:
        attempt.externalReference?.trim() || leg.reference || `ATT-${attempt.id}`,
    });
  }
  return locked;
}

export async function insertAndConsumeCardReceiptsTx(
  tx: Tx,
  params: {
    branchId: number;
    shiftId: number | null;
    referenceNumber: string;
    description: string;
    lockedCardAttempts: LockedCardAttemptBinding[];
    actor: DeliveryTxActor;
    partyType?: "OTHER" | "CUSTOMER";
    partyId?: number | null;
    deliveryCollection?:
      | { kind: "REMITTANCE"; partyId: number; remittanceId: number }
      | { kind: "BALANCE_SETTLE"; partyId: number };
  },
): Promise<number[]> {
  const receiptIds: number[] = [];
  for (const item of params.lockedCardAttempts) {
    await lockMaterializedCashReceiptSourceForWrite(tx, {
      branchId: params.branchId,
      shiftId: params.shiftId,
      cashBucket: null,
      paymentMethod: "CARD",
      status: "COMPLETED",
      approvalStatus: "APPROVED",
    });
    const res = await tx.insert(receipts).values({
      branchId: params.branchId,
      shiftId: params.shiftId,
      direction: "IN",
      amount: toDbMoney(item.amount),
      paymentMethod: "CARD",
      cashBucket: null,
      status: "COMPLETED",
      approvalStatus: "APPROVED",
      referenceNumber: params.referenceNumber,
      partyType: params.partyType ?? "OTHER",
      ...(params.partyId != null ? { partyId: params.partyId } : {}),
      description: `${params.description} (بطاقة #${item.reference})`,
      internalNote: JSON.stringify({
        externalPaymentReference: item.reference,
        externalPaymentAttemptId: item.binding.attemptId,
        ...(params.deliveryCollection
          ? { deliveryCollection: params.deliveryCollection }
          : {}),
      }),
      createdBy: params.actor.userId,
    });
    const receiptId = extractInsertId(res);
    receiptIds.push(receiptId);
    await consumeExternalReceiptAllocationsTx(
      tx,
      item.binding,
      [receiptId],
      {
        userId: params.actor.userId,
        branchId: params.actor.branchId ?? params.branchId,
        role: params.actor.role,
      },
    );
  }
  return receiptIds;
}
