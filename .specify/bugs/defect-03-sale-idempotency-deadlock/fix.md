# Bug Fix: POS `sales.create` InnoDB Gap-Lock Deadlock (`ER_LOCK_DEADLOCK`) Under 50–200-Way Single-SKU Burst (`DEFECT-03`)

- **Slug**: defect-03-sale-idempotency-deadlock
- **Fixed**: 2027-01-02
- **Assessment**: ./assessment.md
- **Status**: applied

## Summary

Eliminated the two compounding missing-row InnoDB gap-lock deadlocks in `createSaleInTxInner` (`server/services/sale/create.ts`) by switching the initial `idempotencyKeys` and `invoices` replay pre-checks to non-locking indexed MVCC reads and claiming fresh keys atomically via `reserveSaleIdempotencyInTx` (`INSERT`) with current-read (`FOR UPDATE` / `FOR SHARE`) conflict and replay resolution only on `ER_DUP_ENTRY`. Hardened `sales.create` in `server/routers/saleRouter.ts` with bounded progressive jittered retries (`MAX_POS_SALE_TX_ATTEMPTS = 8`), and upgraded `chain6_concurrent_load.test.ts` to full 700-operation enterprise concurrency (`500` concurrent Purchase Orders + `200` concurrent hot-SKU POS sales competing for `120` units of `PAP-A4-80G` with zero client-side retry wrapper).

## Changes

| File | Change | Notes |
|------|--------|-------|
| `server/services/sale/create.ts` | modified | Replaced missing-row `checkIdempotency(..., { forUpdate: true })` and unindexed `invoices.sourceId` `FOR SHARE` scan with non-locking MVCC fast-path checks (`eq(invoices.id, existingIdempRefId)` or composite-indexed `inArray(invoices.sourceType, ...) + eq(invoices.sourceId, ...)`), followed by atomic `reserveSaleIdempotencyInTx` (`INSERT`) and exact-record current-read resolution (`forUpdate: true` + PK `FOR SHARE` on `invoices` and child rows) only on `ER_DUP_ENTRY`. |
| `server/routers/saleRouter.ts` | modified | Upgraded `sales.create` transaction retry ceiling around `createConfirmedPosSale` from `3` (`attempt < 3` / `attempt < 2`) to `8` (`attempt < 8` / `attempt < 7`) bounded jittered attempts via `pauseIfRetryableDbError`, preserving exact line numbers (`+2/-2` zero-line-shift diff) so `check:operation-permissions` passes unchanged. |
| `server/services/__tests__/e2eUseCaseProtocol/chain6_concurrent_load.test.ts` | modified | Upgraded to 700-operation enterprise load scale: Wave 1 (`500` concurrent POs across `10` suppliers, `20` SKUs, `4` buyers at `80`-way concurrency) + Wave 2 (`200` concurrent hot-SKU POS sales competing for `120` units of `PAP-A4-80G` across `4` concurrent open cashier shifts with zero client-side retry wrapper, asserting `0` uncaught deadlocks, `120` sales, `80` `"المخزون غير كافٍ"` rejections on first invocation, `5`-way concurrent duplicate-key idempotent replay + payload-mismatch `CONFLICT`, `0` final stock, `0` orphans, and `0.00` Trial Balance & subledger reconciliation drift); also fixed `productVariants.variantName` typing (`0` TypeScript errors in `check:test-types`). |

## Tests Added or Updated

- `server/services/__tests__/e2eUseCaseProtocol/chain6_concurrent_load.test.ts` — 700-operation enterprise concurrency verification (`500` POs + `200` hot-SKU POS sales + `5`-way concurrent duplicate-key replay & conflict check).
- Regression suites verified (`127/127` tests passed):
  - `server/lib/__tests__/retryDup.test.ts` (`9/9`)
  - `server/services/__tests__/idempotencyFramework.test.ts` (`16/16`)
  - `server/services/__tests__/idempotency.test.ts` (`7/7`)
  - `server/services/__tests__/posExternalPayment.test.ts` (`22/22`)
  - `server/services/__tests__/offlineReplay.test.ts` (`14/14`)
  - `server/routers/__tests__/salesReturnCartIdempotency.test.ts` (`29/29`)
  - `server/services/__tests__/saleDeliveryDispatch.test.ts` (`29/29`)
  - `server/services/__tests__/e2eUseCaseProtocol/chain6_concurrent_load.test.ts` (`1/1` — `700` concurrent operations in `7.48s`)

## Local Verification

- Commands run:
  - `TZ=UTC TEST_DATABASE_URL="mysql://root:testpw@127.0.0.1:3325/erp_e2e_load_dev_test" node ./node_modules/vitest/vitest.mjs run server/services/__tests__/e2eUseCaseProtocol/chain6_concurrent_load.test.ts` → passed (`700/700` operations, `0` uncaught deadlocks, `0` drift, `7.48s`)
  - `TZ=UTC TEST_DATABASE_URL="mysql://root:testpw@127.0.0.1:3325/erp_e2e_load_dev_test" node ./node_modules/vitest/vitest.mjs run server/lib/__tests__/retryDup.test.ts server/services/__tests__/idempotencyFramework.test.ts server/services/__tests__/idempotency.test.ts server/services/__tests__/posExternalPayment.test.ts server/services/__tests__/offlineReplay.test.ts server/routers/__tests__/salesReturnCartIdempotency.test.ts server/services/__tests__/saleDeliveryDispatch.test.ts` → passed (`126/126` tests)
  - `node scripts/check-operation-permissions.mjs && node scripts/check-operation-permissions.mjs --selftest && node scripts/check-layer-imports.mjs && node scripts/check-error-messages.mjs` + `check:test-types` & `check:lint` on owned files → `0` TS errors, `0` ESLint errors/warnings, `0` guard violations (`check:operation-permissions` green).

## Deviations from Assessment

None.

## Follow-ups

- Verified and documented in `./test.md`.
