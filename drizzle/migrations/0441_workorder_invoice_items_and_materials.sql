-- 0441 — تجسيد بنود فواتير أوامر الشغل المخصّصة، لقطة المواصفات، وربط مواد الاستقبال وحاسبة الطباعة.
-- 1) products.allowZeroMaterialsWorkOrder: إذنٌ صريح لخدمات التصميم/العمل اليدوي الخالص بلا مواد خام.
-- 2) invoiceItems: إتاحة variantId فارغاً لبنود أوامر الشغل المخصّصة + specSnapshotJson + فهرس/FK
--    (ON DELETE RESTRICT لتجنّب خطأ MySQL 8.4 رقم 3823 مع CHECK) + حارس chk_invoice_items_anchor.
-- 3) receptionDraftLines.materialsJson: حفظ مواد المسوّدة الخام/المستهلكة وتمريرها ذرّياً عند التثبيت.
-- 4) printWideMedia / printPaperUpcharges / printFinishingOptions: ربط اختياري بصنف المادة ومعامل الاستهلاك.

SET @ddl_0441 = IF(
  EXISTS(
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'products'
      AND COLUMN_NAME = 'allowZeroMaterialsWorkOrder'
  ),
  'SELECT 1',
  'ALTER TABLE `products` ADD COLUMN `allowZeroMaterialsWorkOrder` tinyint(1) NOT NULL DEFAULT 0'
);
PREPARE stmt_0441 FROM @ddl_0441;
EXECUTE stmt_0441;
DEALLOCATE PREPARE stmt_0441;
--> statement-breakpoint
SET @ddl_0441 = IF(
  EXISTS(
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'invoiceItems'
      AND COLUMN_NAME = 'variantId'
      AND IS_NULLABLE = 'NO'
  ),
  'ALTER TABLE `invoiceItems` MODIFY COLUMN `variantId` bigint NULL',
  'SELECT 1'
);
PREPARE stmt_0441 FROM @ddl_0441;
EXECUTE stmt_0441;
DEALLOCATE PREPARE stmt_0441;
--> statement-breakpoint
SET @ddl_0441 = IF(
  EXISTS(
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'invoiceItems'
      AND COLUMN_NAME = 'specSnapshotJson'
  ),
  'SELECT 1',
  'ALTER TABLE `invoiceItems` ADD COLUMN `specSnapshotJson` json NULL'
);
PREPARE stmt_0441 FROM @ddl_0441;
EXECUTE stmt_0441;
DEALLOCATE PREPARE stmt_0441;
--> statement-breakpoint
SET @ddl_0441 = IF(
  EXISTS(
    SELECT 1 FROM information_schema.STATISTICS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'invoiceItems'
      AND INDEX_NAME = 'idx_item_work_order'
  ),
  'SELECT 1',
  'CREATE INDEX `idx_item_work_order` ON `invoiceItems` (`workOrderId`)'
);
PREPARE stmt_0441 FROM @ddl_0441;
EXECUTE stmt_0441;
DEALLOCATE PREPARE stmt_0441;
--> statement-breakpoint
SET @ddl_0441 = IF(
  EXISTS(
    SELECT 1 FROM information_schema.REFERENTIAL_CONSTRAINTS
    WHERE CONSTRAINT_SCHEMA = DATABASE()
      AND TABLE_NAME = 'invoiceItems'
      AND CONSTRAINT_NAME = 'fk_item_work_order'
  ),
  'SELECT 1',
  'ALTER TABLE `invoiceItems` ADD CONSTRAINT `fk_item_work_order` FOREIGN KEY (`workOrderId`) REFERENCES `workOrders`(`id`) ON DELETE RESTRICT ON UPDATE NO ACTION'
);
PREPARE stmt_0441 FROM @ddl_0441;
EXECUTE stmt_0441;
DEALLOCATE PREPARE stmt_0441;
--> statement-breakpoint
SET @ddl_0441 = IF(
  EXISTS(
    SELECT 1 FROM information_schema.TABLE_CONSTRAINTS
    WHERE CONSTRAINT_SCHEMA = DATABASE()
      AND TABLE_NAME = 'invoiceItems'
      AND CONSTRAINT_NAME = 'chk_invoice_items_anchor'
  ),
  'SELECT 1',
  'ALTER TABLE `invoiceItems` ADD CONSTRAINT `chk_invoice_items_anchor` CHECK ((`variantId` IS NOT NULL OR `workOrderId` IS NOT NULL))'
);
PREPARE stmt_0441 FROM @ddl_0441;
EXECUTE stmt_0441;
DEALLOCATE PREPARE stmt_0441;
--> statement-breakpoint
SET @ddl_0441 = IF(
  EXISTS(
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'receptionDraftLines'
      AND COLUMN_NAME = 'materialsJson'
  ),
  'SELECT 1',
  'ALTER TABLE `receptionDraftLines` ADD COLUMN `materialsJson` json NULL'
);
PREPARE stmt_0441 FROM @ddl_0441;
EXECUTE stmt_0441;
DEALLOCATE PREPARE stmt_0441;
--> statement-breakpoint
SET @ddl_0441 = IF(
  EXISTS(
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'printWideMedia'
      AND COLUMN_NAME = 'materialVariantId'
  ),
  'SELECT 1',
  'ALTER TABLE `printWideMedia` ADD COLUMN `materialVariantId` bigint NULL'
);
PREPARE stmt_0441 FROM @ddl_0441;
EXECUTE stmt_0441;
DEALLOCATE PREPARE stmt_0441;
--> statement-breakpoint
SET @ddl_0441 = IF(
  EXISTS(
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'printWideMedia'
      AND COLUMN_NAME = 'consumptionBasis'
  ),
  'SELECT 1',
  'ALTER TABLE `printWideMedia` ADD COLUMN `consumptionBasis` varchar(32) NULL'
);
PREPARE stmt_0441 FROM @ddl_0441;
EXECUTE stmt_0441;
DEALLOCATE PREPARE stmt_0441;
--> statement-breakpoint
SET @ddl_0441 = IF(
  EXISTS(
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'printWideMedia'
      AND COLUMN_NAME = 'consumptionFactor'
  ),
  'SELECT 1',
  'ALTER TABLE `printWideMedia` ADD COLUMN `consumptionFactor` decimal(15,4) NULL'
);
PREPARE stmt_0441 FROM @ddl_0441;
EXECUTE stmt_0441;
DEALLOCATE PREPARE stmt_0441;
--> statement-breakpoint
SET @ddl_0441 = IF(
  EXISTS(
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'printPaperUpcharges'
      AND COLUMN_NAME = 'materialVariantId'
  ),
  'SELECT 1',
  'ALTER TABLE `printPaperUpcharges` ADD COLUMN `materialVariantId` bigint NULL'
);
PREPARE stmt_0441 FROM @ddl_0441;
EXECUTE stmt_0441;
DEALLOCATE PREPARE stmt_0441;
--> statement-breakpoint
SET @ddl_0441 = IF(
  EXISTS(
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'printPaperUpcharges'
      AND COLUMN_NAME = 'consumptionBasis'
  ),
  'SELECT 1',
  'ALTER TABLE `printPaperUpcharges` ADD COLUMN `consumptionBasis` varchar(32) NULL'
);
PREPARE stmt_0441 FROM @ddl_0441;
EXECUTE stmt_0441;
DEALLOCATE PREPARE stmt_0441;
--> statement-breakpoint
SET @ddl_0441 = IF(
  EXISTS(
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'printPaperUpcharges'
      AND COLUMN_NAME = 'consumptionFactor'
  ),
  'SELECT 1',
  'ALTER TABLE `printPaperUpcharges` ADD COLUMN `consumptionFactor` decimal(15,4) NULL'
);
PREPARE stmt_0441 FROM @ddl_0441;
EXECUTE stmt_0441;
DEALLOCATE PREPARE stmt_0441;
--> statement-breakpoint
SET @ddl_0441 = IF(
  EXISTS(
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'printFinishingOptions'
      AND COLUMN_NAME = 'materialVariantId'
  ),
  'SELECT 1',
  'ALTER TABLE `printFinishingOptions` ADD COLUMN `materialVariantId` bigint NULL'
);
PREPARE stmt_0441 FROM @ddl_0441;
EXECUTE stmt_0441;
DEALLOCATE PREPARE stmt_0441;
--> statement-breakpoint
SET @ddl_0441 = IF(
  EXISTS(
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'printFinishingOptions'
      AND COLUMN_NAME = 'consumptionBasis'
  ),
  'SELECT 1',
  'ALTER TABLE `printFinishingOptions` ADD COLUMN `consumptionBasis` varchar(32) NULL'
);
PREPARE stmt_0441 FROM @ddl_0441;
EXECUTE stmt_0441;
DEALLOCATE PREPARE stmt_0441;
--> statement-breakpoint
SET @ddl_0441 = IF(
  EXISTS(
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'printFinishingOptions'
      AND COLUMN_NAME = 'consumptionFactor'
  ),
  'SELECT 1',
  'ALTER TABLE `printFinishingOptions` ADD COLUMN `consumptionFactor` decimal(15,4) NULL'
);
PREPARE stmt_0441 FROM @ddl_0441;
EXECUTE stmt_0441;
DEALLOCATE PREPARE stmt_0441;
