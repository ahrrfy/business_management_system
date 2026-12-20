import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { is } from "drizzle-orm";
import { MySqlTable, getTableConfig } from "drizzle-orm/mysql-core";
import { describe, expect, it } from "vitest";
import * as schema from "../../../drizzle/schema";
import {
  listDrizzleSchemaFiles,
  readDrizzleSchemaSource,
} from "../../../scripts/lib/read-drizzle-schema.mjs";
import * as productStudioService from "../productStudioService";

const REPO_ROOT = path.resolve(__dirname, "../../..");

const EXPECTED_SCHEMA_MODULES = [
  "drizzle/schema/cashAndAccounting.ts",
  "drizzle/schema/catalog.ts",
  "drizzle/schema/coreAndIdentity.ts",
  "drizzle/schema/crmAndStorefront.ts",
  "drizzle/schema/deliveryAndFulfillment.ts",
  "drizzle/schema/hrAndPayroll.ts",
  "drizzle/schema/inventory.ts",
  "drizzle/schema/purchasesAndAp.ts",
  "drizzle/schema/salesAndReturns.ts",
  "drizzle/schema/workOrdersAndPrint.ts",
];

const EXPECTED_STUDIO_MODULES = [
  "server/services/productStudio/campaigns.ts",
  "server/services/productStudio/catalogLookup.ts",
  "server/services/productStudio/dashboardMetrics.ts",
  "server/services/productStudio/quickBarcodeAndAi.ts",
  "server/services/productStudio/shared.ts",
  "server/services/productStudio/storageHygiene.ts",
  "server/services/productStudio/taskWorkflow.ts",
  "server/services/productStudio/tempPhotographers.ts",
];

const EXPECTED_STUDIO_EXPORTS = [
  "acquireOrCheckLock",
  "approveStudioTask",
  "assignStudioTask",
  "attestStudioProcessing",
  "authorizeStudioProcessing",
  "bindStudioProcessingCandidate",
  "bulkApproveStudioTasks",
  "bulkAssignStudioTasks",
  "bulkCancelStudioBacklog",
  "bulkReassignStudioTasks",
  "bulkRejectStudioTasks",
  "bulkSetStudioPriority",
  "cancelStudioTask",
  "claimStudioProductByBarcode",
  "cleanupExpiredTemporaryStudioPhotographers",
  "cleanupStudioStaging",
  "clearRecentCacheInvalidations",
  "createPermanentStudioPhotographer",
  "createStudioCampaign",
  "createStudioCampaignBacklog",
  "createTemporaryCampaignPhotographer",
  "createTemporaryStudioPhotographer",
  "decodeStudioThumbnail",
  "distributeCampaignTasks",
  "drainStudioCampaignBacklog",
  "generateCacheBustedImageUrl",
  "getNextPhotographerTask",
  "getRecentCacheInvalidations",
  "getStudioCampaignAnalytics",
  "getStudioCampaignBoard",
  "getStudioCandidatePreview",
  "getStudioDashboard",
  "getStudioProductUnits",
  "getStudioProductVariantMatrix",
  "getStudioSourcePreview",
  "getStudioStorageHygieneStatus",
  "getStudioTaskPreviousImages",
  "grantStudioAccess",
  "heartbeatLock",
  "invalidateProductStudioCaches",
  "isCompleteStillWebp",
  "linkStudioBarcode",
  "listMissingStudioImagesQueue",
  "listMyStudioCampaigns",
  "listPermanentStudioPhotographers",
  "listStudioAssignees",
  "listStudioCampaigns",
  "listStudioProductImages",
  "listStudioProducts",
  "listStudioTasks",
  "listTemporaryStudioPhotographers",
  "locateStillWebpFrame",
  "previewStudioCampaignBacklog",
  "purgeLegacyStudioOriginals",
  "quickAiTransform",
  "quickBarcodeLookup",
  "quickSaveBarcodeProductImage",
  "reassignStudioTask",
  "reconcileStudioAssignmentNotifications",
  "reconcileStudioCampaignTransitionNotifications",
  "rejectStudioTask",
  "releaseLock",
  "releaseStudioProcessingAuthorization",
  "reserveStudioImageTasks",
  "resolveStudioBarcode",
  "revertStudioTask",
  "revokeTemporaryCampaignPhotographers",
  "revokeTemporaryStudioPhotographer",
  "saveStudioDraft",
  "sendStudioDueNotifications",
  "setProductImagePrimaryStatus",
  "setStudioPhotographerAutoPublish",
  "submitStudioCandidate",
  "sweepLegacyStudioOriginalsSystem",
  "transitionStudioCampaign",
  "updateCampaignAssignees",
  "updateStudioCampaignDetails",
  "updateStudioTaskSchedule",
] as const;

