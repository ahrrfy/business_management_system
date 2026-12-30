/**
 * **كشف شركة التوصيل** — مستند التسوية الموحّد (إطار المالك نسخة ٢، ١٩/٨).
 *
 * نصّ المالك: «كشف الشركة هو الدليل الأساسيّ للشركات التي لا تملك بوابة. بوابة المندوب
 * اختيارية، والإثبات اليدوي الاستثنائي يحتاج دليلاً وموافقة مدير».
 *
 * ═══ العقدة التي يفكّها ═══
 * التوريد يشترط على كل سطر `parcelStatus = DELIVERED`، وختمُ التسليم حصريٌّ ببوّابة المندوب
 * (`courierProcedure` + عضوية جهةٍ نشطة). وأغلب جهات التوصيل **كيانُ بياناتٍ بلا حساب نظام**
 * ⇒ لا سطر يُختَم مُسلَّماً أبداً ⇒ لا توريد ولا أجرة، والمال يعلق بلا مخرج. الكشف يجعل سطرَه
 * هو الدليل: يقود **إثبات التسليم ثمّ التحصيل ثمّ التوريد**.
 *
 * ═══ الذرّية الماليّة والمحاسبيّة ═══
 * الكشفُ كلُّه وحدةُ عملٍ واحدة: إثبات التسليم، تحصيل الفاتورة، نقل ذمّة العميل إلى عهدة
 * شركة التوصيل، ثمّ التوريد إلى الدرج والقيود المحاسبيّة وسجلّ التدقيق. كلُّ الخدمات الماليّة
 * تُستدعى بجسمها الداخليّ على **نفس معاملة قاعدة البيانات**؛ أيّ رفضٍ في آخر خطوة يعيد كلّ
 * ما سبقها؛ أسطر الإثبات التي لا تتضمن نقداً لا تنشئ سند توريد.
 *
 * ═══ أسطر الصفر = إثبات تسليمٍ بلا نقد (٢١/٨) ═══
 * الكشف الواقعيّ يحمل نوعَي سطر: **سطرُ مالٍ** (`collectedAmount > 0`) يمرّ بالمرحلتين، و**سطرُ
 * إثباتٍ** (`= 0`) يمرّ بالمرحلة ① وحدها — طردٌ سلّمته الشركةُ بلا تحصيل (COD=0 مدفوعٌ سلفاً،
 * أو زبونٌ لم يدفع). تمريرُه للمرحلة ② كان يُفجّرها: الطرد الصفريّ يُغلَق `status=DELIVERED`
 * عند الختم فيرفضه حارسُ «غير قابلة للتسوية» ويُسقط الكشفَ المختلط كلَّه.
 * سطر إثبات لطرد ذي مطالبة موجبة يحتاج قرار المسؤولية ولقطة المبالغ الصريحة؛ يبقى النقد
 * المثبت عهدةً على الجهة، وتُحدد مسؤولية الجزء غير المثبت للعميل أو لجهة التوصيل.
 *
 * ═══ عدم التكرار والدفعات ═══
 * مفتاح الطلب يمتصّ الإعادة، والكشف الأصلي فريد للجهة. إضافته كدفعة لاحقة تتطلب اختياراً
 * صريحاً، وترتبط بسند مستقل ولا تعيد إرسالية من سند سابق. يحتفظ السند الأول بالرقم القديم
 * وفهرسه الفريد؛ الدفعات التالية تصل إلى الرقم عبر رأس الكشف. الإثبات المحض لا ينشئ سنداً.
 */
import { TRPCError } from "@trpc/server";
import { and, asc, eq, inArray, or, sql } from "drizzle-orm";
import { syncInvoiceSadaqahInTx } from "../zakatSadaqah/invoiceHook";
import { accountingEntries, deliveryCompanyStatementBatches, deliveryCompanyStatements, deliveryConsignments, deliveryEvents, deliveryLedgerEntries, deliveryParties, deliveryRemittanceLines, deliveryRemittances, deliveryShipmentMembers, idempotencyKeys, invoices, receipts, shifts } from "../../../drizzle/schema";
import { getDb, type Tx } from "../../db";
import { isDupEntry } from "@shared/errorMap.ar";
import { appErrorMessage } from "@shared/errors";
import { isShortfallReason } from "@shared/shortfallReason";
import Decimal from "decimal.js";
import { money, round2, toDbMoney } from "../money";
import { confirmConsignmentDelivery, recognizeDeliveredShipmentFeeTx, recordSupplementaryStatementCollection, type ConfirmConsignmentResult } from "./courier";
import {
  findDeliveryRemittanceReplayInTx,
  lockDeliveryRemittanceCashSourceInTx,
  recordDeliveryRemittanceInTx,
  type DeliveryRemittanceCashSourceLock,
  type RemittanceInput,
} from "./remittance";
import type { DeliveryTxActor } from "./types";
import { withTx } from "../tx";
import { loadShipmentMembersTx, operationalShipmentMembers } from "./shipments";
import { unremittedCollectionForConsignmentTx } from "./collectionAccounting";
import { shortfallAssignedForConsignmentTx } from "./openParcelPredicates";
import { assignedGoodsCodDue, attachUnattachedInvoiceChargesTx, collectAssignedConsignmentClaimsTx, loadAssignedChargeClaimsTx } from "../fulfillment/chargeDelivery";
import { creditCollectionChoiceTx } from "./creditCollectionTerms";
import { effectiveDeliveryLedgerEntrySql } from "./legacyLedger";
import { extractInsertId } from "../../lib/insertId";
import { checkIdempotency, idempotencyHash, recordIdempotencyKey } from "../idempotency";
import { adjustCustomerBalance, adjustDeliveryBalance, computeInvoiceStatus, postEntry } from "../ledgerService";
import { appendDeliveryEvent, appendDeliveryLedgerEntry } from "./lifecycle";
import { deliveryCustomerCollectionIntent, deliveryDispatchMemoIntent, deliveryFeeAccrualIntent, deliveryFeeHeldPayoutIntent, deliveryFeeSettlementIntent } from "./posting";
import { createPostingIntent, creditLine, debitLine } from "../accounting/postingEngine";
import { createFeeWithholdingPolicy, postFeePayment, reverseStatementShopFeesTx, updateConsignmentFeeInTx, verifiedLedgerFeeDue } from "./fees";
import { isWithholdableDeliveryFee, quoteWithholdableDeliveryFee } from "./detachedShipmentFees";
import { assertCashOutAvailable, lockCashSourceForUpdate } from "../cash/cashAvailability";
import { shiftIdForCashTx } from "../shiftService";

import type { InboundDeliveryTenderLegInput } from "./inboundTenders";

export type StatementShortfallResponsibility =
  | "CUSTOMER"
  | "DELIVERY_PARTY"
  | "COURIER_CUSTODY"
  | "SHIPPING_FEE_ON_SHOP";

export interface CompanyStatementLineInput {
  consignmentId: number;
  /** المبلغ المورد على هذه الإرسالية في هذه الدفعة، وقد يكون صفراً. */
  collectedAmount: string;
  /** سبب مصنف مطلوب حين يُسند الجزء غير المثبت إلى الجهة، بما فيه الطرد المختوم سابقاً. */
  shortfallReason?: string | null;
  shortfallResponsibility?: StatementShortfallResponsibility | null;
  /** Preview pair; both must match current values under the transaction locks. */
  expectedDue?: string | null;
  expectedProven?: string | null;
  zeroDeliveryConfirmed?: boolean;
  /** أجرة التوصيل التي تتحمّلها المكتبة لصالح الشركة على هذا الطرد (تُستقطع من الكشف أو تُقيّد التزاماً). */
  shippingFeeOnShop?: string | null;
}

export interface CompanyStatementInput {
  branchId: number;
  partyId: number;
  statementNumber: string;
  /** Deliberate continuation of a previously saved original document. */
  appendToStatement?: boolean;
  statementDate?: string | null;
  attachmentUrl?: string | null;
  /** استقطاعات الشركة (أجور توصيل حسمتها من الحصيلة) — إفصاحٌ على المستند. */
  deductionsTotal?: string | null;
  notes?: string | null;
  lines: CompanyStatementLineInput[];
  /** النقد المعدود فعلاً — تفرض آلةُ التوريد مطابقتَه لصافي الكشف بالضبط. */
  countedCash: string;
  shiftType?: "RECEPTION" | "RETAIL" | "PRINT_SERVICES";
  /**
   * ش-ISOLATION — الوردية/الدرج الذي سيستلم هذا النقد فعلياً.
   * يُجاوز `shiftType` والبحث الآلي بـ`actor.userId` حين يكون الفرع فيه
   * أكثر من وردية مفتوحة لموظفَين مختلفَين.
   * بدونه: السلوك الحالي (درج actor) — متوافق للخلف تماماً.
   */
  targetShiftId?: number | null;
  clientRequestId?: string | null;
  paymentMethod?: "CASH" | "CARD" | null;
  reference?: string | null;
  externalPaymentAttemptId?: number | null;
  externalPaymentDeviceId?: string | null;
  payments?: InboundDeliveryTenderLegInput[] | null;
  settleFeesSeparately?: boolean | null;
  payRemainingFeesFromShift?: boolean | null;
}

export interface CompanyStatementResult {
  /** `null` = كل أسطر الكشف صفرية؛ قد يثبت عجز على الجهة أو استحقاق أجرة توصيل لكن لا يوجد سند توريد أو نقد. */
  remittanceId: number | null;
  remittanceNumber: string | null;
  statementNumber: string;
  /** عدد الأسطر التي أثبت الكشفُ تسليمها الآن (لم تكن مختومة) — أثرٌ يُعرَض للمستخدم. */
  deliveriesConfirmed: number;
  collectedTotal: string;
  feesTotal: string;
  deductionsTotal?: string;
  netRemitted: string;
  cashRemitted: string;
  cardRemitted: string;
  paymentMethod?: "CASH" | "CARD" | "MIXED";
  /** إجمالي أجور التوصيل المستحقة غير المسددة للطرود المشمولة في الكشف (بما فيها كشوف الصفر المدفوعة مسبقاً). */
  earnedFeesTotal?: string;
  /** معرّفات الإرساليات التي بقي لها أجر توصيل مستحق غير مسدّد لصرفه عبر payPartyDeliveryFees. */
  pendingFeeConsignmentIds?: number[];
  unpaidFeesRemaining?: string;
  feeTopupReceiptId?: number | null;
  feeTopupPaid?: string;
  statementId?: number | null;
  /** كل أسطر الكشف إثباتُ تسليمٍ بلا نقد ⇒ تخطّينا المرحلة ② (التوريد) كلّياً. */
  proofOnly?: boolean;
  idempotentReplay?: boolean;
}

type DeliveryRemittanceReplay = NonNullable<
  Awaited<ReturnType<typeof findDeliveryRemittanceReplayInTx>>
>;

function companyStatementReplayResult(
  statementNumber: string,
  replay: DeliveryRemittanceReplay,
): CompanyStatementResult {
  return {
    remittanceId: replay.remittanceId,
    remittanceNumber: replay.remittanceNumber,
    statementNumber,
    // replay لا ينفّذ أثراً جديداً؛ العدد يصف هذه المحاولة لا المحاولة الأصلية.
    deliveriesConfirmed: 0,
    collectedTotal: replay.collectedTotal,
    feesTotal: replay.feesTotal,
    deductionsTotal: replay.deductionsTotal ?? "0.00",
    netRemitted: replay.netRemitted,
    cashRemitted: replay.cashRemitted,
    cardRemitted: replay.cardRemitted,
    paymentMethod: replay.paymentMethod,
    earnedFeesTotal: "0.00",
    pendingFeeConsignmentIds: [],
    unpaidFeesRemaining: replay.unpaidFeesRemaining ?? "0.00",
    idempotentReplay: true,
  };
}

/** طول عمود `deliveryRemittances.companyStatementNumber` (varchar 64) — سقفُ أيّ رقم كشفٍ مشتقّ. */
const STATEMENT_NUMBER_MAX = 64;

/** يرتدّ بخطأٍ مفهوم بدل خطأ قاعدةٍ خامّ حين يُعاد إدخال كشفٍ مسجَّل. */
async function assertStatementNotUsed(
  partyId: number,
  statementNumber: string,
  existingTx?: Tx,
  includeProofHeaders = false,
) {
  const db = existingTx ?? getDb();
  if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "قاعدة البيانات غير متاحة" });
  const query = db.select({ id: deliveryRemittances.id, number: deliveryRemittances.remittanceNumber })
    .from(deliveryRemittances).where(and(
      eq(deliveryRemittances.partyId, partyId), eq(deliveryRemittances.companyStatementNumber, statementNumber),
    ));
  const existing = (await (existingTx ? query.for("share") : query).limit(1))[0];
  if (existing) {
    throw new TRPCError({
      code: "CONFLICT",
      message: `كشف الشركة «${statementNumber}» مُسجَّلٌ سلفاً على سند التوريد ${existing.number} — لا يُدخَل مرّتين`,
    });
  }
  if (includeProofHeaders) {
    const hdrQuery = db
      .select({ id: deliveryCompanyStatements.id })
      .from(deliveryCompanyStatements)
      .where(
        and(
          eq(deliveryCompanyStatements.partyId, partyId),
          eq(deliveryCompanyStatements.statementNumber, statementNumber),
        ),
      );
    const hdr = (await (existingTx ? hdrQuery.for("share") : hdrQuery).limit(1))[0];
    if (hdr) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: `كشف الشركة «${statementNumber}» مُسجَّلٌ سلفاً ككشف إثبات`,
          why: "لا يُقبل تسجيل نفس رقم كشف الشركة مرتين لنفس جهة التوصيل دون عكس الكشف السابق أو إضافة أسطر نقدية بالإلحاق",
          doThis: "استخدم رقم الكشف الصحيح، أو اعكس كشف الإثبات السابق إذا سُجّل خطأً، أو أضف أسطر تحصيل نقدي مع خيار إكمال الكشف",
        }),
      });
    }
  }
}

