// قراءات السندات: القائمة المفلترة، سند منفرد موسَّع، والسندات الأخيرة لنفس الطرف (تحذير الازدواج).
import { and, desc, eq, gte, inArray, isNotNull, isNull, lt, ne, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/mysql-core";
import { auditLogs, branches, customers, deliveryParties, exchangeHouses, exchangeTransactions, idempotencyKeys, invoices, receipts, suppliers, users, voucherCategories } from "../../../drizzle/schema";
import { getDb } from "../../db";
import { escLike } from "../../lib/sqlLike";
import { localDayStart, localNextDayStart } from "../dateRange";
import type { PartyType, PaymentMethod } from "./types";
import { supplierVoucherSettlementDetails } from "./supplierSettlement";
import { loadSupplierBookReceiptSettlement } from "../purchase/supplierBookProjection";
import { ADVANCE_REFUND_ACTION, loadSupplierAdvanceRefundLinks } from "../purchase/advanceRefundEvidence";
import {
  expensePaymentResubmitKey,
  parseExpensePaymentResubmitDescription,
  parseExpensePaymentResubmitKey,
} from "./resubmitLineage";

const RESUBMIT_KEY_SQL_MATCH_RE =
  /^system-(asset|expense)-resubmit-[1-9][0-9]*-A[1-9][0-9]*$/i;

function asAuditRecord(value: unknown): Record<string, unknown> | null {
  if (!value) return null;
  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value);
      return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
    } catch {
      return null;
    }
  }
  return typeof value === "object" ? (value as Record<string, unknown>) : null;
}

function unquoteJsonField(record: Record<string, unknown> | null, field: string): string | null {
  const val = record?.[field];
  if (val == null) return null;
  return typeof val === "string" ? val : String(val);
}

async function attachResubmitLineage<
  T extends {
    id: number;
    description: string | null;
    resubmitClientRequestId: string | null;
    resubmitLineageCount: number;
  },
>(db: NonNullable<ReturnType<typeof getDb>>, rows: T[]) {
  const parsed = rows.map((row) => ({
    row,
    key: row.resubmitClientRequestId == null
      ? null
      : parseExpensePaymentResubmitKey(row.resubmitClientRequestId),
    description: parseExpensePaymentResubmitDescription(row.description),
  }));
  const priorKeys = parsed.flatMap(({ key }) =>
    key != null && key.attempt > 1
      ? [expensePaymentResubmitKey({ ...key, attempt: key.attempt - 1 })]
      : [],
  );
  const priorRows = priorKeys.length === 0
    ? []
    : await db
        .select({ clientRequestId: idempotencyKeys.clientRequestId, refId: idempotencyKeys.refId })
        .from(idempotencyKeys)
        .where(and(
          eq(idempotencyKeys.operation, "voucher.create"),
          inArray(idempotencyKeys.clientRequestId, priorKeys),
        ));
  const priorByKey = new Map(
    priorRows.map((row) => [row.clientRequestId, Number(row.refId)]),
  );

  return parsed.map(({ row, key, description }) => {
    const { resubmitClientRequestId: _key, resubmitLineageCount: _count, ...base } = row;
    if (row.resubmitLineageCount === 0 && row.resubmitClientRequestId == null) {
      return {
        ...base,
        resubmitLineageStatus: "NONE" as const,
        resubmitRootReceiptId: null,
        resubmitAttempt: null,
        resubmitPriorReceiptId: null,
        resubmitReason: null,
      };
    }
    const expectedPriorReceiptId = key == null
      ? null
      : key.attempt === 1
        ? key.rootReceiptId
        : priorByKey.get(expensePaymentResubmitKey({ ...key, attempt: key.attempt - 1 })) ?? null;
    const valid =
      row.resubmitLineageCount === 1 &&
      key != null &&
      description != null &&
      description.attempt === key.attempt &&
      description.priorReceiptId === expectedPriorReceiptId &&
      description.priorReceiptId !== Number(row.id);
    return {
      ...base,
      resubmitLineageStatus: valid ? "VALID" as const : "BROKEN" as const,
      resubmitRootReceiptId: key?.rootReceiptId ?? null,
      resubmitAttempt: key?.attempt ?? null,
      resubmitPriorReceiptId: valid ? description.priorReceiptId : null,
      resubmitReason: valid ? description.reissueReason : null,
    };
  });
}