describe("Wave 6 — modularization of drizzle/schema.ts and productStudioService.ts", () => {
  it("keeps both barrels thin (< 100 lines) and wires all domain module files", () => {
    const schemaBarrelLines = readFileSync(
      path.join(REPO_ROOT, "drizzle/schema.ts"),
      "utf8",
    ).split(/\r?\n/).length;
    const studioBarrelLines = readFileSync(
      path.join(REPO_ROOT, "server/services/productStudioService.ts"),
      "utf8",
    ).split(/\r?\n/).length;

    expect(schemaBarrelLines).toBeLessThan(45);
    expect(schemaBarrelLines).toBeLessThan(100);
    expect(studioBarrelLines).toBeLessThan(80);
    expect(studioBarrelLines).toBeLessThan(100);

    const listedSchemaFiles = listDrizzleSchemaFiles(REPO_ROOT);
    expect(listedSchemaFiles).toEqual([
      "drizzle/schema.ts",
      ...EXPECTED_SCHEMA_MODULES,
    ]);

    for (const rel of [...EXPECTED_SCHEMA_MODULES, ...EXPECTED_STUDIO_MODULES]) {
      expect(existsSync(path.join(REPO_ROOT, rel)), `missing ${rel}`).toBe(true);
    }

    const combinedSchemaText = readDrizzleSchemaSource(REPO_ROOT);
    const tableDeclarations = Array.from(
      combinedSchemaText.matchAll(/\bmysqlTable\s*\(/g),
    ).length;
    expect(tableDeclarations).toBeGreaterThanOrEqual(345);
  });

  it("loads drizzle/schema without TDZ, exports all tables including Zakat/Sadaqah, and resolves every FK thunk", () => {
    const exportedKeys = Object.keys(schema);
    expect(exportedKeys.length).toBeGreaterThanOrEqual(374);

    // Core, commercial, fulfillment, digital settlement, and Zakat/Sadaqah tables
    const requiredTables = [
      "users",
      "roles",
      "branches",
      "customers",
      "suppliers",
      "products",
      "productVariants",
      "productUnits",
      "branchStock",
      "inventoryMovements",
      "invoices",
      "invoiceItems",
      "workOrders",
      "purchaseOrders",
      "receipts",
      "accountingEntries",
      "employees",
      "payrollRuns",
      "deliveryConsignments",
      "fulfillmentRequests",
      "componentRightsAdjustments",
      "digitalRefundPayments",
      "sadaqahRules",
      "sadaqahMonthlyRuns",
      "sadaqahInvoiceAllocations",
      "sadaqahCarryovers",
      "charityBeneficiaries",
      "zakatAssessments",
      "charityDisbursements",
    ] as const;

    const schemaRecord = schema as Record<string, unknown>;
    for (const tableName of requiredTables) {
      expect(
        is(schemaRecord[tableName], MySqlTable),
        `expected ${tableName} to be an initialized MySqlTable`,
      ).toBe(true);
    }

    // Force execution of every ExtraConfigBuilder and inline .references(() => ...) thunk
    let tableCount = 0;
    let resolvedForeignKeyCount = 0;
    for (const [exportName, value] of Object.entries(schemaRecord)) {
      if (!is(value, MySqlTable)) continue;
      tableCount += 1;
      const cfg = getTableConfig(value);
      expect(cfg.name.length, `empty table name on ${exportName}`).toBeGreaterThan(0);
      for (const fk of cfg.foreignKeys) {
        const ref = fk.reference();
        expect(
          Boolean(ref.foreignTable),
          `broken foreignTable thunk on ${exportName}`,
        ).toBe(true);
        expect(
          ref.foreignColumns.length > 0 && ref.foreignColumns.every(Boolean),
          `broken foreignColumns thunk on ${exportName}`,
        ).toBe(true);
        resolvedForeignKeyCount += 1;
      }
    }

    expect(tableCount).toBeGreaterThanOrEqual(371);
    expect(resolvedForeignKeyCount).toBeGreaterThanOrEqual(1200);
  });

  it("loads productStudioService and exports all 78 expected functions", () => {
    expect(EXPECTED_STUDIO_EXPORTS).toHaveLength(78);
    const actualExports = Object.keys(productStudioService).sort();
    expect(actualExports).toEqual([...EXPECTED_STUDIO_EXPORTS]);

    const studioRecord = productStudioService as Record<string, unknown>;
    for (const fnName of EXPECTED_STUDIO_EXPORTS) {
      expect(typeof studioRecord[fnName], `${fnName} must be a function`).toBe(
        "function",
      );
    }
  });
});