/** Party is locked by the caller. Existing receipts are linked, never rewritten. */
async function prepareStatementBatchTx(tx: Tx, input: CompanyStatementInput, statementNumber: string, actor: DeliveryTxActor) {
  let header = (await tx.select().from(deliveryCompanyStatements).where(and(
    eq(deliveryCompanyStatements.partyId, input.partyId), eq(deliveryCompanyStatements.statementNumber, statementNumber),
  )).for("update").limit(1))[0];
  const legacy = (await tx.select().from(deliveryRemittances).where(and(
    eq(deliveryRemittances.partyId, input.partyId), eq(deliveryRemittances.companyStatementNumber, statementNumber),
  )).for("share").limit(1))[0];
  const prior = header
    ? await tx
        .select({ id: deliveryCompanyStatementBatches.remittanceId })
        .from(deliveryCompanyStatementBatches)
        .where(eq(deliveryCompanyStatementBatches.statementId, Number(header.id)))
        .for("share")
    : [];
  const isProofOnlyHeaderUpgrade = !!header && !legacy && prior.length === 0;
  const exists = !!legacy || prior.length > 0;
  if (exists && !input.appendToStatement) {
    throw new TRPCError({ code: "CONFLICT", message: appErrorMessage({ what: "كشف الشركة مسجّل سلفاً", why: `الكشف ${statementNumber} مرتبط بتوريد سابق`, doThis: "راجع سندات الكشف واختر إكمال الكشف السابق صراحةً لإضافة شحنة أخرى" }) });
  }
  if (!exists && !isProofOnlyHeaderUpgrade && input.appendToStatement) {
    throw new TRPCError({ code: "PRECONDITION_FAILED", message: appErrorMessage({ what: "تعذر إكمال كشف الشركة", why: `لا يوجد كشف سابق بالرقم ${statementNumber} لهذه الجهة`, doThis: "تحقق من الرقم أو سجل الكشف لأول مرة دون خيار الإكمال" }) });
  }
  if ((header && Number(header.branchId) !== input.branchId) || (legacy && Number(legacy.branchId) !== input.branchId)) {
    throw new TRPCError({ code: "PRECONDITION_FAILED", message: appErrorMessage({ what: "تعذر إكمال كشف الشركة", why: "الكشف الأصلي يخص فرعاً آخر", doThis: "افتح الكشف من الفرع الذي استلم دفعته الأولى" }) });
  }
  if (!header) {
    const id = extractInsertId(await tx.insert(deliveryCompanyStatements).values({
      partyId: input.partyId, branchId: input.branchId, statementNumber,
      statementDate: legacy?.statementDate ?? (input.statementDate ? new Date(input.statementDate) : null),
      attachmentUrl: legacy?.statementAttachmentUrl ?? input.attachmentUrl ?? null,
      createdBy: actor.userId,
    }));
    header = (await tx.select().from(deliveryCompanyStatements).where(eq(deliveryCompanyStatements.id, id)).limit(1))[0];
    if (legacy) {
      await tx.insert(deliveryCompanyStatementBatches).values({ statementId: id, remittanceId: Number(legacy.id) });
      prior.push({ id: Number(legacy.id) });
    }
  }
  if (!header) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "تعذر إنشاء سجل الكشف" });
  const originalDate = header.statementDate ? new Date(header.statementDate).toISOString().slice(0, 10) : null;
  if ((exists || isProofOnlyHeaderUpgrade) && ((input.statementDate && input.statementDate !== originalDate) ||
      (input.attachmentUrl?.trim() && input.attachmentUrl.trim() !== header.attachmentUrl))) {
    throw new TRPCError({ code: "CONFLICT", message: appErrorMessage({
      what: "تعذر إكمال كشف الشركة", why: "تاريخ الكشف أو مرفقه يختلف عن المستند الأصلي",
      doThis: "راجع بيانات الكشف الأصلي وأضف الدفعة دون تغيير مستنده",
    }) });
  }
  if (prior.length) {
    const priorIds = prior.map((row) => Number(row.id));
    const priorHeaders = await tx.select({ id: deliveryRemittances.id, total: deliveryRemittances.collectedTotal })
      .from(deliveryRemittances).where(inArray(deliveryRemittances.id, priorIds)).for("share");
    const priorLines = await tx.select({ remittanceId: deliveryRemittanceLines.remittanceId,
      grossApplied: deliveryRemittanceLines.grossApplied, legacySnapshot: deliveryRemittanceLines.legacySnapshot })
      .from(deliveryRemittanceLines).where(inArray(deliveryRemittanceLines.remittanceId, priorIds)).for("share");
    if (priorHeaders.length !== priorIds.length || priorHeaders.some((receipt) => {
      const lines = priorLines.filter((line) => Number(line.remittanceId) === Number(receipt.id));
      return lines.some((line) => line.legacySnapshot) ||
        !round2(lines.reduce((sum, line) => sum.plus(money(line.grossApplied)), money(0))).eq(money(receipt.total));
    })) {
      throw new TRPCError({ code: "PRECONDITION_FAILED", message: appErrorMessage({
        what: "تعذر إكمال الكشف التاريخي تلقائياً", why: "أسطر أحد سندات الكشف السابق غير مكتملة أو مستخرجة من لقطة تاريخية",
        doThis: "طابق السند وفواتيره مع كشف الشركة الأصلي قبل إضافة دفعة جديدة",
      }) });
    }
    const duplicate = await tx.select({ consignmentId: deliveryRemittanceLines.consignmentId }).from(deliveryRemittanceLines)
      .where(and(inArray(deliveryRemittanceLines.remittanceId, priorIds),
        inArray(deliveryRemittanceLines.consignmentId, input.lines.map((line) => line.consignmentId))))
      .for("share").limit(1);
    if (duplicate.length) throw new TRPCError({ code: "CONFLICT", message: appErrorMessage({
      what: "تعذر إضافة دفعة الكشف", why: `الإرسالية ${duplicate[0].consignmentId} موجودة في سند سابق للكشف نفسه`,
      doThis: "راجع الدفعات المسجلة وحدد الشحنات التي لم تُورّد بعد فقط",
    }) });
  }
  return { statementId: Number(header.id), storeOriginalNumber: !exists };
}

/**
 * قراءةُ أسطر الكشف والتحقّق من ملكيّتها **قبل أيّ كتابة**: كل إرساليةٍ موجودةٌ وتخصّ الجهةَ
 * والفرعَ المذكورَين. مشتركة بين الكشف الكامل وإثبات التسليم المستنديّ كي لا ينجرف تحقّقان.
 */
async function loadStatementConsignments(input: {
  branchId: number;
  partyId: number;
  lines: CompanyStatementLineInput[];
}, existingTx?: Tx) {
  const db = existingTx ?? getDb();
  if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "قاعدة البيانات غير متاحة" });
  const ids = input.lines.map((l) => Number(l.consignmentId));
  const query = db
    .select({
      id: deliveryConsignments.id,
      partyId: deliveryConsignments.partyId,
      branchId: deliveryConsignments.branchId,
      parcelStatus: deliveryConsignments.parcelStatus,
      status: deliveryConsignments.status,
      moneyStatus: deliveryConsignments.moneyStatus,
      codAmount: deliveryConsignments.codAmount,
      collectedAmount: deliveryConsignments.collectedAmount,
      counterSettledAmount: deliveryConsignments.counterSettledAmount,
      custodyRecognizedAt: deliveryConsignments.custodyRecognizedAt,
      createdAt: deliveryConsignments.createdAt,
      invoiceId: deliveryConsignments.invoiceId,
      sourceType: deliveryConsignments.sourceType,
      fulfillmentRequestId: deliveryConsignments.fulfillmentRequestId,
      aftercareExecutionId: deliveryConsignments.aftercareExecutionId,
      returnDeclaredAt: deliveryConsignments.returnDeclaredAt,
    })
    .from(deliveryConsignments)
    .where(inArray(deliveryConsignments.id, ids))
    .orderBy(asc(deliveryConsignments.id));
  const rows = await (existingTx ? query.for("update") : query);
  const byId = new Map(rows.map((r) => [Number(r.id), r]));

  for (const id of ids) {
    const cn = byId.get(id);
    if (!cn) throw new TRPCError({ code: "NOT_FOUND", message: `الإرسالية ${id} غير موجودة` });
    if (Number(cn.partyId) !== Number(input.partyId)) {
      throw new TRPCError({ code: "BAD_REQUEST", message: `الإرسالية ${id} لا تخصّ هذه الجهة` });
    }
    if (Number(cn.branchId) !== Number(input.branchId)) {
      throw new TRPCError({ code: "BAD_REQUEST", message: `الإرسالية ${id} تخصّ فرعاً آخر` });
    }
  }
  return { ids, byId };
}

/**
 * تحقّقٌ مسبقٌ لأسطر الكشف قبل الكتابة: تجاوز المتبقّي الحيّ أو رجوعٌ مُعلَن.
 * الحسمُ النهائيّ يبقى داخل المعاملة وتحت أقفال الصفوف في خدمات التسليم والتوريد.
 */
async function preValidateStatementLines(
  input: { partyId: number; lines: CompanyStatementLineInput[] },
  ids: number[],
  byId: Map<number, {
    codAmount: string; collectedAmount: string; counterSettledAmount?: string | null; invoiceId: number | null;
    sourceType?: string; fulfillmentRequestId?: number | null;
    parcelStatus: string; returnDeclaredAt: unknown;
  }>,
) {
  // 1) تجاوزُ COD أو رجوعٌ مُعلَن لكل سطر — تحقّقٌ محلّيّ من صفوف الإرسالية (متسق مع L772 حتى لطلبات التجهيز).
  for (const l of input.lines) {
    const cn = byId.get(Number(l.consignmentId));
    if (!cn) continue;
    if (cn.returnDeclaredAt != null) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: `الإرسالية ${l.consignmentId} أُعلن رجوعُها — لا يُثبَت تسليمها من كشف`,
      });
    }
    const declared = round2(money(l.collectedAmount));
    if (cn.sourceType === "AFTERCARE_EXECUTION" && !declared.isZero()) {
      throw new TRPCError({ code: "BAD_REQUEST", message: appErrorMessage({ what: "تعذر تحصيل مبلغ على معالجة مجانية", why: "إرسالية المعالجة لا تحمل مطالبة مالية على العميل", doThis: "سجّل إثبات التسليم بمبلغ صفر دون تغيير الفاتورة الأصلية" }) });
    }
    const codAmount = round2(money(cn.codAmount));
    const currentCollected = round2(money(cn.collectedAmount ?? "0"));
    const currentCounterSettled = round2(money(cn.counterSettledAmount ?? "0"));
    const available = round2(codAmount.minus(currentCollected).minus(currentCounterSettled));
    if (declared.gt(available)) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: `الإرسالية ${l.consignmentId}: مبلغ هذا الكشف ${declared.toFixed(2)} أكثر من المتبقّي ${available.isNegative() ? "0.00" : available.toFixed(2)} (COD ${codAmount.toFixed(2)} ناقص المحصّل سابقاً ${currentCollected.toFixed(2)})`,
      });
    }
  }
  // ⚠️ متبقّي الفاتورة يُفحَص داخل `confirmConsignmentDelivery` و`recordSupplementaryStatementCollection`
  // تحت قفل .for("update") — وهو المرجعُ الحاسمُ. فحصُه هنا استرشادياً بلا قفل يُنتج **إنذاراتٍ
  // كاذبة** حين تسدَّد الفاتورة بمسارٍ مشروعٍ سابقاً (عربونٌ عند الاستقبال أو دفعةٌ متجرية) فيبقى
  // `paidAmount>0` عند القراءة قبل الإثبات ⇒ نرفضُ تحصيلاً سيمرّ فعلاً داخل المعاملة (invoiceRemaining
  // يُحسَب من `collectedAmount + counterSettled + الأصل` لا paidAmount وحده). نتركُ الفحصَ لموقعه
  // الأصليّ ونكتفي هنا بالسطور المحلّية (رجوعٌ مُعلَن، تجاوز المتبقّي الحيّ).
}

/**
 * تطبيعُ مبالغ الأسطر + رفضُ السالب قبل أيّ كتابة، وفرزُها: **أسطرُ مالٍ** (>0) تمرّ
 * بالمرحلتين، و**أسطرُ إثباتٍ** (=0) بالمرحلة ① وحدها (انظر رأس الملف).
 */
function splitStatementLines(lines: CompanyStatementLineInput[]) {
  const collectedByLine = new Map<number, string>();
  const reasonByLine = new Map<number, string>();
  const moneyLines: CompanyStatementLineInput[] = [];
  for (const l of lines) {
    const amt = round2(money(l.collectedAmount));
    if (amt.lt(0)) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: `مبلغ تحصيلٍ سالب على سطر الإرسالية ${l.consignmentId} — صحّح الكشف قبل الإدخال`,
      });
    }
    const reason = l.shortfallReason?.trim() || null;
    if (reason && !isShortfallReason(reason)) {
      throw new TRPCError({ code: "BAD_REQUEST", message: appErrorMessage({
        what: `تعذر تسجيل سبب العجز للإرسالية ${l.consignmentId}`,
        why: "سبب العجز غير معروف في القائمة",
        doThis: "اختر سبباً من قائمة أسباب العجز ثم أعد تسجيل الكشف",
      }) });
    }
    if (
      l.shortfallResponsibility &&
      ![
        "CUSTOMER",
        "DELIVERY_PARTY",
        "COURIER_CUSTODY",
        "SHIPPING_FEE_ON_SHOP",
      ].includes(l.shortfallResponsibility)
    ) {
      throw new TRPCError({ code: "BAD_REQUEST", message: appErrorMessage({
        what: `تعذر تحديد مسؤولية فرق الإرسالية ${l.consignmentId}`,
        why: "مسؤولية الفرق غير معروفة",
        doThis: "اختر العميل أو جهة التوصيل أو أجرة توصيل على المكتبة وفق مستند التحصيل",
      }) });
    }
    if (l.shippingFeeOnShop != null && l.shippingFeeOnShop.trim() !== "") {
      const explicitShopFee = round2(money(l.shippingFeeOnShop));
      if (explicitShopFee.lt(0)) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: `أجرة التوصيل على المكتبة للإرسالية ${l.consignmentId} لا تصحّ أن تكون سالبة`,
        });
      }
    }
    if (l.shortfallResponsibility === "DELIVERY_PARTY" && !reason) {
      throw new TRPCError({ code: "BAD_REQUEST", message: appErrorMessage({
        what: `تعذر إسناد فرق الإرسالية ${l.consignmentId} إلى جهة التوصيل`,
        why: "يجب تحديد سبب مصنّف للفرق على جهة التوصيل",
        doThis: "اختر سبب العجز من القائمة بعد مراجعة كشف الشركة",
      }) });
    }
    if (reason && l.shortfallResponsibility && l.shortfallResponsibility !== "DELIVERY_PARTY") {
      throw new TRPCError({ code: "BAD_REQUEST", message: appErrorMessage({
        what: `تعذر تسجيل فرق الإرسالية ${l.consignmentId}`,
        why: "سبب عجز جهة التوصيل يتعارض مع مسؤولية الفرق المختارة",
        doThis: "راجع مستند التحصيل، ثم اختر مسؤولية الجهة أو أزل سبب العجز",
      }) });
    }
    if ((l.expectedDue == null) !== (l.expectedProven == null)) {
      throw new TRPCError({ code: "BAD_REQUEST", message: appErrorMessage({
        what: `تعذر مطابقة معاينة الإرسالية ${l.consignmentId}`,
        why: "يلزم إرسال المطالبة والتحصيل المثبت معاً",
        doThis: "حدّث معاينة الكشف لإرسال المبلغين الحاليين ثم أعد التسجيل",
      }) });
    }
    // التكرار يُرفض هنا لا في آلة التوريد وحدها: سطرا (صفر + مال) لنفس الطرد كانا سيندمجان
    // صامتَين قبل أن تراهما — والمرحلة ① تسبقها فلا يحميها حارسُها.
    if (collectedByLine.has(Number(l.consignmentId))) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: `الإرسالية ${l.consignmentId} مكرّرة في أسطر الكشف — سطرٌ واحد لكل طرد`,
      });
    }
    collectedByLine.set(Number(l.consignmentId), amt.toFixed(2));
    if (reason) reasonByLine.set(Number(l.consignmentId), reason);
    const expectedDueAmt =
      l.shortfallResponsibility === "SHIPPING_FEE_ON_SHOP" && l.expectedDue != null
        ? round2(money(l.expectedDue))
        : null;
    if (amt.gt(0) || (expectedDueAmt != null && expectedDueAmt.gt(0))) {
      moneyLines.push({
        consignmentId: Number(l.consignmentId),
        collectedAmount: (
          expectedDueAmt != null && expectedDueAmt.gt(amt) ? expectedDueAmt : amt
        ).toFixed(2),
      });
    }
  }
  return { collectedByLine, reasonByLine, moneyLines };
}

