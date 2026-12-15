// ردّ أمانة أجرة توصيل أمر الشغل (DLV-FEE-WO) غير المصروفة — بحوكمة الردّ النقديّ (نظير refundDeposit).
//
// السياق (تدقيق ٦/٨ + مراجعة Codex على PR #531، ١٠/٨): أمانة أجرة COUNTER تُقبَض **نقداً** في
// الدرج عند إنشاء أمر الشغل (create.ts، feeMethod ثابتٌ CASH) ومبرِّئوها إمّا الإرسال (dispatch
// يصرفها للمندوب) أو الإلغاء (cancel). لكنّ «إعادة تصنيف الطلب إلى استلامٍ مباشر ثم تسليمه»
// (updateWorkOrderDeliveryMethod) لا يمرّ بأيّهما ⇒ الأمانة تعلق في الدرج للأبد: Σ FEE_HELD موجب
// دائم + نقد زبونٍ بلا مسار ردّ (خرق «لا دينار بلا مسار» §٥).
//
// المحاولة الأولى (ردٌّ تلقائيّ صامت) سُحبت لأنها كانت تُخرج النقد بلا إبلاغ الكاشير وتتجاوز حوكمة
// الردّ النقديّ. هذا المساعد يردّها بنفس حوكمة **ردّ العربون** (refundDeposit، قرار المالك ب/٨/٨):
// الردّ النقديّ ذاتيٌّ فقط ضمن وردية القبض نفسها وهي مفتوحة بيد القابض؛ عبر ورديةٍ أخرى أو بعد
// إغلاقها (المال عاد للخزينة بالعهدة الوسيطة) ⇒ اعتماد مدير ثانٍ مختلف عن المنفّذ، بلا تجاوزٍ للدور.
//
// النِّت = Σ(IN − OUT) لإيصالات المرجع DLV-FEE-WO-{id} — فهو نفسه حارس idempotency الأساس: بعد
// الردّ الأوّل يصير صفراً فلا يُردّ ثانيةً؛ ومفتاح القيد الفريد (DELIVERY_FEE_HELD_REFUND) حزامٌ
// ثانٍ ضدّ التزامن (نداءان متزامنان ⇒ ER_DUP على الثاني فيتراجع، يمتصّه retryOnDup في الراوتر).
import { appErrorMessage } from "@shared/errors";
import { TRPCError } from "@trpc/server";
import { and, asc, eq, sql } from "drizzle-orm";
import { receipts, shifts, workOrders } from "../../../drizzle/schema";
import type { Tx } from "../../db";
import { extractInsertId } from "../../lib/insertId";
import { postEntry } from "../ledgerService";
import { createPostingIntent, creditLine, debitLine } from "../accounting/postingEngine";
import { money, round2, toDbMoney } from "../money";
import { resolveBranchCashShiftTx } from "../shiftService";
import {
  assertCashOutAvailable,
  assertNonPhysicalOutReceipt,
  assertTreasuryOutException,
} from "../cash/cashAvailability";
import type { Actor } from "../tx";

export interface RefundWorkOrderFeeHeldOpts {
  workOrderId: number;
  branchId: number;
  actor: Actor & { role?: string };
  /** درج ردّ الأمانة — يُلزَم فقط حين يتعدّد الدرج المفتوح بالفرع. */
  refundShiftId?: number | null;
  /** دلو الصرف النقدي عند اعتماد الرد من الخزينة الإدارية بلا وردية استقبال مفتوحة. */
  cashBucket?: "DRAWER" | "TREASURY" | null;
  /** هوية مدير ثانٍ تحقق الراوتر من بياناته — تُخزّن على سند الرد ولا يجوز أن تساوي المنفذ. */
  approvedByManagerId?: number | null;
  reason: string;
}

