import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { buildBrowserReceiptHtml } from "../receiptLayoutHtml";
import { receiptToCanvas } from "../receiptRaster";
import { invoiceToReceipt } from "../invoiceReceipt";
import { invoiceDetailPrintData } from "../invoiceDetailPrintData";
import { buildSalesInvoiceV2Html } from "../printTemplatesV2";
import { formatArabicMoneyWords } from "../tafqit";
import { ReceiptOverlay as PosReceiptOverlay } from "@/components/pos/ReceiptOverlay";
import { ReceiptOverlay as ReceptionReceiptOverlay } from "@/components/reception/ReceiptOverlay";
import { InvoiceHeaderCard } from "@/components/invoice/InvoiceHeaderCard";
import type { InvoiceDetailData } from "@/components/invoice/InvoiceDetailComponents";
import { D, round2 } from "@/lib/money";
import { POS_COLORS } from "@/components/pos/posShared";
import { buildPrintPosReceipt } from "@/components/print-pos/printPosReceipt";
import { restorePosReceiptContextFromPreflightIntent } from "@/components/pos/usePOSOfflineCapture";
import type { SavedCheckout } from "@/components/pos/useCashierExtraCharges";
import { paymentMethodLabel } from "@/lib/paymentMethod";
import { resolvePrintFontStack } from "@shared/printDesignConfig";
import { resolvePrintedExtraChargesTotals, type InvoiceExtraChargesSummary } from "@shared/checkoutCharges";

