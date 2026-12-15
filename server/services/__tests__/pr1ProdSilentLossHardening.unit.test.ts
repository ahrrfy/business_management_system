import { describe, expect, it } from "vitest";
import { MySqlDialect } from "drizzle-orm/mysql-core";
import {
  classifyR2Failure,
  ImageStoreUnavailableError,
} from "../../lib/imageStore/resilience";
import { normalizePunchTime } from "../hrDevices/types";
import { consignmentCustomerCreditDedupeFilter } from "../delivery/consignmentCreditKeys";
import { backgroundOperationFailureCount } from "../../lib/backgroundJobRunner";
import { rethrowIfTransactionFatal } from "../../lib/txFatalError";
import {
  buildOutboxOverridePayload,
  canBypassUnreadableOutbox,
  isShiftOutboxUnreadable,
} from "../../../client/src/components/shifts/OutboxReadErrorOverridePanel";

const mysqlDialect = new MySqlDialect();

describe("PR #1: Production, Silent-Loss & Urgent Hardening", () => {
  it("B4: classifies ImageStoreUnavailableError as transient so R2 sync retries instead of poisoning status", () => {
    expect(
      classifyR2Failure(new ImageStoreUnavailableError("circuit_open", "circuit open")),
    ).toBe("transient");
    expect(
      classifyR2Failure(new ImageStoreUnavailableError("queue_timeout", "queue timeout")),
    ).toBe("transient");
  });

  it("B6: normalizePunchTime rejects impossible calendar dates, pre-2020 dates, and >15m future skew", () => {
    // Fixed reference: 2026-12-15 12:00:00 UTC => 2026-12-15 15:00:00 Asia/Baghdad
    const fixedNow = Date.UTC(2026, 11, 15, 12, 0, 0);

    expect(normalizePunchTime("2026-12-15 14:55:00", fixedNow)).toBe("2026-12-15 14:55:00");
    expect(normalizePunchTime("2026-12-15 15:10:00", fixedNow)).toBe("2026-12-15 15:10:00");
    // > 15 minutes ahead of Baghdad clock (15:16 > 15:15)
    expect(normalizePunchTime("2026-12-15 15:16:00", fixedNow)).toBeNull();
    // Impossible calendar dates
    expect(normalizePunchTime("2026-02-30 10:00:00", fixedNow)).toBeNull();
    expect(normalizePunchTime("2026-13-01 10:00:00", fixedNow)).toBeNull();
    expect(normalizePunchTime("2026-04-31 10:00:00", fixedNow)).toBeNull();
    // Pre-2020 CMOS reset dates
    expect(normalizePunchTime("2019-12-31 23:59:59", fixedNow)).toBeNull();
    expect(normalizePunchTime("1970-01-01 00:00:00", fixedNow)).toBeNull();
  });

  it("E3: consignmentCustomerCreditDedupeFilter emits scoped SQL clauses for all settlement keys", () => {
    const query = mysqlDialect.sqlToQuery(
      consignmentCustomerCreditDedupeFilter(42, {
        invoiceId: 99,
        includeFulfillmentCharges: true,
        includeExcess: true,
      }),
    );
    expect(query.params).toContain("PAYMENT_IN:COURIER_DELIVERY:42");
    expect(query.params).toContain("PAYMENT_IN:WRITEOFF:CN:42");
    expect(query.params).toContain("PAYMENT_IN:DELIVERY_RECONCILE:42");
    expect(query.params).toContain("ONLINE_COD_PAY:99");
    expect(query.sql).toContain("FULFILLMENT_CHARGE_CUSTODY:REMIT:%:");
    expect(query.params).toContain(42);
  });

  it("H3: backgroundOperationFailureCount surfaces non-zero failures for immediate audit alerting", () => {
    expect(backgroundOperationFailureCount({ claimed: 5, processed: 3, failedCount: 2 })).toBe(2);
    expect(backgroundOperationFailureCount({ failed: 1 })).toBe(1);
    expect(backgroundOperationFailureCount({ claimed: 5, processed: 5, failedCount: 0 })).toBe(0);
    expect(backgroundOperationFailureCount(null)).toBe(0);
  });

  it("C2: rethrowIfTransactionFatal rethrows MySQL lock/connection fatals but allows business errors", () => {
    expect(() =>
      rethrowIfTransactionFatal({ code: "ER_LOCK_WAIT_TIMEOUT", message: "Lock wait timeout" }),
    ).toThrow();
    expect(() =>
      rethrowIfTransactionFatal({ code: "ECONNRESET", message: "Connection reset" }),
    ).toThrow();
    expect(() =>
      rethrowIfTransactionFatal(new Error("Normal validation error")),
    ).not.toThrow();
  });

  it("C3: unreadable shift outbox fails closed until manager-approved emergency override is complete", () => {
    const okSummary = { status: "ok" as const, queued: 0, queuedTotal: 0, unreadableCount: 0 };
    const errSummary = {
      status: "error" as const,
      queued: 0 as const,
      queuedTotal: 0 as const,
      unreadableCount: 0,
      error: "IndexedDB unavailable",
    };

    expect(isShiftOutboxUnreadable(okSummary)).toBe(false);
    expect(isShiftOutboxUnreadable(errSummary)).toBe(true);

    // Cashier blocked without manager approval
    expect(
      canBypassUnreadableOutbox({
        summary: errSummary,
        isElevatedRole: false,
        overrideChecked: true,
        overrideReason: "مراجعة ورقية كاملة للدرج",
        managerApproval: null,
      }),
    ).toBe(false);

    // Elevated manager blocked if reason too short
    expect(
      canBypassUnreadableOutbox({
        summary: errSummary,
        isElevatedRole: true,
        overrideChecked: true,
        overrideReason: "قصير",
        managerApproval: null,
      }),
    ).toBe(false);

    // Elevated manager allowed with valid reason + confirmation
    expect(
      canBypassUnreadableOutbox({
        summary: errSummary,
        isElevatedRole: true,
        overrideChecked: true,
        overrideReason: "تم جرد الإيصالات الورقية والدرج بالكامل",
        managerApproval: null,
      }),
    ).toBe(true);

    expect(
      buildOutboxOverridePayload({
        summary: errSummary,
        overrideChecked: true,
        overrideReason: "  تم جرد الدرج ورقياً  ",
      }),
    ).toEqual({
      reason: "تم جرد الدرج ورقياً",
      errorMessage: "IndexedDB unavailable",
      unreadableCount: 0,
    });
  });
});
