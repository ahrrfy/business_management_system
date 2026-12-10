/**
 * البرميل الموحّد لمخطط قاعدة البيانات (Drizzle MySQL Schema Barrel).
 * يعيد تصدير جميع وحدات المجال تحت `drizzle/schema/*.ts` والمخططات المكملة بتوافق 100%.
 */
export * from "./schema/coreAndIdentity";
export * from "./schema/catalog";
export * from "./schema/inventory";
export * from "./schema/crmAndStorefront";
export * from "./schema/workOrdersAndPrint";
export * from "./schema/salesAndReturns";
export * from "./schema/purchasesAndAp";
export * from "./schema/deliveryAndFulfillment";
export * from "./schema/hrAndPayroll";
export * from "./schema/cashAndAccounting";
export * from "./fulfillmentSchema";
export * from "./fulfillmentRightsSchema";
export * from "./digitalSettlementSchema";
export * from "./zakatSadaqahSchema";
