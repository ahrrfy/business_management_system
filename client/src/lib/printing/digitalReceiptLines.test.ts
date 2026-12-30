import { describe, expect, it } from "vitest";
import {
  buildDigitalBlocks, digitalCheckoutReceiptLines, digitalDetailLines, maskPhone, type DigitalReceiptDetail,
} from "./digitalReceiptLines";

/**
 * البطاقات الرقمية — ش١٠: أسطر الكرت على الإيصال.
 * راجع docs/digital-cards-platform-subscriptions-implementation-plan-2026-07-29.md §١٢.
 */

const edu: DigitalReceiptDetail = {
  lineName: "اشتراك منصّة نجاح — شهر",
  referenceLabel: "رقم الاشتراك أو ID",
  providerReference: "PLT-99881",
  studentName: "مريم عادل",
  studentPhone: "+9647713334444",
  guardianPhone: "+9647705556666",
  studentAddress: "بغداد — زيونة",
};

const telecom: DigitalReceiptDetail = {
  lineName: "كارت آسياسيل ١٠ آلاف",
  referenceLabel: "رقم العملية أو ID الكرت",
  providerReference: "ASIA-12345",
};

describe("جدول إيصال الفاتورة المختلطة", () => {
  it("يعرض كل بطاقة مستقلة مع المنتج العادي ويحفظ السعر العشري ولا يسرب التكلفة", () => {
    const card = { name: "بطاقة", unitName: "بطاقة", quantity: "1", unitPrice: "2800.25", total: "2800.25", providerShare: "2600", profit: "200.25" };
    const rows = digitalCheckoutReceiptLines([card, card, { name: "دفتر", unitName: "قطعة", quantity: "3", unitPrice: "1500", total: "4500" }]);
    expect(rows).toEqual([
      { name: "بطاقة", unit: "بطاقة", qty: 1, price: 2800.25, total: 2800.25 },
      { name: "بطاقة", unit: "بطاقة", qty: 1, price: 2800.25, total: 2800.25 },
      { name: "دفتر", unit: "قطعة", qty: 3, price: 1500, total: 4500 },
    ]);
    expect(JSON.stringify(rows)).not.toContain("providerShare");
    expect(JSON.stringify(rows)).not.toContain("profit");
  });
  it("يحفظ اسم البيع ونوعه وقيمته أو مدته المثبتة من الخادم بلا إعادة اشتقاق", () => {
    const name = "اشتراك نجاح — اشتراك تعليمي · المدة: 30 يوم";
    expect(digitalCheckoutReceiptLines([{ name, unitName: "بطاقة", quantity: "1", unitPrice: "10000", total: "10000" }])[0].name).toBe(name);
  });
});

describe("ش١٠ — تقنيع الهاتف", () => {
  it("يُبقي البداية والنهاية ويُخفي الوسط", () => {
    const m = maskPhone("+9647713334444");
    expect(m.startsWith("+9647")).toBe(true);
    expect(m.endsWith("4444")).toBe(true);
    expect(m).not.toContain("713334");
    expect(m.length).toBe("+9647713334444".length);
  });

  it("رقم قصير يُقنَّع كلياً بدل كشفه", () => {
    expect(maskPhone("12345")).toBe("•••••");
    expect(maskPhone("")).toBe("");
    expect(maskPhone(null)).toBe("");
  });
});

describe("ش١٠ — أسطر الكرت", () => {
  it("الاشتراك التعليميّ يطبع الترتيب المنصوص عليه في §١٢.٢", () => {
    const rows = digitalDetailLines(edu);
    expect(rows.map((r) => r.label)).toEqual([
      "الطالب", "هاتف الطالب", "هاتف ولي الأمر", "العنوان", "رقم الاشتراك أو ID",
    ]);
    expect(rows[0].value).toBe("مريم عادل");
    expect(rows[4].value).toBe("PLT-99881");
  });

  it("الكرت غير التعليميّ يطبع المرجع فقط", () => {
    const rows = digitalDetailLines(telecom);
    expect(rows.map((r) => r.label)).toEqual(["رقم العملية أو ID الكرت"]);
  });

  it("الهاتف كامل افتراضياً ويمكن تقنيعه صراحةً لنسخة الخصوصية", () => {
    expect(digitalDetailLines(edu)[1].value).toBe("+9647713334444");
    expect(digitalDetailLines(edu, { maskPhones: true })[1].value).not.toBe("+9647713334444");
  });

  it("الحقول الفارغة لا تُنتج أسطراً فارغة", () => {
    const rows = digitalDetailLines({ lineName: "كرت", studentName: "  ", providerReference: "" });
    expect(rows).toHaveLength(0);
  });

  it("يبقي تفاصيل كل بطاقة من سلة المزوّد مستقلة بمرجعها المشترك", () => {
    const blocks = buildDigitalBlocks([
      { lineName: "بطاقة أولى", offeringType: "TELECOM_CARD", faceValue: "10000.00", providerReference: "BASKET-1" },
      { lineName: "بطاقة ثانية", offeringType: "GLOBAL_CARD", faceValue: "25000.00", providerReference: "BASKET-1" },
    ]);
    expect(blocks).toHaveLength(2);
    expect(blocks.map((block) => block.lineName)).toEqual(["بطاقة أولى", "بطاقة ثانية"]);
    for (const block of blocks) {
      expect(block.rows.some((row) => row.value === "BASKET-1")).toBe(true);
    }
  });

  it("لا يعيد طباعة مدة الكتالوج الحالية بدل الوصف المثبت في بند البيع", () => {
    const rows = digitalDetailLines({ ...edu, offeringType: "EDUCATIONAL_SUBSCRIPTION", subscriptionDurationDays: 30 });
    expect(rows.some((row) => row.value.includes("30"))).toBe(false);
    expect(rows.find((row) => row.label === "الطالب")?.value).toBe(edu.studentName);
  });
});

describe("ش١٠ — معيار الخروج: لا معلومات مالية داخلية", () => {
  it("لا يُنتج أي سطرٍ يحمل حصة المزوّد أو الربح أو الرصيد", () => {
    // نحقن الحقول الممنوعة عمداً على الكائن؛ يجب ألّا تظهر في أي سطر.
    const leaky = {
      ...edu,
      providerShare: "80000",
      profit: "20000",
      walletBalance: "1490400",
      cost: "80000",
    } as unknown as DigitalReceiptDetail;

    const serialized = JSON.stringify(buildDigitalBlocks([leaky]));
    for (const forbidden of ["80000", "20000", "1490400", "providerShare", "profit", "walletBalance", "cost"]) {
      expect(serialized, `تسريب ${forbidden}`).not.toContain(forbidden);
    }
  });

  it("الكتل تحمل اسم الكرت وأسطره فقط", () => {
    const blocks = buildDigitalBlocks([edu, telecom]);
    expect(blocks).toHaveLength(2);
    expect(Object.keys(blocks[0])).toEqual(["lineName", "rows"]);
    expect(Object.keys(blocks[0].rows[0])).toEqual(["label", "value"]);
  });

  it("كرتٌ بلا أي تفصيل يُحذف من الكتل بدل طباعة عنوانٍ فارغ", () => {
    expect(buildDigitalBlocks([{ lineName: "كرت بلا مرجع" }])).toHaveLength(0);
    expect(buildDigitalBlocks(null)).toHaveLength(0);
    expect(buildDigitalBlocks([])).toHaveLength(0);
  });
});

describe("ش١٠ — معيار الخروج: نفس البيانات في المسارين", () => {
  it("المسار الحراريّ وقالب المتصفّح يستهلكان الكتل ذاتها", () => {
    // كلاهما يستدعي buildDigitalBlocks بنفس المدخلات ⇒ نفس المخرَج حرفياً.
    const forThermal = buildDigitalBlocks([edu, telecom], { maskPhones: true });
    const forBrowser = buildDigitalBlocks([edu, telecom], { maskPhones: true });
    expect(forThermal).toEqual(forBrowser);

    // وتغيير سياسة التقنيع ينعكس على المسارين معاً لا على أحدهما.
    const unmasked = buildDigitalBlocks([edu], { maskPhones: false });
    expect(unmasked[0].rows[1].value).not.toEqual(forThermal[0].rows[1].value);
  });
});

