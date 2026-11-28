// أدوات مشتركة خاصة بحزمة الشراء (يستهلكها order/receive) — غير مُصدَّرة من البرميل purchaseService.ts.
import { TRPCError } from "@trpc/server";
import { appErrorMessage } from "@shared/errors";
import Decimal from "decimal.js";
import { and, eq, like, sql } from "drizzle-orm";
import { accountingEntries, receipts } from "../../../drizzle/schema";
import type { Tx } from "../../db";
import { supplierApEffectSql } from "../ledger/supplierApEffect";
import { money } from "../money";
import type { Actor } from "../tx";

/** عزل الفرع (قرار المالك ١٢/٨: عزل مدير الفرع): المالك/الأدمن فقط يعبُران (owner مُطبَّع ⇒ admin)؛
 *  المدير مقيَّدٌ بفرعه على أوامر الشراء. */
export function assertPurchaseBranch(po: { branchId: number | string }, actor: Actor & { role?: string }) {
  const elevated = actor.role === "admin" || actor.isOwner === true;
  if (elevated) return;
  if (!actor.branchId || !Number.isFinite(actor.branchId) || Number(po.branchId) !== actor.branchId) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: appErrorMessage({
        what: "تعذر تنفيذ العملية على مستند المشتريات",
        why: !actor.branchId || !Number.isFinite(actor.branchId)
          ? "لا يوجد فرع مسند لهذا المستخدم في الجلسة الحالية"
          : "المستند يتبع فرعا اخر غير مسند لحسابك",
        doThis: "اعمل ضمن فرعك المسند او اطلب التنفيذ من الادارة العامة",
      }),
    });
  }
}

/** رصيد أمر الشراء الحقيقي بعد الاستلامات والمرتجعات والمدفوعات والعكس. */
export async function purchaseOrderPayableBalanceTx(tx: Tx, purchaseOrderId: number): Promise<Decimal> {
  const apEffect = supplierApEffectSql(
    {
      entryType: accountingEntries.entryType,
      amount: accountingEntries.amount,
      liabilityAccount: accountingEntries.purchaseLiabilityAccount,
      dedupeKey: accountingEntries.dedupeKey,
    },
    { includeOpening: false },
  );
  const [row] = await tx
    .select({
      balance: sql<string>`COALESCE(SUM(${apEffect}), 0)`,
    })
    .from(accountingEntries)
    .where(and(
      eq(accountingEntries.purchaseOrderId, purchaseOrderId),
      sql`${accountingEntries.supplierId} IS NOT NULL`,
    ));
  return money(row?.balance ?? "0");
}

/**
 * يجمّد مسار حساب أمر CASH عبر عمره كله. الطلبات القديمة رحّلت PURCHASE إلى AP؛
 * إبقاؤها على AP يمنع أن يُعتمد طلب قديم على clearing جديد. الأمر الجديد (لا قيود بعد)
 * أو الذي بدأ فعلاً بملف clearing يستعمل OTHER_LIABILITY ولا يمسّ ذمة المورد.
 */
export async function purchaseCashSettlementUsesClearingTx(
  tx: Tx,
  purchaseOrderId: number,
): Promise<boolean> {
  const rows = await tx
    .select({ liabilityAccount: accountingEntries.purchaseLiabilityAccount })
    .from(accountingEntries)
    .where(
      and(
        eq(accountingEntries.purchaseOrderId, purchaseOrderId),
        eq(accountingEntries.entryType, "PURCHASE"),
      ),
    );
  if (rows.length === 0) return true;
  const hasCashClearing = rows.some(
    (row) => row.liabilityAccount === "CASH_CLEARING",
  );
  const hasLegacyAp = rows.some(
    (row) => row.liabilityAccount !== "CASH_CLEARING",
  );
  if (hasCashClearing && hasLegacyAp) {
    throw new TRPCError({
      code: "CONFLICT",
      message:
        "أمر الشراء النقدي يجمع قيود AP وتسوية نقدية؛ أوقف الحركة وراجع التدقيق المالي",
    });
  }
  return hasCashClearing;
}

/** مبالغ طلبات صرف المورد المعلّقة المحجوزة لنفس الأمر، ولا أثر نقدي لها بعد. */
export async function pendingPurchaseSupplierPaymentsTx(tx: Tx, poNumber: string): Promise<Decimal> {
  const [row] = await tx
    .select({ amount: sql<string>`COALESCE(SUM(${receipts.amount}), 0)` })
    .from(receipts)
    .where(and(
      eq(receipts.direction, "OUT"),
      eq(receipts.status, "PENDING"),
      eq(receipts.approvalStatus, "PENDING_APPROVAL"),
      like(receipts.referenceNumber, `PO-PAY-${poNumber}-%`),
    ));
  return money(row?.amount ?? "0");
}
