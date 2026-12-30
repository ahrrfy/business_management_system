# Package 8 Assessment (`pkg8-storefront-crm-whatsapp-docdelivery`)

## Scope
Storefront (`/store`), Store Admin & Online Order Fulfillment, CRM, WhatsApp/Channels Inbox & Broadcasts, Contacts Bank 360°, Customer Notes, Sales Pipeline, Document Delivery PDF/WhatsApp, Fulfillment Charges & Aftercare, Announcements, Morning Push, and Graceful Shutdown Outbox Draining.

## Verified Defect Inventory (26 Findings: 8 Critical, 12 High, 6 Medium)

### Critical
1. **Partial-shipping-discount coupon dropped on dispatch** (`dispatchOnlineOrder.ts`, `onlineOrderTracking.ts`): `deliveryWaivedAmount` and `freeShippingPromotionId` are nulled whenever `deliveryFree === false`, and courier `deliveryFee` omits the shop-subsidized waived portion.
2. **Reviving expired online orders** (`orderFulfillmentService.ts:2318-2355`, `couponService.ts:367-377`): partial-shipping coupons skip re-reservation on revival (deadlocking dispatch), and `confirmCouponReservationForOnlineOrder` clears `expiresAt` on already-expired un-swept reservations without validating coupon status/expiry/usage limits.
3. **Counter-pickup online order dead-end** (`orderFulfillmentService.ts:98,881-927`, `dispatchOnlineOrder.ts`): `PROCESSING -> DELIVERED` requires a paid `invoiceId`, but no counter-invoice conversion rail exists without fabricating a courier dispatch.
4. **Storefront customers `searchNorm = NULL` & phone duplication / inactive match** (`onlineOrderService.ts:721-738`, `orderFulfillmentService.ts:1329-1359`): new/edited storefront customers omit `searchNorm`, match only `customers.phone`, and attach to inactive customers.
5. **Inbox WhatsApp template picker 403 for non-managers** (`integrationRouter.ts:233`, `Inbox.tsx:284`): `integrations.templates.list` requires `managerProcedure` while `conversations.sendTemplate` allows `channelsWrite` (`cashier`, `reception`, `sales_rep`).
6. **`sales_rep` cannot mark Sales Pipeline deals `WON`** (`salesPipeline/queries.ts:279`): `options.invoices` filters `eq(invoices.createdBy, scopedOwnerId)` instead of matching `invoices.salesRepId` (reps do not issue POS invoices directly).
7. **Unassigned Owner/Admin (`branchId = null`) blocked** across `contactsRouter.ts` (persons/waConsent), `fulfillmentAftercareRouter.ts` (`list`/`preview`), and `salesPipeline/scope.ts` + `queries.ts` (owner assignment).
8. **`documentDelivery` RBAC/IDOR bypasses** (`documentDeliveryRouter.ts`, `documentDeliveryService.ts`): `QUOTATION` snapshots hardcode `ownerId: null` and skip `scopedOwnerId`; `sendStatus` omits `delivery.document_delivery.view` atomic permission, `dedupeKey LIKE 'DOC_PDF:%'`, and owner scoping.

### High
9. **`autoAssignRoundRobinOnlineOrders`** assigns to non-`store: FULL` shift holders (e.g. `print_cashier`), skips `sales_rep`, and silently promotes uncontacted `PENDING` orders to `CONFIRMED` permanently locking coupons.
10. **`storeAdminRouter.orders.update`** strips `preserveFreeShippingOnShortage`; `updateOnlineOrder` ignores partial shipping discounts when releasing/recomputing coupons on deactivated zones or threshold-free governorates.
11. **GDPR account deletion** (`storefrontAccountDeletionService.ts:268-281`) fails to clear `customers.searchNorm`.
12. **Cost/Profit leak (`linkedGrossProfit`)** in `crm.coupons.programs` (already patched in Package 7; verify end-to-end).
13. **Inbox fake outbound send ("Illusion Loop")** (`conversationRouter.ts:402-442`, `conversationService.ts:392-437`) writes local-only bubbles for unsupported WA media and `TIKTOK`/`STORE` channels instead of failing explicitly.
14. **WhatsApp Broadcasts** (`broadcastDispatch.ts:340`, `broadcastService.ts:58,201,255,353`, `WaBroadcasts.tsx:206-215`): 1 failed recipient trips the 20% circuit breaker (no minimum sample); `strictPreview` switch is ignored by `buildSegmentCriteria`; backend estimates/SoD omit `requireOptIn: true` while seeding forces it.
15. **Contacts 360° & Contacts Bank** (`contact360.ts:32-41`, `contactsRouter.ts:161`): `customer360` leaks cross-branch `recentInvoices` and amounts without `sales: READ`; `contacts.search` exposes `delivery` and `wa_unlinked` without `store: READ`/`channels: READ`.
16. **Customer Notes** (`customerNoteService.ts`): orphaned `arReminders` on edit/resolve/delete; `dueToday` search ignores customer name/`searchNorm`/phone; `listCustomerNoteConditions` uses UTC day bounds instead of Baghdad `UTC+3`.
17. **Document Delivery WhatsApp PDF** (`documentDeliveryService.ts`, `officialDocumentPdf.ts`): `findConversation` lacks `ORDER BY lastInboundAt DESC` and matches a different phone's open session causing Meta `131047`; template total ignores returns/dead status; PDF claim ignores `AR_BAD_DEBT_WRITEOFF`.
18. **`fulfillmentChargesRouter.confirmExternalPayment`** caps `deviceId` at 64 chars vs 120 in `initiateExternalPayment`.
19. **Fulfillment Aftercare search** (`aftercareQueries.ts:154-160`) lacks `searchNorm`, Iraqi phone normalization, and invoice/work-order number matching.
20. **`OrderFulfillment.tsx`** renders clickable `claim`, `markPrepared`, and `reactivateAndConfirm` buttons for `store: READ`-only users.

### Medium
21. **`storeAdminRouter.banners.update`** omits `effectiveFrom <= effectiveTo` validation.
22. **Conversation router** (`conversationRouter.ts`): unbounded `messages` query, Inbox search misses `searchNorm`/phone normalization, stale `"تفعيلها في شريحة القوالب"` copy, and `CLOSED` filter mismatch.
23. **Announcements** (`announcementService.ts`): throws raw `Error` (HTTP 500) on domain validation errors and runs N+1 recipient count queries.
24. **Sales Pipeline** (`queries.ts`, `leads.ts`, `opportunities.ts`): UTC vs Baghdad date drift and search missing `searchNorm`/alt phones/`isNull(deletedAt)`.
25. **Morning push scheduler** (`morningPushScheduler.ts:288-323`): aggregates only Branch 1 for branchless Owners/Admins instead of all active branches.
26. **Graceful shutdown** (`server/index.ts:1244-1290`): does not call `drainPendingOutboxDispatches()` before `closeDb()`.
