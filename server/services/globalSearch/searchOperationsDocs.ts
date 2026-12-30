import { and, desc, eq, isNotNull, ne, or, sql } from "drizzle-orm";
import {
  customers,
  deliveryConsignments,
  onlineOrders,
  receipts,
  supplierInvoices,
  suppliers,
} from "../../../drizzle/schema";
import { getDb } from "../../db";
import { escLike } from "../../lib/sqlLike";
import { phoneSuffix10 } from "../../lib/phone";
import type { SearchKind, SearchResult } from "./types";
import { formatDate } from "./helpers";
import { stripDocPrefix } from "@shared/documentNumber";
import { canonicalizeTrackingRef, trackingCoreKey } from "@shared/barcodeScanner";
import { sqlTrackingCoreKey } from "../delivery/trackingRefPolicy";

const ONLINE_ORDER_STATUS_AR: Record<string, string> = {
  PENDING: "بانتظار التجهيز",
  PROCESSING: "قيد التجهيز",
  READY: "جاهز للإرسال",
  SHIPPED: "مع التوصيل",
  DELIVERED: "مُسلَّم",
  CANCELLED: "ملغى",
};

const PARCEL_STATUS_AR: Record<string, string> = {
  ASSIGNED: "مُسنَد للمندوب",
  ACCEPTED: "مقبول",
  PICKED_UP: "مُستلَم من الفرع",
  OUT_FOR_DELIVERY: "بطريقه للزبون",
  DELIVERED: "مُسلَّم",
  FAILED: "تعذّر التسليم",
  RETURNED: "مرتجع من التوصيل",
  CANCELLED: "ملغى",
};

const SUPPLIER_INVOICE_STATUS_AR: Record<string, string> = {
  DRAFT: "مسودة",
  ON_HOLD: "معلّقة",
  MATCHED: "مطابقة",
  POSTED: "مرحّلة",
  REVERSED: "معكوسة",
};

export async function searchOnlineOrders(
  db: NonNullable<ReturnType<typeof getDb>>,
  kind: SearchKind,
  query: string,
  limit: number,
  scopedBranchId: number | null,
): Promise<SearchResult[]> {
  if (typeof (db as { select?: unknown })?.select !== "function") return [];
  const conds: any[] = [];
  if (scopedBranchId !== null) {
    conds.push(eq(onlineOrders.branchId, scopedBranchId));
  }

  const stripped = stripDocPrefix(query.trim());
  const sfx = phoneSuffix10(query);
  const like_ = `%${escLike(query)}%`;
  const prefixLike = `${escLike(query)}%`;
  const isShortNumericDoc = kind === "DOC_NUMBER" && /^\d{1,7}$/.test(query);

  if (kind === "PHONE") {
    const sfxTail = sfx ? `%${escLike(sfx)}` : prefixLike;
    conds.push(
      or(
        sql`${customers.phone} LIKE ${sfxTail} ESCAPE '!'`,
        sql`${customers.phone2} LIKE ${sfxTail} ESCAPE '!'`,
        sql`${customers.phone3} LIKE ${sfxTail} ESCAPE '!'`,
        sql`${customers.whatsapp} LIKE ${sfxTail} ESCAPE '!'`,
      ),
    );
  } else if (kind === "BARCODE" || kind === "DOC_NUMBER") {
    const docConds = [
      eq(onlineOrders.orderNumber, query),
      sql`${onlineOrders.orderNumber} LIKE ${prefixLike} ESCAPE '!'`,
      sql`${onlineOrders.trackingNumber} LIKE ${prefixLike} ESCAPE '!'`,
    ];
    if (isShortNumericDoc) {
      docConds.push(sql`${onlineOrders.orderNumber} LIKE ${`%-${escLike(query)}`} ESCAPE '!'`);
    }
    if (stripped !== query) {
      const strippedPrefix = `${escLike(stripped)}%`;
      docConds.push(
        eq(onlineOrders.orderNumber, stripped),
        sql`${onlineOrders.orderNumber} LIKE ${strippedPrefix} ESCAPE '!'`,
      );
    }
    conds.push(or(...docConds));
  } else {
    const textConds = [
      sql`${onlineOrders.orderNumber} LIKE ${prefixLike} ESCAPE '!'`,
      sql`${onlineOrders.trackingNumber} LIKE ${prefixLike} ESCAPE '!'`,
      sql`${customers.name} LIKE ${like_} ESCAPE '!'`,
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
      id: onlineOrders.id,
      orderNumber: onlineOrders.orderNumber,
      customerName: customers.name,
      customerPhone: sql<string | null>`COALESCE(NULLIF(${customers.phone}, ''), NULLIF(${customers.whatsapp}, ''))`,
      total: onlineOrders.total,
      orderDate: onlineOrders.orderDate,
      status: onlineOrders.status,
    })
    .from(onlineOrders)
    .leftJoin(customers, eq(customers.id, onlineOrders.customerId))
    .where(and(...conds))
    .orderBy(desc(onlineOrders.orderDate), desc(onlineOrders.id))
    .limit(limit);

  return rows.map((r) => {
    const isExact =
      r.orderNumber === query ||
      (stripped !== query && r.orderNumber === stripped);
    const statusLabel = ONLINE_ORDER_STATUS_AR[r.status ?? ""] ?? r.status ?? "";
    return {
      type: "ONLINE_ORDER" as const,
      id: Number(r.id),
      title: r.orderNumber,
      subtitle: [r.customerName || "زبون متجر", r.customerPhone].filter(Boolean).join(" · "),
      meta: `${r.total} د.ع · ${formatDate(r.orderDate)}${statusLabel ? ` · ${statusLabel}` : ""}`,
      route: `/store-admin?tab=orders&orderId=${Number(r.id)}`,
      rank: isExact ? 0 : kind === "PHONE" ? 1 : 2,
    };
  });
}

