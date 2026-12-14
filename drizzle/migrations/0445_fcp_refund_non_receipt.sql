-- 0445 — تحديث قيد chk_fcp_receipt في fulfillmentChargePayments للسماح بصفوف REFUND
-- غير المرتبطة بسند صرف نقدي/بطاقة (receiptId IS NULL) عند عكس عهدة المندوب غير المورّدة
-- أو تحويل الأجر المدفوع إلى رصيد متجر / ذمّة عميل مسجّل، مع إبقاء إلزامية originalPaymentId IS NOT NULL.
-- كل عبارة محروسة بـ INFORMATION_SCHEMA + PREPARE/EXECUTE/DEALLOCATE PREPARE (آمنة للتطبيق المتكرّر).

SET @ddl_0445 = IF(
  EXISTS(
    SELECT 1 FROM information_schema.TABLE_CONSTRAINTS
    WHERE CONSTRAINT_SCHEMA = DATABASE()
      AND TABLE_NAME = 'fulfillmentChargePayments'
      AND CONSTRAINT_NAME = 'chk_fcp_receipt'
  ),
  'ALTER TABLE `fulfillmentChargePayments` DROP CHECK `chk_fcp_receipt`',
  'SELECT 1'
);
PREPARE stmt_0445 FROM @ddl_0445;
EXECUTE stmt_0445;
DEALLOCATE PREPARE stmt_0445;
--> statement-breakpoint
SET @ddl_0445 = IF(
  EXISTS(
    SELECT 1 FROM information_schema.TABLE_CONSTRAINTS
    WHERE CONSTRAINT_SCHEMA = DATABASE()
      AND TABLE_NAME = 'fulfillmentChargePayments'
      AND CONSTRAINT_NAME = 'chk_fcp_receipt'
  ),
  'SELECT 1',
  'ALTER TABLE `fulfillmentChargePayments` ADD CONSTRAINT `chk_fcp_receipt` CHECK ((`fulfillmentChargePayments`.`kind` = ''COURIER_COLLECTION'' AND `fulfillmentChargePayments`.`receiptId` IS NULL AND `fulfillmentChargePayments`.`consignmentId` IS NOT NULL AND `fulfillmentChargePayments`.`partyId` IS NOT NULL) OR (`fulfillmentChargePayments`.`kind` = ''REFUND'' AND `fulfillmentChargePayments`.`originalPaymentId` IS NOT NULL) OR (`fulfillmentChargePayments`.`kind` NOT IN (''COURIER_COLLECTION'', ''REFUND'') AND `fulfillmentChargePayments`.`receiptId` IS NOT NULL))'
);
PREPARE stmt_0445 FROM @ddl_0445;
EXECUTE stmt_0445;
DEALLOCATE PREPARE stmt_0445;
