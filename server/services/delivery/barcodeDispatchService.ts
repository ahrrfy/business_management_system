import { deliverySourceView } from "@shared/deliverySource";
/**
 * barcodeDispatchService — خدمة الإسناد السريع بالباركود لجهات التوصيل.
 *
 * تتيح للموظف مسح باركود أي طلب (طلب متجر ORD-، أمر شغل WO-، أو فاتورة INV-)
 * لإسناده فورياً لجهة التوصيل المختارة مع إرجاع كافة تفاصيل الإرسالية
 * الجاهزة للطباعة المباشرة.
 */
import { TRPCError } from "@trpc/server";
import { and, desc, eq, or, sql } from "drizzle-orm";
import {
  customers,
  deliveryConsignments,
  deliveryParties,
  invoices,
  onlineOrders,
  workOrders,
} from "../../../drizzle/schema";
import { getDb } from "../../db";
import { appErrorMessage } from "@shared/errors";
import { dispatchOnlineOrder } from "../storeAdmin/dispatchOnlineOrder";
import {
  collapseLinkedDeliveryBarcodeCandidates,
  namespaceAllowsTarget,
  prepareDeliveryBarcodeLookup,
  resolveActiveInvoiceCandidates,
  resolveUniqueDeliveryBarcodeTarget,
} from "./barcodeLookupPolicy";
import { money, round2 } from "../money";
import { dispatchToDelivery } from "./dispatch";
import { dispatchInvoiceToDelivery } from "./dispatchInvoice";
import type { DeliveryFeeTender } from "./feeHeld";
import { invoiceBarcodeSet, onlineOrderLabelToken, workOrderBarcodeSet } from "../barcodeService";
import type { DeliveryTxActor } from "./types";
import type { Actor } from "../tx";

export interface BarcodeDispatchInput {
  barcode: string;
  partyId: number;
  collectCreditOnDelivery?: boolean;
  deliveryFee?: string | null;
  feeCollection?: "COURIER" | "COUNTER" | "SHOP" | null;
  externalTrackingRef?: string | null;
  assignedUserId?: number | null;
  clientRequestId?: string | null;
  partialDispatchConfirmed?: boolean;
  deliveryAddress?: string | null;
  governorate?: string | null;
  notes?: string | null;
  recipientName?: string | null;
  recipientPhone?: string | null;
  deliveryFeeTender?: DeliveryFeeTender | null;
}

export interface BarcodeDispatchResult {
  sourceType: "ONLINE_ORDER" | "WORK_ORDER" | "INVOICE";
  sourceId: number;
  sourceNumber: string;
  consignmentId: number;
  consignmentNumber: string;
  invoiceId?: number | null;
  invoiceNumber?: string | null;
  codAmount: string;
  deliveryFee: string;
  feeCollection?: "COURIER" | "COUNTER" | "SHOP";
  recipientName?: string | null;
  recipientPhone?: string | null;
  deliveryAddress?: string | null;
  partyName: string;
  qrPayload?: string | null;
  labelToken?: string | null;
}

