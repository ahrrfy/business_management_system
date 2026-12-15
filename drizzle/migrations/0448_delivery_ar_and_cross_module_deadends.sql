-- 0448: Delivery-AR Lifecycle Closure & Cross-Module Dead-Ends (T1, T2, I1)
-- 1) cashVarianceCases: add settlementMode ('EMPLOYEE_LIABILITY' | 'OWNER_APPROVED_LOSS')
--    and activeCustodyCountId (nullable unique, cleared on REJECTED to unlock re-proposal),
--    drop rigid uq_cash_variance_custody_count, and update chk_cash_variance_source_shape.
-- 2) purchaseOrders.status: add 'SHORT_CLOSED'.
-- 3) purchaseOrderControlRequests.kind: add 'SHORT_CLOSE'.
-- Fully idempotent (INFORMATION_SCHEMA guarded) for safe re-runs on production & CI.

SET @has_settlement_mode := (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE()
    AND TABLE_NAME = 'cashVarianceCases'
    AND COLUMN_NAME = 'settlementMode'
);
SET @sql_settlement_mode := IF(
  @has_settlement_mode = 0,
  "ALTER TABLE `cashVarianceCases` ADD COLUMN `settlementMode` ENUM('EMPLOYEE_LIABILITY','OWNER_APPROVED_LOSS') NOT NULL DEFAULT 'EMPLOYEE_LIABILITY' AFTER `variance`",
  'SELECT 1'
);
PREPARE stmt_0448_sm FROM @sql_settlement_mode;
EXECUTE stmt_0448_sm;
DEALLOCATE PREPARE stmt_0448_sm;
--> statement-breakpoint

SET @has_active_custody := (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE()
    AND TABLE_NAME = 'cashVarianceCases'
    AND COLUMN_NAME = 'activeCustodyCountId'
);
SET @sql_active_custody := IF(
  @has_active_custody = 0,
  'ALTER TABLE `cashVarianceCases` ADD COLUMN `activeCustodyCountId` BIGINT NULL AFTER `custodyCountId`',
  'SELECT 1'
);
PREPARE stmt_0448_ac FROM @sql_active_custody;
EXECUTE stmt_0448_ac;
DEALLOCATE PREPARE stmt_0448_ac;
--> statement-breakpoint

-- Drop append-only update trigger temporarily for one-time activeCustodyCountId backfill,
-- then recreate it allowing ONLY the controlled REJECTED-case unlock (activeCustodyCountId -> NULL).
DROP TRIGGER IF EXISTS `trg_cash_variance_cases_bu`;
--> statement-breakpoint

-- Backfill activeCustodyCountId for existing non-rejected CUSTODY cases
UPDATE `cashVarianceCases` cv
SET cv.`activeCustodyCountId` = cv.`custodyCountId`
WHERE cv.`custodyCountId` IS NOT NULL
  AND cv.`activeCustodyCountId` IS NULL
  AND NOT EXISTS (
    SELECT 1 FROM `cashVarianceCaseEvents` ev
    WHERE ev.`caseId` = cv.`id`
      AND ev.`cashVarianceEventType` = 'REJECTED'
  );
--> statement-breakpoint

