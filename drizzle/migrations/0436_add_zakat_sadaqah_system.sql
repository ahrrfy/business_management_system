-- 0436 — منظومة الزكاة والصدقة الجارية المتكاملة (AlRoya BMS).
-- تزرع الحسابات الثلاثة المطلوبة إنتاجياً (صندوق الصدقات 2685، مخصص الزكاة 2692، ومصروف الصدقات 5690)
-- وتنشئ الجداول الستة المترابطة مع حراس الصحة المدمجة (CHECK + FK).

INSERT INTO `accounts` (`code`, `name`, `type`, `parentId`, `systemRole`, `sortOrder`)
SELECT '2685', 'صندوق الصدقات المستحقة للصرف', 'LIABILITY',
  (SELECT p.`id` FROM `accounts` p WHERE p.`code` = '2000' AND p.`type` = 'LIABILITY' LIMIT 1),
  'SADAQAH_PAYABLE', 2685
WHERE NOT EXISTS (SELECT 1 FROM `accounts` a WHERE a.`systemRole` = 'SADAQAH_PAYABLE')
  AND EXISTS (SELECT 1 FROM `accounts` p WHERE p.`code` = '2000' AND p.`type` = 'LIABILITY');
--> statement-breakpoint

INSERT INTO `accounts` (`code`, `name`, `type`, `parentId`, `systemRole`, `sortOrder`)
SELECT '2692', 'مخصص فريضة الزكاة الشرعية المستحقة', 'LIABILITY',
  (SELECT p.`id` FROM `accounts` p WHERE p.`code` = '2000' AND p.`type` = 'LIABILITY' LIMIT 1),
  'ZAKAT_PAYABLE', 2692
WHERE NOT EXISTS (SELECT 1 FROM `accounts` a WHERE a.`systemRole` = 'ZAKAT_PAYABLE')
  AND EXISTS (SELECT 1 FROM `accounts` p WHERE p.`code` = '2000' AND p.`type` = 'LIABILITY');
--> statement-breakpoint

INSERT INTO `accounts` (`code`, `name`, `type`, `parentId`, `systemRole`, `sortOrder`)
SELECT '5690', 'الصدقات والتكافل المجتمعي (مصروف مؤسسي)', 'EXPENSE',
  (SELECT p.`id` FROM `accounts` p WHERE p.`code` = '5000' AND p.`type` = 'EXPENSE' LIMIT 1),
  'SADAQAH_EXPENSE', 569
WHERE NOT EXISTS (SELECT 1 FROM `accounts` a WHERE a.`systemRole` = 'SADAQAH_EXPENSE')
  AND EXISTS (SELECT 1 FROM `accounts` p WHERE p.`code` = '5000' AND p.`type` = 'EXPENSE');
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS `sadaqahRules` (
  `id` bigint AUTO_INCREMENT NOT NULL,
  `name` varchar(160) NOT NULL,
  `isActive` boolean NOT NULL DEFAULT true,
  `sadaqahMode` enum('PROFIT_PERCENTAGE','FIXED_AMOUNT') NOT NULL DEFAULT 'PROFIT_PERCENTAGE',
  `minInvoiceAmount` decimal(15,2) NOT NULL DEFAULT '50000.00',
  `ratePercent` decimal(6,2) NOT NULL DEFAULT '5.00',
  `fixedAmount` decimal(15,2) NOT NULL DEFAULT '0.00',
  `branchScopeId` bigint,
  `version` int NOT NULL DEFAULT 1,
  `updatedBy` int,
  `createdAt` timestamp NOT NULL DEFAULT (now()),
  `updatedAt` timestamp NOT NULL DEFAULT (now()) ON UPDATE CURRENT_TIMESTAMP,
  CONSTRAINT `sadaqahRules_id` PRIMARY KEY(`id`),
  CONSTRAINT `chk_sad_rule_min_nonneg` CHECK(`minInvoiceAmount` >= 0 AND `ratePercent` >= 0 AND `ratePercent` < 100 AND `fixedAmount` >= 0)
);
--> statement-breakpoint

CREATE INDEX `idx_sadaqah_rules_active` ON `sadaqahRules` (`isActive`,`branchScopeId`);
--> statement-breakpoint

ALTER TABLE `sadaqahRules` ADD CONSTRAINT `fk_sad_rule_branch` FOREIGN KEY (`branchScopeId`) REFERENCES `branches`(`id`) ON DELETE no action ON UPDATE no action;
--> statement-breakpoint

