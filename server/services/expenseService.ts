import { lockEconomicInventoryScope, readEconomicVariant } from "./inventory/economicOwnership";
import { TRPCError } from "@trpc/server";
import { assertOperationAuthorityTx } from "./authorization/operationAuthority";
import {
  loadCurrentOperationalAuthorityTx,
  type CurrentOperationalAuthority,
} from "./authorization/currentOperationalAuthority";
import { isExpenseWithinCap } from "@shared/atomicPermissions";
import { appErrorMessage } from "@shared/errors";
import {
  canIssueDigitalGiftOrExpense,
  moduleAccessAllowed,
  type PermissionMap,
} from "@shared/permissions";
import {
  issueOrReserveDigitalNonSaleTx,
  resolveDigitalNonSaleLinesTx,
  reverseDigitalNonSaleTx,
  type DigitalNonSaleLineInput,
} from "./digitalCards/nonSaleIssuanceService";
import { and, asc, desc, eq, gte, inArray, lte, ne, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/mysql-core";
import { paginateKeyset } from "../lib/paginateKeyset";
import {
  accountingEntries,
  accrualCorrectionRequests,
  accrualObligationEvents,
  accrualObligations,
  assetMaintenance,
  auditLogs,
  branches,
  expenseCategories,
  expenseStockItems,
  expenses,
  fixedAssets,
  idempotencyKeys,
  productVariants,
  products,
  purchaseOrders,
  receipts,
  shifts,
  users,
} from "../../drizzle/schema";
import type {
  FinancialCellProvenancePayload,
  ProvenanceDocumentRef,
  ProvenancePartyKind,
  ProvenanceSubItem,
} from "@shared/financialProvenance";
import { computeProvenanceReconciliation } from "@shared/financialProvenance";
import { localDayStart } from "./dateRange";
import { logAuditTx } from "./auditService";
import { getDb, type Tx } from "../db";
import { escLike } from "../lib/sqlLike";
import { applyMovement, applyValuedInboundMovement, convertToBaseQuantity } from "./inventoryService";
import { isQuantity } from "@shared/quantity";
import { lockInventoryVariants } from "./inventory/stockLock";
import {
  checkIdempotency,
  idempotencyHash,
  recordIdempotencyKey,
} from "./idempotency";
import { postEntry } from "./ledgerService";
import { assertPeriodOpen, getActiveLock } from "./periodLockService";
import { money, round2, toDateStr, toDbMoney } from "./money";
import { assertCashOutAvailable, computeDrawerCashBalance, lockCashSourceForUpdate } from "./cash/cashAvailability";
import { withTx, type Actor } from "./tx";
import { assertApprover, resolveApprovalActor } from "./approval/ownerGate";
import { autoDecideForActiveOwner } from "./approval/ownerAutoDecision";
import { resolveExpenseCategory } from "./expenseCategoryService";
import { canViewDrawerCash } from "@shared/workOrderControlAuthority";
import { extractInsertId } from "../lib/insertId";
import { parseSystemPaymentRequest } from "./voucher/create";
import { computeSignature } from "./voucher/helpers";
import {
  expensePaymentResubmitKey,
  parseExpensePaymentResubmitDescription,
  parseExpensePaymentResubmitKey,
} from "./voucher/resubmitLineage";
import {
  createPostingIntent,
  signedPostingLines,
  type AccountRole,
  type PostingIntent,
  type PostingSourceComponents,
} from "./accounting/postingEngine";
import { paymentAssetRole } from "./sale/paymentPosting";
import {
  expenseAccrualReversal,
  expenseAccrualSettlement,
  type AccruableExpenseRole,
} from "./accounting/accrualPosting";

export type ExpensePaymentMethod =
  | "CASH"
  | "CARD"
  | "CHECK"
  | "TRANSFER"
  | "WALLET";
export type ExpenseCategory =
  | "RENT"
  | "UTILITIES"
  | "SUPPLIES"
  | "SALARY"
  | "TRANSPORT"
  | "MAINTENANCE"
  | "MARKETING"
  | "OTHER";

export function expenseRole(category: ExpenseCategory): AccountRole {
  switch (category) {
    case "RENT":
      return "RENT";
    case "UTILITIES":
      return "UTILITIES";
    case "SALARY":
      return "SALARIES";
    case "OTHER":
      return "OTHER_EXPENSE";
    default:
      return "OPERATING_EXPENSE";
  }
}

export function cashExpensePostingSourceComponents(
  category: ExpenseCategory,
  paymentMethod: ExpensePaymentMethod,
  amount: ReturnType<typeof money>,
  reverse = false,
  cashBucket: "DRAWER" | "TREASURY" | null = null,
): PostingSourceComponents {
  // A compensating PAYMENT_IN reverses the exact asset credited by the original
  // outgoing instrument. In particular, an issued cheque is CARD_BANK (not a
  // newly received CHECKS_RECEIVABLE), and WALLET remains PAYMENT_WALLET.
  const assetRole = paymentAssetRole(paymentMethod, cashBucket, "OUT");
  const expenseAccount = expenseRole(category);
  const sourceAmount = round2(amount.abs());
  return reverse
    ? {
        roleDebits: { [assetRole]: sourceAmount },
        roleCredits: { [expenseAccount]: sourceAmount },
      }
    : {
        roleDebits: { [expenseAccount]: sourceAmount },
        roleCredits: { [assetRole]: sourceAmount },
      };
}

export function cashExpensePostingIntent(
  category: ExpenseCategory,
  paymentMethod: ExpensePaymentMethod,
  amount: ReturnType<typeof money>,
  reverse = false,
  cashBucket: "DRAWER" | "TREASURY" | null = null,
): PostingIntent {
  const assetRole = paymentAssetRole(paymentMethod, cashBucket, "OUT");
  const entryType = reverse ? "PAYMENT_IN" : "PAYMENT_OUT";
  const sourceComponents = cashExpensePostingSourceComponents(
    category,
    paymentMethod,
    amount,
    reverse,
    cashBucket,
  );
  return createPostingIntent(
    reverse ? "PAYMENT_IN_OTHER" : "PAYMENT_OUT_EXPENSE",
    entryType,
    signedPostingLines(
      expenseRole(category),
      assetRole,
      reverse ? amount.neg() : amount,
    ),
    sourceComponents,
  );
}

export type RecurringFrequency =
  | "DAILY"
  | "WEEKLY"
  | "MONTHLY"
  | "QUARTERLY"
  | "YEARLY";

/** production-slice + 0454: مصدر الصرف. CASH=نقدي؛ STOCK=صرف من المخزون بالكلفة؛ DIGITAL=نثرية بطاقات واشتراكات رقمية بالكلفة بلا حركة نقدية. */
export type ExpenseSource = "CASH" | "STOCK" | "DIGITAL" | "ACCRUAL";
export type ExpenseStockReason = "INTERNAL_USE" | "WASTAGE";
export type ExpenseCashSource = "OWN_DRAWER" | "TREASURY";
export type ExpenseExecutionSource = ExpenseCashSource | "NON_CASH";
export type ExpenseFundingKind =
  | "DRAWER"
  | "TREASURY"
  | "NON_CASH"
  | "STOCK"
  | "DIGITAL"
  | "ACCRUED_UNPAID"
  | "ACCRUED_PAID"
  | "UNKNOWN";

/**
 * حدّ النثرية النقدية الذي قرّره المالك. المبلغ الأصغر فقط يستطيع أن يخرج فوراً
 * من درج مُنشئ المصروف؛ الحد نفسه وما فوقه طلب اعتماد خزينة بلا أثر مالي حتى الاعتماد.
 */
export const PETTY_CASH_LIMIT_IQD = money("500000");

/** صنف مُستهلَك من المخزون (مصدر STOCK): إمّا وحدة+كمية أو كمية أساس مباشرة. */
export interface ExpenseStockItemInput {
  variantId: number;
  productUnitId?: number | null;
  quantity?: string;
  baseQuantity?: number;
}

export interface CreateExpenseInput {
  branchId: number;
  shiftId?: number | null;
  expenseDate?: string; // YYYY-MM-DD — default today
  /**
   * الدلو المحاسبيّ (يقود `expenseRole` وملفّ الترحيل واستعلامات الإقفال). حين تُمرَّر
   * `expenseCategoryId` يُشتقّ منها الدلو ويُتجاهَل ما أرسله العميل هنا — الفئة هي الحاكمة
   * فيستحيل انحراف التصنيف عن الحساب.
   */
  category: ExpenseCategory;
  /** الفئة المُدارة (هجرة 0203). غيابها يُبقي المسار القديم عاملاً بحرفه. */
  expenseCategoryId?: number | null;
  amount: string;
  paymentMethod: ExpensePaymentMethod;
  /** اختيار إداري صريح لمصدر النقد. غيابه يحافظ على السلوك التاريخي الآمن. */
  cashSource?: ExpenseCashSource | null;
  description?: string | null;
  referenceNumber?: string | null;
  // v3-add-screens: حقول وصفيّة جديدة — لا تؤثّر في الدفتر/الصندوق.
  payee?: string | null;
  costCenter?: string | null;
  isRecurring?: boolean | null;
  recurringFrequency?: RecurringFrequency | null;
  // production-slice: مصدر الصرف + (مع STOCK) نوعه وأصنافه + (مع DIGITAL) بنود البطاقات والاشتراكات.
  source?: ExpenseSource | null; // default CASH
  stockReason?: ExpenseStockReason | null; // STOCK/DIGITAL only
  items?: ExpenseStockItemInput[]; // STOCK only
  digitalItems?: DigitalNonSaleLineInput[]; // DIGITAL only
  /** idempotency: نقرة مزدوجة/إعادة شبكة بنفس المفتاح ⇒ مصروف واحد (لا صرف نقدي مزدوج). */
  clientRequestId?: string | null;
}

function requiresExpenseApproval(
  input: CreateExpenseInput,
  amount: ReturnType<typeof money>,
  authority?: CurrentOperationalAuthority,
): boolean {
  const explicitExpenseCap = authority?.explicitCaps?.maxExpenseVoucherAmountIqd;
  const exceedsExpenseCap =
    authority != null &&
    !authority.isOwner &&
    explicitExpenseCap !== undefined &&
    !isExpenseWithinCap(toDbMoney(amount), {
      maxExpenseVoucherAmountIqd: explicitExpenseCap,
    });
  return (
    input.paymentMethod !== "CASH" ||
    amount.gte(PETTY_CASH_LIMIT_IQD) ||
    input.cashSource === "TREASURY" ||
    exceedsExpenseCap
  );
}

const YMD_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export function assertValidExpenseDate(expenseDate?: string | null): string {
  if (!expenseDate || !expenseDate.trim()) {
    return toDateStr();
  }
  const normalized = expenseDate.trim();
  if (!YMD_DATE_RE.test(normalized)) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "تعذّر تسجيل المصروف",
        why: "صيغة تاريخ المصروف غير صالحة، الصيغة المطلوبة YYYY-MM-DD",
        doThis: "أعد إدخال تاريخ المصروف بصيغة YYYY-MM-DD (مثلاً 2026-10-12)",
      }),
    });
  }
  const parsed = Date.parse(normalized);
  if (Number.isNaN(parsed) || new Date(parsed).toISOString().slice(0, 10) !== normalized) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "تعذّر تسجيل المصروف",
        why: "تاريخ المصروف غير صالح تقويمياً",
        doThis: "تأكد من صحة اليوم والشهر والسنة في التاريخ المدخل",
      }),
    });
  }
  return normalized;
}

function assertExpenseFundingInput(input: CreateExpenseInput) {
  if (input.expenseDate) {
    assertValidExpenseDate(input.expenseDate);
  }
  if (input.source === "ACCRUAL") {
    throw new TRPCError({ code: "FORBIDDEN", message: "مصدر ACCRUAL محجوز لمنتجي الاستحقاق النظاميين" });
  }
  if (
    input.cashSource &&
    ((input.source ?? "CASH") === "STOCK" ||
      (input.source ?? "CASH") === "DIGITAL" ||
      input.paymentMethod !== "CASH")
  ) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "مصدر النقد يُحدَّد للمصروف المالي النقدي فقط",
    });
  }
}

/** حمولة قانونية تربط مفتاح إعادة المحاولة بالعملية المالية نفسها وبمنشئها. */
function expenseCreatePayloadHash(input: CreateExpenseInput, actor: Actor) {
  const source = input.source ?? "CASH";
  const shared = {
    actorUserId: actor.userId,
    branchId: input.branchId,
    // غياب التاريخ جزءٌ ثابت من نية الطلب؛ الإعادة بعد منتصف الليل تعيد المستند الأول
    // ولا تتحول إلى حمولة مختلفة بسبب الساعة. تاريخ التنفيذ الفعلي يُحسم مرة واحدة أدناه.
    expenseDate: input.expenseDate?.trim() || null,
    category: input.category,
    // يُضاف للبصمة **فقط حين يُرسَل** — الحمولات القديمة (بلا فئة مُدارة) تُنتج نفس البصمة
    // السابقة بالحرف، فلا يتحوّل مفتاح idempotency قائم إلى طلبٍ جديد لحظة النشر.
    ...(input.expenseCategoryId != null
      ? { expenseCategoryId: input.expenseCategoryId }
      : {}),
    paymentMethod: input.paymentMethod,
    source,
    description: input.description?.trim() || null,
    referenceNumber: input.referenceNumber?.trim() || null,
    payee: input.payee?.trim() || null,
    costCenter: input.costCenter?.trim() || null,
  };
  if (source === "STOCK") {
    const items = (input.items ?? [])
      .map((item) => {
        const usesUnit = item.productUnitId != null && item.quantity != null;
        const quantity = usesUnit ? money(item.quantity) : null;
        if (quantity && quantity.decimalPlaces() > 4) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "كمية صرف المخزون تقبل أربعة منازل عشرية كحد أقصى",
          });
        }
        return {
          variantId: item.variantId,
          productUnitId: item.productUnitId ?? null,
          quantity: quantity?.toFixed(4) ?? null,
          baseQuantity: usesUnit ? null : (item.baseQuantity ?? null),
        };
      })
      .sort(
        (a, b) =>
          a.variantId - b.variantId ||
          Number(a.productUnitId ?? 0) - Number(b.productUnitId ?? 0) ||
          String(a.quantity ?? "").localeCompare(String(b.quantity ?? "")) ||
          Number(a.baseQuantity ?? 0) - Number(b.baseQuantity ?? 0),
      );
    return idempotencyHash({
      ...shared,
      stockReason: input.stockReason ?? null,
      items,
    });
  }
  if (source === "DIGITAL") {
    const digitalItems = (input.digitalItems ?? []).map((item) => ({
      offeringId: item.offeringId,
      priceVersionId: item.priceVersionId,
      providerReference: item.providerReference?.trim() || null,
      providerBasketKey: item.providerBasketKey?.trim().toLowerCase() || null,
      studentName: item.student?.studentName?.trim() || null,
      studentPhone: item.student?.studentPhone?.trim() || null,
    }));
    return idempotencyHash({
      ...shared,
      stockReason: "INTERNAL_USE",
      digitalItems,
    });
  }
  return idempotencyHash({
    ...shared,
    amount: toDbMoney(input.amount),
    shiftId: input.shiftId ?? null,
    cashSource:
      input.paymentMethod === "CASH"
        ? (input.cashSource ?? "OWN_DRAWER")
        : null,
    isRecurring: input.isRecurring === true,
    recurringFrequency:
      input.isRecurring === true ? (input.recurringFrequency ?? null) : null,
  });
}

async function loadExpenseReplay(tx: any, replayId: number) {
  const ex = (
    await tx
      .select({
        receiptId: expenses.receiptId,
        shiftId: expenses.shiftId,
        status: expenses.status,
      })
      .from(expenses)
      .where(eq(expenses.id, replayId))
      .limit(1)
  )[0];
  if (!ex) {
    throw new TRPCError({
      code: "CONFLICT",
      message:
        "معرّف إعادة المحاولة يشير إلى مصروف مفقود؛ لم تُنفذ عملية جديدة ويحتاج السجل مراجعة تدقيقية",
    });
  }
  return {
    expenseId: replayId,
    receiptId: ex.receiptId ? Number(ex.receiptId) : null,
    shiftId: ex.shiftId != null ? Number(ex.shiftId) : null,
    status: ex.status,
    requiresApproval: ex.status === "PENDING_APPROVAL",
    idempotent: true,
  };
}

async function lockOwnRetailShift(
  tx: any,
  input: CreateExpenseInput,
  actor: Actor,
): Promise<number> {
  if (input.shiftId != null) {
    const shift = (
      await tx
        .select({
          id: shifts.id,
          branchId: shifts.branchId,
          userId: shifts.userId,
          status: shifts.status,
        })
        .from(shifts)
        .where(eq(shifts.id, input.shiftId))
        .for("update")
        .limit(1)
    )[0];
    if (!shift) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "تعذّر صرف المصروف النقدي من الدرج",
          why: "الوردية المحددة غير موجودة في السجلات",
          doThis: "اختر وردية نشطة صالحة من قائمة الأدراج المفتوحة ثم أعد المحاولة",
        }),
      });
    }
    if (
      Number(shift.userId) !== actor.userId ||
      Number(shift.branchId) !== Number(input.branchId)
    ) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: appErrorMessage({
          what: "تعذّر صرف المصروف من الوردية المحددة",
          why: "المصروف النقدي من الدرج يُصرف من درج وردية المُنشئ فقط (في نفس الفرع)",
          doThis: "اختر ورديتك المفتوحة في نفس الفرع أو اصرف من الخزينة وفق صلاحيتك",
        }),
      });
    }
    if (shift.status !== "OPEN") {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "تعذّر صرف المصروف من الوردية المحددة",
          why: "الوردية المحددة مغلقة ولا تقبل حركات نقدية جديدة",
          doThis: "افتح وردية جديدة أو اختر وردية نشطة وممولة تخصك في نفس الفرع",
        }),
      });
    }
    return Number(shift.id);
  }

  const openShifts = await tx
    .select({
      id: shifts.id,
      branchId: shifts.branchId,
      userId: shifts.userId,
      status: shifts.status,
    })
    .from(shifts)
    .where(
      and(
        eq(shifts.userId, actor.userId),
        eq(shifts.branchId, input.branchId),
        eq(shifts.status, "OPEN"),
      ),
    )
    .orderBy(asc(shifts.id))
    .for("update")
    .limit(2);
  if (openShifts.length === 0) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message:
        "المصروف النقدي الصغير يُصرف من درج وردية المُنشئ فقط؛ افتح وردية نشطة وممولة أولاً.",
    });
  }
  if (openShifts.length > 1) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "تعذّر تحديد درج الصرف تلقائياً",
        why: "توجد أكثر من وردية نشطة باسمك في هذا الفرع",
        doThis: "اختر الوردية المطلوبة صراحةً من حقل الدرج قبل الحفظ",
      }),
    });
  }
  return Number(openShifts[0].id);
}

async function insertExpenseAudit(
  tx: any,
  actor: Actor,
  expenseId: number,
  branchId: number,
  action: string,
  oldValue: unknown,
  newValue: unknown,
) {
  await logAuditTx(
    tx,
    { userId: actor.userId, branchId },
    {
      action,
      entityType: "expense",
      entityId: String(expenseId),
      oldValue,
      newValue,
    },
  );
}

