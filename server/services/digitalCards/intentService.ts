/**
 * نيّة البيع الرقميّ والتنفيذ الخارجيّ (ش٧).
 *
 * **الخطر الذي تُلغيه هذه الشريحة:** «طُبع الكرت من جهاز المزوّد ثم فشل حفظ البيع فلم يبقَ له أثر».
 * الحلّ: تُسجَّل النيّة **قبل** لمس جهاز المزوّد، ويُسجَّل نجاح كل كرت لحظةَ إصداره. فإذا انهار
 * المتصفّح أو الشبكة بعد ذلك، يبقى الكرت المُصدَر مسجَّلاً في القاعدة وقابلاً للاسترداد الإداريّ.
 *
 * ثوابت لا تُكسَر:
 *   • `prepare` **لا يُنشئ فاتورة ولا يخفض رصيد محفظة** — يحجز فقط (reservedBalance) تحت قفل.
 *   • القفل بترتيب `walletId` تصاعدياً في كل المسارات ⇒ استحالة deadlock بين نيّتين متزامنتين.
 *   • بندٌ سُجِّل `SUCCESS` **لا يُلغى ولا يُحرَّر حجزه أبداً** — لا بالانتهاء ولا بالإلغاء؛
 *     النيّة تنتقل إلى `NEEDS_REVIEW` ويُعالَج الأثر الماليّ بقرارٍ إداريّ صريح.
 *   • تكرار مرجع التنفيذ لدى المزوّد نفسه يمنعه **قيدٌ في القاعدة** (هجرة 0127) لا فحصٌ تطبيقيّ.
 */
import { TRPCError } from "@trpc/server";
import { createHash } from "node:crypto";
import { and, asc, desc, eq, inArray, isNull, like, lt, ne, notInArray, sql } from "drizzle-orm";
import {
  branches,
  digitalCurrentPrices,
  digitalOfferingBranches,
  digitalOfferings,
  digitalPriceVersions,
  digitalProviders,
  digitalSaleIntentItems,
  digitalSaleIntents,
  digitalWalletReservations,
  digitalWallets,
  externalPaymentAttempts,
  products,
  productUnits,
  productVariants,
  shifts,
  suppliers,
  users,
} from "../../../drizzle/schema";
import { normalizeDigitalSaleReference } from "../../../shared/digitalSale";
import type { DigitalCheckoutRegularLineInput } from "../../../shared/digitalSale";
import type { PriceTier } from "../pricing";
import { appErrorMessage } from "../../../shared/errors";
import { getDb, type DB, type Tx } from "../../db";
import { extractInsertId } from "../../lib/insertId";
import { normalizeIraqPhoneE164, phoneSuffix10 } from "../../lib/phone";
import { assertCreditLimit } from "../../lib/credit";
import { createApproval } from "../creditApprovalService";
import { readOpeningWindowState } from "../openingModeService";
import {
  invoiceDiscountExceedsThreshold,
  lineDiscountExceedsThreshold,
} from "../billing";
import { GIFT_APPROVAL_THRESHOLD } from "../gifts/outbound";
import Decimal from "decimal.js";
import { money, sumMoney, toDbMoney } from "../money";
import { loadCurrentOperationalAuthorityTx } from "../authorization/currentOperationalAuthority";
import { loadOperationUserTx, routeOperationAuthority } from "../authorization/operationAuthority";
import { resolveApprovalActor } from "../approval/ownerGate";
import { recoverNeedsReview, type FinalizeResult } from "./finalizeService";
import { assertDigitalDiscountWithinCaps } from "./mixedCartService";
import { assertPeriodOpen } from "../periodLockService";
import type { Actor } from "../tx";
import {
  assertDigitalIntentScope,
  digitalIntentCanRecover,
  digitalIntentCanRetry,
  digitalIntentCanUseOtherShift,
  loadDigitalIntentScopeTx,
  type DigitalIntentActor,
} from "./intentOperationScope";
import { logAuditTx } from "../auditService";
import { rethrowIfTransactionFatal } from "../../lib/txFatalError";
import { closeRejectedDigitalSale, prepareCapturedDigitalSale } from "./unadmittedCaptureService";
import { assertExternalPaymentReplay, lockConfirmedExternalPaymentAttempt } from "../posExternalPayment";
import { digitalPaymentChannel, isCapturedReceptionCash, parseReceptionSource, publicDigitalIntent, receptionIntentTotal } from "./receptionSource";
import { digitalIntentSettlements, digitalRefundPayments } from "../../../drizzle/digitalSettlementSchema";
import {
  assertCheckoutReplay,
  prepareCheckoutSnapshot,
  VERIFIED_DIGITAL_PRICE_APPROVAL,
} from "./mixedCartService";
import {
  assertInvoiceFullPayment,
  assertInvoiceLinePartition,
  assertInvoiceSourceEnvelope,
  computeInvoiceIntentTotal,
  parseInvoiceSourcePayload,
  type InvoiceSourcePayload,
} from "./intentSchemas";
import {
  intentInventoryExemptions,
  releaseIntentInventory,
  reserveIntentInventory,
} from "./inventoryReservationService";

function intentOperationError(why: string, doThis = "راجع السلة والوردية وطريقة الدفع، ثم ابدأ عملية جديدة قبل إصدار أي كرت"): string {
  return appErrorMessage({
    what: "تعذّر متابعة عملية الكروت الرقمية",
    why,
    doThis,
  });
}

/* ────────── الأنواع ────────── */

export interface PrepareLine {
  /** مفتاح السطر من السلة — يجعل كرتين من الفئة نفسها بندَين مستقلَّين. */
  lineKey: string;
  offeringId: number;
  /** إصدار السعر الذي عُرض للزبون — يُقارَن بالنافذ خادمياً ويُرفض إن انحرف. */
  priceVersionId: number;
  /** السعر كما عُرض — يُقارَن ولا يُوثَق به. */
  expectedSellPrice: string;
  /** الرقم الذي أدخله/مسحه الموظف قبل إضافة السطر للسلة؛ سجل داخلي بلا تحقق خارجي. */
  providerReference: string;
  /** بطاقات عملية مزوّد واحدة؛ غيابه يبقي عقد البطاقة المنفردة القديم. */
  providerBasketKey?: string;
  student?: SaleStudentSnapshot | null;
}

/** بيانات البيع فقط؛ لا عقد ولا ملفّ طالب ولا تتبّع انتهاء. */
export interface SaleStudentSnapshot {
  studentName: string;
  studentPhone: string;
  /** حقول قديمة تُقبل للطلبات القديمة فقط ولا تعود مطلوبة في نقطة البيع. */
  customerId?: number | null;
  guardianPhone?: string | null;
  address?: string | null;
  mode?: "UPDATE_PROFILE" | "INVOICE_ONLY";
}

export interface PrepareInput {
  clientRequestId: string;
  branchId: number;
  shiftId?: number | null;
  paymentMethod: string;
  externalPaymentAttemptId?: number | null;
  externalPaymentDeviceId?: string | null;
  cartFingerprint: string;
  closeRejectedWithoutPayment?: true;
  capturedDigitalPayment?: { confirmed: true; amount: string; deviceId: string };
  lines: PrepareLine[];
  customerId?: number | null;
  priceTier?: PriceTier | null;
  dueDate?: string | null;
  notes?: string | null;
  regularLines?: DigitalCheckoutRegularLineInput[];
  sourceType?: "POS" | "INVOICE" | "RECEPTION";
  sourcePayload?: unknown;
  /** process-local capability: cannot be supplied over JSON. */
  priceApprovalCapability?: typeof VERIFIED_DIGITAL_PRICE_APPROVAL;
  priceApprovedBy?: number | null;
  /** Internal manager credit authority; price attribution alone grants no override. */
  creditApprovalCapability?: typeof VERIFIED_DIGITAL_CREDIT_APPROVAL;
  creditApprovedBy?: number | null;
}

export const VERIFIED_DIGITAL_CREDIT_APPROVAL = Symbol("VERIFIED_DIGITAL_CREDIT_APPROVAL");

/** مهلة النيّة: نافذةٌ معقولة لإصدار الكروت من جهاز المزوّد قبل أن تُعتبر مهجورة. */
const INTENT_TTL_MINUTES = 30;

/** Short, renewable lease for the physical/provider issuance step. */
const EXECUTION_CLAIM_TTL_MINUTES = 10;

/** طرق الدفع المسموحة للبيع الرقميّ: نقدي، بطاقة، أو آجل لعميل معتمد. */
const ALLOWED_PAYMENT_METHODS = new Set(["CASH", "CARD", "CREDIT"]);

function isAllowedIntentPayment(intent: {
  paymentMethod: string;
  checkoutSnapshot?: { sourceType?: string } | null;
}): boolean {
  return ALLOWED_PAYMENT_METHODS.has(intent.paymentMethod);
}

function normalizeSaleStudent(input: SaleStudentSnapshot): SaleStudentSnapshot {
  const studentName = input.studentName.trim();
  if (!studentName) throw new TRPCError({ code: "BAD_REQUEST", message: "اسم الطالب مطلوب" });
  const studentPhone = normalizeIraqPhoneE164(input.studentPhone);
  if ((phoneSuffix10(studentPhone) ?? "").length < 10) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "هاتف الطالب غير صالح — أدخل رقماً عراقياً كاملاً" });
  }
  return {
    studentName,
    studentPhone,
    customerId: null,
    guardianPhone: input.guardianPhone?.trim() || null,
    address: input.address?.trim() || null,
    mode: "INVOICE_ONLY",
  };
}

async function auditLog(tx: Tx, actor: Actor, action: string, entityId: number, details: unknown): Promise<void> {
  try {
    await logAuditTx(
      tx,
      { userId: actor.userId, branchId: actor.branchId },
      {
        action,
        entityType: "digitalSaleIntent",
        entityId: String(entityId),
        newValue: details,
      },
    );
  } catch (err) {
    rethrowIfTransactionFatal(err);
    // best-effort
  }
}

function normalizeIntentSource(input: PrepareInput): {
  input: PrepareInput;
  invoicePayload: InvoiceSourcePayload | null;
} {
  if (input.sourceType === "RECEPTION") {
    const sourcePayload = parseReceptionSource(input.sourcePayload, input.paymentMethod);
    // M4 (F21): عزل الكرت الرقمي على مستوى السطر — بنود الكتالوج العادية يسمح لها بحمل عروض وخصومات
    if ((input.regularLines ?? []).some((line) => line.isGift)) {
      throw new TRPCError({ code: "BAD_REQUEST", message: intentOperationError("لا تُجمع هدايا مع الكروت في الاستقبال", "افصل بنود الهدايا قبل إصدار الكروت") });
    }
    return { input: { ...input, sourcePayload }, invoicePayload: null };
  }
  if (input.sourceType === "INVOICE") {
    const invoicePayload = parseInvoiceSourcePayload(input.sourcePayload);
    assertInvoiceSourceEnvelope(invoicePayload, {
      branchId: input.branchId,
      shiftId: input.shiftId ?? null,
      customerId: input.customerId,
      priceTier: input.priceTier,
      clientRequestId: input.clientRequestId,
    });
    assertInvoiceLinePartition(invoicePayload, input.regularLines ?? []);
    return {
      input: { ...input, sourcePayload: invoicePayload },
      invoicePayload,
    };
  }
  if (input.sourcePayload != null) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: intentOperationError("نقطة البيع الرقمية تحمل بيانات مصدر إضافية لا تستعملها"),
    });
  }
  return { input: { ...input, sourcePayload: undefined }, invoicePayload: null };
}

/* ────────── إعداد النيّة ────────── */

async function assertInvoiceSalesRepresentative(tx: Tx, payload: InvoiceSourcePayload | null): Promise<void> {
  if (payload?.salesRepId == null) return;
  const [representative] = await tx.select({ id: users.id }).from(users)
    .where(eq(users.id, payload.salesRepId)).for("share").limit(1);
  if (!representative) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: intentOperationError("حساب مندوب المبيعات غير موجود", "اختر موظفاً مرتبطاً بحساب مستخدم صالح ثم أعد الإعداد قبل إصدار أي كرت"),
    });
  }
}

async function settledCancellation(tx: Tx, intentId: number) {
  const [row] = await tx.select({ settlement: digitalIntentSettlements, refund: digitalRefundPayments })
    .from(digitalIntentSettlements).innerJoin(digitalRefundPayments, eq(digitalRefundPayments.id, digitalIntentSettlements.refundPaymentId))
    .where(eq(digitalIntentSettlements.intentId, intentId)).limit(1);
  return row?.settlement.status === "COMPLETED" && row.settlement.collectionReceiptId != null && row.settlement.invoiceId == null
    && money(row.settlement.saleAmount).isZero() && money(row.settlement.refundAmount).eq(row.settlement.capturedAmount)
    && row.refund.status === "COMPLETED" && row.refund.receiptId != null && money(row.refund.amount).eq(row.settlement.refundAmount);
}

async function terminalClosedWithoutPendingCapture(
  tx: Tx,
  intent: {
    id: number | bigint;
    status: string;
    paymentMethod: string;
    externalPaymentAttemptId: number | bigint | null;
    checkoutSnapshot: typeof digitalSaleIntents.$inferSelect["checkoutSnapshot"];
  },
) {
  if (!["CANCELLED", "EXPIRED", "WRITTEN_OFF"].includes(intent.status)) return false;
  if (intent.checkoutSnapshot?.noAdmissionClosed != null) return true;
  const intentId = Number(intent.id);
  if (await settledCancellation(tx, intentId)) return true;
  const [settlement] = await tx
    .select()
    .from(digitalIntentSettlements)
    .where(eq(digitalIntentSettlements.intentId, intentId))
    .limit(1);
  if (settlement) {
    return (
      settlement.status === "COMPLETED" &&
      settlement.invoiceId == null &&
      money(settlement.saleAmount).plus(money(settlement.refundAmount)).eq(money(settlement.capturedAmount))
    );
  }
  if (isCapturedReceptionCash(intent.paymentMethod, intent.checkoutSnapshot)) return false;
  if (intent.externalPaymentAttemptId != null) {
    const [attempt] = await tx
      .select({ state: externalPaymentAttempts.state, consumedAt: externalPaymentAttempts.consumedAt })
      .from(externalPaymentAttempts)
      .where(eq(externalPaymentAttempts.id, Number(intent.externalPaymentAttemptId)))
      .limit(1);
    return Boolean(attempt && (attempt.state === "REVERSED" || attempt.state === "FAILED") && attempt.consumedAt == null);
  }
  return true;
}

export async function prepare(
  tx: Tx,
  input: PrepareInput,
  actor: DigitalIntentActor,
): Promise<{ intentId: number; replay: boolean; expiresAt: Date }> {
  // All admission and tombstone writers serialize before any snapshot read.
  if (input.shiftId != null) {
    await tx.select({ id: shifts.id }).from(shifts).where(eq(shifts.id, input.shiftId)).for("update");
  }
  if (input.closeRejectedWithoutPayment) {
    const normalized = normalizeIntentSource(input).input;
    return closeRejectedDigitalSale(tx, normalized, actor, digitalCartFingerprint(normalized), (inner) => prepareAdmitted(inner, normalized, actor, true));
  }
  if (input.capturedDigitalPayment) {
    const normalized = normalizeIntentSource(input).input;
    return prepareCapturedDigitalSale(tx, normalized, actor, digitalCartFingerprint(normalized), async (inner, currentReplay) =>
      prepareAdmitted(inner, normalized, actor, currentReplay));
  }
  return prepareAdmitted(tx, input, actor);
}

