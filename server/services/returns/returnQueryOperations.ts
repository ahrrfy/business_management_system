import Decimal from "decimal.js";
import { TRPCError } from "@trpc/server";
import { and, desc, eq, gte, inArray, isNotNull, isNull, lte, or, sql } from "drizzle-orm";
import { appErrorMessage } from "@shared/errors";
import {
  moduleAccessAllowed,
  type PermissionMap,
  type RoleKey,
} from "@shared/permissions";
import { variantDescriptor } from "@shared/variantDisplay";
import { isDeadInvoice } from "@shared/predicates/isDeadInvoice";
import {
  addQuantities,
  quantityNumber,
  subtractQuantities,
} from "@shared/quantity";
import {
  accountingEntries,
  auditLogs,
  branchStock,
  customers,
  invoiceItems,
  invoices,
  productPrices,
  productUnits,
  productVariants,
  products,
  receipts,
  returnRequests,
  salesControlRequests,
  shifts,
  users,
  workOrders,
} from "../../../drizzle/schema";
import { getDb } from "../../db";
import { escLike } from "../../lib/sqlLike";
import { storedCanonicalOperationAllowed } from "../authorization/operationAuthority";
import { todayUtcDate } from "../businessDay";
import { resolveBarcodeOwner } from "../catalog/barcodeAliases";
import { money, round2 } from "../money";
import { getOpenShifts } from "../treasury/openShifts";
import { computeTreasuryCashBalance } from "../cash/cashAvailability";
import { maySeeDrawerCash } from "@shared/workOrderControlAuthority";
import { withTx } from "../tx";
import { parseReturnRequestLinesJson } from "./requests";
import {
  loadInvoiceReturnableExtraCharges,
} from "./invoiceExtraChargesReversal";
import { RETURN_EXECUTED_AUDIT_ACTION } from "./auditActions";
import {
  combineReturnAudits,
  matchReturnAudit,
  returnNumberFromText,
  returnReceiptId,
  SALES_RETURN_CART_RESULT_ACTION,
} from "./cartAuditIdentity";
import {
  buildInvoiceChannelCondition,
  type ForensicInvoiceScope,
} from "./forensicTraceService";
import { loadRefundCaps, SURFACED_REFUND_METHODS } from "./refundCaps";

export type ReturnQueryActor = {
  id: number;
  role: string;
  branchId?: number | null;
  isOwner?: boolean;
};

export type ReturnInvoiceQueryActor = ReturnQueryActor & {
  permissionsOverride?: unknown;
  resolvedOperationalCaps?: {
    maxRefundAmountIqd?: string | null;
  } | null;
  canonicalUser: Parameters<typeof storedCanonicalOperationAllowed>[0];
  invoiceScope: ForensicInvoiceScope | null;
};

export async function loadReturnTargetInvoiceMeta(invoiceId: number) {
  const [invRow] = await withTx(
    async (tx) =>
      tx
        .select({
          sourceType: invoices.sourceType,
          branchId: invoices.branchId,
          createdBy: invoices.createdBy,
          workOrderCreatedBy: workOrders.createdBy,
        })
        .from(invoices)
        .leftJoin(workOrders, eq(workOrders.invoiceId, invoices.id))
        .where(eq(invoices.id, invoiceId))
        .limit(1),
    { gate: "NONE" },
  );
  return invRow ?? null;
}

export async function getReturnRequestDetail(
  requestId: number,
  actor: ReturnQueryActor,
) {
  const db = getDb();
  if (!db) return null;
  const [req] = await db
    .select({
      id: returnRequests.id,
      invoiceId: returnRequests.invoiceId,
      branchId: returnRequests.branchId,
      linesJson: returnRequests.linesJson,
      reason: returnRequests.reason,
      status: returnRequests.status,
      createdBy: returnRequests.createdBy,
      createdByName: users.name,
    })
    .from(returnRequests)
    .leftJoin(users, eq(returnRequests.createdBy, users.id))
    .where(eq(returnRequests.id, requestId))
    .limit(1);
  if (!req) return null;
  if (
    actor.role !== "admin" &&
    Number(req.branchId) !== Number(actor.branchId)
  ) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: appErrorMessage({
        what: "الطلب لا يخصّ فرعك",
        why: "لا يسمح لمدير الفرع باستعراض طلبات مرتجع تابعة لفرع تشغيلي آخر",
        doThis: "استعرض طلبات فرعك المسند فقط أو راجع الإدارة العليا",
      }),
    });
  }
  const parsed = parseReturnRequestLinesJson(req.linesJson);
  return {
    id: Number(req.id),
    invoiceId: Number(req.invoiceId),
    status: req.status,
    reason: req.reason,
    createdBy: Number(req.createdBy),
    createdByName: req.createdByName ?? null,
    lines: parsed.lines,
    extraChargeLines: parsed.extraChargeLines,
    hasExplicitExtraSelection: parsed.hasExplicitExtraSelection,
  };
}