/** صافي أمانة أجرة التوصيل المحتجزة لأمر الشغل = Σ(IN − OUT) لإيصالات DLV-FEE-WO-{id} المكتملة. */
export async function workOrderFeeHeldNet(tx: Tx, workOrderId: number): Promise<ReturnType<typeof money>> {
  const row = (
    await tx
      .select({ v: sql<string>`COALESCE(SUM(CASE WHEN ${receipts.direction} = 'IN' THEN ${receipts.amount} ELSE -${receipts.amount} END), 0)` })
      .from(receipts)
      .where(and(
        eq(receipts.workOrderId, workOrderId),
        eq(receipts.referenceNumber, `DLV-FEE-WO-${workOrderId}`),
        eq(receipts.status, "COMPLETED"),
      ))
  )[0];
  return round2(money(row?.v ?? "0"));
}

/** صافي أمانة الأجرة المحتجزة **النقديّة وحدها** (المقبوضة بـCASH)؛ غيرُ النقد يُردّ بسند معلّق بلا سحب درج. */
export async function workOrderFeeHeldCashNet(tx: Tx, workOrderId: number): Promise<ReturnType<typeof money>> {
  const net = await workOrderFeeHeldNet(tx, workOrderId);
  if (!net.gt(0)) return money(0);
  const collReceipt = (
    await tx
      .select({ paymentMethod: receipts.paymentMethod })
      .from(receipts)
      .where(
        and(
          eq(receipts.workOrderId, workOrderId),
          eq(receipts.referenceNumber, `DLV-FEE-WO-${workOrderId}`),
          eq(receipts.direction, "IN"),
          eq(receipts.status, "COMPLETED"),
        ),
      )
      .orderBy(asc(receipts.id))
      .limit(1)
  )[0];
  if (collReceipt && collReceipt.paymentMethod !== "CASH") return money(0);
  return net;
}

/** Noncash refunds remain liabilities until the existing owner approval confirms real execution. */
export async function requestNoncashWorkOrderFeeRefundTx(
  tx: Tx,
  opts: RefundWorkOrderFeeHeldOpts,
): Promise<{ receiptId: number; amount: string }> {
  const sources = await tx
    .select()
    .from(receipts)
    .where(
      and(
        eq(receipts.workOrderId, opts.workOrderId),
        eq(receipts.referenceNumber, `DLV-FEE-WO-${opts.workOrderId}`),
        eq(receipts.direction, "IN"),
        eq(receipts.status, "COMPLETED"),
        eq(receipts.approvalStatus, "APPROVED"),
      ),
    )
    .for("update");
  if (sources.length !== 1 || sources[0].paymentMethod === "CASH")
    throw new TRPCError({
      code: "CONFLICT",
      message: appErrorMessage({
        what: "تعذّر رد أمانة الأجرة",
        why: "مصدر القبض غير النقدي غير محدد",
        doThis: "راجع إيصال قبض الأجرة الأصلي قبل طلب الرد",
      }),
    });
  const source = sources[0];
  const note = `WORK_ORDER_CUSTOMER_REFUND:FEE:${opts.workOrderId}:${Number(source.id)}`;
  const pending = (
    await tx
      .select()
      .from(receipts)
      .where(
        and(eq(receipts.internalNote, note), eq(receipts.status, "PENDING")),
      )
      .for("update")
      .limit(1)
  )[0];
  if (pending) return { receiptId: Number(pending.id), amount: pending.amount };
  const amount = await workOrderFeeHeldNet(tx, opts.workOrderId);
  if (!amount.gt(0))
    throw new TRPCError({
      code: "CONFLICT",
      message: appErrorMessage({
        what: "تعذّر طلب رد الأجرة",
        why: "أمانة أجرة التوصيل مسددة بالكامل",
        doThis: "راجع إيصالات الرد أو سداد الناقل السابقة",
      }),
    });
  const order = (
    await tx
      .select({ customerId: workOrders.customerId })
      .from(workOrders)
      .where(eq(workOrders.id, opts.workOrderId))
      .limit(1)
  )[0];
  assertNonPhysicalOutReceipt({classification:"NON_CASH_METHOD",paymentMethod:source.paymentMethod,cashBucket:null,approvalStatus:"PENDING_APPROVAL",operation:"طلب رد أمانة توصيل أمر شغل غير نقدي"});
  const inserted = await tx.insert(receipts).values({
    branchId: opts.branchId,
    workOrderId: opts.workOrderId,
    shiftId: null,
    direction: "OUT",
    amount: toDbMoney(amount),
    paymentMethod: source.paymentMethod,
    cashBucket: null,
    status: "PENDING",
    approvalStatus: "PENDING_APPROVAL",
    partyType: "OTHER",
    partyId: order?.customerId ?? null,
    referenceNumber: `DLV-FEE-WO-${opts.workOrderId}`,
    internalNote: note,
    description: `طلب رد أمانة توصيل غير نقدية — ${opts.reason}`,
    createdBy: opts.actor.userId,
  });
  return { receiptId: extractInsertId(inserted), amount: toDbMoney(amount) };
}

