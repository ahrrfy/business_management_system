import { describe, expect, it, vi } from "vitest";
const printed = vi.hoisted(() => ({ label: vi.fn(), slip: vi.fn() }));
vi.mock("./print", () => ({ printDoc: vi.fn() }));
vi.mock("./shippingLabel", async (original) => ({ ...await original<typeof import("./shippingLabel")>(), printShippingLabel: printed.label }));
vi.mock("./printDeliveryDispatchSlip", async (original) => ({ ...await original<typeof import("./printDeliveryDispatchSlip")>(), printDeliveryDispatchSlipAsync: printed.slip }));
import {
  buildDeliveryDispatchSlipDoc,
  type DispatchSlipData,
} from "./printDeliveryDispatchSlip";
import { buildDeliveryManifestDoc, printDeliverySlip, printReadyOrderLabel } from "./deliveryDocs";
import { buildCompanyStatementReceiptDoc } from "./printCompanyStatementReceipt";
import { buildRemittanceReceiptDoc } from "@/components/delivery/printRemittanceReceipt";
import { printWoShippingLabel } from "@/components/workOrders/workOrderTypes";
import { docToHtml } from "./render";
import {
  resolveShippingLabelPaymentState,
  resolveShippingLabelQrTarget,
  shippingLabelHtml,
} from "./shippingLabel";

const aftercare: DispatchSlipData = {
  consignmentNumber: "AC-19",
  orderNumber: "19",
  orderKind: "aftercare",
  sourceType: "AFTERCARE_EXECUTION",
  aftercareExecutionId: 19,
  invoiceId: null,
  partyName: "شركة التوصيل",
  recipientName: "عميل",
  recipientPhone: "07701234567",
  deliveryAddress: "بغداد",
  salePrice: "0.00",
  codAmount: "0.00",
  deliveryFee: "5000.00",
  feeCollection: "SHOP",
  dispatchedAt: "2026-10-23T12:00:00Z",
};

describe("source-aware delivery slip", () => {
  it("prints a zero-collection aftercare slip without a fictitious invoice", () => {
    const doc = buildDeliveryDispatchSlipDoc(aftercare);
    expect(doc.title).toContain("استكمال نقص");
    expect(doc.meta?.join(" ")).toContain("لا يُطلب مبلغ من العميل");
    expect(doc.meta?.join(" ")).not.toContain("الفاتورة");
    expect(doc.totals?.at(-1)?.value).toBe("0 د.ع");
  });
  it("rejects an aftercare print payload that would demand customer money", () => {
    expect(() =>
      buildDeliveryDispatchSlipDoc({ ...aftercare, codAmount: "1.00" }),
    ).toThrow(/تحصيلاً صفرياً/);
    expect(() =>
      buildDeliveryDispatchSlipDoc({ ...aftercare, feeCollection: "COURIER" }),
    ).toThrow(/أجرة على المكتبة/);
  });
  it("preserves the ordinary invoice slip", () => {
    expect(
      buildDeliveryDispatchSlipDoc({
        ...aftercare,
        sourceType: "INVOICE",
        invoiceId: 4,
        invoiceNumber: "INV-4",
        orderKind: "invoice",
        codAmount: "10000.00",
        feeCollection: "COURIER",
      }).title,
    ).toBe("بوليصة إسناد وتوصيل");
  });

  it("keeps the dispatch event time separate from reprint time", () => {
    const doc = buildDeliveryDispatchSlipDoc(
      {
        ...aftercare,
        copy: { kind: "REPRINT", reason: "نسخة بدل فاقد" },
      },
      new Date("2026-10-25T15:30:00Z"),
    );
    expect(doc.meta?.some((line) => line.startsWith("وقت الإسناد:"))).toBe(
      true,
    );
    expect(doc.meta?.some((line) => line.startsWith("وقت الطباعة:"))).toBe(
      true,
    );
    expect(doc.meta?.join(" ")).toContain("نسخة معاد طباعتها");
    expect(doc.meta?.join(" ")).toContain("نسخة بدل فاقد");
    expect(doc.barcodeSet?.qrPayload).toBe("");
  });

  it("labels unavailable historical amounts instead of silently printing zero", () => {
    const doc = buildDeliveryDispatchSlipDoc({
      ...aftercare,
      sourceType: "INVOICE",
      invoiceId: 4,
      orderKind: "invoice",
      salePrice: null,
      deposit: null,
      codAmount: null,
      deliveryFee: null,
      feeCollection: "COURIER",
      notes:
        "نسخة تاريخية: المبالغ وقت الإسناد غير متاحة؛ تحقق من المطالبة الحالية.",
    });
    expect(doc.totals?.map((row) => row.value)).toEqual([
      "غير متاحة تاريخياً",
      "غير متاح تاريخياً",
    ]);
    expect(doc.meta?.join(" ")).toContain("نسخة تاريخية");
  });
});