/** قائمة السندات مع فلاتر (للسجلّ والتقارير). */
export interface ListVouchersInput {
  branchId?: number;
  voucherType?: "RECEIPT" | "PAYMENT";
  partyType?: PartyType;
  partyId?: number;
  /** فلتر حالة اختياري — افتراضياً تُعرض كل السندات (المكتملة والملغاة معاً). */
  status?: "COMPLETED" | "REVERSED";
  approvalStatus?: "APPROVED" | "PENDING_APPROVAL" | "REJECTED";
  voucherCategoryId?: number;
  paymentMethod?: PaymentMethod;
  /** بحث في رقم السند/الوصف/الطرف/المرجع/الصك/الفاتورة المرتبطة. */
  q?: string;
  /** فترة على createdAt (YYYY-MM-DD) — «إلى» شاملاً عبر نصف مفتوح [from, to+يوم). */
  from?: string;
  to?: string;
  limit?: number;
  offset?: number;
}

export async function listVouchers(input: ListVouchersInput = {}) {
  const db = getDb();
  if (!db) return [];
  const creator = alias(users, "voucherListCreator");
  const approver = alias(users, "voucherListApprover");
  const partyCustomer = alias(customers, "voucherListCustomer");
  const partySupplier = alias(suppliers, "voucherListSupplier");
  const partyDelivery = alias(deliveryParties, "voucherListDeliveryParty");
  const wheres: any[] = [isNotNull(receipts.voucherNumber)];
  if (input.status) wheres.push(eq(receipts.status, input.status));
  if (input.branchId) wheres.push(eq(receipts.branchId, input.branchId));
  if (input.voucherType) wheres.push(eq(receipts.direction, input.voucherType === "RECEIPT" ? "IN" : "OUT"));
  if (input.partyType === "DELIVERY_PARTY") {
    wheres.push(eq(receipts.partyType, "OTHER"), isNotNull(receipts.partyId), isNotNull(partyDelivery.id));
  } else if (input.partyType === "OTHER") {
    wheres.push(eq(receipts.partyType, "OTHER"), or(isNull(receipts.partyId), isNull(partyDelivery.id)));
  } else if (input.partyType) {
    wheres.push(eq(receipts.partyType, input.partyType));
  }
  if (input.partyId) wheres.push(eq(receipts.partyId, input.partyId));
  if (input.approvalStatus) wheres.push(eq(receipts.approvalStatus, input.approvalStatus));
  if (input.voucherCategoryId) wheres.push(eq(receipts.voucherCategoryId, input.voucherCategoryId));
  if (input.paymentMethod) wheres.push(eq(receipts.paymentMethod, input.paymentMethod));
  if (input.q?.trim()) {
    const like = `%${escLike(input.q.trim())}%`;
    wheres.push(or(
      sql`coalesce(${receipts.voucherNumber}, '') LIKE ${like} ESCAPE '!'`,
      sql`coalesce(${receipts.description}, '') LIKE ${like} ESCAPE '!'`,
      sql`coalesce(${receipts.counterpartyName}, '') LIKE ${like} ESCAPE '!'`,
      sql`coalesce(${receipts.referenceNumber}, '') LIKE ${like} ESCAPE '!'`,
      sql`coalesce(${receipts.checkNumber}, '') LIKE ${like} ESCAPE '!'`,
      sql`coalesce(${invoices.invoiceNumber}, '') LIKE ${like} ESCAPE '!'`,
      sql`coalesce(${creator.name}, ${creator.username}, '') LIKE ${like} ESCAPE '!'`,
      sql`coalesce(${partyCustomer.name}, '') LIKE ${like} ESCAPE '!'`,
      sql`coalesce(${partySupplier.name}, '') LIKE ${like} ESCAPE '!'`,
      sql`coalesce(${partyDelivery.name}, '') LIKE ${like} ESCAPE '!'`,
    ));
  }
  if (input.from) wheres.push(gte(receipts.createdAt, localDayStart(input.from)));
  if (input.to) wheres.push(lt(receipts.createdAt, localNextDayStart(input.to)));

  const baseRows = await db
    .select({
      id: receipts.id,
      voucherNumber: receipts.voucherNumber,
      branchId: receipts.branchId,
      branchName: branches.name,
      shiftId: receipts.shiftId,
      direction: receipts.direction,
      amount: receipts.amount,
      paymentMethod: receipts.paymentMethod,
      partyType: receipts.partyType,
      partyId: receipts.partyId,
      description: receipts.description,
      referenceNumber: receipts.referenceNumber,
      cardLastFour: receipts.cardLastFour,
      checkNumber: receipts.checkNumber,
      status: receipts.status,
      createdAt: receipts.createdAt,
      createdBy: receipts.createdBy,
      createdByName: sql<string | null>`COALESCE(${creator.name}, ${creator.username})`,
      voucherCategoryId: receipts.voucherCategoryId,
      counterpartyName: receipts.counterpartyName,
      partyName: sql<string | null>`CASE
        WHEN ${receipts.partyType} = 'CUSTOMER' THEN ${partyCustomer.name}
        WHEN ${receipts.partyType} = 'SUPPLIER' THEN ${partySupplier.name}
        WHEN ${receipts.partyType} = 'OTHER' AND ${partyDelivery.name} IS NOT NULL THEN ${partyDelivery.name}
        ELSE ${receipts.counterpartyName}
      END`,
      voucherDate: receipts.voucherDate,
      attachmentUrl: receipts.attachmentUrl,
      approvalStatus: receipts.approvalStatus,
      approvedBy: receipts.approvedBy,
      approvedByName: sql<string | null>`COALESCE(${approver.name}, ${approver.username})`,
      approvedAt: receipts.approvedAt,
      signatureHash: receipts.signatureHash,
      cashBucket: receipts.cashBucket,
      invoiceId: receipts.invoiceId,
      invoiceNumber: invoices.invoiceNumber,
    })
    .from(receipts)
    .leftJoin(branches, eq(branches.id, receipts.branchId))
    .leftJoin(invoices, eq(receipts.invoiceId, invoices.id))
    .leftJoin(creator, eq(creator.id, receipts.createdBy))
    .leftJoin(approver, eq(approver.id, receipts.approvedBy))
    .leftJoin(partyCustomer, and(eq(receipts.partyType, "CUSTOMER"), eq(partyCustomer.id, receipts.partyId)))
    .leftJoin(partySupplier, and(eq(receipts.partyType, "SUPPLIER"), eq(partySupplier.id, receipts.partyId)))
    .leftJoin(partyDelivery, and(eq(receipts.partyType, "OTHER"), eq(partyDelivery.id, receipts.partyId)))
    .where(and(...wheres))
    .orderBy(desc(receipts.id))
    .limit(input.limit ?? 100)
    .offset(input.offset ?? 0);

  if (baseRows.length === 0) return [];

  const pageIds = baseRows.map((r) => Number(r.id));
  const pageIdStrings = pageIds.map(String);

  const [exchangeRows, lineageKeyRows, auditRows] = await Promise.all([
    db
      .select({
        receiptId: exchangeTransactions.receiptId,
        exchangeHouseId: exchangeTransactions.exchangeHouseId,
        exchangeHouseName: exchangeHouses.name,
      })
      .from(exchangeTransactions)
      .leftJoin(exchangeHouses, eq(exchangeHouses.id, exchangeTransactions.exchangeHouseId))
      .where(inArray(exchangeTransactions.receiptId, pageIds))
      .orderBy(desc(exchangeTransactions.id)),
    db
      .select({
        refId: idempotencyKeys.refId,
        clientRequestId: idempotencyKeys.clientRequestId,
      })
      .from(idempotencyKeys)
      .where(
        and(
          eq(idempotencyKeys.operation, "voucher.create"),
          inArray(idempotencyKeys.refId, pageIds),
        ),
      )
      .orderBy(desc(idempotencyKeys.id)),
    db
      .select({
        id: auditLogs.id,
        entityId: auditLogs.entityId,
        action: auditLogs.action,
        newValue: auditLogs.newValue,
      })
      .from(auditLogs)
      .where(
        and(
          eq(auditLogs.entityType, "receipt"),
          inArray(auditLogs.action, [
            "voucher.balanceSnapshot",
            ADVANCE_REFUND_ACTION,
            "voucher.supplierReceiptPurpose",
          ]),
          inArray(auditLogs.entityId, pageIdStrings),
        ),
      )
      .orderBy(desc(auditLogs.id)),
  ]);

  const exchangeByReceiptId = new Map<
    number,
    { exchangeHouseId: number | null; exchangeHouseName: string | null }
  >();
  for (const ex of exchangeRows) {
    if (ex.receiptId == null) continue;
    const rid = Number(ex.receiptId);
    if (!exchangeByReceiptId.has(rid)) {
      exchangeByReceiptId.set(rid, {
        exchangeHouseId: ex.exchangeHouseId != null ? Number(ex.exchangeHouseId) : null,
        exchangeHouseName: ex.exchangeHouseName ?? null,
      });
    }
  }

  const lineageByReceiptId = new Map<
    number,
    { clientRequestId: string | null; count: number }
  >();
  for (const lk of lineageKeyRows) {
    if (!RESUBMIT_KEY_SQL_MATCH_RE.test(lk.clientRequestId)) continue;
    const rid = Number(lk.refId);
    const existing = lineageByReceiptId.get(rid);
    if (!existing) {
      lineageByReceiptId.set(rid, { clientRequestId: lk.clientRequestId, count: 1 });
    } else {
      existing.count += 1;
    }
  }

  const balanceByReceiptId = new Map<string, { before: string | null; after: string | null }>();
  const advanceRefundMarkSet = new Set<string>();
  const storedPurposeByReceiptId = new Map<string, string | null>();
  for (const al of auditRows) {
    const eid = al.entityId;
    if (!eid) continue;
    if (al.action === "voucher.balanceSnapshot") {
      if (!balanceByReceiptId.has(eid)) {
        const rec = asAuditRecord(al.newValue);
        balanceByReceiptId.set(eid, {
          before: unquoteJsonField(rec, "balanceBefore"),
          after: unquoteJsonField(rec, "balanceAfter"),
        });
      }
    } else if (al.action === ADVANCE_REFUND_ACTION) {
      advanceRefundMarkSet.add(eid);
    } else if (al.action === "voucher.supplierReceiptPurpose") {
      if (!storedPurposeByReceiptId.has(eid)) {
        const rec = asAuditRecord(al.newValue);
        storedPurposeByReceiptId.set(eid, unquoteJsonField(rec, "purpose"));
      }
    }
  }

  const rows = baseRows.map((r) => {
    const rid = Number(r.id);
    const ridStr = String(rid);
    const ex = exchangeByReceiptId.get(rid);
    const lin = lineageByReceiptId.get(rid);
    const bal = balanceByReceiptId.get(ridStr);
    return {
      ...r,
      exchangeHouseId: ex?.exchangeHouseId ?? null,
      exchangeHouseName: ex?.exchangeHouseName ?? null,
      resubmitClientRequestId: lin?.clientRequestId ?? null,
      resubmitLineageCount: lin?.count ?? 0,
      partyBalanceBefore: bal?.before ?? null,
      partyBalanceAfter: bal?.after ?? null,
      _advanceRefundMark: advanceRefundMarkSet.has(ridStr) ? 1 : null,
      _storedReceiptPurpose: storedPurposeByReceiptId.get(ridStr) ?? null,
    };
  });
  const withLineage = await attachResubmitLineage(db, rows);
  return withLineage.map(({ _advanceRefundMark, _storedReceiptPurpose, ...r }) => ({
    ...r,
    partyBalanceBefore: r.partyBalanceBefore ?? null,
    partyBalanceAfter: r.partyBalanceAfter ?? null,
    supplierReceiptPurpose:
      r.partyType === "SUPPLIER" && r.direction === "IN"
        ? _advanceRefundMark != null
          ? ("ADVANCE_REFUND" as const)
          : _storedReceiptPurpose === "ADVANCE_REFUND" ||
              _storedReceiptPurpose === "CREDIT_OBLIGATION"
            ? (_storedReceiptPurpose as "ADVANCE_REFUND" | "CREDIT_OBLIGATION")
            : null
        : null,
  }));
}