import { readFileSync } from "node:fs";
import {
  computeSubscriptionExpiryBaghdad,
  fetchDigitalReceiptDetails,
  formatActiveDigitalWhatsAppSuffix,
  formatBaghdadYmd,
  formatDigitalItemSpecText,
  hasAnyDigitalInvoiceLine,
  isDigitalInvoiceLine,
  isPureDigitalInvoice,
  mapSaleDetailsToDigitalReceiptDetails,
  withCreditFallbackOnReceiptSource,
  withInvoiceDateOnDigitalDetails,
} from "./digitalReceiptLines";
import { invoiceDetailPrintData } from "./invoiceDetailPrintData";
import { invoiceToReceipt } from "./invoiceReceipt";
import { buildSalesInvoiceV2Html, buildBrowserReceiptHtml } from "./printTemplates";
import { CREDIT_PAYMENT_LABEL, paymentMethodClass, paymentMethodLabel } from "@/lib/paymentMethod";
import { useInvoiceActionPermissions } from "@/hooks/useInvoiceActionPermissions";
import {
  iraqNationalFromInput,
  iraqPhoneFromInput,
  isValidIraqMobilePhone,
} from "@/components/pos/StudentDetailsDialog";
import {
  filterDigitalPickerCards,
  isPosCardAvailable,
  normalizeDigitalCardSearch,
  posCardActionLabel,
  resolveCardReferencePolicy,
} from "@/components/pos/DigitalCardsPickerDialog";
import {
  computeOfficialSubscriptionExpiryBaghdad,
  formatOfficialDigitalSaleDetailSpec,
} from "../../../../server/services/documentDeliveryService";
import {
  computeInvoiceClaim,
  generateOfficialDocumentPdf,
} from "../../../../server/services/officialDocumentPdf";

describe("الحزمة 6 — مدة الاشتراك وتاريخ الانتهاء بتوقيت بغداد وحجب الكروت المعكوسة", () => {
  it("يحسب تاريخ انتهاء الاشتراك في Asia/Baghdad حتى عند عبور منتصف الليل UTC", () => {
    // 2026-12-29T22:30:00Z = 2026/12/30 الساعة 01:30 صباحاً في بغداد (+03:00)
    expect(formatBaghdadYmd("2026-12-29T22:30:00.000Z")).toBe("2026/12/30");
    expect(
      computeSubscriptionExpiryBaghdad(30, "2026-12-29T22:30:00.000Z"),
    ).toBe("2027/01/29");
    expect(computeSubscriptionExpiryBaghdad(365, "2026-01-01")).toBe(
      "2027/01/01",
    );

    const rows = digitalDetailLines(
      {
        ...edu,
        offeringType: "EDUCATIONAL_SUBSCRIPTION",
        subscriptionDurationDays: 30,
        invoiceDate: "2026-12-29T22:30:00.000Z",
      },
    );
    expect(rows).toContainEqual({
      label: "مدة الاشتراك",
      value: "30 يوم · ينتهي في: 2027/01/29",
    });
  });

  it("يطبع تفاصيل الاشتراك والمرجع على الإيصال الحراري 80مم وفاتورة A4 ويحجب الكروت المعكوسة REVERSED وLOSS_REFUND", () => {
    const activeSub: DigitalReceiptDetail = {
      invoiceItemId: 101,
      lineName: "اشتراك منصة التفوق",
      offeringType: "EDUCATIONAL_SUBSCRIPTION",
      subscriptionDurationDays: 30,
      referenceLabel: "رقم الاشتراك أو ID",
      providerReference: "SUB-ACTIVE-777",
      studentName: "زينب حيدر",
      studentPhone: "+9647838666999",
      fulfillmentStatus: "ISSUED",
    };
    const reversedCard: DigitalReceiptDetail = {
      invoiceItemId: 102,
      lineName: "كارت زين 10000",
      offeringType: "TELECOM_CARD",
      providerReference: "SECRET-PIN-999999",
      fulfillmentStatus: "REVERSED",
    };
    const lossRefundCard: DigitalReceiptDetail = {
      invoiceItemId: 103,
      lineName: "كارت آسياسيل 5000",
      offeringType: "TELECOM_CARD",
      providerReference: "LOSS-PIN-888888",
      fulfillmentStatus: "LOSS_REFUND",
    };

    const datedDetails = withInvoiceDateOnDigitalDetails(
      [activeSub, reversedCard, lossRefundCard],
      "2026-12-01T10:00:00.000Z",
    );

    // 1) 80mm thermal HTML
    const thermalHtml = buildBrowserReceiptHtml({
      receiptNumber: "INV-DIG-80",
      date: "01/12/2026",
      time: "13:00",
      items: [
        { name: "اشتراك منصة التفوق", quantity: 1, price: "25000", total: "25000" },
        { name: "كارت زين 10000", quantity: 1, price: "10000", total: "10000" },
      ],
      subtotal: "35000",
      total: "35000",
      paid: "35000",
      paymentMethod: paymentMethodLabel("CREDIT"),
      digitalDetails: datedDetails,
    });
    expect(thermalHtml).toContain("SUB-ACTIVE-777");
    expect(thermalHtml).toContain("زينب حيدر");
    expect(thermalHtml).toContain("+9647838666999");
    expect(thermalHtml).toContain("30 يوم · ينتهي في: 2026/12/31");
    expect(thermalHtml).toContain("معكوس — ملغى");
    expect(thermalHtml).toContain("مسترد — ملغى");
    expect(thermalHtml).not.toContain("SECRET-PIN-999999");
    expect(thermalHtml).not.toContain("LOSS-PIN-888888");
    expect(
      buildDigitalBlocks(datedDetails, { excludeReversed: true }).map(
        (b) => b.lineName,
      ),
    ).toEqual(["اشتراك منصة التفوق"]);

    // 2) A4 SalesInvoiceV2Data via invoiceDetailPrintData + CREDIT Arabic label
    const a4PrintData = invoiceDetailPrintData(
      {
        invoiceNumber: "INV-DIG-A4",
        invoiceDate: "2026-12-01T10:00:00.000Z",
        status: "PENDING",
        customerName: "مدرسة النور الأهلية",
        customerId: 5,
        paymentMethod: null,
        paymentMode: "CREDIT",
        subtotal: "40000.00",
        total: "40000.00",
        paidAmount: "0.00",
        returnedTotal: "15000.00",
        items: [
          {
            id: 101,
            productName: "اشتراك منصة التفوق",
            unitName: "بطاقة",
            quantity: "1",
            unitPrice: "25000.00",
            total: "25000.00",
          },
          {
            id: 102,
            productName: "كارت زين 10000",
            unitName: "بطاقة",
            quantity: "1",
            unitPrice: "10000.00",
            total: "10000.00",
          },
          {
            id: 103,
            productName: "كارت آسياسيل 5000",
            unitName: "بطاقة",
            quantity: "1",
            unitPrice: "5000.00",
            total: "5000.00",
          },
        ],
      } as never,
      null,
      datedDetails,
    );

    expect(a4PrintData.paymentMethod).toBe("آجل (ذمّة عميل)");
    expect(a4PrintData.items[0]!.specText).toContain(
      "مدة الاشتراك: 30 يوم · ينتهي في: 2026/12/31",
    );
    expect(a4PrintData.items[0]!.specText).toContain("SUB-ACTIVE-777");
    expect(a4PrintData.items[1]!.specText).toContain("معكوس — ملغى");
    expect(a4PrintData.items[1]!.specText).not.toContain("SECRET-PIN-999999");
    expect(a4PrintData.items[2]!.specText).not.toContain("LOSS-PIN-888888");

    const a4Html = buildSalesInvoiceV2Html({
      ...a4PrintData,
      salesRep: "موظف المبيعات",
    });
    expect(a4Html).toContain("آجل (ذمّة عميل)");
    expect(a4Html).toContain("مدة الاشتراك: 30 يوم · ينتهي في: 2026/12/31");
    expect(a4Html).toContain("SUB-ACTIVE-777");
    expect(a4Html).not.toContain("SECRET-PIN-999999");
    expect(a4Html).not.toContain("LOSS-PIN-888888");
  });

  it("يعرّب طريقة الدفع CREDIT إلى آجل (ذمّة عميل) بدلاً من الشرطة أو الرمز الإنجليزي الخام", () => {
    expect(paymentMethodLabel("CREDIT")).toBe(CREDIT_PAYMENT_LABEL);
    expect(paymentMethodLabel("CREDIT")).toBe("آجل (ذمّة عميل)");
    expect(paymentMethodClass("CREDIT")).toBe("badge-status-pending");

    const directCredit = invoiceDetailPrintData(
      {
        invoiceNumber: "INV-CR-1",
        status: "PENDING",
        paymentMethod: "CREDIT" as never,
        subtotal: "10000.00",
        total: "10000.00",
        paidAmount: "0.00",
        items: [{ productName: "بطاقة", quantity: "1", unitPrice: "10000.00", total: "10000.00" }],
      },
      null,
    );
    expect(directCredit.paymentMethod).toBe("آجل (ذمّة عميل)");
  });

  it("ينسّق تفاصيل PDF الرسمي والواتساب شاملةً المرجع والطالب والهاتف وتاريخ الانتهاء دون تسريب المعكوس", async () => {
    expect(
      computeOfficialSubscriptionExpiryBaghdad(90, "2026-10-01T21:30:00.000Z"),
    ).toBe("2026/12/31");

    const activePdfSpec = formatOfficialDigitalSaleDetailSpec(
      {
        fulfillmentStatus: "ISSUED",
        offeringType: "EDUCATIONAL_SUBSCRIPTION",
        providerReference: "EDU-REF-555",
        studentNameSnapshot: "علياء كريم",
        studentPhoneSnapshot: "+9647701112233",
        subscriptionDurationDays: 90,
        createdAt: "2026-10-01T21:30:00.000Z",
      },
      "2026-10-01",
    );
    expect(activePdfSpec).toContain("الطالب: علياء كريم");
    expect(activePdfSpec).toContain("هاتف الطالب: +9647701112233");
    expect(activePdfSpec).toContain("رقم الاشتراك أو ID: EDU-REF-555");
    expect(activePdfSpec).toContain("مدة الاشتراك: 90 يوم · ينتهي في: 2026/12/31");

    const reversedPdfSpec = formatOfficialDigitalSaleDetailSpec({
      fulfillmentStatus: "REVERSED",
      offeringType: "TELECOM_CARD",
      providerReference: "REV-PIN-000",
    });
    expect(reversedPdfSpec).toBe("الحالة: معكوس — ملغى (غير فعال)");
    expect(reversedPdfSpec).not.toContain("REV-PIN-000");

    const pdfBytes = await generateOfficialDocumentPdf({
      kind: "INVOICE",
      number: "INV-PDF-DIG-1",
      date: "2026-10-02",
      customerName: "عميل معتمد",
      status: "PENDING",
      paymentMode: "CREDIT",
      subtotal: "25000.00",
      total: "25000.00",
      paidAmount: "0.00",
      returnedTotal: "0.00",
      notes: `اشتراك تعليمي: ${activePdfSpec}`,
      items: [
        {
          productName: "اشتراك تعليمي",
          specText: activePdfSpec,
          unitName: "بطاقة",
          quantity: 1,
          unitPrice: "25000.00",
          total: "25000.00",
        },
      ],
    });
    expect(pdfBytes.byteLength).toBeGreaterThan(1000);
    expect(formatDigitalItemSpecText({ lineName: "فارغ" })).toBeNull();
  });
});