ALTER TABLE `sadaqahRules` ADD CONSTRAINT `fk_sad_rule_updater` FOREIGN KEY (`updatedBy`) REFERENCES `users`(`id`) ON DELETE no action ON UPDATE no action;
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS `sadaqahMonthlyRuns` (
  `id` bigint AUTO_INCREMENT NOT NULL,
  `month` varchar(7) NOT NULL,
  `branchId` bigint,
  `scopeKey` varchar(32) NOT NULL DEFAULT 'COMPANY',
  `grossAllocated` decimal(15,2) NOT NULL DEFAULT '0.00',
  `carryoverDeducted` decimal(15,2) NOT NULL DEFAULT '0.00',
  `netPayable` decimal(15,2) NOT NULL DEFAULT '0.00',
  `paidAmount` decimal(15,2) NOT NULL DEFAULT '0.00',
  `remainingCarryoverOut` decimal(15,2) NOT NULL DEFAULT '0.00',
  `qualifiedInvoiceCount` int NOT NULL DEFAULT 0,
  `sadaqahRunStatus` enum('DRAFT','PENDING_APPROVAL','APPROVED','DISBURSED') NOT NULL DEFAULT 'DRAFT',
  `snapshotHash` varchar(64) NOT NULL,
  `carryoverAllocationsJson` json,
  `notes` varchar(500),
  `createdBy` int NOT NULL,
  `approvedBy` int,
  `approvedAt` timestamp,
  `createdAt` timestamp NOT NULL DEFAULT (now()),
  `updatedAt` timestamp NOT NULL DEFAULT (now()) ON UPDATE CURRENT_TIMESTAMP,
  CONSTRAINT `sadaqahMonthlyRuns_id` PRIMARY KEY(`id`),
  CONSTRAINT `uq_sad_run_month_scope` UNIQUE(`month`,`scopeKey`),
  CONSTRAINT `chk_sad_run_amounts` CHECK(`grossAllocated` >= 0 AND `carryoverDeducted` >= 0 AND `netPayable` >= 0 AND `paidAmount` >= 0 AND `paidAmount` <= `netPayable`)
);
--> statement-breakpoint

CREATE INDEX `idx_sad_run_status` ON `sadaqahMonthlyRuns` (`sadaqahRunStatus`,`month`);
--> statement-breakpoint

ALTER TABLE `sadaqahMonthlyRuns` ADD CONSTRAINT `fk_sad_run_branch` FOREIGN KEY (`branchId`) REFERENCES `branches`(`id`) ON DELETE no action ON UPDATE no action;
--> statement-breakpoint

ALTER TABLE `sadaqahMonthlyRuns` ADD CONSTRAINT `fk_sad_run_creator` FOREIGN KEY (`createdBy`) REFERENCES `users`(`id`) ON DELETE no action ON UPDATE no action;
--> statement-breakpoint

ALTER TABLE `sadaqahMonthlyRuns` ADD CONSTRAINT `fk_sad_run_approver` FOREIGN KEY (`approvedBy`) REFERENCES `users`(`id`) ON DELETE no action ON UPDATE no action;
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS `sadaqahInvoiceAllocations` (
  `id` bigint AUTO_INCREMENT NOT NULL,
  `invoiceId` bigint NOT NULL,
  `branchId` bigint NOT NULL,
  `ruleId` bigint,
  `ruleVersion` int,
  `sadaqahAllocRuleMode` enum('PROFIT_PERCENTAGE','FIXED_AMOUNT'),
  `minInvoiceSnapshot` decimal(15,2),
  `ratePercentSnapshot` decimal(6,2),
  `fixedAmountSnapshot` decimal(15,2),
  `accrualMonth` varchar(7) NOT NULL,
  `netSaleAmount` decimal(15,2) NOT NULL DEFAULT '0.00',
  `realizedProfit` decimal(15,2) NOT NULL DEFAULT '0.00',
  `allocatedAmount` decimal(15,2) NOT NULL DEFAULT '0.00',
  `sadaqahAllocStatus` enum('ELIGIBLE_ACCRUED','PROTECTED_ZERO','BELOW_THRESHOLD','NOT_COMPLETED','RETURNED_DROPPED','INACTIVE_RULE') NOT NULL DEFAULT 'NOT_COMPLETED',
  `settledInRunId` bigint,
  `lastAccountingEntryId` bigint,
  `revision` int NOT NULL DEFAULT 1,
  `reasonSnapshot` varchar(500),
  `createdAt` timestamp NOT NULL DEFAULT (now()),
  `updatedAt` timestamp NOT NULL DEFAULT (now()) ON UPDATE CURRENT_TIMESTAMP,
  CONSTRAINT `sadaqahInvoiceAllocations_id` PRIMARY KEY(`id`),
  CONSTRAINT `uq_sad_alloc_invoice` UNIQUE(`invoiceId`),
  CONSTRAINT `chk_sad_alloc_nonneg` CHECK(`allocatedAmount` >= 0)
);
--> statement-breakpoint