async function prepareAdmitted(tx: Tx, input: PrepareInput, actor: DigitalIntentActor, currentReplay = false) {
  const authority = await loadDigitalIntentScopeTx(tx, actor, "digitalCards.sales.prepare");
  assertDigitalIntentScope(authority, { createdBy: actor.userId, branchId: input.branchId });
  const normalizedSource = normalizeIntentSource(input);
  input = normalizedSource.input;
  const invoicePayload = normalizedSource.invoicePayload;
  const receptionSource = input.sourceType === "RECEPTION" ? parseReceptionSource(input.sourcePayload, input.paymentMethod) : null;
  await assertInvoiceSalesRepresentative(tx, invoicePayload);
  // يسبق replay حتى لا تعبر نيّة تاريخية بطريقة معطّلة إلى claim ثم تفشل بعد الإصدار.
  if (!ALLOWED_PAYMENT_METHODS.has(input.paymentMethod)) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: intentOperationError("البيع الرقمي متاح نقداً أو ببطاقة أو بالآجل لعميل مسجّل"),
    });
  }
  // idempotency: نقرة مزدوجة/إعادة إرسال بنفس المفتاح تُعيد النيّة القائمة بدل حجزٍ ثانٍ.
  const existingQuery = tx
    .select({
      id: digitalSaleIntents.id,
      expiresAt: digitalSaleIntents.expiresAt,
      status: digitalSaleIntents.status,
      fp: digitalSaleIntents.cartFingerprint,
      branchId: digitalSaleIntents.branchId,
      shiftId: digitalSaleIntents.shiftId,
      createdBy: digitalSaleIntents.createdBy,
      paymentMethod: digitalSaleIntents.paymentMethod,
      expectedTotal: digitalSaleIntents.expectedTotal,
      externalPaymentAttemptId: digitalSaleIntents.externalPaymentAttemptId,
      externalPaymentDeviceId: digitalSaleIntents.externalPaymentDeviceId,
      checkoutSnapshot: digitalSaleIntents.checkoutSnapshot,
      invoiceId: digitalSaleIntents.invoiceId,
    })
    .from(digitalSaleIntents)
    .where(eq(digitalSaleIntents.clientRequestId, input.clientRequestId))
    .limit(1);
  const [existing] = await (currentReplay ? existingQuery.for("update") : existingQuery);
  if (existing) {
    if (authority.canonical) assertDigitalIntentScope(authority, existing);
    if (
      existing.status === "CANCELLED" &&
      existing.checkoutSnapshot?.noAdmissionClosed != null &&
      Number(existing.branchId) === input.branchId &&
      Number(existing.createdBy) === actor.userId &&
      !input.capturedDigitalPayment &&
      input.externalPaymentAttemptId == null
    ) {
      return { intentId: Number(existing.id), replay: true, expiresAt: existing.expiresAt };
    }
    if (
      existing.fp !== (existing.checkoutSnapshot == null ? input.cartFingerprint : digitalCartFingerprint(input)) ||
      Number(existing.branchId) !== input.branchId ||
      (existing.shiftId == null ? null : Number(existing.shiftId)) !== (input.shiftId ?? null) ||
      existing.paymentMethod !== input.paymentMethod ||
      (existing.externalPaymentAttemptId == null ? null : Number(existing.externalPaymentAttemptId)) !== (input.externalPaymentAttemptId ?? null) ||
      (existing.externalPaymentDeviceId ?? null) !== (input.externalPaymentDeviceId?.trim() || null) ||
      (!authority.canonical && !authority.legacyElevated && Number(existing.createdBy) !== actor.userId)
    ) {
      throw new TRPCError({
        code: "CONFLICT",
        message: "نفس مفتاح الطلب استُعمل لسلّةٍ مختلفة أو سياق بيع مختلف — ابدأ طلباً جديداً",
      });
    }
    const existingReception =
      existing.checkoutSnapshot?.sourceType === "RECEPTION" && existing.checkoutSnapshot.sourcePayload
        ? parseReceptionSource(existing.checkoutSnapshot.sourcePayload, existing.paymentMethod)
        : null;
    const expectedExistingCapture =
      existingReception?.paymentMode === "COD" && existingReception.depositAmount != null
        ? existingReception.depositAmount
        : existing.expectedTotal;
    if (existing.checkoutSnapshot?.unadmittedCapture && (!input.capturedDigitalPayment || existing.checkoutSnapshot.unadmittedCapture.deviceId !== input.capturedDigitalPayment.deviceId || !money(expectedExistingCapture).eq(input.capturedDigitalPayment.amount) || Number(existing.createdBy) !== actor.userId)) throw new TRPCError({ code: "CONFLICT", message: intentOperationError("إثبات القبض المحفوظ لا يطابق طلب الاستعادة", "استعد الأمر الأصلي دون قبض أو إصدار جديد") });
    assertCheckoutReplay(existing.checkoutSnapshot, input);
    const refundComplete = existing.status === "CANCELLED" && await settledCancellation(tx, Number(existing.id));
    const terminalClosed = refundComplete || await terminalClosedWithoutPendingCapture(tx, existing);
    if (!["PREPARED", "EXECUTING", "EXECUTED", "NEEDS_REVIEW", "FINALIZED"].includes(existing.status) && !terminalClosed && !existing.checkoutSnapshot?.noAdmissionClosed) {
      throw new TRPCError({
        code: "CONFLICT",
        message: "المحاولة السابقة أُغلقت — ابدأ طلباً جديداً قبل إعادة بيع الكروت",
      });
    }
    if (!terminalClosed && existing.paymentMethod === "CARD" && input.externalPaymentAttemptId != null) {
      const binding = {
        branchId: input.branchId,
        channel: digitalPaymentChannel(input.sourceType),
        method: "CARD",
        amount: expectedExistingCapture,
        attemptId: input.externalPaymentAttemptId,
        deviceId: input.externalPaymentDeviceId,
        digitalSaleIntentId: Number(existing.id),
      };
      if (existing.status === "FINALIZED" && existing.invoiceId != null) await assertExternalPaymentReplay(tx, Number(existing.invoiceId), binding, actor);
      else await lockConfirmedExternalPaymentAttempt(tx, binding, actor);
    }
    return { intentId: Number(existing.id), replay: true, expiresAt: existing.expiresAt };
  }

  if (input.paymentMethod === "CARD" && input.externalPaymentAttemptId == null) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "تعذّر إعداد بيع الكروت بالبطاقة",
        why: "لم يتم تقديم محاولة دفع خارجية مؤكدة",
        doThis: "أكّد دفع البطاقة لدى المزوّد أولاً قبل بدء إصدار الكروت",
      }),
    });
  }

  if (!input.lines.length) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "لا كروت في السلة" });
  }
  if (!ALLOWED_PAYMENT_METHODS.has(input.paymentMethod)) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "البيع الرقميّ متاح نقداً أو ببطاقة أو بالآجل لعميل مسجّل",
    });
  }
  if (input.paymentMethod === "CREDIT" && input.customerId == null) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "تعذّر إعداد بيع الكروت والاشتراكات بالآجل",
        why: "الفاتورة لا تحمل عميلاً مسجّلاً تُرحّل الذمّة عليه",
        doThis: "اختر عميلاً من سجل العملاء ثم أعد الحفظ",
      }),
    });
  }
  if (
    input.paymentMethod === "CREDIT" &&
    (input.externalPaymentAttemptId != null || input.externalPaymentDeviceId?.trim())
  ) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "تعذّر إعداد البيع الآجل",
        why: "الطلب يحمل محاولة دفع أو جهاز دفع خارجي مع أنه لا يسجّل قبضاً",
        doThis: "ألغِ بيانات الدفع الخارجي ثم أعد إعداد الفاتورة كذمّة كاملة",
      }),
    });
  }
  if (input.paymentMethod === "CASH" && input.externalPaymentAttemptId != null) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "الدفع النقدي لا يحمل محاولة دفع خارجية" });
  }
  if (input.externalPaymentAttemptId == null && input.externalPaymentDeviceId?.trim()) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "لا يُربط جهاز دفع بلا محاولة دفع خارجية" });
  }
  const keys = new Set(input.lines.map((l) => l.lineKey));
  if (keys.size !== input.lines.length) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "مفاتيح أسطر مكرّرة في السلة" });
  }

  // M4 (F21): عزل الكروت الرقمية — يمنع تطبيق أي عرض ترويجي أو خصم على أسطر الكروت
  for (const line of input.lines) {
    const pId = (line as any).promotionId;
    const pDisc = (line as any).promotionDiscount;
    const dAmt = (line as any).discountAmount;
    if (pId != null || (pDisc != null && money(pDisc).gt(0)) || (dAmt != null && money(dAmt).gt(0))) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: intentOperationError("لا يمكن تطبيق عروض ترويجية أو خصومات على الكروت الرقمية", "أزل العرض أو الخصم عن الكرت الرقمي"),
      });
    }
  }

  if (receptionSource?.delivery?.feeCollection === "SHOP") {
    const canWaiveShopShipping =
      actor.canWaiveShipping === true ||
      (actor.canWaiveShipping !== false &&
        (actor.isOwner === true || actor.role === "admin" || actor.role === "manager")) ||
      input.priceApprovalCapability === VERIFIED_DIGITAL_PRICE_APPROVAL;
    if (!canWaiveShopShipping) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: appErrorMessage({
          what: "التوصيل على حساب المكتبة يتطلب صلاحية الإعفاء أو اعتماد مدير",
          why: "لا يملك حسابك صلاحية إعفاء أجرة التوصيل (delivery.fee.waive_shipping) ولم يُرفق اعتماد مدير",
          doThis: "اطلب اعتماد المدير قبل حفظ خطة التوصيل على حساب المكتبة، أو غيّر التحصيل إلى على المندوب",
        }),
      });
    }
  }
  const receptionFeeHeldPos = Boolean(
    receptionSource?.deliveryFeeHeld && money(receptionSource.deliveryFeeHeld).gt(0),
  );
  const receptionFeeTenderMethod = receptionFeeHeldPos
    ? (receptionSource?.deliveryFeeTender?.method ?? (input.paymentMethod === "CASH" ? "CASH" : null))
    : null;
  if (
    receptionFeeHeldPos &&
    receptionSource?.deliveryFeeTender?.externalPaymentAttemptId != null &&
    input.externalPaymentAttemptId != null &&
    Number(receptionSource.deliveryFeeTender.externalPaymentAttemptId) ===
      Number(input.externalPaymentAttemptId)
  ) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: intentOperationError(
        "لا يمكن استخدام إثبات الدفع نفسه لتغطية الكروت وأمانة أجرة التوصيل معاً",
        "سجّل إثبات دفع منفصل لأمانة أجرة التوصيل أو اقبض الأجرة نقداً بوسيلتها الصريحة",
      ),
    });
  }

  // وردية مفتوحة عند وجود حركة نقدية؛ أما عند صفر نقد (CREDIT أو CARD بلا وردية وبلا أمانة نقدية) فتُقبل بلا وردية.
  const requiresCashShift =
    input.paymentMethod === "CASH" ||
    (receptionFeeHeldPos && receptionFeeTenderMethod === "CASH");
  if (input.shiftId == null) {
    if (requiresCashShift) {
      throw new TRPCError({ code: "BAD_REQUEST", message: "لا وردية مفتوحة — يلزم فتح وردية عند قبض مبالغ نقدية" });
    }
  } else {
    const [shift] = await tx
      .select({ id: shifts.id, branchId: shifts.branchId, userId: shifts.userId, status: shifts.status, shiftType: shifts.shiftType })
      .from(shifts)
      .where(eq(shifts.id, input.shiftId))
      .for("update")
      .limit(1);
    if (!shift || shift.status !== "OPEN") {
      throw new TRPCError({ code: "BAD_REQUEST", message: "لا وردية مفتوحة" });
    }
    if (receptionSource && shift.shiftType !== "RECEPTION") {
      throw new TRPCError({ code: "BAD_REQUEST", message: intentOperationError("بيع الاستقبال يحتاج وردية استقبال مفتوحة", "افتح وردية استقبال صحيحة قبل إعداد الكروت") });
    }
    if (Number(shift.branchId) !== input.branchId) {
      throw new TRPCError({ code: "FORBIDDEN", message: "الوردية تخصّ فرعاً آخر" });
    }
    if (Number(shift.userId) !== actor.userId && !digitalIntentCanUseOtherShift(authority)) {
      throw new TRPCError({ code: "FORBIDDEN", message: "الوردية تخصّ مستخدماً آخر" });
    }
  }

  const [branch] = await tx
    .select({ id: branches.id, isActive: branches.isActive })
    .from(branches)
    .where(eq(branches.id, input.branchId))
    .limit(1);
  if (!branch) throw new TRPCError({ code: "NOT_FOUND", message: "الفرع غير موجود" });
  if (branch.isActive !== true) {
    throw new TRPCError({ code: "BAD_REQUEST", message: intentOperationError("الفرع معطّل ولا يقبل إصدار بطاقات", "اختر فرعاً نشطاً ثم أعد إعداد السلة") });
  }

  // تحقّق كل بند مقابل الحالة الخادمية اللحظية.
  type Resolved = {
    line: PrepareLine;
    offeringId: number;
    variantId: number;
    productUnitId: number;
    providerId: number;
    settlementMode: string;
    walletId: number | null;
    name: string;
    requiresStudentData: boolean;
    sellPrice: string;
    providerShare: string;
    margin: string;
    priceVersionId: number;
    student: SaleStudentSnapshot | null;
    providerReference: string | null;
  };
  const resolved: Resolved[] = [];

  for (const line of input.lines) {
    const [row] = await tx
      .select({
        offeringId: digitalOfferings.id,
        variantId: digitalOfferings.variantId,
        productUnitId: digitalOfferings.productUnitId,
        providerId: digitalOfferings.providerId,
        name: products.name,
        isActive: digitalOfferings.isActive,
        productActive: products.isActive,
        productType: products.productType,
        productIsService: products.isService,
        productIsBundle: products.isBundle,
        productIsConsignment: products.isConsignment,
        variantActive: productVariants.isActive,
        unitActive: productUnits.isActive,
        unitIsBase: productUnits.isBaseUnit,
        requiresStudentData: digitalOfferings.requiresStudentData,
        priceValidityHours: digitalOfferings.priceValidityHours,
        providerActive: digitalProviders.isActive,
        settlementMode: digitalProviders.settlementMode,
        referencePolicy: digitalProviders.referencePolicy,
        branchActive: digitalOfferingBranches.isActive,
        catalogBranchActive: branches.isActive,
        walletId: digitalOfferingBranches.walletId,
        currentVersionId: digitalCurrentPrices.priceVersionId,
        sellPrice: digitalPriceVersions.sellPrice,
        providerShare: digitalPriceVersions.providerShare,
        margin: digitalPriceVersions.marginAmount,
        validFrom: digitalPriceVersions.validFrom,
        validUntil: digitalPriceVersions.validUntil,
      })
      .from(digitalOfferings)
      .innerJoin(products, eq(digitalOfferings.productId, products.id))
      .innerJoin(
        productVariants,
        and(
          eq(digitalOfferings.variantId, productVariants.id),
          eq(productVariants.productId, products.id),
        ),
      )
      .innerJoin(
        productUnits,
        and(
          eq(digitalOfferings.productUnitId, productUnits.id),
          eq(productUnits.variantId, productVariants.id),
        ),
      )
      .innerJoin(digitalProviders, eq(digitalOfferings.providerId, digitalProviders.id))
      .innerJoin(
        digitalOfferingBranches,
        and(
          eq(digitalOfferingBranches.offeringId, digitalOfferings.id),
          eq(digitalOfferingBranches.branchId, input.branchId),
        ),
      )
      .innerJoin(branches, eq(digitalOfferingBranches.branchId, branches.id))
      .leftJoin(
        digitalCurrentPrices,
        and(
          eq(digitalCurrentPrices.offeringId, digitalOfferings.id),
          eq(digitalCurrentPrices.branchId, input.branchId),
        ),
      )
      .leftJoin(digitalPriceVersions, eq(digitalCurrentPrices.priceVersionId, digitalPriceVersions.id))
      .where(eq(digitalOfferings.id, line.offeringId))
      .limit(1);

    if (!row) throw new TRPCError({ code: "NOT_FOUND", message: "بطاقة غير متاحة في هذا الفرع" });
    if (
      row.isActive !== true ||
      row.providerActive !== true ||
      row.branchActive !== true ||
      row.catalogBranchActive !== true
    ) {
      throw new TRPCError({ code: "BAD_REQUEST", message: `«${row.name}» لم تعد متاحة للبيع` });
    }
    if (
      row.productType !== "DIGITAL_CARD" ||
      row.productIsService !== true ||
      row.productIsBundle === true ||
      row.productIsConsignment === true ||
      row.productActive !== true ||
      row.variantActive !== true ||
      row.unitActive !== true ||
      row.unitIsBase !== true
    ) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: intentOperationError(`ربط الكتالوج للبطاقة «${row.name}» غير صالح أو معطّل`, "حدّث السلة وأعد إضافة البطاقة من العرض النافذ"),
      });
    }
    if (row.currentVersionId == null || row.sellPrice == null) {
      throw new TRPCError({ code: "BAD_REQUEST", message: `«${row.name}» بلا سعر منشور` });
    }
    if (Number(row.currentVersionId) !== line.priceVersionId) {
      throw new TRPCError({
        code: "CONFLICT",
        message: `تغيّر سعر «${row.name}» — أزِل الكرت وأعِد إضافته بالسعر الجديد`,
      });
    }
    if (row.validUntil != null) {
      throw new TRPCError({ code: "BAD_REQUEST", message: `انتهى سريان سعر «${row.name}»` });
    }
    if (row.priceValidityHours != null && row.validFrom != null) {
      const ageHours = (Date.now() - new Date(row.validFrom).getTime()) / 3_600_000;
      if (ageHours > row.priceValidityHours) {
        throw new TRPCError({ code: "BAD_REQUEST", message: `سعر «${row.name}» يحتاج تحديثاً` });
      }
    }
    if (!money(line.expectedSellPrice).eq(money(row.sellPrice))) {
      throw new TRPCError({
        code: "CONFLICT",
        message: `سعر «${row.name}» في الشاشة لا يطابق سعر الخادم — حدّث السلة`,
      });
    }

    const rawProviderReference = normalizeDigitalSaleReference(line.providerReference);
    const refPolicy = row.referencePolicy ?? "REQUIRED";
    if (refPolicy === "REQUIRED" && !rawProviderReference) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعذر تجهيز بيع البطاقة الرقمية",
          why: `رقم العملية او الاشتراك مطلوب للبطاقة ${row.name}`,
          doThis: "ادخل رقم العملية او الاشتراك من جهاز المزود ثم اعد المحاولة",
        }),
      });
    }
    if (rawProviderReference && rawProviderReference.length > 120) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعذر قبول الرقم المرجعي",
          why: `الرقم المرجعي للبطاقة ${row.name} يتجاوز الحد الاقصى المسموح`,
          doThis: "اختصر الرقم المرجعي بحيث لا يتجاوز 120 محرفا ثم اعد المحاولة",
        }),
      });
    }
    const providerReference = refPolicy === "NONE" ? null : (rawProviderReference || null);

    let student: SaleStudentSnapshot | null = null;
    if (row.requiresStudentData) {
      if (!line.student) {
        throw new TRPCError({ code: "BAD_REQUEST", message: `«${row.name}» يتطلّب بيانات الطالب` });
      }
      student = normalizeSaleStudent(line.student);
    } else if (line.student) {
      // بند غير تعليميّ يجب أن تبقى حقول الطالب فارغة (§٥.٩).
      throw new TRPCError({ code: "BAD_REQUEST", message: `«${row.name}» لا يقبل بيانات طالب` });
    }

    if (row.settlementMode === "PREPAID" && row.walletId == null) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: `«${row.name}» مزوّده مسبق الدفع بلا محفظة مربوطة بهذا الفرع`,
      });
    }

    resolved.push({
      line,
      offeringId: Number(row.offeringId),
      variantId: Number(row.variantId),
      productUnitId: Number(row.productUnitId),
      providerId: Number(row.providerId),
      settlementMode: row.settlementMode,
      walletId: row.walletId != null ? Number(row.walletId) : null,
      name: row.name,
      requiresStudentData: row.requiresStudentData,
      sellPrice: row.sellPrice,
      providerShare: row.providerShare!,
      margin: row.margin!,
      priceVersionId: Number(row.currentVersionId),
      student,
      providerReference,
    });
  }

  const referenceKeys = new Set<string>();
  const baskets = new Map<string, { providerId: number; providerReference: string | null }>();
  for (const r of resolved) {
    const basketKey = r.line.providerBasketKey?.toLowerCase();
    if (basketKey != null) {
      if (!basketKey.trim() || basketKey.length > 64 || basketKey !== basketKey.trim()) {
        throw new TRPCError({ code: "BAD_REQUEST", message: appErrorMessage({ what: "تعذّر تجميع البطاقات", why: "معرّف السلة غير صالح", doThis: "أعد إضافة السلة" }) });
      }
      const basket = baskets.get(basketKey);
      if (basket) {
        if (basket.providerId !== r.providerId || basket.providerReference !== r.providerReference) {
          throw new TRPCError({ code: "BAD_REQUEST", message: appErrorMessage({ what: "تعذّر تجميع البطاقات", why: "كل سلة تتطلب مزوّداً واحداً ورقم عملية واحداً", doThis: "افصل عمليات المزوّدين في سلال مستقلة" }) });
        }
        continue;
      }
      baskets.set(basketKey, { providerId: r.providerId, providerReference: r.providerReference });
    }
    if (r.providerReference) {
      const key = `${r.providerId}:${r.providerReference.toLocaleLowerCase("en")}`;
      if (referenceKeys.has(key)) {
        throw new TRPCError({
          code: "CONFLICT",
          message: appErrorMessage({
            what: "تعذر تجهيز سلة البطاقات الرقمية",
            why: "الرقم نفسه مكرر للمزود ذاته داخل السلة",
            doThis: "راجع ارقام العمليات المدخلة واحذف التكرار قبل البيع",
          }),
        });
      }
      referenceKeys.add(key);
    }
  }

  // حجز أرصدة المحافظ المسبقة: **قفلٌ بترتيب walletId تصاعدياً** (منع deadlock)، والكفاية
  // تُحسب على المتاح = الرصيد − المحجوز الفعّال، لا على الرصيد وحده.
  const needByWallet = new Map<number, string[]>();
  for (const r of resolved) {
    if (r.settlementMode !== "PREPAID" || r.walletId == null) continue;
    const list = needByWallet.get(r.walletId) ?? [];
    list.push(r.providerShare);
    needByWallet.set(r.walletId, list);
  }
  const walletIds = Array.from(needByWallet.keys()).sort((a, b) => a - b);

  const expiresAt = new Date(Date.now() + INTENT_TTL_MINUTES * 60_000);
  const checkoutBase = await prepareCheckoutSnapshot(tx, input, actor);
  const digitalPriceLines = resolved.map((r) => ({
    lineKey: r.line.lineKey,
    variantId: r.variantId,
    productUnitId: r.productUnitId,
    sellPrice: r.sellPrice,
  }));
  let expectedTotal: string;
  if (invoicePayload) {
    const invoicePricing = computeInvoiceIntentTotal({
      regularSubtotal: checkoutBase.expectedSubtotal,
      digitalLines: digitalPriceLines,
      sourcePayload: invoicePayload,
    });
    const regularGuard = checkoutBase.pricingGuard;
    if (!regularGuard) {
      throw new TRPCError({
        code: "INTERNAL_SERVER_ERROR",
        message: "تعذّر إنشاء لقطة حوكمة السعر قبل إصدار الكروت",
      });
    }
    const digitalPaid = resolved.filter(
      (line) =>
        invoicePricing.digitalSourceLines.get(line.line.lineKey)?.isGift !== true,
    );
    const digitalGifts = resolved.filter(
      (line) =>
        invoicePricing.digitalSourceLines.get(line.line.lineKey)?.isGift === true,
    );
    const digitalLineBelowCost = digitalPaid.some((line) =>
      money(invoicePricing.digitalLineTotals.get(line.line.lineKey) ?? "0").lt(
        money(line.providerShare),
      ),
    );
    const digitalManualDiscount = digitalPaid.some((line) =>
      lineDiscountExceedsThreshold(
        money(line.sellPrice),
        money(1),
        invoicePricing.digitalLineTotals.get(line.line.lineKey) ?? "0",
      ),
    );
    const paidCostTotal = money(regularGuard.paidCostTotal).plus(
      sumMoney(digitalPaid.map((line) => line.providerShare)),
    );
    const giftCostTotal = money(regularGuard.giftCostTotal).plus(
      sumMoney(digitalGifts.map((line) => line.providerShare)),
    );
    const referenceGross = money(regularGuard.referenceGrossTotal).plus(
      sumMoney(digitalPaid.map((line) => line.sellPrice)),
    );
    const invoiceNet = money(invoicePricing.subtotal).minus(
      money(invoicePricing.discountAmount),
    );
    const belowCost =
      regularGuard.paidLineBelowCost ||
      digitalLineBelowCost ||
      invoiceNet.lt(paidCostTotal);
    const manualDiscount =
      regularGuard.manualLineDiscountGate ||
      digitalManualDiscount ||
      invoiceDiscountExceedsThreshold(referenceGross, invoiceNet);
    const giftApprovalNeeded = giftCostTotal.gt(money(GIFT_APPROVAL_THRESHOLD));
    if (
      (belowCost || manualDiscount || giftApprovalNeeded) &&
      checkoutBase.priceOverrideApproved !== true
    ) {
      const why = belowCost
        ? "بيع بأقل من التكلفة"
        : giftApprovalNeeded
          ? "تكلفة الهدايا تتجاوز حد الإهداء"
          : "الخصم يتجاوز الحد المسموح";
      throw new TRPCError({
        code: "FORBIDDEN",
        message: intentOperationError(`${why} ويتطلب اعتماد مدير قبل إصدار أي كرت`, "اطلب اعتماد مدير ثم أعد إعداد العملية، أو صحّح السعر والخصم"),
      });
    }
    const manualInvoiceDiscount = Decimal.max(
      money(0),
      referenceGross.minus(invoiceNet),
    );
    if (manualInvoiceDiscount.gt(0)) {
      const discountApproverId =
        checkoutBase.priceOverrideApproved === true &&
        checkoutBase.priceApprovedBy != null
          ? checkoutBase.priceApprovedBy
          : actor.userId;
      const discountAuthority = await loadCurrentOperationalAuthorityTx(tx, discountApproverId);
      assertDigitalDiscountWithinCaps(
        discountAuthority,
        referenceGross,
        manualInvoiceDiscount,
        "الفاتورة المختلطة",
      );
    }
    expectedTotal = invoicePricing.total;
    if (input.paymentMethod === "CREDIT") {
      if (invoicePayload.payment != null) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: intentOperationError("الفاتورة الآجلة تحمل قبضاً نقدياً أو خارجياً", "أزل بيانات القبض واجعل كامل الإجمالي ذمّة ثم أعد الإعداد"),
        });
      }
    } else {
      assertInvoiceFullPayment(invoicePayload, {
        paymentMethod: input.paymentMethod,
        paymentAmount: expectedTotal,
        externalPaymentAttemptId: input.externalPaymentAttemptId,
        externalPaymentDeviceId: input.externalPaymentDeviceId,
      });
    }
  } else {
    expectedTotal = toDbMoney(
      sumMoney(resolved.map((r) => r.sellPrice)).plus(
        money(checkoutBase.expectedSubtotal),
      ),
    );
    if (
      resolved.some((line) => money(line.sellPrice).lt(money(line.providerShare))) &&
      checkoutBase.priceOverrideApproved !== true
    ) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: intentOperationError("سعر كرت أقل من حصة المزوّد ويتطلب اعتماد مدير قبل الإصدار", "اطلب اعتماد مدير أو صحّح سعر الكرت ثم أعد الإعداد"),
      });
    }
  }

  const digitalSellTotal = toDbMoney(sumMoney(resolved.map((r) => r.sellPrice)));
  expectedTotal = receptionIntentTotal(expectedTotal, receptionSource);
  if (receptionSource?.paymentMode === "COD") {
    if (input.customerId == null) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعذّر إعداد بيع الكروت بالدفع عند الاستلام",
          why: "الطلب لا يحمل عميلاً مسجّلاً لمتابعة ذمّة التوصيل والتوريد",
          doThis: "أدخل بيانات العميل ورقم هاتفه لربطه بسجل العملاء قبل التثبيت",
        }),
      });
    }
    const depositD = money(receptionSource.depositAmount ?? "0");
    if (depositD.lt(money(digitalSellTotal))) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "عربون الطلب أقل من قيمة الكروت والاشتراكات",
          why: `إجمالي سعر بيع الكروت والاشتراكات (${digitalSellTotal} د.ع) والمبلغ المدفوع مقدماً (${toDbMoney(depositD)} د.ع)`,
          doThis: `يجب تحصيل عربون بقيمة الكروت والاشتراكات (${digitalSellTotal} د.ع) فأكثر بالبطاقة أو نقداً لتأمين الاستلام قبل البيع بالدفع عند الاستلام`,
        }),
      });
    }
    if (depositD.gt(money(expectedTotal))) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: intentOperationError("العربون المدفوع مقدماً يتجاوز إجمالي الطلب", "راجع مبلغ العربون بحيث لا يتجاوز إجمالي الطلب"),
      });
    }
  }
  const effectiveUpfrontAmount =
    input.paymentMethod === "CREDIT"
      ? "0.00"
      : receptionSource?.paymentMode === "COD"
        ? toDbMoney(money(receptionSource.depositAmount ?? "0"))
        : expectedTotal;
  if (input.capturedDigitalPayment && !money(input.capturedDigitalPayment.amount).eq(effectiveUpfrontAmount)) throw new TRPCError({ code: "CONFLICT", message: intentOperationError("القبض الفعلي لا يطابق المبلغ المطلوب تحصيله مقدماً", "طابق القبض الأصلي من شاشة المراجعة دون قبض جديد") });
  let creditApprovalId: number | null = null;
  let creditLimitPreflight: { customerId: number; branchId: number; amount: string } | undefined;
  if (input.paymentMethod === "CREDIT") {
    const customerId = input.customerId!;
    const opening = await readOpeningWindowState(tx);
    const creditAuthorizerId =
      input.creditApprovalCapability === VERIFIED_DIGITAL_CREDIT_APPROVAL &&
      input.creditApprovedBy != null
        ? input.creditApprovedBy
        : actor.userId;
    const creditAuthority = await loadCurrentOperationalAuthorityTx(tx, creditAuthorizerId);
    const explicitCreditCap = creditAuthority.explicitCaps?.maxCreditSaleLimitIqd;
    if (!opening.active && !creditAuthority.isOwner && explicitCreditCap != null) {
      const creditCap = money(explicitCreditCap);
      if (money(expectedTotal).gt(creditCap)) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: appErrorMessage({
            what: "تجاوز سقف البيع الاجل المسموح في البطاقات الرقمية",
            why: `قيمة الفاتورة الاجلة (${money(expectedTotal).toFixed(2)} د.ع) تتجاوز سقف البيع الاجل المعتمد (${creditCap.toFixed(2)} د.ع)`,
            doThis: "اطلب اعتماد مدير يملك سقف ائتمان كاف او حول الدفع الى نقدي او بطاقة",
          }),
        });
      }
    }
    if (
      input.creditApprovalCapability === VERIFIED_DIGITAL_CREDIT_APPROVAL &&
      input.creditApprovedBy != null
    ) {
      if (input.creditApprovedBy === actor.userId) {
        throw new TRPCError({ code: "FORBIDDEN", message: intentOperationError(
          "لا يمكن اعتماد تجاوز الائتمان لنفس منفذ البيع قبل إصدار الكرت",
          "استخدم اعتماد مدير آخر أو صحح سقف العميل قبل الإصدار",
        ) });
      }
      const approval = await createApproval(tx, {
        customerId,
        branchId: input.branchId,
        maxAmount: expectedTotal,
        approvedBy: input.creditApprovedBy,
        ttlMinutes: INTENT_TTL_MINUTES,
        notes: "digital-card credit approved before provider issuance",
      });
      creditApprovalId = approval.id;
    } else if (!opening.active) {
      await assertCreditLimit(tx, customerId, expectedTotal, input.branchId, "CREDIT");
      creditLimitPreflight = { customerId, branchId: input.branchId, amount: expectedTotal };
    }
  }
  const checkoutSnapshot = { ...checkoutBase, creditApprovalId, creditLimitPreflight };

  let intentId: number;
  try {
    const intentRes = await tx.insert(digitalSaleIntents).values({
      clientRequestId: input.clientRequestId,
      branchId: input.branchId,
      shiftId: input.shiftId ?? null,
      createdBy: actor.userId,
      status: "PREPARED",
      cartFingerprint: digitalCartFingerprint(input),
      checkoutSnapshot,
      paymentMethod: input.paymentMethod,
      externalPaymentAttemptId: input.externalPaymentAttemptId ?? null,
      externalPaymentDeviceId: input.externalPaymentDeviceId?.trim() || null,
      expectedTotal,
      expiresAt,
    });
    intentId = extractInsertId(intentRes);
  } catch (error) {
    if (!isDuplicateEntry(error)) throw error;
    // سباق نقرتين: القراءة المقفلة current-read ترى الفائز بعد حسم قيد UNIQUE حتى تحت RR.
    const [winner] = await tx
      .select({
        id: digitalSaleIntents.id,
        expiresAt: digitalSaleIntents.expiresAt,
        status: digitalSaleIntents.status,
        fp: digitalSaleIntents.cartFingerprint,
        branchId: digitalSaleIntents.branchId,
        shiftId: digitalSaleIntents.shiftId,
        createdBy: digitalSaleIntents.createdBy,
        paymentMethod: digitalSaleIntents.paymentMethod,
        expectedTotal: digitalSaleIntents.expectedTotal,
        externalPaymentAttemptId: digitalSaleIntents.externalPaymentAttemptId,
        externalPaymentDeviceId: digitalSaleIntents.externalPaymentDeviceId,
        checkoutSnapshot: digitalSaleIntents.checkoutSnapshot,
        invoiceId: digitalSaleIntents.invoiceId,
      })
      .from(digitalSaleIntents)
      .where(eq(digitalSaleIntents.clientRequestId, input.clientRequestId))
      .for("update")
      .limit(1);
    if (!winner) {
      throw new TRPCError({
        code: "CONFLICT",
        message: intentOperationError(
          "محاولة الدفع أو مفتاح النيّة مستخدم في عملية أخرى",
          "افتح العملية القائمة ولا تُعِد القبض أو إصدار الكروت",
        ),
      });
    }
    if (authority.canonical) assertDigitalIntentScope(authority, winner);
    if (
      winner.fp !== digitalCartFingerprint(input) ||
      Number(winner.branchId) !== input.branchId ||
      (winner.shiftId == null ? null : Number(winner.shiftId)) !== (input.shiftId ?? null) ||
      winner.paymentMethod !== input.paymentMethod ||
      !money(winner.expectedTotal).eq(money(expectedTotal)) ||
      (winner.externalPaymentAttemptId == null
        ? null
        : Number(winner.externalPaymentAttemptId)) !==
        (input.externalPaymentAttemptId ?? null) ||
      (winner.externalPaymentDeviceId ?? null) !==
        (input.externalPaymentDeviceId?.trim() || null) ||
      (!authority.canonical && !authority.legacyElevated &&
        Number(winner.createdBy) !== actor.userId)
    ) {
      throw new TRPCError({
        code: "CONFLICT",
        message: intentOperationError(
          "تزامن مفتاح الطلب مع سلّة أو سياق مختلف",
          "ابدأ طلباً جديداً ولا تُعِد القبض أو إصدار الكروت للعملية القديمة",
        ),
      });
    }
    assertCheckoutReplay(winner.checkoutSnapshot, input);
    const refundComplete = winner.status === "CANCELLED" && await settledCancellation(tx, Number(winner.id));
    if (!["PREPARED", "EXECUTING", "EXECUTED", "NEEDS_REVIEW", "FINALIZED"].includes(winner.status) && !refundComplete) {
      throw new TRPCError({
        code: "CONFLICT",
        message: intentOperationError("المحاولة المتزامنة أُغلقت", "ابدأ طلباً جديداً قبل أي قبض أو إصدار"),
      });
    }
    if (!refundComplete && input.paymentMethod === "CARD") {
      const binding = {
        branchId: input.branchId,
        channel: digitalPaymentChannel(input.sourceType),
        method: "CARD",
        amount: effectiveUpfrontAmount,
        attemptId: input.externalPaymentAttemptId,
        deviceId: input.externalPaymentDeviceId,
        digitalSaleIntentId: Number(winner.id),
      };
      if (winner.status === "FINALIZED" && winner.invoiceId != null) await assertExternalPaymentReplay(tx, Number(winner.invoiceId), binding, actor);
      else await lockConfirmedExternalPaymentAttempt(tx, binding, actor);
    }
    return {
      intentId: Number(winner.id),
      replay: true,
      expiresAt: winner.expiresAt,
    };
  }
  if (input.paymentMethod === "CARD") {
    await lockConfirmedExternalPaymentAttempt(tx, {
      branchId: input.branchId,
      channel: digitalPaymentChannel(input.sourceType),
      method: "CARD",
      amount: effectiveUpfrontAmount,
      attemptId: input.externalPaymentAttemptId,
      deviceId: input.externalPaymentDeviceId,
      digitalSaleIntentId: intentId,
    }, actor);
  }
  await reserveIntentInventory(tx, {
    intentId,
    branchId: input.branchId,
    snapshot: checkoutSnapshot,
  });

  for (const walletId of walletIds) {
    const [wallet] = await tx
      .select({
        id: digitalWallets.id,
        name: digitalWallets.name,
        isActive: digitalWallets.isActive,
        currentBalance: digitalWallets.currentBalance,
        reservedBalance: digitalWallets.reservedBalance,
        providerId: digitalWallets.providerId,
        branchId: digitalWallets.branchId,
      })
      .from(digitalWallets)
      .where(eq(digitalWallets.id, walletId))
      .for("update");
    if (!wallet) throw new TRPCError({ code: "NOT_FOUND", message: "المحفظة غير موجودة" });
    const walletLines = resolved.filter((r) => r.walletId === walletId);
    if (
      walletLines.length === 0 ||
      walletLines.some((r) => r.providerId !== Number(wallet.providerId)) ||
      Number(wallet.branchId) !== input.branchId
    ) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: `المحفظة «${wallet.name}» لا تطابق مزوّد البطاقة وفرعها`,
      });
    }
    if (!wallet.isActive) {
      throw new TRPCError({ code: "BAD_REQUEST", message: `المحفظة «${wallet.name}» معطَّلة` });
    }

    const need = sumMoney(needByWallet.get(walletId)!);
    const available = money(wallet.currentBalance).minus(money(wallet.reservedBalance));
    if (available.lt(need)) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message:
          `رصيد «${wallet.name}» لا يكفي: المتاح ${toDbMoney(available)} والمطلوب ${toDbMoney(need)}. ` +
          `أودِع رصيداً أو أزِل بعض الكروت.`,
      });
    }

    await tx.insert(digitalWalletReservations).values({
      walletId,
      intentId,
      amount: toDbMoney(need),
      status: "ACTIVE",
    });
    await tx
      .update(digitalWallets)
      .set({ reservedBalance: toDbMoney(money(wallet.reservedBalance).plus(need)) })
      .where(eq(digitalWallets.id, walletId));
  }

  try {
    const referenceOwners = new Map<string, number>();
    for (const r of resolved) {
      const providerBasketKey = r.line.providerBasketKey?.toLowerCase() ?? null;
      const referenceOwnerItemId = providerBasketKey == null ? null : referenceOwners.get(providerBasketKey) ?? null;
      const itemResult = await tx.insert(digitalSaleIntentItems).values({
        intentId,
        lineKey: r.line.lineKey,
        providerBasketKey,
        referenceOwnerItemId,
        offeringId: r.offeringId,
        providerId: r.providerId,
        priceVersionId: r.priceVersionId,
        sellPriceSnapshot: r.sellPrice,
        providerShareSnapshot: r.providerShare,
        marginSnapshot: r.margin,
        fulfillmentStatus: "PENDING",
        providerReference: r.providerReference,
        studentCustomerId: null,
        studentNameSnapshot: r.student?.studentName ?? null,
        studentPhoneSnapshot: r.student?.studentPhone ?? null,
        guardianPhoneSnapshot: r.student?.guardianPhone ?? null,
        studentAddressSnapshot: r.student?.address ?? null,
      });
      if (providerBasketKey != null && referenceOwnerItemId == null) {
        referenceOwners.set(providerBasketKey, extractInsertId(itemResult));
      }
    }
  } catch (e) {
    if (isDupProviderRef(e)) {
      throw new TRPCError({
        code: "CONFLICT",
        message: "رقم العملية أو الاشتراك محفوظ لبيع آخر لدى المزوّد نفسه — طابق الرقم قبل المتابعة",
      });
    }
    throw e;
  }

  await auditLog(tx, actor, "digitalCards.intent.prepared", intentId, {
    branchId: input.branchId,
    items: resolved.length,
    expectedTotal,
  });

  return { intentId, replay: false, expiresAt };
}

