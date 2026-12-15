/**
 * منفّذو **عكس تسليم أمر الشغل** — قيدُ البيع الخدميّ وردُّ المقبوضات مصدراً مصدراً.
 *
 * نُقل المنطقُ حرفياً من `workOrder/reverseDelivery.ts` ليمرّ بمحرّك العكس (ق٧، م٢): الخدمةُ
 * تُبقي حرّاسَها (النسخة · SOD · الإرسالية المستقرّة · الفترة · تطابقُ الخطّة) وأقفالَها وحالةَ
 * المستند (فاتورة/أمر/إرسالية/أحداث/تدقيق)، وتُفوّض **الأثرَ الماليّ** إلى هنا:
 *
 *  · `LEDGER_ENTRY` — قيدُ SALE الخدميّ (SALES_FLEX + WIP/COGS + إغلاقُ العربون) يُعكَس بقيد RETURN
 *    `RETURN_SALE_FLEX_WORKORDER` بمفتاحٍ ثابت `WO-REVERSE:<wo>:<inv>`، ومع الإقفال (لا إعادة
 *    فتح) تُهدَر الخامةُ من WIP إلى LOSSES بقيد ADJUST `WO-REVERSE-WASTE:…` — لا حركةَ مخزون
 *    (المادّة استُهلكت عند البدء، وإعادتها تُنشئ مخزوناً وهمياً).
 *  · `PAID_AMOUNT` — لكلّ **مصدر قبضٍ** أثرٌ مستقلّ (إيصالُ IN بهويّته)، وردُّه بحسب خطّته:
 *    نقدٌ فوريّ من درج استقبالٍ مقفول، وغيرُ النقد سندٌ معلَّق باعتماد المالك (`LEFT_OPEN` بإعلان).
 *  · `CUSTOMER_BALANCE` — المنفّذُ العامّ (إسقاطُ غير المسدَّد من ذمّة العميل).
 *
 * ⛔ لا `Number` على مال، ولا قفلَ درجٍ هنا — الخدمةُ تقفله أوّلاً (ترتيبُ الأقفال قرارُها).
 */
import { TRPCError } from "@trpc/server";
import Decimal from "decimal.js";

import { appErrorMessage } from "@shared/errors";
import { addQuantities, isQuantity, quantityDecimal } from "@shared/quantity";
import { splitWorkOrderMaterialValue } from "@shared/workOrderMaterialCost";

import { and, eq } from "drizzle-orm";
import { invoices, orderPayments, receipts, workOrderMaterials, workOrders } from "../../../../drizzle/schema";
import { extractInsertId } from "../../../lib/insertId";
import { createPostingIntent, creditLine, debitLine } from "../../accounting/postingEngine";
import { assertCashOutAvailable, assertNonPhysicalOutReceipt, assertTreasuryOutException } from "../../cash/cashAvailability";
import { appendDeliveryLedgerEntry } from "../../delivery/lifecycle";
import { deliveryCustodyReturnIntent } from "../../delivery/posting";
import { lockEconomicInventoryScope, readEconomicVariant } from "../../inventory/economicOwnership";
import { applyValuedInboundMovement } from "../../inventoryService";
import { adjustDeliveryBalance, postEntry } from "../../ledgerService";
import { money, round2, toDbMoney } from "../../money";
import { paymentAssetRole } from "../../sale/paymentPosting";
import type {
  ReverseDeliveryMaterialDecision,
  WorkOrderRefundSourcePlan,
} from "../../workOrder/reverseDelivery";
import type { EffectExecutor, ExecutionOutcome, ReversalRun } from "../types";

export type WorkOrderRow = typeof workOrders.$inferSelect;
export type WorkOrderInvoiceRow = typeof invoices.$inferSelect;

export interface WorkOrderShortfallCustodyPlan {
  consignmentId: number;
  remittanceId?: number | null;
  partyId: number;
  branchId: number;
  amount: Decimal;
}

