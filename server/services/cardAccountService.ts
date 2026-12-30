// خدمة «حساب البطاقة/البنك» — رصيد مشتقّ من receipts + لقطات مطابقة كشف البنك.
//
// النموذج المعماريّ (قرار مبنيّ على فحص نظام الخزينة القائم):
//   لا يوجد جدول رصيد مخزَّن في النظام إطلاقاً — رصيد الدرج/الخزينة **مشتقّ** بتجميع receipts
//   (راجع treasuryService: DRAWER = Σ receipts cashBucket='DRAWER'، TREASURY = Σ cashBucket='TREASURY').
//   أموال البطاقة تُكتَب أصلاً في receipts بـpaymentMethod='CARD' (وcashBucket=NULL — ليست نقداً) من كل
//   مسارات البيع/الدفع/السند/الشراء/المرتجع. فحساب البطاقة = **تجميعٌ مشتقّ** بنفس النمط، بلا أي تغيير
//   على مسارات الكتابة (⇒ لا تقاطع مع دورة النقد الورقيّ: الدرج/الخزينة/Z-report).
//
// **ثابت الرصيد (حرِج):** رصيد حساب البطاقة =
//     Σ over receipts WHERE paymentMethod='CARD' AND approvalStatus='APPROVED'
//         of (direction='IN' ? +amount : −amount)
//   • لا نفلتر بـreceiptStatus — مطابقةً لـ computeExpectedCash (shiftService): الإلغاء يَعكس بنمط
//     «وسم الأصل REVERSED + إيصال تعويضيّ بالاتجاه المعاكس بنفس paymentMethod» ⇒ جمعُ كل الحالات
//     يُصفّي السند الملغى ذاتياً. فلتَرة الحالة كانت ستُبقي التعويضيّ وتُسقط الأصل ⇒ رصيد خاطئ.
//   • approvalStatus='APPROVED' إلزاميّ: سند صرف بطاقة فوق العتبة يُكتب PENDING_APPROVAL بصفّ receipts
//     **بلا قيد دفتر ولا أثر ماليّ** حتى يعتمده مديرٌ آخر (SOD)؛ عدّه كان سيَخصم من البطاقة مالاً لم يخرج.
//     (في مسار الدرج يُستبعَد ضمناً لأنّ السند المعلَّق يأخذ shiftId=NULL؛ البطاقة ليست مربوطة بوردية
//      فنُصرّح بالشرط.) الأصل REVERSED يبقى approvalStatus='APPROVED' فيَتصافى مع تعويضيّه — سليم.
import { and, eq, inArray, sql, type SQL } from "drizzle-orm";
import { TRPCError } from "@trpc/server";
import { appErrorMessage } from "@shared/errors";
import { getDb } from "../db";
import { cardReconciliations, receipts } from "../../drizzle/schema";
import { extractInsertId } from "../lib/insertId";
import { escLike } from "../lib/sqlLike";
import { withTxNamedLock } from "../lib/mysqlNamedLock";
import { money, toDateStr, toDbMoney } from "./money";
import { withTx } from "./tx";
import { utcTodayStart } from "./businessDay";
import { resolveApprovalActor } from "./approval/ownerGate";
import { computeSignature, nextVoucherNumber } from "./voucher/helpers";
import {
  assertCashOutAvailable,
  assertNonPhysicalOutReceipt,
  assertTreasuryOutException,
  lockCashSourceForUpdate,
  MATERIALIZED_RECEIPT_STATUS_SQL,
} from "./cash/cashAvailability";
import { getTreasuryBalance } from "./cashTransferService";
import { checkIdempotency, idempotencyHash, recordIdempotencyKey } from "./idempotency";
import {
  createPostingIntent,
  creditLine,
  debitLine,
  type PostingSourceComponents,
} from "./accounting/postingEngine";
import { postEntry } from "./ledgerService";
import { nextCounterValue } from "./numbering";
import { assertPeriodOpen } from "./periodLockService";

/** تطبيع نتيجة db.execute الخام إلى مصفوفة صفوف (mysql2 يعيد [rows, fields]). */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function rowsOf(res: unknown): any[] {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const data = (res as any)?.[0] ?? res;
  return Array.isArray(data) ? data : [];
}

/** نطاق المستخدم كما يمرّره الراوتر بعد reportViewerProcedure (يَرفض طلب فرعٍ غير فرع غير-الأدمن). */
export interface CardScope {
  role: string;
  /** ctx.user.branchId — الفرع المُسنَد (null للأدمن/المالك العابر للفروع فقط). */
  branchId: number | null;
  isOwner?: boolean;
}

/**
 * الفرع الفعليّ للاستعلام:
 *   • admin/owner: الفرع المطلوب صراحةً (input.branchId) أو null = كل الفروع.
 *   • غير-العابر ذو فرعٍ مُسنَد: فرعه حصراً (يُرفض أيّ فرعٍ آخر).
 *   • غير-العابر بلا فرع مُسنَد (branchId=null): fail-closed برفض FORBIDDEN.
 */
function resolveBranch(scope: CardScope, inputBranchId?: number | null): number | null {
  if (scope.role === "admin" || scope.isOwner === true) return inputBranchId ?? null;
  if (scope.branchId == null) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: appErrorMessage({
        what: "تعذّر عرض حساب البطاقة",
        why: "حسابك غير مرتبط بفرع مُسنَد",
        doThis: "راجع الإدارة لإسناد فرع لحسابك ثم أعد المحاولة",
      }),
    });
  }
  const scopedBranchId = Number(scope.branchId);
  if (inputBranchId != null && Number(inputBranchId) !== scopedBranchId) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: appErrorMessage({
        what: "تعذّر عرض حساب البطاقة",
        why: "لا يمكن قراءة بيانات فرع مختلف عن فرعك المُسنَد",
        doThis: "اختر فرعك الحالي أو استعن بحساب إداري مخوّل بعبور الفروع",
      }),
    });
  }
  return scopedBranchId;
}

/** ش٥ — نوع الحساب المشتقّ: بطاقة/بنك أو رصيد زين (نواة واحدة معمَّمة لا مرآة منسوخة). */
export type CardAccountKind = "CARD" | "TELECOM";

/** شرط SQL الأساس لكل صفوف الحساب المشتقّ (طريقة الدفع بنوع الحساب + معتمَد).
 *  ⚠️ اسم عمود DB لـapprovalStatus هو `receiptApprovalStatus` (mysqlEnum أوّل معامل = اسم العمود). */
const accountWhere = (kind: CardAccountKind) =>
  sql`r.paymentMethod = ${kind} AND r.receiptStatus ${MATERIALIZED_RECEIPT_STATUS_SQL} AND r.receiptApprovalStatus = 'APPROVED'`;
/** المبلغ الموقَّع (IN موجب، OUT سالب) — decimal(15,2) دقيق في SQL. */
const SIGNED = sql`CASE WHEN r.direction = 'IN' THEN r.amount ELSE -r.amount END`;

function branchClause(branchId: number | null) {
  return branchId != null ? sql`AND r.branchId = ${branchId}` : sql``;
}

// ───────────────────────────── ملخّص الرصيد ─────────────────────────────

export interface CardSummary {
  branchId: number | null; // null = كل الفروع (admin)
  balance: string; // الرصيد الجاري (كل الوقت)
  totalIn: string;
  totalOut: string;
  todayIn: string;
  todayOut: string;
  movementCount: number;
  lastReconciliation: {
    asOfDate: string;
    systemBalance: string;
    statementBalance: string;
    difference: string;
    createdAt: Date | string | null;
  } | null;
}

