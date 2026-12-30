import { consignmentCreditCollectionSql } from "./creditCollectionTerms";
import { consignmentFeeDueSql, createFeeWithholdingPolicy } from "./fees";
import { physicalReturnReceiptExistsSql, partialReturnReceivedSql } from "./workflow/returnReceipt";
import { remittanceCashReceivedSql } from "./remittanceCash";
import { shipmentFeeDeliveryProvenExpr } from "./shipments";
import {
  isWithholdableDeliveryFee,
  planDetachedShipmentFees,
  quoteWithholdableDeliveryFee,
} from "./detachedShipmentFees";
// قراءات الشاشة: الجاهز للإرسال، الإرساليات المفتوحة/كاملة، سجل التوريدات، كشف حساب جهة.
//
// عزل الفرع: الجهة المشتركة مرئية للفروع، لكن سند التوريد ونقد الدرج يخصان فرعاً واحداً حتماً؛
// لذلك قائمة «المفتوح للتوريد» تقبل branchId وتعرض فقط طرود ذلك الفرع. أما السجل الإداري العام
// للجهة فيبقى عابراً للفروع لمن يملك صلاحية رؤيتها، وتبقى كل حركة موسومة بفرعها.
import { effectiveDeliveryLedgerEntrySql } from "./legacyLedger";
import { and, asc, desc, eq, gt, gte, inArray, isNotNull, isNull, lt, ne, notInArray, or, sql, type SQLWrapper } from "drizzle-orm";
import { alias } from "drizzle-orm/mysql-core";
import { DEAD_INVOICE_STATUSES } from "@shared/invoiceStatus";
import { accountingEntries, customers, deliveryConsignments, deliveryEvents, deliveryLedgerEntries, deliveryParties, deliveryRemittanceLines, deliveryRemittances, deliveryShipmentMembers, invoices, onlineOrders, receipts, shifts, users, workOrders } from "../../../drizzle/schema";
import Decimal from "decimal.js";
import { TRPCError } from "@trpc/server";
import { appErrorMessage } from "@shared/errors";
import { getDb } from "../../db";
import { withTx } from "../tx";
import { loadInvoiceDeliveryFeeHeldTx } from "./dispatchInvoice";
import { money, round2 } from "../money";
import { openBalanceExpr } from "@shared/predicates/openBalance";
import { computePartyExposure,
  PARCEL_IN_TRANSIT_STATUSES,
} from "@shared/partyExposure";
import { deliveryCashSource } from "./cashSource";
import { loadScopedPartyExposureInputsTx } from "./scopedExposure";
import { loadConsignmentExtraChargesSummaryMap } from "../fulfillment/chargeDelivery";
import { getDeliveryFinancialSummary } from "./lifecycle";
import { consignmentOpenCodDueSql, consignmentShortfallAssignedSql } from "./openParcelPredicates";
import { deliverySearchSql } from "./readSearch";
import { deliveryReportDates } from "./reportDates";
import { currentOnlineOrderStatus, latestOnlineOrderConsignmentId } from "../storeAdmin/onlineOrderTracking";
import {
  matchesDeliverySearch,
} from "@shared/deliverySearch";

/**
 * ⭐ Tier-2 #1 (٢٥/٨): ترقيمُ الصفحات لقوائم التوصيل — كانت الدوال أدناه تُحمّل الصفوف كلّها
 * بلا حدٍّ ⇒ عند ~١٠ آلاف صفٍّ يتجمّد الرأس (Dashboard/شاشة الجهة). الآن كلّ قائمةٍ تُعيد
 * `{ rows, hasMore, nextCursor }` بحدٍّ افتراضيّ ٢٠٠، مع مؤشرِ id لصفحاتٍ لاحقة.
 *
 * الاتّجاه: كل الدوال تُرتِّب DESC (الأحدث أوّلاً) ⇒ cursor = id الأصغر في الصفحة السابقة،
 * و`WHERE id < cursor` يجلب ما هو أقدم. عدّ الصفوف الكامل يُتجاوَز لأنّ hasMore يُشتقّ من
 * limit+1 حين يوجد cursor، ومن جلب دفعة واحدة حين لا يوجد.
 */
export interface DeliveryListPage { limit?: number; cursor?: number;
}
export interface DeliveryConsignmentPage extends DeliveryListPage {
  query?: string;
  from?: string;
  to?: string;
  state?:
    | "ALL"
    | "IN_TRANSIT"
    | "DELIVERED_UNCOLLECTED"
    | "COLLECTED_UNREMITTED"
    | "RETURN_PENDING"
    | "CLOSED";
}
export interface DeliveryPagedResult<T> { rows: T[]; hasMore: boolean; nextCursor: number | null }

const DEFAULT_DELIVERY_LIST_LIMIT = 200;
const MAX_DELIVERY_LIST_LIMIT = 500;
const shipmentReferencesSql = sql<string>`(SELECT GROUP_CONCAT(CONCAT_WS(' ', si.invoiceNumber, si.id, leader.consignmentNumber, leader.externalTrackingRef) SEPARATOR ' ')
  FROM deliveryShipmentMembers sm JOIN deliveryConsignments member ON member.id = sm.consignmentId
  LEFT JOIN invoices si ON si.id = member.invoiceId JOIN deliveryConsignments leader ON leader.id = sm.leaderConsignmentId
  WHERE sm.leaderConsignmentId = (SELECT own.leaderConsignmentId FROM deliveryShipmentMembers own WHERE own.consignmentId = ${deliveryConsignments.id}))`;

/** Batch enrichment keeps financial rows distinct while identifying their physical shipment. */
async function withShipmentSummaries<T extends { id: number }>(rows: T[]) {
  const db = getDb();
  const membership = db && rows.length ? await db.select().from(deliveryShipmentMembers)
    .where(inArray(deliveryShipmentMembers.consignmentId, rows.map((row) => row.id))) : [];
  const leaderIds = Array.from(new Set(membership.map((row) => Number(row.leaderConsignmentId))));
  const leaders = db && leaderIds.length ? await db.select({ id: deliveryConsignments.id, number: deliveryConsignments.consignmentNumber, tracking: deliveryConsignments.externalTrackingRef })
    .from(deliveryConsignments).where(inArray(deliveryConsignments.id, leaderIds)) : [];
  const memberRows = db && leaderIds.length ? await db.select({
    id: deliveryConsignments.id,
    invoiceId: deliveryConsignments.invoiceId,
    fulfillmentRequestId: deliveryConsignments.fulfillmentRequestId,
    returnDeclaredAt: deliveryConsignments.returnDeclaredAt,
    leaderId: deliveryShipmentMembers.leaderConsignmentId,
    status: deliveryConsignments.status,
    parcelStatus: deliveryConsignments.parcelStatus,
    openDue: consignmentOpenCodDueSql,
  }).from(deliveryShipmentMembers)
    .innerJoin(deliveryConsignments, eq(deliveryConsignments.id, deliveryShipmentMembers.consignmentId))
    .where(inArray(deliveryShipmentMembers.leaderConsignmentId, leaderIds)) : [];
  const memberExtras =
    db && memberRows.length
      ? await loadConsignmentExtraChargesSummaryMap(db, memberRows)
      : new Map();
  const byId = new Map(membership.map((member) => [Number(member.consignmentId), Number(member.leaderConsignmentId)]));
  const summaries = new Map(leaders.map((leader) => {
    const lid = Number(leader.id);
    const groupRows = memberRows.filter((row) => Number(row.leaderId) === lid);
    const collectibleDue = round2(groupRows.reduce((sum, row) => {
      if (["CANCELLED", "RETURNED", "WRITTEN_OFF"].includes(row.status) || ["CANCELLED", "RETURNED"].includes(row.parcelStatus)) {
        return sum;
      }
      const unattached = memberExtras.get(Number(row.id))?.unattachedExtraUnpaid ?? money(0);
      return sum.plus(money(row.openDue ?? "0")).plus(unattached);
    }, money(0))).toFixed(2);
    return [lid, { ...leader, count: Math.max(1, groupRows.length), collectibleDue }] as const;
  }));
  return rows.map((row) => {
    const summary = summaries.get(byId.get(row.id) ?? 0);
    return { ...row, shipmentLeaderConsignmentId: summary?.id ?? null, shipmentInvoiceCount: summary?.count ?? 1,
      shipmentNumber: summary?.number ?? null, shipmentTrackingRef: summary?.tracking ?? null,
      shipmentCollectibleDue: summary?.collectibleDue ?? null };
  });
}

function resolvePageLimit(limit?: number): number {
  const eff = limit ?? DEFAULT_DELIVERY_LIST_LIMIT;
  return Math.max(1, Math.min(MAX_DELIVERY_LIST_LIMIT, eff));
}

function buildPageResult<T extends { id: number | string }>(
  rows: T[],
  effLimit: number,
): DeliveryPagedResult<T> {
  const hasMore = rows.length > effLimit;
  const page = hasMore ? rows.slice(0, effLimit) : rows;
  const nextCursor = hasMore ? Number(page[page.length - 1]!.id) : null;
  return { rows: page, hasMore, nextCursor };
}

/**
 * هل للجهة بوّابة؟ عضويةٌ نشطة في deliveryPartyMembers أو ربطُ الحساب القديم
 * (deliveryParties.userId). القرار الذي يبنيه: مَن صاحبُ **الفعل التالي** للطرد — الجهةُ عبر
 * بوّابتها أم الموظّفُ عبر كشف الشركة (قلبُ قاموس `deriveConsignmentView` المشترك؛ الخلطُ
 * بينهما هو الذي ترك ٧٩ طرداً «مُسنَداً» جامداً بلا صاحبِ فعلٍ واضح). مرتبطٌ بعمود
 * partyId على الإرسالية فيصلح لكل استعلامٍ جذرُه deliveryConsignments.
 */
const partyHasPortalSql = sql<number>`(
  EXISTS (
    SELECT 1 FROM deliveryPartyMembers dpm
    WHERE dpm.partyId = ${deliveryConsignments.partyId} AND dpm.isActive = 1
  )
  OR EXISTS (
    SELECT 1 FROM deliveryParties dpp
    WHERE dpp.id = ${deliveryConsignments.partyId} AND dpp.userId IS NOT NULL
  )
)`;

const woByInv = alias(workOrders, "wo_by_inv");
const woByInvJoinCondition = and(
  isNull(deliveryConsignments.workOrderId),
  isNotNull(deliveryConsignments.invoiceId),
  eq(woByInv.invoiceId, deliveryConsignments.invoiceId),
  sql`${woByInv.id} = (
    SELECT MIN(wo_inv_u.id)
    FROM workOrders wo_inv_u
    WHERE wo_inv_u.invoiceId = ${deliveryConsignments.invoiceId}
      AND wo_inv_u.workOrderStatus <> 'CANCELLED'
  )`,
)!;

/**
 * عدّ الأوامر الجاهزة للإرسال (لشارة القائمة الجانبية) — استعلامٌ خفيف بلا صفوف كاملة.
 * Codex P2 على Slice J (٢٩/٨): `readyForDispatch.length` كان يجرّ العنوان والهاتف واسم العميل
 * لكلّ إرسالية لتقرأ `length` فقط ⇒ تحميلٌ غير مبرَّر. `SELECT COUNT(*)` مكانه الطبيعيّ هنا.
 */
export async function countReadyForDispatch(branchId: number | null): Promise<number> {
  const db = getDb();
  if (!db) return 0;
  const woConds = [
    eq(workOrders.status, "READY"),
    eq(workOrders.hasDelivery, true),
    sql`NOT EXISTS (
      SELECT 1 FROM deliveryConsignments dc
      WHERE dc.workOrderId = ${workOrders.id}
        AND dc.consignmentStatus NOT IN ('CANCELLED', 'RETURNED')
    )`,
    sql`(
      ${workOrders.invoiceId} IS NULL
      OR NOT EXISTS (
        SELECT 1 FROM deliveryConsignments dc_inv
        WHERE dc_inv.invoiceId = ${workOrders.invoiceId}
          AND dc_inv.consignmentStatus NOT IN ('CANCELLED', 'RETURNED')
      )
    )`,
  ];
  if (branchId != null) woConds.push(eq(workOrders.branchId, branchId));
  const woCount = (await db
    .select({ c: sql<number>`COUNT(*)` })
    .from(workOrders)
    .leftJoin(invoices, eq(workOrders.invoiceId, invoices.id))
    .where(and(...woConds, or(
      isNull(workOrders.invoiceId),
      and(isNotNull(invoices.id), notInArray(invoices.status, [...DEAD_INVOICE_STATUSES])),
    )))
  )[0];

  const onlineConds = [
    inArray(onlineOrders.status, ["CONFIRMED", "PROCESSING"]),
    isNull(onlineOrders.deliveryPartyId),
    sql`NOT EXISTS (
      SELECT 1 FROM deliveryConsignments dc
      WHERE dc.sourceId = ${onlineOrders.id}
        AND dc.sourceType = 'ONLINE_ORDER'
        AND dc.consignmentStatus NOT IN ('CANCELLED', 'RETURNED')
    )`,
  ];
  if (branchId != null) onlineConds.push(eq(onlineOrders.branchId, branchId));
  const onlineCount = (await db
    .select({ c: sql<number>`COUNT(*)` })
    .from(onlineOrders)
    .leftJoin(invoices, eq(onlineOrders.invoiceId, invoices.id))
    .where(and(...onlineConds, or(
      isNull(onlineOrders.invoiceId),
      and(isNotNull(invoices.id), notInArray(invoices.status, [...DEAD_INVOICE_STATUSES])),
    )))
  )[0];

  const invConds = [
    eq(invoices.hasDelivery, true),
    notInArray(invoices.status, [...DEAD_INVOICE_STATUSES]),
    ne(invoices.sourceType, "ONLINE"),
    sql`NOT EXISTS (
      SELECT 1 FROM deliveryConsignments dc
      WHERE dc.invoiceId = ${invoices.id}
        AND dc.consignmentStatus NOT IN ('CANCELLED', 'RETURNED')
    )`,
    sql`NOT EXISTS (
      SELECT 1 FROM workOrders wo
      WHERE wo.invoiceId = ${invoices.id}
        AND wo.workOrderStatus = 'READY'
    )`,
  ];
  if (branchId != null) invConds.push(eq(invoices.branchId, branchId));
  const invCount = (await db
    .select({ c: sql<number>`COUNT(*)` })
    .from(invoices)
    .where(and(...invConds))
  )[0];

  return Number(woCount?.c ?? 0) + Number(onlineCount?.c ?? 0) + Number(invCount?.c ?? 0);
}