/** سياقُ تشغيلة عكس التسليم — تكتبه الخدمةُ قبل `reverse()` ويقرأه المنفّذون. */
export interface WorkOrderDeliveryContext {
  wo: WorkOrderRow;
  inv: WorkOrderInvoiceRow;
  /** صافي المقبوض بعد الردود المنفَّذة، والردودُ المنفَّذة سلفاً — من أدلّة IN/OUT لا من رأس الفاتورة. */
  netPaid: Decimal;
  completedOut: Decimal;
  /** خطّةُ الردّ المطابِقة للمقبوضات (مُطبَّعة ومرتّبة). */
  plans: readonly WorkOrderRefundSourcePlan[];
  /** عجزُ التوصيل غير النقديّ المفتوح على المندوب (مقفول ومُحقَّق بـ FIFO قبل تشغيل المحرّك). */
  shortfallCustody?: WorkOrderShortfallCustodyPlan | null;
  /** درجُ الاستقبال المقفول للردود النقديّة — `null` حين لا ردَّ نقديّاً أو حين المصدرُ الخزينة. */
  cashShiftId: number | null;
  /**
   * مصدرُ النقد المقفول في الخدمة: درجُ استقبالٍ أو **الخزينة** (حين لا وردية استقبال مفتوحة —
   * استثناء `WORK_ORDER_REVERSE_DELIVERY_COMPENSATION`، م٢ ق١٠). `null` حين لا ردَّ نقديّاً.
   */
  cashBucket: "DRAWER" | "TREASURY" | null;
  approvedControlRequestId: number;
  reopen: boolean;
  /** عند إعادة الفتح: إبقاء المقبوضات كأمانة عربون (`OTHER_LIABILITY`) بدلاً من صرف ردّ نقدي/بطاقة من الدرج. */
  preserveDepositAsLiability?: boolean;
  /** قرارات مصير الخامات الاختيارية عند الإقفال النهائي (`reopen = false`). عند غيابها يُعتمد الهدر الكامل افتراضياً (`TRAP-07`). */
  materials?: readonly ReverseDeliveryMaterialDecision[];
  reason: string;
}

export interface WorkOrderRefundRunState {
  immediateCashRefund: Decimal;
  pendingRefundReceiptIds: number[];
}

const CONTEXT_KEY = "workOrderDelivery";
const REFUND_KEY = "workOrderRefund";

export function writeWorkOrderDeliveryContext(run: ReversalRun, ctx: WorkOrderDeliveryContext): void {
  run.state.set(CONTEXT_KEY, ctx);
}

export function readWorkOrderDeliveryContext(run: ReversalRun): WorkOrderDeliveryContext {
  const ctx = run.state.get(CONTEXT_KEY) as WorkOrderDeliveryContext | undefined;
  if (!ctx) throw new Error("reversal: سياقُ عكس تسليم أمر الشغل غائبٌ عن التشغيلة");
  return ctx;
}

export function readWorkOrderRefundState(run: ReversalRun): WorkOrderRefundRunState {
  return (run.state.get(REFUND_KEY) as WorkOrderRefundRunState | undefined) ?? { immediateCashRefund: new Decimal(0), pendingRefundReceiptIds: [] };
}