export async function searchDeliveryConsignments(
  db: NonNullable<ReturnType<typeof getDb>>,
  kind: SearchKind,
  query: string,
  limit: number,
  scopedBranchId: number | null,
): Promise<SearchResult[]> {
  if (typeof (db as { select?: unknown })?.select !== "function") return [];
  const conds: any[] = [];
  if (scopedBranchId !== null) {
    conds.push(eq(deliveryConsignments.branchId, scopedBranchId));
  }

  const stripped = stripDocPrefix(query.trim());
  const trackingQuery = canonicalizeTrackingRef(query);
  const trackingCore = trackingCoreKey(query);
  const sfx = phoneSuffix10(query);
  const like_ = `%${escLike(query)}%`;
  const prefixLike = `${escLike(query)}%`;
  const trackingPrefixLike = trackingQuery ? `${escLike(trackingQuery)}%` : prefixLike;
  const trackingCorePrefixLike = trackingCore ? `${escLike(trackingCore)}%` : prefixLike;
  const isShortNumericDoc = kind === "DOC_NUMBER" && /^\d{1,7}$/.test(query);

  if (kind === "PHONE") {
    const sfxTail = sfx ? `%${escLike(sfx)}` : prefixLike;
    conds.push(
      or(
        sql`${deliveryConsignments.recipientPhone} LIKE ${sfxTail} ESCAPE '!'`,
        sql`${customers.phone} LIKE ${sfxTail} ESCAPE '!'`,
        sql`${customers.whatsapp} LIKE ${sfxTail} ESCAPE '!'`,
        trackingQuery ? eq(deliveryConsignments.externalTrackingRef, trackingQuery) : undefined,
        trackingCore
          ? eq(sqlTrackingCoreKey(deliveryConsignments.externalTrackingRef), trackingCore)
          : undefined,
      ),
    );
  } else if (kind === "BARCODE" || kind === "DOC_NUMBER") {
    const docConds = [
      eq(deliveryConsignments.consignmentNumber, query),
      sql`${deliveryConsignments.consignmentNumber} LIKE ${prefixLike} ESCAPE '!'`,
      trackingQuery ? eq(deliveryConsignments.externalTrackingRef, trackingQuery) : undefined,
      trackingQuery
        ? sql`${deliveryConsignments.externalTrackingRef} LIKE ${trackingPrefixLike} ESCAPE '!'`
        : undefined,
      trackingCore
        ? eq(sqlTrackingCoreKey(deliveryConsignments.externalTrackingRef), trackingCore)
        : undefined,
    ];
    if (trackingCore && trackingCore.length >= 2) {
      docConds.push(
        sql`${sqlTrackingCoreKey(deliveryConsignments.externalTrackingRef)} LIKE ${trackingCorePrefixLike} ESCAPE '!'`,
      );
    }
    if (isShortNumericDoc) {
      docConds.push(sql`${deliveryConsignments.consignmentNumber} LIKE ${`%-${escLike(query)}`} ESCAPE '!'`);
    }
    if (stripped !== query) {
      const strippedPrefix = `${escLike(stripped)}%`;
      docConds.push(
        eq(deliveryConsignments.consignmentNumber, stripped),
        sql`${deliveryConsignments.consignmentNumber} LIKE ${strippedPrefix} ESCAPE '!'`,
      );
    }
    conds.push(or(...docConds));
  } else {
    const textConds = [
      sql`${deliveryConsignments.consignmentNumber} LIKE ${prefixLike} ESCAPE '!'`,
      sql`${deliveryConsignments.recipientName} LIKE ${like_} ESCAPE '!'`,
      trackingQuery ? eq(deliveryConsignments.externalTrackingRef, trackingQuery) : undefined,
      trackingQuery
        ? sql`${deliveryConsignments.externalTrackingRef} LIKE ${trackingPrefixLike} ESCAPE '!'`
        : undefined,
      trackingCore
        ? eq(sqlTrackingCoreKey(deliveryConsignments.externalTrackingRef), trackingCore)
        : undefined,
    ];
    if (trackingCore && trackingCore.length >= 2) {
      textConds.push(
        sql`${sqlTrackingCoreKey(deliveryConsignments.externalTrackingRef)} LIKE ${trackingCorePrefixLike} ESCAPE '!'`,
      );
    }
    if (sfx) {
      const sfxTail = `%${escLike(sfx)}`;
      textConds.push(sql`${deliveryConsignments.recipientPhone} LIKE ${sfxTail} ESCAPE '!'`);
    }
    conds.push(or(...textConds));
  }

  const sqlExactMatch = or(
    eq(deliveryConsignments.consignmentNumber, query),
    stripped !== query ? eq(deliveryConsignments.consignmentNumber, stripped) : undefined,
    trackingQuery ? eq(deliveryConsignments.externalTrackingRef, trackingQuery) : undefined,
  );
  const sqlCoreMatch = trackingCore
    ? eq(sqlTrackingCoreKey(deliveryConsignments.externalTrackingRef), trackingCore)
    : undefined;
  const sqlPriorityRank = sql<number>`CASE WHEN ${sqlExactMatch ?? sql`FALSE`} THEN 0 WHEN ${sqlCoreMatch ?? sql`FALSE`} THEN 1 ELSE 2 END`;

  const rows = await db
    .select({
      id: deliveryConsignments.id,
      consignmentNumber: deliveryConsignments.consignmentNumber,
      externalTrackingRef: deliveryConsignments.externalTrackingRef,
      recipientName: deliveryConsignments.recipientName,
      recipientPhone: deliveryConsignments.recipientPhone,
      customerName: customers.name,
      codAmount: deliveryConsignments.codAmount,
      parcelStatus: deliveryConsignments.parcelStatus,
    })
    .from(deliveryConsignments)
    .leftJoin(customers, eq(customers.id, deliveryConsignments.endCustomerId))
    .where(and(...conds))
    .orderBy(sqlPriorityRank, desc(deliveryConsignments.id))
    .limit(limit);

  return rows.map((r) => {
    const refLower = canonicalizeTrackingRef(r.externalTrackingRef).toLowerCase();
    const isExactDoc =
      r.consignmentNumber === query ||
      (stripped !== query && r.consignmentNumber === stripped);
    const isExactTracking =
      Boolean(trackingQuery && refLower && refLower === trackingQuery.toLowerCase());
    const isCoreTracking =
      Boolean(!isExactTracking && trackingCore && r.externalTrackingRef && trackingCoreKey(r.externalTrackingRef) === trackingCore);
    const statusLabel = PARCEL_STATUS_AR[r.parcelStatus ?? ""] ?? r.parcelStatus ?? "";
    return {
      type: "DELIVERY_CONSIGNMENT" as const,
      id: Number(r.id),
      title: r.consignmentNumber,
      subtitle: [
        r.recipientName || r.customerName || "طرد توصيل",
        r.recipientPhone,
        r.externalTrackingRef ? `بوليصة: ${r.externalTrackingRef}` : null,
      ]
        .filter(Boolean)
        .join(" · "),
      meta: `تحصيل: ${r.codAmount} د.ع${statusLabel ? ` · ${statusLabel}` : ""}`,
      route: `/delivery?tab=followup&q=${encodeURIComponent(r.consignmentNumber)}`,
      rank: isExactDoc || isExactTracking ? 0 : isCoreTracking || kind === "PHONE" ? 1 : 2,
    };
  });
}

