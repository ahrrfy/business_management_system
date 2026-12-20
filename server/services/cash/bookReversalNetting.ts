import { sql, type SQL } from "drizzle-orm";
import { receipts } from "../../../drizzle/schema";
import { money } from "../money";

const SALE_CORRECTION_REVERSAL_PREFIX = "SALE_CORRECTION_REVERSAL:";
const SALE_CORRECTION_REVERSAL_RE = /^SALE_CORRECTION_REVERSAL:\d+:(\d+)$/;
const CORR_REV_REF_RE = /^CORR-REV-(\d+)$/i;

export function isSaleCorrectionBookReversalNote(
  internalNote: string | null | undefined,
): boolean {
  return (
    typeof internalNote === "string" &&
    internalNote.startsWith(SALE_CORRECTION_REVERSAL_PREFIX)
  );
}

export function parseSaleCorrectionReversedReceiptId(row: {
  internalNote?: string | null;
  referenceNumber?: string | null;
}): number | null {
  const note = typeof row.internalNote === "string" ? row.internalNote.trim() : "";
  const noteMatch = SALE_CORRECTION_REVERSAL_RE.exec(note);
  if (!noteMatch) return null;
  const origId = Number(noteMatch[1]);
  if (!Number.isSafeInteger(origId) || origId <= 0) return null;
  if (row.referenceNumber != null && String(row.referenceNumber).trim() !== "") {
    const refMatch = CORR_REV_REF_RE.exec(String(row.referenceNumber).trim());
    if (!refMatch || Number(refMatch[1]) !== origId) return null;
  }
  return origId;
}

export interface NettableShiftReceiptRow {
  id: number | string;
  direction: "IN" | "OUT" | string;
  amount: string | number;
  shiftId?: number | string | null;
  cashBucket?: string | null;
  paymentMethod?: string | null;
  status?: string | null;
  referenceNumber?: string | null;
  internalNote?: string | null;
}

/**
 * يصافر أزواج العكس الدفتري الصرف لتصحيح الفاتورة (`IN` بحالة `REVERSED` + `OUT` التعويضي
 * `CORR-REV-<id>` / `SALE_CORRECTION_REVERSAL:<inv>:<id>`) متى وقعا في نفس الوردية ونفس الدلو
 * ونفس طريقة الدفع وبنفس المبلغ تماماً (1-لـ-1).
 *
 * الرياضيّات الحاكمة:
 *   • قبل المصافرة: الدرج يرى (+X ملغى) + (-X عكس تعويضي) + (+R المستلَم الصافي بعد الخصم/التعديل).
 *   • بعد المصافرة: يُحذف الزوج الدفتري (+X و -X) معاً، فيبقى (+R) وحده بلا تضخيم وهمي لـ`cashOut`
 *     ولا `cashRefunds` ولا `operatingOut`، بينما يبقى صافي الدرج `expectedCash` مطابقاً 100% فلساً بفلس.
 */
export function filterNettedSameBucketCorrectionReceipts<
  T extends NettableShiftReceiptRow,
