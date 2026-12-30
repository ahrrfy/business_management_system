import { afterEach, describe, expect, it, vi } from "vitest";
import { PDFPage } from "pdf-lib";
import { calculateBarcodeBars } from "@shared/barcodeEncoding";
import {
  generateOfficialDocumentPdf,
  layoutRtlBidiSegments as layoutOfficialBidi,
} from "../../../../../server/services/officialDocumentPdf";
import {
  generateBarcodePdf,
  layoutRtlBidiSegments as layoutBarcodeBidi,
} from "../../../../../server/services/barcodePdfService";
import {
  generateCouponsStandalonePdf,
  layoutRtlBidiSegments as layoutCouponBidi,
} from "../../../../../server/services/couponPdfService";
import * as brand from "../brand";
import * as printMod from "../print";
import * as serverBridge from "../serverBridge";
import { docToHtml, docToRaster, type PrintDoc } from "../render";
import { printVoucherReceipt } from "../voucherPrint";
import {
  printStoreOrderAlertSilent,
  renderStoreOrderAlertRaster,
} from "../storeOrderAlertSlip";
import { printAPAging, printARAging } from "../printTemplates";
import { printStocktakeReport } from "../stocktakeTemplates";
import { docTableV2, wrapA4Doc } from "../docHtml";
import { workOrderToCanvas } from "../workOrderRaster";
import { shiftCloseToCanvas } from "../shiftRaster";

type TextAlign = "left" | "right" | "center" | "start" | "end";

interface CanvasDraw {
  text: string;
  x: number;
  y: number;
  font: string;
  align: TextAlign;
  width: number;
  direction: string;
}

function parseFontPx(font: string): number {
  return Number(/(\d+(?:\.\d+)?)px/.exec(font)?.[1] ?? 16);
}

function horizontalBounds(draw: CanvasDraw): [number, number] {
  if (draw.align === "right" || draw.align === "end") {
    return [draw.x - draw.width, draw.x];
  }
  if (draw.align === "center") {
    return [draw.x - draw.width / 2, draw.x + draw.width / 2];
  }
  return [draw.x, draw.x + draw.width];
}

