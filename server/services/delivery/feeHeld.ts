import { TRPCError } from "@trpc/server";
import { appErrorMessage } from "@shared/errors";
import type Decimal from "decimal.js";
import { and, eq, inArray, like, or } from "drizzle-orm";
import { accountingEntries, receipts, workOrders } from "../../../drizzle/schema";
import type { Tx } from "../../db";
import { extractInsertId } from "../../lib/insertId";
import { deliveryFeeHeldReceiptIntent, paymentAccountRole } from "./posting";
import { assertPosPaymentMethodEnabled } from "../posPaymentPolicy";
import { lockMaterializedCashReceiptSourceForWrite } from "../cash/cashAvailability";
import {
  bindExternalPaymentAttempt,
  lockConfirmedExternalPaymentAttempt,
  type LockedExternalPaymentAttempt,
  type PosExternalPaymentChannel,
} from "../posExternalPayment";
import { shiftIdForCashTx, type ShiftType } from "../shiftService";
import { postEntry } from "../ledgerService";
import { money, round2 } from "../money";
import type { Actor } from "../tx";

/** Call after source row locks. Include original WO fees after invoice linkage. */
export async function assertNoPendingHeldFeeRefundTx(
  tx: Tx,
  source: { invoiceId?: number; workOrderId?: number },
) {
  const linked =
    source.invoiceId == null
      ? []
      : await tx
          .select({ id: workOrders.id })
          .from(workOrders)
          .where(eq(workOrders.invoiceId, source.invoiceId))
          .for("share");
  const woIds = Array.from(
    new Set([
      ...(source.workOrderId == null ? [] : [source.workOrderId]),
      ...linked.map((r) => Number(r.id)),
    ]),
  );
  const refs = [
    ...(source.invoiceId == null ? [] : [`DLV-FEE-INV-${source.invoiceId}`]),
    ...woIds.map((id) => `DLV-FEE-WO-${id}`),
  ];
  const sourcePredicates = [
    ...(source.invoiceId == null ? [] : [eq(receipts.invoiceId, source.invoiceId)]),
    ...(woIds.length ? [inArray(receipts.workOrderId, woIds)] : []),
  ];
  const matchClauses = [
    ...(refs.length && sourcePredicates.length
      ? [and(inArray(receipts.referenceNumber, refs), or(...sourcePredicates))]
      : []),
    ...(source.invoiceId == null
      ? []
      : [
          and(
            eq(receipts.invoiceId, source.invoiceId),
            or(
              like(receipts.referenceNumber, "DLV-FEE-INV-%"),
              like(receipts.referenceNumber, "DLV-FEE-WO-%"),
            ),
          ),
        ]),
  ];
  if (!matchClauses.length) return;
  const pending = await tx
    .select({ id: receipts.id })
    .from(receipts)
    .where(
      and(
        eq(receipts.direction, "OUT"),
        eq(receipts.status, "PENDING"),
        eq(receipts.approvalStatus, "PENDING_APPROVAL"),
        or(...matchClauses),
      ),
    )
    .for("update")
    .limit(1);
  if (pending.length)
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: appErrorMessage({
        what: "تعذّر إسناد مصدر له رد أجرة معلق",
        why: "أمانة الأجرة محجوزة لرد خارجي ولم يثبت تنفيذ الاسترداد بعد",
        doThis:
          "أكمل الاسترداد في تبويب رد المقبوضات وثبّت مرجع المزوّد أولاً، ثم أعد التجميع على الأمانة الباقية",
      }),
    });
}

/** ما يحتاجه الحارس من حمولة التوصيل — لا يعتمد على نوع الراوتر. */
export interface DeliveryFeeHeldCounterpart {
  fee?: string | null;
  feeCollection?: "COURIER" | "COUNTER" | "SHOP" | null;
}

/**
 * الأمانةُ لا تُقبَل إلّا مع توصيلٍ طريقتُه COUNTER وبمبلغٍ يساوي الأجرة بالضبط.
 *
 * مع COURIER يقبض المندوب أجرته من الزبون ثانيةً فتصير الأمانةُ قبضاً مزدوجاً لا مسارَ لتبرئته؛
 * ومبلغٌ يخالف الأجرة يترك فرقاً في الدرج بلا مسار ردّ (حارس المساواة في `dispatchInvoiceInTx`
 * يرفضه لاحقاً بأيّ حال — لكنّ الرفض هنا يسبق أيّ كتابة). **بلا توصيلٍ في نفس البيع** تبقى
 * الأمانة مشروعةً: الإسناد المؤجَّل من طابور الإرساليات يفرض المساواة لحظة الإسناد.
 */