export async function getCardSummary(
  input: { branchId?: number; accountKind?: CardAccountKind },
  scope: CardScope,
): Promise<CardSummary> {
  const db = getDb();
  const kind: CardAccountKind = input.accountKind ?? "CARD";
  const branchId = resolveBranch(scope, input.branchId);
  const empty: CardSummary = {
    branchId,
    balance: "0.00",
    totalIn: "0.00",
    totalOut: "0.00",
    todayIn: "0.00",
    todayOut: "0.00",
    movementCount: 0,
    lastReconciliation: null,
  };
  if (!db) return empty;

  const todayStart = utcTodayStart();
  const rows = rowsOf(
    await db.execute(sql`
      SELECT
        CAST(COALESCE(SUM(CASE WHEN r.direction = 'IN' THEN r.amount ELSE 0 END), 0) AS CHAR) AS totalIn,
        CAST(COALESCE(SUM(CASE WHEN r.direction = 'OUT' THEN r.amount ELSE 0 END), 0) AS CHAR) AS totalOut,
        -- حركةُ اليوم تستثني إيصالات **الرصيد الافتتاحيّ**: إدخال رصيد بطاقةٍ افتتاحيّ يُنشئ
        -- إيصالاً بتاريخ اليوم، فيَظهر في «وارد اليوم» بمقدار الرصيد كلّه ويُوهم بحركةٍ لم تقع.
        -- الإجماليّ (totalIn/totalOut) يبقى شاملاً له عمداً: هو رصيدٌ قائم فعلاً لا حركةَ يوم.
        CAST(COALESCE(SUM(CASE WHEN r.direction = 'IN' AND r.createdAt >= ${todayStart}
          AND NOT EXISTS (SELECT 1 FROM accountingEntries ae_open WHERE ae_open.receiptId = r.id AND ae_open.entryType = 'OPENING')
          THEN r.amount ELSE 0 END), 0) AS CHAR) AS todayIn,
        CAST(COALESCE(SUM(CASE WHEN r.direction = 'OUT' AND r.createdAt >= ${todayStart}
          AND NOT EXISTS (SELECT 1 FROM accountingEntries ae_open WHERE ae_open.receiptId = r.id AND ae_open.entryType = 'OPENING')
          THEN r.amount ELSE 0 END), 0) AS CHAR) AS todayOut,
        COUNT(*) AS cnt
      FROM receipts r
      WHERE ${accountWhere(kind)} ${branchClause(branchId)}
    `),
  );
  const r = rows[0] ?? {};
  const totalIn = money(r.totalIn ?? 0);
  const totalOut = money(r.totalOut ?? 0);

  // آخر لقطة مطابقة (للفرع المحدَّد فقط — عبر الفروع لا معنى للقطة واحدة).
  let lastReconciliation: CardSummary["lastReconciliation"] = null;
  if (branchId != null) {
    const recRows = rowsOf(
      await db.execute(sql`
        SELECT CAST(asOfDate AS CHAR) AS asOfDate,
               CAST(systemBalance AS CHAR) AS systemBalance,
               CAST(statementBalance AS CHAR) AS statementBalance,
               CAST(difference AS CHAR) AS difference,
               createdAt
        FROM cardReconciliations
        WHERE branchId = ${branchId} AND accountKind = ${kind}
        ORDER BY asOfDate DESC, id DESC
        LIMIT 1
      `),
    );
    if (recRows[0]) {
      const rr = recRows[0];
      lastReconciliation = {
        asOfDate: String(rr.asOfDate ?? "").slice(0, 10),
        systemBalance: toDbMoney(money(rr.systemBalance ?? 0)),
        statementBalance: toDbMoney(money(rr.statementBalance ?? 0)),
        difference: toDbMoney(money(rr.difference ?? 0)),
        createdAt: (rr.createdAt as Date | string | null) ?? null,
      };
    }
  }

  return {
    branchId,
    balance: toDbMoney(totalIn.minus(totalOut)),
    totalIn: toDbMoney(totalIn),
    totalOut: toDbMoney(totalOut),
    todayIn: toDbMoney(money(r.todayIn ?? 0)),
    todayOut: toDbMoney(money(r.todayOut ?? 0)),
    movementCount: Number(r.cnt ?? 0),
    lastReconciliation,
  };
}

// ───────────────────────────── الحركات ─────────────────────────────

export type CardMovementSource = "SALE" | "INVOICE_PAYMENT" | "VOUCHER" | "WORK_ORDER" | "DRAFT_DEPOSIT" | "OTHER";

export interface CardMovementRow {
  receiptId: number;
  branchId: number | null;
  branchName: string | null;
  createdAt: Date | string | null;
  direction: "IN" | "OUT";
  amount: string;
  /** الرصيد الجاري بعد هذه الحركة — للفرع المحدَّد فقط (null عند عرض كل الفروع). */
  runningBalance: string | null;
  paymentMethod: string;
  cardLastFour: string | null;
  referenceNumber: string | null;
  voucherNumber: string | null;
  invoiceId: number | null;
  source: CardMovementSource;
  partyType: string | null;
  partyName: string | null;
  description: string | null;
  createdByName: string | null;
  reversed: boolean;
}

export interface CardMovementsResult {
  rows: CardMovementRow[];
  count: number;
  totalIn: string;
  totalOut: string;
  net: string;
  hasMore: boolean;
  branchId: number | null;
}

const MOVEMENTS_MAX = 500;

