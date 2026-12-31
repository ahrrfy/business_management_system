import { readFileSync } from "node:fs";
import path from "node:path";
import { MySqlDialect } from "drizzle-orm/mysql-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HR_SPECIALIST_ROLE, diffFromTemplate } from "@shared/permissions";

const mysqlDialect = new MySqlDialect();

const mocks = vi.hoisted(() => ({
  verifyPayload: vi.fn(),
  resolveBranchDisplayName: vi.fn(),
  kioskBanner: vi.fn(),
  kioskLookup: vi.fn(),
  kioskPromotions: vi.fn(),
  resolveKioskDevice: vi.fn(),
  logAudit: vi.fn(),
  logAuditTx: vi.fn(),
  withTx: vi.fn(),
  requireDb: vi.fn(),
  getDb: vi.fn(),
}));

vi.mock("../barcodeService", () => ({
  verifyPayload: mocks.verifyPayload,
  resolveBranchDisplayName: mocks.resolveBranchDisplayName,
}));

vi.mock("../kioskService", () => ({
  kioskBanner: mocks.kioskBanner,
  kioskLookup: mocks.kioskLookup,
  kioskPromotions: mocks.kioskPromotions,
}));

vi.mock("../kioskDeviceService", () => ({
  createKioskDevice: vi.fn(),
  deleteKioskDevice: vi.fn(),
  deviceLoginByToken: vi.fn(),
  listKioskDevices: vi.fn(),
  resolveKioskDevice: mocks.resolveKioskDevice,
  rotateKioskDevice: vi.fn(),
  setKioskDeviceActive: vi.fn(),
  updateKioskDevice: vi.fn(),
}));

vi.mock("../auditService", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../auditService")>();
  return {
    ...actual,
    logAudit: mocks.logAudit,
    logAuditTx: mocks.logAuditTx,
  };
});

vi.mock("../tx", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../tx")>();
  return {
    ...actual,
    withTx: mocks.withTx,
    requireDb: mocks.requireDb,
  };
});

vi.mock("../../db", () => ({
  getDb: mocks.getDb,
}));

import {
  passwordResetTokens,
  stocktakeAssignments,
  stocktakeSessions,
  userSessions,
  users,
} from "../../../drizzle/schema";
import { hashPassword } from "../../auth/password";
import { authRouter } from "../../routers/authRouter";
import { barcodeRouter } from "../../routers/barcodeRouter";
import { kioskRouter } from "../../routers/kioskRouter";
import { isReadyStaffSession } from "../../trpc";
import {
  authenticatePin,
  resolvePortalIdentity,
} from "../countPortal/identity";
import { COUNT_COOKIE_NAME, signCountToken } from "../countPortal/token";
import {
  PASSWORD_RESET_GENERIC_ERROR,
  PASSWORD_RESET_MAX_ATTEMPTS,
  consumePasswordResetToken,
  hashInPersonResumeCode,
  hashPasswordResetToken,
  issueInPersonResumeCode,
  parsePasswordResetToken,
} from "../passwordResetService";

const TEST_CRYPTO_KEY =
  "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

function makeUser(overrides: Record<string, unknown> = {}) {
  return {
    id: 10,
    openId: "local_staff_10",
    name: "أحمد الموظف",
    email: "staff@test.local",
    username: "staff10",
    role: "cashier",
    branchId: 1,
    isOwner: false,
    isActive: true,
    mustChangePassword: false,
    totpEnabledAt: new Date("2026-01-01T00:00:00Z"),
    totpSecretEncrypted: "enc:secret",
    totpLastUsedStep: 59123456,
    passwordHash: "scrypt$00$00",
    pinHash: "scrypt$pin$hash",
    badgeBarcode: "sha256:raw-or-hashed-badge",
    roleLockedByInactiveCustomRole: false,
    studioShellOnly: false,
    permissionsOverride: null,
    atomicPermissions: null,
    operationPolicy: null,
    operationPolicyEnabled: false,
    operationPolicyRevision: 0,
    inheritedOperationPolicyRevision: 0,
    ...overrides,
  };
}

