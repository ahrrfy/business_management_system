/**
 * **تمهيدُ الاسترداد** — يُجيب الشاشةَ بما سيفعله الخادمُ فعلاً، لا بما تظنّه.
 *
 * العقدُ ودواعيه في [`shared/refundPreflight.ts`](../../../shared/refundPreflight.ts).
 *
 * ⚠️ **قاعدةُ هذا الملفّ:** كلُّ مبلغٍ هنا يُحسَب **بنفس المُرشِّح الذي ستستعمله العملية**،
 * ومن نفس المساعدين ([`appliedCollectionsForWorkOrder`](../deposits/orderPayments.ts)،
 * [`workOrderFeeHeldNet`](./deliveryFeeRefund.ts)) — فأيُّ تغييرٍ في قواعد الردّ ينعكس هنا
 * تلقائياً. تكرارُ المنطق نسخاً كان سيُنتج تمهيداً يشيخ بصمتٍ ويكذب على الشاشة.
 */
import Decimal from "decimal.js";
import { and, eq, inArray, isNull, notLike, or, sql } from "drizzle-orm";
import {
  invoices, receipts, shifts, users, workOrders } from "../../../drizzle/schema";
import type { Tx } from "../../db";
import { money, round2, toDbMoney } from "../money";
import { MATERIALIZED_RECEIPT_STATUSES, computeDrawerCashBalance, computeTreasuryCashBalance } from "../cash/cashAvailability";
import { appliedCollectionsForWorkOrder } from "../deposits";
import { workOrderFeeHeldCashNet } from "./deliveryFeeRefund";
import type { RefundDrawerCandidate, RefundPreflight, WorkOrderRefundOperation } from "@shared/refundPreflight";
import { loadShipmentMembersTx } from "../delivery/shipments";
import { loadWorkOrderDepositReceiptBalances } from "./depositReceiptSet";
import { loadRefundCaps } from "../returns/refundCaps";

/** طرقُ القبض التي يخرج ردُّها نقداً — TELECOM بلا سكّة ردّ فيُردّ نقداً (نفسُ قاعدة الخدمات). */
function exitsCashDrawer(method: string | null | undefined): boolean {
  return method === "CASH" || method === "TELECOM";
}

/**
 * الأدراجُ المفتوحة المؤهَّلة — **مُصفّاةٌ بالفرع والنوع هنا** لا في الشاشة.
 *
 * `shiftType = null` ⇒ أيّ درجٍ مفتوح (مسارُ التوصيل، `resolveBranchCashShiftTx`).
 * وقيمةٌ نصّية ⇒ يُقصَر عليها (مسارُ أمر الشغل، `resolveLockedReceptionCashShift`).
 */
async function eligibleDrawers(
  tx: Tx,
  branchId: number,
  shiftType: string | null,
  opts: { needed: ReturnType<typeof money>; exposeCash: boolean },
): Promise<RefundDrawerCandidate[]> {
  const conds = [eq(shifts.branchId, branchId), eq(shifts.status, "OPEN")];
  if (shiftType != null) conds.push(eq(shifts.shiftType, shiftType as "RECEPTION"));
  const rows = await tx
    .select({
      shiftId: shifts.id,
      userId: shifts.userId,
      userName: users.name,
      shiftType: shifts.shiftType,
      openingBalance: shifts.openingBalance,
    })
    .from(shifts)
    .leftJoin(users, eq(users.id, shifts.userId))
    .where(and(...conds));

  const out: RefundDrawerCandidate[] = [];
  for (const r of rows) {
    // نفسُ صيغة `assertCashOutAvailable` ⇒ ما تعرضه الشاشة هو ما يقيس به الحارس.
    const available = await computeDrawerCashBalance(tx, Number(r.shiftId), r.openingBalance ?? "0");
    out.push({
      shiftId: Number(r.shiftId),
      userId: Number(r.userId),
      userName: String(r.userName ?? ""),
      shiftType: String(r.shiftType ?? ""),
      // الرقمُ الحسّاس لمن يملك الخزينة؛ وللبقية علَمُ الكفاية وحده.
      ...(opts.exposeCash ? { expectedCash: toDbMoney(round2(available)) } : {}),
      sufficient: available.gte(opts.needed),
    });
  }
  return out;
}

