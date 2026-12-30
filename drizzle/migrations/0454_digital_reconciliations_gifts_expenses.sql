-- 0454 (extras): تعدد مطابقات محافظ المزودين في اليوم مع حصر VARIANCE_OPEN بواحدة لكل محفظة،
-- ودعم العمليات بلا وردية نقدية (CREDIT / GIFT / PETTY_CASH)، وتوسيع حركات المحفظة ومصدر المصروف بـ DIGITAL.

-- 1) digitalWalletReconciliations: إنشاء الفهرس غير الفريد أولاً لحماية قيد FK على walletId ثم إسقاط uq_dwrecon_wallet_date
SET @has_idx_dwrecon_wallet_date := (
  SELECT COUNT(*)
  FROM information_schema.statistics
  WHERE table_schema = DATABASE()
    AND table_name = 'digitalWalletReconciliations'
    AND index_name = 'idx_dwrecon_wallet_date'
);
SET @sql_idx_dwrecon_wallet_date := IF(
  @has_idx_dwrecon_wallet_date = 0,
  'CREATE INDEX `idx_dwrecon_wallet_date` ON `digitalWalletReconciliations` (`walletId`, `businessDate`)',
  'SELECT 1'
);
PREPARE stmt_idx_dwrecon_wallet_date FROM @sql_idx_dwrecon_wallet_date;
EXECUTE stmt_idx_dwrecon_wallet_date;
DEALLOCATE PREPARE stmt_idx_dwrecon_wallet_date;
--> statement-breakpoint

SET @has_uq_dwrecon_wallet_date := (
  SELECT COUNT(*)
  FROM information_schema.statistics
  WHERE table_schema = DATABASE()
    AND table_name = 'digitalWalletReconciliations'
    AND index_name = 'uq_dwrecon_wallet_date'
);
SET @sql_drop_uq_dwrecon_wallet_date := IF(
  @has_uq_dwrecon_wallet_date > 0,
  'ALTER TABLE `digitalWalletReconciliations` DROP INDEX `uq_dwrecon_wallet_date`',
  'SELECT 1'
);
PREPARE stmt_drop_uq_dwrecon_wallet_date FROM @sql_drop_uq_dwrecon_wallet_date;
EXECUTE stmt_drop_uq_dwrecon_wallet_date;
DEALLOCATE PREPARE stmt_drop_uq_dwrecon_wallet_date;
--> statement-breakpoint

-- إغلاق أي مطابقات تاريخية قديمة مكررة بحالة VARIANCE_OPEN لنفس المحفظة مع الإبقاء على الأحدث فقط قبل إنشاء الفهرس الفريد
UPDATE `digitalWalletReconciliations` r
INNER JOIN (
  SELECT `walletId`, MAX(`id`) AS `keepId`
  FROM `digitalWalletReconciliations`
  WHERE `status` = 'VARIANCE_OPEN'
  GROUP BY `walletId`
  HAVING COUNT(*) > 1
) dup ON dup.`walletId` = r.`walletId` AND r.`id` < dup.`keepId`
SET
  r.`status` = 'RESOLVED',
  r.`reviewedBy` = COALESCE(r.`reviewedBy`, r.`countedBy`),
  r.`reviewedAt` = COALESCE(r.`reviewedAt`, NOW()),
  r.`notes` = TRIM(CONCAT(COALESCE(r.`notes`, ''), ' [SUPERSEDED_BY_NEWER_RECONCILIATION]'))
WHERE r.`status` = 'VARIANCE_OPEN';
--> statement-breakpoint

-- فهرس فريد وظيفي (MySQL 8) يضمن وجود صف VARIANCE_OPEN واحد على الأكثر لكل محفظة في أي وقت
SET @has_uq_dwrecon_open := (
  SELECT COUNT(*)
  FROM information_schema.statistics
  WHERE table_schema = DATABASE()
    AND table_name = 'digitalWalletReconciliations'
    AND index_name = 'uq_dwrecon_wallet_variance_open'
);
SET @sql_uq_dwrecon_open := IF(
  @has_uq_dwrecon_open = 0,
  'CREATE UNIQUE INDEX `uq_dwrecon_wallet_variance_open` ON `digitalWalletReconciliations` ((CASE WHEN `status` = ''VARIANCE_OPEN'' THEN `walletId` ELSE NULL END))',
  'SELECT 1'
);
PREPARE stmt_uq_dwrecon_open FROM @sql_uq_dwrecon_open;
EXECUTE stmt_uq_dwrecon_open;
DEALLOCATE PREPARE stmt_uq_dwrecon_open;
--> statement-breakpoint

-- 2) digitalSaleIntents.shiftId: السماح بـ NULL عند عدم وجود حركة نقدية (CREDIT / GIFT / PETTY_CASH)
ALTER TABLE `digitalSaleIntents`
  MODIFY COLUMN `shiftId` BIGINT NULL;
--> statement-breakpoint

