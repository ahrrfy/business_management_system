import { afterEach, describe, expect, it } from "vitest";
import { defaultPrintDesignConfig } from "@shared/printDesignConfig";
import { getActivePrintDesign, setActivePrintDesign, withTemporaryPrintDesign } from "./printDesignStore";
import { buildBrowserReceiptHtml } from "./receiptLayoutHtml";
import { buildSalesInvoiceV2Html } from "./printTemplatesV2";

describe("Print Canvas -> Live Print Engines (Real 1:1 WYSIWYG Verification)", () => {
  afterEach(() => {
    setActivePrintDesign(defaultPrintDesignConfig(), { broadcast: false });
  });

  it("يطبق تعديلات الكانفاس الحراري بالكامل على buildBrowserReceiptHtml (العنوان، 58مم، الترتيب، التذييل، المكوّن المخصّص)", () => {
    const def = defaultPrintDesignConfig();
    const reorderedBlocks = [
      def.thermal80.blocks[0]!, // brand_header
      def.thermal80.blocks[2]!, // meta_grid (moved before barcode!)
      def.thermal80.blocks[1]!, // doc_barcode
      {
        id: "promo_live",
        kind: "custom_promo" as const,
        label: "شريط عرض",
        visible: true,
        align: "center" as const,
        text: "خصم الصيف الحقيقي 15%",
        fontSize: 12,
        fontWeight: "extrabold" as const,
      },
      ...def.thermal80.blocks.slice(3),
    ];

    setActivePrintDesign(
      {
        ...def,
        thermal80: {
          ...def.thermal80,
          paperWidthMm: 58,
          primaryTitle: "مكتبة العربية — فرع المنصور",
          logoSize: 100,
          showUnitCol: false,
          showPhones: false,
          footerNote: "تذييل حراري مخصص 100%",
          returnPolicyText: "سياسة استبدال جديدة 7 أيام",
          blocks: reorderedBlocks,
        },
      },
      { broadcast: false },
    );

    const html = buildBrowserReceiptHtml({
      receiptNumber: "INV-999",
      date: "2026-12-23",
      time: "19:30",
      cashierName: "أحمد",
      items: [{ name: "دفتر 200 ورقة", unitName: "دفتر", quantity: 2, price: 3000, total: 6000 }],
      subtotal: 6000,
      total: 6000,
      paid: 6000,
    });

    expect(html).toContain("مكتبة العربية — فرع المنصور");
    expect(html).toContain("max-width:52mm");
    expect(html).toContain("size:58mm auto");
    expect(html).toContain("خصم الصيف الحقيقي 15%");
    expect(html).toContain("تذييل حراري مخصص 100%");
    expect(html).toContain("سياسة استبدال جديدة 7 أيام");
    expect(html).not.toContain("07838666999");
    expect(html).not.toContain(`>${def.thermal80.tableColLabels.unit}<`);
    // التحقق من أن meta_grid ظهر فعلياً قبل doc_barcode وأن promo_live ظهر قبل items_table
    expect(html.indexOf('data-print-block="meta_grid"')).toBeLessThan(html.indexOf('data-print-block="doc_barcode"'));
    expect(html.indexOf("خصم الصيف الحقيقي 15%")).toBeLessThan(html.indexOf('data-print-block="items_table"'));
  });

  it("يطبق تعديلات كانفاس A4 بالكامل على buildSalesInvoiceV2Html (الأعمدة، التفقيط، التواقيع، المكوّن المخصّص، التذييل)", () => {
    const def = defaultPrintDesignConfig();
    setActivePrintDesign(
      {
        ...def,
        a4: {
          ...def.a4,
          primaryTitle: "مكتبة العربية الرسمية",
          showUnitCol: false,
          showTafqeet: false,
          footerNote: "تذييل A4 رسمي مخصص",
          blocks: [
            ...def.a4.blocks.map((b) => (b.kind === "signatures" ? { ...b, visible: false } : b)),
            {
              id: "note_a4",
              kind: "custom_note",
              label: "ملاحظة A4",
              visible: true,
              align: "right",
              text: "ملاحظة رسمية مضافة من الكانفاس",
            },
          ],
        },
      },
      { broadcast: false },
    );

    const html = buildSalesInvoiceV2Html({
      invoiceNumber: "INV-A4-777",
      invoiceDate: "2026-12-23",
      customerName: "شركة النور",
      items: [{ productName: "رزمة ورق A4", unitName: "رزمة", quantity: 5, unitPrice: 6000, total: 30000 }],
      subtotal: 30000,
      total: 30000,
      paidAmount: 30000,
      remainingAmount: 0,
    });

    expect(html).toContain("مكتبة العربية الرسمية");
    expect(html).toContain("تذييل A4 رسمي مخصص");
    expect(html).toContain("ملاحظة رسمية مضافة من الكانفاس");
    expect(html).not.toContain("توقيع المستلم");
    expect(html).not.toContain("فقط ثلاثون ألف");
  });

  it("يرسم المعاينة المؤقتة بتصميم المسودة دون استبدال التصميم المعتمد أو الحفظ في localStorage", () => {
    const def = defaultPrintDesignConfig();
    const approved = setActivePrintDesign(
      { ...def, thermal80: { ...def.thermal80, primaryTitle: "التصميم المعتمد الأصلي" } },
      { broadcast: false },
    );
    const draft = {
      ...def,
      thermal80: { ...def.thermal80, primaryTitle: "مسودة معاينة غير محفوظة" },
    };
    const previewHtml = withTemporaryPrintDesign(draft, () =>
      buildBrowserReceiptHtml({
        receiptNumber: "INV-PREVIEW",
        date: "2026-12-23",
        time: "20:00",
        cashierName: "أحمد",
        items: [{ name: "قلم", unitName: "قطعة", quantity: 1, price: 1000, total: 1000 }],
        subtotal: 1000,
        total: 1000,
        paid: 1000,
      }),
    );
    expect(previewHtml).toContain("مسودة معاينة غير محفوظة");
    expect(getActivePrintDesign().thermal80.primaryTitle).toBe(approved.thermal80.primaryTitle);
  });
});
