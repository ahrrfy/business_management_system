# Package 8 Fix Record (`pkg8-storefront-crm-whatsapp-docdelivery`)

## Remediations Applied

1. **Partial-Shipping-Discount Coupon Parity (`sale/create.ts`, `dispatchInvoice.ts`, `dispatchOnlineOrder.ts`, `workflow/preview.ts`)**
   - Preserved `deliveryWaivedAmount` and `freeShippingPromotionId` on invoices whenever `waivedDelivery > 0` (including partial shipping discounts where `deliveryFree === false`).
   - On online-order dispatch with partial shipping subsidy, billed customer shipping (`shippingCost`) on the invoice header, passed total courier tariff (`shippingCost + deliveryWaivedAmount`) with `feeCollection: "SHOP"` to `dispatchInvoiceInTx`, and authorized `fee <= headerBilledDeliveryFeeD + waivedOnInv`.
   - Synced `workflow/preview.ts` to compute the same total courier fee and `SHOP` fee collection for partially subsidized online orders.

2. **Revival & Coupon Expiration Guards (`orderFulfillmentService.ts`, `couponService.ts`)**
   - `confirmCouponReservationForOnlineOrder` now validates non-expired `expiresAt`, active coupon/program status, date range, `perCouponLimit`, and `perCustomerLimit`, releasing stale/invalid reservations and returning `0` so revival runs full `lockCouponForSale` validation.
   - `reviveAndConfirmOnlineOrder` re-reserves partial-shipping coupons (`deliveryWaivedAmount > 0`) as well as full free-shipping and merchandise coupons.

3. **Counter-Pickup Online Order Completion Rail (`dispatchOnlineOrder.ts`, `storeAdminRouter.ts`)**
   - Added atomic `completeOnlineOrderCounterPickup` + tRPC endpoint `storeAdmin.orders.completeCounterPickup` (`deliveryCashierProcedure`) converting `CONFIRMED`/`PROCESSING` online orders into counter-pickup invoices (`CASH`/`CARD`/`TRANSFER`/`WALLET`/`CREDIT`), zeroing shipping cost, consuming merchandise coupons or releasing shipping-only coupons, and closing the order as `DELIVERED`.

4. **Storefront Customer `searchNorm`, Phone Deduplication & GDPR (`onlineOrderService.ts`, `orderFulfillmentService.ts`, `storefrontAccountDeletionService.ts`)**
   - Populated `customers.searchNorm` on online order customer creation and edits; matched active non-deleted customers across `phone`, `phone2`, `phone3`, `whatsapp` with Iraqi 10-digit suffix matching.
   - Cleared `customers.searchNorm = null` on GDPR account deletion.

5. **Round-Robin Auto-Assignment, Order Update & Banner Dates (`orderFulfillmentService.ts`, `storeAdminRouter.ts`, `bannerService.ts`, `OrderFulfillment.tsx`)**
   - Restricted `autoAssignRoundRobinOnlineOrders` to `store: FULL` staff (including active `sales_rep` without open cash shifts) and stopped silently confirming/locking coupons on uncontacted `PENDING` orders.
   - Exposed and forwarded `preserveFreeShippingOnShortage` on `storeAdmin.orders.update`, and extended partial-shipping coupon handling to deactivated-zone fallback and threshold-free release logic.
   - Enforced `effectiveFrom <= effectiveTo` on `storeAdmin.banners.update` (Zod refine + merged-row DB check).
   - Gated `OrderFulfillment.tsx` claim, prepare, and revive buttons behind `canFulfill`.

6. **Inbox, WhatsApp Templates, Broadcasts & Graceful Shutdown (`integrationRouter.ts`, `conversationRouter.ts`, `conversationService.ts`, `broadcastDispatch.ts`, `broadcastService.ts`, `WaBroadcasts.tsx`, `server/index.ts`)**
   - Changed `integrations.templates.list` to `channels: READ` so cashiers/reception/sales reps can send templates after the 24h window closes.
   - Blocked fake local-only sends on outbound WhatsApp media (with active integration) and unsupported `TIKTOK`/`STORE` channels.
   - Bounded `conversations.messages` (default 100, max 500), upgraded Inbox search (`escLike`, `searchNorm`, Iraqi phones), fixed stale template error text, and added `"CLOSED"` to `setStatus`.
   - Added `CIRCUIT_MIN_SAMPLE = 10` to broadcast failure-rate circuit breaker; wired `strictPreview` switch in `WaBroadcasts.tsx` and enforced `requireOptIn: true` on backend create/update/launch estimates.
   - Added bounded `drainPendingOutboxDispatches()` during graceful `SIGTERM`/`SIGINT` shutdown in `server/index.ts`.

7. **Contacts 360°, Customer Notes, Sales Pipeline, Aftercare, Document Delivery, Announcements & Morning Push**
   - Unblocked branchless Owner/Admin across `contactsRouter` (`persons`/`waConsent`), `fulfillmentAftercareRouter` (`list`/`preview`), and `salesPipeline` (`scope.ts`, `queries.ts`).
   - Added `store: READ`/`channels: READ` gates to `contacts.search` and branch + `sales: READ` + amount masking to `customer360`.
   - Synced `arReminders` promise rows on `customerNoteService` edit/resolve/delete, fixed `dueToday` search (`customers.name`/`searchNorm`/phones), and switched note date filters to `baghdadDayRangeUtc`.
   - Fixed `salesPipeline/queries.ts` `options.invoices` (`salesRepId` OR `createdBy`), Baghdad date comparisons, `isNull(deletedAt)`, `searchNorm`, and phone suffix search across leads/opportunities.
   - Fixed `documentDelivery` RBAC/IDORs (`QUOTATION` `ownerId` + `scopedOwnerId`, `sendStatus` atomic permission + `DOC_PDF:%` prefix + `scopedOwnerId`), exact-phone `findConversation` ordering (`131047` fix), post-return WhatsApp template totals, and `AR_BAD_DEBT_WRITEOFF` subtraction in `officialDocumentPdf.ts`.
   - Raised `fulfillmentChargesRouter.confirmExternalPayment` `deviceId` max length from `64` to `120`.
   - Expanded `aftercareQueries.ts` search (`searchNorm`, Iraqi phones, `invoiceNumber`, `orderNumber`).
   - Converted raw `Error` throws to `TRPCError(appErrorMessage)` and eliminated N+1 recipient count queries in `announcementService.ts`.
   - Aggregated morning push counts across all active branches for branchless Owners/Admins in `morningPushScheduler.ts`.
