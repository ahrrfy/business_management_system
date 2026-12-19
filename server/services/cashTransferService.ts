// خدمة التحويل النقدي بين الفروع (treasury-stage2).
// تدفّق ثنائي: send (IN_TRANSIT) ⇒ receive (RECEIVED) ⇒ مكتمل. الإلغاء ممكن قبل الاستلام فقط.
// الأمان: قفل ثنائي على cashTransfers بـ.for("update") + IDOR (الـreceiver في toBranchId).

import { TRPCError } from "@trpc/server";
import { assertOperationAuthorityTx } from "./authorization/operationAuthority";
import { loadCurrentOperationalAuthorityTx } from "./authorization/currentOperationalAuthority";
import { isPaymentVoucherWithinCap } from "@shared/atomicPermissions";
import { appErrorMessage } from "@shared/errors";
import { notifyApprovalPendingByReceipt } from "./approvalEventNotifier";
import { and, desc, eq, gte, inArray, like, lte, or } from "drizzle-orm";
import { branches, cashTransfers, receipts, users } from "../../drizzle/schema";
import { getDb, type Tx } from "../db";
import { extractInsertId } from "../lib/insertId";
import {
  createPostingIntent,
  creditLine,
  debitLine,
} from "./accounting/postingEngine";
import { findIdempotentRefId, recordIdempotencyKey } from "./idempotency";
import { postEntry } from "./ledgerService";
import { money, toDateStr, toDbMoney } from "./money";
import {
  assertCashTransferAvailable,
  assertNonPhysicalOutReceipt,
  assertTreasuryOutException,
  computeTreasuryCashBalance,
  lockMaterializedCashReceiptSourceForWrite,
} from "./cash/cashAvailability";
import { enqueuePostCommit, withTx, type Actor } from "./tx";
import { nextCounterValue } from "./numbering";
import { nextVoucherNumber } from "./voucher/helpers";

export interface SendTransferInput {
  fromBranchId: number;
  toBranchId: number;
  amount: string;
  notes?: string | null;
  clientRequestId?: string | null;
}

export interface SendTransferResult {
  transferId: number;
  transferNumber: string;
  sentReceiptId: number;
  approvalStatus?: "APPROVED" | "PENDING_APPROVAL";
}

async function nextTransferNumber(
  tx: Tx,
  fromBranchId: number,
): Promise<string> {
  const ymd = toDateStr().replace(/-/g, "");
  const prefix = `CT-${fromBranchId}-${ymd}-`;
  const counterKey = `cash_transfer:${fromBranchId}:${ymd}`;

  // لا تعتمد على آخر id: قد تحتوي البيانات التاريخية على مرجع حر يبدأ
  // بالبادئة نفسها ولا ينتهي برقم. parseInt عندها يعطي NaN ويعطّل كل
  // التحويلات اللاحقة لذلك اليوم. نأخذ أعلى لاحقة رقمية صالحة فقط كأرضية للعدّاد.
  const rows = await tx
    .select({ n: cashTransfers.transferNumber })
    .from(cashTransfers)
    .where(like(cashTransfers.transferNumber, `${prefix}%`));
  let maxSeq = 0;
  for (const row of rows) {
    const suffix = String(row.n ?? "").slice(prefix.length);
    if (/^\d+$/.test(suffix)) {
      const seq = Number(suffix);
      if (Number.isSafeInteger(seq) && seq > maxSeq) maxSeq = seq;
    }
  }

  const seq = await nextCounterValue(tx, counterKey, maxSeq);
  return prefix + String(seq).padStart(5, "0");
}

/** يَحسب رصيد TREASURY الحالي لفرع معيّن. تَكلفة استعلام واحد. */
export async function getTreasuryBalance(
  tx: Tx,
  branchId: number,
): Promise<ReturnType<typeof money>> {
  return computeTreasuryCashBalance(tx, branchId);
}

