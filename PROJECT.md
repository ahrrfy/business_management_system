# Project: Comprehensive Atomic Permission Key-Tree Matrix & Operational Governance

## Architecture (Verified Actual State)
A three-tier, backward-compatible atomic permission, operational cap, and sensitive data masking architecture for Al-Roya Business Management System:

1. **Catalog, Caps & Sensitive Masking Layer (`shared/`)**:
   - `shared/atomicPermissions.ts`: Defines the `Domain.Resource.Action` key taxonomy (10 operational domains, 100+ atomic keys via `ENTERPRISE_ATOMIC_DEFINITIONS`), numeric execution/approval caps (`OperationalCaps`), and default templates for the 11 core system roles + 3 section cashier roles.
   - `shared/sensitiveDataMasking.ts`: Implements runtime role- and owner-aware masking helpers (`resolveSensitiveDataMasking`, `maskPurchaseCost`, `maskSupplierPhone`, `maskCustomerPhone`, `maskSecretToken`) aligned with `canSeeCost` (`shared/permissions.ts`). Note: masking policy is enforced via role/ownership resolution and explicit runtime helpers rather than persisted toggle columns in `OperationalCapsPanel.tsx`.
   - Dual-resolution engine: Computes atomic permission grants and effective operational caps while preserving legacy 29-module coarse permissions (`FULL`/`READ`/`NONE`) without breaking existing server gates (`requireModuleGate`, `canSeeCostForUser`).

2. **Storage, Persistence & Standby Schema Notes (`server/` + `drizzle/`)**:
   - Nullable JSON columns `atomicPermissions` and `operationalCaps` on `roles` and `users` tables (`drizzle/migrations/0393_comprehensive_permission_matrix_caps.sql`, journal idx `393`).
   - Services (`userService.ts`, `roleService.ts`) and Routers (`userRouter.ts`, `roleRouter.ts`): Validated CRUD, audit logging (`logAudit`), and safe projection (`SAFE_COLUMNS`).
   - Context resolution in `server/context.ts` injecting resolved atomic permissions and operational caps into the authenticated actor context.
   - **Image Studio Schema Status (`imageStudio*` tables in `drizzle/schema.ts`)**:
     - `imageStudioSettings` is **active in production**, storing encrypted provider keys (`encryptedRemovebgKey`, `encryptedAiKey`) managed via `server/services/imageStudioSettingsService.ts`, while live concurrency throttling is enforced via tenant-scoped MySQL advisory locks (`GET_LOCK`) in `server/services/imageStudioUsageGuard.ts`.
     - `imageStudioUsageDaily`, `imageStudioBranchBudgets`, `imageStudioBranchUsageDaily`, and `imageStudioUserRateState` are **standby/reserved schema tables** (present in `drizzle/schema.ts` for future per-day/per-branch quota accounting, currently unreferenced by runtime read/write paths).

3. **Interactive Permission Matrix UI Layer (`client/src/components/permissions/`)**:
   - Modular components (<400 lines per file):
     - `PermissionMatrix.tsx`: Master coordinator and tab wrapper.
     - `PermissionPresetsBar.tsx`: 1-click role presets bar.
     - `PermissionCategoryCard.tsx`: Collapsible domain cards with reactive grant counters (`granted / total`) and bulk toggles.
     - `PermissionResourceRow.tsx` & `PermissionActionCell.tsx`: 8 standard atomic actions (`view`, `create`, `edit`, `cancel`, `print`, `reprint`, `export`, `approve`).
     - `PermissionMatrixFilters.tsx`: 180ms debounced live search preserving Arabic spaces and override filtering.
     - `OperationalCapsPanel.tsx`: Monetary and percentage approval cap inputs (`maxDiscountPercent`, `maxDiscountAmountIqd`, `maxCreditSaleLimitIqd`, `maxPaymentVoucherAmountIqd`, `maxExpenseVoucherAmountIqd`, `maxRefundAmountIqd`, `maxServiceChargeAmountIqd`); does not persist UI masking toggles.
   - Integrated into `UserEdit.tsx`, `RoleEdit.tsx`, and `AccountFields.tsx`.

## Feature Inventory (Actual Implementation Mapping)