export async function getCardMovements(
  input: {
    branchId?: number;
    from?: string;
    to?: string;
    direction?: "IN" | "OUT";
    /** بحث نصّي: الوصف/المرجع/رقم السند/اسم الطرف الحرّ/آخر ٤ أرقام (أعمدة receipts فقط — بلا join إضافي). */
    q?: string;
    /** نوع مصدر الحركة (VOUCHER/INVOICE_PAYMENT/WORK_ORDER/OTHER) — مشتقّ من voucherNumber/invoiceId/workOrderId. */
    sourceType?: Exclude<CardMovementSource, "SALE">;
    /** ش٥ — نوع الحساب المشتقّ (بطاقة افتراضاً / رصيد زين). */
    accountKind?: CardAccountKind;
    limit?: number;
    offset?: number;
  },
  scope: CardScope,
): Promise<CardMovementsResult> {
  const db = getDb();
  const kind: CardAccountKind = input.accountKind ?? "CARD";
  const branchId = resolveBranch(scope, input.branchId);
  const base: CardMovementsResult = { rows: [], count: 0, totalIn: "0.00", totalOut: "0.00", net: "0.00", hasMore: false, branchId };
  if (!db) return base;

  const limit = input.limit && input.limit > 0 && input.limit <= MOVEMENTS_MAX ? Math.floor(input.limit) : 100;
  const offset = input.offset && input.offset > 0 ? Math.floor(input.offset) : 0;
  const fromClause = input.from ? sql`AND r.createdAt >= ${input.from}` : sql``;
  // to شامل ليومه كاملاً (< بداية اليوم التالي).
  const toClause = input.to ? sql`AND r.createdAt < DATE_ADD(${input.to}, INTERVAL 1 DAY)` : sql``;
  const dirClause = input.direction ? sql`AND r.direction = ${input.direction}` : sql``;
  // مطابق لاشتقاق `source` في التطبيع أدناه (voucherNumber ⇒ VOUCHER، وإلا invoiceId ⇒ INVOICE_PAYMENT،
  // وإلا workOrderId ⇒ WORK_ORDER، وإلا عربون مسوّدة (orderPayments) ⇒ DRAFT_DEPOSIT، وإلا OTHER).
  const isDraftDep = sql`EXISTS (SELECT 1 FROM orderPayments op WHERE op.receiptId = r.id)`;
  const sourceClause =
    input.sourceType === "VOUCHER" ? sql`AND r.voucherNumber IS NOT NULL`
    : input.sourceType === "INVOICE_PAYMENT" ? sql`AND r.voucherNumber IS NULL AND r.invoiceId IS NOT NULL`
    : input.sourceType === "WORK_ORDER" ? sql`AND r.voucherNumber IS NULL AND r.invoiceId IS NULL AND r.workOrderId IS NOT NULL`
    : input.sourceType === "DRAFT_DEPOSIT" ? sql`AND r.voucherNumber IS NULL AND r.invoiceId IS NULL AND r.workOrderId IS NULL AND ${isDraftDep}`
    : input.sourceType === "OTHER" ? sql`AND r.voucherNumber IS NULL AND r.invoiceId IS NULL AND r.workOrderId IS NULL AND NOT ${isDraftDep}`
    : sql``;
  const qClause = input.q
    ? (() => {
        const pat = `%${escLike(input.q.trim())}%`;
        return sql`AND (
          r.description LIKE ${pat} ESCAPE '!'
          OR r.referenceNumber LIKE ${pat} ESCAPE '!'
          OR r.voucherNumber LIKE ${pat} ESCAPE '!'
          OR r.counterpartyName LIKE ${pat} ESCAPE '!'
          OR r.cardLastFour LIKE ${pat} ESCAPE '!'
        )`;
      })()
    : sql``;
  // نطاق الحساب **بلا** فلتر الاتجاه/البحث/النوع — عليه يُحسَب الرصيد الجاري كي يبقى صحيحاً (الرصيد
  // بعد كل حركة يشمل كل الحركات فعلياً بصرف النظر عمّا يُعرَض). فلاتر العرض تُطبَّق على الصفوف
  // المعروضة/الإجماليات فقط (streamFilter+ أدناه، والاستعلام الخارجي).
  const streamFilter = sql`${accountWhere(kind)} ${branchClause(branchId)} ${fromClause} ${toClause}`;
  // فلتر العرض (يشمل الاتجاه/البحث/النوع) — للإجماليات/العدّ والصفوف المعروضة.
  const filter = sql`${streamFilter} ${dirClause} ${qClause} ${sourceClause}`;

  // إجماليات النطاق (كل الصفوف المطابقة، لا الصفحة فقط).
  const totRows = rowsOf(
    await db.execute(sql`
      SELECT
        CAST(COALESCE(SUM(CASE WHEN r.direction = 'IN' THEN r.amount ELSE 0 END), 0) AS CHAR) AS totalIn,
        CAST(COALESCE(SUM(CASE WHEN r.direction = 'OUT' THEN r.amount ELSE 0 END), 0) AS CHAR) AS totalOut,
        COUNT(*) AS cnt
      FROM receipts r
      WHERE ${filter}
    `),
  );
  const t = totRows[0] ?? {};
  const totalIn = money(t.totalIn ?? 0);
  const totalOut = money(t.totalOut ?? 0);
  const count = Number(t.cnt ?? 0);

  // الرصيد الافتتاحيّ قبل النطاق (للفرع المحدَّد أو للشركة مجتمعة عند «كل الفروع») —
  // يجعل الرصيد الجاري صحيحاً وموحداً مع الرصيد المعروض أعلى الشاشة حتى مع فلتر التاريخ.
  let opening = money(0);
  if (input.from) {
    const opRows = rowsOf(
      await db.execute(sql`
        SELECT CAST(COALESCE(SUM(${SIGNED}), 0) AS CHAR) AS bal
        FROM receipts r
        WHERE ${accountWhere(kind)} ${branchClause(branchId)} AND r.createdAt < ${input.from}
      `),
    );
    opening = money(opRows[0]?.bal ?? 0);
  }

  // الرصيد الجاري عبر دالّة نافذة — يعمل للفرع المحدَّد وللمجموع الموحّد على مستوى الشركة (كل الفروع).
  const runningExpr = sql`CAST(SUM(${SIGNED}) OVER (ORDER BY r.createdAt, r.id ROWS UNBOUNDED PRECEDING) AS CHAR)`;

  // نفس فلاتر العرض (اتجاه/بحث/نوع) لكن بأسماء أعمدة الاستعلام الخارجي x (بعد الفرز على النافذة) —
  // تُطبَّق هنا لا على streamFilter الداخلي كي يبقى الرصيد الجاري صحيحاً (يُحسَب على النطاق كاملاً).
  const outerConds: SQL[] = [];
  if (input.direction) outerConds.push(sql`x.direction = ${input.direction}`);
  if (input.sourceType === "VOUCHER") outerConds.push(sql`x.voucherNumber IS NOT NULL`);
  else if (input.sourceType === "INVOICE_PAYMENT") outerConds.push(sql`x.voucherNumber IS NULL AND x.invoiceId IS NOT NULL`);
  else if (input.sourceType === "WORK_ORDER") outerConds.push(sql`x.voucherNumber IS NULL AND x.invoiceId IS NULL AND x.workOrderId IS NOT NULL`);
  else if (input.sourceType === "DRAFT_DEPOSIT") outerConds.push(sql`x.voucherNumber IS NULL AND x.invoiceId IS NULL AND x.workOrderId IS NULL AND x.isDraftDeposit = 1`);
  else if (input.sourceType === "OTHER") outerConds.push(sql`x.voucherNumber IS NULL AND x.invoiceId IS NULL AND x.workOrderId IS NULL AND x.isDraftDeposit = 0`);
  if (input.q) {
    const pat = `%${escLike(input.q.trim())}%`;
    outerConds.push(sql`(
      x.description LIKE ${pat} ESCAPE '!'
      OR x.referenceNumber LIKE ${pat} ESCAPE '!'
      OR x.voucherNumber LIKE ${pat} ESCAPE '!'
      OR x.counterpartyName LIKE ${pat} ESCAPE '!'
      OR x.cardLastFour LIKE ${pat} ESCAPE '!'
    )`);
  }
  const outerWhere = outerConds.length ? sql`WHERE ${sql.join(outerConds, sql` AND `)}` : sql``;

  const rows = rowsOf(
    await db.execute(sql`
      SELECT * FROM (
        SELECT
          r.id AS receiptId,
          r.branchId AS branchId,
          b.name AS branchName,
          r.createdAt AS createdAt,
          r.direction AS direction,
          CAST(r.amount AS CHAR) AS amount,
          ${runningExpr} AS runningBalance,
          r.paymentMethod AS paymentMethod,
          r.cardLastFour AS cardLastFour,
          r.referenceNumber AS referenceNumber,
          r.voucherNumber AS voucherNumber,
          r.invoiceId AS invoiceId,
          r.workOrderId AS workOrderId,
          CASE WHEN ${isDraftDep} THEN 1 ELSE 0 END AS isDraftDeposit,
          r.receiptStatus AS receiptStatus,
          r.voucherPartyType AS partyType,
          r.partyId AS partyId,
          cu.name AS customerName,
          su.name AS supplierName,
          r.counterpartyName AS counterpartyName,
          r.description AS description,
          u.name AS createdByName
        FROM receipts r
        LEFT JOIN branches b ON b.id = r.branchId
        LEFT JOIN customers cu ON cu.id = r.partyId AND r.voucherPartyType = 'CUSTOMER'
        LEFT JOIN suppliers su ON su.id = r.partyId AND r.voucherPartyType = 'SUPPLIER'
        LEFT JOIN users u ON u.id = r.createdBy
        WHERE ${streamFilter}
      ) x
      ${outerWhere}
      ORDER BY x.createdAt DESC, x.receiptId DESC
      LIMIT ${limit} OFFSET ${offset}
    `),
  );

  const mapped: CardMovementRow[] = rows.map((r) => {
    const dir: "IN" | "OUT" = r.direction === "OUT" ? "OUT" : "IN";
    const voucherNumber = (r.voucherNumber as string | null) ?? null;
    const invoiceId = r.invoiceId != null ? Number(r.invoiceId) : null;
    const workOrderId = r.workOrderId != null ? Number(r.workOrderId) : null;
    let source: CardMovementSource = "OTHER";
    if (voucherNumber != null) source = "VOUCHER";
    else if (invoiceId != null) source = "INVOICE_PAYMENT";
    else if (workOrderId != null) source = "WORK_ORDER";
    else if (Number(r.isDraftDeposit ?? 0) === 1) source = "DRAFT_DEPOSIT"; // ش٤: عربون طلب محفوظ (orderPayments)
    // ملاحظة: إيصال البيع النقديّ اللحظيّ يُكتب بـinvoiceId ⇒ يظهر INVOICE_PAYMENT؛ التمييز الدقيق
    // «بيع مقابل تسديد دفعة» غير جوهريّ للمطابقة (كلاهما دخل بطاقة على الفاتورة).
    const partyName =
      (r.customerName as string | null) ?? (r.supplierName as string | null) ?? (r.counterpartyName as string | null) ?? null;
    const running = r.runningBalance != null ? toDbMoney(opening.plus(money(r.runningBalance))) : null;
    return {
      receiptId: Number(r.receiptId),
      branchId: r.branchId != null ? Number(r.branchId) : null,
      branchName: (r.branchName as string | null) ?? null,
      createdAt: (r.createdAt as Date | string | null) ?? null,
      direction: dir,
      amount: toDbMoney(money(r.amount ?? 0)),
      runningBalance: running,
      paymentMethod: String(r.paymentMethod ?? "CARD"),
      cardLastFour: (r.cardLastFour as string | null) ?? null,
      referenceNumber: (r.referenceNumber as string | null) ?? null,
      voucherNumber,
      invoiceId,
      source,
      partyType: (r.partyType as string | null) ?? null,
      partyName,
      description: (r.description as string | null) ?? null,
      createdByName: (r.createdByName as string | null) ?? null,
      reversed: r.receiptStatus === "REVERSED",
    };
  });

  return {
    rows: mapped,
    count,
    totalIn: toDbMoney(totalIn),
    totalOut: toDbMoney(totalOut),
    net: toDbMoney(totalIn.minus(totalOut)),
    hasMore: offset + rows.length < count,
    branchId,
  };
}

// ───────────────────────── لقطات المطابقة ─────────────────────────

export interface CardReconciliationRow {
  id: number;
  branchId: number;
  branchName: string | null;
  asOfDate: string;
  systemBalance: string;
  statementBalance: string;
  difference: string;
  statementLabel: string | null;
  note: string | null;
  createdByName: string | null;
  createdAt: Date | string | null;
}

export async function listCardReconciliations(
  input: { branchId?: number; limit?: number; accountKind?: CardAccountKind },
  scope: CardScope,
): Promise<CardReconciliationRow[]> {
  const db = getDb();
  if (!db) return [];
  const kind: CardAccountKind = input.accountKind ?? "CARD";
  const branchId = resolveBranch(scope, input.branchId);
  const limit = input.limit && input.limit > 0 && input.limit <= 200 ? Math.floor(input.limit) : 50;
  const branchFilter = branchId != null
    ? sql`WHERE cr.accountKind = ${kind} AND cr.branchId = ${branchId}`
    : sql`WHERE cr.accountKind = ${kind}`;
  const rows = rowsOf(
    await db.execute(sql`
      SELECT
        cr.id AS id,
        cr.branchId AS branchId,
        b.name AS branchName,
        CAST(cr.asOfDate AS CHAR) AS asOfDate,
        CAST(cr.systemBalance AS CHAR) AS systemBalance,
        CAST(cr.statementBalance AS CHAR) AS statementBalance,
        CAST(cr.difference AS CHAR) AS difference,
        cr.statementLabel AS statementLabel,
        cr.note AS note,
        u.name AS createdByName,
        cr.createdAt AS createdAt
      FROM cardReconciliations cr
      LEFT JOIN branches b ON b.id = cr.branchId
      LEFT JOIN users u ON u.id = cr.createdBy
      ${branchFilter}
      ORDER BY cr.asOfDate DESC, cr.id DESC
      LIMIT ${limit}
    `),
  );
  return rows.map((r) => ({
    id: Number(r.id),
    branchId: Number(r.branchId),
    branchName: (r.branchName as string | null) ?? null,
    asOfDate: String(r.asOfDate ?? "").slice(0, 10),
    systemBalance: toDbMoney(money(r.systemBalance ?? 0)),
    statementBalance: toDbMoney(money(r.statementBalance ?? 0)),
    difference: toDbMoney(money(r.difference ?? 0)),
    statementLabel: (r.statementLabel as string | null) ?? null,
    note: (r.note as string | null) ?? null,
    createdByName: (r.createdByName as string | null) ?? null,
    createdAt: (r.createdAt as Date | string | null) ?? null,
  }));
}