/** إرسال تحويل نقدي من فرع إلى آخر (IN_TRANSIT). */
export async function sendTransfer(
  input: SendTransferInput,
  actor: Actor,
): Promise<SendTransferResult> {
  return withTx(async (tx) => {
    const canonicalAuthorized = await assertOperationAuthorityTx(
      tx,
      actor,
      "cashTransfers.send",
      actor.role === "admin" || actor.role === "manager" || actor.role === "accountant",
    );
    // 1. Idempotency — مع فحص بصمة الكيان (تدقيق ٢٣/٦/٢٦):
    //    البصمة كانت قاصرة على clientRequestId ⇒ مدير يُعيد استعمال المفتاح لتحويل جديد فيتلقّى
    //    تأكيد التحويل القديم بينما الجديد لم يُنفَّذ ⇒ مال لا يصل لوجهته مع رسالة «نُقل بنجاح».
    //    الآن: نتحقّق أنّ التحويل المخزَّن يَطابق (from, to, amount) قبل إرجاعه — وإلا CONFLICT
    //    صريح يَكشف للمستخدم أنّ المفتاح يخصّ تحويلاً مغايراً (نمط voucherService.137-147).
    if (input.clientRequestId) {
      const existing = await findIdempotentRefId(
        tx,
        "cashTransfer.send",
        input.clientRequestId,
      );
      if (existing != null) {
        const t = (
          await tx
            .select()
            .from(cashTransfers)
            .where(eq(cashTransfers.id, existing))
            .limit(1)
        )[0];
        if (!t) {
          throw new TRPCError({
            code: "INTERNAL_SERVER_ERROR",
            message: appErrorMessage({
              what: "تعذّر التحقق من سجل التحويل النقدي السابق",
              why: "مفتاح منع التكرار مرتبط بتحويل غير موجود في قاعدة البيانات",
              doThis: "أعد فتح شاشة التحويلات النقدية وحاول مجدداً",
            }),
          });
        }
        const requestedAmount = money(input.amount);
        if (
          Number(t.fromBranchId) !== input.fromBranchId ||
          Number(t.toBranchId) !== input.toBranchId ||
          money(t.amount).toFixed(2) !== requestedAmount.toFixed(2)
        ) {
          throw new TRPCError({
            code: "CONFLICT",
            message:
              "تعارض idempotency: المفتاح مستعمَل لتحويل بفرع/مبلغ مختلف",
          });
        }
        return {
          transferId: existing,
          transferNumber: t.transferNumber,
          sentReceiptId: t.sentReceiptId ? Number(t.sentReceiptId) : 0,
        };
      }
    }

    // 2. Validate
    if (input.fromBranchId === input.toBranchId) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "لا يمكن التحويل لنفس الفرع",
      });
    }
    const amount = money(input.amount);
    if (amount.isZero() || amount.isNegative()) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "المبلغ يَجب أن يَكون موجباً",
      });
    }
    const fromBranch = (
      await tx
        .select()
        .from(branches)
        .where(eq(branches.id, input.fromBranchId))
        .limit(1)
    )[0];
    const toBranch = (
      await tx
        .select()
        .from(branches)
        .where(eq(branches.id, input.toBranchId))
        .limit(1)
    )[0];
    if (!fromBranch || !toBranch) {
      throw new TRPCError({ code: "BAD_REQUEST", message: "فرع غير موجود" });
    }

    const actorAuthority = await loadCurrentOperationalAuthorityTx(
      tx,
      actor.userId,
    );
    const effectiveRole = actorAuthority.isOwner
      ? "admin"
      : actorAuthority.role;
    const effectiveBranchId = actorAuthority.branchId ?? actor.branchId;

    // 3. الصلاحية: admin/manager/accountant + admin له صلاحية cross-branch.
    if (effectiveRole !== "admin") {
      if (
        effectiveRole !== "manager" &&
        effectiveRole !== "accountant" &&
        !canonicalAuthorized
      ) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "إرسال التحويل النقدي للمدير فأعلى",
        });
      }
      if (Number(effectiveBranchId) !== input.fromBranchId) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "لا يمكنك إرسال تحويل من فرع غير فرعك",
        });
      }
    }

    // Maker-Checker cap gate: exceeding maxPaymentVoucherAmountIqd routes to PENDING_APPROVAL (never FORBIDDEN).
    const exceedsPaymentCap =
      !actorAuthority.isOwner &&
      !isPaymentVoucherWithinCap(toDbMoney(amount), actorAuthority.caps);

    if (!exceedsPaymentCap) {
      assertTreasuryOutException("CASH_TRANSFER_INTERNAL");
      await assertCashTransferAvailable(tx, {
        source: { branchId: input.fromBranchId, cashBucket: "TREASURY" },
        destination: { branchId: input.toBranchId, cashBucket: "TREASURY" },
        amount,
        operation: "التحويل النقدي بين الفروع",
      });
    } else {
      assertNonPhysicalOutReceipt({
        classification: "DEFERRED_APPROVAL",
        paymentMethod: "CASH",
        cashBucket: null,
        approvalStatus: "PENDING_APPROVAL",
        operation: "طلب اعتماد تحويل نقدي بين الفروع",
      });
    }

    // 5. توليد رقم التحويل.
    const transferNumber = await nextTransferNumber(tx, input.fromBranchId);

    // 6. إدراج صف cashTransfers.
    const xferRes = await tx.insert(cashTransfers).values({
      transferNumber,
      fromBranchId: input.fromBranchId,
      toBranchId: input.toBranchId,
      amount: toDbMoney(amount),
      status: "IN_TRANSIT",
      sentBy: actor.userId,
      notes: input.notes ?? null,
    });
    const transferId = extractInsertId(xferRes);

    // 7. receipt OUT في فرع المرسل (TREASURY عند التنفيذ المباشر، أو PENDING_APPROVAL فوق السقف).
    const deferredVoucherNumber = exceedsPaymentCap
      ? await nextVoucherNumber(tx, "PAYMENT", input.fromBranchId)
      : null;
    const sentRes = await tx.insert(receipts).values({
      branchId: input.fromBranchId,
      shiftId: null,
      direction: "OUT",
      amount: toDbMoney(amount),
      paymentMethod: "CASH",
      cashBucket: exceedsPaymentCap ? null : "TREASURY",
      voucherNumber: deferredVoucherNumber,
      referenceNumber: transferNumber,
      status: exceedsPaymentCap ? "PENDING" : "COMPLETED",
      approvalStatus: exceedsPaymentCap ? "PENDING_APPROVAL" : "APPROVED",
      partyType: "OTHER",
      description: `تحويل نقدي إلى فرع «${toBranch.name}» (${transferNumber})${input.notes ? " — " + input.notes : ""}`,
      createdBy: actor.userId,
      executedBy: exceedsPaymentCap ? null : actor.userId,
      executedAt: exceedsPaymentCap ? null : new Date(),
    });
    const sentReceiptId = extractInsertId(sentRes);

    // 8. ربط الـreceipt بالتحويل.
    await tx
      .update(cashTransfers)
      .set({ sentReceiptId })
      .where(eq(cashTransfers.id, transferId));

    // 9. قيد محاسبي CASH_TRANSFER_OUT (يؤجل عند تعليق السند بانتظار الاعتماد).
    if (!exceedsPaymentCap) {
      await postEntry(tx, {
        entryType: "CASH_TRANSFER_OUT",
        postingIntent: createPostingIntent(
          "CASH_TRANSFER_OUT_IN_TRANSIT",
          "CASH_TRANSFER_OUT",
          [
            debitLine("CASH_IN_TRANSIT", amount),
            creditLine("TREASURY_CASH", amount),
          ],
        ),
        branchId: input.fromBranchId,
        receiptId: sentReceiptId,
        amount,
        dedupeKey: `CT_OUT:${transferNumber}`,
        notes: input.notes ?? undefined,
        createdBy: actor.userId,
      });
    } else {
      enqueuePostCommit(tx, () => notifyApprovalPendingByReceipt(sentReceiptId));
    }

    // 10. تسجيل idempotency.
    if (input.clientRequestId) {
      await recordIdempotencyKey(
        tx,
        "cashTransfer.send",
        input.clientRequestId,
        transferId,
      );
    }

    return {
      transferId,
      transferNumber,
      sentReceiptId,
      approvalStatus: exceedsPaymentCap ? "PENDING_APPROVAL" : "APPROVED",
    };
  });
}