/** صرف من المخزون (نثرية/تلف): يُخصَم بالكلفة عبر applyMovement + قيد INTERNAL_USE/WASTAGE — بلا receipt ولا صندوق. */
async function createStockExpenseTx(
  tx: any,
  input: CreateExpenseInput,
  actor: Actor,
  payloadHash: string,
  resolvedExpenseDate: string,
) {
  const stockReason = input.stockReason;
  if (stockReason !== "INTERNAL_USE" && stockReason !== "WASTAGE") {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "حدّد نوع الصرف من المخزون (نثرية/تلف)",
    });
  }
  if (!input.items?.length)
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "حدّد صنفاً واحداً على الأقل",
    });

  // حلّ كل صنف إلى كمية أساس صحيحة.
  const resolved: Array<{
    variantId: number;
    productUnitId: number | null;
    quantity: string;
    baseQuantity: number;
  }> = [];
  for (const it of input.items) {
    if (!Number.isInteger(it.variantId) || it.variantId <= 0) {
      throw new TRPCError({ code: "BAD_REQUEST", message: "صنف غير صالح" });
    }
    let baseQuantity: number;
    let quantity: string;
    if (it.productUnitId != null && it.quantity != null) {
      const conv = await convertToBaseQuantity(
        tx,
        it.productUnitId,
        it.quantity,
        it.variantId,
        { allowFractionalBase: true },
      );
      baseQuantity = conv.baseQuantity;
      quantity = money(it.quantity).toFixed(4);
    } else {
      if (
        it.baseQuantity == null ||
        !isQuantity(it.baseQuantity) ||
        it.baseQuantity <= 0
      ) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: appErrorMessage({ what: "تعذّر صرف المادة من المخزون", why: "كمية المادة يجب أن تكون موجبة وبأربع منازل عشرية ضمن الحد المسموح", doThis: "أدخل كمية المادة الفعلية دون تقريب إلى وحدة كاملة" }),
        });
      }
      baseQuantity = it.baseQuantity;
      quantity = money(it.baseQuantity).toFixed(4);
    }
    resolved.push({
      variantId: it.variantId,
      productUnitId: it.productUnitId ?? null,
      quantity,
      baseQuantity,
    });
  }

  const varIds = Array.from(new Set(resolved.map((r) => r.variantId))).sort((a, b) => a - b);
  const existing = await tx
    .select({
      id: productVariants.id,
      productId: productVariants.productId,
      variantActive: productVariants.isActive,
    })
    .from(productVariants)
    .where(inArray(productVariants.id, varIds))
    .orderBy(asc(productVariants.id));
  type VarLookupRow = { id: number; productId: number; variantActive: boolean | null };
  type LockedProdRow = {
    id: number;
    name: string;
    isActive: boolean | null;
    isService: boolean | null;
    isBundle: boolean | null;
    isConsignment: boolean | null;
    productType: string | null;
  };
  const typedExisting = existing as VarLookupRow[];
  const existByVar = new Map<number, VarLookupRow>(typedExisting.map((v) => [Number(v.id), v]));
  for (const id of varIds) {
    if (!existByVar.has(id)) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: `صنف #${id} غير موجود`,
      });
    }
  }
  const productIds: number[] = Array.from(new Set(typedExisting.map((v) => Number(v.productId)))).sort((a: number, b: number) => a - b);
  const lockedProducts: LockedProdRow[] = productIds.length
    ? await tx
        .select({
          id: products.id,
          name: products.name,
          isActive: products.isActive,
          isService: products.isService,
          isBundle: products.isBundle,
          isConsignment: products.isConsignment,
          productType: products.productType,
        })
        .from(products)
        .where(inArray(products.id, productIds))
        .orderBy(asc(products.id))
        .for("update")
    : [];
  const prodById = new Map<number, LockedProdRow>(lockedProducts.map((p) => [Number(p.id), p]));
  for (const id of varIds) {
    const v = existByVar.get(id)!;
    const p = prodById.get(Number(v.productId));
    if (!p || !p.isActive || !v.variantActive || p.isService || p.isBundle || p.productType === "DIGITAL_CARD") {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: `تعذّر صرف «${p?.name ?? `#${id}`}» كمصروف مخزني`,
          why: "الصنف معطّل أو ليس مخزوناً قابلاً للصرف (خدمة أو بكج أو بطاقة رقمية)",
          doThis: "اختر صنفاً مخزنياً نشطاً للصرف من المخزون",
        }),
      });
    }
  }

  const expDate = resolvedExpenseDate;

  // رأس المصروف (amount مؤقّت 0، بلا receipt/صندوق).
  const eRes = await tx.insert(expenses).values({
    branchId: input.branchId,
    shiftId: null,
    expenseDate: new Date(expDate),
    category: input.category,
    expenseCategoryId: input.expenseCategoryId ?? null,
    amount: "0",
    paymentMethod: input.paymentMethod,
    source: "STOCK",
    stockReason,
    description: input.description?.trim() || null,
    referenceNumber: input.referenceNumber?.trim() || null,
    payee: input.payee?.trim() || null,
    costCenter: input.costCenter?.trim() || null,
    isRecurring: false,
    recurringFrequency: null,
    receiptId: null,
    status: "ACTIVE",
    createdBy: actor.userId,
  });
  const expenseId = extractInsertId(eRes);
  // G4 (١٩/٦/٢٦): مفتاح idempotency مفصول CASH/STOCK — كان توحيدهما يسمح بإعادة الـreplay
  // عبر المسارَين بنفس clientRequestId فيُرجَع كائن لا يطابق المُدخل (تلوّث بيانات بسيط).
  if (input.clientRequestId)
    await recordIdempotencyKey(
      tx,
      "expense.create.STOCK",
      input.clientRequestId,
      expenseId,
      payloadHash,
    );

  // خصم المخزون (تصاعدياً بـvariantId) + snapshot الكلفة + أسطر الأصناف.
  resolved.sort((a, b) => a.variantId - b.variantId);
  // mutex التكلفة يسبق اللقطة: لا تسجّل فاتورة المصروف COGS قديمة ثم تخصم المخزون
  // بعد إعادة تقييم/WAVG أحدث داخل المعاملة نفسها.
  await lockInventoryVariants(tx, varIds);
  const costRows = await tx
    .select({ id: productVariants.id, costPrice: productVariants.costPrice })
    .from(productVariants)
    .where(inArray(productVariants.id, varIds));
  const costMap = new Map<number, string>(
    costRows.map(
      (v: any) => [Number(v.id), String(v.costPrice)] as [number, string],
    ),
  );

  let amount = money(0);
  for (const r of resolved) {
    const unitCost = round2(money(costMap.get(r.variantId) ?? "0"));
    const lineCost = round2(unitCost.times(r.baseQuantity));
    amount = amount.plus(lineCost);
    await tx.insert(expenseStockItems).values({
      expenseId,
      variantId: r.variantId,
      productUnitId: r.productUnitId,
      quantity: r.quantity,
      baseQuantity: r.baseQuantity,
      unitCost: unitCost.toFixed(2),
      lineCost: lineCost.toFixed(2),
    });
    await applyMovement(tx, {
      variantId: r.variantId,
      branchId: input.branchId,
      baseQuantity: r.baseQuantity,
      movementType: "OUT",
      referenceType: "EXPENSE",
      referenceId: expenseId,
      documentNumber: (input.referenceNumber?.trim() || `EXP-${expenseId}`).slice(0, 100),
      createdBy: actor.userId,
    });
  }
  amount = round2(amount);
  await tx
    .update(expenses)
    .set({ amount: amount.toFixed(2) })
    .where(eq(expenses.id, expenseId));

  // قيد غير نقدي بالكلفة: نثرية = مصروف، تلف = خسارة (revenue=0، profit سالب).
  const internalUseRole = expenseRole(input.category);
  const stockSourceComponents: PostingSourceComponents | undefined =
    stockReason === "WASTAGE"
      ? undefined
      : {
          roleDebits: { [internalUseRole]: amount },
          roleCredits: { INVENTORY: amount },
        };
  await postEntry(tx, {
    entryType: stockReason,
    branchId: input.branchId,
    cost: amount,
    amount,
    revenue: money(0),
    profit: round2(money(0).minus(amount)),
    postingIntent: createPostingIntent(
      stockReason === "WASTAGE"
        ? "WASTAGE_INVENTORY"
        : "INTERNAL_USE_INVENTORY",
      stockReason,
      signedPostingLines(
        stockReason === "WASTAGE" ? "LOSSES" : internalUseRole,
        "INVENTORY",
        amount,
      ),
      stockSourceComponents,
    ),
    postingSourceComponents: stockSourceComponents,
    dedupeKey: `${stockReason}:${expenseId}`,
    entryDate: new Date(expDate),
    notes: `${stockReason === "WASTAGE" ? "تلف/هدر" : "نثرية داخلية"}${input.description?.trim() ? ": " + input.description.trim() : ""}`,
    createdBy: actor.userId,
  });

  return { expenseId, receiptId: null };
}

/** صرف بطاقات واشتراكات رقمية كنثرية تشغيلية بالكلفة (حصة المزوّد) بلا حركة نقدية في الصندوق أو الدرج. */
async function createDigitalExpenseTx(
  tx: any,
  input: CreateExpenseInput,
  actor: Actor,
  payloadHash: string,
  resolvedExpenseDate: string,
) {
  if (!input.digitalItems?.length) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "تعذّر تسجيل نثرية البطاقات الرقمية",
        why: "لم تُحدَّد أي بطاقة رقمية أو اشتراك للصرف التشغيلي",
        doThis: "اختر بطاقة رقمية أو اشتراكاً واحداً على الأقل ثم أعد الحفظ",
      }),
    });
  }
  if (input.category === "OTHER" && !input.description?.trim()) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "وصف المصروف مطلوب لفئة «أخرى»",
        why: "تتطلّب فئة «أخرى» بياناً واضحاً لطبيعة النثرية التشغيلية",
        doThis: "أدخل بيان أو وصف النثرية في حقل الوصف ثم أعد الحفظ",
      }),
    });
  }

  const { resolved, totalProviderShare, totalSellPrice } =
    await resolveDigitalNonSaleLinesTx(tx, input.branchId, input.digitalItems);

  const resolvedDescription = (
    input.description?.trim() ||
    `نثرية بطاقات رقمية: ${resolved.map((r) => r.name).join("، ")}`
  ).slice(0, 1000);
  const amount = round2(money(totalProviderShare));

  const eRes = await tx.insert(expenses).values({
    branchId: input.branchId,
    shiftId: null,
    cashBucket: null,
    expenseDate: new Date(resolvedExpenseDate),
    category: input.category,
    expenseCategoryId: input.expenseCategoryId ?? null,
    amount: amount.toFixed(2),
    paymentMethod: input.paymentMethod ?? "CASH",
    source: "DIGITAL",
    stockReason: "INTERNAL_USE",
    description: resolvedDescription,
    referenceNumber: input.referenceNumber?.trim() || null,
    payee: input.payee?.trim() || null,
    costCenter: input.costCenter?.trim() || null,
    isRecurring: false,
    recurringFrequency: null,
    receiptId: null,
    status: "ACTIVE",
    createdBy: actor.userId,
  });
  const expenseId = extractInsertId(eRes);

  if (input.clientRequestId) {
    await recordIdempotencyKey(
      tx,
      "expense.create.DIGITAL",
      input.clientRequestId,
      expenseId,
      payloadHash,
    );
  }

  const { intentId } = await issueOrReserveDigitalNonSaleTx(tx, {
    kind: "EXPENSE",
    branchId: input.branchId,
    documentKey: `EXPENSE_DIGITAL:${expenseId}`,
    documentLabel: `نثرية رقمية #${expenseId}`,
    resolved,
    totalSellPrice,
    reserveOnly: false,
    entryDate: new Date(resolvedExpenseDate),
    actor,
  });

  await tx
    .update(expenses)
    .set({ digitalIntentId: intentId })
    .where(eq(expenses.id, expenseId));

  for (const r of resolved) {
    const unitCost = round2(money(r.providerShare));
    await tx.insert(expenseStockItems).values({
      expenseId,
      variantId: r.variantId,
      productUnitId: r.productUnitId,
      quantity: "1.0000",
      baseQuantity: 1,
      unitCost: unitCost.toFixed(2),
      lineCost: unitCost.toFixed(2),
    });
  }

  if (amount.gt(0)) {
    const internalUseRole = expenseRole(input.category);
    const digitalSourceComponents: PostingSourceComponents = {
      roleDebits: { [internalUseRole]: amount },
      roleCredits: { INVENTORY: amount },
    };
    await postEntry(tx, {
      entryType: "INTERNAL_USE",
      branchId: input.branchId,
      cost: amount,
      amount,
      revenue: money(0),
      profit: round2(money(0).minus(amount)),
      postingIntent: createPostingIntent(
        "INTERNAL_USE_INVENTORY",
        "INTERNAL_USE",
        signedPostingLines(internalUseRole, "INVENTORY", amount),
        digitalSourceComponents,
      ),
      postingSourceComponents: digitalSourceComponents,
      dedupeKey: `INTERNAL_USE:${expenseId}`,
      entryDate: new Date(resolvedExpenseDate),
      notes: `نثرية بطاقات رقمية: ${resolvedDescription}`,
      createdBy: actor.userId,
    });
  }

  await insertExpenseAudit(
    tx,
    actor,
    expenseId,
    input.branchId,
    "expense.create.digital",
    null,
    {
      source: "DIGITAL",
      digitalIntentId: intentId,
      amount: amount.toFixed(2),
      itemCount: resolved.length,
    },
  );

  return { expenseId, receiptId: null, digitalIntentId: intentId, amount: amount.toFixed(2) };
}

/** Record a daily expense: CASH ⇒ receipt(OUT)+PAYMENT_OUT ; STOCK ⇒ صرف مخزون بالكلفة ; DIGITAL ⇒ نثرية بطاقات رقمية بالكلفة بلا صندوق. */
export async function createExpense(input: CreateExpenseInput, actor: Actor) {
  // تُفحص العلاقات البنيوية قبل الـhash/replay حتى لا يخفي مفتاح قديم طلباً غير صالح.
  assertExpenseFundingInput(input);
  // G4: CASH/STOCK/DIGITAL منفصلة، والـhash يشمل المنشئ وكل الحقول المؤثرة.
  const opKey =
    (input.source ?? "CASH") === "STOCK"
      ? "expense.create.STOCK"
      : (input.source ?? "CASH") === "DIGITAL"
        ? "expense.create.DIGITAL"
        : "expense.create.CASH";
  const payloadHash = expenseCreatePayloadHash(input, actor);
  const resolvedExpenseDate = assertValidExpenseDate(input.expenseDate);
  try {
    const result = await withTx(async (tx) => {
      await assertOperationAuthorityTx(
        tx,
        actor,
        "expenses.create",
        (current) => moduleAccessAllowed(
          current.role ?? "user",
          current.permissionsOverride as PermissionMap | null,
          "expenses",
          "FULL",
          ["cashier", "retail_cashier", "print_cashier", "reception_clerk", "manager", "accountant"],
        ),
      );
      if ((input.source ?? "CASH") === "STOCK") {
        // Stock consumption is a second authority beside recording an expense.
        // Keeping it on expenses.create would either expose stock to cashiers or
        // block their ordinary cash-expense routine.
        await assertOperationAuthorityTx(
          tx,
          actor,
          "inventory.adjust",
          (current) => moduleAccessAllowed(
            current.role ?? "user",
            current.permissionsOverride as PermissionMap | null,
            "inventory",
            "FULL",
            ["manager", "warehouse"],
          ),
        );
      }
      if ((input.source ?? "CASH") === "DIGITAL") {
        const [currentAuth] = await tx
          .select({
            role: users.role,
            isOwner: users.isOwner,
            permissionsOverride: users.permissionsOverride,
          })
          .from(users)
          .where(eq(users.id, actor.userId))
          .limit(1);
        if (
          !currentAuth?.isOwner &&
          !canIssueDigitalGiftOrExpense(
            currentAuth?.role ?? "user",
            (currentAuth?.permissionsOverride as PermissionMap | null) ?? null,
          )
        ) {
          throw new TRPCError({
            code: "FORBIDDEN",
            message: appErrorMessage({
              what: "صلاحية غير كافية لصرف نثرية البطاقات الرقمية",
              why: "صرف البطاقات والاشتراكات الرقمية كنثرية محصور بصلاحية محاسب فما فوق",
              doThis: "اطلب من المحاسب أو مدير الفرع أو المالك تسجيل سند النثرية الرقمية",
            }),
          });
        }
      }
      const replayId = await checkIdempotency(
        tx,
        opKey,
        input.clientRequestId,
        payloadHash,
        { requireStoredHash: true },
      );
      if (replayId) return loadExpenseReplay(tx, replayId);

      const b = (
        await tx
          .select({ id: branches.id })
          .from(branches)
          .where(eq(branches.id, input.branchId))
          .limit(1)
      )[0];
      if (!b)
        throw new TRPCError({ code: "NOT_FOUND", message: "الفرع غير موجود" });

      await assertPeriodOpen(tx, new Date(resolvedExpenseDate));

      // فئة المصروف المُدارة (هجرة 0203) — تُحلّ **قبل أي كتابة أو ترحيل**: حين تُمرَّر فئة
      // يُشتقّ الدلو منها ويُتجاهَل ما أرسله العميل، فيستحيل أن يفترق التصنيف عن الحساب الذي
      // يهبط فيه المصروف. وحين لا تُمرَّر (أندرويد/أوفلاين/استيراد) يبقى الدلو كما هو ويُسنَد
      // المصروف إلى فئة الدلو الاحتياطية. نُعيد ربط `input` كي يرى كلُّ ما بعده القيمة المحسومة
      // (مسار النقد ومسار المخزون معاً) بدل تمرير متغيّرين متوازيين ينحرفان.
      const resolvedCategory = await resolveExpenseCategory(tx, {
        expenseCategoryId: input.expenseCategoryId ?? null,
        bucket: input.category,
      });
      input = {
        ...input,
        category: resolvedCategory.bucket,
        expenseCategoryId: resolvedCategory.expenseCategoryId,
      };

      // production-slice: صرف من المخزون (نثرية/تلف) — مسار منفصل لا يلمس الصندوق النقدي.
      if ((input.source ?? "CASH") === "STOCK") {
        return await createStockExpenseTx(
          tx,
          input,
          actor,
          payloadHash,
          resolvedExpenseDate,
        );
      }
      if ((input.source ?? "CASH") === "DIGITAL") {
        return await createDigitalExpenseTx(
          tx,
          input,
          actor,
          payloadHash,
          resolvedExpenseDate,
        );
      }

      // طبّع إلى دقّة قاعدة البيانات قبل قرار الحدّ؛ 499999.995 تُخزّن 500000.00
      // ولذلك يجب أن تمرّ بدورة الاعتماد لا أن تُصرف فورياً من الدرج.
      const amt = round2(money(input.amount));
      if (amt.lte(0))
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "مبلغ المصروف يجب أن يكون موجباً",
        });
      if (input.category === "OTHER" && !input.description?.trim())
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "وصف المصروف مطلوب لفئة «أخرى»",
        });

      const expDate = resolvedExpenseDate;
      const isRecurring = !!input.isRecurring;
      if (isRecurring && !input.recurringFrequency)
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "حدّد دورية التكرار",
        });

      const actorAuthority = await loadCurrentOperationalAuthorityTx(
        tx,
        actor.userId,
      );
      const pendingApproval = requiresExpenseApproval(
        input,
        amt,
        actorAuthority,
      );
      let effectiveShiftId: number | null = null;
      let cashBucket: "DRAWER" | "TREASURY" | null = null;

      // لا يوجد سقوط إداري إلى الخزينة: الصرف النقدي الفوري نثريةٌ من درج المُنشئ وحده.
      // أمّا طلب الاعتماد فيبقى بلا bucket/shift حتى يعتمد مالك آخر فيُنفّذ من الخزينة.
      if (!pendingApproval && input.paymentMethod === "CASH") {
        effectiveShiftId = await lockOwnRetailShift(tx, input, actor);
        cashBucket = "DRAWER";
        await assertCashOutAvailable(tx, {
          branchId: input.branchId,
          cashBucket: "DRAWER",
          shiftId: effectiveShiftId,
          amount: amt,
          operation: "تسجيل المصروف النقدي الصغير",
          redactAvailableInError: !canViewDrawerCash(actor),
        });
      }

      const rRes = await tx.insert(receipts).values({
        invoiceId: null,
        branchId: input.branchId,
        shiftId: effectiveShiftId,
        cashBucket,
        direction: "OUT",
        amount: toDbMoney(amt),
        paymentMethod: input.paymentMethod,
        referenceNumber: input.referenceNumber?.trim() || null,
        status: pendingApproval ? "PENDING" : "COMPLETED",
        approvalStatus: pendingApproval ? "PENDING_APPROVAL" : "APPROVED",
        createdBy: actor.userId,
        executedBy: pendingApproval ? null : actor.userId,
        executedAt: pendingApproval ? null : new Date(),
      });
      const receiptId = extractInsertId(rRes);

      const eRes = await tx.insert(expenses).values({
        branchId: input.branchId,
        shiftId: effectiveShiftId,
        cashBucket,
        expenseDate: new Date(expDate),
        category: input.category,
        expenseCategoryId: input.expenseCategoryId ?? null,
        amount: toDbMoney(amt),
        paymentMethod: input.paymentMethod,
        description: input.description?.trim() || null,
        referenceNumber: input.referenceNumber?.trim() || null,
        payee: input.payee?.trim() || null,
        costCenter: input.costCenter?.trim() || null,
        isRecurring,
        recurringFrequency: isRecurring ? input.recurringFrequency! : null,
        receiptId,
        status: pendingApproval ? "PENDING_APPROVAL" : "ACTIVE",
        createdBy: actor.userId,
      });
      const expenseId = extractInsertId(eRes);
      // سجّل مفتاح الـidempotency — طلبٌ متزامن مكرّر يصطدم بالقيد الفريد فيُلغى (ROLLBACK) قبل قيد الصرف.
      // G4: المفتاح مفصول CASH عن STOCK.
      if (input.clientRequestId)
        await recordIdempotencyKey(
          tx,
          "expense.create.CASH",
          input.clientRequestId,
          expenseId,
          payloadHash,
        );

      if (!pendingApproval) {
        const postingSourceComponents = cashExpensePostingSourceComponents(
          input.category,
          input.paymentMethod,
          amt,
          false,
          cashBucket,
        );
        await postEntry(tx, {
          entryType: "PAYMENT_OUT",
          branchId: input.branchId,
          receiptId,
          amount: amt,
          paymentMethod: input.paymentMethod,
          postingIntent: cashExpensePostingIntent(
            input.category,
            input.paymentMethod,
            amt,
            false,
            cashBucket,
          ),
          postingSourceComponents,
          entryDate: new Date(expDate),
          notes: `مصروف (${input.category})${input.description?.trim() ? ": " + input.description.trim() : ""}`,
          createdBy: actor.userId,
        });
      }

      return {
        expenseId,
        receiptId,
        shiftId: effectiveShiftId,
        status: pendingApproval ? "PENDING_APPROVAL" : "ACTIVE",
        requiresApproval: pendingApproval,
      };
    });
    if ("status" in result && result.status === "PENDING_APPROVAL") {
      const approved = await autoDecideForActiveOwner(actor, {
        kind: "expense.approve",
        id: result.expenseId,
        reason: input.description ?? null,
      });
      if (approved)
        return {
          ...result,
          status: "PENDING_APPROVAL" as const,
          workflowStatus: "APPROVED_AWAITING_EXECUTION" as const,
          requiresApproval: false,
        };
    }
    return result;
  } catch (error) {
    if (!input.clientRequestId) throw error;
    // المكرر النقدي قد ينتظر قفل الدرج حتى يصرف الأول الرصيد، فيرى حارس السيولة قبل
    // INSERT المفتاح. القراءة الجديدة بعد rollback تحوّله إلى replay إن كان الأول قد التزم.
    const replay = await withTx(async (tx) => {
      if ((input.source ?? "CASH") === "DIGITAL") {
        const [currentAuth] = await tx
          .select({
            role: users.role,
            isOwner: users.isOwner,
            permissionsOverride: users.permissionsOverride,
          })
          .from(users)
          .where(eq(users.id, actor.userId))
          .limit(1);
        if (
          !currentAuth?.isOwner &&
          !canIssueDigitalGiftOrExpense(
            currentAuth?.role ?? "user",
            (currentAuth?.permissionsOverride as PermissionMap | null) ?? null,
          )
        ) {
          throw new TRPCError({
            code: "FORBIDDEN",
            message: appErrorMessage({
              what: "صلاحية غير كافية لصرف نثرية البطاقات الرقمية",
              why: "صرف البطاقات والاشتراكات الرقمية كنثرية محصور بصلاحية محاسب فما فوق",
              doThis: "اطلب من المحاسب أو مدير الفرع أو المالك تسجيل سند النثرية الرقمية",
            }),
          });
        }
      }
      const replayId = await checkIdempotency(
        tx,
        opKey,
        input.clientRequestId,
        payloadHash,
        { requireStoredHash: true },
      );
      return replayId ? loadExpenseReplay(tx, replayId) : null;
    });
    if (replay) {
      if (replay.status === "PENDING_APPROVAL") {
        const approved = await autoDecideForActiveOwner(actor, {
          kind: "expense.approve",
          id: replay.expenseId,
          reason: input.description ?? null,
        });
        if (approved)
          return {
            ...replay,
            status: "PENDING_APPROVAL" as const,
            workflowStatus: "APPROVED_AWAITING_EXECUTION" as const,
            requiresApproval: false,
          };
      }
      return replay;
    }
    throw error;
  }
}