/** الأرقامُ الحاكمة لقيد العكس — مشتقّةٌ من السياق مرّةً واحدة (تشاركها الخدمةُ في حالة المستند). */
export function workOrderDeliveryFigures(ctx: WorkOrderDeliveryContext) {
  const total = round2(money(ctx.inv.total));
  const materialsCost = round2(money(ctx.wo.materialsCost ?? "0"));
  const rawDeposit = money(ctx.wo.deposit ?? "0");
  const depositClosed = round2(rawDeposit.lt(total) ? rawDeposit : total);
  // رصيد العميل المخزّن يعكس أصل المقبوض قبل ردوده + عجز التوصيل المفتوح الذي سيُعكَس الآن
  // بقيد DELIVERY_RETURN_CUSTODY؛ أمّا الجزء الذي سدّده المندوب سلفاً للمتجر فيبقى رصيداً دائناً
  // للعميل حتى يُردّ له لاحقاً كي يتطابق AR في الدفتر المزدوج مع reconcileCustomerBalances.
  const reversedShortfall = round2(ctx.shortfallCustody?.amount ?? money(0));
  const grossPaidBeforeRefunds = round2(
    ctx.netPaid.plus(ctx.completedOut).plus(reversedShortfall),
  );
  const unpaid = round2(total.minus(grossPaidBeforeRefunds));
  const safeUnpaid = unpaid.lt(0) ? money(0) : unpaid;
  return { total, materialsCost, depositClosed, safeUnpaid };
}

