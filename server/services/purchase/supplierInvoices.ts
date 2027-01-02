import { randomUUID } from "node:crypto";
import { TRPCError } from "@trpc/server";
import Decimal from "decimal.js";
import { and, asc, desc, eq, inArray, like, ne, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/mysql-core";
import {
  goodsReceiptItems,
  goodsReceipts,
  purchaseReturnReversals,
  purchaseReturns,
  purchaseOrderRevisionItems,
  purchaseOrderRevisions,
  purchaseOrders,
  supplierPaymentAllocations,
  supplierInvoiceApprovalRequests,
  supplierInvoiceDraftRevisions,
  supplierInvoiceLines,
  supplierInvoiceMatchAllocations,
  supplierInvoiceMatchRuns,
  supplierInvoices,
  suppliers,
  users,
} from "../../../drizzle/schema";
import type { Tx } from "../../db";
import { autoDecideForActiveOwner } from "../approval/ownerAutoDecision";
import { extractInsertId } from "../../lib/insertId";
import { escLike } from "../../lib/sqlLike";
import { normalizeSearchText } from "@shared/searchNormalize";
import {
  adjustSupplierBalance,
  adjustSupplierBalanceUsd,
} from "../ledgerService";
import { logAuditTx } from "../auditService";
import { money, round2, toDateStr, toDbMoney } from "../money";
import { nextCounterValue } from "../numbering";
import { assertPeriodOpen } from "../periodLockService";
import { withTx, type Actor } from "../tx";
import {
  postSupplierInvoiceGrniTx,
  sha256,
  stableCanonical,
} from "./grniAccounting";
import { assertPurchaseBranch } from "./internal";
import {
  buildSupplierInvoiceDraftDocument,
  buildSupplierInvoiceDraftRequestHash,
  extractSupplierInvoiceDocumentHeaderAmounts,
  findConflictingSupplierExternalInvoice,
  isBlockingSupplierInvoiceRecord,
  normalizeSupplierExternalInvoiceNumber,
  type SupplierInvoiceDraftDocumentInput,
  type SupplierInvoiceDraftEvidenceType,
  type SupplierInvoiceDraftIdentity,
} from "./supplierInvoiceDraftPolicy";
import { runThreeWayMatchInTx } from "./threeWayMatch";
import { supplierInvoiceApprovalTrigger } from "@shared/approvalTriggers";
import { assertApprover, resolveApprovalActor } from "../approval/ownerGate";
import { payloadHashMatches } from "../idempotency";
import { loadSupplierBookInvoiceTotals } from "./supplierBookProjection";
import { appErrorMessage } from "@shared/errors";

const supplierInvoiceCreator = alias(users, "supplierInvoiceCreator");
const supplierInvoicePoster = alias(users, "supplierInvoicePoster");
const supplierInvoicePo = alias(purchaseOrders, "supplierInvoicePo");
const supplierInvoicePoCreator = alias(users, "supplierInvoicePoCreator");
const supplierInvoicePoApprover = alias(users, "supplierInvoicePoApprover");
const supplierInvoiceReqUser = alias(users, "supplierInvoiceReqUser");

export type SupplierInvoiceEvidenceType = SupplierInvoiceDraftEvidenceType;

export interface CreateSupplierInvoiceInput
  extends SupplierInvoiceDraftDocumentInput, SupplierInvoiceDraftIdentity {
  clientRequestId: string;
}

export interface RequestSupplierInvoiceApprovalInput {
  supplierInvoiceId: number;
  expectedInvoiceVersion: number;
  requestKey: string;
  kind: "POST_INVOICE" | "REVERSE_INVOICE";
  matchRunId?: number | null;
  reason: string;
  evidenceType?:
    | "DOCUMENT_IMAGE"
    | "PDF"
    | "EMAIL"
    | "SIGNED_APPROVAL"
    | "OTHER"
    | null;
  evidenceReference?: string | null;
}

export interface DecideSupplierInvoiceApprovalInput {
  requestId: number;
  decisionKey: string;
  action: "APPROVE" | "REJECT";
  reviewReason: string;
}

function required(
  value: string | null | undefined,
  label: string,
  max: number,
): string {
  const text = value?.trim() ?? "";
  if (!text)
    throw new TRPCError({ code: "BAD_REQUEST", message: `${label} مطلوب` });
  if (text.length > max)
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: `${label} يجب ألا يتجاوز ${max} محرفاً`,
    });
  return text;
}

export function assertSupplierInvoiceReversalDependenciesClear(input: {
  bookTotals?: { paidAmount: string; creditedAmount: string };
  paymentAllocations: Array<{
    allocatedAmount: string | number | Decimal;
    refundedAmount: string | number | Decimal;
  }>;
  purchaseReturns: Array<{
    id: number;
    totalAmount: string | number | Decimal;
    reversalAmounts: Array<string | number | Decimal>;
  }>;
}): void {
  if (money(input.bookTotals?.paidAmount ?? 0).gt(0) || money(input.bookTotals?.creditedAmount ?? 0).gt(0)) {
    throw new TRPCError({
      code: "CONFLICT",
      message: appErrorMessage({
        what: "تعذر عكس فاتورة المورد",
        why: "الفاتورة تحمل تخصيص تسوية دفترية نشطاً من سداد أو مرتجع",
        doThis: "اعكس مصدر التسوية من وحدته أولاً ثم أعد طلب عكس الفاتورة",
      }),
    });
  }
  const asAmount = (value: string | number | Decimal) =>
    value instanceof Decimal ? value : money(value);
  const unsettledPayment = input.paymentAllocations.some((allocation) =>
    round2(
      asAmount(allocation.allocatedAmount).minus(
        asAmount(allocation.refundedAmount),
      ),
    ).gt(0),
  );
  if (unsettledPayment) {
    throw new TRPCError({
      code: "CONFLICT",
      message:
        "لا يمكن عكس الفاتورة وفيها تخصيص سداد صافٍ؛ استرد تخصيصاتها بالكامل أولاً",
    });
  }
  const activeReturn = input.purchaseReturns.some((purchaseReturn) => {
    const reversed = purchaseReturn.reversalAmounts.reduce<Decimal>(
      (sum, amount) => sum.plus(asAmount(amount)),
      money(0),
    );
    return round2(asAmount(purchaseReturn.totalAmount).minus(reversed)).gt(0);
  });
  if (activeReturn) {
    throw new TRPCError({
      code: "CONFLICT",
      message:
        "لا يمكن عكس الفاتورة وفيها مرتجع شراء غير معكوس بالكامل؛ اعكس المرتجع أولاً",
    });
  }
}

/** Company lock order for every existing supplier-invoice mutation: PO(s) → supplier → invoice. */
export async function lockSupplierInvoiceChainTx(
  tx: Tx,
  supplierInvoiceId: number,
  options?: {
    allowVoidedDraft?: boolean;
    additionalRevisionItemIds?: number[];
  },
) {
  const preview = (
    await tx
      .select({ supplierId: supplierInvoices.supplierId })
      .from(supplierInvoices)
      .where(eq(supplierInvoices.id, supplierInvoiceId))
      .limit(1)
  )[0];
  if (!preview)
    throw new TRPCError({
      code: "NOT_FOUND",
      message: "فاتورة المورد غير موجودة",
    });
  const poRows = await tx
    .select({ purchaseOrderId: purchaseOrderRevisions.purchaseOrderId })
    .from(supplierInvoiceLines)
    .innerJoin(
      purchaseOrderRevisionItems,
      eq(
        purchaseOrderRevisionItems.id,
        supplierInvoiceLines.purchaseOrderRevisionItemId,
      ),
    )
    .innerJoin(
      purchaseOrderRevisions,
      eq(purchaseOrderRevisions.id, purchaseOrderRevisionItems.revisionId),
    )
    .where(eq(supplierInvoiceLines.supplierInvoiceId, supplierInvoiceId));
  const additionalPoRows = options?.additionalRevisionItemIds?.length
    ? await tx
        .select({ purchaseOrderId: purchaseOrderRevisions.purchaseOrderId })
        .from(purchaseOrderRevisionItems)
        .innerJoin(
          purchaseOrderRevisions,
          eq(purchaseOrderRevisions.id, purchaseOrderRevisionItems.revisionId),
        )
        .where(
          inArray(
            purchaseOrderRevisionItems.id,
            options.additionalRevisionItemIds,
          ),
        )
    : [];
  const poIds = Array.from(
    new Set([
      ...poRows.map((row) => Number(row.purchaseOrderId)),
      ...additionalPoRows.map((row) => Number(row.purchaseOrderId)),
    ]),
  ).sort((a, b) => a - b);
  for (const purchaseOrderId of poIds) {
    await tx
      .select({ id: purchaseOrders.id })
      .from(purchaseOrders)
      .where(eq(purchaseOrders.id, purchaseOrderId))
      .for("update")
      .limit(1);
  }
  await tx
    .select({ id: suppliers.id })
    .from(suppliers)
    .where(eq(suppliers.id, Number(preview.supplierId)))
    .for("update")
    .limit(1);
  const invoice = (
    await tx
      .select()
      .from(supplierInvoices)
      .where(eq(supplierInvoices.id, supplierInvoiceId))
      .for("update")
      .limit(1)
  )[0];
  if (!invoice)
    throw new TRPCError({
      code: "NOT_FOUND",
      message: "فاتورة المورد غير موجودة",
    });
  if (!options?.allowVoidedDraft) {
    const raw: any = await tx.execute(
      sql`SELECT draftState FROM supplierInvoices WHERE id = ${supplierInvoiceId} LIMIT 1`,
    );
    const state = Array.isArray(raw) ? raw[0]?.[0] : raw?.rows?.[0];
    if (state?.draftState === "VOIDED") {
      throw new TRPCError({
        code: "CONFLICT",
        message:
          "مسودة فاتورة المورد ملغاة وموثقة؛ أنشئ فاتورة جديدة بدلاً من إعادة استخدامها",
      });
    }
  }
  return { invoice, purchaseOrderIds: poIds };
}

async function nextInvoiceNumber(tx: Tx, branchId: number): Promise<string> {
  const ymd = toDateStr().replaceAll("-", "");
  const prefix = `SIN-${branchId}-${ymd}-`;
  const counterKey = `supplier_invoice_${branchId}_${ymd}`;
  const seq = await nextCounterValue(tx, counterKey);
  return `${prefix}${String(seq).padStart(5, "0")}`;
}

export function archiveInactiveExternalNumberNorm(
  externalNumberNorm: string | null | undefined,
  invoiceId: number,
  tag: "voided" | "reversed",
): string {
  const suffix = `#${tag}:${invoiceId}`;
  const base = (externalNumberNorm?.trim() || `inv-${invoiceId}`).slice(
    0,
    Math.max(1, 160 - suffix.length),
  );
  return `${base}${suffix}`;
}

async function assertNoDuplicateActiveSupplierExternalInvoiceTx(
  tx: Tx,
  input: {
    supplierId: number;
    externalInvoiceNumber: string;
    externalNumberNorm: string;
    excludeSupplierInvoiceId?: number | null;
    actionWhat: string;
  },
): Promise<void> {
  const peerRows = await tx
    .select({
      id: supplierInvoices.id,
      supplierId: supplierInvoices.supplierId,
      invoiceNumber: supplierInvoices.invoiceNumber,
      externalInvoiceNumber: supplierInvoices.externalInvoiceNumber,
      externalNumberNorm: supplierInvoices.externalNumberNorm,
      status: supplierInvoices.status,
      draftState: supplierInvoices.draftState,
    })
    .from(supplierInvoices)
    .where(eq(supplierInvoices.supplierId, input.supplierId))
    .for("update");

  const conflict = findConflictingSupplierExternalInvoice(peerRows, {
    supplierId: input.supplierId,
    externalInvoiceNumber: input.externalInvoiceNumber,
    excludeSupplierInvoiceId: input.excludeSupplierInvoiceId,
  });
  if (conflict) {
    throw new TRPCError({
      code: "CONFLICT",
      message: appErrorMessage({
        what: input.actionWhat,
        why: `رقم فاتورة المورد الورقية (${input.externalInvoiceNumber}) مسجل مسبقا لنفس المورد تحت الفاتورة (${conflict.invoiceNumber})`,
        doThis: "راجع الفاتورة القائمة او ادخل رقم فاتورة ورقية مختلفا ثم اعد الحفظ",
      }),
    });
  }

  // تحرير المفتاح الفريد الفيزيائي في القاعدة من أي مسودة ملغاة أو فاتورة معكوسة قديمة قبل الأرشفة التلقائية
  for (const row of peerRows) {
    if (
      input.excludeSupplierInvoiceId != null &&
      Number(row.id) === Number(input.excludeSupplierInvoiceId)
    ) {
      continue;
    }
    if (
      !isBlockingSupplierInvoiceRecord(row) &&
      row.externalNumberNorm === input.externalNumberNorm
    ) {
      const tag = row.draftState === "VOIDED" ? "voided" : "reversed";
      await tx
        .update(supplierInvoices)
        .set({
          externalNumberNorm: archiveInactiveExternalNumberNorm(
            row.externalNumberNorm,
            Number(row.id),
            tag,
          ),
        })
        .where(eq(supplierInvoices.id, Number(row.id)));
    }
  }
}

interface ApprovedRevisionExactAmount {
  purchaseOrderRevisionItemId: number;
  grossAmountIqd: string;
  netAmountIqd: string;
  grossDocumentAmount: string;
  netDocumentAmount: string;
  usdTotal?: string | null;
}

