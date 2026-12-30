// طابور فواتير محطة خدمة الزبائن — ش١ (يحلّ محلّ delivery.receptionQueue المحدود).
//
// المصدر: invoices مقيَّدةً بورديات RECEPTION (innerJoin shifts — فواتير أوامر الشغل المُسلَّمة
// بلا shiftId تبقى خارج هذا الطابور وتظهر في طابور الطلبات)، مع LEFT JOIN على الإرسالية
// (فريدة لكل فاتورة بقيد uq_consignment_invoice) وأمر الشغل والعميل.
//
// keyset (paginateKeyset) على idx_invoice_shift/idx_invoice_branch — الطابور القديم كان
// sinceDays:1 مثبَّتاً وlimit 300 بلا ترقيم ⇒ فاتورة الأمس غير قابلة للوصول إطلاقاً (§٨.٥).
import { and, desc, eq, gte, inArray, isNull, like, ne, or, sql, type SQL } from "drizzle-orm";
import { normalizeKnownSystemBarcode } from "@shared/barcodeScanner";
import { stripDocPrefix } from "@shared/documentNumber";
import { digitsArabicToLatin } from "@shared/numberNormalize";
import {
  customers,
  deliveryConsignments,
  deliveryParties,
  invoices,
  receipts,
  shifts,
  users,
  workOrders,
} from "../../../drizzle/schema";
import { getDb } from "../../db";
import { paginateKeyset } from "../../lib/paginateKeyset";
import { escLike } from "../../lib/sqlLike";
import { utcTodayStart } from "../businessDay";
import { loadInvoiceIdsWithRemainingExtraCharges } from "../returns/invoiceExtraChargesReversal";
import type { ReceptionInvoiceQueueInput } from "./types";

/** «قَبَضَها»: اسم مُصدِر آخر إيصال قبضٍ على الفاتورة (لا مُنشئ الفاتورة) — §٨.٥:
 *  الضبط بالإفصاح لا بالمنع؛ التسديد على فاتورة زميلٍ مسموح والاسم يُعلَن. */
const lastCollectorName = sql<string | null>`(
  SELECT u.name FROM receipts r
  JOIN users u ON u.id = r.createdBy
  WHERE r.invoiceId = ${invoices.id} AND r.direction = 'IN'
  ORDER BY r.id DESC LIMIT 1
)`;

export async function getReceptionInvoiceBranchId(invoiceId: number): Promise<number | null> {
  const db = getDb();
  if (!db) return null;
  const [row] = await db
    .select({ branchId: invoices.branchId })
    .from(invoices)
    .where(eq(invoices.id, invoiceId))
    .limit(1);
  return row?.branchId != null ? Number(row.branchId) : null;
}

