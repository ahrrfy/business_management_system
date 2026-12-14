import { creditCollectionChoiceTx } from "./creditCollectionTerms";
import { syncInvoiceSadaqahInTx } from "../zakatSadaqah/invoiceHook";
// السداد الكاونتريّ على إرسالية **ثبت تسليمُها** — يفكّ فخّ «متبقٍّ بلا مدخل نقدي» (٢٢/٨).
//
// السياق: طردٌ وصل العميل فعلاً (كشف شركةٍ بتحصيلٍ جزئيّ، أو ختمُ تسليمٍ مستنديّ) ثم جاء
// الزبون للمحلّ يسدّد الباقي. القبض نفسه يجري في معاملة processPayment (إيصال درج + قيد
// PAYMENT_IN + ذمّة العميل) — لكنّ الإرسالية كانت عمياء عنه: `codAmount − collectedAmount`
// يبقى كاملاً فيُطالَب المندوب/الشركة بتوريد نقدٍ لم يمرّ بيدهم قطّ، أو يزدوج تحصيل نفس
// الدينار من البابين. هذه الدالة تُدوّن السداد على الإرسالية **داخل نفس معاملة القبض**:
//   المتبقّي الحيّ للإرسالية = codAmount − collectedAmount − counterSettledAmount.
//
// ما لا تفعله عمداً: لا تمسّ عهدة الجهة (`deliveryParties.currentBalance`) ولا تكتب
// COD_COLLECTED — النقد دخل الدرج مباشرةً ولم يمرّ بيد الجهة، فالقيد الدفتريّ الصحيح هو
// COD_RELEASED (تحرير تعرّضٍ متوقَّع، نفس اصطلاح الإلغاء والرجوع المُعلَن).
import { effectiveDeliveryLedgerEntrySql } from "./legacyLedger";
import Decimal from "decimal.js";
import { and, eq, inArray, sql, or, isNotNull } from "drizzle-orm";
import {
  deliveryConsignments,
  deliveryEvents,
  deliveryLedgerEntries,
  receipts,
  invoices,
  deliveryShipmentMembers,
} from "../../../drizzle/schema";
import { TRPCError } from "@trpc/server";
import { appErrorMessage } from "@shared/errors";
import type { Tx } from "../../db";
import { money, round2, toDbMoney } from "../money";
import { assertNotReturnDeclared } from "./declaredReturn";
import {
  appendDeliveryEvent,
  appendDeliveryLedgerEntry,
  assertConsignmentStatusTransition,
} from "./lifecycle";
import {
  assertCounterCollectionPrelocked,
  hasFulfillmentCounterContractTx,
  isCounterCollectionInTransitPrelocked,
} from "./guards";
import { attachUnattachedInvoiceChargesTx } from "../fulfillment/chargeDelivery";
import {
  recognizeDeliveredShipmentFeeTx,
  syncConsignmentSourceDeliveredTx,
} from "./courier";

export interface CounterCollectionInput {
  invoiceId: number;
  /** ما طُبِّق فعلاً على الفاتورة في هذه المعاملة (سقفه متبقّي الفاتورة، تحقّق قبل النداء). */
  amount: Decimal | string;
  actorUserId: number;
  /**
   * مفتاح العملية المشتقّ من idempotency القبض القائم في المسار المستدعي — يُبنى منه
   * `eventKey` فريد (`CN:{id}:COUNTER:{refKey}`) فلا يُدوَّن نفس القبض مرّتين عند الإعادة.
   */
  refKey: string;
  receiptId?: number;
  receiptIds?: number[];
  /** يسمح بتحصيل الفاتورة بالبطاقة/الكاونتر أثناء كون الطرد بالطريق لأي مصدر فاتورة مع قفل مسبق آمن. */
  allowInTransitCounter?: boolean;
  /** عند شمول أجرة التوصيل بدفعة البطاقة: يحول أجرة الطرد من COURIER إلى COUNTER ويحفظ حق المندوب للمقاصة. */
  convertCourierFeeToCounter?: {
    receiptId: number;
    amount: Decimal | string;
  } | null;
  /** عند تصفير كامل المطلوب عند الباب (0 د.ع) وتأكيد التسليم فوراً: يختم DELIVERED ويثبت FEE_EARNED. */
  confirmDeliveryIfZeroRemaining?: boolean;
}