/**
 * يردّ أمانة أجرة التوصيل غير المصروفة لأمر الشغل **نقداً** من الدرج، بحوكمة refundDeposit.
 * يعيد المبلغ المردود ({ refunded }) — "0.00" إن لا أمانة. **يجب** أن يُستدعى تحت قفل صفّ أمر
 * الشغل (المستدعون يقفلونه: loadWorkOrder... يُتبَع بكتابة) كي لا يتسابق نداءان على نفس الأمانة.
 */
export async function workOrderFeeHeldRequiresManagerApprovalTx(
  tx: Tx,
  workOrderId: number,
  actor: { id: number; isOwner?: boolean | null },
): Promise<boolean> {
  if (actor.isOwner === true) return false;
  const collReceipt = (
    await tx
      .select({
        shiftId: receipts.shiftId,
        paymentMethod: receipts.paymentMethod,
      })
      .from(receipts)
      .where(
        and(
          eq(receipts.workOrderId, workOrderId),
          eq(receipts.referenceNumber, `DLV-FEE-WO-${workOrderId}`),
          eq(receipts.direction, "IN"),
          eq(receipts.status, "COMPLETED"),
        ),
      )
      .orderBy(asc(receipts.id))
      .limit(1)
  )[0];
  if (!collReceipt || collReceipt.paymentMethod !== "CASH") return false;
  if (collReceipt.shiftId == null) return true;
  const collShift = (
    await tx
      .select({ status: shifts.status, userId: shifts.userId })
      .from(shifts)
      .where(eq(shifts.id, Number(collReceipt.shiftId)))
      .limit(1)
  )[0];
  const sameOpenShift =
    collShift != null &&
    collShift.status === "OPEN" &&
    Number(collShift.userId) === Number(actor.id);
  return !sameOpenShift;
}

