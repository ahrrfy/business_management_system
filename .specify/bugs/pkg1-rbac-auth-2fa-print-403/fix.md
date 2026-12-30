# Bug Fix Record — Package 1: 13-Role RBAC, Auth/2FA, In-Person Resume Code & Print Studio 403

- **Slug:** `pkg1-rbac-auth-2fa-print-403`

## Files Changed
1. `scripts/authz-inventory.mjs` & `scripts/generate-operation-permissions.mjs` + regenerated `shared/operationPermissionCatalog.part*.generated.ts`: reclassified `companyProfileReadProcedure` as `protectedProcedure` (`authority: "none"`) and added `system.getCompanyProfile` / `system.getPrintDesign` to `AUTHENTICATED_BUSINESS_READERS`, eliminating `403` across all 13 daily job roles.
2. `server/trpc.ts`: accepted 6-digit in-person resume codes (`/^\d{6}$/`) in `requirePasswordResetTokenShape`; included `accountant` and `auditor` in `branchScopedProcedure` branch scope fallback; restored station channel isolation (`print` / `reception` / `sales`) in `invoiceViewScopeForUser` for policy-enabled users.
3. `shared/operationPermissions.ts`: guarded `raw-role` ops against explicit `NONE` module revocations; added `salesExternalPaymentProcedure` conjunction blocking `auditor`/`warehouse`/`purchasing`/`print_operator`/`user`; blocked read-only `auditor` from `cardAccount.createReconciliation`; granted `BRANCH` recordScope to `accountant` and `auditor`; excluded universal lookup helpers from inflating restricted role module summaries in `summarizeOperationModules`.
4. `shared/roleOperationPresets.ts`: locked `hr_specialist` strictly to HR, payroll, commissions, announcements, and universal read helpers.
5. `server/routers/authRouter.ts`: removed the erroneous `TWO_FACTOR_REQUIRED_ROLES` guard from `twoFactorRegenerateCodes`; added `accessExpiresAt <= NOW()` rejection in both `auth.login` and `auth.twoFactorVerify`.
6. `server/routers/auditRouter.ts`: restored company-wide audit visibility for branchless external `auditor` (`branchId == null`).
7. `server/services/userService.ts`: blocked non-owner admin self-targeting in `resetUserPassword` (`setPasswordDirect`), `resetUserTwoFactor`, `setUserPin`, `generateUserBadgeBarcode`, and `accessExpiryDate` updates; added account lockout verification & failure recording in `changePassword`; revoked sessions + evicted SSE streams on `users.update({ branchId })`; restricted `evaluateManagerApprovalAuthority` to operational managers (excluding `hr_specialist`).
8. `server/services/superAppAuthority.ts`: restricted `isExecutive` for `manager` to operational managers with reports/treasury/sales authority.
9. `server/services/branchService.ts`: blocked branch deactivation when active assigned users remain on the branch.
10. `server/services/roleService.ts`: synchronized `users.role` and cleared `pinHash`/`badgeBarcode` when downgrading a custom role's `baseRole`.
11. `client/src/lib/navVisibility.ts`: matched primary `navigationModule` only, excluded open helper ops from broad module gates, and restored `ADMIN_SETTINGS_HUB_GATE` for operational `manager` (excluding `hr_specialist`).
12. `client/src/pages/StoreHub.tsx`, `Account.tsx`, `App.tsx`, `PrintCanvasEditor.tsx`, `Roles.tsx`, `RoleEdit.tsx`, `UserEdit.tsx`, `ReportsCenter.tsx`, `ProfitLoss.tsx`, `AuditLogs.tsx`: aligned 1:1 UI gates, hid mandatory 2FA disable button & `hr_specialist` PIN card, surfaced `Roles` mutation errors, disabled system-role delete/`baseRole` edits, hid cost-gated report cards for cost-hidden roles, and scoped branch selectors on `ProfitLoss` and `AuditLogs`.
13. `server/services/__tests__/pkg1RbacAuth2faPrintParity.unit.test.ts` + `vitest.unit.config.ts`: added dedicated unit regression suite covering C1, C4, C5, C6, C7, H1, H2, H3.