export interface CounterCollectionResult {
  consignmentId: number;
  /** ما دُوِّن على الإرسالية (قد يقلّ عن `amount` إن كان متبقّيها الحيّ أصغر). */
  applied: string;
  /** المتبقّي الحيّ بعد التدوين. */
  liveRemaining: string;
  /** أُغلقت الإرسالية نهائياً (لا شيء يُورَّد). */
  closed: boolean;
  claimVersion?: number;
  notice?: string;
  feeConvertedToCounter?: boolean;
  deliveryConfirmed?: boolean;
}

/**
 * يُدوّن سداداً كاونترياً على الإرسالية الحيّة للفاتورة — يُستدعى **داخل** معاملة القبض
 * (نفس tx) بعد التحقّق من سقف المبلغ على الفاتورة؛ أيّ فشلٍ لاحق في المعاملة يعكس التدوين
 * والقبض معاً (ذرّية كاملة).
 *
 * يعود `null` بصمت حين لا شيء يُدوَّن: لا كلّ فاتورةٍ لها إرسالية، ولا كلّ إرساليةٍ
 * بحالةٍ تعنيها الدفعة — والقبض على الفاتورة مشروعٌ في الحالتين (حارس «بالطريق» في
 * guards.ts هو من يرفض ما يجب رفضه قبل الوصول هنا).
 *
 * processPayment يسبق قفل الفاتورة بقفل الجهة والإرسالية، ويستدعي هذا الكاتب بعد
 * الإيصالات الفعلية. المسار القديم يبقى للطرد المسلم فقط؛ طلب التجهيز الموثق يسمح
 * أيضاً بالقبض أثناء الطريق مع تخفيض التعرض ورفع نسخة مطالبة الناقل، دون ختم تسليم وهمي.
 */
