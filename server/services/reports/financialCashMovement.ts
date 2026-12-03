import { sql } from "drizzle-orm";

/** A neutral journal on this receipt or its documented receipt pair identifies internal custody. */
export function internalCashMovementSql() {
  return sql`(
    EXISTS (
      SELECT 1 FROM accountingEntries internalEntry
      WHERE internalEntry.receiptId = r.id
        AND internalEntry.entryType IN ('SHIFT_FLOAT_OUT','CASH_HANDOVER','CASH_TRANSFER_OUT','CASH_TRANSFER_IN')
    )
    OR (
      r.referenceNumber IS NOT NULL
      AND r.voucherNumber IS NULL
      AND r.invoiceId IS NULL
      AND r.workOrderId IS NULL
      AND EXISTS (
        SELECT 1 FROM receipts internalReceipt
        INNER JOIN accountingEntries internalEntry ON internalEntry.receiptId = internalReceipt.id
        WHERE internalReceipt.paymentMethod = r.paymentMethod
          AND internalReceipt.referenceNumber = r.referenceNumber
          AND internalReceipt.amount = r.amount
          AND internalReceipt.direction <> r.direction
          AND internalEntry.entryType IN ('SHIFT_FLOAT_OUT','CASH_HANDOVER','CASH_TRANSFER_OUT','CASH_TRANSFER_IN')
      )
    )
  )`;
}
