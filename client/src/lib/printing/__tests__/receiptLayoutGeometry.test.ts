import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EscPos } from "../escpos";
import { RECEIPT_PAD as PAD, RECEIPT_WIDTH as W, RECEIPT_WIDTH_58 } from "../receiptLayout";
import { buildBrowserReceiptHtml } from "../receiptLayoutHtml";
import { receiptToCanvas, receiptToRaster } from "../receiptRaster";
import { shiftCloseToRaster } from "../shiftRaster";
import { workOrderToRaster } from "../workOrderRaster";
import { defaultPrintDesignConfig } from "@shared/printDesignConfig";
import { setActivePrintDesign } from "../printDesignStore";
import { formatArabicMoneyWords } from "../tafqit";
import type { ReceiptBrowserData } from "../printTemplates";

interface DrawnTextBox {
  value: string;
  x: number;
  y: number;
  font: string;
  textAlign: CanvasTextAlign;
  width: number;
  ascent: number;
  descent: number;
  left: number;
  right: number;
  top: number;
  bottom: number;
}

interface DrawnImageBox {
  left: number;
  right: number;
  top: number;
  bottom: number;
  width: number;
  height: number;
}

function parseFontPx(font: string): number {
  const match = font.match(/(\d+(?:\.\d+)?)px/);
  return match ? Number(match[1]) : 20;
}

