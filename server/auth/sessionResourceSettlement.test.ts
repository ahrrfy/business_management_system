import { afterEach, describe, expect, it, vi } from "vitest";
import type { Request } from "express";
import { SignJWT } from "jose";
import { COOKIE_NAME } from "../../shared/const";
import { roles, userSessions, users } from "../../drizzle/schema";
import { getDb } from "../db";
import { createContext } from "../context";
import { invalidateRolePolicyCache } from "../services/roleService";
import {
  computeSessionFingerprint,
  getSessionContext,
  invalidateAuthSessionCache,
  setAuthSessionCacheTestOverride,
  signSession,
  verifySession,
} from "./session";
import { signTwoFactorTicket, verifyTwoFactorTicket } from "./twoFactorTicket";

vi.mock("../db", () => ({ getDb: vi.fn() }));
afterEach(() => {
  setAuthSessionCacheTestOverride(null);
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.resetAllMocks();
});

describe("actual session SQL settlement", () => {
  it.each([true, false])(
    "drains a held SQL sibling before propagating a failed %s users query",
    async (failUser) => {
      vi.stubEnv("JWT_SECRET", "synthetic-session-resource-settlement-only");
      const request = { headers: { "user-agent": "resource-test" } } as Request;
      const token = await signSession(
        1,
        60000,
        request,
        undefined,
        undefined,
        1,
      );
      request.headers.cookie = `${COOKIE_NAME}=${token}`;
      let release!: (rows: never[]) => void;
      const held = new Promise<never[]>((resolve) => {
        release = resolve;
      });
      const failure = new Error("synthetic SQL failure");
      const started: unknown[] = [];
      vi.mocked(getDb).mockReturnValue({
        select: () => ({
          from: (table: unknown) => ({
            where: () => ({
              limit: () => {
                return {
                  then: (
                    resolve: (rows: never[]) => unknown,
                    reject: (error: unknown) => unknown,
                  ) => {
                    started.push(table);
                    return (
                      (table === users) === failUser
                        ? Promise.reject(failure)
                        : held
                    ).then(resolve, reject);
                  },
                };
              },
            }),
          }),
        }),
      } as unknown as NonNullable<ReturnType<typeof getDb>>);
      let settled = false;
      const outcome = getSessionContext(request).then(
        () => {
          settled = true;
          return null;
        },
        (error: unknown) => {
          settled = true;
          return error;
        },
      );
      for (let n = 0; n < 30 && started.length !== 2; n++)
        await new Promise((r) => setTimeout(r, 1));
      expect(started).toHaveLength(2);
      await new Promise((r) => setTimeout(r, 5));
      const settledBeforeSibling = settled;
      release([]);
      expect(await outcome).toBe(failure);
      expect(settledBeforeSibling).toBe(false);
      expect(started).toHaveLength(2); // Drizzle thenables must not execute twice while draining.
    },
  );

  it("rejects legacy tenant-bound cookies and 2FA tickets carrying companyId or companyCode", async () => {
    const secretStr = "synthetic-session-resource-settlement-only";
    vi.stubEnv("JWT_SECRET", secretStr);
    const secret = new TextEncoder().encode(secretStr);
    const request = { headers: { "user-agent": "resource-test" } } as Request;
    const nowSec = Math.floor(Date.now() / 1000);
    const fp = computeSessionFingerprint(request);

    const singleCompanyCookie = await signSession(1, 60000, request);
    expect(await verifySession(singleCompanyCookie, request)).toMatchObject({
      uid: 1,
    });

    const tenantCookie = await new SignJWT({ uid: 1, sid: 1, companyId: 2, fp })
      .setProtectedHeader({ alg: "HS256", typ: "JWT" })
      .setIssuedAt(nowSec)
      .setNotBefore(nowSec)
      .setExpirationTime(nowSec + 60)
      .sign(secret);
    expect(await verifySession(tenantCookie, request)).toBeNull();

    request.headers.cookie = `${COOKIE_NAME}=${tenantCookie}`;
    expect(await getSessionContext(request)).toEqual({
      user: null,
      sessionId: null,
      nativeClientId: null,
    });
    expect(getDb).not.toHaveBeenCalled();

    const singleCompany2fa = await signTwoFactorTicket(
      { uid: 1, remember: false },
      request,
    );
    expect(
      await verifyTwoFactorTicket(singleCompany2fa, request),
    ).toMatchObject({ uid: 1 });

    const tenant2fa = await new SignJWT({
      purpose: "2fa",
      uid: 1,
      remember: false,
      companyCode: "acme",
      fp,
    })
      .setProtectedHeader({ alg: "HS256", typ: "JWT" })
      .setIssuedAt(nowSec)
      .setNotBefore(nowSec)
      .setExpirationTime(nowSec + 60)
      .sign(secret);
    expect(await verifyTwoFactorTicket(tenant2fa, request)).toBeNull();
  });
});

