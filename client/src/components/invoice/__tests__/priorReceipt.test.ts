import { readFileSync } from "node:fs";
import path from "node:path";
import { MySqlDialect } from "drizzle-orm/mysql-core";
import { describe, expect, it } from "vitest";
import {
  computeOriginalCashRefundCap,
  resolvePriorReceipt,
} from "../priorReceipt";
import {
  filterNettedSameBucketCorrectionReceipts,
  isSaleCorrectionBookReversalNote,
  notNettedSaleCorrectionReversalDrizzleSql,
  notNettedSaleCorrectionReversalRawSql,
  parseSaleCorrectionReversedReceiptId,
} from "../../../../../server/services/cash/bookReversalNetting";

const ROOT = path.resolve(import.meta.dirname, "../../../../..");
const readRepoFile = (rel: string) => readFileSync(path.join(ROOT, rel), "utf8");

describe("resolvePriorReceipt — استنتاج المستلَم فعلاً من مقبوض الأصل", () => {
  it("بلا مقبوض على الأصل ⇒ لا يُرسَل شيء", () => {
    expect(resolvePriorReceipt({ recordedPaid: "0", originalTerms: "CREDIT", targetTerms: "CREDIT", mode: "AUTO" }))
      .toEqual({ amount: null, inferredNotReceived: false });
    expect(resolvePriorReceipt({ recordedPaid: "", originalTerms: "CASH", targetTerms: "CREDIT", mode: "NOT_RECEIVED" }).amount).toBeNull();
  });

  it("نقديّ صار آجلاً ⇒ لم يُستلم (حالة الفاتورة 22873)", () => {
    expect(resolvePriorReceipt({ recordedPaid: "289750", originalTerms: "CASH", targetTerms: "CREDIT", mode: "AUTO" }))
      .toEqual({ amount: "0.00", inferredNotReceived: true });
  });

  it("بقي نقدياً (ولو تغيّر العميل) ⇒ استُلم كاملاً ويُحمَل", () => {
    expect(resolvePriorReceipt({ recordedPaid: "289750", originalTerms: "CASH", targetTerms: "CASH", mode: "AUTO" }).amount).toBe("289750.00");
  });

  it("الأصل مسدَّد جزئياً (يُشتقّ آجلاً) وبقي آجلاً ⇒ لا يُفترَض عدم الاستلام", () => {
    expect(resolvePriorReceipt({ recordedPaid: "100", originalTerms: "CREDIT", targetTerms: "CREDIT", mode: "AUTO" }))
      .toEqual({ amount: "100.00", inferredNotReceived: false });
  });

  it("المفتاح الصريح يغلب الاستنتاج في الاتجاهين", () => {
    expect(resolvePriorReceipt({ recordedPaid: "50", originalTerms: "CASH", targetTerms: "CREDIT", mode: "RECEIVED" }).amount).toBe("50.00");
    expect(resolvePriorReceipt({ recordedPaid: "50", originalTerms: "CASH", targetTerms: "CASH", mode: "NOT_RECEIVED" }).amount).toBe("0.00");
  });
});