async function lockActiveOwner(tx: any, actor: Actor) {
  const owner = (
    await tx
      .select({
        id: users.id,
        isActive: users.isActive,
        isOwner: users.isOwner,
      })
      .from(users)
      .where(eq(users.id, actor.userId))
      // قفل SHARE يمنع تعطيل المالك حتى نهاية القرار، ويبقى متوافقاً مع قفل FK
      // الذي تأخذه إيصالات نقدية أخرى على users؛ قفل X هنا يصنع user↔source deadlock.
      .for("share")
      .limit(1)
  )[0];
  if (!owner || owner.isActive !== true || owner.isOwner !== true) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "اعتماد المصروف أو رفضه يتطلب حساب مالك نشطاً",
    });
  }
  return owner;
}

function assertPendingExpenseReceipt(exp: any, receipt: any) {
  const valid =
    receipt &&
    receipt.direction === "OUT" &&
    receipt.status === "PENDING" &&
    receipt.approvalStatus === "PENDING_APPROVAL" &&
    receipt.cashBucket == null &&
    receipt.shiftId == null &&
    receipt.invoiceId == null &&
    receipt.workOrderId == null &&
    receipt.reservationId == null &&
    receipt.voucherNumber == null &&
    Number(receipt.branchId) === Number(exp.branchId) &&
    money(receipt.amount).eq(money(exp.amount)) &&
    receipt.paymentMethod === exp.paymentMethod &&
    receipt.createdBy != null &&
    exp.createdBy != null &&
    Number(receipt.createdBy) === Number(exp.createdBy);
  if (!valid) {
    throw new TRPCError({
      code: "CONFLICT",
      message:
        "طلب المصروف لا يطابق إيصال الاعتماد المعلّق؛ لم يُنفّذ أي أثر مالي ويحتاج مراجعة تدقيقية.",
    });
  }
}

/**
 * ترتيب الأقفال النقدية ثابت على مستوى النظام: مصدر النقد (فرع الخزينة/الوردية)
 * ثم مستند المصروف ثم الإيصال. القراءة الأولى مجرد hint؛ كل قرار أعمال يُعاد بعد
 * قفل صف المصروف نفسه.
 */
async function lockExpenseCashSourceBeforeDocument(
  tx: any,
  expenseId: number,
  operation: "APPROVE" | "CANCEL",
) {
  const hint = (
    await tx
      .select({
        branchId: expenses.branchId,
        shiftId: expenses.shiftId,
        cashBucket: expenses.cashBucket,
        paymentMethod: expenses.paymentMethod,
      })
      .from(expenses)
      .where(eq(expenses.id, expenseId))
      .limit(1)
  )[0];
  if (!hint) return;

  const locksTreasury =
    hint.cashBucket === "TREASURY" ||
    (operation === "APPROVE" && hint.paymentMethod === "CASH");
  if (locksTreasury) {
    await tx
      .select({ id: branches.id })
      .from(branches)
      .where(eq(branches.id, Number(hint.branchId)))
      .for("update")
      .limit(1);
    return;
  }

  if (hint.shiftId != null) {
    await tx
      .select({ id: shifts.id })
      .from(shifts)
      .where(eq(shifts.id, Number(hint.shiftId)))
      .for("update")
      .limit(1);
  }
}

/**
 * الاعتماد قرار رقابي فقط: لا يغيّر رصيد درج أو خزينة، ولا ينشئ قيداً.
 * التنفيذ اللاحق وحده يحدد مصدر المال وهوية من سلّمه فعلياً.
 */
export async function approveExpense(expenseId: number, actor: Actor) {
  return withTx(async (tx) => {
    await lockActiveOwner(tx, actor);
    const exp = (
      await tx
        .select()
        .from(expenses)
        .where(eq(expenses.id, expenseId))
        .for("update")
        .limit(1)
    )[0];
    if (!exp)
      throw new TRPCError({ code: "NOT_FOUND", message: "المصروف غير موجود" });
    // الاعتماد لا يحقق trigger=MONEY_OUT لأن المال لم يغادر أي عهدة بعد. فصل القرار
    // الرقابي عن التنفيذ يمنع إسناد القيد أو الوردية إلى آخر من ضغط «اعتماد».
    assertApprover({
      actor: await resolveApprovalActor(tx, actor),
      trigger: null,
      subject: `مصروف #${expenseId}`,
      legacy: () => {
        // القديم "لا يجوز لمن أنشأ طلب المصروف أن يعتمد طلبه بنفسه" أُلغي عمداً.
      },
    });
    if (exp.status === "ACTIVE") {
      const completedReceipt =
        exp.receiptId == null
          ? null
          : (
              await tx
                .select({
                  status: receipts.status,
                  approvalStatus: receipts.approvalStatus,
                  approvedBy: receipts.approvedBy,
                })
                .from(receipts)
                .where(eq(receipts.id, Number(exp.receiptId)))
                .for("update")
                .limit(1)
            )[0];
      if (
        !completedReceipt ||
        completedReceipt.status !== "COMPLETED" ||
        completedReceipt.approvalStatus !== "APPROVED" ||
        completedReceipt.approvedBy == null
      ) {
        throw new TRPCError({
          code: "CONFLICT",
          message: "المصروف نافذ أصلاً ولم ينشأ من دورة اعتماد معلّقة",
        });
      }
      return {
        expenseId,
        receiptId: exp.receiptId == null ? null : Number(exp.receiptId),
        approvedBy: Number(completedReceipt.approvedBy),
        status: "ACTIVE" as const,
        idempotent: true,
      };
    }
    if (exp.status !== "PENDING_APPROVAL") {
      throw new TRPCError({
        code: "CONFLICT",
        message: "لا يمكن اعتماد طلب مصروف غير معلّق",
      });
    }
    if (
      exp.source === "STOCK" ||
      exp.source === "ACCRUAL" ||
      exp.paymentMethod === "ACCRUAL" ||
      exp.receiptId == null
    ) {
      throw new TRPCError({
        code: "CONFLICT",
        message: "طلب المصروف المعلّق لا يملك مساراً مالياً صالحاً",
      });
    }

    const receipt = (
      await tx
        .select()
        .from(receipts)
        .where(eq(receipts.id, Number(exp.receiptId)))
        .for("update")
        .limit(1)
    )[0];
    if (
      receipt?.status === "PENDING" &&
      receipt.approvalStatus === "APPROVED" &&
      receipt.approvedBy != null &&
      receipt.approvedAt != null
    ) {
      return {
        expenseId,
        receiptId: Number(exp.receiptId),
        approvedBy: Number(receipt.approvedBy),
        status: "PENDING_APPROVAL" as const,
        workflowStatus: "APPROVED_AWAITING_EXECUTION" as const,
        idempotent: true,
      };
    }
    assertPendingExpenseReceipt(exp, receipt);

    await tx
      .update(receipts)
      .set({
        approvalStatus: "APPROVED",
        approvedBy: actor.userId,
        approvedAt: new Date(),
      })
      .where(
        and(
          eq(receipts.id, Number(exp.receiptId)),
          eq(receipts.status, "PENDING"),
          eq(receipts.approvalStatus, "PENDING_APPROVAL"),
        ),
      );
    await insertExpenseAudit(
      tx,
      actor,
      expenseId,
      Number(exp.branchId),
      "expense.approve",
      { approvalStatus: "PENDING_APPROVAL" },
      {
        approvalStatus: "APPROVED",
        status: "PENDING_APPROVAL",
        approvedBy: actor.userId,
      },
    );

    return {
      expenseId,
      receiptId: Number(exp.receiptId),
      approvedBy: actor.userId,
      status: "PENDING_APPROVAL" as const,
      workflowStatus: "APPROVED_AWAITING_EXECUTION" as const,
      idempotent: false,
    };
  });
}

/**
 * A6 (PR #6): سحب اعتماد مصروف في حالة APPROVED_AWAITING_EXECUTION قبل صرف النقد (مالك فقط).
 * يغلق الباب المغلق حين يُعتمد مصروف بالخطأ أو يُلغى قراره قبل تنفيذه النقدي.
 */
export async function withdrawApprovedExpense(
  input: { expenseId: number; reason: string },
  actor: Actor & { isOwner?: boolean },
) {
  if (!actor.isOwner) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: appErrorMessage({
        what: "سحب اعتماد المصروف محصور بالمالك فقط",
        why: "إلغاء مصروف معتمد قبل صرفه النقدي يتطلب سلطة المالك المباشرة.",
        doThis: "اطلب من المالك سحب الاعتماد قبل صرف النقد من الخزينة أو الدرج.",
      }),
    });
  }
  const reason = input.reason?.trim() ?? "";
  if (reason.length < 5) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "سبب سحب اعتماد المصروف قصير جداً",
        why: "يجب توثيق سبب إلغاء المصروف المعتمد في سجل التدقيق.",
        doThis: "اكتب سبباً واضحاً لا يقل عن ٥ أحرف ثم أعد التنفيذ.",
      }),
    });
  }

  return withTx(async (tx) => {
    const [exp] = await tx
      .select()
      .from(expenses)
      .where(eq(expenses.id, input.expenseId))
      .for("update")
      .limit(1);
    if (!exp) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "المصروف غير موجود",
          why: `لم يُعثر على مصروف بالمعرّف #${input.expenseId}.`,
          doThis: "حدّث قائمة المصروفات واختر مصروفاً صحيحاً.",
        }),
      });
    }
    if (exp.status === "CANCELLED") {
      return {
        expenseId: input.expenseId,
        receiptId: exp.receiptId != null ? Number(exp.receiptId) : null,
        status: "CANCELLED" as const,
        idempotent: true,
      };
    }
    if (exp.status !== "PENDING_APPROVAL" || exp.receiptId == null) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "لا يمكن سحب اعتماد هذا المصروف",
          why: `حالة المصروف (${exp.status}) ليست «معتمد بانتظار الصرف».`,
          doThis: "إذا كان المصروف قد صُرف فعلاً فاستخدم «عكس المصروف» بدلاً من سحب الاعتماد.",
        }),
      });
    }
    const [receipt] = await tx
      .select()
      .from(receipts)
      .where(eq(receipts.id, Number(exp.receiptId)))
      .for("update")
      .limit(1);
    if (
      !receipt ||
      receipt.status !== "PENDING" ||
      receipt.approvalStatus !== "APPROVED"
    ) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "سند المصروف ليس في حالة انتظار صرف معتمدة",
          why: `حالة السند (${receipt?.status ?? "مفقود"} / ${receipt?.approvalStatus ?? "—"}) تعني أنه لم يُعتمد بعد أو قد صُرف فعلاً.`,
          doThis: "حدّث الشاشة وتحقق من حالة صرف المصروف.",
        }),
      });
    }

    await tx
      .update(receipts)
      .set({
        status: "FAILED",
        approvalStatus: "REJECTED",
        internalNote: `سحب اعتماد قبل الصرف: ${reason}`.slice(0, 255),
      })
      .where(eq(receipts.id, Number(receipt.id)));

    await tx
      .update(expenses)
      .set({
        status: "CANCELLED",
      })
      .where(eq(expenses.id, input.expenseId));

    await insertExpenseAudit(
      tx,
      actor,
      input.expenseId,
      Number(exp.branchId),
      "expense.withdrawApproved",
      { status: "PENDING_APPROVAL", approvalStatus: "APPROVED" },
      { status: "CANCELLED", approvalStatus: "REJECTED", reason },
    );

    return {
      expenseId: input.expenseId,
      receiptId: Number(receipt.id),
      status: "CANCELLED" as const,
      idempotent: false,
    };
  });
}

async function lockExpenseExecutorShift(
  tx: any,
  branchId: number,
  actor: Actor,
  requestedShiftId?: number | null,
): Promise<number> {
  if (requestedShiftId != null) {
    const shift = (
      await tx
        .select({
          id: shifts.id,
          branchId: shifts.branchId,
          userId: shifts.userId,
          status: shifts.status,
        })
        .from(shifts)
        .where(eq(shifts.id, requestedShiftId))
        .for("update")
        .limit(1)
    )[0];
    if (!shift) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "تعذّر تنفيذ المصروف من درج الوردية",
          why: "الوردية المحددة غير موجودة",
          doThis: "اختر وردية نشطة تخصك في نفس الفرع",
        }),
      });
    }
    if (
      Number(shift.userId) !== actor.userId ||
      Number(shift.branchId) !== Number(branchId)
    ) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: appErrorMessage({
          what: "تعذّر تنفيذ المصروف من هذا الدرج",
          why: "الوردية المحددة لا تخص منفذ الصرف أو لا تتبع الفرع نفسه",
          doThis: "اختر ورديتك المفتوحة في نفس الفرع أو نفّذ الصرف من خزينة الفرع",
        }),
      });
    }
    if (shift.status !== "OPEN") {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "تعذّر تنفيذ المصروف من درج الوردية",
          why: "الوردية المحددة مغلقة",
          doThis: "اختر وردية نشطة وممولة تخصك في نفس الفرع أو نفّذ الصرف من خزينة الفرع",
        }),
      });
    }
    return Number(shift.id);
  }

  const openShifts = await tx
    .select({ id: shifts.id, userId: shifts.userId })
    .from(shifts)
    .where(
      and(
        eq(shifts.userId, actor.userId),
        eq(shifts.branchId, branchId),
        eq(shifts.status, "OPEN"),
      ),
    )
    .orderBy(asc(shifts.id))
    .for("update")
    .limit(2);
  if (openShifts.length === 0) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: appErrorMessage({
        what: "تعذّر تنفيذ المصروف من درج الوردية",
        why: "لا توجد وردية نشطة مفتوحة لمنفذ الصرف في الفرع",
        doThis: "افتح ورديتك وموّلها، أو اختر الدفع المباشر من خزينة الفرع",
      }),
    });
  }
  if (openShifts.length > 1) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "تعذّر تحديد درج الوردية تلقائياً",
        why: "توجد أكثر من وردية نشطة مفتوحة باسمك في نفس الفرع",
        doThis: "حدّد رقم الوردية المطلوبة صراحةً قبل التنفيذ",
      }),
    });
  }
  return Number(openShifts[0].id);
}

async function completedExpenseExecutionReplay(
  tx: Tx,
  exp: typeof expenses.$inferSelect,
  receipt: typeof receipts.$inferSelect | null,
  source: ExpenseExecutionSource,
  actor: Actor,
  requestedShiftId?: number | null,
) {
  const expectedCashBucket =
    exp.paymentMethod !== "CASH"
      ? null
      : source === "OWN_DRAWER"
        ? "DRAWER"
        : source === "TREASURY"
          ? "TREASURY"
          : null;
  const sourceMatches =
    exp.paymentMethod === "CASH"
      ? expectedCashBucket != null
      : source === "NON_CASH";
  const drawerMatches =
    expectedCashBucket !== "DRAWER" ||
    (exp.shiftId != null &&
      Number(exp.createdBy) === actor.userId &&
      (requestedShiftId == null || Number(exp.shiftId) === Number(requestedShiftId)));
  const treasuryMatches =
    expectedCashBucket !== "TREASURY" || exp.shiftId == null;
  const nonCashMatches =
    exp.paymentMethod === "CASH" ||
    (exp.cashBucket == null && exp.shiftId == null);
  const recordMatches =
    exp.status === "ACTIVE" &&
    exp.receiptId != null &&
    receipt != null &&
    Number(receipt.id) === Number(exp.receiptId) &&
    receipt.status === "COMPLETED" &&
    receipt.approvalStatus === "APPROVED" &&
    receipt.approvedBy != null &&
    receipt.approvedAt != null &&
    receipt.executedBy != null &&
    receipt.executedAt != null &&
    Number(receipt.executedBy) === actor.userId &&
    Number(receipt.createdBy) === Number(exp.createdBy) &&
    Number(receipt.branchId) === Number(exp.branchId) &&
    receipt.direction === "OUT" &&
    receipt.paymentMethod === exp.paymentMethod &&
    money(receipt.amount).eq(money(exp.amount)) &&
    receipt.cashBucket === exp.cashBucket &&
    (receipt.shiftId == null ? null : Number(receipt.shiftId)) ===
      (exp.shiftId == null ? null : Number(exp.shiftId)) &&
    exp.cashBucket === expectedCashBucket &&
    drawerMatches &&
    treasuryMatches &&
    nonCashMatches;

  if (!sourceMatches || !recordMatches) {
    throw new TRPCError({
      code: "CONFLICT",
      message: appErrorMessage({
        what: "أُوقف تكرار تنفيذ المصروف لحماية الرصيد",
        why: "مصدر الدفع أو منفذ العملية لا يطابق سجل التنفيذ المكتمل، أو أن السجل المالي غير متماسك",
        doThis: "حدّث الطلب واستخدم مصدر الدفع والمنفذ الأصليين، أو راجع سلامة السند والقيد",
      }),
    });
  }

  const postedEntries = await tx
    .select({ id: accountingEntries.id })
    .from(accountingEntries)
    .where(eq(accountingEntries.receiptId, Number(exp.receiptId)))
    .limit(2);
  if (postedEntries.length !== 1) {
    throw new TRPCError({
      code: "CONFLICT",
      message: appErrorMessage({
        what: "أُوقف تكرار تنفيذ المصروف لحماية القيد",
        why: "سجل التنفيذ مكتمل لكن قيده المحاسبي مفقود أو مكرر",
        doThis: "راجع سلامة السند والقيد قبل أي محاولة تنفيذ أخرى",
      }),
    });
  }

  return {
    expenseId: Number(exp.id),
    receiptId: Number(exp.receiptId),
    status: "ACTIVE" as const,
    cashBucket: exp.cashBucket,
    shiftId: exp.shiftId == null ? null : Number(exp.shiftId),
    approvedBy: Number(receipt.approvedBy),
    executedBy: Number(receipt.executedBy),
    idempotent: true,
  };
}