CREATE INDEX `idx_sad_alloc_month_status` ON `sadaqahInvoiceAllocations` (`accrualMonth`,`sadaqahAllocStatus`,`branchId`);
--> statement-breakpoint

CREATE INDEX `idx_sad_alloc_run` ON `sadaqahInvoiceAllocations` (`settledInRunId`);
--> statement-breakpoint

ALTER TABLE `sadaqahInvoiceAllocations` ADD CONSTRAINT `fk_sad_alloc_invoice` FOREIGN KEY (`invoiceId`) REFERENCES `invoices`(`id`) ON DELETE no action ON UPDATE no action;
--> statement-breakpoint

ALTER TABLE `sadaqahInvoiceAllocations` ADD CONSTRAINT `fk_sad_alloc_branch` FOREIGN KEY (`branchId`) REFERENCES `branches`(`id`) ON DELETE no action ON UPDATE no action;
--> statement-breakpoint

ALTER TABLE `sadaqahInvoiceAllocations` ADD CONSTRAINT `fk_sad_alloc_rule` FOREIGN KEY (`ruleId`) REFERENCES `sadaqahRules`(`id`) ON DELETE no action ON UPDATE no action;
--> statement-breakpoint

ALTER TABLE `sadaqahInvoiceAllocations` ADD CONSTRAINT `fk_sad_alloc_run` FOREIGN KEY (`settledInRunId`) REFERENCES `sadaqahMonthlyRuns`(`id`) ON DELETE no action ON UPDATE no action;
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS `sadaqahCarryovers` (
  `id` bigint AUTO_INCREMENT NOT NULL,
  `invoiceId` bigint NOT NULL,
  `branchId` bigint NOT NULL,
  `originRunId` bigint NOT NULL,
  `originMonth` varchar(7) NOT NULL,
  `deltaAmount` decimal(15,2) NOT NULL,
  `appliedAmount` decimal(15,2) NOT NULL DEFAULT '0.00',
  `appliedInRunId` bigint,
  `accountingEntryId` bigint,
  `reason` varchar(500) NOT NULL,
  `createdBy` int,
  `createdAt` timestamp NOT NULL DEFAULT (now()),
  CONSTRAINT `sadaqahCarryovers_id` PRIMARY KEY(`id`),
  CONSTRAINT `chk_sad_carry_amounts` CHECK(`deltaAmount` > 0 AND `appliedAmount` >= 0 AND `appliedAmount` <= `deltaAmount`)
);
--> statement-breakpoint

CREATE INDEX `idx_sad_carry_open` ON `sadaqahCarryovers` (`appliedInRunId`,`branchId`);
--> statement-breakpoint

ALTER TABLE `sadaqahCarryovers` ADD CONSTRAINT `fk_sad_carry_invoice` FOREIGN KEY (`invoiceId`) REFERENCES `invoices`(`id`) ON DELETE no action ON UPDATE no action;
--> statement-breakpoint

ALTER TABLE `sadaqahCarryovers` ADD CONSTRAINT `fk_sad_carry_orig_run` FOREIGN KEY (`originRunId`) REFERENCES `sadaqahMonthlyRuns`(`id`) ON DELETE no action ON UPDATE no action;
--> statement-breakpoint

