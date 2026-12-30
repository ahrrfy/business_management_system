import { sql, type SQL } from "drizzle-orm";
import { receipts } from "../../../drizzle/schema";
import { money } from "../money";

const SALE_CORRECTION_REVERSAL_PREFIX = "SALE_CORRECTION_REVERSAL:";
const SALE_CORRECTION_REVERSAL_RE = /^SALE_CORRECTION_REVERSAL:\d+:(\d+)$/;
const EXPENSE_CANCEL_REVERSAL_RE = /^EXPENSE_CANCEL_REVERSAL:\d+:(\d+)$/;
const CASH_DROP_CANCEL_REVERSAL_RE = /^CASH_DROP_CANCEL_REVERSAL:\d+:(\d+)$/;
const REMIT_REVERSAL_RE = /^(?:REMIT_REVERSAL|STMT_PROOF_REVERSAL):\d+:(\d+)$/;
const REV_DESC_ORIG_ID_RE = /\(#(\d+)\)/;
const CORR_REV_REF_RE = /^CORR-REV-(\d+)$/i;
const CANCEL_VCH_REF_RE = /^CANCEL-VCH-(\d+)$/i;
const CANCEL_EXP_REF_RE = /^CANCEL-EXP-(\d+)$/i;
const CD_CANCEL_REF_RE = /^CD-CANCEL-(\d+)$/i;
const CD_DROP_REF_IN_DESC_RE = /\b(CD-[A-Za-z0-9-]+)\b/;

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
  description?: string | null;
  expenseId?: number | string | null;
}

function sameBucketAndAmount(
  a: NettableShiftReceiptRow,
  b: NettableShiftReceiptRow,
): boolean {
  const sameShift = Number(a.shiftId ?? 0) === Number(b.shiftId ?? 0);
  const sameBucket = (a.cashBucket ?? null) === (b.cashBucket ?? null);
  const sameMethod = (a.paymentMethod ?? "CASH") === (b.paymentMethod ?? "CASH");
  return sameShift && sameBucket && sameMethod && money(a.amount).eq(money(b.amount));
}