/** قراءة سند منفرد + معلومات مَوسَّعة (اسم المُنشئ/المُعتمِد/الفئة) للطباعة. */
export async function getVoucher(receiptId: number) {
  const db = getDb();
  if (!db) return null;
  const r = (await db.select().from(receipts).where(eq(receipts.id, receiptId)).limit(1))[0];
  if (!r || !r.voucherNumber) return null;
  // اسم المُنشئ
  let createdByName: string | null = null;
  let approvedByName: string | null = null;
  let categoryName: string | null = null;
  let partyName: string | null = null;
  let invoiceNumber: string | null = null;
  let exchangeHouseId: number | null = null;
  let exchangeHouseName: string | null = null;
  if (r.createdBy != null) {
    const u = (await db.select({ name: users.name }).from(users).where(eq(users.id, Number(r.createdBy))).limit(1))[0];
    createdByName = u?.name ?? null;
  }
  if (r.approvedBy != null) {
    const u = (await db.select({ name: users.name }).from(users).where(eq(users.id, Number(r.approvedBy))).limit(1))[0];
    approvedByName = u?.name ?? null;
  }
  if (r.voucherCategoryId != null) {
    const c = (await db.select({ name: voucherCategories.name })
      .from(voucherCategories).where(eq(voucherCategories.id, Number(r.voucherCategoryId))).limit(1))[0];
    categoryName = c?.name ?? null;
  }
  if (r.partyType === "CUSTOMER" && r.partyId != null) {
    const c = (await db.select({ name: customers.name }).from(customers).where(eq(customers.id, Number(r.partyId))).limit(1))[0];
    partyName = c?.name ?? null;
  } else if (r.partyType === "SUPPLIER" && r.partyId != null) {
    const s = (await db.select({ name: suppliers.name }).from(suppliers).where(eq(suppliers.id, Number(r.partyId))).limit(1))[0];
    partyName = s?.name ?? null;
  } else if (((r.partyType as string) === "DELIVERY_PARTY" || (r.partyType === "OTHER" && r.internalNote?.startsWith("DELIVERY_PARTY:"))) && r.partyId != null) {
    const dp = (await db.select({ name: deliveryParties.name }).from(deliveryParties).where(eq(deliveryParties.id, Number(r.partyId))).limit(1))[0];
    partyName = dp?.name ?? r.counterpartyName ?? null;
  } else if (r.partyType === "OTHER") {
    partyName = r.counterpartyName ?? null;
  }
  if (r.invoiceId != null) {
    const inv = (await db.select({ invoiceNumber: invoices.invoiceNumber })
      .from(invoices).where(eq(invoices.id, Number(r.invoiceId))).limit(1))[0];
    invoiceNumber = inv?.invoiceNumber ?? null;
  }
  if (r.paymentMethod === "EXCHANGE") {
    const source = (await db.select({ id: exchangeHouses.id, name: exchangeHouses.name })
      .from(exchangeTransactions).innerJoin(exchangeHouses, eq(exchangeHouses.id, exchangeTransactions.exchangeHouseId))
      .where(eq(exchangeTransactions.receiptId, receiptId)).limit(1))[0];
    exchangeHouseId = source ? Number(source.id) : null;
    exchangeHouseName = source?.name ?? null;
  }
  const supplierSettlement = await supplierVoucherSettlementDetails(db, receiptId);
  const bookSettlement = r.partyType === "SUPPLIER" ? await loadSupplierBookReceiptSettlement(db, receiptId) : null;
  const advanceRefund = r.partyType === "SUPPLIER" ? await loadSupplierAdvanceRefundLinks(db, receiptId) : null;
  let branchName: string | null = null;
  if (r.branchId != null) {
    const [b] = await db.select({ name: branches.name }).from(branches).where(eq(branches.id, Number(r.branchId))).limit(1);
    branchName = b?.name ?? null;
  }
  const detailAudits = await db
    .select({ action: auditLogs.action, newValue: auditLogs.newValue })
    .from(auditLogs)
    .where(
      and(
        eq(auditLogs.entityType, "receipt"),
        eq(auditLogs.entityId, String(receiptId)),
        inArray(auditLogs.action, ["voucher.balanceSnapshot", "voucher.supplierReceiptPurpose"]),
      ),
    );
  const balanceSnap = detailAudits.find((a) => a.action === "voucher.balanceSnapshot")?.newValue as
    | { balanceBefore?: string; balanceAfter?: string; excessUnallocatedAmount?: string }
    | undefined;
  const storedPurpose = detailAudits.find((a) => a.action === "voucher.supplierReceiptPurpose")?.newValue as
    | { purpose?: "ADVANCE_REFUND" | "CREDIT_OBLIGATION" }
    | undefined;
  const supplierReceiptPurpose =
    r.partyType === "SUPPLIER" && r.direction === "IN"
      ? advanceRefund
        ? ("ADVANCE_REFUND" as const)
        : (storedPurpose?.purpose ?? null)
      : null;
  return {
    ...r,
    branchName,
    createdByName,
    approvedByName,
    categoryName,
    partyName,
    invoiceNumber,
    exchangeHouseId,
    exchangeHouseName,
    supplierSettlement,
    bookSettlement,
    advanceRefund,
    partyBalanceBefore: balanceSnap?.balanceBefore ?? null,
    partyBalanceAfter: balanceSnap?.balanceAfter ?? null,
    excessUnallocatedAmount: balanceSnap?.excessUnallocatedAmount ?? null,
    supplierReceiptPurpose,
  };
}