function makeCtx(
  userOverrides: Record<string, unknown> | null = {},
  reqOverrides: Record<string, unknown> = {},
) {
  return {
    req: {
      headers: {},
      ip: "127.0.0.1",
      socket: { remoteAddress: "127.0.0.1" },
      ...reqOverrides,
    },
    res: { cookie: vi.fn(), clearCookie: vi.fn() },
    sessionId: userOverrides === null ? null : 77,
    user: userOverrides === null ? null : makeUser(userOverrides),
  } as never;
}

/**
 * Tiny in-memory Drizzle query stub for unit-testing `passwordResetService`
 * without requiring a live MySQL server.
 */
function createPasswordResetMemoryTx(seed: {
  users: Array<{
    id: number;
    email: string | null;
    username: string | null;
    role: string;
    isOwner: boolean;
    isActive: boolean;
    passwordHash: string;
    sessionsValidFrom?: Date | null;
    mustChangePassword?: boolean;
  }>;
  tokens?: Array<{
    id: number;
    userId: number;
    lookupId: string;
    tokenHash: string;
    failedAttempts: number;
    expiresAt: Date;
    consumedAt: Date | null;
    invalidatedAt: Date | null;
    createdByUserId: number | null;
  }>;
  sessions?: Array<{
    id: number;
    userId: number;
    revokedAt: Date | null;
  }>;
}) {
  let nextTokenId = (seed.tokens?.length ?? 0) + 1;
  const state = {
    users: seed.users.map((u) => ({ ...u })),
    tokens: (seed.tokens ?? []).map((t) => ({ ...t })),
    sessions: (seed.sessions ?? []).map((s) => ({ ...s })),
  };

  function evalWhereClause(row: Record<string, any>, sqlStr: string, params: unknown[]): boolean {
    let paramIdx = 0;
    const nextParam = () => params[paramIdx++];

    // Evaluate simple SQL boolean expressions produced by drizzle-orm for unit harness
    const tokens = sqlStr.replace(/^\s*\(([\s\S]*)\)\s*$/, "$1");
    // Handle `or` at top level (e.g. `(`users`.`email` = ? or `users`.`username` = ?)`)
    const andParts = tokens.split(/\s+and\s+/i);
    for (const part of andParts) {
      const cleaned = part.trim().replace(/^\(([\s\S]*)\)$/, "$1");
      if (/\s+or\s+/i.test(cleaned)) {
        const orParts = cleaned.split(/\s+or\s+/i);
        let anyMatch = false;
        for (const op of orParts) {
          if (evalAtom(row, op.trim(), nextParam)) anyMatch = true;
        }
        if (!anyMatch) return false;
      } else {
        if (!evalAtom(row, cleaned, nextParam)) return false;
      }
    }
    return true;
  }

  function evalAtom(row: Record<string, any>, atom: string, nextParam: () => unknown): boolean {
    const colMatch = /`([^`]+)`(?:\.`([^`]+)`)?/.exec(atom);
    const col = colMatch?.[2] ?? colMatch?.[1];
    if (!col) return true;
    const actual = row[col];
    if (/\bis\s+null\b/i.test(atom)) return actual == null;
    if (/\bis\s+not\s+null\b/i.test(atom)) return actual != null;
    const val = nextParam();
    if (/\blike\b/i.test(atom)) {
      const pattern = String(val ?? "");
      return pattern.endsWith("%")
        ? String(actual ?? "").startsWith(pattern.slice(0, -1))
        : String(actual ?? "") === pattern;
    }
    if (/!=|<>/.test(atom)) return actual !== val;
    if (typeof actual === "string" && typeof val === "string") {
      return actual.toLowerCase() === val.toLowerCase();
    }
    return actual === val;
  }

  function matchesExpr(row: Record<string, any>, expr: any): boolean {
    if (!expr) return true;
    const compiled = mysqlDialect.sqlToQuery(expr);
    return evalWhereClause(row, compiled.sql, compiled.params);
  }

  function tableRows(table: unknown): Array<Record<string, any>> {
    if (table === users) return state.users;
    if (table === passwordResetTokens) return state.tokens;
    if (table === userSessions) return state.sessions;
    throw new Error("Unexpected table in passwordReset unit harness");
  }

  const tx = {
    select() {
      return {
        from(table: unknown) {
          let whereExpr: any = null;
          let maxRows: number | null = null;
          const chain: any = {
            where(expr: any) {
              whereExpr = expr;
              return chain;
            },
            for() {
              return chain;
            },
            limit(n: number) {
              maxRows = n;
              return chain;
            },
            then(resolve: any, reject: any) {
              try {
                const matched = tableRows(table).filter((r) => matchesExpr(r, whereExpr));
                const out = maxRows == null ? matched : matched.slice(0, maxRows);
                resolve(out.map((r) => ({ ...r })));
              } catch (e) {
                reject(e);
              }
            },
          };
          return chain;
        },
      };
    },
    insert(table: unknown) {
      return {
        values(val: Record<string, any>) {
          if (table === passwordResetTokens) {
            state.tokens.push({
              id: nextTokenId++,
              failedAttempts: 0,
              consumedAt: null,
              invalidatedAt: null,
              createdByUserId: null,
              ...val,
            } as any);
          } else {
            tableRows(table).push({ ...val });
          }
          return Promise.resolve();
        },
      };
    },
    update(table: unknown) {
      return {
        set(patch: Record<string, any>) {
          return {
            where(expr: any) {
              for (const row of tableRows(table)) {
                if (matchesExpr(row, expr)) {
                  Object.assign(row, patch);
                }
              }
              return Promise.resolve();
            },
          };
        },
      };
    },
  };

  return { tx, state };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("JWT_SECRET", "unit_test_jwt_secret_value");
  vi.stubEnv("INTEGRATIONS_ENCRYPTION_KEY", TEST_CRYPTO_KEY);
  vi.stubEnv("TWO_FACTOR_ENFORCEMENT", "on");
  mocks.getDb.mockReturnValue(null);
  mocks.resolveBranchDisplayName.mockResolvedValue("الفرع الرئيسي");
  mocks.resolveKioskDevice.mockResolvedValue(null);
  mocks.kioskBanner.mockResolvedValue([]);
  mocks.kioskLookup.mockResolvedValue(null);
  mocks.kioskPromotions.mockResolvedValue([]);
  mocks.logAudit.mockResolvedValue(undefined);
  mocks.logAuditTx.mockResolvedValue(undefined);
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("Package 1 — Fix 1: auth.me strips badgeBarcode and totpLastUsedStep", () => {
  it("omits badgeBarcode and totpLastUsedStep while preserving hasBadgeBarcode", async () => {
    const caller = authRouter.createCaller(
      makeCtx({
        badgeBarcode: "sha256:sensitive-badge-secret",
        totpLastUsedStep: 98765432,
        pinHash: "scrypt$secret",
        passwordHash: "scrypt$pwd",
        totpSecretEncrypted: "enc$totp",
      }),
    );

    const me = await caller.me();
    expect(me).not.toBeNull();
    expect(me).not.toHaveProperty("badgeBarcode");
    expect(me).not.toHaveProperty("totpLastUsedStep");
    expect(me).not.toHaveProperty("passwordHash");
    expect(me).not.toHaveProperty("totpSecretEncrypted");
    expect(me).not.toHaveProperty("pinHash");
    expect(me?.hasBadgeBarcode).toBe(true);
    expect(me?.hasPin).toBe(true);

    const callerWithoutBadge = authRouter.createCaller(
      makeCtx({ badgeBarcode: null, pinHash: null }),
    );
    const meNoBadge = await callerWithoutBadge.me();
    expect(meNoBadge).not.toHaveProperty("badgeBarcode");
    expect(meNoBadge).not.toHaveProperty("totpLastUsedStep");
    expect(meNoBadge?.hasBadgeBarcode).toBe(false);
    expect(meNoBadge?.hasPin).toBe(false);
  });
});

