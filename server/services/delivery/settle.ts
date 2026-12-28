// تسوية عهدة نقداً + شطب عجز عهدة كمصروف (مدير فقط، بلا نقد) + استرداد عجز مشطوب.
//
// حوكمة ٩/٨ (مراجعة عدائية): التسوية الحرّة والشطب المجمّع محصوران بالعهدة **السائبة**
// (currentBalance − Σ متبقّي الإرساليات المفتوحة) — تصفيةُ عهدةٍ مدعومةٍ بإرسالية من غير مسار
// التوريد كانت تترك الفاتورة غير مسدَّدة وذمّة العميل قائمة والإرسالية مفتوحة للأبد.
// وعجز إرساليةٍ بعينها يُشطَب **موجَّهاً** (consignmentId): يقفل الإرسالية WRITTEN_OFF ويقيّد
// الفاتورة وذمّة العميل — لأنّ دلالته «المندوب حصّل من الزبون وضيّع النقد»: الزبون بريء،
// والخسارة على المكتبة، ولا إرسالية زومبي تبقى في شاشة التوريد تقبل توريداً يقلب الرصيد سالباً.
import { effectiveDeliveryLedgerEntrySql } from "./legacyLedger";
import { consignmentCustomerCreditDedupeFilter } from "./consignmentCreditKeys";
import { settleLegacyRemittedChargesTx } from "../fulfillment/chargeDelivery";
import { syncInvoiceSadaqahInTx } from "../zakatSadaqah/invoiceHook";
import { TRPCError } from "@trpc/server";
import Decimal from "decimal.js";
import { fulfillmentError } from "../fulfillment/core";
import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { appErrorMessage } from "@shared/errors";
import { hasModuleAccess } from "@shared/permissions";
import {
  accountingEntries,
  deliveryConsignments,
  deliveryEvents,
  deliveryLedgerEntries,
  deliveryParties,
  deliveryPartyMembers,
  deliveryRemittanceLines,
  deliveryRemittances,
  employeeAdvances,
  employees,
  invoices,
  payrollItems,
  payrollRuns,
  receipts,
} from "../../../drizzle/schema";
import type { Tx } from "../../db";
import { canCrossBranches } from "../../lib/branchAuthority";
import { extractInsertId } from "../../lib/insertId";
import {
  createPostingIntent,
  creditLine,
  debitLine,
  type PostingSourceComponents,
} from "../accounting/postingEngine";
import { logAuditTx } from "../auditService";
import {
  assertOperationAuthorityTx,
  loadOperationUserTx,
} from "../authorization/operationAuthority";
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
import { autoSyncEmployeeAdvanceToDraftPayrollTx } from "../payroll/syncAdvances";
import { lockBranchMonthCloseGate } from "../reports/monthCloseGate";
import { shiftIdForCashTx } from "../shiftService";
import { lockCashSourceForUpdate } from "../cash/cashAvailability";
import { withTx, type MaybeScopedActor } from "../tx";
import { partyCashInHandTx } from "./cashSource";
import { consignmentBackedBalance } from "./guards";
import { shortfallAssignedForConsignmentTx } from "./openParcelPredicates";
import { deactivateReleasedFulfillmentItemForConsignmentTx } from "../fulfillment/itemLifecycle";

async function openPartyShortfallTx(tx: Tx, partyId: number): Promise<Decimal> {
  const row = (
    await tx
      .select({
        v: sql<string>`COALESCE(SUM(CASE
          WHEN ${deliveryLedgerEntries.entryType} = 'SHORTFALL_ASSIGNED' THEN ${deliveryLedgerEntries.amount}
          WHEN ${deliveryLedgerEntries.entryType} = 'SHORTFALL_SETTLED' THEN -${deliveryLedgerEntries.amount}
          ELSE 0 END), 0)`,
      })
      .from(deliveryLedgerEntries)
      .where(
        and(
          eq(deliveryLedgerEntries.partyId, partyId),
          effectiveDeliveryLedgerEntrySql(),
          inArray(deliveryLedgerEntries.entryType, ["SHORTFALL_ASSIGNED", "SHORTFALL_SETTLED"]),
        ),
      )
  )[0];
  const owed = round2(money(row?.v ?? "0"));
  return owed.gt(0) ? owed : money(0);
}
import {
  appendDeliveryEvent,
  appendDeliveryLedgerEntry,
  assertConsignmentStatusTransition,
} from "./lifecycle";
import {
  deliveryCustomerCollectionIntent,
  deliveryRemitIntent,
  deliveryWriteoffIntent,
  paymentAccountRole,
} from "./posting";
import type { DeliveryTxActor } from "./types";

import {
  insertAndConsumeCardReceiptsTx,
  lockInboundCardAttemptsTx,
  normalizeInboundDeliveryTenders,
  type InboundDeliveryTenderLegInput,
} from "./inboundTenders";

/** تسوية عهدة: الجهة تدفع نقداً أو بطاقة أو تقسيماً لخفض رصيدها (عجز توريدٍ سابق أو عهدة تحصيلات متجر). */
export interface SettleInput {
  branchId: number;
  partyId: number;
  amount: string;
  shiftType?: "RECEPTION" | "RETAIL" | "PRINT_SERVICES";
  /**
   * ش-ISOLATION — الوردية/الدرج الذي سيستلم هذا النقد فعلياً.
   * يُجاوز `shiftType` والبحث الآلي بـ`actor.userId` حين يكون الفرع فيه
   * أكثر من وردية مفتوحة لموظفَين مختلفَين.
   * بدونه: السلوك الحالي (درج actor) — متوافق للخلف تماماً.
   */
  targetShiftId?: number | null;
  notes?: string | null;
  clientRequestId?: string | null;
  paymentMethod?: "CASH" | "CARD" | null;
  reference?: string | null;
  externalPaymentAttemptId?: number | null;
  externalPaymentDeviceId?: string | null;
  payments?: InboundDeliveryTenderLegInput[] | null;
}

/**
 * حارس الفرع الصفري (٢٢/٨): مديرٌ بلا فرعٍ مُسنَد كان يمرّر `branchId=0` (افتراض واجهةٍ صامت)
 * فتُكتب الإيصالات والقيود على فرعٍ لا وجود له — خارج كل تقرير وتسوية درجٍ ومطابقة مفرَّعة.
 * المال لا يُقيَّد على فرعٍ وهميّ: الرفض هنا أرخص من مطاردة قيودٍ يتيمة لاحقاً.
 */
function assertBranchAssigned(branchId: unknown, operation: string): void {
  const n = Number(branchId);
  if (!Number.isInteger(n) || n <= 0) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: `تعذّر تنفيذ عملية ${operation}`,
        why: `لا فرع مسند للعملية (المُرسَل ${String(branchId)})؛ المال لا يُقيَّد على فرعٍ وهميّ — الرفض هنا أرخص من مطاردة قيودٍ يتيمة`,
        doThis:
          "اختر الفرع صراحةً من قائمة الفروع في أعلى الشاشة، ثمّ أعد تنفيذ العملية",
      }),
    });
  }
}

