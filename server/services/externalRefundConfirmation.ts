import { TRPCError } from "@trpc/server";
import { and, eq, ne } from "drizzle-orm";
import { isDupEntry } from "@shared/errorMap.ar";
import { appErrorMessage } from "@shared/errors";
import { externalPaymentAttempts, receipts } from "../../drizzle/schema";
import type { Tx } from "../db";
import {
  checkIdempotency,
  idempotencyHash,
  recordIdempotencyKey,
} from "./idempotency";

/** One provider success reference funds one actual refund, across source workflows. */
export async function reserveExternalRefundConfirmationTx(
  tx: Tx,
  input: { receiptId: number; method: string; reference: string },
) {
  const reference = input.reference.trim();
  const key = reference.toUpperCase();
  const incomingConflict = () =>
    new TRPCError({
      code: "CONFLICT",
      message: appErrorMessage({
        what: "لا يمكن استخدام مرجع القبض الأصلي كمرجع استرداد",
        why: "رقم المرجع المدخل يطابق عملية قبض واردة مسجلة سابقاً ولا يثبت تنفيذ استرداد جديد",
        doThis: "نفذ الاسترداد على جهاز الدفع أو المصرف وأدخل رقم عملية الاسترداد الجديدة فقط",
      }),
    });
  const [incomingAttempt] = await tx
    .select({
      id: externalPaymentAttempts.id,
      normalizedReference: externalPaymentAttempts.normalizedReference,
    })
    .from(externalPaymentAttempts)
    .where(eq(externalPaymentAttempts.normalizedReference, key))
    .limit(1);
  if (
    incomingAttempt &&
    String(incomingAttempt.normalizedReference ?? "").trim().toUpperCase() === key
  ) {
    throw incomingConflict();
  }
  const [incomingReceipt] = await tx
    .select({
      id: receipts.id,
      direction: receipts.direction,
      status: receipts.status,
      refNorm: receipts.refNorm,
      referenceNumber: receipts.referenceNumber,
    })
    .from(receipts)
    .where(
      and(
        eq(receipts.direction, "IN"),
        eq(receipts.refNorm, key),
        ne(receipts.status, "REVERSED"),
      ),
    )
    .limit(1);
  if (
    incomingReceipt &&
    incomingReceipt.direction === "IN" &&
    incomingReceipt.status !== "REVERSED" &&
    String(incomingReceipt.refNorm ?? incomingReceipt.referenceNumber ?? "")
      .trim()
      .toUpperCase() === key
  ) {
    throw incomingConflict();
  }
  const conflict = () =>
    new TRPCError({
      code: "CONFLICT",
      message: appErrorMessage({
        what: "تعذّر إثبات تنفيذ الاسترداد الخارجي",
        why: "مرجع نجاح المزوّد مستخدم لطلب رد آخر؛ لا يسند استرداد واحد إيصالين",
        doThis:
          "راجع قسيمة المزوّد وأدخل رقم عملية استرداد مستقلة لهذا الطلب فقط",
      }),
    });
  for (const operation of [
    `workOrder.refund.confirmation.${input.method}`,
    `delivery.providerRefund.${input.method}`,
  ]) {
    for (const legacyKey of Array.from(new Set([reference, key]))) {
      const previous = await checkIdempotency(tx, operation, legacyKey);
      if (previous != null && previous !== input.receiptId) throw conflict();
    }
  }
  const operation = `external.refund.confirmation.${input.method}`;
  const fingerprint = idempotencyHash({
    receiptId: input.receiptId,
    method: input.method,
    reference: key,
  });
  const existing = await checkIdempotency(tx, operation, key, fingerprint);
  if (existing != null) {
    if (existing !== input.receiptId) throw conflict();
    return;
  }
  try {
    await recordIdempotencyKey(
      tx,
      operation,
      key,
      input.receiptId,
      fingerprint,
    );
  } catch (error) {
    if (isDupEntry(error)) throw conflict();
    throw error;
  }
}
