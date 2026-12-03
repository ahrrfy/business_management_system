import { readFileSync } from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const getDbMock = vi.fn();
const withTxMock = vi.fn();
const listActiveBranchesMock = vi.fn();
const assertOperationAuthorityTxMock = vi.fn();

vi.mock("../db", () => ({
  getDb: (...args: unknown[]) => getDbMock(...args),
}));

vi.mock("../services/tx", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/tx")>();
  return {
    ...actual,
    withTx: (...args: unknown[]) => withTxMock(...args),
  };
});

vi.mock("../services/authorization/operationAuthority", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../services/authorization/operationAuthority")>();
  return {
    ...actual,
    assertOperationAuthorityTx: (...args: unknown[]) =>
      assertOperationAuthorityTxMock(...args),
  };
});

vi.mock("../services/branchService", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/branchService")>();
  return {
    ...actual,
    listActiveBranches: (...args: unknown[]) => listActiveBranchesMock(...args),
  };
});

import type { TrpcContext } from "../context";
import { appRouter } from "../routers";
import { listCashVarianceCases } from "../services/cashVarianceService";
import { buildOfflineVersions } from "../services/offline/catalogSnapshot";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");

function readRepoFile(relPath: string): string {
  return readFileSync(path.join(REPO_ROOT, relPath), "utf8");
}

function makeCallerCtx(user: Record<string, unknown>): TrpcContext {
  return {
    req: { headers: {} } as TrpcContext["req"],
    res: {} as TrpcContext["res"],
    user: user as unknown as TrpcContext["user"],
  } as unknown as TrpcContext;
}

