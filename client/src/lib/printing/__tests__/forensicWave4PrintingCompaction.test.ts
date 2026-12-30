import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as brand from "../brand";
import * as printMod from "../print";
import { RECEIPT_PHONES, openPrintWindow } from "../brand";
import { receiptDotsToMm } from "../receiptLayout";
import { buildBrowserReceiptHtml } from "../receiptLayoutHtml";
import { receiptToCanvas } from "../receiptRaster";
import { invoiceToReceipt } from "../invoiceReceipt";
import { shippingLabelHtml } from "../shippingLabel";
import { shiftOpenToCanvas, shiftCloseToCanvas } from "../shiftRaster";
import { printExchangeSlipA4, printExchangeSlipReceipt } from "../printExchangeSlip";
import { printExchangeStatementDoc } from "../printExchangeStatement";
import { stocktakePrintState } from "../stocktakePrintState";
import {
  buildAssignmentCancelDoc,
  buildDeliveryFeePaymentDoc,
} from "../cashierLifecycleReceipts";
import { buildSalesInvoiceV2Html } from "../printTemplatesV2";
import type { PrintDoc } from "../render";

interface MeasuredTextDraw {
  text: string;
  x: number;
  y: number;
  font: string;
  align: CanvasTextAlign;
  left: number;
  right: number;
  top: number;
  bottom: number;
}

interface MeasuredImageDraw {
  x: number;
  y: number;
  width: number;
  height: number;
  smooth: boolean;
}

function parsePx(font: string): number {
  const m = font.match(/(\d+(?:\.\d+)?)px/);
  return m ? Number(m[1]) : 18;
}

function createMeasuredCanvasHarness(charWidthFactor = 0.48) {
  let texts: MeasuredTextDraw[] = [];
  let images: MeasuredImageDraw[] = [];
  const context = {
    save: vi.fn(),
    restore: vi.fn(),
    fillRect: vi.fn((_x: number, _y: number, w: number, h: number) => {
      // Reset measurement-pass draws when full white canvas background is cleared
      if (w >= 576 && h > 10) {
        texts = [];
        images = [];
      }
    }),
    drawImage: vi.fn((_img: unknown, x: number, y: number, width: number, height: number) => {
      images.push({ x, y, width, height, smooth: context.imageSmoothingEnabled });
    }),
    fillText: vi.fn((raw: string, x: number, y: number) => {
      const text = String(raw);
      const px = parsePx(context.font);
      const w = context.measureText(text).width;
      const align = (context.textAlign || "start") as CanvasTextAlign;
      let left = x;
      let right = x + w;
      if (align === "right" || align === "end") {
        left = x - w;
        right = x;
      } else if (align === "center") {
        left = x - w / 2;
        right = x + w / 2;
      }
      texts.push({
        text,
        x,
        y,
        font: context.font,
        align,
        left,
        right,
        top: y - px * 0.72,
        bottom: y + px * 0.28,
      });
    }),
    setLineDash: vi.fn(),
    beginPath: vi.fn(),
    moveTo: vi.fn(),
    lineTo: vi.fn(),
    stroke: vi.fn(),
    arcTo: vi.fn(),
    closePath: vi.fn(),
    fill: vi.fn(),
    getImageData: vi.fn((_x: number, _y: number, width: number, height: number) => ({
      width,
      height,
      data: new Uint8ClampedArray(width * height * 4).fill(255),
    })),
    measureText(s: string) {
      const px = parsePx(this.font);
      return {
        width: Array.from(String(s)).length * px * charWidthFactor,
        actualBoundingBoxAscent: px * 0.72,
        actualBoundingBoxDescent: px * 0.28,
      };
    },
    fillStyle: "#000",
    strokeStyle: "#000",
    lineWidth: 1,
    textAlign: "right" as CanvasTextAlign,
    font: "700 18px Cairo, sans-serif",
    textBaseline: "alphabetic",
    direction: "rtl" as CanvasDirection,
    imageSmoothingEnabled: true,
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
      onerror: (() => void) | null = null;
      set src(_v: string) {
        queueMicrotask(() => this.onload?.());
      }
    },
  );
  return {
    canvas,
    context,
    getTexts: () => texts,
    getImages: () => images,
  };
}

