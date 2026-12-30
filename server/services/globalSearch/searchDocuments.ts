// بحث المستندات المُقيَّدة بالفرع: الفواتير، عروض الأسعار، أوامر الشغل، أوامر الشراء، المصاريف.
import { normalizeSearchText } from "@shared/searchNormalize";
import { and, desc, eq, or, sql } from "drizzle-orm";
import {
  customers,
  expenses,
  invoices,
  purchaseOrders,
  quotations,
  suppliers,
  workOrders,
} from "../../../drizzle/schema";
import { getDb } from "../../db";
import { escLike } from "../../lib/sqlLike";
import { phoneSuffix10 } from "../../lib/phone";
import type { SearchKind, SearchResult } from "./types";
import { formatDate } from "./helpers";
import { stripDocPrefix } from "@shared/documentNumber";

// ────────────────────────────── فواتير البيع ──────────────────────────────

async function searchInvoices(
  db: NonNullable<ReturnType<typeof getDb>>,
  kind: SearchKind,
  query: string,
  limit: number,
  scopedBranchId: number | null,
  scopedOwnerId: number | null = null,
): Promise<SearchResult[]> {
  const conds: any[] = [];
  if (scopedBranchId !== null)
    conds.push(eq(invoices.branchId, scopedBranchId));
  if (scopedOwnerId !== null)
    conds.push(
      or(
        eq(invoices.createdBy, scopedOwnerId),
        eq(workOrders.createdBy, scopedOwnerId),
      ),
    );

  const stripped = stripDocPrefix(query.trim());
  const sfx = phoneSuffix10(query);
  const like_ = `%${escLike(query)}%`;
  const prefixLike = `${escLike(query)}%`;
  const isShortNumericDoc = kind === "DOC_NUMBER" && /^\d{1,7}$/.test(query);

  if (kind === "PHONE") {
    const sfxTail = sfx ? `%${escLike(sfx)}` : prefixLike;
    const phoneConds = [
      sql`${customers.phone} LIKE ${sfxTail} ESCAPE '!'`,
      sql`${customers.phone2} LIKE ${sfxTail} ESCAPE '!'`,
      sql`${customers.phone3} LIKE ${sfxTail} ESCAPE '!'`,
      sql`${customers.whatsapp} LIKE ${sfxTail} ESCAPE '!'`,
      sql`${invoices.contactPhone} LIKE ${sfxTail} ESCAPE '!'`,
    ];
    conds.push(or(...phoneConds));
  } else if (kind === "BARCODE" || kind === "DOC_NUMBER") {
    const docConds = [
      eq(invoices.invoiceNumber, query),
      sql`${invoices.invoiceNumber} LIKE ${prefixLike} ESCAPE '!'`,
    ];
    if (isShortNumericDoc) {
      docConds.push(sql`${invoices.invoiceNumber} LIKE ${`%-${escLike(query)}`} ESCAPE '!'`);
    }
    if (stripped !== query) {
      const strippedPrefix = `${escLike(stripped)}%`;
      docConds.push(
        eq(invoices.invoiceNumber, stripped),
        sql`${invoices.invoiceNumber} LIKE ${strippedPrefix} ESCAPE '!'`,
      );
    }
    conds.push(or(...docConds));
  } else {
    // نص ⇒ نطابق بادئة رقم الفاتورة أو اسم العميل أو ملاحظة أو لاحقة الهاتف
    const normQ = normalizeSearchText(query);
    const textConds = [
      sql`${invoices.invoiceNumber} LIKE ${prefixLike} ESCAPE '!'`,
      sql`${invoices.notes} LIKE ${like_} ESCAPE '!'`,
      sql`${customers.name} LIKE ${like_} ESCAPE '!'`,
      sql`${invoices.contactName} LIKE ${like_} ESCAPE '!'`,
    ];
    if (normQ) {
      const normLike = `%${escLike(normQ)}%`;
      textConds.push(sql`${customers.searchNorm} LIKE ${normLike} ESCAPE '!'`);
    }
    if (sfx) {
      const sfxTail = `%${escLike(sfx)}`;
      textConds.push(
        sql`${customers.phone} LIKE ${sfxTail} ESCAPE '!'`,
        sql`${customers.whatsapp} LIKE ${sfxTail} ESCAPE '!'`,
        sql`${invoices.contactPhone} LIKE ${sfxTail} ESCAPE '!'`,
      );
    }
    conds.push(or(...textConds));
  }

  const rawRows = await db
    .select({
      id: invoices.id,
      invoiceNumber: invoices.invoiceNumber,
      customerName: customers.name,
      contactName: invoices.contactName,
      customerPhone: sql<
        string | null
      >`COALESCE(NULLIF(${customers.phone}, ''), NULLIF(${customers.whatsapp}, ''), NULLIF(${invoices.contactPhone}, ''))`,
      total: invoices.total,
      invoiceDate: invoices.invoiceDate,
      status: invoices.status,
    })
    .from(invoices)
    .leftJoin(customers, eq(customers.id, invoices.customerId))
    .leftJoin(workOrders, eq(workOrders.invoiceId, invoices.id))
    .where(and(...conds))
    .orderBy(desc(invoices.invoiceDate), desc(invoices.id))
    .limit(Math.min(limit * 3, 60));

  const seenInv = new Set<number>();
  const rows: typeof rawRows = [];
  for (const r of rawRows) {
    if (seenInv.has(Number(r.id))) continue;
    seenInv.add(Number(r.id));
    rows.push(r);
    if (rows.length >= limit) break;
  }

  const STATUS_LABEL: Record<string, string> = {
    CANCELLED: " · ملغاة",
    RETURNED: " · مُرجَعة",
  };
  return rows.map((r) => {
    const cust = r.customerName || r.contactName || "عميل نقدي";
    const sub = [cust, r.customerPhone].filter(Boolean).join(" · ");
    const isExact =
      r.invoiceNumber === query ||
      (stripped !== query && r.invoiceNumber === stripped);
    return {
      type: "INVOICE" as const,
      id: r.id,
      title: r.invoiceNumber,
      subtitle: sub,
      meta: `${r.total} د.ع · ${formatDate(r.invoiceDate)}${STATUS_LABEL[r.status ?? ""] ?? ""}`,
      route: `/invoices/${r.id}`,
      rank: isExact ? 0 : kind === "PHONE" ? 1 : 2,
    };
  });
}

