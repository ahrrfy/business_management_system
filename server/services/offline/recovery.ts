// طابور استرداد المبيعات الأوفلاينية المرفوضة — المسار و-٤ (ورقة الإصلاحات ١٦/٨).
//
// الجذر: بيعٌ نقديّ التُقط أوفلاين ووصل بعد إغلاق ورديته (أو بعد ٧٢ ساعة) يُرفض ولا يُكتب
// منه شيء، بينما **الزبون دفع والبضاعة خرجت**. رسالة الرفض نفسها تُحيل إلى «مراجعة التسوية
// اللاحقة» — ولم تكن موجودة. هنا هي.
//
// الثابت الحاكم: هذا الملفّ **لا يُنشئ أثراً مالياً**. الالتقاط تسجيلُ ادّعاءٍ لا قيد؛ والقيد
// يُكتب حصراً عند ترحيل المدير بنواة البيع/المرتجع داخل معاملة عنصر الاسترداد نفسها.
import { TRPCError } from "@trpc/server";
import { and, asc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import {
  invoices,
  idempotencyKeys,
  offlineRecoveryItems,
  shifts,
  users,
} from "../../../drizzle/schema";
import type { TrpcContext } from "../../context";
import { logger } from "../../logger";
import { logAuditTx } from "../auditService";
import {
  enqueuePostCommit,
  requireDb,
  withGovernanceTx,
  withTx,
  type Actor,
} from "../tx";
import { offlineSaleInput, type ReplayOfflineSaleInput } from "./replaySale";
import {
  replayOfflineReturnInTx,
  type ReplayOfflineReturnInput,
} from "./replayReturn";
import { createSaleInTx, notifySaleCustomerAfterCommit } from "../sale/create";
import type { CreateSaleInput } from "../sale/types";
import {
  createPrintSaleInTx,
  OFFLINE_PRINT_REPLAY_CAPABILITY,
} from "../printSaleService";
import type { ReplayOfflinePrintSaleInput } from "./replayPrintSale";
import { checkoutReceptionInTx } from "../receptionCheckoutService";
import type { ReplayOfflineReceptionInput } from "./replayReception";
import { money, toDbMoney } from "../money";
import { appErrorMessage } from "@shared/errors";
import { idempotencyHash, payloadHashMatches } from "../idempotency";
import { canCrossBranches } from "../../lib/branchAuthority";

type AuditContext = Pick<TrpcContext, "user" | "req">;

/**
 * التقاط رفضٍ خادمياً — يُستدعى من الراوتر لحظة رفض الترحيل لسببِ أعمال.
 *
 * **صامتٌ عمداً عند الفشل:** الالتقاط خدمةُ إنقاذ، ولا يجوز أن يُحوِّل رفضاً مفهوماً إلى خطأ
 * ٥٠٠ يُربك الكاشير. وidempotent بـ`clientRequestId` (قيد فريد) لأنّ الجهاز يُعيد المحاولة
 * بطبعه ⇒ الطابور يعكس عدد العمليات لا عدد المحاولات.
 */
export async function captureRejectedReplay(
  input: ReplayOfflineSaleInput,
  rejectCode: string,
  rejectReason: string,
  submittedByUserId: number,
  channel: "RETAIL" | "PRINT" | "RECEPTION" | "RETURN" = "RETAIL",
): Promise<boolean> {
  try {
    const db = requireDb();
    await db
      .insert(offlineRecoveryItems)
      .values({
        branchId: input.branchId,
        deviceId: input.deviceId ?? null,
        clientRequestId: input.clientRequestId,
        offlineReceiptNumber: input.offlineReceiptNumber,
        capturedAt: new Date(input.capturedAt),
        payload: JSON.stringify(input),
        rejectCode,
        rejectReason,
        submittedByUserId,
        channel,
      })
      .onDuplicateKeyUpdate({
        set: {
          rejectCode: sql`CASE WHEN ${offlineRecoveryItems.recoveryStatus} = 'PENDING' THEN ${rejectCode} ELSE ${offlineRecoveryItems.rejectCode} END`,
          rejectReason: sql`CASE WHEN ${offlineRecoveryItems.recoveryStatus} = 'PENDING' THEN ${rejectReason} ELSE ${offlineRecoveryItems.rejectReason} END`,
          submittedByUserId: sql`CASE WHEN ${offlineRecoveryItems.recoveryStatus} = 'PENDING' THEN ${submittedByUserId} ELSE ${offlineRecoveryItems.submittedByUserId} END`,
        },
      });
    return true;
  } catch (e) {
    // فشل الالتقاط لا يُغيّر نتيجة الترحيل ولا يجوز أن يحجب رسالة الرفض عن المستخدم —
    // **لكنّه لا يُبتلَع صامتاً**: صمتٌ هنا يعني بيعاً مدفوعاً يضيع بلا أثر، وهو العطل نفسه
    // الذي جاءت هذه الشريحة لتغلقه. يُسجَّل بمستوى error كي يظهر في مراقبة الإنتاج.
    logger.error(
      {
        err: e instanceof Error ? { message: e.message } : e,
        offlineReceiptNumber: input.offlineReceiptNumber,
        branchId: input.branchId,
      },
      "offline.recovery: تعذّر التقاط بيعٍ أوفلاينيّ مرفوض — خطر ضياع نقد",
    );
    return false;
  }
}

export interface RecoveryQueueRow {
  id: number;
  branchId: number;
  submittedByUserId: number | null;
  quarantineClassification: string | null;
  cryptoProofVerifiedAtQuarantine: boolean;
  clientClockUnverifiedByServerWallClock: boolean;
  offlineReceiptNumber: string;
  capturedAt: Date;
  amount: string;
  lineCount: number;
  deviceId: string | null;
  rejectCode: string;
  rejectReason: string | null;
  ageDays: number;
  channel: "RETAIL" | "PRINT" | "RECEPTION" | "RETURN";
  /** الترحيل الآليّ لبيع التجزئة وحده؛ البقيّة تُعرَض للرصد وتُسوَّى يدوياً. */
  postable: boolean;
  needsExplicitPriceOverride: boolean;
}

/** الطابور المعلَّق في نطاق المدير — admin يعبُر الفروع، وغيره فرعه وحده. */
export async function listRecoveryQueue(
  actor: Actor,
): Promise<RecoveryQueueRow[]> {
  const elevated = canCrossBranches(actor);
  const rows = await requireDb()
    .select()
    .from(offlineRecoveryItems)
    .where(
      and(
        or(
          eq(offlineRecoveryItems.recoveryStatus, "PENDING"),
          and(
            eq(offlineRecoveryItems.recoveryStatus, "POSTED"),
            isNull(offlineRecoveryItems.invoiceId),
          ),
        ),
        ...(elevated
          ? []
          : [eq(offlineRecoveryItems.branchId, actor.branchId)]),
      ),
    )
    .orderBy(asc(offlineRecoveryItems.capturedAt));

  const now = Date.now();
  return rows.map((r) => {
    let amount = "0";
    let lineCount = 0;
    let quarantineClassification: string | null = null;
    let cryptoProofVerifiedAtQuarantine = false;
    let clientClockUnverifiedByServerWallClock = false;
    let legacyMissingProof = false;
    try {
      const p = JSON.parse(r.payload) as ReplayOfflineSaleInput & {
        refund?: { amount?: string };
        paidAmount?: string;
        depositAmount?: string;
        totalAmount?: string;
        payments?: Array<{ amount?: string }>;
        regularSale?: { lines?: unknown[]; amount?: string };
        printSale?: { lines?: unknown[]; amount?: string };
        quarantineClassification?: string;
        cryptoProofVerifiedAtQuarantine?: boolean;
        clientClockUnverifiedByServerWallClock?: boolean;
        legacyMissingProof?: boolean;
      };
      const receptionPaymentsSum = Array.isArray(p.payments) && p.payments.length > 0
        ? toDbMoney(p.payments.reduce((acc, leg) => acc.plus(money(leg?.amount ?? 0)), money(0)))
        : null;
      const receptionBasketSum =
        p.regularSale?.amount != null || p.printSale?.amount != null
          ? toDbMoney(money(p.regularSale?.amount ?? 0).plus(money(p.printSale?.amount ?? 0)))
          : null;
      amount =
        (r.channel === "RETURN"
          ? p.refund?.amount
          : r.channel === "RECEPTION"
            ? (p.paidAmount ??
                p.payment?.amount ??
                receptionPaymentsSum ??
                p.depositAmount ??
                p.totalAmount ??
                receptionBasketSum)
            : (p.payment?.amount ?? receptionPaymentsSum)) ?? "0";
      lineCount =
        r.channel === "RECEPTION"
          ? (p.regularSale?.lines?.length ?? 0) +
            (p.printSale?.lines?.length ?? 0)
          : (p.lines?.length ?? 0);
      legacyMissingProof = Boolean(p.legacyMissingProof);
      quarantineClassification =
        typeof p.quarantineClassification === "string"
          ? p.quarantineClassification
          : p.legacyMissingProof
            ? "LEGACY_UNSENT_WITHOUT_PROOF"
            : null;
      cryptoProofVerifiedAtQuarantine = Boolean(p.cryptoProofVerifiedAtQuarantine);
      clientClockUnverifiedByServerWallClock = Boolean(p.clientClockUnverifiedByServerWallClock);
    } catch {
      // حمولةٌ تالفة تبقى مرئيّةً بأرقام صفرية — إخفاؤها أسوأ من عرضها ناقصة.
    }
    const needsExplicitPriceOverride =
      r.channel !== "RETURN" &&
      !canAutoApproveRecoveryPriceOverride(
        { rejectCode: r.rejectCode },
        {
          legacyMissingProof,
          quarantineClassification,
          cryptoProofVerifiedAtQuarantine,
        },
      );
    const captured =
      r.capturedAt instanceof Date
        ? r.capturedAt.getTime()
        : new Date(r.capturedAt).getTime();
    return {
      id: Number(r.id),
      branchId: Number(r.branchId),
      submittedByUserId: r.submittedByUserId != null ? Number(r.submittedByUserId) : null,
      quarantineClassification,
      cryptoProofVerifiedAtQuarantine,
      clientClockUnverifiedByServerWallClock,
      needsExplicitPriceOverride,
      offlineReceiptNumber: r.offlineReceiptNumber,
      capturedAt: r.capturedAt,
      amount,
      lineCount,
      deviceId: r.deviceId,
      rejectCode: r.rejectCode,
      rejectReason:
        r.recoveryStatus === "POSTED"
          ? legacyRecoveryMessage()
          : r.rejectReason,
      ageDays: Math.max(0, Math.floor((now - captured) / 86_400_000)),
      channel: r.channel,
      // RETURN قابلٌ للترحيل أيضاً: نقدٌ خرج فعلاً وتجميدُه على «إهمال» وحده يترك عجزاً
      // بلا مخرج — أخطرُ حالةٍ هي مرتجعٌ مُجمَّدٌ على وردية أُقفلت (Codex، P1).
      postable: r.recoveryStatus === "PENDING",
    };
  });
}

/**
 * ترحيل عنصرٍ محتجَز إلى وردية **مفتوحة** بقرار المدير.
 *
 * يُعاد استعمال نواة البيع/المرتجع نفسها داخل معاملة العنصر مع تجاوز حارس عمر الالتقاط —
 * لأنّ العمر هو **سبب** وجود العنصر هنا، وقد راجعه إنسانٌ الآن. أمّا حارس الوردية المفتوحة
 * فيبقى نافذاً: الإقفال حدٌّ محاسبيّ لا يُكتب بأثر رجعيّ، ولذلك يختار المدير ورديةً جارية.
 * الرقم الأوفلاينيّ المطبوع للزبون يُحمَل كما هو ⇒ يبقى الإيصال الورقيّ مربوطاً بالفاتورة.
 */
function legacyRecoveryMessage(): string {
  return appErrorMessage({
    what: "عنصر استرداد قديم بلا فاتورة مرتبطة",
    why: "حالة POSTED وحدها لا تثبت التزام العملية",
    doThis:
      "راجع المفتاح الأصلي وحمولة الطلب والقيود مع مسؤول النظام قبل أي ترحيل أو إهمال",
  });
}

function missingOriginalHashError(): TRPCError {
  return new TRPCError({
    code: "CONFLICT",
    message: appErrorMessage({
      what: "تعذّر إثبات نتيجة الطلب الأصلي",
      why: "المفتاح القديم لا يحمل بصمة حمولة قابلة للتحقق",
      doThis:
        "راجع المفتاح والحمولة والقيود الأصلية مع مسؤول النظام قبل أي ترحيل أو إهمال",
    }),
  });
}

export async function postRecoveryItem(
  id: number,
  targetShiftId: number,
  actor: Actor,
  auditCtx?: AuditContext,
  options?: { approvePriceOverride?: boolean },
): Promise<{
  recoveryItemId: number;
  invoiceId: number;
  offlineReceiptNumber: string;
}> {
  return withTx(async (tx) => {
    const requestedPriceOverride = options?.approvePriceOverride === true;
    let explicitPriceOverrideApproved = false;
    // Post and discard serialize on the same recovery row until commit/rollback.
    const [item] = await tx
      .select()
      .from(offlineRecoveryItems)
      .where(eq(offlineRecoveryItems.id, id))
      .for("update")
      .limit(1);
    if (!item)
      throw new TRPCError({
        code: "NOT_FOUND",
        message: "العنصر غير موجود في طابور الاسترداد",
      });
    if (
      !canCrossBranches(actor) &&
      Number(item.branchId) !== Number(actor.branchId)
    ) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: "العنصر لا يخصّ فرعك",
      });
    }
    const [approverRow] = await tx
      .select({
        isActive: users.isActive,
        isOwner: users.isOwner,
        role: users.role,
        branchId: users.branchId,
      })
      .from(users)
      .where(eq(users.id, actor.userId))
      .limit(1);
    if (approverRow) {
      if (!approverRow.isActive) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "الحساب غير نشط",
        });
      }
      const dbCanCross =
        approverRow.isOwner === true || approverRow.role === "admin";
      if (
        !dbCanCross &&
        (approverRow.branchId == null ||
          Number(approverRow.branchId) !== Number(item.branchId))
      ) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "العنصر لا يخصّ فرعك",
        });
      }
    }
    if (requestedPriceOverride) {
      const isAuthorizedOverrideActor =
        approverRow?.isActive === true &&
        (approverRow.isOwner === true ||
          approverRow.role === "admin" ||
          (approverRow.role === "manager" &&
            approverRow.branchId != null &&
            Number(approverRow.branchId) === Number(item.branchId)));
      if (!isAuthorizedOverrideActor) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: appErrorMessage({
            what: "تعذّر اعتماد تجاوز السعر لترحيل البيع المحتجَز",
            why: "اعتماد البيع تحت التكلفة للعناصر المحتجَزة محصور بمدير الفرع المختص أو مالك نشط",
            doThis: "اطلب من مدير الفرع المختص أو المالك ترحيل العنصر مع تفعيل خيار اعتماد تجاوز السعر",
          }),
        });
      }
      explicitPriceOverrideApproved = true;
    }
    const response = (invoiceId: number) => ({
      recoveryItemId: id,
      invoiceId,
      offlineReceiptNumber: item.offlineReceiptNumber,
    });
    const complete = async (
      invoiceId: number,
      effectiveShiftId: number | null,
      priceOverride = false,
    ) => {
      if (auditCtx) {
        await logAuditTx(tx, auditCtx, {
          action: "offline.recovery.post",
          entityType: "invoice",
          entityId: invoiceId,
          oldValue: {
            recoveryItemId: id,
            offlineReceiptNumber: item.offlineReceiptNumber,
            rejectCode: item.rejectCode,
          },
          newValue: {
            invoiceId,
            targetShiftId: effectiveShiftId,
            branchId: Number(item.branchId),
            ...(explicitPriceOverrideApproved
              ? {
                  explicitPriceOverrideApproved: true,
                  priceOverrideApprovedBy: actor.userId,
                }
              : {}),
          },
        });
        if (priceOverride || explicitPriceOverrideApproved)
          await logAuditTx(tx, auditCtx, {
            action: "sale.priceOverride",
            entityType: "invoice",
            entityId: invoiceId,
            newValue: {
              approvedByUserId: actor.userId,
              byRole: actor.role ?? null,
              offlineRecovery: true,
              explicitManagerApproval: explicitPriceOverrideApproved,
            },
          });
      }
      await tx
        .update(offlineRecoveryItems)
        .set({
          recoveryStatus: "POSTED",
          invoiceId,
          reviewedBy: actor.userId,
          reviewedAt: new Date(),
        })
        .where(eq(offlineRecoveryItems.id, id));
      return response(invoiceId);
    };
    // Replay the committed saved result before validating a fresh target drawer.
    if (item.recoveryStatus === "POSTED") {
      if (item.invoiceId == null)
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: legacyRecoveryMessage(),
        });
      return response(Number(item.invoiceId));
    }
    if (item.recoveryStatus !== "PENDING")
      throw new TRPCError({
        code: "CONFLICT",
        message: "العنصر رُحِّل أو أُهمل سابقاً",
      });
    const payload = JSON.parse(item.payload) as ReplayOfflineSaleInput &
      ReplayOfflineReturnInput;
    if (
      payload.clientRequestId !== item.clientRequestId ||
      payload.offlineReceiptNumber !== item.offlineReceiptNumber
    ) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "تعذّر ترحيل عنصر الاسترداد",
          why: "هوية الحمولة لا تطابق العنصر المحفوظ",
          doThis: "راجع الطلب الأصلي مع مسؤول النظام",
        }),
      });
    }
    // A rejected retry may describe an original offline commit whose response
    // was lost. Replay its EXACT saved input/hash and original cash scope first.
    // Evidence lookup never authorizes changed payloads: domain hash checks run.
    if (item.channel === "RETAIL") {
      const [existing] = await tx
        .select({ id: invoices.id, createdBy: invoices.createdBy })
        .from(invoices)
        .where(
          and(
            eq(invoices.sourceType, "POS"),
            eq(invoices.sourceId, item.clientRequestId),
          ),
        )
        .limit(1);
      if (existing) {
        const attributedSellerId =
          existing.createdBy != null
            ? Number(existing.createdBy)
            : (item.submittedByUserId ?? actor.userId);
        let originalInput = offlineSaleInput(
          { ...payload, branchId: Number(item.branchId) },
          {
            skipCaptureWindow: true,
            attributeToUserId: null,
          },
        );
        // The capture router historically omitted server-derived approval/attribution bits.
        // Match against the stored `sale.create` hash while keeping commercial payload identical.
        const [savedKey] = await tx
          .select({ payloadHash: idempotencyKeys.payloadHash })
          .from(idempotencyKeys)
          .where(
            and(
              eq(idempotencyKeys.operation, "sale.create"),
              eq(idempotencyKeys.clientRequestId, item.clientRequestId),
            ),
          )
          .limit(1);
        if (!savedKey?.payloadHash) throw missingOriginalHashError();
        const candidateInputs: CreateSaleInput[] = [
          originalInput,
          { ...originalInput, attributeToUserId: attributedSellerId },
        ];
        if (payload.priceOverrideApproved == null) {
          candidateInputs.push(
            { ...originalInput, priceOverrideApproved: true },
            {
              ...originalInput,
              attributeToUserId: attributedSellerId,
              priceOverrideApproved: true,
            },
          );
        }
        const matchedInput = candidateInputs.find((candidate) =>
          payloadHashMatches(idempotencyHash(candidate), savedKey.payloadHash),
        );
        if (matchedInput) {
          originalInput = matchedInput;
        }
        const recoveryReplayActor =
          existing.createdBy != null
            ? { ...actor, userId: Number(existing.createdBy) }
            : actor;
        const result = await createSaleInTx(tx, originalInput, recoveryReplayActor);
        enqueuePostCommit(tx, () =>
          notifySaleCustomerAfterCommit(originalInput, result),
        );
        return complete(result.invoiceId, result.shiftId ?? null);
      }
    } else if (item.channel === "PRINT") {
      const [existingPrintKey] = await tx
        .select({
          refId: idempotencyKeys.refId,
          payloadHash: idempotencyKeys.payloadHash,
        })
        .from(idempotencyKeys)
        .where(
          and(
            eq(idempotencyKeys.operation, "printSale.create"),
            eq(idempotencyKeys.clientRequestId, item.clientRequestId),
          ),
        )
        .limit(1);
      if (existingPrintKey && Number(existingPrintKey.refId) > 0) {
        if (!existingPrintKey.payloadHash || !/^[a-f0-9]{64}$/i.test(existingPrintKey.payloadHash)) {
          throw missingOriginalHashError();
        }
        const [existingInv] = await tx
          .select({ id: invoices.id, branchId: invoices.branchId })
          .from(invoices)
          .where(eq(invoices.id, Number(existingPrintKey.refId)))
          .limit(1);
        if (!existingInv || Number(existingInv.branchId) !== Number(item.branchId)) {
          throw new TRPCError({
            code: "CONFLICT",
            message: appErrorMessage({
              what: "تعذّر استرداد فاتورة الطباعة الأصلية",
              why: "الفاتورة المرتبطة بمفتاح الطلب غير موجودة أو تنتمي لفرع مختلف عن عنصر الاسترداد",
              doThis: "راجع سجل الفواتير مع مسؤول النظام قبل إعادة المحاولة",
            }),
          });
        }
        return complete(Number(existingPrintKey.refId), payload.shiftId ?? null);
      }
    } else if (item.channel === "RECEPTION") {
      const [existingRecKey] = await tx
        .select({
          refId: idempotencyKeys.refId,
          payloadHash: idempotencyKeys.payloadHash,
        })
        .from(idempotencyKeys)
        .where(
          and(
            eq(idempotencyKeys.operation, "reception.checkout"),
            eq(idempotencyKeys.clientRequestId, item.clientRequestId),
          ),
        )
        .limit(1);
      if (existingRecKey && Number(existingRecKey.refId) > 0) {
        if (!existingRecKey.payloadHash || !/^[a-f0-9]{64}$/i.test(existingRecKey.payloadHash)) {
          throw missingOriginalHashError();
        }
        const [existingInv] = await tx
          .select({ id: invoices.id, branchId: invoices.branchId })
          .from(invoices)
          .where(eq(invoices.id, Number(existingRecKey.refId)))
          .limit(1);
        if (!existingInv || Number(existingInv.branchId) !== Number(item.branchId)) {
          throw new TRPCError({
            code: "CONFLICT",
            message: appErrorMessage({
              what: "تعذّر استرداد فاتورة الاستقبال الأصلية",
              why: "الفاتورة المرتبطة بمفتاح الطلب غير موجودة أو تنتمي لفرع مختلف عن عنصر الاسترداد",
              doThis: "راجع سجل فواتير الاستقبال مع مسؤول النظام قبل إعادة المحاولة",
            }),
          });
        }
        return complete(Number(existingRecKey.refId), payload.shiftId ?? null);
      }
    } else if (item.channel === "RETURN") {
      const [existing] = await tx
        .select({
          refId: idempotencyKeys.refId,
          payloadHash: idempotencyKeys.payloadHash,
        })
        .from(idempotencyKeys)
        .where(
          and(
            eq(idempotencyKeys.operation, "sale.return"),
            eq(idempotencyKeys.clientRequestId, item.clientRequestId),
          ),
        )
        .limit(1);
      if (existing) {
        if (!existing.payloadHash) throw missingOriginalHashError();
        const [source] = await tx
          .select({ branchId: invoices.branchId })
          .from(invoices)
          .where(eq(invoices.id, payload.invoiceId))
          .limit(1);
        if (!source || Number(source.branchId) !== Number(item.branchId))
          throw new TRPCError({
            code: "CONFLICT",
            message: appErrorMessage({
              what: "تعذّر استرداد نتيجة المرتجع",
              why: "فرع المصدر لا يطابق عنصر الاسترداد",
              doThis: "راجع المستند الأصلي قبل إعادة المحاولة",
            }),
          });
        await replayOfflineReturnInTx(tx, payload, actor, {
          skipCaptureWindow: true,
        });
        return complete(payload.invoiceId, payload.refund.shiftId ?? null);
      }
    }
    const [shift] = await tx
      .select()
      .from(shifts)
      .where(eq(shifts.id, targetShiftId))
      .limit(1);
    if (!shift || Number(shift.branchId) !== Number(item.branchId))
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "الوردية الهدف لا تخصّ فرع العنصر",
      });
    if (shift.status !== "OPEN")
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "اختر ورديةً مفتوحة — لا يُكتب في وردية مقفلة",
      });
    if (item.channel === "RETAIL" && shift.shiftType !== "RETAIL")
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "وردية التجزئة وحدها تقبل ترحيل بيعٍ أوفلاينيّ",
      });
    if (item.channel === "PRINT" && shift.shiftType !== "PRINT_SERVICES")
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعذر ترحيل فاتورة المطبعة الاوفلاينية",
          why: "نوع الوردية الهدف ليس وردية خدمات طباعة (PRINT_SERVICES)",
          doThis: "اختر وردية طباعة مفتوحة في نفس الفرع ثم اعد الترحيل",
        }),
      });
    if (item.channel === "RECEPTION" && shift.shiftType !== "RECEPTION")
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعذر ترحيل سلة الاستقبال الاوفلاينية",
          why: "نوع الوردية الهدف ليس وردية استقبال (RECEPTION)",
          doThis: "اختر وردية استقبال مفتوحة في نفس الفرع ثم اعد الترحيل",
        }),
      });
    let invoiceId: number;
    let priceOverride = false;
    if (item.channel === "RETURN") {
      const [source] = await tx
        .select({ branchId: invoices.branchId })
        .from(invoices)
        .where(eq(invoices.id, payload.invoiceId))
        .limit(1);
      if (!source || Number(source.branchId) !== Number(item.branchId))
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: appErrorMessage({
            what: "تعذّر ترحيل المرتجع",
            why: "فاتورة المصدر لا تخص فرع العنصر",
            doThis: "راجع الفاتورة الأصلية وفرعها",
          }),
        });
      await replayOfflineReturnInTx(
        tx,
        { ...payload, refund: { ...payload.refund, shiftId: targetShiftId } },
        actor,
        { skipCaptureWindow: true },
      );
      invoiceId = payload.invoiceId;
    } else if (item.channel === "PRINT") {
      const printPayload = payload as unknown as ReplayOfflinePrintSaleInput & {
        legacyMissingProof?: boolean;
        quarantineClassification?: string | null;
        cryptoProofVerifiedAtQuarantine?: boolean;
      };
      const allowPriceOverride =
        explicitPriceOverrideApproved ||
        canAutoApproveRecoveryPriceOverride(item, printPayload);
      const printRes = await createPrintSaleInTx(
        tx,
        {
          branchId: Number(item.branchId),
          shiftId: targetShiftId,
          customerId: printPayload.customerId ?? null,
          contactName: printPayload.contactName ?? null,
          contactPhone: printPayload.contactPhone ?? null,
          priceTier: printPayload.priceTier ?? null,
          lines: printPayload.lines,
          invoiceDiscount: printPayload.invoiceDiscount ?? null,
          payment: printPayload.payment,
          clientRequestId: printPayload.clientRequestId,
          notes: printPayload.notes ?? null,
          cashRoundIQD: printPayload.cashRoundIQD ?? false,
          offlineCapture: {
            capturedAt: new Date(printPayload.capturedAt),
            offlineReceiptNumber: printPayload.offlineReceiptNumber,
            deviceId: printPayload.deviceId ?? null,
          },
          priceOverrideApproved: allowPriceOverride,
          priceApprovedBy: allowPriceOverride ? actor.userId : null,
          offlineRecoveryAuthorized:
            actor.role === "manager" || actor.role === "admin",
        },
        actor,
        OFFLINE_PRINT_REPLAY_CAPABILITY,
      );
      invoiceId = printRes.invoiceId;
    } else if (item.channel === "RECEPTION") {
      const recPayload = payload as unknown as ReplayOfflineReceptionInput & {
        payment?: { amount?: string };
        payments?: Array<{ amount?: string }>;
        cashRoundIQD?: boolean;
        cashRoundingOverride?: "SALE" | "PRINT" | null;
        legacyMissingProof?: boolean;
        quarantineClassification?: string | null;
        cryptoProofVerifiedAtQuarantine?: boolean;
      };
      const allowPriceOverride =
        explicitPriceOverrideApproved ||
        canAutoApproveRecoveryPriceOverride(item, recPayload);
      const recPaid =
        recPayload.paidAmount ??
        recPayload.payment?.amount ??
        (Array.isArray(recPayload.payments) && recPayload.payments.length > 0
          ? toDbMoney(recPayload.payments.reduce((acc, leg) => acc.plus(money(leg?.amount ?? 0)), money(0)))
          : "0");
      const recCashRoundIQD = Boolean(
        recPayload.cashRoundIQD ??
          (recPayload.regularSale as { cashRoundIQD?: boolean } | null)
            ?.cashRoundIQD ??
          (recPayload.printSale as { cashRoundIQD?: boolean } | null)
            ?.cashRoundIQD,
      );
      const recRes = await checkoutReceptionInTx(
        tx,
        {
          branchId: Number(item.branchId),
          shiftId: targetShiftId,
          customerId: recPayload.customerId ?? null,
          contactName: recPayload.contactName ?? null,
          contactPhone: recPayload.contactPhone ?? null,
          paymentMethod: "CASH",
          paidAmount: recPaid,
          cashRoundIQD: recCashRoundIQD,
          cashRoundingOverride: recPayload.cashRoundingOverride ?? null,
          clientRequestId: recPayload.clientRequestId,
          priceTier: recPayload.priceTier ?? null,
          couponCode: null,
          regularSale: recPayload.regularSale ?? null,
          printSale: recPayload.printSale ?? null,
          workOrders: [],
          priceOverrideApproved: allowPriceOverride,
          priceApprovedBy: allowPriceOverride ? actor.userId : null,
          offlineRecoveryAuthorized:
            actor.role === "manager" || actor.role === "admin",
          offlineCapture: {
            capturedAt: new Date(recPayload.capturedAt),
            offlineReceiptNumber: recPayload.offlineReceiptNumber,
            deviceId: recPayload.deviceId ?? null,
          },
        },
        actor,
      );
      const primary = recRes.regularSale ?? recRes.printSale;
      invoiceId = primary?.invoiceId ?? 0;
    } else {
      const allowPriceOverride =
        explicitPriceOverrideApproved ||
        canAutoApproveRecoveryPriceOverride(
          item,
          payload as {
            legacyMissingProof?: boolean;
            quarantineClassification?: string | null;
            cryptoProofVerifiedAtQuarantine?: boolean;
          },
        );
      const saleInput = {
        ...offlineSaleInput(
          {
            ...payload,
            branchId: Number(item.branchId),
            shiftId: targetShiftId,
            priceOverrideApproved: allowPriceOverride,
            priceApprovedBy: allowPriceOverride ? actor.userId : null,
          },
          {
            skipCaptureWindow: true,
            attributeToUserId: item.submittedByUserId ?? actor.userId,
          },
        ),
        offlineRecoveryAuthorized:
          actor.role === "manager" || actor.role === "admin",
      };
      const result = await createSaleInTx(tx, saleInput, actor);
      invoiceId = result.invoiceId;
      priceOverride = !!result.priceOverride;
      // Existing invoice attribution is never rewritten during idempotent replay.
      enqueuePostCommit(tx, () =>
        notifySaleCustomerAfterCommit(saleInput, result),
      );
    }
    return complete(invoiceId, targetShiftId, priceOverride);
  });
}