function applyApprovedRevisionExactAmounts(
  document: ReturnType<typeof buildSupplierInvoiceDraftDocument>,
  amounts: ApprovedRevisionExactAmount[],
) {
  const amountByRevisionItem = new Map(
    amounts.map((amount) => [amount.purchaseOrderRevisionItemId, amount]),
  );
  if (
    amountByRevisionItem.size !== amounts.length ||
    amounts.length !== document.lines.length
  ) {
    throw new TRPCError({
      code: "CONFLICT",
      message: "مبالغ النسخة المعتمدة لا تغطي بنود فاتورة المورد كاملة",
    });
  }
  const lines = document.lines.map((line) => {
    const exact = amountByRevisionItem.get(line.purchaseOrderRevisionItemId);
    if (!exact) {
      throw new TRPCError({
        code: "CONFLICT",
        message: "مبلغ بند النسخة المعتمدة مفقود",
      });
    }
    const grossNetAmount = money(exact.grossAmountIqd);
    const netAmount = money(exact.netAmountIqd);
    const discountAmount = round2(grossNetAmount.minus(netAmount));
    const usdTotal = exact.usdTotal == null ? null : money(exact.usdTotal);
    if (
      grossNetAmount.isNegative() ||
      netAmount.isNegative() ||
      discountAmount.isNegative() ||
      usdTotal?.isNegative()
    ) {
      throw new TRPCError({
        code: "CONFLICT",
        message: "مبلغ بند النسخة المعتمدة لا يقبل السالب",
      });
    }
    return {
      ...line,
      unitPriceIqd: netAmount.dividedBy(line.invoicedBaseQuantity),
      grossNetAmount,
      discountAmount,
      netAmount,
      taxAmount: money(0),
      totalAmount: netAmount,
      usdUnitPrice:
        usdTotal == null ? null : usdTotal.dividedBy(line.invoicedBaseQuantity),
      usdTotal,
    };
  });
  const subtotal = round2(
    lines.reduce((sum, line) => sum.plus(line.grossNetAmount), money(0)),
  );
  const discount = round2(
    lines.reduce((sum, line) => sum.plus(line.discountAmount), money(0)),
  );
  const total = round2(subtotal.minus(discount));
  const documentDiscount = round2(
    amounts.reduce(
      (sum, amount) =>
        sum.plus(
          money(amount.grossDocumentAmount).minus(
            money(amount.netDocumentAmount),
          ),
        ),
      money(0),
    ),
  );
  if (documentDiscount.isNegative()) {
    throw new TRPCError({
      code: "CONFLICT",
      message: "خصم النسخة المعتمدة بعملة المستند لا يقبل السالب",
    });
  }
  const usdTotal = lines.some((line) => line.usdTotal != null)
    ? round2(
        lines.reduce(
          (sum, line) => sum.plus(line.usdTotal ?? money(0)),
          money(0),
        ),
      )
    : null;
  const canonicalBase = JSON.parse(document.canonical) as Record<
    string,
    unknown
  >;
  const canonical = stableCanonical({
    ...canonicalBase,
    subtotal: toDbMoney(subtotal),
    taxAmount: "0.00",
    discountAmount: toDbMoney(discount),
    documentTaxAmount: "0.00",
    documentDiscountAmount: toDbMoney(documentDiscount),
    totalAmount: toDbMoney(total),
    usdTotal: usdTotal == null ? null : toDbMoney(usdTotal),
    lines: lines.map((line) => ({
      lineNo: line.lineNo,
      purchaseOrderRevisionItemId: line.purchaseOrderRevisionItemId,
      description: line.description,
      invoicedBaseQuantity: line.invoicedBaseQuantity,
      unitPriceIqd: toDbMoney(line.unitPriceIqd),
      grossNetAmount: toDbMoney(line.grossNetAmount),
      discountAmount: toDbMoney(line.discountAmount),
      netAmount: toDbMoney(line.netAmount),
      taxAmount: "0.00",
      totalAmount: toDbMoney(line.totalAmount),
      usdUnitPrice: line.usdUnitPrice?.toFixed(4) ?? null,
      usdTotal: line.usdTotal == null ? null : toDbMoney(line.usdTotal),
    })),
  });
  return {
    ...document,
    tax: money(0),
    discount,
    subtotal,
    total,
    usdTotal,
    lines,
    canonical,
    payloadHash: sha256(canonical),
  };
}

export async function createSupplierInvoiceInTx(
  tx: Tx,
  input: CreateSupplierInvoiceInput,
  actor: Actor,
  options: {
    /**
     * Internal-only automatic-posting path. Purchase-order revision rows
     * already contain the allocated supplier discount and final rounding, so
     * their immutable line totals must be copied exactly rather than applying
     * the header discount a second time or re-deriving cents from unit prices.
     */
    approvedRevisionExactAmounts?: ApprovedRevisionExactAmount[];
    /** Optional creator attribution when the PO approver auto-posts the invoice on behalf of the PO creator. */
    attributedCreatedById?: number | null;
  } = {},
) {
  const clientRequestId = required(input.clientRequestId, "مفتاح الطلب", 120);
  const builtDocument = buildSupplierInvoiceDraftDocument(
    {
      supplierId: input.supplierId,
      branchId: input.branchId,
      currency: input.currency,
    },
    input,
  );
  const document = options.approvedRevisionExactAmounts
    ? applyApprovedRevisionExactAmounts(
        builtDocument,
        options.approvedRevisionExactAmounts,
      )
    : builtDocument;
  const {
    externalInvoiceNumber,
    externalNumberNorm,
    evidenceReference,
    rate,
    tax,
    discount,
    subtotal,
    total,
    usdTotal,
    lines: normalizedLines,
    canonical,
    payloadHash,
    revisionItemIds: revisionIds,
  } = document;
  const executeInExistingTransaction = async () => {
    const existing = (
      await tx
        .select()
        .from(supplierInvoices)
        .where(eq(supplierInvoices.clientRequestId, clientRequestId))
        .limit(1)
    )[0];
    if (existing) {
      if (!payloadHashMatches(payloadHash, existing.payloadHash))
        throw new TRPCError({
          code: "CONFLICT",
          message: "مفتاح الطلب مستعمل لفاتورة مورد مختلفة",
        });
      assertPurchaseBranch(existing, actor);
      return { ...existing, idempotentReplay: true as const };
    }
    if (actor.role !== "admin" && actor.branchId !== input.branchId)
      throw new TRPCError({
        code: "FORBIDDEN",
        message: "لا يمكنك إنشاء فاتورة في فرع آخر",
      });
    await assertPeriodOpen(tx, new Date(`${input.invoiceDate}T00:00:00.000Z`));
    const snapshotPreview = await tx
      .select({
        item: purchaseOrderRevisionItems,
        revision: purchaseOrderRevisions,
        order: purchaseOrders,
      })
      .from(purchaseOrderRevisionItems)
      .innerJoin(
        purchaseOrderRevisions,
        eq(purchaseOrderRevisions.id, purchaseOrderRevisionItems.revisionId),
      )
      .innerJoin(
        purchaseOrders,
        eq(purchaseOrders.id, purchaseOrderRevisions.purchaseOrderId),
      )
      .where(inArray(purchaseOrderRevisionItems.id, revisionIds))
      .orderBy(asc(purchaseOrders.id), asc(purchaseOrderRevisionItems.id));
    if (snapshotPreview.length !== revisionIds.length)
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "أحد بنود نسخة أمر الشراء غير موجود",
      });
    const poIds = Array.from(
      new Set(snapshotPreview.map((row) => Number(row.order.id))),
    ).sort((a, b) => a - b);
    for (const purchaseOrderId of poIds) {
      await tx
        .select({ id: purchaseOrders.id })
        .from(purchaseOrders)
        .where(eq(purchaseOrders.id, purchaseOrderId))
        .for("update")
        .limit(1);
    }
    const supplier = (
      await tx
        .select()
        .from(suppliers)
        .where(eq(suppliers.id, input.supplierId))
        .for("update")
        .limit(1)
    )[0];
    if (!supplier || !supplier.isActive)
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "المورد غير موجود أو غير نشط",
      });
    const snapshots = await tx
      .select({
        item: purchaseOrderRevisionItems,
        revision: purchaseOrderRevisions,
        order: purchaseOrders,
      })
      .from(purchaseOrderRevisionItems)
      .innerJoin(
        purchaseOrderRevisions,
        eq(purchaseOrderRevisions.id, purchaseOrderRevisionItems.revisionId),
      )
      .innerJoin(
        purchaseOrders,
        eq(purchaseOrders.id, purchaseOrderRevisions.purchaseOrderId),
      )
      .where(inArray(purchaseOrderRevisionItems.id, revisionIds))
      .orderBy(asc(purchaseOrders.id), asc(purchaseOrderRevisionItems.id))
      .for("update");
    if (snapshots.length !== revisionIds.length)
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "أحد بنود نسخة أمر الشراء غير موجود",
      });
    const snapshotById = new Map(
      snapshots.map((row) => [Number(row.item.id), row] as const),
    );
    for (const line of normalizedLines) {
      const snapshot = snapshotById.get(line.purchaseOrderRevisionItemId)!;
      const exactAmount = options.approvedRevisionExactAmounts?.find(
        (amount) =>
          amount.purchaseOrderRevisionItemId ===
          line.purchaseOrderRevisionItemId,
      );
      if (exactAmount) {
        const grossDocumentUnitPrice =
          snapshot.order.agreedCurrency === "USD"
            ? (snapshot.item.usdListUnitPrice ?? snapshot.item.usdUnitPrice)
            : snapshot.item.listUnitPrice;
        if (grossDocumentUnitPrice == null) {
          throw new TRPCError({
            code: "CONFLICT",
            message: "سعر قائمة النسخة المعتمدة مفقود",
          });
        }
        const expectedGrossDocument = round2(
          money(grossDocumentUnitPrice).times(snapshot.item.quantity),
        );
        const expectedNetDocument =
          snapshot.order.agreedCurrency === "USD"
            ? money(snapshot.item.usdLineTotal ?? "0")
            : money(snapshot.item.lineTotal);
        const expectedGrossIqd =
          snapshot.order.agreedCurrency === "USD"
            ? round2(
                expectedGrossDocument.times(
                  snapshot.revision.agreedRate ?? "0",
                ),
              )
            : expectedGrossDocument;
        if (
          money(exactAmount.grossAmountIqd).lt(
            money(exactAmount.netAmountIqd),
          ) ||
          toDbMoney(exactAmount.grossAmountIqd) !==
            toDbMoney(expectedGrossIqd) ||
          toDbMoney(exactAmount.netAmountIqd) !==
            toDbMoney(snapshot.item.lineTotal) ||
          toDbMoney(exactAmount.grossDocumentAmount) !==
            toDbMoney(expectedGrossDocument) ||
          toDbMoney(exactAmount.netDocumentAmount) !==
            toDbMoney(expectedNetDocument) ||
          (snapshot.order.agreedCurrency === "USD" &&
            toDbMoney(exactAmount.usdTotal ?? "0") !==
              toDbMoney(snapshot.item.usdLineTotal ?? "0"))
        ) {
          throw new TRPCError({
            code: "CONFLICT",
            message: "مبلغ فاتورة المورد التلقائية لا يطابق النسخة المعتمدة",
          });
        }
      }
      if (
        Number(snapshot.order.approvedRevisionId) !==
        Number(snapshot.revision.id)
      ) {
        throw new TRPCError({
          code: "CONFLICT",
          message: "فاتورة المورد لا تُربط إلا بنسخ أوامر شراء معتمدة",
        });
      }
      if (
        Number(snapshot.order.supplierId) !== input.supplierId ||
        Number(snapshot.order.branchId) !== input.branchId ||
        snapshot.order.agreedCurrency !== input.currency
      ) {
        throw new TRPCError({
          code: "CONFLICT",
          message: "كل أوامر الفاتورة يجب أن تتطابق في المورد والفرع والعملة",
        });
      }
      if (
        snapshot.order.status === "CANCELLED" ||
        snapshot.order.status === "DRAFT" ||
        snapshot.order.status === "SENT"
      ) {
        throw new TRPCError({
          code: "CONFLICT",
          message: "حالة أحد أوامر الشراء لا تسمح بفوترة المورد",
        });
      }
    }
    await assertNoDuplicateActiveSupplierExternalInvoiceTx(tx, {
      supplierId: input.supplierId,
      externalInvoiceNumber,
      externalNumberNorm,
      actionWhat: "تعذر حفظ فاتورة المورد",
    });
    const invoiceNumber = await nextInvoiceNumber(tx, input.branchId);
    const inserted = await tx.insert(supplierInvoices).values({
      invoiceNumber,
      clientRequestId,
      origin: "NATIVE",
      supplierId: input.supplierId,
      externalInvoiceNumber,
      externalNumberNorm,
      branchId: input.branchId,
      status: "DRAFT",
      invoiceDate: input.invoiceDate,
      dueDate: input.dueDate ?? null,
      currency: input.currency,
      agreedRate: input.currency === "USD" ? rate.toFixed(4) : null,
      subtotal: toDbMoney(subtotal),
      taxAmount: toDbMoney(tax),
      discountAmount: toDbMoney(discount),
      totalAmount: toDbMoney(total),
      usdTotal: usdTotal == null ? null : toDbMoney(usdTotal),
      payloadCanonical: canonical,
      payloadHash,
      evidenceType: input.evidenceType,
      evidenceReference,
      createdBy:
        options.attributedCreatedById != null
          ? options.attributedCreatedById
          : actor.userId,
    });
    const supplierInvoiceId = extractInsertId(inserted);
    await tx.insert(supplierInvoiceLines).values(
      normalizedLines.map((line) => {
        const snapshot = snapshotById.get(line.purchaseOrderRevisionItemId)!;
        return {
          supplierInvoiceId,
          lineNo: line.lineNo,
          purchaseOrderRevisionItemId: line.purchaseOrderRevisionItemId,
          variantId: Number(snapshot.item.variantId),
          description: line.description,
          invoicedBaseQuantity: line.invoicedBaseQuantity,
          unitPriceIqd: toDbMoney(line.unitPriceIqd),
          netAmount: toDbMoney(line.netAmount),
          taxAmount: toDbMoney(line.taxAmount),
          totalAmount: toDbMoney(line.totalAmount),
          usdUnitPrice: line.usdUnitPrice?.toFixed(4) ?? null,
          usdTotal: line.usdTotal == null ? null : toDbMoney(line.usdTotal),
        };
      }),
    );
    return {
      supplierInvoiceId,
      invoiceNumber,
      totalAmount: toDbMoney(total),
      idempotentReplay: false as const,
    };
  };
  return executeInExistingTransaction();
}