export interface CreateReconciliationInput {
  branchId?: number;
  /** ش٥ — نوع الحساب المُطابَق (بطاقة افتراضاً / رصيد زين). */
  accountKind?: CardAccountKind;
  asOfDate: string; // YYYY-MM-DD
  statementBalance: string;
  statementLabel?: string;
  note?: string;
}

export interface CreateReconciliationResult {
  id: number;
  branchId: number;
  asOfDate: string;
  systemBalance: string;
  statementBalance: string;
  difference: string;
}

/**
 * يُنشئ لقطة مطابقة: يحسب رصيد النظام المتوقَّع (لكامل حركات البطاقة حتى نهاية asOfDate) ثم يقارنه
 * بكشف البنك المُدخَل يدوياً. سجلٌّ تدقيقيٌّ بحت — لا يمسّ أيّ رصيد. systemBalance يُحسَب خادمياً
 * (لا يُدخِله المستخدم) ⇒ الفرق ذو معنى: صفقات لم تُسوَّ بعد، رسوم بنكيّة، أو خطأ يستدعي المراجعة.
 */
export async function createCardReconciliation(
  input: CreateReconciliationInput,
  actor: { userId: number; role: string; branchId: number | null; isOwner?: boolean },
): Promise<CreateReconciliationResult> {
  const scope: CardScope = {
    role: actor.role,
    branchId: actor.branchId ?? null,
    isOwner: actor.isOwner === true,
  };
  const branchId = resolveBranch(scope, input.branchId);
  if (branchId == null) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "يجب تحديد الفرع لإنشاء مطابقة حساب البطاقة" });
  }
  const asOf = String(input.asOfDate).slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(asOf)) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "تاريخ المطابقة غير صالح (الصيغة YYYY-MM-DD)" });
  }
  const statementBalance = money(input.statementBalance);
  const kind: CardAccountKind = input.accountKind ?? "CARD";

  return withTx(async (tx) => {
    // رصيد النظام حتى نهاية يوم asOfDate (شامل) — نفس ثابت الرصيد.
    const rows = rowsOf(
      await tx.execute(sql`
        SELECT CAST(COALESCE(SUM(${SIGNED}), 0) AS CHAR) AS bal
        FROM receipts r
        WHERE ${accountWhere(kind)} AND r.branchId = ${branchId}
          AND r.createdAt < DATE_ADD(${asOf}, INTERVAL 1 DAY)
      `),
    );
    const systemBalance = money(rows[0]?.bal ?? 0);
    const difference = systemBalance.minus(statementBalance);

    const res = await tx.insert(cardReconciliations).values({
      branchId,
      accountKind: kind,
      asOfDate: asOf,
      systemBalance: toDbMoney(systemBalance),
      statementBalance: toDbMoney(statementBalance),
      difference: toDbMoney(difference),
      statementLabel: input.statementLabel?.trim() || null,
      note: input.note?.trim() || null,
      createdBy: actor.userId,
    });
    const id = extractInsertId(res);

    return {
      id,
      branchId,
      asOfDate: asOf,
      systemBalance: toDbMoney(systemBalance),
      statementBalance: toDbMoney(statementBalance),
      difference: toDbMoney(difference),
    };
  });
}

// ───────────────────── تصفية حساب البطاقة المصرفية (الماستر) إلى الخزينة ─────────────────────

export interface SettleCardBatchInput {
  branchId?: number;
  accountKind?: CardAccountKind;
  grossAmount: string;
  feeAmount?: string;
  referenceNote?: string;
  clientRequestId: string;
}

export interface SettleCardBatchResult {
  settlementReference: string;
  branchId: number;
  grossAmount: string;
  feeAmount: string;
  netTreasuryAmount: string;
  cardOutReceiptId: number;
  treasuryInReceiptId: number;
  feeReceiptId: number | null;
  cardBalanceAfter: string;
  treasuryBalanceAfter: string;
}

/**
 * تصفية حساب البطاقة المصرفية (الماستر) إلى خزينة الفرع مع دعم عمولة المصرف (MDR):
 *   - الصافي الواصل للخزينة = المبلغ الإجمالي المسحوب − عمولة المصرف (MDR).
 *   - القيد المزدوج الصافي المتوازن داخل معاملة واحدة:
 *       Dr TREASURY_CASH (net) + Dr OPERATING_EXPENSE (fee) / Cr CARD_BANK (gross)
 *     عبر وسيط تسوية صفري داخل المعاملة نفسها (OTHER_LIABILITY = 0.00) دون تغيير بصمة السياسة.
 */