describe("Forensic Wave 4 — Printing Compaction, Anti-Truncation, Unified Collection & Iraqi Arabic Terminology", () => {
  beforeEach(() => {
    vi.spyOn(brand, "openPrintWindow").mockImplementation(() => true);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  describe("1. 80mm Thermal Receipt Compaction (~45% Roll Savings), Non-Duplicate Subtotal & Million-IQD Column Isolation", () => {
    it("cuts 1-item thermal receipt physical roll length by ~45%, compacts QR to 140px (~17.5mm) & barcode to 42px, merges shift row, and omits duplicate subtotal", async () => {
      const harness = createMeasuredCanvasHarness(0.45);
      const singleItemReceipt = {
        receiptNumber: "125901",
        date: "10/12/2026",
        time: "14:25",
        cashierName: "أحمد الكاشير",
        shiftId: 412,
        items: [{ name: "دفتر جامعي سلك 100 ورقة", quantity: 1, price: "5000", total: "5000" }],
        subtotal: "5000",
        total: "5000",
        paid: "5000",
        paymentMethod: "نقدي",
      };

      const drawn = await receiptToCanvas(singleItemReceipt);
      expect(drawn).not.toBeNull();

      // Legacy 1-item receipt was ~1206px (150.9mm) + feed(6) (25.4mm) = 176.3mm total roll paper.
      // New compacted 1-item receipt is <= 740px (<= 92.6mm) + feed(2) (8.47mm) <= 101mm (~43-46% total roll savings).
      const legacyTotalRollMm = receiptDotsToMm(1206) + 6 * 4.233;
      const compactedCanvasMm = receiptDotsToMm(drawn!.height);
      const compactedTotalRollMm = compactedCanvasMm + 2 * 4.233;
      const savingsRatio = (legacyTotalRollMm - compactedTotalRollMm) / legacyTotalRollMm;

      expect(drawn!.height).toBeLessThanOrEqual(740);
      expect(savingsRatio).toBeGreaterThanOrEqual(0.42);

      const texts = harness.getTexts();
      const images = harness.getImages();
      const allStrings = texts.map((t) => t.text);

      // Duplicate subtotal ("المجموع:" / "مجموع الأصناف:") is omitted when subtotal === total without modifiers
      expect(allStrings).not.toContain("المجموع:");
      expect(allStrings).not.toContain("مجموع الأصناف:");
      expect(allStrings).toContain("الإجمالي:");

      // Browser 80mm HTML parity: also omits duplicate subtotal when equal to Grand Total
      const html = buildBrowserReceiptHtml(singleItemReceipt);
      expect(html).not.toContain(">المجموع<");
      expect(html).not.toContain(">مجموع الأصناف<");
      expect(html).toContain("الإجمالي النهائي");

      // When a modifier (discount or extraCharges) exists, full breakdown reappears
      const withDiscountHtml = buildBrowserReceiptHtml({
        ...singleItemReceipt,
        discount: "500",
        total: "4500",
        paid: "4500",
      });
      expect(withDiscountHtml).toContain(">المجموع<");

      // Barcode height clamped in 40..44px range (42px) and storefront QR compacted to 140px (~17.5mm)
      const qrImg = images.find((img) => img.width === 140 && img.height === 140 && !img.smooth);
      expect(qrImg).toBeDefined();
      expect(receiptDotsToMm(qrImg!.width)).toBeGreaterThanOrEqual(17);
      expect(receiptDotsToMm(qrImg!.width)).toBeLessThanOrEqual(18);

      const barcodeImg = images.find((img) => img.height >= 40 && img.height <= 64 && img.width > 100);
      expect(barcodeImg).toBeDefined();

      // Shift ID is merged onto the same horizontal row as Cashier Name
      const cashierDraw = texts.find((t) => t.text === "الكاشير: أحمد الكاشير");
      const shiftDraw = texts.find((t) => t.text === "الوردية: #412");
      expect(cashierDraw).toBeDefined();
      expect(shiftDraw).toBeDefined();
      expect(shiftDraw!.y).toBe(cashierDraw!.y);

      // All 6 department/branch phones are rendered intact in compact 2-column rows (3 baselines for 6 phones)
      const phoneYSet = new Set<number>();
      for (const phone of RECEIPT_PHONES) {
        const labelDraw = texts.find((t) => t.text === phone.l || t.text.includes(phone.l));
        const numDraw = texts.find((t) => t.text.replace(/[\u2066-\u2069]/g, "").includes(phone.n));
        expect(labelDraw).toBeDefined();
        expect(numDraw).toBeDefined();
        phoneYSet.add(numDraw!.y);
      }
      expect(phoneYSet.size).toBeLessThanOrEqual(Math.ceil(RECEIPT_PHONES.length / 2));
    });

    it("prevents horizontal collision between Amount, Price, Quantity, and Name columns for million-IQD items (>= 1,000,000)", async () => {
      const harness = createMeasuredCanvasHarness(0.56);
      const millionReceipt = {
        receiptNumber: "INV-MIL-01",
        date: "10/12/2026",
        items: [
          {
            name: "ماكنة طباعة ليزرية صناعية ملونة",
            quantity: 12,
            price: "2750000.5",
            total: "33000006",
          },
        ],
        subtotal: "33000006",
        total: "33000006",
        paid: "33000006",
        paymentMethod: "نقدي",
      };

      const drawn = await receiptToCanvas(millionReceipt);
      expect(drawn).not.toBeNull();

      const texts = harness.getTexts();
      const amountDraw = texts.find((t) => t.text === "33,000,006");
      const priceDraw = texts.find((t) => t.text === "2,750,000.5");
      const qtyDraw = texts.find((t) => t.text === "12");
      const nameDraw = texts.find((t) => t.text.includes("ماكنة طباعة"));

      expect(amountDraw).toBeDefined();
      expect(priceDraw).toBeDefined();
      expect(qtyDraw).toBeDefined();
      expect(nameDraw).toBeDefined();

      // Same line and strictly disjoint X intervals: Amount [left] < Price < Qty < Name [right]
      expect(amountDraw!.y).toBe(priceDraw!.y);
      expect(priceDraw!.y).toBe(qtyDraw!.y);
      expect(amountDraw!.right).toBeLessThan(priceDraw!.left);
      expect(priceDraw!.right).toBeLessThan(qtyDraw!.left);
      expect(qtyDraw!.right).toBeLessThan(nameDraw!.left);
    });
  });

  describe("2. Customer Phone, Delivery Address & Unified Collection Amount without (COD) or Competing Totals", () => {
    it("forwards customer phone and delivery address through invoiceToReceipt and prints a single prominent due-at-door total without (COD)", async () => {
      const savedInvoice = {
        id: 812,
        invoiceNumber: "126044",
        invoiceDate: "2026-12-10T11:20:00.000Z",
        customerName: "حيدر عبد الكريم",
        customerPhone: "07709876543",
        deliveryGovernorate: "baghdad",
        deliveryAddress: "حي الجامعة — محلة 635 — زقاق 19 — دار 8",
        salespersonName: "كاشير الاستقبال",
        shiftId: 501,
        subtotal: "40000.00",
        total: "40000.00",
        paidAmount: "0.00",
        paymentMode: "COD",
        courierName: "شركة النور للتوصيل",
        courierFee: "5000.00",
        courierFeeCollection: "COURIER" as const,
        items: [
          {
            productName: "قرطاسية مكتبية متكاملة",
            unitName: "طقم",
            quantity: "2",
            unitPrice: "20000.00",
            total: "40000.00",
          },
        ],
      };

      const receipt = invoiceToReceipt(savedInvoice);
      expect(receipt.customerPhone).toBe("07709876543");
      expect(receipt.delivery?.address).toBe("بغداد — حي الجامعة — محلة 635 — زقاق 19 — دار 8");
      expect(receipt.paymentMethod).toBe("الدفع عند الاستلام");
      expect(receipt.paymentMethod).not.toContain("COD");

      // 1) Thermal Canvas Raster verification
      const harness = createMeasuredCanvasHarness(0.45);
      await receiptToCanvas(receipt);
      const rasterAll = harness.getTexts().map((t) => t.text).join(" ");

      expect(rasterAll).toContain("07709876543");
      expect(rasterAll).toContain("بغداد — حي الجامعة — محلة 635 — زقاق 19 — دار 8");
      expect(rasterAll).not.toContain("COD");
      expect(rasterAll).toContain("طريقة الدفع: الدفع عند الاستلام");
      expect(rasterAll).toContain("متبقي الفاتورة (قبل التوصيل):");
      expect(rasterAll).toContain("المطلوب عند الاستلام شاملاً التوصيل:");
      expect(rasterAll).toContain("45,000 د.ع");

      // Verify "المطلوب عند الاستلام" appears ONLY ONCE (no two competing "المطلوب عند الاستلام" lines!)
      const codTitleMatchesRaster = rasterAll.match(/المطلوب عند الاستلام/g) ?? [];
      expect(codTitleMatchesRaster).toHaveLength(1);

      // 2) Browser 80mm HTML verification
      const html = buildBrowserReceiptHtml(receipt);
      const plainHtmlText = html
        .replace(/<style[\s\S]*?<\/style>/gi, " ")
        .replace(/<script[\s\S]*?<\/script>/gi, " ")
        .replace(/<[^>]+>/g, " ");
      expect(plainHtmlText).toContain("07709876543");
      expect(plainHtmlText).toContain("بغداد — حي الجامعة — محلة 635 — زقاق 19 — دار 8");
      expect(plainHtmlText).not.toContain("COD");
      expect(plainHtmlText).toContain("متبقي الفاتورة (قبل التوصيل)");
      expect(plainHtmlText).toContain("المطلوب عند الاستلام شاملاً التوصيل");
      expect(plainHtmlText.match(/المطلوب عند الاستلام/g) ?? []).toHaveLength(1);

      // 3) Even before courier assignment (courierName = null), customer phone & address still print in header
      const unassignedReceipt = invoiceToReceipt({
        ...savedInvoice,
        courierName: null,
        courierFee: null,
      });
      const unassignedHtml = buildBrowserReceiptHtml(unassignedReceipt);
      expect(unassignedHtml).toContain("07709876543");
      expect(unassignedHtml).toContain("بغداد — حي الجامعة — محلة 635 — زقاق 19 — دار 8");
    });
  });

  describe("3. P-04 Shipping Label Anti-Clipping & Pure Iraqi Arabic Terms (shippingLabel.ts)", () => {
    const denseItems = Array.from({ length: 6 }, (_, i) => ({
      productName: `صنف مكتبي تفصيلي رقم ${i + 1}`,
      unitName: "قطعة",
      quantity: "2",
    }));
    const fullAddress = "بغداد — الكرادة الشرقية — محلة 905 — زقاق 27 — دار 14 قرب ساحة كهرمانة";
    const fullCourierNote = "يرجى الاتصال بالزبون قبل 15 دقيقة وعدم ترك الطرد لدى الاستعلامات";

    it.each([
      { widthMm: 80, heightMm: 120 },
      { widthMm: 80, heightMm: 100 },
      { widthMm: 120, heightMm: 80 },
      { widthMm: 80, heightMm: 50 },
    ])("eliminates silent overflow:hidden clipping on .lbl-container and preserves full address, notes, QR & barcode on $widthMm×$heightMm", async (size) => {
      for (const state of ["COD", "CREDIT", "PREPAID"] as const) {
        const html = await shippingLabelHtml(
          {
            orderNumber: "INV-2026-8801",
            customerName: "مؤسسة الرافدين التجارية",
            customerPhone: "07801112233",
            governorate: "baghdad",
            addressText: fullAddress,
            notes: fullCourierNote,
            paymentState: state,
            total: state === "COD" ? "65000" : "0",
            creditAmount: state === "CREDIT" ? "65000" : null,
            qrUrl: "https://alarabiya.online/verify?ref=INV-2026-8801",
            items: denseItems,
          },
          size,
        );

        // No silent clipping on .lbl-container and no max-height truncation on address/notes
        expect(html).not.toMatch(/\.lbl-container\s*\{[^}]*overflow\s*:\s*hidden/i);
        expect(html).not.toContain("overflow:hidden !important");
        expect(html).not.toContain("max-height:2.8em");
        expect(html).not.toContain("max-height:2.5em");

        // Full address (including house number at end) and courier note remain completely unclipped
        expect(html).toContain("دار 14 قرب ساحة كهرمانة");
        expect(html).toContain("عدم ترك الطرد لدى الاستعلامات");

        // QR code, tracking barcode, and signature (on non-compact sizes) are preserved
        expect(html).toContain('class="qr-svg"');
        expect(html).toMatch(/class="bc-(?:compact-)?svg"/);
        if (size.heightMm > 60) {
          expect(html).toMatch(/توقيع المستلِم|استلام الزبون/);
        }

        // Zero leaked English payment codes
        expect(html).not.toContain("COD");
        expect(html).not.toContain("CREDIT");
        expect(html).not.toContain("PREPAID");

        if (state === "COD") expect(html).toContain("الدفع عند الاستلام");
        if (state === "CREDIT") expect(html).toContain("آجل — بلا تحصيل");
        if (state === "PREPAID") expect(html).toContain("مدفوع مسبقا");
      }
    });
  });

  describe("4. Shift Tickets Compaction & Terminology Cleanup Across Printing Modules", () => {
    it("compacts shift open/close tickets without customer marketing footer and replaces 'Z' with 'تقرير إغلاق الوردية'", async () => {
      const openHarness = createMeasuredCanvasHarness(0.48);
      const openDrawn = await shiftOpenToCanvas({
        shiftId: 77,
        openedAt: new Date("2026-12-10T08:00:00.000Z"),
        cashierName: "سجاد علي",
        branchName: "الفرع الرئيسي",
        openingBalance: 250000,
      });
      expect(openDrawn).not.toBeNull();
      expect(openDrawn!.height).toBeLessThanOrEqual(740);
      const openText = openHarness.getTexts().map((t) => t.text).join(" ");
      expect(openText).not.toContain("07838666999");

      const closeHarness = createMeasuredCanvasHarness(0.48);
      const closeDrawn = await shiftCloseToCanvas({
        shiftId: 77,
        openedAt: new Date("2026-12-10T08:00:00.000Z"),
        closedAt: new Date("2026-12-10T16:00:00.000Z"),
        cashierName: "سجاد علي",
        branchName: "الفرع الرئيسي",
        openingBalance: 250000,
        invoiceCount: 18,
        salesTotal: 750000,
        payments: [{ method: "CASH", direction: "IN", count: 18, total: 750000 }],
        expectedCash: 1000000,
        countedCash: 1000000,
        variance: 0,
      });
      expect(closeDrawn).not.toBeNull();
      expect(closeDrawn!.height).toBeLessThanOrEqual(1280);
      const closeTexts = closeHarness.getTexts().map((t) => t.text);
      expect(closeTexts).toContain("تقرير إغلاق الوردية");
      expect(closeTexts.join(" ")).not.toMatch(/\bZ\b/);
      expect(closeTexts.join(" ")).not.toContain("07838666999");
    });

    it("cleans terminology and LTR negative isolation in exchange slips/statements, stocktake state, and cashier lifecycle docs", async () => {
      // 1) printExchangeSlip: LTR-isolated negative sign (\u2066−...\u2069) & Latin 0-9 digits
      let capturedDoc: PrintDoc | null = null;
      vi.spyOn(printMod, "printDoc").mockImplementation(async (doc) => {
        capturedDoc = doc;
        return { via: "browser", ok: true };
      });

      await printExchangeSlipReceipt({
        txnNumber: "EX-2026-99",
        type: "WITHDRAW",
        currency: "IQD",
        status: "ACTIVE",
        createdAt: "2026-12-10 13:00",
        houseName: "صيرفة الرافدين",
        iqdAmount: "-350000",
        usdAmount: "0",
        fxDiff: "-12500",
        balanceIqdAfter: "-1250000",
        balanceUsdAfter: "-450.5",
      });

      expect(capturedDoc).not.toBeNull();
      const slipDump = JSON.stringify(capturedDoc);
      expect(slipDump).toContain("\u2066−1,250,000\u2069");
      expect(slipDump).toContain("\u2066−450.5\u2069 $");
      expect(slipDump).toContain("\u2066−12,500\u2069 د.ع");
      expect(slipDump).not.toMatch(/[٠-٩]/);

      await printExchangeSlipA4({
        txnNumber: "EX-2026-99",
        type: "WITHDRAW",
        currency: "IQD",
        status: "ACTIVE",
        createdAt: "2026-12-10 13:00",
        houseName: "صيرفة الرافدين",
        iqdAmount: "350000",
        usdAmount: "0",
        balanceIqdAfter: "-1250000",
        balanceUsdAfter: "-450.5",
      });
      const slipA4Html = vi.mocked(openPrintWindow).mock.lastCall?.[0] ?? "";
      expect(slipA4Html).toContain("\u2066−1,250,000\u2069 د.ع");
      expect(slipA4Html).not.toMatch(/[٠-٩]/);

      // 2) printExchangeStatement: "الرصيد الدفتري المطابق" instead of "قيمة control الدفترية"
      printExchangeStatementDoc({
        houseName: "صيرفة بغداد",
        summary: {
          currentBalanceIqd: "5000000",
          currentBalanceUsd: "2000",
          currentControlCarryingIqd: "2900000",
          totalDepositIqd: "5000000",
          totalWithdrawIqd: "0",
          totalDepositUsd: "2000",
          totalWithdrawUsd: "0",
          totalUsdBought: "2000",
          totalSettledIqd: "0",
          totalFeesIqd: "0",
          totalFxDiff: "0",
        },
        transactions: [],
      });
      const stmtHtml = vi.mocked(openPrintWindow).mock.lastCall?.[0] ?? "";
      expect(stmtHtml).toContain("الرصيد الدفتري المطابق");
      expect(stmtHtml.includes("قيمة " + "control الدفترية")).toBe(false);

      // 3) stocktakePrintState: "بقيود رصيد افتتاحي معتمدة" and "نسبة دقة الجرد"
      const stApprovedOpening = stocktakePrintState({
        status: "APPROVED",
        sessionType: "OPENING",
        code: "ST-OP-1",
      });
      expect(stApprovedOpening.execution).toContain("بقيود رصيد افتتاحي معتمدة");
      expect(stApprovedOpening.execution.includes("بحركات " + "OPENING ذرّية")).toBe(false);
      expect(stApprovedOpening.openingEffect).toContain("نسبة دقة الجرد");
      expect(stApprovedOpening.openingEffect.includes("مؤشر " + "IRA")).toBe(false);

      // 4) cashierLifecycleReceipts: unified "طرد" terminology
      const feeDoc = buildDeliveryFeePaymentDoc({
        partyName: "شركة البرق",
        amount: "10000",
        consignmentNumbers: ["CN-1"],
      });
      expect(feeDoc.columns?.[0]).toBe("الطرد المشمول");

      const cancelDoc = buildAssignmentCancelDoc({
        action: "cancelAssignment",
        consignmentNumber: "CN-2",
        reason: "تبديل مندوب",
      });
      const returnDoc = buildAssignmentCancelDoc({
        action: "declareReturn",
        consignmentNumber: "CN-3",
        reason: "تعذر التسليم",
      });
      expect(cancelDoc.title).toBe("محضر إلغاء إسناد طرد");
      expect(returnDoc.title).toBe("محضر إعلان رجوع طرد");
      expect(JSON.stringify([feeDoc, cancelDoc, returnDoc])).not.toMatch(/إرسالية|الإرسالية|شحنة/);
    });
  });

  describe("5. A4 Sales Invoice Two-Column Footer Grid, Single Balance Display & >= 250,000.00 Nowrap Columns (printTemplatesV2.ts)", () => {
    it("places totalsBox beside [tafqit + unified customer balance + QR + signatures] in a 2-column RTL grid without duplicating customer balance", () => {
      const sixItems = Array.from({ length: 6 }, (_, idx) => ({
        productName: `طابعة مكتبية ليزرية متعددة المهام طراز ${idx + 1}`,
        unitName: "جهاز",
        quantity: 2,
        unitPrice: "250000.50",
        total: "500001.00",
        barcode: `62810009990${idx}`,
      }));

      const html = buildSalesInvoiceV2Html({
        invoiceNumber: "INV-A4-GRID-6",
        invoiceDate: "2026-12-10",
        statusLabel: "آجلة جزئياً",
        customerName: "شركة دجلة للمقاولات والتجهيزات",
        customerPhone: "07701239876",
        customerAddress: "بغداد — الجادرية",
        subtotal: "3000006.00",
        total: "3000006.00",
        paidAmount: "1000006.00",
        remainingAmount: "2000000.00",
        customerBalanceBefore: "450000.00",
        customerBalanceAfter: "2450000.00",
        qrSvg: '<svg data-testid="a4-verify-qr" viewBox="0 0 21 21"></svg>',
        items: sixItems,
      });

      // 1) Balanced 2-column RTL footer grid exists and contains both columns
      expect(html).toContain("data-a4-footer-grid");
      expect(html).toContain("grid-template-columns:minmax(0,1fr) 294px");
      expect(html).toContain("data-a4-footer-meta");
      expect(html).toContain("data-a4-footer-totals");

      // Extract the meta column vs totals column to prove exact placement & zero duplication
      const metaMatch = html.match(/<div data-a4-footer-meta[^>]*>([\s\S]*?)<\/div>\s*<div data-a4-footer-totals[^>]*>([\s\S]*?)<\/div>\s*<\/div>/);
      expect(metaMatch).not.toBeNull();
      const metaColHtml = metaMatch![1]!;
      const totalsColHtml = metaMatch![2]!;

      // Meta column holds Tafqit + single unified balance snapshot + QR + signatures
      expect(metaColHtml).toContain("المبلغ كتابةً (تفقيطاً):");
      expect(metaColHtml).toContain("data-balance-snapshot");
      expect(metaColHtml).toContain("الرصيد قبل الحركة");
      expect(metaColHtml).toContain("450,000 د.ع");
      expect(metaColHtml).toContain("الرصيد بعد الحركة");
      expect(metaColHtml).toContain("2,450,000 د.ع");
      expect(metaColHtml).toContain('data-testid="a4-verify-qr"');
      expect(metaColHtml).toContain("توقيع المستلم");
      expect(metaColHtml).toContain("المفوّض بالبيع");

      // Totals column holds invoice totals WITHOUT repeating customer previous/current balance!
      expect(totalsColHtml).toContain("الإجمالي المستحق");
      expect(totalsColHtml).toContain("3,000,006");
      expect(totalsColHtml).not.toContain("450,000");
      expect(totalsColHtml).not.toContain("2,450,000");
      expect(totalsColHtml).not.toContain("الرصيد السابق");
      expect(totalsColHtml).not.toContain("الرصيد النهائي");
      expect(totalsColHtml).not.toContain("الرصيد قبل الحركة");

      // Across the entire A4 document, previous balance (450,000) and after balance (2,450,000) each appear ONCE
      expect(html.match(/(?<![,\d])450,000/g) ?? []).toHaveLength(1);
      expect(html.match(/2,450,000/g) ?? []).toHaveLength(1);
      expect(html.match(/الرصيد قبل الحركة/g) ?? []).toHaveLength(1);
      expect(html.match(/الرصيد بعد الحركة/g) ?? []).toHaveLength(1);

      // 2) Price (width:96px) and Total (width:108px) columns accommodate >= 250,000.50 with white-space:nowrap
      expect(html).toContain("width:96px;\">السعر</th>");
      expect(html).toContain("width:108px;\">الإجمالي</th>");
      const priceCells = (html.match(/<td[^>]*>250,000\.5<\/td>/g) ?? []);
      const totalCells = (html.match(/<td[^>]*>500,001<\/td>/g) ?? []);
      expect(priceCells).toHaveLength(6);
      expect(totalCells).toHaveLength(6);
      expect(priceCells[0]).toContain("white-space:nowrap");
      expect(totalCells[0]).toContain("white-space:nowrap");
    });
  });
});
