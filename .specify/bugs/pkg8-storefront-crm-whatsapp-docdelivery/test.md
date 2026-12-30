# Package 8 Test & Verification Report (`pkg8-storefront-crm-whatsapp-docdelivery`)

## Commands Executed (Isolated Worktree, `TZ=UTC`)

1. `node scripts/generate-operation-permissions.mjs`: **PASS (`1578` exact operations, `1321` delegable)**
2. `pnpm check` (`tsc --noEmit`): **PASS (0 errors)**
3. `pnpm check:lint` (`eslint . --max-warnings 0`): **PASS (0 warnings, 0 errors)**
4. `node scripts/check-error-messages.mjs`: **PASS (`2955` raw messages <= `2957` baseline, `0` bare errors)**
5. `vitest run --config vitest.unit.config.ts`:
   - `server/services/__tests__/pkg1RbacAuth2faPrintParity.unit.test.ts` (**7/7 PASS**)
   - `server/services/__tests__/pr6DeliveryConsignmentProduction.unit.test.ts` (**6/6 PASS**)
   - Total: **13/13 PASS**

## Verified Remediations

- Partial-shipping-discount coupons preserved across `createSaleInTx`, `dispatchOnlineOrder`, `dispatchInvoice`, and `workflow/preview`.
- Expired online-order revival validates active coupon/program status, expiry, and limits via hardened `confirmCouponReservationForOnlineOrder`, and re-reserves partial-shipping coupons cleanly.
- Counter-pickup online orders can now be invoiced and marked `DELIVERED` atomically via `storeAdmin.orders.completeCounterPickup`.
- Storefront customer creation/edits populate `searchNorm` and match active customers across all phone slots; GDPR deletion clears `searchNorm`.
- Inbox template picker unlocked for `channels: READ` staff; fake local-only sends blocked on WhatsApp media & `TIKTOK`/`STORE`; Inbox messages bounded and search upgraded.
- WhatsApp broadcast circuit breaker requires `CIRCUIT_MIN_SAMPLE = 10`; `strictPreview` switch and backend `requireOptIn: true` estimates aligned; graceful shutdown drains in-flight outbox dispatches.
- Branchless Owners/Admins unblocked on Contacts, Aftercare, Sales Pipeline, and Morning Push; `sales_rep` can mark deals `WON` via `invoices.salesRepId`; `documentDelivery` IDORs, `131047` phone matching, post-return totals, and bad-debt PDF claims fixed; `OrderFulfillment.tsx` gates write buttons by `canFulfill`.
