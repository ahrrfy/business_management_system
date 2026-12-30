import { TRPCError } from "@trpc/server";
import Decimal from "decimal.js";
import { and, eq, inArray, like } from "drizzle-orm";
import { appErrorMessage } from "@shared/errors";
import {
  refundRailIsImmediate,
  refundRailNeedsReference,
  refundRailReceiptShape,
  type RefundRail,
} from "@shared/refundRails";
import { orderPayments, receipts, shifts, workOrders } from "../../../drizzle/schema";
import type { Tx } from "../../db";
import { extractInsertId } from "../../lib/insertId";
import { loadOperationUserTx } from "../authorization/operationAuthority";
import { reserveExternalRefundConfirmationTx } from "../externalRefundConfirmation";
import { createPostingIntent, creditLine, debitLine } from "../accounting/postingEngine";
import { logAuditTx } from "../auditService";
import {
  assertApprovedTreasuryOutAvailable,
  assertCashOutAvailable,
  assertNonPhysicalOutReceipt,
  assertTreasuryOutException,
  authorizeExternalTreasuryDisbursement,
  lockMaterializedCashReceiptSourceForWrite,
  type ExternalTreasuryDisbursementApproval,
} from "../cash/cashAvailability";
import { postEntry } from "../ledgerService";
import { money, round2, toDbMoney } from "../money";
import {
  consumeExternalReceiptAllocationsTx,
  lockConfirmedExternalPaymentAttempt,
} from "../posExternalPayment";
import { paymentAssetRole } from "../sale/paymentPosting";
import { type Actor, withTx } from "../tx";
import { recordWorkOrderEvent } from "../workOrderEvents";
import { appliedCollectionsForWorkOrder } from "../deposits";
import { assertWorkOrderBranch, loadWorkOrder } from "./helpers";
import { loadWorkOrderDepositReceiptBalances } from "./depositReceiptSet";

export interface AddWorkOrderDepositLeg {
  method: "CASH" | "CARD";
  amount: string;
  reference?: string | null;
  externalPaymentAttemptId?: number | null;
  externalPaymentDeviceId?: string | null;
}

export interface AddWorkOrderDepositInput {
  workOrderId: number;
  expectedVersion?: number;
  payments: AddWorkOrderDepositLeg[];
  shiftId?: number | null;
  reason?: string | null;
  clientRequestId?: string | null;
}

