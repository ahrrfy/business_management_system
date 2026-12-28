/* ============================================================================
 * أداة تسوية وتصفية ذمم التوصيل التاريخية العالقة — E3 / R2-10
 *
 * تعالج حالة الإرساليات التاريخية التي تم تحصيل/توريد مبلغ الـ COD فيها عن طريق
 * جهة التوصيل (أو تأكيد تسليمها) دون أن يُقيَّد مقابلها قيد تبرئة ذمّة العميل
 * (`PAYMENT_IN:COURIER_DELIVERY:*` / `REMIT` / `DELIVERY_RECONCILE`) فبقي العميل
 * يظهر «مديناً» في كشوف الذمم رغم سداد الفاتورة للمندوب.
 *
 * - وضع المعاينة (`dryRun: true`): قراءة آمنة تعرض كل عميل وفاتورة وإرسالية عالقة
 *   مع المبلغ المستحق للتسوية.
 * - وضع التنفيذ (`dryRun: false`): محصور بالمالك (`actor.isOwner === true`)،
 *   ينفّذ داخل معاملة ذرية لكل إرسالية بقفل `FOR UPDATE` (الإرسالية ← الفاتورة ← العميل)
 *   ويقيد قيد `Append-Only` متوازن (`Dr DELIVERY_FLOAT / Cr AR`) عبر
 *   `deliveryCustomerCollectionIntent` بمفتاح عدم تكرار `PAYMENT_IN:DELIVERY_RECONCILE:{cnId}`.
 * ========================================================================== */
import { TRPCError } from "@trpc/server";
import { appErrorMessage } from "@shared/errors";
import Decimal from "decimal.js";
import { and, eq, gt, inArray, isNotNull, ne, sql } from "drizzle-orm";
import {
  accountingEntries,
  customers,
  deliveryConsignments,
  deliveryLedgerEntries,
  deliveryParties,
  invoices,
} from "../../../drizzle/schema";
import { requireDb, withTx, type Actor } from "../tx";
import { money, round2, toDbMoney } from "../money";
import {
  adjustCustomerBalance,
  computeInvoiceStatus,
  postEntry,
} from "../ledgerService";
import { logAuditTx } from "../auditService";
import { consignmentCustomerCreditDedupeFilter } from "./consignmentCreditKeys";
import { effectiveDeliveryLedgerEntrySql } from "./legacyLedger";
import { deliveryCustomerCollectionIntent } from "./posting";
import {
  getInvoiceBadDebtWriteOffTotalTx,
  getInvoicesBadDebtWriteOffMapTx,
  invoiceBadDebtWrittenOffSql,
} from "../commissions/badDebtWriteOff";

export interface ReconcileDeliveryArCandidate {
  consignmentId: number;
  consignmentNumber: string;
  partyId: number;
  partyName: string;
  branchId: number;
  invoiceId: number;
  invoiceNumber: string;
  invoiceStatus: string;
  customerId: number;
  customerName: string;
  customerPhone: string | null;
  codAmount: string;
  collectedEvidence: string;
  alreadyCreditedAr: string;
  invoiceRemaining: string;
  reconcileAmount: string;
  consignmentStatus: string;
  parcelStatus: string;
}

export interface ReconcileDeliveryArResult {
  dryRun: boolean;
  candidates: ReconcileDeliveryArCandidate[];
  appliedCount: number;
  skippedCount: number;
  customerCount: number;
  totalReconcileAmount: string;
}

export function computeMissingDeliveryArCredit(input: {
  codAmount: string | number | Decimal;
  counterSettledAmount: string | number | Decimal;
  collectedAmount: string | number | Decimal;
  ledgerCollectedOrShortfall: string | number | Decimal;
  alreadyCreditedAr: string | number | Decimal;
  invoiceRemaining: string | number | Decimal;
}): Decimal {
  const netCodCap = Decimal.max(
    0,
    money(input.codAmount).minus(money(input.counterSettledAmount)),
  );
  const collectedEvidence = Decimal.min(
    netCodCap,
    Decimal.max(
      money(input.collectedAmount),
      money(input.ledgerCollectedOrShortfall),
    ),
  );
  const missingAgainstEvidence = Decimal.max(
    0,
    collectedEvidence.minus(money(input.alreadyCreditedAr)),
  );
  return round2(
    Decimal.min(Decimal.max(0, money(input.invoiceRemaining)), missingAgainstEvidence),
  );
}

