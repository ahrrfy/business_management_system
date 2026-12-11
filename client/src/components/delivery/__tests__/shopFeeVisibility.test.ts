import { describe, expect, it } from "vitest";
import {
  buildRemittanceReceiptDoc,
  buildShopFeeSettlementVoucherDoc,
} from "../printRemittanceReceipt";
import { shippingLabelHtml } from "@/lib/printing/shippingLabel";
import { buildDeliveryStatement } from "@/lib/deliveryWorkspace";
import { validateDeliveryDraft } from "@/components/pos/deliveryMode";
import { DELIVERY_FEE_COLLECTION_HINT_AR } from "@shared/deliveryFeeCollection";

describe("SHOP (التوصيل على المكتبة) end-to-end visibility & settlement contracts", () => {
  it("defines SHOP delivery fee collection as bookstore-borne obligation settled via deduction or payout", () => {
    expect(DELIVERY_FEE_COLLECTION_HINT_AR.SHOP).toContain("الأجرة على المكتبة");
    expect(DELIVERY_FEE_COLLECTION_HINT_AR.SHOP).toContain("تُستقطع");
    expect(DELIVERY_FEE_COLLECTION_HINT_AR.SHOP).toContain("تُدفع");
  });

  it("enforces positive carrier fee (> 0) when SHOP feeCollection is chosen in POS delivery draft", () => {
    const baseDraft = {
      governorate: "baghdad",
      address: "الكرادة داخل",
      partyId: 5,
      partyType: "INDIVIDUAL" as const,
      partyName: "مندوب بغداد",
      driverRequired: false,
      assignedUserId: null,
      externalTrackingRef: "",
      fee: "0",
      feeManual: true,
      feeCollection: "SHOP" as const,
      recipientName: "أحمد",
      recipientPhone: "07701234567",
      customerPhone: "07701234567",
    };
    expect(validateDeliveryDraft(baseDraft)).toEqual(["SHOP_FEE_REQUIRED"]);
    expect(validateDeliveryDraft({ ...baseDraft, fee: "5000" })).toEqual([]);
  });

  it("builds printable SHOP fee settlement/offset voucher with party balance before/after", () => {
    const doc = buildShopFeeSettlementVoucherDoc("شركة البراق للتوصيل", {
      consignmentNumber: "CN-2026-991",
      referenceNumber: "INV-2026-441",
      recipientName: "علي حسين",
      deliveryFee: "5000.00",
      settledAmount: "5000.00",
      settlementLabel: "استقطعت مقاصة من ذمة الجهة",
      voucherReference: "OFFSET-CN-2026-991",
      partyBalanceBefore: "35000.00",
      partyBalanceAfter: "30000.00",
      actorName: "موظف الاستقبال",
      settledAt: "2026-12-11T18:00:00Z",
      branchId: 1,
    });
    expect(doc.title).toBe("سند تسوية أجرة توصيل على المكتبة");
    expect(doc.subtitle).toBe("OFFSET-CN-2026-991");
    expect(JSON.stringify(doc.rows)).toContain("35,000");
    expect(JSON.stringify(doc.rows)).toContain("30,000");
    expect(JSON.stringify(doc.totals)).toContain("5,000");

    const mixedDoc = buildShopFeeSettlementVoucherDoc("شركة البراق للتوصيل", {
      consignmentNumber: "CN-2026-992",
      referenceNumber: "INV-2026-442",
      deliveryFee: "5000.00",
      settledAmount: "5000.00",
      offsetAmount: "2000.00",
      cashPaidAmount: "3000.00",
      settlementLabel: "استقطاع + دفع نقدي",
      voucherReference: "OFFSET-CN-2026-992 + RCP-105",
    });
    expect(mixedDoc.subtitle).toBe("OFFSET-CN-2026-992 + RCP-105");
    expect(JSON.stringify(mixedDoc.rows)).toContain("2,000");
    expect(JSON.stringify(mixedDoc.rows)).toContain("3,000");
  });

  it("labels deducted SHOP delivery fees explicitly on printed remittance receipts", () => {
    const doc = buildRemittanceReceiptDoc("شركة البراق", {
      remittanceNumber: "REM-77",
      collectedTotal: "50000.00",
      feesTotal: "5000.00",
      netRemitted: "45000.00",
      shortfallTotal: "0.00",
      cashReceived: "45000.00",
      allocations: [
        {
          consignmentNumber: "CN-77",
          invoiceNumber: "INV-77",
          grossApplied: "50000.00",
          feeOffset: "5000.00",
          cashReceived: "45000.00",
        },
      ],
    });
    expect(doc).not.toBeNull();
    expect(JSON.stringify(doc!.totals)).toContain("استقطاع أجور توصيل على المكتبة");
    expect(JSON.stringify(doc!.itemBlocks)).toContain("استقطاع أجرة على المكتبة 5,000");
  });

  it("renders shopBorneDelivery strip on shipping label without mislabeling manual SHOP as a promo", async () => {
    const html = await shippingLabelHtml({
      orderNumber: "CN-880",
      customerName: "زهراء",
      customerPhone: "07700001111",
      governorate: "بغداد",
      addressText: "المنصور",
      deliveryPartyName: "شركة النهرين",
      total: "0.00",
      paymentState: "PREPAID",
      shopBorneDelivery: true,
      waivedShippingAmount: "5000.00",
      items: [{ productName: "كتاب", unitName: "قطعة", quantity: "1" }],
    });
    expect(html).toContain("التوصيل على حساب المكتبة — لا تُحصَّل أجرة توصيل من الزبون");
    expect(html).toContain("5,000");
    expect(html).toContain("على حساب المكتبة");
    expect(html).not.toContain("عرض التوصيل المجاني");
  });

  it("distinguishes SHOP fee accrual, custody deduction, and reversal in party statement", () => {
    const res = buildDeliveryStatement(
      [
        {
          id: 1,
          type: "DELIVERY_DISPATCH",
          amount: "40000.00",
          entryDate: "2026-12-11",
          notes: "CN-100",
        },
        {
          id: 2,
          type: "DELIVERY_FEE",
          amount: "5000.00",
          entryDate: "2026-12-11",
          notes: "استحقاق أجرة توصيل على المكتبة CN-200",
        },
        {
          id: 3,
          type: "DELIVERY_REMIT",
          amount: "5000.00",
          entryDate: "2026-12-11",
          notes: "تخفيض عهدة جهة التوصيل مقابل أجرة على المكتبة CN-200",
        },
        {
          id: 4,
          type: "DELIVERY_FEE",
          amount: "5000.00",
          entryDate: "2026-12-11",
          notes: "تسوية تلقائية لأجرة التوصيل على المكتبة CN-200",
        },
      ],
      "0.00",
    );
    expect(res.closingBalance).toBe("35000.00");
    expect(res.rows[1].description).toContain("التزام على المكتبة");
    expect(res.rows[2].description).toContain("استقطاع أجرة توصيل على المكتبة من ذمة الجهة");
    expect(res.rows[3].description).toContain("استُقطعت من ذمة/توريد الجهة");
  });
});