export async function settleDeliveryBalance(
  input: SettleInput,
  actor: DeliveryTxActor,
) {
  return withTx(async (tx) => {
    assertBranchAssigned(input.branchId, "تسوية العهدة");
    const amount = round2(money(input.amount));
    const tenderPlan = normalizeInboundDeliveryTenders(amount, input);
    if (amount.gt(0) && !tenderPlan.grandTotal.eq(amount)) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "مجموع تقسيم الدفع لا يطابق مبلغ التسوية",
          why: `مجموع أشطر الدفع (${tenderPlan.grandTotal.toFixed(2)} د.ع) لا يطابق مبلغ تسوية العهدة (${amount.toFixed(2)} د.ع)`,
          doThis: "اضبط مبالغ النقدي والبطاقة ليتساوى مجموعهما تماماً مع مبلغ التسوية المحدد ثم أعد الحفظ",
        }),
      });
    }
    const payloadHash = idempotencyHash({
      branchId: Number(input.branchId),
      partyId: Number(input.partyId),
      amount: toDbMoney(amount),
      shiftType: input.shiftType ?? "RECEPTION",
      ...(input.targetShiftId != null ? { targetShiftId: Number(input.targetShiftId) } : {}),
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
    });
    if (input.clientRequestId) {
      const existingId = await checkIdempotency(
        tx,
        "delivery.settle",
        input.clientRequestId,
        payloadHash,
      );
      if (existingId != null) {
        const existingRows = await tx
          .select()
          .from(receipts)
          .where(eq(receipts.referenceNumber, `DLV-SETTLE-${input.partyId}`));
        const existing = existingRows.find((r) => Number(r.id) === existingId);
        const expectedReference = `DLV-SETTLE-${input.partyId}`;
        if (
          !existing ||
          Number(existing.branchId) !== Number(input.branchId) ||
          existing.referenceNumber !== expectedReference ||
          (!money(existing.amount).eq(amount) &&
            !money(existing.amount).eq(tenderPlan.cashTotal) &&
            !money(existing.amount).eq(tenderPlan.cardTotal) &&
            !tenderPlan.cardLegs.some((leg) =>
              money(existing.amount).eq(leg.amount),
            ))
        ) {
          throw new TRPCError({
            code: "CONFLICT",
            message: appErrorMessage({
              what: "تعذّر تسجيل تسوية العهدة",
              why: "مفتاح الطلب مستعمل لتسوية عهدة مختلفة (جهة أو مبلغ أو فرع)، وإتمامه يعني تنفيذ تسويتين بهويّةٍ واحدة",
              doThis:
                "حدّث شاشة «تسوية المناديب» ليُولَّد مفتاح طلبٍ جديد، ثمّ أعد إدخال التسوية",
            }),
          });
        }
        return { receiptId: existingId, idempotentReplay: true as const };
      }
    }
    if (amount.lte(0)) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعذّر تسجيل تسوية العهدة",
          why: `المبلغ يجب أن يكون موجباً، والقيمة المُرسَلة ${amount.toString()}`,
          doThis: "أدخل مبلغاً موجباً في «مبلغ التسوية» ثمّ أعد الحفظ",
        }),
      });
    }
    const lockedCardAttempts = await lockInboundCardAttemptsTx(
      tx,
      input.branchId,
      tenderPlan.cardLegs,
      actor,
    );
    let resolvedCash: {
      shiftId: number | null;
      cashBucket: "DRAWER" | "TREASURY" | null;
    } = { shiftId: null, cashBucket: null };
    if (tenderPlan.cashTotal.gt(0)) {
      const src = await shiftIdForCashTx(
        tx,
        {
          userId: actor.userId,
          branchId: actor.branchId ?? undefined,
          role: actor.role,
        },
        input.branchId,
        "تسوية عهدة مندوب",
        input.shiftType ?? "RECEPTION",
        input.targetShiftId, // ش-ISOLATION: الدرج الصريح من الواجهة (إن وُجد)
      );
      await lockCashSourceForUpdate(tx, {
        branchId: input.branchId,
        cashBucket: src.cashBucket,
        shiftId: src.shiftId,
      });
      resolvedCash = src;
    }
    const party = (
      await tx
        .select()
        .from(deliveryParties)
        .where(eq(deliveryParties.id, input.partyId))
        .for("update")
        .limit(1)
    )[0];
    if (!party) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "تعذّر تسجيل تسوية العهدة",
          why: `جهة التوصيل رقم ${input.partyId} غير موجودة أو أُزيلت`,
          doThis:
            "افتح شاشة «مناديب التوصيل» واختر جهةً موجودة، أو أنشئ الجهة أوّلاً",
        }),
      });
    }
    if (input.clientRequestId) {
      const replayAfterLock = await checkIdempotency(
        tx,
        "delivery.settle",
        input.clientRequestId,
        payloadHash,
      );
      if (replayAfterLock != null)
        return { receiptId: replayAfterLock, idempotentReplay: true as const };
    }
    // م١ (PR-3): التسويةُ الحرّة تقرأ «النقد بيد الجهة» من المصدر الذي يقرّره العلَم (`cashSource.ts`).
    const balance = (await partyCashInHandTx(tx, party)).effective;
    if (
      party.branchId != null &&
      Number(party.branchId) !== Number(input.branchId)
    ) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعذّر تسجيل تسوية العهدة",
          why: `جهة التوصيل تخصّ فرعاً آخر (فرع ${party.branchId}) لا فرع التسوية (${input.branchId})؛ التسوية على فرعٍ آخر تُشوّه أرباح كلا الفرعين`,
          doThis:
            "افتح شاشة التسوية من فرع الجهة، أو اختر جهةً تخصّ فرع التسوية",
        }),
      });
    }
    if (amount.gt(balance)) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "تعذّر تسجيل تسوية العهدة",
          why: `مبلغ التسوية (${amount.toFixed(2)}) يتجاوز عهدة المندوب القائمة (${balance.toFixed(2)})`,
          doThis:
            "خفّض المبلغ حتى يساوي العهدة الحاليّة أو أقلّ منها، وإن كان المندوب أوصل مالاً زائداً فاطلب من المدير مراجعة رصيده",
        }),
      });
    }
    // حوكمة ٩/٨ — التسوية الحرّة على العهدة السائبة فقط: نقدُ إرساليةٍ مفتوحة يُستلَم حصراً من
    // شاشة «تسوية المناديب» (التوريد) كي تُقيَّد فاتورتُه وتُخفَّض ذمّة عميله وتُقفَل إرساليته.
    // بدون هذا الحارس كان زرّ «تسوية» يصفّر العهدة ويترك الفاتورة PENDING للأبد وكشف العميل
    // يطالبه بما دفعه للمندوب فعلاً. (عهدة المتجر بلا إرساليات ⇒ سائبة بطبيعتها — لا تتأثّر.)
    const backed = await consignmentBackedBalance(tx, input.partyId);
    const loose = round2(balance.minus(backed));
    if (amount.gt(loose)) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "تعذّر تسجيل تسوية العهدة",
          why: `المبلغ (${amount.toFixed(2)}) يتجاوز العهدة السائبة (${loose.toFixed(2)}) — ${backed.toFixed(2)} من عهدة الجهة مرتبطة بإرساليات مفتوحة، وتصفيتها هنا تُبقي فواتيرها غير مسدَّدة وذمم عملائها قائمة`,
          doThis:
            "افتح شاشة «تسوية المناديب» ثمّ زرّ «توريد بالإرسالية» لتُقيَّد كل فاتورةٍ بمبلغها؛ والباقي السائب يُسوَّى من هذا الزرّ",
        }),
      });
    }

    let cashReceiptId: number | null = null;
    if (tenderPlan.cashTotal.gt(0) && resolvedCash.cashBucket != null) {
      const rIn = await tx.insert(receipts).values({
        branchId: input.branchId,
        shiftId: resolvedCash.shiftId,
        direction: "IN",
        amount: toDbMoney(tenderPlan.cashTotal),
        paymentMethod: "CASH",
        cashBucket: resolvedCash.cashBucket,
        status: "COMPLETED",
        approvalStatus: "APPROVED",
        partyType: "OTHER",
        referenceNumber: `DLV-SETTLE-${input.partyId}`,
        description: input.notes ?? `تسوية عهدة جهة توصيل #${input.partyId}`,
        createdBy: actor.userId,
      });
      cashReceiptId = extractInsertId(rIn);
    }
    const cardReceiptIds = await insertAndConsumeCardReceiptsTx(tx, {
      branchId: input.branchId,
      shiftId: resolvedCash.shiftId,
      referenceNumber: `DLV-SETTLE-${input.partyId}`,
      description: input.notes ?? `تسوية عهدة جهة توصيل #${input.partyId}`,
      lockedCardAttempts,
      actor,
      deliveryCollection: {
        kind: "BALANCE_SETTLE",
        partyId: input.partyId,
      },
    });
    const receiptId = cashReceiptId ?? cardReceiptIds[0]!;
    const receiptIds = [
      ...(cashReceiptId != null ? [cashReceiptId] : []),
      ...cardReceiptIds,
    ];
    const openShortfall = await openPartyShortfallTx(tx, input.partyId);
    const shortfallPortion = round2(Decimal.min(amount, openShortfall));
    const cashPortion = round2(amount.minus(shortfallPortion));
    await adjustDeliveryBalance(tx, input.partyId, amount.neg());
    if (shortfallPortion.gt(0)) {
      await appendDeliveryLedgerEntry(tx, {
        eventKey: `PARTY:${input.partyId}:SHORTFALL_SETTLED:RECEIPT:${receiptId}`,
        partyId: input.partyId,
        branchId: input.branchId,
        entryType: "SHORTFALL_SETTLED",
        amount: toDbMoney(shortfallPortion),
        actorUserId: actor.userId,
        notes: input.notes ?? "Loose delivery shortfall settlement",
      });
    }
    if (cashPortion.gt(0)) {
      await appendDeliveryLedgerEntry(tx, {
        eventKey: `PARTY:${input.partyId}:COD_REMITTED:RECEIPT:${receiptId}`,
        partyId: input.partyId,
        branchId: input.branchId,
        entryType: "COD_REMITTED",
        amount: toDbMoney(cashPortion),
        actorUserId: actor.userId,
        notes: input.notes ?? "Loose delivery custody remittance",
      });
    }
    if (tenderPlan.cashTotal.gt(0) && resolvedCash.cashBucket != null) {
      await postEntry(tx, {
        entryType: "DELIVERY_REMIT",
        dedupeKey: `DELIVERY_SETTLE:${cashReceiptId ?? receiptId}`,
        postingIntent: deliveryRemitIntent(
          tenderPlan.cashTotal,
          resolvedCash.cashBucket,
          "CASH",
        ),
        postingSourceComponents: {
          roleDebits: {
            [paymentAccountRole("CASH", resolvedCash.cashBucket)]:
              tenderPlan.cashTotal,
          },
          roleCredits: { DELIVERY_FLOAT: tenderPlan.cashTotal },
        },
        branchId: input.branchId,
        deliveryPartyId: input.partyId,
        receiptId: cashReceiptId ?? receiptId,
        amount: tenderPlan.cashTotal,
        notes: "تسوية عهدة جهة توصيل",
      });
    }
    if (tenderPlan.cardTotal.gt(0)) {
      const cardRefId = cardReceiptIds[0] ?? receiptId;
      await postEntry(tx, {
        entryType: "DELIVERY_REMIT",
        dedupeKey: tenderPlan.cashTotal.gt(0)
          ? `DELIVERY_SETTLE:CARD:${cardRefId}`
          : `DELIVERY_SETTLE:${cardRefId}`,
        postingIntent: deliveryRemitIntent(tenderPlan.cardTotal, null, "CARD"),
        postingSourceComponents: {
          roleDebits: {
            CARD_BANK: tenderPlan.cardTotal,
          },
          roleCredits: { DELIVERY_FLOAT: tenderPlan.cardTotal },
        },
        branchId: input.branchId,
        deliveryPartyId: input.partyId,
        receiptId: cardRefId,
        amount: tenderPlan.cardTotal,
        notes: "تسوية عهدة جهة توصيل بالبطاقة",
      });
    }
    if (input.clientRequestId)
      await recordIdempotencyKey(
        tx,
        "delivery.settle",
        input.clientRequestId,
        receiptId,
        payloadHash,
      );
    return {
      receiptId,
      receiptIds,
      paymentMethod: tenderPlan.effectiveMethod,
      cashSettled: tenderPlan.cashTotal.toFixed(2),
      cardSettled: tenderPlan.cardTotal.toFixed(2),
      partyBalanceAfter: balance.minus(amount).toFixed(2),
    };
  });
}

/** شطب عجز عهدة كمصروف (مدير فقط، بلا نقد). consignmentId يوجّه الشطب لإرسالية بعينها. */
export interface WriteOffInput {
  branchId: number;
  partyId: number;
  amount: string;
  reason: string;
  /** إثباتٌ وصفيّ أو رابط مرفق؛ يلزم واحدٌ منهما على الأقل. */
  evidenceNote?: string | null;
  attachmentUrl?: string | null;
  /** شطب موجَّه: يقفل الإرسالية WRITTEN_OFF ويقيّد فاتورتها (المندوب حصّل وضيّع). */
  consignmentId?: number | null;
  clientRequestId?: string | null;
}

const WRITE_OFF_SOD_EVENT_TYPES = [
  "ASSIGNED",
  "OUT_FOR_DELIVERY",
  "DELIVERED",
  "SUPPLEMENTARY_COLLECTION",
  "COUNTER_SETTLED",
] as const;

const WRITE_OFF_SOD_LEDGER_TYPES = [
  "COD_ASSIGNED",
  "COD_COLLECTED",
  "COD_REMITTED",
  "SHORTFALL_ASSIGNED",
] as const;

