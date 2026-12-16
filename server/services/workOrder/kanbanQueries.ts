import { and, asc, eq, inArray, like, ne, notInArray, or, sql, type SQL } from "drizzle-orm";
import { isDeadInvoiceStatus } from "@shared/invoiceStatus";
import { extractUnifiedReceiptBaseCode } from "@shared/unifiedReceiptCode";
import { customers, deliveryConsignments, invoices, workOrderEvents, workOrders } from "../../../drizzle/schema";
import { fulfillmentCharges } from "../../../drizzle/fulfillmentSchema";
import type { InvoiceExtraChargesSummary } from "@shared/checkoutCharges";
import { getDb } from "../../db";
import {
  namespaceAllowsTarget,
  prepareDeliveryBarcodeLookup,
  resolveUniqueDeliveryBarcodeTarget,
  type DeliveryBarcodeNamespace,
  type DeliveryBarcodeTarget,
} from "../delivery/barcodeLookupPolicy";
import { money, round2 } from "../money";

export type WorkOrderStatus = typeof workOrders.$inferSelect["status"];

export interface SiblingWorkOrderItem {
  id: number;
  orderNumber: string;
  title: string;
  status: WorkOrderStatus;
  salePrice: string;
  deposit: string | null;
  hasDelivery: boolean;
  customerId?: number | null;
  alreadyBookedAmount?: string | null;
  customerCreditPolicy?: "NO_CUSTOMER" | "CASH_ONLY" | "CREDIT_ELIGIBLE" | null;
  creditDirectAllowed?: boolean;
  creditBlockReason?: string | null;
  customerName: string | null;
  customerPhone: string | null;
}

export interface InvoiceExtraHandoverSummary {
  extraTotal: string;
  extraPaid: string;
  extraUnpaid: string;
}

export async function loadInvoiceExtraHandoverSummaries(
  invoiceIds: readonly number[],
): Promise<Map<number, InvoiceExtraHandoverSummary>> {
  const result = new Map<number, InvoiceExtraHandoverSummary>();
  const cleanIds = Array.from(
    new Set(invoiceIds.filter((id) => Number.isSafeInteger(id) && id > 0)),
  );
  if (cleanIds.length === 0) return result;
  const db = getDb();
  if (!db) return result;

  const chargeRows = await db
    .select({
      invoiceId: fulfillmentCharges.invoiceId,
      amount: fulfillmentCharges.amount,
      paidAmount: fulfillmentCharges.paidAmount,
      refundedAmount: fulfillmentCharges.refundedAmount,
    })
    .from(fulfillmentCharges)
    .where(
      and(
        inArray(fulfillmentCharges.invoiceId, cleanIds),
        inArray(fulfillmentCharges.status, ["APPROVED", "COMPLETED"]),
      ),
    );

  const acc = new Map<
    number,
    {
      total: ReturnType<typeof money>;
      paid: ReturnType<typeof money>;
      unpaid: ReturnType<typeof money>;
    }
  >();
  for (const row of chargeRows) {
    const invId = row.invoiceId != null ? Number(row.invoiceId) : 0;
    if (!Number.isSafeInteger(invId) || invId <= 0) continue;
    const amtD = money(row.amount ?? "0");
    if (!amtD.gt(0)) continue;
    const refundedD = money(row.refundedAmount ?? "0");
    const paidRawD = money(row.paidAmount ?? "0");
    const netTotalD = amtD.minus(refundedD);
    const netPaidD = (amtD.lt(paidRawD) ? amtD : paidRawD).minus(refundedD);
    const unpaidD = amtD.minus(paidRawD);
    const cur = acc.get(invId) ?? {
      total: money(0),
      paid: money(0),
      unpaid: money(0),
    };
    if (netTotalD.gt(0)) cur.total = cur.total.plus(netTotalD);
    if (netPaidD.gt(0)) cur.paid = cur.paid.plus(netPaidD);
    if (unpaidD.gt(0)) cur.unpaid = cur.unpaid.plus(unpaidD);
    acc.set(invId, cur);
  }
  for (const [invId, sums] of Array.from(acc.entries())) {
    result.set(invId, {
      extraTotal: round2(sums.total).toFixed(2),
      extraPaid: round2(sums.paid).toFixed(2),
      extraUnpaid: round2(sums.unpaid).toFixed(2),
    });
  }
  return result;
}

