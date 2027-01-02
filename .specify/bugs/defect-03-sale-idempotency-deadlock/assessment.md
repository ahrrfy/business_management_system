# Bug Assessment: POS `sales.create` InnoDB Gap-Lock Deadlock (`ER_LOCK_DEADLOCK`) Under 50–200-Way Single-SKU Burst (`DEFECT-03`)

- **Slug**: defect-03-sale-idempotency-deadlock
- **Created**: 2027-01-02
- **Source**: E2E Use-Case Protocol Step 5 (`chain6_concurrent_load.test.ts` — concurrent POS hot-SKU burst)
- **Verdict**: valid
- **Severity**: high

## Report (verbatim or summarized)

During a 50-way concurrent POS burst against a single hot SKU (`PAP-A4-80G`) in `sales.create`, `130` out of `150` concurrent calls (`86.7%`) exhausted all `3` internal retry attempts in `server/routers/saleRouter.ts` with MySQL `ER_LOCK_DEADLOCK` (`errno 1213`), surfacing an opaque `500` `"تعذّر إتمام البيع"` error to the caller and requiring multiple client-side retry rounds with the same `clientRequestId` to converge.

## Symptom

1. Under simultaneous `sales.create` bursts (`50+` concurrent POS requests with distinct `clientRequestId`s competing for stock on one SKU), MySQL InnoDB aborts ~86.7% of transactions with `ER_LOCK_DEADLOCK` (`errno 1213: Deadlock found when trying to get lock; try restarting transaction`).
2. `saleRouter.ts`'s `for (let attempt = 0; attempt < 3; attempt++)` retry loop exhausts its 2 retries within ~30–150ms because every retried transaction re-acquires the exact same missing-row InnoDB gap locks before reaching `INSERT`.
3. Although InnoDB transaction rollback preserves stock and ledger atomicity (zero negative stock, zero orphans, zero GL imbalance), POS clients without an automatic external retry loop receive `"تعذّر إتمام البيع"` instead of completing the sale or receiving a deterministic `"المخزون غير كافٍ"` business rejection on the first call.

## Reproduction

1. Seed `100`–`120` units of `PAP-A4-80G` on `MAIN` branch and open `2`–`4` concurrent cashier shifts.
2. Fire `150`–`200` concurrent `caller.sales.create` calls (`50` parallel promises per wave), each with a distinct `clientRequestId` (`load-hot-sale-1..N`) and `quantity: "1"`.
3. Observe pre-fix telemetry (`chain6_concurrent_load.json` at `2027-01-02T13:44:01Z`): `130 / 150` first-invocation calls failed with `"تعذّر إتمام البيع"` after exhausting `3` attempts due to `ER_LOCK_DEADLOCK` (`26.4 ops/sec`).

## Suspected Code Paths

- `server/services/sale/create.ts:539-564, 728-735` —
  1. **Gap-Lock Deadlock #1 (`idempotencyKeys` missing-row `FOR UPDATE` → `INSERT`)**: `createSaleInTxInner` calls `checkIdempotency(tx, "sale.create", input.clientRequestId, requestFingerprint, { forUpdate: true })` and `checkIdempotency(tx, "sale.create.semhash", ..., { forUpdate: true })` **before** inserting the reservation rows at line 729 (`reserveSaleIdempotencyInTx`). For fresh `clientRequestId`s (99.999% of POS traffic), the target keys do not exist yet, so `SELECT ... FOR UPDATE` on `uq_idempotency_op_key(operation, clientRequestId)` acquires overlapping **X Gap Locks** across all 50 concurrent transactions. When those transactions reach `reserveSaleIdempotencyInTx` (`INSERT INTO idempotencyKeys`), every transaction's Insert Intention Lock is blocked by the peers' Gap Locks, triggering immediate N-way `ER_LOCK_DEADLOCK` (`errno 1213`).
  2. **Gap-Lock Deadlock #2 (`invoices` unindexed `WHERE sourceId = ? FOR SHARE` → `INSERT INTO invoices`)**: Migration `0440` dropped the single-column `sourceId` index in favor of composite `uq_invoice_source(sourceType, sourceId)`. Line 555 executes `SELECT * FROM invoices WHERE sourceId = ? FOR SHARE LIMIT 1` without `sourceType` and with `.for("share")` on a non-existent `clientRequestId`, causing InnoDB to place `S` next-key / supremum gap locks across `invoices`. While 49 transactions wait on `shifts` (`FOR UPDATE`) or `products`/`productVariants` (`FOR UPDATE`) holding those `S` gap locks on `invoices`, the winning transaction holding the SKU X-lock reaches `tx.insert(invoices)` (`line ~3000`) and requests an Insert Intention Lock on `invoices` — deadlocking directly against the queued transactions!
