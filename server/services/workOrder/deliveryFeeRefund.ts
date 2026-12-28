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
import Decimal from "decimal.js";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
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
  invoiceId?: number | null;
  amount?: Decimal;
  actor: Actor & { role?: string };
  /** درج ردّ الأمانة — يُلزَم فقط حين يتعدّد الدرج المفتوح بالفرع. */
  refundShiftId?: number | null;
  /** دلو الصرف النقدي عند اعتماد الرد من الخزينة الإدارية بلا وردية استقبال مفتوحة. */
  cashBucket?: "DRAWER" | "TREASURY" | null;
  /** هوية مدير ثانٍ تحقق الراوتر من بياناته — تُخزّن على سند الرد ولا يجوز أن تساوي المنفذ. */
  approvedByManagerId?: number | null;
  reason: string;
}

const SUPPORTED_NONCASH_FEE_REFUND_METHODS = new Set(["CARD", "TRANSFER", "WALLET", "CHECK"]);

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

export async function workOrderPendingFeeOutTotalTx(tx: Tx, workOrderId: number): Promise<Decimal> {
  const row = (
    await tx
      .select({ v: sql<string>`COALESCE(SUM(${receipts.amount}), 0)` })
      .from(receipts)
      .where(
        and(
          eq(receipts.workOrderId, workOrderId),
          eq(receipts.referenceNumber, `DLV-FEE-WO-${workOrderId}`),
          eq(receipts.direction, "OUT"),
          eq(receipts.status, "PENDING"),
        ),
      )
  )[0];
  return round2(money(row?.v ?? "0"));
}

export async function loadWorkOrderFeeHeldBreakdownTx(
  tx: Tx,
  workOrderId: number,
  opts: { lock?: boolean } = {},
) {
  const baseQ = tx
    .select()
    .from(receipts)
    .where(
      and(
        eq(receipts.workOrderId, workOrderId),
        eq(receipts.referenceNumber, `DLV-FEE-WO-${workOrderId}`),
        eq(receipts.status, "COMPLETED"),
        eq(receipts.approvalStatus, "APPROVED"),
      ),
    )
    .orderBy(asc(receipts.id));
  const rows = opts.lock ? await baseQ.for("update") : await baseQ;
  const feeHeldNet = round2(
    rows.reduce(
      (sum, r) => (r.direction === "IN" ? sum.plus(money(r.amount)) : sum.minus(money(r.amount))),
      money(0),
    ),
  );
  if (!feeHeldNet.gt(0)) {
    return {
      feeHeldNet: money(0),
      cashRemaining: money(0),
      nonCashRemaining: money(0),
      activeSources: [] as Array<typeof rows[number] & { remaining: Decimal }>,
      cashSources: [] as Array<typeof rows[number] & { remaining: Decimal }>,
      nonCashSources: [] as Array<typeof rows[number] & { remaining: Decimal }>,
    };
  }
  const inRows = rows.filter((r) => r.direction === "IN");
  const outByMethod = new Map<string, Decimal>();
  for (const row of rows) {
    if (row.direction !== "OUT") continue;
    const m = String(row.paymentMethod ?? "CASH");
    outByMethod.set(m, round2((outByMethod.get(m) ?? money(0)).plus(money(row.amount))));
  }
  const remainingSources: Array<typeof rows[number] & { remaining: Decimal }> = [];
  for (const src of inRows) {
    const m = String(src.paymentMethod ?? "CASH");
    const priorOut = outByMethod.get(m) ?? money(0);
    const amt = money(src.amount);
    const offset = Decimal.min(amt, priorOut);
    outByMethod.set(m, round2(priorOut.minus(offset)));
    const rem = round2(amt.minus(offset));
    if (rem.gt(0)) remainingSources.push({ ...src, remaining: rem });
  }
  let unallocatedOut = round2(
    Array.from(outByMethod.values()).reduce((s, v) => s.plus(v), money(0)),
  );
  for (const src of remainingSources) {
    if (unallocatedOut.lte(0)) break;
    const offset = Decimal.min(src.remaining, unallocatedOut);
    src.remaining = round2(src.remaining.minus(offset));
    unallocatedOut = round2(unallocatedOut.minus(offset));
  }
  const activeSources = remainingSources.filter((s) => s.remaining.gt(0));
  const cashSources = activeSources.filter((s) => s.paymentMethod === "CASH");
  const nonCashSources = activeSources.filter((s) => s.paymentMethod !== "CASH");
  const cashRemaining = round2(
    cashSources.reduce((s, r) => s.plus(r.remaining), money(0)),
  );
  const nonCashRemaining = round2(
    nonCashSources.reduce((s, r) => s.plus(r.remaining), money(0)),
  );
  return {
    feeHeldNet,
    cashRemaining,
    nonCashRemaining,
    activeSources,
    cashSources,
    nonCashSources,
  };
}