>(rows: readonly T[]): T[] {
  if (rows.length < 2) return [...rows];

  const inReversedById = new Map<number, T>();
  for (const row of rows) {
    if (row.direction !== "IN") continue;
    if (row.status != null && row.status !== "REVERSED") continue;
    const id = Number(row.id);
    if (Number.isSafeInteger(id) && id > 0) {
      inReversedById.set(id, row);
    }
  }
  if (inReversedById.size === 0) return [...rows];

  const candidatesByOrigId = new Map<number, T[]>();
  for (const row of rows) {
    if (row.direction !== "OUT") continue;
    if (
      row.status != null &&
      row.status !== "COMPLETED" &&
      row.status !== "REVERSED"
    ) {
      continue;
    }
    const origId = parseSaleCorrectionReversedReceiptId(row);
    if (origId == null) continue;
    const list = candidatesByOrigId.get(origId) ?? [];
    list.push(row);
    candidatesByOrigId.set(origId, list);
  }
  if (candidatesByOrigId.size === 0) return [...rows];

  const excludedIds = new Set<number>();
  for (const [origId, candidates] of Array.from(candidatesByOrigId.entries())) {
    if (candidates.length !== 1) continue;
    const rev = candidates[0]!;
    const orig = inReversedById.get(origId);
    if (!orig) continue;
    const sameShift = Number(orig.shiftId ?? 0) === Number(rev.shiftId ?? 0);
    const sameBucket = (orig.cashBucket ?? null) === (rev.cashBucket ?? null);
    const sameMethod =
      (orig.paymentMethod ?? "CASH") === (rev.paymentMethod ?? "CASH");
    if (!sameShift || !sameBucket || !sameMethod) continue;
    if (!money(orig.amount).eq(money(rev.amount))) continue;
    excludedIds.add(origId);
    excludedIds.add(Number(rev.id));
  }

  if (excludedIds.size === 0) return [...rows];
  return rows.filter((row) => !excludedIds.has(Number(row.id)));
}

export type NettingDateAxis = "NONE" | "CASH_EVENT_DAY" | "CREATED_AT_DAY";

function buildNotNettedPairSql(
  outerRef: {
    id: SQL;
    branchId: SQL;
    shiftId: SQL;
    cashBucket: SQL;
    paymentMethod: SQL;
    direction: SQL;
    amount: SQL;
    status: SQL;
    referenceNumber: SQL;
    internalNote: SQL;
    cashEventAt: SQL;
    createdAt: SQL;
    createdBy: SQL;
  },
  dateAxis: NettingDateAxis,
): SQL {
  const sameDateOrig =
    dateAxis === "CASH_EVENT_DAY"
      ? sql`AND DATE(corr_orig.cashEventAt) = DATE(${outerRef.cashEventAt})`
      : dateAxis === "CREATED_AT_DAY"
        ? sql`AND DATE(corr_orig.createdAt) = DATE(${outerRef.createdAt}) AND (corr_orig.cashBucket IS NOT NULL OR corr_orig.createdBy <=> ${outerRef.createdBy})`
        : sql``;
  const sameDateRev =
    dateAxis === "CASH_EVENT_DAY"
      ? sql`AND DATE(corr_rev.cashEventAt) = DATE(${outerRef.cashEventAt})`
      : dateAxis === "CREATED_AT_DAY"
        ? sql`AND DATE(corr_rev.createdAt) = DATE(${outerRef.createdAt}) AND (corr_rev.cashBucket IS NOT NULL OR corr_rev.createdBy <=> ${outerRef.createdBy})`
        : sql``;

  return sql`NOT (
    (
      ${outerRef.direction} = 'OUT'
      AND ${outerRef.referenceNumber} LIKE 'CORR-REV-%'
      AND ${outerRef.internalNote} LIKE 'SALE_CORRECTION_REVERSAL:%'
      AND EXISTS (
        SELECT 1
        FROM receipts corr_orig
        WHERE corr_orig.id = CAST(SUBSTRING(${outerRef.referenceNumber}, 10) AS UNSIGNED)
          AND ${outerRef.internalNote} LIKE CONCAT('SALE_CORRECTION_REVERSAL:%:', corr_orig.id)
          AND corr_orig.direction = 'IN'
          AND corr_orig.receiptStatus = 'REVERSED'
          AND corr_orig.receiptApprovalStatus = 'APPROVED'
          AND corr_orig.branchId <=> ${outerRef.branchId}
          AND corr_orig.shiftId <=> ${outerRef.shiftId}
          AND corr_orig.cashBucket <=> ${outerRef.cashBucket}
          AND corr_orig.paymentMethod = ${outerRef.paymentMethod}
          AND corr_orig.amount = ${outerRef.amount}
          ${sameDateOrig}
      )
      AND (
        SELECT COUNT(*)
        FROM receipts corr_cnt
        WHERE corr_cnt.paymentMethod = ${outerRef.paymentMethod}
          AND corr_cnt.referenceNumber = ${outerRef.referenceNumber}
          AND corr_cnt.direction = 'OUT'
          AND corr_cnt.receiptStatus IN ('COMPLETED', 'REVERSED')
          AND corr_cnt.receiptApprovalStatus = 'APPROVED'
      ) = 1
    )
    OR (
      ${outerRef.direction} = 'IN'
      AND ${outerRef.status} = 'REVERSED'
      AND EXISTS (
        SELECT 1
        FROM receipts corr_rev
        WHERE corr_rev.paymentMethod = ${outerRef.paymentMethod}
          AND corr_rev.referenceNumber = CONCAT('CORR-REV-', ${outerRef.id})
          AND corr_rev.internalNote LIKE CONCAT('SALE_CORRECTION_REVERSAL:%:', ${outerRef.id})
          AND corr_rev.direction = 'OUT'
          AND corr_rev.receiptStatus IN ('COMPLETED', 'REVERSED')
          AND corr_rev.receiptApprovalStatus = 'APPROVED'
          AND corr_rev.branchId <=> ${outerRef.branchId}
          AND corr_rev.shiftId <=> ${outerRef.shiftId}
          AND corr_rev.cashBucket <=> ${outerRef.cashBucket}
          AND corr_rev.amount = ${outerRef.amount}
          ${sameDateRev}
      )
      AND (
        SELECT COUNT(*)
        FROM receipts corr_cnt
        WHERE corr_cnt.paymentMethod = ${outerRef.paymentMethod}
          AND corr_cnt.referenceNumber = CONCAT('CORR-REV-', ${outerRef.id})
          AND corr_cnt.direction = 'OUT'
          AND corr_cnt.receiptStatus IN ('COMPLETED', 'REVERSED')
          AND corr_cnt.receiptApprovalStatus = 'APPROVED'
      ) = 1
    )
  )`;
}