/** أوامر الشغل وطلبات المتجر الجاهزة القابلة للإرسال عبر مندوب — تبويب «جاهز للإرسال». */
export async function listReadyForDispatch(branchId: number | null) {
  const db = getDb();
  if (!db) return [];
  const woConds = [
    eq(workOrders.status, "READY"),
    eq(workOrders.hasDelivery, true),
    sql`NOT EXISTS (
      SELECT 1 FROM deliveryConsignments dc
      WHERE dc.workOrderId = ${workOrders.id}
        AND dc.consignmentStatus NOT IN ('CANCELLED', 'RETURNED')
    )`,
    sql`(
      ${workOrders.invoiceId} IS NULL
      OR NOT EXISTS (
        SELECT 1 FROM deliveryConsignments dc_inv
        WHERE dc_inv.invoiceId = ${workOrders.invoiceId}
          AND dc_inv.consignmentStatus NOT IN ('CANCELLED', 'RETURNED')
      )
    )`,
  ];
  if (branchId != null) woConds.push(eq(workOrders.branchId, branchId));

  const woRows = await db
    .select({
      id: workOrders.id,
      orderNumber: workOrders.orderNumber,
      title: workOrders.title,
      quantity: workOrders.quantity,
      salePrice: workOrders.salePrice,
      deposit: workOrders.deposit,
      branchId: workOrders.branchId,
      customerId: workOrders.customerId,
      customerName: customers.name,
      customerPhone: sql<string | null>`COALESCE(NULLIF(${customers.whatsapp}, ''), NULLIF(${workOrders.deliveryPhone}, ''), NULLIF(${customers.phone}, ''), NULLIF(${customers.phone2}, ''), NULLIF(${customers.phone3}, ''))`,
      deliveryAddress: workOrders.deliveryAddress,
      deliveryPhone: workOrders.deliveryPhone,
      paymentMode: workOrders.paymentMode,
      hasDelivery: workOrders.hasDelivery,
      dueDate: workOrders.dueDate,
      deliveryFeeCollection: workOrders.deliveryFeeCollection,
      deliveryCost: workOrders.deliveryCost,
      sourceType: sql<"WORK_ORDER" | "ONLINE_ORDER">`'WORK_ORDER'`,
    })
    .from(workOrders)
    .leftJoin(customers, eq(workOrders.customerId, customers.id))
    .leftJoin(invoices, eq(workOrders.invoiceId, invoices.id))
    .where(and(...woConds, or(
      isNull(workOrders.invoiceId),
      and(isNotNull(invoices.id), notInArray(invoices.status, [...DEAD_INVOICE_STATUSES])),
    )))
    .orderBy(desc(workOrders.id));

  const onlineConds = [
    inArray(onlineOrders.status, ["CONFIRMED", "PROCESSING"]),
    isNull(onlineOrders.deliveryPartyId),
    sql`NOT EXISTS (
      SELECT 1 FROM deliveryConsignments dc
      WHERE dc.sourceId = ${onlineOrders.id}
        AND dc.sourceType = 'ONLINE_ORDER'
        AND dc.consignmentStatus NOT IN ('CANCELLED', 'RETURNED')
    )`,
  ];
  if (branchId != null) onlineConds.push(eq(onlineOrders.branchId, branchId));

  const onlineRows = await db
    .select({
      id: onlineOrders.id,
      orderNumber: onlineOrders.orderNumber,
      title: sql<string>`CONCAT('طلب متجر #', ${onlineOrders.orderNumber})`,
      quantity: sql<number>`1`,
      salePrice: sql<string>`GREATEST(COALESCE(${invoices.total} - ${invoices.returnedTotal}, ${onlineOrders.total} - ${onlineOrders.shippingCost}), 0)`,
      deposit: sql<string>`COALESCE(${invoices.paidAmount}, 0.00)`,
      branchId: onlineOrders.branchId,
      customerId: onlineOrders.customerId,
      customerName: customers.name,
      customerPhone: sql<string | null>`COALESCE(NULLIF(${customers.whatsapp}, ''), NULLIF(${customers.phone}, ''), NULLIF(${customers.phone2}, ''), NULLIF(${customers.phone3}, ''))`,
      deliveryAddress: onlineOrders.shippingAddress,
      deliveryPhone: sql<string | null>`COALESCE(NULLIF(${customers.whatsapp}, ''), NULLIF(${customers.phone}, ''))`,
      hasDelivery: sql<boolean>`true`,
      dueDate: sql<Date | null>`NULL`,
      deliveryFeeCollection: sql<"COURIER" | "COUNTER" | "SHOP">`CASE WHEN ${onlineOrders.deliveryFree} = 1 THEN 'SHOP' ELSE 'COURIER' END`,
      deliveryCost: sql<string>`CASE WHEN ${onlineOrders.deliveryFree} = 1 THEN ${onlineOrders.deliveryWaivedAmount} ELSE ${onlineOrders.shippingCost} END`,
      sourceType: sql<"WORK_ORDER" | "ONLINE_ORDER">`'ONLINE_ORDER'`,
    })
    .from(onlineOrders)
    .leftJoin(customers, eq(onlineOrders.customerId, customers.id))
    .leftJoin(invoices, eq(onlineOrders.invoiceId, invoices.id))
    .where(and(...onlineConds, or(
      isNull(onlineOrders.invoiceId),
      and(isNotNull(invoices.id), notInArray(invoices.status, [...DEAD_INVOICE_STATUSES])),
    )))
    .orderBy(desc(onlineOrders.id));

  const invConds = [
    eq(invoices.hasDelivery, true),
    notInArray(invoices.status, [...DEAD_INVOICE_STATUSES]),
    ne(invoices.sourceType, "ONLINE"),
    sql`NOT EXISTS (
      SELECT 1 FROM deliveryConsignments dc
      WHERE dc.invoiceId = ${invoices.id}
        AND dc.consignmentStatus NOT IN ('CANCELLED', 'RETURNED')
    )`,
    sql`NOT EXISTS (
      SELECT 1 FROM workOrders wo
      WHERE wo.invoiceId = ${invoices.id}
        AND wo.workOrderStatus = 'READY'
    )`,
  ];
  if (branchId != null) invConds.push(eq(invoices.branchId, branchId));

  const invRows = await db
    .select({
      id: invoices.id,
      orderNumber: invoices.invoiceNumber,
      title: sql<string>`CONCAT('فاتورة #', ${invoices.invoiceNumber})`,
      quantity: sql<number>`1`,
      salePrice: sql<string>`GREATEST(${invoices.total} - COALESCE(${invoices.returnedTotal}, 0), 0)`,
      deposit: sql<string>`COALESCE(${invoices.paidAmount}, 0.00)`,
      branchId: invoices.branchId,
      customerId: invoices.customerId,
      customerName: sql<string | null>`COALESCE(NULLIF(${customers.name}, ''), NULLIF(${invoices.contactName}, ''))`,
      customerPhone: sql<string | null>`COALESCE(NULLIF(${customers.whatsapp}, ''), NULLIF(${invoices.deliveryPhone}, ''), NULLIF(${invoices.contactPhone}, ''), NULLIF(${customers.phone}, ''), NULLIF(${customers.phone2}, ''), NULLIF(${customers.phone3}, ''))`,
      deliveryAddress: sql<string | null>`COALESCE(NULLIF(${invoices.deliveryAddress}, ''), NULLIF(${customers.address}, ''))`,
      deliveryPhone: invoices.deliveryPhone,
      paymentMode: invoices.paymentMode,
      hasDelivery: invoices.hasDelivery,
      dueDate: sql<Date | null>`NULL`,
      deliveryFeeCollection: invoices.deliveryFeeCollection,
      deliveryCost: invoices.plannedDeliveryFee,
      deliveryGovernorate: invoices.deliveryGovernorate,
      deliveryFree: invoices.deliveryFree,
      deliveryWaivedAmount: invoices.deliveryWaivedAmount,
      heldDeliveryFee: sql<string>`COALESCE((
        SELECT SUM(CASE WHEN r.direction = 'IN' THEN r.amount ELSE -r.amount END)
        FROM receipts r
        WHERE (
          (r.invoiceId = ${invoices.id} AND (r.referenceNumber LIKE 'DLV-FEE-INV-%' OR r.referenceNumber LIKE 'DLV-FEE-WO-%'))
          OR (
            r.workOrderId IS NOT NULL
            AND r.referenceNumber = CONCAT('DLV-FEE-WO-', r.workOrderId)
            AND EXISTS (SELECT 1 FROM workOrders wo_f WHERE wo_f.id = r.workOrderId AND wo_f.invoiceId = ${invoices.id})
          )
        )
          AND r.receiptStatus = 'COMPLETED'
          AND r.receiptApprovalStatus = 'APPROVED'
      ), 0.00)`,
      sourceType: sql<"WORK_ORDER" | "ONLINE_ORDER" | "INVOICE">`'INVOICE'`,
    })
    .from(invoices)
    .leftJoin(customers, eq(invoices.customerId, customers.id))
    .where(and(...invConds))
    .orderBy(desc(invoices.id));

  return [...woRows, ...onlineRows, ...invRows];
}

/** التزامات الجهة القابلة لإجراء موظف: COD مُسلّم للتوريد، طرد غير محصّل للإرجاع، أو أجرة مستحقة للدفع.
 * أهلية كل إجراء مستقلة؛ ظهور الطرد هنا لا يجعله قابلاً للتوريد قبل DELIVERED. */
export async function listOpenConsignments(partyId: number, branchId?: number | null, page: DeliveryListPage = {}) {
  const db = getDb();
  if (!db) return { rows: [], hasMore: false, nextCursor: null };
  const effLimit = resolvePageLimit(page.limit);
  const feeDue = consignmentFeeDueSql();
  const unpaidFee = and(
    or(shipmentFeeDeliveryProvenExpr(), eq(deliveryConsignments.sourceType, "AFTERCARE_EXECUTION")),
    sql`${feeDue} > 0`,
  );
  /**
   * الإرساليات المفتوحة للجهة (سواء كانت شركة توصيل أو مندوباً فردياً):
   * تشمل كافة الطرود المسندة بذمة الجهة التي لم تُغلق بعد (DISPATCHED أو PARTIAL)، وليست ملغاة أو مرتجعة،
   * ومبالغها غير مسواة أو قيد التوصيل (ASSIGNED, ACCEPTED, PICKED_UP, OUT_FOR_DELIVERY, FAILED, DELIVERED).
   * تظهر فور الإسناد بجدول ذمة الجهة مع أو بدون بحث.
   */
  const physicalReturnReceived = physicalReturnReceiptExistsSql();
  const cashInCourierCustody = sql<string>`GREATEST(COALESCE((SELECT SUM(CASE WHEN returned_cash.entryType='COD_COLLECTED' THEN returned_cash.amount WHEN returned_cash.entryType IN ('COD_REMITTED','COD_RETURNED','COD_WRITTEN_OFF') THEN -returned_cash.amount ELSE 0 END) FROM deliveryLedgerEntries returned_cash WHERE returned_cash.consignmentId = ${deliveryConsignments.id} AND ${effectiveDeliveryLedgerEntrySql("returned_cash")}),0),0)`;
  const returnedCustody = and(physicalReturnReceived, sql`${cashInCourierCustody} > 0`, inArray(deliveryConsignments.status, ["DISPATCHED", "PARTIAL"]), inArray(deliveryConsignments.moneyStatus, ["UNSETTLED", "PARTIAL"]));
  const openCandidate = and(
    inArray(deliveryConsignments.status, ["DISPATCHED", "PARTIAL"]),
    sql`${deliveryConsignments.parcelStatus} NOT IN ('CANCELLED','RETURNED')`,
    sql`${deliveryConsignments.moneyStatus} IN ('UNSETTLED','PARTIAL','NOT_APPLICABLE')`,
  );
  // ⚠️ Codex P1 (٢٥/٨): الترتيبُ ASC (الأقدم أوّلاً) للحفاظ على منهج «سدّ الالتزامات المتأخّرة
  // أوّلاً» — الأصل كان `ORDER BY dispatchedAt` ASC. Keyset ASC ⇒ `WHERE id > cursor` + `ORDER BY id ASC`.
  const rows = await db
    .select({
      id: deliveryConsignments.id,
      consignmentNumber: deliveryConsignments.consignmentNumber,
      invoiceId: deliveryConsignments.invoiceId,
      fulfillmentRequestId: deliveryConsignments.fulfillmentRequestId,
      aftercareExecutionId: deliveryConsignments.aftercareExecutionId,
      invoiceNumber: invoices.invoiceNumber,
      orderTotal: sql<string>`GREATEST(${invoices.total} - ${invoices.returnedTotal}, 0)`,
      orderNumber: sql<string | null>`COALESCE(${workOrders.orderNumber}, ${woByInv.orderNumber}, ${onlineOrders.orderNumber})`,
      externalTrackingRef: deliveryConsignments.externalTrackingRef,
      codAmount: deliveryConsignments.codAmount,
      collectedAmount: deliveryConsignments.collectedAmount,
      /** ما سدّده الزبون بالكاونتر بعد ثبوت التسليم (0249) — الشاشة تعرض به المتبقّي الحيّ. */
      counterSettledAmount: deliveryConsignments.counterSettledAmount,
      // Codex #1012 P1 — عجزُ التسليم المُقيَّد على الطرد (Slice DFP1): نقدٌ لم تقبضه الجهة قطّ،
      // فالمتبقّي الحيّ للتوريد = codAmount − collectedAmount − counterSettledAmount − shortfallAssigned.
      // بدونه تحسب شاشة التسوية اليدويّة المتبقّي أعلى من الحدّ الخادميّ فيُرفَض كلُّ توريد.
      shortfallAssigned: consignmentShortfallAssignedSql,
      physicalReturnReceived,
      cashInCourierCustody,
      /** المقبوضُ على المستند — تقديرُ ما يخرج من الدرج عند الإرجاع (انظر `listInTransitConsignments`). */
      invoicePaidAmount: invoices.paidAmount,
      invoicePaymentMode: invoices.paymentMode,
      deliveryFree: invoices.deliveryFree,
      deliveryWaivedAmount: invoices.deliveryWaivedAmount,
      deliveryFee: deliveryConsignments.deliveryFee,
      feeDue,
      feeCollection: deliveryConsignments.feeCollection,
      sourceType: deliveryConsignments.sourceType,
      feeSettledAt: deliveryConsignments.feeSettledAt,
      returnDeclaredAt: deliveryConsignments.returnDeclaredAt,
      courierDeliveredAt: deliveryConsignments.courierDeliveredAt,
      parcelStatus: deliveryConsignments.parcelStatus,
      moneyStatus: deliveryConsignments.moneyStatus,
      status: deliveryConsignments.status,
      endCustomerId: deliveryConsignments.endCustomerId,
      customerName: customers.name,
      recipientName: deliveryConsignments.recipientName,
      recipientPhone: deliveryConsignments.recipientPhone,
      customerPhone: sql<string | null>`COALESCE(NULLIF(${deliveryConsignments.recipientPhone}, ''), NULLIF(${workOrders.deliveryPhone}, ''), NULLIF(${woByInv.deliveryPhone}, ''), NULLIF(${customers.phone}, ''), NULLIF(${customers.whatsapp}, ''), NULLIF(${customers.phone2}, ''), NULLIF(${customers.phone3}, ''))`,
      address: sql<string | null>`COALESCE(NULLIF(${deliveryConsignments.deliveryAddress}, ''), NULLIF(${workOrders.deliveryAddress}, ''), NULLIF(${woByInv.deliveryAddress}, ''), NULLIF(${onlineOrders.shippingAddress}, ''), NULLIF(${customers.address}, ''))`,
      deliveryAddress: deliveryConsignments.deliveryAddress,
      dispatchedAt: deliveryConsignments.dispatchedAt,
      /** للجهة بوّابة؟ — القاموس المشترك يميّز به «مُسنَد» عن «بانتظار كشف الشركة». */
      partyHasPortal: partyHasPortalSql,
    })
    .from(deliveryConsignments)
    .leftJoin(invoices, eq(deliveryConsignments.invoiceId, invoices.id))
    .leftJoin(workOrders, eq(deliveryConsignments.workOrderId, workOrders.id))
    .leftJoin(woByInv, woByInvJoinCondition)
    .leftJoin(
      onlineOrders,
      or(
        and(
          eq(deliveryConsignments.sourceId, onlineOrders.id),
          eq(deliveryConsignments.sourceType, "ONLINE_ORDER"),
        ),
        and(
          isNotNull(deliveryConsignments.invoiceId),
          eq(deliveryConsignments.invoiceId, onlineOrders.invoiceId),
        ),
      ),
    )
    .leftJoin(customers, eq(deliveryConsignments.endCustomerId, customers.id))
    .where(and(
      eq(deliveryConsignments.partyId, partyId),
      or(openCandidate, unpaidFee, returnedCustody),
      branchId == null ? undefined : eq(deliveryConsignments.branchId, branchId),
      page.cursor != null ? gt(deliveryConsignments.id, page.cursor) : undefined,
    ))
    .orderBy(asc(deliveryConsignments.id))
    .limit(effLimit + 1);
  const party = (await db.select({ useCommission: deliveryParties.useCommissionForSettlement }).from(deliveryParties).where(eq(deliveryParties.id, partyId)).limit(1))[0];
  const feePolicy = await createFeeWithholdingPolicy(db, partyId, party?.useCommission === true);
  const { quoteFee } = feePolicy;
  const detached = await planDetachedShipmentFees(db, { partyId, branchId,
    consignmentIds: rows.map((row) => Number(row.id)), useCommission: party?.useCommission === true,
    includePending: true, allowBlockedPreview: true, feePolicy });
  const extraByConsignment = await loadConsignmentExtraChargesSummaryMap(db, rows);
  const enriched = rows.map((r) => {
    const id = Number(r.id);
    const extra = extraByConsignment.get(id);
    const isLiveOpen =
      ["DISPATCHED", "PARTIAL"].includes(r.status) &&
      !["CANCELLED", "RETURNED"].includes(r.parcelStatus) &&
      r.returnDeclaredAt == null;
    const unattached = isLiveOpen
      ? (extra?.unattachedExtraUnpaid ?? money(0))
      : money(0);
    const orderTotal =
      r.invoiceId != null
        ? round2(money(r.orderTotal ?? "0").plus(extra?.extraTotalNet ?? 0)).toFixed(2)
        : String(r.orderTotal ?? "0.00");
    const codAmount = round2(money(r.codAmount ?? "0").plus(unattached)).toFixed(2);
    const codDue = isLiveOpen
      ? round2(
          Decimal.max(
            0,
            money(codAmount)
              .minus(money(r.collectedAmount ?? "0"))
              .minus(money(r.counterSettledAmount ?? "0"))
              .minus(money(r.shortfallAssigned ?? "0")),
          ),
        ).toFixed(2)
      : "0.00";
    const potentialDue = isWithholdableDeliveryFee(r)
      ? money(r.parcelStatus === "DELIVERED" ? r.feeDue : r.feeSettledAt ? "0" : r.deliveryFee) : money(0);
    const ownQuoted = quoteWithholdableDeliveryFee(r, potentialDue, money(orderTotal), quoteFee);
    const projected = detached.projectedFromSource.get(id) ?? money(0);
    const cash = round2(Decimal.max(0, ownQuoted.minus(projected)));
    return {
      ...r,
      id,
      orderTotal,
      codAmount,
      codDue,
      extraTotal: round2(extra?.extraTotalNet ?? 0).toFixed(2),
      extraPaid: round2(extra?.extraPaidNet ?? 0).toFixed(2),
      extraUnpaid: round2(extra?.extraUnpaid ?? 0).toFixed(2),
      feeWithholdingCash: round2(cash.plus(detached.allocations.get(id) ?? 0)).toFixed(2),
      feeWithholdingBlocked: detached.blockedIds.has(id) || detached.uncoveredIds.has(id),
    };
  });
  return buildPageResult(await withShipmentSummaries(enriched), effLimit);
}

/**
 * **الطرود بالطريق** — تبويب «قيد التوصيل» (بلاغ المالك ١٨/٨: «الطلبات المُسنَدة للمندوب لا
 * تظهر في شاشة التوصيل ولا أيّ شاشة أخرى»).
 *
 * الثقب الذي تسدّه: بين لحظة الإسناد ولحظة إثبات التسليم، الطرد يعيش في
 * `parcelStatus ∈ (ASSIGNED, ACCEPTED, PICKED_UP, OUT_FOR_DELIVERY, FAILED)` — وهي حالةٌ **لا
 * تطابقها أيّ قائمة تشغيلية**: خرج من «جاهز للإرسال» (له إرسالية)، وليس في «تسوية المناديب»
 * (فروعها الثلاثة تشترط DELIVERED أو صفر تحصيل)، ولا وسمَ له في الكانبان (الأمر ما زال READY).
 *
 * الشرط هنا **حالة الإغلاق وحدها** (`consignmentStatus = 'DISPATCHED'`) لا أهليّةُ إجراءٍ ماليّ:
 * هذه شاشة «أين طردي» لا شاشة «ماذا أستطيع أن أفعل به».
 */