export async function listSalesReturnEntries(
  input:
    | {
        customerId?: number;
        branchId?: number;
        from?: string;
        to?: string;
        limit?: number;
        offset?: number;
        q?: string;
        createdBy?: number;
      }
    | undefined,
  actor: ReturnQueryActor,
) {
  let branchId: number | undefined;
  if (actor.role === "admin") {
    branchId = input?.branchId;
  } else if (actor.branchId != null) {
    branchId = Number(actor.branchId);
  } else {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: appErrorMessage({
        what: "تعذر عرض سجل المرتجعات",
        why: "لا فرع مُسنَد لهذا المستخدم",
        doThis: "سجّل الدخول بحسابٍ مُسنَد لفرعٍ لعرض المرتجعات الخاصة به",
      }),
    });
  }

  const db = getDb();
  if (!db) return { rows: [], total: 0 };
  const limit = Math.min(Math.max(input?.limit ?? 50, 1), 200);
  const offset = input?.offset ?? 0;
  const where = [
    eq(accountingEntries.entryType, "RETURN"),
    isNull(accountingEntries.supplierId),
    isNotNull(accountingEntries.invoiceId),
    sql`${invoices.status} <> 'SUPERSEDED'`,
  ];
  if (input?.customerId)
    where.push(eq(accountingEntries.customerId, input.customerId));
  if (branchId) where.push(eq(accountingEntries.branchId, branchId));
  if (input?.from)
    where.push(
      gte(
        accountingEntries.entryDate,
        new Date(input.from + "T00:00:00.000Z"),
      ),
    );
  if (input?.to)
    where.push(
      lte(
        accountingEntries.entryDate,
        new Date(input.to + "T00:00:00.000Z"),
      ),
    );
  if (input?.createdBy)
    where.push(eq(accountingEntries.createdBy, input.createdBy));
  if (input?.q) {
    const pat = `%${escLike(input.q)}%`;
    where.push(sql`${invoices.invoiceNumber} LIKE ${pat} ESCAPE '!'`);
  }

  const rows = await db
    .select({
      id: accountingEntries.id,
      entryDate: accountingEntries.entryDate,
      branchId: accountingEntries.branchId,
      invoiceId: accountingEntries.invoiceId,
      invoiceNumber: invoices.invoiceNumber,
      customerId: accountingEntries.customerId,
      customerName: customers.name,
      customerPhone: sql<
        string | null
      >`COALESCE(NULLIF(${customers.whatsapp}, ''), NULLIF(${customers.phone}, ''), NULLIF(${customers.phone2}, ''), NULLIF(${customers.phone3}, ''))`,
      amount: accountingEntries.amount,
      notes: accountingEntries.notes,
      createdAt: accountingEntries.createdAt,
      performedBy: accountingEntries.createdBy,
      performedByName: accountingEntries.createdByNameSnapshot,
    })
    .from(accountingEntries)
    .leftJoin(invoices, eq(accountingEntries.invoiceId, invoices.id))
    .leftJoin(customers, eq(accountingEntries.customerId, customers.id))
    .where(and(...where))
    .orderBy(sql`${accountingEntries.id} DESC`)
    .limit(limit)
    .offset(offset);

  let total: number;
  if (offset === 0 && rows.length < limit) {
    total = rows.length;
  } else {
    const totalRow = await db
      .select({ c: sql<number>`COUNT(*)` })
      .from(accountingEntries)
      .leftJoin(invoices, eq(accountingEntries.invoiceId, invoices.id))
      .where(and(...where));
    total = Number(totalRow[0]?.c ?? 0);
  }

  return { rows, total };
}

export async function listSalesReturnPerformers(
  input: { branchId?: number } | undefined,
  actor: ReturnQueryActor,
) {
  const db = getDb();
  if (!db) return [] as { id: number; name: string }[];
  let branchId: number | undefined;
  if (actor.role === "admin") {
    branchId = input?.branchId;
  } else if (actor.branchId != null) {
    branchId = Number(actor.branchId);
  } else {
    return [];
  }
  const where = [
    eq(accountingEntries.entryType, "RETURN"),
    isNull(accountingEntries.supplierId),
    isNotNull(accountingEntries.invoiceId),
    isNotNull(accountingEntries.createdBy),
  ];
  if (branchId != null)
    where.push(eq(accountingEntries.branchId, branchId));
  const rows = await db
    .select({
      id: accountingEntries.createdBy,
      name: sql<string>`COALESCE(MAX(${accountingEntries.createdByNameSnapshot}), MAX(${users.name}), '—')`,
    })
    .from(accountingEntries)
    .leftJoin(users, eq(accountingEntries.createdBy, users.id))
    .where(and(...where))
    .groupBy(accountingEntries.createdBy)
    .orderBy(sql`name ASC`);
  return rows.map((r) => ({ id: Number(r.id), name: r.name }));
}