function normalizedWriteOffEvidence(input: WriteOffInput): {
  reason: string;
  evidenceNote: string | null;
  attachmentUrl: string | null;
  summary: string;
} {
  const reason = input.reason?.trim() ?? "";
  const evidenceNote = input.evidenceNote?.trim() || null;
  const attachmentUrl = input.attachmentUrl?.trim() || null;
  if (reason.length < 3) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "تعذّر شطب عهدة COD",
        why: `سبب الشطب يجب أن يكون 3 أحرف على الأقل، والقيمة المُرسَلة ${reason.length} حرفاً`,
        doThis:
          "اكتب سبباً واضحاً للشطب (مثلاً: «المندوب أقرّ بضياع النقد») في «سبب الشطب»، ثمّ أعد الحفظ",
      }),
    });
  }
  if (!evidenceNote && !attachmentUrl) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "تعذّر شطب عهدة COD",
        why: "شطبُ العهدة يلزمه إثباتٌ موثَّق: وصف الإثبات فارغ ورابط المرفق فارغ معاً",
        doThis:
          "اكتب وصف الإثبات (بلاغ/محضر/إقرار) أو ألصق رابط المرفق، ثمّ أعد الحفظ",
      }),
    });
  }
  const evidence = [
    evidenceNote ? `إثبات: ${evidenceNote}` : null,
    attachmentUrl ? `مرفق: ${attachmentUrl}` : null,
  ]
    .filter(Boolean)
    .join(" | ");
  return {
    reason,
    evidenceNote,
    attachmentUrl,
    summary: `${reason} | ${evidence}`,
  };
}

/**
 * الحزام الخادمي لفصل مهام الشطب: حتى الأدمن لا يشطب عهدةً كان هو من أنشأها أو
 * أثبت تسليمها/تحصيلها أو استلم توريدها/سوّاها. لا نعتمد على إخفاء زر الواجهة.
 */
async function assertWriteOffSegregation(
  tx: Tx,
  input: WriteOffInput,
  actor: DeliveryTxActor,
  consignment: typeof deliveryConsignments.$inferSelect | null,
): Promise<void> {
  // المالك النشط معفى من قيد فصل المهام التاريخي (متوافق مع استثناء المالك في writeoffRequests.ts)
  // كي لا يُغلق باب الشطب في منشأة ذات مالك وحيد.
  if (actor.isOwner === true) {
    return;
  }
  if (consignment) {
    if (
      consignment.dispatchedBy != null &&
      Number(consignment.dispatchedBy) === actor.userId
    ) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: appErrorMessage({
          what: "تعذّر شطب عهدة الإرسالية",
          why: "أنت من أرسل الإرسالية للمندوب، وفصل المهام يمنعك من اعتماد شطب عهدةٍ أرسلتها بنفسك",
          doThis:
            "اطلب من مدير التوصيل أو المالك اعتماد الشطب من شاشة «طلبات شطب عهدة COD»",
        }),
      });
    }
    const [eventByActor] = await tx
      .select({ id: deliveryEvents.id })
      .from(deliveryEvents)
      .where(
        and(
          eq(deliveryEvents.consignmentId, Number(consignment.id)),
          eq(deliveryEvents.actorUserId, actor.userId),
          inArray(deliveryEvents.eventType, [...WRITE_OFF_SOD_EVENT_TYPES]),
        ),
      )
      .limit(1);
    if (eventByActor) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: appErrorMessage({
          what: "تعذّر شطب عهدة الإرسالية",
          why: "أنت من أثبت التسليم أو التحصيل لهذه الإرسالية، وفصل المهام يمنع من أثبت الحدث من اعتماد شطب عهدتها",
          doThis:
            "اطلب من مدير التوصيل أو المالك اعتماد الشطب من شاشة «طلبات شطب عهدة COD»",
        }),
      });
    }
    const [ledgerByActor] = await tx
      .select({ id: deliveryLedgerEntries.id })
      .from(deliveryLedgerEntries)
      .where(
        and(
          eq(deliveryLedgerEntries.consignmentId, Number(consignment.id)),
          eq(deliveryLedgerEntries.createdBy, actor.userId),
          inArray(deliveryLedgerEntries.entryType, [
            ...WRITE_OFF_SOD_LEDGER_TYPES,
          ]),
        ),
      )
      .limit(1);
    if (ledgerByActor) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: appErrorMessage({
          what: "تعذّر شطب عهدة الإرسالية",
          why: "أنت من سجّل قيداً على عهدة هذه الإرسالية (تحصيل/توريد)، وفصل المهام يمنع من سجّل القيد من اعتماد شطبها",
          doThis:
            "اطلب من مدير التوصيل أو المالك اعتماد الشطب من شاشة «طلبات شطب عهدة COD»",
        }),
      });
    }
    const [remittanceByActor] = await tx
      .select({ id: deliveryRemittances.id })
      .from(deliveryRemittanceLines)
      .innerJoin(
        deliveryRemittances,
        eq(deliveryRemittances.id, deliveryRemittanceLines.remittanceId),
      )
      .where(
        and(
          eq(deliveryRemittanceLines.consignmentId, Number(consignment.id)),
          eq(deliveryRemittances.receivedBy, actor.userId),
        ),
      )
      .limit(1);
    if (remittanceByActor) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: appErrorMessage({
          what: "تعذّر شطب عهدة الإرسالية",
          why: "أنت من استلم توريدَ هذه الإرسالية، وفصل المهام يمنع مستلم التوريد من اعتماد شطب عهدتها",
          doThis:
            "اطلب من مدير التوصيل أو المالك اعتماد الشطب من شاشة «طلبات شطب عهدة COD»",
        }),
      });
    }
    return;
  }

  // حصر فحص فصل المهام للعهدة السائبة بالدورة المفتوحة الحالية (بعد آخر تسوية/شطب سابق)
  // بدلاً من الحظر الأبدي لكل مستخدم سبق له تسجيل سند تسوية تاريخي للجهة.
  const [lastClearance] = await tx
    .select({ lastAt: sql<Date | null>`MAX(${deliveryLedgerEntries.createdAt})` })
    .from(deliveryLedgerEntries)
    .where(
      and(
        eq(deliveryLedgerEntries.partyId, input.partyId),
        isNull(deliveryLedgerEntries.consignmentId),
        inArray(deliveryLedgerEntries.entryType, ["COD_WRITTEN_OFF", "SHORTFALL_SETTLED"]),
      ),
    );
  const sinceAt = lastClearance?.lastAt ?? null;
  const [looseLedgerByActor] = await tx
    .select({ id: deliveryLedgerEntries.id })
    .from(deliveryLedgerEntries)
    .where(
      and(
        eq(deliveryLedgerEntries.partyId, input.partyId),
        isNull(deliveryLedgerEntries.consignmentId),
        eq(deliveryLedgerEntries.createdBy, actor.userId),
        inArray(deliveryLedgerEntries.entryType, [
          ...WRITE_OFF_SOD_LEDGER_TYPES,
        ]),
        ...(sinceAt ? [sql`${deliveryLedgerEntries.createdAt} > ${sinceAt}`] : []),
      ),
    )
    .limit(1);
  const [settlementByActor] = await tx
    .select({ id: receipts.id })
    .from(receipts)
    .where(
      and(
        eq(receipts.createdBy, actor.userId),
        eq(receipts.referenceNumber, `DLV-SETTLE-${input.partyId}`),
        ...(sinceAt ? [sql`${receipts.createdAt} > ${sinceAt}`] : []),
      ),
    )
    .limit(1);
  if (looseLedgerByActor || settlementByActor) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: appErrorMessage({
        what: "تعذّر شطب العهدة السائبة",
        why: "أنت من حصّل أو ورّد أو سوّى العهدة السائبة لهذه الجهة، وفصل المهام يمنع من مسّها من اعتماد شطبها",
        doThis:
          "اطلب من مدير التوصيل أو المالك اعتماد الشطب من شاشة «طلبات شطب عهدة COD»",
      }),
    });
  }
}

/**
 * نواة الشطب داخل معاملة يملكها المستدعي. تستعملها دورة الاعتماد كي يكون ختم الطلب
 * والأثر المالي/التشغيلي وحدة ذرّية واحدة، ويبقى الغلاف العام متوافقاً مع المستدعين القدماء.
 */
