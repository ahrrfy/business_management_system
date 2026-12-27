import { activeDeliveryInvoiceIdsTx } from "../delivery/guards";
import { syncInvoiceSadaqahInTx } from "../zakatSadaqah/invoiceHook";
/** Locked single-invoice allocation kernel. Generic receipts use the persisted
 * FIFO portions in customerReceiptSettlement.ts; explicitly selected invoices
 * retain their strict remaining-amount guard. No cash, GL or AR is posted here.
 */
import { createHash } from "node:crypto";
import { getInvoiceBadDebtWriteOffTotalTx } from "../commissions/badDebtWriteOff";
import { TRPCError } from "@trpc/server";
import { appErrorMessage } from "@shared/errors";
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import Decimal from "decimal.js";
import { invoices, installmentPlans, receipts } from "../../../drizzle/schema";
import {
  fulfillmentChargePayments,
  fulfillmentCharges,
} from "../../../drizzle/fulfillmentSchema";
import type { Tx } from "../../db";
import { isDeadInvoice } from "@shared/predicates";
import { computeInvoiceStatus } from "../ledgerService";
import { money, toDbMoney } from "../money";
import { mixedAwarePaymentMethod } from "../sale/payment";
import { collectInvoiceChargesInTx } from "../fulfillment/charges";
import { applyInstallmentReceiptEffectTx, lockInstallmentPlanTx, type InstallmentReceiptEffect } from "../installment/receiptAllocations";

export interface VoucherInvoiceAllocationInput {
  installmentEffect?: InstallmentReceiptEffect;
  invoiceId: number;
  /** معرّف إيصال السند الحالي لتوثيق/استعادة حصّة الأجور الإضافية عند عكس سند ردّ العميل. */
  voucherReceiptId?: number | null;
  /** مبلغ السند (موجب دائماً). */
  amount: Decimal;
  /** IN = قبضٌ يزيد المدفوع · OUT = ردٌّ للعميل ينقصه. */
  direction: "IN" | "OUT";
  /** طريقة السند — تُكتب على الفاتورة فقط إن كانت فارغة (لا تدهس عربوناً سابقاً). */
  paymentMethod?: string | null;
  /** معرف الفرع التابع له السند — لمنع سداد فواتير الفروع الأخرى بدون مقاصة معتمدة (VULN-FIN-02). */
  voucherBranchId?: number | null;
  /** إذن تجاوز صريح للمقاصة بين الفروع عبر بروتوكول نظامي معتمد. */
  allowInterBranchClearing?: boolean;
  /**
   * وضع الاعتماد المرن (EDGE-FIN-01):
   * إذا كانت الفاتورة مسددة مسبقاً أو ملغاة أو لا تكفي لاستيعاب كامل المبلغ،
   * لا يرمي خطأً يعطل الاعتماد بل يعيد { allocated: false } لفك ربط الفاتورة وقيد المبلغ على حساب العميل.
   */
  gracefulSettledInvoice?: boolean;
  /** Trusted inverse of an actual OUT; restores paid even on a terminal invoice. */
  restoreReversedRefund?: boolean;
}

export interface VoucherInvoiceAllocationResult {
  paidAmount: string;
  status: string;
  allocated: boolean;
  unallocatedReason?: "DEAD_INVOICE" | "ALREADY_SETTLED" | "EXCEEDS_REMAINING" | "EXCEEDS_PAID" | "DELIVERY_ACTIVE";
}

/**
 * يُطبّق (أو يعكس) تخصيص سندٍ على فاتورة تحت قفل الصفّ. يُستدعى **داخل** معاملة السند
 * القائمة فيبقى الأثر ذرّياً مع الإيصال والقيد ورصيد العميل.
 */