function parseCompensatingTarget(
  row: NettableShiftReceiptRow,
  outByExpenseId: Map<number, NettableShiftReceiptRow[]>,
  outByDropRef: Map<string, NettableShiftReceiptRow[]>,
): { origId: number; requireReversedStatus: boolean; expectedOrigDirection: "IN" | "OUT" } | null {
  const ref = typeof row.referenceNumber === "string" ? row.referenceNumber.trim() : "";
  const note = typeof row.internalNote === "string" ? row.internalNote.trim() : "";

  // 1) CORR-REV-<origReceiptId> (تصحيح فاتورة: الأصل IN/REVERSED والبديل OUT)
  if (row.direction === "OUT") {
    const corrOrig = parseSaleCorrectionReversedReceiptId(row);
    if (corrOrig != null) {
      return { origId: corrOrig, requireReversedStatus: true, expectedOrigDirection: "IN" };
    }
  }

  // 2) CANCEL-VCH-<origReceiptId> (إلغاء سند: الأصل IN أو OUT بحالة REVERSED والعكس بالاتجاه المقابل)
  const vchMatch = CANCEL_VCH_REF_RE.exec(ref);
  if (vchMatch && (row.direction === "IN" || row.direction === "OUT")) {
    const origId = Number(vchMatch[1]);
    if (Number.isSafeInteger(origId) && origId > 0) {
      return {
        origId,
        requireReversedStatus: true,
        expectedOrigDirection: row.direction === "IN" ? "OUT" : "IN",
      };
    }
  }

  // 3) CANCEL-EXP-<expenseId> (إلغاء مصروف: الأصل OUT/REVERSED والعكس IN)
  const expRefMatch = CANCEL_EXP_REF_RE.exec(ref);
  if (expRefMatch && row.direction === "IN") {
    const expNoteMatch = EXPENSE_CANCEL_REVERSAL_RE.exec(note);
    if (expNoteMatch) {
      const origId = Number(expNoteMatch[1]);
      if (Number.isSafeInteger(origId) && origId > 0) {
        return { origId, requireReversedStatus: true, expectedOrigDirection: "OUT" };
      }
    }
    const expId = Number(expRefMatch[1]);
    const expOrigCandidates = outByExpenseId.get(expId) ?? [];
    if (expOrigCandidates.length === 1) {
      return {
        origId: Number(expOrigCandidates[0]!.id),
        requireReversedStatus: true,
        expectedOrigDirection: "OUT",
      };
    }
  }

  // 4) CD-CANCEL-<treasuryInId> (إلغاء سحب نقدي معلّق: الأصل على الدرج OUT/COMPLETED والعكس IN)
  const cdRefMatch = CD_CANCEL_REF_RE.exec(ref);
  if (cdRefMatch && row.direction === "IN") {
    const cdNoteMatch = CASH_DROP_CANCEL_REVERSAL_RE.exec(note);
    if (cdNoteMatch) {
      const origId = Number(cdNoteMatch[1]);
      if (Number.isSafeInteger(origId) && origId > 0) {
        return { origId, requireReversedStatus: false, expectedOrigDirection: "OUT" };
      }
    }
    const desc = typeof row.description === "string" ? row.description : "";
    const dropRefMatch = CD_DROP_REF_IN_DESC_RE.exec(desc);
    if (dropRefMatch) {
      const dropOutCandidates = outByDropRef.get(dropRefMatch[1]!) ?? [];
      if (dropOutCandidates.length === 1) {
        return {
          origId: Number(dropOutCandidates[0]!.id),
          requireReversedStatus: false,
          expectedOrigDirection: "OUT",
        };
      }
    }
  }

  // 5) REV-<remittanceNumber> (عكس إيصال توريد مندوب: الأصل IN أو OUT بحالة REVERSED والعكس بالاتجاه المقابل)
  if (ref.startsWith("REV-") && (row.direction === "IN" || row.direction === "OUT")) {
    const remitNoteMatch = REMIT_REVERSAL_RE.exec(note);
    if (remitNoteMatch) {
      const origId = Number(remitNoteMatch[1]);
      if (Number.isSafeInteger(origId) && origId > 0) {
        return {
          origId,
          requireReversedStatus: true,
          expectedOrigDirection: row.direction === "IN" ? "OUT" : "IN",
        };
      }
    }
    const desc = typeof row.description === "string" ? row.description : "";
    const descIdMatch = REV_DESC_ORIG_ID_RE.exec(desc);
    if (descIdMatch) {
      const origId = Number(descIdMatch[1]);
      if (Number.isSafeInteger(origId) && origId > 0) {
        return {
          origId,
          requireReversedStatus: true,
          expectedOrigDirection: row.direction === "IN" ? "OUT" : "IN",
        };
      }
    }
  }

  return null;
}

/**
 * يصافر أزواج العكس الدفتري غير المادي (1-لـ-1) الواقعة في نفس الوردية ونفس الدلو ونفس طريقة الدفع
 * وبنفس المبلغ تماماً عبر العائلات الأربع:
 *   1. `CORR-REV-<origId>` (`SALE_CORRECTION_REVERSAL`)
 *   2. `CANCEL-VCH-<origId>` (إلغاء السندات في نفس الوردية والدلو)
 *   3. `CANCEL-EXP-<expenseId>` (`EXPENSE_CANCEL_REVERSAL`)
 *   4. `CD-CANCEL-<treasuryInId>` (`CASH_DROP_CANCEL_REVERSAL` لإلغاء السحب المعلّق على نفس الوردية)
 *
 * الرياضيّات الحاكمة: حذف الزوج المتعاكس (+X و -X) يحفظ صافي `expectedCash` فلساً بفلس مع منع
 * تضخم إجماليات المقبوضات والمدفوعات بحركات ورقية لم تدخل ولم تخرج مادياً من الدرج أو الخزينة.
 */
