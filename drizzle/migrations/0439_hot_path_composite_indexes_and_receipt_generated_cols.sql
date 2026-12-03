-- 0439: Hot-path composite indexes and receipts stored generated columns (refNorm, cashEventAt)
-- Online DDL (ALGORITHM=INPLACE, LOCK=NONE) used on all secondary index creations.
-- First align fk_receipts_approvedby from ON DELETE SET NULL to ON DELETE RESTRICT (matching
-- createdBy and executedBy) so MySQL 8.0 permits stored generated column cashEventAt referencing
-- approvedBy without ER_CANNOT_ADD_FOREIGN (1215) and preserves audit provenance.

SET @fk_approvedby_set_null = (
  SELECT COUNT(*) FROM information_schema.REFERENTIAL_CONSTRAINTS
  WHERE CONSTRAINT_SCHEMA = DATABASE()
    AND TABLE_NAME = 'receipts'
    AND CONSTRAINT_NAME = 'fk_receipts_approvedby'
    AND DELETE_RULE = 'SET NULL'
);
SET @sql_0439 = IF(
  @fk_approvedby_set_null > 0,
  'ALTER TABLE `receipts` DROP FOREIGN KEY `fk_receipts_approvedby`',
  'SELECT 1'
);
PREPARE stmt_0439 FROM @sql_0439;
EXECUTE stmt_0439;
DEALLOCATE PREPARE stmt_0439;
--> statement-breakpoint
SET @fk_approvedby_exists = (
  SELECT COUNT(*) FROM information_schema.REFERENTIAL_CONSTRAINTS
  WHERE CONSTRAINT_SCHEMA = DATABASE()
    AND TABLE_NAME = 'receipts'
    AND CONSTRAINT_NAME = 'fk_receipts_approvedby'
);
SET @sql_0439 = IF(
  @fk_approvedby_exists = 0,
  'ALTER TABLE `receipts` ADD CONSTRAINT `fk_receipts_approvedby` FOREIGN KEY (`approvedBy`) REFERENCES `users` (`id`)',
  'SELECT 1'
);
PREPARE stmt_0439 FROM @sql_0439;
EXECUTE stmt_0439;
DEALLOCATE PREPARE stmt_0439;
--> statement-breakpoint
SET @ref_exists = (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'receipts' AND COLUMN_NAME = 'refNorm'
);
SET @ref_gen = IFNULL((
  SELECT IFNULL(GENERATION_EXPRESSION, '') != ''
  FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'receipts' AND COLUMN_NAME = 'refNorm'
), 0);
SET @evt_exists = (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'receipts' AND COLUMN_NAME = 'cashEventAt'
);
SET @evt_gen = IFNULL((
  SELECT IFNULL(GENERATION_EXPRESSION, '') != ''
  FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'receipts' AND COLUMN_NAME = 'cashEventAt'
), 0);

SET @receipt_gcol_ddl = CASE
  WHEN @ref_exists = 0 AND @evt_exists = 0 THEN
    'ALTER TABLE `receipts` ADD COLUMN `refNorm` VARCHAR(100) GENERATED ALWAYS AS (UPPER(TRIM(`referenceNumber`))) STORED, ADD COLUMN `cashEventAt` TIMESTAMP GENERATED ALWAYS AS ((CASE WHEN `executedAt` IS NOT NULL THEN `executedAt` WHEN `approvedBy` IS NOT NULL AND `approvedAt` IS NOT NULL THEN `approvedAt` ELSE `createdAt` END)) STORED'
  WHEN @ref_exists = 1 AND @ref_gen = 0 AND @evt_exists = 1 AND @evt_gen = 0 THEN
    'ALTER TABLE `receipts` MODIFY COLUMN `refNorm` VARCHAR(100) GENERATED ALWAYS AS (UPPER(TRIM(`referenceNumber`))) STORED, MODIFY COLUMN `cashEventAt` TIMESTAMP GENERATED ALWAYS AS ((CASE WHEN `executedAt` IS NOT NULL THEN `executedAt` WHEN `approvedBy` IS NOT NULL AND `approvedAt` IS NOT NULL THEN `approvedAt` ELSE `createdAt` END)) STORED'
  ELSE 'SELECT 1'
END;
PREPARE stmt_0439 FROM @receipt_gcol_ddl;
EXECUTE stmt_0439;
DEALLOCATE PREPARE stmt_0439;
--> statement-breakpoint
SET @ref_exists2 = (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'receipts' AND COLUMN_NAME = 'refNorm'
);
SET @ref_gen2 = IFNULL((
  SELECT IFNULL(GENERATION_EXPRESSION, '') != ''
  FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'receipts' AND COLUMN_NAME = 'refNorm'
), 0);
SET @sql_0439 = CASE
  WHEN @ref_exists2 = 0 THEN
    'ALTER TABLE `receipts` ADD COLUMN `refNorm` VARCHAR(100) GENERATED ALWAYS AS (UPPER(TRIM(`referenceNumber`))) STORED'
  WHEN @ref_gen2 = 0 THEN
    'ALTER TABLE `receipts` MODIFY COLUMN `refNorm` VARCHAR(100) GENERATED ALWAYS AS (UPPER(TRIM(`referenceNumber`))) STORED'
  ELSE 'SELECT 1'
