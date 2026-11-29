import { and, asc, eq, inArray, like, ne, notInArray, or, sql, type SQL } from "drizzle-orm";
import { isDeadInvoiceStatus } from "@shared/invoiceStatus";
import { extractUnifiedReceiptBaseCode } from "@shared/unifiedReceiptCode";
import { customers, deliveryConsignments, invoices, workOrders } from "../../../drizzle/schema";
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
  customerName: string | null;
  customerPhone: string | null;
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
): { salePrice: string; deposit: string | null } {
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
    const effectiveTotal = netTotal.gt(0) ? netTotal : money(0);
    const effectivePaid = round2(money(linkedInvoice.paidAmount ?? "0"));
    return {
      salePrice: effectiveTotal.toFixed(2),
      deposit: effectivePaid.toFixed(2),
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

  for (const r of rows) {
    const inv =
      r.invoiceId != null ? (invoiceById.get(Number(r.invoiceId)) ?? null) : null;
    const resolved = resolveWorkOrderHandoverFinancials(
      {
        salePrice: String(r.salePrice),
        deposit: r.deposit != null ? String(r.deposit) : null,
        invoiceId: r.invoiceId ?? null,
      },
      inv,
    );
    result.set(Number(r.id), {
      effectiveSalePrice: resolved.salePrice,
      effectiveDeposit: resolved.deposit,
      invoiceStatus: inv?.status ?? null,
      invoiceTotal: inv?.total ?? null,
      invoiceReturnedTotal: inv?.returnedTotal ?? null,
      invoicePaidAmount: inv?.paidAmount ?? null,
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
      invoiceStatus: invoices.status,
      invoiceTotal: invoices.total,
      invoiceReturnedTotal: invoices.returnedTotal,
      invoicePaidAmount: invoices.paidAmount,
      hasDelivery: workOrders.hasDelivery,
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

  return rows.map((r) => {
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
    );
    return {
      id: Number(r.id),
      orderNumber: r.orderNumber,
      title: r.title,
      status: r.status,
      salePrice: financials.salePrice,
      deposit: financials.deposit,
      hasDelivery: Boolean(r.hasDelivery),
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
