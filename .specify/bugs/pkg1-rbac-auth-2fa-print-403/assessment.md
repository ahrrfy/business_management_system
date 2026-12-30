# Bug Assessment — Package 1: 13-Role RBAC, Auth/2FA, In-Person Resume Code & Print Studio 403

- **Slug:** `pkg1-rbac-auth-2fa-print-403`
- **Severity:** CRITICAL (P0)
- **Scope:** Isolated worktree (`print-system-overhaul`) against `127.0.0.1:3320/erp_macos_ui_dev` and `http://127.0.0.1:3020`

## Verified Root Causes

1. **C1 (`system.getCompanyProfile` & `system.getPrintDesign` 403 for all 13 daily roles):**
   - `scripts/authz-inventory.mjs:146` classifies `companyProfileReadProcedure` as `{ authority: "module-gate", module: "settings", level: "READ", roles: [] }` even though `server/trpc.ts:627` defines `companyProfileReadProcedure = protectedProcedure`.
   - Regenerating `shared/operationPermissionCatalog.part*.generated.ts` with `companyProfileReadProcedure` mapped to `{ authority: "none", module: null, level: null, roles: [], branch: false }` and adding both paths to `AUTHENTICATED_BUSINESS_READERS` (`settings` nav) restores 1:1 access for all authenticated users without opening `/settings`.
2. **C2 (6-digit in-person cashier resume code rejected 401):**
   - `server/trpc.ts:260` `requirePasswordResetTokenShape` only matches `PR1-...` and rejects `/^\d{6}$/`, deadlocking cashiers with open shifts.
3. **C3 (2FA recovery code regeneration rejected 403 for all enforced roles + UI Disable button shown despite 403):**
   - `server/routers/authRouter.ts:808-819` erroneously repeats the `TWO_FACTOR_REQUIRED_ROLES` disable guard inside `twoFactorRegenerateCodes`.
   - `client/src/pages/Account.tsx:579` renders "تعطيل" even when `TWO_FACTOR_REQUIRED_ROLES` enforces 2FA on the server.
4. **C4 & H5 (`accountant` / `auditor` blinded by `recordScope = "OWN"` + branchless external auditor blocked on `audit.list`):**
   - `shared/operationPermissions.ts:491-501` and `server/trpc.ts:753-768` only grant `recordScope = "BRANCH"` to `admin`/`manager`, blinding `accountant` and `auditor` across all 22 record-scoped ops (`sales.list`, `shifts.list`, `expenses.list`, `treasury.getRecentMovements`, `workOrders.list`).
   - `server/routers/auditRouter.ts:38-46` blocks branchless `auditor` (`branchId == null`) when `operationPolicyEnabled = true`.
5. **C5 (`hr_specialist` 4-surface escalation via `baseRole: "manager"`):**
   - `shared/operationPermissions.ts:258` lets `raw-role` operations pass solely on `role === "manager"` ignoring explicit module revocations (`override[mod] === "NONE"`), leaking 25+ non-HR mutations (`treasury.fundTreasury`, `customers.delete`, `suppliers.delete`, `imports.*`, `printPricing.*`, `stocktakes.*`) into `hr_specialist`.
   - `server/services/userService.ts:2071-2085` (`evaluateManagerApprovalAuthority`) and `server/services/superAppAuthority.ts:52` (`isExecutive`) check `baseRole === "manager"` without checking operational/sales/treasury authority.
   - `client/src/App.tsx:435` (`/print-studio`) and `PrintCanvasEditor.tsx:521` admit `hr_specialist` and fire `sales.list` -> `403`.
6. **C6 (`sales.initiateExternalPayment` & `sales.confirmExternalPayment` escalation via `products: READ`):**
   - `shared/operationPermissions.ts:368-380` lacks the conjunction branch for `salesExternalPaymentProcedure`, evaluating `products: READ` via `.some(...)`.
7. **C7 (Read-only `auditor` can mutate `cardAccount.createReconciliation`):**
   - Mounted on `reportViewerProcedure` (`roles: ["accountant","auditor","manager"]`, `level: "READ"`), granting `operation.cardAccount.createReconciliation = true` to `auditor` and bypassing `RECON_WRITERS`.
8. **C8 (Cost-gated reports shown to cost-hidden `auditor` in UI -> 403):**
   - `canSeeCost("auditor") === false` is an intentional tested invariant (`RBAC-06/07/08`), so `ReportsCenter.tsx` / `roleOperationPresets.ts` must keep cost-gated reports hidden unless `dataVisibility.purchaseCost === true` (matching server 1:1).
9. **C9 & M2 (Admin self-targeting takeover + missing lockout tracking in `changePassword`):**
   - `resetUserPassword` (`setPasswordDirect`), `resetUserTwoFactor`, `setUserPin`, and `generateUserBadgeBarcode` allow non-owner admins to target `actor.userId`, bypassing `oldPassword` and mandatory 2FA; `users.update` allows non-owner admins to clear their own `accessExpiryDate`; `changePassword` lacks lockout check/failure recording.
10. **H1–H9 & M1–M4 (Station isolation, `canSeeGate` leaks, `manager` `/settings` lockout, `StoreHub` `quote-requests`, expired login loop, branch deactivation with active users, user branch transfer session revocation, `roles.update` `baseRole` downgrade cleanup, `Roles.tsx`/`RoleEdit.tsx`/`UserEdit.tsx` & branch selector parity):**
    - Verified at `server/trpc.ts:1164-1180`, `client/src/lib/navVisibility.ts:229-282`, `client/src/pages/StoreHub.tsx:34`, `server/routers/authRouter.ts:323-331,505-512`, `server/services/branchService.ts:188-444`, `server/services/userService.ts:707-817`, `server/services/roleService.ts:325-415`, `client/src/pages/Roles.tsx`, `RoleEdit.tsx`, `AuditLogs.tsx`, `ProfitLoss.tsx`.