/** استلام التحويل في فرع المستلم. */
export async function receiveTransfer(
  transferId: number,
  actor: Actor,
): Promise<{ transferId: number; receivedReceiptId: number }> {
  return withTx(async (tx) => {
    const canonicalAuthorized = await assertOperationAuthorityTx(
      tx,
      actor,
      "cashTransfers.receive",
      actor.role === "admin" || actor.role === "manager" || actor.role === "accountant",
    );
    // 1. قفل الصف ضدّ سباق استلامين متزامنَين.
    const rows = await tx
      .select()
      .from(cashTransfers)
      .where(eq(cashTransfers.id, transferId))
      .for("update")
      .limit(1);
    const t = rows[0];
    if (!t)
      throw new TRPCError({ code: "NOT_FOUND", message: "التحويل غير موجود" });
    if (t.status !== "IN_TRANSIT") {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: `الحالة الحالية «${t.status}» لا تَسمح بالاستلام`,
      });
    }

    const actorAuthority = await loadCurrentOperationalAuthorityTx(
      tx,
      actor.userId,
    );
    const effectiveRole = actorAuthority.isOwner
      ? "admin"
      : actorAuthority.role;
    const effectiveBranchId = actorAuthority.branchId ?? actor.branchId;

    // 2. الصلاحية + IDOR.
    if (effectiveRole !== "admin") {
      if (
        effectiveRole !== "manager" &&
        effectiveRole !== "accountant" &&
        !canonicalAuthorized
      ) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "الاستلام للمدير فأعلى",
        });
      }
      if (Number(effectiveBranchId) !== Number(t.toBranchId)) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "لا يمكنك استلام تحويل لفرع غير فرعك",
        });
      }
    }

    // 3. SOD: المستلم != المرسل إلا للأدمن.
    if (effectiveRole !== "admin" && actor.userId === Number(t.sentBy)) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: "لا يمكن استلام تحويل أرسلته بنفسك (فصل المسؤوليات)",
      });
    }

    const amount = money(t.amount);
    const fromBranchId = Number(t.fromBranchId);
    const toBranchId = Number(t.toBranchId);
    if (t.sentReceiptId == null) {
      throw new TRPCError({
        code: "CONFLICT",
        message: "التحويل لا يملك إيصال إرسال موثقاً ولا يمكن استلامه",
      });
    }
    const [sentReceipt] = await tx
      .select({
        status: receipts.status,
        approvalStatus: receipts.approvalStatus,
      })
      .from(receipts)
      .where(eq(receipts.id, Number(t.sentReceiptId)))
      .for("update")
      .limit(1);
    if (
      !sentReceipt ||
      sentReceipt.approvalStatus !== "APPROVED" ||
      sentReceipt.status !== "COMPLETED"
    ) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "تعذر استلام التحويل النقدي",
          why: "سند صرف التحويل لا يزال بانتظار الاعتماد في طابور المراجعة",
          doThis: "اعتمد سند الصرف المعلق اولا ثم اعد استلام التحويل في الفرع المستلم",
        }),
      });
    }

    await lockMaterializedCashReceiptSourceForWrite(tx, {
      branchId: toBranchId,
      shiftId: null,
      cashBucket: "TREASURY",
      paymentMethod: "CASH",
      status: "COMPLETED",
      approvalStatus: "APPROVED",
    });

    // 4. receipt IN في فرع المستلم.
    const recRes = await tx.insert(receipts).values({
      branchId: toBranchId,
      shiftId: null,
      direction: "IN",
      amount: toDbMoney(amount),
      paymentMethod: "CASH",
      cashBucket: "TREASURY",
      referenceNumber: t.transferNumber,
      status: "COMPLETED",
      partyType: "OTHER",
      description: `استلام تحويل ${t.transferNumber} من فرع #${t.fromBranchId}`,
      createdBy: actor.userId,
    });
    const receivedReceiptId = extractInsertId(recRes);

    // 5. تحديث الحالة.
    await tx
      .update(cashTransfers)
      .set({
        status: "RECEIVED",
        receivedBy: actor.userId,
        receivedAt: new Date(),
        receivedReceiptId,
      })
      .where(eq(cashTransfers.id, transferId));

    // Clear the sender's in-transit asset into the interbranch due-from balance.
    await postEntry(tx, {
      entryType: "CASH_TRANSFER_OUT",
      postingIntent: createPostingIntent(
        "INTERBRANCH_CLEARING_OUT",
        "CASH_TRANSFER_OUT",
        [
          debitLine("INTERBRANCH_CLEARING", amount),
          creditLine("CASH_IN_TRANSIT", amount),
        ],
      ),
      branchId: fromBranchId,
      receiptId: Number(t.sentReceiptId),
      amount,
      dedupeKey: `CT_CLEAR_OUT:${t.transferNumber}`,
      createdBy: actor.userId,
    });

    // 6. قيد CASH_TRANSFER_IN.
    await postEntry(tx, {
      entryType: "CASH_TRANSFER_IN",
      postingIntent: createPostingIntent(
        "CASH_TRANSFER_IN_FROM_CLEARING",
        "CASH_TRANSFER_IN",
        [
          debitLine("TREASURY_CASH", amount),
          creditLine("INTERBRANCH_CLEARING", amount),
        ],
      ),
      branchId: toBranchId,
      receiptId: receivedReceiptId,
      amount,
      dedupeKey: `CT_IN:${t.transferNumber}`,
      createdBy: actor.userId,
    });

    return { transferId, receivedReceiptId };
  });
}