// ────────────────────────────── عروض الأسعار ──────────────────────────────

async function searchQuotations(
  db: NonNullable<ReturnType<typeof getDb>>,
  kind: SearchKind,
  query: string,
  limit: number,
  scopedBranchId: number | null,
  scopedOwnerId: number | null = null,
): Promise<SearchResult[]> {
  const conds: any[] = [];
  if (scopedBranchId !== null)
    conds.push(eq(quotations.branchId, scopedBranchId));
  if (scopedOwnerId !== null)
    conds.push(eq(quotations.createdBy, scopedOwnerId));

  const stripped = stripDocPrefix(query.trim());
  const sfx = phoneSuffix10(query);
  const like_ = `%${escLike(query)}%`;
  const prefixLike = `${escLike(query)}%`;
  const isShortNumericDoc = kind === "DOC_NUMBER" && /^\d{1,7}$/.test(query);

  if (kind === "PHONE") {
    const sfxTail = sfx ? `%${escLike(sfx)}` : prefixLike;
    const phoneConds = [
      sql`${customers.phone} LIKE ${sfxTail} ESCAPE '!'`,
      sql`${customers.phone2} LIKE ${sfxTail} ESCAPE '!'`,
      sql`${customers.phone3} LIKE ${sfxTail} ESCAPE '!'`,
      sql`${customers.whatsapp} LIKE ${sfxTail} ESCAPE '!'`,
    ];
    conds.push(or(...phoneConds));
  } else if (kind === "BARCODE" || kind === "DOC_NUMBER") {
    const docConds = [
      eq(quotations.quoteNumber, query),
      sql`${quotations.quoteNumber} LIKE ${prefixLike} ESCAPE '!'`,
    ];
    if (isShortNumericDoc) {
      docConds.push(sql`${quotations.quoteNumber} LIKE ${`%-${escLike(query)}`} ESCAPE '!'`);
    }
    if (stripped !== query) {
      const strippedPrefix = `${escLike(stripped)}%`;
      docConds.push(
        eq(quotations.quoteNumber, stripped),
        sql`${quotations.quoteNumber} LIKE ${strippedPrefix} ESCAPE '!'`,
      );
    }
    conds.push(or(...docConds));
  } else {
    const textConds = [
      sql`${quotations.quoteNumber} LIKE ${prefixLike} ESCAPE '!'`,
      sql`${quotations.notes} LIKE ${like_} ESCAPE '!'`,
    ];
    if (sfx) {
      const sfxTail = `%${escLike(sfx)}`;
      textConds.push(
        sql`${customers.phone} LIKE ${sfxTail} ESCAPE '!'`,
        sql`${customers.whatsapp} LIKE ${sfxTail} ESCAPE '!'`,
      );
    }
    conds.push(or(...textConds));
  }

  const rows = await db
    .select({
      id: quotations.id,
      quoteNumber: quotations.quoteNumber,
      customerName: customers.name,
      customerPhone: sql<
        string | null
      >`COALESCE(NULLIF(${customers.phone}, ''), NULLIF(${customers.whatsapp}, ''))`,
      total: quotations.total,
      quoteDate: quotations.quoteDate,
    })
    .from(quotations)
    .leftJoin(customers, eq(customers.id, quotations.customerId))
    .where(and(...conds))
    .orderBy(desc(quotations.quoteDate), desc(quotations.id))
    .limit(limit);

  return rows.map((r) => {
    const sub = [r.customerName ?? "عميل نقدي", r.customerPhone]
      .filter(Boolean)
      .join(" · ");
    const isExact =
      r.quoteNumber === query ||
      (stripped !== query && r.quoteNumber === stripped);
    return {
      type: "QUOTATION" as const,
      id: r.id,
      title: r.quoteNumber,
      subtitle: sub,
      meta: `${r.total} د.ع · ${formatDate(r.quoteDate)}`,
      route: `/quotations/${r.id}`,
      rank: isExact ? 0 : kind === "PHONE" ? 1 : 2,
    };
  });
}