async function recordStatementRequestTx(tx: Tx, key: string | null | undefined, refId: number, hash: string) {
  if (!key) return;
  try {
    await recordIdempotencyKey(tx, "delivery.companyStatement", key, refId, hash);
  } catch (error) {
    if (isDupEntry(error)) throw new TRPCError({ code: "CONFLICT", message: appErrorMessage({
      what: "تعذر تسجيل طلب الكشف",
      why: "معرّف طلب الكشف سُجّل بالتزامن؛ راجع العملية قبل إعادة المحاولة",
      doThis: "افتح سجل كشوف الشركة وتحقق من الطلب المسجل قبل استخدام معرّف جديد",
    }) });
    throw error;
  }
}

/** Transfer only the still-unpaid customer claim, never proven courier cash. */
async function assignDeliveredStatementShortfallTx(
  tx: Tx,
  cn: { id: number; partyId: number; branchId: number; invoiceId: number | null; fulfillmentRequestId: number | null },
  amount: Decimal,
  reason: string,
  statementKey: string,
  actor: DeliveryTxActor,
) {
  if (amount.lte(0)) return;
  const suffix = idempotencyHash({ statementKey, consignmentId: cn.id }).slice(0, 32);
  const assigned = await loadAssignedChargeClaimsTx(tx, cn.id);
  if (cn.fulfillmentRequestId != null || assigned.rows.length > 0) {
    // التحقق من صافي العجز الفعلي غير المسوّى بدل مجرد وجود سطر تاريخي مُعكوس (الدورة 1).
    const activeShortfall = await shortfallAssignedForConsignmentTx(tx, cn.id, {
      partyId: cn.partyId,
      branchId: cn.branchId,
    });
    if (activeShortfall.gt(0)) {
      throw new TRPCError({ code: "PRECONDITION_FAILED", message: appErrorMessage({
        what: "تعذر تسجيل عجز إضافي للطلب المصنف",
        why: `يوجد عجز مفتوح سابق بقيمة ${activeShortfall.toFixed(2)} د.ع يحتاج مطابقة قبل إعادة التخصيص`,
        doThis: "راجع مطالبات الطلب ودفتر العجز قبل إكمال الكشف",
      }) });
    }
    const result = await collectAssignedConsignmentClaimsTx(tx, {
      consignmentId: cn.id, actualAmount: "0.00", eventKey: statementKey,
      shortfallReason: reason, supplementary: true,
    }, { userId: actor.userId, branchId: cn.branchId });
    if (!result || !money(result.shortfallAmount).eq(amount)) {
      throw new TRPCError({ code: "PRECONDITION_FAILED", message: appErrorMessage({
        what: `تعذر إسناد عجز الإرسالية ${cn.id}`,
        why: "مطالبات الطلب المصنف لا تطابق الفرق غير المثبت",
        doThis: "طابق مطالبات الطلب مع دفتر الإرسالية ثم أعد تسجيل الكشف",
      }) });
    }
    return;
  }
  const invoice = cn.invoiceId == null ? undefined : (await tx.select().from(invoices)
    .where(eq(invoices.id, cn.invoiceId)).for("update").limit(1))[0];
  if (!invoice || ["CANCELLED", "RETURNED", "SUPERSEDED"].includes(invoice.status) ||
      Number(invoice.branchId) !== cn.branchId ||
      !round2(Decimal.max(0, money(invoice.total).minus(money(invoice.returnedTotal ?? "0"))
        .minus(money(invoice.paidAmount)))).eq(amount)) {
    throw new TRPCError({ code: "PRECONDITION_FAILED", message: appErrorMessage({
      what: `تعذر إسناد عجز الإرسالية ${cn.id}`,
      why: "متبقي الفاتورة لا يطابق الفرق غير المثبت على جهة التوصيل",
      doThis: "راجع حالة الفاتورة ومتبقيها ودفتر الإرسالية قبل تسجيل العجز",
    }) });
  }
  await adjustDeliveryBalance(tx, cn.partyId, amount);
  await appendDeliveryLedgerEntry(tx, {
    eventKey: `CN:${cn.id}:SHORTFALL_ASSIGNED:STMT:${suffix}`,
    partyId: cn.partyId, consignmentId: cn.id, branchId: cn.branchId,
    entryType: "SHORTFALL_ASSIGNED", amount: toDbMoney(amount),
    shortfallReason: reason, actorUserId: actor.userId,
  });
  await postEntry(tx, {
    entryType: "DELIVERY_DISPATCH", branchId: cn.branchId, invoiceId: cn.invoiceId,
    deliveryPartyId: cn.partyId, amount, createdBy: actor.userId,
    dedupeKey: `DELIVERY_CUSTODY_STMT_SHORT:${cn.id}:${suffix}`,
    postingIntent: deliveryDispatchMemoIntent(), notes: "عجز تحصيل متمم مثبت بكشف الشركة",
  });
  await postEntry(tx, {
    entryType: "PAYMENT_IN", branchId: cn.branchId, invoiceId: cn.invoiceId,
    customerId: invoice.customerId, deliveryPartyId: cn.partyId, amount, createdBy: actor.userId,
    dedupeKey: `PAYMENT_IN:COURIER_DELIVERY_SUPP:${cn.id}:${suffix}`,
    postingIntent: deliveryCustomerCollectionIntent(amount), notes: "نقل المتبقي غير المحصل إلى ذمة جهة التوصيل",
  });
  const paid = round2(money(invoice.paidAmount).plus(amount));
  await tx.update(invoices).set({ paidAmount: toDbMoney(paid),
    status: computeInvoiceStatus(invoice.total, toDbMoney(paid), invoice.returnedTotal), paymentDate: new Date() })
    .where(eq(invoices.id, invoice.id));
  if (invoice.customerId != null) await adjustCustomerBalance(tx, Number(invoice.customerId), amount.neg());
}