export async function dispatchByBarcode(
  input: BarcodeDispatchInput,
  actor: DeliveryTxActor,
): Promise<BarcodeDispatchResult> {
  const db = getDb();
  if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "قاعدة البيانات غير متاحة" });

  const rawCode = input.barcode?.trim();
  if (!rawCode) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "تعذر إسناد الطلب",
        why: "رمز الباركود المدخل فارغ",
        doThis: "امسح أو أدخل باركود طلب المتجر أو أمر الشغل أو الفاتورة",
      }),
    });
  }
  const lookup = prepareDeliveryBarcodeLookup(rawCode);
  const { code: cleanCode, systemCode, trackingCode, strippedTrackingCode, documentCode, namespace, numericId } = lookup;

  const [party] = await db
    .select()
    .from(deliveryParties)
    .where(eq(deliveryParties.id, input.partyId))
    .limit(1);
  if (!party || !party.isActive) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "تعذر إسناد الطلب للتوصيل",
        why: "جهة التوصيل المحددة غير صالحة أو معطلة",
        doThis: "اختر جهة توصيل نشطة من القائمة قبل مسح الطلبات",
      }),
    });
  }

  const scopedBranch = actor.role === "admin"
    ? null
    : (actor.branchId == null ? -1 : Number(actor.branchId));
  if (scopedBranch != null && party.branchId != null && Number(party.branchId) !== scopedBranch) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: appErrorMessage({
        what: "ممنوع إسناد الطلب على هذه الجهة",
        why: "جهة التوصيل تتبع فرعاً آخر غير فرعك الحالي",
        doThis: "اختر جهة توصيل تابعة لنفس الفرع",
      }),
    });
  }

  const isActiveCnSql = sql`(${deliveryConsignments.status} NOT IN ('CANCELLED', 'RETURNED') AND ${deliveryConsignments.parcelStatus} NOT IN ('CANCELLED', 'RETURNED'))`;

  const [onlineCandidates, workOrderCandidates, rawInvoiceCandidates, consignmentCandidates] = await Promise.all([
    namespaceAllowsTarget(namespace, "ONLINE_ORDER")
      ? db
          .select({
            id: onlineOrders.id,
            invoiceId: onlineOrders.invoiceId,
            matchRank: sql<number>`100`,
          })
          .from(onlineOrders)
          .where(and(
            namespace === "ONLINE_ORDER"
              ? or(eq(onlineOrders.orderNumber, systemCode), eq(onlineOrders.orderNumber, documentCode))
              : namespace === "NUMERIC"
                ? or(
                    eq(onlineOrders.orderNumber, cleanCode),
                    eq(onlineOrders.orderNumber, `ORD-${cleanCode}`),
                  )
                : eq(onlineOrders.orderNumber, cleanCode),
            scopedBranch != null ? eq(onlineOrders.branchId, scopedBranch) : sql`1=1`,
          ))
          .orderBy(desc(onlineOrders.id))
          .limit(5)
      : Promise.resolve([]),
    namespaceAllowsTarget(namespace, "WORK_ORDER")
      ? db
          .select({
            id: workOrders.id,
            invoiceId: workOrders.invoiceId,
            matchRank: sql<number>`100`,
          })
          .from(workOrders)
          .where(and(
            namespace === "WORK_ORDER"
              ? or(eq(workOrders.orderNumber, systemCode), eq(workOrders.orderNumber, documentCode))
              : namespace === "NUMERIC"
                ? or(
                    eq(workOrders.orderNumber, cleanCode),
                    eq(workOrders.orderNumber, `WO-${cleanCode}`),
                  )
                : eq(workOrders.orderNumber, cleanCode),
            scopedBranch != null ? eq(workOrders.branchId, scopedBranch) : sql`1=1`,
          ))
          .orderBy(desc(workOrders.id))
          .limit(5)
      : Promise.resolve([]),
    namespaceAllowsTarget(namespace, "INVOICE")
      ? db
          .select({
            id: invoices.id,
            sourceType: invoices.sourceType,
            sourceId: invoices.sourceId,
            correctedByInvoiceId: invoices.correctedByInvoiceId,
            matchRank: sql<number>`100`,
          })
          .from(invoices)
          .where(and(
            namespace === "INVOICE"
              ? or(eq(invoices.invoiceNumber, systemCode), eq(invoices.invoiceNumber, documentCode))
              : namespace === "NUMERIC"
                ? or(
                    eq(invoices.invoiceNumber, cleanCode),
                    eq(invoices.invoiceNumber, `INV-${cleanCode}`),
                  )
                : eq(invoices.invoiceNumber, cleanCode),
            scopedBranch != null ? eq(invoices.branchId, scopedBranch) : sql`1=1`,
          ))
          .orderBy(desc(invoices.id))
          .limit(5)
      : Promise.resolve([]),
    namespaceAllowsTarget(namespace, "CONSIGNMENT")
      ? db
          .select({
            id: deliveryConsignments.id,
            workOrderId: deliveryConsignments.workOrderId,
            invoiceId: deliveryConsignments.invoiceId,
            sourceType: deliveryConsignments.sourceType,
            sourceId: deliveryConsignments.sourceId,
            matchRank: sql<number>`CASE
              WHEN ${deliveryConsignments.consignmentNumber} IN (${cleanCode}, ${systemCode}, ${documentCode}) THEN CASE WHEN ${isActiveCnSql} THEN 100 ELSE 80 END
              WHEN ${deliveryConsignments.externalTrackingRef} = ${trackingCode} THEN CASE WHEN ${isActiveCnSql} THEN 50 ELSE 35 END
              ELSE CASE WHEN ${isActiveCnSql} THEN 40 ELSE 25 END END`,
          })
          .from(deliveryConsignments)
          .where(and(
            namespace === "CONSIGNMENT"
              ? or(
                  eq(deliveryConsignments.consignmentNumber, systemCode),
                  eq(deliveryConsignments.consignmentNumber, documentCode),
                )
              : namespace === "NUMERIC"
                ? or(
                    eq(deliveryConsignments.consignmentNumber, cleanCode),
                    eq(deliveryConsignments.consignmentNumber, `CN-${cleanCode}`),
                    trackingCode
                      ? and(
                          eq(deliveryConsignments.partyId, Number(input.partyId)),
                          or(
                            eq(deliveryConsignments.externalTrackingRef, trackingCode),
                            strippedTrackingCode
                              ? sql`TRIM(LEADING '0' FROM ${deliveryConsignments.externalTrackingRef}) = ${strippedTrackingCode}`
                              : sql`0=1`,
                          ),
                        )
                      : sql`0=1`,
                  )
                : or(
                    eq(deliveryConsignments.consignmentNumber, systemCode),
                    eq(deliveryConsignments.consignmentNumber, cleanCode),
                    trackingCode
                      ? and(
                          eq(deliveryConsignments.partyId, Number(input.partyId)),
                          or(
                            eq(deliveryConsignments.externalTrackingRef, trackingCode),
                            strippedTrackingCode
                              ? sql`TRIM(LEADING '0' FROM ${deliveryConsignments.externalTrackingRef}) = ${strippedTrackingCode}`
                              : sql`0=1`,
                          ),
                        )
                      : sql`0=1`,
                  ),
            scopedBranch != null ? eq(deliveryConsignments.branchId, scopedBranch) : sql`1=1`,
          ))
          .orderBy(desc(deliveryConsignments.id))
          .limit(5)
      : Promise.resolve([]),
  ]);

  const invoiceCandidates = await resolveActiveInvoiceCandidates(
    rawInvoiceCandidates,
    async (nextId) => {
      const [next] = await db
        .select({
          id: invoices.id,
          sourceType: invoices.sourceType,
          sourceId: invoices.sourceId,
          correctedByInvoiceId: invoices.correctedByInvoiceId,
        })
        .from(invoices)
        .where(and(
          eq(invoices.id, nextId),
          scopedBranch != null ? eq(invoices.branchId, scopedBranch) : sql`1=1`,
        ))
        .limit(1);
      return next ?? null;
    },
  );

  const selectedTarget = resolveUniqueDeliveryBarcodeTarget(
    cleanCode,
    collapseLinkedDeliveryBarcodeCandidates({
      namespace,
      onlineOrders: onlineCandidates,
      workOrders: workOrderCandidates,
      invoices: invoiceCandidates,
      consignments: consignmentCandidates,
      mapConsignmentToSource: false,
    }),
  );

  // ١. فحص طلبات المتجر (Online Orders)
  const [onlineOrder] = await db
    .select({
      id: onlineOrders.id,
      orderNumber: onlineOrders.orderNumber,
      branchId: onlineOrders.branchId,
      status: onlineOrders.status,
      deliveryPartyId: onlineOrders.deliveryPartyId,
      invoiceId: onlineOrders.invoiceId,
      shippingAddress: onlineOrders.shippingAddress,
      total: onlineOrders.total,
      customerId: onlineOrders.customerId,
      customerName: customers.name,
      customerPhone: sql<string | null>`COALESCE(NULLIF(${customers.whatsapp}, ''), NULLIF(${customers.phone}, ''), NULLIF(${customers.phone2}, ''))`,
    })
    .from(onlineOrders)
    .leftJoin(customers, eq(onlineOrders.customerId, customers.id))
    .where(
      and(
        selectedTarget?.kind === "ONLINE_ORDER"
          ? eq(onlineOrders.id, selectedTarget.id)
          : sql`0=1`,
        scopedBranch != null ? eq(onlineOrders.branchId, scopedBranch) : sql`1=1`,
      ),
    )
    .limit(1);

  if (onlineOrder) {
    if (onlineOrder.status === "CANCELLED") {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعذر إسناد طلب المتجر",
          why: `طلب المتجر ${onlineOrder.orderNumber} ملغى مسبقاً`,
          doThis: "تحقق من حالة الطلب في شاشة طلبات المتجر",
        }),
      });
    }
    if (onlineOrder.status === "DELIVERED") {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعذر إسناد طلب المتجر",
          why: `طلب المتجر ${onlineOrder.orderNumber} تم تسليمه للعميل مسبقاً`,
          doThis: "راجع كشف الطلبات المسلَّمة إن كنت بحاجة إلى بوليصة سابقة",
        }),
      });
    }
    if (onlineOrder.status === "SHIPPED" && onlineOrder.deliveryPartyId != null) {
      const [existingCn] = await db
        .select({ consignmentNumber: deliveryConsignments.consignmentNumber })
        .from(deliveryConsignments)
        .where(
          and(
            eq(deliveryConsignments.sourceId, Number(onlineOrder.id)),
            eq(deliveryConsignments.sourceType, "ONLINE_ORDER"),
            sql`${deliveryConsignments.status} NOT IN ('CANCELLED', 'RETURNED')`,
          ),
        )
        .limit(1);
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "طلب المتجر مسند للتوصيل مسبقاً",
          why: `طلب المتجر ${onlineOrder.orderNumber} مُسنَد مسبقاً${existingCn ? ` بالإرسالية ${existingCn.consignmentNumber}` : ""}`,
          doThis: "راجع تبويب «قيد التوصيل» لمتابعة الإرسالية أو طباعة البوليصة",
        }),
      });
    }

    const dispatchActor: Actor = {
      userId: actor.userId,
      branchId: actor.branchId ?? Number(onlineOrder.branchId ?? 1),
      role: actor.role,
    };

    const res = await dispatchOnlineOrder(
      {
        onlineOrderId: Number(onlineOrder.id),
        partyId: input.partyId,
        externalTrackingRef: input.externalTrackingRef ?? null,
        deliveryAddress: input.deliveryAddress ?? onlineOrder.shippingAddress ?? null,
        notes: input.notes ?? null,
        assignedUserId: input.assignedUserId,
        recipientName: input.recipientName,
        recipientPhone: input.recipientPhone,
        deliveryFee: input.deliveryFee,
      },
      dispatchActor,
    );

    const [createdCn] = res.consignmentId != null
      ? await db.select().from(deliveryConsignments).where(eq(deliveryConsignments.id, Number(res.consignmentId))).limit(1)
      : [];

    return {
      sourceType: "ONLINE_ORDER",
      sourceId: Number(onlineOrder.id),
      sourceNumber: onlineOrder.orderNumber,
      consignmentId: Number(res.consignmentId ?? createdCn?.id ?? 0),
      consignmentNumber: String(res.consignmentNumber ?? createdCn?.consignmentNumber ?? ""),
      invoiceId: res.invoiceId,
      invoiceNumber: res.invoiceNumber,
      codAmount: String(createdCn?.codAmount ?? res.total),
      deliveryFee: String(createdCn?.deliveryFee ?? "0"),
      feeCollection: createdCn?.feeCollection,
      recipientName: createdCn?.recipientName ?? onlineOrder.customerName ?? null,
      recipientPhone: createdCn?.recipientPhone ?? onlineOrder.customerPhone ?? null,
      deliveryAddress: createdCn?.deliveryAddress ?? onlineOrder.shippingAddress ?? null,
      partyName: party.name,
      labelToken: onlineOrderLabelToken(onlineOrder.orderNumber),
    };
  }

  // ٢. فحص أوامر الشغل (Work Orders)
  const [workOrder] = await db
    .select({
      id: workOrders.id,
      orderNumber: workOrders.orderNumber,
      branchId: workOrders.branchId,
      invoiceId: workOrders.invoiceId,
      status: workOrders.status,
      paymentMode: workOrders.paymentMode,
      hasDelivery: workOrders.hasDelivery,
      title: workOrders.title,
      salePrice: workOrders.salePrice,
      deposit: workOrders.deposit,
      deliveryCost: workOrders.deliveryCost,
      deliveryPhone: workOrders.deliveryPhone,
      deliveryAddress: workOrders.deliveryAddress,
      customerName: customers.name,
      customerPhone: customers.phone,
      createdAt: workOrders.createdAt,
    })
    .from(workOrders)
    .leftJoin(customers, eq(workOrders.customerId, customers.id))
    .where(
      and(
        selectedTarget?.kind === "WORK_ORDER"
          ? eq(workOrders.id, selectedTarget.id)
          : sql`0=1`,
        scopedBranch != null ? eq(workOrders.branchId, scopedBranch) : sql`1=1`,
      ),
    )
    .limit(1);

  if (workOrder) {
    const canDispatchDeliveredViaInvoice =
      workOrder.status === "DELIVERED" && workOrder.invoiceId != null;
    if (workOrder.status !== "READY" && !canDispatchDeliveredViaInvoice) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "أمر الشغل غير جاهز للإرسال",
          why: `أمر الشغل ${workOrder.orderNumber} بحالة «${workOrder.status}» وليس جاهزاً (READY)`,
          doThis: "أكمل مراحل التنفيذ واضبط حالة أمر الشغل إلى «جاهز» أولاً",
        }),
      });
    }

    const [activeCnByWo] = await db
      .select({ consignmentNumber: deliveryConsignments.consignmentNumber })
      .from(deliveryConsignments)
      .where(
        and(
          eq(deliveryConsignments.workOrderId, Number(workOrder.id)),
          sql`${deliveryConsignments.status} NOT IN ('CANCELLED', 'RETURNED')`,
        ),
      )
      .limit(1);
    const activeCn =
      activeCnByWo ??
      (workOrder.invoiceId != null
        ? (
            await db
              .select({ consignmentNumber: deliveryConsignments.consignmentNumber })
              .from(deliveryConsignments)
              .where(
                and(
                  eq(deliveryConsignments.invoiceId, Number(workOrder.invoiceId)),
                  sql`${deliveryConsignments.status} NOT IN ('CANCELLED', 'RETURNED')`,
                ),
              )
              .limit(1)
          )[0]
        : undefined);
    if (activeCn) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "أمر الشغل مُسنَد للتوصيل مسبقاً",
          why: `أمر الشغل ${workOrder.orderNumber} مُسنَد مسبقاً بالإرسالية ${activeCn.consignmentNumber}`,
          doThis: "راجع تبويب «قيد التوصيل» لمتابعة الإرسالية أو طباعة بوليصتها",
        }),
      });
    }

    let woCreditRemaining = round2(
      money(workOrder.salePrice).minus(money(workOrder.deposit ?? "0")),
    );
    let linkedInvDead = false;
    if (workOrder.invoiceId != null) {
      const [linkedInv] = await db
        .select({
          total: invoices.total,
          returnedTotal: invoices.returnedTotal,
          paidAmount: invoices.paidAmount,
          paymentMode: invoices.paymentMode,
          status: invoices.status,
        })
        .from(invoices)
        .where(eq(invoices.id, Number(workOrder.invoiceId)))
        .limit(1);
      if (
        linkedInv &&
        (linkedInv.status === "CANCELLED" ||
          linkedInv.status === "RETURNED" ||
          linkedInv.status === "SUPERSEDED")
      ) {
        linkedInvDead = true;
      } else if (linkedInv) {
        woCreditRemaining = round2(
          money(linkedInv.total)
            .minus(money(linkedInv.returnedTotal ?? "0"))
            .minus(money(linkedInv.paidAmount ?? "0")),
        );
      }
    }
    if (canDispatchDeliveredViaInvoice && linkedInvDead) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعذّر إرسال أمر الشغل عبر فاتورته",
          why: `الفاتورة المرتبطة بأمر الشغل ${workOrder.orderNumber} ملغاة أو مرتجعة أو مستبدلة`,
          doThis: "راجع الفاتورة البديلة أو أنشئ طلباً جديداً قبل الإرسال للتوصيل",
        }),
      });
    }
    if (
      workOrder.paymentMode === "CREDIT" &&
      woCreditRemaining.gt(0) &&
      typeof input.collectCreditOnDelivery !== "boolean"
    ) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "يلزم تحديد طريقة تحصيل الرصيد الآجل",
          why: `أمر الشغل ${workOrder.orderNumber} آجل وعليه رصيد متبق قدره ${woCreditRemaining.toFixed(2)} د.ع`,
          doThis: "حدد صراحة ما إذا كان المندوب سيحصل الرصيد الآجل عند التسليم أم يبقى في ذمة العميل",
        }),
      });
    }

    const res = canDispatchDeliveredViaInvoice
      ? await dispatchInvoiceToDelivery(
          {
            invoiceId: Number(workOrder.invoiceId),
            partyId: input.partyId,
            collectCreditOnDelivery: input.collectCreditOnDelivery,
            deliveryFee:
              input.deliveryFee ??
              (Number(workOrder.deliveryCost ?? 0) > 0
                ? workOrder.deliveryCost
                : undefined),
            ...(input.feeCollection ? { feeCollection: input.feeCollection } : {}),
            deliveryFeeTender: input.deliveryFeeTender ?? null,
            recipientName: input.recipientName ?? workOrder.customerName ?? undefined,
            recipientPhone: input.recipientPhone ?? workOrder.deliveryPhone ?? workOrder.customerPhone ?? undefined,
            deliveryAddress: input.deliveryAddress ?? workOrder.deliveryAddress ?? undefined,
            governorate: input.governorate ?? undefined,
            notes: input.notes ?? undefined,
            assignedUserId: input.assignedUserId,
            clientRequestId: input.clientRequestId,
            externalTrackingRef: input.externalTrackingRef ?? null,
            partialDispatchConfirmed: input.partialDispatchConfirmed,
          },
          actor,
        )
      : await dispatchToDelivery(
          {
            workOrderId: Number(workOrder.id),
            partyId: input.partyId,
            collectCreditOnDelivery: input.collectCreditOnDelivery,
            deliveryFee: input.deliveryFee ?? workOrder.deliveryCost,
            ...(input.feeCollection ? { feeCollection: input.feeCollection } : {}),
            deliveryFeeTender: input.deliveryFeeTender ?? null,
            recipientName: input.recipientName ?? workOrder.customerName ?? undefined,
            recipientPhone: input.recipientPhone ?? workOrder.deliveryPhone ?? workOrder.customerPhone ?? undefined,
            deliveryAddress: input.deliveryAddress ?? workOrder.deliveryAddress ?? undefined,
            governorate: input.governorate ?? undefined,
            notes: input.notes ?? undefined,
            assignedUserId: input.assignedUserId,
            clientRequestId: input.clientRequestId,
            externalTrackingRef: input.externalTrackingRef ?? null,
            partialDispatchConfirmed: input.partialDispatchConfirmed,
          },
          actor,
        );

    const [createdCn] = await db.select().from(deliveryConsignments).where(eq(deliveryConsignments.id, res.consignmentId)).limit(1);
    return {
      sourceType: "WORK_ORDER",
      sourceId: Number(workOrder.id),
      sourceNumber: workOrder.orderNumber,
      consignmentId: res.consignmentId,
      consignmentNumber: res.consignmentNumber,
      invoiceId: res.invoiceId,
      invoiceNumber: res.invoiceNumber,
      codAmount: res.codAmount,
      deliveryFee: res.deliveryFee,
      feeCollection: createdCn?.feeCollection,
      recipientName: createdCn?.recipientName ?? workOrder.customerName ?? null,
      recipientPhone: createdCn?.recipientPhone ?? workOrder.deliveryPhone ?? workOrder.customerPhone ?? null,
      deliveryAddress: input.deliveryAddress ?? workOrder.deliveryAddress ?? null,
      partyName: party.name,
      qrPayload: workOrderBarcodeSet({
        orderNumber: workOrder.orderNumber,
        createdAt: workOrder.createdAt,
        branchId: Number(workOrder.branchId),
      }).qrPayload,
    };
  }

  // ٣. فحص الفواتير (Invoices)
  const [invoice] = await db
    .select({
      id: invoices.id,
      invoiceNumber: invoices.invoiceNumber,
      branchId: invoices.branchId,
      status: invoices.status,
      paymentMode: invoices.paymentMode,
      sourceType: invoices.sourceType,
      correctionOfInvoiceId: invoices.correctionOfInvoiceId,
      contactName: invoices.contactName,
      contactPhone: invoices.contactPhone,
      deliveryFee: invoices.deliveryFee,
      deliveryFree: invoices.deliveryFree,
      deliveryWaivedAmount: invoices.deliveryWaivedAmount,
      customerAddress: customers.address,
      invoiceNotes: invoices.notes,
      invoiceDate: invoices.invoiceDate,
      total: invoices.total,
      paidAmount: invoices.paidAmount,
      returnedTotal: invoices.returnedTotal,
    })
    .from(invoices)
    .leftJoin(customers, eq(invoices.customerId, customers.id))
    .where(
      and(
        selectedTarget?.kind === "INVOICE"
          ? eq(invoices.id, selectedTarget.id)
          : sql`0=1`,
        scopedBranch != null ? eq(invoices.branchId, scopedBranch) : sql`1=1`,
      ),
    )
    .limit(1);

  if (invoice) {
    if (invoice.status === "CANCELLED" || invoice.status === "RETURNED" || invoice.status === "SUPERSEDED") {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعذر إسناد الفاتورة للتوصيل",
          why: invoice.status === "SUPERSEDED"
            ? `الفاتورة ${invoice.invoiceNumber} تم استبدالها بتصحيح`
            : `الفاتورة ${invoice.invoiceNumber} ملغاة أو مرتجعة مسبقاً`,
          doThis: "تأكد من رقم الفاتورة أو أنشئ فاتورة جديدة",
        }),
      });
    }

    // إذا كانت الفاتورة مرتبطة بطلب متجر، نستدعي مسار طلب المتجر لضمان الربط السليم
    if (invoice.sourceType === "ONLINE" || invoice.correctionOfInvoiceId != null) {
      const [linkedOrder] = await db
        .select({ id: onlineOrders.id, orderNumber: onlineOrders.orderNumber })
        .from(onlineOrders)
        .where(eq(onlineOrders.invoiceId, Number(invoice.id)))
        .limit(1);
      if (linkedOrder) {
        const dispatchActor: Actor = {
          userId: actor.userId,
          branchId: actor.branchId ?? Number(invoice.branchId ?? 1),
          role: actor.role,
        };
        const res = await dispatchOnlineOrder(
          {
            onlineOrderId: Number(linkedOrder.id),
            partyId: input.partyId,
            externalTrackingRef: input.externalTrackingRef ?? null,
            assignedUserId: input.assignedUserId,
            recipientName: input.recipientName,
            recipientPhone: input.recipientPhone,
            deliveryAddress: input.deliveryAddress,
            notes: input.notes,
            deliveryFee: input.deliveryFee,
          },
          dispatchActor,
        );
        const [createdCn] = res.consignmentId != null
          ? await db.select().from(deliveryConsignments).where(eq(deliveryConsignments.id, Number(res.consignmentId))).limit(1)
          : [];
        return {
          sourceType: "ONLINE_ORDER",
          sourceId: Number(linkedOrder.id),
          sourceNumber: linkedOrder.orderNumber,
          consignmentId: Number(res.consignmentId ?? createdCn?.id ?? 0),
          consignmentNumber: String(res.consignmentNumber ?? createdCn?.consignmentNumber ?? ""),
          invoiceId: res.invoiceId,
          invoiceNumber: res.invoiceNumber,
          codAmount: String(createdCn?.codAmount ?? res.total),
          deliveryFee: String(createdCn?.deliveryFee ?? "0"),
          feeCollection: createdCn?.feeCollection,
          recipientName: createdCn?.recipientName ?? invoice.contactName ?? null,
          recipientPhone: createdCn?.recipientPhone ?? invoice.contactPhone ?? null,
          deliveryAddress: createdCn?.deliveryAddress ?? input.deliveryAddress ?? invoice.customerAddress ?? null,
          partyName: party.name,
          labelToken: onlineOrderLabelToken(linkedOrder.orderNumber),
        };
      }
    }

    const invRemaining = round2(
      money(invoice.total)
        .minus(money(invoice.returnedTotal ?? "0"))
        .minus(money(invoice.paidAmount ?? "0")),
    );
    if (
      invoice.paymentMode === "CREDIT" &&
      invRemaining.gt(0) &&
      typeof input.collectCreditOnDelivery !== "boolean"
    ) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "يلزم تحديد طريقة تحصيل الرصيد الآجل",
          why: `الفاتورة ${invoice.invoiceNumber} آجلة وعليها رصيد متبق قدره ${invRemaining.toFixed(2)} د.ع`,
          doThis: "حدد صراحة ما إذا كان المندوب سيحصل الرصيد الآجل عند التسليم أم يبقى في ذمة العميل",
        }),
      });
    }

    const inferredInvoiceFeeCollection =
      input.feeCollection ?? (invoice.deliveryFree ? "SHOP" : undefined);
    const inferredInvoiceFee =
      input.deliveryFee ??
      (invoice.deliveryFree && money(invoice.deliveryWaivedAmount ?? "0").gt(0)
        ? invoice.deliveryWaivedAmount
        : money(invoice.deliveryFee ?? "0").gt(0)
          ? invoice.deliveryFee
          : undefined);
    const res = await dispatchInvoiceToDelivery(
      {
        invoiceId: Number(invoice.id),
        partyId: input.partyId,
        collectCreditOnDelivery: input.collectCreditOnDelivery,
        deliveryFee: inferredInvoiceFee,
        ...(inferredInvoiceFeeCollection ? { feeCollection: inferredInvoiceFeeCollection } : {}),
        recipientName: input.recipientName ?? invoice.contactName ?? undefined,
        recipientPhone: input.recipientPhone ?? invoice.contactPhone ?? undefined,
        deliveryAddress: input.deliveryAddress ?? invoice.customerAddress ?? undefined,
        governorate: input.governorate ?? undefined,
        notes: input.notes ?? invoice.invoiceNotes ?? undefined,
        assignedUserId: input.assignedUserId,
        clientRequestId: input.clientRequestId,
        externalTrackingRef: input.externalTrackingRef ?? null,
        partialDispatchConfirmed: input.partialDispatchConfirmed,
        deliveryFeeTender: input.deliveryFeeTender ?? null,
      },
      actor,
    );

    const [createdCn] = await db.select().from(deliveryConsignments).where(eq(deliveryConsignments.id, res.consignmentId)).limit(1);
    return {
      sourceType: "INVOICE",
      sourceId: Number(invoice.id),
      sourceNumber: invoice.invoiceNumber,
      consignmentId: res.consignmentId,
      consignmentNumber: res.consignmentNumber,
      invoiceId: res.invoiceId,
      invoiceNumber: invoice.invoiceNumber,
      codAmount: res.codAmount,
      deliveryFee: res.deliveryFee,
      feeCollection: createdCn?.feeCollection,
      recipientName: createdCn?.recipientName ?? invoice.contactName ?? null,
      recipientPhone: createdCn?.recipientPhone ?? invoice.contactPhone ?? null,
      deliveryAddress: input.deliveryAddress ?? invoice.customerAddress ?? null,
      partyName: party.name,
      qrPayload: invoiceBarcodeSet({
        invoiceNumber: invoice.invoiceNumber,
        invoiceDate: invoice.invoiceDate.toISOString(),
        total: String(invoice.total),
        branchId: Number(invoice.branchId),
      }).qrPayload,
    };
  }

  // ٤. فحص إن كان باركود إرسالية قائمة
  const [existingCn] = await db
    .select({
      consignmentNumber: deliveryConsignments.consignmentNumber,
      sourceType: deliveryConsignments.sourceType,
      sourceId: deliveryConsignments.sourceId,
      fulfillmentRequestId: deliveryConsignments.fulfillmentRequestId,
      aftercareExecutionId: deliveryConsignments.aftercareExecutionId,
      status: deliveryConsignments.status,
      partyId: deliveryConsignments.partyId,
    })
    .from(deliveryConsignments)
    .where(
      and(
        selectedTarget?.kind === "CONSIGNMENT"
          ? eq(deliveryConsignments.id, selectedTarget.id)
          : sql`0=1`,
        scopedBranch != null ? eq(deliveryConsignments.branchId, scopedBranch) : sql`1=1`,
      ),
    )
    .limit(1);

  if (existingCn) {
    throw new TRPCError({
      code: "CONFLICT",
      message: appErrorMessage({
        what: "الرمز الممسوح يخص إرسالية قائمة بالفعل",
        why: `الإرسالية ${existingCn.consignmentNumber} قائمة وحالتها «${existingCn.status}»`,
        doThis: existingCn.sourceType === "AFTERCARE_EXECUTION" || existingCn.sourceType === "FULFILLMENT_REQUEST"
          ? `افتح ${deliverySourceView(existingCn).reference} من التجهيز ومعالجة النقص لمتابعة التسليم أو رجوع العهدة`
          : "إذا كنت تريد استلام مرتجع، استخدم شاشة استلام المرتجعات بالباركود",
      }),
    });
  }

  throw new TRPCError({
    code: "NOT_FOUND",
    message: appErrorMessage({
      what: "لم يُعثر على طلب أو فاتورة مطابقة",
      why: `الرمز «${cleanCode}» لا يطابق أي طلب متجر أو أمر شغل أو فاتورة في فرعك`,
      doThis: "تأكد من مسح باركود الطلب الصحيح أو اكتب الرقم يدوياً",
    }),
  });
}
