import { createHash } from "node:crypto";
import { TRPCError } from "@trpc/server";
import { appErrorMessage } from "@shared/errors";
import { variantDescriptor } from "@shared/variantDisplay";
import { asc, eq, inArray } from "drizzle-orm";
import {
  accountingEntries,
  expenses,
  goodsReceiptItems,
  goodsReceipts,
  productVariants,
  purchaseOrderItems,
  purchaseOrderRevisionItems,
  purchaseOrderRevisions,
  purchaseOrders,
  shifts,
  supplierInvoiceLines,
  supplierInvoiceMatchRuns,
  supplierInvoices,
  users,
} from "../../../drizzle/schema";
import type { Tx } from "../../db";
import { extractInsertId } from "../../lib/insertId";
import { expenseAccrualRecognition } from "../accounting/accrualPosting";
import {
  createAccrualObligationTx,
  transitionAccrualObligationTx,
} from "../accounting/accrualObligations";
import {
  adjustSupplierBalance,
  adjustSupplierBalanceUsd,
  postEntry,
} from "../ledgerService";
import { money, round2, toDateStr, toDbMoney } from "../money";
import type { Actor } from "../tx";
import { openShiftIdTx } from "../shiftService";
import { PETTY_CASH_LIMIT_IQD } from "../expenseService";
import { createSystemPaymentRequestTx } from "../voucher/create";
import { createGoodsReceiptInTx } from "./goodsReceipts";
import { postSupplierInvoiceGrniTx } from "./grniAccounting";
import { assertPurchaseBranch } from "./internal";
import { createSupplierInvoiceInTx } from "./supplierInvoices";
import { runThreeWayMatchInTx } from "./threeWayMatch";
import { recordedPurchaseShippingPaymentTx } from "./shippingPayment";
import { settlePurchaseShippingFromShiftTx } from "./pay";
import { settlePostedCashPurchaseInvoiceInTx } from "./supplierPayments";
import type { PurchaseCashSourceInput } from "./types";

function normalizeDeterministicKey(value: string): string {
  const key = value.trim();
  if (!key || key.length > 90) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "مفتاح الترحيل التلقائي مطلوب وبحد أقصى 90 محرفاً",
    });
  }
  return key;
}

function originalReceiptOrderVersion(payloadCanonical: string): number {
  try {
    const value = JSON.parse(payloadCanonical) as {
      expectedOrderVersion?: unknown;
    };
    const version = Number(value.expectedOrderVersion);
    if (Number.isSafeInteger(version) && version > 0) return version;
  } catch {
    // The stored canonical payload is immutable evidence. A malformed value is
    // a data-integrity conflict, never a reason to guess the current version.
  }
  throw new TRPCError({
    code: "CONFLICT",
    message: "بصمة إذن الاستلام التلقائي المخزنة غير صالحة",
  });
}

