import { describe, expect, it } from "vitest";
import {
  defaultPrintDesignConfig,
  enforcePrintDesignLocks,
  resolvePrintDesignConfig,
  sanitizeCustomPrintCss,
} from "./printDesignConfig";

describe("printDesignConfig", () => {
  it("يجعل «مكتبة العربية» العنوان الرئيسي المتصدّر افتراضياً للفواتير الحرارية وA4", () => {
    const def = defaultPrintDesignConfig();
    expect(def.thermal80.primaryTitle).toBe("مكتبة العربية");
    expect(def.thermal80.primaryTitleSize).toBeGreaterThan(def.thermal80.legalCompanySize);
    expect(def.a4.primaryTitle).toBe("مكتبة العربية");
    expect(def.a4.primaryTitleSize).toBeGreaterThan(def.a4.legalCompanySize);
  });

  it("يحمي الكتل المحاسبية الإلزامية من الإخفاء حتى عند تمرير visible=false", () => {
    const def = defaultPrintDesignConfig();
    const tampered = {
      ...def,
      thermal80: {
        ...def.thermal80,
        blocks: def.thermal80.blocks.map((b) => ({ ...b, visible: false })),
      },
    };
    const locked = enforcePrintDesignLocks(tampered);
    const byKind = Object.fromEntries(locked.thermal80.blocks.map((b) => [b.kind, b.visible]));
    expect(byKind.items_table).toBe(true);
    expect(byKind.totals_box).toBe(true);
    expect(byKind.qr_verify).toBe(true);
    expect(byKind.doc_barcode).toBe(false);
  });

  it("يسقط بأمان إلى التصميم القياسي عند تمرير بيانات تالفة", () => {
    const res = resolvePrintDesignConfig({ broken: true });
    expect(res.thermal80.primaryTitle).toBe("مكتبة العربية");
    expect(res.a4.blocks.length).toBeGreaterThanOrEqual(3);
  });

  it("يحفظ إعدادات الورقة بالمليمتر (58/80/210) والهوامش وتنسيق الكتل ضمن الحدود الآمنة", () => {
    const def = defaultPrintDesignConfig();
    const res = resolvePrintDesignConfig({
      ...def,
      thermal80: {
        ...def.thermal80,
        paperWidthMm: 58,
        marginTopMm: 99,
        marginSideMm: 2,
        lineHeight: 1.45,
        borderStyle: "dashed",
      },
    });
    expect(res.thermal80.paperWidthMm).toBe(58);
    expect(res.thermal80.marginTopMm).toBe(25);
    expect(res.thermal80.marginSideMm).toBe(2);
    expect(res.thermal80.lineHeight).toBe(1.45);
    expect(res.thermal80.borderStyle).toBe("dashed");
  });

  it("يدعم جميع الأسطح الثمانية للطباعة مع حماية الكتل الإلزامية وإعدادات افتراضية صالحة", () => {
    const def = defaultPrintDesignConfig();
    const res = resolvePrintDesignConfig({ version: 1, thermal80: def.thermal80, a4: def.a4 });
    for (const key of [
      "thermal80",
      "a4",
      "workOrder80",
      "purchaseA4",
      "barcodeLabel",
      "voucherA4",
      "statementA4",
      "shiftClose80",
    ] as const) {
      expect(res[key].primaryTitle).toBe("مكتبة العربية");
      expect(res[key].blocks.length).toBeGreaterThanOrEqual(3);
    }
    expect(res.voucherA4.paperWidthMm).toBe(210);
    expect(res.statementA4.paperWidthMm).toBe(210);
    expect(res.shiftClose80.paperWidthMm).toBe(80);
  });

  it("يحصّن customCss وصور العناصر الحرة ضد كسر وسم style وurl الخارجي وSVG والهروب المتداخل", () => {
    const css = sanitizeCustomPrintCss(
      [
        "body { color: #000; background: url(https://evil.test/a(1).png); }",
        "a<<//style><script>alert(1)<</script>",
        "<scr</script>ipt>alert(2)<</</script>/script>",
        "div { background: \\75 rl(https://evil.test/b.png); border-image: u/**/rl(https://evil.test/c.png); }",
        'p { background-image: image-set("https://evil.test/d.png" 1x); }',
        '@\\69 mport "https://evil.test/e.css"; @font-face { font-family: X; src: url(https://evil.test/f.woff2); }',
      ].join("\n"),
    );
    expect(css).not.toContain("<");
    expect(css).not.toContain(">");
    expect(css).not.toContain("\\");
    expect(css).not.toMatch(/\burl\s*\(/i);
    expect(css).not.toMatch(/image-set\s*\(/i);
    expect(css).not.toMatch(/@import|@font-face/i);

    const def = defaultPrintDesignConfig();
    const res = resolvePrintDesignConfig({
      ...def,
      savedTemplates: [
        {
          id: "tpl_all8",
          name: "قالب شامل",
          savedAt: "2026-12-25T00:00:00.000Z",
          thermal80: def.thermal80,
          a4: def.a4,
          workOrder80: { ...def.workOrder80, footerNote: "مخصص أمر شغل" },
          shiftClose80: { ...def.shiftClose80, footerNote: "مخصص إغلاق" },
        },
      ],
      thermal80: {
        ...def.thermal80,
        floatingElements: [
          {
            id: "svg1",
            type: "image",
            label: "شعار",
            xPct: 10,
            yPx: 10,
            widthPx: 60,
            heightPx: 60,
            rotation: 0,
            opacity: 100,
            zIndex: 5,
            imageDataUrl: "data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=",
          },
          {
            id: "spoof1",
            type: "image",
            label: "مزيف",
            xPct: 10,
            yPx: 10,
            widthPx: 60,
            heightPx: 60,
            rotation: 0,
            opacity: 100,
            zIndex: 5,
            imageDataUrl: "data:image/png;base64,PHN2Zz48L3N2Zz4=",
          },
        ],
      },
    });
    expect(res.thermal80.floatingElements[0]?.imageDataUrl).toBeUndefined();
    expect(res.thermal80.floatingElements[1]?.imageDataUrl).toBeUndefined();
    expect(res.savedTemplates?.[0]?.workOrder80?.footerNote).toBe("مخصص أمر شغل");
    expect(res.savedTemplates?.[0]?.shiftClose80?.footerNote).toBe("مخصص إغلاق");
  });

  it("يعيد إدراج الكتل المحاسبية الإلزامية المحذوفة (items_table, totals_box, qr_verify) عند استيراد JSON يتجاوز القفل", () => {
    const def = defaultPrintDesignConfig();
    const strippedBlocks = [
      { id: "b1", kind: "brand_header", label: "ترويسة", visible: true, align: "center" },
      { id: "b2", kind: "meta_grid", label: "بيانات", visible: true, align: "right" },
      { id: "b3", kind: "footer_contacts", label: "تذييل", visible: true, align: "center" },
    ];
    const res = resolvePrintDesignConfig({
      ...def,
      thermal80: {
        ...def.thermal80,
        blocks: strippedBlocks,
      },
      savedTemplates: [
        {
          id: "tpl_stripped",
          name: "قالب ناقص",
          savedAt: "2026-12-26T00:00:00.000Z",
          thermal80: { ...def.thermal80, blocks: strippedBlocks },
          a4: { ...def.a4, blocks: strippedBlocks },
        },
      ],
    });

    for (const mandatoryKind of ["items_table", "totals_box", "qr_verify"] as const) {
      const blk = res.thermal80.blocks.find((b) => b.kind === mandatoryKind);
      expect(blk).toBeDefined();
      expect(blk?.visible).toBe(true);
      expect(blk?.condition?.type).toBe("always");

      const tplBlk = res.savedTemplates?.[0]?.thermal80.blocks.find((b) => b.kind === mandatoryKind);
      expect(tplBlk).toBeDefined();
      expect(tplBlk?.visible).toBe(true);
    }
    // يتحقق من استعادة الترتيب الطبيعي قبل footer_contacts
    expect(res.thermal80.blocks.findIndex((b) => b.kind === "items_table")).toBeLessThan(
      res.thermal80.blocks.findIndex((b) => b.kind === "totals_box"),
    );
    expect(res.thermal80.blocks.findIndex((b) => b.kind === "totals_box")).toBeLessThan(
      res.thermal80.blocks.findIndex((b) => b.kind === "footer_contacts"),
    );
  });
});