export async function writeOffDeliveryShortfallInTx(
  tx: Tx,
  input: WriteOffInput,
  actor: DeliveryTxActor,
  options: {
    /** بعد قفل الجهة وقبل أي أثر؛ دورة الاعتماد تقفل الطلب وتطابق نسخته هنا. */
    beforeApply?: (party: typeof deliveryParties.$inferSelect) => Promise<void>;
    /** رمز داخلي لا يمرّ من API: الراوتر والخدمة أثبتا طلب تحكم معتمداً. */
    controlRequestAuthorized?: boolean;
  } = {},
) {
  if (actor.role !== "admin" && options.controlRequestAuthorized !== true) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: appErrorMessage({
        what: "تعذّر شطب عهدة COD",
        why: "شطب عهدة COD مباشرةً محصورٌ بالمالك/الأدمن، ولمن دونهما مسارُ طلبٍ يعتمده مدير التوصيل",
        doThis:
          "افتح شاشة «طلبات شطب عهدة COD» وأنشئ طلباً بمبلغه وسببه، ثمّ ينفّذه مدير التوصيل أو المالك",
      }),
    });
  }
  assertBranchAssigned(input.branchId, "شطب العجز");
  const amount = round2(money(input.amount));
  const evidence = normalizedWriteOffEvidence(input);
  // ٩/٨ — payloadHash (كان findIdempotentRefId بلا hash): إعادة نفس المفتاح بمبلغ/سبب مختلف
  // كانت تعود «نجاحاً» صامتاً دون تطبيق — المدير يظنّ العجز الجديد مشطوباً وهو قائم.
  const payloadHash = idempotencyHash({
    branchId: Number(input.branchId),
    partyId: Number(input.partyId),
    amount: toDbMoney(amount),
    consignmentId:
      input.consignmentId != null ? Number(input.consignmentId) : null,
    reason: evidence.reason,
    evidenceNote: evidence.evidenceNote,
    attachmentUrl: evidence.attachmentUrl,
  });
  if (input.clientRequestId) {
    const existingId = await checkIdempotency(
      tx,
      "delivery.writeoff",
      input.clientRequestId,
      payloadHash,
    );
    if (existingId != null)
      return { partyId: input.partyId, idempotentReplay: true as const };
  }
  const party = (
    await tx
      .select()
      .from(deliveryParties)
      .where(eq(deliveryParties.id, input.partyId))
      .for("update")
      .limit(1)
  )[0];
  if (!party) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: appErrorMessage({
        what: "تعذّر شطب عهدة COD",
        why: `جهة التوصيل رقم ${input.partyId} غير موجودة أو أُزيلت`,
        doThis: "افتح شاشة «مناديب التوصيل» واختر جهةً موجودة",
      }),
    });
  }
  if (amount.lte(0)) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "تعذّر شطب عهدة COD",
        why: `مبلغ الشطب يجب أن يكون موجباً، والقيمة المُرسَلة ${amount.toString()}`,
        doThis: "أدخل مبلغاً موجباً في «مبلغ الشطب» ثمّ أعد الحفظ",
      }),
    });
  }
  // ٩/٨ — اتساق الفرع (مرآة settle/remit): خسارة الشطب كانت تقع على فرع الفاعل ولو خصّت
  // الجهةُ فرعاً آخر ⇒ أرباح الفروع المقارنة تكذب بلا أيّ انحراف في رصيد الجهة يكشفها.
  if (
    party.branchId != null &&
    Number(party.branchId) !== Number(input.branchId)
  ) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "تعذّر شطب عهدة COD",
        why: `جهة التوصيل تخصّ فرعاً آخر (فرع ${party.branchId}) لا فرع الشطب (${input.branchId})؛ خسارة الشطب على فرعٍ آخر تُشوّه أرباح كلا الفرعين`,
        doThis: "افتح الشطب من فرع الجهة، أو اختر جهةً تخصّ فرع الشطب",
      }),
    });
  }
  if (amount.gt(round2(money(party.currentBalance)))) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "تعذّر شطب عهدة COD",
        why: `الشطب (${amount.toFixed(2)}) يتجاوز عهدة الجهة القائمة (${round2(money(party.currentBalance)).toFixed(2)})؛ لا نشطب مالاً لا يوجد أصلاً`,
        doThis: "خفّض مبلغ الشطب حتى يساوي العهدة أو أقلّ منها",
      }),
    });
  }
  await options.beforeApply?.(party);

  let invoiceId: number | null = null;
  if (input.consignmentId != null) {
    // شطب موجَّه — دلالته «الزبون سدّد للمندوب والمندوب ضيّع النقد»: نغلق القصّة الثلاثية
    // كاملةً (عهدة/فاتورة/إرسالية) وإلا بقيت الإرسالية زومبي في شاشة التوريد تقبل توريداً
    // لاحقاً يقلب الرصيد سالباً ويُبقي خسارة الشطب مقيَّدة عن دينارٍ وصل (مراجعة عدائية ٩/٨).
    const cn = (
      await tx
        .select()
        .from(deliveryConsignments)
        .where(eq(deliveryConsignments.id, Number(input.consignmentId)))
        .for("update")
        .limit(1)
    )[0];
    if (!cn) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "تعذّر شطب عهدة الإرسالية",
          why: `الإرسالية رقم ${input.consignmentId} غير موجودة أو أُزيلت`,
          doThis: "افتح شاشة «تسوية المناديب» واختر إرساليةً موجودة",
        }),
      });
    }
    if (Number(cn.partyId) !== Number(input.partyId)) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعذّر شطب عهدة الإرسالية",
          why: `الإرسالية مسجَّلة على جهةٍ أخرى (جهة ${cn.partyId}) لا الجهة المُختارة (${input.partyId})`,
          doThis:
            "اختر إرساليةً تخصّ نفس الجهة، أو غيّر الجهة لتطابق إرساليتها",
        }),
      });
    }
    if (Number(cn.branchId) !== Number(input.branchId)) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعذّر شطب عهدة الإرسالية",
          why: `الإرسالية تخصّ فرعاً آخر (فرع ${cn.branchId}) لا فرع الشطب (${input.branchId})`,
          doThis:
            "افتح الشطب من فرع الإرسالية، أو اختر إرساليةً تخصّ نفس الفرع",
        }),
      });
    }
    if (
      cn.parcelStatus !== "DELIVERED" ||
      (cn.moneyStatus !== "UNSETTLED" && cn.moneyStatus !== "PARTIAL")
    ) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: `تعذّر شطب عهدة الإرسالية ${cn.consignmentNumber}`,
          why: `الإرسالية إمّا قبل إثبات التسليم الفعلي (parcelStatus=${cn.parcelStatus}) أو بعد إغلاقها المالي (moneyStatus=${cn.moneyStatus})؛ الشطب لعجزٍ مثبت التسليم لا لإرساليةٍ في الطريق`,
          doThis:
            "أثبت تسليم الإرسالية أوّلاً من شاشة «التوصيل»، أو راجع حالتها الماليّة قبل الشطب",
        }),
      });
    }
    await assertWriteOffSegregation(tx, input, actor, cn);
    // The party and consignment are locked above. Counter receipts and assigned
    // shortfalls are separate settlements, not courier cash to write off again.
    const remaining = round2(
      Decimal.max(
        money(cn.codAmount)
          .minus(money(cn.collectedAmount))
          .minus(money(cn.counterSettledAmount))
          .minus(await shortfallAssignedForConsignmentTx(tx, Number(cn.id))),
        0,
      ),
    );
    if (!amount.eq(remaining)) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: `تعذّر شطب عهدة الإرسالية ${cn.consignmentNumber}`,
          why: `شطب الإرسالية يكون بكامل متبقّيها (${remaining.toFixed(2)})؛ المُرسَل ${amount.toFixed(2)} لا يطابقه`,
          doThis:
            "غيّر المبلغ إلى كامل المتبقّي، أو إن كان المندوب حصّل جزءاً وأتلف الباقي، ورّد المُحصَّل أوّلاً من «تسوية المناديب» ثمّ اشطب المتبقّي",
        }),
      });
    }
    if (cn.fulfillmentRequestId != null) {
      const [custody] = await tx
        .select({
          amount: sql<string>`COALESCE(SUM(CASE WHEN ${deliveryLedgerEntries.entryType}='COD_COLLECTED' THEN ${deliveryLedgerEntries.amount} WHEN ${deliveryLedgerEntries.entryType} IN ('COD_REMITTED','COD_WRITTEN_OFF') THEN -${deliveryLedgerEntries.amount} ELSE 0 END),0)`,
        })
        .from(deliveryLedgerEntries)
        .where(eq(deliveryLedgerEntries.consignmentId, cn.id));
      if (amount.gt(money(custody?.amount ?? "0")))
        throw fulfillmentError(
          "الشطب يتجاوز النقد المحصل المثبت غير المورد؛ راجع عجز الجهة والتخصيصات قبل الشطب",
        );
      await tx
        .update(deliveryConsignments)
        .set({
          collectedAmount: toDbMoney(money(cn.collectedAmount).plus(amount)),
          status: "WRITTEN_OFF",
          moneyStatus: "WRITTEN_OFF",
          settledAt: new Date(),
        })
        .where(eq(deliveryConsignments.id, cn.id));
      await adjustDeliveryBalance(tx, input.partyId, amount.negated());
      await appendDeliveryLedgerEntry(tx, {
        eventKey: `CN:${cn.id}:COD_WRITTEN_OFF`,
        partyId: input.partyId,
        consignmentId: cn.id,
        branchId: input.branchId,
        entryType: "COD_WRITTEN_OFF",
        amount: toDbMoney(amount),
        actorUserId: actor.userId,
        notes: evidence.summary.slice(0, 500),
      });
      await appendDeliveryEvent(tx, {
        eventKey: `CN:${cn.id}:MONEY_WRITTEN_OFF`,
        consignmentId: cn.id,
        eventType: "MONEY_WRITTEN_OFF",
        fromMoneyStatus: cn.moneyStatus,
        toMoneyStatus: "WRITTEN_OFF",
        actorUserId: actor.userId,
        payload: {
          reason: evidence.reason,
          evidenceNote: evidence.evidenceNote,
          attachmentUrl: evidence.attachmentUrl,
        },
      });
      await postEntry(tx, {
        entryType: "DELIVERY_WRITEOFF",
        branchId: input.branchId,
        deliveryPartyId: input.partyId,
        invoiceId: cn.invoiceId,
        amount,
        cost: amount,
        profit: amount.negated(),
        createdBy: actor.userId,
        dedupeKey: `DELIVERY_WRITEOFF:CN:${cn.id}`,
        notes: evidence.summary,
        postingIntent: deliveryWriteoffIntent(amount),
      });
      // إغلاق ثغرة بقاء ذمّة العميل مفتوحة لشحنات fulfillmentRequestId != null الموروثة عند الشطب:
      let settledWriteoffInvoicePart = money(0);
      if (cn.invoiceId != null) {
        const reqInvId = Number(cn.invoiceId);
        const [reqInv] = await tx
          .select({
            total: invoices.total,
            paidAmount: invoices.paidAmount,
            returnedTotal: invoices.returnedTotal,
            customerId: invoices.customerId,
          })
          .from(invoices)
          .where(eq(invoices.id, reqInvId))
          .for("update")
          .limit(1);
        if (reqInv) {
          const priorCredits = await tx
            .select({ amount: accountingEntries.amount })
            .from(accountingEntries)
            .where(
              and(
                eq(accountingEntries.entryType, "PAYMENT_IN"),
                consignmentCustomerCreditDedupeFilter(Number(cn.id), { invoiceId: reqInvId }),
              ),
            );
          const alreadyCredited = round2(
            priorCredits.reduce((s, r) => s.plus(money(r.amount)), money(0)),
          );
          const reqInvRem = round2(
            Decimal.max(
              0,
              money(reqInv.total)
                .minus(money(reqInv.returnedTotal ?? "0"))
                .minus(money(reqInv.paidAmount)),
            ),
          );
          const uncreditedBudget = Decimal.max(0, round2(amount.minus(alreadyCredited)));
          settledWriteoffInvoicePart = Decimal.min(uncreditedBudget, reqInvRem);
          if (settledWriteoffInvoicePart.gt(0)) {
            const newPaid = round2(money(reqInv.paidAmount).plus(settledWriteoffInvoicePart));
            await tx
              .update(invoices)
              .set({
                paidAmount: toDbMoney(newPaid),
                status: computeInvoiceStatus(
                  String(reqInv.total),
                  toDbMoney(newPaid),
                  String(reqInv.returnedTotal ?? "0"),
                ),
                paymentDate: new Date(),
                paymentMethod: sql`COALESCE(${invoices.paymentMethod}, 'CASH')`,
              })
              .where(eq(invoices.id, reqInvId));
            await postEntry(tx, {
              entryType: "PAYMENT_IN",
              dedupeKey: `PAYMENT_IN:WRITEOFF:CN:${cn.id}`,
              postingIntent: deliveryCustomerCollectionIntent(settledWriteoffInvoicePart),
              branchId: input.branchId,
              invoiceId: reqInvId,
              customerId: reqInv.customerId != null ? Number(reqInv.customerId) : null,
              deliveryPartyId: input.partyId,
              amount: settledWriteoffInvoicePart,
              notes: `تسوية شطب عهدة طلب موحّد — إرسالية ${cn.consignmentNumber}`,
            });
            if (reqInv.customerId != null) {
              await adjustCustomerBalance(tx, Number(reqInv.customerId), settledWriteoffInvoicePart.neg());
            }
          }
        }
      }
      const leftoverForCharges = round2(Decimal.max(0, amount.minus(settledWriteoffInvoicePart)));
      if (leftoverForCharges.gt(0)) {
        await settleLegacyRemittedChargesTx(
          tx,
          {
            consignmentId: Number(cn.id),
            partyId: input.partyId,
            branchId: input.branchId,
            receiptId: null,
            amount: toDbMoney(leftoverForCharges),
            remittanceId: 0,
          },
          { userId: actor.userId, branchId: input.branchId, role: actor.role },
        );
      }
      if (input.clientRequestId)
        await recordIdempotencyKey(
          tx,
          "delivery.writeoff",
          input.clientRequestId,
          input.partyId,
          payloadHash,
        );
      return {
        partyId: input.partyId,
        partyBalanceAfter: toDbMoney(money(party.currentBalance).minus(amount)),
      };
    }
    invoiceId = Number(cn.invoiceId);
    // الفاتورة تُقيَّد بالمبلغ (الزبون دفع للمندوب — ذمّته تُبرَّأ) والخسارة على المكتبة.
    const inv = (
      await tx
        .select({
          total: invoices.total,
          paidAmount: invoices.paidAmount,
          returnedTotal: invoices.returnedTotal,
          customerId: invoices.customerId,
        })
        .from(invoices)
        .where(eq(invoices.id, invoiceId))
        .for("update")
        .limit(1)
    )[0];
    if (!inv) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "تعذّر شطب عهدة الإرسالية",
          why: `فاتورة الإرسالية رقم ${invoiceId} غير موجودة أو أُزيلت (خللٌ في ربط الإرسالية بمستند بيعها)`,
          doThis:
            "راجع المدير أو مدير النظام (admin) لإصلاح ربط الإرسالية بفاتورتها",
        }),
      });
    }
    // «الحزام الثاني» (مراجعة عدائية ٩/٨ — مرآة remittance.ts حرفياً): codAmount لُقط لحظة
    // الإرسال وقد ينحرف عن الفاتورة الحيّة (مرتجع جزئي قبل الإسناد، أو تسديد كاونتري سابق
    // لحارس sales.pay). القيد المالي (paidAmount/ذمّة العميل/الخسارة) يُسقَف بمتبقّي الفاتورة
    // **الحيّ** — والفائض عهدةٌ وهمية تُصفّى بلا قيد فاتورة ولا خسارة (لم تكن مالاً مستحقاً
    // أصلاً). بدونه: paidAmount > الصافي، ذمّة العميل تنقلب سالبة، وخسارةٌ عن دينارٍ لم يوجد.
    const invRemaining = round2(
      money(inv.total)
        .minus(money(inv.returnedTotal ?? "0"))
        .minus(money(inv.paidAmount)),
    );
    const realPart = amount.lte(invRemaining)
      ? amount
      : invRemaining.gt(0)
        ? invRemaining
        : round2(money("0"));
    if (realPart.gt(0)) {
      const newPaid = round2(money(inv.paidAmount).plus(realPart));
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
        .where(eq(invoices.id, invoiceId));
      await postEntry(tx, {
        entryType: "PAYMENT_IN",
        dedupeKey: `PAYMENT_IN:WRITEOFF:CN:${cn.id}`,
        postingIntent: deliveryCustomerCollectionIntent(realPart),
        branchId: input.branchId,
        invoiceId,
        customerId: inv.customerId != null ? Number(inv.customerId) : null,
        deliveryPartyId: input.partyId,
        amount: realPart,
        notes: `تسوية شطب عهدة — إرسالية ${cn.consignmentNumber}`,
      });
      if (inv.customerId != null)
        await adjustCustomerBalance(tx, Number(inv.customerId), realPart.neg());
    }
    const writeoffChargeBudget = round2(Decimal.max(0, amount.minus(realPart)));
    if (writeoffChargeBudget.gt(0)) {
      await settleLegacyRemittedChargesTx(
        tx,
        {
          consignmentId: Number(cn.id),
          partyId: input.partyId,
          branchId: input.branchId,
          receiptId: null,
          amount: toDbMoney(writeoffChargeBudget),
          remittanceId: 0,
        },
        { userId: actor.userId, branchId: input.branchId, role: actor.role },
      );
    }
    assertConsignmentStatusTransition(cn.status, "WRITTEN_OFF");
    await tx
      .update(deliveryConsignments)
      .set({
        collectedAmount: toDbMoney(
          round2(money(cn.collectedAmount).plus(realPart)),
        ),
        status: "WRITTEN_OFF",
        moneyStatus: "WRITTEN_OFF",
        settledAt: new Date(),
      })
      .where(eq(deliveryConsignments.id, Number(cn.id)));
    await deactivateReleasedFulfillmentItemForConsignmentTx(tx, cn);
    await syncInvoiceSadaqahInTx(tx, invoiceId, actor.userId);
    // **الخسارة الحقيقية = ما كان مالاً فعلاً** (٢٢/٨ — كان القيد يمرّر cost=amount كاملاً
    // فيضخّم P&L بالجزء الوهمي، وسقفُ recoverDeliveryWriteOff — المبنيُّ على Σcost — يسمح
    // تبعاً باسترداد نقدٍ لم يوجد). مكوّناها:
    //   ① realPart: ذمّةٌ حيّة تُبرَّأ الآن (الزبون دفع للمندوب) — إسقاطُها خسارة.
    //   ② custodyHeld: نقدٌ مثبتُ التحصيل بدليل دفتر التوصيل (Σ COD_COLLECTED − Σ COD_REMITTED
    //      − Σ COD_RETURNED
    //      لهذه الإرسالية) ضاع بيد المندوب — خسارةُ نقدٍ حقيقيّ ولو كانت الفاتورة مسدَّدةً
    //      سلفاً لحظةَ التسليم (المسار الحديث: realPart=0 هناك دائماً والخسارةُ واقعة).
    // وما زاد عنهما انحرافُ codAmount عن الواقع (مرتجع/تسديد سبق الإسناد بلا علم الإرسالية)
    // — يُصفّى بلا خسارةٍ ولا استرداد. وقيد WRITEOFF يبقى بكامل المبلغ (صيغة مطابقة العهدة
    // DISPATCH−REMIT−WRITEOFF في reconcileDeliveryFloat تتطلبه) وcost/profit على الحقيقي وحده.
    const custodyRow = (
      await tx
        .select({
          v: sql<string>`COALESCE(SUM(CASE
              WHEN ${deliveryLedgerEntries.entryType} = 'COD_COLLECTED' THEN ${deliveryLedgerEntries.amount}
              WHEN ${deliveryLedgerEntries.entryType} IN ('COD_REMITTED','COD_RETURNED') THEN -${deliveryLedgerEntries.amount}
              ELSE 0 END), 0)`,
        })
        .from(deliveryLedgerEntries)
        .where(
          and(
            eq(deliveryLedgerEntries.consignmentId, Number(cn.id)),
            effectiveDeliveryLedgerEntrySql(),
          ),
        )
    )[0];
    const custodyHeld = round2(Decimal.max(money(custodyRow?.v ?? "0"), 0));
    const realLoss = round2(Decimal.min(amount, realPart.plus(custodyHeld)));
    const phantomCleared = round2(amount.minus(realLoss));
    await adjustDeliveryBalance(tx, input.partyId, amount.neg());
    await appendDeliveryLedgerEntry(tx, {
      eventKey: `CN:${cn.id}:COD_WRITTEN_OFF`,
      partyId: input.partyId,
      consignmentId: Number(cn.id),
      branchId: input.branchId,
      entryType: "COD_WRITTEN_OFF",
      amount: toDbMoney(amount),
      actorUserId: actor.userId,
      notes: evidence.summary.slice(0, 500),
    });
    await appendDeliveryEvent(tx, {
      eventKey: `CN:${cn.id}:MONEY_WRITTEN_OFF`,
      consignmentId: Number(cn.id),
      eventType: "MONEY_WRITTEN_OFF",
      fromParcelStatus: cn.parcelStatus,
      toParcelStatus: cn.parcelStatus,
      fromMoneyStatus: cn.moneyStatus,
      toMoneyStatus: "WRITTEN_OFF",
      actorUserId: actor.userId,
      payload: {
        amount: toDbMoney(amount),
        reason: evidence.reason,
        evidenceNote: evidence.evidenceNote,
        attachmentUrl: evidence.attachmentUrl,
      },
    });
    await postEntry(tx, {
      entryType: "DELIVERY_WRITEOFF",
      // ٢٢/٨ (Codex P2 #2): الدفتر المزدوج (P2) عمومياً معطَّل الآن (CLAUDE.md §٦)، لكن حين
      // يُفعَّل ستُنشأ عقيدةُ LOSSES=amount بينما `cost=realLoss` — تناقضٌ بين P&L (realLoss)
      // والدفتر (amount). الحلّ الصحيح: تقسيمُ القيد لثلاث ساقين (LOSSES=realLoss +
      // CUSTODY_CLEARING=phantomCleared ⇒ DELIVERY_FLOAT=amount) وإضافة حسابٍ وسيط للتصفية.
      // مؤجَّلٌ لتذكرةٍ منفصلة تُطلَق مع تفعيل P2؛ اليوم الأثر صفريّ خارج ذلك المسار.
      postingIntent: deliveryWriteoffIntent(amount),
      dedupeKey: `DELIVERY_WRITEOFF:CN:${input.consignmentId}`,
      branchId: input.branchId,
      deliveryPartyId: input.partyId,
      invoiceId,
      amount,
      cost: realLoss,
      profit: realLoss.neg(),
      notes: `شطب عهدة: ${evidence.summary}${phantomCleared.gt(0) ? ` (منها ${phantomCleared.toFixed(2)} تصفية عهدة زائدة عن الحقيقي — بلا خسارة)` : ""}`,
    });
    if (input.clientRequestId)
      await recordIdempotencyKey(
        tx,
        "delivery.writeoff",
        input.clientRequestId,
        input.partyId,
        payloadHash,
      );
    return {
      partyId: input.partyId,
      partyBalanceAfter: round2(
        money(party.currentBalance).minus(amount),
      ).toFixed(2),
    };
  } else {
    // شطب مجمّع (بلا إرسالية) — على العهدة السائبة فقط، وإلا أُخفي عجز إرساليةٍ حيّة دون
    // إغلاق فاتورتها (نفس حارس settle حرفياً).
    const backed = await consignmentBackedBalance(tx, input.partyId);
    const loose = round2(money(party.currentBalance).minus(backed));
    if (amount.gt(loose)) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "تعذّر شطب العهدة المجمَّع",
          why: `المبلغ (${amount.toFixed(2)}) يتجاوز العهدة السائبة (${loose.toFixed(2)})؛ الشطب المجمَّع يمسّ العهدة السائبة فقط، وعجزُ إرساليةٍ بعينها يُخفَى هنا فتبقى فاتورتها مفتوحة وذمّة عميلها قائمة`,
          doThis:
            "اختر الإرسالية المحدَّدة من قائمة الإرساليات وأنشئ الشطب موجَّهاً إليها، فتُقفَل هي وتُقيَّد فاتورتها",
        }),
      });
    }
    await assertWriteOffSegregation(tx, input, actor, null);
  }

  // الشطب المجمّع (السائب): شطبٌ بلا نقد — خسارة فقط (cost-only) ⇒ لا إيصال درج.
  const looseWriteoffShortfall = await openPartyShortfallTx(tx, input.partyId);
  const writeoffShortfallPortion = round2(Decimal.min(amount, looseWriteoffShortfall));
  const writeoffCashPortion = round2(amount.minus(writeoffShortfallPortion));
  const writeoffEventToken = input.clientRequestId ?? crypto.randomUUID();
  await adjustDeliveryBalance(tx, input.partyId, amount.neg());
  if (writeoffShortfallPortion.gt(0)) {
    await appendDeliveryLedgerEntry(tx, {
      eventKey: `PARTY:${input.partyId}:SHORTFALL_SETTLED:WRITEOFF:${writeoffEventToken}`,
      partyId: input.partyId,
      branchId: input.branchId,
      entryType: "SHORTFALL_SETTLED",
      amount: toDbMoney(writeoffShortfallPortion),
      actorUserId: actor.userId,
      notes: evidence.summary.slice(0, 500),
    });
  }
  if (writeoffCashPortion.gt(0)) {
    await appendDeliveryLedgerEntry(tx, {
      eventKey: `PARTY:${input.partyId}:COD_WRITTEN_OFF:${writeoffEventToken}`,
      partyId: input.partyId,
      branchId: input.branchId,
      entryType: "COD_WRITTEN_OFF",
      amount: toDbMoney(writeoffCashPortion),
      actorUserId: actor.userId,
      notes: evidence.summary.slice(0, 500),
    });
  }
  await postEntry(tx, {
    entryType: "DELIVERY_WRITEOFF",
    postingIntent: deliveryWriteoffIntent(amount),
    branchId: input.branchId,
    deliveryPartyId: input.partyId,
    invoiceId,
    amount,
    cost: amount,
    profit: amount.neg(),
    notes: `شطب عهدة: ${evidence.summary}`,
  });
  if (input.clientRequestId)
    await recordIdempotencyKey(
      tx,
      "delivery.writeoff",
      input.clientRequestId,
      input.partyId,
      payloadHash,
    );
  return {
    partyId: input.partyId,
    partyBalanceAfter: round2(
      money(party.currentBalance).minus(amount),
    ).toFixed(2),
  };
}

