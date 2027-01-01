-- 0455 — دعم رقمين منفصلين لواتساب على الفرع الواحد (STORE_OPS / FEEDBACK_FINANCE)
-- + مفاتيح أتمتة المتجر واستبيان الـ 24 ساعة الذكي (Cooldown + الهدوء الليلي + رسالة شكر مجانية)
-- + جدول تتبّع استبيانات ما بعد التسليم (waFeedbackFollowups) وربطها بـ customerFeedback.
-- جميع العبارات idempotent بالكامل (INFORMATION_SCHEMA + PREPARE/EXECUTE).

-- 1) channelIntegrations.channelSlot + ترقية الفهرس الفريد (إنشاء الجديد قبل إسقاط القديم لحماية FK على branchId)
SET @ddl_0455 = IF(
  EXISTS(
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'channelIntegrations'
      AND COLUMN_NAME = 'channelSlot'
  ),
  'SELECT 1',
  'ALTER TABLE `channelIntegrations` ADD COLUMN `channelSlot` enum(''DEFAULT'',''STORE_OPS'',''FEEDBACK_FINANCE'') NOT NULL DEFAULT ''DEFAULT'' AFTER `intChannel`'
);
PREPARE stmt_0455 FROM @ddl_0455;
EXECUTE stmt_0455;
DEALLOCATE PREPARE stmt_0455;
--> statement-breakpoint

SET @ddl_0455 = IF(
  EXISTS(
    SELECT 1 FROM information_schema.STATISTICS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'channelIntegrations'
      AND INDEX_NAME = 'uq_int_branch_channel_slot'
  ),
  'SELECT 1',
  'ALTER TABLE `channelIntegrations` ADD UNIQUE INDEX `uq_int_branch_channel_slot` (`branchId`, `intChannel`, `channelSlot`)'
);
PREPARE stmt_0455 FROM @ddl_0455;
EXECUTE stmt_0455;
DEALLOCATE PREPARE stmt_0455;
--> statement-breakpoint

SET @ddl_0455 = IF(
  EXISTS(
    SELECT 1 FROM information_schema.STATISTICS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'channelIntegrations'
      AND INDEX_NAME = 'uq_int_branch_channel'
  ),
  'ALTER TABLE `channelIntegrations` DROP INDEX `uq_int_branch_channel`',
  'SELECT 1'
);
PREPARE stmt_0455 FROM @ddl_0455;
EXECUTE stmt_0455;
DEALLOCATE PREPARE stmt_0455;
--> statement-breakpoint

SET @ddl_0455 = IF(
  EXISTS(
    SELECT 1 FROM information_schema.STATISTICS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'channelIntegrations'
      AND INDEX_NAME = 'idx_int_phone_number'
  ),
  'SELECT 1',
  'CREATE INDEX `idx_int_phone_number` ON `channelIntegrations` (`phoneNumberId`)'
);
PREPARE stmt_0455 FROM @ddl_0455;
EXECUTE stmt_0455;
DEALLOCATE PREPARE stmt_0455;
--> statement-breakpoint

-- 2) waOutbox.integrationId + conversations.lastInboundIntegrationId — تثبيت الرقم المختار والرقم المستقبِل
SET @ddl_0455 = IF(
  EXISTS(
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'waOutbox'
      AND COLUMN_NAME = 'integrationId'
  ),
  'SELECT 1',
  'ALTER TABLE `waOutbox` ADD COLUMN `integrationId` bigint NULL AFTER `branchId`'
);
PREPARE stmt_0455 FROM @ddl_0455;
EXECUTE stmt_0455;
DEALLOCATE PREPARE stmt_0455;
--> statement-breakpoint

SET @ddl_0455 = IF(
  EXISTS(
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'conversations'
      AND COLUMN_NAME = 'lastInboundIntegrationId'
  ),
  'SELECT 1',
  'ALTER TABLE `conversations` ADD COLUMN `lastInboundIntegrationId` bigint NULL AFTER `lastInboundAt`'
);
PREPARE stmt_0455 FROM @ddl_0455;
EXECUTE stmt_0455;
DEALLOCATE PREPARE stmt_0455;
--> statement-breakpoint

-- 3) waHubSettings — مفاتيح المتجر + استبيان ما بعد التسليم + قواعد الذكاء التشغيلي
SET @ddl_0455 = IF(
  EXISTS(
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'waHubSettings'
      AND COLUMN_NAME = 'flowStoreOrderReceived'
  ),
  'SELECT 1',
  'ALTER TABLE `waHubSettings` ADD COLUMN `flowStoreOrderReceived` tinyint(1) NOT NULL DEFAULT 0 AFTER `csatOnResolve`'
);
PREPARE stmt_0455 FROM @ddl_0455;
EXECUTE stmt_0455;
DEALLOCATE PREPARE stmt_0455;
--> statement-breakpoint

