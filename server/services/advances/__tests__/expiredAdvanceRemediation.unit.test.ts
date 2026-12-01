import { describe, expect, it } from "vitest";
import {
  isExpiredLoanRequestCandidate,
  validateResolveExpiredLoanInput,
} from "../expiredAdvanceRemediation";

describe("expiredAdvanceRemediation pure unit helpers", () => {
  it("identifies expired loan requests strictly when status is PENDING or APPROVED and payrollPeriod < currentPeriod", () => {
    expect(
      isExpiredLoanRequestCandidate(
        { status: "PENDING", payrollPeriod: "2026-11" },
        "2026-12",
      ),
    ).toBe(true);
    expect(
      isExpiredLoanRequestCandidate(
        { status: "APPROVED", payrollPeriod: "2026-11" },
        "2026-12",
      ),
    ).toBe(true);
    expect(
      isExpiredLoanRequestCandidate(
        { status: "PENDING", payrollPeriod: "2026-12" },
        "2026-12",
      ),
    ).toBe(false);
    expect(
      isExpiredLoanRequestCandidate(
        { status: "DISBURSED", payrollPeriod: "2026-11" },
        "2026-12",
      ),
    ).toBe(false);
    expect(
      isExpiredLoanRequestCandidate(
        { status: "CANCELLED", payrollPeriod: "2026-11" },
        "2026-12",
      ),
    ).toBe(false);
    expect(
      isExpiredLoanRequestCandidate(
        { status: "PENDING", payrollPeriod: null },
        "2026-12",
      ),
    ).toBe(false);
  });

  it("enforces attestation reason length, clientRequestId, and cashBucket rules", () => {
    expect(() =>
      validateResolveExpiredLoanInput({
        loanRequestId: 1,
        action: "CANCEL",
        reason: "ok",
        clientRequestId: "",
      }),
    ).toThrow(/3 أحرف/);

    expect(() =>
      validateResolveExpiredLoanInput({
        loanRequestId: 1,
        action: "RECOVER_HANDED_CASH",
        reason: "قصير",
        clientRequestId: "exp-1",
      }),
    ).toThrow(/10 أحرف/);

    expect(() =>
      validateResolveExpiredLoanInput({
        loanRequestId: 1,
        action: "DISBURSE_LATE",
        reason: "صرف متأخر بموافقة المالك لشهر 2026-11",
        clientRequestId: "exp-2",
      }),
    ).toThrow(/مصدر النقد/);

    expect(() =>
      validateResolveExpiredLoanInput({
        loanRequestId: 1,
        action: "REISSUE_CURRENT_PERIOD",
        reason: "إعادة إصدار للشهر الجديد",
        clientRequestId: "   ",
      }),
    ).toThrow(/clientRequestId/);

    expect(() =>
      validateResolveExpiredLoanInput({
        loanRequestId: 1,
        action: "REISSUE_CURRENT_PERIOD",
        reason: "إعادة إصدار للشهر الجديد",
        clientRequestId: "x".repeat(81),
      }),
    ).toThrow(/80/);

    expect(
      validateResolveExpiredLoanInput({
        loanRequestId: 5,
        action: "DISBURSE_LATE",
        reason: "صرف متأخر بموافقة المالك لشهر 2026-11",
        cashBucket: "TREASURY",
        clientRequestId: "exp-3",
      }),
    ).toEqual({
      reason: "صرف متأخر بموافقة المالك لشهر 2026-11",
      clientRequestId: "exp-3",
      targetMode: "OTHER_DEDUCTION",
    });
  });
});
