-- 0443: Audit scale virtual generated columns (isOperational, isAutomation, outcomeCode), online covering indexes,
-- and cold forensic archive table (auditLogsArchive).
-- Virtual columns occupy 0 bytes on clustered InnoDB data pages, execute as instant metadata DDL,
-- and do not fire BEFORE UPDATE immutability triggers. Secondary indexes build online (ALGORITHM=INPLACE, LOCK=NONE).

SET @audit_plain_cols_from_push = (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE()
    AND TABLE_NAME = 'auditLogs'
    AND COLUMN_NAME IN ('isOperational', 'isAutomation', 'outcomeCode')
    AND IFNULL(GENERATION_EXPRESSION, '') = ''
);
SET @sql_0443 = IF(
  @audit_plain_cols_from_push > 0
  AND EXISTS(SELECT 1 FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'auditLogs' AND INDEX_NAME = 'idx_audit_scope_id'),
  'ALTER TABLE `auditLogs` DROP INDEX `idx_audit_scope_id`, ALGORITHM=INPLACE, LOCK=NONE',
  'SELECT 1'
);
PREPARE stmt_0443 FROM @sql_0443;
EXECUTE stmt_0443;
DEALLOCATE PREPARE stmt_0443;
--> statement-breakpoint
SET @sql_0443 = IF(
  @audit_plain_cols_from_push > 0
  AND EXISTS(SELECT 1 FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'auditLogs' AND INDEX_NAME = 'idx_audit_scope_outcome_id'),
  'ALTER TABLE `auditLogs` DROP INDEX `idx_audit_scope_outcome_id`, ALGORITHM=INPLACE, LOCK=NONE',
  'SELECT 1'
);
PREPARE stmt_0443 FROM @sql_0443;
EXECUTE stmt_0443;
DEALLOCATE PREPARE stmt_0443;
--> statement-breakpoint
SET @sql_0443 = IF(
  @audit_plain_cols_from_push > 0
  AND EXISTS(SELECT 1 FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'auditLogs' AND INDEX_NAME = 'idx_audit_auto_id'),
  'ALTER TABLE `auditLogs` DROP INDEX `idx_audit_auto_id`, ALGORITHM=INPLACE, LOCK=NONE',
  'SELECT 1'
);
PREPARE stmt_0443 FROM @sql_0443;
EXECUTE stmt_0443;
DEALLOCATE PREPARE stmt_0443;
--> statement-breakpoint
SET @sql_0443 = IF(
  @audit_plain_cols_from_push > 0
  AND EXISTS(SELECT 1 FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'auditLogs' AND INDEX_NAME = 'idx_audit_auto_outcome_id'),
  'ALTER TABLE `auditLogs` DROP INDEX `idx_audit_auto_outcome_id`, ALGORITHM=INPLACE, LOCK=NONE',
  'SELECT 1'
);
PREPARE stmt_0443 FROM @sql_0443;
EXECUTE stmt_0443;
DEALLOCATE PREPARE stmt_0443;
--> statement-breakpoint
SET @sql_0443 = IF(
  @audit_plain_cols_from_push > 0
  AND EXISTS(SELECT 1 FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'auditLogs' AND INDEX_NAME = 'idx_audit_outcome_id'),
  'ALTER TABLE `auditLogs` DROP INDEX `idx_audit_outcome_id`, ALGORITHM=INPLACE, LOCK=NONE',
  'SELECT 1'
);
PREPARE stmt_0443 FROM @sql_0443;
EXECUTE stmt_0443;
DEALLOCATE PREPARE stmt_0443;
--> statement-breakpoint
SET @audit_is_op_exists = (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'auditLogs' AND COLUMN_NAME = 'isOperational'
);
SET @audit_is_op_gen = IFNULL((
  SELECT IFNULL(GENERATION_EXPRESSION, '') != ''
  FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'auditLogs' AND COLUMN_NAME = 'isOperational'
), 0);
SET @sql_0443 = CASE
  WHEN @audit_is_op_exists = 0 THEN
    'ALTER TABLE `auditLogs` ADD COLUMN `isOperational` TINYINT GENERATED ALWAYS AS ((CASE WHEN (`action` LIKE ''system.job.%'' AND COALESCE(JSON_UNQUOTE(JSON_EXTRACT(`operation`, ''$.outcome'')), ''SUCCESS'') <> ''FAILURE'') OR `action` IN (''rpc.push.subscribe'', ''push.subscribed'', ''push.unsubscribed'', ''rpc.workOrders.heartbeatLock'', ''rpc.productStudio.heartbeatLock'', ''rpc.productStudio.acquireOrCheckLock'', ''rpc.productStudio.releaseLock'') OR `action` LIKE ''rpc.storefront.track%'' THEN 0 ELSE 1 END)) VIRTUAL'
  WHEN @audit_is_op_gen = 0 THEN
    'ALTER TABLE `auditLogs` DROP COLUMN `isOperational`, ADD COLUMN `isOperational` TINYINT GENERATED ALWAYS AS ((CASE WHEN (`action` LIKE ''system.job.%'' AND COALESCE(JSON_UNQUOTE(JSON_EXTRACT(`operation`, ''$.outcome'')), ''SUCCESS'') <> ''FAILURE'') OR `action` IN (''rpc.push.subscribe'', ''push.subscribed'', ''push.unsubscribed'', ''rpc.workOrders.heartbeatLock'', ''rpc.productStudio.heartbeatLock'', ''rpc.productStudio.acquireOrCheckLock'', ''rpc.productStudio.releaseLock'') OR `action` LIKE ''rpc.storefront.track%'' THEN 0 ELSE 1 END)) VIRTUAL'
  ELSE 'SELECT 1'