/** Internal shipping-only writer, also used for paid freight on cancelled goods. */
export async function recognizeShippingAndCustomsInTx(
  tx: Tx,
  input: {
    purchaseOrderId: number;
    poNumber: string;
    branchId: number;
    shippingCost: string;
    customsCost: string;
    actor: Actor;
    creatorId?: number;
    deterministicKey: string;
    recognizedAt: Date;
    evidencePrefix?: "AUTO-PO-APPROVAL" | "PO-CANCELLATION-SHIPPING" | "PO-CREATION-SHIPPING";
    recordPaidDeclaration?: true;
    shippingFundingSource?: {
      mode: "DRAWER" | "TREASURY" | "ACCRUAL";
      shiftId?: number | null;
    };
  },
): Promise<number | null> {
  const amount = round2(
    money(input.shippingCost).plus(money(input.customsCost)),
  );
  if (!amount.gt(0)) return null;

  const creatorUserId = input.creatorId ?? input.actor.userId;
  if (input.shippingFundingSource?.mode === "DRAWER") {
    const recordedReceiptId = await recordedPurchaseShippingPaymentTx(tx, {
      purchaseOrderId: input.purchaseOrderId, branchId: input.branchId, creatorId: creatorUserId,
      amount: toDbMoney(amount), shiftId: input.shippingFundingSource.shiftId ?? null,
    });
    if (recordedReceiptId != null) return recordedReceiptId;
  }
  const [creatorUser] = await tx
    .select({
      id: users.id,
      branchId: users.branchId,
      role: users.role,
      isOwner: users.isOwner,
    })
    .from(users)
    .where(eq(users.id, creatorUserId))
    .limit(1);

  const creatorActor: Actor = creatorUser
    ? {
        userId: Number(creatorUser.id),
        branchId: input.branchId,
        role: creatorUser.role,
        isOwner: Boolean(creatorUser.isOwner),
      }
    : {
        userId: creatorUserId,
        branchId: input.branchId,
        role: "cashier",
      };

  let openShiftId: number | null = null;
  if (input.shippingFundingSource?.mode === "DRAWER" && input.shippingFundingSource.shiftId != null) {
    const [explicitShift] = await tx
      .select({
        id: shifts.id,
        status: shifts.status,
        branchId: shifts.branchId,
        userId: shifts.userId,
      })
      .from(shifts)
      .where(eq(shifts.id, input.shippingFundingSource.shiftId))
      .for("update")
      .limit(1);
    if (
      explicitShift &&
      explicitShift.status === "OPEN" &&
      Number(explicitShift.branchId) === input.branchId &&
      Number(explicitShift.userId) === creatorActor.userId
    ) {
      openShiftId = Number(explicitShift.id);
    }
  } else if (input.shippingFundingSource?.mode === "DRAWER") {
    openShiftId = await openShiftIdTx(
      tx,
      creatorActor.userId,
      input.branchId,
    );
  }

  const exceedsPettyCashLimit = amount.gte(PETTY_CASH_LIMIT_IQD);

  let fundingMode: "DRAWER" | "TREASURY" | "ACCRUAL";
  let fundingShiftId: number | null = null;
  let fallbackReason = "";
  if (input.shippingFundingSource?.mode) {
    fundingMode = input.shippingFundingSource.mode;
    if (fundingMode === "DRAWER") {
      fundingShiftId = openShiftId;
      if (!fundingShiftId) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: appErrorMessage({
            what: "تعذر صرف أجور الشحن من الدرج",
            why: "لا توجد وردية مبيعات مفتوحة في هذا الفرع",
            doThis: "افتح وردية مبيعات أولاً ثم أعد استلام أمر الشراء",
          }),
        });
      }
      if (exceedsPettyCashLimit) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: appErrorMessage({
            what: "المبلغ يتجاوز سقف النثرية النقدية للوردية",
            why: `المبلغ المطلوب (${amount.toFixed(2)} د.ع) يبلغ أو يتجاوز الحد الأقصى للنثرية (٥٠٠٬٠٠٠ د.ع)`,
            doThis:
              "قم بصرف أجور الشحن عبر سند صرف إداري معتمد من الخزينة الرئيسية",
          }),
        });
      }
    }
  } else {
    // اعتماد الأمر يعترف بمصروف الشحن والالتزام فقط. لا يُختار مصدر نقدي
    // تلقائياً من وردية المنشئ أو الخزينة لأن الاعتماد ليس دليلاً على الدفع.
    fundingMode = "ACCRUAL";
  }

  const token = createHash("sha256")
    .update(input.deterministicKey)
    .digest("hex")
    .slice(0, 16);
  const reference = `SHIP-${input.poNumber}-${token}`;
  const evidenceReference = `${input.evidencePrefix ?? "AUTO-PO-APPROVAL"}:${input.deterministicKey}`;
  const beneficiaryName = "ناقل غير محدَّد";
  const recognitionDedupe = `PURCHASE_SHIPPING_ACCRUAL:${input.purchaseOrderId}:${token}`;
  const treasuryFallbackReason = fallbackReason;

  const expenseResult = await tx.insert(expenses).values({
    branchId: input.branchId,
    shiftId: null,
    cashBucket: null,
    expenseDate: input.recognizedAt,
    category: "TRANSPORT",
    amount: toDbMoney(amount),
    paymentMethod: "ACCRUAL",
    source: "ACCRUAL",
    description: `شحن/كمرك أمر الشراء ${input.poNumber}${treasuryFallbackReason}`,
    referenceNumber: reference,
    payee: beneficiaryName,
    receiptId: null,
    status: "ACTIVE",
    createdBy: creatorActor.userId,
  });
  const expenseId = extractInsertId(expenseResult);
  const shippingAccrual = expenseAccrualRecognition("DELIVERY_EXPENSE", amount);
  await postEntry(tx, {
    entryType: "ADJUST",
    branchId: input.branchId,
    createdBy: creatorActor.userId,
    purchaseOrderId: input.purchaseOrderId,
    receiptId: null,
    amount,
    postingIntent: shippingAccrual.intent,
    postingSourceComponents: shippingAccrual.sourceComponents,
    dedupeKey: recognitionDedupe,
    notes: `استحقاق مصروف شحن/كمرك — أمر الشراء ${input.poNumber}${treasuryFallbackReason}`,
  });
  const recognitionEntry = (
    await tx
      .select({ id: accountingEntries.id })
      .from(accountingEntries)
      .where(eq(accountingEntries.dedupeKey, recognitionDedupe))
      .limit(1)
  )[0];
  if (!recognitionEntry) {
    throw new TRPCError({
      code: "INTERNAL_SERVER_ERROR",
      message: "قيد مصروف الشحن/الكمرك التلقائي مفقود",
    });
  }
  const obligation = await createAccrualObligationTx(tx, {
    kind: "PURCHASE_SHIPPING",
    branchId: input.branchId,
    expenseId,
    purchaseOrderId: input.purchaseOrderId,
    sourceKey: recognitionDedupe,
    recognizedAmount: toDbMoney(amount),
    initialStatus: "ACCRUED_UNPAID",
    beneficiaryType: "OTHER",
    beneficiarySupplierId: null,
    beneficiaryName,
    evidenceReference,
    plannedPaymentMethod: "CASH",
    clientRequestId: `auto-purchase-shipping-${token}`,
    recognizedBy: creatorActor.userId,
    recognizedAt: input.recognizedAt,
    recognitionAccountingEntryId: Number(recognitionEntry.id),
  });
  const request = await createSystemPaymentRequestTx(
    tx,
    {
      branchId: input.branchId,
      amount: toDbMoney(amount),
      paymentMethod: "CASH",
      partyType: "OTHER",
      partyId: null,
      counterpartyName: beneficiaryName,
      description: `تسوية مصروف شحن/كمرك — أمر الشراء ${input.poNumber}${treasuryFallbackReason}`,
      referenceNumber: reference,
      clientRequestId: `auto-purchase-shipping-payment-${token}`,
    },
    creatorActor,
    {
      kind: "PURCHASE_SHIPPING",
      purchaseOrderId: input.purchaseOrderId,
      requestToken: token,
      expectedAmount: toDbMoney(amount),
      sourceShippingTotal: toDbMoney(amount),
      paymentReference: null,
      fundingSource: fundingMode === "DRAWER" ? "DRAWER" : "TREASURY",
      shiftId: fundingShiftId,
      obligationId: Number(obligation.id),
      obligationSourceHash: obligation.sourceHash,
      beneficiaryType: "OTHER",
      beneficiaryId: null,
      beneficiaryNameSnapshot: beneficiaryName,
      sourceEvidenceReference: evidenceReference,
    },
  );
  await transitionAccrualObligationTx(tx, {
    obligationId: Number(obligation.id),
    expectedStatus: "ACCRUED_UNPAID",
    nextStatus: "PAYMENT_PENDING",
    eventType: "PAYMENT_REQUESTED",
    actorId: creatorActor.userId,
    receiptId: request.receiptId,
    evidenceReference,
    dedupeKey: `ACCRUAL:PAYMENT_REQUESTED:${obligation.id}:${request.receiptId}`,
  });
  // An actual petty-cash payment is recorded at creation, before goods review.
  // Historical deferred declarations retain their independent voucher workflow.
  if (input.recordPaidDeclaration) {
    await settlePurchaseShippingFromShiftTx(tx, {
      purchaseOrderId: input.purchaseOrderId, shiftId: fundingShiftId,
    }, input.actor, { recordPaidDeclaration: true });
  }
  return request.receiptId;
}