/**
 * النقدُ الخارج عند **إلغاء** أمر الشغل — **مطابقٌ لبنية `cancelWorkOrder` بنداً بند.**
 *
 * ثلاثةُ روافدَ تُخرج نقداً، بنفس شروطها في [`cancel.ts`](./cancel.ts):
 *  ① **العربونُ المباشر** — محكومٌ بـ`deposit > 0` (إيصالُه يحمل قيمةَ العمود).
 *  ② **حصصُ العربون المطبَّقة** (`orderPayments`) — **بلا حارسِ العربون** بعد سدّ الفجوة (١/٩):
 *     كانت الحلقةُ في `cancel.ts` داخل `if (refundD.gt(0))` فتُتخطّى حين `deposit = 0`، تاركةً
 *     مالَ العميل في الدرج بلا مسار خروجٍ (خرقُ §٥). أُخرِجت من الحارس هناك، فيجب أن تُحسَب
 *     هنا كذلك بلا حارس — وإلّا قال التمهيدُ «لا نقد» بينما الخدمةُ تصرفها وتطلب درجاً.
 *  ③ **أمانةُ أجرة التوصيل** — نقداً دائماً.
 *
 * القاعدةُ الحاكمة: **يُحسَب بنفس شرط التنفيذ حرفاً بحرف** — أيّ انحرافٍ يُنتج حائطاً أو تقديراً
 * كاذباً. أُثبت هذا التلازمُ باختبار تكاملٍ ([`refundPreflightAppliedGap.test.ts`](../__tests__/refundPreflightAppliedGap.test.ts)).
 */
async function cancelCashOut(tx: Tx, order: { id: number; branchId: number; deposit: string | null; depositReceiptId: number | null }): Promise<{ total: ReturnType<typeof money>; cardTotal: ReturnType<typeof money>; hasCashOnlyPortion: boolean }> {
  const workOrderId = Number(order.id);
  let total = money(0);
  let cardTotal = money(0);
  // **الجزءُ النقديُّ الذي لا يقبل البطاقة** — حصصٌ مطبَّقة أو أمانةُ أجرة: كلاهما يُردّ نقداً
  // حتماً (مراجعة Codex P2). وجودُه يمنع رافدَ CARD كي لا يُنشأ طلبُ تحكّمٍ يستحيل اعتمادُه.
  let hasCashOnlyPortion = false;
  const refundD = round2(money(order.deposit ?? "0"));
  const applied = await appliedCollectionsForWorkOrder(tx, workOrderId);

  // ① العربونُ المباشر — محكومٌ بـ`deposit > 0` كما في `cancel.ts` (إيصالُه يحمل قيمةَ العمود).
  if (refundD.gt(0)) {
    const directExpected = refundD.minus(applied.reduce((sum, part) => sum.plus(money(part.amount)), money(0)));
    const direct = await loadWorkOrderDepositReceiptBalances(tx, order, directExpected.toFixed(2), { lock: false });
    for (const dep of direct) {
      if (exitsCashDrawer(dep.receipt.paymentMethod)) total = total.plus(money(dep.remainingAmount));
      else if (dep.receipt.paymentMethod === "CARD") cardTotal = cardTotal.plus(money(dep.remainingAmount));
    }
  }

  // ② حصصُ العربون المطبَّقة — **بلا حارسِ العربون** (مطابقةً لـ`cancel.ts` بعد سدّ الفجوة ١/٩):
  // تُصرَف حين توجد حصصٌ فعلاً ولو كان `deposit = 0`. لو بقيت داخل الحارس هنا لَقال التمهيدُ
  // «لا نقد» بينما الخدمةُ تصرفها وتطلب درجاً ⇒ الحائطُ الذي حذّر منه الفحص.
  for (const part of applied) {
    const amt = round2(money(part.amount));
    if (amt.lte(0)) continue;
    if (exitsCashDrawer(part.method)) {
      total = total.plus(amt);
      hasCashOnlyPortion = true;
    } else if (part.method === "CARD") {
      cardTotal = cardTotal.plus(amt);
    }
  }

  // ③ أمانةُ أجرة التوصيل النقدية — غيرُ النقد يُردّ بسند معلّق بلا سحب درج.
  const feeHeld = await workOrderFeeHeldCashNet(tx, workOrderId);
  total = total.plus(feeHeld);
  if (feeHeld.gt(0)) hasCashOnlyPortion = true;

  return { total: round2(total), cardTotal: round2(cardTotal), hasCashOnlyPortion };
}

