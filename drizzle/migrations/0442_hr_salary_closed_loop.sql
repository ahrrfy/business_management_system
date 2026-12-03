-- 0442 — الهجرة الموحّدة الرشيقة لدورة حياة الرواتب والسلف والمكافآت والجزاءات والمخالصات (HR Salary Closed Loop).
-- كل عبارة DDL محروسة بـ INFORMATION_SCHEMA + PREPARE/EXECUTE/DEALLOCATE PREPARE (آمنة للتطبيق المتكرّر 100%).
-- كل أسماء الأعمدة فيزيائية مطابقة لـ MySQL، وكل مفتاح أجنبي مسمّى صراحةً بطول <= 64 حرفاً.

-- 1) employees.preferredPayoutMethod
SET @ddl_0442 = IF(
  EXISTS(
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'employees'
      AND COLUMN_NAME = 'preferredPayoutMethod'
  ),
  'SELECT 1',
  'ALTER TABLE `employees` ADD COLUMN `preferredPayoutMethod` enum(''CASH'',''CARD'',''TRANSFER'',''WALLET'') NOT NULL DEFAULT ''CASH'''
);
PREPARE stmt_0442 FROM @ddl_0442;
EXECUTE stmt_0442;
DEALLOCATE PREPARE stmt_0442;
--> statement-breakpoint
-- 2) payrollLegalSettings.enforceTenPercentPenaltyCap
SET @ddl_0442 = IF(
  EXISTS(
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'payrollLegalSettings'
      AND COLUMN_NAME = 'enforceTenPercentPenaltyCap'
  ),
  'SELECT 1',
  'ALTER TABLE `payrollLegalSettings` ADD COLUMN `enforceTenPercentPenaltyCap` tinyint(1) NOT NULL DEFAULT 0'
);
PREPARE stmt_0442 FROM @ddl_0442;
EXECUTE stmt_0442;
DEALLOCATE PREPARE stmt_0442;
--> statement-breakpoint
-- 3) payrollRuns.snapshotVersion
SET @ddl_0442 = IF(
  EXISTS(
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'payrollRuns'
      AND COLUMN_NAME = 'snapshotVersion'
  ),
  'SELECT 1',
  'ALTER TABLE `payrollRuns` ADD COLUMN `snapshotVersion` int NOT NULL DEFAULT 2'
);
PREPARE stmt_0442 FROM @ddl_0442;
EXECUTE stmt_0442;
DEALLOCATE PREPARE stmt_0442;
--> statement-breakpoint
-- 4) payrollItems: snapshotVersion + spotBonus + leaveEncashment + leaveDeduction + suspensionDeduction + contractSalarySnapshot
SET @ddl_0442 = IF(
  EXISTS(
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'payrollItems'
      AND COLUMN_NAME = 'snapshotVersion'
  ),
  'SELECT 1',
  'ALTER TABLE `payrollItems` ADD COLUMN `snapshotVersion` int NOT NULL DEFAULT 2'
);
PREPARE stmt_0442 FROM @ddl_0442;
EXECUTE stmt_0442;
DEALLOCATE PREPARE stmt_0442;
--> statement-breakpoint
SET @ddl_0442 = IF(
  EXISTS(
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'payrollItems'
      AND COLUMN_NAME = 'spotBonus'
  ),
  'SELECT 1',
  'ALTER TABLE `payrollItems` ADD COLUMN `spotBonus` decimal(15,2) NOT NULL DEFAULT ''0.00'''
);
PREPARE stmt_0442 FROM @ddl_0442;
EXECUTE stmt_0442;
DEALLOCATE PREPARE stmt_0442;
--> statement-breakpoint
SET @ddl_0442 = IF(
  EXISTS(
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'payrollItems'
      AND COLUMN_NAME = 'leaveEncashment'
  ),
  'SELECT 1',
  'ALTER TABLE `payrollItems` ADD COLUMN `leaveEncashment` decimal(15,2) NOT NULL DEFAULT ''0.00'''
);
PREPARE stmt_0442 FROM @ddl_0442;
EXECUTE stmt_0442;
DEALLOCATE PREPARE stmt_0442;
--> statement-breakpoint
SET @ddl_0442 = IF(
  EXISTS(
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'payrollItems'
      AND COLUMN_NAME = 'leaveDeduction'
  ),
  'SELECT 1',
  'ALTER TABLE `payrollItems` ADD COLUMN `leaveDeduction` decimal(15,2) NOT NULL DEFAULT ''0.00'''
);
PREPARE stmt_0442 FROM @ddl_0442;
EXECUTE stmt_0442;
DEALLOCATE PREPARE stmt_0442;
--> statement-breakpoint
SET @ddl_0442 = IF(
  EXISTS(
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'payrollItems'
      AND COLUMN_NAME = 'suspensionDeduction'
  ),
  'SELECT 1',
  'ALTER TABLE `payrollItems` ADD COLUMN `suspensionDeduction` decimal(15,2) NOT NULL DEFAULT ''0.00'''
);
PREPARE stmt_0442 FROM @ddl_0442;
EXECUTE stmt_0442;
DEALLOCATE PREPARE stmt_0442;
--> statement-breakpoint
SET @ddl_0442 = IF(
  EXISTS(
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'payrollItems'
      AND COLUMN_NAME = 'contractSalarySnapshot'
  ),
  'SELECT 1',
  'ALTER TABLE `payrollItems` ADD COLUMN `contractSalarySnapshot` decimal(15,2) NULL'
);
PREPARE stmt_0442 FROM @ddl_0442;
EXECUTE stmt_0442;
DEALLOCATE PREPARE stmt_0442;
--> statement-breakpoint
-- 5) employeePromotions: expand promotionStatus + cancelledBy/cancelledAt/cancelReason
SET @ddl_0442 = IF(
  EXISTS(
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'employeePromotions'
      AND COLUMN_NAME = 'promotionStatus'
      AND COLUMN_TYPE LIKE '%cancelled%'
      AND COLUMN_TYPE LIKE '%rejected%'
  ),
  'SELECT 1',
  'ALTER TABLE `employeePromotions` MODIFY COLUMN `promotionStatus` enum(''pending'',''approved'',''cancelled'',''rejected'') NOT NULL DEFAULT ''pending'''
);
PREPARE stmt_0442 FROM @ddl_0442;
EXECUTE stmt_0442;
DEALLOCATE PREPARE stmt_0442;
--> statement-breakpoint
SET @ddl_0442 = IF(
  EXISTS(
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'employeePromotions'
      AND COLUMN_NAME = 'cancelledBy'
  ),
  'SELECT 1',
  'ALTER TABLE `employeePromotions` ADD COLUMN `cancelledBy` int NULL'
);
PREPARE stmt_0442 FROM @ddl_0442;
EXECUTE stmt_0442;
DEALLOCATE PREPARE stmt_0442;
--> statement-breakpoint
SET @ddl_0442 = IF(
  EXISTS(
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'employeePromotions'
      AND COLUMN_NAME = 'cancelledAt'
  ),
  'SELECT 1',
  'ALTER TABLE `employeePromotions` ADD COLUMN `cancelledAt` timestamp NULL'
);
PREPARE stmt_0442 FROM @ddl_0442;
EXECUTE stmt_0442;
DEALLOCATE PREPARE stmt_0442;
--> statement-breakpoint
SET @ddl_0442 = IF(
  EXISTS(
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'employeePromotions'
      AND COLUMN_NAME = 'cancelReason'
  ),
  'SELECT 1',
  'ALTER TABLE `employeePromotions` ADD COLUMN `cancelReason` varchar(255) NULL'
);
PREPARE stmt_0442 FROM @ddl_0442;
EXECUTE stmt_0442;
DEALLOCATE PREPARE stmt_0442;
--> statement-breakpoint
SET @ddl_0442 = IF(
  EXISTS(
    SELECT 1 FROM information_schema.STATISTICS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'employeePromotions'
      AND INDEX_NAME = 'idx_promo_cancelled_by'
  ),
  'SELECT 1',
  'CREATE INDEX `idx_promo_cancelled_by` ON `employeePromotions` (`cancelledBy`)'
);
PREPARE stmt_0442 FROM @ddl_0442;
EXECUTE stmt_0442;
DEALLOCATE PREPARE stmt_0442;
--> statement-breakpoint
SET @ddl_0442 = IF(
  EXISTS(
    SELECT 1 FROM information_schema.REFERENTIAL_CONSTRAINTS
    WHERE CONSTRAINT_SCHEMA = DATABASE()
      AND TABLE_NAME = 'employeePromotions'
      AND CONSTRAINT_NAME = 'fk_emp_promo_cancelled_by'
  ),
  'SELECT 1',
  'ALTER TABLE `employeePromotions` ADD CONSTRAINT `fk_emp_promo_cancelled_by` FOREIGN KEY (`cancelledBy`) REFERENCES `users`(`id`) ON DELETE NO ACTION ON UPDATE NO ACTION'
);
PREPARE stmt_0442 FROM @ddl_0442;
EXECUTE stmt_0442;
DEALLOCATE PREPARE stmt_0442;
--> statement-breakpoint
-- 6) employeeTerminations: penaltyRecovery + commissionClawbackRecovery + rail/excess columns + updated CHECKs
SET @ddl_0442 = IF(
  EXISTS(
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'employeeTerminations'
      AND COLUMN_NAME = 'penaltyRecovery'
  ),
  'SELECT 1',
  'ALTER TABLE `employeeTerminations` ADD COLUMN `penaltyRecovery` decimal(15,2) NOT NULL DEFAULT ''0.00'''
);
PREPARE stmt_0442 FROM @ddl_0442;
EXECUTE stmt_0442;
DEALLOCATE PREPARE stmt_0442;
--> statement-breakpoint
SET @ddl_0442 = IF(
  EXISTS(
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'employeeTerminations'
      AND COLUMN_NAME = 'commissionClawbackRecovery'
  ),
  'SELECT 1',
  'ALTER TABLE `employeeTerminations` ADD COLUMN `commissionClawbackRecovery` decimal(15,2) NOT NULL DEFAULT ''0.00'''
);
PREPARE stmt_0442 FROM @ddl_0442;
EXECUTE stmt_0442;
DEALLOCATE PREPARE stmt_0442;
--> statement-breakpoint
SET @ddl_0442 = IF(
  EXISTS(
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'employeeTerminations'
      AND COLUMN_NAME = 'settlementCashBucket'
  ),
  'SELECT 1',
  'ALTER TABLE `employeeTerminations` ADD COLUMN `settlementCashBucket` varchar(20) NULL'
);
PREPARE stmt_0442 FROM @ddl_0442;
EXECUTE stmt_0442;
DEALLOCATE PREPARE stmt_0442;
--> statement-breakpoint
SET @ddl_0442 = IF(
  EXISTS(
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'employeeTerminations'
      AND COLUMN_NAME = 'settlementShiftId'
  ),
  'SELECT 1',
  'ALTER TABLE `employeeTerminations` ADD COLUMN `settlementShiftId` bigint NULL'
);
PREPARE stmt_0442 FROM @ddl_0442;
EXECUTE stmt_0442;
DEALLOCATE PREPARE stmt_0442;
--> statement-breakpoint
SET @ddl_0442 = IF(
  EXISTS(
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'employeeTerminations'
      AND COLUMN_NAME = 'excessDebtHandling'
  ),
  'SELECT 1',
  'ALTER TABLE `employeeTerminations` ADD COLUMN `excessDebtHandling` varchar(40) NULL'
);
PREPARE stmt_0442 FROM @ddl_0442;
EXECUTE stmt_0442;
DEALLOCATE PREPARE stmt_0442;
--> statement-breakpoint
SET @ddl_0442 = IF(
  EXISTS(
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'employeeTerminations'
      AND COLUMN_NAME = 'excessDebtWaivedAmount'
  ),
  'SELECT 1',
  'ALTER TABLE `employeeTerminations` ADD COLUMN `excessDebtWaivedAmount` decimal(15,2) NOT NULL DEFAULT ''0.00'''
);
PREPARE stmt_0442 FROM @ddl_0442;
EXECUTE stmt_0442;
DEALLOCATE PREPARE stmt_0442;
--> statement-breakpoint
SET @ddl_0442 = IF(
  EXISTS(
    SELECT 1 FROM information_schema.STATISTICS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'employeeTerminations'
      AND INDEX_NAME = 'idx_emp_term_shift'
  ),
  'SELECT 1',
  'CREATE INDEX `idx_emp_term_shift` ON `employeeTerminations` (`settlementShiftId`)'
);
PREPARE stmt_0442 FROM @ddl_0442;
EXECUTE stmt_0442;
DEALLOCATE PREPARE stmt_0442;
--> statement-breakpoint
SET @ddl_0442 = IF(
  EXISTS(
    SELECT 1 FROM information_schema.REFERENTIAL_CONSTRAINTS
    WHERE CONSTRAINT_SCHEMA = DATABASE()
      AND TABLE_NAME = 'employeeTerminations'
      AND CONSTRAINT_NAME = 'fk_emp_term_shift'
  ),
  'SELECT 1',
  'ALTER TABLE `employeeTerminations` ADD CONSTRAINT `fk_emp_term_shift` FOREIGN KEY (`settlementShiftId`) REFERENCES `shifts`(`id`) ON DELETE NO ACTION ON UPDATE NO ACTION'
);
PREPARE stmt_0442 FROM @ddl_0442;
EXECUTE stmt_0442;
DEALLOCATE PREPARE stmt_0442;
--> statement-breakpoint
SET @ddl_0442 = IF(
  EXISTS(
    SELECT 1 FROM information_schema.TABLE_CONSTRAINTS
    WHERE CONSTRAINT_SCHEMA = DATABASE()
      AND TABLE_NAME = 'employeeTerminations'
      AND CONSTRAINT_NAME = 'chk_term_gross_net_nonnegative'
  ),
  'ALTER TABLE `employeeTerminations` DROP CHECK `chk_term_gross_net_nonnegative`',
  'SELECT 1'
);
PREPARE stmt_0442 FROM @ddl_0442;
EXECUTE stmt_0442;
DEALLOCATE PREPARE stmt_0442;
--> statement-breakpoint
SET @ddl_0442 = IF(
  EXISTS(
    SELECT 1 FROM information_schema.TABLE_CONSTRAINTS
    WHERE CONSTRAINT_SCHEMA = DATABASE()
      AND TABLE_NAME = 'employeeTerminations'
      AND CONSTRAINT_NAME = 'chk_term_gross_net_nonnegative'
  ),
  'SELECT 1',
  'ALTER TABLE `employeeTerminations` ADD CONSTRAINT `chk_term_gross_net_nonnegative` CHECK ((`earnedGrossWages` >= 0 AND `wageReductions` >= 0 AND `advanceRecovery` >= 0 AND `penaltyRecovery` >= 0 AND `commissionClawbackRecovery` >= 0 AND `incomeTax` >= 0 AND `employeeSocialSecurity` >= 0 AND `employerSocialSecurity` >= 0))'
);
PREPARE stmt_0442 FROM @ddl_0442;
EXECUTE stmt_0442;
DEALLOCATE PREPARE stmt_0442;
--> statement-breakpoint
SET @ddl_0442 = IF(
  EXISTS(
    SELECT 1 FROM information_schema.TABLE_CONSTRAINTS
    WHERE CONSTRAINT_SCHEMA = DATABASE()
      AND TABLE_NAME = 'employeeTerminations'
      AND CONSTRAINT_NAME = 'chk_term_earned_net_nonnegative'
  ),
  'ALTER TABLE `employeeTerminations` DROP CHECK `chk_term_earned_net_nonnegative`',
  'SELECT 1'
);
PREPARE stmt_0442 FROM @ddl_0442;
EXECUTE stmt_0442;
DEALLOCATE PREPARE stmt_0442;
--> statement-breakpoint
SET @ddl_0442 = IF(
  EXISTS(
    SELECT 1 FROM information_schema.TABLE_CONSTRAINTS
    WHERE CONSTRAINT_SCHEMA = DATABASE()
      AND TABLE_NAME = 'employeeTerminations'
      AND CONSTRAINT_NAME = 'chk_term_earned_net_nonnegative'
  ),
  'SELECT 1',
  'ALTER TABLE `employeeTerminations` ADD CONSTRAINT `chk_term_earned_net_nonnegative` CHECK ((`earnedGrossWages` >= `wageReductions` + `incomeTax` + `employeeSocialSecurity`))'
);
PREPARE stmt_0442 FROM @ddl_0442;
EXECUTE stmt_0442;
DEALLOCATE PREPARE stmt_0442;
--> statement-breakpoint
SET @ddl_0442 = IF(
  EXISTS(
    SELECT 1 FROM information_schema.TABLE_CONSTRAINTS
    WHERE CONSTRAINT_SCHEMA = DATABASE()
      AND TABLE_NAME = 'employeeTerminations'
      AND CONSTRAINT_NAME = 'chk_term_payout_derived'
  ),
  'ALTER TABLE `employeeTerminations` DROP CHECK `chk_term_payout_derived`',
  'SELECT 1'
);
PREPARE stmt_0442 FROM @ddl_0442;
EXECUTE stmt_0442;
DEALLOCATE PREPARE stmt_0442;
--> statement-breakpoint
SET @ddl_0442 = IF(
  EXISTS(
    SELECT 1 FROM information_schema.TABLE_CONSTRAINTS
    WHERE CONSTRAINT_SCHEMA = DATABASE()
      AND TABLE_NAME = 'employeeTerminations'
      AND CONSTRAINT_NAME = 'chk_term_payout_derived'
  ),
  'SELECT 1',
  'ALTER TABLE `employeeTerminations` ADD CONSTRAINT `chk_term_payout_derived` CHECK ((`settlement` >= 0 AND `settlement` = `earnedGrossWages` - `wageReductions` - `advanceRecovery` - `penaltyRecovery` - `commissionClawbackRecovery` - `incomeTax` - `employeeSocialSecurity` + `leaveCompensation` + `noticeCompensation` + `eosBenefit` + `otherSettlement`))'
);
PREPARE stmt_0442 FROM @ddl_0442;
EXECUTE stmt_0442;
DEALLOCATE PREPARE stmt_0442;
--> statement-breakpoint
-- 7) employeePenalties: suspensionFrom + suspensionTo + waivedAmount + waivedById + waivedAt + waiverReason
SET @ddl_0442 = IF(
  EXISTS(
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'employeePenalties'
      AND COLUMN_NAME = 'suspensionFrom'
  ),
  'SELECT 1',
  'ALTER TABLE `employeePenalties` ADD COLUMN `suspensionFrom` date NULL'
);
PREPARE stmt_0442 FROM @ddl_0442;
EXECUTE stmt_0442;
DEALLOCATE PREPARE stmt_0442;
--> statement-breakpoint
SET @ddl_0442 = IF(
  EXISTS(
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'employeePenalties'
      AND COLUMN_NAME = 'suspensionTo'
  ),
  'SELECT 1',
  'ALTER TABLE `employeePenalties` ADD COLUMN `suspensionTo` date NULL'
);
PREPARE stmt_0442 FROM @ddl_0442;
EXECUTE stmt_0442;
DEALLOCATE PREPARE stmt_0442;
--> statement-breakpoint
SET @ddl_0442 = IF(
  EXISTS(
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'employeePenalties'
      AND COLUMN_NAME = 'waivedAmount'
  ),
  'SELECT 1',
  'ALTER TABLE `employeePenalties` ADD COLUMN `waivedAmount` decimal(15,2) NOT NULL DEFAULT ''0.00'''
);
PREPARE stmt_0442 FROM @ddl_0442;
EXECUTE stmt_0442;
DEALLOCATE PREPARE stmt_0442;
--> statement-breakpoint
SET @ddl_0442 = IF(
  EXISTS(
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'employeePenalties'
      AND COLUMN_NAME = 'waivedById'
  ),
  'SELECT 1',
  'ALTER TABLE `employeePenalties` ADD COLUMN `waivedById` int NULL'
);
PREPARE stmt_0442 FROM @ddl_0442;
EXECUTE stmt_0442;
DEALLOCATE PREPARE stmt_0442;
--> statement-breakpoint
SET @ddl_0442 = IF(
  EXISTS(
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'employeePenalties'
      AND COLUMN_NAME = 'waivedAt'
  ),
  'SELECT 1',
  'ALTER TABLE `employeePenalties` ADD COLUMN `waivedAt` timestamp NULL'
);
PREPARE stmt_0442 FROM @ddl_0442;
EXECUTE stmt_0442;
DEALLOCATE PREPARE stmt_0442;
--> statement-breakpoint
SET @ddl_0442 = IF(
  EXISTS(
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'employeePenalties'
      AND COLUMN_NAME = 'waiverReason'
  ),
  'SELECT 1',
  'ALTER TABLE `employeePenalties` ADD COLUMN `waiverReason` varchar(255) NULL'
);
PREPARE stmt_0442 FROM @ddl_0442;
EXECUTE stmt_0442;
DEALLOCATE PREPARE stmt_0442;
--> statement-breakpoint
SET @ddl_0442 = IF(
  EXISTS(
    SELECT 1 FROM information_schema.STATISTICS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'employeePenalties'
      AND INDEX_NAME = 'idx_emp_penalty_waived_by'
  ),
  'SELECT 1',
  'CREATE INDEX `idx_emp_penalty_waived_by` ON `employeePenalties` (`waivedById`)'
);
PREPARE stmt_0442 FROM @ddl_0442;
EXECUTE stmt_0442;
DEALLOCATE PREPARE stmt_0442;
--> statement-breakpoint
SET @ddl_0442 = IF(
  EXISTS(
    SELECT 1 FROM information_schema.REFERENTIAL_CONSTRAINTS
    WHERE CONSTRAINT_SCHEMA = DATABASE()
      AND TABLE_NAME = 'employeePenalties'
      AND CONSTRAINT_NAME = 'fk_emp_penalty_waived_by'
  ),
  'SELECT 1',
  'ALTER TABLE `employeePenalties` ADD CONSTRAINT `fk_emp_penalty_waived_by` FOREIGN KEY (`waivedById`) REFERENCES `users`(`id`) ON DELETE NO ACTION ON UPDATE NO ACTION'
);
PREPARE stmt_0442 FROM @ddl_0442;
EXECUTE stmt_0442;
DEALLOCATE PREPARE stmt_0442;
--> statement-breakpoint
-- 8) payrollPenaltyAllocations: nullable runId/itemId + terminationId + paypenaltyDirection + reversalOfId + constraints
SET @ddl_0442 = IF(
  EXISTS(
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'payrollPenaltyAllocations'
      AND COLUMN_NAME = 'runId'
      AND IS_NULLABLE = 'NO'
  ),
  'ALTER TABLE `payrollPenaltyAllocations` MODIFY COLUMN `runId` bigint NULL',
  'SELECT 1'
);
PREPARE stmt_0442 FROM @ddl_0442;
EXECUTE stmt_0442;
DEALLOCATE PREPARE stmt_0442;
--> statement-breakpoint
SET @ddl_0442 = IF(
  EXISTS(
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'payrollPenaltyAllocations'
      AND COLUMN_NAME = 'itemId'
      AND IS_NULLABLE = 'NO'
  ),
  'ALTER TABLE `payrollPenaltyAllocations` MODIFY COLUMN `itemId` bigint NULL',
  'SELECT 1'
);
PREPARE stmt_0442 FROM @ddl_0442;
EXECUTE stmt_0442;
DEALLOCATE PREPARE stmt_0442;
--> statement-breakpoint
SET @ddl_0442 = IF(
  EXISTS(
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'payrollPenaltyAllocations'
      AND COLUMN_NAME = 'terminationId'
  ),
  'SELECT 1',
  'ALTER TABLE `payrollPenaltyAllocations` ADD COLUMN `terminationId` bigint NULL'
);
PREPARE stmt_0442 FROM @ddl_0442;
EXECUTE stmt_0442;
DEALLOCATE PREPARE stmt_0442;
--> statement-breakpoint
SET @ddl_0442 = IF(
  EXISTS(
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'payrollPenaltyAllocations'
      AND COLUMN_NAME = 'paypenaltyDirection'
  ),
  'SELECT 1',
  'ALTER TABLE `payrollPenaltyAllocations` ADD COLUMN `paypenaltyDirection` enum(''APPLY'',''REVERSE'') NOT NULL DEFAULT ''APPLY'''
);
PREPARE stmt_0442 FROM @ddl_0442;
EXECUTE stmt_0442;
DEALLOCATE PREPARE stmt_0442;
--> statement-breakpoint
SET @ddl_0442 = IF(
  EXISTS(
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'payrollPenaltyAllocations'
      AND COLUMN_NAME = 'reversalOfId'
  ),
  'SELECT 1',
  'ALTER TABLE `payrollPenaltyAllocations` ADD COLUMN `reversalOfId` bigint NULL'
);
PREPARE stmt_0442 FROM @ddl_0442;
EXECUTE stmt_0442;
DEALLOCATE PREPARE stmt_0442;
--> statement-breakpoint
SET @ddl_0442 = IF(
  EXISTS(
    SELECT 1 FROM information_schema.STATISTICS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'payrollPenaltyAllocations'
      AND INDEX_NAME = 'uq_paypenalty_penalty_term'
  ),
  'SELECT 1',
  'CREATE UNIQUE INDEX `uq_paypenalty_penalty_term` ON `payrollPenaltyAllocations` (`penaltyId`, `terminationId`, `paypenaltyDirection`)'
);
PREPARE stmt_0442 FROM @ddl_0442;
EXECUTE stmt_0442;
DEALLOCATE PREPARE stmt_0442;
--> statement-breakpoint
SET @ddl_0442 = IF(
  EXISTS(
    SELECT 1 FROM information_schema.STATISTICS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'payrollPenaltyAllocations'
      AND INDEX_NAME = 'uq_paypenalty_reversal'
  ),
  'SELECT 1',
  'CREATE UNIQUE INDEX `uq_paypenalty_reversal` ON `payrollPenaltyAllocations` (`reversalOfId`)'
);
PREPARE stmt_0442 FROM @ddl_0442;
EXECUTE stmt_0442;
DEALLOCATE PREPARE stmt_0442;
--> statement-breakpoint
SET @ddl_0442 = IF(
  EXISTS(
    SELECT 1 FROM information_schema.STATISTICS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'payrollPenaltyAllocations'
      AND INDEX_NAME = 'idx_paypenalty_termination'
  ),
  'SELECT 1',
  'CREATE INDEX `idx_paypenalty_termination` ON `payrollPenaltyAllocations` (`terminationId`)'
);
PREPARE stmt_0442 FROM @ddl_0442;
EXECUTE stmt_0442;
DEALLOCATE PREPARE stmt_0442;
--> statement-breakpoint
SET @ddl_0442 = IF(
  EXISTS(
    SELECT 1 FROM information_schema.REFERENTIAL_CONSTRAINTS
    WHERE CONSTRAINT_SCHEMA = DATABASE()
      AND TABLE_NAME = 'payrollPenaltyAllocations'
      AND CONSTRAINT_NAME = 'fk_paypenalty_termination'
  ),
  'SELECT 1',
  'ALTER TABLE `payrollPenaltyAllocations` ADD CONSTRAINT `fk_paypenalty_termination` FOREIGN KEY (`terminationId`) REFERENCES `employeeTerminations`(`id`) ON DELETE NO ACTION ON UPDATE NO ACTION'
);
PREPARE stmt_0442 FROM @ddl_0442;
EXECUTE stmt_0442;
DEALLOCATE PREPARE stmt_0442;
--> statement-breakpoint
SET @ddl_0442 = IF(
  EXISTS(
    SELECT 1 FROM information_schema.REFERENTIAL_CONSTRAINTS
    WHERE CONSTRAINT_SCHEMA = DATABASE()
      AND TABLE_NAME = 'payrollPenaltyAllocations'
      AND CONSTRAINT_NAME = 'fk_paypenalty_reversal'
  ),
  'SELECT 1',
  'ALTER TABLE `payrollPenaltyAllocations` ADD CONSTRAINT `fk_paypenalty_reversal` FOREIGN KEY (`reversalOfId`) REFERENCES `payrollPenaltyAllocations`(`id`) ON DELETE NO ACTION ON UPDATE NO ACTION'
);
PREPARE stmt_0442 FROM @ddl_0442;
EXECUTE stmt_0442;
DEALLOCATE PREPARE stmt_0442;
--> statement-breakpoint
SET @ddl_0442 = IF(
  EXISTS(
    SELECT 1 FROM information_schema.TABLE_CONSTRAINTS
    WHERE CONSTRAINT_SCHEMA = DATABASE()
      AND TABLE_NAME = 'payrollPenaltyAllocations'
      AND CONSTRAINT_NAME = 'chk_paypenalty_owner_shape'
  ),
  'ALTER TABLE `payrollPenaltyAllocations` DROP CHECK `chk_paypenalty_owner_shape`',
  'SELECT 1'
);
PREPARE stmt_0442 FROM @ddl_0442;
EXECUTE stmt_0442;
DEALLOCATE PREPARE stmt_0442;
--> statement-breakpoint
SET @ddl_0442 = IF(
  EXISTS(
    SELECT 1 FROM information_schema.TABLE_CONSTRAINTS
    WHERE CONSTRAINT_SCHEMA = DATABASE()
      AND TABLE_NAME = 'payrollPenaltyAllocations'
      AND CONSTRAINT_NAME = 'chk_paypenalty_owner_shape'
  ),
  'SELECT 1',
  'ALTER TABLE `payrollPenaltyAllocations` ADD CONSTRAINT `chk_paypenalty_owner_shape` CHECK (((`runId` IS NOT NULL AND `itemId` IS NOT NULL AND `terminationId` IS NULL) OR (`runId` IS NULL AND `itemId` IS NULL AND `terminationId` IS NOT NULL)))'
);
PREPARE stmt_0442 FROM @ddl_0442;
EXECUTE stmt_0442;
DEALLOCATE PREPARE stmt_0442;
--> statement-breakpoint
SET @ddl_0442 = IF(
  EXISTS(
    SELECT 1 FROM information_schema.TABLE_CONSTRAINTS
    WHERE CONSTRAINT_SCHEMA = DATABASE()
      AND TABLE_NAME = 'payrollPenaltyAllocations'
      AND CONSTRAINT_NAME = 'chk_paypenalty_reversal_shape'
  ),
  'ALTER TABLE `payrollPenaltyAllocations` DROP CHECK `chk_paypenalty_reversal_shape`',
  'SELECT 1'
);
PREPARE stmt_0442 FROM @ddl_0442;
EXECUTE stmt_0442;
DEALLOCATE PREPARE stmt_0442;
--> statement-breakpoint
SET @ddl_0442 = IF(
  EXISTS(
    SELECT 1 FROM information_schema.TABLE_CONSTRAINTS
    WHERE CONSTRAINT_SCHEMA = DATABASE()
      AND TABLE_NAME = 'payrollPenaltyAllocations'
      AND CONSTRAINT_NAME = 'chk_paypenalty_reversal_shape'
  ),
  'SELECT 1',
  'ALTER TABLE `payrollPenaltyAllocations` ADD CONSTRAINT `chk_paypenalty_reversal_shape` CHECK (((`paypenaltyDirection` = ''APPLY'' AND `reversalOfId` IS NULL) OR (`paypenaltyDirection` = ''REVERSE'' AND `reversalOfId` IS NOT NULL)))'
);
PREPARE stmt_0442 FROM @ddl_0442;
EXECUTE stmt_0442;
DEALLOCATE PREPARE stmt_0442;
--> statement-breakpoint
-- 9) employeeSpotBonuses: rail + return columns & FKs
SET @ddl_0442 = IF(
  EXISTS(
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'employeeSpotBonuses'
      AND COLUMN_NAME = 'paymentMethod'
  ),
  'SELECT 1',
  'ALTER TABLE `employeeSpotBonuses` ADD COLUMN `paymentMethod` varchar(20) NULL'
);
PREPARE stmt_0442 FROM @ddl_0442;
EXECUTE stmt_0442;
DEALLOCATE PREPARE stmt_0442;
--> statement-breakpoint
SET @ddl_0442 = IF(
  EXISTS(
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'employeeSpotBonuses'
      AND COLUMN_NAME = 'cashBucket'
  ),
  'SELECT 1',
  'ALTER TABLE `employeeSpotBonuses` ADD COLUMN `cashBucket` varchar(20) NULL'
);
PREPARE stmt_0442 FROM @ddl_0442;
EXECUTE stmt_0442;
DEALLOCATE PREPARE stmt_0442;
--> statement-breakpoint
SET @ddl_0442 = IF(
  EXISTS(
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'employeeSpotBonuses'
      AND COLUMN_NAME = 'shiftId'
  ),
  'SELECT 1',
  'ALTER TABLE `employeeSpotBonuses` ADD COLUMN `shiftId` bigint NULL'
);
PREPARE stmt_0442 FROM @ddl_0442;
EXECUTE stmt_0442;
DEALLOCATE PREPARE stmt_0442;
--> statement-breakpoint
SET @ddl_0442 = IF(
  EXISTS(
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'employeeSpotBonuses'
      AND COLUMN_NAME = 'referenceNumber'
  ),
  'SELECT 1',
  'ALTER TABLE `employeeSpotBonuses` ADD COLUMN `referenceNumber` varchar(100) NULL'
);
PREPARE stmt_0442 FROM @ddl_0442;
EXECUTE stmt_0442;
DEALLOCATE PREPARE stmt_0442;
--> statement-breakpoint
SET @ddl_0442 = IF(
  EXISTS(
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'employeeSpotBonuses'
      AND COLUMN_NAME = 'cardLastFour'
  ),
  'SELECT 1',
  'ALTER TABLE `employeeSpotBonuses` ADD COLUMN `cardLastFour` varchar(4) NULL'
);
PREPARE stmt_0442 FROM @ddl_0442;
EXECUTE stmt_0442;
DEALLOCATE PREPARE stmt_0442;
--> statement-breakpoint
SET @ddl_0442 = IF(
  EXISTS(
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'employeeSpotBonuses'
      AND COLUMN_NAME = 'returnReceiptId'
  ),
  'SELECT 1',
  'ALTER TABLE `employeeSpotBonuses` ADD COLUMN `returnReceiptId` bigint NULL'
);
PREPARE stmt_0442 FROM @ddl_0442;
EXECUTE stmt_0442;
DEALLOCATE PREPARE stmt_0442;
--> statement-breakpoint
SET @ddl_0442 = IF(
  EXISTS(
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'employeeSpotBonuses'
      AND COLUMN_NAME = 'returnedAt'
  ),
  'SELECT 1',
  'ALTER TABLE `employeeSpotBonuses` ADD COLUMN `returnedAt` timestamp NULL'
);
PREPARE stmt_0442 FROM @ddl_0442;
EXECUTE stmt_0442;
DEALLOCATE PREPARE stmt_0442;
--> statement-breakpoint
SET @ddl_0442 = IF(
  EXISTS(
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'employeeSpotBonuses'
      AND COLUMN_NAME = 'returnedById'
  ),
  'SELECT 1',
  'ALTER TABLE `employeeSpotBonuses` ADD COLUMN `returnedById` int NULL'
);
PREPARE stmt_0442 FROM @ddl_0442;
EXECUTE stmt_0442;
DEALLOCATE PREPARE stmt_0442;
--> statement-breakpoint
SET @ddl_0442 = IF(
  EXISTS(
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'employeeSpotBonuses'
      AND COLUMN_NAME = 'returnReason'
  ),
  'SELECT 1',
  'ALTER TABLE `employeeSpotBonuses` ADD COLUMN `returnReason` varchar(255) NULL'
);
PREPARE stmt_0442 FROM @ddl_0442;
EXECUTE stmt_0442;
DEALLOCATE PREPARE stmt_0442;
--> statement-breakpoint
SET @ddl_0442 = IF(
  EXISTS(
    SELECT 1 FROM information_schema.STATISTICS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'employeeSpotBonuses'
      AND INDEX_NAME = 'idx_spot_bonus_shift'
  ),
  'SELECT 1',
  'CREATE INDEX `idx_spot_bonus_shift` ON `employeeSpotBonuses` (`shiftId`)'
);
PREPARE stmt_0442 FROM @ddl_0442;
EXECUTE stmt_0442;
DEALLOCATE PREPARE stmt_0442;
--> statement-breakpoint
SET @ddl_0442 = IF(
  EXISTS(
    SELECT 1 FROM information_schema.STATISTICS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'employeeSpotBonuses'
      AND INDEX_NAME = 'idx_spot_bonus_return_receipt'
  ),
  'SELECT 1',
  'CREATE INDEX `idx_spot_bonus_return_receipt` ON `employeeSpotBonuses` (`returnReceiptId`)'
);
PREPARE stmt_0442 FROM @ddl_0442;
EXECUTE stmt_0442;
DEALLOCATE PREPARE stmt_0442;
--> statement-breakpoint
SET @ddl_0442 = IF(
  EXISTS(
    SELECT 1 FROM information_schema.STATISTICS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'employeeSpotBonuses'
      AND INDEX_NAME = 'idx_spot_bonus_returned_by'
  ),
  'SELECT 1',
  'CREATE INDEX `idx_spot_bonus_returned_by` ON `employeeSpotBonuses` (`returnedById`)'
);
PREPARE stmt_0442 FROM @ddl_0442;
EXECUTE stmt_0442;
DEALLOCATE PREPARE stmt_0442;
--> statement-breakpoint
SET @ddl_0442 = IF(
  EXISTS(
    SELECT 1 FROM information_schema.REFERENTIAL_CONSTRAINTS
    WHERE CONSTRAINT_SCHEMA = DATABASE()
      AND TABLE_NAME = 'employeeSpotBonuses'
      AND CONSTRAINT_NAME = 'fk_spot_bonus_shift'
  ),
  'SELECT 1',
  'ALTER TABLE `employeeSpotBonuses` ADD CONSTRAINT `fk_spot_bonus_shift` FOREIGN KEY (`shiftId`) REFERENCES `shifts`(`id`) ON DELETE NO ACTION ON UPDATE NO ACTION'
);
PREPARE stmt_0442 FROM @ddl_0442;
EXECUTE stmt_0442;
DEALLOCATE PREPARE stmt_0442;
--> statement-breakpoint
SET @ddl_0442 = IF(
  EXISTS(
    SELECT 1 FROM information_schema.REFERENTIAL_CONSTRAINTS
    WHERE CONSTRAINT_SCHEMA = DATABASE()
      AND TABLE_NAME = 'employeeSpotBonuses'
      AND CONSTRAINT_NAME = 'fk_spot_bonus_return_receipt'
  ),
  'SELECT 1',
  'ALTER TABLE `employeeSpotBonuses` ADD CONSTRAINT `fk_spot_bonus_return_receipt` FOREIGN KEY (`returnReceiptId`) REFERENCES `receipts`(`id`) ON DELETE NO ACTION ON UPDATE NO ACTION'
);
PREPARE stmt_0442 FROM @ddl_0442;
EXECUTE stmt_0442;
DEALLOCATE PREPARE stmt_0442;
--> statement-breakpoint
SET @ddl_0442 = IF(
  EXISTS(
    SELECT 1 FROM information_schema.REFERENTIAL_CONSTRAINTS
    WHERE CONSTRAINT_SCHEMA = DATABASE()
      AND TABLE_NAME = 'employeeSpotBonuses'
      AND CONSTRAINT_NAME = 'fk_spot_bonus_returned_by'
  ),
  'SELECT 1',
  'ALTER TABLE `employeeSpotBonuses` ADD CONSTRAINT `fk_spot_bonus_returned_by` FOREIGN KEY (`returnedById`) REFERENCES `users`(`id`) ON DELETE NO ACTION ON UPDATE NO ACTION'
);
PREPARE stmt_0442 FROM @ddl_0442;
EXECUTE stmt_0442;
DEALLOCATE PREPARE stmt_0442;
--> statement-breakpoint
-- 10) employeeLoanRequests: rail columns & FK
SET @ddl_0442 = IF(
  EXISTS(
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'employeeLoanRequests'
      AND COLUMN_NAME = 'paymentMethod'
  ),
  'SELECT 1',
  'ALTER TABLE `employeeLoanRequests` ADD COLUMN `paymentMethod` varchar(20) NULL'
);
PREPARE stmt_0442 FROM @ddl_0442;
EXECUTE stmt_0442;
DEALLOCATE PREPARE stmt_0442;
--> statement-breakpoint
SET @ddl_0442 = IF(
  EXISTS(
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'employeeLoanRequests'
      AND COLUMN_NAME = 'cashBucket'
  ),
  'SELECT 1',
  'ALTER TABLE `employeeLoanRequests` ADD COLUMN `cashBucket` varchar(20) NULL'
);
PREPARE stmt_0442 FROM @ddl_0442;
EXECUTE stmt_0442;
DEALLOCATE PREPARE stmt_0442;
--> statement-breakpoint
SET @ddl_0442 = IF(
  EXISTS(
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'employeeLoanRequests'
      AND COLUMN_NAME = 'shiftId'
  ),
  'SELECT 1',
  'ALTER TABLE `employeeLoanRequests` ADD COLUMN `shiftId` bigint NULL'
);
PREPARE stmt_0442 FROM @ddl_0442;
EXECUTE stmt_0442;
DEALLOCATE PREPARE stmt_0442;
--> statement-breakpoint
SET @ddl_0442 = IF(
  EXISTS(
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'employeeLoanRequests'
      AND COLUMN_NAME = 'referenceNumber'
  ),
  'SELECT 1',
  'ALTER TABLE `employeeLoanRequests` ADD COLUMN `referenceNumber` varchar(100) NULL'
);
PREPARE stmt_0442 FROM @ddl_0442;
EXECUTE stmt_0442;
DEALLOCATE PREPARE stmt_0442;
--> statement-breakpoint
SET @ddl_0442 = IF(
  EXISTS(
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'employeeLoanRequests'
      AND COLUMN_NAME = 'cardLastFour'
  ),
  'SELECT 1',
  'ALTER TABLE `employeeLoanRequests` ADD COLUMN `cardLastFour` varchar(4) NULL'
);
PREPARE stmt_0442 FROM @ddl_0442;
EXECUTE stmt_0442;
DEALLOCATE PREPARE stmt_0442;
--> statement-breakpoint
SET @ddl_0442 = IF(
  EXISTS(
    SELECT 1 FROM information_schema.STATISTICS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'employeeLoanRequests'
      AND INDEX_NAME = 'idx_emp_loan_req_shift'
  ),
  'SELECT 1',
  'CREATE INDEX `idx_emp_loan_req_shift` ON `employeeLoanRequests` (`shiftId`)'
);
PREPARE stmt_0442 FROM @ddl_0442;
EXECUTE stmt_0442;
DEALLOCATE PREPARE stmt_0442;
--> statement-breakpoint
SET @ddl_0442 = IF(
  EXISTS(
    SELECT 1 FROM information_schema.REFERENTIAL_CONSTRAINTS
    WHERE CONSTRAINT_SCHEMA = DATABASE()
      AND TABLE_NAME = 'employeeLoanRequests'
      AND CONSTRAINT_NAME = 'fk_emp_loan_req_shift'
  ),
  'SELECT 1',
  'ALTER TABLE `employeeLoanRequests` ADD CONSTRAINT `fk_emp_loan_req_shift` FOREIGN KEY (`shiftId`) REFERENCES `shifts`(`id`) ON DELETE NO ACTION ON UPDATE NO ACTION'
);
PREPARE stmt_0442 FROM @ddl_0442;
EXECUTE stmt_0442;
DEALLOCATE PREPARE stmt_0442;
--> statement-breakpoint
-- 11) employeeAdvances: installmentsCount + deferredForPeriod + cancelledAt + sourceEntryId + originAdvanceId + expand advanceSourceType
SET @ddl_0442 = IF(
  EXISTS(
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'employeeAdvances'
      AND COLUMN_NAME = 'installmentsCount'
  ),
  'SELECT 1',
  'ALTER TABLE `employeeAdvances` ADD COLUMN `installmentsCount` int NOT NULL DEFAULT 1'
);
PREPARE stmt_0442 FROM @ddl_0442;
EXECUTE stmt_0442;
DEALLOCATE PREPARE stmt_0442;
--> statement-breakpoint
SET @ddl_0442 = IF(
  EXISTS(
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'employeeAdvances'
      AND COLUMN_NAME = 'deferredForPeriod'
  ),
  'SELECT 1',
  'ALTER TABLE `employeeAdvances` ADD COLUMN `deferredForPeriod` varchar(7) NULL'
);
PREPARE stmt_0442 FROM @ddl_0442;
EXECUTE stmt_0442;
DEALLOCATE PREPARE stmt_0442;
--> statement-breakpoint
SET @ddl_0442 = IF(
  EXISTS(
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'employeeAdvances'
      AND COLUMN_NAME = 'cancelledAt'
  ),
  'SELECT 1',
  'ALTER TABLE `employeeAdvances` ADD COLUMN `cancelledAt` timestamp NULL'
);
PREPARE stmt_0442 FROM @ddl_0442;
EXECUTE stmt_0442;
DEALLOCATE PREPARE stmt_0442;
--> statement-breakpoint
SET @ddl_0442 = IF(
  EXISTS(
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'employeeAdvances'
      AND COLUMN_NAME = 'sourceEntryId'
  ),
  'SELECT 1',
  'ALTER TABLE `employeeAdvances` ADD COLUMN `sourceEntryId` bigint NULL'
);
PREPARE stmt_0442 FROM @ddl_0442;
EXECUTE stmt_0442;
DEALLOCATE PREPARE stmt_0442;
--> statement-breakpoint
SET @ddl_0442 = IF(
  EXISTS(
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'employeeAdvances'
      AND COLUMN_NAME = 'originAdvanceId'
  ),
  'SELECT 1',
  'ALTER TABLE `employeeAdvances` ADD COLUMN `originAdvanceId` bigint NULL'
);
PREPARE stmt_0442 FROM @ddl_0442;
EXECUTE stmt_0442;
DEALLOCATE PREPARE stmt_0442;
--> statement-breakpoint
SET @ddl_0442 = IF(
  EXISTS(
    SELECT 1 FROM information_schema.STATISTICS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'employeeAdvances'
      AND INDEX_NAME = 'idx_emp_adv_origin_adv'
  ),
  'SELECT 1',
  'CREATE INDEX `idx_emp_adv_origin_adv` ON `employeeAdvances` (`originAdvanceId`)'
);
PREPARE stmt_0442 FROM @ddl_0442;
EXECUTE stmt_0442;
DEALLOCATE PREPARE stmt_0442;
--> statement-breakpoint
SET @ddl_0442 = IF(
  EXISTS(
    SELECT 1 FROM information_schema.REFERENTIAL_CONSTRAINTS
    WHERE CONSTRAINT_SCHEMA = DATABASE()
      AND TABLE_NAME = 'employeeAdvances'
      AND CONSTRAINT_NAME = 'fk_emp_adv_origin_adv'
  ),
  'SELECT 1',
  'ALTER TABLE `employeeAdvances` ADD CONSTRAINT `fk_emp_adv_origin_adv` FOREIGN KEY (`originAdvanceId`) REFERENCES `employeeAdvances`(`id`) ON DELETE NO ACTION ON UPDATE NO ACTION'
);
PREPARE stmt_0442 FROM @ddl_0442;
EXECUTE stmt_0442;
DEALLOCATE PREPARE stmt_0442;
--> statement-breakpoint
SET @ddl_0442 = IF(
  EXISTS(
    SELECT 1 FROM information_schema.TABLE_CONSTRAINTS
    WHERE CONSTRAINT_SCHEMA = DATABASE()
      AND TABLE_NAME = 'employeeAdvances'
      AND CONSTRAINT_NAME = 'chk_employee_advance_source_period'
  ),
  'ALTER TABLE `employeeAdvances` DROP CHECK `chk_employee_advance_source_period`',
  'SELECT 1'
);
PREPARE stmt_0442 FROM @ddl_0442;
EXECUTE stmt_0442;
DEALLOCATE PREPARE stmt_0442;
--> statement-breakpoint
SET @ddl_0442 = IF(
  EXISTS(
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'employeeAdvances'
      AND COLUMN_NAME = 'advanceSourceType'
      AND COLUMN_TYPE LIKE '%INSTALLMENT_LOAN%'
  ),
  'SELECT 1',
  'ALTER TABLE `employeeAdvances` MODIFY COLUMN `advanceSourceType` enum(''SALARY_ADVANCE'',''INSTALLMENT_LOAN'',''OTHER_DEDUCTION'',''LEGACY_UNCLASSIFIED'') NOT NULL DEFAULT ''LEGACY_UNCLASSIFIED'''
);
PREPARE stmt_0442 FROM @ddl_0442;
EXECUTE stmt_0442;
DEALLOCATE PREPARE stmt_0442;
--> statement-breakpoint
SET @ddl_0442 = IF(
  EXISTS(
    SELECT 1 FROM information_schema.TABLE_CONSTRAINTS
    WHERE CONSTRAINT_SCHEMA = DATABASE()
      AND TABLE_NAME = 'employeeAdvances'
      AND CONSTRAINT_NAME = 'chk_employee_advance_source_period'
  ),
  'SELECT 1',
  'ALTER TABLE `employeeAdvances` ADD CONSTRAINT `chk_employee_advance_source_period` CHECK (((`advanceSourceType` = ''SALARY_ADVANCE'' AND `payrollPeriod` IS NOT NULL) OR (`advanceSourceType` IN (''INSTALLMENT_LOAN'',''OTHER_DEDUCTION'',''LEGACY_UNCLASSIFIED'') AND `payrollPeriod` IS NULL)))'
);
PREPARE stmt_0442 FROM @ddl_0442;
EXECUTE stmt_0442;
DEALLOCATE PREPARE stmt_0442;
--> statement-breakpoint
-- 12) employeeAdvanceRepaymentRequests: targetAdvanceId + fk_advrep_req_target_adv + expand chk_advrep_req_evidence for TREASURY
SET @ddl_0442 = IF(
  EXISTS(
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'employeeAdvanceRepaymentRequests'
      AND COLUMN_NAME = 'targetAdvanceId'
  ),
  'SELECT 1',
  'ALTER TABLE `employeeAdvanceRepaymentRequests` ADD COLUMN `targetAdvanceId` bigint NULL'
);
PREPARE stmt_0442 FROM @ddl_0442;
EXECUTE stmt_0442;
DEALLOCATE PREPARE stmt_0442;
--> statement-breakpoint
SET @ddl_0442 = IF(
  EXISTS(
    SELECT 1 FROM information_schema.STATISTICS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'employeeAdvanceRepaymentRequests'
      AND INDEX_NAME = 'idx_advrep_req_target_adv'
  ),
  'SELECT 1',
  'CREATE INDEX `idx_advrep_req_target_adv` ON `employeeAdvanceRepaymentRequests` (`targetAdvanceId`)'
);
PREPARE stmt_0442 FROM @ddl_0442;
EXECUTE stmt_0442;
DEALLOCATE PREPARE stmt_0442;
--> statement-breakpoint
SET @ddl_0442 = IF(
  EXISTS(
    SELECT 1 FROM information_schema.REFERENTIAL_CONSTRAINTS
    WHERE CONSTRAINT_SCHEMA = DATABASE()
      AND TABLE_NAME = 'employeeAdvanceRepaymentRequests'
      AND CONSTRAINT_NAME = 'fk_advrep_req_target_adv'
  ),
  'SELECT 1',
  'ALTER TABLE `employeeAdvanceRepaymentRequests` ADD CONSTRAINT `fk_advrep_req_target_adv` FOREIGN KEY (`targetAdvanceId`) REFERENCES `employeeAdvances`(`id`) ON DELETE NO ACTION ON UPDATE NO ACTION'
);
PREPARE stmt_0442 FROM @ddl_0442;
EXECUTE stmt_0442;
DEALLOCATE PREPARE stmt_0442;
--> statement-breakpoint
SET @ddl_0442 = IF(
  EXISTS(
    SELECT 1 FROM information_schema.TABLE_CONSTRAINTS
    WHERE CONSTRAINT_SCHEMA = DATABASE()
      AND TABLE_NAME = 'employeeAdvanceRepaymentRequests'
      AND CONSTRAINT_NAME = 'chk_advrep_req_evidence'
  ),
  'ALTER TABLE `employeeAdvanceRepaymentRequests` DROP CHECK `chk_advrep_req_evidence`',
  'SELECT 1'
);
PREPARE stmt_0442 FROM @ddl_0442;
EXECUTE stmt_0442;
DEALLOCATE PREPARE stmt_0442;
--> statement-breakpoint
SET @ddl_0442 = IF(
  EXISTS(
    SELECT 1 FROM information_schema.TABLE_CONSTRAINTS
    WHERE CONSTRAINT_SCHEMA = DATABASE()
      AND TABLE_NAME = 'employeeAdvanceRepaymentRequests'
      AND CONSTRAINT_NAME = 'chk_advrep_req_evidence'
  ),
  'SELECT 1',
  'ALTER TABLE `employeeAdvanceRepaymentRequests` ADD CONSTRAINT `chk_advrep_req_evidence` CHECK (((`advanceRepaymentPaymentMethod` = ''CASH'' AND `advanceRepaymentCashBucket` = ''DRAWER'' AND `shiftId` IS NOT NULL AND `referenceNumber` IS NULL AND `cardLastFour` IS NULL) OR (`advanceRepaymentPaymentMethod` = ''CASH'' AND `advanceRepaymentCashBucket` = ''TREASURY'' AND `shiftId` IS NULL AND `referenceNumber` IS NULL AND `cardLastFour` IS NULL) OR (`advanceRepaymentPaymentMethod` = ''CARD'' AND `advanceRepaymentCashBucket` IS NULL AND `shiftId` IS NULL AND CHAR_LENGTH(TRIM(`referenceNumber`)) > 0 AND `cardLastFour` REGEXP ''^[0-9]{4}$'') OR (`advanceRepaymentPaymentMethod` IN (''TRANSFER'',''WALLET'') AND `advanceRepaymentCashBucket` IS NULL AND `shiftId` IS NULL AND CHAR_LENGTH(TRIM(`referenceNumber`)) > 0 AND `cardLastFour` IS NULL)))'
);
PREPARE stmt_0442 FROM @ddl_0442;
EXECUTE stmt_0442;
DEALLOCATE PREPARE stmt_0442;
--> statement-breakpoint
-- 13) advanceSettlements: expand advanceSettlementDirection + chk_advsettle_reversal_shape
SET @ddl_0442 = IF(
  EXISTS(
    SELECT 1 FROM information_schema.TABLE_CONSTRAINTS
    WHERE CONSTRAINT_SCHEMA = DATABASE()
      AND TABLE_NAME = 'advanceSettlements'
      AND CONSTRAINT_NAME = 'chk_advsettle_reversal_shape'
  ),
  'ALTER TABLE `advanceSettlements` DROP CHECK `chk_advsettle_reversal_shape`',
  'SELECT 1'
);
PREPARE stmt_0442 FROM @ddl_0442;
EXECUTE stmt_0442;
DEALLOCATE PREPARE stmt_0442;
--> statement-breakpoint
SET @ddl_0442 = IF(
  EXISTS(
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'advanceSettlements'
      AND COLUMN_NAME = 'advanceSettlementDirection'
      AND COLUMN_TYPE LIKE '%CARRYOVER_OUT%'
  ),
  'SELECT 1',
  'ALTER TABLE `advanceSettlements` MODIFY COLUMN `advanceSettlementDirection` enum(''APPLY'',''REVERSE'',''CARRYOVER_OUT'') NOT NULL DEFAULT ''APPLY'''
);
PREPARE stmt_0442 FROM @ddl_0442;
EXECUTE stmt_0442;
DEALLOCATE PREPARE stmt_0442;
--> statement-breakpoint
SET @ddl_0442 = IF(
  EXISTS(
    SELECT 1 FROM information_schema.TABLE_CONSTRAINTS
    WHERE CONSTRAINT_SCHEMA = DATABASE()
      AND TABLE_NAME = 'advanceSettlements'
      AND CONSTRAINT_NAME = 'chk_advsettle_reversal_shape'
  ),
  'SELECT 1',
  'ALTER TABLE `advanceSettlements` ADD CONSTRAINT `chk_advsettle_reversal_shape` CHECK (((`advanceSettlementDirection` = ''REVERSE'' AND `reversalOfId` IS NOT NULL) OR (`advanceSettlementDirection` IN (''APPLY'', ''CARRYOVER_OUT'') AND `reversalOfId` IS NULL)))'
);
PREPARE stmt_0442 FROM @ddl_0442;
EXECUTE stmt_0442;
DEALLOCATE PREPARE stmt_0442;