export async function createSupplierInvoice(
  input: CreateSupplierInvoiceInput,
  actor: Actor,
) {
  return withTx((tx) => createSupplierInvoiceInTx(tx, input, actor));
}

export interface UpdateSupplierInvoiceDraftInput {
  supplierInvoiceId: number;
  expectedVersion: number;
  requestKey: string;
  reason: string;
  document: SupplierInvoiceDraftDocumentInput;
}

export interface VoidSupplierInvoiceDraftInput {
  supplierInvoiceId: number;
  expectedVersion: number;
  requestKey: string;
  reason: string;
}

export interface MatchSupplierInvoiceDraftInput {
  supplierInvoiceId: number;
  expectedInvoiceVersion: number;
  matchKey: string;
  allocations?: Array<{
    supplierInvoiceLineId: number;
    goodsReceiptItemId: number;
    matchedBaseQuantity: number;
  }>;
}

export async function updateSupplierInvoiceDraft(
  input: UpdateSupplierInvoiceDraftInput,
  actor: Actor,
) {
  const requestKey = required(input.requestKey, "مفتاح الطلب", 120);
  const reason = required(input.reason, "سبب التعديل", 500);
  if (reason.length < 3) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "تعذر تعديل مسودة فاتورة المورد",
        why: "سبب التعديل قصير جدا ويجب الا يقل عن 3 احرف",
        doThis: "اكتب سبب التعديل بوضوح ثم اعد المحاولة",
      }),
    });
  }
  if (!Number.isSafeInteger(input.expectedVersion) || input.expectedVersion <= 0) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "تعذر تعديل مسودة فاتورة المورد",
        why: "نسخة الفاتورة المتوقعة غير صالحة",
        doThis: "حدث شاشة الفاتورة واعد المحاولة",
      }),
    });
  }
  const requestPayloadHash = buildSupplierInvoiceDraftRequestHash({
    action: "UPDATE_DRAFT",
    supplierInvoiceId: input.supplierInvoiceId,
    expectedVersion: input.expectedVersion,
    reason,
    document: input.document,
  });

  return withTx(async (tx) => {
    const existingRev = (
      await tx
        .select()
        .from(supplierInvoiceDraftRevisions)
        .where(eq(supplierInvoiceDraftRevisions.requestKey, requestKey))
        .limit(1)
    )[0];
    if (existingRev) {
      if (
        existingRev.action !== "UPDATE_DRAFT" ||
        !payloadHashMatches(requestPayloadHash, existingRev.requestPayloadHash)
      ) {
        throw new TRPCError({
          code: "CONFLICT",
          message: appErrorMessage({
            what: "تعذر تعديل مسودة فاتورة المورد",
            why: "مفتاح طلب التعديل مستعمل مسبقا لعملية او بيانات مختلفة",
            doThis: "حدث الصفحة لتوليد مفتاح طلب جديد ثم اعد الحفظ",
          }),
        });
      }
      const [inv] = await tx
        .select()
        .from(supplierInvoices)
        .where(eq(supplierInvoices.id, Number(existingRev.supplierInvoiceId)))
        .limit(1);
      if (inv) assertPurchaseBranch(inv, actor);
      return {
        supplierInvoiceId: Number(existingRev.supplierInvoiceId),
        revisionId: Number(existingRev.id),
        version: Number(existingRev.resultVersion),
        status: "DRAFT" as const,
        draftState: "ACTIVE" as const,
        idempotentReplay: true as const,
      };
    }

    const { invoice } = await lockSupplierInvoiceChainTx(tx, input.supplierInvoiceId);
    assertPurchaseBranch(invoice, actor);
    if (invoice.origin !== "NATIVE" || invoice.draftState !== "ACTIVE") {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "تعذر تعديل مسودة فاتورة المورد",
          why: "لا يمكن تعديل فاتورة ملغاة او تاريخية غير نشطة",
          doThis: "راجع حالة الفاتورة او انشئ فاتورة بديلة نشطة",
        }),
      });
    }
    if (!["DRAFT", "ON_HOLD", "MATCHED"].includes(invoice.status)) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "تعذر تعديل مسودة فاتورة المورد",
          why: "الفاتورة مرحلة او معكوسة ولا تقبل التعديل المباشر",
          doThis: "استخدم مسار عكس الفاتورة المرحلة بدلا من تعديل المسودة",
        }),
      });
    }
    if (Number(invoice.version) !== input.expectedVersion) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "تعذر تعديل مسودة فاتورة المورد",
          why: "تغيرت نسخة الفاتورة اثناء فتح الشاشة",
          doThis: "حدث بيانات الفاتورة لقراءة احدث نسخة ثم اعد المحاولة",
        }),
      });
    }
    const [pendingReq] = await tx
      .select({ id: supplierInvoiceApprovalRequests.id })
      .from(supplierInvoiceApprovalRequests)
      .where(
        and(
          eq(supplierInvoiceApprovalRequests.supplierInvoiceId, Number(invoice.id)),
          eq(supplierInvoiceApprovalRequests.status, "PENDING"),
        ),
      )
      .for("update")
      .limit(1);
    if (pendingReq) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "تعذر تعديل مسودة فاتورة المورد",
          why: "يوجد طلب اعتماد معلق على هذه الفاتورة",
          doThis: "ارفض طلب الاعتماد المعلق اولا ثم عدل المسودة",
        }),
      });
    }

    await assertPeriodOpen(tx, new Date(`${input.document.invoiceDate}T00:00:00.000Z`));
    const built = buildSupplierInvoiceDraftDocument(
      {
        supplierId: Number(invoice.supplierId),
        branchId: Number(invoice.branchId),
        currency: invoice.currency,
      },
      input.document,
    );

    await assertNoDuplicateActiveSupplierExternalInvoiceTx(tx, {
      supplierId: Number(invoice.supplierId),
      externalInvoiceNumber: built.externalInvoiceNumber,
      externalNumberNorm: built.externalNumberNorm,
      excludeSupplierInvoiceId: Number(invoice.id),
      actionWhat: "تعذر تعديل مسودة فاتورة المورد",
    });

    const snapshots = await tx
      .select({
        item: purchaseOrderRevisionItems,
        revision: purchaseOrderRevisions,
        order: purchaseOrders,
      })
      .from(purchaseOrderRevisionItems)
      .innerJoin(
        purchaseOrderRevisions,
        eq(purchaseOrderRevisions.id, purchaseOrderRevisionItems.revisionId),
      )
      .innerJoin(
        purchaseOrders,
        eq(purchaseOrders.id, purchaseOrderRevisions.purchaseOrderId),
      )
      .where(inArray(purchaseOrderRevisionItems.id, built.revisionItemIds))
      .orderBy(asc(purchaseOrders.id), asc(purchaseOrderRevisionItems.id))
      .for("update");
    if (snapshots.length !== built.revisionItemIds.length) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعذر تعديل مسودة فاتورة المورد",
          why: "احد بنود نسخة امر الشراء المرتبطة غير موجود",
          doThis: "تحقق من بنود امر الشراء المعتمد ثم اعد المحاولة",
        }),
      });
    }
    const snapshotById = new Map(snapshots.map((row) => [Number(row.item.id), row] as const));
    for (const line of built.lines) {
      const snapshot = snapshotById.get(line.purchaseOrderRevisionItemId)!;
      if (Number(snapshot.order.approvedRevisionId) !== Number(snapshot.revision.id)) {
        throw new TRPCError({
          code: "CONFLICT",
          message: appErrorMessage({
            what: "تعذر تعديل مسودة فاتورة المورد",
            why: "احد البنود لا يعود الى النسخة المعتمدة الحالية لامر الشراء",
            doThis: "حدث بيانات الفاتورة او اعتمد نسخة امر الشراء اولا",
          }),
        });
      }
      if (
        Number(snapshot.order.supplierId) !== Number(invoice.supplierId) ||
        Number(snapshot.order.branchId) !== Number(invoice.branchId) ||
        snapshot.order.agreedCurrency !== invoice.currency
      ) {
        throw new TRPCError({
          code: "CONFLICT",
          message: appErrorMessage({
            what: "تعذر تعديل مسودة فاتورة المورد",
            why: "بند امر الشراء لا يطابق المورد او الفرع او العملة",
            doThis: "تاكد من ربط المسودة ببنود نفس المورد والفرع والعملة",
          }),
        });
      }
      if (["CANCELLED", "DRAFT", "SENT"].includes(snapshot.order.status)) {
        throw new TRPCError({
          code: "CONFLICT",
          message: appErrorMessage({
            what: "تعذر تعديل مسودة فاتورة المورد",
            why: "حالة امر الشراء المرتبط لا تسمح بفوترة المورد",
            doThis: "تاكد من ان امر الشراء معتمد وغير ملغى",
          }),
        });
      }
    }

    const resultVersion = input.expectedVersion + 1;
    const now = new Date();
    await tx
      .update(supplierInvoices)
      .set({
        externalInvoiceNumber: built.externalInvoiceNumber,
        externalNumberNorm: built.externalNumberNorm,
        status: "DRAFT",
        holdReason: null,
        version: resultVersion,
        invoiceDate: input.document.invoiceDate,
        dueDate: input.document.dueDate ?? null,
        agreedRate: invoice.currency === "USD" ? built.rate.toFixed(4) : null,
        subtotal: toDbMoney(built.subtotal),
        taxAmount: toDbMoney(built.tax),
        discountAmount: toDbMoney(built.discount),
        totalAmount: toDbMoney(built.total),
        usdTotal: built.usdTotal == null ? null : toDbMoney(built.usdTotal),
        payloadCanonical: built.canonical,
        payloadHash: built.payloadHash,
        evidenceType: input.document.evidenceType,
        evidenceReference: built.evidenceReference,
      })
      .where(eq(supplierInvoices.id, Number(invoice.id)));

    const existingLineIds = (
      await tx
        .select({ id: supplierInvoiceLines.id })
        .from(supplierInvoiceLines)
        .where(eq(supplierInvoiceLines.supplierInvoiceId, Number(invoice.id)))
        .orderBy(asc(supplierInvoiceLines.id))
        .for("update")
    ).map((row) => Number(row.id));
    if (existingLineIds.length > 0) {
      await tx
        .delete(supplierInvoiceMatchAllocations)
        .where(
          inArray(
            supplierInvoiceMatchAllocations.supplierInvoiceLineId,
            existingLineIds,
          ),
        );
    }

    await tx
      .delete(supplierInvoiceLines)
      .where(eq(supplierInvoiceLines.supplierInvoiceId, Number(invoice.id)));
    await tx.insert(supplierInvoiceLines).values(
      built.lines.map((line) => {
        const snapshot = snapshotById.get(line.purchaseOrderRevisionItemId)!;
        return {
          supplierInvoiceId: Number(invoice.id),
          lineNo: line.lineNo,
          purchaseOrderRevisionItemId: line.purchaseOrderRevisionItemId,
          variantId: Number(snapshot.item.variantId),
          description: line.description,
          invoicedBaseQuantity: line.invoicedBaseQuantity,
          unitPriceIqd: toDbMoney(line.unitPriceIqd),
          netAmount: toDbMoney(line.netAmount),
          taxAmount: toDbMoney(line.taxAmount),
          totalAmount: toDbMoney(line.totalAmount),
          usdUnitPrice: line.usdUnitPrice?.toFixed(4) ?? null,
          usdTotal: line.usdTotal == null ? null : toDbMoney(line.usdTotal),
        };
      }),
    );

    const [latestRev] = await tx
      .select({ revisionNo: supplierInvoiceDraftRevisions.revisionNo })
      .from(supplierInvoiceDraftRevisions)
      .where(eq(supplierInvoiceDraftRevisions.supplierInvoiceId, Number(invoice.id)))
      .orderBy(desc(supplierInvoiceDraftRevisions.revisionNo))
      .for("update")
      .limit(1);
    const revisionNo = Number(latestRev?.revisionNo ?? 0) + 1;
    const insertedRev = await tx.insert(supplierInvoiceDraftRevisions).values({
      supplierInvoiceId: Number(invoice.id),
      revisionNo,
      action: "UPDATE_DRAFT",
      requestKey,
      requestPayloadHash,
      baseVersion: input.expectedVersion,
      resultVersion,
      beforeCanonical: invoice.payloadCanonical,
      beforeHash: invoice.payloadHash,
      afterCanonical: built.canonical,
      afterHash: built.payloadHash,
      reason,
      actedBy: actor.userId,
      actedAt: now,
    });
    const revisionId = extractInsertId(insertedRev);

    await logAuditTx(
      tx,
      { userId: actor.userId, branchId: actor.branchId ?? null },
      {
        action: "supplierInvoice.draft.updated",
        entityType: "supplierInvoice",
        entityId: Number(invoice.id),
        branchId: Number(invoice.branchId),
        newValue: {
          revisionId,
          revisionNo,
          baseVersion: input.expectedVersion,
          resultVersion,
          totalAmount: toDbMoney(built.total),
          reason,
        },
      },
    );

    return {
      supplierInvoiceId: Number(invoice.id),
      revisionId,
      version: resultVersion,
      status: "DRAFT" as const,
      draftState: "ACTIVE" as const,
      totalAmount: toDbMoney(built.total),
      idempotentReplay: false as const,
    };
  });
}

