// توريد إجمالي COD وتسوية حسم أجرة المتجر من الالتزام الأصلي في المعاملة نفسها.
// صافي النقد = الإجمالي − الأجور المحسومة − الاستقطاع الإضافي − العجز المصنف.
import { TRPCError } from "@trpc/server";
import { syncInvoiceSadaqahInTx } from "../zakatSadaqah/invoiceHook";
import { consignmentCustomerCreditDedupeFilter } from "./consignmentCreditKeys";
import { getInvoiceBadDebtWriteOffTotalTx } from "../commissions/badDebtWriteOff";
import Decimal from "decimal.js";
import {
  attachUnattachedInvoiceChargesTx,
  loadAssignedChargeClaimsTx,
  loadConsignmentExtraChargesSummaryMap,
  recordAssignedChargeRemittanceTx,
  settleLegacyRemittedChargesTx,
} from "../fulfillment/chargeDelivery";
import { and, asc, desc, eq, inArray, isNull, ne, or, sql } from "drizzle-orm";
import { appErrorMessage } from "@shared/errors";
import {
  isShortfallReason,
  SHORTFALL_REASONS,
  SHORTFALL_REASON_LABEL_AR,
  type ShortfallReason,
} from "@shared/shortfallReason";
import {
  accountingEntries,
  customers,
  deliveryCompanyStatementBatches,
  deliveryCompanyStatements,
  deliveryConsignments,
  deliveryEvents,
  deliveryLedgerEntries,
  deliveryParties,
  deliveryRemittanceLines,
  deliveryRemittances,
  deliveryShipmentMembers,
  invoices,
  receipts,
  shifts,
} from "../../../drizzle/schema";
import { fulfillmentChargePayments } from "../../../drizzle/fulfillmentSchema";
import type { Tx } from "../../db";
import { extractInsertId } from "../../lib/insertId";
import { logAuditTx } from "../auditService";
import { assertPeriodOpen } from "../periodLockService";
import {
  createPostingIntent,
  creditLine,
  debitLine,
  signedPostingLines,
} from "../accounting/postingEngine";
import {
  appendDeliveryEvent,
  appendDeliveryLedgerEntry,
  assertConsignmentStatusTransition,
  type ConsignmentStatus,
} from "./lifecycle";
import {
  checkIdempotency,
  idempotencyHash,
  recordIdempotencyKey,
} from "../idempotency";
import {
  adjustCustomerBalance,
  adjustDeliveryBalance,
  computeInvoiceStatus,
  postEntry,
} from "../ledgerService";
import { money, round2, toDbMoney } from "../money";
import { shiftIdForCashTx } from "../shiftService";
import {
  assertCashOutAvailable,
  assertNonPhysicalOutReceipt,
  assertTreasuryOutException,
  lockCashSourceForUpdate,
} from "../cash/cashAvailability";
import {
  assertOperationAuthorityTx,
  type StoredOperationSnapshot,
} from "../authorization/operationAuthority";
import { consignmentBackedBalance } from "./guards";
import { effectiveDeliveryLedgerEntrySql } from "./legacyLedger";
import { withTx } from "../tx";
import {
  createFeeWithholdingPolicy,
  verifiedLedgerFeeDue,
  postFeePayment,
  reverseStatementShopFeesTx,
} from "./fees";
import {
  canWithholdFeeWithinCapacity,
} from "./feeWithholdingPolicy";
import { nextRemittanceNumber } from "./numbering";
import { partyCashInHandTx } from "./cashSource";
import { shortfallAssignedForConsignmentTx } from "./openParcelPredicates";
import { unremittedCollectionForConsignmentTx } from "./collectionAccounting";
import { physicalReturnReceiptTx } from "./workflow/returnReceipt";
import {
  isWithholdableDeliveryFee,
  planDetachedShipmentFees,
  quoteWithholdableDeliveryFee,
} from "./detachedShipmentFees";
import {
  insertAndConsumeCardReceiptsTx,
  lockInboundCardAttemptsTx,
  normalizeInboundDeliveryTenders,
  type InboundDeliveryTenderLegInput,
  type LockedCardAttemptBinding,
} from "./inboundTenders";
import { loadShipmentMembersTx, operationalShipmentMembers } from "./shipments";
import {
  deliveryCustomerCollectionIntent,
  deliveryFeeAccrualIntent,
  deliveryFeeHeldPayoutIntent,
  deliveryFeeSettlementIntent,
  deliveryRemitIntent,
  paymentAccountRole,
} from "./posting";
import type { DeliveryTxActor } from "./types";
import { publishRealtimeEvent } from "../../realtime";
import { REALTIME_EVENT_TYPES } from "@shared/realtimeEvents";

/** سطر توريد: المُحصَّل لإرسالية واحدة (0..متبقّيها الحيّ). */
export interface RemittanceLineInput {
  consignmentId: number;
  collectedAmount: string; // المُحصَّل لهذه الإرسالية (0..المتبقّي الحيّ)
}

export interface RemittanceInput {
  branchId: number;
  partyId: number;
  lines: RemittanceLineInput[];
  /** النقد الذي عدّه المستلم فعلياً؛ يجب أن يطابق صافي التوريد بعد استقطاع الكشف. */
  countedCash: string;
  /** Server-selected policy: settle all outstanding cash for each selected shipment. */
  requireFullShipment?: boolean;
  shiftType?: "RECEPTION" | "RETAIL" | "PRINT_SERVICES";
  clientRequestId?: string | null;
  /**
   * **كشف شركة التوصيل** (١٩/٨) — مستند الشركة الذي قاد هذه التسوية (إطار المالك نسخة ٢:
   * «كشف الشركة هو الدليل الأساسيّ للشركات التي لا تملك بوابة»).
   *
   * وجودُه يغيّر ثلاثة أشياء ولا يغيّر المسار الماليّ:
   *  ① أسطرُه تُثبِت التسليم أوّلاً حين لا يكون الطرد مختوماً `DELIVERED` (عبر
   *    `confirmConsignmentDelivery` بشاهد الكشف) — فالتسليم والتحصيل والتوريد عمليةٌ واحدة.
   *  ② رقمُه **فريدٌ لكل جهة** (قيدٌ في القاعدة) ⇒ إعادةُ إدخال الكشف نفسه ترتدّ بدل أن
   *    تضاعف القيود — مفتاح عدم التكرار الأعماليّ فوق idempotency التقنيّ.
   *  ③ الحسم يسوّي أجرة المتجر المستحقة أولاً، والزائد وحده مصروف مستقل؛ لا يخفض تسوية العميل.
   */
  companyStatement?: {
    statementNumber: string;
    isContinuation?: boolean;
    /** Internal only: later batches keep the original number on their shared statement header. */
    storeOriginalNumber?: boolean;
    statementDate?: string | null;
    attachmentUrl?: string | null;
    /** استقطاعات الشركة من الحصيلة (أجور توصيل حسمتها قبل التوريد) — إفصاحٌ على المستند. */
    deductionsTotal?: string | null;
    notes?: string | null;
    /**
     * بصمةُ أسطر المصدر كما وردت في كشف الشركة. لا تُخزَّن على سند التوريد؛ وجودها هنا
     * يجعل إعادةَ `clientRequestId` بكشفٍ مختلف (ولو تطابقت مبالغ التوريد النهائية) تعارضاً
     * بدلاً من replay كاذب.
     */
    statementLines?: Array<{
      consignmentId: number;
      collectedAmount: string;
      shortfallReason?: string | null;
      shortfallResponsibility?:
        | "CUSTOMER"
        | "DELIVERY_PARTY"
        | "COURIER_CUSTODY"
        | "SHIPPING_FEE_ON_SHOP"
        | null;
      expectedDue?: string | null;
      expectedProven?: string | null;
      zeroDeliveryConfirmed?: boolean;
      shippingFeeOnShop?: string | null;
    }>;
  } | null;
  /**
   * م١ (PR-2) — **عجزُ التوريد**: النقدُ المعدود أقلُّ من صافي التوريد المتوقَّع. يُقبل فقط بسببٍ
   * من القائمة المغلقة `shared/shortfallReason.ts`؛ الفرقُ يُقيَّد `SHORTFALL_ASSIGNED` ذمّةً فوريّة
   * على الجهة (امتدادُ قرار المالك ٣٠/٨ من التسليم إلى التوريد). أسطرُ التوريد لا تُنقَص به —
   * الزبون سدّد للمندوب فعلاً. بدونه يبقى الشرطُ القائم: المعدود = الصافي تماماً.
   */
  shortfall?: { reason: ShortfallReason; notes?: string | null } | null;
  /**
   * ش-ISOLATION — الوردية/الدرج الذي سيستلم هذا النقد فعلياً.
   *
   * يُستعمَل حين يكون الفرع فيه أكثر من وردية مفتوحة لموظفَين مختلفَين،
   * فيختار المُرسِل (الواجهة) أيّ كاشير/درجٍ سيستلم التوريد. يُجاوز `shiftType`
   * والبحث الآلي بـ`actor.userId` في `shiftIdForCashTx`.
   *
   * بدونه: السلوك الحالي (يُستخدَم درج actor) — متوافق للخلف تماماً.
   */
  targetShiftId?: number | null;
  /** وسيلة القبض عند عدم التقسيم: نقدي (افتراضي) أو بطاقة مؤكدة. */
  paymentMethod?: "CASH" | "CARD" | null;
  reference?: string | null;
  externalPaymentAttemptId?: number | null;
  externalPaymentDeviceId?: string | null;
  /** تقسيم القبض بين النقدي والبطاقة في عملية توريد واحدة. */
  payments?: InboundDeliveryTenderLegInput[] | null;
  /** TR-03: قيد فائض نقد العميل المسجل (مثل فرق الفكة أو دفعة حساب) رصيداً دائناً في كشف العميل. */
  customerOverpayCredit?: {
    invoiceId: number;
    customerId: number;
    amount: string;
  } | null;
  /** BS-06: معالجة فرق تقريب الدينار العراقي النقدي (<= 250 د.ع) دون تسجيل عجز وهمي على المندوب. */
  allowCashRounding?: boolean;
  /** تسوية أجور التوصيل التي تتحملها المكتبة/الأمانة بشكل مستقل خارج مقاصة هذا التوريد. */
  settleFeesSeparately?: boolean | null;
  /** خيار صرف المتبقي من أجور الشحنات التي تجاوزت إجمالي COD مباشرةً من درج الوردية المستهدفة. */
  payRemainingFeesFromShift?: boolean | null;
}

export async function recordDeliveryRemittance(
  input: RemittanceInput,
  actor: DeliveryTxActor,
) {
  const result = await withTx((tx) =>
    recordDeliveryRemittanceInTx(tx, input, actor),
  );
  if (input.shortfall?.reason && Number(result.shortfallTotal) > 0) {
    publishRealtimeEvent(
      REALTIME_EVENT_TYPES.SHORTFALL_ASSIGNED,
      {
        deliveryId: result.remittanceId,
        driverId: input.partyId,
        amount: result.shortfallTotal,
        reason: input.shortfall.reason,
        branchId: input.branchId,
      },
      { branchId: input.branchId },
    );
  }
  publishRealtimeEvent(
    REALTIME_EVENT_TYPES.DELIVERY_COMPLETED,
    {
      deliveryId: result.remittanceId,
      driverId: input.partyId,
      branchId: input.branchId,
      collectedAmount: result.collectedTotal,
    },
    { branchId: input.branchId },
  );
  return result;
}

/**
 * يوزّع مبلغاً (≥ 0) على أسطرٍ بنسبة قيمتها بمنهج **largest-remainder** على السنتّات الصحيحة:
 * لا حصّةَ سالبة، والمجموعُ يساوي الهدف تماماً، وكلُّ حصّةٍ ضمن سنتٍّ واحدٍ من نسبتها المثاليّة.
 *
 * ⚠️ Codex #1012 P1 — الصيغةُ القديمة («الأخير يمتصّ الباقي» بتقريب كلّ حصّةٍ مستقلّةً) كانت
 * تُنتج حصّةً أخيرةً **سالبة** حين يتجاوز مجموعُ الحصص السابقة الهدفَ (مثال: توزيع 0.02 على
 * أربعة أسطرٍ متساوية ⇒ ‎0.01×3 ثمّ ‎−0.01): يُخزَّن `cashReceived` سالباً وتتجاوز قيودُ
 * `DELIVERY_REMIT` الموجبة الإيصالَ الفعليّ. largest-remainder يمنع ذلك بنيوياً.
 */
export function allocateProportionally(
  target: Decimal,
  weights: Decimal[],
): Decimal[] {
  const n = weights.length;
  if (n === 0) return [];
  const total = weights.reduce((s, w) => s.plus(w), new Decimal(0));
  const targetCents = round2(target).times(100);
  // بلا أوزانٍ موجبة: الأخير يحمل الهدف كلّه (كما كان) — لا سالبَ لأنّ الهدف ≥ 0.
  if (total.lte(0))
    return weights.map((_, i) =>
      i === n - 1 ? targetCents.div(100) : new Decimal(0),
    );
  const floors: Decimal[] = [];
  const remainders: { idx: number; frac: Decimal }[] = [];
  let allocated = new Decimal(0);
  for (let i = 0; i < n; i += 1) {
    const ideal = targetCents.times(weights[i]).div(total); // سنتّاتٌ كسريّة ≥ 0
    const floor = ideal.floor();
    floors.push(floor);
    remainders.push({ idx: i, frac: ideal.minus(floor) });
    allocated = allocated.plus(floor);
  }
  // الباقي سنتّاتٌ صحيحةٌ (0..n−1) يوزَّع على أكبر الكسور أوّلاً، وعند التساوي على الأصغر فهرساً (حسمٌ ثابت).
  const leftover = targetCents.minus(allocated).toNumber();
  remainders.sort((a, b) =>
    b.frac.eq(a.frac) ? a.idx - b.idx : b.frac.gt(a.frac) ? 1 : -1,
  );
  for (let k = 0; k < leftover; k += 1) {
    const t = remainders[k];
    if (t) floors[t.idx] = floors[t.idx].plus(1);
  }
  return floors.map((c) => c.div(100));
}

export interface DeliveryRemittanceCashSourceLock {
  shiftId: number | null;
  cashBucket: "DRAWER" | "TREASURY" | null;
  lockedCardAttempts?: LockedCardAttemptBinding[];
}

function deliveryRemittancePayloadHashes(input: RemittanceInput): {
  payloadHash: string;
  legacyCompanyPayloadHash: string | null;
} {
  const canonicalLines = input.lines
    .map((line) => ({
      consignmentId: Number(line.consignmentId),
      collectedAmount: toDbMoney(round2(money(line.collectedAmount))),
    }))
    .sort((a, b) => a.consignmentId - b.consignmentId);
  const companyStatement = input.companyStatement
    ? {
        idempotencyVersion: 2,
        ...(input.companyStatement.isContinuation ? { isContinuation: true } : {}),
        statementNumber: input.companyStatement.statementNumber.trim(),
        statementDate: input.companyStatement.statementDate?.trim() || null,
        attachmentUrl: input.companyStatement.attachmentUrl?.trim() || null,
        deductionsTotal: toDbMoney(
          round2(money(input.companyStatement.deductionsTotal ?? "0")),
        ),
        notes: input.companyStatement.notes?.trim() || null,
        statementLines: input.companyStatement.statementLines
          ? input.companyStatement.statementLines
              .map((line) => ({
                consignmentId: Number(line.consignmentId),
                collectedAmount: toDbMoney(round2(money(line.collectedAmount))),
                shortfallReason: line.shortfallReason?.trim() || null,
                ...(line.shortfallResponsibility ? { shortfallResponsibility: line.shortfallResponsibility } : {}),
                ...(line.expectedDue != null ? { expectedDue: toDbMoney(money(line.expectedDue)) } : {}),
                ...(line.expectedProven != null ? { expectedProven: toDbMoney(money(line.expectedProven)) } : {}),
                ...(line.zeroDeliveryConfirmed != null ? { zeroDeliveryConfirmed: line.zeroDeliveryConfirmed } : {}),
              }))
              .sort((a, b) => a.consignmentId - b.consignmentId)
          : null,
      }
    : null;
  // عقدُ التوريد العادي يبقى مطابقاً حرفياً لبصمة HEAD السابقة؛ لا نضيف إليه حقولاً جديدة.
  const remittancePayload = {
    branchId: Number(input.branchId),
    partyId: Number(input.partyId),
    shiftType: input.shiftType ?? "RECEPTION",
    lines: canonicalLines,
    countedCash: toDbMoney(round2(money(input.countedCash))),
    // م١ (PR-2): سببُ العجز جزءٌ من هويّة التوريد — إعادةٌ بسببٍ مختلف تعارضٌ لا replay.
    shortfallReason: input.shortfall?.reason ?? null,
    // ش-ISOLATION: الوردية المستلِمة جزءٌ من هويّة التوريد — إعادةٌ بوردية مختلفة تعارضٌ لا replay.
    targetShiftId: input.targetShiftId ?? null,
    ...(input.paymentMethod && input.paymentMethod !== "CASH"
      ? { paymentMethod: input.paymentMethod }
      : {}),
    ...(input.payments?.length
      ? {
          payments: input.payments.map((p) => ({
            method: p.method,
            amount: toDbMoney(round2(money(p.amount))),
            attemptId: p.externalPaymentAttemptId ?? null,
          })),
        }
      : {}),
    ...(input.customerOverpayCredit
      ? {
          customerOverpayCredit: {
            invoiceId: Number(input.customerOverpayCredit.invoiceId),
            customerId: Number(input.customerOverpayCredit.customerId),
            amount: toDbMoney(round2(money(input.customerOverpayCredit.amount))),
          },
        }
      : {}),
    ...(input.allowCashRounding ? { allowCashRounding: true } : {}),
    ...(input.settleFeesSeparately ? { settleFeesSeparately: true } : {}),
    ...(input.payRemainingFeesFromShift ? { payRemainingFeesFromShift: true } : {}),
  };
  return {
    payloadHash: idempotencyHash(
      companyStatement
        ? { ...remittancePayload, companyStatement }
        : remittancePayload,
    ),
    // عاملٌ أقدم قد يكون ختم كشفاً ببصمة التوريد العامّة التي أغفلت بيانات الكشف. نستعملها
    // للتعرّف على الصف القديم فقط ثم نفشل مغلقاً؛ لا نعدّه replay قابلاً للإثبات.
    legacyCompanyPayloadHash: companyStatement
      ? idempotencyHash(remittancePayload)
      : null,
  };
}

/**
 * يفحص replay التقنيّ بلا كتابة. القراءة الأولى snapshot عاديّة، أمّا إعادةُ الفحص بعد أقفال
 * المصدر/الجهة فتطلب `forUpdate` كي تكون current read وترى التزامَ الطلب المتزامن الفائز.
 * اختلافُ البصمة يُترجمه `checkIdempotency` إلى تعارض؛ والتطابق يعيد السند السابق كما هو.
 */