describe("Package 1 — Fix 2: isReadyStaffSession & barcode.verify gating", () => {
  it("isReadyStaffSession rejects every unready or restricted session state", () => {
    expect(isReadyStaffSession(null)).toBe(false);
    expect(isReadyStaffSession(undefined)).toBe(false);
    expect(isReadyStaffSession(makeUser({ isActive: false }))).toBe(false);
    expect(isReadyStaffSession(makeUser({ mustChangePassword: true }))).toBe(false);
    expect(
      isReadyStaffSession(makeUser({ role: "admin", totpEnabledAt: null })),
    ).toBe(false);
    expect(
      isReadyStaffSession(makeUser({ role: "manager", totpEnabledAt: null })),
    ).toBe(false);
    expect(
      isReadyStaffSession(makeUser({ roleLockedByInactiveCustomRole: true })),
    ).toBe(false);
    expect(isReadyStaffSession(makeUser({ studioShellOnly: true }))).toBe(false);
    expect(
      isReadyStaffSession(makeUser({ openId: "studio-temp:ephemeral-1" })),
    ).toBe(false);

    expect(isReadyStaffSession(makeUser({ role: "cashier" }))).toBe(true);
    expect(
      isReadyStaffSession(
        makeUser({ role: "admin", totpEnabledAt: new Date() }),
      ),
    ).toBe(true);
  });

  it.each([
    ["mustChangePassword", { role: "admin", isOwner: true, mustChangePassword: true }],
    ["pending 2FA admin", { role: "admin", isOwner: true, totpEnabledAt: null }],
    ["inactive custom role", { role: "user", roleLockedByInactiveCustomRole: true }],
    ["studioShellOnly", { role: "user", studioShellOnly: true }],
    ["studio-temp openId", { role: "user", openId: "studio-temp:42" }],
  ])(
    "treats unready session (%s) identically to unauthenticated public caller on barcode.verify",
    async (_label, overrides) => {
      mocks.verifyPayload.mockResolvedValue({
        valid: true,
        docType: "INV",
        number: "INV-1001",
        date: "2026-12-30",
        amount: "25000",
        branchId: 1,
        customerName: "علي حسين",
      });

      const caller = barcodeRouter.createCaller(makeCtx(overrides));
      const res = await caller.verify({ payload: "INV-1001" });

      expect(mocks.verifyPayload).toHaveBeenCalledWith("INV-1001", {
        allowUnsignedDbFallback: false,
        branchScopeId: null,
        allowPurchaseOrders: false,
      });
      expect(res.valid).toBe(true);
      expect(res).not.toHaveProperty("branchId");
      expect(res.customerName).toBe("ع*** ح***");
      expect(res.branchName).toBe("الفرع الرئيسي");
    },
  );

  it("blocks unsigned DB fallback for ready roles without sales/pos/workorders/store/purchases access", async () => {
    mocks.verifyPayload.mockResolvedValue({ valid: false });

    const courierCaller = barcodeRouter.createCaller(
      makeCtx({ role: "courier", branchId: 2 }),
    );
    await courierCaller.verify({ payload: "INV-999" });
    expect(mocks.verifyPayload).toHaveBeenLastCalledWith("INV-999", {
      allowUnsignedDbFallback: false,
      branchScopeId: 2,
      allowPurchaseOrders: false,
    });

    const hrOverride = diffFromTemplate(
      HR_SPECIALIST_ROLE.baseRole,
      HR_SPECIALIST_ROLE.permissions,
    );
    const hrCaller = barcodeRouter.createCaller(
      makeCtx({
        role: HR_SPECIALIST_ROLE.baseRole,
        branchId: 1,
        customRoleKey: HR_SPECIALIST_ROLE.key,
        permissionsOverride: hrOverride,
      }),
    );
    await hrCaller.verify({ payload: "ORD-100009" });
    expect(mocks.verifyPayload).toHaveBeenLastCalledWith("ORD-100009", {
      allowUnsignedDbFallback: false,
      branchScopeId: 1,
      allowPurchaseOrders: false,
    });
  });

  it("allows unsigned DB fallback for ready operational staff with proper branch and cost scope", async () => {
    mocks.verifyPayload.mockResolvedValue({
      valid: true,
      docType: "INV",
      number: "INV-2002",
      branchId: 2,
      customerName: "سارة محمد",
    });

    const cashierCaller = barcodeRouter.createCaller(
      makeCtx({ role: "cashier", branchId: 2 }),
    );
    const cashierRes = await cashierCaller.verify({ payload: "INV-2002" });
    expect(mocks.verifyPayload).toHaveBeenLastCalledWith("INV-2002", {
      allowUnsignedDbFallback: true,
      branchScopeId: 2,
      allowPurchaseOrders: false,
    });
    expect(cashierRes.customerName).toBe("سارة محمد");
    expect(cashierRes.branchId).toBe(2);

    const ownerCaller = barcodeRouter.createCaller(
      makeCtx({ role: "admin", isOwner: true, branchId: 1 }),
    );
    await ownerCaller.verify({ payload: "PO-2026-001" });
    expect(mocks.verifyPayload).toHaveBeenLastCalledWith("PO-2026-001", {
      allowUnsignedDbFallback: true,
      branchScopeId: null,
      allowPurchaseOrders: true,
    });
  });
});