/* ────────── تسجيل التنفيذ الخارجيّ ────────── */

export type ExecutionStatus = "SUCCESS" | "FAILED" | "UNKNOWN";

type ExecutionClaimRow = {
  intentItemId: number;
  claimToken: string;
  claimedBy: number;
  claimedAt: Date | string;
  expiresAt: Date | string;
  providerIdempotencyKey: string;
  completedAt: Date | string | null;
  isActive: number | string;
};

export interface ClaimExecutionResult {
  intentItemId: number;
  intentItemIds: number[];
  claimToken: string;
  providerIdempotencyKey: string;
  expiresAt: Date;
  replay: boolean;
}

/**
 * Claims one provider operation: an explicit basket, or one legacy item.
 * Every member resolves to the same owner lease, including competing windows.
 */
export async function claimExecution(
  tx: Tx,
  input: { intentId: number; intentItemId: number; claimToken: string },
  actor: DigitalIntentActor,
): Promise<ClaimExecutionResult> {
  const authority = await loadDigitalIntentScopeTx(tx, actor, "digitalCards.sales.claimExecution");
  const intent = await lockIntent(tx, input.intentId);
  assertDigitalIntentScope(authority, intent);
  if (!isAllowedIntentPayment(intent)) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: intentOperationError("هذه نيّة تاريخية بطريقة دفع غير مسموحة", "لا تُصدر الكرت؛ افتحها في طابور المراجعة وعالجها إدارياً"),
    });
  }
  const canRetry = digitalIntentCanRetry(authority);
  if (!["PREPARED", "EXECUTING", "NEEDS_REVIEW"].includes(intent.status)) {
    throw new TRPCError({ code: "CONFLICT", message: "هذه العملية مغلقة ولا تقبل إصدار بطاقة جديدة" });
  }
  if (intent.status === "NEEDS_REVIEW" && !digitalIntentCanRecover(authority, intent)) {
    throw new TRPCError({ code: "FORBIDDEN", message: "تحتاج هذه العملية إلى مراجعة المدير قبل إعادة الإصدار" });
  }
  if (intent.shiftId != null) {
    const [issuanceShift] = await tx
      .select({
        id: shifts.id,
        branchId: shifts.branchId,
        userId: shifts.userId,
        status: shifts.status,
        shiftType: shifts.shiftType,
      })
      .from(shifts)
      .where(eq(shifts.id, Number(intent.shiftId)))
      .for("update")
      .limit(1);
    if (
      !issuanceShift ||
      issuanceShift.status !== "OPEN" ||
      (intent.checkoutSnapshot?.sourceType === "RECEPTION" && issuanceShift.shiftType !== "RECEPTION") ||
      Number(issuanceShift.branchId) !== Number(intent.branchId) ||
      (!digitalIntentCanUseOtherShift(authority) && Number(issuanceShift.userId) !== actor.userId)
    ) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: intentOperationError("وردية النيّة أُغلقت أو تغيّر مالكها", "لا تُصدر الكرت؛ افتح عملية جديدة أو اطلب مراجعة النيّة إدارياً"),
      });
    }
  } else if (intent.paymentMethod === "CASH") {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: intentOperationError("النيّة النقدية بلا وردية مفتوحة", "افتح وردية جديدة أو اطلب مراجعة العملية إدارياً"),
    });
  }
  // هذه نقطة اللاعودة قبل لمس جهاز المزوّد. withTx يمسك بوابة الإقفال المالي
  // المشتركة، لذلك لا يستطيع إقفال الشهر العبور بين هذا الفحص والتزام المطالبة.
  // وبعد المطالبة يمنع lockPeriod الإقفال ما دامت النية غير محسومة.
  await assertPeriodOpen(tx, new Date());

  if (intent.checkoutSnapshot?.sourceType === "INVOICE") {
    await assertInvoiceSalesRepresentative(tx, parseInvoiceSourcePayload(intent.checkoutSnapshot.sourcePayload));
  }
  if (intent.checkoutSnapshot?.sourceType === "RECEPTION") parseReceptionSource(intent.checkoutSnapshot.sourcePayload, intent.paymentMethod);

  const { item, items } = await lockExecutionItems(tx, input.intentId, input.intentItemId);
  const intentItemId = Number(item.id);
  const intentItemIds = items.map((member) => Number(member.id));
  await assertOfferingsIssuable(
    tx,
    Number(intent.branchId),
    items.map((member) => Number(member.offeringId)),
  );
  await intentInventoryExemptions(
    tx,
    input.intentId,
    intent.checkoutSnapshot,
  );
  if (items.some((member) => member.fulfillmentStatus === "SUCCESS")) {
    throw new TRPCError({ code: "CONFLICT", message: "هذه البطاقة صدرت وسُجلت بنجاح بالفعل" });
  }
  if (items.some((member) => member.fulfillmentStatus !== "PENDING") && !canRetry) {
    throw new TRPCError({ code: "FORBIDDEN", message: "إعادة محاولة هذه البطاقة تحتاج إلى مراجعة المدير" });
  }

  const now = new Date();
  if (intent.expiresAt.getTime() <= now.getTime()) {
    throw new TRPCError({ code: "CONFLICT", message: "انتهت مهلة عملية البيع؛ ابدأ عملية جديدة أو راجع المدير" });
  }
  const claim = await lockExecutionClaim(tx, intentItemId);
  if (claim && claim.completedAt == null) {
    if (claim.claimToken === input.claimToken && Number(claim.claimedBy) === actor.userId) {
      return {
        intentItemId: Number(claim.intentItemId),
        intentItemIds,
        claimToken: claim.claimToken,
        providerIdempotencyKey: claim.providerIdempotencyKey,
        expiresAt: asDate(claim.expiresAt),
        replay: true,
      };
    }
    throw new TRPCError({
      code: "CONFLICT",
      message: "هذه البطاقة قيد الإصدار في نافذة أخرى؛ لا تُصدرها مرة ثانية",
    });
  }
  if (claim?.completedAt != null && item.fulfillmentStatus !== "PENDING" && !canRetry) {
    throw new TRPCError({ code: "CONFLICT", message: "نتيجة هذه البطاقة مسجلة؛ لا تبدأ إصداراً جديداً" });
  }

  const expiresAt = new Date(now.getTime() + EXECUTION_CLAIM_TTL_MINUTES * 60_000);
  const providerIdempotencyKey = claim?.providerIdempotencyKey ?? `digital-issue:${input.intentId}:${intentItemId}`;
  try {
    if (claim) {
      await tx.execute(sql`
        UPDATE digitalSaleExecutionClaims
        SET claimToken = ${input.claimToken}, claimedBy = ${actor.userId}, claimedAt = ${now},
            expiresAt = ${expiresAt}, completedAt = NULL
        WHERE intentItemId = ${intentItemId}
      `);
    } else {
      await tx.execute(sql`
        INSERT INTO digitalSaleExecutionClaims
          (intentItemId, claimToken, claimedBy, claimedAt, expiresAt, providerIdempotencyKey, completedAt)
        VALUES
          (${intentItemId}, ${input.claimToken}, ${actor.userId}, ${now}, ${expiresAt}, ${providerIdempotencyKey}, NULL)
      `);
    }
  } catch (e) {
    if (isDuplicateEntry(e)) {
      throw new TRPCError({ code: "CONFLICT", message: "رمز بدء الإصدار مستخدم في نافذة أخرى؛ أعد المحاولة" });
    }
    throw e;
  }

  if (intent.status === "PREPARED") {
    await tx.update(digitalSaleIntents).set({ status: "EXECUTING" }).where(eq(digitalSaleIntents.id, input.intentId));
  }
  await auditLog(tx, actor, "digitalCards.intent.executionClaimed", input.intentId, {
    itemId: intentItemId,
    itemIds: intentItemIds,
    providerIdempotencyKey,
    expiresAt,
  });
  return { intentItemId, intentItemIds, claimToken: input.claimToken, providerIdempotencyKey, expiresAt, replay: false };
}