export async function voidSupplierInvoiceDraft(
  input: VoidSupplierInvoiceDraftInput,
  actor: Actor,
) {
  const requestKey = required(input.requestKey, "مفتاح الطلب", 120);
  const reason = required(input.reason, "سبب الإلغاء", 500);
  if (reason.length < 3) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "تعذر الغاء مسودة فاتورة المورد",
        why: "سبب الالغاء قصير جدا ويجب الا يقل عن 3 احرف",
        doThis: "اكتب سبب الغاء المسودة بوضوح ثم اعد المحاولة",
      }),
    });
  }
  if (!Number.isSafeInteger(input.expectedVersion) || input.expectedVersion <= 0) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "تعذر الغاء مسودة فاتورة المورد",
        why: "نسخة الفاتورة المتوقعة غير صالحة",
        doThis: "حدث شاشة الفاتورة واعد المحاولة",
      }),
    });
  }
  const requestPayloadHash = buildSupplierInvoiceDraftRequestHash({
    action: "VOID_DRAFT",
    supplierInvoiceId: input.supplierInvoiceId,
    expectedVersion: input.expectedVersion,
    reason,
  });

  return withTx(async (tx) => {
    const existingRev = (
      await tx
        .select()
        .from(supplierInvoiceDraftRevisions)
        .where(eq(supplierInvoiceDraftRevisions.requestKey, requestKey))
        .limit(1)
    )[0];
    if (existingRev) {
      if (
        existingRev.action !== "VOID_DRAFT" ||
        !payloadHashMatches(requestPayloadHash, existingRev.requestPayloadHash)
      ) {
        throw new TRPCError({
          code: "CONFLICT",
          message: appErrorMessage({
            what: "تعذر الغاء مسودة فاتورة المورد",
            why: "مفتاح طلب الالغاء مستعمل مسبقا لعملية او بيانات مختلفة",
            doThis: "حدث الصفحة لتوليد مفتاح طلب جديد ثم اعد المحاولة",
          }),
        });
      }
      const [inv] = await tx
        .select()
        .from(supplierInvoices)
        .where(eq(supplierInvoices.id, Number(existingRev.supplierInvoiceId)))
        .limit(1);
      if (inv) assertPurchaseBranch(inv, actor);
      return {
        supplierInvoiceId: Number(existingRev.supplierInvoiceId),
        revisionId: Number(existingRev.id),
        version: Number(existingRev.resultVersion),
        status: "DRAFT" as const,
        draftState: "VOIDED" as const,
        idempotentReplay: true as const,
      };
    }

    const { invoice } = await lockSupplierInvoiceChainTx(tx, input.supplierInvoiceId);
    assertPurchaseBranch(invoice, actor);
    if (invoice.origin !== "NATIVE" || invoice.draftState !== "ACTIVE") {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "تعذر الغاء مسودة فاتورة المورد",
          why: "المسودة ملغاة بالفعل او ليست مسودة نشطة قابلة للالغاء",
          doThis: "حدث قائمة الفواتير للتحقق من حالتها الحالية",
        }),
      });
    }
    if (!["DRAFT", "ON_HOLD", "MATCHED"].includes(invoice.status)) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "تعذر الغاء مسودة فاتورة المورد",
          why: "الفاتورة مرحلة او معكوسة ولا تلغى كمسودة",
          doThis: "استخدم مسار طلب عكس الفاتورة المرحلة",
        }),
      });
    }
    if (Number(invoice.version) !== input.expectedVersion) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "تعذر الغاء مسودة فاتورة المورد",
          why: "تغيرت نسخة الفاتورة بعد فتح الشاشة",
          doThis: "حدث بيانات الفاتورة لقراءة احدث نسخة ثم اعد المحاولة",
        }),
      });
    }
    const [pendingReq] = await tx
      .select({ id: supplierInvoiceApprovalRequests.id })
      .from(supplierInvoiceApprovalRequests)
      .where(
        and(
          eq(supplierInvoiceApprovalRequests.supplierInvoiceId, Number(invoice.id)),
          eq(supplierInvoiceApprovalRequests.status, "PENDING"),
        ),
      )
      .for("update")
      .limit(1);
    if (pendingReq) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "تعذر الغاء مسودة فاتورة المورد",
          why: "يوجد طلب اعتماد معلق على هذه الفاتورة",
          doThis: "ارفض طلب الاعتماد المعلق اولا ثم الغ المسودة",
        }),
      });
    }

    const resultVersion = input.expectedVersion + 1;
    const now = new Date();
    const archivedExtNorm =
      invoice.externalNumberNorm != null
        ? archiveInactiveExternalNumberNorm(
            invoice.externalNumberNorm,
            Number(invoice.id),
            "voided",
          )
        : invoice.externalNumberNorm;
    await tx
      .update(supplierInvoices)
      .set({
        status: "DRAFT",
        holdReason: null,
        draftState: "VOIDED",
        externalNumberNorm: archivedExtNorm,
        voidedBy: actor.userId,
        voidedAt: now,
        voidReason: reason,
        version: resultVersion,
      })
      .where(eq(supplierInvoices.id, Number(invoice.id)));

    const afterCanonical = stableCanonical({
      baseHash: invoice.payloadHash,
      draftState: "VOIDED",
      voidReason: reason,
    });
    const afterHash = sha256(afterCanonical);

    const [latestRev] = await tx
      .select({ revisionNo: supplierInvoiceDraftRevisions.revisionNo })
      .from(supplierInvoiceDraftRevisions)
      .where(eq(supplierInvoiceDraftRevisions.supplierInvoiceId, Number(invoice.id)))
      .orderBy(desc(supplierInvoiceDraftRevisions.revisionNo))
      .for("update")
      .limit(1);
    const revisionNo = Number(latestRev?.revisionNo ?? 0) + 1;
    const insertedRev = await tx.insert(supplierInvoiceDraftRevisions).values({
      supplierInvoiceId: Number(invoice.id),
      revisionNo,
      action: "VOID_DRAFT",
      requestKey,
      requestPayloadHash,
      baseVersion: input.expectedVersion,
      resultVersion,
      beforeCanonical: invoice.payloadCanonical,
      beforeHash: invoice.payloadHash,
      afterCanonical,
      afterHash,
      reason,
      actedBy: actor.userId,
      actedAt: now,
    });
    const revisionId = extractInsertId(insertedRev);

    await logAuditTx(
      tx,
      { userId: actor.userId, branchId: actor.branchId ?? null },
      {
        action: "supplierInvoice.draft.voided",
        entityType: "supplierInvoice",
        entityId: Number(invoice.id),
        branchId: Number(invoice.branchId),
        newValue: {
          revisionId,
          revisionNo,
          baseVersion: input.expectedVersion,
          resultVersion,
          voidReason: reason,
        },
      },
    );

    return {
      supplierInvoiceId: Number(invoice.id),
      revisionId,
      version: resultVersion,
      status: "DRAFT" as const,
      draftState: "VOIDED" as const,
      idempotentReplay: false as const,
    };
  });
}

export async function matchSupplierInvoiceDraft(
  input: MatchSupplierInvoiceDraftInput,
  actor: Actor,
) {
  return withTx(async (tx) => {
    const { invoice } = await lockSupplierInvoiceChainTx(tx, input.supplierInvoiceId);
    assertPurchaseBranch(invoice, actor);
    if (invoice.draftState === "VOIDED") {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "تعذر تشغيل المطابقة الثلاثية",
          why: "مسودة فاتورة المورد ملغاة ولا تقبل المطابقة",
          doThis: "استعمل مسودة فاتورة نشطة غير ملغاة",
        }),
      });
    }
    let allocations = input.allocations ?? [];
    if (allocations.length === 0) {
      const lines = await tx
        .select()
        .from(supplierInvoiceLines)
        .where(eq(supplierInvoiceLines.supplierInvoiceId, input.supplierInvoiceId))
        .orderBy(asc(supplierInvoiceLines.lineNo));
      if (!lines.length) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: appErrorMessage({
            what: "تعذر تشغيل المطابقة الثلاثية",
            why: "لا توجد بنود مسجلة في فاتورة المورد",
            doThis: "عدل مسودة الفاتورة لاضافة البنود المطابقة لامر الشراء اولا",
          }),
        });
      }
      const revItemIds = Array.from(
        new Set(
          lines
            .map((l) => l.purchaseOrderRevisionItemId)
            .filter((id): id is number => id != null)
            .map(Number),
        ),
      );
      if (revItemIds.length === 0) {
        throw new TRPCError({
          code: "CONFLICT",
          message: appErrorMessage({
            what: "تعذر تشغيل المطابقة الثلاثية",
            why: "بنود الفاتورة غير مرتبطة ببنود نسخة امر الشراء المعتمدة",
            doThis: "تحقق من ربط بنود المسودة بامر الشراء المعتمد",
          }),
        });
      }
      const candidateReceipts = await tx
        .select({ item: goodsReceiptItems, receipt: goodsReceipts })
        .from(goodsReceiptItems)
        .innerJoin(goodsReceipts, eq(goodsReceipts.id, goodsReceiptItems.goodsReceiptId))
        .where(
          and(
            inArray(goodsReceiptItems.purchaseOrderRevisionItemId, revItemIds),
            eq(goodsReceipts.branchId, Number(invoice.branchId)),
            eq(goodsReceipts.supplierId, Number(invoice.supplierId)),
            inArray(goodsReceipts.status, ["POSTED", "PARTIALLY_REVERSED"]),
          ),
        )
        .orderBy(asc(goodsReceipts.id), asc(goodsReceiptItems.id))
        .for("update");

      const candidateItemIds = candidateReceipts.map((r) => Number(r.item.id));
      const postedAllocRows = candidateItemIds.length
        ? await tx
            .select({
              goodsReceiptItemId: supplierInvoiceMatchAllocations.goodsReceiptItemId,
              matchedBaseQuantity: supplierInvoiceMatchAllocations.matchedBaseQuantity,
              supplierInvoiceId: supplierInvoiceMatchRuns.supplierInvoiceId,
              runNo: supplierInvoiceMatchRuns.runNo,
            })
            .from(supplierInvoiceMatchAllocations)
            .innerJoin(
              supplierInvoiceMatchRuns,
              eq(supplierInvoiceMatchRuns.id, supplierInvoiceMatchAllocations.matchRunId),
            )
            .innerJoin(
              supplierInvoices,
              eq(supplierInvoices.id, supplierInvoiceMatchRuns.supplierInvoiceId),
            )
            .where(
              and(
                inArray(supplierInvoiceMatchAllocations.goodsReceiptItemId, candidateItemIds),
                eq(supplierInvoices.status, "POSTED"),
                ne(supplierInvoices.id, input.supplierInvoiceId),
              ),
            )
        : [];

      const latestPostedRunByInv = new Map<number, number>();
      for (const row of postedAllocRows) {
        const invId = Number(row.supplierInvoiceId);
        const rNo = Number(row.runNo);
        if (rNo > (latestPostedRunByInv.get(invId) ?? 0)) {
          latestPostedRunByInv.set(invId, rNo);
        }
      }
      const alreadyMatchedByGrnItem = new Map<number, number>();
      for (const row of postedAllocRows) {
        if (Number(row.runNo) !== latestPostedRunByInv.get(Number(row.supplierInvoiceId))) continue;
        const gid = Number(row.goodsReceiptItemId);
        alreadyMatchedByGrnItem.set(
          gid,
          (alreadyMatchedByGrnItem.get(gid) ?? 0) + Number(row.matchedBaseQuantity),
        );
      }

      const remainingByGrnItem = new Map<number, number>();
      for (const row of candidateReceipts) {
        const gid = Number(row.item.id);
        const avail =
          Number(row.item.acceptedBaseQuantity) -
          Number(row.item.reversedBaseQuantity) -
          Number(row.item.returnedBaseQuantity) -
          (alreadyMatchedByGrnItem.get(gid) ?? 0);
        remainingByGrnItem.set(gid, Math.max(0, avail));
      }

      const builtAllocations: Array<{
        supplierInvoiceLineId: number;
        goodsReceiptItemId: number;
        matchedBaseQuantity: number;
      }> = [];
      for (const line of lines) {
        let needed = Number(line.invoicedBaseQuantity);
        const matchingGrns = candidateReceipts.filter(
          (r) =>
            Number(r.item.purchaseOrderRevisionItemId) ===
            Number(line.purchaseOrderRevisionItemId),
        );
        for (const grn of matchingGrns) {
          if (needed <= 0) break;
          const gid = Number(grn.item.id);
          const avail = remainingByGrnItem.get(gid) ?? 0;
          if (avail <= 0) continue;
          const take = Math.min(needed, avail);
          builtAllocations.push({
            supplierInvoiceLineId: Number(line.id),
            goodsReceiptItemId: gid,
            matchedBaseQuantity: take,
          });
          remainingByGrnItem.set(gid, avail - take);
          needed -= take;
        }
        if (needed > 0) {
          throw new TRPCError({
            code: "CONFLICT",
            message: appErrorMessage({
              what: "تعذر اتمام المطابقة الثلاثية لفاتورة المورد",
              why: `الكمية غير المفوترة المتاحة في اذون الاستلام للبند (${line.description}) اقل من كمية الفاتورة بمقدار ${needed}`,
              doThis: "اعد استلام البضاعة لامر الشراء اولا او عدل كمية المسودة او الغ المسودة اذا الغيت التوريد",
            }),
          });
        }
      }
      allocations = builtAllocations;
    }
    return runThreeWayMatchInTx(
      tx,
      {
        supplierInvoiceId: input.supplierInvoiceId,
        expectedInvoiceVersion: input.expectedInvoiceVersion,
        matchKey: input.matchKey,
        allocations,
      },
      actor,
    );
  });
}