export async function listInTransitConsignments(branchId: number | null, partyId?: number | null, page: DeliveryListPage = {}) {
  const db = getDb();
  if (!db) return { rows: [], hasMore: false, nextCursor: null };
  const effLimit = resolvePageLimit(page.limit);
  /**
   * Slice DFP1 (٣٠/٨/٢٦، P1 #3b) — تسويةُ تعريف «قيد التوصيل» مع تعريفه في تبويب التسوية:
   * كان الفلتر `status = 'DISPATCHED'` وحده، بينما `listPartyObligations` يعتمد
   * `consignmentStatus IN ('DISPATCHED', 'PARTIAL')`. النتيجة كانت **تناقضاً حسابياً**: طردٌ
   * سُلِّم جزئياً (PARTIAL) لا يظهر في «قيد التوصيل» لكن مجموعُه محسوبٌ في «مسؤولية الجهة»
   * ⇒ رأس اللوحة والصفوف يتضاربان. الحلّ: توحيد الفلترة على نفس الشرط المؤتمَن في التسوية.
   */
  const conds = [inArray(deliveryConsignments.status, ["DISPATCHED", "PARTIAL"])];
  if (branchId != null) conds.push(eq(deliveryConsignments.branchId, branchId));
  if (partyId != null) conds.push(eq(deliveryConsignments.partyId, partyId));
  // ⚠️ Codex P1 (٢٥/٨): «قيد التوصيل» ASC (الأقدم أوّلاً) — الأصل كان `ORDER BY dispatchedAt` ASC
  // (تنبيهُ الطرود المتأخّرة قبل الحديثة). Keyset ASC ⇒ cursor بـ`id > cursor`.
  if (page.cursor != null) conds.push(gt(deliveryConsignments.id, page.cursor));
  const rows = await db
    .select({
      id: deliveryConsignments.id,
      consignmentNumber: deliveryConsignments.consignmentNumber,
      invoiceId: deliveryConsignments.invoiceId,
      fulfillmentRequestId: deliveryConsignments.fulfillmentRequestId,
      aftercareExecutionId: deliveryConsignments.aftercareExecutionId,
      invoiceNumber: invoices.invoiceNumber,
      workOrderId: sql<number | null>`COALESCE(${deliveryConsignments.workOrderId}, ${woByInv.id})`,
      orderNumber: sql<string | null>`COALESCE(${workOrders.orderNumber}, ${woByInv.orderNumber})`,
      /**
       * مصدر الطرد (١٩/٨، طلب المالك) — الاستعلام محايدُ المصدر أصلاً (كل إرسالية
       * `DISPATCHED`)، فطلبُ المتجر المُسنَد لشركةٍ يظهر هنا كما يظهر أمرُ الشغل. لكنّ الصفّ
       * كان **لا يقول أيَّهما**: `orderNumber` يبقى NULL لطلب المتجر فيبدو الطرد بلا هويّة.
       * والعمود موجودٌ على الجدول ولم يكن يُسقَط.
       */
      sourceType: deliveryConsignments.sourceType,
      sourceId: deliveryConsignments.sourceId,
      partyId: deliveryConsignments.partyId,
      partyName: deliveryParties.name,
      assignedUserId: deliveryConsignments.assignedUserId,
      driverName: users.name,
      parcelStatus: deliveryConsignments.parcelStatus,
      moneyStatus: deliveryConsignments.moneyStatus,
      codAmount: deliveryConsignments.codAmount,
      collectedAmount: deliveryConsignments.collectedAmount,
      /** ما سدّده الزبون بالكاونتر بعد ثبوت التسليم (0249) — يُنقص المتبقّي بلا مساس بالعهدة. */
      counterSettledAmount: deliveryConsignments.counterSettledAmount,
      /** أجرة التوصيل — يستعملها محضر التسليم (Codex P2 #7 — ٢٢/٨). */
      deliveryFee: deliveryConsignments.deliveryFee,
      /** صافي مستند البيع للشاشة (الإجماليّ والمرتجع) — يُشتقّ منهما صافي الفاتورة بلا نداء ثانٍ. */
      invoiceTotal: invoices.total,
      invoiceReturnedTotal: invoices.returnedTotal,
      status: deliveryConsignments.status,
      partialReturnReceived: partialReturnReceivedSql(),
      /**
       * **المقبوضُ على المستند** — هو ما يقيس به `returnConsignment` خروجَ النقد
       * (`previewNeedsCash = paidAmount > 0 || feeNet > 0`، [`returns.ts`](./returns.ts)).
       * تعرضه الشاشةُ لتقدير ما سيخرج من الدرج عند الإرجاع؛ و`collectedAmount` **لا يصلح
       * بديلاً**: لا يشمل ما سُدِّد بالكاونتر (`counterSettledAmount`) فيُنقِص التقدير.
       * الجدولُ مضمومٌ أصلاً (`leftJoin(invoices)`) ⇒ عمودٌ بلا كلفةِ ضمٍّ جديدة.
       */
      invoicePaidAmount: invoices.paidAmount,
      /**
       * المتبقّي تحصيله على هذا الطرد — التعرّض الفعليّ الظاهر للإدارة لحظةً بلحظة، بالصيغة
       * الحاكمة للمتبقّي الحيّ: codAmount − collectedAmount − counterSettledAmount (ما غطّاه
       * الكاونتر ليس بيد الجهة فلا يُعرَض تعرّضاً عليها).
       *
       * ⚠️ **والمُعلَنُ رجوعُه صفرٌ** (تصويب مراجعة Codex، ٢١/٨): تعرّضُه حُرِّر في الدفتر
       * بـ`COD_RELEASED` لحظةَ الإعلان، فإبقاؤه هنا يُضخّم «تعرّض التحصيل» في الشاشة
       * بمبلغٍ لم يعد مطلوباً — وتناقض الشاشةُ الدفترَ ورسالةَ التأكيد نفسها.
       */
      codDue: consignmentOpenCodDueSql,
      recipientName: deliveryConsignments.recipientName,
      recipientPhone: deliveryConsignments.recipientPhone,
      customerPhone: sql<string | null>`COALESCE(NULLIF(${deliveryConsignments.recipientPhone}, ''), NULLIF(${workOrders.deliveryPhone}, ''), NULLIF(${woByInv.deliveryPhone}, ''), NULLIF(${customers.phone}, ''), NULLIF(${customers.whatsapp}, ''), NULLIF(${customers.phone2}, ''))`,
      // العنوان على الإرسالية أوّلاً (يُلقَط لحظة الإرسال وقد يُعدَّل عليها)، وأمرُ الشغل
      // احتياطٌ للصفوف القديمة التي أُنشئت قبل نسخه — لا العكس: التعليق السابق («لا عمود له
      // على الإرسالية») كان كاذباً منذ أُضيف العمود، فبقيت طرودُ المتجر والفواتير بلا عنوان.
      address: sql<string | null>`COALESCE(NULLIF(${deliveryConsignments.deliveryAddress}, ''), NULLIF(${workOrders.deliveryAddress}, ''), NULLIF(${woByInv.deliveryAddress}, ''), NULLIF(${customers.address}, ''))`,
      deliveryAddress: deliveryConsignments.deliveryAddress,
      /** للجهة بوّابة؟ — يقرّر عرضَ الصفّ «مُسنَد» أم «بانتظار كشف الشركة» (فعلُ موظّف). */
      partyHasPortal: partyHasPortalSql,
      customerName: customers.name,
      dispatchedAt: deliveryConsignments.dispatchedAt,
      failureReason: deliveryConsignments.failureReason,
      /**
       * **رجوعٌ مُعلَن** (0246): الشركةُ أعلنت أنّ الطرد راجعٌ ولم يصل بعد. تعرّضُه حُرِّر
       * سلفاً، وينتظر الاستلامَ والفحص — فيُميَّز في الطابور عن الطرد الذي ما زال يُحاوَل.
       */
      returnDeclaredAt: deliveryConsignments.returnDeclaredAt,
      returnDeclaredReason: deliveryConsignments.returnDeclaredReason,
      /** عمر الطرد بالساعات — أساس «أعمار الطرود» وتحديد المتعثّر بلا تقريرٍ منفصل. */
      ageHours: sql<number>`TIMESTAMPDIFF(HOUR, ${deliveryConsignments.dispatchedAt}, NOW())`,
    })
    .from(deliveryConsignments)
    .leftJoin(invoices, eq(deliveryConsignments.invoiceId, invoices.id))
    .leftJoin(workOrders, eq(deliveryConsignments.workOrderId, workOrders.id))
    .leftJoin(woByInv, woByInvJoinCondition)
    .leftJoin(deliveryParties, eq(deliveryParties.id, deliveryConsignments.partyId))
    .leftJoin(users, eq(users.id, deliveryConsignments.assignedUserId))
    .leftJoin(customers, eq(deliveryConsignments.endCustomerId, customers.id))
    .where(and(...conds))
    .orderBy(asc(deliveryConsignments.id))
    .limit(effLimit + 1);
  const extraByConsignment = await loadConsignmentExtraChargesSummaryMap(db, rows);
  return buildPageResult(
    await withShipmentSummaries(
      rows.map((r) => {
        const id = Number(r.id);
        const extra = extraByConsignment.get(id);
        const isLiveOpen =
          ["DISPATCHED", "PARTIAL"].includes(r.status) &&
          !["CANCELLED", "RETURNED"].includes(r.parcelStatus) &&
          r.returnDeclaredAt == null;
        const unattached = isLiveOpen
          ? (extra?.unattachedExtraUnpaid ?? money(0))
          : money(0);
        const orderTotal =
          r.invoiceTotal != null
            ? round2(
                Decimal.max(
                  0,
                  money(r.invoiceTotal).minus(money(r.invoiceReturnedTotal ?? "0")),
                ).plus(extra?.extraTotalNet ?? 0),
              ).toFixed(2)
            : null;
        return {
          ...r,
          id,
          codAmount: round2(money(r.codAmount ?? "0").plus(unattached)).toFixed(2),
          codDue: round2(money(r.codDue ?? "0").plus(unattached)).toFixed(2),
          orderTotal,
          extraTotal: round2(extra?.extraTotalNet ?? 0).toFixed(2),
          extraPaid: round2(extra?.extraPaidNet ?? 0).toFixed(2),
          extraUnpaid: round2(extra?.extraUnpaid ?? 0).toFixed(2),
        };
      }),
    ),
    effLimit,
  );
}

/** كل إرساليات جهة (تبويب «إرساليات الجهة» في شاشة التفاصيل) — بأرقام فواتيرها وتوريداتها. */
export async function listConsignmentsForParty(partyId: number, openOnly = false, page: DeliveryConsignmentPage = {},
  scopedBranchId?: number | null,
) {
  const dates = deliveryReportDates(page.from, page.to);
  const db = getDb();
  const emptyTotals = {
    count: 0,
    codAmount: "0.00",
    creditedCollections: "0.00",
    counterSettledAmount: "0.00",
    shortfallAssigned: "0.00",
    remainingDue: "0.00",
  };
  if (!db) return { rows: [], hasMore: false, nextCursor: null,
      totals: emptyTotals,
      scopedBranchId: scopedBranchId ?? null };
  const effLimit = resolvePageLimit(page.limit);
  const conds = [eq(deliveryConsignments.partyId, partyId)];
  if (scopedBranchId != null)
    conds.push(eq(deliveryConsignments.branchId, scopedBranchId));
  if (openOnly) conds.push(sql`(${deliveryConsignments.parcelStatus} NOT IN ('DELIVERED','RETURNED','CANCELLED') OR ${deliveryConsignments.moneyStatus} IN ('UNSETTLED','PARTIAL'))`);
  if (dates.start)
    conds.push(
      gte(
        deliveryConsignments.dispatchedAt,
        dates.start,
      ),
    );
  if (dates.endExclusive)
    conds.push(
      lt(
        deliveryConsignments.dispatchedAt,
        dates.endExclusive,
      ),
    );
  // Terminal closures retain original COD history without an open settlement obligation.
  const remainingDueSql = consignmentOpenCodDueSql;
  const live = inArray(deliveryConsignments.status, ["DISPATCHED", "PARTIAL"]);
  const custody = sql<string>`(SELECT COALESCE(SUM(CASE WHEN dle.entryType = 'COD_COLLECTED' THEN dle.amount WHEN dle.entryType IN ('COD_REMITTED','COD_RETURNED','COD_WRITTEN_OFF') THEN -dle.amount ELSE 0 END), 0) FROM deliveryLedgerEntries dle WHERE dle.consignmentId = deliveryConsignments.id AND ${effectiveDeliveryLedgerEntrySql("dle")})`;
  switch (page.state) {
    case "IN_TRANSIT":
      conds.push(
        and(
          live,
          isNull(deliveryConsignments.returnDeclaredAt),
          inArray(deliveryConsignments.parcelStatus, [
            ...PARCEL_IN_TRANSIT_STATUSES,
          ]),
        )!,
      );
      break;
    case "DELIVERED_UNCOLLECTED":
      conds.push(
        and(
          live,
          isNull(deliveryConsignments.returnDeclaredAt),
          eq(deliveryConsignments.parcelStatus, "DELIVERED"),
          sql`${remainingDueSql} > GREATEST(${custody}, 0)`,
        )!,
      );
      break;
    case "COLLECTED_UNREMITTED":
      conds.push(sql`${custody} > 0`);
      break;
    case "RETURN_PENDING":
      conds.push(and(live, isNotNull(deliveryConsignments.returnDeclaredAt))!);
      break;
    case "CLOSED":
      conds.push(
        sql`${deliveryConsignments.status} NOT IN ('DISPATCHED','PARTIAL')`,
      );
      break;
  }
  const search = deliverySearchSql(page.query ?? "", {
    names: [deliveryConsignments.recipientName, customers.name],
    phones: [
      deliveryConsignments.recipientPhone,
      customers.phone,
      customers.phone2,
      customers.phone3,
      customers.whatsapp,
    ],
    addresses: [deliveryConsignments.deliveryAddress, customers.address],
    references: [
      shipmentReferencesSql,
      deliveryConsignments.id,
      deliveryConsignments.consignmentNumber,
      deliveryConsignments.externalTrackingRef,
      invoices.invoiceNumber,
    ],
  });
  if (search.where) conds.push(search.where);
  // Totals describe the complete filtered set, independently of the cursor/page.
  const totalsRow = (
    await db
      .select({
        count: sql<number>`COUNT(*)`,
        codAmount: sql<string>`COALESCE(SUM(${deliveryConsignments.codAmount}), 0)`,
        creditedCollections: sql<string>`COALESCE(SUM(${deliveryConsignments.collectedAmount}), 0)`,
        counterSettledAmount: sql<string>`COALESCE(SUM(${deliveryConsignments.counterSettledAmount}), 0)`,
        shortfallAssigned: sql<string>`COALESCE(SUM(${consignmentShortfallAssignedSql}), 0)`,
        remainingDue: sql<string>`COALESCE(SUM(${remainingDueSql}), 0)`,
      })
      .from(deliveryConsignments)
      .leftJoin(invoices, eq(deliveryConsignments.invoiceId, invoices.id))
      .leftJoin(customers, eq(deliveryConsignments.endCustomerId, customers.id))
      .where(and(...conds))
  )[0];
  if (page.cursor != null) conds.push(lt(deliveryConsignments.id, page.cursor));
  const rows = await db
    .select({
      id: deliveryConsignments.id,
      consignmentNumber: deliveryConsignments.consignmentNumber,
      externalTrackingRef: deliveryConsignments.externalTrackingRef,
      branchId: deliveryConsignments.branchId,
      returnDeclaredAt: deliveryConsignments.returnDeclaredAt,
      invoiceId: deliveryConsignments.invoiceId,
      workOrderId: deliveryConsignments.workOrderId,
      fulfillmentRequestId: deliveryConsignments.fulfillmentRequestId,
      aftercareExecutionId: deliveryConsignments.aftercareExecutionId,
      sourceType: deliveryConsignments.sourceType,
      sourceId: deliveryConsignments.sourceId,
      invoiceNumber: invoices.invoiceNumber,
      invoiceStatus: invoices.status,
      invoiceTotal: invoices.total,
      invoiceReturnedTotal: invoices.returnedTotal,
      partialReturnReceived: partialReturnReceivedSql(),
      codAmount: deliveryConsignments.codAmount,
      collectedAmount: deliveryConsignments.collectedAmount,
      counterSettledAmount: deliveryConsignments.counterSettledAmount,
      shortfallAssigned: consignmentShortfallAssignedSql,
      cashInCourierCustody: custody,
      remainingDue: remainingDueSql,
      deliveryFee: deliveryConsignments.deliveryFee,
      feeCollection: deliveryConsignments.feeCollection,
      feeSettledAt: deliveryConsignments.feeSettledAt,
      feeDue: consignmentFeeDueSql(),
      status: deliveryConsignments.status,
      parcelStatus: deliveryConsignments.parcelStatus,
      moneyStatus: deliveryConsignments.moneyStatus,
      assignedUserId: deliveryConsignments.assignedUserId,
      assignedUserName: users.name,
      failureReason: deliveryConsignments.failureReason,
      customerName: customers.name,
      recipientName: deliveryConsignments.recipientName,
      recipientPhone: deliveryConsignments.recipientPhone,
      customerPhone: sql<string | null>`COALESCE(NULLIF(${deliveryConsignments.recipientPhone}, ''), NULLIF(${customers.phone}, ''), NULLIF(${customers.whatsapp}, ''))`,
      address: sql<string | null>`COALESCE(NULLIF(${deliveryConsignments.deliveryAddress}, ''), NULLIF(${customers.address}, ''))`,
      dispatchedAt: deliveryConsignments.dispatchedAt,
      courierDeliveredAt: deliveryConsignments.courierDeliveredAt,
      settledAt: deliveryConsignments.settledAt,
      remittanceId: deliveryConsignments.remittanceId,
      remittanceNumber: deliveryRemittances.remittanceNumber,
    })
    .from(deliveryConsignments)
    .leftJoin(invoices, eq(deliveryConsignments.invoiceId, invoices.id))
    .leftJoin(customers, eq(deliveryConsignments.endCustomerId, customers.id))
    .leftJoin(deliveryRemittances, eq(deliveryConsignments.remittanceId, deliveryRemittances.id))
    .leftJoin(users, eq(deliveryConsignments.assignedUserId, users.id))
    .where(and(...conds))
    .orderBy(desc(deliveryConsignments.id))
    .limit(effLimit + 1);
  const totals = {
    ...emptyTotals,
    ...totalsRow,
    count: Number(totalsRow?.count ?? 0),
  };
  return {
    ...buildPageResult(await withShipmentSummaries(rows.map((r) => ({ ...r, id: Number(r.id) }))), effLimit),
    totals,
    scopedBranchId: scopedBranchId ?? null,
  };
}