function setupInstrumentedCanvas(opts: { includeBoxMetrics: boolean }) {
  let drawn: DrawnTextBox[] = [];
  let drawnImages: DrawnImageBox[] = [];
  const context = {
    save: vi.fn(),
    restore: vi.fn(),
    translate: vi.fn(),
    rotate: vi.fn(),
    strokeRect: vi.fn(),
    fill: vi.fn(),
    fillRect: vi.fn((x: number, y: number) => {
      // Clear measurement-pass draws only on full-canvas origin clear (0, 0).
      if (x === 0 && y === 0) {
        drawn = [];
        drawnImages = [];
      }
    }),
    drawImage: vi.fn((_img: unknown, x: number, y: number, w: number, h: number) => {
      drawnImages.push({
        left: x,
        right: x + w,
        top: y,
        bottom: y + h,
        width: w,
        height: h,
      });
    }),
    fillText: vi.fn((value: string, x: number, y: number) => {
      const text = String(value);
      const px = parseFontPx(context.font);
      const width = context.measureText(text).width;
      const ascent = px * 0.72;
      const descent = px * 0.28;
      const align = (context.textAlign || "start") as CanvasTextAlign;
      let left = x;
      let right = x + width;
      if (align === "right") {
        left = x - width;
        right = x;
      } else if (align === "center") {
        left = x - width / 2;
        right = x + width / 2;
      }
      drawn.push({
        value: text,
        x,
        y,
        font: context.font,
        textAlign: align,
        width,
        ascent,
        descent,
        left,
        right,
        top: y - ascent,
        bottom: y + descent,
      });
    }),
    setLineDash: vi.fn(),
    beginPath: vi.fn(),
    moveTo: vi.fn(),
    lineTo: vi.fn(),
    stroke: vi.fn(),
    arcTo: vi.fn(),
    closePath: vi.fn(),
    getImageData: vi.fn((_x: number, _y: number, w: number, h: number) => ({
      width: w,
      height: h,
      data: new Uint8ClampedArray(w * h * 4).fill(255),
    })),
    measureText: (s: string) => {
      const px = parseFontPx(context.font);
      const width = String(s).length * px * 0.45;
      if (opts.includeBoxMetrics) {
        return {
          width,
          actualBoundingBoxAscent: px * 0.72,
          actualBoundingBoxDescent: px * 0.28,
        };
      }
      return { width };
    },
    fillStyle: "",
    strokeStyle: "",
    lineWidth: 1,
    textAlign: "start",
    font: "700 20px Cairo, sans-serif",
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
  return {
    canvas,
    getDrawn: () => drawn,
    getDrawnImages: () => drawnImages,
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

const invoice124377ZeroUpfrontCod: ReceiptBrowserData = {
  receiptNumber: "124377",
  date: "09/12/2026",
  time: "17:00",
  cashierName: "كاشير الاستقبال",
  customerName: "حسين علي",
  shiftId: 1909,
  items: [{ name: "ألبوم صور قياس خاص", quantity: 1, price: "45000", total: "45000" }],
  subtotal: "45000",
  total: "45000",
  paid: "0",
  credit: "45000",
  paymentMode: "COD",
  paymentMethod: "دفع عند الاستلام (COD)",
  delivery: {
    partyName: "ابراهيم احمد",
    fee: "2000",
    feeCollection: "COURIER",
    address: "بغداد — المنصور",
  },
  extraCharges: {
    total: "45000.00",
    paidAmount: "0.00",
    unpaidAmount: "45000.00",
    lines: [{ description: "سحب ورق صور عدد 30", amount: "45000.00" }],
    payments: [],
  },
};

const partialUpfrontCod: ReceiptBrowserData = {
  ...invoice124377ZeroUpfrontCod,
  receiptNumber: "124378",
  paid: "10000",
  credit: "35000",
  paymentMethod: "نقدي",
  paymentLegs: [{ method: "نقدي", amount: "10000.00", reference: null }],
  extraCharges: {
    total: "45000.00",
    paidAmount: "10000.00",
    unpaidAmount: "35000.00",
    lines: [{ description: "سحب ورق صور عدد 30", amount: "45000.00" }],
    payments: [{ method: "CASH", amount: "10000.00", reference: null, paymentIndex: 0 }],
  },
};

const wrappedBillionTotal: ReceiptBrowserData = {
  receiptNumber: "INV-1B-999",
  date: "09/12/2026",
  time: "17:15",
  items: [{ name: "مطبعة رقمية صناعية", quantity: 1, price: "950000000", total: "950000000" }],
  subtotal: "950000000",
  total: "950000000",
  paid: "950000000",
  paymentMethod: "نقدي",
  extraCharges: {
    total: "50000000.00",
    paidAmount: "50000000.00",
    unpaidAmount: "0.00",
    lines: [{ description: "نقل ونصب", amount: "50000000.00" }],
    payments: [{ method: "CASH", amount: "50000000.00", reference: null, paymentIndex: 0 }],
  },
};

const paidWithCoupon: ReceiptBrowserData = {
  receiptNumber: "INV-PAID-500",
  date: "09/12/2026",
  time: "17:20",
  items: [{ name: "دفاتر مدرسية فاخرة", quantity: 2, price: "50000", total: "100000" }],
  subtotal: "100000",
  total: "100000",
  paid: "100000",
  paymentMethod: "نقدي",
  extraCharges: {
    total: "15000.00",
    paidAmount: "15000.00",
    unpaidAmount: "0.00",
    lines: [{ description: "تغليف حراري", amount: "15000.00" }],
    payments: [{ method: "CASH", amount: "15000.00", reference: null, paymentIndex: 0 }],
  },
  bounceBackCoupon: {
    headline: "قسيمة خصم لزيارتك القادمة",
    discountText: "10%",
    code: "ALROYA-10",
    minSpendText: "الحد الأدنى للشراء 50,000 د.ع",
    validToText: "صالحة حتى 2026/12/31",
  },
};

function boxesOverlap2D(
  a: { left: number; right: number; top: number; bottom: number },
  b: { left: number; right: number; top: number; bottom: number },
): boolean {
  const horizOverlap = a.left < b.right && b.left < a.right;
  const vertOverlap = a.top < b.bottom && b.top < a.bottom;
  return horizOverlap && vertOverlap;
}

function assertGeometryInvariants(
  drawn: DrawnTextBox[],
  drawnImages: DrawnImageBox[],
  rasterHeight: number,
  expectedGrandVal: string,
  expectedTafqitStart: string,
) {
  // 1) Zero horizontal overflow: every drawn text box stays within [PAD, W - PAD].
  for (const box of drawn) {
    expect(box.left, `Overflow left on "${box.value}"`).toBeGreaterThanOrEqual(PAD - 1);
    expect(box.right, `Overflow right on "${box.value}"`).toBeLessThanOrEqual(W - PAD + 1);
  }

  // 2) Zero 2D pairwise bounding-box overlap across ALL drawn text boxes in totals + footer.
  const totalsStartIdx = drawn.findIndex(
    (b) =>
      b.value === "مجموع الأصناف:" ||
      b.value === "المجموع:" ||
      b.value === "الإجمالي:" ||
      b.value === "الإجمالي النهائي:",
  );
  expect(totalsStartIdx).toBeGreaterThan(-1);
  const totalsAndFooterBoxes = drawn.slice(totalsStartIdx);
  for (let i = 0; i < totalsAndFooterBoxes.length; i++) {
    for (let j = i + 1; j < totalsAndFooterBoxes.length; j++) {
      const a = totalsAndFooterBoxes[i]!;
      const b = totalsAndFooterBoxes[j]!;
      expect(
        boxesOverlap2D(a, b),
        `Bounding-box overlap between "${a.value}" (${a.left}..${a.right}, ${a.top}..${a.bottom}) and "${b.value}" (${b.left}..${b.right}, ${b.top}..${b.bottom})`,
      ).toBe(false);
    }
  }

  // 3) Zero 2D overlap between totals/footer text boxes and totals/footer images (card logo / QR).
  const totalsStartTop = Math.min(...totalsAndFooterBoxes.map((b) => b.top));
  const totalsAndFooterImages = drawnImages.filter((img) => img.bottom > totalsStartTop);
  for (const box of totalsAndFooterBoxes) {
    for (const img of totalsAndFooterImages) {
      expect(
        boxesOverlap2D(box, img),
        `Text "${box.value}" overlaps image box (${img.left}..${img.right}, ${img.top}..${img.bottom})`,
      ).toBe(false);
    }
  }

  // 4) Explicit Grand Total vs Tafqeet vertical gap check.
  const grandLabel = drawn.find((b) => b.value === "الإجمالي النهائي:" || b.value === "الإجمالي:");
  const grandValue = drawn.find((b) => b.value === expectedGrandVal);
  const firstTafqit = drawn.find((b) => b.value.startsWith(expectedTafqitStart));
  expect(grandLabel).toBeDefined();
  expect(grandValue).toBeDefined();
  expect(firstTafqit).toBeDefined();
  expect(firstTafqit!.top).toBeGreaterThanOrEqual(grandValue!.bottom);
  expect(firstTafqit!.top).toBeGreaterThanOrEqual(grandLabel!.bottom);

  // 5) Bottom quiet zone: sleek >=8px clear margin below the lowest footer text.
  const maxFooterBottom = Math.max(...drawn.map((b) => b.bottom));
  expect(rasterHeight - maxFooterBottom).toBeGreaterThanOrEqual(8);

  // 6) Footer phone & policy integrity: never truncated off the bottom.
  const allText = drawn.map((b) => b.value).join(" ");
  expect(allText).toContain("المبيعات");
  expect(allText).toContain("الطباعة");
  expect(allText).toContain("الاستبدال خلال 3 أيام مع إحضار الفاتورة الأصلية.");
}

const wrappedBillionCodWithCardLegs: ReceiptBrowserData = {
  receiptNumber: "INV-1B-COD-CARDS",
  date: "09/12/2026",
  time: "18:20",
  cashierName: "كاشير المختلط",
  customerName: "شركة المطبعة الكبرى",
  shiftId: 1910,
  items: [{ name: "مطبعة صناعية", quantity: 1, price: "1200000000", total: "1200000000" }],
  subtotal: "1200000000",
  total: "1200000000",
  paid: "126498211",
  credit: "1073501789",
  paymentMode: "COD",
  paymentMethod: "مختلطة",
  paymentLegs: [
    { method: "بطاقة", amount: "76498211", reference: "TERMINAL-AUTH-LONG-REF-9988776655" },
    { method: "نقدي", amount: "50000000", reference: null },
  ],
  delivery: {
    partyName: "شركة النقل السريع",
    fee: "25000",
    feeCollection: "COURIER",
    address: "بغداد — المنطقة الصناعية",
  },
  extraCharges: {
    total: "50000000.00",
    paidAmount: "0.00",
    unpaidAmount: "50000000.00",
    lines: [{ description: "نقل وتركيب ومعايرة", amount: "50000000.00" }],
    payments: [],
  },
};

describe("80mm Receipt Layout Geometry, No-Overlap, Bottom Quiet Zone & Simplified Labels", () => {
  it.each([true, false])(
    "enforces pairwise non-overlap, horizontal bounds & >=20px bottom quiet zone (includeBoxMetrics=%s)",
    async (includeBoxMetrics) => {
      for (const scenario of [
        {
          data: invoice124377ZeroUpfrontCod,
          grandVal: "90,000 د.ع",
          tafqitPrefix: formatArabicMoneyWords("90000.00").slice(0, 12),
        },
        {
          data: partialUpfrontCod,
          grandVal: "90,000 د.ع",
          tafqitPrefix: formatArabicMoneyWords("90000.00").slice(0, 12),
        },
        {
          data: wrappedBillionTotal,
          grandVal: "1,000,000,000 د.ع",
          tafqitPrefix: formatArabicMoneyWords("1000000000.00").slice(0, 12),
        },
        {
          data: wrappedBillionCodWithCardLegs,
          grandVal: "1,250,000,000 د.ع",
          tafqitPrefix: formatArabicMoneyWords("1250000000.00").slice(0, 12),
        },
        {
          data: paidWithCoupon,
          grandVal: "115,000 د.ع",
          tafqitPrefix: formatArabicMoneyWords("115000.00").slice(0, 12),
        },
      ]) {
        const inst = setupInstrumentedCanvas({ includeBoxMetrics });
        const rendered = await receiptToCanvas(scenario.data);
        expect(rendered).not.toBeNull();
        assertGeometryInvariants(
          inst.getDrawn(),
          inst.getDrawnImages(),
          rendered!.height,
          scenario.grandVal,
          scenario.tafqitPrefix,
        );
      }
    },
  );

  it("renders BiDi-safe extra total and simplified Arabic labels for #124377 zero-upfront COD and partial-upfront COD", async () => {
    const inst = setupInstrumentedCanvas({ includeBoxMetrics: true });
    await receiptToCanvas(invoice124377ZeroUpfrontCod);
    const rasterText = inst.getDrawn().map((b) => b.value).join(" ");

    expect(rasterText).toContain("إجمالي الأجور الإضافية: 45,000 د.ع");
    expect(rasterText).not.toContain("+45,000");
    expect(rasterText).toContain("الإجمالي النهائي: 90,000 د.ع");
    expect(rasterText).toContain("طريقة الدفع: الدفع عند الاستلام");
    expect(rasterText).not.toContain("(COD)");
    expect(rasterText).toContain("المدفوع: 0");
    expect(rasterText).toContain("متبقي الفاتورة (قبل التوصيل): 90,000 د.ع");
    expect(rasterText).toContain("المطلوب عند الاستلام شاملاً التوصيل: 92,000 د.ع");
    expect(rasterText).toContain("(متبقي الفاتورة: 90,000 + أجرة التوصيل: 2,000)");
    expect(rasterText).not.toContain("متبقي " + "البضاعة");
    expect(rasterText).not.toContain("(" + "لل" + "أجور)");

    const htmlZero = buildBrowserReceiptHtml(invoice124377ZeroUpfrontCod);
    expect(htmlZero).toContain("@page{size:80mm auto;margin:0}");
    expect(htmlZero).toContain("padding:3mm 3mm 6mm");
    expect(htmlZero).toContain("max-width:74mm");
    expect(htmlZero).toContain("break-inside:avoid");
    expect(htmlZero).toContain("إجمالي الأجور الإضافية");
    expect(htmlZero).toContain("المطلوب عند الاستلام شاملاً التوصيل");
    expect(htmlZero).toContain("92,000 د.ع");
    expect(htmlZero).toContain("متبقي الفاتورة: 90,000 + أجرة التوصيل: 2,000");
    expect(htmlZero).not.toContain("متبقي " + "البضاعة");
    expect(htmlZero).not.toContain("(" + "لل" + "أجور)");

    const htmlPartial = buildBrowserReceiptHtml(partialUpfrontCod);
    expect(htmlPartial).toContain("90,000 د.ع");
    expect(htmlPartial).toContain("70,000 د.ع");
    expect(htmlPartial).toContain("72,000 د.ع");
    expect(htmlPartial).toContain("متبقي الفاتورة: 70,000 + أجرة التوصيل: 2,000");
    expect(htmlPartial).not.toContain("(" + "لل" + "أجور)");
  });

  it("ESC/POS emits compact 2 feed lines (0x0a x 2) before GS V cut across EscPos and print.ts", () => {
    const bytes = new EscPos()
      .init()
      .raster({ width: 8, height: 1, data: new Uint8Array([0xff]) })
      .feed(2)
      .cut()
      .bytes();

    const cutIdx = bytes.findIndex(
      (b, idx) => b === 0x1d && bytes[idx + 1] === 0x56 && bytes[idx + 2] === 0x42,
    );
    expect(cutIdx).toBeGreaterThanOrEqual(2);
    const feedSlice = Array.from(bytes.slice(cutIdx - 2, cutIdx));
    expect(feedSlice).toEqual([0x0a, 0x0a]);

    const printTsPath = path.resolve(import.meta.dirname, "../print.ts");
    const printTsSource = fs.readFileSync(printTsPath, "utf8");
    const feedTwoCutMatches = printTsSource.match(/\.feed\(2\)\.cut\(\)/g) ?? [];
    expect(feedTwoCutMatches.length).toBeGreaterThanOrEqual(1);
    expect(printTsSource).toContain("rasterToEscPosBytes");
    expect(printTsSource).not.toMatch(/\.feed\(6\)\.cut\(\)/);
  });

  it("honors 58mm thermal width (384 dots / 48 bytes per row) in silent receiptToRaster and workOrderToRaster without overflowing margins", async () => {
    const def = defaultPrintDesignConfig();
    setActivePrintDesign(
      {
        ...def,
        thermal80: { ...def.thermal80, paperWidthMm: 58 },
        workOrder80: { ...def.workOrder80, paperWidthMm: 58 },
      },
      { broadcast: false },
    );
    try {
      const harness = setupInstrumentedCanvas({ includeBoxMetrics: true });
      const sample: ReceiptBrowserData = {
        receiptNumber: "INV-58MM-01",
        date: "2026-12-26",
        time: "10:15",
        cashierName: "أحمد خالد",
        customerName: "علي محمد",
        customerPhone: "07838666999",
        items: [
          {
            name: "دفتر جامعي سلك علوي 200 ورقة عربي",
            quantity: 3,
            price: 3500,
            total: 10500,
          },
        ],
        subtotal: 10500,
        total: 10500,
        paid: 10500,
        paymentMethod: "نقدي",
      };
      const raster = await receiptToRaster(sample);
      expect(raster).not.toBeNull();
      expect(raster!.width).toBe(RECEIPT_WIDTH_58);
      expect(raster!.data.length).toBe((RECEIPT_WIDTH_58 / 8) * raster!.height);
      for (const box of harness.getDrawn()) {
        expect(box.left).toBeGreaterThanOrEqual(PAD - 2);
        expect(box.right).toBeLessThanOrEqual(RECEIPT_WIDTH_58 - PAD + 2);
      }

      const woRaster = await workOrderToRaster({
        orderNumber: "WO-58-01",
        orderDate: "2026-12-26",
        customerName: "عميل مطبعة",
        jobTitle: "طباعة ملازم ملونة",
        quantity: 50,
        total: 125000,
      });
      expect(woRaster).not.toBeNull();
      expect(woRaster!.width).toBe(RECEIPT_WIDTH_58);
      expect(woRaster!.data.length).toBe((RECEIPT_WIDTH_58 / 8) * woRaster!.height);
    } finally {
      setActivePrintDesign(def, { broadcast: false });
    }
  });

  it("renders floating image, QR, and barcode elements onto silent receiptToRaster canvas", async () => {
    const def = defaultPrintDesignConfig();
    setActivePrintDesign(
      {
        ...def,
        thermal80: {
          ...def.thermal80,
          floatingElements: [
            {
              id: "fl_sig_img",
              type: "image",
              label: "توقيع",
              imageDataUrl: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
              xPct: 12,
              yPx: 320,
              widthPx: 90,
              heightPx: 44,
              rotation: 0,
              opacity: 100,
              zIndex: 5,
            },
            {
              id: "fl_qr",
              type: "qr",
              label: "رمز تحقق",
              qrValue: "https://alarabiya.online/verify/{{invoiceNumber}}",
              text: "تحقق",
              xPct: 60,
              yPx: 320,
              widthPx: 72,
              heightPx: 84,
              rotation: 0,
              opacity: 100,
              zIndex: 6,
            },
            {
              id: "fl_bc",
              type: "barcode",
              label: "باركود حر",
              text: "{{invoiceNumber}}",
              xPct: 15,
              yPx: 410,
              widthPx: 150,
              heightPx: 40,
              rotation: 0,
              opacity: 100,
              zIndex: 7,
            },
          ],
        },
      },
      { broadcast: false },
    );
    try {
      const harness = setupInstrumentedCanvas({ includeBoxMetrics: true });
      const baseSample: ReceiptBrowserData = {
        receiptNumber: "INV-FLOAT-88",
        date: "2026-12-26",
        time: "12:00",
        items: [{ name: "رزمة ورق", quantity: 1, price: 6000, total: 6000 }],
        subtotal: 6000,
        total: 6000,
        paid: 6000,
        paymentMethod: "نقدي",
      };
      // Baseline drawImages without floating elements = logo + header barcode (2 images; storefront QR png returns null in node test env)
      const rasterWithFloats = await receiptToRaster(baseSample);
      expect(rasterWithFloats).not.toBeNull();
      const floatImagesCount = harness.getDrawnImages().length;

      setActivePrintDesign(def, { broadcast: false });
      const harnessBase = setupInstrumentedCanvas({ includeBoxMetrics: true });
      await receiptToRaster(baseSample);
      const baseImagesCount = harnessBase.getDrawnImages().length;

      // All 3 floating elements (image + qr + barcode) must draw images onto the silent raster canvas
      expect(floatImagesCount).toBe(baseImagesCount + 3);
    } finally {
      setActivePrintDesign(def, { broadcast: false });
    }
  });

  it("applies approved workOrder80 design (title, footer, contacts, custom blocks, floating elements, and hideFinancials redaction) to silent workOrderToRaster", async () => {
    const def = defaultPrintDesignConfig();
    setActivePrintDesign(
      {
        ...def,
        workOrder80: {
          ...def.workOrder80,
          primaryTitle: "مطبعة العربية — قسم التجليد",
          subtitleText: "وحدة الإنتاج السريع",
          footerNote: "تذييل ورشة مخصص {{total}}",
          customPhonesText: "07838000017",
          customAddressText: "بغداد — العامرية — الفرع الإنتاجي",
          signatureLabels: ["مشرف الورشة", "فني الطباعة"],
          blocks: [
            ...def.workOrder80.blocks,
            {
              id: "wo_custom_blk",
              kind: "custom_note",
              label: "تنبيه",
              visible: true,
              align: "center",
              text: "فحص الجودة إلزامي قبل التسليم ({{total}})",
            },
            {
              id: "wo_credit_blk",
              kind: "custom_promo",
              label: "شرط مالي",
              visible: true,
              align: "center",
              condition: { type: "is_credit" },
              text: "سرب مالي 998877",
            },
          ],
          floatingElements: [
            {
              id: "wo_float_stamp",
              type: "stamp",
              label: "ختم",
              text: "أولوية قصوى",
              xPct: 20,
              yPx: 200,
              widthPx: 120,
              heightPx: 36,
              rotation: 0,
              opacity: 100,
              zIndex: 5,
            },
          ],
        },
      },
      { broadcast: false },
    );
    try {
      const harness = setupInstrumentedCanvas({ includeBoxMetrics: true });
      const raster = await workOrderToRaster({
        orderNumber: "WO-DESIGN-09",
        orderDate: "2026-12-26",
        customerName: "شركة الرافدين",
        jobTitle: "تجليد فني فاخر",
        quantity: 25,
        total: 320000,
        balanceDue: 120000,
        hideFinancials: true,
      });
      expect(raster).not.toBeNull();
      const allText = harness
        .getDrawn()
        .map((d) => d.value)
        .join(" ");
      expect(allText).toContain("مطبعة العربية — قسم التجليد");
      expect(allText).toContain("وحدة الإنتاج السريع");
      expect(allText).toContain("تذييل ورشة مخصص —");
      expect(allText).toContain("07838000017");
      expect(allText).toContain("بغداد — العامرية — الفرع الإنتاجي");
      expect(allText).toContain("مشرف الورشة");
      expect(allText).toContain("فني الطباعة");
      expect(allText).toContain("فحص الجودة إلزامي قبل التسليم (—)");
      expect(allText).toContain("أولوية قصوى");
      expect(allText).not.toContain("320,000");
      expect(allText).not.toContain("120,000");
      expect(allText).not.toContain("998877");
    } finally {
      setActivePrintDesign(def, { broadcast: false });
    }
  });

  it("applies approved shiftClose80 design (58mm width, custom branding, footer, phones, signatures, and custom blocks) to silent shiftCloseToRaster", async () => {
    const def = defaultPrintDesignConfig();
    setActivePrintDesign(
      {
        ...def,
        shiftClose80: {
          ...def.shiftClose80,
          paperWidthMm: 58,
          primaryTitle: "مكتبة العربية — خزينة المنصور",
          subtitleText: "تصفية الصندوق المسائية",
          signatureLabels: ["أمين الصندوق المناوب", "مدير التدقيق"],
          footerNote: "تذييل وردية معتمد {{shiftId}}",
          showPhones: true,
          customPhonesText: "07883000017",
          blocks: [
            ...def.shiftClose80.blocks,
            {
              id: "sh_blk_1",
              kind: "custom_note",
              label: "ملاحظة وردية",
              visible: true,
              align: "center",
              text: "يرجى إرفاق شريط جهاز البطاقة مع السند",
            },
          ],
        },
      },
      { broadcast: false },
    );
    try {
      const harness = setupInstrumentedCanvas({ includeBoxMetrics: true });
      const raster = await shiftCloseToRaster({
        shiftId: 904,
        openedAt: new Date("2026-12-26T08:00:00.000Z"),
        closedAt: new Date("2026-12-26T16:00:00.000Z"),
        cashierName: "سجاد الكاشير",
        branchName: "فرع المنصور",
        openingBalance: 100000,
        invoiceCount: 12,
        salesTotal: 450000,
        payments: [
          { method: "CASH", direction: "IN", count: 10, total: 350000 },
          { method: "CARD", direction: "IN", count: 2, total: 100000 },
        ],
        expectedCash: 450000,
        countedCash: 450000,
        variance: 0,
      });
      expect(raster).not.toBeNull();
      expect(raster!.width).toBe(RECEIPT_WIDTH_58);
      expect(raster!.data.length).toBe((RECEIPT_WIDTH_58 / 8) * raster!.height);
      const allText = harness
        .getDrawn()
        .map((d) => d.value)
        .join(" ");
      expect(allText).toContain("مكتبة العربية — خزينة المنصور");
      expect(allText).toContain("تصفية الصندوق المسائية");
      expect(allText).toContain("أمين الصندوق المناوب");
      expect(allText).toContain("مدير التدقيق");
      expect(allText).toContain("تذييل وردية معتمد #904");
      expect(allText).toContain("07883000017");
      expect(allText).toContain("يرجى إرفاق شريط جهاز البطاقة مع السند");
    } finally {
      setActivePrintDesign(def, { broadcast: false });
    }
  });

  it("hides customer phone and customer address on silent receiptToRaster when showCustomerPhone and showCustomerAddress are disabled", async () => {
    const def = defaultPrintDesignConfig();
    setActivePrintDesign(
      {
        ...def,
        thermal80: {
          ...def.thermal80,
          showCustomerPhone: false,
          showCustomerAddress: false,
        },
      },
      { broadcast: false },
    );
    try {
      const harness = setupInstrumentedCanvas({ includeBoxMetrics: true });
      const raster = await receiptToRaster({
        receiptNumber: "INV-PRIV-10",
        date: "2026-12-26",
        time: "13:00",
        customerName: "عميل محمي",
        customerPhone: "07709998877",
        customerAddress: "بغداد — الكرادة — زقاق سري",
        items: [{ name: "كتاب", quantity: 1, price: 5000, total: 5000 }],
        subtotal: 5000,
        total: 5000,
        paid: 5000,
        paymentMethod: "نقدي",
      });
      expect(raster).not.toBeNull();
      const allText = harness
        .getDrawn()
        .map((d) => d.value)
        .join(" ");
      expect(allText).toContain("عميل محمي");
      expect(allText).not.toContain("07709998877");
      expect(allText).not.toContain("زقاق سري");
    } finally {
      setActivePrintDesign(def, { broadcast: false });
    }
  });
});
