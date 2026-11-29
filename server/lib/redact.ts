import type { Customer, Supplier, PurchaseOrderItem } from "../../drizzle/schema";

/** الأدوار المرفوعة التي تَرى كل الحقول الحسّاسة (تكلفة/مصرفية/أرصدة).
 *  متّسق مع canSeeCost في server/trpc.ts و@shared/permissions.
 */
const ELEVATED_ROLES = new Set(["admin", "manager"]);

export const isElevated = (role: string | null | undefined): boolean =>
  !!role && ELEVATED_ROLES.has(role);

/** يحجب حقول التكلفة من بند شراء/استلام (unitPrice/unitCost/total/costTotal)
 *  باستبدالها بـnull بدلاً من حذفها — يَحفظ تَوقيع النوع للمستهلكين.
 */
export function maskCostFields<T extends Partial<PurchaseOrderItem> & Record<string, unknown>>(row: T, role: string | null | undefined): T;
export function maskCostFields<T extends Partial<PurchaseOrderItem> & Record<string, unknown>>(row: T | null, role: string | null | undefined): T | null;
export function maskCostFields<T extends Partial<PurchaseOrderItem> & Record<string, unknown>>(row: T | undefined, role: string | null | undefined): T | undefined;
export function maskCostFields<T extends Partial<PurchaseOrderItem> & Record<string, unknown>>(
  row: T | null | undefined,
  role: string | null | undefined,
): T | null | undefined {
  if (row == null) return row;
  if (isElevated(role)) return { ...row };
  return {
    ...row,
    unitPrice: null,
    unitCost: null,
    total: null,
    costTotal: null,
  } as unknown as T;
}

/** يحجب الحقول المصرفية من المورّد (iban/bankName/swiftCode) باستبدالها بـnull. */
export function maskBankFields<T extends Partial<Supplier> & Record<string, unknown>>(row: T, role: string | null | undefined): T;
export function maskBankFields<T extends Partial<Supplier> & Record<string, unknown>>(row: T | null, role: string | null | undefined): T | null;
export function maskBankFields<T extends Partial<Supplier> & Record<string, unknown>>(row: T | undefined, role: string | null | undefined): T | undefined;
export function maskBankFields<T extends Partial<Supplier> & Record<string, unknown>>(
  row: T | null | undefined,
  role: string | null | undefined,
): T | null | undefined {
  if (row == null) return row;
  if (isElevated(role)) return { ...row };
  return {
    ...row,
    iban: null,
    bankName: null,
    swiftCode: null,
  } as unknown as T;
}

export interface MaskCustomerOptions {
  /** صون سقف الائتمان لنقاط البيع والاستقبال كي يعلم الكاشير إن كان مسموحاً له بالبيع الآجل أم نقديّ فقط */
  preserveCreditLimit?: boolean;
  /** صون الرصيد الجاري لنقاط البيع كي تظهر الذمة السابقة للعميل */
  preserveCurrentBalance?: boolean;
}

/** يحجب الحقول الحسّاسة من قائمة عملاء (الرصيد + سقف الائتمان) لغير المدير/الإدمن مع إمكانية استثناء نقاط البيع والاستقبال. */
export function maskCustomerSensitive<T extends Partial<Customer> & Record<string, unknown>>(row: T, role: string | null | undefined, options?: MaskCustomerOptions): T;
export function maskCustomerSensitive<T extends Partial<Customer> & Record<string, unknown>>(row: T | null, role: string | null | undefined, options?: MaskCustomerOptions): T | null;
export function maskCustomerSensitive<T extends Partial<Customer> & Record<string, unknown>>(row: T | undefined, role: string | null | undefined, options?: MaskCustomerOptions): T | undefined;
export function maskCustomerSensitive<T extends Partial<Customer> & Record<string, unknown>>(
  row: T | null | undefined,
  role: string | null | undefined,
  options?: MaskCustomerOptions,
): T | null | undefined {
  if (row == null) return row;
  if (isElevated(role)) return { ...row };
  return {
    ...row,
    creditLimit: options?.preserveCreditLimit ? (row.creditLimit ?? null) : null,
    currentBalance: options?.preserveCurrentBalance ? (row.currentBalance ?? "0") : "0",
    // getCustomer يُرفق الرصيد الافتتاحيّ (قيد OPENING) لشاشة التعديل — يُحجب كـcurrentBalance تماماً.
    openingBalance: "0",
  } as unknown as T;
}

export interface MaskSupplierOptions {
  /** قرار الرؤية المحسوم عبر canSeeCostForUser(ctx.user) عند توفّر الجلسة. */
  canSeeFinancials?: boolean;
}

/** يحجب الحقول الحسّاسة من قائمة موردين (الرصيد الديناري والدولاري + المصرفية) لغير المخوّلين برؤية التكلفة/المالية. */
export function maskSupplierSensitive<T extends Partial<Supplier> & Record<string, unknown>>(row: T, role: string | null | undefined, options?: MaskSupplierOptions): T;
export function maskSupplierSensitive<T extends Partial<Supplier> & Record<string, unknown>>(row: T | null, role: string | null | undefined, options?: MaskSupplierOptions): T | null;
export function maskSupplierSensitive<T extends Partial<Supplier> & Record<string, unknown>>(row: T | undefined, role: string | null | undefined, options?: MaskSupplierOptions): T | undefined;
export function maskSupplierSensitive<
  T extends Partial<Supplier> & Record<string, unknown>,
>(
  row: T | null | undefined,
  role: string | null | undefined,
  options?: MaskSupplierOptions,
): T | null | undefined {
  if (row == null) return row;
  const allowed =
    options?.canSeeFinancials !== undefined
      ? options.canSeeFinancials
      : isElevated(role);
  if (allowed) return { ...row };
  return {
    ...row,
    currentBalance: "0",
    ...(Object.prototype.hasOwnProperty.call(row, "currentBalanceUsd")
      ? { currentBalanceUsd: "0.00" }
      : {}),
    // getSupplier يُرفق الرصيد الافتتاحيّ (قيد OPENING) لشاشة التعديل — يُحجب كـcurrentBalance تماماً.
    openingBalance: "0",
    iban: null,
    bankName: null,
  } as unknown as T;
}
