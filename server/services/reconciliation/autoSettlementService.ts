import { activeDeliveryInvoiceIdsTx } from "../delivery/guards";
import { syncInvoiceSadaqahInTx } from "../zakatSadaqah/invoiceHook";
import { loadRefundCaps } from "../returns/refundCaps";
import {
  applyCustomerHistoricalCreditTx,
  applyCustomerReceiptCreditTx,
  clearCustomerCreditInterbranchTx,
  computeCustomerBranchScopeTx,
  customerReceiptCreditTotalTx,
} from "../customerReceiptSettlement";
import { hasActiveInstallmentPlanAfterInvoiceLockTx } from "../installment/guards";
import { consumeRetainedSupplierBookExcessTx } from "../purchase/supplierBookSettlement";
/**
 * خدمة التسوية التلقائية والمطابقة الذكية لذمم العملاء والموردين (FIFO Auto-Settlement).
 *
 * تغلق الفجوة المحاسبية بين كشف الحساب (الذي يظهر الرصيد صفر بعد سداد بسند قبض عام)
 * وبين أعمار الذمم وحالة الفواتير (التي كانت تظل معلقة وغير مسددة لغياب التخصيص التلقائي).
 */
import { and, asc, eq, inArray, or, sql } from "drizzle-orm";
import type { Tx } from "../../db";
import {
  accountingEntries,
  customers,
  deliveryConsignments,
  deliveryLedgerEntries,
  invoices,
  purchaseOrders,
  suppliers,
} from "../../../drizzle/schema";
import { consignmentCustomerCreditDedupeFilter } from "../delivery/consignmentCreditKeys";
import { isDeadInvoice } from "@shared/predicates";
import { openBalanceExpr } from "@shared/predicates/openBalance";
import { adjustCustomerBalance, computeInvoiceStatus, postEntry } from "../ledgerService";
import { deliveryCustomerCollectionIntent } from "../delivery/posting";
import Decimal from "decimal.js";
import { money, round2, toDbMoney } from "../money";
import { logAuditTx } from "../auditService";
import type { Actor } from "../tx";

export interface AutoSettleCustomerResult {
  customerId: number;
  customerName: string;
  settledInvoicesCount: number;
  partiallySettledInvoicesCount: number;
  totalSettledAmount: string;
  remainingOpenDebt: string;
  settledInvoiceNumbers: string[];
}

export interface AutoSettleSupplierResult {
  supplierId: number;
  supplierName: string;
  settledOrdersCount: number;
  partiallySettledOrdersCount: number;
  totalSettledAmount: string;
  remainingOpenDebt: string;
  settledOrderNumbers: string[];
}

/** A native invoice's allocations own its PO projection; FIFO must never guess it. */
function withoutNativeSupplierInvoice() {
  return sql`NOT EXISTS (
    SELECT 1 FROM supplierInvoices si
    WHERE si.liabilityClass = 'NATIVE_AP'
      AND (
        si.legacyPurchaseOrderId = ${purchaseOrders.id}
        OR EXISTS (
          SELECT 1 FROM supplierInvoiceLines sil
          INNER JOIN purchaseOrderRevisionItems pori ON pori.id = sil.purchaseOrderRevisionItemId
          INNER JOIN purchaseOrderRevisions por ON por.id = pori.revisionId
          WHERE sil.supplierInvoiceId = si.id AND por.purchaseOrderId = ${purchaseOrders.id}
        )
        OR EXISTS (
          SELECT 1 FROM supplierInvoiceMatchRuns simr
          INNER JOIN supplierInvoiceMatchAllocations sima ON sima.matchRunId = simr.id
          INNER JOIN goodsReceiptItems gri ON gri.id = sima.goodsReceiptItemId
          INNER JOIN purchaseOrderItems poi ON poi.id = gri.purchaseOrderItemId
          WHERE simr.supplierInvoiceId = si.id AND poi.purchaseOrderId = ${purchaseOrders.id}
        )
      )
  )`;
}

/**
 * تسوية فواتير عميل تلقائياً بنظام FIFO مع أي رصيد دائن أو سداد غير مخصص.
 * - إذا كان رصيد العميل <= 0: يتم إقفال جميع فواتيره المفتوحة كـ PAID.
 * - إذا كان رصيد العميل > 0: يتم تخصيص الفائض (مجموع الفواتير المفتوحة - الرصيد) على أقدم الفواتير.
 */