describe("P0–P3 Automated Performance Regression Budgets", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    assertOperationAuthorityTxMock.mockResolvedValue(undefined);
  });

  describe("P1.1: auth.me payload diet (< 4 KB when operationPolicy is inactive or Owner)", () => {
    const giantPolicyGrants = Object.fromEntries(
      Array.from({ length: 1460 }, (_, idx) => [`operation.synthetic.op_${idx}`, true]),
    );

    it("omits the ~68 KB resolvedOperationPolicy map for Owner and non-policy users while keeping custom-role policy intact", async () => {
      getDbMock.mockResolvedValue(null);

      const ownerCaller = appRouter.createCaller(
        makeCallerCtx({
          id: 1,
          name: "Owner",
          email: "owner@example.com",
          role: "admin",
          isOwner: true,
          branchId: null,
          operationPolicyEnabled: false,
          resolvedOperationPolicy: { version: 1, grants: giantPolicyGrants },
          passwordHash: "secret-hash",
          totpSecretEncrypted: "secret-totp",
          pinHash: "secret-pin",
        }),
      );

      const ownerMe = await ownerCaller.auth.me();
      expect(ownerMe).not.toBeNull();
      expect(ownerMe?.resolvedOperationPolicy).toBeNull();
      expect(ownerMe?.operationPolicyEnabled).toBe(false);
      expect(Buffer.byteLength(JSON.stringify(ownerMe), "utf8")).toBeLessThan(4096);

      const standardCaller = appRouter.createCaller(
        makeCallerCtx({
          id: 2,
          name: "Accountant",
          email: "acc@example.com",
          role: "accountant",
          isOwner: false,
          branchId: 1,
          operationPolicyEnabled: false,
          resolvedOperationPolicy: { version: 1, grants: giantPolicyGrants },
        }),
      );

      const standardMe = await standardCaller.auth.me();
      expect(standardMe?.resolvedOperationPolicy).toBeNull();
      expect(Buffer.byteLength(JSON.stringify(standardMe), "utf8")).toBeLessThan(4096);

      const customRolePolicy = {
        version: 1 as const,
        grants: { "operation.treasury.getDashboard": true },
      };
      const customCaller = appRouter.createCaller(
        makeCallerCtx({
          id: 3,
          name: "Custom Staff",
          email: "custom@example.com",
          role: "cashier",
          isOwner: false,
          branchId: 1,
          operationPolicyEnabled: true,
          resolvedOperationPolicy: customRolePolicy,
        }),
      );

      const customMe = await customCaller.auth.me();
      expect(customMe?.operationPolicyEnabled).toBe(true);
      expect(customMe?.resolvedOperationPolicy).toEqual(customRolePolicy);

      const legacyCustomRolePolicy = {
        version: 1 as const,
        grants: { "operation.sales.returnCreate": false },
        dataVisibility: { purchaseCost: false, profitMargin: false },
      };
      const legacyCustomCaller = appRouter.createCaller(
        makeCallerCtx({
          id: 4,
          name: "Legacy Custom Role Staff",
          email: "legacy-custom@example.com",
          role: "cashier",
          isOwner: false,
          branchId: 1,
          customRoleId: 9,
          operationPolicyEnabled: false,
          resolvedOperationPolicy: legacyCustomRolePolicy,
        }),
      );

      const legacyCustomMe = await legacyCustomCaller.auth.me();
      expect(legacyCustomMe?.operationPolicyEnabled).toBe(false);
      expect(legacyCustomMe?.resolvedOperationPolicy).toEqual(legacyCustomRolePolicy);
    });
  });

  describe("P2.1: buildOfflineVersions parallelizes all 9 catalog CRC32 scans", () => {
    it("executes all 9 catalog CRC32 queries + customers CRC32 concurrently instead of sequentially", async () => {
      let activeQueries = 0;
      let peakConcurrency = 0;
      let totalQueries = 0;

      const makePendingResult = (row: { cnt: number; crc: string }) => {
        const promise = (async () => {
          activeQueries += 1;
          totalQueries += 1;
          peakConcurrency = Math.max(peakConcurrency, activeQueries);
          await new Promise((resolve) => setTimeout(resolve, 12));
          activeQueries -= 1;
          return [row];
        })();
        return Object.assign(promise, {
          where: () => makePendingResult(row),
          innerJoin: () => ({
            where: () => makePendingResult(row),
          }),
        });
      };

      getDbMock.mockReturnValue({
        select: () => ({
          from: () => makePendingResult({ cnt: 10, crc: "12345" }),
        }),
      });

      const versions = await buildOfflineVersions({ branchId: 1, skipCache: true });
      expect(totalQueries).toBeGreaterThanOrEqual(10);
      expect(peakConcurrency).toBeGreaterThanOrEqual(9);
      expect(versions.catalogVersion).toMatch(/^v10\|b1(\|10\|12345){9}$/);
      expect(versions.customersVersion).toBe("v2|b1|ph1|10|12345");
    });
  });

  describe("P1.3: Server-side default active branch resolution eliminates UI waterfalls", () => {
    it("resolves first active branch in listCashVarianceCases when omitted by admin and blocks cross-branch non-admin", async () => {
      const selectCalls: string[] = [];
      withTxMock.mockImplementation(async (cb: (tx: unknown) => Promise<unknown>) => {
        const tx = {
          select: () => ({
            from: () => ({
              where: () => ({
                limit: async () => [],
                for: async () => [],
                orderBy: () => ({
                  limit: async () => {
                    selectCalls.push("firstActiveBranch");
                    return [{ id: 7 }];
                  },
                }),
              }),
              groupBy: () => ({
                as: () => "latestVersionsSubquery",
              }),
              innerJoin: () => ({
                innerJoin: () => ({
                  where: async () => {
                    selectCalls.push("count");
                    return [{ count: 0 }];
                  },
                  leftJoin: () => ({
                    where: () => ({
                      orderBy: () => ({
                        limit: async () => {
                          selectCalls.push("rows");
                          return [];
                        },
                      }),
                    }),
                  }),
                }),
              }),
            }),
          }),
        };
        return cb(tx);
      });

      const res = await listCashVarianceCases(
        { limit: 20 },
        { userId: 1, branchId: -1, role: "admin" },
      );
      expect(res).toEqual({ rows: [], hasMore: false, total: 0, nextCursor: null });
      expect(selectCalls).toContain("firstActiveBranch");

      await expect(
        listCashVarianceCases(
          { branchId: 9, limit: 20 },
          { userId: 5, branchId: 2, role: "accountant" },
        ),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
    });

    it("accepts omitted branchId in supplierPaymentsRouter read queries for Owner/Admin and gracefully handles empty active branches", async () => {
      listActiveBranchesMock.mockResolvedValue([]);

      const caller = appRouter.createCaller(
        makeCallerCtx({
          id: 1,
          role: "admin",
          isOwner: true,
          branchId: null,
          operationPolicyEnabled: false,
          resolvedOperationPolicy: null,
        }),
      ).supplierPayments;

      await expect(caller.pendingPayments({})).resolves.toEqual([]);
      await expect(caller.pendingRefunds({ limit: 25 })).resolves.toEqual({
        rows: [],
        nextCursor: null,
      });
      await expect(caller.paymentSources({ limit: 25 })).resolves.toEqual({
        rows: [],
        total: 0,
        nextCursor: null,
      });
      await expect(caller.refundSources({ limit: 25 })).resolves.toEqual({
        rows: [],
        total: 0,
        nextCursor: null,
      });
    });
  });

  describe("P0–P3 Architectural Source & Host Remediation Budgets", () => {
    it("enforces boot chunk isolation, early auth.me prefetch, and deferred heavy bundles", () => {
      const viteConfig = readRepoFile("vite.config.ts");
      const mainTsx = readRepoFile("client/src/main.tsx");
      const storefrontBoot = readRepoFile("client/src/StorefrontBootstrap.tsx");
      const treasuryPage = readRepoFile("client/src/pages/Treasury.tsx");

      expect(viteConfig).toContain("boot-core");
      expect(viteConfig).not.toContain('return "storefront-product-content"');
      expect(mainTsx).toContain("export function shouldPrefetchBootAuthMe");
      expect(mainTsx).toContain("trpcBootUtils.auth.me.prefetch()");
      expect(storefrontBoot).toContain("isPublicHost");
      expect(treasuryPage).toContain("const BranchComparisonChart = lazy(");
      expect(treasuryPage).toContain("const CashFlowChart = lazy(");
      expect(treasuryPage).toContain("const PaymentMethodDonut = lazy(");
      expect(treasuryPage).not.toMatch(/from\s+["']recharts["']/);
    });

    it("enforces multi-lane streaming tRPC transport and anti-refetch-storm guards", () => {
      const trpcClient = readRepoFile("client/src/lib/trpcClient.ts");
      const financialQueries = readRepoFile("client/src/lib/realtime/financialQueries.ts");
      const offlineChip = readRepoFile("client/src/components/offline/OfflineSyncChip.tsx");
      const cashVariancePanel = readRepoFile(
        "client/src/components/treasury/CashVarianceResolutionPanel.tsx",
      );
      const supplierPaymentsPage = readRepoFile(
        "client/src/pages/SupplierPaymentsGovernance.tsx",
      );

      expect(trpcClient).toContain("httpBatchStreamLink");
      expect(trpcClient).toContain("splitLink");
      expect(financialQueries).toContain("seenInitialConnect");
      expect(financialQueries).toContain("wasDisconnected");
      expect(financialQueries).toContain("120_000");
      expect(offlineChip).toContain("replayedCount > 0");
      expect(cashVariancePanel).toContain("const listBranchId =");
      expect(supplierPaymentsPage).toContain("supplierId: querySupplierId");
    });

    it("enforces O(1) DataTable context menu, lazy HoverCard provenance, and list payload diet", () => {
      const dataTable = readRepoFile("client/src/components/data-table/DataTable.tsx");
      const provenanceHover = readRepoFile(
        "client/src/components/financial/FinancialCellProvenanceHover.tsx",
      );
      const adminList = readRepoFile("server/services/catalog/adminList.ts");
      const voucherQueries = readRepoFile("server/services/voucher/queries.ts");
      const cashRemediationReport = readRepoFile(
        "server/services/cashRemediation/reportService.ts",
      );
      const inventoryRouter = readRepoFile("server/routers/inventoryRouter.ts");

      expect(dataTable).not.toContain("<CopyContextMenu");
      expect(dataTable).toContain("DelegatedCopyContextMenu");
      expect(dataTable).toContain("UNBOUNDED_WINDOW_STEP");
      expect(provenanceHover).toContain("<HoverCardContent");
      expect(provenanceHover).toContain("<ProvenanceCardBody");
      expect(adminList).toContain(
        "CASE WHEN ${productImages.objectKey} IS NOT NULL AND ${productImages.contentHash} IS NOT NULL THEN NULL ELSE ${productImages.thumbDataUrl} END",
      );
      expect(voucherQueries).toContain('.as("voucherListPage")');
      expect(cashRemediationReport).not.toMatch(/attachmentUrl:\s*receipts\.attachmentUrl/);
      expect(inventoryRouter).toContain(".leftJoin(branches, eq(branches.id, inventoryMovements.branchId))");
    });

    it("ships standalone outbox_contract_verifier.py and wires it into upgrade-local-host-ops.sh", () => {
      const verifierPy = readRepoFile("deploy/host-remediation/outbox_contract_verifier.py");
      const hostScript = readRepoFile("deploy/host-remediation/upgrade-local-host-ops.sh");

      for (const requiredSymbol of [
        "CORE_TABLE_REQUIRED_MEDIA_COLUMNS",
        "CommittedOutboxAuditor",
        "ConditionalUploadContractVerifier",
        "EXPECTED_ERP_MEDIA_COLUMNS",
        "ImmutableMediaGenerationManager",
        "LegacyOrphanScannerRefusalError",
        "MediaAuditTrustAndContract",
        "MySQLCliSocketConnection",
        "StorageClassificationAuditor",
        "_atomic_write_json_fsync",
        "exact_utf8_equal",
        "guard_legacy_file_scanner",
        "has_sibling_cache_mutation_marker",
        "hash_regular_file_nofollow",
        "is_case_only_mismatch",
        "keyset_paginate_rows",
        "strict_parse_media_json",
      ]) {
        expect(verifierPy).toContain(requiredSymbol);
      }
      expect(hostScript).toContain("install_r2_reconcile_verifier");
      expect(hostScript).toContain("alroya-r2-reconcile.service");
    });
  });
});
