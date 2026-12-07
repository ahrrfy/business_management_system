import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  reportViewerProcedure,
  returnsProcedure,
  router,
} from "../../trpc";
import { getCardSummary } from "../../services/cardAccountService";
import { canAutoApproveRecoveryPriceOverride } from "../../services/offline/recovery";
import { authRouter } from "../authRouter";
import { offlineRouter } from "../offlineRouter";
import { payrollRouter } from "../payrollRouter";
import { periodLockRouter } from "../periodLockRouter";
import { printAuditRouter } from "../printAuditRouter";

const REPO_ROOT = path.resolve(import.meta.dirname, "../../..");

function readRepoFile(relPath: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, relPath), "utf8");
}

function makeCtx(userOverrides: Record<string, unknown> = {}) {
  return {
    req: { headers: {}, ip: "127.0.0.1", socket: { remoteAddress: "127.0.0.1" } },
    res: { cookie() {}, clearCookie() {} },
    sessionId: 1,
    user: {
      id: 41,
      openId: "u-41",
      name: "Test User",
      role: "cashier",
      branchId: 1,
      isOwner: false,
      isActive: true,
      mustChangePassword: false,
      passwordHash: "scrypt$00$00",
      totpEnabledAt: new Date(),
      lockedUntil: null,
      permissionsOverride: null,
      atomicPermissions: null,
      ...userOverrides,
    },
  } as never;
}

describe("APP-01: returnsProcedure enforces mustChangePassword (assertSessionSecurityReady)", () => {
  const probe = router({
    doReturn: returnsProcedure.mutation(() => ({ ok: true })),
  });

  it("blocks cashier with mustChangePassword=true on returnsProcedure", async () => {
    const caller = probe.createCaller(
      makeCtx({ role: "cashier", branchId: 1, mustChangePassword: true }),
    );
    await expect(caller.doReturn()).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
  });

  it("blocks admin/owner with mustChangePassword=true even through canonical path", async () => {
    const caller = probe.createCaller(
      makeCtx({ role: "admin", branchId: 1, isOwner: true, mustChangePassword: true }),
    );
    await expect(caller.doReturn()).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
  });

  it("allows cashier with mustChangePassword=false and assigned branch", async () => {
    const caller = probe.createCaller(
      makeCtx({ role: "cashier", branchId: 1, mustChangePassword: false }),
    );
    await expect(caller.doReturn()).resolves.toEqual({ ok: true });
  });
});