function createCanvasHarness(charWidthFactor = 0.55) {
  const draws: CanvasDraw[] = [];
  const context = {
    save: vi.fn(),
    restore: vi.fn(),
    fillRect: vi.fn(),
    strokeRect: vi.fn(),
    drawImage: vi.fn(),
    setLineDash: vi.fn(),
    beginPath: vi.fn(),
    moveTo: vi.fn(),
    lineTo: vi.fn(),
    stroke: vi.fn(),
    arcTo: vi.fn(),
    closePath: vi.fn(),
    fill: vi.fn(),
    measureText(text: string) {
      return { width: Array.from(String(text)).length * parseFontPx(this.font) * charWidthFactor };
    },
    fillText(text: string, x: number, y: number) {
      draws.push({
        text,
        x,
        y,
        font: this.font,
        align: this.textAlign,
        width: this.measureText(text).width,
        direction: this.direction,
      });
    },
    getImageData(_x: number, _y: number, width: number, height: number) {
      return { width, height, data: new Uint8ClampedArray(width * height * 4) };
    },
    fillStyle: "#000",
    strokeStyle: "#000",
    lineWidth: 1,
    textAlign: "right" as TextAlign,
    font: "16px Cairo, sans-serif",
    textBaseline: "alphabetic",
    direction: "rtl",
  };
  const canvas = { width: 0, height: 0, getContext: () => context };
  return { canvas, context, draws };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("Forensic Wave 1 Printing Remediation (P-01 .. P-05)", () => {
  describe("P-01: Server PDF BiDi word order, sign attachment, and bracket mirroring", () => {
    it("keeps multi-word Latin models, leading +/- signs, phone separators, and Arabic-glued units intact across all 3 PDF engines", () => {
      for (const segmenter of [layoutOfficialBidi, layoutBarcodeBidi, layoutCouponBidi]) {
        expect(segmenter("طابعة HP LaserJet Pro M404dn ليزرية")).toEqual([
          { text: "طابعة ", isLtr: false },
          { text: "HP LaserJet Pro M404dn", isLtr: true },
          { text: " ليزرية", isLtr: false },
        ]);

        expect(segmenter("كاميرا Canon EOS 250D احترافية")).toEqual([
          { text: "كاميرا ", isLtr: false },
          { text: "Canon EOS 250D", isLtr: true },
          { text: " احترافية", isLtr: false },
        ]);

        expect(segmenter("هاتف: +9647801234567")).toEqual([
          { text: "هاتف: ", isLtr: false },
          { text: "+9647801234567", isLtr: true },
        ]);

        expect(segmenter("خصم -25% لفترة محدودة")).toEqual([
          { text: "خصم ", isLtr: false },
          { text: "-25%", isLtr: true },
          { text: " لفترة محدودة", isLtr: false },
        ]);

        // Phone lists separated by middle-dot keep first phone on the right
        expect(segmenter("07883000017 · 07838666999")).toEqual([
          { text: "07883000017", isLtr: true },
          { text: " · ", isLtr: false },
          { text: "07838666999", isLtr: true },
        ]);

        // Arabic letters glued directly to digits (80غم) do not merge with preceding A4
        expect(segmenter("ورق A4 80غم")).toEqual([
          { text: "ورق ", isLtr: false },
          { text: "A4", isLtr: true },
          { text: " ", isLtr: false },
          { text: "80", isLtr: true },
          { text: "غم", isLtr: false },
        ]);

        // Parentheses & brackets: Latin parens stay (A4), RTL Arabic parens mirror for fontkit RTL layout
        expect(segmenter("ورق تصوير (A4)")).toEqual([
          { text: "ورق تصوير ", isLtr: false },
          { text: "(A4)", isLtr: true },
        ]);
        expect(segmenter("دفتر (كبير) فاخر")).toEqual([
          { text: "دفتر )كبير( فاخر", isLtr: false },
        ]);
        expect(segmenter("ورق تصوير [A4 - 80غم]")).toEqual([
          { text: "ورق تصوير ]", isLtr: false },
          { text: "A4", isLtr: true },
          { text: " - ", isLtr: false },
          { text: "80", isLtr: true },
          { text: "غم[", isLtr: false },
        ]);
      }
    });

    it("places BiDi segments in right-to-left visual coordinates inside generateOfficialDocumentPdf", async () => {
      const textSpy = vi.spyOn(PDFPage.prototype, "drawText");
      await generateOfficialDocumentPdf({
        kind: "INVOICE",
        number: "INV-BIDI-01",
        date: "2026-12-10",
        status: "PAID",
        customerName: "شركة النور (+9647801234567)",
        subtotal: "50000",
        total: "50000",
        paidAmount: "50000",
        items: [
          {
            productName: "طابعة HP LaserJet Pro M404dn ليزرية",
            unitName: "قطعة",
            quantity: "1",
            unitPrice: "45000",
            total: "45000",
          },
          {
            productName: "ورق تصوير (A4)",
            unitName: "رزمة",
            quantity: "1",
            unitPrice: "5000",
            total: "5000",
          },
        ],
      });

      const calls = textSpy.mock.calls.map(([t, opts]) => ({
        text: t,
        x: opts?.x ?? 0,
        y: opts?.y ?? 0,
      }));

      const modelCall = calls.find((c) => c.text === "HP LaserJet Pro M404dn");
      expect(modelCall).toBeDefined();
      const arPrefix = calls.find((c) => c.text === "طابعة " && c.y === modelCall!.y);
      const arSuffix = calls.find((c) => c.text === " ليزرية" && c.y === modelCall!.y);
      expect(arPrefix).toBeDefined();
      expect(arSuffix).toBeDefined();
      expect(arPrefix!.x).toBeGreaterThan(modelCall!.x);
      expect(modelCall!.x).toBeGreaterThan(arSuffix!.x);

      expect(calls.some((c) => c.text === "(+9647801234567)")).toBe(true);
      expect(calls.some((c) => c.text === "(A4)")).toBe(true);
    });
  });

  describe("P-03: Barcode bar proportional widths & label/coupon overflow protection", () => {
    it("preserves exact proportional bar widths without 0.6pt bar-merging clamp and avoids footer collision on 30x20mm & 50x30mm labels", async () => {
      const rectSpy = vi.spyOn(PDFPage.prototype, "drawRectangle");
      const textSpy = vi.spyOn(PDFPage.prototype, "drawText");
      const denseCode = "ALR-20261210-998877";
      const encoded = calculateBarcodeBars(denseCode);

      await generateBarcodePdf({
        barcode: denseCode,
        productName: "ملصق ضيق Canon EOS 250D",
        retailPrice: "25000",
        widthMm: 30,
        heightMm: 20,
      });

      const mmToPt = 72 / 25.4;
      const wPt = 30 * mmToPt;
      const expectedModulePt = (wPt * 0.82) / encoded.totalWidth;
      expect(expectedModulePt).toBeLessThan(0.6);

      // First rectangle is white background; remaining are barcode bars
      const bars30 = rectSpy.mock.calls.slice(1).map(([r]) => r!);
      expect(bars30).toHaveLength(encoded.bars.length);
      for (let i = 0; i < bars30.length; i++) {
        expect(bars30[i].width).toBeCloseTo(encoded.bars[i].width * expectedModulePt, 6);
        if (i + 1 < bars30.length) {
          const whiteGap = (bars30[i + 1].x ?? 0) - ((bars30[i].x ?? 0) + (bars30[i].width ?? 0));
          expect(whiteGap).toBeGreaterThan(0.2);
        }
      }

      // On 30x20mm (w < 100pt) with price present, company footer label is omitted so price never collides
      const footerCalls30 = textSpy.mock.calls.filter(([, opts]) => Math.abs((opts?.y ?? 0) - 4) < 0.1);
      expect(footerCalls30.some(([t]) => t.includes("مكتبة العربية"))).toBe(false);

      // On 50x30mm with price present, company label shortens to CO.short and stays horizontally separated from price
      rectSpy.mockClear();
      textSpy.mockClear();
      await generateBarcodePdf({
        barcode: "2001234567893",
        productName: "دفتر سلك (A4)",
        retailPrice: "125000",
        preset: "50x30",
      });

      const footerDraws50 = textSpy.mock.calls
        .filter(([, opts]) => Math.abs((opts?.y ?? 0) - 4) < 0.1)
        .map(([t, opts]) => ({
          text: t,
          x: opts?.x ?? 0,
          w: opts?.font ? opts.font.widthOfTextAtSize(t, opts.size ?? 6) : 0,
        }));

      const companyDraw = footerDraws50.find((d) => d.text.includes("مكتبة العربية"));
      const priceDraws = footerDraws50.filter((d) => !d.text.includes("مكتبة العربية"));
      expect(companyDraw).toBeDefined();
      expect(companyDraw!.text).toBe("مكتبة العربية");
      const priceMinX = Math.min(...priceDraws.map((d) => d.x));
      expect(companyDraw!.x + companyDraw!.w + 4).toBeLessThanOrEqual(priceMinX);
    });

    it("keeps company header and wrapped terms strictly inside the 54x84mm decorative border on standalone coupon PDFs", async () => {
      const textSpy = vi.spyOn(PDFPage.prototype, "drawText");
      const mmToPt = 72 / 25.4;
      const cardWidthPt = 54 * mmToPt;
      const innerLeftPt = 2.5 * mmToPt + 2;
      const innerRightPt = cardWidthPt - innerLeftPt;

      await generateCouponsStandalonePdf({
        programName: "حملة العودة للمدارس",
        coupons: [
          {
            code: "SCHOOL-2026",
            heroDiscount: "خصم 25%",
            terms:
              "تطبق الشروط والأحكام الخاصة بالحملة الترويجية على كافة القرطاسية المدرسية والدفاتر ولا تجمع مع عروض أخرى في المتجر",
          },
        ],
      });

      const drawnTexts = textSpy.mock.calls.map(([t, opts]) => {
        const size = opts?.size ?? 6;
        const width = opts?.font ? opts.font.widthOfTextAtSize(t, size) : 0;
        return { text: t, x: opts?.x ?? 0, y: opts?.y ?? 0, width, size };
      });

      // Every single drawn text span stays strictly inside the inner decorative frame
      for (const item of drawnTexts) {
        expect(item.x).toBeGreaterThanOrEqual(innerLeftPt - 0.5);
        expect(item.x + item.width).toBeLessThanOrEqual(innerRightPt + 0.5);
      }

      // Long terms wrap cleanly across 2 lines with word-boundary ellipsis rather than mid-word character slice(0, 50)
      const termDraws = drawnTexts.filter((d) => Math.abs(d.size - 5.5) < 0.01);
      expect(termDraws.length).toBeGreaterThanOrEqual(2);
      expect(termDraws.some((d) => d.text.endsWith("…"))).toBe(true);
      expect(termDraws.some((d) => d.text.includes("المدرسية"))).toBe(true);
    });
  });

  describe("P-02: docToRaster font loading, totals emphasis flag, and monetary number fitting", () => {
    it("awaits document.fonts.load, emphasizes the primary voucher amount instead of signature hash, and shrinks long monetary totals instead of slicing digits", async () => {
      let fontLoaded = false;
      const fontLoadedAtDraw: boolean[] = [];
      const harness = createCanvasHarness(0.55);
      const origFillText = harness.context.fillText.bind(harness.context);
      harness.context.fillText = (text: string, x: number, y: number) => {
        fontLoadedAtDraw.push(fontLoaded);
        origFillText(text, x, y);
      };

      const loadFontSpy = vi.fn(async () => {
        await Promise.resolve();
        fontLoaded = true;
        return [];
      });

      vi.stubGlobal("document", {
        fonts: { load: loadFontSpy },
        createElement: () => harness.canvas,
      });

      let capturedDoc: PrintDoc | null = null;
      vi.spyOn(printMod, "printDoc").mockImplementation(async (doc) => {
        capturedDoc = doc;
        await docToRaster(doc);
        return { via: "thermal" as const, ok: true as const };
      });

      await printVoucherReceipt({
        voucherNumber: "VCH-2026-901",
        direction: "IN",
        voucherDate: "2026-12-10",
        createdAt: "2026-12-10T10:00:00Z",
        amount: "125,450,000 د.ع",
        paymentMethod: "CASH",
        paymentMethodLabel: "نقدي",
        partyTypeLabel: "عميل",
        partyName: "شركة الرافدين",
        description: "دفعة حساب جاري",
        approvalStatus: "APPROVED",
        signatureHash: "abcdef0123456789abcdef0123456789",
      });

      expect(loadFontSpy).toHaveBeenCalled();
      expect(fontLoadedAtDraw.length).toBeGreaterThan(0);
      expect(fontLoadedAtDraw.every(Boolean)).toBe(true);
      expect(capturedDoc).not.toBeNull();

      // Primary amount row has emphasize: true; signature hash does not
      const amountLabelDraw = harness.draws.find((d) => d.text === "المبلغ (د.ع)");
      const amountValDraws = harness.draws.filter((d) => d.text.includes("125,450,000"));
      const hashLabelDraw = harness.draws.find((d) => d.text === "بصمة التحقق");

      expect(amountLabelDraw).toBeDefined();
      expect(parseFontPx(amountLabelDraw!.font)).toBe(44);
      expect(hashLabelDraw).toBeDefined();
      expect(parseFontPx(hashLabelDraw!.font)).toBe(30);

      // Entire monetary value fits on a SINGLE unbroken line within lastColumnWidth (163.36px)
      expect(amountValDraws).toHaveLength(1);
      expect(amountValDraws[0].text).toBe("125,450,000 د.ع");
      const contentWidth = 576 - 14 * 2;
      const lastColumnWidth = contentWidth - contentWidth * 0.68 - 12;
      expect(amountValDraws[0].width).toBeLessThanOrEqual(lastColumnWidth);
      expect(parseFontPx(amountValDraws[0].font)).toBeGreaterThanOrEqual(18);
      expect(parseFontPx(amountValDraws[0].font)).toBeLessThan(44);

      // HTML fallback also highlights the emphasized amount row rather than signature hash
      const html = await docToHtml(capturedDoc!);
      expect(html).toContain('background:#000;color:#fff;font-weight:900">\n                <td style="width:55%;padding:3px;font-weight:900;border:1px solid #000">المبلغ (د.ع)</td>');

      // Backward compatibility: when no row sets emphasize: true, last row still defaults to 44px
      harness.draws.length = 0;
      await docToRaster({
        kind: "receipt",
        title: "فاتورة",
        meta: [],
        totals: [
          { label: "المجموع الفرعي", value: "10,000" },
          { label: "الإجمالي", value: "10,000" },
        ],
      });
      const subLabel = harness.draws.find((d) => d.text === "المجموع الفرعي");
      const finalLabel = harness.draws.find((d) => d.text === "الإجمالي");
      expect(parseFontPx(subLabel!.font)).toBe(30);
      expect(parseFontPx(finalLabel!.font)).toBe(44);
    });
  });

  describe("P-04: Store order alert slip auto-cutter clearance and long orderNumber containment", () => {
    it("shrinks long order numbers inside col1W without bleeding across the date divider and feeds 6 lines before cut", async () => {
      const harness = createCanvasHarness(0.55);
      vi.stubGlobal("document", {
        fonts: { ready: Promise.resolve() },
        createElement: () => harness.canvas,
      });
      vi.stubGlobal(
        "Image",
        class {
          onerror: (() => void) | null = null;
          set src(_v: string) {
            queueMicrotask(() => this.onerror?.());
          }
        },
      );

      const longOrderId = "ORD-20261210-987654";
      const raster = await renderStoreOrderAlertRaster({
        orderNumber: longOrderId,
        createdAt: "2026-12-10T11:30:00Z",
        itemsCount: 5,
        totalAmount: "75000",
      });
      expect(raster).not.toBeNull();

      // Table geometry: width=576, pad=16, innerW=544, col1W=round(544*0.36)=196, xSplit2 = 576 - 16 - 196 = 364
      const xSplit2 = 576 - 16 - Math.round(544 * 0.36);
      const tableOrderDraw = harness.draws.find((d) => d.text === longOrderId);
      expect(tableOrderDraw).toBeDefined();
      expect(parseFontPx(tableOrderDraw!.font)).toBeGreaterThanOrEqual(16);
      expect(parseFontPx(tableOrderDraw!.font)).toBeLessThan(22);

      const [orderLeft, orderRight] = horizontalBounds(tableOrderDraw!);
      expect(orderLeft).toBeGreaterThanOrEqual(xSplit2 + 6);
      expect(orderRight).toBeLessThanOrEqual(576 - 16 - 6);

      // Verify printStoreOrderAlertSilent sends .feed(6).cut() (6x 0x0a + GS V B 0x00)
      vi.spyOn(serverBridge, "isServerBridgeEnabled").mockResolvedValue(true);
      let rawSent: Uint8Array | null = null;
      vi.spyOn(serverBridge, "sendRawToServer").mockImplementation(async (bytes) => {
        rawSent = bytes;
      });

      const outcome = await printStoreOrderAlertSilent({
        orderNumber: longOrderId,
        createdAt: "2026-12-10T11:30:00Z",
        itemsCount: 5,
        totalAmount: "75000",
      });
      expect(outcome).toBe("printed");
      expect(rawSent).not.toBeNull();
      const tail = Array.from(rawSent!.slice(-11));
      // Before feed(6).cut(), last raster byte is followed by six 0x0a linefeeds and 0x1d 0x56 0x42 0x00
      expect(tail.slice(-10)).toEqual([
        0x0a, 0x0a, 0x0a, 0x0a, 0x0a, 0x0a,
        0x1d, 0x56, 0x42, 0x00,
      ]);
    });
  });

  describe("P-05: A4 totals non-overlap, Arabic shaping & @page margin, work-order specs, and Z-report bigRow", () => {
    it("eliminates margin-top:-4mm overlap in AR aging, AP aging, and stocktake summary reports", () => {
      const capturedHtml: string[] = [];
      vi.spyOn(brand, "openPrintWindow").mockImplementation((html) => {
        capturedHtml.push(html);
        return true;
      });

      printARAging({
        date: "2026-12-10",
        rows: [
          {
            name: "عميل تجريبي",
            d0_30: 10000,
            d31_60: 0,
            d61_90: 0,
            d91p: 0,
            unpaidTotal: 10000,
            currentBalance: 10000,
          },
        ],
        totals: {
          d0_30: 10000,
          d31_60: 0,
          d61_90: 0,
          d91p: 0,
          unpaidTotal: 10000,
          currentBalance: 10000,
        },
      });

      printAPAging({
        date: "2026-12-10",
        rows: [
          {
            name: "مورد تجريبي",
            d0_30: 20000,
            d31_60: 0,
            d61_90: 0,
            d91p: 0,
            unpaidTotal: 20000,
            currentBalance: 20000,
          },
        ],
        totals: {
          d0_30: 20000,
          d31_60: 0,
          d61_90: 0,
          d91p: 0,
          unpaidTotal: 20000,
          currentBalance: 20000,
        },
      });

      printStocktakeReport({
        status: "APPROVED",
        code: "ST-2026-01",
        name: "جرد نهاية السنة",
        branchName: "الفرع الرئيسي",
        scopeLabel: "كامل المخزن",
        blind: false,
        thresholdPct: 5,
        thresholdValue: 25000,
        workerNames: ["موظف الجرد"],
        stats: { counted: 1, matched: 0, over: 1, short: 0, netValue: "5000" },
        adjusted: [
          {
            productName: "دفتر جامعي",
            bookQty: 10,
            adjustedQty: 12,
            diff: 2,
            value: "5000",
            reasonLabel: "فرق عد",
            decisionLabel: "تسوية",
          },
        ],
        adjustedNetQty: 2,
        adjustedNetValue: "5000",
        kept: [],
        matchedNames: [],
        byReason: [],
        ledger: { shortExpense: "0", overGain: "5000" },
        ira: { pct: "100", matched: 1, counted: 1 },
      });

      expect(capturedHtml).toHaveLength(3);
      for (const html of capturedHtml.slice(0, 2)) {
        expect(html).not.toContain("margin-top:-4mm");
        expect(html).toContain("<tfoot>");
      }
      expect(capturedHtml[2]).not.toContain("margin-top:-4mm");
      expect(capturedHtml[2]).toContain("margin-top:0;margin-bottom:4mm");
    });

    it("protects Arabic cursive shaping, keeps qty columns nowrap, and applies @media print @page margin on standard A4 docs", () => {
      const a4Html = wrapA4Doc("فاتورة مبيعات", "<div>محتوى</div>");
      expect(a4Html).toContain("@page{size:A4 portrait;margin:0}");
      expect(a4Html).toContain("@media print { @page { margin: 8mm 0 12mm;");
      expect(a4Html).toContain("@bottom-center");

      const payslipHtml = wrapA4Doc("قسيمة راتب", "<div>راتب</div>", { layout: "payslip" });
      expect(payslipHtml).not.toContain("@page { margin: 8mm 0; }");

      const tableHtml = docTableV2(
        [
          { key: "productName", label: "الصنف" },
          { key: "unit", label: "الوحدة" },
          { key: "qty", label: "الكمية" },
          { key: "quantity", label: "العدد" },
          { key: "total", label: "الإجمالي" },
        ],
        [
          {
            productName: "ورق تصوير فاخر متعدد الاستعمالات",
            unit: "كرتون",
            qty: "1,250.5",
            quantity: "12.75",
            total: "50,000",
          },
        ],
      );

      const tdMatches = tableHtml.match(/<td[^>]*>.*?<\/td>/g) ?? [];
      const unitCell = tdMatches.find((td) => td.includes("كرتون"));
      const qtyCell = tdMatches.find((td) => td.includes("1,250.5"));
      const quantityCell = tdMatches.find((td) => td.includes("12.75"));
      const nameCell = tdMatches.find((td) => td.includes("ورق تصوير فاخر"));
      expect(unitCell).toContain("white-space:nowrap");
      expect(unitCell).not.toContain("overflow-wrap:anywhere");
      expect(qtyCell).toContain("white-space:nowrap");
      expect(quantityCell).toContain("white-space:nowrap");
      expect(nameCell).toContain("overflow-wrap:anywhere;word-break:break-word;");
    });

    it("renders up to 16 spec lines and 12 note lines on workOrderToCanvas without truncating print-shop finishing specs", async () => {
      const harness = createCanvasHarness(0.55);
      vi.stubGlobal("document", {
        fonts: { load: () => Promise.resolve([]) },
        createElement: () => harness.canvas,
      });
      vi.stubGlobal(
        "Image",
        class {
          onerror: (() => void) | null = null;
          set src(_v: string) {
            queueMicrotask(() => this.onerror?.());
          }
        },
      );

      const longSpecs = Array.from({ length: 12 }, (_, i) => `مواصفة تشطيب وتجليد حراري رقم SPEC_${i + 1} بقياس خاص`).join(" ");
      const longNotes = Array.from({ length: 10 }, (_, i) => `ملاحظة تسليم وتغليف مطبعة رقم NOTE_${i + 1} هامة`).join(" ");

      const drawn = await workOrderToCanvas({
        orderNumber: "WO-2026-777",
        jobTitle: "طباعة مجلدات سنوية",
        quantity: 250,
        specs: longSpecs,
        notes: longNotes,
        total: 500000,
      });

      expect(drawn).not.toBeNull();
      const allDrawnText = harness.draws.map((d) => d.text).join(" ");
      expect(allDrawnText).toContain("SPEC_12");
      expect(allDrawnText).toContain("NOTE_10");
      expect(harness.draws.some((d) => d.text.includes("SPEC_") && d.text.endsWith("…"))).toBe(false);
      expect(harness.draws.some((d) => d.text.includes("NOTE_") && d.text.endsWith("…"))).toBe(false);
    });

    it("prevents horizontal collision in shiftCloseToCanvas bigRow when discount/deposit labels and large IQD totals coexist", async () => {
      const harness = createCanvasHarness(0.55);
      vi.stubGlobal("document", {
        fonts: { load: () => Promise.resolve([]) },
        createElement: () => harness.canvas,
      });
      vi.stubGlobal(
        "Image",
        class {
          onerror: (() => void) | null = null;
          set src(_v: string) {
            queueMicrotask(() => this.onerror?.());
          }
        },
      );

      const drawn = await shiftCloseToCanvas({
        shiftId: 512,
        openedAt: "2026-12-10T08:00:00.000Z",
        closedAt: new Date("2026-12-10T16:00:00.000Z"),
        cashierName: "أحمد الكاشير",
        branchName: "الفرع الرئيسي",
        openingBalance: 0,
        invoiceCount: 45,
        salesTotal: 987_654_321,
        discountsTotal: 123_456_789,
        heldDepositsCount: 18,
        heldDepositsTotal: 234_567_890,
        payments: [{ method: "CASH", direction: "IN", count: 45, total: 987_654_321 }],
        expectedCash: 987_654_321,
        countedCash: 987_654_321,
        variance: 0,
      });

      expect(drawn).not.toBeNull();
      const discountVal = harness.draws.find((d) => d.text === "123,456,789 د.ع");
      expect(discountVal).toBeDefined();
      const sameLineRightDraws = harness.draws.filter(
        (d) => d !== discountVal && Math.abs(d.y - discountVal!.y) < 16 && d.align === "right",
      );
      expect(sameLineRightDraws.length).toBeGreaterThan(0);

      const [valLeft, valRight] = horizontalBounds(discountVal!);
      expect(valLeft).toBeGreaterThanOrEqual(16);
      for (const labelDraw of sameLineRightDraws) {
        const [labelLeft, labelRight] = horizontalBounds(labelDraw);
        expect(valRight).toBeLessThan(labelLeft);
        expect(labelRight).toBeLessThanOrEqual(560);
      }
    });
  });
});
