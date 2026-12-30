// كشف حساب صيرفة: كل العمليات + إجماليات الفترة.
import Decimal from "decimal.js";
import { and, eq, inArray, sql } from "drizzle-orm";
import { branches, exchangeHouses, exchangeTransactions, receipts, suppliers, users } from "../../../drizzle/schema";
import { getDb } from "../../db";
import { money, toDbMoney } from "../money";
import { baghdadDayRangeUtc } from "../businessDay";

export interface StatementInput {
  exchangeHouseId: number;
  from?: string; // YYYY-MM-DD
  to?: string;
  branchId?: number | null;
  limit?: number;
}

export async function getExchangeStatement(input: StatementInput) {
  const db = getDb();
  if (!db) return null;
  const house = (await db.select().from(exchangeHouses).where(eq(exchangeHouses.id, input.exchangeHouseId)).limit(1))[0];
  if (!house) return null;

  const effectiveAtExpr = sql<Date>`COALESCE(${exchangeTransactions.executedAt}, ${exchangeTransactions.createdAt})`;
  const effectiveSeqExpr = sql<number>`COALESCE(${exchangeTransactions.executionSeq}, ${exchangeTransactions.id})`;
  const conds = [eq(exchangeTransactions.exchangeHouseId, input.exchangeHouseId)];
  if (input.branchId != null) conds.push(eq(exchangeTransactions.branchId, input.branchId));
  if (input.from) conds.push(sql`${effectiveAtExpr} >= ${baghdadDayRangeUtc(input.from, input.from).start}`);
  if (input.to) conds.push(sql`${effectiveAtExpr} < ${baghdadDayRangeUtc(input.to, input.to).endExclusive}`);
  const rowLimit = Math.min(Math.max(input.limit ?? 500, 1), 2000);

  // JOIN لاسم المُنشئ والمورّد والفرع وسند الصرف المرتبط (لعرض الطباعة — سند صيرفة يحتاج أسماءً لا معرّفات خامة).
  const rows = await db
    .select({
      txn: exchangeTransactions,
      createdByName: users.name,
      supplierName: suppliers.name,
      branchName: branches.name,
      voucherNumber: receipts.voucherNumber,
    })
    .from(exchangeTransactions)
    .leftJoin(users, eq(exchangeTransactions.createdBy, users.id))
    .leftJoin(suppliers, eq(exchangeTransactions.supplierId, suppliers.id))
    .leftJoin(branches, eq(exchangeTransactions.branchId, branches.id))
    .leftJoin(receipts, eq(exchangeTransactions.receiptId, receipts.id))
    .where(and(...conds))
    .orderBy(sql`${effectiveAtExpr} ASC`, sql`${effectiveSeqExpr} ASC`, exchangeTransactions.id)
    .limit(rowLimit);

  // إجماليات الفترة تُحسب عبر كامل النطاق المفلتر في SQL بشكل مستقل عن حدّ الصفوف (rowLimit)
  // حتى لا تتأثر الإجماليات عند تجاوز عدد حركات الفترة الحدّ المعروض.
  // نُميز عمليات بيع الدولار إلى دينار عبر مفتاح القيد الثابت `EXFXS:<txnNumber>` حتى تُضاف
  // حصيلتها الدينارية إلى إيداعات الدينار لا إلى إيداعات الدولار (مطابقةً مع المطابقة وإعادة البناء).
  const isSellUsdToIqdSql = sql`EXISTS (
    SELECT 1 FROM accountingEntries ae
    WHERE ae.exchangeHouseId = ${exchangeTransactions.exchangeHouseId}
      AND BINARY ae.dedupeKey = BINARY CONCAT('EXFXS:', ${exchangeTransactions.txnNumber})
  )`;
  const [totalsRow] = await db
    .select({
      totalCount: sql<number>`COUNT(*)`,
      totalDepositIqd: sql<string>`COALESCE(SUM(CASE
        WHEN ${exchangeTransactions.status} = 'ACTIVE' AND ${exchangeTransactions.type} = 'DEPOSIT' AND ${exchangeTransactions.currency} <> 'USD' THEN ${exchangeTransactions.iqdAmount}
        WHEN ${exchangeTransactions.status} = 'ACTIVE' AND ${exchangeTransactions.type} = 'DEPOSIT' AND ${exchangeTransactions.currency} = 'USD' AND ${isSellUsdToIqdSql} THEN ${exchangeTransactions.iqdAmount} + ${exchangeTransactions.fxDiff}
        ELSE 0 END), 0)`,
      totalWithdrawIqd: sql<string>`COALESCE(SUM(CASE WHEN ${exchangeTransactions.status} = 'ACTIVE' AND ${exchangeTransactions.type} = 'WITHDRAW' AND ${exchangeTransactions.currency} <> 'USD' THEN ${exchangeTransactions.iqdAmount} ELSE 0 END), 0)`,
      totalDepositUsd: sql<string>`COALESCE(SUM(CASE WHEN ${exchangeTransactions.status} = 'ACTIVE' AND ${exchangeTransactions.type} = 'DEPOSIT' AND ${exchangeTransactions.currency} = 'USD' AND NOT ${isSellUsdToIqdSql} THEN ${exchangeTransactions.usdAmount} ELSE 0 END), 0)`,
      totalWithdrawUsd: sql<string>`COALESCE(SUM(CASE WHEN ${exchangeTransactions.status} = 'ACTIVE' AND ${exchangeTransactions.type} = 'WITHDRAW' AND ${exchangeTransactions.currency} = 'USD' THEN ${exchangeTransactions.usdAmount} ELSE 0 END), 0)`,
      totalSettledIqd: sql<string>`COALESCE(SUM(CASE WHEN ${exchangeTransactions.status} = 'ACTIVE' AND ${exchangeTransactions.type} = 'SETTLE' THEN ${exchangeTransactions.iqdAmount} ELSE 0 END), 0)`,
      totalFeesIqd: sql<string>`COALESCE(SUM(CASE WHEN ${exchangeTransactions.status} = 'ACTIVE' THEN ${exchangeTransactions.commissionIqd} ELSE 0 END), 0)`,
      totalFxDiff: sql<string>`COALESCE(SUM(CASE WHEN ${exchangeTransactions.status} = 'ACTIVE' THEN ${exchangeTransactions.fxDiff} ELSE 0 END), 0)`,
      totalUsdBought: sql<string>`COALESCE(SUM(CASE WHEN ${exchangeTransactions.status} = 'ACTIVE' AND ${exchangeTransactions.type} = 'FX_BUY' THEN ${exchangeTransactions.usdAmount} ELSE 0 END), 0)`,
    })
    .from(exchangeTransactions)
    .where(and(...conds));
  const totalCount = Number(totalsRow?.totalCount ?? rows.length);

  // الحيازة المادية current state على مستوى الفرع، مستقلة عن نطاق كشف الحركات.
  const custodyConds = [
    eq(exchangeTransactions.exchangeHouseId, input.exchangeHouseId),
    eq(exchangeTransactions.status, "ACTIVE"),
    eq(exchangeTransactions.currency, "USD"),
    inArray(exchangeTransactions.type, ["FX_BUY", "WITHDRAW", "DEPOSIT"]),
  ];
  if (input.branchId != null) custodyConds.push(eq(exchangeTransactions.branchId, input.branchId));
  const custodyRows = await db
    .select({
      txnNumber: exchangeTransactions.txnNumber,
      branchId: exchangeTransactions.branchId,
      branchName: branches.name,
      type: exchangeTransactions.type,
      usdAmount: exchangeTransactions.usdAmount,
      iqdAmount: exchangeTransactions.iqdAmount,
    })
    .from(exchangeTransactions)
    .leftJoin(branches, eq(exchangeTransactions.branchId, branches.id))
    .where(and(...custodyConds));
  const custodyByBranch = new Map<number, { branchName: string; quantityUsd: Decimal; carryingIqd: Decimal }>();
  for (const row of custodyRows) {
    if (row.branchId == null) continue;
    const quantity = money(row.usdAmount);
    const carrying = money(row.iqdAmount);
    if (quantity.lte(0) || carrying.lte(0)) continue;
    const branchId = Number(row.branchId);
    const current = custodyByBranch.get(branchId) ?? {
      branchName: row.branchName ?? `فرع ${branchId}`,
      quantityUsd: new Decimal(0),
      carryingIqd: new Decimal(0),
    };
    const sign = row.type === "DEPOSIT" ? -1 : 1;
    current.quantityUsd = current.quantityUsd.plus(quantity.times(sign));
    current.carryingIqd = current.carryingIqd.plus(carrying.times(sign));
    custodyByBranch.set(branchId, current);
  }
  const physicalUsdByBranch = Array.from(custodyByBranch.entries())
    .map(([branchId, value]) => {
      const safeQty = value.quantityUsd.isNegative() ? new Decimal(0) : value.quantityUsd;
      const safeCarrying = value.carryingIqd.isNegative() ? new Decimal(0) : value.carryingIqd;
      return {
        branchId,
        branchName: value.branchName,
        quantityUsd: toDbMoney(safeQty),
        carryingIqd: toDbMoney(safeCarrying),
        wavgRate: safeQty.isZero() ? "0.0000" : safeCarrying.div(safeQty).toDecimalPlaces(4).toFixed(4),
      };
    })
    .sort((a, b) => a.branchId - b.branchId);

  const totalDepositIqd = money(totalsRow?.totalDepositIqd ?? 0);
  const totalWithdrawIqd = money(totalsRow?.totalWithdrawIqd ?? 0);
  const totalDepositUsd = money(totalsRow?.totalDepositUsd ?? 0);
  const totalWithdrawUsd = money(totalsRow?.totalWithdrawUsd ?? 0);
  const totalSettledIqd = money(totalsRow?.totalSettledIqd ?? 0);
  const totalFeesIqd = money(totalsRow?.totalFeesIqd ?? 0);
  const totalFxDiff = money(totalsRow?.totalFxDiff ?? 0);
  const totalUsdBought = money(totalsRow?.totalUsdBought ?? 0);

  return {
    house: {
      id: Number(house.id),
      name: house.name,
      balanceIqd: house.balanceIqd,
      balanceUsd: house.balanceUsd,
      balanceUsdCarryingIqd: house.balanceUsdCarryingIqd,
      usdCostRate: house.usdCostRate,
    },
    transactions: rows.map(({ txn: t, createdByName, supplierName, branchName, voucherNumber }) => ({
      id: Number(t.id),
      txnNumber: t.txnNumber,
      type: t.type,
      currency: t.currency,
      iqdAmount: t.iqdAmount,
      usdAmount: t.usdAmount,
      exchangeRate: t.exchangeRate,
      commission: t.commission,
      commissionIqd: t.commissionIqd,
      fxDiff: t.fxDiff,
      supplierId: t.supplierId ? Number(t.supplierId) : null,
      supplierName: supplierName ?? null,
      purchaseOrderId: t.purchaseOrderId ? Number(t.purchaseOrderId) : null,
      settledUsd: t.settledUsd,
      settledIqd: t.settledIqd,
      balanceIqdAfter: t.balanceIqdAfter,
      balanceUsdAfter: t.balanceUsdAfter,
      status: t.status,
      notes: t.notes,
      createdAt: (t.executedAt ?? t.createdAt) instanceof Date ? (t.executedAt ?? t.createdAt)!.toISOString() : String(t.executedAt ?? t.createdAt),
      createdByName: createdByName ?? null,
      branchName: branchName ?? null,
      voucherNumber: voucherNumber ?? null,
    })),
    summary: {
      totalDepositIqd: toDbMoney(totalDepositIqd),
      totalWithdrawIqd: toDbMoney(totalWithdrawIqd),
      totalDepositUsd: toDbMoney(totalDepositUsd),
      totalWithdrawUsd: toDbMoney(totalWithdrawUsd),
      totalSettledIqd: toDbMoney(totalSettledIqd),
      totalFeesIqd: toDbMoney(totalFeesIqd),
      totalFxDiff: toDbMoney(totalFxDiff),
      totalUsdBought: toDbMoney(totalUsdBought),
      currentBalanceIqd: house.balanceIqd,
      currentBalanceUsd: house.balanceUsd,
      currentControlCarryingIqd: house.balanceUsdCarryingIqd,
      iqdControlReceivableIqd: toDbMoney(Decimal.max(0, money(house.balanceIqd))),
      iqdControlPayableIqd: toDbMoney(Decimal.max(0, money(house.balanceIqd).negated())),
      usdControlReceivableIqd: toDbMoney(Decimal.max(0, money(house.balanceUsdCarryingIqd))),
      usdControlPayableIqd: toDbMoney(Decimal.max(0, money(house.balanceUsdCarryingIqd).negated())),
    },
    physicalUsdByBranch,
    pagination: {
      totalCount,
      returnedCount: rows.length,
      limit: rowLimit,
      truncated: totalCount > rows.length,
    },
  };
}