SET @ddl_0455 = IF(
  EXISTS(
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'waHubSettings'
      AND COLUMN_NAME = 'flowStoreOrderConfirmed'
  ),
  'SELECT 1',
  'ALTER TABLE `waHubSettings` ADD COLUMN `flowStoreOrderConfirmed` tinyint(1) NOT NULL DEFAULT 0 AFTER `flowStoreOrderReceived`'
);
PREPARE stmt_0455 FROM @ddl_0455;
EXECUTE stmt_0455;
DEALLOCATE PREPARE stmt_0455;
--> statement-breakpoint

SET @ddl_0455 = IF(
  EXISTS(
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'waHubSettings'
      AND COLUMN_NAME = 'flowPostDeliveryFeedback'
  ),
  'SELECT 1',
  'ALTER TABLE `waHubSettings` ADD COLUMN `flowPostDeliveryFeedback` tinyint(1) NOT NULL DEFAULT 0 AFTER `flowStoreOrderConfirmed`'
);
PREPARE stmt_0455 FROM @ddl_0455;
EXECUTE stmt_0455;
DEALLOCATE PREPARE stmt_0455;
--> statement-breakpoint

SET @ddl_0455 = IF(
  EXISTS(
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'waHubSettings'
      AND COLUMN_NAME = 'feedbackIncludeDirectPosSales'
  ),
  'SELECT 1',
  'ALTER TABLE `waHubSettings` ADD COLUMN `feedbackIncludeDirectPosSales` tinyint(1) NOT NULL DEFAULT 0 AFTER `flowPostDeliveryFeedback`'
);
PREPARE stmt_0455 FROM @ddl_0455;
EXECUTE stmt_0455;
DEALLOCATE PREPARE stmt_0455;
--> statement-breakpoint

SET @ddl_0455 = IF(
  EXISTS(
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'waHubSettings'
      AND COLUMN_NAME = 'feedbackDelayHours'
  ),
  'SELECT 1',
  'ALTER TABLE `waHubSettings` ADD COLUMN `feedbackDelayHours` int NOT NULL DEFAULT 24 AFTER `feedbackIncludeDirectPosSales`'
);
PREPARE stmt_0455 FROM @ddl_0455;
EXECUTE stmt_0455;
DEALLOCATE PREPARE stmt_0455;
--> statement-breakpoint

SET @ddl_0455 = IF(
  EXISTS(
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'waHubSettings'
      AND COLUMN_NAME = 'feedbackCooldownDays'
  ),
  'SELECT 1',
  'ALTER TABLE `waHubSettings` ADD COLUMN `feedbackCooldownDays` int NOT NULL DEFAULT 14 AFTER `feedbackDelayHours`'
);
PREPARE stmt_0455 FROM @ddl_0455;
EXECUTE stmt_0455;
DEALLOCATE PREPARE stmt_0455;
--> statement-breakpoint

SET @ddl_0455 = IF(
  EXISTS(
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'waHubSettings'
      AND COLUMN_NAME = 'feedbackQuietHoursEnabled'
  ),
  'SELECT 1',
  'ALTER TABLE `waHubSettings` ADD COLUMN `feedbackQuietHoursEnabled` tinyint(1) NOT NULL DEFAULT 1 AFTER `feedbackCooldownDays`'
);
PREPARE stmt_0455 FROM @ddl_0455;
EXECUTE stmt_0455;
DEALLOCATE PREPARE stmt_0455;
--> statement-breakpoint

SET @ddl_0455 = IF(
  EXISTS(
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'waHubSettings'
      AND COLUMN_NAME = 'feedbackHappyThankYouReply'
  ),
  'SELECT 1',
  'ALTER TABLE `waHubSettings` ADD COLUMN `feedbackHappyThankYouReply` text NULL AFTER `feedbackQuietHoursEnabled`'
);
PREPARE stmt_0455 FROM @ddl_0455;
EXECUTE stmt_0455;
DEALLOCATE PREPARE stmt_0455;
--> statement-breakpoint

SET @ddl_0455 = IF(
  EXISTS(
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'waHubSettings'
      AND COLUMN_NAME = 'googleReviewUrl'
  ),
  'SELECT 1',
  'ALTER TABLE `waHubSettings` ADD COLUMN `googleReviewUrl` varchar(500) NULL AFTER `feedbackHappyThankYouReply`'
);
PREPARE stmt_0455 FROM @ddl_0455;
EXECUTE stmt_0455;
DEALLOCATE PREPARE stmt_0455;
--> statement-breakpoint

