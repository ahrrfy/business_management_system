// مؤشّرات KPI مع نسبة التغيّر والاتجاه اليومي (sparkline).
import { sql } from "drizzle-orm";
import { getDb } from "../../db";
import { money, toDbMoney } from "../money";
import { isCashier, rowsOf } from "./helpers";
import { utcTodayStart } from "../businessDay";
import { MATERIALIZED_RECEIPT_STATUS_SQL } from "../cash/cashAvailability";

export interface KpiTrendPoint {
  current: string;
  previous: string;
  deltaPct: number | null; // null إن previous=0
  sparkline: number[]; // 7 نقاط (يومية)
}

export interface KpiTrends {
  todayReceipts: KpiTrendPoint;
  todayExpenses: KpiTrendPoint;
  drawerTotal: KpiTrendPoint;
  treasuryTotal: KpiTrendPoint;
  openShifts: KpiTrendPoint;
}

function computeDelta(currentStr: string, previousStr: string): number | null {
  const cur = money(currentStr);
  const prev = money(previousStr);
  if (prev.isZero()) {
    if (cur.isZero()) return 0;
    return null; // قسمة على صفر — اعرض "—" في الواجهة
  }
  // ((cur - prev) / prev) × 100
  return Number(cur.minus(prev).div(prev).times(100).toDecimalPlaces(1).toString());
}

function shiftFundingOutCteSql() {
  return sql`
    WITH sf_out AS (
      SELECT DISTINCT
        sfRequest.id AS reqId,
        sfRequest.branchId AS branchId,
        sfRequest.refNorm AS refNorm,
        sfRequest.signatureHash AS signatureHash,
        sfRequest.internalNote AS internalNote
      FROM accountingEntries sfEntry
      INNER JOIN receipts sfRequest ON sfRequest.id = sfEntry.receiptId
      WHERE sfEntry.entryType = 'SHIFT_FLOAT_OUT'
        AND sfRequest.cashBucket = 'TREASURY'
        AND sfRequest.paymentMethod = 'CASH'
        AND sfRequest.receiptApprovalStatus = 'APPROVED'
        AND sfRequest.receiptStatus ${MATERIALIZED_RECEIPT_STATUS_SQL}
        AND sfRequest.direction = 'OUT'
        AND sfRequest.refNorm LIKE 'STF-%'
    )
  `;
}

function shiftFundingAntiJoinSql() {
  return sql`
    LEFT JOIN sf_out ON r.refNorm LIKE 'STF-%'
      AND sf_out.branchId = r.branchId
      AND sf_out.refNorm = r.refNorm
      AND (
        r.id = sf_out.reqId
        OR (
          r.direction = 'IN'
          AND r.cashBucket = 'DRAWER'
          AND r.signatureHash IS NOT NULL
          AND r.signatureHash = sf_out.signatureHash
          AND r.internalNote = sf_out.internalNote
        )
      )
  `;
}

async function fetchDailySparkline(
  db: NonNullable<ReturnType<typeof getDb>>,
  kind: "receipts_in" | "expenses" | "receipts_out",
  branchFilter: ReturnType<typeof sql>,
  bucketFilter: ReturnType<typeof sql>,
): Promise<number[]> {
  let q;
  if (kind === "receipts_in") {
    q = sql`
      ${shiftFundingOutCteSql()}
      SELECT DATE(r.createdAt) AS day, CAST(COALESCE(SUM(r.amount), 0) AS CHAR) AS amount
      FROM receipts r
      ${shiftFundingAntiJoinSql()}
      WHERE r.receiptStatus ${MATERIALIZED_RECEIPT_STATUS_SQL} AND r.receiptApprovalStatus = 'APPROVED' AND r.direction = 'IN'
        AND r.createdAt >= DATE_SUB(CURDATE(), INTERVAL 6 DAY)
        AND COALESCE(r.referenceNumber, '') NOT REGEXP '^(CH|CD|SF|CT|TF)-|^CANCEL-CT-'
        AND sf_out.reqId IS NULL
        ${branchFilter}
        ${bucketFilter}
      GROUP BY DATE(r.createdAt) ORDER BY day ASC
    `;
  } else if (kind === "receipts_out") {
    q = sql`
      ${shiftFundingOutCteSql()}
      SELECT DATE(r.createdAt) AS day, CAST(COALESCE(SUM(r.amount), 0) AS CHAR) AS amount
      FROM receipts r
      ${shiftFundingAntiJoinSql()}
      WHERE r.receiptStatus ${MATERIALIZED_RECEIPT_STATUS_SQL} AND r.receiptApprovalStatus = 'APPROVED' AND r.direction = 'OUT'
        AND r.createdAt >= DATE_SUB(CURDATE(), INTERVAL 6 DAY)
        AND COALESCE(r.referenceNumber, '') NOT REGEXP '^(CH|CD|SF|CT|TF)-|^CANCEL-CT-'
        AND sf_out.reqId IS NULL
        ${branchFilter}
        ${bucketFilter}
      GROUP BY DATE(r.createdAt) ORDER BY day ASC
    `;
  } else {
    // expenses — KPI-SPARK-BRANCH (تدقيق ٢/٧): كان يُمرَّر فلتر فرعٍ فارغ ⇒ مخطّط المصروفات يعرض كل
    // الفروع بينما الرقم الرئيس بجانبه مفلتر. الآن نستقبل الفلتر المُؤلَّف على alias e ونطبّقه.
    q = sql`
      SELECT e.expenseDate AS day, CAST(COALESCE(SUM(e.amount), 0) AS CHAR) AS amount
      FROM expenses e
      WHERE e.expenseStatus = 'ACTIVE'
        AND e.expenseDate >= DATE_SUB(CURDATE(), INTERVAL 6 DAY)
        ${branchFilter}
      GROUP BY e.expenseDate ORDER BY day ASC
    `;
  }

  const rows = rowsOf(await db.execute(q));
  const byDay = new Map<string, number>();
  for (const r of rows) {
    const d = r.day instanceof Date ? r.day.toISOString().slice(0, 10) : String(r.day).slice(0, 10);
    byDay.set(d, money(r.amount ?? 0).toNumber());
  }

  const out: number[] = [];
  // تدقيق ١٧/٧ (#٧): مفاتيح أيام UTC حتمية بدل new Date();setHours المحلي.
  const today = utcTodayStart();
  for (let i = 6; i >= 0; i--) {
    const key = new Date(today.getTime() - i * 86_400_000).toISOString().slice(0, 10);
    out.push(byDay.get(key) ?? 0);
  }
  return out;
}