END;
PREPARE stmt_0439 FROM @sql_0439;
EXECUTE stmt_0439;
DEALLOCATE PREPARE stmt_0439;
--> statement-breakpoint
SET @evt_exists2 = (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'receipts' AND COLUMN_NAME = 'cashEventAt'
);
SET @evt_gen2 = IFNULL((
  SELECT IFNULL(GENERATION_EXPRESSION, '') != ''
  FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'receipts' AND COLUMN_NAME = 'cashEventAt'
), 0);
SET @sql_0439 = CASE
  WHEN @evt_exists2 = 0 THEN
    'ALTER TABLE `receipts` ADD COLUMN `cashEventAt` TIMESTAMP GENERATED ALWAYS AS ((CASE WHEN `executedAt` IS NOT NULL THEN `executedAt` WHEN `approvedBy` IS NOT NULL AND `approvedAt` IS NOT NULL THEN `approvedAt` ELSE `createdAt` END)) STORED'
  WHEN @evt_gen2 = 0 THEN
    'ALTER TABLE `receipts` MODIFY COLUMN `cashEventAt` TIMESTAMP GENERATED ALWAYS AS ((CASE WHEN `executedAt` IS NOT NULL THEN `executedAt` WHEN `approvedBy` IS NOT NULL AND `approvedAt` IS NOT NULL THEN `approvedAt` ELSE `createdAt` END)) STORED'
  ELSE 'SELECT 1'