-- 3) digitalWalletTransactions: توسيع enum النوع + ربط intentId الاختياري
ALTER TABLE `digitalWalletTransactions`
  MODIFY COLUMN `type` ENUM(
    'OPENING',
    'DEPOSIT',
    'SALE_CONSUMPTION',
    'SALE_REVERSAL',
    'WITHDRAWAL',
    'ADJUSTMENT',
    'WRITEOFF',
    'GIFT_CONSUMPTION',
    'GIFT_REVERSAL',
    'EXPENSE_CONSUMPTION',
    'EXPENSE_REVERSAL'
  ) NOT NULL;
--> statement-breakpoint

SET @has_dwt_intent_col := (
  SELECT COUNT(*)
  FROM information_schema.columns
  WHERE table_schema = DATABASE()
    AND table_name = 'digitalWalletTransactions'
    AND column_name = 'intentId'
);
SET @sql_dwt_intent_col := IF(
  @has_dwt_intent_col = 0,
  'ALTER TABLE `digitalWalletTransactions` ADD COLUMN `intentId` BIGINT DEFAULT NULL',
  'SELECT 1'
);
PREPARE stmt_dwt_intent_col FROM @sql_dwt_intent_col;
EXECUTE stmt_dwt_intent_col;
DEALLOCATE PREPARE stmt_dwt_intent_col;
--> statement-breakpoint

SET @has_idx_dwt_intent := (
  SELECT COUNT(*)
  FROM information_schema.statistics
  WHERE table_schema = DATABASE()
    AND table_name = 'digitalWalletTransactions'
    AND index_name = 'idx_dwt_intent'
);
SET @sql_idx_dwt_intent := IF(
  @has_idx_dwt_intent = 0,
  'CREATE INDEX `idx_dwt_intent` ON `digitalWalletTransactions` (`intentId`)',
  'SELECT 1'
);
PREPARE stmt_idx_dwt_intent FROM @sql_idx_dwt_intent;
EXECUTE stmt_idx_dwt_intent;
DEALLOCATE PREPARE stmt_idx_dwt_intent;
--> statement-breakpoint

-- 4) expenses: توسيع expenseSource بقيمة DIGITAL + ربط digitalIntentId الاختياري
ALTER TABLE `expenses`
  MODIFY COLUMN `expenseSource` ENUM('CASH', 'STOCK', 'ACCRUAL', 'DIGITAL') NOT NULL DEFAULT 'CASH';
--> statement-breakpoint

SET @has_exp_digital_intent_col := (
  SELECT COUNT(*)
  FROM information_schema.columns
  WHERE table_schema = DATABASE()
    AND table_name = 'expenses'
    AND column_name = 'digitalIntentId'
);
SET @sql_exp_digital_intent_col := IF(
  @has_exp_digital_intent_col = 0,
  'ALTER TABLE `expenses` ADD COLUMN `digitalIntentId` BIGINT DEFAULT NULL',
  'SELECT 1'
);
PREPARE stmt_exp_digital_intent_col FROM @sql_exp_digital_intent_col;
EXECUTE stmt_exp_digital_intent_col;
DEALLOCATE PREPARE stmt_exp_digital_intent_col;
--> statement-breakpoint

SET @has_idx_exp_digital_intent := (
  SELECT COUNT(*)
  FROM information_schema.statistics
  WHERE table_schema = DATABASE()
    AND table_name = 'expenses'
    AND index_name = 'idx_expense_digital_intent'
);
SET @sql_idx_exp_digital_intent := IF(
  @has_idx_exp_digital_intent = 0,
  'CREATE INDEX `idx_expense_digital_intent` ON `expenses` (`digitalIntentId`)',
  'SELECT 1'
);
PREPARE stmt_idx_exp_digital_intent FROM @sql_idx_exp_digital_intent;
EXECUTE stmt_idx_exp_digital_intent;
DEALLOCATE PREPARE stmt_idx_exp_digital_intent;
--> statement-breakpoint

-- 5) digitalSaleDetails: تثبيت مدة الاشتراك وقت الإصدار كـ snapshot غير متأثر بتعديل العرض لاحقاً
SET @has_dsd_sub_duration_col := (
  SELECT COUNT(*)
  FROM information_schema.columns
  WHERE table_schema = DATABASE()
    AND table_name = 'digitalSaleDetails'
    AND column_name = 'subscriptionDurationDaysSnapshot'
);
SET @sql_dsd_sub_duration_col := IF(
  @has_dsd_sub_duration_col = 0,
  'ALTER TABLE `digitalSaleDetails` ADD COLUMN `subscriptionDurationDaysSnapshot` INT DEFAULT NULL',
  'SELECT 1'
);
PREPARE stmt_dsd_sub_duration_col FROM @sql_dsd_sub_duration_col;
EXECUTE stmt_dsd_sub_duration_col;
DEALLOCATE PREPARE stmt_dsd_sub_duration_col;
--> statement-breakpoint

UPDATE `digitalSaleDetails` d
INNER JOIN `digitalOfferings` o ON o.`id` = d.`offeringId`
SET d.`subscriptionDurationDaysSnapshot` = o.`subscriptionDurationDays`
WHERE d.`subscriptionDurationDaysSnapshot` IS NULL
  AND o.`subscriptionDurationDays` IS NOT NULL;
