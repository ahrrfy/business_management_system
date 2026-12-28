import Decimal from "decimal.js";
import { TRPCError } from "@trpc/server";
import { appErrorMessage } from "@shared/errors";
import { DEAD_INVOICE_STATUSES } from "@shared/invoiceStatus";
import {
  resolvePermissions,
  type AccessLevel,
  type RoleKey,
} from "@shared/permissions";
import { and, asc, eq, inArray, or, sql } from "drizzle-orm";
import {
  deliveryConsignments,
  invoices,
  receipts,
  shifts,
  workOrders,
} from "../../../drizzle/schema";
import type { Tx } from "../../db";
import { retryOnDeadlock } from "../../lib/retryDeadlock";
import {
  lockCashSourceForUpdate,
  MATERIALIZED_RECEIPT_STATUSES,
} from "../cash/cashAvailability";
import {
  assertNoPendingHeldFeeRefundTx,
  prelockDeliveryFeeTenderTx,
  recordDeliveryFeeHeldInTx,
  type DeliveryFeeTender,
  type PrelockedDeliveryFeeTender,
} from "../delivery/feeHeld";
import { refundHeldInvoiceFeeTx } from "../delivery/returns";
import {
  checkIdempotency,
  idempotencyHash,
  recordIdempotencyKey,
} from "../idempotency";
import { money, round2, toDbMoney } from "../money";
import { resolveBranchCashShiftTx, shiftIdForCashTx } from "../shiftService";
import type { Actor } from "../tx";
import { withTx } from "../tx";
import { recordWorkOrderEvent } from "../workOrderEvents";

export interface SwitchInvoiceDeliveryMethodInput {
  invoiceId: number;
  hasDelivery: boolean;
  deliveryAddress?: string | null;
  deliveryPhone?: string | null;
  governorate?: string | null;
  deliveryFee?: string | number | null;
  deliveryFeeCollection?: "COURIER" | "COUNTER" | "SHOP" | null;
  deliveryFeeTender?: DeliveryFeeTender | null;
  confirmFeeRefund?: boolean;
  refundShiftId?: number | null;
  approvedByManagerId?: number | null;
  reason?: string | null;
  clientRequestId?: string | null;
}

export interface SwitchInvoiceDeliveryMethodResult {
  invoiceId: number;
  invoiceNumber: string;
  hasDelivery: boolean;
  deliveryAddress: string | null;
  deliveryPhone: string | null;
  deliveryGovernorate: string | null;
  plannedDeliveryFee: string;
  deliveryFeeCollection: "COURIER" | "COUNTER" | "SHOP";
  heldDeliveryFee: string;
  collectedFee: string;
  refundedFee: string;
  receiptId: number | null;
  pendingRefundReceiptId: number | null;
  workOrderSynced: boolean;
  workOrderId: number | null;
  replayed: boolean;
}

export type DeliverySwitchActor = Actor & {
  role?: string;
  isOwner?: boolean;
  permissionsOverride?: Record<string, AccessLevel> | null;
};

interface HeldFeeSnapshot {
  net: Decimal;
  cashNet: Decimal;
}