export async function loadWorkOrderLinkedChargesBeforeInvoice(
  workOrderIds: readonly number[],
): Promise<
  Map<
    number,
    InvoiceExtraHandoverSummary & {
      chargeIds: number[];
      extraCharges: InvoiceExtraChargesSummary | null;
    }
  >
> {
  const result = new Map<
    number,
    InvoiceExtraHandoverSummary & {
      chargeIds: number[];
      extraCharges: InvoiceExtraChargesSummary | null;
    }
  >();
  const cleanWoIds = Array.from(
    new Set(workOrderIds.filter((id) => Number.isSafeInteger(id) && id > 0)),
  );
  if (cleanWoIds.length === 0) return result;
  const db = getDb();
  if (!db) return result;

  const eventRows = await db
    .select({
      workOrderId: workOrderEvents.workOrderId,
      payload: workOrderEvents.payload,
    })
    .from(workOrderEvents)
    .where(
      and(
        inArray(workOrderEvents.workOrderId, cleanWoIds),
        eq(workOrderEvents.eventType, "CHECKOUT_CHARGES_LINKED"),
      ),
    );
  if (eventRows.length === 0) return result;

  const chargeIdsByWo = new Map<number, number[]>();
  const allChargeIds: number[] = [];
  for (const ev of eventRows) {
    let payload: unknown = ev.payload;
    if (typeof payload === "string") {
      try {
        payload = JSON.parse(payload);
      } catch {
        payload = null;
      }
    }
    const rawIds =
      payload && typeof payload === "object" && Array.isArray((payload as { chargeIds?: unknown }).chargeIds)
        ? (payload as { chargeIds: unknown[] }).chargeIds
        : [];
    const parsedIds = rawIds
      .map((id) => Number(id))
      .filter((id) => Number.isSafeInteger(id) && id > 0);
    if (parsedIds.length === 0) continue;
    const woId = Number(ev.workOrderId);
    const existing = chargeIdsByWo.get(woId) ?? [];
    for (const cid of parsedIds) {
      if (!existing.includes(cid)) existing.push(cid);
      if (!allChargeIds.includes(cid)) allChargeIds.push(cid);
    }
    chargeIdsByWo.set(woId, existing);
  }
  if (allChargeIds.length === 0) return result;

  const chargeRows = await db
    .select({
      id: fulfillmentCharges.id,
      invoiceId: fulfillmentCharges.invoiceId,
      description: fulfillmentCharges.description,
      amount: fulfillmentCharges.amount,
      paidAmount: fulfillmentCharges.paidAmount,
      refundedAmount: fulfillmentCharges.refundedAmount,
      status: fulfillmentCharges.status,
    })
    .from(fulfillmentCharges)
    .where(
      and(
        inArray(fulfillmentCharges.id, allChargeIds),
        inArray(fulfillmentCharges.status, ["APPROVED", "COMPLETED"]),
      ),
    );
  const chargeById = new Map(chargeRows.map((c) => [Number(c.id), c]));

  for (const [woId, cids] of Array.from(chargeIdsByWo.entries())) {
    let total = money(0);
    let refunded = money(0);
    let paid = money(0);
    let unpaid = money(0);
    const validIds: number[] = [];
    const lines: Array<{ description: string; amount: string }> = [];
    for (const cid of cids) {
      const ch = chargeById.get(cid);
      if (!ch || ch.invoiceId != null) continue;
      const amtD = money(ch.amount ?? "0");
      if (!amtD.gt(0)) continue;
      const refD = money(ch.refundedAmount ?? "0");
      const paidRawD = money(ch.paidAmount ?? "0");
      const netTotalD = amtD.minus(refD);
      const netPaidD = (amtD.lt(paidRawD) ? amtD : paidRawD).minus(refD);
      const unpaidD = amtD.minus(paidRawD);
      if (netTotalD.gt(0)) total = total.plus(netTotalD);
      if (refD.gt(0)) refunded = refunded.plus(refD);
      if (netPaidD.gt(0)) paid = paid.plus(netPaidD);
      if (unpaidD.gt(0)) unpaid = unpaid.plus(unpaidD);
      validIds.push(cid);
      lines.push({
        description: ch.description?.trim() || `أجر إضافي #${cid}`,
        amount: round2(amtD).toFixed(2),
      });
    }
    if (validIds.length === 0 || !total.gt(0)) continue;
    const extraTotal = round2(total).toFixed(2);
    const extraPaid = round2(paid.gt(0) ? paid : money(0)).toFixed(2);
    const extraUnpaid = round2(unpaid.gt(0) ? unpaid : money(0)).toFixed(2);
    result.set(woId, {
      chargeIds: validIds,
      extraTotal,
      extraPaid,
      extraUnpaid,
      extraCharges: {
        total: extraTotal,
        ...(refunded.gt(0) ? { refundedTotal: round2(refunded).toFixed(2) } : {}),
        paidAmount: extraPaid,
        unpaidAmount: extraUnpaid,
        lines,
        payments: [],
      },
    });
  }
  return result;
}

