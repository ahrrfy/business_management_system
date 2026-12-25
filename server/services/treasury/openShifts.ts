// بطاقات الورديات المفتوحة الحيّة.
import { sql } from "drizzle-orm";
import { getDb } from "../../db";
import { MATERIALIZED_DRAWER_CASH_RAW_SQL } from "../cash/cashAvailability";
import { notNettedSaleCorrectionReversalRawSql } from "../cash/bookReversalNetting";
import { money, toDbMoney } from "../money";
import { isCashier, rowsOf } from "./helpers";

export interface OpenShiftCard {
  shiftId: number;
  branchId: number;
  branchName: string;
  userId: number;
  userName: string;
  shiftType: string;
  openingBalance: string;
  expectedCash: string; // محسوب لحظياً
  cashIn: string;
  cashOut: string;
  openedAt: string;
  blindCountProtected?: boolean;
}

export async function getOpenShifts(
  input: { branchId?: number },
  scope: { scopedBranchId: number | null; role: string; userId: number; hideOpenShiftCash?: boolean },
): Promise<OpenShiftCard[]> {
  const db = getDb();
  if (!db) return [];
  const effectiveBranch = scope.scopedBranchId ?? input.branchId ?? null;
  const branchFilter = effectiveBranch != null ? sql`AND s.branchId = ${effectiveBranch}` : sql``;
  // DRAWER-ISOLATION (تدقيق ٢/٧): كان هذا الفلتر كوداً ميتاً (void) ⇒ الكاشير يَرى النقد المتوقَّع في
  // أدراج زملائه لحظياً (معلومة تُمكّن استهداف السرقة وتخالف عزل الأدراج المُعلَن). الآن يُنفَّذ فعلاً:
  // الكاشير/المستودعي/مشغّل الطباعة يَرى ورديته هو فقط (userId=هو)؛ المدير/الأدمن يَرَون الكل.
  const userFilter = isCashier(scope.role) ? sql`AND s.userId = ${scope.userId}` : sql``;

  const rows = rowsOf(
    await db.execute(sql`
      SELECT
        s.id AS shiftId,
        s.branchId AS branchId,
        b.name AS branchName,
        s.userId AS userId,
        u.name AS userName,
        s.shiftType AS shiftType,
        CAST(s.openingBalance AS CHAR) AS openingBalance,
        s.openedAt AS openedAt,
        CAST(COALESCE((
          SELECT SUM(r.amount) FROM receipts r
          WHERE r.shiftId = s.id AND r.direction = 'IN' AND ${MATERIALIZED_DRAWER_CASH_RAW_SQL}
            AND ${notNettedSaleCorrectionReversalRawSql("r", "NONE")}
        ), 0) AS CHAR) AS cashIn,
        CAST(COALESCE((
          SELECT SUM(r.amount) FROM receipts r
          WHERE r.shiftId = s.id AND r.direction = 'OUT' AND ${MATERIALIZED_DRAWER_CASH_RAW_SQL}
            AND ${notNettedSaleCorrectionReversalRawSql("r", "NONE")}
        ), 0) AS CHAR) AS cashOut
      FROM shifts s
      LEFT JOIN branches b ON b.id = s.branchId
      LEFT JOIN users u ON u.id = s.userId
      WHERE s.shiftStatus = 'OPEN'
        ${branchFilter}
        ${userFilter}
      ORDER BY s.openedAt DESC
      LIMIT 50
    `),
  );

  const hideOpenCash = scope.hideOpenShiftCash === true;
  return rows.map((r) => {
    const openedIso = r.openedAt instanceof Date ? r.openedAt.toISOString() : String(r.openedAt);
    if (hideOpenCash) {
      return {
        shiftId: Number(r.shiftId),
        branchId: Number(r.branchId),
        branchName: String(r.branchName ?? ""),
        userId: Number(r.userId),
        userName: String(r.userName ?? ""),
        shiftType: String(r.shiftType ?? "RETAIL"),
        openingBalance: "0.00",
        expectedCash: "0.00",
        cashIn: "0.00",
        cashOut: "0.00",
        openedAt: openedIso,
        blindCountProtected: true,
      };
    }
    const opening = money(r.openingBalance ?? 0);
    const cIn = money(r.cashIn ?? 0);
    const cOut = money(r.cashOut ?? 0);
    return {
      shiftId: Number(r.shiftId),
      branchId: Number(r.branchId),
      branchName: String(r.branchName ?? ""),
      userId: Number(r.userId),
      userName: String(r.userName ?? ""),
      shiftType: String(r.shiftType ?? "RETAIL"),
      openingBalance: toDbMoney(opening),
      expectedCash: toDbMoney(opening.plus(cIn).minus(cOut)),
      cashIn: toDbMoney(cIn),
      cashOut: toDbMoney(cOut),
      openedAt: openedIso,
    };
  });
}