/** صافي أمانة الأجرة المحتجزة **النقديّة وحدها** (المقبوضة بـCASH)؛ غيرُ النقد يُردّ بسند معلّق بلا سحب درج. */
export async function workOrderFeeHeldCashNet(tx: Tx, workOrderId: number): Promise<ReturnType<typeof money>> {
  const breakdown = await loadWorkOrderFeeHeldBreakdownTx(tx, workOrderId);
  return breakdown.cashRemaining;
}

/** Noncash refunds remain liabilities until the existing owner approval confirms real execution. */
export async function requestNoncashWorkOrderFeeRefundTx(
  tx: Tx,
  opts: RefundWorkOrderFeeHeldOpts,
): Promise<{
  receiptId: number;
  amount: string;
  receiptIds: number[];
  items: Array<{ receiptId: number; amount: string; paymentMethod: string }>;
}> {
  const breakdown = await loadWorkOrderFeeHeldBreakdownTx(tx, opts.workOrderId, { lock: true });
  const targetTotal =
    opts.amount != null
      ? round2(Decimal.min(breakdown.nonCashRemaining, Decimal.max(0, opts.amount)))
      : breakdown.nonCashRemaining;

  if (!breakdown.nonCashSources.length || !targetTotal.gt(0)) {
    throw new TRPCError({
      code: "CONFLICT",
      message: appErrorMessage({
        what: "تعذّر رد أمانة الأجرة",
        why: !breakdown.feeHeldNet.gt(0)
          ? "أمانة أجرة التوصيل مسددة بالكامل"
          : "مصدر القبض غير النقدي غير محدد",
        doThis: "راجع إيصال قبض الأجرة الأصلي والردود السابقة قبل طلب الرد",
      }),
    });
  }

  const unsupported = breakdown.nonCashSources.find(
    (s) => !SUPPORTED_NONCASH_FEE_REFUND_METHODS.has(s.paymentMethod),
  );
  if (unsupported) {
    throw new TRPCError({
      code: "CONFLICT",
      message: appErrorMessage({
        what: "تعذّر رد أمانة الأجرة غير النقدية تلقائياً",
        why: `وسيلة قبض الأجرة (${unsupported.paymentMethod}) تحتاج مسار تسوية متخصص`,
        doThis: "راجع الإدارة المالية لإتمام التسوية من سجل المقبوضات",
      }),
    });
  }

  const order = (
    await tx
      .select({ customerId: workOrders.customerId })
      .from(workOrders)
      .where(eq(workOrders.id, opts.workOrderId))
      .limit(1)
  )[0];

  const items: Array<{ receiptId: number; amount: string; paymentMethod: string }> = [];
  let remainingTarget = targetTotal;
  for (const source of breakdown.nonCashSources) {
    if (remainingTarget.lte(0)) break;
    const note = `WORK_ORDER_CUSTOMER_REFUND:FEE:${opts.workOrderId}:${Number(source.id)}`;
    const pending = (
      await tx
        .select()
        .from(receipts)
        .where(and(eq(receipts.internalNote, note), eq(receipts.status, "PENDING")))
        .for("update")
        .limit(1)
    )[0];
    if (pending) {
      const pendingAmt = round2(money(pending.amount));
      remainingTarget = round2(Decimal.max(0, remainingTarget.minus(pendingAmt)));
      items.push({
        receiptId: Number(pending.id),
        amount: pending.amount,
        paymentMethod: pending.paymentMethod,
      });
      continue;
    }
    const take = round2(Decimal.min(source.remaining, remainingTarget));
    if (take.lte(0)) continue;
    remainingTarget = round2(remainingTarget.minus(take));
    assertNonPhysicalOutReceipt({
      classification: "NON_CASH_METHOD",
      paymentMethod: source.paymentMethod,
      cashBucket: null,
      approvalStatus: "PENDING_APPROVAL",
      operation: "طلب رد أمانة توصيل أمر شغل غير نقدي",
    });
    const inserted = await tx.insert(receipts).values({
      branchId: opts.branchId,
      workOrderId: opts.workOrderId,
      invoiceId: opts.invoiceId ?? (source.invoiceId != null ? Number(source.invoiceId) : null),
      shiftId: null,
      direction: "OUT",
      amount: toDbMoney(take),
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
    items.push({
      receiptId: extractInsertId(inserted),
      amount: toDbMoney(take),
      paymentMethod: source.paymentMethod,
    });
  }

  if (!items.length) {
    throw new TRPCError({
      code: "CONFLICT",
      message: appErrorMessage({
        what: "تعذّر طلب رد الأجرة",
        why: "أمانة أجرة التوصيل مسددة بالكامل",
        doThis: "راجع إيصالات الرد أو سداد الناقل السابقة",
      }),
    });
  }

  const totalAmount = round2(
    items.reduce((sum, item) => sum.plus(money(item.amount)), money(0)),
  );
  return {
    receiptId: items[0]!.receiptId,
    amount: toDbMoney(totalAmount),
    receiptIds: items.map((item) => item.receiptId),
    items,
  };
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
  const breakdown = await loadWorkOrderFeeHeldBreakdownTx(tx, workOrderId);
  if (!breakdown.cashSources.length) return false;
  const shiftIds = Array.from(
    new Set(
      breakdown.cashSources
        .map((s) => (s.shiftId != null ? Number(s.shiftId) : null))
        .filter((id): id is number => id != null),
    ),
  );
  if (breakdown.cashSources.some((s) => s.shiftId == null)) return true;
  if (!shiftIds.length) return true;
  const shiftRows = await tx
    .select({ id: shifts.id, status: shifts.status, userId: shifts.userId })
    .from(shifts)
    .where(inArray(shifts.id, shiftIds));
  const shiftById = new Map(shiftRows.map((sh) => [Number(sh.id), sh]));
  return breakdown.cashSources.some((s) => {
    const sh = s.shiftId != null ? shiftById.get(Number(s.shiftId)) : undefined;
    return !(sh != null && sh.status === "OPEN" && Number(sh.userId) === Number(actor.id));
  });
}

export async function refundWorkOrderDeliveryFeeHeld(
  tx: Tx,
  opts: RefundWorkOrderFeeHeldOpts,
): Promise<{
  refunded: string;
  pendingRefundRequested?: boolean;
  pendingReceiptIds?: number[];
  pendingAmount?: string;
}> {
  const breakdown = await loadWorkOrderFeeHeldBreakdownTx(tx, opts.workOrderId, { lock: true });
  const targetRefund =
    opts.amount != null
      ? round2(Decimal.min(breakdown.feeHeldNet, Decimal.max(0, opts.amount)))
      : breakdown.feeHeldNet;
  if (!targetRefund.gt(0)) {
    return { refunded: "0.00", pendingRefundRequested: false, pendingReceiptIds: [], pendingAmount: "0.00" };
  }

  const cashRefundTarget = round2(Decimal.min(targetRefund, breakdown.cashRemaining));
  const nonCashTarget = round2(targetRefund.minus(cashRefundTarget));

  let refundedCashD = money(0);
  if (cashRefundTarget.gt(0)) {
    const shiftIds = Array.from(
      new Set(
        breakdown.cashSources
          .map((s) => (s.shiftId != null ? Number(s.shiftId) : null))
          .filter((id): id is number => id != null),
      ),
    );
    const shiftRows = shiftIds.length
      ? await tx
          .select({ id: shifts.id, status: shifts.status, userId: shifts.userId })
          .from(shifts)
          .where(inArray(shifts.id, shiftIds))
      : [];
    const shiftById = new Map(shiftRows.map((sh) => [Number(sh.id), sh]));
    const firstNullOrClosedShiftId =
      breakdown.cashSources.find((s) => {
        const sh = s.shiftId != null ? shiftById.get(Number(s.shiftId)) : undefined;
        return !(sh != null && sh.status === "OPEN" && Number(sh.userId) === opts.actor.userId);
      })?.shiftId ?? null;
    const sameOpenShift =
      breakdown.cashSources.length > 0 &&
      breakdown.cashSources.every((s) => {
        if (s.shiftId == null) return false;
        const sh = shiftById.get(Number(s.shiftId));
        return sh != null && sh.status === "OPEN" && Number(sh.userId) === opts.actor.userId;
      });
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
          message: appErrorMessage({
            what: "تعذّر ردّ أمانة أجرة التوصيل النقديّة",
            why: `ورديّة القبض (#${firstNullOrClosedShiftId ?? "?"}) مغلقة أو مختلفة والمال عاد للخزينة`,
            doThis: "اطلب اعتماد مدير ثانٍ مختلف لإتمام الرد من الدرج الحالي",
          }),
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
      branchId: opts.branchId,
      cashBucket: targetBucket,
      shiftId: targetShiftId,
      amount: cashRefundTarget,
      operation: "رد أمانة أجرة توصيل أمر الشغل",
    });
    const inferredInvId =
      opts.invoiceId ??
      (breakdown.cashSources.find((s) => s.invoiceId != null)?.invoiceId != null
        ? Number(breakdown.cashSources.find((s) => s.invoiceId != null)!.invoiceId)
        : null);
    const feeOut = await tx.insert(receipts).values({
      branchId: opts.branchId,
      shiftId: targetShiftId,
      workOrderId: opts.workOrderId,
      invoiceId: inferredInvId,
      direction: "OUT",
      amount: toDbMoney(cashRefundTarget),
      paymentMethod: "CASH",
      cashBucket: targetBucket,
      status: "COMPLETED",
      partyType: "OTHER",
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
      amount: cashRefundTarget.neg(),
      notes: `${opts.reason} — طلب #${opts.workOrderId}`,
      postingSourceComponents: {
        roleDebits: { COURIER_PAYABLE: cashRefundTarget },
        roleCredits: { [creditRole]: cashRefundTarget },
      },
      postingIntent: createPostingIntent(
        "DELIVERY_FEE_HELD_PAYOUT",
        "DELIVERY_FEE_HELD",
        [debitLine("COURIER_PAYABLE", cashRefundTarget), creditLine(creditRole, cashRefundTarget)],
        {
          roleDebits: { COURIER_PAYABLE: cashRefundTarget },
          roleCredits: { [creditRole]: cashRefundTarget },
        },
      ),
    });
    refundedCashD = cashRefundTarget;
  }

  let pendingReceiptIds: number[] = [];
  let pendingAmount = "0.00";
  let pendingRefundRequested = false;
  if (nonCashTarget.gt(0)) {
    const pendingRes = await requestNoncashWorkOrderFeeRefundTx(tx, {
      ...opts,
      amount: nonCashTarget,
    });
    pendingRefundRequested = true;
    pendingReceiptIds = pendingRes.receiptIds;
    pendingAmount = pendingRes.amount;
  }

  return {
    refunded: toDbMoney(refundedCashD),
    pendingRefundRequested,
    pendingReceiptIds,
    pendingAmount,
  };
}

