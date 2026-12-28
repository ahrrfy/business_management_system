-- 0451: أهداف المبيعات الشهرية الاختيارية للفروع (branchSalesTargets).
-- جميع العبارات idempotent بالكامل وتعمل بأمان على MySQL 8.0 عند التشغيل الأول أو المعاد.

CREATE TABLE IF NOT EXISTS `branchSalesTargets` (
  `id` BIGINT AUTO_INCREMENT PRIMARY KEY,
  `branchId` BIGINT NOT NULL,
  `period` VARCHAR(7) NOT NULL,
  `targetAmount` DECIMAL(15,2) NOT NULL,
  `notes` VARCHAR(255) NULL,
  `createdBy` INT NULL,
  `createdAt` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updatedAt` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY `uq_branch_target_period` (`branchId`, `period`),
  KEY `idx_branch_target_period` (`period`),
  CONSTRAINT `fk_branch_sales_target_branch` FOREIGN KEY (`branchId`) REFERENCES `branches` (`id`),
  CONSTRAINT `fk_branch_sales_target_user` FOREIGN KEY (`createdBy`) REFERENCES `users` (`id`),
  CONSTRAINT `chk_branch_sales_target_amount` CHECK (`targetAmount` > 0)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