export async function addWorkOrderDepositInTx(
  tx: Tx,
  input: AddWorkOrderDepositInput,
  actor: Actor & { role?: string; isOwner?: boolean },
) {
  const wo = await loadWorkOrder(tx, input.workOrderId);
  assertWorkOrderBranch(wo, actor);
  if (
    input.expectedVersion != null &&
    Number(wo.version) !== Number(input.expectedVersion)
  ) {
    throw new TRPCError({
      code: "CONFLICT",
      message: appErrorMessage({
        what: "تعذّر إضافة عربون لأمر الشغل",
        why: "تغيّر أمر الشغل منذ فتحه في شاشتك",
        doThis: "حدّث الصفحة ثم أعد إضافة العربون",
      }),
    });
  }
  if (wo.status === "DELIVERED" || wo.status === "CANCELLED") {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "تعذّر إضافة عربون لأمر الشغل",
        why: wo.status === "DELIVERED" ? "الأمر مُسلّم بالفعل" : "الأمر ملغى ولا يقبل عربوناً",
        doThis: "سجّل الدفع على الفاتورة الصادرة أو أنشئ أمر شغل جديداً",
      }),
    });
  }
  if (wo.invoiceId != null) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: appErrorMessage({
        what: "تعذّر إضافة عربون لأمر شغل مفوتر",
        why: `صدرت فاتورة مرتبطة بهذا الأمر (#${wo.invoiceId})`,
        doThis: "استخدم شاشة الفاتورة لتسجيل الدفعة بدلاً من إضافة عربون على الأمر",
      }),
    });
  }

  const validLegs = (input.payments ?? [])
    .map((leg) => ({
      method: leg.method,
      amount: round2(money(leg.amount)),
      reference: leg.reference?.trim() || null,
      externalPaymentAttemptId: leg.externalPaymentAttemptId ?? null,
      externalPaymentDeviceId: leg.externalPaymentDeviceId?.trim() || null,
    }))
    .filter((leg) => leg.amount.gt(0));
  if (validLegs.length === 0) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "مبلغ العربون المضاف يجب أن يكون أكبر من صفر",
        why: "لم يُدخَل أي مبلغ نقدي أو بطاقة موجب",
        doThis: "أدخل مبلغاً موجباً للعربون (نقدي أو بطاقة أو مقسّم)",
      }),
    });
  }
  const seenAttemptIds = new Set<number>();
  for (const leg of validLegs) {
    if (leg.method !== "CASH") {
      if (!leg.reference && leg.externalPaymentAttemptId == null) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: appErrorMessage({
            what: "مرجع عملية البطاقة أو إثبات الدفع الخارجي مطلوب",
            why: "لا يجوز تثبيت عربون بطاقة دون رقم مرجع معتمد أو محاولة دفع خارجية مؤكّدة.",
            doThis: "أكّد العملية على جهاز الدفع أو أدخل رقم المرجع ثم أعد الحفظ.",
          }),
        });
      }
      if (
        (leg.externalPaymentAttemptId != null || Boolean(leg.externalPaymentDeviceId)) &&
        (!leg.externalPaymentAttemptId || !leg.externalPaymentDeviceId)
      ) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: appErrorMessage({
            what: "بيانات إثبات الدفع الخارجي غير مكتملة",
            why: "يجب تمرير معرّف المحاولة ومعرّف الجهاز معاً للتحقق من عملية البطاقة.",
            doThis: "أكّد الدفع على الجهاز ثم أعد إرسال الطلب.",
          }),
        });
      }
      if (leg.externalPaymentAttemptId != null) {
        const aid = Number(leg.externalPaymentAttemptId);
        if (seenAttemptIds.has(aid)) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: appErrorMessage({
              what: "محاولة دفع خارجية مكرّرة",
              why: `محاولة الدفع الخارجي رقم ${aid} مكرّرة في أكثر من جزء.`,
              doThis: "أزل التكرار وأعد المحاولة.",
            }),
          });
        }
        seenAttemptIds.add(aid);
      }
    }
  }

  const totalAdded = round2(
    validLegs.reduce((sum, leg) => sum.plus(leg.amount), money(0)),
  );
  const currentDeposit = round2(money(wo.deposit ?? "0"));
  const salePrice = round2(money(wo.salePrice ?? "0"));
  const nextDeposit = round2(currentDeposit.plus(totalAdded));
  if (nextDeposit.gt(salePrice)) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "العربون الإجمالي يتجاوز سعر أمر الشغل",
        why: `العربون الحالي (${currentDeposit.toFixed(2)}) + المضاف (${totalAdded.toFixed(2)}) = ${nextDeposit.toFixed(2)} د.ع وهو أكبر من السعر (${salePrice.toFixed(2)} د.ع)`,
        doThis: "خفّض مبلغ العربون المضاف أو عدّل سعر أمر الشغل أولاً",
      }),
    });
  }

  const hasCashLeg = validLegs.some((l) => l.method === "CASH");
  let cashShiftId: number | null = null;
  if (hasCashLeg) {
    const [openShift] = await tx
      .select({ id: shifts.id })
      .from(shifts)
      .where(
        and(
          input.shiftId != null
            ? eq(shifts.id, Number(input.shiftId))
            : eq(shifts.userId, actor.userId),
          eq(shifts.branchId, Number(wo.branchId)),
          eq(shifts.status, "OPEN"),
          eq(shifts.shiftType, "RECEPTION"),
        ),
      )
      .for("update")
      .limit(1);
    if (!openShift) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "تعذّر قبض عربون نقدي بلا وردية استقبال مفتوحة",
          why: "النقد المقبوض بالاستقبال يدخل درج وردية RECEPTION مفتوحة حصراً",
          doThis: "افتح وردية استقبال أولاً ثم أعد إضافة العربون النقدي",
        }),
      });
    }
    cashShiftId = Number(openShift.id);
    await lockMaterializedCashReceiptSourceForWrite(tx, {
      branchId: Number(wo.branchId),
      shiftId: cashShiftId,
      cashBucket: "DRAWER",
      paymentMethod: "CASH",
      status: "COMPLETED",
      approvalStatus: "APPROVED",
    });
  }

  const createdReceiptIds: number[] = [];
  for (const leg of validLegs) {
    const isCash = leg.method === "CASH";
    const bucket = isCash ? ("DRAWER" as const) : null;
    let resolvedRef = leg.reference;
    if (!isCash && leg.externalPaymentAttemptId != null) {
      const lockedAttempt = await lockConfirmedExternalPaymentAttempt(
        tx,
        {
          branchId: Number(wo.branchId),
          channel: "SALES_COLLECTION",
          method: leg.method,
          amount: toDbMoney(leg.amount),
          attemptId: leg.externalPaymentAttemptId,
          deviceId: leg.externalPaymentDeviceId,
        },
        actor,
      );
      resolvedRef = lockedAttempt.externalReference;
    }
    const inserted = await tx.insert(receipts).values({
      branchId: Number(wo.branchId),
      shiftId: isCash ? cashShiftId : null,
      workOrderId: Number(wo.id),
      direction: "IN",
      amount: toDbMoney(leg.amount),
      paymentMethod: leg.method,
      cashBucket: bucket,
      status: "COMPLETED",
      approvalStatus: "APPROVED",
      partyType: wo.customerId != null ? "CUSTOMER" : "OTHER",
      partyId: wo.customerId != null ? Number(wo.customerId) : null,
      referenceNumber: resolvedRef,
      description: `عربون إضافي لأمر الشغل ${wo.orderNumber}${input.reason?.trim() ? ` — ${input.reason.trim()}` : ""}`,
      createdBy: actor.userId,
    });
    const receiptId = extractInsertId(inserted);
    createdReceiptIds.push(receiptId);
    if (!isCash && leg.externalPaymentAttemptId != null) {
      await consumeExternalReceiptAllocationsTx(
        tx,
        {
          branchId: Number(wo.branchId),
          channel: "SALES_COLLECTION",
          method: leg.method,
          amount: toDbMoney(leg.amount),
          attemptId: leg.externalPaymentAttemptId,
          deviceId: leg.externalPaymentDeviceId,
        },
        [receiptId],
        actor,
      );
    }
    const assetRole = paymentAssetRole(leg.method, bucket, "IN");
    const postingSource = {
      roleDebits: { [assetRole]: leg.amount },
      roleCredits: { OTHER_LIABILITY: leg.amount },
    };
    await postEntry(tx, {
      entryType: "PAYMENT_IN",
      branchId: Number(wo.branchId),
      receiptId,
      customerId: wo.customerId != null ? Number(wo.customerId) : null,
      amount: leg.amount,
      paymentMethod: leg.method,
      notes: `[WO_DEPOSIT:${Number(wo.id)}]`,
      postingIntent: createPostingIntent(
        "PAYMENT_IN_OTHER",
        "PAYMENT_IN",
        [debitLine(assetRole, leg.amount), creditLine("OTHER_LIABILITY", leg.amount)],
        postingSource,
      ),
      postingSourceComponents: postingSource,
    });
  }

  await tx
    .update(workOrders)
    .set({
      deposit: toDbMoney(nextDeposit),
      ...(wo.depositReceiptId == null && createdReceiptIds[0] != null
        ? { depositReceiptId: createdReceiptIds[0] }
        : {}),
    })
    .where(eq(workOrders.id, Number(wo.id)));

  await recordWorkOrderEvent(tx, {
    workOrderId: Number(wo.id),
    eventType: "DEPOSIT_ADDED",
    payload: {
      addedAmount: toDbMoney(totalAdded),
      previousDeposit: toDbMoney(currentDeposit),
      nextDeposit: toDbMoney(nextDeposit),
      receiptIds: createdReceiptIds,
      legs: validLegs.map((l) => ({ method: l.method, amount: toDbMoney(l.amount) })),
      reason: input.reason?.trim() || null,
    },
    actorUserId: actor.userId,
    branchId: Number(wo.branchId),
    seq: input.clientRequestId || `dep-add-${createdReceiptIds[0]}`,
  });

  await logAuditTx(
    tx,
    { userId: actor.userId, branchId: Number(wo.branchId) },
    {
      action: "workOrder.addDeposit",
      entityType: "workOrder",
      entityId: Number(wo.id),
      branchId: Number(wo.branchId),
      newValue: {
        orderNumber: wo.orderNumber,
        addedAmount: toDbMoney(totalAdded),
        nextDeposit: toDbMoney(nextDeposit),
        receiptIds: createdReceiptIds,
      },
    },
  );

  return {
    workOrderId: Number(wo.id),
    addedAmount: toDbMoney(totalAdded),
    deposit: toDbMoney(nextDeposit),
    receiptIds: createdReceiptIds,
    version: Number(wo.version) + 1,
  };
}

