---
name: zakat-sadaqah-governance
description: Use when implementing, modifying, or auditing Zakat, Sadaqah, invoice-linked charity pools, Sharia commercial inventory valuation, or related Iraqi Unified Accounting System entries and financial statements in AlRoya BMS.
---

# Zakat & Sadaqah Governance (AlRoya BMS)

## Overview

Enforces the owner-locked Sharia, operational, and Iraqi Unified Accounting invariants for monthly invoice-linked Sadaqah and annual capital Zakat in AlRoya BMS. Every IQD accrued or disbursed must satisfy the five-part money trail (`CLAUDE.md` §5) using `decimal.js` inside `withTx`.

## When to Use

- Touching `shared/sadaqahRuleEngine.ts`, `shared/zakatCalculator.ts`, `server/services/zakatSadaqah/**`, or `/zakat-sadaqah` UI.
- Modifying invoice lifecycle paths (`sale/*`, `returns/*`, `workOrder/deliver|reverseDelivery`, `delivery/*`, `voucher/invoiceAllocation.ts`) that affect completed-sale Sadaqah sync.
- Editing Chart of Accounts, `postingEngine.ts`, `reportsFinancialService.ts`, or `statutoryReports.ts` for charity or Zakat balances.

## Core Invariants (Non-Negotiable Contract)

### 1. Sadaqah Deduction & Profit Guard (`حماية الربح افتراضياً`)
- **Eligibility threshold** (`minInvoiceAmount`) checks **net merchandise/service sale value** (`total - returnedTotal - deliveryFee`, excluding pass-through delivery fees).
- **Realized invoice profit** (`realizedProfit`) = net revenue minus owned COGS, consignment supplier share, and invoice gift cost. If `realizedProfit <= 0` ⇒ **`0.00` IQD**.
- **`FIXED_AMOUNT` mode**: All-or-nothing profit protection. If `fixedAmount >= realizedProfit` ⇒ **`0.00` IQD** (`PROTECTED_ZERO`). **NEVER** clamp or take `min(fixedAmount, profit * cap)`. An invoice of `1,000` with `250` profit and `250` fixed Sadaqah yields **`0.00`**.
- **`PROFIT_PERCENTAGE` mode**: Percentage (`0 < ratePercent < 100`) is multiplied against **`realizedProfit`** (never gross/net invoice total): `allocated = round2(realizedProfit * ratePercent / 100)`, leaving `(100 - ratePercent)%` of profit for the company.

### 2. Completed Sales Only (`الفواتير التامة البيع فقط`), Strict Issue-Date Cutoff (`2026-11-01`), & Delivery Remittance Rollover
- **Strict Effective Issue-Date Cutoff**: **`2026-11-01`** (`SADAQAH_EFFECTIVE_START_DATE` / `SADAQAH_EFFECTIVE_START_MONTH = "2026-11"`). Invoices issued before `2026-11-01` (`invoices.invoiceDate < 2026-11-01`) **NEVER** accrue Sadaqah (`0.00` IQD), even if their credit balance is paid or their delivery consignment is remitted in `2026-11` or later.
- **Month-by-Month Pool (`كل شهر بشهره`) & End-of-Month Delivery Rollover**:
  - Each month (`2026-11`, `2026-12`, ...) has its own independent Sadaqah pool starting at `0.00`, scheduled for disbursement at month-end (only post-disbursement return `sadaqah_carryovers` carry forward).
  - Delivery orders (`>= 2026-11-01`) assigned to couriers/delivery companies remain `NOT_COMPLETED` (`0.00` IQD) until **both** delivery and financial remittance (`التوريد`: `moneyStatus IN ('SETTLED','NOT_APPLICABLE')`). Orders dispatched near the end of Month `M` and remitted in Month `M+1` remain `0.00` in Month `M` and automatically accrue into Month `M+1`'s pool upon remittance.