/**
 * النقدُ الخارج عند **استرجاع تسليم** أمر الشغل.
 *
 * ⚠️ **درسٌ بالثمن (مراجعة Codex على #928):** أدخلتُ هنا استثناءً «الفاتورةُ ذاتُ البنود
 * تُفوَّض إلى `returnSaleInTx` بلا درج ⇒ صفر» — بناءً على قراءةٍ لِـ`reverseDelivery.ts`
 * **لم تعد قائمة**: الملفُّ أُعيدت كتابته، ولا أثرَ فيه لـ`returnSaleInTx`؛ التنفيذُ يمرّ على
 * مصادر الردّ ويطلب درجَ استقبالٍ مقفلاً لكلّ مصدرٍ نقديّ. فكان استثنائي يُبلّغ «لا درج» بينما
 * التنفيذُ يطلبه ⇒ حمولةٌ بلا `refundShiftId` ⇒ فشلُ اشتقاق الوردية عند تعدّد الأدراج.
 * ⇒ أُزيل الاستثناء. **والقاعدة: تحقّق من الشيفرة الحاليّة لا من ذاكرةِ قراءةٍ سابقة.**
 *
 * والحسبة: مجموعُ إيصالات IN المكتملة **النقديّة وحدها** — لا `paidAmount` الإجماليّ.
 */
async function reverseCashOut(
  tx: Tx,
  workOrderId: number,
  invoiceId: number | null,
): Promise<ReturnType<typeof money>> {
  const rows = await tx
    .select({ amount: receipts.amount, paymentMethod: receipts.paymentMethod })
    .from(receipts)
    .where(and(
      invoiceId != null
        ? or(eq(receipts.invoiceId, invoiceId), eq(receipts.workOrderId, workOrderId))!
        : eq(receipts.workOrderId, workOrderId),
      eq(receipts.direction, "IN"),
      eq(receipts.status, "COMPLETED"),
      eq(receipts.approvalStatus, "APPROVED"),
      or(isNull(receipts.referenceNumber), notLike(receipts.referenceNumber, "DLV-FEE-%")),
    ));
  return round2(rows.reduce(
    (sum, r) => (exitsCashDrawer(r.paymentMethod) ? sum.plus(money(r.amount)) : sum),
    money(0),
  ));
}


/**
 * نقدُ **الخزينة الإدارية** المتاح — بنفس صيغة `assertCashOutAvailable` لدلو `TREASURY`،
 * فما تعرضه الشاشة هو ما يقيس به الحارسُ عند التنفيذ. ويُحجَب رقمُه كالأدراج عمّن لا يملك
 * `treasury:READ`؛ ويبقى `treasurySufficient` كافياً للقرار بلا كشفِ رصيد.
 */
async function treasurySnapshot(
  tx: Tx,
  branchId: number,
  needed: ReturnType<typeof money>,
  exposeCash: boolean,
): Promise<{ treasuryCash: string | null; treasurySufficient: boolean }> {
  const available = await computeTreasuryCashBalance(tx, branchId);
  return {
    treasuryCash: exposeCash ? toDbMoney(round2(available)) : null,
    treasurySufficient: available.gte(needed),
  };
}

