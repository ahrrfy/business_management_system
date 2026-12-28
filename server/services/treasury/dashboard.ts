// لوحة الخزينة الرئيسية: رصيد الدرج لكل فرع (ورديات مفتوحة) + رصيد الخزينة (مكتوم عن الكاشير)
// + عدّادات اليوم. ⚠️ scopedBranchId (IDOR): الكاشير يرى درجه فقط بلا TREASURY.
import { sql } from "drizzle-orm";
import { getDb } from "../../db";
import { money, toDbMoney } from "../money";
import { MATERIALIZED_RECEIPT_STATUS_SQL } from "../cash/cashAvailability";
import { classifyHrReceipt } from "../hr/receiptClassification";
import { isCashier, rowsOf } from "./helpers";

export interface DrawerBalanceRow {
  branchId: number;
  branchName: string;
  openShiftsCount: number;
  expectedCash: string; // openingBalance + cashIn - cashOut (مجموع الورديات المفتوحة)
  totalOpening: string;
  blindCountProtected?: boolean;
}

export interface TreasuryBalanceRow {
  branchId: number;
  branchName: string;
  balance: string; // SUM(IN - OUT) لـcashBucket=TREASURY (تراكمي)
}

export interface TodayHrMovementSummaryRow {
  key: string;
  label: string;
  direction: "IN" | "OUT";
  total: string;
  count: number;
}

export interface DashboardOutput {
  drawerBalances: DrawerBalanceRow[];
  treasuryBalances: TreasuryBalanceRow[];
  openShiftsCount: number;
  todayReceiptsTotal: string; // مجموع receipts IN اليوم (كل طرق الدفع، بلا الحركات الداخلية واستردادات HR/الرواتب)
  todayExpensesTotal: string; // مجموع expenses الفعّالة اليوم
  todayHrMovements?: TodayHrMovementSummaryRow[];
  // pendingIncomingTransfers يَظهر في المرحلة ٢ — حالياً 0 ثابت.
  pendingIncomingTransfers: number;
  // علم بصري: هل يجب إخفاء TREASURY في الواجهة (الكاشير).
  hideTreasury: boolean;
  blindCountProtected?: boolean;
  generatedAt: string; // ISO timestamp للـ"آخر تحديث".
}