export async function allocateVoucherToInvoiceTx(
  tx: Tx,
  input: VoucherInvoiceAllocationInput,
): Promise<VoucherInvoiceAllocationResult> {
  const inv = (
    await tx.select().from(invoices).where(eq(invoices.id, input.invoiceId)).for("update").limit(1)
  )[0];
  if (!inv) {
    throw new TRPCError({ code: "NOT_FOUND", message: "الفاتورة المرتبطة غير موجودة" });
  }

  // تحقق مطابقة الفرع (VULN-FIN-02): منع سداد فاتورة فرع آخر بسند قبض محلي
  // يُستثنى الإنقاص (عكس/إلغاء سند قائم) أو عند طلب مقاصة صريحة معتمدة
  if (
    input.voucherBranchId != null &&
    Number(inv.branchId) !== Number(input.voucherBranchId) &&
    input.direction === "IN" &&
    !input.allowInterBranchClearing
  ) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "لا يمكن سداد فاتورة فرع آخر بسند قبض محلي",
        why: `الفاتورة #${inv.id} تتبع الفرع (${inv.branchId}) ولا يمكن سدادها بسند صادر من الفرع (${input.voucherBranchId})`,
        doThis: "سدّد الفاتورة من فرعها الأصلي أو استخدم مقاصة تسوية بين الفروع المعتمدة",
      }),
    });
  }

  // اتجاه الأثر: القبض يزيد المدفوع، والردّ/الإلغاء ينقصه.
  const isCredit = input.direction === "IN";
  if ((await activeDeliveryInvoiceIdsTx(tx, [inv.id])).has(inv.id)) {
    if (isCredit && input.gracefulSettledInvoice) return { paidAmount: inv.paidAmount, status: inv.status, allocated: false, unallocatedReason: "DELIVERY_ACTIVE" };
    throw new TRPCError({ code: "PRECONDITION_FAILED", message: appErrorMessage({
      what: "تعذر تخصيص سند عام لفاتورة توصيل نشطة",
      why: "للإرسالية عهدة تحصيل وتوريد مستقلة، حتى عند ثبوت وصول الطرد",
      doThis: "استخدم تحصيل الإرسالية أو أكمل إلغاء إسنادها من مسار التوصيل؛ السند العام يسدد الفواتير المؤهلة فقط",
    }) });
  }
  const paid = money(inv.paidAmount);
  const net = money(inv.total).minus(money(inv.returnedTotal ?? "0"));

  // الحالة النهائية تُفحص عند التخصيص لا عند الإنشاء وحده: بين طلبِ سندٍ واعتماده قد تُلغى
  // الفاتورة أو تُصحَّح، فيصير تخصيصُ المال لها نسبةً لمستندٍ ميت.
  // ⚠️ **الإنقاص مُستثنى دائماً**: هو ردٌّ أو عكسُ سندٍ مُلغى، ويجب أن يبقى ممكناً مهما صارت
  // حالة الفاتورة — وإلّا احتُجز مالٌ مخصَّصٌ لفاتورةٍ ماتت بلا أيّ مخرج (نقضٌ للمبدأ الحاكم:
  // كل مالٍ محتجَز يلزمه مسار خروجٍ ممكنٌ دائماً).
  if (isCredit && isDeadInvoice(inv) && !input.restoreReversedRefund) {
    if (input.gracefulSettledInvoice) {
      return {
        paidAmount: inv.paidAmount,
        status: inv.status,
        allocated: false,
        unallocatedReason: "DEAD_INVOICE",
      };
    }
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "لا يمكن تخصيص السند لفاتورة ملغاة أو مرتجعة أو مستبدَلة بمصحّحة",
    });
  }

  // XR-02: ضمّ الأجور الإضافية المعتمدة/المكتملة غير المسدّدة على الفاتورة لحساب المتبقّي القابل للتحصيل
  const invoiceCharges = await tx
    .select()
    .from(fulfillmentCharges)
    .where(
      and(
        eq(fulfillmentCharges.invoiceId, inv.id),
        inArray(fulfillmentCharges.status, ["APPROVED", "COMPLETED"]),
      ),
    )
    .orderBy(asc(fulfillmentCharges.id))
    .for("update");

  const priorWrittenOff =
    isCredit && !input.restoreReversedRefund
      ? await getInvoiceBadDebtWriteOffTotalTx(tx, inv.id)
      : money(0);
  const goodsRemaining = Decimal.max(0, net.minus(paid).minus(priorWrittenOff));
  const openCharges = invoiceCharges
    .map((ch) => ({
      row: ch,
      remaining: Decimal.max(0, money(ch.amount).minus(money(ch.paidAmount))),
    }))
    .filter((ch) => ch.remaining.gt(0));
  const chargesRemaining = openCharges.reduce(
    (sum, ch) => sum.plus(ch.remaining),
    money(0),
  );
  const netPaidOnCharges = invoiceCharges.reduce(
    (sum, ch) =>
      sum.plus(
        Decimal.max(0, money(ch.paidAmount).minus(money(ch.refundedAmount))),
      ),
    money(0),
  );

  let goodsDelta = input.amount;

  if (isCredit && input.restoreReversedRefund) {
    let restoredToCharges = money(0);
    const reversedOutReceiptId =
      input.installmentEffect?.reverseEffectReceiptId ??
      input.installmentEffect?.sourceReceiptId ??
      null;
    if (reversedOutReceiptId != null && invoiceCharges.length > 0) {
      const [outReceipt] = await tx
        .select({ internalNote: receipts.internalNote })
        .from(receipts)
        .where(eq(receipts.id, Number(reversedOutReceiptId)))
        .limit(1);
      const markerMatch = outReceipt?.internalNote?.match(
        /\[CHARGE_REFUND_ALLOC:(\[[^\]]*\])\]/,
      );
      if (markerMatch?.[1]) {
        try {
          const parsed = JSON.parse(markerMatch[1]) as Array<{
            chargeId?: number;
            amount?: string;
          }>;
          if (Array.isArray(parsed)) {
            let remRestore = input.amount;
            for (const entry of parsed) {
              if (!remRestore.gt(0)) break;
              const ch = invoiceCharges.find(
                (c) => Number(c.id) === Number(entry?.chargeId),
              );
              if (!ch || !entry?.amount) continue;
              const maxRoom = Decimal.max(
                0,
                money(ch.amount).minus(money(ch.paidAmount)),
              );
              const restoreAmt = Decimal.min(
                remRestore,
                Decimal.min(money(entry.amount), maxRoom),
              );
              if (!restoreAmt.gt(0)) continue;
              const nextChPaid = money(ch.paidAmount).plus(restoreAmt);
              await tx
                .update(fulfillmentCharges)
                .set({
                  paidAmount: toDbMoney(nextChPaid),
                  version: ch.version + 1,
                })
                .where(eq(fulfillmentCharges.id, ch.id));
              ch.paidAmount = toDbMoney(nextChPaid);
              ch.version += 1;
              restoredToCharges = restoredToCharges.plus(restoreAmt);
              remRestore = remRestore.minus(restoreAmt);
            }
          }
        } catch {
          // Malformed marker falls back safely to goodsDelta.
        }
      }
    }
    goodsDelta = Decimal.max(0, input.amount.minus(restoredToCharges));
  } else if (isCredit && !input.restoreReversedRefund) {
    const remaining = goodsRemaining.plus(chargesRemaining);
    if (input.amount.gt(remaining)) {
      if (input.gracefulSettledInvoice) {
        return {
          paidAmount: inv.paidAmount,
          status: inv.status,
          allocated: false,
          unallocatedReason: remaining.lte(0) ? "ALREADY_SETTLED" : "EXCEEDS_REMAINING",
        };
      }
      throw new TRPCError({
        code: "BAD_REQUEST",
        message:
          `مبلغ السند (${input.amount.toFixed(2)}) يتجاوز المتبقّي على الفاتورة ` +
          `(${remaining.gt(0) ? remaining.toFixed(2) : "0.00"}). اترك الربط بالفاتورة فارغاً ` +
          `لقيده على حساب العميل، أو قسّمه على فواتيره.`,
      });
    }
    goodsDelta = Decimal.min(input.amount, goodsRemaining);
    const chargesPortion = input.amount.minus(goodsDelta);
    if (chargesPortion.gt(0)) {
      let remCharge = chargesPortion;
      const chargeAllocations: Array<{ chargeId: number; amount: string }> = [];
      for (const target of openCharges) {
        if (!remCharge.gt(0)) break;
        const take = Decimal.min(remCharge, target.remaining);
        if (!take.gt(0)) continue;
        chargeAllocations.push({
          chargeId: target.row.id,
          amount: toDbMoney(take),
        });
        remCharge = remCharge.minus(take);
      }
      const effectiveReceiptId =
        input.installmentEffect?.effectReceiptId ??
        input.installmentEffect?.sourceReceiptId ??
        null;
      const hashSeed = `${inv.id}:${effectiveReceiptId ?? "no-rcpt"}:${input.installmentEffect?.effectKey ?? ""}:${toDbMoney(paid)}:${toDbMoney(chargesPortion)}`;
      const sourceHash = createHash("sha256").update(hashSeed).digest("hex");
      await collectInvoiceChargesInTx(
        tx,
        {
          branchId: Number(inv.branchId),
          invoiceId: inv.id,
          customerId: inv.customerId,
          clientRequestId: `VOUCHER-ALLOC:${inv.id}:${sourceHash.slice(0, 24)}`,
          sourceHash,
          paymentIndex: 0,
          allocations: chargeAllocations,
          existingVoucherAllocation: {
            receiptId: effectiveReceiptId,
            allowInterBranchClearing: input.allowInterBranchClearing,
          },
        },
        {
          userId: Number(inv.createdBy ?? 1),
          branchId: Number(inv.branchId),
          role: "admin",
        },
      );
    }
  } else if (!isCredit) {
    // الإنقاص لا يُنزل المدفوع تحت الصفر (يشمل عكس سندٍ خصّص جزءاً أو كلاً للأجور الإضافية).
    const totalPaidRecoverable = paid.plus(netPaidOnCharges);
    if (input.amount.gt(totalPaidRecoverable)) {
      if (input.gracefulSettledInvoice) {
        return {
          paidAmount: inv.paidAmount,
          status: inv.status,
          allocated: false,
          unallocatedReason: "EXCEEDS_PAID",
        };
      }
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: `المبلغ (${input.amount.toFixed(2)}) يتجاوز المدفوع على الفاتورة (${totalPaidRecoverable.toFixed(2)}).`,
      });
    }
    const reverseReceiptId =
      input.installmentEffect?.reverseEffectReceiptId ?? null;
    let chargeReversalNeed =
      reverseReceiptId != null
        ? input.amount
        : Decimal.max(0, input.amount.minus(paid));
    let reversedFromCharges = money(0);
    const reversedChargePortions: Array<{ chargeId: number; amount: string }> = [];
    if (chargeReversalNeed.gt(0) && invoiceCharges.length > 0) {
      if (reverseReceiptId != null) {
        const linkedPayments = await tx
          .select()
          .from(fulfillmentChargePayments)
          .where(
            and(
              inArray(
                fulfillmentChargePayments.chargeId,
                invoiceCharges.map((c) => c.id),
              ),
              eq(fulfillmentChargePayments.receiptId, reverseReceiptId),
              eq(fulfillmentChargePayments.kind, "COLLECTION"),
            ),
          )
          .orderBy(desc(fulfillmentChargePayments.id))
          .for("update");
        for (const lp of linkedPayments) {
          if (!chargeReversalNeed.gt(0)) break;
          const ch = invoiceCharges.find((c) => c.id === lp.chargeId);
          if (!ch) continue;
          const netChPaid = Decimal.max(
            0,
            money(ch.paidAmount).minus(money(ch.refundedAmount)),
          );
          const undo = Decimal.min(
            chargeReversalNeed,
            Decimal.min(money(lp.amount), netChPaid),
          );
          if (!undo.gt(0)) continue;
          const nextChPaid = money(ch.paidAmount).minus(undo);
          await tx
            .update(fulfillmentCharges)
            .set({
              paidAmount: toDbMoney(nextChPaid),
              version: ch.version + 1,
            })
            .where(eq(fulfillmentCharges.id, ch.id));
          ch.paidAmount = toDbMoney(nextChPaid);
          ch.version += 1;
          reversedFromCharges = reversedFromCharges.plus(undo);
          chargeReversalNeed = chargeReversalNeed.minus(undo);
          reversedChargePortions.push({ chargeId: ch.id, amount: toDbMoney(undo) });
        }
      }
      const residualChargeNeed = Decimal.max(
        0,
        input.amount.minus(reversedFromCharges).minus(paid),
      );
      if (residualChargeNeed.gt(0)) {
        let remUndo = residualChargeNeed;
        for (const ch of [...invoiceCharges].reverse()) {
          if (!remUndo.gt(0)) break;
          const netChPaid = Decimal.max(
            0,
            money(ch.paidAmount).minus(money(ch.refundedAmount)),
          );
          const undo = Decimal.min(remUndo, netChPaid);
          if (!undo.gt(0)) continue;
          const nextChPaid = money(ch.paidAmount).minus(undo);
          await tx
            .update(fulfillmentCharges)
            .set({
              paidAmount: toDbMoney(nextChPaid),
              version: ch.version + 1,
            })
            .where(eq(fulfillmentCharges.id, ch.id));
          ch.paidAmount = toDbMoney(nextChPaid);
          ch.version += 1;
          reversedFromCharges = reversedFromCharges.plus(undo);
          remUndo = remUndo.minus(undo);
          reversedChargePortions.push({ chargeId: ch.id, amount: toDbMoney(undo) });
        }
      }
    }
    if (
      reversedChargePortions.length > 0 &&
      input.voucherReceiptId != null &&
      reverseReceiptId == null
    ) {
      const [curOutReceipt] = await tx
        .select({ internalNote: receipts.internalNote })
        .from(receipts)
        .where(eq(receipts.id, Number(input.voucherReceiptId)))
        .limit(1);
      const allocTag = `[CHARGE_REFUND_ALLOC:${JSON.stringify(reversedChargePortions)}]`;
      const nextNote = curOutReceipt?.internalNote
        ? `${curOutReceipt.internalNote}\n${allocTag}`
        : allocTag;
      await tx
        .update(receipts)
        .set({ internalNote: nextNote })
        .where(eq(receipts.id, Number(input.voucherReceiptId)));
    }
    goodsDelta = Decimal.max(0, input.amount.minus(reversedFromCharges));
  }

  if (isCredit && input.gracefulSettledInvoice && input.installmentEffect?.selectedLineId != null) {
    const [plan] = await tx.select({ id: installmentPlans.id }).from(installmentPlans)
      .where(eq(installmentPlans.activeInvoiceGuard, inv.id)).for("share");
    const state = plan ? await lockInstallmentPlanTx(tx, plan.id, true) : null;
    const line = state?.lines.find(row => row.id === input.installmentEffect!.selectedLineId);
    if (!line || goodsDelta.gt(line.remaining))
      return { paidAmount: inv.paidAmount, status: inv.status, allocated: false, unallocatedReason: "EXCEEDS_REMAINING" };
  }
  const newPaid = isCredit ? paid.plus(goodsDelta) : paid.minus(goodsDelta);
  /**
   * ⭐ **المستند الميت يبقى ميتاً** (تدقيق ١/٩/٢٦).
   * `computeInvoiceStatus` تُنتج PENDING/PARTIALLY_PAID/PAID **حصراً** — لا تعرف RETURNED ولا
   * CANCELLED ولا SUPERSEDED. وبما أنّ الإنقاص (`direction="OUT"`) مُستثنى عمداً من حارس
   * المستند الميت أعلاه (ولمالٍ محتجَزٍ مسارُ خروجٍ دائماً)، كان عكسُ سندٍ على فاتورةٍ
   * **مُرتجَعةٍ بالكامل** يكتب عليها PAID فيُحييها: تعود «مدفوعة» في كل شاشةٍ وتقريرٍ
   * وطباعةٍ ورسالة واتساب، **وتنطفئ معها كلّ حرّاس `isDeadInvoiceStatus`** فيصير ممكناً
   * فتحُ طلب إلغاءٍ أو تصحيحٍ أو استبدالٍ عليها وربطُ سندٍ جديدٍ بها.
   * الحالة النهائية ملكُ مسارها الذي أنشأها (`returnService`/`cancel`/`correct`) لا مسار السداد.
   */
  const status = isDeadInvoice(inv)
    ? inv.status
    : computeInvoiceStatus(inv.total, toDbMoney(newPaid), inv.returnedTotal ?? "0");

  await tx
    .update(invoices)
    .set({
      paidAmount: toDbMoney(newPaid),
      status,
      ...(isCredit
        ? {
            paymentDate: new Date(),
            ...(input.paymentMethod
              ? { paymentMethod: mixedAwarePaymentMethod(inv.paymentMethod, input.paymentMethod) }
              : {}),
          }
        : {}),
    })
    .where(eq(invoices.id, input.invoiceId));

  if (input.installmentEffect && goodsDelta.gt(0)) {
    await applyInstallmentReceiptEffectTx(tx, inv, goodsDelta, input.installmentEffect);
  }
  await syncInvoiceSadaqahInTx(tx, input.invoiceId, null);
  return { paidAmount: toDbMoney(newPaid), status, allocated: true };
}
