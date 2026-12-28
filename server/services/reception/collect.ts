// تسديد دفعة على فاتورة من محطة خدمة الزبائن — ش١، حلّ الحاصرة ح٥ (V8).
//
// لماذا نقطة نهاية مستقلّة لا sales.pay؟ بوّابة sales.pay تشترط sales=FULL بينما قالب
// reception_clerk يخفض sales إلى READ عمداً ⇒ أوّل مطلبٍ للمالك («يسدّد على الفاتورة من
// محطته») كان يسقط بـFORBIDDEN للدور المسمّى باسم المحطة. الحلّ: التفويض إلى **نفس**
// خدمة processPayment (صفر منطق ماليّ جديد) خلف بوّابة المحطة القائمة، بحصرٍ بنيويّ:
// الفاتورة ضمن نطاق طابور الاستقبال (وردية إنشائها RECEPTION) — ليست باباً خلفياً عاماً
// على مبيعات التجزئة (§٩.٢).
import { TRPCError } from "@trpc/server";
import { and, eq, inArray, notInArray } from "drizzle-orm";
import { customers, deliveryConsignments, invoices, reservations, shifts } from "../../../drizzle/schema";
import { fulfillmentCharges } from "../../../drizzle/fulfillmentSchema";
import { isCreditSaleWithinCap } from "@shared/atomicPermissions";
import { appErrorMessage } from "@shared/errors";
import { isDeadInvoiceStatus } from "@shared/invoiceStatus";
import { getDb } from "../../db";
import { assertCreditLimit } from "../../lib/credit";
import { retryOnDeadlock } from "../../lib/retryDeadlock";
import { loadCurrentOperationalAuthorityTx } from "../authorization/currentOperationalAuthority";
import { chargeRemaining } from "../fulfillment/charges";
import { money, round2, toDbMoney } from "../money";
import { readOpeningWindowState } from "../openingModeService";
import { assertPosPaymentMethodEnabled } from "../posPaymentPolicy";
import { processPayment } from "../sale/payment";
import { getOpenShift } from "../shiftService";
import { type Actor, withTx } from "../tx";
import { assertTelecomCollectAllowed } from "./telecom";
import type { CollectOnInvoiceInput } from "./types";

// حارس «الإرسالية بالطريق» انتقل إلى delivery/guards.ts (٩/٨) — صار مشتركاً مع sales.pay
// (كان هنا وحده ⇒ بابان لنفس الفاتورة أحدهما بلا حارس). السلوك والتعليق التاريخي هناك.