export async function markExecution(
  tx: Tx,
  input: { intentId: number; intentItemId: number; claimToken: string; status: ExecutionStatus; providerReference?: string | null },
  actor: DigitalIntentActor,
): Promise<{ itemId: number; itemIds: number[]; status: ExecutionStatus; allSettled: boolean; idempotent: boolean }> {
  const authority = await loadDigitalIntentScopeTx(tx, actor, "digitalCards.sales.markExecution");
  const intent = await lockIntent(tx, input.intentId);
  assertDigitalIntentScope(authority, intent);
  if (!isAllowedIntentPayment(intent)) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: intentOperationError("هذه نيّة تاريخية بطريقة دفع غير مسموحة", "لا تسجل إصداراً جديداً؛ عالج النيّة من طابور المراجعة"),
    });
  }
  if (!["PREPARED", "EXECUTING", "EXECUTED", "NEEDS_REVIEW"].includes(intent.status)) {
    throw new TRPCError({
      code: "CONFLICT",
      message: `حالة النية الرقمية (${intent.status}) نهائية ولا تقبل التعديل`,
    });
  }
  const canRetry = digitalIntentCanRetry(authority);

  const { item, items } = await lockExecutionItems(tx, input.intentId, input.intentItemId);
  const intentItemId = Number(item.id);
  const itemIds = items.map((member) => Number(member.id));

  const capturedRef = normalizeDigitalSaleReference(item.providerReference);
  const submittedRef = normalizeDigitalSaleReference(input.providerReference);
  if (capturedRef && submittedRef && capturedRef !== submittedRef) {
    throw new TRPCError({
      code: "CONFLICT",
      message: "رقم العملية تغيّر بعد حجز البيع — أوقف التنفيذ وطابق الرقم المحفوظ",
    });
  }
  const ref = capturedRef || submittedRef || null;
  const claim = await lockExecutionClaim(tx, intentItemId);
  if (!claim || claim.claimToken !== input.claimToken || Number(claim.claimedBy) !== actor.userId) {
    throw new TRPCError({ code: "CONFLICT", message: "ابدأ إصدار البطاقة من هذه النافذة قبل تسجيل النتيجة" });
  }

  // A completed claim can only replay its exact recorded result.
  if (claim.completedAt != null && items.every((member) => member.fulfillmentStatus === input.status && (member.providerReference ?? null) === ref)) {
    return { itemId: intentItemId, itemIds, status: input.status, allSettled: await allItemsSettled(tx, input.intentId), idempotent: true };
  }
  if (claim.completedAt != null) {
    throw new TRPCError({ code: "CONFLICT", message: "نتيجة مطالبة الإصدار هذه سُجلت بالفعل ولا يمكن تغييرها" });
  }
  // Expiry opens the lease to a new claimant; it does not invalidate the
  // current token by itself. Until a reclaim actually replaces the token, the
  // original window must still be able to record a card it may have issued.
  if (intent.status === "EXECUTED") {
    throw new TRPCError({ code: "CONFLICT", message: "نتيجة النيّة المنفذة نهائية؛ نجاح الكرت غير قابل للتغيير" });
  }

  // **لا رجوع عن النجاح من الكاشير**: الكرت صدر فعلاً؛ التصحيح قرارٌ إداريّ (عكسٌ موثَّق).
  if (items.some((member) => member.fulfillmentStatus === "SUCCESS")) {
    throw new TRPCError({
      code: "CONFLICT",
      message: appErrorMessage({
        what: "لا يمكن تعديل بطاقة رقمية صدرت بنجاح",
        why: "البطاقة أُصدرت فعلياً ولا يقبل النظام التراجع عن إصدارها من شاشة الكاشير",
        doThis: "أكمل الفاتورة أو اطلب من المدير عكس البطاقة أو شطبها أصولياً",
      }),
    });
  }
  if (items.some((member) => member.fulfillmentStatus !== "PENDING") && !canRetry) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: appErrorMessage({
        what: "يتطلب تصحيح نتيجة البطاقة الرقمية مراجعة المدير",
        why: "سُجّلت نتيجة سابقة على هذه البطاقة ولا يملك الكاشير تعديلها منفرداً",
        doThis: "اطلب من مدير الفرع مراجعة العملية واعتماد التصحيح",
      }),
    });
  }

  // الرقم مطلوب لكل بطاقة/اشتراك. سياسة المزوّد القديمة لا تعطل حفظ دليل البيع الداخلي.
  const [provider] = await tx
    .select({ referencePolicy: digitalProviders.referencePolicy, name: suppliers.name })
    .from(digitalProviders)
    .innerJoin(suppliers, eq(digitalProviders.supplierId, suppliers.id))
    .where(eq(digitalProviders.id, Number(item.providerId)))
    .limit(1);
  const providerRefPolicy = provider?.referencePolicy ?? "REQUIRED";
  if (input.status === "SUCCESS" && providerRefPolicy === "REQUIRED" && !ref) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "تعذر تاكيد اصدار البطاقة",
        why: `رقم العملية او الاشتراك مطلوب لدى ${provider?.name ?? "المزود"}`,
        doThis: "ادخل رقم العملية الظاهر على ايصال جهاز المزود ثم اعد التاكيد",
      }),
    });
  }

  try {
    await tx
      .update(digitalSaleIntentItems)
      .set({
        fulfillmentStatus: input.status,
        providerReference: ref,
        confirmedBy: actor.userId,
        confirmedAt: new Date(),
      })
      .where(inArray(digitalSaleIntentItems.id, itemIds));
    await tx.execute(sql`
      UPDATE digitalSaleExecutionClaims
      SET completedAt = ${new Date()}
      WHERE intentItemId = ${intentItemId} AND claimToken = ${input.claimToken} AND completedAt IS NULL
    `);
  } catch (e) {
    // القيد الفريد `uq_dsii_provider_ref` (هجرة 0127). drizzle يغلّف خطأ السائق ⇒ نفكّ
    // سلسلة `cause` كما في `isDupUserId` بـemployeeService (نفس الاصطلاح).
    if (isDupProviderRef(e)) {
      throw new TRPCError({
        code: "CONFLICT",
        message: "رقم المرجع مسجَّل لكرتٍ آخر من هذا المزوّد — تحقّق من الرقم",
      });
    }
    throw e;
  }

  if (intent.status === "PREPARED") {
    await tx.update(digitalSaleIntents).set({ status: "EXECUTING" }).where(eq(digitalSaleIntents.id, input.intentId));
  }

  const allSettled = await allItemsSettled(tx, input.intentId);
  if (allSettled) {
    const anyFailed = await hasNonSuccess(tx, input.intentId);
    await tx
      .update(digitalSaleIntents)
      .set({ status: anyFailed ? "NEEDS_REVIEW" : "EXECUTED" })
      .where(eq(digitalSaleIntents.id, input.intentId));
  }

  await auditLog(tx, actor, "digitalCards.intent.execution", input.intentId, {
    itemId: intentItemId,
    itemIds,
    status: input.status,
    hasReference: ref != null,
  });

  return { itemId: intentItemId, itemIds, status: input.status, allSettled, idempotent: false };
}