export async function reconcileDeliveryCustomerAr(
  input: {
    dryRun?: boolean;
    branchId?: number | null;
    customerId?: number | null;
    consignmentIds?: number[];
    reason?: string;
  },
  actor: Actor & { isOwner?: boolean },
): Promise<ReconcileDeliveryArResult> {
  const dryRun = input.dryRun !== false;
  if (!actor.isOwner) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: appErrorMessage({
        what: "أداة تسوية ديون التوصيل العالقة محصورة بالمالك فقط",
        why: "تصفية فروقات الذمم التاريخية تعدّل أرصدة العملاء وتقيد تسويات محاسبية مباشرة.",
        doThis: "اطلب من المالك مراجعة المعاينة وتنفيذ التسوية من حسابه.",
      }),
    });
  }
  const reason = input.reason?.trim() || "تسوية ذمم عملاء لفواتير مستحصلة عبر التوصيل (E3)";
  if (!dryRun && reason.length < 5) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "سبب تنفيذ التسوية قصير جداً",
        why: "توثيق سبب تسوية ذمم التوصيل مطلوب في سجل التدقيق.",
        doThis: "اكتب سبباً واضحاً لا يقل عن ٥ أحرف ثم أعد التنفيذ.",
      }),
    });
  }

  const db = requireDb();
  const conds = [
    isNotNull(deliveryConsignments.invoiceId),
    isNotNull(invoices.customerId),
    gt(deliveryConsignments.codAmount, "0"),
    ne(deliveryConsignments.status, "CANCELLED"),
    ne(deliveryConsignments.status, "RETURNED"),
    sql`${invoices.status} IN ('PENDING', 'PARTIALLY_PAID', 'CONFIRMED')`,
    sql`GREATEST(0, COALESCE(${invoices.total}, 0) - COALESCE(${invoices.paidAmount}, 0) - COALESCE(${invoices.returnedTotal}, 0) - ${invoiceBadDebtWrittenOffSql(invoices.id)}) > 0`,
    sql`(${deliveryConsignments.status} IN ('DELIVERED', 'PARTIAL') OR ${deliveryConsignments.moneyStatus} IN ('SETTLED', 'PARTIAL') OR ${deliveryConsignments.parcelStatus} = 'DELIVERED' OR COALESCE(${deliveryConsignments.collectedAmount}, 0) > 0)`,
  ];
  if (input.branchId != null) {
    conds.push(eq(deliveryConsignments.branchId, input.branchId));
  }
  if (input.customerId != null) {
    conds.push(eq(invoices.customerId, input.customerId));
  }
  if (input.consignmentIds && input.consignmentIds.length > 0) {
    conds.push(inArray(deliveryConsignments.id, input.consignmentIds));
  }

  const rows = await db
    .select({
      consignmentId: deliveryConsignments.id,
      consignmentNumber: deliveryConsignments.consignmentNumber,
      partyId: deliveryConsignments.partyId,
      partyName: deliveryParties.name,
      branchId: deliveryConsignments.branchId,
      codAmount: deliveryConsignments.codAmount,
      collectedAmount: deliveryConsignments.collectedAmount,
      counterSettledAmount: deliveryConsignments.counterSettledAmount,
      consignmentStatus: deliveryConsignments.status,
      parcelStatus: deliveryConsignments.parcelStatus,
      invoiceId: invoices.id,
      invoiceNumber: invoices.invoiceNumber,
      invoiceStatus: invoices.status,
      invoiceTotal: invoices.total,
      invoicePaid: invoices.paidAmount,
      invoiceReturned: invoices.returnedTotal,
      customerId: customers.id,
      customerName: customers.name,
      customerPhone: customers.phone,
    })
    .from(deliveryConsignments)
    .innerJoin(invoices, eq(invoices.id, deliveryConsignments.invoiceId))
    .innerJoin(customers, eq(customers.id, invoices.customerId))
    .leftJoin(deliveryParties, eq(deliveryParties.id, deliveryConsignments.partyId))
    .where(and(...conds))
    .limit(500);

  const badDebtMap = await getInvoicesBadDebtWriteOffMapTx(
    db,
    rows.map((r) => Number(r.invoiceId)),
  );
  const candidates: ReconcileDeliveryArCandidate[] = [];

  for (const r of rows) {
    const cnId = Number(r.consignmentId);
    const invId = Number(r.invoiceId);
    const invBadDebt = badDebtMap.get(invId) ?? money(0);
    const invRemaining = round2(
      Decimal.max(
        0,
        money(r.invoiceTotal)
          .minus(money(r.invoicePaid ?? 0))
          .minus(money(r.invoiceReturned ?? 0))
          .minus(invBadDebt),
      ),
    );
    if (invRemaining.lte(0)) continue;

    const [ledgerAgg] = await db
      .select({
        netCustody: sql<string>`GREATEST(0, COALESCE(SUM(CASE WHEN ${deliveryLedgerEntries.entryType} IN ('COD_COLLECTED', 'SHORTFALL_ASSIGNED') THEN ${deliveryLedgerEntries.amount} WHEN ${deliveryLedgerEntries.entryType} = 'COD_RETURNED' OR (${deliveryLedgerEntries.entryType} = 'SHORTFALL_SETTLED' AND ${deliveryLedgerEntries.eventKey} LIKE '%:UNDO:%') THEN -${deliveryLedgerEntries.amount} ELSE 0 END), 0))`,
        remittedOrWrittenOff: sql<string>`GREATEST(0, COALESCE(SUM(CASE WHEN ${deliveryLedgerEntries.entryType} IN ('COD_REMITTED', 'COD_WRITTEN_OFF') THEN ${deliveryLedgerEntries.amount} ELSE 0 END), 0))`,
      })
      .from(deliveryLedgerEntries)
      .where(
        and(
          eq(deliveryLedgerEntries.consignmentId, cnId),
          effectiveDeliveryLedgerEntrySql(),
        ),
      );

    const ledgerEvidence = Decimal.max(
      money(ledgerAgg?.netCustody ?? "0"),
      money(ledgerAgg?.remittedOrWrittenOff ?? "0"),
    );

    const [creditedAgg] = await db
      .select({
        credited: sql<string>`COALESCE(SUM(${accountingEntries.amount}), 0)`,
      })
      .from(accountingEntries)
      .where(
        and(
          eq(accountingEntries.entryType, "PAYMENT_IN"),
          consignmentCustomerCreditDedupeFilter(cnId, {
            invoiceId: invId,
            includeFulfillmentCharges: true,
            includeExcess: true,
          }),
        ),
      );

    const reconcileAmt = computeMissingDeliveryArCredit({
      codAmount: r.codAmount,
      counterSettledAmount: r.counterSettledAmount ?? "0",
      collectedAmount: r.collectedAmount ?? "0",
      ledgerCollectedOrShortfall: ledgerEvidence,
      alreadyCreditedAr: creditedAgg?.credited ?? "0",
      invoiceRemaining: invRemaining,
    });
    if (reconcileAmt.lte(0)) continue;

    const netCodCap = Decimal.max(
      0,
      money(r.codAmount).minus(money(r.counterSettledAmount ?? 0)),
    );
    const evidence = Decimal.min(
      netCodCap,
      Decimal.max(money(r.collectedAmount ?? 0), ledgerEvidence),
    );

    candidates.push({
      consignmentId: cnId,
      consignmentNumber: r.consignmentNumber,
      partyId: Number(r.partyId),
      partyName: r.partyName ?? `#${r.partyId}`,
      branchId: Number(r.branchId),
      invoiceId: invId,
      invoiceNumber: r.invoiceNumber,
      invoiceStatus: r.invoiceStatus,
      customerId: Number(r.customerId),
      customerName: r.customerName,
      customerPhone: r.customerPhone ?? null,
      codAmount: toDbMoney(money(r.codAmount)),
      collectedEvidence: toDbMoney(evidence),
      alreadyCreditedAr: toDbMoney(money(creditedAgg?.credited ?? 0)),
      invoiceRemaining: toDbMoney(invRemaining),
      reconcileAmount: toDbMoney(reconcileAmt),
      consignmentStatus: r.consignmentStatus,
      parcelStatus: r.parcelStatus,
    });
  }

  let appliedCount = 0;
  let skippedCount = 0;
  const appliedCandidates: ReconcileDeliveryArCandidate[] = [];

  if (!dryRun) {
    for (const item of candidates) {
      const applied = await withTx(async (tx) => {
        // ترتيب قفل ثابت: deliveryConsignments -> invoices -> customers
        const [cn] = await tx
          .select()
          .from(deliveryConsignments)
          .where(eq(deliveryConsignments.id, item.consignmentId))
          .for("update")
          .limit(1);
        if (!cn || cn.invoiceId == null || cn.status === "CANCELLED" || cn.status === "RETURNED") {
          return false;
        }
        const [inv] = await tx
          .select()
          .from(invoices)
          .where(eq(invoices.id, Number(cn.invoiceId)))
          .for("update")
          .limit(1);
        if (!inv || inv.customerId == null) return false;

        const [cust] = await tx
          .select({ id: customers.id })
          .from(customers)
          .where(eq(customers.id, Number(inv.customerId)))
          .for("update")
          .limit(1);
        if (!cust) return false;

        const invBadDebt = await getInvoiceBadDebtWriteOffTotalTx(tx, Number(inv.id));
        const invRem = round2(
          Decimal.max(
            0,
            money(inv.total)
              .minus(money(inv.paidAmount ?? 0))
              .minus(money(inv.returnedTotal ?? 0))
              .minus(invBadDebt),
          ),
        );
        if (invRem.lte(0)) return false;

        const [ledgerAgg] = await tx
          .select({
            netCustody: sql<string>`GREATEST(0, COALESCE(SUM(CASE WHEN ${deliveryLedgerEntries.entryType} IN ('COD_COLLECTED', 'SHORTFALL_ASSIGNED') THEN ${deliveryLedgerEntries.amount} WHEN ${deliveryLedgerEntries.entryType} = 'COD_RETURNED' OR (${deliveryLedgerEntries.entryType} = 'SHORTFALL_SETTLED' AND ${deliveryLedgerEntries.eventKey} LIKE '%:UNDO:%') THEN -${deliveryLedgerEntries.amount} ELSE 0 END), 0))`,
            remittedOrWrittenOff: sql<string>`GREATEST(0, COALESCE(SUM(CASE WHEN ${deliveryLedgerEntries.entryType} IN ('COD_REMITTED', 'COD_WRITTEN_OFF') THEN ${deliveryLedgerEntries.amount} ELSE 0 END), 0))`,
          })
          .from(deliveryLedgerEntries)
          .where(
            and(
              eq(deliveryLedgerEntries.consignmentId, Number(cn.id)),
              effectiveDeliveryLedgerEntrySql(),
            ),
          );

        const ledgerEvidence = Decimal.max(
          money(ledgerAgg?.netCustody ?? "0"),
          money(ledgerAgg?.remittedOrWrittenOff ?? "0"),
        );

        const [creditedAgg] = await tx
          .select({
            credited: sql<string>`COALESCE(SUM(${accountingEntries.amount}), 0)`,
          })
          .from(accountingEntries)
          .where(
            and(
              eq(accountingEntries.entryType, "PAYMENT_IN"),
              consignmentCustomerCreditDedupeFilter(Number(cn.id), {
                invoiceId: Number(inv.id),
                includeFulfillmentCharges: true,
                includeExcess: true,
              }),
            ),
          );

        const delta = computeMissingDeliveryArCredit({
          codAmount: cn.codAmount,
          counterSettledAmount: cn.counterSettledAmount ?? "0",
          collectedAmount: cn.collectedAmount ?? "0",
          ledgerCollectedOrShortfall: ledgerEvidence,
          alreadyCreditedAr: creditedAgg?.credited ?? "0",
          invoiceRemaining: invRem,
        });
        if (delta.lte(0)) return false;

        const [priorReconcileRow] = await tx
          .select({ c: sql<number>`COUNT(*)` })
          .from(accountingEntries)
          .where(
            and(
              eq(accountingEntries.entryType, "PAYMENT_IN"),
              sql`(${accountingEntries.dedupeKey} = ${`PAYMENT_IN:DELIVERY_RECONCILE:${cn.id}`} OR ${accountingEntries.dedupeKey} LIKE ${`PAYMENT_IN:DELIVERY_RECONCILE:${cn.id}:R%`})`,
            ),
          );
        const priorReconcileCount = Number(priorReconcileRow?.c ?? 0);
        const reconcileDedupeKey =
          priorReconcileCount === 0
            ? `PAYMENT_IN:DELIVERY_RECONCILE:${cn.id}`
            : `PAYMENT_IN:DELIVERY_RECONCILE:${cn.id}:R${priorReconcileCount + 1}`;

        await postEntry(tx, {
          entryType: "PAYMENT_IN",
          postingIntent: deliveryCustomerCollectionIntent(delta),
          dedupeKey: reconcileDedupeKey,
          branchId: Number(cn.branchId),
          invoiceId: Number(inv.id),
          customerId: Number(inv.customerId),
          deliveryPartyId: Number(cn.partyId),
          amount: delta,
          notes: `تسوية ذمة عميل لإرسالية مستحصلة ${cn.consignmentNumber} — ${reason}`,
        });

        const nextPaid = round2(money(inv.paidAmount ?? 0).plus(delta));
        await tx
          .update(invoices)
          .set({
            paidAmount: toDbMoney(nextPaid),
            status: computeInvoiceStatus(
              String(inv.total),
              toDbMoney(nextPaid),
              String(inv.returnedTotal ?? "0"),
            ),
            paymentDate: inv.paymentDate ?? new Date(),
            paymentMethod: sql`COALESCE(${invoices.paymentMethod}, 'CASH')`,
          })
          .where(eq(invoices.id, Number(inv.id)));

        await adjustCustomerBalance(tx, Number(inv.customerId), delta.neg());

        await logAuditTx(
          tx,
          { userId: actor.userId, branchId: Number(cn.branchId) },
          {
            action: "delivery.reconcileCustomerAr",
            entityType: "deliveryConsignment",
            entityId: Number(cn.id),
            branchId: Number(cn.branchId),
            newValue: {
              consignmentNumber: cn.consignmentNumber,
              invoiceId: Number(inv.id),
              invoiceNumber: inv.invoiceNumber,
              customerId: Number(inv.customerId),
              reconciledAmount: toDbMoney(delta),
              reason,
            },
          },
        );
        return true;
      });
      if (applied) {
        appliedCount++;
        appliedCandidates.push(item);
      } else {
        skippedCount++;
      }
    }
  }

  const finalList = dryRun ? candidates : appliedCandidates;
  const distinctCustomers = new Set(finalList.map((c) => c.customerId));
  const totalAmount = finalList.reduce(
    (acc, c) => round2(acc.plus(money(c.reconcileAmount))),
    new Decimal(0),
  );

  return {
    dryRun,
    candidates: finalList,
    appliedCount,
    skippedCount,
    customerCount: distinctCustomers.size,
    totalReconcileAmount: toDbMoney(totalAmount),
  };
}