export async function searchSupplierInvoices(
  db: NonNullable<ReturnType<typeof getDb>>,
  kind: SearchKind,
  query: string,
  limit: number,
  scopedBranchId: number | null,
  canSeeCost = false,
): Promise<SearchResult[]> {
  if (typeof (db as { select?: unknown })?.select !== "function") return [];
  if (kind === "PHONE") return [];
  const conds: any[] = [ne(supplierInvoices.draftState, "VOIDED")];
  if (scopedBranchId !== null) {
    conds.push(eq(supplierInvoices.branchId, scopedBranchId));
  }

  const stripped = query.trim().replace(/^SINV[-\s]?/i, "");
  const like_ = `%${escLike(query)}%`;
  const prefixLike = `${escLike(query)}%`;

  const matchConds = [
    eq(supplierInvoices.invoiceNumber, query),
    sql`${supplierInvoices.invoiceNumber} LIKE ${prefixLike} ESCAPE '!'`,
    sql`${supplierInvoices.externalInvoiceNumber} LIKE ${prefixLike} ESCAPE '!'`,
    sql`${suppliers.name} LIKE ${like_} ESCAPE '!'`,
  ];
  if (stripped && stripped !== query) {
    const strippedPrefix = `${escLike(stripped)}%`;
    matchConds.push(
      eq(supplierInvoices.invoiceNumber, stripped),
      sql`${supplierInvoices.invoiceNumber} LIKE ${strippedPrefix} ESCAPE '!'`,
      sql`${supplierInvoices.externalInvoiceNumber} LIKE ${strippedPrefix} ESCAPE '!'`,
    );
  }
  conds.push(or(...matchConds));

  const rows = await db
    .select({
      id: supplierInvoices.id,
      invoiceNumber: supplierInvoices.invoiceNumber,
      externalInvoiceNumber: supplierInvoices.externalInvoiceNumber,
      supplierName: suppliers.name,
      totalAmount: supplierInvoices.totalAmount,
      currency: supplierInvoices.currency,
      usdTotal: supplierInvoices.usdTotal,
      invoiceDate: supplierInvoices.invoiceDate,
      status: supplierInvoices.status,
    })
    .from(supplierInvoices)
    .leftJoin(suppliers, eq(suppliers.id, supplierInvoices.supplierId))
    .where(and(...conds))
    .orderBy(desc(supplierInvoices.id))
    .limit(limit);

  return rows.map((r) => {
    const isExact =
      r.invoiceNumber === query ||
      r.externalInvoiceNumber === query ||
      (stripped !== query && r.invoiceNumber === stripped);
    const statusLabel = SUPPLIER_INVOICE_STATUS_AR[r.status ?? ""] ?? r.status ?? "";
    const amountLabel =
      r.currency === "USD" && r.usdTotal
        ? `${r.usdTotal} USD`
        : `${r.totalAmount} د.ع`;
    return {
      type: "SUPPLIER_INVOICE" as const,
      id: Number(r.id),
      title: r.invoiceNumber,
      subtitle: [r.supplierName || "مورّد", r.externalInvoiceNumber ? `ورقية: ${r.externalInvoiceNumber}` : null]
        .filter(Boolean)
        .join(" · "),
      meta: [canSeeCost ? amountLabel : null, r.invoiceDate, statusLabel || null]
        .filter(Boolean)
        .join(" · "),
      route: `/purchases?tab=supplier-invoice-approvals&invoiceId=${Number(r.id)}`,
      rank: isExact ? 0 : 1,
    };
  });
}

