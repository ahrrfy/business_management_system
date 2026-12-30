# Bug Assessment — Package 2: HR, Biometric Exemptions, Payroll, Advances, Penalties, Promotions, Commissions, Transfers & Contracts

- **Slug:** `pkg2-hr-biometrics-payroll-commissions`
- **Severity:** CRITICAL (P0)
- **Scope:** Isolated worktree (`print-system-overhaul`) against `127.0.0.1:3320/erp_macos_ui_dev`

## Verified Root Causes
1. **C1 (`promotionService.ts:432,449`):** `approvePromotionInTx` checks `p.status === "approved"` instead of `p.status !== "pending"` (allowing cancelled/rejected/reversed promotions to be re-approved and re-applied) and throws raw `Error` instead of `TRPCError`.
2. **C2 (`employeeLoanService.ts:2069`, `advancesService.ts:675-683`):** Self-service advance requests disbursed via `DRAWER` above cap create `PENDING_APPROVAL` receipts with `createdBy = lr.createdById` (= employee's `userId`), causing `assertEmployeeAdvanceVoucherRequestTx` to permanently deadlock even Owner approval.
3. **H3 (`openAttendanceGuard.ts:29-42`, `biometricReadiness.ts:76-158`, `monthlyAttendanceReport.ts:444-550`):** `attendanceExempt = true` employees are NOT excluded from open-attendance approval guards, biometric readiness alerts, or company-wide `absentDays`/`reviewDays` totals.
4. **H4 (`commissions/runs.ts:272-370`, `commissions/payrollReadiness.ts:60-124`):** Approving a branch-computed commission draft silently drops all other branches' eligible employees while marking readiness `ready: true`.
5. **H5 (`commissions/runs.ts:764-809`):** `reopenOrReverseRun` treats historical reversed `advanceSettlements` (`APPLY` + `REVERSE`) and returned repayments as active, permanently deadlocking reopen for any run with a clawback line.
6. **H6 (`employeePenaltyService.ts:1164-1210`):** `cancelEmployeePenalty` rejects any penalty with any `payrollPenaltyAllocations` row (ignoring reversed/draft allocations) and lacks a `p.status === "CANCELLED"` guard against repeated cancel mutations.
7. **H7 (`employeeAdvanceCapacityService.ts:513-530,693-715`):** Hardcodes 10% penalty cap instead of `resolvePenaltyDeductionCap(..., enforceTenPercentPenaltyCap)` and computes `draftAvailable` without `effectivePayrollItemGross` (`spotBonus`/`leaveEncashment`).
8. **H8 (`employeeTransferService.ts:160-574`, `EmployeeTransfersPanel.tsx`):** `APPROVED` scheduled transfers cannot be cancelled; `executeTransferInTx` mutates terminated employees and skips capping old-branch `hrDeviceUsers`; `executePendingTransfers` lacks per-row isolation and inverts `employeeTransfers -> employees` lock order.
9. **H9 (`employeeContractService.ts:43-120,295-365`):** Allows creating/approving/renewing contracts on terminated employees; immediate activation skips closed-period/draft-payroll checks; expired scheduled drafts stay stuck as `"DUE"`.
10. **H10 & M15 (`employeeService.ts:104,696-705,914-975`):** `listEmployees` caps at 200 vs router's 500; `updateEmployee` skips open-shift guard & old-branch device link capping on branch change; `setEmploymentStatus("active")` erases `terminationDate` on employees with completed terminations.
11. **H11 (`hrRemediationService.ts:1232-2012`):** Uses pre-lock `previewLastDay` and `lastPeriod` after locking `employeeTerminations FOR UPDATE`.
12. **H12 (`employeeLoanService.ts:2033,4266`):** `String(lr.clientRequestId)` coerces legacy `NULL` to literal `"null"`, causing permanent `ADVANCE:null` idempotency collisions.
13. **M14, M16, M17, M18, M19 (`leaveAccrual.ts`, `punchStore.ts`, `EmployeeAdvances.tsx`, `leaveService.ts`, `employeeCustodyService.ts`, `offboarding.ts`):** Non-unique `auditLogs` lock in `accrueMonthlyLeave`; `mapDeviceUserToEmployee` strands unprocessed punches on A->B remap & allows mapping terminated employees; wrong `can("payroll.advanceCancel")` key on shortage waiver button; swallowed post-commit refold error without `foldSoon()`; damaged custody advance skips draft sync & return-date check; `offboarding.ts:368` blocks termination on spot bonus already in approved payroll run.
