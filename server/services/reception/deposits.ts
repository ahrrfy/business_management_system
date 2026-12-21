// ش٤ — العرابين على مسوّدات الاستقبال (م٢: عربونٌ بأيّ طريقةٍ والربح يبقى عند التسليم).
//
// النموذج الماليّ مرآةُ عربون أمر الشغل القائم حرفياً (workOrder/create.ts:129-164):
// إيصال IN (DRAWER للنقد، NULL لغيره) + قيد PAYMENT_IN بلا invoiceId بوسم [DRAFT_DEPOSIT:{id}]
// — بلا adjustCustomerBalance (المال أمانةٌ محتجزة، لا تسديدَ ذمّة). الحقيقة البنيوية في
// orderPayments (receiptId UNIQUE — الإصلاح الجذريّ لعلّة V3: لا مسح ظنّيّاً أبداً).
//
// ترتيب الأقفال الموحَّد (§٧.٤): مسوّدة ← وردية ← أمر شغل. كلّ كتابة مالٍ هنا تبدأ بقفل
// صفّ المسوّدة FOR UPDATE ⇒ I2 (سقف المقبوض) مُحكمٌ تحت التزامن الحقيقيّ بلا قفل جدول.
//
// م٣ من برنامج v2 (نواة العرابين): بقي هنا **كتّابُ الإيصالات** وحدهم — collectDeposit ·
// refundDeposit · refundAppliedCollectionsForWorkOrder — وهم محوِّلُ الاستقبال فوق النواة
// `server/services/deposits` (دفترُ المال المحتجَز: heldNetOfDraft · allocateAtCommit ·
// appliedCollectionsForWorkOrder · …) التي **يستوردونها ولا تستوردهم**. سببُ بقائهم هنا لا هناك:
// جردُ كتّاب إدراج `receipts` في cashDayClosedWriteGate.test.ts يثبّت هذا الملفّ بعدده (٣)،
// ومعيارُ خروج م٣ «صفر تعديلٍ في أيّ اختبار».
import { TRPCError } from "@trpc/server";
import { appErrorMessage } from "@shared/errors";
import { moduleAccessAllowed, type PermissionMap } from "@shared/permissions";
import { and, eq, inArray, sql } from "drizzle-orm";
import {
  externalPaymentAttempts,
  orderPayments,
  receptionDraftLines,
  receptionDrafts,
  receipts,
  shifts,
} from "../../../drizzle/schema";
import type { Tx } from "../../db";
import { extractInsertId } from "../../lib/insertId";
import { findIdempotentRefId, recordIdempotencyKey } from "../idempotency";
import { postEntry } from "../ledgerService";
import { assertPosPaymentMethodEnabled } from "../posPaymentPolicy";
import { lockConfirmedExternalPaymentAttempt } from "../posExternalPayment";
import { createPostingIntent, creditLine, debitLine } from "../accounting/postingEngine";
import { money, round2, toDbMoney } from "../money";
import {
  getOpenShift,
  openShiftIdTx,
  resolveBranchCashShiftTx,
} from "../shiftService";
import {
  assertApprovedTreasuryOutAvailable,
  assertCashOutAvailable,
  assertNonPhysicalOutReceipt,
  assertTreasuryOutException,
  authorizeExternalTreasuryDisbursement,
  lockMaterializedCashReceiptSourceForWrite,
  type ExternalTreasuryDisbursementApproval,
} from "../cash/cashAvailability";
import { canCrossBranches } from "../../lib/branchAuthority";
import { assertTelecomCollectAllowed } from "./telecom";
import { withTx, type Actor } from "../tx";
import { paymentAssetRole } from "../sale/paymentPosting";
import { appliedCollectionsForWorkOrder, heldNetOfDraft, type DepositMethod } from "../deposits";
import { loadCurrentOperationalAuthorityTx } from "../authorization/currentOperationalAuthority";
import {
  assertOperationAuthorityTx,
  loadOperationUserTx,
  storedCanonicalOperationAllowed,
} from "../authorization/operationAuthority";

/**
 * @deprecated مسارٌ انتقاليّ: دفترُ المال المحتجَز (القراءة والتخصيص والربط) انتقل إلى نواة
 * العرابين `server/services/deposits` (م٣) — استورد منها مباشرةً. تبقى إعادةُ التصدير هذه كي لا
 * ينكسر مستوردٌ لم يُقلَب بعد (فروعٌ حيّة تستورد `../reception/deposits`)، ويحرس
 * `deposits/__tests__/isolation.test.ts` ألّا يستعملها ملفٌّ خارج `reception/`. تُحذف في م٩.
 */
export {
  allocateAtCommit,
  appliedCollectionsForWorkOrder,
  draftHasWorkOrderApplications,
  heldDepositsOfShift,
  heldNetOfDraft,
  linkSoleTargetCollectionsToInvoice,
  listDraftPayments,
  type AllocationTarget,
  type DepositMethod,
} from "../deposits";

export interface CollectDepositLegInput {
  amount: string;
  method: DepositMethod;
  reference?: string | null;
  externalPaymentAttemptId?: number | null;
  externalPaymentDeviceId?: string | null;
  telecomSenderPhone?: string | null;
}

export interface CollectDepositInput {
  draftId: number;
  amount?: string;
  method?: DepositMethod;
  payments?: CollectDepositLegInput[];
  reference?: string | null;
  externalPaymentAttemptId?: number | null;
  externalPaymentDeviceId?: string | null;
  enforceExternalPaymentProof?: boolean;
  /** ش٥ — هاتف مُرسِل رصيد الاتصال (اختياريّ، لتحويل الرصيد المباشر؛ يُطبَّع خادمياً). */
  telecomSenderPhone?: string | null;
  clientRequestId: string;
}

export interface RefundDepositInput {
  paymentId: number;
  amount: string;
  reason: string;
  reference?: string | null;
  cashBucket?: "DRAWER" | "TREASURY" | null;
  refundShiftId?: number | null;
  clientRequestId: string;
}

type Decimal = ReturnType<typeof money>;

/** إجمالي المسوّدة مُعاداً حسابه من الأسطر (لا من أعمدة الرأس — ذاكرة عرضٍ فقط).
 *  قراءةٌ قافلة لنفس علّة MVCC أعلاه (زميلٌ زامن أسطراً أرخص قبيل قفلنا ⇒ لقطةٌ قديمة تُريها أغلى). */
async function recomputedDraftTotal(tx: Tx, draftId: number): Promise<Decimal> {
  const lines = await tx
    .select({
      quantity: receptionDraftLines.quantity,
      unitPrice: receptionDraftLines.unitPrice,
      discountAmount: receptionDraftLines.discountAmount,
    })
    .from(receptionDraftLines)
    .where(eq(receptionDraftLines.draftId, draftId))
    .for("update");
  let total = money(0);
  for (const l of lines) {
    const gross = round2(money(l.unitPrice).times(money(l.quantity)));
    total = total.plus(gross).minus(round2(money(l.discountAmount ?? "0")));
  }
  return round2(total);
}

