# Bug Verification Record — Package 1: 13-Role RBAC, Auth/2FA, In-Person Resume Code & Print Studio 403

- **Slug:** `pkg1-rbac-auth-2fa-print-403`
- **Status:** VERIFIED (Static Types, Lint, 52 Guards, 149/149 Unit Tests)

## Executed Checks (`TZ=UTC`)
- `pnpm check` (`tsc --noEmit`): **PASS (0 errors)**
- `pnpm check:lint` (`eslint . --max-warnings 0`): **PASS (0 warnings)**
- `vitest.unit.config.ts` (8 test files): **149 / 149 PASS** (`pkg1RbacAuth2faPrintParity.unit.test.ts` 7/7, `operationPermissions.test.ts` 45/45, `roleOperationPresets.test.ts` 14/14, `navVisibility.test.ts` 41/41, `invoiceNavGate.test.ts` 3/3, `userPermsEnforce.test.ts` 20/20, `pnlAndWorkOrderReconciliation.unit.test.ts` 12/12, `pr1RbacRolesAndServices.unit.test.ts` 7/7)
- `pnpm check:guards` + `authz-inventory --check` + `check-error-messages` + `check-operation-permissions`: **PASS (52/52 guards, 1,576 paths, 1,320 delegable)**