/** صافي أمانة أجرة الفاتورة المستقلّة (`DLV-FEE-INV-{id}`) مع فصل النقدي عن غير النقدي والردود المعلّقة. */
export async function invoiceFeeHeldStatsTx(
  tx: Tx,
  invoiceId: number,
  opts: { lock?: boolean } = {},
) {
  const baseQ = tx
    .select({
      id: receipts.id,
      direction: receipts.direction,
      amount: receipts.amount,
      paymentMethod: receipts.paymentMethod,
      status: receipts.status,
      approvalStatus: receipts.approvalStatus,
    })
    .from(receipts)
    .where(
      and(
        eq(receipts.invoiceId, invoiceId),
        eq(receipts.referenceNumber, `DLV-FEE-INV-${invoiceId}`),
        inArray(receipts.status, ["COMPLETED", "PENDING"]),
      ),
    )
    .orderBy(asc(receipts.id));
  const allRows = opts.lock ? await baseQ.for("update") : await baseQ;
  const rows = allRows.filter(
    (r) => r.status === "COMPLETED" && r.approvalStatus === "APPROVED",
  );
  const pendingOutNet = round2(
    allRows
      .filter((r) => r.direction === "OUT" && r.status === "PENDING")
      .reduce((sum, r) => sum.plus(money(r.amount)), money(0)),
  );
  const net = round2(
    rows.reduce(
      (sum, r) => (r.direction === "IN" ? sum.plus(money(r.amount)) : sum.minus(money(r.amount))),
      money(0),
    ),
  );
  if (!net.gt(0)) {
    return {
      net: money(0),
      cashNet: money(0),
      nonCashNet: money(0),
      pendingOutNet,
      remainingNet: money(0),
    };
  }
  const outByMethod = new Map<string, Decimal>();
  for (const r of rows) {
    if (r.direction !== "OUT") continue;
    const m = String(r.paymentMethod ?? "CASH");
    outByMethod.set(m, round2((outByMethod.get(m) ?? money(0)).plus(money(r.amount))));
  }
  const inRemaining: Array<typeof rows[number] & { remaining: Decimal }> = [];
  for (const src of rows.filter((r) => r.direction === "IN")) {
    const m = String(src.paymentMethod ?? "CASH");
    const prior = outByMethod.get(m) ?? money(0);
    const amt = money(src.amount);
    const offset = Decimal.min(amt, prior);
    outByMethod.set(m, round2(prior.minus(offset)));
    const rem = round2(amt.minus(offset));
    if (rem.gt(0)) inRemaining.push({ ...src, remaining: rem });
  }
  let unalloc = round2(Array.from(outByMethod.values()).reduce((s, v) => s.plus(v), money(0)));
  for (const src of inRemaining) {
    if (unalloc.lte(0)) break;
    const offset = Decimal.min(src.remaining, unalloc);
    src.remaining = round2(src.remaining.minus(offset));
    unalloc = round2(unalloc.minus(offset));
  }
  const active = inRemaining.filter((s) => s.remaining.gt(0));
  const cashNet = round2(
    active.filter((s) => s.paymentMethod === "CASH").reduce((s, r) => s.plus(r.remaining), money(0)),
  );
  const nonCashNet = round2(
    active.filter((s) => s.paymentMethod !== "CASH").reduce((s, r) => s.plus(r.remaining), money(0)),
  );
  const remainingNet = round2(Decimal.max(0, net.minus(pendingOutNet)));
  return {
    net,
    cashNet,
    nonCashNet,
    pendingOutNet,
    remainingNet,
  };
}