/**
 * يستنتج الإجمالي الفعّال والمبلغ المسدَّد فعلياً لأمر شغل عند التسليم المباشر:
 * إذا كان لأمر الشغل فاتورة قائمة غير ميتة (مُنشأة عند إسناد سابق أُلغي أو أُرجع الطرد منه)،
 * تكون أرصدة الفاتورة الحالية (الإجمالي ناقص المرتجع، والمدفوع الفعلي) هي مصدر الحقيقة المحاسبي
 * حتى لا يفشل التسليم بسبب تحصيل لاحق جرى على الفاتورة خارج حقل workOrders.deposit.
 */
export function resolveWorkOrderHandoverFinancials(
  wo: {
    salePrice: string;
    deposit: string | null;
    invoiceId?: number | null;
  },
  linkedInvoice?: {
    status: string | null;
    total: string | null;
    returnedTotal?: string | null;
    paidAmount?: string | null;
  } | null,
  extraSummary?: Pick<InvoiceExtraHandoverSummary, "extraTotal" | "extraPaid"> | null,
): { salePrice: string; deposit: string | null } {
  const extraTotal = extraSummary ? round2(money(extraSummary.extraTotal ?? "0")) : money(0);
  const extraPaid = extraSummary ? round2(money(extraSummary.extraPaid ?? "0")) : money(0);
  if (
    wo.invoiceId != null &&
    linkedInvoice != null &&
    linkedInvoice.status != null &&
    !isDeadInvoiceStatus(linkedInvoice.status)
  ) {
    const netTotal = round2(
      money(linkedInvoice.total ?? wo.salePrice).minus(
        money(linkedInvoice.returnedTotal ?? "0"),
      ),
    );
    const effectiveTotal = (netTotal.gt(0) ? netTotal : money(0)).plus(extraTotal);
    const effectivePaid = round2(money(linkedInvoice.paidAmount ?? "0")).plus(extraPaid);
    return {
      salePrice: effectiveTotal.toFixed(2),
      deposit: effectivePaid.toFixed(2),
    };
  }
  if (extraSummary) {
    const baseTotal = round2(money(wo.salePrice ?? "0"));
    const basePaid = round2(money(wo.deposit ?? "0"));
    return {
      salePrice: baseTotal.plus(extraTotal).toFixed(2),
      deposit: basePaid.plus(extraPaid).toFixed(2),
    };
  }
  return {
    salePrice: String(wo.salePrice),
    deposit: wo.deposit != null ? String(wo.deposit) : null,
  };
}

