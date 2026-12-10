import zlib from "node:zlib";
import { PDFDocument } from "pdf-lib";
import { describe, expect, it } from "vitest";
import {
  resolvePrintedExtraChargesTotals,
  type InvoiceExtraChargesSummary,
} from "@shared/checkoutCharges";
import {
  extractExtraChargesFromCheckoutNote,
  loadInvoiceExtraCharges,
} from "../invoiceExtraChargesRead";
import {
  computeInvoiceClaim,
  renderOfficialDocumentPdf,
  type OfficialDocumentPdfData,
} from "../officialDocumentPdf";

const METHOD_AR: Record<string, string> = {
  CASH: "نقدي",
  CARD: "بطاقة",
  TRANSFER: "تحويل",
  WALLET: "محفظة",
};
const fmtMethod = (m: string) => METHOD_AR[m] ?? m;

async function inspectPdfStream(bytes: Uint8Array): Promise<{
  rawStream: string;
  decodedTokens: string;
}> {
  const doc = await PDFDocument.load(bytes);
  let rawStream = "";
  for (const pdfPage of doc.getPages()) {
    const pageNode = doc.context.lookup(pdfPage.ref) as {
      Contents?: () => { array?: unknown[] } | unknown;
    };
    const contents = pageNode.Contents?.();
    const streams: unknown[] =
      contents && typeof contents === "object" && "array" in contents && Array.isArray(contents.array)
        ? contents.array
        : contents
          ? [contents]
          : [];

    for (const ref of streams) {
      const stream = doc.context.lookup(ref as never) as { contents?: Uint8Array } | undefined;
      if (!stream?.contents) continue;
      try {
        rawStream += zlib.inflateSync(Buffer.from(stream.contents)).toString("binary");
      } catch {
        rawStream += Buffer.from(stream.contents).toString("binary");
      }
    }
  }

  let decodedTokens = "";
  const literalRegex = /\(([^()\\]*)\)\s*Tj/g;
  const hexRegex = /<([0-9A-Fa-f]+)>\s*Tj/g;
  let match: RegExpExecArray | null;
  while ((match = literalRegex.exec(rawStream)) !== null) {
    decodedTokens += ` (${match[1]})`;
  }
  while ((match = hexRegex.exec(rawStream)) !== null) {
    const hex = match[1]!;
    let ascii = "";
    for (let i = 0; i < hex.length; i += 2) {
      const code = Number.parseInt(hex.slice(i, i + 2), 16);
      if (code >= 0x20 && code <= 0x7e) ascii += String.fromCharCode(code);
    }
    if (ascii) decodedTokens += ` (${ascii})`;
  }
  return { rawStream, decodedTokens };
}

