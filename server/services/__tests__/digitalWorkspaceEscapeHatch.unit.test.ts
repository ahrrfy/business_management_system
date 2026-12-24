import { describe, expect, it, vi } from "vitest";
import { managerApprovalSchema } from "@shared/managerApproval";
import { AUDIT_ACTION_AR } from "@shared/auditTaxonomyData";
import { resolveAuditActionAr } from "@shared/auditPresentation";
import { evaluateManagerApprovalAuthority } from "../userService";
import { executeDigitalRefund, type DigitalRefundContext } from "../digitalCards/refundPayments";

describe("digitalWorkspaceEscapeHatch & manager username approval guards", () => {
  it("accepts username, identifier, or email across all PASSWORD managerApprovalSchema variants while rejecting blank credentials", () => {
    const pwdPayload = (key: string, value: string, secret = "SECRET", withMethod = false) => ({
      ...(withMethod ? { method: "PASSWORD" } : {}),
      [key]: value,
      password: secret,
    });
    expect(managerApprovalSchema.safeParse(pwdPayload("username", "manager", "SECRET", true)).success).toBe(true);
    expect(managerApprovalSchema.safeParse(pwdPayload("identifier", "manager", "SECRET", true)).success).toBe(true);
    expect(managerApprovalSchema.safeParse(pwdPayload("identifier", "manager")).success).toBe(true);
    expect(managerApprovalSchema.safeParse(pwdPayload("username", "manager")).success).toBe(true);
    expect(managerApprovalSchema.safeParse(pwdPayload("email", "manager@example.test")).success).toBe(true);
    expect(managerApprovalSchema.safeParse(pwdPayload("identifier", "   ", "SECRET", true)).success).toBe(false);
    expect(managerApprovalSchema.safeParse(pwdPayload("identifier", "manager", "")).success).toBe(false);
  });

  it("blocks expired manager accounts (accessExpiresAt) and expired temp passwords in evaluateManagerApprovalAuthority", async () => {
    const expiredAccess = await evaluateManagerApprovalAuthority({
      id: 12,
      role: "manager",
      isActive: true,
      accessExpiresAt: new Date(Date.now() - 60_000),
    });
    expect(expiredAccess).toEqual({ eligible: false, reason: "access_expired" });

    const expiredTempPwd = await evaluateManagerApprovalAuthority({
      id: 13,
      role: "manager",
      isActive: true,
      mustChangePassword: true,
      tempPasswordExpiresAt: new Date(Date.now() - 60_000),
    });
    expect(expiredTempPwd).toEqual({ eligible: false, reason: "temp_password_expired" });

    const activeManager = await evaluateManagerApprovalAuthority({
      id: 14,
      role: "manager",
      isActive: true,
      accessExpiresAt: new Date(Date.now() + 3_600_000),
    });
    expect(activeManager).toEqual({ eligible: true });
  });

  it("hard-blocks cashBucket === DRAWER when refunding a CARD digital sale so shift drawer cash is never drained", async () => {
    const fakeTx = {
      select: vi.fn(() => ({
        from: () => ({
          where: () => ({
            for: () => ({
              limit: async () => [
                {
                  id: 501,
                  branchId: 1,
                  invoiceId: null,
                  intentId: 99,
                  originalAttemptId: 44,
                  originalMethod: "CARD",
                  method: "CASH",
                  amount: "25000.00",
                  detailIds: [],
                  status: "EVIDENCED",
                  confirmedBy: 1,
                  normalizedReference: null,
                  receiptId: null,
                },
              ],
            }),
            limit: async () => [{ isOwner: true, isActive: true, role: "admin", explicitCaps: null }],
          }),
        }),
      })),
    } as never;

    const cardContext: DigitalRefundContext = {
      branchId: 1,
      invoiceId: null,
      intentId: 99,
      originalAttemptId: 44,
      originalMethod: "CARD",
      operationKey: "SETTLEMENT:99",
      amount: "25000.00",
      detailIds: [],
      reason: "رد عملية بطاقة لم تصدر",
      customerId: null,
      outcome: "REVERSAL",
    };

    await expect(
      executeDigitalRefund(
        fakeTx,
        cardContext,
        { method: "CASH", cashBucket: "DRAWER", shiftId: 2235 },
        { userId: 1, role: "admin", branchId: 1, isOwner: true },
      ),
    ).rejects.toThrow(/أصل القبض ليس نقداً في درج الكاشير/);
  });

  it("registers pure-Arabic audit taxonomy entries for workspace review release and unreadable quarantine", () => {
    for (const action of [
      "digitalCards.workspace.releasedToServerReview",
      "digitalCards.workspace.unreadableQuarantined",
    ]) {
      expect(AUDIT_ACTION_AR[action]).toBeTruthy();
      const rendered = resolveAuditActionAr(action, "SUCCESS");
      expect(/[A-Za-z]/.test(rendered)).toBe(false);
      expect(rendered.includes("›")).toBe(false);
    }
  });
});