export interface WorkOrderEffectiveFinancials {
  effectiveSalePrice: string;
  effectiveDeposit: string | null;
  invoiceStatus?: string | null;
  invoiceTotal?: string | null;
  invoiceReturnedTotal?: string | null;
  invoicePaidAmount?: string | null;
  extraTotal?: string;
  extraPaid?: string;
  extraUnpaid?: string;
}

/**
 * يرفق بكل صفّ من صفوف قائمة أوامر الشغل الإجمالي الفعّال والمبلغ المسدَّد فعلياً
 * باعتماد أرصدة الفاتورة القائمة المرتبطة (إن وُجدت ولم تكن ميتة) باستعلام دفعي واحد بلا N+1،
 * ليتطابق فحص الأهلية والعرض في طابور الاستقبال وجرد الرفّ مع حارس الخدمة الخادمية.
 */
export async function loadWorkOrderListEffectiveFinancials(
  rows: ReadonlyArray<{
    id: number;
    salePrice: string;
    deposit: string | null;
    invoiceId?: number | null;
  }>,
): Promise<Map<number, WorkOrderEffectiveFinancials>> {
  const result = new Map<number, WorkOrderEffectiveFinancials>();
  if (rows.length === 0) return result;

  const invoiceIds = Array.from(
    new Set(
      rows
        .map((r) => (r.invoiceId != null ? Number(r.invoiceId) : 0))
        .filter((id) => Number.isSafeInteger(id) && id > 0),
    ),
  );

  const invoiceById = new Map<
    number,
    {
      status: string | null;
      total: string | null;
      returnedTotal: string | null;
      paidAmount: string | null;
    }
  >();

  if (invoiceIds.length > 0) {
    const db = getDb();
    if (db) {
      const invRows = await db
        .select({
          id: invoices.id,
          status: invoices.status,
          total: invoices.total,
          returnedTotal: invoices.returnedTotal,
          paidAmount: invoices.paidAmount,
        })
        .from(invoices)
        .where(inArray(invoices.id, invoiceIds));
      for (const inv of invRows) {
        invoiceById.set(Number(inv.id), inv);
      }
    }
  }

  const extraSummaryByInvoiceId = invoiceIds.length > 0
    ? await loadInvoiceExtraHandoverSummaries(invoiceIds)
    : new Map<number, InvoiceExtraHandoverSummary>();
  const preInvoiceWoIds = rows
    .filter((r) => r.invoiceId == null)
    .map((r) => Number(r.id));
  const woPreInvoiceExtraById = preInvoiceWoIds.length > 0
    ? await loadWorkOrderLinkedChargesBeforeInvoice(preInvoiceWoIds)
    : new Map();

  for (const r of rows) {
    const inv =
      r.invoiceId != null ? (invoiceById.get(Number(r.invoiceId)) ?? null) : null;
    const isLiveInv = inv?.status != null && !isDeadInvoiceStatus(inv.status);
    const extraSummary =
      isLiveInv && r.invoiceId != null
        ? (extraSummaryByInvoiceId.get(Number(r.invoiceId)) ?? null)
        : r.invoiceId == null
          ? (woPreInvoiceExtraById.get(Number(r.id)) ?? null)
          : null;
    const resolved = resolveWorkOrderHandoverFinancials(
      {
        salePrice: String(r.salePrice),
        deposit: r.deposit != null ? String(r.deposit) : null,
        invoiceId: r.invoiceId ?? null,
      },
      inv,
      extraSummary,
    );
    result.set(Number(r.id), {
      effectiveSalePrice: resolved.salePrice,
      effectiveDeposit: resolved.deposit,
      invoiceStatus: inv?.status ?? null,
      invoiceTotal: inv?.total ?? null,
      invoiceReturnedTotal: inv?.returnedTotal ?? null,
      invoicePaidAmount: inv?.paidAmount ?? null,
      ...(extraSummary
        ? {
            extraTotal: extraSummary.extraTotal,
            extraPaid: extraSummary.extraPaid,
            extraUnpaid: extraSummary.extraUnpaid,
          }
        : {}),
    });
  }

  return result;
}