/** قيدُ البيع الخدميّ: RETURN بمفتاحٍ ثابت + هدرُ الخامة عند الإقفال. */
export const workOrderDeliveryLedgerExecutor: EffectExecutor = async (tx, effects, run) => {
  const ctx = readWorkOrderDeliveryContext(run);
  const { total, materialsCost, depositClosed } = workOrderDeliveryFigures(ctx);
  const workOrderId = Number(ctx.wo.id);
  const invoiceId = Number(ctx.inv.id);
  const outcomes: ExecutionOutcome[] = [];
  for (const effect of effects) {
    const reverseLines = [debitLine("SALES_FLEX", total), creditLine("AR", total)];
    const roleDebits: Record<string, Decimal> = { SALES_FLEX: total };
    const roleCredits: Record<string, Decimal> = { AR: total };
    if (materialsCost.gt(0)) {
      reverseLines.push(debitLine("WORK_IN_PROGRESS", materialsCost), creditLine("COGS", materialsCost));
      roleDebits.WORK_IN_PROGRESS = materialsCost;
      roleCredits.COGS = materialsCost;
    }
    if (depositClosed.gt(0)) {
      reverseLines.push(debitLine("AR", depositClosed), creditLine("OTHER_LIABILITY", depositClosed));
      roleDebits.AR = depositClosed;
      roleCredits.OTHER_LIABILITY = depositClosed;
    }
    const reverseSource = { roleDebits, roleCredits };
    await postEntry(tx, {
      entryType: "RETURN",
      dedupeKey: `WO-REVERSE:${workOrderId}:${invoiceId}`,
      branchId: Number(ctx.wo.branchId), invoiceId, customerId: ctx.wo.customerId ?? null,
      revenue: total.neg(), cost: materialsCost.neg(),
      profit: round2(total.minus(materialsCost)).neg(), amount: total.neg(),
      notes: `عكس تسليم أمر الشغل ${ctx.wo.orderNumber} — ${ctx.reason}`,
      postingIntent: createPostingIntent("RETURN_SALE_FLEX_WORKORDER", "RETURN", reverseLines, reverseSource),
      postingSourceComponents: reverseSource,
    });
    let wastedCost = !ctx.reopen ? materialsCost : money(0);
    let returnedCost = money(0);
    if (!ctx.reopen && ctx.materials && ctx.materials.length > 0) {
      const mats = await tx
        .select()
        .from(workOrderMaterials)
        .where(eq(workOrderMaterials.workOrderId, workOrderId));
      mats.sort((a, b) => Number(a.variantId) - Number(b.variantId));

      const known = new Map(mats.map((m) => [Number(m.id), Number(m.baseQuantity)]));
      const decisions = new Map<number, { returnBase: number; wasteBase: number }>();
      for (const d of ctx.materials) {
        const id = Number(d.workOrderMaterialId);
        const consumed = known.get(id);
        if (consumed == null) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: appErrorMessage({
              what: `تعذّر عكس تسليم طلب الخدمة ${ctx.wo.orderNumber}`,
              why: `قرار الخامة يذكر السطر رقم ${id} وهو ليس من أسطر خامة هذا الأمر`,
              doThis: "حدّث صفحة أمر الشغل وافتح نافذة عكس التسليم من جديد",
            }),
          });
        }
        if (decisions.has(id)) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: appErrorMessage({
              what: `تعذّر عكس تسليم طلب الخدمة ${ctx.wo.orderNumber}`,
              why: `سطر الخامة ${id} له قراران مكرّران في الطلب نفسه`,
              doThis: "اترك قراراً واحداً لكلّ سطر خامة",
            }),
          });
        }
        const ret = Number(d.returnBase);
        const waste = Number(d.wasteBase);
        if (!isQuantity(ret) || !isQuantity(waste) || ret < 0 || waste < 0) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: appErrorMessage({
              what: `تعذّر عكس تسليم طلب الخدمة ${ctx.wo.orderNumber}`,
              why: `كمّيات سطر الخامة ${id} غير صالحة (راجع ${d.returnBase} · هدر ${d.wasteBase})`,
              doThis: "أدخل كميات غير سالبة للراجع والهدر بالوحدة الأساس",
            }),
          });
        }
        const declared = quantityDecimal(ret).plus(waste);
        if (!declared.eq(consumed)) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: appErrorMessage({
              what: `تعذّر عكس تسليم طلب الخدمة ${ctx.wo.orderNumber}`,
              why: `مجموع الراجع والهدر (${declared.toString()}) لا يساوي المستهلك (${consumed}) في السطر ${id}`,
              doThis: `اضبط الرقمين حتى يبلغ مجموعهما ${consumed} بالضبط`,
            }),
          });
        }
        decisions.set(id, { returnBase: ret, wasteBase: waste });
      }
      if (mats.some((m) => !decisions.has(Number(m.id)))) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: appErrorMessage({
            what: `تعذّر عكس تسليم طلب الخدمة ${ctx.wo.orderNumber}`,
            why: "قرار الخامات غير مكتمل لجميع أسطر الأمر",
            doThis: "حدّد لكل سطر خامة كم يعود للمخزون وكم يُسجّل هدراً",
          }),
        });
      }

      const variantIds = Array.from(new Set(mats.map((m) => Number(m.variantId)))).sort((a, b) => a - b);
      const scope = await lockEconomicInventoryScope(tx, variantIds);
      const nonStockVariants = new Set<number>();
      for (const vid of variantIds) {
        const current = await readEconomicVariant(tx, scope, vid);
        if (current.product.isService || current.product.isBundle) {
          nonStockVariants.add(vid);
        }
      }

      const returnedByVariant = new Map<number, { quantity: number; value: Decimal }>();
      for (const m of mats) {
        const vid = Number(m.variantId);
        if (nonStockVariants.has(vid)) continue;
        const d = decisions.get(Number(m.id))!;
        const lineValue = splitWorkOrderMaterialValue(m, d.returnBase).returnedValue;
        if (d.returnBase > 0) {
          const prev = returnedByVariant.get(vid) ?? { quantity: 0, value: money(0) };
          prev.quantity = addQuantities(prev.quantity, d.returnBase);
          prev.value = prev.value.plus(lineValue);
          returnedByVariant.set(vid, prev);
        }
        returnedCost = returnedCost.plus(lineValue);
      }
      returnedCost = round2(returnedCost);
      for (const [vid, returned] of Array.from(returnedByVariant.entries()).sort((a, b) => a[0] - b[0])) {
        await applyValuedInboundMovement(tx, {
          variantId: vid,
          branchId: Number(ctx.wo.branchId),
          baseQuantity: returned.quantity,
          historicalValue: returned.value,
          referenceType: "WORK_ORDER_CANCEL",
          referenceId: workOrderId,
          documentNumber: ctx.wo.orderNumber,
          createdBy: run.actor.userId,
        });
      }
      if (returnedCost.gt(0)) {
        const restockSource = { roleDebits: { INVENTORY: returnedCost }, roleCredits: { WORK_IN_PROGRESS: returnedCost } };
        await postEntry(tx, {
          entryType: "ADJUST",
          dedupeKey: `WO-REVERSE-RESTOCK:${workOrderId}:${invoiceId}`,
          branchId: Number(ctx.wo.branchId),
          invoiceId,
          cost: returnedCost,
          amount: returnedCost,
          notes: `ردّ خامات صالحة لأمر الشغل المسترجَع ${ctx.wo.orderNumber} — ${ctx.reason}`,
          postingIntent: createPostingIntent("ADJUST_WIP_CANCEL", "ADJUST", [debitLine("INVENTORY", returnedCost), creditLine("WORK_IN_PROGRESS", returnedCost)], restockSource),
          postingSourceComponents: restockSource,
        });
      }
      wastedCost = Decimal.max(0, round2(materialsCost.minus(returnedCost)));
    }
    if (!ctx.reopen && wastedCost.gt(0)) {
      const wasteSource = { roleDebits: { LOSSES: wastedCost }, roleCredits: { WORK_IN_PROGRESS: wastedCost } };
      await postEntry(tx, {
        entryType: "ADJUST", dedupeKey: `WO-REVERSE-WASTE:${workOrderId}:${invoiceId}`,
        branchId: Number(ctx.wo.branchId), invoiceId, cost: wastedCost, profit: wastedCost.neg(), amount: wastedCost,
        notes: `هدر خامة أمر الشغل المسترجَع ${ctx.wo.orderNumber} — ${ctx.reason}`,
        postingIntent: createPostingIntent("ADJUST_WIP_WASTE", "ADJUST", [debitLine("LOSSES", wastedCost), creditLine("WORK_IN_PROGRESS", wastedCost)], wasteSource),
        postingSourceComponents: wasteSource,
      });
    }
    outcomes.push({
      status: "REVERSED",
      signedAmount: effect.outstandingAmount.negated(),
      payloadJson: {
        entryType: "RETURN",
        dedupeKey: `WO-REVERSE:${workOrderId}:${invoiceId}`,
        wasted: !ctx.reopen ? wastedCost.toFixed(2) : "0.00",
        ...(returnedCost.gt(0) ? { restocked: returnedCost.toFixed(2) } : {}),
        total: total.toFixed(2),
      },
    });
  }
  return outcomes;
};