/** سجل توريدات جهة (٩/٨): كان أثر التوريد الوحيد إيصالاً حرارياً يُطبع مرة واحدة — سلسلة
 *  invoice⇒consignment⇒remittance⇒receipt كاملة في القاعدة ومقطوعة في الشاشات. */
export async function listPartyRemittances(partyId: number, opts?: { from?: string; to?: string; limit?: number;
    cursor?: number;
    scopedBranchId?: number | null;
  }) {
  const dates = deliveryReportDates(opts?.from, opts?.to);
  const db = getDb();
  if (!db) return [];
  const conds = [eq(deliveryRemittances.partyId, partyId)];
  if (opts?.scopedBranchId != null)
    conds.push(eq(deliveryRemittances.branchId, opts.scopedBranchId));
  if (opts?.cursor != null) conds.push(lt(deliveryRemittances.id, opts.cursor));
  if (dates.start) conds.push(gte(deliveryRemittances.receivedAt, dates.start));
  if (dates.endExclusive) conds.push(
      lt(deliveryRemittances.receivedAt, dates.endExclusive));
  const cashAmtExpr = remittanceCashReceivedSql();
  const histReceiptCash = (id: SQLWrapper, direction: "IN" | "OUT") => sql`
    COALESCE((SELECT r.amount FROM receipts r WHERE r.id = ${id}
      AND r.branchId = ${deliveryRemittances.branchId} AND r.direction = ${direction}
      AND r.receiptStatus IN ('COMPLETED', 'REVERSED') AND r.paymentMethod = 'CASH'
      AND (r.receiptApprovalStatus IS NULL OR r.receiptApprovalStatus = 'APPROVED')), 0)`;
  const histCashExpr = sql<string>`GREATEST(0, CASE WHEN ${deliveryRemittances.receiptInId} IS NOT NULL
    THEN (${histReceiptCash(deliveryRemittances.receiptInId, "IN")} - ${histReceiptCash(deliveryRemittances.receiptOutId, "OUT")})
    ELSE COALESCE((SELECT SUM(drl.cashReceived) FROM deliveryRemittanceLines drl
      WHERE drl.remittanceId = ${deliveryRemittances.id}), 0) END)`;
  const histCardExpr = sql<string>`COALESCE((
    SELECT SUM(rc.amount) FROM receipts rc
    WHERE rc.branchId = ${deliveryRemittances.branchId}
      AND rc.referenceNumber = ${deliveryRemittances.remittanceNumber}
      AND rc.direction = 'IN'
      AND rc.paymentMethod <> 'CASH'
      AND rc.receiptStatus IN ('COMPLETED', 'REVERSED')
      AND (rc.receiptApprovalStatus IS NULL OR rc.receiptApprovalStatus = 'APPROVED')
  ), 0)`;
  const hasCardLedgerExpr = sql`EXISTS (
    SELECT 1 FROM accountingEntries ae_pm
    WHERE ae_pm.branchId = ${deliveryRemittances.branchId}
      AND ae_pm.deliveryPartyId = ${deliveryRemittances.partyId}
      AND ae_pm.dedupeKey LIKE CONCAT('DELIVERY_REMIT:CARD:%:', ${deliveryRemittances.id})
  )`;
  return db
    .select({
      id: deliveryRemittances.id,
      remittanceNumber: deliveryRemittances.remittanceNumber,
      branchId: deliveryRemittances.branchId,
      collectedTotal: deliveryRemittances.collectedTotal,
      feesTotal: deliveryRemittances.feesTotal,
      deductionsTotal: deliveryRemittances.deductionsTotal,
      courierCommissionAmount: deliveryRemittances.courierCommissionAmount,
      netRemitted: deliveryRemittances.netRemitted,
      shortfallTotal: deliveryRemittances.shortfallTotal,
      status: deliveryRemittances.status,
      receivedAt: deliveryRemittances.receivedAt,
      receivedByName: users.name,
      shiftId: deliveryRemittances.shiftId,
      receiptInId: deliveryRemittances.receiptInId,
      receiptOutId: deliveryRemittances.receiptOutId,
      companyStatementId: sql<number | null>`(SELECT statementBatch.statementId FROM deliveryCompanyStatementBatches statementBatch
         WHERE statementBatch.remittanceId = ${deliveryRemittances.id} LIMIT 1)`,
      companyStatementNumber: sql<string | null>`COALESCE(${deliveryRemittances.companyStatementNumber},
        (SELECT originalStatement.statementNumber FROM deliveryCompanyStatementBatches statementBatch
         JOIN deliveryCompanyStatements originalStatement ON originalStatement.id = statementBatch.statementId
         WHERE statementBatch.remittanceId = ${deliveryRemittances.id} LIMIT 1))`,
      statementDate: sql<Date | null>`COALESCE((SELECT originalStatement.statementDate FROM deliveryCompanyStatementBatches statementBatch
         JOIN deliveryCompanyStatements originalStatement ON originalStatement.id = statementBatch.statementId
         WHERE statementBatch.remittanceId = ${deliveryRemittances.id} LIMIT 1), ${deliveryRemittances.statementDate})`,
      statementAttachmentUrl: sql<string | null>`COALESCE((SELECT originalStatement.attachmentUrl FROM deliveryCompanyStatementBatches statementBatch
         JOIN deliveryCompanyStatements originalStatement ON originalStatement.id = statementBatch.statementId
         WHERE statementBatch.remittanceId = ${deliveryRemittances.id} LIMIT 1), ${deliveryRemittances.statementAttachmentUrl})`,
      cashReceived: cashAmtExpr,
      cashAmount: sql<string>`CAST(CAST(${histCashExpr} AS DECIMAL(15, 2)) AS CHAR)`,
      cardAmount: sql<string>`CAST(CAST(${histCardExpr} AS DECIMAL(15, 2)) AS CHAR)`,
      cashRemitted: sql<string>`CAST(CAST(${histCashExpr} AS DECIMAL(15, 2)) AS CHAR)`,
      cardRemitted: sql<string>`CAST(CAST(${histCardExpr} AS DECIMAL(15, 2)) AS CHAR)`,
      cashBucket: sql<"DRAWER" | "TREASURY" | null>`CASE
        WHEN (${histCashExpr}) > 0 THEN (CASE WHEN ${deliveryRemittances.shiftId} IS NOT NULL THEN 'DRAWER' ELSE 'TREASURY' END)
        ELSE NULL
      END`,
      paymentMethod: sql<"CASH" | "CARD" | "MIXED">`CASE
        WHEN ((${histCardExpr}) > 0 OR ${hasCardLedgerExpr}) AND (${histCashExpr}) > 0 THEN 'MIXED'
        WHEN (${histCardExpr}) > 0 OR ${hasCardLedgerExpr} THEN 'CARD'
        ELSE 'CASH'
      END`,
      isReversed: sql<boolean>`COALESCE(${deliveryRemittances.notes}, '') LIKE '%[REVERSED:%'`,
    })
    .from(deliveryRemittances)
    .leftJoin(users, eq(deliveryRemittances.receivedBy, users.id))
    .where(and(...conds))
    .orderBy(desc(deliveryRemittances.id))
    .limit(Math.max(1, Math.min(opts?.limit ?? 100, 501)));
}

export async function listPartyRemittancesPage(
  partyId: number,
  opts: NonNullable<Parameters<typeof listPartyRemittances>[1]> & {
    shopFeeCursor?: number;
  } = {},
) {
  const limit = resolvePageLimit(opts.limit);
  const [rows, shopFeeMovements] = await Promise.all([
    listPartyRemittances(partyId, {
      ...opts,
      limit: limit + 1,
    }),
    listPartyShopFeeMovements(partyId, {
      from: opts.from,
      to: opts.to,
      limit: 50,
      cursor: opts.shopFeeCursor,
      scopedBranchId: opts.scopedBranchId,
    }),
  ]);
  return {
    ...buildPageResult(rows, limit),
    scopedBranchId: opts.scopedBranchId ?? null,
    shopFeeMovements,
  };
}

export type ShopFeeSettlementKind =
  | "AUTO_OFFSET"
  | "REMITTANCE_OFFSET"
  | "CASH_PAID"
  | "MIXED"
  | "DUE"
  | "IN_TRANSIT"
  | "CANCELLED_OR_RETURNED";

export interface ShopFeeMovementRow {
  consignmentId: number;
  consignmentNumber: string;
  branchId: number;
  sourceType: string;
  referenceNumber: string | null;
  recipientName: string | null;
  parcelStatus: string;
  dispatchedAt: Date;
  courierDeliveredAt: Date | null;
  feeSettledAt: Date | null;
  deliveryFee: string;
  feeEarned: string;
  feeOffset: string;
  feePaid: string;
  feeDue: string;
  remittanceNumber: string | null;
  receiptNumber: string | null;
  autoOffsetAmount: string;
  autoOffsetAt: Date | null;
  autoOffsetActorName: string | null;
  partyBalanceBefore: string | null;
  partyBalanceAfter: string | null;
  settledParcelsCount: number;
  settlementKind: ShopFeeSettlementKind;
}

/**
 * سجلّ حركات وتسويات «أجور التوصيل على حساب المكتبة» (SHOP) لجهة توصيل:
 * يعرض بوضوحٍ تامّ كلّ إرسالية تحمّلت المكتبةُ أجرتَها وكيف سُوِّيت:
 * استقطاعٌ بمقاصةٍ تلقائية من ذمّة الجهة، أو استقطاعٌ ضمن سند توريد/كشف شركة،
 * أو دفعٌ نقديٌّ مباشر بسند صرف، أو التزامٌ مستحقّ/قيد التوصيل.
 */