export async function getReturnableInvoiceDetail(
  invoiceId: number,
  actor: ReturnInvoiceQueryActor,
) {
  const db = getDb();
  if (!db) return null;
  if (!actor.invoiceScope) return null;
  const invoiceChannelCondition = buildInvoiceChannelCondition(actor.invoiceScope);
  const loadScopedInvoice = async (targetId: number) => {
    const inv = (
      await db
        .select({
          id: invoices.id,
          invoiceNumber: invoices.invoiceNumber,
          status: invoices.status,
          branchId: invoices.branchId,
          sourceType: invoices.sourceType,
          createdBy: invoices.createdBy,
          workOrderCreatedBy: workOrders.createdBy,
          invoiceDate: invoices.invoiceDate,
          shiftId: invoices.shiftId,
          customerId: invoices.customerId,
          customerName: customers.name,
          subtotal: invoices.subtotal,
          discountAmount: invoices.discountAmount,
          taxAmount: invoices.taxAmount,
          total: invoices.total,
          paidAmount: invoices.paidAmount,
          correctedByInvoiceId: invoices.correctedByInvoiceId,
          returnedTotal: invoices.returnedTotal,
          paymentMethod: invoices.paymentMethod,
        })
        .from(invoices)
        .leftJoin(customers, eq(invoices.customerId, customers.id))
        .leftJoin(workOrders, eq(workOrders.invoiceId, invoices.id))
        .leftJoin(shifts, eq(invoices.shiftId, shifts.id))
        .where(and(eq(invoices.id, targetId), invoiceChannelCondition))
        .limit(1)
    )[0];
    if (!inv) return null;
    if (
      actor.role !== "admin" &&
      Number(inv.branchId) !== Number(actor.branchId)
    ) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: appErrorMessage({
          what: "تعذّر قراءة تفاصيل الفاتورة",
          why: "الفاتورة تنتمي إلى فرع آخر غير فرعك المسند",
          doThis: "افتح الفاتورة من فرعها الأصلي أو عبر حساب إداري",
        }),
      });
    }
    if (inv.sourceType === "WORKORDER") {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "تعذّر تحميل تفاصيل الفاتورة للمرتجع",
          why: "فاتورة أمر الشغل لا تقبل المرتجع المباشر من مسار المبيعات",
          doThis: "توجّه إلى شاشة أمر الشغل ونفّذ عكس التسليم من هناك",
        }),
      });
    }
    return inv;
  };

  const scanned = await loadScopedInvoice(invoiceId);
  if (!scanned) return null;
  let inv = scanned;
  const visited = new Set<number>([Number(inv.id)]);
  while (inv.status === "SUPERSEDED") {
    const nextId = Number(inv.correctedByInvoiceId);
    if (!Number.isSafeInteger(nextId) || nextId <= 0 || visited.has(nextId) || visited.size >= 32) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "تعذر تحميل الفاتورة الحالية للمرتجع",
          why: "رابط الفاتورة المصححة غير صالح أو يحتوي حلقة",
          doThis: "افتح سجل الفاتورة وراجع الإدارة لتحديد آخر فاتورة صحيحة قبل الإرجاع",
        }),
      });
    }
    visited.add(nextId);
    const next = await loadScopedInvoice(nextId);
    if (!next) return null;
    inv = next;
  }

  const rows = await db
    .select({
      invoiceItemId: invoiceItems.id,
      productName: products.name,
      isBundle: products.isBundle,
      variantName: productVariants.variantName,
      color: productVariants.color,
      colorHex: productVariants.colorHex,
      size: productVariants.size,
      variantKind: productVariants.variantKind,
      sku: productVariants.sku,
      barcode: productUnits.barcode,
      unitName: productUnits.unitName,
      conversionFactor: productUnits.conversionFactor,
      baseQuantity: invoiceItems.baseQuantity,
      returnedBaseQuantity: invoiceItems.returnedBaseQuantity,
      unitPrice: invoiceItems.unitPrice,
      total: invoiceItems.total,
    })
    .from(invoiceItems)
    .innerJoin(productVariants, eq(invoiceItems.variantId, productVariants.id))
    .innerJoin(products, eq(productVariants.productId, products.id))
    .leftJoin(productUnits, eq(invoiceItems.productUnitId, productUnits.id))
    .where(eq(invoiceItems.invoiceId, Number(inv.id)));

  const items = rows.map((r) => {
    const descLabel = variantDescriptor({
      productName: r.productName,
      variantName: r.variantName,
      color: r.color,
      size: r.size,
      variantKind: r.variantKind,
      sku: r.sku,
    });
    const variantLabel = descLabel || r.sku || "";
    const remaining = subtractQuantities(
      r.baseQuantity ?? 0,
      r.returnedBaseQuantity ?? 0,
    );
    const conversionFactor = Number(r.conversionFactor ?? 1) || 1;
    const baseUnitName = r.isBundle ? "بكج" : "قطعة";
    return {
      invoiceItemId: Number(r.invoiceItemId),
      productName: r.productName,
      isBundle: r.isBundle === true,
      variantLabel,
      color: r.color ?? null,
      size: r.size ?? null,
      colorHex: r.colorHex ?? null,
      variantKind: r.variantKind ?? null,
      barcode: r.barcode ?? null,
      sku: r.sku ?? null,
      unitName:
        r.isBundle && conversionFactor === 1
          ? "بكج"
          : r.unitName?.trim() || baseUnitName,
      baseUnitName,
      conversionFactor,
      baseQuantity: r.baseQuantity,
      returnedBaseQuantity: r.returnedBaseQuantity,
      remaining,
      unitPrice: r.unitPrice,
      total: r.total,
    };
  });

  const [goodsCaps, combinedCaps, extraCharges] = await Promise.all([
    loadRefundCaps(db, Number(inv.id)),
    loadRefundCaps(db, Number(inv.id), { includeExtraCharges: true }),
    loadInvoiceReturnableExtraCharges(db, Number(inv.id)),
  ]);
  const caps = extraCharges.hasRemaining ? combinedCaps : goodsCaps;
  const paidByMethod: Array<{ method: string; amount: string }> = [];
  caps.netByMethod.forEach((v, m) => {
    if (v.gt(0)) paidByMethod.push({ method: m, amount: v.toFixed(2) });
  });
  const isWalkIn = inv.customerId == null;
  const surfacedMethods = SURFACED_REFUND_METHODS;
  const hasMultiRail = paidByMethod.length > 1 || inv.paymentMethod === "MIXED";
  const refundOptions = surfacedMethods.map((m) => {
    const rawCap = caps.capByMethod.get(m) ?? money(0);
    const rawPaid = caps.netByMethod.get(m) ?? money(0);
    const effectiveCap =
      hasMultiRail && m !== "CASH"
        ? Decimal.min(rawCap, rawPaid)
        : rawCap;
    return {
      method: m,
      cap: effectiveCap.toFixed(2),
      paid: rawPaid.toFixed(2),
      blockedReason: effectiveCap.lte(0)
        ? isWalkIn
          ? caps.hasUnremittedDelivery
            ? "الطلب مرتبط بشحنة توصيل لم يورَّد نقدها بعد؛ سيتم عكس عهدة التوصيل آلياً دون إخراج نقد من الدرج."
            : "لا يوجد مقبوض يستوجب الرد؛ سجّل المرتجع بلا إخراج نقد وبلا وردية صرف."
          : "لا يوجد متبقٍّ من المقبوض على هذه الفاتورة — يبقى المرتجع بلا ردّ نقديّ متاحاً (يُخصَم من المتبقّي/الذمّة)"
        : null,
    };
  });

  const canUseTreasury =
    actor.role === "admin" || actor.role === "manager" || actor.isOwner === true;
  const exposeTreasuryCash =
    canUseTreasury ||
    maySeeDrawerCash(
      actor.role ?? "",
      (actor.permissionsOverride ?? null) as PermissionMap | null,
    );
  const [openShifts, treasuryBalance] = await Promise.all([
    getOpenShifts(
      {},
      {
        scopedBranchId: Number(inv.branchId),
        role:
          actor.role === "admin" || actor.role === "manager"
            ? actor.role
            : "cashier",
        userId: actor.id,
      },
    ),
    canUseTreasury && exposeTreasuryCash
      ? computeTreasuryCashBalance(db as never, Number(inv.branchId))
      : Promise.resolve(null),
  ]);
  const sourceShiftIdSet = new Set<number>([
    ...caps.cashReceiptShiftIds,
    ...(inv.shiftId != null && Number(inv.shiftId) > 0 ? [Number(inv.shiftId)] : []),
  ]);
  const refundShifts = openShifts.map((s) => ({
    shiftId: s.shiftId,
    userId: s.userId,
    userName: s.userName,
    shiftType: s.shiftType,
    expectedCash: s.expectedCash,
    isMine: Number(s.userId) === Number(actor.id),
    isSourceShift: sourceShiftIdSet.has(Number(s.shiftId)),
  }));

  const invoiceCreatedBy =
    inv.createdBy == null ? null : Number(inv.createdBy);
  const [governedPending] = await db
    .select({
      id: salesControlRequests.id,
      requestType: salesControlRequests.requestType,
      requestedBy: salesControlRequests.requestedBy,
      requestedByName: users.name,
      reason: salesControlRequests.reason,
      createdAt: salesControlRequests.createdAt,
    })
    .from(salesControlRequests)
    .leftJoin(users, eq(salesControlRequests.requestedBy, users.id))
    .where(
      and(
        eq(salesControlRequests.invoiceId, Number(inv.id)),
        eq(salesControlRequests.status, "PENDING"),
      ),
    )
    .limit(1);
  const [legacyPending] = await db
    .select({
      id: returnRequests.id,
      createdBy: returnRequests.createdBy,
      createdByName: users.name,
      reason: returnRequests.reason,
      createdAt: returnRequests.createdAt,
    })
    .from(returnRequests)
    .leftJoin(users, eq(returnRequests.createdBy, users.id))
    .where(
      and(
        eq(returnRequests.invoiceId, Number(inv.id)),
        eq(returnRequests.status, "PENDING_APPROVAL"),
      ),
    )
    .limit(1);

  const canReviewRole =
    actor.isOwner === true ||
    actor.role === "admin" ||
    moduleAccessAllowed(
      actor.role as RoleKey,
      (actor.permissionsOverride ?? null) as PermissionMap | null,
      "sales",
      "FULL",
      ["manager"],
    );
  const canApproveUnlimited =
    actor.isOwner === true ||
    actor.role === "admin" ||
    (storedCanonicalOperationAllowed(actor.canonicalUser, "salesControl.approve") ??
      moduleAccessAllowed(
        actor.role as RoleKey,
        (actor.permissionsOverride ?? null) as PermissionMap | null,
        "sales",
        "FULL",
        ["manager", "admin"],
      ));
  const invBusinessDate =
    inv.invoiceDate instanceof Date
      ? inv.invoiceDate.toISOString().slice(0, 10)
      : String(inv.invoiceDate ?? "").slice(0, 10);

  return {
    directReturnPolicy: {
      canApproveUnlimited,
      maxRefundAmountIqd:
        actor.resolvedOperationalCaps?.maxRefundAmountIqd ?? null,
      ownsTransaction:
        Number(inv.createdBy) === Number(actor.id) ||
        (inv.workOrderCreatedBy != null &&
          Number(inv.workOrderCreatedBy) === Number(actor.id)),
      sameBusinessDay: invBusinessDate === todayUtcDate(),
      sameOpenShift: refundShifts.some(
        (s) => s.isMine && Number(s.shiftId) === Number(inv.shiftId ?? -1),
      ),
    },
    refundPool: caps.pool.toFixed(2),
    goodsRefundPool: goodsCaps.pool.toFixed(2),
    refundOptions,
    refundShifts,
    sourceShiftIds: Array.from(sourceShiftIdSet),
    canUseTreasury,
    treasuryCash: treasuryBalance != null ? round2(treasuryBalance).toFixed(2) : null,
    pendingRequest: governedPending
      ? {
          source: "CONTROL" as const,
          id: Number(governedPending.id),
          requestType: governedPending.requestType,
          requestedBy: Number(governedPending.requestedBy),
          requestedByName: governedPending.requestedByName ?? null,
          reason: governedPending.reason,
          createdAt: governedPending.createdAt,
          isMine: Number(governedPending.requestedBy) === Number(actor.id),
          canReviewIt:
            actor.isOwner === true ||
            (canReviewRole &&
              Number(governedPending.requestedBy) !== Number(actor.id) &&
              Number(invoiceCreatedBy ?? -1) !== Number(actor.id)),
        }
      : legacyPending
        ? {
            source: "LEGACY" as const,
            id: Number(legacyPending.id),
            requestType: "SALES_RETURN" as const,
            requestedBy: Number(legacyPending.createdBy),
            requestedByName: legacyPending.createdByName ?? null,
            reason: legacyPending.reason,
            createdAt: legacyPending.createdAt,
            isMine: Number(legacyPending.createdBy) === Number(actor.id),
            canReviewIt:
              canReviewRole &&
              Number(legacyPending.createdBy) !== Number(actor.id) &&
              Number(invoiceCreatedBy ?? -1) !== Number(actor.id),
          }
        : null,
    walkInResolutionPolicy: isWalkIn
      ? {
          required: true as const,
          kind: "IMMEDIATE_REFUND" as const,
          method: "CASH" as const,
          methods: SURFACED_REFUND_METHODS,
          exactAmountRequired: true as const,
          deliveryCustodyReversal: caps.hasUnremittedDelivery,
          reasonRequired: true as const,
          dispositions: ["RESTOCK", "DAMAGED"] as const,
        }
      : null,
    id: Number(inv.id),
    scannedInvoiceId: invoiceId,
    scannedInvoiceNumber: scanned.invoiceNumber,
    invoiceNumber: inv.invoiceNumber,
    status: inv.status,
    branchId: Number(inv.branchId),
    customerId: inv.customerId === null ? null : Number(inv.customerId),
    customerName: inv.customerName ?? null,
    subtotal: inv.subtotal,
    discountAmount: inv.discountAmount,
    taxAmount: inv.taxAmount,
    total: inv.total,
    paidAmount: inv.paidAmount,
    combinedTotal: round2(money(inv.total).plus(money(extraCharges.total))).toFixed(2),
    combinedPaidAmount: round2(money(inv.paidAmount).plus(money(extraCharges.paidAmount))).toFixed(2),
    combinedReturnedTotal: round2(
      money(inv.returnedTotal ?? "0").plus(money(extraCharges.refundedTotal)),
    ).toFixed(2),
    refundablePaidAmount: caps.pool.toFixed(2),
    sourcePaidAmountIqd: Decimal.max(
      money(inv.paidAmount).plus(money(extraCharges.netPaidRemaining)),
      caps.pool,
      caps.unremittedDeliveryCustody,
    ).toFixed(2),
    unremittedDeliveryCustody: round2(caps.unremittedDeliveryCustody).toFixed(2),
    returnedTotal: inv.returnedTotal ?? "0",
    paymentMethod: inv.paymentMethod,
    paidByMethod,
    extraCharges,
    items,
  };
}