export async function findDeliveryRemittanceReplayInTx(
  tx: Tx,
  input: RemittanceInput,
  options?: { forUpdate?: boolean },
) {
  if (!input.clientRequestId) return null;
  const { payloadHash, legacyCompanyPayloadHash } =
    deliveryRemittancePayloadHashes(input);
  let existingId: number | null;
  try {
    existingId = await checkIdempotency(
      tx,
      "delivery.remit",
      input.clientRequestId,
      payloadHash,
      {
        ...options,
        // صفُ كشفٍ بلا بصمة كاملة لا يثبت تطابق metadata/أسطر الإثبات، فيُرفض مغلقاً.
        requireStoredHash: input.companyStatement != null,
      },
    );
  } catch (error) {
    if (
      legacyCompanyPayloadHash == null ||
      !(error instanceof TRPCError) ||
      error.code !== "CONFLICT"
    ) {
      throw error;
    }
    const legacyId = await checkIdempotency(
      tx,
      "delivery.remit",
      input.clientRequestId,
      legacyCompanyPayloadHash,
      { ...options, requireStoredHash: true },
    );
    if (legacyId != null) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "تعذّر إعادة طلب كشف شركة قديم تلقائياً",
          why: "معرّف الطلب مرتبط بسند توريد قديم لا تتضمن بصمته بيانات الكشف والأسطر كاملة",
          doThis:
            "افتح سند التوريد السابق وتحقق منه، ثم استخدم معرّف طلب جديد فقط إذا كان المطلوب كشفاً مختلفاً",
        }),
      });
    }
    throw error;
  }
  if (existingId == null) return null;
  const remittanceQuery = tx
    .select()
    .from(deliveryRemittances)
    .where(eq(deliveryRemittances.id, existingId));
  // مثل مفتاح idempotency: بعد انتظار الأقفال نحتاج current read لا snapshot ما قبل الانتظار.
  const remittanceRows = options?.forUpdate
    ? await remittanceQuery.for("update").limit(1)
    : await remittanceQuery.limit(1);
  const rm = remittanceRows[0];
  const replayTotal = round2(
    input.lines.reduce(
      (sum, line) => sum.plus(money(line.collectedAmount)),
      new Decimal(0),
    ),
  );
  if (
    !rm ||
    Number(rm.branchId) !== Number(input.branchId) ||
    Number(rm.partyId) !== Number(input.partyId) ||
    !money(rm.collectedTotal).eq(replayTotal)
  ) {
    throw new TRPCError({
      code: "CONFLICT",
      message: appErrorMessage({
        what: "تم إرسال معرّف هذه العملية لتوريد مختلف مسبقاً",
        why: "تعارض idempotency: المفتاح مستعمل لتوريد مختلف في الجهة أو الفرع أو المبلغ",
        doThis: "حدّث الشاشة وتحقق من سجل التوريدات قبل إعادة الحفظ",
      }),
    });
  }
  const replayTender = normalizeInboundDeliveryTenders(
    round2(money(input.countedCash)),
    input,
  );
  const replayCountedCash =
    input.payments && input.payments.length > 0
      ? replayTender.grandTotal
      : round2(money(input.countedCash));
  const replayOverpay =
    input.customerOverpayCredit != null
      ? round2(money(input.customerOverpayCredit.amount))
      : money(0);
  const replayExpected = round2(money(rm.netRemitted).plus(replayOverpay));
  const rawReplayDiff = round2(replayExpected.minus(replayCountedCash));
  const replayRemitCashBeforeRounding = Decimal.max(
    0,
    round2(replayTender.cashTotal.minus(replayOverpay)),
  );
  const replayRoundingDiff =
    input.allowCashRounding === true &&
    replayTender.cashTotal.gt(0) &&
    !rawReplayDiff.isZero() &&
    rawReplayDiff.abs().lte(250) &&
    (rawReplayDiff.gt(0) ||
      replayRemitCashBeforeRounding.gte(rawReplayDiff.abs()))
      ? rawReplayDiff
      : money(0);
  const overpayFromCash = Decimal.min(replayOverpay, replayTender.cashTotal);
  const overpayFromCard = round2(replayOverpay.minus(overpayFromCash));
  const replayNetCash = round2(replayTender.cashTotal.minus(overpayFromCash));
  const replayNetCard = round2(replayTender.cardTotal.minus(overpayFromCard));
  return {
    remittanceId: existingId,
    remittanceNumber: rm.remittanceNumber,
    collectedTotal: String(rm.collectedTotal),
    feesTotal: String(rm.feesTotal),
    deductionsTotal: String(rm.deductionsTotal ?? "0.00"),
    unwithheldFeesTotal: "0.00",
    unpaidFeesRemaining: "0.00",
    feeTopupReceiptId: null as number | null,
    feeTopupPaid: "0.00",
    // Slice H: يُعاد في مسار replay كي يظل شكلُ العائد متطابقاً (ULV: نفس المفاتيح).
    courierCommissionAmount:
      rm.courierCommissionAmount != null
        ? String(rm.courierCommissionAmount)
        : null,
    netRemitted: String(rm.netRemitted),
    cashRemitted: replayNetCash.toFixed(2),
    cardRemitted: replayNetCard.toFixed(2),
    paymentMethod: replayTender.effectiveMethod,
    cashRoundingAmount: replayRoundingDiff.toFixed(2),
    customerOverpayCredited: replayOverpay.toFixed(2),
    shortfallTotal: String(rm.shortfallTotal),
    status: rm.status,
    idempotentReplay: true as const,
  };
}

/** قفلُ مصدر النقد وإثبات البطاقة وفق الترتيب العالمي: محاولة بطاقة / درج أو خزينة ← جهة ← إرسالية ← فاتورة. */
export async function lockDeliveryRemittanceCashSourceInTx(
  tx: Tx,
  input: RemittanceInput,
  actor: DeliveryTxActor,
): Promise<DeliveryRemittanceCashSourceLock> {
  const tenderPlan = normalizeInboundDeliveryTenders(
    round2(money(input.countedCash)),
    input,
  );
  const lockedCardAttempts = await lockInboundCardAttemptsTx(
    tx,
    input.branchId,
    tenderPlan.cardLegs,
    actor,
  );
  const requiresCashSource =
    input.payRemainingFeesFromShift === true ||
    tenderPlan.cashTotal.gt(0) ||
    (tenderPlan.cardTotal.isZero() && tenderPlan.effectiveMethod === "CASH");
  if (!requiresCashSource) {
    return { shiftId: null, cashBucket: null, lockedCardAttempts };
  }
  const cashSource = await shiftIdForCashTx(
    tx,
    {
      userId: actor.userId,
      branchId: actor.branchId ?? undefined,
      role: actor.role,
    },
    input.branchId,
    "توريد مندوب",
    input.shiftType ?? "RECEPTION",
    input.targetShiftId,
  );
  await lockCashSourceForUpdate(tx, {
    branchId: input.branchId,
    cashBucket: cashSource.cashBucket,
    shiftId: cashSource.shiftId,
  });
  return { ...cashSource, lockedCardAttempts };
}

/**
 * م١ (PR-2): الجسم داخل معاملةٍ قائمة — تستدعيه التسويةُ اليوميّة (`dailySettlement.ts`) في
 * معاملتها (نمط `dispatchInvoiceInTx`)؛ `withTx = db.transaction(fn)` غير قابلةٍ لإعادة الدخول.
 */
