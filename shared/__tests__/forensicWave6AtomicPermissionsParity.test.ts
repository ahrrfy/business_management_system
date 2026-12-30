import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  ALL_ATOMIC_PERMISSION_KEYS,
  ALL_DOMAINS,
  ATOMIC_PERMISSION_BY_KEY,
  ATOMIC_PERMISSION_DEFINITIONS,
  DEFAULT_UNLIMITED_CAPS,
  DEFAULT_ZERO_CAPS,
  DOMAIN_METADATA,
  RESOURCE_METADATA,
  ROLE_DEFAULT_ATOMIC_PERMISSIONS,
  ROLE_DEFAULT_ATOMIC_TEMPLATES,
  ROLE_DEFAULT_OPERATIONAL_CAPS,
  STANDARD_ACTIONS,
  atomicPermissionKeySchema,
  checkSodConflicts,
  deriveAtomicFromLegacyModules,
  deriveLegacyModulesFromAtomic,
  isCreditSaleWithinCap,
  isDiscountAmountWithinCap,
  isDiscountPercentWithinCap,
  isExpenseWithinCap,
  isPaymentVoucherWithinCap,
  isRefundWithinCap,
  isServiceChargeWithinCap,
  operationalCapsSchema,
  resolveAtomicPermissions,
  resolveOperationalCaps,
  searchAtomicPermissions,
} from "../atomicPermissions";
import {
  ENTERPRISE_ATOMIC_DEFINITIONS,
  ENTERPRISE_RESOURCE_METADATA,
} from "../atomicPermissionExtensions";

const readRepoFile = (relPath: string) =>
  readFileSync(resolve(process.cwd(), relPath), "utf8");

