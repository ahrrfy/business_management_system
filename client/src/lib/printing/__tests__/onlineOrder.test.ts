import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildOnlineOrderInvoicePrintData,
  buildOnlineOrderPreparationA4Html,
  buildOnlineOrderThermalDoc,
  type OnlineOrderPrintData,
} from "../onlineOrder";
import { loadFloatingElementImages } from "../receiptLayoutAssets";

function makePrintOrder(overrides: Partial<OnlineOrderPrintData> = {}): OnlineOrderPrintData {
  return {
    orderNumber: "WEB-2026-0777",
    customerName: "مؤسسة الرافدين",
    customerPhone: "07709998877",
    governorate: "بغداد",
    addressText: "المنصور - شارع 14 رمضان\nملاحظة: ملاحظة مدمجة قديمة",
    status: "CONFIRMED",
    subtotal: "45000",
    deliveryFee: "5000",
    deliveryFree: false,
    deliveryWaivedAmount: "0",
    total: "50000",
    createdAt: "2026-10-26T07:00:00.000Z",
    barcode: false,
    items: [
      {
        productName: "دفتر ملاحظات جلدي",
        variantLabel: "أسود A5",
        imageUrl: null,
        unitName: "قطعة",
        quantity: "5",
        unitPrice: "9000",
        total: "45000",
        customizationSummary: "حفر ليزري للشعار",
      },
    ],
    ...overrides,
  };
}