/**
 * قبض عربون على مسوّدة محفوظة — بوردية استقبالٍ **مُلزَمة بنوعها** (V12، حتى للمدير):
 * الدرج الذي يدخله النقد هو درجُ من سيُحاسَب عليه عند الإغلاق (تأكيد المالك ٥/٨)، والوردية
 * تُختم على صفّ orderPayments وتبقى عليه أبداً (قاعدة ٤ / I12) حتى لو ثُبِّت الطلب بوردية أخرى.
 * بلا `version` عمداً: قبضُ مالٍ لا يفشل لأنّ زميلاً أضاف سطراً — حاميه clientRequestId.
 */
export async function collectDeposit(input: CollectDepositInput, actor: Actor & { role?: string }) {
  const rawLegs: CollectDepositLegInput[] =
    input.payments && input.payments.length > 0
      ? input.payments.map((leg) => ({
          amount: leg.amount,
          method: leg.method,
          reference: leg.reference ?? null,
          externalPaymentAttemptId: leg.externalPaymentAttemptId ?? null,
          externalPaymentDeviceId:
            leg.externalPaymentDeviceId ?? input.externalPaymentDeviceId ?? null,
          telecomSenderPhone:
            leg.telecomSenderPhone ?? input.telecomSenderPhone ?? null,
        }))
      : [
          {
            amount: input.amount ?? "0",
            method: (input.method ?? "CASH") as DepositMethod,
            reference: input.reference ?? null,
            externalPaymentAttemptId: input.externalPaymentAttemptId ?? null,
            externalPaymentDeviceId: input.externalPaymentDeviceId ?? null,
            telecomSenderPhone: input.telecomSenderPhone ?? null,
          },
        ];

  const seenAttemptIds = new Set<number>();
  for (const leg of rawLegs) {
    // العربون قبض POS حقيقي؛ لا نسجّله خارجياً بلا مزوّد وتسوية موثوقين.
    assertPosPaymentMethodEnabled(leg.method);
    if (leg.method === "CASH" && leg.externalPaymentAttemptId != null) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعذّر تسجيل جزء العربون النقدي",
          why: "القبض النقدي لا يرتبط بمحاولة دفع خارجية",
          doThis: "أزل محاولة الدفع الخارجية من الشق النقدي أو اختر بطاقة",
        }),
      });
    }
    if (leg.externalPaymentAttemptId != null) {
      const aid = Number(leg.externalPaymentAttemptId);
      if (seenAttemptIds.has(aid)) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: appErrorMessage({
            what: "تعذّر قبض العربون المقسّم",
            why: `محاولة الدفع الخارجي رقم ${aid} مكرّرة في أكثر من جزء`,
            doThis: "استخدم محاولة دفع مستقلة لكل جزء غير نقدي",
          }),
        });
      }
      seenAttemptIds.add(aid);
    }
  }

  return withTx(async (tx) => {
    // idempotency أولاً: إعادة إرسال نفس الطلب تعيد النتيجة نفسها بلا قبضٍ ثانٍ.
    const existingId = await findIdempotentRefId(tx, "reception.collectDeposit", input.clientRequestId);
    if (existingId) {
      const row = (
        await tx.select().from(orderPayments).where(eq(orderPayments.id, existingId)).limit(1)
      )[0];
      if (!row) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "سجلّ العربون المكرَّر مفقود" });
      if (!canCrossBranches(actor) && Number(row.branchId) !== Number(actor.branchId)) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: appErrorMessage({
            what: "لا تستطيع الوصول إلى عملية عربون فرع آخر",
            why: "مفتاح الطلب يخص فرعاً مختلفاً عن فرع حسابك",
            doThis: "استخدم الفرع الصحيح أو مفتاح طلب جديد",
          }),
        });
      }
      if (Number(row.draftId) !== Number(input.draftId)) {
        throw new TRPCError({
          code: "CONFLICT",
          message: appErrorMessage({
            what: "مفتاح طلب العربون مستخدم لمسوّدة أخرى",
            why: "لا يمكن إعادة استخدام نفس مفتاح الطلب لطلب مختلف",
            doThis: "أعد المحاولة بمفتاح طلب جديد",
          }),
        });
      }
      const siblingRows = await tx
        .select({ id: orderPayments.id, receiptId: orderPayments.receiptId })
        .from(orderPayments)
        .where(
          and(
            eq(orderPayments.draftId, Number(row.draftId)),
            sql`(${orderPayments.clientRequestId} = ${input.clientRequestId} OR ${orderPayments.clientRequestId} LIKE ${`${input.clientRequestId}:%`})`,
          ),
        );
      const paymentIds = siblingRows.length
        ? siblingRows.map((r) => Number(r.id))
        : [Number(row.id)];
      const receiptIds = siblingRows.length
        ? siblingRows.map((r) => Number(r.receiptId))
        : [Number(row.receiptId)];
      const collectedTotal = await heldNetOfDraft(tx, Number(row.draftId));
      return {
        paymentId: Number(row.id),
        paymentIds,
        receiptId: Number(row.receiptId),
        receiptIds,
        collectedTotal: toDbMoney(collectedTotal),
        idempotentReplay: true as const,
      };
    }

    let amountD = money(0);
    for (const leg of rawLegs) {
      const legAmountD = round2(money(leg.amount));
      if (legAmountD.lte(0)) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: appErrorMessage({
            what: "مبلغ العربون غير صالح",
            why: "المبلغ يجب أن يكون أكبر من صفر — عربون بقيمة 0 لا يحجز ولا يُقبض",
            doThis: "أدخل مبلغاً موجباً في حقل «مبلغ العربون» ثم أعد القبض",
          }),
        });
      }
      if (
        leg.method !== "CASH" &&
        !leg.reference?.trim() &&
        leg.externalPaymentAttemptId == null
      ) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: appErrorMessage({
            what: "لا يمكن قبض العربون بلا مرجع",
            why: `طريقة الدفع «${leg.method}» ليست نقداً، وحقل «المرجع» فارغ — يلزم رقم القسيمة/التحويل للتدقيق`,
            doThis: "أدخل رقم القسيمة/التحويل/الجهاز في حقل «المرجع»، أو غيّر الطريقة إلى نقد",
          }),
        });
      }
      amountD = round2(amountD.plus(legAmountD));
    }

    // ١) قفل المسوّدة — رأس ترتيب الأقفال، وبوّابة I2.
    const draft = (
      await tx.select().from(receptionDrafts).where(eq(receptionDrafts.id, input.draftId)).for("update").limit(1)
    )[0];
    if (!draft)
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "تعذّر العثور على الطلب المحفوظ",
          why: "الرقم المرسل يشير إلى مسوّدة استقبال محذوفة أو غير موجودة",
          doThis: "أعد تحميل قائمة الطلبات المحفوظة — الطلب قد يكون ثُبِّت أو أُلغي أو حُذف",
        }),
      });
    if (draft.status !== "OPEN") {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "لا يمكن قبض عربون على هذا الطلب",
          why: `الطلب لم يعد مفتوحاً (الحالة حالياً «${draft.status}») — لا يُقبض عربون على طلبٍ مُثبَّت أو ملغى`,
          doThis: "أعد تحميل الطلب — إن كان مُثبَّتاً فالقبض يتم من فاتورة البيع، وإن كان ملغى فأنشئ طلباً جديداً",
        }),
      });
    }
    const elevated = actor.role === "admin" || actor.isOwner === true;
    if (!elevated && Number(draft.branchId) !== Number(actor.branchId)) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: appErrorMessage({
          what: "لا تستطيع العمل على هذا الطلب",
          why: "الطلب يخص فرعاً غير فرعك، وصلاحية عبور الفروع محصورة بالإدارة (admin)",
          doThis: "افتح الطلب من الفرع الذي يخصّه، أو اطلب من الإدارة تنفيذ العملية",
        }),
      });
    }

    // ٢) وردية استقبال مفتوحة للقابض **بنوعها الدقيق** (لا تسامح openShiftIdTx — V12).
    const myShift = await getOpenShift(actor.userId, Number(draft.branchId), "RECEPTION");
    if (!myShift) {
      const anyShift = await getOpenShift(actor.userId, Number(draft.branchId));
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: anyShift
          ? appErrorMessage({
              what: "لا يمكن قبض العربون على هذه الوردية",
              why: `ورديتك المفتوحة ليست وردية استقبال (نوعها «${anyShift.shiftType}» لا RECEPTION) — العربون يُقبض على وردية استقبال يدخل درجها ويُحاسَب عليها`,
              doThis: "أغلق ورديتك الحالية من شاشة الورديات وافتح وردية استقبال (RECEPTION)، ثم أعد قبض العربون",
            })
          : appErrorMessage({
              what: "لا توجد وردية استقبال مفتوحة",
              why: "العربون يدخل درج القابض ويُحاسَب عليه عند إغلاق الوردية — لا وردية استقبال باسمك على هذا الفرع",
              doThis: "افتح وردية استقبال من شاشة الورديات، ثم أعد قبض العربون",
            }),
      });
    }
    // مراجعة ش٤: getOpenShift قراءةٌ عاديّة خارج المعاملة — closeShift المتزامن كان يُهبط إيصال
    // العربون على ورديةٍ أُغلقت وسُوِّيت للتوّ (نقدٌ خارج Z نهائياً — نفس سباق تدقيق ٢٣/٦ الموثَّق
    // في openShiftIdTx). القفل + إعادة الفحص تحت القفل يجعلانه مستحيلاً (ترتيب §٧.٤: مسوّدة ← وردية).
    const lockedShift = (
      await tx
        .select({ status: shifts.status, shiftType: shifts.shiftType })
        .from(shifts)
        .where(eq(shifts.id, Number(myShift.id)))
        .for("update")
        .limit(1)
    )[0];
    if (!lockedShift || lockedShift.status !== "OPEN" || lockedShift.shiftType !== "RECEPTION") {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "لا يمكن إتمام قبض العربون",
          why: "ورديتك أُغلقت أو تغيّر نوعها بين فتح النموذج والحفظ (سباق إغلاق) — لا درج مفتوحاً باسمك الآن",
          doThis: "افتح وردية استقبال جديدة من شاشة الورديات، ثم أعد قبض العربون",
        }),
      });
    }
    const hasCashLeg = rawLegs.some((leg) => leg.method === "CASH");
    await lockMaterializedCashReceiptSourceForWrite(tx, {
      branchId: Number(draft.branchId),
      shiftId: Number(myShift.id),
      cashBucket: hasCashLeg ? "DRAWER" : null,
      paymentMethod: hasCashLeg ? "CASH" : rawLegs[0]!.method,
      status: "COMPLETED",
      approvalStatus: "APPROVED",
    });

    // ٣) I2 تحت القفل: المقبوض الجديد + الصافي المحتجز <= إجمالي الأسطر المُعاد حسابه.
    const held = await heldNetOfDraft(tx, input.draftId);
    const total = await recomputedDraftTotal(tx, input.draftId);
    const nextHeld = round2(held.plus(amountD));
    if (nextHeld.gt(total)) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "المبلغ يتجاوز إجمالي الطلب",
          why: `المحتجز الحالي ${held.toFixed(2)} + العربون الجديد ${amountD.toFixed(2)} = ${nextHeld.toFixed(2)}، وهو أكبر من إجمالي الطلب ${total.toFixed(2)}`,
          doThis: `أنقص مبلغ العربون إلى ${round2(total.minus(held)).toFixed(2)} فأقلّ، أو أضف بنوداً للطلب أوّلاً`,
        }),
      });
    }

    const writeDepositReceipt = async (
      legAmountD: Decimal,
      legMethod: DepositMethod,
      resolvedRef: string | null,
      legTelecomPhone: string | null,
    ) => {
      const rRes = await tx.insert(receipts).values({
        branchId: Number(draft.branchId),
        shiftId: Number(myShift.id),
        direction: "IN",
        amount: toDbMoney(legAmountD),
        paymentMethod: legMethod,
        referenceNumber: resolvedRef,
        telecomSenderPhone: legTelecomPhone,
        cashBucket: legMethod === "CASH" ? "DRAWER" : null,
        status: "COMPLETED",
        description: `عربون طلب محفوظ ${draft.draftNumber}`,
        createdBy: actor.userId,
      });
      return extractInsertId(rRes);
    };

    const paymentIds: number[] = [];
    const receiptIds: number[] = [];

    for (let idx = 0; idx < rawLegs.length; idx++) {
      const leg = rawLegs[idx]!;
      const legAmountD = round2(money(leg.amount));
      let telecomPhone: string | null = null;
      if (leg.method === "TELECOM") {
        const checked = await assertTelecomCollectAllowed(tx, {
          userId: actor.userId,
          branchId: Number(draft.branchId),
          amount: legAmountD.toFixed(2),
          reference: leg.reference,
          senderPhone: leg.telecomSenderPhone ?? null,
        });
        telecomPhone = checked.normalizedSenderPhone;
      }

      if (
        input.enforceExternalPaymentProof &&
        leg.method !== "CASH" &&
        leg.method !== "TELECOM" &&
        (!leg.externalPaymentAttemptId || !leg.externalPaymentDeviceId)
      ) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: appErrorMessage({
            what: "تعذر قبض العربون دون محاولة دفع خارجية مؤكدة",
            why: "القبض بالبطاقة او التحويل او المحفظة يتطلب محاولة دفع مؤكدة مرتبطة بالجهاز",
            doThis: "اكد نجاح عملية الدفع الخارجي اولا ثم اعد حفظ سند العربون",
          }),
        });
      }

      let effectiveReference = leg.reference?.trim() || null;
      let legReceiptId: number;
      if (
        leg.method !== "CASH" &&
        leg.method !== "TELECOM" &&
        leg.externalPaymentAttemptId != null
      ) {
        const [attemptPreview] = await tx
          .select({ channel: externalPaymentAttempts.channel })
          .from(externalPaymentAttempts)
          .where(eq(externalPaymentAttempts.id, Number(leg.externalPaymentAttemptId)))
          .limit(1);
        const targetChannel =
          attemptPreview?.channel === "POS" ||
          attemptPreview?.channel === "SALES_COLLECTION"
            ? attemptPreview.channel
            : "PRINT_POS";
        const attempt = await lockConfirmedExternalPaymentAttempt(
          tx,
          {
            branchId: Number(draft.branchId),
            channel: targetChannel,
            method: leg.method,
            amount: toDbMoney(legAmountD),
            attemptId: leg.externalPaymentAttemptId,
            deviceId: leg.externalPaymentDeviceId ?? null,
          },
          actor,
        );
        effectiveReference = attempt.externalReference;
        legReceiptId = await writeDepositReceipt(
          legAmountD,
          leg.method,
          attempt.externalReference,
          telecomPhone,
        );
        const consumeRes = await tx
          .update(externalPaymentAttempts)
          .set({ receiptId: legReceiptId, consumedAt: new Date() })
          .where(
            and(
              eq(externalPaymentAttempts.id, Number(attempt.id)),
              eq(externalPaymentAttempts.state, "CONFIRMED"),
              sql`${externalPaymentAttempts.invoiceId} IS NULL`,
              sql`${externalPaymentAttempts.receiptId} IS NULL`,
            ),
          );
        const consumedRows = Number(
          (consumeRes as unknown as [{ affectedRows?: number }])?.[0]?.affectedRows ??
            (consumeRes as unknown as { affectedRows?: number })?.affectedRows ??
            0,
        );
        if (consumedRows !== 1) {
          throw new TRPCError({
            code: "CONFLICT",
            message: appErrorMessage({
              what: "تعذر استهلاك محاولة الدفع الخارجي للعربون",
              why: "تم استهلاك محاولة الدفع هذه مسبقا او تغيرت حالتها اثناء الحفظ",
              doThis: "اعد تحديث الشاشة وتحقق من سجل العرابين قبل اعادة المحاولة",
            }),
          });
        }
      } else {
        legReceiptId = await writeDepositReceipt(
          legAmountD,
          leg.method,
          effectiveReference,
          telecomPhone,
        );
      }

      const depositAssetRole = paymentAssetRole(
        leg.method,
        leg.method === "CASH" ? "DRAWER" : null,
        "IN",
      );
      const depositPostingSource = {
        roleDebits: { [depositAssetRole]: legAmountD },
        roleCredits: { OTHER_LIABILITY: legAmountD },
      };
      await postEntry(tx, {
        entryType: "PAYMENT_IN",
        branchId: Number(draft.branchId),
        receiptId: legReceiptId,
        customerId: draft.customerId != null ? Number(draft.customerId) : null,
        amount: legAmountD,
        notes: `[DRAFT_DEPOSIT:${input.draftId}]`,
        postingIntent: createPostingIntent(
          "PAYMENT_IN_OTHER",
          "PAYMENT_IN",
          [
            debitLine(depositAssetRole, legAmountD),
            creditLine("OTHER_LIABILITY", legAmountD),
          ],
          depositPostingSource,
        ),
        postingSourceComponents: depositPostingSource,
      });

      const legRequestKey =
        idx === 0 ? input.clientRequestId : `${input.clientRequestId}:${idx}`;
      const pRes = await tx.insert(orderPayments).values({
        draftId: input.draftId,
        branchId: Number(draft.branchId),
        customerId: draft.customerId != null ? Number(draft.customerId) : null,
        kind: "COLLECTION",
        amount: toDbMoney(legAmountD),
        method: leg.method,
        receiptId: legReceiptId,
        shiftId: Number(myShift.id),
        status: "HELD",
        referenceNumber: effectiveReference,
        clientRequestId: legRequestKey,
        createdBy: actor.userId,
      });
      const legPaymentId = extractInsertId(pRes);
      paymentIds.push(legPaymentId);
      receiptIds.push(legReceiptId);
    }

    const paymentId = paymentIds[0]!;
    const receiptId = receiptIds[0]!;

    // ٥) moneyLocked يُرفع ولا يُخفَض أبداً (العمود الفقريّ لحارس I3 وبوّابة الإلغاء المديريّ).
    if (!draft.moneyLocked) {
      await tx.update(receptionDrafts).set({ moneyLocked: true }).where(eq(receptionDrafts.id, input.draftId));
    }

    await recordIdempotencyKey(tx, "reception.collectDeposit", input.clientRequestId, paymentId);
    return {
      paymentId,
      paymentIds,
      receiptId,
      receiptIds,
      collectedTotal: toDbMoney(nextHeld),
      heldBefore: toDbMoney(held),
      draftNumber: draft.draftNumber,
      shiftId: Number(myShift.id),
      idempotentReplay: false as const,
    };
  });
}

