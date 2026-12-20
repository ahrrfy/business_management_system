-- الهجرة 0450 (الحزمة ١ — الأدوار القياسية ومحفظة التحصيل وتخصيص الخدمات):
-- 1) توسيع `shifts.shiftType` لإضافة `COLLECTION` (محفظة تحصيل ذمم يومية برصيد افتتاحي صفري) بـ ALGORITHM=INSTANT.
-- 2) بذر الأدوار القياسية الأربعة (`product_photographer`, `catalog_media_supervisor`, `collections_officer`, `hr_specialist`)
--    بصيغة `WHERE NOT EXISTS` متوافقة مع التزامن المزدوج (`Cloud ⇄ Local`) ودون المساس بأي تعديلات مالك قائمة.
-- 3) تفعيل `isCustomizable = 1` افتراضياً للخدمات القائمة (`isService = 1`) مع بقاء المفتاح حراً غير مقفل في الواجهة.

SET @shift_collection_missing := (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE()
    AND TABLE_NAME = 'shifts'
    AND COLUMN_NAME = 'shiftType'
    AND COLUMN_TYPE NOT LIKE "%'COLLECTION'%"
);
SET @sql_stmt := IF(
  @shift_collection_missing > 0,
  "ALTER TABLE `shifts` MODIFY COLUMN `shiftType` enum('RETAIL','RECEPTION','PRINT_SERVICES','COLLECTION') NOT NULL DEFAULT 'RETAIL', ALGORITHM=INSTANT",
  'SELECT 1'
);
PREPARE stmt FROM @sql_stmt;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;
--> statement-breakpoint
INSERT INTO `roles` (`key`, `label`, `description`, `baseRole`, `permissions`, `operationPolicy`, `operationPolicyRevision`, `canSeeCost`, `isActive`, `isSystem`, `station`)
SELECT
  'hr_specialist',
  'مسؤول موارد بشرية',
  'إدارة شؤون الموظفين والحضور والإجازات والتوظيف والسلف دون فتح المبيعات أو الخزينة العامة.',
  'manager',
  JSON_OBJECT(
    'crm','NONE','campaigns','NONE','collections','NONE','pos','NONE','sales','NONE',
    'purchases','NONE','inventory','NONE','workorders','NONE','channels','NONE','store','NONE',
    'treasury','NONE','suppliers','NONE','products','NONE','productStudio','NONE','expenses','NONE',
    'reports','NONE','assets','NONE','hr','FULL','commissions','NONE','consignments','NONE',
    'reservations','NONE','digital_cards','NONE','gifts','NONE','catalogAnomalies','NONE',
    'courier','NONE','announcements','READ','users','NONE','settings','NONE','customers','NONE'
  ),
  NULL,
  0,
  0,
  1,
  1,
  NULL
FROM DUAL
WHERE NOT EXISTS (SELECT 1 FROM `roles` WHERE `key` = 'hr_specialist');
--> statement-breakpoint
INSERT INTO `roles` (`key`, `label`, `description`, `baseRole`, `permissions`, `operationPolicy`, `operationPolicyRevision`, `canSeeCost`, `isActive`, `isSystem`, `station`)
SELECT
  'product_photographer',
  'مصوّر منتجات',
  'حساب مخصّص ومركّز لتصوير المنتجات وطابور المنتجات بلا صور فقط، دون ربط باركود أو تعديل أسعار أو قوائم أخرى.',
  'user',
  JSON_OBJECT(
    'crm','NONE','campaigns','NONE','collections','NONE','pos','NONE','sales','NONE',
    'purchases','NONE','inventory','NONE','workorders','NONE','channels','NONE','store','NONE',
    'treasury','NONE','suppliers','NONE','products','NONE','productStudio','FULL','expenses','NONE',
    'reports','NONE','assets','NONE','hr','NONE','commissions','NONE','consignments','NONE',
    'reservations','NONE','digital_cards','NONE','gifts','NONE','catalogAnomalies','NONE',
    'courier','NONE','announcements','NONE','users','NONE','settings','NONE','customers','NONE'
  ),
  NULL,
  0,
  0,
  1,
  1,
  NULL
FROM DUAL
WHERE NOT EXISTS (SELECT 1 FROM `roles` WHERE `key` = 'product_photographer');
--> statement-breakpoint
INSERT INTO `roles` (`key`, `label`, `description`, `baseRole`, `permissions`, `operationPolicy`, `operationPolicyRevision`, `canSeeCost`, `isActive`, `isSystem`, `station`)
SELECT
  'catalog_media_supervisor',
  'مشرف استوديو ومحتوى منتجات',
  'مراجعة واعتماد صور المصوّرين ومكتبة الاستوديو ومسودات المحتوى وأوصاف وباركودات المنتجات دون كشف سعر التكلفة أو الربح.',
  'user',
  JSON_OBJECT(
    'crm','NONE','campaigns','NONE','collections','NONE','pos','NONE','sales','NONE',
    'purchases','NONE','inventory','NONE','workorders','NONE','channels','NONE','store','NONE',
    'treasury','NONE','suppliers','NONE','products','FULL','productStudio','FULL','expenses','NONE',
    'reports','NONE','assets','NONE','hr','NONE','commissions','NONE','consignments','NONE',
    'reservations','NONE','digital_cards','NONE','gifts','NONE','catalogAnomalies','NONE',
    'courier','NONE','announcements','READ','users','NONE','settings','NONE','customers','NONE'
  ),
  NULL,
  0,
  0,
  1,
  1,
  NULL
FROM DUAL
WHERE NOT EXISTS (SELECT 1 FROM `roles` WHERE `key` = 'catalog_media_supervisor');
--> statement-breakpoint
INSERT INTO `roles` (`key`, `label`, `description`, `baseRole`, `permissions`, `operationPolicy`, `operationPolicyRevision`, `canSeeCost`, `isActive`, `isSystem`, `station`)
SELECT
  'collections_officer',
  'محصّل ذمم ومتابعة عملاء',
  'متابعة ذمم الزبائن والوعود بالدفع وتحصيل المبالغ بسندات قبض ضمن محفظة تحصيل يومية دون فتح شاشات البيع أو التكلفة.',
  'accountant',
  JSON_OBJECT(
    'crm','FULL','campaigns','NONE','collections','FULL','pos','NONE','sales','READ',
    'purchases','NONE','inventory','NONE','workorders','NONE','channels','NONE','store','NONE',
    'treasury','FULL','suppliers','NONE','products','NONE','productStudio','NONE','expenses','NONE',
    'reports','NONE','assets','NONE','hr','NONE','commissions','NONE','consignments','NONE',
    'reservations','NONE','digital_cards','NONE','gifts','NONE','catalogAnomalies','NONE',
    'courier','NONE','announcements','READ','users','NONE','settings','NONE','customers','FULL'
  ),
  NULL,
  0,
  0,
  1,
  1,
  NULL
FROM DUAL
WHERE NOT EXISTS (SELECT 1 FROM `roles` WHERE `key` = 'collections_officer');
--> statement-breakpoint
UPDATE `products`
SET `isCustomizable` = 1
WHERE `isService` = 1
  AND `isCustomizable` = 0;