// scope يحمل userId لتمريره لـgetDashboard (عزل درج الكاشير).
export async function getKpiTrends(
  input: { branchId?: number },
  scope: { scopedBranchId: number | null; role: string; userId: number; hideOpenShiftCash?: boolean },
): Promise<KpiTrends> {
  const db = getDb();
  const empty: KpiTrendPoint = { current: "0.00", previous: "0.00", deltaPct: 0, sparkline: [0, 0, 0, 0, 0, 0, 0] };
  if (!db) {
    return {
      todayReceipts: empty,
      todayExpenses: empty,
      drawerTotal: empty,
      treasuryTotal: empty,
      openShifts: empty,
    };
  }

  const effectiveBranch = scope.scopedBranchId ?? input.branchId ?? null;
  const cashierOwn = isCashier(scope.role);
  const hideOpenCash = scope.hideOpenShiftCash === true;
  const blindOpenReceiptR = hideOpenCash
    ? sql`AND NOT (COALESCE(r.cashBucket, '') = 'DRAWER' AND EXISTS (SELECT 1 FROM shifts s_blind WHERE s_blind.id = r.shiftId AND s_blind.shiftStatus = 'OPEN'))`
    : sql``;
  const blindOpenExpenseE = hideOpenCash
    ? sql`AND NOT EXISTS (SELECT 1 FROM shifts s_blind WHERE s_blind.id = e.shiftId AND s_blind.shiftStatus = 'OPEN')`
    : sql``;
  const branchFilterR = effectiveBranch != null ? sql`AND r.branchId = ${effectiveBranch}` : sql``;
  const branchFilterE = sql`${effectiveBranch != null ? sql`AND e.branchId = ${effectiveBranch}` : sql``} ${cashierOwn ? sql`AND (e.shiftId IN (SELECT s_own.id FROM shifts s_own WHERE s_own.userId = ${scope.userId}) OR (e.shiftId IS NULL AND e.createdBy = ${scope.userId}))` : sql``} ${blindOpenExpenseE}`;
  const bucketFilterR = sql`${
    cashierOwn
      ? sql`AND ((r.cashBucket = 'DRAWER' AND r.shiftId IN (SELECT s_own.id FROM shifts s_own WHERE s_own.userId = ${scope.userId})) OR (r.cashBucket IS NULL AND r.createdBy = ${scope.userId}))`
      : sql``
  } ${blindOpenReceiptR}`;

  const branchFilterB = effectiveBranch != null ? sql`AND b.id = ${effectiveBranch}` : sql``;
  const drawerUserJoin = cashierOwn ? sql`AND s.userId = ${scope.userId}` : sql``;
  const drawerUserSub = cashierOwn ? sql`AND s2.userId = ${scope.userId}` : sql``;

  const [
    inTotalsRes,
    expTotalsRes,
    drawerRowsRes,
    drawerYesterdayRes,
    treasuryTotalsRes,
    openShiftsYestRes,
    inflowSpark,
    outflowSpark,
  ] = await Promise.all([
    db.execute(sql`
      ${shiftFundingOutCteSql()}
      SELECT
        CAST(COALESCE(SUM(CASE WHEN r.createdAt >= UTC_DATE() AND r.createdAt < DATE_ADD(UTC_DATE(), INTERVAL 1 DAY) THEN r.amount ELSE 0 END), 0) AS CHAR) AS todayAmount,
        CAST(COALESCE(SUM(CASE WHEN r.createdAt >= DATE_SUB(UTC_DATE(), INTERVAL 1 DAY) AND r.createdAt < UTC_DATE() THEN r.amount ELSE 0 END), 0) AS CHAR) AS yesterdayAmount
      FROM receipts r
      ${shiftFundingAntiJoinSql()}
      WHERE r.direction = 'IN'
        AND r.receiptStatus ${MATERIALIZED_RECEIPT_STATUS_SQL}
        AND r.receiptApprovalStatus = 'APPROVED'
        AND r.createdAt >= DATE_SUB(UTC_DATE(), INTERVAL 1 DAY)
        AND r.createdAt < DATE_ADD(UTC_DATE(), INTERVAL 1 DAY)
        AND COALESCE(r.referenceNumber, '') NOT REGEXP '^(CH|CD|SF|CT|TF)-|^CANCEL-CT-'
        AND sf_out.reqId IS NULL
        ${branchFilterR} ${bucketFilterR}
    `),
    db.execute(sql`
      SELECT
        CAST(COALESCE(SUM(CASE WHEN e.expenseDate = UTC_DATE() THEN e.amount ELSE 0 END), 0) AS CHAR) AS todayAmount,
        CAST(COALESCE(SUM(CASE WHEN e.expenseDate = DATE_SUB(UTC_DATE(), INTERVAL 1 DAY) THEN e.amount ELSE 0 END), 0) AS CHAR) AS yesterdayAmount
      FROM expenses e
      WHERE e.expenseStatus = 'ACTIVE'
        AND e.expenseDate >= DATE_SUB(UTC_DATE(), INTERVAL 1 DAY)
        AND e.expenseDate <= UTC_DATE()
        ${branchFilterE}
    `),
    db.execute(sql`
      SELECT
        b.id AS branchId,
        COUNT(DISTINCT s.id) AS openShiftsCount,
        CAST(COALESCE(SUM(s.openingBalance), 0) AS CHAR) AS totalOpening,
        CAST(COALESCE((
          SELECT SUM(r.amount)
          FROM receipts r
          WHERE r.cashBucket = 'DRAWER'
            AND r.paymentMethod = 'CASH'
            AND r.receiptStatus ${MATERIALIZED_RECEIPT_STATUS_SQL}
            AND r.receiptApprovalStatus = 'APPROVED'
            AND r.direction = 'IN'
            AND r.shiftId IN (
              SELECT s2.id FROM shifts s2
              WHERE s2.branchId = b.id AND s2.shiftStatus = 'OPEN' ${drawerUserSub}
            )
        ), 0) AS CHAR) AS cashIn,
        CAST(COALESCE((
          SELECT SUM(r.amount)
          FROM receipts r
          WHERE r.cashBucket = 'DRAWER'
            AND r.paymentMethod = 'CASH'
            AND r.receiptStatus ${MATERIALIZED_RECEIPT_STATUS_SQL}
            AND r.receiptApprovalStatus = 'APPROVED'
            AND r.direction = 'OUT'
            AND r.shiftId IN (
              SELECT s2.id FROM shifts s2
              WHERE s2.branchId = b.id AND s2.shiftStatus = 'OPEN' ${drawerUserSub}
            )
        ), 0) AS CHAR) AS cashOut
      FROM branches b
      LEFT JOIN shifts s ON s.branchId = b.id AND s.shiftStatus = 'OPEN' ${drawerUserJoin}
      WHERE b.isActive = TRUE
        ${branchFilterB}
      GROUP BY b.id
    `),
    db.execute(sql`
      SELECT CAST(COALESCE(SUM(s.countedCash), 0) AS CHAR) AS amount
      FROM shifts s
      WHERE s.shiftStatus = 'CLOSED'
        AND s.closedAt >= DATE_SUB(UTC_DATE(), INTERVAL 1 DAY) AND s.closedAt < UTC_DATE()
        ${effectiveBranch != null ? sql`AND s.branchId = ${effectiveBranch}` : sql``}
        ${cashierOwn ? sql`AND s.userId = ${scope.userId}` : sql``}
    `),
    cashierOwn
      ? Promise.resolve(null)
      : db.execute(sql`
          SELECT
            CAST(COALESCE(SUM(CASE
              WHEN r.id IS NOT NULL THEN (CASE WHEN r.direction = 'IN' THEN r.amount ELSE -r.amount END)
              ELSE 0 END), 0) AS CHAR) AS curAmount,
            CAST(COALESCE(SUM(CASE
              WHEN r.id IS NOT NULL AND r.createdAt < UTC_DATE() THEN (CASE WHEN r.direction = 'IN' THEN r.amount ELSE -r.amount END)
              ELSE 0 END), 0) AS CHAR) AS prevAmount
          FROM branches b
          LEFT JOIN receipts r ON r.branchId = b.id
            AND r.cashBucket = 'TREASURY'
            AND r.paymentMethod = 'CASH'
            AND r.receiptStatus ${MATERIALIZED_RECEIPT_STATUS_SQL}
            AND r.receiptApprovalStatus = 'APPROVED'
          WHERE b.isActive = TRUE
            ${branchFilterB}
        `),
    db.execute(sql`
      SELECT COUNT(*) AS cnt
      FROM shifts s
      WHERE s.openedAt >= DATE_SUB(CURDATE(), INTERVAL 1 DAY) AND s.openedAt < CURDATE()
        ${effectiveBranch != null ? sql`AND s.branchId = ${effectiveBranch}` : sql``}
        ${cashierOwn ? sql`AND s.userId = ${scope.userId}` : sql``}
    `),
    fetchDailySparkline(db, "receipts_in", branchFilterR, bucketFilterR),
    fetchDailySparkline(db, "expenses", branchFilterE, sql``),
  ]);

  const inTotals = rowsOf(inTotalsRes)[0] ?? {};
  const expTotals = rowsOf(expTotalsRes)[0] ?? {};
  const drawerRows = rowsOf(drawerRowsRes);
  const drawerYesterdayRow = rowsOf(drawerYesterdayRes);
  const openShiftsYestRow = rowsOf(openShiftsYestRes);

  let drawerTotalCur = money(0);
  let openShiftsCur = 0;
  for (const r of drawerRows) {
    openShiftsCur += Number(r.openShiftsCount ?? 0);
    drawerTotalCur = drawerTotalCur.plus(
      money(r.totalOpening ?? 0).plus(money(r.cashIn ?? 0)).minus(money(r.cashOut ?? 0)),
    );
  }

  let treasuryTotalCur = money(0);
  let treasuryYesterday = money(0);
  if (!cashierOwn && treasuryTotalsRes != null) {
    const tRow = rowsOf(treasuryTotalsRes)[0] ?? {};
    treasuryTotalCur = money(tRow.curAmount ?? 0);
    treasuryYesterday = money(tRow.prevAmount ?? 0);
  }

  const todayRecCur = toDbMoney(money(inTotals.todayAmount ?? 0));
  const todayRecPrev = toDbMoney(money(inTotals.yesterdayAmount ?? 0));
  const todayExpCur = toDbMoney(money(expTotals.todayAmount ?? 0));
  const todayExpPrev = toDbMoney(money(expTotals.yesterdayAmount ?? 0));
  const drawerCur = toDbMoney(drawerTotalCur);
  const drawerPrev = toDbMoney(money(drawerYesterdayRow[0]?.amount ?? 0));
  const treasuryCurStr = toDbMoney(treasuryTotalCur);
  const treasuryPrevStr = toDbMoney(treasuryYesterday);
  const openShiftsPrev = Number(openShiftsYestRow[0]?.cnt ?? 0);

  return {
    todayReceipts: {
      current: todayRecCur,
      previous: todayRecPrev,
      deltaPct: computeDelta(todayRecCur, todayRecPrev),
      sparkline: inflowSpark,
    },
    todayExpenses: {
      current: todayExpCur,
      previous: todayExpPrev,
      deltaPct: computeDelta(todayExpCur, todayExpPrev),
      sparkline: outflowSpark,
    },
    drawerTotal: scope.hideOpenShiftCash
      ? { current: "0.00", previous: "0.00", deltaPct: null, sparkline: [] }
      : {
          current: drawerCur,
          previous: drawerPrev,
          deltaPct: computeDelta(drawerCur, drawerPrev),
          sparkline: [],
        },
    treasuryTotal: {
      current: treasuryCurStr,
      previous: treasuryPrevStr,
      deltaPct: computeDelta(treasuryCurStr, treasuryPrevStr),
      sparkline: [],
    },
    openShifts: {
      current: String(openShiftsCur),
      previous: String(openShiftsPrev),
      deltaPct:
        openShiftsPrev === 0
          ? openShiftsCur === 0
            ? 0
            : null
          : Number((((openShiftsCur - openShiftsPrev) / openShiftsPrev) * 100).toFixed(1)),
      sparkline: [],
    },
  };
}
