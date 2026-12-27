# Bug Assessment: Stored XSS in Attachment URLs and Non-Owner Reset System UI Guard

- **Slug:** `security-attachment-xss-and-owner-guard`
- **Severity:** `HIGH`
- **Status:** Assessed & Remediated (Isolated Sandbox)

## Affected Files
- `shared/attachmentUrl.ts`
- `server/routers/hrEnterpriseRouter.ts`
- `server/services/employeeLoanService.ts`
- `server/routers/assetsRouter.ts`
- `server/routers/deliveryRouter.ts`
- `server/routers/employeeRouter.ts`
- `server/routers/supplierRouter.ts`
- `client/src/components/hr/EmployeeDocumentsTab.tsx`
- `client/src/pages/AssetDetail.tsx`
- `client/src/pages/Settings.tsx`

## Verified Root Cause
HR documents/contracts, loan attachments (`startsWith('data:')` bypass), asset documents, delivery/supplier/employee URLs lacked strict scheme/size validation enabling Stored XSS (`data:text/html`, `javascript:`), and `Settings.tsx` rendered an active `resetSystem` button for non-owner managers/admins.
