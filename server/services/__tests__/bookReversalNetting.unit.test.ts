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

  it("emits SQL netting clauses covering CORR-REV, CANCEL-VCH, CANCEL-EXP, CD-CANCEL, and REV-* remittance reversals", () => {
    const dialect = new MySqlDialect();
    const sqlText = dialect.sqlToQuery(
      notNettedSaleCorrectionReversalRawSql("r", "CASH_EVENT_DAY"),
    ).sql;
    expect(sqlText).toContain("CORR-REV-%");
    expect(sqlText).toContain("CANCEL-VCH-%");
    expect(sqlText).toContain("CANCEL-EXP-%");
    expect(sqlText).toContain("CD-CANCEL-%");
    expect(sqlText).toContain("REMIT_REVERSAL:%");
    expect(sqlText).toContain("REV-%");
    expect(sqlText).toContain("LOCATE('(#', r.description)");
    expect(sqlText).toContain("LOCATE('(#', remit_rev.description)");
  });

  it("R3-24/NEW-11: nets 1-to-1 same-shift REV-* delivery remittance reversal pairs (CASH & CARD, internalNote & historical description with secondary (#...) in reason)", () => {
    const rows: NettableShiftReceiptRow[] = [
      // Real remittance IN that was NOT reversed (must remain)
      {
        id: 600,
        direction: "IN",
        amount: "18000.00",
        shiftId: 9,
        cashBucket: "DRAWER",
        paymentMethod: "CASH",
        status: "COMPLETED",
        referenceNumber: "DR-1-0099",
      },
      // Reversed remittance IN leg + compensating REV-* OUT leg (internalNote marker)
      {
        id: 601,
        direction: "IN",
        amount: "20000.00",
        shiftId: 9,
        cashBucket: "DRAWER",
        paymentMethod: "CASH",
        status: "REVERSED",
        referenceNumber: "DR-1-0100",
      },
      {
        id: 602,
        direction: "OUT",
        amount: "20000.00",
        shiftId: 9,
        cashBucket: "DRAWER",
        paymentMethod: "CASH",
        status: "COMPLETED",
        referenceNumber: "REV-DR-1-0100",
        internalNote: "REMIT_REVERSAL:44:601",
      },
      // Reversed remittance fee-deduction OUT leg + compensating REV-* IN leg (historical description fallback + secondary (#999) in reason)
      {
        id: 603,
        direction: "OUT",
        amount: "5000.00",
        shiftId: 9,
        cashBucket: "DRAWER",
        paymentMethod: "CASH",
        status: "REVERSED",
        referenceNumber: "DR-1-0100",
      },
      {
        id: 604,
        direction: "IN",
        amount: "5000.00",
        shiftId: 9,
        cashBucket: "DRAWER",
        paymentMethod: "CASH",
        status: "COMPLETED",
        referenceNumber: "REV-DR-1-0100",
        description: "عكس إيصال توريد DR-1-0100 (#603) — خطأ مرجعي (#999)",
      },
      // Unreversed COMPLETED receipt pointed to by bogus REV-* (must NOT be netted because requireReversedStatus=true)
      {
        id: 605,
        direction: "IN",
        amount: "7000.00",
        shiftId: 9,
        cashBucket: "DRAWER",
        paymentMethod: "CASH",
        status: "COMPLETED",
        referenceNumber: "DR-1-0101",
      },
      {
        id: 606,
        direction: "OUT",
        amount: "7000.00",
        shiftId: 9,
        cashBucket: "DRAWER",
        paymentMethod: "CASH",
        status: "COMPLETED",
        referenceNumber: "REV-DR-1-0101",
        internalNote: "REMIT_REVERSAL:45:605",
      },
      // Same-shift CARD remittance IN + REV-* CARD OUT preserving shiftId=9 and cashBucket=null
      {
        id: 607,
        direction: "IN",
        amount: "32000.00",
        shiftId: 9,
        cashBucket: null,
        paymentMethod: "CARD",
        status: "REVERSED",
        referenceNumber: "DR-1-0102",
      },
      {
        id: 608,
        direction: "OUT",
        amount: "32000.00",
        shiftId: 9,
        cashBucket: null,
        paymentMethod: "CARD",
        status: "COMPLETED",
        referenceNumber: "REV-DR-1-0102",
        internalNote: "REMIT_REVERSAL:46:607",
      },
    ];

    const netted = filterNettedSameBucketCorrectionReceipts(rows);
    expect(netted.map((r) => r.id)).toEqual([600, 605, 606]);
  });
});