- **Zero-Strain Performance Contract**:
  - `getZakatSadaqahOverview` must remain **100% lock-free read-only** using `readCharityLiabilityBalances` (indexed `uq_entry_dedupe` / `journalLines` lookup, never `getFinancialPosition`).
  - Month pool reconciliation and rule previews must use sargable date-range predicates (`collectMonthCandidateInvoiceIdsTx`, never `COALESCE(paymentDate, invoiceDate)`) and batched `IN (...)` fact builders (`buildInvoiceSadaqahFactsBatchTx`, never `N+1` per-invoice SQL loops).
- An invoice accrues Sadaqah **if and only if** ALL hold:
  1. `invoices.status === 'PAID'` (`!CANCELLED && !RETURNED && !SUPERSEDED`, and NOT `PENDING` or `PARTIALLY_PAID` — **no partial-payment proration**).
  2. Work orders are `DELIVERED`.
  3. Any linked `deliveryConsignments` shipment is settled/delivered (never while `DISPATCHED` / `IN_TRANSIT` or returned).
- **Returns / Reversals**:
  - Open (undisbursed) month: re-evaluate live invoice; if net drops below threshold or profit drops `<= fixedAmount`, reverse the accrued Sadaqah to `0.00` atomically.
  - Already-disbursed month: **never mutate closed/disbursed runs**; insert a negative carryover record (`sadaqah_carryovers`) deducted automatically from the next monthly run, and expose any resulting debit balance on `SADAQAH_PAYABLE` as `sadaqahPrepaidAsset` in `getFinancialPosition` so Assets − Liabilities matches P&L to the dinar.
  - Rule changes / pausing (`isActive = false`): never retroactively wipe already-accrued open-month pools or generate carryovers on unreturned `DISBURSED` invoices unless `retroactiveCurrentMonth` (`forceCurrentRule`) is explicitly invoked on an open month with an active rule.

### 3. Accounting Separation & Dual-Engine Sync
- **Sadaqah = Institutional Transfer Expense**:
  - Accrual: `Dr SADAQAH_EXPENSE (5690 / Iraqi 381) / Cr SADAQAH_PAYABLE (2685 / Iraqi 2685)`.
  - Disbursement: `Dr SADAQAH_PAYABLE / Cr CASH|TREASURY_CASH|CARD_BANK|PAYMENT_WALLET` (`receipts` + `PAYMENT_OUT_SADAQAH_SETTLEMENT` — **zero duplicate expense** in `reportsFinancialService.ts` or `financialActivity.ts`).
- **Zakat = Capital Charge on Equity (Never Operating Expense)**:
  - Accrual upon certificate approval: `Dr RETAINED_EARNINGS (3200 / Iraqi 216) or OWNER_CURRENT (3300 / Iraqi 221) / Cr ZAKAT_PAYABLE (2692 / Iraqi 2692)`. Never post Zakat to `5000` Expenses.
  - Payment (lump-sum or installments): `Dr ZAKAT_PAYABLE / Cr Cash/Bank/Wallet` until `Σ = 0`.
- **Mandatory 5-file Role Sync**: Any role change must stay synchronized across `chartSeed.ts`, `iraqiUnifiedChartSeed.ts`, `postingEngine.ts`, `doubleEntryRoleLabels.ts`, and `reportsFinancialService.ts` (for `OFF`-mode derived Balance Sheet & P&L).