CREATE TRIGGER `trg_cash_variance_cases_bu`
BEFORE UPDATE ON `cashVarianceCases`
FOR EACH ROW
BEGIN
  IF NOT (
    OLD.`activeCustodyCountId` IS NOT NULL
    AND NEW.`activeCustodyCountId` IS NULL
    AND EXISTS (
      SELECT 1 FROM `cashVarianceCaseEvents` ev
      WHERE ev.`caseId` = OLD.`id`
        AND ev.`cashVarianceEventType` = 'REJECTED'
    )
    AND OLD.`id` <=> NEW.`id`
    AND OLD.`branchId` <=> NEW.`branchId`
    AND OLD.`cashVarianceSourceType` <=> NEW.`cashVarianceSourceType`
    AND OLD.`custodyReceiptId` <=> NEW.`custodyReceiptId`
    AND OLD.`custodyCountId` <=> NEW.`custodyCountId`
    AND OLD.`dailyReconciliationId` <=> NEW.`dailyReconciliationId`
    AND OLD.`sourceVersion` <=> NEW.`sourceVersion`
    AND OLD.`sourceReference` <=> NEW.`sourceReference`
    AND OLD.`sourceEvidenceHash` <=> NEW.`sourceEvidenceHash`
    AND OLD.`expectedAmount` <=> NEW.`expectedAmount`
    AND OLD.`actualAmount` <=> NEW.`actualAmount`
    AND OLD.`variance` <=> NEW.`variance`
    AND OLD.`settlementMode` <=> NEW.`settlementMode`
    AND OLD.`cashVarianceReasonCode` <=> NEW.`cashVarianceReasonCode`
    AND OLD.`reason` <=> NEW.`reason`
    AND OLD.`evidenceReference` <=> NEW.`evidenceReference`
    AND OLD.`evidenceDocumentId` <=> NEW.`evidenceDocumentId`
    AND OLD.`evidenceContentHash` <=> NEW.`evidenceContentHash`
    AND OLD.`responsibleUserId` <=> NEW.`responsibleUserId`
    AND OLD.`responsibleEmployeeId` <=> NEW.`responsibleEmployeeId`
    AND OLD.`responsibleNameSnapshot` <=> NEW.`responsibleNameSnapshot`
    AND OLD.`countedByUserId` <=> NEW.`countedByUserId`
    AND OLD.`proposedByUserId` <=> NEW.`proposedByUserId`
    AND OLD.`proposalClientRequestId` <=> NEW.`proposalClientRequestId`
    AND OLD.`proposalRequestHash` <=> NEW.`proposalRequestHash`
    AND OLD.`createdAt` <=> NEW.`createdAt`
  ) THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'cash variance cases are append-only';
  END IF;
END;
--> statement-breakpoint

-- Ensure non-unique supporting index exists on custodyCountId before dropping old unique (FK requirement)
SET @has_cc_idx := (
  SELECT COUNT(*) FROM information_schema.STATISTICS
  WHERE TABLE_SCHEMA = DATABASE()
    AND TABLE_NAME = 'cashVarianceCases'
    AND INDEX_NAME = 'idx_cash_variance_custody_count'
);
SET @sql_cc_idx := IF(
  @has_cc_idx = 0,
  'ALTER TABLE `cashVarianceCases` ADD INDEX `idx_cash_variance_custody_count` (`custodyCountId`)',
  'SELECT 1'
);
PREPARE stmt_0448_cci FROM @sql_cc_idx;
EXECUTE stmt_0448_cci;
DEALLOCATE PREPARE stmt_0448_cci;
--> statement-breakpoint

SET @has_old_uq := (
  SELECT COUNT(*) FROM information_schema.STATISTICS
  WHERE TABLE_SCHEMA = DATABASE()
    AND TABLE_NAME = 'cashVarianceCases'
    AND INDEX_NAME = 'uq_cash_variance_custody_count'
);
SET @sql_drop_old_uq := IF(
  @has_old_uq > 0,
  'ALTER TABLE `cashVarianceCases` DROP INDEX `uq_cash_variance_custody_count`',
  'SELECT 1'
);
PREPARE stmt_0448_duq FROM @sql_drop_old_uq;
EXECUTE stmt_0448_duq;
DEALLOCATE PREPARE stmt_0448_duq;
--> statement-breakpoint

SET @has_new_uq := (
  SELECT COUNT(*) FROM information_schema.STATISTICS
  WHERE TABLE_SCHEMA = DATABASE()
    AND TABLE_NAME = 'cashVarianceCases'
    AND INDEX_NAME = 'uq_cash_variance_active_custody_count'
);
SET @sql_new_uq := IF(
  @has_new_uq = 0,
  'ALTER TABLE `cashVarianceCases` ADD UNIQUE INDEX `uq_cash_variance_active_custody_count` (`activeCustodyCountId`)',
  'SELECT 1'
);
PREPARE stmt_0448_nuq FROM @sql_new_uq;
EXECUTE stmt_0448_nuq;
DEALLOCATE PREPARE stmt_0448_nuq;
--> statement-breakpoint

