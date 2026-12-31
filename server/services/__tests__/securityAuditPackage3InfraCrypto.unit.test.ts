import crypto from "node:crypto";
import { once } from "node:events";
import { lstat, mkdtemp, readFile, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { resolveBadgeKey } from "../../lib/badgeBarcodeCrypto";
import {
  __resetKeyCacheForTests,
  decryptSecret,
  encryptSecret,
} from "../cryptoService";
import { startHrDeviceBridge, type HrDeviceBridge } from "../hrDevices/bridge";
import {
  constantTimeSecretEquals,
  isRequestAuthorized,
  PerIpRateLimiter,
  productionSecurityFailure,
  resolveBridgeSecurityConfig,
} from "../hrDevices/bridgeSecurity";
import {
  acquireRestoreLock,
  restoreLockDir,
  restoreLockPath,
  sweepStaleRestoreArtifacts,
} from "../maintenanceService";

const REPO_ROOT = process.cwd();

async function loadMjs<T>(relativePath: string): Promise<T> {
  const href = pathToFileURL(path.join(REPO_ROOT, relativePath)).href;
  return (await import(href)) as T;
}
const STRONG_SECRET = crypto.randomBytes(32).toString("hex");

describe("Security Audit Package 3 — HR Bridge DoS, Crypto Sharp Edges, DR/Locks & Infra Hardening", () => {
  let activeBridge: HrDeviceBridge | null = null;
  const savedEnv = {
    HR_DEVICE_HOST: process.env.HR_DEVICE_HOST,
    HR_DEVICE_IP_ALLOWLIST: process.env.HR_DEVICE_IP_ALLOWLIST,
    HR_DEVICE_SHARED_SECRET: process.env.HR_DEVICE_SHARED_SECRET,
    HR_DEVICE_RATE_LIMIT_PER_MINUTE: process.env.HR_DEVICE_RATE_LIMIT_PER_MINUTE,
    CONTROL_DATABASE_URL: process.env.CONTROL_DATABASE_URL,
    INTEGRATIONS_ENCRYPTION_KEY: process.env.INTEGRATIONS_ENCRYPTION_KEY,
    INTEGRATIONS_ENCRYPTION_KEYRING: process.env.INTEGRATIONS_ENCRYPTION_KEYRING,
    ERP_MAINTENANCE_LOCK_DIR: process.env.ERP_MAINTENANCE_LOCK_DIR,
    MAINTENANCE_LOCK_HELD_BY_PARENT: process.env.MAINTENANCE_LOCK_HELD_BY_PARENT,
  };

  afterEach(async () => {
    await activeBridge?.stop();
    activeBridge = null;
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    __resetKeyCacheForTests();
  });

  it("1a) HR Bridge verifyClient short-circuits before rateLimiter on unauthorized WebSocket upgrades", async () => {
    delete process.env.CONTROL_DATABASE_URL;
    process.env.HR_DEVICE_HOST = "127.0.0.1";
    process.env.HR_DEVICE_IP_ALLOWLIST = "127.0.0.1";
    process.env.HR_DEVICE_SHARED_SECRET = STRONG_SECRET;
    process.env.HR_DEVICE_RATE_LIMIT_PER_MINUTE = "10";

    activeBridge = await startHrDeviceBridge(0);
    const addr = activeBridge.server.address();
    if (!addr || typeof addr === "string") throw new Error("bridge failed to bind");
    const port = addr.port;

    // Flood 20 unauthorized upgrade attempts (> rate limit of 10) from 127.0.0.1
    for (let i = 0; i < 20; i += 1) {
      const status = await new Promise<number>((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}/?token=wrong-${i}`);
        ws.once("unexpected-response", (_req, res) => resolve(res.statusCode ?? 0));
        ws.once("error", () => undefined);
        ws.once("open", () => reject(new Error("unauthorized ws unexpectedly opened")));
      });
      expect(status).toBe(403);
    }

    // Legitimate authorized upgrade MUST still succeed because unauthorized attempts never touched rateLimiter
    const authorizedWs = new WebSocket(
      `ws://127.0.0.1:${port}/?token=${STRONG_SECRET}`,
    );
    await once(authorizedWs, "open");
    authorizedWs.close();
    await once(authorizedWs, "close");
  });

  it("1b) PerIpRateLimiter enforces hard LRU maxEntries cap, refreshes MRU on access, and throttles sweeps", () => {
    const limiter = new PerIpRateLimiter(2, 60_000, 3);
    expect(limiter.allow("10.0.0.1", 1000)).toBe(true);
    expect(limiter.allow("10.0.0.2", 1001)).toBe(true);
    expect(limiter.allow("10.0.0.3", 1002)).toBe(true);
    expect(limiter.size).toBe(3);

    // Refresh 10.0.0.1 -> now MRU; oldest becomes 10.0.0.2
    expect(limiter.allow("10.0.0.1", 1003)).toBe(true);
    // Inserting 10.0.0.4 evicts LRU (10.0.0.2) in O(1) while preserving 10.0.0.1
    expect(limiter.allow("10.0.0.4", 1004)).toBe(true);
    expect(limiter.size).toBe(3);

    // 10.0.0.1 was NOT evicted, so its 3rd call in-window exceeds limit=2
    expect(limiter.allow("10.0.0.1", 1005)).toBe(false);
    // 10.0.0.2 WAS evicted, so it gets a fresh window (evicting 10.0.0.3)
    expect(limiter.allow("10.0.0.2", 1006)).toBe(true);
    expect(limiter.size).toBe(3);

    // After windowMs elapses, expired sweep clears old entries cleanly
    expect(limiter.allow("10.0.0.9", 70_000)).toBe(true);
    expect(limiter.size).toBe(1);
  });

  it("4a) constantTimeSecretEquals fails closed on empty secrets while isRequestAuthorized treats empty global secret explicitly", () => {
    expect(constantTimeSecretEquals("", "")).toBe(false);
    expect(constantTimeSecretEquals("abc", "")).toBe(false);
    expect(constantTimeSecretEquals("", "abc")).toBe(false);
    expect(constantTimeSecretEquals("abc", "abc")).toBe(true);
    expect(constantTimeSecretEquals("abc", "abd")).toBe(false);

    const noSecretCfg = resolveBridgeSecurityConfig({
      HR_DEVICE_IP_ALLOWLIST: "10.0.0.5",
    });
    const fakeReq = {
      headers: {},
      url: "/iclock/cdata",
      socket: { remoteAddress: "10.0.0.5" },
    } as any;
    expect(isRequestAuthorized(fakeReq, noSecretCfg)).toBe(true);

    const withSecretCfg = resolveBridgeSecurityConfig({
      HR_DEVICE_IP_ALLOWLIST: "10.0.0.5",
      HR_DEVICE_SHARED_SECRET: STRONG_SECRET,
    });
    expect(isRequestAuthorized(fakeReq, withSecretCfg)).toBe(false);
    const authedReq = {
      headers: { "x-hr-device-secret": STRONG_SECRET },
      url: "/iclock/cdata",
      socket: { remoteAddress: "10.0.0.5" },
    } as any;
    expect(isRequestAuthorized(authedReq, withSecretCfg)).toBe(true);
  });

  it("4b) badgeBarcodeCrypto and bridgeSecurity fail closed for unset/staging/production NODE_ENV (dev/test allowlist only)", () => {
    expect(() => resolveBadgeKey({})).toThrow("BADGE_SECRET_MISSING_OR_WEAK_IN_PRODUCTION");
    expect(() => resolveBadgeKey({ NODE_ENV: "staging" })).toThrow(
      "BADGE_SECRET_MISSING_OR_WEAK_IN_PRODUCTION",
    );
    expect(() => resolveBadgeKey({ NODE_ENV: "production" })).toThrow(
      "BADGE_SECRET_MISSING_OR_WEAK_IN_PRODUCTION",
    );
    expect(resolveBadgeKey({ NODE_ENV: "staging", JWT_SECRET: STRONG_SECRET })).toHaveLength(32);
    expect(resolveBadgeKey({ NODE_ENV: "development" })).toHaveLength(32);
    expect(resolveBadgeKey({ NODE_ENV: "test" })).toHaveLength(32);

    const openBridgeCfg = resolveBridgeSecurityConfig({});
    expect(productionSecurityFailure(openBridgeCfg, {})).toContain("رفض تشغيل");
    expect(productionSecurityFailure(openBridgeCfg, { NODE_ENV: "staging" })).toContain(
      "رفض تشغيل",
    );
    expect(productionSecurityFailure(openBridgeCfg, { NODE_ENV: "production" })).toContain(
      "رفض تشغيل",
    );
    expect(productionSecurityFailure(openBridgeCfg, { NODE_ENV: "development" })).toBeNull();
    expect(productionSecurityFailure(openBridgeCfg, { NODE_ENV: "test" })).toBeNull();
  });

  it("4c) cryptoService enforces strictAad=true by default whenever a non-empty AAD is supplied", () => {
    process.env.INTEGRATIONS_ENCRYPTION_KEY = STRONG_SECRET;
    delete process.env.INTEGRATIONS_ENCRYPTION_KEYRING;
    __resetKeyCacheForTests();

    const legacyV1 = encryptSecret("legacy-totp")!;
    const legacyV2EmptyAad = encryptSecret("legacy-v2-empty-aad", { forceV2: true })!;
    const boundV2 = encryptSecret("bound-totp", { aad: "users:totpSecretEncrypted:9" })!;

    expect(decryptSecret(boundV2, { aad: "users:totpSecretEncrypted:9" })).toBe("bound-totp");
    expect(() => decryptSecret(boundV2, { aad: "users:totpSecretEncrypted:10" })).toThrow();

    // Fail-closed default for both v1 and empty-AAD v2 when caller requests AAD binding
    expect(() => decryptSecret(legacyV1, { aad: "users:totpSecretEncrypted:9" })).toThrow();
    expect(() => decryptSecret(legacyV1, "users:totpSecretEncrypted:9")).toThrow();
    expect(() =>
      decryptSecret(legacyV2EmptyAad, { aad: "users:totpSecretEncrypted:9" }),
    ).toThrow();
    expect(() => decryptSecret(legacyV2EmptyAad, "users:totpSecretEncrypted:9")).toThrow();

    // Controlled migration opt-in still works explicitly
    expect(
      decryptSecret(legacyV1, {
        aad: "users:totpSecretEncrypted:9",
        allowLegacyEmptyAad: true,
      }),
    ).toBe("legacy-totp");
    expect(
      decryptSecret(legacyV2EmptyAad, "users:totpSecretEncrypted:9", {
        allowLegacyEmptyAad: true,
      }),
    ).toBe("legacy-v2-empty-aad");
    expect(
      decryptSecret(legacyV1, "users:totpSecretEncrypted:9", { strictAad: false }),
    ).toBe("legacy-totp");
  });

  it("2) backup-restore-drill enforces mysql safety flags, owned GPG agent, and full-file streaming SQL sandbox scan beyond 64 KiB", async () => {
    const { assertDumpFileStaysInSandbox, assertDumpStaysInSandbox } = await loadMjs<{
      assertDumpStaysInSandbox: (sql: string) => boolean;
      assertDumpFileStaysInSandbox: (filePath: string) => Promise<boolean>;
    }>("scripts/backup-restore-drill.mjs");
    const drillSource = await readFile(
      path.join(REPO_ROOT, "scripts/backup-restore-drill.mjs"),
      "utf8",
    );
    expect(drillSource).toContain('"--binary-mode=1"');
    expect(drillSource).toContain('"--local-infile=0"');
    expect(drillSource).toContain('"--skip-force"');
    expect(drillSource).toContain("decryptBackupWithOwnedAgent");
    expect(drillSource).not.toMatch(/spawnSync\(\s*["']gpg["']/);

    // Direct directive checks (conditional comments, mid-line USE, privileged ops, client commands)
    for (const malicious of [
      "SELECT 1; USE `erp`;\n",
      "/*!40000 USE `erp` */;\n",
      "/*M!100000 USE erp */;\n",
      "GRANT ALL PRIVILEGES ON *.* TO 'attacker'@'%';\n",
      "SET GLOBAL local_infile = 1;\n",
      "SET @@GLOBAL.sql_mode = '';\n",
      "SELECT * FROM users INTO OUTFILE '/tmp/dump.txt';\n",
      "SELECT 'x' INTO DUMPFILE '/tmp/x';\n",
      "LOAD DATA LOCAL INFILE '/etc/passwd' INTO TABLE t;\n",
      "\\! id\n",
      "source /tmp/evil.sql\n",
      // Backtick identifier backslash bypass (MySQL never treats `\` as an escape inside backticks)
      "SELECT `a\\`; USE erp; -- `;\n",
      // Lexer-altering sql_mode bypasses (NO_BACKSLASH_ESCAPES, ANSI_QUOTES, composite modes, bitmasks, expressions, tainted vars)
      "SET SESSION sql_mode = 'NO_BACKSLASH_ESCAPES'; SELECT '\\'; USE erp; -- ';\n",
      "SET @@SESSION.sql_mode = 'ANSI_QUOTES'; SELECT \"a\\\"; USE erp; -- \";\n",
      "SET sql_mode = 'ANSI';\n",
      "SET sql_mode = 'ORACLE';\n",
      "SET sql_mode = 524288;\n",
      "SET sql_mode = CONCAT('NO_BACKSLASH', '_ESCAPES');\n",
      "SET @OLD_SQL_MODE = 'NO_BACKSLASH_ESCAPES'; SET SQL_MODE = @OLD_SQL_MODE;\n",
      "SET @OLD_SQL_MODE = @@SQL_MODE; SELECT @OLD_SQL_MODE := 'NO_BACKSLASH_ESCAPES'; SET SQL_MODE = @OLD_SQL_MODE;\n",
    ]) {
      expect(() => assertDumpStaysInSandbox(malicious)).toThrow(/DUMP_ESCAPES_SANDBOX/);
    }

    // Benign comments, string literals & standard mysqldump sql_mode save/restore must not trigger false positives
    expect(
      assertDumpStaysInSandbox(
        "-- Comment mentioning USE erp; GRANT ALL; SET GLOBAL\n" +
          "/*!40101 SET @OLD_SQL_MODE=@@SQL_MODE, SQL_MODE='NO_AUTO_VALUE_ON_ZERO' */;\n" +
          "/*!50003 SET @saved_sql_mode = @@sql_mode */;\n" +
          "/*!50003 SET sql_mode = 'STRICT_TRANS_TABLES,NO_ENGINE_SUBSTITUTION' */;\n" +
          "INSERT INTO `notes` VALUES (1, 'USE erp; DROP DATABASE erp; INTO OUTFILE');\n" +
          "/*!50003 SET sql_mode = @saved_sql_mode */;\n" +
          "/*!40101 SET SQL_MODE=@OLD_SQL_MODE */;\n",
      ),
    ).toBe(true);

    // Full-file streaming scan catches escapes placed well past the 64 KiB boundary
    const scratch = await mkdtemp(path.join(tmpdir(), "drill-scan-test-"));
    try {
      const safePadding = "INSERT INTO `products` (`id`, `name`) VALUES (1, 'قلم');\n".repeat(1600);
      expect(Buffer.byteLength(safePadding, "utf8")).toBeGreaterThan(80 * 1024);

      const safeFile = path.join(scratch, "safe.sql");
      await writeFile(safeFile, `${safePadding}-- Dump completed\n`, "utf8");
      await expect(assertDumpFileStaysInSandbox(safeFile)).resolves.toBe(true);

      const lateEscapeFile = path.join(scratch, "late-escape.sql");
      await writeFile(lateEscapeFile, `${safePadding}/*!40000 USE \`erp\` */;\n`, "utf8");
      await expect(assertDumpFileStaysInSandbox(lateEscapeFile)).rejects.toThrow(
        /DUMP_ESCAPES_SANDBOX/,
      );
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  });

  it("3) maintenance-lock & maintenanceService use private 0700 lock dir (not /tmp) and hardened artifact sweep", async () => {
    const {
      acquireMaintenanceLock,
      resolveMaintenanceLockDir,
      resolveMaintenanceLockPath,
    } = await loadMjs<{
      acquireMaintenanceLock: (targetFile?: string) => () => void;
      resolveMaintenanceLockDir: (env?: NodeJS.ProcessEnv) => string;
      resolveMaintenanceLockPath: (env?: NodeJS.ProcessEnv) => string;
    }>("scripts/lib/maintenance-lock.mjs");
    delete process.env.ERP_MAINTENANCE_LOCK_DIR;
    delete process.env.MAINTENANCE_LOCK_HELD_BY_PARENT;

    const defaultDir = resolveMaintenanceLockDir({});
    expect(defaultDir).toBe(path.resolve(REPO_ROOT, ".runtime/locks"));
    expect(restoreLockDir({})).toBe(defaultDir);
    expect(resolveMaintenanceLockPath({})).toBe(restoreLockPath({}));
    expect(resolveMaintenanceLockPath({}).startsWith(path.resolve(tmpdir()) + path.sep)).toBe(false);

    // Override lock dir to an isolated private temp subdir and verify 0700 creation + cross-module mutex
    const testRoot = await mkdtemp(path.join(tmpdir(), "maint-lock-test-"));
    const privateLockDir = path.join(testRoot, "private-locks");
    process.env.ERP_MAINTENANCE_LOCK_DIR = privateLockDir;
    try {
      const releaseCli = acquireMaintenanceLock();
      try {
        const dirStat = await lstat(privateLockDir);
        expect(dirStat.isDirectory()).toBe(true);
        if (process.platform !== "win32") {
          expect(dirStat.mode & 0o777).toBe(0o700);
        }
        // Web lock sees the exact same private lock file and refuses concurrent acquisition
        await expect(acquireRestoreLock()).rejects.toThrow(/عملية استعادة أخرى/);
      } finally {
        releaseCli();
      }
      const releaseWeb = await acquireRestoreLock();
      await releaseWeb();

      // Verify sweepStaleRestoreArtifacts cleans owned stale marker & ignores symlink / fresh artifact
      const staleMarker = path.join(
        tmpdir(),
        `erp-restore-ticket-${crypto.randomUUID()}.used`,
      );
      const freshMarker = path.join(
        tmpdir(),
        `erp-restore-ticket-${crypto.randomUUID()}.used`,
      );
      const linkTarget = path.join(testRoot, "keep-me.txt");
      const symlinkMarker = path.join(
        tmpdir(),
        `erp-restore-ticket-${crypto.randomUUID()}.used`,
      );
      await writeFile(staleMarker, "old", { mode: 0o600 });
      await writeFile(freshMarker, "fresh", { mode: 0o600 });
      await writeFile(linkTarget, "do-not-delete", { mode: 0o600 });
      await symlink(linkTarget, symlinkMarker);
      const twoDaysAgo = new Date(Date.now() - 48 * 60 * 60 * 1000);
      await utimes(staleMarker, twoDaysAgo, twoDaysAgo);

      try {
        const removed = await sweepStaleRestoreArtifacts();
        expect(removed).toBeGreaterThanOrEqual(1);
        await expect(lstat(staleMarker)).rejects.toMatchObject({ code: "ENOENT" });
        await expect(lstat(freshMarker)).resolves.toBeDefined();
        await expect(lstat(linkTarget)).resolves.toBeDefined();
      } finally {
        await rm(staleMarker, { force: true });
        await rm(freshMarker, { force: true });
        await rm(symlinkMarker, { force: true });
      }
    } finally {
      await rm(testRoot, { recursive: true, force: true });
    }
  });

  it("5) isolated-local-restore verifySecret supports v2 keyring + row-bound AAD and rejects mismatches", async () => {
    const { verifySecret } = await loadMjs<{
      verifySecret: (
        ciphertext: string,
        raw: string | { key?: string; keyring?: string },
        options?: { aad?: string },
      ) => void;
    }>("scripts/isolated-local-restore.mjs");
    const k1 = crypto.randomBytes(32).toString("hex");
    const k2 = crypto.randomBytes(32).toString("hex");
    process.env.INTEGRATIONS_ENCRYPTION_KEYRING = `k2:${k2},k1:${k1}`;
    delete process.env.INTEGRATIONS_ENCRYPTION_KEY;
    __resetKeyCacheForTests();

    const ct = encryptSecret("JBSWY3DPEHPK3PXP", { aad: "users:totpSecretEncrypted:55" })!;
    expect(ct.startsWith("v2:k2:")).toBe(true);

    expect(() =>
      verifySecret(ct, { keyring: `k2:${k2},k1:${k1}` }, { aad: "users:totpSecretEncrypted:55" }),
    ).not.toThrow();
    expect(() =>
      verifySecret(ct, { keyring: `k2:${k2},k1:${k1}` }, { aad: "users:totpSecretEncrypted:56" }),
    ).toThrow();
    expect(() => verifySecret(ct, { keyring: `k2:${k2},k1:${k1}` })).toThrow();
  });

  it("6-8) CI workflows, nginx robots.txt, docker-compose image pin, and host script hardening contracts hold", async () => {
    const [ciYml, autofixYml, nginxErp, composeYml, hostUpgradeSh] = await Promise.all([
      readFile(path.join(REPO_ROOT, ".github/workflows/ci.yml"), "utf8"),
      readFile(path.join(REPO_ROOT, ".github/workflows/ci-autofix.yml"), "utf8"),
      readFile(path.join(REPO_ROOT, "deploy/nginx-erp.conf"), "utf8"),
      readFile(path.join(REPO_ROOT, "docker-compose.yml"), "utf8"),
      readFile(
        path.join(REPO_ROOT, "deploy/host-remediation/upgrade-local-host-ops.sh"),
        "utf8",
      ),
    ]);

    // Fix 6: sha256sum + mktemp for pm2-7.0.3.tgz
    expect(ciYml).toContain(
      'PM2_SHA256="daf790481179dbc51d495a3faf3724b6ea3c4375ba7652b16e9275a8e143eefa"',
    );
    expect(ciYml).toContain('PM2_TGZ="$(mktemp /tmp/pm2-7.0.3.XXXXXX.tgz)"');
    expect(ciYml).toContain("sha256sum --check --status");
    expect(ciYml).not.toContain("sha1sum");
    expect(ciYml).not.toContain("PM2_SHASUM");

    // Fix 7: no performance_schema grant to erp_app in host remediation script
    expect(hostUpgradeSh).not.toContain("GRANT SELECT ON `performance_schema`");

    // Fix 8a: default_type instead of add_header Content-Type inside /robots.txt
    const robotsBlock = nginxErp.slice(
      nginxErp.indexOf("location = /robots.txt"),
      nginxErp.indexOf("include snippets/alroya-app-locations.conf;"),
    );
    expect(robotsBlock).toContain('default_type "text/plain; charset=utf-8";');
    expect(robotsBlock).not.toContain("add_header Content-Type");

    // Fix 8b: ci-autofix top-level permissions: {} + job-level contents: write only
    expect(autofixYml).toMatch(/^permissions:\s*\{\}\r?$/m);
    expect(autofixYml).not.toContain("pull-requests: write");
    expect(autofixYml).toMatch(/^\s{4}permissions:\r?\n\s{6}contents: write\r?$/m);

    // Fix 8c: docker-compose default image digest-pinned to mysql:8.0.46@sha256:...
    expect(composeYml).toContain(
      "image: ${DB_MYSQL_IMAGE:-mysql:8.0.46@sha256:7dcddc01f13bab2f15cde676d44d01f61fc9f99fe7785e86196dfc07d358ae2b}",
    );
  });
});