// ────────────────────────────── أوامر الشغل ──────────────────────────────

async function searchWorkOrders(
  db: NonNullable<ReturnType<typeof getDb>>,
  kind: SearchKind,
  query: string,
  limit: number,
  scopedBranchId: number | null,
  scopedOwnerId: number | null = null,
): Promise<SearchResult[]> {
  const conds: any[] = [];
  if (scopedBranchId !== null)
    conds.push(eq(workOrders.branchId, scopedBranchId));
  if (scopedOwnerId !== null)
    conds.push(eq(workOrders.createdBy, scopedOwnerId));

  const stripped = stripDocPrefix(query.trim());
  const sfx = phoneSuffix10(query);
  const like_ = `%${escLike(query)}%`;
  const prefixLike = `${escLike(query)}%`;
  const isShortNumericDoc = kind === "DOC_NUMBER" && /^\d{1,7}$/.test(query);

  if (kind === "PHONE") {
    const sfxTail = sfx ? `%${escLike(sfx)}` : prefixLike;
    const phoneConds = [
      sql`${customers.phone} LIKE ${sfxTail} ESCAPE '!'`,
      sql`${customers.phone2} LIKE ${sfxTail} ESCAPE '!'`,
      sql`${customers.phone3} LIKE ${sfxTail} ESCAPE '!'`,
      sql`${customers.whatsapp} LIKE ${sfxTail} ESCAPE '!'`,
      sql`${workOrders.deliveryPhone} LIKE ${sfxTail} ESCAPE '!'`,
      sql`${workOrders.contactPhone} LIKE ${sfxTail} ESCAPE '!'`,
    ];
    conds.push(or(...phoneConds));
  } else if (kind === "BARCODE" || kind === "DOC_NUMBER") {
    const docConds = [
      eq(workOrders.orderNumber, query),
      sql`${workOrders.orderNumber} LIKE ${prefixLike} ESCAPE '!'`,
    ];
    if (isShortNumericDoc) {
      docConds.push(sql`${workOrders.orderNumber} LIKE ${`%-${escLike(query)}`} ESCAPE '!'`);
    }
    if (stripped !== query) {
      const strippedPrefix = `${escLike(stripped)}%`;
      docConds.push(
        eq(workOrders.orderNumber, stripped),
        sql`${workOrders.orderNumber} LIKE ${strippedPrefix} ESCAPE '!'`,
      );
    }
    conds.push(or(...docConds));
  } else {
    const textConds = [
      sql`${workOrders.orderNumber} LIKE ${prefixLike} ESCAPE '!'`,
      sql`${workOrders.title} LIKE ${like_} ESCAPE '!'`,
    ];
    if (sfx) {
      const sfxTail = `%${escLike(sfx)}`;
      textConds.push(
        sql`${customers.phone} LIKE ${sfxTail} ESCAPE '!'`,
        sql`${customers.whatsapp} LIKE ${sfxTail} ESCAPE '!'`,
        sql`${workOrders.deliveryPhone} LIKE ${sfxTail} ESCAPE '!'`,
        sql`${workOrders.contactPhone} LIKE ${sfxTail} ESCAPE '!'`,
      );
    }
    conds.push(or(...textConds));
  }

  const rows = await db
    .select({
      id: workOrders.id,
      orderNumber: workOrders.orderNumber,
      title: workOrders.title,
      customerName: customers.name,
      customerPhone: sql<
        string | null
      >`COALESCE(NULLIF(${customers.phone}, ''), NULLIF(${customers.whatsapp}, ''), NULLIF(${workOrders.deliveryPhone}, ''), NULLIF(${workOrders.contactPhone}, ''))`,
      deliveryAddress: workOrders.deliveryAddress,
      status: workOrders.status,
      createdAt: workOrders.createdAt,
    })
    .from(workOrders)
    .leftJoin(customers, eq(customers.id, workOrders.customerId))
    .where(and(...conds))
    .orderBy(desc(workOrders.createdAt), desc(workOrders.id))
    .limit(limit);

  return rows.map((r) => {
    const sub = [
      r.customerName ?? "بلا عميل",
      r.customerPhone,
      r.deliveryAddress,
    ]
      .filter(Boolean)
      .join(" · ");
    const isExact =
      r.orderNumber === query ||
      (stripped !== query && r.orderNumber === stripped);
    return {
      type: "WORK_ORDER" as const,
      id: r.id,
      title: `${r.orderNumber} — ${r.title}`,
      subtitle: sub,
      meta: `${r.status} · ${formatDate(r.createdAt)}`,
      route: `/work-orders/${r.id}`,
      rank: isExact ? 0 : kind === "PHONE" ? 1 : 2,
    };
  });
}