ALTER TABLE `sadaqahCarryovers` ADD CONSTRAINT `fk_sad_carry_app_run` FOREIGN KEY (`appliedInRunId`) REFERENCES `sadaqahMonthlyRuns`(`id`) ON DELETE no action ON UPDATE no action;
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS `charityBeneficiaries` (
  `id` bigint AUTO_INCREMENT NOT NULL,
  `name` varchar(200) NOT NULL,
  `charityBeneficiaryCategory` enum('POOR_FAMILIES','ORPHANS','STUDENTS','PATIENTS','CHARITY_ORG','PUBLIC_RELIEF','OTHER') NOT NULL DEFAULT 'POOR_FAMILIES',
  `contactPhone` varchar(40),
  `locationNote` varchar(255),
  `notes` varchar(500),
  `isActive` boolean NOT NULL DEFAULT true,
  `createdBy` int,
  `createdAt` timestamp NOT NULL DEFAULT (now()),
  `updatedAt` timestamp NOT NULL DEFAULT (now()) ON UPDATE CURRENT_TIMESTAMP,
  CONSTRAINT `charityBeneficiaries_id` PRIMARY KEY(`id`)
);
--> statement-breakpoint

CREATE INDEX `idx_charity_benef_active` ON `charityBeneficiaries` (`isActive`,`charityBeneficiaryCategory`);
--> statement-breakpoint

ALTER TABLE `charityBeneficiaries` ADD CONSTRAINT `fk_charity_benef_creator` FOREIGN KEY (`createdBy`) REFERENCES `users`(`id`) ON DELETE no action ON UPDATE no action;
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS `zakatAssessments` (
  `id` bigint AUTO_INCREMENT NOT NULL,
  `assessmentNumber` varchar(50) NOT NULL,
  `label` varchar(200) NOT NULL,
  `asOfDate` varchar(10) NOT NULL,
  `zakatCalendarType` enum('HIJRI','GREGORIAN') NOT NULL DEFAULT 'HIJRI',
  `zakatInvValMode` enum('SELLING_PRICE','WAVG_COST') NOT NULL DEFAULT 'SELLING_PRICE',
  `zakatEquitySource` enum('RETAINED_EARNINGS','OWNER_CURRENT') NOT NULL DEFAULT 'RETAINED_EARNINGS',
  `goldPrice24kIqd` decimal(15,2) NOT NULL,
  `nisabAmountIqd` decimal(15,2) NOT NULL,
  `manualInventoryAdjustmentIqd` decimal(15,2) NOT NULL DEFAULT '0.00',
  `doubtfulReceivablesDeductionIqd` decimal(15,2) NOT NULL DEFAULT '0.00',
  `totalZakatableAssets` decimal(15,2) NOT NULL,
  `totalDeductibleLiabilities` decimal(15,2) NOT NULL,
  `netZakatableBase` decimal(15,2) NOT NULL,
  `isAboveNisab` boolean NOT NULL DEFAULT false,
  `appliedRatePercent` decimal(7,4) NOT NULL,
  `zakatDueAmount` decimal(15,2) NOT NULL,
  `paidAmount` decimal(15,2) NOT NULL DEFAULT '0.00',
  `zakatAssessmentStatus` enum('DRAFT','PENDING_APPROVAL','APPROVED','PARTIALLY_PAID','PAID') NOT NULL DEFAULT 'DRAFT',
  `snapshotJson` json NOT NULL,
  `calculationJson` json NOT NULL,
  `snapshotHash` varchar(64) NOT NULL,
  `accrualEntryId` bigint,
  `notes` varchar(500),
  `createdBy` int NOT NULL,
  `approvedBy` int,
  `approvedAt` timestamp,
  `createdAt` timestamp NOT NULL DEFAULT (now()),
  `updatedAt` timestamp NOT NULL DEFAULT (now()) ON UPDATE CURRENT_TIMESTAMP,
  CONSTRAINT `zakatAssessments_id` PRIMARY KEY(`id`),
  CONSTRAINT `uq_zakat_cert_num` UNIQUE(`assessmentNumber`),
  CONSTRAINT `chk_zakat_cert_amounts` CHECK(`goldPrice24kIqd` > 0 AND `zakatDueAmount` >= 0 AND `paidAmount` >= 0 AND `paidAmount` <= `zakatDueAmount`)
);
--> statement-breakpoint

CREATE INDEX `idx_zakat_cert_status` ON `zakatAssessments` (`zakatAssessmentStatus`,`asOfDate`);
--> statement-breakpoint

ALTER TABLE `zakatAssessments` ADD CONSTRAINT `fk_zakat_cert_entry` FOREIGN KEY (`accrualEntryId`) REFERENCES `accountingEntries`(`id`) ON DELETE no action ON UPDATE no action;
--> statement-breakpoint