export async function requestSupplierInvoiceApproval(
  input: RequestSupplierInvoiceApprovalInput,
  actor: Actor,
) {
  const requestKey = required(input.requestKey, "مفتاح الطلب", 120);
  const reason = required(input.reason, "سبب الطلب", 500);
  if (
    !Number.isSafeInteger(input.expectedInvoiceVersion) ||
    input.expectedInvoiceVersion <= 0
  )
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "نسخة الفاتورة المتوقعة غير صالحة",
    });
  const canonical = stableCanonical({
    supplierInvoiceId: input.supplierInvoiceId,
    expectedInvoiceVersion: input.expectedInvoiceVersion,
    kind: input.kind,
    matchRunId: input.matchRunId ?? null,
    reason,
    evidenceType: input.evidenceType ?? null,
    evidenceReference: input.evidenceReference?.trim() || null,
  });
  const payloadHash = sha256(canonical);
  const result = await withTx(async (tx) => {
    const existing = (
      await tx
        .select()
        .from(supplierInvoiceApprovalRequests)
        .where(eq(supplierInvoiceApprovalRequests.requestKey, requestKey))
        .limit(1)
    )[0];
    if (existing) {
      if (!payloadHashMatches(payloadHash, existing.payloadHash))
        throw new TRPCError({
          code: "CONFLICT",
          message: "مفتاح طلب الاعتماد مستعمل بحمولة مختلفة",
        });
      assertPurchaseBranch(existing, actor);
      return { ...existing, idempotentReplay: true as const };
    }
    const { invoice } = await lockSupplierInvoiceChainTx(
      tx,
      input.supplierInvoiceId,
    );
    assertPurchaseBranch(invoice, actor);
    if (invoice.draftState === "VOIDED")
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "تعذر طلب اعتماد فاتورة المورد",
          why: "مسودة فاتورة المورد ملغاة ولا تقبل الترحيل او الاعتماد",
          doThis: "انشئ فاتورة مورد بديلة نشطة او راجع الفواتير الفعالة للفرع",
        }),
      });
    if (Number(invoice.version) !== input.expectedInvoiceVersion)
      throw new TRPCError({
        code: "CONFLICT",
        message: "تغيّرت فاتورة المورد؛ أعد تحميلها",
      });
    let matchRunId: number | null = null;
    if (input.kind === "POST_INVOICE") {
      if (invoice.status !== "MATCHED")
        throw new TRPCError({
          code: "CONFLICT",
          message: "لا يمكن طلب الترحيل قبل مطابقة ناجحة",
        });
      const latest = (
        await tx
          .select()
          .from(supplierInvoiceMatchRuns)
          .where(
            eq(
              supplierInvoiceMatchRuns.supplierInvoiceId,
              input.supplierInvoiceId,
            ),
          )
          .orderBy(desc(supplierInvoiceMatchRuns.runNo))
          .for("update")
          .limit(1)
      )[0];
      const resolvedMatchId =
        input.matchRunId != null
          ? input.matchRunId
          : latest
            ? Number(latest.id)
            : null;
      if (resolvedMatchId == null)
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "تشغيل المطابقة مطلوب",
        });
      if (!latest || Number(latest.id) !== resolvedMatchId)
        throw new TRPCError({
          code: "CONFLICT",
          message: "يجب اعتماد أحدث تشغيل مطابقة",
        });
      if (
        latest.outcome === "HOLD" ||
        latest.invoiceHash !== invoice.payloadHash
      )
        throw new TRPCError({
          code: "CONFLICT",
          message:
            "تشغيل المطابقة غير صالح أو محجوز أو لا يطابق الفاتورة الحالية",
        });
      matchRunId = resolvedMatchId;
    } else {
      if (invoice.status !== "POSTED")
        throw new TRPCError({
          code: "CONFLICT",
          message: "العكس متاح لفاتورة مرحّلة فقط",
        });
      if (!input.evidenceReference?.trim())
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "دليل العكس مطلوب",
        });
    }
    const inserted = await tx.insert(supplierInvoiceApprovalRequests).values({
      requestKey,
      supplierInvoiceId: input.supplierInvoiceId,
      matchRunId,
      branchId: Number(invoice.branchId),
      kind: input.kind,
      baseInvoiceVersion: input.expectedInvoiceVersion,
      payloadCanonical: canonical,
      payloadHash,
      reason,
      evidenceType: input.evidenceType ?? null,
      evidenceReference: input.evidenceReference?.trim() || null,
      status: "PENDING",
      pendingGuard: `${input.kind}:${input.supplierInvoiceId}`,
      requestedBy: actor.userId,
    });
    return {
      requestId: extractInsertId(inserted),
      status: "PENDING" as const,
      idempotentReplay: false as const,
    };
  });
  const approved = result.requestId != null && await autoDecideForActiveOwner(actor, {
    kind: "purchase.supplierInvoice.reversal",
    id: result.requestId,
    reason,
  });
  return approved ? { ...result, status: "APPROVED" as const } : result;
}

/**
 * عند اعتماد عكس فاتورة مورد مرحّلة، تنشأ تلقائياً مسوّدة بديلة نشطة (DRAFT)
 * محتفظة بنفس البنود والكميات حتى لا تبقى أذونات الاستلام المخزني (GRN)
 * المرتبطة بالطلب معلقة بلا فوترة (Stranded Unbilled Receipts) في حساب GRNI.
 */
async function spawnReplacementDraftInvoiceOnReversalTx(
  tx: Tx,
  invoice: typeof supplierInvoices.$inferSelect,
  actor: Actor,
  reason: string,
  decidedAt: Date,
): Promise<number | null> {
  const lines = await tx
    .select()
    .from(supplierInvoiceLines)
    .where(eq(supplierInvoiceLines.supplierInvoiceId, Number(invoice.id)))
    .orderBy(asc(supplierInvoiceLines.lineNo));

  const newInvoiceNumber = await nextInvoiceNumber(tx, Number(invoice.branchId));
  const replacementRequestId = `rev_replace_${invoice.id}_${decidedAt.getTime()}`;
  const baseExt = (invoice.externalInvoiceNumber?.trim() || invoice.invoiceNumber).slice(0, 140);
  const initialExt = `${baseExt}-REV`;
  const initialExtNorm = normalizeSupplierExternalInvoiceNumber(initialExt);

  const [existingExt] = await tx
    .select({ id: supplierInvoices.id })
    .from(supplierInvoices)
    .where(
      and(
        eq(supplierInvoices.supplierId, Number(invoice.supplierId)),
        eq(supplierInvoices.externalNumberNorm, initialExtNorm),
      ),
    )
    .limit(1);

  const finalExt = existingExt
    ? `${initialExt}-${decidedAt.getTime().toString().slice(-6)}`
    : initialExt;
  const finalExtNorm = normalizeSupplierExternalInvoiceNumber(finalExt);

  const insertedDraft = await tx.insert(supplierInvoices).values({
    invoiceNumber: newInvoiceNumber,
    clientRequestId: replacementRequestId,
    origin: "NATIVE",
    liabilityClass: "NATIVE_AP",
    paymentGate: "OPEN",
    supplierId: Number(invoice.supplierId),
    externalInvoiceNumber: finalExt,
    externalNumberNorm: finalExtNorm,
    branchId: Number(invoice.branchId),
    status: "DRAFT",
    version: 1,
    draftState: "ACTIVE",
    invoiceDate: invoice.invoiceDate,
    dueDate: invoice.dueDate,
    currency: invoice.currency,
    agreedRate: invoice.agreedRate,
    subtotal: invoice.subtotal,
    taxAmount: invoice.taxAmount,
    discountAmount: invoice.discountAmount,
    totalAmount: invoice.totalAmount,
    usdTotal: invoice.usdTotal,
    payloadCanonical: invoice.payloadCanonical,
    payloadHash: invoice.payloadHash,
    evidenceType: invoice.evidenceType,
    evidenceReference:
      invoice.evidenceReference || `بديلة عن الفاتورة المعكوسة ${invoice.invoiceNumber}`,
    createdBy: actor.userId,
  });
  const replacementInvoiceId = extractInsertId(insertedDraft);

  if (lines.length > 0) {
    await tx.insert(supplierInvoiceLines).values(
      lines.map((l) => ({
        supplierInvoiceId: replacementInvoiceId,
        lineNo: l.lineNo,
        purchaseOrderRevisionItemId: l.purchaseOrderRevisionItemId,
        variantId: l.variantId,
        description: l.description,
        invoicedBaseQuantity: l.invoicedBaseQuantity,
        unitPriceIqd: l.unitPriceIqd,
        netAmount: l.netAmount,
        taxAmount: l.taxAmount,
        totalAmount: l.totalAmount,
        usdUnitPrice: l.usdUnitPrice,
        usdTotal: l.usdTotal,
      })),
    );
  }

  await logAuditTx(
    tx,
    { userId: actor.userId, branchId: actor.branchId ?? null },
    {
      action: "supplierInvoice.reversal.replacementDraftCreated",
      entityType: "supplierInvoice",
      entityId: replacementInvoiceId,
      branchId: Number(invoice.branchId),
      newValue: {
        reversedInvoiceId: Number(invoice.id),
        reversedInvoiceNumber: invoice.invoiceNumber,
        newDraftInvoiceNumber: newInvoiceNumber,
        reason,
      },
    },
  );

  return replacementInvoiceId;
}

