// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  defaultPrintDesignConfig,
  resolvePrintDesignConfig,
} from "@shared/printDesignConfig";
import { setActivePrintDesign } from "../printDesignStore";
import { buildShiftCloseHtml } from "../docs/shift";
import { buildPurchaseOrderThermalDoc } from "../thermalAdminReceipts";
import { printPurchaseOrderDetailA4 } from "@/components/purchases/purchaseOrderDetailPrint";
import { printPurchaseOrderA4 } from "@/components/purchases/purchaseListPrint";
import { printExpenseRows } from "@/lib/expenseListPrint";
import { printSelectedSalesInvoices } from "../invoiceSelectionBatchPrint";
import {
  beginInvoicePrintAttempt,
  completeInvoicePrintAttempt,
  hasPendingFirstInvoicePrint,
} from "../invoicePrintAttempt";
import { printVoucherA4 } from "../voucherPrint";
import { printExchangeSlipA4 } from "../printExchangeSlip";
import { printQuotation } from "../docs/v2DocumentAdapters";
import {
  releaseReservedPrintWindow,
  reservePrintWindow,
} from "../brand";
import { invoiceDetailPrintData } from "../invoiceDetailPrintData";
import { invoiceToReceipt } from "../invoiceReceipt";
import { receiptHasCashTender } from "../print";
import { printGiftVoucherA4 } from "../giftVoucher";
import { buildPayslipThermalDoc, renderPayslipHtml } from "../printPayslip";
import {
  buildSalesInvoiceV2Html,
  printQuotationV2,
} from "../printTemplatesV2";
import { pageFooter } from "../docHtml";
import { receiptMetaGridHtml } from "../receiptLayoutHtmlHeader";
import { buildBrowserReceiptHtml } from "../receiptLayoutHtml";
import { shiftOpenToCanvas } from "../shiftRaster";

