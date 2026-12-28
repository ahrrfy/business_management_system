-- 0453 — أعمدة خطة التوصيل المسبقة على الفواتير (منفصلة عن إيراد deliveryFee).
-- تُمكّن تحويل أي فاتورة حيّة (بما فيها المدفوعة) إلى توصيل قبل الإسناد أو عنده، مع حفظ
-- العنوان والهاتف والمحافظة والأجرة المخطّطة وسياسة التحصيل (COURIER/COUNTER/SHOP).
-- جميع العبارات idempotent بالكامل (INFORMATION_SCHEMA + PREPARE/EXECUTE).

SET @ddl_0453 = IF(
  EXISTS(
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'invoices'
      AND COLUMN_NAME = 'hasDelivery'
  ),
  'SELECT 1',
  'ALTER TABLE `invoices` ADD COLUMN `hasDelivery` tinyint(1) NOT NULL DEFAULT 0 AFTER `freeShippingPromotionId`'
);
PREPARE stmt_0453 FROM @ddl_0453;
EXECUTE stmt_0453;
DEALLOCATE PREPARE stmt_0453;
--> statement-breakpoint
SET @ddl_0453 = IF(
  EXISTS(
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'invoices'
      AND COLUMN_NAME = 'deliveryAddress'
  ),
  'SELECT 1',
  'ALTER TABLE `invoices` ADD COLUMN `deliveryAddress` text NULL AFTER `hasDelivery`'
);
PREPARE stmt_0453 FROM @ddl_0453;
EXECUTE stmt_0453;
DEALLOCATE PREPARE stmt_0453;
--> statement-breakpoint
SET @ddl_0453 = IF(
  EXISTS(
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'invoices'
      AND COLUMN_NAME = 'deliveryPhone'
  ),
  'SELECT 1',
  'ALTER TABLE `invoices` ADD COLUMN `deliveryPhone` varchar(32) NULL AFTER `deliveryAddress`'
);
PREPARE stmt_0453 FROM @ddl_0453;
EXECUTE stmt_0453;
DEALLOCATE PREPARE stmt_0453;
--> statement-breakpoint
SET @ddl_0453 = IF(
  EXISTS(
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'invoices'
      AND COLUMN_NAME = 'deliveryGovernorate'
  ),
  'SELECT 1',
  'ALTER TABLE `invoices` ADD COLUMN `deliveryGovernorate` varchar(40) NULL AFTER `deliveryPhone`'
);
PREPARE stmt_0453 FROM @ddl_0453;
EXECUTE stmt_0453;
DEALLOCATE PREPARE stmt_0453;
--> statement-breakpoint
SET @ddl_0453 = IF(
  EXISTS(
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'invoices'
      AND COLUMN_NAME = 'plannedDeliveryFee'
  ),
  'SELECT 1',
  'ALTER TABLE `invoices` ADD COLUMN `plannedDeliveryFee` decimal(15,2) NOT NULL DEFAULT ''0.00'' AFTER `deliveryGovernorate`'
);
PREPARE stmt_0453 FROM @ddl_0453;
EXECUTE stmt_0453;
DEALLOCATE PREPARE stmt_0453;
--> statement-breakpoint
SET @ddl_0453 = IF(
  EXISTS(
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'invoices'
      AND COLUMN_NAME = 'invoiceDeliveryFeeCollection'
  ),
  'SELECT 1',
  'ALTER TABLE `invoices` ADD COLUMN `invoiceDeliveryFeeCollection` enum(''COURIER'',''COUNTER'',''SHOP'') NOT NULL DEFAULT ''COURIER'' AFTER `plannedDeliveryFee`'
);
PREPARE stmt_0453 FROM @ddl_0453;
EXECUTE stmt_0453;
DEALLOCATE PREPARE stmt_0453;