export async function decideSupplierInvoiceApproval(
  input: DecideSupplierInvoiceApprovalInput,
  actor: Actor,
) {
  const decisionKey = required(input.decisionKey, "مفتاح القرار", 120);
  const reviewReason = required(input.reviewReason, "سبب القرار", 500);
  const decisionHash = sha256(
    stableCanonical({
      requestId: input.requestId,
      action: input.action,
      reviewReason,
    }),
  );
  return withTx(async (tx) => {
    const preview = (
      await tx
        .select()
        .from(supplierInvoiceApprovalRequests)
        .where(eq(supplierInvoiceApprovalRequests.id, input.requestId))
        .limit(1)
    )[0];
    if (!preview)
      throw new TRPCError({
        code: "NOT_FOUND",
        message: "طلب اعتماد فاتورة المورد غير موجود",
      });
    const { invoice } = await lockSupplierInvoiceChainTx(
      tx,
      Number(preview.supplierInvoiceId),
    );
    assertPurchaseBranch(invoice, actor);
    const request = (
      await tx
        .select()
        .from(supplierInvoiceApprovalRequests)
        .where(eq(supplierInvoiceApprovalRequests.id, input.requestId))
        .for("update")
        .limit(1)
    )[0]!;
    if (request.decisionKey != null) {
      if (
        request.decisionKey !== decisionKey ||
        request.decisionHash !== decisionHash
      )
        throw new TRPCError({
          code: "CONFLICT",
          message: "الطلب حُسم بقرار مختلف",
        });
      return {
        requestId: input.requestId,
        status: request.status,
        idempotentReplay: true as const,
      };
    }
    if (request.status !== "PENDING")
      throw new TRPCError({
        code: "CONFLICT",
        message: "طلب الاعتماد غير معلّق",
      });
    const decidedAt = new Date();
    if (input.action === "REJECT") {
      // ⭐ قرار المالك (٤/٩/٢٦): لا اعتماد ثانٍ بعد المالك — هذا الفحص سابقٌ على استدعاء
      // assertApprover أدناه (الرفضُ يعود مبكراً قبل الوصول إليه، مراجعة Codex على #998)،
      // فيلزم نفس الاستثناء هنا صراحةً وإلّا بقي المالك عاجزاً عن سحب طلبه هو نفسه.
      const rejectApprover = await resolveApprovalActor(tx, actor);
      if (!rejectApprover.isOwner && Number(request.requestedBy) === actor.userId)
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "فصل المهام: منشئ الطلب لا يرفضه أو يعتمده",
        });
      await tx
        .update(supplierInvoiceApprovalRequests)
        .set({
          status: "REJECTED",
          pendingGuard: null,
          reviewedBy: actor.userId,
          reviewedAt: decidedAt,
          reviewReason,
          decisionKey,
          decisionHash,
        })
        .where(eq(supplierInvoiceApprovalRequests.id, input.requestId));
      return {
        requestId: input.requestId,
        status: "REJECTED" as const,
        idempotentReplay: false as const,
      };
    }
    if (Number(invoice.version) !== Number(request.baseInvoiceVersion)) {
      await tx
        .update(supplierInvoiceApprovalRequests)
        .set({
          status: "STALE",
          pendingGuard: null,
          reviewedBy: actor.userId,
          reviewedAt: decidedAt,
          reviewReason,
          decisionKey,
          decisionHash,
        })
        .where(eq(supplierInvoiceApprovalRequests.id, input.requestId));
      return {
        requestId: input.requestId,
        status: "STALE" as const,
        idempotentReplay: false as const,
      };
    }
    // Posting or reversing changes the AP/GRNI interpretation of the original
    // supplier document. A closed invoice period is immutable; the caller must
    // reopen it or use a separately governed prior-period adjustment flow.
    await assertPeriodOpen(
      tx,
      new Date(`${invoice.invoiceDate}T00:00:00.000Z`),
    );
    // بالفعل لا بالإجراء: **الترحيل** ينشئ ذمّةً جديدة (لا مالٌ خرج ولا أثرٌ قائمٌ مُحي)
    // ⇒ لا بوّابة؛ و**العكس** محوُ أثرٍ مُثبَت (قيدٌ عكسيّ + إنقاصُ رصيد المورّد + الحالة
    // REVERSED التي لا كاتبَ لها سواه) ⇒ المالك حصراً. والرفضُ حرٌّ في الحالتين.
    // ⭐ قرار المالك (٤/٩/٢٦): لا اعتماد ثانٍ بعد المالك — توسيعُ قرار ٣/٩/٢٦ (voucher/approval.ts)
    // إلى هذا المسار. بلا انتظار علَم ownerOnlyApproval؛ التفصيل هناك.
    const supplierInvoiceApprovalApprover = await resolveApprovalActor(tx, actor);
    assertApprover({
      actor: await resolveApprovalActor(tx, actor),
      trigger: supplierInvoiceApprovalTrigger(request.kind, input.action),
      subject: `فاتورة المورّد ${invoice.invoiceNumber}`,
      legacy: () => {
        if (supplierInvoiceApprovalApprover.isOwner) return;
        if (
          Number(request.requestedBy) === actor.userId ||
          Number(invoice.createdBy) === actor.userId
        ) {
          throw new TRPCError({
            code: "FORBIDDEN",
            message: "فصل المهام: منشئ الفاتورة أو طلبها لا يعتمد الترحيل أو العكس",
          });
        }
      },
    });
    let accountingEntryId: number;
    let replacementDraftInvoiceId: number | null = null;
    if (request.kind === "POST_INVOICE") {
      if (invoice.status !== "MATCHED" || request.matchRunId == null)
        throw new TRPCError({
          code: "CONFLICT",
          message: "الفاتورة لم تعد جاهزة للترحيل",
        });
      const match = (
        await tx
          .select()
          .from(supplierInvoiceMatchRuns)
          .where(eq(supplierInvoiceMatchRuns.id, Number(request.matchRunId)))
          .for("update")
          .limit(1)
      )[0];
      // فُصِل الفحصان لأنّهما مختلفان: **حالةُ المطابقة** شرطُ صحّةٍ يبقى دائماً، أمّا
      // **منفّذُ المطابقة لا يعتمدها** ففصلُ مهامٍ تحكمه سياسة الاعتماد. ودمجُهما في شرطٍ
      // واحد كان يُنتج رسالةً واحدة لسببين مختلفين، فلا يعرف الموظّف أيَّهما وقع.
      if (
        !match ||
        match.outcome === "HOLD" ||
        match.invoiceHash !== invoice.payloadHash
      ) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "المطابقة محجوزة أو تغيّرت بعد إجرائها — أعد تشغيل المطابقة ثم أعد الطلب",
        });
      }
      // ⭐ قرار المالك (٤/٩/٢٦): لا اعتماد ثانٍ بعد المالك — نفسُ التوسيع أعلى الدالّة.
      const supplierInvoiceMatchApprover = await resolveApprovalActor(tx, actor);
      assertApprover({
        actor: await resolveApprovalActor(tx, actor),
        trigger: supplierInvoiceApprovalTrigger(request.kind, input.action),
        subject: `فاتورة المورّد ${invoice.invoiceNumber}`,
        legacy: () => {
          if (supplierInvoiceMatchApprover.isOwner) return;
          if (Number(match.performedBy) === actor.userId) {
            throw new TRPCError({
              code: "FORBIDDEN",
              message: "فصل المهام: منفّذ المطابقة لا يعتمدها",
            });
          }
        },
      });
      const allocationRows = await tx
        .select({ purchaseOrderId: purchaseOrderRevisions.purchaseOrderId })
        .from(supplierInvoiceMatchAllocations)
        .innerJoin(
          purchaseOrderRevisionItems,
          eq(
            purchaseOrderRevisionItems.id,
            supplierInvoiceMatchAllocations.purchaseOrderRevisionItemId,
          ),
        )
        .innerJoin(
          purchaseOrderRevisions,
          eq(purchaseOrderRevisions.id, purchaseOrderRevisionItems.revisionId),
        )
        .where(eq(supplierInvoiceMatchAllocations.matchRunId, Number(match.id)))
        .for("update");
      const poIds = Array.from(
        new Set(allocationRows.map((row) => Number(row.purchaseOrderId))),
      );
      accountingEntryId = await postSupplierInvoiceGrniTx(tx, {
        supplierInvoiceId: Number(invoice.id),
        purchaseOrderId: poIds.length === 1 ? poIds[0]! : null,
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
      if (invoice.currency === "USD")
        await adjustSupplierBalanceUsd(
          tx,
          Number(invoice.supplierId),
          money(invoice.usdTotal ?? "0"),
        );
      await tx
        .update(supplierInvoices)
        .set({
          status: "POSTED",
          holdReason: null,
          postingEntryId: accountingEntryId,
          postedBy: actor.userId,
          postedAt: decidedAt,
        })
        .where(eq(supplierInvoices.id, Number(invoice.id)));
    } else {
      if (invoice.status !== "POSTED" || invoice.postedAt == null)
        throw new TRPCError({
          code: "CONFLICT",
          message: "الفاتورة لم تعد مرحّلة",
        });
      const paymentAllocations = await tx
        .select({
          allocatedAmount: supplierPaymentAllocations.allocatedAmount,
          refundedAmount: supplierPaymentAllocations.refundedAmount,
        })
        .from(supplierPaymentAllocations)
        .where(
          eq(supplierPaymentAllocations.supplierInvoiceId, Number(invoice.id)),
        )
        .orderBy(asc(supplierPaymentAllocations.id))
        .for("update");
      const linkedReturns = await tx
        .select({
          id: purchaseReturns.id,
          totalAmount: purchaseReturns.totalAmount,
        })
        .from(purchaseReturns)
        .where(eq(purchaseReturns.supplierInvoiceId, Number(invoice.id)))
        .orderBy(asc(purchaseReturns.id))
        .for("update");
      const linkedReturnIds = linkedReturns.map((purchaseReturn) =>
        Number(purchaseReturn.id),
      );
      const linkedReversals = linkedReturnIds.length
        ? await tx
            .select({
              purchaseReturnId: purchaseReturnReversals.purchaseReturnId,
              totalAmount: purchaseReturnReversals.totalAmount,
            })
            .from(purchaseReturnReversals)
            .where(
              inArray(
                purchaseReturnReversals.purchaseReturnId,
                linkedReturnIds,
              ),
            )
            .orderBy(
              asc(purchaseReturnReversals.purchaseReturnId),
              asc(purchaseReturnReversals.id),
            )
            .for("update")
        : [];
      const reversalsByReturn = new Map<
        number,
        Array<string | number | Decimal>
      >();
      for (const reversal of linkedReversals) {
        const purchaseReturnId = Number(reversal.purchaseReturnId);
        const amounts = reversalsByReturn.get(purchaseReturnId) ?? [];
        amounts.push(reversal.totalAmount);
        reversalsByReturn.set(purchaseReturnId, amounts);
      }
      assertSupplierInvoiceReversalDependenciesClear({
        bookTotals: (await loadSupplierBookInvoiceTotals(tx, [Number(invoice.id)], { currentRead: true })).get(Number(invoice.id)),
        paymentAllocations,
        purchaseReturns: linkedReturns.map((purchaseReturn) => ({
          id: Number(purchaseReturn.id),
          totalAmount: purchaseReturn.totalAmount,
          reversalAmounts:
            reversalsByReturn.get(Number(purchaseReturn.id)) ?? [],
        })),
      });
      const match = (
        await tx
          .select()
          .from(supplierInvoiceMatchRuns)
          .where(
            eq(supplierInvoiceMatchRuns.supplierInvoiceId, Number(invoice.id)),
          )
          .orderBy(desc(supplierInvoiceMatchRuns.runNo))
          .for("update")
          .limit(1)
      )[0];
      if (!match || match.outcome === "HOLD")
        throw new TRPCError({
          code: "CONFLICT",
          message: "تشغيل المطابقة الأصلي مفقود",
        });
      accountingEntryId = await postSupplierInvoiceGrniTx(tx, {
        supplierInvoiceId: Number(invoice.id),
        purchaseOrderId: null,
        supplierId: Number(invoice.supplierId),
        branchId: Number(invoice.branchId),
        invoiceAmount: money(invoice.totalAmount),
        taxAmount: money(invoice.taxAmount),
        grniAmount: money(match.grnTotal),
        actorId: actor.userId,
        reversal: true,
      });
      await adjustSupplierBalance(
        tx,
        Number(invoice.supplierId),
        money(invoice.totalAmount).negated(),
      );
      if (invoice.currency === "USD")
        await adjustSupplierBalanceUsd(
          tx,
          Number(invoice.supplierId),
          money(invoice.usdTotal ?? "0").negated(),
        );
      const archivedReversedExtNorm =
        invoice.externalNumberNorm != null
          ? archiveInactiveExternalNumberNorm(
              invoice.externalNumberNorm,
              Number(invoice.id),
              "reversed",
            )
          : invoice.externalNumberNorm;
      await tx
        .update(supplierInvoices)
        .set({
          status: "REVERSED",
          externalNumberNorm: archivedReversedExtNorm,
          reversalEntryId: accountingEntryId,
          reversedBy: actor.userId,
          reversedAt: decidedAt,
          reversalReason: request.reason,
        })
        .where(eq(supplierInvoices.id, Number(invoice.id)));
      if (invoice.origin === "NATIVE") {
        replacementDraftInvoiceId =
          await spawnReplacementDraftInvoiceOnReversalTx(
            tx,
            invoice,
            actor,
            request.reason,
            decidedAt,
          );
      }
    }
    await tx
      .update(supplierInvoiceApprovalRequests)
      .set({
        status: "APPROVED",
        pendingGuard: null,
        reviewedBy: actor.userId,
        reviewedAt: decidedAt,
        reviewReason,
        decisionKey,
        decisionHash,
        appliedAt: decidedAt,
      })
      .where(eq(supplierInvoiceApprovalRequests.id, input.requestId));
    // إنهاء أي طلبات اعتماد شقيقة معلّقة على نفس فاتورة المورد بعد ترحيلها أو عكسها
    const siblingPending = await tx
      .select({ id: supplierInvoiceApprovalRequests.id })
      .from(supplierInvoiceApprovalRequests)
      .where(
        and(
          eq(supplierInvoiceApprovalRequests.supplierInvoiceId, Number(invoice.id)),
          eq(supplierInvoiceApprovalRequests.status, "PENDING"),
          ne(supplierInvoiceApprovalRequests.id, input.requestId),
        ),
      )
      .for("update");
    const staleReason = "انتهت صلاحية الطلب تلقائياً بعد اعتماد قرار آخر على فاتورة المورد";
    for (const sibling of siblingPending) {
      const siblingId = Number(sibling.id);
      await tx
        .update(supplierInvoiceApprovalRequests)
        .set({
          status: "STALE",
          pendingGuard: null,
          reviewedBy: actor.userId,
          reviewedAt: decidedAt,
          reviewReason: staleReason,
          decisionKey: `STALE-SIA:${invoice.id}:${siblingId}:${decisionKey.slice(0, 48)}`,
          decisionHash: sha256(
            stableCanonical({ requestId: siblingId, action: "STALE", reviewReason: staleReason }),
          ),
          appliedAt: null,
        })
        .where(eq(supplierInvoiceApprovalRequests.id, siblingId));
    }
    return {
      requestId: input.requestId,
      supplierInvoiceId: Number(invoice.id),
      accountingEntryId,
      status: "APPROVED" as const,
      idempotentReplay: false as const,
      replacementDraftInvoiceId,
    };
  });
}

