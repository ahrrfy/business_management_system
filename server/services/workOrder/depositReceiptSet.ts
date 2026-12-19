import { and, asc, eq, inArray, isNull, like, notLike, or } from "drizzle-orm";
import { TRPCError } from "@trpc/server";
import Decimal from "decimal.js";
import { accountingEntries, receipts } from "../../../drizzle/schema";
import { appErrorMessage } from "@shared/errors";
import type { Tx } from "../../db";
import { money, round2 } from "../money";

type Source = { id: number; branchId?: number; depositReceiptId?: number | null };

export interface WorkOrderDepositReceiptBalance {
  receipt: typeof receipts.$inferSelect;
  remainingAmount: string;
}

/**
 * إرجاع إيصالات عربون أمر الشغل مع الرصيد المتبقّي الفعلي لكل إيصال بعد طرح أي ردود عربون جزئية
 * (`WO_DEPOSIT_REFUND:${orderId}:${sourceReceiptId}`) — يمنع ردّ نفس العربون مرتين عند الإلغاء.
 */
export async function loadWorkOrderDepositReceiptBalances(
  tx: Tx,
  order: Source,
  expected?: string,
  options: { lock?: boolean } = {},
): Promise<WorkOrderDepositReceiptBalance[]> {
  const entries = await tx
    .select({ receiptId: accountingEntries.receiptId })
    .from(accountingEntries)
    .where(
      and(
        eq(accountingEntries.entryType, "PAYMENT_IN"),
        eq(accountingEntries.notes, `[WO_DEPOSIT:${order.id}]`),
      ),
    );
  const carryoverEntries = await tx
    .select({ receiptId: accountingEntries.receiptId, amount: accountingEntries.amount })
    .from(accountingEntries)
    .where(
      and(
        eq(accountingEntries.entryType, "ADJUST"),
        like(accountingEntries.dedupeKey, `WO_REISSUE_DEPOSIT_CARRYOVER:${order.id}:%`),
      ),
    );
  const carryoverByReceiptId = new Map<number, Decimal>();
  for (const ce of carryoverEntries) {
    if (ce.receiptId == null) continue;
    const rid = Number(ce.receiptId);
    carryoverByReceiptId.set(
      rid,
      round2((carryoverByReceiptId.get(rid) ?? money(0)).plus(money(ce.amount ?? "0"))),
    );
  }
  const ids = new Set(entries.flatMap((r) => (r.receiptId == null ? [] : [Number(r.receiptId)])));
  for (const rid of Array.from(carryoverByReceiptId.keys())) ids.add(rid);
  if (order.depositReceiptId != null) ids.add(Number(order.depositReceiptId));
  if ((ids.size === 0 || (order.depositReceiptId == null && carryoverByReceiptId.size === 0)) && expected != null && money(expected).eq(0)) {
    return [];
  }
  const source = tx
    .select()
    .from(receipts)
    .where(
      ids.size
        ? inArray(receipts.id, Array.from(ids))
        : and(
            eq(receipts.workOrderId, order.id),
            eq(receipts.direction, "IN"),
            eq(receipts.status, "COMPLETED"),
            eq(receipts.approvalStatus, "APPROVED"),
            or(isNull(receipts.referenceNumber), notLike(receipts.referenceNumber, "DLV-FEE-%")),
          ),
    );
  const ordered = source.orderBy(asc(receipts.id));
  const rows = await (options.lock === false ? ordered : ordered.for("update"));
  const result = ids.size ? rows : rows.slice(0, 1);

  // احتساب أي ردود عربون جزئية مكتملة أو معلّقة باعتماد (أو مسوّاة نقداً بديلاً) ومرتبطة بهذه الإيصالات
  const partialRefundRows = await tx
    .select({
      amount: receipts.amount,
      status: receipts.status,
      internalNote: receipts.internalNote,
    })
    .from(receipts)
    .where(
      and(
        eq(receipts.workOrderId, order.id),
        eq(receipts.direction, "OUT"),
        or(
          inArray(receipts.status, ["COMPLETED", "PENDING"]),
          and(
            eq(receipts.status, "FAILED"),
            or(
              eq(receipts.approvalStatus, "REJECTED"),
              like(receipts.internalNote, "%:REPLACED_BY:%"),
            ),
          ),
        ),
        or(
          like(receipts.internalNote, `WO_DEPOSIT_REFUND:${order.id}:%`),
          like(receipts.internalNote, `WORK_ORDER_CUSTOMER_REFUND:DIRECT:${order.id}:%`),
        ),
      ),
    );
  const refundedBySourceId = new Map<number, Decimal>();
  const prefixDirect = `WO_DEPOSIT_REFUND:${order.id}:`;
  const prefixPendingDirect = `WORK_ORDER_CUSTOMER_REFUND:DIRECT:${order.id}:`;
  for (const pr of partialRefundRows) {
    const note = String(pr.internalNote ?? "");
    const matchedPrefix = note.startsWith(prefixDirect)
      ? prefixDirect
      : note.startsWith(prefixPendingDirect)
        ? prefixPendingDirect
        : null;
    if (!matchedPrefix) continue;
    const sourceId = Number(note.slice(matchedPrefix.length).split(":")[0]);
    if (!Number.isInteger(sourceId) || sourceId <= 0) continue;
    refundedBySourceId.set(
      sourceId,
      round2((refundedBySourceId.get(sourceId) ?? money(0)).plus(money(pr.amount))),
    );
  }

  const balanced: WorkOrderDepositReceiptBalance[] = result.map((r) => {
    const rid = Number(r.id);
    const carriedAmt = carryoverByReceiptId.get(rid);
    const grossForOrder =
      carriedAmt != null && r.workOrderId !== order.id
        ? round2(Decimal.min(money(r.amount), carriedAmt))
        : money(r.amount);
    const refunded = refundedBySourceId.get(rid) ?? money(0);
    const rem = round2(Decimal.max(0, grossForOrder.minus(refunded)));
    return { receipt: r, remainingAmount: rem.toFixed(2) };
  });

  if (
    expected != null &&
    (!round2(balanced.reduce((sum, b) => sum.plus(money(b.remainingAmount)), money(0))).eq(money(expected)) ||
      balanced.some(
        ({ receipt: r }) =>
          r.direction !== "IN" ||
          r.status !== "COMPLETED" ||
          r.approvalStatus !== "APPROVED" ||
          (r.workOrderId !== order.id && !carryoverByReceiptId.has(Number(r.id))) ||
          (order.branchId != null && Number(r.branchId) !== Number(order.branchId)),
      ))
  ) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: appErrorMessage({
        what: "عربون أمر الشغل لا يطابق إيصالاته",
        why: "مجموع إيصالات القبض المنفذة المعتمدة بعد طرح الردود الجزئية لا يساوي العربون المباشر أو يخص مصدراً آخر",
        doThis: "راجع إيصالات عربون الطلب قبل التسليم أو الإلغاء",
      }),
    });
  }
  return balanced;
}

/** Real creation-deposit receipts, with the historical anchor retained; delivery and fee receipts are excluded. */
export async function loadWorkOrderDepositReceiptSet(
  tx: Tx,
  order: Source,
  expected?: string,
  options: { lock?: boolean } = {},
) {
  const balances = await loadWorkOrderDepositReceiptBalances(tx, order, expected, options);
  return balances.filter((b) => money(b.remainingAmount).gt(0)).map((b) => b.receipt);
}