export async function addWorkOrderDeposit(
  input: AddWorkOrderDepositInput,
  actor: Actor & { role?: string; isOwner?: boolean },
) {
  return withTx((tx) => addWorkOrderDepositInTx(tx, input, actor));
}

export interface PartialDepositRefundInput {
  workOrderId: number;
  expectedVersion?: number;
  amount: string;
  refundRail: RefundRail;
  refundShiftId?: number | null;
  refundReference?: string | null;
  reason: string;
  approvedByManagerId?: number | null;
  clientRequestId?: string | null;
  /** يُضبط true عند استدعائها داخلياً من updateWorkOrderInTx لعدم إعادة فحص النسخة بعد التعديل */
  skipVersionCheck?: boolean;
}

export async function refundWorkOrderDepositPartialInTx(
  tx: Tx,
  input: PartialDepositRefundInput,
  actor: Actor & { role?: string; isOwner?: boolean },
) {
  const reason = input.reason?.trim() ?? "";
  if (reason.length < 3 || reason.length > 500) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "سبب رد العربون الجزئي مطلوب",
        why: "يجب توثيق سبب واضح بين 3 و500 محرف لكل عملية رد عربون",
        doThis: "اكتب سبب رد العربون (مثل: تعديل السعر أو طلب العميل) ثم أعد المحاولة",
      }),
    });
  }

  const rail = input.refundRail;
  const railShape = refundRailReceiptShape(rail);
  const refundTotal = round2(money(input.amount));
  const immediate = refundRailIsImmediate(rail);

  // قراءة استرشادية غير قافلة لضمان الترتيب القياسي للأقفال (cashSource -> workOrder)
  const [woPreview] = await tx
    .select({ id: workOrders.id, branchId: workOrders.branchId })
    .from(workOrders)
    .where(eq(workOrders.id, input.workOrderId))
    .limit(1);
  if (!woPreview) {
    // نمرّر إلى loadWorkOrder لتوليد خطأ NOT_FOUND القياسي
    await loadWorkOrder(tx, input.workOrderId);
  }

  let targetShiftId: number | null = null;
  let treasuryApproval: ExternalTreasuryDisbursementApproval | null = null;
  if (woPreview && immediate && railShape.paymentMethod === "CASH") {
    if (railShape.cashBucket === "TREASURY") {
      assertTreasuryOutException("WORK_ORDER_CANCELLATION_COMPENSATION");
      const lockedSource = await lockMaterializedCashReceiptSourceForWrite(tx, {
        branchId: Number(woPreview.branchId),
        shiftId: null,
        cashBucket: "TREASURY",
        paymentMethod: "CASH",
        status: "COMPLETED",
      });
      treasuryApproval = await authorizeExternalTreasuryDisbursement(tx, {
        actor,
        makerUserIds: [],
        branchIds: [Number(woPreview.branchId)],
        operation: "رد جزئي لعربون أمر شغل من الخزينة",
        prelockedTreasurySources: lockedSource ? [lockedSource] : undefined,
      });
    } else {
      const [openShift] = await tx
        .select({ id: shifts.id, userId: shifts.userId })
        .from(shifts)
        .where(
          and(
            input.refundShiftId != null
              ? eq(shifts.id, Number(input.refundShiftId))
              : eq(shifts.userId, actor.userId),
            eq(shifts.branchId, Number(woPreview.branchId)),
            eq(shifts.status, "OPEN"),
            eq(shifts.shiftType, "RECEPTION"),
          ),
        )
        .for("update")
        .limit(1);
      if (!openShift) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: appErrorMessage({
            what: "تعذّر صرف رد العربون من الدرج",
            why: "لا توجد وردية استقبال (RECEPTION) مفتوحة مطابقة للصرف من الدرج",
            doThis: "افتح وردية استقبال أو اطلب من المالك الصرف من الخزينة الإدارية",
          }),
        });
      }
      if (
        input.refundShiftId != null &&
        actor.role !== "admin" &&
        actor.role !== "manager" &&
        actor.isOwner !== true &&
        Number(openShift.userId) !== Number(actor.userId)
      ) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: appErrorMessage({
            what: "لا يمكنك الصرف من درج وردية موظف آخر",
            why: `الوردية #${openShift.id} مفتوحة باسم موظف آخر`,
            doThis: "اختر ورديتك المفتوحة للصرف أو اطلب اعتماد المدير",
          }),
        });
      }
      targetShiftId = Number(openShift.id);
    }
  }

  const wo = await loadWorkOrder(tx, input.workOrderId);
  assertWorkOrderBranch(wo, actor);
  if (
    !input.skipVersionCheck &&
    input.expectedVersion != null &&
    Number(wo.version) !== Number(input.expectedVersion)
  ) {
    throw new TRPCError({
      code: "CONFLICT",
      message: appErrorMessage({
        what: "تعذّر رد جزء من العربون",
        why: "تغيّر أمر الشغل منذ فتحه في شاشتك",
        doThis: "حدّث الصفحة ثم أعد المحاولة",
      }),
    });
  }
  if (wo.status === "DELIVERED" || wo.status === "CANCELLED") {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "تعذّر رد عربون هذا الأمر",
        why: wo.status === "DELIVERED" ? "الأمر مُسلّم ومفوتر بالفعل" : "الأمر ملغى بالفعل",
        doThis: "استخدم عكس التسليم للأوامر المسلمة",
      }),
    });
  }
  if (wo.invoiceId != null) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: appErrorMessage({
        what: "تعذّر رد عربون أمر شغل مفوتر",
        why: `صدرت فاتورة مرتبطة بهذا الأمر (#${wo.invoiceId})`,
        doThis: "عالج الاسترداد عبر الفاتورة أو طلب عكس التسليم",
      }),
    });
  }

  const currentDeposit = round2(money(wo.deposit ?? "0"));
  if (!refundTotal.gt(0) || refundTotal.gt(currentDeposit)) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "مبلغ الرد الجزئي خارج النطاق المسموح",
        why: `المبلغ المطلوب (${refundTotal.toFixed(2)}) يجب أن يكون أكبر من صفر وألا يتجاوز العربون المتاح (${currentDeposit.toFixed(2)} د.ع)`,
        doThis: "أدخل مبلغاً ضمن رصيد العربون المتاح للطلب",
      }),
    });
  }

  const pendingRefundReceipts = await tx
    .select({
      amount: receipts.amount,
      paymentMethod: receipts.paymentMethod,
      internalNote: receipts.internalNote,
    })
    .from(receipts)
    .where(
      and(
        eq(receipts.workOrderId, Number(wo.id)),
        eq(receipts.direction, "OUT"),
        eq(receipts.status, "PENDING"),
        eq(receipts.approvalStatus, "PENDING_APPROVAL"),
        like(receipts.internalNote, "WORK_ORDER_CUSTOMER_REFUND:%"),
      ),
    )
    .for("update");
  const pendingByMethod = new Map<string, Decimal>();
  for (const r of pendingRefundReceipts) {
    const m = r.paymentMethod === "TELECOM" ? "CASH" : String(r.paymentMethod);
    pendingByMethod.set(m, round2((pendingByMethod.get(m) ?? money(0)).plus(money(r.amount))));
  }
  const matchesRailMethod = (sourceMethod: string | null | undefined) => {
    const normalized = sourceMethod === "TELECOM" ? "CASH" : String(sourceMethod ?? "CASH");
    return normalized === railShape.paymentMethod;
  };

  const appliedDeposits = await appliedCollectionsForWorkOrder(tx, input.workOrderId);
  const appliedDepositTotal = round2(
    appliedDeposits.reduce((sum, part) => sum.plus(money(part.amount)), money(0)),
  );
  const directDepositExpected = round2(Decimal.max(0, currentDeposit.minus(appliedDepositTotal)));
  const sources = directDepositExpected.gt(0)
    ? await loadWorkOrderDepositReceiptBalances(tx, wo, directDepositExpected.toFixed(2))
    : [];
  const availableDirectSources = sources.filter(
    (s) => money(s.remainingAmount).gt(0) && matchesRailMethod(s.receipt.paymentMethod),
  );
  const availableAppliedSources = appliedDeposits.filter(
    (p) => money(p.amount).gt(0) && p.receiptId != null && matchesRailMethod(p.method),
  );
  const allDirectAvailable = round2(
    sources.reduce((acc, s) => acc.plus(Decimal.max(0, money(s.remainingAmount))), money(0)),
  );
  const allAppliedAvailable = round2(
    appliedDeposits.reduce(
      (acc, p) => (money(p.amount).gt(0) && p.receiptId != null ? acc.plus(money(p.amount)) : acc),
      money(0),
    ),
  );
  const sumAvailable = round2(allDirectAvailable.plus(allAppliedAvailable));
  if (sumAvailable.lt(refundTotal)) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: appErrorMessage({
        what: "رصيد إيصالات العربون المتاح غير كافٍ للرد الجزئي",
        why: `الرصيد المتاح للرد (${sumAvailable.toFixed(2)} د.ع) أقل من المبلغ المطلوب (${refundTotal.toFixed(2)} د.ع)`,
        doThis: "راجع إيصالات العربون أو مسودة الاستقبال الأصلية للطلب",
      }),
    });
  }

  const provenMethodAvailable = round2(
    Decimal.max(
      0,
      availableDirectSources
        .reduce((acc, s) => acc.plus(money(s.remainingAmount)), money(0))
        .plus(availableAppliedSources.reduce((acc, p) => acc.plus(money(p.amount)), money(0)))
        .minus(pendingByMethod.get(railShape.paymentMethod) ?? money(0)),
    ),
  );
  if (refundTotal.gt(provenMethodAvailable)) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: appErrorMessage({
        what:
          railShape.paymentMethod === "CASH"
            ? "لا يجوز صرف عربون البطاقة نقداً من درج الوردية أو الخزينة"
            : "لا يجوز رد العربون على وسيلة دفع مخالفة لأصل القبض",
        why: `صافي العربون المتاح على هذه الوسيلة (${provenMethodAvailable.toFixed(2)} د.ع) أقل من المبلغ المطلوب (${refundTotal.toFixed(2)} د.ع)`,
        doThis: "اختر نفس وسيلة القبض الأصلية (نقدي لنقدي، بطاقة لبطاقة، تحويل لتحويل، محفظة لمحفظة)",
      }),
    });
  }
  const refundRef = (input.refundReference ?? "").trim();
  const liveOwnerImmediate =
    !immediate &&
    refundRef.length >= 3 &&
    Boolean((await loadOperationUserTx(tx, actor.userId))?.isOwner);
  const effectiveImmediate = immediate || liveOwnerImmediate;
  if (refundRailNeedsReference(rail) && refundRef.length < 3) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "مرجع استرداد البطاقة مطلوب",
        why: "رد العربون عبر البطاقة يشترط رقم مرجع عملية الاسترداد من جهاز الدفع (3 محارف على الأقل)",
        doThis: "أدخل رقم مرجع عملية الاسترداد أو اختر وسيلة القبض الأصلية",
      }),
    });
  }

  if (immediate && railShape.paymentMethod === "CASH") {
    if (railShape.cashBucket === "TREASURY") {
      if (!treasuryApproval) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: appErrorMessage({
            what: "تعذر تثبيت اعتماد الصرف من الخزينة",
            why: "الصرف من خزينة الفرع محصور بحساب مالك نشط",
            doThis: "استخدم درج ورديتك المفتوح أو ارفع الطلب إلى المالك",
          }),
        });
      }
      await assertApprovedTreasuryOutAvailable(
        tx,
        {
          branchId: Number(wo.branchId),
          amount: refundTotal,
          operation: "رد جزئي لعربون أمر شغل من الخزينة",
        },
        treasuryApproval,
      );
    } else {
      await assertCashOutAvailable(tx, {
        branchId: Number(wo.branchId),
        cashBucket: "DRAWER",
        shiftId: targetShiftId,
        amount: refundTotal,
        operation: "رد جزئي لعربون أمر شغل",
      });
    }
  }

  let leftToRefund = refundTotal;
  const refundReceiptIds: number[] = [];
  const effectiveMethod = railShape.paymentMethod;
  const effectiveBucket = railShape.cashBucket;

  for (const src of availableDirectSources) {
    if (!leftToRefund.gt(0)) break;
    const srcRem = round2(money(src.remainingAmount));
    const take = round2(Decimal.min(leftToRefund, srcRem));
    if (!take.gt(0)) continue;

    if (!effectiveImmediate) {
      assertNonPhysicalOutReceipt({
        classification: "NON_CASH_METHOD",
        paymentMethod: effectiveMethod,
        cashBucket: null,
        approvalStatus: "PENDING_APPROVAL",
        operation: "طلب رد جزئي لعربون أمر شغل غير نقدي",
      });
    }

    const internalNote = effectiveImmediate
      ? `WO_DEPOSIT_REFUND:${Number(wo.id)}:${Number(src.receipt.id)}`
      : `WORK_ORDER_CUSTOMER_REFUND:DIRECT:${Number(wo.id)}:${Number(src.receipt.id)}:DEFERRED_APPLY`;

    const inserted = await tx.insert(receipts).values({
      branchId: Number(wo.branchId),
      shiftId: effectiveImmediate && effectiveBucket === "DRAWER" ? targetShiftId : null,
      workOrderId: Number(wo.id),
      direction: "OUT",
      amount: toDbMoney(take),
      paymentMethod: effectiveMethod,
      cashBucket: effectiveImmediate ? effectiveBucket : null,
      status: effectiveImmediate ? "COMPLETED" : "PENDING",
      approvalStatus: effectiveImmediate ? "APPROVED" : "PENDING_APPROVAL",
      approvedBy: effectiveImmediate ? (input.approvedByManagerId ?? actor.userId) : null,
      approvedAt: effectiveImmediate ? new Date() : null,
      partyType: wo.customerId != null ? "CUSTOMER" : "OTHER",
      partyId: wo.customerId != null ? Number(wo.customerId) : null,
      referenceNumber:
        effectiveImmediate && effectiveMethod !== "CASH" && refundReceiptIds.length === 0
          ? refundRef
          : null,
      internalNote,
      description: `رد جزئي لعربون أمر الشغل ${wo.orderNumber} — ${reason}`,
      createdBy: actor.userId,
    });
    const outReceiptId = extractInsertId(inserted);
    refundReceiptIds.push(outReceiptId);

    if (effectiveImmediate) {
      const assetRole = paymentAssetRole(effectiveMethod, effectiveBucket, "OUT");
      const postingSource = {
        roleDebits: { OTHER_LIABILITY: take },
        roleCredits: { [assetRole]: take },
      };
      await postEntry(tx, {
        entryType: "PAYMENT_OUT",
        branchId: Number(wo.branchId),
        receiptId: outReceiptId,
        customerId: wo.customerId != null ? Number(wo.customerId) : null,
        amount: take,
        paymentMethod: effectiveMethod,
        notes: `رد جزئي لعربون أمر الشغل ${wo.orderNumber} — ${reason}`,
        postingIntent: createPostingIntent(
          "PAYMENT_OUT_OTHER",
          "PAYMENT_OUT",
          [debitLine("OTHER_LIABILITY", take), creditLine(assetRole, take)],
          postingSource,
        ),
        postingSourceComponents: postingSource,
      });
    }
    leftToRefund = round2(leftToRefund.minus(take));
  }

  for (const part of availableAppliedSources) {
    if (!leftToRefund.gt(0)) break;
    const partRem = round2(money(part.amount));
    const take = round2(Decimal.min(leftToRefund, partRem));
    if (!take.gt(0)) continue;

    if (!effectiveImmediate) {
      assertNonPhysicalOutReceipt({
        classification: "NON_CASH_METHOD",
        paymentMethod: effectiveMethod,
        cashBucket: null,
        approvalStatus: "PENDING_APPROVAL",
        operation: "طلب رد جزئي لحصة عربون مسودة أمر شغل غير نقدية",
      });
    }

    const partyCustomerId = part.customerId ?? (wo.customerId != null ? Number(wo.customerId) : null);
    const inserted = await tx.insert(receipts).values({
      branchId: Number(wo.branchId),
      shiftId: effectiveImmediate && effectiveBucket === "DRAWER" ? targetShiftId : null,
      workOrderId: Number(wo.id),
      direction: "OUT",
      amount: toDbMoney(take),
      paymentMethod: effectiveMethod,
      cashBucket: effectiveImmediate ? effectiveBucket : null,
      status: effectiveImmediate ? "COMPLETED" : "PENDING",
      approvalStatus: effectiveImmediate ? "APPROVED" : "PENDING_APPROVAL",
      approvedBy: effectiveImmediate ? (input.approvedByManagerId ?? actor.userId) : null,
      approvedAt: effectiveImmediate ? new Date() : null,
      partyType: partyCustomerId != null ? "CUSTOMER" : "OTHER",
      partyId: partyCustomerId,
      referenceNumber:
        effectiveImmediate && effectiveMethod !== "CASH" && refundReceiptIds.length === 0
          ? refundRef
          : null,
      internalNote: `WORK_ORDER_CUSTOMER_REFUND:APPLIED:${Number(wo.id)}:${Number(part.collectionId)}:DEFERRED_APPLY`,
      description: `رد جزئي لحصة عربون مسودة على أمر الشغل ${wo.orderNumber} — ${reason}`,
      createdBy: actor.userId,
    });
    const outReceiptId = extractInsertId(inserted);
    refundReceiptIds.push(outReceiptId);

    if (effectiveImmediate && part.draftId != null) {
      await tx.insert(orderPayments).values({
        draftId: part.draftId,
        branchId: Number(wo.branchId),
        customerId: partyCustomerId,
        kind: "REFUND",
        amount: toDbMoney(take),
        method: effectiveMethod,
        receiptId: outReceiptId,
        shiftId: effectiveBucket === "DRAWER" ? targetShiftId : null,
        parentPaymentId: part.collectionId,
        appliedKind: "WORKORDER",
        appliedId: Number(wo.id),
        createdBy: actor.userId,
      });
    }

    if (effectiveImmediate) {
      const assetRole = paymentAssetRole(effectiveMethod, effectiveBucket, "OUT");
      const postingSource = {
        roleDebits: { OTHER_LIABILITY: take },
        roleCredits: { [assetRole]: take },
      };
      await postEntry(tx, {
        entryType: "PAYMENT_OUT",
        branchId: Number(wo.branchId),
        receiptId: outReceiptId,
        customerId: partyCustomerId,
        amount: take,
        paymentMethod: effectiveMethod,
        notes: `رد جزئي لحصة عربون مسودة أمر الشغل ${wo.orderNumber} — ${reason}`,
        postingIntent: createPostingIntent(
          "PAYMENT_OUT_OTHER",
          "PAYMENT_OUT",
          [debitLine("OTHER_LIABILITY", take), creditLine(assetRole, take)],
          postingSource,
        ),
        postingSourceComponents: postingSource,
      });
    }
    leftToRefund = round2(leftToRefund.minus(take));
  }

  if (effectiveImmediate && effectiveMethod !== "CASH" && refundReceiptIds.length > 0) {
    await reserveExternalRefundConfirmationTx(tx, {
      receiptId: refundReceiptIds[0],
      method: effectiveMethod,
      reference: refundRef,
    });
  }

  // في الرد غير النقدي المعلّق لا يُخفّض deposit ولا يُدرَج orderPayments حتى اعتماد المالك الفعلي
  // لمنع انجراف OTHER_LIABILITY عند التعليق أو الرفض.
  const nextDeposit = effectiveImmediate
    ? round2(Decimal.max(0, currentDeposit.minus(refundTotal)))
    : currentDeposit;
  if (effectiveImmediate) {
    await tx
      .update(workOrders)
      .set({ deposit: toDbMoney(nextDeposit) })
      .where(eq(workOrders.id, Number(wo.id)));
  }

  await recordWorkOrderEvent(tx, {
    workOrderId: Number(wo.id),
    eventType: "DEPOSIT_REFUNDED",
    payload: {
      refundedAmount: toDbMoney(refundTotal),
      previousDeposit: toDbMoney(currentDeposit),
      nextDeposit: toDbMoney(nextDeposit),
      refundRail: rail,
      refundReceiptIds,
      reason,
    },
    actorUserId: actor.userId,
    branchId: Number(wo.branchId),
    seq: input.clientRequestId || `dep-ref-${refundReceiptIds[0]}`,
  });

  await logAuditTx(
    tx,
    { userId: actor.userId, branchId: Number(wo.branchId) },
    {
      action: "workOrder.refundDepositPartial",
      entityType: "workOrder",
      entityId: Number(wo.id),
      branchId: Number(wo.branchId),
      newValue: {
        orderNumber: wo.orderNumber,
        refundedAmount: toDbMoney(refundTotal),
        nextDeposit: toDbMoney(nextDeposit),
        refundRail: rail,
        refundReceiptIds,
        reason,
      },
    },
  );

  return {
    workOrderId: Number(wo.id),
    refundedAmount: toDbMoney(refundTotal),
    deposit: toDbMoney(nextDeposit),
    refundReceiptIds,
    version: Number(wo.version) + 1,
  };
}

export async function refundWorkOrderDepositPartial(
  input: PartialDepositRefundInput,
  actor: Actor & { role?: string; isOwner?: boolean },
) {
  return withTx((tx) => refundWorkOrderDepositPartialInTx(tx, input, actor));
}