/**
 * يستبعد أوامر الشغل بحالة READY التي أُسندت فعلياً لإرسالية توصيل نشطة
 * (حيث لم تُلغَ الإرسالية ولم ترجع إلى المحل)، بحيث يختفي الطلب من لوحة الكانبان
 * لجميع الأدوار فور إسناده للتوصيل ويعود تلقائياً إن أُلغي الإسناد أو أُرجع لـ READY.
 */
export function excludeDispatchedReadySql(): SQL {
  return sql`NOT (${workOrders.status} = 'READY' AND (
    EXISTS (
      SELECT 1 FROM deliveryConsignments dc_wo
      WHERE dc_wo.workOrderId = ${workOrders.id}
        AND dc_wo.consignmentStatus NOT IN ('CANCELLED', 'RETURNED')
    )
    OR (
      ${workOrders.invoiceId} IS NOT NULL
      AND EXISTS (
        SELECT 1 FROM deliveryConsignments dc_inv
        WHERE dc_inv.invoiceId = ${workOrders.invoiceId}
          AND dc_inv.consignmentStatus NOT IN ('CANCELLED', 'RETURNED')
      )
    )
  ))`;
}

/**
 * شرط ربط أحدث إرسالية نشطة بأمر الشغل مع استبعاد CANCELLED وRETURNED معاً،
 * لمنع تكرار صفّ أمر الشغل (fan-out) عند وجود إرسالية مرتجعة قديمة وإرسالية نشطة جديدة.
 */
export function activeWorkOrderConsignmentJoinCondition(): SQL {
  return and(
    eq(deliveryConsignments.workOrderId, workOrders.id),
    notInArray(deliveryConsignments.status, ["CANCELLED", "RETURNED"]),
    sql`${deliveryConsignments.id} = (
      SELECT MAX(dc_latest.id)
      FROM deliveryConsignments dc_latest
      WHERE dc_latest.workOrderId = ${workOrders.id}
        AND dc_latest.consignmentStatus NOT IN ('CANCELLED', 'RETURNED')
    )`,
  )!;
}

export { extractUnifiedReceiptBaseCode };

/**
 * يجلب جميع أوامر الشغل الشقيقة التابعة لنفس الوصل الموحّد ضمن الفرع المسموح،
 * باستثناء الملغاة وباستثناء المُسنَدة لإرسالية توصيل نشطة، مرتّبة تصاعدياً بمعرّف الأمر.
 */
export async function resolveWorkOrderSiblingsSummary(wo: {
  id: number;
  branchId: number;
  draftId: number | null;
  invoiceId: number | null;
  orderNumber: string;
}): Promise<{
  draftId: number;
  draftNumber: string | null;
  total: number;
  ready: number;
  items: Array<{ id: number; orderNumber: string; title: string; status: typeof workOrders.$inferSelect["status"] }>;
} | null> {
  const db = getDb();
  if (!db) return null;
  if (wo.draftId != null) {
    const rows = await db
      .select({
        id: workOrders.id,
        orderNumber: workOrders.orderNumber,
        title: workOrders.title,
        status: workOrders.status,
      })
      .from(workOrders)
      .where(eq(workOrders.draftId, Number(wo.draftId)))
      .orderBy(asc(workOrders.id));
    return null; // handled by caller when draftId != null to include receptionDrafts.draftNumber
  }
  const baseCode = extractUnifiedReceiptBaseCode(wo.orderNumber);
  const orMatch = [
    ...(wo.invoiceId != null ? [eq(workOrders.invoiceId, Number(wo.invoiceId))] : []),
    ...(baseCode ? [eq(workOrders.orderNumber, baseCode), like(workOrders.orderNumber, `${baseCode}-%`)] : []),
  ];
  if (orMatch.length === 0) return null;
  const rows = await db
    .select({
      id: workOrders.id,
      orderNumber: workOrders.orderNumber,
      title: workOrders.title,
      status: workOrders.status,
    })
    .from(workOrders)
    .where(
      and(
        eq(workOrders.branchId, Number(wo.branchId)),
        ne(workOrders.status, "CANCELLED"),
        or(...orMatch),
      ),
    )
    .orderBy(asc(workOrders.id));
  if (rows.length <= 1) return null;
  return {
    draftId: 0,
    draftNumber: baseCode ?? (wo.invoiceId != null ? `INV#${wo.invoiceId}` : wo.orderNumber),
    total: rows.length,
    ready: rows.filter((r) => r.status === "READY" || r.status === "DELIVERED").length,
    items: rows,
  };
}