export async function inspectInvoiceForSalesReturn(
  invoiceNumber: string,
  actor: ReturnQueryActor & { invoiceScope: ForensicInvoiceScope | null },
) {
  const db = getDb();
  if (!db) return null;

  const actorBranchId =
    actor.branchId != null ? Number(actor.branchId) : null;
  const isAdmin = actor.role === "admin";
  if (!actor.invoiceScope) return null;
  const invoiceChannelCondition = buildInvoiceChannelCondition(actor.invoiceScope);
  const invoiceBranchCondition = !isAdmin
    ? actorBranchId != null
      ? eq(invoices.branchId, actorBranchId)
      : sql`1=0`
    : sql`1=1`;

  const rawNo = invoiceNumber.trim();
  const strippedNo = rawNo.replace(/^INV-/i, "");
  const prefixedNo = `INV-${strippedNo}`;

  const loadScopedInvoice = (condition: ReturnType<typeof eq>) =>
    db
      .select({
        id: invoices.id,
        invoiceNumber: invoices.invoiceNumber,
        status: invoices.status,
        sourceType: invoices.sourceType,
        branchId: invoices.branchId,
        customerId: invoices.customerId,
        customerName: customers.name,
        customerPhone: customers.phone,
        customerBalance: customers.currentBalance,
        subtotal: invoices.subtotal,
        discountAmount: invoices.discountAmount,
        taxAmount: invoices.taxAmount,
        total: invoices.total,
        paidAmount: invoices.paidAmount,
        returnedTotal: invoices.returnedTotal,
        paymentMethod: invoices.paymentMethod,
        createdAt: invoices.createdAt,
        correctedByInvoiceId: invoices.correctedByInvoiceId,
      })
      .from(invoices)
      .leftJoin(customers, eq(invoices.customerId, customers.id))
      .leftJoin(shifts, eq(invoices.shiftId, shifts.id))
      .where(
        and(
          condition,
          invoiceBranchCondition,
          invoiceChannelCondition,
        ),
      )
      .limit(1);

  let [inv] = await loadScopedInvoice(
    or(
      eq(invoices.invoiceNumber, rawNo),
      eq(invoices.invoiceNumber, strippedNo),
      eq(invoices.invoiceNumber, prefixedNo),
    )!,
  );

  if (!inv) return null;
  const scannedInvoiceNumber = inv.invoiceNumber;
  const visited = new Set<number>([Number(inv.id)]);
  while (inv.status === "SUPERSEDED") {
    const nextId = Number(inv.correctedByInvoiceId);
    if (
      inv.sourceType === "WORKORDER" ||
      !Number.isSafeInteger(nextId) ||
      nextId <= 0 ||
      visited.has(nextId) ||
      visited.size >= 32
    ) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "تعذر تحميل الفاتورة الحالية للمرتجع",
          why: "رابط الفاتورة المصححة غير صالح أو خارج مسار مرتجع المبيعات",
          doThis: "افتح سجل الفاتورة وحدد آخر فاتورة صحيحة قبل الإرجاع",
        }),
      });
    }
    visited.add(nextId);
    const [next] = await loadScopedInvoice(eq(invoices.id, nextId));
    if (!next) return null;
    inv = next;
  }

  if (inv.sourceType === "WORKORDER") {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: appErrorMessage({
        what: "تعذّر تحميل تفاصيل الفاتورة للمرتجع",
        why: "فاتورة أمر الشغل لا تقبل المرتجع المباشر من مسار المبيعات",
        doThis: "توجّه إلى شاشة أمر الشغل ونفّذ عكس التسليم من هناك",
      }),
    });
  }

  const isOtherBranch =
    !isAdmin &&
    actorBranchId != null &&
    inv.branchId != null &&
    Number(inv.branchId) !== Number(actorBranchId);

  const [goodsCaps, combinedCaps, extraCharges] = await Promise.all([
    loadRefundCaps(db, Number(inv.id)),
    loadRefundCaps(db, Number(inv.id), { includeExtraCharges: true }),
    loadInvoiceReturnableExtraCharges(db, Number(inv.id)),
  ]);
  const caps = extraCharges.hasRemaining ? combinedCaps : goodsCaps;
  const isDead =
    inv.status === "CANCELLED" ||
    (isDeadInvoice(inv.status) && !extraCharges.hasRemaining);
  const goodsRemainingTotal = Decimal.max(
    0,
    money(inv.total).minus(money(inv.returnedTotal ?? "0")),
  );
  const extraRemainingTotal = money(extraCharges.remainingTotal);
  const remainingInvoiceTotal = round2(goodsRemainingTotal.plus(extraRemainingTotal));
  const paidDec = round2(
    money(inv.paidAmount ?? "0").plus(money(extraCharges.netPaidRemaining)),
  );
  const maxRefundable = Decimal.min(remainingInvoiceTotal, caps.pool);
  const goodsUnpaid = Decimal.max(0, goodsRemainingTotal.minus(money(inv.paidAmount ?? "0")));
  const unpaidAmount = round2(goodsUnpaid.plus(money(extraCharges.unpaidRemaining)));
  const maxCreditOffsetAmount = round2(
    unpaidAmount.plus(caps.unremittedDeliveryCustody),
  );
  const subtotalDec = money(inv.subtotal ?? "0");
  const discountDec = money(inv.discountAmount ?? "0");
  const taxDec = money(inv.taxAmount ?? "0");
  const invoiceMerchandiseRevenue = round2(
    Decimal.max(0, subtotalDec.minus(discountDec)),
  );

  const itemRows = await db
    .select({
      invoiceItemId: invoiceItems.id,
      variantId: invoiceItems.variantId,
      productUnitId: invoiceItems.productUnitId,
      productName: products.name,
      isBundle: products.isBundle,
      isService: products.isService,
      isGift: invoiceItems.isGift,
      variantName: productVariants.variantName,
      color: productVariants.color,
      colorHex: productVariants.colorHex,
      size: productVariants.size,
      variantKind: productVariants.variantKind,
      sku: productVariants.sku,
      barcode: productUnits.barcode,
      unitName: productUnits.unitName,
      conversionFactor: productUnits.conversionFactor,
      baseQuantity: invoiceItems.baseQuantity,
      returnedBaseQuantity: invoiceItems.returnedBaseQuantity,
      unitPrice: invoiceItems.unitPrice,
      total: invoiceItems.total,
    })
    .from(invoiceItems)
    .innerJoin(productVariants, eq(invoiceItems.variantId, productVariants.id))
    .innerJoin(products, eq(productVariants.productId, products.id))
    .leftJoin(productUnits, eq(invoiceItems.productUnitId, productUnits.id))
    .where(eq(invoiceItems.invoiceId, inv.id));

  const revenueItems = itemRows
    .filter((item) => !item.isGift && money(item.total ?? "0").gt(0))
    .sort((a, b) => Number(a.invoiceItemId) - Number(b.invoiceItemId));
  const itemRevenueBasis = revenueItems.reduce(
    (sum, item) => sum.plus(money(item.total ?? "0")),
    money(0),
  );
  const netRevenueByItemId = new Map<number, Decimal>();
  const netTaxByItemId = new Map<number, Decimal>();
  let allocatedInvoiceRevenue = money(0);
  let allocatedInvoiceTax = money(0);
  for (let index = 0; index < revenueItems.length; index++) {
    const item = revenueItems[index]!;
    const lineRevenue =
      index === revenueItems.length - 1
        ? round2(invoiceMerchandiseRevenue.minus(allocatedInvoiceRevenue))
        : round2(
            invoiceMerchandiseRevenue
              .times(money(item.total ?? "0"))
              .div(itemRevenueBasis),
          );
    const lineTax =
      index === revenueItems.length - 1
        ? round2(taxDec.minus(allocatedInvoiceTax))
        : round2(
            taxDec
              .times(money(item.total ?? "0"))
              .div(itemRevenueBasis),
          );
    allocatedInvoiceRevenue = allocatedInvoiceRevenue.plus(lineRevenue);
    allocatedInvoiceTax = allocatedInvoiceTax.plus(lineTax);
    netRevenueByItemId.set(Number(item.invoiceItemId), lineRevenue);
    netTaxByItemId.set(Number(item.invoiceItemId), lineTax);
  }

  const variantIds = Array.from(
    new Set(itemRows.map((r) => Number(r.variantId))),
  );
  const baseUnitRows =
    variantIds.length > 0
      ? await db
          .select({
            id: productUnits.id,
            variantId: productUnits.variantId,
            unitName: productUnits.unitName,
            barcode: productUnits.barcode,
          })
          .from(productUnits)
          .where(
            and(
              inArray(productUnits.variantId, variantIds),
              eq(productUnits.isBaseUnit, true),
            ),
          )
      : [];
  const baseUnitByVariantId = new Map(
    baseUnitRows.map((u) => [Number(u.variantId), u]),
  );

  const items = itemRows.map((r) => {
    const totalBaseQty = quantityNumber(r.baseQuantity ?? 0);
    const priorReturned = quantityNumber(r.returnedBaseQuantity ?? 0);
    const remainingQuantity = Math.max(
      0,
      subtractQuantities(totalBaseQty, priorReturned),
    );
    const effectiveItemRevenue =
      netRevenueByItemId.get(Number(r.invoiceItemId)) ?? money(0);
    const effectiveItemTax =
      netTaxByItemId.get(Number(r.invoiceItemId)) ?? money(0);
    const effectiveItemTotal = round2(
      effectiveItemRevenue.plus(effectiveItemTax),
    );
    const rawPrice =
      totalBaseQty > 0
        ? money(r.total ?? "0").dividedBy(totalBaseQty)
        : money(r.unitPrice ?? "0");
    const baseEffectiveUnitPrice =
      totalBaseQty > 0
        ? effectiveItemTotal.dividedBy(totalBaseQty).toDecimalPlaces(2)
        : money(0);
    const cumulativeValue = (returnedQty: number): Decimal => {
      if (totalBaseQty <= 0) {
        return round2(baseEffectiveUnitPrice.times(returnedQty));
      }
      if (returnedQty >= totalBaseQty) {
        return effectiveItemTotal;
      }
      return round2(baseEffectiveUnitPrice.times(returnedQty));
    };
    const remainingLineTotal =
      remainingQuantity > 0
        ? round2(
            cumulativeValue(
              addQuantities(priorReturned, remainingQuantity),
            ).minus(cumulativeValue(priorReturned)),
          )
        : new Decimal(0);
    const nextUnitEffectivePrice =
      remainingQuantity > 0
        ? round2(
            cumulativeValue(addQuantities(priorReturned, 1)).minus(
              cumulativeValue(priorReturned),
            ),
          )
        : baseEffectiveUnitPrice;
    const baseUnit = baseUnitByVariantId.get(Number(r.variantId));
    return {
      invoiceItemId: Number(r.invoiceItemId),
      variantId: Number(r.variantId),
      productUnitId: baseUnit ? Number(baseUnit.id) : undefined,
      productName: r.productName,
      isBundle: r.isBundle === true,
      isService: r.isService === true,
      isGift: r.isGift === true,
      barcode: baseUnit?.barcode ?? r.barcode ?? null,
      sku: r.sku ?? null,
      unitName: baseUnit?.unitName ?? (r.isBundle ? "بكج" : "قطعة"),
      conversionFactor: 1,
      baseQuantity: totalBaseQty,
      returnedBaseQuantity: priorReturned,
      remainingQuantity,
      unitPrice: rawPrice.toDecimalPlaces(2).toFixed(2),
      effectiveUnitPrice: nextUnitEffectivePrice.toFixed(2),
      remainingLineTotal: remainingLineTotal.toFixed(2),
      total: String(r.total),
    };
  });

  const previousReturnEntries = await db
    .select({
      id: accountingEntries.id,
      amount: accountingEntries.amount,
      receiptId: accountingEntries.receiptId,
      notes: accountingEntries.notes,
      performedBy: accountingEntries.createdBy,
      performedByName: accountingEntries.createdByNameSnapshot,
      createdAt: accountingEntries.createdAt,
      receiptPaymentMethod: receipts.paymentMethod,
      receiptReference: receipts.referenceNumber,
      receiptDescription: receipts.description,
      receiptAmount: receipts.amount,
    })
    .from(accountingEntries)
    .leftJoin(
      receipts,
      and(
        eq(accountingEntries.receiptId, receipts.id),
        eq(receipts.invoiceId, accountingEntries.invoiceId),
      ),
    )
    .where(
      and(
        eq(accountingEntries.invoiceId, inv.id),
        eq(accountingEntries.entryType, "RETURN"),
        isNull(accountingEntries.supplierId),
      ),
    )
    .orderBy(desc(accountingEntries.id));

  const returnAudits = await db
    .select({
      id: auditLogs.id,
      action: auditLogs.action,
      newValue: auditLogs.newValue,
      createdAt: auditLogs.createdAt,
    })
    .from(auditLogs)
    .where(
      and(
        or(
          and(
            eq(auditLogs.action, "sale.return_cart"),
            eq(auditLogs.entityType, "sale"),
          ),
          and(
            eq(auditLogs.action, RETURN_EXECUTED_AUDIT_ACTION),
            eq(auditLogs.entityType, "invoice"),
          ),
        ),
        eq(auditLogs.entityId, String(inv.id)),
      ),
    )
    .orderBy(desc(auditLogs.id));

  const resultAudits = previousReturnEntries.length
    ? await db
        .select({
          id: auditLogs.id,
          action: auditLogs.action,
          entityId: auditLogs.entityId,
          newValue: auditLogs.newValue,
          createdAt: auditLogs.createdAt,
        })
        .from(auditLogs)
        .where(
          and(
            eq(auditLogs.action, SALES_RETURN_CART_RESULT_ACTION),
            eq(auditLogs.entityType, "accountingEntry"),
            inArray(
              auditLogs.entityId,
              previousReturnEntries.map((row) => String(row.id)),
            ),
          ),
        )
    : [];

  const historyContexts = previousReturnEntries.map((entry) => {
    const auditMatch = combineReturnAudits(
      matchReturnAudit(entry, previousReturnEntries, returnAudits),
      matchReturnAudit(entry, previousReturnEntries, resultAudits),
    );
    return { entry, auditMatch, receiptId: returnReceiptId(entry, auditMatch) };
  });
  const historyReceiptIds = Array.from(
    new Set(
      historyContexts.flatMap((row) =>
        row.receiptId == null ? [] : [row.receiptId],
      ),
    ),
  );
  const historyReceipts = historyReceiptIds.length
    ? await db
        .select({
          id: receipts.id,
          amount: receipts.amount,
          paymentMethod: receipts.paymentMethod,
          referenceNumber: receipts.referenceNumber,
        })
        .from(receipts)
        .where(
          and(
            inArray(receipts.id, historyReceiptIds),
            eq(receipts.invoiceId, inv.id),
            eq(receipts.direction, "OUT"),
          ),
        )
    : [];
  const receiptById = new Map(
    historyReceipts.map((row) => [Number(row.id), row]),
  );

  const previousReturns = historyContexts.map(
    ({ entry, auditMatch, receiptId }) => {
      const receipt =
        receiptId == null ? undefined : receiptById.get(receiptId);
      const auditValue = auditMatch?.newValue as
        | {
            totalAmount?: string;
            payoutAmount?: string;
            debtOffsetAmount?: string;
            returnNumber?: string;
            method?: string;
            disposition?: string;
            items?: unknown;
            reason?: string;
          }
        | undefined;
      const returnNumber =
        auditValue?.returnNumber ||
        returnNumberFromText(entry.notes) ||
        returnNumberFromText(entry.receiptDescription) ||
        `SR-${entry.id}`;

      let method = receipt?.paymentMethod || auditValue?.method;
      if (!method) {
        if (entry.notes?.includes("رصيد متجر")) method = "STORE_CREDIT";
        else if (entry.notes?.includes("معادلة ذمة")) method = "CREDIT_OFFSET";
        else if (entry.notes?.includes("بطاقة")) method = "CARD";
        else if (entry.notes?.includes("نقدي")) method = "CASH";
      }

      let disposition: "RESTOCK" | "DAMAGED" | null = null;
      const auditDisposition = auditValue?.disposition;
      if (auditDisposition === "DAMAGED" || auditDisposition === "RESTOCK")
        disposition = auditDisposition;
      else if (entry.notes?.includes("إتلاف") || entry.notes?.includes("تالف"))
        disposition = "DAMAGED";
      else if (entry.notes?.includes("إعادة للرف")) disposition = "RESTOCK";

      const auditItems = auditValue?.items;
      let returnItems: Array<{
        name: string;
        quantity: number;
        unitPrice: string;
        barcode?: string | null;
      }> = [];
      if (Array.isArray(auditItems) && auditItems.length > 0) {
        returnItems = auditItems.map((ai: Record<string, unknown>) => ({
          name: String(ai.name || ai.productName || "صنف"),
          quantity: Number(ai.quantity || 1),
          unitPrice: String(ai.unitPrice || "0"),
          barcode: ai.barcode != null ? String(ai.barcode) : null,
        }));
      }

      const hasDocumentTotal =
        typeof auditValue?.totalAmount === "string" &&
        auditValue.totalAmount.length > 0;
      const absAmount = money(
        hasDocumentTotal ? auditValue!.totalAmount! : (entry.amount ?? "0"),
      )
        .abs()
        .toFixed(2);
      const payoutAmount =
        auditValue?.payoutAmount != null
          ? money(auditValue.payoutAmount).toFixed(2)
          : receipt
            ? money(receipt.amount).toFixed(2)
            : null;

      return {
        id: Number(entry.id),
        returnNumber,
        createdAt: entry.createdAt,
        performedByName: entry.performedByName || "كاشير",
        amount: absAmount,
        amountSource: hasDocumentTotal
          ? ("RETURN_TOTAL" as const)
          : ("LEDGER_ONLY" as const),
        payoutAmount,
        debtOffsetAmount:
          auditValue?.debtOffsetAmount != null
            ? money(auditValue.debtOffsetAmount).toFixed(2)
            : null,
        method: method ? String(method) : null,
        referenceNumber: receipt?.referenceNumber ?? null,
        disposition,
        reason: auditValue?.reason ?? null,
        receiptId: receipt ? Number(receipt.id) : null,
        items: returnItems,
      };
    },
  );

  const canUseTreasury =
    actor.role === "admin" || actor.role === "manager" || actor.isOwner === true;
  const treasuryBalance = canUseTreasury
    ? await computeTreasuryCashBalance(db as never, Number(inv.branchId))
    : null;
  const hasRemainingItems = items.some((i) => i.remainingQuantity > 0);
  const isFullyReturned =
    isDead ||
    (!hasRemainingItems && !extraCharges.hasRemaining && remainingInvoiceTotal.lte(0));
  const combinedTotal = round2(money(inv.total).plus(money(extraCharges.total)));
  const combinedReturned = round2(
    money(inv.returnedTotal ?? "0").plus(money(extraCharges.refundedTotal)),
  );

  return {
    id: Number(inv.id),
    invoiceNumber: inv.invoiceNumber,
    status: inv.status,
    isDead,
    isFullyReturned,
    branchId: Number(inv.branchId),
    originBranchId: Number(inv.branchId),
    isOtherBranch,
    customerId: inv.customerId != null ? Number(inv.customerId) : null,
    customerName: inv.customerName ?? "عميل نقدي",
    customerPhone: inv.customerPhone ?? null,
    customerBalance:
      inv.customerBalance != null ? String(inv.customerBalance) : null,
    total: combinedTotal.toFixed(2),
    goodsTotal: String(inv.total),
    discountAmount: String(inv.discountAmount ?? "0"),
    paidAmount: paidDec.toFixed(2),
    goodsPaidAmount: String(inv.paidAmount ?? "0"),
    returnedTotal: combinedReturned.toFixed(2),
    goodsReturnedTotal: String(inv.returnedTotal ?? "0"),
    unpaidAmount: unpaidAmount.toFixed(2),
    remainingInvoiceTotal: remainingInvoiceTotal.toFixed(2),
    goodsRemainingTotal: goodsRemainingTotal.toFixed(2),
    maxRefundable: maxRefundable.toFixed(2),
    paymentMethod: inv.paymentMethod,
    createdAt: inv.createdAt,
    items,
    extraCharges,
    sourceShiftIds: caps.cashReceiptShiftIds,
    canUseTreasury,
    treasuryCash: treasuryBalance != null ? round2(treasuryBalance).toFixed(2) : null,
    unremittedDeliveryCustody: round2(caps.unremittedDeliveryCustody).toFixed(2),
    previousReturns,
    scannedInvoiceNumber,
    refundablePaidAmount: caps.pool.toFixed(2),
    maxCreditOffsetAmount: maxCreditOffsetAmount.toFixed(2),
    sourcePaidAmountIqd: Decimal.max(
      paidDec,
      caps.pool,
      caps.unremittedDeliveryCustody,
    ).toFixed(2),
    fullReturnTotal: remainingInvoiceTotal.toFixed(2),
  };
}

