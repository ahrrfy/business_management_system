-- 0438_migrate_pos_transfer_wallet_to_card.sql
-- توحيد طرق الدفع التاريخية في المبيعات والكاشيرات (TRANSFER / WALLET) تحت وسم البطاقة (CARD)،
-- مع عدم المساس بالسندات الإدارية المستقلة (voucherNumber / customerReceiptSettlements / SUPPLIER)
-- ولا بقيود الأستاذ العام (المرحّلة أصلاً على 1150 CARD_BANK)، وردم طريقة الدفع النقدي لفواتير COD المسددة.

UPDATE `invoices`
SET `paymentMethod` = 'CARD'
WHERE `paymentMethod` IN ('TRANSFER', 'WALLET');
--> statement-breakpoint
UPDATE `receipts` r
SET r.`paymentMethod` = 'CARD'
WHERE r.`paymentMethod` IN ('TRANSFER', 'WALLET')
  AND r.`voucherNumber` IS NULL
  AND (r.`voucherPartyType` IS NULL OR r.`voucherPartyType` <> 'SUPPLIER')
  AND NOT EXISTS (
    SELECT 1 FROM `customerReceiptSettlements` crs WHERE crs.`receiptId` = r.`id`
  );
--> statement-breakpoint
UPDATE `orderPayments`
SET `orderPayMethod` = 'CARD'
WHERE `orderPayMethod` IN ('TRANSFER', 'WALLET');
--> statement-breakpoint
UPDATE `workOrders`
SET `woPaymentMethod` = 'CARD'
WHERE `woPaymentMethod` IN ('TRANSFER', 'WALLET');
--> statement-breakpoint
UPDATE `externalPaymentAttempts` epa
SET epa.`externalPaymentMethod` = 'CARD',
    epa.`providerCode` = CASE
      WHEN epa.`providerCode` IN ('TRANSFER', 'WALLET') THEN 'CARD'
      ELSE epa.`providerCode`
    END,
    epa.`accountReference` = REPLACE(
      REPLACE(
        epa.`accountReference`,
        CONCAT('BRANCH:', epa.`branchId`, ':TRANSFER'),
        CONCAT('BRANCH:', epa.`branchId`, ':CARD')
      ),
      CONCAT('BRANCH:', epa.`branchId`, ':WALLET'),
      CONCAT('BRANCH:', epa.`branchId`, ':CARD')
    )
WHERE epa.`externalPaymentMethod` IN ('TRANSFER', 'WALLET')
  AND (
    epa.`externalPaymentChannel` IN ('POS', 'PRINT_POS')
    OR (
      epa.`externalPaymentChannel` = 'SALES_COLLECTION'
      AND epa.`consumedAt` IS NOT NULL
      AND epa.`receiptId` IS NOT NULL
      AND EXISTS (
        SELECT 1 FROM `receipts` r
        WHERE r.`id` = epa.`receiptId`
          AND r.`paymentMethod` = 'CARD'
      )
    )
  )
  AND NOT EXISTS (
    SELECT 1
    FROM (
      SELECT `normalizedReference`
      FROM `externalPaymentAttempts`
      WHERE `providerCode` = 'CARD'
    ) existing_card
    WHERE existing_card.`normalizedReference` = epa.`normalizedReference`
  );
--> statement-breakpoint
UPDATE `invoices` inv
SET inv.`paymentMethod` = 'CASH'
WHERE inv.`paymentMethod` IS NULL
  AND inv.`paymentMode` = 'COD'
  AND inv.`invoiceStatus` = 'PAID'
  AND inv.`paidAmount` > 0
  AND NOT EXISTS (
    SELECT 1 FROM `receipts` r
    WHERE r.`invoiceId` = inv.`id`
      AND r.`direction` = 'IN'
      AND r.`receiptStatus` = 'COMPLETED'
      AND r.`receiptApprovalStatus` = 'APPROVED'
      AND r.`paymentMethod` <> 'CASH'
  );