/** صرف أمانة أجرة الفاتورة النقديّة (`DLV-FEE-INV-{id}`) مباشرةً عند تعذّر مسار الإرسال الموحّد لوجود طلب ردّ غير نقدي معلّق. */
export async function refundInvoiceCashFeeDirectTx(
  tx: Tx,
  params: {
    invoiceId: number;
    branchId: number;
    shiftId: number;
    amount: Decimal;
    actorUserId: number;
    approvedByManagerId?: number | null;
    reason: string;
  },
): Promise<number> {
  const { invoiceId, branchId, shiftId, amount, actorUserId, approvedByManagerId, reason } = params;
  await assertCashOutAvailable(tx, {
    branchId,
    cashBucket: "DRAWER",
    shiftId,
    amount,
    operation: "رد أمانة أجرة توصيل الفاتورة",
  });
  const feeOut = await tx.insert(receipts).values({
    branchId,
    shiftId,
    invoiceId,
    direction: "OUT",
    amount: toDbMoney(amount),
    paymentMethod: "CASH",
    cashBucket: "DRAWER",
    status: "COMPLETED",
    approvalStatus: "APPROVED",
    partyType: "OTHER",
    referenceNumber: `DLV-FEE-INV-${invoiceId}`,
    description: reason,
    createdBy: actorUserId,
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
    amount: amount.neg(),
    notes: reason,
    postingSourceComponents: {
      roleDebits: { COURIER_PAYABLE: amount },
      roleCredits: { CASH: amount },
    },
    postingIntent: createPostingIntent(
      "DELIVERY_FEE_HELD_PAYOUT",
      "DELIVERY_FEE_HELD",
      [debitLine("COURIER_PAYABLE", amount), creditLine("CASH", amount)],
      {
        roleDebits: { COURIER_PAYABLE: amount },
        roleCredits: { CASH: amount },
      },
    ),
  });
  return feeOutId;
}