/** إلغاء تحويل قبل الاستلام (IN_TRANSIT) — يَكتب receipt تعويضي + قيد معاكس. */
export async function cancelTransfer(
  transferId: number,
  reason: string,
  actor: Actor,
): Promise<{ transferId: number; reversalReceiptId: number }> {
  return withTx(async (tx) => {
    // Sender/source-branch rules below remain required in legacy mode.
    const canonicalAuthorized = await assertOperationAuthorityTx(tx, actor, "cashTransfers.cancel", true);
    const rows = await tx
      .select()
      .from(cashTransfers)
      .where(eq(cashTransfers.id, transferId))
      .for("update")
      .limit(1);
    const t = rows[0];
    if (!t)
      throw new TRPCError({ code: "NOT_FOUND", message: "التحويل غير موجود" });
    if (t.status === "RECEIVED") {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message:
          "لا يمكن إلغاء تحويل مستلَم — أنشئ تحويلاً عكسياً بدلاً من ذلك",
      });
    }
    if (t.status === "CANCELLED") {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "التحويل مُلغى مسبقاً",
      });
    }

    const actorAuthority = await loadCurrentOperationalAuthorityTx(tx, actor.userId);
    const isElevatedCancel =
      actor.role === "admin" ||
      Boolean(actor.isOwner) ||
      Boolean(actorAuthority.isOwner) ||
      actorAuthority.role === "admin";

    // الصلاحية: المُرسِل نفسه أو المالك/الأدمن، أو مدير في فرع الإرسال.
    if (!isElevatedCancel) {
      const isManagerOfSource =
        (actor.role === "manager" || actorAuthority.role === "manager" || canonicalAuthorized) &&
        Number(actor.branchId) === Number(t.fromBranchId);
      const isSender = actor.userId === Number(t.sentBy);
      if (!isManagerOfSource && !isSender) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "لا يمكنك إلغاء هذا التحويل",
        });
      }
    }

    const amount = money(t.amount);
    const fromBranchId = Number(t.fromBranchId);

    if (t.sentReceiptId != null) {
      const [sentReceipt] = await tx
        .select({
          id: receipts.id,
          status: receipts.status,
          approvalStatus: receipts.approvalStatus,
        })
        .from(receipts)
        .where(eq(receipts.id, Number(t.sentReceiptId)))
        .for("update")
        .limit(1);
      if (sentReceipt && sentReceipt.approvalStatus === "PENDING_APPROVAL") {
        await tx
          .update(receipts)
          .set({
            status: "FAILED",
            approvalStatus: "REJECTED",
            approvedBy: actor.userId,
            approvedAt: new Date(),
            internalNote: reason,
          })
          .where(eq(receipts.id, sentReceipt.id));
        await tx
          .update(cashTransfers)
          .set({
            status: "CANCELLED",
            cancelledBy: actor.userId,
            cancelledAt: new Date(),
            cancellationReason: reason,
          })
          .where(eq(cashTransfers.id, transferId));
        return { transferId, reversalReceiptId: 0 };
      }
    }

    await lockMaterializedCashReceiptSourceForWrite(tx, {
      branchId: fromBranchId,
      shiftId: null,
      cashBucket: "TREASURY",
      paymentMethod: "CASH",
      status: "COMPLETED",
      approvalStatus: "APPROVED",
    });

    // receipt تعويضي IN في فرع الإرسال (يُعيد النقد للخزينة).
    const revRes = await tx.insert(receipts).values({
      branchId: fromBranchId,
      shiftId: null,
      direction: "IN",
      amount: toDbMoney(amount),
      paymentMethod: "CASH",
      cashBucket: "TREASURY",
      referenceNumber: `CANCEL-${t.transferNumber}`,
      status: "COMPLETED",
      partyType: "OTHER",
      description: `إلغاء تحويل ${t.transferNumber}${reason ? " — " + reason : ""}`,
      createdBy: actor.userId,
    });
    const reversalReceiptId = extractInsertId(revRes);

    // تحديث الحالة.
    await tx
      .update(cashTransfers)
      .set({
        status: "CANCELLED",
        cancelledBy: actor.userId,
        cancelledAt: new Date(),
        cancellationReason: reason,
        reversalReceiptId,
      })
      .where(eq(cashTransfers.id, transferId));

    // قيد معاكس (يُحيّد CT_OUT الأصلي عبر CT_IN معاكس بـdedupeKey مختلف).
    await postEntry(tx, {
      entryType: "CASH_TRANSFER_IN",
      postingIntent: createPostingIntent(
        "CASH_TRANSFER_IN_FROM_TRANSIT",
        "CASH_TRANSFER_IN",
        [
          debitLine("TREASURY_CASH", amount),
          creditLine("CASH_IN_TRANSIT", amount),
        ],
      ),
      branchId: fromBranchId,
      receiptId: reversalReceiptId,
      amount,
      dedupeKey: `CT_OUT_REV:${t.transferNumber}`,
      createdBy: actor.userId,
      notes: `إلغاء — ${reason}`,
    });

    return { transferId, reversalReceiptId };
  });
}