// ────────────────────────────── أوامر الشراء ──────────────────────────────

async function searchPurchaseOrders(
  db: NonNullable<ReturnType<typeof getDb>>,
  kind: SearchKind,
  query: string,
  limit: number,
  scopedBranchId: number | null,
  allowCost = true,
): Promise<SearchResult[]> {
  if (kind === "PHONE") return [];

  const conds: any[] = [];
  if (scopedBranchId !== null)
    conds.push(eq(purchaseOrders.branchId, scopedBranchId));

  const stripped = stripDocPrefix(query.trim());
  const like_ = `%${escLike(query)}%`;
  const prefixLike = `${escLike(query)}%`;
  const isShortNumericDoc = kind === "DOC_NUMBER" && /^\d{1,7}$/.test(query);
  if (kind === "BARCODE" || kind === "DOC_NUMBER") {
    const docConds = [
      eq(purchaseOrders.poNumber, query),
      sql`${purchaseOrders.poNumber} LIKE ${prefixLike} ESCAPE '!'`,
    ];
    if (isShortNumericDoc) {
      docConds.push(sql`${purchaseOrders.poNumber} LIKE ${`%-${escLike(query)}`} ESCAPE '!'`);
    }
    if (stripped !== query) {
      const strippedPrefix = `${escLike(stripped)}%`;
      docConds.push(
        eq(purchaseOrders.poNumber, stripped),
        sql`${purchaseOrders.poNumber} LIKE ${strippedPrefix} ESCAPE '!'`,
      );
    }
    conds.push(or(...docConds));
  } else {
    conds.push(
      or(
        sql`${purchaseOrders.poNumber} LIKE ${prefixLike} ESCAPE '!'`,
        sql`${purchaseOrders.notes} LIKE ${like_} ESCAPE '!'`,
      ),
    );
  }

  const rows = await db
    .select({
      id: purchaseOrders.id,
      poNumber: purchaseOrders.poNumber,
      supplierName: suppliers.name,
      total: purchaseOrders.total,
      orderDate: purchaseOrders.orderDate,
      status: purchaseOrders.status,
    })
    .from(purchaseOrders)
    .leftJoin(suppliers, eq(suppliers.id, purchaseOrders.supplierId))
    .where(and(...conds))
    .orderBy(desc(purchaseOrders.orderDate), desc(purchaseOrders.id))
    .limit(limit);

  return rows.map((r) => {
    const isExact =
      r.poNumber === query ||
      (stripped !== query && r.poNumber === stripped);
    return {
      type: "PURCHASE_ORDER" as const,
      id: r.id,
      title: r.poNumber,
      subtitle: r.supplierName ?? "—",
      meta: allowCost ? `${r.total} د.ع · ${r.status}` : String(r.status),
      // لا صفحة تفاصيل مستقلّة بعد ⇒ القائمة مع q=رقم الأمر (يُصفّيها إليه) + focus (يُبرزه).
      route: `/purchases?tab=orders&q=${encodeURIComponent(r.poNumber)}&focus=${r.id}`,
      rank: isExact ? 0 : 1,
    };
  });
}