export async function searchVouchers(
  db: NonNullable<ReturnType<typeof getDb>>,
  kind: SearchKind,
  query: string,
  limit: number,
  scopedBranchId: number | null,
): Promise<SearchResult[]> {
  if (typeof (db as { select?: unknown })?.select !== "function") return [];
  if (kind === "PHONE") return [];
  const conds: any[] = [isNotNull(receipts.voucherNumber)];
  if (scopedBranchId !== null) {
    conds.push(eq(receipts.branchId, scopedBranchId));
  }

  const stripped = stripDocPrefix(query.trim()).replace(/^(?:RV|PV)[-\s]?/i, "");
  const like_ = `%${escLike(query)}%`;
  const prefixLike = `${escLike(query)}%`;
  const isShortNumericDoc = kind === "DOC_NUMBER" && /^\d{1,7}$/.test(query);

  const matchConds = [
    eq(receipts.voucherNumber, query),
    sql`${receipts.voucherNumber} LIKE ${prefixLike} ESCAPE '!'`,
    sql`${receipts.referenceNumber} LIKE ${prefixLike} ESCAPE '!'`,
    sql`${receipts.counterpartyName} LIKE ${like_} ESCAPE '!'`,
    sql`${receipts.description} LIKE ${like_} ESCAPE '!'`,
  ];
  if (isShortNumericDoc) {
    matchConds.push(sql`${receipts.voucherNumber} LIKE ${`%-${escLike(query)}`} ESCAPE '!'`);
  }
  if (stripped && stripped !== query) {
    const strippedPrefix = `${escLike(stripped)}%`;
    matchConds.push(
      eq(receipts.voucherNumber, stripped),
      sql`${receipts.voucherNumber} LIKE ${strippedPrefix} ESCAPE '!'`,
    );
  }
  conds.push(or(...matchConds));

  const rows = await db
    .select({
      id: receipts.id,
      voucherNumber: receipts.voucherNumber,
      direction: receipts.direction,
      amount: receipts.amount,
      counterpartyName: receipts.counterpartyName,
      description: receipts.description,
      createdAt: receipts.createdAt,
    })
    .from(receipts)
    .where(and(...conds))
    .orderBy(desc(receipts.id))
    .limit(limit);

  return rows.map((r) => {
    const vNum = r.voucherNumber ?? `#${r.id}`;
    const isExact = vNum === query || (stripped !== query && vNum === stripped);
    const kindAr = r.direction === "OUT" ? "وصل صرف" : "وصل قبض";
    return {
      type: "VOUCHER" as const,
      id: Number(r.id),
      title: `${kindAr} — ${vNum}`,
      subtitle: [r.counterpartyName, r.description?.slice(0, 70)].filter(Boolean).join(" · ") || null,
      meta: `${r.amount} د.ع · ${formatDate(r.createdAt)}`,
      route: `/treasury?tab=vouchers&q=${encodeURIComponent(vNum)}`,
      rank: isExact ? 0 : 2,
    };
  });
}