export async function refundWorkOrderDeliveryFeeHeld(
  tx: Tx,
  opts: RefundWorkOrderFeeHeldOpts,
): Promise<{ refunded: string; pendingRefundRequested?: boolean }> {
  const feeHeldNet = await workOrderFeeHeldNet(tx, opts.workOrderId);
  if (!feeHeldNet.gt(0)) return { refunded: "0.00", pendingRefundRequested: false };

  // حوكمة الردّ النقديّ (نظير refundDeposit، قرار المالك ب/٨/٨): الأمانة نقديّةٌ دائماً. الردّ
  // ذاتيٌّ فقط ضمن وردية القبض نفسها وهي مفتوحة بيد القابض؛ غير ذلك ⇒ مدير ثانٍ
  // محدد الهوية. الصلاحية توسّع الرؤية ولا تلغي maker-checker.
  const collReceipt = (
    await tx
      .select({
        shiftId: receipts.shiftId,
        paymentMethod: receipts.paymentMethod,
      })
      .from(receipts)
      .where(
        and(
          eq(receipts.workOrderId, opts.workOrderId),
          eq(receipts.referenceNumber, `DLV-FEE-WO-${opts.workOrderId}`),
          eq(receipts.direction, "IN"),
          eq(receipts.status, "COMPLETED"),
        ))
        .orderBy(asc(receipts.id))
        .limit(1)
  )[0];
  if (collReceipt && collReceipt.paymentMethod !== "CASH") {
    await requestNoncashWorkOrderFeeRefundTx(tx, opts);
    return { refunded: "0.00", pendingRefundRequested: true };
  }
  const collShiftId =
    collReceipt?.shiftId != null ? Number(collReceipt.shiftId) : null;
  const collShift =
    collShiftId != null
      ? (
          await tx
            .select({ status: shifts.status, userId: shifts.userId })
            .from(shifts)
            .where(eq(shifts.id, collShiftId))
            .limit(1)
        )[0]
      : undefined;
  const sameOpenShift =
    collShift != null &&
    collShift.status === "OPEN" &&
    Number(collShift.userId) === opts.actor.userId;
  const approvedByManagerId =
    opts.approvedByManagerId == null ? null : Number(opts.approvedByManagerId);
  if (!sameOpenShift) {
    if (
      !Number.isInteger(approvedByManagerId) ||
      approvedByManagerId! <= 0 ||
      (!opts.actor.isOwner && approvedByManagerId === opts.actor.userId)
    ) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: `ردّ أمانة أجرة توصيلٍ نقديّة عبر ورديةٍ أخرى أو بعد إغلاق وردية القبض (#${collShiftId ?? "?"}) يتطلّب اعتماد مدير ثانٍ مختلف — المال عاد إلى الخزينة عند الإغلاق.`,
      });
    }
  }

  const targetBucket = opts.cashBucket === "TREASURY" ? "TREASURY" : "DRAWER";
  if (targetBucket === "TREASURY") {
    assertTreasuryOutException("WORK_ORDER_CANCELLATION_COMPENSATION");
  }
  const targetShiftId =
    targetBucket === "TREASURY"
      ? null
      : (await resolveBranchCashShiftTx(tx, opts.branchId, opts.refundShiftId ?? null)).shiftId;
  await assertCashOutAvailable(tx, {
    branchId: opts.branchId, cashBucket: targetBucket, shiftId: targetShiftId,
    amount: feeHeldNet, operation: "رد أمانة أجرة توصيل أمر الشغل",
  });
  const feeOut = await tx.insert(receipts).values({
    branchId: opts.branchId, shiftId: targetShiftId, workOrderId: opts.workOrderId,
    direction: "OUT", amount: toDbMoney(feeHeldNet), paymentMethod: "CASH", cashBucket: targetBucket,
    status: "COMPLETED", partyType: "OTHER",
    approvalStatus: "APPROVED",
    approvedBy: sameOpenShift ? null : approvedByManagerId,
    approvedAt: sameOpenShift ? null : new Date(),
    referenceNumber: `DLV-FEE-WO-${opts.workOrderId}`,
    description: `${opts.reason} — طلب #${opts.workOrderId}`,
    createdBy: opts.actor.userId,
  });
  const refundReceiptId = extractInsertId(feeOut);
  const creditRole = targetBucket === "TREASURY" ? "TREASURY_CASH" : "CASH";
  await postEntry(tx, {
    entryType: "DELIVERY_FEE_HELD",
    dedupeKey: `DELIVERY_FEE_HELD_REFUND:WO:${opts.workOrderId}:R:${refundReceiptId}`,
    branchId: opts.branchId,
    receiptId: refundReceiptId,
    amount: feeHeldNet.neg(),
    notes: `${opts.reason} — طلب #${opts.workOrderId}`,
    postingSourceComponents: {
      roleDebits: { COURIER_PAYABLE: feeHeldNet },
      roleCredits: { [creditRole]: feeHeldNet },
    },
    postingIntent: createPostingIntent("DELIVERY_FEE_HELD_PAYOUT", "DELIVERY_FEE_HELD", [debitLine("COURIER_PAYABLE", feeHeldNet), creditLine(creditRole, feeHeldNet)], {
      roleDebits: { COURIER_PAYABLE: feeHeldNet },
      roleCredits: { [creditRole]: feeHeldNet },
    }),
  });
  return { refunded: feeHeldNet.toFixed(2) };
}
