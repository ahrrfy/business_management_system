// خدمة «السحب النقديّ أثناء الوردية» (cash drop) — نقلٌ **مِن درج الكاشير إلى الخزينة** في منتصف
// الوردية لتقليل مخاطرة تكدّس النقد (يوم مبيعاتٍ كبير). البند التالي من «ضبط دورة النقد اليومية»
// (docs/functional-audit-2026-07-17.md §٥).
//
// نمطٌ قريب من cashHandoverService.createHandover بلا مسّ AR/AP، لكن النقد يمرّ بعهدة
// CASH_IN_TRANSIT حتى يقبله المستلم؛ فلا تُعترف الخزينة قبل اكتمال الحيازة الثنائية.
//  • قائمٌ بذاته (لا يُستدعى من closeShift) وقابلٌ للتكرار عدّة مرّات في الوردية الواحدة.
//  • على وردية **مفتوحة** فقط.
//  • رقم سند «CD-فرع-تاريخ-تسلسل» (يميّزه عن تسليم الإغلاق CH-…).
//  • **حدّ الدرج:** المبلغ ≤ النقد الحاليّ في الدرج (opening + Σ(IN) − Σ(OUT) نقدُ الدرج، بلا فلتر
//    حالة — مطابقةً لـcomputeExpectedCash) ⇒ لا يمكن سحب أكثر ممّا في الدرج فعلاً.
//
// ⚠️ **أثر المطابقة:** خلافاً لتسليم الإغلاق (يُحسَب expectedCash قبله فيُستثنى)، السحب يقع **أثناء**
//   الوردية فيُدرَج طبيعياً في computeExpectedCash (أيّ إخراج نقديّ من الدرج) ⇒ يُنقِص المتوقَّع، والنقد
//   المعدود عند الإغلاق يُنقِص بالمثل (النقد غادر الدرج فعلاً) ⇒ **الفرق (drift) لا يتأثّر**. تقرير إقفال
//   اليوم يصنّفه في دلو `cashDrops` (ضمن الخارج التشغيليّ الذي يُنقِص المتوقَّع).
import { TRPCError } from "@trpc/server";
import { appErrorMessage } from "@shared/errors";
import { and, eq, like, sql } from "drizzle-orm";
import {
  accountingEntries,
  cashCustodyCounts,
  cashVarianceCases,
  receipts,
  shifts,
  users,
} from "../../drizzle/schema";
import { logAuditTx } from "./auditService";
import type { Tx } from "../db";
import { extractInsertId } from "../lib/insertId";
import {
  createPostingIntent,
  creditLine,
  debitLine,
} from "./accounting/postingEngine";
import { postEntry } from "./ledgerService";
import { money, toDateStr, toDbMoney } from "./money";
import { nextCounterValue } from "./numbering";
import {
  assertCashTransferAvailable,
  assertTreasuryOutException,
  computeDrawerCashBalance,
  lockCashSourceForUpdate,
} from "./cash/cashAvailability";
import { withTx, type Actor } from "./tx";
import { assertOperationAuthorityTx, loadOperationUserTx } from "./authorization/operationAuthority";
import { cashHandoverRecipientAllowed } from "./authorization/operationRecipientEligibility";

export interface CashDropInput {
  shiftId: number;
  amount: string; // > 0
  /** مفتاح idempotency من العميل (uuid): يمنع التكرار عند فقد ردّ الشبكة/النقر المزدوج. */
  clientRequestId?: string | null;
  /** مستلِمٌ إلزاميّ، مختلف عن المُسلِّم ومن الفرع نفسه. */
  dropTo?: number | null;
  notes?: string | null;
  /** حجب رصيد الدرج المتاح عند الرفض لغير المخوّلين برؤية النقد المتوقع. */
  redactAvailableInError?: boolean;
}

export interface CashDropResult {
  dropNumber: string;
  outReceiptId: number;
  inReceiptId: number;
  drawerBefore: string; // النقد في الدرج قبل السحب
  drawerAfter: string; // بعده (= before − amount)
  /** true ⇒ إعادةُ تشغيلٍ لمفتاح idempotency موجود (لم يُنشأ سحبٌ جديد). */
  idempotent?: boolean;
}