/** تنفيذ مصروف سبق اعتماده؛ هنا فقط تتحرك الأموال ويُسجّل المنفذ الحقيقي. */
export async function executeApprovedExpense(
  expenseId: number,
  source: ExpenseExecutionSource,
  actor: Actor,
  options?: { shiftId?: number | null },
) {
  return withTx(async (tx) => {
    const hint = (
      await tx
        .select({
          branchId: expenses.branchId,
          createdBy: expenses.createdBy,
          paymentMethod: expenses.paymentMethod,
          receiptId: expenses.receiptId,
          status: expenses.status,
        })
        .from(expenses)
        .where(eq(expenses.id, expenseId))
        .limit(1)
    )[0];
    if (!hint)
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "تعذّر تنفيذ المصروف",
          why: "طلب المصروف المحدد غير موجود أو حُذف قبل التنفيذ",
          doThis: "حدّث قائمة المصروفات واختر طلباً موجوداً بانتظار التنفيذ",
        }),
      });

    if (
      actor.role !== "admin" &&
      Number(actor.branchId) !== Number(hint.branchId)
    ) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: appErrorMessage({
          what: "تعذّر تنفيذ المصروف",
          why: "الطلب يتبع فرعاً غير الفرع المسموح لحسابك",
          doThis: "نفّذ طلب فرعك أو اطلب من مسؤول الفرع المعني إتمام الدفع",
        }),
      });
    }

    // إعادةُ المحاولة لسجلّ مكتمل لا تحتاج ورديةً ما تزال مفتوحة: الوردية قد
    // أُغلقت بعد التنفيذ الصحيح. نثبت أولاً أن المصدر والمنفذ والسند والقيد هي
    // نفسها، ثم نعيد النتيجة بلا لمس أي رصيد أو كتابة أثرٍ ثانٍ.
    if (hint.status === "ACTIVE") {
      const completedExpense = (
        await tx
          .select()
          .from(expenses)
          .where(eq(expenses.id, expenseId))
          .for("update")
          .limit(1)
      )[0];
      const completedReceipt =
        completedExpense?.receiptId == null
          ? null
          : (
              await tx
                .select()
                .from(receipts)
                .where(eq(receipts.id, Number(completedExpense.receiptId)))
                .for("update")
                .limit(1)
            )[0] ?? null;
      if (
        !completedExpense ||
        Number(completedExpense.branchId) !== Number(hint.branchId) ||
        Number(completedExpense.createdBy) !== Number(hint.createdBy) ||
        completedExpense.paymentMethod !== hint.paymentMethod ||
        Number(completedExpense.receiptId) !== Number(hint.receiptId)
      ) {
        throw new TRPCError({
          code: "CONFLICT",
          message: appErrorMessage({
            what: "أُوقف تكرار تنفيذ المصروف لحماية الرصيد",
            why: "تغيّرت بيانات الطلب المكتمل أثناء التحقق من إعادة المحاولة",
            doThis: "حدّث الطلب وراجع سجل التنفيذ قبل إعادة المحاولة",
          }),
        });
      }
      return completedExpenseExecutionReplay(
        tx,
        completedExpense,
        completedReceipt,
        source,
        actor,
        options?.shiftId,
      );
    }

    let shiftId: number | null = null;
    let cashBucket: "DRAWER" | "TREASURY" | null = null;
    if (hint.paymentMethod === "CASH") {
      if (source === "NON_CASH") {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: appErrorMessage({
            what: "تعذّر تحديد مصدر دفع المصروف النقدي",
            why: "اختيار الدفع غير النقدي لا يحدد مكان خروج النقد الفعلي",
            doThis: "اختر الصرف من درج الوردية أو الدفع المباشر من خزينة الفرع",
          }),
        });
      }
      if (source === "OWN_DRAWER") {
        if (Number(hint.createdBy) !== actor.userId) {
          throw new TRPCError({
            code: "FORBIDDEN",
            message: appErrorMessage({
              what: "تعذّر تنفيذ المصروف من هذا الدرج",
              why: "صرف درج الوردية محصور بمنشئ الطلب من ورديته المفتوحة",
              doThis: "دع منشئ الطلب ينفذه من ورديته، أو نفّذه من خزينة الفرع",
            }),
          });
        }
        shiftId = await lockExpenseExecutorShift(
          tx,
          Number(hint.branchId),
          actor,
          options?.shiftId,
        );
        cashBucket = "DRAWER";
      } else {
        await lockCashSourceForUpdate(tx, {
          branchId: Number(hint.branchId),
          cashBucket: "TREASURY",
          shiftId: null,
        });
        cashBucket = "TREASURY";
      }
    } else if (source !== "NON_CASH") {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعذّر تنفيذ المصروف بطريقة الدفع المختارة",
          why: "طريقة الدفع غير النقدية لا ترتبط بدرج وردية أو خزينة نقدية",
          doThis: "اختر التنفيذ غير النقدي حتى يبقى رصيد النقد بلا تغيير",
        }),
      });
    }

    const exp = (
      await tx
        .select()
        .from(expenses)
        .where(eq(expenses.id, expenseId))
        .for("update")
        .limit(1)
    )[0];
    if (!exp)
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "تعذّر إكمال تنفيذ المصروف",
          why: "الطلب لم يعد موجوداً بعد بدء العملية",
          doThis: "حدّث قائمة المصروفات وتحقق من حالة الطلب قبل إعادة التنفيذ",
        }),
      });
    if (
      Number(exp.branchId) !== Number(hint.branchId) ||
      Number(exp.createdBy) !== Number(hint.createdBy) ||
      exp.paymentMethod !== hint.paymentMethod
    ) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "أُوقف تنفيذ المصروف لحماية الرصيد",
          why: "تغيّرت بيانات الطلب بعد بدء عملية التنفيذ",
          doThis: "حدّث الطلب وراجِع المبلغ وطريقة الدفع ثم أعد التنفيذ",
        }),
      });
    }

    const receipt = exp.receiptId == null
      ? null
      : (
          await tx
            .select()
            .from(receipts)
            .where(eq(receipts.id, Number(exp.receiptId)))
            .for("update")
            .limit(1)
        )[0];
    if (
      exp.status === "ACTIVE" &&
      receipt?.status === "COMPLETED" &&
      receipt.approvalStatus === "APPROVED" &&
      receipt.executedBy != null &&
      receipt.executedAt != null
    ) {
      return completedExpenseExecutionReplay(tx, exp, receipt, source, actor, options?.shiftId);
    }
    if (
      exp.status !== "PENDING_APPROVAL" ||
      !receipt ||
      receipt.status !== "PENDING" ||
      receipt.approvalStatus !== "APPROVED" ||
      receipt.approvedBy == null ||
      receipt.approvedAt == null ||
      receipt.executedBy != null ||
      receipt.executedAt != null ||
      receipt.cashBucket != null ||
      receipt.shiftId != null ||
      Number(receipt.createdBy) !== Number(exp.createdBy) ||
      Number(receipt.branchId) !== Number(exp.branchId) ||
      receipt.direction !== "OUT" ||
      receipt.paymentMethod !== exp.paymentMethod ||
      !money(receipt.amount).eq(money(exp.amount))
    ) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "أُوقف تنفيذ المصروف لحماية السجل المالي",
          why: "الطلب غير معتمد بانتظار التنفيذ أو أن سند الصرف لا يطابق بياناته",
          doThis: "حدّث الطلب وتحقق من الاعتماد والسند، ثم أعد التنفيذ دون تعديل يدوي للسجل",
        }),
      });
    }

    if (cashBucket != null) {
      await assertCashOutAvailable(tx, {
        branchId: Number(exp.branchId),
        cashBucket,
        shiftId,
        amount: exp.amount,
        operation:
          cashBucket === "DRAWER"
            ? "تنفيذ المصروف من درج الوردية"
            : "تنفيذ المصروف من الخزينة الإدارية",
      });
    }

    const executedAt = new Date();
    await tx
      .update(receipts)
      .set({
        shiftId,
        cashBucket,
        status: "COMPLETED",
        executedBy: actor.userId,
        executedAt,
      })
      .where(
        and(
          eq(receipts.id, Number(exp.receiptId)),
          eq(receipts.status, "PENDING"),
          eq(receipts.approvalStatus, "APPROVED"),
        ),
      );
    await tx
      .update(expenses)
      .set({ shiftId, cashBucket, status: "ACTIVE" })
      .where(
        and(
          eq(expenses.id, expenseId),
          eq(expenses.status, "PENDING_APPROVAL"),
        ),
      );

    const amount = money(exp.amount);
    const postingSourceComponents = cashExpensePostingSourceComponents(
      exp.category,
      exp.paymentMethod,
      amount,
      false,
      cashBucket,
    );
    await postEntry(tx, {
      entryType: "PAYMENT_OUT",
      branchId: Number(exp.branchId),
      receiptId: Number(exp.receiptId),
      amount,
      paymentMethod: exp.paymentMethod,
      postingIntent: cashExpensePostingIntent(
        exp.category,
        exp.paymentMethod,
        amount,
        false,
        cashBucket,
      ),
      postingSourceComponents,
      entryDate: new Date(exp.expenseDate),
      notes: `تنفيذ مصروف (${exp.category})${exp.description?.trim() ? ": " + exp.description.trim() : ""}`,
      createdBy: actor.userId,
    });
    await insertExpenseAudit(
      tx,
      actor,
      expenseId,
      Number(exp.branchId),
      "expense.execute",
      { status: "PENDING_APPROVAL", cashBucket: null },
      {
        status: "ACTIVE",
        cashBucket,
        shiftId,
        executedBy: actor.userId,
        approvedBy: Number(receipt.approvedBy),
      },
    );

    return {
      expenseId,
      receiptId: Number(exp.receiptId),
      status: "ACTIVE" as const,
      cashBucket,
      shiftId,
      approvedBy: Number(receipt.approvedBy),
      executedBy: actor.userId,
      idempotent: false,
    };
  });
}

/** رفض ذريّ بلا صرف ولا قيد؛ يحتفظ بالسجلّ والأثر التدقيقي. */
export async function rejectExpense(
  expenseId: number,
  actor: Actor,
  rejectionReason: string,
) {
  return withTx(async (tx) => {
    const reason = rejectionReason.trim();
    if (reason.length < 3 || reason.length > 1000) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "سبب الرفض إلزامي وواضح (من 3 إلى 1000 حرف)",
      });
    }
    await lockActiveOwner(tx, actor);
    const exp = (
      await tx
        .select()
        .from(expenses)
        .where(eq(expenses.id, expenseId))
        .for("update")
        .limit(1)
    )[0];
    if (!exp)
      throw new TRPCError({ code: "NOT_FOUND", message: "المصروف غير موجود" });
    // **الرفضُ حرّ**: لا `postEntry` ولا `assertCashOutAvailable` ولا مسَّ رصيدٍ — الإيصال
    // يبقى `PENDING` حتى اللحظة فيُقلَب `FAILED/REJECTED` والمصروف `REJECTED` وأثرٌ تدقيقيّ.
    // لا مالٌ خرج ولا أثرٌ قائمٌ يُمحى ⇒ `null`، وهو نفسُ `REJECT_IS_FREE` في كلّ مسارات
    // المشتريات. وأثرُه المقصود: المالكُ الذي أنشأ الطلب يستطيع سحبَه بنفسه بدل جمودٍ
    // مضمونٍ لا مخرجَ منه (لا أحدَ فوقه ليرفض).
    // ⭐ قرار المالك (٣/٩/٢٦): لا اعتماد ثانٍ بعد المالك — التفصيل في voucher/approval.ts.
    // ولأنّ `lockActiveOwner` أعلاه يضمن actor مالكاً نشطاً فعلاً قبل هذه النقطة، فالبوّابة
    // التالية معطَّلةٌ دائماً الآن — أُبقيت نصّاً ميتاً موثَّقاً لا مكتوباً بيدٍ من جديد.
    assertApprover({
      actor: await resolveApprovalActor(tx, actor),
      trigger: null,
      subject: `رفض مصروف #${expenseId}`,
      legacy: () => {
        // القديمُ "لا يجوز لمن أنشأ طلب المصروف أن يرفض طلبه بنفسه" أُلغي عمداً.
      },
    });
    if (exp.status === "REJECTED") {
      const rejectedReceipt =
        exp.receiptId == null
          ? null
          : (
              await tx
                .select({
                  status: receipts.status,
                  approvalStatus: receipts.approvalStatus,
                  approvedBy: receipts.approvedBy,
                })
                .from(receipts)
                .where(eq(receipts.id, Number(exp.receiptId)))
                .for("update")
                .limit(1)
            )[0];
      if (
        !rejectedReceipt ||
        rejectedReceipt.status !== "FAILED" ||
        rejectedReceipt.approvalStatus !== "REJECTED" ||
        rejectedReceipt.approvedBy == null
      ) {
        throw new TRPCError({
          code: "CONFLICT",
          message: "المصروف مرفوض لكن أثر رفضه غير مكتمل ويحتاج مراجعة تدقيقية",
        });
      }
      return {
        expenseId,
        receiptId: exp.receiptId == null ? null : Number(exp.receiptId),
        status: "REJECTED" as const,
        idempotent: true,
      };
    }
    if (exp.status !== "PENDING_APPROVAL" || exp.receiptId == null) {
      throw new TRPCError({
        code: "CONFLICT",
        message: "لا يمكن رفض طلب مصروف غير معلّق",
      });
    }
    const receipt = (
      await tx
        .select()
        .from(receipts)
        .where(eq(receipts.id, Number(exp.receiptId)))
        .for("update")
        .limit(1)
    )[0];
    assertPendingExpenseReceipt(exp, receipt);

    await tx
      .update(receipts)
      .set({
        status: "FAILED",
        approvalStatus: "REJECTED",
        approvedBy: actor.userId,
        approvedAt: new Date(),
      })
      .where(
        and(
          eq(receipts.id, Number(exp.receiptId)),
          eq(receipts.status, "PENDING"),
          eq(receipts.approvalStatus, "PENDING_APPROVAL"),
        ),
      );
    await tx
      .update(expenses)
      .set({ status: "REJECTED" })
      .where(
        and(
          eq(expenses.id, expenseId),
          eq(expenses.status, "PENDING_APPROVAL"),
        ),
      );
    await insertExpenseAudit(
      tx,
      actor,
      expenseId,
      Number(exp.branchId),
      "expense.reject",
      { status: "PENDING_APPROVAL" },
      { status: "REJECTED", rejectedBy: actor.userId, rejectionReason: reason },
    );
    return {
      expenseId,
      receiptId: Number(exp.receiptId),
      status: "REJECTED" as const,
      idempotent: false,
    };
  });
}

type RecognizedSystemExpenseRequest = Extract<
  NonNullable<ReturnType<typeof parseSystemPaymentRequest>>,
  { kind: "PURCHASE_SHIPPING" | "ASSET_MAINTENANCE" }
>;

async function assertSystemExpenseResubmissionChain(
  tx: Tx,
  exp: typeof expenses.$inferSelect,
  receipt: typeof receipts.$inferSelect,
) {
  if (exp.createdBy == null || receipt.createdBy == null) {
    throw new TRPCError({ code: "CONFLICT", message: "منشئ طلب دفع المصروف مفقود" });
  }
  const links = await tx
    .select({ clientRequestId: idempotencyKeys.clientRequestId })
    .from(idempotencyKeys)
    .where(
      and(
        eq(idempotencyKeys.operation, "voucher.create"),
        eq(idempotencyKeys.refId, Number(receipt.id)),
        sql`${idempotencyKeys.clientRequestId} REGEXP ${"^system-expense-resubmit-[1-9][0-9]*-A[1-9][0-9]*$"}`,
      ),
    )
    .for("update")
    .limit(2);
  if (links.length === 0 && Number(exp.createdBy) === Number(receipt.createdBy)) return;
  if (links.length !== 1) {
    throw new TRPCError({
      code: "CONFLICT",
      message: "منشئ طلب دفع المصروف تغيّر بلا سلسلة إعادة تقديم نظامية وحيدة",
    });
  }
  const lineage = parseExpensePaymentResubmitKey(links[0].clientRequestId);
  if (!lineage || lineage.family !== "expense") {
    throw new TRPCError({ code: "CONFLICT", message: "مرجع إعادة تقديم دفع المصروف غير صالح" });
  }
  let parentReceiptId = lineage.rootReceiptId;
  if (lineage.attempt > 1) {
    const [priorKey] = await tx
      .select({ refId: idempotencyKeys.refId })
      .from(idempotencyKeys)
      .where(and(
        eq(idempotencyKeys.operation, "voucher.create"),
        eq(idempotencyKeys.clientRequestId, expensePaymentResubmitKey({
          ...lineage,
          attempt: lineage.attempt - 1,
        })),
      ))
      .for("update")
      .limit(1);
    parentReceiptId = priorKey == null ? 0 : Number(priorKey.refId);
  }
  const descriptionLineage = parseExpensePaymentResubmitDescription(receipt.description);
  if (!Number.isSafeInteger(parentReceiptId) || parentReceiptId <= 0 || parentReceiptId === Number(receipt.id)) {
    throw new TRPCError({ code: "CONFLICT", message: "مرجع إعادة تقديم دفع المصروف غير صالح" });
  }
  const [parent] = await tx
    .select()
    .from(receipts)
    .where(eq(receipts.id, parentReceiptId))
    .for("update")
    .limit(1);
  if (
    !parent ||
    !descriptionLineage ||
    descriptionLineage.attempt !== lineage.attempt ||
    descriptionLineage.priorReceiptId !== parentReceiptId ||
    parent.direction !== "OUT" ||
    parent.status !== "FAILED" ||
    parent.approvalStatus !== "REJECTED" ||
    parent.approvedBy == null ||
    parent.approvedAt == null ||
    parent.createdBy == null ||
    Number(parent.createdBy) !== Number(exp.createdBy) ||
    Number(parent.approvedBy) === Number(parent.createdBy) ||
    parent.signatureHash != null ||
    parent.shiftId != null ||
    parent.cashBucket != null ||
    Number(parent.branchId) !== Number(receipt.branchId) ||
    parent.paymentMethod !== receipt.paymentMethod ||
    !money(parent.amount).eq(money(receipt.amount)) ||
    (parent.referenceNumber ?? null) !== (receipt.referenceNumber ?? null) ||
    (parent.internalNote ?? null) !== (receipt.internalNote ?? null) ||
    (parent.partyType ?? null) !== (receipt.partyType ?? null) ||
    (parent.partyId == null ? null : Number(parent.partyId)) !==
      (receipt.partyId == null ? null : Number(receipt.partyId))
  ) {
    throw new TRPCError({
      code: "CONFLICT",
      message: "سلسلة إعادة تقديم دفع المصروف مفقودة أو لا تطابق الطلب المرفوض",
    });
  }
}

/**
 * Validates the authoritative source behind a recognized system expense, whether
 * its clearing receipt is still unsettled or was genuinely materialized.
 * This is deliberately stricter than trusting the JSON note: the note, source row,
 * expense, receipt and accrual must all describe the same operation.
 */
async function assertRecognizedExpenseSource(
  tx: Tx,
  exp: typeof expenses.$inferSelect,
  receipt: typeof receipts.$inferSelect,
  settlementState: "UNSETTLED" | "MATERIALIZED" = "UNSETTLED",
): Promise<{
  accrualPurchaseOrderId: number | null;
  accrualDedupe: string;
  expenseRole: AccruableExpenseRole;
}> {
  const expectedExpenseCashBucket =
    receipt.paymentMethod === "CASH" ? "TREASURY" : null;
  const unsettledStateIsValid =
    receipt.shiftId == null &&
    receipt.cashBucket == null &&
    (
      (receipt.status === "PENDING" && receipt.approvalStatus === "PENDING_APPROVAL") ||
      (receipt.status === "FAILED" && receipt.approvalStatus === "REJECTED")
    );
  // ⭐ قرار المالك (٣/٩/٢٦): لا اعتماد ثانٍ بعد المالك — الاعتماد الذاتيّ من مالكٍ نشط لسندٍ
  // منظومي (PURCHASE_SHIPPING/ASSET_MAINTENANCE) صار مساراً معتمداً فعلياً (voucher/approval.ts)،
  // فمساواةُ المعتمِد بالمُنشئ لم تعد دليلَ فسادٍ يحجب لاحقاً إلغاءه — أُزيل شرط الاختلاف؛
  // الاكتمال الفعليّ يبقى محروساً بـapprovedBy/approvedAt/بصمة التوقيع أدناه.
  const materializedStateIsValid =
    receipt.status === "COMPLETED" &&
    receipt.approvalStatus === "APPROVED" &&
    receipt.shiftId == null &&
    receipt.cashBucket === expectedExpenseCashBucket &&
    receipt.approvedBy != null &&
    receipt.approvedAt != null &&
    receipt.createdBy != null &&
    receipt.voucherNumber != null &&
    receipt.voucherDate != null &&
    receipt.signatureHash != null;
  if (
    exp.status !== "ACTIVE" ||
    exp.source !== "CASH" ||
    exp.shiftId != null ||
    exp.cashBucket !== expectedExpenseCashBucket ||
    exp.paymentMethod !== receipt.paymentMethod ||
    receipt.direction !== "OUT" ||
    receipt.partyType !== "OTHER" ||
    receipt.partyId != null ||
    receipt.invoiceId != null ||
    receipt.workOrderId != null ||
    receipt.reservationId != null ||
    (exp.referenceNumber ?? null) !== (receipt.referenceNumber ?? null) ||
    (settlementState === "UNSETTLED" ? !unsettledStateIsValid : !materializedStateIsValid)
  ) {
    throw new TRPCError({
      code: "CONFLICT",
      message: "حالة استحقاق المصروف غير المدفوع لا تطابق عقد الإلغاء النظامي",
    });
  }

  if (settlementState === "MATERIALIZED") {
    const expectedSignature = computeSignature({
      id: Number(receipt.id),
      amount: toDbMoney(receipt.amount),
      partyType: "OTHER",
      partyId: null,
      paymentMethod: receipt.paymentMethod,
      voucherDate: String(receipt.voucherDate).slice(0, 10),
      voucherNumber: String(receipt.voucherNumber),
      createdBy: Number(receipt.createdBy),
      approvedBy: Number(receipt.approvedBy),
      branchId: Number(receipt.branchId),
    });
    if (receipt.signatureHash !== expectedSignature) {
      throw new TRPCError({
        code: "CONFLICT",
        message: "بصمة اعتماد دفع المصروف المنفذ مفقودة أو لا تطابق السند",
      });
    }
  }

  const request = parseSystemPaymentRequest(receipt.internalNote) as RecognizedSystemExpenseRequest | null;
  if (request?.kind !== "PURCHASE_SHIPPING" && request?.kind !== "ASSET_MAINTENANCE") {
    throw new TRPCError({
      code: "CONFLICT",
      message: "طلب دفع المصروف غير المنفذ لا يحمل مرجع مصدر نظامياً صالحاً",
    });
  }
  await assertSystemExpenseResubmissionChain(tx, exp, receipt);

  let accrualDedupe: string;
  let expectedPurchaseOrderId: number | null;
  if (request.kind === "PURCHASE_SHIPPING") {
    const expectedPaymentReference =
      receipt.paymentMethod === "CARD"
        ? receipt.cardLastFour
        : receipt.paymentMethod === "TRANSFER" ||
            receipt.paymentMethod === "CHECK"
          ? receipt.checkNumber
          : null;
    if (
      !Number.isSafeInteger(request.purchaseOrderId) ||
      request.purchaseOrderId <= 0 ||
      !/^[0-9a-f]{16}$/i.test(request.requestToken) ||
      typeof request.expectedAmount !== "string" ||
      typeof request.sourceShippingTotal !== "string" ||
      (request.paymentReference ?? null) !==
        (expectedPaymentReference ?? null) ||
      !money(request.expectedAmount).eq(money(exp.amount))
    ) {
      throw new TRPCError({ code: "CONFLICT", message: "بيانات مصدر مصروف الشحن غير صالحة" });
    }
    const [purchaseOrder] = await tx
      .select()
      .from(purchaseOrders)
      .where(eq(purchaseOrders.id, request.purchaseOrderId))
      .for("update")
      .limit(1);
    if (
      !purchaseOrder ||
      Number(purchaseOrder.branchId) !== Number(exp.branchId) ||
      exp.category !== "TRANSPORT" ||
      receipt.referenceNumber !== `SHIP-${purchaseOrder.poNumber}-${request.requestToken}` ||
      !money(purchaseOrder.shippingCost)
        .plus(money(purchaseOrder.customsCost))
        .eq(money(request.sourceShippingTotal))
    ) {
      throw new TRPCError({
        code: "CONFLICT",
        message: "مصدر الشحن أو الفرع أو المبلغ لا يطابق المصروف المعترف به",
      });
    }
    accrualDedupe = `PURCHASE_SHIPPING_ACCRUAL:${request.purchaseOrderId}:${request.requestToken}`;
    expectedPurchaseOrderId = request.purchaseOrderId;
  } else {
    if (
      !Number.isSafeInteger(request.assetId) ||
      request.assetId <= 0 ||
      !Number.isSafeInteger(request.maintenanceId) ||
      request.maintenanceId <= 0
    ) {
      throw new TRPCError({ code: "CONFLICT", message: "بيانات مصدر مصروف الصيانة غير صالحة" });
    }
    const [maintenance] = await tx
      .select()
      .from(assetMaintenance)
      .where(eq(assetMaintenance.id, request.maintenanceId))
      .for("update")
      .limit(1);
    const [asset] = await tx
      .select()
      .from(fixedAssets)
      .where(eq(fixedAssets.id, request.assetId))
      .for("update")
      .limit(1);
    if (
      !maintenance ||
      !asset ||
      Number(maintenance.assetId) !== request.assetId ||
      Number(asset.branchId) !== Number(exp.branchId) ||
      exp.category !== "MAINTENANCE" ||
      receipt.referenceNumber !== `ASSET-MAINT-${request.maintenanceId}` ||
      !money(maintenance.cost).eq(money(exp.amount))
    ) {
      throw new TRPCError({
        code: "CONFLICT",
        message: "سجل الصيانة أو الأصل أو الفرع أو المبلغ لا يطابق المصروف المعترف به",
      });
    }
    accrualDedupe = `ASSET_MAINT_ACCRUAL:${request.maintenanceId}`;
    expectedPurchaseOrderId = null;
  }

  const accruals = await tx
    .select({
      entryType: accountingEntries.entryType,
      branchId: accountingEntries.branchId,
      purchaseOrderId: accountingEntries.purchaseOrderId,
      receiptId: accountingEntries.receiptId,
      amount: accountingEntries.amount,
      postingProfile: accountingEntries.postingProfile,
    })
    .from(accountingEntries)
    .where(eq(accountingEntries.dedupeKey, accrualDedupe))
    .for("update")
    .limit(2);
  const accrual = accruals[0];
  if (
    accruals.length !== 1 ||
    !accrual ||
    accrual.entryType !== "ADJUST" ||
    accrual.receiptId != null ||
    Number(accrual.branchId) !== Number(exp.branchId) ||
    Number(accrual.purchaseOrderId ?? 0) !== Number(expectedPurchaseOrderId ?? 0) ||
    !money(accrual.amount).eq(money(exp.amount)) ||
    (accrual.postingProfile != null &&
      accrual.postingProfile !== "ADJUST_EXPENSE_ACCRUAL")
  ) {
    throw new TRPCError({
      code: "CONFLICT",
      message: "قيد استحقاق المصروف مفقود أو لا يطابق مصدره الحقيقي",
    });
  }
  if (settlementState === "MATERIALIZED") {
    const settlements = await tx
      .select({
        entryType: accountingEntries.entryType,
        branchId: accountingEntries.branchId,
        purchaseOrderId: accountingEntries.purchaseOrderId,
        amount: accountingEntries.amount,
        postingProfile: accountingEntries.postingProfile,
      })
      .from(accountingEntries)
      .where(eq(accountingEntries.receiptId, Number(receipt.id)))
      .for("update")
      .limit(2);
    const settlement = settlements[0];
    if (
      settlements.length !== 1 ||
      !settlement ||
      settlement.entryType !== "PAYMENT_OUT" ||
      Number(settlement.branchId) !== Number(exp.branchId) ||
      Number(settlement.purchaseOrderId ?? 0) !==
        Number(expectedPurchaseOrderId ?? 0) ||
      !money(settlement.amount).eq(money(exp.amount)) ||
      (settlement.postingProfile != null &&
        settlement.postingProfile !==
          "PAYMENT_OUT_ACCRUED_EXPENSE_SETTLEMENT")
    ) {
      throw new TRPCError({
        code: "CONFLICT",
        message: "قيد تسوية المصروف المنفذ مفقود أو لا يطابق الاستحقاق",
      });
    }
  }
  return {
    accrualPurchaseOrderId: expectedPurchaseOrderId,
    accrualDedupe,
    expenseRole: "OPERATING_EXPENSE",
  };
}

