/* ============================================================================
 * D3 (PR #5 / R2-12): التراجع الذري عن تأكيد التسليم (undoDeliveryConfirmation)
 *
 * يفكّ الباب المغلق عندما يؤكّد المندوب أو الموظف تسليم إرسالية مستقلة بالخطأ
 * (سواء بـ COD > 0 أو بـ COD = 0 / NOT_APPLICABLE) قبل أي أثر لاحق:
 *
 * الضمانات الصارمة:
 *  1) إرسالية مستقلة غير مجمّعة (`assertStandaloneConsignmentTx`)، صلاحية مدير/مالك.
 *  2) غياب أي أثر لاحق: لا توريد نقدي، لا سداد كاونتري، لا أجرة مسوّاة، لا مرتجع على
 *     الفاتورة، لا نقاط ولاء مستهلَكة، لا تشغيلة عمولات معتمدة للفترة، وفترة محاسبية مفتوحة.
 *  3) عكس جميع الآثار الـ ٧ ذرياً في معاملة واحدة (مع مفاتيح دورة `:U{cycle}`):
 *     (1) عكس قيد `PAYMENT_IN:COURIER_DELIVERY` (`Dr AR / Cr DELIVERY_FLOAT`)
 *     (2) عكس عهدة المندوب (`COD_COLLECTED` / `SHORTFALL_ASSIGNED`) وتصفير `custodyRecognizedAt`
 *     (3) عكس تحصيلات الأجور الإضافية (`fulfillmentChargePayments` / `fulfillmentCharges`)
 *     (4) عكس استحقاق الأجرة (`FEE_EARNED` / `DELIVERY_FEE_ACCRUAL`)
 *     (5) إعادة رصيد الفاتورة والعميل (`invoices.paidAmount`, `customers.currentBalance`)
 *     (6) إعادة طلب المتجر إلى `SHIPPED` وعكس نقاط الولاء المكتسبة إن وُجدت
 *     (7) إعادة مزامنة الصدقة وإرجاع الطرد إلى `OUT_FOR_DELIVERY` + `DISPATCHED`
 * ========================================================================== */
import Decimal from "decimal.js";
import { TRPCError } from "@trpc/server";
import { appErrorMessage } from "@shared/errors";
import { and, eq, inArray, sql } from "drizzle-orm";
import {
  accountingEntries,
  commissionRuns,
  customers,
  deliveryConsignments,
  deliveryEvents,
  deliveryLedgerEntries,
  deliveryParties,
  invoices,
  loyaltyAccounts,
  loyaltyLedgerEntries,
  onlineOrders,
  workOrders,
} from "../../../drizzle/schema";
import { recordWorkOrderEvent } from "../workOrderEvents";
import { reverseOnlineOrderLoyaltyPoints } from "../storeAdmin/loyaltyService";
import {
  fulfillmentChargePayments,
  fulfillmentCharges,
} from "../../../drizzle/fulfillmentSchema";
import { withTx } from "../tx";
import { money, round2, toDbMoney } from "../money";
import {
  adjustCustomerBalance,
  adjustDeliveryBalance,
  computeInvoiceStatus,
  postEntry,
} from "../ledgerService";
import {
  createPostingIntent,
  signedPostingLines,
} from "../accounting/postingEngine";
import { assertPeriodOpen } from "../periodLockService";
import { logAuditTx } from "../auditService";
import { syncInvoiceSadaqahInTx } from "../zakatSadaqah/invoiceHook";
import {
  checkIdempotency,
  idempotencyHash,
  recordIdempotencyKey,
} from "../idempotency";
import { appendDeliveryEvent, appendDeliveryLedgerEntry } from "./lifecycle";
import { assertStandaloneConsignmentTx } from "./shipments";
import type { DeliveryTxActor } from "./types";

export interface UndoDeliveryConfirmationInput {
  consignmentId: number;
  reason: string;
  clientRequestId?: string | null;
}

export interface UndoDeliveryConfirmationResult {
  consignmentId: number;
  consignmentNumber: string;
  undone: true;
  undoCycle: number;
  reversedCustomerCredit: string;
  reversedCustody: string;
  reversedFee: string;
  idempotentReplay?: boolean;
}

function periodOfDate(d: Date): string {
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  return `${y}-${m}`;
}