export async function recordCompanyStatement(
  input: CompanyStatementInput,
  actor: DeliveryTxActor,
): Promise<CompanyStatementResult> {
  const statementNumber = input.statementNumber.trim();
  if (statementNumber.length < 2) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "رقم كشف الشركة مطلوب" });
  }
  if (!input.lines.length) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "الكشف بلا أسطر" });
  }
  const { collectedByLine, reasonByLine, moneyLines } = splitStatementLines(input.lines);
  if (input.lines.some((line) => line.shortfallReason?.trim() && line.shortfallResponsibility !== "DELIVERY_PARTY")) {
    throw new TRPCError({ code: "BAD_REQUEST", message: appErrorMessage({
      what: "تعذر تسجيل سبب العجز في كشف الشركة",
      why: "سبب عجز جهة التوصيل يحتاج اختيار مسؤوليتها صراحةً",
      doThis: "راجع السطر واختر مسؤولية جهة التوصيل أو أزل سبب العجز",
    }) });
  }
  const proofOnly = moneyLines.length === 0;
  const declaredProofDeduction = round2(money(input.deductionsTotal ?? "0"));
  if (proofOnly) {
    if (input.appendToStatement) {
      throw new TRPCError({ code: "BAD_REQUEST", message: appErrorMessage({
        what: "تعذر إكمال كشف الشركة بإثبات بلا نقد",
        why: "إثبات بلا نقد لا ينشئ دفعة كشف؛ أزل خيار إكمال الكشف",
        doThis: "سجّل الإثبات دون خيار إكمال الكشف، أو أضف مبلغ الدفعة التي استلمتها",
      }) });
    }
    // كشفُ إثباتٍ محض: لا نقد يدخل ⇒ نقدٌ معدودٌ غير صفريّ تناقضٌ يُرفض **قبل أيّ كتابة**
    // — قبولُه كان سيُدخل الدرجَ مالاً بلا سطرٍ يقابله (خرقُ «لا دينار بلا مسار» §٥).
    if (!round2(money(input.countedCash)).isZero()) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: `كل أسطر الكشف صفرية (إثبات تسليمٍ بلا نقد) والنقد المعدود ${round2(money(input.countedCash)).toFixed(2)} — أدخِل صفراً، أو أضف أسطر التحصيل التي يقابلها هذا النقد`,
      });
    }
    if (declaredProofDeduction.lt(0)) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "استقطاع الكشف لا يصحّ أن يكون سالباً",
      });
    }
  }

  const remittanceInput: RemittanceInput | null = proofOnly
    ? null
    : {
        branchId: input.branchId,
        partyId: input.partyId,
        lines: moneyLines,
        countedCash: round2(money(input.countedCash)).toFixed(2),
        requireFullShipment: true,
        shiftType: input.shiftType,
        clientRequestId: input.clientRequestId ?? (input.appendToStatement
          ? `stmt-batch:${input.partyId}:${idempotencyHash({ statementNumber, lines: input.lines }).slice(0, 32)}`
          : `stmt:${input.partyId}:${statementNumber}`),
        targetShiftId: input.targetShiftId,
        paymentMethod: input.paymentMethod,
        reference: input.reference,
        externalPaymentAttemptId: input.externalPaymentAttemptId,
        externalPaymentDeviceId: input.externalPaymentDeviceId,
        payments: input.payments,
        ...(input.settleFeesSeparately ? { settleFeesSeparately: true } : {}),
        ...(input.payRemainingFeesFromShift ? { payRemainingFeesFromShift: true } : {}),
        companyStatement: {
          statementNumber,
          isContinuation: input.appendToStatement === true,
          statementDate: input.statementDate ?? null,
          attachmentUrl: input.attachmentUrl ?? null,
          deductionsTotal: input.deductionsTotal ?? null,
          notes: input.notes ?? null,
          statementLines: input.lines.map((line) => ({
            consignmentId: Number(line.consignmentId),
            collectedAmount: round2(money(line.collectedAmount)).toFixed(2),
            shortfallReason: line.shortfallReason?.trim() || null,
            ...(line.shortfallResponsibility ? { shortfallResponsibility: line.shortfallResponsibility } : {}),
            ...(line.expectedDue != null ? { expectedDue: toDbMoney(money(line.expectedDue)) } : {}),
            ...(line.expectedProven != null ? { expectedProven: toDbMoney(money(line.expectedProven)) } : {}),
            ...(line.zeroDeliveryConfirmed != null ? { zeroDeliveryConfirmed: line.zeroDeliveryConfirmed } : {}),
            ...(line.shippingFeeOnShop != null && line.shippingFeeOnShop.trim() !== ""
              ? { shippingFeeOnShop: toDbMoney(money(line.shippingFeeOnShop)) }
              : {}),
          })),
        },
      };
  const proofKey = input.clientRequestId ?? `stmt-proof:${input.partyId}:${statementNumber}`;
  const proofHash = idempotencyHash({
    partyId: input.partyId, branchId: input.branchId, statementNumber,
    lines: input.lines.map((line) => ({
      consignmentId: Number(line.consignmentId), collectedAmount: toDbMoney(money(line.collectedAmount)),
      shortfallResponsibility: line.shortfallResponsibility ?? null,
      shortfallReason: line.shortfallReason?.trim() || null,
      expectedDue: line.expectedDue == null ? null : toDbMoney(money(line.expectedDue)),
      expectedProven: line.expectedProven == null ? null : toDbMoney(money(line.expectedProven)),
      zeroDeliveryConfirmed: line.zeroDeliveryConfirmed ?? false,
      ...(line.shippingFeeOnShop != null && line.shippingFeeOnShop.trim() !== ""
        ? { shippingFeeOnShop: toDbMoney(money(line.shippingFeeOnShop)) }
        : {}),
    })).sort((a, b) => a.consignmentId - b.consignmentId),
    statementDate: input.statementDate ?? null, attachmentUrl: input.attachmentUrl ?? null,
    notes: input.notes ?? null, countedCash: toDbMoney(money(input.countedCash)),
    deductionsTotal: toDbMoney(money(input.deductionsTotal ?? "0")),
    shiftType: input.shiftType ?? "RECEPTION", targetShiftId: input.targetShiftId ?? null,
    appendToStatement: input.appendToStatement === true,
    ...(input.settleFeesSeparately ? { settleFeesSeparately: true } : {}),
    ...(input.payRemainingFeesFromShift ? { payRemainingFeesFromShift: true } : {}),
  });

  const hasShippingFeeOnShopLine = input.lines.some(
    (line) => line.shortfallResponsibility === "SHIPPING_FEE_ON_SHOP",
  );
  return withTx(async (tx) => {
  let cashSourceLock: DeliveryRemittanceCashSourceLock | undefined;
  let proofTopupShiftId: number | null = null;
  if (remittanceInput) {
    // exact replay يسبق تعارض رقم الكشف: النقر المزدوج يعيد السند نفسه بلا أقفالٍ أو آثار.
    const replay = await findDeliveryRemittanceReplayInTx(tx, remittanceInput);
    if (replay) return companyStatementReplayResult(statementNumber, replay);

    // الترتيب العالمي للمسارات المالية: مصدر النقد ← الجهة ← الإرسالية ← الفاتورة.
    cashSourceLock = await lockDeliveryRemittanceCashSourceInTx(tx, remittanceInput, actor);
  } else if (hasShippingFeeOnShopLine) {
    const provisionalRemitInput: RemittanceInput = {
      branchId: input.branchId,
      partyId: input.partyId,
      lines: input.lines.map((l) => ({
        consignmentId: Number(l.consignmentId),
        collectedAmount: round2(money(l.collectedAmount)).toFixed(2),
      })),
      countedCash: round2(money(input.countedCash)).toFixed(2),
      requireFullShipment: true,
      shiftType: input.shiftType,
      targetShiftId: input.targetShiftId,
      paymentMethod: input.paymentMethod,
      reference: input.reference,
      externalPaymentAttemptId: input.externalPaymentAttemptId,
      externalPaymentDeviceId: input.externalPaymentDeviceId,
      payments: input.payments,
      ...(input.settleFeesSeparately ? { settleFeesSeparately: true } : {}),
      ...(input.payRemainingFeesFromShift ? { payRemainingFeesFromShift: true } : {}),
    };
    cashSourceLock = await lockDeliveryRemittanceCashSourceInTx(
      tx,
      provisionalRemitInput,
      actor,
    );
  } else if (
    proofOnly &&
    input.payRemainingFeesFromShift === true &&
    input.settleFeesSeparately !== true
  ) {
    const cashSrc = await shiftIdForCashTx(
      tx,
      {
        userId: actor.userId,
        branchId: actor.branchId ?? undefined,
        role: actor.role,
      },
      input.branchId,
      "صرف أجور كشف شركة توصيل",
      input.shiftType ?? "RECEPTION",
      input.targetShiftId,
    );
    if (cashSrc.shiftId == null || cashSrc.cashBucket !== "DRAWER") {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "تعذّر صرف أجور كشف شركة التوصيل من درج الوردية",
          why: "لا توجد وردية نقدية مفتوحة مرتبطة بهذا الطلب لصرف الأجور منها",
          doThis: "افتح وردية الاستقبال/الكاشير أو حدّد الوردية المستهدفة أولاً، أو أطفئ خيار الصرف الفوري لتسويتها لاحقاً",
        }),
      });
    }
    await lockCashSourceForUpdate(tx, {
      branchId: input.branchId,
      cashBucket: "DRAWER",
      shiftId: cashSrc.shiftId,
    });
    proofTopupShiftId = cashSrc.shiftId;
  }

  // بعد مصدر النقد (إن وُجد) نقفل الجهة، ثمّ تقفل خدماتُ التسليم الوثائقَ بترتيبها التصاعدي.
  const party = (
    await tx
      .select({
        id: deliveryParties.id,
        partyType: deliveryParties.partyType,
        branchId: deliveryParties.branchId,
        isActive: deliveryParties.isActive,
        useCommissionForSettlement: deliveryParties.useCommissionForSettlement,
      })
      .from(deliveryParties)
      .where(eq(deliveryParties.id, input.partyId))
      .for("update")
      .limit(1)
  )[0];
  // تعطيل الجهة يمنع الإسناد الجديد فقط (dispatch/dispatchInvoice) ولا يحبس تسوية الإرساليات التاريخية المفتوحة.
  if (!party) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: appErrorMessage({
        what: "تعذّر تسجيل كشف شركة التوصيل",
        why: "جهة التوصيل غير موجودة في السجل",
        doThis: "اختر شركة توصيل موجودة من القائمة ثم أعد تسجيل الكشف",
      }),
    });
  }
  if (party.partyType !== "COMPANY") {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "تعذّر تسجيل كشف شركة التوصيل",
        why: "الجهة المختارة مندوب فردي وليست شركة توصيل؛ كشف الشركة مخصص لبوالص الشركات فقط",
        doThis: "استخدم تسوية المندوب للجهة الفردية، أو اختر شركة التوصيل المطابقة للكشف",
      }),
    });
  }
  if (party.branchId != null && Number(party.branchId) !== input.branchId) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: appErrorMessage({
        what: "تعذّر تسجيل كشف شركة التوصيل",
        why: "شركة التوصيل تخصّ فرعاً آخر غير فرع الكشف",
        doThis: "افتح الكشف من فرع الشركة الصحيح أو اختر الشركة المرتبطة بهذا الفرع",
      }),
    });
  }
  // One client request cannot change between proof-only and money-bearing work.
  if (input.clientRequestId) {
    const otherOperation = proofOnly ? "delivery.remit" : "delivery.companyStatementProof";
    if (await checkIdempotency(tx, otherOperation, input.clientRequestId, undefined, { forUpdate: true }) != null) {
      throw new TRPCError({ code: "CONFLICT", message: appErrorMessage({
        what: "تعذر تسجيل طلب كشف الشركة",
        why: "معرّف الطلب مستخدم لنوع آخر من كشف الشركة؛ استخدم معرّفاً جديداً",
        doThis: "راجع العملية السابقة، ثم استخدم معرّفاً جديداً إذا كانت هذه عملية أخرى",
      }) });
    }
  }
  const unifiedReplay = input.clientRequestId
    ? await checkIdempotency(tx, "delivery.companyStatement", input.clientRequestId, proofHash,
      { requireStoredHash: true, forUpdate: true })
    : null;
  if (remittanceInput) {
    // إعادةُ الفحص تحت قفلَي المصدر والجهة تغلق سباق طلبَين حملا المفتاح نفسه.
    const replayAfterLock = await findDeliveryRemittanceReplayInTx(
      tx,
      remittanceInput,
      { forUpdate: true },
    );
    if (replayAfterLock) {
      return companyStatementReplayResult(statementNumber, replayAfterLock);
    }
  }
  if (proofOnly && await checkIdempotency(tx, "delivery.companyStatementProof", proofKey, proofHash,
    { requireStoredHash: true, forUpdate: true }) != null) {
    return {
      remittanceId: null,
      remittanceNumber: null,
      statementNumber,
      deliveriesConfirmed: 0,
      collectedTotal: "0.00",
      feesTotal: "0.00",
      deductionsTotal: "0.00",
      netRemitted: "0.00",
      cashRemitted: "0.00",
      cardRemitted: "0.00",
      paymentMethod: "CASH",
      earnedFeesTotal: "0.00",
      pendingFeeConsignmentIds: [],
      unpaidFeesRemaining: "0.00",
      feeTopupReceiptId: null,
      feeTopupPaid: "0.00",
      proofOnly: true,
      idempotentReplay: true,
    };
  }
  if (unifiedReplay != null) {
    throw new TRPCError({ code: "CONFLICT", message: appErrorMessage({
      what: "تعذر إعادة طلب كشف الشركة",
      why: "سجل إعادة طلب كشف الشركة غير مكتمل؛ راجع المستند قبل الإعادة",
      doThis: "افتح سجل الكشف واطلب مطابقة المستند مع السند قبل إرسال طلب جديد",
    }) });
  }
  if (proofOnly) await assertStatementNotUsed(input.partyId, statementNumber, tx, true);
  if (!proofOnly && !input.appendToStatement) await assertStatementNotUsed(input.partyId, statementNumber, tx, false);

  // ── المرحلة ①: إثبات التسليم لكل سطرٍ غير مختوم — **بنوعَي السطر معاً** ──
  // القراءة قبل الكتابة تحدّد **ما يحتاج إثباتاً فعلاً**؛ الأسطر المختومة سلفاً (بوّابة مندوب
  // أو كشف سابق) لا يُعاد ختمها؛ قد يلزم تحصيل متمم أو إسناد الجزء غير المثبت إلى الجهة.
  const { ids, byId } = await loadStatementConsignments(input, tx);
  for (const id of ids) {
    const current = byId.get(id);
    if (!current) continue;
    const updated = await attachUnattachedInvoiceChargesTx(tx, id, {
      userId: actor.userId,
      branchId: input.branchId,
    });
    if (updated.codAmount !== current.codAmount) {
      current.codAmount = updated.codAmount;
    }
  }
  // The same physical shipment must be complete even after customer delivery.
  const statementIds = new Set(ids);
  const checkedMembers = new Set<number>();
  for (const id of ids) {
    if (checkedMembers.has(id)) continue;
    const members = operationalShipmentMembers(await loadShipmentMembersTx(tx, id, { currentRead: true }));
    for (const member of members) checkedMembers.add(Number(member.id));
    const missing = [];
    for (const member of members) {
      if (Number(member.partyId) !== input.partyId || Number(member.branchId) !== input.branchId) {
        throw new TRPCError({ code: "PRECONDITION_FAILED", message: appErrorMessage({ what: "تعذر تسجيل الشحنة", why: "أحد أعضائها يخص جهة أو فرعاً آخر", doThis: "راجع جهة وفرع كل فاتورة مرتبطة بالشحنة" }) });
      }
      const due = round2(money(member.codAmount).minus(money(member.collectedAmount))
        .minus(money(member.counterSettledAmount ?? "0"))
        .minus(await shortfallAssignedForConsignmentTx(tx, Number(member.id), { partyId: input.partyId, branchId: input.branchId })));
      if (!statementIds.has(Number(member.id)) && (member.parcelStatus !== "DELIVERED" || due.gt(0))) missing.push(member.id);
    }
    if (missing.length) {
      throw new TRPCError({ code: "PRECONDITION_FAILED", message: appErrorMessage({
        what: "تعذر تسجيل جزء من شحنة في كشف الشركة",
        why: "تضم الشحنة فواتير أخرى غير موجودة في أسطر الكشف",
        doThis: "أضف جميع فواتير الشحنة إلى الكشف أو أكد الشحنة كاملة من تفاصيل التوصيل",
      }) });
    }
  }
  // فحصٌ مسبقٌ لكل شروط الرفض المُنتظَرة قبل أيّ كتابة (Codex P1 #5).
  await preValidateStatementLines(input, ids, byId);
  const stmtMemberships = ids.length
    ? await tx
        .select({
          consignmentId: deliveryShipmentMembers.consignmentId,
          leaderConsignmentId: deliveryShipmentMembers.leaderConsignmentId,
        })
        .from(deliveryShipmentMembers)
        .where(inArray(deliveryShipmentMembers.consignmentId, ids))
        .for("share")
    : [];
  const leaderIdByCnId = new Map(
    stmtMemberships.map((m) => [
      Number(m.consignmentId),
      Number(m.leaderConsignmentId),
    ]),
  );
  const feeOwnerIdOf = (cid: number) => leaderIdByCnId.get(cid) ?? cid;
  const lineById = new Map(input.lines.map((line) => [Number(line.consignmentId), line]));
  const targetShopFeeByCnId = new Map<number, Decimal>();
  const explicitShopFeeOwnerIds = new Set<number>();
  const shortfallShopFeeByOwnerId = new Map<number, Decimal>();
  const skipAutoPrepaidShopIds = new Set<number>();
  const plans = new Map<number, { due: Decimal; proven: Decimal; declared: Decimal;
    custodyRemaining: Decimal; unprovenRemaining: Decimal; responsibility: StatementShortfallResponsibility; reason: string | null }>();
  for (const id of ids) {
    const cn = byId.get(id)!;
    const line = lineById.get(id)!;
    const reason = reasonByLine.get(id) ?? null;
    const responsibility = line.shortfallResponsibility ?? "CUSTOMER";
    let due = round2(money(cn.codAmount).minus(money(cn.collectedAmount))
      .minus(money(cn.counterSettledAmount ?? "0"))
      .minus(await shortfallAssignedForConsignmentTx(tx, id, { partyId: input.partyId, branchId: input.branchId })));
    const proven = await unremittedCollectionForConsignmentTx(tx, id, { partyId: input.partyId, branchId: input.branchId });
    const rawDeclared = money(collectedByLine.get(id) ?? "0");
    // مزامنة الطرود المسدّدة بالكاونتر (codDue الحي == 0 بينما codAmount القديم لم يُحدَّث بعد)
    if (cn.invoiceId != null && rawDeclared.isZero()) {
      const liveInv = (
        await tx
          .select()
          .from(invoices)
          .where(eq(invoices.id, Number(cn.invoiceId)))
          .for("update")
          .limit(1)
      )[0];
      if (liveInv && !["CANCELLED", "RETURNED", "SUPERSEDED"].includes(liveInv.status)) {
        const liveCharges = await loadAssignedChargeClaimsTx(tx, id);
        const liveInvoiceDue = round2(
          assignedGoodsCodDue(liveInv, await creditCollectionChoiceTx(tx, id)).plus(
            liveCharges.remaining,
          ),
        );
        if (liveInvoiceDue.isZero() && due.minus(proven).gt(0)) {
          const counterDelta = round2(due.minus(proven));
          const nextCounterSettled = round2(
            money(cn.counterSettledAmount ?? "0").plus(counterDelta),
          );
          await tx
            .update(deliveryConsignments)
            .set({ counterSettledAmount: toDbMoney(nextCounterSettled) })
            .where(eq(deliveryConsignments.id, id));
          cn.counterSettledAmount = toDbMoney(nextCounterSettled);
          due = round2(due.minus(counterDelta));
        }
      }
    }
    if (
      line.expectedDue != null &&
      !(due.isZero() && round2(money(line.expectedDue)).isZero()) &&
      (!due.eq(round2(money(line.expectedDue))) ||
        !proven.eq(round2(money(line.expectedProven))))
    ) {
      throw new TRPCError({ code: "CONFLICT", message: appErrorMessage({
        what: `تغيرت مطالبة الإرسالية ${id}`, why: "المطالبة أو التحصيل المثبت تغير منذ المعاينة",
        doThis: "حدّث الكشف وراجع المبلغ والفرق قبل التسجيل",
      }) });
    }
    const feeOwnerId = feeOwnerIdOf(id);
    if (line.shippingFeeOnShop != null && line.shippingFeeOnShop.trim() !== "") {
      const explicitShopFee = round2(money(line.shippingFeeOnShop));
      if (explicitShopFee.isZero()) {
        skipAutoPrepaidShopIds.add(id);
        skipAutoPrepaidShopIds.add(feeOwnerId);
      } else {
        explicitShopFeeOwnerIds.add(feeOwnerId);
        targetShopFeeByCnId.set(feeOwnerId, explicitShopFee);
      }
    }
    let declared = rawDeclared;
    if (responsibility === "SHIPPING_FEE_ON_SHOP") {
      const shopFeeDiff = round2(due.minus(rawDeclared));
      if (shopFeeDiff.lte(0)) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: appErrorMessage({
            what: `تعذر احتساب فرق الإرسالية ${id} أجرة توصيل على المكتبة`,
            why: "لا يوجد فرق موجب بين قيمة الفاتورة ومبلغ سطر الكشف",
            doThis: "أدخل صافي سطر الكشف أو حدّد أجرة الشركة مباشرةً",
          }),
        });
      }
      const nextShortfallFee = round2(
        (shortfallShopFeeByOwnerId.get(feeOwnerId) ?? money(0)).plus(shopFeeDiff),
      );
      shortfallShopFeeByOwnerId.set(feeOwnerId, nextShortfallFee);
      skipAutoPrepaidShopIds.delete(feeOwnerId);
      if (!explicitShopFeeOwnerIds.has(feeOwnerId)) {
        targetShopFeeByCnId.set(feeOwnerId, nextShortfallFee);
      }
      declared = due;
      collectedByLine.set(id, due.toFixed(2));
      const existingMoneyIdx = moneyLines.findIndex(
        (m) => Number(m.consignmentId) === id,
      );
      if (due.gt(0)) {
        if (existingMoneyIdx >= 0) {
          moneyLines[existingMoneyIdx] = {
            consignmentId: id,
            collectedAmount: due.toFixed(2),
          };
        } else {
          moneyLines.push({
            consignmentId: id,
            collectedAmount: due.toFixed(2),
          });
        }
      }
    }
    if (declared.isZero() && due.gt(0) && line.zeroDeliveryConfirmed !== true) {
      throw new TRPCError({ code: "PRECONDITION_FAILED", message: appErrorMessage({
        what: `تعذر تسجيل سطر الصفر للإرسالية ${id}`,
        why: `يلزم الإقرار الصريح بتسليم الإرسالية ${id} لسطر الصفر`,
        doThis: "تحقق من تسليم الإرسالية ثم أكد الإقرار، أو أزل السطر من الكشف",
      }) });
    }
    if (due.lt(0) || proven.gt(due) || declared.gt(due)) {
      throw new TRPCError({ code: "PRECONDITION_FAILED", message: appErrorMessage({
        what: `تعذر مطابقة الإرسالية ${id}`, why: "المبلغ المعلن أو التحصيل المثبت يتجاوز المطالبة الحالية",
        doThis: "راجع الفاتورة ودفتر الإرسالية قبل تسجيل الكشف",
      }) });
    }
    const partial = declared.lt(due);
    if (partial && (line.shortfallResponsibility == null || line.expectedDue == null || line.expectedProven == null)) {
      throw new TRPCError({ code: "PRECONDITION_FAILED", message: appErrorMessage({
        what: `تعذر تسجيل فرق الإرسالية ${id}`, why: "الفرق يحتاج مسؤولية صريحة ولقطة المطالبة والتحصيل المثبت",
        doThis: "حدّث الكشف وحدد مسؤولية الفرق قبل التسجيل",
      }) });
    }
    const custodyRemaining = round2(Decimal.max(0, proven.minus(declared)));
    const unprovenRemaining = round2(due.minus(Decimal.max(proven, declared)));
    if (unprovenRemaining.isZero() && custodyRemaining.gt(0)) {
      if ((line.shortfallResponsibility && line.shortfallResponsibility !== "COURIER_CUSTODY") || reason) {
        throw new TRPCError({ code: "PRECONDITION_FAILED", message: appErrorMessage({
          what: `تعذر تسجيل مسؤولية فرق الإرسالية ${id}`,
          why: "الفرق كله نقد مثبت في عهدة جهة التوصيل؛ المسؤولية أو السبب المرسل غير مطابق",
          doThis: "اختر العهدة المثبتة وأزل سبب العجز بعد مطابقة النقد غير المورد",
        }) });
      }
    }
    if (responsibility === "COURIER_CUSTODY" && (unprovenRemaining.gt(0) || custodyRemaining.lte(0))) {
      throw new TRPCError({ code: "PRECONDITION_FAILED", message: appErrorMessage({
        what: `تعذر إثبات عهدة الإرسالية ${id}`, why: "جزء من الفرق لم يثبت قبضه لدى جهة التوصيل",
        doThis: "حدد مسؤولية العميل أو الجهة للجزء غير المثبت، ولا تعتبره نقداً مقبوضاً",
      }) });
    }
    if (responsibility === "DELIVERY_PARTY" && unprovenRemaining.isZero()) {
      throw new TRPCError({ code: "PRECONDITION_FAILED", message: appErrorMessage({
        what: `تعذر تسجيل عجز للإرسالية ${id}`,
        why: "لا يوجد فرق غير مثبت يمكن تسجيل سببه عجزاً على الجهة",
        doThis: "راجع التحصيل المثبت وأزل سبب العجز أو اختر العهدة إن بقي نقد غير مورد",
      }) });
    }
    if (cn.parcelStatus !== "DELIVERED" && proven.gt(0) && (declared.gt(0) || responsibility === "DELIVERY_PARTY")) {
      throw new TRPCError({ code: "PRECONDITION_FAILED", message: appErrorMessage({
        what: `تعذر تسجيل كشف الإرسالية ${id}`,
        why: "للإرسالية غير المسلمة تحصيل سابق مثبت يحتاج مطابقة قبل الكشف",
        doThis: "طابق مستند التسليم والتحصيل السابق مع دفتر الإرسالية قبل تسجيل كشف جديد",
      }) });
    }
    const addsCustody = (cn.parcelStatus !== "DELIVERED" ? declared.gt(0) : declared.gt(proven)) ||
      (responsibility === "DELIVERY_PARTY" && unprovenRemaining.gt(0));
    if (addsCustody) {
      const opening = (await tx.select({ createdAt: deliveryLedgerEntries.createdAt }).from(deliveryLedgerEntries)
        .where(and(eq(deliveryLedgerEntries.partyId, input.partyId),
          eq(deliveryLedgerEntries.eventKey, `BACKFILL:PARTY:${input.partyId}:CASH_CUSTODY`),
          effectiveDeliveryLedgerEntrySql())).for("share").limit(1))[0];
      if (opening && cn.createdAt.getTime() <= opening.createdAt.getTime()) {
        throw new TRPCError({ code: "PRECONDITION_FAILED", message: appErrorMessage({
          what: `تعذر تسجيل تحصيل الإرسالية ${id} تلقائياً`, why: "توجد عهدة افتتاحية تاريخية قد تشمل هذا المبلغ",
          doThis: "طابق العهدة مع مستندات الإرسالية قبل تسجيل تحصيل أو عجز جديد",
        }) });
      }
    }
    if (
      cn.sourceType !== "AFTERCARE_EXECUTION" &&
      (cn.parcelStatus !== "DELIVERED" || partial || declared.gt(proven))
    ) {
      const invoice = cn.invoiceId == null ? undefined : (await tx.select().from(invoices)
        .where(eq(invoices.id, Number(cn.invoiceId))).for("update").limit(1))[0];
      const charges = await loadAssignedChargeClaimsTx(tx, id);
      const invoiceDue = round2(assignedGoodsCodDue(invoice, await creditCollectionChoiceTx(tx, id)).plus(charges.remaining));
      if (!invoiceDue.eq(due.minus(proven))) {
        throw new TRPCError({ code: "PRECONDITION_FAILED", message: appErrorMessage({
          what: `تعذر تسجيل الإرسالية ${id}`, why: `متبقي الفاتورة والأجور ${invoiceDue.toFixed(2)} لا يطابق الجزء غير المثبت ${due.minus(proven).toFixed(2)}`,
          doThis: "طابق الفاتورة والتحصيل المثبت قبل تسجيل الفرق",
        }) });
      }
    }
    plans.set(id, { due, proven, declared, custodyRemaining, unprovenRemaining, responsibility, reason });
  }
  // إذا تحوّل سطر صفري إلى تحصيل كامل بسبب SHIPPING_FEE_ON_SHOP (مثال: فاتورة 5,000 وصافي الكشف 0.00 بعد أجرة 5,000)
  // نبني remittanceInput وقفل مصدر النقد الآن قبل بدء المرحلة الثانية.
  let effectiveProofOnly = moneyLines.length === 0;
  let effectiveRemittanceInput = remittanceInput;
  if (!effectiveProofOnly && !effectiveRemittanceInput) {
    const upgradedInput: RemittanceInput = {
      branchId: input.branchId,
      partyId: input.partyId,
      lines: moneyLines,
      countedCash: round2(money(input.countedCash)).toFixed(2),
      requireFullShipment: true,
      shiftType: input.shiftType,
      clientRequestId:
        input.clientRequestId ?? `stmt:${input.partyId}:${statementNumber}`,
      targetShiftId: input.targetShiftId,
      paymentMethod: input.paymentMethod,
      reference: input.reference,
      externalPaymentAttemptId: input.externalPaymentAttemptId,
      externalPaymentDeviceId: input.externalPaymentDeviceId,
      payments: input.payments,
      ...(input.settleFeesSeparately ? { settleFeesSeparately: true } : {}),
      ...(input.payRemainingFeesFromShift ? { payRemainingFeesFromShift: true } : {}),
      companyStatement: {
        statementNumber,
        isContinuation: input.appendToStatement === true,
        statementDate: input.statementDate ?? null,
        attachmentUrl: input.attachmentUrl ?? null,
        deductionsTotal: input.deductionsTotal ?? null,
        notes: input.notes ?? null,
        statementLines: input.lines.map((line) => ({
          consignmentId: Number(line.consignmentId),
          collectedAmount:
            collectedByLine.get(Number(line.consignmentId)) ??
            round2(money(line.collectedAmount)).toFixed(2),
          shortfallReason: line.shortfallReason?.trim() || null,
          ...(line.shortfallResponsibility
            ? { shortfallResponsibility: line.shortfallResponsibility }
            : {}),
          ...(line.expectedDue != null
            ? { expectedDue: toDbMoney(money(line.expectedDue)) }
            : {}),
          ...(line.expectedProven != null
            ? { expectedProven: toDbMoney(money(line.expectedProven)) }
            : {}),
          ...(line.zeroDeliveryConfirmed != null
            ? { zeroDeliveryConfirmed: line.zeroDeliveryConfirmed }
            : {}),
          ...(line.shippingFeeOnShop != null && line.shippingFeeOnShop.trim() !== ""
            ? { shippingFeeOnShop: toDbMoney(money(line.shippingFeeOnShop)) }
            : {}),
        })),
      },
    };
    effectiveRemittanceInput = upgradedInput;
    if (!cashSourceLock) {
      cashSourceLock = await lockDeliveryRemittanceCashSourceInTx(
        tx,
        upgradedInput,
        actor,
      );
    }
  } else if (effectiveRemittanceInput) {
    effectiveRemittanceInput.lines = moneyLines;
  }
  const statementBatch = effectiveProofOnly
    ? null
    : await prepareStatementBatchTx(tx, input, statementNumber, actor);
  if (effectiveRemittanceInput?.companyStatement && statementBatch)
    effectiveRemittanceInput.companyStatement.storeOriginalNumber =
      statementBatch.storeOriginalNumber;
  const needConfirm = ids
    .filter((id) => byId.get(id)!.parcelStatus !== "DELIVERED")
    .sort((a, b) => a - b);
  const alreadyDeliveredIds = ids
    .filter((id) => byId.get(id)!.parcelStatus === "DELIVERED")
    .sort((a, b) => a - b);
  for (const id of needConfirm) {
    // مفتاحٌ مشتقٌّ من (الكشف × الإرسالية): إعادة إدخال الكشف تُعيد النتيجة نفسها بلا قيدٍ ثانٍ.
    // يثبت مبلغ هذا السطر فقط، مع سبب الجهة إذا اختيرت لمسؤولية الجزء غير المقبوض.
    await confirmConsignmentDelivery(
      {
        consignmentId: id,
        clientRequestId: `stmt:${input.partyId}:${statementNumber}:${id}`,
        statementWitness: {
          partyId: Number(input.partyId),
          statementNumber,
          collectedAmount: collectedByLine.get(id),
          shortfallReason: plans.get(id)!.responsibility === "DELIVERY_PARTY" ? plans.get(id)!.reason ?? undefined : undefined,
        },
      },
      { userId: actor.userId },
      tx,
      { shipmentMember: true },
    );
  }
  /**
   * **تحصيلٌ متمِّم على الطرود المختومة سلفاً** (Codex P1 #3 — ٢٢/٨): كشفٌ لاحقٌ يقول
   * «حُصِّل الباقي 8k» على طردٍ سبق ختمُه بكشفٍ سابق بـ12k. `confirmConsignmentDelivery`
   * ترتدّ `alreadyDelivered` بلا مساس ⇒ الفاتورة تبقى مدفوعةً جزئياً والعهدةُ لا ترتفع.
   * مبلغ السطر يورد أولا ما ثبت قبضه ولم يورد بعد؛ الزيادة وحدها تحصيل جديد
   * تسجله `recordSupplementaryStatementCollection` على الفاتورة والعهدة.
   */
  for (const id of alreadyDeliveredIds) {
    const plan = plans.get(id)!;
    const additional = round2(Decimal.max(0, plan.declared.minus(plan.proven)));
    const transfer = plan.responsibility === "DELIVERY_PARTY" ? plan.unprovenRemaining : money(0);
    if (additional.isZero() && transfer.isZero()) continue;
    const cn = byId.get(id)!;
    if (additional.gt(0)) await recordSupplementaryStatementCollection(
      {
        consignmentId: id,
        additionalCollectedAmount: additional.toFixed(2),
        statementNumber,
        clientRequestId: `stmt-supp:${input.partyId}:${statementNumber}:${id}`,
      },
      { userId: actor.userId },
      tx,
    );
    if (transfer.gt(0)) {
      await assignDeliveredStatementShortfallTx(tx, {
        id, partyId: Number(cn.partyId), branchId: Number(cn.branchId),
        invoiceId: cn.invoiceId == null ? null : Number(cn.invoiceId),
        fulfillmentRequestId: cn.fulfillmentRequestId == null ? null : Number(cn.fulfillmentRequestId),
      }, transfer, plan.reason!, `${input.partyId}:${statementNumber}:${input.clientRequestId ?? ""}`, actor);
      if (plan.declared.isZero() && plan.custodyRemaining.isZero()) {
        if (cn.status !== "DISPATCHED" && cn.status !== "PARTIAL") {
          throw new TRPCError({ code: "PRECONDITION_FAILED", message: appErrorMessage({
            what: `تعذر إغلاق عجز الإرسالية ${id}`,
            why: "حالة الإرسالية لا تسمح بإغلاق العجز",
            doThis: "راجع حالة الإرسالية وتسوياتها السابقة قبل تسجيل إغلاق جديد",
          }) });
        }
        await tx.update(deliveryConsignments).set({ status: "DELIVERED", moneyStatus: "SETTLED", settledAt: new Date() })
          .where(eq(deliveryConsignments.id, id));
        await appendDeliveryEvent(tx, {
          eventKey: `CN:${id}:MONEY:STMT_SHORT:${idempotencyHash({ partyId: input.partyId, statementNumber, requestId: input.clientRequestId ?? null }).slice(0, 24)}`,
          consignmentId: id, eventType: "MONEY_SETTLED", fromMoneyStatus: cn.moneyStatus,
          toMoneyStatus: "SETTLED", actorUserId: actor.userId,
          payload: { source: "COMPANY_STATEMENT", statementNumber, shortfallAssigned: toDbMoney(transfer) },
        });
        if (cn.invoiceId != null) {
          await syncInvoiceSadaqahInTx(tx, Number(cn.invoiceId), actor.userId);
        }
      }
    }
  }

  const statementFeeTag = `${input.partyId}:${statementNumber}`;
  for (const [shopCnId, targetShopFee] of Array.from(
    targetShopFeeByCnId.entries(),
  ).sort((a, b) => a[0] - b[0])) {
    if (targetShopFee.gt(0)) {
      await updateConsignmentFeeInTx(
        tx,
        {
          consignmentId: shopCnId,
          deliveryFee: targetShopFee.toFixed(2),
          feeCollection: "SHOP",
          reason: `اعتماد أجرة شركة التوصيل على المكتبة ضمن الكشف ${statementNumber}`,
          statementTag: statementFeeTag,
          clientRequestId: `stmt-shop-fee:${input.partyId}:${statementNumber}:${shopCnId}`,
        },
        { ...actor, canWaiveShipping: true },
      );
    }
  }
  for (const skippedId of Array.from(skipAutoPrepaidShopIds).sort(
    (a, b) => a - b,
  )) {
    const [curCn] = await tx
      .select()
      .from(deliveryConsignments)
      .where(eq(deliveryConsignments.id, skippedId))
      .limit(1);
    if (curCn && curCn.feeCollection === "SHOP" && curCn.feeSettledAt == null) {
      await updateConsignmentFeeInTx(
        tx,
        {
          consignmentId: skippedId,
          deliveryFee: "0.00",
          feeCollection: "COURIER",
          reason: `إعفاء الكشف من أجرة الشركة للطرد ضمن ${statementNumber}`,
          statementTag: statementFeeTag,
          clientRequestId: `stmt-no-shop-fee:${input.partyId}:${statementNumber}:${skippedId}`,
        },
        { ...actor, canWaiveShipping: true },
      );
    }
  }

  const recordDifferences = async (remittanceId: number | null) => {
    for (const id of ids) {
      const plan = plans.get(id)!;
      if (!plan.declared.lt(plan.due) && !proofOnly) continue;
      const eventSuffix = idempotencyHash({ partyId: input.partyId, statementNumber,
        requestId: input.clientRequestId ?? null, id }).slice(0, 32);
      await appendDeliveryEvent(tx, {
        eventKey: `CN:${id}:STATEMENT_DIFFERENCE:${eventSuffix}`, consignmentId: id,
        eventType: "STATEMENT_DIFFERENCE", actorUserId: actor.userId,
        payload: { source: "COMPANY_STATEMENT", statementNumber, remittanceId,
          statementDate: input.statementDate ?? null, attachmentUrl: input.attachmentUrl ?? null,
          notes: input.notes ?? null, cashSourceUsed: !proofOnly,
          requestedShiftType: input.shiftType ?? "RECEPTION", requestedTargetShiftId: input.targetShiftId ?? null,
          dueBefore: toDbMoney(plan.due),
          provenBefore: toDbMoney(plan.proven), remitted: toDbMoney(plan.declared),
          custodyRemaining: toDbMoney(plan.custodyRemaining),
          customerRemaining: toDbMoney(plan.responsibility === "CUSTOMER" ? plan.unprovenRemaining : 0),
          partyShortfall: toDbMoney(plan.responsibility === "DELIVERY_PARTY" ? plan.unprovenRemaining : 0),
          shortfallResponsibility: plan.responsibility, shortfallReason: plan.reason },
      });
    }
  };

  const collectPendingStatementFeesTx = async () => {
    const inspectedIds = new Set<number>();
    let pendingTotal = money(0);
    const pendingIds: number[] = [];
    const pendingItems: Array<{
      cn: typeof deliveryConsignments.$inferSelect;
      due: Decimal;
    }> = [];
    for (const id of ids) {
      const members = await loadShipmentMembersTx(tx, id, { currentRead: true });
      for (let member of members) {
        const mid = Number(member.id);
        if (inspectedIds.has(mid)) continue;
        inspectedIds.add(mid);
        if (
          Number(member.partyId) !== Number(input.partyId) ||
          Number(member.branchId) !== Number(input.branchId)
        ) {
          continue;
        }
        if (
          member.parcelStatus === "DELIVERED" &&
          member.feeSettledAt == null &&
          member.invoiceId != null &&
          !skipAutoPrepaidShopIds.has(mid) &&
          (member.feeCollection === "COURIER" ||
            round2(money(member.deliveryFee ?? "0")).lte(0))
        ) {
          await recognizeDeliveredShipmentFeeTx(
            tx,
            mid,
            actor,
            member.courierDeliveredAt ?? new Date(),
          );
          const [refreshed] = await tx
            .select()
            .from(deliveryConsignments)
            .where(eq(deliveryConsignments.id, mid))
            .for("update")
            .limit(1);
          if (refreshed) member = refreshed;
        }
        const isAftercareShop =
          member.sourceType === "AFTERCARE_EXECUTION" &&
          member.feeCollection === "SHOP";
        if (
          (!isWithholdableDeliveryFee(member, true) && !isAftercareShop) ||
          member.parcelStatus !== "DELIVERED"
        ) {
          continue;
        }
        const due = await verifiedLedgerFeeDue(tx, {
          id: mid,
          partyId: Number(member.partyId),
          branchId: Number(member.branchId),
        });
        if (due.gt(0)) {
          pendingTotal = round2(pendingTotal.plus(due));
          pendingIds.push(mid);
          pendingItems.push({ cn: member, due });
        }
      }
    }
    pendingIds.sort((a, b) => a - b);
    pendingItems.sort((a, b) => Number(a.cn.id) - Number(b.cn.id));
    return { pendingTotal, pendingIds, pendingItems };
  };

  if (effectiveProofOnly) {
    const proofHeaderId = extractInsertId(
      await tx.insert(deliveryCompanyStatements).values({
        partyId: input.partyId,
        branchId: input.branchId,
        statementNumber,
        statementDate: input.statementDate ? new Date(input.statementDate) : null,
        attachmentUrl: input.attachmentUrl ?? null,
        createdBy: actor.userId,
      }),
    );
    let {
      pendingTotal: earnedFeesTotal,
      pendingIds: initialPendingFeeConsignmentIds,
      pendingItems,
    } = await collectPendingStatementFeesTx();
    if (declaredProofDeduction.gt(earnedFeesTotal)) {
      const extraProofFee = round2(
        declaredProofDeduction.minus(earnedFeesTotal),
      );
      const anchorItem = pendingItems.find(
        (item) => item.cn.feeCollection === "SHOP",
      );
      let anchorCn = anchorItem?.cn;
      if (!anchorCn) {
        const [firstCn] = await tx
          .select()
          .from(deliveryConsignments)
          .where(eq(deliveryConsignments.id, ids[0]!))
          .for("update")
          .limit(1);
        if (!firstCn || firstCn.feeCollection === "COUNTER") {
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message: appErrorMessage({
              what: "تعذّر قيد الأجور الإضافية لكشف الإثبات",
              why: "جميع شحنات هذا الكشف مرتبطة بأمانة أجرة مقبوضة مسبقاً بالكاونتر ولا توجد شحنة قابلة لتحمّل الأجرة على المكتبة",
              doThis: "اختر الصرف النقدي المباشر من درج الوردية المفتوحة لتسوية الأجور الإضافية",
            }),
          });
        }
        if (firstCn.feeCollection !== "SHOP" || firstCn.feeSettledAt != null) {
          await tx
            .update(deliveryConsignments)
            .set({ feeCollection: "SHOP", feeSettledAt: null })
            .where(eq(deliveryConsignments.id, Number(firstCn.id)));
          anchorCn = { ...firstCn, feeCollection: "SHOP", feeSettledAt: null };
        } else {
          anchorCn = firstCn;
        }
      }
      const anchorId = Number(anchorCn.id);
      await appendDeliveryLedgerEntry(tx, {
        eventKey: `CN:${anchorId}:FEE_EARNED:STMT_PROOF_EXTRA:${proofHeaderId}`,
        partyId: input.partyId,
        consignmentId: anchorId,
        branchId: input.branchId,
        entryType: "FEE_EARNED",
        amount: toDbMoney(extraProofFee),
        actorUserId: actor.userId,
        notes: `أجور توصيل إضافية مستحقة للشركة بموجب كشف ${statementNumber}`,
      });
      await postEntry(tx, {
        entryType: "DELIVERY_FEE",
        postingIntent: deliveryFeeAccrualIntent(extraProofFee),
        dedupeKey: `DELIVERY_FEE_ACCRUAL:STMT_PROOF_EXTRA:${anchorId}:${proofHeaderId}`,
        branchId: input.branchId,
        invoiceId: anchorCn.invoiceId == null ? null : Number(anchorCn.invoiceId),
        deliveryPartyId: input.partyId,
        amount: extraProofFee,
        cost: extraProofFee,
        profit: extraProofFee.neg(),
        notes: `استحقاق أجور إضافية لكشف شركة التوصيل ${statementNumber}`,
      });
      const refreshed = await collectPendingStatementFeesTx();
      earnedFeesTotal = refreshed.pendingTotal;
      initialPendingFeeConsignmentIds = refreshed.pendingIds;
      pendingItems = refreshed.pendingItems;
    }
    let pendingFeeConsignmentIds = initialPendingFeeConsignmentIds;
    let unpaidFeesRemaining = earnedFeesTotal;
    let feeTopupReceiptId: number | null = null;
    let feeTopupPaid = money(0);
    if (
      input.payRemainingFeesFromShift === true &&
      input.settleFeesSeparately !== true &&
      proofTopupShiftId != null &&
      pendingItems.length > 0
    ) {
      const feePolicy = await createFeeWithholdingPolicy(
        tx,
        input.partyId,
        party.useCommissionForSettlement === true,
        true,
        { branchId: Number(input.branchId) },
      );
      const { quoteFee } = feePolicy;
      const topupQuotes: Array<{
        cn: typeof deliveryConsignments.$inferSelect;
        due: Decimal;
        cash: Decimal;
      }> = [];
      for (const item of pendingItems) {
        const inv =
          item.cn.invoiceId == null
            ? undefined
            : (
                await tx
                  .select({
                    total: invoices.total,
                    returnedTotal: invoices.returnedTotal,
                  })
                  .from(invoices)
                  .where(eq(invoices.id, Number(item.cn.invoiceId)))
                  .for("share")
                  .limit(1)
              )[0];
        const ordTotal = inv
          ? Decimal.max(0, money(inv.total).minus(money(inv.returnedTotal ?? "0")))
          : money(0);
        const cash = quoteWithholdableDeliveryFee(
          item.cn,
          item.due,
          ordTotal,
          (f, o) =>
            quoteFee(f, o, {
              branchId: Number(item.cn.branchId),
              deliveryDate: item.cn.courierDeliveredAt ?? item.cn.dispatchedAt,
            }),
        );
        topupQuotes.push({ cn: item.cn, due: item.due, cash });
      }
      const topupCashTotal = round2(
        topupQuotes.reduce((s, q) => s.plus(q.cash), money(0)),
      );
      if (topupCashTotal.gt(0)) {
        await assertCashOutAvailable(tx, {
          branchId: input.branchId,
          cashBucket: "DRAWER",
          shiftId: proofTopupShiftId,
          amount: topupCashTotal,
          operation: "صرف أجور شحنات كشف شركة توصيل من درج الوردية",
        });
        const rTopup = await tx.insert(receipts).values({
          branchId: input.branchId,
          shiftId: proofTopupShiftId,
          direction: "OUT",
          amount: toDbMoney(topupCashTotal),
          paymentMethod: "CASH",
          cashBucket: "DRAWER",
          status: "COMPLETED",
          partyType: "OTHER",
          referenceNumber: `DLV-FEES-${input.partyId}`,
          description: `صرف أجور توصيل كشف شركة ${statementNumber}`,
          createdBy: actor.userId,
        });
        feeTopupReceiptId = extractInsertId(rTopup);
        for (const q of topupQuotes) {
          const commOverride =
            party.useCommissionForSettlement === true &&
            q.cn.feeCollection !== "COUNTER" &&
            q.cash.lt(q.due)
              ? q.cash
              : null;
          await postFeePayment(
            tx,
            q.cn,
            q.due,
            true,
            feeTopupReceiptId,
            `STMT_PROOF_TOPUP:${statementNumber}:${feeTopupReceiptId}`,
            actor,
            commOverride,
          );
        }
        unpaidFeesRemaining = money(0);
        pendingFeeConsignmentIds = [];
        feeTopupPaid = topupCashTotal;
      }
    }
    // لا مرحلةَ ②: لا سند توريد COD — الكشفُ أدّى وظيفتَه المستندية وأثبت استحقاق الأجور (FEE_EARNED) وصرفها من الوردية عند الطلب.
    await recordDifferences(null);
    await recordIdempotencyKey(tx, "delivery.companyStatementProof", proofKey, ids[0], proofHash);
    await recordStatementRequestTx(tx, input.clientRequestId, ids[0], proofHash);
    return {
      remittanceId: null,
      remittanceNumber: null,
      statementNumber,
      deliveriesConfirmed: needConfirm.length,
      collectedTotal: "0.00",
      feesTotal: "0.00",
      deductionsTotal: "0.00",
      netRemitted: "0.00",
      cashRemitted: "0.00",
      cardRemitted: "0.00",
      paymentMethod: "CASH",
      earnedFeesTotal: toDbMoney(earnedFeesTotal),
      pendingFeeConsignmentIds,
      unpaidFeesRemaining: toDbMoney(unpaidFeesRemaining),
      feeTopupReceiptId,
      feeTopupPaid: toDbMoney(feeTopupPaid),
      statementId: proofHeaderId,
      proofOnly: true,
    };
  }

  // ── المرحلة ②: التوريد بالآلة القائمة كاملةً بحرّاسها — **بأسطر المال وحدها** ──
  // سطرُ الإثبات لا يُمرَّر: طردُه الصفريّ أُغلق `status=DELIVERED` في المرحلة ① فيرفضه حارس
  // «غير قابلة للتسوية»، وغيرُ المحصَّل ليس توريداً أصلاً (متبقّيه ذمّةُ عميلٍ تُقبض كاونترياً).
  if (!effectiveRemittanceInput || !cashSourceLock) {
    throw new TRPCError({
      code: "INTERNAL_SERVER_ERROR",
      message: "تعذّر تهيئة قفل درج كشف شركة التوصيل",
    });
  }

  let res: Awaited<ReturnType<typeof recordDeliveryRemittanceInTx>>;
  try {
    res = await recordDeliveryRemittanceInTx(tx, effectiveRemittanceInput, actor, cashSourceLock,
      { allowPartialCompanyStatement: true });
  } catch (e) {
    // سباقٌ على نفس الكشف من جلستين: القيد الفريد يفصل — نُترجمه لرسالةٍ مفهومة.
    if (isDupEntry(e)) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: `كشف الشركة «${statementNumber}» سُجِّل للتوّ من جلسةٍ أخرى`,
          why: "تم إدخال نفس رقم الكشف بالتزامن من نافذة أو جلسة ثانية",
          doThis: "حدّث سجل التوريدات وراجع الكشف المسجّل قبل إعادة الإدخال",
        }),
      });
    }
    throw e;
  }
  if (statementBatch) await tx.insert(deliveryCompanyStatementBatches).values({
    statementId: statementBatch.statementId, remittanceId: res.remittanceId,
  });
  await recordDifferences(res.remittanceId);
  await recordStatementRequestTx(tx, input.clientRequestId, res.remittanceId, proofHash);
  const { pendingTotal: earnedFeesTotal, pendingIds: pendingFeeConsignmentIds } =
    await collectPendingStatementFeesTx();

  return {
    remittanceId: res.remittanceId,
    remittanceNumber: res.remittanceNumber,
    statementNumber,
    deliveriesConfirmed: needConfirm.length,
    collectedTotal: res.collectedTotal,
    feesTotal: res.feesTotal,
    deductionsTotal: res.deductionsTotal ?? "0.00",
    netRemitted: res.netRemitted,
    cashRemitted: res.cashRemitted,
    cardRemitted: res.cardRemitted,
    paymentMethod: res.paymentMethod,
    earnedFeesTotal: toDbMoney(earnedFeesTotal),
    pendingFeeConsignmentIds,
    unpaidFeesRemaining: toDbMoney(earnedFeesTotal),
    feeTopupReceiptId: res.feeTopupReceiptId ?? null,
    feeTopupPaid: res.feeTopupPaid ?? "0.00",
    statementId: statementBatch?.statementId ?? null,
    idempotentReplay: (res as { idempotentReplay?: boolean }).idempotentReplay,
  };
  });
}