async function loadInvoiceAndWoHeldFeeTx(
  tx: Tx,
  invoiceId: number,
  workOrderId: number | null,
  lockRows: boolean,
): Promise<HeldFeeSnapshot> {
  const refs =
    workOrderId == null
      ? [`DLV-FEE-INV-${invoiceId}`]
      : [`DLV-FEE-INV-${invoiceId}`, `DLV-FEE-WO-${workOrderId}`];
  const baseQuery = tx
    .select({
      direction: receipts.direction,
      amount: receipts.amount,
      paymentMethod: receipts.paymentMethod,
    })
    .from(receipts)
    .where(
      and(
        workOrderId == null
          ? eq(receipts.invoiceId, invoiceId)
          : or(
              eq(receipts.invoiceId, invoiceId),
              eq(receipts.workOrderId, workOrderId),
            ),
        or(
          inArray(receipts.referenceNumber, refs),
          sql`EXISTS (SELECT 1 FROM accountingEntries ae WHERE ae.receiptId = ${receipts.id} AND ae.entryType = 'DELIVERY_FEE_HELD')`,
        ),
        inArray(receipts.status, [...MATERIALIZED_RECEIPT_STATUSES]),
        eq(receipts.approvalStatus, "APPROVED"),
      ),
    );
  const rows = lockRows ? await baseQuery.for("update") : await baseQuery;
  let net = money(0);
  let cashIn = money(0);
  let cashOut = money(0);
  for (const row of rows) {
    const amt = money(row.amount);
    if (row.direction === "IN") {
      net = net.plus(amt);
      if (row.paymentMethod === "CASH") cashIn = cashIn.plus(amt);
    } else {
      net = net.minus(amt);
      if (row.paymentMethod === "CASH") cashOut = cashOut.plus(amt);
    }
  }
  return {
    net: round2(net),
    cashNet: round2(Decimal.max(0, cashIn.minus(cashOut))),
  };
}

function assertActorAllowedToSwitchInvoice(
  actor: DeliverySwitchActor,
  invSourceType: string,
  invShiftType: string | null,
): void {
  if (actor.isOwner || actor.role === "admin") return;
  const roleKey = (actor.role ?? "cashier") as RoleKey;
  const perms = resolvePermissions(roleKey, actor.permissionsOverride ?? null);
  if (perms.sales === "FULL") return;
  const workordersFull = perms.workorders === "FULL";
  if (
    workordersFull &&
    (invSourceType === "WORKORDER" ||
      invShiftType === "RECEPTION" ||
      invShiftType === "PRINT_SERVICES")
  ) {
    return;
  }
  throw new TRPCError({
    code: "FORBIDDEN",
    message: appErrorMessage({
      what: "تعذّر تحويل طريقة توصيل الفاتورة",
      why: "صلاحيتك تسمح بتعديل التوصيل لفواتير أوامر الشغل والاستقبال فقط، وهذه الفاتورة من قناة بيع أخرى",
      doThis: "اطلب من كاشير المبيعات أو مدير الفرع تنفيذ التحويل لهذه الفاتورة",
    }),
  });
}