export async function collectOnReceptionInvoice(
  input: CollectOnInvoiceInput,
  actor: Actor & { role?: string },
) {
  const effectiveLegs =
    input.payments && input.payments.length > 0
      ? input.payments.map((leg) => ({
          amount: leg.amount,
          method: leg.method,
          reference: leg.reference ?? null,
          externalPaymentAttemptId: leg.externalPaymentAttemptId ?? null,
          externalPaymentDeviceId:
            leg.externalPaymentDeviceId ??
            input.externalPaymentDeviceId ??
            null,
        }))
      : [
          {
            amount: input.amount ?? "0",
            method: (input.method ?? "CASH") as NonNullable<
              CollectOnInvoiceInput["method"]
            >,
            reference: input.reference ?? null,
            externalPaymentAttemptId: input.externalPaymentAttemptId ?? null,
            externalPaymentDeviceId: input.externalPaymentDeviceId ?? null,
          },
        ];
  // رفض قبل جلب الفاتورة/الوردية: مرجع يكتبه الموظف ليس إثبات تسوية خارجية.
  const hasFeeIncluded = money(input.includeDeliveryFeeAmount ?? "0").gt(0);
  if (effectiveLegs.every((leg) => money(leg.amount).lte(0)) && !hasFeeIncluded) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "تعذّر تنفيذ التحصيل بلا مبلغ",
        why: "مجموع دفعات الفاتورة وأمانة أجرة التوصيل يساوي صفراً",
        doThis: "أدخل مبلغ الدفعة المستلم أو فعّل تحصيل أمانة أجرة التوصيل الموجبة",
      }),
    });
  }
  for (const leg of effectiveLegs) {
    assertPosPaymentMethodEnabled(leg.method);
  }
  const db = getDb();
  if (!db)
    throw new TRPCError({
      code: "INTERNAL_SERVER_ERROR",
      message: "قاعدة البيانات غير مهيّأة",
    });

  // الحصر البنيويّ: الفاتورة وُلدت على وردية استقبال — **أو** هي فاتورةُ أمر شغلٍ بلا وردية
  // (٢٠/٨، انظر أدناه). فواتير التجزئة تبقى خارج النطاق: تُسدَّد من شاشة الفواتير لمن يملكها.
  // القراءة استرشادية بلا قفل — processPayment
  // يعيد التحقّق من كل شيءٍ ماليّ تحت FOR UPDATE داخل معاملته.
  const inv = (
    await db
      .select({
        id: invoices.id,
        branchId: invoices.branchId,
        shiftId: invoices.shiftId,
        sourceType: invoices.sourceType,
        paymentMode: invoices.paymentMode,
        hasDelivery: invoices.hasDelivery,
      })
      .from(invoices)
      .where(eq(invoices.id, input.invoiceId))
      .limit(1)
  )[0];
  if (!inv)
    throw new TRPCError({ code: "NOT_FOUND", message: "الفاتورة غير موجودة" });
  const invShift =
    inv.shiftId != null
      ? (
          await db
            .select({ shiftType: shifts.shiftType })
            .from(shifts)
            .where(eq(shifts.id, Number(inv.shiftId)))
            .limit(1)
        )[0]
      : null;
  // ٢٠/٨ — نظيرُ التسامح في `listReceptionInvoices` بالضبط: فاتورةُ أمر شغلٍ خُتِمت
  // `shiftId = NULL` (تسليمٌ بلا وردية RECEPTION مفتوحة) كانت تظهر في الطابور بعد الإصلاح
  // ثمّ **تُرفَض عند القبض** — وهو أسوأ من إخفائها: يراها الموظّف ولا يستطيع تحصيلها.
  // الشرطان يتغيّران معاً أو لا يتغيّران.
  const isReceptionOrPrintShift =
    invShift != null &&
    ["RECEPTION", "PRINT_SERVICES"].includes(invShift.shiftType);
  const isNonRetailChannelOrder =
    inv.sourceType === "WORKORDER" ||
    inv.sourceType === "ONLINE" ||
    inv.sourceType === "ORDER";
  const isCodOrHandoverOrder =
    inv.paymentMode === "COD" ||
    Boolean(
      (
        await db
          .select({ id: deliveryConsignments.id })
          .from(deliveryConsignments)
          .where(
            and(
              eq(deliveryConsignments.invoiceId, Number(inv.id)),
              notInArray(deliveryConsignments.parcelStatus, [
                "CANCELLED",
                "RETURNED",
              ]),
            ),
          )
          .limit(1)
      )[0],
    ) ||
    Boolean(
      (
        await db
          .select({ id: reservations.id })
          .from(reservations)
          .where(eq(reservations.fulfilledInvoiceId, Number(inv.id)))
          .limit(1)
      )[0],
    );
  if (
    !isReceptionOrPrintShift &&
    !isNonRetailChannelOrder &&
    !isCodOrHandoverOrder &&
    !(Boolean(inv.hasDelivery) && hasFeeIncluded)
  ) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message:
        "هذه الفاتورة خارج نطاق محطة خدمة الزبائن والطباعة — تُسدَّد من شاشة الفواتير",
    });
  }
  // «سيدخل المبلغ درجك أنت» (§٨.٥): الدفعة تُنسَب لوردية **القابض** الحاليّ لا لوردية الفاتورة
  // الأصلية — الموظّف يُحاسَب على ما استلمه هو (تأكيد المالك ٥/٨). تفضيل وردية الاستقبال ثم الطباعة.
  const myShift =
    (await getOpenShift(actor.userId, Number(inv.branchId), "RECEPTION")) ??
    (await getOpenShift(
      actor.userId,
      Number(inv.branchId),
      "PRINT_SERVICES",
    )) ??
    (await getOpenShift(actor.userId, Number(inv.branchId)));
  const hasCashLeg = effectiveLegs.some((leg) => leg.method === "CASH");
  const allLegsAreCard =
    effectiveLegs.length > 0 &&
    effectiveLegs.every((leg) => leg.method === "CARD");
  if (hasCashLeg && !myShift) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message:
        "افتح وردية استقبال أو طباعة أولاً — الدفعة النقدية تدخل درجك أنت وتُحاسَب عليها عند الإغلاق",
    });
  }

  // عزل مدير الفرع (قرار المالك ١٢/٨): enforceBranchId يُفرَض على المدير أيضاً (المالك/الأدمن فقط بلا قيد،
  // owner مُطبَّع ⇒ admin) — كان `|| manager` يجعله null فيُحصّل المدير على فاتورة فرعٍ آخر (بطاقة/تحويل).
  const elevated = actor.role === "admin" || actor.isOwner === true;
  const result = await retryOnDeadlock(() =>
    processPayment(
      {
        invoiceId: input.invoiceId,
        amount: input.amount,
        method: input.method ?? effectiveLegs[0]?.method,
        payments: input.payments,
        reference: input.reference ?? null,
        externalPaymentAttemptId: input.externalPaymentAttemptId,
        externalPaymentDeviceId: input.externalPaymentDeviceId,
        allowInTransitCounter: input.allowInTransitCounter ?? allLegsAreCard,
        includeDeliveryFeeAmount: input.includeDeliveryFeeAmount,
        confirmDeliveryNow: input.confirmDeliveryNow,
        shiftId: myShift ? Number(myShift.id) : null,
        enforceBranchId: elevated ? null : (actor.branchId ?? null),
        clientRequestId: input.clientRequestId,
        // ش٥ (§٩.٤): ضوابط رصيد زين **داخل** معاملة الدفع نفسها (مراجعة عدائية ٦/٨): الفحص
        // بمعاملةٍ مستقلّة قبل النداء كان يفتح TOCTOU (كودٌ واحد يُقبَض مرّتين تحت التزامن —
        // أقفال فجوة الحارس تتحرّر قبل إدراج الإيصال) ويرفض الـreplay المشروع بـCONFLICT
        // (الحارس يصطدم بإيصال العملية الأولى نفسها). الخطّاف يُنفَّذ بعد مسار الـreplay.
        // Invoice/delivery guards and counter projection are owned by processPayment for every channel.
        preInsertCheck: async (tx) => {
          for (const leg of effectiveLegs) {
            if (leg.method === "TELECOM") {
              await assertTelecomCollectAllowed(tx, {
                userId: actor.userId,
                branchId: Number(inv.branchId),
                amount: leg.amount,
                reference: leg.reference,
              });
            }
          }
        },
      },
      actor,
    ),
  );
  return {
    ...result,
    collectedIntoShiftId: myShift ? Number(myShift.id) : null,
  };
}