export async function recordDeliveryRemittanceInTx(
  tx: Tx,
  input: RemittanceInput,
  actor: DeliveryTxActor,
  prelockedCashSource?: DeliveryRemittanceCashSourceLock,
  options?: { allowPartialCompanyStatement?: boolean },
) {
  const partialStatement = options?.allowPartialCompanyStatement === true &&
    input.companyStatement != null && prelockedCashSource != null;
  const { payloadHash } = deliveryRemittancePayloadHashes(input);
  if (input.clientRequestId) {
    const replay = await findDeliveryRemittanceReplayInTx(tx, input);
    if (replay) return replay;
  }
  if (!input.lines.length)
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "لا إرساليات للتسوية",
    });
  const uniqueConsignmentIds = new Set(
    input.lines.map((line) => line.consignmentId),
  );
  if (uniqueConsignmentIds.size !== input.lines.length) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "لا يمكن تكرار الإرسالية نفسها داخل التوريد",
    });
  }

  // CASH IN participates in the same mutex graph as CASH OUT: source→party→consignment→invoice.
  // Locking party/documents first and the drawer only before receipt insert inverted delivery returns.
  const tenderPlan = normalizeInboundDeliveryTenders(
    round2(money(input.countedCash)),
    input,
  );
  const resolvedSource =
    prelockedCashSource ??
    (await lockDeliveryRemittanceCashSourceInTx(tx, input, actor));
  const { shiftId, cashBucket } = resolvedSource;
  const lockedCardAttempts =
    resolvedSource.lockedCardAttempts ??
    (await lockInboundCardAttemptsTx(
      tx,
      input.branchId,
      tenderPlan.cardLegs,
      actor,
    ));

  const party = (
    await tx
      .select()
      .from(deliveryParties)
      .where(eq(deliveryParties.id, input.partyId))
      .for("update")
      .limit(1)
  )[0];
  if (!party)
    throw new TRPCError({
      code: "NOT_FOUND",
      message: "جهة التوصيل غير موجودة",
    });
  const replayAfterLock = await findDeliveryRemittanceReplayInTx(tx, input, {
    forUpdate: true,
  });
  if (replayAfterLock) return replayAfterLock;
  if (
    party.branchId != null &&
    Number(party.branchId) !== Number(input.branchId)
  ) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "جهة التوصيل لا تخصّ فرع التوريد",
    });
  }

  // A shipment is a physical unit. Never settle one still-owing member while
  // silently leaving another member of that same shipment out of the request.
  if (input.requireFullShipment) {
    const checked = new Set<number>();
    const amountById = new Map(input.lines.map((line) => [line.consignmentId, round2(money(line.collectedAmount))]));
    const statementIds = new Set(input.companyStatement?.statementLines?.map((line) => Number(line.consignmentId)) ?? []);
    if (partialStatement && input.lines.some((line) => !statementIds.has(Number(line.consignmentId)))) {
      throw new TRPCError({ code: "PRECONDITION_FAILED", message: "أسطر التوريد لا تطابق أسطر كشف الشركة" });
    }
    for (const line of input.lines) {
      if (checked.has(line.consignmentId) || money(line.collectedAmount).lte(0)) continue;
      const members = operationalShipmentMembers(await loadShipmentMembersTx(tx, line.consignmentId, { currentRead: true }));
      const memberExtras = await loadConsignmentExtraChargesSummaryMap(tx, members);
      for (const member of members) {
        checked.add(Number(member.id));
        if (Number(member.partyId) !== input.partyId || Number(member.branchId) !== input.branchId) {
          throw new TRPCError({ code: "PRECONDITION_FAILED", message: appErrorMessage({ what: "تعذر توريد الشحنة", why: "أحد أعضائها يخص جهة أو فرعاً آخر", doThis: "راجع جهة وفرع كل فاتورة مرتبطة بالشحنة" }) });
        }
        const memberExtra = memberExtras.get(Number(member.id));
        const due = round2(money(member.codAmount).plus(memberExtra?.unattachedExtraUnpaid ?? 0).minus(money(member.collectedAmount))
          .minus(money(member.counterSettledAmount ?? "0"))
          .minus(await shortfallAssignedForConsignmentTx(tx, Number(member.id), { partyId: input.partyId, branchId: input.branchId })));
        if (due.gt(0) && (partialStatement
          ? !statementIds.has(Number(member.id))
          : !amountById.has(Number(member.id)) || !amountById.get(Number(member.id))!.eq(due))) {
          throw new TRPCError({ code: "PRECONDITION_FAILED", message: appErrorMessage({ what: "تعذر توريد جزء من الشحنة", why: "فاتورة مفتوحة مفقودة أو مبلغها غير كامل", doThis: "أضف جميع فواتير الشحنة المفتوحة بالمبالغ الكاملة" }) });
        }
      }
    }
  }

  // المرور ١: قفل + تحقّق + حساب (بلا كتابة) — ترتيب أقفال الإرساليات تصاعدياً يمنع الجمود.
  type Work = {
    cn: typeof deliveryConsignments.$inferSelect;
    orderTotal: Decimal;
    id: number;
    invoiceId: number | null;
    collected: Decimal;
    invoiceCredit: Decimal;
    hasAssignedCharges: boolean;
    newCollected: Decimal;
    delivered: boolean;
    remaining: Decimal;
    fromMoneyStatus: "UNSETTLED" | "PARTIAL";
    fromStatus: ConsignmentStatus;
  };
  const work: Work[] = [];
  const zeroCodFeeConsignments: Array<typeof deliveryConsignments.$inferSelect> = [];
  let collectedTotal = new Decimal(0);
  let feesTotal = new Decimal(0);
  let expectedTotal = new Decimal(0);
  const waivedStatementFeeIds = new Set(
    (input.companyStatement?.statementLines ?? [])
      .filter(
        (sl) =>
          sl.shippingFeeOnShop != null &&
          String(sl.shippingFeeOnShop).trim() !== "" &&
          round2(money(sl.shippingFeeOnShop)).isZero(),
      )
      .map((sl) => Number(sl.consignmentId)),
  );
  const extraZeroStatementLines = (
    input.companyStatement?.statementLines ?? []
  )
    .filter(
      (sl) =>
        !uniqueConsignmentIds.has(Number(sl.consignmentId)) &&
        round2(money(sl.collectedAmount)).isZero(),
    )
    .map((sl) => ({
      consignmentId: Number(sl.consignmentId),
      collectedAmount: "0.00",
    }));
  const sortedLines = [...input.lines, ...extraZeroStatementLines].sort(
    (a, b) => a.consignmentId - b.consignmentId,
  );
  for (const line of sortedLines) {
    let cn = (
      await tx
        .select()
        .from(deliveryConsignments)
        .where(eq(deliveryConsignments.id, line.consignmentId))
        .for("update")
        .limit(1)
    )[0];
    if (!cn)
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: `إرسالية ${line.consignmentId} غير موجودة`,
          why: `لا توجد إرسالية بالمعرّف ${line.consignmentId}`,
          doThis: "حدّث قائمة الطرود المفتوحة وأعد اختيار الإرساليات الصحيحة",
        }),
      });
    if (Number(cn.partyId) !== input.partyId)
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "إرسالية لجهة أخرى",
          why: `الطرد ${cn.consignmentNumber} مسند لجهة التوصيل #${cn.partyId} وليس للجهة المختارة #${input.partyId}`,
          doThis: "استبعد الطرد من الدفعة أو افتح شاشة تحصيل الجهة الصحيحة",
        }),
      });
    if (Number(cn.branchId) !== Number(input.branchId)) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: `إرسالية ${cn.consignmentNumber} تخصّ فرعاً آخر`,
          why: `الطرد يتبع الفرع #${cn.branchId} والتوريد الحالي على الفرع #${input.branchId}`,
          doThis: "افتح شاشة التوريد من الفرع الصحيح لإتمام التسوية",
        }),
      });
    }
    const collected = round2(money(line.collectedAmount));
    if (collected.lt(0))
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "مبلغ سالب في سطر التوريد",
          why: `المبلغ المدخل للطرد ${cn.consignmentNumber} يساوي ${collected.toFixed(2)} د.ع ولا يقبل التوريد قيماً سالبة`,
          doThis: "أدخل مبلغ التحصيل الفعلي (0 أو أكبر) لكل طرد",
        }),
      });
    if (
      cn.parcelStatus === "DELIVERED" &&
      cn.feeSettledAt == null &&
      cn.invoiceId != null &&
      !waivedStatementFeeIds.has(Number(cn.id)) &&
      (cn.feeCollection === "COURIER" || round2(money(cn.deliveryFee ?? "0")).lte(0))
    ) {
      const { recognizeDeliveredShipmentFeeTx } = await import("./courier");
      await recognizeDeliveredShipmentFeeTx(
        tx,
        Number(cn.id),
        actor,
        cn.courierDeliveredAt ?? new Date(),
      );
      const refreshedCn = (
        await tx
          .select()
          .from(deliveryConsignments)
          .where(eq(deliveryConsignments.id, Number(cn.id)))
          .for("update")
          .limit(1)
      )[0];
      if (refreshedCn) cn = refreshedCn;
    }
    if (collected.isZero()) {
      const isAftercareShopStatement =
        input.companyStatement != null &&
        cn.sourceType === "AFTERCARE_EXECUTION" &&
        cn.feeCollection === "SHOP";
      const liveZeroCodEligible =
        input.companyStatement != null ||
        round2(
          money(cn.codAmount)
            .minus(money(cn.collectedAmount ?? "0"))
            .minus(money(cn.counterSettledAmount ?? "0")),
        ).lte(0);
      if (
        liveZeroCodEligible &&
        cn.parcelStatus === "DELIVERED" &&
        (isWithholdableDeliveryFee(cn, true) || isAftercareShopStatement) &&
        cn.feeSettledAt == null
      ) {
        zeroCodFeeConsignments.push(cn);
      }
      continue;
    }
    if (cn.status !== "DISPATCHED" && cn.status !== "PARTIAL")
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: `إرسالية ${cn.consignmentNumber} غير قابلة للتسوية`,
      });
    const physicallyReturned = await physicalReturnReceiptTx(tx, cn);
    if (cn.parcelStatus !== "DELIVERED" && !physicallyReturned) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: `لا يمكن توريد ${cn.consignmentNumber} قبل إثبات وصول العميل`,
      });
    }
    if (cn.moneyStatus !== "UNSETTLED" && cn.moneyStatus !== "PARTIAL") {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: `الإرسالية ${cn.consignmentNumber} غير قابلة للتوريد المالي`,
      });
    }
    const fromMoneyStatus: "UNSETTLED" | "PARTIAL" = cn.moneyStatus;
    cn = await attachUnattachedInvoiceChargesTx(tx, cn.id, {
      userId: actor.userId,
      branchId: input.branchId,
      role: actor.role,
    });
    const assignedClaims = await loadAssignedChargeClaimsTx(tx, cn.id);
    const extraSummaryMap = await loadConsignmentExtraChargesSummaryMap(tx, [cn]);
    const extraSummary = extraSummaryMap.get(Number(cn.id));
    // المتبقّي **الحيّ** للإرسالية = codAmount − collectedAmount − counterSettledAmount
    // (٢٢/٨، عمود 0249): ما سدّده الزبون بالكاونتر بعد ثبوت التسليم لم يمرّ بيد الجهة،
    // فلا يُطالَب به المندوب ولا يُقبل توريده — سقفُ السطر بدونه كان يقبل نقداً عن مبلغٍ
    // سُدِّد في الدرج سلفاً ⇒ paidAmount يتجاوز الصافي وتنقلب ذمّة العميل سالبة.
    // م١ (PR-2): عجزُ التسليم المُقيَّد على هذا الطرد (Slice DFP1) نقدٌ لم تقبضه الجهة قطّ —
    // لا يُطالَب به في التوريد ولا يُقيَّد ثانيةً (`openParcelPredicates.ts`).
    const shortfallAssigned = await shortfallAssignedForConsignmentTx(
      tx,
      Number(cn.id),
      { partyId: input.partyId, branchId: input.branchId },
    );
    const remaining = round2(
      money(cn.codAmount)
        .minus(money(cn.collectedAmount))
        .minus(money(cn.counterSettledAmount ?? "0"))
        .minus(shortfallAssigned),
    );
    if (collected.gt(remaining))
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: `أكثر من المتبقّي للإرسالية ${cn.consignmentNumber}`,
      });
    {
      const proven = await unremittedCollectionForConsignmentTx(tx, Number(cn.id), {
        partyId: input.partyId, branchId: input.branchId,
      });
      if (collected.gt(proven))
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: appErrorMessage({
            what: "تعذّر توريد نقد طلب لم يثبت تحصيله",
            why: `توريد ${collected.toFixed(2)} يتجاوز المقبوض المثبت غير المورد لهذه الإرسالية (${proven.toFixed(2)})؛ رصيد الجهة الإجمالي لا يثبت قبض هذا الطلب`,
            doThis: "ثبّت قبض الطلب من بوابة المندوب أو كشف الشركة أولاً، ثم ورّد النقد المثبت على الإرسالية نفسها",
          }),
        });
      if (input.requireFullShipment && !partialStatement && !physicallyReturned &&
          (!collected.eq(remaining) || !proven.eq(remaining))) {
        throw new TRPCError({ code: "PRECONDITION_FAILED", message: appErrorMessage({
          what: `تعذر توريد الشحنة ${cn.consignmentNumber}`, why: `المتبقي ${remaining.toFixed(2)} والتحصيل المثبت ${proven.toFixed(2)} لا يطابقان المبلغ المطلوب`,
          doThis: "طابق قبض الإرسالية وسجل الفرق قبل إعادة التوريد",
        }) });
      }
      if (input.requireFullShipment && !partialStatement && physicallyReturned && !collected.eq(proven)) {
        throw new TRPCError({ code: "PRECONDITION_FAILED", message: appErrorMessage({
          what: `تعذر توريد نقد المرتجع ${cn.consignmentNumber}`, why: `النقد المثبت غير المورد هو ${proven.toFixed(2)} د.ع`,
          doThis: "طابق النقد المستلم بكامل المبلغ المثبت على المرتجع",
        }) });
      }
    }
    // مراجعة عدائية (٥/٨) — حزامٌ ثانٍ: السقف على متبقّي **الفاتورة** الحيّ لا الإرسالية وحدها.
    // codAmount لُقط لحظة الإرسال؛ تسديدٌ كاونتريّ لاحق (قبل حارس collectOnInvoice أو من مسارٍ
    // آخر) يخفض متبقّي الفاتورة دون علم الإرسالية ⇒ بلا هذا السقف يصير paidAmount > total
    // وتنقلب ذمّة العميل سالبة بقيدَي PAYMENT_IN لبيعٍ واحد.
    const invRow =
      cn.invoiceId == null
        ? undefined
        : (
            await tx
              .select({
                total: invoices.total,
                paidAmount: invoices.paidAmount,
                returnedTotal: invoices.returnedTotal,
              })
              .from(invoices)
              .where(eq(invoices.id, Number(cn.invoiceId)))
              .for("update")
              .limit(1)
          )[0];
    const invBadDebt = invRow
      ? await getInvoiceBadDebtWriteOffTotalTx(tx, Number(cn.invoiceId))
      : money(0);
    const invRemaining = invRow
      ? round2(
          Decimal.max(
            0,
            money(invRow.total)
              .minus(money(invRow.returnedTotal ?? "0"))
              .minus(money(invRow.paidAmount))
              .minus(invBadDebt),
          ),
        )
      : remaining;
    // New deliveries settle customer AR at the physical-delivery event and
    // move the amount to courier custody.  Legacy rows can still have a live
    // invoice remainder, so only that part is credited during remittance.
    //
    // ⚠️ ٢٢/٨ — الفحص **مبلغيٌّ لا وجوديّ**: كان يكفي وجودُ قيد
    // `PAYMENT_IN:COURIER_DELIVERY:{cn}` ليُصفَّر ائتمانُ الفاتورة كلّياً. وهو صحيحٌ ما دام
    // التسليم قبض COD كاملاً، لكنّ كشف الشركة يُجيز تحصيلاً **جزئياً**: كشفٌ يُثبت ١٢٬٠٠٠
    // من ٢٠٬٠٠٠ يكتب القيد، ثم يأتي توريدُ الـ٨٬٠٠٠ المتمِّم فيجد «القيد موجوداً» ⇒ النقد
    // يدخل الدرج والفاتورة تبقى ناقصةَ التسديد إلى الأبد — عكسُ العطب القديم تماماً.
    //
    // الميزان الصحيح: **المُحصَّل التراكمي − المقيَّد على الفاتورة سلفاً** من مسارَي هذه
    // الإرسالية حصراً (قيدُ التسليم والتحصيلات المتممة + قيودُ التوريدات
    // `PAYMENT_IN:REMIT:{cn}:{rm}`). الصفوف الموروثة بلا قيد تسليم (نموذج ما قبل المرحلة
    // الثانية — يحرسه اختبار receptionReviewFixes/F2) تبقى كما كانت: مقيَّدُها صفر فيُقيَّد
    // المحصَّلُ كلُّه؛ والمختومة كاملاً عند التسليم يبقى ائتمانُها صفراً. ولا يتجاوز الائتمان
    // متبقّي الفاتورة الحيّ أبداً (تسديدٌ كاونتريّ موازٍ يخفضه من خارج هذين المفتاحين).
    const creditedRows = await tx
      .select({ amount: accountingEntries.amount })
      .from(accountingEntries, { forceIndex: "uq_entry_dedupe" })
      .where(
        and(
          eq(accountingEntries.entryType, "PAYMENT_IN"),
          consignmentCustomerCreditDedupeFilter(Number(cn.id), {
            invoiceId: cn.invoiceId != null ? Number(cn.invoiceId) : null,
            includeFulfillmentCharges: true,
            includeExcess: true,
          }),
        ),
      )
      .orderBy(asc(accountingEntries.dedupeKey))
      .for("share");
    const alreadyCredited = round2(
      creditedRows.reduce((sum, row) => sum.plus(money(row.amount)), money(0)),
    );
    const newCollected = round2(money(cn.collectedAmount).plus(collected));
    const uncredited = Decimal.max(
      round2(newCollected.minus(alreadyCredited)),
      0,
    );
    // للصفوف الحديثة الموّحدة: alreadyCredited يغطي ما قُيّد عند التسليم فيبقى uncredited = 0؛
    // أمّا الصفوف الموروثة (بما فيها fulfillmentRequestId != null) التي لم يُقيّد لها PAYMENT_IN
    // عند التسليم، فيسقّف الائتمان بمتبقّي الفاتورة الحيّ حتى لا تبقى ذمّة العميل معلّقة للأبد.
    const invoiceCredit =
      cn.invoiceId == null
        ? money(0)
        : Decimal.min(collected, Decimal.max(invRemaining, 0), uncredited);
    // الإغلاق المالي يقيس المتبقّي **الحيّ**: ما غطّاه الكاونتر ليس مطلوباً من الجهة، فتوريدُ
    // بقيّته يُقفل الإرسالية SETTLED — إبقاؤها PARTIAL كان يتركها زومبي في شاشة التوريد.
    const delivered = round2(
      newCollected
        .plus(money(cn.counterSettledAmount ?? "0"))
        .plus(shortfallAssigned),
    ).gte(money(cn.codAmount));
    // الأجرة لا تُخصَم من التوريد إطلاقاً (٢٢/٨ — كان هنا فرعٌ ميّت `feeStillOwed=false`
    // يصف منطقاً غير موجود): COURIER يقبضها من الزبون مباشرةً، وCOUNTER/SHOP تُصرف بسند
    // مستقل (payDeliveryFee / payPartyDeliveryFees) بإيصال OUT خاصٍّ بها.
    work.push({
      cn,
      orderTotal: invRow
        ? Decimal.max(
            0,
            money(invRow.total).minus(money(invRow.returnedTotal ?? "0")),
          ).plus(extraSummary?.extraTotalNet ?? 0)
        : money(0),
      id: Number(cn.id),
      invoiceId: cn.invoiceId == null ? null : Number(cn.invoiceId),
      collected,
      invoiceCredit,
      hasAssignedCharges: assignedClaims.rows.length > 0,
      newCollected,
      delivered,
      remaining,
      fromMoneyStatus,
      fromStatus: cn.status,
    });
    collectedTotal = collectedTotal.plus(collected);
    expectedTotal = expectedTotal.plus(remaining);
  }
  if (!work.length) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message:
        "لا مبالغ للتوريد — كل الأسطر صفرية. غير المحصَّل يبقى بالطريق (يُورَّد لاحقاً أو تُرجَع إرساليته)",
    });
  }
  collectedTotal = round2(collectedTotal);
  // م١ (PR-3): سقفُ التوريد يقرأ «النقد بيد الجهة» من المصدر الذي يقرّره العلَم (`cashSource.ts`).
  const custodyBalance = (
    await partyCashInHandTx(tx, party, { currentRead: true })
  ).effective;
  if (collectedTotal.gt(custodyBalance)) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: `مبلغ التوريد (${collectedTotal.toFixed(2)}) يتجاوز النقد المثبت بذمة الجهة (${custodyBalance.toFixed(2)}). شغّل المطابقة المالية قبل المتابعة.`,
    });
  }
  // A declared deduction INCLUDES retained fees. Only its excess is a new expense.
  // Unless settleFeesSeparately === true (or explicit deductionsTotal === 0), all delivered SHOP/COUNTER
  // parcels across all sourceTypes auto-withhold up to available COD/deduction budget.
  const hasExplicitDeduction =
    input.companyStatement?.deductionsTotal != null &&
    String(input.companyStatement.deductionsTotal).trim() !== "";
  const declaredDeduction = round2(
    money(input.companyStatement?.deductionsTotal ?? "0"),
  );
  if (declaredDeduction.lt(0)) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "تعذر تسجيل استقطاع الكشف",
        why: "استقطاع الكشف لا يصحّ أن يكون سالباً",
        doThis: "راجع إجمالي الحسم في كشف جهة التوصيل ثم أعد المحاولة",
      }),
    });
  }
  const rawSubmittedForNetting =
    input.payments && input.payments.length > 0
      ? tenderPlan.grandTotal
      : round2(money(input.countedCash));
  const requestedOverpayForNetting = input.customerOverpayCredit
    ? round2(Decimal.max(0, money(input.customerOverpayCredit.amount)))
    : money(0);
  const netSubmittedForNetting = round2(
    Decimal.max(0, rawSubmittedForNetting.minus(requestedOverpayForNetting)),
  );
  const effectiveDeclaredWithholding = Decimal.min(declaredDeduction, collectedTotal);
  const shouldAutoWithhold =
    input.settleFeesSeparately !== true &&
    !(hasExplicitDeduction && declaredDeduction.isZero() && !input.requireFullShipment);
  let feeBudget = !shouldAutoWithhold
    ? money(0)
    : hasExplicitDeduction
      ? effectiveDeclaredWithholding
      : collectedTotal;
  let fullFeesTotal = new Decimal(0);
  let totalBatchFeeDue = new Decimal(0);
  let deferredCommissionCashTotal = new Decimal(0);
  let uncoveredSimpleFeeShortfall = new Decimal(0);
  const offsets = new Map<
    number,
    { amount: Decimal; cash: Decimal; totalCash: Decimal; due: Decimal }
  >();
  const feePolicy = await createFeeWithholdingPolicy(
    tx,
    input.partyId,
    party.useCommissionForSettlement === true,
    true,
    { branchId: Number(input.branchId) },
  );
  const { quoteFee } = feePolicy;
  const quoteForCn = (
    cn: typeof deliveryConsignments.$inferSelect,
    dueAmt: Decimal,
    ordTotal: Decimal,
  ) =>
    input.companyStatement != null &&
    cn.sourceType === "AFTERCARE_EXECUTION" &&
    cn.feeCollection === "SHOP"
      ? round2(dueAmt)
      : quoteWithholdableDeliveryFee(cn, dueAmt, ordTotal, (f, o) =>
          quoteFee(f, o, {
            branchId: Number(cn.branchId),
            deliveryDate: cn.courierDeliveredAt ?? cn.dispatchedAt,
          }),
        );
  const workMemberships = work.length
    ? await tx
        .select()
        .from(deliveryShipmentMembers)
        .where(inArray(deliveryShipmentMembers.consignmentId, work.map((w) => w.id)))
        .for("share")
    : [];
  const shipmentLeaderByConsignment = new Map(
    workMemberships.map((row) => [Number(row.consignmentId), Number(row.leaderConsignmentId)]),
  );
  const shipmentKeyOf = (id: number) => shipmentLeaderByConsignment.get(id) ?? id;
  const remainingWorkCash = new Map<number, Decimal>(work.map((w) => [w.id, w.collected]));
  const siblingAllocations = new Map<number, Decimal>();
  const batchFeeCandidates = new Map<
    number,
    { cn: typeof deliveryConsignments.$inferSelect; due: Decimal; orderTotal: Decimal }
  >();
  const preloadedWorkFees = new Map<
    number,
    { due: Decimal; quotedCash: Decimal }
  >();
  let potentialBatchFeesCash = money(0);
  for (const w of work) {
    if (!isWithholdableDeliveryFee(w.cn, true) || w.cn.parcelStatus !== "DELIVERED") {
      continue;
    }
    const due = await verifiedLedgerFeeDue(tx, {
      id: w.id,
      partyId: Number(w.cn.partyId),
      branchId: Number(w.cn.branchId),
    });
    if (due.lte(0)) continue;
    const quotedCash = quoteForCn(w.cn, due, w.orderTotal);
    totalBatchFeeDue = round2(totalBatchFeeDue.plus(due));
    batchFeeCandidates.set(w.id, { cn: w.cn, due, orderTotal: w.orderTotal });
    preloadedWorkFees.set(w.id, { due, quotedCash });
    potentialBatchFeesCash = round2(potentialBatchFeesCash.plus(quotedCash));
  }
  const shouldAutoWithholdNonOnline =
    shouldAutoWithhold &&
    (declaredDeduction.gt(0) ||
      zeroCodFeeConsignments.length > 0 ||
      input.payRemainingFeesFromShift === true ||
      (collectedTotal.gt(0) &&
        (input.shortfall == null
          ? netSubmittedForNetting.lt(collectedTotal)
          : potentialBatchFeesCash.gt(0) &&
            netSubmittedForNetting.lte(
              Decimal.max(0, round2(collectedTotal.minus(potentialBatchFeesCash))),
            ))));
  for (const w of work) {
    if (
      !isWithholdableDeliveryFee(w.cn, shouldAutoWithholdNonOnline) ||
      w.cn.parcelStatus !== "DELIVERED"
    )
      continue;
    const preloaded = preloadedWorkFees.get(w.id);
    if (!preloaded) continue;
    const { due, quotedCash } = preloaded;
    fullFeesTotal = round2(fullFeesTotal.plus(quotedCash));
    if (!shouldAutoWithhold) continue;
    const key = shipmentKeyOf(w.id);
    const sameShipmentSiblings = work.filter((item) => item.id !== w.id && shipmentKeyOf(item.id) === key);
    const otherBatchItems = work.filter((item) => item.id !== w.id && shipmentKeyOf(item.id) !== key);
    const orderedTargets = [w, ...sameShipmentSiblings, ...otherBatchItems];
    const batchAvailable = round2(
      orderedTargets.reduce((sum, item) => sum.plus(remainingWorkCash.get(item.id) ?? 0), money(0)),
    );
    const cap = Decimal.min(batchAvailable, feeBudget);
    if (!canWithholdFeeWithinCapacity(due, quotedCash, cap)) {
      if (quotedCash.lt(due) && quotedCash.gt(cap)) {
        deferredCommissionCashTotal = round2(deferredCommissionCashTotal.plus(quotedCash));
      }
      continue;
    }
    const totalCash = Decimal.min(quotedCash, cap);
    const amount = quotedCash.lt(due) ? due : totalCash;
    if (amount.lte(0)) continue;
    const ownAvail = remainingWorkCash.get(w.id) ?? money(0);
    const ownCash = Decimal.min(totalCash, ownAvail);
    remainingWorkCash.set(w.id, round2(ownAvail.minus(ownCash)));
    let left = round2(totalCash.minus(ownCash));
    for (const sibling of orderedTargets.slice(1)) {
      if (left.lte(0)) break;
      const avail = remainingWorkCash.get(sibling.id) ?? money(0);
      const take = Decimal.min(left, avail);
      if (take.gt(0)) {
        siblingAllocations.set(sibling.id, round2((siblingAllocations.get(sibling.id) ?? money(0)).plus(take)));
        remainingWorkCash.set(sibling.id, round2(avail.minus(take)));
        left = round2(left.minus(take));
      }
    }
    offsets.set(w.id, { amount, cash: ownCash, totalCash, due });
    feeBudget = round2(feeBudget.minus(totalCash));
    feesTotal = round2(feesTotal.plus(totalCash));
  }
  const rawDetached = input.requireFullShipment
    ? await planDetachedShipmentFees(tx, { partyId: input.partyId, branchId: input.branchId,
        consignmentIds: work.map((w) => w.id), useCommission: party.useCommissionForSettlement === true,
        includePending: false, currentRead: true, requireComplete: !partialStatement,
        includeTargetOverflow: false, includeNonOnline: shouldAutoWithholdNonOnline,
        capacityOverrides: remainingWorkCash, feePolicy })
    : { sources: [], allocations: new Map<number, Decimal>(), projectedFromSource: new Map<number, Decimal>(),
        blocked: false, uncovered: false, incomplete: false, blockedIds: new Set<number>(), uncoveredIds: new Set<number>() };
  if (
    rawDetached.blocked ||
    (rawDetached.uncovered &&
      input.payRemainingFeesFromShift !== true &&
      input.settleFeesSeparately !== true) ||
    rawDetached.incomplete
  ) {
    throw new TRPCError({ code: "PRECONDITION_FAILED", message: appErrorMessage({
      what: "تعذر حسم أجرة الشحنة", why: rawDetached.incomplete
        ? "فواتير الشحنة غير مكتملة في التوريد"
        : rawDetached.blocked
          ? "أجرة الشحنة مرتبطة بفاتورة مغلقة وتحتاج مطابقة قاعدة العمولة"
          : "نقد فواتير هذه الشحنة لا يكفي لحسم أجرتها كاملة",
      doThis: "راجع أجرة الشحنة وسوّها من مسارها المعتمد قبل التوريد",
    }) });
  }
  const detached: {
    sources: Array<{ cn: typeof deliveryConsignments.$inferSelect; amount: Decimal; cash: Decimal; due: Decimal }>;
    allocations: Map<number, Decimal>;
  } = {
    sources: [],
    allocations: new Map<number, Decimal>(siblingAllocations),
  };
  if (rawDetached.sources.length > 0) {
    const detachedMemberships = await tx
      .select()
      .from(deliveryShipmentMembers)
      .where(inArray(deliveryShipmentMembers.consignmentId, rawDetached.sources.map((s) => Number(s.cn.id))))
      .for("share");
    const leaderByDetachedSource = new Map(
      detachedMemberships.map((m) => [Number(m.consignmentId), Number(m.leaderConsignmentId)]),
    );
    const detachedInvIds = Array.from(
      new Set(
        rawDetached.sources
          .map((s) => (s.cn.invoiceId != null ? Number(s.cn.invoiceId) : 0))
          .filter((id) => id > 0),
      ),
    );
    const detachedInvTotals = new Map<number, Decimal>();
    if (detachedInvIds.length > 0) {
      const invRows = await tx
        .select({ id: invoices.id, total: invoices.total, returnedTotal: invoices.returnedTotal })
        .from(invoices)
        .where(inArray(invoices.id, detachedInvIds));
      for (const ir of invRows) {
        detachedInvTotals.set(
          Number(ir.id),
          Decimal.max(0, round2(money(ir.total).minus(money(ir.returnedTotal ?? "0")))),
        );
      }
    }
    for (const src of rawDetached.sources) {
      const srcId = Number(src.cn.id);
      const due = round2(src.amount);
      const quotedCash = round2(src.cash);
      const srcOrderTotal =
        src.cn.invoiceId != null
          ? (detachedInvTotals.get(Number(src.cn.invoiceId)) ?? money(0))
          : money(0);
      fullFeesTotal = round2(fullFeesTotal.plus(quotedCash));
      totalBatchFeeDue = round2(totalBatchFeeDue.plus(due));
      batchFeeCandidates.set(srcId, { cn: src.cn, due, orderTotal: srcOrderTotal });
      if (!shouldAutoWithhold) continue;
      const leaderId = leaderByDetachedSource.get(srcId) ?? srcId;
      const sameShipmentTargets = work.filter((w) => shipmentKeyOf(w.id) === leaderId);
      const otherTargets = work.filter((w) => shipmentKeyOf(w.id) !== leaderId);
      const orderedTargets = [...sameShipmentTargets, ...otherTargets];
      const availForSource = round2(
        orderedTargets.reduce((s, item) => s.plus(remainingWorkCash.get(item.id) ?? 0), money(0)),
      );
      const cap = Decimal.min(availForSource, feeBudget);
      if (!canWithholdFeeWithinCapacity(due, quotedCash, cap)) {
        if (quotedCash.lt(due) && quotedCash.gt(cap)) {
          deferredCommissionCashTotal = round2(deferredCommissionCashTotal.plus(quotedCash));
        }
        continue;
      }
      const totalCash = Decimal.min(quotedCash, cap);
      const amount = quotedCash.lt(due) ? due : totalCash;
      if (amount.lte(0)) continue;
      let left = totalCash;
      for (const target of orderedTargets) {
        if (left.lte(0)) break;
        const avail = remainingWorkCash.get(target.id) ?? money(0);
        const take = Decimal.min(left, avail);
        if (take.gt(0)) {
          remainingWorkCash.set(target.id, round2(avail.minus(take)));
          detached.allocations.set(
            target.id,
            round2((detached.allocations.get(target.id) ?? money(0)).plus(take)),
          );
          left = round2(left.minus(take));
        }
      }
      detached.sources.push({ cn: src.cn, amount, cash: totalCash, due });
      feeBudget = round2(feeBudget.minus(totalCash));
    }
  }
  if (partialStatement) {
    // A zero-valued member can own the shipment fee. Project that fee onto
    // positive cash lines, leaving any uncovered portion in FEE_EARNED payable.
    const checked = new Set<number>();
    for (const line of work) {
      if (checked.has(line.id)) continue;
      const members = operationalShipmentMembers(await loadShipmentMembersTx(tx, line.id, { currentRead: true }));
      members.forEach((member) => checked.add(Number(member.id)));
      const memberIds = new Set(members.map((member) => Number(member.id)));
      const shipmentWork = work.filter((item) => memberIds.has(item.id));
      const orderedTargets = shipmentWork;
      for (const source of members) {
        const srcId = Number(source.id);
        if (work.some((item) => item.id === srcId) || !isWithholdableDeliveryFee(source, shouldAutoWithholdNonOnline)) continue;
        const sourceRemaining = round2(money(source.codAmount).minus(money(source.collectedAmount))
          .minus(money(source.counterSettledAmount ?? "0"))
          .minus(await shortfallAssignedForConsignmentTx(tx, srcId, {
            partyId: input.partyId, branchId: input.branchId,
          })));
        // Closed sources were already handled by planDetachedShipmentFees.
        if (sourceRemaining.lte(0)) continue;
        const due = await verifiedLedgerFeeDue(tx, { id: srcId, partyId: input.partyId, branchId: input.branchId });
        if (due.lte(0)) continue;
        const invoice = source.invoiceId == null ? undefined : (await tx.select({
          total: invoices.total, returnedTotal: invoices.returnedTotal, status: invoices.status,
        }).from(invoices).where(eq(invoices.id, Number(source.invoiceId))).for("update").limit(1))[0];
        const usesOrderCommission =
          feePolicy.hasOrderBasedCommission &&
          source.feeCollection !== "COUNTER" &&
          source.sourceType !== "FULFILLMENT_REQUEST";
        if (usesOrderCommission && (!invoice || ["CANCELLED", "RETURNED", "SUPERSEDED"].includes(invoice.status))) {
          throw new TRPCError({ code: "PRECONDITION_FAILED", message: "تعذر تحديد أساس عمولة أجرة الشحنة" });
        }
        const orderTotal = invoice ? Decimal.max(0, money(invoice.total).minus(money(invoice.returnedTotal ?? "0"))) : money(0);
        const quotedCash = quoteForCn(source, due, orderTotal);
        fullFeesTotal = round2(fullFeesTotal.plus(quotedCash));
        totalBatchFeeDue = round2(totalBatchFeeDue.plus(due));
        batchFeeCandidates.set(srcId, { cn: source, due, orderTotal });
        if (!shouldAutoWithhold) continue;
        const availForSource = round2(
          orderedTargets.reduce((s, item) => s.plus(remainingWorkCash.get(item.id) ?? 0), money(0)),
        );
        if (
          availForSource.lt(quotedCash) &&
          input.payRemainingFeesFromShift !== true &&
          input.settleFeesSeparately !== true
        ) {
          throw new TRPCError({ code: "PRECONDITION_FAILED", message: appErrorMessage({
            what: "تعذر حسم أجرة الشحنة", why: "نقد فواتير هذه الشحنة لا يكفي لحسم أجرتها كاملة",
            doThis: "راجع مبلغ الشحنة أو سوّ الأجرة من مسارها المستقل",
          }) });
        }
        const cap = Decimal.min(availForSource, feeBudget);
        if (!canWithholdFeeWithinCapacity(due, quotedCash, cap)) {
          if (quotedCash.lt(due) && quotedCash.gt(cap)) {
            deferredCommissionCashTotal = round2(deferredCommissionCashTotal.plus(quotedCash));
          }
          continue;
        }
        const totalCash = Decimal.min(quotedCash, cap);
        const amount = quotedCash.lt(due) ? due : totalCash;
        if (amount.lte(0)) continue;
        let left = totalCash;
        for (const target of orderedTargets) {
          if (left.lte(0)) break;
          const avail = remainingWorkCash.get(target.id) ?? money(0);
          const take = Decimal.min(left, avail);
          if (take.gt(0)) {
            remainingWorkCash.set(target.id, round2(avail.minus(take)));
            detached.allocations.set(
              target.id,
              round2((detached.allocations.get(target.id) ?? money(0)).plus(take)),
            );
            left = round2(left.minus(take));
          }
        }
        detached.sources.push({ cn: source, amount, cash: totalCash, due });
        feeBudget = round2(feeBudget.minus(totalCash));
      }
    }
  }
  const zeroCodFeeOffsets: Array<{
    cn: typeof deliveryConsignments.$inferSelect;
    amount: Decimal;
    cash: Decimal;
    due: Decimal;
  }> = [];
  const detachedSourceIds = new Set(
    detached.sources.map((source) => Number(source.cn.id)),
  );
  for (const zCn of zeroCodFeeConsignments) {
    const zId = Number(zCn.id);
    if (detachedSourceIds.has(zId) || offsets.has(zId) || batchFeeCandidates.has(zId)) continue;
    const due = await verifiedLedgerFeeDue(tx, {
      id: zId,
      partyId: Number(zCn.partyId),
      branchId: Number(zCn.branchId),
    });
    if (due.lte(0)) continue;
    const zInv =
      zCn.invoiceId == null
        ? undefined
        : (
            await tx
              .select({
                total: invoices.total,
                returnedTotal: invoices.returnedTotal,
              })
              .from(invoices)
              .where(eq(invoices.id, Number(zCn.invoiceId)))
              .for("share")
              .limit(1)
          )[0];
    const zOrderTotal = zInv
      ? Decimal.max(0, money(zInv.total).minus(money(zInv.returnedTotal ?? "0")))
      : money(0);
    const quotedCash = quoteForCn(zCn, due, zOrderTotal);
    fullFeesTotal = round2(fullFeesTotal.plus(quotedCash));
    totalBatchFeeDue = round2(totalBatchFeeDue.plus(due));
    batchFeeCandidates.set(zId, { cn: zCn, due, orderTotal: zOrderTotal });
    if (!shouldAutoWithhold) continue;
    const batchAvailable = round2(
      work.reduce(
        (sum, item) => sum.plus(remainingWorkCash.get(item.id) ?? 0),
        money(0),
      ),
    );
    const cap = Decimal.min(batchAvailable, feeBudget);
    if (!canWithholdFeeWithinCapacity(due, quotedCash, cap)) {
      if (quotedCash.lt(due) && quotedCash.gt(cap)) {
        deferredCommissionCashTotal = round2(deferredCommissionCashTotal.plus(quotedCash));
      }
      continue;
    }
    const totalCash = Decimal.min(quotedCash, cap);
    const amount = quotedCash.lt(due) ? due : totalCash;
    if (amount.lte(0)) continue;
    let left = totalCash;
    for (const target of work) {
      if (left.lte(0)) break;
      const avail = remainingWorkCash.get(target.id) ?? money(0);
      const take = Decimal.min(left, avail);
      if (take.gt(0)) {
        remainingWorkCash.set(target.id, round2(avail.minus(take)));
        detached.allocations.set(
          target.id,
          round2((detached.allocations.get(target.id) ?? money(0)).plus(take)),
        );
        left = round2(left.minus(take));
      }
    }
    zeroCodFeeOffsets.push({ cn: zCn, amount, cash: totalCash, due });
    feeBudget = round2(feeBudget.minus(totalCash));
  }
  const zeroCodFeeTotal = round2(
    zeroCodFeeOffsets.reduce((sum, z) => sum.plus(z.cash), money(0)),
  );
  const detachedTotal = round2(detached.sources.reduce((sum, source) => sum.plus(source.cash), money(0)));
  if (Array.from(detached.allocations).some(([id, amount]) => {
    const row = work.find((item) => item.id === id);
    return !row || amount.gt(row.collected.minus(offsets.get(id)?.cash ?? 0));
  })) {
    throw new TRPCError({ code: "PRECONDITION_FAILED", message: appErrorMessage({
      what: "تعذر حسم أجرة الشحنة", why: "تخصيص أجور الشحنات تجاوز نقد الفواتير المحددة",
      doThis: "راجع مبالغ الفواتير المحددة في هذه الدفعة ثم أعد المحاولة",
    }) });
  }
  feesTotal = round2(feesTotal.plus(detachedTotal).plus(zeroCodFeeTotal));
  const isCompanyStatementRemit = input.companyStatement != null;
  const maxPermissibleDeclaredDeduction = Decimal.max(
    collectedTotal,
    fullFeesTotal,
    totalBatchFeeDue,
  );
  if (
    !isCompanyStatementRemit &&
    declaredDeduction.gt(maxPermissibleDeclaredDeduction)
  ) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "تعذر تسجيل استقطاع الكشف",
        why: `استقطاع الكشف (${declaredDeduction.toFixed(2)}) يتجاوز المُحصَّل (${collectedTotal.toFixed(2)}) وإجمالي أجور الشحنات (${Decimal.max(fullFeesTotal, totalBatchFeeDue).toFixed(2)})`,
        doThis: "راجع إجمالي الحسم في كشف جهة التوصيل ثم أعد المحاولة",
      }),
    });
  }
  if (
    deferredCommissionCashTotal.gt(0) &&
    hasExplicitDeduction &&
    declaredDeduction.gt(feesTotal) &&
    declaredDeduction.lt(fullFeesTotal)
  ) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: appErrorMessage({
        what: "تعذر تجزئة عمولة التوصيل المقطوعة",
        why: `استقطاع الكشف (${declaredDeduction.toFixed(2)} د.ع) يجزّئ عمولة التوصيل المقطوعة غير القابلة للتجزئة (إجمالي العمولات ${fullFeesTotal.toFixed(2)} د.ع)`,
        doThis: "أدخل كامل مبلغ عمولة التوصيل في حقل الاستقطاع أو أدخل 0 لتأجيل صرف العمولة بسند مستقل",
      }),
    });
  }
  const extraDeclaredExpense = round2(
    Decimal.max(0, declaredDeduction.minus(fullFeesTotal)),
  );
  const uncoveredCodCapShortfall = round2(
    Decimal.max(
      0,
      fullFeesTotal.minus(deferredCommissionCashTotal).minus(collectedTotal),
    ),
  );
  const expectedWithheldFees = round2(
    Decimal.max(
      0,
      fullFeesTotal
        .minus(deferredCommissionCashTotal)
        .minus(uncoveredCodCapShortfall),
    ),
  );
  if (input.requireFullShipment && extraDeclaredExpense.gt(0)) {
    const isContinuationBatch = input.companyStatement?.isContinuation === true;
    const hasExtraNote = Boolean(input.companyStatement?.notes?.trim());
    let hasUnselectedOpenShopFee = false;
    if (isCompanyStatementRemit && !isContinuationBatch && !hasExtraNote) {
      const selectedIds = new Set<number>([
        ...work.map((w) => Number(w.id)),
        ...(input.companyStatement?.statementLines ?? []).map((l) => Number(l.consignmentId)),
      ]);
      const otherShopRows = await tx
        .select({ id: deliveryConsignments.id, deliveryFee: deliveryConsignments.deliveryFee })
        .from(deliveryConsignments)
        .where(
          and(
            eq(deliveryConsignments.partyId, input.partyId),
            eq(deliveryConsignments.branchId, input.branchId),
            eq(deliveryConsignments.feeCollection, "SHOP"),
            isNull(deliveryConsignments.feeSettledAt),
            sql`${deliveryConsignments.status} NOT IN ('CANCELLED', 'WRITTEN_OFF')`,
            sql`${deliveryConsignments.deliveryFee} > 0`,
          ),
        )
        .for("share");
      hasUnselectedOpenShopFee = otherShopRows.some(
        (r) => !selectedIds.has(Number(r.id)) && money(r.deliveryFee).gt(0),
      );
    }
    const unexplainedOverProvenFees = fullFeesTotal.gt(0) && !hasExtraNote;
    if (!isCompanyStatementRemit || isContinuationBatch || unexplainedOverProvenFees || hasUnselectedOpenShopFee) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "تعذر تسجيل استقطاع الكشف",
          why: `استقطاع ${extraDeclaredExpense.toFixed(2)} د.ع لا يقابله أجر مثبت على شحنات هذه الدفعة`,
          doThis:
            hasUnselectedOpenShopFee || unexplainedOverProvenFees
              ? "أدخل أجور الشحنات المحددة في هذه الدفعة فقط، أو سجّل سبب الاستقطاع الإضافي في الملاحظات لمنع تكرار أو تضخيم حسم الأجور"
              : "أدخل أجور الشحنات المحددة في هذه الدفعة فقط، وراجع أي فرق مستقل مع المحاسب",
        }),
      });
    }
  }
  if (
    input.requireFullShipment &&
    shouldAutoWithhold &&
    !feesTotal.eq(expectedWithheldFees)
  ) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: appErrorMessage({
        what: "تعذر تسوية أجور الشحنات المحددة",
        why: `الأجور المستحقة لهذه الدفعة ${expectedWithheldFees.toFixed(2)} د.ع ولا يمكن حسمها جزئياً`,
        doThis: "طابق أجور هذه الدفعة كاملة أو سوّ الأجرة من مسارها المستقل قبل التوريد",
      }),
    });
  }
  const remainingCodAfterFees = round2(
    Decimal.max(0, collectedTotal.minus(feesTotal)),
  );
  if (!isCompanyStatementRemit && extraDeclaredExpense.gt(remainingCodAfterFees)) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "تعذر تسجيل استقطاع الكشف",
        why: `الاستقطاع الإضافي فوق أجور الشحنات (${extraDeclaredExpense.toFixed(2)} د.ع) يتجاوز الحصيلة المتبقية بعد الأجور (${remainingCodAfterFees.toFixed(2)} د.ع)`,
        doThis: "راجع إجمالي الحسم في كشف جهة التوصيل ثم أعد المحاولة",
      }),
    });
  }
  const uncoveredExtraExpense = isCompanyStatementRemit
    ? round2(Decimal.max(0, extraDeclaredExpense.minus(remainingCodAfterFees)))
    : money(0);
  const deductionsTotal = Decimal.min(
    extraDeclaredExpense,
    remainingCodAfterFees,
  );
  const totalLedgerFeeOffset = round2(
    Array.from(offsets.values()).reduce((s, o) => s.plus(o.amount), money(0))
      .plus(detached.sources.reduce((s, o) => s.plus(o.amount), money(0)))
      .plus(zeroCodFeeOffsets.reduce((s, o) => s.plus(o.amount), money(0))),
  );
  uncoveredSimpleFeeShortfall = round2(
    Decimal.max(
      0,
      fullFeesTotal.minus(feesTotal).minus(deferredCommissionCashTotal),
    ),
  );
  const unwithheldFeesTotal = round2(
    uncoveredSimpleFeeShortfall.plus(deferredCommissionCashTotal),
  );
  let unpaidFeesRemaining = round2(Decimal.max(0, totalBatchFeeDue.minus(totalLedgerFeeOffset)));
  const totalWithheld = feesTotal.plus(deductionsTotal);
  const netRemitted = round2(
    collectedTotal.minus(feesTotal).minus(deductionsTotal),
  );
  const countedCash =
    input.payments && input.payments.length > 0
      ? tenderPlan.grandTotal
      : round2(money(input.countedCash));
  if (countedCash.lt(0)) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "المبلغ المستلم لا يمكن أن يكون سالباً",
        why: `النقد المعدود لا يمكن أن يكون سالباً (${countedCash.toFixed(2)})`,
        doThis: "أدخل المبلغ الفعلي المستلم (0 أو أكبر)",
      }),
    });
  }

  let overpayAmount = money(0);
  let overpayCustomerId: number | null = null;
  let overpayInvoiceId: number | null = null;
  if (input.customerOverpayCredit != null) {
    overpayAmount = round2(money(input.customerOverpayCredit.amount));
    if (overpayAmount.lte(0)) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعذر تسجيل فائض العميل",
          why: `مبلغ فائض العميل (${overpayAmount.toFixed(2)}) يجب أن يكون أكبر من صفر`,
          doThis: "أدخل مبلغ الفائض الموجب الفعلي الذي أرسله العميل مع المندوب",
        }),
      });
    }
    const targetInvId = Number(input.customerOverpayCredit.invoiceId);
    const targetCustId = Number(input.customerOverpayCredit.customerId);
    if (!work.some((w) => w.invoiceId === targetInvId)) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعذر ربط فائض العميل بفاتورة خارج التوريد",
          why: `الفاتورة #${targetInvId} ليست ضمن أسطر هذا التوريد`,
          doThis: "اختر فاتورة العميل المشمولة في نفس دفعة التوريد لقيد الفائض في حسابه",
        }),
      });
    }
    const [overpayInv] = await tx
      .select({
        id: invoices.id,
        branchId: invoices.branchId,
        customerId: invoices.customerId,
      })
      .from(invoices)
      .where(eq(invoices.id, targetInvId))
      .for("share")
      .limit(1);
    if (
      !overpayInv ||
      overpayInv.customerId == null ||
      Number(overpayInv.customerId) !== targetCustId ||
      Number(overpayInv.branchId) !== Number(input.branchId)
    ) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "تعذر قيد الفائض لحساب العميل",
          why: "الفاتورة لا ترتبط بعميل مسجل مطابق في نفس الفرع (فائض الذمة متاح للعملاء المسجلين فقط)",
          doThis: "تأكد من ربط الفاتورة بالعميل المسجل، أو ردّ الفائض النقدي مباشرةً للعميل",
        }),
      });
    }
    overpayCustomerId = targetCustId;
    overpayInvoiceId = targetInvId;
  }

  const expectedFromCourier = round2(netRemitted.plus(overpayAmount));
  let cashRoundingDiff = money(0);
  const rawTenderDiff = round2(expectedFromCourier.minus(countedCash));
  const remitCashBeforeRounding = Decimal.max(
    0,
    round2(tenderPlan.cashTotal.minus(overpayAmount)),
  );
  if (
    input.allowCashRounding === true &&
    tenderPlan.cashTotal.gt(0) &&
    !rawTenderDiff.isZero() &&
    rawTenderDiff.abs().lte(250) &&
    (rawTenderDiff.gt(0) || remitCashBeforeRounding.gte(rawTenderDiff.abs()))
  ) {
    cashRoundingDiff = rawTenderDiff;
  }
  const effectiveTendered = round2(countedCash.plus(cashRoundingDiff));

  let shortfallTotal = new Decimal(0);
  let status: "BALANCED" | "SHORT" = "BALANCED";
  let shortfallReason: ShortfallReason | null = null;
  if (effectiveTendered.gt(expectedFromCourier)) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: appErrorMessage({
        what: "تعذّر تسجيل التوريد — النقد المعدود يزيد على الصافي المتوقَّع",
        why: `المستلم ${countedCash.toFixed(2)} والصافي المتوقَّع ${expectedFromCourier.toFixed(2)} — الزيادة ${effectiveTendered.minus(expectedFromCourier).toFixed(2)} د.ع لا مصدر لها في هذه الأسطر`,
        doThis: `سجّل ${expectedFromCourier.toFixed(2)} في هذا التوريد، أو فعّل «قيد فائض للعميل المسجل» إن كان الزبون أرسل فرق الفكة رصيداً له`,
      }),
    });
  } else if (effectiveTendered.lt(expectedFromCourier)) {
    shortfallTotal = round2(expectedFromCourier.minus(effectiveTendered));
    const reason = input.shortfall?.reason;
    if (!reason || !isShortfallReason(reason)) {
      // ⚠️ «لا يطابق صافي التوريد» عبارةٌ متعاقَدٌ عليها (deliveryFlow · deliverySettlementGuards).
      const choices = SHORTFALL_REASONS.map(
        (r) => SHORTFALL_REASON_LABEL_AR[r],
      ).join(" · ");
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: `النقد المعدود (${countedCash.toFixed(2)}) لا يطابق صافي التوريد المتوقع (${expectedFromCourier.toFixed(2)})`,
          why: `يوجد فرق ناقص قدره ${shortfallTotal.toFixed(2)} د.ع عن صافي التوريد المطلوب`,
          doThis: `راجع مبالغ الإرساليات والأجور قبل التأكيد — أو صنّف سبب العجز (${choices}) ليُقيَّد ذمّةً على الجهة`,
        }),
      });
    }
    shortfallReason = reason;
    status = "SHORT";
  }
  if (overpayAmount.gt(tenderPlan.grandTotal)) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "مبلغ فائض العميل يتجاوز إجمالي المبلغ المورّد فعلياً",
        why: `فائض العميل المصرّح به (${overpayAmount.toFixed(2)} د.ع) أكبر من مجموع النقدي والبطاقة المسلّم فعلياً (${tenderPlan.grandTotal.toFixed(2)} د.ع)`,
        doThis:
          "أدخل مبلغ التوريد الفعلي الكامل شاملاً الفائض أو خفّض مبلغ الفائض المصرّح به ليطابق المقبوض فعلياً",
      }),
    });
  }
  const overpayFromCash = Decimal.min(overpayAmount, tenderPlan.cashTotal);
  const overpayFromCard = round2(overpayAmount.minus(overpayFromCash));
  const remitNetCash = round2(tenderPlan.cashTotal.minus(overpayFromCash));
  const remitNetCard = round2(tenderPlan.cardTotal.minus(overpayFromCard));
  const downwardRounding = Decimal.max(0, cashRoundingDiff);
  const upwardRounding = Decimal.max(0, cashRoundingDiff.neg());
  const clearWithheldViaCash =
    cashBucket != null && (remitNetCash.gt(0) || remitNetCard.isZero());
  const feeWithholdingMethod: "CASH" | "CARD" = clearWithheldViaCash
    ? "CASH"
    : "CARD";
  // النقدُ الذي يدخل الدرج فعلاً لمقاصة التوريد (شاملاً فرق التقريب السالب ومقابل المقاصة النقدية عند الدفع النقدي).
  const cashIn =
    cashBucket != null
      ? round2(
          Decimal.max(
            0,
            remitNetCash
              .minus(upwardRounding)
              .plus(downwardRounding)
              .plus(clearWithheldViaCash ? totalWithheld : 0),
          ),
        )
      : money(0);

  // درج المُستلِم (RECEPTION افتراضياً): صافي النقد (collected − fee) يدخله فعلياً.
  const remittanceNumber = await nextRemittanceNumber(tx, input.branchId);

  // Slice H (٢٩/٨/٢٦) — عمولة المندوب: إن كانت للجهة قاعدةٌ فعّالة، تُحسَب بحسبها لكل الأسطر
  // المشمولة بهذا التوريد وتُخزَّن على السجلّ. **حاليّاً informational فقط** — لا تُغيّر التدفّق
  // النقديّ (feesTotal + مسار payPartyDeliveryFees القائم بلا مساس). المدير يرى الرقم في تسوية
  // المندوب ويقارنه بالأجرة الفعلية قبل أيّ ضبطٍ يدويّ. القيدُ التلقائيّ الكاملُ يأتي في مرحلةٍ
  // لاحقة بعد اطلاع المالك على أرقامٍ حقيقيّةٍ من ميدانه.
  let courierCommissionAmount: Decimal | null = null;
  try {
    const { previewCommission } = await import("./commissionRules");
    const commissionItems: Array<{
      cn: typeof deliveryConsignments.$inferSelect;
      fee: Decimal;
      orderTotal: Decimal;
    }> = [];
    const seenCommissionCnIds = new Set<number>();
    const pushCommissionCandidate = (
      cn: typeof deliveryConsignments.$inferSelect,
      fee: Decimal,
      orderTotal: Decimal,
    ) => {
      const id = Number(cn.id);
      if (seenCommissionCnIds.has(id)) return;
      if (
        cn.feeCollection !== "SHOP" ||
        cn.sourceType === "AFTERCARE_EXECUTION" ||
        cn.sourceType === "FULFILLMENT_REQUEST" ||
        cn.invoiceId == null
      ) {
        return;
      }
      seenCommissionCnIds.add(id);
      commissionItems.push({ cn, fee, orderTotal });
    };
    for (const w of work) {
      pushCommissionCandidate(
        w.cn,
        offsets.get(w.id)?.due ?? money(w.cn.deliveryFee ?? "0"),
        w.orderTotal,
      );
    }
    for (const s of detached.sources) {
      const candidate = batchFeeCandidates.get(Number(s.cn.id));
      pushCommissionCandidate(
        s.cn,
        s.due,
        candidate?.orderTotal ?? money(0),
      );
    }
    for (const z of zeroCodFeeOffsets) {
      const candidate = batchFeeCandidates.get(Number(z.cn.id));
      pushCommissionCandidate(
        z.cn,
        z.due,
        candidate?.orderTotal ?? money(0),
      );
    }
    const perLineQuotes = await Promise.all(
      commissionItems.map(async (item) => {
        const quote = await previewCommission(
          tx as never,
          Number(input.partyId),
          item.fee.toNumber(),
          item.orderTotal.toNumber(),
          {
            branchId: Number(item.cn.branchId),
            deliveryDate: item.cn.courierDeliveredAt ?? item.cn.dispatchedAt,
          },
        );
        if (!quote) return null;
        return Decimal.min(round2(money(quote.commission)), item.fee);
      }),
    );
    const validQuotes = perLineQuotes.filter(
      (q): q is Decimal => q != null,
    );
    if (validQuotes.length > 0) {
      const total = validQuotes.reduce(
        (sum, q) => sum.plus(q),
        new Decimal(0),
      );
      courierCommissionAmount = round2(total);
    }
  } catch {
    // فشل معاينة العمولة لا يُبطل التوريد — informational فقط.
    courierCommissionAmount = null;
  }

  if (party.useCommissionForSettlement === true) {
    const isShopCommissionEligible = (cn: {
      feeCollection?: string | null;
      sourceType?: string | null;
      invoiceId?: number | null;
    }) =>
      cn.feeCollection === "SHOP" &&
      cn.sourceType !== "AFTERCARE_EXECUTION" &&
      cn.sourceType !== "FULFILLMENT_REQUEST" &&
      cn.invoiceId != null;
    let shopCommissionWithheldTotal = money(0);
    let hasShopCommissionOffset = false;
    for (const w of work) {
      const off = offsets.get(w.id);
      if (off && isShopCommissionEligible(w.cn)) {
        hasShopCommissionOffset = true;
        shopCommissionWithheldTotal = round2(
          shopCommissionWithheldTotal.plus(off.totalCash),
        );
      }
    }
    for (const s of detached.sources) {
      if (isShopCommissionEligible(s.cn)) {
        hasShopCommissionOffset = true;
        shopCommissionWithheldTotal = round2(
          shopCommissionWithheldTotal.plus(s.cash),
        );
      }
    }
    for (const z of zeroCodFeeOffsets) {
      if (isShopCommissionEligible(z.cn)) {
        hasShopCommissionOffset = true;
        shopCommissionWithheldTotal = round2(
          shopCommissionWithheldTotal.plus(z.cash),
        );
      }
    }
    if (hasShopCommissionOffset) {
      courierCommissionAmount = shopCommissionWithheldTotal;
    }
  }
  const rmRes = await tx.insert(deliveryRemittances).values({
    remittanceNumber,
    branchId: input.branchId,
    partyId: input.partyId,
    shiftId,
    collectedTotal: toDbMoney(collectedTotal),
    feesTotal: toDbMoney(feesTotal),
    courierCommissionAmount:
      courierCommissionAmount != null
        ? toDbMoney(courierCommissionAmount)
        : null,
    netRemitted: toDbMoney(netRemitted),
    shortfallTotal: toDbMoney(shortfallTotal),
    status,
    receivedBy: actor.userId,
    // كشف شركة التوصيل (١٩/٨) — مستند الشركة الذي قاد التسوية. القيد الفريد
    // (partyId, companyStatementNumber) يجعل إعادةَ إدخال الكشف ترتدّ بدل مضاعفة القيود.
    companyStatementNumber:
      input.companyStatement?.storeOriginalNumber === false ? null : input.companyStatement?.statementNumber?.trim() || null,
    statementDate: input.companyStatement?.statementDate
      ? new Date(input.companyStatement.statementDate)
      : null,
    statementAttachmentUrl:
      input.companyStatement?.attachmentUrl?.trim() || null,
    deductionsTotal: toDbMoney(deductionsTotal),
    notes:
      [
        input.companyStatement?.notes?.trim() || null,
        shortfallReason
          ? `عجز توريد ${shortfallTotal.toFixed(2)} — ${SHORTFALL_REASON_LABEL_AR[shortfallReason]}${input.shortfall?.notes?.trim() ? `: ${input.shortfall.notes.trim()}` : ""}`
          : null,
      ]
        .filter(Boolean)
        .join(" | ") || null,
  });
  const remittanceId = extractInsertId(rmRes);

  // إجمالي IN وOUT الحسم مستندان مترابطان للتصفية؛ صافي نقدهما هو المعدود فعلاً.
  // الأجرة تسوّي التزاماً سابقاً، والاستقطاع الإضافي وحده مصروف جديد.
  let receiptInId: number | null = null;
  let receiptOutId: number | null = null;
  if (cashIn.gt(0) && cashBucket != null) {
    const rIn = await tx.insert(receipts).values({
      branchId: input.branchId,
      shiftId,
      direction: "IN",
      amount: toDbMoney(cashIn),
      paymentMethod: "CASH",
      cashBucket,
      status: "COMPLETED",
      referenceNumber: remittanceNumber,
      partyType: "OTHER",
      description: `توريد تحصيلات مندوب ${remittanceNumber}`,
      createdBy: actor.userId,
    });
    receiptInId = extractInsertId(rIn);
  }
  const cardReceiptIds = await insertAndConsumeCardReceiptsTx(tx, {
    branchId: input.branchId,
    shiftId,
    referenceNumber: remittanceNumber,
    description: `توريد تحصيلات مندوب ${remittanceNumber}`,
    lockedCardAttempts,
    actor,
    deliveryCollection: {
      kind: "REMITTANCE",
      partyId: input.partyId,
      remittanceId,
    },
  });
  if (receiptInId == null && cardReceiptIds.length > 0) {
    receiptInId = cardReceiptIds[0]!;
  }

  if (upwardRounding.gt(0) && cashBucket != null) {
    const rRoundIn = await tx.insert(receipts).values({
      branchId: input.branchId,
      shiftId,
      direction: "IN",
      amount: toDbMoney(upwardRounding),
      paymentMethod: "CASH",
      cashBucket,
      status: "COMPLETED",
      referenceNumber: `${remittanceNumber}-RND`,
      partyType: "OTHER",
      description: `فرق تقريب نقدي موجب لتوريد ${remittanceNumber}`,
      createdBy: actor.userId,
    });
    const roundInAsset = paymentAccountRole("CASH", cashBucket, "IN");
    const roundInSrc = {
      roleDebits: { [roundInAsset]: upwardRounding },
      roleCredits: { ROUNDING_DIFF: upwardRounding },
    };
    await postEntry(tx, {
      entryType: "PAYMENT_IN",
      dedupeKey: `DLV-REMIT-ROUNDING-UP:${remittanceId}`,
      branchId: input.branchId,
      receiptId: extractInsertId(rRoundIn),
      deliveryPartyId: input.partyId,
      amount: upwardRounding,
      notes: `فرق تقريب نقدي لتوريد ${remittanceNumber}`,
      postingIntent: createPostingIntent(
        "PAYMENT_IN_OTHER",
        "PAYMENT_IN",
        [
          debitLine(roundInAsset, upwardRounding),
          creditLine("ROUNDING_DIFF", upwardRounding),
        ],
        roundInSrc,
      ),
      postingSourceComponents: roundInSrc,
    });
  }

  if (downwardRounding.gt(0) && cashBucket != null) {
    if (cashBucket === "TREASURY")
      assertTreasuryOutException("DELIVERY_REMITTANCE_CLEARING");
    await assertCashOutAvailable(tx, {
      branchId: input.branchId,
      cashBucket,
      shiftId,
      amount: downwardRounding,
      operation: "فرق تقريب نقدي عراقي في توريد المندوب",
    });
    const rRoundOut = await tx.insert(receipts).values({
      branchId: input.branchId,
      shiftId,
      direction: "OUT",
      amount: toDbMoney(downwardRounding),
      paymentMethod: "CASH",
      cashBucket,
      status: "COMPLETED",
      referenceNumber: `${remittanceNumber}-RND`,
      partyType: "OTHER",
      description: `فرق تقريب نقدي لتوريد ${remittanceNumber}`,
      createdBy: actor.userId,
    });
    const roundOutAsset = paymentAccountRole("CASH", cashBucket, "OUT");
    const roundOutSrc = {
      roleDebits: { ROUNDING_DIFF: downwardRounding },
      roleCredits: { [roundOutAsset]: downwardRounding },
    };
    await postEntry(tx, {
      entryType: "PAYMENT_OUT",
      dedupeKey: `DLV-REMIT-ROUNDING-DOWN:${remittanceId}`,
      branchId: input.branchId,
      receiptId: extractInsertId(rRoundOut),
      deliveryPartyId: input.partyId,
      amount: downwardRounding,
      cost: downwardRounding,
      notes: `فرق تقريب نقدي لتوريد ${remittanceNumber}`,
      postingIntent: createPostingIntent(
        "PAYMENT_OUT_EXPENSE",
        "PAYMENT_OUT",
        [
          debitLine("ROUNDING_DIFF", downwardRounding),
          creditLine(roundOutAsset, downwardRounding),
        ],
        roundOutSrc,
      ),
      postingSourceComponents: roundOutSrc,
    });
  }

  if (overpayAmount.gt(0) && overpayCustomerId != null) {
    if (overpayFromCash.gt(0) && cashBucket != null) {
      const rOvCash = await tx.insert(receipts).values({
        branchId: input.branchId,
        shiftId,
        direction: "IN",
        amount: toDbMoney(overpayFromCash),
        paymentMethod: "CASH",
        cashBucket,
        status: "COMPLETED",
        referenceNumber: `CUST-OVERPAY-${remittanceNumber}`,
        partyType: "CUSTOMER",
        partyId: overpayCustomerId,
        description: `فائض مرسل من العميل مع المندوب (فاتورة #${overpayInvoiceId}) — ${remittanceNumber}`,
        createdBy: actor.userId,
      });
      const ovCashAsset = paymentAccountRole("CASH", cashBucket, "IN");
      const ovCashSrc = {
        roleDebits: { [ovCashAsset]: overpayFromCash },
        roleCredits: { AR: overpayFromCash },
      };
      await postEntry(tx, {
        entryType: "PAYMENT_IN",
        dedupeKey: `PAYMENT_IN:CUST_OVERPAY:CASH:${remittanceId}`,
        branchId: input.branchId,
        receiptId: extractInsertId(rOvCash),
        customerId: overpayCustomerId,
        deliveryPartyId: input.partyId,
        amount: overpayFromCash,
        notes: `رصيد فائض للعميل ضمن ${remittanceNumber}`,
        postingIntent: createPostingIntent(
          "PAYMENT_IN_CUSTOMER",
          "PAYMENT_IN",
          [
            debitLine(ovCashAsset, overpayFromCash),
            creditLine("AR", overpayFromCash),
          ],
          ovCashSrc,
        ),
        postingSourceComponents: ovCashSrc,
      });
    }
    if (overpayFromCard.gt(0)) {
      const ovCardSrc = {
        roleDebits: { CARD_BANK: overpayFromCard },
        roleCredits: { AR: overpayFromCard },
      };
      await postEntry(tx, {
        entryType: "PAYMENT_IN",
        dedupeKey: `PAYMENT_IN:CUST_OVERPAY:CARD:${remittanceId}`,
        branchId: input.branchId,
        receiptId: cardReceiptIds[0] ?? receiptInId,
        customerId: overpayCustomerId,
        deliveryPartyId: input.partyId,
        amount: overpayFromCard,
        notes: `رصيد فائض للعميل بالبطاقة ضمن ${remittanceNumber}`,
        postingIntent: createPostingIntent(
          "PAYMENT_IN_CUSTOMER",
          "PAYMENT_IN",
          [
            debitLine("CARD_BANK", overpayFromCard),
            creditLine("AR", overpayFromCard),
          ],
          ovCardSrc,
        ),
        postingSourceComponents: ovCardSrc,
      });
    }
    await adjustCustomerBalance(tx, overpayCustomerId, overpayAmount.neg());
  }

  // استقطاعُ الشركة / مقاصة الأجور: عند وجود شطر نقدي يُثبت بإيصال OUT نقدي، وعند الدفع بالبطاقة 100% يُقاص دفترياً على حساب البطاقة دون لمس الدرج.
  if (totalWithheld.gt(0)) {
    let deductionReceiptId: number | null = null;
    if (clearWithheldViaCash && cashBucket != null) {
      if (cashBucket === "TREASURY")
        assertTreasuryOutException("DELIVERY_REMITTANCE_CLEARING");
      await assertCashOutAvailable(tx, {
        branchId: input.branchId,
        cashBucket,
        shiftId,
        amount: totalWithheld,
        operation: "استقطاع أجور التوصيل من صافي التوريد",
      });
      const rDed = await tx.insert(receipts).values({
        branchId: input.branchId,
        shiftId,
        direction: "OUT",
        amount: toDbMoney(totalWithheld),
        paymentMethod: "CASH",
        cashBucket,
        status: "COMPLETED",
        referenceNumber: remittanceNumber,
        partyType: "OTHER",
        description: `حسم أجور واستقطاع جهة التوصيل — ${input.companyStatement?.statementNumber?.trim() ?? remittanceNumber}`,
        createdBy: actor.userId,
      });
      deductionReceiptId = extractInsertId(rDed);
      receiptOutId = deductionReceiptId;
    }
    if (deductionsTotal.gt(0)) {
      const assetRole = paymentAccountRole(
        feeWithholdingMethod,
        clearWithheldViaCash ? cashBucket : null,
        "OUT",
      );
      const src = {
        roleDebits: { DELIVERY_EXPENSE: deductionsTotal },
        roleCredits: { [assetRole]: deductionsTotal },
      };
      await postEntry(tx, {
        entryType: "PAYMENT_OUT",
        dedupeKey: `DLV-STMT-DEDUCTION:${remittanceId}`,
        branchId: input.branchId,
        receiptId: deductionReceiptId,
        deliveryPartyId: input.partyId,
        amount: deductionsTotal,
        cost: deductionsTotal,
        paymentMethod: feeWithholdingMethod,
        notes: `استقطاع كشف شركة التوصيل ${remittanceNumber}`,
        postingIntent: createPostingIntent(
          "PAYMENT_OUT_EXPENSE",
          "PAYMENT_OUT",
          [
            debitLine("DELIVERY_EXPENSE", deductionsTotal),
            creditLine(assetRole, deductionsTotal),
          ],
          src,
        ),
        postingSourceComponents: src,
      });
    }
  }
  await tx
    .update(deliveryRemittances)
    .set({ receiptInId, receiptOutId })
    .where(eq(deliveryRemittances.id, remittanceId));

  // المرور ٢: تطبيق لكل إرسالية.
  const afterFees = work.map((w) =>
    w.collected.minus(offsets.get(w.id)?.cash ?? 0).minus(detached.allocations.get(w.id) ?? 0),
  );
  const deductionByLine = allocateProportionally(deductionsTotal, afterFees);
  const netCourierFunds = round2(remitNetCash.plus(remitNetCard).plus(cashRoundingDiff));
  const netByLine = allocateProportionally(
    Decimal.max(0, netCourierFunds),
    afterFees.map((v, i) => v.minus(deductionByLine[i] ?? 0)),
  );
  const lineRemitTotals = work.map((w, i) =>
    (netByLine[i] ?? new Decimal(0))
      .plus(offsets.get(w.id)?.cash ?? 0)
      .plus(detached.allocations.get(w.id) ?? 0)
      .plus(deductionByLine[i] ?? 0),
  );
  const totalCashFloatCleared = round2(
    remitNetCash
      .minus(upwardRounding)
      .plus(downwardRounding)
      .plus(clearWithheldViaCash ? totalWithheld : 0),
  );
  const totalCardFloatCleared = round2(
    remitNetCard.plus(!clearWithheldViaCash ? totalWithheld : 0),
  );
  const cashFloatByLine = allocateProportionally(
    Decimal.max(0, totalCashFloatCleared),
    lineRemitTotals,
  );
  const cardFloatByLine = allocateProportionally(
    Decimal.max(0, totalCardFloatCleared),
    lineRemitTotals,
  );
  for (let i = 0; i < work.length; i += 1) {
    const w = work[i];
    const netCash = netByLine[i] ?? new Decimal(0);
    const remitCash = lineRemitTotals[i] ?? new Decimal(0);
    const lineCashFloat = cashFloatByLine[i] ?? new Decimal(0);
    const lineCardFloat = cardFloatByLine[i] ?? new Decimal(0);
    const newStatus = w.delivered ? "DELIVERED" : "PARTIAL";
    assertConsignmentStatusTransition(w.fromStatus, newStatus);
    await tx
      .update(deliveryConsignments)
      .set({
        collectedAmount: toDbMoney(w.newCollected),
        status: newStatus,
        moneyStatus: w.delivered ? "SETTLED" : "PARTIAL",
        remittanceId,
        settledAt: w.delivered ? new Date() : null,
      })
      .where(eq(deliveryConsignments.id, w.id));

    await tx.insert(deliveryRemittanceLines).values({
      remittanceId,
      consignmentId: w.id,
      grossApplied: toDbMoney(w.collected),
      feeOffset: toDbMoney((offsets.get(w.id)?.cash ?? money(0)).plus(detached.allocations.get(w.id) ?? 0)),
      // ما دخل الدرج من هذا السطر (يقلّ عن `grossApplied` بحصّته من عجز التوريد).
      cashReceived: toDbMoney(netCash),
      writtenOffAmount: "0.00",
    });
    await appendDeliveryLedgerEntry(tx, {
      eventKey: `CN:${w.id}:REMIT:${remittanceId}`,
      partyId: input.partyId,
      consignmentId: w.id,
      remittanceId,
      branchId: input.branchId,
      entryType: "COD_REMITTED",
      amount: toDbMoney(w.collected),
      actorUserId: actor.userId,
    });
    await appendDeliveryEvent(tx, {
      eventKey: `CN:${w.id}:MONEY:${remittanceId}`,
      consignmentId: w.id,
      eventType: w.delivered ? "MONEY_SETTLED" : "MONEY_PARTIAL",
      fromMoneyStatus: w.fromMoneyStatus,
      toMoneyStatus: w.delivered ? "SETTLED" : "PARTIAL",
      actorUserId: actor.userId,
      payload: { remittanceId, grossApplied: toDbMoney(w.collected) },
    });

    if (w.collected.gt(0)) {
      const inv =
        w.invoiceId == null
          ? undefined
          : (
              await tx
                .select({
                  id: invoices.id,
                  total: invoices.total,
                  paidAmount: invoices.paidAmount,
                  returnedTotal: invoices.returnedTotal,
                  customerId: invoices.customerId,
                })
                .from(invoices)
                .where(eq(invoices.id, w.invoiceId))
                .limit(1)
            )[0];
      // تسوية الفاتورة بالـCOD المُحصَّل كاملاً (PAYMENT_IN) — يربط إيصال IN الدفعة.
      if (w.invoiceCredit.gt(0))
        await postEntry(tx, {
          // dedupeKey بنيويّ (٩/٨): كان القيد الوحيد في مسارات التوصيل بلا مفتاح — محميّاً بمظلّة
          // idempotency التوريد وحدها؛ المفتاح يجعله محصَّناً بذاته كسائر قيود المنظومة.
          entryType: "PAYMENT_IN",
          dedupeKey: `PAYMENT_IN:REMIT:${w.id}:${remittanceId}`,
          postingIntent: deliveryCustomerCollectionIntent(w.invoiceCredit),
          branchId: input.branchId,
          invoiceId: w.invoiceId,
          receiptId: receiptInId,
          customerId: inv?.customerId != null ? Number(inv.customerId) : null,
          deliveryPartyId: input.partyId,
          amount: w.invoiceCredit,
          notes: `تسوية فاتورة قديمة ضمن ${remittanceNumber}`,
        });
      if (inv && w.invoiceCredit.gt(0)) {
        const newPaid = round2(money(inv.paidAmount).plus(w.invoiceCredit));
        await tx
          .update(invoices)
          .set({
            paidAmount: toDbMoney(newPaid),
            status: computeInvoiceStatus(
              String(inv.total),
              toDbMoney(newPaid),
              String(inv.returnedTotal ?? "0"),
            ),
            paymentDate: new Date(),
            paymentMethod: sql`COALESCE(${invoices.paymentMethod}, 'CASH')`,
          })
          .where(eq(invoices.id, inv.id));
        // ش٠ (٥/٨، V14): فاتورةٌ آجلة **بعميلٍ مسجَّل** أُسندت للتوصيل (dispatchInvoice يُبقي
        // customerId) — سدّد الزبون للمندوب فذمّته تنخفض بما حُصِّل، مرآةً حرفيةً لمسار المتجر
        // (courier.ts). كان التوريد يرفع paidAmount ولا يمسّ currentBalance إطلاقاً ⇒ ذمّةٌ
        // لا تُغلق أبداً وكشفٌ يطالب من سدّد. وينطبق الآن أيضاً على فواتير أوامر الشغل
        // المرسلة التي بقيت منسوبةً إلى عميلها بدلاً من قطع سلسلة الذمم.
        if (inv.customerId != null) {
          await adjustCustomerBalance(
            tx,
            Number(inv.customerId),
            w.invoiceCredit.neg(),
          );
        }
      }
      // خفض العهدة بالـCOD المُحصَّل كاملاً (الأجرة netting لا تَمسّ العهدة).
      await adjustDeliveryBalance(tx, input.partyId, w.collected.neg());
      // قيدُ تصفية العهدة بما دخل الدرج و/أو حساب البطاقة فعلاً من هذا السطر.
      if (lineCashFloat.gt(0) && cashBucket != null) {
        await postEntry(tx, {
          entryType: "DELIVERY_REMIT",
          dedupeKey: `DELIVERY_REMIT:${w.id}:${remittanceId}`,
          postingIntent: deliveryRemitIntent(lineCashFloat, cashBucket, "CASH"),
          postingSourceComponents: {
            roleDebits: {
              [paymentAccountRole("CASH", cashBucket, "IN")]: lineCashFloat,
            },
            roleCredits: { DELIVERY_FLOAT: lineCashFloat },
          },
          branchId: input.branchId,
          invoiceId: w.invoiceId,
          receiptId: receiptInId,
          deliveryPartyId: input.partyId,
          amount: lineCashFloat,
          paymentMethod: "CASH",
        });
      }
      if (lineCardFloat.gt(0)) {
        await postEntry(tx, {
          entryType: "DELIVERY_REMIT",
          dedupeKey: `DELIVERY_REMIT:CARD:${w.id}:${remittanceId}`,
          postingIntent: deliveryRemitIntent(lineCardFloat, null, "CARD"),
          postingSourceComponents: {
            roleDebits: { CARD_BANK: lineCardFloat },
            roleCredits: { DELIVERY_FLOAT: lineCardFloat },
          },
          branchId: input.branchId,
          invoiceId: w.invoiceId,
          receiptId: cardReceiptIds[0] ?? receiptInId,
          deliveryPartyId: input.partyId,
          amount: lineCardFloat,
          paymentMethod: "CARD",
        });
      }
    }
    const offset = offsets.get(w.id);
    const effectiveReceiptId = receiptInId ?? cardReceiptIds[0] ?? null;
    let assignedChargeRemitted = money(0);
    if (effectiveReceiptId != null && remitCash.gt(0)) {
      const chargeRemitted = await recordAssignedChargeRemittanceTx(
        tx,
        {
          consignmentId: w.id,
          receiptId: effectiveReceiptId,
          amount: toDbMoney(remitCash),
          eventKey: `REMIT:${remittanceId}:${w.id}`,
        },
        { userId: actor.userId, branchId: input.branchId, role: actor.role },
      );
      assignedChargeRemitted = money(chargeRemitted.allocatedAmount);
    }
    if (assignedChargeRemitted.isZero() && w.hasAssignedCharges) {
      const legacyChargeBudget = Decimal.max(0, w.collected.minus(w.invoiceCredit));
      if (legacyChargeBudget.gt(0)) {
        await settleLegacyRemittedChargesTx(
          tx,
          {
            consignmentId: w.id,
            partyId: input.partyId,
            branchId: input.branchId,
            receiptId: effectiveReceiptId,
            amount: toDbMoney(legacyChargeBudget),
            remittanceId,
          },
          { userId: actor.userId, branchId: input.branchId, role: actor.role },
        );
      }
    }
    if (offset) {
      await postFeePayment(
        tx,
        w.cn,
        offset.amount,
        offset.amount.eq(offset.due),
        receiptOutId,
        `REMIT:${remittanceId}`,
        actor,
        offset.totalCash,
        {
          cashBucket: clearWithheldViaCash ? cashBucket : null,
          remittanceId,
          paymentMethod: feeWithholdingMethod,
        },
      );
    }
  }

  for (const source of detached.sources) {
    await postFeePayment(
      tx,
      source.cn,
      source.amount,
      source.amount.eq(source.due),
      receiptOutId,
      `REMIT:${remittanceId}`,
      actor,
      source.cash,
      {
        cashBucket: clearWithheldViaCash ? cashBucket : null,
        remittanceId,
        paymentMethod: feeWithholdingMethod,
      },
    );
  }

  for (const zOff of zeroCodFeeOffsets) {
    await postFeePayment(
      tx,
      zOff.cn,
      zOff.amount,
      zOff.amount.eq(zOff.due),
      receiptOutId,
      `REMIT:${remittanceId}`,
      actor,
      zOff.cash,
      {
        cashBucket: clearWithheldViaCash ? cashBucket : null,
        remittanceId,
        paymentMethod: feeWithholdingMethod,
      },
    );
  }

  // م١ (PR-2) — عجزُ التوريد: عهدةُ الجهة ترتفع بمقداره (ذمّةٌ فوريّة بسببٍ مصنَّف)، ويبقى في
  // الدفتر الإلحاقيّ حدثاً مرتبطاً بمستند التوريد لا بطردٍ بعينه (التوريد مجمَّع). لا قيدَ
  // محاسبيّ وسيط: `DELIVERY_REMIT` قُيّد بالنقد الداخل فعلاً، فالعهدةُ المتبقّية = العجز حتماً.
  if (shortfallReason && shortfallTotal.gt(0)) {
    await adjustDeliveryBalance(tx, input.partyId, shortfallTotal);
    await appendDeliveryLedgerEntry(tx, {
      eventKey: `RM:${remittanceId}:SHORTFALL_ASSIGNED`,
      partyId: input.partyId,
      remittanceId,
      branchId: input.branchId,
      entryType: "SHORTFALL_ASSIGNED",
      amount: toDbMoney(shortfallTotal),
      shortfallReason,
      notes: `عجز توريد ${remittanceNumber} — ${SHORTFALL_REASON_LABEL_AR[shortfallReason]}`,
      actorUserId: actor.userId,
    });
  }

  let feeTopupReceiptId: number | null = null;
  let feeTopupPaid = money(0);
  if (uncoveredExtraExpense.gt(0)) {
    const shopWork = work.find((w) => w.cn.feeCollection === "SHOP");
    const nonCounterWork = work.find((w) => w.cn.feeCollection !== "COUNTER");
    const extraAnchorWork = shopWork ?? nonCounterWork;
    if (!extraAnchorWork) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "تعذّر قيد رصيد الأجور الإضافية المستحقة لجهة التوصيل",
          why: "لا توجد إرسالية قابلة لحمل استحقاق الأجرة الإضافية على المكتبة ضمن أسطر الكشف",
          doThis: "راجع طريقة تحمّل أجور شحنات الكشف أو سدّد الأجرة الإضافية بسند مصروف مستقل",
        }),
      });
    }
    const anchorId = Number(extraAnchorWork.cn.id);
    const prevAnchorFeeCollection = extraAnchorWork.cn.feeCollection;
    const prevAnchorFeeSettledAt = extraAnchorWork.cn.feeSettledAt;
    if (extraAnchorWork.cn.feeCollection !== "SHOP" || extraAnchorWork.cn.feeSettledAt != null) {
      await tx
        .update(deliveryConsignments)
        .set({ feeCollection: "SHOP", feeSettledAt: null })
        .where(eq(deliveryConsignments.id, anchorId));
      extraAnchorWork.cn = {
        ...extraAnchorWork.cn,
        feeCollection: "SHOP",
        feeSettledAt: null,
      };
    }
    await appendDeliveryLedgerEntry(tx, {
      eventKey: `CN:${anchorId}:FEE_EARNED:STMT_EXTRA:${remittanceId}`,
      partyId: input.partyId,
      consignmentId: anchorId,
      remittanceId,
      branchId: input.branchId,
      entryType: "FEE_EARNED",
      amount: toDbMoney(uncoveredExtraExpense),
      actorUserId: actor.userId,
      notes: `أجور توصيل إضافية مستحقة للشركة بموجب كشف ${input.companyStatement?.statementNumber?.trim() ?? remittanceNumber}`,
    });
    await postEntry(tx, {
      entryType: "DELIVERY_FEE",
      postingIntent: deliveryFeeAccrualIntent(uncoveredExtraExpense),
      dedupeKey: `DELIVERY_FEE_ACCRUAL:STMT_EXTRA:${anchorId}:${remittanceId}`,
      branchId: input.branchId,
      invoiceId: extraAnchorWork.invoiceId,
      deliveryPartyId: input.partyId,
      amount: uncoveredExtraExpense,
      cost: uncoveredExtraExpense,
      profit: uncoveredExtraExpense.neg(),
      notes: `استحقاق أجور إضافية لكشف شركة التوصيل ${input.companyStatement?.statementNumber?.trim() ?? remittanceNumber}`,
    });
    await appendDeliveryEvent(tx, {
      eventKey: `CN:${anchorId}:STMT_EXTRA_ACCRUED:${remittanceId}`,
      consignmentId: anchorId,
      eventType: "STATEMENT_EXTRA_FEE_ACCRUED",
      actorUserId: actor.userId,
      payload: {
        remittanceId,
        amount: toDbMoney(uncoveredExtraExpense),
        previousFeeCollection: prevAnchorFeeCollection,
        previousFeeSettledAt: prevAnchorFeeSettledAt
          ? prevAnchorFeeSettledAt.toISOString()
          : null,
      },
    });
    const existingCand = batchFeeCandidates.get(anchorId);
    batchFeeCandidates.set(anchorId, {
      cn: extraAnchorWork.cn,
      due: round2((existingCand?.due ?? money(0)).plus(uncoveredExtraExpense)),
      orderTotal: existingCand?.orderTotal ?? extraAnchorWork.orderTotal,
    });
    unpaidFeesRemaining = round2(unpaidFeesRemaining.plus(uncoveredExtraExpense));
  }
  if (
    input.settleFeesSeparately !== true &&
    input.payRemainingFeesFromShift === true &&
    unpaidFeesRemaining.gt(0) &&
    (shiftId == null || cashBucket !== "DRAWER")
  ) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: appErrorMessage({
        what: "تعذّر صرف فرق أجور التوصيل من درج الوردية",
        why: "لا توجد وردية نقدية مفتوحة مرتبطة بهذا الطلب لصرف فرق الأجور منها",
        doThis: "افتح وردية الاستقبال/الكاشير أو حدّد الوردية المستهدفة أولاً، أو أطفئ خيار الصرف الفوري لتسويتها لاحقاً",
      }),
    });
  }
  if (
    input.settleFeesSeparately !== true &&
    input.payRemainingFeesFromShift === true &&
    unpaidFeesRemaining.gt(0) &&
    shiftId != null &&
    cashBucket === "DRAWER"
  ) {
    const topupItems: Array<{
      cn: typeof deliveryConsignments.$inferSelect;
      due: Decimal;
      cash: Decimal;
    }> = [];
    for (const [, cand] of Array.from(batchFeeCandidates.entries())) {
      const remDue = await verifiedLedgerFeeDue(tx, {
        id: Number(cand.cn.id),
        partyId: Number(cand.cn.partyId),
        branchId: Number(cand.cn.branchId),
      });
      if (remDue.lte(0)) continue;
      const remCash = quoteForCn(cand.cn, remDue, cand.orderTotal);
      topupItems.push({ cn: cand.cn, due: remDue, cash: remCash });
    }
    const topupCashTotal = round2(
      topupItems.reduce((s, item) => s.plus(item.cash), money(0)),
    );
    if (topupCashTotal.gt(0)) {
      await assertCashOutAvailable(tx, {
        branchId: input.branchId,
        cashBucket: "DRAWER",
        shiftId,
        amount: topupCashTotal,
        operation: "صرف فرق أجور الشحنات المتبقي من درج الوردية",
      });
      const rTopup = await tx.insert(receipts).values({
        branchId: input.branchId,
        shiftId,
        direction: "OUT",
        amount: toDbMoney(topupCashTotal),
        paymentMethod: "CASH",
        cashBucket: "DRAWER",
        status: "COMPLETED",
        partyType: "OTHER",
        referenceNumber: `DLV-FEES-${input.partyId}`,
        description: `صرف فرق أجور توصيل متبقٍ بعد مقاصة ${remittanceNumber}`,
        createdBy: actor.userId,
      });
      feeTopupReceiptId = extractInsertId(rTopup);
      for (const item of topupItems) {
        const commOverride =
          party.useCommissionForSettlement === true &&
          item.cn.feeCollection !== "COUNTER" &&
          item.cash.lt(item.due)
            ? item.cash
            : null;
        await postFeePayment(
          tx,
          item.cn,
          item.due,
          true,
          feeTopupReceiptId,
          `REMIT_TOPUP:${remittanceId}:${feeTopupReceiptId}`,
          actor,
          commOverride,
        );
      }
      unpaidFeesRemaining = money(0);
      feeTopupPaid = topupCashTotal;
    }
  }

  for (const w of work) {
    if (w.invoiceId != null) {
      await syncInvoiceSadaqahInTx(tx, Number(w.invoiceId), actor.userId);
    }
  }

  if (input.clientRequestId)
    await recordIdempotencyKey(
      tx,
      "delivery.remit",
      input.clientRequestId,
      remittanceId,
      payloadHash,
    );
  return {
    remittanceId,
    remittanceNumber,
    collectedTotal: collectedTotal.toFixed(2),
    feesTotal: feesTotal.toFixed(2),
    deductionsTotal: deductionsTotal.toFixed(2),
    unwithheldFeesTotal: unwithheldFeesTotal.toFixed(2),
    unpaidFeesRemaining: unpaidFeesRemaining.toFixed(2),
    feeTopupReceiptId,
    feeTopupPaid: feeTopupPaid.toFixed(2),
    // Slice H — يُعاد للواجهة كي تُظهره في تقرير التسوية جانبَ الأجرة الفعلية (مقارنةٌ سريعة).
    courierCommissionAmount:
      courierCommissionAmount != null
        ? courierCommissionAmount.toFixed(2)
        : null,
    netRemitted: netRemitted.toFixed(2),
    cashRemitted: remitNetCash.toFixed(2),
    cardRemitted: remitNetCard.toFixed(2),
    paymentMethod: tenderPlan.effectiveMethod,
    cashRoundingAmount: cashRoundingDiff.toFixed(2),
    customerOverpayCredited: overpayAmount.toFixed(2),
    shortfallTotal: shortfallTotal.toFixed(2),
    status,
    // م١ (PR-2): إيصالُ الدرج الذي حمل النقد — تعيده التسوية اليوميّة في ناتجها.
    receiptInId,
    idempotentReplay: false as const,
  };
}

