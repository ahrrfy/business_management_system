import Decimal from "decimal.js";
import { TRPCError } from "@trpc/server";
import { and, desc, eq, inArray, isNull, ne, or, sql } from "drizzle-orm";
import { appErrorMessage } from "@shared/errors";
import { deriveInvoiceChannel } from "@shared/invoiceChannel";
import { evaluateRefundOperationalDecision } from "@shared/operationalDecision";
import {
  moduleAccessAllowed,
  type PermissionMap,
} from "@shared/permissions";
import { isDeadInvoice } from "@shared/predicates/isDeadInvoice";
import {
  addQuantities,
  multiplyQuantities,
  quantityDecimal,
  quantityNumber,
  subtractQuantities,
} from "@shared/quantity";
import {
  accountingEntries,
  auditLogs,
  deliveryConsignments,
  deliveryLedgerEntries,
  deliveryParties,
  digitalSaleDetails,
  invoiceItemBundleComponents,
  invoiceItems,
  invoices,
  onlineOrders,
  productPrices,
  productUnits,
  productVariants,
  products,
  receipts,
  returnRequests,
  salesControlRequests,
  shifts,
} from "../../../drizzle/schema";
import { getDb, type Tx } from "../../db";
import { canCrossBranches } from "../../lib/branchAuthority";
import { retryOnDup } from "../../lib/retryDup";
import {
  createPostingIntent,
  creditLine,
  debitLine,
  signedPostingLines,
  type PostingProfile,
} from "../accounting/postingEngine";
import { logAuditTx, type AuditMetadata } from "../auditService";
import { reverseExcessInvoiceBadDebtWriteOffInTx } from "../commissions/badDebtWriteOff";
import { loadCurrentOperationalAuthorityTx } from "../authorization/currentOperationalAuthority";
import {
  assertOperationAuthorityTx,
  loadOperationUserTx,
  storedCanonicalOperationAllowed,
} from "../authorization/operationAuthority";
import { allocateLineCost } from "../billing";
import { classifyVariants, getBundleDefinitions } from "../bundleService";
import { todayUtcDate } from "../businessDay";
import {
  computeDrawerCashBalance,
  lockCashSourceForUpdate,
} from "../cash/cashAvailability";
import { reconcileDeliveryOnReturnTx } from "../delivery/returnReconciliation";
import {
  checkIdempotency,
  idempotencyHash,
  recordIdempotencyKey,
} from "../idempotency";
import { assertNoActiveInstallmentPlanAfterInvoiceLockTx } from "../installment/guards";
import { releaseRedeemedCouponsForFullReturnTx } from "../couponService";
import { reverseOnlineOrderLoyaltyPoints } from "../storeAdmin/loyaltyService";
import { lockEconomicInventoryScope } from "../inventory/economicOwnership";
import {
  applyMovement,
  applyValuedInboundMovement,
  convertToBaseQuantity,
} from "../inventoryService";
import {
  adjustCustomerBalance,
  adjustSupplierBalance,
  computeInvoiceStatus,
  postEntry,
} from "../ledgerService";
import { money, round2, toDbMoney } from "../money";
import { nextCounterValue } from "../numbering";
import { assertPeriodOpen } from "../periodLockService";
import {
  allocateReturnAgainstInvoice,
  recordSalesReturnCartCardReceipt,
  remainingUnremittedDeliveryCustody,
  returnSaleInTx,
  reverseUnremittedDeliveryConsignment,
  type UnremittedDeliverySnapshot,
} from "../returnService";
import { classifyGiftPosting } from "../sale/giftPosting";
import { openShiftIdTx } from "../shiftService";
import { withTx } from "../tx";
import { syncInvoiceSadaqahInTx } from "../zakatSadaqah/invoiceHook";
import {
  matchReturnAudit,
  returnNumberFromText,
  SALES_RETURN_CART_RESULT_ACTION,
} from "./cartAuditIdentity";
import {
  buildInvoiceChannelCondition,
  type ForensicInvoiceScope,
} from "./forensicTraceService";
import { loadRefundCaps } from "./refundCaps";
import {
  lockInvoiceExtraChargesForReversalTx,
  reverseInvoiceExtraChargesInTx,
  type ExtraChargeReturnSelection,
  type LockedInvoiceExtraChargesState,
} from "./invoiceExtraChargesReversal";

export type SalesReturnCartInput = {
  invoiceNumber?: string | null;
  customer?: {
    customerId?: number | null;
    name?: string | null;
    phone?: string | null;
  } | null;
  disposition: "RESTOCK" | "DAMAGED";
  items: Array<{
    variantId: number;
    productUnitId?: number;
    invoiceItemId?: number;
    productName: string;
    barcode?: string | null;
    quantity: number;
    unitPrice: string;
  }>;
  extraChargeLines?: ExtraChargeReturnSelection[];
  settlement: {
    method: "CASH" | "CARD" | "SPLIT" | "STORE_CREDIT" | "CREDIT_OFFSET";
    totalAmount: string;
    cashAmount?: string;
    cardAmount?: string;
    shiftId?: number | null;
    cashBucket?: "DRAWER" | "TREASURY" | null;
    reference?: string | null;
  };
  reason?: string | null;
  clientRequestId?: string;
};

export type SalesReturnCartActor = {
  id: number;
  name?: string | null;
  role: string;
  branchId?: number | null;
  actorInvoiceScope: ForensicInvoiceScope | null;
  audit: AuditMetadata;
};

export type CashDrawerRefundPostingParams = {
  actorBranchId: number;
  targetShiftId: number;
  returnTotalDec: Decimal;
  effectivePayoutDec: Decimal;
  splitDebtOffsetDec: Decimal;
  returnNumber: string;
  customerName: string;
  customerId?: number | null;
  matchedInvoiceId: number | null;
  ledgerCustomerId: number | null;
  userId: number;
  userNameSnapshot: string;
};

export type SalesReturnCartAuditParams = {
  matchedInvoiceId: number | null;
  returnNumber: string;
  returnEntryId: number;
  customerName: string;
  customerPhone: string | null;
  originalInvoiceNumber: string | null | undefined;
  disposition: "RESTOCK" | "DAMAGED";
  totalAmount: string;
  method: "CASH" | "CARD" | "SPLIT" | "STORE_CREDIT" | "CREDIT_OFFSET";
  shiftId: number | null | undefined;
  receiptId: number | null;
  payoutAmount: string;
  debtOffsetAmount: string;
  itemsCount: number;
  reason: string;
  items: Array<{
    name: string;
    quantity: number;
    unitPrice: string;
    barcode: string | null | undefined;
  }>;
};

export type SalesReturnCartHooks = {
  resolveOperationUserScope: (
    user: Awaited<ReturnType<typeof loadOperationUserTx>>,
  ) => ForensicInvoiceScope | null;
  postCashDrawerRefund: (
    tx: Tx,
    params: CashDrawerRefundPostingParams,
  ) => Promise<number>;
  recordCartAudit: (
    tx: Tx,
    params: SalesReturnCartAuditParams,
  ) => Promise<void>;
};

async function resolveReturnBaseQuantity(
  tx: Tx,
  item: {
    variantId: number;
    productUnitId?: number | null;
    quantity: number;
  },
  fallbackProductUnitId?: number | null,
): Promise<{ baseQuantity: number; conversionFactor: number }> {
  const effectiveUnitId = item.productUnitId ?? fallbackProductUnitId;

  if (effectiveUnitId != null) {
    const res = await convertToBaseQuantity(
      tx,
      effectiveUnitId,
      item.quantity,
      item.variantId,
    );
    return {
      baseQuantity: res.baseQuantity,
      conversionFactor: Number(res.conversionFactor) || 1,
    };
  }

  const [baseUnit] = await tx
    .select({
      id: productUnits.id,
      factor: productUnits.conversionFactor,
    })
    .from(productUnits)
    .where(
      and(
        eq(productUnits.variantId, item.variantId),
        eq(productUnits.isBaseUnit, true),
      ),
    )
    .limit(1);

  if (baseUnit) {
    const res = await convertToBaseQuantity(
      tx,
      baseUnit.id,
      item.quantity,
      item.variantId,
    );
    return {
      baseQuantity: res.baseQuantity,
      conversionFactor: Number(res.conversionFactor) || 1,
    };
  }

  return {
    baseQuantity: item.quantity,
    conversionFactor: 1,
  };
}

function allocateQuantitySliceAmount(
  totalAmount: string | Decimal,
  totalBaseQuantity: number,
  returnedBefore: number,
  quantity: number,
): Decimal {
  if (
    Number.isInteger(totalBaseQuantity) &&
    Number.isInteger(returnedBefore) &&
    Number.isInteger(quantity)
  ) {
    return allocateLineCost(
      totalAmount,
      totalBaseQuantity,
      returnedBefore,
      quantity,
    );
  }
  const totalQ = quantityDecimal(totalBaseQuantity);
  const beforeQ = quantityDecimal(returnedBefore);
  const sliceQ = quantityDecimal(quantity);
  if (
    totalQ.lte(0) ||
    beforeQ.lt(0) ||
    sliceQ.lte(0) ||
    beforeQ.plus(sliceQ).gt(totalQ)
  ) {
    return allocateLineCost(
      totalAmount,
      totalBaseQuantity,
      returnedBefore,
      quantity,
    );
  }
  const total = round2(money(totalAmount));
  const cumulative = (baseQty: Decimal) =>
    baseQty.gte(totalQ) ? total : round2(total.times(baseQty).div(totalQ));
  return round2(
    cumulative(beforeQ.plus(sliceQ)).minus(cumulative(beforeQ)),
  );
}

async function replaySalesReturnCartResult(
  tx: Tx,
  refId: number,
  input: {
    invoiceNumber?: string | null;
    customer?: { name?: string | null; phone?: string | null } | null;
    disposition: "RESTOCK" | "DAMAGED";
    items: Array<{
      productName: string;
      quantity: number;
      unitPrice: string;
      barcode?: string | null;
    }>;
    settlement: {
      method: "CASH" | "CARD" | "SPLIT" | "STORE_CREDIT" | "CREDIT_OFFSET";
      totalAmount: string;
      cashAmount?: string;
      cardAmount?: string;
      reference?: string | null;
    };
  },
  actorBranchId: number,
  actorUserId: number,
  actorRole: string,
) {
  const [entry] = await tx
    .select({
      id: accountingEntries.id,
      branchId: accountingEntries.branchId,
      invoiceId: accountingEntries.invoiceId,
      customerId: accountingEntries.customerId,
      receiptId: accountingEntries.receiptId,
      amount: accountingEntries.amount,
      notes: accountingEntries.notes,
      createdAt: accountingEntries.createdAt,
    })
    .from(accountingEntries)
    .where(eq(accountingEntries.id, refId))
    .for("share")
    .limit(1);

  if (!entry) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: appErrorMessage({
        what: "تعذر استرجاع نتيجة المرتجع السابقة",
        why: `سجل المرتجع المرجعي #${refId} المرتبط بهذا الطلب غير موجود في القيود المحاسبية`,
        doThis: "تحقق من سجل المبيعات والمرتجعات في الفرع قبل تكرار العملية",
      }),
    });
  }

  if (Number(entry.branchId) !== actorBranchId) {
    const current = await loadOperationUserTx(tx, actorUserId);
    if (
      current.role !== actorRole ||
      Number(current.branchId) !== actorBranchId ||
      !canCrossBranches(current)
    ) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: appErrorMessage({
          what: "تعذر إعادة عرض المرتجع",
          why: "مفتاح هذا الطلب مسجل لعملية نُفذت في فرع تشغيلي آخر",
          doThis: "سجل الدخول إلى الفرع الذي نُفذت فيه العملية لمراجعتها",
        }),
      });
    }
  }

  const scope = and(
    eq(auditLogs.action, "sale.return_cart"),
    eq(auditLogs.entityType, "sale"),
    entry.invoiceId == null
      ? isNull(auditLogs.entityId)
      : eq(auditLogs.entityId, String(entry.invoiceId)),
  );
  const identityError = () =>
    new TRPCError({
      code: "PRECONDITION_FAILED",
      message: appErrorMessage({
        what: "تعذر استرجاع تفاصيل المرتجع بأمان",
        why: "بينة تفاصيل المرتجع السابق مفقودة أو مشتركة مع مرتجع آخر",
        doThis: "لا تنفذ المرتجع مرة أخرى؛ راجع قيده وسنداته مع المدير",
      }),
    });
  let linked = await tx
    .select({ newValue: auditLogs.newValue })
    .from(auditLogs)
    .where(
      and(
        eq(auditLogs.action, SALES_RETURN_CART_RESULT_ACTION),
        eq(auditLogs.entityType, "accountingEntry"),
        eq(auditLogs.entityId, String(refId)),
      ),
    )
    .for("share")
    .limit(2);
  if (!linked.length)
    linked = await tx
      .select({ newValue: auditLogs.newValue })
      .from(auditLogs)
      .where(
        and(
          scope,
          sql`JSON_UNQUOTE(JSON_EXTRACT(${auditLogs.newValue}, '$.returnEntryId')) = ${String(refId)}`,
        ),
      )
      .for("share")
      .limit(2);
  if (linked.length > 1) throw identityError();
  const linkedValue = linked[0]?.newValue as
    | {
        returnEntryId?: unknown;
        returnNumber?: unknown;
        method?: unknown;
        totalAmount?: unknown;
        payoutAmount?: unknown;
        debtOffsetAmount?: unknown;
      }
    | undefined;
  if (
    linked.length &&
    (Number(linkedValue?.returnEntryId) !== refId ||
      typeof linkedValue?.returnNumber !== "string" ||
      !linkedValue.returnNumber ||
      (linkedValue.method != null &&
        linkedValue.method !== input.settlement.method) ||
      typeof linkedValue.payoutAmount !== "string" ||
      typeof linkedValue.debtOffsetAmount !== "string")
  )
    throw identityError();
  if (
    typeof linkedValue?.totalAmount === "string" &&
    !money(linkedValue.totalAmount).eq(money(input.settlement.totalAmount))
  )
    throw identityError();
  const numberFromEntry = returnNumberFromText(entry.notes);
  const returnNumber =
    typeof linkedValue?.returnNumber === "string"
      ? linkedValue.returnNumber
      : numberFromEntry;
  if (!returnNumber) throw identityError();
  const recordDate = entry.createdAt;
  let cartAudit: { newValue: unknown } | undefined = linked[0];
  if (!cartAudit && numberFromEntry) {
    const legacyAudits = await tx
      .select({ newValue: auditLogs.newValue })
      .from(auditLogs)
      .where(
        and(
          scope,
          sql`JSON_UNQUOTE(JSON_EXTRACT(${auditLogs.newValue}, '$.returnNumber')) = ${returnNumber}`,
        ),
      )
      .for("share")
      .limit(2);
    if (legacyAudits.length) {
      const relatedEntries = await tx
        .select({
          id: accountingEntries.id,
          receiptId: accountingEntries.receiptId,
          notes: accountingEntries.notes,
        })
        .from(accountingEntries)
        .where(
          and(
            eq(accountingEntries.branchId, Number(entry.branchId)),
            entry.invoiceId == null
              ? isNull(accountingEntries.invoiceId)
              : eq(accountingEntries.invoiceId, entry.invoiceId),
            eq(accountingEntries.entryType, "RETURN"),
            sql`LOCATE(${`[${returnNumber}]`}, ${accountingEntries.notes}) > 0`,
          ),
        )
        .for("share")
        .limit(2);
      cartAudit = matchReturnAudit(entry, relatedEntries, legacyAudits);
      if (!cartAudit) throw identityError();
    }
  }
  const recordedResult = cartAudit?.newValue as {
    receiptId?: unknown;
    payoutAmount?: string;
    debtOffsetAmount?: string;
  } | null;
  const recordedReceiptId = recordedResult?.receiptId;
  const receiptId =
    recordedReceiptId == null ? entry.receiptId : Number(recordedReceiptId);
  if (
    receiptId != null &&
    (!Number.isSafeInteger(receiptId) || receiptId <= 0)
  )
    throw identityError();
  if (entry.receiptId != null && receiptId !== Number(entry.receiptId))
    throw identityError();
  const cashOrCard =
    input.settlement.method === "CASH" ||
    input.settlement.method === "CARD" ||
    input.settlement.method === "SPLIT";
  const [originalReceipt] =
    cashOrCard && recordedResult?.payoutAmount == null && receiptId != null
      ? await tx
          .select({ amount: receipts.amount })
          .from(receipts)
          .where(
            and(
              eq(receipts.id, Number(receiptId)),
              eq(receipts.direction, "OUT"),
            ),
          )
          .for("share")
          .limit(1)
      : [];
  if (
    !recordedResult &&
    !money(entry.amount ?? "0")
      .abs()
      .eq(money(input.settlement.totalAmount))
  )
    throw identityError();
  if (
    !recordedResult &&
    (input.settlement.method === "STORE_CREDIT" ||
      (cashOrCard && !originalReceipt))
  )
    throw identityError();
  if (
    recordedResult &&
    input.settlement.method === "STORE_CREDIT" &&
    recordedResult.debtOffsetAmount == null
  )
    throw identityError();
  if (
    recordedResult &&
    cashOrCard &&
    recordedResult.payoutAmount == null &&
    !originalReceipt
  )
    throw identityError();
  const payoutAmount = money(
    recordedResult?.payoutAmount ?? originalReceipt?.amount ?? "0",
  ).toFixed(2);
  const debtOffsetAmount = money(
    recordedResult?.debtOffsetAmount ??
      (input.settlement.method === "CREDIT_OFFSET"
        ? input.settlement.totalAmount
        : cashOrCard
          ? Decimal.max(
              0,
              money(input.settlement.totalAmount).minus(payoutAmount),
            ).toFixed(2)
          : "0"),
  ).toFixed(2);

  return {
    ok: true as const,
    returnNumber,
    receiptId: receiptId == null ? null : Number(receiptId),
    payoutAmount,
    debtOffsetAmount,
    customerName: input.customer?.name?.trim() || "زبون عابر",
    customerPhone: input.customer?.phone?.trim() || null,
    originalInvoiceNumber: input.invoiceNumber,
    disposition: input.disposition,
    totalAmount: input.settlement.totalAmount,
    method: input.settlement.method,
    reference: input.settlement.reference,
    itemsCount: input.items.length,
    items: input.items.map((i) => ({
      name: i.productName,
      quantity: i.quantity,
      unitPrice: i.unitPrice,
      barcode: i.barcode,
    })),
    dateStr: recordDate.toLocaleDateString("ar-IQ-u-nu-latn", {
      year: "numeric",
      month: "long",
      day: "numeric",
    }),
    timeStr: recordDate.toLocaleTimeString("ar-IQ-u-nu-latn", {
      hour: "2-digit",
      minute: "2-digit",
    }),
    idempotentReplay: true as const,
    noCashNoAccount:
      input.settlement.method === "CREDIT_OFFSET" && entry.customerId == null,
  };
}