/**
 * Cancel an active expense. Only allowed when the linked shift (if any) is still OPEN.
 * Marks the linked ordinary payment receipt REVERSED and records its matching reversal.
 * Accrued shipping/maintenance is deliberately rejected before any cash/receipt write:
 * its canonical source-correction workflow owns recognition reversal and any proven refund.
 */
export async function cancelExpense(expenseId: number, actor: Actor) {
  return withTx(async (tx) => {
    // معاينة غير سلطوية لتحديد mutex النقد ثم ترتيب الأقفال الحاكم:
    // source → receipt → expense. approveVoucher يتبع الترتيب نفسه، فتفشل إعادة
    // التحقق بدلاً من تكوين دورة receipt↔expense عند سباق الإلغاء مع الاعتماد.
    const [expensePreview] = await tx
      .select()
      .from(expenses)
      .where(eq(expenses.id, expenseId))
      .limit(1);
    if (!expensePreview)
      throw new TRPCError({ code: "NOT_FOUND", message: "المصروف غير موجود" });

    const [linkedAccrual] = await tx
      .select({ id: accrualObligations.id, status: accrualObligations.status })
      .from(accrualObligations)
      .where(eq(accrualObligations.expenseId, expenseId))
      .for("update")
      .limit(1);
    if (linkedAccrual) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: "مصروف الشحن/الصيانة المرتبط باستحقاق لا يُلغى من الإلغاء العام؛ استخدم طلب تصحيح المصدر المعتمد",
      });
    }

    let closedExpenseShiftFallbackToTreasury = false;
    if (
      expensePreview.source !== "STOCK" &&
      expensePreview.source !== "DIGITAL" &&
      expensePreview.paymentMethod === "CASH" &&
      (expensePreview.cashBucket === "DRAWER" || expensePreview.cashBucket === "TREASURY")
    ) {
      if (expensePreview.cashBucket === "DRAWER" && expensePreview.shiftId != null) {
        const [previewShift] = await tx
          .select({ status: shifts.status })
          .from(shifts)
          .where(eq(shifts.id, Number(expensePreview.shiftId)))
          .for("update")
          .limit(1);
        if (previewShift?.status === "OPEN") {
          await lockCashSourceForUpdate(tx, {
            branchId: Number(expensePreview.branchId),
            cashBucket: "DRAWER",
            shiftId: Number(expensePreview.shiftId),
          });
        } else {
          closedExpenseShiftFallbackToTreasury = true;
          await lockCashSourceForUpdate(tx, {
            branchId: Number(expensePreview.branchId),
            cashBucket: "TREASURY",
            shiftId: null,
          });
        }
      } else {
        await lockCashSourceForUpdate(tx, {
          branchId: Number(expensePreview.branchId),
          cashBucket: expensePreview.cashBucket,
          shiftId: expensePreview.shiftId != null ? Number(expensePreview.shiftId) : null,
        });
      }
    }

    const linkedReceipt = expensePreview.receiptId != null
      ? (await tx
          .select()
          .from(receipts)
          .where(eq(receipts.id, Number(expensePreview.receiptId)))
          .for("update")
          .limit(1))[0] ?? null
      : null;
    const exp = (
      await tx
        .select()
        .from(expenses)
        .where(eq(expenses.id, expenseId))
        .for("update")
        .limit(1)
    )[0];
    if (!exp)
      throw new TRPCError({ code: "NOT_FOUND", message: "المصروف غير موجود" });
    if (
      Number(exp.branchId) !== Number(expensePreview.branchId) ||
      Number(exp.receiptId ?? 0) !== Number(expensePreview.receiptId ?? 0) ||
      Number(exp.shiftId ?? 0) !== Number(expensePreview.shiftId ?? 0) ||
      exp.cashBucket !== expensePreview.cashBucket ||
      exp.paymentMethod !== expensePreview.paymentMethod ||
      !money(exp.amount).eq(money(expensePreview.amount))
    ) {
      throw new TRPCError({ code: "CONFLICT", message: "تغيّر مصدر دفع المصروف أثناء الإلغاء — أعد المحاولة" });
    }
    if (exp.status !== "ACTIVE")
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "المصروف ملغى بالفعل",
      });

    // عزل عبر-فرعي: admin يمرّ؛ غيره يجب أن يكون من فرع المصروف نفسه (نمط جذري ٢).
    // role يُمرَّر من الموجّه؛ نقرأه من قاعدة البيانات احتياطاً إن غاب.
    const role =
      actor.role ??
      (
        await tx
          .select({ role: users.role })
          .from(users)
          .where(eq(users.id, actor.userId))
          .limit(1)
      )[0]?.role ??
      "";
    if (role !== "admin" && Number(actor.branchId) !== Number(exp.branchId)) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: "لا تستطيع إلغاء مصروف لفرع آخر",
      });
    }

    // SOD-05 (فصل المهام، قرار المالك ٢٠/٦): مُنشئ المصروف لا يُلغيه بنفسه (يلزم مدير آخر) — يَسدّ
    // تلاعب «إنشاء مصروف ثم إلغاؤه» لإخفاء حركة نقد. الأدمن مستثنى (سلطة عليا للتصحيح الإداري).
    if (
      role !== "admin" &&
      exp.createdBy != null &&
      Number(exp.createdBy) === actor.userId
    ) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message:
          "لا يجوز إلغاء مصروف أنشأته بنفسك — يلزم مدير آخر (فصل المهام).",
      });
    }

    // قفل الفترة (تدقيق ١٧/٧): الإلغاء يقلب الحالة إلى CANCELLED فيختفي المصروف من P&L لشهره (الفلتر
    // ACTIVE بتاريخ expenseDate). لو كان المصروف مؤرَّخاً داخل فترة مُقفَلة تتغيّر أرقامها بأثر رجعي.
    // نرفض ونطلب فتح الفترة أوّلاً. expenseDate عمود DATE (drizzle string / mysql2 Date وقت التشغيل).
    const lock = await getActiveLock(tx);
    if (lock) {
      const expDay = exp.expenseDate
        ? new Date(exp.expenseDate).toISOString().slice(0, 10)
        : "";
      if (expDay && expDay <= lock.cutoffDate) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: `الفترة المالية مُقفَلة حتى ${lock.cutoffDate} — لا يمكن إلغاء مصروف مؤرَّخ داخلها. يلزم فتح الفترة أوّلاً (admin).`,
        });
      }
    }

    let originalShiftClosed = closedExpenseShiftFallbackToTreasury;
    if (exp.shiftId && !originalShiftClosed) {
      const s = (
        await tx
          .select({ status: shifts.status })
          .from(shifts)
          .where(eq(shifts.id, Number(exp.shiftId)))
          .for("update")
          .limit(1)
      )[0];
      if (s && s.status !== "OPEN") {
        originalShiftClosed = true;
      }
    }

    // production-slice: إلغاء صرف مخزون (نثرية/تلف) ⇒ إعادة المخزون + قيد معكوس، بلا صندوق/receipt.
    if (exp.source === "STOCK") {
      const items = await tx
        .select()
        .from(expenseStockItems)
        .where(eq(expenseStockItems.expenseId, expenseId));
      items.sort((a: any, b: any) => Number(a.variantId) - Number(b.variantId));
      const variantIds = Array.from(new Set(items.map((item) => Number(item.variantId))));
      const scope = await lockEconomicInventoryScope(tx, variantIds);
      const consignmentIds = new Set<number>();
      for (const id of variantIds) {
        const variant = await readEconomicVariant(tx, scope, id);
        if (variant.product.isConsignment) consignmentIds.add(id);
      }
      for (const it of items) {
        const movement = {
          economicScope: scope,
          variantId: Number(it.variantId),
          branchId: Number(exp.branchId),
          baseQuantity: Number(it.baseQuantity),
          historicalValue: it.lineCost,
          movementType: "IN" as const,
          referenceType: "EXPENSE_CANCEL",
          referenceId: expenseId,
          documentNumber: (exp.referenceNumber?.trim() || `EXP-${expenseId}`).slice(0, 100),
          createdBy: actor.userId,
        };
        // Consignment cost is the consignor's share, not our owned WAVG.
        if (consignmentIds.has(Number(it.variantId))) await applyMovement(tx, movement);
        else await applyValuedInboundMovement(tx, movement);
      }
      await tx
        .update(expenses)
        .set({ status: "CANCELLED" })
        .where(eq(expenses.id, expenseId));
      const reason = exp.stockReason === "WASTAGE" ? "WASTAGE" : "INTERNAL_USE";
      const absStockAmount = round2(money(exp.amount).abs());
      const internalUseRole = expenseRole(exp.category as ExpenseCategory);
      const stockSourceComponents: PostingSourceComponents | undefined =
        reason === "WASTAGE"
          ? undefined
          : {
              roleDebits: { INVENTORY: absStockAmount },
              roleCredits: { [internalUseRole]: absStockAmount },
            };
      await postEntry(tx, {
        entryType: reason,
        branchId: Number(exp.branchId),
        cost: money(exp.amount).neg(),
        amount: money(exp.amount).neg(),
        revenue: money(0),
        profit: round2(money(exp.amount)),
        postingIntent: createPostingIntent(
          reason === "WASTAGE" ? "WASTAGE_INVENTORY" : "INTERNAL_USE_INVENTORY",
          reason,
          signedPostingLines(
            reason === "WASTAGE" ? "LOSSES" : internalUseRole,
            "INVENTORY",
            money(exp.amount).neg(),
          ),
          stockSourceComponents,
        ),
        postingSourceComponents: stockSourceComponents,
        dedupeKey: null,
        notes: `إلغاء ${reason === "WASTAGE" ? "تلف" : "نثرية"} #${expenseId}`,
        createdBy: actor.userId,
      });
      return { expenseId, status: "CANCELLED" };
    }

    if (exp.source === "DIGITAL") {
      await reverseDigitalNonSaleTx(tx, {
        kind: "EXPENSE",
        documentKey: `EXPENSE_DIGITAL:${expenseId}`,
        documentLabel: `نثرية رقمية #${expenseId}`,
        branchId: Number(exp.branchId),
        reason: "إلغاء مصروف نثرية بطاقات رقمية",
        actor,
      });
      await tx
        .update(expenses)
        .set({ status: "CANCELLED" })
        .where(eq(expenses.id, expenseId));
      const absDigitalAmount = round2(money(exp.amount).abs());
      if (absDigitalAmount.gt(0)) {
        const internalUseRole = expenseRole(exp.category as ExpenseCategory);
        const digitalRevComponents: PostingSourceComponents = {
          roleDebits: { INVENTORY: absDigitalAmount },
          roleCredits: { [internalUseRole]: absDigitalAmount },
        };
        await postEntry(tx, {
          entryType: "INTERNAL_USE",
          branchId: Number(exp.branchId),
          cost: money(exp.amount).neg(),
          amount: money(exp.amount).neg(),
          revenue: money(0),
          profit: round2(money(exp.amount)),
          postingIntent: createPostingIntent(
            "INTERNAL_USE_INVENTORY",
            "INTERNAL_USE",
            signedPostingLines(internalUseRole, "INVENTORY", money(exp.amount).neg()),
            digitalRevComponents,
          ),
          postingSourceComponents: digitalRevComponents,
          dedupeKey: null,
          notes: `إلغاء نثرية بطاقات رقمية #${expenseId}`,
          createdBy: actor.userId,
        });
      }
      await insertExpenseAudit(
        tx,
        actor,
        expenseId,
        Number(exp.branchId),
        "expense.cancel.digital",
        { status: "ACTIVE", amount: exp.amount },
        { status: "CANCELLED" },
      );
      return { expenseId, status: "CANCELLED" };
    }

    if (!linkedReceipt || exp.receiptId == null) {
      throw new TRPCError({
        code: "CONFLICT",
        message: "المصروف المالي بلا سند دفع مرتبط — أوقف الإلغاء وراجع التدقيق",
      });
    }
    if (
      linkedReceipt.direction !== "OUT" ||
      Number(linkedReceipt.branchId) !== Number(exp.branchId) ||
      linkedReceipt.paymentMethod !== exp.paymentMethod ||
      !money(linkedReceipt.amount).eq(money(exp.amount))
    ) {
      throw new TRPCError({ code: "CONFLICT", message: "سند دفع المصروف لا يطابق سجل المصروف" });
    }

    const cashWasMaterialized =
      linkedReceipt.status === "COMPLETED" &&
      linkedReceipt.approvalStatus === "APPROVED";
    if (linkedReceipt.approvalStatus === "APPROVED" && !cashWasMaterialized) {
      throw new TRPCError({
        code: "CONFLICT",
        message: "سند المصروف معتمد لكنه ليس حركة مكتملة قابلة للعكس",
      });
    }

    // A forged COMPLETED+APPROVED pair must not turn an unsettled system expense
    // into a materialized one.  Recognize the reserved system shape even when its
    // JSON/reference was damaged, then require both the approval signature and the
    // authoritative source before either status changes.
    const parsedSystemRequest = parseSystemPaymentRequest(linkedReceipt.internalNote);
    const recognizedSystemExpenseCandidate =
      parsedSystemRequest?.kind === "PURCHASE_SHIPPING" ||
      parsedSystemRequest?.kind === "ASSET_MAINTENANCE" ||
      linkedReceipt.internalNote?.startsWith("@SYSTEM_PAYMENT_REQUEST:") === true ||
      (
        linkedReceipt.voucherNumber != null &&
        exp.cashBucket === "TREASURY" &&
        (exp.category === "TRANSPORT" || exp.category === "MAINTENANCE")
      ) ||
      /^SHIP-.+-[0-9a-f]{16}$/i.test(linkedReceipt.referenceNumber ?? "") ||
      /^ASSET-MAINT-[1-9][0-9]*$/.test(linkedReceipt.referenceNumber ?? "");
    let recognizedSource: Awaited<
      ReturnType<typeof assertRecognizedExpenseSource>
    > | null = null;
    let unsettledSource: Awaited<
      ReturnType<typeof assertRecognizedExpenseSource>
    > | null = null;
    if (cashWasMaterialized) {
      if (recognizedSystemExpenseCandidate) {
        recognizedSource = await assertRecognizedExpenseSource(
          tx,
          exp,
          linkedReceipt,
          "MATERIALIZED",
        );
      }
    } else {
      unsettledSource = await assertRecognizedExpenseSource(tx, exp, linkedReceipt);
    }

    await tx
      .update(expenses)
      .set({ status: "CANCELLED" })
      .where(eq(expenses.id, expenseId));
    await tx
      .update(receipts)
      .set({ status: "REVERSED" })
      .where(eq(receipts.id, Number(exp.receiptId)));

    // مصروف الشحن/الصيانة يُعترف به قبل الدفع، وإيصاله المعلّق/المرفوض لم يمس
    // النقد. إلغاؤه يعكس قيد الاستحقاق فقط، ولا يخلق قبضاً وهمياً في الخزينة.
    if (unsettledSource) {
      const [accrual] = await tx
        .select({
          entryType: accountingEntries.entryType,
          branchId: accountingEntries.branchId,
          purchaseOrderId: accountingEntries.purchaseOrderId,
          receiptId: accountingEntries.receiptId,
          amount: accountingEntries.amount,
        })
        .from(accountingEntries)
        .where(eq(accountingEntries.dedupeKey, unsettledSource.accrualDedupe))
        .for("update")
        .limit(1);
      if (
        !accrual ||
        accrual.entryType !== "ADJUST" ||
        accrual.receiptId != null ||
        Number(accrual.branchId) !== Number(exp.branchId) ||
        !money(accrual.amount).eq(money(exp.amount))
      ) {
        throw new TRPCError({ code: "CONFLICT", message: "قيد استحقاق المصروف مفقود أو لا يطابق الطلب" });
      }
      const reversal = expenseAccrualReversal(
        unsettledSource.expenseRole,
        money(exp.amount),
      );
      await postEntry(tx, {
        entryType: "ADJUST",
        branchId: Number(exp.branchId),
        purchaseOrderId: unsettledSource.accrualPurchaseOrderId,
        amount: money(exp.amount).neg(),
        postingIntent: reversal.intent,
        postingSourceComponents: reversal.sourceComponents,
        entryDate: new Date(exp.expenseDate),
        dedupeKey: `EXPENSE_ACCRUAL_CANCEL:${expenseId}`,
        notes: `عكس استحقاق مصروف غير مدفوع #${expenseId}`,
        createdBy: actor.userId,
      });
      return { expenseId, status: "CANCELLED" as const };
    }

    if (
      linkedReceipt.cashBucket !== exp.cashBucket ||
      Number(linkedReceipt.shiftId ?? 0) !== Number(exp.shiftId ?? 0)
    ) {
      throw new TRPCError({ code: "CONFLICT", message: "مصدر النقد المنفذ لا يطابق المصروف" });
    }

    // Compensating IN-receipt so cash totals nullify cleanly.
    // إذا أُغلقت وردية الدرج الأصلية وانتقل نقدها للخزينة، يُوجَّه إيصال العكس إلى TREASURY دون تعديل shiftId التاريخي للمصروف.
    const origCashBucket =
      (exp as { cashBucket?: "DRAWER" | "TREASURY" | null }).cashBucket ?? null;
    const reversalCashBucket: "DRAWER" | "TREASURY" | null =
      exp.paymentMethod === "CASH" &&
      (originalShiftClosed || origCashBucket === "TREASURY")
        ? "TREASURY"
        : origCashBucket;
    const reversalShiftId: number | null =
      originalShiftClosed || reversalCashBucket === "TREASURY"
        ? null
        : (exp.shiftId ?? null);
    const compRes = await tx.insert(receipts).values({
      invoiceId: null,
      branchId: Number(exp.branchId),
      shiftId: reversalShiftId,
      cashBucket: reversalCashBucket,
      direction: "IN",
      amount: toDbMoney(exp.amount),
      paymentMethod: exp.paymentMethod,
      status: "COMPLETED",
      approvalStatus: "APPROVED",
      referenceNumber: `CANCEL-EXP-${expenseId}`,
      internalNote: `EXPENSE_CANCEL_REVERSAL:${expenseId}:${Number(exp.receiptId)}`,
      createdBy: actor.userId,
      executedBy: actor.userId,
      executedAt: new Date(),
    });
    const compReceiptId = extractInsertId(compRes);

    // G5 (١٩/٦/٢٦): قيد PAYMENT_IN بدل ADJUST (موجب) — متّسق مع نمط cancelVoucher
    // ويُغلق انحرافاً في cashReconcile الذي يتجاهل ADJUST عند حساب الرصيد من القيود.
    if (recognizedSource) {
      const assetRole = paymentAssetRole(
        exp.paymentMethod,
        reversalCashBucket,
        "OUT",
      );
      const settlementReversal = expenseAccrualSettlement(
        assetRole,
        money(exp.amount).neg(),
      );
      await postEntry(tx, {
        entryType: "PAYMENT_OUT",
        branchId: Number(exp.branchId),
        receiptId: compReceiptId,
        purchaseOrderId: recognizedSource.accrualPurchaseOrderId,
        amount: money(exp.amount).neg(),
        paymentMethod: exp.paymentMethod,
        postingIntent: settlementReversal.intent,
        postingSourceComponents: settlementReversal.sourceComponents,
        dedupeKey: `EXPENSE_SETTLEMENT_CANCEL:${expenseId}`,
        notes: `عكس تسوية مصروف مستحق #${expenseId}`,
        createdBy: actor.userId,
      });
      const recognitionReversal = expenseAccrualReversal(
        recognizedSource.expenseRole,
        money(exp.amount),
      );
      await postEntry(tx, {
        entryType: "ADJUST",
        branchId: Number(exp.branchId),
        purchaseOrderId: recognizedSource.accrualPurchaseOrderId,
        amount: money(exp.amount).neg(),
        postingIntent: recognitionReversal.intent,
        postingSourceComponents: recognitionReversal.sourceComponents,
        entryDate: new Date(exp.expenseDate),
        dedupeKey: `EXPENSE_ACCRUAL_CANCEL:${expenseId}`,
        notes: `عكس استحقاق مصروف مدفوع #${expenseId}`,
        createdBy: actor.userId,
      });
      return { expenseId, status: "CANCELLED" as const };
    }
    const postingSourceComponents = cashExpensePostingSourceComponents(
      exp.category,
      exp.paymentMethod,
      money(exp.amount),
      true,
      reversalCashBucket,
    );
    await postEntry(tx, {
      entryType: "PAYMENT_IN",
      branchId: Number(exp.branchId),
      receiptId: compReceiptId,
      amount: money(exp.amount),
      paymentMethod: exp.paymentMethod,
      postingIntent: cashExpensePostingIntent(
        exp.category,
        exp.paymentMethod,
        money(exp.amount),
        true,
        reversalCashBucket,
      ),
      postingSourceComponents,
      notes: `إلغاء مصروف #${expenseId}`,
      createdBy: actor.userId,
    });

    return { expenseId, status: "CANCELLED" };
  });
}