/**
 * ردّ عربونٍ محتجز — **بطريقة القبض حتماً**، مربوطاً بأمّه (parentPaymentId)، بمبلغٍ <= الصافي
 * المتبقّي منها. المطبَّق على فاتورة (APPLIED) لا يُردّ من هنا — مسارُه مرتجع الفاتورة المديريّ.
 * النقد يخرج من درج الفرع بفحص كفايةٍ (مرآة workOrder/cancel.ts) ⇒ I17: OUT موثَّق مربوط.
 */
export async function refundDeposit(
  input: RefundDepositInput,
  actor: Actor & { role?: string },
  opts: {
    refundShiftId?: number | null;
    approvedByManagerId?: number | null;
    cashBucket?: "DRAWER" | "TREASURY" | null;
    reference?: string | null;
  } = {},
) {
  return withTx(async (tx) => {
    const existingPendingId = await findIdempotentRefId(tx, "reception.refundDeposit.pending", input.clientRequestId);
    if (existingPendingId) {
      const pendingReceipt = (
        await tx.select().from(receipts).where(eq(receipts.id, existingPendingId)).limit(1)
      )[0];
      if (
        !pendingReceipt ||
        !pendingReceipt.internalNote?.startsWith("WORK_ORDER_CUSTOMER_REFUND:DRAFT_DEPOSIT:")
      ) {
        throw new TRPCError({
          code: "CONFLICT",
          message: appErrorMessage({
            what: "مفتاح طلب رد العربون غير متوافق",
            why: "معرّف الإعادة لا يطابق طلب رد عربون مسوّدة معلّق",
            doThis: "أعد المحاولة بمفتاح طلب جديد",
          }),
        });
      }
      if (!canCrossBranches(actor) && Number(pendingReceipt.branchId) !== Number(actor.branchId)) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: appErrorMessage({
            what: "لا تستطيع الوصول إلى طلب رد عربون فرع آخر",
            why: "مفتاح الطلب يخص فرعاً مختلفاً عن فرع حسابك",
            doThis: "استخدم الفرع الصحيح أو مفتاح طلب جديد",
          }),
        });
      }
      return {
        refundPaymentId: null,
        refundReceiptId: Number(pendingReceipt.id),
        pendingApproval: pendingReceipt.approvalStatus === "PENDING_APPROVAL",
        idempotentReplay: true as const,
      };
    }
    const existingId = await findIdempotentRefId(tx, "reception.refundDeposit", input.clientRequestId);
    if (existingId) {
      const row = (
        await tx.select().from(orderPayments).where(eq(orderPayments.id, existingId)).limit(1)
      )[0];
      if (row) {
        if (!canCrossBranches(actor) && Number(row.branchId) !== Number(actor.branchId)) {
          throw new TRPCError({
            code: "FORBIDDEN",
            message: appErrorMessage({
              what: "لا تستطيع الوصول إلى عملية رد عربون فرع آخر",
              why: "مفتاح الطلب يخص فرعاً مختلفاً عن فرع حسابك",
              doThis: "استخدم الفرع الصحيح أو مفتاح طلب جديد",
            }),
          });
        }
        if (row.parentPaymentId != null && Number(row.parentPaymentId) !== Number(input.paymentId)) {
          throw new TRPCError({
            code: "CONFLICT",
            message: appErrorMessage({
              what: "مفتاح طلب رد العربون مستخدم لقيد آخر",
              why: "لا يمكن إعادة استخدام نفس مفتاح الطلب لرد عربون مختلف",
              doThis: "أعد المحاولة بمفتاح طلب جديد",
            }),
          });
        }
        return {
          refundPaymentId: existingId,
          refundReceiptId: row.receiptId != null ? Number(row.receiptId) : null,
          pendingApproval: false as const,
          idempotentReplay: true as const,
        };
      }
      return {
        refundPaymentId: existingId,
        refundReceiptId: null,
        pendingApproval: false as const,
        idempotentReplay: true as const,
      };
    }

    const amountD = round2(money(input.amount));
    if (amountD.lte(0))
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "مبلغ الردّ غير صالح",
          why: "المبلغ يجب أن يكون أكبر من صفر — ردٌّ بقيمة 0 لا يعني عملية",
          doThis: "أدخل مبلغاً موجباً في حقل «مبلغ الردّ» ثم أعد المحاولة",
        }),
      });

    const currentAuthority = await loadCurrentOperationalAuthorityTx(
      tx,
      actor.userId,
    );
    if (
      currentAuthority.branchId !== actor.branchId ||
      currentAuthority.role !== actor.role
    ) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "تعذر تثبيت تفويض رد العربون",
          why: "تغير دور الحساب أو فرعه أثناء تنفيذ الرد",
          doThis: "حدث الصفحة وأعد رد العربون بصلاحيات الحساب الحالية",
        }),
      });
    }
    await assertOperationAuthorityTx(
      tx,
      actor,
      "reception.refundDeposit",
      ["admin", "manager", "cashier"].includes(actor.role ?? ""),
    );
    const currentActorOperationUser = await loadOperationUserTx(tx, actor.userId);
    const currentActorApprovalAllowed = currentAuthority.isOwner || (
      storedCanonicalOperationAllowed(currentActorOperationUser, "salesControl.approve") ??
      moduleAccessAllowed(
        currentActorOperationUser.role,
        currentActorOperationUser.permissionsOverride as PermissionMap | null,
        "sales",
        "FULL",
        ["manager", "admin"],
      )
    );

    let managerApprovalValidated = false;
    let managerApprovalCandidate: {
      branchId: number | null;
      isOwner: boolean;
      role: string;
      canApprove: boolean;
    } | null = null;
    if (opts.approvedByManagerId != null) {
      const approverAuthority = await loadCurrentOperationalAuthorityTx(
        tx,
        opts.approvedByManagerId,
      );
      const approverOperationUser = await loadOperationUserTx(
        tx,
        opts.approvedByManagerId,
      );
      const approverCanApprove = approverAuthority.isOwner || (
        storedCanonicalOperationAllowed(approverOperationUser, "salesControl.approve") ??
        moduleAccessAllowed(
          approverOperationUser.role,
          approverOperationUser.permissionsOverride as PermissionMap | null,
          "sales",
          "FULL",
          ["manager", "admin"],
        )
      );
      managerApprovalCandidate = {
        branchId: approverAuthority.branchId,
        isOwner: approverAuthority.isOwner,
        role: approverAuthority.role,
        canApprove: Boolean(approverCanApprove),
      };
    }

    // قراءة استرشادية لمعرفة المسوّدة ومصدر النقد قبل الأقفال (الترتيب القياسي: مصدر النقد ← مسوّدة ← الصف المالي).
    const probe = (
      await tx.select().from(orderPayments).where(eq(orderPayments.id, input.paymentId)).limit(1)
    )[0];
    if (!probe || probe.kind !== "COLLECTION") {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "تعذّر ردّ العربون",
          why: "سجل قبض العربون المُشار إليه غير موجود، أو نوعه ليس COLLECTION (قد يكون سجل ردٍّ أو تطبيقٍ)",
          doThis: "أعد تحميل سجل عرابين الطلب واختر سجل القبض الأصلي، ثم أعد الردّ",
        }),
      });
    }
    const draftPreview = (
      await tx.select({ id: receptionDrafts.id, branchId: receptionDrafts.branchId }).from(receptionDrafts).where(eq(receptionDrafts.id, Number(probe.draftId))).limit(1)
    )[0];
    if (!draftPreview) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "تعذّر العثور على الطلب المحفوظ",
          why: "الرقم المرسل يشير إلى مسوّدة استقبال محذوفة أو غير موجودة",
          doThis: "أعد تحميل قائمة الطلبات المحفوظة — الطلب قد يكون ثُبِّت أو أُلغي أو حُذف",
        }),
      });
    }
    const elevatedPreview = actor.role === "admin" || actor.isOwner === true || currentAuthority.isOwner;
    if (!elevatedPreview && Number(draftPreview.branchId) !== Number(actor.branchId)) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: appErrorMessage({
          what: "لا تستطيع العمل على هذا الطلب",
          why: "الطلب يخص فرعاً غير فرعك، وصلاحية عبور الفروع محصورة بالإدارة (admin)",
          doThis: "افتح الطلب من الفرع الذي يخصّه، أو اطلب من الإدارة تنفيذ العملية",
        }),
      });
    }

    if (managerApprovalCandidate) {
      managerApprovalValidated = Boolean(
        managerApprovalCandidate.canApprove &&
        (managerApprovalCandidate.isOwner ||
          managerApprovalCandidate.role === "admin" ||
          managerApprovalCandidate.branchId === Number(draftPreview.branchId)) &&
        (managerApprovalCandidate.isOwner || opts.approvedByManagerId !== actor.userId)
      );
      if (!managerApprovalValidated) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: appErrorMessage({
            what: "تعذر تثبيت موافقة المدير على رد العربون",
            why: "حساب المدير لم يعد فعالاً، أو سُحبت منه صلاحية اعتماد العمليات، أو لم يعد مخولاً لفرع الطلب",
            doThis: "أعد إدخال اعتماد مدير فعال يملك صلاحية الاعتماد في فرع الطلب ثم أعد المحاولة",
          }),
        });
      }
    }

    const previewCollectedMethod = (probe.method ?? "CASH") as DepositMethod;
    const previewMethod: DepositMethod = previewCollectedMethod === "TELECOM" ? "CASH" : previewCollectedMethod;
    const previewCollShiftId = probe.shiftId != null ? Number(probe.shiftId) : null;
    const previewCollShift = previewCollShiftId != null
      ? (await tx.select({ status: shifts.status, userId: shifts.userId }).from(shifts).where(eq(shifts.id, previewCollShiftId)).limit(1))[0]
      : undefined;
    const previewSameOpenShift =
      previewCollShift != null &&
      previewCollShift.status === "OPEN" &&
      Number(previewCollShift.userId) === actor.userId;

    // قفل مصدر النقد قبل قفل المسوّدة/الصف المالي لمنع جمود InnoDB
    let prelockedShiftId: number | null = null;
    let prelockedCashBucket: "DRAWER" | "TREASURY" | null = null;
    let prelockedTreasuryApproval: ExternalTreasuryDisbursementApproval | null = null;
    if (previewMethod === "CASH") {
      if (!currentActorApprovalAllowed && !managerApprovalValidated && !previewSameOpenShift) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: appErrorMessage({
            what: "يتطلب ردّ هذا العربون النقدي اعتماد مدير",
            why: `العربون قُبض على وردية #${previewCollShiftId ?? "?"} وهي مغلقة الآن أو ليست ورديتك — المال عاد إلى الخزينة، وسطح الاحتيال النقديّ العابر للورديات أعلى`,
            doThis: "أدخل اعتماد مدير في نافذة الرد، أو ردّه من نفس وردية القبض قبل إغلاقها",
          }),
        });
      }
      const explicitShiftId = opts.refundShiftId ?? input.refundShiftId ?? null;
      const requestedBucket = opts.cashBucket ?? input.cashBucket ?? null;
      if (requestedBucket === "TREASURY" && (previewSameOpenShift || !currentAuthority.isOwner)) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: appErrorMessage({
            what: "الصرف من خزينة الفرع محصور بحساب مالك نشط",
            why: previewSameOpenShift
              ? "العربون ما زال داخل وردية القبض المفتوحة؛ لا يجوز صرفه من خزينة الفرع"
              : "لا يملك حسابك صلاحية الصرف المباشر من خزينة الفرع",
            doThis: "استخدم درج ورديتك المفتوح أو ارفع الطلب إلى المالك",
          }),
        });
      }
      const openBranchShifts = await tx
        .select({ id: shifts.id, userId: shifts.userId })
        .from(shifts)
        .where(
          and(
            eq(shifts.branchId, Number(draftPreview.branchId)),
            eq(shifts.status, "OPEN"),
          ),
        );
      const actorHasOpenDrawer = openBranchShifts.some(
        (s) => Number(s.userId) === actor.userId,
      );
      const originalShiftClosed =
        previewCollShift != null && previewCollShift.status === "CLOSED";
      const routeToTreasury =
        requestedBucket === "TREASURY" ||
        (explicitShiftId == null &&
          requestedBucket !== "DRAWER" &&
          (originalShiftClosed ||
            openBranchShifts.length === 0 ||
            (!actorHasOpenDrawer &&
              (currentAuthority.isOwner ||
                currentAuthority.role === "admin" ||
                currentAuthority.role === "manager" ||
                currentActorApprovalAllowed))));
      if (routeToTreasury) {
        assertTreasuryOutException("WORK_ORDER_CANCELLATION_COMPENSATION");
        const lockedSource = await lockMaterializedCashReceiptSourceForWrite(tx, {
          branchId: Number(draftPreview.branchId),
          shiftId: null,
          cashBucket: "TREASURY",
          paymentMethod: "CASH",
          status: "COMPLETED",
        });
        prelockedTreasuryApproval = await authorizeExternalTreasuryDisbursement(tx, {
          actor,
          makerUserIds: [],
          branchIds: [Number(draftPreview.branchId)],
          operation: "استرداد عربون طلب محفوظ من الخزينة",
          prelockedTreasurySources: lockedSource ? [lockedSource] : undefined,
        });
        prelockedShiftId = null;
        prelockedCashBucket = "TREASURY";
      } else {
        const resolved = await resolveBranchCashShiftTx(
          tx,
          Number(draftPreview.branchId),
          explicitShiftId,
        );
        prelockedShiftId = resolved.shiftId;
        prelockedCashBucket = "DRAWER";
      }
    }

    const draft = (
      await tx.select().from(receptionDrafts).where(eq(receptionDrafts.id, Number(probe.draftId))).for("update").limit(1)
    )[0];
    if (!draft)
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "تعذّر العثور على الطلب المحفوظ",
          why: "الرقم المرسل يشير إلى مسوّدة استقبال محذوفة أو غير موجودة",
          doThis: "أعد تحميل قائمة الطلبات المحفوظة — الطلب قد يكون ثُبِّت أو أُلغي أو حُذف",
        }),
      });
    const payment = (
      await tx.select().from(orderPayments).where(eq(orderPayments.id, input.paymentId)).for("update").limit(1)
    )[0]!;

    const elevated = actor.role === "admin" || actor.isOwner === true;
    if (!elevated && Number(draft.branchId) !== Number(actor.branchId)) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: appErrorMessage({
          what: "لا تستطيع العمل على هذا الطلب",
          why: "الطلب يخص فرعاً غير فرعك، وصلاحية عبور الفروع محصورة بالإدارة (admin)",
          doThis: "افتح الطلب من الفرع الذي يخصّه، أو اطلب من الإدارة تنفيذ العملية",
        }),
      });
    }
    if (payment.status !== "HELD") {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: payment.status === "APPLIED"
          ? appErrorMessage({
              what: "لا يمكن ردّ هذا المبلغ من هنا",
              why: "المبلغ طُبِّق على فاتورةٍ عند تثبيت الطلب — لم يعد محتجزاً، بل جزءٌ من قبض الفاتورة",
              doThis: "افتح الفاتورة المرتبطة واعمل مرتجعاً باعتماد مدير — لا ردّ عربون على مالٍ طُبِّق",
            })
          : appErrorMessage({
              what: "لا يمكن ردّ هذا القبض ثانيةً",
              why: "القبض مردودٌ بكامله سلفاً (الحالة REFUNDED) — لا يوجد رصيد محتجز يُردّ",
              doThis: "أعد تحميل سجل عرابين الطلب لعرض الحالة الصحيحة",
            }),
      });
    }

    // قراءةٌ قافلة (نفس فخّ لقطة MVCC): ردّان متزامنان لا يتجاوزان المتبقّي معاً.
    const draftPendingRefundNote = `WORK_ORDER_CUSTOMER_REFUND:DRAFT_DEPOSIT:${Number(draft.id)}:${Number(input.paymentId)}`;
    const refunded = await tx
      .select({ v: sql<string>`COALESCE(SUM(${orderPayments.amount}), 0)` })
      .from(orderPayments)
      .where(and(eq(orderPayments.parentPaymentId, input.paymentId), eq(orderPayments.kind, "REFUND")))
      .for("update");
    const pendingNonCashRows = await tx
      .select({
        amount: receipts.amount,
        internalNote: receipts.internalNote,
        status: receipts.status,
        approvalStatus: receipts.approvalStatus,
      })
      .from(receipts)
      .where(
        and(
          eq(receipts.direction, "OUT"),
          eq(receipts.status, "PENDING"),
          eq(receipts.approvalStatus, "PENDING_APPROVAL"),
          eq(receipts.internalNote, draftPendingRefundNote),
        ),
      )
      .for("update");
    const pendingNonCashSum = pendingNonCashRows
      .filter(
        (r) =>
          r.status === "PENDING" &&
          r.approvalStatus === "PENDING_APPROVAL" &&
          r.internalNote === draftPendingRefundNote,
      )
      .reduce((acc, r) => acc.plus(money(r.amount)), money(0));
    const refundable = round2(
      money(payment.amount)
        .minus(money(refunded[0]?.v ?? "0"))
        .minus(pendingNonCashSum),
    );
    if (amountD.gt(refundable)) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "مبلغ الردّ يتجاوز المتبقّي",
          why: `مبلغ الردّ المطلوب ${amountD.toFixed(2)} أكبر من الرصيد المتبقّي من هذا القبض (${refundable.toFixed(2)}) بعد ردوده السابقة`,
          doThis: `أنقص مبلغ الردّ إلى ${refundable.toFixed(2)} فأقلّ، أو اقسم على أكثر من قبض`,
        }),
      });
    }

    const refundCap = currentAuthority.caps.maxRefundAmountIqd;
    const bypassDirectCap =
      currentActorApprovalAllowed ||
      managerApprovalValidated;
    if (
      !bypassDirectCap &&
      refundCap != null &&
      amountD.gt(money(refundCap))
    ) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: appErrorMessage({
          what: "يتطلب رد العربون اعتماد مدير",
          why: `مبلغ الرد ${amountD.toFixed(2)} د.ع يتجاوز سقف حسابك ${money(refundCap).toFixed(2)} د.ع`,
          doThis:
            "أدخل اعتماد المدير في نافذة الرد، أو خفّض المبلغ إلى السقف المباشر المسموح",
        }),
      });
    }

    // بطريقة القبض حتماً — لا «قُبض بطاقةً ورُدّ نقداً» (I17 + اختبار ش٤ الصريح).
    // **استثناء رصيد زين** (مراجعة عدائية ٦/٨): لا سكّة ردٍّ فيزيائية له — الكارت شُحن ولا
    // يُعاد شحنه للزبون؛ إيصال OUT بTELECOM كان يُنقص الحساب المشتقّ بينما رصيد زين الحقيقي
    // لا يتحرّك ⇒ فرقُ مطابقةٍ شبحيّ دائم. الردّ نقداً من الدرج (بفحص كفايته) والأصل موسوم.
    const collectedMethod = (payment.method ?? "CASH") as DepositMethod;
    const method: DepositMethod = collectedMethod === "TELECOM" ? "CASH" : collectedMethod;

    // قرار المالك (ب، ٨/٨) — سلطة ردّ العربون بحسب الطريقة والوردية:
    //  • بطاقة/تحويل/محفظة (غير النقد): ردٌّ ذاتيّ **أي وقت** — عكسٌ بأثرٍ بنكيّ واضح، لا نقد يُجيَّب.
    //  • نقد (ويشمل زين المردود نقداً): ذاتيّ فقط ضمن **وردية القبض نفسها وهي مفتوحة** (المال ما زال
    //    في درج القابض). عبر ورديةٍ أخرى أو بعد إغلاق وردية القبض (المال عاد للخزينة بالعهدة الوسيطة)
    //    ⇒ اعتماد مدير — سطح الاحتيال النقديّ العابر للورديات أعلى. (admin/manager يمرّان ذاتياً.)
    const collShiftId = payment.shiftId != null ? Number(payment.shiftId) : null;
    const collShift = collShiftId != null
      ? (await tx.select({ status: shifts.status, userId: shifts.userId }).from(shifts).where(eq(shifts.id, collShiftId)).limit(1))[0]
      : undefined;

    if (method === "CASH" && !currentActorApprovalAllowed && !managerApprovalValidated) {
      const sameOpenShift = collShift != null && collShift.status === "OPEN" && Number(collShift.userId) === actor.userId;
      if (!sameOpenShift) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: appErrorMessage({
            what: "يتطلب ردّ هذا العربون النقدي اعتماد مدير",
            why: `العربون قُبض على وردية #${collShiftId ?? "?"} وهي مغلقة الآن أو ليست ورديتك — المال عاد إلى الخزينة، وسطح الاحتيال النقديّ العابر للورديات أعلى`,
            doThis: "أدخل اعتماد مدير في نافذة الرد، أو ردّه من نفس وردية القبض قبل إغلاقها",
          }),
        });
      }
    }

    const legCustomerId = payment.customerId != null ? Number(payment.customerId) : null;
    // قرار المالك (3أ): ردّ عربون المسوّدة غير النقدي (بطاقة/تحويل/محفظة) لا يُغلق فوراً ولا يقبل
    // مرجع القبض الأصلي كمرجع استرداد، بل يذهب إلى طابور «بانتظار اعتماد المالك» بلا أثر دفتري مسبق.
    if (method !== "CASH") {
      assertNonPhysicalOutReceipt({
        classification: "NON_CASH_METHOD",
        paymentMethod: method,
        cashBucket: null,
        approvalStatus: "PENDING_APPROVAL",
        operation: "طلب رد عربون طلب محفوظ غير نقدي",
      });
      const rRes = await tx.insert(receipts).values({
        branchId: Number(draft.branchId),
        shiftId: null,
        direction: "OUT",
        amount: toDbMoney(amountD),
        paymentMethod: method,
        cashBucket: null,
        status: "PENDING",
        approvalStatus: "PENDING_APPROVAL",
        referenceNumber: null,
        partyType: legCustomerId != null ? "CUSTOMER" : "OTHER",
        partyId: legCustomerId,
        internalNote: draftPendingRefundNote,
        description: `طلب رد عربون طلب محفوظ ${draft.draftNumber}: ${input.reason}`,
        createdBy: actor.userId,
      });
      const refundReceiptId = extractInsertId(rRes);
      await recordIdempotencyKey(tx, "reception.refundDeposit.pending", input.clientRequestId, refundReceiptId);
      return {
        refundPaymentId: null,
        refundReceiptId,
        shiftId: null,
        refundableBefore: toDbMoney(refundable),
        pendingApproval: true as const,
        idempotentReplay: false as const,
      };
    }

    const shiftId: number | null = prelockedShiftId;
    const refundCashBucket: "DRAWER" | "TREASURY" = prelockedCashBucket ?? "DRAWER";
    if (refundCashBucket === "TREASURY") {
      if (!prelockedTreasuryApproval) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: appErrorMessage({
            what: "تعذر تثبيت اعتماد الصرف من الخزينة",
            why: "الصرف من خزينة الفرع محصور بحساب مالك نشط",
            doThis: "استخدم درج ورديتك المفتوح أو ارفع الطلب إلى المالك",
          }),
        });
      }
      await assertApprovedTreasuryOutAvailable(
        tx,
        {
          branchId: Number(draft.branchId),
          amount: amountD,
          operation: "استرداد عربون طلب محفوظ من الخزينة",
        },
        prelockedTreasuryApproval,
      );
    } else {
      await assertCashOutAvailable(tx, {
        branchId: Number(draft.branchId),
        cashBucket: "DRAWER",
        shiftId,
        amount: amountD,
        operation: "استرداد عربون طلب محفوظ",
      });
    }

    const rRes = await tx.insert(receipts).values({
      branchId: Number(draft.branchId),
      shiftId,
      direction: "OUT",
      amount: toDbMoney(amountD),
      paymentMethod: "CASH",
      cashBucket: refundCashBucket,
      status: "COMPLETED",
      referenceNumber: `DRF-REFUND-${Number(draft.id)}`,
      description: `استرداد عربون طلب محفوظ ${draft.draftNumber}: ${input.reason}${collectedMethod === "TELECOM" ? " (أصل القبض: رصيد زين — رُدّ نقداً)" : ""}`,
      createdBy: actor.userId,
    });
    const refundReceiptId = extractInsertId(rRes);
    const refundAssetRole = paymentAssetRole("CASH", refundCashBucket, "OUT");
    const refundPostingSource = {
      roleDebits: { OTHER_LIABILITY: amountD },
      roleCredits: { [refundAssetRole]: amountD },
    };
    // مراجعة ش٤: ساقا الردّ بعميل **القبض الأمّ** لا بعميل المسوّدة الحاليّ — تغييرُ عميل
    // المسوّدة بين القبض والردّ كان يترك ساقين على عميلين مختلفين دائمتين في AR الفرعيّ المشتقّ.
    await postEntry(tx, {
      entryType: "PAYMENT_OUT",
      branchId: Number(draft.branchId),
      receiptId: refundReceiptId,
      customerId: legCustomerId,
      amount: amountD,
      notes: `[DRAFT_DEPOSIT:${Number(draft.id)}] استرداد: ${input.reason}`,
      postingIntent: createPostingIntent("PAYMENT_OUT_OTHER", "PAYMENT_OUT", [debitLine("OTHER_LIABILITY", amountD), creditLine(refundAssetRole, amountD)], refundPostingSource),
      postingSourceComponents: refundPostingSource,
    });

    const refRes = await tx.insert(orderPayments).values({
      draftId: Number(draft.id),
      branchId: Number(draft.branchId),
      customerId: legCustomerId,
      kind: "REFUND",
      amount: toDbMoney(amountD),
      method: "CASH",
      receiptId: refundReceiptId,
      shiftId,
      referenceNumber: null,
      parentPaymentId: input.paymentId,
      clientRequestId: input.clientRequestId,
      createdBy: actor.userId,
    });
    const refundPaymentId = extractInsertId(refRes);

    if (amountD.gte(refundable)) {
      await tx.update(orderPayments).set({ status: "REFUNDED" }).where(eq(orderPayments.id, input.paymentId));
    }
    // moneyLocked لا يُخفَض أبداً — حتى بعد ردٍّ كامل يبقى الإلغاء مديرياً (أثرٌ ماليّ مرّ من هنا).

    await recordIdempotencyKey(tx, "reception.refundDeposit", input.clientRequestId, refundPaymentId);
    return {
      refundPaymentId,
      refundReceiptId,
      // لإتمام حمولة التدقيق في الراوتر (درج الخروج + المتبقّي قبل الردّ).
      shiftId,
      refundableBefore: toDbMoney(refundable),
      pendingApproval: false as const,
      idempotentReplay: false as const,
    };
  });
}