/* ────────── الإلغاء والانتهاء ────────── */

export type CancelIntentInput = {
  intentId?: number;
  clientRequestId?: string;
  branchId?: number;
  authoritativeBranchId?: number;
  shiftId?: number | null;
  paymentMethod?: "CASH" | "CARD" | "CREDIT";
  sourceType?: "POS" | "INVOICE" | "RECEPTION";
  cartFingerprint?: string;
  reason?: string | null;
  approvedBy?: number | null;
  releaseWorkspaceAfterReview?: boolean;
  unreadableOverride?: {
    scopeKey: string;
    rawSha256: string;
    excludeClientRequestIds?: string[];
  };
};

export type CancelIntentResult = {
  intentId: number;
  outcome: "CANCELLED" | "NEEDS_REVIEW" | "FINALIZED";
  noAdmissionClosed?: boolean;
  cancelledWithoutExecution?: boolean;
  terminalClosed?: boolean;
  releasedToReview?: boolean;
  quarantined?: boolean;
  preserveCart?: boolean;
  alreadyFinalized?: boolean;
  sale?: FinalizeResult;
};

export async function resolveCancelTargetBranchId(
  input: Pick<CancelIntentInput, "intentId" | "clientRequestId" | "branchId">,
  scopedBranchId: number | null,
  dbArg?: DB,
): Promise<number> {
  const db = dbArg ?? getDb();
  if (!db) {
    throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "قاعدة البيانات غير مهيّأة" });
  }
  let targetBranchId: number | null = null;
  if (input.intentId != null) {
    const [row] = await db
      .select({ branchId: digitalSaleIntents.branchId })
      .from(digitalSaleIntents)
      .where(eq(digitalSaleIntents.id, input.intentId))
      .limit(1);
    if (!row) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "تعذّر العثور على العملية الرقمية",
          why: `لا يوجد سجل عملية رقمية بالمعرّف #${input.intentId}`,
          doThis: "حدّث الشاشة وتحقق من حالة العملية في سجل الفواتير أو طابور المراجعة",
        }),
      });
    }
    targetBranchId = Number(row.branchId);
  } else if (input.clientRequestId != null) {
    const [row] = await db
      .select({ branchId: digitalSaleIntents.branchId })
      .from(digitalSaleIntents)
      .where(eq(digitalSaleIntents.clientRequestId, input.clientRequestId))
      .limit(1);
    targetBranchId = row ? Number(row.branchId) : (scopedBranchId ?? input.branchId ?? null);
  } else {
    targetBranchId = scopedBranchId ?? input.branchId ?? null;
  }
  if (targetBranchId == null || !Number.isFinite(targetBranchId) || targetBranchId <= 0) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "تعذّر تحديد الفرع المرتبط بالعملية الرقمية",
        why: "طلب الإلغاء أو المعالجة لم يتضمن معرّف فرع صالحاً",
        doThis: "أعد تحميل تبويب نقطة البيع وتأكد من اختيار الفرع قبل المحاولة",
      }),
    });
  }
  if (scopedBranchId != null && targetBranchId !== scopedBranchId) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: appErrorMessage({
        what: "تعذّر تنفيذ الإجراء على العملية الرقمية",
        why: "العملية تتبع فرعاً آخر خارج نطاق صلاحية حسابك",
        doThis: "اطلب اعتماد مدير الفرع المعني أو مالك النظام",
      }),
    });
  }
  return targetBranchId;
}

async function expireOpenExecutionClaimTimers(tx: Tx, intentId: number): Promise<void> {
  await tx.execute(sql`
    UPDATE digitalSaleExecutionClaims c
    INNER JOIN digitalSaleIntentItems i ON i.id = c.intentItemId
    SET c.expiresAt = CURRENT_TIMESTAMP(3)
    WHERE i.intentId = ${intentId}
      AND c.completedAt IS NULL
      AND c.expiresAt > CURRENT_TIMESTAMP(3)
  `);
}

async function resolveFallbackShiftForBranchTx(
  tx: Tx,
  branchId: number,
  preferredShiftId: number | null | undefined,
  preferredUserId: number,
  allowOtherUserShift: boolean,
): Promise<{ shiftId: number | null; shiftUserId: number }> {
  if (preferredShiftId != null && preferredShiftId > 0) {
    const [shiftRow] = await tx
      .select({ id: shifts.id, branchId: shifts.branchId, userId: shifts.userId })
      .from(shifts)
      .where(eq(shifts.id, preferredShiftId))
      .for("update")
      .limit(1);
    if (shiftRow) {
      if (Number(shiftRow.branchId) !== branchId) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: appErrorMessage({
            what: "تعذّر ربط المحاولة بالوردية المحفوظة",
            why: "الوردية المحددة تتبع فرعاً مختلفاً عن فرع العملية",
            doThis: "استخدم زر معالجة وفك القفل باعتماد مدير الفرع الحالي",
          }),
        });
      }
      if (Number(shiftRow.userId) !== preferredUserId && !allowOtherUserShift) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: appErrorMessage({
            what: "تعذّر إغلاق المحاولة من حساب كاشير مختلف",
            why: "الوردية المحفوظة في هذا التبويب تخص موظفاً آخر",
            doThis: "سجّل الدخول بحساب الموظف صاحب العملية أو اطلب معالجة وفك القفل باعتماد المدير",
          }),
        });
      }
      return { shiftId: Number(shiftRow.id), shiftUserId: Number(shiftRow.userId) };
    }
  }
  const [ownShift] = await tx
    .select({ id: shifts.id, userId: shifts.userId })
    .from(shifts)
    .where(and(eq(shifts.branchId, branchId), eq(shifts.userId, preferredUserId)))
    .orderBy(desc(shifts.id))
    .for("update")
    .limit(1);
  if (ownShift) {
    return { shiftId: Number(ownShift.id), shiftUserId: Number(ownShift.userId) };
  }
  if (allowOtherUserShift) {
    const [anyBranchShift] = await tx
      .select({ id: shifts.id, userId: shifts.userId })
      .from(shifts)
      .where(eq(shifts.branchId, branchId))
      .orderBy(desc(shifts.id))
      .for("update")
      .limit(1);
    if (anyBranchShift) {
      return { shiftId: Number(anyBranchShift.id), shiftUserId: Number(anyBranchShift.userId) };
    }
  }
  return { shiftId: null, shiftUserId: preferredUserId };
}

/**
 * إلغاء نيّة **لم يُنفَّذ منها شيء**: يحرّر الحجوزات ويعيد الرصيد المحجوز.
 * وجودُ بندٍ ناجحٍ واحد أو قبضٍ مؤكد يمنع الإلغاء ⇒ تنتقل إلى NEEDS_REVIEW أو تُحسم باعتماد المدير.
 */