/** يَجلب السندات الأخيرة لنفس الطرف خلال نافذة أيام محدّدة — للتحذير من الازدواج (دفعة مكرّرة).
 *  للسندات OTHER: يَستعمل counterpartyName نصّياً (LIKE مُطابق تماماً) — أرخص من ngram.
 *  لـCUSTOMER/SUPPLIER/DELIVERY_PARTY: يَستعمل partyId. */
export async function recentVouchersForParty(opts: {
  partyType: PartyType;
  partyId?: number | null;
  counterpartyName?: string | null;
  branchId?: number | null;
  windowDays?: number; // افتراضي ٧
  limit?: number; // افتراضي ٥
}) {
  const db = getDb();
  if (!db) return [];
  const days = opts.windowDays ?? 7;
  const since = new Date(Date.now() - days * 86400_000);
  const wheres: any[] = [
    isNotNull(receipts.voucherNumber),
    gte(receipts.createdAt, since),
    ne(receipts.status, "REVERSED"),
  ];
  if (opts.partyType === "DELIVERY_PARTY") {
    if (!opts.partyId) return [];
    wheres.push(eq(receipts.partyType, "OTHER"));
    wheres.push(eq(receipts.partyId, opts.partyId));
  } else if (opts.partyType === "OTHER") {
    wheres.push(eq(receipts.partyType, "OTHER"));
    if (!opts.counterpartyName?.trim()) return [];
    wheres.push(eq(receipts.counterpartyName, opts.counterpartyName.trim()));
  } else {
    wheres.push(eq(receipts.partyType, opts.partyType));
    if (!opts.partyId) return [];
    wheres.push(eq(receipts.partyId, opts.partyId));
  }
  if (opts.branchId) wheres.push(eq(receipts.branchId, opts.branchId));
  return db
    .select({
      id: receipts.id,
      voucherNumber: receipts.voucherNumber,
      direction: receipts.direction,
      amount: receipts.amount,
      paymentMethod: receipts.paymentMethod,
      description: receipts.description,
      voucherDate: receipts.voucherDate,
      createdAt: receipts.createdAt,
      approvalStatus: receipts.approvalStatus,
    })
    .from(receipts)
    .where(and(...wheres))
    .orderBy(desc(receipts.id))
    .limit(opts.limit ?? 5);
}

/** قائمة جهات التوصيل النشطة للفرع (لسندات القبض والصرف). */
export async function listVoucherDeliveryParties(opts?: { branchId?: number | null }) {
  const db = getDb();
  if (!db) return [];
  const wheres: any[] = [eq(deliveryParties.isActive, true)];
  if (opts?.branchId != null) {
    wheres.push(or(isNull(deliveryParties.branchId), eq(deliveryParties.branchId, opts.branchId)));
  }
  return db
    .select({
      id: deliveryParties.id,
      name: deliveryParties.name,
      partyType: deliveryParties.partyType,
      phone: deliveryParties.phone,
      currentBalance: deliveryParties.currentBalance,
      branchId: deliveryParties.branchId,
      isActive: deliveryParties.isActive,
    })
    .from(deliveryParties)
    .where(and(...wheres))
    .orderBy(deliveryParties.name);
}