export interface ListExpensesInput {
  auditFocus?: "DESCRIPTION" | "PAYEE" | "SOURCE" | "DRAWER";
  auditOnly?: boolean;
  branchId?: number;
  /** الدلو المحاسبيّ (فلترة خشنة، تشمل كل الفئات التابعة له). */
  category?: ExpenseCategory;
  /** الفئة المُدارة بعينها (فلترة دقيقة — «وقود» وحده لا كل «مواصلات/شحن»). */
  expenseCategoryId?: number;
  status?: "PENDING_APPROVAL" | "ACTIVE" | "REJECTED" | "CANCELLED";
  from?: string; // YYYY-MM-DD
  to?: string;
  /** بحث نصّي خادمي: البيان/المرجع/المستفيد (أعمدة expenses فقط ⇒ بلا join في المجاميع). */
  q?: string;
  /** طريقة الدفع (مطابقة يوم البطاقات مع كشف جهاز الدفع ونحوها). */
  paymentMethod?: ExpensePaymentMethod;
  /** مصدر الصرف: نقدي أو صرف من المخزون بالكلفة (نثرية/تلف). */
  source?: ExpenseSource;
  /** التصنيف التشغيلي الصادق لمصدر التمويل. */
  fundingKind?: Exclude<ExpenseFundingKind, "UNKNOWN">;
  /** منفّذ التسجيل — يُقيَّده الراوتر بمالك السجل لغير المرتفعين. */
  createdBy?: number | null;
  /** وردية/درج محدد. */
  shiftId?: number;
  /** مبلغ مطابق تماماً (decimal 15,2). */
  amount?: string;
  /** حماية عرض الكلفة عند الاستعلام من مستخدم بلا صلاحية purchaseCost. */
  canSeeCost?: boolean;
  limit?: number;
  /** إزاحة للتصفّح/التصدير الشامل (fetchAllPaged) — totals تبقى على كامل المطابق. */
  offset?: number;
  // S3 (٣٠/٦): cursor (id) لـkeyset — يَتجاوز COUNT/SUM الكامل في الـtotals.
  cursor?: number;
}

const expenseCreator = alias(users, "expenseCreator");
const expenseShiftOwner = alias(users, "expenseShiftOwner");
const expenseReceiptCreator = alias(users, "expenseReceiptCreator");
const expenseReceiptApprover = alias(users, "expenseReceiptApprover");
const expenseReceiptExecutor = alias(users, "expenseReceiptExecutor");
const expenseAuditActor = alias(users, "expenseAuditActor");

const SYSTEM_PAYMENT_REQUEST_PREFIX = "@SYSTEM_PAYMENT_REQUEST:";
const systemRequestJsonSql = sql`CASE
  WHEN LEFT(COALESCE(${receipts.internalNote}, ''), CHAR_LENGTH(${SYSTEM_PAYMENT_REQUEST_PREFIX})) = ${SYSTEM_PAYMENT_REQUEST_PREFIX}
    AND JSON_VALID(SUBSTRING(${receipts.internalNote}, CHAR_LENGTH(${SYSTEM_PAYMENT_REQUEST_PREFIX}) + 1))
  THEN SUBSTRING(${receipts.internalNote}, CHAR_LENGTH(${SYSTEM_PAYMENT_REQUEST_PREFIX}) + 1)
  ELSE '{}'
END`;
const systemRequestKindSql = sql`JSON_UNQUOTE(JSON_EXTRACT(${systemRequestJsonSql}, '$.kind'))`;
const systemAccrualDedupeSql = sql`CASE
  WHEN ${systemRequestKindSql} = 'PURCHASE_SHIPPING' THEN CONCAT(
    'PURCHASE_SHIPPING_ACCRUAL:',
    JSON_UNQUOTE(JSON_EXTRACT(${systemRequestJsonSql}, '$.purchaseOrderId')),
    ':',
    JSON_UNQUOTE(JSON_EXTRACT(${systemRequestJsonSql}, '$.requestToken'))
  )
  WHEN ${systemRequestKindSql} = 'ASSET_MAINTENANCE' THEN CONCAT(
    'ASSET_MAINT_ACCRUAL:',
    JSON_UNQUOTE(JSON_EXTRACT(${systemRequestJsonSql}, '$.maintenanceId'))
  )
  ELSE NULL
END`;

const systemRequestPurchaseOrderIdSql = sql`CAST(JSON_UNQUOTE(JSON_EXTRACT(${systemRequestJsonSql}, '$.purchaseOrderId')) AS UNSIGNED)`;
const systemRequestMaintenanceIdSql = sql`CAST(JSON_UNQUOTE(JSON_EXTRACT(${systemRequestJsonSql}, '$.maintenanceId')) AS UNSIGNED)`;
const systemRequestAssetIdSql = sql`CAST(JSON_UNQUOTE(JSON_EXTRACT(${systemRequestJsonSql}, '$.assetId')) AS UNSIGNED)`;
const systemRequestTokenSql = sql`JSON_UNQUOTE(JSON_EXTRACT(${systemRequestJsonSql}, '$.requestToken'))`;
const systemRequestExpectedAmountSql = sql`JSON_UNQUOTE(JSON_EXTRACT(${systemRequestJsonSql}, '$.expectedAmount'))`;
const systemRequestShippingTotalSql = sql`JSON_UNQUOTE(JSON_EXTRACT(${systemRequestJsonSql}, '$.sourceShippingTotal'))`;

/** A different creator is legitimate only when this receipt is the exact child of a rejected system request. */
const systemExpenseResubmissionChainSql = sql`(
  (
    SELECT COUNT(*)
    FROM idempotencyKeys AS expenseResubmitLinkCount
    WHERE expenseResubmitLinkCount.operation = 'voucher.create'
      AND expenseResubmitLinkCount.clientRequestId REGEXP '^system-expense-resubmit-[1-9][0-9]*-A[1-9][0-9]*$'
      AND expenseResubmitLinkCount.refId = ${receipts.id}
  ) = 1
  AND EXISTS (
  SELECT 1
  FROM idempotencyKeys AS expenseResubmitLink
  INNER JOIN receipts AS expenseResubmitRoot
    ON expenseResubmitRoot.id = CAST(SUBSTRING_INDEX(
      SUBSTRING(expenseResubmitLink.clientRequestId, CHAR_LENGTH('system-expense-resubmit-') + 1),
      '-A',
      1
    ) AS UNSIGNED)
  LEFT JOIN idempotencyKeys AS expenseResubmitPriorLink
    ON CAST(SUBSTRING_INDEX(expenseResubmitLink.clientRequestId, '-A', -1) AS UNSIGNED) > 1
    AND expenseResubmitPriorLink.operation = 'voucher.create'
    AND expenseResubmitPriorLink.clientRequestId = CONCAT(
      'system-expense-resubmit-',
      expenseResubmitRoot.id,
      '-A',
      CAST(SUBSTRING_INDEX(expenseResubmitLink.clientRequestId, '-A', -1) AS UNSIGNED) - 1
    )
  INNER JOIN receipts AS expenseResubmitParent
    ON expenseResubmitParent.id = CASE
      WHEN CAST(SUBSTRING_INDEX(expenseResubmitLink.clientRequestId, '-A', -1) AS UNSIGNED) = 1
        THEN expenseResubmitRoot.id
      ELSE expenseResubmitPriorLink.refId
    END
  WHERE expenseResubmitLink.operation = 'voucher.create'
    AND expenseResubmitLink.refId = ${receipts.id}
    AND expenseResubmitLink.clientRequestId REGEXP '^system-expense-resubmit-[1-9][0-9]*-A[1-9][0-9]*$'
    AND expenseResubmitParent.id <> ${receipts.id}
    AND expenseResubmitRoot.createdBy = ${expenses.createdBy}
    AND expenseResubmitParent.direction = 'OUT'
    AND expenseResubmitParent.receiptStatus = 'FAILED'
    AND expenseResubmitParent.receiptApprovalStatus = 'REJECTED'
    AND expenseResubmitParent.approvedBy IS NOT NULL
    AND expenseResubmitParent.approvedAt IS NOT NULL
    AND expenseResubmitParent.createdBy IS NOT NULL
    AND expenseResubmitParent.approvedBy <> expenseResubmitParent.createdBy
    AND expenseResubmitParent.signatureHash IS NULL
    AND expenseResubmitParent.shiftId IS NULL
    AND expenseResubmitParent.cashBucket IS NULL
    AND (expenseResubmitParent.branchId <=> ${receipts.branchId})
    AND (expenseResubmitParent.amount <=> ${receipts.amount})
    AND (expenseResubmitParent.paymentMethod <=> ${receipts.paymentMethod})
    AND (expenseResubmitParent.referenceNumber <=> ${receipts.referenceNumber})
    AND (expenseResubmitParent.internalNote <=> ${receipts.internalNote})
    AND (expenseResubmitParent.voucherPartyType <=> ${receipts.partyType})
    AND (expenseResubmitParent.partyId <=> ${receipts.partyId})
    AND ${receipts.description} REGEXP CONCAT(
      '(^| — )المحاولة A',
      CAST(SUBSTRING_INDEX(expenseResubmitLink.clientRequestId, '-A', -1) AS UNSIGNED),
      ' بعد السند #',
      expenseResubmitParent.id,
      ': .{5,}$'
    )
  )
)`;

/** The JSON request is accepted only when its authoritative source still matches. */
const recognizedSystemExpenseSourceSql = sql`(
  (
    ${expenses.category} = 'TRANSPORT'
    AND ${systemRequestKindSql} = 'PURCHASE_SHIPPING'
    AND JSON_TYPE(JSON_EXTRACT(${systemRequestJsonSql}, '$.purchaseOrderId')) = 'INTEGER'
    AND ${systemRequestPurchaseOrderIdSql} > 0
    AND JSON_TYPE(JSON_EXTRACT(${systemRequestJsonSql}, '$.requestToken')) = 'STRING'
    AND BINARY ${systemRequestTokenSql} REGEXP '^[0-9A-Fa-f]{16}$'
    AND JSON_TYPE(JSON_EXTRACT(${systemRequestJsonSql}, '$.expectedAmount')) = 'STRING'
    AND ${systemRequestExpectedAmountSql} REGEXP '^[0-9]+([.][0-9]{1,2})?$'
    AND CAST(${systemRequestExpectedAmountSql} AS DECIMAL(15, 2)) <=> ${expenses.amount}
    AND JSON_TYPE(JSON_EXTRACT(${systemRequestJsonSql}, '$.sourceShippingTotal')) = 'STRING'
    AND ${systemRequestShippingTotalSql} REGEXP '^[0-9]+([.][0-9]{1,2})?$'
    AND EXISTS (
      SELECT 1
      FROM purchaseOrders AS recognizedPurchaseOrder
      WHERE recognizedPurchaseOrder.id = ${systemRequestPurchaseOrderIdSql}
        AND (recognizedPurchaseOrder.branchId <=> ${expenses.branchId})
        AND ${receipts.referenceNumber} = CONCAT(
          'SHIP-', recognizedPurchaseOrder.poNumber, '-', ${systemRequestTokenSql}
        )
        AND (
          recognizedPurchaseOrder.shippingCost + recognizedPurchaseOrder.customsCost
          <=> CAST(${systemRequestShippingTotalSql} AS DECIMAL(15, 2))
        )
    )
  )
  OR
  (
    ${expenses.category} = 'MAINTENANCE'
    AND ${systemRequestKindSql} = 'ASSET_MAINTENANCE'
    AND JSON_TYPE(JSON_EXTRACT(${systemRequestJsonSql}, '$.maintenanceId')) = 'INTEGER'
    AND JSON_TYPE(JSON_EXTRACT(${systemRequestJsonSql}, '$.assetId')) = 'INTEGER'
    AND ${systemRequestMaintenanceIdSql} > 0
    AND ${systemRequestAssetIdSql} > 0
    AND ${receipts.referenceNumber} = CONCAT('ASSET-MAINT-', ${systemRequestMaintenanceIdSql})
    AND EXISTS (
      SELECT 1
      FROM assetMaintenance AS recognizedMaintenance
      INNER JOIN fixedAssets AS recognizedAsset
        ON recognizedAsset.id = recognizedMaintenance.assetId
      WHERE recognizedMaintenance.id = ${systemRequestMaintenanceIdSql}
        AND recognizedMaintenance.assetId = ${systemRequestAssetIdSql}
        AND (recognizedAsset.branchId <=> ${expenses.branchId})
        AND (recognizedMaintenance.cost <=> ${expenses.amount})
    )
  )
)`;

/**
 * عقد واحد لحالة «اعترفنا بالمصروف ولم ندفعه ثم ألغيناه».
 * لا يكفي كون السند PENDING/REJECTED: يلزم طلب نظامي من نوع الشحن/الصيانة،
 * وقيد الاستحقاق الأصلي، وعكسه الكامل. يُعاد استعمال هذا التعبير في صفوف
 * القائمة وفي مجاميع التدقيق حتى لا تنحرف دلالتا TypeScript وSQL عن بعضهما.
 */
const recognizedUnsettledCancellationSql = sql`COALESCE((
  ${expenses.status} = 'CANCELLED'
  AND ${expenses.source} = 'CASH'
  AND ${expenses.shiftId} IS NULL
  AND (
    (${expenses.paymentMethod} = 'CASH' AND ${expenses.cashBucket} = 'TREASURY')
    OR (${expenses.paymentMethod} <> 'CASH' AND ${expenses.cashBucket} IS NULL)
  )
  AND ${expenses.createdBy} IS NOT NULL
  AND ${receipts.createdBy} IS NOT NULL
  AND ${receipts.id} IS NOT NULL
  AND ${receipts.direction} = 'OUT'
  AND ${receipts.partyType} = 'OTHER'
  AND ${receipts.partyId} IS NULL
  AND ${receipts.invoiceId} IS NULL
  AND ${receipts.workOrderId} IS NULL
  AND ${receipts.reservationId} IS NULL
  AND ${receipts.status} = 'REVERSED'
  AND ${receipts.approvalStatus} IN ('PENDING_APPROVAL', 'REJECTED')
  AND ${receipts.shiftId} IS NULL
  AND ${receipts.cashBucket} IS NULL
  AND (${expenses.amount} <=> ${receipts.amount})
  AND (${expenses.branchId} <=> ${receipts.branchId})
  AND (${expenses.paymentMethod} <=> ${receipts.paymentMethod})
  AND (
    (${expenses.createdBy} <=> ${receipts.createdBy})
    OR ${systemExpenseResubmissionChainSql}
  )
  AND (${expenses.referenceNumber} <=> ${receipts.referenceNumber})
  AND (
    (
      ${expenses.category} = 'TRANSPORT'
      AND ${systemRequestKindSql} = 'PURCHASE_SHIPPING'
      AND ${receipts.referenceNumber} LIKE 'SHIP-%'
      AND RIGHT(
        ${receipts.referenceNumber},
        CHAR_LENGTH(JSON_UNQUOTE(JSON_EXTRACT(${systemRequestJsonSql}, '$.requestToken')))
      ) = JSON_UNQUOTE(JSON_EXTRACT(${systemRequestJsonSql}, '$.requestToken'))
      AND CAST(
        JSON_UNQUOTE(JSON_EXTRACT(${systemRequestJsonSql}, '$.expectedAmount'))
        AS DECIMAL(15, 2)
      ) <=> ${expenses.amount}
    )
    OR (
      ${expenses.category} = 'MAINTENANCE'
      AND ${systemRequestKindSql} = 'ASSET_MAINTENANCE'
      AND ${receipts.referenceNumber} = CONCAT(
        'ASSET-MAINT-',
        JSON_UNQUOTE(JSON_EXTRACT(${systemRequestJsonSql}, '$.maintenanceId'))
      )
    )
  )
  AND ${recognizedSystemExpenseSourceSql}
  AND EXISTS (
    SELECT 1
    FROM accountingEntries AS recognizedAccrual
    WHERE recognizedAccrual.entryType = 'ADJUST'
      AND recognizedAccrual.receiptId IS NULL
      AND (recognizedAccrual.branchId <=> ${expenses.branchId})
      AND (recognizedAccrual.amount <=> ${expenses.amount})
      AND recognizedAccrual.dedupeKey = ${systemAccrualDedupeSql}
      AND (
        (${systemRequestKindSql} = 'PURCHASE_SHIPPING'
          AND recognizedAccrual.purchaseOrderId = ${systemRequestPurchaseOrderIdSql})
        OR (${systemRequestKindSql} = 'ASSET_MAINTENANCE'
          AND recognizedAccrual.purchaseOrderId IS NULL)
      )
  )
  AND EXISTS (
    SELECT 1
    FROM accountingEntries AS recognizedAccrualReversal
    WHERE recognizedAccrualReversal.entryType = 'ADJUST'
      AND recognizedAccrualReversal.receiptId IS NULL
      AND (recognizedAccrualReversal.branchId <=> ${expenses.branchId})
      AND recognizedAccrualReversal.amount = -${expenses.amount}
      AND recognizedAccrualReversal.dedupeKey = CONCAT('EXPENSE_ACCRUAL_CANCEL:', ${expenses.id})
      AND (
        (${systemRequestKindSql} = 'PURCHASE_SHIPPING'
          AND recognizedAccrualReversal.purchaseOrderId = ${systemRequestPurchaseOrderIdSql})
        OR (${systemRequestKindSql} = 'ASSET_MAINTENANCE'
          AND recognizedAccrualReversal.purchaseOrderId IS NULL)
      )
  )
), FALSE)`;

/** Keep row warnings and aggregate counters on the same immutable refund proof. */
const recognizedRefundedCancellationSql = sql`COALESCE((
  ${expenses.status} = 'CANCELLED' AND ${receipts.status} = 'COMPLETED'
  AND EXISTS (
    SELECT 1 FROM accrualObligations AS refundedObligation
    INNER JOIN accrualObligationEvents AS refundEvent
      ON refundEvent.obligationId = refundedObligation.id AND refundEvent.eventType = 'SETTLEMENT_REVERSED'
    INNER JOIN receipts AS refundReceipt ON refundReceipt.id = refundEvent.receiptId
    INNER JOIN accountingEntries AS refundEntry ON refundEntry.id = refundEvent.accountingEntryId
    WHERE refundedObligation.expenseId = ${expenses.id}
      AND refundedObligation.status = 'RECOGNITION_REVERSED'
      AND refundedObligation.branchId = ${expenses.branchId}
      AND refundedObligation.recognizedAmount = ${expenses.amount}
      AND refundReceipt.id <> ${receipts.id} AND refundReceipt.direction = 'IN'
      AND refundReceipt.receiptStatus = 'COMPLETED' AND refundReceipt.receiptApprovalStatus = 'APPROVED'
      AND refundReceipt.branchId = ${expenses.branchId} AND refundReceipt.amount = ${expenses.amount}
      AND refundEntry.entryType = 'PAYMENT_OUT' AND refundEntry.amount = -${expenses.amount}
      AND refundEntry.receiptId = refundReceipt.id AND refundEntry.branchId = ${expenses.branchId}
      AND EXISTS (
        SELECT 1 FROM accrualObligationEvents AS originalPayment
        INNER JOIN accountingEntries AS originalPaymentEntry ON originalPaymentEntry.id = originalPayment.accountingEntryId
        WHERE originalPayment.obligationId = refundedObligation.id AND originalPayment.eventType = 'PAYMENT_SETTLED'
          AND originalPayment.receiptId = ${receipts.id} AND originalPaymentEntry.receiptId = ${receipts.id}
          AND originalPaymentEntry.entryType = 'PAYMENT_OUT' AND originalPaymentEntry.amount = ${expenses.amount}
          AND originalPaymentEntry.branchId = ${expenses.branchId}
      )
      AND EXISTS (
        SELECT 1 FROM accrualObligationEvents AS recognitionReversal
        INNER JOIN accountingEntries AS recognitionReversalEntry ON recognitionReversalEntry.id = recognitionReversal.accountingEntryId
        WHERE recognitionReversal.obligationId = refundedObligation.id AND recognitionReversal.eventType = 'RECOGNITION_REVERSED'
          AND recognitionReversalEntry.entryType = 'ADJUST' AND recognitionReversalEntry.receiptId IS NULL
          AND recognitionReversalEntry.amount = -${expenses.amount} AND recognitionReversalEntry.branchId = ${expenses.branchId}
      )
  )
), FALSE)`;

const missingPayeeSql = sql`(
  ${expenses.source} <> 'DIGITAL'
  AND TRIM(COALESCE(${expenses.payee}, '')) = ''
  AND NOT (
    ${recognizedUnsettledCancellationSql}
    AND TRIM(COALESCE(${receipts.counterpartyName}, '')) <> ''
  )
)`;