describe("الحزمة 6 — تمييز فواتير البطاقات الصرفة عن المختلطة وصلاحيات المحاسب والمدقق", () => {
  it("يميز الفاتورة الرقمية الصرفة (allLinesDigital) عن المختلطة والفواتير المخزنية", () => {
    const pureDigital = {
      sourceType: "POS",
      items: [
        { id: 10, sku: "DC-1", unitName: "بطاقة" },
        { id: 11, sku: "DC-2", unitName: "بطاقة" },
      ],
    };
    const mixedInvoice = {
      sourceType: "POS",
      items: [
        { id: 10, sku: "DC-1", unitName: "بطاقة" },
        { id: 12, sku: "BK-100", unitName: "قطعة" },
      ],
    };
    expect(isDigitalInvoiceLine({ id: 10 }, new Set([10]))).toBe(true);
    expect(isPureDigitalInvoice(pureDigital, [{ invoiceItemId: 10 }, { invoiceItemId: 11 }])).toBe(true);
    expect(isPureDigitalInvoice(mixedInvoice, [{ invoiceItemId: 10 }])).toBe(false);
    expect(isPureDigitalInvoice({ sourceType: "WORKORDER", items: [{ id: 10, sku: "DC-1", unitName: "بطاقة" }] })).toBe(false);
    expect(isPureDigitalInvoice({ sourceType: "POS", items: [] })).toBe(false);
  });

  it("يتيح للمحاسب والمدقق قراءة printDetails عبر useInvoiceActionPermissions", () => {
    expect(useInvoiceActionPermissions({ role: "accountant" }).canReadDigital).toBe(true);
    expect(useInvoiceActionPermissions({ role: "auditor" }).canReadDigital).toBe(true);
    expect(useInvoiceActionPermissions({ role: "auditor" }).canReadDigitalSaleDetails).toBe(false);
    expect(useInvoiceActionPermissions({ role: "accountant" }).canReadDigitalSaleDetails).toBe(true);
    expect(useInvoiceActionPermissions({ role: "warehouse" }).canReadDigital).toBe(false);
  });
});