describe("APP-02: fail-closed branchId==null across reportViewer, offline, cardAccount, printAudit", () => {
  const reportProbe = router({
    view: reportViewerProcedure.query(({ ctx }) => ({
      scopedBranchId: ctx.scopedBranchId,
      canCrossBranches: ctx.canCrossBranches,
    })),
  });

  it("reportViewerProcedure rejects non-cross-branch manager/accountant/auditor with branchId=null", async () => {
    for (const role of ["manager", "accountant", "auditor"] as const) {
      const caller = reportProbe.createCaller(makeCtx({ role, branchId: null }));
      await expect(caller.view()).rejects.toMatchObject({ code: "FORBIDDEN" });
    }
  });

  it("reportViewerProcedure allows admin with branchId=null and branch-scoped manager with assigned branch", async () => {
    const adminCaller = reportProbe.createCaller(makeCtx({ role: "admin", branchId: null }));
    await expect(adminCaller.view()).resolves.toEqual({
      scopedBranchId: undefined,
      canCrossBranches: true,
    });

    const mgrCaller = reportProbe.createCaller(makeCtx({ role: "manager", branchId: 3 }));
    await expect(mgrCaller.view()).resolves.toEqual({
      scopedBranchId: 3,
      canCrossBranches: false,
    });
  });

  it("cardAccountService.getCardSummary fails closed when non-admin has branchId=null or requests foreign branch", async () => {
    await expect(
      getCardSummary({ branchId: 2 }, { role: "manager", branchId: null }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      getCardSummary({ branchId: 2 }, { role: "manager", branchId: 1 }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("offlineRouter.stockSnapshot fails closed when non-cross-branch user has branchId=null", async () => {
    const caller = offlineRouter.createCaller(
      makeCtx({ role: "manager", branchId: null }),
    );
    await expect(caller.stockSnapshot({ branchId: 2 })).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
  });

  it("printAuditRouter fails closed on null or foreign branchId for non-admin users", async () => {
    const reqPayload = {
      requestId: "req-print-0001",
      documentId: 10,
      branchId: 2,
      channel: "BROWSER" as const,
      copies: 1,
    };

    const mgrNullBranch = printAuditRouter.createCaller(
      makeCtx({
        role: "manager",
        branchId: null,
        atomicPermissions: { "governance.print_audit.view": true },
      }),
    );
    await expect(
      mgrNullBranch.requestPurchase({ ...reqPayload, documentType: "PURCHASE_RETURN" }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      mgrNullBranch.requestTreasury({ ...reqPayload, documentType: "VOUCHER" }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      mgrNullBranch.requestReport({ ...reqPayload, documentType: "CUSTOMER_STATEMENT" }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    const mgrBranch1 = printAuditRouter.createCaller(
      makeCtx({
        role: "manager",
        branchId: 1,
        atomicPermissions: { "governance.print_audit.view": true },
      }),
    );
    await expect(
      mgrBranch1.requestPurchase({ ...reqPayload, documentType: "PURCHASE_RETURN" }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      mgrBranch1.requestTreasury({ ...reqPayload, documentType: "VOUCHER" }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });
});

describe("APP-03: printPos.getSaleByNumber restricts to PRINT_SERVICES shifts & fails closed on null branch", () => {
  it("joins shifts and filters PRINT_SERVICES + fails closed on null branchId", () => {
    const src = readRepoFile("server/routers/printPosRouter.ts");
    const idx = src.indexOf("getSaleByNumber:");
    const slice = src.slice(idx, idx + 2200);
    expect(slice).toContain(".innerJoin(shifts, eq(invoices.shiftId, shifts.id))");
    expect(slice).toContain('eq(shifts.shiftType, "PRINT_SERVICES")');
    expect(slice).toContain("if (!elevated && ctx.user.branchId == null)");
  });
});

describe("APP-04: authenticated password gates enforce account lockout", () => {
  it("authRouter.twoFactorSetupStart rejects locked account immediately", async () => {
    const lockedUntil = new Date(Date.now() + 10 * 60_000);
    const caller = authRouter.createCaller(
      makeCtx({ role: "admin", branchId: 1, lockedUntil }),
    );
    await expect(
      caller.twoFactorSetupStart({ password: "AnyPassword123!" }),
    ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
  });

  it("periodLockRouter.unlock rejects locked account immediately", async () => {
    const lockedUntil = new Date(Date.now() + 10 * 60_000);
    const caller = periodLockRouter.createCaller(
      makeCtx({
        role: "admin",
        branchId: 1,
        lockedUntil,
        atomicPermissions: { "treasury.period.reopen": true },
      }),
    );
    await expect(
      caller.unlock({
        expectedPeriodId: 1,
        reason: "Legitimate period unlock audit reason",
        password: "AnyPassword123!",
      }),
    ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
  });

  it("systemRouter.assertPassword enforces account lockout and records failures", () => {
    const src = readRepoFile("server/routers/systemRouter.ts");
    expect(src).toContain("isAccountAuthenticationLocked");
    expect(src).toContain("recordAccountAuthenticationFailure");
    expect(src).toContain("clearAccountAuthenticationFailures");
  });
});

describe("APP-05: SSE stream eviction on auth/HR security state transitions", () => {
  it("authRouter evicts realtime streams on changePassword and twoFactorDisable", () => {
    const src = readRepoFile("server/routers/authRouter.ts");
    const disableBlock = src.slice(src.indexOf("twoFactorDisable:"), src.indexOf("twoFactorRegenerateCodes:"));
    expect(disableBlock).toContain("evictUserRealtimeStreams(fresh.id)");
    const changePwBlock = src.slice(src.indexOf("changePassword:"), src.indexOf("revokeMySessions:"));
    expect(changePwBlock).toContain("evictUserRealtimeStreams(ctx.user.id)");
  });

  it("employeeTransferService and employeeService evict realtime streams post-commit", () => {
    const transferSrc = readRepoFile("server/services/employeeTransferService.ts");
    expect(transferSrc).toContain("evictUserRealtimeStreams(linkedUserId)");

    const empSrc = readRepoFile("server/services/employeeService.ts");
    const matches = empSrc.match(/evictUserRealtimeStreams\(linkedUserId\)/g) ?? [];
    expect(matches.length).toBeGreaterThanOrEqual(3);
  });
});

describe("APP-06: payroll advance repayment branch isolation & maker authorization order", () => {
  it("payrollRouter.requestAdvanceRepayment rejects foreign branchId from branch-scoped manager", async () => {
    const caller = payrollRouter.createCaller(
      makeCtx({ role: "manager", branchId: 1 }),
    );
    await expect(
      caller.requestAdvanceRepayment({
        employeeId: 99,
        branchId: 2,
        amount: "500.00",
        paymentMethod: "TRANSFER",
        referenceNumber: "REF-123",
        transactionDate: "2026-12-07",
        evidenceNote: "Cross-branch probe",
        clientRequestId: "11111111-1111-4111-8111-111111111111",
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("advanceRepayment checks assertActiveMaker before querying employeeAdvances balance", () => {
    const src = readRepoFile("server/services/payroll/advanceRepayment.ts");
    const fnStart = src.indexOf("export async function createAdvanceRepaymentRequest");
    const fnBody = src.slice(fnStart, fnStart + 4500);
    const makerIdx = fnBody.indexOf("await assertActiveMaker(tx, actor, effectiveBranchId);");
    const advIdx = fnBody.indexOf(".from(employeeAdvances)");
    expect(makerIdx).toBeGreaterThan(0);
    expect(advIdx).toBeGreaterThan(makerIdx);
  });
});

describe("APP-07: countPortal lockedUntil enforcement, unified UNAUTHORIZED, no peer force-close", () => {
  it("enforces lockedUntil across identity, submit, and finish and removes peer bulk-close", () => {
    const identitySrc = readRepoFile("server/services/countPortal/identity.ts");
    expect(identitySrc).not.toContain('code: "NOT_FOUND"');
    expect(identitySrc).toContain("assignment.lockedUntil && new Date(assignment.lockedUntil).getTime() > nowMs");

    const submitSrc = readRepoFile("server/services/countPortal/submit.ts");
    expect(submitSrc).toContain("asg.lockedUntil && new Date(asg.lockedUntil).getTime() > Date.now()");

    const finishSrc = readRepoFile("server/services/countPortal/finish.ts");
    expect(finishSrc).toContain("me.lockedUntil && new Date(me.lockedUntil).getTime() > Date.now()");
    expect(finishSrc).toContain("remainingActive.length === 0");
    expect(finishSrc).not.toContain('eq(stocktakeAssignments.status, "ACTIVE")');
  });
});

describe("APP-09: kiosk public fallback restriction & safe IP extraction", () => {
  it("bounds anonymous kiosk access to showInStore=true + limit and drops raw X-Forwarded-For", () => {
    const routerSrc = readRepoFile("server/routers/kioskRouter.ts");
    expect(routerSrc).toContain("isPublicFallback: true");
    expect(routerSrc).toContain("publicOnly: true, limit: KIOSK_PUBLIC_BANNER_LIMIT");

    const svcSrc = readRepoFile("server/services/kioskService.ts");
    expect(svcSrc).toContain("eq(products.showInStore, true)");
    expect(svcSrc).toContain("out.slice(0, effectiveLimit)");

    const devSrc = readRepoFile("server/services/kioskDeviceService.ts");
    expect(devSrc).not.toContain("x-forwarded-for");
    expect(devSrc).toContain("req.ip || req.socket?.remoteAddress");
  });
});

describe("APP-10 (recovery): offline recovery requires verified proof before auto priceOverrideApproved", () => {
  it("denies auto priceOverrideApproved for missing/failed/unverified cryptographic proof", () => {
    expect(
      canAutoApproveRecoveryPriceOverride(
        { rejectCode: "FORBIDDEN" },
        { cryptoProofVerifiedAtQuarantine: false },
      ),
    ).toBe(false);

    expect(
      canAutoApproveRecoveryPriceOverride(
        { rejectCode: "PRECONDITION_FAILED" },
        { legacyMissingProof: true },
      ),
    ).toBe(false);

    expect(
      canAutoApproveRecoveryPriceOverride(
        { rejectCode: "PRECONDITION_FAILED" },
        {
          quarantineClassification: "INVALID_SIGNATURE",
          cryptoProofVerifiedAtQuarantine: false,
        },
      ),
    ).toBe(false);
  });

  it("allows auto priceOverrideApproved for cryptographically verified or standard closed-shift items", () => {
    expect(
      canAutoApproveRecoveryPriceOverride(
        { rejectCode: "FORBIDDEN" },
        {
          quarantineClassification: "LATE_ARRIVAL_BEYOND_GRACE_CRYPTO_VERIFIED",
          cryptoProofVerifiedAtQuarantine: true,
        },
      ),
    ).toBe(true);

    expect(
      canAutoApproveRecoveryPriceOverride(
        { rejectCode: "PRECONDITION_FAILED" },
        {},
      ),
    ).toBe(true);
  });
});

describe("APP-11: manager PIN oracle closed & branchId ?? 1 fallbacks removed", () => {
  it("saleRouter unifies PIN failure message and scopes all non-admin/non-owner approvers", () => {
    const src = readRepoFile("server/routers/saleRouter.ts");
    expect(src).not.toContain("لم يتم تعيين رمز PIN لهذا المدير بعد");
    expect(src).toContain('u.isOwner !== true &&\n    u.role !== "admin"');
  });

  it("catalogRouter, userRouter, and roleRouter have zero branchId ?? 1 fallbacks", () => {
    for (const rel of [
      "server/routers/catalogRouter.ts",
      "server/routers/userRouter.ts",
      "server/routers/roleRouter.ts",
    ]) {
      expect(readRepoFile(rel)).not.toContain("branchId ?? 1");
    }
  });
});