SET @has_shape_chk := (
  SELECT COUNT(*) FROM information_schema.TABLE_CONSTRAINTS
  WHERE TABLE_SCHEMA = DATABASE()
    AND TABLE_NAME = 'cashVarianceCases'
    AND CONSTRAINT_NAME = 'chk_cash_variance_source_shape'
    AND CONSTRAINT_TYPE = 'CHECK'
);
SET @sql_drop_shape := IF(
  @has_shape_chk > 0,
  'ALTER TABLE `cashVarianceCases` DROP CHECK `chk_cash_variance_source_shape`',
  'SELECT 1'
);
PREPARE stmt_0448_dsc FROM @sql_drop_shape;
EXECUTE stmt_0448_dsc;
DEALLOCATE PREPARE stmt_0448_dsc;
--> statement-breakpoint

ALTER TABLE `cashVarianceCases`
  ADD CONSTRAINT `chk_cash_variance_source_shape` CHECK (
    (
      (`cashVarianceSourceType` = 'CUSTODY' AND `custodyReceiptId` IS NOT NULL AND `custodyCountId` IS NOT NULL AND `dailyReconciliationId` IS NULL AND `sourceEvidenceHash` IS NULL AND (
        (`variance` < 0 AND (
          (`settlementMode` = 'EMPLOYEE_LIABILITY' AND `responsibleUserId` IS NOT NULL AND `responsibleEmployeeId` IS NOT NULL AND `responsibleNameSnapshot` IS NOT NULL)
          OR (`settlementMode` = 'OWNER_APPROVED_LOSS')
        ))
        OR (`variance` > 0 AND `responsibleUserId` IS NULL AND `responsibleEmployeeId` IS NULL AND `responsibleNameSnapshot` IS NULL)
      ))
      OR
      (`cashVarianceSourceType` = 'DAILY_TREASURY' AND `custodyReceiptId` IS NULL AND `custodyCountId` IS NULL AND `dailyReconciliationId` IS NOT NULL AND `sourceEvidenceHash` IS NOT NULL AND `responsibleUserId` IS NULL AND `responsibleEmployeeId` IS NULL AND `responsibleNameSnapshot` IS NULL)
    )
  );
--> statement-breakpoint

SET @has_po_short_closed := (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE()
    AND TABLE_NAME = 'purchaseOrders'
    AND COLUMN_NAME = 'poStatus'
    AND COLUMN_TYPE LIKE "%'SHORT_CLOSED'%"
);
SET @sql_po_status := IF(
  @has_po_short_closed = 0,
  "ALTER TABLE `purchaseOrders` MODIFY COLUMN `poStatus` ENUM('DRAFT','SENT','CONFIRMED','RECEIVED','CANCELLED','SHORT_CLOSED') NOT NULL DEFAULT 'DRAFT'",
  'SELECT 1'
);
PREPARE stmt_0448_pos FROM @sql_po_status;
EXECUTE stmt_0448_pos;
DEALLOCATE PREPARE stmt_0448_pos;
--> statement-breakpoint

SET @has_pocr_short_close := (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE()
    AND TABLE_NAME = 'purchaseOrderControlRequests'
    AND COLUMN_NAME = 'kind'
    AND COLUMN_TYPE LIKE "%'SHORT_CLOSE'%"
);
SET @sql_pocr_kind := IF(
  @has_pocr_short_close = 0,
  "ALTER TABLE `purchaseOrderControlRequests` MODIFY COLUMN `kind` ENUM('APPROVE_REVISION','CANCEL_ORDER','EMERGENCY_ORDER','SHORT_CLOSE') NOT NULL",
  'SELECT 1'
);
PREPARE stmt_0448_pocr FROM @sql_pocr_kind;
EXECUTE stmt_0448_pocr;
DEALLOCATE PREPARE stmt_0448_pocr;