// The audit filter and the visible trace must inspect the same latest evidence event.
const accrualRecognitionEntrySql = sql<number | null>`(
  SELECT aoe.accountingEntryId FROM accrualObligationEvents aoe
  WHERE aoe.obligationId = ${accrualObligations.id} AND aoe.eventType = 'RECOGNIZED'
  ORDER BY aoe.id DESC LIMIT 1
)`;
const accrualSettlementEntrySql = sql<number | null>`(
  SELECT aoe.accountingEntryId FROM accrualObligationEvents aoe
  WHERE aoe.obligationId = ${accrualObligations.id} AND aoe.eventType IN ('PAYMENT_SETTLED', 'SETTLEMENT_REVERSED')
  ORDER BY aoe.id DESC LIMIT 1
)`;
const accrualSettlementReceiptSql = sql<number | null>`(
  SELECT aoe.receiptId FROM accrualObligationEvents aoe
  WHERE aoe.obligationId = ${accrualObligations.id} AND aoe.eventType IN ('PAYMENT_SETTLED', 'SETTLEMENT_REVERSED')
  ORDER BY aoe.id DESC LIMIT 1
)`;

function expenseDetailedSelect(db: NonNullable<ReturnType<typeof getDb>>) {
  return db
    .select({
      id: expenses.id,
      branchId: expenses.branchId,
      branchName: branches.name,
      branchCode: branches.code,
      expenseDate: expenses.expenseDate,
      category: expenses.category,
      // الفئة المُدارة (0203): اسمٌ تشغيليّ دقيق يُعرض بجانب الدلو المحاسبيّ. NULL للسجلّات
      // التي سبقت الهجرة ولم تُردَم — الشاشة تعرض الدلو وحده عندها كما كانت تماماً.
      expenseCategoryId: expenses.expenseCategoryId,
      expenseCategoryName: expenseCategories.name,
      amount: expenses.amount,
      paymentMethod: expenses.paymentMethod,
      cashBucket: expenses.cashBucket,
      source: expenses.source,
      stockReason: expenses.stockReason,
      description: expenses.description,
      referenceNumber: expenses.referenceNumber,
      payee: expenses.payee,
      costCenter: expenses.costCenter,
      isRecurring: expenses.isRecurring,
      recurringFrequency: expenses.recurringFrequency,
      status: expenses.status,
      shiftId: expenses.shiftId,
      receiptId: expenses.receiptId,
      createdBy: expenses.createdBy,
      createdByName: expenseCreator.name,
      createdByRole: expenseCreator.role,
      createdAt: expenses.createdAt,
      updatedAt: expenses.updatedAt,

      shiftOwnerId: shifts.userId,
      shiftOwnerName: expenseShiftOwner.name,
      shiftOwnerRole: expenseShiftOwner.role,
      shiftType: shifts.shiftType,
      shiftStatus: shifts.status,
      shiftOpenedAt: shifts.openedAt,
      shiftClosedAt: shifts.closedAt,

      linkedReceiptId: receipts.id,
      receiptBranchId: receipts.branchId,
      receiptDirection: receipts.direction,
      receiptAmount: receipts.amount,
      receiptPaymentMethod: receipts.paymentMethod,
      receiptCashBucket: receipts.cashBucket,
      receiptShiftId: receipts.shiftId,
      receiptStatus: receipts.status,
      receiptReferenceNumber: receipts.referenceNumber,
      receiptCreatedBy: receipts.createdBy,
      receiptCreatedByName: expenseReceiptCreator.name,
      receiptCreatedByRole: expenseReceiptCreator.role,
      receiptCreatedAt: receipts.createdAt,
      receiptCounterpartyName: receipts.counterpartyName,
      receiptApprovalStatus: receipts.approvalStatus,
      receiptApprovedBy: receipts.approvedBy,
      receiptApprovedByName: expenseReceiptApprover.name,
      receiptApprovedByRole: expenseReceiptApprover.role,
      receiptApprovedAt: receipts.approvedAt,
      receiptExecutedBy: receipts.executedBy,
      receiptExecutedByName: expenseReceiptExecutor.name,
      receiptExecutedByRole: expenseReceiptExecutor.role,
      receiptExecutedAt: receipts.executedAt,
      accrualObligationId: accrualObligations.id,
      accrualKind: accrualObligations.kind,
      settlementStatus: accrualObligations.status,
      accrualBeneficiaryType: accrualObligations.beneficiaryType,
      accrualBeneficiarySupplierId: accrualObligations.beneficiarySupplierId,
      accrualBeneficiaryName: accrualObligations.beneficiaryName,
      accrualEvidenceReference: accrualObligations.evidenceReference,
      accrualPurchaseOrderId: accrualObligations.purchaseOrderId,
      accrualAssetId: accrualObligations.assetId,
      accrualMaintenanceId: accrualObligations.maintenanceId,
      recognitionAccountingEntryId: accrualRecognitionEntrySql,
      settlementAccountingEntryId: accrualSettlementEntrySql,
      settlementReceiptId: accrualSettlementReceiptSql,
      recognizedUnsettledCancellation: sql<number>`CASE WHEN ${recognizedUnsettledCancellationSql} THEN 1 ELSE 0 END`,
      recognizedRefundedCancellation: sql<number>`CASE WHEN ${recognizedRefundedCancellationSql} THEN 1 ELSE 0 END`,
    })
    .from(expenses)
    .leftJoin(branches, eq(expenses.branchId, branches.id))
    .leftJoin(
      expenseCategories,
      eq(expenses.expenseCategoryId, expenseCategories.id),
    )
    .leftJoin(expenseCreator, eq(expenses.createdBy, expenseCreator.id))
    .leftJoin(shifts, eq(expenses.shiftId, shifts.id))
    .leftJoin(accrualObligations, eq(accrualObligations.expenseId, expenses.id))
    .leftJoin(expenseShiftOwner, eq(shifts.userId, expenseShiftOwner.id))
    .leftJoin(receipts, eq(expenses.receiptId, receipts.id))
    .leftJoin(
      expenseReceiptCreator,
      eq(receipts.createdBy, expenseReceiptCreator.id),
    )
    .leftJoin(
      expenseReceiptApprover,
      eq(receipts.approvedBy, expenseReceiptApprover.id),
    )
    .leftJoin(
      expenseReceiptExecutor,
      eq(receipts.executedBy, expenseReceiptExecutor.id),
    );
}

function fundingKindOf(row: {
  source: string;
  paymentMethod: string;
  cashBucket: "DRAWER" | "TREASURY" | null;
  settlementStatus?: string | null;
}): ExpenseFundingKind {
  if (row.source === "ACCRUAL") {
    return row.settlementStatus === "PAID" ? "ACCRUED_PAID" : "ACCRUED_UNPAID";
  }
  if (row.source === "STOCK") return "STOCK";
  if (row.source === "DIGITAL") return "DIGITAL";
  if (row.paymentMethod !== "CASH") return "NON_CASH";
  if (row.cashBucket === "DRAWER") return "DRAWER";
  if (row.cashBucket === "TREASURY") return "TREASURY";
  return "UNKNOWN";
}

function nullableId(value: unknown): number | null {
  return value == null ? null : Number(value);
}

function integrityWarningsOf(row: any): string[] {
  const warnings: string[] = [];
  const fundingKind = fundingKindOf(row);
  const recognizedUnsettledCancellation =
    Number(row.recognizedUnsettledCancellation ?? 0) === 1;
  if (!row.description?.trim()) warnings.push("DESCRIPTION_MISSING");
  if (
    row.source !== "STOCK" &&
    row.source !== "DIGITAL" &&
    !row.payee?.trim() &&
    !(recognizedUnsettledCancellation && row.receiptCounterpartyName?.trim())
  )
    warnings.push("PAYEE_MISSING");
  if (row.source === "STOCK" || row.source === "DIGITAL") {
    if (row.receiptId != null || row.linkedReceiptId != null)
      warnings.push("STOCK_HAS_RECEIPT");
    if (row.shiftId != null || row.cashBucket != null)
      warnings.push("STOCK_HAS_CASH_LOCATION");
    return warnings;
  }
  if (row.source === "ACCRUAL") {
    if (row.paymentMethod !== "ACCRUAL") warnings.push("ACCRUAL_PAYMENT_METHOD_MISMATCH");
    if (row.receiptId != null || row.linkedReceiptId != null) warnings.push("ACCRUAL_HAS_DIRECT_RECEIPT");
    if (row.shiftId != null || row.cashBucket != null) warnings.push("ACCRUAL_HAS_CASH_LOCATION");
    if (row.accrualObligationId == null) warnings.push("ACCRUAL_OBLIGATION_MISSING");
    if (row.recognitionAccountingEntryId == null) warnings.push("ACCRUAL_RECOGNITION_ENTRY_MISSING");
    if (["PAID", "REFUND_PENDING", "REFUNDED"].includes(row.settlementStatus ?? "")) {
      if (row.settlementReceiptId == null || row.settlementAccountingEntryId == null) {
        warnings.push("ACCRUAL_SETTLEMENT_TRACE_MISSING");
      }
    } else if (
      ["ACCRUED_UNPAID", "PAYMENT_PENDING", "PAYABLE_UNSETTLED", "CORRECTION_PENDING"].includes(row.settlementStatus ?? "") &&
      (row.settlementReceiptId != null || row.settlementAccountingEntryId != null)
    ) {
      warnings.push("UNPAID_ACCRUAL_HAS_SETTLEMENT_EFFECT");
    }
    return warnings;
  }

  if (row.receiptId == null || row.linkedReceiptId == null) {
    warnings.push("RECEIPT_MISSING");
  } else if (recognizedUnsettledCancellation) {
    // كل الفروق المقصودة (TREASURY مقابل clearing بلا cashBucket، وعدم الاعتماد)
    // مشمولة في العقد SQL أعلاه؛ لا تُعفَ الحالة إذا فُقد/عُبث أي قيد منه.
    return warnings;
  } else {
    if (row.receiptDirection !== "OUT")
      warnings.push("RECEIPT_DIRECTION_MISMATCH");
    if (!money(row.amount).eq(money(row.receiptAmount)))
      warnings.push("RECEIPT_AMOUNT_MISMATCH");
    if (nullableId(row.branchId) !== nullableId(row.receiptBranchId)) {
      warnings.push("RECEIPT_BRANCH_MISMATCH");
    }
    if (nullableId(row.shiftId) !== nullableId(row.receiptShiftId))
      warnings.push("RECEIPT_SHIFT_MISMATCH");
    if (row.paymentMethod !== row.receiptPaymentMethod)
      warnings.push("RECEIPT_PAYMENT_METHOD_MISMATCH");
    if ((row.cashBucket ?? null) !== (row.receiptCashBucket ?? null))
      warnings.push("RECEIPT_CASH_BUCKET_MISMATCH");
    // منشئ الطلب ثابت؛ منفذ التسليم محفوظ في executedBy ولا يطمس المنشئ.
    if (nullableId(row.createdBy) !== nullableId(row.receiptCreatedBy))
      warnings.push("RECEIPT_CREATOR_MISMATCH");
    if (row.status === "PENDING_APPROVAL") {
      if (
        row.receiptStatus !== "PENDING" ||
        !["PENDING_APPROVAL", "APPROVED"].includes(
          row.receiptApprovalStatus ?? "",
        ) ||
        (row.receiptApprovalStatus === "APPROVED" &&
          (row.receiptApprovedBy == null || row.receiptApprovedAt == null)) ||
        row.receiptExecutedBy != null ||
        row.receiptExecutedAt != null
      )
        warnings.push("PENDING_RECEIPT_MISMATCH");
    } else if (row.status === "REJECTED") {
      if (
        row.receiptStatus !== "FAILED" ||
        row.receiptApprovalStatus !== "REJECTED"
      )
        warnings.push("REJECTED_RECEIPT_MISMATCH");
    } else {
      if (row.status === "ACTIVE" && row.receiptStatus !== "COMPLETED")
        warnings.push("RECEIPT_STATUS_MISMATCH");
      // Governed refunds preserve the original completed OUT. Their separate
      // settlement reversal and recognition reversal cancel the expense.
      const refundedAccrual = Number(row.recognizedRefundedCancellation ?? 0) === 1;
      if (row.status === "CANCELLED" && row.receiptStatus !== "REVERSED" && !refundedAccrual)
        warnings.push("RECEIPT_STATUS_MISMATCH");
      if (row.receiptApprovalStatus !== "APPROVED")
        warnings.push("RECEIPT_NOT_APPROVED");
    }
  }

  if (
    fundingKind === "UNKNOWN" &&
    row.status !== "PENDING_APPROVAL" &&
    row.status !== "REJECTED"
  )
    warnings.push("CASH_FUNDING_UNKNOWN");
  if (
    (row.status === "PENDING_APPROVAL" || row.status === "REJECTED") &&
    (row.shiftId != null || row.cashBucket != null)
  )
    warnings.push("UNEXECUTED_HAS_CASH_LOCATION");
  if (row.cashBucket === "DRAWER" && row.shiftId == null)
    warnings.push("DRAWER_WITHOUT_SHIFT");
  if (row.cashBucket === "TREASURY" && row.shiftId != null)
    warnings.push("TREASURY_WITH_SHIFT");
  if (row.paymentMethod !== "CASH" && row.cashBucket != null)
    warnings.push("NON_CASH_HAS_CASH_BUCKET");
  return warnings;
}

function enrichExpenseRow<T extends Record<string, any>>(row: T) {
  const fundingKind = fundingKindOf(row as any);
  const integrityWarnings = integrityWarningsOf(row);
  const obligationBacked = row.source === "ACCRUAL";
  return {
    ...row,
    // The recognition source never points at a replaceable payment request.
    // Expose the material settlement and the immutable source evidence as
    // explicit report/trace fields while preserving expense.receiptId=null.
    linkedReceiptId: obligationBacked
      ? row.settlementReceiptId ?? null
      : row.linkedReceiptId ?? null,
    beneficiaryName: obligationBacked
      ? row.accrualBeneficiaryName ?? null
      : row.receiptCounterpartyName ?? row.payee ?? null,
    evidenceReference: obligationBacked
      ? row.accrualEvidenceReference ?? null
      : row.referenceNumber ?? null,
    approvalStatus: row.receiptApprovalStatus ?? null,
    approvedBy: row.receiptApprovedBy ?? null,
    approvedByName: row.receiptApprovedByName ?? null,
    approvedAt: row.receiptApprovedAt ?? null,
    executedBy: row.receiptExecutedBy ?? null,
    executedByName: row.receiptExecutedByName ?? null,
    executedAt: row.receiptExecutedAt ?? null,
    workflowStatus:
      row.status === "PENDING_APPROVAL" &&
      row.receiptStatus === "PENDING" &&
      row.receiptApprovalStatus === "APPROVED"
        ? "APPROVED_AWAITING_EXECUTION"
        : row.status,
    fundingKind,
    integrityWarnings,
    needsAudit: integrityWarnings.length > 0,
  };
}

function buildExpenseConditions(input: ListExpensesInput) {
  const conds = [] as any[];
  if (input.auditFocus === "DESCRIPTION") conds.push(sql`TRIM(COALESCE(${expenses.description}, '')) = ''`);
  else if (input.auditFocus === "PAYEE") conds.push(missingPayeeSql);
  else if (input.auditFocus === "SOURCE") conds.push(financialIntegritySql);
  else if (input.auditFocus === "DRAWER") conds.push(sql`${expenses.cashBucket} = 'DRAWER' AND (${expenses.shiftId} IS NULL OR ${expenses.receiptId} IS NULL)`);
  else if (input.auditOnly) conds.push(needsAuditSql);
  if (input.branchId) conds.push(eq(expenses.branchId, input.branchId));
  if (input.createdBy != null)
    conds.push(eq(expenses.createdBy, input.createdBy));
  if (input.shiftId) conds.push(eq(expenses.shiftId, input.shiftId));
  if (input.category) conds.push(eq(expenses.category, input.category));
  if (input.expenseCategoryId)
    conds.push(eq(expenses.expenseCategoryId, input.expenseCategoryId));
  if (input.status) conds.push(eq(expenses.status, input.status));
  if (input.paymentMethod)
    conds.push(eq(expenses.paymentMethod, input.paymentMethod));
  if (input.source) conds.push(eq(expenses.source, input.source));
  if (input.amount != null) conds.push(eq(expenses.amount, input.amount));
  if (input.fundingKind === "STOCK") conds.push(eq(expenses.source, "STOCK"));
  if (input.fundingKind === "DIGITAL") conds.push(eq(expenses.source, "DIGITAL"));
  if (input.fundingKind === "ACCRUED_UNPAID") {
    conds.push(eq(expenses.source, "ACCRUAL"));
    conds.push(sql`${accrualObligations.status} <> 'PAID'`);
  }
  if (input.fundingKind === "ACCRUED_PAID") {
    conds.push(eq(expenses.source, "ACCRUAL"));
    conds.push(eq(accrualObligations.status, "PAID"));
  }
  if (input.fundingKind === "NON_CASH") {
    conds.push(
      and(eq(expenses.source, "CASH"), ne(expenses.paymentMethod, "CASH")),
    );
  }
  if (input.fundingKind === "DRAWER") {
    conds.push(
      and(
        eq(expenses.source, "CASH"),
        eq(expenses.paymentMethod, "CASH"),
        eq(expenses.cashBucket, "DRAWER"),
      ),
    );
  }
  if (input.fundingKind === "TREASURY") {
    conds.push(
      and(
        eq(expenses.source, "CASH"),
        eq(expenses.paymentMethod, "CASH"),
        eq(expenses.cashBucket, "TREASURY"),
      ),
    );
  }
  if (input.from)
    conds.push(gte(expenses.expenseDate, localDayStart(input.from)));
  if (input.to) conds.push(lte(expenses.expenseDate, localDayStart(input.to)));
  if (input.q) {
    const pat = `%${escLike(input.q.trim())}%`;
    conds.push(
      or(
        sql`${expenses.description} LIKE ${pat} ESCAPE '!'`,
        sql`${expenses.referenceNumber} LIKE ${pat} ESCAPE '!'`,
        sql`${expenses.payee} LIKE ${pat} ESCAPE '!'`,
        sql`CAST(${expenses.amount} AS CHAR) LIKE ${pat} ESCAPE '!'`,
      ),
    );
  }
  return conds;
}

const financialIntegritySql = sql`(
  NOT ${recognizedUnsettledCancellationSql}
  AND (
    (${expenses.source} = 'ACCRUAL' AND (
      ${expenses.paymentMethod} <> 'ACCRUAL'
      OR ${expenses.receiptId} IS NOT NULL
      OR ${expenses.shiftId} IS NOT NULL
      OR ${expenses.cashBucket} IS NOT NULL
      OR ${accrualObligations.id} IS NULL
      OR ${accrualRecognitionEntrySql} IS NULL
      OR (${accrualObligations.status} IN ('PAID', 'REFUND_PENDING', 'REFUNDED')
        AND (${accrualSettlementReceiptSql} IS NULL OR ${accrualSettlementEntrySql} IS NULL))
      OR (${accrualObligations.status} IN ('ACCRUED_UNPAID', 'PAYMENT_PENDING', 'PAYABLE_UNSETTLED', 'CORRECTION_PENDING')
        AND (${accrualSettlementReceiptSql} IS NOT NULL OR ${accrualSettlementEntrySql} IS NOT NULL))
    ))
    OR
    (${expenses.source} IN ('STOCK', 'DIGITAL') AND (${expenses.receiptId} IS NOT NULL OR ${expenses.shiftId} IS NOT NULL OR ${expenses.cashBucket} IS NOT NULL))
    OR
    (${expenses.source} NOT IN ('STOCK','DIGITAL','ACCRUAL') AND (
    ${expenses.receiptId} IS NULL OR ${receipts.id} IS NULL
    OR ${receipts.direction} <> 'OUT'
    OR NOT (${expenses.amount} <=> ${receipts.amount})
    OR NOT (${expenses.branchId} <=> ${receipts.branchId})
    OR NOT (${expenses.shiftId} <=> ${receipts.shiftId})
    OR NOT (${expenses.paymentMethod} <=> ${receipts.paymentMethod})
    OR NOT (${expenses.cashBucket} <=> ${receipts.cashBucket})
    OR NOT (${expenses.createdBy} <=> ${receipts.createdBy})
    OR (${expenses.status} = 'PENDING_APPROVAL' AND (
      ${receipts.status} <> 'PENDING'
      OR ${receipts.approvalStatus} NOT IN ('PENDING_APPROVAL', 'APPROVED')
      OR (${receipts.approvalStatus} = 'APPROVED' AND (
        ${receipts.approvedBy} IS NULL OR ${receipts.approvedAt} IS NULL
      ))
      OR ${receipts.executedBy} IS NOT NULL OR ${receipts.executedAt} IS NOT NULL
      OR ${expenses.shiftId} IS NOT NULL OR ${expenses.cashBucket} IS NOT NULL
    ))
    OR (${expenses.status} = 'REJECTED' AND (
      ${receipts.status} <> 'FAILED'
      OR ${receipts.approvalStatus} <> 'REJECTED'
      OR ${expenses.shiftId} IS NOT NULL OR ${expenses.cashBucket} IS NOT NULL
    ))
    OR (${expenses.status} = 'ACTIVE' AND (
      ${receipts.status} <> 'COMPLETED'
      OR ${receipts.approvalStatus} <> 'APPROVED'
    ))
    OR (${expenses.status} = 'CANCELLED' AND (
      (${receipts.status} <> 'REVERSED' AND NOT ${recognizedRefundedCancellationSql})
      OR ${receipts.approvalStatus} <> 'APPROVED'
    ))
    OR (${expenses.cashBucket} = 'DRAWER' AND ${expenses.shiftId} IS NULL)
    OR (${expenses.status} NOT IN ('PENDING_APPROVAL', 'REJECTED') AND ${expenses.paymentMethod} = 'CASH' AND ${expenses.cashBucket} IS NULL)
    OR (${expenses.cashBucket} = 'TREASURY' AND ${expenses.shiftId} IS NOT NULL)
    OR (${expenses.paymentMethod} <> 'CASH' AND ${expenses.cashBucket} IS NOT NULL)
    ))
  )
)`;

const needsAuditSql = sql`(
  TRIM(COALESCE(${expenses.description}, '')) = ''
  OR ${missingPayeeSql}
  OR ${financialIntegritySql}
)`;