/**
 * APP-10: لا يُمنح اعتماد تجاوز السعر تلقائياً عند ترحيل عنصر محتجَز إذا كان سبب الحجر
 * غياب أو فشل الإثبات التشفيري للالتقاط الأوفلايني.
 */
export function canAutoApproveRecoveryPriceOverride(
  item: { rejectCode?: string | null },
  payload: {
    legacyMissingProof?: boolean;
    quarantineClassification?: string | null;
    cryptoProofVerifiedAtQuarantine?: boolean;
  },
): boolean {
  if (payload.cryptoProofVerifiedAtQuarantine === true) return true;
  if (payload.legacyMissingProof === true) return false;
  if (item.rejectCode === "FORBIDDEN") return false;
  if (
    typeof payload.quarantineClassification === "string" &&
    payload.quarantineClassification.length > 0
  ) {
    return false;
  }
  return true;
}

/** إهمال عنصرٍ محتجَز (إيصال فحصٍ/تجربة) — **بسببٍ إلزاميّ وأثرٍ تدقيقيّ**: إسقاط بيعٍ مدفوع قرارٌ يُنسَب. */
export async function discardRecoveryItem(
  id: number,
  reason: string,
  actor: Actor,
  auditCtx?: AuditContext,
): Promise<{ recoveryItemId: number }> {
  const trimmed = reason.trim();
  if (trimmed.length < 5) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "سبب الإهمال إلزاميّ (٥ أحرف على الأقل)",
    });
  }
  // Exclusive before any snapshot/domain lock: a standalone replay either
  // commits first (the original-result probe sees it), or sees DISCARDED after
  // this decision commits. Recovery-row locking alone cannot protect replay.
  return withGovernanceTx(async (tx) => {
    const item = (
      await tx
        .select()
        .from(offlineRecoveryItems)
        .where(eq(offlineRecoveryItems.id, id))
        .for("update")
        .limit(1)
    )[0];
    if (!item)
      throw new TRPCError({ code: "NOT_FOUND", message: "العنصر غير موجود" });
    if (item.recoveryStatus !== "PENDING") {
      throw new TRPCError({
        code: "CONFLICT",
        message: "العنصر رُحِّل أو أُهمل سابقاً",
      });
    }
    if (
      !canCrossBranches(actor) &&
      Number(item.branchId) !== Number(actor.branchId)
    ) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: "العنصر لا يخصّ فرعك",
      });
    }
    const opForChannel =
      item.channel === "RETURN"
        ? "sale.return"
        : item.channel === "PRINT"
          ? "printSale.create"
          : item.channel === "RECEPTION"
            ? "reception.checkout"
            : "sale.create";
    const [existingIdemp] = await tx
      .select({ id: idempotencyKeys.id, refId: idempotencyKeys.refId })
      .from(idempotencyKeys)
      .where(
        and(
          eq(idempotencyKeys.operation, opForChannel),
          eq(idempotencyKeys.clientRequestId, item.clientRequestId),
        ),
      )
      .for("update")
      .limit(1);
    const existingInvoices =
      item.channel === "RETURN"
        ? []
        : await tx
            .select({ id: invoices.id })
            .from(invoices)
            .where(
              or(
                inArray(invoices.sourceId, [
                  item.clientRequestId,
                  `${item.clientRequestId}-sale`,
                  `${item.clientRequestId}-print`,
                ]),
                and(
                  eq(invoices.branchId, Number(item.branchId)),
                  eq(invoices.offlineReceiptNumber, item.offlineReceiptNumber),
                ),
              ),
            )
            .limit(1);
    if ((existingIdemp && Number(existingIdemp.refId) >= 0) || existingInvoices.length)
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "تعذّر إهمال عنصر الاسترداد",
          why: "يوجد أثر أصلي مسجّل بهذا المفتاح ولم يُربط بالعنصر بعد",
          doThis:
            "استرد النتيجة الأصلية أو راجع دليلها مع مسؤول النظام قبل الإهمال",
        }),
      });
    await tx
      .update(offlineRecoveryItems)
      .set({
        recoveryStatus: "DISCARDED",
        discardReason: trimmed,
        reviewedBy: actor.userId,
        reviewedAt: new Date(),
      })
      .where(eq(offlineRecoveryItems.id, id));

    if (auditCtx) {
      await logAuditTx(tx, auditCtx, {
        action: "offline.recovery.discard",
        entityType: "offlineRecoveryItem",
        entityId: id,
        oldValue: {
          offlineReceiptNumber: item.offlineReceiptNumber,
          amountPayload: item.payload.slice(0, 200),
        },
        newValue: { reason: trimmed, byUserId: actor.userId },
      });
    }
    return { recoveryItemId: id };
  });
}

/** يُستعمل في الاختبارات/الأدوات فقط. */
export { users as _usersTableRef };