export async function listPartyShopFeeMovements(
  partyId: number,
  opts?: {
    from?: string;
    to?: string;
    limit?: number;
    cursor?: number;
    summaryOnly?: boolean;
    scopedBranchId?: number | null;
  },
): Promise<{
  rows: ShopFeeMovementRow[];
  hasMore: boolean;
  nextCursor: number | null;
  summary: {
    totalShopFees: string;
    offsetTotal: string;
    cashPaidTotal: string;
    dueNowTotal: string;
    inTransitTotal: string;
    fulfillmentChargesPayable: string;
    misclassifiedFreeDeliveryCount?: number;
    hasMisclassifiedFreeDelivery?: boolean;
  };
}> {
  const empty = {
    rows: [],
    hasMore: false,
    nextCursor: null,
    summary: {
      totalShopFees: "0.00",
      offsetTotal: "0.00",
      cashPaidTotal: "0.00",
      dueNowTotal: "0.00",
      inTransitTotal: "0.00",
      fulfillmentChargesPayable: "0.00",
      misclassifiedFreeDeliveryCount: 0,
      hasMisclassifiedFreeDelivery: false,
    },
  };
  const db = getDb();
  if (!db) return empty;
  const dates = deliveryReportDates(opts?.from, opts?.to);
  const baseConds = [
    eq(deliveryConsignments.partyId, partyId),
    eq(deliveryConsignments.feeCollection, "SHOP"),
  ];
  if (opts?.scopedBranchId != null) {
    baseConds.push(eq(deliveryConsignments.branchId, opts.scopedBranchId));
  }
  if (dates.start) baseConds.push(gte(deliveryConsignments.dispatchedAt, dates.start));
  if (dates.endExclusive) baseConds.push(lt(deliveryConsignments.dispatchedAt, dates.endExclusive));

  // ١) إجمالي الفترة الكاملة بلا LIMIT كي لا تختفي التزامات أو مقاصات الإرساليات الأقدم عند تجاوز حجم الصفحة.
  const perCnEarnedSql = sql`COALESCE((SELECT SUM(CASE WHEN ${deliveryLedgerEntries.entryType} = 'FEE_EARNED' THEN ${deliveryLedgerEntries.amount} WHEN ${deliveryLedgerEntries.entryType} = 'FEE_REFUNDED' THEN -${deliveryLedgerEntries.amount} ELSE 0 END) FROM ${deliveryLedgerEntries} WHERE ${deliveryLedgerEntries.consignmentId} = ${deliveryConsignments.id} AND ${deliveryLedgerEntries.partyId} = ${partyId} AND ${deliveryLedgerEntries.entryType} IN ('FEE_EARNED','FEE_REFUNDED') AND (${effectiveDeliveryLedgerEntrySql()})), 0)`;
  const perCnOffsetSql = sql`COALESCE((SELECT SUM(${deliveryLedgerEntries.amount}) FROM ${deliveryLedgerEntries} WHERE ${deliveryLedgerEntries.consignmentId} = ${deliveryConsignments.id} AND ${deliveryLedgerEntries.partyId} = ${partyId} AND ${deliveryLedgerEntries.entryType} = 'FEE_OFFSET' AND (${effectiveDeliveryLedgerEntrySql()})), 0)`;
  const perCnPaidSql = sql`COALESCE((SELECT SUM(${deliveryLedgerEntries.amount}) FROM ${deliveryLedgerEntries} WHERE ${deliveryLedgerEntries.consignmentId} = ${deliveryConsignments.id} AND ${deliveryLedgerEntries.partyId} = ${partyId} AND ${deliveryLedgerEntries.entryType} = 'FEE_PAID' AND (${effectiveDeliveryLedgerEntrySql()})), 0)`;

  const [aggRow] = await db
    .select({
      count: sql<number>`COUNT(*)`,
      totalShopFees: sql<string>`COALESCE(SUM(CASE WHEN ${deliveryConsignments.parcelStatus} NOT IN ('CANCELLED','RETURNED') THEN ${deliveryConsignments.deliveryFee} ELSE GREATEST(${perCnEarnedSql}, 0) END), 0)`,
      offsetTotal: sql<string>`COALESCE(SUM(${perCnOffsetSql}), 0)`,
      cashPaidTotal: sql<string>`COALESCE(SUM(${perCnPaidSql}), 0)`,
      dueNowTotal: sql<string>`COALESCE(SUM(GREATEST(${perCnEarnedSql} - ${perCnOffsetSql} - ${perCnPaidSql}, 0)), 0)`,
      inTransitTotal: sql<string>`COALESCE(SUM(CASE WHEN ${deliveryConsignments.parcelStatus} NOT IN ('DELIVERED','CANCELLED','RETURNED') AND ${deliveryConsignments.feeSettledAt} IS NULL THEN GREATEST(${deliveryConsignments.deliveryFee} - ${perCnOffsetSql}, 0) ELSE 0 END), 0)`,
    })
    .from(deliveryConsignments)
    .where(and(...baseConds));

  const misclassifiedConds = [
    eq(deliveryConsignments.partyId, partyId),
    eq(deliveryConsignments.feeCollection, "COURIER"),
    eq(invoices.deliveryFree, true),
    notInArray(deliveryConsignments.parcelStatus, ["CANCELLED", "RETURNED"]),
  ];
  if (opts?.scopedBranchId != null) {
    misclassifiedConds.push(eq(deliveryConsignments.branchId, opts.scopedBranchId));
  }
  if (dates.start) misclassifiedConds.push(gte(deliveryConsignments.dispatchedAt, dates.start));
  if (dates.endExclusive) misclassifiedConds.push(lt(deliveryConsignments.dispatchedAt, dates.endExclusive));
  const [misclassifiedRow] = await db
    .select({ cnt: sql<number>`COUNT(*)` })
    .from(deliveryConsignments)
    .innerJoin(invoices, eq(invoices.id, deliveryConsignments.invoiceId))
    .where(and(...misclassifiedConds));
  const misclassifiedFreeDeliveryCount = Number(misclassifiedRow?.cnt ?? 0);

  const fcBranchSql =
    opts?.scopedBranchId != null
      ? sql`AND fc.branchId = ${opts.scopedBranchId}`
      : sql``;
  const [fcPayableAgg] = await db.execute(sql`
    SELECT CAST(COALESCE(SUM(GREATEST(0, CAST(fc.externalCost AS DECIMAL(15,2)) - CAST(fc.payeePaidAmount AS DECIMAL(15,2)))), 0) AS CHAR) AS payable
    FROM fulfillmentCharges fc
    INNER JOIN accountingEntries ae ON ae.dedupeKey = CONCAT('FULFILLMENT_CHARGE_COST:', fc.id)
    WHERE fc.payeePartyId = ${partyId}
      AND fc.category <> 'PASS_THROUGH'
      AND fc.payeeSupplierId IS NULL
      AND ae.entryType = 'ADJUST'
      ${fcBranchSql}
  `).then((res) => ((res as unknown as [Array<{ payable: string }>])[0] ?? []));
  const summary = {
    totalShopFees: round2(money(aggRow?.totalShopFees ?? "0")).toFixed(2),
    offsetTotal: round2(money(aggRow?.offsetTotal ?? "0")).toFixed(2),
    cashPaidTotal: round2(money(aggRow?.cashPaidTotal ?? "0")).toFixed(2),
    dueNowTotal: round2(money(aggRow?.dueNowTotal ?? "0")).toFixed(2),
    inTransitTotal: round2(money(aggRow?.inTransitTotal ?? "0")).toFixed(2),
    fulfillmentChargesPayable: round2(money(fcPayableAgg?.payable ?? "0")).toFixed(2),
    misclassifiedFreeDeliveryCount,
    hasMisclassifiedFreeDelivery: misclassifiedFreeDeliveryCount > 0,
  };

  if (opts?.summaryOnly || Number(aggRow?.count ?? 0) === 0) {
    return { rows: [], hasMore: false, nextCursor: null, summary };
  }

  const pageLimit = resolvePageLimit(opts?.limit ?? 50);
  const pageConds = [...baseConds];
  if (opts?.cursor != null) {
    pageConds.push(lt(deliveryConsignments.id, opts.cursor));
  }

  const fetchedCnRows = await db
    .select({
      id: deliveryConsignments.id,
      consignmentNumber: deliveryConsignments.consignmentNumber,
      branchId: deliveryConsignments.branchId,
      sourceType: deliveryConsignments.sourceType,
      recipientName: deliveryConsignments.recipientName,
      parcelStatus: deliveryConsignments.parcelStatus,
      dispatchedAt: deliveryConsignments.dispatchedAt,
      courierDeliveredAt: deliveryConsignments.courierDeliveredAt,
      feeSettledAt: deliveryConsignments.feeSettledAt,
      deliveryFee: deliveryConsignments.deliveryFee,
      invoiceNumber: invoices.invoiceNumber,
      workOrderNumber: workOrders.orderNumber,
      onlineOrderNumber: onlineOrders.orderNumber,
      payoutVoucherNumber: sql<string | null>`(SELECT COALESCE(${receipts.voucherNumber}, CONCAT('RCP-', ${receipts.id})) FROM ${accountingEntries} JOIN ${receipts} ON ${receipts.id} = ${accountingEntries.receiptId} WHERE ${accountingEntries.deliveryPartyId} = ${partyId} AND ${accountingEntries.entryType} = 'DELIVERY_FEE' AND ${accountingEntries.amount} > 0 AND ${receipts.status} = 'COMPLETED' AND (${accountingEntries.dedupeKey} LIKE CONCAT('DELIVERY_FEE_PAID:', ${deliveryConsignments.id}, ':%') OR ${accountingEntries.dedupeKey} LIKE CONCAT('DELIVERY_FEE_PAID:COUNTER_DIFF:', ${deliveryConsignments.id}, ':%')) ORDER BY ${accountingEntries.id} DESC LIMIT 1)`,
    })
    .from(deliveryConsignments)
    .leftJoin(invoices, eq(deliveryConsignments.invoiceId, invoices.id))
    .leftJoin(workOrders, eq(deliveryConsignments.workOrderId, workOrders.id))
    .leftJoin(
      onlineOrders,
      and(
        eq(deliveryConsignments.sourceType, "ONLINE_ORDER"),
        eq(deliveryConsignments.sourceId, onlineOrders.id),
      ),
    )
    .where(and(...pageConds))
    .orderBy(desc(deliveryConsignments.id))
    .limit(pageLimit + 1);

  const hasMore = fetchedCnRows.length > pageLimit;
  const cnRows = hasMore ? fetchedCnRows.slice(0, pageLimit) : fetchedCnRows;
  const nextCursor =
    hasMore && cnRows.length > 0 ? Number(cnRows[cnRows.length - 1]!.id) : null;

  if (cnRows.length === 0) {
    return { rows: [], hasMore: false, nextCursor: null, summary };
  }
  const cnIds = cnRows.map((r) => Number(r.id));

  const [ledgerRows, offsetEvents] = await Promise.all([
    db
      .select({
        consignmentId: deliveryLedgerEntries.consignmentId,
        entryType: deliveryLedgerEntries.entryType,
        amount: deliveryLedgerEntries.amount,
        remittanceNumber: deliveryRemittances.remittanceNumber,
      })
      .from(deliveryLedgerEntries)
      .leftJoin(
        deliveryRemittances,
        eq(deliveryLedgerEntries.remittanceId, deliveryRemittances.id),
      )
      .where(
        and(
          eq(deliveryLedgerEntries.partyId, partyId),
          inArray(deliveryLedgerEntries.consignmentId, cnIds),
          inArray(deliveryLedgerEntries.entryType, [
            "FEE_EARNED",
            "FEE_REFUNDED",
            "FEE_OFFSET",
            "FEE_PAID",
          ]),
          effectiveDeliveryLedgerEntrySql(),
        ),
      ),
    db
      .select({
        id: deliveryEvents.id,
        consignmentId: deliveryEvents.consignmentId,
        eventType: deliveryEvents.eventType,
        payload: deliveryEvents.payload,
        occurredAt: deliveryEvents.occurredAt,
        actorName: users.name,
      })
      .from(deliveryEvents)
      .leftJoin(users, eq(deliveryEvents.actorUserId, users.id))
      .where(
        and(
          inArray(deliveryEvents.consignmentId, cnIds),
          inArray(deliveryEvents.eventType, [
            "SHOP_FEE_AUTO_OFFSET",
            "SHOP_FEE_AUTO_OFFSET_REVERSED",
          ]),
        ),
      )
      .orderBy(asc(deliveryEvents.id)),
  ]);

  const ledgerByCn = new Map<
    number,
    {
      earned: Decimal;
      offset: Decimal;
      paid: Decimal;
      remittanceNumber: string | null;
      receiptNumber: string | null;
    }
  >();
  for (const l of ledgerRows) {
    if (l.consignmentId == null) continue;
    const cid = Number(l.consignmentId);
    const cur = ledgerByCn.get(cid) ?? {
      earned: money(0),
      offset: money(0),
      paid: money(0),
      remittanceNumber: null,
      receiptNumber: null,
    };
    const amt = money(l.amount ?? "0");
    if (l.entryType === "FEE_EARNED") cur.earned = cur.earned.plus(amt);
    else if (l.entryType === "FEE_REFUNDED") cur.earned = cur.earned.minus(amt);
    else if (l.entryType === "FEE_OFFSET") {
      cur.offset = cur.offset.plus(amt);
      if (l.remittanceNumber) cur.remittanceNumber = l.remittanceNumber;
    } else if (l.entryType === "FEE_PAID") {
      cur.paid = cur.paid.plus(amt);
    }
    ledgerByCn.set(cid, cur);
  }

  const eventsByCn = new Map<number, typeof offsetEvents>();
  for (const ev of offsetEvents) {
    const cid = Number(ev.consignmentId);
    const list = eventsByCn.get(cid) ?? [];
    list.push(ev);
    eventsByCn.set(cid, list);
  }

  let totalShopFees = money(0);
  let offsetTotal = money(0);
  let cashPaidTotal = money(0);
  let dueNowTotal = money(0);
  let inTransitTotal = money(0);

  const rows: ShopFeeMovementRow[] = cnRows.map((cn) => {
    const cid = Number(cn.id);
    const leg = ledgerByCn.get(cid);
    const earned = round2(Decimal.max(0, leg?.earned ?? money(0)));
    const offset = round2(Decimal.max(0, leg?.offset ?? money(0)));
    const paid = round2(Decimal.max(0, leg?.paid ?? money(0)));
    const due = round2(Decimal.max(0, earned.minus(offset).minus(paid)));
    const fee = round2(money(cn.deliveryFee ?? "0"));

    const cnEvents = eventsByCn.get(cid) ?? [];
    const reversedCycles = new Set<string>();
    for (const ev of cnEvents) {
      if (ev.eventType === "SHOP_FEE_AUTO_OFFSET_REVERSED") {
        const p = ev.payload as { reversedCycleKey?: unknown } | null;
        if (typeof p?.reversedCycleKey === "string") reversedCycles.add(p.reversedCycleKey);
      }
    }
    let activeAuto: {
      amount: string;
      at: Date;
      actorName: string | null;
      before: string | null;
      after: string | null;
      parcelsCount: number;
    } | null = null;
    for (let i = cnEvents.length - 1; i >= 0; i--) {
      const ev = cnEvents[i]!;
      if (ev.eventType !== "SHOP_FEE_AUTO_OFFSET") continue;
      const p = ev.payload as {
        cycleKey?: unknown;
        offsetAmount?: unknown;
        partyBalanceBefore?: unknown;
        partyBalanceAfter?: unknown;
        parcelAllocations?: unknown[];
      } | null;
      if (
        p &&
        typeof p.cycleKey === "string" &&
        !reversedCycles.has(p.cycleKey) &&
        typeof p.offsetAmount === "string" &&
        money(p.offsetAmount).gt(0)
      ) {
        activeAuto = {
          amount: round2(money(p.offsetAmount)).toFixed(2),
          at: ev.occurredAt,
          actorName: ev.actorName ?? null,
          before: typeof p.partyBalanceBefore === "string" ? p.partyBalanceBefore : null,
          after: typeof p.partyBalanceAfter === "string" ? p.partyBalanceAfter : null,
          parcelsCount: Array.isArray(p.parcelAllocations) ? p.parcelAllocations.length : 0,
        };
        break;
      }
    }

    const deadParcel =
      cn.parcelStatus === "CANCELLED" || cn.parcelStatus === "RETURNED";
    const effectiveOffset = Decimal.max(
      offset,
      activeAuto ? money(activeAuto.amount) : money(0),
    );
    let settlementKind: ShopFeeSettlementKind;
    if (deadParcel && effectiveOffset.lte(0) && paid.lte(0) && due.lte(0)) {
      settlementKind = "CANCELLED_OR_RETURNED";
    } else if (paid.gt(0) && effectiveOffset.gt(0)) {
      settlementKind = "MIXED";
    } else if (paid.gt(0) && due.lte(0)) {
      settlementKind = "CASH_PAID";
    } else if (effectiveOffset.gt(0) && leg?.remittanceNumber) {
      settlementKind = "REMITTANCE_OFFSET";
    } else if (effectiveOffset.gt(0) || activeAuto != null) {
      settlementKind = "AUTO_OFFSET";
    } else if (due.gt(0)) {
      settlementKind = "DUE";
    } else {
      settlementKind = "IN_TRANSIT";
    }

    return {
      consignmentId: cid,
      consignmentNumber: cn.consignmentNumber,
      branchId: Number(cn.branchId),
      sourceType: cn.sourceType,
      referenceNumber:
        cn.invoiceNumber ?? cn.workOrderNumber ?? cn.onlineOrderNumber ?? null,
      recipientName: cn.recipientName ?? null,
      parcelStatus: cn.parcelStatus,
      dispatchedAt: cn.dispatchedAt,
      courierDeliveredAt: cn.courierDeliveredAt ?? null,
      feeSettledAt: cn.feeSettledAt ?? null,
      deliveryFee: fee.toFixed(2),
      feeEarned: earned.toFixed(2),
      feeOffset: round2(effectiveOffset).toFixed(2),
      feePaid: paid.toFixed(2),
      feeDue: due.toFixed(2),
      remittanceNumber: leg?.remittanceNumber ?? null,
      receiptNumber: cn.payoutVoucherNumber ?? null,
      autoOffsetAmount: activeAuto?.amount ?? "0.00",
      autoOffsetAt: activeAuto?.at ?? null,
      autoOffsetActorName: activeAuto?.actorName ?? null,
      partyBalanceBefore: activeAuto?.before ?? null,
      partyBalanceAfter: activeAuto?.after ?? null,
      settledParcelsCount: activeAuto?.parcelsCount ?? 0,
      settlementKind,
    };
  });

  return {
    rows,
    hasMore,
    nextCursor,
    summary,
  };
}

/** طرود متجر «مع المندوب» (SHIPPED) لجهة — فجوة الرؤية بين القناتين (١٠/٨): عهدة المتجر
 *  تُرفَع عند تأكيد المندوب لا عند الإرسال، فما بيده من طرودٍ لم تُؤكَّد كان غير ظاهر في
 *  أي عهدة أو كشف. القيمة = متبقّي الفاتورة (البضاعة — بعد التمرير الكامل لا تشمل الأجرة). */
export async function getPartyStoreInTransit(partyId: number,
  scopedBranchId?: number | null,
) {
  const db = getDb();
  if (!db) return { count: 0, value: "0.00" };
  const row = (
    await db
      .select({
        count: sql<number>`COUNT(*)`,
        // «ما بيد المندوب» سؤالُ تعرّضٍ ماليّ ⇒ `COLLECTIBLE` (مقصوص): طردٌ دُفِع فيه زائداً
        // لا يجوز أن يُنقص تعرّضَ طردٍ آخر في نفس المجموع. القصُّ كان قائماً أصلاً.
        // ⚠️ ترتيبُ الطرح تبدّل (`total − ret − paid` ⇐ `total − paid − ret`) وهو تجميعيّ على
        // `DECIMAL` فالنتيجة واحدة رقماً برقم. وانتشارُ `NULL` محفوظ: الانضمامُ يساريّ وقد لا
        // تكون فاتورة، و`GREATEST(NULL,0) = NULL` يتجاهله `SUM` — كما كان تماماً.
        value: sql<string>`COALESCE(SUM(${openBalanceExpr({ total: invoices.total, paidAmount: invoices.paidAmount, returnedTotal: invoices.returnedTotal }, "COLLECTIBLE")}), 0)`,
      })
      .from(onlineOrders)
      .leftJoin(invoices, eq(onlineOrders.invoiceId, invoices.id))
      .where(and(
        eq(onlineOrders.deliveryPartyId, partyId),
        eq(currentOnlineOrderStatus, "SHIPPED"),
          scopedBranchId == null
            ? undefined
            : eq(onlineOrders.branchId, scopedBranchId),
        // Instrumented parcels are counted by the consignment path, including invoice-linked history.
        // A cancelled assignment projects back to preparation rather than remaining with the courier.
        sql`${latestOnlineOrderConsignmentId} IS NULL`,
      ))
  )[0];
  return { count: Number(row?.count ?? 0), value: String(row?.value ?? "0.00") };
}

/** كشف حساب جهة توصيل: قيود العهدة (DISPATCH مدين، REMIT/WRITEOFF دائن) + أجور (FEE/FEE_HELD).
 *  ٩/٨: + رقم الفاتورة (كان المرجع يُستخرج من نص الملاحظات بـregex هشّ في الواجهة). */
export async function getDeliveryPartyStatement(
  partyId: number,
  from?: string,
  to?: string,
  scopedBranchId?: number | null,
) {
  const dates = deliveryReportDates(from, to);
  const db = getDb();
  if (!db) return null;
  const party = (
    await db
      .select()
      .from(deliveryParties)
      .where(eq(deliveryParties.id, partyId))
      .limit(1)
  )[0];
  if (!party) return null;
  // ساقا أمانة الأجرة (مراجعة عدائية ٩/٨): قيدُ **القبض** يُكتب لحظة البيع قبل معرفة الجهة
  // (بلا deliveryPartyId) وقيدُ الصرف بعد الإسناد (به) — فلترةُ الجهة وحدها كانت تعرض الصرف
  // بلا قبضه ⇒ «أمانات معلّقة Σ» سالبةٌ متراكمة كاذبة. نضمّ قيود FEE_HELD لفواتير إرساليات
  // الجهة أيضاً (uq_consignment_invoice ⇒ الفاتورة لجهةٍ واحدة، لا ازدواج عبر الجهات).
  const scope = [
    sql`(
      (${accountingEntries.deliveryPartyId} = ${partyId}
        AND ${accountingEntries.entryType} IN ('DELIVERY_DISPATCH','DELIVERY_REMIT','DELIVERY_WRITEOFF','DELIVERY_FEE','DELIVERY_FEE_HELD'))
      OR (${accountingEntries.entryType} = 'DELIVERY_FEE_HELD'
        AND ${accountingEntries.deliveryPartyId} IS NULL
        AND ${accountingEntries.invoiceId} IN (SELECT dc.invoiceId FROM deliveryConsignments dc WHERE dc.partyId = ${partyId}))
    )`,
  ];
  if (scopedBranchId != null)
    scope.push(eq(accountingEntries.branchId, scopedBranchId));
  // Custody entries move this balance; fee/fee-held entries remain visible as separate liabilities.
  const delta = sql<string>`CASE WHEN ${accountingEntries.entryType} = 'DELIVERY_DISPATCH' THEN ${accountingEntries.amount} WHEN ${accountingEntries.entryType} IN ('DELIVERY_REMIT','DELIVERY_WRITEOFF') THEN -${accountingEntries.amount} ELSE 0 END`;
  const balances = (
    await db
      .select({
        openingBalance: sql<string>`COALESCE(SUM(CASE WHEN ${dates.start ? sql`${accountingEntries.entryDate} < ${dates.start}` : sql`FALSE`} THEN ${delta} ELSE 0 END),0)`,
        closingBalance: sql<string>`COALESCE(SUM(CASE WHEN ${dates.endExclusive ? sql`${accountingEntries.entryDate} < ${dates.endExclusive}` : sql`TRUE`} THEN ${delta} ELSE 0 END),0)`,
        currentBalance: sql<string>`COALESCE(SUM(${delta}),0)`,
      })
      .from(accountingEntries)
      .where(and(...scope))
  )[0];
  const conds = [...scope];
  if (dates.start) conds.push(gte(accountingEntries.entryDate, dates.start));
  if (dates.endExclusive) conds.push(lt(accountingEntries.entryDate, dates.endExclusive));
  const entries = await db
    .select({
      id: accountingEntries.id,
      type: accountingEntries.entryType,
      amount: accountingEntries.amount,
      entryDate: accountingEntries.entryDate,
      notes: accountingEntries.notes,
      invoiceId: accountingEntries.invoiceId,
      invoiceNumber: invoices.invoiceNumber,
      receiptId: accountingEntries.receiptId,
    })
    .from(accountingEntries)
    .leftJoin(invoices, eq(accountingEntries.invoiceId, invoices.id))
    .where(and(...conds))
    .orderBy(accountingEntries.id);
  const periodTotals = { debit: money(0), credit: money(0) };
  for (const entry of entries) {
    if (
      entry.type !== "DELIVERY_DISPATCH" &&
      entry.type !== "DELIVERY_REMIT" &&
      entry.type !== "DELIVERY_WRITEOFF"
    )
      continue;
    const movement =
      entry.type === "DELIVERY_DISPATCH"
        ? money(entry.amount)
        : money(entry.amount).neg();
    if (movement.gte(0)) periodTotals.debit = periodTotals.debit.plus(movement);
    else periodTotals.credit = periodTotals.credit.minus(movement);
  }
  const shopFees = await listPartyShopFeeMovements(partyId, {
    from,
    to,
    summaryOnly: true,
    scopedBranchId,
  });
  return {
    party: { name: party.name, partyType: party.partyType, phone: party.phone },
    scopedBranchId: scopedBranchId ?? null,
    currentBalance:
      scopedBranchId == null
        ? party.currentBalance
        : String(balances?.currentBalance ?? "0.00"),
    openingBalance: round2(money(balances?.openingBalance ?? "0")).toFixed(2),
    closingBalance: round2(money(balances?.closingBalance ?? "0")).toFixed(2),
    debitTotal: round2(periodTotals.debit).toFixed(2),
    creditTotal: round2(periodTotals.credit).toFixed(2),
    shopFeeSummary: shopFees.summary,
    entries,
  };
}