export async function listExpenses(input: ListExpensesInput = {}) {
  const db = getDb();
  const emptyTotals = {
    active: "0.00",
    pendingApproval: "0.00",
    rejected: "0.00",
    drawer: "0.00",
    treasury: "0.00",
    nonCash: "0.00",
    stock: "0.00",
    accruedUnpaid: "0.00",
    accruedPaid: "0.00",
    cancelled: "0.00",
    unknown: "0.00",
    needsAudit: 0,
    missingDescription: 0,
    missingPayee: 0,
    sourceMismatch: 0,
    drawerMismatch: 0,
    count: 0,
  };
  if (!db)
    return {
      rows: [],
      totals: emptyTotals,
      hasMore: false,
      nextCursor: null as number | null,
    };
  const conds = buildExpenseConditions(input);
  // /simplify ٣٠/٦: paginateKeyset + Promise.all (rows + totals بالتَوازي — يَقطع زمن الجدار).
  const baseWhere = conds.length ? and(...conds) : undefined;
  const [pageResult, totalsRow] = await Promise.all([
    paginateKeyset({
      cursor: input.cursor,
      limit: input.limit,
      offset: input.offset,
      defaultLimit: 200,
      idCol: expenses.id,
      baseConds: conds,
      runQuery: (where, lim, off) =>
        expenseDetailedSelect(db)
          .where(where)
          .orderBy(desc(expenses.id))
          .limit(lim)
          .offset(off),
    }),
    // المجاميع المالية على كامل المطابق (لا تَستفيد من keyset) — تُشغَّل بالتَوازي.
    db
      .select({
        active: sql<string>`COALESCE(SUM(CASE WHEN ${expenses.status} = 'ACTIVE' THEN ${expenses.amount} ELSE 0 END), 0)`,
        activeVisibleCost: sql<string>`COALESCE(SUM(CASE WHEN ${expenses.status} = 'ACTIVE' AND ${expenses.source} NOT IN ('STOCK','DIGITAL') THEN ${expenses.amount} ELSE 0 END), 0)`,
        pendingApproval: sql<string>`COALESCE(SUM(CASE WHEN ${expenses.status} = 'PENDING_APPROVAL' THEN ${expenses.amount} ELSE 0 END), 0)`,
        pendingApprovalVisibleCost: sql<string>`COALESCE(SUM(CASE WHEN ${expenses.status} = 'PENDING_APPROVAL' AND ${expenses.source} NOT IN ('STOCK','DIGITAL') THEN ${expenses.amount} ELSE 0 END), 0)`,
        rejected: sql<string>`COALESCE(SUM(CASE WHEN ${expenses.status} = 'REJECTED' THEN ${expenses.amount} ELSE 0 END), 0)`,
        rejectedVisibleCost: sql<string>`COALESCE(SUM(CASE WHEN ${expenses.status} = 'REJECTED' AND ${expenses.source} NOT IN ('STOCK','DIGITAL') THEN ${expenses.amount} ELSE 0 END), 0)`,
        drawer: sql<string>`COALESCE(SUM(CASE WHEN ${expenses.status} = 'ACTIVE' AND ${expenses.source} NOT IN ('STOCK','DIGITAL') AND ${expenses.paymentMethod} = 'CASH' AND ${expenses.cashBucket} = 'DRAWER' THEN ${expenses.amount} ELSE 0 END), 0)`,
        treasury: sql<string>`COALESCE(SUM(CASE WHEN ${expenses.status} = 'ACTIVE' AND ${expenses.source} NOT IN ('STOCK','DIGITAL') AND ${expenses.paymentMethod} = 'CASH' AND ${expenses.cashBucket} = 'TREASURY' THEN ${expenses.amount} ELSE 0 END), 0)`,
        nonCash: sql<string>`COALESCE(SUM(CASE WHEN ${expenses.status} = 'ACTIVE' AND ${expenses.source} NOT IN ('STOCK','DIGITAL','ACCRUAL') AND ${expenses.paymentMethod} <> 'CASH' THEN ${expenses.amount} ELSE 0 END), 0)`,
        stock: sql<string>`COALESCE(SUM(CASE WHEN ${expenses.status} = 'ACTIVE' AND ${expenses.source} = 'STOCK' THEN ${expenses.amount} ELSE 0 END), 0)`,
        digital: sql<string>`COALESCE(SUM(CASE WHEN ${expenses.status} = 'ACTIVE' AND ${expenses.source} = 'DIGITAL' THEN ${expenses.amount} ELSE 0 END), 0)`,
        accruedUnpaid: sql<string>`COALESCE(SUM(CASE WHEN ${expenses.status} = 'ACTIVE' AND ${expenses.source} = 'ACCRUAL' AND ${accrualObligations.status} <> 'PAID' THEN ${expenses.amount} ELSE 0 END), 0)`,
        accruedPaid: sql<string>`COALESCE(SUM(CASE WHEN ${expenses.status} = 'ACTIVE' AND ${expenses.source} = 'ACCRUAL' AND ${accrualObligations.status} = 'PAID' THEN ${expenses.amount} ELSE 0 END), 0)`,
        cancelled: sql<string>`COALESCE(SUM(CASE WHEN ${expenses.status} = 'CANCELLED' THEN ${expenses.amount} ELSE 0 END), 0)`,
        cancelledVisibleCost: sql<string>`COALESCE(SUM(CASE WHEN ${expenses.status} = 'CANCELLED' AND ${expenses.source} NOT IN ('STOCK','DIGITAL') THEN ${expenses.amount} ELSE 0 END), 0)`,
        unknown: sql<string>`COALESCE(SUM(CASE WHEN ${expenses.status} = 'ACTIVE' AND ${expenses.source} NOT IN ('STOCK','DIGITAL','ACCRUAL') AND ${expenses.paymentMethod} = 'CASH' AND ${expenses.cashBucket} IS NULL THEN ${expenses.amount} ELSE 0 END), 0)`,
        needsAudit: sql<number>`COALESCE(SUM(CASE WHEN ${needsAuditSql} THEN 1 ELSE 0 END), 0)`,
        missingDescription: sql<number>`COALESCE(SUM(CASE WHEN TRIM(COALESCE(${expenses.description}, '')) = '' THEN 1 ELSE 0 END), 0)`,
        missingPayee: sql<number>`COALESCE(SUM(CASE WHEN ${missingPayeeSql} THEN 1 ELSE 0 END), 0)`,
        sourceMismatch: sql<number>`COALESCE(SUM(CASE WHEN ${financialIntegritySql} THEN 1 ELSE 0 END), 0)`,
        drawerMismatch: sql<number>`COALESCE(SUM(CASE WHEN ${expenses.cashBucket} = 'DRAWER' AND (${expenses.shiftId} IS NULL OR ${expenses.receiptId} IS NULL) THEN 1 ELSE 0 END), 0)`,
        count: sql<number>`COUNT(*)`,
      })
      .from(expenses)
      .leftJoin(receipts, eq(expenses.receiptId, receipts.id))
      .leftJoin(accrualObligations, eq(accrualObligations.expenseId, expenses.id))
      .where(baseWhere)
      .then((rows) => rows[0]),
  ]);

  const hideCost = input.canSeeCost === false;
  const enrichedRows = pageResult.rows.map((rawRow) => {
    const r = enrichExpenseRow(rawRow);
    if (hideCost && (r.source === "DIGITAL" || r.source === "STOCK")) {
      return { ...r, amount: "0.00" };
    }
    return r;
  });
  const stockExpenseIds = enrichedRows
    .filter((r) => r.source === "STOCK" || r.source === "DIGITAL")
    .map((r) => Number(r.id))
    .filter((id) => id > 0);

  const stockItemMap = new Map<number, ProvenanceSubItem[]>();
  if (stockExpenseIds.length > 0) {
    const stockRows = await db
      .select({
        expenseId: expenseStockItems.expenseId,
        id: expenseStockItems.id,
        name: products.name,
        quantity: expenseStockItems.quantity,
        unitCost: expenseStockItems.unitCost,
        lineCost: expenseStockItems.lineCost,
      })
      .from(expenseStockItems)
      .leftJoin(productVariants, eq(productVariants.id, expenseStockItems.variantId))
      .leftJoin(products, eq(products.id, productVariants.productId))
      .where(inArray(expenseStockItems.expenseId, stockExpenseIds));

    for (const it of stockRows) {
      const expId = Number(it.expenseId);
      const list = stockItemMap.get(expId) ?? [];
      list.push({
        id: it.id,
        label: it.name || "مادة مخزنية مستهلكة",
        amount: hideCost ? "0.00" : toDbMoney(money(it.lineCost ?? 0)),
        quantity: it.quantity != null ? Number(it.quantity) : undefined,
        unitPrice: hideCost
          ? undefined
          : it.unitCost != null
            ? toDbMoney(money(it.unitCost))
            : undefined,
        type: "stock_item",
      });
      stockItemMap.set(expId, list);
    }
  }

  const rowsWithProvenance = enrichedRows.map((row) => {
    const rowAmount = toDbMoney(money(row.amount ?? 0));
    const expStockItems = stockItemMap.get(Number(row.id));

    let subItems: ProvenanceSubItem[] = [];
    if (expStockItems && expStockItems.length > 0) {
      const stockSum = expStockItems.reduce((acc, it) => acc.plus(money(it.amount)), money(0));
      if (stockSum.sub(money(rowAmount)).abs().lte(0.005)) {
        subItems = expStockItems;
      } else {
        subItems = [
          {
            id: `stock-exp-${row.id}`,
            label: "مصروف مواد مخزنية مستهلكة",
            amount: rowAmount,
            note: `إجمالي بنود المواد (${expStockItems.length} صنف): ${toDbMoney(stockSum)} د.ع`,
          },
        ];
      }
    } else {
      subItems = [
        {
          id: `exp-${row.id}`,
          label: row.description
            ? String(row.description)
            : (row.expenseCategoryName || row.category || "مصروف تشغيلي"),
          amount: rowAmount,
          category: row.expenseCategoryName || row.category,
          type: "item",
        },
      ];
    }

    const docRefs: ProvenanceDocumentRef[] = [];
    const refNum = row.receiptReferenceNumber || row.referenceNumber;
    if (refNum) {
      docRefs.push({
        docType: "voucher",
        docNumber: String(refNum),
        date: row.expenseDate instanceof Date ? row.expenseDate.toISOString() : (row.expenseDate ? String(row.expenseDate) : null),
      });
    }
    docRefs.push({
      docType: "expense",
      docNumber: `EXP-${row.id}`,
      docId: Number(row.id),
      date: row.expenseDate instanceof Date ? row.expenseDate.toISOString() : (row.expenseDate ? String(row.expenseDate) : null),
    });

    const partyName = row.receiptCounterpartyName || row.payee;
    const party = partyName
      ? {
          name: String(partyName),
          kind: "beneficiary" as ProvenancePartyKind,
        }
      : null;

    const provenance: FinancialCellProvenancePayload = {
      movementType: "expense",
      title: row.description
        ? String(row.description)
        : (row.expenseCategoryName
          ? `مصروف: ${row.expenseCategoryName}`
          : (row.category ? `مصروف: ${row.category}` : "مصروف تشغيلي")),
      totalAmount: rowAmount,
      party,
      documentRef: docRefs[0] ?? null,
      docRefs,
      category: row.expenseCategoryName || row.category || null,
      classification: row.costCenter ? String(row.costCenter) : null,
      paymentMethod: row.paymentMethod ? String(row.paymentMethod) : null,
      cashBucket: row.cashBucket ? String(row.cashBucket) : null,
      actorName: row.createdByName ? String(row.createdByName) : null,
      actor: row.createdByName ? { name: String(row.createdByName), id: row.createdBy ? Number(row.createdBy) : null } : null,
      branchName: row.branchName ? String(row.branchName) : null,
      notes: row.description ? String(row.description) : null,
      subItems,
      reconciliation: computeProvenanceReconciliation(rowAmount, subItems),
    };

    return {
      ...row,
      provenance,
    };
  });

  return {
    rows: rowsWithProvenance,
    totals: {
      active: hideCost ? (totalsRow?.activeVisibleCost ?? "0.00") : (totalsRow?.active ?? "0.00"),
      pendingApproval: hideCost ? (totalsRow?.pendingApprovalVisibleCost ?? "0.00") : (totalsRow?.pendingApproval ?? "0.00"),
      rejected: hideCost ? (totalsRow?.rejectedVisibleCost ?? "0.00") : (totalsRow?.rejected ?? "0.00"),
      drawer: totalsRow?.drawer ?? "0.00",
      treasury: totalsRow?.treasury ?? "0.00",
      nonCash: totalsRow?.nonCash ?? "0.00",
      stock: hideCost ? "0.00" : (totalsRow?.stock ?? "0.00"),
      digital: hideCost ? "0.00" : (totalsRow?.digital ?? "0.00"),
      accruedUnpaid: totalsRow?.accruedUnpaid ?? "0.00",
      accruedPaid: totalsRow?.accruedPaid ?? "0.00",
      cancelled: hideCost ? (totalsRow?.cancelledVisibleCost ?? "0.00") : (totalsRow?.cancelled ?? "0.00"),
      unknown: totalsRow?.unknown ?? "0.00",
      needsAudit: Number(totalsRow?.needsAudit ?? 0),
      missingDescription: Number(totalsRow?.missingDescription ?? 0),
      missingPayee: Number(totalsRow?.missingPayee ?? 0),
      sourceMismatch: Number(totalsRow?.sourceMismatch ?? 0),
      drawerMismatch: Number(totalsRow?.drawerMismatch ?? 0),
      count: Number(totalsRow?.count ?? 0),
    },
    hasMore: pageResult.hasMore,
    nextCursor: pageResult.nextCursor,
  };
}

export interface ExpenseTraceScope {
  branchId?: number;
  createdBy?: number | null;
  canSeeCost?: boolean;
}

/** أثر مصروف واحد: صف العقد الكامل + بنود المخزون + القيد + أحداث التدقيق وسندات التعويض. */
export async function getExpenseTrace(
  expenseId: number,
  scope: ExpenseTraceScope = {},
) {
  const db = getDb();
  if (!db) return null;
  const conds: any[] = [eq(expenses.id, expenseId)];
  if (scope.branchId) conds.push(eq(expenses.branchId, scope.branchId));
  if (scope.createdBy != null)
    conds.push(eq(expenses.createdBy, scope.createdBy));
  const raw = (
    await expenseDetailedSelect(db)
      .where(and(...conds))
      .limit(1)
  )[0];
  if (!raw) return null;
  const expense = enrichExpenseRow(raw);

  const obligationEvents = raw.accrualObligationId == null
    ? []
    : await db
        .select({
          id: accrualObligationEvents.id,
          eventType: accrualObligationEvents.eventType,
          amount: accrualObligationEvents.amount,
          receiptId: accrualObligationEvents.receiptId,
          accountingEntryId: accrualObligationEvents.accountingEntryId,
          evidenceReference: accrualObligationEvents.evidenceReference,
          actorId: accrualObligationEvents.actorId,
          reviewerId: accrualObligationEvents.reviewerId,
          createdAt: accrualObligationEvents.createdAt,
        })
        .from(accrualObligationEvents)
        .where(eq(accrualObligationEvents.obligationId, Number(raw.accrualObligationId)))
        .orderBy(asc(accrualObligationEvents.id));
  const obligationEntryIds = obligationEvents
    .map((event) => event.accountingEntryId == null ? null : Number(event.accountingEntryId))
    .filter((id): id is number => id != null);
  const ledgerWhere =
    obligationEntryIds.length > 0
      ? inArray(accountingEntries.id, obligationEntryIds)
      : raw.receiptId != null
      ? eq(accountingEntries.receiptId, Number(raw.receiptId))
      : (raw.source === "STOCK" || raw.source === "DIGITAL") && raw.stockReason
        ? eq(accountingEntries.dedupeKey, `${raw.stockReason}:${expenseId}`)
        : eq(accountingEntries.id, -1);

  const hideTraceCost =
    scope.canSeeCost === false &&
    (raw.source === "STOCK" || raw.source === "DIGITAL");
  if (hideTraceCost) {
    expense.amount = "0.00" as any;
  }

  const [stockItems, ledgerEntries, auditTrail, reversalReceipts, correctionRequests] =
    await Promise.all([
      raw.source === "STOCK" || raw.source === "DIGITAL"
        ? db
            .select({
              id: expenseStockItems.id,
              variantId: expenseStockItems.variantId,
              productUnitId: expenseStockItems.productUnitId,
              quantity: expenseStockItems.quantity,
              baseQuantity: expenseStockItems.baseQuantity,
              unitCost: expenseStockItems.unitCost,
              lineCost: expenseStockItems.lineCost,
              createdAt: expenseStockItems.createdAt,
            })
            .from(expenseStockItems)
            .where(eq(expenseStockItems.expenseId, expenseId))
            .orderBy(expenseStockItems.id)
            .then((rows) =>
              hideTraceCost
                ? rows.map((r) => ({ ...r, unitCost: "0.00", lineCost: "0.00" }))
                : rows,
            )
        : Promise.resolve([]),
      hideTraceCost
        ? Promise.resolve([])
        : db
        .select({
          id: accountingEntries.id,
          entryType: accountingEntries.entryType,
          postingProfile: accountingEntries.postingProfile,
          postingIntentJson: accountingEntries.postingIntentJson,
          receiptId: accountingEntries.receiptId,
          amount: accountingEntries.amount,
          cost: accountingEntries.cost,
          revenue: accountingEntries.revenue,
          profit: accountingEntries.profit,
          entryDate: accountingEntries.entryDate,
          notes: accountingEntries.notes,
          createdBy: accountingEntries.createdBy,
          createdByNameSnapshot: accountingEntries.createdByNameSnapshot,
          createdAt: accountingEntries.createdAt,
        })
        .from(accountingEntries)
        .where(ledgerWhere)
        .orderBy(asc(accountingEntries.id))
        .limit(25),
      db
        .select({
          id: auditLogs.id,
          action: auditLogs.action,
          userId: auditLogs.userId,
          userName: expenseAuditActor.name,
          userRole: expenseAuditActor.role,
          oldValue: auditLogs.oldValue,
          newValue: auditLogs.newValue,
          createdAt: auditLogs.createdAt,
        })
        .from(auditLogs)
        .leftJoin(expenseAuditActor, eq(auditLogs.userId, expenseAuditActor.id))
        .where(
          and(
            eq(auditLogs.entityType, "expense"),
            eq(auditLogs.entityId, String(expenseId)),
          ),
        )
        .orderBy(desc(auditLogs.id))
        .limit(25)
        .then((rows) => {
          if (!hideTraceCost) return rows;
          const COST_KEYS = new Set([
            "amount",
            "unitCost",
            "lineCost",
            "cost",
            "totalCost",
            "providerCost",
            "providerShare",
            "providerShareSnapshot",
            "margin",
            "marginSnapshot",
          ]);
          const redact = (value: unknown): unknown => {
            if (Array.isArray(value)) return value.map(redact);
            if (value && typeof value === "object") {
              const out: Record<string, unknown> = {};
              for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
                out[k] = COST_KEYS.has(k) ? null : redact(v);
              }
              return out;
            }
            return value;
          };
          return rows.map((row) => ({
            ...row,
            oldValue: redact(row.oldValue) as typeof row.oldValue,
            newValue: redact(row.newValue) as typeof row.newValue,
          }));
        }),
      db
        .select({
          id: receipts.id,
          direction: receipts.direction,
          amount: receipts.amount,
          paymentMethod: receipts.paymentMethod,
          cashBucket: receipts.cashBucket,
          shiftId: receipts.shiftId,
          status: receipts.status,
          referenceNumber: receipts.referenceNumber,
          createdBy: receipts.createdBy,
          createdByName: expenseReceiptCreator.name,
          createdAt: receipts.createdAt,
          approvalStatus: receipts.approvalStatus,
        })
        .from(receipts)
        .leftJoin(
          expenseReceiptCreator,
          eq(receipts.createdBy, expenseReceiptCreator.id),
        )
        .where(
          and(
            eq(receipts.branchId, Number(raw.branchId)),
            eq(receipts.referenceNumber, `CANCEL-EXP-${expenseId}`),
          ),
        )
        .orderBy(desc(receipts.id))
        .limit(5),
      raw.accrualObligationId == null
        ? Promise.resolve([])
        : db
            .select()
            .from(accrualCorrectionRequests)
            .where(eq(accrualCorrectionRequests.obligationId, Number(raw.accrualObligationId)))
            .orderBy(desc(accrualCorrectionRequests.id)),
    ]);

  return {
    expense,
    stockItems,
    ledgerEntries,
    obligationEvents,
    correctionRequests,
    auditTrail,
    reversalReceipts,
  };
}

export async function listOpenExpenseDrawers(
  branchId: number,
  actor: Actor,
  options?: { exposeCash?: boolean },
) {
  if (actor.role !== "admin" && Number(actor.branchId) !== Number(branchId)) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: appErrorMessage({
        what: "تعذّر عرض الأدراج المفتوحة",
        why: "لا تملك صلاحية عرض أدراج فرع آخر غير فرعك المسند",
        doThis: "اعرض أدراج فرعك الحالي فقط أو اطلب صلاحية عبور الفروع من المالك",
      }),
    });
  }
  const exposeCash = options?.exposeCash !== false;
  return withTx(
    async (tx) => {
      const rows = await tx
        .select({
          id: shifts.id,
          shiftType: shifts.shiftType,
          openingBalance: shifts.openingBalance,
        })
        .from(shifts)
        .where(
          and(
            eq(shifts.branchId, branchId),
            eq(shifts.userId, actor.userId),
            eq(shifts.status, "OPEN"),
          ),
        )
        .orderBy(asc(shifts.id));
      const out: Array<{
        id: number;
        shiftType: string;
        openingBalance: string;
        availableCash: string | null;
      }> = [];
      for (const row of rows) {
        const bal = exposeCash
          ? await computeDrawerCashBalance(
              tx,
              Number(row.id),
              row.openingBalance ?? "0",
            )
          : null;
        out.push({
          id: Number(row.id),
          shiftType: row.shiftType,
          openingBalance: toDbMoney(row.openingBalance ?? "0"),
          availableCash: bal == null ? null : toDbMoney(bal),
        });
      }
      return out;
    },
    { gate: "NONE" },
  );
}
