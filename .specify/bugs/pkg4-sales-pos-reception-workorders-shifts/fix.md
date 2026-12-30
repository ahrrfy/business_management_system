# Bug Fix Record — Package 4: Sales, POS, Reception, Work Orders, Returns & Shifts

- **Slug:** `pkg4-sales-pos-reception-workorders-shifts`

## Files Changed
1. `client/src/pages/Shifts.tsx`: implemented `previewOnly: true` blind-close flow revealing `expectedCash`, `variance`, reason picker, and `ManagerApprovalDialog` when cash variance occurs, auto-closing on exact match, and hiding other users' close button for non-managers.
2. `server/services/sale/correct.ts`, `server/services/returns/cartReturnOperations.ts`, `server/services/sale/cancel.ts`: unblocked company-wide Owner/Admin (`branchId = null`) by deriving target branch from the target invoice instead of throwing `403`.
3. `server/services/workOrder/controlRequests.ts` & `client/src/components/workOrders/WorkOrderControlApprovals.tsx`: allowed `refundOverride` on `COMMERCIAL_EDIT` work-order control requests so managers can switch refund rail when the requester's shift has closed.
4. `server/services/workOrder/depositAdjust.ts`: enforced shift-owner check when a non-manager specifies `refundShiftId`.
5. `server/routers/shiftRouter.ts`, `server/routers/workOrderRouter.ts`, `server/routers/receptionRouter.ts`: passed the target shift / work order / invoice `branchId` to `verifyManagerApproval` instead of `ctx.user.branchId`.
6. `server/services/reservations/convert.ts`: excluded expired older reservations (`expiresAt <= NOW()`) from blocking FIFO conversion.