describe("Forensic Wave 6 — Atomic permissions declarative parity & dead package purge", () => {
  it("يحافظ على بنية وتفرد وترتيب حقول جميع الصلاحيات الذرية الـ440 والموارد الـ148 بنسبة 100%", () => {
    expect(ALL_DOMAINS).toHaveLength(10);
    expect(Object.keys(DOMAIN_METADATA)).toEqual(ALL_DOMAINS);
    ALL_DOMAINS.forEach((domainKey, idx) => {
      const meta = DOMAIN_METADATA[domainKey];
      expect(Object.keys(meta)).toEqual([
        "key",
        "label",
        "labelAr",
        "description",
        "descriptionAr",
        "iconName",
        "order",
      ]);
      expect(meta.key).toBe(domainKey);
      expect(meta.labelAr).toBe(meta.label);
      expect(meta.descriptionAr).toBe(meta.description);
      expect(meta.order).toBe(idx + 1);
    });

    expect(ENTERPRISE_ATOMIC_DEFINITIONS).toHaveLength(243);
    expect(ATOMIC_PERMISSION_DEFINITIONS).toHaveLength(440);
    expect(ALL_ATOMIC_PERMISSION_KEYS).toHaveLength(440);
    expect(new Set(ALL_ATOMIC_PERMISSION_KEYS).size).toBe(440);
    expect(Object.keys(ATOMIC_PERMISSION_BY_KEY)).toHaveLength(440);

    const validStdActions = new Set(STANDARD_ACTIONS.map((a) => a.key));
    for (const def of ATOMIC_PERMISSION_DEFINITIONS) {
      expect(atomicPermissionKeySchema.safeParse(def.key).success).toBe(true);
      const [domain, resource, action] = def.key.split(".");
      expect(def.domain).toBe(domain);
      expect(def.resource).toBe(resource);
      expect(def.action).toBe(action);
      expect(def.label.length).toBeGreaterThan(0);
      expect(def.labelAr).toBe(def.label);
      expect(def.description.length).toBeGreaterThan(0);
      expect(def.descriptionAr.length).toBeGreaterThan(0);
      expect(["normal", "medium", "high", "critical"]).toContain(
        def.sensitivity,
      );
      expect(def.legacyModule.length).toBeGreaterThan(0);
      if ("standardAction" in def) {
        expect(validStdActions.has(def.standardAction!)).toBe(true);
      }
      expect(ATOMIC_PERMISSION_BY_KEY[def.key]).toEqual(def);
      expect(RESOURCE_METADATA[`${def.domain}.${def.resource}`]).toBeDefined();
    }

    // استثناءات التطابق الحرفي الدقيق في الكتالوج الأصلي
    expect(
      ATOMIC_PERMISSION_BY_KEY["governance.branch.manage"].description,
    ).not.toBe(
      ATOMIC_PERMISSION_BY_KEY["governance.branch.manage"].descriptionAr,
    );
    expect(
      ATOMIC_PERMISSION_BY_KEY["fieldsales.order.approve"].standardAction,
    ).toBe("edit");
    expect(
      "standardAction" in
        ATOMIC_PERMISSION_BY_KEY["fieldsales.promotion.approve"],
    ).toBe(false);
    expect(
      "standardAction" in
        ATOMIC_PERMISSION_BY_KEY["fieldsales.broadcast.approve"],
    ).toBe(false);

    expect(Object.keys(ENTERPRISE_RESOURCE_METADATA)).toHaveLength(79);
    expect(Object.keys(RESOURCE_METADATA)).toHaveLength(148);
    for (const [qualified, meta] of Object.entries(RESOURCE_METADATA)) {
      expect(Object.keys(meta)).toEqual([
        "domain",
        "resource",
        "label",
        "labelAr",
        "description",
        "descriptionAr",
        "iconName",
      ]);
      expect(`${meta.domain}.${meta.resource}`).toBe(qualified);
      expect(meta.labelAr).toBe(meta.label);
    }
  });

  it("يتوافق نصياً مع مستخرج المفاتيح في scripts/generate-operation-permissions.mjs", () => {
    const atomicSource = [
      "shared/atomicPermissions.ts",
      "shared/atomicPermissionExtensions.ts",
    ]
      .map(readRepoFile)
      .join("\n");
    const extracted = Array.from(
      atomicSource.matchAll(/key:\s*["']([^"']+)["']/g),
      (m) => m[1],
    );
    const extractedTriplets = extracted.filter((k) => k.includes("."));

    expect(extractedTriplets).toHaveLength(440);
    expect(extractedTriplets).toEqual(ALL_ATOMIC_PERMISSION_KEYS);
  });

  it("يحافظ على تطابق سقوف الأدوار ودوال فحص السقوف وحل الصلاحيات والاشتقاق العكسي", () => {
    expect(ROLE_DEFAULT_ATOMIC_TEMPLATES).toBe(ROLE_DEFAULT_ATOMIC_PERMISSIONS);
    expect(ROLE_DEFAULT_OPERATIONAL_CAPS.admin).toEqual(DEFAULT_UNLIMITED_CAPS);
    expect(ROLE_DEFAULT_OPERATIONAL_CAPS.warehouse).toEqual(DEFAULT_ZERO_CAPS);
    expect(ROLE_DEFAULT_OPERATIONAL_CAPS.cashier).toEqual(
      ROLE_DEFAULT_OPERATIONAL_CAPS.retail_cashier,
    );
    expect(ROLE_DEFAULT_OPERATIONAL_CAPS.cashier).toEqual(
      ROLE_DEFAULT_OPERATIONAL_CAPS.print_cashier,
    );

    const parsedCaps = operationalCapsSchema.safeParse({
      maxDiscountPercent: 12.5,
      maxDiscountAmountIqd: "50000.00",
      maxCreditSaleLimitIqd: null,
    });
    expect(parsedCaps.success).toBe(true);
    expect(
      operationalCapsSchema.safeParse({ maxDiscountAmountIqd: "-5" }).success,
    ).toBe(false);

    const managerCaps = resolveOperationalCaps(
      "manager",
      { maxDiscountPercent: 20 },
      { maxRefundAmountIqd: "750000.00" },
    );
    expect(managerCaps.maxDiscountPercent).toBe(20);
    expect(managerCaps.maxRefundAmountIqd).toBe("750000.00");
    expect(managerCaps.maxPaymentVoucherAmountIqd).toBe("10000000.00");

    expect(isDiscountPercentWithinCap(15, managerCaps)).toBe(true);
    expect(isDiscountPercentWithinCap(25, managerCaps)).toBe(false);
    expect(isDiscountAmountWithinCap("500000.00", managerCaps)).toBe(true);
    expect(isDiscountAmountWithinCap("500000.01", managerCaps)).toBe(false);
    expect(isCreditSaleWithinCap("5000000.00", managerCaps)).toBe(true);
    expect(isCreditSaleWithinCap("5000001", managerCaps)).toBe(false);
    expect(isPaymentVoucherWithinCap("10000000", managerCaps)).toBe(true);
    expect(isExpenseWithinCap("2500000", managerCaps)).toBe(true);
    expect(isRefundWithinCap("750000.00", managerCaps)).toBe(true);
    expect(isRefundWithinCap("750001.00", managerCaps)).toBe(false);
    expect(
      isServiceChargeWithinCap(
        "10000",
        ROLE_DEFAULT_OPERATIONAL_CAPS.accountant,
        false,
      ),
    ).toBe(false);
    expect(
      isServiceChargeWithinCap(
        "10000",
        ROLE_DEFAULT_OPERATIONAL_CAPS.accountant,
        true,
      ),
    ).toBe(true);

    const resolvedCashier = resolveAtomicPermissions(
      "cashier",
      { "pos.discount.override_cap": true },
      { "pos.return.create": false },
    );
    expect(resolvedCashier["pos.invoice.create"]).toBe(true);
    expect(resolvedCashier["pos.discount.override_cap"]).toBe(true);
    expect(resolvedCashier["pos.return.create"]).toBe(false);

    const legacy = deriveLegacyModulesFromAtomic(
      ROLE_DEFAULT_ATOMIC_PERMISSIONS.admin,
    );
    expect(legacy.sales).toBe("FULL");
    expect(deriveAtomicFromLegacyModules({ sales: "READ" })["pos.invoice.view"]).toBe(
      true,
    );
    expect(searchAtomicPermissions("pos.kiosk").length).toBeGreaterThanOrEqual(4);
    expect(
      checkSodConflicts(ROLE_DEFAULT_ATOMIC_PERMISSIONS.admin).length,
    ).toBeGreaterThan(0);
  });

  it("يثبت غياب @imgly/background-removal وتطابق إصدارات @trpc/* الثلاثة في الحزمة والقفل", () => {
    const pkg = JSON.parse(readRepoFile("package.json")) as {
      scripts?: Record<string, string>;
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
      pnpm?: {
        overrides?: Record<string, string>;
        patchedDependencies?: Record<string, string>;
      };
    };

    expect(pkg.dependencies?.["@imgly/background-removal"]).toBeUndefined();
    expect(pkg.devDependencies?.["@imgly/background-removal"]).toBeUndefined();
    expect(pkg.scripts?.["imgly:fetch"]).toBeUndefined();
    expect(
      pkg.pnpm?.overrides?.["@imgly/background-removal>zod"],
    ).toBeUndefined();
    expect(
      pkg.pnpm?.patchedDependencies?.["@imgly/background-removal@1.7.0"],
    ).toBeUndefined();
    expect(
      existsSync(
        resolve(process.cwd(), "patches/@imgly__background-removal@1.7.0.patch"),
      ),
    ).toBe(false);
    expect(
      existsSync(resolve(process.cwd(), "scripts/fetch-imgly-assets.mjs")),
    ).toBe(false);

    const trpcClient = pkg.dependencies?.["@trpc/client"];
    expect(trpcClient).toMatch(/^\^11\.\d+\.\d+$/);
    const [trpcMaj, trpcMin, trpcPat] = trpcClient!
      .slice(1)
      .split(".")
      .map(Number);
    expect(
      trpcMaj > 11 ||
        (trpcMaj === 11 && (trpcMin > 36 || (trpcMin === 36 && trpcPat >= 5))),
    ).toBe(true);
    expect(pkg.dependencies?.["@trpc/react-query"]).toBe(trpcClient);
    expect(pkg.dependencies?.["@trpc/server"]).toBe(trpcClient);

    const lock = readRepoFile("pnpm-lock.yaml").replaceAll("\r\n", "\n");
    expect(lock).not.toContain("@imgly/background-removal");
    const escapedSpec = trpcClient!.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const lockVersions = [
      "@trpc/client",
      "@trpc/react-query",
      "@trpc/server",
    ].map((trpcPkg) => {
      const escaped = trpcPkg.replace("/", "\\/");
      return new RegExp(
        `^      '${escaped}':\\n        specifier: ${escapedSpec}\\n        version: (\\d+\\.\\d+\\.\\d+)`,
        "m",
      ).exec(lock)?.[1];
    });
    expect(lockVersions[0]).toMatch(/^11\.\d+\.\d+$/);
    const [lockMaj, lockMin, lockPat] = lockVersions[0]!.split(".").map(Number);
    expect(
      lockMaj > trpcMaj ||
        (lockMaj === trpcMaj &&
          (lockMin > trpcMin || (lockMin === trpcMin && lockPat >= trpcPat))),
    ).toBe(true);
    expect(lockVersions[1]).toBe(lockVersions[0]);
    expect(lockVersions[2]).toBe(lockVersions[0]);
  });
});