END;
PREPARE stmt_0443 FROM @sql_0443;
EXECUTE stmt_0443;
DEALLOCATE PREPARE stmt_0443;
--> statement-breakpoint
SET @audit_is_auto_exists = (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'auditLogs' AND COLUMN_NAME = 'isAutomation'
);
SET @audit_is_auto_gen = IFNULL((
  SELECT IFNULL(GENERATION_EXPRESSION, '') != ''
  FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'auditLogs' AND COLUMN_NAME = 'isAutomation'
), 0);
SET @sql_0443 = CASE
  WHEN @audit_is_auto_exists = 0 THEN
    'ALTER TABLE `auditLogs` ADD COLUMN `isAutomation` TINYINT GENERATED ALWAYS AS ((CASE WHEN `action` LIKE ''system.job.%'' OR COALESCE(JSON_UNQUOTE(JSON_EXTRACT(`operation`, ''$.actor.source'')), '''') = ''system'' THEN 1 ELSE 0 END)) VIRTUAL'
  WHEN @audit_is_auto_gen = 0 THEN
    'ALTER TABLE `auditLogs` DROP COLUMN `isAutomation`, ADD COLUMN `isAutomation` TINYINT GENERATED ALWAYS AS ((CASE WHEN `action` LIKE ''system.job.%'' OR COALESCE(JSON_UNQUOTE(JSON_EXTRACT(`operation`, ''$.actor.source'')), '''') = ''system'' THEN 1 ELSE 0 END)) VIRTUAL'
  ELSE 'SELECT 1'
END;
PREPARE stmt_0443 FROM @sql_0443;
EXECUTE stmt_0443;
DEALLOCATE PREPARE stmt_0443;
--> statement-breakpoint
SET @audit_outcome_exists = (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'auditLogs' AND COLUMN_NAME = 'outcomeCode'
);
SET @audit_outcome_gen = IFNULL((
  SELECT IFNULL(GENERATION_EXPRESSION, '') != ''
  FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'auditLogs' AND COLUMN_NAME = 'outcomeCode'
), 0);
SET @sql_0443 = CASE
  WHEN @audit_outcome_exists = 0 THEN
    'ALTER TABLE `auditLogs` ADD COLUMN `outcomeCode` VARCHAR(10) GENERATED ALWAYS AS ((CASE WHEN JSON_UNQUOTE(JSON_EXTRACT(`operation`, ''$.outcome'')) = ''FAILURE'' OR `action` LIKE ''%.failed'' THEN ''FAILURE'' WHEN JSON_UNQUOTE(JSON_EXTRACT(`operation`, ''$.outcome'')) = ''SUCCESS'' THEN ''SUCCESS'' ELSE ''UNKNOWN'' END)) VIRTUAL'
  WHEN @audit_outcome_gen = 0 THEN
    'ALTER TABLE `auditLogs` DROP COLUMN `outcomeCode`, ADD COLUMN `outcomeCode` VARCHAR(10) GENERATED ALWAYS AS ((CASE WHEN JSON_UNQUOTE(JSON_EXTRACT(`operation`, ''$.outcome'')) = ''FAILURE'' OR `action` LIKE ''%.failed'' THEN ''FAILURE'' WHEN JSON_UNQUOTE(JSON_EXTRACT(`operation`, ''$.outcome'')) = ''SUCCESS'' THEN ''SUCCESS'' ELSE ''UNKNOWN'' END)) VIRTUAL'
  ELSE 'SELECT 1'