export async function getSupplierInvoice(
  supplierInvoiceId: number,
  actor: Actor,
) {
  return withTx(
    async (tx) => {
      const invoiceRows = await tx
        .select({
          id: supplierInvoices.id,
          invoiceNumber: supplierInvoices.invoiceNumber,
          clientRequestId: supplierInvoices.clientRequestId,
          origin: supplierInvoices.origin,
          liabilityClass: supplierInvoices.liabilityClass,
          paymentGate: supplierInvoices.paymentGate,
          paymentGateReason: supplierInvoices.paymentGateReason,
          legacyPurchaseOrderId: supplierInvoices.legacyPurchaseOrderId,
          supplierId: supplierInvoices.supplierId,
          supplierName: suppliers.name,
          supplierPhone: suppliers.phone,
          externalInvoiceNumber: supplierInvoices.externalInvoiceNumber,
          branchId: supplierInvoices.branchId,
          status: supplierInvoices.status,
          version: supplierInvoices.version,
          draftState: supplierInvoices.draftState,
          invoiceDate: supplierInvoices.invoiceDate,
          dueDate: supplierInvoices.dueDate,
          currency: supplierInvoices.currency,
          agreedRate: supplierInvoices.agreedRate,
          subtotal: supplierInvoices.subtotal,
          taxAmount: supplierInvoices.taxAmount,
          discountAmount: supplierInvoices.discountAmount,
          totalAmount: supplierInvoices.totalAmount,
          legacySettledAmount: supplierInvoices.legacySettledAmount,
          usdTotal: supplierInvoices.usdTotal,
          payloadCanonical: supplierInvoices.payloadCanonical,
          evidenceType: supplierInvoices.evidenceType,
          evidenceReference: supplierInvoices.evidenceReference,
          holdReason: supplierInvoices.holdReason,
          postingEntryId: supplierInvoices.postingEntryId,
          reversalEntryId: supplierInvoices.reversalEntryId,
          createdBy: supplierInvoices.createdBy,
          createdByName: supplierInvoiceCreator.name,
          postedBy: supplierInvoices.postedBy,
          postedByName: supplierInvoicePoster.name,
          postedAt: supplierInvoices.postedAt,
          reversedBy: supplierInvoices.reversedBy,
          reversedAt: supplierInvoices.reversedAt,
          reversalReason: supplierInvoices.reversalReason,
          voidedBy: supplierInvoices.voidedBy,
          voidedAt: supplierInvoices.voidedAt,
          voidReason: supplierInvoices.voidReason,
          createdAt: supplierInvoices.createdAt,
          updatedAt: supplierInvoices.updatedAt,
          legacyPoNumber: supplierInvoicePo.poNumber,
          legacySettlementType: supplierInvoicePo.settlementType,
          legacyPoCreatedBy: supplierInvoicePo.createdBy,
          legacyPoCreatedByName: supplierInvoicePoCreator.name,
          legacyPoApprovedBy: supplierInvoicePo.approvedBy,
          legacyPoApprovedByName: supplierInvoicePoApprover.name,
        })
        .from(supplierInvoices)
        .leftJoin(suppliers, eq(supplierInvoices.supplierId, suppliers.id))
        .leftJoin(supplierInvoiceCreator, eq(supplierInvoices.createdBy, supplierInvoiceCreator.id))
        .leftJoin(supplierInvoicePoster, eq(supplierInvoices.postedBy, supplierInvoicePoster.id))
        .leftJoin(supplierInvoicePo, eq(supplierInvoices.legacyPurchaseOrderId, supplierInvoicePo.id))
        .leftJoin(supplierInvoicePoCreator, eq(supplierInvoicePo.createdBy, supplierInvoicePoCreator.id))
        .leftJoin(supplierInvoicePoApprover, eq(supplierInvoicePo.approvedBy, supplierInvoicePoApprover.id))
        .where(eq(supplierInvoices.id, supplierInvoiceId))
        .limit(1);

      const invoice = invoiceRows[0];
      if (!invoice)
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "فاتورة المورد غير موجودة",
        });
      assertPurchaseBranch(invoice, actor);

      let purchaseOrderId = invoice.legacyPurchaseOrderId ?? null;
      let purchaseOrderNumber = invoice.legacyPoNumber ?? null;
      let settlementType = invoice.legacySettlementType ?? null;
      let poCreatedBy = invoice.legacyPoCreatedBy != null ? Number(invoice.legacyPoCreatedBy) : null;
      let poCreatedByName = invoice.legacyPoCreatedByName ?? null;
      let poApprovedBy = invoice.legacyPoApprovedBy != null ? Number(invoice.legacyPoApprovedBy) : null;
      let poApprovedByName = invoice.legacyPoApprovedByName ?? null;

      if (!purchaseOrderNumber) {
        const lineOrder = (
          await tx
            .select({
              poId: purchaseOrders.id,
              poNumber: purchaseOrders.poNumber,
              settlementType: purchaseOrders.settlementType,
              poCreatedBy: purchaseOrders.createdBy,
              poCreatedByName: supplierInvoicePoCreator.name,
              poApprovedBy: purchaseOrders.approvedBy,
              poApprovedByName: supplierInvoicePoApprover.name,
            })
            .from(supplierInvoiceLines)
            .innerJoin(
              purchaseOrderRevisionItems,
              eq(supplierInvoiceLines.purchaseOrderRevisionItemId, purchaseOrderRevisionItems.id),
            )
            .innerJoin(
              purchaseOrderRevisions,
              eq(purchaseOrderRevisionItems.revisionId, purchaseOrderRevisions.id),
            )
            .innerJoin(
              purchaseOrders,
              eq(purchaseOrderRevisions.purchaseOrderId, purchaseOrders.id),
            )
            .leftJoin(supplierInvoicePoCreator, eq(purchaseOrders.createdBy, supplierInvoicePoCreator.id))
            .leftJoin(supplierInvoicePoApprover, eq(purchaseOrders.approvedBy, supplierInvoicePoApprover.id))
            .where(eq(supplierInvoiceLines.supplierInvoiceId, supplierInvoiceId))
            .limit(1)
        )[0];

        if (lineOrder) {
          purchaseOrderId = Number(lineOrder.poId);
          purchaseOrderNumber = lineOrder.poNumber;
          settlementType = lineOrder.settlementType;
          poCreatedBy = lineOrder.poCreatedBy != null ? Number(lineOrder.poCreatedBy) : null;
          poCreatedByName = lineOrder.poCreatedByName ?? null;
          poApprovedBy = lineOrder.poApprovedBy != null ? Number(lineOrder.poApprovedBy) : null;
          poApprovedByName = lineOrder.poApprovedByName ?? null;
        }
      }

      const lines = await tx
        .select()
        .from(supplierInvoiceLines)
        .where(eq(supplierInvoiceLines.supplierInvoiceId, supplierInvoiceId))
        .orderBy(asc(supplierInvoiceLines.lineNo));
      const matches = await tx
        .select()
        .from(supplierInvoiceMatchRuns)
        .where(
          eq(supplierInvoiceMatchRuns.supplierInvoiceId, supplierInvoiceId),
        )
        .orderBy(desc(supplierInvoiceMatchRuns.runNo));
      const approvals = await tx
        .select({
          id: supplierInvoiceApprovalRequests.id,
          supplierInvoiceId: supplierInvoiceApprovalRequests.supplierInvoiceId,
          branchId: supplierInvoiceApprovalRequests.branchId,
          kind: supplierInvoiceApprovalRequests.kind,
          status: supplierInvoiceApprovalRequests.status,
          reason: supplierInvoiceApprovalRequests.reason,
          evidenceType: supplierInvoiceApprovalRequests.evidenceType,
          evidenceReference: supplierInvoiceApprovalRequests.evidenceReference,
          requestedBy: supplierInvoiceApprovalRequests.requestedBy,
          requestedByName: supplierInvoiceCreator.name,
          requestedAt: supplierInvoiceApprovalRequests.requestedAt,
          reviewedBy: supplierInvoiceApprovalRequests.reviewedBy,
          reviewedByName: supplierInvoicePoster.name,
          reviewedAt: supplierInvoiceApprovalRequests.reviewedAt,
          reviewReason: supplierInvoiceApprovalRequests.reviewReason,
        })
        .from(supplierInvoiceApprovalRequests)
        .leftJoin(supplierInvoiceCreator, eq(supplierInvoiceApprovalRequests.requestedBy, supplierInvoiceCreator.id))
        .leftJoin(supplierInvoicePoster, eq(supplierInvoiceApprovalRequests.reviewedBy, supplierInvoicePoster.id))
        .where(
          eq(
            supplierInvoiceApprovalRequests.supplierInvoiceId,
            supplierInvoiceId,
          ),
        )
        .orderBy(desc(supplierInvoiceApprovalRequests.requestedAt));

      const isAutoPostedPo = Boolean(invoice.evidenceReference?.startsWith("AUTO-PO-APPROVAL:"));
      const recoverLegacyAutoCreator =
        isAutoPostedPo &&
        invoice.createdBy != null &&
        invoice.postedBy != null &&
        Number(invoice.createdBy) === Number(invoice.postedBy) &&
        poCreatedBy != null &&
        poCreatedBy !== Number(invoice.createdBy);

      const draftRevisions = await tx
        .select()
        .from(supplierInvoiceDraftRevisions)
        .where(eq(supplierInvoiceDraftRevisions.supplierInvoiceId, supplierInvoiceId))
        .orderBy(desc(supplierInvoiceDraftRevisions.revisionNo));

      const { payloadCanonical: rawPayloadCanonical, ...invoicePublic } = invoice;
      const docHeaderAmounts = extractSupplierInvoiceDocumentHeaderAmounts({
        currency: invoice.currency,
        taxAmount: invoice.taxAmount,
        discountAmount: invoice.discountAmount,
        agreedRate: invoice.agreedRate,
        payloadCanonical: rawPayloadCanonical,
      });

      return {
        invoice: {
          ...invoicePublic,
          documentTaxAmount: docHeaderAmounts.documentTaxAmount,
          documentDiscountAmount: docHeaderAmounts.documentDiscountAmount,
          createdBy: recoverLegacyAutoCreator ? poCreatedBy : invoice.createdBy,
          createdByName: recoverLegacyAutoCreator
            ? (poCreatedByName ?? invoice.createdByName)
            : invoice.createdByName,
          approvedBy: poApprovedBy ?? (isAutoPostedPo && invoice.postedBy != null ? Number(invoice.postedBy) : null),
          approvedByName:
            poApprovedByName ??
            (isAutoPostedPo ? (invoice.postedByName ?? null) : null),
          isAutoPostedFromPo: isAutoPostedPo,
          purchaseOrderId,
          purchaseOrderNumber,
          settlementType,
          supplierName: invoice.supplierName ?? "مورد غير معروف",
        },
        lines,
        matches,
        approvals,
        draftRevisions,
      };
    },
    { gate: "NONE" },
  );
}

export async function checkSupplierExternalInvoiceDuplicate(
  input: {
    branchId: number;
    supplierId: number;
    externalInvoiceNumber: string;
    excludeSupplierInvoiceId?: number | null;
  },
  actor: Actor,
) {
  if (actor.role !== "admin" && !actor.isOwner && actor.branchId !== input.branchId) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: appErrorMessage({
        what: "تعذر فحص رقم فاتورة المورد",
        why: "الفرع المطلوب خارج نطاق فرعك المسند",
        doThis: "افتح شاشة فواتير الموردين ضمن فرعك المسند",
      }),
    });
  }
  const normalized = normalizeSupplierExternalInvoiceNumber(
    input.externalInvoiceNumber,
  );
  if (!normalized) {
    return {
      normalized: "",
      duplicate: false,
      conflictingInvoice: null,
    };
  }
  return withTx(
    async (tx) => {
      const peerRows = await tx
        .select({
          id: supplierInvoices.id,
          supplierId: supplierInvoices.supplierId,
          invoiceNumber: supplierInvoices.invoiceNumber,
          externalInvoiceNumber: supplierInvoices.externalInvoiceNumber,
          externalNumberNorm: supplierInvoices.externalNumberNorm,
          status: supplierInvoices.status,
          draftState: supplierInvoices.draftState,
          invoiceDate: supplierInvoices.invoiceDate,
        })
        .from(supplierInvoices)
        .where(eq(supplierInvoices.supplierId, input.supplierId))
        .orderBy(desc(supplierInvoices.id));

      const conflict = findConflictingSupplierExternalInvoice(peerRows, {
        supplierId: input.supplierId,
        externalInvoiceNumber: input.externalInvoiceNumber,
        excludeSupplierInvoiceId: input.excludeSupplierInvoiceId,
      });
      return {
        normalized,
        duplicate: conflict != null,
        conflictingInvoice: conflict
          ? {
              id: Number(conflict.id),
              invoiceNumber: conflict.invoiceNumber,
              externalInvoiceNumber: conflict.externalInvoiceNumber,
              status: conflict.status,
              invoiceDate: conflict.invoiceDate,
            }
          : null,
      };
    },
    { gate: "NONE" },
  );
}