describe("priorReceipt & bookReversalNetting — منع الخروج النقدي الوهمي عند الخصم والتعديل", () => {
  it("NET_AFTER_EDIT يرجع صافي الفاتورة بعد الخصم (17,000) لتصحيح الإيصال بلا خروج نقدي", () => {
    const res = resolvePriorReceipt({
      recordedPaid: "20000.00",
      grandTotal: "17000.00",
      originalTerms: "CASH",
      targetTerms: "CASH",
      mode: "NET_AFTER_EDIT",
    });
    expect(res).toEqual({ amount: "17000.00", inferredNotReceived: false });
  });

  it("NET_AFTER_EDIT يقصّ المبلغ عند المقبوض المسجَّل إن ارتفع الإجمالي فوق المقبوض", () => {
    const res = resolvePriorReceipt({
      recordedPaid: "15000.00",
      grandTotal: "22000.00",
      originalTerms: "CASH",
      targetTerms: "CASH",
      mode: "NET_AFTER_EDIT",
    });
    expect(res.amount).toBe("15000.00");
  });

  it("computeOriginalCashRefundCap يرجع 0.00 لفاتورة البطاقة المصرفية (واقعة 129497) وصافي النقد لفاتورة مختلطة أو رصيد زين", () => {
    expect(
      computeOriginalCashRefundCap({
        paidAmount: "20000.00",
        paymentMethod: "CARD",
        payments: [
          { direction: "IN", amount: "20000.00", paymentMethod: "CARD", status: "COMPLETED" },
        ],
      }).toFixed(2),
    ).toBe("0.00");

    expect(
      computeOriginalCashRefundCap({
        paidAmount: "20000.00",
        paymentMethod: "CASH",
        payments: [
          { direction: "IN", amount: "8000.00", paymentMethod: "CASH", status: "COMPLETED" },
          { direction: "IN", amount: "2000.00", paymentMethod: "TELECOM", status: "COMPLETED" },
          { direction: "IN", amount: "10000.00", paymentMethod: "CARD", status: "COMPLETED" },
          { direction: "OUT", amount: "3000.00", paymentMethod: "CASH", status: "COMPLETED" },
          { direction: "IN", amount: "5000.00", paymentMethod: "CASH", status: "COMPLETED", isExtraCharge: true },
        ],
      }).toFixed(2),
    ).toBe("7000.00");
  });

  it("parseSaleCorrectionReversedReceiptId يتحقق من تطابق internalNote مع CORR-REV-<id>", () => {
    expect(isSaleCorrectionBookReversalNote("SALE_CORRECTION_REVERSAL:58023:64037")).toBe(true);
    expect(isSaleCorrectionBookReversalNote("CANCEL-VCH-8881")).toBe(false);
    expect(
      parseSaleCorrectionReversedReceiptId({
        internalNote: "SALE_CORRECTION_REVERSAL:58023:64037",
        referenceNumber: "CORR-REV-64037",
      }),
    ).toBe(64037);
    expect(
      parseSaleCorrectionReversedReceiptId({
        internalNote: "SALE_CORRECTION_REVERSAL:58023:64037",
        referenceNumber: "CORR-REV-99999",
      }),
    ).toBeNull();
  });

  it("filterNettedSameBucketCorrectionReceipts يحذف زوج العكس الدفتري المتكافئ فقط ولا يحذف فروق الورديات المختلفة أو المبالغ الجزئية", () => {
    const filtered = filterNettedSameBucketCorrectionReceipts([
      {
        id: 101,
        direction: "IN",
        amount: "20000.00",
        shiftId: 2095,
        cashBucket: "DRAWER",
        paymentMethod: "CASH",
        status: "REVERSED",
        referenceNumber: null,
        internalNote: null,
      },
      {
        id: 102,
        direction: "OUT",
        amount: "20000.00",
        shiftId: 2095,
        cashBucket: "DRAWER",
        paymentMethod: "CASH",
        status: "COMPLETED",
        referenceNumber: "CORR-REV-101",
        internalNote: "SALE_CORRECTION_REVERSAL:58023:101",
      },
      {
        id: 103,
        direction: "IN",
        amount: "17000.00",
        shiftId: 2095,
        cashBucket: "DRAWER",
        paymentMethod: "CASH",
        status: "COMPLETED",
        referenceNumber: null,
        internalNote: "SALE_CORRECTION_RECARRY:58023:101",
      },
      {
        id: 201,
        direction: "IN",
        amount: "10000.00",
        shiftId: 2095,
        cashBucket: "DRAWER",
        paymentMethod: "CASH",
        status: "REVERSED",
      },
      {
        id: 202,
        direction: "OUT",
        amount: "8000.00",
        shiftId: 2095,
        cashBucket: "DRAWER",
        paymentMethod: "CASH",
        status: "COMPLETED",
        referenceNumber: "CORR-REV-201",
        internalNote: "SALE_CORRECTION_REVERSAL:58024:201",
      },
    ]);
    expect(filtered.map((r) => r.id)).toEqual([103, 201, 202]);
  });

  it("notNettedSaleCorrectionReversal SQL يبني شروط المصافرة مع فهرس idx_receipt_paymethod_ref وحارس نفس اليوم عند طلبه", () => {
    const dialect = new MySqlDialect();
    const rawShiftQuery = dialect.sqlToQuery(notNettedSaleCorrectionReversalRawSql("r", "NONE"));
    expect(rawShiftQuery.sql).toContain("CORR-REV-%");
    expect(rawShiftQuery.sql).toContain("SALE_CORRECTION_REVERSAL:%");
    expect(rawShiftQuery.sql).not.toContain("DATE(corr_orig.cashEventAt)");

    const rawDayQuery = dialect.sqlToQuery(notNettedSaleCorrectionReversalRawSql("r", "CASH_EVENT_DAY"));
    expect(rawDayQuery.sql).toContain("DATE(corr_orig.cashEventAt) = DATE(r.cashEventAt)");
    expect(rawDayQuery.sql).toContain("DATE(corr_rev.cashEventAt) = DATE(r.cashEventAt)");

    const drizzleQuery = dialect.sqlToQuery(notNettedSaleCorrectionReversalDrizzleSql("NONE"));
    expect(drizzleQuery.sql).toContain("`receipts`.`referenceNumber`");
    expect(drizzleQuery.sql).toContain("`receipts`.`receiptStatus` = 'REVERSED'");
  });

  it("حراس تطابق السكّة ومنع الخروج النقدي الوهمي مفعّلة في الخادم والواجهات الست", () => {
    const correctTs = readRepoFile("server/services/sale/correct.ts");
    expect(correctTs).toContain("لا يجوز صرف فرق تعديل/خصم الفاتورة نقداً من درج الوردية");
    expect(correctTs).toContain("overpay.gt(provenCashNet)");

    const depositAdjustTs = readRepoFile("server/services/workOrder/depositAdjust.ts");
    expect(depositAdjustTs).toContain("لا يجوز صرف عربون البطاقة نقداً من درج الوردية أو الخزينة");
    expect(depositAdjustTs).toContain("refundTotal.gt(provenCashDepositAvailable)");

    const printPosCheckoutTsx = readRepoFile("client/src/components/print-pos/PrintPosCheckout.tsx");
    expect(printPosCheckoutTsx).toContain('resolvedOverpayMode === "NET_ONLY"');
    expect(printPosCheckoutTsx).toContain("priorPaymentReceivedAmount: round2(D(input.total)).toFixed(2)");
    const printPosTsx = readRepoFile("client/src/pages/PrintPOS.tsx");
    expect(printPosTsx).toContain("resolveHeldPrintEditOverpay(");

    const salesNewTsx = readRepoFile("client/src/pages/SalesInvoiceNew.tsx");
    expect(salesNewTsx).toContain('useState<"CREDIT" | "CASH_REFUND">("CREDIT")');
    expect(salesNewTsx).toContain("canCashRefundOverpay={canCashRefundOverpay}");

    const heldOrdersTsx = readRepoFile("client/src/components/print-pos/HeldOrdersDrawer.tsx");
    expect(heldOrdersTsx).toContain('order.paymentMethod === "CARD" ? "CARD" : "CASH"');

    const refundPickerTsx = readRepoFile("client/src/components/ui/RefundRailPicker.tsx");
    expect(refundPickerTsx).toContain("preflight.preferredRail");
  });
});
