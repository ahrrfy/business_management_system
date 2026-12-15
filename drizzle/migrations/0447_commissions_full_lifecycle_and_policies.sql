-- 0447: منظومة الأهداف والعمولات الكاملة (TECHNICIAN + عمولة الفاتورة الواحدة + مكافآت + سياسات التوزيع).
-- جميع العبارات idempotent بالكامل وتعمل بأمان على MySQL 8.0 عند التشغيل الأول أو المعاد.

ALTER TABLE `invoiceAttributions`
  MODIFY COLUMN `role` ENUM('FLOOR_REP', 'RECEPTIONIST', 'CASHIER', 'FULFILLER', 'TECHNICIAN') NOT NULL;
--> statement-breakpoint

SET @add_col = IF(
  (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'commissionPlans' AND COLUMN_NAME = 'perInvoiceFixedAmount') = 0,
  'ALTER TABLE `commissionPlans` ADD COLUMN `perInvoiceFixedAmount` DECIMAL(15,2) NOT NULL DEFAULT 0.00',
  'SELECT 1'
);
PREPARE stmt_0447_1 FROM @add_col; EXECUTE stmt_0447_1; DEALLOCATE PREPARE stmt_0447_1;
--> statement-breakpoint

SET @add_col = IF(
  (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'commissionPlans' AND COLUMN_NAME = 'perInvoiceMinNetAmount') = 0,
  'ALTER TABLE `commissionPlans` ADD COLUMN `perInvoiceMinNetAmount` DECIMAL(15,2) NOT NULL DEFAULT 0.00',
  'SELECT 1'
);
PREPARE stmt_0447_2 FROM @add_col; EXECUTE stmt_0447_2; DEALLOCATE PREPARE stmt_0447_2;
--> statement-breakpoint

SET @add_col = IF(
  (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'commissionPlans' AND COLUMN_NAME = 'bountyPerWorkOrder') = 0,
  'ALTER TABLE `commissionPlans` ADD COLUMN `bountyPerWorkOrder` DECIMAL(15,2) NOT NULL DEFAULT 0.00',
  'SELECT 1'
);
PREPARE stmt_0447_3 FROM @add_col; EXECUTE stmt_0447_3; DEALLOCATE PREPARE stmt_0447_3;
--> statement-breakpoint

SET @add_col = IF(
  (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'commissionPlans' AND COLUMN_NAME = 'bountyPerOnlineOrder') = 0,
  'ALTER TABLE `commissionPlans` ADD COLUMN `bountyPerOnlineOrder` DECIMAL(15,2) NOT NULL DEFAULT 0.00',
  'SELECT 1'
);
PREPARE stmt_0447_4 FROM @add_col; EXECUTE stmt_0447_4; DEALLOCATE PREPARE stmt_0447_4;
--> statement-breakpoint

SET @add_col = IF(
  (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'commissionPlans' AND COLUMN_NAME = 'cashierBalancingAllowance') = 0,
  'ALTER TABLE `commissionPlans` ADD COLUMN `cashierBalancingAllowance` DECIMAL(15,2) NOT NULL DEFAULT 0.00',
  'SELECT 1'
);
PREPARE stmt_0447_5 FROM @add_col; EXECUTE stmt_0447_5; DEALLOCATE PREPARE stmt_0447_5;
--> statement-breakpoint

SET @add_col = IF(
  (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'commissionPlans' AND COLUMN_NAME = 'cashierDisqualificationThreshold') = 0,
  'ALTER TABLE `commissionPlans` ADD COLUMN `cashierDisqualificationThreshold` DECIMAL(15,2) NOT NULL DEFAULT 0.00',
  'SELECT 1'
);
PREPARE stmt_0447_6 FROM @add_col; EXECUTE stmt_0447_6; DEALLOCATE PREPARE stmt_0447_6;
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS `commissionAttributionPolicies` (
  `id` BIGINT AUTO_INCREMENT PRIMARY KEY,
  `branchId` BIGINT NULL,
  `scopeKey` BIGINT GENERATED ALWAYS AS (COALESCE(`branchId`, 0)) STORED NOT NULL,
  `workOrderTechnicianPct` DECIMAL(5,2) NOT NULL DEFAULT 0.00,
  `receptionDraftSplitPct` DECIMAL(5,2) NOT NULL DEFAULT 50.00,
  `updatedBy` INT NULL,
  `createdAt` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updatedAt` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY `uq_comm_attr_policy_scope` (`scopeKey`),
  KEY `idx_comm_attr_policy_branch` (`branchId`),
  CONSTRAINT `fk_comm_attr_policy_branch` FOREIGN KEY (`branchId`) REFERENCES `branches` (`id`),
  CONSTRAINT `fk_comm_attr_policy_user` FOREIGN KEY (`updatedBy`) REFERENCES `users` (`id`),
  CONSTRAINT `chk_comm_attr_wo_tech_pct` CHECK (`workOrderTechnicianPct` >= 0 AND `workOrderTechnicianPct` <= 100),
  CONSTRAINT `chk_comm_attr_draft_split_pct` CHECK (`receptionDraftSplitPct` >= 0 AND `receptionDraftSplitPct` <= 100)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