export async function listSupplierInvoices(
  input: {
    branchId: number;
    supplierId?: number;
    status?: "DRAFT" | "ON_HOLD" | "MATCHED" | "POSTED" | "REVERSED";
    settlementType?: "CASH" | "CREDIT";
    q?: string;
    limit?: number;
  },
  actor: Actor,
) {
  if (actor.role !== "admin" && actor.branchId !== input.branchId)
    throw new TRPCError({ code: "FORBIDDEN", message: "لا يمكنك عرض فرع آخر" });
  const limit = Math.min(Math.max(input.limit ?? 100, 1), 200);
  return withTx(
    async (tx) => {
      const qNorm = input.q?.trim();
      const qPat = qNorm ? `%${escLike(qNorm)}%` : "";
      const qSearchNorm = qNorm ? `%${escLike(normalizeSearchText(qNorm))}%` : "";
      const searchCond = qNorm
        ? or(
            sql`${supplierInvoices.invoiceNumber} LIKE ${qPat} ESCAPE '!'`,
            sql`${supplierInvoices.externalInvoiceNumber} LIKE ${qPat} ESCAPE '!'`,
            sql`${suppliers.name} LIKE ${qPat} ESCAPE '!'`,
            sql`${suppliers.searchNorm} LIKE ${qSearchNorm} ESCAPE '!'`,
            sql`${supplierInvoicePo.poNumber} LIKE ${qPat} ESCAPE '!'`,
          )
        : undefined;

      const rows = await tx
        .select({
          id: supplierInvoices.id,
          invoiceNumber: supplierInvoices.invoiceNumber,
          clientRequestId: supplierInvoices.clientRequestId,
          origin: supplierInvoices.origin,
          liabilityClass: supplierInvoices.liabilityClass,
          paymentGate: supplierInvoices.paymentGate,
          paymentGateReason: supplierInvoices.paymentGateReason,
          legacyPurchaseOrderId: supplierInvoices.legacyPurchaseOrderId,
          supplierId: supplierInvoices.supplierId,
          supplierName: suppliers.name,
          supplierPhone: suppliers.phone,
          externalInvoiceNumber: supplierInvoices.externalInvoiceNumber,
          branchId: supplierInvoices.branchId,
          status: supplierInvoices.status,
          version: supplierInvoices.version,
          draftState: supplierInvoices.draftState,
          invoiceDate: supplierInvoices.invoiceDate,
          dueDate: supplierInvoices.dueDate,
          currency: supplierInvoices.currency,
          agreedRate: supplierInvoices.agreedRate,
          subtotal: supplierInvoices.subtotal,
          taxAmount: supplierInvoices.taxAmount,
          discountAmount: supplierInvoices.discountAmount,
          totalAmount: supplierInvoices.totalAmount,
          legacySettledAmount: supplierInvoices.legacySettledAmount,
          usdTotal: supplierInvoices.usdTotal,
          evidenceType: supplierInvoices.evidenceType,
          evidenceReference: supplierInvoices.evidenceReference,
          holdReason: supplierInvoices.holdReason,
          postingEntryId: supplierInvoices.postingEntryId,
          reversalEntryId: supplierInvoices.reversalEntryId,
          createdBy: supplierInvoices.createdBy,
          createdByName: supplierInvoiceCreator.name,
          postedBy: supplierInvoices.postedBy,
          postedByName: supplierInvoicePoster.name,
          postedAt: supplierInvoices.postedAt,
          reversedBy: supplierInvoices.reversedBy,
          reversedAt: supplierInvoices.reversedAt,
          reversalReason: supplierInvoices.reversalReason,
          voidedBy: supplierInvoices.voidedBy,
          voidedAt: supplierInvoices.voidedAt,
          voidReason: supplierInvoices.voidReason,
          createdAt: supplierInvoices.createdAt,
          updatedAt: supplierInvoices.updatedAt,
          legacyPoNumber: supplierInvoicePo.poNumber,
          legacySettlementType: supplierInvoicePo.settlementType,
          legacyPoCreatedBy: supplierInvoicePo.createdBy,
          legacyPoCreatedByName: supplierInvoicePoCreator.name,
          legacyPoApprovedBy: supplierInvoicePo.approvedBy,
          legacyPoApprovedByName: supplierInvoicePoApprover.name,
        })
        .from(supplierInvoices)
        .leftJoin(suppliers, eq(supplierInvoices.supplierId, suppliers.id))
        .leftJoin(supplierInvoiceCreator, eq(supplierInvoices.createdBy, supplierInvoiceCreator.id))
        .leftJoin(supplierInvoicePoster, eq(supplierInvoices.postedBy, supplierInvoicePoster.id))
        .leftJoin(supplierInvoicePo, eq(supplierInvoices.legacyPurchaseOrderId, supplierInvoicePo.id))
        .leftJoin(supplierInvoicePoCreator, eq(supplierInvoicePo.createdBy, supplierInvoicePoCreator.id))
        .leftJoin(supplierInvoicePoApprover, eq(supplierInvoicePo.approvedBy, supplierInvoicePoApprover.id))
        .where(
          and(
            eq(supplierInvoices.branchId, input.branchId),
            input.supplierId == null
              ? undefined
              : eq(supplierInvoices.supplierId, input.supplierId),
            input.status == null
              ? undefined
              : eq(supplierInvoices.status, input.status),
            searchCond,
          ),
        )
        .orderBy(desc(supplierInvoices.invoiceDate), desc(supplierInvoices.id))
        .limit(limit);

      const missingPoInvoiceIds = rows
        .filter((r) => !r.legacyPoNumber)
        .map((r) => Number(r.id));

      const poResolutionMap = new Map<
        number,
        {
          poId: number;
          poNumber: string;
          settlementType: "CASH" | "CREDIT";
          poCreatedBy: number | null;
          poCreatedByName: string | null;
          poApprovedBy: number | null;
          poApprovedByName: string | null;
        }
      >();

      if (missingPoInvoiceIds.length > 0) {
        const lineOrders = await tx
          .select({
            supplierInvoiceId: supplierInvoiceLines.supplierInvoiceId,
            poId: purchaseOrders.id,
            poNumber: purchaseOrders.poNumber,
            settlementType: purchaseOrders.settlementType,
            poCreatedBy: purchaseOrders.createdBy,
            poCreatedByName: supplierInvoicePoCreator.name,
            poApprovedBy: purchaseOrders.approvedBy,
            poApprovedByName: supplierInvoicePoApprover.name,
          })
          .from(supplierInvoiceLines)
          .innerJoin(
            purchaseOrderRevisionItems,
            eq(supplierInvoiceLines.purchaseOrderRevisionItemId, purchaseOrderRevisionItems.id),
          )
          .innerJoin(
            purchaseOrderRevisions,
            eq(purchaseOrderRevisionItems.revisionId, purchaseOrderRevisions.id),
          )
          .innerJoin(
            purchaseOrders,
            eq(purchaseOrderRevisions.purchaseOrderId, purchaseOrders.id),
          )
          .leftJoin(supplierInvoicePoCreator, eq(purchaseOrders.createdBy, supplierInvoicePoCreator.id))
          .leftJoin(supplierInvoicePoApprover, eq(purchaseOrders.approvedBy, supplierInvoicePoApprover.id))
          .where(inArray(supplierInvoiceLines.supplierInvoiceId, missingPoInvoiceIds));

        for (const lo of lineOrders) {
          if (!poResolutionMap.has(Number(lo.supplierInvoiceId))) {
            poResolutionMap.set(Number(lo.supplierInvoiceId), {
              poId: Number(lo.poId),
              poNumber: lo.poNumber,
              settlementType: lo.settlementType,
              poCreatedBy: lo.poCreatedBy != null ? Number(lo.poCreatedBy) : null,
              poCreatedByName: lo.poCreatedByName ?? null,
              poApprovedBy: lo.poApprovedBy != null ? Number(lo.poApprovedBy) : null,
              poApprovedByName: lo.poApprovedByName ?? null,
            });
          }
        }
      }

      return rows
        .map((row) => {
          const resolved = poResolutionMap.get(Number(row.id));
          const purchaseOrderId = row.legacyPurchaseOrderId ?? resolved?.poId ?? null;
          const purchaseOrderNumber = row.legacyPoNumber ?? resolved?.poNumber ?? null;
          const settlementType = row.legacySettlementType ?? resolved?.settlementType ?? null;
          const poCreatedBy =
            row.legacyPoCreatedBy != null
              ? Number(row.legacyPoCreatedBy)
              : (resolved?.poCreatedBy ?? null);
          const poCreatedByName = row.legacyPoCreatedByName ?? resolved?.poCreatedByName ?? null;
          const poApprovedBy =
            row.legacyPoApprovedBy != null
              ? Number(row.legacyPoApprovedBy)
              : (resolved?.poApprovedBy ?? null);
          const poApprovedByName = row.legacyPoApprovedByName ?? resolved?.poApprovedByName ?? null;
          const isAutoPostedPo = Boolean(row.evidenceReference?.startsWith("AUTO-PO-APPROVAL:"));
          const recoverLegacyAutoCreator =
            isAutoPostedPo &&
            row.createdBy != null &&
            row.postedBy != null &&
            Number(row.createdBy) === Number(row.postedBy) &&
            poCreatedBy != null &&
            poCreatedBy !== Number(row.createdBy);
          return {
            ...row,
            createdBy: recoverLegacyAutoCreator ? poCreatedBy : row.createdBy,
            createdByName: recoverLegacyAutoCreator
              ? (poCreatedByName ?? row.createdByName)
              : row.createdByName,
            approvedBy: poApprovedBy ?? (isAutoPostedPo && row.postedBy != null ? Number(row.postedBy) : null),
            approvedByName:
              poApprovedByName ??
              (isAutoPostedPo ? (row.postedByName ?? null) : null),
            isAutoPostedFromPo: isAutoPostedPo,
            purchaseOrderId,
            purchaseOrderNumber,
            settlementType,
            supplierName: row.supplierName ?? "مورد غير معروف",
          };
        })
        .filter((row) => {
          if (input.settlementType && row.settlementType !== input.settlementType) {
            return false;
          }
          return true;
        });
    },
    { gate: "NONE" },
  );
}

export async function listPendingSupplierInvoiceApprovals(
  branchId: number,
  actor: Actor,
) {
  if (actor.role !== "admin" && actor.branchId !== branchId)
    throw new TRPCError({ code: "FORBIDDEN", message: "لا يمكنك عرض فرع آخر" });
  // ⭐ لا فلترةَ بـ`requestedBy` هنا (خلافاً لنسخةٍ سابقة كانت تستعمل `ne(...)`) — راجع
  // التعليق الموازي على `listPendingGoodsReceiptReversals` في goodsReceipts.ts.
  return withTx(
    async (tx) => {
      const { getTableColumns } = await import("drizzle-orm");
      return tx
        .select({
          ...getTableColumns(supplierInvoiceApprovalRequests),
          requestedByName: supplierInvoiceReqUser.name,
        })
        .from(supplierInvoiceApprovalRequests)
        .leftJoin(
          supplierInvoiceReqUser,
          eq(supplierInvoiceApprovalRequests.requestedBy, supplierInvoiceReqUser.id),
        )
        .where(
          and(
            eq(supplierInvoiceApprovalRequests.branchId, branchId),
            eq(supplierInvoiceApprovalRequests.status, "PENDING"),
          ),
        )
        .orderBy(asc(supplierInvoiceApprovalRequests.requestedAt));
    },
    { gate: "NONE" },
  );
}

/** سحب ذاتي من المنشئ لطلب اعتماد فاتورة مورد معلّق قبل الاعتماد (بلا أثر دفتري). */
export async function withdrawSupplierInvoiceApproval(
  input: { requestId: number; reason?: string | null },
  actor: Actor,
) {
  const withdrawReason = (
    input.reason?.trim() || "سحب طلب اعتماد فاتورة المورد من المنشئ قبل الاعتماد"
  ).slice(0, 500);
  return withTx(async (tx) => {
    const request = (
      await tx
        .select()
        .from(supplierInvoiceApprovalRequests)
        .where(eq(supplierInvoiceApprovalRequests.id, input.requestId))
        .for("update")
        .limit(1)
    )[0];
    if (!request) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "تعذّر سحب طلب اعتماد فاتورة المورد",
          why: `طلب الاعتماد رقم ${input.requestId} غير موجود`,
          doThis: "حدّث قائمة طلبات اعتماد فواتير الموردين المعلّقة",
        }),
      });
    }
    assertPurchaseBranch(request, actor);
    if (request.status !== "PENDING") {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "تعذّر سحب طلب اعتماد فاتورة المورد",
          why: "الطلب لم يعد معلّقاً وقد حُسم مسبقاً",
          doThis: "حدّث القائمة لعرض الحالة النهائية للطلب",
        }),
      });
    }
    if (Number(request.requestedBy) !== actor.userId) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: appErrorMessage({
          what: "تعذّر سحب طلب اعتماد فاتورة المورد",
          why: "سحب الطلب متاح لمنشئ الطلب نفسه فقط قبل الاعتماد",
          doThis: "استخدم زر الرفض بصلاحية مراجع مستقل أو اطلب من منشئ الطلب سحبه",
        }),
      });
    }
    const now = new Date();
    const withdrawKey = `WITHDRAW-SIA:${input.requestId}:${randomUUID().slice(0, 16)}`;
    const withdrawHash = sha256(
      stableCanonical({
        requestId: input.requestId,
        action: "WITHDRAW",
        reviewReason: withdrawReason,
      }),
    );

    await tx
      .update(supplierInvoiceApprovalRequests)
      .set({
        status: "REJECTED",
        pendingGuard: null,
        reviewedBy: actor.userId,
        reviewedAt: now,
        reviewReason: withdrawReason,
        decisionKey: withdrawKey,
        decisionHash: withdrawHash,
        appliedAt: null,
      })
      .where(eq(supplierInvoiceApprovalRequests.id, input.requestId));

    await logAuditTx(
      tx,
      { userId: actor.userId, branchId: Number(request.branchId) },
      {
        action: "supplierInvoice.approvalRequest.withdraw",
        entityType: "supplierInvoiceApprovalRequest",
        entityId: input.requestId,
        branchId: Number(request.branchId),
        oldValue: { status: "PENDING", supplierInvoiceId: Number(request.supplierInvoiceId) },
        newValue: { status: "REJECTED", withdrawnByMaker: true, reason: withdrawReason },
      },
    );

    return {
      requestId: input.requestId,
      supplierInvoiceId: Number(request.supplierInvoiceId),
      status: "REJECTED" as const,
      withdrawn: true as const,
    };
  });
}
