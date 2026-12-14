// @vitest-environment jsdom
import { PDFDocument } from "pdf-lib";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildRemittanceReceiptDoc } from "@/components/delivery/printRemittanceReceipt";
import { buildCheckoutAllocationReceiptDoc } from "@/components/pos/printChargeReceipt";
import {
  buildCourierAssignmentMessage,
  buildInvoiceMessage,
} from "@/lib/whatsapp";
import {
  computeInvoiceClaim,
  generateOfficialDocumentPdf,
} from "../../../../../server/services/officialDocumentPdf";
import {
  buildInstallmentPaymentDoc,
  buildInvoicePaymentDoc,
  buildOrderCancellationDoc,
  buildPosDeliveryShippingLabelData,
  buildShortfallSettlementDoc,
} from "../cashierLifecycleReceipts";
import { buildShiftCloseHtml } from "../docs/shift";
import {
  buildDepositReceiptDoc,
  buildDraftTicketDoc,
} from "../draftTicket";
import { invoiceDetailPrintData } from "../invoiceDetailPrintData";
import { invoiceToReceipt } from "../invoiceReceipt";
import { invoiceToShippingLabel } from "../invoiceShippingLabel";
import { buildCompanyStatementReceiptDoc } from "../printCompanyStatementReceipt";
import { buildSalesInvoiceV2Html, buildVoucherV2Body } from "../printTemplatesV2";
import { buildBrowserReceiptHtml } from "../receiptLayoutHtml";
import { receiptToCanvas } from "../receiptRaster";
import { docToHtml } from "../render";
import { shiftCloseToCanvas } from "../shiftRaster";
import { shippingLabelHtml } from "../shippingLabel";
import {
  buildVoucherReceiptDoc,
  voucherPrintToV2Data,
} from "../voucherPrint";
import { workflowPrintPackHtml } from "../workflowDocuments";
import { workOrderToCanvas } from "../workOrderRaster";

function parsePx(font: string): number {
  const m = font.match(/(\d+(?:\.\d+)?)px/);
  return m ? Number(m[1]) : 18;
}

function createCanvasProbe(charWidthFactor = 0.45) {
  let texts: Array<{
    text: string;
    x: number;
    y: number;
    font: string;
    top: number;
    bottom: number;
    left: number;
    right: number;
  }> = [];
  let lines: Array<{ y1: number; y2: number; lineWidth: number }> = [];
  let rects: Array<{ x: number; y: number; w: number; h: number }> = [];
  let curMoveY = 0;
  let minPathY = Infinity;
  let maxPathY = -Infinity;

  const context = {
    save: vi.fn(),
    restore: vi.fn(),
    fillRect: vi.fn((x: number, y: number, w: number, h: number) => {
      if (w >= 576 && h > 20) {
        texts = [];
        lines = [];
        rects = [];
      } else {
        rects.push({ x, y, w, h });
      }
    }),
    drawImage: vi.fn(),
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
        top: y - px * 0.72,
        bottom: y + px * 0.28,
        left,
        right,
      });
    }),
    setLineDash: vi.fn(),
    beginPath: vi.fn(() => {
      minPathY = Infinity;
      maxPathY = -Infinity;
    }),
    moveTo: vi.fn((_x: number, y: number) => {
      curMoveY = y;
      minPathY = Math.min(minPathY, y);
      maxPathY = Math.max(maxPathY, y);
    }),
    lineTo: vi.fn((_x: number, y: number) => {
      minPathY = Math.min(minPathY, y, curMoveY);
      maxPathY = Math.max(maxPathY, y, curMoveY);
    }),
    stroke: vi.fn(() => {
      if (Number.isFinite(minPathY)) {
        lines.push({
          y1: minPathY,
          y2: maxPathY,
          lineWidth: context.lineWidth,
        });
      }
    }),
    arcTo: vi.fn((_x1: number, y1: number, _x2: number, y2: number) => {
      minPathY = Math.min(minPathY, y1, y2);
      maxPathY = Math.max(maxPathY, y1, y2);
    }),
    closePath: vi.fn(),
    fill: vi.fn(() => {
      if (Number.isFinite(minPathY) && maxPathY > minPathY) {
        rects.push({ x: 16, y: minPathY, w: 544, h: maxPathY - minPathY });
      }
    }),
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
    createElement: (tag: string) =>
      tag === "canvas" ? canvas : globalThis.document?.createElement?.(tag),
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
    getTexts: () => texts,
    getLines: () => lines,
    getRects: () => rects,
  };
}