ALTER TABLE `zakatAssessments` ADD CONSTRAINT `fk_zakat_cert_creator` FOREIGN KEY (`createdBy`) REFERENCES `users`(`id`) ON DELETE no action ON UPDATE no action;
--> statement-breakpoint

ALTER TABLE `zakatAssessments` ADD CONSTRAINT `fk_zakat_cert_approver` FOREIGN KEY (`approvedBy`) REFERENCES `users`(`id`) ON DELETE no action ON UPDATE no action;
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS `charityDisbursements` (
  `id` bigint AUTO_INCREMENT NOT NULL,
  `charityDisbursementKind` enum('SADAQAH_RUN','ZAKAT_ASSESSMENT') NOT NULL,
  `sadaqahRunId` bigint,
  `zakatAssessmentId` bigint,
  `branchId` bigint NOT NULL,
  `beneficiaryId` bigint,
  `beneficiaryNameSnapshot` varchar(200) NOT NULL,
  `amount` decimal(15,2) NOT NULL,
  `paymentMethod` varchar(20) NOT NULL,
  `cashBucket` varchar(20),
  `referenceNumber` varchar(100),
  `receiptId` bigint NOT NULL,
  `accountingEntryId` bigint NOT NULL,
  `clientRequestId` varchar(100) NOT NULL,
  `notes` varchar(500),
  `executedBy` int NOT NULL,
  `executedAt` timestamp NOT NULL DEFAULT (now()),
  CONSTRAINT `charityDisbursements_id` PRIMARY KEY(`id`),
  CONSTRAINT `uq_charity_disb_receipt` UNIQUE(`receiptId`),
  CONSTRAINT `uq_charity_disb_entry` UNIQUE(`accountingEntryId`),
  CONSTRAINT `uq_charity_disb_req` UNIQUE(`clientRequestId`),
  CONSTRAINT `chk_ch_disb_target` CHECK(`amount` > 0 AND ((`charityDisbursementKind` = 'SADAQAH_RUN' AND `sadaqahRunId` IS NOT NULL AND `zakatAssessmentId` IS NULL) OR (`charityDisbursementKind` = 'ZAKAT_ASSESSMENT' AND `zakatAssessmentId` IS NOT NULL AND `sadaqahRunId` IS NULL)))
);
--> statement-breakpoint

CREATE INDEX `idx_charity_disb_run` ON `charityDisbursements` (`sadaqahRunId`);
--> statement-breakpoint

CREATE INDEX `idx_charity_disb_zakat` ON `charityDisbursements` (`zakatAssessmentId`);
--> statement-breakpoint

ALTER TABLE `charityDisbursements` ADD CONSTRAINT `fk_ch_disb_branch` FOREIGN KEY (`branchId`) REFERENCES `branches`(`id`) ON DELETE no action ON UPDATE no action;
--> statement-breakpoint

ALTER TABLE `charityDisbursements` ADD CONSTRAINT `fk_ch_disb_run` FOREIGN KEY (`sadaqahRunId`) REFERENCES `sadaqahMonthlyRuns`(`id`) ON DELETE no action ON UPDATE no action;
--> statement-breakpoint

ALTER TABLE `charityDisbursements` ADD CONSTRAINT `fk_ch_disb_zakat` FOREIGN KEY (`zakatAssessmentId`) REFERENCES `zakatAssessments`(`id`) ON DELETE no action ON UPDATE no action;
--> statement-breakpoint

ALTER TABLE `charityDisbursements` ADD CONSTRAINT `fk_ch_disb_benef` FOREIGN KEY (`beneficiaryId`) REFERENCES `charityBeneficiaries`(`id`) ON DELETE no action ON UPDATE no action;
--> statement-breakpoint

ALTER TABLE `charityDisbursements` ADD CONSTRAINT `fk_ch_disb_receipt` FOREIGN KEY (`receiptId`) REFERENCES `receipts`(`id`) ON DELETE no action ON UPDATE no action;
--> statement-breakpoint

ALTER TABLE `charityDisbursements` ADD CONSTRAINT `fk_ch_disb_entry` FOREIGN KEY (`accountingEntryId`) REFERENCES `accountingEntries`(`id`) ON DELETE no action ON UPDATE no action;
--> statement-breakpoint

ALTER TABLE `charityDisbursements` ADD CONSTRAINT `fk_ch_disb_exec` FOREIGN KEY (`executedBy`) REFERENCES `users`(`id`) ON DELETE no action ON UPDATE no action;