/** ترقيم سند السحب CD-فرع-تاريخ-تسلسل عبر عدّاد documentCounters الذرّي. */
async function nextDropNumber(tx: Tx, branchId: number): Promise<string> {
  const ymd = toDateStr().replace(/-/g, "");
  const prefix = `CD-${branchId}-${ymd}-`;
  const counterKey = `cash_drop_${branchId}_${ymd}`;
  const seq = await nextCounterValue(tx, counterKey);
  return prefix + String(seq).padStart(4, "0");
}

/**
 * النقد الحاليّ في درج الوردية = الرصيد الافتتاحيّ + Σ(IN نقد درج) − Σ(OUT نقد درج).
 * بلا فلتر حالة (مطابقةً لـshiftService.computeExpectedCash — العكوس تُصافَر بإيصالٍ تعويضيّ).
 */
async function currentDrawerCash(
  tx: Tx,
  shiftId: number,
  openingBalance: string,
) {
  return computeDrawerCashBalance(tx, shiftId, openingBalance);
}

/**
 * تسجيل سحبٍ نقديّ من درج وردية مفتوحة إلى الخزينة الإدارية. مستقلٌّ (يُنشئ withTx الخاص به)،
 * ويجوز استدعاؤه ضمن tx مُمرَّرة (لإعادة الاستعمال). يطابق حوكمة closeShift/createHandover.
 */
export async function createCashDrop(
  input: CashDropInput,
  actor: Actor & { role?: string },
  outerTx?: Tx,
): Promise<CashDropResult> {
  const run = (tx: Tx) => cashDropTx(tx, input, actor);
  return outerTx ? run(outerTx) : withTx(run);
}