export async function getDeliveryPartyFinancials(partyId: number, pages: { ledger?: DeliveryListPage; allocations?: DeliveryListPage; events?: DeliveryListPage } = {},
  scopedBranchId?: number | null,
) {
  const db = getDb();
  if (!db) return null;
  const party = (await db.select({ id: deliveryParties.id, name: deliveryParties.name }).from(deliveryParties).where(eq(deliveryParties.id, partyId)).limit(1))[0];
  if (!party) return null;
  const ledgerLimit = resolvePageLimit(pages.ledger?.limit ?? 300);
  const allocationsLimit = resolvePageLimit(pages.allocations?.limit ?? 300);
  const eventsLimit = resolvePageLimit(pages.events?.limit ?? 300);
  const ledgerCursor = pages.ledger?.cursor;
  const allocationsCursor = pages.allocations?.cursor;
  const eventsCursor = pages.events?.cursor;
  const [summary, ledgerRows, allocationsRows, eventsRows] = await Promise.all([
    getDeliveryFinancialSummary(partyId, undefined, scopedBranchId),
    db.select({
      id: deliveryLedgerEntries.id,
      eventKey: deliveryLedgerEntries.eventKey,
      consignmentId: deliveryLedgerEntries.consignmentId,
      remittanceId: deliveryLedgerEntries.remittanceId,
      branchId: deliveryLedgerEntries.branchId,
      entryType: deliveryLedgerEntries.entryType,
      amount: deliveryLedgerEntries.amount,
      notes: deliveryLedgerEntries.notes,
      occurredAt: deliveryLedgerEntries.occurredAt,
    }).from(deliveryLedgerEntries)
      .where(and(eq(deliveryLedgerEntries.partyId, partyId),
          scopedBranchId == null
            ? undefined
            : eq(deliveryLedgerEntries.branchId, scopedBranchId), ledgerCursor != null ? lt(deliveryLedgerEntries.id, ledgerCursor) : undefined))
      .orderBy(desc(deliveryLedgerEntries.id)).limit(ledgerLimit + 1),
    db.select({
      id: deliveryRemittanceLines.id,
      remittanceId: deliveryRemittanceLines.remittanceId,
      remittanceNumber: deliveryRemittances.remittanceNumber,
      consignmentId: deliveryRemittanceLines.consignmentId,
      consignmentNumber: deliveryConsignments.consignmentNumber,
      grossApplied: deliveryRemittanceLines.grossApplied,
      feeOffset: deliveryRemittanceLines.feeOffset,
      cashReceived: deliveryRemittanceLines.cashReceived,
      writtenOffAmount: deliveryRemittanceLines.writtenOffAmount,
      createdAt: deliveryRemittanceLines.createdAt,
    }).from(deliveryRemittanceLines)
      .innerJoin(deliveryConsignments, eq(deliveryConsignments.id, deliveryRemittanceLines.consignmentId))
      .innerJoin(deliveryRemittances, eq(deliveryRemittances.id, deliveryRemittanceLines.remittanceId))
      .where(and(eq(deliveryConsignments.partyId, partyId),
          scopedBranchId == null
            ? undefined
            : and(
                eq(deliveryConsignments.branchId, scopedBranchId),
                eq(deliveryRemittances.branchId, scopedBranchId),
              ), allocationsCursor != null ? lt(deliveryRemittanceLines.id, allocationsCursor) : undefined))
      .orderBy(desc(deliveryRemittanceLines.id)).limit(allocationsLimit + 1),
    db.select({
      id: deliveryEvents.id,
      consignmentId: deliveryEvents.consignmentId,
      eventType: deliveryEvents.eventType,
      fromParcelStatus: deliveryEvents.fromParcelStatus,
      toParcelStatus: deliveryEvents.toParcelStatus,
      fromMoneyStatus: deliveryEvents.fromMoneyStatus,
      toMoneyStatus: deliveryEvents.toMoneyStatus,
      occurredAt: deliveryEvents.occurredAt,
    }).from(deliveryEvents)
      .innerJoin(deliveryConsignments, eq(deliveryConsignments.id, deliveryEvents.consignmentId))
      .where(and(eq(deliveryConsignments.partyId, partyId),
          scopedBranchId == null
            ? undefined
            : eq(deliveryConsignments.branchId, scopedBranchId), eventsCursor != null ? lt(deliveryEvents.id, eventsCursor) : undefined))
      .orderBy(desc(deliveryEvents.id)).limit(eventsLimit + 1),
  ]);
  const ledger = buildPageResult(ledgerRows.map((r) => ({ ...r, id: Number(r.id) })), ledgerLimit);
  const allocations = buildPageResult(allocationsRows.map((r) => ({ ...r, id: Number(r.id) })), allocationsLimit);
  const events = buildPageResult(eventsRows.map((r) => ({ ...r, id: Number(r.id) })), eventsLimit);
  return { party, summary, ledger, allocations, events,
    scopedBranchId: scopedBranchId ?? null,
  };
}

/**
 * **الخطّ الزمنيّ الكامل لإرسالية** (٢٢/٨) — شاشة «قصّة الطرد»: الصفُّ المفصّل + أحداثُه
 * بترتيب وقوعها + قيودُ دفتر التوصيل الخاصّة به، بنداءٍ واحد.
 *
 * لماذا: تشخيصُ طردٍ جامد («مُسنَد منذ ١٢ يوماً — ماذا جرى له؟») كان يتطلّب مطاردة أربعة
 * جداول يدوياً، فلا أحد يفعلها. وكلُّ حدثٍ هنا يحمل اسم فاعله وpayload بمصدر سلطته
 * (بوّابة مندوب / كشف شركة / فعل موظّف) — وهو الأثر الذي يُراجَع عند أيّ خلاف.
 */
export async function getConsignmentTimeline(consignmentId: number) {
  const db = getDb();
  if (!db) return null;
  const consignment = (
    await db
      .select({
        id: deliveryConsignments.id,
        consignmentNumber: deliveryConsignments.consignmentNumber,
        branchId: deliveryConsignments.branchId,
        partyId: deliveryConsignments.partyId,
        partyName: deliveryParties.name,
        partyType: deliveryParties.partyType,
        partyHasPortal: partyHasPortalSql,
        assignedUserId: deliveryConsignments.assignedUserId,
        driverName: users.name,
        // الحالات الثلاث معاً — الإغلاق والطرد والمال مستقلّة ولا يُشتقّ بعضها من بعض.
        status: deliveryConsignments.status,
        parcelStatus: deliveryConsignments.parcelStatus,
        moneyStatus: deliveryConsignments.moneyStatus,
        codAmount: deliveryConsignments.codAmount,
        codClaimVersion: deliveryConsignments.codClaimVersion,
        collectCreditOnDelivery: consignmentCreditCollectionSql,
        invoicePaymentMode: invoices.paymentMode,
        invoiceTotal: invoices.total,
        invoiceReturnedTotal: invoices.returnedTotal,
        partialReturnReceived: partialReturnReceivedSql(),
        invoiceRemainingAmount: openBalanceExpr({ total: invoices.total, paidAmount: invoices.paidAmount, returnedTotal: invoices.returnedTotal }),
        collectedAmount: deliveryConsignments.collectedAmount,
        counterSettledAmount: deliveryConsignments.counterSettledAmount,
        deliveryFee: deliveryConsignments.deliveryFee,
        feeCollection: deliveryConsignments.feeCollection,
        feeSettledAt: deliveryConsignments.feeSettledAt,
        address: sql<string | null>`COALESCE(${deliveryConsignments.deliveryAddress}, ${workOrders.deliveryAddress})`,
        recipientName: deliveryConsignments.recipientName,
        recipientPhone: deliveryConsignments.recipientPhone,
        customerName: customers.name,
        dispatchedAt: deliveryConsignments.dispatchedAt,
        courierDeliveredAt: deliveryConsignments.courierDeliveredAt,
        settledAt: deliveryConsignments.settledAt,
        sourceType: deliveryConsignments.sourceType,
        sourceId: deliveryConsignments.sourceId,
        invoiceId: deliveryConsignments.invoiceId,
        fulfillmentRequestId: deliveryConsignments.fulfillmentRequestId,
        aftercareExecutionId: deliveryConsignments.aftercareExecutionId,
        invoiceNumber: invoices.invoiceNumber,
        workOrderId: sql<number | null>`COALESCE(${deliveryConsignments.workOrderId}, ${woByInv.id})`,
        orderNumber: sql<string | null>`COALESCE(${workOrders.orderNumber}, ${woByInv.orderNumber})`,
        failureReason: deliveryConsignments.failureReason,
        returnDeclaredAt: deliveryConsignments.returnDeclaredAt,
        returnDeclaredBy: deliveryConsignments.returnDeclaredBy,
        returnDeclaredReason: deliveryConsignments.returnDeclaredReason,
        remittanceId: deliveryConsignments.remittanceId,
        remittanceNumber: deliveryRemittances.remittanceNumber,
        externalTrackingRef: deliveryConsignments.externalTrackingRef,
      })
      .from(deliveryConsignments)
      .leftJoin(deliveryParties, eq(deliveryParties.id, deliveryConsignments.partyId))
      .leftJoin(users, eq(users.id, deliveryConsignments.assignedUserId))
      .leftJoin(invoices, eq(invoices.id, deliveryConsignments.invoiceId))
      .leftJoin(workOrders, eq(workOrders.id, deliveryConsignments.workOrderId))
      .leftJoin(woByInv, woByInvJoinCondition)
      .leftJoin(customers, eq(customers.id, deliveryConsignments.endCustomerId))
      .leftJoin(deliveryRemittances, eq(deliveryRemittances.id, deliveryConsignments.remittanceId))
      .where(eq(deliveryConsignments.id, consignmentId))
      .limit(1)
  )[0];
  if (!consignment) return null;
  const [events, ledger] = await Promise.all([
    db
      .select({
        id: deliveryEvents.id,
        eventType: deliveryEvents.eventType,
        fromParcelStatus: deliveryEvents.fromParcelStatus,
        toParcelStatus: deliveryEvents.toParcelStatus,
        fromMoneyStatus: deliveryEvents.fromMoneyStatus,
        toMoneyStatus: deliveryEvents.toMoneyStatus,
        payload: deliveryEvents.payload,
        actorUserId: deliveryEvents.actorUserId,
        actorName: users.name,
        occurredAt: deliveryEvents.occurredAt,
      })
      .from(deliveryEvents)
      .leftJoin(users, eq(users.id, deliveryEvents.actorUserId))
      .where(eq(deliveryEvents.consignmentId, consignmentId))
      // تصاعدياً بوقت الوقوع (والمعرّف يفصل التعادل داخل الثانية الواحدة) — قراءة قصّةٍ لا سجلّ.
      .orderBy(deliveryEvents.occurredAt, deliveryEvents.id),
    db
      .select({
        id: deliveryLedgerEntries.id,
        eventKey: deliveryLedgerEntries.eventKey,
        entryType: deliveryLedgerEntries.entryType,
        amount: deliveryLedgerEntries.amount,
        remittanceId: deliveryLedgerEntries.remittanceId,
        branchId: deliveryLedgerEntries.branchId,
        notes: deliveryLedgerEntries.notes,
        occurredAt: deliveryLedgerEntries.occurredAt,
      })
      .from(deliveryLedgerEntries)
      .where(eq(deliveryLedgerEntries.consignmentId, consignmentId))
      .orderBy(deliveryLedgerEntries.occurredAt, deliveryLedgerEntries.id),
  ]);
  return { consignment, events, ledger };
}

/**
 * **كشف التزامات الجهات** (٢٢/٨) — صفٌّ لكل جهةٍ نشطة عليها التزامٌ قائم: إرساليات مفتوحة،
 * أو تعرّض تحصيلٍ حيّ، أو أجور مستحقّة، أو عهدة نقدية لم تُورَّد.
 *
 * لماذا: المتابعة كانت تتطلّب فتح كل جهةٍ على حدة، فلا أحد يرى أنّ جهةً بعينها تراكم عليها
 * ٧٩ طرداً منذ أسبوعين. هنا لوحة المطاردة: الأقدمُ التزاماً أولاً، وhasPortal يحدّد أسلوب
 * المطالبة (ننتظر بوّابتها أم ندخل كشفها بأنفسنا).
 *
 * عزل الفرع على **الإرساليات والتوريدات** (الجهة المشتركة branchId=NULL تظهر لكل فرعٍ
 * بالتزامات فرعه وحدها)؛ أمّا `currentBalance` فرصيدُ الجهة الكلّي — عهدةُ النقد لا تتجزّأ
 * فرعياً في العمود المخزَّن، وقصُّها هنا كان سيُخفي عهدةً حقيقية عن كل الشاشات الفرعية.
 */
