/**
 * الحالة المشتركة لرد المال بين منفذ PAID_AMOUNT ومنفذ CUSTOMER_BALANCE.
 */
import Decimal from "decimal.js";

import type { ReversalRun } from "../types";

export const REFUND_STATE_KEY = "refund";

export interface DeferredRefundLeg {
  receiptId: number;
  voucherNumber: string | null;
  method: string;
  amount: Decimal;
}

export interface RefundRunState {
  /** ما خرج فعلا الان (نقد/بطاقة). */
  materialized: Decimal;
  /** ما بقي بانتظار اعتماد سند غير نقدي - الحقول المفردة متسقة مع الرافد الاول للتوافق الخلفي. */
  deferred: { amount: Decimal; receiptId: number | null; method: string } | null;
  /** جميع روافد الاسترداد المؤجلة المرتبطة بسندات صرف معلقة. */
  deferredLegs: DeferredRefundLeg[];
  refundReceiptId: number | null;
  pendingVoucherNumber: string | null;
}

export function writeRefundState(run: ReversalRun, state: RefundRunState): void {
  run.state.set(REFUND_STATE_KEY, state);
}

export function readRefundState(run: ReversalRun): RefundRunState {
  const state = run.state.get(REFUND_STATE_KEY) as RefundRunState | undefined;
  return (
    state ?? {
      materialized: new Decimal(0),
      deferred: null,
      deferredLegs: [],
      refundReceiptId: null,
      pendingVoucherNumber: null,
    }
  );
}