export async function cancelIntent(
  tx: Tx,
  input: CancelIntentInput,
  actor: DigitalIntentActor,
): Promise<CancelIntentResult> {
  const authority = await loadDigitalIntentScopeTx(tx, actor, "digitalCards.sales.cancelIntent");
  const liveActor = await resolveApprovalActor(tx, actor, { current: true });
  const now = new Date();

  // ── الفئة D: عزل سجل محلي تالف باعتماد مدير مستقل أو مالك النظام ──
  if (input.unreadableOverride != null) {
    const targetBranchId = input.authoritativeBranchId ?? input.branchId;
    if (!targetBranchId) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعذّر عزل السجل المحلي التالف",
          why: "لم يُحدَّد الفرع المرتبط بالتبويب الحالي",
          doThis: "اختر الفرع في شاشة نقطة البيع ثم أعد تنفيذ اعتماد المدير",
        }),
      });
    }
    const cleanReason = (input.reason ?? "").trim();
    if (cleanReason.length < 5) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "سبب عزل السجل التالف قصير جداً",
          why: "التوثيق الرقابي يتطلب سبباً واضحاً لا يقل عن 5 أحرف",
          doThis: "اكتب وصفاً موجزاً لسبب عزل السجل التالف ثم أعد التأكيد",
        }),
      });
    }
    if (!liveActor.isOwner && (input.approvedBy == null || input.approvedBy === actor.userId)) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: appErrorMessage({
          what: "يلزم اعتماد مدير مستقل لعزل السجل المحلي التالف",
          why: "فصل المهام يتطلب اعتماد مدير الفرع (أو المالك) قبل فك قفل سجل غير مقروء",
          doThis: "امسح شارة المدير أو أدخل اسم المستخدم وكلمة المرور الخاصة به",
        }),
      });
    }
    assertDigitalIntentScope(authority, { createdBy: actor.userId, branchId: targetBranchId });
    const excluded = new Set(input.unreadableOverride.excludeClientRequestIds ?? []);

    const openIntents = await tx
      .select()
      .from(digitalSaleIntents)
      .where(
        and(
          eq(digitalSaleIntents.branchId, targetBranchId),
          eq(digitalSaleIntents.createdBy, actor.userId),
          inArray(digitalSaleIntents.status, ["PREPARED", "EXECUTING", "EXECUTED"]),
          notInArray(digitalSaleIntents.paymentMethod, ["GIFT", "PETTY_CASH"]),
        ),
      )
      .orderBy(asc(digitalSaleIntents.id))
      .for("update");

    let cancelledOpen = 0;
    let movedToReview = 0;
    for (const row of openIntents) {
      if (excluded.has(row.clientRequestId)) continue;
      const rowId = Number(row.id);
      const unsafe = await hasUnsafeExecution(tx, rowId);
      const hasCapture = row.externalPaymentAttemptId != null || isCapturedReceptionCash(row.paymentMethod, row.checkoutSnapshot);
      if (unsafe || hasCapture) {
        await expireOpenExecutionClaimTimers(tx, rowId);
        await tx.update(digitalSaleIntents).set({ status: "NEEDS_REVIEW" }).where(eq(digitalSaleIntents.id, rowId));
        movedToReview++;
      } else {
        await deleteExecutionClaims(tx, rowId);
        await releaseReservations(tx, rowId);
        await tx.update(digitalSaleIntentItems).set({ providerReference: null }).where(eq(digitalSaleIntentItems.intentId, rowId));
        await tx.update(digitalSaleIntents).set({ status: "CANCELLED" }).where(eq(digitalSaleIntents.id, rowId));
        cancelledOpen++;
      }
    }

    const orphanCaptures = await tx
      .select()
      .from(externalPaymentAttempts)
      .where(
        and(
          eq(externalPaymentAttempts.createdBy, actor.userId),
          eq(externalPaymentAttempts.branchId, targetBranchId),
          eq(externalPaymentAttempts.state, "CONFIRMED"),
          isNull(externalPaymentAttempts.consumedAt),
          isNull(externalPaymentAttempts.invoiceId),
          isNull(externalPaymentAttempts.receiptId),
          like(externalPaymentAttempts.requestId, "%:card"),
        ),
      )
      .for("update");

    const { shiftId: fallbackShiftId } = await resolveFallbackShiftForBranchTx(tx, targetBranchId, input.shiftId, actor.userId, true);
    let materializedCaptures = 0;
    for (const attempt of orphanCaptures) {
      const reqClientId = attempt.requestId.slice(0, -5);
      if (!reqClientId || excluded.has(reqClientId)) continue;
      const [alreadyLinked] = await tx
        .select({ id: digitalSaleIntents.id })
        .from(digitalSaleIntents)
        .where(eq(digitalSaleIntents.clientRequestId, reqClientId))
        .limit(1);
      if (alreadyLinked || fallbackShiftId == null) continue;
      const fp = createHash("sha256").update(`quarantine-orphan:${reqClientId}`).digest("hex");
      await tx.insert(digitalSaleIntents).values({
        branchId: targetBranchId,
        shiftId: fallbackShiftId,
        createdBy: Number(attempt.createdBy),
        clientRequestId: reqClientId,
        cartFingerprint: fp,
        paymentMethod: "CARD",
        externalPaymentAttemptId: Number(attempt.id),
        externalPaymentDeviceId: attempt.deviceId,
        status: "NEEDS_REVIEW",
        expectedTotal: toDbMoney(attempt.amount),
        expiresAt: now,
        checkoutSnapshot: {
          version: 1,
          requestFingerprint: fp,
          customerId: null,
          priceTier: "RETAIL",
          sourceType: attempt.channel === "PRINT_POS" ? "RECEPTION" : "POS",
          regularLines: [],
          expectedSubtotal: "0.00",
          unadmittedCapture: {
            deviceId: attempt.deviceId,
            reason: `unreadable-quarantine:${cleanReason}`.slice(0, 500),
            command: { clientRequestId: reqClientId, branchId: targetBranchId },
          },
        },
      });
      materializedCaptures++;
    }

    await logAuditTx(
      tx,
      { userId: actor.userId, branchId: targetBranchId },
      {
        action: "digitalCards.workspace.unreadableQuarantined",
        entityType: "digitalSaleIntent",
        entityId: input.unreadableOverride.rawSha256.slice(0, 32),
        newValue: {
          approvedBy: input.approvedBy ?? actor.userId,
          reason: cleanReason,
          scopeKey: input.unreadableOverride.scopeKey,
          rawSha256: input.unreadableOverride.rawSha256,
          cancelledOpen,
          movedToReview,
          materializedCaptures,
        },
      },
    );
    return { intentId: 0, outcome: "CANCELLED", quarantined: true, preserveCart: false };
  }

  // ── تحديد أو إنشاء النيّة المستهدفة (الفئات A / B / C) ──
  let intent: typeof digitalSaleIntents.$inferSelect | null = null;
  if (input.intentId != null) {
    intent = await lockIntent(tx, input.intentId);
  } else if (input.clientRequestId != null) {
    const [found] = await tx
      .select()
      .from(digitalSaleIntents)
      .where(eq(digitalSaleIntents.clientRequestId, input.clientRequestId))
      .for("update")
      .limit(1);
    intent = found ?? null;
  } else {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "بيانات إلغاء العملية الرقمية غير مكتملة",
        why: "لم يُمرَّر رقم العملية ولا مفتاح الطلب المحلي",
        doThis: "أعد تحميل شاشة نقطة البيع ثم اضغط زر الإلغاء أو المعالجة مرة أخرى",
      }),
    });
  }

  if (!intent) {
    const clientRequestId = input.clientRequestId!;
    const targetBranchId = input.authoritativeBranchId ?? input.branchId;
    if (!targetBranchId) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعذّر إغلاق المحاولة الرقمية غير المكتملة",
          why: "لم يُحدَّد الفرع المرتبط بالمحاولة المحفوظة",
          doThis: "تأكد من اختيار الفرع أو اطلب معالجة مدير الفرع",
        }),
      });
    }
    const allowOtherShift = digitalIntentCanUseOtherShift(authority) || input.approvedBy != null || liveActor.isOwner === true;
    if (!allowOtherShift) {
      assertDigitalIntentScope(authority, { createdBy: actor.userId, branchId: targetBranchId });
    }
    const { shiftId: resolvedShiftId, shiftUserId } = await resolveFallbackShiftForBranchTx(
      tx,
      targetBranchId,
      input.shiftId,
      actor.userId,
      allowOtherShift,
    );
    const [proof] = await tx
      .select()
      .from(externalPaymentAttempts)
      .where(
        and(
          eq(externalPaymentAttempts.createdBy, shiftUserId),
          eq(externalPaymentAttempts.requestId, `${clientRequestId}:card`),
        ),
      )
      .for("update")
      .limit(1);

    if (
      proof &&
      proof.state === "CONFIRMED" &&
      proof.consumedAt == null &&
      proof.invoiceId == null &&
      proof.receiptId == null
    ) {
      if (resolvedShiftId == null) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: appErrorMessage({
            what: "تعذّر تحويل قبض البطاقة المؤكد إلى طابور المراجعة",
            why: "لا توجد أي وردية مسجلة في هذا الفرع لربط سجل المراجعة بها",
            doThis: "افتح وردية في الفرع أولاً ثم أعد تنفيذ معالجة وفك القفل باعتماد المدير",
          }),
        });
      }
      const fp = input.cartFingerprint ?? createHash("sha256").update(`orphan-card:${clientRequestId}`).digest("hex");
      const inserted = await tx.insert(digitalSaleIntents).values({
        branchId: targetBranchId,
        shiftId: resolvedShiftId,
        createdBy: Number(proof.createdBy),
        clientRequestId,
        cartFingerprint: fp,
        paymentMethod: "CARD",
        externalPaymentAttemptId: Number(proof.id),
        externalPaymentDeviceId: proof.deviceId,
        status: "NEEDS_REVIEW",
        expectedTotal: toDbMoney(proof.amount),
        expiresAt: now,
        checkoutSnapshot: {
          version: 1,
          requestFingerprint: fp,
          customerId: null,
          priceTier: "RETAIL",
          sourceType: proof.channel === "PRINT_POS" ? "RECEPTION" : (input.sourceType ?? "POS"),
          regularLines: [],
          expectedSubtotal: "0.00",
          unadmittedCapture: {
            deviceId: proof.deviceId,
            reason: (input.reason ?? "orphan-confirmed-card-capture").slice(0, 500),
            command: { clientRequestId, branchId: targetBranchId, shiftId: resolvedShiftId },
          },
        },
      });
      intent = await lockIntent(tx, extractInsertId(inserted));
    } else {
      // ── الفئة A: لا نيّة خادمية ولا قبض بطاقة مؤكد ──
      if (
        proof &&
        proof.state === "INITIATED" &&
        proof.confirmedAt == null &&
        proof.consumedAt == null &&
        proof.invoiceId == null &&
        proof.receiptId == null
      ) {
        await tx.delete(externalPaymentAttempts).where(eq(externalPaymentAttempts.id, Number(proof.id)));
      }
      const rejectionReason = (input.reason ?? "cashier-cancelled-unadmitted-attempt").slice(0, 500);
      if (resolvedShiftId == null) {
        await logAuditTx(
          tx,
          { userId: actor.userId, branchId: targetBranchId },
          {
            action: "digitalCards.admission.closedWithoutPayment",
            entityType: "digitalSaleIntent",
            entityId: clientRequestId,
            newValue: { reason: rejectionReason, confirmedNoPayment: true, clientRequestId },
          },
        );
        return { intentId: 0, outcome: "CANCELLED", noAdmissionClosed: true, preserveCart: true };
      }
      const fp = input.cartFingerprint ?? createHash("sha256").update(`unadmitted-cancel:${clientRequestId}`).digest("hex");
      const inserted = await tx.insert(digitalSaleIntents).values({
        branchId: targetBranchId,
        shiftId: resolvedShiftId,
        createdBy: shiftUserId,
        clientRequestId,
        cartFingerprint: fp,
        paymentMethod: input.paymentMethod ?? "CASH",
        status: "CANCELLED",
        expectedTotal: "0.00",
        expiresAt: now,
        checkoutSnapshot: {
          version: 1,
          requestFingerprint: fp,
          customerId: null,
          priceTier: "RETAIL",
          sourceType: input.sourceType ?? "POS",
          regularLines: [],
          expectedSubtotal: "0.00",
          noAdmissionClosed: {
            reason: rejectionReason,
            confirmedNoPaymentBy: input.approvedBy ?? actor.userId,
            closedAt: now.toISOString(),
          },
        },
      });
      const newIntentId = extractInsertId(inserted);
      await logAuditTx(
        tx,
        { userId: actor.userId, branchId: targetBranchId },
        {
          action: "digitalCards.admission.closedWithoutPayment",
          entityType: "digitalSaleIntent",
          entityId: String(newIntentId),
          newValue: { reason: rejectionReason, confirmedNoPayment: true, clientRequestId },
        },
      );
      return { intentId: newIntentId, outcome: "CANCELLED", noAdmissionClosed: true, preserveCart: true };
    }
  }

  const intentId = Number(intent.id);
  if (intent.paymentMethod === "GIFT" || intent.paymentMethod === "PETTY_CASH") {
    throw new TRPCError({
      code: "CONFLICT",
      message: appErrorMessage({
        what: "لا يمكن إلغاء هذه العملية من مسار مبيعات التجزئة",
        why: "هذه النية مرتبطة بسند هدية أو نثرية بطاقات رقمية وليست عملية بيع كاشير",
        doThis: "عالج السند أو ألغه من شاشة الهدايا أو شاشة المصروفات المرتبطة به",
      }),
    });
  }
  if (input.approvedBy == null) {
    assertDigitalIntentScope(authority, intent);
  } else if (input.authoritativeBranchId != null && Number(intent.branchId) !== input.authoritativeBranchId) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: appErrorMessage({
        what: "اعتماد المدير لا يطابق فرع العملية",
        why: `العملية الرقمية #${intentId} تتبع فرعاً مختلفاً عن الفرع الذي اعتُمِد عليه التفويض`,
        doThis: "اعتمد المعالجة بحساب مدير الفرع التابع للعملية أو بحساب مالك النظام",
      }),
    });
  }

  if (intent.status === "FINALIZED") {
    if (input.clientRequestId != null || input.releaseWorkspaceAfterReview) {
      return { intentId, outcome: "FINALIZED", alreadyFinalized: true };
    }
    throw new TRPCError({
      code: "CONFLICT",
      message: `حالة النية الرقمية (${intent.status}) نهائية ولا تقبل الإلغاء`,
    });
  }

  if (intent.status === "CANCELLED") {
    const isNoAdm = intent.checkoutSnapshot?.noAdmissionClosed != null;
    const isPreExec = intent.checkoutSnapshot?.cancelledWithoutExecution != null;
    const isTermClosed = await terminalClosedWithoutPendingCapture(tx, intent);
    return {
      intentId,
      outcome: "CANCELLED",
      ...(isNoAdm ? { noAdmissionClosed: true, preserveCart: true } : {}),
      ...(isPreExec ? { cancelledWithoutExecution: true, preserveCart: true } : {}),
      ...(!isNoAdm && !isPreExec && isTermClosed ? { terminalClosed: true, preserveCart: false } : {}),
    };
  }

  if (["EXPIRED", "WRITTEN_OFF"].includes(intent.status)) {
    if ((input.clientRequestId != null || input.releaseWorkspaceAfterReview) && await terminalClosedWithoutPendingCapture(tx, intent)) {
      return { intentId, outcome: "CANCELLED", terminalClosed: true, preserveCart: false };
    }
    throw new TRPCError({
      code: "CONFLICT",
      message: `حالة النية الرقمية (${intent.status}) نهائية ولا تقبل الإلغاء`,
    });
  }

  if (!["PREPARED", "EXECUTING", "EXECUTED", "NEEDS_REVIEW", "WRITEOFF_PENDING"].includes(intent.status)) {
    throw new TRPCError({
      code: "CONFLICT",
      message: `حالة النية الرقمية (${intent.status}) نهائية ولا تقبل الإلغاء`,
    });
  }

  // ربط أي محاولة بطاقة CONFIRMED غير مربوطة قبل اتخاذ قرار الإلغاء
  if (intent.externalPaymentAttemptId == null) {
    const [unlinkedProof] = await tx
      .select()
      .from(externalPaymentAttempts)
      .where(
        and(
          eq(externalPaymentAttempts.createdBy, Number(intent.createdBy)),
          eq(externalPaymentAttempts.requestId, `${intent.clientRequestId}:card`),
        ),
      )
      .for("update")
      .limit(1);
    if (
      unlinkedProof &&
      unlinkedProof.state === "CONFIRMED" &&
      unlinkedProof.consumedAt == null &&
      unlinkedProof.invoiceId == null &&
      unlinkedProof.receiptId == null
    ) {
      await tx
        .update(digitalSaleIntents)
        .set({
          externalPaymentAttemptId: Number(unlinkedProof.id),
          externalPaymentDeviceId: unlinkedProof.deviceId,
        })
        .where(eq(digitalSaleIntents.id, intentId));
      intent.externalPaymentAttemptId = Number(unlinkedProof.id);
      intent.externalPaymentDeviceId = unlinkedProof.deviceId;
    }
  }

  const unsafe = await hasUnsafeExecution(tx, intentId);
  const hasConfirmedExternalPayment =
    (intent.externalPaymentAttemptId != null && !(await terminalClosedWithoutPendingCapture(tx, intent))) ||
    isCapturedReceptionCash(intent.paymentMethod, intent.checkoutSnapshot);

  // ── الفئة B: نية PREPARED / EXECUTING بلا أي كرت صادر وبلا مطالبة مفتوحة وبلا قبض ──
  if (!unsafe && !hasConfirmedExternalPayment && ["PREPARED", "EXECUTING"].includes(intent.status)) {
    await deleteExecutionClaims(tx, intentId);
    await releaseReservations(tx, intentId);
    await tx
      .update(digitalSaleIntentItems)
      .set({ providerReference: null })
      .where(eq(digitalSaleIntentItems.intentId, intentId));
    const nextSnapshot = intent.checkoutSnapshot
      ? {
          ...intent.checkoutSnapshot,
          cancelledWithoutExecution: {
            by: actor.userId,
            at: now.toISOString(),
            reason: input.reason ?? null,
          },
        }
      : null;
    await tx
      .update(digitalSaleIntents)
      .set({
        status: "CANCELLED",
        ...(nextSnapshot ? { checkoutSnapshot: nextSnapshot } : {}),
      })
      .where(eq(digitalSaleIntents.id, intentId));
    await auditLog(tx, actor, "digitalCards.intent.cancelled", intentId, { reason: input.reason ?? null });
    return { intentId, outcome: "CANCELLED", cancelledWithoutExecution: true, preserveCart: true };
  }

  // ── الفئة C: قبض مؤكد أو كرت صادر أو عملية في طابور المراجعة ──
  const canSessionManage =
    liveActor.isOwner === true ||
    authority.legacyElevated ||
    digitalIntentCanRecover(authority, intent);
  const hasManagerAuthorization = input.approvedBy != null || canSessionManage;

  if (hasManagerAuthorization && (input.releaseWorkspaceAfterReview || input.approvedBy != null)) {
    const intentItems = await tx
      .select({ id: digitalSaleIntentItems.id, fulfillmentStatus: digitalSaleIntentItems.fulfillmentStatus })
      .from(digitalSaleIntentItems)
      .where(eq(digitalSaleIntentItems.intentId, intentId))
      .for("update");
    const allItemsSuccess = intentItems.length > 0 && intentItems.every((it) => it.fulfillmentStatus === "SUCCESS");
    const [intentShift] = intent.shiftId != null
      ? await tx
          .select({ status: shifts.status })
          .from(shifts)
          .where(eq(shifts.id, Number(intent.shiftId)))
          .limit(1)
      : [];

    if (
      allItemsSuccess &&
      intent.checkoutSnapshot?.unadmittedCapture == null &&
      (intent.shiftId == null || intentShift?.status === "OPEN") &&
      intent.status !== "WRITEOFF_PENDING"
    ) {
      if (intent.status !== "NEEDS_REVIEW") {
        await tx.update(digitalSaleIntents).set({ status: "NEEDS_REVIEW" }).where(eq(digitalSaleIntents.id, intentId));
      }
      const managerUserId = input.approvedBy ?? actor.userId;
      const mgrSnap = await loadOperationUserTx(tx, managerUserId);
      const managerActor: DigitalIntentActor = {
        userId: managerUserId,
        role: mgrSnap.role,
        branchId: mgrSnap.branchId ?? Number(intent.branchId),
        isOwner: mgrSnap.isOwner === true,
        operationAuthority: routeOperationAuthority({ ...mgrSnap, id: managerUserId }, "digitalCards.sales.recover"),
      };
      const sale = await recoverNeedsReview(tx, intentId, managerActor);
      return { intentId, outcome: "FINALIZED", sale };
    }

    if (input.releaseWorkspaceAfterReview) {
      const nextSnapshot = intent.checkoutSnapshot
        ? {
            ...intent.checkoutSnapshot,
            releasedToReview: {
              by: input.approvedBy ?? actor.userId,
              at: new Date().toISOString(),
              reason: input.reason ?? null,
            },
          }
        : intent.checkoutSnapshot;
      if (!["NEEDS_REVIEW", "WRITEOFF_PENDING"].includes(intent.status)) {
        await tx
          .update(digitalSaleIntents)
          .set({ status: "NEEDS_REVIEW", checkoutSnapshot: nextSnapshot })
          .where(eq(digitalSaleIntents.id, intentId));
        await auditLog(tx, actor, "digitalCards.intent.needsReview", intentId, {
          reason: input.reason ?? (hasConfirmedExternalPayment ? "cancel-after-confirmed-external-payment" : "cancel-after-execution"),
        });
      } else if (nextSnapshot !== intent.checkoutSnapshot) {
        await tx
          .update(digitalSaleIntents)
          .set({ checkoutSnapshot: nextSnapshot })
          .where(eq(digitalSaleIntents.id, intentId));
      }
      await expireOpenExecutionClaimTimers(tx, intentId);
      await logAuditTx(
        tx,
        { userId: actor.userId, branchId: Number(intent.branchId) },
        {
          action: "digitalCards.workspace.releasedToServerReview",
          entityType: "digitalSaleIntent",
          entityId: String(intentId),
          newValue: {
            approvedBy: input.approvedBy ?? actor.userId,
            reason: input.reason ?? "workspace-released-to-server-review",
            clientRequestId: intent.clientRequestId,
          },
        },
      );
      return { intentId, outcome: "NEEDS_REVIEW", releasedToReview: true, preserveCart: false };
    }
  }

  if (!["NEEDS_REVIEW", "WRITEOFF_PENDING"].includes(intent.status)) {
    await tx.update(digitalSaleIntents).set({ status: "NEEDS_REVIEW" }).where(eq(digitalSaleIntents.id, intentId));
    await auditLog(tx, actor, "digitalCards.intent.needsReview", intentId, {
      reason:
        input.reason ??
        (hasConfirmedExternalPayment
          ? "cancel-after-confirmed-external-payment"
          : "cancel-after-execution"),
    });
  }
  return { intentId, outcome: "NEEDS_REVIEW", releasedToReview: false };
}

