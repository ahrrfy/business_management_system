import { describe, expect, it } from "vitest";
import {
  buildDeliveryFeeHeldReceiptDoc,
  type DeliveryFeeHeldReceiptData,
} from "@/lib/printing/cashierLifecycleReceipts";
import { docToHtml } from "@/lib/printing/render";
import {
  canSwitchInvoiceDelivery,
  toDispatchableInvoice,
} from "../InvoiceDeliverySwitchDialog";

describe("deliveryFeeSwitchAndReceipt unit contracts", () => {
  it("buildDeliveryFeeHeldReceiptDoc renders Al-Arabiya brand header, Arabic money words, CASH/CARD labels, Code-128 barcode, and Latin digits", async () => {
    const cashData: DeliveryFeeHeldReceiptData = {
      receiptNumber: "DLV-FEE-WO-42",
      documentNumber: "WO-2026-0042",
      documentKind: "WORK_ORDER",
      customerName: "علي كريم",
      recipientPhone: "07801234567",
      deliveryAddress: "الكرادة داخل",
      deliveryGovernorate: "بغداد",
      amount: "5000.00",
      paymentMethod: "CASH",
      cashBucket: "DRAWER",
      shiftId: 12,
      branchName: "الفرع الرئيسي",
      cashierName: "زينب",
      collectedAt: "2026-12-28T10:30:00.000Z",
    };
    const cashDoc = buildDeliveryFeeHeldReceiptDoc(cashData);
    expect(cashDoc.kind).toBe("receipt");
    expect(cashDoc.includeBrandHeader).toBe(true);
    expect(cashDoc.subtitle).toContain("أمر شغل");
    expect(cashDoc.barcodeSet?.barcode128).toBe("DLV-FEE-WO-42");

    const cashHtml = await docToHtml(cashDoc);
    expect(cashHtml).toContain("مكتبة العربية");
    expect(cashHtml).toContain("إيصال قبض أجرة توصيل");
    expect(cashHtml).toContain("نقداً");
    expect(cashHtml).toContain("خمسة آلاف");
    expect(cashHtml).toContain("5,000");
    expect(cashHtml).toContain("DLV-FEE-WO-42");
    expect(cashHtml).toContain("<svg");
    expect(cashHtml).not.toMatch(/[٠-٩]/);

    const cardDoc = buildDeliveryFeeHeldReceiptDoc({
      receiptNumber: "DLV-FEE-INV-99",
      documentNumber: "INV-2026-0099",
      documentKind: "INVOICE",
      amount: "7500.00",
      paymentMethod: "CARD",
      paymentReference: "POS-CARD-8899",
      cashBucket: null,
      collectedAt: "2026-12-28T11:00:00.000Z",
    });
    expect(cardDoc.subtitle).toContain("فاتورة مبيعات");
    expect(cardDoc.barcodeSet?.barcode128).toBe("DLV-FEE-INV-99");
    const cardHtml = await docToHtml(cardDoc);
    expect(cardHtml).toContain("بطاقة");
    expect(cardHtml).toContain("POS-CARD-8899");
    expect(cardHtml).toContain("7,500");
    expect(cardHtml).not.toContain("وجهة النقد");
  });

  it("canSwitchInvoiceDelivery enforces role matrix, invoice status, online exclusion, and consignment lifecycle", () => {
    const paidPosInv = {
      status: "PAID",
      sourceType: "POS",
      shiftType: "RETAIL",
      consignmentNumber: null,
      consignmentStatus: null,
    };
    const receptionInv = {
      status: "PAID",
      sourceType: "WORKORDER",
      shiftType: "RECEPTION",
      consignmentNumber: null,
      consignmentStatus: null,
    };
    const printInv = {
      status: "PARTIALLY_PAID",
      sourceType: "POS",
      shiftType: "PRINT_SERVICES",
      consignmentNumber: "CN-10",
      consignmentStatus: "RETURNED",
    };

    const admin = { role: "admin", isOwner: true };
    const retailCashier = { role: "cashier", permissionsOverride: { sales: "FULL", pos: "NONE", workorders: "NONE", products: "READ" } };
    const receptionClerk = { role: "cashier", permissionsOverride: { sales: "READ", pos: "NONE", workorders: "FULL", products: "READ" } };
    const printCashier = { role: "cashier", permissionsOverride: { sales: "NONE", pos: "FULL", workorders: "NONE", products: "READ" } };
    const salesRep = { role: "sales_rep" };

    expect(canSwitchInvoiceDelivery(admin, paidPosInv)).toBe(true);
    expect(canSwitchInvoiceDelivery(retailCashier, paidPosInv)).toBe(true);
    expect(canSwitchInvoiceDelivery(retailCashier, printInv)).toBe(true);
    expect(canSwitchInvoiceDelivery(receptionClerk, receptionInv)).toBe(true);
    expect(canSwitchInvoiceDelivery(receptionClerk, printInv)).toBe(true);
    expect(canSwitchInvoiceDelivery(receptionClerk, paidPosInv)).toBe(false);
    expect(canSwitchInvoiceDelivery(printCashier, printInv)).toBe(false);
    expect(canSwitchInvoiceDelivery(salesRep, paidPosInv)).toBe(false);

    for (const deadStatus of ["CANCELLED", "RETURNED", "SUPERSEDED"]) {
      expect(
        canSwitchInvoiceDelivery(retailCashier, { ...paidPosInv, status: deadStatus }),
      ).toBe(false);
    }
    expect(
      canSwitchInvoiceDelivery(retailCashier, { ...paidPosInv, sourceType: "ONLINE" }),
    ).toBe(false);
    expect(
      canSwitchInvoiceDelivery(retailCashier, {
        ...paidPosInv,
        consignmentNumber: "CN-22",
        consignmentStatus: "DISPATCHED",
      }),
    ).toBe(false);
    expect(
      canSwitchInvoiceDelivery(retailCashier, {
        ...paidPosInv,
        consignmentNumber: "CN-22",
        consignmentStatus: "CANCELLED",
      }),
    ).toBe(true);
  });

  it("toDispatchableInvoice preserves delivery plan and held fee metadata", () => {
    const mapped = toDispatchableInvoice({
      id: 15,
      branchId: 1,
      invoiceNumber: "INV-15",
      total: "50000.00",
      paidAmount: "50000.00",
      paymentMode: "PREPAID",
      customerName: "سارة",
      customerPhone: "07701112222",
      deliveryAddress: "المنصور",
      deliveryPhone: "07809998888",
      deliveryGovernorate: "بغداد",
      plannedDeliveryFee: "5000.00",
      deliveryFeeCollection: "COUNTER",
      heldDeliveryFee: "5000.00",
    });

    expect(mapped).toMatchObject({
      id: 15,
      invoiceNumber: "INV-15",
      customerPhone: "07809998888",
      deliveryAddress: "المنصور",
      governorate: "بغداد",
      plannedDeliveryFee: "5000.00",
      deliveryFeeCollection: "COUNTER",
      heldDeliveryFee: "5000.00",
    });
    expect(toDispatchableInvoice(null)).toBeNull();
  });
});