/** ردُّ المقبوضات مصدراً مصدراً بحسب خطّته — نقدٌ فوريّ أو سندٌ معلَّق. */
export const workOrderDeliveryRefundExecutor: EffectExecutor = async (tx, effects, run) => {
  const ctx = readWorkOrderDeliveryContext(run);
  const workOrderId = Number(ctx.wo.id);
  const invoiceId = Number(ctx.inv.id);
  const state = readWorkOrderRefundState(run);
  const outcomes: ExecutionOutcome[] = [];
  for (const effect of effects) {
    const sourceReceiptId = Number(effect.effectRowId ?? 0);
    const plans = ctx.plans.filter((plan) => plan.sourceReceiptId === sourceReceiptId);
    if (!plans.length) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: `تعذّر ردّ مقبوض أمر الشغل ${ctx.wo.orderNumber}`,
          why: `إيصال القبض رقم ${sourceReceiptId} له متبقٍّ يُردّ (${effect.outstandingAmount.toFixed(2)} د.ع) ولا خطّةَ ردٍّ له في الطلب المعتمَد — تغيّرت المقبوضات بعد الطلب`,
          doThis: "افتح طلب عكس تسليمٍ جديداً ليُعاد بناء خطّة الردّ على المقبوضات الحاليّة",
        }),
      });
    }
    if (ctx.reopen && ctx.preserveDepositAsLiability) {
      let preservedAmount = new Decimal(0);
      let arCarriedAmount = new Decimal(0);
      for (const plan of plans) {
        const amt = money(plan.amount);
        preservedAmount = preservedAmount.plus(amt);
        if (plan.counterRole === "AR") {
          arCarriedAmount = arCarriedAmount.plus(amt);
        }
      }
      if (arCarriedAmount.gt(0)) {
        const carryAmt = round2(arCarriedAmount);
        const carrySource = {
          roleDebits: { AR: carryAmt },
          roleCredits: { OTHER_LIABILITY: carryAmt },
        };
        await postEntry(tx, {
          entryType: "ADJUST",
          dedupeKey: `WO_REISSUE_DEPOSIT_CARRYOVER:${workOrderId}:${invoiceId}:${sourceReceiptId}`,
          branchId: Number(ctx.wo.branchId),
          invoiceId,
          receiptId: sourceReceiptId,
          customerId: ctx.wo.customerId ?? null,
          amount: carryAmt,
          notes: `ترحيل مقبوض التسليم إلى أمانة عربون بعد إعادة فتح أمر الشغل ${ctx.wo.orderNumber} — ${ctx.reason}`,
          createdBy: run.actor.userId,
          postingIntent: createPostingIntent(
            "ADJUST_WO_REISSUE_DEPOSIT_CARRYOVER",
            "ADJUST",
            [debitLine("AR", carryAmt), creditLine("OTHER_LIABILITY", carryAmt)],
            carrySource,
          ),
          postingSourceComponents: carrySource,
        });
      }
      outcomes.push({
        status: "REVERSED",
        signedAmount: effect.outstandingAmount.negated(),
        payloadJson: {
          mode: "PRESERVED_AS_LIABILITY",
          sourceReceiptId,
          preservedAmount: round2(preservedAmount).toFixed(2),
          arCarriedToLiability: round2(arCarriedAmount).toFixed(2),
        },
      });
      continue;
    }
    let reversedAmount = new Decimal(0);
    let firstReceiptId: number | null = null;
    let leftOpenWhy: string | null = null;
    for (const plan of plans) {
      const amount = money(plan.amount);
      const cash = plan.refundMethod === "CASH";
      if (cash) {
        if (ctx.cashBucket == null || (ctx.cashBucket === "DRAWER" && ctx.cashShiftId == null)) {
          throw new TRPCError({
            code: "CONFLICT",
            message: appErrorMessage({
              what: `تعذّر ردّ مقبوض أمر الشغل ${ctx.wo.orderNumber} نقداً`,
              why: "مصدر درج الرد النقدي غير مقفل — وصلت خطّةُ ردٍّ نقديّ بلا درجٍ أو خزينةٍ محجوزين في بداية المعاملة (خللٌ في تسلسل التنفيذ لا في مدخلاتك)",
              doThis: "لم يخرج أيّ مبلغ؛ أعد اعتماد الطلب مرّةً واحدة، وإن تكرّر فأبلغ مسؤول النظام برقم الأمر",
            }),
          });
        }
        // الخزينةُ مصدرُ الطوارئ المصنَّف (لا وردية استقبال مفتوحة) — استثناءٌ مغلق باسمه.
        if (ctx.cashBucket === "TREASURY") assertTreasuryOutException("WORK_ORDER_REVERSE_DELIVERY_COMPENSATION");
        await assertCashOutAvailable(tx, {
          branchId: Number(ctx.wo.branchId), cashBucket: ctx.cashBucket, shiftId: ctx.cashShiftId,
          amount, operation: "رد مقبوضات عكس تسليم أمر شغل",
        });
      } else {
        assertNonPhysicalOutReceipt({
          classification: "DEFERRED_APPROVAL", paymentMethod: plan.refundMethod,
          cashBucket: null, approvalStatus: "PENDING_APPROVAL",
          operation: "طلب رد غير نقدي لعكس تسليم أمر شغل",
        });
      }
      const inserted = await tx.insert(receipts).values({
        branchId: Number(ctx.wo.branchId), shiftId: cash ? ctx.cashShiftId : null,
        workOrderId, invoiceId, direction: "OUT", amount: toDbMoney(amount),
        paymentMethod: plan.refundMethod, cashBucket: cash ? ctx.cashBucket : null,
        status: cash ? "COMPLETED" : "PENDING",
        approvalStatus: cash ? "APPROVED" : "PENDING_APPROVAL",
        referenceNumber: cash ? `WO-REV-${invoiceId}-${plan.sourceReceiptId}-${plan.counterRole === "AR" ? "A" : "L"}` : null,
        description: cash ? `رد مقبوض — عكس تسليم ${ctx.wo.orderNumber}` : `طلب رد غير نقدي — عكس تسليم ${ctx.wo.orderNumber}`,
        partyType: ctx.wo.customerId != null ? "CUSTOMER" : "OTHER",
        partyId: ctx.wo.customerId ?? null,
        internalNote: `WORK_ORDER_CUSTOMER_REFUND:${plan.counterRole === "AR" ? "REVERSE_AR" : "REVERSE_LIABILITY"}:${workOrderId}:${plan.sourceReceiptId}:${ctx.approvedControlRequestId}`,
        createdBy: run.actor.userId,
      });
      const refundReceiptId = extractInsertId(inserted);
      firstReceiptId ??= refundReceiptId;
      if (plan.counterRole !== "AR") {
        const [collection] = await tx
          .select()
          .from(orderPayments)
          .where(
            and(
              eq(orderPayments.receiptId, sourceReceiptId),
              eq(orderPayments.kind, "COLLECTION"),
            ),
          )
          .limit(1);
        if (collection) {
          await tx.insert(orderPayments).values({
            draftId: Number(collection.draftId),
            branchId: Number(ctx.wo.branchId),
            customerId:
              collection.customerId != null
                ? Number(collection.customerId)
                : (ctx.wo.customerId ?? null),
            kind: "REFUND",
            amount: toDbMoney(amount),
            method: (plan.refundMethod === "CHECK" ? "TRANSFER" : plan.refundMethod) as typeof collection.method,
            receiptId: refundReceiptId,
            shiftId: cash ? ctx.cashShiftId : null,
            parentPaymentId: Number(collection.id),
            appliedKind: "WORKORDER",
            appliedId: workOrderId,
            createdBy: run.actor.userId,
          });
        }
      }
      if (!cash) {
        state.pendingRefundReceiptIds.push(refundReceiptId);
        leftOpenWhy = `الردّ بـ${plan.refundMethod} سندُ صرفٍ معلَّق (إيصال ${refundReceiptId}) لا يخرج به مالٌ حتى يعتمده المالك`;
        continue;
      }
      state.immediateCashRefund = state.immediateCashRefund.plus(amount);
      reversedAmount = reversedAmount.plus(amount);
      const assetRole = paymentAssetRole("CASH", ctx.cashBucket, "OUT");
      const profile = plan.counterRole === "AR" ? "PAYMENT_OUT_CUSTOMER_REFUND" : "PAYMENT_OUT_OTHER";
      const source = { roleDebits: { [plan.counterRole]: amount }, roleCredits: { [assetRole]: amount } };
      await postEntry(tx, {
        entryType: "PAYMENT_OUT", dedupeKey: `WO-REVERSE-REFUND:${invoiceId}:${refundReceiptId}`,
        branchId: Number(ctx.wo.branchId), invoiceId, receiptId: refundReceiptId,
        customerId: ctx.wo.customerId ?? null, amount, paymentMethod: "CASH",
        notes: `رد عكس تسليم ${ctx.wo.orderNumber} — ${plan.counterRole === "AR" ? "حصّة دفعة التسليم" : "حصّة العربون"}`,
        postingIntent: createPostingIntent(profile, "PAYMENT_OUT", [debitLine(plan.counterRole, amount), creditLine(assetRole, amount)], source),
        postingSourceComponents: source,
      });
    }
    run.state.set(REFUND_KEY, state);
    if (leftOpenWhy != null) {
      outcomes.push({ status: "LEFT_OPEN", why: leftOpenWhy, payloadJson: { pendingRefundReceiptIds: state.pendingRefundReceiptIds, sourceReceiptId } });
    } else {
      outcomes.push({
        status: "REVERSED",
        signedAmount: reversedAmount.neg(),
        effectTable: "receipts",
        effectRowId: firstReceiptId,
        payloadJson: { sourceReceiptId, cashBucket: ctx.cashBucket, shiftId: ctx.cashShiftId, plans: plans.map((p) => ({ amount: p.amount, counterRole: p.counterRole, method: p.refundMethod })) },
      });
    }
  }
  return outcomes;
};