describe("resolvePrintedExtraChargesTotals — مصفوفة طرق الدفع والائتمان والمرتجعات والحالات الميتة", () => {
  const baseExtra: InvoiceExtraChargesSummary = {
    total: "3000.00",
    lines: [{ description: "تغليف حراري", amount: "3000.00" }],
    payments: [{ method: "CASH", amount: "3000.00", reference: null, paymentIndex: 0 }],
  };

  it("بدون أجور إضافية: يمرّر القيم الأصلية دون تعديل", () => {
    const res = resolvePrintedExtraChargesTotals({
      goodsTotal: "10000",
      goodsPaid: "10000",
      paymentMethod: "نقدي",
      extraCharges: null,
    });
    expect(res).toEqual({
      hasExtraCharges: false,
      extraTotal: "0.00",
      extraRefunded: "0.00",
      extraPaid: "0.00",
      extraUnpaid: "0.00",
      combinedTotal: "10000.00",
      combinedCurrentTotal: "10000.00",
      combinedPaid: "10000.00",
      combinedRemaining: "0.00",
      combinedCourierDue: "0.00",
      combinedPaymentMethod: "نقدي",
      combinedPaymentLegs: null,
    });
  });

  it("نقدي كامل (Cash): يجمع البضاعة والأجور في الإجمالي والمدفوع", () => {
    const res = resolvePrintedExtraChargesTotals({
      goodsTotal: "10000",
      goodsPaid: "10000",
      paymentMethod: "نقدي",
      extraCharges: baseExtra,
      formatMethod: fmtMethod,
    });
    expect(res.hasExtraCharges).toBe(true);
    expect(res.extraTotal).toBe("3000.00");
    expect(res.combinedTotal).toBe("13000.00");
    expect(res.combinedCurrentTotal).toBe("13000.00");
    expect(res.combinedPaid).toBe("13000.00");
    expect(res.combinedPaymentMethod).toBe("نقدي");
    expect(res.combinedPaymentLegs).toBeNull();
  });

  it("بطاقة كاملة (Card) بنفس المرجع: يدمج الدفعة ويحافظ على طريقة البطاقة", () => {
    const res = resolvePrintedExtraChargesTotals({
      goodsTotal: "25000",
      goodsPaid: "25000",
      paymentMethod: "بطاقة",
      paymentLegs: [{ method: "بطاقة", amount: "25000", reference: "POS-REF-99" }],
      extraCharges: {
        total: "5000.00",
        lines: [{ description: "تصميم شعار", amount: "5000.00" }],
        payments: [{ method: "CARD", amount: "5000.00", reference: "POS-REF-99", paymentIndex: 0 }],
      },
      formatMethod: fmtMethod,
    });
    expect(res.combinedTotal).toBe("30000.00");
    expect(res.combinedPaid).toBe("30000.00");
    expect(res.combinedPaymentMethod).toBe("بطاقة");
    expect(res.combinedPaymentLegs).toBeNull();
  });

  it("دفعات مقسّمة (Split legs): يدمج حصة الأجر مع الساق الموافقة لـ paymentIndex ويضيف الساق المستقلة", () => {
    const res = resolvePrintedExtraChargesTotals({
      goodsTotal: "20000",
      goodsPaid: "20000",
      paymentMethod: "مختلطة",
      paymentLegs: [
        { method: "نقدي", amount: "12000", reference: null },
        { method: "بطاقة", amount: "8000", reference: "AUTH-77" },
      ],
      extraCharges: {
        total: "4500.00",
        lines: [{ description: "قص ليزري", amount: "4500.00" }],
        payments: [
          { method: "CASH", amount: "2000.00", reference: null, paymentIndex: 0 },
          { method: "WALLET", amount: "2500.00", reference: "ZAIN-1", paymentIndex: 2 },
        ],
      },
      formatMethod: fmtMethod,
    });
    expect(res.combinedTotal).toBe("24500.00");
    expect(res.combinedPaid).toBe("24500.00");
    expect(res.combinedPaymentMethod).toBe("مختلطة");
    expect(res.combinedPaymentLegs).toEqual([
      { method: "نقدي", amount: "14000.00", reference: null },
      { method: "بطاقة", amount: "8000.00", reference: "AUTH-77" },
      { method: "محفظة", amount: "2500.00", reference: "ZAIN-1" },
    ]);
  });

  it("بيع آجل كامل (Full Credit): البضاعة غير مدفوعة (0) والأجر مقبوض نقداً ⇒ المدفوع = الأجر فقط وطريقة الدفع توضح ذلك", () => {
    const res = resolvePrintedExtraChargesTotals({
      goodsTotal: "10000",
      goodsPaid: "0",
      paymentMethod: "آجل",
      extraCharges: baseExtra,
      formatMethod: fmtMethod,
    });
    expect(res.combinedTotal).toBe("13000.00");
    expect(res.combinedPaid).toBe("3000.00");
    expect(res.combinedRemaining).toBe("10000.00");
    expect(res.combinedPaymentMethod).toBe("نقدي · آجل");
    expect(res.combinedPaymentMethod).not.toContain("لل" + "أجور");
    expect(res.combinedPaymentLegs).toBeNull();
  });

  it("دفع عند الاستلام كامل (Full COD): البضاعة عند المندوب (paid=0) والأجر مقبوض بالبطاقة", () => {
    const res = resolvePrintedExtraChargesTotals({
      goodsTotal: "15000",
      goodsPaid: "0",
      paymentMethod: "الدفع عند الاستلام",
      extraCharges: {
        total: "2500.00",
        lines: [{ description: "تغليف مقوّى", amount: "2500.00" }],
        payments: [{ method: "CARD", amount: "2500.00", reference: "CARD-12", paymentIndex: 0 }],
      },
      formatMethod: fmtMethod,
    });
    expect(res.combinedTotal).toBe("17500.00");
    expect(res.combinedCurrentTotal).toBe("17500.00");
    expect(res.combinedPaid).toBe("2500.00");
    expect(res.combinedRemaining).toBe("15000.00");
    expect(res.combinedPaymentMethod).toBe("بطاقة · الدفع عند الاستلام");
    expect(res.combinedPaymentMethod).not.toContain("لل" + "أجور");
  });

  it("مرتجع جزئي على البضاعة واسترداد جزئي للأجر (Partial Return): يخصم كليهما من القيمة الحالية", () => {
    const res = resolvePrintedExtraChargesTotals({
      goodsTotal: "10000",
      goodsCurrentTotal: "7500",
      goodsPaid: "10000",
      paymentMethod: "نقدي",
      extraCharges: {
        total: "3000.00",
        refundedTotal: "1000.00",
        lines: [{ description: "خدمة تركيب", amount: "3000.00" }],
      },
      formatMethod: fmtMethod,
    });
    expect(res.combinedTotal).toBe("13000.00");
    expect(res.extraRefunded).toBe("1000.00");
    expect(res.combinedCurrentTotal).toBe("9500.00");
    expect(res.combinedPaid).toBe("13000.00");
  });

  it("فاتورة ميتة/ملغاة (Dead/Cancelled): الإجمالي الأصلي محفوظ والقيمة الحالية 0.00", () => {
    const res = resolvePrintedExtraChargesTotals({
      goodsTotal: "10000",
      goodsCurrentTotal: "0",
      goodsPaid: "0",
      isDead: true,
      paymentMethod: "آجل",
      extraCharges: baseExtra,
      formatMethod: fmtMethod,
    });
    expect(res.combinedTotal).toBe("13000.00");
    expect(res.combinedCurrentTotal).toBe("0.00");
    expect(res.combinedPaid).toBe("3000.00");
  });
});

