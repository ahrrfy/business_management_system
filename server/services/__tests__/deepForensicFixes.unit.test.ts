import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  assertSafeAttachmentUrl,
  isSafeAttachmentUrl,
  sanitizeAttachmentHref,
} from "@shared/attachmentUrl";
import { buildProductSnapshot } from "../catalog/productSnapshot";
import { snapshotToUpdateInput } from "../catalog/productVersioning";
import { receptionDuplicatePhoneForms } from "../reception/duplicateOrders";
import { buildDeliveryDispatchSlipDoc } from "../../../client/src/lib/printing/printDeliveryDispatchSlip";
import {
  buildOnlineOrderPreparationA4Html,
  buildOnlineOrderThermalDoc,
} from "../../../client/src/lib/printing/onlineOrder";
import { buildDraftTicketDoc } from "../../../client/src/lib/printing/draftTicket";

describe("Deep forensic audit regressions (38 verified fixes)", () => {
  it("blocks Stored XSS schemes and allows safe images/PDFs/https/internal paths", () => {
    for (const bad of [
      "javascript:alert(1)",
      "JAVASCRIPT:alert(1)",
      "vbscript:msgbox(1)",
      "data:text/html,<script>alert(1)</script>",
      "DATA:text/html;base64,PHNjcmlwdD4=",
      "data:image/svg+xml;base64,PHN2Zz4=",
      "http://evil.example/x.png",
      "/api/../etc/passwd",
    ]) {
      expect(sanitizeAttachmentHref(bad, { allowPdf: true })).toBeNull();
      expect(isSafeAttachmentUrl(bad, { allowPdf: true })).toBe(false);
      expect(() => assertSafeAttachmentUrl(bad, "مرفق", { allowPdf: true })).toThrow();
    }
    expect(isSafeAttachmentUrl("data:application/pdf;base64,JVBERi0=", { allowPdf: true })).toBe(true);
    expect(isSafeAttachmentUrl("data:application/pdf;base64,JVBERi0=", { allowPdf: false })).toBe(false);
    expect(isSafeAttachmentUrl("data:image/png;base64,iVBORw0KGgo=", { allowPdf: false })).toBe(true);
    expect(isSafeAttachmentUrl("/api/img/sample.webp")).toBe(true);
    expect(isSafeAttachmentUrl("https://alarabiya.online/file.pdf")).toBe(true);
  });

  it("includes legacy +96407... forms in reception duplicate phone lookup", () => {
    const forms = receptionDuplicatePhoneForms("07701234567");
    expect(forms).toContain("+9647701234567");
    expect(forms).toContain("+96407701234567");
    expect(forms).toContain("0096407701234567");
    expect(forms).toContain("96407701234567");
    expect(forms).toContain("07701234567");
    expect(forms).toContain("+٩٦٤٠٧٧٠١٢٣٤٥٦٧");
  });

  it("hides shop-borne carrier fees from customer dispatch slips and includes item summaries", () => {
    const doc = buildDeliveryDispatchSlipDoc({
      consignmentNumber: "CN-1001",
      orderNumber: "ORD-1001",
      sourceType: "ONLINE_ORDER",
      sourceId: 1001,
      partyName: "شركة سرعة بغداد",
      recipientName: "أحمد كريم",
      recipientPhone: "07701234567",
      deliveryAddress: "المنصور",
      salePrice: "25000.00",
      deposit: "0.00",
      codAmount: "25000.00",
      deliveryFee: "6500.00",
      feeCollection: "SHOP",
      items: [
        { name: "ملزمة رياضيات", quantity: 2, total: "17000.00" },
        { name: "دفتر سلك", quantity: 1, total: "8000.00" },
      ],
      dispatchedAt: new Date("2026-12-27T08:00:00Z"),
    });

    const labels = (doc.totals ?? []).map((t) => t.label);
    expect(JSON.stringify(doc.totals ?? [])).not.toContain("6,500");
    expect(doc.totals?.find((t) => t.label === "أجرة التوصيل على العميل")?.value).toBe("مجاناً (على المكتبة)");
    expect(labels).toContain("ملخّص الأصناف");
  });

  it("cleans raw English enums, adds item summary, and enforces rel=noopener noreferrer on onlineOrder prints", () => {
    const sample = {
      orderNumber: "WEB-2026-999",
      customerName: "زينب حسين",
      customerPhone: "07801234567",
      governorate: "baghdad",
      addressText: "الكاظمية",
      latitude: "33.3",
      longitude: "44.4",
      status: "PROCESSING",
      subtotal: "10000.00",
      deliveryFee: "3000.00",
      total: "13000.00",
      createdAt: new Date("2026-12-27T08:00:00Z"),
      items: [
        {
          productName: "قلم جاف",
          variantLabel: "",
          imageUrl: null,
          unitName: "قطعة",
          quantity: "3",
          unitPrice: "3333.33",
          total: "10000.00",
        },
      ],
    };
    const thermal = buildOnlineOrderThermalDoc(sample);
    const totalLabels = (thermal.totals ?? []).map((t) => t.label);
    expect(totalLabels.join(" ")).not.toContain("(COD)");
    expect(totalLabels).toContain("ملخّص الأصناف");

    const html = buildOnlineOrderPreparationA4Html(sample);
    expect(html).toContain('rel="noopener noreferrer"');
    expect(html).not.toContain("الحالة: PROCESSING");
  });

  it("includes item summary on draft ticket totals", () => {
    const doc = buildDraftTicketDoc({
      draftNumber: "DRF-2026-100",
      date: "2026-12-27 11:00",
      total: "15000.00",
      items: [{ name: "دفتر تلوين", quantity: 2, total: "15000.00" }],
    });
    expect((doc.totals ?? []).some((t) => t.label === "ملخّص الأصناف")).toBe(true);
  });

  it("preserves allowZeroMaterialsWorkOrder in product snapshot build and restore", () => {
    const doc = {
      id: 77,
      name: "خدمة تصميم",
      productType: null,
      brand: null,
      modelName: null,
      description: null,
      internalName: null,
      storeTitle: null,
      seoTitle: null,
      shortTitle: null,
      posLabel: null,
      invoiceLabel: null,
      marketingCopy: null,
      categoryId: null,
      isCustomizable: false,
      allowAutoCartRecommendations: false,
      isService: true,
      allowZeroMaterialsWorkOrder: true,
      stockUsage: null,
      allowBackorder: false,
      isBundle: false,
      isActive: true,
      showInStore: false,
      showInReception: true,
      showInPrintPos: true,
      showInQuotations: false,
      showInAdvancedSales: false,
      isConsignment: false,
      consignorId: null,
      consignorName: null,
      unitTemplate: [
        {
          unitName: "قطعة",
          conversionFactor: "1",
          isBaseUnit: true,
          isStoreSaleUnit: false,
          retail: "5000",
          wholesale: "",
          government: "",
        },
      ],
      variants: [],
      images: [],
    };
    const snap = buildProductSnapshot(doc as Parameters<typeof buildProductSnapshot>[0]);
    expect(snap.allowZeroMaterialsWorkOrder).toBe(true);
    const updateInput = snapshotToUpdateInput(snap, "restore test");
    expect(updateInput.allowZeroMaterialsWorkOrder).toBe(true);
  });

  it("verifies structural guards for Dual-Primary partition, blind-close redaction, and safe work drain", () => {
    const anomalySrc = fs.readFileSync(
      path.resolve(process.cwd(), "server/services/reports/anomalyWatch.ts"),
      "utf8",
    );
    expect(anomalySrc).toContain("PARTITION BY MOD(CAST(s.baseSeq AS SIGNED), 2)");
    expect(anomalySrc).toContain("UTC_TIMESTAMP()");
    expect(anomalySrc).not.toContain("DATE_SUB(NOW()");

    const cashAvailSrc = fs.readFileSync(
      path.resolve(process.cwd(), "server/services/cash/cashAvailability.ts"),
      "utf8",
    );
    expect(cashAvailSrc).toContain("input.redactAvailableInError !== false");

    const indexSrc = fs.readFileSync(path.resolve(process.cwd(), "server/index.ts"), "utf8");
    expect(indexSrc).toContain("await runWithWorkDrain(req, res, next)");
    expect(indexSrc).toContain("await runtimeWorkDrain.wait(Math.max(1, deadline - Date.now())).catch");

    const modalSrc = fs.readFileSync(
      path.resolve(process.cwd(), "client/src/components/pos/useModalFocus.ts"),
      "utf8",
    );
    expect(modalSrc).toContain("isInsideExternalOverlay");
  });

  it("verifies PR #1813 Codex review fixes (decision aging/IDs/truncation, write-off return cap, phone LIKE suffix)", () => {
    const extSrc = fs.readFileSync(
      path.resolve(process.cwd(), "server/services/decisions/sources/operationalExtended.ts"),
      "utf8",
    );
    expect(extSrc).not.toContain("requestedAt: scope.now");
    expect(extSrc).toContain("requestedAt: r.createdAt");
    expect(extSrc).not.toContain("id: Number(penalty.employeeId)");
    expect(extSrc).not.toContain("id: Number(contract.employeeId)");
    expect((extSrc.match(/reportScan\(/g) ?? []).length).toBeGreaterThanOrEqual(6);

    const storeCustSrc = fs.readFileSync(
      path.resolve(process.cwd(), "server/services/storeAdmin/storeCustomerService.ts"),
      "utf8",
    );
    expect(storeCustSrc).toContain("`%${phoneDigits.slice(-10)}%`");

    const schedSrc = fs.readFileSync(
      path.resolve(process.cwd(), "server/services/morningPushScheduler.ts"),
      "utf8",
    );
    expect(schedSrc).toContain("getExpiringDocumentsAlerts(365, null)");

    const queriesSrc = fs.readFileSync(
      path.resolve(process.cwd(), "server/services/reception/queries.ts"),
      "utf8",
    );
    expect(queriesSrc).toContain("`%${phoneDigits.slice(-10)}%`");
    expect(queriesSrc).toContain("${invoices.contactPhone} LIKE ${pat} ESCAPE '!'");
    expect(extSrc).toContain("hrefId: Number(penalty.employeeId)");
    expect(extSrc).toContain("hrefId: Number(contract.employeeId)");

    const commBaseSrc = fs.readFileSync(
      path.resolve(process.cwd(), "server/services/commissions/base.ts"),
      "utf8",
    );
    const clawSrc = fs.readFileSync(
      path.resolve(process.cwd(), "server/services/commissions/clawbackPosting.ts"),
      "utf8",
    );
    expect(commBaseSrc).not.toContain("WHEN ${isBadDebtWriteOff}\n          THEN ABS(${accountingEntries.amount})");
    expect(clawSrc).not.toContain("WHEN ${isBadDebtWriteOff}\n          THEN ABS(${accountingEntries.amount})");
    expect(clawSrc).toContain("isBadDebtWriteOff ? returnBase.isZero() : returnBase.lte(0)");
    expect(schedSrc).toContain("activeDocs.filter((d) => Number(d.branchId) === scopedBranch)");
    expect(schedSrc).toContain("probations.filter((p) => Number(p.branchId) === scopedBranch)");
    expect(extSrc).toContain("isNull(employeeContracts.approvedAt)");

    const dockSrc = fs.readFileSync(
      path.resolve(process.cwd(), "client/src/components/dashboard/InternalMacAutoDock.tsx"),
      "utf8",
    );
    expect(dockSrc).not.toContain("routeDomSaveBar");

    const compSrc = fs.readFileSync(
      path.resolve(process.cwd(), "client/src/lib/imageStudio/bannerCanvasCompositor.ts"),
      "utf8",
    );
    expect(compSrc).toContain("maxProducts: 5");
  });
});