export async function findSiblingWorkOrdersByBaseCode(
  code: string,
  branchFilter: number | null,
): Promise<SiblingWorkOrderItem[]> {
  const trimmed = String(code ?? "").trim();
  if (!trimmed) return [];
  const lookup = prepareDeliveryBarcodeLookup(trimmed);
  if (!namespaceAllowsTarget(lookup.namespace, "WORK_ORDER")) return [];
  const baseCode = extractUnifiedReceiptBaseCode(trimmed);
  if (!baseCode) return [];

  const db = getDb();
  if (!db) return [];

  const rows = await db
    .select({
      id: workOrders.id,
      orderNumber: workOrders.orderNumber,
      title: workOrders.title,
      status: workOrders.status,
      salePrice: workOrders.salePrice,
      deposit: workOrders.deposit,
      invoiceId: workOrders.invoiceId,
      invoiceCustomerId: invoices.customerId,
      invoiceStatus: invoices.status,
      invoiceTotal: invoices.total,
      invoiceReturnedTotal: invoices.returnedTotal,
      invoicePaidAmount: invoices.paidAmount,
      hasDelivery: workOrders.hasDelivery,
      customerId: workOrders.customerId,
      customerName: sql<string | null>`COALESCE(NULLIF(${customers.name}, ''), NULLIF(${workOrders.contactName}, ''))`,
      customerPhone: sql<string | null>`COALESCE(NULLIF(${workOrders.deliveryPhone}, ''), NULLIF(${workOrders.contactPhone}, ''), NULLIF(${customers.whatsapp}, ''), NULLIF(${customers.phone}, ''))`,
    })
    .from(workOrders)
    .leftJoin(customers, eq(workOrders.customerId, customers.id))
    .leftJoin(invoices, eq(workOrders.invoiceId, invoices.id))
    .where(
      and(
        or(
          eq(workOrders.orderNumber, baseCode),
          like(workOrders.orderNumber, `${baseCode}-%`),
        ),
        branchFilter != null ? eq(workOrders.branchId, branchFilter) : sql`1=1`,
        ne(workOrders.status, "CANCELLED"),
        sql`NOT EXISTS (
          SELECT 1 FROM deliveryConsignments dc_wo
          WHERE dc_wo.workOrderId = ${workOrders.id}
            AND dc_wo.consignmentStatus NOT IN ('CANCELLED', 'RETURNED')
        )`,
        sql`(${workOrders.invoiceId} IS NULL OR NOT EXISTS (
          SELECT 1 FROM deliveryConsignments dc_inv
          WHERE dc_inv.invoiceId = ${workOrders.invoiceId}
            AND dc_inv.consignmentStatus NOT IN ('CANCELLED', 'RETURNED')
        ))`,
      ),
    )
    .orderBy(asc(workOrders.id));

  const siblingExtraByInvoiceId = await loadInvoiceExtraHandoverSummaries(
    rows.map((r) => (r.invoiceId != null ? Number(r.invoiceId) : 0)),
  );
  const siblingPreInvoiceExtraByWoId = await loadWorkOrderLinkedChargesBeforeInvoice(
    rows.filter((r) => r.invoiceId == null).map((r) => Number(r.id)),
  );

  return rows.map((r) => {
    const extraSummary =
      r.invoiceId != null && r.invoiceStatus != null && !isDeadInvoiceStatus(r.invoiceStatus)
        ? (siblingExtraByInvoiceId.get(Number(r.invoiceId)) ?? null)
        : r.invoiceId == null
          ? (siblingPreInvoiceExtraByWoId.get(Number(r.id)) ?? null)
          : null;
    const financials = resolveWorkOrderHandoverFinancials(
      {
        salePrice: String(r.salePrice),
        deposit: r.deposit != null ? String(r.deposit) : null,
        invoiceId: r.invoiceId != null ? Number(r.invoiceId) : null,
      },
      r.invoiceStatus != null
        ? {
            status: r.invoiceStatus,
            total: r.invoiceTotal,
            returnedTotal: r.invoiceReturnedTotal,
            paidAmount: r.invoicePaidAmount,
          }
        : null,
      extraSummary,
    );
    const siblingBooked =
      r.invoiceId != null &&
      r.invoiceCustomerId != null &&
      r.invoiceStatus != null &&
      !isDeadInvoiceStatus(r.invoiceStatus)
        ? round2(
            money(r.invoiceTotal ?? "0")
              .minus(money(r.invoiceReturnedTotal ?? "0"))
              .minus(money(r.invoicePaidAmount ?? "0")),
          )
        : money(0);
    return {
      id: Number(r.id),
      orderNumber: r.orderNumber,
      title: r.title,
      status: r.status,
      salePrice: financials.salePrice,
      deposit: financials.deposit,
      hasDelivery: Boolean(r.hasDelivery),
      customerId: r.customerId != null ? Number(r.customerId) : null,
      alreadyBookedAmount: siblingBooked.gt(0) ? siblingBooked.toFixed(2) : "0.00",
      customerName: r.customerName ?? null,
      customerPhone: r.customerPhone ?? null,
    };
  });
}