describe("extractExtraChargesFromCheckoutNote & loadInvoiceExtraCharges", () => {
  const chargesMap = new Map([
    [101, { description: "تغليف فاخر", refundedAmount: "0.00" }],
    [102, { description: "كبس حراري", refundedAmount: "1500.00" }],
  ]);

  it("POS فاتورة مفردة: يستخرج البنود والإجمالي ودفعات SERVICE/CHARGE فقط", () => {
    const internalNote = JSON.stringify({
      checkoutResult: {
        result: { invoiceId: 501, invoiceNumber: "INV-501" },
        chargeAllocations: [
          { chargeId: 101, paymentId: 1, receiptId: 9001, paymentIndex: 0, amount: "3000.00" },
        ],
        checkoutReceipts: [
          {
            receiptId: 9000,
            paymentIndex: 0,
            method: "CASH",
            amount: "10000.00",
            reference: null,
            kind: "GOODS",
          },
          {
            receiptId: 9001,
            paymentIndex: 0,
            method: "CASH",
            amount: "3000.00",
            reference: null,
            kind: "SERVICE",
          },
        ],
      },
    });

    const summary = extractExtraChargesFromCheckoutNote({
      internalNote,
      targetInvoiceId: 501,
      chargesById: chargesMap,
    });
    expect(summary).toEqual({
      total: "3000.00",
      lines: [{ description: "تغليف فاخر", amount: "3000.00" }],
      payments: [{ method: "CASH", amount: "3000.00", reference: null, paymentIndex: 0 }],
    });

    expect(
      extractExtraChargesFromCheckoutNote({
        internalNote,
        targetInvoiceId: 999,
        chargesById: chargesMap,
      }),
    ).toBeNull();
  });

  it("Reception ثنائية الفاتورة (regularSale + printSale): regularSale تحمل الأجور و printSale الشقيقة تعيد null لمنع التكرار", () => {
    const dualNote = JSON.stringify({
      checkoutResult: {
        result: {
          regularSale: { invoiceId: 700 },
          printSale: { invoiceId: 701 },
          workOrders: [],
        },
        chargeAllocations: [
          { chargeId: 101, paymentId: 10, receiptId: 910, paymentIndex: 0, amount: "2500.00" },
        ],
        checkoutReceipts: [
          {
            receiptId: 910,
            paymentIndex: 0,
            method: "CARD",
            amount: "2500.00",
            reference: "REF-700",
            kind: "CHARGE",
          },
        ],
      },
    });

    const forRegular = extractExtraChargesFromCheckoutNote({
      internalNote: dualNote,
      targetInvoiceId: 700,
      chargesById: chargesMap,
    });
    expect(forRegular).toEqual({
      total: "2500.00",
      lines: [{ description: "تغليف فاخر", amount: "2500.00" }],
      payments: [{ method: "CARD", amount: "2500.00", reference: "REF-700", paymentIndex: 0 }],
    });

    const forSiblingPrint = extractExtraChargesFromCheckoutNote({
      internalNote: dualNote,
      targetInvoiceId: 701,
      chargesById: chargesMap,
    });
    expect(forSiblingPrint).toBeNull();

    // وعند غياب regularSale ووجود printSale وحدها، تصبح printSale هي الحامل الوحيد:
    const printOnlyNote = JSON.stringify({
      checkoutResult: {
        result: {
          regularSale: null,
          printSale: { invoiceId: 702 },
        },
        chargeAllocations: [
          { chargeId: 101, paymentId: 11, receiptId: 911, paymentIndex: 0, amount: "2500.00" },
        ],
        checkoutReceipts: [],
      },
    });
    expect(
      extractExtraChargesFromCheckoutNote({
        internalNote: printOnlyNote,
        targetInvoiceId: 702,
        chargesById: chargesMap,
      })?.total,
    ).toBe("2500.00");
  });

  it("تخصيص متعدد السيقان لنفس chargeId + أجر مسترد جزئياً أو كلياً", () => {
    const splitNote = JSON.stringify({
      checkoutResult: {
        result: { invoiceId: 808 },
        chargeAllocations: [
          { chargeId: 102, paymentId: 1, receiptId: 920, paymentIndex: 0, amount: "1000.00" },
          { chargeId: 999, paymentId: 2, receiptId: 921, paymentIndex: 1, amount: "500.00" },
          { chargeId: 102, paymentId: 3, receiptId: 921, paymentIndex: 1, amount: "1000.00" },
        ],
        checkoutReceipts: [
          {
            receiptId: 920,
            paymentIndex: 0,
            method: "CASH",
            amount: "1000.00",
            reference: null,
            kind: "CHARGE",
          },
          {
            receiptId: 921,
            paymentIndex: 1,
            method: "CARD",
            amount: "1500.00",
            reference: "POS-2",
            kind: "CHARGE",
          },
        ],
      },
    });

    const summary = extractExtraChargesFromCheckoutNote({
      internalNote: splitNote,
      targetInvoiceId: 808,
      chargesById: chargesMap,
    });
    // يحافظ على ترتيب الظهور الأول (102 ثم 999) ويجمع 1000+1000 لـ 102 ويقيّد المسترد بـ min(2000, 1500) = 1500
    expect(summary).toEqual({
      total: "2500.00",
      refundedTotal: "1500.00",
      lines: [
        { description: "كبس حراري", amount: "2000.00" },
        { description: "أجر إضافي #999", amount: "500.00" },
      ],
      payments: [
        { method: "CASH", amount: "1000.00", reference: null, paymentIndex: 0 },
        { method: "CARD", amount: "1500.00", reference: "POS-2", paymentIndex: 1 },
      ],
    });
  });

  it("صمود أمام JSON تالف أو فارغ أو بلا checkoutResult أو بمبالغ غير صالحة", () => {
    expect(
      extractExtraChargesFromCheckoutNote({
        internalNote: null,
        targetInvoiceId: 1,
        chargesById: chargesMap,
      }),
    ).toBeNull();
    expect(
      extractExtraChargesFromCheckoutNote({
        internalNote: "{broken-json",
        targetInvoiceId: 1,
        chargesById: chargesMap,
      }),
    ).toBeNull();
    expect(
      extractExtraChargesFromCheckoutNote({
        internalNote: JSON.stringify({ otherKey: 123 }),
        targetInvoiceId: 1,
        chargesById: chargesMap,
      }),
    ).toBeNull();
    expect(
      extractExtraChargesFromCheckoutNote({
        internalNote: JSON.stringify({
          checkoutResult: {
            result: { invoiceId: 1 },
            chargeAllocations: [{ chargeId: 101, amount: "not-a-number" }],
          },
        }),
        targetInvoiceId: 1,
        chargesById: chargesMap,
      }),
    ).toBeNull();
  });

  it("loadInvoiceExtraCharges: يتتبّع سلسلة correctionOfInvoiceId حتى الأصل مع حارس الحلقات", async () => {
    const noteForOrig = JSON.stringify({
      checkoutResult: {
        result: { regularSale: { invoiceId: 100 }, printSale: null },
        chargeAllocations: [{ chargeId: 101, amount: "3000.00" }],
        checkoutReceipts: [
          {
            receiptId: 55,
            paymentIndex: 0,
            method: "CASH",
            amount: "3000.00",
            reference: null,
            kind: "SERVICE",
          },
        ],
      },
    });

    let step = 0;
    const fakeDb = {
      select: () => ({
        from: () => ({
          where: () => {
            step += 1;
            if (step === 1) {
              // hop 1: الفاتورة الأصلية #100 تحمل sourceId = "req-abc-123-sale"
              return {
                limit: async () => [
                  { id: 100, sourceId: "req-abc-123-sale", correctionOfInvoiceId: null },
                ],
              };
            }
            if (step === 2) {
              // idempotencyKeys lookup for candidate #100
              return Promise.resolve([{ id: 1, refId: 55 }]);
            }
            if (step === 3) {
              // receipts lookup for refId=55
              return {
                limit: async () => [{ id: 55, internalNote: noteForOrig }],
              };
            }
            // fulfillmentCharges lookup
            return Promise.resolve([
              { id: 101, description: "تغليف فاخر", refundedAmount: "0.00" },
            ]);
          },
        }),
      }),
    };

    const resolved = await loadInvoiceExtraCharges(fakeDb as never, {
      id: 200,
      branchId: 1,
      sourceId: null,
      correctionOfInvoiceId: 100,
    });
    expect(resolved).toEqual({
      total: "3000.00",
      lines: [{ description: "تغليف فاخر", amount: "3000.00" }],
      payments: [{ method: "CASH", amount: "3000.00", reference: null, paymentIndex: 0 }],
    });
  });

  it("Codex P2: يدمج تخصيص الأجر المعتمد الجزئي (غير المربوط) مع الأجر الخدمي المربوط دون مضاعفة أو إسقاط", async () => {
    const mixedNote = JSON.stringify({
      checkoutResult: {
        result: { invoiceId: 300, invoiceNumber: "INV-300" },
        chargeAllocations: [
          { chargeId: 101, paymentId: 10, receiptId: 55, paymentIndex: 0, amount: "40.00" },
          { chargeId: 201, paymentId: 11, receiptId: 55, paymentIndex: 0, amount: "20.00" },
        ],
        checkoutReceipts: [
          {
            receiptId: 55,
            paymentIndex: 0,
            method: "CASH",
            amount: "60.00",
            reference: null,
            kind: "SERVICE",
          },
        ],
      },
    });

    let step = 0;
    const fakeDb = {
      select: () => ({
        from: () => ({
          leftJoin: () => ({
            where: () =>
              Promise.resolve([
                {
                  id: 11,
                  kind: "COLLECTION",
                  originalPaymentId: null,
                  amount: "20.00",
                  receiptId: 55,
                  paymentMethod: "CASH",
                  referenceNumber: null,
                },
              ]),
          }),
          where: () => {
            step += 1;
            if (step === 1) {
              return Promise.resolve([{ id: 1, refId: 55 }]);
            }
            if (step === 2) {
              return { limit: async () => [{ id: 55, internalNote: mixedNote }] };
            }
            if (step === 3) {
              return Promise.resolve([
                {
                  id: 101,
                  description: "أجر معتمد جزئي",
                  amount: "100.00",
                  paidAmount: "40.00",
                  refundedAmount: "0.00",
                  status: "APPROVED",
                },
                {
                  id: 201,
                  description: "خدمة تغليف مربوطة",
                  amount: "20.00",
                  paidAmount: "20.00",
                  refundedAmount: "0.00",
                  status: "COMPLETED",
                },
              ]);
            }
            if (step === 4) {
              return Promise.resolve([]);
            }
            // relationalRows (charge 201 only; charge 101 remains unbound invoiceId=null)
            return Promise.resolve([
              {
                id: 201,
                description: "خدمة تغليف مربوطة",
                amount: "20.00",
                paidAmount: "20.00",
                refundedAmount: "0.00",
                status: "COMPLETED",
              },
            ]);
          },
        }),
      }),
    };

    const resolved = await loadInvoiceExtraCharges(fakeDb as never, {
      id: 300,
      branchId: 1,
      sourceId: "req-mix-300",
    });

    expect(resolved).toEqual({
      total: "60.00",
      paidAmount: "60.00",
      unpaidAmount: "0.00",
      lines: [
        { description: "خدمة تغليف مربوطة", amount: "20.00" },
        { description: "أجر معتمد جزئي", amount: "40.00" },
      ],
      payments: [
        { method: "CASH", amount: "20.00", reference: null, paymentIndex: null },
        { method: "CASH", amount: "40.00", reference: null, paymentIndex: 0 },
      ],
    });
  });
});

