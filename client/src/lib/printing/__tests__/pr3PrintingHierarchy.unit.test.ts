// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { fmtBaghdadDate, fmtBaghdadDateTime, fmtBaghdadTime } from "@/lib/date";
import { invoiceToReceipt } from "../invoiceReceipt";
import { buildBrowserReceiptHtml } from "../receiptLayoutHtml";
import { buildSalesInvoiceV2Html, buildStatementV2Html } from "../printTemplatesV2";
import { resolveShippingLabelPaymentState } from "../shippingLabel";
import { transferDocHtml } from "../printTransferDoc";
import { terminationSettlementHtml } from "../printTerminationSettlement";
import { infoCards, pageFooter } from "../docHtml";
import { workflowPrintPackHtml } from "../workflowDocuments";
import { buildShiftCloseBreakdownProps } from "../shiftRaster";
import { workOrderToCanvas } from "../workOrderRaster";

describe("PR3 — Printing Hierarchy, Confidentiality, Baghdad Timezone & Document Totals", () => {
  it("formats timestamps deterministically in Asia/Baghdad (UTC+3) while preserving YYYY-MM-DD dates", () => {
    expect(fmtBaghdadDate("2026-12-13T13:30:13.000Z")).toBe("13/12/2026");
    expect(fmtBaghdadTime("2026-12-13T13:30:13.000Z")).toBe("16:30");
    expect(fmtBaghdadDateTime("2026-12-13T22:15:00.000Z")).toBe("14/12/2026، 01:15");
    expect(fmtBaghdadDate("2026-12-13")).toBe("13/12/2026");
  });

  it.each([
    ["saved piece conversion", "24", "مجموع القطع: 25"],
    ["conversion missing", null, "الكميات حسب الوحدة: 1 قطعة + 2 درزن"],
  ] as const)("prints honest totals in thermal and A4 receipts (%s)", (_case, baseQuantity, expectedSummary) => {
    const receipt = invoiceToReceipt({
      invoiceNumber: "126735",
      invoiceDate: "2026-12-13T13:30:13.000Z",
      subtotal: "77000.00",
      total: "77000.00",
      paidAmount: "0.00",
      paymentMode: "COD",
      courierName: "شركة الشمس للتوصيل",
      courierFee: "5000.00",
      courierFeeCollection: "SHOP",
      deliveryGovernorate: "erbil",
      items: [
        {
          productName: "بكج ملازم الحلول الوزارية",
          unitName: "قطعة",
          quantity: "1",
          unitPrice: "65000.00",
          total: "65000.00",
        },
        {
          productName: "أقلام جاف",
          unitName: "درزن",
          baseUnitName: "قطعة",
          baseQuantity,
          quantity: "2",
          unitPrice: "6000.00",
          total: "12000.00",
        },
      ],
    });

    expect(receipt.date).toBe("13/12/2026");
    expect(receipt.time).toBe("16:30");
    expect(receipt.items[0]?.name).not.toContain("(قطعة)");
    expect(receipt.items[1]?.name).toContain("(درزن)");

    const thermalHtml = buildBrowserReceiptHtml(receipt);
    expect(thermalHtml).toContain(`عدد الأصناف: 2 • ${expectedSummary}`);
    expect(thermalHtml).toContain("المطلوب قبضه عند الاستلام");
    expect(thermalHtml).toContain("على المكتبة — مجاناً للزبون");
    expect(thermalHtml).not.toMatch(/\b5,000\b/);

    const a4Html = buildSalesInvoiceV2Html({
      invoiceNumber: "126735",
      invoiceDate: "2026-12-13T13:30:13.000Z",
      subtotal: "77000.00",
      total: "77000.00",
      paidAmount: "0.00",
      paymentMode: "COD",
      courierDelivery: {
        partyName: "شركة الشمس للتوصيل",
        fee: "5000.00",
        feeCollection: "SHOP",
      },
      items: [
        { productName: "بكج ملازم", unitName: "قطعة", quantity: 1, unitPrice: "65000", total: "65000" },
        { productName: "أقلام جاف", unitName: "درزن", baseUnitName: "قطعة", baseQuantity, quantity: 2, unitPrice: "6000", total: "12000" },
      ],
    });
    expect(a4Html).toContain(`عدد الأصناف: 2 • ${expectedSummary}`);
    expect(a4Html).toContain("مجاناً (تتحمّلها المكتبة)");
    expect(a4Html).not.toContain("مجاناً (تتحمّلها المكتبة) — 5,000");
  });

  it("distinguishes CREDIT zero-door parcels from PREPAID parcels on shipping labels", () => {
    expect(resolveShippingLabelPaymentState(0)).toBe("PREPAID");
    expect(resolveShippingLabelPaymentState(0, { isCredit: true })).toBe("CREDIT");
    expect(resolveShippingLabelPaymentState(15000, { isCredit: true })).toBe("COD");
  });

  it("formats transfer overages as +فائض instead of double-minus −−2 and localizes SKU header", () => {
    const html = transferDocHtml({
      transferNumber: "TRN-501",
      status: "RECEIVED",
      createdAt: "2026-12-17",
      fromBranchName: "المخزن الرئيسي",
      toBranchName: "فرع المنصور",
      lines: [
        {
          productName: "ورق A4",
          sku: "PAP-A4",
          quantitySent: 10,
          quantityReceived: 12,
          unitLabel: "رزمة",
        },
      ],
    });
    expect(html).not.toContain("−−2");
    expect(html).toContain("فائض +2 رزمة");
    expect(html).toContain("رمز المادة");
    expect(html).toContain("المرجع: TRN-501");
  });

  it("hides legal release clause and thumbprint box on unapproved termination settlement drafts", () => {
    const baseInput = {
      id: 91,
      employeeName: "موظف تجريبي",
      terminationType: "استقالة",
      lastDay: "2026-12-15",
      earnedGrossWages: "250000.00",
      wageReductions: "0.00",
      advanceRecovery: "0.00",
      incomeTax: "0.00",
      employeeSocialSecurity: "0.00",
      employerSocialSecurity: "0.00",
      leaveCompensation: "0.00",
      noticeCompensation: "0.00",
      eosBenefit: "0.00",
      otherSettlement: "0.00",
      remainingAdvanceAtRecognition: "0.00",
      paymentMethod: "نقدي",
      total: "250000.00",
    };
    const draftHtml = terminationSettlementHtml({
      ...baseInput,
      status: "مسودة",
      evidenceNote: "مراجعة أولية",
      snapshotHash: null,
    });
    expect(draftHtml).toContain("مسودة غير معتمدة");
    expect(draftHtml).not.toContain("إقرار المخالصة الشاملة وإبراء الذمة القانوني");
    expect(draftHtml).not.toContain("مكان البصمة والتوقيع الحي");

    const unpaidApprovedHtml = terminationSettlementHtml({
      ...baseInput,
      status: "معتمد",
      isPaid: false,
      evidenceNote: "معتمد بانتظار الصرف",
      snapshotHash: "hash123456",
    });
    expect(unpaidApprovedHtml).not.toContain("إقرار المخالصة الشاملة وإبراء الذمة القانوني");
    expect(unpaidApprovedHtml).not.toContain("مكان البصمة والتوقيع الحي");

    const finalHtml = terminationSettlementHtml({
      ...baseInput,
      status: "معتمد",
      isPaid: true,
      evidenceNote: "معتمد ومصروف",
      snapshotHash: "hash123456",
    });
    expect(finalHtml).toContain("إقرار المخالصة الشاملة وإبراء الذمة القانوني");
    expect(finalHtml).toContain("مكان البصمة والتوقيع الحي");
  });

  it("deduplicates statement row descriptions and renders both bigLine and fields in infoCards", () => {
    const stmtHtml = buildStatementV2Html({
      partyKind: "customer",
      partyName: "زبون الجملة",
      periodLabel: "01/12/2026 — 17/12/2026",
      openingBalance: "0.00",
      closingBalance: "50000.00",
      totalDebit: "50000.00",
      totalCredit: "0.00",
      transactionsCount: 1,
      transactions: [
        {
          date: "17/12/2026",
          ref: "INV-900",
          description: "فاتورة مبيعات قرطاسية خاصة",
          details: "فاتورة مبيعات قرطاسية خاصة",
          typeLabel: "فاتورة مبيعات",
          debit: "50000.00",
          credit: null,
          balance: "50000.00",
          actor: "رند نجم العقيدي",
        },
      ],
    });
    const matches = stmtHtml.match(/فاتورة مبيعات قرطاسية خاصة/g) ?? [];
    expect(matches).toHaveLength(1);
    expect(stmtHtml).toContain("المنفذ: رند نجم العقيدي");

    const cardsHtml = infoCards([
      {
        title: "تفاصيل السند",
        bigLine: { primary: "قبض دفعة حساب" },
        fields: [{ label: "طريقة الدفع", value: "نقدي" }],
      },
    ]);
    expect(cardsHtml).toContain("قبض دفعة حساب");
    expect(cardsHtml).toContain("طريقة الدفع");
    expect(pageFooter(undefined, { rightText: "REF INV-123" })).toContain("المرجع: INV-123");
  });

  it("blocks external CSS url() in workflowPrintPackHtml while preserving relative/same-origin font assets and extracts full shift cash waterfall", async () => {
    const packHtml = workflowPrintPackHtml([
      {
        title: "مستند سير عمل",
        html: `<!doctype html><html><head><style>@font-face{font-family:'Cairo';src:url('/fonts/cairo-700.woff2')} .bad{background:url('https://evil.example/steal.png')}</style></head><body><div>محتوى</div></body></html>`,
      },
    ]);
    expect(packHtml).toContain("/fonts/cairo-700.woff2");
    expect(packHtml).toContain("about:invalid#blocked");
    expect(packHtml).not.toContain("https://evil.example");

    const waterfall = buildShiftCloseBreakdownProps({
      cashReconciliationBreakdown: {
        cashSales: "150000.00",
        priorInvoiceCollections: "25000.00",
        otherCashIn: "40000.00",
        cashRefunds: "10000.00",
        otherCashOut: "5000.00",
        expenses: "12000.00",
        cashDrops: "50000.00",
      },
      deliveryInTotal: "30000.00",
      shift: { varianceReason: "مطابق" },
    });
    expect(waterfall).toMatchObject({
      cashSalesTotal: "150000.00",
      remittancesInTotal: "30000.00",
      priorCollectionsTotal: "35000.00",
      cashRefundsTotal: "15000.00",
      expensesTotal: "12000.00",
      cashDropsTotal: "50000.00",
      varianceReason: "مطابق",
    });

    // Workshop ticket (hideFinancials) hides total/deposit amounts on Canvas
    const drawnTexts: string[] = [];
    const fakeCtx = {
      save: () => {},
      restore: () => {},
      fillRect: () => {},
      drawImage: () => {},
      setLineDash: () => {},
      beginPath: () => {},
      moveTo: () => {},
      lineTo: () => {},
      stroke: () => {},
      fillText: (txt: string) => drawnTexts.push(String(txt)),
      measureText: (s: string) => ({ width: String(s).length * 9 }),
      fillStyle: "",
      strokeStyle: "",
      lineWidth: 1,
      textAlign: "right",
      textBaseline: "alphabetic",
      font: "",
    };
    const origCreateElement = document.createElement.bind(document);
    const spy = (tag: string) => {
      if (tag === "canvas") {
        return { width: 0, height: 0, getContext: () => fakeCtx } as unknown as HTMLCanvasElement;
      }
      return origCreateElement(tag);
    };
    Object.defineProperty(document, "createElement", { value: spy, configurable: true });
    const origImage = globalThis.Image;
    globalThis.Image = class {
      onerror: (() => void) | null = null;
      set src(_v: string) {
        queueMicrotask(() => this.onerror?.());
      }
    } as unknown as typeof Image;
    try {
      await workOrderToCanvas({
        orderNumber: "WO-999",
        jobTitle: "طباعة بوستر فلكس",
        quantity: 3,
        specs: "قياس 2×1 متر مع حلقات معدنية",
        total: "45000.00",
        paidUpfront: "15000.00",
        balanceDue: "30000.00",
        hideFinancials: true,
      });
      const joined = drawnTexts.join(" | ");
      expect(joined).toContain("بطاقة تشغيل ورشة — بلا أسعار");
      expect(joined).toContain("قياس 2×1 متر مع حلقات معدنية");
      expect(joined).not.toContain("45,000");
      expect(joined).not.toContain("15,000");
      expect(joined).not.toContain("مدفوع مقدماً");
    } finally {
      Object.defineProperty(document, "createElement", { value: origCreateElement, configurable: true });
      globalThis.Image = origImage;
    }
  });
});