- `server/routers/saleRouter.ts:1639, 1710` — Caps `createConfirmedPosSale` retries to `3` attempts (`attempt < 2`) with a flat `15..75ms` pause, insufficient for absorbing transient lock contention spikes during 50–200-way bursts.

## Root Cause Hypothesis

High confidence (100% verified by lock-graph trace against `drizzle/schema/coreAndIdentity.ts` and `drizzle/schema/salesAndReturns.ts`). Acquiring locking reads (`FOR UPDATE` on `idempotencyKeys` and unindexed `FOR SHARE` on `invoices.sourceId`) for **absent** `clientRequestId`s prior to `INSERT` creates mutually compatible Gap Locks across all concurrent transactions that subsequently conflict with each transaction's own `INSERT` Insert Intention Locks (both at `idempotencyKeys` reservation and after SKU lock acquisition at `invoices` insertion).

## Proposed Remediation

**Preferred (Surgical Minimal Diff)**:
1. **Eliminate Missing-Row Gap Locks in `server/services/sale/create.ts`**:
   - Perform the initial idempotency replay pre-check (`checkIdempotency` for `"sale.create"` and `"sale.create.semhash"`, plus indexed `invoices` lookup using `inArray(invoices.sourceType, ["POS", "ONLINE", "ORDER", "WORKORDER"])` + `eq(invoices.sourceId, input.clientRequestId)` or PK `eq(invoices.id, existingIdempRefId)`) as **non-locking MVCC reads** (zero gap locks on fresh keys, zero full-table scan on `invoices`).
   - Claim fresh keys atomically via `reserveSaleIdempotencyInTx` (`INSERT INTO idempotencyKeys`), which acquires only record-level `LOCK_X | LOCK_REC_NOT_GAP` on distinct keys while preserving uncommitted `refId = 0` X-locks for `lookupPreflightSaleOutcome` (`FOR SHARE/UPDATE NOWAIT` → `UNKNOWN_IN_FLIGHT`).
   - On `ER_DUP_ENTRY` during `reserveSaleIdempotencyInTx` (the rare concurrent duplicate `clientRequestId` submission or post-snapshot `FENCE_IF_UNCOMMITTED` `refId = -1` race), perform an exact-record current read (`checkIdempotency(..., { forUpdate: true })` + PK `FOR SHARE` replay read on `invoices` and its child rows) so fenced keys still throw `CONFLICT`, mismatched payloads still throw `CONFLICT`, and concurrent duplicate submissions replay cleanly without `REPEATABLE READ` snapshot skew.
2. **Bounded Progressive Jittered Retries in `server/routers/saleRouter.ts`**:
   - Raise `sales.create`'s bounded transaction retry ceiling around `createConfirmedPosSale` from `3` to `8` attempts (`MAX_POS_SALE_TX_ATTEMPTS = 8`) with progressive bounded jitter on `ER_LOCK_DEADLOCK` and up to 2 bounded retries on transient `ER_LOCK_WAIT_TIMEOUT`.
3. **Enterprise 700-Operation Verification (`chain6_concurrent_load.test.ts`)**:
   - Upgrade `chain6_concurrent_load.test.ts` to `500` concurrent Purchase Orders (`80`-way concurrency across `10` suppliers, `20` SKUs, `4` buyers) + `200` concurrent hot-SKU POS sales competing for `120` units of `PAP-A4-80G` across `4` concurrent open cashier shifts with **zero client-side retry wrapper**, asserting `0` uncaught deadlocks, `120` sales, `80` `"المخزون غير كافٍ"` rejections on first call, `0` final stock, `0` orphans, and `0.00` Trial Balance & subledger drift.

## Risks & Considerations

- **Offline Preflight Fencing & Replay Parity**: Must verify `server/services/__tests__/offlineReplay.test.ts`, `idempotency.test.ts`, `idempotencyFramework.test.ts`, and `posExternalPayment.test.ts` all pass unchanged so `UNKNOWN_IN_FLIGHT`, `FENCED_NOT_COMMITTED`, and payload-mismatch `CONFLICT` contracts remain 100% intact.
- **Repository Guards**: Keep zero new raw `TRPCError` messages and zero data-layer imports in `saleRouter.ts` so all repository guards (`pnpm check:guards`) pass 100%.

## Open Questions

- None.