export async function executeSalesReturnCartOperation(
  input: SalesReturnCartInput,
  actor: SalesReturnCartActor,
  hooks: SalesReturnCartHooks,
) {
  const isCompanyWideAdmin = actor.role === "admin" || (actor as { isOwner?: boolean }).isOwner === true;
  if (actor.branchId == null && !isCompanyWideAdmin) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: appErrorMessage({
        what: "تعذر تنفيذ مرتجع المبيعات",
        why: "لا يوجد فرع مُسنَد لحسابك الحالي",
        doThis:
          "سجّل الدخول بحسابٍ مُسنَدٍ لفرعٍ تشغيليّ لتنفيذ المرتجع النقديّ/المخزنيّ",
      }),
    });
  }
  let resolvedActorBranchId = actor.branchId != null ? Number(actor.branchId) : null;
  if (resolvedActorBranchId == null && isCompanyWideAdmin) {
    const db = getDb();
    const firstInvId = (input as { invoiceId?: number | null }).invoiceId ?? null;
    const firstInvoiceItemId =
      input.items.find((it) => it.invoiceItemId != null)?.invoiceItemId ?? null;
    if (db && firstInvId != null) {
      const [invRow] = await db
        .select({ branchId: invoices.branchId })
        .from(invoices)
        .where(eq(invoices.id, Number(firstInvId)))
        .limit(1);
      if (invRow?.branchId != null) {
        resolvedActorBranchId = Number(invRow.branchId);
      }
    } else if (db && firstInvoiceItemId != null) {
      const [itemRow] = await db
        .select({ branchId: invoices.branchId })
        .from(invoiceItems)
        .innerJoin(invoices, eq(invoices.id, invoiceItems.invoiceId))
        .where(eq(invoiceItems.id, Number(firstInvoiceItemId)))
        .limit(1);
      if (itemRow?.branchId != null) {
        resolvedActorBranchId = Number(itemRow.branchId);
      }
    }
    if (resolvedActorBranchId == null) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعذر تحديد فرع تنفيذ المرتجع",
          why: "حساب الإدارة غير مقيد بفرع محدد ولم تتضمن السلة فاتورة مرجعية لتحديد الفرع",
          doThis: "اربط بند المرتجع بفاتورته الأصلية أو نفّذ المرتجع من حساب فرع محدد",
        }),
      });
    }
  }
  const actorBranchId = Number(resolvedActorBranchId);
  const clientRequestId = input.clientRequestId?.trim() || null;
  const requestFingerprint = clientRequestId ? idempotencyHash(input) : null;

  return retryOnDup(async () => {
    return withTx(
      async (tx) => {
        if (clientRequestId) {
          const existingRefId = await checkIdempotency(
            tx,
            "sale.return_cart",
            clientRequestId,
            requestFingerprint,
          );
          if (existingRefId != null) {
            return replaySalesReturnCartResult(
              tx,
              existingRefId,
              input,
              actorBranchId,
              actor.id,
              actor.role,
            );
          }
        }

        const currentOperationUser = await loadOperationUserTx(tx, actor.id);
        const currentApprovalAllowed =
          currentOperationUser.isOwner === true ||
          (storedCanonicalOperationAllowed(
            currentOperationUser,
            "salesControl.approve",
          ) ??
            moduleAccessAllowed(
              currentOperationUser.role,
              currentOperationUser.permissionsOverride as PermissionMap | null,
              "sales",
              "FULL",
              ["manager", "admin"],
            ));
        const directLimitsApply = !currentApprovalAllowed;
        const currentOperationalAuthority =
          await loadCurrentOperationalAuthorityTx(tx, actor.id);
        if (
          (!isCompanyWideAdmin && currentOperationalAuthority.branchId !== actorBranchId) ||
          currentOperationalAuthority.role !== actor.role
        ) {
          throw new TRPCError({
            code: "CONFLICT",
            message: appErrorMessage({
              what: "تعذر تثبيت تفويض المرتجع",
              why: "تغير دور الحساب أو فرعه أثناء تنفيذ المرتجع",
              doThis: "حدث الصفحة وأعد المرتجع بصلاحيات الحساب الحالية",
            }),
          });
        }
        const legacyCartReturnAllowed =
          moduleAccessAllowed(
            currentOperationUser.role,
            currentOperationUser.permissionsOverride as PermissionMap | null,
            "sales",
            "FULL",
            ["cashier", "manager"],
          ) ||
          moduleAccessAllowed(
            currentOperationUser.role,
            currentOperationUser.permissionsOverride as PermissionMap | null,
            "workorders",
            "FULL",
            ["cashier", "manager", "print_operator"],
          ) ||
          moduleAccessAllowed(
            currentOperationUser.role,
            currentOperationUser.permissionsOverride as PermissionMap | null,
            "pos",
            "FULL",
            ["cashier", "manager", "print_operator"],
          );
        const canonicalCartReturnAllowed = await assertOperationAuthorityTx(
          tx,
          {
            userId: actor.id,
            branchId: actorBranchId,
            role: actor.role,
          },
          "returns.executeSalesReturnCart",
          legacyCartReturnAllowed,
        );
        const currentCartReturnAllowed =
          canonicalCartReturnAllowed || legacyCartReturnAllowed;

        await assertPeriodOpen(tx, new Date());

        const now = new Date();

        const customerName = input.customer?.name?.trim() || "زبون عابر";
        const customerPhone = input.customer?.phone?.trim() || null;
        const returnReason =
          input.reason?.trim() ||
          (input.disposition === "RESTOCK"
            ? "مرتجع مبيعات — إعادة للرف"
            : "مرتجع مبيعات — إتلاف وتسجيل خسارة");
        const hasExtraChargeLines = Boolean(
          input.extraChargeLines && input.extraChargeLines.length > 0,
        );
        if (hasExtraChargeLines && !input.invoiceNumber?.trim()) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: appErrorMessage({
              what: "تعذر إرجاع الأجور الإضافية بدون فاتورة",
              why: "بنود الأجور الإضافية مرتبطة بفاتورة محددة ولا تُرجع في المرتجع العابر بلا فاتورة",
              doThis: "أدخل رقم الفاتورة الأصلية ثم نفّذ المرتجع",
            }),
          });
        }
        let lockedCartExtraCharges: LockedInvoiceExtraChargesState | null = null;
        let selectedCartExtraValue = money(0);
        const returnTotalDec = new Decimal(input.settlement.totalAmount);
        if (returnTotalDec.lte(0)) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: appErrorMessage({
              what: "مبلغ المرتجع غير صالح",
              why: "يجب أن يكون إجمالي مبلغ المرتجع أكبر من صفر",
              doThis: "تحقق من كميات وأسعار الأصناف في سلة المرتجع",
            }),
          });
        }

        if (
          !input.invoiceNumber?.trim() &&
          input.settlement.method === "STORE_CREDIT"
        ) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: appErrorMessage({
              what: "تعذر إيداع رصيد المتجر",
              why: "إيداع رصيد المتجر يتطلّب ربطَ المرتجع بالفاتورة الأصليّة — لا يُنشأ رصيدٌ دائنٌ لعميلٍ بلا بيعٍ موثَّق",
              doThis:
                "أدخل رقم الفاتورة الأصليّة، أو اختر استرداداً نقدياً/بالبطاقة للمرتجع العابر",
            }),
          });
        }
        if (
          !input.invoiceNumber?.trim() &&
          input.settlement.method === "SPLIT"
        ) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: appErrorMessage({
              what: "تعذّر تنفيذ الاسترداد المقسوم بلا فاتورة أصلية",
              why: "الاسترداد المقسوم بين النقد والبطاقة يتطلب ربط المرتجع بالفاتورة الأصلية للتحقق من سقف البطاقة المقبوض",
              doThis: "أدخل رقم الفاتورة الأصلية أولاً ثم نفّذ الاسترداد المقسوم",
            }),
          });
        }
        if (
          !input.invoiceNumber?.trim() &&
          input.settlement.method === "CREDIT_OFFSET"
        ) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: appErrorMessage({
              what: "تعذر تنفيذ معادلة الذمة",
              why: "طريقة معادلة الذمم تتطلب ربط المرتجع بالفاتورة الأصلية الآجلة",
              doThis:
                "أدخل رقم الفاتورة الأصلية، أو اختر استرداداً نقدياً/بالبطاقة للمرتجع العابر",
            }),
          });
        }
        const cartVariantIds = Array.from(
          new Set(input.items.map((i) => Number(i.variantId))),
        );
        if (cartVariantIds.length > 0) {
          const digitalProductRows = await tx
            .select({
              variantId: productVariants.id,
              productName: products.name,
            })
            .from(productVariants)
            .innerJoin(products, eq(productVariants.productId, products.id))
            .where(
              and(
                inArray(productVariants.id, cartVariantIds),
                eq(products.productType, "DIGITAL_CARD"),
              ),
            );
          if (digitalProductRows.length > 0) {
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: appErrorMessage({
                what: "تعذّر تسجيل المرتجع",
                why: `السلة تحوي ${digitalProductRows.length} صنفاً من الكروت الرقمية، والكرت يصدر من جهاز المزوّد وقد يكون استُهلك — فإعادته عكسٌ ماليّ يحتاج تأكيد المزوّد لا إعادةَ بضاعةٍ إلى الرفّ`,
                doThis:
                  "أزِل بنود الكروت من هذا المرتجع وأرجِع بقيّة الأصناف؛ ثمّ افتح شاشة «عكس بيع الكروت» ليقرّرها المدير مع المزوّد",
              }),
            });
          }
        }
        if (!input.invoiceNumber?.trim()) {
          let computedWalkInTotal = money(0);
          for (const itm of input.items) {
            const itemUnitPrice = money(itm.unitPrice);
            if (itemUnitPrice.lte(0)) {
              throw new TRPCError({
                code: "BAD_REQUEST",
                message: appErrorMessage({
                  what: "سعر الصنف المرتجع غير صالح",
                  why: `يجب أن يكون سعر الوحدة للصنف «${itm.productName}» أكبر من صفر في المرتجع العابر`,
                  doThis:
                    "تحقق من سعر الصنف في سلة المرتجع أو اربط المرتجع بالفاتورة الأصلية",
                }),
              });
            }
            computedWalkInTotal = computedWalkInTotal.plus(
              itemUnitPrice.times(itm.quantity),
            );
          }
          const roundedWalkInTotal = round2(computedWalkInTotal);
          if (!round2(returnTotalDec).eq(roundedWalkInTotal)) {
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: appErrorMessage({
                what: "مبلغ تسوية المرتجع غير مطابق لمجموع السلة",
                why: `مبلغ التسوية (${round2(returnTotalDec).toFixed(2)} د.ع) لا يطابق مجموع كميات وأسعار الأصناف في السلة (${roundedWalkInTotal.toFixed(2)} د.ع)`,
                doThis:
                  "أعد احتساب السلة وتأكد من تطابق إجمالي التسوية مع مجموع البنود قبل تنفيذ المرتجع",
              }),
            });
          }
        }
        if (directLimitsApply && !input.invoiceNumber?.trim()) {
          for (const itm of input.items) {
            const itemUnitPrice = money(itm.unitPrice);
            const [unitRow] =
              itm.productUnitId != null
                ? await tx
                    .select({ id: productUnits.id })
                    .from(productUnits)
                    .where(
                      and(
                        eq(productUnits.id, itm.productUnitId),
                        eq(productUnits.variantId, itm.variantId),
                      ),
                    )
                    .limit(1)
                : await tx
                    .select({ id: productUnits.id })
                    .from(productUnits)
                    .where(
                      and(
                        eq(productUnits.variantId, itm.variantId),
                        eq(productUnits.isBaseUnit, true),
                      ),
                    )
                    .limit(1);
            const [retailPriceRow] = unitRow
              ? await tx
                  .select({ price: productPrices.price })
                  .from(productPrices)
                  .where(
                    and(
                      eq(productPrices.productUnitId, unitRow.id),
                      eq(productPrices.priceTier, "RETAIL"),
                    ),
                  )
                  .limit(1)
              : [undefined];
            const catalogRetailPrice =
              retailPriceRow?.price != null
                ? round2(money(retailPriceRow.price))
                : null;
            if (
              catalogRetailPrice == null ||
              catalogRetailPrice.lte(0) ||
              !round2(itemUnitPrice).eq(catalogRetailPrice)
            ) {
              throw new TRPCError({
                code: "PRECONDITION_FAILED",
                message: appErrorMessage({
                  what: "يتطلب المرتجع موافقة المدير",
                  why:
                    catalogRetailPrice == null || catalogRetailPrice.lte(0)
                      ? `الصنف «${itm.productName}» لا يملك سعر بيع تجزئة معتمداً في الكتالوج للمرتجع العابر بلا فاتورة`
                      : `سعر الوحدة المدخل للصنف «${itm.productName}» (${round2(itemUnitPrice).toFixed(2)} د.ع) يختلف عن سعر البيع المعتمد (${catalogRetailPrice.toFixed(2)} د.ع) في المرتجع العابر بلا فاتورة`,
                  doThis:
                    "التزم بسعر البيع المعتمد للصنف في المرتجع العابر، أو اربط المرتجع بالفاتورة الأصلية ليعتمده المدير",
                }),
              });
            }
          }
          let walkInDrawerHasFunds = true;
          let walkInSameOpenShift = input.settlement.method !== "CASH";
          if (input.settlement.method === "CASH") {
            const walkInShiftId =
              input.settlement.shiftId ??
              (await openShiftIdTx(tx, actor.id, actorBranchId));
            if (walkInShiftId != null) {
              const [walkInShift] = await tx
                .select()
                .from(shifts)
                .where(
                  and(
                    eq(shifts.id, Number(walkInShiftId)),
                    eq(shifts.branchId, actorBranchId),
                  ),
                )
                .for("update")
                .limit(1);
              walkInSameOpenShift =
                walkInShift != null &&
                walkInShift.status === "OPEN" &&
                Number(walkInShift.userId) === Number(actor.id);
              if (walkInSameOpenShift && returnTotalDec.gt(0)) {
                const lockedDrawer = await lockCashSourceForUpdate(tx, {
                  branchId: actorBranchId,
                  cashBucket: "DRAWER",
                  shiftId: Number(walkInShiftId),
                });
                walkInDrawerHasFunds = (
                  await computeDrawerCashBalance(
                    tx,
                    Number(walkInShiftId),
                    lockedDrawer.openingBalance ?? "0",
                  )
                ).gte(returnTotalDec);
              }
            }
          }
          const walkInDecision = evaluateRefundOperationalDecision({
            operationAllowed: currentCartReturnAllowed,
            sameBranch: true,
            ownsTransaction: true,
            sameOpenShift: walkInSameOpenShift,
            cashSourceReady: walkInSameOpenShift,
            sameBusinessDay: true,
            accountingPeriodOpen: true,
            hasDownstreamEffects: false,
            hasSourceDocument: true,
            refundAmountIqd: returnTotalDec.toFixed(2),
            maxRefundAmountIqd:
              currentOperationalAuthority.caps.maxRefundAmountIqd,
            refundMethod: input.settlement.method,
            originalPaymentMethods: [input.settlement.method],
            originalPaymentAmounts: {
              [input.settlement.method]: returnTotalDec.toFixed(2),
            },
            drawerHasFunds: walkInDrawerHasFunds,
            approvalOperation: "salesControl.requestReturn",
          });
          if (walkInDecision.result !== "DIRECT") {
            throw new TRPCError({
              code: "PRECONDITION_FAILED",
              message: appErrorMessage({
                what: "يتطلب المرتجع موافقة المدير",
                why: walkInDecision.reason,
                doThis:
                  "تحقق من التزام المرتجع بسقف الاسترداد المسموح وتوفر النقد في درج ورديتك، أو اربط المرتجع بالفاتورة الأصلية ليعتمده المدير",
              }),
            });
          }
        }

        let matchedInvoice: typeof invoices.$inferSelect | null = null;
        let matchedDeliveryPreview: {
          id: number;
          partyId: number;
          branchId: number;
          invoiceId: number;
          consignmentNumber: string;
          codAmount: string;
          collectedAmount: string | null;
          counterSettledAmount: string | null;
          status: string;
          parcelStatus: string;
          moneyStatus:
            | "NOT_APPLICABLE"
            | "UNSETTLED"
            | "PARTIAL"
            | "SETTLED"
            | "CANCELLED"
            | "WRITTEN_OFF";
          remittanceId: number | null;
          custodyRecognizedAt?: Date | null;
        } | null = null;
        let invoiceItemRows: Array<typeof invoiceItems.$inferSelect> = [];
        const resolvedBaseQtyByItem = new Map<
          SalesReturnCartInput["items"][number],
          number
        >();
        const resolvedRevenueByItem = new Map<
          SalesReturnCartInput["items"][number],
          Decimal
        >();
        let returnedTaxDec = money(0);
        let matchedSourcePaid = money(0);
        let matchedDebtAndCustodyCap = money(0);
        let matchedActualPayout = money(0);
        let matchedActualDebtOffset = money(0);
        let useInvoiceReturnCore = false;
        let coreLines: Array<{ invoiceItemId: number; baseQuantity: number }> =
          [];
        let generatedReceiptId: number | null = null;
        let returnLedgerEntryId = 0;

        if (input.invoiceNumber?.trim()) {
          const rawNo = input.invoiceNumber.trim();
          const strippedNo = rawNo.replace(/^INV-/i, "");
          const prefixedNo = `INV-${strippedNo}`;
          const cartInvoiceScope =
            hooks.resolveOperationUserScope(currentOperationUser);
          const cartInvoiceChannelCondition =
            buildInvoiceChannelCondition(cartInvoiceScope);

          const [invPreview] = await tx
            .select({
              id: invoices.id,
              branchId: invoices.branchId,
              status: invoices.status,
              sourceType: invoices.sourceType,
            })
            .from(invoices)
            .leftJoin(shifts, eq(invoices.shiftId, shifts.id))
            .where(
              and(
                or(
                  eq(invoices.invoiceNumber, rawNo),
                  eq(invoices.invoiceNumber, strippedNo),
                  eq(invoices.invoiceNumber, prefixedNo),
                ),
                cartInvoiceScope ? cartInvoiceChannelCondition : sql`1=0`,
              ),
            )
            .limit(1);

          if (!invPreview) {
            throw new TRPCError({
              code: "NOT_FOUND",
              message: appErrorMessage({
                what: "تعذر العثور على الفاتورة المحددة",
                why: `لا توجد فاتورة بالرقم «${input.invoiceNumber.trim()}» مسجلة في النظام`,
                doThis: "تأكد من صحة رقم الفاتورة أو رمز الباركود المدخل",
              }),
            });
          }

          if (invPreview.sourceType === "WORKORDER") {
            throw new TRPCError({
              code: "PRECONDITION_FAILED",
              message: appErrorMessage({
                what: "تعذّر تسجيل المرتجع",
                why: "فاتورة أمر الشغل لا تقبل المرتجع المباشر من مسار المبيعات",
                doThis: "توجّه إلى شاشة أمر الشغل ونفّذ عكس التسليم من هناك",
              }),
            });
          }

          const [deliveryPreview] = await tx
            .select({
              id: deliveryConsignments.id,
              partyId: deliveryConsignments.partyId,
              branchId: deliveryConsignments.branchId,
              invoiceId: deliveryConsignments.invoiceId,
              consignmentNumber: deliveryConsignments.consignmentNumber,
              codAmount: deliveryConsignments.codAmount,
              collectedAmount: deliveryConsignments.collectedAmount,
              counterSettledAmount: deliveryConsignments.counterSettledAmount,
              status: deliveryConsignments.status,
              parcelStatus: deliveryConsignments.parcelStatus,
              moneyStatus: deliveryConsignments.moneyStatus,
              remittanceId: deliveryConsignments.remittanceId,
              custodyRecognizedAt: deliveryConsignments.custodyRecognizedAt,
            })
            .from(deliveryConsignments)
            .where(
              and(
                eq(deliveryConsignments.invoiceId, invPreview.id),
                ne(deliveryConsignments.status, "CANCELLED"),
              ),
            )
            .limit(1);

          if (deliveryPreview) {
            await tx
              .select({ id: deliveryParties.id })
              .from(deliveryParties)
              .where(eq(deliveryParties.id, Number(deliveryPreview.partyId)))
              .for("update")
              .limit(1);

            const [lockedDelivery] = await tx
              .select({
                id: deliveryConsignments.id,
                partyId: deliveryConsignments.partyId,
                branchId: deliveryConsignments.branchId,
                invoiceId: deliveryConsignments.invoiceId,
                consignmentNumber: deliveryConsignments.consignmentNumber,
                codAmount: deliveryConsignments.codAmount,
                collectedAmount: deliveryConsignments.collectedAmount,
                counterSettledAmount: deliveryConsignments.counterSettledAmount,
                status: deliveryConsignments.status,
                parcelStatus: deliveryConsignments.parcelStatus,
                moneyStatus: deliveryConsignments.moneyStatus,
                remittanceId: deliveryConsignments.remittanceId,
                custodyRecognizedAt: deliveryConsignments.custodyRecognizedAt,
              })
              .from(deliveryConsignments)
              .where(eq(deliveryConsignments.id, Number(deliveryPreview.id)))
              .for("update")
              .limit(1);
            const currentDelivery = lockedDelivery ?? deliveryPreview;
            if (currentDelivery.invoiceId == null) {
              throw new TRPCError({
                code: "CONFLICT",
                message: appErrorMessage({
                  what: "تعذّر ربط مرتجع الفاتورة",
                  why: "الإرسالية لا تحمل فاتورة بيع حالية",
                  doThis:
                    "افتح مستند مصدر الإرسالية واستخدم مسار رجوع طلب التجهيز أو المعالجة المخصص",
                }),
              });
            }
            matchedDeliveryPreview = {
              ...currentDelivery,
              invoiceId: currentDelivery.invoiceId,
            };
          } else {
            await tx
              .select({ id: deliveryConsignments.id })
              .from(deliveryConsignments)
              .where(eq(deliveryConsignments.invoiceId, invPreview.id))
              .for("update");
          }

          const [found] = await tx
            .select()
            .from(invoices)
            .where(eq(invoices.id, invPreview.id))
            .for("update")
            .limit(1);

          if (!found) {
            throw new TRPCError({
              code: "NOT_FOUND",
              message: appErrorMessage({
                what: "تعذر العثور على الفاتورة المحددة",
                why: `لا توجد فاتورة بالرقم «${input.invoiceNumber.trim()}» مسجلة في النظام`,
                doThis: "تأكد من صحة رقم الفاتورة أو رمز الباركود المدخل",
              }),
            });
          }

          if (
            cartInvoiceScope === "reception" ||
            cartInvoiceScope === "print"
          ) {
            const [lockedShift] =
              found.shiftId != null
                ? await tx
                    .select({ shiftType: shifts.shiftType })
                    .from(shifts)
                    .where(eq(shifts.id, Number(found.shiftId)))
                    .limit(1)
                : [];
            const lockedChannel = deriveInvoiceChannel({
              sourceType: found.sourceType,
              shiftType: lockedShift?.shiftType,
            });
            const channelMatches =
              cartInvoiceScope === "reception"
                ? lockedChannel === "RECEPTION"
                : lockedChannel === "PRINT";
            if (!channelMatches) {
              throw new TRPCError({
                code: "NOT_FOUND",
                message: appErrorMessage({
                  what: "تعذر العثور على الفاتورة المحددة",
                  why: `لا توجد فاتورة بالرقم «${input.invoiceNumber.trim()}» مسجلة في النظام`,
                  doThis: "تأكد من صحة رقم الفاتورة أو رمز الباركود المدخل",
                }),
              });
            }
          }

          if (found.sourceType === "WORKORDER") {
            throw new TRPCError({
              code: "PRECONDITION_FAILED",
              message: appErrorMessage({
                what: "تعذّر تسجيل المرتجع",
                why: "فاتورة أمر الشغل لا تقبل المرتجع المباشر من مسار المبيعات",
                doThis: "توجّه إلى شاشة أمر الشغل ونفّذ عكس التسليم من هناك",
              }),
            });
          }

          if (
            actor.role !== "admin" &&
            found.branchId != null &&
            Number(found.branchId) !== actorBranchId
          ) {
            throw new TRPCError({
              code: "FORBIDDEN",
              message: appErrorMessage({
                what: "تعذر إرجاع الفاتورة من هذا الفرع",
                why: `الفاتورة صادرة من الفرع رقم (${Number(found.branchId)}) وأنت تعمل على الفرع (${actorBranchId}). يُحظر إرجاع فواتير الفروع الأخرى بدون صلاحية إدارية لمنع تكرار الصرف واختلال صناديق الفروع`,
                doThis:
                  "وجّه العميل إلى الفرع المصدِر للفاتورة أو اطلب من المدير العام تنفيذ المرتجع بصلاحيته العابرة للفروع. يُحظر صرف مرتجع عابر لفاتورة مسجلة بفرع آخر منعاً لازدواجية الصرف",
              }),
            });
          }

          if (clientRequestId) {
            const existingAfterLock = await checkIdempotency(
              tx,
              "sale.return_cart",
              clientRequestId,
              requestFingerprint,
              { forUpdate: true },
            );
            if (existingAfterLock != null) {
              return replaySalesReturnCartResult(
                tx,
                existingAfterLock,
                input,
                actorBranchId,
                actor.id,
                actor.role,
              );
            }
          }

          lockedCartExtraCharges =
            hasExtraChargeLines || found.status === "RETURNED"
              ? await lockInvoiceExtraChargesForReversalTx(tx, Number(found.id))
              : null;
          if (hasExtraChargeLines && lockedCartExtraCharges) {
            const lineById = new Map(
              lockedCartExtraCharges.summary.lines.map((l) => [l.chargeId, l]),
            );
            const seenIds = new Set<number>();
            for (const sel of input.extraChargeLines!) {
              if (seenIds.has(Number(sel.chargeId))) {
                throw new TRPCError({
                  code: "BAD_REQUEST",
                  message: appErrorMessage({
                    what: "تعذر تنفيذ المرتجع",
                    why: `الأجر الإضافي #${sel.chargeId} مكرر في السلة`,
                    doThis: "احذف التكرار ثم أعد المحاولة",
                  }),
                });
              }
              seenIds.add(Number(sel.chargeId));
              const line = lineById.get(Number(sel.chargeId));
              if (!line || money(line.remainingAmount).lte(0)) {
                throw new TRPCError({
                  code: "BAD_REQUEST",
                  message: appErrorMessage({
                    what: "بند الأجر الإضافي غير صالح للإرجاع",
                    why: `الأجر الإضافي #${sel.chargeId} غير مرتبط بالفاتورة أو سبق إرجاعه`,
                    doThis: "حدّث الفاتورة وأعد المحاولة",
                  }),
                });
              }
              const maxRem = round2(money(line.remainingAmount));
              const amt =
                sel.amount != null ? round2(money(sel.amount)) : maxRem;
              if (amt.lte(0) || amt.gt(maxRem)) {
                throw new TRPCError({
                  code: "BAD_REQUEST",
                  message: appErrorMessage({
                    what: "مبلغ الأجر الإضافي يتجاوز المتبقي",
                    why: `المطلوب (${amt.toFixed(2)} د.ع) يتجاوز المتبقي (${maxRem.toFixed(2)} د.ع)`,
                    doThis: `أدخل مبلغاً لا يتجاوز ${maxRem.toFixed(2)} د.ع`,
                  }),
                });
              }
              selectedCartExtraValue = round2(selectedCartExtraValue.plus(amt));
            }
          }
          const allowExtraOnlyOnReturned =
            found.status === "RETURNED" &&
            hasExtraChargeLines &&
            input.items.length === 0 &&
            Boolean(lockedCartExtraCharges?.summary.hasRemaining);
          if (isDeadInvoice(found.status) && !allowExtraOnlyOnReturned) {
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: appErrorMessage({
                what: "لا يمكن تنفيذ مرتجع على هذه الفاتورة",
                why: `حالة الفاتورة الحالية هي (${found.status})، وهي فاتورة ملغاة أو مستبدلة أو مرجعة بالكامل مسبقاً`,
                doThis: "تحقق من سجل الفاتورة الأصلي لتفادي تكرار المرتجع",
              }),
            });
          }

          matchedInvoice = found;
          if (
            input.customer?.customerId != null &&
            Number(input.customer.customerId) !==
              Number(found.customerId ?? 0)
          ) {
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: appErrorMessage({
                what: "عميل المرتجع لا يطابق الفاتورة",
                why: "تسوية المرتجع تتبع صاحب الفاتورة المسجل ولا تنتقل إلى حساب آخر",
                doThis:
                  "اترك الزبون العابر بلا حساب أو استخدم عميل الفاتورة نفسها",
              }),
            });
          }
          const [pendingControl] = await tx
            .select({ id: salesControlRequests.id })
            .from(salesControlRequests)
            .where(
              and(
                eq(salesControlRequests.invoiceId, found.id),
                eq(salesControlRequests.status, "PENDING"),
              ),
            )
            .for("update")
            .limit(1);
          const [pendingLegacy] = await tx
            .select({ id: returnRequests.id })
            .from(returnRequests)
            .where(
              and(
                eq(returnRequests.invoiceId, found.id),
                eq(returnRequests.status, "PENDING_APPROVAL"),
              ),
            )
            .for("update")
            .limit(1);
          if (pendingControl || pendingLegacy) {
            throw new TRPCError({
              code: "CONFLICT",
              message: appErrorMessage({
                what: "توجد معاملة رقابية معلّقة على هذه الفاتورة",
                why: "لا ينفذ مرتجع جديد قبل حسم الطلب السابق",
                doThis:
                  "اسحب طلبك السابق صراحة أو افتحه لمراجعته ثم أعد تحميل الفاتورة",
              }),
            });
          }
          if (
            input.settlement.method === "STORE_CREDIT" &&
            !input.customer?.customerId
          ) {
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: appErrorMessage({
                what: "تعذر إيداع رصيد المتجر",
                why: "طريقة استرداد رصيد المتجر تتطلب تحديد عميل مسجل في النظام لإيداع الرصيد في حسابه",
                doThis:
                  "اختر عميل الفاتورة المسجل أو حدد طريقة استرداد نقدي",
              }),
            });
          }
          // مرتجع السلة يُقيد بتاريخ المرتجع الحالي (تم التحقق منه عبر assertPeriodOpen(tx, new Date()) أعلاه)
          // لا بتاريخ الفاتورة التاريخية، مطابقةً لمسار returnService.ts حتى لا تُحجب مرتجعات فواتير الشهور المغلقة.
          await assertNoActiveInstallmentPlanAfterInvoiceLockTx(tx, {
            invoiceId: Number(matchedInvoice.id),
            operationLabel: "إرجاع الفاتورة كلياً أو جزئياً",
          });

          const goodsPaidAmount = money(matchedInvoice.paidAmount ?? "0");
          const extraPaidNet =
            hasExtraChargeLines && lockedCartExtraCharges
              ? money(lockedCartExtraCharges.summary.netPaidRemaining)
              : money(0);
          const extraUnpaidNet =
            hasExtraChargeLines && lockedCartExtraCharges
              ? money(lockedCartExtraCharges.summary.unpaidRemaining)
              : money(0);
          const paidAmount = round2(goodsPaidAmount.plus(extraPaidNet));
          // Keep reversible AR_BAD_DEBT_WRITEOFF inside the non-cash CREDIT_OFFSET allowance
          // so returning a written-off credit invoice reaches reverseExcessInvoiceBadDebtWriteOffInTx
          // without ever treating the written-off balance as refundable cash, card, or store credit.
          const remainingUnpaidAmount = round2(
            Decimal.max(
              0,
              money(matchedInvoice.total)
                .minus(money(matchedInvoice.returnedTotal ?? "0"))
                .minus(goodsPaidAmount),
            ).plus(extraUnpaidNet),
          );
          const unremittedDeliveryCustody = matchedDeliveryPreview
            ? (
                await remainingUnremittedDeliveryCustody(
                  tx,
                  Number(matchedDeliveryPreview.id),
                )
              ).total
            : money(0);
          const maxCreditOffsetAmount = round2(
            remainingUnpaidAmount.plus(unremittedDeliveryCustody),
          );
          matchedDebtAndCustodyCap = maxCreditOffsetAmount;
          const lockedRefundCaps = await loadRefundCaps(
            tx,
            Number(matchedInvoice.id),
            { lock: true, includeExtraCharges: hasExtraChargeLines },
          );
          matchedSourcePaid = Decimal.max(
            paidAmount,
            lockedRefundCaps.pool,
            unremittedDeliveryCustody,
          );
          const isPayoutMethod =
            input.settlement.method === "CASH" ||
            input.settlement.method === "CARD" ||
            input.settlement.method === "SPLIT";
          let debtOffsetPortionDec = money(0);
          if (isPayoutMethod) {
            if (hasExtraChargeLines && lockedCartExtraCharges) {
              const goodsReturnPortion = Decimal.max(
                0,
                returnTotalDec.minus(selectedCartExtraValue),
              );
              const goodsUnremittedCustody = Decimal.max(
                0,
                unremittedDeliveryCustody.minus(
                  money(
                    lockedCartExtraCharges.summary.unremittedCourierRemaining ??
                      "0",
                  ),
                ),
              );
              const goodsUnpaidAndCustodyCap = round2(
                Decimal.max(
                  0,
                  money(matchedInvoice.total)
                    .minus(money(matchedInvoice.returnedTotal ?? "0"))
                    .minus(goodsPaidAmount),
                ).plus(goodsUnremittedCustody),
              );
              const extraById = new Map(
                lockedCartExtraCharges.summary.lines.map((l) => [l.chargeId, l]),
              );
              let selectedExtraUnpaidAndCustody = money(0);
              for (const sel of input.extraChargeLines ?? []) {
                const line = extraById.get(Number(sel.chargeId));
                if (!line) continue;
                const selAmt =
                  sel.amount != null ? money(sel.amount) : money(line.remainingAmount);
                const lineNonCashCap = money(line.unpaidRemaining).plus(
                  money(line.unremittedCourierRemaining),
                );
                selectedExtraUnpaidAndCustody = selectedExtraUnpaidAndCustody.plus(
                  Decimal.min(selAmt, lineNonCashCap),
                );
              }
              debtOffsetPortionDec = round2(
                Decimal.min(goodsReturnPortion, goodsUnpaidAndCustodyCap).plus(
                  selectedExtraUnpaidAndCustody,
                ),
              );
            } else {
              debtOffsetPortionDec = Decimal.min(
                returnTotalDec,
                maxCreditOffsetAmount,
              );
            }
          }
          matchedActualDebtOffset =
            input.settlement.method === "CREDIT_OFFSET"
              ? Decimal.min(returnTotalDec, maxCreditOffsetAmount)
              : debtOffsetPortionDec;
          const actualRefundPayoutDec = isPayoutMethod
            ? round2(returnTotalDec.minus(debtOffsetPortionDec))
            : input.settlement.method === "CREDIT_OFFSET"
              ? money(0)
              : returnTotalDec;
          matchedActualPayout = isPayoutMethod
            ? actualRefundPayoutDec
            : money(0);

          if (
            isPayoutMethod &&
            (actualRefundPayoutDec.lte(0) ||
              actualRefundPayoutDec.gt(lockedRefundCaps.pool))
          ) {
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: appErrorMessage({
                what: "مبلغ الاسترداد يتجاوز المدفوع الفعلي للفاتورة",
                why: `المبلغ المطلوب استرداده (${returnTotalDec.toFixed(2)} د.ع) أكبر من إجمالي المسدد فعلياً على الفاتورة (${paidAmount.toFixed(2)} د.ع)${paidAmount.lte(0) ? " — الفاتورة آجلة بالكامل ولم يُقبض منها أي مبلغ" : ""}`,
                doThis:
                  "لا يمكن صرف مبلغ يفوق ما قبضه المحل؛ استخدم معادلة الذمة للجزء الآجل",
              }),
            });
          }
          if (
            input.settlement.method === "STORE_CREDIT" &&
            (returnTotalDec.lte(0) || returnTotalDec.gt(paidAmount))
          ) {
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: appErrorMessage({
                what: "مبلغ رصيد المتجر يتجاوز المدفوع الفعلي للفاتورة",
                why: `المبلغ المطلوب تحويله لرصيد متجر (${returnTotalDec.toFixed(2)} د.ع) أكبر من إجمالي المسدد فعلياً على الفاتورة (${paidAmount.toFixed(2)} د.ع)`,
                doThis:
                  "لا يمكن إصدار رصيد متجر يفوق ما قبضه المحل فعلياً؛ استخدم معادلة الذمة للجزء الآجل أو العهدة غير الموردة",
              }),
            });
          }
          if (
            input.settlement.method === "STORE_CREDIT" &&
            hasExtraChargeLines &&
            lockedCartExtraCharges
          ) {
            const totalExtraStorePaidCap = money(
              lockedCartExtraCharges.summary.storePaidRemaining,
            );
            const goodsStorePaidCap = round2(
              Decimal.max(0, paidAmount.minus(totalExtraStorePaidCap)),
            );
            const goodsPortionForSc = round2(
              Decimal.max(0, returnTotalDec.minus(selectedCartExtraValue)),
            );
            const extraLineByIdForSc = new Map(
              lockedCartExtraCharges.summary.lines.map((l) => [l.chargeId, l]),
            );
            let selectedExtraStorePaidCap = money(0);
            let hasOverCapExtraLine = false;
            for (const sel of input.extraChargeLines ?? []) {
              const line = extraLineByIdForSc.get(Number(sel.chargeId));
              if (!line) continue;
              const reqAmt =
                sel.amount != null
                  ? round2(money(sel.amount))
                  : round2(money(line.remainingAmount));
              const lineStorePaid = round2(money(line.storePaidRemaining));
              selectedExtraStorePaidCap = round2(
                selectedExtraStorePaidCap.plus(lineStorePaid),
              );
              if (reqAmt.gt(lineStorePaid)) {
                hasOverCapExtraLine = true;
              }
            }
            if (
              hasOverCapExtraLine ||
              selectedCartExtraValue.gt(selectedExtraStorePaidCap) ||
              goodsPortionForSc.gt(goodsStorePaidCap)
            ) {
              throw new TRPCError({
                code: "BAD_REQUEST",
                message: appErrorMessage({
                  what: "مبلغ رصيد المتجر يتجاوز المدفوع الفعلي للبند المحدّد",
                  why: `رصيد المتجر يُمنح فقط عن المبالغ المسدّدة فعلاً للمحل لكل مكوّن محدّد (مسدّد الأصناف: ${goodsStorePaidCap.toFixed(2)} د.ع، مسدّد الأجور المختارة: ${selectedExtraStorePaidCap.toFixed(2)} د.ع)`,
                  doThis:
                    "استخدم معادلة الذمة للأجزاء غير المدفوعة أو عهدة المندوب غير المورّدة، واقتصر في رصيد المتجر على ما قبضه المحل فعلياً",
                }),
              });
            }
          }
          if (
            input.settlement.method === "CARD" &&
            lockedRefundCaps.pool.gt(0) &&
            (!directLimitsApply ||
              (lockedRefundCaps.netByMethod.get("CARD") ?? money(0)).gt(0)) &&
            actualRefundPayoutDec.gt(
              lockedRefundCaps.netByMethod.get("CARD") ?? money(0),
            )
          ) {
            const cardCap =
              lockedRefundCaps.netByMethod.get("CARD") ?? money(0);
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: appErrorMessage({
                what: "مبلغ الاسترداد للبطاقة يتجاوز صافي المقبوض بالبطاقة",
                why: `المبلغ المطلوب استرداده عبر البطاقة (${actualRefundPayoutDec.toFixed(2)} د.ع) أكبر من صافي ما قُبض بالبطاقة على هذه الفاتورة (${cardCap.toFixed(2)} د.ع)`,
                doThis:
                  "استرد بالبطاقة في حدود المقبوض بالبطاقة فقط أو اختر النقد/رصيد المتجر للجزء المتبقي",
              }),
            });
          }
          if (
            input.settlement.method === "CREDIT_OFFSET" &&
            returnTotalDec.gt(maxCreditOffsetAmount)
          ) {
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: appErrorMessage({
                what: "مبلغ معادلة الذمة يتجاوز الرصيد القابل للعكس",
                why: `المبلغ المطلوب (${returnTotalDec.toFixed(2)} د.ع) أكبر من مجموع الجزء الآجل والعهدة الحية غير الموردة (${maxCreditOffsetAmount.toFixed(2)} د.ع)`,
                doThis:
                  "خفّض مبلغ معادلة الذمة إلى الرصيد القابل للعكس، وعالج أي جزء مدفوع بطريقة الدفع الأصلية",
              }),
            });
          }

          const splitCashLegDec =
            input.settlement.method === "SPLIT"
              ? round2(money(input.settlement.cashAmount ?? "0"))
              : money(0);
          const splitCardLegDec =
            input.settlement.method === "SPLIT"
              ? round2(money(input.settlement.cardAmount ?? "0"))
              : money(0);
          if (input.settlement.method === "SPLIT") {
            if (
              splitCashLegDec.lte(0) ||
              splitCardLegDec.lte(0) ||
              !round2(splitCashLegDec.plus(splitCardLegDec)).eq(actualRefundPayoutDec)
            ) {
              throw new TRPCError({
                code: "BAD_REQUEST",
                message: appErrorMessage({
                  what: "توزيع مبالغ الاسترداد المقسوم غير متطابق",
                  why: `مجموع النقد (${splitCashLegDec.toFixed(2)}) والبطاقة (${splitCardLegDec.toFixed(2)}) يجب أن يساوي صافي المسترد (${actualRefundPayoutDec.toFixed(2)} د.ع) مع كون كل جزء موجباً`,
                  doThis: "اضبط مبلغي النقد والبطاقة ليتطابق مجموعهما مع صافي المبلغ المستحق للزبون",
                }),
              });
            }
            const cardCap = lockedRefundCaps.netByMethod.get("CARD") ?? money(0);
            if (splitCardLegDec.gt(cardCap)) {
              throw new TRPCError({
                code: "BAD_REQUEST",
                message: appErrorMessage({
                  what: "حصة البطاقة تتجاوز صافي المقبوض بالبطاقة",
                  why: `حصة البطاقة المطلوبة (${splitCardLegDec.toFixed(2)} د.ع) أكبر من المقبوض بالبطاقة على هذه الفاتورة (${cardCap.toFixed(2)} د.ع)`,
                  doThis: "خفّض حصة البطاقة لتكون ضمن المقبوض بالبطاقة وأكمل الباقي نقداً",
                }),
              });
            }
            if (!input.settlement.reference?.trim()) {
              throw new TRPCError({
                code: "BAD_REQUEST",
                message: appErrorMessage({
                  what: "مرجع عملية البطاقة مطلوب للاسترداد المقسوم",
                  why: "لا يمكن قيد استرداد البطاقة دون رقم العملية المطبوع من جهاز الدفع",
                  doThis: "أدخل رقم مرجع عملية الاسترداد بالبطاقة ثم أعد المحاولة",
                }),
              });
            }
          }

          if (directLimitsApply) {
            const usesCashLeg =
              input.settlement.method === "CASH" ||
              input.settlement.method === "SPLIT";
            const cashLegToVerify =
              input.settlement.method === "SPLIT"
                ? splitCashLegDec
                : actualRefundPayoutDec;
            let drawerHasFunds = true;
            let effectiveShiftId: number | null = null;
            if (usesCashLeg) {
              if (input.settlement.shiftId != null) {
                const [selectedShift] = await tx
                  .select({
                    id: shifts.id,
                    userId: shifts.userId,
                    branchId: shifts.branchId,
                    status: shifts.status,
                  })
                  .from(shifts)
                  .where(eq(shifts.id, Number(input.settlement.shiftId)))
                  .limit(1);
                if (
                  selectedShift != null &&
                  selectedShift.status === "OPEN" &&
                  Number(selectedShift.userId) === Number(actor.id) &&
                  Number(selectedShift.branchId) ===
                    Number(matchedInvoice.branchId)
                ) {
                  effectiveShiftId = Number(selectedShift.id);
                }
              } else {
                const preferredShiftType =
                  actor.actorInvoiceScope === "reception"
                    ? "RECEPTION"
                    : actor.actorInvoiceScope === "print"
                      ? "PRINT_SERVICES"
                      : "RETAIL";
                effectiveShiftId = await openShiftIdTx(
                  tx,
                  actor.id,
                  Number(matchedInvoice.branchId),
                  preferredShiftType,
                );
              }
            }
            if (
              usesCashLeg &&
              effectiveShiftId != null &&
              cashLegToVerify.gt(0)
            ) {
              const lockedDrawer = await lockCashSourceForUpdate(tx, {
                branchId: Number(matchedInvoice.branchId),
                cashBucket: "DRAWER",
                shiftId: Number(effectiveShiftId),
              });
              drawerHasFunds = (
                await computeDrawerCashBalance(
                  tx,
                  Number(effectiveShiftId),
                  lockedDrawer.openingBalance ?? "0",
                )
              ).gte(cashLegToVerify);
            }
            const originalPaymentMethods = Array.from(
              new Set([
                ...Array.from(lockedRefundCaps.netByMethod.entries())
                  .filter(([, amount]) => amount.gt(0))
                  .map(([m]) => m),
                ...(maxCreditOffsetAmount.gt(0) ? ["CREDIT_OFFSET"] : []),
              ]),
            );
            const originalPaymentAmounts = Object.fromEntries([
              ...Array.from(lockedRefundCaps.netByMethod.entries())
                .filter(([, amount]) => amount.gt(0))
                .map(([m, amount]) => [m, amount.toFixed(2)] as const),
              ...(maxCreditOffsetAmount.gt(0)
                ? [
                    [
                      "CREDIT_OFFSET",
                      maxCreditOffsetAmount.toFixed(2),
                    ] as const,
                  ]
                : []),
            ]);
            const splitWithinOriginalRails =
              input.settlement.method === "SPLIT" &&
              splitCashLegDec.lte(
                lockedRefundCaps.netByMethod.get("CASH") ?? money(0),
              ) &&
              splitCardLegDec.lte(
                lockedRefundCaps.netByMethod.get("CARD") ?? money(0),
              );
            const decision = evaluateRefundOperationalDecision({
              operationAllowed: currentCartReturnAllowed,
              sameBranch: Number(matchedInvoice.branchId) === actorBranchId,
              ownsTransaction:
                Number(matchedInvoice.createdBy) === Number(actor.id),
              cashSourceReady:
                !usesCashLeg ||
                (input.settlement.cashBucket !== "TREASURY" &&
                  effectiveShiftId != null),
              sameOpenShift:
                !usesCashLeg ||
                (effectiveShiftId != null &&
                  (
                    lockedRefundCaps.cashNetByShift.get(
                      Number(effectiveShiftId),
                    ) ?? money(0)
                  ).gte(cashLegToVerify)),
              sameBusinessDay:
                matchedInvoice.invoiceDate.toISOString().slice(0, 10) ===
                todayUtcDate(),
              accountingPeriodOpen: true,
              hasDownstreamEffects: false,
              hasSourceDocument: true,
              refundAmountIqd:
                input.settlement.method === "CASH" ||
                input.settlement.method === "CARD" ||
                input.settlement.method === "SPLIT"
                  ? actualRefundPayoutDec.toFixed(2)
                  : input.settlement.method === "CREDIT_OFFSET"
                    ? "0.00"
                    : returnTotalDec.toFixed(2),
              sourcePaidAmountIqd: matchedSourcePaid.toFixed(2),
              maxRefundAmountIqd:
                currentOperationalAuthority.caps.maxRefundAmountIqd,
              refundMethod:
                input.settlement.method === "SPLIT" && splitWithinOriginalRails
                  ? "CASH"
                  : input.settlement.method,
              originalPaymentMethods:
                input.settlement.method === "SPLIT" && splitWithinOriginalRails
                  ? ["CASH"]
                  : originalPaymentMethods,
              originalPaymentAmounts:
                input.settlement.method === "SPLIT" && splitWithinOriginalRails
                  ? { CASH: actualRefundPayoutDec.toFixed(2) }
                  : originalPaymentAmounts,
              drawerHasFunds,
              approvalOperation: "salesControl.requestReturn",
            });
            if (decision.result !== "DIRECT") {
              throw new TRPCError({
                code: "PRECONDITION_FAILED",
                message: appErrorMessage({
                  what: "يتطلب المرتجع موافقة المدير",
                  why: decision.reason,
                  doThis:
                    "أنشئ طلب المرتجع من شاشة الفاتورة ليُراجع ويُعتمد قبل التنفيذ",
                }),
              });
            }
          }

          const goodsRemainingInvoiceTotal = Decimal.max(
            0,
            money(matchedInvoice.total).minus(
              money(matchedInvoice.returnedTotal ?? "0"),
            ),
          );
          const extraRemainingForCart =
            hasExtraChargeLines && lockedCartExtraCharges
              ? money(lockedCartExtraCharges.summary.remainingTotal)
              : money(0);
          const remainingInvoiceTotal = round2(
            goodsRemainingInvoiceTotal.plus(extraRemainingForCart),
          );
          if (remainingInvoiceTotal.lte(0)) {
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: appErrorMessage({
                what: "الفاتورة مُرتجَعة بالكامل مسبقاً",
                why: `تم استرداد كامل قيمة الفاتورة (${money(matchedInvoice.total).toFixed(2)} د.ع)، ولا يوجد أي رصيد متبقٍ للإرجاع`,
                doThis: "تحقق من سجل المرتجعات السابقة لهذه الفاتورة",
              }),
            });
          }
          if (returnTotalDec.gt(remainingInvoiceTotal)) {
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: appErrorMessage({
                what: "مبلغ المرتجع يتجاوز القيمة المتبقية للفاتورة",
                why: `مبلغ المرتجع المطلوب (${returnTotalDec.toFixed(2)} د.ع) أكبر من المتبقي غير المرتجع للفاتورة (${remainingInvoiceTotal.toFixed(2)} د.ع من أصل إجمالي ${money(matchedInvoice.total).toFixed(2)} د.ع)`,
                doThis:
                  "عدّل مبالغ وأصناف السلة لتكون ضمن حدود المتبقي الفعلي للفاتورة",
              }),
            });
          }

          invoiceItemRows = await tx
            .select()
            .from(invoiceItems)
            .where(eq(invoiceItems.invoiceId, matchedInvoice.id))
            .for("update");

          const digitalRows = await tx
            .select({ invoiceItemId: digitalSaleDetails.invoiceItemId })
            .from(digitalSaleDetails)
            .where(eq(digitalSaleDetails.invoiceId, matchedInvoice.id));
          const digitalItemIds = new Set(
            digitalRows.map((r) => Number(r.invoiceItemId)),
          );

          const accumulatedReturnedByItemId = new Map<number, number>();
          const invSubtotalDec = money(matchedInvoice.subtotal ?? "0");
          const invDiscountDec = money(matchedInvoice.discountAmount ?? "0");
          const invTaxDec = money(matchedInvoice.taxAmount ?? "0");
          const invoiceMerchandiseRevenue = round2(
            Decimal.max(0, invSubtotalDec.minus(invDiscountDec)),
          );
          const revenueItems = invoiceItemRows
            .filter((item) => !item.isGift && money(item.total ?? "0").gt(0))
            .sort((a, b) => Number(a.id) - Number(b.id));
          const itemRevenueBasis = revenueItems.reduce(
            (sum, item) => sum.plus(money(item.total ?? "0")),
            money(0),
          );
          const netRevenueByItemId = new Map<number, Decimal>();
          const netTaxByItemId = new Map<number, Decimal>();
          let allocatedInvoiceRevenue = money(0);
          let allocatedInvoiceTax = money(0);
          for (let index = 0; index < revenueItems.length; index++) {
            const item = revenueItems[index]!;
            const lineRevenue =
              index === revenueItems.length - 1
                ? round2(
                    invoiceMerchandiseRevenue.minus(allocatedInvoiceRevenue),
                  )
                : round2(
                    invoiceMerchandiseRevenue
                      .times(money(item.total ?? "0"))
                      .div(itemRevenueBasis),
                  );
            const lineTax =
              index === revenueItems.length - 1
                ? round2(invTaxDec.minus(allocatedInvoiceTax))
                : round2(
                    invTaxDec
                      .times(money(item.total ?? "0"))
                      .div(itemRevenueBasis),
                  );
            allocatedInvoiceRevenue =
              allocatedInvoiceRevenue.plus(lineRevenue);
            allocatedInvoiceTax = allocatedInvoiceTax.plus(lineTax);
            netRevenueByItemId.set(Number(item.id), lineRevenue);
            netTaxByItemId.set(Number(item.id), lineTax);
          }
          let expectedInvoiceReturnTotal = new Decimal(0);

          for (const itm of input.items) {
            const targetItem = itm.invoiceItemId
              ? invoiceItemRows.find(
                  (ii) =>
                    ii.id === itm.invoiceItemId &&
                    ii.variantId === itm.variantId,
                )
              : invoiceItemRows.find((ii) => ii.variantId === itm.variantId);

            if (!targetItem) {
              throw new TRPCError({
                code: "BAD_REQUEST",
                message: appErrorMessage({
                  what: "العنصر غير موجود في الفاتورة المرجعية",
                  why: `الصنف «${itm.productName}» (معرّف ${itm.variantId}) غير مدرج ضمن بنود الفاتورة المرجعية «${matchedInvoice.invoiceNumber}»`,
                  doThis:
                    "تحقق من الصنف الممسوح وتطابقه مع بنود الفاتورة المرجعية",
                }),
              });
            }

            if (digitalItemIds.has(Number(targetItem.id))) {
              throw new TRPCError({
                code: "BAD_REQUEST",
                message: appErrorMessage({
                  what: "تعذّر تسجيل المرتجع",
                  why: "الفاتورة تحوي بنداً من الكروت الرقمية، والكرت يصدر من جهاز المزوّد وقد يكون استُهلك — فإعادته عكسٌ ماليّ يحتاج تأكيد المزوّد لا إعادةَ بضاعةٍ إلى الرفّ",
                  doThis:
                    "أزِل بنود الكروت من هذا المرتجع وأرجِع بقيّة الأصناف؛ ثمّ افتح شاشة «عكس بيع الكروت» ليقرّرها المدير مع المزوّد",
                }),
              });
            }

            const totalBaseQty = quantityNumber(targetItem.baseQuantity ?? 0);
            const effectiveItemRevenue =
              netRevenueByItemId.get(Number(targetItem.id)) ?? money(0);
            const effectiveItemTax =
              netTaxByItemId.get(Number(targetItem.id)) ?? money(0);
            const effectiveItemTotal = round2(
              effectiveItemRevenue.plus(effectiveItemTax),
            );
            const effectiveBaseUnitPrice =
              totalBaseQty > 0
                ? effectiveItemTotal
                    .dividedBy(totalBaseQty)
                    .toDecimalPlaces(2)
                : money(0);
            const soldUnitEffectivePrice =
              Number(targetItem.quantity ?? 0) > 0
                ? round2(
                    effectiveItemTotal.dividedBy(Number(targetItem.quantity)),
                  )
                : money(targetItem.unitPrice ?? "0");
            const submittedUnitPrice = round2(money(itm.unitPrice));
            const fallbackUnitId =
              itm.productUnitId != null
                ? itm.productUnitId
                : totalBaseQty > Number(targetItem.quantity ?? 0) &&
                    submittedUnitPrice.lt(soldUnitEffectivePrice)
                  ? null
                  : targetItem.productUnitId;
            const { baseQuantity: effectiveBaseQty, conversionFactor } =
              await resolveReturnBaseQuantity(tx, itm, fallbackUnitId);

            resolvedBaseQtyByItem.set(itm, effectiveBaseQty);

            const priorReturned =
              accumulatedReturnedByItemId.get(targetItem.id) ??
              quantityNumber(targetItem.returnedBaseQuantity ?? 0);
            const remainingBaseQty = subtractQuantities(
              targetItem.baseQuantity ?? 0,
              priorReturned,
            );

            if (effectiveBaseQty > remainingBaseQty) {
              throw new TRPCError({
                code: "BAD_REQUEST",
                message: appErrorMessage({
                  what: `كمية الصنف «${itm.productName}» تتجاوز المتبقي في الفاتورة`,
                  why: `الكمية المطلوب إرجاعها بالوحدة الأساس (${effectiveBaseQty}${conversionFactor > 1 ? ` = ${itm.quantity} × معامل ${conversionFactor}` : ""}) أكبر من الكمية المتبقية غير المرتجعة (${remainingBaseQty}) من أصل (${targetItem.baseQuantity}) تم بيعها`,
                  doThis: `قلل الكمية المرتجعة لهذا الصنف إلى ما يعادل ${remainingBaseQty} بالوحدة الأساس أو أقل`,
                }),
              });
            }

            const nextReturned = addQuantities(
              priorReturned,
              effectiveBaseQty,
            );
            accumulatedReturnedByItemId.set(targetItem.id, nextReturned);

            const cumulativeReturnedValue = (returnedQty: number): Decimal => {
              const returnedQtyDec = quantityDecimal(returnedQty);
              if (totalBaseQty <= 0) {
                return round2(effectiveBaseUnitPrice.times(returnedQtyDec));
              }
              if (returnedQty >= totalBaseQty) {
                return effectiveItemTotal;
              }
              return round2(effectiveBaseUnitPrice.times(returnedQtyDec));
            };
            const expectedLineTotal = round2(
              cumulativeReturnedValue(nextReturned).minus(
                cumulativeReturnedValue(priorReturned),
              ),
            );
            const allocatedSliceTotal =
              totalBaseQty > 0
                ? allocateQuantitySliceAmount(
                    effectiveItemTotal,
                    totalBaseQty,
                    priorReturned,
                    effectiveBaseQty,
                  )
                : expectedLineTotal;
            const submittedLineTotal = round2(
              money(itm.unitPrice).times(itm.quantity),
            );
            const expectedSubmittedUnitPrice = round2(
              expectedLineTotal.dividedBy(itm.quantity),
            );
            const allocatedSubmittedUnitPrice = round2(
              allocatedSliceTotal.dividedBy(itm.quantity),
            );
            const linePriceMatches =
              submittedLineTotal.eq(expectedLineTotal) ||
              submittedLineTotal.eq(allocatedSliceTotal) ||
              submittedUnitPrice.eq(expectedSubmittedUnitPrice) ||
              submittedUnitPrice.eq(allocatedSubmittedUnitPrice) ||
              (nextReturned >= totalBaseQty &&
                conversionFactor === 1 &&
                submittedUnitPrice.eq(effectiveBaseUnitPrice));
            if (!linePriceMatches) {
              throw new TRPCError({
                code: "BAD_REQUEST",
                message: appErrorMessage({
                  what: `سعر إرجاع الصنف «${itm.productName}» لا يطابق سعر الفاتورة المرجعية`,
                  why: `قيمة البند المُدخلة (${submittedLineTotal.toFixed(2)} د.ع) تختلف عن القيمة الفعلية للبند في الفاتورة «${matchedInvoice.invoiceNumber}» (${expectedLineTotal.toFixed(2)} د.ع)`,
                  doThis:
                    "التزم بسعر البند الفعلي المسجّل في الفاتورة المرجعية وأعد احتساب السلة",
                }),
              });
            }
            const matchedLineTotal = submittedLineTotal.eq(allocatedSliceTotal)
              ? allocatedSliceTotal
              : expectedLineTotal;
            const lineTax =
              totalBaseQty > 0 && effectiveItemTax.gt(0)
                ? allocateQuantitySliceAmount(
                    effectiveItemTax,
                    totalBaseQty,
                    priorReturned,
                    effectiveBaseQty,
                  )
                : money(0);
            resolvedRevenueByItem.set(
              itm,
              round2(Decimal.max(0, matchedLineTotal.minus(lineTax))),
            );
            returnedTaxDec = round2(returnedTaxDec.plus(lineTax));
            expectedInvoiceReturnTotal =
              expectedInvoiceReturnTotal.plus(matchedLineTotal);
          }

          const isFullSelection =
            input.items.length > 0 &&
            invoiceItemRows.every(
              (item) =>
                (accumulatedReturnedByItemId.get(Number(item.id)) ??
                  quantityNumber(item.returnedBaseQuantity ?? 0)) >=
                quantityNumber(item.baseQuantity ?? 0),
            );
          const itemExpectedTotal = round2(expectedInvoiceReturnTotal);
          const goodsExpectedTotal = isFullSelection
            ? round2(
                money(matchedInvoice.total).minus(
                  money(matchedInvoice.returnedTotal ?? "0"),
                ),
              )
            : itemExpectedTotal;
          const roundedExpectedInvoiceReturnTotal = round2(
            goodsExpectedTotal.plus(selectedCartExtraValue),
          );
          if (!round2(returnTotalDec).eq(roundedExpectedInvoiceReturnTotal)) {
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: appErrorMessage({
                what: "مبلغ تسوية المرتجع غير مطابق لقيمة البنود المرتجعة من الفاتورة",
                why: `مبلغ التسوية (${round2(returnTotalDec).toFixed(2)} د.ع) لا يطابق مجموع قيمة البنود المرتجعة وفق أسعار الفاتورة المرجعية (${roundedExpectedInvoiceReturnTotal.toFixed(2)} د.ع)`,
                doThis:
                  "أعد احتساب السلة وتأكد من تطابق إجمالي التسوية مع قيمة البنود المرتجعة من الفاتورة",
              }),
            });
          }
          coreLines = invoiceItemRows
            .map((item) => ({
              invoiceItemId: Number(item.id),
              baseQuantity: subtractQuantities(
                accumulatedReturnedByItemId.get(Number(item.id)) ??
                  quantityNumber(item.returnedBaseQuantity ?? 0),
                item.returnedBaseQuantity ?? 0,
              ),
            }))
            .filter((line) => line.baseQuantity > 0);
          useInvoiceReturnCore =
            input.settlement.method === "SPLIT" ||
            ((hasExtraChargeLines ||
              input.settlement.cashBucket === "TREASURY") &&
              input.settlement.method !== "STORE_CREDIT") ||
            (isFullSelection &&
              !goodsExpectedTotal.eq(itemExpectedTotal)) ||
            (input.settlement.method === "CREDIT_OFFSET" &&
              matchedInvoice.customerId == null);
        }

        const returnDay = todayUtcDate().replace(/-/g, "");
        const returnSequence = await nextCounterValue(
          tx,
          `sales_return_cart_${actorBranchId}_${returnDay}`,
        );
        const returnNumber = `SR-${actorBranchId}-${returnDay}-${String(returnSequence).padStart(5, "0")}`;

        if (useInvoiceReturnCore && matchedInvoice) {
          const coreReason = `${returnReason.slice(0, 430)} [${returnNumber}]`;
          const isSplit = input.settlement.method === "SPLIT";
          const cashOrCard =
            input.settlement.method === "CASH" ||
            input.settlement.method === "CARD";
          const splitRefundLegs =
            isSplit && matchedActualPayout.gt(0)
              ? [
                  {
                    method: "CASH" as const,
                    amount: round2(money(input.settlement.cashAmount ?? "0")).toFixed(2),
                    shiftId:
                      input.settlement.cashBucket === "TREASURY"
                        ? null
                        : (input.settlement.shiftId ?? null),
                    cashBucket: input.settlement.cashBucket ?? null,
                    reference: null,
                  },
                  {
                    method: "CARD" as const,
                    amount: round2(money(input.settlement.cardAmount ?? "0")).toFixed(2),
                    shiftId: null,
                    cashBucket: null,
                    reference: input.settlement.reference ?? null,
                  },
                ]
              : undefined;
          const refund =
            isSplit && matchedActualPayout.gt(0)
              ? {
                  amount: round2(money(input.settlement.cashAmount ?? "0")).toFixed(2),
                  method: "CASH" as const,
                  shiftId:
                    input.settlement.cashBucket === "TREASURY"
                      ? null
                      : (input.settlement.shiftId ?? null),
                  cashBucket: input.settlement.cashBucket ?? null,
                  reference: null,
                }
              : cashOrCard && matchedActualPayout.gt(0)
                ? {
                    amount: matchedActualPayout.toFixed(2),
                    method: input.settlement.method as "CASH" | "CARD",
                    shiftId:
                      input.settlement.cashBucket === "TREASURY"
                        ? null
                        : (input.settlement.shiftId ?? null),
                    cashBucket: input.settlement.cashBucket ?? null,
                    reference: input.settlement.reference ?? null,
                  }
                : undefined;
          const coreResult = await returnSaleInTx(
            tx,
            {
              invoiceId: Number(matchedInvoice.id),
              lines: coreLines,
              ...(hasExtraChargeLines
                ? { extraChargeLines: input.extraChargeLines }
                : {}),
              restock: input.disposition === "RESTOCK",
              operatorReason: coreReason,
              ...(matchedInvoice.customerId == null
                ? {
                    resolution: {
                      kind: "IMMEDIATE_REFUND" as const,
                      amount: matchedActualPayout.toFixed(2),
                      method: cashOrCard
                        ? (input.settlement.method as "CASH" | "CARD")
                        : ("CASH" as const),
                      shiftId:
                        input.settlement.cashBucket === "TREASURY"
                          ? null
                          : (input.settlement.shiftId ?? null),
                      cashBucket: input.settlement.cashBucket ?? null,
                      reference: input.settlement.reference ?? null,
                      reason: coreReason,
                      disposition: input.disposition,
                    },
                  }
                : { refund }),
            },
            {
              userId: actor.id,
              branchId: actorBranchId,
              role: actor.role,
            },
            {
              requireUnpaidSource:
                directLimitsApply && matchedSourcePaid.isZero(),
              ...(splitRefundLegs ? { splitRefundLegs } : {}),
            },
          );
          let [entry] = await tx
            .select({ id: accountingEntries.id })
            .from(accountingEntries)
            .where(
              and(
                eq(accountingEntries.invoiceId, matchedInvoice.id),
                eq(accountingEntries.entryType, "RETURN"),
                sql`LOCATE(${`[${returnNumber}]`}, ${accountingEntries.notes}) > 0`,
              ),
            )
            .orderBy(desc(accountingEntries.id))
            .limit(1);
          if (!entry && coreLines.length === 0 && hasExtraChargeLines) {
            [entry] = await tx
              .select({ id: accountingEntries.id })
              .from(accountingEntries)
              .where(eq(accountingEntries.invoiceId, matchedInvoice.id))
              .orderBy(desc(accountingEntries.id))
              .limit(1);
          }
          if (!entry) {
            throw new TRPCError({
              code: "INTERNAL_SERVER_ERROR",
              message: appErrorMessage({
                what: "تعذر إتمام المرتجع",
                why: "لم يكتب المرتجع قيده المرجعي",
                doThis:
                  "حدّث الفاتورة وأعد العملية؛ تراجعت جميع آثار هذه المحاولة",
              }),
            });
          }
          returnLedgerEntryId = Number(entry.id);
          if (matchedActualPayout.gt(0)) {
            if (
              !("refundReceiptId" in coreResult) ||
              coreResult.refundReceiptId == null
            ) {
              throw new TRPCError({
                code: "INTERNAL_SERVER_ERROR",
                message: appErrorMessage({
                  what: "تعذر إتمام المرتجع",
                  why: "لم يحدد المرتجع سند الاسترداد الخاص به",
                  doThis:
                    "حدّث الفاتورة وأعد العملية؛ تراجعت جميع آثار هذه المحاولة",
                }),
              });
            }
            generatedReceiptId = Number(coreResult.refundReceiptId);
          }
        } else {
          const ledgerCustomerId = matchedInvoice
            ? matchedInvoice.customerId
              ? Number(matchedInvoice.customerId)
              : null
            : null;

          const allVariantIds = Array.from(
            new Set(input.items.map((i) => i.variantId)),
          );
          const kindByVariant = await classifyVariants(tx, allVariantIds);

          const consignByVariant = new Map<number, number>();
          if (allVariantIds.length > 0) {
            const crows = await tx
              .select({
                vid: productVariants.id,
                isConsign: products.isConsignment,
                cId: products.consignorId,
              })
              .from(productVariants)
              .innerJoin(products, eq(productVariants.productId, products.id))
              .where(inArray(productVariants.id, allVariantIds));
            for (const row of crows) {
              if (row.isConsign && row.cId != null) {
                consignByVariant.set(Number(row.vid), Number(row.cId));
              }
            }
          }

          if (!matchedInvoice && consignByVariant.size > 0) {
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: appErrorMessage({
                what: "تعذر تنفيذ مرتجع عابر لصنف أمانة",
                why: "أصناف الأمانة ترتبط باستحقاق مالي للمودِع على الفاتورة الأصلية ولا يمكن عكسها بدون مرجع البيع الأصلي",
                doThis:
                  "أدخل رقم الفاتورة الأصلية لتنفيذ مرتجع صنف الأمانة بدقة",
              }),
            });
          }

          const bundleVariantIds = allVariantIds.filter(
            (id) => kindByVariant.get(id) === "BUNDLE",
          );
          const bundleDefs =
            bundleVariantIds.length > 0
              ? await getBundleDefinitions(tx, bundleVariantIds)
              : new Map();

          const snapshotByItem = new Map<
            number,
            Array<{
              componentVariantId: number;
              componentBaseQuantity: number;
              issueUnitCost?: string | null;
              issueLineCost?: string | null;
            }>
          >();
          if (matchedInvoice && bundleVariantIds.length > 0) {
            const bdlItemIds = invoiceItemRows
              .filter(
                (ii) => kindByVariant.get(Number(ii.variantId)) === "BUNDLE",
              )
              .map((ii) => Number(ii.id));

            if (bdlItemIds.length > 0) {
              const snapRows = await tx
                .select({
                  invoiceItemId: invoiceItemBundleComponents.invoiceItemId,
                  componentVariantId:
                    invoiceItemBundleComponents.componentVariantId,
                  componentBaseQuantity:
                    invoiceItemBundleComponents.componentBaseQuantity,
                  issueUnitCost: invoiceItemBundleComponents.issueUnitCost,
                  issueLineCost: invoiceItemBundleComponents.issueLineCost,
                })
                .from(invoiceItemBundleComponents)
                .where(
                  inArray(
                    invoiceItemBundleComponents.invoiceItemId,
                    bdlItemIds,
                  ),
                );

              for (const r of snapRows) {
                const iid = Number(r.invoiceItemId);
                const list = snapshotByItem.get(iid) ?? [];
                list.push({
                  componentVariantId: Number(r.componentVariantId),
                  componentBaseQuantity: quantityNumber(
                    r.componentBaseQuantity,
                  ),
                  issueUnitCost: r.issueUnitCost ?? null,
                  issueLineCost: r.issueLineCost ?? null,
                });
                snapshotByItem.set(iid, list);
              }
            }
          }

          const costLookupVariantIds = Array.from(
            new Set([
              ...allVariantIds,
              ...Array.from(bundleDefs.values()).flatMap(
                (defs: Array<{ componentVariantId: number }>) =>
                  defs.map((d) => Number(d.componentVariantId)),
              ),
              ...Array.from(snapshotByItem.values()).flatMap((snaps) =>
                snaps.map((s) => Number(s.componentVariantId)),
              ),
            ]),
          );
          const costPriceByVariantId = new Map<number, Decimal>();
          if (costLookupVariantIds.length > 0) {
            const variantCostRows = await tx
              .select({
                id: productVariants.id,
                costPrice: productVariants.costPrice,
              })
              .from(productVariants)
              .where(inArray(productVariants.id, costLookupVariantIds));
            for (const row of variantCostRows) {
              costPriceByVariantId.set(
                Number(row.id),
                money(row.costPrice ?? "0"),
              );
            }
          }

          let returnedCost = new Decimal(0);
          let returnedGiftCost = new Decimal(0);
          let nonRestoredServicePaidCost = new Decimal(0);
          let nonRestoredServiceGiftCost = new Decimal(0);
          const byConsignor = new Map<
            number,
            { paid: Decimal; gift: Decimal }
          >();
          const accumulatedCostReturnedByItemId = new Map<number, number>();
          type PlannedReturnMovement =
            | {
                valued: true;
                variantId: number;
                baseQuantity: number;
                historicalValue: string;
                notes: string;
              }
            | {
                valued: false;
                variantId: number;
                baseQuantity: number;
                notes: string;
              };
          const plannedReturnMovements: PlannedReturnMovement[] = [];

          for (const itm of input.items) {
            const kind = kindByVariant.get(itm.variantId) ?? "STOCKED";

            const targetItem = matchedInvoice
              ? itm.invoiceItemId
                ? invoiceItemRows.find(
                    (ii) =>
                      ii.id === itm.invoiceItemId &&
                      ii.variantId === itm.variantId,
                  )
                : invoiceItemRows.find((ii) => ii.variantId === itm.variantId)
              : undefined;

            const isGiftLine = Boolean(targetItem?.isGift);
            const effectiveBaseQty =
              resolvedBaseQtyByItem.get(itm) ??
              (await resolveReturnBaseQuantity(tx, itm)).baseQuantity;

            let components: Array<{
              componentVariantId: number;
              componentBaseQuantity: number;
              issueUnitCost?: string | null;
              issueLineCost?: string | null;
            }> = [];

            if (kind === "BUNDLE") {
              if (itm.invoiceItemId && snapshotByItem.has(itm.invoiceItemId)) {
                components = snapshotByItem.get(itm.invoiceItemId)!;
              } else if (targetItem && snapshotByItem.has(targetItem.id)) {
                components = snapshotByItem.get(targetItem.id)!;
              } else if (matchedInvoice) {
                const matchingInvItem = invoiceItemRows.find(
                  (ii) => ii.variantId === itm.variantId,
                );
                if (matchingInvItem && snapshotByItem.has(matchingInvItem.id)) {
                  components = snapshotByItem.get(matchingInvItem.id)!;
                }
              }

              if (!components.length) {
                const def = bundleDefs.get(itm.variantId) ?? [];
                components = def.map(
                  (d: {
                    componentVariantId: number;
                    componentBaseQuantity: number;
                  }) => ({
                    componentVariantId: Number(d.componentVariantId),
                    componentBaseQuantity: quantityNumber(
                      d.componentBaseQuantity,
                    ),
                  }),
                );
              }

              if (!components.length && input.disposition === "RESTOCK") {
                throw new TRPCError({
                  code: "BAD_REQUEST",
                  message: appErrorMessage({
                    what: `تعذر إرجاع البكج «${itm.productName}» إلى المخزون`,
                    why: "البكج ليس له أي مكونات أو وصفة مسجلة في النظام",
                    doThis:
                      "راجع وصفة البكج من صفحة تعديل المنتج أو اختر مسار تالف",
                  }),
                });
              }
            }

            let lineCostShare = money(0);
            let priorCostReturned = 0;
            const resolveBundleComponentHistoricalCost = (comp: {
              componentBaseQuantity: number;
              issueUnitCost?: string | null;
              issueLineCost?: string | null;
            }): Decimal | null => {
              const compBaseQty = multiplyQuantities(
                comp.componentBaseQuantity,
                effectiveBaseQty,
              );
              if (
                targetItem &&
                comp.issueLineCost != null &&
                quantityNumber(targetItem.baseQuantity ?? 0) > 0
              ) {
                return allocateQuantitySliceAmount(
                  comp.issueLineCost,
                  quantityNumber(targetItem.baseQuantity),
                  priorCostReturned,
                  effectiveBaseQty,
                );
              }
              if (comp.issueUnitCost != null) {
                return round2(
                  money(comp.issueUnitCost).times(quantityDecimal(compBaseQty)),
                );
              }
              return null;
            };

            if (targetItem) {
              priorCostReturned =
                accumulatedCostReturnedByItemId.get(targetItem.id) ??
                quantityNumber(targetItem.returnedBaseQuantity ?? 0);
              accumulatedCostReturnedByItemId.set(
                targetItem.id,
                addQuantities(priorCostReturned, effectiveBaseQty),
              );
              const targetBaseQty = quantityNumber(
                targetItem.baseQuantity ?? 0,
              );
              if (targetItem.lineCost != null && targetBaseQty > 0) {
                lineCostShare = allocateQuantitySliceAmount(
                  targetItem.lineCost,
                  targetBaseQty,
                  priorCostReturned,
                  effectiveBaseQty,
                );
              } else if (money(targetItem.unitCost ?? "0").gt(0)) {
                lineCostShare = round2(
                  money(targetItem.unitCost).times(
                    quantityDecimal(effectiveBaseQty),
                  ),
                );
              } else if (kind === "BUNDLE" && components.length > 0) {
                for (const comp of components) {
                  const compHist = resolveBundleComponentHistoricalCost(comp);
                  if (compHist != null) {
                    lineCostShare = lineCostShare.plus(compHist);
                  } else {
                    const compBaseQty = multiplyQuantities(
                      comp.componentBaseQuantity,
                      effectiveBaseQty,
                    );
                    const compUnitCost =
                      costPriceByVariantId.get(comp.componentVariantId) ??
                      money(0);
                    lineCostShare = lineCostShare.plus(
                      round2(compUnitCost.times(quantityDecimal(compBaseQty))),
                    );
                  }
                }
              } else {
                lineCostShare = money(0);
              }
            } else if (kind === "BUNDLE") {
              for (const comp of components) {
                const compUnitCost =
                  costPriceByVariantId.get(comp.componentVariantId) ??
                  money(0);
                if (
                  input.disposition === "RESTOCK" &&
                  directLimitsApply &&
                  !matchedInvoice &&
                  compUnitCost.lte(0)
                ) {
                  throw new TRPCError({
                    code: "PRECONDITION_FAILED",
                    message: appErrorMessage({
                      what: "يتطلب المرتجع موافقة المدير",
                      why: `مكوّن البكج «${itm.productName}» لا يملك كلفة شراء معتمدة في الكتالوج لتقييم إعادة المخزون في المرتجع العابر`,
                      doThis:
                        "اربط المرتجع بالفاتورة الأصلية أو اطلب اعتماد المدير لإرجاع الصنف إلى الرف",
                    }),
                  });
                }
                const compBaseQty = multiplyQuantities(
                  comp.componentBaseQuantity,
                  effectiveBaseQty,
                );
                lineCostShare = lineCostShare.plus(
                  round2(compUnitCost.times(quantityDecimal(compBaseQty))),
                );
              }
            } else if (kind !== "SERVICE") {
              const variantUnitCost =
                costPriceByVariantId.get(itm.variantId) ?? money(0);
              if (
                input.disposition === "RESTOCK" &&
                directLimitsApply &&
                !matchedInvoice &&
                variantUnitCost.lte(0)
              ) {
                throw new TRPCError({
                  code: "PRECONDITION_FAILED",
                  message: appErrorMessage({
                    what: "يتطلب المرتجع موافقة المدير",
                    why: `الصنف «${itm.productName}» لا يملك كلفة شراء معتمدة في الكتالوج لتقييم إعادة المخزون في المرتجع العابر`,
                    doThis:
                      "اربط المرتجع بالفاتورة الأصلية أو اطلب اعتماد المدير لإرجاع الصنف إلى الرف",
                  }),
                });
              }
              lineCostShare = round2(
                variantUnitCost.times(quantityDecimal(effectiveBaseQty)),
              );
            }

            if (isGiftLine) {
              returnedGiftCost = returnedGiftCost.plus(lineCostShare);
            } else {
              returnedCost = returnedCost.plus(lineCostShare);
            }

            const cId = consignByVariant.get(Number(itm.variantId));
            if (cId != null) {
              const current = byConsignor.get(cId) ?? {
                paid: new Decimal(0),
                gift: new Decimal(0),
              };
              if (isGiftLine) current.gift = current.gift.plus(lineCostShare);
              else current.paid = current.paid.plus(lineCostShare);
              byConsignor.set(cId, current);
            } else if (kind === "SERVICE") {
              if (isGiftLine) {
                nonRestoredServiceGiftCost =
                  nonRestoredServiceGiftCost.plus(lineCostShare);
              } else {
                nonRestoredServicePaidCost =
                  nonRestoredServicePaidCost.plus(lineCostShare);
              }
            }

            if (kind === "SERVICE" || input.disposition !== "RESTOCK") {
              continue;
            }

            if (kind === "BUNDLE") {
              for (const comp of components) {
                const compBaseQty = multiplyQuantities(
                  comp.componentBaseQuantity,
                  effectiveBaseQty,
                );
                const compHistoricalValue =
                  matchedInvoice != null
                    ? resolveBundleComponentHistoricalCost(comp)
                    : null;
                const defaultCompValuation = round2(
                  (
                    costPriceByVariantId.get(comp.componentVariantId) ??
                    money(0)
                  ).times(quantityDecimal(compBaseQty)),
                );
                if (
                  matchedInvoice != null &&
                  cId == null &&
                  compHistoricalValue != null &&
                  !compHistoricalValue.eq(defaultCompValuation)
                ) {
                  plannedReturnMovements.push({
                    valued: true,
                    variantId: comp.componentVariantId,
                    baseQuantity: compBaseQty,
                    historicalValue: compHistoricalValue.toFixed(2),
                    notes: `إرجاع مكوّن بكج للرف [${returnNumber}] — مكوّن من «${itm.productName}» (${customerName})`,
                  });
                } else {
                  plannedReturnMovements.push({
                    valued: false,
                    variantId: comp.componentVariantId,
                    baseQuantity: compBaseQty,
                    notes: `إرجاع مكوّن بكج للرف [${returnNumber}] — مكوّن من «${itm.productName}» (${customerName})`,
                  });
                }
              }
            } else {
              const defaultValuation = round2(
                (costPriceByVariantId.get(itm.variantId) ?? money(0)).times(
                  quantityDecimal(effectiveBaseQty),
                ),
              );
              if (
                matchedInvoice != null &&
                cId == null &&
                !lineCostShare.eq(defaultValuation)
              ) {
                plannedReturnMovements.push({
                  valued: true,
                  variantId: itm.variantId,
                  baseQuantity: effectiveBaseQty,
                  historicalValue: lineCostShare.toFixed(2),
                  notes: `إرجاع للرف [${returnNumber}] — ${itm.productName} (${customerName})`,
                });
              } else {
                plannedReturnMovements.push({
                  valued: false,
                  variantId: itm.variantId,
                  baseQuantity: effectiveBaseQty,
                  notes: `إرجاع للرف [${returnNumber}] — ${itm.productName} (${customerName})`,
                });
              }
            }
          }

          const needsValuedRestock = plannedReturnMovements.some(
            (m) => m.valued,
          );
          const economicScope = needsValuedRestock
            ? await lockEconomicInventoryScope(
                tx,
                plannedReturnMovements.map((m) => m.variantId),
              )
            : undefined;
          for (const mv of plannedReturnMovements) {
            if (mv.valued) {
              await applyValuedInboundMovement(tx, {
                variantId: mv.variantId,
                branchId: actorBranchId,
                baseQuantity: mv.baseQuantity,
                historicalValue: mv.historicalValue,
                movementType: "RETURN",
                referenceType: "SALES_RETURN",
                documentNumber: returnNumber,
                notes: mv.notes,
                createdBy: actor.id,
              });
            } else {
              await applyMovement(tx, {
                economicScope,
                variantId: mv.variantId,
                branchId: actorBranchId,
                baseQuantity: mv.baseQuantity,
                movementType: "RETURN",
                referenceType: "SALES_RETURN",
                documentNumber: returnNumber,
                notes: mv.notes,
                createdBy: actor.id,
              });
            }
          }

          const splitDebtOffsetDec =
            matchedInvoice &&
            (input.settlement.method === "CASH" ||
              input.settlement.method === "CARD")
              ? Decimal.min(returnTotalDec, matchedDebtAndCustodyCap)
              : money(0);
          const effectivePayoutDec =
            matchedInvoice &&
            (input.settlement.method === "CASH" ||
              input.settlement.method === "CARD")
              ? round2(returnTotalDec.minus(splitDebtOffsetDec))
              : returnTotalDec;

          if (input.settlement.method === "CASH") {
            let targetShiftId = input.settlement.shiftId;
            if (!targetShiftId) {
              const myShift = await openShiftIdTx(tx, actor.id, actorBranchId);
              if (myShift) {
                targetShiftId = myShift;
              } else {
                throw new TRPCError({
                  code: "BAD_REQUEST",
                  message: appErrorMessage({
                    what: "تعذر الصرف النقدي للمرتجع",
                    why: "لم يتم تحديد درج النقدية / الوردية التي سيتم صرف المبلغ منها ولا توجد وردية مفتوحة للمستخدم",
                    doThis:
                      "اختر درج النقدية / الوردية المفتوحة من القائمة قبل التأكيد أو افتح وردية في الفرع",
                  }),
                });
              }
            }

            const [targetShift] = await tx
              .select()
              .from(shifts)
              .where(
                and(
                  eq(shifts.id, targetShiftId),
                  eq(shifts.branchId, actorBranchId),
                ),
              )
              .for("update")
              .limit(1);

            if (!targetShift || targetShift.status !== "OPEN") {
              throw new TRPCError({
                code: "BAD_REQUEST",
                message: appErrorMessage({
                  what: "تعذر الصرف من الدرج المحدد",
                  why: "الوردية المحددة غير موجودة أو مغلقة حالياً",
                  doThis:
                    "اختر وردية مفتوحة سارية في الفرع أو افتح وردية جديدة للكاشير",
                }),
              });
            }

            if (
              directLimitsApply &&
              Number(targetShift.userId) !== Number(actor.id)
            ) {
              throw new TRPCError({
                code: "PRECONDITION_FAILED",
                message: appErrorMessage({
                  what: "يتطلب الرد النقدي موافقة المدير",
                  why: "الدرج المحدد لا يخص وردية منفذ المرتجع",
                  doThis:
                    "اصرف الرد من ورديتك المفتوحة المرتبطة بالفاتورة أو أحِل المرتجع للمدير",
                }),
              });
            }

            generatedReceiptId = await hooks.postCashDrawerRefund(tx, {
              actorBranchId,
              targetShiftId,
              returnTotalDec,
              effectivePayoutDec,
              splitDebtOffsetDec,
              returnNumber,
              customerName,
              customerId: input.customer?.customerId,
              matchedInvoiceId: matchedInvoice?.id ?? null,
              ledgerCustomerId,
              userId: actor.id,
              userNameSnapshot: actor.name ?? "كاشير",
            });

            if (splitDebtOffsetDec.gt(0)) {
              const effectiveCustomerId = Number(
                input.customer?.customerId ?? matchedInvoice?.customerId,
              );
              if (effectiveCustomerId) {
                await adjustCustomerBalance(
                  tx,
                  effectiveCustomerId,
                  splitDebtOffsetDec.neg(),
                );
              }
            }
          } else if (input.settlement.method === "CARD") {
            generatedReceiptId = await recordSalesReturnCartCardReceipt(tx, {
              branchId: actorBranchId,
              amount: effectivePayoutDec,
              returnNumber,
              customerName,
              customerId: input.customer?.customerId,
              invoiceId: matchedInvoice?.id ?? null,
              reference: input.settlement.reference,
              userId: actor.id,
            });

            const refundPostingSource = splitDebtOffsetDec.isZero()
              ? {
                  roleDebits: { AR: returnTotalDec },
                  roleCredits: { CARD_BANK: returnTotalDec },
                }
              : {
                  roleDebits: { AR: effectivePayoutDec },
                  roleCredits: { CARD_BANK: effectivePayoutDec },
                };
            await postEntry(tx, {
              entryType: "PAYMENT_OUT",
              branchId: actorBranchId,
              invoiceId: matchedInvoice?.id ?? null,
              receiptId: generatedReceiptId,
              customerId: ledgerCustomerId,
              amount: effectivePayoutDec,
              notes: `استرداد بطاقة لمرتجع مبيعات [${returnNumber}]`,
              createdBy: actor.id,
              createdByNameSnapshot: actor.name ?? "كاشير",
              postingIntent: createPostingIntent(
                "PAYMENT_OUT_CUSTOMER_REFUND",
                "PAYMENT_OUT",
                [
                  debitLine("AR", effectivePayoutDec),
                  creditLine("CARD_BANK", effectivePayoutDec),
                ],
                refundPostingSource,
              ),
              postingSourceComponents: refundPostingSource,
            });

            if (splitDebtOffsetDec.gt(0)) {
              const effectiveCustomerId = Number(
                input.customer?.customerId ?? matchedInvoice?.customerId,
              );
              if (effectiveCustomerId) {
                await adjustCustomerBalance(
                  tx,
                  effectiveCustomerId,
                  splitDebtOffsetDec.neg(),
                );
              }
            }
          } else if (input.settlement.method === "CREDIT_OFFSET") {
            const effectiveCustomerId = Number(
              input.customer?.customerId ?? matchedInvoice?.customerId,
            );
            if (!effectiveCustomerId) {
              throw new TRPCError({
                code: "BAD_REQUEST",
                message: appErrorMessage({
                  what: "تعذر تنفيذ معادلة الذمة",
                  why: "طريقة معادلة الذمم تتطلب تحديد عميل مسجل في النظام لإسقاط المبلغ من حسابه الآجل",
                  doThis: "اختر العميل من CRM أو اربط الفاتورة بعميل مسجل",
                }),
              });
            }
            await adjustCustomerBalance(
              tx,
              effectiveCustomerId,
              returnTotalDec.neg(),
            );
            generatedReceiptId = null;
          } else if (input.settlement.method === "STORE_CREDIT") {
            if (!input.customer?.customerId) {
              throw new TRPCError({
                code: "BAD_REQUEST",
                message: appErrorMessage({
                  what: "تعذر إيداع رصيد المتجر",
                  why: "طريقة استرداد رصيد المتجر تتطلب تحديد عميل مسجل في النظام لإيداع الرصيد في حسابه",
                  doThis: "اختر العميل من CRM أو حدد طريقة استرداد نقدي",
                }),
              });
            }
            if (!matchedInvoice) {
              throw new TRPCError({
                code: "BAD_REQUEST",
                message: appErrorMessage({
                  what: "تعذر إيداع رصيد المتجر",
                  why: "إيداع رصيد المتجر يتطلّب ربطَ المرتجع بالفاتورة الأصليّة — لا يُنشأ رصيدٌ دائنٌ لعميلٍ بلا بيعٍ موثَّق",
                  doThis:
                    "أدخل رقم الفاتورة الأصليّة، أو اختر استرداداً نقدياً/بالبطاقة للمرتجع العابر",
                }),
              });
            }
            const goodsManualReturnDec = hasExtraChargeLines
              ? round2(Decimal.max(0, returnTotalDec.minus(selectedCartExtraValue)))
              : returnTotalDec;
            if (goodsManualReturnDec.gt(0)) {
              await adjustCustomerBalance(
                tx,
                input.customer.customerId,
                goodsManualReturnDec.neg(),
              );
            }
          }

          if (matchedInvoice && matchedInvoice.customerId != null) {
            const manualReturnedGoods = hasExtraChargeLines
              ? round2(Decimal.max(0, returnTotalDec.minus(selectedCartExtraValue)))
              : returnTotalDec;
            const projectedReturned = round2(
              money(matchedInvoice.returnedTotal ?? "0").plus(manualReturnedGoods),
            );
            const maxRetainedWriteOff = Decimal.max(
              0,
              money(matchedInvoice.total)
                .minus(projectedReturned)
                .minus(money(matchedInvoice.paidAmount ?? "0")),
            );
            await reverseExcessInvoiceBadDebtWriteOffInTx(tx, {
              invoiceId: Number(matchedInvoice.id),
              invoiceNumber: matchedInvoice.invoiceNumber,
              branchId: Number(matchedInvoice.branchId),
              customerId: Number(matchedInvoice.customerId),
              maxRetainedWriteOff,
              reason: "مرتجع سلة تجاوز الرصيد غير المشطوب",
              dedupeSuffix: `CART:${returnNumber}`,
              actorUserId: actor.id,
            });
          }

          const restock = input.disposition === "RESTOCK";
          returnedCost = round2(returnedCost);
          returnedGiftCost = round2(returnedGiftCost);
          const reversedCost = restock ? returnedCost : new Decimal(0);
          const reversedGiftCost = restock ? returnedGiftCost : new Decimal(0);
          const consignmentPaidShare = round2(
            Array.from(byConsignor.values()).reduce(
              (sum, split) => sum.plus(split.paid),
              new Decimal(0),
            ),
          );
          const consignmentGiftShare = round2(
            Array.from(byConsignor.values()).reduce(
              (sum, split) => sum.plus(split.gift),
              new Decimal(0),
            ),
          );
          nonRestoredServicePaidCost = round2(nonRestoredServicePaidCost);
          nonRestoredServiceGiftCost = round2(nonRestoredServiceGiftCost);
          const ownedReversedCost = restock
            ? round2(
                Decimal.max(
                  new Decimal(0),
                  reversedCost
                    .minus(consignmentPaidShare)
                    .minus(nonRestoredServicePaidCost),
                ),
              )
            : new Decimal(0);
          const ownedReversedGiftCost = restock
            ? round2(
                Decimal.max(
                  new Decimal(0),
                  reversedGiftCost
                    .minus(consignmentGiftShare)
                    .minus(nonRestoredServiceGiftCost),
                ),
              )
            : new Decimal(0);
          const financiallyReversedGiftCost = restock
            ? round2(
                Decimal.max(
                  new Decimal(0),
                  reversedGiftCost.minus(nonRestoredServiceGiftCost),
                ),
              )
            : new Decimal(0);

          const manualGoodsDocDec = hasExtraChargeLines
            ? round2(Decimal.max(0, returnTotalDec.minus(selectedCartExtraValue)))
            : returnTotalDec;
          const returnedRevenueDec = round2(
            manualGoodsDocDec.minus(returnedTaxDec),
          );
          let stationeryRevenue = money(0);
          let printRevenue = money(0);
          const returnClasses = new Set<
            "SERVICE" | "CONSIGNMENT" | "INVENTORY"
          >();
          for (const itm of input.items) {
            const itemRev =
              resolvedRevenueByItem.get(itm) ??
              (!matchedInvoice
                ? round2(money(itm.unitPrice).times(itm.quantity))
                : money(0));
            if (itemRev.lte(0)) continue;
            const kind = kindByVariant.get(Number(itm.variantId)) ?? "STOCK";
            const isConsign = consignByVariant.has(Number(itm.variantId));
            returnClasses.add(
              kind === "SERVICE"
                ? "SERVICE"
                : isConsign
                  ? "CONSIGNMENT"
                  : "INVENTORY",
            );
            if (kind === "SERVICE") {
              printRevenue = round2(printRevenue.plus(itemRev));
            } else {
              stationeryRevenue = round2(stationeryRevenue.plus(itemRev));
            }
          }
          const revenueSum = round2(stationeryRevenue.plus(printRevenue));
          if (!revenueSum.eq(returnedRevenueDec)) {
            const diff = round2(returnedRevenueDec.minus(revenueSum));
            if (stationeryRevenue.gt(0) || !returnClasses.has("SERVICE")) {
              stationeryRevenue = round2(
                Decimal.max(0, stationeryRevenue.plus(diff)),
              );
            } else {
              printRevenue = round2(Decimal.max(0, printRevenue.plus(diff)));
            }
          }

          const hasConsignmentReturn = returnClasses.has("CONSIGNMENT");
          const salesReturnProfile: PostingProfile =
            returnClasses.size > 1 ||
            (hasConsignmentReturn && ownedReversedCost.gt(0)) ||
            (printRevenue.gt(0) &&
              (stationeryRevenue.gt(0) || ownedReversedCost.gt(0)))
              ? "RETURN_SALE_MIXED"
              : hasConsignmentReturn
                ? "RETURN_SALE_CONSIGNMENT"
                : printRevenue.gt(0)
                  ? "RETURN_SALE_SERVICE"
                  : "RETURN_SALE_INVENTORY";

          const salesReturnSource = {
            roleDebits: {
              SALES_STATIONERY: stationeryRevenue,
              SALES_PRINT: printRevenue,
              SALES_FLEX: money(0),
              OTHER_REVENUE: money(0),
              DELIVERY_REVENUE: money(0),
              TAX_PAYABLE: returnedTaxDec,
              INVENTORY: ownedReversedCost,
            },
            roleCredits: {
              AR: manualGoodsDocDec,
              COGS: ownedReversedCost,
            },
          };
          const salesReturnIntent = createPostingIntent(
            salesReturnProfile,
            "RETURN",
            [
              ...(stationeryRevenue.gt(0)
                ? [debitLine("SALES_STATIONERY", stationeryRevenue)]
                : []),
              ...(printRevenue.gt(0)
                ? [debitLine("SALES_PRINT", printRevenue)]
                : []),
              ...(returnedTaxDec.gt(0)
                ? [debitLine("TAX_PAYABLE", returnedTaxDec)]
                : []),
              ...(manualGoodsDocDec.gt(0)
                ? [creditLine("AR", manualGoodsDocDec)]
                : []),
              ...(ownedReversedCost.gt(0)
                ? [
                    debitLine("INVENTORY", ownedReversedCost),
                    creditLine("COGS", ownedReversedCost),
                  ]
                : []),
            ],
            salesReturnSource,
          );

          if (manualGoodsDocDec.gt(0) || ownedReversedCost.gt(0)) {
            returnLedgerEntryId = await postEntry(tx, {
              entryType: "RETURN",
              branchId: actorBranchId,
              invoiceId: matchedInvoice?.id ?? null,
              receiptId: generatedReceiptId,
              customerId: ledgerCustomerId,
              amount: manualGoodsDocDec.neg(),
              revenue: returnedRevenueDec.neg(),
              taxAmount: returnedTaxDec.neg(),
              cost: ownedReversedCost.neg(),
              profit: returnedRevenueDec.minus(ownedReversedCost).neg(),
              notes: `مرتجع مبيعات سلة [${returnNumber}] — ${customerName} (${
                input.settlement.method === "CASH"
                  ? `نقدي من درج #${input.settlement.shiftId}`
                  : input.settlement.method === "CARD"
                    ? "بطاقة"
                    : input.settlement.method === "CREDIT_OFFSET"
                      ? "معادلة ذمة"
                      : "رصيد متجر"
              })`,
              createdBy: actor.id,
              createdByNameSnapshot: actor.name ?? "كاشير",
              postingIntent: salesReturnIntent,
              postingSourceComponents: salesReturnSource,
            });
          }

          if (financiallyReversedGiftCost.gt(0)) {
            const giftPosting = classifyGiftPosting(
              financiallyReversedGiftCost,
              ownedReversedGiftCost,
              -1,
            );
            await postEntry(tx, {
              entryType: "GIFT_OUT",
              branchId: actorBranchId,
              invoiceId: matchedInvoice?.id ?? null,
              customerId: ledgerCustomerId,
              revenue: new Decimal(0),
              cost: financiallyReversedGiftCost.neg(),
              profit: financiallyReversedGiftCost,
              amount: financiallyReversedGiftCost.neg(),
              createdBy: actor.id,
              createdByNameSnapshot: actor.name ?? "كاشير",
              notes: `عكس هدايا ضمن مرتجع مبيعات سلة [${returnNumber}]؛ consignmentRemainder=${toDbMoney(giftPosting.consignmentRemainder)}`,
              postingIntent: giftPosting.intent,
              postingSourceComponents: giftPosting.sourceComponents,
            });
          }

          if (consignByVariant.size > 0) {
            for (const cId of Array.from(byConsignor.keys()).sort(
              (a, b) => a - b,
            )) {
              const split = byConsignor.get(cId)!;
              const paidShare = round2(split.paid);
              const giftShare = round2(split.gift);
              const share = round2(paidShare.plus(giftShare));
              if (share.lte(0)) continue;
              await postEntry(tx, {
                entryType: "PURCHASE",
                supplierId: cId,
                invoiceId: matchedInvoice?.id ?? null,
                branchId: actorBranchId,
                amount: share.neg(),
                cost: paidShare.neg(),
                profit: paidShare,
                createdBy: actor.id,
                createdByNameSnapshot: actor.name ?? "كاشير",
                notes: `عكس استحقاق أمانة — مرتجع سلة [${returnNumber}]؛ COGS مبسّط=${toDbMoney(paidShare.neg())}`,
                postingIntent: createPostingIntent(
                  "PURCHASE_CONSIGNMENT",
                  "PURCHASE",
                  [
                    ...signedPostingLines(
                      "COGS",
                      "CONSIGNMENT_PAYABLE",
                      paidShare.neg(),
                    ),
                    ...signedPostingLines(
                      "GIFTS_PROMO",
                      "CONSIGNMENT_PAYABLE",
                      giftShare.neg(),
                    ),
                  ],
                  {
                    roleDebits: { CONSIGNMENT_PAYABLE: share },
                    roleCredits: { COGS: paidShare, GIFTS_PROMO: giftShare },
                  },
                ),
                postingSourceComponents: {
                  roleDebits: { CONSIGNMENT_PAYABLE: share },
                  roleCredits: { COGS: paidShare, GIFTS_PROMO: giftShare },
                },
              });
              await adjustSupplierBalance(tx, cId, share.neg());
              if (!restock) {
                await postEntry(tx, {
                  entryType: "PURCHASE",
                  supplierId: cId,
                  invoiceId: null,
                  branchId: actorBranchId,
                  amount: share,
                  cost: paidShare,
                  profit: paidShare.neg(),
                  createdBy: actor.id,
                  createdByNameSnapshot: actor.name ?? "كاشير",
                  notes: `استحقاق تلف مرتجع أمانة [${returnNumber}]؛ COGS مبسّط=${toDbMoney(paidShare)}`,
                  postingIntent: createPostingIntent(
                    "PURCHASE_CONSIGNMENT",
                    "PURCHASE",
                    [
                      ...signedPostingLines(
                        "COGS",
                        "CONSIGNMENT_PAYABLE",
                        paidShare,
                      ),
                      ...signedPostingLines(
                        "GIFTS_PROMO",
                        "CONSIGNMENT_PAYABLE",
                        giftShare,
                      ),
                    ],
                    {
                      roleDebits: { COGS: paidShare, GIFTS_PROMO: giftShare },
                      roleCredits: { CONSIGNMENT_PAYABLE: share },
                    },
                  ),
                  postingSourceComponents: {
                    roleDebits: { COGS: paidShare, GIFTS_PROMO: giftShare },
                    roleCredits: { CONSIGNMENT_PAYABLE: share },
                  },
                });
                await adjustSupplierBalance(tx, cId, share);
              }
            }
          }

          if (matchedInvoice) {
            const deltaByInvoiceItemId = new Map<
              number,
              {
                targetItem: typeof invoiceItems.$inferSelect;
                totalEffectiveBaseQty: number;
                totalRestockBaseQty: number;
              }
            >();

            for (const itm of input.items) {
              const targetItem = itm.invoiceItemId
                ? invoiceItemRows.find(
                    (ii) =>
                      ii.id === itm.invoiceItemId &&
                      ii.variantId === itm.variantId,
                  )
                : invoiceItemRows.find((ii) => ii.variantId === itm.variantId);

              if (targetItem) {
                const effectiveBaseQty =
                  resolvedBaseQtyByItem.get(itm) ??
                  (
                    await resolveReturnBaseQuantity(
                      tx,
                      itm,
                      targetItem.productUnitId,
                    )
                  ).baseQuantity;
                const kind =
                  kindByVariant.get(Number(itm.variantId)) ?? "STOCK";

                const delta = deltaByInvoiceItemId.get(targetItem.id) ?? {
                  targetItem,
                  totalEffectiveBaseQty: 0,
                  totalRestockBaseQty: 0,
                };
                delta.totalEffectiveBaseQty = addQuantities(
                  delta.totalEffectiveBaseQty,
                  effectiveBaseQty,
                );
                if (input.disposition === "RESTOCK" && kind !== "SERVICE") {
                  delta.totalRestockBaseQty = addQuantities(
                    delta.totalRestockBaseQty,
                    effectiveBaseQty,
                  );
                }
                deltaByInvoiceItemId.set(targetItem.id, delta);
              }
            }

            for (const delta of Array.from(deltaByInvoiceItemId.values())) {
              await tx
                .update(invoiceItems)
                .set({
                  returnedBaseQuantity: sql`COALESCE(${invoiceItems.returnedBaseQuantity}, 0) + ${delta.totalEffectiveBaseQty}`,
                  ...(delta.totalRestockBaseQty > 0
                    ? {
                        returnedRestockedBaseQuantity: sql`COALESCE(${invoiceItems.returnedRestockedBaseQuantity}, 0) + ${delta.totalRestockBaseQty}`,
                      }
                    : {}),
                })
                .where(eq(invoiceItems.id, delta.targetItem.id));

              delta.targetItem.returnedBaseQuantity = addQuantities(
                delta.targetItem.returnedBaseQuantity ?? 0,
                delta.totalEffectiveBaseQty,
              );
              if (delta.totalRestockBaseQty > 0) {
                delta.targetItem.returnedRestockedBaseQuantity = addQuantities(
                  delta.targetItem.returnedRestockedBaseQuantity ?? 0,
                  delta.totalRestockBaseQty,
                );
              }
            }

            const newReturnedTotal = money(
              matchedInvoice.returnedTotal ?? "0",
            ).plus(manualGoodsDocDec);
            const allItemsReturned =
              invoiceItemRows.length === 0 ||
              invoiceItemRows.every(
                (ii) =>
                  quantityNumber(ii.returnedBaseQuantity ?? 0) >=
                  quantityNumber(ii.baseQuantity ?? 0),
              );
            const allExtraCoveredManual =
              !lockedCartExtraCharges?.summary.hasRemaining ||
              (hasExtraChargeLines &&
                selectedCartExtraValue.gte(
                  money(lockedCartExtraCharges.summary.remainingTotal),
                ));
            const isFullyReturned =
              newReturnedTotal.gte(money(matchedInvoice.total)) &&
              allItemsReturned;

            let reversedDeliveryCustody = money(0);
            const liveDeliveryCustody =
              matchedDeliveryPreview == null
                ? money(0)
                : (
                    await remainingUnremittedDeliveryCustody(
                      tx,
                      Number(matchedDeliveryPreview.id),
                    )
                  ).total;
            const hasPriorDeliveryCustodyReturn =
              matchedDeliveryPreview == null
                ? false
                : Boolean(
                    (
                      await tx
                        .select({ id: deliveryLedgerEntries.id })
                        .from(deliveryLedgerEntries)
                        .where(
                          and(
                            eq(
                              deliveryLedgerEntries.consignmentId,
                              Number(matchedDeliveryPreview.id),
                            ),
                            inArray(deliveryLedgerEntries.entryType, [
                              "COD_RETURNED",
                              "SHORTFALL_SETTLED",
                            ]),
                          ),
                        )
                        .limit(1)
                    )[0],
                  );
            const isUnremittedDelivery =
              matchedDeliveryPreview != null &&
              (["DELIVERED", "PARTIAL"].includes(
                matchedDeliveryPreview.status,
              ) ||
                ["DELIVERED", "PARTIAL"].includes(
                  matchedDeliveryPreview.parcelStatus,
                )) &&
              (liveDeliveryCustody.gt(0) || hasPriorDeliveryCustodyReturn);

            if (
              isUnremittedDelivery &&
              matchedDeliveryPreview &&
              manualGoodsDocDec.gt(0)
            ) {
              const fullAllocation = allocateReturnAgainstInvoice(
                matchedInvoice,
                manualGoodsDocDec,
              );
              const refundAmountForCustody =
                input.settlement.method === "CASH" ||
                input.settlement.method === "CARD"
                  ? Decimal.min(manualGoodsDocDec, effectivePayoutDec)
                  : money(0);
              const deliveryReversal =
                await reverseUnremittedDeliveryConsignment(
                  tx,
                  matchedDeliveryPreview as UnremittedDeliverySnapshot,
                  matchedInvoice.id,
                  matchedInvoice.customerId == null
                    ? null
                    : Number(matchedInvoice.customerId),
                  matchedInvoice.invoiceNumber,
                  actor.id,
                  Decimal.max(
                    0,
                    fullAllocation.paidRelief.minus(refundAmountForCustody),
                  ),
                  fullAllocation.unpaidRelief,
                  isFullyReturned && allExtraCoveredManual,
                  clientRequestId?.slice(0, 20) ??
                    `cart-${matchedInvoice.id}-${matchedDeliveryPreview.counterSettledAmount ?? "0"}`,
                  "مرتجع مبيعات عبر سلة المرتجعات",
                );
              reversedDeliveryCustody = deliveryReversal.reversedCustody;
              if (
                matchedInvoice.customerId != null &&
                deliveryReversal.reversedCustody.gt(0)
              ) {
                await adjustCustomerBalance(
                  tx,
                  Number(matchedInvoice.customerId),
                  deliveryReversal.reversedCustody,
                );
              }
            } else if (
              manualGoodsDocDec.gt(0) ||
              (isFullyReturned && allExtraCoveredManual)
            ) {
              await reconcileDeliveryOnReturnTx(tx, {
                invoiceId: matchedInvoice.id,
                returnedTotal: manualGoodsDocDec,
                isFullReturn: isFullyReturned && allExtraCoveredManual,
                actor: {
                  userId: actor.id,
                  branchId: actorBranchId,
                  role: actor.role,
                },
                clientRequestId: clientRequestId
                  ? `${clientRequestId}:delivery-reconcile`
                  : undefined,
              });
            }

            let newPaid = money(matchedInvoice.paidAmount ?? "0");
            if (
              input.settlement.method === "CASH" ||
              input.settlement.method === "CARD"
            ) {
              const paidMinusRefund = newPaid.minus(effectivePayoutDec);
              newPaid = paidMinusRefund.lt(0) ? money(0) : paidMinusRefund;
            }
            if (reversedDeliveryCustody.gt(0)) {
              const paidMinusCustody = newPaid.minus(reversedDeliveryCustody);
              newPaid = paidMinusCustody.lt(0) ? money(0) : paidMinusCustody;
            }
            const newStatus = isFullyReturned
              ? "RETURNED"
              : computeInvoiceStatus(
                  matchedInvoice.total,
                  toDbMoney(newPaid),
                  toDbMoney(newReturnedTotal),
                );
            await tx
              .update(invoices)
              .set({
                returnedTotal: toDbMoney(newReturnedTotal),
                paidAmount: toDbMoney(newPaid),
                status: newStatus,
              })
              .where(eq(invoices.id, matchedInvoice.id));

            if (isFullyReturned) {
              await releaseRedeemedCouponsForFullReturnTx(tx, {
                invoiceId: Number(matchedInvoice.id),
                onlineOrderIds:
                  matchedInvoice.sourceType === "ONLINE"
                    ? await tx
                        .select({ id: onlineOrders.id })
                        .from(onlineOrders)
                        .where(eq(onlineOrders.invoiceId, Number(matchedInvoice.id)))
                        .then((rows) => rows.map((r) => Number(r.id)))
                    : undefined,
                reason:
                  input.reason?.trim().slice(0, 500) ||
                  "مرتجع فاتورة كامل (رصيد متجر)",
              });
            }
            if (matchedInvoice.sourceType === "ONLINE") {
              if (isFullyReturned) {
                await tx
                  .update(onlineOrders)
                  .set({
                    status: "CANCELLED",
                    cancelReason:
                      input.reason?.trim().slice(0, 500) || "مرتجع فاتورة كامل",
                  })
                  .where(
                    and(
                      eq(onlineOrders.invoiceId, Number(matchedInvoice.id)),
                      sql`${onlineOrders.status} != 'CANCELLED'`,
                    ),
                  );
              }
              const linkedOrders = await tx
                .select({ id: onlineOrders.id, orderNumber: onlineOrders.orderNumber })
                .from(onlineOrders)
                .where(eq(onlineOrders.invoiceId, Number(matchedInvoice.id)))
                .for("update");
              if (linkedOrders.length > 0) {
                const remainingNetMerchandise = Decimal.max(
                  0,
                  money(matchedInvoice.total)
                    .minus(newReturnedTotal)
                    .minus(money(matchedInvoice.deliveryFee ?? "0")),
                );
                for (const ord of linkedOrders) {
                  await reverseOnlineOrderLoyaltyPoints(tx, {
                    onlineOrderId: Number(ord.id),
                    remainingNetMerchandiseIqd: remainingNetMerchandise,
                    idempotencyKey: `rev:order:${ord.id}:cartret:${toDbMoney(newReturnedTotal)}`,
                    reasonLabel: isFullyReturned
                      ? `استرداد نقاط مرتجع كامل للطلب ${ord.orderNumber}`
                      : `استرداد نقاط مرتجع جزئي للطلب ${ord.orderNumber}`,
                  });
                }
              }
            }
          }
        }

        if (
          !useInvoiceReturnCore &&
          hasExtraChargeLines &&
          lockedCartExtraCharges &&
          matchedInvoice
        ) {
          // STORE_CREDIT path with extra charges: retire store-paid extra charges into customer store credit
          const scExtraRes = await reverseInvoiceExtraChargesInTx(tx, {
            invoiceId: Number(matchedInvoice.id),
            invoiceNumber: matchedInvoice.invoiceNumber,
            locked: lockedCartExtraCharges,
            selections: input.extraChargeLines,
            refundMethod:
              input.settlement.method === "STORE_CREDIT"
                ? "STORE_CREDIT"
                : "NONE",
            cashSource: null,
            storeCreditCustomerId:
              input.customer?.customerId ??
              (matchedInvoice.customerId != null
                ? Number(matchedInvoice.customerId)
                : null),
            maxPayout: selectedCartExtraValue,
            allowCourierCustodyRelease: false,
            reason: `${returnReason} [${returnNumber}]`,
            requestKeyPrefix: `CART-SC-EXTRA:${returnNumber}`,
            actor: {
              userId: actor.id,
              branchId: actorBranchId,
              role: actor.role,
            },
          });
          if (
            input.settlement.method === "STORE_CREDIT" &&
            !round2(scExtraRes.storeCreditedAmount).eq(
              round2(selectedCartExtraValue),
            )
          ) {
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: appErrorMessage({
                what: "مبلغ رصيد المتجر يتجاوز المدفوع الفعلي للبند المحدّد",
                why: `تعذّر تحويل كامل الأجور الإضافية المختارة (${selectedCartExtraValue.toFixed(2)} د.ع) إلى رصيد متجر؛ المتاح الفعلي هو ${scExtraRes.storeCreditedAmount.toFixed(2)} د.ع`,
                doThis:
                  "استخدم معادلة الذمة للأجزاء غير المدفوعة أو عهدة المندوب غير المورّدة، واقتصر في رصيد المتجر على ما قبضه المحل فعلياً",
              }),
            });
          }
          if (
            !Number.isSafeInteger(returnLedgerEntryId) ||
            returnLedgerEntryId <= 0
          ) {
            if (scExtraRes.entryIds.length > 0) {
              returnLedgerEntryId = scExtraRes.entryIds[0]!;
            } else {
              const [latestExtraEntry] = await tx
                .select({ id: accountingEntries.id })
                .from(accountingEntries)
                .where(eq(accountingEntries.invoiceId, matchedInvoice.id))
                .orderBy(desc(accountingEntries.id))
                .limit(1);
              if (latestExtraEntry) {
                returnLedgerEntryId = Number(latestExtraEntry.id);
              }
            }
          }
          if (input.items.length === 0) {
            const extraLineById = new Map(
              lockedCartExtraCharges.summary.lines.map((l) => [l.chargeId, l]),
            );
            await logAuditTx(tx, actor.audit, {
              action: "sale.return_extra_charges",
              entityType: "invoice",
              entityId: String(matchedInvoice.id),
              newValue: {
                invoiceId: Number(matchedInvoice.id),
                branchId: Number(matchedInvoice.branchId),
                customerId:
                  matchedInvoice.customerId != null
                    ? Number(matchedInvoice.customerId)
                    : null,
                returnNumber,
                totalAmount: selectedCartExtraValue.toFixed(2),
                payoutAmount: "0.00",
                debtOffsetAmount: round2(
                  scExtraRes.cancelledUnpaidAmount.plus(
                    scExtraRes.releasedCourierAmount,
                  ),
                ).toFixed(2),
                storeCreditAmount: scExtraRes.storeCreditedAmount.toFixed(2),
                method: input.settlement.method,
                disposition: input.disposition,
                receiptId: scExtraRes.receiptIds[0] ?? null,
                entryId:
                  Number.isSafeInteger(returnLedgerEntryId) &&
                  returnLedgerEntryId > 0
                    ? returnLedgerEntryId
                    : null,
                reason: `${returnReason} [${returnNumber}]`,
                performedByName: actor.name ?? null,
                items: (input.extraChargeLines ?? []).map((sel) => {
                  const line = extraLineById.get(Number(sel.chargeId));
                  const amt =
                    sel.amount != null
                      ? round2(money(sel.amount)).toFixed(2)
                      : (line?.remainingAmount ?? "0.00");
                  return {
                    name: line?.description
                      ? `أجر إضافي: ${line.description}`
                      : `أجر إضافي #${sel.chargeId}`,
                    quantity: 1,
                    unitPrice: amt,
                  };
                }),
              },
            });
          }
        }

        const cashOrCardResult =
          input.settlement.method === "CASH" ||
          input.settlement.method === "CARD" ||
          input.settlement.method === "SPLIT";
        const payoutAmount = cashOrCardResult
          ? (matchedInvoice ? matchedActualPayout : returnTotalDec).toFixed(2)
          : "0.00";
        const debtOffsetAmount = matchedInvoice
          ? matchedActualDebtOffset.toFixed(2)
          : "0.00";

        if (
          !Number.isSafeInteger(returnLedgerEntryId) ||
          returnLedgerEntryId <= 0
        ) {
          throw new TRPCError({
            code: "INTERNAL_SERVER_ERROR",
            message: appErrorMessage({
              what: "تعذر إتمام المرتجع",
              why: "لم يحدد المرتجع قيده المرجعي",
              doThis:
                "حدّث الفاتورة وأعد العملية؛ تراجعت جميع آثار هذه المحاولة",
            }),
          });
        }

        await logAuditTx(tx, actor.audit, {
          action: SALES_RETURN_CART_RESULT_ACTION,
          entityType: "accountingEntry",
          entityId: returnLedgerEntryId,
          newValue: {
            returnEntryId: returnLedgerEntryId,
            returnNumber,
            receiptId: generatedReceiptId,
            totalAmount: input.settlement.totalAmount,
            payoutAmount,
            debtOffsetAmount,
            method: input.settlement.method,
            disposition: input.disposition,
          },
        });

        if (clientRequestId) {
          await recordIdempotencyKey(
            tx,
            "sale.return_cart",
            clientRequestId,
            returnLedgerEntryId,
            requestFingerprint,
          );
        }

        if (matchedInvoice?.id != null) {
          await syncInvoiceSadaqahInTx(tx, Number(matchedInvoice.id), actor.id);
        }

        await hooks.recordCartAudit(tx, {
          matchedInvoiceId: matchedInvoice?.id ?? null,
          returnNumber,
          returnEntryId: returnLedgerEntryId,
          customerName,
          customerPhone,
          originalInvoiceNumber: input.invoiceNumber,
          disposition: input.disposition,
          totalAmount: input.settlement.totalAmount,
          method: input.settlement.method,
          shiftId: input.settlement.shiftId,
          receiptId: generatedReceiptId,
          payoutAmount,
          debtOffsetAmount,
          itemsCount: input.items.length,
          reason: returnReason,
          items: input.items.map((i) => ({
            name: i.productName,
            quantity: i.quantity,
            unitPrice: i.unitPrice,
            barcode: i.barcode,
          })),
        });

        return {
          ok: true as const,
          returnNumber,
          receiptId: generatedReceiptId,
          payoutAmount,
          debtOffsetAmount,
          customerName,
          customerPhone,
          originalInvoiceNumber: input.invoiceNumber,
          disposition: input.disposition,
          totalAmount: input.settlement.totalAmount,
          method: input.settlement.method,
          noCashNoAccount:
            input.settlement.method === "CREDIT_OFFSET" &&
            matchedInvoice?.customerId == null,
          reference: input.settlement.reference,
          itemsCount: input.items.length,
          items: input.items.map((i) => ({
            name: i.productName,
            quantity: i.quantity,
            unitPrice: i.unitPrice,
            barcode: i.barcode,
          })),
          dateStr: now.toLocaleDateString("ar-IQ-u-nu-latn", {
            year: "numeric",
            month: "long",
            day: "numeric",
          }),
          timeStr: now.toLocaleTimeString("ar-IQ-u-nu-latn", {
            hour: "2-digit",
            minute: "2-digit",
          }),
        };
      },
      { gate: "FINANCIAL_WRITER" },
    );
  });
}