describe("الحزمة 6 — هاتف الطالب العراقي وبحث وسياسات نافذة اختيار الكروت وتسميات الصلاحيات", () => {
  it("يعالج لصق 07838666999 والأرقام العربية في StudentDetailsDialog دون بتر عند 14 محرفاً ويتحقق من ^7\\d{9}$", () => {
    // لصق 07838666999 مباشرة أو فوق +964 المعبأة مسبقاً (+96407838666999 = 15 محرفاً)
    expect(iraqPhoneFromInput("07838666999")).toBe("+9647838666999");
    expect(iraqPhoneFromInput("+96407838666999")).toBe("+9647838666999");
    expect(iraqPhoneFromInput("+964+96407838666999")).toBe("+9647838666999");
    expect(iraqPhoneFromInput("+9640096407838666999")).toBe("+9647838666999");
    expect(iraqPhoneFromInput("٠٧٨٣٨٦٦٦٩٩٩")).toBe("+9647838666999");
    expect(isValidIraqMobilePhone("+9647838666999")).toBe(true);
    expect(isValidIraqMobilePhone("07838666999")).toBe(true);
    // رفض الأرقام الناقصة أو التي لا تبدأ بـ 7
    expect(isValidIraqMobilePhone("+964783866699")).toBe(false);
    expect(isValidIraqMobilePhone("+9641234567890")).toBe(false);
    expect(isValidIraqMobilePhone("+964")).toBe(false);
  });

  it("يدعم تطبيع البحث العربي والبحث العابر للمزودين وفلترة المفضلة/الفئات وسياسة المرجع وتعطيل المحفظة غير المتاحة", () => {
    expect(normalizeDigitalCardSearch("كارت آسياسيل ١٠ آلاف — منصّة")).toBe(
      "كارت اسياسيل 10 الاف — منصه",
    );
    expect(normalizeDigitalCardSearch("إشتراك أى خدمة")).toBe(
      "اشتراك اي خدمه",
    );

    const sampleCards = [
      {
        offeringId: 1,
        providerId: 10,
        providerName: "آسياسيل",
        name: "كارت آسياسيل ١٠ آلاف",
        offeringType: "TELECOM_CARD",
        faceValue: "10000",
        subscriptionDurationDays: null,
        isFavorite: false,
        displayOrder: 2,
        availability: "READY" as const,
        available: true,
        referencePolicy: "REQUIRED" as const,
      },
      {
        offeringId: 2,
        providerId: 20,
        providerName: "منصة أبواب التعليمية",
        name: "إشتراك سنوي — سادس إعدادي",
        offeringType: "EDUCATIONAL_SUBSCRIPTION",
        faceValue: null,
        subscriptionDurationDays: 365,
        isFavorite: true,
        displayOrder: 5,
        availability: "READY" as const,
        available: false,
        unavailableReason: "رصيد المحفظة غير كافٍ",
        referencePolicy: "OPTIONAL" as const,
      },
      {
        offeringId: 3,
        providerId: 30,
        providerName: "بطاقات الألعاب العالمية",
        name: "بطاقة ايتونز 25 دولار",
        offeringType: "GLOBAL_CARD",
        faceValue: "25",
        subscriptionDurationDays: null,
        isFavorite: false,
        displayOrder: 1,
        availability: "READY" as const,
        available: true,
        referencePolicy: "NONE" as const,
      },
    ];

    // بحث عابر للمزودين بتطبيع الهمزات والتاء المربوطة والأرقام العربية
    expect(
      filterDigitalPickerCards(sampleCards, {
        providerId: null,
        category: "ALL",
        search: "اسياسيل 10",
      }).map((c) => c.offeringId),
    ).toEqual([1]);
    expect(
      filterDigitalPickerCards(sampleCards, {
        providerId: null,
        category: "ALL",
        search: "منصه ابواب اشتراك",
      }).map((c) => c.offeringId),
    ).toEqual([2]);

    // فلترة المفضلة والفئات وترتيب المفضلة أولاً
    expect(
      filterDigitalPickerCards(sampleCards, {
        providerId: null,
        category: "FAVORITES",
        search: "",
      }).map((c) => c.offeringId),
    ).toEqual([2]);
    expect(
      filterDigitalPickerCards(sampleCards, {
        providerId: null,
        category: "GLOBAL",
        search: "",
      }).map((c) => c.offeringId),
    ).toEqual([3]);
    expect(
      filterDigitalPickerCards(sampleCards, {
        providerId: null,
        category: "ALL",
        search: "",
      })[0]!.offeringId,
    ).toBe(2);

    // سياسة المرجع وتعطيل البطاقة عند available === false
    expect(resolveCardReferencePolicy(sampleCards[0])).toBe("REQUIRED");
    expect(resolveCardReferencePolicy(sampleCards[1])).toBe("OPTIONAL");
    expect(resolveCardReferencePolicy(sampleCards[2])).toBe("NONE");
    expect(resolveCardReferencePolicy(null)).toBe("REQUIRED");

    expect(isPosCardAvailable(sampleCards[0])).toBe(true);
    expect(isPosCardAvailable(sampleCards[1])).toBe(false);
    expect(posCardActionLabel(sampleCards[1])).toBe("رصيد المحفظة غير كافٍ");
    expect(
      posCardActionLabel({ availability: "READY", available: false }),
    ).toBe("المحفظة غير متاحة");
  });

  it("يثبت تسميات عربية طبيعية لصلاحيات digitalCards.* في قاموس المولّد بدلاً من الترجمة الآلية الركيكة", () => {
    const generatorSrc = readFileSync(
      new URL("../../../../scripts/generate-operation-permissions.mjs", import.meta.url),
      "utf8",
    );
    expect(generatorSrc).toContain(
      '"digitalCards.offerings.reorder": "ترتيب عرض البطاقات والمفضّلة في نقطة البيع"',
    );
    expect(generatorSrc).toContain(
      '"digitalCards.sales.needsReview": "عرض مبيعات البطاقات غير المكتملة التي تحتاج معالجة"',
    );
    expect(generatorSrc).toContain(
      '"digitalCards.pricing.getMorningSheet": "عرض قائمة التسعير اليومي للبطاقات والاشتراكات"',
    );
    expect(generatorSrc).toContain(
      '"digitalCards.pos.preflightSale": "فحص جاهزية السلة ورصيد المحفظة وسقف الائتمان قبل البيع"',
    );
  });

  it("يحمي هاتف الطالب من فساد البادئة عند Backspace (+96) أو الكتابة قبل +964 (0+964 / 7+964)", () => {
    expect(iraqNationalFromInput("+96")).toBe("");
    expect(iraqPhoneFromInput("+96")).toBe("+964");
    expect(iraqPhoneFromInput("+9")).toBe("+964");
    expect(iraqPhoneFromInput("+")).toBe("+964");
    expect(iraqPhoneFromInput("0+964")).toBe("+964");
    expect(iraqPhoneFromInput("7+964")).toBe("+9647");
    expect(iraqPhoneFromInput("9647838666999")).toBe("+9647838666999");
    expect(iraqPhoneFromInput("96407838666999")).toBe("+9647838666999");
  });

  it("يطابق حارس رؤية الكلفة الخادمي 1:1 في canReadDigitalSaleDetails ويمنع تسرب أخطاء 403", () => {
    // مالك بدون سياسة عمليات محفوظة
    expect(
      useInvoiceActionPermissions({
        role: "user",
        isOwner: true,
        operationPolicyEnabled: false,
      }).canReadDigitalSaleDetails,
    ).toBe(true);

    // محاسب أُلغيت صلاحية التقارير عنه لا يرى الكلفة خادمياً
    expect(
      useInvoiceActionPermissions({
        role: "accountant",
        isOwner: false,
        operationPolicyEnabled: false,
        permissionsOverride: { reports: "NONE" },
      }).canReadDigitalSaleDetails,
    ).toBe(false);

    // دور مخصص مبني على manager بدون سياسة عمليات محفوظة يُحجب عن مسارات الكلفة خادمياً
    expect(
      useInvoiceActionPermissions({
        role: "manager",
        customRoleId: 12,
        customRoleKey: "shift_lead",
        isOwner: false,
        operationPolicyEnabled: false,
      } as never).canReadDigitalSaleDetails,
    ).toBe(false);

    // سياسة عمليات تمنح purchaseCost دون profitMargin تُحجب خادمياً عن saleDetails
    expect(
      useInvoiceActionPermissions({
        role: "manager",
        isOwner: false,
        operationPolicyEnabled: true,
        resolvedOperationPolicy: {
          version: 1,
          grants: { "operation.digitalCards.sales.saleDetails": true },
          dataVisibility: { purchaseCost: true, profitMargin: false },
        },
      }).canReadDigitalSaleDetails,
    ).toBe(false);
  });

  it("يعرض طريقة الدفع الآجلة في إعادة الطباعة الحرارية وPDF الرسمي ورسائل واتساب اليدوية دون تسريب المعكوس", async () => {
    const thermalReceipt = invoiceToReceipt(
      withCreditFallbackOnReceiptSource({
        invoiceNumber: "INV-CR-TH-1",
        invoiceDate: "2026-12-01T10:00:00.000Z",
        status: "PENDING",
        paymentMode: "CREDIT",
        paymentMethod: null,
        subtotal: "25000.00",
        total: "25000.00",
        paidAmount: "0.00",
        items: [
          {
            productName: "اشتراك تعليمي",
            unitName: "بطاقة",
            quantity: "1",
            unitPrice: "25000.00",
            total: "25000.00",
          },
        ],
      }),
    );
    expect(thermalReceipt.paymentMethod).toBe("آجل (ذمّة عميل)");

    const pdfClaim = computeInvoiceClaim({
      kind: "INVOICE",
      number: "INV-CR-PDF-1",
      date: "2026-12-01",
      status: "PENDING",
      paymentMode: "CREDIT",
      paymentMethod: "CREDIT",
      subtotal: "25000.00",
      total: "25000.00",
      paidAmount: "0.00",
      returnedTotal: "0.00",
      items: [],
    });
    expect(pdfClaim.paymentMethodDisplay).toBe("آجل (ذمّة)");

    expect(computeOfficialSubscriptionExpiryBaghdad(30, "01/12/2026")).toBe(
      "2026/12/31",
    );
    expect(
      computeOfficialSubscriptionExpiryBaghdad(30, "2026-02-31"),
    ).toBeNull();

    const details = mapSaleDetailsToDigitalReceiptDetails(
      [
        {
          invoiceItemId: 10,
          offeringName: "اشتراك تفوق",
          offeringType: "EDUCATIONAL_SUBSCRIPTION",
          subscriptionDurationDays: 30,
          providerReference: "REF-10",
          fulfillmentStatus: "ISSUED",
          studentName: "سارة",
          studentPhone: "+9647838666999",
        },
        {
          invoiceItemId: 11,
          offeringName: "كارت زين",
          offeringType: "TELECOM_CARD",
          providerReference: "REV-SECRET-11",
          fulfillmentStatus: "REVERSED",
        },
      ],
      "2026-12-01T10:00:00.000Z",
    );

    expect(
      formatActiveDigitalWhatsAppSuffix(10, details, "2026-12-01T10:00:00.000Z"),
    ).toContain("REF-10");
    expect(
      formatActiveDigitalWhatsAppSuffix(10, details, "2026-12-01T10:00:00.000Z"),
    ).toContain("2026/12/31");
    expect(
      formatActiveDigitalWhatsAppSuffix(11, details, "2026-12-01T10:00:00.000Z"),
    ).toBe("");

    expect(
      hasAnyDigitalInvoiceLine(
        {
          sourceType: "POS",
          items: [
            { id: 10, sku: "CUSTOM-SKU", unitName: "قطعة" },
            { id: 12, sku: "BK-1", unitName: "قطعة" },
          ],
        },
        details,
      ),
    ).toBe(true);

    const fetchedViaFallback = await fetchDigitalReceiptDetails(
      {
        printDetails: { fetch: async () => [] },
        saleDetails: {
          fetch: async () => [
            {
              invoiceItemId: 55,
              offeringName: "كارت آسياسيل",
              offeringType: "TELECOM_CARD",
              providerReference: "PIN-55",
              fulfillmentStatus: "ISSUED",
            },
          ],
        },
      },
      {
        invoiceId: 1,
        invoiceDate: "2026-12-01",
        canReadDigital: false,
        canReadDigitalSaleDetails: true,
      },
    );
    expect(fetchedViaFallback[0]?.providerReference).toBe("PIN-55");

    // تطبيع ؤ/ئ ومطابقة الأرقام المفصولة بفواصل في نافذة اختيار الكروت
    expect(normalizeDigitalCardSearch("مؤسسة فئة ١٠,٠٠٠")).toBe(
      "موسسه فيه 10,000",
    );
    expect(
      filterDigitalPickerCards(
        [
          {
            offeringId: 9,
            providerId: 1,
            providerName: "زين العراق",
            name: "كارت زين 10,000 دينار",
            offeringType: "TELECOM_CARD",
            faceValue: "10000",
            sellPrice: "10000.00",
            subscriptionDurationDays: null,
            isFavorite: false,
            displayOrder: 1,
          },
        ],
        { providerId: null, category: "ALL", search: "10000" },
      ),
    ).toHaveLength(1);
  });
});