export async function autoSettleCustomerAccountTx(
  tx: Tx,
  customerId: number,
  actor: Actor,
  options?: { excludeInvoiceIds?: number[]; branchId?: number },
): Promise<AutoSettleCustomerResult> {
  const scopedBranchId =
    options?.branchId != null &&
    Number.isSafeInteger(options.branchId) &&
    options.branchId > 0
      ? options.branchId
      : undefined;

  // 1) قفل الفواتير المفتوحة أولاً بترتيب معرفاتها (invoices -> customers)
  // لمنع تعارض الأقفال التبادلي (ABBA deadlock) مع مسارات سداد الفواتير وسندات القبض المخصصة
  const openInvoices = await tx
    .select()
    .from(invoices)
    .where(
      and(
        eq(invoices.customerId, customerId),
        sql`${invoices.status} IN ('PENDING', 'PARTIALLY_PAID')`,
        ...(scopedBranchId != null ? [eq(invoices.branchId, scopedBranchId)] : []),
      ),
    )
    .orderBy(asc(invoices.id))
    .for("update");

  // 2) قفل سجل العميل ثانياً
  const [cust] = await tx
    .select()
    .from(customers)
    .where(eq(customers.id, customerId))
    .for("update");

  if (!cust) {
    throw new Error(`العميل #${customerId} غير موجود`);
  }

  if (openInvoices.length === 0) {
    return {
      customerId,
      customerName: cust.name,
      settledInvoicesCount: 0,
      partiallySettledInvoicesCount: 0,
      totalSettledAmount: "0.00",
      remainingOpenDebt: "0.00",
      settledInvoiceNumbers: [],
    };
  }

  let settledCount = 0;
  let partiallySettledCount = 0;
  let totalSettled = money(0);
  const settledInvoiceNumbers: string[] = [];

  // -------------------------------------------------------------
  // المرحلة الأولى: مطابقة وتسوية فواتير التوصيل المحصلة (Delivery Reconciliation)
  // -------------------------------------------------------------
  // جلب كافة الإرساليات المرتبطة بالفواتير المفتوحة والتي تم تحصيلها أو تسويتها مع شركة/مندوب التوصيل
  const openInvoiceIds = openInvoices.map((inv) => inv.id);
  const deliveryRows = await tx
    .select({
      id: deliveryConsignments.id,
      consignmentNumber: deliveryConsignments.consignmentNumber,
      invoiceId: deliveryConsignments.invoiceId,
      branchId: deliveryConsignments.branchId,
      partyId: deliveryConsignments.partyId,
      codAmount: deliveryConsignments.codAmount,
      collectedAmount: deliveryConsignments.collectedAmount,
      moneyStatus: deliveryConsignments.moneyStatus,
      status: deliveryConsignments.status,
    })
    .from(deliveryConsignments)
    .where(
      and(
        inArray(deliveryConsignments.invoiceId, openInvoiceIds),
        or(
          eq(deliveryConsignments.moneyStatus, "SETTLED"),
          eq(deliveryConsignments.parcelStatus, "DELIVERED"),
          sql`CAST(${deliveryConsignments.collectedAmount} AS DECIMAL(15,2)) > 0`,
        ),
      ),
    );

  let currentCustBalance = money(cust.currentBalance);

  for (const cn of deliveryRows) {
    const inv = openInvoices.find((i) => i.id === Number(cn.invoiceId));
    if (!inv || isDeadInvoice(inv)) continue;

    const net = money(inv.total).minus(money(inv.returnedTotal ?? "0"));
    const currentPaid = money(inv.paidAmount);
    const invoiceNeeded = Decimal.max(net.minus(currentPaid), 0);
    if (invoiceNeeded.lte(0)) continue;

    // A status is not collection evidence. SETTLED may include a release or
    // correction; never manufacture a courier receivable from codAmount alone.
    // For DELIVERED-but-unremitted consignments (Phase-2), read proven COD_COLLECTED ledger entries.
    let targetCollected = money(cn.collectedAmount);
    if (targetCollected.lte(0)) {
      const [provenRow] = await tx
        .select({
          v: sql<string>`COALESCE(SUM(CASE WHEN ${deliveryLedgerEntries.entryType} IN ('COD_COLLECTED', 'SHORTFALL_ASSIGNED') THEN CAST(${deliveryLedgerEntries.amount} AS DECIMAL(15,2)) WHEN ${deliveryLedgerEntries.entryType} = 'COD_RETURNED' THEN -CAST(${deliveryLedgerEntries.amount} AS DECIMAL(15,2)) ELSE 0 END), 0)`,
        })
        .from(deliveryLedgerEntries)
        .where(eq(deliveryLedgerEntries.consignmentId, Number(cn.id)));
      targetCollected = Decimal.max(0, round2(money(provenRow?.v ?? "0")));
    }

    if (targetCollected.lte(0)) continue;

    // فحص ما تم تقييده مسبقاً لصالح العميل من هذه الإرسالية في دفتر الأستاذ (شاملاً الأجور الإضافية والفائض وONLINE_COD_PAY لمنع الخصم المزدوج).
    const creditedRow = (
      await tx
        .select({
          v: sql<string>`COALESCE(SUM(CAST(${accountingEntries.amount} AS DECIMAL(15,2))), 0)`,
        })
        .from(accountingEntries)
        .where(
          and(
            eq(accountingEntries.entryType, "PAYMENT_IN"),
            consignmentCustomerCreditDedupeFilter(Number(cn.id), {
              invoiceId: Number(cn.invoiceId),
              includeFulfillmentCharges: true,
              includeExcess: true,
            }),
          ),
        )
    )[0];

    const alreadyCredited = round2(money(creditedRow?.v ?? "0"));
    const uncredited = Decimal.max(round2(targetCollected.minus(alreadyCredited)), 0);
    const funding = await loadRefundCaps(tx, inv.id);
    const targetPaid = Decimal.min(net, Decimal.max(0, targetCollected.plus(funding.nonCourierNet ?? money(0))));
    const missingFundedAmount = Decimal.max(0, targetPaid.minus(currentPaid));

    if (uncredited.gt(0)) {
      if (await hasActiveInstallmentPlanAfterInvoiceLockTx(tx, inv.id)) {
        continue;
      }
      // المبلغ حُصّل من العميل عبر التوصيل ولم يُقيّد دفترياً على حسابه:
      // ١) نثبت قيد PAYMENT_IN ذري بالدفتر
      // ٢) نخفض رصيد العميل بالدفتر
      // ٣) نخصص السداد للفاتورة
      const allocToInvoice = Decimal.min(missingFundedAmount, invoiceNeeded);

      await postEntry(tx, {
        entryType: "PAYMENT_IN",
        dedupeKey: `PAYMENT_IN:DELIVERY_RECONCILE:${cn.id}`,
        postingIntent: deliveryCustomerCollectionIntent(uncredited),
        branchId: Number(cn.branchId),
        invoiceId: Number(cn.invoiceId),
        customerId,
        deliveryPartyId: Number(cn.partyId),
        amount: uncredited,
        notes: `تسوية تحصيل توصيل ${cn.consignmentNumber} غير مقيد سابقاً`,
      });

      await adjustCustomerBalance(tx, customerId, uncredited.neg());
      currentCustBalance = currentCustBalance.minus(uncredited);

      const newPaid = currentPaid.plus(allocToInvoice);
      const newStatus = computeInvoiceStatus(inv.total, toDbMoney(newPaid), inv.returnedTotal ?? "0");

      await tx
        .update(invoices)
        .set({
          paidAmount: toDbMoney(newPaid),
          status: newStatus,
          paymentDate: new Date(),
          paymentMethod: sql`COALESCE(${invoices.paymentMethod}, 'CASH')`,
        })
        .where(eq(invoices.id, inv.id));

      inv.paidAmount = toDbMoney(newPaid);
      inv.status = newStatus;
      totalSettled = totalSettled.plus(allocToInvoice);

      if (newStatus === "PAID") {
        settledCount++;
        settledInvoiceNumbers.push(inv.invoiceNumber);
        await syncInvoiceSadaqahInTx(tx, Number(inv.id), actor.userId);
      } else {
        partiallySettledCount++;
      }
    } else {
      // المبلغ حُصّل وقُيّد في ذمة العميل سابقاً ولكن الفاتورة ظلت معلقة أو غير مكتملة الدفع
      const missingOnInvoice = Decimal.min(invoiceNeeded, missingFundedAmount);
      if (missingOnInvoice.gt(0)) {
        if (await hasActiveInstallmentPlanAfterInvoiceLockTx(tx, inv.id)) {
          continue;
        }
        const newPaid = currentPaid.plus(missingOnInvoice);
        const newStatus = computeInvoiceStatus(inv.total, toDbMoney(newPaid), inv.returnedTotal ?? "0");

        await tx
          .update(invoices)
          .set({
            paidAmount: toDbMoney(newPaid),
            status: newStatus,
            paymentDate: new Date(),
            paymentMethod: sql`COALESCE(${invoices.paymentMethod}, 'CASH')`,
          })
          .where(eq(invoices.id, inv.id));

        inv.paidAmount = toDbMoney(newPaid);
        inv.status = newStatus;
        totalSettled = totalSettled.plus(missingOnInvoice);

        if (newStatus === "PAID") {
          settledCount++;
          settledInvoiceNumbers.push(inv.invoiceNumber);
          await syncInvoiceSadaqahInTx(tx, Number(inv.id), actor.userId);
        } else {
          partiallySettledCount++;
        }
      }
    }
  }

  // -------------------------------------------------------------
  // المرحلة الثانية: تسوية FIFO مع أي رصيد دائن أو سدادات عامة غير مخصصة
  // -------------------------------------------------------------
  // فرز الفواتير في الذاكرة لتطبيق قاعدة الأسبقية المحاسبية FIFO (تاريخ الفاتورة ثم رقمها)
  openInvoices.sort((a, b) => {
    const da = new Date(a.invoiceDate).getTime();
    const db = new Date(b.invoiceDate).getTime();
    if (da !== db) return da - db;
    return a.id - b.id;
  });

  // حساب إجمالي متبقي الفواتير المفتوحة بعد تسوية التوصيل
  let totalOpenInvoiceRemaining = money(0);
  for (const inv of openInvoices) {
    if (isDeadInvoice(inv)) continue;
    const net = money(inv.total).minus(money(inv.returnedTotal ?? "0"));
    const paid = money(inv.paidAmount);
    const rem = net.minus(paid);
    if (rem.gt(0)) {
      totalOpenInvoiceRemaining = totalOpenInvoiceRemaining.plus(rem);
    }
  }

  // الرصيد المتاح للتسوية:
  // إذا كان رصيد العميل صفراً أو سالباً (دائناً): كل الفواتير المفتوحة مستحقة للإقفال التام
  // إذا كان موجباً: الفارق بين مجموع الفواتير المفتوحة والرصيد الحالي يمثل دفعات غير مخصصة
  const accountCredit = Decimal.max(totalOpenInvoiceRemaining.minus(currentCustBalance), 0);

  // Proven advances retain their branch and original receipt; only genuine historical
  // legacy credit (excluding tracked receipt advances and unapplied hold deposits) may use
  // historical reconciliation, and cross-branch historical legacy credit routes strictly via
  // clearCustomerCreditInterbranchTx (CUSTOMER_INTERBRANCH_OUT/IN).
  const trackedCredit = await customerReceiptCreditTotalTx(tx, customerId);
  const allBranchScopes = await computeCustomerBranchScopeTx(tx, {
    customerIds: [customerId],
    ...(scopedBranchId != null ? { branchId: scopedBranchId } : {}),
  });
  const scopedBranchLedger =
    scopedBranchId != null
      ? allBranchScopes.get(`${customerId}:${scopedBranchId}`)
      : undefined;
  const effectiveAccountCredit = scopedBranchLedger
    ? Decimal.max(totalOpenInvoiceRemaining.minus(scopedBranchLedger.branchLedgerNet), 0)
    : accountCredit;
  const effectiveTrackedCredit = scopedBranchLedger
    ? scopedBranchLedger.trackedUnallocated
    : trackedCredit;
  let verifiedHistoricalPool = money(0);
  for (const sc of Array.from(allBranchScopes.values())) {
    verifiedHistoricalPool = verifiedHistoricalPool.plus(
      sc.sameBranchAdditionalHistorical,
    );
  }
  let legacyCredit = Decimal.min(
    Decimal.max(0, effectiveAccountCredit.minus(effectiveTrackedCredit)),
    verifiedHistoricalPool,
  );
  const deliveryBlocked = await activeDeliveryInvoiceIdsTx(tx, openInvoices.map(inv => inv.id));
  for (const excludedId of options?.excludeInvoiceIds ?? []) {
    deliveryBlocked.add(Number(excludedId));
  }
  if (effectiveAccountCredit.gt(0) || effectiveTrackedCredit.gt(0)) {
    for (const inv of openInvoices) {
      if (isDeadInvoice(inv) || deliveryBlocked.has(inv.id)) continue;

      const net = money(inv.total).minus(money(inv.returnedTotal ?? "0"));
      const currentPaid = money(inv.paidAmount);
      const needed = net.minus(currentPaid);
      if (needed.lte(0)) continue;

      if (await hasActiveInstallmentPlanAfterInvoiceLockTx(tx, inv.id)) {
        continue;
      }

      const tracked = await applyCustomerReceiptCreditTx(tx, inv.id, needed, actor);
      const histCap = Decimal.min(
        legacyCredit,
        Decimal.max(0, needed.minus(tracked)),
      );
      const hist = histCap.gt(0)
        ? await applyCustomerHistoricalCreditTx(tx, inv.id, histCap, actor, "autoSettle")
        : money(0);
      legacyCredit = Decimal.max(0, legacyCredit.minus(hist));

      const sameBranchAllocate = tracked.plus(hist);
      if (sameBranchAllocate.gt(0)) {
        const sameBranchPaid = currentPaid.plus(sameBranchAllocate);
        const sameBranchStatus = computeInvoiceStatus(
          inv.total,
          toDbMoney(sameBranchPaid),
          inv.returnedTotal ?? "0",
        );
        await tx
          .update(invoices)
          .set({
            paidAmount: toDbMoney(sameBranchPaid),
            status: sameBranchStatus,
            paymentDate: new Date(),
          })
          .where(eq(invoices.id, inv.id));
        inv.paidAmount = toDbMoney(sameBranchPaid);
        inv.status = sameBranchStatus;
      }

      let interbranchApplied = money(0);
      let neededLeft = Decimal.max(0, needed.minus(sameBranchAllocate));
      if (scopedBranchId == null && neededLeft.gt(0) && legacyCredit.gt(0) && inv.branchId != null) {
        const liveScopes = await computeCustomerBranchScopeTx(tx, {
          customerIds: [customerId],
        });
        const sourceScopes = Array.from(liveScopes.values())
          .filter(
            (sc) =>
              sc.branchId !== Number(inv.branchId) &&
              sc.crossBranchAdditionalHistorical.gt(0),
          )
          .sort((a, b) => a.branchId - b.branchId);
        for (const sc of sourceScopes) {
          if (neededLeft.lte(0) || legacyCredit.lte(0)) break;
          const stepCap = Decimal.min(
            neededLeft,
            Decimal.min(legacyCredit, sc.crossBranchAdditionalHistorical),
          );
          if (stepCap.lte(0)) continue;
          const paidAnchor = toDbMoney(
            currentPaid.plus(sameBranchAllocate).plus(interbranchApplied),
          );
          const ibRes = await clearCustomerCreditInterbranchTx(
            tx,
            {
              customerId,
              sourceBranchId: sc.branchId,
              targetBranchId: Number(inv.branchId),
              invoiceId: inv.id,
              amount: toDbMoney(stepCap),
              requestKey: `autoSettle:${customerId}:${inv.id}:${sc.branchId}:${paidAnchor}`,
              note: `تسوية تلقائية لفاتورة #${inv.invoiceNumber} من رصيد تاريخي لفرع ${sc.branchId}`,
              historicalOnly: true,
            },
            actor,
          );
          const ibAmt = money(ibRes.settledAmount);
          if (ibAmt.gt(0)) {
            interbranchApplied = interbranchApplied.plus(ibAmt);
            neededLeft = Decimal.max(0, neededLeft.minus(ibAmt));
            legacyCredit = Decimal.max(0, legacyCredit.minus(ibAmt));
          }
        }
      }

      const allocate = sameBranchAllocate.plus(interbranchApplied);
      if (allocate.lte(0)) continue;
      const newPaid = currentPaid.plus(allocate);
      totalSettled = totalSettled.plus(allocate);

      const newStatus = computeInvoiceStatus(
        inv.total,
        toDbMoney(newPaid),
        inv.returnedTotal ?? "0",
      );
      inv.paidAmount = toDbMoney(newPaid);
      inv.status = newStatus;

      if (newStatus === "PAID") {
        if (!settledInvoiceNumbers.includes(inv.invoiceNumber)) {
          settledCount++;
          settledInvoiceNumbers.push(inv.invoiceNumber);
        }
        await syncInvoiceSadaqahInTx(tx, Number(inv.id), actor.userId);
      } else {
        partiallySettledCount++;
      }
    }
  }

  if (totalSettled.gt(0)) {
    await logAuditTx(tx, actor, {
      action: "customer.autoSettle",
      entityType: "customer",
      entityId: customerId,
      newValue: {
        settledInvoicesCount: settledCount,
        partiallySettledInvoicesCount: partiallySettledCount,
        totalSettledAmount: toDbMoney(totalSettled),
        settledInvoiceNumbers,
        ...(scopedBranchId != null ? { branchId: scopedBranchId } : {}),
      },
    });
  }

  // حساب المتبقي النهائي بعد كافة مراحل التسوية
  let finalRemainingOpenDebt = money(0);
  for (const inv of openInvoices) {
    if (isDeadInvoice(inv)) continue;
    const net = money(inv.total).minus(money(inv.returnedTotal ?? "0"));
    const paid = money(inv.paidAmount);
    const rem = net.minus(paid);
    if (rem.gt(0)) {
      finalRemainingOpenDebt = finalRemainingOpenDebt.plus(rem);
    }
  }

  return {
    customerId,
    customerName: cust.name,
    settledInvoicesCount: settledCount,
    partiallySettledInvoicesCount: partiallySettledCount,
    totalSettledAmount: toDbMoney(totalSettled),
    remainingOpenDebt: toDbMoney(finalRemainingOpenDebt.gt(0) ? finalRemainingOpenDebt : money(0)),
    settledInvoiceNumbers,
  };
}