describe("bounded 20s auth session and custom-role policy LRU cache", () => {
  it("bypasses cache by default in NODE_ENV=test and serves cached AuthUser + resolvedOperationPolicy when opted in with instant invalidation", async () => {
    vi.stubEnv("JWT_SECRET", "synthetic-session-cache-secret-for-unit-test");
    const req = { headers: { "user-agent": "cache-unit-agent" } } as Request;
    const res = {} as never;
    const now = new Date();
    const token = await signSession(7, 60_000, req, undefined, undefined, 42);
    req.headers.cookie = `${COOKIE_NAME}=${token}`;

    let userQueries = 0;
    let sessionQueries = 0;
    let roleQueries = 0;
    let activeRoleLabel = "محاسب خزينة";
    let userIsActive = true;

    vi.mocked(getDb).mockReturnValue({
      select: () => ({
        from: (table: unknown) => ({
          where: () => ({
            limit: async () => {
              if (table === users) {
                userQueries += 1;
                return [
                  {
                    id: 7,
                    openId: "local_7",
                    name: "موظف خزينة",
                    email: "treasury@example.com",
                    username: "treasury7",
                    passwordHash: "hash",
                    role: "accountant",
                    customRoleId: 9,
                    branchId: 1,
                    isActive: userIsActive,
                    isOwner: false,
                    permissionsOverride: null,
                    atomicPermissions: null,
                    operationalCaps: null,
                    operationPolicy: null,
                    operationPolicyRevision: 0,
                    sessionsValidFrom: new Date(now.getTime() - 10_000),
                  },
                ];
              }
              if (table === userSessions) {
                sessionQueries += 1;
                return [
                  {
                    id: 42,
                    userId: 7,
                    userAgent: "cache-unit-agent",
                    ipAddress: "127.0.0.1",
                    createdAt: now,
                    lastSeenAt: now,
                    expiresAt: new Date(now.getTime() + 600_000),
                    revokedAt: null,
                  },
                ];
              }
              if (table === roles) {
                roleQueries += 1;
                return [
                  {
                    id: 9,
                    key: "treasury_custom",
                    label: activeRoleLabel,
                    baseRole: "accountant",
                    permissions: { vouchers: "FULL", reports: "READ" },
                    atomicPermissions: null,
                    operationalCaps: null,
                    operationPolicy: null,
                    operationPolicyRevision: 3,
                    canSeeCost: true,
                    isSystem: false,
                    isActive: true,
                  },
                ];
              }
              return [];
            },
          }),
        }),
      }),
    } as unknown as NonNullable<ReturnType<typeof getDb>>);

    // 1. Default in NODE_ENV=test: bypassed on every call so DB mutations are seen immediately.
    const c1 = await createContext({ req, res });
    const c2 = await createContext({ req, res });
    expect(c1.user?.customRoleLabel).toBe("محاسب خزينة");
    expect(c2.user?.customRoleLabel).toBe("محاسب خزينة");
    expect({ userQueries, sessionQueries, roleQueries }).toEqual({
      userQueries: 2,
      sessionQueries: 2,
      roleQueries: 2,
    });

    // 2. Explicit opt-in: second batch hits cache with zero SQL queries and preserves resolved policy.
    setAuthSessionCacheTestOverride(true);
    userQueries = 0;
    sessionQueries = 0;
    roleQueries = 0;

    const hit1 = await createContext({ req, res });
    const hit2 = await createContext({ req, res });
    expect(hit1.user?.customRoleLabel).toBe("محاسب خزينة");
    expect(hit2.user?.customRoleLabel).toBe("محاسب خزينة");
    expect(
      Object.keys(hit2.user?.resolvedOperationPolicy?.grants ?? {}).length,
    ).toBeGreaterThan(1000);
    expect({ userQueries, sessionQueries, roleQueries }).toEqual({
      userQueries: 1,
      sessionQueries: 1,
      roleQueries: 1,
    });

    // 3. Role mutation invalidates role policy cache synchronously without waiting for TTL.
    activeRoleLabel = "محاسب خزينة اول";
    invalidateRolePolicyCache(9);
    const afterRoleUpdate = await createContext({ req, res });
    expect(afterRoleUpdate.user?.customRoleLabel).toBe("محاسب خزينة اول");
    expect({ userQueries, sessionQueries, roleQueries }).toEqual({
      userQueries: 1,
      sessionQueries: 1,
      roleQueries: 2,
    });

    // 4. User deactivation + invalidateAuthSessionCache evicts session immediately.
    userIsActive = false;
    invalidateAuthSessionCache(7);
    const afterUserRevoke = await createContext({ req, res });
    expect(afterUserRevoke.user).toBeNull();
  });
});