SET @ddl_0455 = IF(
  EXISTS(
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'waHubSettings'
      AND COLUMN_NAME = 'feedbackIncludeStoreLink'
  ),
  'SELECT 1',
  'ALTER TABLE `waHubSettings` ADD COLUMN `feedbackIncludeStoreLink` tinyint(1) NOT NULL DEFAULT 1 AFTER `googleReviewUrl`'
);
PREPARE stmt_0455 FROM @ddl_0455;
EXECUTE stmt_0455;
DEALLOCATE PREPARE stmt_0455;
--> statement-breakpoint

-- 4) customerFeedback — ربط طلبات المتجر + مصدر التقييم + نمط التسليم
SET @ddl_0455 = IF(
  EXISTS(
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'customerFeedback'
      AND COLUMN_NAME = 'onlineOrderId'
  ),
  'SELECT 1',
  'ALTER TABLE `customerFeedback` ADD COLUMN `onlineOrderId` bigint NULL AFTER `invoiceId`'
);
PREPARE stmt_0455 FROM @ddl_0455;
EXECUTE stmt_0455;
DEALLOCATE PREPARE stmt_0455;
--> statement-breakpoint

SET @ddl_0455 = IF(
  EXISTS(
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'customerFeedback'
      AND COLUMN_NAME = 'sourceChannel'
  ),
  'SELECT 1',
  'ALTER TABLE `customerFeedback` ADD COLUMN `sourceChannel` enum(''MANUAL'',''WHATSAPP_SURVEY'') NOT NULL DEFAULT ''MANUAL'' AFTER `onlineOrderId`'
);
PREPARE stmt_0455 FROM @ddl_0455;
EXECUTE stmt_0455;
DEALLOCATE PREPARE stmt_0455;
--> statement-breakpoint

SET @ddl_0455 = IF(
  EXISTS(
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'customerFeedback'
      AND COLUMN_NAME = 'deliveryMode'
  ),
  'SELECT 1',
  'ALTER TABLE `customerFeedback` ADD COLUMN `deliveryMode` enum(''COURIER'',''DIRECT_PICKUP'',''POS_DIRECT'') NULL AFTER `sourceChannel`'
);
PREPARE stmt_0455 FROM @ddl_0455;
EXECUTE stmt_0455;
DEALLOCATE PREPARE stmt_0455;
--> statement-breakpoint

-- 5) waFeedbackFollowups — تتبّع استبيان الـ 24 ساعة ومنع التكرار وربط الردّ التفاعلي والملاحظة الحرة
CREATE TABLE IF NOT EXISTS `waFeedbackFollowups` (
  `id` bigint AUTO_INCREMENT NOT NULL,
  `branchId` bigint NOT NULL,
  `integrationId` bigint NULL,
  `customerId` bigint NULL,
  `conversationId` bigint NULL,
  `outboxId` bigint NULL,
  `sourceType` enum('ONLINE_ORDER','WORK_ORDER','SALE_INVOICE') NOT NULL,
  `sourceId` bigint NOT NULL,
  `sourceReference` varchar(64) NOT NULL,
  `deliveryMode` enum('COURIER','DIRECT_PICKUP','POS_DIRECT') NOT NULL,
  `toPhoneE164` varchar(20) NOT NULL,
  `status` enum('SCHEDULED','SENT','RATED','COMPLETED','CANCELLED','EXPIRED') NOT NULL DEFAULT 'SCHEDULED',
  `rating` int NULL,
  `feedbackId` bigint NULL,
  `alertSent` tinyint(1) NOT NULL DEFAULT 0,
  `scheduledAt` timestamp NOT NULL,
  `ratedAt` timestamp NULL,
  `createdAt` timestamp NOT NULL DEFAULT (now()),
  `updatedAt` timestamp NOT NULL DEFAULT (now()) ON UPDATE CURRENT_TIMESTAMP,
  CONSTRAINT `waFeedbackFollowups_id` PRIMARY KEY (`id`),
  CONSTRAINT `uq_wa_fb_source` UNIQUE (`sourceType`, `sourceId`),
  INDEX `idx_wa_fb_phone_status` (`toPhoneE164`, `status`, `updatedAt`),
  INDEX `idx_wa_fb_customer_created` (`customerId`, `createdAt`),
  INDEX `idx_wa_fb_outbox` (`outboxId`)
);