/**
 * تسوية أوامر شراء مورد تلقائياً بنظام FIFO مع أي سداد غير مخصص.
 */
export async function autoSettleSupplierAccountTx(
  tx: Tx,
  supplierId: number,
  actor: Actor,
  options?: { branchId?: number },
): Promise<AutoSettleSupplierResult> {
  const scopedBranchId =
    options?.branchId != null &&
    Number.isSafeInteger(options.branchId) &&
    options.branchId > 0
      ? options.branchId
      : undefined;

  const bookExcessResult = await consumeRetainedSupplierBookExcessTx(
    tx,
    supplierId,
    actor,
    { branchId: scopedBranchId },
  );

  // 1) قفل أوامر الشراء المفتوحة أولاً بترتيب معرفاتها (purchaseOrders -> suppliers)
  // لمنع أي تعارض أقفال تبادلي مع مسارات سداد المشتريات، وحساب إجمالي الدين المفتوح عبر كل الفروع بدقة مقابل الرصيد العام للمورد
  const openOrders = await tx
    .select()
    .from(purchaseOrders)
    .where(
      and(
        eq(purchaseOrders.supplierId, supplierId),
        sql`${purchaseOrders.status} IN ('CONFIRMED', 'RECEIVED')`,
        sql`COALESCE(${purchaseOrders.agreedCurrency}, 'IQD') = 'IQD'`,
        sql`${purchaseOrders.paidAmount} < ${purchaseOrders.total}`,
        withoutNativeSupplierInvoice(),
      ),
    )
    .orderBy(asc(purchaseOrders.id))
    .for("update");

  // 2) قفل سجل المورد ثانياً
  const [sup] = await tx
    .select()
    .from(suppliers)
    .where(eq(suppliers.id, supplierId))
    .for("update");

  if (!sup) {
    throw new Error(`المورد #${supplierId} غير موجود`);
  }

  if (openOrders.length === 0) {
    return {
      supplierId,
      supplierName: sup.name,
      settledOrdersCount: bookExcessResult.settledInvoicesCount,
      partiallySettledOrdersCount: 0,
      totalSettledAmount: bookExcessResult.settledAmount,
      remainingOpenDebt: "0.00",
      settledOrderNumbers: [],
    };
  }

  // فرز أوامر الشراء في الذاكرة لتطبيق قاعدة FIFO (تاريخ الطلب ثم رقمه)
  openOrders.sort((a, b) => {
    const da = new Date(a.orderDate).getTime();
    const db = new Date(b.orderDate).getTime();
    if (da !== db) return da - db;
    return a.id - b.id;
  });

  let totalOpenPoRemaining = money(0);
  let scopedOpenPoRemaining = money(0);
  for (const po of openOrders) {
    const total = money(po.total);
    const paid = money(po.paidAmount);
    const rem = total.minus(paid);
    if (rem.gt(0)) {
      totalOpenPoRemaining = totalOpenPoRemaining.plus(rem);
      if (scopedBranchId == null || Number(po.branchId) === scopedBranchId) {
        scopedOpenPoRemaining = scopedOpenPoRemaining.plus(rem);
      }
    }
  }

  if (scopedOpenPoRemaining.lte(0)) {
    return {
      supplierId,
      supplierName: sup.name,
      settledOrdersCount: bookExcessResult.settledInvoicesCount,
      partiallySettledOrdersCount: 0,
      totalSettledAmount: bookExcessResult.settledAmount,
      remainingOpenDebt: "0.00",
      settledOrderNumbers: [],
    };
  }

  const currentBalance = money(sup.currentBalance);

  // في الموردين: currentBalance موجب = علينا له (AP)
  // إذا كان رصيد المورد <= 0: كل الأوامر تسدد بالكامل
  // إذا كان موجباً: الفارق بين الأوامر المفتوحة والرصيد الحالي يمثل سداداً غير مخصص
  let availableCredit = currentBalance.lte(0)
    ? totalOpenPoRemaining
    : totalOpenPoRemaining.minus(currentBalance);

  if (availableCredit.lte(0)) {
    return {
      supplierId,
      supplierName: sup.name,
      settledOrdersCount: bookExcessResult.settledInvoicesCount,
      partiallySettledOrdersCount: 0,
      totalSettledAmount: bookExcessResult.settledAmount,
      remainingOpenDebt: toDbMoney(scopedOpenPoRemaining),
      settledOrderNumbers: [],
    };
  }

  let settledCount = 0;
  let partiallySettledCount = 0;
  let totalSettled = money(0);
  const settledOrderNumbers: string[] = [];

  for (const po of openOrders) {
    if (availableCredit.lte(0)) break;

    const total = money(po.total);
    const currentPaid = money(po.paidAmount);
    const needed = total.minus(currentPaid);
    if (needed.lte(0)) continue;

    const allocate = availableCredit.lt(needed) ? availableCredit : needed;
    availableCredit = availableCredit.minus(allocate);

    // حجز الرصيد الدائن حسب ترتيب FIFO الفعلي عبر كل الفروع، مع قصر التعديل على الفرع المصرح به فقط
    if (scopedBranchId != null && Number(po.branchId) !== scopedBranchId) {
      continue;
    }

    const newPaid = currentPaid.plus(allocate);
    totalSettled = totalSettled.plus(allocate);

    await tx
      .update(purchaseOrders)
      .set({
        paidAmount: toDbMoney(newPaid),
      })
      .where(eq(purchaseOrders.id, po.id));

    if (newPaid.gte(total)) {
      settledCount++;
      settledOrderNumbers.push(po.poNumber);
    } else {
      partiallySettledCount++;
    }
  }

  if (totalSettled.gt(0)) {
    await logAuditTx(tx, actor, {
      action: "supplier.autoSettle",
      entityType: "supplier",
      entityId: supplierId,
      newValue: {
        settledOrdersCount: settledCount,
        partiallySettledOrdersCount: partiallySettledCount,
        totalSettledAmount: toDbMoney(totalSettled),
        settledOrderNumbers,
        ...(scopedBranchId != null ? { branchId: scopedBranchId } : {}),
      },
    });
  }

  const remainingOpenDebt = scopedOpenPoRemaining.minus(totalSettled);

  return {
    supplierId,
    supplierName: sup.name,
    settledOrdersCount: settledCount + bookExcessResult.settledInvoicesCount,
    partiallySettledOrdersCount: partiallySettledCount,
    totalSettledAmount: toDbMoney(totalSettled.plus(bookExcessResult.settledAmount)),
    remainingOpenDebt: toDbMoney(remainingOpenDebt.gt(0) ? remainingOpenDebt : money(0)),
    settledOrderNumbers,
  };
}