/**
 * عند مسح باركود وصل موحّد متعدّد البنود (مثل "103757") لا يطابق أمراً مفرداً باسمه الدقيق،
 * يختار أوّل أمر شقيق جاهز للاستلام المباشر (أو أوّل شقيق متاح) هدفاً افتراضياً.
 */
export function pickSiblingFallbackTarget(
  siblingWorkOrders: readonly SiblingWorkOrderItem[],
): { kind: "WORK_ORDER"; id: number } | null {
  if (siblingWorkOrders.length === 0) return null;
  const chosen =
    siblingWorkOrders.find((item) => item.status === "READY" && !item.hasDelivery) ??
    siblingWorkOrders[0]!;
  return { kind: "WORK_ORDER", id: chosen.id };
}

/**
 * رتبة مطابقة أشقاء الوصل الموحّد (`103757` ⇐ `103757-1`, `103757-2`):
 * أدنى من التطابق الصريح لرقم المستند (100 / 80)، وأعلى من المرجع الخارجي (50..25)
 * ومن معرّف قاعدة البيانات الرقمي الموروث (10..5) حتى لا يفتح المسح فاتورة أو طلباً لا صلة له.
 */
export const UNIFIED_RECEIPT_SIBLING_MATCH_RANK = 60;

export function resolveHandoverBarcodeTarget(
  code: string,
  namespace: DeliveryBarcodeNamespace,
  collapsedCandidates: readonly DeliveryBarcodeTarget[],
  siblingWorkOrders: readonly SiblingWorkOrderItem[],
): DeliveryBarcodeTarget | null {
  const candidates: DeliveryBarcodeTarget[] = [...collapsedCandidates];
  if (namespaceAllowsTarget(namespace, "WORK_ORDER")) {
    const siblingTarget = pickSiblingFallbackTarget(siblingWorkOrders);
    if (siblingTarget) {
      candidates.push({
        ...siblingTarget,
        matchRank: UNIFIED_RECEIPT_SIBLING_MATCH_RANK,
      });
    }
  }
  return resolveUniqueDeliveryBarcodeTarget(code, candidates);
}