describe("Forensic Operational & Print Parity Suite (PR-01..PR-09, OP-01..OP-06, BS-01/06/08)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("PR-01: zero-upfront COD never renders leftover CARD method as paid on receipt or raster", async () => {
    const receipt = invoiceToReceipt({
      invoiceNumber: "INV-COD-CARD-LEFTOVER",
      invoiceDate: "2026-12-14T10:00:00Z",
      subtotal: "45000.00",
      total: "45000.00",
      paidAmount: "0.00",
      paymentMode: "COD",
      paymentMethod: "CARD",
      courierName: "شركة النور",
      courierFee: "5000.00",
      courierFeeCollection: "COURIER",
      items: [{ productName: "قرطاسية", quantity: "1", unitPrice: "45000.00", total: "45000.00" }],
    });

    expect(receipt.paid).toBe("0");
    expect(receipt.paymentMethod).toBe("الدفع عند الاستلام");

    const html = buildBrowserReceiptHtml({
      ...receipt,
      paymentMethod: "CARD",
    });
    expect(html).toContain("الدفع عند الاستلام");
    expect(html).not.toContain("/visa-mastercard.png");
    expect(html).toContain("50,000 د.ع");

    const probe = createCanvasProbe();
    await receiptToCanvas({ ...receipt, paymentMethod: "CARD" });
    const drawnText = probe.getTexts().map((t) => t.text).join(" ");
    expect(drawnText).toContain("طريقة الدفع: الدفع عند الاستلام");
    expect(drawnText).not.toContain("بطاقة");
  });

  it("PR-02 & PR-04: shipping labels include unpaid extraCharges in COD, guard pure CREDIT as 0 IQD, print free-shipping warning, and never hardcode بغداد", async () => {
    // 1) Invoice #124377 pattern: 45k goods paid + 45k unpaid extraCharges + 2k courier fee => 47,000 COD
    const codWithExtras = invoiceToShippingLabel({
      invoiceNumber: "124377",
      invoiceDate: "2026-12-14T10:00:00Z",
      total: "45000.00",
      paidAmount: "45000.00",
      paymentMode: "COD",
      courierName: "مندوب المنصور",
      courierFee: "2000.00",
      courierFeeCollection: "COURIER",
      deliveryGovernorate: null,
      deliveryAddress: "شارع 14 رمضان",
      extraCharges: {
        total: "45000.00",
        paidAmount: "0.00",
        unpaidAmount: "45000.00",
        lines: [{ description: "سحب صور", amount: "45000.00" }],
        payments: [],
      },
      items: [{ productName: "ألبوم", quantity: 1 }],
    });
    expect(codWithExtras.total).toBe("47000.00");
    expect(codWithExtras.paymentState).toBe("COD");

    const missingGovHtml = await shippingLabelHtml(codWithExtras);
    expect(missingGovHtml).toContain("47,000");
    expect(missingGovHtml).toContain("غير محددة");
    expect(missingGovHtml).not.toContain(">بغداد<");

    // 2) Pure CREDIT invoice never demands cash at door + free shipping warning
    const pureCreditLabel = invoiceToShippingLabel({
      invoiceNumber: "INV-CREDIT-FREE",
      invoiceDate: "2026-12-14T10:00:00Z",
      total: "60000.00",
      paidAmount: "0.00",
      paymentMode: "CREDIT",
      collectCreditOnDelivery: false,
      deliveryFree: true,
      deliveryWaivedAmount: "5000.00",
      courierFee: "5000.00",
      courierFeeCollection: "SHOP",
      deliveryGovernorate: "basra",
      items: [{ productName: "ورق A4", quantity: 5 }],
    });
    expect(pureCreditLabel.total).toBe("0.00");
    expect(pureCreditLabel.paymentState).toBe("CREDIT");
    const creditHtml = await shippingLabelHtml(pureCreditLabel);
    expect(creditHtml).toContain("البصرة");
    expect(creditHtml).toContain("0 د.ع — حساب آجل");
    expect(creditHtml).toContain("عرض توصيل مجاني — لا تقبض أجرة توصيل من الزبون");
    expect(creditHtml).not.toContain("فقط صفر");

    // 3) POS delivery shipping label also includes unpaid extraCharges & pure CREDIT protection
    const posWithExtras = buildPosDeliveryShippingLabelData({
      invoiceNumber: "POS-900",
      invoiceId: 900,
      total: 40000,
      received: 40000,
      paymentMode: "COD",
      extraCharges: {
        total: "15000.00",
        paidAmount: "5000.00",
        unpaidAmount: "10000.00",
        lines: [{ description: "تغليف", amount: "15000.00" }],
        payments: [],
      },
      delivery: {
        partyName: "شركة البرق",
        fee: "5000",
        feeCollection: "SHOP",
        governorate: "erbil",
      },
      lines: [{ name: "بكج هدية", unit: "عدد", qty: 1 }],
    });
    expect(posWithExtras.total).toBe("10000.00");
    expect(posWithExtras.freeShippingPromo).toBe(true);
  });

  it("PR-03, PR-08 & OP-02: CompanyStatement, Remittance, and Shortfall receipts balance with Decimal, localize enums, omit zero shortfall, and split Cash vs Card", async () => {
    // 1) Pure CARD company statement never claims cash entered drawer
    const cardStmt = buildCompanyStatementReceiptDoc({
      companyName: "شركة السريع",
      statementNumber: "STMT-2026-88",
      remittanceNumber: "REM-88",
      deliveriesConfirmed: 4,
      collectedTotal: "100000.00",
      feesTotal: "10000.00",
      deductionsTotal: "15000.00",
      netRemitted: "75000.00",
      payments: [{ method: "CARD", amount: "75000.00", reference: "MC-7744" }],
    });
    const cardStmtDump = JSON.stringify(cardStmt);
    expect(cardStmtDump).not.toContain("صافي النقد المورّد للدرج");
    expect(cardStmtDump).toContain("مقاصة أجور توصيل على المكتبة / مدفوعة مسبقاً");
    expect(cardStmtDump).toContain("النقد الفعلي الداخل للدرج");
    expect(cardStmtDump).toContain("0 د.ع");
    expect(cardStmtDump).toContain("المسدّد بالبطاقة (مرجع #MC-7744)");
    expect(cardStmtDump).toContain("75,000 د.ع");

    // 1b) Server recordCompanyStatement scalar response (cashRemitted/cardRemitted/paymentMethod without payments[])
    const serverCardStmt = buildCompanyStatementReceiptDoc({
      companyName: "شركة البرق",
      statementNumber: "STMT-2026-99",
      remittanceNumber: "REM-99",
      deliveriesConfirmed: 2,
      collectedTotal: "12000.00",
      feesTotal: "2000.00",
      deductionsTotal: "2000.00",
      netRemitted: "10000.00",
      cashRemitted: "0.00",
      cardRemitted: "10000.00",
      paymentMethod: "CARD",
    });
    const serverCardStmtDump = JSON.stringify(serverCardStmt);
    expect(serverCardStmtDump).toContain("النقد الفعلي الداخل للدرج");
    expect(serverCardStmtDump).toContain("0 د.ع");
    expect(serverCardStmtDump).toContain("المسدّد بالبطاقة");
    expect(serverCardStmtDump).toContain("10,000 د.ع");

    const serverSplitStmt = buildCompanyStatementReceiptDoc({
      companyName: "شركة البرق",
      statementNumber: "STMT-2026-100",
      remittanceNumber: "REM-100",
      deliveriesConfirmed: 2,
      collectedTotal: "12000.00",
      feesTotal: "2000.00",
      deductionsTotal: "2000.00",
      netRemitted: "10000.00",
      cashRemitted: "4000.00",
      cardRemitted: "6000.00",
      paymentMethod: "MIXED",
    });
    const serverSplitStmtDump = JSON.stringify(serverSplitStmt);
    expect(serverSplitStmtDump).toContain("4,000 د.ع");
    expect(serverSplitStmtDump).toContain("6,000 د.ع");
    expect(serverSplitStmtDump).toContain("مقسّم (نقدي + بطاقة)");

    // 2) SPLIT (CASH + CARD) remittance receipt with zero shortfall
    const splitRemit = buildRemittanceReceiptDoc("مندوب الكرخ", {
      remittanceNumber: "REM-SPLIT-01",
      collectedTotal: "100000.00",
      feesTotal: "10000.00",
      netRemitted: "90000.00",
      shortfallTotal: "0.00",
      paymentMethod: "CASH",
      cashBucket: "DRAWER",
      shiftId: 1909,
      cashierName: "أحمد",
      payments: [
        { method: "CASH", amount: "40000.00", cashBucket: "DRAWER", shiftId: 1909 },
        { method: "CARD", amount: "50000.00", reference: "POS-5511" },
      ],
    });
    expect(splitRemit).not.toBeNull();
    const remitMeta = splitRemit!.meta.join(" | ");
    expect(remitMeta).not.toContain("CASH");
    expect(remitMeta).not.toContain("DRAWER");
    expect(remitMeta).toContain("مقسّم (نقدي + بطاقة)");
    expect(remitMeta).toContain("درج وردية #1909");

    const remitTotalsLabels = (splitRemit!.totals ?? []).map((t) => t.label);
    expect(remitTotalsLabels).not.toContain("عجز باقٍ في عهدة الجهة");
    expect(remitTotalsLabels).toContain("النقد الفعلي الداخل للدرج");
    expect(remitTotalsLabels).toContain("المسدّد بالبطاقة (مرجع #POS-5511)");
    const emphasizedRow = (splitRemit!.totals ?? []).find((t) => t.emphasize === true);
    expect(emphasizedRow?.label).toBe("صافي التوريد المستلم");
    expect(emphasizedRow?.value).toBe("90,000 د.ع");

    // When shortfall > 0, shortfall row appears while صافي التوريد المستلم stays emphasized
    const shortfallRemit = buildRemittanceReceiptDoc("مندوب الرصافة", {
      remittanceNumber: "REM-SHF-02",
      collectedTotal: "50000.00",
      feesTotal: "0.00",
      netRemitted: "45000.00",
      shortfallTotal: "5000.00",
      paymentMethod: "CASH",
      cashBucket: "TREASURY",
    });
    expect((shortfallRemit!.totals ?? []).some((t) => t.label === "عجز باقٍ في عهدة الجهة")).toBe(true);
    expect((shortfallRemit!.totals ?? []).find((t) => t.emphasize)?.label).toBe("صافي التوريد المستلم");
    expect(shortfallRemit!.meta.join(" ")).toContain("خزينة الفرع");

    // 3) Shortfall settlement voucher with split tender
    const shortfallSettlement = buildShortfallSettlementDoc({
      partyName: "مندوب الكرادة",
      voucherNumber: "SHF-SET-9",
      amount: "30000.00",
      shiftId: 1912,
      payments: [
        { method: "CASH", amount: "10000.00", cashBucket: "DRAWER", shiftId: 1912 },
        { method: "CARD", amount: "20000.00", reference: "AUTH-302" },
      ],
    });
    const shfHtml = await docToHtml(shortfallSettlement);
    expect(shfHtml).toContain("النقد الفعلي الداخل للدرج");
    expect(shfHtml).toContain("10,000 د.ع");
    expect(shfHtml).toContain("المسدّد بالبطاقة (مرجع #AUTH-302)");
    expect(shfHtml).toContain("20,000 د.ع");
    expect(shfHtml).toContain("درج وردية #1912");
  });

  it("PR-05: workflowPrintPackHtml preserves sanitized <style> blocks inside <body> and fragments while stripping @import and scripts", () => {
    const fragmentWithBodyStyle =
      "<div><style>@import url('https://evil.example/a.css'); table.custom-pack{border:2px solid #000;font-weight:900}</style><table class='custom-pack'><tr><td>بند التوصيل</td></tr></table><script>alert(1)</script></div>";
    const packHtml = workflowPrintPackHtml([
      { title: "سند سير العمل", html: fragmentWithBodyStyle },
    ]);
    expect(packHtml).toContain("table.custom-pack{border:2px solid #000;font-weight:900}");
    expect(packHtml).toContain("بند التوصيل");
    expect(packHtml).not.toContain("@import");
    expect(packHtml).not.toContain("evil.example");
    expect(packHtml).not.toContain("alert(1)");
  });

  it("PR-06, PR-07, PR-08 & BS-06: enforces COD box & work-order rule clearances, courier fee below A4 Grand Total, cashRounding preservation, and dead-doc Tafqit suppression", async () => {
    // 1) Thermal COD box top border sits strictly below أجرة التوصيل descenders
    const receiptProbe = createCanvasProbe(0.45);
    await receiptToCanvas({
      receiptNumber: "INV-GEOM-COD",
      date: "14/12/2026",
      items: [{ name: "مجموعة أقلام", quantity: 1, price: "25000", total: "25000" }],
      subtotal: "25000",
      cashRounding: "-150",
      total: "24850",
      paid: "0",
      credit: "24850",
      paymentMode: "COD",
      delivery: {
        partyName: "مندوب الفرع",
        fee: "5000",
        feeCollection: "COURIER",
      },
    });
    const rTexts = receiptProbe.getTexts();
    const deliveryFeeLabel = rTexts.find((t) => t.text === "أجرة التوصيل:");
    const codBoxLabel = rTexts.find((t) => t.text === "المطلوب عند الاستلام شاملاً التوصيل:");
    expect(deliveryFeeLabel).toBeDefined();
    expect(codBoxLabel).toBeDefined();
    expect(codBoxLabel!.top - deliveryFeeLabel!.bottom).toBeGreaterThanOrEqual(8);

    const codStrokeBoxes = receiptProbe
      .getLines()
      .filter((l) => l.lineWidth === 2 && l.y2 > l.y1 + 20);
    expect(codStrokeBoxes.length).toBeGreaterThanOrEqual(1);
    expect(codStrokeBoxes[0]!.y1).toBeGreaterThan(deliveryFeeLabel!.bottom + 2);

    // 2) Work-order title rule sits well below Arabic descenders of "أمر شغل — المطبعة"
    const woProbe = createCanvasProbe(0.45);
    await workOrderToCanvas({
      orderNumber: "WO-701",
      jobTitle: "فولدرات مطبوعة",
      total: "85000",
      paidUpfront: "25000",
      balanceDue: "60000",
    });
    const woTitle = woProbe.getTexts().find((t) => t.text === "أمر شغل — المطبعة");
    expect(woTitle).toBeDefined();
    const dividerBelowTitle = woProbe
      .getRects()
      .find((r) => r.h === 2 && r.y > woTitle!.y && r.y < woTitle!.y + 30);
    expect(dividerBelowTitle).toBeDefined();
    expect(dividerBelowTitle!.y).toBeGreaterThan(woTitle!.bottom + 4);

    // 3) A4 pass-through courier fee is visually BELOW الإجمالي المستحق + cashRoundingAdjustment preserved
    const detailData = invoiceDetailPrintData(
      {
        invoiceNumber: "INV-A4-ORDER",
        status: "PENDING",
        subtotal: "25150.00",
        cashRoundingAdjustment: "-150.00",
        total: "25000.00",
        paidAmount: "0.00",
        paymentMode: "COD",
        courierName: "شركة البرق",
        courierFee: "5000.00",
        courierFeeCollection: "COURIER",
        items: [{ productName: "ورق لامع", quantity: "1", unitPrice: "25150.00", total: "25150.00" }],
      },
      null,
    );
    const liveA4Html = buildSalesInvoiceV2Html({
      ...detailData,
      salesRep: detailData.salespersonName,
    });
    expect(liveA4Html).toContain("تقريب نقدي");
    expect(liveA4Html).toContain("150");
    const grandIdx = liveA4Html.indexOf("الإجمالي المستحق");
    const courierFeeIdx = liveA4Html.indexOf("يقبضها شركة البرق من الزبون");
    const doorTotalIdx = liveA4Html.indexOf("المجموع النهائي (يدفعه الزبون شاملاً التوصيل)");
    expect(grandIdx).toBeGreaterThan(0);
    expect(courierFeeIdx).toBeGreaterThan(grandIdx);
    expect(doorTotalIdx).toBeGreaterThan(grandIdx);

    // Reprint thermal receipt also preserves cashRoundingAdjustment
    const reprintedReceipt = invoiceToReceipt({
      invoiceNumber: "INV-RND-REPRINT",
      invoiceDate: "2026-12-14T10:00:00Z",
      subtotal: "14850.00",
      cashRoundingAdjustment: "-100.00",
      total: "14750.00",
      paidAmount: "14750.00",
      paymentMethod: "CASH",
      items: [{ productName: "حبر", quantity: "1", unitPrice: "14850.00", total: "14850.00" }],
    });
    expect(reprintedReceipt.cashRounding).toBe("-100.00");
    expect(buildBrowserReceiptHtml(reprintedReceipt)).toContain("تقريب نقدي");

    // 4) Cancelled / dead A4 & 80mm invoices suppress nonsensical "فقط صفر دينار" Tafqit
    const cancelledA4Html = buildSalesInvoiceV2Html({
      invoiceNumber: "INV-CANCELLED-0",
      status: "CANCELLED",
      subtotal: "40000.00",
      total: "40000.00",
      paidAmount: "0.00",
      items: [{ productName: "صنف ملغى", quantity: 1, unitPrice: "40000.00", total: "40000.00" }],
    });
    expect(cancelledA4Html).not.toContain("فقط صفر");
    expect(cancelledA4Html).not.toContain("المبلغ كتابةً (تفقيطاً):");

    // 5) Return/cancellation method labels in render.ts never use clipping nowrap+ltr on Arabic text
    const cancelDocHtml = await docToHtml(
      buildOrderCancellationDoc({
        documentNumber: "INV-RET-99",
        refundedAmount: "25000",
        refundMethod: "MIXED",
        refundCashBucket: "DRAWER",
        refundShiftId: 1909,
        reason: "مرتجع عميل",
      }),
    );
    expect(cancelDocHtml).toContain("درج وردية #1909");
    expect(cancelDocHtml).toContain("overflow-wrap:anywhere");
  });

  it("PR-09, OP-06 & BS-08: renders Shift Z-Report cash equation + MasterCard terminal box, clean Charge receipt refs, and anti-fraud Draft/Deposit tickets", async () => {
    // 1) Shift Z-Report thermal canvas + browser HTML
    const shiftProbe = createCanvasProbe(0.45);
    const shiftPayload = {
      shiftId: 1909,
      openedAt: "2026-12-14T08:00:00Z",
      closedAt: new Date("2026-12-14T16:00:00Z"),
      cashierName: "سجاد الكاشير",
      branchName: "الفرع الرئيسي",
      openingBalance: 100000,
      cashSalesTotal: 350000,
      priorCollectionsTotal: 50000,
      remittancesInTotal: 70000,
      cashRefundsTotal: 20000,
      expensesTotal: 15000,
      cashDropsTotal: 200000,
      invoiceCount: 14,
      salesTotal: 500000,
      payments: [
        { method: "CASH", direction: "IN" as const, count: 10, total: 350000 },
        { method: "CARD", direction: "IN" as const, count: 4, total: 150000 },
      ],
      expectedCash: 335000,
      countedCash: 330000,
      variance: -5000,
      varianceReason: "فرق فكة معدنية موثق",
      approvedByName: "مدير الفرع علي",
    };
    const shiftDrawn = await shiftCloseToCanvas(shiftPayload);
    expect(shiftDrawn).not.toBeNull();
    const shiftTexts = shiftProbe.getTexts().map((t) => t.text).join(" | ");
    expect(shiftTexts).toContain("مطابقة جهاز البطاقة (الماستر)");
    expect(shiftTexts).toContain("4 حركة");
    expect(shiftTexts).toContain("150,000 د.ع");
    expect(shiftTexts).toContain("+ مبيعات نقدية");
    expect(shiftTexts).toContain("+ توريد مناديب نقدي");
    expect(shiftTexts).toContain("− إسقاطات نقدية للخزينة");
    expect(shiftTexts).toContain("مدير الفرع علي");

    // Verify "دينار عراقي" inside bottom 104px inverted block has >=8px padding below descenders
    const dinarDraw = shiftProbe.getTexts().filter((t) => t.text === "دينار عراقي").at(-1);
    const invertedBlocks = shiftProbe.getRects().filter((r) => r.h >= 100);
    expect(dinarDraw).toBeDefined();
    expect(invertedBlocks.length).toBeGreaterThan(0);
    const bottomBlock = invertedBlocks.at(-1)!;
    expect(bottomBlock.y + bottomBlock.h - dinarDraw!.bottom).toBeGreaterThanOrEqual(8);

    const shiftHtml = buildShiftCloseHtml(shiftPayload);
    expect(shiftHtml).toContain("مطابقة جهاز البطاقة (الماستر)");
    expect(shiftHtml).toContain("صافي شريط البطاقة");
    expect(shiftHtml).toContain("+ مبيعات نقدية");
    expect(shiftHtml).toContain("فرق فكة معدنية موثق");

    // 2) Charge allocation receipt hides raw UUID and DB IDs
    const chargeDoc = buildCheckoutAllocationReceiptDoc(
      {
        checkoutReceipts: [
          { receiptId: 412, kind: "DEPOSIT", method: "CASH", amount: "25000.00" },
          { receiptId: 413, kind: "HELD_DELIVERY", method: "CARD", amount: "5000.00" },
        ],
        chargeAllocations: [],
        checkoutPaymentSummary: {
          tenderedAmount: "30000.00",
          appliedAmount: "30000.00",
          changeAmount: "0.00",
        },
      } as never,
      "550e8400-e29b-41d4-a716-446655440000",
    );
    const chargeDump = JSON.stringify(chargeDoc);
    expect(chargeDump).not.toContain("550e8400-e29b-41d4-a716-446655440000");
    expect(chargeDump).not.toContain("(#412)");
    expect(chargeDump).toContain("REF-550E8400");
    expect(chargeDump).toContain("25,000 د.ع");

    // 3) Draft ticket & Deposit receipt anti-fraud header, DRF- barcode, and split tender
    const draftDoc = buildDraftTicketDoc({
      draftNumber: "DRF-2026-404",
      date: "2026-12-14",
      contactName: "زبون الاستقبال",
      items: [{ name: "بروشور ملون", quantity: 100, total: "25000.00" }],
      total: "25000.00",
    });
    expect(draftDoc.includeBrandHeader).toBe(true);
    expect(draftDoc.title).toBe("مسوّدة طلب — ليست فاتورة بيع نهائية");
    expect(draftDoc.barcodeSet?.barcode128).toBe("DRF-2026-404");
    expect(JSON.stringify(draftDoc)).toContain("25,000 د.ع");
    expect(JSON.stringify(draftDoc)).not.toContain('"25000.00"');

    const depositDoc = buildDepositReceiptDoc({
      draftNumber: "2026-404",
      date: "2026-12-14",
      contactName: "زبون الاستقبال",
      branchName: "فرع المنصور",
      shiftId: 1909,
      amount: "30000.00",
      collectedTotal: "30000.00",
      orderTotal: "75000.00",
      payments: [
        { method: "CASH", amount: "10000.00", cashBucket: "DRAWER", shiftId: 1909 },
        { method: "CARD", amount: "20000.00", reference: "DEP-CARD-77" },
      ],
    });
    expect(depositDoc.includeBrandHeader).toBe(true);
    expect(depositDoc.barcodeSet?.barcode128).toBe("DRF-2026-404");
    const depositHtml = await docToHtml(depositDoc);
    expect(depositHtml).toContain("مقسّم (نقدي + بطاقة)");
    expect(depositHtml).toContain("درج وردية #1909");
    expect(depositHtml).toContain("DEP-CARD-77");
    expect(depositHtml).toContain("30,000 د.ع");
    expect(depositHtml).toContain("45,000 د.ع");
  });

  it("OP-01, OP-03, OP-04, OP-05 & BS-01: verifies Invoice Payment, Installment, Voucher, Unifying Card Slip Row, Official PDF, and WhatsApp builders", async () => {
    // 1) OP-01: Invoice Payment Receipt with split tender + heldDeliveryFee + cash destination
    const invPayDoc = buildInvoicePaymentDoc({
      receiptNumber: "RCP-9001",
      invoiceNumber: "INV-4500",
      customerName: "زهراء محمد",
      invoiceTotal: "45000.00",
      paidBefore: "0.00",
      amountPaid: "45000.00",
      heldDeliveryFee: "5000.00",
      remainingAfter: "0.00",
      shiftId: 1909,
      cashBucket: "DRAWER",
      payments: [
        { method: "CASH", amount: "20000.00", cashBucket: "DRAWER", shiftId: 1909 },
        { method: "CARD", amount: "30000.00", reference: "DOOR-MC-99" },
      ],
    });
    const invPayHtml = await docToHtml(invPayDoc);
    expect(invPayHtml).toContain("نقدي — درج وردية #1909");
    expect(invPayHtml).toContain("20,000 د.ع");
    expect(invPayHtml).toContain("بطاقة — مرجع #DOOR-MC-99");
    expect(invPayHtml).toContain("30,000 د.ع");
    expect(invPayHtml).toContain("تسديد الفاتورة");
    expect(invPayHtml).toContain("45,000 د.ع");
    expect(invPayHtml).toContain("أمانة أجرة توصيل للمندوب");
    expect(invPayHtml).toContain("5,000 د.ع");
    expect(invPayHtml).toContain("إجمالي المقبوض الآن");
    expect(invPayHtml).toContain("50,000 د.ع");

    // 2) OP-03: Installment Payment Receipt + Split Receipt Voucher (80mm & A4)
    const instDoc = buildInstallmentPaymentDoc({
      receiptNumber: "INST-RCP-3",
      planNumber: "PLN-2026-12",
      invoiceNumber: "INV-8820",
      installmentSequence: 2,
      totalInstallments: 6,
      customerName: "شركة دجلة",
      amountPaid: "150000.00",
      remainingInstallmentsCount: 4,
      remainingPlanBalance: "600000.00",
      shiftId: 1915,
      payments: [
        { method: "CASH", amount: "50000.00", cashBucket: "DRAWER", shiftId: 1915 },
        { method: "CARD", amount: "100000.00", reference: "INST-CARD-2" },
      ],
    });
    const instHtml = await docToHtml(instDoc);
    expect(instHtml).toContain("إيصال سداد قسط");
    expect(instHtml).toContain("القسط #2 من 6");
    expect(instHtml).toContain("PLN-2026-12");
    expect(instHtml).toContain("4 قسط");
    expect(instHtml).toContain("600,000 د.ع");
    expect(instHtml).toContain("INST-CARD-2");

    const voucherInput = {
      voucherNumber: "RV-2026-55",
      direction: "IN" as const,
      voucherDate: "2026-12-14",
      createdAt: "2026-12-14T11:00:00Z",
      amount: "100,000 د.ع",
      paymentMethod: "MIXED",
      paymentMethodLabel: "مقسّم",
      partyTypeLabel: "عميل",
      partyName: "مؤسسة الفرات",
      description: "تسديد دفعة حساب",
      approvalStatus: "APPROVED" as const,
      shiftId: 1915,
      payments: [
        { method: "CASH", amount: "40000.00", cashBucket: "DRAWER", shiftId: 1915 },
        { method: "CARD", amount: "60000.00", reference: "VCH-MC-60" },
      ],
    };
    const vReceiptHtml = await docToHtml(buildVoucherReceiptDoc(voucherInput));
    expect(vReceiptHtml).toContain("مقسّم (نقدي + بطاقة)");
    expect(vReceiptHtml).toContain("40,000 د.ع");
    expect(vReceiptHtml).toContain("VCH-MC-60");

    const v2Data = await voucherPrintToV2Data(voucherInput);
    const vA4Html = buildVoucherV2Body(v2Data);
    expect(vA4Html).toContain("مقسّم (نقدي + بطاقة)");
    expect(vA4Html).toContain("VCH-MC-60");
    expect(vA4Html).toContain("60,000 د.ع");

    // 3) OP-05: Unifying MasterCard terminal row on 80mm & A4 when COUNTER/heldDeliveryFee > 0
    const counterA4Html = buildSalesInvoiceV2Html({
      invoiceNumber: "INV-MC-50K",
      status: "PAID",
      subtotal: "45000.00",
      total: "45000.00",
      paidAmount: "45000.00",
      paymentMethod: "بطاقة",
      courierDelivery: {
        partyName: "مندوب التوصيل",
        fee: "5000.00",
        feeCollection: "COUNTER",
      },
      items: [{ productName: "بكج قرطاسية", quantity: 1, unitPrice: "45000.00", total: "45000.00" }],
    });
    expect(counterA4Html).toContain("إجمالي المقبوض من العميل (شاملاً التوصيل)");
    expect(counterA4Html).toContain("50,000");

    const counter80Html = buildBrowserReceiptHtml({
      receiptNumber: "INV-MC-50K",
      date: "14/12/2026",
      items: [{ name: "بكج قرطاسية", quantity: 1, price: "45000", total: "45000" }],
      subtotal: "45000",
      total: "45000",
      paid: "45000",
      paymentMethod: "بطاقة",
      delivery: {
        partyName: "مندوب التوصيل",
        fee: "5000",
        feeCollection: "COUNTER",
      },
    });
    expect(counter80Html).toContain("إجمالي المقبوض من العميل (شاملاً التوصيل)");
    expect(counter80Html).toContain("50,000 د.ع");

    // 4) OP-04: Official Document PDF contract & generation
    const pdfPayload = {
      kind: "INVOICE" as const,
      number: "INV-PDF-50K",
      date: "2026-12-14",
      status: "PAID",
      customerName: "عميل البطاقة",
      subtotal: "45000.00",
      total: "45000.00",
      paidAmount: "45000.00",
      returnedTotal: "0.00",
      deliveryFree: false,
      heldDeliveryFee: "5000.00",
      payments: [
        { method: "CASH", amount: "15000.00", cashBucket: "DRAWER", shiftId: 1909 },
        { method: "CARD", amount: "35000.00", reference: "PDF-MC-01" },
      ],
      items: [{ productName: "قرطاسية", unitName: "طقم", quantity: "1", unitPrice: "45000.00", total: "45000.00" }],
    };
    const claim = computeInvoiceClaim(pdfPayload);
    expect(claim.paymentMethodDisplay).toBe("مقسّم (نقدي + بطاقة)");
    expect(claim.paymentLegRows).toHaveLength(2);
    expect(claim.heldDeliveryFeeAmount).toBe("5000.00");
    expect(claim.totalCollectedWithDelivery).toBe("50000.00");

    const pdfBytes = await generateOfficialDocumentPdf(pdfPayload);
    expect(Buffer.from(pdfBytes).subarray(0, 5).toString("ascii")).toBe("%PDF-");
    const parsedPdf = await PDFDocument.load(pdfBytes);
    expect(parsedPdf.getPageCount()).toBe(1);

    // 5) BS-01: WhatsApp invoice (#124377 extraCharges guard) & courier free/prepaid shipping warning
    const waInv124377 = buildInvoiceMessage({
      invoiceNumber: "124377",
      total: "45000.00",
      paidAmount: "45000.00",
      remaining: "0.00",
      extraChargesTotal: "45000.00",
      extraChargesPaid: "0.00",
      payments: [{ method: "CARD", amount: "45000.00", reference: "WA-MC-1" }],
    });
    expect(waInv124377).not.toContain("مدفوعة بالكامل");
    expect(waInv124377).toContain("*الإجمالي:* 90,000 د.ع.");
    expect(waInv124377).toContain("*المتبقّي:* 45,000 د.ع.");
    expect(waInv124377).toContain("*تفصيل الدفع:* بطاقة 45,000 (#WA-MC-1)");

    for (const scenario of [
      { feeCollection: "SHOP" as const, deliveryFree: false },
      { feeCollection: "COUNTER" as const, deliveryFree: false },
      { feeCollection: "COURIER" as const, deliveryFree: true },
    ]) {
      const waCourier = buildCourierAssignmentMessage({
        consignmentNumber: "CN-FREE-1",
        codAmount: "40000.00",
        deliveryFee: "5000.00",
        ...scenario,
      });
      expect(waCourier).toContain(
        "*تنبيه أجرة التوصيل:* لا تُحصَّل من الزبون (مقيدة لك لدى المكتبة)",
      );
      expect(waCourier).not.toContain("45,000");
    }
  });
});