export async function reverseCompanyStatementProof(
  input: {
    statementId: number;
    reason: string;
    clientRequestId?: string | null;
  },
  actor: DeliveryTxActor,
) {
  const reason = input.reason.trim();
  if (reason.length < 3 || reason.length > 500) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "سبب عكس كشف الإثبات غير صالح",
        why: "يجب أن يتراوح طول سبب العكس بين 3 و500 حرف للتوثيق المحاسبي",
        doThis: "أدخل سبباً واضحاً من 3 أحرف على الأقل ثم أعد المحاولة",
      }),
    });
  }
  const statementId = Number(input.statementId);
  const requestKey = input.clientRequestId?.trim() || `rev-proof:${statementId}`;
  const hash = idempotencyHash({ statementId, reason, op: "reverseStmtProof" });
  return withTx(async (tx) => {
    const replay = await checkIdempotency(
      tx,
      "delivery.companyStatementProof.reverse",
      requestKey,
      hash,
      { forUpdate: true },
    );
    if (replay != null) {
      return { statementId, reversed: true as const, idempotentReplay: true as const };
    }
    const [preview] = await tx
      .select()
      .from(deliveryCompanyStatements)
      .where(eq(deliveryCompanyStatements.id, statementId))
      .limit(1);
    if (!preview) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "سجل كشف الشركة غير موجود",
          why: `لم يُعثر على كشف شركة التوصيل بالمعرّف (#${statementId})`,
          doThis: "حدّث صفحة التوريدات وتأكد من اختيار الكشف الصحيح",
        }),
      });
    }
    if (
      actor.role !== "admin" &&
      actor.isOwner !== true &&
      Number(preview.branchId) !== Number(actor.branchId ?? 0)
    ) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: appErrorMessage({
          what: "لا تملك صلاحية عكس هذا الكشف",
          why: "كشف الشركة يتبع فرعاً آخر غير الفرع المسند لحسابك",
          doThis: "انتقل إلى الفرع المختص أو اطلب العكس من مدير يملك صلاحية الفروع",
        }),
      });
    }
    if (preview.statementNumber.includes("#VOID-")) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "كشف الشركة معكوس سلفاً",
          why: `تم إلغاء وعكس الكشف (${preview.statementNumber}) في عملية سابقة`,
          doThis: "حدّث القائمة لعرض الحالة الحالية للكشف",
        }),
      });
    }
    const escLikeStmt = (v: string) => v.replace(/[\\%_]/g, "\\$&");
    const safePreviewStmtNo = escLikeStmt(preview.statementNumber);
    const topupEntries = await tx
      .select()
      .from(accountingEntries)
      .where(
        and(
          eq(accountingEntries.branchId, Number(preview.branchId)),
          eq(accountingEntries.deliveryPartyId, Number(preview.partyId)),
          sql`${accountingEntries.dedupeKey} LIKE ${`%:STMT_PROOF_TOPUP:${safePreviewStmtNo}:%`} ESCAPE '\\\\'`,
        ),
      )
      .orderBy(asc(accountingEntries.id));
    const topupReceiptIds = Array.from(
      new Set(
        topupEntries
          .map((e) => (e.receiptId != null ? Number(e.receiptId) : 0))
          .filter((id) => id > 0),
      ),
    );
    const topupReceipts = topupReceiptIds.length
      ? await tx
          .select()
          .from(receipts)
          .where(inArray(receipts.id, topupReceiptIds))
      : [];
    const shiftIds = Array.from(
      new Set(
        topupReceipts
          .map((r) => (r.shiftId != null ? Number(r.shiftId) : 0))
          .filter((id) => id > 0),
      ),
    ).sort((a, b) => a - b);
    for (const sid of shiftIds) {
      const [sh] = await tx
        .select({ id: shifts.id, status: shifts.status })
        .from(shifts)
        .where(eq(shifts.id, sid))
        .for("update")
        .limit(1);
      if (!sh || sh.status !== "OPEN") {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: appErrorMessage({
            what: "تعذّر عكس صرف أجور كشف الإثبات",
            why: `الوردية (#${sid}) التي صُرف منها المبلغ أُغلقت بالفعل`,
            doThis: "سوِّ الفرق عبر الخزينة أو سند قبض/تصحيح مستقل بعد مراجعة المحاسب",
          }),
        });
      }
      await lockCashSourceForUpdate(tx, {
        branchId: Number(preview.branchId),
        cashBucket: "DRAWER",
        shiftId: sid,
      });
    }
    await tx
      .select({ id: deliveryParties.id })
      .from(deliveryParties)
      .where(eq(deliveryParties.id, Number(preview.partyId)))
      .for("update")
      .limit(1);
    const [stmt] = await tx
      .select()
      .from(deliveryCompanyStatements)
      .where(eq(deliveryCompanyStatements.id, statementId))
      .for("update")
      .limit(1);
    if (!stmt || stmt.statementNumber.includes("#VOID-")) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "كشف الشركة معكوس سلفاً",
          why: "تم عكس هذا الكشف بالفعل من قبل مستخدم آخر",
          doThis: "حدّث القائمة لمراجعة حالة الكشف الحالية",
        }),
      });
    }
    const batches = await tx
      .select({ id: deliveryCompanyStatementBatches.id })
      .from(deliveryCompanyStatementBatches)
      .where(eq(deliveryCompanyStatementBatches.statementId, statementId));
    if (batches.length > 0) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "لا يُعكس هذا الكشف ككشف إثبات صفري",
          why: "الكشف مرتبط بسند توريد مالي في سجل التوريدات",
          doThis: "اعكس سند التوريد المرتبط به مباشرة من سجل توريدات الجهة",
        }),
      });
    }
    for (const r of topupReceipts) {
      if (r.status !== "COMPLETED") continue;
      const amt = round2(money(r.amount));
      if (amt.lte(0)) continue;
      await tx.insert(receipts).values({
        branchId: Number(stmt.branchId),
        shiftId: r.shiftId,
        direction: "IN",
        amount: toDbMoney(amt),
        paymentMethod: "CASH",
        cashBucket: "DRAWER",
        status: "COMPLETED",
        approvalStatus: "APPROVED",
        approvedBy: actor.userId,
        approvedAt: new Date(),
        referenceNumber: `REV-PROOF-${stmt.id}`,
        internalNote: `STMT_PROOF_REVERSAL:${stmt.id}:${r.id}`,
        partyType: "OTHER",
        description: `عكس صرف أجور كشف إثبات ${stmt.statementNumber} — ${reason}`.slice(0, 500),
        createdBy: actor.userId,
      });
      await tx
        .update(receipts)
        .set({ status: "REVERSED" })
        .where(eq(receipts.id, Number(r.id)));
    }
    for (const entry of topupEntries) {
      const entryAmt = round2(money(entry.amount));
      if (entryAmt.isZero()) continue;
      const revAmt = entryAmt.neg();
      const absAmt = revAmt.abs();
      if (entry.entryType === "DELIVERY_FEE_HELD") {
        const revHeldSrc = revAmt.isNegative()
          ? {
              roleDebits: { COURIER_PAYABLE: absAmt },
              roleCredits: { CASH: absAmt },
            }
          : {
              roleDebits: { CASH: absAmt },
              roleCredits: { COURIER_PAYABLE: absAmt },
            };
        await postEntry(tx, {
          entryType: "DELIVERY_FEE_HELD",
          dedupeKey: `REV:PROOF_FEE:${entry.id}:${statementId}`,
          branchId: Number(stmt.branchId),
          invoiceId: entry.invoiceId,
          deliveryPartyId: Number(stmt.partyId),
          amount: revAmt,
          paymentMethod: "CASH",
          notes: `عكس صرف أجرة محتجزة كشف إثبات ${stmt.statementNumber} — ${reason}`,
          postingIntent: deliveryFeeHeldPayoutIntent(revAmt, "DRAWER", "CASH"),
          postingSourceComponents: revHeldSrc,
        });
      } else {
        const entryMargin = round2(money(entry.revenue ?? "0")).abs();
        if (entryMargin.gt(0) && entryMargin.lte(absAmt)) {
          const cashPortion = round2(absAmt.minus(entryMargin));
          const revCommSrc = revAmt.isNegative()
            ? {
                roleDebits: {
                  ...(cashPortion.gt(0) ? { CASH: cashPortion } : {}),
                  DELIVERY_REVENUE: entryMargin,
                },
                roleCredits: { COURIER_PAYABLE: absAmt },
              }
            : {
                roleDebits: { COURIER_PAYABLE: absAmt },
                roleCredits: {
                  ...(cashPortion.gt(0) ? { CASH: cashPortion } : {}),
                  DELIVERY_REVENUE: entryMargin,
                },
              };
          const revCommLines = revAmt.isNegative()
            ? [
                ...(cashPortion.gt(0) ? [debitLine("CASH", cashPortion)] : []),
                debitLine("DELIVERY_REVENUE", entryMargin),
                creditLine("COURIER_PAYABLE", absAmt),
              ]
            : [
                debitLine("COURIER_PAYABLE", absAmt),
                ...(cashPortion.gt(0) ? [creditLine("CASH", cashPortion)] : []),
                creditLine("DELIVERY_REVENUE", entryMargin),
              ];
          const signedMargin = revAmt.isNegative() ? entryMargin.neg() : entryMargin;
          await postEntry(tx, {
            entryType: "DELIVERY_FEE",
            dedupeKey: `REV:PROOF_FEE:${entry.id}:${statementId}`,
            branchId: Number(stmt.branchId),
            invoiceId: entry.invoiceId,
            deliveryPartyId: Number(stmt.partyId),
            amount: revAmt,
            revenue: signedMargin,
            profit: signedMargin,
            paymentMethod: "CASH",
            notes: `عكس صرف عمولة توصيل كشف إثبات ${stmt.statementNumber} — ${reason}`,
            postingIntent: createPostingIntent(
              "DELIVERY_COMMISSION_SETTLEMENT",
              "DELIVERY_FEE",
              revCommLines,
              revCommSrc,
            ),
            postingSourceComponents: revCommSrc,
          });
        } else {
          const revFeeSrc = revAmt.isNegative()
            ? {
                roleDebits: { CASH: absAmt },
                roleCredits: { COURIER_PAYABLE: absAmt },
              }
            : {
                roleDebits: { COURIER_PAYABLE: absAmt },
                roleCredits: { CASH: absAmt },
              };
          await postEntry(tx, {
            entryType: "DELIVERY_FEE",
            dedupeKey: `REV:PROOF_FEE:${entry.id}:${statementId}`,
            branchId: Number(stmt.branchId),
            invoiceId: entry.invoiceId,
            deliveryPartyId: Number(stmt.partyId),
            amount: revAmt,
            paymentMethod: "CASH",
            notes: `عكس صرف أجرة كشف إثبات ${stmt.statementNumber} — ${reason}`,
            postingIntent: deliveryFeeSettlementIntent(revAmt, "DRAWER", "CASH"),
            postingSourceComponents: revFeeSrc,
          });
        }
      }
    }
    const safeStmtNo = escLikeStmt(stmt.statementNumber);
    const proofPaidRows = await tx
      .select()
      .from(deliveryLedgerEntries)
      .where(
        and(
          eq(deliveryLedgerEntries.partyId, Number(stmt.partyId)),
          eq(deliveryLedgerEntries.branchId, Number(stmt.branchId)),
          or(
            sql`${deliveryLedgerEntries.eventKey} LIKE ${`CN:%:FEE_PAID:STMT_PROOF_TOPUP:${safeStmtNo}:%`} ESCAPE '\\\\'`,
            sql`${deliveryLedgerEntries.eventKey} LIKE ${`CN:%:FEE_EARNED:STMT_PROOF_EXTRA:${statementId}`}`,
          ),
        ),
      )
      .orderBy(asc(deliveryLedgerEntries.id))
      .for("update");
    const touchedCnIds = new Set<number>();
    for (const lr of proofPaidRows) {
      const amt = round2(money(lr.amount));
      if (amt.lte(0) || lr.consignmentId == null) continue;
      const cid = Number(lr.consignmentId);
      touchedCnIds.add(cid);
      if (lr.entryType === "FEE_PAID") {
        await appendDeliveryLedgerEntry(tx, {
          eventKey: `CN:${cid}:FEE_EARNED:PROOF_REV:${statementId}:${lr.id}`,
          partyId: Number(stmt.partyId),
          consignmentId: cid,
          branchId: Number(stmt.branchId),
          entryType: "FEE_EARNED",
          amount: toDbMoney(amt),
          actorUserId: actor.userId,
          notes: `استعادة استحقاق الأجرة بعد عكس كشف إثبات ${stmt.statementNumber}`,
        });
      } else if (lr.entryType === "FEE_EARNED") {
        await appendDeliveryLedgerEntry(tx, {
          eventKey: `CN:${cid}:FEE_REFUNDED:PROOF_REV:${statementId}:${lr.id}`,
          partyId: Number(stmt.partyId),
          consignmentId: cid,
          branchId: Number(stmt.branchId),
          entryType: "FEE_REFUNDED",
          amount: toDbMoney(amt),
          actorUserId: actor.userId,
          notes: `إلغاء الأجور الإضافية بعد عكس كشف إثبات ${stmt.statementNumber}`,
        });
      }
    }
    const extraAccrualEntries = await tx
      .select()
      .from(accountingEntries)
      .where(
        and(
          eq(accountingEntries.branchId, Number(stmt.branchId)),
          sql`${accountingEntries.dedupeKey} LIKE ${`DELIVERY_FEE_ACCRUAL:STMT_PROOF_EXTRA:%:${statementId}`}`,
        ),
      );
    for (const ae of extraAccrualEntries) {
      const amt = round2(money(ae.amount));
      if (amt.isZero()) continue;
      const revAmt = amt.neg();
      await postEntry(tx, {
        entryType: "DELIVERY_FEE",
        dedupeKey: `REV:STMT_PROOF_EXTRA:${ae.id}:${statementId}`,
        branchId: Number(stmt.branchId),
        invoiceId: ae.invoiceId,
        deliveryPartyId: Number(stmt.partyId),
        amount: revAmt,
        cost: revAmt,
        profit: revAmt.neg(),
        notes: `عكس الأجور الإضافية لكشف إثبات ${stmt.statementNumber} — ${reason}`,
        postingIntent: deliveryFeeAccrualIntent(revAmt),
      });
    }
    for (const cid of Array.from(touchedCnIds).sort((a, b) => a - b)) {
      const due = await verifiedLedgerFeeDue(tx, {
        id: cid,
        partyId: Number(stmt.partyId),
        branchId: Number(stmt.branchId),
      });
      if (due.gt(0)) {
        await tx
          .update(deliveryConsignments)
          .set({ feeSettledAt: null })
          .where(eq(deliveryConsignments.id, cid));
      }
    }
    await reverseStatementShopFeesTx(tx, {
      partyId: Number(stmt.partyId),
      branchId: Number(stmt.branchId),
      statementTag: `${stmt.partyId}:${stmt.statementNumber}`,
      operationSuffix: `proof-${statementId}`,
      reason,
      actorUserId: actor.userId,
    });
    const voidSuffix = `#VOID-P${statementId}`;
    const voidedNumber = `${stmt.statementNumber.slice(0, Math.max(1, 64 - voidSuffix.length))}${voidSuffix}`;
    await tx
      .update(deliveryCompanyStatements)
      .set({ statementNumber: voidedNumber })
      .where(eq(deliveryCompanyStatements.id, statementId));
    await tx
      .delete(idempotencyKeys)
      .where(
        and(
          eq(idempotencyKeys.operation, "delivery.companyStatementProof"),
          eq(idempotencyKeys.clientRequestId, `stmt-proof:${stmt.partyId}:${stmt.statementNumber}`),
        ),
      );
    await recordIdempotencyKey(
      tx,
      "delivery.companyStatementProof.reverse",
      requestKey,
      statementId,
      hash,
    );
    return { statementId, reversed: true as const, idempotentReplay: false as const };
  });
}