export async function switchInvoiceDeliveryMethodInTx(
  tx: Tx,
  input: SwitchInvoiceDeliveryMethodInput,
  actor: DeliverySwitchActor,
): Promise<SwitchInvoiceDeliveryMethodResult> {
  const requestFingerprint = input.clientRequestId
    ? idempotencyHash({
        invoiceId: Number(input.invoiceId),
        hasDelivery: input.hasDelivery,
        deliveryAddress: input.deliveryAddress ?? null,
        deliveryPhone: input.deliveryPhone ?? null,
        governorate: input.governorate ?? null,
        deliveryFee:
          input.deliveryFee == null
            ? null
            : toDbMoney(round2(money(input.deliveryFee))),
        deliveryFeeCollection: input.deliveryFeeCollection ?? null,
        confirmFeeRefund: Boolean(input.confirmFeeRefund),
        refundShiftId: input.refundShiftId ?? null,
      })
    : null;

  if (input.clientRequestId && requestFingerprint) {
    const existingRefId = await checkIdempotency(
      tx,
      "sale.switchDeliveryMethod",
      input.clientRequestId,
      requestFingerprint,
    );
    if (existingRefId != null) {
      if (Number(existingRefId) !== Number(input.invoiceId)) {
        throw new TRPCError({
          code: "CONFLICT",
          message: appErrorMessage({
            what: "تعارض في مفتاح عدم التكرار",
            why: `المفتاح مستعمل مسبقاً للفاتورة #${existingRefId} وليس للفاتورة #${input.invoiceId}`,
            doThis: "حدّث الصفحة وأعد المحاولة",
          }),
        });
      }
      const [invReplay] = await tx
        .select()
        .from(invoices)
        .where(eq(invoices.id, input.invoiceId))
        .limit(1);
      if (!invReplay) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: appErrorMessage({
            what: "تعذّر استرداد الفاتورة",
            why: `لم يُعثر على الفاتورة #${input.invoiceId} أثناء إعادة الطلب`,
            doThis: "حدّث قائمة الفواتير ثم أعد فتح الفاتورة",
          }),
        });
      }
      const [woReplay] = await tx
        .select({ id: workOrders.id })
        .from(workOrders)
        .where(eq(workOrders.invoiceId, Number(invReplay.id)))
        .limit(1);
      const heldReplay = await loadInvoiceAndWoHeldFeeTx(
        tx,
        Number(invReplay.id),
        woReplay ? Number(woReplay.id) : null,
        false,
      );
      return {
        invoiceId: Number(invReplay.id),
        invoiceNumber: invReplay.invoiceNumber,
        hasDelivery: Boolean(invReplay.hasDelivery),
        deliveryAddress: invReplay.deliveryAddress ?? null,
        deliveryPhone: invReplay.deliveryPhone ?? null,
        deliveryGovernorate: invReplay.deliveryGovernorate ?? null,
        plannedDeliveryFee: toDbMoney(money(invReplay.plannedDeliveryFee ?? "0")),
        deliveryFeeCollection: (invReplay.deliveryFeeCollection ?? "COURIER") as
          | "COURIER"
          | "COUNTER"
          | "SHOP",
        heldDeliveryFee: toDbMoney(heldReplay.net),
        collectedFee: "0.00",
        refundedFee: "0.00",
        receiptId: null,
        pendingRefundReceiptId: null,
        workOrderSynced: woReplay != null && invReplay.sourceType === "WORKORDER",
        workOrderId: woReplay ? Number(woReplay.id) : null,
        replayed: true,
      };
    }
  }

  // ١. معاينة مبدئية قبل اكتساب أقفال النقد أو الدفع الخارجي (ترتيب الأقفال الموحّد: نقد/خارجي ← أمر شغل ← إرسالية ← فاتورة).
  const [invPreview] = await tx
    .select({
      id: invoices.id,
      branchId: invoices.branchId,
      status: invoices.status,
      sourceType: invoices.sourceType,
      shiftId: invoices.shiftId,
      hasDelivery: invoices.hasDelivery,
      plannedDeliveryFee: invoices.plannedDeliveryFee,
      deliveryFeeCollection: invoices.deliveryFeeCollection,
    })
    .from(invoices)
    .where(eq(invoices.id, input.invoiceId))
    .limit(1);
  if (!invPreview) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: appErrorMessage({
        what: "الفاتورة غير موجودة",
        why: `لم يُعثر على الفاتورة #${input.invoiceId}`,
        doThis: "تحقّق من رقم الفاتورة وحدّث القائمة",
      }),
    });
  }
  const elevated = actor.role === "admin" || actor.isOwner === true;
  if (
    !elevated &&
    (actor.branchId == null ||
      Number(invPreview.branchId) !== Number(actor.branchId))
  ) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: appErrorMessage({
        what: "تعذّر تعديل توصيل الفاتورة",
        why: "الفاتورة تخص فرعاً آخر غير فرعك المسند",
        doThis: "افتح الفاتورة من فرعها الصحيح أو اطلب تنفيذ العملية من مدير النظام",
      }),
    });
  }
  const invShiftType =
    invPreview.shiftId == null
      ? null
      : (
          await tx
            .select({ shiftType: shifts.shiftType })
            .from(shifts)
            .where(eq(shifts.id, Number(invPreview.shiftId)))
            .limit(1)
        )[0]?.shiftType ?? null;
  assertActorAllowedToSwitchInvoice(actor, invPreview.sourceType, invShiftType);

  if ((DEAD_INVOICE_STATUSES as readonly string[]).includes(invPreview.status)) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "تعذّر تعديل طريقة توصيل الفاتورة",
        why: `الفاتورة #${invPreview.id} بحالة منتهية (${invPreview.status}) ولا تقبل تعديل التوصيل`,
        doThis: "أصدر فاتورة جديدة إذا أردت شحناً جديداً",
      }),
    });
  }
  if (invPreview.sourceType === "ONLINE") {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "تعذّر تعديل توصيل فاتورة متجر إلكتروني",
        why: "فواتير المتجر الإلكتروني تُدار عبر مسار طلبات المتجر وعهدته المخصصة",
        doThis: "افتح الطلب من شاشة إدارة طلبات المتجر لتعديل التوصيل أو إسناده",
      }),
    });
  }

  const [woPreview] = await tx
    .select({ id: workOrders.id })
    .from(workOrders)
    .where(eq(workOrders.invoiceId, Number(invPreview.id)))
    .orderBy(asc(workOrders.id))
    .limit(1);
  const woPreviewId = woPreview ? Number(woPreview.id) : null;
  const previewHeld = await loadInvoiceAndWoHeldFeeTx(
    tx,
    Number(invPreview.id),
    woPreviewId,
    false,
  );

  const previewCollection = input.hasDelivery
    ? (input.deliveryFeeCollection ??
      (invPreview.hasDelivery
        ? (invPreview.deliveryFeeCollection as "COURIER" | "COUNTER" | "SHOP")
        : "COURIER"))
    : ("COURIER" as const);
  const previewTargetFee = input.hasDelivery
    ? input.deliveryFee !== undefined
      ? round2(money(input.deliveryFee ?? "0"))
      : round2(money(invPreview.plannedDeliveryFee ?? "0"))
    : money(0);
  if (previewTargetFee.lt(0)) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "أجرة توصيل غير صالحة",
        why: `قيمة الأجرة المدخلة (${previewTargetFee.toFixed(2)}) أقل من صفر`,
        doThis: "أدخل أجرة توصيل صفرية أو موجبة قبل الحفظ",
      }),
    });
  }

  let prelockedTender: PrelockedDeliveryFeeTender | null = null;
  let prelockedDelta = money(0);
  let prelockedRefundShift: {
    shiftId: number | null;
    cashBucket: "DRAWER" | "TREASURY";
  } | null = null;

  if (input.hasDelivery && previewCollection === "COUNTER") {
    if (!previewTargetFee.gt(0)) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "أجرة التوصيل مطلوبة للتحصيل في الاستقبال",
          why: "اختيار «مقبوضة في الاستقبال» يتطلب أجرة توصيل موجبة",
          doThis: "أدخِل مبلغ أجرة التوصيل أكبر من صفر ثم اختر وسيلة القبض",
        }),
      });
    }
    const delta = round2(previewTargetFee.minus(previewHeld.net));
    if (delta.gt(0)) {
      if (!input.deliveryFeeTender) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: appErrorMessage({
            what: "يلزم وسيلة قبض لأمانة أجرة التوصيل",
            why: `المبلغ المطلوب تحصيله في الاستقبال (${delta.toFixed(2)} د.ع) يحتاج تحديد وسيلة الدفع (نقدي أو بطاقة)`,
            doThis: "اختر نقدي أو بطاقة وأكد قبض الأجرة قبل الحفظ",
          }),
        });
      }
      prelockedDelta = delta;
      prelockedTender = await prelockDeliveryFeeTenderTx(tx, {
        branchId: Number(invPreview.branchId),
        amount: delta,
        tender: input.deliveryFeeTender,
        actor,
        defaultChannel: "SALES_COLLECTION",
        preferredShiftType:
          invPreview.sourceType === "WORKORDER" || invShiftType === "RECEPTION"
            ? "RECEPTION"
            : invShiftType === "PRINT_SERVICES"
              ? "PRINT_SERVICES"
              : "RETAIL",
      });
    } else if (delta.lt(0)) {
      if (input.confirmFeeRefund !== true) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: appErrorMessage({
            what: "توجد أمانة أجرة توصيل زائدة تستوجب الرد",
            why: `الأجرة المقبوضة مسبقاً (${previewHeld.net.toFixed(2)} د.ع) أكبر من الأجرة الجديدة (${previewTargetFee.toFixed(2)} د.ع) بفارق ${delta.abs().toFixed(2)} د.ع`,
            doThis: "أكّد رد فائض أمانة الأجرة للزبون ثم أعد الحفظ",
          }),
        });
      }
      if (previewHeld.cashNet.gt(0)) {
        const cashRoute =
          input.refundShiftId != null
            ? {
                ...(await resolveBranchCashShiftTx(
                  tx,
                  Number(invPreview.branchId),
                  input.refundShiftId,
                )),
                cashBucket: "DRAWER" as const,
              }
            : await shiftIdForCashTx(
                tx,
                {
                  userId: actor.userId,
                  branchId: Number(invPreview.branchId),
                  role: actor.role,
                },
                Number(invPreview.branchId),
                "رد فائض أمانة أجرة التوصيل",
              );
        prelockedRefundShift = {
          shiftId: cashRoute.shiftId,
          cashBucket: cashRoute.cashBucket ?? "DRAWER",
        };
        await lockCashSourceForUpdate(tx, {
          branchId: Number(invPreview.branchId),
          cashBucket: prelockedRefundShift.cashBucket,
          shiftId: prelockedRefundShift.shiftId,
        });
      }
    }
  } else if (previewHeld.net.gt(0)) {
    if (input.confirmFeeRefund !== true) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "على الفاتورة أمانة أجرة توصيل مقبوضة تستوجب الرد",
          why: `توجد أمانة أجرة بقيمة ${previewHeld.net.toFixed(2)} د.ع ولا يجوز التحويل قبل تأكيد ردها للزبون`,
          doThis: "أكّد رد أمانة الأجرة للزبون ثم أعد الحفظ",
        }),
      });
    }
    if (previewHeld.cashNet.gt(0)) {
      const cashRoute =
        input.refundShiftId != null
          ? {
              ...(await resolveBranchCashShiftTx(
                tx,
                Number(invPreview.branchId),
                input.refundShiftId,
              )),
              cashBucket: "DRAWER" as const,
            }
          : await shiftIdForCashTx(
              tx,
              {
                userId: actor.userId,
                branchId: Number(invPreview.branchId),
                role: actor.role,
              },
              Number(invPreview.branchId),
              "رد أمانة أجرة التوصيل",
            );
      prelockedRefundShift = {
        shiftId: cashRoute.shiftId,
        cashBucket: cashRoute.cashBucket ?? "DRAWER",
      };
      await lockCashSourceForUpdate(tx, {
        branchId: Number(invPreview.branchId),
        cashBucket: prelockedRefundShift.cashBucket,
        shiftId: prelockedRefundShift.shiftId,
      });
    }
  }

  // ٢. أقفال السجلات بالترتيب المعتمد: أوامر الشغل ← الإرساليات ← الفاتورة.
  const lockedWorkOrders = await tx
    .select()
    .from(workOrders)
    .where(eq(workOrders.invoiceId, Number(invPreview.id)))
    .orderBy(asc(workOrders.id))
    .for("update");
  const linkedWo = lockedWorkOrders[0] ?? null;

  const consignments = await tx
    .select({
      id: deliveryConsignments.id,
      consignmentNumber: deliveryConsignments.consignmentNumber,
      status: deliveryConsignments.status,
      parcelStatus: deliveryConsignments.parcelStatus,
    })
    .from(deliveryConsignments)
    .where(
      linkedWo != null
        ? or(
            eq(deliveryConsignments.invoiceId, Number(invPreview.id)),
            eq(deliveryConsignments.workOrderId, Number(linkedWo.id)),
          )
        : eq(deliveryConsignments.invoiceId, Number(invPreview.id)),
    )
    .for("update");

  const activeCn = consignments.find(
    (c) => !["CANCELLED", "RETURNED"].includes(c.status),
  );
  if (activeCn) {
    throw new TRPCError({
      code: "CONFLICT",
      message: appErrorMessage({
        what: "تعذّر تغيير طريقة توصيل الفاتورة",
        why: `الفاتورة مسندة لإرسالية التوصيل النشطة (${activeCn.consignmentNumber})`,
        doThis: "ألغِ الإسناد غير المنفذ من شاشة التوصيل أولاً ثم عدّل طريقة التوصيل",
      }),
    });
  }

  const [inv] = await tx
    .select()
    .from(invoices)
    .where(eq(invoices.id, Number(invPreview.id)))
    .for("update")
    .limit(1);
  if (!inv) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: appErrorMessage({
        what: "تعذّر العثور على الفاتورة",
        why: `الفاتورة #${invPreview.id} غير موجودة بعد قفل السجل`,
        doThis: "حدّث قائمة الفواتير ثم أعد المحاولة",
      }),
    });
  }
  if ((DEAD_INVOICE_STATUSES as readonly string[]).includes(inv.status)) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "تعذّر تعديل طريقة توصيل الفاتورة",
        why: `الفاتورة ${inv.invoiceNumber} أصبحت بحالة منتهية (${inv.status})`,
        doThis: "أصدر فاتورة جديدة إذا أردت شحناً جديداً",
      }),
    });
  }
  if (inv.sourceType === "ONLINE") {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "تعذّر تعديل توصيل فاتورة متجر إلكتروني",
        why: "فواتير المتجر الإلكتروني تُدار عبر مسار طلبات المتجر وعهدته المخصصة",
        doThis: "افتح الطلب من شاشة إدارة طلبات المتجر لتعديل التوصيل أو إسناده",
      }),
    });
  }

  await assertNoPendingHeldFeeRefundTx(tx, {
    invoiceId: Number(inv.id),
    ...(linkedWo ? { workOrderId: Number(linkedWo.id) } : {}),
  });

  const effectiveAddress = input.hasDelivery
    ? (input.deliveryAddress !== undefined
        ? input.deliveryAddress
        : inv.deliveryAddress
      )?.trim() || null
    : null;
  if (input.hasDelivery && !effectiveAddress) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "عنوان التوصيل مطلوب",
        why: "تفعيل التوصيل يتطلب عنواناً واضحاً للمندوب",
        doThis: "أدخل عنوان التوصيل (الحي / أقرب نقطة دالة) ثم أعد الحفظ",
      }),
    });
  }
  const effectivePhone = input.hasDelivery
    ? (input.deliveryPhone !== undefined
        ? input.deliveryPhone
        : inv.deliveryPhone ?? inv.contactPhone
      )?.trim() || null
    : null;
  const effectiveGovernorate = input.hasDelivery
    ? (input.governorate !== undefined
        ? input.governorate
        : inv.deliveryGovernorate
      )?.trim() || null
    : null;

  const effectiveCollection: "COURIER" | "COUNTER" | "SHOP" = input.hasDelivery
    ? (input.deliveryFeeCollection ??
      (inv.hasDelivery
        ? (inv.deliveryFeeCollection as "COURIER" | "COUNTER" | "SHOP")
        : "COURIER"))
    : "COURIER";
  const targetFee = input.hasDelivery
    ? input.deliveryFee !== undefined
      ? round2(money(input.deliveryFee ?? "0"))
      : round2(money(inv.plannedDeliveryFee ?? "0"))
    : money(0);

  const lockedHeld = await loadInvoiceAndWoHeldFeeTx(
    tx,
    Number(inv.id),
    linkedWo ? Number(linkedWo.id) : null,
    true,
  );
  if (
    !lockedHeld.net.eq(previewHeld.net) ||
    !lockedHeld.cashNet.eq(previewHeld.cashNet)
  ) {
    throw new TRPCError({
      code: "CONFLICT",
      message: appErrorMessage({
        what: "تغيّرت أمانة أجرة التوصيل أثناء التنفيذ",
        why: `الأمانة تغيّرت من ${previewHeld.net.toFixed(2)} إلى ${lockedHeld.net.toFixed(2)} د.ع بسبب عملية متزامنة`,
        doThis: "أغلق النافذة وأعد فتحها لقراءة الرصيد المحدّث ثم احفظ",
      }),
    });
  }

  let collectedFee = money(0);
  let refundedFee = money(0);
  let createdReceiptId: number | null = null;
  let pendingRefundReceiptId: number | null = null;
  let finalHeldNet = lockedHeld.net;

  if (input.hasDelivery && effectiveCollection === "COUNTER") {
    const delta = round2(targetFee.minus(lockedHeld.net));
    if (delta.gt(0)) {
      if (!prelockedTender || !delta.eq(prelockedDelta)) {
        throw new TRPCError({
          code: "CONFLICT",
          message: appErrorMessage({
            what: "تغيّر فرق أمانة التوصيل المطلوب تحصيله",
            why: `المبلغ المطلوب أصبح ${delta.toFixed(2)} بدلاً من ${prelockedDelta.toFixed(2)} د.ع`,
            doThis: "حدّث بيانات الفاتورة وأكد قبض الأمانة بالمبلغ الصحيح",
          }),
        });
      }
      const recorded = await recordDeliveryFeeHeldInTx(tx, {
        branchId: Number(inv.branchId),
        shiftId: prelockedTender.shiftId,
        invoiceId: Number(inv.id),
        tender: input.deliveryFeeTender,
        prelockedTender,
        amount: delta,
        actorUserId: actor.userId,
        actorRole: actor.role,
        preferredShiftType:
          inv.sourceType === "WORKORDER" || invShiftType === "RECEPTION"
            ? "RECEPTION"
            : invShiftType === "PRINT_SERVICES"
              ? "PRINT_SERVICES"
              : "RETAIL",
        bindExternalAttempt: true,
        description: `أمانة أجرة توصيل — تحويل توصيل الفاتورة ${inv.invoiceNumber}`,
      });
      collectedFee = delta;
      createdReceiptId = recorded.receiptId;
      finalHeldNet = round2(lockedHeld.net.plus(delta));
    } else if (delta.lt(0)) {
      const excess = round2(delta.abs());
      const refundRes = await refundHeldInvoiceFeeTx(
        tx,
        {
          invoiceId: Number(inv.id),
          ...(linkedWo ? { workOrderId: Number(linkedWo.id) } : {}),
          branchId: Number(inv.branchId),
          consignmentNumber: inv.invoiceNumber,
          sourceNumber: inv.invoiceNumber,
          reason:
            input.reason?.trim() ||
            `رد فائض أمانة أجرة توصيل الفاتورة ${inv.invoiceNumber}`,
          approvedByManagerId: input.approvedByManagerId ?? null,
          refundAmount: excess,
        },
        {
          userId: actor.userId,
          branchId: Number(inv.branchId),
          role: actor.role ?? "cashier",
        },
        prelockedRefundShift,
      );
      if (refundRes.feeRefunded) {
        refundedFee = excess;
        finalHeldNet = round2(Decimal.max(0, lockedHeld.net.minus(excess)));
      }
      pendingRefundReceiptId = refundRes.pendingFeeRefundReceiptId;
    }
  } else if (lockedHeld.net.gt(0)) {
    const refundRes = await refundHeldInvoiceFeeTx(
      tx,
      {
        invoiceId: Number(inv.id),
        ...(linkedWo ? { workOrderId: Number(linkedWo.id) } : {}),
        branchId: Number(inv.branchId),
        consignmentNumber: inv.invoiceNumber,
        sourceNumber: inv.invoiceNumber,
        reason:
          input.reason?.trim() ||
          (input.hasDelivery
            ? `رد أمانة أجرة توصيل قبل تغيير جهة التحصيل للفاتورة ${inv.invoiceNumber}`
            : `رد أمانة أجرة توصيل عند تحويل الفاتورة ${inv.invoiceNumber} لاستلام مباشر`),
        approvedByManagerId: input.approvedByManagerId ?? null,
      },
      {
        userId: actor.userId,
        branchId: Number(inv.branchId),
        role: actor.role ?? "cashier",
      },
      prelockedRefundShift,
    );
    if (refundRes.feeRefunded) {
      refundedFee = lockedHeld.net;
      finalHeldNet = money(0);
    }
    pendingRefundReceiptId = refundRes.pendingFeeRefundReceiptId;
  }

  await tx
    .update(invoices)
    .set({
      hasDelivery: input.hasDelivery,
      deliveryAddress: effectiveAddress,
      deliveryPhone: effectivePhone,
      deliveryGovernorate: effectiveGovernorate,
      plannedDeliveryFee: toDbMoney(targetFee),
      deliveryFeeCollection: effectiveCollection,
    })
    .where(eq(invoices.id, Number(inv.id)));

  let workOrderSynced = false;
  if (inv.sourceType === "WORKORDER" && linkedWo != null) {
    const reopenDelivered =
      input.hasDelivery && linkedWo.status === "DELIVERED";
    await tx
      .update(workOrders)
      .set({
        hasDelivery: input.hasDelivery,
        deliveryAddress: effectiveAddress,
        deliveryPhone: effectivePhone,
        deliveryCost: toDbMoney(targetFee),
        deliveryFeeCollection: effectiveCollection,
        ...(reopenDelivered ? { status: "READY", deliveredAt: null } : {}),
      })
      .where(eq(workOrders.id, Number(linkedWo.id)));
    await recordWorkOrderEvent(tx, {
      workOrderId: Number(linkedWo.id),
      eventType: "DELIVERY_RECLASSIFIED",
      fromStatus: linkedWo.status,
      toStatus: reopenDelivered ? "READY" : linkedWo.status,
      payload: {
        via: "invoice.switchDeliveryMethod",
        invoiceId: Number(inv.id),
        fromHasDelivery: Boolean(linkedWo.hasDelivery),
        toHasDelivery: input.hasDelivery,
        deliveryCost: toDbMoney(targetFee),
        deliveryFeeCollection: effectiveCollection,
        collectedFee: toDbMoney(collectedFee),
        refundedFee: toDbMoney(refundedFee),
        pendingRefundReceiptId,
        clientRequestId: input.clientRequestId ?? null,
      },
      actorUserId: actor.userId,
      branchId: Number(inv.branchId),
      seq:
        input.clientRequestId ??
        `inv-switch-${Number(inv.id)}-${Date.now()}`,
    });
    workOrderSynced = true;
  }

  if (input.clientRequestId && requestFingerprint) {
    await recordIdempotencyKey(
      tx,
      "sale.switchDeliveryMethod",
      input.clientRequestId,
      Number(inv.id),
      requestFingerprint,
    );
  }

  return {
    invoiceId: Number(inv.id),
    invoiceNumber: inv.invoiceNumber,
    hasDelivery: input.hasDelivery,
    deliveryAddress: effectiveAddress,
    deliveryPhone: effectivePhone,
    deliveryGovernorate: effectiveGovernorate,
    plannedDeliveryFee: toDbMoney(targetFee),
    deliveryFeeCollection: effectiveCollection,
    heldDeliveryFee: toDbMoney(finalHeldNet),
    collectedFee: toDbMoney(collectedFee),
    refundedFee: toDbMoney(refundedFee),
    receiptId: createdReceiptId,
    pendingRefundReceiptId,
    workOrderSynced,
    workOrderId: linkedWo ? Number(linkedWo.id) : null,
    replayed: false,
  };
}

export async function switchInvoiceDeliveryMethod(
  input: SwitchInvoiceDeliveryMethodInput,
  actor: DeliverySwitchActor,
): Promise<SwitchInvoiceDeliveryMethodResult> {
  return retryOnDeadlock(() =>
    withTx((tx) => switchInvoiceDeliveryMethodInTx(tx, input, actor)),
  );
}