/** عكسُ عجز التوصيل غير النقديّ المفتوح على المندوب: SHORTFALL_SETTLED + DELIVERY_RETURN_CUSTODY. */
export const workOrderDeliveryCustodyExecutor: EffectExecutor = async (tx, effects, run) => {
  const ctx = readWorkOrderDeliveryContext(run);
  const custody = ctx.shortfallCustody;
  const workOrderId = Number(ctx.wo.id);
  const invoiceId = Number(ctx.inv.id);
  const outcomes: ExecutionOutcome[] = [];
  for (const effect of effects) {
    const partyId = Number(effect.effectRowId ?? custody?.partyId ?? 0);
    const consignmentId = Number(custody?.consignmentId ?? 0);
    const branchId = Number(custody?.branchId ?? ctx.wo.branchId);
    const shortfall = round2(effect.outstandingAmount);
    if (partyId <= 0 || consignmentId <= 0 || shortfall.lte(0)) {
      throw new TRPCError({
        code: "INTERNAL_SERVER_ERROR",
        message: appErrorMessage({
          what: `تعذّر عكس عهدة التوصيل لأمر الشغل ${ctx.wo.orderNumber}`,
          why: "سياق عجز التوصيل ناقص الهوية أو المبلغ عند تنفيذ العكس",
          doThis: "أعد المحاولة أو راجع سجل الإرسالية والمندوب",
        }),
      });
    }
    await adjustDeliveryBalance(tx, partyId, shortfall.neg());
    await appendDeliveryLedgerEntry(tx, {
      eventKey: `CN:${consignmentId}:SHORTFALL_SETTLED:WO_REVERSED:${invoiceId}`,
      partyId,
      consignmentId,
      remittanceId: custody?.remittanceId ?? null,
      branchId,
      entryType: "SHORTFALL_SETTLED",
      amount: toDbMoney(shortfall),
      notes: `عكس عجز تسليم أمر الشغل #${workOrderId}: ${ctx.reason}`.slice(0, 255),
      actorUserId: run.actor.userId,
    });
    const dedupeKey = `DELIVERY_RETURN:${consignmentId}:WO_REVERSED:${invoiceId}`;
    await postEntry(tx, {
      entryType: "DELIVERY_REMIT",
      dedupeKey,
      postingIntent: deliveryCustodyReturnIntent(shortfall),
      postingSourceComponents: {
        roleDebits: { AR: shortfall },
        roleCredits: { DELIVERY_FLOAT: shortfall },
      },
      branchId,
      invoiceId,
      customerId: ctx.inv.customerId == null ? null : Number(ctx.inv.customerId),
      deliveryPartyId: partyId,
      amount: shortfall,
      createdBy: run.actor.userId,
      notes: `عكس عجز توصيل أمر الشغل #${workOrderId} (${ctx.wo.orderNumber})`,
    });
    outcomes.push({
      status: "REVERSED",
      signedAmount: shortfall.negated(),
      effectTable: "deliveryParties",
      effectRowId: partyId,
      payloadJson: {
        consignmentId,
        entryType: "DELIVERY_REMIT",
        dedupeKey,
      },
    });
  }
  return outcomes;
};