export function filterNettedSameBucketCorrectionReceipts<
  T extends NettableShiftReceiptRow,
>(rows: readonly T[]): T[] {
  if (rows.length < 2) return [...rows];

  const byId = new Map<number, T>();
  const outByExpenseId = new Map<number, T[]>();
  const outByDropRef = new Map<string, T[]>();

  for (const row of rows) {
    const id = Number(row.id);
    if (Number.isSafeInteger(id) && id > 0) {
      byId.set(id, row);
    }
    if (row.direction === "OUT") {
      if (row.expenseId != null) {
        const expId = Number(row.expenseId);
        if (Number.isSafeInteger(expId) && expId > 0) {
          const list = outByExpenseId.get(expId) ?? [];
          list.push(row);
          outByExpenseId.set(expId, list);
        }
      }
      const ref = typeof row.referenceNumber === "string" ? row.referenceNumber.trim() : "";
      if (ref.startsWith("CD-") && !ref.startsWith("CD-CANCEL-")) {
        const list = outByDropRef.get(ref) ?? [];
        list.push(row);
        outByDropRef.set(ref, list);
      }
    }
  }

  const candidatesByOrigId = new Map<
    number,
    Array<{ rev: T; requireReversedStatus: boolean; expectedOrigDirection: "IN" | "OUT" }>
  >();

  for (const row of rows) {
    if (
      row.status != null &&
      row.status !== "COMPLETED" &&
      row.status !== "REVERSED"
    ) {
      continue;
    }
    const target = parseCompensatingTarget(row, outByExpenseId, outByDropRef);
    if (!target) continue;
    const list = candidatesByOrigId.get(target.origId) ?? [];
    list.push({
      rev: row,
      requireReversedStatus: target.requireReversedStatus,
      expectedOrigDirection: target.expectedOrigDirection,
    });
    candidatesByOrigId.set(target.origId, list);
  }

  if (candidatesByOrigId.size === 0) return [...rows];

  const excludedIds = new Set<number>();
  for (const [origId, candidates] of Array.from(candidatesByOrigId.entries())) {
    if (candidates.length !== 1) continue;
    const { rev, requireReversedStatus, expectedOrigDirection } = candidates[0]!;
    const revId = Number(rev.id);
    if (!Number.isSafeInteger(revId) || revId <= 0 || revId === origId) continue;
    if (excludedIds.has(origId) || excludedIds.has(revId)) continue;
    const orig = byId.get(origId);
    if (!orig || orig.direction !== expectedOrigDirection) continue;
    if (requireReversedStatus && orig.status != null && orig.status !== "REVERSED") {
      continue;
    }
    if (!requireReversedStatus && orig.status != null && orig.status !== "COMPLETED" && orig.status !== "REVERSED") {
      continue;
    }
    if (!sameBucketAndAmount(orig, rev)) continue;
    excludedIds.add(origId);
    excludedIds.add(revId);
  }

  if (excludedIds.size === 0) return [...rows];
  return rows.filter((row) => !excludedIds.has(Number(row.id)));
}

export type NettingDateAxis = "NONE" | "CASH_EVENT_DAY" | "CREATED_AT_DAY";