describe("unified delivery documents", () => {
  it("prints only the courier fee after the linked goods invoice is fully paid", async () => {
    printed.label.mockResolvedValue({ ok: true });
    await printReadyOrderLabel({ orderNumber: "ORD-19", title: "بضاعة", quantity: 1, salePrice: "30000.00", deposit: "30000.00", customerName: "عميل", customerPhone: null, deliveryAddress: null, deliveryCost: "5000.00", deliveryFeeCollection: "COURIER" });
    expect(printed.label).toHaveBeenLastCalledWith(expect.objectContaining({ total: "5000.00" }), undefined);
  });

  it.each(["COURIER", "SHOP", "COUNTER"] as const)("agrees on label and slip door totals for an online %s fee", async feeCollection => {
    printed.label.mockResolvedValue({ ok: true });
    printed.slip.mockResolvedValue({ ok: true });
    const order = { orderNumber: "ORD-19", title: "بضاعة", quantity: 1, salePrice: "40000.00", deposit: "0.00", customerName: "old recipient", customerPhone: "old phone", deliveryAddress: "old address", deliveryCost: "5000.00", deliveryFeeCollection: feeCollection };
    await printReadyOrderLabel(order);
    const expected = feeCollection === "COURIER" ? "45000.00" : "40000.00";
    expect(printed.label).toHaveBeenLastCalledWith(expect.objectContaining({ total: expected }), undefined);
    printDeliverySlip(order, { name: "carrier" }, { sourceType: "ONLINE_ORDER", sourceId: 19, invoiceId: 24, invoiceNumber: "INV-24", consignmentNumber: "CN-19", codAmount: "40000.00", deliveryFee: "5000.00", feeCollection, recipientName: "saved recipient", recipientPhone: "07701234567", deliveryAddress: "saved address" });
    const payload = printed.slip.mock.lastCall![0];
    expect(payload).toMatchObject({ orderKind: "onlineOrder", sourceType: "ONLINE_ORDER", sourceId: 19, invoiceId: 24, orderNumber: "ORD-19", recipientName: "saved recipient", recipientPhone: "07701234567", deliveryAddress: "saved address", feeCollection });
    const slip = buildDeliveryDispatchSlipDoc(payload);
    expect(slip.totals?.at(-1)?.value).toBe(feeCollection === "COURIER" ? "45,000 د.ع" : "40,000 د.ع");
  });

  it("uses the known source fee collection for legacy dispatch responses", () => {
    printed.slip.mockResolvedValue({ ok: true });
    printDeliverySlip({ orderNumber: "ORD-19", title: "بضاعة", quantity: 1, salePrice: "40000", deposit: null, customerName: "customer", customerPhone: null, deliveryAddress: null, deliveryFeeCollection: "SHOP" }, undefined, { sourceType: "ONLINE_ORDER", consignmentNumber: "CN-19", codAmount: "40000", deliveryFee: "5000" });
    expect(printed.slip.mock.lastCall![0].feeCollection).toBe("SHOP");
  });
  it("keeps prepaid goods COD when the courier still collects its fee", () => {
    const prepaidGoodsCod = 0;
    const courierFee = 5_000;
    expect(
      resolveShippingLabelPaymentState(prepaidGoodsCod + courierFee),
    ).toBe("COD");
    expect(resolveShippingLabelPaymentState(0)).toBe("PREPAID");
  });

  it.each(["ORD-100009", "WO-10001", "INV-1-20260806-00068", "PO-2026-001"])(
    "preserves the supported verification route for %s",
    (orderNumber) => {
      expect(
        resolveShippingLabelQrTarget(
          { orderNumber },
          "https://erp.alarabiya.online",
        ),
      ).toBe(`https://alarabiya.online/verify?ref=${orderNumber}`);
    },
  );

  it("omits verification QR for unsupported consignment references", () => {
    expect(
      resolveShippingLabelQrTarget(
        { orderNumber: "CN-1-20260917-00275" },
        "https://erp.alarabiya.online",
      ),
    ).toBeNull();
  });

  it("renders a real handover table with source, recipient and phone", () => {
    const doc = buildDeliveryManifestDoc(
      { name: "شركة النقل", phone: "07800000000" },
      [
        {
          consignmentNumber: "CN-9",
          invoiceNumber: "INV-8",
          orderNumber: "ORD-7",
          recipientName: "سارة",
          recipientPhone: "07701234567",
          address: "بغداد",
          codAmount: "50000",
          deliveryFee: "5000",
        },
      ],
      {
        branchName: "الفرع الرئيسي",
        shiftId: 22,
        cashierName: "أحمد",
        eventAt: "2026-10-25T12:00:00Z",
      },
      new Date("2026-10-25T12:05:00Z"),
    );
    expect(doc.itemBlocks).toEqual([
      expect.objectContaining({
        name: expect.stringContaining("INV-8"),
        quantityPrice: expect.stringContaining("07701234567"),
        total: expect.stringContaining("50,000"),
      }),
    ]);
    expect(doc.meta?.join(" ")).toContain("الوردية: 22");
    expect(doc.meta?.join(" ")).toContain("الموظف المسلم: أحمد");
  });

  it("prints remittance allocations and audit facts without an invented QR", async () => {
    const doc = buildRemittanceReceiptDoc(
      "شركة النقل",
      {
        remittanceNumber: "DR-17",
        collectedTotal: "58000",
        cashReceived: "48000",
        feesTotal: "5000",
        netRemitted: "48000",
        shortfallTotal: "1000",
        receivedAt: "2026-10-25T13:00:00Z",
        branchName: "الرئيسي",
        shiftId: 44,
        cashierName: "ليلى",
        paymentMethod: "نقدي",
        copy: { kind: "REPRINT", reason: "مراجعة التسوية" },
        allocations: [
          {
            consignmentNumber: "CN-1",
            invoiceNumber: "INV-1",
            recipientName: "علي",
            recipientPhone: "07700000000",
            grossApplied: "50000",
            feeOffset: "5000",
            cashReceived: "48000",
            paymentMethod: "نقدي",
          },
        ],
      },
      new Date("2026-10-25T14:00:00Z"),
    );
    expect(doc).not.toBeNull();
    expect(doc?.itemBlocks?.[0]?.name).toContain("INV-1");
    expect(doc?.itemBlocks?.[0]?.quantityPrice).toContain("07700000000");
    expect(doc?.itemBlocks?.[0]?.total).toBe("مخصص 50,000\nنقد 48,000");
    expect(doc?.meta?.join(" ")).toContain("طريقة الدفع: نقدي");
    expect(doc?.meta?.join(" ")).toContain("نسخة معاد طباعتها");
    expect(doc?.barcodeSet?.qrPayload).toBe("");
    const html = await docToHtml(doc!);
    expect(html).toContain("مخصص 50,000<br>نقد 48,000");
    expect(html).toContain("overflow-wrap:anywhere");
    expect(html).toContain('class="bc-128"');
    expect(html).not.toContain('class="bc-qr"');
    expect(html).not.toContain("/remittance/DR-17");
  });

  it("keeps shipping-label event and print dates distinct on reprint", async () => {
    const html = await shippingLabelHtml({
      orderNumber: "CN-44",
      customerName: "علي",
      customerPhone: "07700000000",
      governorate: "بغداد",
      addressText: "المنصور",
      total: "0",
      createdAt: "2026-10-24T12:00:00Z",
      printedAt: "2026-10-25T12:00:00Z",
      isReprint: true,
      items: [],
    });
    expect(html).toContain("تاريخ الإسناد:");
    expect(html).toContain("تاريخ الطباعة:");
    expect(html).toContain("إعادة طباعة");
  });

  it("does not turn an unavailable historical label amount into COD zero", async () => {
    const html = await shippingLabelHtml({
      orderNumber: "CN-LEGACY-44",
      customerName: "علي",
      customerPhone: "07700000000",
      governorate: "بغداد",
      addressText: "المنصور",
      total: null,
      notes: "نسخة تاريخية: المبلغ غير متاح.",
      createdAt: "2026-10-24T12:00:00Z",
      printedAt: "2026-10-25T12:00:00Z",
      isReprint: true,
      items: [],
    });
    expect(html).toContain("المبلغ وقت الإسناد غير متاح");
    expect(html).toContain("تحقق من المطالبة الحالية قبل التسليم");
    expect(html).not.toContain("تحصيل نقدي إلزامي");
    expect(html).not.toContain('class="bc-qr"');
  });

  it("keeps 5,000 courier fee on CREDIT + COURIER dispatch when opts.cod is 0.00 and does not assume COUNTER fee paid without heldDeliveryFee", async () => {
    printed.label.mockClear();
    printed.label.mockResolvedValue({ ok: true });

    await printReadyOrderLabel(
      {
        orderNumber: "WO-770",
        title: "مطبوعات",
        quantity: 1,
        salePrice: "60000.00",
        deposit: "0.00",
        paymentMode: "CREDIT",
        collectCreditOnDelivery: false,
        customerName: "عميل آجل",
        customerPhone: "07801112233",
        deliveryAddress: "الكرادة",
        deliveryCost: "5000.00",
        deliveryFeeCollection: "COURIER",
      },
      { trackingNumber: "CN-770", cod: "0.00" },
    );
    expect(printed.label).toHaveBeenLastCalledWith(
      expect.objectContaining({
        total: "5000.00",
        creditAmount: "60000.00",
        paymentState: "COD",
      }),
      undefined,
    );

    await printReadyOrderLabel({
      orderNumber: "WO-771",
      title: "مطبوعات",
      quantity: 1,
      salePrice: "40000.00",
      deposit: "0.00",
      customerName: "عميل",
      customerPhone: null,
      deliveryAddress: null,
      deliveryCost: "5000.00",
      deliveryFeeCollection: "COUNTER",
    });
    expect(printed.label).toHaveBeenLastCalledWith(
      expect.objectContaining({
        total: "40000.00",
        paidShippingFee: null,
      }),
      undefined,
    );

    await printReadyOrderLabel({
      orderNumber: "WO-772",
      title: "مطبوعات",
      quantity: 1,
      salePrice: "40000.00",
      deposit: "0.00",
      customerName: "عميل",
      customerPhone: null,
      deliveryAddress: null,
      deliveryCost: "5000.00",
      heldDeliveryFee: "5000.00",
      deliveryFeeCollection: "COUNTER",
    });
    expect(printed.label).toHaveBeenLastCalledWith(
      expect.objectContaining({
        total: "40000.00",
        paidShippingFee: "5000.00",
      }),
      undefined,
    );
  });

  it("handles workOrderTypes printWoShippingLabel governorate, deliveryFree, collectCreditOnDelivery, and hasDelivery=false guard", () => {
    printed.label.mockClear();
    printed.label.mockResolvedValue({ ok: true });

    // hasDelivery === false does not print a shipping label
    printWoShippingLabel({
      orderNumber: "WO-PICKUP-1",
      customerName: "عميل فرع",
      customerPhone: null,
      salePrice: "25000.00",
      deposit: "0.00",
      quantity: 1,
      title: "كرت شخصي",
      createdAt: "2026-10-25T12:00:00Z",
      hasDelivery: false,
      deliveryCost: "5000.00",
    });
    expect(printed.label).not.toHaveBeenCalled();

    // deliveryFree === true never charges customer even if deliveryFeeCollection was COURIER, and forwards governorate
    printWoShippingLabel({
      orderNumber: "WO-FREE-1",
      customerName: "عميل مجاني",
      customerPhone: "07701234567",
      governorate: "basra",
      salePrice: "25000.00",
      deposit: "0.00",
      quantity: 2,
      title: "دفتر ملاحظات",
      createdAt: "2026-10-25T12:00:00Z",
      hasDelivery: true,
      deliveryFree: true,
      deliveryCost: "5000.00",
      deliveryFeeCollection: "COURIER",
    });
    expect(printed.label).toHaveBeenLastCalledWith(
      expect.objectContaining({
        governorate: "basra",
        total: "25000.00",
        feeCollection: "SHOP",
        freeShippingPromo: true,
      }),
    );

    // CREDIT with collectCreditOnDelivery === true collects goods + courier fee at door
    printWoShippingLabel({
      orderNumber: "WO-CREDIT-COD",
      customerName: "عميل آجل عند الباب",
      customerPhone: "07701234567",
      deliveryGovernorate: "baghdad",
      salePrice: "30000.00",
      deposit: "0.00",
      quantity: 1,
      title: "فولدر",
      createdAt: "2026-10-25T12:00:00Z",
      hasDelivery: true,
      paymentMode: "CREDIT",
      collectCreditOnDelivery: true,
      deliveryCost: "5000.00",
      deliveryFeeCollection: "COURIER",
    });
    expect(printed.label).toHaveBeenLastCalledWith(
      expect.objectContaining({
        governorate: "baghdad",
        total: "35000.00",
        creditAmount: null,
        paymentState: "COD",
      }),
    );
  });

  it("prints separate feesTotal, extraDeductionsTotal, remainingFeeDueToCompany, and COD=0 free-delivery lines on company statement receipt, plus CARD/SPLIT reprint breakdown on remittance receipt", () => {
    const stmtDoc = buildCompanyStatementReceiptDoc({
      companyName: "شركة البرق",
      statementNumber: "STMT-FREE-9",
      remittanceNumber: "REM-9",
      deliveriesConfirmed: 2,
      collectedTotal: "25000.00",
      feesTotal: "8000.00",
      extraDeductionsTotal: "1500.00",
      remainingFeeDueToCompany: "2000.00",
      netRemitted: "15500.00",
      lines: [
        { reference: "INV-1", customerName: "سارة", codAmount: "0.00", feeAmount: "5000.00", isFreeDelivery: true },
        { reference: "INV-2", customerName: "علي", codAmount: "25000.00", feeAmount: "5000.00", isFreeDelivery: false },
      ],
    });
    const stmtDump = JSON.stringify(stmtDoc);
    expect(stmtDump).toContain("أجور الشحنات المحتسبة");
    expect(stmtDump).toContain("8,000 د.ع");
    expect(stmtDump).toContain("استقطاعات/فروقات إضافية");
    expect(stmtDump).toContain("1,500 د.ع");
    expect(stmtDump).toContain("أجور متبقية لذمة الشركة");
    expect(stmtDump).toContain("2,000 د.ع");
    expect(stmtDump).toContain("INV-1");
    expect(stmtDump).toContain("توصيل مجاني (على المكتبة)");

    const splitReprint = buildRemittanceReceiptDoc("شركة البرق", {
      remittanceNumber: "REM-REPRINT-5",
      companyStatementNumber: "STMT-55",
      isReversed: true,
      collectedTotal: "50000.00",
      feesTotal: "5000.00",
      netRemitted: "45000.00",
      shortfallTotal: "0.00",
      cashReceived: "15000.00",
    });
    expect(splitReprint?.title).toContain("معكوس");
    expect(splitReprint?.meta.join(" | ")).toContain("STMT-55");
    expect(splitReprint?.meta.join(" | ")).toContain("مقسّم (نقدي + بطاقة)");
    expect(JSON.stringify(splitReprint?.totals)).toContain("15,000 د.ع");
    expect(JSON.stringify(splitReprint?.totals)).toContain("30,000 د.ع");
  });
});