export interface DeliveryProofInput {
  branchId: number;
  partyId: number;
  statementNumber: string;
  statementDate?: string | null;
  attachmentUrl?: string | null;
  notes?: string | null;
  lines: CompanyStatementLineInput[];
  clientRequestId: string;
}

export interface DeliveryProofResult {
  /** أسطرٌ أثبتنا تسليمها الآن (لم تكن مختومة). */
  deliveriesConfirmed: number;
  /** أسطرٌ كانت مختومةً سلفاً (بوّابة مندوب أو كشفٌ/إثباتٌ سابق) — مرّت بلا مساس. */
  alreadyDelivered: number;
  statementNumber: string;
}

/**
 * **إثباتُ تسليمٍ مستنديّ مستقلّ — بلا نقدٍ الآن** (٢١/٨): المرحلة ① وحدها لكل سطر.
 *
 * لماذا وُجد: الفعلُ الواقعيّ ينفصل زمنياً — الشركة تُبلغ «سُلِّم» اليومَ وتورّد نقدَها بعد
 * أيام، والانتظارُ كان يترك الطرود جامدةً «مُسنَد — لم يخرج» أسابيع (٧٩/٨٤ طرداً في الفحص
 * الجنائيّ). المالُ المُعلَن هنا يرفع **عهدة الجهة** كما هو مصمَّم (النقد بيدها لا بالدرج)،
 * ويُورَّد لاحقاً بالتوريد العاديّ أو بإدخال الكشف كاملاً.
 *
 * ⚠️ **عمداً لا فحصَ تفرّدٍ لرقم الكشف هنا**: التفرّد قيدُ **سندات التوريد** — والكشفُ نفسه
 * قد يُدخَل لاحقاً كاملاً بنفس الرقم لتوريد نقده، فحجزُ الرقم الآن كان سيسدّ ذلك الباب.
 * والحمايةُ من التكرار قائمة بطبقتَيها: مفتاح idempotency المشتقّ (الكشف × الإرسالية) —
 * نفسُ مفتاح المرحلة ① في `recordCompanyStatement` فيصير الإثباتُ ثمّ الكشفُ الكامل
 * **عمليةً واحدةً متّصلة** — وختمُ `parcelStatus` نفسُه (المختوم يمرّ بلا مساس).
 *
 * `statementDate`/`attachmentUrl`/`notes` تُقبل للتوثيق في سجلّ تدقيق الراوتر؛ لا صفَّ
 * مستندياً هنا يُخزّنها (تُخزَّن على سند التوريد حين يُدخَل الكشف بنقده).
 */