| # | Feature | Actual Implementation Status & Location |
|---|---------|-----------------------------------------|
| 1 | Domain.Resource.Action Taxonomy | Implemented in `shared/atomicPermissions.ts` + `shared/atomicPermissionExtensions.ts` |
| 2 | Operational Caps Schema | Implemented in `shared/atomicPermissions.ts` (`OperationalCaps` + `operationalCapsSchema`) |
| 3 | Sensitive Data Masking | Runtime helpers implemented in `shared/sensitiveDataMasking.ts` (`maskPurchaseCost`, `maskSupplierPhone`, `maskCustomerPhone`, `maskSecretToken`) |
| 4 | Role Default Presets & Resolution | Implemented in `shared/atomicPermissions.ts` (`resolveAtomicPermissions`, `resolveOperationalCaps`) |
| 5 | Drizzle Schema & Migration 0393 | Implemented in `drizzle/schema.ts` & `drizzle/migrations/0393_comprehensive_permission_matrix_caps.sql` |
| 6 | Safe Columns & Service Integration | Implemented in `server/services/userService.ts` & `server/services/roleService.ts` |
| 7 | Routers & Context Resolution | Implemented in `server/routers/userRouter.ts`, `server/routers/roleRouter.ts`, `server/context.ts` |
| 8 | Backward Compatibility Engine | Preserves legacy 29-module `FULL`/`READ`/`NONE` gates and `canSeeCost` checks |
| 9 | Permission Matrix UI Components | Implemented under `client/src/components/permissions/*` (`OperationalCapsPanel.tsx` covers numeric caps only) |
| 10 | Image Studio Standby Tables | `imageStudioSettings` active; `imageStudioUsageDaily`, `imageStudioBranchBudgets`, `imageStudioBranchUsageDaily`, `imageStudioUserRateState` reserved/standby |

## Interface Contracts
### `shared/atomicPermissions.ts`
- `type AtomicPermissionKey = string;`
- `type AtomicPermissionsMap = Record<AtomicPermissionKey, boolean>;`
- `interface OperationalCaps { maxDiscountPercent?: number | null; maxDiscountAmountIqd?: string | null; maxCreditSaleLimitIqd?: string | null; maxPaymentVoucherAmountIqd?: string | null; maxExpenseVoucherAmountIqd?: string | null; maxRefundAmountIqd?: string | null; maxServiceChargeAmountIqd?: string | null; }`
- `function resolveAtomicPermissions(role: string, customRoleAtomic?: AtomicPermissionsMap | null, userAtomicOverrides?: AtomicPermissionsMap | null): AtomicPermissionsMap;`
- `function resolveOperationalCaps(role: string, roleCaps?: OperationalCaps | null, userCapsOverrides?: OperationalCaps | null): Required<OperationalCaps>;`

### `shared/sensitiveDataMasking.ts`
- `interface SensitiveDataMasking { maskPurchaseCost: boolean; maskProfitMargin: boolean; maskSupplierPhone: boolean; maskCustomerContact: boolean; }`
- `function resolveSensitiveDataMasking(viewer?: string | SensitiveMaskingViewer | null, options?: OwnershipMaskingOptions): SensitiveDataMasking;`
- `function maskPurchaseCost(cost: string | number | null | undefined, viewer?: string | SensitiveMaskingViewer | null, options?: OwnershipMaskingOptions): string | null;`
- `function maskSupplierPhone(phone: string | null | undefined, viewer?: string | SensitiveMaskingViewer | null, options?: OwnershipMaskingOptions): string | null;`
- `function maskCustomerPhone(phone: string | null | undefined, viewer?: string | SensitiveMaskingViewer | null, options?: OwnershipMaskingOptions): string | null;`
- `function maskSecretToken(secret: string | null | undefined, viewer?: string | SensitiveMaskingViewer | null, options?: OwnershipMaskingOptions): string | null;`

### `drizzle/schema.ts`
- `roles.atomicPermissions` / `roles.operationalCaps`: nullable JSON columns
- `users.atomicPermissions` / `users.operationalCaps`: nullable JSON columns
- `imageStudioSettings`: active encrypted provider configuration table
- `imageStudioUsageDaily`, `imageStudioBranchBudgets`, `imageStudioBranchUsageDaily`, `imageStudioUserRateState`: standby/reserved tables (not wired into active runtime execution)