/** تمهيدُ إلغاء/استرجاع أمر شغل. */
export async function workOrderRefundPreflight(
  tx: Tx,
  workOrderId: number,
  operation: WorkOrderRefundOperation,
  opts: { exposeCash: boolean; workOrderDisposition?: "RETURN_TO_READY" | "CANCEL_FINAL" },
): Promise<RefundPreflight | null> {
  const wo = (
    await tx
      .select({ id: workOrders.id, branchId: workOrders.branchId, invoiceId: workOrders.invoiceId, deposit: workOrders.deposit, depositReceiptId: workOrders.depositReceiptId })
      .from(workOrders)
      .where(eq(workOrders.id, workOrderId))
      .limit(1)
  )[0];
  if (!wo) return null;

  const branchId = Number(wo.branchId);
  const cancel = operation === "CANCEL"
    ? await cancelCashOut(tx, wo)
    : null;
  const reverseBaseCash = cancel != null
    ? money(0)
    : await reverseCashOut(tx, workOrderId, wo.invoiceId == null ? null : Number(wo.invoiceId));
  const reverseHeldFee = cancel == null && opts.workOrderDisposition !== "RETURN_TO_READY"
    ? await workOrderFeeHeldCashNet(tx, workOrderId)
    : money(0);
  const cashOut = cancel != null
    ? cancel.total
    : round2(reverseBaseCash.plus(reverseHeldFee));
  const needsCashDrawer = cashOut.gt(0);
  const cardRefundAllowed = cancel != null ? !cancel.hasCashOnlyPortion : false;
  const preferredRail: "DRAWER" | "CARD" | undefined =
    cardRefundAllowed && cancel != null && cancel.cardTotal.gt(0) && !cancel.total.gt(0)
      ? "CARD"
      : undefined;
  return {
    needsCashDrawer,
    estimatedCashOut: toDbMoney(cashOut),
    branchId,
    /**
     * **البطاقةُ ممنوعةٌ حين يوجد جزءٌ نقديٌّ لا يقبلها** (مراجعة Codex P2 على #930): حصصٌ
     * مطبَّقة أو أمانةُ أجرة تُردّ نقداً حتماً، فاختيارُ CARD يُنشئ طلبَ تحكّمٍ يستحيل اعتمادُه
     * (الخدمةُ ترفضه عند التنفيذ فيبقى معلّقاً للأبد). ⇒ تُخفيه الشاشةُ ويرفضه الطلبُ عند
     * الإنشاء. للاسترجاع لا نُبيح البطاقةَ أصلاً (تفويضٌ لا ردٌّ مباشر) ⇒ `false`.
     */
    cardRefundAllowed,
    ...(preferredRail ? { preferredRail } : {}),
    // لا نُحمّل الأدراج حين لا نقدَ يخرج — استعلامٌ بلا مستهلك.
    drawers: needsCashDrawer ? await eligibleDrawers(tx, branchId, "RECEPTION", { needed: cashOut, exposeCash: opts.exposeCash }) : [],
    ...(needsCashDrawer
      ? await treasurySnapshot(tx, branchId, cashOut, opts.exposeCash)
      : { treasuryCash: null, treasurySufficient: false }),
  };
}

/**
 * تمهيدُ **إرجاع إرسالية** — نفسُ شرط `previewNeedsCash` في
 * [`delivery/returns.ts`](../delivery/returns.ts): المقبوضُ على الفاتورة أو صافي أمانة الأجرة.
 * وهو الذي يجعل إرجاعَ طردٍ **بلا نقدٍ إطلاقاً** ممكناً خارج الوردية بدل تعطيله.
 */