END;
PREPARE stmt_0443 FROM @sql_0443;
EXECUTE stmt_0443;
DEALLOCATE PREPARE stmt_0443;
--> statement-breakpoint
SET @sql_0443 = IF(
  EXISTS(SELECT 1 FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'auditLogs' AND INDEX_NAME = 'idx_audit_scope_id'),
  'SELECT 1',
  'ALTER TABLE `auditLogs` ADD INDEX `idx_audit_scope_id` (`isOperational`, `id`), ALGORITHM=INPLACE, LOCK=NONE'
);
PREPARE stmt_0443 FROM @sql_0443;
EXECUTE stmt_0443;
DEALLOCATE PREPARE stmt_0443;
--> statement-breakpoint
SET @sql_0443 = IF(
  EXISTS(SELECT 1 FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'auditLogs' AND INDEX_NAME = 'idx_audit_scope_outcome_id'),
  'SELECT 1',
  'ALTER TABLE `auditLogs` ADD INDEX `idx_audit_scope_outcome_id` (`isOperational`, `outcomeCode`, `id`), ALGORITHM=INPLACE, LOCK=NONE'
);
PREPARE stmt_0443 FROM @sql_0443;
EXECUTE stmt_0443;
DEALLOCATE PREPARE stmt_0443;
--> statement-breakpoint
SET @sql_0443 = IF(
  EXISTS(SELECT 1 FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'auditLogs' AND INDEX_NAME = 'idx_audit_auto_id'),
  'SELECT 1',
  'ALTER TABLE `auditLogs` ADD INDEX `idx_audit_auto_id` (`isAutomation`, `id`), ALGORITHM=INPLACE, LOCK=NONE'
);
PREPARE stmt_0443 FROM @sql_0443;
EXECUTE stmt_0443;
DEALLOCATE PREPARE stmt_0443;
--> statement-breakpoint
SET @sql_0443 = IF(
  EXISTS(SELECT 1 FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'auditLogs' AND INDEX_NAME = 'idx_audit_auto_outcome_id'),
  'SELECT 1',
  'ALTER TABLE `auditLogs` ADD INDEX `idx_audit_auto_outcome_id` (`isAutomation`, `outcomeCode`, `id`), ALGORITHM=INPLACE, LOCK=NONE'
);
PREPARE stmt_0443 FROM @sql_0443;
EXECUTE stmt_0443;
DEALLOCATE PREPARE stmt_0443;
--> statement-breakpoint
SET @sql_0443 = IF(
  EXISTS(SELECT 1 FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'auditLogs' AND INDEX_NAME = 'idx_audit_outcome_id'),
  'SELECT 1',
  'ALTER TABLE `auditLogs` ADD INDEX `idx_audit_outcome_id` (`outcomeCode`, `id`), ALGORITHM=INPLACE, LOCK=NONE'
);
PREPARE stmt_0443 FROM @sql_0443;
EXECUTE stmt_0443;
DEALLOCATE PREPARE stmt_0443;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `auditLogsArchive` (
  `id` BIGINT NOT NULL,
  `userId` INT NULL,
  `branchId` BIGINT NULL,
  `action` VARCHAR(100) NOT NULL,
  `entityType` VARCHAR(50) NOT NULL,
  `entityId` VARCHAR(50) NULL,
  `oldValue` JSON NULL,
  `newValue` JSON NULL,
  `operation` JSON NULL,
  `screenPath` VARCHAR(255) NULL,
  `ipAddress` VARCHAR(45) NULL,
  `createdAt` TIMESTAMP NOT NULL,
  `archivedAt` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  INDEX `idx_audit_archive_created_id` (`createdAt`, `id`),
  INDEX `idx_audit_archive_action_id` (`action`, `id`),
  INDEX `idx_audit_archive_entity_id` (`entityType`, `entityId`, `id`),
  INDEX `idx_audit_archive_user_id` (`userId`, `id`),
  INDEX `idx_audit_archive_branch_id` (`branchId`, `id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