async function cashDropTx(
  tx: Tx,
  input: CashDropInput,
  actor: Actor & { role?: string },
): Promise<CashDropResult> {
  await assertOperationAuthorityTx(tx, actor, "shifts.cashDrop", true);
  const recipientProfile = input.dropTo == null ? null : await loadOperationUserTx(tx, input.dropTo);
  // 1. الوردية: موجودة (تحت القفل — يمنع سحباً بالتزامن مع الإغلاق).
  const sh = (
    await tx
      .select()
      .from(shifts)
      .where(eq(shifts.id, input.shiftId))
      .for("update")
      .limit(1)
  )[0];
  if (!sh)
    throw new TRPCError({ code: "NOT_FOUND", message: "الوردية غير موجودة" });

  // 1b. Idempotency: أعِد تشغيل السحب الموجود لنفس المفتاح (فقدُ ردٍّ/نقرٌ مزدوج) — **قبل** فحص الفتح
  //   والحدّ كي ينجح الاستعلام حتى لو أُغلقت الوردية بعده (النقد غادر مرّة واحدة فعلاً). مرآةٌ لمسار البيع.
  //   قيد uq_entry_dedupe الفريد على accountingEntries.dedupeKey يجعل التكرار مستحيلاً بنيوياً حتى عند
  //   التزامن (الخاسر يرتدّ بـER_DUP_ENTRY ⇒ retryOnDup يعيد المحاولة فيلتقط هذا الفرع).
  if (input.clientRequestId) {
    const dedupeKey = `CASH_DROP:${input.clientRequestId}`;
    const prior = (
      await tx
        .select()
        .from(accountingEntries)
        .where(eq(accountingEntries.dedupeKey, dedupeKey))
        .limit(1)
    )[0];
    if (prior && prior.receiptId != null) {
      const out = (
        await tx
          .select()
          .from(receipts)
          .where(eq(receipts.id, Number(prior.receiptId)))
          .limit(1)
      )[0];
      if (!out || Number(out.shiftId) !== input.shiftId) {
        throw new TRPCError({
          code: "CONFLICT",
          message: "مفتاح idempotency مستعمَل لسحبٍ مختلف",
        });
      }
      const inn = (
        await tx
          .select()
          .from(receipts)
          .where(
            and(
              eq(receipts.referenceNumber, String(out.referenceNumber)),
              eq(receipts.direction, "IN"),
              eq(receipts.cashBucket, "TREASURY"),
            ),
          )
          .limit(1)
      )[0];
      // إعادة التشغيل لا تكون آمنة إلا للعملية نفسها. كان فحص الوردية فقط
      // يعيد نجاحاً زائفاً إذا أُعيد استعمال المفتاح بمبلغ أو مستلم مختلف؛
      // فيظن الكاشير أن السحب الثاني تمّ بينما لا تغادر النقود الدرج.
      if (
        money(out.amount).toFixed(2) !== money(input.amount).toFixed(2) ||
        (inn?.createdBy == null ? null : Number(inn.createdBy)) !==
          (input.dropTo ?? null)
      ) {
        throw new TRPCError({
          code: "CONFLICT",
          message: "مفتاح idempotency مستعمَل لسحبٍ بمبلغ أو مستلِم مختلف",
        });
      }
      const drawerNow = await currentDrawerCash(
        tx,
        input.shiftId,
        sh.openingBalance,
      );
      return {
        dropNumber: String(out.referenceNumber),
        outReceiptId: Number(out.id),
        inReceiptId: inn ? Number(inn.id) : 0,
        drawerBefore: toDbMoney(drawerNow.plus(money(out.amount))),
        drawerAfter: toDbMoney(drawerNow),
        idempotent: true,
      };
    }
  }

  if (sh.status !== "OPEN") {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "الوردية مغلقة — لا يمكن السحب منها",
    });
  }

  // 2. الحوكمة (مرآة closeShift/createHandover): admin مرور حرّ؛ manager فرعه؛ الكاشير وردية نفسه في فرعه.
  const branchId = Number(sh.branchId);
  const role = actor.role ?? "cashier";
  if (role === "admin") {
    // مرور حرّ
  } else if (role === "manager") {
    if (Number(actor.branchId) !== branchId) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: "لا يمكنك السحب من وردية فرع آخر",
      });
    }
  } else {
    if (Number(sh.userId) !== actor.userId) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: "لا يمكنك السحب من وردية موظّف آخر",
      });
    }
    if (Number(actor.branchId) !== branchId) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: "لا يمكنك السحب من وردية فرع آخر",
      });
    }
  }

  // 3. المبلغ موجب.
  const amount = money(input.amount);
  if (amount.isZero() || amount.isNegative()) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "المبلغ يجب أن يكون موجباً",
    });
  }

  // 4. نقل داخلي DRAWER→TREASURY: حارس المصدر المركزي يمنع السحب فوق المتاح.
  assertTreasuryOutException("CASH_DROP_INTERNAL");
  const availability = await assertCashTransferAvailable(tx, {
    source: { branchId, cashBucket: "DRAWER", shiftId: input.shiftId },
    destination: { branchId, cashBucket: "TREASURY" },
    amount,
    operation: "السحب النقدي من الدرج إلى الخزينة",
    redactAvailableInError: input.redactAvailableInError === true,
  });
  const drawer = money(availability.availableBefore);

  // 5. سلسلة الحيازة: لا يوجد «سحب إلى خزينة بلا شخص». المستلم إلزامي،
  // مختلف عن المنشئ ومن الفرع نفسه.
  let recipientId: number | null = null;
  let recipientName: string | null = null;
  if (input.dropTo == null) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "يجب تحديد مدير مستلم للحساب القديم أو مستلم مفوّض بقبول عهدة النقد",
    });
  }
  const recipient = (
    await tx.select().from(users).where(eq(users.id, input.dropTo)).limit(1)
  )[0];
  if (!recipient || !recipient.isActive) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "المستلِم غير موجود أو معطّل",
    });
  }
  const isPrivilegedRecipient = Boolean(recipient.isOwner) || recipient.role === "admin";
  if (!cashHandoverRecipientAllowed(recipientProfile!, isPrivilegedRecipient || recipient.role === "manager")) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "لا توجد صلاحية قبول عهدة التسليم؛ يجب تفويض المستلِم أو أن يكون للحساب القديم مديراً أو إدارياً",
    });
  }
  if (Number(recipient.id) === Number(actor.userId)) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "لا يجوز أن يكون مُسلِّم النقد هو المستلم نفسه",
    });
  }
  if (!isPrivilegedRecipient && (recipientProfile?.branchId == null || Number(recipientProfile.branchId) !== branchId)) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "مستلِم النقد يجب أن يكون من فرع الوردية نفسه",
    });
  }
  recipientId = Number(recipient.id);
  recipientName = recipient.name ?? `#${recipient.id}`;

  // 6. رقم السند CD-…
  const dropNumber = await nextDropNumber(tx, branchId);
  const noteSuffix = input.notes ? " — " + input.notes : "";

  // 7. receipt #1: OUT من DRAWER (الوردية) — يُنقِص متوقَّع الدرج طبيعياً.
  const outRes = await tx.insert(receipts).values({
    branchId,
    shiftId: input.shiftId,
    direction: "OUT",
    amount: toDbMoney(amount),
    paymentMethod: "CASH",
    cashBucket: "DRAWER",
    referenceNumber: dropNumber,
    status: "COMPLETED",
    partyType: "OTHER",
    description: `سحب نقديّ من وردية #${input.shiftId} للخزينة${recipientName ? ` (المستلِم: ${recipientName})` : ""}${noteSuffix}`,
    createdBy: actor.userId,
  });
  const outReceiptId = extractInsertId(outRes);

  // 8. عقد الاستلام: يبقى PENDING ولا يدخل رصيد TREASURY حتى يقبله
  // المستلم بهويته في تدفق ثنائي. اختيار اسمه من المُسلِّم ليس قبولاً.
  const inRes = await tx.insert(receipts).values({
    branchId,
    shiftId: null,
    direction: "IN",
    amount: toDbMoney(amount),
    paymentMethod: "CASH",
    cashBucket: "TREASURY",
    referenceNumber: dropNumber,
    status: "PENDING",
    partyType: "OTHER",
    description: `استلام سحبٍ نقديّ من وردية #${input.shiftId} (المُسلِّم: ${actor.userId})${noteSuffix}`,
    createdBy: recipientId,
  });
  const inReceiptId = extractInsertId(inRes);

  // 9. خروج النقد من الدرج إلى عهدة الطريق. الخزينة لا تُثبت هنا لأن إيصالها ما زال PENDING؛
  // قبول المستلم يكتب المرحلة الثانية TREASURY_CASH ← CASH_IN_TRANSIT ذرياً.
  await postEntry(tx, {
    entryType: "CASH_TRANSFER_OUT",
    postingIntent: createPostingIntent(
      "CASH_DROP_TO_TRANSIT",
      "CASH_TRANSFER_OUT",
      [debitLine("CASH_IN_TRANSIT", amount), creditLine("CASH", amount)],
    ),
    branchId,
    receiptId: outReceiptId,
    amount,
    dedupeKey: input.clientRequestId
      ? `CASH_DROP:${input.clientRequestId}`
      : null,
    notes: input.notes ?? undefined,
  });

  return {
    dropNumber,
    outReceiptId,
    inReceiptId,
    drawerBefore: toDbMoney(drawer),
    drawerAfter: availability.availableAfter,
  };
}