export async function writeOffDeliveryShortfall(
  input: WriteOffInput,
  actor: DeliveryTxActor,
) {
  return withTx((tx) => writeOffDeliveryShortfallInTx(tx, input, actor));
}

/** استرداد عجز مشطوب: المندوب أعاد نقداً سبق شطبُه — يعكس الخسارة ويُدخل النقد الدرج. */
export interface RecoverWriteOffInput {
  branchId: number;
  partyId: number;
  amount: string;
  shiftType?: "RECEPTION" | "RETAIL" | "PRINT_SERVICES";
  /**
   * ش-ISOLATION — الوردية/الدرج الذي سيستلم هذا النقد فعلياً.
   * يُجاوز `shiftType` والبحث الآلي بـ`actor.userId` حين يكون الفرع فيه
   * أكثر من وردية مفتوحة لموظفَين مختلفَين.
   * بدونه: السلوك الحالي (درج actor) — متوافق للخلف تماماً.
   */
  targetShiftId?: number | null;
  notes?: string | null;
  clientRequestId?: string | null;
}

/**
 * قبل ٩/٨ لم يكن لهذا النقد أيّ مسار: الرصيد صفر بعد الشطب ⇒ settle يرفض (يتجاوز العهدة)،
 * والتوريد يرفض (الإرسالية WRITTEN_OFF/مغلقة) ⇒ إمّا يُردّ النقد للمندوب (!) أو يدخل الدرج
 * بلا قيد فيكسر إغلاق الوردية. المحاسبة: عكس شطبٍ ثم تسويته فوراً — قيدان متعاكسان على
 * العهدة (رصيد الجهة لا يتغيّر، صيغة مطابقة deliveryFloat تبقى متوازنة: −(−شطب) −توريد = 0)
 * وخسارة الشطب تُعكَس من P&L (cost سالب) والنقد يدخل الدرج بإيصال IN.
 */
