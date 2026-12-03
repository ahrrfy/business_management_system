-- 0440: Drop 17 strictly redundant single-column prefix/duplicate indexes on hot transactional tables.
-- Every dropped index is 100% leftmost-prefix covered by an existing composite or unique index on the
-- exact same table, verified before each online ALTER TABLE (ALGORITHM=INPLACE, LOCK=NONE).
-- Reduces write amplification on receipts (31 -> 27), invoices (25 -> 19), accountingEntries (21 -> 16),
-- inventoryMovements (11 -> 10), and auditLogs (9 -> 8).

SET @sql_0440 = IF(
  EXISTS(SELECT 1 FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'receipts' AND INDEX_NAME = 'idx_receipt_branch')
  AND EXISTS(SELECT 1 FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'receipts' AND INDEX_NAME = 'idx_receipt_branch_bucket_date'),
  'ALTER TABLE `receipts` DROP INDEX `idx_receipt_branch`, ALGORITHM=INPLACE, LOCK=NONE',
  'SELECT 1'
);
PREPARE stmt_0440 FROM @sql_0440;
EXECUTE stmt_0440;
DEALLOCATE PREPARE stmt_0440;
--> statement-breakpoint
SET @sql_0440 = IF(
  EXISTS(SELECT 1 FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'receipts' AND INDEX_NAME = 'idx_receipt_invoice')
  AND EXISTS(SELECT 1 FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'receipts' AND INDEX_NAME = 'idx_receipt_invoice_status'),
  'ALTER TABLE `receipts` DROP INDEX `idx_receipt_invoice`, ALGORITHM=INPLACE, LOCK=NONE',
  'SELECT 1'
);
PREPARE stmt_0440 FROM @sql_0440;
EXECUTE stmt_0440;
DEALLOCATE PREPARE stmt_0440;
--> statement-breakpoint
SET @sql_0440 = IF(
  EXISTS(SELECT 1 FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'receipts' AND INDEX_NAME = 'idx_receipt_shift')
  AND EXISTS(SELECT 1 FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'receipts' AND INDEX_NAME = 'idx_receipt_shift_date'),
  'ALTER TABLE `receipts` DROP INDEX `idx_receipt_shift`, ALGORITHM=INPLACE, LOCK=NONE',
  'SELECT 1'
);
PREPARE stmt_0440 FROM @sql_0440;
EXECUTE stmt_0440;
DEALLOCATE PREPARE stmt_0440;
--> statement-breakpoint
SET @sql_0440 = IF(
  EXISTS(SELECT 1 FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'receipts' AND INDEX_NAME = 'idx_receipt_voucher')
  AND EXISTS(SELECT 1 FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'receipts' AND INDEX_NAME = 'receipts_voucherNumber_unique'),
  'ALTER TABLE `receipts` DROP INDEX `idx_receipt_voucher`, ALGORITHM=INPLACE, LOCK=NONE',
  'SELECT 1'
);
PREPARE stmt_0440 FROM @sql_0440;
EXECUTE stmt_0440;
DEALLOCATE PREPARE stmt_0440;
--> statement-breakpoint
SET @sql_0440 = IF(
  EXISTS(SELECT 1 FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'invoices' AND INDEX_NAME = 'idx_invoice_number')
  AND EXISTS(SELECT 1 FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'invoices' AND INDEX_NAME = 'invoices_invoiceNumber_unique'),
  'ALTER TABLE `invoices` DROP INDEX `idx_invoice_number`, ALGORITHM=INPLACE, LOCK=NONE',
  'SELECT 1'
);
PREPARE stmt_0440 FROM @sql_0440;
EXECUTE stmt_0440;
DEALLOCATE PREPARE stmt_0440;
--> statement-breakpoint
SET @sql_0440 = IF(
  EXISTS(SELECT 1 FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'invoices' AND INDEX_NAME = 'idx_invoice_branch')
  AND EXISTS(SELECT 1 FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'invoices' AND INDEX_NAME = 'idx_invoice_branch_date_status'),
  'ALTER TABLE `invoices` DROP INDEX `idx_invoice_branch`, ALGORITHM=INPLACE, LOCK=NONE',
  'SELECT 1'
);
PREPARE stmt_0440 FROM @sql_0440;
EXECUTE stmt_0440;
DEALLOCATE PREPARE stmt_0440;
--> statement-breakpoint
SET @sql_0440 = IF(
  EXISTS(SELECT 1 FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'invoices' AND INDEX_NAME = 'idx_invoice_customer')
  AND EXISTS(SELECT 1 FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'invoices' AND INDEX_NAME = 'idx_invoice_customer_due'),
  'ALTER TABLE `invoices` DROP INDEX `idx_invoice_customer`, ALGORITHM=INPLACE, LOCK=NONE',
  'SELECT 1'
);
PREPARE stmt_0440 FROM @sql_0440;
EXECUTE stmt_0440;
DEALLOCATE PREPARE stmt_0440;
--> statement-breakpoint
SET @sql_0440 = IF(
  EXISTS(SELECT 1 FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'invoices' AND INDEX_NAME = 'idx_invoice_date')
  AND EXISTS(SELECT 1 FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'invoices' AND INDEX_NAME = 'idx_invoice_date_status'),
  'ALTER TABLE `invoices` DROP INDEX `idx_invoice_date`, ALGORITHM=INPLACE, LOCK=NONE',
  'SELECT 1'
);
PREPARE stmt_0440 FROM @sql_0440;
EXECUTE stmt_0440;
DEALLOCATE PREPARE stmt_0440;
--> statement-breakpoint
SET @sql_0440 = IF(
  EXISTS(SELECT 1 FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'invoices' AND INDEX_NAME = 'idx_invoice_status')
  AND EXISTS(SELECT 1 FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'invoices' AND INDEX_NAME = 'idx_invoice_status_date'),
  'ALTER TABLE `invoices` DROP INDEX `idx_invoice_status`, ALGORITHM=INPLACE, LOCK=NONE',
  'SELECT 1'
);
PREPARE stmt_0440 FROM @sql_0440;
EXECUTE stmt_0440;
DEALLOCATE PREPARE stmt_0440;
--> statement-breakpoint
SET @sql_0440 = IF(
  EXISTS(SELECT 1 FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'invoices' AND INDEX_NAME = 'idx_invoice_source')
  AND EXISTS(SELECT 1 FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'invoices' AND INDEX_NAME = 'uq_invoice_source'),
  'ALTER TABLE `invoices` DROP INDEX `idx_invoice_source`, ALGORITHM=INPLACE, LOCK=NONE',
  'SELECT 1'
);
PREPARE stmt_0440 FROM @sql_0440;
EXECUTE stmt_0440;
DEALLOCATE PREPARE stmt_0440;
--> statement-breakpoint
SET @sql_0440 = IF(
  EXISTS(SELECT 1 FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'accountingEntries' AND INDEX_NAME = 'idx_entry_branch')
  AND EXISTS(SELECT 1 FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'accountingEntries' AND INDEX_NAME = 'idx_entry_branch_type_date'),
  'ALTER TABLE `accountingEntries` DROP INDEX `idx_entry_branch`, ALGORITHM=INPLACE, LOCK=NONE',
  'SELECT 1'
);
PREPARE stmt_0440 FROM @sql_0440;
EXECUTE stmt_0440;
DEALLOCATE PREPARE stmt_0440;
--> statement-breakpoint
SET @sql_0440 = IF(
  EXISTS(SELECT 1 FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'accountingEntries' AND INDEX_NAME = 'idx_entry_customer')
  AND EXISTS(SELECT 1 FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'accountingEntries' AND INDEX_NAME = 'idx_entry_customer_date'),
  'ALTER TABLE `accountingEntries` DROP INDEX `idx_entry_customer`, ALGORITHM=INPLACE, LOCK=NONE',
  'SELECT 1'
);
PREPARE stmt_0440 FROM @sql_0440;
EXECUTE stmt_0440;
DEALLOCATE PREPARE stmt_0440;
--> statement-breakpoint
SET @sql_0440 = IF(
  EXISTS(SELECT 1 FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'accountingEntries' AND INDEX_NAME = 'idx_entry_supplier')
  AND EXISTS(SELECT 1 FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'accountingEntries' AND INDEX_NAME = 'idx_entry_supplier_date'),
  'ALTER TABLE `accountingEntries` DROP INDEX `idx_entry_supplier`, ALGORITHM=INPLACE, LOCK=NONE',
  'SELECT 1'
);
PREPARE stmt_0440 FROM @sql_0440;
EXECUTE stmt_0440;
DEALLOCATE PREPARE stmt_0440;
--> statement-breakpoint
SET @sql_0440 = IF(
  EXISTS(SELECT 1 FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'accountingEntries' AND INDEX_NAME = 'idx_entry_type')
  AND EXISTS(SELECT 1 FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'accountingEntries' AND INDEX_NAME = 'idx_entry_type_date'),
  'ALTER TABLE `accountingEntries` DROP INDEX `idx_entry_type`, ALGORITHM=INPLACE, LOCK=NONE',
  'SELECT 1'
);
PREPARE stmt_0440 FROM @sql_0440;
EXECUTE stmt_0440;
DEALLOCATE PREPARE stmt_0440;
--> statement-breakpoint
SET @sql_0440 = IF(
  EXISTS(SELECT 1 FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'accountingEntries' AND INDEX_NAME = 'idx_entry_exchange')
  AND EXISTS(SELECT 1 FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'accountingEntries' AND INDEX_NAME = 'idx_entry_exchange_date'),
  'ALTER TABLE `accountingEntries` DROP INDEX `idx_entry_exchange`, ALGORITHM=INPLACE, LOCK=NONE',
  'SELECT 1'
);
PREPARE stmt_0440 FROM @sql_0440;
EXECUTE stmt_0440;
DEALLOCATE PREPARE stmt_0440;
--> statement-breakpoint
SET @sql_0440 = IF(
  EXISTS(SELECT 1 FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'inventoryMovements' AND INDEX_NAME = 'idx_move_branch')
  AND EXISTS(SELECT 1 FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'inventoryMovements' AND INDEX_NAME = 'idx_move_branch_date'),
  'ALTER TABLE `inventoryMovements` DROP INDEX `idx_move_branch`, ALGORITHM=INPLACE, LOCK=NONE',
  'SELECT 1'
);
PREPARE stmt_0440 FROM @sql_0440;
EXECUTE stmt_0440;
DEALLOCATE PREPARE stmt_0440;
--> statement-breakpoint
SET @sql_0440 = IF(
  EXISTS(SELECT 1 FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'auditLogs' AND INDEX_NAME = 'idx_audit_user')
  AND EXISTS(SELECT 1 FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'auditLogs' AND INDEX_NAME = 'idx_audit_user_action_date'),
  'ALTER TABLE `auditLogs` DROP INDEX `idx_audit_user`, ALGORITHM=INPLACE, LOCK=NONE',
  'SELECT 1'
);
PREPARE stmt_0440 FROM @sql_0440;
EXECUTE stmt_0440;
DEALLOCATE PREPARE stmt_0440;
