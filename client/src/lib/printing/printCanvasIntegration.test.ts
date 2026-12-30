import { afterEach, describe, expect, it } from "vitest";
import { defaultPrintDesignConfig } from "@shared/printDesignConfig";
import { renderRichFlowBlockHtml, resolvePresetBlockDefaults } from "./customPrintBlocksHtml";
import { getActivePrintDesign, setActivePrintDesign, withTemporaryPrintDesign } from "./printDesignStore";
import { buildBrowserReceiptHtml } from "./receiptLayoutHtml";
import { buildWorkOrderReceiptHtml } from "./docs/browserReceipts";
import {
  buildPurchaseInvoiceV2Html,
  buildSalesInvoiceV2Html,
  buildStatementV2Html,
  buildVoucherV2Html,
} from "./printTemplatesV2";
import {
  canConsumePosScanHref,
  isDockSearchResultFresh,
  resolveDockProductHit,
} from "@/components/dashboard/MacCommandDock";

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

  it("يحجب المتغيرات والشروط المالية مثل {{total}} و is_credit و total_gte عند طباعة أمر شغل بلا أسعار (hideFinancials)", () => {
    const def = defaultPrintDesignConfig();
    setActivePrintDesign(
      {
        ...def,
        workOrder80: {
          ...def.workOrder80,
          paperWidthMm: 58,
          footerNote: "مرجع الإجمالي: {{total}}",
          floatingElements: [
            {
              id: "fl_price_leak",
              type: "text",
              label: "نص عائم",
              text: "سعر الطلب {{total}}",
              xPct: 10,
              yPx: 30,
              widthPx: 140,
              heightPx: 28,
              rotation: 0,
              opacity: 100,
              zIndex: 5,
            },
          ],
          blocks: [
            ...def.workOrder80.blocks,
            {
              id: "blk_uncond",
              kind: "custom_note",
              label: "ملاحظة",
              visible: true,
              align: "center",
              text: "المبلغ {{total}}",
            },
            {
              id: "blk_credit_only",
              kind: "custom_promo",
              label: "شرط آجل",
              visible: true,
              align: "center",
              condition: { type: "is_credit" },
              text: "كتلة شرطية للآجل 987654",
            },
            {
              id: "blk_total_gte",
              kind: "custom_promo",
              label: "شرط حد أدنى",
              visible: true,
              align: "center",
              condition: { type: "total_gte", threshold: 0 },
              text: "كتلة شرطية للإجمالي 654321",
            },
          ],
        },
      },
      { broadcast: false },
    );

    const html = buildWorkOrderReceiptHtml({
      orderNumber: "WO-HIDE-77",
      orderDate: "2026-12-26",
      customerName: "زيد",
      jobTitle: "تجليد كتب",
      quantity: 10,
      total: 175000,
      paidUpfront: 25000,
      balanceDue: 150000,
      hideFinancials: true,
    });

    expect(html).toContain("size:58mm auto");
    expect(html).toContain("بطاقة تشغيل ورشة — بلا أسعار");
    expect(html).toContain("مرجع الإجمالي: —");
    expect(html).not.toContain("175,000");
    expect(html).not.toContain("175000");
    expect(html).not.toContain("150,000");
    expect(html).not.toContain("25,000");
    expect(html).not.toContain("987654");
    expect(html).not.toContain("654321");
  });

  it("يفصل ترويسة وتذييل وهوامش وخطوط purchaseA4 و voucherA4 و statementA4 عن تصميم مبيعات a4", () => {
    const def = defaultPrintDesignConfig();
    setActivePrintDesign(
      {
        ...def,
        a4: {
          ...def.a4,
          primaryTitle: "عنوان مبيعات A4 فقط",
          footerNote: "تذييل مبيعات A4 فقط",
          customCss: ".sales-only-marker { color: #111; }",
        },
        purchaseA4: {
          ...def.purchaseA4,
          primaryTitle: "عنوان المشتريات المستقل",
          footerNote: "تذييل المشتريات المستقل",
          fontFamily: "ibm",
          customCss: ".purchase-only-marker { color: #222; }",
        },
        voucherA4: {
          ...def.voucherA4,
          primaryTitle: "عنوان السندات المستقل",
          footerNote: "تذييل السندات المستقل",
          customCss: ".voucher-only-marker { color: #333; }",
        },
        statementA4: {
          ...def.statementA4,
          primaryTitle: "عنوان كشف الحساب المستقل",
          footerNote: "تذييل كشف الحساب المستقل",
          customCss: ".statement-only-marker { color: #444; }",
        },
      },
      { broadcast: false },
    );

    const poHtml = buildPurchaseInvoiceV2Html({
      invoiceNumber: "PO-101",
      invoiceDate: "2026-12-26",
      supplierName: "مورد الورق",
      items: [{ productName: "ورق A4", quantity: 10, unitPrice: 5000, total: 50000 }],
      subtotal: 50000,
      total: 50000,
    });
    expect(poHtml).toContain("عنوان المشتريات المستقل");
    expect(poHtml).toContain("تذييل المشتريات المستقل");
    expect(poHtml).toContain("purchase-only-marker");
    expect(poHtml).toContain("IBM Plex Sans Arabic");
    expect(poHtml).not.toContain("عنوان مبيعات A4 فقط");
    expect(poHtml).not.toContain("تذييل مبيعات A4 فقط");
    expect(poHtml).not.toContain("sales-only-marker");

    const voucherHtml = buildVoucherV2Html({
      direction: "IN",
      partyType: "CUSTOMER",
      voucherNumber: "RV-202",
      voucherDate: "2026-12-26",
      partyName: "عميل الجملة",
      partyTypeLabel: "عميل",
      paymentMethodLabel: "نقدي",
      description: "دفعة حساب",
      amount: 100000,
    });
    expect(voucherHtml).toContain("عنوان السندات المستقل");
    expect(voucherHtml).toContain("تذييل السندات المستقل");
    expect(voucherHtml).toContain("voucher-only-marker");
    expect(voucherHtml).not.toContain("عنوان مبيعات A4 فقط");
    expect(voucherHtml).not.toContain("sales-only-marker");

    const statementHtml = buildStatementV2Html({
      partyKind: "customer",
      partyName: "عميل الكشف",
      periodLabel: "2026-12",
      openingBalance: 0,
      closingBalance: 50000,
      totalDebit: 50000,
      totalCredit: 0,
      transactionsCount: 1,
      transactions: [
        {
          date: "2026-12-26",
          ref: "INV-1",
          description: "فاتورة",
          debit: 50000,
          credit: 0,
          balance: 50000,
          typeLabel: "بيع",
          details: "تفصيل فاتورة",
        },
      ],
    });
    expect(statementHtml).toContain("عنوان كشف الحساب المستقل");
    expect(statementHtml).toContain("تذييل كشف الحساب المستقل");
    expect(statementHtml).toContain("statement-only-marker");
    expect(statementHtml).not.toContain("عنوان مبيعات A4 فقط");
    expect(statementHtml).not.toContain("تذييل مبيعات A4 فقط");
    expect(statementHtml).not.toContain("sales-only-marker");
  });

  it("يمنع البيع التلقائي في شريط ماك عندما تكون نتائج البحث قديمة (debounce أو placeholderData)", () => {
    expect(
      isDockSearchResultFresh({
        trimmedQuery: "6291002",
        debouncedQuery: "6291001",
        isPlaceholderData: false,
        isLoading: false,
        isError: false,
        hasData: true,
      }),
    ).toBe(false);
    expect(
      isDockSearchResultFresh({
        trimmedQuery: "6291002",
        debouncedQuery: "6291002",
        isPlaceholderData: true,
        isLoading: false,
        isError: false,
        hasData: true,
      }),
    ).toBe(false);
    expect(
      isDockSearchResultFresh({
        trimmedQuery: "6291002",
        debouncedQuery: "6291002",
        isPlaceholderData: false,
        isLoading: false,
        isError: false,
        hasData: true,
      }),
    ).toBe(true);
  });

  it("يصيّر العناصر الحرة 2D والمكوّنات المخصّصة في سندات القبض/الدفع وكشف الحساب A4", () => {
    const def = defaultPrintDesignConfig();
    const sampleSigDataUrl = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    setActivePrintDesign(
      {
        ...def,
        voucherA4: {
          ...def.voucherA4,
          floatingElements: [
            {
              id: "v_sig_img",
              type: "image",
              label: "توقيع المدير",
              imageDataUrl: sampleSigDataUrl,
              xPct: 12,
              yPx: 420,
              widthPx: 96,
              heightPx: 44,
              rotation: 0,
              opacity: 100,
              zIndex: 4,
            },
            {
              id: "v_stamp",
              type: "stamp",
              label: "ختم الصندوق",
              text: "مقبوض {{invoiceNumber}}",
              xPct: 68,
              yPx: 390,
              widthPx: 110,
              heightPx: 48,
              rotation: -12,
              opacity: 92,
              zIndex: 5,
            },
          ],
          blocks: [
            ...def.voucherA4.blocks,
            {
              id: "v_note_custom",
              kind: "custom_note",
              label: "ملاحظة سند",
              visible: true,
              align: "center",
              text: "قيمة السند المعتمدة: {{total}}",
            },
          ],
        },
        statementA4: {
          ...def.statementA4,
          floatingElements: [
            {
              id: "st_qr",
              type: "qr",
              label: "رمز مطابقة",
              text: "https://alarabiya.online/store/",
              xPct: 8,
              yPx: 500,
              widthPx: 64,
              heightPx: 64,
              rotation: 0,
              opacity: 100,
              zIndex: 6,
            },
            {
              id: "st_txt",
              type: "text",
              label: "نص ختم الكشف",
              text: "رصيد {{customerName}} = {{total}}",
              xPct: 50,
              yPx: 515,
              widthPx: 180,
              heightPx: 36,
              rotation: 0,
              opacity: 95,
              zIndex: 7,
            },
          ],
          blocks: [
            ...def.statementA4.blocks,
            {
              id: "st_terms_custom",
              kind: "custom_note",
              label: "شرط مطابقة",
              visible: true,
              align: "right",
              text: "يُعدّ الكشف مطابقاً بعد 7 أيام من تاريخ {{date}}",
            },
          ],
        },
      },
      { broadcast: false },
    );

    const voucherHtml = buildVoucherV2Html({
      direction: "IN",
      partyType: "CUSTOMER",
      voucherNumber: "RV-909",
      voucherDate: "2026-12-26",
      partyName: "شركة النور",
      partyTypeLabel: "عميل",
      paymentMethodLabel: "نقدي",
      description: "تسديد دفعة",
      amount: 250000,
    });
    expect(voucherHtml).toContain('data-floating-el="v_sig_img"');
    expect(voucherHtml).toContain(sampleSigDataUrl);
    expect(voucherHtml).toContain('data-floating-el="v_stamp"');
    expect(voucherHtml).toContain("مقبوض RV-909");
    expect(voucherHtml).toContain("قيمة السند المعتمدة: 250,000 د.ع");

    const statementHtml = buildStatementV2Html({
      partyKind: "customer",
      partyName: "مكتبة الرافدين",
      periodLabel: "2026-12",
      printRequestedAt: "2026-12-26",
      openingBalance: 0,
      closingBalance: 125000,
      totalDebit: 125000,
      totalCredit: 0,
      transactionsCount: 1,
      transactions: [
        {
          date: "2026-12-26",
          ref: "INV-88",
          description: "فاتورة مبيعات",
          debit: 125000,
          credit: 0,
          balance: 125000,
          typeLabel: "بيع",
          details: "تفصيل بنود",
        },
      ],
    });
    expect(statementHtml).toContain('data-floating-el="st_qr"');
    expect(statementHtml).toContain('data-floating-el="st_txt"');
    expect(statementHtml).toContain("رصيد مكتبة الرافدين = 125,000 د.ع");
    expect(statementHtml).toContain("يُعدّ الكشف مطابقاً بعد 7 أيام من تاريخ 2026-12-26");
  });

  it("يقصر تمرير مسحات شريط ماك على محطة كاشير التجزئة ويميّز مطابقة SKU عن الباركود الفعلي", () => {
    expect(canConsumePosScanHref("/pos")).toBe(true);
    expect(canConsumePosScanHref("/pos?mode=RETAIL")).toBe(true);
    expect(canConsumePosScanHref("/pos?mode=PRINT_SERVICES")).toBe(false);
    expect(canConsumePosScanHref("/pos?mode=RECEPTION")).toBe(false);
    expect(canConsumePosScanHref("")).toBe(false);

    // مطابقة SKU رقمي مكوّن من 8–14 خانة في meta لا يجوز تصنيفها كباركود قابل للبيع في الكاشير
    expect(
      resolveDockProductHit({
        meta: "الرصيد: 12 · 12345678",
        barcode: null,
      }),
    ).toEqual({
      price: null,
      stock: "الرصيد: 12",
      barcode: null,
    });

    // مطابقة باركود موثّقة خادمياً تُمرّر الباركود والسعر والرصيد بدقة
    expect(
      resolveDockProductHit({
        meta: "2,500 د.ع · الرصيد: 40 · 6291041500213",
        barcode: "6291041500213",
      }),
    ).toEqual({
      price: "2,500 د.ع",
      stock: "الرصيد: 40",
      barcode: "6291041500213",
    });
  });

  it("يطبق خصائص التنسيق الكاملة في renderRichFlowBlockHtml على جميع الأسطح ويعيد افتراضيات المكوّنات الجاهزة", () => {
    const def = defaultPrintDesignConfig();
    const preset = resolvePresetBlockDefaults("terms_box");
    expect(preset?.defaultTitle).toBeTruthy();

    const blk = {
      id: "styled_note",
      kind: "custom_note" as const,
      label: "ملاحظة",
      visible: true,
      align: "center" as const,
      text: "اختبار تنسيق {{invoiceNumber}}",
      textColor: "#112233",
      paddingTop: 9,
      paddingBottom: 11,
      paddingX: 13,
      borderWidth: 2,
      italic: true,
      underline: true,
      dividerTop: "dashed" as const,
      dividerBottom: "double" as const,
    };
    const ctx = { invoiceNumber: "INV-55" };
    for (const s of ["a4", "thermal80", "workOrder80", "shiftClose80"] as const) {
      const html = renderRichFlowBlockHtml(blk, def.a4, ctx, s);
      expect(html).toContain("اختبار تنسيق INV-55");
      expect(html).toContain("color:#112233");
      expect(html).toContain("padding-top:9px");
      expect(html).toContain("padding-bottom:11px");
      expect(html).toContain("padding-inline:13px");
      expect(html).toContain("border:2px");
      expect(html).toContain("font-style:italic");
      expect(html).toContain("text-decoration:underline");
      expect(html).toContain("border-top:");
      expect(html).toContain("border-bottom:");
    }
  });
});