/**
 * كنّاس النيّات المنتهية: يحرّر حجوزات النيّات **الخالية من أي تنفيذ** ويجعلها EXPIRED،
 * ويحوّل ما نُفِّذ منها شيءٌ إلى NEEDS_REVIEW **دون تحرير حجزه** (§٥.٩).
 */
export async function expireStaleIntents(
  tx: Tx,
  now: Date = new Date(),
  branchId: number | null = null,
): Promise<{ expired: number; needsReview: number }> {
  // **EXECUTED مشمولةٌ عمداً:** نيّةٌ صدرت كل كروتها ثم هُجرت قبل تثبيت الفاتورة (أُغلق المتصفّح،
  // انقطعت الشبكة) هي أخطر الحالات — كروتٌ بيد الزبون بلا فاتورة. لا يجوز تركها معلّقةً للأبد.
  const stale = await tx
    .select({ id: digitalSaleIntents.id })
    .from(digitalSaleIntents)
    .where(
      and(
        inArray(digitalSaleIntents.status, ["PREPARED", "EXECUTING", "EXECUTED"]),
        notInArray(digitalSaleIntents.paymentMethod, ["GIFT", "PETTY_CASH"]),
        lt(digitalSaleIntents.expiresAt, now),
        ...(branchId != null ? [eq(digitalSaleIntents.branchId, branchId)] : []),
      ),
    )
    .orderBy(asc(digitalSaleIntents.id))
    .limit(200);

  let expired = 0;
  let needsReview = 0;
  for (const s of stale) {
    const intentId = Number(s.id);
    const locked = await lockIntent(tx, intentId);
    if (
      (branchId != null && Number(locked.branchId) !== branchId) ||
      !["PREPARED", "EXECUTING", "EXECUTED"].includes(locked.status) ||
      locked.expiresAt.getTime() >= now.getTime()
    ) {
      continue;
    }
    if (
      locked.externalPaymentAttemptId != null || isCapturedReceptionCash(locked.paymentMethod, locked.checkoutSnapshot) ||
      await hasUnsafeExecution(tx, intentId)
    ) {
      await tx.update(digitalSaleIntents).set({ status: "NEEDS_REVIEW" }).where(eq(digitalSaleIntents.id, intentId));
      needsReview++;
    } else {
      await deleteExecutionClaims(tx, intentId);
      await releaseReservations(tx, intentId);
      await tx
        .update(digitalSaleIntentItems)
        .set({ providerReference: null })
        .where(eq(digitalSaleIntentItems.intentId, intentId));
      await tx.update(digitalSaleIntents).set({ status: "EXPIRED" }).where(eq(digitalSaleIntents.id, intentId));
      expired++;
    }
  }
  return { expired, needsReview };
}

/* ────────── قراءات ────────── */

export type GetIntentLookup =
  | number
  | {
      intentId?: number;
      clientRequestId?: string;
      branchId?: number;
      shiftId?: number | null;
    };

export async function getIntent(db: DB, lookup: GetIntentLookup, actor: DigitalIntentActor) {
  return db.transaction(async (tx) => {
    const authority = await loadDigitalIntentScopeTx(tx, actor, "digitalCards.sales.getIntent");
    const byId = typeof lookup === "number" ? lookup : lookup.intentId;
    let intent: typeof digitalSaleIntents.$inferSelect | undefined;
    if (byId != null) {
      [intent] = await tx.select().from(digitalSaleIntents).where(eq(digitalSaleIntents.id, byId)).limit(1);
      if (!intent) return null;
    } else if (typeof lookup === "object" && lookup.clientRequestId && lookup.branchId) {
      [intent] = await tx
        .select()
        .from(digitalSaleIntents)
        .where(eq(digitalSaleIntents.clientRequestId, lookup.clientRequestId))
        .limit(1);
      if (!intent) {
        assertDigitalIntentScope(authority, { createdBy: actor.userId, branchId: lookup.branchId });
        const [shiftRow] = lookup.shiftId != null
          ? await tx.select({ status: shifts.status }).from(shifts).where(eq(shifts.id, lookup.shiftId)).limit(1)
          : [];
        const [attempt] = await tx
          .select()
          .from(externalPaymentAttempts)
          .where(
            and(
              eq(externalPaymentAttempts.createdBy, actor.userId),
              eq(externalPaymentAttempts.requestId, `${lookup.clientRequestId}:card`),
            ),
          )
          .limit(1);
        const hasConfirmedCard = Boolean(
          attempt &&
          attempt.state === "CONFIRMED" &&
          attempt.consumedAt == null &&
          attempt.invoiceId == null &&
          attempt.receiptId == null,
        );
        return {
          intent: publicDigitalIntent({
            id: 0,
            branchId: lookup.branchId,
            shiftId: lookup.shiftId ?? 0,
            createdBy: actor.userId,
            status: "UNADMITTED",
            paymentMethod: attempt?.paymentMethod ?? "CASH",
            expectedTotal: attempt?.amount ?? "0.00",
            clientRequestId: lookup.clientRequestId,
            expiresAt: new Date(0),
            invoiceId: null,
            externalPaymentAttemptId: attempt ? Number(attempt.id) : null,
            externalPaymentDeviceId: attempt?.deviceId ?? null,
            checkoutSnapshot: null,
          }),
          noAdmissionClosed: false,
          cancelledWithoutExecution: false,
          terminalClosed: false,
          financialSettlement: null,
          items: [] as Array<{
            id: number;
            lineKey: string;
            providerBasketKey: string | null;
            referenceOwnerItemId: number | null;
            offeringId: number;
            offeringType: "VOUCHER_CARD" | "SUBSCRIPTION";
            name: string;
            providerName: string;
            referencePolicy: "REQUIRED" | "OPTIONAL" | "AUTO";
            sellPrice: string;
            fulfillmentStatus: "PENDING" | "SUCCESS" | "FAILED" | "UNKNOWN";
            providerReference: string | null;
            studentName: string | null;
            confirmedAt: Date | null;
            chargeAmount: string;
          }>,
          recoveryDiagnostics: {
            existsOnServer: false,
            recoveryBucket: hasConfirmedCard ? ("C_NEEDS_MANAGER" as const) : ("A_UNADMITTED" as const),
            shiftOpen: shiftRow ? shiftRow.status === "OPEN" : false,
            externalAttemptState: (attempt?.state ?? "NONE") as string,
          },
        };
      }
    } else {
      return null;
    }

    assertDigitalIntentScope(authority, intent);
    const intentId = Number(intent.id);

    const items = await tx
      .select({
        id: digitalSaleIntentItems.id,
        lineKey: digitalSaleIntentItems.lineKey,
        providerBasketKey: digitalSaleIntentItems.providerBasketKey,
        referenceOwnerItemId: digitalSaleIntentItems.referenceOwnerItemId,
        offeringId: digitalSaleIntentItems.offeringId,
        variantId: digitalOfferings.variantId,
        productUnitId: digitalOfferings.productUnitId,
        offeringType: digitalOfferings.offeringType,
        name: products.name,
        providerName: suppliers.name,
        referencePolicy: digitalProviders.referencePolicy,
        sellPrice: digitalSaleIntentItems.sellPriceSnapshot,
        fulfillmentStatus: digitalSaleIntentItems.fulfillmentStatus,
        providerReference: digitalSaleIntentItems.providerReference,
        studentName: digitalSaleIntentItems.studentNameSnapshot,
        confirmedAt: digitalSaleIntentItems.confirmedAt,
      })
      .from(digitalSaleIntentItems)
      .innerJoin(digitalOfferings, eq(digitalSaleIntentItems.offeringId, digitalOfferings.id))
      .innerJoin(products, eq(digitalOfferings.productId, products.id))
      .innerJoin(digitalProviders, eq(digitalSaleIntentItems.providerId, digitalProviders.id))
      .innerJoin(suppliers, eq(digitalProviders.supplierId, suppliers.id))
      .where(eq(digitalSaleIntentItems.intentId, intentId))
      .orderBy(asc(digitalSaleIntentItems.id));

    let netByLineKey: Map<string, string> | null = null;
    const checkout = intent.checkoutSnapshot ?? null;
    if (checkout?.sourceType === "INVOICE" && !checkout.noAdmissionClosed && !checkout.unadmittedCapture) {
      const payload = parseInvoiceSourcePayload(checkout.sourcePayload);
      netByLineKey = computeInvoiceIntentTotal({
        regularSubtotal: checkout.expectedSubtotal,
        sourcePayload: payload,
        digitalLines: items.map((item) => ({
          lineKey: item.lineKey,
          variantId: Number(item.variantId),
          productUnitId: Number(item.productUnitId),
          sellPrice: item.sellPrice,
        })),
      }).digitalLineTotals;
    }

    const terminalClosed = await terminalClosedWithoutPendingCapture(tx, intent);
    const unsafe = ["PREPARED", "EXECUTING"].includes(intent.status) ? await hasUnsafeExecution(tx, intentId) : true;
    const hasCapture =
      (intent.externalPaymentAttemptId != null && !terminalClosed) ||
      isCapturedReceptionCash(intent.paymentMethod, checkout);
    const [shiftRow] = intent.shiftId != null
      ? await tx
          .select({ status: shifts.status })
          .from(shifts)
          .where(eq(shifts.id, Number(intent.shiftId)))
          .limit(1)
      : [];
    const [extAttempt] = intent.externalPaymentAttemptId != null
      ? await tx
          .select({ state: externalPaymentAttempts.state })
          .from(externalPaymentAttempts)
          .where(eq(externalPaymentAttempts.id, Number(intent.externalPaymentAttemptId)))
          .limit(1)
      : [];
    const recoveryBucket =
      !unsafe && !hasCapture && ["PREPARED", "EXECUTING"].includes(intent.status)
        ? ("B_CANCELLABLE" as const)
        : ("C_NEEDS_MANAGER" as const);

    return {
      intent: publicDigitalIntent(intent),
      noAdmissionClosed: intent.status === "CANCELLED" && intent.checkoutSnapshot?.noAdmissionClosed != null,
      cancelledWithoutExecution: intent.status === "CANCELLED" && intent.checkoutSnapshot?.cancelledWithoutExecution != null,
      terminalClosed,
      financialSettlement: (await tx.select({ status: digitalIntentSettlements.status, saleAmount: digitalIntentSettlements.saleAmount,
        refundAmount: digitalIntentSettlements.refundAmount, refundMethod: digitalIntentSettlements.refundMethod,
        invoiceId: digitalIntentSettlements.invoiceId }).from(digitalIntentSettlements).where(eq(digitalIntentSettlements.intentId, intentId)).limit(1))[0] ?? null,
      items: items.map(({ variantId: _variantId, productUnitId: _productUnitId, ...item }) => ({
        ...item,
        /** المبلغ الفعلي المحصّل لهذا السطر؛ سعر القائمة وحده يضلّل عند خصم السطر. */
        chargeAmount: netByLineKey?.get(item.lineKey) ?? item.sellPrice,
      })),
      recoveryDiagnostics: {
        existsOnServer: true,
        recoveryBucket,
        shiftOpen: intent.shiftId == null ? true : (shiftRow ? shiftRow.status === "OPEN" : false),
        externalAttemptState: (extAttempt?.state ?? "NONE") as string,
      },
    };
  });
}

/**
 * طابور المراجعة: نيّات فيها كرتٌ صدر ولم تُثبَّت بفاتورة — لا تُترك بلا معالجة.
 * يشمل `WRITEOFF_PENDING` (هجرة 0129) كي يرى المعتمِد الطلبات المعلّقة في الطابور نفسه؛
 * لو أُخفيت لاختفى الطلبُ عن كل شاشة وبقي الحجز مجمَّداً بلا أثرٍ مرئيّ.
 */