export async function getDashboard(
  input: { branchId?: number },
  scope: { scopedBranchId: number | null; role: string; userId: number; hideOpenShiftCash?: boolean },
): Promise<DashboardOutput> {
  const db = getDb();
  const hideOpenCash = scope.hideOpenShiftCash === true;
  const base: DashboardOutput = {
    drawerBalances: [],
    treasuryBalances: [],
    openShiftsCount: 0,
    todayReceiptsTotal: "0",
    todayExpensesTotal: "0",
    pendingIncomingTransfers: 0,
    hideTreasury: isCashier(scope.role),
    ...(hideOpenCash ? { blindCountProtected: true } : {}),
    generatedAt: new Date().toISOString(),
  };
  if (!db) return base;

  const effectiveBranch = scope.scopedBranchId ?? input.branchId ?? null;
  const branchFilter = effectiveBranch != null ? sql`AND b.id = ${effectiveBranch}` : sql``;

  // DRAWER-ISOLATION (تدقيق ٢/٧): الكاشير يصل الداشبورد (branchScopedProcedure) وكان يرى مجموع أدراج
  // كل زملائه في فرعه لحظياً. الآن نقصر تجميع الأدراج على ورديته هو (userId) — المدير/الأدمن يرون الكل.
  const cashierOwn = isCashier(scope.role);
  const drawerUserJoin = cashierOwn ? sql`AND s.userId = ${scope.userId}` : sql``;
  const drawerUserSub = cashierOwn ? sql`AND s2.userId = ${scope.userId}` : sql``;

  // ── (أ) DRAWER لكل فرع: مجموع الورديات المفتوحة (opening + cashIn − cashOut) ──
  const drawerRows = rowsOf(
    await db.execute(sql`
      SELECT
        b.id AS branchId,
        b.name AS branchName,
        COUNT(DISTINCT s.id) AS openShiftsCount,
        CAST(COALESCE(SUM(s.openingBalance), 0) AS CHAR) AS totalOpening,
        /* تعريف النقد هنا يجب أن يطابق materializedDrawerCashConditions و
           computeTreasuryCashBalance في cash/cashAvailability.ts حرفياً: الدلو + paymentMethod
           نقديّ + receiptStatus مُثبَّتة + APPROVED. كان الشرطان الأوّلان غائبَين هنا ⇒ المدير
           يقرأ رقماً والنظام يعمل برقمٍ آخر: شيك قسطٍ مرتدّ (installment/bounce.ts يكتب دلو
           TREASURY بطريقة CHECK) كان يُنقص الرصيد المعروض بينما assertCashOutAvailable لا يراه
           فيسمح بالصرف. */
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
        ${branchFilter}
      GROUP BY b.id, b.name
      ORDER BY b.id ASC
    `),
  );

  const drawerBalances: DrawerBalanceRow[] = drawerRows.map((r) => {
    const openCount = Number(r.openShiftsCount ?? 0);
    if (hideOpenCash) {
      return {
        branchId: Number(r.branchId),
        branchName: String(r.branchName ?? ""),
        openShiftsCount: openCount,
        totalOpening: "0.00",
        expectedCash: "0.00",
        blindCountProtected: true,
      };
    }
    const opening = money(r.totalOpening ?? 0);
    const cIn = money(r.cashIn ?? 0);
    const cOut = money(r.cashOut ?? 0);
    return {
      branchId: Number(r.branchId),
      branchName: String(r.branchName ?? ""),
      openShiftsCount: openCount,
      totalOpening: toDbMoney(opening),
      expectedCash: toDbMoney(opening.plus(cIn).minus(cOut)),
    };
  });

  // ── (ب) TREASURY لكل فرع — مكتوم للكاشير ──
  let treasuryBalances: TreasuryBalanceRow[] = [];
  if (!isCashier(scope.role)) {
    const treasuryRows = rowsOf(
      await db.execute(sql`
        SELECT
          b.id AS branchId,
          b.name AS branchName,
          CAST(COALESCE(SUM(CASE WHEN r.direction = 'IN' THEN r.amount ELSE -r.amount END), 0) AS CHAR) AS balance
        FROM branches b
        LEFT JOIN receipts r ON r.branchId = b.id
          AND r.cashBucket = 'TREASURY'
          AND r.paymentMethod = 'CASH'
          AND r.receiptStatus ${MATERIALIZED_RECEIPT_STATUS_SQL}
          AND r.receiptApprovalStatus = 'APPROVED'
        WHERE b.isActive = TRUE
          ${branchFilter}
        GROUP BY b.id, b.name
        ORDER BY b.id ASC
      `),
    );
    treasuryBalances = treasuryRows.map((r) => ({
      branchId: Number(r.branchId),
      branchName: String(r.branchName ?? ""),
      balance: toDbMoney(money(r.balance ?? 0)),
    }));
  }

  // ── (ج) عدد الورديات المفتوحة (مجموع كل الفروع المرئيّة) ──
  const openShiftsCount = drawerBalances.reduce((sum, r) => sum + r.openShiftsCount, 0);

  // ── (د) مقبوضات/مصروفات اليوم (مجموع كل طرق الدفع) ──
  const branchFilterRaw = effectiveBranch != null ? sql`AND branchId = ${effectiveBranch}` : sql``;
  const cashierReceiptFilter = cashierOwn
    ? sql`AND ((receipts.cashBucket = 'DRAWER' AND receipts.shiftId IN (SELECT s3.id FROM shifts s3 WHERE s3.userId = ${scope.userId})) OR (receipts.cashBucket IS NULL AND receipts.createdBy = ${scope.userId}))`
    : sql``;
  const cashierExpenseFilter = cashierOwn
    ? sql`AND (expenses.shiftId IN (SELECT s3.id FROM shifts s3 WHERE s3.userId = ${scope.userId}) OR (expenses.shiftId IS NULL AND expenses.createdBy = ${scope.userId}))`
    : sql``;
  const blindOpenReceiptFilter = hideOpenCash
    ? sql`AND NOT (COALESCE(receipts.cashBucket, '') = 'DRAWER' AND EXISTS (SELECT 1 FROM shifts s_blind WHERE s_blind.id = receipts.shiftId AND s_blind.shiftStatus = 'OPEN'))`
    : sql``;
  const blindOpenExpenseFilter = hideOpenCash
    ? sql`AND NOT EXISTS (SELECT 1 FROM shifts s_blind WHERE s_blind.id = expenses.shiftId AND s_blind.shiftStatus = 'OPEN')`
    : sql``;
  // العهدة الوسيطة (imprest): استبعاد إيصالات الحركة الداخلية من «مقبوضات اليوم» — CH- (تسليم/إرجاع
  // درج→خزينة)، CD- (سحب)، SF-/STF- (عهدة خزينة→درج)، CT- (تحويل بين فروع)، TF- (تمويل رأس مال)،
  // CANCEL-CT- (إلغاء تحويل). CANCEL-VCH/EXP تعويض خارجي يجب ألّا يُخفى. ليست الحركة الداخلية قبضاً؛
  // ثم إرجاع TREASURY IN) كل إغلاق. أرصدة الدرج/الخزينة تبقى صحيحة (تُحسب من استعلاماتها الخاصّة).
  const todayReceipts = rowsOf(
    await db.execute(sql`
      SELECT CAST(COALESCE(SUM(amount), 0) AS CHAR) AS total
      FROM receipts
      WHERE direction = 'IN'
        AND receiptStatus ${MATERIALIZED_RECEIPT_STATUS_SQL}
        AND receiptApprovalStatus = 'APPROVED'
        AND createdAt >= UTC_DATE() AND createdAt < DATE_ADD(UTC_DATE(), INTERVAL 1 DAY)
        AND COALESCE(referenceNumber, '') NOT REGEXP '^(CH|CD|SF|CT|TF|SV|ADVREP|TERM-SETTLEMENT)-|^CANCEL-CT-|^EMP-BONUS-RETURN:'
        AND COALESCE(voucherNumber, '') NOT LIKE 'ADVREP-%'
        AND NOT EXISTS (SELECT 1 FROM employeeAdvanceRepaymentRequests ear WHERE ear.receiptId = receipts.id)
        AND NOT EXISTS (SELECT 1 FROM employeeSpotBonuses esb WHERE esb.returnReceiptId = receipts.id)
        AND NOT EXISTS (SELECT 1 FROM payrollAccountingEvents pae WHERE pae.receiptId = receipts.id)
        AND NOT (
          COALESCE(receipts.referenceNumber, '') LIKE 'STF-%'
          AND EXISTS (
            SELECT 1
            FROM accountingEntries sfEntry
            INNER JOIN receipts sfRequest ON sfRequest.id = sfEntry.receiptId
            WHERE sfEntry.entryType = 'SHIFT_FLOAT_OUT'
              AND sfRequest.referenceNumber = receipts.referenceNumber
              AND sfRequest.branchId = receipts.branchId
              AND sfRequest.direction = 'OUT'
              AND sfRequest.cashBucket = 'TREASURY'
              AND sfRequest.receiptStatus ${MATERIALIZED_RECEIPT_STATUS_SQL}
              AND sfRequest.receiptApprovalStatus = 'APPROVED'
              AND (
                receipts.id = sfRequest.id
                OR (
                  receipts.direction = 'IN'
                  AND receipts.cashBucket = 'DRAWER'
                  AND receipts.signatureHash IS NOT NULL
                  AND receipts.signatureHash = sfRequest.signatureHash
                  AND receipts.internalNote = sfRequest.internalNote
                )
              )
          )
        )
        ${branchFilterRaw}
        ${cashierReceiptFilter}
        ${blindOpenReceiptFilter}
    `),
  );
  const todayExpenses = rowsOf(
    await db.execute(sql`
      SELECT CAST(COALESCE(SUM(amount), 0) AS CHAR) AS total
      FROM expenses
      WHERE expenseStatus = 'ACTIVE'
        AND expenseDate = UTC_DATE()
        ${branchFilterRaw}
        ${cashierExpenseFilter}
        ${blindOpenExpenseFilter}
    `),
  );

  const todayHrCandidateRows = rowsOf(
    await db.execute(sql`
      SELECT
        receipts.direction AS direction,
        CAST(receipts.amount AS CHAR) AS amount,
        receipts.voucherNumber AS voucherNumber,
        receipts.referenceNumber AS referenceNumber,
        receipts.internalNote AS internalNote,
        (SELECT pae.payrollAccountingEventKind FROM payrollAccountingEvents pae WHERE pae.receiptId = receipts.id ORDER BY pae.id DESC LIMIT 1) AS payrollEventKind
      FROM receipts
      WHERE receiptStatus ${MATERIALIZED_RECEIPT_STATUS_SQL}
        AND receiptApprovalStatus = 'APPROVED'
        AND createdAt >= UTC_DATE() AND createdAt < DATE_ADD(UTC_DATE(), INTERVAL 1 DAY)
        AND (
          COALESCE(receipts.voucherNumber, '') LIKE 'ADVREP-%'
          OR COALESCE(receipts.referenceNumber, '') LIKE 'ADVREP-%'
          OR COALESCE(receipts.referenceNumber, '') LIKE 'EMP-ADV-%'
          OR COALESCE(receipts.referenceNumber, '') LIKE 'EMP-BONUS:%'
          OR COALESCE(receipts.referenceNumber, '') LIKE 'EMP-BONUS-RETURN:%'
          OR COALESCE(receipts.referenceNumber, '') LIKE 'EMP-LEAVE-ENC:%'
          OR COALESCE(receipts.referenceNumber, '') LIKE 'EMP-LEAVE-ENC-RETURN:%'
          OR COALESCE(receipts.referenceNumber, '') LIKE 'COMM-RUN-%'
          OR COALESCE(receipts.referenceNumber, '') LIKE 'TERM-SETTLEMENT-%'
          OR EXISTS (SELECT 1 FROM payrollAccountingEvents pae2 WHERE pae2.receiptId = receipts.id)
        )
        ${branchFilterRaw}
        ${cashierReceiptFilter}
        ${blindOpenReceiptFilter}
    `),
  );

  const hrGroupMap = new Map<
    string,
    { key: string; label: string; direction: "IN" | "OUT"; total: ReturnType<typeof money>; count: number }
  >();
  for (const row of todayHrCandidateRows) {
    const dir: "IN" | "OUT" = row.direction === "IN" ? "IN" : "OUT";
    const classified = classifyHrReceipt({
      direction: dir,
      voucherNumber: row.voucherNumber ?? null,
      referenceNumber: row.referenceNumber ?? null,
      internalNote: row.internalNote ?? null,
      payrollEventKind: row.payrollEventKind ?? null,
    });
    if (!classified) continue;
    const mapKey = `${classified.kind}:${dir}`;
    const current = hrGroupMap.get(mapKey) ?? {
      key: classified.kind,
      label: classified.label,
      direction: dir,
      total: money(0),
      count: 0,
    };
    current.total = current.total.plus(money(row.amount ?? 0));
    current.count += 1;
    hrGroupMap.set(mapKey, current);
  }
  const todayHrMovements: TodayHrMovementSummaryRow[] = Array.from(
    hrGroupMap.values(),
  ).map((g) => ({
    key: g.key,
    label: g.label,
    direction: g.direction,
    total: toDbMoney(g.total),
    count: g.count,
  }));

  return {
    drawerBalances,
    treasuryBalances,
    openShiftsCount,
    todayReceiptsTotal: toDbMoney(money(todayReceipts[0]?.total ?? 0)),
    todayExpensesTotal: toDbMoney(money(todayExpenses[0]?.total ?? 0)),
    todayHrMovements,
    pendingIncomingTransfers: 0,
    hideTreasury: isCashier(scope.role),
    ...(hideOpenCash ? { blindCountProtected: true } : {}),
    generatedAt: new Date().toISOString(),
  };
}
