import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import * as outboxBarrel from "../offline/outbox";
import type {
  CaptureGrantCheckContext,
  DismissParkedResult,
  OfflinePayload,
  OfflinePrintSalePayload,
  OfflineReceptionPayload,
  OfflineReturnPayload,
  OfflineSaleLine,
  OfflineSalePayload,
  OutboxSummary,
  PreUpgradeOutboxAuditReport,
  PreflightSaleIntentV4,
  RecoverablePreflightIntentsResult,
  ReissueFencedSaleResult,
  ReplayApiMap,
  ReplayArgs,
  ReplayResult,
  ReplaySaleApi,
} from "../offline/outbox";
import * as printTemplatesBarrel from "../printing/printTemplates";
import "../printing/receiptLayoutHeader";
import type {
  APAgingPrintData,
  ARAgingPrintData,
  BarcodeLabelItem,
  CustomerStmtPrintData,
  DocHeaderBarcode,
  InvoicePrintData,
  ProductionDocData,
  PromoPrintSummary,
  PurchaseInvoiceV2Data,
  QuotationPrintData,
  QuotationV2Data,
  ReceiptBrowserData,
  SalesInvoiceV2Data,
  SalesReportV2Data,
  ShiftCloseData,
  ShiftOpenData,
  StatementV2Data,
  SupplierStmtPrintData,
  VoucherV2Data,
  WarehouseSlipV2Data,
  WorkOrderPrintData,
  WorkOrderV2Data,
} from "../printing/printTemplates";

const REPO_ROOT = process.cwd();

function countLines(relPath: string): number {
  const content = fs.readFileSync(path.join(REPO_ROOT, relPath), "utf8");
  return content.split(/\r?\n/).length;
}

