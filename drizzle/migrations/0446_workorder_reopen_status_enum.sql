-- 0446 — توسيع ENUM عمود workOrderControlRequests.requestType بقيمة REOPEN_STATUS
-- لدعم تراجع حالة أمر الشغل المحكوم (READY -> IN_PROGRESS، وIN_PROGRESS -> RECEIVED) بلا طرق مسدودة.
-- آمن للتطبيق المتكرّر عبر INFORMATION_SCHEMA + PREPARE/EXECUTE/DEALLOCATE PREPARE.

SET @ddl_0446 = IF(
  EXISTS(
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'workOrderControlRequests'
      AND COLUMN_NAME = 'requestType'
      AND COLUMN_TYPE LIKE '%''REOPEN_STATUS''%'
  ),
  'SELECT 1',
  'ALTER TABLE `workOrderControlRequests` MODIFY COLUMN `requestType` ENUM(''COMMERCIAL_EDIT'',''MATERIAL_ADJUST'',''CANCEL'',''REVERSE_DELIVERY'',''REOPEN_STATUS'') NOT NULL'
);
PREPARE stmt_0446 FROM @ddl_0446;
EXECUTE stmt_0446;
DEALLOCATE PREPARE stmt_0446;