function buildSameDateSql(
  peerAlias: string,
  outerRef: {
    cashEventAt: SQL;
    createdAt: SQL;
    createdBy: SQL;
  },
  dateAxis: NettingDateAxis,
): SQL {
  const peer = sql.raw(peerAlias);
  if (dateAxis === "CASH_EVENT_DAY") {
    return sql`AND DATE(${peer}.cashEventAt) = DATE(${outerRef.cashEventAt})`;
  }
  if (dateAxis === "CREATED_AT_DAY") {
    return sql`AND DATE(${peer}.createdAt) = DATE(${outerRef.createdAt}) AND (${peer}.cashBucket IS NOT NULL OR ${peer}.createdBy <=> ${outerRef.createdBy})`;
  }
  return sql``;
}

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
    description: SQL;
    cashEventAt: SQL;
    createdAt: SQL;
    createdBy: SQL;
  },
  dateAxis: NettingDateAxis,
): SQL {
  const sameDateOrig = buildSameDateSql("corr_orig", outerRef, dateAxis);
  const sameDateRev = buildSameDateSql("corr_rev", outerRef, dateAxis);
  const sameDateVchOrig = buildSameDateSql("vch_orig", outerRef, dateAxis);
  const sameDateVchRev = buildSameDateSql("vch_rev", outerRef, dateAxis);
  const sameDateExpOrig = buildSameDateSql("exp_orig", outerRef, dateAxis);
  const sameDateExpRev = buildSameDateSql("exp_rev", outerRef, dateAxis);
  const sameDateCdOrig = buildSameDateSql("cd_orig", outerRef, dateAxis);
  const sameDateCdRev = buildSameDateSql("cd_rev", outerRef, dateAxis);
  const sameDateRemitOrig = buildSameDateSql("remit_orig", outerRef, dateAxis);
  const sameDateRemitRev = buildSameDateSql("remit_rev", outerRef, dateAxis);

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
    OR (
      ${outerRef.shiftId} IS NOT NULL
      AND ${outerRef.referenceNumber} LIKE 'CANCEL-VCH-%'
      AND EXISTS (
        SELECT 1
        FROM receipts vch_orig
        WHERE vch_orig.id = CAST(SUBSTRING(${outerRef.referenceNumber}, 12) AS UNSIGNED)
          AND vch_orig.direction != ${outerRef.direction}
          AND vch_orig.receiptStatus = 'REVERSED'
          AND vch_orig.receiptApprovalStatus = 'APPROVED'
          AND vch_orig.branchId <=> ${outerRef.branchId}
          AND vch_orig.shiftId <=> ${outerRef.shiftId}
          AND vch_orig.cashBucket <=> ${outerRef.cashBucket}
          AND vch_orig.paymentMethod = ${outerRef.paymentMethod}
          AND vch_orig.amount = ${outerRef.amount}
          ${sameDateVchOrig}
      )
      AND (
        SELECT COUNT(*)
        FROM receipts vch_cnt
        WHERE vch_cnt.referenceNumber = ${outerRef.referenceNumber}
          AND vch_cnt.receiptStatus IN ('COMPLETED', 'REVERSED')
          AND vch_cnt.receiptApprovalStatus = 'APPROVED'
      ) = 1
    )
    OR (
      ${outerRef.shiftId} IS NOT NULL
      AND ${outerRef.status} = 'REVERSED'
      AND EXISTS (
        SELECT 1
        FROM receipts vch_rev
        WHERE vch_rev.referenceNumber = CONCAT('CANCEL-VCH-', ${outerRef.id})
          AND vch_rev.direction != ${outerRef.direction}
          AND vch_rev.receiptStatus IN ('COMPLETED', 'REVERSED')
          AND vch_rev.receiptApprovalStatus = 'APPROVED'
          AND vch_rev.branchId <=> ${outerRef.branchId}
          AND vch_rev.shiftId <=> ${outerRef.shiftId}
          AND vch_rev.cashBucket <=> ${outerRef.cashBucket}
          AND vch_rev.paymentMethod = ${outerRef.paymentMethod}
          AND vch_rev.amount = ${outerRef.amount}
          ${sameDateVchRev}
      )
      AND (
        SELECT COUNT(*)
        FROM receipts vch_cnt
        WHERE vch_cnt.referenceNumber = CONCAT('CANCEL-VCH-', ${outerRef.id})
          AND vch_cnt.receiptStatus IN ('COMPLETED', 'REVERSED')
          AND vch_cnt.receiptApprovalStatus = 'APPROVED'
      ) = 1
    )
    OR (
      ${outerRef.direction} = 'IN'
      AND ${outerRef.referenceNumber} LIKE 'CANCEL-EXP-%'
      AND EXISTS (
        SELECT 1
        FROM expenses exp_row
        INNER JOIN receipts exp_orig ON exp_orig.id = exp_row.receiptId
        WHERE exp_row.id = CAST(SUBSTRING(${outerRef.referenceNumber}, 12) AS UNSIGNED)
          AND exp_row.expenseStatus = 'CANCELLED'
          AND exp_orig.direction = 'OUT'
          AND exp_orig.receiptStatus = 'REVERSED'
          AND exp_orig.receiptApprovalStatus = 'APPROVED'
          AND exp_orig.branchId <=> ${outerRef.branchId}
          AND exp_orig.shiftId <=> ${outerRef.shiftId}
          AND exp_orig.cashBucket <=> ${outerRef.cashBucket}
          AND exp_orig.paymentMethod = ${outerRef.paymentMethod}
          AND exp_orig.amount = ${outerRef.amount}
          ${sameDateExpOrig}
      )
      AND (
        SELECT COUNT(*)
        FROM receipts exp_cnt
        WHERE exp_cnt.referenceNumber = ${outerRef.referenceNumber}
          AND exp_cnt.direction = 'IN'
          AND exp_cnt.receiptStatus IN ('COMPLETED', 'REVERSED')
          AND exp_cnt.receiptApprovalStatus = 'APPROVED'
      ) = 1
    )
    OR (
      ${outerRef.direction} = 'OUT'
      AND ${outerRef.status} = 'REVERSED'
      AND EXISTS (
        SELECT 1
        FROM expenses exp_row
        INNER JOIN receipts exp_rev ON exp_rev.referenceNumber = CONCAT('CANCEL-EXP-', exp_row.id)
        WHERE exp_row.receiptId = ${outerRef.id}
          AND exp_row.expenseStatus = 'CANCELLED'
          AND exp_rev.direction = 'IN'
          AND exp_rev.receiptStatus IN ('COMPLETED', 'REVERSED')
          AND exp_rev.receiptApprovalStatus = 'APPROVED'
          AND exp_rev.branchId <=> ${outerRef.branchId}
          AND exp_rev.shiftId <=> ${outerRef.shiftId}
          AND exp_rev.cashBucket <=> ${outerRef.cashBucket}
          AND exp_rev.paymentMethod = ${outerRef.paymentMethod}
          AND exp_rev.amount = ${outerRef.amount}
          ${sameDateExpRev}
      )
    )
    OR (
      ${outerRef.direction} = 'IN'
      AND ${outerRef.referenceNumber} LIKE 'CD-CANCEL-%'
      AND EXISTS (
        SELECT 1
        FROM receipts cd_in
        INNER JOIN receipts cd_orig
          ON cd_orig.branchId = cd_in.branchId
          AND cd_orig.referenceNumber = cd_in.referenceNumber
          AND cd_orig.direction = 'OUT'
          AND cd_orig.cashBucket = 'DRAWER'
        WHERE cd_in.id = CAST(SUBSTRING(${outerRef.referenceNumber}, 11) AS UNSIGNED)
          AND cd_in.direction = 'IN'
          AND cd_in.cashBucket = 'TREASURY'
          AND cd_in.receiptStatus = 'REVERSED'
          AND cd_orig.receiptStatus IN ('COMPLETED', 'REVERSED')
          AND cd_orig.receiptApprovalStatus = 'APPROVED'
          AND cd_orig.branchId <=> ${outerRef.branchId}
          AND cd_orig.shiftId <=> ${outerRef.shiftId}
          AND cd_orig.cashBucket <=> ${outerRef.cashBucket}
          AND cd_orig.paymentMethod = ${outerRef.paymentMethod}
          AND cd_orig.amount = ${outerRef.amount}
          ${sameDateCdOrig}
      )
    )
    OR (
      ${outerRef.direction} = 'OUT'
      AND ${outerRef.cashBucket} = 'DRAWER'
      AND ${outerRef.referenceNumber} LIKE 'CD-%'
      AND ${outerRef.referenceNumber} NOT LIKE 'CD-CANCEL-%'
      AND EXISTS (
        SELECT 1
        FROM receipts cd_in
        INNER JOIN receipts cd_rev
          ON cd_rev.branchId = cd_in.branchId
          AND cd_rev.referenceNumber = CONCAT('CD-CANCEL-', cd_in.id)
          AND cd_rev.direction = 'IN'
        WHERE cd_in.branchId = ${outerRef.branchId}
          AND cd_in.referenceNumber = ${outerRef.referenceNumber}
          AND cd_in.direction = 'IN'
          AND cd_in.cashBucket = 'TREASURY'
          AND cd_in.receiptStatus = 'REVERSED'
          AND cd_rev.receiptStatus IN ('COMPLETED', 'REVERSED')
          AND cd_rev.receiptApprovalStatus = 'APPROVED'
          AND cd_rev.shiftId <=> ${outerRef.shiftId}
          AND cd_rev.cashBucket <=> ${outerRef.cashBucket}
          AND cd_rev.paymentMethod = ${outerRef.paymentMethod}
          AND cd_rev.amount = ${outerRef.amount}
          ${sameDateCdRev}
      )
    )
    OR (
      ${outerRef.referenceNumber} LIKE 'REV-%'
      AND (
        (
          (${outerRef.internalNote} LIKE 'REMIT_REVERSAL:%' OR ${outerRef.internalNote} LIKE 'STMT_PROOF_REVERSAL:%')
          AND EXISTS (
            SELECT 1
            FROM receipts remit_orig
            WHERE remit_orig.id = CAST(SUBSTRING_INDEX(${outerRef.internalNote}, ':', -1) AS UNSIGNED)
              AND (
                ${outerRef.internalNote} LIKE CONCAT('REMIT_REVERSAL:%:', remit_orig.id)
                OR ${outerRef.internalNote} LIKE CONCAT('STMT_PROOF_REVERSAL:%:', remit_orig.id)
              )
              AND remit_orig.direction != ${outerRef.direction}
              AND remit_orig.receiptStatus = 'REVERSED'
              AND remit_orig.receiptApprovalStatus = 'APPROVED'
              AND remit_orig.branchId <=> ${outerRef.branchId}
              AND remit_orig.shiftId <=> ${outerRef.shiftId}
              AND remit_orig.cashBucket <=> ${outerRef.cashBucket}
              AND remit_orig.paymentMethod = ${outerRef.paymentMethod}
              AND remit_orig.amount = ${outerRef.amount}
              ${sameDateRemitOrig}
          )
          AND (
            SELECT COUNT(*)
            FROM receipts remit_cnt
            WHERE remit_cnt.referenceNumber LIKE 'REV-%'
              AND remit_cnt.receiptStatus IN ('COMPLETED', 'REVERSED')
              AND remit_cnt.receiptApprovalStatus = 'APPROVED'
              AND (
                remit_cnt.internalNote LIKE CONCAT('REMIT_REVERSAL:%:', CAST(SUBSTRING_INDEX(${outerRef.internalNote}, ':', -1) AS UNSIGNED))
                OR remit_cnt.internalNote LIKE CONCAT('STMT_PROOF_REVERSAL:%:', CAST(SUBSTRING_INDEX(${outerRef.internalNote}, ':', -1) AS UNSIGNED))
                OR (
                  (remit_cnt.internalNote IS NULL OR (remit_cnt.internalNote NOT LIKE 'REMIT_REVERSAL:%' AND remit_cnt.internalNote NOT LIKE 'STMT_PROOF_REVERSAL:%'))
                  AND LOCATE('(#', remit_cnt.description) > 0
                  AND LOCATE(')', remit_cnt.description, LOCATE('(#', remit_cnt.description) + 2) > 0
                  AND SUBSTRING_INDEX(SUBSTRING(remit_cnt.description, LOCATE('(#', remit_cnt.description) + 2), ')', 1) REGEXP '^[1-9][0-9]*$'
                  AND CAST(SUBSTRING_INDEX(SUBSTRING(remit_cnt.description, LOCATE('(#', remit_cnt.description) + 2), ')', 1) AS UNSIGNED) = CAST(SUBSTRING_INDEX(${outerRef.internalNote}, ':', -1) AS UNSIGNED)
                )
              )
          ) = 1
        )
        OR (
          (${outerRef.internalNote} IS NULL OR (${outerRef.internalNote} NOT LIKE 'REMIT_REVERSAL:%' AND ${outerRef.internalNote} NOT LIKE 'STMT_PROOF_REVERSAL:%'))
          AND LOCATE('(#', ${outerRef.description}) > 0
          AND LOCATE(')', ${outerRef.description}, LOCATE('(#', ${outerRef.description}) + 2) > 0
          AND SUBSTRING_INDEX(SUBSTRING(${outerRef.description}, LOCATE('(#', ${outerRef.description}) + 2), ')', 1) REGEXP '^[1-9][0-9]*$'
          AND EXISTS (
            SELECT 1
            FROM receipts remit_orig
            WHERE remit_orig.id = CAST(SUBSTRING_INDEX(SUBSTRING(${outerRef.description}, LOCATE('(#', ${outerRef.description}) + 2), ')', 1) AS UNSIGNED)
              AND remit_orig.direction != ${outerRef.direction}
              AND remit_orig.receiptStatus = 'REVERSED'
              AND remit_orig.receiptApprovalStatus = 'APPROVED'
              AND remit_orig.branchId <=> ${outerRef.branchId}
              AND remit_orig.shiftId <=> ${outerRef.shiftId}
              AND remit_orig.cashBucket <=> ${outerRef.cashBucket}
              AND remit_orig.paymentMethod = ${outerRef.paymentMethod}
              AND remit_orig.amount = ${outerRef.amount}
              ${sameDateRemitOrig}
          )
          AND (
            SELECT COUNT(*)
            FROM receipts remit_cnt
            WHERE remit_cnt.referenceNumber LIKE 'REV-%'
              AND remit_cnt.receiptStatus IN ('COMPLETED', 'REVERSED')
              AND remit_cnt.receiptApprovalStatus = 'APPROVED'
              AND (
                remit_cnt.internalNote LIKE CONCAT('REMIT_REVERSAL:%:', CAST(SUBSTRING_INDEX(SUBSTRING(${outerRef.description}, LOCATE('(#', ${outerRef.description}) + 2), ')', 1) AS UNSIGNED))
                OR remit_cnt.internalNote LIKE CONCAT('STMT_PROOF_REVERSAL:%:', CAST(SUBSTRING_INDEX(SUBSTRING(${outerRef.description}, LOCATE('(#', ${outerRef.description}) + 2), ')', 1) AS UNSIGNED))
                OR (
                  (remit_cnt.internalNote IS NULL OR (remit_cnt.internalNote NOT LIKE 'REMIT_REVERSAL:%' AND remit_cnt.internalNote NOT LIKE 'STMT_PROOF_REVERSAL:%'))
                  AND LOCATE('(#', remit_cnt.description) > 0
                  AND LOCATE(')', remit_cnt.description, LOCATE('(#', remit_cnt.description) + 2) > 0
                  AND SUBSTRING_INDEX(SUBSTRING(remit_cnt.description, LOCATE('(#', remit_cnt.description) + 2), ')', 1) REGEXP '^[1-9][0-9]*$'
                  AND CAST(SUBSTRING_INDEX(SUBSTRING(remit_cnt.description, LOCATE('(#', remit_cnt.description) + 2), ')', 1) AS UNSIGNED) = CAST(SUBSTRING_INDEX(SUBSTRING(${outerRef.description}, LOCATE('(#', ${outerRef.description}) + 2), ')', 1) AS UNSIGNED)
                )
              )
          ) = 1
        )
      )
    )
    OR (
      ${outerRef.status} = 'REVERSED'
      AND EXISTS (
        SELECT 1
        FROM receipts remit_rev
        WHERE remit_rev.referenceNumber LIKE 'REV-%'
          AND (
            remit_rev.internalNote LIKE CONCAT('REMIT_REVERSAL:%:', ${outerRef.id})
            OR remit_rev.internalNote LIKE CONCAT('STMT_PROOF_REVERSAL:%:', ${outerRef.id})
            OR (
              (remit_rev.internalNote IS NULL OR (remit_rev.internalNote NOT LIKE 'REMIT_REVERSAL:%' AND remit_rev.internalNote NOT LIKE 'STMT_PROOF_REVERSAL:%'))
              AND LOCATE('(#', remit_rev.description) > 0
              AND LOCATE(')', remit_rev.description, LOCATE('(#', remit_rev.description) + 2) > 0
              AND SUBSTRING_INDEX(SUBSTRING(remit_rev.description, LOCATE('(#', remit_rev.description) + 2), ')', 1) REGEXP '^[1-9][0-9]*$'
              AND CAST(SUBSTRING_INDEX(SUBSTRING(remit_rev.description, LOCATE('(#', remit_rev.description) + 2), ')', 1) AS UNSIGNED) = ${outerRef.id}
            )
          )
          AND remit_rev.direction != ${outerRef.direction}
          AND remit_rev.receiptStatus IN ('COMPLETED', 'REVERSED')
          AND remit_rev.receiptApprovalStatus = 'APPROVED'
          AND remit_rev.branchId <=> ${outerRef.branchId}
          AND remit_rev.shiftId <=> ${outerRef.shiftId}
          AND remit_rev.cashBucket <=> ${outerRef.cashBucket}
          AND remit_rev.paymentMethod = ${outerRef.paymentMethod}
          AND remit_rev.amount = ${outerRef.amount}
          ${sameDateRemitRev}
      )
      AND (
        SELECT COUNT(*)
        FROM receipts remit_cnt
        WHERE remit_cnt.referenceNumber LIKE 'REV-%'
          AND (
            remit_cnt.internalNote LIKE CONCAT('REMIT_REVERSAL:%:', ${outerRef.id})
            OR remit_cnt.internalNote LIKE CONCAT('STMT_PROOF_REVERSAL:%:', ${outerRef.id})
            OR (
              (remit_cnt.internalNote IS NULL OR (remit_cnt.internalNote NOT LIKE 'REMIT_REVERSAL:%' AND remit_cnt.internalNote NOT LIKE 'STMT_PROOF_REVERSAL:%'))
              AND LOCATE('(#', remit_cnt.description) > 0
              AND LOCATE(')', remit_cnt.description, LOCATE('(#', remit_cnt.description) + 2) > 0
              AND SUBSTRING_INDEX(SUBSTRING(remit_cnt.description, LOCATE('(#', remit_cnt.description) + 2), ')', 1) REGEXP '^[1-9][0-9]*$'
              AND CAST(SUBSTRING_INDEX(SUBSTRING(remit_cnt.description, LOCATE('(#', remit_cnt.description) + 2), ')', 1) AS UNSIGNED) = ${outerRef.id}
            )
          )
          AND remit_cnt.receiptStatus IN ('COMPLETED', 'REVERSED')
          AND remit_cnt.receiptApprovalStatus = 'APPROVED'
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
      description: sql`${a}.description`,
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
      description: sql`${receipts.description}`,
      cashEventAt: sql`${receipts.cashEventAt}`,
      createdAt: sql`${receipts.createdAt}`,
      createdBy: sql`${receipts.createdBy}`,
    },
    dateAxis,
  );
}
