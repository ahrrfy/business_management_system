-- الهجرة 0449 (PR #6 / A3 + A7):
-- 1) ربط كوبونات الزيارة القادمة بالفاتورة المُصدِرة (`issuedByInvoiceId`) لإبطال الكوبونات
--    غير المستهلَكة ذرياً عند إلغاء أو إرجاع الفاتورة المُصدِرة.
-- 2) توسيع حالة شهادة الزكاة (`zakatAssessments.zakatAssessmentStatus`) لتشمل `VOID`
--    لإبطال الشهادات المعتمدة التي لم يُصرف منها أي مبلغ (`paidAmount == 0`).
SET @col_exists := (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE()
    AND TABLE_NAME = 'coupons'
    AND COLUMN_NAME = 'issuedByInvoiceId'
);
SET @sql_stmt := IF(
  @col_exists = 0,
  'ALTER TABLE `coupons` ADD COLUMN `issuedByInvoiceId` bigint NULL AFTER `customerId`',
  'SELECT 1'
);
PREPARE stmt FROM @sql_stmt;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;
--> statement-breakpoint
SET @idx_exists := (
  SELECT COUNT(*) FROM information_schema.STATISTICS
  WHERE TABLE_SCHEMA = DATABASE()
    AND TABLE_NAME = 'coupons'
    AND INDEX_NAME = 'idx_coupon_issued_by_invoice'
);
SET @sql_stmt := IF(
  @idx_exists = 0,
  'ALTER TABLE `coupons` ADD INDEX `idx_coupon_issued_by_invoice` (`issuedByInvoiceId`)',
  'SELECT 1'
);
PREPARE stmt FROM @sql_stmt;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;
--> statement-breakpoint
SET @zakat_void_missing := (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE()
    AND TABLE_NAME = 'zakatAssessments'
    AND COLUMN_NAME = 'zakatAssessmentStatus'
    AND COLUMN_TYPE NOT LIKE "%'VOID'%"
);
SET @sql_stmt := IF(
  @zakat_void_missing > 0,
  "ALTER TABLE `zakatAssessments` MODIFY COLUMN `zakatAssessmentStatus` enum('DRAFT','PENDING_APPROVAL','APPROVED','PARTIALLY_PAID','PAID','VOID') NOT NULL DEFAULT 'DRAFT'",
  'SELECT 1'
);
PREPARE stmt FROM @sql_stmt;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;