export async function lookupCatalogItemForReturn(
  barcode: string,
  actor: ReturnQueryActor & {
    invoiceScope: ForensicInvoiceScope | null;
    canSeeCost: boolean;
  },
) {
  const db = getDb();
  if (!db) {
    throw new TRPCError({
      code: "INTERNAL_SERVER_ERROR",
      message: "قاعدة البيانات غير متوفرة",
    });
  }
  const code = barcode.trim();
  const owner = await resolveBarcodeOwner(db, code);
  const actorBranchId =
    actor.role === "admin" || !actor.branchId ? 1 : Number(actor.branchId);
  const scopedInvoiceBranchId =
    actor.role === "admin" || !actor.branchId ? null : Number(actor.branchId);
  const invoiceChannelCondition = buildInvoiceChannelCondition(actor.invoiceScope);
  const invoiceBranchCondition =
    scopedInvoiceBranchId != null
      ? eq(invoices.branchId, scopedInvoiceBranchId)
      : sql`1=1`;

  if (!owner) {
    const [skuVariant] = await db
      .select({
        variantId: productVariants.id,
        productId: products.id,
        productName: products.name,
        variantName: productVariants.variantName,
        color: productVariants.color,
        colorHex: productVariants.colorHex,
        size: productVariants.size,
        variantKind: productVariants.variantKind,
        sku: productVariants.sku,
        costPrice: productVariants.costPrice,
      })
      .from(productVariants)
      .innerJoin(products, eq(productVariants.productId, products.id))
      .where(eq(productVariants.sku, code))
      .limit(1);

    if (!skuVariant) {
      return null;
    }

    const [baseUnit] = await db
      .select({
        id: productUnits.id,
        unitName: productUnits.unitName,
        barcode: productUnits.barcode,
      })
      .from(productUnits)
      .where(eq(productUnits.variantId, skuVariant.variantId))
      .limit(1);

    const [priceRow] = baseUnit
      ? await db
          .select({ price: productPrices.price })
          .from(productPrices)
          .where(
            and(
              eq(productPrices.productUnitId, baseUnit.id),
              eq(productPrices.priceTier, "RETAIL"),
            ),
          )
          .limit(1)
      : [];

    const [stockRow] = await db
      .select({ quantity: branchStock.quantity })
      .from(branchStock)
      .where(
        and(
          eq(branchStock.variantId, skuVariant.variantId),
          eq(branchStock.branchId, actorBranchId),
        ),
      )
      .limit(1);

    const sixtyDaysAgo = new Date(Date.now() - 60 * 86_400_000);
    const [lowestRow] = await db
      .select({ minPrice: sql<string>`MIN(${invoiceItems.unitPrice})` })
      .from(invoiceItems)
      .innerJoin(invoices, eq(invoiceItems.invoiceId, invoices.id))
      .leftJoin(shifts, eq(invoices.shiftId, shifts.id))
      .where(
        and(
          eq(invoiceItems.variantId, skuVariant.variantId),
          gte(invoices.createdAt, sixtyDaysAgo),
          invoiceBranchCondition,
          invoiceChannelCondition,
        ),
      );

    const retailPrice = priceRow?.price ? String(priceRow.price) : "0";
    const lowestHistoricalPrice = lowestRow?.minPrice
      ? String(lowestRow.minPrice)
      : retailPrice;
    const costPrice = skuVariant.costPrice
      ? String(skuVariant.costPrice)
      : "0";

    return {
      productId: Number(skuVariant.productId),
      variantId: Number(skuVariant.variantId),
      productUnitId: baseUnit ? Number(baseUnit.id) : 0,
      productName: skuVariant.productName,
      variantName: skuVariant.variantName ?? null,
      unitName: baseUnit?.unitName ?? "قطعة",
      barcode: baseUnit?.barcode ?? null,
      sku: skuVariant.sku ?? null,
      retailPrice,
      costPrice: actor.canSeeCost ? costPrice : null,
      lowestHistoricalPrice,
      currentStock: Number(stockRow?.quantity ?? 0),
    };
  }

  const [variantRow] = await db
    .select({ costPrice: productVariants.costPrice })
    .from(productVariants)
    .where(eq(productVariants.id, owner.variantId))
    .limit(1);

  const [priceRow] = await db
    .select({ price: productPrices.price })
    .from(productPrices)
    .where(
      and(
        eq(productPrices.productUnitId, owner.productUnitId),
        eq(productPrices.priceTier, "RETAIL"),
      ),
    )
    .limit(1);

  const [stockRow] = await db
    .select({ quantity: branchStock.quantity })
    .from(branchStock)
    .where(
      and(
        eq(branchStock.variantId, owner.variantId),
        eq(branchStock.branchId, actorBranchId),
      ),
    )
    .limit(1);

  const sixtyDaysAgo = new Date(Date.now() - 60 * 86_400_000);
  const [lowestRow] = await db
    .select({ minPrice: sql<string>`MIN(${invoiceItems.unitPrice})` })
    .from(invoiceItems)
    .innerJoin(invoices, eq(invoiceItems.invoiceId, invoices.id))
    .leftJoin(shifts, eq(invoices.shiftId, shifts.id))
    .where(
      and(
        eq(invoiceItems.variantId, owner.variantId),
        gte(invoices.createdAt, sixtyDaysAgo),
        invoiceBranchCondition,
        invoiceChannelCondition,
      ),
    );

  const retailPrice = priceRow?.price ? String(priceRow.price) : "0";
  const costPrice = variantRow?.costPrice ? String(variantRow.costPrice) : "0";
  const lowestHistoricalPrice = lowestRow?.minPrice
    ? String(lowestRow.minPrice)
    : retailPrice;

  return {
    productId: Number(owner.productId),
    variantId: Number(owner.variantId),
    productUnitId: Number(owner.productUnitId),
    productName: owner.productName,
    variantName: owner.variantName ?? null,
    unitName: owner.unitName,
    barcode: owner.primaryBarcode ?? code,
    sku: owner.sku ?? null,
    retailPrice,
    costPrice: actor.canSeeCost ? costPrice : null,
    lowestHistoricalPrice,
    currentStock: Number(stockRow?.quantity ?? 0),
  };
}
