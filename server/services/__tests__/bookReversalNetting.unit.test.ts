import { describe, expect, it } from "vitest";
import { MySqlDialect } from "drizzle-orm/mysql-core";
import {
  filterNettedSameBucketCorrectionReceipts,
  notNettedSaleCorrectionReversalRawSql,
  type NettableShiftReceiptRow,
} from "../cash/bookReversalNetting";

describe("Same-bucket book reversal netting across 4 reversal families", () => {
  it("nets 1-to-1 same-shift, same-bucket pairs for CORR-REV, CANCEL-VCH, CANCEL-EXP, and CD-CANCEL", () => {
    const rows: NettableShiftReceiptRow[] = [
      // Real cash sale (must remain)
      {
        id: 100,
        direction: "IN",
        amount: "50000.00",
        shiftId: 7,
        cashBucket: "DRAWER",
        paymentMethod: "CASH",
        status: "COMPLETED",
        referenceNumber: "INV-100",
      },
      // 1) Sale correction reversal pair
      {
        id: 101,
        direction: "IN",
        amount: "30000.00",
        shiftId: 7,
        cashBucket: "DRAWER",
        paymentMethod: "CASH",
        status: "REVERSED",
      },
      {
        id: 102,
        direction: "OUT",
        amount: "30000.00",
        shiftId: 7,
        cashBucket: "DRAWER",
        paymentMethod: "CASH",
        status: "COMPLETED",
        referenceNumber: "CORR-REV-101",
        internalNote: "SALE_CORRECTION_REVERSAL:55:101",
      },
      // 2) Voucher cancellation pair (OUT voucher cancelled in same shift)
      {
        id: 201,
        direction: "OUT",
        amount: "15000.00",
        shiftId: 7,
        cashBucket: "DRAWER",
        paymentMethod: "CASH",
        status: "REVERSED",
      },
      {
        id: 202,
        direction: "IN",
        amount: "15000.00",
        shiftId: 7,
        cashBucket: "DRAWER",
        paymentMethod: "CASH",
        status: "COMPLETED",
        referenceNumber: "CANCEL-VCH-201",
      },
      // 3) Expense cancellation pair (with internalNote + historical expenseId fallback)
      {
        id: 301,
        direction: "OUT",
        amount: "20000.00",
        shiftId: 7,
        cashBucket: "DRAWER",
        paymentMethod: "CASH",
        status: "REVERSED",
        expenseId: 88,
      },
      {
        id: 302,
        direction: "IN",
        amount: "20000.00",
        shiftId: 7,
        cashBucket: "DRAWER",
        paymentMethod: "CASH",
        status: "COMPLETED",
        referenceNumber: "CANCEL-EXP-88",
        internalNote: "EXPENSE_CANCEL_REVERSAL:88:301",
      },
      // 4) Pending cash-drop cancellation pair on open drawer shift
      {
        id: 401,
        direction: "OUT",
        amount: "40000.00",
        shiftId: 7,
        cashBucket: "DRAWER",
        paymentMethod: "CASH",
        status: "COMPLETED",
        referenceNumber: "CD-1-20261226-0001",
      },
      {
        id: 402,
        direction: "IN",
        amount: "40000.00",
        shiftId: 7,
        cashBucket: "DRAWER",
        paymentMethod: "CASH",
        status: "COMPLETED",
        referenceNumber: "CD-CANCEL-999",
        internalNote: "CASH_DROP_CANCEL_REVERSAL:999:401",
        description: "إلغاء سحب نقدي معلّق CD-1-20261226-0001 وإعادته للوردية #7",
      },
    ];

    const netted = filterNettedSameBucketCorrectionReceipts(rows);
    expect(netted.map((r) => r.id)).toEqual([100]);
  });

  it("never nets cross-shift or cross-bucket reversals (e.g. closed drawer shift reversed in TREASURY)", () => {
    const rows: NettableShiftReceiptRow[] = [
      {
        id: 501,
        direction: "OUT",
        amount: "25000.00",
        shiftId: 7,
        cashBucket: "DRAWER",
        paymentMethod: "CASH",
        status: "REVERSED",
      },
      {
        id: 502,
        direction: "IN",
        amount: "25000.00",
        shiftId: null,
        cashBucket: "TREASURY",
        paymentMethod: "CASH",
        status: "COMPLETED",
        referenceNumber: "CANCEL-EXP-91",
        internalNote: "EXPENSE_CANCEL_REVERSAL:91:501",
      },
    ];

    const netted = filterNettedSameBucketCorrectionReceipts(rows);
    expect(netted.map((r) => r.id)).toEqual([501, 502]);
  });

  it("emits SQL netting clauses covering CORR-REV, CANCEL-VCH, CANCEL-EXP, and CD-CANCEL", () => {
    const dialect = new MySqlDialect();
    const sqlText = dialect.sqlToQuery(
      notNettedSaleCorrectionReversalRawSql("r", "CASH_EVENT_DAY"),
    ).sql;
    expect(sqlText).toContain("CORR-REV-%");
    expect(sqlText).toContain("CANCEL-VCH-%");
    expect(sqlText).toContain("CANCEL-EXP-%");
    expect(sqlText).toContain("CD-CANCEL-%");
  });
});