export async function listPartyObligations(branchId: number | null) {
  const db = getDb();
  if (!db) return [];
  const cnBranch = branchId == null ? sql`` : sql` AND dc.branchId = ${branchId}`;
  const rmBranch = branchId == null ? sql`` : sql` AND dr.branchId = ${branchId}`;
  const openScope = sql`FROM deliveryConsignments dc
    WHERE dc.partyId = ${deliveryParties.id}
      AND dc.consignmentStatus IN ('DISPATCHED', 'PARTIAL')${cnBranch}`;
  /**
   * ⚠️ فخّ Drizzle حاسم (اكتُشف ٢٣/٨): `${deliveryParties.id}` **داخل قالبٍ خامّ يُبنى
   * مباشرةً في `.select({...})`** يُترجَم إلى `` `id` `` بلا تأهيلٍ بالجدول. في subquery
   * له عمودٌ اسمه `id` (كل جدولٍ عندنا)، يربطه MySQL بالجدول الداخليّ فيصير المعنى
   * «id الصفّ يساوي id الصفّ» ⇒ صفر مطابقاتٍ دائماً. الحلّ **الوحيد المُثبَت**: بناء
   * القالب كـ`sql\`\`` مستقلّ (كـ`openScope`) ثمّ إسنادُه بـ`${scope}` في التعبير الأمّ —
   * عندئذٍ يُترجَم المرجع إلى `` `deliveryParties`.`id` `` (مؤهَّلاً). أُثبت الفرق بمخرج
   * SQL في نفس الجلسة: openScope مؤهَّل، وقالبٌ مباشرٌ بنفس المرجع غير مؤهَّل.
   */
  const awaitingCustodyScope = sql`FROM deliveryConsignments dc
    WHERE dc.partyId = ${deliveryParties.id}${cnBranch}
      AND (SELECT COALESCE(SUM(CASE
          WHEN dle.entryType = 'COD_COLLECTED' THEN dle.amount
          WHEN dle.entryType IN ('COD_REMITTED','COD_RETURNED','COD_WRITTEN_OFF') THEN -dle.amount
          ELSE 0 END), 0)
        FROM deliveryLedgerEntries dle
        WHERE dle.consignmentId = dc.id
          AND ${effectiveDeliveryLedgerEntrySql("dle")}
          AND dle.entryType IN ('COD_COLLECTED','COD_REMITTED','COD_RETURNED','COD_WRITTEN_OFF')
      ) > 0`;
  const rows = await db
    .select({
      partyId: deliveryParties.id,
      name: deliveryParties.name,
      partyType: deliveryParties.partyType,
      currentBalance: deliveryParties.currentBalance,
      /** إرساليات الإغلاق المفتوح (DISPATCHED/PARTIAL) — عدّاد المطاردة الرئيس. */
      openCount: sql<number>`(SELECT COUNT(*) ${openScope})`,
      /**
       * ٢٣/٨ — **سُلِّم — نقدٌ بيد الجهة بانتظار التوريد** (تصويب Codex P1 #2):
       * عدّاد الجسر بين «تم التسليم» و«التسوية». المصدر الحاكم **دفترُ التوصيل**، لا حالةُ
       * الطرد: تسليمٌ بلا تحصيل (staffConfirm بدلياً=0، أو تسليمٌ جزئيّ مورَّد كاملاً)
       * يُبقي `parcelStatus=DELIVERED` بلا أيّ عهدةٍ بيد الجهة — عدّه «بيد الجهة» كذبٌ
       * يُوجِّه التسويةَ نحو تحصيلٍ غير موجود.
       *
       * الصيغة: للإرسالية عهدةٌ حيّةٌ إن كان
       *   `SUM(COD_COLLECTED) − SUM(COD_REMITTED + COD_RETURNED + COD_WRITTEN_OFF) > 0`.
       * لتفصيل فخّ Drizzle الذي يحتّم إسناد الـscope عبر `${awaitingCustodyScope}` بدل بنائه
       * مباشرةً هنا: راجع التعليق فوق `awaitingCustodyScope` أعلاه.
       */
      deliveredAwaitingRemitCount: sql<number>`(SELECT COUNT(*) ${awaitingCustodyScope})`,
      /**
       * Σ المتبقّي الحيّ (codAmount − collectedAmount − counterSettledAmount مقصوصاً عند
       * صفر)، مستثنىً منه المُعلَنُ رجوعُه — نفس صيغة codDue في «قيد التوصيل» صفّاً صفّاً،
       * كي لا تتناقض اللوحتان على نفس الطرد.
       */
      codDueTotal: sql<string>`(SELECT COALESCE(SUM(CASE WHEN dc.returnDeclaredAt IS NOT NULL THEN 0
        ELSE GREATEST(CAST(dc.codAmount AS DECIMAL(15,2))
          - CAST(dc.collectedAmount AS DECIMAL(15,2))
          - CAST(dc.counterSettledAmount AS DECIMAL(15,2))
          - (SELECT COALESCE(SUM(CASE WHEN dle.entryType = 'SHORTFALL_ASSIGNED' THEN dle.amount WHEN dle.entryType = 'SHORTFALL_SETTLED' THEN -dle.amount ELSE 0 END),0) FROM deliveryLedgerEntries dle WHERE dle.consignmentId = dc.id AND ${effectiveDeliveryLedgerEntrySql("dle")}), 0) END), 0) ${openScope})`,
      /** عمر أقدم إرسالية مفتوحة بالساعات — محور «الأقدم أولاً». NULL = لا مفتوح. */
      oldestOpenAgeHours: sql<number | null>`(SELECT TIMESTAMPDIFF(HOUR, MIN(dc.dispatchedAt), NOW()) ${openScope})`,
      /**
       * Σ الأجور المستحقّة من دفتر التوصيل — نفس صيغة `feeDue` في listOpenConsignments
       * (FEE_EARNED − FEE_REFUNDED − FEE_PAID − FEE_OFFSET، مقصوصةً عند صفر لكل إرسالية
       * DELIVERED) كي يطابق المجموعُ هنا مجموعَ الصفوف هناك.
       */
      feeDueTotal: sql<string>`(SELECT COALESCE(SUM(GREATEST((
          SELECT COALESCE(SUM(CASE
            WHEN dle.entryType = 'FEE_EARNED' THEN dle.amount
            WHEN dle.entryType = 'FEE_REFUNDED' THEN -dle.amount
            WHEN dle.entryType IN ('FEE_PAID', 'FEE_OFFSET') THEN -dle.amount
            ELSE 0 END), 0)
          FROM deliveryLedgerEntries dle WHERE dle.consignmentId = dc.id AND ${effectiveDeliveryLedgerEntrySql("dle")}
        ), 0)), 0)
        FROM deliveryConsignments dc
        WHERE dc.partyId = ${deliveryParties.id}
          AND (dc.sourceType = 'AFTERCARE_EXECUTION' OR ${shipmentFeeDeliveryProvenExpr({ id: sql`dc.id`, partyId: sql`dc.partyId`, branchId: sql`dc.branchId`, parcelStatus: sql`dc.parcelStatus` })})${cnBranch})`,
      /**
       * Slice DFP1 (٣٠/٨/٢٦، P1 #2) — عمودان جديدان يفكّان codDueTotal إلى مسؤوليّتين دلالياً منفصلتين
       * (نصّ المالك المُغلَق: «٤ أعمدة منفصلة» — الأول من العمود القائم currentBalance، والثاني والثالث
       * هنا، والرابع feeDueTotal القائم). المرجع الوحيد للتسميات والحساب: `shared/partyExposure.ts`.
       *
       *   parcelsInTransitAmount   = Σ codAmount للطرود ASSIGNED / OUT_FOR_DELIVERY (بضاعةٌ خرجت لم تصل)
       *   deliveredUncollectedAmount = Σ (codAmount − collectedAmount − counterSettledAmount)>0
       *                                للطرود DELIVERED مع moneyStatus ∈ (UNSETTLED, PARTIAL)
       *                                (سُلِّم بلا قبضٍ كامل — خطرٌ أعلى من «بالطريق»).
       *
       * لماذا لم يُشتَق codDueTotal بجمعهما: `codDueTotal` القائم يستعمل openScope
       * (`consignmentStatus IN DISPATCHED/PARTIAL`) وهو مخصَّص للنظرة المُوحَّدة «كل ما ليس مغلقاً».
       * التقسيم البصريّ للمالك يقيس **parcelStatus** لا consignmentStatus — دلاليّاً مختلف: طردٌ
       * DELIVERED بحالة إغلاق PARTIAL يقع في «سُلِّم لم يُحصَّل»، وطردٌ ASSIGNED بحالة إغلاق DISPATCHED
       * في «بالطريق». نبقي codDueTotal كما هو (لا كسر واجهةٍ عبر ٢٠+ مستهلك).
       */
      // م١ (PR-3): عمودا التعرّض (٢ و٣) لم يعودا SQL هنا — يُحسبان بعد الجلب بالدالّة النقيّة
      // `computePartyExposure` من `loadPartyExposureInputsTx` (نفس الفرع `cnBranch`) — انظر أسفل الدالّة.
      lastRemittanceAt: sql<Date | null>`(SELECT MAX(dr.receivedAt) FROM deliveryRemittances dr
        WHERE dr.partyId = ${deliveryParties.id}${rmBranch})`,
      hasPortal: sql<number>`(
        EXISTS (SELECT 1 FROM deliveryPartyMembers dpm
          WHERE dpm.partyId = ${deliveryParties.id} AND dpm.isActive = 1)
        OR ${deliveryParties.userId} IS NOT NULL
      )`,
    })
    .from(deliveryParties)
    .where(and(
      // ٢٢/٨ (Codex P2 #5): جهةٌ عُطِّلت وعليها التزامٌ ماليّ حيّ (أجور مستحقة/عهدة/طرود مفتوحة)
      // كانت تختفي من هذه القائمة — وهي **الواجهة الوحيدة** لصرف الأجور المجمّع والتسوية،
      // فالالتزامُ يبقى بلا مسارٍ للأداء. نُبقيها إن كان `isActive=1` **أو** عليها التزامٌ حيّ.
      // (الحارس التشغيليّ يمنع الإسناد لجهةٍ معطَّلة أصلاً، فلا خطرَ نمو الالتزامات هنا.)
      or(
        eq(deliveryParties.isActive, true),
        sql`EXISTS (SELECT 1 FROM deliveryConsignments dc
          WHERE dc.partyId = ${deliveryParties.id}
            AND dc.consignmentStatus IN ('DISPATCHED', 'PARTIAL'))`,
        sql`CAST(${deliveryParties.currentBalance} AS DECIMAL(15,2)) > 0`,
          // Historical fees remain payable even when a company is inactive and owns no parcels.
          sql`EXISTS (SELECT 1 FROM deliveryLedgerEntries dle WHERE dle.partyId = ${deliveryParties.id} AND dle.entryType IN ('FEE_EARNED','FEE_REFUNDED','FEE_PAID','FEE_OFFSET'))`,
        ),
      // رؤية الجهة نفسها كرؤية بقية الوحدة: المملوكة لفرعٍ تظهر في فرعها وحده، والمشتركة
      // (branchId=NULL) تظهر لكل فرعٍ — بالتزامات ذلك الفرع (الشروط المترابطة أعلاه).
      branchId == null
        ? undefined
        : or(isNull(deliveryParties.branchId), eq(deliveryParties.branchId, branchId)),
    ));
  // «عليها التزام» = إرسالية مفتوحة أو أجرة مستحقّة أو عهدة قائمة. الفلترة والفرز في الذاكرة
  // عمداً: جهات التوصيل بالعشرات، وHAVING كان سيكرّر الاستعلامات المترابطة الثلاثة حرفياً.
  const exposureInputs = await loadScopedPartyExposureInputsTx(
    db as unknown as Parameters<typeof loadScopedPartyExposureInputsTx>[0],
    rows.map((r) => Number(r.partyId)),
    branchId,
  );
  const scopedRows = rows.map((r) => {
    const input = exposureInputs.get(Number(r.partyId));
    const exposure = computePartyExposure({
      cashInHand: input?.cashInHandLedger ?? "0.00",
      parcels: input?.parcels ?? [],
      ledger: input?.ledger ?? [],
    });
    return {
      ...r,
      currentBalance:
        branchId == null
          ? r.currentBalance
          : (input?.cashInHandLedger ?? "0.00"),
      feeDueTotal: exposure.feesOwedToThem,
    };
  });
  const kept = scopedRows
    .filter((r) =>
      Number(r.openCount) > 0
      || money(r.feeDueTotal ?? "0").gt(0)
      || money(r.currentBalance ?? "0").gt(0),
    )
    .sort((a, b) => Number(b.oldestOpenAgeHours ?? -1) - Number(a.oldestOpenAgeHours ?? -1));
  // م١ (PR-3): أعمدة التعرّض من **الدالّة النقيّة** (كانت SQL موازيةً لـ`parties.ts` انحرفت عنها).
  const keptPartyIds = kept.map((r) => Number(r.partyId));
  const openParcelRows =
    keptPartyIds.length > 0
      ? await db
          .select({
            id: deliveryConsignments.id,
            partyId: deliveryConsignments.partyId,
            invoiceId: deliveryConsignments.invoiceId,
            fulfillmentRequestId: deliveryConsignments.fulfillmentRequestId,
            status: deliveryConsignments.status,
            parcelStatus: deliveryConsignments.parcelStatus,
            moneyStatus: deliveryConsignments.moneyStatus,
            returnDeclaredAt: deliveryConsignments.returnDeclaredAt,
          })
          .from(deliveryConsignments)
          .where(
            and(
              inArray(deliveryConsignments.partyId, keptPartyIds),
              branchId == null
                ? undefined
                : eq(deliveryConsignments.branchId, branchId),
              inArray(deliveryConsignments.status, ["DISPATCHED", "PARTIAL"]),
              notInArray(deliveryConsignments.parcelStatus, [
                "CANCELLED",
                "RETURNED",
              ]),
              isNull(deliveryConsignments.returnDeclaredAt),
            ),
          )
      : [];
  const openParcelExtras = await loadConsignmentExtraChargesSummaryMap(
    db,
    openParcelRows,
  );
  const partyExtraTotals = new Map<
    number,
    { all: Decimal; inTransit: Decimal; deliveredUncollected: Decimal }
  >();
  for (const pRow of openParcelRows) {
    const unattached =
      openParcelExtras.get(Number(pRow.id))?.unattachedExtraUnpaid ?? money(0);
    if (unattached.lte(0)) continue;
    const pid = Number(pRow.partyId);
    const entry = partyExtraTotals.get(pid) ?? {
      all: money(0),
      inTransit: money(0),
      deliveredUncollected: money(0),
    };
    entry.all = entry.all.plus(unattached);
    if ((PARCEL_IN_TRANSIT_STATUSES as readonly string[]).includes(pRow.parcelStatus)) {
      entry.inTransit = entry.inTransit.plus(unattached);
    }
    if (
      pRow.parcelStatus === "DELIVERED" &&
      (pRow.moneyStatus === "UNSETTLED" || pRow.moneyStatus === "PARTIAL")
    ) {
      entry.deliveredUncollected = entry.deliveredUncollected.plus(unattached);
    }
    partyExtraTotals.set(pid, entry);
  }
  const cashSource = deliveryCashSource();
  return kept.map((r) => {
    const inputs = exposureInputs.get(Number(r.partyId));
    const partyExtra = partyExtraTotals.get(Number(r.partyId));
    const cashInHandStored = round2(money(r.currentBalance ?? "0")).toFixed(2);
    const cashInHandLedger = inputs?.cashInHandLedger ?? "0.00";
    const exposure = computePartyExposure({
      cashInHand: cashSource === "ledger" ? cashInHandLedger : cashInHandStored,
      parcels: inputs?.parcels ?? [],
      ledger: inputs?.ledger ?? [],
    });
    return {
      partyId: Number(r.partyId),
      name: r.name,
      partyType: r.partyType,
      currentBalance: String(r.currentBalance ?? "0.00"),
      openCount: Number(r.openCount ?? 0),
      deliveredAwaitingRemitCount: Number(r.deliveredAwaitingRemitCount ?? 0),
      codDueTotal: round2(
        money(r.codDueTotal ?? "0.00").plus(partyExtra?.all ?? 0),
      ).toFixed(2),
      oldestOpenAgeHours: r.oldestOpenAgeHours == null ? null : Number(r.oldestOpenAgeHours),
      feeDueTotal: String(r.feeDueTotal ?? "0.00"),
      lastRemittanceAt: r.lastRemittanceAt ?? null,
      hasPortal: Number(r.hasPortal ?? 0) > 0,
      // Slice DFP1 (٣٠/٨/٢٦) — أعمدة المسؤوليّة (٢ و٣ من partyExposure) — م١: من الدالّة النقيّة.
      parcelsInTransitAmount: round2(
        money(exposure.parcelsInTransit).plus(partyExtra?.inTransit ?? 0),
      ).toFixed(2),
      deliveredUncollectedAmount: round2(
        money(exposure.deliveredUncollected).plus(
          partyExtra?.deliveredUncollected ?? 0,
        ),
      ).toFixed(2),
      // م١ (PR-3) — الطرح الظلّيّ: المصدران معاً وفرقهما.
      cashInHandLedger: round2(
        money(cashInHandLedger).minus(money(exposure.shortfallOwed)),
      ).toFixed(2),
      cashInHandStored: round2(
        money(cashInHandStored).minus(money(exposure.shortfallOwed)),
      ).toFixed(2),
      cashInHandDrift: round2(money(cashInHandLedger).minus(money(cashInHandStored))).toFixed(2),
      shortfallOwedAmount: exposure.shortfallOwed,
    };
  });
}

/**
 * Slice DFP1 (٣٠/٨/٢٦) — الجهات المتأخّرة (SLA عليها طرودٌ مفتوحة تجاوزت `maxOpenParcelAgeDays`).
 *
 * الغرض: قسم «الجهات المتأخّرة» على لوحة التوصيل — تلقائيّاً يُظهر للمالك/المدير الجهات التي
 * تراكمت عليها طرودٌ بلا توريد، فيتّخذ قراراً (مكالمة، إنذار، إيقاف). قرارُ المالك ٣٠/٨: هذه
 * قائمةٌ اطّلاعيّة (السطرُ يفشل إسنادَ جديد كاملاً — لا حاجة لضغطة زرّ من المدير).
 *
 * الاستعلام يُعيد لكلّ جهةٍ متأخّرة: staleCount، أقدم طرد بالأيّام، مجموع المتبقّي المتأخّر —
 * كافٍ لصفٍّ عمليّ يوجّه إلى صفحة الجهة لتصفية طرودها القديمة.
 */
export async function listStaleParties(branchId: number | null) {
  const db = getDb();
  if (!db) return [];
  const cnBranch = branchId == null ? sql`` : sql` AND dc.branchId = ${branchId}`;
  const rows = await db
    .select({
      partyId: deliveryParties.id,
      name: deliveryParties.name,
      partyType: deliveryParties.partyType,
      maxOpenParcelAgeDays: deliveryParties.maxOpenParcelAgeDays,
      // عددُ الطرود المفتوحة الأقدم من عتبة الجهة.
      staleParcelCount: sql<number>`(SELECT COUNT(*)
        FROM deliveryConsignments dc
        WHERE dc.partyId = ${deliveryParties.id}${cnBranch}
          AND dc.dispatchedAt IS NOT NULL
          AND TIMESTAMPDIFF(DAY, dc.dispatchedAt, NOW()) > ${deliveryParties.maxOpenParcelAgeDays}
          AND dc.consignmentStatus IN ('DISPATCHED', 'PARTIAL')
          AND dc.returnDeclaredAt IS NULL
          AND dc.moneyStatus IN ('UNSETTLED', 'PARTIAL')
          AND dc.parcelStatus NOT IN ('RETURNED', 'CANCELLED'))`,
      // عمرُ أقدم طرد متأخّر بالأيّام — للفرز والعرض.
      oldestParcelAgeDays: sql<number | null>`(SELECT MAX(TIMESTAMPDIFF(DAY, dc.dispatchedAt, NOW()))
        FROM deliveryConsignments dc
        WHERE dc.partyId = ${deliveryParties.id}${cnBranch}
          AND dc.dispatchedAt IS NOT NULL
          AND TIMESTAMPDIFF(DAY, dc.dispatchedAt, NOW()) > ${deliveryParties.maxOpenParcelAgeDays}
          AND dc.consignmentStatus IN ('DISPATCHED', 'PARTIAL')
          AND dc.returnDeclaredAt IS NULL
          AND dc.moneyStatus IN ('UNSETTLED', 'PARTIAL')
          AND dc.parcelStatus NOT IN ('RETURNED', 'CANCELLED'))`,
      // مجموع القيمة المُعرَّضة على الطرود المتأخّرة (بضاعةٌ + نقدٌ لم يُورَّد).
      staleTotalAmount: sql<string>`(SELECT COALESCE(SUM(GREATEST(
          CAST(dc.codAmount AS DECIMAL(15,2))
          - CAST(dc.collectedAmount AS DECIMAL(15,2))
          - CAST(dc.counterSettledAmount AS DECIMAL(15,2))
          - COALESCE((SELECT SUM(CASE WHEN dl.entryType = 'SHORTFALL_ASSIGNED' THEN CAST(dl.amount AS DECIMAL(15,2)) WHEN dl.entryType = 'SHORTFALL_SETTLED' THEN -CAST(dl.amount AS DECIMAL(15,2)) ELSE 0 END) FROM ${deliveryLedgerEntries} dl WHERE dl.consignmentId = dc.id AND dl.entryType IN ('SHORTFALL_ASSIGNED', 'SHORTFALL_SETTLED')), 0), 0)), 0)
        FROM deliveryConsignments dc
        WHERE dc.partyId = ${deliveryParties.id}${cnBranch}
          AND dc.dispatchedAt IS NOT NULL
          AND TIMESTAMPDIFF(DAY, dc.dispatchedAt, NOW()) > ${deliveryParties.maxOpenParcelAgeDays}
          AND dc.consignmentStatus IN ('DISPATCHED', 'PARTIAL')
          AND dc.returnDeclaredAt IS NULL
          AND dc.moneyStatus IN ('UNSETTLED', 'PARTIAL')
          AND dc.parcelStatus NOT IN ('RETURNED', 'CANCELLED'))`,
    })
    .from(deliveryParties)
    .where(
      branchId == null
        ? undefined
        : or(isNull(deliveryParties.branchId), eq(deliveryParties.branchId, branchId)),
    );
  return rows
    .filter((r) => Number(r.staleParcelCount ?? 0) > 0)
    .sort((a, b) => Number(b.oldestParcelAgeDays ?? 0) - Number(a.oldestParcelAgeDays ?? 0))
    .map((r) => ({
      partyId: Number(r.partyId),
      name: r.name,
      partyType: r.partyType as "INDIVIDUAL" | "COMPANY",
      maxOpenParcelAgeDays: Number(r.maxOpenParcelAgeDays ?? 7),
      staleParcelCount: Number(r.staleParcelCount ?? 0),
      oldestParcelAgeDays: r.oldestParcelAgeDays == null ? 0 : Number(r.oldestParcelAgeDays),
      staleTotalAmount: String(r.staleTotalAmount ?? "0.00"),
    }));
}

// ش١ (٥/٨): listReceptionInvoiceQueue انتقلت إلى server/services/reception/queries.ts
// (بترقيم keyset وفلاتر) — حُذفت هنا مع نقطة نهايتها (حارس check:orphans).

