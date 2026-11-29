// مطابقة أرصدة: رصيدنا الدفتري (حتى تاريخ قطع اختياري) مقابل رصيد كشف الصيرفة الخارجي — قراءة فقط.
import Decimal from "decimal.js";
import { and, desc, eq, gte, lte, sql } from "drizzle-orm";
import { exchangeHouses, exchangeTransactions } from "../../../drizzle/schema";
import { getDb } from "../../db";
import { money, round2, toDbMoney } from "../money";

export interface ReconcileInput {
  exchangeHouseId: number;
  statedBalanceIqd: string;
  statedBalanceUsd: string;
  asOfDate?: string; // YYYY-MM-DD
}

/** مطابقة أرصدة: تقارن رصيدنا الدفتري (حتى تاريخ القطع) برصيد كشف الصيرفة، وتُظهر البنود المعلّقة.
 *  قراءة فقط — أي فرق حقيقي يُسوّى لاحقاً بقيد تصحيح يدوي صريح (لا تسوية صامتة). */
export async function reconcileExchange(input: ReconcileInput) {
  const db = getDb();
  if (!db) return null;
  const house = (await db.select().from(exchangeHouses).where(eq(exchangeHouses.id, input.exchangeHouseId)).limit(1))[0];
  if (!house) return null;

  let ourIqd = money(house.balanceIqd);
  let ourUsd = money(house.balanceUsd);
  let pending: Array<Record<string, unknown>> = [];

  if (input.asOfDate) {
    // توحيد حدّ القطع مع كشف حساب الصيرفة (توقيت بغداد +03:00) واستثناء العمليات الملغاة (REVERSED).
    const cutoff = new Date(`${input.asOfDate}T23:59:59.999+03:00`);
    const effectiveAtExpr = sql<Date>`COALESCE(${exchangeTransactions.executedAt}, ${exchangeTransactions.createdAt})`;
    const effectiveSeqExpr = sql<number>`COALESCE(${exchangeTransactions.executionSeq}, ${exchangeTransactions.id})`;
    // الرصيد حتى تاريخ القطع = لقطة آخر عملية نشطة ≤ القطع (balanceAfter).
    const asOfTxn = (
      await db
        .select()
        .from(exchangeTransactions)
        .where(
          and(
            eq(exchangeTransactions.exchangeHouseId, input.exchangeHouseId),
            eq(exchangeTransactions.status, "ACTIVE"),
            sql`${effectiveAtExpr} <= ${cutoff}`,
          ),
        )
        .orderBy(sql`${effectiveSeqExpr} DESC`, desc(exchangeTransactions.id))
        .limit(1)
    )[0];
    ourIqd = asOfTxn ? money(asOfTxn.balanceIqdAfter) : new Decimal(0);
    ourUsd = asOfTxn ? money(asOfTxn.balanceUsdAfter) : new Decimal(0);

    // البنود المعلّقة = عمليات نشطة بعد تاريخ القطع (تفسّر فروق التوقيت — لا تُسوّى).
    const afterStart = new Date(`${input.asOfDate}T00:00:00.000+03:00`);
    const after = await db
      .select()
      .from(exchangeTransactions)
      .where(
        and(
          eq(exchangeTransactions.exchangeHouseId, input.exchangeHouseId),
          eq(exchangeTransactions.status, "ACTIVE"),
          sql`${effectiveAtExpr} >= ${afterStart}`,
        ),
      )
      .orderBy(sql`${effectiveSeqExpr} ASC`, exchangeTransactions.id);
    pending = after
      .filter((t) => {
        const eff = (t.executedAt ?? t.createdAt) as Date | string;
        return new Date(eff) > cutoff;
      })
      .map((t) => {
        const eff = (t.executedAt ?? t.createdAt) as Date | string;
        return {
          txnNumber: t.txnNumber,
          type: t.type,
          currency: t.currency,
          iqdAmount: t.iqdAmount,
          usdAmount: t.usdAmount,
          createdAt: eff instanceof Date ? eff.toISOString() : String(eff),
        };
      });
  }

  const statedIqd = round2(input.statedBalanceIqd);
  const statedUsd = round2(input.statedBalanceUsd);
  return {
    asOfDate: input.asOfDate ?? null,
    ourBalanceIqd: toDbMoney(ourIqd),
    ourBalanceUsd: toDbMoney(ourUsd),
    statedBalanceIqd: toDbMoney(statedIqd),
    statedBalanceUsd: toDbMoney(statedUsd),
    diffIqd: toDbMoney(ourIqd.minus(statedIqd)),
    diffUsd: toDbMoney(ourUsd.minus(statedUsd)),
    matched: ourIqd.minus(statedIqd).abs().lte("0.01") && ourUsd.minus(statedUsd).abs().lte("0.01"),
    pending,
  };
}