export async function consignmentReturnPreflight(
  tx: Tx,
  consignmentId: number,
  opts: {
    exposeCash: boolean;
    workOrderDisposition?: "RETURN_TO_READY" | "CANCEL_FINAL";
    onlineOrderDisposition?: "RETURN_TO_PROCESSING" | "CANCEL_FINAL";
  },
): Promise<RefundPreflight | null> {
  const members = await loadShipmentMembersTx(tx, consignmentId);
  if (!members.length) return null;

  const branchId = Number(members[0].branchId);
  let paid = money(0);
  let feeNet = money(0);
  for (const cn of members) {
    const isMemberReturnToReady =
      cn.workOrderId != null && opts.workOrderDisposition === "RETURN_TO_READY";
    const isMemberOnlineReturnToProcessing =
      opts.onlineOrderDisposition === "RETURN_TO_PROCESSING" &&
      (cn.sourceType === "ONLINE_ORDER" || cn.sourceType === "INVOICE");
    if (
      cn.invoiceId != null &&
      !isMemberReturnToReady &&
      !isMemberOnlineReturnToProcessing
    ) {
      const inv = (
        await tx.select({ paidAmount: invoices.paidAmount }).from(invoices)
          .where(eq(invoices.id, Number(cn.invoiceId))).limit(1)
      )[0];
      const [capsWithExtra, capsGoodsOnly] = await Promise.all([
        loadRefundCaps(tx, Number(cn.invoiceId), { includeExtraCharges: true }),
        loadRefundCaps(tx, Number(cn.invoiceId)),
      ]);
      const cashWithExtra = money(capsWithExtra.netByMethod.get("CASH") ?? "0");
      const cashGoods = money(capsGoodsOnly.netByMethod.get("CASH") ?? "0");
      const extraChargeCash = round2(Decimal.max(0, cashWithExtra.minus(cashGoods)));
      const paidAmount = money(inv?.paidAmount ?? "0");
      if (cashGoods.gt(0) && paidAmount.gt(0)) {
        paid = paid.plus(cashGoods.lt(paidAmount) ? cashGoods : paidAmount);
      }
      if (extraChargeCash.gt(0)) {
        paid = paid.plus(extraChargeCash);
      }
    }
    /**
     * ⚠️ **مراجعُ الأجرة ليست `DLV-FEE-CN-…`** (مراجعة Codex P1، الجولة الثانية): ذلك نمطٌ
     * اخترعتُه قياساً على `DLV-FEE-WO-` ولا وجودَ له في المستودع. الاستقبالُ يكتب
     * `DLV-FEE-INV-{invoiceId}` أو `DLV-FEE-WO-{workOrderId}` وصفوفُ صرف المندوب تحمل **اسم الإرسالية** —
     * وهي نفسُ الروافد التي يفحصها [`returns.ts`](../delivery/returns.ts)، مع شرطٍ ثالث:
     * `feeSettledAt == null` (المُسوّاة لا تُردّ). فبمرجعٍ لا يطابق شيئاً كان الصافي صفراً دائماً
     * ⇒ طردٌ بأجرةٍ محتجزةٍ وحدها يُبلَّغ «لا نقد» ⇒ لا منتقيَ ⇒ الخادمُ يرفض بلا مخرج: **الحائطُ الأصليّ يعود**.
     */
    if (cn.feeSettledAt == null) {
      const feeRefs = [
        `DLV-FEE-INV-${Number(cn.invoiceId)}`,
        ...(cn.workOrderId == null ? [] : [`DLV-FEE-WO-${Number(cn.workOrderId)}`]),
        String(cn.consignmentNumber ?? ""),
      ].filter((r) => r && !r.endsWith("null"));
      if (feeRefs.length) {
        const feeRow = (
          await tx
            .select({
              v: sql<string>`COALESCE(SUM(CASE WHEN ${receipts.direction} = 'IN' THEN ${receipts.amount} ELSE -${receipts.amount} END), 0)`,
            })
            .from(receipts)
            .where(
              and(
                inArray(receipts.referenceNumber, feeRefs),
                cn.workOrderId == null
                  ? eq(receipts.invoiceId, Number(cn.invoiceId))
                  : or(
                      eq(receipts.invoiceId, Number(cn.invoiceId)),
                      eq(receipts.workOrderId, Number(cn.workOrderId)),
                    ),
                eq(receipts.paymentMethod, "CASH"),
                // نفسُ مجموعة الحالات التي يستعملها التنفيذ (`returns.ts`): REVERSED حدثٌ نقديّ
                // تاريخيّ يرافقه تعويضيٌّ معاكس، فإسقاطُه يترك OUT بلا IN ⇒ صافٍ سالبٌ يُخفي المنتقي.
                inArray(receipts.status, [...MATERIALIZED_RECEIPT_STATUSES]),
                eq(receipts.approvalStatus, "APPROVED"),
              ),
            )
        )[0];
        const memberFee = money(feeRow?.v ?? "0");
        if (memberFee.gt(0)) feeNet = feeNet.plus(memberFee);
      }
    }
  }
  const cashOut = round2(paid.plus(feeNet));
  const needsCashDrawer = cashOut.gt(0);
  return {
    needsCashDrawer,
    estimatedCashOut: toDbMoney(cashOut),
    branchId,
    // الاسترجاعُ تفويضٌ لا ردٌّ مباشر على البطاقة ⇒ لا نُبيحها أصلاً.
    cardRefundAllowed: false,
    // مسارُ التوصيل يقبل أيّ درجٍ مفتوح بالفرع (`resolveBranchCashShiftTx`) — لا RECEPTION وحدها.
    drawers: needsCashDrawer ? await eligibleDrawers(tx, branchId, null, { needed: cashOut, exposeCash: opts.exposeCash }) : [],
    ...(needsCashDrawer
      ? await treasurySnapshot(tx, branchId, cashOut, opts.exposeCash)
      : { treasuryCash: null, treasurySufficient: false }),
  };
}