export interface PredictiveConsignmentItem {
  id: number;
  consignmentNumber: string;
  externalTrackingRef: string | null;
  sourceType?: string | null;
  sourceId?: number | null;
  fulfillmentRequestId?: number | null;
  aftercareExecutionId?: number | null;
  invoiceId: number | null;
  invoiceNumber: string | null;
  workOrderId: number | null;
  onlineOrderId: number | null;
  orderNumber: string | null;
  partyId: number;
  partyName: string;
  partyType: "INDIVIDUAL" | "COMPANY";
  customerName: string;
  customerPhone: string | null;
  deliveryAddress: string | null;
  parcelStatus: string;
  moneyStatus: string;
  status: string;
  codAmount: string;
  collectedAmount: string;
  counterSettledAmount: string;
  remainingAmount: string;
  /** Current customer debt and actual courier custody are different obligations. */
  invoicePaymentMode?: string | null;
  collectCreditOnDelivery?: boolean;
  returnDeclaredAt?: Date | string | null;
  invoiceRemainingAmount?: string | null;
  deliveryFee?: string | null;
  feeCollection?: "COURIER" | "COUNTER" | "SHOP" | null;
  cashInCourierCustody?: string | null;
  shortfallAssigned?: string;
  extraTotal?: string;
  extraPaid?: string;
  extraUnpaid?: string;
  matchedOn: (
    | "PHONE" | "CUSTOMER_NAME" | "INVOICE_NUMBER" | "CONSIGNMENT_NUMBER" | "ADDRESS" | "ORDER_NUMBER")[];
  score: number;
}

/**
 * البحث التنبؤي الذكي في الإرساليات والطرود (Predictive Partial Search):
 * يبحث بجزء من كم حرف (اسم العميل أو العنوان) أو من كم رقم (هاتف، فاتورة، إرسالية، طلب)
 * ويعيد النتائج مرتبة حسب جودة التطابق لاكتمال التحديد الفوري في الواجهة.
 */
export async function predictiveSearchConsignments(
  queryOrOpts:
    | string | {
    branchId?: number | null;
    query: string;
    partyId?: number | null;
    limit?: number;
  },
  maybeOpts?: {
    branchId?: number | null;
    partyId?: number | null;
    limit?: number;
  },
): Promise<PredictiveConsignmentItem[]> {
  const db = getDb();
  if (!db) return [];

  const opts = typeof queryOrOpts === "string"
    ? { query: queryOrOpts, branchId: maybeOpts?.branchId ?? null, partyId: maybeOpts?.partyId, limit: maybeOpts?.limit }
    : queryOrOpts;

  if ((opts.query ?? "").trim().length < 2) return [];

  const search = deliverySearchSql(opts.query ?? "", {
    names: [
      deliveryConsignments.recipientName,
      customers.name,
      workOrders.contactName,
      woByInv.contactName,
    ],
    phones: [
      deliveryConsignments.recipientPhone,
      workOrders.deliveryPhone,
      workOrders.contactPhone,
      woByInv.deliveryPhone,
      woByInv.contactPhone,
      customers.phone,
      customers.phone2,
      customers.phone3,
      customers.whatsapp,
    ],
    addresses: [
      deliveryConsignments.deliveryAddress,
      workOrders.deliveryAddress,
      woByInv.deliveryAddress,
      onlineOrders.shippingAddress,
      customers.address,
    ],
    references: [
      shipmentReferencesSql,
      deliveryConsignments.id,
      deliveryConsignments.consignmentNumber,
      deliveryConsignments.externalTrackingRef,
      invoices.id,
      invoices.invoiceNumber,
      workOrders.id,
      workOrders.orderNumber,
      woByInv.id,
      woByInv.orderNumber,
      onlineOrders.id,
      onlineOrders.orderNumber,
    ],
  });
  if (!search.where) return [];

  const effLimit = Math.max(1, Math.min(50, opts.limit ?? 20));
  const baseConds = [
    sql`(
      ${deliveryConsignments.parcelStatus} NOT IN ('CANCELLED', 'RETURNED')
      OR (
        ${deliveryConsignments.parcelStatus} = 'RETURNED'
        AND (
          SELECT COALESCE(SUM(CASE WHEN dle.entryType = 'COD_COLLECTED' THEN dle.amount WHEN dle.entryType IN ('COD_REMITTED','COD_RETURNED','COD_WRITTEN_OFF') THEN -dle.amount ELSE 0 END), 0)
          FROM deliveryLedgerEntries dle
          WHERE dle.consignmentId = deliveryConsignments.id AND ${effectiveDeliveryLedgerEntrySql("dle")}
        ) > 0
      )
    )`,
    search.where,
  ];

  if (opts.branchId != null)
    baseConds.push(eq(deliveryConsignments.branchId, opts.branchId));
  if (opts.partyId != null)
    baseConds.push(eq(deliveryConsignments.partyId, opts.partyId));
  const rows = await db
    .select({
      searchScore: search.score,
      invoicePaymentMode: invoices.paymentMode,
      collectCreditOnDelivery: consignmentCreditCollectionSql,
      returnDeclaredAt: deliveryConsignments.returnDeclaredAt,
      invoiceRemainingAmount: sql<string | null>`CASE WHEN ${invoices.status} IN ('CANCELLED','RETURNED','SUPERSEDED') THEN 0 ELSE ${openBalanceExpr({ total: invoices.total, paidAmount: invoices.paidAmount, returnedTotal: invoices.returnedTotal })} END`,
      deliveryFee: deliveryConsignments.deliveryFee,
      feeCollection: deliveryConsignments.feeCollection,
      remainingAmount: consignmentOpenCodDueSql,
      cashInCourierCustody: sql<string>`GREATEST((SELECT COALESCE(SUM(CASE WHEN dle.entryType = 'COD_COLLECTED' THEN dle.amount WHEN dle.entryType IN ('COD_REMITTED','COD_RETURNED','COD_WRITTEN_OFF') THEN -dle.amount ELSE 0 END), 0) FROM deliveryLedgerEntries dle WHERE dle.consignmentId = deliveryConsignments.id AND ${effectiveDeliveryLedgerEntrySql("dle")}), 0)`,
      searchRecipientPhone: deliveryConsignments.recipientPhone,
      searchDeliveryPhone: sql<string | null>`COALESCE(${workOrders.deliveryPhone}, ${woByInv.deliveryPhone})`,
      searchContactPhone: sql<string | null>`COALESCE(${workOrders.contactPhone}, ${woByInv.contactPhone})`,
      searchCustomerPhone: customers.phone,
      searchCustomerPhone2: customers.phone2,
      searchCustomerPhone3: customers.phone3,
      searchWhatsapp: customers.whatsapp,
      id: deliveryConsignments.id,
      consignmentNumber: deliveryConsignments.consignmentNumber,
      externalTrackingRef: deliveryConsignments.externalTrackingRef,
      invoiceId: deliveryConsignments.invoiceId,
      fulfillmentRequestId: deliveryConsignments.fulfillmentRequestId,
      aftercareExecutionId: deliveryConsignments.aftercareExecutionId,
      sourceType: deliveryConsignments.sourceType,
      sourceId: deliveryConsignments.sourceId,
      invoiceNumber: invoices.invoiceNumber,
      workOrderId: sql<number | null>`COALESCE(${deliveryConsignments.workOrderId}, ${woByInv.id})`,
      onlineOrderId: onlineOrders.id,
      orderNumber: sql<string | null>`COALESCE(${workOrders.orderNumber}, ${woByInv.orderNumber}, ${onlineOrders.orderNumber})`,
      partyId: deliveryConsignments.partyId,
      partyName: deliveryParties.name,
      partyType: deliveryParties.partyType,
      parcelStatus: deliveryConsignments.parcelStatus,
      moneyStatus: deliveryConsignments.moneyStatus,
      status: deliveryConsignments.status,
      codAmount: deliveryConsignments.codAmount,
      collectedAmount: deliveryConsignments.collectedAmount,
      counterSettledAmount: deliveryConsignments.counterSettledAmount,
      shortfallAssigned: consignmentShortfallAssignedSql,
      customerName: sql<string>`COALESCE(NULLIF(${deliveryConsignments.recipientName}, ''), NULLIF(${customers.name}, ''), NULLIF(${workOrders.contactName}, ''), NULLIF(${woByInv.contactName}, ''), 'عميل نقدي')`,
      customerPhone: sql<string | null>`COALESCE(NULLIF(${deliveryConsignments.recipientPhone}, ''), NULLIF(${workOrders.deliveryPhone}, ''), NULLIF(${woByInv.deliveryPhone}, ''), NULLIF(${workOrders.contactPhone}, ''), NULLIF(${woByInv.contactPhone}, ''), NULLIF(${customers.phone}, ''), NULLIF(${customers.whatsapp}, ''), NULLIF(${customers.phone2}, ''), NULLIF(${customers.phone3}, ''))`,
      deliveryAddress: sql<string | null>`COALESCE(NULLIF(${deliveryConsignments.deliveryAddress}, ''), NULLIF(${workOrders.deliveryAddress}, ''), NULLIF(${woByInv.deliveryAddress}, ''), NULLIF(${onlineOrders.shippingAddress}, ''), NULLIF(${customers.address}, ''))`,
    })
    .from(deliveryConsignments)
    .leftJoin(invoices, eq(deliveryConsignments.invoiceId, invoices.id))
    .leftJoin(workOrders, eq(deliveryConsignments.workOrderId, workOrders.id))
    .leftJoin(woByInv, woByInvJoinCondition)
    .leftJoin(
      onlineOrders,
      or(
        and(
          eq(deliveryConsignments.sourceId, onlineOrders.id),
          eq(deliveryConsignments.sourceType, "ONLINE_ORDER"),
        ),
        and(
          isNotNull(deliveryConsignments.invoiceId),
          eq(deliveryConsignments.invoiceId, onlineOrders.invoiceId),
        ),
      ),
    )
    .leftJoin(customers, eq(deliveryConsignments.endCustomerId, customers.id))
    .leftJoin(deliveryParties, eq(deliveryConsignments.partyId, deliveryParties.id))
    .where(and(...baseConds))
    .orderBy(desc(search.score), desc(deliveryConsignments.id))
    .limit(effLimit);

  const extraByConsignment = await loadConsignmentExtraChargesSummaryMap(db, rows);

  const scored = rows.map((r) => {
    const target = {
      names: [r.customerName],
      phones: [r.searchRecipientPhone, r.searchDeliveryPhone, r.searchContactPhone, r.searchCustomerPhone, r.searchCustomerPhone2, r.searchCustomerPhone3, r.searchWhatsapp],
      addresses: [r.deliveryAddress],
      references: [
        r.id,
        r.consignmentNumber,
        r.externalTrackingRef,
        r.invoiceId,
        r.invoiceNumber,
        r.workOrderId,
        r.onlineOrderId,
        r.orderNumber,
      ],
    };
    const matchedOn: PredictiveConsignmentItem["matchedOn"] = [];
    if (matchesDeliverySearch({ phones: target.phones }, opts.query)) matchedOn.push("PHONE");
    if (matchesDeliverySearch({ names: target.names }, opts.query))
      matchedOn.push("CUSTOMER_NAME");
    if (matchesDeliverySearch({ addresses: target.addresses }, opts.query))
      matchedOn.push("ADDRESS");
    if (
      matchesDeliverySearch(
        { references: [r.invoiceId, r.invoiceNumber] },
        opts.query,
      )) matchedOn.push("INVOICE_NUMBER");
    if (
      matchesDeliverySearch(
        { references: [r.id, r.consignmentNumber, r.externalTrackingRef] },
        opts.query,
      )) matchedOn.push("CONSIGNMENT_NUMBER");
      if (
      matchesDeliverySearch(
        { references: [r.workOrderId, r.onlineOrderId, r.orderNumber] },
        opts.query,
      ))
      matchedOn.push("ORDER_NUMBER");
    // Preserve the existing coarse score contract; full shared relevance ranks in SQL.
    const relevance = Number(r.searchScore);
    const score = relevance >= 800 ? 0 : relevance >= 300 ? 1 : 2;
    const extra = extraByConsignment.get(Number(r.id));
    const isLiveOpen =
      ["DISPATCHED", "PARTIAL"].includes(r.status) &&
      !["CANCELLED", "RETURNED"].includes(r.parcelStatus) &&
      r.returnDeclaredAt == null;
    const unattached = isLiveOpen
      ? (extra?.unattachedExtraUnpaid ?? money(0))
      : money(0);
    const remaining = round2(money(r.remainingAmount).plus(unattached)).toFixed(2);

    return {
      id: Number(r.id),
      consignmentNumber: r.consignmentNumber,
      externalTrackingRef: r.externalTrackingRef,
      sourceType: r.sourceType,
      sourceId: r.sourceId,
      fulfillmentRequestId: r.fulfillmentRequestId,
      aftercareExecutionId: r.aftercareExecutionId,
      invoiceId: r.invoiceId ? Number(r.invoiceId) : null,
      invoiceNumber: r.invoiceNumber,
      workOrderId: r.workOrderId ? Number(r.workOrderId) : null,
      onlineOrderId: r.onlineOrderId ? Number(r.onlineOrderId) : null,
      orderNumber: r.orderNumber,
      partyId: Number(r.partyId),
      partyName: r.partyName ?? "جهة غير محددة",
      partyType: (r.partyType as "INDIVIDUAL" | "COMPANY") ?? "INDIVIDUAL",
      customerName: r.customerName,
      customerPhone: r.customerPhone,
      deliveryAddress: r.deliveryAddress,
      parcelStatus: r.parcelStatus,
      moneyStatus: r.moneyStatus,
      status: r.status,
      codAmount: round2(money(r.codAmount ?? "0").plus(unattached)).toFixed(2),
      collectedAmount: String(r.collectedAmount ?? "0.00"),
      counterSettledAmount: String(r.counterSettledAmount ?? "0.00"),
      remainingAmount: remaining,
      invoicePaymentMode: r.invoicePaymentMode,
      collectCreditOnDelivery: r.collectCreditOnDelivery,
      returnDeclaredAt: r.returnDeclaredAt,
      invoiceRemainingAmount:
        r.invoiceRemainingAmount == null
          ? null
          : round2(
              money(r.invoiceRemainingAmount).plus(extra?.extraUnpaid ?? 0),
            ).toFixed(2),
      extraTotal: round2(extra?.extraTotalNet ?? 0).toFixed(2),
      extraPaid: round2(extra?.extraPaidNet ?? 0).toFixed(2),
      extraUnpaid: round2(extra?.extraUnpaid ?? 0).toFixed(2),
      deliveryFee: r.deliveryFee,
      feeCollection: r.feeCollection,
      cashInCourierCustody: round2(money(r.cashInCourierCustody)).toFixed(2),
      shortfallAssigned: round2(money(r.shortfallAssigned)).toFixed(2),
      matchedOn: (matchedOn.length > 0 ? matchedOn : ["CONSIGNMENT_NUMBER"]) as (
        | "PHONE" | "CUSTOMER_NAME" | "INVOICE_NUMBER" | "CONSIGNMENT_NUMBER" | "ADDRESS" | "ORDER_NUMBER")[],
      score,
    };
  });

  const seenIds = new Set<number>();
  const deduplicated = scored.filter((r) => {
    if (seenIds.has(r.id)) return false;
    seenIds.add(r.id);
    return true;
  });

  return withShipmentSummaries(deduplicated.slice(0, effLimit));

}

export async function getInvoiceFeeHeldPreflight(
  invoiceId: number,
  scopedBranch: number | null,
  opts?: { scope?: "sales" | "reception" },
) {
  return withTx(async (tx) => {
    const [inv] = await tx
      .select({
        id: invoices.id,
        branchId: invoices.branchId,
        sourceType: invoices.sourceType,
        shiftId: invoices.shiftId,
      })
      .from(invoices)
      .where(eq(invoices.id, invoiceId))
      .limit(1);
    if (!inv) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "تعذّر جلب بيانات أمانة التوصيل",
          why: `الفاتورة #${invoiceId} غير موجودة`,
          doThis: "حدّث قائمة الفواتير واختر فاتورة قائمة",
        }),
      });
    }
    if (scopedBranch != null && Number(inv.branchId) !== scopedBranch) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: appErrorMessage({
          what: "تعذّر عرض أمانة توصيل الفاتورة",
          why: `الفاتورة #${invoiceId} تخص فرعاً آخر غير فرعك المسند`,
          doThis: "افتح الفاتورة من فرعها الصحيح أو اطلب متابعة مسؤول النظام",
        }),
      });
    }
    if (opts?.scope === "reception") {
      let shiftType: string | null = null;
      if (inv.shiftId != null) {
        const [sh] = await tx
          .select({ shiftType: shifts.shiftType })
          .from(shifts)
          .where(eq(shifts.id, Number(inv.shiftId)))
          .limit(1);
        shiftType = sh?.shiftType ?? null;
      }
      if (
        inv.sourceType !== "WORKORDER" &&
        shiftType !== "RECEPTION" &&
        shiftType !== "PRINT_SERVICES"
      ) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: appErrorMessage({
            what: "تعذّر عرض بيانات توصيل الفاتورة",
            why: "صلاحية الاستقبال تقتصر على فواتير أوامر الشغل والاستقبال والمطبعة فقط",
            doThis: "اطلب من كاشير المبيعات أو مدير الفرع تنفيذ العملية لهذه الفاتورة",
          }),
        });
      }
    }
    const heldMap = await loadInvoiceDeliveryFeeHeldTx(tx, [Number(inv.id)], {
      lock: false,
    });
    const net = heldMap.get(Number(inv.id));
    const openShifts = (
      await tx
        .select({
          shiftId: shifts.id,
          userId: shifts.userId,
          shiftType: shifts.shiftType,
          userName: users.name,
        })
        .from(shifts)
        .innerJoin(users, eq(users.id, shifts.userId))
        .where(
          and(
            eq(shifts.branchId, Number(inv.branchId)),
            eq(shifts.status, "OPEN"),
          ),
        )
    ).map((s) => ({
      shiftId: Number(s.shiftId),
      userId: Number(s.userId),
      shiftType: s.shiftType,
      userName: s.userName ?? `وردية #${s.shiftId}`,
    }));
    return {
      net: net ? net.toFixed(2) : "0.00",
      branchId: Number(inv.branchId),
      openShifts,
    };
  });
}
