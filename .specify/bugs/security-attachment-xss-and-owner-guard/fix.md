# Bug Fix: Stored XSS in Attachment URLs and Non-Owner Reset System UI Guard

- **Slug:** `security-attachment-xss-and-owner-guard`
- **Status:** Applied on `session/macos-ui-system` (Isolated)

## Changes Applied
Extended `shared/attachmentUrl.ts` with optional `allowPdf`, enforced `assertSafeAttachmentUrl`/`isSafeAttachmentUrl` + `.max(...)` bounds across all routers/services, sanitized rendered `href`/`src` with sandboxed preview iframe, and gated the `Settings.tsx` reset button on `isOwner`.

## Files Touched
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
