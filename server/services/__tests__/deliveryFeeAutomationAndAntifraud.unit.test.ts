import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  DELIVERY_FEE_COLLECTION_DISPATCH_LABEL_AR,
  DELIVERY_FEE_COLLECTION_HINT_AR,
  DELIVERY_FEE_COLLECTION_LABEL_AR,
  canUserWaiveDeliveryFee,
} from "@shared/deliveryFeeCollection";
import { ROLE_DEFAULT_ATOMIC_PERMISSIONS } from "@shared/atomicPermissions";
import { invoiceToShippingLabel } from "../../../client/src/lib/printing/invoiceShippingLabel";
import { buildShiftCloseHtml } from "../../../client/src/lib/printing/docs/shift";

function readRepoFile(relPath: string): string {
  return fs.readFileSync(path.resolve(process.cwd(), relPath), "utf8");
}

describe("delivery fee terminology, zero-click automation, and anti-fraud locks", () => {
  it("exposes crystal-clear unambiguous Arabic labels across checkout and post-invoice dispatch", () => {
    expect(DELIVERY_FEE_COLLECTION_LABEL_AR).toEqual({
      COURIER: "يدفعها الزبون للمندوب عند التسليم",
      COUNTER: "يدفعها الزبون الآن مع الفاتورة",
      SHOP: "مجانا للزبون (تتحملها المكتبة)",
    });
    expect(DELIVERY_FEE_COLLECTION_DISPATCH_LABEL_AR).toEqual({
      COURIER: "يدفعها الزبون للمندوب عند التسليم",
      COUNTER: "مدفوعة مسبقا مع الفاتورة (امانة للمندوب)",
      SHOP: "مجانا للزبون (تتحملها المكتبة)",
    });
    expect(DELIVERY_FEE_COLLECTION_HINT_AR.SHOP).toContain("الأجرة على المكتبة");
  });

  it("restricts manual free-shipping waiver authority to admin, owner, manager, or explicit delivery.fee.waive_shipping grant", () => {
    expect(ROLE_DEFAULT_ATOMIC_PERMISSIONS.admin["delivery.fee.waive_shipping"]).toBe(true);
    expect(ROLE_DEFAULT_ATOMIC_PERMISSIONS.manager["delivery.fee.waive_shipping"]).toBe(true);
    expect(ROLE_DEFAULT_ATOMIC_PERMISSIONS.cashier["delivery.fee.waive_shipping"]).toBe(false);
    expect(ROLE_DEFAULT_ATOMIC_PERMISSIONS.retail_cashier["delivery.fee.waive_shipping"]).toBe(false);
    expect(ROLE_DEFAULT_ATOMIC_PERMISSIONS.print_cashier["delivery.fee.waive_shipping"]).toBe(false);
    expect(ROLE_DEFAULT_ATOMIC_PERMISSIONS.reception_clerk["delivery.fee.waive_shipping"]).toBe(false);
    expect(ROLE_DEFAULT_ATOMIC_PERMISSIONS.accountant["delivery.fee.waive_shipping"]).toBe(false);

    expect(canUserWaiveDeliveryFee({ role: "admin" })).toBe(true);
    expect(canUserWaiveDeliveryFee({ role: "cashier", isOwner: true })).toBe(true);
    expect(canUserWaiveDeliveryFee({ role: "manager", resolvedAtomicPermissions: ROLE_DEFAULT_ATOMIC_PERMISSIONS.manager })).toBe(true);
    expect(canUserWaiveDeliveryFee({ role: "cashier", resolvedAtomicPermissions: ROLE_DEFAULT_ATOMIC_PERMISSIONS.cashier })).toBe(false);
    expect(
      canUserWaiveDeliveryFee({
        role: "cashier",
        resolvedAtomicPermissions: { ...ROLE_DEFAULT_ATOMIC_PERMISSIONS.cashier, "delivery.fee.waive_shipping": true },
      }),
    ).toBe(true);
    expect(
      canUserWaiveDeliveryFee({
        role: "manager",
        resolvedAtomicPermissions: { ...ROLE_DEFAULT_ATOMIC_PERMISSIONS.manager, "delivery.fee.waive_shipping": false },
      }),
    ).toBe(false);
  });

  it("never prints false free-shipping badge on shipping labels when deliveryFee was billed on the invoice header", () => {
    const headerPaidLabel = invoiceToShippingLabel({
      invoiceNumber: "INV-9001",
      invoiceDate: "2026-12-15T00:00:00Z",
      total: "55000.00",
      paidAmount: "55000.00",
      returnedTotal: "0.00",
      status: "PAID",
      deliveryFee: "5000.00",
      deliveryFree: false,
      courierName: "مندوب بغداد",
      courierFee: "5000.00",
      courierFeeCollection: "SHOP",
      items: [{ productName: "قرطاسية", unitName: "قطعة", quantity: "1" }],
    });
    expect(headerPaidLabel.freeShippingPromo).toBe(false);
    expect(headerPaidLabel.waivedShippingAmount).toBeNull();
    expect(headerPaidLabel.total).toBe("0.00");

    const truePromoLabel = invoiceToShippingLabel({
      invoiceNumber: "INV-9002",
      invoiceDate: "2026-12-15T00:00:00Z",
      total: "50000.00",
      paidAmount: "50000.00",
      returnedTotal: "0.00",
      status: "PAID",
      deliveryFee: "0.00",
      deliveryFree: true,
      deliveryWaivedAmount: "5000.00",
      courierName: "مندوب بغداد",
      courierFee: "5000.00",
      courierFeeCollection: "SHOP",
      items: [{ productName: "بكج عرض", unitName: "قطعة", quantity: "1" }],
    });
    expect(truePromoLabel.freeShippingPromo).toBe(true);
    expect(truePromoLabel.waivedShippingAmount).toBe("5000.00");
  });

  it("renders shop-paid free-shipping audit breakdown (auto promo vs manual waiver) in shift Z-Report HTML", () => {
    const html = buildShiftCloseHtml({
      shiftId: 404,
      openedAt: "2026-12-15T08:00:00Z",
      closedAt: new Date("2026-12-15T16:00:00Z"),
      cashierName: "أحمد الكاشير",
      branchName: "الفرع الرئيسي",
      openingBalance: "50000.00",
      invoiceCount: 12,
      salesTotal: "420000.00",
      payments: [{ method: "CASH", direction: "IN", count: 12, total: "420000.00" }],
      expectedCash: "470000.00",
      countedCash: "470000.00",
      variance: "0.00",
      shopPaidDeliverySummary: {
        totalCount: 3,
        totalAmount: "15000.00",
        promoCount: 2,
        promoAmount: "10000.00",
        manualWaiverCount: 1,
        manualWaiverAmount: "5000.00",
      },
    });
    expect(html).toContain("افصاح التوصيل المجاني على المكتبة");
    expect(html).toContain("توصيل مجاني بعرض تلقائي");
    expect(html).toContain("توصيل مجاني باعفاء يدوي");
    expect(html).toContain("10,000");
    expect(html).toContain("5,000");
  });

  it("wires pre-dispatch fee collection, zero-click dispatch auto-detection, and server anti-fraud guards end-to-end", () => {
    const paymentSrc = readRepoFile("server/services/sale/payment.ts");
    expect(paymentSrc).toContain("hasActiveOrDeliveredConsignment");
    expect(paymentSrc).toContain("!deliveryClaimChanged?.feeConvertedToCounter");

    const quickPaySrc = readRepoFile("client/src/components/invoice/QuickSalesPaymentDialog.tsx");
    expect(quickPaySrc).toContain("canCollectPreDispatchFee");
    expect(quickPaySrc).toContain("pre-dispatch-delivery-options");

    const dispatchDlgSrc = readRepoFile("client/src/components/delivery/InvoiceDispatchDialog.tsx");
    expect(dispatchDlgSrc).toContain("hasAutoHeldFee");
    expect(dispatchDlgSrc).toContain("hasHeaderBilledFee");
    expect(dispatchDlgSrc).toContain("invoice-dispatch-auto-held-banner");
    expect(dispatchDlgSrc).toContain("invoice-dispatch-header-fee-banner");

    const createSrc = readRepoFile("server/services/sale/create.ts");
    expect(createSrc).toContain("لا تملك صلاحية منح توصيل مجاني على حساب المكتبة");
    expect(createSrc).toContain("تعذر تجاوز التسعيرة المعتمدة لأجرة التوصيل على المكتبة");

    const dispatchSvcSrc = readRepoFile("server/services/delivery/dispatchInvoice.ts");
    expect(dispatchSvcSrc).toContain("headerBilledDeliveryFeeD");
    expect(dispatchSvcSrc).toContain("تعذر إسناد الفاتورة بتحصيل أجرة مزدوج على الزبون");
    expect(dispatchSvcSrc).toContain("تعذر تجاوز التسعيرة المعتمدة لأجرة التوصيل على المكتبة");
  });
});