/**
 * تسوية شاملة لجميع حسابات العملاء التي تحوي سدادات غير مخصصة أو فواتير مفتوحة برصيد صفر/دائن.
 */
export async function autoSettleAllAccountsTx(
  tx: Tx,
  actor: Actor,
  limit = 500,
): Promise<{
  customerCount: number;
  settledInvoicesCount: number;
  settledAccountsCount: number;
  totalSettledInvoices: number;
  totalSettledAmount: string;
}> {
  const openBal = openBalanceExpr(
    { total: invoices.total, paidAmount: invoices.paidAmount, returnedTotal: invoices.returnedTotal },
    "COLLECTIBLE",
  );
  // 1) جلب العملاء الذين لديهم فواتير معلقة مع وجود سداد غير مخصص (الرصيد <= 0 أو مجموع الفواتير المفتوحة > الرصيد)
  const customersWithUnsettledCredits = await tx
    .select({
      id: customers.id,
    })
    .from(customers)
    .innerJoin(
      invoices,
      and(
        eq(invoices.customerId, customers.id),
        sql`${invoices.status} IN ('PENDING', 'PARTIALLY_PAID')`,
      ),
    )
    .groupBy(customers.id, customers.currentBalance)
    .having(
      sql`${customers.currentBalance} <= 0 OR SUM(${openBal}) > CAST(${customers.currentBalance} AS DECIMAL(15,2))`,
    )
    .orderBy(asc(customers.id))
    .limit(limit);

  // 2) جلب العملاء الذين لديهم فواتير معلقة مرتبطة بإرساليات توصيل محصلة أو مسواة
  const customersWithSettledDelivery = await tx
    .select({
      id: customers.id,
    })
    .from(customers)
    .innerJoin(
      invoices,
      and(
        eq(invoices.customerId, customers.id),
        sql`${invoices.status} IN ('PENDING', 'PARTIALLY_PAID')`,
      ),
    )
    .innerJoin(
      deliveryConsignments,
      and(
        eq(deliveryConsignments.invoiceId, invoices.id),
        or(
          eq(deliveryConsignments.moneyStatus, "SETTLED"),
          sql`CAST(${deliveryConsignments.collectedAmount} AS DECIMAL(15,2)) > 0`,
        ),
      ),
    )
    .groupBy(customers.id)
    .orderBy(asc(customers.id))
    .limit(limit);

  // دمج قائمتي العملاء المستحقين للتسوية بدون تكرار
  const candidateIds = Array.from(
    new Set([
      ...customersWithUnsettledCredits.map((c) => Number(c.id)),
      ...customersWithSettledDelivery.map((c) => Number(c.id)),
    ]),
  )
    .sort((a, b) => a - b)
    .slice(0, limit);

  let customerCount = 0;
  let settledInvoicesCount = 0;
  let totalSettled = money(0);

  for (const cid of candidateIds) {
    const res = await autoSettleCustomerAccountTx(tx, cid, actor);
    if (res.settledInvoicesCount > 0 || res.partiallySettledInvoicesCount > 0) {
      customerCount++;
      settledInvoicesCount += res.settledInvoicesCount + res.partiallySettledInvoicesCount;
      totalSettled = totalSettled.plus(money(res.totalSettledAmount));
    }
  }

  return {
    customerCount,
    settledInvoicesCount,
    settledAccountsCount: customerCount,
    totalSettledInvoices: settledInvoicesCount,
    totalSettledAmount: toDbMoney(totalSettled),
  };
}