describe("Package 1 — Fix 3: Stocktake Count Portal & /api/img/count-product readiness", () => {
  function mockPortalDb(opts: {
    pinHash?: string;
    userAssignmentUserId?: number;
  }) {
    const sessionRow = {
      id: 501,
      code: "CNT-SEC-1",
      name: "جرد الأمان",
      branchId: 1,
      status: "COUNTING",
    };
    const pinAssignment = {
      id: 601,
      sessionId: 501,
      name: "عامل خارجي",
      method: "PIN",
      userId: null,
      pinHash: opts.pinHash ?? null,
      status: "ACTIVE",
      lockedUntil: null,
    };
    const userAssignment = {
      id: 602,
      sessionId: 501,
      name: "موظف المخزن",
      method: "USER",
      userId: opts.userAssignmentUserId ?? 10,
      pinHash: null,
      status: "ACTIVE",
      lockedUntil: null,
    };

    const dbStub = {
      select() {
        return {
          from(table: unknown) {
            return {
              where(expr: any) {
                const compiled = expr ? mysqlDialect.sqlToQuery(expr) : { sql: "", params: [] };
                const rows =
                  table === stocktakeSessions
                    ? [sessionRow]
                    : table === stocktakeAssignments
                      ? compiled.params.includes("PIN") || compiled.params.includes(601)
                        ? [pinAssignment]
                        : [userAssignment]
                      : [];
                const chain: any = {
                  limit: () => Promise.resolve(rows.slice(0, 1)),
                  then: (res: any, rej: any) => Promise.resolve(rows).then(res, rej),
                };
                return chain;
              },
            };
          },
        };
      },
      update() {
        return {
          set() {
            return {
              where: () => Promise.resolve(),
            };
          },
        };
      },
    };
    mocks.requireDb.mockReturnValue(dbStub);
  }

  it("blocks unready ERP sessions from countPortal USER auth & identity while preserving PIN mode", async () => {
    const pinHash = await hashPassword("4321");
    mockPortalDb({ pinHash, userAssignmentUserId: 10 });

    // Unready ERP sessions must be rejected in USER mode
    for (const badUser of [
      makeUser({ mustChangePassword: true }),
      makeUser({ role: "admin", totpEnabledAt: null }),
      makeUser({ roleLockedByInactiveCustomRole: true }),
      makeUser({ studioShellOnly: true }),
      makeUser({ openId: "studio-temp:9" }),
    ]) {
      await expect(
        authenticatePin(badUser as never, { sessionCode: "CNT-SEC-1" }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });

      await expect(
        resolvePortalIdentity(
          { req: { headers: {} } as never, user: badUser as never },
          "CNT-SEC-1",
        ),
      ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    }

    // Valid PIN auth & PIN cookie continue working even if an unready ERP user exists in context
    const unreadyAdmin = makeUser({ role: "admin", totpEnabledAt: null });
    const pinAuth = await authenticatePin(unreadyAdmin as never, {
      sessionCode: "CNT-SEC-1",
      pin: "4321",
    });
    expect(pinAuth.mode).toBe("PIN");
    expect(pinAuth.token).toBeTruthy();

    const pinCookie = `${COUNT_COOKIE_NAME}=${await signCountToken(501, 601)}`;
    const resolvedViaPin = await resolvePortalIdentity(
      {
        req: { headers: { cookie: pinCookie } } as never,
        user: unreadyAdmin as never,
      },
      "CNT-SEC-1",
    );
    expect(resolvedViaPin.mode).toBe("PIN");
    expect(resolvedViaPin.countedByUserId).toBeNull();

    // Ready ERP user succeeds in USER mode
    const readyStaff = makeUser({ role: "warehouse" });
    const userAuth = await authenticatePin(readyStaff as never, {
      sessionCode: "CNT-SEC-1",
    });
    expect(userAuth.mode).toBe("USER");
    const resolvedViaUser = await resolvePortalIdentity(
      { req: { headers: {} } as never, user: readyStaff as never },
      "CNT-SEC-1",
    );
    expect(resolvedViaUser.mode).toBe("USER");
    expect(resolvedViaUser.countedByUserId).toBe(10);
  });

  it("routes /api/img/count-product through authenticateExpressRequest + isReadyStaffSession instead of raw getSessionContext", () => {
    const src = readFileSync(
      path.resolve(process.cwd(), "server/imageRoute.ts"),
      "utf8",
    );
    const start = src.indexOf('r.get("/count-product/:sessionCode/:id"');
    const end = src.indexOf('r.get("/kiosk-product/:id"', start);
    const handler = src.slice(start, end);
    expect(handler).toContain("authenticateExpressRequest(req)");
    expect(handler).toContain("isReadyStaffSession(auth.user)");
    expect(handler).not.toContain("getSessionContext(req)");
  });
});

describe("Package 1 — Fix 4: 6-digit in-person password reset hardening", () => {
  it("never derives lookupId from 6-digit code in parsePasswordResetToken or issueInPersonResumeCode", async () => {
    expect(parsePasswordResetToken(" 482915 ")).toEqual({
      token: "482915",
      lookupId: null,
    });

    const mem = createPasswordResetMemoryTx({
      users: [
        {
          id: 2,
          email: "cashier@test.local",
          username: "cashier1",
          role: "cashier",
          isOwner: false,
          isActive: true,
          passwordHash: await hashPassword("OldPass!123"),
        },
      ],
    });
    mocks.withTx.mockImplementation(async (fn: any) => fn(mem.tx));

    const issued = await issueInPersonResumeCode(2, {
      userId: 1,
      branchId: 1,
      role: "admin",
      isOwner: true,
    });

    expect(issued.code).toMatch(/^\d{6}$/);
    expect(mem.state.tokens).toHaveLength(1);
    const row = mem.state.tokens[0];
    expect(row.lookupId.startsWith("R6-")).toBe(true);
    expect(row.lookupId).toHaveLength(16); // Exact fit for CHAR(16)
    expect(row.lookupId).not.toContain(issued.code);
    expect(row.tokenHash).toMatch(/^[a-f0-9]{64}$/);
    expect(row.tokenHash).toBe(hashInPersonResumeCode(row.lookupId, issued.code));
    expect(row.tokenHash).not.toBe(issued.code);
  });

  it("fails closed when 6-digit code is submitted without identifier (both tRPC middleware and service)", async () => {
    const publicCaller = authRouter.createCaller(makeCtx(null));
    await expect(
      publicCaller.resetPasswordWithToken({
        token: "482915",
        newPassword: "NewStrong!123",
      }),
    ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    expect(mocks.withTx).not.toHaveBeenCalled();

    await expect(
      consumePasswordResetToken("482915", "NewStrong!123"),
    ).rejects.toThrow(PASSWORD_RESET_GENERIC_ERROR);
    expect(mocks.withTx).not.toHaveBeenCalled();
  });

  it("increments failedAttempts on every wrong 6-digit guess and invalidates after 5 misses", async () => {
    const mem = createPasswordResetMemoryTx({
      users: [
        {
          id: 2,
          email: "cashier@test.local",
          username: "cashier1",
          role: "cashier",
          isOwner: false,
          isActive: true,
          passwordHash: await hashPassword("OldPass!123"),
        },
      ],
      sessions: [{ id: 100, userId: 2, revokedAt: null }],
    });
    mocks.withTx.mockImplementation(async (fn: any) => fn(mem.tx));

    const issued = await issueInPersonResumeCode(2, {
      userId: 1,
      branchId: 1,
      role: "admin",
      isOwner: true,
    });
    const wrongCode = issued.code === "111111" ? "222222" : "111111";

    for (let i = 1; i <= PASSWORD_RESET_MAX_ATTEMPTS; i++) {
      await expect(
        consumePasswordResetToken(issued.code === wrongCode ? "333333" : wrongCode, "NewStrong!123", undefined, {
          identifier: "CASHIER1",
        }),
      ).rejects.toThrow(PASSWORD_RESET_GENERIC_ERROR);
      expect(mem.state.tokens[0].failedAttempts).toBe(i);
    }

    expect(mem.state.tokens[0].invalidatedAt).not.toBeNull();

    // Even the real code must now fail after lockout
    await expect(
      consumePasswordResetToken(issued.code, "NewStrong!123", undefined, {
        identifier: "cashier1",
      }),
    ).rejects.toThrow(PASSWORD_RESET_GENERIC_ERROR);
  });

  it("consumes valid 6-digit code once with matching identifier and preserves rolling-deploy compatibility for legacy R6-<digits> rows", async () => {
    const mem = createPasswordResetMemoryTx({
      users: [
        {
          id: 2,
          email: "cashier@test.local",
          username: "cashier1",
          role: "cashier",
          isOwner: false,
          isActive: true,
          passwordHash: await hashPassword("OldPass!123"),
        },
      ],
      sessions: [{ id: 100, userId: 2, revokedAt: null }],
    });
    mocks.withTx.mockImplementation(async (fn: any) => fn(mem.tx));

    const issued = await issueInPersonResumeCode(2, {
      userId: 1,
      branchId: 1,
      role: "admin",
      isOwner: true,
    });

    const consumed = await consumePasswordResetToken(
      issued.code,
      "FreshPass!456",
      undefined,
      { identifier: "cashier@test.local" },
    );
    expect(consumed.userId).toBe(2);
    expect(mem.state.tokens[0].consumedAt).not.toBeNull();
    expect(mem.state.sessions[0].revokedAt).not.toBeNull();

    // Replay must fail
    await expect(
      consumePasswordResetToken(issued.code, "AnotherPass!789", undefined, {
        identifier: "cashier@test.local",
      }),
    ).rejects.toThrow(PASSWORD_RESET_GENERIC_ERROR);

    // Rolling deploy backward-compat: legacy R6-<6digits> row with unsalted hash still works with identifier
    mem.state.tokens.push({
      id: 99,
      userId: 2,
      lookupId: "R6-654321",
      tokenHash: hashPasswordResetToken("654321"),
      failedAttempts: 0,
      expiresAt: new Date(Date.now() + 60_000),
      consumedAt: null,
      invalidatedAt: null,
      createdByUserId: 1,
    });
    const legacyRes = await consumePasswordResetToken(
      "654321",
      "LegacyCompat!789",
      undefined,
      { identifier: "cashier1" },
    );
    expect(legacyRes.userId).toBe(2);
  });

  it("Login.tsx collects and sends identifier for 6-digit reset codes", () => {
    const loginSrc = readFileSync(
      path.resolve(process.cwd(), "client/src/pages/Login.tsx"),
      "utf8",
    );
    expect(loginSrc).toContain('id="resetIdentifier"');
    expect(loginSrc).toContain("isSixDigitResetCode");
    expect(loginSrc).toContain("identifier: trimmedResetIdentifier");
  });
});

describe("Package 1 — Fix 5: kioskRead enforces isReadyStaffSession & catalog module parity", () => {
  it.each([
    ["mustChangePassword", { role: "admin", isOwner: true, mustChangePassword: true }],
    ["pending 2FA admin", { role: "admin", isOwner: true, totpEnabledAt: null }],
    ["inactive custom role", { role: "user", roleLockedByInactiveCustomRole: true }],
    ["studioShellOnly", { role: "user", studioShellOnly: true }],
    ["studio-temp openId", { role: "user", openId: "studio-temp:5" }],
    ["courier without catalog module", { role: "courier", branchId: 1 }],
  ])(
    "downgrades %s to public fallback on kiosk.banner and kiosk.lookup",
    async (_label, overrides) => {
      const caller = kioskRouter.createCaller(makeCtx(overrides));
      await caller.banner({ branchId: 2 });
      expect(mocks.kioskBanner).toHaveBeenLastCalledWith(2, {
        publicOnly: true,
        limit: 100,
      });

      await caller.lookup({ branchId: 2, barcode: "6291041500213" });
      expect(mocks.kioskLookup).toHaveBeenLastCalledWith("6291041500213", 2, {
        publicOnly: true,
      });
    },
  );

  it("preserves full kiosk catalog access for ready staff (branch-locked unless admin/owner) and valid kiosk devices", async () => {
    const cashierCaller = kioskRouter.createCaller(
      makeCtx({ role: "cashier", branchId: 1 }),
    );
    await cashierCaller.banner({ branchId: 2 });
    // Locked to cashier's branch 1, full kiosk catalog (not publicOnly)
    expect(mocks.kioskBanner).toHaveBeenLastCalledWith(1, undefined);

    const adminCaller = kioskRouter.createCaller(
      makeCtx({ role: "admin", isOwner: true, branchId: 1 }),
    );
    await adminCaller.banner({ branchId: 2 });
    // Ready admin can cross branches with full kiosk catalog
    expect(mocks.kioskBanner).toHaveBeenLastCalledWith(2, undefined);

    // Valid kiosk device cookie still works even if an unready ERP user is on ctx.user
    mocks.resolveKioskDevice.mockResolvedValueOnce({
      deviceId: 5,
      branchId: 3,
      tokenPrefix: "kde_12345678",
    });
    const deviceWithUnreadyUser = kioskRouter.createCaller(
      makeCtx({ role: "admin", totpEnabledAt: null }),
    );
    await deviceWithUnreadyUser.banner({ branchId: 1 });
    expect(mocks.kioskBanner).toHaveBeenLastCalledWith(3, undefined);
  });
});