export async function recoverDeliveryWriteOff(
  input: RecoverWriteOffInput,
  actor: DeliveryTxActor,
) {
  return withTx(async (tx) => {
    assertBranchAssigned(input.branchId, "استرداد العجز المشطوب");
    const amount = round2(money(input.amount));
    const payloadHash = idempotencyHash({
      branchId: Number(input.branchId),
      partyId: Number(input.partyId),
      amount: toDbMoney(amount),
      ...(input.shiftType && input.shiftType !== "RECEPTION" ? { shiftType: input.shiftType } : {}),
      ...(input.targetShiftId != null ? { targetShiftId: Number(input.targetShiftId) } : {}),
    });
    if (input.clientRequestId) {
      const existingId = await checkIdempotency(
        tx,
        "delivery.recoverWriteoff",
        input.clientRequestId,
        payloadHash,
      );
      if (existingId != null)
        return { receiptId: existingId, idempotentReplay: true as const };
    }
    if (amount.lte(0)) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعذّر استرداد العجز المشطوب",
          why: `المبلغ يجب أن يكون موجباً، والقيمة المُرسَلة ${amount.toString()}`,
          doThis: "أدخل مبلغاً موجباً في «المبلغ المستردّ» ثمّ أعد الحفظ",
        }),
      });
    }
    const resolvedCash = await shiftIdForCashTx(
      tx,
      {
        userId: actor.userId,
        branchId: actor.branchId ?? undefined,
        role: actor.role,
      },
      input.branchId,
      "استرداد عجز مشطوب",
      input.shiftType ?? "RECEPTION",
      input.targetShiftId, // ش-ISOLATION: الدرج الصريح من الواجهة (إن وُجد)
    );
    await lockCashSourceForUpdate(tx, {
      branchId: input.branchId,
      cashBucket: resolvedCash.cashBucket,
      shiftId: resolvedCash.shiftId,
    });
    const party = (
      await tx
        .select()
        .from(deliveryParties)
        .where(eq(deliveryParties.id, input.partyId))
        .for("update")
        .limit(1)
    )[0];
    if (!party) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "تعذّر استرداد العجز المشطوب",
          why: `جهة التوصيل رقم ${input.partyId} غير موجودة أو أُزيلت`,
          doThis: "افتح شاشة «مناديب التوصيل» واختر جهةً موجودة",
        }),
      });
    }
    if (input.clientRequestId) {
      const replayAfterLock = await checkIdempotency(
        tx,
        "delivery.recoverWriteoff",
        input.clientRequestId,
        payloadHash,
      );
      if (replayAfterLock != null)
        return { receiptId: replayAfterLock, idempotentReplay: true as const };
    }
    if (
      party.branchId != null &&
      Number(party.branchId) !== Number(input.branchId)
    ) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعذّر استرداد العجز المشطوب",
          why: `جهة التوصيل تخصّ فرعاً آخر (فرع ${party.branchId}) لا فرع الاسترداد (${input.branchId})؛ الاسترداد يُسجَّل على فرع الشطب الأصليّ ليعكس الخسارة على نفس الفرع`,
          doThis:
            "افتح الاسترداد من فرع الشطب الأصليّ، أو راجع المدير لتحديد فرع الشطب",
        }),
      });
    }
    // السقف = صافي **الخسارة المشطوبة** تاريخياً (Σ cost − Σ استرداداتها) **على نفس الفرع** — لا
    // يُستردّ ما لم يُشطَب، وعكسُ الخسارة يقع على الفرع الذي حملها أصلاً (مراجعة عدائية ٩/٨: جهة
    // مشتركة branchId=NULL شُطبت على الرئيسي واستُردّت من فرع المبيعات = أرباح الفرعين تكذب
    // بالاتجاهين رغم اتزان مستوى الشركة).
    //
    // ⚠️ السقف بـ`cost` لا `amount` (١٠/٨، واكتمل إنفاذه ٢٢/٨): الشطب الموجَّه يقيّد `amount`
    // بكامل متبقّي العهدة لكنّ `cost` (الخسارة الفعلية) = الذمّةُ الحيّة المُبرَّأة (`realPart`)
    // + النقدُ مثبتُ التحصيل بدفتر التوصيل (`custodyHeld`) — والفائضُ «عهدة زائدة بلا خسارة».
    // الاسترداد يعكس خسارةً + يُدخل نقداً؛ سقفُه بـ`amount` كان يسمح باسترداد نقدٍ/عكسِ ربحٍ
    // يفوق ما خُسِر فعلاً (نقدٌ وهميّ في الدرج + P&L منتفخ). بـ`cost` يُسقَف بالخسارة الحقيقية
    // المتبقّية (الشطب المجمّع cost=amount ⇒ بلا تغيير).
    const woRow = (
      await tx
        .select({
          v: sql<string>`COALESCE(SUM(CAST(${accountingEntries.cost} AS DECIMAL(15,2))), 0)`,
        })
        .from(accountingEntries)
        .where(
          and(
            eq(accountingEntries.entryType, "DELIVERY_WRITEOFF"),
            eq(accountingEntries.deliveryPartyId, input.partyId),
            eq(accountingEntries.branchId, input.branchId),
          ),
        )
    )[0];
    const writtenOffNet = round2(money(woRow?.v ?? "0"));
    if (amount.gt(writtenOffNet)) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "تعذّر استرداد العجز المشطوب",
          why: `المبلغ (${amount.toFixed(2)}) يتجاوز صافي الخسارة المشطوبة لهذه الجهة على هذا الفرع (${writtenOffNet.toFixed(2)})؛ لا نستردّ ما لم يُخسَر أصلاً على هذا الفرع`,
          doThis:
            "خفّض المبلغ حتى يساوي صافي الخسارة المشطوبة أو أقلّ، أو نفّذ الاسترداد على فرع الشطب الأصليّ",
        }),
      });
    }

    const rIn = await tx.insert(receipts).values({
      branchId: input.branchId,
      shiftId: resolvedCash.shiftId,
      direction: "IN",
      amount: toDbMoney(amount),
      paymentMethod: "CASH",
      cashBucket: resolvedCash.cashBucket,
      status: "COMPLETED",
      approvalStatus: "APPROVED",
      partyType: "OTHER",
      referenceNumber: `DLV-RECOVER-${input.partyId}`,
      description:
        input.notes ?? `استرداد عجز مشطوب — جهة توصيل #${input.partyId}`,
      createdBy: actor.userId,
    });
    const receiptId = extractInsertId(rIn);
    await appendDeliveryLedgerEntry(tx, {
      eventKey: `PARTY:${input.partyId}:COD_RECOVERED:RECEIPT:${receiptId}`,
      partyId: input.partyId,
      branchId: input.branchId,
      entryType: "COD_RECOVERED",
      amount: toDbMoney(amount),
      actorUserId: actor.userId,
      notes: input.notes ?? "Recovered written-off delivery custody",
    });
    // قيدان متعاكسان على العهدة (عكس شطب + توريد) — الرصيد صافيه صفر والصيغة متوازنة.
    await postEntry(tx, {
      entryType: "DELIVERY_WRITEOFF",
      dedupeKey: `DELIVERY_WRITEOFF_RECOVER:${receiptId}`,
      postingIntent: deliveryWriteoffIntent(amount.neg()),
      branchId: input.branchId,
      deliveryPartyId: input.partyId,
      receiptId,
      amount: amount.neg(),
      cost: amount.neg(),
      profit: amount,
      notes: `عكس شطب — استرداد نقدي${input.notes ? `: ${input.notes}` : ""}`,
    });
    await postEntry(tx, {
      entryType: "DELIVERY_REMIT",
      dedupeKey: `DELIVERY_RECOVER_SETTLE:${receiptId}`,
      postingIntent: deliveryRemitIntent(amount, resolvedCash.cashBucket),
      postingSourceComponents: {
        roleDebits: {
          [paymentAccountRole("CASH", resolvedCash.cashBucket)]: amount,
        },
        roleCredits: { DELIVERY_FLOAT: amount },
      },
      branchId: input.branchId,
      deliveryPartyId: input.partyId,
      receiptId,
      amount,
      notes: "تسوية استرداد عجز مشطوب",
    });
    if (input.clientRequestId)
      await recordIdempotencyKey(
        tx,
        "delivery.recoverWriteoff",
        input.clientRequestId,
        receiptId,
        payloadHash,
      );
    return { receiptId, recovered: amount.toFixed(2) };
  });
}