export function assertDeliveryFeeHeldConsistent(
  feeHeld: Decimal,
  delivery: DeliveryFeeHeldCounterpart | null | undefined,
): void {
  if (!feeHeld.gt(0) || delivery == null) return;
  if ((delivery.feeCollection ?? "COURIER") !== "COUNTER") {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "أمانة الأجرة لا تناسب طريقة التوصيل",
        why: `أرسلت مبلغ أمانة أجرة (${feeHeld.toFixed(2)}) مع توصيل أجرته على المندوب من الزبون — المندوب سيقبضها من الزبون فيصير قبضاً مزدوجاً وأمانتك تعلق بلا تبرئة`,
        doThis:
          "غيّر «التحصيل» إلى «مقبوضة في الاستقبال الآن»، أو احذف مبلغ الأمانة",
      }),
    });
  }
  const feeD = round2(money(delivery.fee ?? "0"));
  if (!feeHeld.eq(feeD)) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "قيمة الأمانة يجب أن تساوي أجرة التوصيل",
        why: `الأمانة المقبوضة ${feeHeld.toFixed(2)} لا تساوي أجرة التوصيل ${feeD.toFixed(2)} — الفرق سيترك مالاً بلا مسار ردٍّ عند التوريد`,
        doThis: `اضبط الأمانة على ${feeD.toFixed(2)} بالضبط، أو عدّل أجرة التوصيل لتطابقها`,
      }),
    });
  }
}

export const RECEPTION_FEE_ALLOCATION = Symbol("RECEPTION_FEE_ALLOCATION");

/** Omission preserves legacy CASH; combined index allocates one provider payment once. */
export interface DeliveryFeeTender {
  method: "CASH" | "CARD" | "TRANSFER" | "WALLET";
  shiftId?: number | null;
  reference?: string | null;
  externalPaymentAttemptId?: number | null;
  externalPaymentDeviceId?: string | null;
  combinedWithPaymentIndex?: number | null;
  channel?: PosExternalPaymentChannel | null;
}

export interface PrelockedDeliveryFeeTender {
  method: "CASH" | "CARD" | "TRANSFER" | "WALLET";
  shiftId: number | null;
  cashBucket: "DRAWER" | "TREASURY" | null;
  attempt: LockedExternalPaymentAttempt | null;
}

export interface PrelockDeliveryFeeTenderInput {
  branchId: number;
  amount: Decimal;
  tender: DeliveryFeeTender;
  actor: Actor & { role?: string };
  defaultChannel?: PosExternalPaymentChannel;
  preferredShiftType?: ShiftType;
  requireDrawer?: boolean;
}

/**
 * Acquires the tender lock (open shift/cash day for CASH, or confirmed external attempt for CARD)
 * BEFORE locking workOrders/invoices/consignments so all multi-table writes obey canonical lock order.
 */
export async function prelockDeliveryFeeTenderTx(
  tx: Tx,
  input: PrelockDeliveryFeeTenderInput,
): Promise<PrelockedDeliveryFeeTender> {
  const amount = round2(input.amount);
  if (!amount.gt(0)) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "تعذّر قبض أجرة التوصيل",
        why: `المبلغ المُرسَل (${amount.toFixed(2)}) يجب أن يكون أكبر من صفر`,
        doThis: "أدخِل أجرة توصيل موجبة أو غيّر سياسة التحصيل إلى على المندوب أو على المكتبة",
      }),
    });
  }
  const method = input.tender.method;
  assertPosPaymentMethodEnabled(method);
  if (method === "CASH") {
    if (input.tender.externalPaymentAttemptId != null) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعذّر قبض الأجرة نقداً",
          why: "الطلب النقدي يحمل إثبات دفع خارجي",
          doThis: "اختر الوسيلة الفعلية للقبض أو احذف إثبات الدفع الخارجي",
        }),
      });
    }
    const cashRoute = await shiftIdForCashTx(
      tx,
      input.actor,
      input.branchId,
      "قبض أمانة أجرة توصيل",
      input.preferredShiftType ?? "RETAIL",
      input.tender.shiftId ?? null,
    );
    if (input.requireDrawer && (cashRoute.cashBucket !== "DRAWER" || cashRoute.shiftId == null)) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "تعذّر قبض أجرة التوصيل نقداً",
          why: "يَلزم وجود وردية مفتوحة لاستلام أمانة الأجرة نقداً في درج الكاشير",
          doThis: "افتح وردية في هذا الفرع أولاً أو اختر الدفع بالبطاقة",
        }),
      });
    }
    await lockMaterializedCashReceiptSourceForWrite(tx, {
      branchId: input.branchId,
      shiftId: cashRoute.shiftId,
      cashBucket: cashRoute.cashBucket,
      paymentMethod: "CASH",
      status: "COMPLETED",
      approvalStatus: "APPROVED",
    });
    return {
      method: "CASH",
      shiftId: cashRoute.shiftId,
      cashBucket: cashRoute.cashBucket,
      attempt: null,
    };
  }
  const attempt = await lockConfirmedExternalPaymentAttempt(
    tx,
    {
      branchId: input.branchId,
      channel: input.tender.channel ?? input.defaultChannel ?? "SALES_COLLECTION",
      method,
      amount: amount.toFixed(2),
      attemptId: input.tender.externalPaymentAttemptId,
      deviceId: input.tender.externalPaymentDeviceId,
    },
    input.actor,
  );
  return {
    method,
    shiftId: null,
    cashBucket: null,
    attempt,
  };
}