export interface ManualDeliveryProofInput {
  consignmentId: number;
  /** ما ثبت تحصيله فعلاً عند التسليم (قد يكون صفراً — طردٌ وصل بلا قبض). */
  collectedAmount: string;
  /** الدليل المكتوب (رسالة الزبون/شاهد/مرجع صورة) — نصّ المالك: «يحتاج دليلاً». */
  evidence: string;
  clientRequestId: string;
  /**
   * Slice DFP1 (٣٠/٨/٢٦): سببُ العجز إن كان `collectedAmount < invoiceRemaining`.
   * قيمةٌ من enum `shared/shortfallReason.ts`. لزوماً حين يقع عجز؛ يُرفض بدونه من الخدمة.
   * يمرّ بلا تحقّق حين لا يوجد عجز (المسار العاديّ للتحصيل الكامل بلا حاجة لسبب).
   */
  shortfallReason?: string;
  handshakeOtp?: string;
}

/**
 * **الإثبات اليدويّ الاستثنائيّ** (٢١/٨) — نصّ المالك: «يحتاج دليلاً وموافقة مدير».
 *
 * لطردٍ ثبت تسليمُه بغير الكشف وبغير البوّابة (اتصال زبون، صورة، شاهد): يمرّ على **نفس
 * المسار الماليّ** حرفياً (`confirmConsignmentDelivery`) بشاهدٍ نوعُه `MANUAL_PROOF` —
 * فالفارق كلُّه في مصدر السلطة المدوَّن في حدث التسليم، لا في دينارٍ واحد.
 * بوّابةُ موافقة المدير تُفرَض في الراوتر (شأنُ طبقة التفويض لا الخدمة).
 */