describe("onlineOrder printing address & customerNotes resolution", () => {
  it("renders customerNotes ?? notes ?? split.notes and clean shippingAddress in Thermal receipt", () => {
    const withCustomerNotes = buildOnlineOrderThermalDoc(
      makePrintOrder({
        customerNotes: "الاتصال بالمدير الإداري عند الوصول",
      }),
    );
    expect(withCustomerNotes.meta).toContain("العنوان: بغداد — المنصور - شارع 14 رمضان");
    expect(withCustomerNotes.meta.some((m) => m.includes("ملاحظة مدمجة قديمة"))).toBe(false);
    expect(withCustomerNotes.meta).toContain("ملاحظات: الاتصال بالمدير الإداري عند الوصول");

    const withLegacySplitNotes = buildOnlineOrderThermalDoc(
      makePrintOrder({
        customerNotes: null,
        notes: null,
      }),
    );
    expect(withLegacySplitNotes.meta).toContain("العنوان: بغداد — المنصور - شارع 14 رمضان");
    expect(withLegacySplitNotes.meta).toContain("ملاحظات: ملاحظة مدمجة قديمة");
  });

  it("renders customerNotes ?? notes ?? split.notes and clean shippingAddress in Preparation A4 HTML", () => {
    const htmlWithCustomerNotes = buildOnlineOrderPreparationA4Html(
      makePrintOrder({
        customerNotes: "تغليف كل قطعة بكيس شفاف منفصل",
      }),
    );
    expect(htmlWithCustomerNotes).toContain("بغداد — المنصور - شارع 14 رمضان");
    expect(htmlWithCustomerNotes).not.toContain("ملاحظة مدمجة قديمة");
    expect(htmlWithCustomerNotes).toContain("تغليف كل قطعة بكيس شفاف منفصل");

    const htmlWithLegacyNotes = buildOnlineOrderPreparationA4Html(
      makePrintOrder({
        customerNotes: null,
        notes: null,
      }),
    );
    expect(htmlWithLegacyNotes).toContain("بغداد — المنصور - شارع 14 رمضان");
    expect(htmlWithLegacyNotes).toContain("ملاحظة مدمجة قديمة");
  });

  it("renders customerNotes ?? notes ?? split.notes and clean shippingAddress in Unified A4 invoice data", () => {
    const unifiedWithCustomerNotes = buildOnlineOrderInvoicePrintData(
      makePrintOrder({
        governorate: "baghdad",
        customerNotes: "تسليم البوابة الخلفية",
        couponCode: "VIP10",
      }),
    );
    expect(unifiedWithCustomerNotes.customerAddress).toBe("بغداد — المنصور - شارع 14 رمضان");
    expect(unifiedWithCustomerNotes.customerAddress).not.toContain("ملاحظة:");
    expect(unifiedWithCustomerNotes.notes).toBe("تسليم البوابة الخلفية | كوبون خصم: VIP10");

    const unifiedWithLegacyFallback = buildOnlineOrderInvoicePrintData(
      makePrintOrder({
        governorate: "baghdad",
        customerNotes: null,
        notes: undefined,
      }),
    );
    expect(unifiedWithLegacyFallback.customerAddress).toBe("بغداد — المنصور - شارع 14 رمضان");
    expect(unifiedWithLegacyFallback.notes).toBe("ملاحظة مدمجة قديمة");
  });

  it("resolves canonical English governorate IDs (e.g. baghdad) to Arabic labels in Thermal receipt and Preparation A4 HTML", () => {
    const thermal = buildOnlineOrderThermalDoc(
      makePrintOrder({
        governorate: "baghdad",
        customerNotes: "ملاحظة اختبار",
      }),
    );
    expect(thermal.meta).toContain("العنوان: بغداد — المنصور - شارع 14 رمضان");

    const prepHtml = buildOnlineOrderPreparationA4Html(
      makePrintOrder({
        governorate: "baghdad",
        customerNotes: "ملاحظة اختبار",
      }),
    );
    expect(prepHtml).toContain("بغداد — المنصور - شارع 14 رمضان");
    expect(prepHtml).not.toContain("baghdad —");
  });

  it("renders delivery notes in compact 80x50mm shipping label HTML without leaking legacy notes into address", async () => {
    const { shippingLabelHtml } = await import("../shippingLabel");
    const compactHtml = await shippingLabelHtml(
      {
        orderNumber: "WEB-2026-0777",
        customerName: "مؤسسة الرافدين",
        customerPhone: "07709998877",
        governorate: "baghdad",
        addressText: "المنصور - شارع 14 رمضان",
        notes: "الاتصال بالمستلم قبل نصف ساعة من الوصول",
        paymentState: "COD",
        total: "50000",
        items: [{ productName: "دفتر ملاحظات جلدي", unitName: "قطعة", quantity: "5" }],
      },
      { widthMm: 80, heightMm: 50 },
    );
    expect(compactHtml).toContain("المنصور - شارع 14 رمضان");
    expect(compactHtml).toContain("الاتصال بالمستلم قبل نصف ساعة من الوصول");
    expect(compactHtml).toContain("ملاحظة:");
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("hardens onlineOrder preparation images and floating element image loading against svg+xml, javascript:, and //host", async () => {
    for (const unsafeUrl of [
      "data:image/svg+xml;base64,PHN2ZyBvbmxvYWQ9ImFsZXJ0KDEpIi8+",
      "data:text/html,<script>alert(1)</script>",
      "javascript:alert(1)",
      "//evil.example.com/payload.png",
    ]) {
      const html = buildOnlineOrderPreparationA4Html(
        makePrintOrder({
          items: [
            {
              productName: "منتج اختبار",
              variantLabel: "",
              imageUrl: unsafeUrl,
              unitName: "قطعة",
              quantity: "1",
              unitPrice: "5000",
              total: "5000",
            },
          ],
        }),
      );
      expect(html).not.toContain(unsafeUrl);
      expect(html).toContain("لا توجد صورة");
    }

    vi.stubGlobal("window", { location: { origin: "https://erp.alarabiya.online" } });
    const withSafeRelative = buildOnlineOrderPreparationA4Html(
      makePrintOrder({
        items: [
          {
            productName: "منتج شعار",
            variantLabel: "",
            imageUrl: "/logo.png",
            unitName: "قطعة",
            quantity: "1",
            unitPrice: "5000",
            total: "5000",
          },
        ],
      }),
    );
    expect(withSafeRelative).toContain('src="https://erp.alarabiya.online/logo.png"');

    const loadedSrcs: string[] = [];
    vi.stubGlobal(
      "Image",
      class {
        onload: (() => void) | null = null;
        onerror: (() => void) | null = null;
        set src(v: string) {
          loadedSrcs.push(v);
          queueMicrotask(() => this.onload?.());
        }
      },
    );
    const floatingMap = await loadFloatingElementImages(
      [
        {
          id: "unsafe_svg",
          type: "image",
          label: "خبيث",
          imageDataUrl: "data:image/svg+xml;base64,PHN2Zy8+",
          xPct: 10,
          yPx: 20,
          widthPx: 60,
          heightPx: 40,
          rotation: 0,
          opacity: 100,
          zIndex: 1,
        },
        {
          id: "empty_img",
          type: "image",
          label: "فارغ",
          imageDataUrl: "",
          xPct: 10,
          yPx: 20,
          widthPx: 60,
          heightPx: 40,
          rotation: 0,
          opacity: 100,
          zIndex: 1,
        },
        {
          id: "logo_img",
          type: "image",
          label: "شعار",
          imageDataUrl: "/logo.png",
          xPct: 10,
          yPx: 20,
          widthPx: 60,
          heightPx: 40,
          rotation: 0,
          opacity: 100,
          zIndex: 1,
        },
      ],
      {},
    );
    expect(floatingMap.unsafe_svg).toBeUndefined();
    expect(floatingMap.empty_img).toBeUndefined();
    expect(floatingMap.logo_img).toBeDefined();
    expect(loadedSrcs).toHaveLength(1);
    expect(loadedSrcs[0]).toContain("/logo.png");
  });
});