export interface RecordDeliveryFeeHeldInput {
  branchId: number;
  shiftId: number | null;
  invoiceId?: number | null;
  workOrderId?: number | null;
  tender?: DeliveryFeeTender | null;
  prelockedTender?: PrelockedDeliveryFeeTender | null;
  amount: Decimal;
  actorUserId: number;
  actorRole?: string;
  preferredShiftType?: ShiftType;
  dedupeKey?: string | null;
  bindExternalAttempt?: boolean;
  /** وصفُ الإيصال — يُسمّي القناة (استقبال/كاشير) كي يُقرأ في تسوية الدرج. */
  description: string;
}

export interface RecordDeliveryFeeHeldResult {
  receiptId: number;
  shiftId: number | null;
  cashBucket: "DRAWER" | "TREASURY" | null;
  paymentMethod: "CASH" | "CARD" | "TRANSFER" | "WALLET";
}

/**
 * يكتب إيصال الأمانة وقيدها داخل معاملة المستدعي. `amount` موجبٌ حتماً (المستدعي يتحقّق).
 *
 * **الكاتبُ يحرس نفسه** (م١ PR-3، أمسكه `cashDayClosedWriteGate`/`cashNonnegativeCore`): الإيصالُ
 * نقدُ درجٍ ماديّ ⇒ بوّابةُ المصدر/اليوم (`lockMaterializedCashReceiptSourceForWrite`) تُقتنى هنا
 * قبل الـINSERT لا في المستدعي وحده — فمن يستدعيه من قناةٍ أخرى (استقبال/استيراد) لا يفلت من
 * قفل الوردية ولا من رفض اليوم المُغلَق. المستدعي القائم (`sale/create.ts`) يقفل الصفَّ نفسه قبلها؛
 * إعادةُ القفل داخل المعاملة نفسها لا تحجب ولا تُغيّر الترتيب (source → day → receipt).
 */
