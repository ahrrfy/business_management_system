-- 0444 — ربط الأجور الإضافية بالفواتير (invoiceId) وتحديث قيد chk_fc_customer
-- للسماح بأجور COD/الآجل غير المدفوعة مقدماً للضيوف المرتبطة بفاتورة صالحة.
-- كل عبارة محروسة بـ INFORMATION_SCHEMA + PREPARE/EXECUTE/DEALLOCATE PREPARE (آمنة للتطبيق المتكرّر).

-- 1) fulfillmentCharges.invoiceId (nullable bigint AFTER requestId)
SET @ddl_0444 = IF(
  EXISTS(
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'fulfillmentCharges'
      AND COLUMN_NAME = 'invoiceId'
  ),
  'SELECT 1',
  'ALTER TABLE `fulfillmentCharges` ADD COLUMN `invoiceId` bigint NULL AFTER `requestId`'
);
PREPARE stmt_0444 FROM @ddl_0444;
EXECUTE stmt_0444;
DEALLOCATE PREPARE stmt_0444;
--> statement-breakpoint
-- 2) index idx_fc_invoice
SET @ddl_0444 = IF(
  EXISTS(
    SELECT 1 FROM information_schema.STATISTICS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'fulfillmentCharges'
      AND INDEX_NAME = 'idx_fc_invoice'
  ),
  'SELECT 1',
  'CREATE INDEX `idx_fc_invoice` ON `fulfillmentCharges` (`invoiceId`)'
);
PREPARE stmt_0444 FROM @ddl_0444;
EXECUTE stmt_0444;
DEALLOCATE PREPARE stmt_0444;
--> statement-breakpoint
-- 3) foreign key fk_fc_invoice
SET @ddl_0444 = IF(
  EXISTS(
    SELECT 1 FROM information_schema.REFERENTIAL_CONSTRAINTS
    WHERE CONSTRAINT_SCHEMA = DATABASE()
      AND TABLE_NAME = 'fulfillmentCharges'
      AND CONSTRAINT_NAME = 'fk_fc_invoice'
  ),
  'SELECT 1',
  'ALTER TABLE `fulfillmentCharges` ADD CONSTRAINT `fk_fc_invoice` FOREIGN KEY (`invoiceId`) REFERENCES `invoices`(`id`) ON DELETE NO ACTION ON UPDATE NO ACTION'
);
PREPARE stmt_0444 FROM @ddl_0444;
EXECUTE stmt_0444;
DEALLOCATE PREPARE stmt_0444;
--> statement-breakpoint
-- 4) replace chk_fc_customer to include invoiceId IS NOT NULL
SET @ddl_0444 = IF(
  EXISTS(
    SELECT 1 FROM information_schema.TABLE_CONSTRAINTS
    WHERE CONSTRAINT_SCHEMA = DATABASE()
      AND TABLE_NAME = 'fulfillmentCharges'
      AND CONSTRAINT_NAME = 'chk_fc_customer'
  ),
  'ALTER TABLE `fulfillmentCharges` DROP CHECK `chk_fc_customer`',
  'SELECT 1'
);
PREPARE stmt_0444 FROM @ddl_0444;
EXECUTE stmt_0444;
DEALLOCATE PREPARE stmt_0444;
--> statement-breakpoint
SET @ddl_0444 = IF(
  EXISTS(
    SELECT 1 FROM information_schema.TABLE_CONSTRAINTS
    WHERE CONSTRAINT_SCHEMA = DATABASE()
      AND TABLE_NAME = 'fulfillmentCharges'
      AND CONSTRAINT_NAME = 'chk_fc_customer'
  ),
  'SELECT 1',
  'ALTER TABLE `fulfillmentCharges` ADD CONSTRAINT `chk_fc_customer` CHECK ((`fulfillmentCharges`.`amount` = 0 OR `fulfillmentCharges`.`customerId` IS NOT NULL OR `fulfillmentCharges`.`invoiceId` IS NOT NULL OR (`fulfillmentCharges`.`category` = ''SERVICE'' AND `fulfillmentCharges`.`status` IN (''APPROVED'',''COMPLETED'') AND `fulfillmentCharges`.`externalCost` = 0 AND `fulfillmentCharges`.`paidAmount` = `fulfillmentCharges`.`amount` AND `fulfillmentCharges`.`payeeSupplierId` IS NULL AND `fulfillmentCharges`.`payeePartyId` IS NULL AND `fulfillmentCharges`.`payeeUserId` IS NULL AND `fulfillmentCharges`.`payeeName` IS NULL)))'
);
PREPARE stmt_0444 FROM @ddl_0444;
EXECUTE stmt_0444;
DEALLOCATE PREPARE stmt_0444;
