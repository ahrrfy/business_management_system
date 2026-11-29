-- 0437_wave5_retire_dead_tables.sql
-- Wave 5 Post-Deploy Physical Table Retirement (Child-First Ordered)
-- Pre-drop encrypted backup snapshot verified across /srv/alroya/{data,backup-a,backup-b}:
--   erp-2026-11-29T15-17-49-467Z-ed52659d.sql.gpg

DROP TABLE IF EXISTS `nativePushDeliveryLog`;
--> statement-breakpoint
DROP TABLE IF EXISTS `nativePushOutbox`;
--> statement-breakpoint
DROP TABLE IF EXISTS `nativePushDevices`;
--> statement-breakpoint
DROP TABLE IF EXISTS `superAppExpoPushOutbox`;
--> statement-breakpoint
DROP TABLE IF EXISTS `superAppExpoPushDevices`;
--> statement-breakpoint
DROP TABLE IF EXISTS `workOrderDesignApprovals`;
--> statement-breakpoint
DROP TABLE IF EXISTS `workOrderItems`;
--> statement-breakpoint
DROP TABLE IF EXISTS `roleBranches`;
--> statement-breakpoint
DROP TABLE IF EXISTS `invoiceEvents`;
--> statement-breakpoint
DROP TABLE IF EXISTS `printJobs`;
--> statement-breakpoint
DROP TABLE IF EXISTS `digitalSubscriptionContracts`;