export async function settleCardBatchToTreasury(
  input: SettleCardBatchInput,
  actor: { userId: number; role: string; branchId: number | null; isOwner?: boolean },
): Promise<SettleCardBatchResult> {
  const scope: CardScope = {
    role: actor.role,
    branchId: actor.branchId ?? null,
    isOwner: actor.isOwner === true,
  };
  const branchId = resolveBranch(scope, input.branchId);
  if (branchId == null) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "لم يُحدَّد فرع تصفية البطاقة المصرفية",
        why: "تصفية دفعة الماستر تُودع النقد في خزينة فرع بعينه ولا تُنفَّذ على عرض كل الفروع",
        doThis: "اختر الفرع المطلوب من منتقي الفروع أعلى الشاشة ثم اعتمد التصفية",
      }),
    });
  }

  const clientRequestId = input.clientRequestId?.trim() ?? "";
  if (!clientRequestId) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "معرّف طلب التصفية مفقود",
        why: "يلزم مفتاح عدم تكرار صالح لمنع إيداع دفعة البطاقة مرتين",
        doThis: "حدّث شاشة حساب البطاقة ليُولَّد معرّف طلب جديد ثم أعد المحاولة",
      }),
    });
  }

  const gross = money(input.grossAmount);
  const fee = money(input.feeAmount ?? "0");
  if (gross.lte(0)) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "مبلغ التصفية الإجمالي غير صالح",
        why: `المبلغ المُرسل (${toDbMoney(gross)} د.ع) يجب أن يكون أكبر من صفر`,
        doThis: "أدخل مبلغاً موجباً يمثل إجمالي الدفعة المسحوبة من البطاقة المصرفية",
      }),
    });
  }
  if (fee.isNegative()) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "عمولة المصرف (MDR) غير صالحة",
        why: `العمولة المُرسلة (${toDbMoney(fee)} د.ع) لا يجوز أن تكون سالبة`,
        doThis: "أدخل عمولة صفرية أو موجبة كما وردت في كشف المصرف",
      }),
    });
  }
  const net = gross.minus(fee);
  if (net.lte(0)) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "عمولة المصرف تتجاوز أو تساوي المبلغ الإجمالي",
        why: `الإجمالي ${toDbMoney(gross)} د.ع والعمولة ${toDbMoney(fee)} د.ع فلا يبقى صافي موجب للخزينة`,
        doThis: "تأكد من إدخال إجمالي السحب في حقل الإجمالي ومبلغ العمولة فقط في حقل MDR",
      }),
    });
  }
  const accountKind: CardAccountKind = input.accountKind ?? "CARD";
  const accountRole = accountKind === "TELECOM" ? "TELECOM_BALANCE" : "CARD_BANK";
  const accountLabelAr = accountKind === "TELECOM" ? "رصيد شركات الاتصال (زين كاش)" : "حساب البطاقة المصرفية (الماستر)";
  const refPrefix = accountKind === "TELECOM" ? "TBS" : "CBS";
  const normalizedNote = input.referenceNote?.trim() ?? "";
  const noteSuffix = normalizedNote ? ` — ${normalizedNote}` : "";
  const payloadHash = idempotencyHash({
    branchId,
    accountKind,
    grossAmount: toDbMoney(gross),
    feeAmount: toDbMoney(fee),
    referenceNote: normalizedNote,
  });

  return withTx(async (tx) => {
    const loadReplayIfRecorded = async (): Promise<SettleCardBatchResult | null> => {
      const existingTreasuryReceiptId = await checkIdempotency(
        tx,
        "cardAccount.settleBatch",
        clientRequestId,
        payloadHash,
        { requireStoredHash: true, forUpdate: true },
      );
      if (existingTreasuryReceiptId == null) return null;

      const existingRows = rowsOf(
        await tx.execute(sql`
          SELECT id, branchId, referenceNumber, CAST(amount AS CHAR) AS amount
          FROM receipts
          WHERE id = ${existingTreasuryReceiptId}
          LIMIT 1
        `),
      );
      const existing = existingRows[0];
      if (!existing) {
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: "سند تصفية البطاقة المرتبط بمفتاح عدم التكرار مفقود",
        });
      }
      const ref = String(existing.referenceNumber ?? "");
      const storedBranchId = Number(existing.branchId);
      const siblingRows = rowsOf(
        await tx.execute(sql`
          SELECT id, referenceNumber, CAST(amount AS CHAR) AS amount
          FROM receipts
          WHERE branchId = ${storedBranchId}
            AND paymentMethod = ${accountKind}
            AND direction = 'OUT'
            AND referenceNumber IN (${ref}, ${`${ref}-FEE`})
        `),
      );
      const cardOutRow = siblingRows.find((r) => String(r.referenceNumber) === ref);
      const feeRow = siblingRows.find((r) => String(r.referenceNumber) === `${ref}-FEE`);
      const storedNet = money(existing.amount ?? 0);
      const storedFee = feeRow ? money(feeRow.amount ?? 0) : money(0);
      const storedGross = storedNet.plus(storedFee);

      if (
        storedBranchId !== branchId ||
        !storedGross.eq(gross) ||
        !storedFee.eq(fee)
      ) {
        throw new TRPCError({
          code: "CONFLICT",
          message: appErrorMessage({
            what: "تعارض في معرّف طلب تصفية البطاقة المصرفية",
            why: `المعرّف المُرسل مستخدم مسبقاً لتصفية بفرع/مبلغ مختلف (الفرع #${storedBranchId}، الإجمالي ${toDbMoney(storedGross)}، العمولة ${toDbMoney(storedFee)})`,
            doThis: "حدّث الشاشة لتوليد معرّف طلب جديد قبل تنفيذ تصفية ببيانات مختلفة",
          }),
        });
      }

      const balRows = rowsOf(
        await tx.execute(sql`
          SELECT CAST(COALESCE(SUM(${SIGNED}), 0) AS CHAR) AS bal
          FROM receipts r
          WHERE ${accountWhere(accountKind)} AND r.branchId = ${storedBranchId}
        `),
      );
      const cardBalAfter = toDbMoney(money(balRows[0]?.bal ?? 0));
      const treasuryBalAfter = toDbMoney(await getTreasuryBalance(tx, storedBranchId));
      return {
        settlementReference: ref,
        branchId: storedBranchId,
        grossAmount: toDbMoney(storedGross),
        feeAmount: toDbMoney(storedFee),
        netTreasuryAmount: toDbMoney(storedNet),
        cardOutReceiptId: cardOutRow ? Number(cardOutRow.id) : 0,
        treasuryInReceiptId: existingTreasuryReceiptId,
        feeReceiptId: feeRow ? Number(feeRow.id) : null,
        cardBalanceAfter: cardBalAfter,
        treasuryBalanceAfter: treasuryBalAfter,
      };
    };

    const earlyReplay = await loadReplayIfRecorded();
    if (earlyReplay) return earlyReplay;

    await lockCashSourceForUpdate(tx, { branchId, cashBucket: "TREASURY" });
    await assertPeriodOpen(tx, new Date());

    return withTxNamedLock(
      tx,
      `card-account-settle:${branchId}:${accountKind}`,
      10,
      () => {
        throw new TRPCError({
          code: "CONFLICT",
          message: appErrorMessage({
            what: "عملية تصفية أخرى قيد التنفيذ على نفس الحساب",
            why: "يجري حالياً تنفيذ تصفية متزامنة على هذا الحساب للفرع نفسه",
            doThis: "انتظر لحظات ثم حدّث الرصيد وأعد المحاولة",
          }),
        });
      },
      async () => {
        const lockedReplay = await loadReplayIfRecorded();
        if (lockedReplay) return lockedReplay;

        // بدون FOR UPDATE على جدول receipts بالكامل: التسلسل مضمون بقفل الخزينة والقفل المسمّى للحساب
        const beforeRows = rowsOf(
          await tx.execute(sql`
            SELECT CAST(COALESCE(SUM(${SIGNED}), 0) AS CHAR) AS bal
            FROM receipts r
            WHERE ${accountWhere(accountKind)} AND r.branchId = ${branchId}
          `),
        );
        const cardBalanceBefore = money(beforeRows[0]?.bal ?? 0);
        if (cardBalanceBefore.lt(gross)) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: appErrorMessage({
              what: `رصيد ${accountLabelAr} غير كافٍ للتصفية`,
              why: `المطلوب تصفيته ${toDbMoney(gross)} د.ع بينما الرصيد المتاح حالياً للفرع هو ${toDbMoney(cardBalanceBefore)} د.ع`,
              doThis: "راجع حركات الحساب أو صفِّ الرصيد المتاح الفعلي فقط",
            }),
          });
        }

        const now = new Date();
        const voucherDate = toDateStr(now);
        const voucherDateObj = new Date(`${voucherDate}T00:00:00.000Z`);
        const ymd = voucherDate.replace(/-/g, "");
        const seq = await nextCounterValue(
          tx,
          `${accountKind === "TELECOM" ? "telecom" : "card"}_batch_settle_${branchId}_${ymd}`,
        );
        const settlementReference = `${refPrefix}-${branchId}-${ymd}-${String(seq).padStart(4, "0")}`;

        // ١) خروج الصافي من الحساب (CARD_BANK أو TELECOM_BALANCE) إلى وسيط التسوية اللحظي.
        assertNonPhysicalOutReceipt({
          classification: "NON_CASH_METHOD",
          paymentMethod: accountKind,
          cashBucket: null,
          operation: `تصفية ${accountLabelAr}`,
        });
        const cardOutVoucherNo = await nextVoucherNumber(tx, "PAYMENT", branchId);
        const cardOutRes = await tx.insert(receipts).values({
          branchId,
          shiftId: null,
          direction: "OUT",
          amount: toDbMoney(net),
          paymentMethod: accountKind,
          cashBucket: null,
          voucherNumber: cardOutVoucherNo,
          voucherDate: voucherDateObj,
          referenceNumber: settlementReference,
          status: "COMPLETED",
          approvalStatus: "APPROVED",
          approvedBy: actor.userId,
          approvedAt: now,
          partyType: "OTHER",
          description: `تصفية ${accountLabelAr} إلى الخزينة (${settlementReference})${noteSuffix}`,
          internalNote: `CARD_BATCH_SETTLE:${settlementReference}`,
          createdBy: actor.userId,
        });
        const cardOutReceiptId = extractInsertId(cardOutRes);
        await tx
          .update(receipts)
          .set({
            signatureHash: computeSignature({
              id: cardOutReceiptId,
              amount: toDbMoney(net),
              partyType: "OTHER",
              partyId: null,
              paymentMethod: accountKind,
              voucherDate,
              voucherNumber: cardOutVoucherNo,
              createdBy: actor.userId,
              approvedBy: actor.userId,
              branchId,
            }),
          })
          .where(eq(receipts.id, cardOutReceiptId));

        const cardOutComponents: PostingSourceComponents = {
          roleDebits: { OTHER_LIABILITY: toDbMoney(net) },
          roleCredits: { [accountRole]: toDbMoney(net) },
        };
        await postEntry(tx, {
          entryType: "PAYMENT_OUT",
          branchId,
          receiptId: cardOutReceiptId,
          amount: net,
          paymentMethod: accountKind,
          postingIntent: createPostingIntent(
            "PAYMENT_OUT_OTHER",
            "PAYMENT_OUT",
            [debitLine("OTHER_LIABILITY", net), creditLine(accountRole, net)],
            cardOutComponents,
          ),
          postingSourceComponents: cardOutComponents,
          dedupeKey: `CARD_BATCH_OUT:${settlementReference}`,
          createdBy: actor.userId,
          notes: `تصفية ${accountLabelAr} إلى خزينة الفرع${noteSuffix}`,
        });

        // ٢) دخول الصافي نقداً إلى خزينة الفرع (TREASURY_CASH) وإقفال وسيط التسوية صفرياً.
        const treasuryInVoucherNo = await nextVoucherNumber(tx, "RECEIPT", branchId);
        const treasuryInRes = await tx.insert(receipts).values({
          branchId,
          shiftId: null,
          direction: "IN",
          amount: toDbMoney(net),
          paymentMethod: "CASH",
          cashBucket: "TREASURY",
          voucherNumber: treasuryInVoucherNo,
          voucherDate: voucherDateObj,
          referenceNumber: settlementReference,
          status: "COMPLETED",
          approvalStatus: "APPROVED",
          approvedBy: actor.userId,
          approvedAt: now,
          partyType: "OTHER",
          description: `استلام نقد تصفية ${accountLabelAr} (${settlementReference})${noteSuffix}`,
          internalNote: `CARD_BATCH_SETTLE:${settlementReference}`,
          createdBy: actor.userId,
        });
        const treasuryInReceiptId = extractInsertId(treasuryInRes);
        await tx
          .update(receipts)
          .set({
            signatureHash: computeSignature({
              id: treasuryInReceiptId,
              amount: toDbMoney(net),
              partyType: "OTHER",
              partyId: null,
              paymentMethod: "CASH",
              voucherDate,
              voucherNumber: treasuryInVoucherNo,
              createdBy: actor.userId,
              approvedBy: actor.userId,
              branchId,
            }),
          })
          .where(eq(receipts.id, treasuryInReceiptId));

        const treasuryInComponents: PostingSourceComponents = {
          roleDebits: { TREASURY_CASH: toDbMoney(net) },
          roleCredits: { OTHER_LIABILITY: toDbMoney(net) },
        };
        await postEntry(tx, {
          entryType: "PAYMENT_IN",
          branchId,
          receiptId: treasuryInReceiptId,
          amount: net,
          paymentMethod: "CASH",
          postingIntent: createPostingIntent(
            "PAYMENT_IN_OTHER",
            "PAYMENT_IN",
            [debitLine("TREASURY_CASH", net), creditLine("OTHER_LIABILITY", net)],
            treasuryInComponents,
          ),
          postingSourceComponents: treasuryInComponents,
          dedupeKey: `CARD_BATCH_TREASURY_IN:${settlementReference}`,
          createdBy: actor.userId,
          notes: `إيداع صافي تصفية ${accountLabelAr} في الخزينة${noteSuffix}`,
        });

        // ٣) عمولة المصرف/المزوّد (MDR) عند وجودها: مصروف تشغيلي مقابل الحساب.
        let feeReceiptId: number | null = null;
        if (fee.gt(0)) {
          const feeVoucherNo = await nextVoucherNumber(tx, "PAYMENT", branchId);
          const feeRes = await tx.insert(receipts).values({
            branchId,
            shiftId: null,
            direction: "OUT",
            amount: toDbMoney(fee),
            paymentMethod: accountKind,
            cashBucket: null,
            voucherNumber: feeVoucherNo,
            voucherDate: voucherDateObj,
            referenceNumber: `${settlementReference}-FEE`,
            status: "COMPLETED",
            approvalStatus: "APPROVED",
            approvedBy: actor.userId,
            approvedAt: now,
            partyType: "OTHER",
            description: `عمولة تصفية (MDR) — ${accountLabelAr} (${settlementReference})${noteSuffix}`,
            internalNote: `CARD_BATCH_SETTLE:${settlementReference}`,
            createdBy: actor.userId,
          });
          feeReceiptId = extractInsertId(feeRes);
          await tx
            .update(receipts)
            .set({
              signatureHash: computeSignature({
                id: feeReceiptId,
                amount: toDbMoney(fee),
                partyType: "OTHER",
                partyId: null,
                paymentMethod: accountKind,
                voucherDate,
                voucherNumber: feeVoucherNo,
                createdBy: actor.userId,
                approvedBy: actor.userId,
                branchId,
              }),
            })
            .where(eq(receipts.id, feeReceiptId));

          const feeComponents: PostingSourceComponents = {
            roleDebits: { OPERATING_EXPENSE: toDbMoney(fee) },
            roleCredits: { [accountRole]: toDbMoney(fee) },
          };
          await postEntry(tx, {
            entryType: "PAYMENT_OUT",
            branchId,
            receiptId: feeReceiptId,
            amount: fee,
            cost: fee,
            profit: fee.negated(),
            paymentMethod: accountKind,
            postingIntent: createPostingIntent(
              "PAYMENT_OUT_EXPENSE",
              "PAYMENT_OUT",
              [debitLine("OPERATING_EXPENSE", fee), creditLine(accountRole, fee)],
              feeComponents,
            ),
            postingSourceComponents: feeComponents,
            dedupeKey: `CARD_BATCH_FEE:${settlementReference}`,
            createdBy: actor.userId,
            notes: `عمولة التصفية (MDR) للحركة ${settlementReference}${noteSuffix}`,
          });
        }

        await recordIdempotencyKey(
          tx,
          "cardAccount.settleBatch",
          clientRequestId,
          treasuryInReceiptId,
          payloadHash,
        );

        const afterRows = rowsOf(
          await tx.execute(sql`
            SELECT CAST(COALESCE(SUM(${SIGNED}), 0) AS CHAR) AS bal
            FROM receipts r
            WHERE ${accountWhere(accountKind)} AND r.branchId = ${branchId}
          `),
        );
        const cardBalanceAfter = toDbMoney(money(afterRows[0]?.bal ?? 0));
        const treasuryBalanceAfter = toDbMoney(await getTreasuryBalance(tx, branchId));

        return {
          settlementReference,
          branchId,
          grossAmount: toDbMoney(gross),
          feeAmount: toDbMoney(fee),
          netTreasuryAmount: toDbMoney(net),
          cardOutReceiptId,
          treasuryInReceiptId,
          feeReceiptId,
          cardBalanceAfter,
          treasuryBalanceAfter,
        };
      },
    );
  });
}