describe("computeInvoiceClaim & renderOfficialDocumentPdf مع extraCharges", () => {
  const extra3000: InvoiceExtraChargesSummary = {
    total: "3000.00",
    lines: [{ description: "خدمة تغليف", amount: "3000.00" }],
    payments: [{ method: "CASH", amount: "3000.00", reference: null, paymentIndex: 0 }],
  };

  function makePdfInvoice(overrides: Partial<OfficialDocumentPdfData>): OfficialDocumentPdfData {
    return {
      kind: "INVOICE",
      number: "INV-EXTRA-1",
      date: "2026-12-08",
      customerName: "شركة الرافدين",
      subtotal: "10000",
      total: "10000",
      paidAmount: "0",
      returnedTotal: "0",
      status: "PAID",
      extraCharges: extra3000,
      items: [
        {
          productName: "ورق طباعة A4",
          unitName: "رزمة",
          quantity: "2",
          unitPrice: "5000",
          total: "10000",
        },
      ],
      ...overrides,
    };
  }

  it("نقدي كامل (goods=10000 paid=10000 + extra=3000): الإجمالي 13,000 والمدفوع 13,000 والمتبقي 0 والخط 15.5", async () => {
    const data = makePdfInvoice({ status: "PAID", paidAmount: "10000" });
    const claim = computeInvoiceClaim(data);
    expect(claim.isDead).toBe(false);
    expect(claim.currentClaim).toBe(0);
    expect(claim.paidAmount).toBe("13000.00");
    expect(claim.showPaidRow).toBe(true);
    expect(claim.showRedOutstandingRow).toBe(false);

    const bytes = await renderOfficialDocumentPdf(data);
    expect(Buffer.from(bytes).subarray(0, 5).toString("ascii")).toBe("%PDF-");
    const { rawStream, decodedTokens } = await inspectPdfStream(bytes);
    expect(rawStream).toContain("15.5 Tf");
    expect(decodedTokens).toContain("(+ 3,000)");
    expect(decodedTokens).toContain("(13,000)");
  });

  it("آجل كامل / COD (goods=10000 paid=0 + extra=3000): الإجمالي 13,000 والمدفوع 3,000 والمتبقي 10,000", async () => {
    const data = makePdfInvoice({ status: "PENDING", paidAmount: "0" });
    const claim = computeInvoiceClaim(data);
    expect(claim.isDead).toBe(false);
    expect(claim.currentClaim).toBe(10000);
    expect(claim.paidAmount).toBe("3000.00");
    expect(claim.showPaidRow).toBe(true);
    expect(claim.showRedOutstandingRow).toBe(true);

    // حتى لو كان data.paidAmount == null فإن وجود extraCharges يُظهر صف المدفوع بقيمة 3000.00
    const claimNullPaid = computeInvoiceClaim(
      makePdfInvoice({ status: "PENDING", paidAmount: null }),
    );
    expect(claimNullPaid.showPaidRow).toBe(true);
    expect(claimNullPaid.paidAmount).toBe("3000.00");
    expect(claimNullPaid.currentClaim).toBe(10000);

    const bytes = await renderOfficialDocumentPdf(data);
    const { rawStream, decodedTokens } = await inspectPdfStream(bytes);
    expect(rawStream).toContain("15.5 Tf");
    expect(decodedTokens).toContain("(+ 3,000)");
    expect(decodedTokens).toContain("(13,000)");
    expect(decodedTokens).toContain("(3,000)");
    expect(decodedTokens).toContain("(10,000)");
  });

  it("فاتورة ميتة/ملغاة (CANCELLED مع extra=3000): الإجمالي الأصلي 13,000 والمطالبة الحالية 0 بلا شريط أحمر", async () => {
    const data = makePdfInvoice({ status: "CANCELLED", paidAmount: "0" });
    const claim = computeInvoiceClaim(data);
    expect(claim.isDead).toBe(true);
    expect(claim.currentClaim).toBe(0);
    expect(claim.showHistoricalBanner).toBe(true);
    expect(claim.showRedOutstandingRow).toBe(false);
    expect(claim.showDeadZeroClaimRow).toBe(true);
    expect(claim.grandBarLabel).toBe("الإجمالي الأصلي");

    const bytes = await renderOfficialDocumentPdf(data);
    const { decodedTokens } = await inspectPdfStream(bytes);
    expect(decodedTokens).toContain("(13,000)");
    expect(decodedTokens).toContain("(0)");
  });

  it("استرداد جزئي للأجور الإضافية (refundedTotal=1000): يُظهر صف مسترد الأجور (- 1,000) في PDF", async () => {
    const data = makePdfInvoice({
      status: "PAID",
      paidAmount: "10000",
      extraCharges: {
        total: "3000.00",
        refundedTotal: "1000.00",
        lines: [{ description: "تغليف", amount: "3000.00" }],
      },
    });
    const bytes = await renderOfficialDocumentPdf(data);
    const { decodedTokens } = await inspectPdfStream(bytes);
    expect(decodedTokens).toContain("(13,000)");
    expect(decodedTokens).toContain("(- 1,000)");
  });

  it("Codex P2 #1: يعزو استرداد الأجر المعتمد إلى originalPaymentId الخاص بالعملية دون تلويث فاتورة أخرى", () => {
    const sharedCharges = new Map([
      [501, { description: "أجر تصميم مشترك", refundedAmount: "500.00" }],
    ]);
    const noteCheckout1 = JSON.stringify({
      checkoutResult: {
        result: { invoiceId: 901 },
        chargeAllocations: [
          { chargeId: 501, paymentId: 10, receiptId: 1001, paymentIndex: 0, amount: "1000.00" },
        ],
        checkoutReceipts: [],
      },
    });
    const noteCheckout2 = JSON.stringify({
      checkoutResult: {
        result: { invoiceId: 902 },
        chargeAllocations: [
          { chargeId: 501, paymentId: 20, receiptId: 1002, paymentIndex: 0, amount: "1000.00" },
        ],
        checkoutReceipts: [],
      },
    });
    // Refund of 500 was against paymentId=10 (Checkout 1), NOT paymentId=20 (Checkout 2)
    const inv1Summary = extractExtraChargesFromCheckoutNote({
      internalNote: noteCheckout1,
      targetInvoiceId: 901,
      chargesById: sharedCharges,
      refundedByPaymentId: new Map([[10, "500.00"]]),
    });
    const inv2Summary = extractExtraChargesFromCheckoutNote({
      internalNote: noteCheckout2,
      targetInvoiceId: 902,
      chargesById: sharedCharges,
      refundedByPaymentId: new Map(),
    });
    expect(inv1Summary?.refundedTotal).toBe("500.00");
    expect(inv2Summary?.refundedTotal).toBeUndefined();
  });

  it("Codex P2 #2: يرقّم 50 سطر أجور إضافية عبر صفحات PDF دون سقوط شريط الإجمالي خارج الصفحة", async () => {
    const fiftyLines = Array.from({ length: 50 }, (_, i) => ({
      description: `خدمة إضافية رقم ${i + 1}`,
      amount: "1000.00",
    }));
    const data = makePdfInvoice({
      status: "PAID",
      paidAmount: "10000",
      notes: "ملاحظة ختامية للتحقق من بقاء الإجماليات والتفقيط داخل حدود الصفحة",
      extraCharges: {
        total: "50000.00",
        lines: fiftyLines,
      },
    });
    const bytes = await renderOfficialDocumentPdf(data);
    const loaded = await (await import("pdf-lib")).PDFDocument.load(bytes);
    expect(loaded.getPageCount()).toBeGreaterThanOrEqual(2);
    const { rawStream, decodedTokens } = await inspectPdfStream(bytes);
    expect(rawStream).toContain("15.5 Tf");
    expect(decodedTokens).toContain("(60,000)");
  });

  it("Codex P2 #3: يطابق مرجع الدفعة وpaymentIndex الأصلي قبل الدمج الموضعي فلا يضخّم مرجع بطاقة أخرى", () => {
    // Reception dual-invoice: CARD A (index 0) consumed by sibling print invoice; regular invoice carries CARD B (index 1) & CARD C (index 2), while extra charge was paid on CARD A (index 0).
    const withIndices = resolvePrintedExtraChargesTotals({
      goodsTotal: "10000.00",
      goodsPaid: "10000.00",
      paymentMethod: "موضح في تفصيل الدفعات",
      paymentLegs: [
        { method: "بطاقة", amount: "6000.00", reference: "REF-B", paymentIndex: 1 },
        { method: "بطاقة", amount: "4000.00", reference: "REF-C", paymentIndex: 2 },
      ],
      extraCharges: {
        total: "3000.00",
        lines: [{ description: "تغليف", amount: "3000.00" }],
        payments: [{ method: "CARD", amount: "3000.00", reference: "REF-A", paymentIndex: 0 }],
      },
      formatMethod: (m) => (m === "CARD" ? "بطاقة" : m),
    });
    expect(withIndices.combinedPaymentLegs).toEqual([
      { method: "بطاقة", amount: "3000.00", reference: "REF-A" },
      { method: "بطاقة", amount: "6000.00", reference: "REF-B" },
      { method: "بطاقة", amount: "4000.00", reference: "REF-C" },
    ]);

    // Same scenario on sales.get reprint where directPayments lacks paymentIndex: REF-A must NOT merge into REF-B!
    const withoutIndices = resolvePrintedExtraChargesTotals({
      goodsTotal: "10000.00",
      goodsPaid: "10000.00",
      paymentMethod: "بطاقة",
      paymentLegs: [
        { method: "بطاقة", amount: "6000.00", reference: "REF-B" },
        { method: "بطاقة", amount: "4000.00", reference: "REF-C" },
      ],
      extraCharges: {
        total: "3000.00",
        lines: [{ description: "تغليف", amount: "3000.00" }],
        payments: [{ method: "CARD", amount: "3000.00", reference: "REF-A", paymentIndex: 0 }],
      },
      formatMethod: (m) => (m === "CARD" ? "بطاقة" : m),
    });
    expect(withoutIndices.combinedPaymentLegs).toEqual([
      { method: "بطاقة", amount: "6000.00", reference: "REF-B" },
      { method: "بطاقة", amount: "4000.00", reference: "REF-C" },
      { method: "بطاقة", amount: "3000.00", reference: "REF-A" },
    ]);
  });
});
