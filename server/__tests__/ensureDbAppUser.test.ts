import { describe, expect, it } from "vitest";
import {
  MIGRATION_DDL_PRIVILEGES,
  RUNTIME_DML_PRIVILEGES,
  buildAppUserProvisioningPlan,
} from "../../scripts/ensure-db-app-user.mjs";

const APP_PW = "a".repeat(48);
const ROOT_PW = "b".repeat(48);
const MIG_PW = "c".repeat(48);

function baseEnv(overrides: Record<string, string | undefined> = {}) {
  return {
    DB_CONTAINER: "erp-mysql",
    DB_NAME: "erp",
    DB_APP_USER: "erp_app",
    DB_ROOT_PW: ROOT_PW,
    DB_APP_PW: APP_PW,
    DATABASE_URL: `mysql://erp_app:${APP_PW}@127.0.0.1:3306/erp`,
    ...overrides,
  };
}

describe("CRYPTO-03: ensure-db-app-user least-privilege provisioning & auditLogs immutability", () => {
  it("grants DML-only runtime privileges restricted to 127.0.0.1 by default and drops legacy '%' account", () => {
    const plan = buildAppUserProvisioningPlan(baseEnv());

    expect(plan.appHost).toBe("127.0.0.1");
    expect(plan.mainSql).toContain(
      `GRANT ${RUNTIME_DML_PRIVILEGES} ON \`erp\`.* TO 'erp_app'@'127.0.0.1';`,
    );
    expect(plan.mainSql).toContain("DROP USER IF EXISTS 'erp_app'@'%';");
    expect(plan.mainSql).not.toContain("GRANT ALL PRIVILEGES");
    expect(plan.mainSql).not.toContain("performance_schema");
    expect("perfGrantSql" in plan).toBe(false);
    expect(plan.mainSql).not.toMatch(/\b(DROP|ALTER|CREATE)\b[^\n]*ON `erp`\.\* TO 'erp_app'/);
  });

  it("installs root-owned BEFORE UPDATE and BEFORE DELETE immutability triggers on auditLogs and auditLogsArchive", () => {
    const plan = buildAppUserProvisioningPlan(baseEnv());

    expect(plan.auditImmutabilitySql).toContain(
      "CREATE DEFINER='root'@'localhost' TRIGGER `trg_auditLogs_immutable_update` BEFORE UPDATE ON `auditLogs`",
    );
    expect(plan.auditImmutabilitySql).toContain(
      "CREATE DEFINER='root'@'localhost' TRIGGER `trg_auditLogs_immutable_delete` BEFORE DELETE ON `auditLogs`",
    );
    expect(plan.auditImmutabilitySql).toContain(
      "CREATE TABLE IF NOT EXISTS `auditLogsArchive`",
    );
    expect(plan.auditImmutabilitySql).toContain(
      "CREATE DEFINER='root'@'localhost' TRIGGER `trg_auditLogsArchive_immutable_update` BEFORE UPDATE ON `auditLogsArchive`",
    );
    expect(plan.auditImmutabilitySql).toContain(
      "CREATE DEFINER='root'@'localhost' TRIGGER `trg_auditLogsArchive_immutable_delete` BEFORE DELETE ON `auditLogsArchive`",
    );
    expect(plan.auditImmutabilitySql).toContain("SIGNAL SQLSTATE '45000'");
  });

  it("rejects wildcard '%' host unless ALLOW_WILDCARD_DB_HOST=1 is explicitly passed", () => {
    expect(() =>
      buildAppUserProvisioningPlan(baseEnv({ DB_APP_HOST: "%" })),
    ).toThrow(/DB_APP_HOST/);

    const explicit = buildAppUserProvisioningPlan(
      baseEnv({ DB_APP_HOST: "%", ALLOW_WILDCARD_DB_HOST: "1" }),
    );
    expect(explicit.appHost).toBe("%");
  });

  it("supports a dedicated least-scope migration user separated from the runtime web user", () => {
    const plan = buildAppUserProvisioningPlan(
      baseEnv({
        DB_MIGRATION_USER: "erp_migrator",
        DB_MIGRATION_PW: MIG_PW,
      }),
    );

    expect(plan.migrationRequested).toBe(true);
    expect(plan.mainSql).toContain(
      `GRANT ${MIGRATION_DDL_PRIVILEGES} ON \`erp\`.* TO 'erp_migrator'@'127.0.0.1';`,
    );
    expect(() =>
      buildAppUserProvisioningPlan(
        baseEnv({
          DB_MIGRATION_USER: "erp_app",
          DB_MIGRATION_PW: MIG_PW,
        }),
      ),
    ).toThrow(/DB_MIGRATION_USER/);
  });
});