// @ts-expect-error jsdom ships without bundled TypeScript declarations in workspace
import { JSDOM } from "jsdom";
import React, { act } from "react";
import type { Root } from "react-dom/client";
import { afterAll, afterEach, beforeAll, beforeEach, vi } from "vitest";
import { DEFAULT_DIGITAL_REFERENCE_LABEL } from "./digitalReceiptLines";
import {
  StudentDetailsDialog,
  resolveSelectedCustomerStudentFill,
  type StudentSnapshot,
} from "@/components/pos/StudentDetailsDialog";
import {
  DigitalCardsPickerDialog,
  decodeDigitalProviderReference,
  type DigitalBasketCapture,
} from "@/components/pos/DigitalCardsPickerDialog";

const pickerMockState = vi.hoisted(() => ({
  cards: [] as any[],
  confirmCardMock: vi.fn(),
  validateReferenceMock: vi.fn(),
}));

vi.mock("@/lib/audioFeedback", () => ({ playAudioFeedback: vi.fn() }));
vi.mock("@/lib/notify", () => ({
  notify: { ok: vi.fn(), err: vi.fn(), warn: vi.fn(), info: vi.fn() },
}));
vi.mock("@/lib/trpc", () => ({
  trpc: {
    auth: {
      me: {
        useQuery: () => ({
          data: { id: 1, role: "cashier", isOwner: false, operationPolicyEnabled: false },
        }),
      },
    },
    digitalCards: {
      pos: {
        listCards: {
          useQuery: () => ({
            data: pickerMockState.cards,
            isLoading: false,
            isError: false,
            refetch: vi.fn(),
          }),
        },
      },
      pricing: {
        reportMismatch: {
          useMutation: () => ({ isPending: false, mutate: vi.fn() }),
        },
      },
    },
    useUtils: () => ({
      client: {
        digitalCards: {
          pos: {
            confirmCard: {
              query: (...args: unknown[]) => pickerMockState.confirmCardMock(...args),
            },
            validateReference: {
              query: (...args: unknown[]) => pickerMockState.validateReferenceMock(...args),
            },
          },
        },
      },
    }),
  },
}));