### 4. Zakat Base & Annual October Schedule (Sunni Fiqh & AAOIFI Standard 35)
- **Fixed Annual Schedule (`شهر 10 الميلادي`)**:
  - Company capital Zakat is strictly **annual (`سنوياً`)**, anchored to **Gregorian Month `10` (`تشرين الأول` / October)** every year (`ZAKAT_ANNUAL_DUE_MONTH = 10`, first scheduled annual cycle `2027-10` via `ZAKAT_EFFECTIVE_FIRST_DUE_YEAR = 2027` after the `2026-11` launch).
  - **Default Calendar & Rate**: Because the company's Zakat cycle is anchored to a fixed Gregorian month (`365/366` days vs `354` lunar days), `calendarType` defaults to **`GREGORIAN` (`2.5775%`)** (`ZAKAT_DEFAULT_CALENDAR_TYPE`) in strict compliance with the four Sunni schools (`المذاهب الأربعة`), Islamic Fiqh Academy rulings, and AAOIFI Sharia Standard No. 35 §3/1/2 (compensating for the ~11 solar-day difference; `HIJRI` `2.5%` remains switchable before approval).
  - **No Duplicate Annual Zakat (`لا ثِنَى في الصدقة`)**: `saveZakatAssessmentDraft` and `approveZakatAssessmentTx` reject creating or approving a second finalized (`APPROVED | PARTIALLY_PAID | PAID`) Zakat certificate for the same `cycleYear` (`ZK-${cycleYear}-*`). If a prior due year (`>= 2027`) remains unpaid past year-end, `resolveTargetZakatCycleYear` settles that overdue year first before opening the new year's slot.
  - **Zero-Strain Annual Morning Reminder (`notifyAnnualZakatDue`)**: Runs inside the daily `runMorningBriefPush()` (`04:00 UTC` / `07:00 Baghdad`) with zero extra timers, dispatching idempotent `appNotifications` (`eventKey = zakat-annual:${cycleYear}:${stage}:${userId}`, `lockScreenSafe = true`, `route = "/zakat-sadaqah?tab=zakat"`) exclusively to active `admin` / `isOwner` users at three stages (`PREP_SEPTEMBER` on `09-25`, `OCTOBER_OPEN` on `10-01`, and `OCTOBER_CLOSING` on `10-25+` / `OVERDUE`), silencing automatically once the cycle's certificate reaches `PAID`.
- **Nisab**: `85 × goldPrice24kIqd`. **Rate**: `2.5775%` Gregorian (default) or `2.5%` Hijri.
- **Included Assets**: Cash/Treasury/Transit/Bank/Wallets/Telecom/DigitalWallets/Exchange + Collectible AR & Courier Float & Advances + Owned Merchandise (`isConsignment = false`, `isService = false`, `isBundle = false`, clamping `GREATEST(quantity, 0)` + in-transit stock) + `WORK_IN_PROGRESS`.
- **Inventory Valuation**: Defaults to **Current Selling Price** (`SELLING_PRICE`), switchable/adjustable to `WAVG_COST` **before** certificate approval.
- **Excluded Assets**: `FIXED_ASSETS` (`عروض القنية` — printing machines, furniture) and un-sold `isConsignment` stock.
- **Deductible Due Liabilities**: `AP`, `GRNI`, `CONSIGNMENT_PAYABLE`, customer advances/`DEFERRED_REVENUE`, held/due delivery fees, accrued salaries/taxes/SS/expenses, unpaid `SADAQAH_PAYABLE`, and currently due loan/exchange payables (excluding long-term non-due `EOS_PROVISION`).

## Rationalizations Rejected

| Excuse | Reality |
|---|---|
| "Clamping fixed Sadaqah to 50% of profit (`125`) is safer than `0`" | Violates owner policy. Fixed `250` on `250` profit MUST yield **`0.00`**. |
| "Prorate Sadaqah on `PARTIALLY_PAID` credit invoices" | Violates `الفواتير التامة البيع فقط`. Only `PAID` + delivered sales qualify. |
| "Post Zakat to `OTHER_EXPENSE` so it shows on P&L" | Violates owner policy. Zakat is a capital charge deducted automatically from Equity. |
| "Adding roles to `chartSeed.ts` is enough" | Breaks `postingProfiles.test.ts`, Iraqi statutory reports, and `OFF`-mode `BalanceSheet`. Sync all 5 files. |

## Red Flags — STOP Immediately If You See:
- `parseFloat` or `Number()` on IQD amounts, rates, or gold weight.
- Percentage Sadaqah multiplied by `invoices.total` instead of `realizedProfit`.
- Zakat inventory query missing `isConsignment = false` or `GREATEST(quantity, 0)`.
- Mutating a `DISBURSED` `sadaqah_monthly_runs` row instead of writing `sadaqah_carryovers`.