export interface ReverseDeliveryRemittanceInput {
  remittanceId: number;
  reason: string;
  clientRequestId: string;
}

/**
 * عكس سند توريد توصيل موثّق (إلحاقيّ بالكامل — بلا حذف سجلات تاريخية):
 * يعكس الإيصالات والقيود المحاسبية وذمم الفواتير وعهدة جهة التوصيل ويعيد الإرساليات لحالتها السابقة
 * ويحرّر رقم كشف الشركة لإعادة الإدخال الصحيح.
 */
export async function reverseDeliveryRemittance(
  input: ReverseDeliveryRemittanceInput,
  actor: DeliveryTxActor,
) {
  const reason = input.reason.trim();
  if (reason.length < 3 || reason.length > 500) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "سبب عكس سند التوريد غير صالح",
        why: "يجب توثيق سبب العكس بوضوح (بين 3 و500 حرف).",
        doThis: "أدخل سبب العكس ثم أعد المحاولة.",
      }),
    });
  }
  const remittanceId = Number(input.remittanceId);
  const payloadHash = idempotencyHash({
    remittanceId,
    reason,
    op: "reverseRemittance",
  });

  return withTx(async (tx) => {
    const opUserRef: { current: StoredOperationSnapshot | null } = {
      current: null,
    };
    await assertOperationAuthorityTx(
      tx,
      actor,
      "delivery.reverseRemittance",
      (current) =>
        current.isOwner === true ||
        current.role === "admin" ||
        current.role === "manager",
      undefined,
      {
        assertCurrent: (current) => {
          opUserRef.current = current;
        },
      },
    );
    const currentActor = opUserRef.current;
    const replay = await checkIdempotency(
      tx,
      "delivery.remit.reverse",
      input.clientRequestId,
      payloadHash,
      { forUpdate: true },
    );
    if (replay != null) {
      return {
        remittanceId,
        reversed: true as const,
        idempotentReplay: true as const,
      };
    }

    const [preview] = await tx
      .select()
      .from(deliveryRemittances)
      .where(eq(deliveryRemittances.id, remittanceId))
      .limit(1);
    if (!preview) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "سند التوريد غير موجود",
          why: `لم يُعثر على سند توريد بالمعرّف #${remittanceId}.`,
          doThis: "حدّث سجل التوريدات واختر سنداً قائماً.",
        }),
      });
    }
    const crossBranch = currentActor
      ? currentActor.isOwner === true || currentActor.role === "admin"
      : actor.isOwner === true || actor.role === "admin";
    const actorBranchId = Number(
      currentActor?.branchId ?? actor.branchId ?? 0,
    );
    if (!crossBranch && Number(preview.branchId) !== actorBranchId) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: appErrorMessage({
          what: "سند التوريد يتبع فرعاً آخر",
          why: `سند التوريد ${preview.remittanceNumber} مسجّل على الفرع #${preview.branchId}.`,
          doThis: "نفّذ العكس من الفرع المختص أو عبر حساب المالك.",
        }),
      });
    }

    await assertPeriodOpen(tx, preview.receivedAt);
    await assertPeriodOpen(tx, new Date());

    // قفل الوردية/الخزينة (بما فيها أي وردية صُرف منها إيصال REMIT_TOPUP) قبل قفل الجهة لمنع deadlock.
    const topupEntryReceipts = await tx
      .select({ receiptId: accountingEntries.receiptId })
      .from(accountingEntries)
      .where(
        and(
          eq(accountingEntries.branchId, Number(preview.branchId)),
          sql`${accountingEntries.dedupeKey} LIKE ${`%:REMIT_TOPUP:${remittanceId}:%`}`,
        ),
      );
    const prediscoveredTopupReceiptIds = Array.from(
      new Set(
        topupEntryReceipts
          .map((r) => (r.receiptId != null ? Number(r.receiptId) : 0))
          .filter((id) => id > 0),
      ),
    );
    const prediscoveredTopupReceipts = prediscoveredTopupReceiptIds.length
      ? await tx
          .select({ id: receipts.id, shiftId: receipts.shiftId, cashBucket: receipts.cashBucket })
          .from(receipts)
          .where(inArray(receipts.id, prediscoveredTopupReceiptIds))
      : [];
    const shiftIdsToLock = Array.from(
      new Set(
        [
          ...(preview.shiftId != null ? [Number(preview.shiftId)] : []),
          ...prediscoveredTopupReceipts.flatMap((r) =>
            r.shiftId != null ? [Number(r.shiftId)] : [],
          ),
        ].filter((id) => id > 0),
      ),
    ).sort((a, b) => a - b);
    for (const lockShiftId of shiftIdsToLock) {
      const [origShift] = await tx
        .select({ id: shifts.id, status: shifts.status, branchId: shifts.branchId })
        .from(shifts)
        .where(eq(shifts.id, lockShiftId))
        .for("update")
        .limit(1);
      if (!origShift || origShift.status !== "OPEN") {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: appErrorMessage({
            what: `تعذّر عكس التوريد ${preview.remittanceNumber} بعد إغلاق الوردية`,
            why: `الوردية المرتبطة بنقد التوريد (#${lockShiftId}) لم تعد مفتوحة؛ لا يجوز تعديل نقد وردية مغلقة.`,
            doThis: "سجّل تسوية محاسبية/مستند تصحيح مستقل في الوردية الحالية أو راجع المحاسب.",
          }),
        });
      }
      await lockCashSourceForUpdate(tx, {
        branchId: Number(preview.branchId),
        cashBucket: "DRAWER",
        shiftId: lockShiftId,
      });
    }
    if (
      shiftIdsToLock.length === 0 &&
      (preview.receiptInId != null || preview.receiptOutId != null)
    ) {
      await lockCashSourceForUpdate(tx, {
        branchId: Number(preview.branchId),
        cashBucket: "TREASURY",
        shiftId: null,
      });
    }

    const [lockedParty] = await tx
      .select({
        id: deliveryParties.id,
        currentBalance: deliveryParties.currentBalance,
      })
      .from(deliveryParties)
      .where(eq(deliveryParties.id, Number(preview.partyId)))
      .for("update")
      .limit(1);

    const [remit] = await tx
      .select()
      .from(deliveryRemittances)
      .where(eq(deliveryRemittances.id, remittanceId))
      .for("update")
      .limit(1);
    if (!remit) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "سند التوريد غير موجود",
          why: `تعذّر قفل سند التوريد #${remittanceId}.`,
          doThis: "حدّث السجل وأعد المحاولة.",
        }),
      });
    }
    if ((remit.notes ?? "").includes(`[REVERSED:${remittanceId}]`)) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: `سند التوريد ${remit.remittanceNumber} معكوس سلفاً`,
          why: "لا يمكن عكس نفس سند التوريد أكثر من مرة.",
          doThis: "حدّث السجل؛ الإرساليات أُعيدت بالفعل.",
        }),
      });
    }

    const lines = await tx
      .select()
      .from(deliveryRemittanceLines)
      .where(eq(deliveryRemittanceLines.remittanceId, remittanceId))
      .orderBy(asc(deliveryRemittanceLines.consignmentId))
      .for("update");
    const ledgerRows = await tx
      .select()
      .from(deliveryLedgerEntries)
      .where(
        or(
          eq(deliveryLedgerEntries.remittanceId, remittanceId),
          sql`${deliveryLedgerEntries.eventKey} LIKE ${`CN:%:FEE_PAID:REMIT_TOPUP:${remittanceId}:%`}`,
        ),
      )
      .orderBy(asc(deliveryLedgerEntries.id))
      .for("update");
    const lineCnIdSet = new Set(lines.map((l) => Number(l.consignmentId)));
    const feeLedgerCnIds = ledgerRows
      .filter(
        (lr) =>
          (lr.entryType === "FEE_OFFSET" ||
            lr.entryType === "FEE_PAID" ||
            lr.entryType === "FEE_EARNED") &&
          lr.consignmentId != null,
      )
      .map((lr) => Number(lr.consignmentId));
    const allTouchedCnIds = Array.from(
      new Set([...Array.from(lineCnIdSet), ...feeLedgerCnIds]),
    ).sort((a, b) => a - b);
    const cnRows = allTouchedCnIds.length
      ? await tx
          .select()
          .from(deliveryConsignments)
          .where(inArray(deliveryConsignments.id, allTouchedCnIds))
          .orderBy(asc(deliveryConsignments.id))
          .for("update")
      : [];
    const cnMap = new Map(cnRows.map((c) => [Number(c.id), c]));

    for (const c of cnRows) {
      const cId = Number(c.id);
      if (lineCnIdSet.has(cId)) {
        if (c.remittanceId != null && Number(c.remittanceId) !== remittanceId) {
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message: appErrorMessage({
              what: `تعذّر عكس التوريد ${remit.remittanceNumber}`,
              why: `الإرسالية ${c.consignmentNumber} ارتبطت بتوريد لاحق (#${c.remittanceId})؛ عكس التوريد الأقدم يكسر تسلسل التسوية.`,
              doThis: "اعكس التوريد الأحدث أولاً أو سوِّ الفرق عبر تسوية مستقلة.",
            }),
          });
        }
        if (["CANCELLED", "RETURNED", "WRITTEN_OFF"].includes(c.status)) {
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message: appErrorMessage({
              what: `تعذّر عكس التوريد ${remit.remittanceNumber}`,
              why: `الإرسالية ${c.consignmentNumber} انتقلت إلى حالة نهائية (${c.status}) بعد التوريد.`,
              doThis: "لا يمكن عكس توريد إرسالية أُلغيت أو أُرجعت أو شُطبت.",
            }),
          });
        }
      } else {
        if (
          Number(c.partyId) !== Number(remit.partyId) ||
          Number(c.branchId) !== Number(remit.branchId) ||
          c.status === "CANCELLED"
        ) {
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message: appErrorMessage({
              what: `تعذّر عكس مقاصة أجرة الإرسالية ${c.consignmentNumber}`,
              why: "تغيّرت جهة أو فرع أو حالة الإرسالية المرتبطة بمقاصة الأجرة بعد التوريد.",
              doThis: "راجع قيود أجرة الإرسالية قبل عكس التوريد.",
            }),
          });
        }
      }
    }

    const relatedReceipts = await tx
      .select()
      .from(receipts)
      .where(
        and(
          eq(receipts.branchId, Number(remit.branchId)),
          or(
            ...(remit.receiptInId != null ? [eq(receipts.id, Number(remit.receiptInId))] : []),
            ...(remit.receiptOutId != null ? [eq(receipts.id, Number(remit.receiptOutId))] : []),
            ...(prediscoveredTopupReceiptIds.length > 0
              ? [inArray(receipts.id, prediscoveredTopupReceiptIds)]
              : []),
            eq(receipts.referenceNumber, remit.remittanceNumber),
            eq(receipts.referenceNumber, `${remit.remittanceNumber}-RND`),
            eq(receipts.referenceNumber, `CUST-OVERPAY-${remit.remittanceNumber}`),
            and(
              eq(receipts.referenceNumber, `DLV-FEES-${remit.partyId}`),
              sql`${receipts.description} LIKE ${`%${remit.remittanceNumber}%`}`,
            ),
          ),
        ),
      )
      .orderBy(asc(receipts.id))
      .for("update");
    const relatedReceiptIds = relatedReceipts.map((r) => Number(r.id));

    const [chargeRemit] =
      relatedReceiptIds.length > 0
        ? await tx
            .select({ id: fulfillmentChargePayments.id })
            .from(fulfillmentChargePayments)
            .where(
              and(
                inArray(fulfillmentChargePayments.receiptId, relatedReceiptIds),
                eq(fulfillmentChargePayments.kind, "COURIER_REMITTANCE"),
              ),
            )
            .limit(1)
        : [undefined];
    const [chargeCustodyEntry] = chargeRemit
      ? [undefined]
      : await tx
          .select({ id: accountingEntries.id })
          .from(accountingEntries)
          .where(
            and(
              eq(accountingEntries.branchId, Number(remit.branchId)),
              sql`${accountingEntries.dedupeKey} LIKE ${`FULFILLMENT_CHARGE_CUSTODY:REMIT:${remittanceId}:%`}`,
            ),
          )
          .limit(1);
    if (chargeRemit || chargeCustodyEntry) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: `تعذّر عكس التوريد ${remit.remittanceNumber}`,
          why: "التوريد مرتبط بدفعة أجور تجهيز مسجّلة على السند ولا يمكن عكسها آلياً.",
          doThis: "راجع تسوية أجور التجهيز المرتبطة أولاً مع المحاسب.",
        }),
      });
    }

    const overpayEntries = await tx
      .select()
      .from(accountingEntries)
      .where(
        and(
          eq(accountingEntries.branchId, Number(remit.branchId)),
          sql`${accountingEntries.dedupeKey} LIKE ${`PAYMENT_IN:CUST_OVERPAY:%:${remittanceId}`}`,
        ),
      )
      .orderBy(asc(accountingEntries.id));
    const hasOverpayReceipt = relatedReceipts.some(
      (r) => r.referenceNumber === `CUST-OVERPAY-${remit.remittanceNumber}`,
    );
    if (hasOverpayReceipt && overpayEntries.length === 0) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: `تعذّر عكس التوريد ${remit.remittanceNumber}`,
          why: "التوريد يتضمن إيصال فائض عميل بلا قيد محاسبي مطابق؛ لا يمكن عكسه آلياً.",
          doThis: "راجع رصيد العميل وسوِّ التصحيح عبر سند تسوية محاسبي مستقل.",
        }),
      });
    }
    if (overpayEntries.length > 0) {
      const overpayByCustomer = new Map<number, Decimal>();
      for (const oe of overpayEntries) {
        if (oe.customerId == null) {
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message: appErrorMessage({
              what: `تعذّر عكس التوريد ${remit.remittanceNumber}`,
              why: "قيد فائض العميل لا يرتبط بعميل محدد.",
              doThis: "راجع رصيد العميل وسوِّ التصحيح عبر سند تسوية محاسبي مستقل.",
            }),
          });
        }
        const cid = Number(oe.customerId);
        overpayByCustomer.set(
          cid,
          round2((overpayByCustomer.get(cid) ?? money(0)).plus(money(oe.amount))),
        );
      }
      for (const [cid, reqCredit] of Array.from(overpayByCustomer.entries()).sort((a, b) => a[0] - b[0])) {
        const [cust] = await tx
          .select({ id: customers.id, currentBalance: customers.currentBalance })
          .from(customers)
          .where(eq(customers.id, cid))
          .for("update")
          .limit(1);
        if (!cust || round2(money(cust.currentBalance)).gt(reqCredit.neg())) {
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message: appErrorMessage({
              what: `تعذّر عكس التوريد ${remit.remittanceNumber}`,
              why: "التوريد يتضمن رصيد فائض مضاف لحساب العميل تم استخدامه أو تسويته لاحقاً.",
              doThis: "راجع رصيد العميل وسوِّ التصحيح عبر سند تسوية محاسبي مستقل.",
            }),
          });
        }
      }
    }

    const totalShortfallToReverse = round2(
      ledgerRows
        .filter((lr) => lr.entryType === "SHORTFALL_ASSIGNED")
        .reduce((acc, lr) => acc.plus(money(lr.amount)), money(0)),
    );
    if (totalShortfallToReverse.gt(0)) {
      const backed = await consignmentBackedBalance(tx, Number(remit.partyId));
      const loose = round2(
        money(lockedParty?.currentBalance ?? "0").minus(backed),
      );
      const [openShortfallRow] = await tx
        .select({
          v: sql<string>`COALESCE(SUM(CASE
            WHEN ${deliveryLedgerEntries.entryType} = 'SHORTFALL_ASSIGNED' THEN ${deliveryLedgerEntries.amount}
            WHEN ${deliveryLedgerEntries.entryType} = 'SHORTFALL_SETTLED' THEN -${deliveryLedgerEntries.amount}
            ELSE 0 END), 0)`,
        })
        .from(deliveryLedgerEntries)
        .where(
          and(
            eq(deliveryLedgerEntries.partyId, Number(remit.partyId)),
            effectiveDeliveryLedgerEntrySql(),
            inArray(deliveryLedgerEntries.entryType, [
              "SHORTFALL_ASSIGNED",
              "SHORTFALL_SETTLED",
            ]),
          ),
        );
      const openShortfall = round2(money(openShortfallRow?.v ?? "0"));
      if (
        loose.lt(totalShortfallToReverse) ||
        openShortfall.lt(totalShortfallToReverse)
      ) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: appErrorMessage({
            what: `تعذّر عكس التوريد ${remit.remittanceNumber}`,
            why: "عجز التوريد المُقيَّد على جهة التوصيل سُوِّي أو حُوِّل إلى ذمة/شطب لاحقاً؛ عكس التوريد الآن يخلّ برصيد عهدة الجهة.",
            doThis: "اعكس تسوية عجز الجهة اللاحقة أولاً أو نفّذ قيد تسوية محاسبي مستقل.",
          }),
        });
      }
    }

    // (1) عكس الإيصالات النقدية وغير النقدية: فحص الصافي أولاً وعكس إيصالات OUT قبل IN حتى لا يفشل فحص سيولة الدرج زائفاً، مع ختم internalNote بمعرّف الإيصال الأصلي
    const completedReceipts = relatedReceipts
      .filter((r) => r.status === "COMPLETED" && round2(money(r.amount)).gt(0))
      .sort((a, b) => {
        if (a.direction !== b.direction) {
          return a.direction === "OUT" ? -1 : 1;
        }
        return Number(a.id) - Number(b.id);
      });
    const netCashDrainBySource = new Map<
      string,
      { bucket: "DRAWER" | "TREASURY"; shiftId: number | null; netDrain: Decimal }
    >();
    for (const r of completedReceipts) {
      if (r.paymentMethod !== "CASH") continue;
      const bucket = (r.cashBucket ?? (r.shiftId != null ? "DRAWER" : "TREASURY")) as
        | "DRAWER"
        | "TREASURY";
      const targetShiftId = r.shiftId != null ? Number(r.shiftId) : null;
      const key = `${bucket}:${targetShiftId ?? "null"}`;
      const cur = netCashDrainBySource.get(key) ?? {
        bucket,
        shiftId: targetShiftId,
        netDrain: money(0),
      };
      const amt = round2(money(r.amount));
      cur.netDrain =
        r.direction === "IN"
          ? round2(cur.netDrain.plus(amt))
          : round2(cur.netDrain.minus(amt));
      netCashDrainBySource.set(key, cur);
    }
    for (const srcCheck of Array.from(netCashDrainBySource.values())) {
      if (srcCheck.netDrain.gt(0)) {
        if (srcCheck.bucket === "TREASURY") {
          assertTreasuryOutException("DELIVERY_REMITTANCE_CLEARING");
        }
        await assertCashOutAvailable(tx, {
          branchId: Number(remit.branchId),
          cashBucket: srcCheck.bucket,
          shiftId: srcCheck.shiftId,
          amount: srcCheck.netDrain,
          operation: `عكس سند توريد ${remit.remittanceNumber}`,
        });
      }
    }

    for (const r of completedReceipts) {
      const amt = round2(money(r.amount));
      const reverseDir = r.direction === "IN" ? "OUT" : "IN";
      const isCash = r.paymentMethod === "CASH";
      const bucket = isCash
        ? ((r.cashBucket ?? (r.shiftId != null ? "DRAWER" : "TREASURY")) as
            | "DRAWER"
            | "TREASURY")
        : null;
      const targetShiftId =
        r.shiftId != null ? Number(r.shiftId) : null;
      if (reverseDir === "OUT") {
        if (isCash && bucket != null) {
          if (bucket === "TREASURY") {
            assertTreasuryOutException("DELIVERY_REMITTANCE_CLEARING");
          }
          await assertCashOutAvailable(tx, {
            branchId: Number(remit.branchId),
            cashBucket: bucket,
            shiftId: targetShiftId,
            amount: amt,
            operation: `عكس سند توريد ${remit.remittanceNumber}`,
          });
        } else {
          assertNonPhysicalOutReceipt({
            classification: "NON_CASH_METHOD",
            paymentMethod: r.paymentMethod,
            cashBucket: null,
            approvalStatus: "APPROVED",
            operation: `عكس سند توريد غير نقدي ${remit.remittanceNumber}`,
          });
        }
      }
      await tx.insert(receipts).values({
        branchId: Number(remit.branchId),
        shiftId: targetShiftId,
        direction: reverseDir,
        amount: toDbMoney(amt),
        paymentMethod: r.paymentMethod,
        cashBucket: bucket,
        status: "COMPLETED",
        approvalStatus: "APPROVED",
        approvedBy: actor.userId,
        approvedAt: new Date(),
        referenceNumber: `REV-${remit.remittanceNumber}`,
        internalNote: `REMIT_REVERSAL:${remittanceId}:${r.id}`,
        partyType: r.partyType ?? "OTHER",
        partyId: r.partyId ?? null,
        description: `عكس إيصال توريد ${remit.remittanceNumber} (#${r.id}) — ${reason}`.slice(0, 500),
        createdBy: actor.userId,
      });
      await tx
        .update(receipts)
        .set({ status: "REVERSED" })
        .where(eq(receipts.id, Number(r.id)));
    }

    // (2) عكس القيود المحاسبية المرتبطة بسند التوريد وإعادة أرصدة الفواتير/العملاء
    const remitEntries = await tx
      .select()
      .from(accountingEntries)
      .where(
        and(
          eq(accountingEntries.branchId, Number(remit.branchId)),
          or(
            ...(relatedReceiptIds.length > 0
              ? [inArray(accountingEntries.receiptId, relatedReceiptIds)]
              : []),
            sql`${accountingEntries.dedupeKey} LIKE ${`DELIVERY_REMIT:%:${remittanceId}`}`,
            sql`${accountingEntries.dedupeKey} LIKE ${`PAYMENT_IN:REMIT:%:${remittanceId}`}`,
            sql`${accountingEntries.dedupeKey} LIKE ${`PAYMENT_IN:CUST_OVERPAY:%:${remittanceId}`}`,
            eq(accountingEntries.dedupeKey, `DLV-STMT-DEDUCTION:${remittanceId}`),
            sql`${accountingEntries.dedupeKey} LIKE ${`DLV-REMIT-ROUNDING-%:${remittanceId}`}`,
            sql`${accountingEntries.dedupeKey} LIKE ${`%:REMIT:${remittanceId}`}`,
            sql`${accountingEntries.dedupeKey} LIKE ${`%:REMIT_TOPUP:${remittanceId}:%`}`,
            sql`${accountingEntries.dedupeKey} LIKE ${`DELIVERY_FEE_ACCRUAL:STMT_EXTRA:%:${remittanceId}`}`,
          ),
        ),
      )
      .orderBy(asc(accountingEntries.id));
    const receiptById = new Map(relatedReceipts.map((r) => [Number(r.id), r]));
    const isCardOnlyRemit =
      remitEntries.some((e) =>
        String(e.dedupeKey ?? "").startsWith("DELIVERY_REMIT:CARD:"),
      ) &&
      !remitEntries.some((e) =>
        /^DELIVERY_REMIT:\d+:/.test(String(e.dedupeKey ?? "")),
      );
    const primaryRemitReceiptMethod = relatedReceipts.find(
      (r) => r.referenceNumber === remit.remittanceNumber,
    )?.paymentMethod;
    for (const entry of remitEntries) {
      const entryAmt = round2(money(entry.amount));
      if (entryAmt.isZero()) continue;
      const revAmt = entryAmt.neg();
      const linkedReceipt =
        entry.receiptId != null ? receiptById.get(Number(entry.receiptId)) : undefined;
      const entryDedupeKey = String(entry.dedupeKey ?? "");
      const intentDump =
        entry.postingIntentJson != null
          ? JSON.stringify(entry.postingIntentJson)
          : "";
      const inferredIntentMethod = intentDump.includes('"CARD_BANK"')
        ? ("CARD" as const)
        : intentDump.includes('"CASH"') || intentDump.includes('"TREASURY_CASH"')
          ? ("CASH" as const)
          : undefined;
      const inferredDedupeMethod =
        entryDedupeKey.startsWith("DELIVERY_REMIT:CARD:") ||
        entryDedupeKey.startsWith("PAYMENT_IN:CUST_OVERPAY:CARD:")
          ? ("CARD" as const)
          : /^DELIVERY_REMIT:\d+:/.test(entryDedupeKey) ||
              entryDedupeKey.startsWith("PAYMENT_IN:CUST_OVERPAY:CASH:")
            ? ("CASH" as const)
            : undefined;
      const entryMethod =
        inferredIntentMethod ??
        inferredDedupeMethod ??
        linkedReceipt?.paymentMethod ??
        (isCardOnlyRemit ? "CARD" : undefined) ??
        primaryRemitReceiptMethod ??
        relatedReceipts[0]?.paymentMethod ??
        "CASH";
      const origBucket =
        entryMethod === "CASH"
          ? ((linkedReceipt?.cashBucket ??
              (remit.shiftId != null ? "DRAWER" : "TREASURY")) as
              | "DRAWER"
              | "TREASURY")
          : null;
      const cashOrCardRole = paymentAccountRole(
        entryMethod,
        origBucket,
        entry.entryType === "PAYMENT_OUT" ? "OUT" : "IN",
      );
      if (entry.entryType === "DELIVERY_REMIT") {
        const revRemitSrc = revAmt.isNegative()
          ? {
              roleDebits: { DELIVERY_FLOAT: entryAmt.abs() },
              roleCredits: { [cashOrCardRole]: entryAmt.abs() },
            }
          : {
              roleDebits: { [cashOrCardRole]: entryAmt.abs() },
              roleCredits: { DELIVERY_FLOAT: entryAmt.abs() },
            };
        await postEntry(tx, {
          entryType: "DELIVERY_REMIT",
          dedupeKey: `REV:DELIVERY_REMIT:${entry.id}:${remittanceId}`,
          branchId: Number(remit.branchId),
          invoiceId: entry.invoiceId != null ? Number(entry.invoiceId) : null,
          deliveryPartyId: Number(remit.partyId),
          amount: revAmt,
          paymentMethod: entryMethod,
          notes: `عكس قيد توريد ${remit.remittanceNumber} — ${reason}`,
          postingIntent: deliveryRemitIntent(revAmt, origBucket, entryMethod),
          postingSourceComponents: revRemitSrc,
        });
      } else if (entry.entryType === "PAYMENT_IN" && String(entry.dedupeKey ?? "").startsWith("PAYMENT_IN:REMIT:")) {
        const absAmt = entryAmt.abs();
        const revPayInSrc = revAmt.isNegative()
          ? {
              roleDebits: { AR: absAmt },
              roleCredits: { DELIVERY_FLOAT: absAmt },
            }
          : {
              roleDebits: { DELIVERY_FLOAT: absAmt },
              roleCredits: { AR: absAmt },
            };
        await postEntry(tx, {
          entryType: "PAYMENT_IN",
          dedupeKey: `REV:PAYMENT_IN:${entry.id}:${remittanceId}`,
          branchId: Number(remit.branchId),
          invoiceId: entry.invoiceId != null ? Number(entry.invoiceId) : null,
          customerId: entry.customerId != null ? Number(entry.customerId) : null,
          deliveryPartyId: Number(remit.partyId),
          amount: revAmt,
          notes: `عكس تسوية فاتورة لتوريد ${remit.remittanceNumber} — ${reason}`,
          postingIntent: createPostingIntent(
            "PAYMENT_IN_CUSTOMER",
            "PAYMENT_IN",
            signedPostingLines("DELIVERY_FLOAT", "AR", revAmt),
            revPayInSrc,
          ),
          postingSourceComponents: revPayInSrc,
        });
        if (entry.invoiceId != null) {
          const [inv] = await tx
            .select()
            .from(invoices)
            .where(eq(invoices.id, Number(entry.invoiceId)))
            .for("update")
            .limit(1);
          if (inv) {
            const nextPaid = round2(Decimal.max(0, money(inv.paidAmount).minus(entryAmt)));
            await tx
              .update(invoices)
              .set({
                paidAmount: toDbMoney(nextPaid),
                status: computeInvoiceStatus(
                  String(inv.total),
                  toDbMoney(nextPaid),
                  String(inv.returnedTotal ?? "0"),
                ),
              })
              .where(eq(invoices.id, Number(inv.id)));
            if (inv.customerId != null) {
              await adjustCustomerBalance(tx, Number(inv.customerId), entryAmt);
            }
          }
        }
      } else if (
        entry.entryType === "PAYMENT_IN" &&
        String(entry.dedupeKey ?? "").startsWith("PAYMENT_IN:CUST_OVERPAY:")
      ) {
        const absAmt = entryAmt.abs();
        const isCardOverpay = String(entry.dedupeKey ?? "").startsWith(
          "PAYMENT_IN:CUST_OVERPAY:CARD:",
        );
        const overpayAssetRole = isCardOverpay ? "CARD_BANK" : cashOrCardRole;
        const revOvSrc = revAmt.isNegative()
          ? {
              roleDebits: { AR: absAmt },
              roleCredits: { [overpayAssetRole]: absAmt },
            }
          : {
              roleDebits: { [overpayAssetRole]: absAmt },
              roleCredits: { AR: absAmt },
            };
        await postEntry(tx, {
          entryType: "PAYMENT_IN",
          dedupeKey: `${String(entry.dedupeKey)}:REV:${entry.id}`,
          branchId: Number(remit.branchId),
          customerId: entry.customerId != null ? Number(entry.customerId) : null,
          deliveryPartyId: Number(remit.partyId),
          amount: revAmt,
          notes: `عكس رصيد فائض عميل ضمن ${remit.remittanceNumber} — ${reason}`,
          postingIntent: createPostingIntent(
            "PAYMENT_IN_CUSTOMER",
            "PAYMENT_IN",
            signedPostingLines(overpayAssetRole, "AR", revAmt),
            revOvSrc,
          ),
          postingSourceComponents: revOvSrc,
        });
        if (entry.customerId != null) {
          await adjustCustomerBalance(tx, Number(entry.customerId), entryAmt);
        }
      } else if (
        entry.entryType === "PAYMENT_IN" &&
        String(entry.dedupeKey ?? "").startsWith("DLV-REMIT-ROUNDING-UP:")
      ) {
        const absAmt = entryAmt.abs();
        const revRoundUpSrc = revAmt.isNegative()
          ? {
              roleDebits: { ROUNDING_DIFF: absAmt },
              roleCredits: { [cashOrCardRole]: absAmt },
            }
          : {
              roleDebits: { [cashOrCardRole]: absAmt },
              roleCredits: { ROUNDING_DIFF: absAmt },
            };
        await postEntry(tx, {
          entryType: "PAYMENT_IN",
          dedupeKey: `REV:ROUNDING_UP:${entry.id}:${remittanceId}`,
          branchId: Number(remit.branchId),
          deliveryPartyId: Number(remit.partyId),
          amount: revAmt,
          notes: `عكس فرق تقريب موجب لتوريد ${remit.remittanceNumber} — ${reason}`,
          postingIntent: createPostingIntent(
            "PAYMENT_IN_OTHER",
            "PAYMENT_IN",
            signedPostingLines(cashOrCardRole, "ROUNDING_DIFF", revAmt),
            revRoundUpSrc,
          ),
          postingSourceComponents: revRoundUpSrc,
        });
      } else if (
        entry.entryType === "DELIVERY_FEE" &&
        String(entry.dedupeKey ?? "").startsWith("DELIVERY_FEE_ACCRUAL:STMT_EXTRA:")
      ) {
        await postEntry(tx, {
          entryType: "DELIVERY_FEE",
          dedupeKey: `REV:STMT_EXTRA_ACCRUAL:${entry.id}:${remittanceId}`,
          branchId: Number(remit.branchId),
          invoiceId: entry.invoiceId != null ? Number(entry.invoiceId) : null,
          deliveryPartyId: Number(remit.partyId),
          amount: revAmt,
          cost: revAmt,
          profit: revAmt.neg(),
          notes: `عكس استحقاق أجور إضافية لكشف التوريد ${remit.remittanceNumber} — ${reason}`,
          postingIntent: deliveryFeeAccrualIntent(revAmt),
        });
      } else if (entry.entryType === "DELIVERY_FEE") {
        const absAmt = entryAmt.abs();
        const entryMargin = round2(Decimal.max(0, money(entry.revenue ?? "0")));
        if (entryMargin.gt(0) && entryMargin.lte(absAmt)) {
          const cashPortion = round2(Decimal.max(0, absAmt.minus(entryMargin)));
          const revCommSrc = revAmt.isNegative()
            ? {
                roleDebits: {
                  ...(cashPortion.gt(0) ? { [cashOrCardRole]: cashPortion } : {}),
                  DELIVERY_REVENUE: entryMargin,
                },
                roleCredits: { COURIER_PAYABLE: absAmt },
              }
            : {
                roleDebits: { COURIER_PAYABLE: absAmt },
                roleCredits: {
                  ...(cashPortion.gt(0) ? { [cashOrCardRole]: cashPortion } : {}),
                  DELIVERY_REVENUE: entryMargin,
                },
              };
          const revCommLines = revAmt.isNegative()
            ? [
                ...(cashPortion.gt(0) ? [debitLine(cashOrCardRole, cashPortion)] : []),
                debitLine("DELIVERY_REVENUE", entryMargin),
                creditLine("COURIER_PAYABLE", absAmt),
              ]
            : [
                debitLine("COURIER_PAYABLE", absAmt),
                ...(cashPortion.gt(0) ? [creditLine(cashOrCardRole, cashPortion)] : []),
                creditLine("DELIVERY_REVENUE", entryMargin),
              ];
          const signedMargin = revAmt.isNegative() ? entryMargin.neg() : entryMargin;
          await postEntry(tx, {
            entryType: "DELIVERY_FEE",
            dedupeKey: `REV:FEE:${entry.id}:${remittanceId}`,
            branchId: Number(remit.branchId),
            invoiceId: entry.invoiceId != null ? Number(entry.invoiceId) : null,
            deliveryPartyId: Number(remit.partyId),
            amount: revAmt,
            revenue: signedMargin,
            profit: signedMargin,
            paymentMethod: entryMethod,
            notes: `عكس مقاصة عمولة توصيل ضمن ${remit.remittanceNumber} — ${reason}`,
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
                roleDebits: { [cashOrCardRole]: absAmt },
                roleCredits: { COURIER_PAYABLE: absAmt },
              }
            : {
                roleDebits: { COURIER_PAYABLE: absAmt },
                roleCredits: { [cashOrCardRole]: absAmt },
              };
          await postEntry(tx, {
            entryType: "DELIVERY_FEE",
            dedupeKey: `REV:FEE:${entry.id}:${remittanceId}`,
            branchId: Number(remit.branchId),
            invoiceId: entry.invoiceId != null ? Number(entry.invoiceId) : null,
            deliveryPartyId: Number(remit.partyId),
            amount: revAmt,
            paymentMethod: entryMethod,
            notes: `عكس مقاصة أجرة ضمن ${remit.remittanceNumber} — ${reason}`,
            postingIntent: deliveryFeeSettlementIntent(
              revAmt,
              origBucket,
              entryMethod,
            ),
            postingSourceComponents: revFeeSrc,
          });
        }
      } else if (entry.entryType === "DELIVERY_FEE_HELD") {
        const absAmt = revAmt.abs();
        const revHeldSrc = revAmt.isNegative()
          ? {
              roleDebits: { COURIER_PAYABLE: absAmt },
              roleCredits: { [cashOrCardRole]: absAmt },
            }
          : {
              roleDebits: { [cashOrCardRole]: absAmt },
              roleCredits: { COURIER_PAYABLE: absAmt },
            };
        await postEntry(tx, {
          entryType: "DELIVERY_FEE_HELD",
          dedupeKey: `REV:FEE:${entry.id}:${remittanceId}`,
          branchId: Number(remit.branchId),
          invoiceId: entry.invoiceId != null ? Number(entry.invoiceId) : null,
          deliveryPartyId: Number(remit.partyId),
          amount: revAmt,
          paymentMethod: entryMethod,
          notes: `عكس مقاصة أجرة محتجزة ضمن ${remit.remittanceNumber} — ${reason}`,
          postingIntent: deliveryFeeHeldPayoutIntent(
            revAmt,
            origBucket,
            entryMethod,
          ),
          postingSourceComponents: revHeldSrc,
        });
      } else if (entry.entryType === "PAYMENT_OUT") {
        const isRounding = String(entry.dedupeKey ?? "").includes("ROUNDING");
        const expRole = isRounding ? "ROUNDING_DIFF" : "DELIVERY_EXPENSE";
        const absAmt = entryAmt.abs();
        const revPayOutSrc = revAmt.isNegative()
          ? {
              roleDebits: { [cashOrCardRole]: absAmt },
              roleCredits: { [expRole]: absAmt },
            }
          : {
              roleDebits: { [expRole]: absAmt },
              roleCredits: { [cashOrCardRole]: absAmt },
            };
        await postEntry(tx, {
          entryType: "PAYMENT_OUT",
          dedupeKey: `REV:PAYMENT_OUT:${entry.id}:${remittanceId}`,
          branchId: Number(remit.branchId),
          deliveryPartyId: Number(remit.partyId),
          amount: revAmt,
          cost: revAmt,
          paymentMethod: entryMethod,
          notes: `عكس استقطاع/تقريب توريد ${remit.remittanceNumber} — ${reason}`,
          postingIntent: createPostingIntent(
            "PAYMENT_OUT_EXPENSE",
            "PAYMENT_OUT",
            signedPostingLines(expRole, cashOrCardRole, revAmt),
            revPayOutSrc,
          ),
          postingSourceComponents: revPayOutSrc,
        });
      }
    }

    // (3) عكس قيود دفتر التوصيل واستعادة عهدة الجهة والإرساليات
    const feeResetCnIds = new Set<number>();
    for (const lr of ledgerRows) {
      const amt = round2(money(lr.amount));
      if (amt.lte(0)) continue;
      if (lr.entryType === "COD_REMITTED" && lr.consignmentId != null) {
        await adjustDeliveryBalance(tx, Number(remit.partyId), amt);
        await appendDeliveryLedgerEntry(tx, {
          eventKey: `CN:${lr.consignmentId}:COD_COLLECTED:REMIT_REV:${remittanceId}:${lr.id}`,
          partyId: Number(remit.partyId),
          consignmentId: Number(lr.consignmentId),
          branchId: Number(remit.branchId),
          entryType: "COD_COLLECTED",
          amount: toDbMoney(amt),
          actorUserId: actor.userId,
          notes: `استعادة عهدة COD بعد عكس التوريد ${remit.remittanceNumber} — ${reason}`,
        });
      } else if (lr.entryType === "SHORTFALL_ASSIGNED") {
        await adjustDeliveryBalance(tx, Number(remit.partyId), amt.neg());
        await appendDeliveryLedgerEntry(tx, {
          eventKey: `RM:${remittanceId}:SHORTFALL_SETTLED:REMIT_REV:${lr.id}`,
          partyId: Number(remit.partyId),
          consignmentId: lr.consignmentId != null ? Number(lr.consignmentId) : null,
          branchId: Number(remit.branchId),
          entryType: "SHORTFALL_SETTLED",
          amount: toDbMoney(amt),
          actorUserId: actor.userId,
          notes: `عكس عجز توريد ${remit.remittanceNumber} — ${reason}`,
        });
      } else if (
        (lr.entryType === "FEE_OFFSET" ||
          (lr.entryType === "FEE_PAID" &&
            lr.eventKey.includes(`:REMIT_TOPUP:${remittanceId}:`))) &&
        lr.consignmentId != null
      ) {
        feeResetCnIds.add(Number(lr.consignmentId));
        await appendDeliveryLedgerEntry(tx, {
          eventKey: `CN:${lr.consignmentId}:FEE_EARNED:REMIT_REV:${remittanceId}:${lr.id}`,
          partyId: Number(remit.partyId),
          consignmentId: Number(lr.consignmentId),
          branchId: Number(remit.branchId),
          entryType: "FEE_EARNED",
          amount: toDbMoney(amt),
          actorUserId: actor.userId,
          notes: `استعادة استحقاق الأجرة بعد عكس التوريد ${remit.remittanceNumber} — ${reason}`,
        });
      } else if (
        lr.entryType === "FEE_EARNED" &&
        lr.eventKey.includes(`:STMT_EXTRA:${remittanceId}`) &&
        lr.consignmentId != null
      ) {
        feeResetCnIds.add(Number(lr.consignmentId));
        await appendDeliveryLedgerEntry(tx, {
          eventKey: `CN:${lr.consignmentId}:FEE_REFUNDED:REMIT_REV:${remittanceId}:${lr.id}`,
          partyId: Number(remit.partyId),
          consignmentId: Number(lr.consignmentId),
          branchId: Number(remit.branchId),
          entryType: "FEE_REFUNDED",
          amount: toDbMoney(amt),
          actorUserId: actor.userId,
          notes: `إلغاء استحقاق الأجور الإضافية بعد عكس التوريد ${remit.remittanceNumber} — ${reason}`,
        });
      }
    }

    const shouldClearFeeSettled = new Set<number>();
    for (const feeCnId of Array.from(feeResetCnIds).sort((a, b) => a - b)) {
      const dueAfterRev = await verifiedLedgerFeeDue(tx, {
        id: feeCnId,
        partyId: Number(remit.partyId),
        branchId: Number(remit.branchId),
      });
      if (dueAfterRev.gt(0)) {
        shouldClearFeeSettled.add(feeCnId);
      }
    }

    for (const line of lines) {
      const cnId = Number(line.consignmentId);
      const cn = cnMap.get(cnId);
      if (!cn) continue;
      const gross = round2(money(line.grossApplied));
      const nextCollected = round2(Decimal.max(0, money(cn.collectedAmount).minus(gross)));
      const [prevLine] = await tx
        .select({ remittanceId: deliveryRemittanceLines.remittanceId })
        .from(deliveryRemittanceLines)
        .innerJoin(
          deliveryRemittances,
          eq(deliveryRemittances.id, deliveryRemittanceLines.remittanceId),
        )
        .where(
          and(
            eq(deliveryRemittanceLines.consignmentId, cnId),
            ne(deliveryRemittanceLines.remittanceId, remittanceId),
            sql`COALESCE(${deliveryRemittances.notes}, '') NOT LIKE '%[REVERSED:%'`,
          ),
        )
        .orderBy(desc(deliveryRemittanceLines.remittanceId))
        .limit(1);
      const cnCounterSettled = round2(money(cn.counterSettledAmount ?? "0"));
      const cnShortfallAssigned = await shortfallAssignedForConsignmentTx(
        tx,
        cnId,
        { partyId: Number(remit.partyId), branchId: Number(remit.branchId) },
      );
      const totalSettledRemaining = round2(
        nextCollected.plus(cnCounterSettled).plus(cnShortfallAssigned),
      );
      const codAmt = round2(money(cn.codAmount));
      const isFullyCoveredWithoutRemit =
        codAmt.gt(0) &&
        totalSettledRemaining.gte(codAmt) &&
        cn.parcelStatus === "DELIVERED";
      const hasPartialCoverage =
        totalSettledRemaining.gt(0) && !isFullyCoveredWithoutRemit;
      const isZeroCodDelivered =
        totalSettledRemaining.isZero() &&
        codAmt.isZero() &&
        cn.parcelStatus === "DELIVERED";
      const nextStatus: ConsignmentStatus = isFullyCoveredWithoutRemit
        ? "DELIVERED"
        : hasPartialCoverage
          ? "PARTIAL"
          : isZeroCodDelivered
            ? "DELIVERED"
            : "DISPATCHED";
      const nextMoneyStatus = isFullyCoveredWithoutRemit
        ? ("SETTLED" as const)
        : hasPartialCoverage
          ? ("PARTIAL" as const)
          : isZeroCodDelivered
            ? ("NOT_APPLICABLE" as const)
            : ("UNSETTLED" as const);
      await tx
        .update(deliveryConsignments)
        .set({
          collectedAmount: toDbMoney(nextCollected),
          status: nextStatus,
          moneyStatus: nextMoneyStatus,
          remittanceId: prevLine ? Number(prevLine.remittanceId) : null,
          settledAt: isFullyCoveredWithoutRemit ? cn.settledAt : null,
          ...(shouldClearFeeSettled.has(cnId) ? { feeSettledAt: null } : {}),
        })
        .where(eq(deliveryConsignments.id, cnId));
      await appendDeliveryEvent(tx, {
        eventKey: `CN:${cnId}:REMITTANCE_REVERSED:${remittanceId}`,
        consignmentId: cnId,
        eventType: "REMITTANCE_REVERSED",
        fromMoneyStatus: cn.moneyStatus,
        toMoneyStatus: nextMoneyStatus,
        actorUserId: actor.userId,
        payload: {
          remittanceId,
          remittanceNumber: remit.remittanceNumber,
          reversedGross: toDbMoney(gross),
          reason,
        },
      });
      if (cn.invoiceId != null) {
        await syncInvoiceSadaqahInTx(tx, Number(cn.invoiceId), actor.userId);
      }
    }

    // إعادة تعيين feeSettledAt لأي شحنة detached/zero-cod استُقطعت أجرتها ضمن هذا التوريد وبقي عليها مستحق موجب
    for (const feeCnId of Array.from(shouldClearFeeSettled).sort((a, b) => a - b)) {
      if (lineCnIdSet.has(feeCnId)) continue;
      await tx
        .update(deliveryConsignments)
        .set({ feeSettledAt: null })
        .where(eq(deliveryConsignments.id, feeCnId));
    }

    const extraAccruedEvents = allTouchedCnIds.length
      ? await tx
          .select()
          .from(deliveryEvents)
          .where(
            and(
              inArray(deliveryEvents.consignmentId, allTouchedCnIds),
              eq(deliveryEvents.eventType, "STATEMENT_EXTRA_FEE_ACCRUED"),
              sql`${deliveryEvents.eventKey} LIKE ${`%:STMT_EXTRA_ACCRUED:${remittanceId}`}`,
            ),
          )
      : [];
    for (const ev of extraAccruedEvents) {
      const cid = Number(ev.consignmentId);
      const dueNow = await verifiedLedgerFeeDue(tx, {
        id: cid,
        partyId: Number(remit.partyId),
        branchId: Number(remit.branchId),
      });
      const payload = ev.payload as {
        previousFeeCollection?: "COURIER" | "COUNTER" | "SHOP" | null;
        previousFeeSettledAt?: string | null;
      } | null;
      if (
        dueNow.isZero() &&
        payload?.previousFeeCollection &&
        payload.previousFeeCollection !== "SHOP"
      ) {
        await tx
          .update(deliveryConsignments)
          .set({
            feeCollection: payload.previousFeeCollection,
            feeSettledAt: payload.previousFeeSettledAt
              ? new Date(payload.previousFeeSettledAt)
              : null,
          })
          .where(eq(deliveryConsignments.id, cid));
      }
    }

    // (4) تحرير رقم كشف الشركة وعكس الأجور المسندة حصراً عبر الكشف ووسم سند التوريد بأنه معكوس
    let reversedStatementNo: string | null =
      remit.companyStatementNumber?.trim() || null;
    const [stmtBatch] = await tx
      .select()
      .from(deliveryCompanyStatementBatches)
      .where(eq(deliveryCompanyStatementBatches.remittanceId, remittanceId))
      .limit(1);
    if (stmtBatch) {
      const siblingBatches = await tx
        .select({ id: deliveryCompanyStatementBatches.id })
        .from(deliveryCompanyStatementBatches)
        .where(
          and(
            eq(deliveryCompanyStatementBatches.statementId, Number(stmtBatch.statementId)),
            ne(deliveryCompanyStatementBatches.remittanceId, remittanceId),
          ),
        );
      await tx
        .delete(deliveryCompanyStatementBatches)
        .where(eq(deliveryCompanyStatementBatches.id, Number(stmtBatch.id)));
      if (siblingBatches.length === 0) {
        const [stmt] = await tx
          .select()
          .from(deliveryCompanyStatements)
          .where(eq(deliveryCompanyStatements.id, Number(stmtBatch.statementId)))
          .for("update")
          .limit(1);
        if (stmt) {
          reversedStatementNo = stmt.statementNumber;
          const voidSuffix = `#VOID-${remittanceId}`;
          const voidedNumber = `${stmt.statementNumber.slice(0, Math.max(1, 64 - voidSuffix.length))}${voidSuffix}`;
          await tx
            .update(deliveryCompanyStatements)
            .set({ statementNumber: voidedNumber })
            .where(eq(deliveryCompanyStatements.id, Number(stmt.id)));
        }
      } else {
        reversedStatementNo = null;
      }
    }
    if (reversedStatementNo) {
      await reverseStatementShopFeesTx(tx, {
        partyId: Number(remit.partyId),
        branchId: Number(remit.branchId),
        statementTag: `${remit.partyId}:${reversedStatementNo}`,
        operationSuffix: `remit-${remittanceId}`,
        reason,
        actorUserId: actor.userId,
      });
    }

    const revMarker = `[REVERSED:${remittanceId}] ${reason}`;
    const nextNotes = remit.notes ? `${remit.notes}\n${revMarker}` : revMarker;
    await tx
      .update(deliveryRemittances)
      .set({
        companyStatementNumber: null,
        notes: nextNotes,
      })
      .where(eq(deliveryRemittances.id, remittanceId));

    await logAuditTx(
      tx,
      { userId: actor.userId, branchId: Number(remit.branchId) },
      {
        action: "delivery.remit.reverse",
        entityType: "deliveryRemittance",
        entityId: remittanceId,
        branchId: Number(remit.branchId),
        oldValue: {
          remittanceNumber: remit.remittanceNumber,
          companyStatementNumber: remit.companyStatementNumber,
          collectedTotal: remit.collectedTotal,
          feesTotal: remit.feesTotal,
          netRemitted: remit.netRemitted,
        },
        newValue: {
          reversed: true,
          reason,
          restoredConsignmentCount: lines.length,
        },
      },
    );

    if (input.clientRequestId?.trim()) {
      await recordIdempotencyKey(
        tx,
        "delivery.remit.reverse",
        input.clientRequestId.trim(),
        remittanceId,
        payloadHash,
      );
    }

    return {
      remittanceId,
      remittanceNumber: remit.remittanceNumber,
      reversed: true as const,
      restoredConsignmentCount: lines.length,
      idempotentReplay: false as const,
    };
  });
}