// ───────────────────── عكس تصفية دفعة البطاقة المصرفية (CBS-*) ─────────────────────

export interface ReverseCardBatchInput {
  settlementReference: string;
  reason: string;
  clientRequestId: string;
}

export interface ReverseCardBatchResult {
  settlementReference: string;
  reversalReference: string;
  branchId: number;
  grossAmount: string;
  feeAmount: string;
  netTreasuryAmount: string;
  treasuryOutReceiptId: number;
  cardInReceiptId: number;
  feeReversalReceiptId: number | null;
  cardBalanceAfter: string;
  treasuryBalanceAfter: string;
}

export async function reverseCardBatchSettlement(
  input: ReverseCardBatchInput,
  actor: CardScope & { userId: number },
): Promise<ReverseCardBatchResult> {
  const settlementReference = input.settlementReference.trim();
  const reason = input.reason.trim();
  const clientRequestId = input.clientRequestId.trim();

  if (
    !/^(CBS|TBS)-\d+-\d{8}-\d+$/.test(settlementReference) ||
    settlementReference.startsWith("CBS-REV-") ||
    settlementReference.startsWith("TBS-REV-")
  ) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "مرجع التصفية غير صالح للعكس",
        why: `المرجع المُرسل (${settlementReference || "فارغ"}) لا يطابق صيغة تصفية دفعة بطاقة أو زين كاش (CBS-* أو TBS-*)`,
        doThis: "اختر حركة تصفية أصلية صالحة من جدول الحركات ثم أعد المحاولة",
      }),
    });
  }
  const accountKind: CardAccountKind = settlementReference.startsWith("TBS-")
    ? "TELECOM"
    : "CARD";
  const accountRole = accountKind === "TELECOM" ? "TELECOM_BALANCE" : "CARD_BANK";
  if (reason.length < 5) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "سبب عكس تصفية البطاقة قصير جداً",
        why: "عكس تصفية دفعة بطاقة مصرفية يتطلب سبباً تدقيقياً واضحاً (5 أحرف على الأقل)",
        doThis: "اكتب سبب الخطأ أو مبرّر العكس ثم أعد التنفيذ",
      }),
    });
  }
  if (!clientRequestId) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "معرّف عدم التكرار مفقود",
        why: "عكس التصفية يتطلب مفتاحاً فريداً لمنع سحب المبلغ من الخزينة مرتين",
        doThis: "أغلق نافذة العكس وأعد فتحها لتوليد مفتاح جديد",
      }),
    });
  }

  const reversalReference = `CBS-REV-${settlementReference}`;
  const payloadHash = idempotencyHash({
    settlementReference,
    reason,
  });

  return withTx(async (tx) => {
    const loadReplay = async (): Promise<ReverseCardBatchResult | null> => {
      const existingTreasuryOutId = await checkIdempotency(
        tx,
        "cardAccount.reverseBatchSettlement",
        clientRequestId,
        payloadHash,
        { requireStoredHash: true, forUpdate: true },
      );
      if (existingTreasuryOutId == null) return null;
      const revRows = rowsOf(
        await tx.execute(sql`
          SELECT id, branchId, paymentMethod, direction, referenceNumber, CAST(amount AS CHAR) AS amount
          FROM receipts
          WHERE referenceNumber IN (${reversalReference}, ${`${reversalReference}-FEE`})
        `),
      );
      const treasuryOutRow = revRows.find(
        (r) => Number(r.id) === existingTreasuryOutId,
      );
      const cardInRow = revRows.find(
        (r) =>
          String(r.paymentMethod) === accountKind &&
          String(r.direction) === "IN" &&
          String(r.referenceNumber) === reversalReference,
      );
      const feeRevRow = revRows.find(
        (r) =>
          String(r.paymentMethod) === accountKind &&
          String(r.direction) === "IN" &&
          String(r.referenceNumber) === `${reversalReference}-FEE`,
      );
      if (!treasuryOutRow || !cardInRow) {
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: appErrorMessage({
            what: "تعذّر استرجاع نتيجة عكس التصفية السابقة",
            why: "إيصالات عكس التصفية المرتبطة بمفتاح عدم التكرار غير مكتملة",
            doThis: "راجع حركات البطاقة والخزينة مع المحاسب قبل إعادة المحاولة",
          }),
        });
      }
      const storedBranchId = Number(treasuryOutRow.branchId);
      const storedNet = money(treasuryOutRow.amount ?? 0);
      const storedFee = feeRevRow ? money(feeRevRow.amount ?? 0) : money(0);
      const storedGross = storedNet.plus(storedFee);
      const balRows = rowsOf(
        await tx.execute(sql`
          SELECT CAST(COALESCE(SUM(${SIGNED}), 0) AS CHAR) AS bal
          FROM receipts r
          WHERE ${accountWhere(accountKind)} AND r.branchId = ${storedBranchId}
        `),
      );
      return {
        settlementReference,
        reversalReference,
        branchId: storedBranchId,
        grossAmount: toDbMoney(storedGross),
        feeAmount: toDbMoney(storedFee),
        netTreasuryAmount: toDbMoney(storedNet),
        treasuryOutReceiptId: existingTreasuryOutId,
        cardInReceiptId: Number(cardInRow.id),
        feeReversalReceiptId: feeRevRow ? Number(feeRevRow.id) : null,
        cardBalanceAfter: toDbMoney(money(balRows[0]?.bal ?? 0)),
        treasuryBalanceAfter: toDbMoney(
          await getTreasuryBalance(tx, storedBranchId),
        ),
      };
    };

    const earlyReplay = await loadReplay();
    if (earlyReplay) return earlyReplay;

    // قراءة أولية لتحديد الفرع قبل قفل الخزينة (source -> receipts منعاً لأي تعاكس أقفال).
    const origPreviewRows = rowsOf(
      await tx.execute(sql`
        SELECT id, branchId
        FROM receipts
        WHERE referenceNumber = ${settlementReference}
          AND paymentMethod = 'CASH'
          AND cashBucket = 'TREASURY'
          AND direction = 'IN'
        LIMIT 1
      `),
    );
    if (!origPreviewRows[0]) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: `تصفية البطاقة ${settlementReference} غير موجودة`,
          why: "لم يُعثر على إيصال إيداع الخزينة المرتبط بمرجع التصفية المطلوب",
          doThis: "حدّث جدول حركات البطاقة وتحقق من المرجع الصحيح",
        }),
      });
    }
    const branchId = Number(origPreviewRows[0].branchId);
    resolveBranch(actor, branchId);

    await lockCashSourceForUpdate(tx, { branchId, cashBucket: "TREASURY" });
    await assertPeriodOpen(tx, new Date());

    const lockedReplay = await loadReplay();
    if (lockedReplay) return lockedReplay;

    const origRows = rowsOf(
      await tx.execute(sql`
        SELECT id, branchId, paymentMethod, cashBucket, direction, receiptStatus, receiptApprovalStatus, referenceNumber, createdBy, CAST(amount AS CHAR) AS amount
        FROM receipts
        WHERE branchId = ${branchId}
          AND referenceNumber IN (${settlementReference}, ${`${settlementReference}-FEE`})
        FOR UPDATE
      `),
    );
    const cardOutOrig = origRows.find(
      (r) =>
        String(r.paymentMethod) === accountKind &&
        String(r.direction) === "OUT" &&
        String(r.referenceNumber) === settlementReference,
    );
    const treasuryInOrig = origRows.find(
      (r) =>
        String(r.paymentMethod) === "CASH" &&
        String(r.cashBucket) === "TREASURY" &&
        String(r.direction) === "IN" &&
        String(r.referenceNumber) === settlementReference,
    );
    const feeOrig = origRows.find(
      (r) =>
        String(r.paymentMethod) === accountKind &&
        String(r.direction) === "OUT" &&
        String(r.referenceNumber) === `${settlementReference}-FEE`,
    );

    if (!cardOutOrig || !treasuryInOrig) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: `بيانات تصفية ${settlementReference} غير مكتملة`,
          why: "تعذّر مطابقة طرفي التصفية (خروج الحساب وإيداع الخزينة) بشكل سليم",
          doThis: "راجع حركات التصفية مع المحاسب ولا تنفّذ عكساً آلياً على مرجع ناقص",
        }),
      });
    }
    const resolvedActor = await resolveApprovalActor(tx, {
      userId: actor.userId,
      role: actor.role,
      branchId: actor.branchId ?? 0,
      isOwner: actor.isOwner === true,
    });
    if (
      !resolvedActor.isOwner &&
      treasuryInOrig.createdBy != null &&
      Number(treasuryInOrig.createdBy) === actor.userId
    ) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: appErrorMessage({
          what: "لا يجوز عكس تصفية نفّذتها بنفسك",
          why: "فصل المهام يمنع منشئ تصفية البطاقة/المحفظة من عكسها وعكس مصروف عمولتها بنفسه (المالك مستثنى)",
          doThis: "اطلب من المالك أو مدير/محاسب آخر مراجعة وعكس التصفية",
        }),
      });
    }
    if (
      String(cardOutOrig.receiptStatus) === "REVERSED" ||
      String(treasuryInOrig.receiptStatus) === "REVERSED"
    ) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: `تصفية البطاقة ${settlementReference} معكوسة مسبقاً`,
          why: "أُشِّر على إيصالات هذه التصفية كمعكوسة ولا يجوز عكسها مرة ثانية",
          doThis: "حدّث الشاشة لمراجعة سجل العكس والأرصدة الحالية",
        }),
      });
    }
    const existingRevRows = rowsOf(
      await tx.execute(sql`
        SELECT id
        FROM receipts
        WHERE referenceNumber = ${reversalReference}
        LIMIT 1
      `),
    );
    if (existingRevRows.length > 0) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: `تم عكس تصفية البطاقة ${settlementReference} مسبقاً`,
          why: `يوجد بالفعل سند عكس مسجّل بالمرجع ${reversalReference}`,
          doThis: "حدّث جدول حركات البطاقة ولا تكرّر العكس",
        }),
      });
    }

    const net = money(treasuryInOrig.amount ?? 0);
    const cardNet = money(cardOutOrig.amount ?? 0);
    if (net.lte(0) || !net.eq(cardNet)) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "عدم تطابق مبلغي التصفية الأصلية",
          why: `مبلغ خروج البطاقة (${toDbMoney(cardNet)}) لا يطابق مبلغ إيداع الخزينة (${toDbMoney(net)})`,
          doThis: "راجع القيود الأصلية مع المحاسب قبل أي تسوية",
        }),
      });
    }
    const fee = feeOrig ? money(feeOrig.amount ?? 0) : money(0);
    const gross = net.plus(fee);

    assertTreasuryOutException("CARD_BATCH_SETTLEMENT_REVERSAL");
    await assertCashOutAvailable(tx, {
      branchId,
      cashBucket: "TREASURY",
      amount: net,
      operation: "عكس تصفية حساب البطاقة المصرفية (الماستر)",
    });

    // ١) سحب الصافي من خزينة الفرع (عكس الإيداع النقدي للتصفية).
    const now = new Date();
    const voucherDate = toDateStr(now);
    const voucherDateObj = new Date(`${voucherDate}T00:00:00.000Z`);
    const treasuryOutVoucherNo = await nextVoucherNumber(tx, "PAYMENT", branchId);
    const treasuryOutRes = await tx.insert(receipts).values({
      branchId,
      shiftId: null,
      direction: "OUT",
      amount: toDbMoney(net),
      paymentMethod: "CASH",
      cashBucket: "TREASURY",
      voucherNumber: treasuryOutVoucherNo,
      voucherDate: voucherDateObj,
      referenceNumber: reversalReference,
      status: "COMPLETED",
      approvalStatus: "APPROVED",
      approvedBy: actor.userId,
      approvedAt: now,
      partyType: "OTHER",
      description: `عكس تصفية حساب (${settlementReference}) — ${reason}`.slice(
        0,
        255,
      ),
      internalNote: `CARD_BATCH_REVERSAL:${settlementReference}`,
      createdBy: actor.userId,
    });
    const treasuryOutReceiptId = extractInsertId(treasuryOutRes);
    await tx
      .update(receipts)
      .set({
        signatureHash: computeSignature({
          id: treasuryOutReceiptId,
          amount: toDbMoney(net),
          partyType: "OTHER",
          partyId: null,
          paymentMethod: "CASH",
          voucherDate,
          voucherNumber: treasuryOutVoucherNo,
          createdBy: actor.userId,
          approvedBy: actor.userId,
          branchId,
        }),
      })
      .where(eq(receipts.id, treasuryOutReceiptId));

    const treasuryOutComponents: PostingSourceComponents = {
      roleDebits: { OTHER_LIABILITY: toDbMoney(net) },
      roleCredits: { TREASURY_CASH: toDbMoney(net) },
    };
    await postEntry(tx, {
      entryType: "PAYMENT_OUT",
      branchId,
      receiptId: treasuryOutReceiptId,
      amount: net,
      paymentMethod: "CASH",
      postingIntent: createPostingIntent(
        "PAYMENT_OUT_OTHER",
        "PAYMENT_OUT",
        [debitLine("OTHER_LIABILITY", net), creditLine("TREASURY_CASH", net)],
        treasuryOutComponents,
      ),
      postingSourceComponents: treasuryOutComponents,
      dedupeKey: `CARD_BATCH_REV_TREASURY_OUT:${settlementReference}`,
      createdBy: actor.userId,
      notes: `عكس إيداع صافي التصفية ${settlementReference}: ${reason}`,
    });

    // ٢) إعادة الصافي إلى الحساب (CARD_BANK أو TELECOM_BALANCE) وإقفال وسيط التسوية صفرياً.
    const cardInVoucherNo = await nextVoucherNumber(tx, "RECEIPT", branchId);
    const cardInRes = await tx.insert(receipts).values({
      branchId,
      shiftId: null,
      direction: "IN",
      amount: toDbMoney(net),
      paymentMethod: accountKind,
      cashBucket: null,
      voucherNumber: cardInVoucherNo,
      voucherDate: voucherDateObj,
      referenceNumber: reversalReference,
      status: "COMPLETED",
      approvalStatus: "APPROVED",
      approvedBy: actor.userId,
      approvedAt: now,
      partyType: "OTHER",
      description: `استرداد صافي عكس التصفية (${settlementReference}) — ${reason}`.slice(
        0,
        255,
      ),
      internalNote: `CARD_BATCH_REVERSAL:${settlementReference}`,
      createdBy: actor.userId,
    });
    const cardInReceiptId = extractInsertId(cardInRes);
    await tx
      .update(receipts)
      .set({
        signatureHash: computeSignature({
          id: cardInReceiptId,
          amount: toDbMoney(net),
          partyType: "OTHER",
          partyId: null,
          paymentMethod: accountKind,
          voucherDate,
          voucherNumber: cardInVoucherNo,
          createdBy: actor.userId,
          approvedBy: actor.userId,
          branchId,
        }),
      })
      .where(eq(receipts.id, cardInReceiptId));

    const cardInComponents: PostingSourceComponents = {
      roleDebits: { [accountRole]: toDbMoney(net) },
      roleCredits: { OTHER_LIABILITY: toDbMoney(net) },
    };
    await postEntry(tx, {
      entryType: "PAYMENT_IN",
      branchId,
      receiptId: cardInReceiptId,
      amount: net,
      paymentMethod: accountKind,
      postingIntent: createPostingIntent(
        "PAYMENT_IN_OTHER",
        "PAYMENT_IN",
        [debitLine(accountRole, net), creditLine("OTHER_LIABILITY", net)],
        cardInComponents,
      ),
      postingSourceComponents: cardInComponents,
      dedupeKey: `CARD_BATCH_REV_CARD_IN:${settlementReference}`,
      createdBy: actor.userId,
      notes: `عكس سحب التصفية ${settlementReference}: ${reason}`,
    });

    // ٣) عكس عمولة المصرف/المزوّد (MDR) عند وجودها.
    let feeReversalReceiptId: number | null = null;
    if (fee.gt(0)) {
      const feeRevVoucherNo = await nextVoucherNumber(tx, "RECEIPT", branchId);
      const feeRevRes = await tx.insert(receipts).values({
        branchId,
        shiftId: null,
        direction: "IN",
        amount: toDbMoney(fee),
        paymentMethod: accountKind,
        cashBucket: null,
        voucherNumber: feeRevVoucherNo,
        voucherDate: voucherDateObj,
        referenceNumber: `${reversalReference}-FEE`,
        status: "COMPLETED",
        approvalStatus: "APPROVED",
        approvedBy: actor.userId,
        approvedAt: now,
        partyType: "OTHER",
        description: `عكس عمولة (MDR) — التصفية (${settlementReference}) — ${reason}`.slice(
          0,
          255,
        ),
        internalNote: `CARD_BATCH_REVERSAL:${settlementReference}`,
        createdBy: actor.userId,
      });
      feeReversalReceiptId = extractInsertId(feeRevRes);
      await tx
        .update(receipts)
        .set({
          signatureHash: computeSignature({
            id: feeReversalReceiptId,
            amount: toDbMoney(fee),
            partyType: "OTHER",
            partyId: null,
            paymentMethod: accountKind,
            voucherDate,
            voucherNumber: feeRevVoucherNo,
            createdBy: actor.userId,
            approvedBy: actor.userId,
            branchId,
          }),
        })
        .where(eq(receipts.id, feeReversalReceiptId));

      const feeRevComponents: PostingSourceComponents = {
        roleDebits: { [accountRole]: toDbMoney(fee) },
        roleCredits: { OPERATING_EXPENSE: toDbMoney(fee) },
      };
      await postEntry(tx, {
        entryType: "PAYMENT_IN",
        branchId,
        receiptId: feeReversalReceiptId,
        amount: fee,
        cost: fee.negated(),
        profit: fee,
        paymentMethod: accountKind,
        postingIntent: createPostingIntent(
          "PAYMENT_IN_OTHER",
          "PAYMENT_IN",
          [debitLine(accountRole, fee), creditLine("OPERATING_EXPENSE", fee)],
          feeRevComponents,
        ),
        postingSourceComponents: feeRevComponents,
        dedupeKey: `CARD_BATCH_REV_FEE_IN:${settlementReference}`,
        createdBy: actor.userId,
        notes: `عكس عمولة (MDR) للتصفية ${settlementReference}: ${reason}`,
      });
    }

    // وسم إيصالات التصفية الأصلية كـ REVERSED (مع بقائها في الحساب لتتصافى مع الإيصالات التعويضية).
    const origReceiptIds = [
      Number(cardOutOrig.id),
      Number(treasuryInOrig.id),
      ...(feeOrig ? [Number(feeOrig.id)] : []),
    ];
    await tx
      .update(receipts)
      .set({ status: "REVERSED" })
      .where(inArray(receipts.id, origReceiptIds));

    await recordIdempotencyKey(
      tx,
      "cardAccount.reverseBatchSettlement",
      clientRequestId,
      treasuryOutReceiptId,
      payloadHash,
    );

    const afterRows = rowsOf(
      await tx.execute(sql`
        SELECT CAST(COALESCE(SUM(${SIGNED}), 0) AS CHAR) AS bal
        FROM receipts r
        WHERE ${accountWhere(accountKind)} AND r.branchId = ${branchId}
      `),
    );

    return {
      settlementReference,
      reversalReference,
      branchId,
      grossAmount: toDbMoney(gross),
      feeAmount: toDbMoney(fee),
      netTreasuryAmount: toDbMoney(net),
      treasuryOutReceiptId,
      cardInReceiptId,
      feeReversalReceiptId,
      cardBalanceAfter: toDbMoney(money(afterRows[0]?.bal ?? 0)),
      treasuryBalanceAfter: toDbMoney(await getTreasuryBalance(tx, branchId)),
    };
  });
}