export interface ConvertDeliveryShortfallToAdvanceInput {
  partyId: number;
  branchId?: number | null;
  amount: string | number;
  monthlyDeduction?: string | number | null;
  reason: string;
  clientRequestId: string;
}

/**
 * جسر محاسبي متزن لتحويل عجز مندوب التوصيل الداخلي (SHORTFALL_ASSIGNED) إلى سلفة/ذمة راتب
 * (OTHER_DEDUCTION) بقيد DELIVERY_SHORTFALL_TO_EMPLOYEE_ADVANCE (Dr EMPLOYEE_ADVANCES / Cr DELIVERY_FLOAT)
 * مع مزامنة فورية لمسودة مسيّر الرواتب ومنع التضارب الذاتي.
 */
export async function convertDeliveryShortfallToAdvance(
  actor: MaybeScopedActor,
  input: ConvertDeliveryShortfallToAdvanceInput,
) {
  return withTx(async (tx) => {
    const reason = input.reason?.trim() ?? "";
    if (reason.length < 3) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعذّر تحويل عجز التوصيل إلى سلفة موظف",
          why: "سبب التحويل إلزامي ويجب ألا يقل عن 3 أحرف",
          doThis: "اكتب سبباً واضحاً وموثّقاً لتحويل العجز ثم أعد المحاولة",
        }),
      });
    }
    const clientRequestId = input.clientRequestId?.trim() ?? "";
    if (clientRequestId.length < 4) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعذّر تحويل عجز التوصيل إلى سلفة موظف",
          why: "معرّف عدم التكرار (clientRequestId) مفقود أو غير صالح",
          doThis: "حدّث الصفحة وأعد تنفيذ العملية",
        }),
      });
    }

    const amount = round2(money(input.amount));
    if (amount.lte(0)) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعذّر تحويل عجز التوصيل إلى سلفة موظف",
          why: "المبلغ المطلوب تحويله يجب أن يكون أكبر من صفر",
          doThis: "أدخل مبلغاً موجباً ضمن حدود العجز المفتوح ثم أعد المحاولة",
        }),
      });
    }
    const monthlyDeduction =
      input.monthlyDeduction != null
        ? round2(money(input.monthlyDeduction))
        : amount;
    if (monthlyDeduction.lte(0) || monthlyDeduction.gt(amount)) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعذّر تحويل عجز التوصيل إلى سلفة موظف",
          why: "القسط الشهري للاستقطاع يجب أن يكون موجباً وألا يتجاوز إجمالي المبلغ المحوّل",
          doThis: "اضبط مبلغ الاستقطاع الشهري ليكون بين 1 د.ع وإجمالي العجز المحوّل",
        }),
      });
    }

    // Unlocked preview reads so we acquire locks strictly in Global Total Lock Order:
    // monthCloseSequence -> users -> employees FOR UPDATE -> deliveryParties FOR UPDATE -> payrollRuns/Items -> employeeAdvances -> accountingEntries
    const [partyPreview] = await tx
      .select({
        id: deliveryParties.id,
        partyType: deliveryParties.partyType,
        userId: deliveryParties.userId,
        branchId: deliveryParties.branchId,
      })
      .from(deliveryParties)
      .where(eq(deliveryParties.id, input.partyId))
      .limit(1);
    if (!partyPreview) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "تعذّر تحويل عجز التوصيل إلى سلفة موظف",
          why: `جهة التوصيل رقم ${input.partyId} غير موجودة`,
          doThis: "اختر جهة توصيل صحيحة من شاشة جهات التوصيل",
        }),
      });
    }
    if (partyPreview.partyType !== "INDIVIDUAL") {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "تعذّر تحويل عجز التوصيل إلى سلفة موظف",
          why: "شركات التوصيل الخارجية ليست موظفين داخليين على ملاك الرواتب",
          doThis: "استخدم مسار تسوية عهدة الشركة أو كشف الشركة الرسمي بدلاً من سلف الموظفين",
        }),
      });
    }

    let previewLinkedUserId =
      partyPreview.userId != null ? Number(partyPreview.userId) : null;
    if (previewLinkedUserId == null) {
      const [driverMember] = await tx
        .select({ userId: deliveryPartyMembers.userId })
        .from(deliveryPartyMembers)
        .where(
          and(
            eq(deliveryPartyMembers.partyId, input.partyId),
            eq(deliveryPartyMembers.memberRole, "DRIVER"),
            eq(deliveryPartyMembers.isActive, true),
          ),
        )
        .limit(1);
      if (driverMember) previewLinkedUserId = Number(driverMember.userId);
    }
    if (previewLinkedUserId == null) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "تعذّر تحويل عجز التوصيل إلى سلفة موظف",
          why: "مندوب التوصيل غير مربوط بحساب مستخدم داخلي في النظام",
          doThis: "اربط حساب المندوب بسجل موظف نشط أولاً أو سوِّ العهدة نقداً",
        }),
      });
    }

    const [empPreview] = await tx
      .select({
        id: employees.id,
        branchId: employees.branchId,
        employmentStatus: employees.employmentStatus,
      })
      .from(employees)
      .where(
        and(
          eq(employees.userId, previewLinkedUserId),
          eq(employees.employmentStatus, "active"),
        ),
      )
      .orderBy(desc(employees.id))
      .limit(1);
    if (!empPreview || empPreview.employmentStatus !== "active") {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "تعذّر تحويل عجز التوصيل إلى سلفة موظف",
          why: "حساب المندوب غير مرتبط بسجل موظف نشط على رأس العمل في الموارد البشرية",
          doThis: "تحقّق من ربط حساب المندوب بملف موظف نشط قبل تحويل العجز للراتب",
        }),
      });
    }

    const effectiveBranchId = Number(
      input.branchId ??
        partyPreview.branchId ??
        empPreview.branchId ??
        actor.branchId ??
        0,
    );
    assertBranchAssigned(effectiveBranchId, "تحويل عجز التوصيل إلى سلفة موظف");

    // 1. monthCloseSequence
    await lockBranchMonthCloseGate(tx, effectiveBranchId);

    // 2. users FOR SHARE + operation authority
    await assertOperationAuthorityTx(
      tx,
      actor,
      "delivery.convertShortfallToAdvance",
      (current) =>
        current.isOwner === true ||
        hasModuleAccess(
          current.role ?? "user",
          current.persistedPermissionsOverride,
          "store",
          "FULL",
        ) ||
        hasModuleAccess(
          current.role ?? "user",
          current.persistedPermissionsOverride,
          "hr",
          "FULL",
        ),
    );
    const currentActorSnap = await loadOperationUserTx(tx, actor.userId);
    if (
      !canCrossBranches({
        role: currentActorSnap.role,
        isOwner: currentActorSnap.isOwner,
      }) &&
      Number(currentActorSnap.branchId ?? 0) !== effectiveBranchId
    ) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: appErrorMessage({
          what: "تعذّر تحويل عجز التوصيل إلى سلفة موظف",
          why: "جهة التوصيل تتبع فرعاً آخر خارج نطاق صلاحيتك",
          doThis: "نفّذ العملية من فرع الجهة أو اطلب اعتماد الإدارة المركزية",
        }),
      });
    }

    // 3. employees FOR UPDATE
    const [emp] = await tx
      .select()
      .from(employees)
      .where(eq(employees.id, Number(empPreview.id)))
      .for("update")
      .limit(1);
    if (!emp || emp.employmentStatus !== "active") {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "تعذّر تحويل عجز التوصيل إلى سلفة موظف",
          why: "الموظف المرتبط بالمندوب لم يعد نشطاً على رأس العمل",
          doThis: "راجع ملف الموظف في الموارد البشرية قبل تحويل الذمة",
        }),
      });
    }
    if (emp.branchId != null && Number(emp.branchId) !== effectiveBranchId) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعذّر تحويل عجز التوصيل إلى سلفة موظف",
          why: `فرع الموظف في الموارد البشرية (${emp.branchId}) يختلف عن فرع عهدة التوصيل (${effectiveBranchId})`,
          doThis: "وحّد فرع الموظف وفرع جهة التوصيل قبل تحويل الذمة بين الدفترين",
        }),
      });
    }

    // 4. deliveryParties FOR UPDATE
    const [party] = await tx
      .select()
      .from(deliveryParties)
      .where(eq(deliveryParties.id, input.partyId))
      .for("update")
      .limit(1);
    if (!party || party.partyType !== "INDIVIDUAL") {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "تعذّر تحويل عجز التوصيل إلى سلفة موظف",
          why: "تغيّرت بيانات جهة التوصيل أثناء تنفيذ العملية",
          doThis: "حدّث الشاشة وأعد المحاولة",
        }),
      });
    }
    if (
      party.branchId != null &&
      Number(party.branchId) !== effectiveBranchId
    ) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعذّر تحويل عجز التوصيل إلى سلفة موظف",
          why: `جهة التوصيل تتبع فرع ${party.branchId} لا فرع العملية ${effectiveBranchId}`,
          doThis: "اختر فرع جهة التوصيل الصحيح وأعد المحاولة",
        }),
      });
    }

    const lockedPartyUserId =
      party.userId != null ? Number(party.userId) : previewLinkedUserId;
    if (lockedPartyUserId !== previewLinkedUserId) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "تعذّر تحويل عجز التوصيل إلى سلفة موظف",
          why: "تغيّر ربط حساب المندوب أثناء تنفيذ المعاملة",
          doThis: "حدّث الشاشة وأعد المحاولة",
        }),
      });
    }

    // Self-dealing ban: neither the courier user nor the linked employee user may convert their own shortfall unless Owner
    if (
      !currentActorSnap.isOwner &&
      (lockedPartyUserId === actor.userId ||
        (party.userId != null && Number(party.userId) === actor.userId) ||
        (emp.userId != null && Number(emp.userId) === actor.userId))
    ) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: appErrorMessage({
          what: "غير مصرّح بتحويل عجز التوصيل ذاتياً",
          why: "منع تعارض المصالح يحظر على المندوب أو الموظف تحويل عجز عهدته الشخصية إلى سلفة بنفسه",
          doThis: "اطلب من مدير الفرع أو المالك مراجعة العجز وتحويله",
        }),
      });
    }

    // 5. Pre-lock draft payrollRuns & payrollItems BEFORE touching employeeAdvances (Global Total Lock Order)
    const draftRuns = await tx
      .select({ id: payrollRuns.id })
      .from(payrollRuns)
      .where(eq(payrollRuns.status, "draft"))
      .orderBy(payrollRuns.id)
      .for("update");
    if (draftRuns.length > 0) {
      await tx
        .select({ id: payrollItems.id })
        .from(payrollItems)
        .where(
          inArray(
            payrollItems.runId,
            draftRuns.map((r) => Number(r.id)),
          ),
        )
        .orderBy(payrollItems.runId, payrollItems.id)
        .for("update");
    }

    const payloadHash = idempotencyHash({
      partyId: Number(input.partyId),
      branchId: effectiveBranchId,
      amount: toDbMoney(amount),
      monthlyDeduction: toDbMoney(monthlyDeduction),
      reason,
    });
    const existingAdvanceId = await checkIdempotency(
      tx,
      "delivery.convertShortfallToAdvance",
      clientRequestId,
      payloadHash,
    );
    if (existingAdvanceId != null) {
      const [existingAdv] = await tx
        .select({
          id: employeeAdvances.id,
          sourceEntryId: employeeAdvances.sourceEntryId,
        })
        .from(employeeAdvances)
        .where(eq(employeeAdvances.id, existingAdvanceId))
        .limit(1);
      return {
        advanceId: existingAdvanceId,
        accountingEntryId: Number(existingAdv?.sourceEntryId ?? 0),
        partyBalanceAfter: round2(money(party.currentBalance)).toFixed(2),
        idempotentReplay: true as const,
      };
    }

    const balance = (await partyCashInHandTx(tx, party)).effective;
    const backed = await consignmentBackedBalance(tx, input.partyId);
    const loose = round2(balance.minus(backed));
    const openShortfall = await openPartyShortfallTx(tx, input.partyId);
    const storedBalance = round2(money(party.currentBalance));

    if (openShortfall.lte(0) || amount.gt(openShortfall)) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "تعذّر تحويل عجز التوصيل إلى سلفة موظف",
          why: `المبلغ (${amount.toFixed(2)}) يتجاوز العجز المصنّف المفتوح على المندوب (${openShortfall.toFixed(2)})`,
          doThis: "أدخل مبلغاً لا يتجاوز العجز المفتوح المسجّل على المندوب",
        }),
      });
    }
    if (amount.gt(loose) || amount.gt(storedBalance)) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "تعذّر تحويل عجز التوصيل إلى سلفة موظف",
          why: `المبلغ (${amount.toFixed(2)}) يتجاوز العهدة السائبة القابلة للتسوية (${Decimal.min(loose, storedBalance).toFixed(2)})`,
          doThis: "أكمل تسوية الإرساليات المفتوحة أولاً ثم حوّل العجز الصافي المتبقي",
        }),
      });
    }

    // 6. Decrement deliveryParties.currentBalance & record SHORTFALL_SETTLED
    await adjustDeliveryBalance(tx, input.partyId, amount.neg());

    const [advInsert] = await tx.insert(employeeAdvances).values({
      employeeId: Number(emp.id),
      branchId: effectiveBranchId,
      amount: toDbMoney(amount),
      remaining: toDbMoney(amount),
      installmentsCount: 1,
      monthlyDeduction: toDbMoney(monthlyDeduction),
      sourceType: "OTHER_DEDUCTION",
      payrollPeriod: null,
      status: "ACTIVE",
      receiptId: null,
      note: `عجز توصيل محوّل من عهدة المندوب (#${input.partyId}): ${reason}`.slice(
        0,
        255,
      ),
      createdBy: actor.userId,
    });
    const advanceId = extractInsertId(advInsert);

    await appendDeliveryLedgerEntry(tx, {
      eventKey: `PARTY:${input.partyId}:SHORTFALL_SETTLED:ADVANCE:${advanceId}`,
      partyId: input.partyId,
      branchId: effectiveBranchId,
      entryType: "SHORTFALL_SETTLED",
      amount: toDbMoney(amount),
      actorUserId: actor.userId,
      notes: `تحويل عجز توصيل إلى سلفة موظف #${advanceId}: ${reason}`.slice(
        0,
        255,
      ),
    });

    const bridgeComponents: PostingSourceComponents = {
      roleDebits: { EMPLOYEE_ADVANCES: amount },
      roleCredits: { DELIVERY_FLOAT: amount },
    };
    const bridgeIntent = createPostingIntent(
      "DELIVERY_SHORTFALL_TO_EMPLOYEE_ADVANCE",
      "DELIVERY_REMIT",
      [
        debitLine("EMPLOYEE_ADVANCES", amount),
        creditLine("DELIVERY_FLOAT", amount),
      ],
      bridgeComponents,
    );
    const accountingEntryId = await postEntry(tx, {
      entryType: "DELIVERY_REMIT",
      dedupeKey: `DELIVERY_SHORTFALL_TO_ADVANCE:${advanceId}`,
      postingIntent: bridgeIntent,
      postingSourceComponents: bridgeComponents,
      branchId: effectiveBranchId,
      deliveryPartyId: input.partyId,
      amount,
      createdBy: actor.userId,
      notes: `تحويل عجز توصيل المندوب #${input.partyId} إلى سلفة موظف #${advanceId} — ${reason}`.slice(
        0,
        255,
      ),
    });

    await tx
      .update(employeeAdvances)
      .set({ sourceEntryId: accountingEntryId })
      .where(eq(employeeAdvances.id, advanceId));

    // Sync any open draft payroll run immediately
    await autoSyncEmployeeAdvanceToDraftPayrollTx(tx, Number(emp.id));

    await recordIdempotencyKey(
      tx,
      "delivery.convertShortfallToAdvance",
      clientRequestId,
      advanceId,
      payloadHash,
    );

    await logAuditTx(
      tx,
      {
        user: { id: actor.userId, branchId: effectiveBranchId },
        req: undefined,
      } as unknown as Parameters<typeof logAuditTx>[1],
      {
        action: "delivery.convertShortfallToAdvance",
        entityType: "deliveryParty",
        entityId: Number(input.partyId),
        oldValue: { currentBalance: storedBalance.toFixed(2) },
        newValue: {
          currentBalance: storedBalance.minus(amount).toFixed(2),
          advanceId,
          employeeId: Number(emp.id),
          amount: toDbMoney(amount),
          monthlyDeduction: toDbMoney(monthlyDeduction),
          accountingEntryId,
          reason,
        },
      },
    );

    return {
      advanceId,
      accountingEntryId,
      partyBalanceAfter: storedBalance.minus(amount).toFixed(2),
      idempotentReplay: false as const,
    };
  });
}