describe("Partition C — Print Security, USD Purchase Math, Batch Auth, Dual-Window, Legs, Drawer & 1:1 Parity", () => {
  let openedWindows: Array<{ html: string; closed: boolean }>;

  beforeEach(() => {
    openedWindows = [];
    sessionStorage.clear();
    setActivePrintDesign(defaultPrintDesignConfig(), { broadcast: false });
    vi.spyOn(window, "open").mockImplementation(() => {
      const entry = { html: "", closed: false };
      openedWindows.push(entry);
      const fakeDoc = {
        open: vi.fn(),
        write: vi.fn((chunk: string) => {
          entry.html = chunk;
        }),
        close: vi.fn(),
        getElementById: vi.fn(() => null),
        querySelector: vi.fn(() => null),
      };
      return {
        document: fakeDoc,
        get closed() {
          return entry.closed;
        },
        close: vi.fn(() => {
          entry.closed = true;
        }),
        focus: vi.fn(),
        print: vi.fn(),
        addEventListener: vi.fn(),
      } as unknown as Window;
    });
  });

  afterEach(() => {
    releaseReservedPrintWindow();
    setActivePrintDesign(defaultPrintDesignConfig(), { broadcast: false });
    vi.restoreAllMocks();
  });

  it("1. strips < and > from metaLabels in resolvePrintDesignConfig and escapes metaLabels in buildShiftCloseHtml", () => {
    const def = defaultPrintDesignConfig();
    const resolved = resolvePrintDesignConfig({
      thermal80: def.thermal80,
      shiftClose80: {
        ...def.shiftClose80,
        metaLabels: {
          ...def.shiftClose80.metaLabels,
          invoiceNo: "<img src=x onerror=alert(1)>رقم",
          cashier: "<>",
        },
      },
    });
    expect(resolved.shiftClose80.metaLabels.invoiceNo).not.toMatch(/[<>]/);
    expect(resolved.shiftClose80.metaLabels.invoiceNo).toContain("رقم");
    // Empty after stripping "<>" falls back to default label
    expect(resolved.shiftClose80.metaLabels.cashier).toBe(
      def.shiftClose80.metaLabels.cashier,
    );

    // Defense-in-depth: even if unescaped chars (& / < / >) are injected in memory, buildShiftCloseHtml escapes them
    setActivePrintDesign(
      {
        ...def,
        shiftClose80: {
          ...def.shiftClose80,
          metaLabels: {
            ...def.shiftClose80.metaLabels,
            invoiceNo: 'رقم <b>"x"</b> & 1',
          },
        },
      },
      { broadcast: false },
    );
    const html = buildShiftCloseHtml({
      shiftId: 12,
      cashierName: "أحمد",
      branchName: "الرئيسي",
      openedAt: new Date("2026-12-28T06:00:00Z"),
      closedAt: new Date("2026-12-28T14:00:00Z"),
      openingBalance: "50000",
      expectedCash: "150000",
      countedCash: "150000",
      variance: "0",
      invoiceCount: 3,
      salesTotal: "100000",
      discountsTotal: "0",
      returnsTotal: "0",
      payments: [{ method: "CASH", direction: "IN", count: 3, total: "100000" }],
    });
    expect(html).not.toContain("<b>");
    expect(html).toContain("&quot;x&quot;");
    expect(html).toContain("&amp; 1");
  });

  it("2. formats USD purchase thermal receipts without 1,500x IQD inflation, respects hideFinancials, and computes USD A4 tax including discount", async () => {
    const usdThermal = buildPurchaseOrderThermalDoc({
      orderNumber: "PO-USD-100",
      date: "28/12/2026",
      statusLabel: "مؤكّد",
      supplierName: "مورد عالمي",
      agreedCurrency: "USD",
      exchangeRate: "1500",
      usdTotal: "95.00",
      usdDiscount: "10.00",
      usdPaidAmount: "50.00",
      usdRemainingAmount: "45.00",
      items: [
        {
          name: "ورق طباعة",
          quantity: 10,
          unitCost: "15000.00",
          total: "150000.00",
          usdUnitPrice: "10.00",
          usdTotal: "100.00",
        },
      ],
      subtotal: "150000.00",
      discount: "15000.00",
      total: "142500.00",
    });
    expect(usdThermal.itemBlocks?.[0]?.quantityPrice).toBe("10 × $10");
    expect(usdThermal.itemBlocks?.[0]?.total).toBe("$100");
    expect(JSON.stringify(usdThermal.itemBlocks)).not.toContain("$150,000");
    expect(usdThermal.totals?.find((t) => t.label === "الضريبة")?.value).toBe("$5");
    expect(usdThermal.totals?.find((t) => t.label === "إجمالي الأمر")?.value).toBe("$95");

    const hiddenThermal = buildPurchaseOrderThermalDoc({
      orderNumber: "PO-HIDDEN-1",
      date: "28/12/2026",
      statusLabel: "مؤكّد",
      supplierName: "مورد",
      agreedCurrency: "USD",
      usdTotal: "95.00",
      total: null,
      items: [{ name: "كرتون أقلام", unitName: "كرتون", quantity: 4, usdUnitPrice: "25", usdTotal: "100" }],
    });
    expect(hiddenThermal.totals).toBeUndefined();
    expect(JSON.stringify(hiddenThermal)).not.toContain("$95");
    expect(hiddenThermal.rows?.[0]).toEqual(["كرتون أقلام", "كرتون", "4"]);

    // USD A4 purchase order: subtotal = $100, discount = $10, tax = $15 => total = $105
    printPurchaseOrderDetailA4({
      order: {
        id: 7,
        poNumber: "PO-USD-A4",
        orderDate: "2026-12-28",
        status: "CONFIRMED",
        supplierName: "مورد الدولار",
        settlementType: "CREDIT",
        agreedCurrency: "USD",
        agreedRate: "1500",
        usdTotal: "105.00",
        usdInvoiceDiscount: "10.00",
        invoiceDiscount: "15000.00",
        subtotal: "150000.00",
        taxAmount: "22500.00",
        taxRatePercent: "16.67",
        total: "157500.00",
        paidAmount: "0.00",
        paidUsd: "0.00",
        linkedCashPaidAmount: "0.00",
        notes: null,
        shippingCost: "0",
        customsCost: "0",
        createdBy: 1,
        createdByName: "مدير",
        approvedByName: null,
        tender: null,
        paymentReceipts: [],
        items: [
          {
            productName: "حبر طابعة",
            variantName: null,
            color: null,
            size: null,
            variantKind: null,
            sku: "INK-1",
            barcode: null,
            unitName: "علبة",
            quantity: "10",
            unitPrice: "15000.00",
            total: "150000.00",
            usdUnitPrice: "10.00",
            usdTotal: "100.00",
          },
        ],
      } as any,
      statusLabel: "مؤكّد",
      costHidden: false,
      isUsd: true,
      cashSourceLabel: null,
      printedByName: "المشرف",
      parsedNotesText: null,
      settlement: {
        paidAmount: "0.00",
        returnedAmount: "0.00",
        invoiceTotalAmount: "105.00",
        remainingAmount: "105.00",
      } as any,
      settlementIqd: {
        paidAmount: "0.00",
        returnedAmount: "0.00",
        invoiceTotalAmount: "157500.00",
        remainingAmount: "157500.00",
      } as any,
      remainingText: "105.00",
    });
    const poA4Html = openedWindows.at(-1)?.html ?? "";
    // subtotal ($100.00) - discount ($10.00) + tax ($15.00) === $105.00
    expect(poA4Html).toContain("100.00");
    expect(poA4Html).toContain("10.00");
    expect(poA4Html).toContain("15.00");
    expect(poA4Html).toContain("105.00");

    // Purchases list row A4 helper: single reserved window + hideFinancials when total is null
    const beforeCount = openedWindows.length;
    await printPurchaseOrderA4(
      {
        purchases: {
          get: {
            fetch: async () => ({
              id: 88,
              poNumber: "PO-LIST-HIDE",
              orderDate: "2026-12-28",
              status: "CONFIRMED",
              supplierName: "مورد مقنع",
              settlementType: "CREDIT",
              agreedCurrency: "USD",
              agreedRate: null,
              usdTotal: null,
              usdInvoiceDiscount: null,
              invoiceDiscount: null,
              subtotal: null,
              taxAmount: null,
              taxRatePercent: null,
              total: null,
              paidAmount: null,
              paidUsd: null,
              linkedCashPaidAmount: "0.00",
              notes: null,
              shippingCost: null,
              customsCost: null,
              createdBy: 1,
              createdByName: "أمين مخزن",
              approvedByName: null,
              tender: null,
              legacyCashSource: null,
              paymentReceipts: [],
              items: [
                {
                  productName: "دفتر رسم",
                  variantName: null,
                  color: null,
                  size: null,
                  variantKind: null,
                  sku: "NB-1",
                  barcode: null,
                  unitName: "قطعة",
                  quantity: "5",
                  unitPrice: null,
                  total: null,
                  usdUnitPrice: null,
                  usdTotal: null,
                },
              ],
            }),
          },
        },
      } as any,
      88,
      { CONFIRMED: "مؤكّد" },
      "أمين المخزن",
    );
    expect(openedWindows.length).toBe(beforeCount + 1);
    const listHiddenHtml = openedWindows.at(-1)?.html ?? "";
    expect(listHiddenHtml).toContain("دفتر رسم");
    expect(listHiddenHtml).not.toContain("إجمالي أمر الشراء");
  });

  it("3. preserves per-invoice customer/financial parity in batch print and never burns first-print auth on mixed batches", async () => {
    const userId = 91;
    const firstAttempt = beginInvoicePrintAttempt(userId, 501, "A4", false);
    expect(hasPendingFirstInvoicePrint(userId, 501, "A4")).toBe(true);
    expect(hasPendingFirstInvoicePrint(userId, 502, "A4")).toBe(false);

    const requestPrintMut = vi.fn().mockResolvedValue({ authorized: true });
    const requestReprintMut = vi.fn().mockResolvedValue({ authorized: true });
    const fetchMock = vi.fn(async ({ invoiceId }: { invoiceId: number }) => ({
      id: invoiceId,
      invoiceNumber: `INV-${invoiceId}`,
      invoiceDate: "2026-12-28T10:00:00Z",
      branchId: 1,
      status: invoiceId === 501 ? "PARTIALLY_PAID" : "PAID",
      customerName: invoiceId === 501 ? "مكتبة النور" : "شركة دجلة",
      customerPhone: invoiceId === 501 ? "07701112233" : "07809998877",
      paymentMethod: "CASH",
      paymentMode: invoiceId === 501 ? "CREDIT" : "PREPAID",
      subtotal: "50000.00",
      discountAmount: "0.00",
      taxAmount: "0.00",
      total: "50000.00",
      paidAmount: invoiceId === 501 ? "20000.00" : "50000.00",
      returnedTotal: "0.00",
      heldDeliveryFee: invoiceId === 501 ? "5000.00" : "0.00",
      workOrderNumber: invoiceId === 501 ? "WO-88" : null,
      notes: null,
      salespersonName: "كاشير 1",
      payments: [],
      items: [
        {
          id: 1,
          productName: "دفتر 200 ورقة",
          unitName: "قطعة",
          quantity: "5",
          unitPrice: "10000.00",
          discountAmount: "0.00",
          total: "50000.00",
        },
      ],
    }));
    const fakeUtils = {
      sales: { get: { fetch: fetchMock } },
      client: {
        invoicePrinting: {
          requestPrint: { mutate: requestPrintMut },
          requestReprint: { mutate: requestReprintMut },
        },
      },
    } as any;

    // Mixed batch when user ONLY has canFirstPrint (canReprint=false) MUST NOT burn invoice 501's first-print!
    await printSelectedSalesInvoices({
      selectedIds: [501, 502],
      utils: fakeUtils,
      userId,
      canFirstPrint: true,
      canReprint: false,
    });
    expect(requestPrintMut).not.toHaveBeenCalled();
    expect(requestReprintMut).not.toHaveBeenCalled();
    expect(hasPendingFirstInvoicePrint(userId, 501, "A4")).toBe(true);

    // When user has BOTH canFirstPrint and canReprint: 501 routes to requestPrint (resuming pending attempt), 502 routes to requestReprint!
    await printSelectedSalesInvoices({
      selectedIds: [501, 502],
      utils: fakeUtils,
      userId,
      canFirstPrint: true,
      canReprint: true,
    });
    expect(requestPrintMut).toHaveBeenCalledTimes(1);
    expect(requestPrintMut).toHaveBeenCalledWith({
      invoiceId: 501,
      requestId: firstAttempt.requestId,
      purpose: "A4",
    });
    expect(requestReprintMut).toHaveBeenCalledTimes(1);
    expect(requestReprintMut).toHaveBeenCalledWith(
      expect.objectContaining({ invoiceId: 502, purpose: "A4" }),
    );

    const batchHtml = openedWindows.at(-1)?.html ?? "";
    expect(batchHtml).toContain("مكتبة النور");
    expect(batchHtml).toContain("07701112233");
    expect(batchHtml).toContain("شركة دجلة");
    expect(batchHtml).toContain("07809998877");
    expect(batchHtml).toContain("WO-88");
    // Remaining 30,000 preserved on cover & invoice 501
    expect(batchHtml).toContain("30,000");
    completeInvoicePrintAttempt(firstAttempt);
  });

  it("4. consumes reservePrintWindow without opening a duplicate popup in printVoucherA4, printExchangeSlipA4, and printQuotation", async () => {
    expect(reservePrintWindow()).toBe(true);
    expect(openedWindows).toHaveLength(1);
    await printVoucherA4({
      voucherNumber: "RV-77",
      direction: "IN",
      voucherDate: "2026-12-28",
      createdAt: "2026-12-28T10:00:00Z",
      amount: "25000",
      paymentMethod: "CASH",
      paymentMethodLabel: "نقدي",
      partyTypeLabel: "عميل",
      partyName: "عميل السند",
      description: "تسديد دفعة",
      approvalStatus: "APPROVED",
    });
    expect(openedWindows).toHaveLength(1);
    expect(openedWindows[0]?.html).toContain("RV-77");

    expect(reservePrintWindow()).toBe(true);
    expect(openedWindows).toHaveLength(2);
    await printExchangeSlipA4({
      txnNumber: "EX-88",
      type: "DEPOSIT",
      currency: "IQD",
      status: "ACTIVE",
      createdAt: "28/12/2026",
      houseName: "صيرفة بغداد",
      iqdAmount: "100000",
      usdAmount: "0",
      balanceIqdAfter: "100000",
      balanceUsdAfter: "0",
    });
    expect(openedWindows).toHaveLength(2);
    expect(openedWindows[1]?.html).toContain("EX-88");

    expect(reservePrintWindow()).toBe(true);
    expect(openedWindows).toHaveLength(3);
    await printQuotation({
      quoteNumber: "QUO-99",
      quoteDate: "28/12/2026",
      customerName: "عميل العرض",
      subtotal: "40000",
      total: "40000",
      items: [{ productName: "ورق A4", quantity: 5, unitPrice: "8000", total: "40000" }],
    });
    expect(openedWindows).toHaveLength(3);
    expect(openedWindows[2]?.html).toContain("QUO-99");
  });

  it("5. excludes DLV-FEE-* from goods paymentLegs, nets OUT refund receipts, and does not fabricate upfront COUNTER collection", () => {
    const source = {
      invoiceNumber: "INV-LEGS-1",
      invoiceDate: "2026-12-28T11:00:00Z",
      status: "PAID",
      paymentMethod: "MIXED",
      paymentMode: "PREPAID",
      subtotal: "40000.00",
      total: "40000.00",
      paidAmount: "40000.00",
      returnedTotal: "0.00",
      courierName: "مندوب",
      courierFee: "5000.00",
      courierFeeCollection: "COUNTER" as const,
      payments: [
        { id: 1, direction: "IN", status: "COMPLETED", paymentMethod: "CASH", amount: "35000.00", referenceNumber: null },
        { id: 2, direction: "OUT", status: "COMPLETED", paymentMethod: "CASH", amount: "10000.00", referenceNumber: "WO-EXCESS-REFUND" },
        { id: 3, direction: "IN", status: "COMPLETED", paymentMethod: "CARD", amount: "15000.00", referenceNumber: "POS-991" },
        { id: 4, direction: "IN", status: "COMPLETED", paymentMethod: "CASH", amount: "5000.00", referenceNumber: "DLV-FEE-INV-77" },
      ],
      items: [{ productName: "ملزمة", unitName: "قطعة", quantity: "1", unitPrice: "40000.00", total: "40000.00" }],
    };

    const a4Data = invoiceDetailPrintData(source as any, null);
    expect(a4Data.heldDeliveryFee).toBe("5000.00");
    expect(a4Data.paymentLegs).toEqual([
      { method: "نقدي", amount: "25000.00", reference: null },
      { method: "بطاقة", amount: "15000.00", reference: "POS-991" },
    ]);
    expect(JSON.stringify(a4Data.paymentLegs)).not.toContain("DLV-FEE-INV-77");

    const thermalData = invoiceToReceipt(source as any);
    expect(thermalData.paymentLegs).toEqual([
      { method: "نقدي", amount: "25000.00", reference: null },
      { method: "بطاقة", amount: "15000.00", reference: "POS-991" },
    ]);

    // Uncollected COUNTER invoice with absent heldDeliveryFee & absent payments: must NOT fabricate upfront collection
    const uncollectedCodCounter = {
      invoiceNumber: "INV-COD-UNCOLLECTED",
      invoiceDate: "2026-12-28T12:00:00Z",
      status: "UNPAID",
      paymentMode: "COD",
      subtotal: "30000.00",
      total: "30000.00",
      paidAmount: "0.00",
      returnedTotal: "0.00",
      courierName: "مندوب",
      courierFee: "5000.00",
      courierFeeCollection: "COUNTER" as const,
      items: [{ productName: "كتاب", unitName: "قطعة", quantity: "1", unitPrice: "30000.00", total: "30000.00" }],
    };
    const uncollectedReceipt = invoiceToReceipt(uncollectedCodCounter as any);
    expect(uncollectedReceipt.paymentMethod).toBe("الدفع عند الاستلام");
    const uncollectedThermalHtml = buildBrowserReceiptHtml(uncollectedReceipt);
    expect(uncollectedThermalHtml).not.toContain("إجمالي المقبوض من العميل (شاملاً التوصيل)");
    const uncollectedA4Html = buildSalesInvoiceV2Html(
      invoiceDetailPrintData(uncollectedCodCounter as any, null) as any,
    );
    expect(uncollectedA4Html).not.toContain("إجمالي المقبوض من العميل (شاملاً التوصيل)");

    // Book-reversal pairs (REVERSED IN + COMPLETED OUT CANCEL-VCH-* / CORR-REV-*) must NOT double-subtract valid COMPLETED legs
    const withCancelledVoucherPair = {
      ...source,
      paidAmount: "50000.00",
      total: "50000.00",
      subtotal: "50000.00",
      payments: [
        { id: 10, direction: "IN", status: "COMPLETED", paymentMethod: "CASH", amount: "35000.00", referenceNumber: null },
        { id: 11, direction: "IN", status: "COMPLETED", paymentMethod: "CARD", amount: "15000.00", referenceNumber: "POS-222" },
        { id: 20, direction: "IN", status: "REVERSED", paymentMethod: "CASH", amount: "35000.00", referenceNumber: "VCH-20" },
        { id: 21, direction: "OUT", status: "COMPLETED", paymentMethod: "CASH", amount: "35000.00", referenceNumber: "CANCEL-VCH-20" },
        { id: 30, direction: "IN", status: "REVERSED", paymentMethod: "CARD", amount: "15000.00", referenceNumber: "POS-OLD" },
        { id: 31, direction: "OUT", status: "COMPLETED", paymentMethod: "CARD", amount: "15000.00", referenceNumber: "CORR-REV-30" },
      ],
    };
    const bookRevData = invoiceDetailPrintData(withCancelledVoucherPair as any, null);
    expect(bookRevData.paymentLegs).toEqual([
      { method: "نقدي", amount: "35000.00", reference: null },
      { method: "بطاقة", amount: "15000.00", reference: "POS-222" },
    ]);
  });

  it("6. gates cash drawer accurately for TELECOM, EXCHANGE, and COD cash vs card heldDeliveryFee", () => {
    const base = {
      receiptNumber: "INV-DRW-1",
      date: "28/12/2026",
      items: [],
      subtotal: "10000",
      total: "10000",
      paid: "10000",
    };
    expect(receiptHasCashTender({ ...base, paymentMethod: "TELECOM" })).toBe(false);
    expect(receiptHasCashTender({ ...base, paymentMethod: "رصيد" })).toBe(false);
    expect(receiptHasCashTender({ ...base, paymentMethod: "EXCHANGE" })).toBe(false);
    expect(receiptHasCashTender({ ...base, paymentMethod: "صيرفة" })).toBe(false);
    expect(receiptHasCashTender({ ...base, paymentMethod: "نقدي" })).toBe(true);

    // COD goods (paid === 0) with cash heldDeliveryFee at counter => opens drawer
    expect(
      receiptHasCashTender({
        ...base,
        paid: "0",
        paymentMode: "COD",
        paymentMethod: "الدفع عند الاستلام",
        heldDeliveryFee: "5000.00",
        heldDeliveryFeeMethod: "CASH",
      }),
    ).toBe(true);
    // COD goods (paid === 0) with CARD heldDeliveryFee => does NOT open drawer
    expect(
      receiptHasCashTender({
        ...base,
        paid: "0",
        paymentMode: "COD",
        paymentMethod: "الدفع عند الاستلام",
        heldDeliveryFee: "5000.00",
        heldDeliveryFeeMethod: "CARD",
      }),
    ).toBe(false);
  });

  it("7. gates governance/void signatures on gifts & payslips and enforces hideFinancials on SalesInvoiceV2 & QuotationV2", () => {
    printGiftVoucherA4({
      giftNumber: "GFT-DRAFT-1",
      direction: "OUT",
      createdAt: "28/12/2026",
      status: "PENDING_APPROVAL",
      statusLabel: 'بانتظار الاعتماد <img src=x onerror=alert(1)>',
      partyName: "زبون",
      lines: [{ productName: "قلم", unit: "قطعة", quantity: 1 }],
    });
    const draftGiftHtml = openedWindows.at(-1)?.html ?? "";
    expect(draftGiftHtml).toContain("بانتظار الاعتماد");
    expect(draftGiftHtml).not.toContain("<img src=x");
    expect(draftGiftHtml).toContain("&lt;img src=x onerror=alert(1)&gt;");
    expect(draftGiftHtml).not.toContain("العميل / المُستلِم");

    printGiftVoucherA4({
      giftNumber: "GFT-OK-1",
      direction: "OUT",
      createdAt: "28/12/2026",
      status: "APPROVED",
      partyName: "زبون",
      lines: [{ productName: "قلم", unit: "قطعة", quantity: 1 }],
    });
    expect(openedWindows.at(-1)?.html ?? "").toContain("العميل / المُستلِم");

    const unpaidPayslipThermal = buildPayslipThermalDoc({
      runId: 5,
      period: "2026-12",
      employeeId: 9,
      employeeName: "موظف",
      statusLabel: "معتمد",
      payTypeLabel: "شهري",
      gross: "500000",
      overtime: "0",
      commission: "0",
      deductions: "0",
      net: "500000",
      paidAt: null,
    });
    expect(unpaidPayslipThermal.footer).toContain("مسودة / غير مصروف — لا يُعدّ إقرار استلام");
    const unpaidPayslipHtml = renderPayslipHtml({
      runId: 5,
      period: "2026-12",
      employeeId: 9,
      employeeName: "موظف",
      statusLabel: "معتمد",
      payTypeLabel: "شهري",
      gross: "500000",
      overtime: "0",
      commission: "0",
      deductions: "0",
      net: "500000",
      paidAt: null,
    });
    expect(unpaidPayslipHtml).toContain("مسودة / غير مصروف — لا يُعدّ إقرار استلام");
    expect(unpaidPayslipHtml).not.toContain("توقيع الموظف (استلمت)");

    // v2 zero-net settled payslip (paidAmount = "0.00", settlementEvidenceVersion = 2) renders settled signature
    const zeroSettledHtml = renderPayslipHtml({
      runId: 6,
      period: "2026-12",
      employeeId: 9,
      employeeName: "موظف",
      statusLabel: "معتمد",
      payTypeLabel: "شهري",
      gross: "300000",
      overtime: "0",
      commission: "0",
      deductions: "300000",
      advanceDeduction: "300000",
      net: "0",
      paidAmount: "0.00",
      settlementEvidenceVersion: 2,
      paidAt: null,
    });
    expect(zeroSettledHtml).toContain("توقيع الموظف (مسوّى)");
    expect(zeroSettledHtml).not.toContain("مسودة / غير مصروف");

    const hiddenSalesHtml = buildSalesInvoiceV2Html({
      invoiceNumber: "INV-HIDE-1",
      hideFinancials: true,
      subtotal: "99000",
      total: "99000",
      paidAmount: "99000",
      items: [{ productName: "منتج سري السعر", unitName: "قطعة", quantity: 3, unitPrice: "33000", total: "99000" }],
    });
    expect(hiddenSalesHtml).toContain("منتج سري السعر");
    expect(hiddenSalesHtml).not.toContain("99,000");
    expect(hiddenSalesHtml).not.toContain("33,000");
    expect(hiddenSalesHtml).not.toContain("تسعة وتسعون");

    printQuotationV2({
      quoteNumber: "QUO-HIDE-1",
      hideFinancials: true,
      subtotal: "88000",
      total: "88000",
      items: [{ productName: "بند عرض", unitName: "قطعة", quantity: 2, unitPrice: "44000", total: "88000" }],
    });
    const hiddenQuoteHtml = openedWindows.at(-1)?.html ?? "";
    expect(hiddenQuoteHtml).toContain("بند عرض");
    expect(hiddenQuoteHtml).not.toContain("88,000");
    expect(hiddenQuoteHtml).not.toContain("44,000");
    expect(hiddenQuoteHtml).not.toContain("ثمانية وثمانون");
    expect(hiddenQuoteHtml).not.toContain("المبلغ كتابةً");

    // Expense print deduplicates auditFocus label even if caller passes it in filterLabels
    printExpenseRows([], "الفرع: الرئيسي · استثناء: بلا شرح", {
      auditFocus: "DESCRIPTION",
      auditOnly: false,
    });
    const expenseHtml = openedWindows.at(-1)?.html ?? "";
    expect(expenseHtml.match(/استثناء: بلا شرح/g)?.length).toBe(1);
  });

  it("8. enforces 1:1 Studio <-> HTML <-> Raster parity (showPhones, LRI #number, 100% widths, no duplicate unit, shiftOpenToCanvas <= 740px)", async () => {
    const def = defaultPrintDesignConfig();
    const footerNoPhones = pageFooter(undefined, {
      surfaceDesign: {
        ...def.a4,
        showPhones: false,
        customPhonesText: "07700001111",
      },
    });
    expect(footerNoPhones).not.toContain("07700001111");
    expect(footerNoPhones).not.toContain("07838666999");

    const metaHtml = receiptMetaGridHtml(
      {
        receiptNumber: "1050",
        date: "28/12/2026",
        shiftId: 44,
        items: [],
        subtotal: "1000",
        total: "1000",
      },
      def.thermal80,
    );
    expect(metaHtml).toContain("\u2066#1050\u2069");
    expect(metaHtml).toContain("\u2066#44\u2069");

    // Enable showBarcodeCol + showUnitCol + showIndexCol => widths still sum strictly to 100% and unit is not duplicated
    setActivePrintDesign(
      {
        ...def,
        thermal80: {
          ...def.thermal80,
          showIndexCol: true,
          showUnitCol: true,
          showBarcodeCol: true,
          showPriceCol: true,
        },
      },
      { broadcast: false },
    );
    const receipt = invoiceToReceipt({
      invoiceNumber: "INV-UNIT-1",
      invoiceDate: "2026-12-28T10:00:00Z",
      subtotal: "12000",
      total: "12000",
      paidAmount: "12000",
      items: [
        {
          productName: "أقلام رصاص",
          unitName: "درزن",
          sku: "PEN-DZ-12",
          quantity: "2",
          unitPrice: "6000",
          total: "12000",
        },
      ],
    });
    const receiptHtml = buildBrowserReceiptHtml(receipt);
    const doc = new DOMParser().parseFromString(receiptHtml, "text/html");
    const itemTable = Array.from(doc.querySelectorAll("table")).find((t) =>
      Array.from(t.querySelectorAll("th")).some((th) => th.textContent?.includes("الباركود")),
    )!;
    expect(itemTable).toBeTruthy();
    const thWidths = Array.from(itemTable.querySelectorAll("th")).map((th) =>
      Number.parseInt(th.style.width, 10),
    );
    expect(thWidths.reduce((a, b) => a + b, 0)).toBe(100);
    const firstRowCells = Array.from(itemTable.querySelectorAll("tbody tr td")).map(
      (td) => td.textContent?.trim() ?? "",
    );
    // Name cell must NOT also contain "(درزن)" when the dedicated unit column is shown
    const nameCell = firstRowCells.find((txt) => txt.includes("أقلام رصاص")) ?? "";
    expect(nameCell).not.toContain("(درزن)");
    expect(firstRowCells).toContain("درزن");
    expect(firstRowCells).toContain("PEN-DZ-12");

    // Reset to default and verify shiftOpenToCanvas <= 740px and no 07838666999 marketing phone
    setActivePrintDesign(def, { broadcast: false });
    const drawnTexts: string[] = [];
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(
      () =>
        ({
          fillStyle: "#000",
          strokeStyle: "#000",
          lineWidth: 1,
          font: "16px Cairo",
          textAlign: "right",
          textBaseline: "alphabetic",
          direction: "rtl",
          fillRect: vi.fn(),
          strokeRect: vi.fn(),
          beginPath: vi.fn(),
          closePath: vi.fn(),
          moveTo: vi.fn(),
          lineTo: vi.fn(),
          arcTo: vi.fn(),
          fill: vi.fn(),
          clip: vi.fn(),
          stroke: vi.fn(),
          setLineDash: vi.fn(),
          save: vi.fn(),
          restore: vi.fn(),
          drawImage: vi.fn(),
          measureText: (txt: string) => ({ width: txt.length * 7 }),
          fillText: (txt: string) => {
            drawnTexts.push(String(txt));
          },
          getImageData: (_x: number, _y: number, w: number, h: number) => ({
            width: w,
            height: h,
            data: new Uint8ClampedArray(w * h * 4),
          }),
        }) as unknown as CanvasRenderingContext2D,
    );

    const defaultShiftOpen = await shiftOpenToCanvas({
      shiftId: 55,
      openedAt: new Date("2026-12-28T07:00:00Z"),
      cashierName: "حيدر",
      branchName: "الرئيسي",
      openingBalance: 100000,
    });
    expect(defaultShiftOpen).not.toBeNull();
    expect(defaultShiftOpen!.height).toBeLessThanOrEqual(740);
    expect(drawnTexts.join(" ")).not.toContain("07838666999");
    expect(drawnTexts.join(" ")).toContain("#55");

    // Hiding showShift, showCashier, and signatures in shDesign omits them on shiftOpenToCanvas
    drawnTexts.length = 0;
    setActivePrintDesign(
      {
        ...def,
        shiftClose80: {
          ...def.shiftClose80,
          showShift: false,
          showCashier: false,
          showPhones: true,
          customPhonesText: "07712345678",
          blocks: [
            ...def.shiftClose80.blocks.filter((b) => b.kind !== "signatures"),
            {
              id: "signatures",
              kind: "signatures" as const,
              label: "التوقيعات",
              visible: false,
              align: "center" as const,
            },
          ],
        },
      },
      { broadcast: false },
    );
    await shiftOpenToCanvas({
      shiftId: 55,
      openedAt: new Date("2026-12-28T07:00:00Z"),
      cashierName: "حيدر",
      branchName: "الرئيسي",
      openingBalance: 100000,
    });
    const toggledShiftText = drawnTexts.join(" ");
    expect(toggledShiftText).not.toContain("#55");
    expect(toggledShiftText).not.toContain("حيدر");
    expect(toggledShiftText).not.toContain("توقيع الكاشير");
    expect(toggledShiftText).toContain("07712345678");
  });
});