export async function listNeedsReview(db: DB, filters: { branchId?: number | null }) {
  const conds = [inArray(digitalSaleIntents.status, ["NEEDS_REVIEW", "WRITEOFF_PENDING"] as const)];
  if (filters.branchId != null) conds.push(eq(digitalSaleIntents.branchId, filters.branchId));

  return db
    .select({
      id: digitalSaleIntents.id,
      branchId: digitalSaleIntents.branchId,
      branchName: branches.name,
      createdBy: digitalSaleIntents.createdBy,
      createdByName: users.name,
      createdByUsername: users.username,
      shiftId: digitalSaleIntents.shiftId,
      shiftStatus: shifts.status,
      shiftOpenedAt: shifts.openedAt,
      shiftClosedAt: shifts.closedAt,
      paymentMethod: digitalSaleIntents.paymentMethod,
      expectedTotal: digitalSaleIntents.expectedTotal,
      createdAt: digitalSaleIntents.createdAt,
      expiresAt: digitalSaleIntents.expiresAt,
      status: digitalSaleIntents.status,
      writeoffRequestedBy: digitalSaleIntents.writeoffRequestedBy,
      writeoffReason: digitalSaleIntents.writeoffReason,
      resolutionDecision: sql<string | null>`(
        SELECT r.decision FROM digitalSaleReviewResolutions r
        WHERE r.intentId = digitalSaleIntents.id LIMIT 1
      )`,
      resolutionStatus: sql<string | null>`(
        SELECT r.status FROM digitalSaleReviewResolutions r
        WHERE r.intentId = digitalSaleIntents.id LIMIT 1
      )`,
      resolutionReason: sql<string | null>`(
        SELECT r.reason FROM digitalSaleReviewResolutions r
        WHERE r.intentId = digitalSaleIntents.id LIMIT 1
      )`,
      resolutionRequestedBy: sql<number | null>`(
        SELECT r.requestedBy FROM digitalSaleReviewResolutions r
        WHERE r.intentId = digitalSaleIntents.id LIMIT 1
      )`,
      successCount: sql<number>`(
        SELECT COUNT(*) FROM digitalSaleIntentItems i
        WHERE i.intentId = digitalSaleIntents.id AND i.fulfillmentStatus = 'SUCCESS'
      )`,
      pendingCount: sql<number>`(
        SELECT COUNT(*) FROM digitalSaleIntentItems i
        WHERE i.intentId = digitalSaleIntents.id AND i.fulfillmentStatus = 'PENDING'
      )`,
      failedCount: sql<number>`(
        SELECT COUNT(*) FROM digitalSaleIntentItems i
        WHERE i.intentId = digitalSaleIntents.id AND i.fulfillmentStatus = 'FAILED'
      )`,
      unknownCount: sql<number>`(
        SELECT COUNT(*) FROM digitalSaleIntentItems i
        WHERE i.intentId = digitalSaleIntents.id AND i.fulfillmentStatus = 'UNKNOWN'
      )`,
      referenceCount: sql<number>`(
        SELECT COUNT(*) FROM digitalSaleIntentItems i
        WHERE i.intentId = digitalSaleIntents.id AND i.providerReference IS NOT NULL
      )`,
      openClaimCount: sql<number>`(
        SELECT COUNT(*)
        FROM digitalSaleExecutionClaims c
        INNER JOIN digitalSaleIntentItems i ON i.id = c.intentItemId
        WHERE i.intentId = digitalSaleIntents.id AND c.completedAt IS NULL
      )`,
      activeClaimCount: sql<number>`(
        SELECT COUNT(*)
        FROM digitalSaleExecutionClaims c
        INNER JOIN digitalSaleIntentItems i ON i.id = c.intentItemId
        WHERE i.intentId = digitalSaleIntents.id
          AND c.completedAt IS NULL
          AND c.expiresAt > CURRENT_TIMESTAMP(3)
      )`,
      /**
       * المحجوز فعلاً = مجموع حصص المزوّد النشطة، **لا** `expectedTotal` (سعر البيع).
       * الفرق بينهما هو الهامش؛ عرضُ سعر البيع مكان المحجوز يوهم المدير بأن الإلغاء
       * يعيد مبلغاً أكبر ممّا يعيده فعلاً (جولة بصرية ٣٠/٧).
       */
      reservedAmount: sql<string>`COALESCE((
        SELECT SUM(r.amount) FROM digitalWalletReservations r
        WHERE r.intentId = digitalSaleIntents.id AND r.status = 'ACTIVE'
      ), 0)`,
      itemCount: sql<number>`(
        SELECT COUNT(*) FROM digitalSaleIntentItems i WHERE i.intentId = digitalSaleIntents.id
      )`,
    })
    .from(digitalSaleIntents)
    .innerJoin(branches, eq(digitalSaleIntents.branchId, branches.id))
    .leftJoin(shifts, eq(digitalSaleIntents.shiftId, shifts.id))
    .leftJoin(users, eq(digitalSaleIntents.createdBy, users.id))
    .where(and(...conds))
    .orderBy(asc(digitalSaleIntents.id))
    .limit(200);
}

/* ────────── مساعدات داخلية ────────── */

/** Never trust a caller-supplied fingerprint to identify the captured digital contents. */
function digitalCartFingerprint(input: PrepareInput): string {
  return createHash("sha256").update(JSON.stringify({
    fingerprint: input.cartFingerprint,
    lines: input.lines.map((line) => ({
      lineKey: line.lineKey,
      offeringId: line.offeringId,
      priceVersionId: line.priceVersionId,
      expectedSellPrice: toDbMoney(money(line.expectedSellPrice)),
      providerReference: normalizeDigitalSaleReference(line.providerReference),
      providerBasketKey: line.providerBasketKey?.toLowerCase() ?? null,
      student: line.student ? normalizeSaleStudent(line.student) : null,
    })),
  })).digest("hex");
}

/** آخر بوابة قبل لمس جهاز المزوّد؛ لقطة prepare لا تكفي إذا عُطّل الكتالوج بعدها. */
async function assertOfferingsIssuable(
  tx: Tx,
  branchId: number,
  offeringIds: number[],
): Promise<void> {
  const ids = Array.from(new Set(offeringIds)).sort((a, b) => a - b);
  const rows = await tx
    .select({
      offeringId: digitalOfferings.id,
      name: products.name,
      offeringActive: digitalOfferings.isActive,
      providerActive: digitalProviders.isActive,
      assignmentActive: digitalOfferingBranches.isActive,
      branchActive: branches.isActive,
      productType: products.productType,
      productActive: products.isActive,
      productIsService: products.isService,
      productIsBundle: products.isBundle,
      productIsConsignment: products.isConsignment,
      variantActive: productVariants.isActive,
      unitActive: productUnits.isActive,
      unitIsBase: productUnits.isBaseUnit,
    })
    .from(digitalOfferings)
    .innerJoin(products, eq(digitalOfferings.productId, products.id))
    .innerJoin(
      productVariants,
      and(
        eq(digitalOfferings.variantId, productVariants.id),
        eq(productVariants.productId, products.id),
      ),
    )
    .innerJoin(
      productUnits,
      and(
        eq(digitalOfferings.productUnitId, productUnits.id),
        eq(productUnits.variantId, productVariants.id),
      ),
    )
    .innerJoin(digitalProviders, eq(digitalOfferings.providerId, digitalProviders.id))
    .innerJoin(
      digitalOfferingBranches,
      and(
        eq(digitalOfferingBranches.offeringId, digitalOfferings.id),
        eq(digitalOfferingBranches.branchId, branchId),
      ),
    )
    .innerJoin(branches, eq(digitalOfferingBranches.branchId, branches.id))
    .where(inArray(digitalOfferings.id, ids));
  const byId = new Map(rows.map((row) => [Number(row.offeringId), row]));
  for (const offeringId of ids) {
    const row = byId.get(offeringId);
    if (!row) {
      throw new TRPCError({
        code: "CONFLICT",
        message: intentOperationError("ربط إحدى البطاقات تغيّر بعد تجهيز السلة", "حدّث العملية وأعد إضافة البطاقة قبل الإصدار"),
      });
    }
    if (
      row.offeringActive !== true ||
      row.providerActive !== true ||
      row.assignmentActive !== true ||
      row.branchActive !== true ||
      row.productActive !== true ||
      row.variantActive !== true ||
      row.unitActive !== true ||
      row.unitIsBase !== true ||
      row.productType !== "DIGITAL_CARD" ||
      row.productIsService !== true ||
      row.productIsBundle === true ||
      row.productIsConsignment === true
    ) {
      throw new TRPCError({
        code: "CONFLICT",
        message: intentOperationError(`«${row.name}» عُطّلت أو لم تعد بطاقة رقمية صالحة`, "لا تُصدرها من جهاز المزوّد؛ احذفها وحدّث السلة"),
      });
    }
  }
}

/** The intent lock serializes the whole provider operation, including calls through a member. */
async function lockExecutionItems(tx: Tx, intentId: number, intentItemId: number) {
  const all = await tx.select().from(digitalSaleIntentItems)
    .where(eq(digitalSaleIntentItems.intentId, intentId))
    .orderBy(asc(digitalSaleIntentItems.id)).for("update");
  const selected = all.find((row) => Number(row.id) === intentItemId);
  if (!selected) throw new TRPCError({ code: "NOT_FOUND", message: appErrorMessage({ what: "بند التنفيذ غير موجود", why: "البند لا يتبع هذه العملية", doThis: "حدّث عملية البيع" }) });
  if (selected.providerBasketKey == null) return { item: selected, items: [selected] };
  const items = all.filter((row) => row.providerBasketKey === selected.providerBasketKey);
  const owners = items.filter((row) => row.referenceOwnerItemId == null);
  const item = owners[0];
  if (owners.length !== 1 || items.some((row) =>
    row.providerId !== item.providerId ||
    (row.id !== item.id && row.referenceOwnerItemId !== item.id) ||
    (row.providerReference != null && normalizeDigitalSaleReference(row.providerReference) !== normalizeDigitalSaleReference(item.providerReference))
  )) {
    throw new TRPCError({ code: "CONFLICT", message: appErrorMessage({ what: "تعذّر تنفيذ السلة", why: "ارتباط بنود عملية المزوّد غير متسق", doThis: "أوقف الإصدار وراجع المدير" }) });
  }
  return { item, items };
}

/** هل الخطأ تكرارٌ على قيد مرجع المزوّد؟ (نمط `isDupUserId` في employeeService — فكّ سلسلة cause.) */
function isDupProviderRef(e: unknown): boolean {
  const err = e as { code?: string; sqlMessage?: string; message?: string; cause?: unknown };
  const code =
    err?.code ??
    (err?.cause as { code?: string } | undefined)?.code ??
    ((err?.cause as { cause?: { code?: string } } | undefined)?.cause)?.code;
  if (code !== "ER_DUP_ENTRY") return false;
  const msg = String(
    err?.sqlMessage ??
      (err?.cause as { sqlMessage?: string } | undefined)?.sqlMessage ??
      err?.message ??
      "",
  );
  return /uq_dsii_provider_ref|refKey/i.test(msg);
}

function isDuplicateEntry(e: unknown): boolean {
  const err = e as { code?: string; cause?: unknown };
  return (
    err?.code === "ER_DUP_ENTRY" ||
    (err?.cause as { code?: string } | undefined)?.code === "ER_DUP_ENTRY" ||
    ((err?.cause as { cause?: { code?: string } } | undefined)?.cause)?.code === "ER_DUP_ENTRY"
  );
}

function rowsOf(result: unknown): any[] {
  if (Array.isArray(result)) return Array.isArray(result[0]) ? result[0] : result;
  const rows = (result as { rows?: unknown } | null)?.rows;
  return Array.isArray(rows) ? rows : [];
}

function asDate(value: Date | string): Date {
  return value instanceof Date ? value : new Date(value);
}

async function lockExecutionClaim(tx: Tx, intentItemId: number): Promise<ExecutionClaimRow | null> {
  const result = await tx.execute(sql`
    SELECT intentItemId, claimToken, claimedBy, claimedAt, expiresAt, providerIdempotencyKey, completedAt,
           (expiresAt > CURRENT_TIMESTAMP(3)) AS isActive
    FROM digitalSaleExecutionClaims
    WHERE intentItemId = ${intentItemId}
    FOR UPDATE
  `);
  return (rowsOf(result)[0] as ExecutionClaimRow | undefined) ?? null;
}

/** SUCCESS/UNKNOWN or an uncompleted provider lease means money must stay reserved for review. */
async function hasUnsafeExecution(tx: Tx, intentId: number): Promise<boolean> {
  const itemsRes = await tx.execute(sql`
    SELECT id
    FROM digitalSaleIntentItems
    WHERE intentId = ${intentId}
      AND fulfillmentStatus IN ('SUCCESS', 'UNKNOWN')
    LIMIT 1
    FOR UPDATE
  `);
  if (rowsOf(itemsRes).length > 0) return true;
  const claimsRes = await tx.execute(sql`
    SELECT c.intentItemId
    FROM digitalSaleExecutionClaims c
    INNER JOIN digitalSaleIntentItems i ON i.id = c.intentItemId
    WHERE i.intentId = ${intentId}
      AND c.completedAt IS NULL
    LIMIT 1
    FOR UPDATE
  `);
  return rowsOf(claimsRes).length > 0;
}

async function deleteExecutionClaims(tx: Tx, intentId: number): Promise<void> {
  await tx.execute(sql`
    DELETE c FROM digitalSaleExecutionClaims c
    INNER JOIN digitalSaleIntentItems i ON i.id = c.intentItemId
    WHERE i.intentId = ${intentId}
  `);
}

async function lockIntent(tx: Tx, intentId: number) {
  const [intent] = await tx.select().from(digitalSaleIntents).where(eq(digitalSaleIntents.id, intentId)).for("update");
  if (!intent) throw new TRPCError({ code: "NOT_FOUND", message: "النيّة غير موجودة" });
  return intent;
}

async function allItemsSettled(tx: Tx, intentId: number): Promise<boolean> {
  const [row] = await tx
    .select({ n: sql<number>`COUNT(*)` })
    .from(digitalSaleIntentItems)
    .where(and(eq(digitalSaleIntentItems.intentId, intentId), eq(digitalSaleIntentItems.fulfillmentStatus, "PENDING")));
  return Number(row?.n ?? 0) === 0;
}

async function hasNonSuccess(tx: Tx, intentId: number): Promise<boolean> {
  const [row] = await tx
    .select({ n: sql<number>`COUNT(*)` })
    .from(digitalSaleIntentItems)
    .where(and(eq(digitalSaleIntentItems.intentId, intentId), ne(digitalSaleIntentItems.fulfillmentStatus, "SUCCESS")));
  return Number(row?.n ?? 0) > 0;
}

async function hasSuccessfulItem(tx: Tx, intentId: number): Promise<boolean> {
  const [row] = await tx
    .select({ n: sql<number>`COUNT(*)` })
    .from(digitalSaleIntentItems)
    .where(and(eq(digitalSaleIntentItems.intentId, intentId), eq(digitalSaleIntentItems.fulfillmentStatus, "SUCCESS")));
  return Number(row?.n ?? 0) > 0;
}

/** يحرّر كل الحجوزات الفعّالة لنيّة ويعيد المبالغ إلى `reservedBalance` — بترتيب walletId. */
async function releaseReservations(tx: Tx, intentId: number): Promise<void> {
  const active = await tx
    .select({ id: digitalWalletReservations.id, walletId: digitalWalletReservations.walletId, amount: digitalWalletReservations.amount })
    .from(digitalWalletReservations)
    .where(and(eq(digitalWalletReservations.intentId, intentId), eq(digitalWalletReservations.status, "ACTIVE")))
    .orderBy(asc(digitalWalletReservations.walletId));

  for (const r of active) {
    const [wallet] = await tx
      .select({ reservedBalance: digitalWallets.reservedBalance })
      .from(digitalWallets)
      .where(eq(digitalWallets.id, Number(r.walletId)))
      .for("update");
    if (!wallet) continue;
    // القصّ عند الصفر: حارسٌ ضد رصيدٍ محجوزٍ سالبٍ لو تسلّل تحريرٌ مزدوج.
    const next = money(wallet.reservedBalance).minus(money(r.amount));
    await tx
      .update(digitalWallets)
      .set({ reservedBalance: toDbMoney(next.lt(0) ? money(0) : next) })
      .where(eq(digitalWallets.id, Number(r.walletId)));
    await tx
      .update(digitalWalletReservations)
      .set({ status: "RELEASED", releasedAt: new Date() })
      .where(and(eq(digitalWalletReservations.id, Number(r.id)), eq(digitalWalletReservations.status, "ACTIVE")));
  }
  await releaseIntentInventory(tx, intentId);
}

/** يُستعمل في اختبارات الاتساق: مجموع الحجوزات الفعّالة لمحفظة. */
export async function activeReservedTotal(db: DB, walletId: number): Promise<string> {
  const rows = await db
    .select({ amount: digitalWalletReservations.amount })
    .from(digitalWalletReservations)
    .where(and(eq(digitalWalletReservations.walletId, walletId), eq(digitalWalletReservations.status, "ACTIVE")));
  return toDbMoney(sumMoney(rows.map((r) => r.amount)));
}

export const INTENT_TTL = INTENT_TTL_MINUTES;
export const EXECUTION_CLAIM_TTL = EXECUTION_CLAIM_TTL_MINUTES;