export async function listReceptionInvoices(input: ReceptionInvoiceQueueInput) {
  const db = getDb();
  if (!db) return { rows: [], hasMore: false, nextCursor: null as number | null };

  const baseConds: SQL[] = [
    eq(invoices.branchId, input.branchId),
    ne(invoices.status, "SUPERSEDED"),
    // ٢٠/٨ — **تسامحٌ لا إجبار**: فاتورةُ تسليمٍ تُنشأ بلا وردية RECEPTION مفتوحة (مديرٌ
    // يُسلّم، أو إسنادٌ من الإدارة) تُختَم `shiftId = NULL`، فكان `innerJoin` يُسقطها من
    // الطابور نهائياً: فاتورةٌ حقيقيّةٌ بذمّةٍ قائمة لا تُرى في المكان الذي يعمل فيه الموظّف
    // — وهي بعينها شكوى المالك «تُنشأ ولا تُرى ولا تُدار». والقائمةُ العامّة و`sales.get`
    // عالجاه سلفاً بنفس الاستثناء ([saleRouter.ts:270] و[:1123])؛ المحطّةُ وحدها تخلّفت.
    //
    // ⛔ والحصرُ بـ`sourceType='WORKORDER'` **مقصود**: بلا قيدٍ يبتلع الطابورُ كلَّ فاتورةٍ
    // بلا وردية أياً كانت قناتُها. ولا وردية شكلية للمدير — النقد يدخل درج **القابض**
    // لحظة التحصيل (المسار القائم يفرضه)، فلا يتغيّر شيءٌ في المحاسبة، يتغيّر **من يُرى**.
    or(
      eq(shifts.shiftType, "RECEPTION"),
      and(isNull(invoices.shiftId), eq(invoices.sourceType, "WORKORDER")),
    ) as SQL,
  ];
  if (input.shiftIds && input.shiftIds.length > 0) {
    baseConds.push(inArray(invoices.shiftId, input.shiftIds));
  } else if (input.sinceDays != null) {
    // حدّ اليوم بإطار businessDay (UTC) — لا مكوّنات محلية (حارس check:date-boundaries).
    baseConds.push(gte(invoices.invoiceDate, new Date(utcTodayStart().getTime() - input.sinceDays * 86_400_000)));
  }

  switch (input.paymentState ?? "ALL") {
    case "UNSETTLED":
      baseConds.push(inArray(invoices.status, ["PENDING", "PARTIALLY_PAID"]));
      break;
    case "UNPAID":
      baseConds.push(eq(invoices.status, "PENDING"));
      break;
    case "PARTIAL":
      baseConds.push(eq(invoices.status, "PARTIALLY_PAID"));
      break;
    case "PAID":
      baseConds.push(eq(invoices.status, "PAID"));
      break;
  }
  if (input.method) {
    const pm = input.method;
    baseConds.push(
      sql`(
        ${invoices.paymentMethod} = ${pm}
        OR EXISTS (
          SELECT 1 FROM \`receipts\` r_pm
          WHERE r_pm.\`invoiceId\` = ${invoices.id}
            AND r_pm.\`direction\` = 'IN'
            AND r_pm.\`receiptStatus\` = 'COMPLETED'
            AND r_pm.\`receiptApprovalStatus\` = 'APPROVED'
            AND r_pm.\`paymentMethod\` = ${pm}
            AND (r_pm.\`referenceNumber\` IS NULL OR r_pm.\`referenceNumber\` NOT LIKE 'DLV-FEE-%')
        )
        OR EXISTS (
          SELECT 1 FROM \`orderPayments\` op_pm
          WHERE op_pm.\`orderPayKind\` = 'APPLICATION'
            AND op_pm.\`orderPayMethod\` = ${pm}
            AND (
              (op_pm.\`orderPayAppliedKind\` = 'INVOICE' AND op_pm.\`appliedId\` = ${invoices.id})
              OR (op_pm.\`orderPayAppliedKind\` = 'WORKORDER' AND ${workOrders.id} IS NOT NULL AND op_pm.\`appliedId\` = ${workOrders.id})
            )
        )
      )`,
    );
  }

  switch (input.deliveryState ?? "ALL") {
    case "NOT_DISPATCHED":
      baseConds.push(sql`${deliveryConsignments.id} IS NULL`);
      break;
    case "DISPATCHED":
      baseConds.push(inArray(deliveryConsignments.status, ["DISPATCHED", "PARTIAL"]));
      break;
    case "DELIVERED":
      baseConds.push(eq(deliveryConsignments.status, "DELIVERED"));
      break;
  }

  const rawQ = input.q?.trim();
  if (rawQ) {
    const q = digitsArabicToLatin(rawQ).trim();
    const pat = `%${escLike(q)}%`;
    const normalized = normalizeKnownSystemBarcode(q).trim();
    const pipeSegment = normalized.includes("|")
      ? (normalized.split("|")[1] ?? normalized)
      : normalized;
    const stripped = stripDocPrefix(pipeSegment).trim();
    const strippedPat = stripped && stripped !== q ? `%${escLike(stripped)}%` : null;
    const phoneDigits = q.replace(/\D/g, "");
    const phonePat = phoneDigits.length >= 7 ? `%${phoneDigits.slice(-10)}%` : null;
    const cond = or(
      sql`${invoices.invoiceNumber} LIKE ${pat} ESCAPE '!'`,
      strippedPat ? sql`${invoices.invoiceNumber} LIKE ${strippedPat} ESCAPE '!'` : undefined,
      sql`${invoices.offlineReceiptNumber} LIKE ${pat} ESCAPE '!'`,
      strippedPat ? sql`${invoices.offlineReceiptNumber} LIKE ${strippedPat} ESCAPE '!'` : undefined,
      sql`${invoices.contactName} LIKE ${pat} ESCAPE '!'`,
      sql`${invoices.contactPhone} LIKE ${pat} ESCAPE '!'`,
      phonePat ? sql`${invoices.contactPhone} LIKE ${phonePat} ESCAPE '!'` : undefined,
      sql`${customers.name} LIKE ${pat} ESCAPE '!'`,
      sql`${customers.searchNorm} LIKE ${pat} ESCAPE '!'`,
      sql`${customers.phone} LIKE ${pat} ESCAPE '!'`,
      phonePat ? sql`${customers.phone} LIKE ${phonePat} ESCAPE '!'` : undefined,
      sql`${workOrders.orderNumber} LIKE ${pat} ESCAPE '!'`,
      strippedPat ? sql`${workOrders.orderNumber} LIKE ${strippedPat} ESCAPE '!'` : undefined,
      sql`${invoices.sourceId} LIKE ${pat} ESCAPE '!'`,
      sql`EXISTS (SELECT 1 FROM \`receipts\` r_q WHERE r_q.\`invoiceId\` = ${invoices.id} AND r_q.\`referenceNumber\` LIKE ${pat} ESCAPE '!')`,
    );
    if (cond) baseConds.push(cond);
  }

  const page = await paginateKeyset({
    cursor: input.cursor,
    limit: input.limit,
    defaultLimit: 50,
    idCol: invoices.id,
    baseConds,
    runQuery: (where, fetchLimit, fetchOffset) =>
      db
        .select({
          id: invoices.id,
          invoiceNumber: invoices.invoiceNumber,
          invoiceDate: invoices.invoiceDate,
          sourceType: invoices.sourceType,
          sourceId: invoices.sourceId,
          total: invoices.total,
          paidAmount: invoices.paidAmount,
          returnedTotal: invoices.returnedTotal,
          status: invoices.status,
          paymentMethod: invoices.paymentMethod,
          paymentMode: invoices.paymentMode,
          customerId: invoices.customerId,
          customerName: customers.name,
          customerPhone: customers.phone,
          contactName: invoices.contactName,
          contactPhone: invoices.contactPhone,
          offlineReceiptNumber: invoices.offlineReceiptNumber,
          createdBy: invoices.createdBy,
          createdByName: users.name,
          shiftId: invoices.shiftId,
          lastCollectorName,
          workOrderId: workOrders.id,
          workOrderNumber: workOrders.orderNumber,
          workOrderStatus: workOrders.status,
          hasDelivery: sql<boolean>`COALESCE(${invoices.hasDelivery}, ${workOrders.hasDelivery}, false)`,
          deliveryAddress: sql<string | null>`COALESCE(NULLIF(${invoices.deliveryAddress}, ''), ${workOrders.deliveryAddress})`,
          deliveryPhone: sql<string | null>`COALESCE(NULLIF(${invoices.deliveryPhone}, ''), ${workOrders.deliveryPhone})`,
          deliveryGovernorate: invoices.deliveryGovernorate,
          plannedDeliveryFee: invoices.plannedDeliveryFee,
          deliveryFeeCollection: invoices.deliveryFeeCollection,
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
                AND EXISTS (SELECT 1 FROM workOrders wo_h WHERE wo_h.id = r.workOrderId AND wo_h.invoiceId = ${invoices.id})
              )
            )
              AND r.receiptStatus = 'COMPLETED'
              AND r.receiptApprovalStatus = 'APPROVED'
          ), 0.00)`,
          consignmentId: deliveryConsignments.id,
          consignmentNumber: deliveryConsignments.consignmentNumber,
          consignmentStatus: deliveryConsignments.status,
          consignmentCod: deliveryConsignments.codAmount,
          partyName: deliveryParties.name,
        })
        .from(invoices)
        .leftJoin(shifts, eq(shifts.id, invoices.shiftId))
        .leftJoin(customers, eq(customers.id, invoices.customerId))
        .leftJoin(users, eq(users.id, invoices.createdBy))
        .leftJoin(workOrders, eq(workOrders.invoiceId, invoices.id))
        .leftJoin(
          deliveryConsignments,
          and(
            eq(deliveryConsignments.invoiceId, invoices.id),
            ne(deliveryConsignments.status, "CANCELLED"),
          ),
        )
        .leftJoin(deliveryParties, eq(deliveryParties.id, deliveryConsignments.partyId))
        .where(where)
        .orderBy(desc(invoices.id))
        .limit(fetchLimit)
        .offset(fetchOffset),
  });

  const returnedIds = page.rows
    .filter((r) => r.status === "RETURNED")
    .map((r) => Number(r.id));
  const extraRemIds = returnedIds.length
    ? await loadInvoiceIdsWithRemainingExtraCharges(db, returnedIds)
    : new Set<number>();
  const enrichedRows = page.rows.map((r) => ({
    ...r,
    hasRemainingExtraCharges: extraRemIds.has(Number(r.id)),
  }));

  return { rows: enrichedRows, hasMore: page.hasMore, nextCursor: page.nextCursor };
}
