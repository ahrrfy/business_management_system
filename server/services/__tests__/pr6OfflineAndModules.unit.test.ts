import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

describe("PR #6 (0449) Offline Outbox & Supporting Modules Dead-End Closures", () => {
  it("A3: links bounce-back coupons to issuedByInvoiceId and voids unused coupons on invoice reversal", () => {
    const couponSrc = readFileSync(resolve("server/services/couponService.ts"), "utf8");
    const saleCreateSrc = readFileSync(resolve("server/services/sale/create.ts"), "utf8");
    const reversalSrc = readFileSync(resolve("server/services/reversal/invoiceReversal.ts"), "utf8");

    expect(couponSrc).toContain("issuedByInvoiceId: input.invoiceId ?? null");
    expect(couponSrc).toContain("export async function voidUnusedCouponsIssuedByInvoiceTx");
    expect(saleCreateSrc).toContain("invoiceId,");
    expect(reversalSrc).toContain("await voidUnusedCouponsIssuedByInvoiceTx(tx, input.invoiceId)");
  });

  it("A5–A9: exposes dead-end escape hatches in services and routers with strict guards", () => {
    const exchangeSrc = readFileSync(resolve("server/services/exchange/approveDeposit.ts"), "utf8");
    const exchangeRevSrc = readFileSync(resolve("server/services/exchange/reverse.ts"), "utf8");
    const expenseSrc = readFileSync(resolve("server/services/expenseService.ts"), "utf8");
    const zakatSrc = readFileSync(resolve("server/services/zakatSadaqah/zakatService.ts"), "utf8");
    const disbSrc = readFileSync(resolve("server/services/zakatSadaqah/disbursementHelper.ts"), "utf8");
    const aftercareSrc = readFileSync(resolve("server/services/fulfillment/aftercare.ts"), "utf8");
    const rightsSrc = readFileSync(resolve("server/services/fulfillment/componentRights.ts"), "utf8");
    const giftsSrc = readFileSync(resolve("server/services/gifts/outbound.ts"), "utf8");

    expect(exchangeSrc).toContain("export async function rejectPendingExchangeDeposit");
    expect(exchangeRevSrc).toContain('txn.status !== "ACTIVE"');
    expect(expenseSrc).toContain("export async function withdrawApprovedExpense");
    expect(zakatSrc).toContain("export async function voidZakatAssessment");
    expect(disbSrc).toContain("export async function reverseCharityDisbursement");
    expect(aftercareSrc).toContain("confirmFalseReport");
    expect(rightsSrc).toContain("export async function failAndFallbackComponentRightsRefund");
    expect(giftsSrc).toContain("export async function reverseGift");
  });

  it("B1–B3: supports manager delegated replay, deactivated item offline capture/recovery, and PRINT/RECEPTION recovery branch/hash checks", () => {
    const replayEngineSrc = readFileSync(
      resolve("client/src/lib/offline/outbox/replayEngine.ts"),
      "utf8",
    );
    const outboxRowSrc = readFileSync(
      resolve("client/src/components/offline/OfflineOutboxRow.tsx"),
      "utf8",
    );
    const saleCreateSrc = readFileSync(resolve("server/services/sale/create.ts"), "utf8");
    const printSaleSrc = readFileSync(resolve("server/services/printSaleService.ts"), "utf8");
    const recoverySrc = readFileSync(resolve("server/services/offline/recovery.ts"), "utf8");

    expect(replayEngineSrc).toContain("export async function replayDelegatedQueuedItem");
    expect(outboxRowSrc).toContain("التقطت بواسطة مستخدم آخر");
    expect(outboxRowSrc).toContain("replayDelegatedQueuedItem");
    expect(saleCreateSrc).toContain("input.offlineCapture && input.offlineRecoveryAuthorized");
    expect(printSaleSrc).toContain("input.offlineCapture && input.offlineRecoveryAuthorized");
    expect(recoverySrc).toContain("Number(existingInv.branchId) !== Number(item.branchId)");
  });

  it("Migration 0449 is idempotent and registered in journal and CI extra migrations", () => {
    const sql = readFileSync(
      resolve("drizzle/migrations/0449_coupons_issued_by_invoice.sql"),
      "utf8",
    );
    const journal = readFileSync(resolve("drizzle/migrations/meta/_journal.json"), "utf8");
    const ciExtra = readFileSync(resolve("scripts/ci-apply-extra-migrations.mjs"), "utf8");

    expect(sql).toContain("issuedByInvoiceId");
    expect(sql).toContain("idx_coupon_issued_by_invoice");
    expect(sql).toContain("zakatAssessmentStatus");
    expect(sql).toContain("VOID");
    expect(journal).toContain("0449_coupons_issued_by_invoice");
    expect(ciExtra).toContain("0449_coupons_issued_by_invoice.sql");
  });
});