export async function registerCounterCollectionTx(
  tx: Tx,
  input: CounterCollectionInput,
): Promise<CounterCollectionResult | null> {
  // قراءة استرشادية بلا قفل: أغلب الدفعات لفواتير بلا إرسالية إطلاقاً — لا نلمس أقفال
  // جدول الإرساليات لها أبداً (تحاشي تشابكٍ مجانيّ مع confirm/remittance تحت الحمل).
  const explicitInTransitRequested =
    input.allowInTransitCounter === true ||
    input.convertCourierFeeToCounter != null ||
    isCounterCollectionInTransitPrelocked(tx, input.invoiceId);
  const candidate = (
    await tx
      .select({ id: deliveryConsignments.id })
      .from(deliveryConsignments)
      .where(
        and(
          eq(deliveryConsignments.invoiceId, input.invoiceId),
          inArray(deliveryConsignments.status, ["DISPATCHED", "PARTIAL"]),
          or(
            eq(deliveryConsignments.parcelStatus, "DELIVERED"),
            and(
              explicitInTransitRequested
                ? sql`1=1`
                : or(
                    isNotNull(deliveryConsignments.fulfillmentRequestId),
                    and(
                      isNotNull(deliveryConsignments.invoiceId),
                      sql`EXISTS (SELECT 1 FROM fulfillmentCharges fc WHERE fc.invoiceId = ${deliveryConsignments.invoiceId} AND fc.status IN ('APPROVED', 'COMPLETED'))`,
                    ),
                  ),
              inArray(deliveryConsignments.parcelStatus, [
                "ASSIGNED",
                "ACCEPTED",
                "PICKED_UP",
                "OUT_FOR_DELIVERY",
                "FAILED",
              ]),
            ),
          ),
        ),
      )
      .limit(1)
  )[0];
  if (!candidate) {
    if (input.convertCourierFeeToCounter != null) {
      const terminalOrMissing = (
        await tx
          .select()
          .from(deliveryConsignments)
          .where(eq(deliveryConsignments.invoiceId, input.invoiceId))
          .for("update")
          .limit(1)
      )[0];
      if (
        terminalOrMissing &&
        (terminalOrMissing.status === "DELIVERED" ||
          terminalOrMissing.parcelStatus === "DELIVERED" ||
          terminalOrMissing.feeSettledAt != null)
      ) {
        throw new TRPCError({
          code: "CONFLICT",
          message: appErrorMessage({
            what: "تعذر تحويل أجرة التوصيل إلى مقبوضة بالكاونتر بعد تسليم الطرد",
            why: "الطرد ثُبِّت تسليمه أو سُوّيت أجرته المباشرة لدى المندوب أثناء فتح نافذة الدفع، فتحويل الأجرة الآن يُحدث قبضاً مزدوجاً بلا رصيد صرف للمندوب",
            doThis: "حدّث الفاتورة وألغِ خيار شمول أجرة التوصيل بالبطاقة ثم حصّل متبقي البضاعة فقط",
          }),
        });
      }
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "تعذر قبض أجرة التوصيل من الكاونتر لهذه الفاتورة",
          why: "لا توجد إرسالية توصيل نشطة قيد الطريق على هذه الفاتورة (ربما أُلغيت أو أُرجعت للتو)",
          doThis: "حدّث شاشة الفاتورة وألغِ شمول أجرة التوصيل ثم حصّل متبقي البضاعة فقط",
        }),
      });
    }
    return null;
  }

  // القفل بالمفتاح الأوّليّ ثم **إعادة فحص الأهلية تحت القفل**: بين القراءتين قد يكون
  // توريدٌ متزامن أغلقها (صارت DELIVERED/SETTLED) — عندها لا شيء يُدوَّن، والقبض على
  // الفاتورة يبقى سليماً (سقفه متبقّي الفاتورة المقفول في processPayment).
  let cn = (
    await tx
      .select()
      .from(deliveryConsignments)
      .where(eq(deliveryConsignments.id, Number(candidate.id)))
      .for("update")
      .limit(1)
  )[0];
  if (
    !cn ||
    (cn.status !== "DISPATCHED" && cn.status !== "PARTIAL") ||
    ![
      "DELIVERED",
      "ASSIGNED",
      "ACCEPTED",
      "PICKED_UP",
      "OUT_FOR_DELIVERY",
      "FAILED",
    ].includes(cn.parcelStatus)
  ) {
    if (input.convertCourierFeeToCounter != null) {
      if (
        cn &&
        (cn.status === "DELIVERED" ||
          cn.parcelStatus === "DELIVERED" ||
          cn.feeSettledAt != null)
      ) {
        throw new TRPCError({
          code: "CONFLICT",
          message: appErrorMessage({
            what: "تعذر تحويل أجرة التوصيل إلى مقبوضة بالكاونتر بعد تسليم الطرد",
            why: "الطرد ثُبِّت تسليمه أو سُوّيت أجرته المباشرة لدى المندوب أثناء فتح نافذة الدفع، فتحويل الأجرة الآن يُحدث قبضاً مزدوجاً بلا رصيد صرف للمندوب",
            doThis: "حدّث الفاتورة وألغِ خيار شمول أجرة التوصيل بالبطاقة ثم حصّل متبقي البضاعة فقط",
          }),
        });
      }
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "تعذر قبض أجرة التوصيل من الكاونتر لهذه الفاتورة",
          why: "لا توجد إرسالية توصيل نشطة قيد الطريق على هذه الفاتورة (ربما أُلغيت أو أُرجعت للتو)",
          doThis: "حدّث شاشة الفاتورة وألغِ شمول أجرة التوصيل ثم حصّل متبقي البضاعة فقط",
        }),
      });
    }
    return null;
  }
  const wasInTransit = cn.parcelStatus !== "DELIVERED";
  const fulfillment = await hasFulfillmentCounterContractTx(tx, cn);
  const inTransitAllowed = explicitInTransitRequested || fulfillment;
  const inputAmount = round2(money(input.amount));
  if (inTransitAllowed && inputAmount.gt(0)) {
    const [invoice] = await tx
      .select({ paymentMode: invoices.paymentMode })
      .from(invoices)
      .where(eq(invoices.id, input.invoiceId))
      .limit(1);
    // Unassigned credit cannot release courier claims; explicit credit goods assignment can.
    if (
      invoice?.paymentMode === "CREDIT" &&
      !(await creditCollectionChoiceTx(tx, cn.id)) &&
      !input.convertCourierFeeToCounter
    )
      return null;
  }
  const rawReceiptIds =
    input.receiptIds ?? (input.receiptId != null ? [input.receiptId] : []);
  const feeReceiptId = input.convertCourierFeeToCounter?.receiptId ?? null;
  const goodsReceiptIds =
    feeReceiptId == null
      ? rawReceiptIds
      : rawReceiptIds.filter((id) => id !== feeReceiptId);
  if (
    inputAmount.gt(0) &&
    (fulfillment || (wasInTransit && goodsReceiptIds.length > 0))
  ) {
    const ids = goodsReceiptIds;
    const evidence = ids.length
      ? await tx
          .select()
          .from(receipts)
          .where(inArray(receipts.id, ids))
          .for("share")
      : [];
    if (
      !ids.length ||
      new Set(ids).size !== ids.length ||
      evidence.length !== ids.length ||
      evidence.some(
        (r) =>
          r.invoiceId !== input.invoiceId ||
          r.branchId !== cn.branchId ||
          r.direction !== "IN" ||
          r.status !== "COMPLETED" ||
          r.createdBy !== input.actorUserId,
      ) ||
      !evidence
        .reduce((sum, r) => sum.plus(r.amount), money(0))
        .eq(inputAmount)
    )
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "تعذر تخفيض مطالبة الناقل",
          why: "إيصالات التحصيل الفعلية لا تطابق الفاتورة والمبلغ والفرع",
          doThis:
            "أعد المحاولة من شاشة تحصيل الفاتورة بإثبات الدفع الأصلي؛ لا تسجل قبضاً أو تحرير عهدة يدوياً",
        }),
      });
  }
  if (wasInTransit) {
    if (!inTransitAllowed) return null;
    assertCounterCollectionPrelocked(tx, input.invoiceId, cn);
  }

  // رجوعٌ مُعلَن = تعرّضُ الإرسالية حُرِّر سلفاً (COD_RELEASED:DECLARED_RETURN) — تدوينُ
  // قبضٍ فوقه يحرّر نفس التعرّض مرّتين ويجعل الاسترجاع الفعليّ متعذّراً. حالةٌ متناقضة
  // (طردٌ «مُسلَّم» و«راجع» معاً) تُرفض بصوتٍ عالٍ لا تخطٍّ صامت — قرارها للمدير.
  assertNotReturnDeclared(cn, "collect");
  cn = await attachUnattachedInvoiceChargesTx(tx, Number(cn.id), {
    userId: input.actorUserId,
    branchId: Number(cn.branchId),
  });

  // idempotency على refKey: الفهرس الفريد على eventKey هو الإنفاذ النهائيّ، والفحص الصريح
  // هنا يجعل الإعادة no-op هادئاً بدل إسقاط معاملة القبض كلّها بـER_DUP_ENTRY.
  const eventKey = `CN:${Number(cn.id)}:COUNTER:${input.refKey}`;
  const already = (
    await tx
      .select({ id: deliveryEvents.id })
      .from(deliveryEvents)
      .where(eq(deliveryEvents.eventKey, eventKey))
      .limit(1)
  )[0];
  if (already) return null;

  const liveRemainingBefore = round2(
    money(cn.codAmount)
      .minus(money(cn.collectedAmount ?? "0"))
      .minus(money(cn.counterSettledAmount ?? "0")),
  );
  // مقصوصٌ عند الصفر من الجهتين: انحرافٌ تاريخيّ قد يجعل المتبقّي سالباً، ودفعةٌ قد تفوقه
  // (جزءٌ منها يسدّد ما ليس على الإرسالية — مشروعٌ على الفاتورة، لا شأن للإرسالية به).
  const applied = Decimal.min(
    inputAmount,
    Decimal.max(liveRemainingBefore, 0),
  );
  let feeConvertedToCounter = false;
  let convertedFeeAmount = money(0);
  if (input.convertCourierFeeToCounter != null) {
    convertedFeeAmount = round2(money(input.convertCourierFeeToCounter.amount));
    if (convertedFeeAmount.lte(0)) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعذر شمول أجرة التوصيل بالبطاقة",
          why: `مبلغ أجرة التوصيل المُرسَل (${convertedFeeAmount.toFixed(2)}) يجب أن يكون أكبر من صفر`,
          doThis: "أدخل قيمة أجرة التوصيل الفعلية للمندوب ثم أعد التأكيد",
        }),
      });
    }
    if (cn.feeCollection === "SHOP") {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "تعذر قبض أجرة التوصيل من العميل",
          why: "هذا الطلب مشمول بتوصيل مجاني على حساب المكتبة ولا تُقبض أجرة توصيل من الزبون",
          doThis: "ألغِ خيار شمول أجرة التوصيل بالبطاقة وحصّل قيمة الفاتورة فقط",
        }),
      });
    }
    if (
      !wasInTransit ||
      cn.status === "DELIVERED" ||
      cn.feeSettledAt != null
    ) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "تعذر تحويل أجرة التوصيل إلى مقبوضة بالكاونتر بعد تسليم الطرد",
          why: "الطرد ثُبِّت تسليمه أو سُوّيت أجرته المباشرة لدى المندوب أثناء فتح نافذة الدفع، فتحويل الأجرة الآن يُحدث قبضاً مزدوجاً بلا رصيد صرف للمندوب",
          doThis: "حدّث الفاتورة وألغِ خيار شمول أجرة التوصيل بالبطاقة ثم حصّل متبقي البضاعة فقط",
        }),
      });
    }
    const existingCnFee = round2(money(cn.deliveryFee ?? "0"));
    if (existingCnFee.gt(0) && !existingCnFee.eq(convertedFeeAmount)) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "تعذر تحويل أجرة التوصيل إلى مقبوضة بالبطاقة",
          why: `مبلغ الأجرة المقبوض (${convertedFeeAmount.toFixed(2)}) لا يطابق أجرة المندوب المثبتة (${existingCnFee.toFixed(2)})`,
          doThis: `اضبط مبلغ أجرة التوصيل على ${existingCnFee.toFixed(2)} د.ع بالضبط لحفظ حق المندوب`,
        }),
      });
    }
    if (cn.feeCollection !== "COURIER") {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "تعذر قبض أجرة التوصيل من العميل مرّة ثانية",
          why: "أجرة التوصيل لهذه الإرسالية مقبوضة بالكاونتر مسبقاً ولا يصحّ تكرار قبضها",
          doThis: "حدّث الفاتورة وألغِ خيار شمول أجرة التوصيل ثم حصّل متبقي البضاعة فقط",
        }),
      });
    }
    feeConvertedToCounter = true;
  }

  const wantsZeroRemainingDeliveryConfirm =
    input.confirmDeliveryIfZeroRemaining === true &&
    wasInTransit &&
    round2(liveRemainingBefore.minus(applied)).isZero();

  if (
    applied.lte(0) &&
    !feeConvertedToCounter &&
    !wantsZeroRemainingDeliveryConfirm
  ) {
    return null;
  }

  const newCounterSettled = round2(
    money(cn.counterSettledAmount ?? "0").plus(applied),
  );
  const liveRemaining = round2(liveRemainingBefore.minus(applied));

  /**
   * **عهدةُ التحصيل المعلّقة = مُحصَّلٌ لم يُورَّد بعد** (Codex P2 #8 — ٢٢/٨): كان الشرط يمنع
   * الإغلاق ما دام `collectedAmount>0` — لكن `collectedAmount` عمودُ **تاريخٍ تراكميّ** لا
   * يُمحى بعد التوريد الجزئيّ. النتيجة: كشفٌ يُحصّل 12k من 20k ⇒ الشركة تورّد الـ12k ⇒
   * `collectedAmount` يبقى 12k (تاريخ) والعهدةُ الفعليّة صفرٌ. يأتي الزبونُ ويسدّد الـ8k
   * بالكاونتر ⇒ الشرطُ القديم يُبقي الطردَ زومبي في طابور التوريد بلا شيءٍ يُورَّد.
   *
   * الإصلاح: قياسُ النقد من الدفتر الذي يكذّبه الواقعُ لا الصفوف التاريخيّة:
   * `COD_COLLECTED − (COD_REMITTED + COD_RETURNED + COD_WRITTEN_OFF)` لهذه الإرسالية.
   */
  const custodyRow = (
    await tx
      .select({
        pending: sql<string>`COALESCE(SUM(CASE
          WHEN ${deliveryLedgerEntries.entryType} = 'COD_COLLECTED' THEN ${deliveryLedgerEntries.amount}
          WHEN ${deliveryLedgerEntries.entryType} IN ('COD_REMITTED','COD_RETURNED','COD_WRITTEN_OFF') THEN -${deliveryLedgerEntries.amount}
          ELSE 0 END), 0)`,
      })
      .from(deliveryLedgerEntries)
      .where(
        and(
          eq(deliveryLedgerEntries.consignmentId, Number(cn.id)),
          effectiveDeliveryLedgerEntrySql(),
        ),
      )
  )[0];
  const pendingCustody = round2(money(custodyRow?.pending ?? "0"));
  const noPendingCustody = pendingCustody.lte(0);
  const confirmInTransitDelivery =
    input.confirmDeliveryIfZeroRemaining === true &&
    wasInTransit &&
    liveRemaining.isZero() &&
    noPendingCustody;
  const close =
    (cn.parcelStatus === "DELIVERED" || confirmInTransitDelivery) &&
    liveRemaining.isZero() &&
    noPendingCustody;
  if (close) assertConsignmentStatusTransition(cn.status, "DELIVERED");

  const shouldBumpClaim = wasInTransit || fulfillment || feeConvertedToCounter;
  const now = new Date();
  const nextMoneyStatus = close
    ? round2(money(cn.codAmount)).gt(0)
      ? ("SETTLED" as const)
      : ("NOT_APPLICABLE" as const)
    : shouldBumpClaim && liveRemaining.isZero() && noPendingCustody
      ? ("NOT_APPLICABLE" as const)
      : cn.moneyStatus;

  await tx
    .update(deliveryConsignments)
    .set({
      counterSettledAmount: toDbMoney(newCounterSettled),
      ...(feeConvertedToCounter
        ? {
            feeCollection: "COUNTER" as const,
            deliveryFee: toDbMoney(convertedFeeAmount),
            feeSettledAt: null,
          }
        : {}),
      ...(shouldBumpClaim
        ? {
            codClaimVersion: cn.codClaimVersion + 1,
          }
        : {}),
      ...(confirmInTransitDelivery
        ? {
            parcelStatus: "DELIVERED" as const,
            courierDeliveredAt: now,
          }
        : {}),
      ...(close
        ? {
            status: "DELIVERED" as const,
            moneyStatus: nextMoneyStatus,
            settledAt: now,
          }
        : nextMoneyStatus !== cn.moneyStatus
          ? { moneyStatus: nextMoneyStatus }
          : {}),
    })
    .where(eq(deliveryConsignments.id, Number(cn.id)));

  if (applied.gt(0)) {
    // COD_RELEASED لا COD_COLLECTED: تحريرُ تعرّضٍ بلا مساس عهدة — النقد لم يمرّ بيد الجهة.
    await appendDeliveryLedgerEntry(tx, {
      eventKey,
      partyId: Number(cn.partyId),
      consignmentId: Number(cn.id),
      branchId: Number(cn.branchId),
      entryType: "COD_RELEASED",
      amount: toDbMoney(applied),
      actorUserId: input.actorUserId,
      notes: `سداد كاونتري ${!wasInTransit ? "بعد ثبوت التسليم" : "أثناء التوصيل"} ${cn.consignmentNumber}`,
    });
  }
  await appendDeliveryEvent(tx, {
    eventKey,
    consignmentId: Number(cn.id),
    eventType: "COUNTER_SETTLED",
    fromParcelStatus: cn.parcelStatus,
    toParcelStatus: confirmInTransitDelivery ? "DELIVERED" : cn.parcelStatus,
    fromMoneyStatus: cn.moneyStatus,
    toMoneyStatus: nextMoneyStatus,
    actorUserId: input.actorUserId,
    payload: {
      source: "COUNTER",
      amount: toDbMoney(applied),
      refKey: input.refKey,
      ...(feeConvertedToCounter
        ? {
            feeConvertedToCounter: true,
            feeReceiptId: input.convertCourierFeeToCounter?.receiptId ?? null,
            deliveryFee: toDbMoney(convertedFeeAmount),
          }
        : {}),
    },
  });

  if (confirmInTransitDelivery) {
    await appendDeliveryEvent(tx, {
      eventKey: `${eventKey}:DELIVERED`,
      consignmentId: Number(cn.id),
      eventType: "DELIVERED",
      fromParcelStatus: cn.parcelStatus,
      toParcelStatus: "DELIVERED",
      fromMoneyStatus: cn.moneyStatus,
      toMoneyStatus: nextMoneyStatus,
      actorUserId: input.actorUserId,
      payload: {
        source: "COUNTER",
        refKey: input.refKey,
        zeroRemainingConfirmed: true,
      },
    });
    await recognizeDeliveredShipmentFeeTx(
      tx,
      Number(cn.id),
      { userId: input.actorUserId },
      now,
    );
    await syncConsignmentSourceDeliveredTx(
      tx,
      {
        id: Number(cn.id),
        branchId: Number(cn.branchId),
        workOrderId: cn.workOrderId,
        invoiceId: cn.invoiceId,
        fulfillmentRequestId: cn.fulfillmentRequestId,
        sourceType: cn.sourceType,
        sourceId: Number(cn.sourceId),
      },
      { userId: input.actorUserId },
      now,
    );
  }

  if (cn.invoiceId != null) {
    await syncInvoiceSadaqahInTx(tx, Number(cn.invoiceId), input.actorUserId);
  }
  let acknowledgementCnId = cn.id;
  let acknowledgementVersion = cn.codClaimVersion + 1;
  if (shouldBumpClaim) {
    const [membership] = await tx
      .select({ leaderId: deliveryShipmentMembers.leaderConsignmentId })
      .from(deliveryShipmentMembers)
      .where(eq(deliveryShipmentMembers.consignmentId, cn.id))
      .limit(1);
    if (membership && membership.leaderId !== cn.id) {
      const [leader] = await tx
        .select()
        .from(deliveryConsignments)
        .where(eq(deliveryConsignments.id, membership.leaderId))
        .for("update")
        .limit(1);
      if (
        !leader ||
        leader.partyId !== cn.partyId ||
        leader.branchId !== cn.branchId ||
        (leader.fulfillmentRequestId ?? null) !==
          (cn.fulfillmentRequestId ?? null)
      )
        throw new TRPCError({
          code: "CONFLICT",
          message: appErrorMessage({
            what: "تعذر تحديث مطالبة الشحنة",
            why: "قائد الشحنة لا يطابق مستند التجهيز والجهة والفرع",
            doThis:
              "حدّث الشحنة وراجع روابط أعضائها مع المسؤول قبل إعادة التحصيل",
          }),
        });
      acknowledgementCnId = leader.id;
      acknowledgementVersion = leader.codClaimVersion + 1;
      await tx
        .update(deliveryConsignments)
        .set({ codClaimVersion: acknowledgementVersion })
        .where(eq(deliveryConsignments.id, leader.id));
    }
    await appendDeliveryEvent(tx, {
      eventKey: `${eventKey}:CLAIM_CHANGED`,
      consignmentId: acknowledgementCnId,
      eventType: "COD_CLAIM_CHANGED",
      actorUserId: input.actorUserId,
      payload: {
        invoiceId: input.invoiceId,
        receiptId: input.receiptId,
        claimVersion: acknowledgementVersion,
        ackRequired: true,
        liveRemaining: toDbMoney(liveRemaining),
        ...(feeConvertedToCounter
          ? {
              feeCollection: "COUNTER",
              deliveryFee: toDbMoney(convertedFeeAmount),
            }
          : {}),
      },
    });
  }

  return {
    consignmentId: Number(cn.id),
    applied: toDbMoney(applied),
    liveRemaining: toDbMoney(liveRemaining),
    closed: close,
    ...(feeConvertedToCounter ? { feeConvertedToCounter: true } : {}),
    ...(confirmInTransitDelivery ? { deliveryConfirmed: true } : {}),
    ...(shouldBumpClaim
      ? {
          claimVersion: acknowledgementVersion,
          notice: liveRemaining.isZero()
            ? feeConvertedToCounter
              ? `تحديث مالي فوري: الزبون سدد الفاتورة والتوصيل بالبطاقة — المطلوب قبضه عند الباب 0 د.ع، وأجرة المندوب (${toDbMoney(convertedFeeAmount)} د.ع) قيدت لصالحه لدى المكتبة.`
              : "تحديث مالي فوري: الزبون سدد قيمة الفاتورة بالكامل — لا يُقبض منه مبلغ بضاعة عند الباب."
            : "ثبت القبض في المكتبة وتغير مبلغ مطالبة الناقل؛ على الناقل الإقرار بالنسخة الجديدة قبل التحصيل.",
        }
      : {}),
  };
}
