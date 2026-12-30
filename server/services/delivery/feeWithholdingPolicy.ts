import { TRPCError } from "@trpc/server";
import { appErrorMessage } from "@shared/errors";
import type Decimal from "decimal.js";

/**
 * A commission replaces the whole fee; it cannot be split to fit remaining COD.
 * When COD capacity is smaller than an indivisible commission (`quotedCash < due && quotedCash > capacity`),
 * return `false` so the batch defers the commission to `FEE_EARNED` payable instead of hard-failing.
 */
export function canWithholdFeeWithinCapacity(
  due: Decimal,
  quotedCash: Decimal,
  capacity: Decimal,
): boolean {
  if (due.lte(0) || quotedCash.lte(0) || capacity.lte(0)) return false;
  if (quotedCash.lt(due) && quotedCash.gt(capacity)) return false;
  return true;
}

export function assertFeeWithholdingCapacity(
  due: Decimal,
  quotedCash: Decimal,
  capacity: Decimal,
): void {
  if (quotedCash.lt(due) && quotedCash.gt(capacity)) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: appErrorMessage({
        what: "تعذر حسم عمولة التوصيل",
        why: "المبلغ المورد لا يغطي عمولة الإرسالية كاملة",
        doThis:
          "ورّد مبلغاً يغطي العمولة أو سوّ الأجرة بسندها المستقل قبل التوريد",
      }),
    });
  }
}