END;
PREPARE stmt_0439 FROM @sql_0439;
EXECUTE stmt_0439;
DEALLOCATE PREPARE stmt_0439;
--> statement-breakpoint
SET @sql_0439 = IF(
  EXISTS(SELECT 1 FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'receipts' AND INDEX_NAME = 'idx_receipt_custody_pair'),
  'SELECT 1',
  'ALTER TABLE `receipts` ADD INDEX `idx_receipt_custody_pair` (`branchId`, `cashBucket`, `paymentMethod`, `receiptApprovalStatus`, `receiptStatus`, `refNorm`, `amount`), ALGORITHM=INPLACE, LOCK=NONE'
);
PREPARE stmt_0439 FROM @sql_0439;
EXECUTE stmt_0439;
DEALLOCATE PREPARE stmt_0439;
--> statement-breakpoint
SET @sql_0439 = IF(
  EXISTS(SELECT 1 FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'receipts' AND INDEX_NAME = 'idx_receipt_event_timeline'),
  'SELECT 1',
  'ALTER TABLE `receipts` ADD INDEX `idx_receipt_event_timeline` (`receiptApprovalStatus`, `receiptStatus`, `cashEventAt`, `id`), ALGORITHM=INPLACE, LOCK=NONE'
);
PREPARE stmt_0439 FROM @sql_0439;
EXECUTE stmt_0439;
DEALLOCATE PREPARE stmt_0439;
--> statement-breakpoint
SET @sql_0439 = IF(
  EXISTS(SELECT 1 FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'receipts' AND INDEX_NAME = 'idx_receipt_bucket_event'),
  'SELECT 1',
  'ALTER TABLE `receipts` ADD INDEX `idx_receipt_bucket_event` (`cashBucket`, `paymentMethod`, `receiptApprovalStatus`, `receiptStatus`, `branchId`, `cashEventAt`, `id`), ALGORITHM=INPLACE, LOCK=NONE'
);
PREPARE stmt_0439 FROM @sql_0439;
EXECUTE stmt_0439;
DEALLOCATE PREPARE stmt_0439;
--> statement-breakpoint
SET @sql_0439 = IF(
  EXISTS(SELECT 1 FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'idempotencyKeys' AND INDEX_NAME = 'idx_idem_op_ref_id'),
  'SELECT 1',
  'ALTER TABLE `idempotencyKeys` ADD INDEX `idx_idem_op_ref_id` (`operation`, `refId`, `id`), ALGORITHM=INPLACE, LOCK=NONE'
);
PREPARE stmt_0439 FROM @sql_0439;
EXECUTE stmt_0439;
DEALLOCATE PREPARE stmt_0439;
--> statement-breakpoint
SET @sql_0439 = IF(
  EXISTS(SELECT 1 FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'auditLogs' AND INDEX_NAME = 'idx_audit_entity_action_id'),
  'SELECT 1',
  'ALTER TABLE `auditLogs` ADD INDEX `idx_audit_entity_action_id` (`entityType`, `action`, `entityId`, `id`), ALGORITHM=INPLACE, LOCK=NONE'
);
PREPARE stmt_0439 FROM @sql_0439;
EXECUTE stmt_0439;
DEALLOCATE PREPARE stmt_0439;
--> statement-breakpoint
SET @sql_0439 = IF(
  EXISTS(SELECT 1 FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'shifts' AND INDEX_NAME = 'idx_shift_branch_opened'),
  'SELECT 1',
  'ALTER TABLE `shifts` ADD INDEX `idx_shift_branch_opened` (`branchId`, `openedAt`, `id`), ALGORITHM=INPLACE, LOCK=NONE'
);
PREPARE stmt_0439 FROM @sql_0439;
EXECUTE stmt_0439;
DEALLOCATE PREPARE stmt_0439;
--> statement-breakpoint
SET @sql_0439 = IF(
  EXISTS(SELECT 1 FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'shifts' AND INDEX_NAME = 'idx_shift_branch_status_closed'),
  'SELECT 1',
  'ALTER TABLE `shifts` ADD INDEX `idx_shift_branch_status_closed` (`branchId`, `shiftStatus`, `closedAt`), ALGORITHM=INPLACE, LOCK=NONE'
);
PREPARE stmt_0439 FROM @sql_0439;
EXECUTE stmt_0439;
DEALLOCATE PREPARE stmt_0439;
--> statement-breakpoint
SET @sql_0439 = IF(
  EXISTS(SELECT 1 FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'invoices' AND INDEX_NAME = 'idx_invoice_status_date'),
  'SELECT 1',
  'ALTER TABLE `invoices` ADD INDEX `idx_invoice_status_date` (`invoiceStatus`, `invoiceDate`), ALGORITHM=INPLACE, LOCK=NONE'
);
PREPARE stmt_0439 FROM @sql_0439;
EXECUTE stmt_0439;
DEALLOCATE PREPARE stmt_0439;
--> statement-breakpoint
SET @sql_0439 = IF(
  EXISTS(SELECT 1 FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'deliveryEvents' AND INDEX_NAME = 'idx_delivery_event_cn_type_id'),
  'SELECT 1',
  'ALTER TABLE `deliveryEvents` ADD INDEX `idx_delivery_event_cn_type_id` (`consignmentId`, `eventType`, `id`), ALGORITHM=INPLACE, LOCK=NONE'
);
PREPARE stmt_0439 FROM @sql_0439;
EXECUTE stmt_0439;
DEALLOCATE PREPARE stmt_0439;
--> statement-breakpoint
SET @sql_0439 = IF(
  EXISTS(SELECT 1 FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'inventoryMovements' AND INDEX_NAME = 'idx_move_branch_variant_delta'),
  'SELECT 1',
  'ALTER TABLE `inventoryMovements` ADD INDEX `idx_move_branch_variant_delta` (`branchId`, `variantId`, `signedDelta`), ALGORITHM=INPLACE, LOCK=NONE'
);
PREPARE stmt_0439 FROM @sql_0439;
EXECUTE stmt_0439;
DEALLOCATE PREPARE stmt_0439;
--> statement-breakpoint
SET @sql_0439 = IF(
  EXISTS(SELECT 1 FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'productImages' AND INDEX_NAME = 'idx_prod_img_prod_rev_prim_sort'),
  'SELECT 1',
  'ALTER TABLE `productImages` ADD INDEX `idx_prod_img_prod_rev_prim_sort` (`productId`, `reviewStatus`, `isPrimary`, `sortOrder`, `id`), ALGORITHM=INPLACE, LOCK=NONE'
);
PREPARE stmt_0439 FROM @sql_0439;
EXECUTE stmt_0439;
DEALLOCATE PREPARE stmt_0439;
--> statement-breakpoint
SET @sql_0439 = IF(
  EXISTS(SELECT 1 FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'products' AND INDEX_NAME = 'idx_product_active_id'),
  'SELECT 1',
  'ALTER TABLE `products` ADD INDEX `idx_product_active_id` (`isActive`, `id`), ALGORITHM=INPLACE, LOCK=NONE'
);
PREPARE stmt_0439 FROM @sql_0439;
EXECUTE stmt_0439;
DEALLOCATE PREPARE stmt_0439;
--> statement-breakpoint
SET @sql_0439 = IF(
  EXISTS(SELECT 1 FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'productUnits' AND INDEX_NAME = 'idx_unit_var_act_base_conv'),
  'SELECT 1',
  'ALTER TABLE `productUnits` ADD INDEX `idx_unit_var_act_base_conv` (`variantId`, `isActive`, `isBaseUnit`, `conversionFactor`, `id`), ALGORITHM=INPLACE, LOCK=NONE'
);
PREPARE stmt_0439 FROM @sql_0439;
EXECUTE stmt_0439;
DEALLOCATE PREPARE stmt_0439;