export async function undoDeliveryConfirmation(
  input: UndoDeliveryConfirmationInput,
  actor: DeliveryTxActor & { isOwner?: boolean },
): Promise<UndoDeliveryConfirmationResult> {
  const isElevated =
    actor.role === "manager" ||
    actor.role === "admin" ||
    actor.isOwner === true;
  if (!isElevated) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: appErrorMessage({
        what: "التراجع عن تأكيد التسليم محصور بالمدير أو المالك فقط",
        why: "إلغاء تأكيد التسليم يعكس قيد تبرئة ذمة العميل وعهدة المندوب واستحقاق الأجرة.",
        doThis: "اطلب من مدير الفرع أو المالك تنفيذ التراجع بعد التحقق من الطرد.",
      }),
    });
  }
  const reason = input.reason?.trim() ?? "";
  if (reason.length < 5) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "سبب التراجع عن تأكيد التسليم قصير جداً",
        why: "يجب توثيق سبب التراجع بوضوح في سجل الإرسالية والتدقيق.",
        doThis: "أدخل سبباً لا يقل عن ٥ أحرف ثم أعد التنفيذ.",
      }),
    });
  }

  return withTx(async (tx) => {
    const consignmentId = Number(input.consignmentId);
    const payloadHash = idempotencyHash({ consignmentId, reason, op: "undoDelivery" });
    if (input.clientRequestId) {
      const replay = await checkIdempotency(
        tx,
        "delivery.undoDeliveryConfirmation",
        input.clientRequestId,
        payloadHash,
        { forUpdate: true },
      );
      if (replay != null) {
        const [existingCn] = await tx
          .select({ consignmentNumber: deliveryConsignments.consignmentNumber })
          .from(deliveryConsignments)
          .where(eq(deliveryConsignments.id, consignmentId))
          .limit(1);
        return {
          consignmentId,
          consignmentNumber: existingCn?.consignmentNumber ?? `#${consignmentId}`,
          undone: true as const,
          undoCycle: 0,
          reversedCustomerCredit: "0.00",
          reversedCustody: "0.00",
          reversedFee: "0.00",
          idempotentReplay: true,
        };
      }
    }

    const [preview] = await tx
      .select({
        partyId: deliveryConsignments.partyId,
        sourceType: deliveryConsignments.sourceType,
      })
      .from(deliveryConsignments)
      .where(eq(deliveryConsignments.id, consignmentId))
      .limit(1);
    if (!preview) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "الإرسالية غير موجودة",
          why: `لم يُعثر على إرسالية بالمعرّف #${consignmentId}.`,
          doThis: "حدّث قائمة الإرساليات واختر إرسالية صحيحة.",
        }),
      });
    }
    if (
      preview.sourceType === "AFTERCARE_EXECUTION" ||
      preview.sourceType === "FULFILLMENT_REQUEST"
    ) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "هذا النوع من الإرساليات لا يقبل التراجع عن تأكيد التسليم من هنا",
          why: `مصدر الإرسالية (${preview.sourceType}) له دورة حياة مستقلة.`,
          doThis: "عالج الحالة من الشاشة المخصصة لمصدر الطلب.",
        }),
      });
    }

    // ترتيب القفل الموحّد: deliveryParties -> deliveryConsignments -> invoices -> customers
    await tx
      .select({ id: deliveryParties.id })
      .from(deliveryParties)
      .where(eq(deliveryParties.id, Number(preview.partyId)))
      .for("update")
      .limit(1);
    await assertStandaloneConsignmentTx(tx, consignmentId, "التراجع عن تأكيد التسليم", {
      currentRead: true,
    });

    const [cn] = await tx
      .select()
      .from(deliveryConsignments)
      .where(eq(deliveryConsignments.id, consignmentId))
      .for("update")
      .limit(1);
    if (!cn) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "الإرسالية غير موجودة",
          why: `لم يُعثر على إرسالية بالمعرّف #${consignmentId}.`,
          doThis: "حدّث قائمة الإرساليات وتحقق من الرقم.",
        }),
      });
    }
    const scopedBranch =
      actor.role === "admin" || actor.isOwner ? null : (actor.branchId ?? null);
    if (scopedBranch != null && Number(cn.branchId) !== scopedBranch) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: appErrorMessage({
          what: "الإرسالية تخصّ فرعاً آخر",
          why: `لا تملك صلاحية التراجع عن إرسالية الفرع #${cn.branchId}.`,
          doThis: "اطلب من مدير الفرع المختص أو المالك تنفيذ التراجع.",
        }),
      });
    }

    if (
      cn.parcelStatus !== "DELIVERED" ||
      cn.courierDeliveredAt == null ||
      cn.invoiceId == null ||
      cn.status === "RETURNED" ||
      cn.status === "CANCELLED"
    ) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: `لا يمكن التراجع عن تأكيد التسليم للإرسالية ${cn.consignmentNumber}`,
          why: `حالة الإرسالية (${cn.status} / ${cn.parcelStatus}) ليست في حالة تسليم مكتمل قابل للتراجع.`,
          doThis: "تحقق من حالة الطرد؛ التراجع متاح فقط بعد تأكيد التسليم وقبل أي توريد أو تسوية.",
        }),
      });
    }

    // حارس الفترة المحاسبية + العمولات المعتمدة
    await assertPeriodOpen(tx, cn.courierDeliveredAt);
    const deliveryPeriod = periodOfDate(cn.courierDeliveredAt);
    const [lockedCommRun] = await tx
      .select({ id: commissionRuns.id, status: commissionRuns.status })
      .from(commissionRuns)
      .where(
        and(
          eq(commissionRuns.period, deliveryPeriod),
          eq(commissionRuns.status, "approved"),
        ),
      )
      .limit(1);
    if (lockedCommRun) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "لا يمكن التراجع عن التسليم بعد اعتماد تشغيلة العمولات",
          why: `تشغيلة العمولات لفترة ${deliveryPeriod} معتمدة بالفعل (#${lockedCommRun.id}).`,
          doThis: "استخدم مسار المرتجعات الرسمي لتسجيل أي تعديل مالي بعد إقفال العمولات.",
        }),
      });
    }

    // حارس غياب أي توريد أو سداد كاونتري أو تسوية أجرة
    if (
      money(cn.collectedAmount ?? 0).gt(0) ||
      money(cn.counterSettledAmount ?? 0).gt(0) ||
      cn.feeSettledAt != null ||
      cn.moneyStatus === "SETTLED" ||
      cn.moneyStatus === "PARTIAL" ||
      cn.status === "PARTIAL"
    ) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: `تعذّر التراجع عن تسليم ${cn.consignmentNumber} لوجود توريد أو تسوية لاحقة`,
          why: "سُجِّل توريد نقدي أو سداد كاونتري أو صرف أجرة على هذه الإرسالية بعد التسليم.",
          doThis: "أوقف التراجع واستخدم مسار المرتجع أو تسوية المندوب المعتمد.",
        }),
      });
    }

    const [remitChargeRow] = await tx
      .select({ id: fulfillmentChargePayments.id })
      .from(fulfillmentChargePayments)
      .where(
        and(
          eq(fulfillmentChargePayments.consignmentId, consignmentId),
          eq(fulfillmentChargePayments.kind, "COURIER_REMITTANCE"),
        ),
      )
      .limit(1);
    if (remitChargeRow) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "تعذّر التراجع لوجود توريد أجور إضافية على الإرسالية",
          why: `تم توريد أجر إضافي مرتبط بالإرسالية ${cn.consignmentNumber}.`,
          doThis: "استخدم مسار المرتجع الرسمي لتسوية الأجور المورّدة.",
        }),
      });
    }

    const [inv] = await tx
      .select()
      .from(invoices)
      .where(eq(invoices.id, Number(cn.invoiceId)))
      .for("update")
      .limit(1);
    if (!inv) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "فاتورة الإرسالية غير موجودة",
          why: `تعذّر العثور على الفاتورة #${cn.invoiceId} المرتبطة بالإرسالية.`,
          doThis: "راجع سجل الإرسالية مع الإدارة قبل أي تعديل.",
        }),
      });
    }
    if (money(inv.returnedTotal ?? 0).gt(0)) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "لا يمكن التراجع عن تسليم فاتورة سُجِّل عليها مرتجع",
          why: `على الفاتورة ${inv.invoiceNumber} مرتجع بقيمة ${money(inv.returnedTotal ?? 0).toFixed(2)} د.ع.`,
          doThis: "أكمل المعالجة عبر شاشة المرتجعات.",
        }),
      });
    }
    if (inv.customerId != null) {
      await tx
        .select({ id: customers.id })
        .from(customers)
        .where(eq(customers.id, Number(inv.customerId)))
        .for("update")
        .limit(1);
    }

    const [undoCycleAgg] = await tx
      .select({ cnt: sql<number>`COUNT(*)` })
      .from(deliveryEvents)
      .where(
        and(
          eq(deliveryEvents.consignmentId, consignmentId),
          eq(deliveryEvents.eventType, "DELIVERY_CONFIRMATION_UNDONE"),
        ),
      );
    const prevUndoCount = Number(undoCycleAgg?.cnt ?? 0);
    const undoCycle = prevUndoCount + 1;
    const activeCycleSuffix = prevUndoCount > 0 ? `:R${prevUndoCount}` : "";

    // فحص نقاط الولاء لطلب المتجر (إن وجد) قبل أي كتابة
    const linkedOnline =
      cn.sourceType === "ONLINE_ORDER"
        ? (
            await tx
              .select()
              .from(onlineOrders)
              .where(eq(onlineOrders.id, Number(cn.sourceId)))
              .for("update")
              .limit(1)
          )[0] ?? null
        : inv.sourceType === "ONLINE"
          ? (
              await tx
                .select()
                .from(onlineOrders)
                .where(eq(onlineOrders.invoiceId, Number(inv.id)))
                .for("update")
                .limit(1)
            )[0] ?? null
          : null;

    let pointsToReverse = 0;
    if (linkedOnline && inv.customerId != null) {
      const [earnedAgg] = await tx
        .select({
          pts: sql<number>`COALESCE(SUM(${loyaltyLedgerEntries.pointsDelta}), 0)`,
        })
        .from(loyaltyLedgerEntries)
        .where(
          and(
            eq(loyaltyLedgerEntries.onlineOrderId, Number(linkedOnline.id)),
            inArray(loyaltyLedgerEntries.entryType, ["ORDER_EARN", "ORDER_REVERSE"]),
          ),
        );
      pointsToReverse = Math.max(0, Number(earnedAgg?.pts ?? 0));
      if (pointsToReverse > 0) {
        const [acct] = await tx
          .select({ bal: loyaltyAccounts.pointsBalance })
          .from(loyaltyAccounts)
          .where(eq(loyaltyAccounts.customerId, Number(inv.customerId)))
          .limit(1);
        if (Number(acct?.bal ?? 0) < pointsToReverse) {
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message: appErrorMessage({
              what: "لا يمكن التراجع عن تسليم طلب المتجر بعد استهلاك نقاط الولاء",
              why: `العميل استهلك جزءاً من نقاط الولاء (${pointsToReverse}) المكتسبة من هذا الطلب.`,
              doThis: "استخدم مسار المرتجعات الرسمي لمعالجة الطلب.",
            }),
          });
        }
      }
    }

    // (1) عكس قيد تبرئة ذمة العميل للدورة النشطة
    const activePaymentKey = `PAYMENT_IN:COURIER_DELIVERY:${consignmentId}${activeCycleSuffix}`;
    const [activePayEntry] = await tx
      .select({ amount: accountingEntries.amount })
      .from(accountingEntries)
      .where(eq(accountingEntries.dedupeKey, activePaymentKey))
      .limit(1);
    const reversedCustomerCredit = round2(money(activePayEntry?.amount ?? "0"));
    if (reversedCustomerCredit.gt(0)) {
      await postEntry(tx, {
        entryType: "PAYMENT_IN",
        postingIntent: createPostingIntent(
          "PAYMENT_IN_COURIER",
          "PAYMENT_IN",
          signedPostingLines("DELIVERY_FLOAT", "AR", reversedCustomerCredit.neg()),
        ),
        dedupeKey: `PAYMENT_IN:COURIER_DELIVERY_UNDO:${consignmentId}:U${undoCycle}`,
        branchId: Number(cn.branchId),
        invoiceId: Number(inv.id),
        customerId: inv.customerId != null ? Number(inv.customerId) : null,
        deliveryPartyId: Number(cn.partyId),
        amount: reversedCustomerCredit.neg(),
        notes: `عكس تحصيل تسليم بالإرسالية ${cn.consignmentNumber} (تراجع #${undoCycle}) — ${reason}`,
        createdBy: actor.userId,
      });

      // (5) استعادة رصيد الفاتورة والعميل
      const nextPaid = round2(
        Decimal.max(0, money(inv.paidAmount ?? 0).minus(reversedCustomerCredit)),
      );
      await tx
        .update(invoices)
        .set({
          paidAmount: toDbMoney(nextPaid),
          status: computeInvoiceStatus(
            String(inv.total),
            toDbMoney(nextPaid),
            String(inv.returnedTotal ?? "0"),
          ),
        })
        .where(eq(invoices.id, Number(inv.id)));
      if (inv.customerId != null) {
        await adjustCustomerBalance(tx, Number(inv.customerId), reversedCustomerCredit);
      }
    }

    // (2) عكس عهدة المندوب (`COD_COLLECTED` / `SHORTFALL_ASSIGNED`)
    const [codCollectedRow] = await tx
      .select({ amount: deliveryLedgerEntries.amount })
      .from(deliveryLedgerEntries)
      .where(eq(deliveryLedgerEntries.eventKey, `CN:${consignmentId}:COD_COLLECTED${activeCycleSuffix}`))
      .limit(1);
    const [shortfallRow] = await tx
      .select({ amount: deliveryLedgerEntries.amount })
      .from(deliveryLedgerEntries)
      .where(eq(deliveryLedgerEntries.eventKey, `CN:${consignmentId}:SHORTFALL_ASSIGNED${activeCycleSuffix}`))
      .limit(1);
    const revCod = round2(money(codCollectedRow?.amount ?? "0"));
    const revShortfall = round2(money(shortfallRow?.amount ?? "0"));
    const totalReversedCustody = round2(revCod.plus(revShortfall));
    if (totalReversedCustody.gt(0)) {
      await adjustDeliveryBalance(tx, Number(cn.partyId), totalReversedCustody.neg());
      if (revCod.gt(0)) {
        await appendDeliveryLedgerEntry(tx, {
          eventKey: `CN:${consignmentId}:COD_RETURNED:UNDO:U${undoCycle}`,
          partyId: Number(cn.partyId),
          consignmentId,
          branchId: Number(cn.branchId),
          entryType: "COD_RETURNED",
          amount: toDbMoney(revCod),
          actorUserId: actor.userId,
          notes: `عكس عهدة COD بعد التراجع عن تأكيد التسليم — ${reason}`,
        });
      }
      if (revShortfall.gt(0)) {
        await appendDeliveryLedgerEntry(tx, {
          eventKey: `CN:${consignmentId}:SHORTFALL_SETTLED:UNDO:U${undoCycle}`,
          partyId: Number(cn.partyId),
          consignmentId,
          branchId: Number(cn.branchId),
          entryType: "SHORTFALL_SETTLED",
          amount: toDbMoney(revShortfall),
          actorUserId: actor.userId,
          notes: `عكس عجز تحصيل بعد التراجع عن تأكيد التسليم — ${reason}`,
        });
      }
    }

    // (3) عكس تحصيلات الأجور الإضافية المرتبطة بالتأكيد
    const chargeColls = await tx
      .select()
      .from(fulfillmentChargePayments)
      .where(
        and(
          eq(fulfillmentChargePayments.consignmentId, consignmentId),
          eq(fulfillmentChargePayments.kind, "COURIER_COLLECTION"),
        ),
      );
    for (const cp of chargeColls) {
      const cpAmt = round2(money(cp.amount));
      if (cpAmt.lte(0)) continue;
      const [ch] = await tx
        .select()
        .from(fulfillmentCharges)
        .where(eq(fulfillmentCharges.id, Number(cp.chargeId)))
        .for("update")
        .limit(1);
      if (ch) {
        const nextChargePaid = round2(
          Decimal.max(0, money(ch.paidAmount ?? 0).minus(cpAmt)),
        );
        await tx
          .update(fulfillmentCharges)
          .set({
            paidAmount: toDbMoney(nextChargePaid),
            status: nextChargePaid.gte(money(ch.amount)) ? "COMPLETED" : "APPROVED",
          })
          .where(eq(fulfillmentCharges.id, Number(ch.id)));
        await postEntry(tx, {
          entryType: "PAYMENT_IN",
          postingIntent: createPostingIntent(
            "FULFILLMENT_CHARGE_CUSTODY",
            "PAYMENT_IN",
            signedPostingLines("DELIVERY_FLOAT", "AR", cpAmt.neg()),
          ),
          postingSourceComponents: {
            roleDebits: { AR: toDbMoney(cpAmt) },
            roleCredits: { DELIVERY_FLOAT: toDbMoney(cpAmt) },
          },
          dedupeKey: `FULFILLMENT_CHARGE_CUSTODY_UNDO:${consignmentId}:${ch.id}:${cp.id}:U${undoCycle}`,
          branchId: Number(cn.branchId),
          customerId: ch.customerId != null ? Number(ch.customerId) : null,
          deliveryPartyId: Number(cn.partyId),
          amount: cpAmt.neg(),
          notes: `عكس تحصيل أجر #${ch.id} ضمن ${cn.consignmentNumber} (تراجع #${undoCycle}) — ${reason}`,
          createdBy: actor.userId,
        });
        if (ch.customerId != null) {
          await adjustCustomerBalance(tx, Number(ch.customerId), cpAmt);
        }
      }
      await tx
        .delete(fulfillmentChargePayments)
        .where(eq(fulfillmentChargePayments.id, Number(cp.id)));
    }

    // (4) عكس استحقاق أجرة التوصيل
    const [feeAgg] = await tx
      .select({
        netFee: sql<string>`COALESCE(SUM(CASE WHEN ${deliveryLedgerEntries.entryType} = 'FEE_EARNED' THEN ${deliveryLedgerEntries.amount} WHEN ${deliveryLedgerEntries.entryType} IN ('FEE_REFUNDED', 'FEE_PAID') THEN -${deliveryLedgerEntries.amount} ELSE 0 END), 0)`,
      })
      .from(deliveryLedgerEntries)
      .where(eq(deliveryLedgerEntries.consignmentId, consignmentId));
    const reversedFee = round2(Decimal.max(0, money(feeAgg?.netFee ?? "0")));
    if (reversedFee.gt(0)) {
      await appendDeliveryLedgerEntry(tx, {
        eventKey: `CN:${consignmentId}:FEE_REFUNDED:UNDO:U${undoCycle}`,
        partyId: Number(cn.partyId),
        consignmentId,
        branchId: Number(cn.branchId),
        entryType: "FEE_REFUNDED",
        amount: toDbMoney(reversedFee),
        actorUserId: actor.userId,
        notes: `عكس استحقاق أجرة توصيل بعد التراجع عن تأكيد التسليم — ${reason}`,
      });
      if (cn.feeCollection === "SHOP") {
        await postEntry(tx, {
          entryType: "DELIVERY_FEE",
          postingIntent: createPostingIntent(
            "DELIVERY_FEE_ACCRUAL",
            "DELIVERY_FEE",
            signedPostingLines("DELIVERY_EXPENSE", "COURIER_PAYABLE", reversedFee.neg()),
          ),
          dedupeKey: `DELIVERY_FEE_ACCRUAL_UNDO:${consignmentId}:U${undoCycle}`,
          branchId: Number(cn.branchId),
          invoiceId: Number(inv.id),
          deliveryPartyId: Number(cn.partyId),
          amount: reversedFee.neg(),
          cost: reversedFee.neg(),
          profit: reversedFee,
          notes: `عكس استحقاق أجرة توصيل ${cn.consignmentNumber} (تراجع #${undoCycle})`,
          createdBy: actor.userId,
        });
      }
    }

    // (6) إعادة طلب المتجر إلى SHIPPED وعكس نقاط الولاء المكتسبة غير المستهلكة
    if (linkedOnline) {
      await tx
        .update(onlineOrders)
        .set({ status: "SHIPPED" })
        .where(eq(onlineOrders.id, Number(linkedOnline.id)));
      if (pointsToReverse > 0) {
        await reverseOnlineOrderLoyaltyPoints(tx, {
          onlineOrderId: Number(linkedOnline.id),
          remainingNetMerchandiseIqd: "0",
          idempotencyKey: `UNDO_DLV:${consignmentId}:U${undoCycle}`,
          reasonLabel: `عكس نقاط ولاء بعد التراجع عن تأكيد تسليم ${cn.consignmentNumber}`,
        });
      }
    }

    // (6b) إعادة أمر الشغل المرتبط (إن كان DELIVERED) إلى READY حتى لا يعلق منسلخاً عن الإرسالية
    const linkedWoId =
      cn.workOrderId != null
        ? Number(cn.workOrderId)
        : inv?.sourceType === "WORKORDER" && inv?.sourceId != null
          ? Number(inv.sourceId)
          : null;
    if (linkedWoId != null) {
      const [linkedWo] = await tx
        .select({ id: workOrders.id, status: workOrders.status })
        .from(workOrders)
        .where(eq(workOrders.id, linkedWoId))
        .for("update")
        .limit(1);
      if (linkedWo && linkedWo.status === "DELIVERED") {
        await tx
          .update(workOrders)
          .set({ status: "READY", deliveredAt: null })
          .where(eq(workOrders.id, Number(linkedWo.id)));
        await recordWorkOrderEvent(tx, {
          workOrderId: Number(linkedWo.id),
          eventType: "STATUS_REOPENED",
          fromStatus: "DELIVERED",
          toStatus: "READY",
          branchId: Number(cn.branchId),
          actorUserId: actor.userId,
          seq: `UNDO_DLV:${consignmentId}:U${undoCycle}`,
          payload: {
            source: "DELIVERY_CONFIRMATION_UNDONE",
            consignmentId,
            consignmentNumber: cn.consignmentNumber,
            undoCycle,
            reason,
          },
        });
      }
    }

    // (7) إعادة الإرسالية إلى OUT_FOR_DELIVERY / DISPATCHED ومزامنة الصدقة
    const nextMoneyStatus = money(cn.codAmount ?? 0).gt(0)
      ? ("UNSETTLED" as const)
      : ("NOT_APPLICABLE" as const);
    await tx
      .update(deliveryConsignments)
      .set({
        status: "DISPATCHED",
        parcelStatus: "OUT_FOR_DELIVERY",
        moneyStatus: nextMoneyStatus,
        courierDeliveredAt: null,
        settledAt: null,
        custodyRecognizedAt: null,
      })
      .where(eq(deliveryConsignments.id, consignmentId));

    await syncInvoiceSadaqahInTx(tx, Number(inv.id), actor.userId);

    await appendDeliveryEvent(tx, {
      eventKey: `CN:${consignmentId}:DELIVERY_CONFIRMATION_UNDONE:U${undoCycle}`,
      consignmentId,
      eventType: "DELIVERY_CONFIRMATION_UNDONE",
      fromParcelStatus: cn.parcelStatus,
      toParcelStatus: "OUT_FOR_DELIVERY",
      fromMoneyStatus: cn.moneyStatus,
      toMoneyStatus: nextMoneyStatus,
      actorUserId: actor.userId,
      payload: {
        undoCycle,
        reason,
        reversedCustomerCredit: toDbMoney(reversedCustomerCredit),
        reversedCustody: toDbMoney(totalReversedCustody),
        reversedFee: toDbMoney(reversedFee),
        pointsReversed: pointsToReverse,
      },
    });

    await logAuditTx(
      tx,
      { userId: actor.userId, branchId: Number(cn.branchId) },
      {
        action: "delivery.undoDeliveryConfirmation",
        entityType: "deliveryConsignment",
        entityId: consignmentId,
        branchId: Number(cn.branchId),
        newValue: {
          consignmentNumber: cn.consignmentNumber,
          undoCycle,
          reversedCustomerCredit: toDbMoney(reversedCustomerCredit),
          reversedCustody: toDbMoney(totalReversedCustody),
          reversedFee: toDbMoney(reversedFee),
          reason,
        },
      },
    );

    if (input.clientRequestId) {
      await recordIdempotencyKey(
        tx,
        "delivery.undoDeliveryConfirmation",
        input.clientRequestId,
        consignmentId,
        payloadHash,
      );
    }

    return {
      consignmentId,
      consignmentNumber: cn.consignmentNumber,
      undone: true as const,
      undoCycle,
      reversedCustomerCredit: toDbMoney(reversedCustomerCredit),
      reversedCustody: toDbMoney(totalReversedCustody),
      reversedFee: toDbMoney(reversedFee),
    };
  });
}