/**
 * Materialize all accounting and inventory artifacts of an approved purchase
 * order inside the caller's transaction. There is deliberately no public API
 * for this function: the caller must already have completed the independently
 * governed purchase-order approval and passes that exact approver as `actor`.
 *
 * Deterministic child keys make the whole command replayable. Because every
 * child writer receives the same `tx`, no GRN, WAVG movement, GRNI entry,
 * supplier invoice, match evidence, AP entry, or supplier balance can commit
 * without all the others.
 */
export async function postApprovedPurchaseInvoiceInTx(
  tx: Tx,
  purchaseOrderId: number,
  actor: Actor,
  deterministicKeyInput: string,
  options?: {
    shippingFundingSource?: {
      mode: "DRAWER" | "TREASURY" | "ACCRUAL";
      shiftId?: number | null;
    };
    cashSource?: PurchaseCashSourceInput | null;
  },
) {
  if (!Number.isSafeInteger(purchaseOrderId) || purchaseOrderId <= 0) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "معرّف أمر الشراء غير صالح",
    });
  }
  const deterministicKey = normalizeDeterministicKey(deterministicKeyInput);
  const goodsReceiptKey = `auto-grn:${deterministicKey}`;
  const supplierInvoiceKey = `auto-sinvoice:${deterministicKey}`;
  const matchKey = `auto-match:${deterministicKey}`;

  // Canonical lock order begins with the PO. Every child service re-locks the
  // same rows in the same order, which is safe on the current connection.
  const po = (
    await tx
      .select()
      .from(purchaseOrders)
      .where(eq(purchaseOrders.id, purchaseOrderId))
      .for("update")
      .limit(1)
  )[0];
  if (!po) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: "أمر الشراء غير موجود",
    });
  }
  assertPurchaseBranch(po, actor);
  if (
    po.approvedRevisionId == null ||
    po.approvedBy == null ||
    po.approvedAt == null ||
    !(po.status === "CONFIRMED" || po.status === "RECEIVED")
  ) {
    throw new TRPCError({
      code: "CONFLICT",
      message: "لا يمكن الترحيل التلقائي قبل اكتمال اعتماد أمر الشراء",
    });
  }
  if (Number(po.approvedBy) !== actor.userId) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message:
        "الترحيل التلقائي ينفذه معتمد أمر الشراء نفسه داخل قرار الاعتماد",
    });
  }
  if (
    !actor.isOwner &&
    po.createdBy != null &&
    Number(po.createdBy) === actor.userId
  ) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "فصل المهام: منشئ أمر الشراء لا يعتمد ترحيله التلقائي",
    });
  }

  const revision = (
    await tx
      .select()
      .from(purchaseOrderRevisions)
      .where(eq(purchaseOrderRevisions.id, Number(po.approvedRevisionId)))
      .for("update")
      .limit(1)
  )[0];
  if (!revision || Number(revision.purchaseOrderId) !== purchaseOrderId) {
    throw new TRPCError({
      code: "CONFLICT",
      message: "نسخة أمر الشراء المعتمدة مفقودة أو لا تخص الأمر",
    });
  }
  if (revision.shippingFundingSource !== po.shippingFundingSource || revision.shippingFundingShiftId !== po.shippingFundingShiftId) {
    throw new TRPCError({ code: "CONFLICT", message: appErrorMessage({
      what: "تعذر ترحيل تصريح دفع الشحن", why: "مصدر الدفع الحالي لا يطابق النسخة المعتمدة",
      doThis: "راجع نسخة الفاتورة ومصدر درج المنشئ قبل اعتمادها",
    }) });
  }
  const poItems = await tx
    .select()
    .from(purchaseOrderItems)
    .where(eq(purchaseOrderItems.purchaseOrderId, purchaseOrderId))
    .orderBy(asc(purchaseOrderItems.id))
    .for("update");
  const revisionItems = await tx
    .select()
    .from(purchaseOrderRevisionItems)
    .where(eq(purchaseOrderRevisionItems.revisionId, Number(revision.id)))
    .orderBy(asc(purchaseOrderRevisionItems.lineNo))
    .for("update");
  if (!poItems.length || poItems.length !== revisionItems.length) {
    throw new TRPCError({
      code: "CONFLICT",
      message: "بنود أمر الشراء لا تطابق النسخة المعتمدة",
    });
  }
  poItems.forEach((item, index) => {
    const snapshot = revisionItems[index];
    if (
      !snapshot ||
      Number(item.variantId) !== Number(snapshot.variantId) ||
      Number(item.baseQuantity) !== Number(snapshot.baseQuantity)
    ) {
      throw new TRPCError({
        code: "CONFLICT",
        message: "إسقاط بنود أمر الشراء على النسخة المعتمدة غير متسق",
      });
    }
  });

  const priorAutomaticReceipt = (
    await tx
      .select({
        purchaseOrderId: goodsReceipts.purchaseOrderId,
        payloadCanonical: goodsReceipts.payloadCanonical,
      })
      .from(goodsReceipts)
      .where(eq(goodsReceipts.clientRequestId, goodsReceiptKey))
      .limit(1)
  )[0];
  if (
    priorAutomaticReceipt &&
    Number(priorAutomaticReceipt.purchaseOrderId) !== purchaseOrderId
  ) {
    throw new TRPCError({
      code: "CONFLICT",
      message: "مفتاح الترحيل التلقائي مستعمل لأمر شراء آخر",
    });
  }
  const expectedOrderVersion = priorAutomaticReceipt
    ? originalReceiptOrderVersion(priorAutomaticReceipt.payloadCanonical)
    : Number(po.version);
  const attributedCreatorUserId =
    po.createdBy != null ? Number(po.createdBy) : null;
  const receiptResult = await createGoodsReceiptInTx(
    tx,
    {
      purchaseOrderId,
      purchaseOrderRevisionId: Number(revision.id),
      expectedOrderVersion,
      clientRequestId: goodsReceiptKey,
      supplierDeliveryNote: `AUTO-${po.poNumber}`,
      notes: "إذن استلام آلي ناتج عن اعتماد فاتورة الشراء",
      lines: poItems.map((item) => ({
        purchaseOrderItemId: Number(item.id),
        acceptedBaseQuantity: Number(item.baseQuantity),
        rejectedBaseQuantity: 0,
      })),
    },
    actor,
    {
      allowPurchaseOrderApproverForAutomaticPosting: true,
      attributedCreatedById: attributedCreatorUserId,
    },
  );
  const goodsReceiptId = Number(
    "goodsReceiptId" in receiptResult
      ? receiptResult.goodsReceiptId
      : receiptResult.id,
  );

  const revisionVariantIds = Array.from(
    new Set(revisionItems.map((item) => Number(item.variantId))),
  );
  const variantRows = revisionVariantIds.length
    ? await tx
        .select({
          id: productVariants.id,
          variantName: productVariants.variantName,
          color: productVariants.color,
          size: productVariants.size,
          variantKind: productVariants.variantKind,
          sku: productVariants.sku,
        })
        .from(productVariants)
        .where(inArray(productVariants.id, revisionVariantIds))
    : [];
  const variantById = new Map(variantRows.map((row) => [Number(row.id), row]));

  const invoiceDate = toDateStr(new Date(po.approvedAt));
  let revisionDueDate: string | null = null;
  if (po.settlementType !== "CASH" && revision.payloadCanonical) {
    try {
      const parsed = JSON.parse(revision.payloadCanonical) as { dueDate?: unknown };
      if (typeof parsed.dueDate === "string" && /^\d{4}-\d{2}-\d{2}$/.test(parsed.dueDate)) {
        revisionDueDate = parsed.dueDate;
      }
    } catch {
      /* ignore */
    }
  }
  const effectiveDueDate =
    po.settlementType === "CASH"
      ? null
      : revisionDueDate ??
        (po.expectedDeliveryDate ? toDateStr(new Date(po.expectedDeliveryDate)) : null);
  const invoiceResult = await createSupplierInvoiceInTx(
    tx,
    {
      clientRequestId: supplierInvoiceKey,
      supplierId: Number(revision.supplierId),
      branchId: Number(revision.branchId),
      externalInvoiceNumber: `AUTO-${po.poNumber}-R${revision.revisionNo}`,
      invoiceDate,
      dueDate: effectiveDueDate,
      currency: revision.agreedCurrency,
      agreedRate:
        revision.agreedCurrency === "USD"
          ? String(revision.agreedRate ?? "")
          : null,
      taxAmount: "0.00",
      discountAmount: "0.00",
      evidenceType: "OTHER",
      evidenceReference: `AUTO-PO-APPROVAL:${deterministicKey}`,
      lines: revisionItems.map((item) => {
        const documentLineTotal =
          revision.agreedCurrency === "USD"
            ? item.usdLineTotal
            : item.lineTotal;
        if (documentLineTotal == null) {
          throw new TRPCError({
            code: "CONFLICT",
            message: `إجمالي بند النسخة المعتمدة ${item.lineNo} مفقود`,
          });
        }
        const liveVariant = variantById.get(Number(item.variantId));
        const resolvedVariantName =
          item.variantNameSnapshot?.trim() ||
          variantDescriptor({
            productName: item.productNameSnapshot,
            variantName: liveVariant?.variantName,
            color: liveVariant?.color,
            size: liveVariant?.size,
            variantKind: liveVariant?.variantKind,
            sku: liveVariant?.sku,
          }) ||
          null;
        return {
          purchaseOrderRevisionItemId: Number(item.id),
          description: [item.productNameSnapshot, resolvedVariantName]
            .filter(Boolean)
            .join(" — "),
          invoicedBaseQuantity: Number(item.baseQuantity),
          unitPrice: money(documentLineTotal)
            .dividedBy(Number(item.baseQuantity))
            .toFixed(revision.agreedCurrency === "USD" ? 4 : 2),
        };
      }),
    },
    actor,
    {
      attributedCreatedById: attributedCreatorUserId,
      approvedRevisionExactAmounts: revisionItems.map((item) => {
        const grossDocumentUnitPrice =
          revision.agreedCurrency === "USD"
            ? (item.usdListUnitPrice ?? item.usdUnitPrice)
            : item.listUnitPrice;
        if (grossDocumentUnitPrice == null) {
          throw new TRPCError({
            code: "CONFLICT",
            message: `سعر القائمة في بند النسخة المعتمدة ${item.lineNo} مفقود`,
          });
        }
        const grossDocumentAmount = money(grossDocumentUnitPrice)
          .times(item.quantity)
          .toDecimalPlaces(2);
        const netDocumentAmount =
          revision.agreedCurrency === "USD"
            ? money(item.usdLineTotal ?? "0")
            : money(item.lineTotal);
        const grossAmountIqd =
          revision.agreedCurrency === "USD"
            ? grossDocumentAmount
                .times(revision.agreedRate ?? "0")
                .toDecimalPlaces(2)
            : grossDocumentAmount;
        return {
          purchaseOrderRevisionItemId: Number(item.id),
          grossAmountIqd: grossAmountIqd.toFixed(2),
          netAmountIqd: String(item.lineTotal),
          grossDocumentAmount: grossDocumentAmount.toFixed(2),
          netDocumentAmount: netDocumentAmount.toFixed(2),
          usdTotal:
            revision.agreedCurrency === "USD"
              ? String(item.usdLineTotal ?? "0")
              : null,
        };
      }),
    },
  );
  const supplierInvoiceId = Number(
    "supplierInvoiceId" in invoiceResult
      ? invoiceResult.supplierInvoiceId
      : invoiceResult.id,
  );

  const receiptItems = await tx
    .select()
    .from(goodsReceiptItems)
    .where(eq(goodsReceiptItems.goodsReceiptId, goodsReceiptId))
    .orderBy(asc(goodsReceiptItems.lineNo));
  const invoiceLines = await tx
    .select()
    .from(supplierInvoiceLines)
    .where(eq(supplierInvoiceLines.supplierInvoiceId, supplierInvoiceId))
    .orderBy(asc(supplierInvoiceLines.lineNo));
  const receiptByRevisionItem = new Map(
    receiptItems.map((item) => [
      Number(item.purchaseOrderRevisionItemId),
      item,
    ]),
  );
  if (
    receiptItems.length !== revisionItems.length ||
    invoiceLines.length !== revisionItems.length
  ) {
    throw new TRPCError({
      code: "CONFLICT",
      message: "آثار الاستلام والفاتورة لا تغطي النسخة المعتمدة كاملة",
    });
  }
  const invoiceBeforeMatch = (
    await tx
      .select({ version: supplierInvoices.version })
      .from(supplierInvoices)
      .where(eq(supplierInvoices.id, supplierInvoiceId))
      .limit(1)
  )[0];
  if (!invoiceBeforeMatch) {
    throw new TRPCError({
      code: "CONFLICT",
      message: "فاتورة المورد التلقائية مفقودة",
    });
  }
  const matchResult = await runThreeWayMatchInTx(
    tx,
    {
      supplierInvoiceId,
      expectedInvoiceVersion: Number(invoiceBeforeMatch.version),
      matchKey,
      allocations: invoiceLines.map((line) => {
        const receiptItem = receiptByRevisionItem.get(
          Number(line.purchaseOrderRevisionItemId),
        );
        if (!receiptItem) {
          throw new TRPCError({
            code: "CONFLICT",
            message: "تعذّر ربط بند فاتورة المورد ببند الاستلام الآلي",
          });
        }
        return {
          supplierInvoiceLineId: Number(line.id),
          goodsReceiptItemId: Number(receiptItem.id),
          matchedBaseQuantity: Number(line.invoicedBaseQuantity),
        };
      }),
    },
    actor,
  );
  const matchRunId = Number(
    "matchRunId" in matchResult ? matchResult.matchRunId : matchResult.id,
  );
  const match = (
    await tx
      .select()
      .from(supplierInvoiceMatchRuns)
      .where(eq(supplierInvoiceMatchRuns.id, matchRunId))
      .for("update")
      .limit(1)
  )[0];
  if (!match || match.outcome === "HOLD") {
    const holdCodes = Array.isArray(match?.holdCodes)
      ? match.holdCodes.map(String)
      : [];
    throw new TRPCError({
      code: "CONFLICT",
      message: `فشلت المطابقة التلقائية${holdCodes.length ? ` — راجع أسباب التعليق (${holdCodes.length}): ${holdCodes.map((c) => c === "PRICE_VARIANCE" ? "فرق سعر" : c === "QTY_VARIANCE" ? "فرق كمية" : c === "MISSING_GRN" ? "غياب سند استلام" : c === "DUPLICATE_EXTERNAL" ? "رقم فاتورة مكرّر" : c).join("، ")}` : ""}`,
    });
  }

  const invoice = (
    await tx
      .select()
      .from(supplierInvoices)
      .where(eq(supplierInvoices.id, supplierInvoiceId))
      .for("update")
      .limit(1)
  )[0];
  if (!invoice) {
    throw new TRPCError({
      code: "CONFLICT",
      message: "فاتورة المورد التلقائية مفقودة بعد المطابقة",
    });
  }
  assertPurchaseBranch(invoice, actor);
  if (invoice.status === "POSTED") {
    if (invoice.postingEntryId == null) {
      throw new TRPCError({
        code: "CONFLICT",
        message: "فاتورة المورد مرحلة بلا مرجع قيد",
      });
    }
    const replayCashSettlement =
      po.settlementType === "CASH" && money(invoice.totalAmount).gt(0)
        ? await settlePostedCashPurchaseInvoiceInTx(tx, {
            purchaseOrder: po,
            invoice,
            actor,
            deterministicKey,
            cashSource: options?.cashSource,
          })
        : null;
    return {
      purchaseOrderId,
      goodsReceiptId,
      supplierInvoiceId,
      matchRunId,
      accountingEntryId: Number(invoice.postingEntryId),
      supplierPaymentId: replayCashSettlement?.supplierPaymentId ?? null,
      status: "POSTED" as const,
      idempotentReplay: true as const,
    };
  }
  if (
    invoice.status !== "MATCHED" ||
    invoice.postingEntryId != null ||
    match.invoiceHash !== invoice.payloadHash
  ) {
    throw new TRPCError({
      code: "CONFLICT",
      message: "فاتورة المورد لم تعد صالحة للترحيل التلقائي",
    });
  }

  const accountingEntryId = await postSupplierInvoiceGrniTx(tx, {
    supplierInvoiceId,
    purchaseOrderId,
    supplierId: Number(invoice.supplierId),
    branchId: Number(invoice.branchId),
    invoiceAmount: money(invoice.totalAmount),
    taxAmount: money(invoice.taxAmount),
    grniAmount: money(match.grnTotal),
    actorId: actor.userId,
  });
  await adjustSupplierBalance(
    tx,
    Number(invoice.supplierId),
    money(invoice.totalAmount),
  );
  if (invoice.currency === "USD") {
    await adjustSupplierBalanceUsd(
      tx,
      Number(invoice.supplierId),
      money(invoice.usdTotal ?? "0"),
    );
  }
  const postedAt = new Date();
  await tx
    .update(supplierInvoices)
    .set({
      status: "POSTED",
      holdReason: null,
      postingEntryId: accountingEntryId,
      postedBy: actor.userId,
      postedAt,
    })
    .where(eq(supplierInvoices.id, supplierInvoiceId));

  const shippingPaymentRequestReceiptId = await recognizeShippingAndCustomsInTx(
    tx,
    {
      purchaseOrderId,
      poNumber: po.poNumber,
      branchId: Number(po.branchId),
      shippingCost: String(revision.shippingCost),
      customsCost: String(revision.customsCost),
      actor,
      creatorId: po.createdBy != null ? Number(po.createdBy) : actor.userId,
      deterministicKey,
      recognizedAt: postedAt,
      shippingFundingSource: options?.shippingFundingSource ?? {
        mode: revision.shippingFundingSource,
        shiftId: revision.shippingFundingShiftId,
      },
    },
  );

  // الفاتورة النقدية (CASH) تعني أن المورد استلم نقديته وأن الذمة الآجلة على هذه الفاتورة صفر.
  // لذلك تُسوّى الفاتورة النقدية ذرياً داخل نفس المعاملة (إثبات الصرف + التخصيص + السند + القيد)
  // وإذا تعذر توفر النقد أو مصدر الصرف تفشل المعاملة بالكامل بلا ترك فاتورة نقدية غير مسددة.
  let supplierPaymentId: number | null = null;
  if (po.settlementType === "CASH" && money(invoice.totalAmount).gt(0)) {
    const [postedInvoice] = await tx
      .select()
      .from(supplierInvoices)
      .where(eq(supplierInvoices.id, supplierInvoiceId))
      .for("update")
      .limit(1);
    if (!postedInvoice) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "تعذر إتمام التسوية النقدية لفاتورة الشراء",
          why: "سجل فاتورة المورد المرحلة غير موجود أثناء خطوة السداد النقدي الذري",
          doThis: "أعد محاولة اعتماد أمر الشراء، وإذا تكرر الخطأ راجع سجل فواتير الموردين",
        }),
      });
    }
    const cashSettlement = await settlePostedCashPurchaseInvoiceInTx(tx, {
      purchaseOrder: po,
      invoice: postedInvoice,
      actor,
      deterministicKey,
      cashSource: options?.cashSource,
    });
    supplierPaymentId = cashSettlement.supplierPaymentId;
  }

  return {
    purchaseOrderId,
    goodsReceiptId,
    supplierInvoiceId,
    matchRunId,
    accountingEntryId,
    shippingPaymentRequestReceiptId,
    supplierPaymentId,
    status: "POSTED" as const,
    idempotentReplay: false as const,
  };
}