/** حذف/إبطال لقطة مطابقة بطاقة أو زين كاش أُدخلت برصيد كشف خاطئ (لا تمس القيود ولا الإيصالات). */
export async function deleteCardReconciliation(
  input: { id: number; reason: string },
  actor: CardScope & { userId: number },
): Promise<{ id: number; branchId: number; asOfDate: string }> {
  const reason = input.reason.trim();
  if (reason.length < 5) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "سبب حذف لقطة المطابقة قصير جداً",
        why: "يجب تدوين سبب تدقيقي لا يقل عن 5 أحرف قبل حذف لقطة مطابقة",
        doThis: "أدخل سبب الخطأ في اللقطة ثم أعد المحاولة",
      }),
    });
  }
  return withTx(async (tx) => {
    const [row] = await tx
      .select()
      .from(cardReconciliations)
      .where(eq(cardReconciliations.id, input.id))
      .for("update")
      .limit(1);
    if (!row) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "لقطة المطابقة غير موجودة",
          why: `لم يُعثر على سجل مطابقة بالمعرّف #${input.id}`,
          doThis: "حدّث سجل المطابقات ثم أعد المحاولة",
        }),
      });
    }
    const branchId = Number(row.branchId);
    resolveBranch(actor, branchId);
    const resolvedActor = await resolveApprovalActor(tx, {
      userId: actor.userId,
      role: actor.role,
      branchId: actor.branchId ?? 0,
      isOwner: actor.isOwner === true,
    });
    if (
      !resolvedActor.isOwner &&
      actor.role !== "admin" &&
      row.createdBy != null &&
      Number(row.createdBy) !== actor.userId
    ) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: appErrorMessage({
          what: "لا تملك صلاحية حذف لقطة مطابقة أنشأها مستخدم آخر",
          why: "حذف لقطات الآخرين محصور بالمالك أو مدير النظام",
          doThis: "اطلب من المالك أو منشئ اللقطة حذفها ثم أعد الإدخال الصحيح",
        }),
      });
    }
    await tx.delete(cardReconciliations).where(eq(cardReconciliations.id, input.id));
    return {
      id: input.id,
      branchId,
      asOfDate: String(row.asOfDate ?? "").slice(0, 10),
    };
  });
}
