-- 0452: إضافة حالة VOIDED إلى مصاريف الشراء (purchaseCharges.status) وتحديث قيد دورة الحياة
-- لإغلاق باب مسودات مصاريف الشراء العالقة دون قفل فترة محاسبية.
-- جميع العبارات idempotent بالكامل وتعمل بأمان على MySQL 8.0 عند التشغيل الأول أو المعاد.

SET @ddl_0452_drop = IF(
  EXISTS(
    SELECT 1 FROM information_schema.TABLE_CONSTRAINTS
    WHERE CONSTRAINT_SCHEMA = DATABASE()
      AND TABLE_NAME = 'purchaseCharges'
      AND CONSTRAINT_NAME = 'chk_purchase_charge_lifecycle'
  ),
  'ALTER TABLE `purchaseCharges` DROP CHECK `chk_purchase_charge_lifecycle`',
  'SELECT 1'
);
PREPARE stmt_0452_drop FROM @ddl_0452_drop;
EXECUTE stmt_0452_drop;
DEALLOCATE PREPARE stmt_0452_drop;
--> statement-breakpoint
SET @ddl_0452_col = IF(
  EXISTS(
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'purchaseCharges'
      AND COLUMN_NAME = 'status'
      AND COLUMN_TYPE LIKE '%''VOIDED''%'
  ),
  'SELECT 1',
  'ALTER TABLE `purchaseCharges` MODIFY COLUMN `status` enum(''DRAFT'',''POSTED'',''REVERSED'',''VOIDED'') NOT NULL DEFAULT ''DRAFT'''
);
PREPARE stmt_0452_col FROM @ddl_0452_col;
EXECUTE stmt_0452_col;
DEALLOCATE PREPARE stmt_0452_col;
--> statement-breakpoint
SET @ddl_0452_chk = IF(
  EXISTS(
    SELECT 1 FROM information_schema.TABLE_CONSTRAINTS
    WHERE CONSTRAINT_SCHEMA = DATABASE()
      AND TABLE_NAME = 'purchaseCharges'
      AND CONSTRAINT_NAME = 'chk_purchase_charge_lifecycle'
  ),
  'SELECT 1',
  'ALTER TABLE `purchaseCharges` ADD CONSTRAINT `chk_purchase_charge_lifecycle` CHECK (((`status` = ''DRAFT'' AND `postingEntryId` IS NULL AND `postedBy` IS NULL AND `postedAt` IS NULL AND `reversalEntryId` IS NULL AND `reversedBy` IS NULL AND `reversedAt` IS NULL) OR (`status` = ''POSTED'' AND `postingEntryId` IS NOT NULL AND `postedBy` IS NOT NULL AND `postedAt` IS NOT NULL AND (`settlement` = ''PAYABLE'' OR `paymentReceiptId` IS NOT NULL) AND `reversalEntryId` IS NULL AND `reversedBy` IS NULL AND `reversedAt` IS NULL) OR (`status` = ''REVERSED'' AND `postingEntryId` IS NOT NULL AND `postedAt` IS NOT NULL AND `reversalEntryId` IS NOT NULL AND `reversedBy` IS NOT NULL AND `reversedAt` IS NOT NULL AND `reversalReason` IS NOT NULL) OR (`status` = ''VOIDED'' AND `postingEntryId` IS NULL AND `postedBy` IS NULL AND `postedAt` IS NULL AND `paymentReceiptId` IS NULL AND `reversalEntryId` IS NULL AND `reversalReceiptId` IS NULL AND `reversedBy` IS NOT NULL AND `reversedAt` IS NOT NULL AND `reversalReason` IS NOT NULL)))'
);
PREPARE stmt_0452_chk FROM @ddl_0452_chk;
EXECUTE stmt_0452_chk;
DEALLOCATE PREPARE stmt_0452_chk;