// ────────────────────────────── المصاريف ──────────────────────────────

async function searchExpenses(
  db: NonNullable<ReturnType<typeof getDb>>,
  kind: SearchKind,
  query: string,
  limit: number,
  scopedBranchId: number | null,
  scopedOwnerId: number | null = null,
): Promise<SearchResult[]> {
  if (kind === "BARCODE" || kind === "PHONE") return [];

  const conds: any[] = [eq(expenses.status, "ACTIVE")];
  if (scopedBranchId !== null)
    conds.push(eq(expenses.branchId, scopedBranchId));
  if (scopedOwnerId !== null) conds.push(eq(expenses.createdBy, scopedOwnerId));

  const like_ = `%${escLike(query)}%`;
  const prefixLike = `${escLike(query)}%`;
  conds.push(
    or(
      sql`${expenses.description} LIKE ${like_} ESCAPE '!'`,
      sql`${expenses.referenceNumber} LIKE ${prefixLike} ESCAPE '!'`,
      sql`${expenses.payee} LIKE ${like_} ESCAPE '!'`,
    ),
  );

  const rows = await db
    .select({
      id: expenses.id,
      description: expenses.description,
      payee: expenses.payee,
      amount: expenses.amount,
      expenseDate: expenses.expenseDate,
      category: expenses.category,
      referenceNumber: expenses.referenceNumber,
    })
    .from(expenses)
    .where(and(...conds))
    .orderBy(desc(expenses.expenseDate), desc(expenses.id))
    .limit(limit);

  return rows.map((r) => ({
    type: "EXPENSE" as const,
    id: r.id,
    title: `مصروف — ${r.description?.slice(0, 80) || r.payee || `#${r.id}`}`,
    subtitle:
      ["نافذ", r.payee, r.referenceNumber].filter(Boolean).join(" · ") ||
      r.category,
    meta: `${r.amount} د.ع · ${r.expenseDate}`,
    route: `/treasury?tab=expenses&focus=${r.id}`,
    rank: 2,
  }));
}

export {
  searchInvoices,
  searchQuotations,
  searchWorkOrders,
  searchPurchaseOrders,
  searchExpenses,
};