/**
 * ردّ حصص P لأمر شغلٍ يُلغى (تُستدعى داخل معاملة cancelWorkOrder بعد ردّ إيصال N):
 * لكل حصّة قبضٍ مطبَّقة إيصال OUT بطريقة قبضها + قيد PAYMENT_OUT + صفّ REFUND مربوط بأمّه.
 * النقد من درج الفرع بفحص كفايةٍ تراكميّ (نفس ضابط ردّ N في cancel.ts).
 */
export async function refundAppliedCollectionsForWorkOrder(
  tx: Tx,
  args: { workOrderId: number; branchId: number; customerId: number | null; actor: Actor; refundShiftId?: number | null },
) {
  const parts = await appliedCollectionsForWorkOrder(tx, args.workOrderId);
  if (!parts.length) return { refunded: "0.00" };
  let cashShift: { shiftId: number } | null = null;
  let total = money(0);
  for (const part of parts) {
    const amountD = round2(money(part.amount));
    if (amountD.lte(0)) continue;
    // استثناء رصيد زين (مراجعة عدائية ٦/٨ — مرآة refundDeposit): لا سكّة ردٍّ له؛ إيصال OUT
    // بTELECOM يُنقص الحساب المشتقّ زوراً ⇒ يُردّ نقداً من الدرج والأصل موسوم.
    const refundMethod: DepositMethod = part.method === "TELECOM" ? "CASH" : part.method;
    const isImmediateCash = refundMethod === "CASH";
    let shiftId: number | null = null;
    if (isImmediateCash) {
      if (!cashShift) {
        const resolved = await resolveBranchCashShiftTx(tx, args.branchId, args.refundShiftId ?? null);
        cashShift = { shiftId: resolved.shiftId };
      }
      shiftId = cashShift.shiftId;
      await assertCashOutAvailable(tx, {
        branchId: args.branchId, cashBucket: "DRAWER", shiftId,
        amount: amountD, operation: "رد حصة عربون أمر الشغل",
      });
    } else {
      assertNonPhysicalOutReceipt({
        classification: "NON_CASH_METHOD",
        paymentMethod: refundMethod,
        cashBucket: null,
        approvalStatus: "PENDING_APPROVAL",
        operation: "طلب رد حصة عربون أمر شغل غير نقدية",
      });
    }
    const rRes = await tx.insert(receipts).values({
      branchId: args.branchId,
      shiftId,
      workOrderId: args.workOrderId,
      direction: "OUT",
      amount: toDbMoney(amountD),
      paymentMethod: refundMethod,
      cashBucket: isImmediateCash ? "DRAWER" : null,
      status: isImmediateCash ? "COMPLETED" : "PENDING",
      approvalStatus: isImmediateCash ? "APPROVED" : "PENDING_APPROVAL",
      referenceNumber: isImmediateCash ? `WO-CANCEL-REFUND-${args.workOrderId}` : null,
      partyType: (part.customerId ?? args.customerId) != null ? "CUSTOMER" : "OTHER",
      partyId: part.customerId ?? args.customerId ?? null,
      internalNote: isImmediateCash
        ? null
        : `WORK_ORDER_CUSTOMER_REFUND:APPLIED:${args.workOrderId}:${part.collectionId}:DEFERRED_APPLY`,
      description: `ردّ حصّة عربونٍ مقبوضةٍ سلفاً — إلغاء طلب #${args.workOrderId}${part.method === "TELECOM" ? " (أصل القبض: رصيد زين — رُدّ نقداً)" : ""}`,
      createdBy: args.actor.userId,
    });
    const refundReceiptId = extractInsertId(rRes);
    if (isImmediateCash) {
      const refundAssetRole = paymentAssetRole(refundMethod, "DRAWER", "OUT");
      const refundPostingSource = {
        roleDebits: { OTHER_LIABILITY: amountD },
        roleCredits: { [refundAssetRole]: amountD },
      };
      // عميل ساقَي الردّ = عميل القبض الأمّ (لا عميل أمر الشغل) — تناظرٌ بنيويّ مهما تغيّر الربط.
      await postEntry(tx, {
        entryType: "PAYMENT_OUT",
        branchId: args.branchId,
        receiptId: refundReceiptId,
        customerId: part.customerId ?? args.customerId,
        amount: amountD,
        notes: `استرداد حصّة عربون مقبوضةٍ سلفاً — إلغاء طلب #${args.workOrderId}`,
        postingIntent: createPostingIntent("PAYMENT_OUT_OTHER", "PAYMENT_OUT", [debitLine("OTHER_LIABILITY", amountD), creditLine(refundAssetRole, amountD)], refundPostingSource),
        postingSourceComponents: refundPostingSource,
      });
      if (part.draftId != null) {
        await tx.insert(orderPayments).values({
          draftId: part.draftId,
          branchId: args.branchId,
          customerId: part.customerId ?? args.customerId,
          kind: "REFUND",
          amount: toDbMoney(amountD),
          method: refundMethod,
          receiptId: refundReceiptId,
          shiftId,
          parentPaymentId: part.collectionId,
          appliedKind: "WORKORDER",
          appliedId: args.workOrderId,
          createdBy: args.actor.userId,
        });
      }
      total = total.plus(amountD);
    }
  }
  return { refunded: toDbMoney(round2(total)) };
}