export async function recordDeliveryFeeHeldInTx(
  tx: Tx,
  input: RecordDeliveryFeeHeldInput,
): Promise<RecordDeliveryFeeHeldResult> {
  const amount = round2(input.amount);
  const prelocked = input.prelockedTender ?? null;
  const method = prelocked?.method ?? input.tender?.method ?? "CASH";
  assertPosPaymentMethodEnabled(method);
  if (
    (input.invoiceId == null) === (input.workOrderId == null) ||
    !amount.gt(0)
  ) {
    throw new Error(
      "Held delivery fee requires one source and a positive amount",
    );
  }

  let resolvedShiftId: number | null = input.shiftId ?? null;
  let cashBucket: "DRAWER" | "TREASURY" | null = null;
  let lockedAttempt: LockedExternalPaymentAttempt | null = prelocked?.attempt ?? null;
  let reference = input.tender?.reference?.trim();

  if (method === "CASH") {
    if (input.tender?.externalPaymentAttemptId != null) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعذّر قبض الأجرة نقداً",
          why: "الطلب النقدي يحمل إثبات دفع خارجي",
          doThis: "اختر الوسيلة الفعلية للقبض أو احذف إثبات الدفع الخارجي",
        }),
      });
    }
    if (prelocked) {
      resolvedShiftId = prelocked.shiftId;
      cashBucket = prelocked.cashBucket ?? "DRAWER";
    } else if (input.shiftId != null && input.tender?.shiftId == null) {
      resolvedShiftId = input.shiftId;
      cashBucket = "DRAWER";
      await lockMaterializedCashReceiptSourceForWrite(tx, {
        branchId: input.branchId,
        shiftId: resolvedShiftId,
        cashBucket: "DRAWER",
        paymentMethod: "CASH",
        status: "COMPLETED",
        approvalStatus: "APPROVED",
      });
    } else {
      const cashRoute = await shiftIdForCashTx(
        tx,
        {
          userId: input.actorUserId,
          branchId: input.branchId,
          role: input.actorRole,
        },
        input.branchId,
        "قبض أمانة أجرة توصيل",
        input.preferredShiftType ?? "RETAIL",
        input.tender?.shiftId ?? input.shiftId ?? null,
      );
      resolvedShiftId = cashRoute.shiftId;
      cashBucket = cashRoute.cashBucket;
      await lockMaterializedCashReceiptSourceForWrite(tx, {
        branchId: input.branchId,
        shiftId: resolvedShiftId,
        cashBucket,
        paymentMethod: "CASH",
        status: "COMPLETED",
        approvalStatus: "APPROVED",
      });
    }
  } else {
    cashBucket = null;
    if (!lockedAttempt && input.bindExternalAttempt === true) {
      lockedAttempt = await lockConfirmedExternalPaymentAttempt(
        tx,
        {
          branchId: input.branchId,
          channel: input.tender?.channel ?? "SALES_COLLECTION",
          method,
          amount: amount.toFixed(2),
          attemptId: input.tender?.externalPaymentAttemptId,
          deviceId: input.tender?.externalPaymentDeviceId,
        },
        {
          userId: input.actorUserId,
          branchId: input.branchId,
          role: input.actorRole,
        },
      );
    }
    if (lockedAttempt) {
      reference = lockedAttempt.externalReference;
      resolvedShiftId = null;
    } else if (!reference) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعذّر قبض أجرة التوصيل",
          why: "مرجع القبض غير النقدي للأجرة غير مثبت",
          doThis:
            "أكّد نجاح الدفع لدى المزوّد ثم أعد الحفظ دون تمرير البطاقة مرة ثانية",
        }),
      });
    }
  }

  const attemptIdForNote =
    lockedAttempt != null
      ? Number(lockedAttempt.id)
      : (input.tender?.externalPaymentAttemptId ?? null);

  const feeRes = await tx.insert(receipts).values({
    branchId: input.branchId,
    shiftId: resolvedShiftId,
    invoiceId: input.invoiceId ?? null,
    workOrderId: input.workOrderId ?? null,
    direction: "IN",
    amount: amount.toFixed(2),
    paymentMethod: method,
    cashBucket,
    status: "COMPLETED",
    approvalStatus: "APPROVED",
    partyType: "OTHER",
    referenceNumber:
      input.invoiceId != null
        ? `DLV-FEE-INV-${input.invoiceId}`
        : `DLV-FEE-WO-${input.workOrderId}`,
    internalNote: reference
      ? JSON.stringify({
          externalPaymentReference: reference,
          externalPaymentAttemptId: attemptIdForNote,
        })
      : null,
    description: input.description,
    createdBy: input.actorUserId,
  });
  const receiptId = extractInsertId(feeRes);

  if (lockedAttempt != null && input.bindExternalAttempt !== false) {
    await bindExternalPaymentAttempt(
      tx,
      Number(lockedAttempt.id),
      input.invoiceId ?? null,
      receiptId,
    );
  }

  const baseDedupeKey =
    input.invoiceId != null
      ? `DELIVERY_FEE_HELD:INV:${input.invoiceId}`
      : `DELIVERY_FEE_HELD:WO:${input.workOrderId}`;
  let resolvedDedupeKey = input.dedupeKey?.trim() || "";
  if (!resolvedDedupeKey) {
    const [existingEntry] = await tx
      .select({ id: accountingEntries.id })
      .from(accountingEntries)
      .where(eq(accountingEntries.dedupeKey, baseDedupeKey))
      .limit(1);
    resolvedDedupeKey = existingEntry
      ? `${baseDedupeKey}:R:${receiptId}`
      : baseDedupeKey;
  }

  const intent = deliveryFeeHeldReceiptIntent(amount, method, cashBucket);
  const receivedTo = paymentAccountRole(method, cashBucket, "IN");
  await postEntry(tx, {
    entryType: "DELIVERY_FEE_HELD",
    dedupeKey: resolvedDedupeKey,
    branchId: input.branchId,
    invoiceId: input.invoiceId,
    receiptId,
    amount,
    notes: "أمانة أجرة توصيل — مقبوضة مع البيع",
    postingSourceComponents: {
      roleDebits: { [receivedTo]: amount },
      roleCredits: { COURIER_PAYABLE: amount },
    },
    postingIntent: intent,
  });
  return {
    receiptId,
    shiftId: resolvedShiftId,
    cashBucket,
    paymentMethod: method,
  };
}