/** للاستعلامات الخام التي تستخدم اسماً مستعاراً لجدول `receipts` (مثل `r`). */
export function notNettedSaleCorrectionReversalRawSql(
  alias = "r",
  dateAxis: NettingDateAxis = "NONE",
): SQL {
  const a = sql.raw(alias);
  return buildNotNettedPairSql(
    {
      id: sql`${a}.id`,
      branchId: sql`${a}.branchId`,
      shiftId: sql`${a}.shiftId`,
      cashBucket: sql`${a}.cashBucket`,
      paymentMethod: sql`${a}.paymentMethod`,
      direction: sql`${a}.direction`,
      amount: sql`${a}.amount`,
      status: sql`${a}.receiptStatus`,
      referenceNumber: sql`${a}.referenceNumber`,
      internalNote: sql`${a}.internalNote`,
      cashEventAt: sql`${a}.cashEventAt`,
      createdAt: sql`${a}.createdAt`,
      createdBy: sql`${a}.createdBy`,
    },
    dateAxis,
  );
}

/** لاستعلامات Drizzle التي تشير إلى جدول `receipts` مباشرةً. */
export function notNettedSaleCorrectionReversalDrizzleSql(
  dateAxis: NettingDateAxis = "NONE",
): SQL {
  return buildNotNettedPairSql(
    {
      id: sql`${receipts.id}`,
      branchId: sql`${receipts.branchId}`,
      shiftId: sql`${receipts.shiftId}`,
      cashBucket: sql`${receipts.cashBucket}`,
      paymentMethod: sql`${receipts.paymentMethod}`,
      direction: sql`${receipts.direction}`,
      amount: sql`${receipts.amount}`,
      status: sql`${receipts.status}`,
      referenceNumber: sql`${receipts.referenceNumber}`,
      internalNote: sql`${receipts.internalNote}`,
      cashEventAt: sql`${receipts.cashEventAt}`,
      createdAt: sql`${receipts.createdAt}`,
      createdBy: sql`${receipts.createdBy}`,
    },
    dateAxis,
  );
}
