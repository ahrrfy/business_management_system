# Bug Assessment — Package 4: Sales, POS, Reception, Work Orders, Returns & Shifts

- **Slug:** `pkg4-sales-pos-reception-workorders-shifts`
- **Severity:** CRITICAL (P0)
- **Scope:** Isolated worktree (`print-system-overhaul`) against `127.0.0.1:3320/erp_macos_ui_dev`

## Verified Root Causes
1. **Blind-close deadlock in `/shifts` (`Shifts.tsx:246-323`):** lacks `previewOnly: true` -> variance reveal + `ManagerApprovalDialog` loop when closing a blind-mode shift with cash variance.
2. **Company-wide Owner/Admin (`branchId = null`) locked out of `sale/correct.ts:379`, `returns/cartReturnOperations.ts:604`, and `sale/cancel.ts:790`.**
3. **`COMMERCIAL_EDIT` work-order control requests forbid `refundOverride` (`workOrder/controlRequests.ts:594`, `WorkOrderControlApprovals.tsx:381`), and `depositAdjust.ts:423` lacks drawer ownership check.**
4. **`verifyManagerApproval` receives `ctx.user.branchId` instead of target entity's branch (`shiftRouter.ts:532`, `workOrderRouter.ts:3238`, `receptionRouter.ts:503`).**
5. **Expired older reservations still block FIFO conversion (`reservations/convert.ts:396`) before the 5-minute expiry cron runs.**
