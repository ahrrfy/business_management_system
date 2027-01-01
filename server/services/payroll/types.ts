// عقد تحرير بند مسيّر الرواتب (updateItem) — الحقول القابلة للتعديل يدوياً على بند في حالة draft فقط.
export interface UpdateItemInput {
  overtime?: string | null;
  deductions?: string | null;
  manualWageReduction?: string | null;
  note?: string | null;
}

export type PayrollPaymentMethod = "CASH" | "CARD" | "TRANSFER" | "WALLET";

export interface PayrollPaymentInput {
  paymentMethod?: PayrollPaymentMethod;
  paymentDate?: string | null;
  referenceNumber?: string | null;
  cardLastFour?: string | null;
  shiftId?: number | null;
  cashBucket?: "TREASURY" | "DRAWER" | null;
  /** اختيار المالك لفرع صرف مركزي واحد (يُرحّل قيد تسوية INTERBRANCH_CLEARING للموظفين من فروع أخرى). */
  payingBranchId?: number | null;
  itemIds?: number[] | null;
  clientRequestId?: string | null;
}

export interface PayrollReturnInput {
  accountingEventId: number;
  reason: string;
  returnedAt?: string | null;
  paymentMethod?: PayrollPaymentMethod | null;
  referenceNumber?: string | null;
  cardLastFour?: string | null;
  cashBucket?: "TREASURY" | "DRAWER" | null;
  shiftId?: number | null;
}

export type PayrollRemittanceKind = "INCOME_TAX" | "SOCIAL_SECURITY";

export interface CreatePayrollRemittanceInput {
  kind: PayrollRemittanceKind;
  payingBranchId: number;
  amount: string;
  authorityName: string;
  referenceNumber: string;
  supportingDocumentUrl: string;
  clientRequestId: string;
}

export interface PayrollRemittancePaymentInput {
  requestId: number;
  paymentMethod: PayrollPaymentMethod;
  cashBucket?: "TREASURY" | "DRAWER" | null;
  shiftId?: number | null;
  paymentDate?: string | null;
  referenceNumber?: string | null;
  cardLastFour?: string | null;
}

export interface PayrollRemittanceReturnInput {
  returnedAt?: string | null;
  paymentMethod?: PayrollPaymentMethod | null;
  cashBucket?: "TREASURY" | "DRAWER" | null;
  shiftId?: number | null;
  referenceNumber?: string | null;
  cardLastFour?: string | null;
}