describe("Forensic Wave 6 — Modular Barrels, Line Caps & Router Transport Purity", () => {
  it("preserves 100% of offline/outbox.ts runtime and type exports through thin barrel (< 90 lines)", () => {
    const expectedFunctions = [
      "allocateOfflineReceiptNumber",
      "assertCanCapture",
      "auditPreUpgradeOfflineOutbox",
      "clearActiveOfflineCaptureGrant",
      "clearPreflightSaleIntent",
      "dismissParkedOutboxItemClient",
      "enqueueOfflineItem",
      "enqueueOfflineReturn",
      "enqueueOfflineSale",
      "flushOutbox",
      "getDeviceCode",
      "getTabInstanceId",
      "isFencedParkedError",
      "isOfflineSaleEnabled",
      "isPreflightIntentCleared",
      "isPreflightIntentLiveInMemory",
      "listOutboxItems",
      "listRecoverablePreflightSaleIntents",
      "listUnconfirmedPreflightSaleIntents",
      "markOutboxItemSent",
      "markPreflightIntentLiveInMemory",
      "markPreflightSaleIntentUnconfirmed",
      "outboxNeedsLogin",
      "queuedTotalIQD",
      "readItemPayload",
      "readOutboxSummary",
      "readShiftOutboxSummary",
      "recordPreflightSaleIntent",
      "reissueParkedSaleItem",
      "removeResolvedOutboxItem",
      "renewLivePreflightIntentLease",
      "replayParkedWithApproval",
      "requeueParkedItem",
      "sanitizeSaleInputForPreflightPersistence",
      "setActiveOfflineCaptureGrant",
      "setOfflineSaleEnabled",
      "setSimulatedTabInstanceIdForTest",
      "simulateBrowserReloadResetInMemoryPreflightSet",
      "subscribeOutbox",
      "unmarkPreflightIntentLiveInMemory",
    ] as const;

    const expectedErrorClasses = [
      "OfflineCounterCorruptError",
      "OfflineIdentityTamperError",
      "PreflightCrossTabLockContentionError",
    ] as const;

    const expectedConstants = [
      "ENCRYPTED_SHIFT_GRANT_META_KEY",
      "LEGACY_DEVICE_CODE_META_KEY",
      "OFFLINE_CACHE_MAX_AGE_MS",
      "OFFLINE_LOCAL_ONLY_STATUS_LABEL",
      "OFFLINE_QUEUE_CAP_IQD",
      "OFFLINE_SHIFT_GRANT_TTL_MS",
      "PREFLIGHT_INTENTS_META_KEY",
      "PREFLIGHT_INTENT_IDB_KEY_PREFIX",
      "PREFLIGHT_INTENT_LS_KEY_PREFIX",
      "PREFLIGHT_LIVE_LEASE_TTL_MS",
      "PREFLIGHT_LOCK_IDB_KEY_PREFIX",
      "PREFLIGHT_LOCK_LS_KEY_PREFIX",
      "PREFLIGHT_TOMBSTONE_RETENTION_MS",
    ] as const;

    for (const fnName of expectedFunctions) {
      expect(typeof outboxBarrel[fnName], `missing function ${fnName}`).toBe("function");
    }
    for (const clsName of expectedErrorClasses) {
      expect(typeof outboxBarrel[clsName], `missing class ${clsName}`).toBe("function");
    }
    for (const constName of expectedConstants) {
      expect(outboxBarrel[constName], `missing constant ${constName}`).toBeDefined();
    }

    // Compile-time type completeness verification (17 exported types/interfaces)
    type OutboxTypeCatalog = [
      CaptureGrantCheckContext,
      DismissParkedResult,
      OfflinePayload,
      OfflinePrintSalePayload,
      OfflineReceptionPayload,
      OfflineReturnPayload,
      OfflineSaleLine,
      OfflineSalePayload,
      OutboxSummary,
      PreUpgradeOutboxAuditReport,
      PreflightSaleIntentV4,
      RecoverablePreflightIntentsResult,
      ReissueFencedSaleResult,
      ReplayApiMap,
      ReplayArgs,
      ReplayResult,
      ReplaySaleApi,
    ];
    const typeWitness: OutboxTypeCatalog | null = null;
    expect(typeWitness).toBeNull();

    expect(countLines("client/src/lib/offline/outbox.ts")).toBeLessThan(90);
  });

  it("preserves 100% of printing/printTemplates.ts runtime exports, types, and declare-module augmentations (< 70 lines)", () => {
    const expectedPrintFunctions = [
      "buildBrowserReceiptHtml",
      "buildPurchaseInvoiceV2Html",
      "buildSalesInvoiceV2Html",
      "buildShiftCloseHtml",
      "buildShiftOpenHtml",
      "printAPAging",
      "printARAging",
      "printBarcodeSheet",
      "printBrowserReceipt",
      "printBrowserWorkOrderReceipt",
      "printCustomerStmt",
      "printInvoiceA4",
      "printProductionDoc",
      "printPurchaseInvoiceV2",
      "printQuotation",
      "printQuotationV2",
      "printSalesInvoiceV2",
      "printSalesReportV2",
      "printShiftCloseBrowser",
      "printShiftOpenBrowser",
      "printStatementV2",
      "printSupplierStmt",
      "printWorkOrder",
      "printWorkOrderV2",
      "resolveDocBarcode",
    ] as const;

    for (const fnName of expectedPrintFunctions) {
      expect(typeof printTemplatesBarrel[fnName], `missing function ${fnName}`).toBe("function");
    }
    expect(Object.keys(printTemplatesBarrel).sort()).toEqual([...expectedPrintFunctions].sort());

    // Verify declare module "./printTemplates" augmentation on ReceiptBrowserData compiles cleanly
    const augmentedSample: ReceiptBrowserData = {
      receiptNumber: "INV-W6-1",
      date: "10/12/2026",
      customerPhone: "07701234567",
      customerAddress: "بغداد — الكرادة",
      items: [],
      subtotal: "0",
      total: "0",
    };
    expect(augmentedSample.customerPhone).toBe("07701234567");

    // Compile-time type completeness verification (22 exported types/interfaces)
    type PrintTemplateTypeCatalog = [
      APAgingPrintData,
      ARAgingPrintData,
      BarcodeLabelItem,
      CustomerStmtPrintData,
      DocHeaderBarcode,
      InvoicePrintData,
      ProductionDocData,
      PromoPrintSummary,
      PurchaseInvoiceV2Data,
      QuotationPrintData,
      QuotationV2Data,
      ReceiptBrowserData,
      SalesInvoiceV2Data,
      SalesReportV2Data,
      ShiftCloseData,
      ShiftOpenData,
      StatementV2Data,
      SupplierStmtPrintData,
      VoucherV2Data,
      WarehouseSlipV2Data,
      WorkOrderPrintData,
      WorkOrderV2Data,
    ];
    const typeWitness: PrintTemplateTypeCatalog | null = null;
    expect(typeWitness).toBeNull();

    expect(countLines("client/src/lib/printing/printTemplates.ts")).toBeLessThan(70);
  });

  it("enforces D4 (< 400 lines) on ReceptionCollectSection.tsx & collect/* and eliminates runtime schema imports in crmRouter/returnRouter", () => {
    expect(countLines("client/src/components/reception/ReceptionCollectSection.tsx")).toBeLessThan(
      400,
    );
    const collectDir = path.join(REPO_ROOT, "client/src/components/reception/collect");
    const collectFiles = fs
      .readdirSync(collectDir)
      .filter((f) => f.endsWith(".ts") || f.endsWith(".tsx"));
    expect(collectFiles.length).toBeGreaterThanOrEqual(8);
    for (const file of collectFiles) {
      const lines = countLines(path.join("client/src/components/reception/collect", file));
      expect(lines, `${file} exceeds 400 lines`).toBeLessThan(400);
    }

    expect(countLines("server/routers/crmRouter.ts")).toBeLessThan(300);
    expect(countLines("server/routers/returnRouter.ts")).toBeLessThan(1000);

    for (const routerRel of ["server/routers/crmRouter.ts", "server/routers/returnRouter.ts"]) {
      const src = fs.readFileSync(path.join(REPO_ROOT, routerRel), "utf8");
      // No runtime (non-type) imports of drizzle/schema or server/db
      expect(src).not.toMatch(/^\s*import\s+(?!type\b)[^;]*from\s+["'](?:\.\.\/)+drizzle\/schema["']/m);
      expect(src).not.toMatch(/^\s*import\s+(?!type\b)[^;]*from\s+["']\.\.\/db["']/m);
    }
  });
});
