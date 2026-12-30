# Package 9 Test & Verification (`pkg9-assets-exchange-cards-zakat-installments`)

## Automated Verification Results (TZ=UTC)
1. **Operation Permissions Generator**: `node scripts/generate-operation-permissions.mjs` PASS (`1584` exact operations, `1325` delegable).
2. **TypeScript Static Type Check (`pnpm check`)**: PASS (0 errors).
3. **ESLint (`pnpm check:lint` + re-verified touched `exchangeRouter.ts` & `buyUsd.ts`)**: PASS (0 errors, 0 warnings).
4. **Error Message Contract Guard (`node scripts/check-error-messages.mjs`)**: PASS (`2955` plain messages <= baseline, zero regressions).
5. **Unit & Posting Producer Tests (`TZ=UTC`)**:
   - `server/services/__tests__/wave4FinanceTreasuryLifecycle.unit.test.ts`: **15/15 PASS**
   - `server/services/__tests__/postingProfiles.test.ts`: **26/26 PASS**
   - `server/services/__tests__/postingProducerCoverage.test.ts`: **3/3 PASS** (including `sellUsdAtExchange` `EXCHANGE_DEPOSIT_USD_CASH` producer)
   - **Total**: **44/44 PASS**

## Status
**CLOSED** (verified locally in isolated worktree; zero commits/pushes/deploys).