/**
 * **تأكيد التسليم بيد الكاشير — «تم التسليم»** (٢٣/٨): البديل الأدنى سلطةً لـ`recordManualDeliveryProof`.
 *
 * السيناريو اليوميّ الشائع: يتّصل المندوب/الشركة ويقول «سلّمتُ CN-…، قبضتُ X» — الكاشير
 * يحتاج زرّاً واحداً يُثبِتُها بلا انتظار وصول الكشف الورقيّ ولا انتظار المدير. نفس المسار
 * الماليّ (`confirmConsignmentDelivery`) بمصدر سلطة `STAFF_CONFIRMED` مدوَّن — والفارقُ عن
 * الإثبات المديريّ في مستوى التوثيق: هنا ملاحظةٌ قصيرة (اسم متّصل/رقم رسالة/إشارة موجزة)،
 * هناك دليلٌ مكتوبٌ أطول (رابط صورة/شاهد).
 *
 * ⚠️ الحد الأدنى ٣ حروف (ملاحظة موجزة تسمّي المصدر) — أقصر من `MANUAL_PROOF` (٤ حروف بدليل).
 * الاسم يظهر في `deliveryEvents.actorUserId` وسجلّ التدقيق، فلا مجهوليّة رغم البساطة.
 */
export async function recordStaffDeliveryConfirmation(
  input: ManualDeliveryProofInput,
  actor: DeliveryTxActor,
  options: { requireFullCollection?: boolean } = {},
): Promise<ConfirmConsignmentResult> {
  const evidence = input.evidence.trim();
  if (evidence.length < 3) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "أدخل ملاحظةً موجزة عن مصدر التأكيد (اتصال المندوب/رسالة واتساب/اسم مستلم)",
    });
  }
  const db = getDb();
  if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "قاعدة البيانات غير متاحة" });
  const cn = (
    await db
      .select({ id: deliveryConsignments.id, partyId: deliveryConsignments.partyId, branchId: deliveryConsignments.branchId })
      .from(deliveryConsignments)
      .where(eq(deliveryConsignments.id, Number(input.consignmentId)))
      .limit(1)
  )[0];
  if (!cn) throw new TRPCError({ code: "NOT_FOUND", message: "الإرسالية غير موجودة" });
  // عزل الفرع (نفس نمط `recordManualDeliveryProof`).
  const actorBranchId = actor.branchId != null ? Number(actor.branchId) : null;
  const isAdmin = actor.role === "admin";
  if (!isAdmin && actorBranchId != null && Number(cn.branchId) !== actorBranchId) {
    throw new TRPCError({ code: "FORBIDDEN", message: "الإرسالية تخصّ فرعاً آخر" });
  }
  const statementNumber = `STAFF:${evidence}`.slice(0, STATEMENT_NUMBER_MAX);
  return confirmConsignmentDelivery(
    {
      consignmentId: Number(cn.id),
      clientRequestId: input.clientRequestId,
      statementWitness: {
        partyId: Number(cn.partyId),
        statementNumber,
        collectedAmount: round2(money(input.collectedAmount)).toFixed(2),
        kind: "STAFF_CONFIRMED",
        shortfallReason: input.shortfallReason,
        handshakeOtp: input.handshakeOtp,
      },
    },
    { userId: actor.userId },
    undefined,
    { requireFullCollection: options.requireFullCollection },
  );
}

export async function recordManualDeliveryProof(
  input: ManualDeliveryProofInput,
  actor: DeliveryTxActor,
): Promise<ConfirmConsignmentResult> {
  const evidence = input.evidence.trim();
  if (evidence.length < 2) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "الإثبات اليدوي يحتاج دليلاً مكتوباً — اذكر مصدر التأكيد (اتصال الزبون/صورة/شاهد)",
    });
  }
  const db = getDb();
  if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "قاعدة البيانات غير متاحة" });
  // جهةُ الشاهد هي جهةُ الإرسالية نفسها — تُقرأ لا تُستلَم من المستدعي (لا انتحال جهة).
  const cn = (
    await db
      .select({ id: deliveryConsignments.id, partyId: deliveryConsignments.partyId, branchId: deliveryConsignments.branchId })
      .from(deliveryConsignments)
      .where(eq(deliveryConsignments.id, Number(input.consignmentId)))
      .limit(1)
  )[0];
  if (!cn) throw new TRPCError({ code: "NOT_FOUND", message: "الإرسالية غير موجودة" });
  /**
   * **عزل الفرع** (Codex P1 #1 — ٢٢/٨): `storeManagerProcedure` يفرض وجود فرعٍ للمستخدم
   * لكن **لا يقارنه** بفرع الإرسالية — مديرُ فرعٍ يستطيع تمريرَ رقمِ إرساليةٍ لفرعٍ آخر
   * فيمرّ الطلبُ على `confirmConsignmentDelivery` ويُعدّل فاتورةً وذمّةَ عميلٍ وعهدةَ جهةٍ
   * ليست فرعَه. الأدمن وحدَه يعبر (`role='admin'` — نمط `deliveryRouter.effectiveBranch`).
   */
  const actorBranchId = actor.branchId != null ? Number(actor.branchId) : null;
  const isAdmin = actor.role === "admin";
  if (!isAdmin && actorBranchId != null && Number(cn.branchId) !== actorBranchId) {
    throw new TRPCError({ code: "FORBIDDEN", message: "الإرسالية تخصّ فرعاً آخر" });
  }
  // الدليل يُدوَّن مكانَ رقم الكشف بصيغةٍ مميّزة، مقتطعاً لسقف عمود رقم الكشف — يبقى صالحاً
  // للتخزين لو ربطته شاشةٌ لاحقة بسند توريد.
  const statementNumber = `MANUAL:${evidence}`.slice(0, STATEMENT_NUMBER_MAX);
  return confirmConsignmentDelivery(
    {
      consignmentId: Number(cn.id),
      clientRequestId: input.clientRequestId,
      statementWitness: {
        partyId: Number(cn.partyId),
        statementNumber,
        collectedAmount: round2(money(input.collectedAmount)).toFixed(2),
        kind: "MANUAL_PROOF",
        shortfallReason: input.shortfallReason,
      },
    },
    { userId: actor.userId },
  );
}
