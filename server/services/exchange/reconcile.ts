// مطابقة أرصدة: رصيدنا الدفتري (حتى تاريخ قطع اختياري) مقابل رصيد كشف الصيرفة الخارجي — قراءة فقط.
import Decimal from "decimal.js";
import { and, eq, sql } from "drizzle-orm";
import { exchangeHouses, exchangeTransactions } from "../../../drizzle/schema";
import { getDb } from "../../db";
import { money, round2, toDbMoney } from "../money";
import { loadSellUsdToIqdTxnNumbers } from "./reverse";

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
    // الرصيد حتى تاريخ القطع = مجموع كل العمليات النشطة ≤ القطع (يتفادى انحراف balanceAfter عند عكس حركة سابقة).
    const asOfTxns = await db
      .select({
        txnNumber: exchangeTransactions.txnNumber,
        type: exchangeTransactions.type,
        currency: exchangeTransactions.currency,
        iqdAmount: exchangeTransactions.iqdAmount,
        usdAmount: exchangeTransactions.usdAmount,
        commission: exchangeTransactions.commission,
        commissionIqd: exchangeTransactions.commissionIqd,
        fxDiff: exchangeTransactions.fxDiff,
      })
      .from(exchangeTransactions)
      .where(
        and(
          eq(exchangeTransactions.exchangeHouseId, input.exchangeHouseId),
          eq(exchangeTransactions.status, "ACTIVE"),
          sql`${effectiveAtExpr} <= ${cutoff}`,
        ),
      )
      .orderBy(sql`${effectiveSeqExpr} ASC`, exchangeTransactions.id);
    const sellUsdTxnNumbers = await loadSellUsdToIqdTxnNumbers(
      db,
      input.exchangeHouseId,
      asOfTxns
        .filter((t) => t.type === "DEPOSIT" && t.currency === "USD")
        .map((t) => t.txnNumber),
    );
    let expectedIqd = new Decimal(0);
    let expectedUsd = new Decimal(0);
    for (const t of asOfTxns) {
      const iqdAmt = money(t.iqdAmount);
      const usdAmt = money(t.usdAmount);
      const comm = money(t.commission);
      const commIqd = money(t.commissionIqd);
      switch (t.type) {
        case "OPENING":
          expectedIqd = expectedIqd.plus(iqdAmt);
          if (!usdAmt.isZero()) expectedUsd = expectedUsd.plus(usdAmt);
          break;
        case "DEPOSIT":
          if (t.currency === "USD") {
            if (sellUsdTxnNumbers.has(t.txnNumber)) {
              expectedIqd = expectedIqd.plus(iqdAmt).plus(round2(t.fxDiff));
            } else {
              expectedUsd = expectedUsd.plus(usdAmt);
            }
          } else expectedIqd = expectedIqd.plus(iqdAmt);
          break;
        case "WITHDRAW":
          if (t.currency === "USD") expectedUsd = expectedUsd.minus(usdAmt);
          else expectedIqd = expectedIqd.minus(iqdAmt);
          break;
        case "FX_BUY":
          expectedUsd = expectedUsd.minus(usdAmt);
          break;
        case "SETTLE":
          if (t.currency === "USD")
            expectedUsd = expectedUsd.minus(usdAmt).minus(comm);
          else expectedIqd = expectedIqd.minus(iqdAmt.plus(commIqd));
          break;
      }
    }
    ourIqd = round2(expectedIqd);
    ourUsd = round2(expectedUsd);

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