export async function convertHandoverInvoiceToCredit(
  input: {
    invoiceId: number;
    managerOverrideByUserId?: number | null;
  },
  actor: Actor & { role?: string; isOwner?: boolean },
): Promise<{
  invoiceId: number;
  invoiceNumber: string;
  paymentMode: "CREDIT";
  remainingAmount: string;
  approvalMode: "CREDIT_CUSTOMER_WITHIN_LIMIT" | "MANAGER_OVERRIDE";
}> {
  return retryOnDeadlock(() =>
    withTx(async (tx) => {
      const [inv] = await tx
        .select()
        .from(invoices)
        .where(eq(invoices.id, input.invoiceId))
        .for("update")
        .limit(1);
      if (!inv) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: appErrorMessage({
            what: "تعذّر تحويل الفاتورة إلى آجل",
            why: "الفاتورة المطلوبة غير موجودة أو لم تعد متاحة",
            doThis: "حدّث قائمة التسليم وتحقّق من رقم الفاتورة قبل إعادة المحاولة",
          }),
        });
      }
      const elevated = actor.role === "admin" || actor.isOwner === true;
      if (!elevated && actor.branchId != null && Number(inv.branchId) !== Number(actor.branchId)) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: appErrorMessage({
            what: "تعذّر تحويل الفاتورة إلى آجل",
            why: "الفاتورة تخص فرعاً آخر خارج نطاق فرع حسابك الحالي",
            doThis: "انتقل إلى الفرع المالك للفاتورة أو اطلب معالجتها من مخوّل ذلك الفرع",
          }),
        });
      }
      const invShift =
        inv.shiftId != null
          ? (
              await tx
                .select({ shiftType: shifts.shiftType })
                .from(shifts)
                .where(eq(shifts.id, Number(inv.shiftId)))
                .limit(1)
            )[0]
          : null;
      const nullShiftWorkOrder = inv.shiftId == null && inv.sourceType === "WORKORDER";
      const isCodChannelInvoice =
        inv.paymentMode === "COD" ||
        inv.sourceType === "ORDER" ||
        inv.sourceType === "POS";
      if (
        !nullShiftWorkOrder &&
        !isCodChannelInvoice &&
        (!invShift || !["RECEPTION", "PRINT_SERVICES"].includes(invShift.shiftType))
      ) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: appErrorMessage({
            what: "تعذّر تحويل الفاتورة من محطة الاستقبال",
            why: "هذه الفاتورة صادرة خارج نطاق محطة خدمة الزبائن والطباعة",
            doThis: "افتح شاشة الفواتير لمعالجتها من مسار المبيعات المناسب",
          }),
        });
      }
      if (isDeadInvoiceStatus(inv.status)) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: appErrorMessage({
            what: "تعذّر تحويل الفاتورة إلى آجل",
            why: "الفاتورة ملغاة أو مرتجعة بالكامل ولم تعد مفتوحة للتحصيل",
            doThis: "أنشئ طلباً جديداً إن أراد الزبون إعادة الشراء بالآجل",
          }),
        });
      }
      if (inv.customerId == null) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: appErrorMessage({
            what: "تعذّر تحويل الفاتورة إلى آجل",
            why: "الفاتورة غير مربوطة بملف عميل مسجّل يمكن تقييد الذمة عليه",
            doThis: "اربط الفاتورة بعميل مسجّل أو استوفِ قيمتها نقداً",
          }),
        });
      }
      const [activeCn] = await tx
        .select({ id: deliveryConsignments.id })
        .from(deliveryConsignments)
        .where(
          and(
            eq(deliveryConsignments.invoiceId, Number(inv.id)),
            notInArray(deliveryConsignments.status, ["CANCELLED", "RETURNED"]),
          ),
        )
        .limit(1);
      if (activeCn) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: appErrorMessage({
            what: "تعذّر تحويل الفاتورة إلى آجل",
            why: "الفاتورة مسندة حالياً لإرسالية توصيل نشطة",
            doThis: "ألغِ إسناد التوصيل أولاً ثم أعد تنفيذ التحويل للاستلام الآجل",
          }),
        });
      }

      const charges = await tx
        .select()
        .from(fulfillmentCharges)
        .where(
          and(
            eq(fulfillmentCharges.invoiceId, Number(inv.id)),
            inArray(fulfillmentCharges.status, ["APPROVED", "COMPLETED"]),
          ),
        )
        .for("update");
      const extraUnpaid = round2(
        charges.reduce((sum, ch) => sum.plus(money(chargeRemaining(ch))), money(0)),
      );
      const goodsRemRaw = round2(
        money(inv.total)
          .minus(money(inv.returnedTotal ?? "0"))
          .minus(money(inv.paidAmount ?? "0")),
      );
      const goodsRem = goodsRemRaw.gt(0) ? goodsRemRaw : money(0);
      const remaining = round2(goodsRem.plus(extraUnpaid));
      if (remaining.lte(0)) {
        return {
          invoiceId: Number(inv.id),
          invoiceNumber: inv.invoiceNumber,
          paymentMode: "CREDIT" as const,
          remainingAmount: "0.00",
          approvalMode: "CREDIT_CUSTOMER_WITHIN_LIMIT" as const,
        };
      }

      const loadOptionalAuthorityTx = async (userId: number) => {
        try {
          return await loadCurrentOperationalAuthorityTx(tx, userId);
        } catch (err) {
          if (
            err instanceof TRPCError &&
            err.message.includes("حساب منفذ العملية غير موجود في سجل المستخدمين")
          ) {
            return null;
          }
          throw err;
        }
      };

      const isManagerOrAdmin =
        actor.role === "manager" || actor.role === "admin" || actor.isOwner === true;
      const hasManagerOverride = isManagerOrAdmin || input.managerOverrideByUserId != null;
      const openingActive = (await readOpeningWindowState(tx)).active;

      const [custRow] = await tx
        .select({ id: customers.id, isActive: customers.isActive })
        .from(customers)
        .where(eq(customers.id, Number(inv.customerId)))
        .for("update")
        .limit(1);
      if (!custRow || !custRow.isActive) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: appErrorMessage({
            what: "تعذّر تحويل الفاتورة إلى آجل",
            why: "ملف العميل معطّل أو محذوف ولا يجوز فتح ذمة عليه حتى باعتماد مدير",
            doThis: "استوفِ قيمة الفاتورة نقداً أو بالبطاقة، أو اطلب من الإدارة إعادة تفعيل ملف العميل",
          }),
        });
      }

      let approvalMode: "CREDIT_CUSTOMER_WITHIN_LIMIT" | "MANAGER_OVERRIDE";
      if (hasManagerOverride) {
        if (!openingActive) {
          const approverId = input.managerOverrideByUserId ?? actor.userId;
          const approverAuth = await loadOptionalAuthorityTx(Number(approverId));
          const caps = approverAuth?.explicitCaps;
          if (
            approverAuth &&
            !approverAuth.isOwner &&
            caps?.maxCreditSaleLimitIqd !== undefined &&
            !isCreditSaleWithinCap(toDbMoney(remaining), caps)
          ) {
            throw new TRPCError({
              code: "FORBIDDEN",
              message: appErrorMessage({
                what: "مبلغ البيع الاجل يتجاوز سقف المدير المعتمد",
                why: `المتبقي (${remaining.toFixed(2)} د.ع) يتجاوز سقف البيع الآجل المسموح للمدير المعتمد`,
                doThis: "اطلب اعتماد مالك أو مدير بسقف أعلى أو حصّل دفعة تغطي الفرق",
              }),
            });
          }
        }
        approvalMode = "MANAGER_OVERRIDE";
      } else {
        if (!openingActive) {
          try {
            await assertCreditLimit(tx, Number(inv.customerId), remaining, Number(inv.branchId), "CREDIT", {
              alreadyBookedAmount: goodsRem,
            });
          } catch (err) {
            if (err instanceof TRPCError && err.code === "FORBIDDEN") {
              if (err.message.includes("معطّل أو محذوف")) throw err;
              throw new TRPCError({
                code: "FORBIDDEN",
                message: appErrorMessage({
                  what: "اعتماد المدير مطلوب لترحيل متبقي الفاتورة لذمة العميل",
                  why: err.message.includes("نقديٌّ فقط")
                    ? `العميل نقدي فقط ويلزم اعتماد مسؤول لترحيل ${remaining.toFixed(2)} د.ع`
                    : `المبلغ المتبقي (${remaining.toFixed(2)} د.ع) يتجاوز السقف الائتماني المتاح للعميل`,
                  doThis: "أدخل اعتماد المدير لإتمام التسليم الآجل أو حصّل المبلغ الآن",
                }),
              });
            }
            throw err;
          }
          const actorAuth = await loadOptionalAuthorityTx(actor.userId);
          const caps = actorAuth?.explicitCaps;
          if (
            actorAuth &&
            !actorAuth.isOwner &&
            caps?.maxCreditSaleLimitIqd !== undefined &&
            !isCreditSaleWithinCap(toDbMoney(remaining), caps)
          ) {
            throw new TRPCError({
              code: "FORBIDDEN",
              message: appErrorMessage({
                what: "اعتماد المدير مطلوب لترحيل متبقي الفاتورة لذمة العميل",
                why: `المبلغ المتبقي (${remaining.toFixed(2)} د.ع) يتجاوز سقف البيع الآجل المسموح لحسابك`,
                doThis: "أدخل اعتماد المدير لإتمام التسليم الآجل أو حصّل المبلغ الآن",
              }),
            });
          }
        }
        approvalMode = "CREDIT_CUSTOMER_WITHIN_LIMIT";
      }

      if (inv.paymentMode !== "CREDIT") {
        await tx
          .update(invoices)
          .set({ paymentMode: "CREDIT" })
          .where(eq(invoices.id, Number(inv.id)));
      }

      return {
        invoiceId: Number(inv.id),
        invoiceNumber: inv.invoiceNumber,
        paymentMode: "CREDIT" as const,
        remainingAmount: remaining.toFixed(2),
        approvalMode,
      };
    }),
  );
}