describe("الجولة الثانية (Round 2 UX) — تعريب رمز الكرت وتثبيت انتهاء الاشتراك وتعبئة الطالب والماسح العربي", () => {
  it("يستخدم التسمية العربية الخالصة «رقم العملية / رمز الكرت» بلا أي رمز إنجليزي ID", () => {
    expect(DEFAULT_DIGITAL_REFERENCE_LABEL).toBe("رقم العملية / رمز الكرت");
    const rows = digitalDetailLines({
      lineName: "كارت زين 10000",
      providerReference: "ZAIN-998877",
    });
    expect(rows).toEqual([
      { label: "رقم العملية / رمز الكرت", value: "ZAIN-998877" },
    ]);
    expect(JSON.stringify(rows)).not.toContain("ID");
  });

  it("يحفظ مدة الاشتراك وتاريخ الإصدار والانتهاء في مسار الاحتياط saleDetails على الحراري 80مم وA4 حتى مع الحقول النصية أو الفارغة", () => {
    const mapped = mapSaleDetailsToDigitalReceiptDetails(
      [
        {
          invoiceItemId: 201,
          offeringName: "اشتراك منصة التفوق — شهري",
          offeringType: "EDUCATIONAL_SUBSCRIPTION",
          subscriptionDurationDays: "30",
          // 2026-12-01T22:30:00Z = 2026/12/02 بتوقيت بغداد (+03:00) => ينتهي 2027/01/01
          createdAt: "2026-12-01T22:30:00.000Z",
          issuedAt: "   ",
          providerReference: "SUB-201",
          fulfillmentStatus: "ISSUED",
          studentNameSnapshot: "حسن علي",
          studentPhoneSnapshot: "+9647838666999",
        },
        {
          invoiceItemId: 202,
          offeringName: "اشتراك سنوي مثبت الانتهاء",
          offeringType: "EDUCATIONAL_SUBSCRIPTION",
          subscriptionDurationDays: 365,
          issuedAt: "2026-01-10T08:00:00.000Z",
          expiresAt: "2027-03-15T10:00:00.000Z",
          providerReference: "SUB-202",
          fulfillmentStatus: "ISSUED",
          studentName: "مريم حيدر",
          studentPhone: "+9647701234567",
        },
        {
          invoiceItemId: 203,
          offeringName: "اشتراك يعتمد تاريخ الفاتورة الاحتياطي",
          offeringType: "EDUCATIONAL_SUBSCRIPTION",
          subscriptionDurationDays: 30,
          issuedAt: "",
          createdAt: null,
          expiresAt: "",
          providerReference: "SUB-203",
          fulfillmentStatus: "ISSUED",
        },
      ],
      "2026-12-10T09:00:00.000Z",
    );

    expect(mapped[0]?.subscriptionDurationDays).toBe(30);
    expect(mapped[0]?.createdAt).toBe("2026-12-01T22:30:00.000Z");
    expect(mapped[1]?.expiresAt).toBe("2027-03-15T10:00:00.000Z");
    expect(mapped[2]?.invoiceDate).toBe("2026-12-10T09:00:00.000Z");

    const thermalHtml = buildBrowserReceiptHtml({
      receiptNumber: "INV-FALLBACK-80",
      date: "10/12/2026",
      time: "12:00",
      items: [
        { name: "اشتراك منصة التفوق — شهري", quantity: 1, price: "25000", total: "25000" },
        { name: "اشتراك سنوي مثبت الانتهاء", quantity: 1, price: "100000", total: "100000" },
        { name: "اشتراك يعتمد تاريخ الفاتورة الاحتياطي", quantity: 1, price: "25000", total: "25000" },
      ],
      subtotal: "150000",
      total: "150000",
      paid: "150000",
      paymentMethod: "نقدي",
      digitalDetails: mapped,
    });
    expect(thermalHtml).toContain("30 يوم · ينتهي في: 2027/01/01");
    expect(thermalHtml).toContain("365 يوم · ينتهي في: 2027/03/15");
    expect(thermalHtml).toContain("30 يوم · ينتهي في: 2027/01/09");
    expect(thermalHtml).toContain("رقم العملية / رمز الكرت");
    expect(thermalHtml).not.toContain("ID الكرت");

    const a4Data = invoiceDetailPrintData(
      {
        invoiceNumber: "INV-FALLBACK-A4",
        invoiceDate: "2026-12-10T09:00:00.000Z",
        status: "PAID",
        subtotal: "150000.00",
        total: "150000.00",
        paidAmount: "150000.00",
        items: [
          { id: 201, productName: "اشتراك منصة التفوق — شهري", unitName: "بطاقة", quantity: "1", unitPrice: "25000.00", total: "25000.00" },
          { id: 202, productName: "اشتراك سنوي مثبت الانتهاء", unitName: "بطاقة", quantity: "1", unitPrice: "100000.00", total: "100000.00" },
          { id: 203, productName: "اشتراك يعتمد تاريخ الفاتورة الاحتياطي", unitName: "بطاقة", quantity: "1", unitPrice: "25000.00", total: "25000.00" },
        ],
      } as never,
      null,
      mapped,
    );
    expect(a4Data.items[0]!.specText).toContain("مدة الاشتراك: 30 يوم · ينتهي في: 2027/01/01");
    expect(a4Data.items[1]!.specText).toContain("مدة الاشتراك: 365 يوم · ينتهي في: 2027/03/15");
    expect(a4Data.items[2]!.specText).toContain("مدة الاشتراك: 30 يوم · ينتهي في: 2027/01/09");
    expect(a4Data.items[0]!.specText).toContain("رقم العملية / رمز الكرت: SUB-201");

    const a4Html = buildSalesInvoiceV2Html({ ...a4Data, salesRep: "محاسب" });
    expect(a4Html).toContain("مدة الاشتراك: 30 يوم · ينتهي في: 2027/01/01");
    expect(a4Html).toContain("مدة الاشتراك: 365 يوم · ينتهي في: 2027/03/15");
    expect(a4Html).toContain("مدة الاشتراك: 30 يوم · ينتهي في: 2027/01/09");

    // طابع زمني MySQL UTC بلا لاحقة Z (مثل "2026-12-01 22:30:00") يُفسَّر كـ UTC ثابت حتى داخل متصفحات Asia/Baghdad
    expect(formatBaghdadYmd("2026-12-01 22:30:00")).toBe("2026/12/02");
    expect(computeSubscriptionExpiryBaghdad("30", "2026-12-01 22:30:00")).toBe(
      "2027/01/01",
    );
    expect(
      digitalDetailLines({
        lineName: "اشتراك رقمي نصي المدة",
        subscriptionDurationDays: "30",
        createdAt: "2026-12-01 22:30:00",
        providerReference: "SUB-SQL-UTC",
      }),
    ).toContainEqual({
      label: "مدة الاشتراك",
      value: "30 يوم · ينتهي في: 2027/01/01",
    });
  });

  it("يتراجع fetchDigitalReceiptDetails تلقائياً إلى saleDetails عند رفض printDetails إذا كانت صلاحية saleDetails متاحة", async () => {
    const fallbackRows = await fetchDigitalReceiptDetails(
      {
        printDetails: {
          fetch: async () => {
            throw new Error("FORBIDDEN");
          },
        },
        saleDetails: {
          fetch: async () => [
            {
              invoiceItemId: 701,
              offeringName: "اشتراك احتياطي بعد فشل printDetails",
              offeringType: "EDUCATIONAL_SUBSCRIPTION",
              subscriptionDurationDays: "30",
              createdAt: "2026-12-01 22:30:00",
              providerReference: "FALLBACK-701",
              fulfillmentStatus: "ISSUED",
            },
          ],
        },
      },
      {
        invoiceId: 701,
        invoiceDate: "2026-12-01T10:00:00.000Z",
        canReadDigital: true,
        canReadDigitalSaleDetails: true,
      },
    );
    expect(fallbackRows).toHaveLength(1);
    expect(fallbackRows[0]?.providerReference).toBe("FALLBACK-701");
    expect(digitalDetailLines(fallbackRows[0]!)).toContainEqual({
      label: "مدة الاشتراك",
      value: "30 يوم · ينتهي في: 2027/01/01",
    });
  });

  it("يفك ترميز الماسح الفيزيائي تحت تخطيط العربية 101 وبادئات AIM وأغلفة QR دون إفساد الرموز اللاتينية", () => {
    expect(decodeDigitalProviderReference("")).toBe("");
    expect(decodeDigitalProviderReference("   ")).toBe("");
    // تخطيط العربية 101: حروف كبيرة وصغيرة ومفاتيح ثنائية المحارف (لإ / لأ / لآ / لا) وShift+/
    expect(decodeDigitalProviderReference("ٍِ÷ِ-12345")).toBe("ASIA-12345");
    expect(decodeDigitalProviderReference("؛/لإ-99881")).toBe("PLT-99881");
    expect(decodeDigitalProviderReference("؛/")).toBe("PL");
    expect(decodeDigitalProviderReference("ؤشقي-٠٠١٢٣")).toBe("card-00123");
    expect(decodeDigitalProviderReference("لآلأ-0991122")).toBe("BG-0991122");
    // أقواس Shift تحت العربية 101 في البداية أو الوسط أو النهاية وبادئة AIM
    expect(decodeDigitalProviderReference("]}-99001")).toBe("DC-99001");
    expect(decodeDigitalProviderReference("]}[12345")).toBe("DCF12345");
    expect(decodeDigitalProviderReference("[/]99881")).toBe("FLD99881");
    expect(decodeDigitalProviderReference("[/-99881")).toBe("FL-99881");
    expect(decodeDigitalProviderReference("12345-[")).toBe("12345-F");
    expect(decodeDigitalProviderReference("]C1ASIA-12345")).toBe("ASIA-12345");
    expect(decodeDigitalProviderReference("]C1REF/2026.05")).toBe("REF/2026.05");
    expect(decodeDigitalProviderReference("\u200eREF/2026.05\u200f")).toBe(
      "REF/2026.05",
    );
    expect(decodeDigitalProviderReference("د}1ٍِ÷ِ-12345")).toBe("ASIA-12345");
    // رابط QR تحت العربية 101
    expect(
      decodeDigitalProviderReference(
        "اففحس:ظظؤشقيسزثءشةحمثزؤخةظرفقهبغظPIN-7788",
      ),
    ).toBe("PIN-7788");
    // عدم إفساد الرموز اللاتينية المشروعة (حتى بعد فك المفاتيح الفيزيائية fromPhysicalKeyCodes)
    expect(decodeDigitalProviderReference("REF/2026.05")).toBe("REF/2026.05");
    expect(
      decodeDigitalProviderReference("INV/2026.05", {
        fromPhysicalKeyCodes: true,
      }),
    ).toBe("INV/2026.05");
    expect(decodeDigitalProviderReference("REF/٢٠٢٦")).toBe("REF/2026");
  });

  it("يتحقق من شروط ظهور وتعبئة شريحة «تعبئة من الزبون المختار» في resolveSelectedCustomerStudentFill", () => {
    expect(resolveSelectedCustomerStudentFill(null)).toEqual({
      canQuickFill: false,
      studentName: "",
      studentNationalPhone: "",
    });
    expect(
      resolveSelectedCustomerStudentFill({ name: "   ", phone: "12345" }),
    ).toEqual({
      canQuickFill: false,
      studentName: "",
      studentNationalPhone: "",
    });
    // استثناء أسماء العميل النقدي الافتراضية حتى لا تلوّث سجل أسماء الطلاب
    expect(
      resolveSelectedCustomerStudentFill({ name: "عميل نقدي", phone: null }),
    ).toEqual({
      canQuickFill: false,
      studentName: "",
      studentNationalPhone: "",
    });
    expect(
      resolveSelectedCustomerStudentFill({
        name: "زبون نقدي",
        phone: "07838666999",
      }),
    ).toEqual({
      canQuickFill: true,
      studentName: "",
      studentNationalPhone: "7838666999",
    });
    // استخلاص الموبايل العراقي الصالح حتى لو سُبق بهاتف أرضي في نفس الحقل
    expect(
      resolveSelectedCustomerStudentFill({
        name: "مدرسة النور الأهلية",
        phone: "01-5551234 / 07838000017",
      }),
    ).toEqual({
      canQuickFill: true,
      studentName: "مدرسة النور الأهلية",
      studentNationalPhone: "7838000017",
    });
    expect(
      resolveSelectedCustomerStudentFill({
        name: "  زينب حيدر  ",
        phone: "07838666999",
      }),
    ).toEqual({
      canQuickFill: true,
      studentName: "زينب حيدر",
      studentNationalPhone: "7838666999",
    });
    expect(
      resolveSelectedCustomerStudentFill({
        name: "أحمد الكعبي",
        phone: "079012345",
      }),
    ).toEqual({
      canQuickFill: true,
      studentName: "أحمد الكعبي",
      studentNationalPhone: "",
    });
    expect(
      resolveSelectedCustomerStudentFill({
        name: "",
        phone: "٠٧٨٣٨٠٠٠٠١٧",
      }),
    ).toEqual({
      canQuickFill: true,
      studentName: "",
      studentNationalPhone: "7838000017",
    });
  });

  describe("فحص DOM الفعلي لمكوّني StudentDetailsDialog وDigitalCardsPickerDialog", () => {
    let dom: JSDOM;
    let createRootFn: typeof import("react-dom/client")["createRoot"];
    let host: HTMLDivElement;
    let root: Root;
    const savedGlobals = new Map<string, PropertyDescriptor | undefined>();
    const injectedKeys: string[] = [];

    beforeAll(async () => {
      dom = new JSDOM("<!doctype html><html><body></body></html>", {
        url: "http://localhost/",
      });
      const skip = new Set(["undefined", "NaN", "Infinity", "globalThis", "URL", "URLSearchParams"]);
      for (const key of Object.getOwnPropertyNames(dom.window)) {
        if (skip.has(key)) continue;
        if (
          !(key in globalThis) ||
          [
            "window",
            "document",
            "navigator",
            "Event",
            "CustomEvent",
            "EventTarget",
          ].includes(key)
        ) {
          savedGlobals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
          injectedKeys.push(key);
          Object.defineProperty(globalThis, key, {
            configurable: true,
            writable: true,
            value: (dom.window as any)[key],
          });
        }
      }
      (globalThis as any).React = React;
      (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
      ({ createRoot: createRootFn } = await import("react-dom/client"));
    });

    afterAll(() => {
      dom.window.close();
      for (const key of injectedKeys) {
        const prev = savedGlobals.get(key);
        if (prev) {
          Object.defineProperty(globalThis, key, prev);
        } else {
          delete (globalThis as any)[key];
        }
      }
      savedGlobals.clear();
    });

    beforeEach(() => {
      host = document.createElement("div");
      document.body.append(host);
      root = createRootFn(host);
      pickerMockState.cards = [];
      pickerMockState.confirmCardMock.mockReset();
      pickerMockState.validateReferenceMock.mockReset();
    });

    afterEach(() => {
      act(() => root.unmount());
      host.remove();
    });

    it("يرسم شريحة «تعبئة من الزبون المختار» عند توفر بيانات صالحة ويملأ الاسم والهاتف بلمسة واحدة دون مسح ما كتبه الكاشير", () => {
      const onConfirm = vi.fn<(s: StudentSnapshot) => void>();

      // 1) بدون زبون مختار صالح: لا تظهر الشريحة
      act(() =>
        root.render(
          React.createElement(StudentDetailsDialog, {
            open: true,
            cardName: "اشتراك أبواب",
            selectedCustomer: { name: "  ", phone: "123" },
            onCancel: () => {},
            onConfirm,
          }),
        ),
      );
      expect(
        host.querySelector('[data-testid="student-quick-fill-customer"]'),
      ).toBeNull();

      // 2) زبون مختار كامل (اسم + هاتف عراقي): لمسة واحدة تملأ الحقلين وتعتمد الاشتراك
      act(() =>
        root.render(
          React.createElement(StudentDetailsDialog, {
            open: true,
            cardName: "اشتراك أبواب",
            selectedCustomer: { name: "زينب حيدر", phone: "07838666999" },
            onCancel: () => {},
            onConfirm,
          }),
        ),
      );
      const chip = host.querySelector<HTMLButtonElement>(
        '[data-testid="student-quick-fill-customer"]',
      );
      expect(chip).not.toBeNull();
      expect(chip?.textContent).toContain("تعبئة من الزبون المختار");

      act(() => {
        chip!.click();
      });

      const inputs = host.querySelectorAll("input");
      expect(inputs[0]?.value).toBe("زينب حيدر");
      expect(inputs[1]?.value).toBe("7838666999");

      const saveBtn = Array.from(host.querySelectorAll("button")).find((b) =>
        b.textContent?.includes("حفظ وإضافة للسلة"),
      )!;
      act(() => {
        saveBtn.click();
      });
      expect(onConfirm).toHaveBeenCalledWith({
        studentName: "زينب حيدر",
        studentPhone: "+9647838666999",
      });

      // 3) زبون بهاتف فقط: يحافظ على اسم الطالب المكتوب يدوياً ولا يمسحه
      const setInputValue = Object.getOwnPropertyDescriptor(
        window.HTMLInputElement.prototype,
        "value",
      )!.set!;
      act(() =>
        root.render(
          React.createElement(StudentDetailsDialog, {
            open: true,
            cardName: "اشتراك أبواب",
            selectedCustomer: { name: "", phone: "07838000017" },
            onCancel: () => {},
            onConfirm,
          }),
        ),
      );
      const partialInputs = host.querySelectorAll("input");
      act(() => {
        setInputValue.call(partialInputs[0], "ابن الزبون محمد");
        partialInputs[0]!.dispatchEvent(new Event("input", { bubbles: true }));
      });
      act(() => {
        host
          .querySelector<HTMLButtonElement>(
            '[data-testid="student-quick-fill-customer"]',
          )!
          .click();
      });
      expect(partialInputs[0]?.value).toBe("ابن الزبون محمد");
      expect(partialInputs[1]?.value).toBe("7838000017");
    });

    it("يمرر selectedCustomer من DigitalCardsPickerDialog إلى StudentDetailsDialog ويفك مسح الباركود العربي 101 في حقل المرجع (ومضة HID، لصق، Blur، Enter)", async () => {
      const eduCard = {
        offeringId: 501,
        providerId: 77,
        providerName: "منصة التفوق",
        name: "اشتراك شهري سادس",
        offeringType: "EDUCATIONAL_SUBSCRIPTION",
        faceValue: null,
        subscriptionDurationDays: 30,
        sellPrice: "25000.00",
        requiresStudentData: true,
        isFavorite: true,
        displayOrder: 1,
        availability: "READY",
        available: true,
        referencePolicy: "REQUIRED",
        imageUrl: null,
      };
      pickerMockState.cards = [eduCard];
      pickerMockState.confirmCardMock.mockResolvedValue(eduCard);
      pickerMockState.validateReferenceMock.mockImplementation(
        async ({ providerReference }: { providerReference: string }) => ({
          providerReference,
        }),
      );

      const onPickBasket = vi.fn<(b: DigitalBasketCapture) => void>();
      const setInputValue = Object.getOwnPropertyDescriptor(
        window.HTMLInputElement.prototype,
        "value",
      )!.set!;

      act(() =>
        root.render(
          React.createElement(DigitalCardsPickerDialog, {
            open: true,
            branchId: 1,
            offline: false,
            onClose: () => {},
            onPickBasket,
            selectedCustomer: { name: "علي رضا", phone: "07838666999" },
          }),
        ),
      );

      // النقر على «إضافة» يفتح StudentDetailsDialog مع شريحة الزبون المختار الممرّرة
      const addCardBtn = Array.from(host.querySelectorAll("button")).find(
        (b) => b.textContent === "إضافة",
      )!;
      act(() => {
        addCardBtn.click();
      });

      const quickFillBtn = host.querySelector<HTMLButtonElement>(
        '[data-testid="student-quick-fill-customer"]',
      );
      expect(quickFillBtn).not.toBeNull();
      act(() => {
        quickFillBtn!.click();
      });
      const confirmStudentBtn = Array.from(
        host.querySelectorAll("button"),
      ).find((b) => b.textContent?.includes("حفظ وإضافة للسلة"))!;
      act(() => {
        confirmStudentBtn.click();
      });

      const refInput = host.querySelector<HTMLInputElement>(
        'input[placeholder*="رقم العملية الخارجية"]',
      )!;
      expect(refInput).not.toBeNull();

      // أ) فحص اللصق (Paste) تحت تخطيط العربية 101
      act(() => {
        const pasteEv = new Event("paste", {
          bubbles: true,
          cancelable: true,
        }) as ClipboardEvent;
        Object.defineProperty(pasteEv, "clipboardData", {
          value: { getData: () => "لآلأ-0991122" },
        });
        refInput.dispatchEvent(pasteEv);
      });
      expect(refInput.value).toBe("BG-0991122");

      // ب) فحص الخروج من الحقل (Blur) بعد إدخال بطيء بتخطيط العربية 101
      act(() => {
        setInputValue.call(refInput, "؛/");
        refInput.dispatchEvent(new Event("input", { bubbles: true }));
      });
      expect(refInput.value).toBe("؛/");
      act(() => {
        refInput.dispatchEvent(new FocusEvent("blur", { bubbles: true }));
        refInput.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
      });
      expect(refInput.value).toBe("PL");

      // ب-2) فحص ومضة ماسح لاسلكي بسرعة 40ms/مفتاح مع مفتاح ثنائي المحرف (؛/لإ-99881 => PLT-99881)
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-12-29T12:00:00Z"));
      try {
        act(() => {
          setInputValue.call(refInput, "");
          refInput.dispatchEvent(new Event("input", { bubbles: true }));
        });
        const wirelessKeys: Array<{ code: string; key: string; shiftKey?: boolean }> = [
          { code: "KeyP", key: "؛", shiftKey: true },
          { code: "KeyL", key: "/", shiftKey: true },
          { code: "KeyT", key: "لإ", shiftKey: true },
          { code: "Minus", key: "-" },
          { code: "Digit9", key: "9" },
          { code: "Digit9", key: "9" },
          { code: "Digit8", key: "8" },
          { code: "Digit8", key: "8" },
          { code: "Digit1", key: "1" },
        ];
        act(() => {
          for (const k of wirelessKeys) {
            const ev = new KeyboardEvent("keydown", {
              bubbles: true,
              cancelable: true,
              code: k.code,
              key: k.key,
              shiftKey: Boolean(k.shiftKey),
            });
            refInput.dispatchEvent(ev);
            if (!ev.defaultPrevented) {
              setInputValue.call(refInput, refInput.value + k.key);
              refInput.dispatchEvent(new Event("input", { bubbles: true }));
            }
            vi.advanceTimersByTime(40);
          }
          // استقرار الومضة بدون ضغط Enter حتى نتحقق من فك الترميز قبل الإرسال
          vi.advanceTimersByTime(600);
        });
        expect(refInput.value).toBe("PLT-99881");

        // ب-3) ومضة ماسح لاسلكي 40ms/مفتاح بأقواس Shift فقط ([/]99881 => FLD99881) دون حرف عربي صريح
        act(() => {
          setInputValue.call(refInput, "");
          refInput.dispatchEvent(new Event("input", { bubbles: true }));
        });
        const bracketWirelessKeys: Array<{
          code: string;
          key: string;
          shiftKey?: boolean;
        }> = [
          { code: "KeyF", key: "[", shiftKey: true },
          { code: "KeyL", key: "/", shiftKey: true },
          { code: "KeyD", key: "]", shiftKey: true },
          { code: "Digit9", key: "9" },
          { code: "Digit9", key: "9" },
          { code: "Digit8", key: "8" },
          { code: "Digit8", key: "8" },
          { code: "Digit1", key: "1" },
        ];
        act(() => {
          for (const k of bracketWirelessKeys) {
            const ev = new KeyboardEvent("keydown", {
              bubbles: true,
              cancelable: true,
              code: k.code,
              key: k.key,
              shiftKey: Boolean(k.shiftKey),
            });
            refInput.dispatchEvent(ev);
            if (!ev.defaultPrevented) {
              setInputValue.call(refInput, refInput.value + k.key);
              refInput.dispatchEvent(new Event("input", { bubbles: true }));
            }
            vi.advanceTimersByTime(40);
          }
          vi.advanceTimersByTime(400);
        });
        expect(refInput.value).toBe("FLD99881");

        // ب-4) الحفاظ على بادئة مكتوبة («ZAIN-») عند كتابة أرقام سريعة أو مسح لاحقة («123456» بسرعة 80ms)
        act(() => {
          setInputValue.call(refInput, "ZAIN-");
          refInput.dispatchEvent(new Event("input", { bubbles: true }));
        });
        act(() => {
          for (const d of ["1", "2", "3", "4", "5", "6"]) {
            const ev = new KeyboardEvent("keydown", {
              bubbles: true,
              cancelable: true,
              code: `Digit${d}`,
              key: d,
            });
            refInput.dispatchEvent(ev);
            if (!ev.defaultPrevented) {
              setInputValue.call(refInput, refInput.value + d);
              refInput.dispatchEvent(new Event("input", { bubbles: true }));
            }
            vi.advanceTimersByTime(80);
          }
          vi.advanceTimersByTime(400);
        });
        expect(refInput.value).toBe("ZAIN-123456");

        // ب-5) مسح باركود يحتوي على `/` و`.` (INV/2026.05) عبر المفاتيح الفيزيائية Slash وPeriod تحت العربية 101 دون تشويهه إلى INVL2026>05
        act(() => {
          setInputValue.call(refInput, "");
          refInput.dispatchEvent(new Event("input", { bubbles: true }));
        });
        const slashDotBurst: Array<{
          code: string;
          key: string;
          shiftKey?: boolean;
        }> = [
          { code: "KeyI", key: "÷", shiftKey: true },
          { code: "KeyN", key: "آ", shiftKey: true },
          { code: "KeyV", key: "{", shiftKey: true },
          { code: "Slash", key: "ظ" },
          { code: "Digit2", key: "2" },
          { code: "Digit0", key: "0" },
          { code: "Digit2", key: "2" },
          { code: "Digit6", key: "6" },
          { code: "Period", key: "ز" },
          { code: "Digit0", key: "0" },
          { code: "Digit5", key: "5" },
        ];
        act(() => {
          for (const k of slashDotBurst) {
            const ev = new KeyboardEvent("keydown", {
              bubbles: true,
              cancelable: true,
              code: k.code,
              key: k.key,
              shiftKey: Boolean(k.shiftKey),
            });
            refInput.dispatchEvent(ev);
            if (!ev.defaultPrevented) {
              setInputValue.call(refInput, refInput.value + k.key);
              refInput.dispatchEvent(new Event("input", { bubbles: true }));
            }
            vi.advanceTimersByTime(10);
          }
          // النقر/الخروج من الحقل قبل انتهاء مهلة 320ms يفرّغ الومضة فوراً ويبقي زر الإضافة مفعّلاً
          const submitBasketBtn = Array.from(
            host.querySelectorAll("button"),
          ).find((b) => b.textContent?.includes("إضافة السلة إلى الفاتورة"))!;
          expect(submitBasketBtn.disabled).toBe(false);
          refInput.dispatchEvent(new FocusEvent("blur", { bubbles: true }));
          refInput.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
        });
        expect(refInput.value).toBe("INV/2026.05");
      } finally {
        vi.useRealTimers();
      }

      // ج) فحص ومضة الماسح الفيزيائي HID تحت تخطيط العربية 101 + Enter لإضافة السلة
      act(() => {
        setInputValue.call(refInput, "");
        refInput.dispatchEvent(new Event("input", { bubbles: true }));
      });
      const burst: Array<{ code: string; key: string; shiftKey?: boolean }> = [
        { code: "KeyA", key: "ِ", shiftKey: true },
        { code: "KeyS", key: "ٍ", shiftKey: true },
        { code: "KeyI", key: "÷", shiftKey: true },
        { code: "KeyA", key: "ِ", shiftKey: true },
        { code: "Minus", key: "-" },
        { code: "Digit7", key: "٧" },
        { code: "Digit7", key: "٧" },
        { code: "Digit8", key: "٨" },
        { code: "Digit8", key: "٨" },
        { code: "Digit9", key: "٩" },
      ];
      await act(async () => {
        for (const k of burst) {
          refInput.dispatchEvent(
            new KeyboardEvent("keydown", {
              bubbles: true,
              cancelable: true,
              code: k.code,
              key: k.key,
              shiftKey: Boolean(k.shiftKey),
            }),
          );
        }
        refInput.dispatchEvent(
          new KeyboardEvent("keydown", {
            bubbles: true,
            cancelable: true,
            code: "Enter",
            key: "Enter",
          }),
        );
      });

      expect(refInput.value).toBe("ASIA-77889");
      expect(pickerMockState.validateReferenceMock).toHaveBeenCalledWith({
        branchId: 1,
        offeringId: 501,
        providerReference: "ASIA-77889",
      });
      expect(onPickBasket).toHaveBeenCalledTimes(1);
      expect(onPickBasket.mock.calls[0]![0].providerReference).toBe(
        "ASIA-77889",
      );
      expect(onPickBasket.mock.calls[0]![0].lines[0]?.student).toEqual({
        studentName: "علي رضا",
        studentPhone: "+9647838666999",
      });
    });
  });
});