/** قراءة قائمة التحويلات للفرع (مع فلاتر). */
export interface ListTransfersInput {
  branchId?: number;
  direction?: "INCOMING" | "OUTGOING" | "ALL";
  status?: "IN_TRANSIT" | "RECEIVED" | "CANCELLED";
  from?: string; // YYYY-MM-DD
  to?: string;
  limit?: number;
  offset?: number;
}

export async function listTransfers(
  input: ListTransfersInput,
  scopedBranchId: number | null,
) {
  const db = getDb();
  if (!db) return [];

  const effectiveBranch = scopedBranchId ?? input.branchId ?? null;
  const direction = input.direction ?? "ALL";
  const limit =
    input.limit && input.limit > 0 && input.limit <= 200 ? input.limit : 50;
  const offset = input.offset && input.offset >= 0 ? input.offset : 0;

  const conds = [];
  if (effectiveBranch != null) {
    if (direction === "INCOMING") {
      conds.push(eq(cashTransfers.toBranchId, effectiveBranch));
    } else if (direction === "OUTGOING") {
      conds.push(eq(cashTransfers.fromBranchId, effectiveBranch));
    } else {
      conds.push(
        or(
          eq(cashTransfers.fromBranchId, effectiveBranch),
          eq(cashTransfers.toBranchId, effectiveBranch),
        ),
      );
    }
  }
  if (input.status) conds.push(eq(cashTransfers.status, input.status));
  if (input.from)
    conds.push(gte(cashTransfers.sentAt, new Date(input.from + "T00:00:00Z")));
  if (input.to)
    conds.push(lte(cashTransfers.sentAt, new Date(input.to + "T23:59:59Z")));

  const where = conds.length > 0 ? and(...conds) : undefined;

  const rows = await db
    .select()
    .from(cashTransfers)
    .where(where)
    .orderBy(desc(cashTransfers.sentAt))
    .limit(limit)
    .offset(offset);

  // ضمّ أسماء الفروع (cross-join صغير).
  const branchIds = new Set<number>();
  for (const r of rows) {
    branchIds.add(Number(r.fromBranchId));
    branchIds.add(Number(r.toBranchId));
  }
  const branchList = branchIds.size > 0 ? await db.select().from(branches) : [];
  const branchMap = new Map(
    branchList.map((b) => [Number(b.id), b.name] as const),
  );

  const userIds = new Set<number>();
  for (const r of rows) {
    userIds.add(Number(r.sentBy));
    if (r.receivedBy != null) userIds.add(Number(r.receivedBy));
    if (r.cancelledBy != null) userIds.add(Number(r.cancelledBy));
  }
  const userList = userIds.size
    ? await db
        .select({ id: users.id, name: users.name })
        .from(users)
        .where(inArray(users.id, Array.from(userIds)))
    : [];
  const userMap = new Map(
    userList.map((user) => [Number(user.id), user.name] as const),
  );

  const sentReceiptIds = Array.from(
    new Set(
      rows
        .map((r) => (r.sentReceiptId != null ? Number(r.sentReceiptId) : null))
        .filter((id): id is number => id != null),
    ),
  );
  const sentReceiptList = sentReceiptIds.length
    ? await db
        .select({
          id: receipts.id,
          cashBucket: receipts.cashBucket,
          status: receipts.status,
          approvalStatus: receipts.approvalStatus,
        })
        .from(receipts)
        .where(inArray(receipts.id, sentReceiptIds))
    : [];
  const sentReceiptMap = new Map(
    sentReceiptList.map((rec) => [Number(rec.id), rec] as const),
  );

  return rows.map((r) => {
    const warnings: string[] = [];
    const sentReceipt =
      r.sentReceiptId != null
        ? sentReceiptMap.get(Number(r.sentReceiptId))
        : undefined;
    const unmaterializedPreApproval =
      sentReceipt != null &&
      sentReceipt.cashBucket == null &&
      ["PENDING", "FAILED", "CANCELLED"].includes(String(sentReceipt.status)) &&
      ["PENDING_APPROVAL", "REJECTED"].includes(
        String(sentReceipt.approvalStatus),
      ) &&
      r.receivedReceiptId == null &&
      r.reversalReceiptId == null;
    if (r.sentReceiptId == null) warnings.push("SENT_RECEIPT_MISSING");
    if (!userMap.get(Number(r.sentBy))) warnings.push("SENDER_MISSING");
    if (r.status === "RECEIVED") {
      if (r.receivedReceiptId == null)
        warnings.push("RECEIVED_RECEIPT_MISSING");
      if (r.receivedBy == null || r.receivedAt == null)
        warnings.push("RECEIVER_MISSING");
    }
    if (r.status === "CANCELLED") {
      if (r.reversalReceiptId == null && !unmaterializedPreApproval)
        warnings.push("REVERSAL_RECEIPT_MISSING");
      if (r.cancelledBy == null || r.cancelledAt == null)
        warnings.push("CANCELLER_MISSING");
      if (!r.cancellationReason?.trim())
        warnings.push("CANCELLATION_REASON_MISSING");
    }
    return {
      id: Number(r.id),
      transferNumber: r.transferNumber,
      fromBranchId: Number(r.fromBranchId),
      fromBranchName: branchMap.get(Number(r.fromBranchId)) ?? "—",
      toBranchId: Number(r.toBranchId),
      toBranchName: branchMap.get(Number(r.toBranchId)) ?? "—",
      amount: r.amount,
      status: r.status,
      sentBy: Number(r.sentBy),
      sentByName: userMap.get(Number(r.sentBy)) ?? null,
      sentAt:
        r.sentAt instanceof Date ? r.sentAt.toISOString() : String(r.sentAt),
      receivedBy: r.receivedBy ? Number(r.receivedBy) : null,
      receivedByName: r.receivedBy
        ? (userMap.get(Number(r.receivedBy)) ?? null)
        : null,
      receivedAt:
        r.receivedAt instanceof Date
          ? r.receivedAt.toISOString()
          : r.receivedAt,
      cancelledBy: r.cancelledBy ? Number(r.cancelledBy) : null,
      cancelledByName: r.cancelledBy
        ? (userMap.get(Number(r.cancelledBy)) ?? null)
        : null,
      cancelledAt:
        r.cancelledAt instanceof Date
          ? r.cancelledAt.toISOString()
          : r.cancelledAt,
      sentReceiptId: r.sentReceiptId ? Number(r.sentReceiptId) : null,
      sentReceiptStatus: sentReceipt?.status ?? null,
      sentReceiptApprovalStatus: sentReceipt?.approvalStatus ?? null,
      receivedReceiptId: r.receivedReceiptId
        ? Number(r.receivedReceiptId)
        : null,
      reversalReceiptId: r.reversalReceiptId
        ? Number(r.reversalReceiptId)
        : null,
      notes: r.notes,
      cancellationReason: r.cancellationReason,
      createdAt:
        r.createdAt instanceof Date
          ? r.createdAt.toISOString()
          : String(r.createdAt),
      updatedAt:
        r.updatedAt instanceof Date
          ? r.updatedAt.toISOString()
          : String(r.updatedAt),
      integrityWarnings: warnings,
    };
  });
}