beforeAll(() => {
  (globalThis as Record<string, unknown>).React = React;
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function setupCanvasFixture() {
  const text: Array<{ value: string; x: number; y: number; font: string }> = [];
  const rules: Array<{ lineWidth: number }> = [];
  const context = {
    save: vi.fn(),
    restore: vi.fn(),
    fillRect: vi.fn(),
    drawImage: vi.fn(),
    fillText: vi.fn((value: string, x: number, y: number) =>
      text.push({ value: String(value), x, y, font: context.font }),
    ),
    setLineDash: vi.fn(),
    beginPath: vi.fn(),
    moveTo: vi.fn(),
    lineTo: vi.fn(),
    stroke: vi.fn(() => rules.push({ lineWidth: context.lineWidth })),
    arcTo: vi.fn(),
    closePath: vi.fn(),
    measureText: (s: string) => ({ width: s.length * 10 }),
    fillStyle: "",
    strokeStyle: "",
    lineWidth: 1,
    textAlign: "start",
    font: "",
    textBaseline: "alphabetic",
    direction: "rtl",
  };
  const canvas = { width: 0, height: 0, getContext: () => context };
  vi.stubGlobal("document", {
    fonts: { load: () => Promise.resolve([]) },
    createElement: () => canvas,
  });
  vi.stubGlobal(
    "Image",
    class {
      onload: (() => void) | null = null;
      set src(_value: string) {
        queueMicrotask(() => this.onload?.());
      }
    },
  );
  return { canvas, context, text, rules };
}

function decodeHtmlEntities(raw: string): string {
  return raw
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'");
}

function stripTagsToText(fragment: string): string {
  return decodeHtmlEntities(
    fragment
      .replace(/<style[\s\S]*?<\/style>/gi, " ")
      .replace(/<script[\s\S]*?<\/script>/gi, " ")
      .replace(/<[^>]+>/g, " "),
  )
    .replace(/\s+/g, " ")
    .trim();
}

function htmlSpacedText(html: string): string {
  return stripTagsToText(html);
}

function htmlTablePairs(html: string): Array<[string, string]> {
  const cleaned = html
    .replace(/<style[\s\S]*?<\/style>/gi, "")
    .replace(/<script[\s\S]*?<\/script>/gi, "");
  const pairs: Array<[string, string]> = [];
  const trRegex = /<tr\b[^>]*>([\s\S]*?)<\/tr>/gi;
  let trMatch: RegExpExecArray | null;
  while ((trMatch = trRegex.exec(cleaned)) !== null) {
    const rowHtml = trMatch[1] ?? "";
    const cells: string[] = [];
    const tdRegex = /<td\b[^>]*>([\s\S]*?)<\/td>/gi;
    let tdMatch: RegExpExecArray | null;
    while ((tdMatch = tdRegex.exec(rowHtml)) !== null) {
      cells.push(stripTagsToText(tdMatch[1] ?? ""));
    }
    if (cells.length === 2) {
      pairs.push([cells[0]!, cells[1]!]);
    }
  }
  return pairs;
}

const REMOVED_INTERMEDIATE_TOTAL_LABEL = ["الإجمالي الشامل", "مع الأجور"].join(" ");

describe("Extra Charges Unified Grand Total across Thermal Raster & Browser 80mm HTML", () => {
  const sampleExtra: InvoiceExtraChargesSummary = {
    total: "3000.00",
    lines: [
      { description: "تغليف هدايا فاخر", amount: "2000.00" },
      { description: "أجر معتمد CHG-15", amount: "1000.00" },
    ],
    payments: [{ method: "CASH", amount: "3000.00", reference: null, paymentIndex: 0 }],
  };

  it("preserves backward-compatible labels when extraCharges is absent while enlarging Grand Total", async () => {
    const fixture = setupCanvasFixture();
    const plainData = {
      receiptNumber: "INV-PLAIN-1",
      date: "08/12/2026",
      time: "14:00",
      items: [{ name: "دفتر ملاحظات", quantity: 1, price: "10000", total: "10000" }],
      subtotal: "10000",
      total: "10000",
      paid: "10000",
      paymentMethod: "نقدي",
    };

    await receiptToCanvas(plainData);
    const rasterStrings = fixture.text.map((t) => t.value);
    // Plain receipt with subtotal == total omits duplicate subtotal line while keeping Grand Total
    expect(rasterStrings).not.toContain("المجموع:");
    expect(rasterStrings).not.toContain("مجموع الأصناف:");
    expect(rasterStrings).toContain("الإجمالي:");
    const grandValEntry = fixture.text.find((t) => t.value === "10,000 د.ع");
    expect(grandValEntry?.font).toBe(`900 38px ${resolvePrintFontStack("cairo")}`);
    expect(fixture.rules.some((r) => r.lineWidth === 2)).toBe(true);

    const html = buildBrowserReceiptHtml(plainData);
    expect(htmlTablePairs(html)).not.toContainEqual(["المجموع", "10,000"]);
    expect(html).not.toContain("مجموع الأصناف");
    expect(html).toContain("font-size: 18.5px; font-weight: 900;");

    const discountedHtml = buildBrowserReceiptHtml({ ...plainData, discount: "1000", total: "9000", paid: "9000" });
    expect(htmlTablePairs(discountedHtml)).toContainEqual(["المجموع", "10,000"]);
  });

  it("renders combined Grand Total, combined Paid, breakdown, and tafqit on full cash sale without duplicate intermediate row", async () => {
    const fixture = setupCanvasFixture();
    const receiptData = {
      receiptNumber: "INV-CASH-EX-1",
      date: "08/12/2026",
      time: "14:15",
      items: [{ name: "طقم أقلام", quantity: 2, price: "5000", total: "10000" }],
      subtotal: "10000",
      total: "10000",
      paid: "10000",
      paymentMethod: "نقدي",
      extraCharges: sampleExtra,
    };

    await receiptToCanvas(receiptData);
    const rasterContent = fixture.text.map((t) => t.value).join(" ");
    expect(rasterContent).toContain("مجموع الأصناف:");
    expect(rasterContent).toContain("• تغليف هدايا فاخر:");
    expect(rasterContent).toContain("• أجر معتمد CHG-15:");
    expect(rasterContent).toContain("إجمالي الأجور الإضافية:");
    expect(rasterContent).toContain("3,000 د.ع");
    expect(rasterContent).not.toContain("+3,000 د.ع");
    expect(rasterContent).not.toContain(REMOVED_INTERMEDIATE_TOTAL_LABEL);
    expect(rasterContent).toContain("الإجمالي النهائي:");

    const grandEntry = fixture.text.find((t) => t.value === "13,000 د.ع");
    expect(grandEntry).toBeDefined();
    expect(grandEntry!.font).toBe(`900 38px ${resolvePrintFontStack("cairo")}`);
    expect(rasterContent).toContain(formatArabicMoneyWords("13000.00"));

    const paidIdx = fixture.text.findIndex((t) => t.value === "المدفوع:");
    expect(paidIdx).toBeGreaterThan(-1);
    expect(fixture.text[paidIdx + 1]?.value).toBe("13,000");

    const html = buildBrowserReceiptHtml(receiptData);
    const pairs = htmlTablePairs(html);
    const text = htmlSpacedText(html);
    expect(text).not.toContain(REMOVED_INTERMEDIATE_TOTAL_LABEL);
    expect(pairs).toContainEqual(["مجموع الأصناف", "10,000"]);
    expect(pairs).toContainEqual(["• تغليف هدايا فاخر", "2,000"]);
    expect(pairs).toContainEqual(["• أجر معتمد CHG-15", "1,000"]);
    expect(pairs).toContainEqual(["إجمالي الأجور الإضافية", "3,000 د.ع"]);
    expect(pairs).toContainEqual(["الإجمالي النهائي", "13,000 د.ع"]);
    expect(pairs).toContainEqual(["المبلغ المدفوع", "13,000"]);
    expect(text).toContain(formatArabicMoneyWords("13000.00"));
    expect(html).toContain("padding: 2.2mm 1.8mm; font-size: 18.5px; font-weight: 900;");
  });

  it("handles cash with change accurately (combined tendered vs combined total)", async () => {
    const fixture = setupCanvasFixture();
    // Goods = 10,000, Extra = 3,000 (Combined = 13,000). Customer tendered 15,000 -> goods tender = 12,000, change = 2,000.
    const receiptData = {
      receiptNumber: "INV-CHANGE-EX",
      date: "08/12/2026",
      items: [{ name: "كتاب", quantity: 1, price: "10000", total: "10000" }],
      subtotal: "10000",
      total: "10000",
      paid: "12000",
      change: "2000",
      paymentMethod: "نقدي",
      extraCharges: sampleExtra,
    };

    await receiptToCanvas(receiptData);
    const rasterContent = fixture.text.map((t) => t.value).join(" ");
    expect(rasterContent).toContain("13,000 د.ع");
    expect(rasterContent).toContain("15,000");
    expect(rasterContent).toContain("2,000");

    const pairs = htmlTablePairs(buildBrowserReceiptHtml(receiptData));
    expect(pairs).toContainEqual(["الإجمالي النهائي", "13,000 د.ع"]);
    expect(pairs).toContainEqual(["المبلغ المدفوع", "15,000"]);
    expect(pairs).toContainEqual(["المبلغ المتبقي (الفكة)", "2,000"]);
  });

  it("merges split paymentLegs with extraCharges.payments across thermal raster and HTML", async () => {
    const fixture = setupCanvasFixture();
    const splitReceipt = {
      receiptNumber: "INV-SPLIT-EX",
      date: "08/12/2026",
      items: [{ name: "قرطاسية", quantity: 1, price: "10000", total: "10000" }],
      subtotal: "10000",
      total: "10000",
      paid: "10000",
      paymentMethod: "مختلطة",
      paymentLegs: [
        { method: "نقدي", amount: "4000.00", reference: null },
        { method: "بطاقة", amount: "6000.00", reference: "POS-7711" },
      ],
      extraCharges: sampleExtra, // +3,000 CASH on paymentIndex 0 -> cash leg becomes 7,000!
    };

    await receiptToCanvas(splitReceipt);
    const rasterContent = fixture.text.map((t) => t.value).join(" ");
    expect(rasterContent).toContain("13,000 د.ع");
    expect(rasterContent).toContain("7,000");
    expect(rasterContent).toContain("6,000");
    expect(rasterContent).toContain("POS-7711");

    const html = buildBrowserReceiptHtml(splitReceipt);
    const pairs = htmlTablePairs(html);
    expect(pairs).toContainEqual(["الإجمالي النهائي", "13,000 د.ع"]);
    expect(pairs).toContainEqual(["• نقدي", "7,000"]);
    expect(pairs).toContainEqual(["• بطاقة (POS-7711)", "6,000"]);
    expect(pairs).toContainEqual(["المبلغ المدفوع", "13,000"]);
    expect(html).toContain("/visa-mastercard.png");
  });

  it("keeps COD and courier collection strictly on unpaid goods + courier fee without double-charging extraCharges", async () => {
    const fixture = setupCanvasFixture();
    // Goods = 20,000 unpaid COD, Courier fee = 5,000 (COURIER), Extra charges = 3,000 paid upfront in CASH!
    const codReceipt = {
      receiptNumber: "INV-COD-EX",
      date: "08/12/2026",
      items: [{ name: "حقيبة ظهر", quantity: 1, price: "20000", total: "20000" }],
      subtotal: "20000",
      total: "20000",
      paid: "0",
      credit: "20000",
      paymentMode: "COD",
      paymentMethod: "دفع عند الاستلام (COD)",
      delivery: {
        partyName: "شركة البراق",
        fee: "5000",
        feeCollection: "COURIER" as const,
        address: "بغداد — المنصور",
      },
      extraCharges: {
        total: "3000.00",
        lines: [{ description: "تغليف مقوى", amount: "3000.00" }],
        payments: [{ method: "CASH", amount: "3000.00" }],
      },
    };

    await receiptToCanvas(codReceipt);
    const rasterContent = fixture.text.map((t) => t.value).join(" ");
    expect(rasterContent).toContain("الإجمالي النهائي:");
    expect(rasterContent).toContain("23,000 د.ع");

    const paidIdx = fixture.text.findIndex((t) => t.value === "المدفوع:");
    expect(paidIdx).toBeGreaterThan(-1);
    expect(fixture.text[paidIdx + 1]?.value).toBe("3,000");

    const codIdx = fixture.text.findIndex((t) => t.value === "متبقي الفاتورة (قبل التوصيل):");
    expect(codIdx).toBeGreaterThan(-1);
    expect(fixture.text[codIdx + 1]?.value).toBe("20,000 د.ع");

    // Courier collects 20,000 + 5,000 = 25,000 (NEVER 28,000!)
    expect(rasterContent).toContain("المطلوب عند الاستلام شاملاً التوصيل:");
    expect(rasterContent).toContain("25,000 د.ع");
    expect(rasterContent).toContain("(متبقي الفاتورة: 20,000 + أجرة التوصيل: 5,000)");
    expect(rasterContent).not.toContain("28,000");

    const html = buildBrowserReceiptHtml(codReceipt);
    const pairs = htmlTablePairs(html);
    const text = htmlSpacedText(html);
    expect(pairs).toContainEqual(["الإجمالي النهائي", "23,000 د.ع"]);
    expect(pairs).toContainEqual(["المبلغ المدفوع", "3,000"]);
    expect(pairs).toContainEqual(["متبقي الفاتورة (قبل التوصيل)", "20,000 د.ع"]);
    expect(pairs).toContainEqual(["المطلوب عند الاستلام شاملاً التوصيل", "25,000 د.ع"]);
    expect(text).not.toContain("28,000");
    expect(pairs).toContainEqual(["طريقة الدفع", "نقدي · الدفع عند الاستلام"]);
  });

  it("computes revised Current Total and tafqit accurately after partial return", async () => {
    const fixture = setupCanvasFixture();
    // Goods original = 20,000, returned = 5,000 -> goodsCurrent = 15,000.
    // Extra original = 3,000, refunded = 1,000 -> extraNetActive = 2,000.
    // Combined original = 23,000, Combined current = 17,000.
    const revisedReceipt = {
      receiptNumber: "INV-REV-EX",
      date: "08/12/2026",
      items: [{ name: "موسوعة علمية", quantity: 1, price: "20000", total: "20000" }],
      subtotal: "20000",
      total: "20000",
      returnedTotal: "5000",
      currentTotal: "15000",
      remainingAmount: "0",
      paid: "20000",
      paymentMethod: "نقدي",
      extraCharges: {
        total: "3000.00",
        refundedTotal: "1000.00",
        lines: [{ description: "تجليد حراري", amount: "3000.00" }],
      },
    };

    await receiptToCanvas(revisedReceipt);
    const rasterContent = fixture.text.map((t) => t.value).join(" ");
    expect(rasterContent).toContain("الإجمالي الأصلي:");
    expect(rasterContent).toContain("23,000 د.ع");
    expect(rasterContent).toContain("القيمة الحالية:");
    expect(rasterContent).toContain("17,000");
    expect(rasterContent).toContain(formatArabicMoneyWords("17000.00"));

    const html = buildBrowserReceiptHtml(revisedReceipt);
    const pairs = htmlTablePairs(html);
    const text = htmlSpacedText(html);
    expect(pairs).toContainEqual(["الإجمالي الأصلي", "23,000 د.ع"]);
    expect(pairs).toContainEqual(["القيمة الحالية للفاتورة", "17,000"]);
    expect(text).toContain(formatArabicMoneyWords("17000.00"));
  });

  it("wraps ultra-large Grand Total digits onto a dedicated 38px line on thermal raster so label and amount never overlap", async () => {
    const fixture = setupCanvasFixture();
    fixture.context.measureText = (s: string) => ({ width: s.length * 24 });
    await receiptToCanvas({
      receiptNumber: "INV-BIG-EX",
      date: "08/12/2026",
      items: [{ name: "تجهيز مطبعة", quantity: 1, price: "950000000", total: "950000000" }],
      subtotal: "950000000",
      total: "950000000",
      paid: "950000000",
      paymentMethod: "نقدي",
      extraCharges: {
        total: "50000000",
        lines: [{ description: "نقل ونصب", amount: "50000000" }],
      },
    });

    const labelCalls = fixture.text.filter((t) => t.value === "الإجمالي النهائي:");
    const valCalls = fixture.text.filter((t) => t.value === "1,000,000,000 د.ع");
    expect(labelCalls.length).toBeGreaterThan(0);
    expect(valCalls.length).toBeGreaterThan(0);
    expect(valCalls[0]!.font).toBe(`900 38px ${resolvePrintFontStack("cairo")}`);
    expect(valCalls[0]!.y).toBe(labelCalls[0]!.y + 42);
  });
});

describe("A4 Sales Invoice & Reprint Converters (invoiceToReceipt / invoiceDetailPrintData / buildSalesInvoiceV2Html)", () => {
  const savedInvoiceWithExtras = {
    id: 501,
    invoiceNumber: "INV-A4-EX-501",
    invoiceDate: new Date("2026-12-08T10:30:00.000Z"),
    status: "CONFIRMED" as const,
    customerName: "شركة النور",
    customerPhone: "07701234567",
    customerAddress: "بغداد — الكرادة",
    customerId: 77,
    customerBalance: "20000.00",
    salespersonName: "أحمد",
    paymentMethod: null,
    paymentMode: "COD" as const,
    subtotal: "20000.00",
    discountAmount: "0.00",
    taxAmount: "0.00",
    taxRatePercent: "0",
    total: "20000.00",
    paidAmount: "0.00",
    returnedTotal: "0.00",
    courierName: "شركة البراق",
    courierFee: "5000.00",
    courierFeeCollection: "COURIER" as const,
    consignmentStatus: "DISPATCHED" as const,
    extraCharges: {
      total: "3000.00",
      lines: [{ description: "تغليف خاص", amount: "3000.00" }],
      payments: [{ method: "CARD", amount: "3000.00", reference: "CARD-881" }],
    },
    items: [
      {
        productName: "لوحة فنية",
        unitName: "قطعة",
        quantity: "1",
        unitPrice: "20000.00",
        total: "20000.00",
      },
    ],
  };

  it("forwards extraCharges through invoiceToReceipt for thermal reprints", () => {
    const reprinted = invoiceToReceipt(savedInvoiceWithExtras);
    expect(reprinted.extraCharges).toEqual({
      ...savedInvoiceWithExtras.extraCharges,
      paidAmount: "3000.00",
      unpaidAmount: "0.00",
    });

    const html = buildBrowserReceiptHtml(reprinted);
    const pairs = htmlTablePairs(html);
    expect(pairs).toContainEqual(["• تغليف خاص", "3,000"]);
    expect(pairs).toContainEqual(["الإجمالي النهائي", "23,000 د.ع"]);
    expect(pairs).toContainEqual(["المبلغ المدفوع", "3,000"]);
    expect(pairs).toContainEqual(["متبقي الفاتورة (قبل التوصيل)", "20,000 د.ع"]);
    expect(pairs).toContainEqual(["المطلوب عند الاستلام شاملاً التوصيل", "25,000 د.ع"]);
    expect(html).toContain("/visa-mastercard.png");
  });

  it("forwards extraCharges through invoiceDetailPrintData into buildSalesInvoiceV2Html with enlarged 21px Grand Total bar", () => {
    const printInput = invoiceDetailPrintData(savedInvoiceWithExtras, "TAX-999");
    expect(printInput.extraCharges).toEqual({
      ...savedInvoiceWithExtras.extraCharges,
      paidAmount: "3000.00",
      unpaidAmount: "0.00",
    });

    const a4Html = buildSalesInvoiceV2Html({
      ...printInput,
      currentTotal: printInput.currentTotal,
      returnedTotal: printInput.returnedTotal,
      remainingAmount: printInput.remainingAmount,
    });
    const text = htmlSpacedText(a4Html);

    // Enlarged 21px Grand Total bar in docHtml totalsBox
    expect(a4Html).toContain("font-size:21px;font-weight:900");
    expect(a4Html).toContain("padding:11px 14px");
    expect(a4Html).toContain("font-size:13.5px");

    // Extra charge breakdown + combined Grand Total = 23,000 + combined Paid = 3,000
    expect(text).toContain("أجور إضافية — تغليف خاص + 3,000");
    expect(text).toContain("الإجمالي المستحق 23,000 د.ع");
    expect(text).toContain("المدفوع 3,000");

    // Remaining and courier collection stay strictly on goods (20,000 remaining, 25,000 with courier fee)
    expect(text).toContain("المتبقّي 20,000");
    expect(text).toContain("المجموع النهائي (يدفعه الزبون شاملاً التوصيل) 25,000");
    expect(text).not.toContain("28,000");

    // Tafqit reflects combinedCurrentTotal (23,000) and payment method discloses COD instead of trailing em-dash
    expect(text).toContain(formatArabicMoneyWords("23000.00"));
    expect(text).toContain("بطاقة · دفع عند الاستلام");
    expect(text).not.toContain("· —");
    expect(a4Html).toContain("/visa-mastercard.png");

    // Full-credit thermal reprint (paymentMethod: null, paymentMode: "CREDIT") labels upfront extra charge + credit clearly
    const creditReprinted = invoiceToReceipt({
      ...savedInvoiceWithExtras,
      paymentMode: "CREDIT",
      courierName: null,
      courierFee: null,
    });
    const creditHtml = buildBrowserReceiptHtml(creditReprinted);
    expect(htmlSpacedText(creditHtml)).toContain("بطاقة · آجل");
  });

  it("filters out isExtraCharge receipts from sales.get payments in invoiceDetailPrintData & invoiceToReceipt so legs total 200 instead of 300", () => {
    const savedWithMixedReceipts = {
      id: 777,
      invoiceNumber: "INV-P2-777",
      invoiceDate: new Date("2026-12-09T12:00:00.000Z"),
      status: "PAID" as const,
      customerName: "عميل نقدي",
      paymentMethod: "CASH",
      paymentMode: "PREPAID" as const,
      subtotal: "100.00",
      discountAmount: "0.00",
      taxAmount: "0.00",
      taxRatePercent: "0",
      total: "100.00",
      paidAmount: "100.00",
      returnedTotal: "0.00",
      payments: [
        {
          id: 1,
          direction: "IN",
          status: "COMPLETED",
          amount: "100.00",
          paymentMethod: "CASH",
          referenceNumber: null,
          isExtraCharge: false,
        },
        {
          id: 2,
          direction: "IN",
          status: "COMPLETED",
          amount: "100.00",
          paymentMethod: "CASH",
          referenceNumber: null,
          isExtraCharge: true,
        },
      ],
      extraCharges: {
        total: "100.00",
        paidAmount: "100.00",
        unpaidAmount: "0.00",
        lines: [{ description: "تغليف", amount: "100.00" }],
        payments: [{ method: "CASH", amount: "100.00", reference: null, paymentIndex: 0 }],
      },
      items: [
        {
          productName: "منتج",
          unitName: "قطعة",
          quantity: "1",
          unitPrice: "100.00",
          total: "100.00",
        },
      ],
    };

    const printData = invoiceDetailPrintData(savedWithMixedReceipts as never, null);
    expect(printData.paymentLegs).toBeNull();
    const a4Resolved = resolvePrintedExtraChargesTotals({
      goodsTotal: printData.total,
      goodsPaid: printData.paidAmount,
      paymentMethod: printData.paymentMethod,
      paymentLegs: printData.paymentLegs,
      extraCharges: printData.extraCharges,
      formatMethod: paymentMethodLabel,
    });
    expect(a4Resolved.combinedPaid).toBe("200.00");
    expect(a4Resolved.combinedPaymentLegs).toBeNull();
    const a4Text = htmlSpacedText(buildSalesInvoiceV2Html(printData));
    expect(a4Text).toContain("الإجمالي المستحق 200 د.ع");
    expect(a4Text).toContain("المدفوع 200");
    expect(a4Text).not.toMatch(/(?<!\d)300(?!\d)/);

    const receiptData = invoiceToReceipt(savedWithMixedReceipts);
    expect(receiptData.paymentLegs).toBeUndefined();
    const receiptHtml = buildBrowserReceiptHtml(receiptData);
    expect(htmlTablePairs(receiptHtml)).toContainEqual(["المبلغ المدفوع", "200"]);
    expect(htmlSpacedText(receiptHtml)).not.toMatch(/(?<!\d)300(?!\d)/);

    // Also verify MIXED mode (goods CASH 100 + extra CARD 100 marked isExtraCharge: true) emits exactly 200 across legs
    const mixedSaved = {
      ...savedWithMixedReceipts,
      paymentMethod: "MIXED",
      payments: [
        {
          id: 1,
          direction: "IN",
          status: "COMPLETED",
          amount: "100.00",
          paymentMethod: "CASH",
          referenceNumber: null,
          isExtraCharge: false,
        },
        {
          id: 2,
          direction: "IN",
          status: "COMPLETED",
          amount: "100.00",
          paymentMethod: "CARD",
          referenceNumber: "CARD-200",
          isExtraCharge: true,
        },
      ],
      extraCharges: {
        total: "100.00",
        paidAmount: "100.00",
        unpaidAmount: "0.00",
        lines: [{ description: "تغليف", amount: "100.00" }],
        payments: [{ method: "CARD", amount: "100.00", reference: "CARD-200", paymentIndex: 1 }],
      },
    };
    const mixedPrintData = invoiceDetailPrintData(mixedSaved as never, null);
    expect(mixedPrintData.paymentLegs).toEqual([
      { method: "نقدي", amount: "100.00", reference: null },
    ]);
    const mixedReceipt = invoiceToReceipt(mixedSaved);
    expect(mixedReceipt.paymentLegs).toEqual([
      { method: "نقدي", amount: "100.00", reference: null },
    ]);
    const mixedReceiptHtml = buildBrowserReceiptHtml(mixedReceipt);
    const mixedPairs = htmlTablePairs(mixedReceiptHtml);
    expect(mixedPairs).toContainEqual(["• نقدي", "100"]);
    expect(mixedPairs).toContainEqual(["• بطاقة (CARD-200)", "100"]);
    expect(mixedPairs).toContainEqual(["المبلغ المدفوع", "200"]);
    expect(htmlSpacedText(mixedReceiptHtml)).not.toMatch(/(?<!\d)300(?!\d)/);
  });
});

describe("Post-sale ReceiptOverlays & Cashier Helpers SSR verification", () => {
  it("renders POS ReceiptOverlay with combined 24px Grand Total, combined Paid, accurate COD banner, and allocation print button", () => {
    const fakeSavedCheckout: SavedCheckout = {
      recoveryToken: "REC-TOK-1",
      serviceLines: [{ description: "تغليف", amount: "3000.00" }],
      result: {
        chargeAllocations: [],
        checkoutReceipts: [
          {
            receiptId: 91,
            paymentIndex: 0,
            method: "CASH",
            amount: "3000.00",
            reference: null,
            kind: "SERVICE",
          },
        ],
        checkoutPaymentSummary: {
          tenderedAmount: "3000.00",
          appliedAmount: "3000.00",
          changeAmount: "0.00",
        },
      },
    };

    const codOverlayHtml = renderToStaticMarkup(
      React.createElement(PosReceiptOverlay, {
        C: POS_COLORS,
        onDismiss: () => {},
        onPrint: () => {},
        receipt: {
          invoiceNumber: "POS-COD-100",
          delivery: { partyName: "شركة البراق" },
          lines: [{ name: "لابتوب", qty: 1, total: 20000 }],
          total: 20000,
          received: 0,
          change: 0,
          method: "نقدي",
          extraCharges: {
            total: "3000.00",
            lines: [{ description: "تغليف حماية", amount: "3000.00" }],
          },
          extraCheckout: fakeSavedCheckout,
        },
      }),
    );

    const text = htmlSpacedText(codOverlayHtml);
    expect(codOverlayHtml).toContain("font-size:24px");
    expect(text).not.toContain(REMOVED_INTERMEDIATE_TOTAL_LABEL);
    expect(text).toContain("مجموع الأصناف: 20,000 د.ع");
    expect(text).toContain("• تغليف حماية 3,000 د.ع");
    expect(text).toContain("الإجمالي النهائي: 23,000 د.ع");
    expect(text).toContain("المبلغ المدفوع (نقدي): 3,000 د.ع");
    // COD banner stays strictly 20,000 (receipt.total - receipt.received)
    expect(text).toContain("يُحصَّل عند التسليم (شركة البراق) 20,000 د.ع");
    expect(text).toContain("طباعة إيصال التخصيصات المستقل");

    // Without extraCharges, keeps إجمالي الفاتورة enlarged at 22px
    const plainOverlayHtml = renderToStaticMarkup(
      React.createElement(PosReceiptOverlay, {
        C: POS_COLORS,
        onDismiss: () => {},
        onPrint: () => {},
        receipt: {
          invoiceNumber: "POS-PLAIN-101",
          lines: [{ name: "دفتر", qty: 1, total: 5000 }],
          total: 5000,
          received: 5000,
          change: 0,
          method: "نقدي",
        },
      }),
    );
    expect(plainOverlayHtml).toContain("font-size:22px");
    expect(htmlSpacedText(plainOverlayHtml)).toContain("إجمالي الفاتورة: 5,000 د.ع");
  });

  it("renders Reception ReceiptOverlay with breakdown above enlarged text-xl font-black Grand Total while keeping COD banner on unpaid goods", () => {
    const receptionHtml = renderToStaticMarkup(
      React.createElement(ReceptionReceiptOverlay, {
        onReprint: () => {},
        onClose: () => {},
        lastSale: {
          invoiceNumbers: ["REC-INV-77"],
          workOrderNumbers: [],
          totalStr: "20000.00",
          changeStr: null,
          creditStr: "20000.00",
          paymentMode: "COD",
          receipts: [
            {
              receiptNumber: "REC-INV-77",
              date: "08/12/2026",
              items: [{ name: "مطبوعات", quantity: 1, price: "20000.00", total: "20000.00" }],
              subtotal: "20000.00",
              total: "20000.00",
            },
          ],
          workOrders: [],
          printFailures: 0,
          extraCharges: {
            total: "3000.00",
            lines: [{ description: "قص وتغليف", amount: "3000.00" }],
          },
        },
      }),
    );

    const text = htmlSpacedText(receptionHtml);
    expect(receptionHtml).toContain("text-xl font-black");
    expect(text).not.toContain(REMOVED_INTERMEDIATE_TOTAL_LABEL);
    expect(text).toContain("مجموع الأصناف / الطلبات 20,000 د.ع");
    expect(text).toContain("• قص وتغليف 3,000 د.ع");
    expect(text).toContain("الإجمالي النهائي 23,000 د.ع");
    expect(text).toContain("المطلوب عند الاستلام 20,000");
  });

  it("populates extraCharges.payments in buildPrintPosReceipt and preserves extraChargesSnapshot & skipPrint in preflight replay", () => {
    const savedCheckout: SavedCheckout = {
      recoveryToken: "PRINT-TOK",
      serviceLines: [{ description: "تغليف", amount: "2500.00" }],
      result: {
        chargeAllocations: [],
        checkoutReceipts: [
          {
            receiptId: 55,
            paymentIndex: 0,
            method: "CARD",
            amount: "2500.00",
            reference: "REF-CARD-55",
            kind: "SERVICE",
          },
        ],
        checkoutPaymentSummary: {
          tenderedAmount: "12500.00",
          appliedAmount: "12500.00",
          changeAmount: "0.00",
        },
      },
    };

    const printRec = buildPrintPosReceipt(
      { invoiceId: 12, invoiceNumber: "PRN-12", shiftId: 3 },
      {
        tabId: 1,
        extraChargesSnapshot: { serviceCharges: [{ description: "تغليف", amount: "2500" }] },
        lines: [{ name: "طباعة ملونة", unit: "ورقة", qty: 10, price: 1000, total: 10000 }],
        method: "CASH",
        cashTotal: 10000,
        rawTotal: 10000,
        cashRounding: 0,
        received: 10000,
        change: 0,
        credit: 0,
        isCredit: false,
      },
      "كاشير الطباعة",
      3,
      savedCheckout,
    );

    expect(printRec.extraCharges).toEqual({
      total: "2500.00",
      paidAmount: "2500.00",
      unpaidAmount: "0.00",
      lines: [{ description: "تغليف", amount: "2500.00" }],
      payments: [
        {
          method: "CARD",
          amount: "2500.00",
          reference: "REF-CARD-55",
          paymentIndex: 0,
        },
      ],
    });

    const restored = restorePosReceiptContextFromPreflightIntent({
      tabId: 2,
      total: "10000.00",
      receiptContext: {
        tabId: 2,
        lines: [{ name: "قلم", unit: "قطعة", qty: 1, price: 10000, total: 10000 }],
        subtotal: 10000,
        invoiceDiscount: 0,
        cashRounding: 0,
        total: 10000,
        received: 10000,
        change: 0,
        credit: 0,
        isCredit: false,
        method: "نقدي",
        cartSnapshot: [],
        skipPrint: true,
        extraChargesSnapshot: {
          serviceCharges: [{ description: "خدمة سريعة", amount: "1500" }],
        },
      },
    });

    expect(restored.skipPrint).toBe(true);
    expect(restored.extraChargesSnapshot).toEqual({
      serviceCharges: [{ description: "خدمة سريعة", amount: "1500" }],
    });
  });

  it("renders InvoiceHeaderCard with extra charge rows, combined Grand Total, combined Paid, and untouched Remaining & COD", () => {
    const headerData = {
      id: 901,
      invoiceNumber: "INV-HDR-901",
      invoiceDate: "2026-12-08T10:00:00.000Z",
      updatedAt: "2026-12-08T10:00:00.000Z",
      dueDate: null,
      status: "UNPAID",
      sourceType: "POS",
      paymentMode: "COD",
      paymentMethod: null,
      collectCreditOnDelivery: false,
      customerId: 15,
      customerName: "عميل توصيل",
      customerBalance: "20000.00",
      salespersonName: "كاشير",
      shiftId: 4,
      shiftType: "RETAIL",
      workOrderId: null,
      workOrderNumber: null,
      deviceId: "POS-01",
      subtotal: "20000.00",
      discountAmount: "0.00",
      taxAmount: "0.00",
      taxRatePercent: "0",
      total: "20000.00",
      paidAmount: "0.00",
      returnedTotal: "0.00",
      deliveryFee: "0.00",
      deliveryFree: false,
      deliveryWaivedAmount: "0.00",
      courierName: "شركة البراق",
      courierFee: "5000.00",
      courierFeeCollection: "COURIER",
      consignmentId: 33,
      consignmentNumber: "CNS-33",
      consignmentStatus: "DISPATCHED",
      consignmentParcelStatus: "IN_TRANSIT",
      consignmentPartialReturnReceived: false,
      deliveryPartyId: 5,
      correctionOfInvoiceId: null,
      correctionAudit: null,
      exchangeAudit: [],
      notes: null,
      returns: [],
      payments: [],
      items: [],
      extraCharges: {
        total: "3000.00",
        lines: [{ description: "تغليف خاص", amount: "3000.00" }],
      },
    } as unknown as InvoiceDetailData & { extraCharges: InvoiceExtraChargesSummary };

    const html = renderToStaticMarkup(
      React.createElement(InvoiceHeaderCard, {
        data: headerData,
        remaining: round2(D("20000.00")),
        canOpenStatement: false,
      }),
    );
    const text = htmlSpacedText(html);
    expect(text).toContain("أجور إضافية — تغليف خاص 3,000");
    expect(text).toContain("الإجمالي 23,000");
    expect(text).toContain("المدفوع 3,000");
    expect(text).toContain("المتبقّي 20,000");
    expect(text).toContain("المطلوب عند التسليم شاملاً التوصيل 25,000");
    expect(text).not.toContain("28,000");
  });

  it("PosReceiptOverlay uses facts.currentTotal and facts.dead for goodsRemaining on partially returned and dead COD receipts", () => {
    const partialSettledHtml = renderToStaticMarkup(
      React.createElement(PosReceiptOverlay, {
        C: POS_COLORS,
        onDismiss: () => {},
        onPrint: () => {},
        receipt: {
          invoiceNumber: "POS-RET-1",
          status: "PARTIALLY_RETURNED",
          returnedTotal: "5000.00",
          delivery: { partyName: "شركة البراق" },
          lines: [{ name: "صنف", qty: 1, total: 20000 }],
          total: 20000,
          received: 15000,
          change: 0,
          method: "نقدي",
          extraCharges: {
            total: "3000.00",
            paidAmount: "3000.00",
            unpaidAmount: "0.00",
            lines: [{ description: "تغليف", amount: "3000.00" }],
            payments: [{ method: "CASH", amount: "3000.00" }],
          },
        },
      }),
    );
    const settledText = htmlSpacedText(partialSettledHtml);
    expect(settledText).not.toContain("يُحصَّل عند التسليم");
    expect(settledText).not.toContain("المتبقي للتحصيل");

    const partialDueHtml = renderToStaticMarkup(
      React.createElement(PosReceiptOverlay, {
        C: POS_COLORS,
        onDismiss: () => {},
        onPrint: () => {},
        receipt: {
          invoiceNumber: "POS-RET-2",
          status: "PARTIALLY_PAID",
          returnedTotal: "5000.00",
          delivery: { partyName: "شركة البراق" },
          lines: [{ name: "صنف", qty: 1, total: 20000 }],
          total: 20000,
          received: 10000,
          change: 0,
          method: "نقدي",
          extraCharges: {
            total: "3000.00",
            paidAmount: "0.00",
            unpaidAmount: "3000.00",
            lines: [{ description: "تغليف", amount: "3000.00" }],
            payments: [],
          },
        },
      }),
    );
    const dueText = htmlSpacedText(partialDueHtml);
    expect(dueText).toContain("يُحصَّل عند التسليم (شركة البراق) 8,000 د.ع");
    expect(dueText).not.toContain("13,000");

    const deadHtml = renderToStaticMarkup(
      React.createElement(PosReceiptOverlay, {
        C: POS_COLORS,
        onDismiss: () => {},
        onPrint: () => {},
        receipt: {
          invoiceNumber: "POS-DEAD-3",
          status: "CANCELLED",
          returnedTotal: "0.00",
          delivery: { partyName: "شركة البراق" },
          lines: [{ name: "صنف", qty: 1, total: 20000 }],
          total: 20000,
          received: 0,
          change: 0,
          method: "نقدي",
          extraCharges: {
            total: "3000.00",
            paidAmount: "0.00",
            unpaidAmount: "3000.00",
            lines: [{ description: "تغليف", amount: "3000.00" }],
            payments: [],
          },
        },
      }),
    );
    const deadText = htmlSpacedText(deadHtml);
    expect(deadText).not.toContain("يُحصَّل عند التسليم");
    expect(deadText).not.toContain("المتبقي للتحصيل");
  });
});