/**
 * تسوية شاملة لجميع حسابات الموردين التي تحوي سدادات غير مخصصة أو أوامر شراء مفتوحة برصيد دائن غير مطابق.
 */
export async function autoSettleAllSuppliersTx(
  tx: Tx,
  actor: Actor,
  limit = 500,
): Promise<{
  supplierCount: number;
  settledOrdersCount: number;
  settledAccountsCount: number;
  totalSettledOrders: number;
  totalSettledAmount: string;
}> {
  const suppliersWithUnsettledCredits = await tx
    .select({
      id: suppliers.id,
    })
    .from(suppliers)
    .innerJoin(
      purchaseOrders,
      and(
        eq(purchaseOrders.supplierId, suppliers.id),
        sql`${purchaseOrders.status} IN ('CONFIRMED', 'RECEIVED')`,
        sql`CAST(${purchaseOrders.paidAmount} AS DECIMAL(15,2)) < CAST(${purchaseOrders.total} AS DECIMAL(15,2))`,
        withoutNativeSupplierInvoice(),
      ),
    )
    .groupBy(suppliers.id, suppliers.currentBalance)
    .having(
      sql`${suppliers.currentBalance} <= 0 OR SUM(CAST(${purchaseOrders.total} AS DECIMAL(15,2)) - CAST(${purchaseOrders.paidAmount} AS DECIMAL(15,2))) > CAST(${suppliers.currentBalance} AS DECIMAL(15,2))`,
    )
    .orderBy(asc(suppliers.id))
    .limit(limit);

  let supplierCount = 0;
  let settledOrdersCount = 0;
  let totalSettled = money(0);

  for (const s of suppliersWithUnsettledCredits) {
    const res = await autoSettleSupplierAccountTx(tx, Number(s.id), actor);
    if (res.settledOrdersCount > 0 || res.partiallySettledOrdersCount > 0) {
      supplierCount++;
      settledOrdersCount += res.settledOrdersCount + res.partiallySettledOrdersCount;
      totalSettled = totalSettled.plus(money(res.totalSettledAmount));
    }
  }

  return {
    supplierCount,
    settledOrdersCount,
    settledAccountsCount: supplierCount,
    totalSettledOrders: settledOrdersCount,
    totalSettledAmount: toDbMoney(totalSettled),
  };
}

/**
 * تسوية متوافقة رجعياً لحسابات العملاء ذات الرصيد الصفري أو السداد غير المخصص.
 */
export async function autoSettleZeroBalanceAccountsTx(
  tx: Tx,
  actor: Actor,
  limit = 500,
): Promise<{
  customerCount: number;
  settledInvoicesCount: number;
  settledAccountsCount: number;
  totalSettledInvoices: number;
  totalSettledAmount: string;
}> {
  return autoSettleAllAccountsTx(tx, actor, limit);
}