export interface CancelPendingCashDropInput {
  inReceiptId: number;
  reason: string;
  clientRequestId?: string | null;
}

export interface CancelPendingCashDropResult {
  dropNumber: string;
  cancelledInReceiptId: number;
  compensatingInReceiptId: number;
  sourceShiftId: number;
  amount: string;
  idempotent?: boolean;
}

/**
 * T2: إلغاء سحب نقدي معلّق (CD-*) قبل قبوله أو عدّه وإرجاع المبلغ ذرياً لدرج الوردية المفتوحة.
 *
 * الضمانات الذرية:
 *  1) قفل إيصال الاستلام المعلّق ثم وردية المصدر `FOR UPDATE` واشتراط `sourceShift.status === "OPEN"`.
 *  2) منع الإلغاء إذا وُجد أي عدّ مستقل (`cashCustodyCounts`) أو قضية فرق نقد (`cashVarianceCases`).
 *  3) استخدام بادئة مرجع تعويضية `CD-CANCEL-{inReceiptId}` لمنع تصادم `uq_receipt_cash_drop`.
 *  4) قيد عكسي متوازن `Dr CASH / Cr CASH_IN_TRANSIT` عبر `CASH_DROP_CANCEL_FROM_TRANSIT`.
 */
export async function cancelPendingCashDrop(
  input: CancelPendingCashDropInput,
  actor: Actor & { role?: string; isOwner?: boolean },
): Promise<CancelPendingCashDropResult> {
  const reason = input.reason?.trim() ?? "";
  if (reason.length < 5) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "سبب إلغاء السحب النقدي قصير جداً",
        why: "يجب توثيق سبب إلغاء السحب المعلّق بوضوح في سجل التدقيق.",
        doThis: "أدخل سبباً لا يقل عن ٥ أحرف ثم أعد تنفيذ الإلغاء.",
      }),
    });
  }

  return withTx(async (tx) => {
    const [inRec] = await tx
      .select()
      .from(receipts)
      .where(eq(receipts.id, input.inReceiptId))
      .for("update")
      .limit(1);

    if (
      !inRec ||
      inRec.direction !== "IN" ||
      inRec.cashBucket !== "TREASURY" ||
      !inRec.referenceNumber?.startsWith("CD-")
    ) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "سند السحب النقدي المعلّق غير موجود",
          why: `لم يُعثر على سند استلام سحب نقدي (CD-*) بالمعرّف #${input.inReceiptId}.`,
          doThis: "حدّث قائمة العهد المعلّقة واختر سحباً نقدياً صحيحاً.",
        }),
      });
    }

    const cancelRef = `CD-CANCEL-${inRec.id}`;
    if (inRec.status === "REVERSED") {
      const [existingComp] = await tx
        .select({ id: receipts.id, shiftId: receipts.shiftId })
        .from(receipts)
        .where(
          and(
            eq(receipts.branchId, Number(inRec.branchId)),
            eq(receipts.referenceNumber, cancelRef),
            eq(receipts.direction, "IN"),
            eq(receipts.cashBucket, "DRAWER"),
          ),
        )
        .limit(1);
      if (existingComp) {
        return {
          dropNumber: inRec.referenceNumber,
          cancelledInReceiptId: Number(inRec.id),
          compensatingInReceiptId: Number(existingComp.id),
          sourceShiftId: Number(existingComp.shiftId ?? 0),
          amount: toDbMoney(money(inRec.amount)),
          idempotent: true,
        };
      }
    }

    if (inRec.status !== "PENDING") {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "لا يمكن إلغاء هذا السحب النقدي",
          why: `حالة السحب الحالية (${inRec.status}) ليست معلّقة؛ ربما تم قبوله في الخزينة بالفعل.`,
          doThis: "إذا كان السحب مقبولاً في الخزينة فاستخدم سند تغذية وردية من الخزينة بدلاً من الإلغاء.",
        }),
      });
    }

    const [outRec] = await tx
      .select()
      .from(receipts)
      .where(
        and(
          eq(receipts.branchId, Number(inRec.branchId)),
          eq(receipts.referenceNumber, inRec.referenceNumber),
          eq(receipts.direction, "OUT"),
          eq(receipts.cashBucket, "DRAWER"),
          eq(receipts.status, "COMPLETED"),
        ),
      )
      .for("update")
      .limit(1);

    if (!outRec || outRec.shiftId == null) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "تعذّر تحديد وردية المصدر للسحب النقدي",
          why: `لا يوجد سند إخراج درج مطابق للسحب ${inRec.referenceNumber}.`,
          doThis: "راجع حركات السحب مع الإدارة لمعالجته كعهدة خزينة.",
        }),
      });
    }

    const isSender = Number(outRec.createdBy) === actor.userId;
    const isRecipient = Number(inRec.createdBy) === actor.userId;
    const isPrivileged =
      Boolean(actor.isOwner) ||
      actor.role === "admin" ||
      (actor.role === "manager" &&
        (actor.branchId == null || Number(actor.branchId) === Number(inRec.branchId)));
    if (!isSender && !isRecipient && !isPrivileged) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: appErrorMessage({
          what: "ليست لديك صلاحية إلغاء هذا السحب النقدي المعلّق",
          why: "الإلغاء متاح فقط لمُسلِّم السحب أو المستلِم المعيّن أو مدير الفرع/المالك.",
          doThis: "اطلب من مُسلِّم السحب أو مدير الفرع تنفيذ الإلغاء.",
        }),
      });
    }

    // قفل وردية المصدر FOR UPDATE واشتراط بقائها مفتوحة
    const [sourceShift] = await tx
      .select({ id: shifts.id, status: shifts.status, branchId: shifts.branchId })
      .from(shifts)
      .where(eq(shifts.id, Number(outRec.shiftId)))
      .for("update")
      .limit(1);
    if (!sourceShift || sourceShift.status !== "OPEN") {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "تعذّر إلغاء السحب لأن وردية المصدر مُغلقة",
          why: `الوردية #${outRec.shiftId} لم تعد مفتوحة؛ لا يجوز إعادة نقد إلى درج وردية مغلقة.`,
          doThis: "أكمل استلام السحب في الخزينة أو عالجه عبر قضية فرق نقد.",
        }),
      });
    }

    const [existingCount] = await tx
      .select({ id: cashCustodyCounts.id })
      .from(cashCustodyCounts)
      .where(eq(cashCustodyCounts.treasuryReceiptId, Number(inRec.id)))
      .limit(1);
    if (existingCount) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "لا يمكن إلغاء سحب نقدي تم عدّه مسبقاً",
          why: `يوجد سجل عدّ عهدة مستقل (#${existingCount.id}) مرتبط بالسحب ${inRec.referenceNumber}.`,
          doThis: "أكمل معالجة العهدة من شاشة قبول العهد أو قضايا فروقات النقد.",
        }),
      });
    }

    const [existingCase] = await tx
      .select({ id: cashVarianceCases.id })
      .from(cashVarianceCases)
      .where(eq(cashVarianceCases.custodyReceiptId, Number(inRec.id)))
      .limit(1);
    if (existingCase) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "لا يمكن إلغاء سحب نقدي مرتبط بقضية فرق نقد",
          why: `توجد قضية فرق نقد (#${existingCase.id}) مسجّلة على السحب ${inRec.referenceNumber}.`,
          doThis: "أغلق قضية فرق النقد أولاً عبر مسار الحوكمة المعتمد.",
        }),
      });
    }

    const amount = money(inRec.amount);
    const branchId = Number(inRec.branchId);
    const now = new Date();

    await lockCashSourceForUpdate(tx, {
      branchId,
      cashBucket: "DRAWER",
      shiftId: Number(sourceShift.id),
    });

    const compInsert = await tx.insert(receipts).values({
      branchId,
      shiftId: Number(sourceShift.id),
      direction: "IN",
      amount: toDbMoney(amount),
      paymentMethod: "CASH",
      cashBucket: "DRAWER",
      referenceNumber: cancelRef,
      status: "COMPLETED",
      approvalStatus: "APPROVED",
      approvedBy: actor.userId,
      approvedAt: now,
      partyType: "OTHER",
      description: `إلغاء سحب نقدي معلّق ${inRec.referenceNumber} وإعادته للوردية #${sourceShift.id} — ${reason}`,
      internalNote: `CASH_DROP_CANCEL_REVERSAL:${Number(inRec.id)}:${Number(outRec.id)}`,
      createdBy: actor.userId,
    });
    const compensatingInReceiptId = extractInsertId(compInsert);

    await tx
      .update(receipts)
      .set({
        status: "REVERSED",
        internalNote: `ملغى قبل الاستلام: ${reason}`.slice(0, 255),
      })
      .where(eq(receipts.id, Number(inRec.id)));

    await postEntry(tx, {
      entryType: "CASH_TRANSFER_IN",
      postingIntent: createPostingIntent(
        "CASH_DROP_CANCEL_FROM_TRANSIT",
        "CASH_TRANSFER_IN",
        [debitLine("CASH", amount), creditLine("CASH_IN_TRANSIT", amount)],
      ),
      branchId,
      receiptId: compensatingInReceiptId,
      amount,
      dedupeKey: `CASH_DROP_CANCEL:${inRec.id}`,
      notes: `إلغاء سحب نقدي معلّق ${inRec.referenceNumber} — ${reason}`,
      createdBy: actor.userId,
    });

    await logAuditTx(
      tx,
      { userId: actor.userId, branchId },
      {
        action: "shift.cashDrop.cancelPending",
        entityType: "receipt",
        entityId: Number(inRec.id),
        branchId,
        newValue: {
          dropNumber: inRec.referenceNumber,
          compensatingInReceiptId,
          sourceShiftId: Number(sourceShift.id),
          amount: toDbMoney(amount),
          reason,
        },
      },
    );

    return {
      dropNumber: inRec.referenceNumber,
      cancelledInReceiptId: Number(inRec.id),
      compensatingInReceiptId,
      sourceShiftId: Number(sourceShift.id),
      amount: toDbMoney(amount),
    };
  });
}
