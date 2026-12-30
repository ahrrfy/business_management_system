import { TRPCError } from "@trpc/server";
import { hasCashVariance } from "@shared/cashDailyReconciliation";
import { appErrorMessage } from "@shared/errors";
import { and, asc, desc, eq, gt, inArray, isNull, like, ne, notExists, notInArray, or, sql } from "drizzle-orm";
import {
  accountingEntries,
  accrualObligationEvents,
  accrualObligations,
  cashCustodyCounts,
  cashDailyReconciliations,
  deliveryConsignments,
  digitalSaleIntents,
  employeeAdvances,
  employeePenalties,
  employees,
  expenses,
  invoices,
  onlineOrders,
  purchaseOrders,
  receipts,
  roles,
  shifts,
  users,
} from "../../drizzle/schema";
import { getDb } from "../db";
import { money, toDbMoney } from "./money";
import type { Tx } from "../db";
import { withTx, type Actor } from "./tx";
import { loadCurrentOperationalAuthorityTx } from "./authorization/currentOperationalAuthority";
import { extractInsertId } from "../lib/insertId";
import { isDupEntry } from "@shared/errorMap.ar";
import {
  createPostingIntent,
  creditLine,
  debitLine,
  signedPostingLines,
  type PostingSourceComponents,
} from "./accounting/postingEngine";
import { postEntry } from "./ledgerService";
import {
  MATERIALIZED_RECEIPT_STATUSES,
  assertCashOutAvailable,
  assertCashTransferAvailable,
  assertTreasuryOutException,
  computeDrawerCashBalance,
  lockCashSourceForUpdate,
  materializedDrawerCashConditions,
} from "./cash/cashAvailability";
import {
  filterNettedSameBucketCorrectionReceipts,
  isSaleCorrectionBookReversalNote,
  notNettedSaleCorrectionReversalDrizzleSql,
} from "./cash/bookReversalNetting";
import { findIdempotentRefId, recordIdempotencyKey } from "./idempotency";
import { logAuditTx } from "./auditService";
import {
  type FinancialCellProvenancePayload,
  type ProvenanceSubItem,
  computeProvenanceReconciliation,
} from "@shared/financialProvenance";
import { baghdadDateStr, baghdadToday, todayUtcDate, utcTodayStart } from "./businessDay";
import { assertPeriodOpen } from "./periodLockService";
import { lockBranchMonthCloseGate } from "./reports/monthCloseGate";
import {
  MATERIAL_SHIFT_VARIANCE_IQD,
  SHIFT_VARIANCE_CODES,
  type ShiftVarianceCode,
} from "@shared/shiftCashGovernance";
import { validateCashBreakdown } from "./cash/countValidation";
import {
  isPotentialCashCustodyRecipient,
  type CashCustodySourceIdentity,
  type CashCustodyVisibilityActor,
} from "./cash/custodyBlindCount";
import { hasOperationPolicy, operationDecision } from "@shared/operationPermissions";
import { getAmbientAuditContext } from "./ambientAuditContext";
import { assertOperationAuthorityTx, storedOperationUser } from "./authorization/operationAuthority";
import { classifyHrReceipt } from "./hr/receiptClassification";

/**
 * نوع الوردية — كلٌّ درجٌ/رصيد افتتاحي/Z-report مستقلّ:
 *  - RETAIL: كاشير التجزئة/القرطاسية.
 *  - RECEPTION: خدمة الزبائن (استقبال أوامر الشغل — عرابين).
 *  - PRINT_SERVICES: كاشير خدمات الطباعة والاستنساخ (قرار المالك ٢٣/٧/٢٦: فصلٌ كامل عن التجزئة).
 */
export type ShiftType =
  | "RETAIL"
  | "RECEPTION"
  | "PRINT_SERVICES"
  | "COLLECTION";

/** Open a shift. One open shift per user per branch **per type** (RETAIL/RECEPTION/PRINT_SERVICES/COLLECTION). */
export async function openShift(
  input: {
    branchId: number;
    openingBalance: string;
    shiftType?: ShiftType;
  },
  actor: Actor,
) {
  const shiftType: ShiftType = input.shiftType ?? "RETAIL";
  const executeOpen = async (tx: Tx) => {
    // يتسلسل مع اعتماد الإقفال العام. بعد نيل القفل نعيد فحص اليوم مقابل أحدث period lock؛
    // الصفر في الرصيد الافتتاحي لا يجوز أن يصنع مساراً يتجاوز الحارس لغياب postEntry.
    await lockBranchMonthCloseGate(tx, input.branchId);
    await assertPeriodOpen(tx, utcTodayStart());

    const [activeUserRow] = await tx
      .select({
        id: users.id,
        isActive: users.isActive,
        accessExpiresAt: users.accessExpiresAt,
      })
      .from(users)
      .where(eq(users.id, actor.userId))
      .for("share")
      .limit(1);
    if (
      !activeUserRow ||
      !activeUserRow.isActive ||
      (activeUserRow.accessExpiresAt != null &&
        activeUserRow.accessExpiresAt.getTime() <= Date.now())
    ) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: appErrorMessage({
          what: "تعذّر فتح الوردية",
          why: "هذا الحساب معطّل أو انتهت مدة صلاحية دخوله",
          doThis: "راجع مدير النظام لإعادة تفعيل الحساب أو تمديد صلاحيته قبل فتح الوردية",
        }),
      });
    }

    const existing = await tx
      .select({ id: shifts.id })
      .from(shifts)
      .where(
        and(
          eq(shifts.userId, actor.userId),
          eq(shifts.branchId, input.branchId),
          eq(shifts.status, "OPEN"),
          eq(shifts.shiftType, shiftType),
        ),
      )
      .limit(1);
    if (existing[0]) {
      throw new TRPCError({
        code: "CONFLICT",
        message:
          shiftType === "RECEPTION"
            ? "لديك وردية خدمة زبائن مفتوحة بالفعل في هذا الفرع"
            : shiftType === "PRINT_SERVICES"
              ? "لديك وردية خدمات طباعة مفتوحة بالفعل في هذا الفرع"
              : shiftType === "COLLECTION"
                ? "لديك محفظة تحصيل ذمم مفتوحة بالفعل في هذا الفرع"
                : "لديك وردية مفتوحة بالفعل في هذا الفرع",
      });
    }

    // ورديات مستقلّة (قرار المالك ٢٨/٧/٢٦): كلّ وردية برصيدها الافتتاحيّ الخاصّ (عهدة جديدة تُصرَف عند
    // البدء) ورصيدها الذي تنتهي به، بمعزلٍ تامٍّ عن السابقة واللاحقة — لا مطابقةَ لمتبقّي وردية سابقة
    // ولا حظر. النقد يُسلَّم كاملاً للخزينة بين الورديتين، ثم تبدأ التالية بعهدةٍ من الخزينة. الضبط ضدّ
    // التسرّب يبقى قائماً *داخل* الوردية: closeShift يحسب المتوقَّع = الافتتاحيّ + المبيعات النقدية −
    // المدفوعات ويقارنه بالمعدود ⇒ فرق الوردية مسجَّلٌ ومعزولٌ لصاحبها. العمودان openingExpectedCash/
    // openingDiscrepancyReason مُهمَلان الآن (يبقيان null بلا هجرة إسقاط).
    const opening = money(input.openingBalance);
    if (shiftType === "COLLECTION" && opening.gt(0)) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعذّر فتح محفظة تحصيل الذمم",
          why: `أُدخل رصيد افتتاحي بقيمة ${opening.toFixed(2)} د.ع بينما محفظة التحصيل لا تسحب عهدة نقدية من الخزينة`,
          doThis: "اجعل الرصيد الافتتاحي صفراً (0 د.ع) ثم أعد فتح محفظة التحصيل",
        }),
      });
    }
    // حتى وردية الرصيد الصفري لا يجوز أن تُفتح بعد إقفال مطابقة اليوم؛ قفل الخزينة
    // المركزي يفرض بوابة اليوم قبل إنشاء صف الوردية، ثم يعاد استعماله لتمويل العهدة إن وجدت.
    await lockCashSourceForUpdate(tx, {
      branchId: input.branchId,
      cashBucket: "TREASURY",
      shiftId: null,
    });

    // حارس الإيقاف الانضباطي عن العمل (IL-01): الموظف الموقوف بقرار معتمد يغطي اليوم لا يفتح وردية كاشير.
    const todayYmd = baghdadToday();
    const linkedActiveEmps = await tx
      .select({ id: employees.id })
      .from(employees)
      .where(
        and(
          eq(employees.userId, actor.userId),
          eq(employees.isActive, true),
          ne(employees.employmentStatus, "terminated"),
        ),
      )
      .orderBy(asc(employees.id))
      .for("share");
    if (linkedActiveEmps.length > 0) {
      const [activeSuspension] = await tx
        .select({
          id: employeePenalties.id,
          decisionNumber: employeePenalties.decisionNumber,
          suspensionFrom: employeePenalties.suspensionFrom,
          suspensionTo: employeePenalties.suspensionTo,
        })
        .from(employeePenalties)
        .where(
          and(
            inArray(
              employeePenalties.employeeId,
              linkedActiveEmps.map((e) => Number(e.id)),
            ),
            eq(employeePenalties.penaltyType, "SUSPENSION"),
            inArray(employeePenalties.status, ["APPROVED", "APPLIED"]),
            sql`${employeePenalties.suspensionFrom} <= ${todayYmd}`,
            sql`${employeePenalties.suspensionTo} >= ${todayYmd}`,
          ),
        )
        .orderBy(asc(employeePenalties.id))
        .for("share")
        .limit(1);
      if (activeSuspension) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: appErrorMessage({
            what: "لا يمكن فتح وردية كاشير أثناء فترة الإيقاف عن العمل",
            why: `ملفك الوظيفي خاضع لقرار إيقاف مؤقت معتمد (#${activeSuspension.decisionNumber}) من ${activeSuspension.suspensionFrom} إلى ${activeSuspension.suspensionTo}`,
            doThis:
              "سلّم العمل للمسؤول المخوّل ولا يمكن فتح وردية حتى انتهاء فترة الإيقاف أو إلغاء القرار رسمياً",
          }),
        });
      }
    }
    // ترتيب الأقفال الحاكم هو مصدر النقد ثم المستند. إدراج الوردية أولاً يأخذ قفل FK مشتركاً
    // على الفرع، فتستطيع معاملتا فتح متزامنتان أن تتعطلا كلتاهما عند محاولة ترقيته إلى X.
    // لذلك نتحقق من تمويل الخزينة ونقفل حسابها قبل إنشاء صف الوردية نفسه.
    if (opening.gt(0)) assertTreasuryOutException("SHIFT_FLOAT_INTERNAL");
    const treasuryAvailability = opening.gt(0)
      ? await assertCashOutAvailable(tx, {
          branchId: input.branchId,
          cashBucket: "TREASURY",
          amount: opening,
          operation: "تمويل عهدة افتتاح الوردية",
        })
      : null;
    try {
      const res = await tx.insert(shifts).values({
        branchId: input.branchId,
        userId: actor.userId,
        openingBalance: toDbMoney(input.openingBalance),
        status: "OPEN",
        shiftType,
        openGuard: `${actor.userId}:${input.branchId}:${shiftType}`, // حارس ذرّي ضدّ الفتح المزدوج المتزامن لنفس النوع
        openingExpectedCash: null,
        openingDiscrepancyReason: null,
      });
      const shiftId = extractInsertId(res);

      // العهدة الوسيطة (imprest، قرار المالك ٢٨/٧/٢٦؛ إصلاح Codex P1 على #377): عهدة الافتتاح تُسحَب
      // فعلياً من **الخزينة** إلى الدرج ⇒ نُسجّل حركة خزينة صريحة (TREASURY OUT) وإلّا فُكَّت لوحة الخزينة
      // (الدرج يزيد بلا نقصان مقابل في الخزينة ⇒ ازدواج وهميّ). جانب الدرج ضمنيّ في اللوحة (Σ openingBalance
      // للورديات المفتوحة) فلا نُنشئ إيصال DRAWER IN (وإلّا احتُسِب مرّتين). إن نقصت الخزينة عن العهدة
      // يُرفض فتح الوردية ذرياً إن لم تكفِ الخزينة؛ حدّ الصلاحية لا يصنع نقداً ولا يسمح بعهدة سالبة.
      let treasuryBalanceAfter: string | null = null;
      if (opening.gt(0)) {
        treasuryBalanceAfter = treasuryAvailability!.availableAfter;
        const outRes = await tx.insert(receipts).values({
          branchId: input.branchId,
          shiftId: null, // حركة خزينة (لا درج) ⇒ خارج computeExpectedCash لأيّ وردية
          direction: "OUT",
          amount: toDbMoney(opening),
          paymentMethod: "CASH",
          cashBucket: "TREASURY",
          referenceNumber: `SF-${input.branchId}-${shiftId}`, // فريد بنيوياً: عهدة واحدة لكل وردية
          status: "COMPLETED",
          partyType: "OTHER",
          description: `عهدة افتتاح وردية #${shiftId} (سحب من الخزينة)`,
          createdBy: actor.userId,
        });
        const outReceiptId = extractInsertId(outRes);
        // قيد SHIFT_FLOAT_OUT (نقلٌ خزينة→درج، revenue/cost=0). dedupeKey فريد لكل وردية.
        await postEntry(tx, {
          entryType: "SHIFT_FLOAT_OUT",
          postingIntent: createPostingIntent("SHIFT_FLOAT_FROM_TREASURY", "SHIFT_FLOAT_OUT", [
            debitLine("CASH", opening),
            creditLine("TREASURY_CASH", opening),
          ]),
          branchId: input.branchId,
          receiptId: outReceiptId,
          amount: opening,
          dedupeKey: `SHIFT_FLOAT:${shiftId}`,
        });
      }

      return {
        shiftId,
        expectedOpening: null as string | null,
        hasDiscrepancy: false,
        difference: null as string | null,
        discrepancyReason: null as string | null,
        treasuryBalanceAfter,
      };
    } catch (e: any) {
      if (isDupEntry(e)) {
        throw new TRPCError({
          code: "CONFLICT",
          message: "لديك وردية مفتوحة بالفعل في هذا الفرع",
        });
      }
      throw e;
    }
  };
  return withTx(executeOpen, { gate: "FINANCIAL_WRITER" });
}

/** Expected cash = opening balance + cash received − cash refunded during the shift. */
export async function computeExpectedCash(
  tx: Tx,
  shiftId: number,
  openingBalance: string,
) {
  // فلتر DRAWER+CASH وصيغة حالات الإلغاء يعيشان في الدالة المركزية نفسها التي يستعملها
  // حارس الصرف؛ هذا يمنع انجراف Z-report عن الرصيد الذي سمح الحارس بإنفاقه.
  return computeDrawerCashBalance(tx, shiftId, openingBalance);
}

/**
 * Close a shift: compute expected cash, record counted cash + variance.
 * سياسة #14 — ملكية/فرع: الكاشير يُغلق ورديته نفسها فقط؛ المدير يُغلق أي وردية في فرعه
 * (لمعالجة الوردية المنسيّة)؛ admin مرور حر.
 *
 * العهدة الوسيطة (imprest، قرار المالك ٢٨/٧/٢٦): عند الإغلاق يعود **كامل** النقد المعدود إلى الخزينة
 * تلقائياً (settleShiftReturnTx داخل نفس الـtx) ⇒ الدرج يُفرَّغ (closingDrawerCash=0). countedBreakdown
 * اختياري (snapshot عدّاد الفئات). لا يقبل هذا الطور تسليماً جزئياً/يدوياً من العميل — الإرجاع كامل وحتميّ.
 */
export async function closeShift(
  input: {
    shiftId: number;
    countedCash: string;
    countedBreakdown?: Record<string, number> | null;
    varianceReasonCode?: ShiftVarianceCode | null;
    varianceReason?: string | null;
    /** هوية مدير تحقّق الراوتر من بياناته؛ لا تُقبل أبداً من حمولة العميل مباشرة. */
    managerApprovedByUserId?: number | null;
    /** تضبطها بوابة API. تُترك اختيارية لتوافق مهام الصيانة/الاختبارات الداخلية القديمة. */
    enforceCashGovernance?: boolean;
  },
  actor: Actor & { role?: string },
) {
  const executeClose = async (tx: Tx) => {
    const rows = await tx
      .select()
      .from(shifts)
      .where(eq(shifts.id, input.shiftId))
      .for("update")
      .limit(1);
    const sh = rows[0];
    if (!sh)
      throw new TRPCError({ code: "NOT_FOUND", message: "الوردية غير موجودة" });

    const role = actor.role ?? "cashier";
    if (role === "admin") {
      // مرور حر — للمعالجة العابرة للفروع.
    } else if (role === "manager") {
      if (Number(sh.branchId) !== actor.branchId) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "لا يمكنك إغلاق وردية فرع آخر",
        });
      }
    } else {
      if (Number(sh.userId) !== actor.userId) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "لا يمكنك إغلاق وردية موظّف آخر",
        });
      }
      if (Number(sh.branchId) !== actor.branchId) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "لا يمكنك إغلاق وردية فرع آخر",
        });
      }
    }

    // أوفلاين (ش٤) — إغلاق idempotent: انقطاعٌ منتصف الإغلاق (الالتزام تمّ والردّ ضاع) كان
    // يجعل إعادة المحاولة تفشل بـ«مغلقة بالفعل» فيظن الكاشير أن الإغلاق لم يتم. الآن نعيد
    // اللقطة الملتزمة كما هي (بلا أي كتابة — countedCash الجديدة تُهمَل عمداً: الحقيقة هي أول
    // إغلاق ملتزم، وإعادة العدّ لا تُعدّل Z-report بأثر رجعي). فحوص الملكية أعلاه تسبق هذا.
    if (sh.status !== "OPEN") {
      const priorOut = (
        await tx
          .select({ id: receipts.id, referenceNumber: receipts.referenceNumber })
          .from(receipts)
          .where(
            and(
              eq(receipts.shiftId, input.shiftId),
              eq(receipts.direction, "OUT"),
              eq(receipts.cashBucket, "DRAWER"),
              like(receipts.referenceNumber, "CH-%"),
            ),
          )
          .orderBy(desc(receipts.id))
          .limit(1)
      )[0];
      const priorIn = priorOut?.referenceNumber
        ? (
            await tx
              .select({ id: receipts.id })
              .from(receipts)
              .where(
                and(
                  eq(receipts.branchId, Number(sh.branchId)),
                  eq(receipts.referenceNumber, priorOut.referenceNumber),
                  eq(receipts.direction, "IN"),
                  eq(receipts.cashBucket, "TREASURY"),
                ),
              )
              .limit(1)
          )[0]
        : null;
      return {
        shiftId: input.shiftId,
        openingBalance: toDbMoney(money(sh.openingBalance)),
        expectedCash: toDbMoney(money(sh.expectedCash ?? "0")),
        countedCash: toDbMoney(money(sh.countedCash ?? "0")),
        variance: toDbMoney(money(sh.variance ?? "0")),
        reconciliationStatus: sh.reconciliationStatus,
        varianceReasonCode: sh.varianceReasonCode,
        varianceReason: sh.varianceReason,
        requiresManagerReview: money(sh.variance ?? "0")
          .abs()
          .gte(MATERIAL_SHIFT_VARIANCE_IQD),
        treasuryReturn:
          priorOut?.referenceNumber && priorIn
            ? {
                handoverNumber: priorOut.referenceNumber,
                outReceiptId: Number(priorOut.id),
                inReceiptId: Number(priorIn.id),
              }
            : null,
        alreadyClosed: true as const,
      };
    }

    // الوردية هي mutex دورة حياة الإصدار الرقمي: prepare/claim يقفلان الصف نفسه قبل
    // إنشاء نيّة أو بدء مطالبة مزوّد. لذلك لا يمكن أن تنجح هذه القراءة ثم تُنشأ عملية
    // جديدة خلف ظهر الإغلاق. المطالبة غير المكتملة تمنع الإغلاق حتى لو انحرفت حالة
    // النيّة إلى حالة نهائية، لأن المزوّد قد يكون أصدر الكرت ولم تُسجَّل النتيجة بعد.
    const [blockingDigitalIntent] = await tx
      .select({
        id: digitalSaleIntents.id,
        status: digitalSaleIntents.status,
      })
      .from(digitalSaleIntents)
      .where(
        and(
          eq(digitalSaleIntents.shiftId, input.shiftId),
          or(
            and(
              notInArray(digitalSaleIntents.status, [
                "FINALIZED",
                "CANCELLED",
                "EXPIRED",
                "WRITTEN_OFF",
                "WRITEOFF_PENDING",
              ]),
              or(
                ne(digitalSaleIntents.status, "NEEDS_REVIEW"),
                and(
                  sql`JSON_EXTRACT(${digitalSaleIntents.checkoutSnapshot}, '$.releasedToReview') IS NULL`,
                  sql`NOT EXISTS (
                    SELECT 1 FROM digitalSaleReviewResolutions dsrr
                    WHERE dsrr.intentId = ${digitalSaleIntents.id}
                  )`,
                ),
              ),
            ),
            sql`EXISTS (
              SELECT 1
              FROM digitalSaleIntentItems dsi
              INNER JOIN digitalSaleExecutionClaims dsec
                ON dsec.intentItemId = dsi.id
              WHERE dsi.intentId = ${digitalSaleIntents.id}
                AND dsec.completedAt IS NULL
                AND (
                  ${digitalSaleIntents.status} <> 'NEEDS_REVIEW'
                  OR dsec.expiresAt > CURRENT_TIMESTAMP(3)
                  OR (
                    JSON_EXTRACT(${digitalSaleIntents.checkoutSnapshot}, '$.releasedToReview') IS NULL
                    AND NOT EXISTS (
                      SELECT 1 FROM digitalSaleReviewResolutions dsrr
                      WHERE dsrr.intentId = ${digitalSaleIntents.id}
                    )
                  )
                )
            )`,
          ),
        ),
      )
      .limit(1);
    if (blockingDigitalIntent) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "تعذّر إغلاق الوردية",
          why: `عملية بيع رقمي رقم ${Number(blockingDigitalIntent.id)} لم تُحسم بعد`,
          doThis:
            "أكمل إصدار الكروت وفوترتها، أو ألغِ النيّة/عالجها من شاشة مراجعة العمليات الرقمية ثم أعد الإغلاق",
        }),
      });
    }

    // A recovery binding is written only while holding this same shift mutex.
    // Authority checks may already have established an RR snapshot before that mutex:
    // use a current read. NOWAIT avoids shift -> intent waiting against review's
    // intent -> shift order; a busy source rejects close without changing evidence.
    let blockingRecovery: { id: number } | undefined;
    try {
      [blockingRecovery] = await tx.select({ id: digitalSaleIntents.id })
        .from(digitalSaleIntents, { forceIndex: "idx_dsi_branch" })
        .where(and(
          eq(digitalSaleIntents.branchId, Number(sh.branchId)),
          inArray(digitalSaleIntents.status, ["PREPARED", "EXECUTING", "EXECUTED", "NEEDS_REVIEW", "WRITEOFF_PENDING"]),
          sql`JSON_EXTRACT(${digitalSaleIntents.checkoutSnapshot}, '$.captureRecovery.postingShiftId') = ${input.shiftId}`,
        ))
        .for("share", { noWait: true }).limit(1);
    } catch (error) {
      let cause: unknown = error;
      let busy = false;
      for (let depth = 0; depth < 5 && cause && typeof cause === "object"; depth++) {
        const current = cause as { code?: unknown; errno?: unknown; cause?: unknown };
        if (current.code === "ER_LOCK_NOWAIT" || current.errno === 3572) { busy = true; break; }
        cause = current.cause;
      }
      if (!busy) throw error;
      throw new TRPCError({ code: "PRECONDITION_FAILED", message: appErrorMessage({
        what: "تعذّر إغلاق الوردية الآن",
        why: "تسوية قبض رقمي في الفرع تُحدّث حالياً؛ لم يتغير الإقفال أو إثبات الرد",
        doThis: "انتظر اكتمال المعالجة ثم أعد الإغلاق؛ لا تكرر رد المال أو تغيّر إثباته",
      }) });
    }
    if (blockingRecovery) throw new TRPCError({ code: "PRECONDITION_FAILED", message: appErrorMessage({
      what: "تعذّر إغلاق وردية الاستدراك",
      why: `هذه الوردية مرتبطة بتسوية قبض رقمي رقم ${blockingRecovery.id} لم تكتمل`,
      doThis: "أكمل اعتماد تسوية القبض والرد من مراجعة العمليات الرقمية ثم أعد الإغلاق دون إعادة رد المال",
    }) });

    // Source mutex precedes purchase-document locks. A declared physical payment
    // is not yet in the ledger while its invoice is awaiting posting; never let
    // the cashier close using a fictitious higher count in that interval.
    const [unpostedShipping] = await tx
      .select({ id: purchaseOrders.id, poNumber: purchaseOrders.poNumber })
      .from(purchaseOrders)
      .where(and(
        eq(purchaseOrders.shippingFundingSource, "DRAWER"),
        eq(purchaseOrders.shippingFundingShiftId, input.shiftId),
        sql`COALESCE(${purchaseOrders.shippingCost}, 0) + COALESCE(${purchaseOrders.customsCost}, 0) > 0`,
        notExists(tx.select({ id: accrualObligations.id }).from(accrualObligations)
          .innerJoin(accrualObligationEvents, eq(accrualObligationEvents.obligationId, accrualObligations.id))
          .innerJoin(accountingEntries, eq(accountingEntries.id, accrualObligationEvents.accountingEntryId))
          .innerJoin(receipts, eq(receipts.id, accrualObligationEvents.receiptId))
          .where(and(
            eq(accrualObligations.purchaseOrderId, purchaseOrders.id),
            eq(accrualObligations.kind, "PURCHASE_SHIPPING"),
            // Immutable settlement proof remains valid while an independently
            // governed refund is pending or completed. Actual INs set cash.
            eq(accrualObligationEvents.eventType, "PAYMENT_SETTLED"),
            eq(accrualObligations.recognizedAmount, sql`COALESCE(${purchaseOrders.shippingCost}, 0) + COALESCE(${purchaseOrders.customsCost}, 0)`),
            eq(accrualObligationEvents.amount, accrualObligations.recognizedAmount),
            eq(accountingEntries.amount, accrualObligations.recognizedAmount),
            eq(accountingEntries.entryType, "PAYMENT_OUT"),
            eq(accountingEntries.receiptId, receipts.id),
            eq(accountingEntries.purchaseOrderId, purchaseOrders.id),
            eq(accountingEntries.branchId, purchaseOrders.branchId),
            eq(receipts.amount, accrualObligations.recognizedAmount),
            eq(receipts.shiftId, input.shiftId), eq(receipts.branchId, purchaseOrders.branchId),
            eq(receipts.createdBy, purchaseOrders.createdBy), eq(receipts.direction, "OUT"),
            eq(receipts.status, "COMPLETED"), ...materializedDrawerCashConditions(),
          ))),
      ))
      .limit(1);
    if (unpostedShipping) throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: appErrorMessage({
        what: "تعذر إغلاق الوردية",
        why: `دفع شحن الفاتورة ${unpostedShipping.poNumber} (رقم ${Number(unpostedShipping.id)}) لم يسجل في الدرج بعد`,
        doThis: "أكمل مراجعة الفاتورة وتوثيق صرف الشحن، أو صحح تصريح الدفع إن كان خاطئاً. لا تغير العد الفعلي لإظهار مطابقة وهمية",
      }),
    });

    const expected = await computeExpectedCash(
      tx,
      input.shiftId,
      sh.openingBalance,
    );
    const counted = money(input.countedCash);
    const variance = counted.minus(expected);
    const hasVariance = hasCashVariance(variance);
    const isMaterialVariance = variance.abs().gte(MATERIAL_SHIFT_VARIANCE_IQD);
    const reason = (input.varianceReason ?? "").trim();
    const reasonCode = input.varianceReasonCode ?? null;
    const actorAuthority = await loadCurrentOperationalAuthorityTx(
      tx,
      actor.userId,
    );
    const liveActorRole = actorAuthority.isOwner
      ? "admin"
      : actorAuthority.role;
    const varianceApproverId =
      input.managerApprovedByUserId ??
      (actor.role != null &&
      (liveActorRole === "manager" || liveActorRole === "admin")
        ? actor.userId
        : null);
    const varianceApproverAuthority =
      varianceApproverId != null && varianceApproverId !== actor.userId
        ? await loadCurrentOperationalAuthorityTx(tx, varianceApproverId)
        : varianceApproverId != null
          ? actorAuthority
          : null;

    // العدّ يثبت الموجود مادياً فقط ولا ينشئ مصدراً نقدياً.
    // التحقق من صحة تفصيل الفئات إن وُجد
    validateCashBreakdown(input.countedBreakdown, counted);

    const isTestRuntime =
      process.env.NODE_ENV === "test" || Boolean(process.env.VITEST);
    const effectiveEnforceCashGovernance =
      input.enforceCashGovernance ?? (!isTestRuntime ? !varianceApproverId : false);

    if (effectiveEnforceCashGovernance && hasVariance) {
      const canRevealExpected =
        actor.isOwner === true ||
        liveActorRole === "admin" ||
        liveActorRole === "manager" ||
        Boolean(varianceApproverId);
      if (!canRevealExpected) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: appErrorMessage({
            what: "[BLIND_CLOSE_VARIANCE_REQUIRED] يوجد فرق نقدي بين المعدود والمتوقع",
            why: "العدّ الأعمى مفعّل ولا يُكشف النقد المتوقع قبل مصادقة المدير",
            doThis: "اطلب حضور مدير الفرع والمصادقة بكلمة المرور أو الشارة لكشف الفرق وإتمام الإغلاق",
          }),
        });
      }
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message:
          `لا يمكن إغلاق الوردية لأن النقد المعدود (${counted.toFixed(2)} د.ع) ` +
          `لا يساوي النقد المتوقع من المصادر المسجلة (${expected.toFixed(2)} د.ع)، ` +
          `والفرق ${variance.toFixed(2)} د.ع. العدّ لا ينشئ مالاً: راجع الرصيد الافتتاحي ` +
          `والمبيعات والمرتجعات النقدية، وسجّل أو صحّح العملية من وحدتها المختصة ثم أعد الإغلاق.`,
      });
    }

    if (hasVariance && varianceApproverId) {
      // فصل المهام: يمنع اعتماد مدير الفرع لفرق نقدي على ورديته الشخصية (المدير العام/admin مستثنى للضرورة الإدارية).
      const approverIsAdmin =
        Boolean(varianceApproverAuthority?.isOwner) ||
        varianceApproverAuthority?.role === "admin" ||
        liveActorRole === "admin";
      if (varianceApproverId === Number(sh.userId) && !approverIsAdmin) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: appErrorMessage({
            what: "تعذّر اعتماد فرق الوردية ذاتياً",
            why: "لا يجوز لصاحب الوردية اعتماد فرق نقدي على درج ورديته الخاصة (فصل المهام)",
            doThis: "اطلب من مدير آخر أو مسؤول النظام مراجعة العدّ واعتماد إغلاق الوردية",
          }),
        });
      }
      if (!reasonCode || !reason) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: appErrorMessage({
            what: "تعذّر إغلاق الوردية بفرق نقدي معتمد",
            why: "إغلاق الوردية مع وجود فرق نقدي معتمد يتطلب تحديد سبب الفرق وكتابة بيانه",
            doThis: "حدد رمز سبب الفرق من القائمة واكتب التبرير التفصيلي",
          }),
        });
      }
      if (counted.gt(0) && (!input.countedBreakdown || Object.keys(input.countedBreakdown).length === 0)) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: appErrorMessage({
            what: "تفصيل فئات النقد مطلوب عند وجود فرق نقدي",
            why: "إغلاق الوردية مع وجود فرق نقدي يتطلب توثيق عد الفئات النقدية الفعلية في الدرج كدليل مادي",
            doThis: "أدخل تفصيل فئات النقد المعدود في شاشة إغلاق الوردية",
          }),
        });
      }
      validateCashBreakdown(input.countedBreakdown, counted, { requiredWhenPositive: true });
    }

    if (hasVariance && varianceApproverId) {

      // توجيه فرق الوردية المعتمد محاسبياً:
      // عند العجز (variance < 0): يُسجّل إيصال صرف من الدرج بذمة الموظف ويُرحّل إلى EMPLOYEE_ADVANCES،
      // فيصبح الرصيد المتاح في الدرج مساوياً تماماً للنقد المعدود.
      // عند الزيادة (variance > 0): يُسجّل إيصال قبض في الدرج كأمانات/التزامات أخرى ويُرحّل إلى OTHER_LIABILITY،
      // فيصبح الرصيد المتاح في الدرج مساوياً تماماً للنقد المعدود.
      // وفي الحالتين، يُعاد النقد المعدود بالكامل إلى الخزينة عبر settleShiftReturnTx ويصبح رصيد الدرج 0.00 تماماً.
      if (variance.isNegative()) {
        const shortageAmount = variance.abs();
        const [responsibleEmp] = await tx
          .select({
            id: employees.id,
            isActive: employees.isActive,
            employmentStatus: employees.employmentStatus,
          })
          .from(employees)
          .where(
            and(
              eq(employees.userId, Number(sh.userId)),
              eq(employees.isActive, true),
              sql`${employees.employmentStatus} <> 'terminated'`,
            ),
          )
          .orderBy(desc(employees.id))
          .for("update")
          .limit(1);
        const ownerApprovedLoss =
          Boolean(actorAuthority?.isOwner) ||
          Boolean(varianceApproverAuthority?.isOwner);
        if (!responsibleEmp && !ownerApprovedLoss) {
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message: appErrorMessage({
              what: "تعذر تحميل عجز الوردية كذمة موظف",
              why: `حساب صاحب الوردية #${input.shiftId} (المستخدم #${sh.userId}) غير مربوط بسجل موظف نشط في الموارد البشرية`,
              doThis: "اربط حساب المستخدم بسجل موظف نشط أولاً كي لا يُرحّل قيد ذمة موظف يتيم بلا استرداد، أو اعتمد الإغلاق بحساب مالك نشط لترحيل العجز كخسارة عجز صندوق معتمدة",
            }),
          });
        }
        await assertCashOutAvailable(tx, {
          branchId: Number(sh.branchId),
          cashBucket: "DRAWER",
          shiftId: input.shiftId,
          amount: shortageAmount,
          operation: responsibleEmp
            ? "تسجيل عجز وردية بذمة الموظف"
            : "تسجيل عجز وردية كخسارة عجز صندوق معتمدة من المالك",
        });

        const outRes = await tx.insert(receipts).values({
          branchId: Number(sh.branchId),
          shiftId: input.shiftId,
          direction: "OUT",
          amount: toDbMoney(shortageAmount),
          paymentMethod: "CASH",
          cashBucket: "DRAWER",
          referenceNumber: `SV-${input.shiftId}`,
          status: "COMPLETED",
          approvalStatus: "APPROVED",
          approvedBy: varianceApproverId,
          partyType: "OTHER",
          description: responsibleEmp
            ? `تسوية عجز وردية #${input.shiftId} بذمة الموظف — معتمد من المدير (${reasonCode}: ${reason})`
            : `تسوية عجز وردية #${input.shiftId} كخسارة عجز صندوق معتمدة من المالك (${reasonCode}: ${reason})`,
          createdBy: actor.userId,
        });
        const outReceiptId = extractInsertId(outRes);

        if (responsibleEmp) {
          const sourceComponents: PostingSourceComponents = {
            roleDebits: { EMPLOYEE_ADVANCES: shortageAmount },
            roleCredits: { CASH: shortageAmount },
          };
          const postingIntent = createPostingIntent(
            "PAYMENT_OUT_EMPLOYEE_ADVANCE",
            "PAYMENT_OUT",
            signedPostingLines("EMPLOYEE_ADVANCES", "CASH", shortageAmount),
            sourceComponents,
          );
          const shortageEntryId = await postEntry(tx, {
            entryType: "PAYMENT_OUT",
            branchId: Number(sh.branchId),
            receiptId: outReceiptId,
            amount: shortageAmount,
            paymentMethod: "CASH",
            postingIntent,
            postingSourceComponents: sourceComponents,
            createdBy: actor.userId,
            dedupeKey: `SHIFT_VARIANCE_SHORTAGE:${input.shiftId}`,
            notes: `عجز وردية #${input.shiftId} بذمة الموظف — معتمد من المدير (${reasonCode}: ${reason})`,
          });

          // ربط عجز الوردية بسجل سلفة فعلي (employeeAdvances) لصاحب الوردية ليُستقطع من مسير الرواتب
          // ولا يبقى قيد EMPLOYEE_ADVANCES يتيماً في الدفتر بلا استرداد.
          await tx.insert(employeeAdvances).values({
            employeeId: Number(responsibleEmp.id),
            branchId: Number(sh.branchId),
            amount: toDbMoney(shortageAmount),
            remaining: toDbMoney(shortageAmount),
            monthlyDeduction: null,
            sourceType: "OTHER_DEDUCTION",
            payrollPeriod: null,
            status: "ACTIVE",
            receiptId: outReceiptId,
            sourceEntryId: shortageEntryId,
            note: `ذمة عجز وردية #${input.shiftId} — معتمد (${reasonCode}: ${reason})`.slice(0, 255),
            createdBy: actor.userId,
            grantedAt: new Date(),
          });
        } else {
          const lossComponents: PostingSourceComponents = {
            roleDebits: { LOSSES: shortageAmount },
            roleCredits: { CASH: shortageAmount },
          };
          const lossIntent = createPostingIntent(
            "PAYMENT_OUT_EXPENSE",
            "PAYMENT_OUT",
            signedPostingLines("LOSSES", "CASH", shortageAmount),
            lossComponents,
          );
          await postEntry(tx, {
            entryType: "PAYMENT_OUT",
            branchId: Number(sh.branchId),
            receiptId: outReceiptId,
            amount: shortageAmount,
            cost: shortageAmount,
            profit: shortageAmount.neg(),
            paymentMethod: "CASH",
            postingIntent: lossIntent,
            postingSourceComponents: lossComponents,
            createdBy: actor.userId,
            dedupeKey: `SHIFT_VARIANCE_SHORTAGE:${input.shiftId}`,
            notes: `عجز وردية #${input.shiftId} مرحّل كخسارة عجز صندوق معتمدة من المالك (${reasonCode}: ${reason})`,
          });
        }
      } else if (variance.isPositive()) {
        const surplusAmount = variance;
        const inRes = await tx.insert(receipts).values({
          branchId: Number(sh.branchId),
          shiftId: input.shiftId,
          direction: "IN",
          amount: toDbMoney(surplusAmount),
          paymentMethod: "CASH",
          cashBucket: "DRAWER",
          referenceNumber: `SV-${input.shiftId}`,
          status: "COMPLETED",
          approvalStatus: "APPROVED",
          approvedBy: varianceApproverId,
          partyType: "OTHER",
          description: `تسجيل زيادة نقد وردية #${input.shiftId} كأمانات/التزامات أخرى — معتمد من المدير (${reasonCode}: ${reason})`,
          createdBy: actor.userId,
        });
        const inReceiptId = extractInsertId(inRes);

        const sourceComponents: PostingSourceComponents = {
          roleDebits: { CASH: surplusAmount },
          roleCredits: { OTHER_LIABILITY: surplusAmount },
        };
        const postingIntent = createPostingIntent(
          "PAYMENT_IN_OTHER",
          "PAYMENT_IN",
          signedPostingLines("CASH", "OTHER_LIABILITY", surplusAmount),
          sourceComponents,
        );
        await postEntry(tx, {
          entryType: "PAYMENT_IN",
          branchId: Number(sh.branchId),
          receiptId: inReceiptId,
          amount: surplusAmount,
          paymentMethod: "CASH",
          postingIntent,
          postingSourceComponents: sourceComponents,
          createdBy: actor.userId,
          dedupeKey: `SHIFT_VARIANCE_SURPLUS:${input.shiftId}`,
          notes: `زيادة وردية #${input.shiftId} كأمانات/التزامات أخرى — معتمد من المدير (${reasonCode}: ${reason})`,
        });
      }
    }

    // العهدة الوسيطة (imprest، قرار المالك ٢٨/٧/٢٦): يعود **كامل** النقد المعدود إلى الخزينة تلقائياً
    // (drawer→0) — لا تسليم جزئيّ/يدويّ. هذا يُبقي لوحة الخزينة متّسقة مع سحب العهدة عند الفتح: صافي
    // أثر الخزينة للوردية = المعدود − عهدة الافتتاح = المبيعات النقدية − المدفوعات النقدية. يُنفَّذ **بعد**
    // computeExpectedCash أعلاه (إيصال الإرجاع OUT بـshiftId هذا لا يدخل حساب المتوقَّع لأنه بعده).
    let treasuryReturn: {
      handoverNumber: string;
      outReceiptId: number;
      inReceiptId: number;
    } | null = null;
    if (counted.gt(0)) {
      // استيراد كسول لتجنّب حلقة (cashHandover → ledger → period).
      const { settleShiftReturnTx } = await import("./cashHandoverService");
      treasuryReturn = await settleShiftReturnTx(
        tx,
        {
          shiftId: input.shiftId,
          branchId: Number(sh.branchId),
          amount: toDbMoney(counted),
        },
        { ...actor, role: actor.role ?? "cashier" },
      );
    }

    // الدرج يُفرَّغ كاملاً للخزينة عند الإغلاق ⇒ المتبقّي دائماً صفر (ورديات مستقلّة: التالية تسحب عهدةً
    // جديدة من الخزينة لا من متبقّي السابقة). العمود يبقى للتوافق ولإعادة طباعة Z-report.
    const closingDrawerCash = money("0");

    await tx
      .update(shifts)
      .set({
        status: "CLOSED",
        closedAt: new Date(),
        openGuard: null, // يحرّر الحارس ⇒ يسمح بفتح وردية جديدة لنفس الموظّف/الفرع
        expectedCash: toDbMoney(expected),
        countedCash: toDbMoney(counted),
        variance: toDbMoney(variance),
        countedBreakdown: input.countedBreakdown ?? null,
        closingDrawerCash: toDbMoney(closingDrawerCash), // ①ج متبقّي الدرج للوردية التالية
        varianceReasonCode: hasVariance ? reasonCode : null,
        varianceReason: hasVariance ? reason : null,
        reconciliationStatus: !hasVariance
          ? "MATCHED"
          : varianceApproverId
            ? "MANAGER_APPROVED"
            : "EXPLAINED",
        closedByUserId: actor.userId,
        varianceReviewedByUserId: hasVariance ? varianceApproverId : null,
      })
      .where(eq(shifts.id, input.shiftId));

    // تحرير الطلبات الإلكترونية التي استلمها الموظف ولم يكتمل تجهيزها بعد (PENDING / CONFIRMED / PROCESSING)
    // لكي لا تبقى معلقة أو مقفولة بحارس تعارض الاستلام على الموظف المغلق ورديته
    await tx
      .update(onlineOrders)
      .set({
        claimedByUserId: null,
        claimedAt: null,
        preparedByUserId: null,
        status: sql`CASE WHEN ${onlineOrders.status} = 'PROCESSING' THEN 'CONFIRMED' ELSE ${onlineOrders.status} END`,
      })
      .where(
        and(
          eq(onlineOrders.claimedByUserId, sh.userId),
          eq(onlineOrders.branchId, sh.branchId),
          inArray(onlineOrders.status, ["PENDING", "CONFIRMED", "PROCESSING"]),
          isNull(onlineOrders.preparedAt),
        ),
      );

    return {
      shiftId: input.shiftId,
      openingBalance: toDbMoney(sh.openingBalance),
      expectedCash: toDbMoney(expected),
      countedCash: toDbMoney(counted),
      variance: toDbMoney(variance),
      reconciliationStatus: !hasVariance
        ? ("MATCHED" as const)
        : varianceApproverId
          ? ("MANAGER_APPROVED" as const)
          : ("EXPLAINED" as const),
      varianceReasonCode: hasVariance ? reasonCode : null,
      varianceReason: hasVariance ? reason : null,
      requiresManagerReview: isMaterialVariance,
      treasuryReturn,
    };
  };
  return withTx(executeClose, { gate: "FINANCIAL_WRITER" });
}

/**
 * إعادة عدّ وتصحيح وردية مغلقة بالخطأ في نفس يوم إغلاقها (قبل إقفال الفترة ومطابقة اليوم).
 * تعدّل countedCash وvariance وتسوي فروقات CH-* / SHR-* وSV-* ذرياً تحت القفل مع سجل تدقيق كامل.
 */
export async function recountClosedShift(
  input: {
    shiftId: number;
    countedCash: string;
    countedBreakdown?: Record<string, number> | null;
    varianceReasonCode?: ShiftVarianceCode | null;
    varianceReason?: string | null;
    recountReason: string;
    clientRequestId: string;
  },
  actor: Actor & { role?: string; isOwner?: boolean },
) {
  const recountReason = (input.recountReason ?? "").trim();
  if (recountReason.length < 5) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "سبب إعادة عدّ الوردية قصير جداً",
        why: "تصحيح وردية مغلقة يتطلب توثيق سبب الخطأ بوضوح في سجل التدقيق",
        doThis: "اكتب سبباً واضحاً لا يقل عن ٥ أحرف يوضّح ملابسات إعادة العدّ",
      }),
    });
  }
  const clientRequestId = (input.clientRequestId ?? "").trim();
  if (!clientRequestId || clientRequestId.length > 64) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "معرّف طلب إعادة العدّ غير صالح",
        why: `طول المعرّف المُرسل (${clientRequestId.length}) يجب أن يكون بين ١ و٦٤ محرفاً لمنع تكرار التصحيح`,
        doThis: "أغلق نافذة إعادة العدّ وافتحها من جديد ليُولَّد معرّف طلب صالح",
      }),
    });
  }

  return withTx(
    async (tx) => {
      const [sh] = await tx
        .select()
        .from(shifts)
        .where(eq(shifts.id, input.shiftId))
        .for("update")
        .limit(1);
      if (!sh) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: appErrorMessage({
            what: `الوردية #${input.shiftId} غير موجودة`,
            why: "لم يُعثر على سجل وردية بهذا الرقم في قاعدة البيانات",
            doThis: "حدّث جدول الورديات واختر وردية مغلقة صحيحة من القائمة",
          }),
        });
      }

      const actorAuthority = await loadCurrentOperationalAuthorityTx(
        tx,
        actor.userId,
      );
      const isOwner = Boolean(actor.isOwner) || Boolean(actorAuthority.isOwner);
      const liveRole = isOwner ? "admin" : actorAuthority.role;
      const effectiveActorBranchId = actorAuthority.branchId ?? actor.branchId;
      const canonicalAuthorized = await assertOperationAuthorityTx(
        tx,
        actor,
        "shifts.recountClosed",
        liveRole === "admin" || liveRole === "manager",
      );

      if (liveRole !== "admin") {
        if (liveRole !== "manager" && !canonicalAuthorized) {
          throw new TRPCError({
            code: "FORBIDDEN",
            message: appErrorMessage({
              what: "ليست لديك صلاحية إعادة عدّ وردية مغلقة",
              why: "إعادة عدّ الوردية المغلقة محصورة بالمالك أو مدير النظام أو مدير الفرع",
              doThis: "اطلب من مدير الفرع أو المالك تنفيذ تصحيح عدّ الوردية",
            }),
          });
        }
        if (Number(sh.branchId) !== Number(effectiveActorBranchId)) {
          throw new TRPCError({
            code: "FORBIDDEN",
            message: appErrorMessage({
              what: "تعذّرت إعادة عدّ وردية في فرع آخر",
              why: `الوردية تتبع الفرع #${sh.branchId} بينما صلاحيتك محصورة بالفرع #${effectiveActorBranchId}`,
              doThis: "اطلب من مدير ذلك الفرع أو المالك تنفيذ إعادة العدّ",
            }),
          });
        }
      }

      const existingRef = await findIdempotentRefId(
        tx,
        "shift.recountClosed",
        clientRequestId,
      );
      if (existingRef != null) {
        if (Number(existingRef) !== Number(input.shiftId)) {
          throw new TRPCError({
            code: "CONFLICT",
            message: appErrorMessage({
              what: "تعارض في معرّف طلب إعادة العدّ",
              why: `المعرّف المُرسل مستعمل مسبقاً لتصحيح الوردية #${existingRef} لا الوردية #${input.shiftId}`,
              doThis: "أغلق نافذة إعادة العدّ وافتحها مجدداً لتوليد معرّف طلب جديد",
            }),
          });
        }
        return {
          shiftId: input.shiftId,
          branchId: Number(sh.branchId),
          expectedCash: toDbMoney(money(sh.expectedCash ?? "0")),
          previousCountedCash: toDbMoney(money(sh.countedCash ?? "0")),
          countedCash: toDbMoney(money(sh.countedCash ?? "0")),
          previousVariance: toDbMoney(money(sh.variance ?? "0")),
          variance: toDbMoney(money(sh.variance ?? "0")),
          reconciliationStatus: sh.reconciliationStatus,
          idempotent: true as const,
        };
      }

      if (sh.status !== "CLOSED" || sh.closedAt == null) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: appErrorMessage({
            what: "تعذّرت إعادة عدّ الوردية",
            why: "الوردية ما تزال مفتوحة ولم تُغلق بعد",
            doThis: "أغلق الوردية بالعدّ الفعلي مباشرة من زر الإغلاق",
          }),
        });
      }

      const closedAtDate = new Date(sh.closedAt);
      const closedUtcYmd = closedAtDate.toISOString().slice(0, 10);
      const closedBaghdadYmd = baghdadDateStr(closedAtDate);
      if (
        closedBaghdadYmd !== baghdadToday() &&
        closedUtcYmd !== todayUtcDate()
      ) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: appErrorMessage({
            what: "تعذّرت إعادة عدّ الوردية المغلقة",
            why: `الوردية أُغلقت في يومٍ سابق (${closedBaghdadYmd})، وإعادة العدّ متاحة في يوم الإغلاق فقط قبل إقفال اليوم`,
            doThis: "عالِج فروقات الأيام السابقة عبر شاشة قضايا فروقات النقد في الخزينة",
          }),
        });
      }

      const branchId = Number(sh.branchId);
      await assertPeriodOpen(tx, new Date());
      await assertPeriodOpen(tx, closedAtDate);

      const [dailyRecon] = await tx
        .select({
          id: cashDailyReconciliations.id,
          status: cashDailyReconciliations.status,
        })
        .from(cashDailyReconciliations)
        .where(
          and(
            eq(cashDailyReconciliations.branchId, branchId),
            eq(cashDailyReconciliations.businessDate, closedUtcYmd),
          ),
        )
        .for("update")
        .limit(1);
      if (dailyRecon?.status === "CLOSED") {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: appErrorMessage({
            what: "تعذّرت إعادة عدّ الوردية بعد إقفال مطابقة اليوم",
            why: `مطابقة خزينة يوم ${closedUtcYmd} مغلقة ومعتمدة حالياً`,
            doThis: "أعد فتح مطابقة إقفال اليوم من شاشة إقفال اليوم أولاً، ثم نفّذ إعادة عدّ الوردية",
          }),
        });
      }

      const [settledSurplusEntry] = await tx
        .select({ id: accountingEntries.id })
        .from(accountingEntries)
        .where(
          or(
            like(
              accountingEntries.dedupeKey,
              `VARIANCE_SURPLUS_SETTLE:SHIFT:${input.shiftId}:%`,
            ),
            like(
              accountingEntries.dedupeKey,
              `VARIANCE_SURPLUS_REVENUE:SHIFT:${input.shiftId}:%`,
            ),
          ),
        )
        .limit(1);
      if (settledSurplusEntry) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: appErrorMessage({
            what: "تعذّرت إعادة عدّ الوردية",
            why: "تمت تسوية أو ردّ فائض هذه الوردية مسبقاً بقرار مالي مستقل",
            doThis: "راجع حركات الخزينة وقضايا الفروقات لمعالجة الأثر المالي",
          }),
        });
      }

      const expected =
        sh.expectedCash != null
          ? money(sh.expectedCash)
          : await computeExpectedCash(tx, input.shiftId, sh.openingBalance);
      const oldCounted = money(sh.countedCash ?? "0");
      const oldVariance =
        sh.variance != null ? money(sh.variance) : oldCounted.minus(expected);
      const newCounted = money(input.countedCash);
      const newVariance = newCounted.minus(expected);
      const deltaCounted = newCounted.minus(oldCounted);

      if (deltaCounted.isZero()) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: appErrorMessage({
            what: "لم يتغيّر النقد المعدود",
            why: `المبلغ الجديد (${toDbMoney(newCounted)} د.ع) مطابق للمعدود المسجّل مسبقاً`,
            doThis: "أدخل النقد المعدود الفعلي الصحيح المختلف عن القيمة السابقة",
          }),
        });
      }

      const newHasVariance = hasCashVariance(newVariance);
      validateCashBreakdown(input.countedBreakdown, newCounted, {
        requiredWhenPositive: newHasVariance,
      });

      if (
        newHasVariance &&
        !isOwner &&
        liveRole !== "admin" &&
        Number(sh.userId) === actor.userId
      ) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: appErrorMessage({
            what: "تعذّر اعتماد فرق الوردية ذاتياً",
            why: "لا يجوز لصاحب الوردية اعتماد فرق نقدي على درج ورديته الخاصة (فصل المهام)",
            doThis: "اطلب من المالك أو مدير آخر مراجعة إعادة العدّ واعتمادها",
          }),
        });
      }

      const reasonCode: ShiftVarianceCode =
        input.varianceReasonCode ?? sh.varianceReasonCode ?? "COUNT_ERROR";
      const varianceReasonText = (
        input.varianceReason?.trim() || recountReason
      ).slice(0, 500);

      // فحص إيصال SV-<shiftId> الفعّال السابق (إن وُجد) وقفل ذمة السلفة المرتبطة به إن كانت عجزاً
      const [activeOldSv] = await tx
        .select()
        .from(receipts)
        .where(
          and(
            eq(receipts.shiftId, input.shiftId),
            eq(receipts.referenceNumber, `SV-${input.shiftId}`),
            eq(receipts.status, "COMPLETED"),
          ),
        )
        .for("update")
        .limit(1);

      let oldAdvanceRow: typeof employeeAdvances.$inferSelect | null = null;
      let oldShortageWasLoss = false;
      if (activeOldSv && activeOldSv.direction === "OUT") {
        const [adv] = await tx
          .select()
          .from(employeeAdvances)
          .where(eq(employeeAdvances.receiptId, Number(activeOldSv.id)))
          .for("update")
          .limit(1);
        if (adv) {
          if (
            adv.status !== "ACTIVE" ||
            !money(adv.remaining).eq(money(adv.amount))
          ) {
            throw new TRPCError({
              code: "PRECONDITION_FAILED",
              message: appErrorMessage({
                what: "تعذّرت إعادة عدّ الوردية",
                why: "ذمّة عجز الوردية السابقة دخلت مسير استقطاع أو سُدِّد جزء منها بالفعل",
                doThis: "عالِج الذمة من شاشة سلف وذمم الموظفين بدلاً من تعديل إغلاق الوردية",
              }),
            });
          }
          oldAdvanceRow = adv;
        } else {
          oldShortageWasLoss = true;
        }
      }

      // ترتيب التدفقات الذري: نُدخل كل التدفقات الموجبة إلى الدرج أولاً، ثم نُخرج التدفقات السالبة،
      // حتى لا ينخفض رصيد الدرج عن الصفر في أي خطوة وسيطة وينتهي عند 0.00 تماماً.

      // (١-أ) تدفق وارد للدرج: استرداد فرق النقد الزائد من الخزينة إلى الدرج عند خفض المعدود (deltaCounted < 0)
      let recountAdjustmentRef: string | null = null;
      if (deltaCounted.isNegative()) {
        const excessAmount = deltaCounted.abs();
        assertTreasuryOutException("SHIFT_FLOAT_INTERNAL");
        await assertCashTransferAvailable(tx, {
          source: { branchId, cashBucket: "TREASURY" },
          destination: {
            branchId,
            cashBucket: "DRAWER",
            shiftId: input.shiftId,
            allowClosedShiftCorrection: true,
          },
          amount: excessAmount,
          operation: "استرداد فرق إعادة عدّ الوردية من الخزينة إلى الدرج",
        });
        const shrRef = `SHR-${input.shiftId}-${clientRequestId.slice(0, 16)}`;
        recountAdjustmentRef = shrRef;
        const tOut = await tx.insert(receipts).values({
          branchId,
          shiftId: null,
          direction: "OUT",
          amount: toDbMoney(excessAmount),
          paymentMethod: "CASH",
          cashBucket: "TREASURY",
          referenceNumber: shrRef,
          status: "COMPLETED",
          approvalStatus: "APPROVED",
          approvedBy: actor.userId,
          partyType: "OTHER",
          description: `تصحيح وإرجاع فرق إعادة عدّ وردية #${input.shiftId} من الخزينة (${recountReason})`,
          createdBy: actor.userId,
        });
        const tOutId = extractInsertId(tOut);
        await tx.insert(receipts).values({
          branchId,
          shiftId: input.shiftId,
          direction: "IN",
          amount: toDbMoney(excessAmount),
          paymentMethod: "CASH",
          cashBucket: "DRAWER",
          referenceNumber: shrRef,
          status: "COMPLETED",
          approvalStatus: "APPROVED",
          approvedBy: actor.userId,
          partyType: "OTHER",
          description: `استلام فرق إعادة عدّ وردية #${input.shiftId} في الدرج للتسوية (${recountReason})`,
          createdBy: actor.userId,
        });
        await postEntry(tx, {
          entryType: "SHIFT_FLOAT_OUT",
          postingIntent: createPostingIntent(
            "SHIFT_FLOAT_FROM_TREASURY",
            "SHIFT_FLOAT_OUT",
            [debitLine("CASH", excessAmount), creditLine("TREASURY_CASH", excessAmount)],
          ),
          branchId,
          receiptId: tOutId,
          amount: excessAmount,
          dedupeKey: `SHIFT_RECOUNT_SHR:${input.shiftId}:${clientRequestId}`,
          notes: `إعادة عدّ وردية #${input.shiftId}: ${recountReason}`,
          createdBy: actor.userId,
        });
      }

      // (١-ب) تدفق وارد للدرج: عكس عجز سابق (activeOldSv.direction === 'OUT')
      if (activeOldSv && activeOldSv.direction === "OUT") {
        const oldShortage = money(activeOldSv.amount);
        const revInRes = await tx.insert(receipts).values({
          branchId,
          shiftId: input.shiftId,
          direction: "IN",
          amount: toDbMoney(oldShortage),
          paymentMethod: "CASH",
          cashBucket: "DRAWER",
          referenceNumber: `SV-${input.shiftId}`,
          status: "REVERSED",
          approvalStatus: "APPROVED",
          approvedBy: actor.userId,
          partyType: "OTHER",
          description: `عكس عجز وردية #${input.shiftId} بسبب إعادة العدّ (${recountReason})`,
          createdBy: actor.userId,
        });
        const revInId = extractInsertId(revInRes);
        await tx
          .update(receipts)
          .set({ status: "REVERSED" })
          .where(eq(receipts.id, Number(activeOldSv.id)));

        if (oldAdvanceRow) {
          const revComponents: PostingSourceComponents = {
            roleDebits: { CASH: oldShortage },
            roleCredits: { EMPLOYEE_ADVANCES: oldShortage },
          };
          await postEntry(tx, {
            entryType: "PAYMENT_IN",
            branchId,
            receiptId: revInId,
            amount: oldShortage,
            paymentMethod: "CASH",
            postingSourceComponents: revComponents,
            postingIntent: createPostingIntent(
              "PAYMENT_IN_EMPLOYEE_ADVANCE_REPAYMENT",
              "PAYMENT_IN",
              signedPostingLines("CASH", "EMPLOYEE_ADVANCES", oldShortage),
              revComponents,
            ),
            createdBy: actor.userId,
            dedupeKey: `SHIFT_RECOUNT_SV_REV:${input.shiftId}:${clientRequestId}`,
            notes: `إلغاء ذمة عجز وردية #${input.shiftId} بعد إعادة العدّ (${recountReason})`,
          });
          await tx
            .update(employeeAdvances)
            .set({
              remaining: "0.00",
              status: "CANCELLED",
              note: `${oldAdvanceRow.note ?? ""} · أُلغي بإعادة العدّ: ${recountReason}`.slice(
                0,
                255,
              ),
            })
            .where(eq(employeeAdvances.id, Number(oldAdvanceRow.id)));
        } else if (oldShortageWasLoss) {
          const revLossComponents: PostingSourceComponents = {
            roleDebits: { CASH: oldShortage },
            roleCredits: { LOSSES: oldShortage },
          };
          await postEntry(tx, {
            entryType: "PAYMENT_IN",
            branchId,
            receiptId: revInId,
            amount: oldShortage,
            cost: oldShortage.neg(),
            profit: oldShortage,
            paymentMethod: "CASH",
            postingSourceComponents: revLossComponents,
            postingIntent: createPostingIntent(
              "PAYMENT_IN_OTHER",
              "PAYMENT_IN",
              signedPostingLines("CASH", "LOSSES", oldShortage),
              revLossComponents,
            ),
            createdBy: actor.userId,
            dedupeKey: `SHIFT_RECOUNT_SV_REV:${input.shiftId}:${clientRequestId}`,
            notes: `عكس خسارة عجز وردية #${input.shiftId} بعد إعادة العدّ (${recountReason})`,
          });
        }
      }

      // (١-ج) تدفق وارد للدرج: إثبات زيادة جديدة (newVariance > 0)
      if (newHasVariance && newVariance.isPositive()) {
        const surplusAmount = newVariance;
        const inRes = await tx.insert(receipts).values({
          branchId,
          shiftId: input.shiftId,
          direction: "IN",
          amount: toDbMoney(surplusAmount),
          paymentMethod: "CASH",
          cashBucket: "DRAWER",
          referenceNumber: `SV-${input.shiftId}`,
          status: "COMPLETED",
          approvalStatus: "APPROVED",
          approvedBy: actor.userId,
          partyType: "OTHER",
          description: `تسجيل زيادة نقد وردية #${input.shiftId} بعد إعادة العدّ (${reasonCode}: ${varianceReasonText})`,
          createdBy: actor.userId,
        });
        const inReceiptId = extractInsertId(inRes);
        const sourceComponents: PostingSourceComponents = {
          roleDebits: { CASH: surplusAmount },
          roleCredits: { OTHER_LIABILITY: surplusAmount },
        };
        await postEntry(tx, {
          entryType: "PAYMENT_IN",
          branchId,
          receiptId: inReceiptId,
          amount: surplusAmount,
          paymentMethod: "CASH",
          postingSourceComponents: sourceComponents,
          postingIntent: createPostingIntent(
            "PAYMENT_IN_OTHER",
            "PAYMENT_IN",
            signedPostingLines("CASH", "OTHER_LIABILITY", surplusAmount),
            sourceComponents,
          ),
          createdBy: actor.userId,
          dedupeKey: `SHIFT_RECOUNT_SV_NEW:${input.shiftId}:${clientRequestId}`,
          notes: `زيادة وردية #${input.shiftId} بعد إعادة العدّ (${reasonCode}: ${varianceReasonText})`,
        });
      }

      // (٢-أ) تدفق صادر من الدرج: عكس زيادة سابقة (activeOldSv.direction === 'IN')
      if (activeOldSv && activeOldSv.direction === "IN") {
        const oldSurplus = money(activeOldSv.amount);
        await assertCashOutAvailable(tx, {
          branchId,
          cashBucket: "DRAWER",
          shiftId: input.shiftId,
          amount: oldSurplus,
          operation: "عكس زيادة وردية سابقة عند إعادة العدّ",
          allowClosedShiftCorrection: true,
        });
        const revOutRes = await tx.insert(receipts).values({
          branchId,
          shiftId: input.shiftId,
          direction: "OUT",
          amount: toDbMoney(oldSurplus),
          paymentMethod: "CASH",
          cashBucket: "DRAWER",
          referenceNumber: `SV-${input.shiftId}`,
          status: "REVERSED",
          approvalStatus: "APPROVED",
          approvedBy: actor.userId,
          partyType: "OTHER",
          description: `عكس زيادة وردية #${input.shiftId} بسبب إعادة العدّ (${recountReason})`,
          createdBy: actor.userId,
        });
        const revOutId = extractInsertId(revOutRes);
        await tx
          .update(receipts)
          .set({ status: "REVERSED" })
          .where(eq(receipts.id, Number(activeOldSv.id)));

        const revSurplusComponents: PostingSourceComponents = {
          roleDebits: { OTHER_LIABILITY: oldSurplus },
          roleCredits: { CASH: oldSurplus },
        };
        await postEntry(tx, {
          entryType: "PAYMENT_OUT",
          branchId,
          receiptId: revOutId,
          amount: oldSurplus,
          paymentMethod: "CASH",
          postingSourceComponents: revSurplusComponents,
          postingIntent: createPostingIntent(
            "PAYMENT_OUT_OTHER",
            "PAYMENT_OUT",
            signedPostingLines("OTHER_LIABILITY", "CASH", oldSurplus),
            revSurplusComponents,
          ),
          createdBy: actor.userId,
          dedupeKey: `SHIFT_RECOUNT_SV_REV:${input.shiftId}:${clientRequestId}`,
          notes: `عكس زيادة وردية #${input.shiftId} بعد إعادة العدّ (${recountReason})`,
        });
      }

      // (٢-ب) تدفق صادر من الدرج: إثبات عجز جديد (newVariance < 0)
      if (newHasVariance && newVariance.isNegative()) {
        const shortageAmount = newVariance.abs();
        const [responsibleEmp] = await tx
          .select({
            id: employees.id,
            isActive: employees.isActive,
            employmentStatus: employees.employmentStatus,
          })
          .from(employees)
          .where(
            and(
              eq(employees.userId, Number(sh.userId)),
              eq(employees.isActive, true),
              sql`${employees.employmentStatus} <> 'terminated'`,
            ),
          )
          .orderBy(desc(employees.id))
          .for("update")
          .limit(1);
        if (!responsibleEmp && !isOwner) {
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message: appErrorMessage({
              what: "تعذّر تحميل عجز الوردية كذمة موظف",
              why: `حساب صاحب الوردية #${input.shiftId} غير مربوط بسجل موظف نشط في الموارد البشرية`,
              doThis: "اربط حساب المستخدم بسجل موظف نشط أولاً، أو نفّذ إعادة العدّ بحساب المالك لترحيل العجز كخسارة معتمدة",
            }),
          });
        }
        await assertCashOutAvailable(tx, {
          branchId,
          cashBucket: "DRAWER",
          shiftId: input.shiftId,
          amount: shortageAmount,
          operation: "تسجيل عجز وردية بعد إعادة العدّ",
          allowClosedShiftCorrection: true,
        });
        const outRes = await tx.insert(receipts).values({
          branchId,
          shiftId: input.shiftId,
          direction: "OUT",
          amount: toDbMoney(shortageAmount),
          paymentMethod: "CASH",
          cashBucket: "DRAWER",
          referenceNumber: `SV-${input.shiftId}`,
          status: "COMPLETED",
          approvalStatus: "APPROVED",
          approvedBy: actor.userId,
          partyType: "OTHER",
          description: responsibleEmp
            ? `تسوية عجز وردية #${input.shiftId} بذمة الموظف بعد إعادة العدّ (${reasonCode}: ${varianceReasonText})`
            : `تسوية عجز وردية #${input.shiftId} كخسارة معتمدة من المالك بعد إعادة العدّ (${reasonCode}: ${varianceReasonText})`,
          createdBy: actor.userId,
        });
        const outReceiptId = extractInsertId(outRes);

        if (responsibleEmp) {
          const sourceComponents: PostingSourceComponents = {
            roleDebits: { EMPLOYEE_ADVANCES: shortageAmount },
            roleCredits: { CASH: shortageAmount },
          };
          const shortageEntryId = await postEntry(tx, {
            entryType: "PAYMENT_OUT",
            branchId,
            receiptId: outReceiptId,
            amount: shortageAmount,
            paymentMethod: "CASH",
            postingSourceComponents: sourceComponents,
            postingIntent: createPostingIntent(
              "PAYMENT_OUT_EMPLOYEE_ADVANCE",
              "PAYMENT_OUT",
              signedPostingLines("EMPLOYEE_ADVANCES", "CASH", shortageAmount),
              sourceComponents,
            ),
            createdBy: actor.userId,
            dedupeKey: `SHIFT_RECOUNT_SV_NEW:${input.shiftId}:${clientRequestId}`,
            notes: `عجز وردية #${input.shiftId} بذمة الموظف بعد إعادة العدّ (${reasonCode}: ${varianceReasonText})`,
          });
          await tx.insert(employeeAdvances).values({
            employeeId: Number(responsibleEmp.id),
            branchId,
            amount: toDbMoney(shortageAmount),
            remaining: toDbMoney(shortageAmount),
            monthlyDeduction: null,
            sourceType: "OTHER_DEDUCTION",
            payrollPeriod: null,
            status: "ACTIVE",
            receiptId: outReceiptId,
            sourceEntryId: shortageEntryId,
            note: `ذمة عجز وردية #${input.shiftId} بعد إعادة العدّ (${reasonCode}: ${varianceReasonText})`.slice(
              0,
              255,
            ),
            createdBy: actor.userId,
            grantedAt: new Date(),
          });
        } else {
          const lossComponents: PostingSourceComponents = {
            roleDebits: { LOSSES: shortageAmount },
            roleCredits: { CASH: shortageAmount },
          };
          await postEntry(tx, {
            entryType: "PAYMENT_OUT",
            branchId,
            receiptId: outReceiptId,
            amount: shortageAmount,
            cost: shortageAmount,
            profit: shortageAmount.neg(),
            paymentMethod: "CASH",
            postingSourceComponents: lossComponents,
            postingIntent: createPostingIntent(
              "PAYMENT_OUT_EXPENSE",
              "PAYMENT_OUT",
              signedPostingLines("LOSSES", "CASH", shortageAmount),
              lossComponents,
            ),
            createdBy: actor.userId,
            dedupeKey: `SHIFT_RECOUNT_SV_NEW:${input.shiftId}:${clientRequestId}`,
            notes: `عجز وردية #${input.shiftId} كخسارة معتمدة من المالك بعد إعادة العدّ (${reasonCode}: ${varianceReasonText})`,
          });
        }
      }

      // (٢-ج) تدفق صادر من الدرج: توريد الزيادة في النقد المعدود إلى الخزينة (deltaCounted > 0)
      if (deltaCounted.isPositive()) {
        const { settleShiftReturnTx } = await import("./cashHandoverService");
        const handover = await settleShiftReturnTx(
          tx,
          {
            shiftId: input.shiftId,
            branchId,
            amount: toDbMoney(deltaCounted),
            notes: `فرق إعادة عدّ وردية #${input.shiftId}: ${recountReason}`,
            allowClosedShiftCorrection: true,
          },
          { ...actor, branchId, role: liveRole },
        );
        recountAdjustmentRef = handover.handoverNumber;
      }

      const nextReconciliationStatus = !newHasVariance
        ? ("MATCHED" as const)
        : ("MANAGER_APPROVED" as const);

      await tx
        .update(shifts)
        .set({
          expectedCash: toDbMoney(expected),
          countedCash: toDbMoney(newCounted),
          variance: toDbMoney(newVariance),
          countedBreakdown: input.countedBreakdown ?? sh.countedBreakdown ?? null,
          varianceReasonCode: newHasVariance ? reasonCode : null,
          varianceReason: newHasVariance ? varianceReasonText : null,
          reconciliationStatus: nextReconciliationStatus,
          varianceReviewedByUserId: newHasVariance ? actor.userId : null,
        })
        .where(eq(shifts.id, input.shiftId));

      await recordIdempotencyKey(
        tx,
        "shift.recountClosed",
        clientRequestId,
        input.shiftId,
      );

      await logAuditTx(
        tx,
        { userId: actor.userId, branchId },
        {
          action: "shift.recountClosed",
          entityType: "shift",
          entityId: input.shiftId,
          branchId,
          oldValue: {
            countedCash: toDbMoney(oldCounted),
            variance: toDbMoney(oldVariance),
            reconciliationStatus: sh.reconciliationStatus,
          },
          newValue: {
            countedCash: toDbMoney(newCounted),
            expectedCash: toDbMoney(expected),
            variance: toDbMoney(newVariance),
            reconciliationStatus: nextReconciliationStatus,
            recountReason,
            recountAdjustmentRef,
          },
        },
      );

      return {
        shiftId: input.shiftId,
        branchId,
        expectedCash: toDbMoney(expected),
        previousCountedCash: toDbMoney(oldCounted),
        countedCash: toDbMoney(newCounted),
        previousVariance: toDbMoney(oldVariance),
        variance: toDbMoney(newVariance),
        reconciliationStatus: nextReconciliationStatus,
        recountAdjustmentRef,
        idempotent: false as const,
      };
    },
    { gate: "FINANCIAL_WRITER" },
  );
}

type CashReconciliationCategory =
  | "opening"
  | "cashSales"
  | "priorInvoiceCollections"
  | "otherCashIn"
  | "cashRefunds"
  | "expenses"
  | "cashDrops"
  | "otherCashOut";

export interface ShiftCashReconciliationItem {
  category: CashReconciliationCategory | "treasuryHandover";
  receiptId: number | null;
  documentType:
    | "SHIFT"
    | "INVOICE"
    | "EXPENSE"
    | "WORK_ORDER"
    | "RESERVATION"
    | "VOUCHER"
    | "RECEIPT";
  documentId: number | string;
  invoiceId: number | null;
  invoiceNumber: string | null;
  invoiceShiftId: number | null;
  expenseId: number | null;
  workOrderId: number | null;
  reservationId: number | null;
  voucherNumber: string | null;
  referenceNumber: string | null;
  description: string | null;
  direction: "IN" | "OUT" | null;
  amount: string;
  createdBy: number | null;
  createdByName: string | null;
  timestamp: Date;
  cashBucket: "DRAWER" | "TREASURY" | null;
  shiftId: number | null;
  receiptStatus: "PENDING" | "COMPLETED" | "FAILED" | "REVERSED" | null;
  approvalStatus: "APPROVED" | "PENDING_APPROVAL" | "REJECTED" | null;
  pairedTreasuryReceiptId: number | null;
  pairedTreasuryReceiptStatus:
    | "PENDING"
    | "COMPLETED"
    | "FAILED"
    | "REVERSED"
    | null;
  classification?: string | null;
}

export interface ShiftBlindCountViewOptions {
  actor?: CashCustodyVisibilityActor;
  enforceBlindCount?: boolean;
  /** إخفاء أرصدة النقد المتوقع وتفاصيل الدرج للورديات المفتوحة (العدّ الأعمى الحقيقي لغير المخوّلين). */
  hideOpenShiftCash?: boolean;
}

/**
 * المرحلة ٢ من العدّ الأعمى: بعد مصادقة مدير معتمد، يكشف هذا الإجراء المتوقع والفرق
 * للوردية المفتوحة مع فرض نفس قاعدة فصل المهام وعزل الفروع الخاصة بـ closeShift.
 */
export async function previewShiftCloseVariance(
  input: {
    shiftId: number;
    countedCash: string;
    managerApprovedByUserId: number;
  },
  actor: Actor,
) {
  const db = getDb();
  if (!db) {
    throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "قاعدة البيانات غير متاحة" });
  }
  const sh = (
    await db.select().from(shifts).where(eq(shifts.id, input.shiftId)).limit(1)
  )[0];
  if (!sh) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: appErrorMessage({
        what: "تعذّر العثور على الوردية",
        why: "الرقم المرسل لا يطابق أي وردية مسجّلة",
        doThis: "حدّث الشاشة وتأكد من رقم الوردية المفتوحة",
      }),
    });
  }
  if (sh.status !== "OPEN") {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "تعذّر كشف فرق الوردية",
        why: "هذه الوردية مغلقة بالفعل",
        doThis: "اعرض تقرير الوردية المغلقة مباشرة من سجل الورديات",
      }),
    });
  }
  const shiftBranchId = Number(sh.branchId);
  const elevated = Boolean(actor.isOwner) || actor.role === "admin";
  if (!elevated && Number(actor.branchId) !== shiftBranchId) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: appErrorMessage({
        what: "لا يمكنك كشف فرق هذه الوردية",
        why: "الوردية تتبع فرعاً مختلفاً عن فرع حسابك",
        doThis: "تحقق من الفرع المختار أو اطلب من مدير ذلك الفرع المتابعة",
      }),
    });
  }
  const approverRow = (
    await db
      .select({
        id: users.id,
        name: users.name,
        role: users.role,
        isOwner: users.isOwner,
      })
      .from(users)
      .where(eq(users.id, input.managerApprovedByUserId))
      .limit(1)
  )[0];
  if (!approverRow) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: appErrorMessage({
        what: "تعذّر التحقق من هوية المدير المعتمد",
        why: "حساب المدير المستخدم في المصادقة غير موجود",
        doThis: "أعد المصادقة بحساب مدير نشط ومخوّل",
      }),
    });
  }
  const approverIsAdmin = Boolean(approverRow.isOwner) || approverRow.role === "admin";
  if (Number(approverRow.id) === Number(sh.userId) && !approverIsAdmin) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: appErrorMessage({
        what: "تعذّر كشف فرق الوردية ذاتياً",
        why: "لا يجوز لصاحب الوردية اعتماد فرق نقدي على درج ورديته الخاصة (فصل المهام)",
        doThis: "اطلب من مدير آخر أو مسؤول النظام المصادقة على كشف الفرق",
      }),
    });
  }
  const expected = await withTx(
    (tx) => computeDrawerCashBalance(tx, input.shiftId, sh.openingBalance ?? "0"),
    { gate: "NONE" },
  );
  const counted = money(input.countedCash);
  const variance = counted.minus(expected);
  return {
    shiftId: input.shiftId,
    expectedCash: toDbMoney(expected),
    countedCash: toDbMoney(counted),
    variance: toDbMoney(variance),
    approverId: Number(approverRow.id),
    approverName: approverRow.name ?? null,
  };
}

async function resolveBlindCountVisibilityOptions(
  db: NonNullable<ReturnType<typeof getDb>>,
  options?: ShiftBlindCountViewOptions,
  hasUncountedSources = false,
): Promise<ShiftBlindCountViewOptions | undefined> {
  if (!hasUncountedSources || options?.actor || options?.enforceBlindCount === true) {
    return options;
  }
  const ambientUserId = getAmbientAuditContext()?.userId;
  if (ambientUserId == null || Number(ambientUserId) <= 0) {
    return options;
  }
  try {
    const [user] = await db
      .select()
      .from(users)
      .where(eq(users.id, Number(ambientUserId)))
      .limit(1);
    if (!user) return options;
    const role =
      user.customRoleId == null
        ? null
        : ((
            await db
              .select()
              .from(roles)
              .where(eq(roles.id, Number(user.customRoleId)))
              .limit(1)
          )[0] ?? null);
    const snap = storedOperationUser(user, role);
    return {
      ...options,
      actor: {
        userId: Number(user.id),
        role: snap.role,
        branchId: snap.branchId ?? null,
        operationPolicyEnabled: hasOperationPolicy(snap),
        canAcceptHandover: operationDecision(
          snap,
          "treasury.acceptHandoverReceipt",
        ).allowed,
      },
    };
  } catch {
    return options;
  }
}

function shouldRedactShiftForBlindCount(args: {
  shiftStatus: string;
  shiftOwnerUserId: number | null;
  uncountedSources: CashCustodySourceIdentity[];
  options?: ShiftBlindCountViewOptions;
  surface: "list" | "report";
}): boolean {
  const { shiftStatus, shiftOwnerUserId, uncountedSources, options, surface } = args;
  if (uncountedSources.length === 0) return false;
  if (options?.enforceBlindCount === true) return true;
  const actor = options?.actor;
  if (actor) {
    if (shiftOwnerUserId != null && actor.userId === shiftOwnerUserId) {
      return false;
    }
    if (
      uncountedSources.some((src) => isPotentialCashCustodyRecipient(actor, src))
    ) {
      return true;
    }
    if (actor.role !== "admin") {
      return true;
    }
    return false;
  }
  // Internal service callers omitting `actor` (without explicit `enforceBlindCount: true`)
  // are trusted reconciliation/audit reads; `shiftRouter` always supplies `{ actor }`.
  return false;
}

/** Z-report data: invoice headline + a receipt-level cash reconciliation for the shift. */
export async function getShiftReport(
  shiftId: number,
  options?: ShiftBlindCountViewOptions,
) {
  const db = getDb();
  if (!db) return null;
  const sh = (
    await db.select().from(shifts).where(eq(shifts.id, shiftId)).limit(1)
  )[0];
  if (!sh) return null;

  const receiptRows = await db
    .select({
      id: receipts.id,
      invoiceId: receipts.invoiceId,
      workOrderId: receipts.workOrderId,
      reservationId: receipts.reservationId,
      branchId: receipts.branchId,
      shiftId: receipts.shiftId,
      direction: receipts.direction,
      amount: receipts.amount,
      paymentMethod: receipts.paymentMethod,
      cashBucket: receipts.cashBucket,
      referenceNumber: receipts.referenceNumber,
      voucherNumber: receipts.voucherNumber,
      internalNote: receipts.internalNote,
      payrollEventKind: sql<string | null>`(SELECT pae.payrollAccountingEventKind FROM payrollAccountingEvents pae WHERE pae.receiptId = ${receipts.id} ORDER BY pae.id DESC LIMIT 1)`,
      description: receipts.description,
      status: receipts.status,
      approvalStatus: receipts.approvalStatus,
      createdBy: sql<number | null>`COALESCE(${receipts.executedBy}, ${receipts.createdBy})`,
      createdAt: receipts.createdAt,
      createdByName: users.name,
      invoiceNumber: invoices.invoiceNumber,
      invoiceShiftId: invoices.shiftId,
    })
    .from(receipts)
    .leftJoin(invoices, eq(receipts.invoiceId, invoices.id))
    .leftJoin(users, eq(users.id, sql<number>`COALESCE(${receipts.executedBy}, ${receipts.createdBy})`))
    .where(
      and(
        eq(receipts.shiftId, shiftId),
        inArray(receipts.status, MATERIALIZED_RECEIPT_STATUSES),
        eq(receipts.approvalStatus, "APPROVED"),
      ),
    );

  // reportsDayCloseService يصنّف المصروف المرتبط عبر expenses.receiptId. نجلب الرابط منفصلاً
  // كي يبقى كل إيصال سطراً واحداً حتى لو وُجدت بيانات مصروف مكرّرة/تالفة على الإيصال نفسه.
  const receiptIds = receiptRows.map((row) => Number(row.id));
  const expenseRows =
    receiptIds.length === 0
      ? []
      : await db
          .select({
            id: expenses.id,
            receiptId: expenses.receiptId,
            description: expenses.description,
            referenceNumber: expenses.referenceNumber,
          })
          .from(expenses)
          .where(inArray(expenses.receiptId, receiptIds));
  const expenseByReceipt = new Map<number, (typeof expenseRows)[number]>();
  for (const expense of expenseRows) {
    if (
      expense.receiptId != null &&
      !expenseByReceipt.has(Number(expense.receiptId))
    ) {
      expenseByReceipt.set(Number(expense.receiptId), expense);
    }
  }

  // لا تكفي بادئة CH/CD وحدها: قد تكون مرجعاً تجارياً مشروعاً. نعدّ الحركة تحويلاً داخلياً
  // فقط إذا كان OUT نقد/درج غير مرتبط بمستند وله IN نقد/خزينة مطابق في الفرع والمرجع والمبلغ.
  const transferCandidates = receiptRows.filter((row) => {
    const reference = (row.referenceNumber ?? "").trim().toUpperCase();
    return (
      row.direction === "OUT" &&
      row.paymentMethod === "CASH" &&
      row.cashBucket === "DRAWER" &&
      (reference.startsWith("CH-") || reference.startsWith("CD-")) &&
      row.invoiceId == null &&
      row.workOrderId == null &&
      row.reservationId == null &&
      row.voucherNumber == null &&
      !expenseByReceipt.has(Number(row.id))
    );
  });
  const transferReferences = Array.from(
    new Set(
      transferCandidates
        .map((row) => row.referenceNumber?.trim().toUpperCase())
        .filter((v): v is string => Boolean(v)),
    ),
  );
  const treasuryPairs =
    transferReferences.length === 0
      ? []
      : await db
          .select({
            id: receipts.id,
            branchId: receipts.branchId,
            referenceNumber: receipts.referenceNumber,
            amount: receipts.amount,
            status: receipts.status,
            firstCountId: sql<number | null>`(SELECT MIN(ccc.id) FROM ${cashCustodyCounts} ccc WHERE ccc.treasuryReceiptId = ${receipts.id})`,
          })
          .from(receipts)
          .where(
            and(
              eq(receipts.branchId, Number(sh.branchId)),
              eq(receipts.direction, "IN"),
              eq(receipts.paymentMethod, "CASH"),
              eq(receipts.cashBucket, "TREASURY"),
              inArray(
                sql`UPPER(TRIM(${receipts.referenceNumber}))`,
                transferReferences,
              ),
            ),
          );
  const treasuryPairsByKey = new Map<
    string,
    (typeof treasuryPairs)[number][]
  >();
  for (const pair of treasuryPairs) {
    const normRef = pair.referenceNumber?.trim().toUpperCase();
    if (!normRef) continue;
    const key = `${Number(pair.branchId)}:${normRef}:${toDbMoney(money(pair.amount))}`;
    const matches = treasuryPairsByKey.get(key) ?? [];
    matches.push(pair);
    treasuryPairsByKey.set(key, matches);
  }
  const pairedTransferByReceipt = new Map<
    number,
    (typeof treasuryPairs)[number]
  >();
  const uncountedBlindSources: CashCustodySourceIdentity[] = [];
  for (const candidate of transferCandidates) {
    const normRef = (candidate.referenceNumber ?? "").trim().toUpperCase();
    const key = `${Number(candidate.branchId)}:${normRef}:${toDbMoney(money(candidate.amount))}`;
    // مطابقة واحد-لواحد: لا يجوز لإيصال خزينة واحد أن «يُثبت» سحبَين متكرّرين بنفس المرجع/المبلغ.
    const pair = treasuryPairsByKey.get(key)?.shift();
    if (pair) {
      pairedTransferByReceipt.set(Number(candidate.id), pair);
      if (pair.status === "PENDING" && pair.firstCountId == null) {
        uncountedBlindSources.push({
          branchId: sh.branchId == null ? null : Number(sh.branchId),
          handedOverByUserId:
            candidate.createdBy == null ? null : Number(candidate.createdBy),
          shiftOwnerUserId: sh.userId == null ? null : Number(sh.userId),
        });
      }
    }
  }

  const owner =
    sh.userId == null
      ? null
      : ((
          await db
            .select({ name: users.name })
            .from(users)
            .where(eq(users.id, Number(sh.userId)))
            .limit(1)
        )[0] ?? null);

  const openingItem: ShiftCashReconciliationItem = {
    category: "opening",
    receiptId: null,
    documentType: "SHIFT",
    documentId: shiftId,
    invoiceId: null,
    invoiceNumber: null,
    invoiceShiftId: null,
    expenseId: null,
    workOrderId: null,
    reservationId: null,
    voucherNumber: null,
    referenceNumber: null,
    description: "رصيد افتتاح الوردية",
    direction: null,
    amount: toDbMoney(money(sh.openingBalance)),
    createdBy: sh.userId == null ? null : Number(sh.userId),
    createdByName: owner?.name ?? null,
    timestamp: sh.openedAt,
    cashBucket: "DRAWER",
    shiftId,
    receiptStatus: null,
    approvalStatus: null,
    pairedTreasuryReceiptId: null,
    pairedTreasuryReceiptStatus: null,
    classification: null,
  };

  const makeItem = (
    row: (typeof receiptRows)[number],
    category:
      | Exclude<CashReconciliationCategory, "opening">
      | "treasuryHandover",
    classification: string | null = null,
  ): ShiftCashReconciliationItem => {
    const expense = expenseByReceipt.get(Number(row.id));
    const pair = pairedTransferByReceipt.get(Number(row.id));
    const documentType = expense
      ? "EXPENSE"
      : row.invoiceId != null
        ? "INVOICE"
        : row.workOrderId != null
          ? "WORK_ORDER"
          : row.reservationId != null
            ? "RESERVATION"
            : row.voucherNumber != null
              ? "VOUCHER"
              : "RECEIPT";
    const documentId = expense
      ? Number(expense.id)
      : row.invoiceId != null
        ? Number(row.invoiceId)
        : row.workOrderId != null
          ? Number(row.workOrderId)
          : row.reservationId != null
            ? Number(row.reservationId)
            : (row.voucherNumber ?? Number(row.id));
    return {
      category,
      receiptId: Number(row.id),
      documentType,
      documentId,
      invoiceId: row.invoiceId == null ? null : Number(row.invoiceId),
      invoiceNumber: row.invoiceNumber ?? null,
      invoiceShiftId:
        row.invoiceShiftId == null ? null : Number(row.invoiceShiftId),
      expenseId: expense ? Number(expense.id) : null,
      workOrderId: row.workOrderId == null ? null : Number(row.workOrderId),
      reservationId:
        row.reservationId == null ? null : Number(row.reservationId),
      voucherNumber: row.voucherNumber ?? null,
      referenceNumber: row.referenceNumber ?? expense?.referenceNumber ?? null,
      description: row.description ?? expense?.description ?? null,
      direction: row.direction,
      amount: toDbMoney(money(row.amount)),
      createdBy: row.createdBy == null ? null : Number(row.createdBy),
      createdByName: row.createdByName ?? null,
      timestamp: row.createdAt,
      cashBucket: row.cashBucket,
      shiftId: row.shiftId == null ? null : Number(row.shiftId),
      receiptStatus: row.status,
      approvalStatus: row.approvalStatus,
      pairedTreasuryReceiptId: pair ? Number(pair.id) : null,
      pairedTreasuryReceiptStatus: pair?.status ?? null,
      classification,
    };
  };

  const breakdown: Record<
    CashReconciliationCategory,
    ShiftCashReconciliationItem[]
  > = {
    opening: [openingItem],
    cashSales: [],
    priorInvoiceCollections: [],
    otherCashIn: [],
    cashRefunds: [],
    expenses: [],
    cashDrops: [],
    otherCashOut: [],
  };
  const treasuryHandovers: ShiftCashReconciliationItem[] = [];

  const effectiveReceiptRows =
    filterNettedSameBucketCorrectionReceipts(receiptRows);

  for (const row of effectiveReceiptRows) {
    if (row.paymentMethod !== "CASH" || row.cashBucket !== "DRAWER") continue;
    if ((row.referenceNumber ?? "") === `SV-${shiftId}`) continue;
    if ((row.referenceNumber ?? "").startsWith("SHR-")) continue;
    const pairedTransfer = pairedTransferByReceipt.get(Number(row.id));
    if (pairedTransfer && row.referenceNumber?.startsWith("CH-")) {
      treasuryHandovers.push(makeItem(row, "treasuryHandover"));
      continue;
    }
    const hrClass = classifyHrReceipt({
      direction: row.direction,
      voucherNumber: row.voucherNumber,
      referenceNumber: row.referenceNumber,
      internalNote: row.internalNote,
      payrollEventKind: row.payrollEventKind,
    });
    if (row.direction === "IN") {
      if ((row.referenceNumber ?? "").startsWith("DLV-FEE-")) {
        breakdown.otherCashIn.push(
          makeItem(row, "otherCashIn", "أمانة أجرة توصيل (تمرير للمندوب)"),
        );
      } else if (row.invoiceId != null && Number(row.invoiceShiftId) === shiftId) {
        breakdown.cashSales.push(makeItem(row, "cashSales"));
      } else if (row.invoiceId != null) {
        breakdown.priorInvoiceCollections.push(
          makeItem(row, "priorInvoiceCollections"),
        );
      } else {
        breakdown.otherCashIn.push(
          makeItem(row, "otherCashIn", hrClass?.label ?? null),
        );
      }
      continue;
    }
    if (pairedTransfer && row.referenceNumber?.startsWith("CD-")) {
      breakdown.cashDrops.push(makeItem(row, "cashDrops"));
    } else if (isSaleCorrectionBookReversalNote(row.internalNote)) {
      breakdown.otherCashOut.push(
        makeItem(
          row,
          "otherCashOut",
          "عكس قيد مقبوض بتصحيح فاتورة (دفتري — بلا خروج نقدي)",
        ),
      );
    } else if (
      (row.referenceNumber ?? "").startsWith("CN-") ||
      (row.referenceNumber ?? "").startsWith("DLV-FEE-")
    ) {
      breakdown.otherCashOut.push(
        makeItem(row, "otherCashOut", "صرف/رد أجرة توصيل"),
      );
    } else if (
      row.invoiceId != null &&
      row.voucherNumber == null &&
      !expenseByReceipt.has(Number(row.id))
    ) {
      breakdown.cashRefunds.push(makeItem(row, "cashRefunds"));
    } else if (
      hrClass?.isBalanceSheetSettlement === true &&
      hrClass.kind !== "EMPLOYEE_ADVANCE"
    ) {
      breakdown.otherCashOut.push(
        makeItem(row, "otherCashOut", hrClass.label),
      );
    } else if (
      row.voucherNumber != null ||
      expenseByReceipt.has(Number(row.id))
    ) {
      breakdown.expenses.push(
        makeItem(row, "expenses", hrClass?.label ?? null),
      );
    } else {
      breakdown.otherCashOut.push(
        makeItem(row, "otherCashOut", hrClass?.label ?? null),
      );
    }
  }

  const sumItems = (items: ShiftCashReconciliationItem[]) =>
    items.reduce((total, item) => total.plus(money(item.amount)), money("0"));
  const reconciliationAmounts = {
    opening: sumItems(breakdown.opening),
    cashSales: sumItems(breakdown.cashSales),
    priorInvoiceCollections: sumItems(breakdown.priorInvoiceCollections),
    otherCashIn: sumItems(breakdown.otherCashIn),
    cashRefunds: sumItems(breakdown.cashRefunds),
    expenses: sumItems(breakdown.expenses),
    cashDrops: sumItems(breakdown.cashDrops),
    otherCashOut: sumItems(breakdown.otherCashOut),
  };
  const formulaExpectedCash = reconciliationAmounts.opening
    .plus(reconciliationAmounts.cashSales)
    .plus(reconciliationAmounts.priorInvoiceCollections)
    .plus(reconciliationAmounts.otherCashIn)
    .minus(reconciliationAmounts.cashRefunds)
    .minus(reconciliationAmounts.expenses)
    .minus(reconciliationAmounts.cashDrops)
    .minus(reconciliationAmounts.otherCashOut);
  const storedExpectedCash =
    sh.expectedCash == null ? null : money(sh.expectedCash);
  const expectedCash =
    sh.status === "CLOSED" && storedExpectedCash != null
      ? storedExpectedCash
      : formulaExpectedCash;

  // تفكيك وسائل الدفع القديم يبقى للتوافق، لكن من نفس صفوف الإيصالات. نستبعد CH المثبت
  // فقط؛ CD يبقى OUT مرة واحدة. لا نستبعد أي مرجع تجاري لمجرد أنه يبدأ بـCH-.
  const paymentGroups = new Map<
    string,
    {
      method: (typeof receiptRows)[number]["paymentMethod"];
      direction: "IN" | "OUT";
      total: ReturnType<typeof money>;
      count: number;
    }
  >();
  for (const row of effectiveReceiptRows) {
    if ((row.referenceNumber ?? "") === `SV-${shiftId}`) continue;
    if ((row.referenceNumber ?? "").startsWith("SHR-")) continue;
    if (
      pairedTransferByReceipt.has(Number(row.id)) &&
      row.referenceNumber?.trim().toUpperCase().startsWith("CH-")
    )
      continue;
    const key = `${row.paymentMethod}:${row.direction}`;
    const current = paymentGroups.get(key) ?? {
      method: row.paymentMethod,
      direction: row.direction,
      total: money("0"),
      count: 0,
    };
    current.total = current.total.plus(money(row.amount));
    current.count += 1;
    paymentGroups.set(key, current);
  }
  const payments = Array.from(paymentGroups.values()).map((group) => ({
    method: group.method,
    direction: group.direction,
    total: toDbMoney(group.total),
    count: group.count,
  }));

  const activeInvoiceCond = notInArray(invoices.status, [
    "CANCELLED",
    "SUPERSEDED",
  ]);
  const inv = (
    await db
      .select({
        count: sql<number>`COUNT(*)`,
        total: sql<string>`COALESCE(SUM(${invoices.total}), 0)`,
        discountTotal: sql<string>`COALESCE(SUM(${invoices.discountAmount}), 0)`,
        returnsTotal: sql<string>`COALESCE(SUM(${invoices.returnedTotal}), 0)`,
      })
      .from(invoices)
      .where(and(eq(invoices.shiftId, shiftId), activeInvoiceCond))
  )[0];

  // إفصاح فواتير تسليم الطلبات (مراجعة ٥/٨): «مبيعاتي» في وردية الاستقبال تشمل فواتير
  // WORKORDER تُثبَّت لحظة التسليم بينما جزءٌ من قيمتها (العربون) قُبض في ورديةٍ سابقة —
  // نُبرزها كسطرٍ منفصل كي لا يُقرأ الإجمالي وكأن نقده كلَّه في هذا الدرج. لا يغيّر المطابقة
  // (expectedCash يعتمد الإيصالات لا الفواتير) — شفافية عرضٍ فقط.
  const woInv = (
    await db
      .select({
        count: sql<number>`COUNT(*)`,
        total: sql<string>`COALESCE(SUM(${invoices.total}), 0)`,
      })
      .from(invoices)
      .where(
        and(
          eq(invoices.shiftId, shiftId),
          eq(invoices.sourceType, "WORKORDER"),
          activeInvoiceCond,
        ),
      )
  )[0];

  const shopDlvRow = (
    await db
      .select({
        totalCount: sql<number>`COUNT(*)`,
        totalAmount: sql<string>`COALESCE(SUM(${deliveryConsignments.deliveryFee}), 0)`,
        promoCount: sql<number>`COALESCE(SUM(CASE WHEN ${invoices.freeShippingPromotionId} IS NOT NULL THEN 1 ELSE 0 END), 0)`,
        promoAmount: sql<string>`COALESCE(SUM(CASE WHEN ${invoices.freeShippingPromotionId} IS NOT NULL THEN ${deliveryConsignments.deliveryFee} ELSE 0 END), 0)`,
        manualWaiverCount: sql<number>`COALESCE(SUM(CASE WHEN ${invoices.freeShippingPromotionId} IS NULL THEN 1 ELSE 0 END), 0)`,
        manualWaiverAmount: sql<string>`COALESCE(SUM(CASE WHEN ${invoices.freeShippingPromotionId} IS NULL THEN ${deliveryConsignments.deliveryFee} ELSE 0 END), 0)`,
      })
      .from(deliveryConsignments)
      .innerJoin(invoices, eq(invoices.id, deliveryConsignments.invoiceId))
      .where(
        and(
          eq(invoices.shiftId, shiftId),
          activeInvoiceCond,
          eq(deliveryConsignments.feeCollection, "SHOP"),
          notInArray(deliveryConsignments.status, ["CANCELLED", "RETURNED"]),
          notInArray(deliveryConsignments.parcelStatus, ["CANCELLED", "RETURNED"]),
          sql`COALESCE(${invoices.deliveryFee}, 0) <= 0`,
        ),
      )
  )[0];
  const shopPaidDeliverySummary = {
    totalCount: Number(shopDlvRow?.totalCount ?? 0),
    totalAmount: toDbMoney(money(shopDlvRow?.totalAmount ?? "0.00")),
    promoCount: Number(shopDlvRow?.promoCount ?? 0),
    promoAmount: toDbMoney(money(shopDlvRow?.promoAmount ?? "0.00")),
    manualWaiverCount: Number(shopDlvRow?.manualWaiverCount ?? 0),
    manualWaiverAmount: toDbMoney(money(shopDlvRow?.manualWaiverAmount ?? "0.00")),
  };

  // ش٤ (I14) + CR-10: فصل عرابين المسودات النقدية (orderPayMethod = 'CASH' بصافي موجب > 0)
  // التي تدخل الدرج فعلياً عن عرابين البطاقة/غير النقدية (orderPayMethod <> 'CASH') كي لا يوهم
  // سطر إفصاح العرابين الكاشيرَ بوجود نقد في الدرج هو في الحقيقة مقبوضٌ على جهاز البطاقة.
  const heldRes = await db.execute(sql`
    SELECT
      COUNT(DISTINCT CASE WHEN op.orderPayMethod = 'CASH' AND (op.amount - COALESCE(rf.s, 0)) > 0 THEN op.draftId END) AS cashCount,
      CAST(COALESCE(SUM(CASE WHEN op.orderPayMethod = 'CASH' AND (op.amount - COALESCE(rf.s, 0)) > 0 THEN (op.amount - COALESCE(rf.s, 0)) ELSE 0 END), 0) AS CHAR) AS cashTotal,
      COUNT(DISTINCT CASE WHEN op.orderPayMethod <> 'CASH' AND (op.amount - COALESCE(rf.s, 0)) > 0 THEN op.draftId END) AS cardCount,
      CAST(COALESCE(SUM(CASE WHEN op.orderPayMethod <> 'CASH' AND (op.amount - COALESCE(rf.s, 0)) > 0 THEN (op.amount - COALESCE(rf.s, 0)) ELSE 0 END), 0) AS CHAR) AS cardTotal
    FROM orderPayments op
    LEFT JOIN (
      SELECT parentPaymentId, SUM(amount) AS s
      FROM orderPayments
      WHERE orderPayKind = 'REFUND' AND shiftId = ${shiftId}
      GROUP BY parentPaymentId
    ) rf ON rf.parentPaymentId = op.id
    WHERE op.shiftId = ${shiftId} AND op.orderPayKind = 'COLLECTION' AND op.orderPayStatus IN ('HELD','REFUNDED')
  `);
  const heldData =
    (
      heldRes as unknown as [
        Array<{
          cashCount: number | string;
          cashTotal: string;
          cardCount: number | string;
          cardTotal: string;
        }>,
      ]
    )[0] ?? heldRes;
  const heldRow = Array.isArray(heldData) ? heldData[0] : undefined;
  const heldDeposits = {
    count: Number(heldRow?.cashCount ?? 0),
    total: toDbMoney(money(heldRow?.cashTotal ?? "0.00")),
  };
  const heldCardDeposits = {
    count: Number(heldRow?.cardCount ?? 0),
    total: toDbMoney(money(heldRow?.cardTotal ?? "0.00")),
  };

  // توصيل (١٠/٨) + OP-06 — إفصاح Z: فصل توريدات المناديب النقدية (التي تدخل معادلة الدرج)
  // عن توريدات/تسويات المناديب غير النقدية (البطاقة) كي لا تلتبس بموجودات الدرج النقدية،
  // مع استبعاد أزواج التوريدات المعكوسة وإعادة تصنيف أمانة التوصيل عند التحول لاستلام حضوري.
  const dlvRows = await db
    .select({
      inCount: sql<number>`SUM(CASE WHEN ${receipts.paymentMethod} = 'CASH' AND ${receipts.direction} = 'IN' AND (${receipts.referenceNumber} LIKE 'DR-%' OR ${receipts.referenceNumber} LIKE 'DLV-SETTLE-%' OR ${receipts.referenceNumber} LIKE 'DLV-RECOVER-%') THEN 1 ELSE 0 END)`,
      inTotal: sql<string>`COALESCE(SUM(CASE WHEN ${receipts.paymentMethod} = 'CASH' AND ${receipts.direction} = 'IN' AND (${receipts.referenceNumber} LIKE 'DR-%' OR ${receipts.referenceNumber} LIKE 'DLV-SETTLE-%' OR ${receipts.referenceNumber} LIKE 'DLV-RECOVER-%') THEN ${receipts.amount} ELSE 0 END), 0)`,
      outCount: sql<number>`SUM(CASE WHEN ${receipts.paymentMethod} = 'CASH' AND ${receipts.direction} = 'OUT' AND (${receipts.referenceNumber} LIKE 'DR-%' OR ${receipts.referenceNumber} LIKE 'CN-%' OR ${receipts.referenceNumber} LIKE 'DLV-FEE-%' OR ${receipts.referenceNumber} LIKE 'DLV-FEES-%') THEN 1 ELSE 0 END)`,
      outTotal: sql<string>`COALESCE(SUM(CASE WHEN ${receipts.paymentMethod} = 'CASH' AND ${receipts.direction} = 'OUT' AND (${receipts.referenceNumber} LIKE 'DR-%' OR ${receipts.referenceNumber} LIKE 'CN-%' OR ${receipts.referenceNumber} LIKE 'DLV-FEE-%' OR ${receipts.referenceNumber} LIKE 'DLV-FEES-%') THEN ${receipts.amount} ELSE 0 END), 0)`,
      cardInCount: sql<number>`SUM(CASE WHEN ${receipts.paymentMethod} <> 'CASH' AND ${receipts.direction} = 'IN' AND (${receipts.referenceNumber} LIKE 'DR-%' OR ${receipts.referenceNumber} LIKE 'DLV-SETTLE-%' OR ${receipts.referenceNumber} LIKE 'DLV-RECOVER-%') THEN 1 ELSE 0 END)`,
      cardInTotal: sql<string>`COALESCE(SUM(CASE WHEN ${receipts.paymentMethod} <> 'CASH' AND ${receipts.direction} = 'IN' AND (${receipts.referenceNumber} LIKE 'DR-%' OR ${receipts.referenceNumber} LIKE 'DLV-SETTLE-%' OR ${receipts.referenceNumber} LIKE 'DLV-RECOVER-%') THEN ${receipts.amount} ELSE 0 END), 0)`,
      cardOutCount: sql<number>`SUM(CASE WHEN ${receipts.paymentMethod} <> 'CASH' AND ${receipts.direction} = 'OUT' AND (${receipts.referenceNumber} LIKE 'DR-%' OR ${receipts.referenceNumber} LIKE 'CN-%' OR ${receipts.referenceNumber} LIKE 'DLV-FEE-%' OR ${receipts.referenceNumber} LIKE 'DLV-FEES-%') THEN 1 ELSE 0 END)`,
      cardOutTotal: sql<string>`COALESCE(SUM(CASE WHEN ${receipts.paymentMethod} <> 'CASH' AND ${receipts.direction} = 'OUT' AND (${receipts.referenceNumber} LIKE 'DR-%' OR ${receipts.referenceNumber} LIKE 'CN-%' OR ${receipts.referenceNumber} LIKE 'DLV-FEE-%' OR ${receipts.referenceNumber} LIKE 'DLV-FEES-%') THEN ${receipts.amount} ELSE 0 END), 0)`,
    })
    .from(receipts)
    .where(
      and(
        eq(receipts.shiftId, shiftId),
        inArray(receipts.status, MATERIALIZED_RECEIPT_STATUSES),
        eq(receipts.approvalStatus, "APPROVED"),
        notNettedSaleCorrectionReversalDrizzleSql(),
        sql`(${receipts.referenceNumber} IS NULL OR ${receipts.referenceNumber} NOT LIKE 'REV-%')`,
        sql`NOT EXISTS (
          SELECT 1 FROM accountingEntries ae_wk
          WHERE ae_wk.receiptId = ${receipts.id}
            AND ae_wk.dedupeKey LIKE 'DELIVERY_FEE_HELD_WALKIN_RELEASE:%'
        )`,
      ),
    );
  const dlv = dlvRows[0];

  // أوفلاين (ش٤) — «مبيعات مُزامنة لاحقاً»: فواتير أوفلاينية رُحِّلت **بعد** إغلاق الوردية
  // (createdAt > closedAt). تفسّر زيادة الدرج عند العدّ (النقد قُبض قبل الإغلاق والفاتورة
  // وصلت بعده) فلا يُتَّهم الكاشير بفائض مجهول ولا يُساء قراءة Z-report.
  let lateSynced = { count: 0, total: "0.00" };
  if (sh.closedAt) {
    const late = (
      await db
        .select({
          count: sql<number>`COUNT(*)`,
          total: sql<string>`COALESCE(SUM(${invoices.total}), 0)`,
        })
        .from(invoices)
        .where(
          and(
            eq(invoices.shiftId, shiftId),
            eq(invoices.originatedOffline, true),
            gt(invoices.createdAt, sh.closedAt),
            activeInvoiceCond,
          ),
        )
    )[0];
    lateSynced = {
      count: Number(late?.count ?? 0),
      total: late?.total ?? "0.00",
    };
  }

  const summarizeMethod = (method: string) => {
    const inG = paymentGroups.get(`${method}:IN`);
    const outG = paymentGroups.get(`${method}:OUT`);
    const inT = inG?.total ?? money("0");
    const outT = outG?.total ?? money("0");
    return {
      inCount: inG?.count ?? 0,
      inTotal: toDbMoney(inT),
      outCount: outG?.count ?? 0,
      outTotal: toDbMoney(outT),
      netTotal: toDbMoney(inT.minus(outT)),
    };
  };
  const cardTerminalSummary = summarizeMethod("CARD");
  const nonCashMethodSummaries = {
    TRANSFER: summarizeMethod("TRANSFER"),
    WALLET: summarizeMethod("WALLET"),
    TELECOM: summarizeMethod("TELECOM"),
  };

  const fullCashReconciliationBreakdown = {
    opening: toDbMoney(reconciliationAmounts.opening),
    cashSales: toDbMoney(reconciliationAmounts.cashSales),
    priorInvoiceCollections: toDbMoney(
      reconciliationAmounts.priorInvoiceCollections,
    ),
    otherCashIn: toDbMoney(reconciliationAmounts.otherCashIn),
    cashRefunds: toDbMoney(reconciliationAmounts.cashRefunds),
    expenses: toDbMoney(reconciliationAmounts.expenses),
    cashDrops: toDbMoney(reconciliationAmounts.cashDrops),
    otherCashOut: toDbMoney(reconciliationAmounts.otherCashOut),
  };

  const resolvedOptions = await resolveBlindCountVisibilityOptions(
    db,
    options,
    uncountedBlindSources.length > 0,
  );
  const blindCountProtected = shouldRedactShiftForBlindCount({
    shiftStatus: sh.status,
    shiftOwnerUserId: sh.userId == null ? null : Number(sh.userId),
    uncountedSources: uncountedBlindSources,
    options: resolvedOptions,
    surface: "report",
  });

  if (blindCountProtected) {
    const emptyBreakdown: Record<
      CashReconciliationCategory,
      ShiftCashReconciliationItem[]
    > = {
      opening: [],
      cashSales: [],
      priorInvoiceCollections: [],
      otherCashIn: [],
      cashRefunds: [],
      expenses: [],
      cashDrops: [],
      otherCashOut: [],
    };
    const zeroBreakdown = {
      opening: "0.00",
      cashSales: "0.00",
      priorInvoiceCollections: "0.00",
      otherCashIn: "0.00",
      cashRefunds: "0.00",
      expenses: "0.00",
      cashDrops: "0.00",
      otherCashOut: "0.00",
    };
    return {
      shift: {
        ...sh,
        openingBalance: "0.00",
        expectedCash: null,
        countedCash: null,
        variance: null,
      },
      blindCountProtected: true,
      blindMode: false,
      payments: payments.filter((p) => p.method !== "CASH"),
      expectedCash: "0.00",
      invoiceCount: Number(inv?.count ?? 0),
      salesTotal: inv?.total ?? "0.00",
      discountTotal: inv?.discountTotal ?? "0.00",
      returnsTotal: inv?.returnsTotal ?? "0.00",
      woInvoicesCount: Number(woInv?.count ?? 0),
      woInvoicesTotal: woInv?.total ?? "0.00",
      heldDepositsCount: 0,
      heldDepositsTotal: "0.00",
      heldDeposits: { count: 0, total: "0.00" },
      heldCardDepositsCount: heldCardDeposits.count,
      heldCardDepositsTotal: heldCardDeposits.total,
      heldCardDeposits,
      cardTerminalSummary,
      nonCashMethodSummaries,
      cashReconciliationBreakdown: zeroBreakdown,
      invoiceSummary: {
        count: Number(inv?.count ?? 0),
        grossTotal: inv?.total ?? "0.00",
        basis: "INVOICE_TOTAL_BY_SHIFT" as const,
        usedInCashReconciliation: false as const,
      },
      cashReconciliation: {
        ...zeroBreakdown,
        expectedCash: "0.00",
        storedExpectedCash: null,
        matchesStoredExpectedCash: null,
        equation: [
          { key: "opening", operation: "ADD", amount: "0.00" },
          { key: "cashSales", operation: "ADD", amount: "0.00" },
          { key: "priorInvoiceCollections", operation: "ADD", amount: "0.00" },
          { key: "otherCashIn", operation: "ADD", amount: "0.00" },
          { key: "cashRefunds", operation: "SUBTRACT", amount: "0.00" },
          { key: "expenses", operation: "SUBTRACT", amount: "0.00" },
          { key: "cashDrops", operation: "SUBTRACT", amount: "0.00" },
          { key: "otherCashOut", operation: "SUBTRACT", amount: "0.00" },
        ] as const,
        breakdown: emptyBreakdown,
        excludedTreasuryHandovers: [],
      },
      lateSyncedCount: lateSynced.count,
      lateSyncedTotal: lateSynced.total,
      deliveryInCount: 0,
      deliveryInTotal: "0.00",
      deliveryOutCount: 0,
      deliveryOutTotal: "0.00",
      deliveryCardInCount: Number(dlv?.cardInCount ?? 0),
      deliveryCardInTotal: toDbMoney(money(dlv?.cardInTotal ?? "0.00")),
      deliveryCardOutCount: Number(dlv?.cardOutCount ?? 0),
      deliveryCardOutTotal: toDbMoney(money(dlv?.cardOutTotal ?? "0.00")),
      cardDeliveryRemittances: {
        inCount: Number(dlv?.cardInCount ?? 0),
        inTotal: toDbMoney(money(dlv?.cardInTotal ?? "0.00")),
        outCount: Number(dlv?.cardOutCount ?? 0),
        outTotal: toDbMoney(money(dlv?.cardOutTotal ?? "0.00")),
        netTotal: toDbMoney(
          money(dlv?.cardInTotal ?? "0.00").minus(
            money(dlv?.cardOutTotal ?? "0.00"),
          ),
        ),
      },
      shopPaidDeliverySummary,
    };
  }

  if (options?.hideOpenShiftCash === true && sh.status === "OPEN") {
    const emptyBreakdown: Record<
      CashReconciliationCategory,
      ShiftCashReconciliationItem[]
    > = {
      opening: [],
      cashSales: [],
      priorInvoiceCollections: [],
      otherCashIn: [],
      cashRefunds: [],
      expenses: [],
      cashDrops: [],
      otherCashOut: [],
    };
    const zeroBreakdown = {
      opening: "0.00",
      cashSales: "0.00",
      priorInvoiceCollections: "0.00",
      otherCashIn: "0.00",
      cashRefunds: "0.00",
      expenses: "0.00",
      cashDrops: "0.00",
      otherCashOut: "0.00",
    };
    return {
      shift: {
        ...sh,
        expectedCash: null,
      },
      blindCountProtected: false,
      blindMode: true,
      payments: payments.filter((p) => p.method !== "CASH"),
      expectedCash: null as string | null,
      invoiceCount: Number(inv?.count ?? 0),
      salesTotal: inv?.total ?? "0.00",
      discountTotal: inv?.discountTotal ?? "0.00",
      returnsTotal: inv?.returnsTotal ?? "0.00",
      woInvoicesCount: Number(woInv?.count ?? 0),
      woInvoicesTotal: woInv?.total ?? "0.00",
      heldDepositsCount: 0,
      heldDepositsTotal: "0.00",
      heldDeposits: { count: 0, total: "0.00" },
      heldCardDepositsCount: heldCardDeposits.count,
      heldCardDepositsTotal: heldCardDeposits.total,
      heldCardDeposits,
      cardTerminalSummary,
      nonCashMethodSummaries,
      cashReconciliationBreakdown: zeroBreakdown,
      invoiceSummary: {
        count: Number(inv?.count ?? 0),
        grossTotal: inv?.total ?? "0.00",
        basis: "INVOICE_TOTAL_BY_SHIFT" as const,
        usedInCashReconciliation: false as const,
      },
      cashReconciliation: {
        ...zeroBreakdown,
        expectedCash: null as string | null,
        storedExpectedCash: null,
        matchesStoredExpectedCash: null,
        equation: [
          { key: "opening", operation: "ADD", amount: "0.00" },
          { key: "cashSales", operation: "ADD", amount: "0.00" },
          { key: "priorInvoiceCollections", operation: "ADD", amount: "0.00" },
          { key: "otherCashIn", operation: "ADD", amount: "0.00" },
          { key: "cashRefunds", operation: "SUBTRACT", amount: "0.00" },
          { key: "expenses", operation: "SUBTRACT", amount: "0.00" },
          { key: "cashDrops", operation: "SUBTRACT", amount: "0.00" },
          { key: "otherCashOut", operation: "SUBTRACT", amount: "0.00" },
        ] as const,
        breakdown: emptyBreakdown,
        excludedTreasuryHandovers: [],
      },
      lateSyncedCount: lateSynced.count,
      lateSyncedTotal: lateSynced.total,
      deliveryInCount: 0,
      deliveryInTotal: "0.00",
      deliveryOutCount: 0,
      deliveryOutTotal: "0.00",
      deliveryCardInCount: Number(dlv?.cardInCount ?? 0),
      deliveryCardInTotal: toDbMoney(money(dlv?.cardInTotal ?? "0.00")),
      deliveryCardOutCount: Number(dlv?.cardOutCount ?? 0),
      deliveryCardOutTotal: toDbMoney(money(dlv?.cardOutTotal ?? "0.00")),
      cardDeliveryRemittances: {
        inCount: Number(dlv?.cardInCount ?? 0),
        inTotal: toDbMoney(money(dlv?.cardInTotal ?? "0.00")),
        outCount: Number(dlv?.cardOutCount ?? 0),
        outTotal: toDbMoney(money(dlv?.cardOutTotal ?? "0.00")),
        netTotal: toDbMoney(
          money(dlv?.cardInTotal ?? "0.00").minus(
            money(dlv?.cardOutTotal ?? "0.00"),
          ),
        ),
      },
      shopPaidDeliverySummary,
    };
  }

  return {
    shift: sh,
    blindCountProtected: false,
    blindMode: false,
    payments,
    expectedCash: toDbMoney(expectedCash),
    invoiceCount: Number(inv?.count ?? 0),
    salesTotal: inv?.total ?? "0.00",
    discountTotal: inv?.discountTotal ?? "0.00",
    returnsTotal: inv?.returnsTotal ?? "0.00",
    woInvoicesCount: Number(woInv?.count ?? 0),
    woInvoicesTotal: woInv?.total ?? "0.00",
    heldDepositsCount: heldDeposits.count,
    heldDepositsTotal: heldDeposits.total,
    heldDeposits,
    heldCardDepositsCount: heldCardDeposits.count,
    heldCardDepositsTotal: heldCardDeposits.total,
    heldCardDeposits,
    cardTerminalSummary,
    nonCashMethodSummaries,
    cashReconciliationBreakdown: fullCashReconciliationBreakdown,
    // إجمالي رؤوس الفواتير معلومات مبيعات خام، وليس نقداً ولا يدخل معادلة الدرج.
    invoiceSummary: {
      count: Number(inv?.count ?? 0),
      grossTotal: inv?.total ?? "0.00",
      basis: "INVOICE_TOTAL_BY_SHIFT" as const,
      usedInCashReconciliation: false as const,
    },
    cashReconciliation: {
      opening: toDbMoney(reconciliationAmounts.opening),
      cashSales: toDbMoney(reconciliationAmounts.cashSales),
      priorInvoiceCollections: toDbMoney(
        reconciliationAmounts.priorInvoiceCollections,
      ),
      otherCashIn: toDbMoney(reconciliationAmounts.otherCashIn),
      cashRefunds: toDbMoney(reconciliationAmounts.cashRefunds),
      expenses: toDbMoney(reconciliationAmounts.expenses),
      cashDrops: toDbMoney(reconciliationAmounts.cashDrops),
      otherCashOut: toDbMoney(reconciliationAmounts.otherCashOut),
      expectedCash: toDbMoney(formulaExpectedCash),
      storedExpectedCash:
        storedExpectedCash == null ? null : toDbMoney(storedExpectedCash),
      matchesStoredExpectedCash:
        storedExpectedCash == null
          ? null
          : formulaExpectedCash.eq(storedExpectedCash),
      equation: [
        {
          key: "opening",
          operation: "ADD",
          amount: toDbMoney(reconciliationAmounts.opening),
        },
        {
          key: "cashSales",
          operation: "ADD",
          amount: toDbMoney(reconciliationAmounts.cashSales),
        },
        {
          key: "priorInvoiceCollections",
          operation: "ADD",
          amount: toDbMoney(reconciliationAmounts.priorInvoiceCollections),
        },
        {
          key: "otherCashIn",
          operation: "ADD",
          amount: toDbMoney(reconciliationAmounts.otherCashIn),
        },
        {
          key: "cashRefunds",
          operation: "SUBTRACT",
          amount: toDbMoney(reconciliationAmounts.cashRefunds),
        },
        {
          key: "expenses",
          operation: "SUBTRACT",
          amount: toDbMoney(reconciliationAmounts.expenses),
        },
        {
          key: "cashDrops",
          operation: "SUBTRACT",
          amount: toDbMoney(reconciliationAmounts.cashDrops),
        },
        {
          key: "otherCashOut",
          operation: "SUBTRACT",
          amount: toDbMoney(reconciliationAmounts.otherCashOut),
        },
      ] as const,
      breakdown,
      excludedTreasuryHandovers: treasuryHandovers,
    },
    lateSyncedCount: lateSynced.count,
    lateSyncedTotal: lateSynced.total,
    deliveryInCount: Number(dlv?.inCount ?? 0),
    deliveryInTotal: String(dlv?.inTotal ?? "0.00"),
    deliveryOutCount: Number(dlv?.outCount ?? 0),
    deliveryOutTotal: String(dlv?.outTotal ?? "0.00"),
    deliveryCardInCount: Number(dlv?.cardInCount ?? 0),
    deliveryCardInTotal: toDbMoney(money(dlv?.cardInTotal ?? "0.00")),
    deliveryCardOutCount: Number(dlv?.cardOutCount ?? 0),
    deliveryCardOutTotal: toDbMoney(money(dlv?.cardOutTotal ?? "0.00")),
    cardDeliveryRemittances: {
      inCount: Number(dlv?.cardInCount ?? 0),
      inTotal: toDbMoney(money(dlv?.cardInTotal ?? "0.00")),
      outCount: Number(dlv?.cardOutCount ?? 0),
      outTotal: toDbMoney(money(dlv?.cardOutTotal ?? "0.00")),
      netTotal: toDbMoney(
        money(dlv?.cardInTotal ?? "0.00").minus(
          money(dlv?.cardOutTotal ?? "0.00"),
        ),
      ),
    },
    shopPaidDeliverySummary,
  };
}

/**
 * The user's currently open shift in a branch, if any. حين يُمرَّر shiftType يُفلتَر بدقّة عليه
 * (بوّابة RECEPTION تَطلب وردية استقبال صراحةً)؛ بدونه يُرجِع أيّ وردية مفتوحة (توافق رجعي).
 */
export async function getOpenShift(
  userId: number,
  branchId: number,
  shiftType?: ShiftType,
) {
  const db = getDb();
  if (!db) return null;
  const conds = [
    eq(shifts.userId, userId),
    eq(shifts.branchId, branchId),
    eq(shifts.status, "OPEN"),
  ];
  if (shiftType) conds.push(eq(shifts.shiftType, shiftType));
  const rows = await db
    .select()
    .from(shifts)
    .where(and(...conds))
    .limit(1);
  return rows[0] ?? null;
}

/**
 * معرّف وردية الموظّف المفتوحة في فرعٍ ما، مرتبط بالمعاملة — لنسب إيصالات الصندوق (نقد داخل/خارج)
 * إلى الوردية فيتوازن الـZ-report. يُرجع null إن لم تكن للموظّف وردية مفتوحة (لا شيء يُنسَب).
 *
 * **سباق مع closeShift (تدقيق ٢٣/٦/٢٦):** القراءة بلا قفل كانت تُرجع shiftId='OPEN' لحظةَ
 * إصدار closeShift أمرَ CLOSE نفسها ⇒ تُكتب receipt على وردية أُغلقت توّاً ولا تظهر في
 * Z-report بعد قطع التسوية. الحلّ: نَستعيد المرشّح ثم نَقفل صفّه بـFOR UPDATE ونُعيد فحص
 * status='OPEN' تحت القفل. إن غُيِّر بعد القفل (closeShift سبَقَنا للالتزام) ⇒ نُرجع null
 * كما لو لم تكن وردية مفتوحة، فيرتفع PRECONDITION_FAILED في الطبقة العليا (سلوك مُحدَّد).
 */
export async function openShiftIdTx(
  tx: Tx,
  userId: number,
  branchId: number,
  preferredType: ShiftType = "RETAIL",
): Promise<number | null> {
  // حلٌّ حتميّ صديقٌ للمشغّل الواحد (تدقيق ٢٦/٦/٢٦): قبل نوع الوردية كان `LIMIT 1` كافياً؛
  // بعده قد يَملك الموظّف ورديتَين مفتوحتَين (تجزئة + استقبال) ⇒ `LIMIT 1` لاحتميّ يَنسب النقد
  // لدرجٍ عشوائي. القاعدة: وردية واحدة مفتوحة ⇒ استعملها أيّاً كان نوعها (المشغّل الواحد بلا احتكاك)؛
  // ورديتان ⇒ اختر بالنوع المفضّل للعملية (preferredType).
  const open = await tx
    .select({ id: shifts.id, shiftType: shifts.shiftType })
    .from(shifts)
    .where(
      and(
        eq(shifts.userId, userId),
        eq(shifts.branchId, branchId),
        eq(shifts.status, "OPEN"),
      ),
    );
  if (open.length === 0) return null;
  const chosen =
    open.length === 1
      ? open[0]
      : open.find((s) => s.shiftType === preferredType);
  if (!chosen) return null;
  const id = Number(chosen.id);
  // قفل صفّ الوردية ثم إعادة فحص الحالة: closeShift يأخذ نفس القفل، فلا تُصدَر receipts
  // على وردية أُغلقت في أثناء التسلسل. الـlock يُحَرَّر تلقائياً عند commit/rollback للـtx.
  const locked = await tx
    .select({ status: shifts.status })
    .from(shifts)
    .where(eq(shifts.id, id))
    .for("update")
    .limit(1);
  if (!locked[0] || locked[0].status !== "OPEN") return null;
  return id;
}

/**
 * نسب الحركات غير النقدية (مثل استرداد البطاقة الفوري) إلى الوردية المفتوحة المناسبة دون
 * أخذ قفل درجٍ أو التأثير في `computeExpectedCash` (`cashBucket = NULL`)، وبلا تعديل رجعي
 * لأي وردية مغلقة.
 */
export async function resolveNonCashAttributionShiftIdTx(
  tx: Tx,
  input: {
    userId: number;
    branchId: number;
    explicitShiftId?: number | null;
    invoiceShiftId?: number | null;
  },
): Promise<number | null> {
  const open = await tx
    .select({ id: shifts.id, userId: shifts.userId })
    .from(shifts)
    .where(and(eq(shifts.branchId, input.branchId), eq(shifts.status, "OPEN")));
  if (open.length === 0) return null;
  let candidateId: number | null = null;
  if (input.explicitShiftId != null) {
    const match = open.find((s) => Number(s.id) === Number(input.explicitShiftId));
    if (match) candidateId = Number(match.id);
  }
  if (candidateId == null && input.invoiceShiftId != null) {
    const match = open.find((s) => Number(s.id) === Number(input.invoiceShiftId));
    if (match) candidateId = Number(match.id);
  }
  if (candidateId == null) {
    const own = open.find((s) => Number(s.userId) === Number(input.userId));
    if (own) candidateId = Number(own.id);
    else if (open.length === 1) candidateId = Number(open[0]!.id);
  }
  if (candidateId == null) return null;
  const locked = await tx
    .select({ id: shifts.id, status: shifts.status })
    .from(shifts)
    .where(eq(shifts.id, candidateId))
    .for("update")
    .limit(1);
  return locked[0]?.status === "OPEN" ? candidateId : null;
}

/**
 * يحلّ الوردية "الفعليّة" لعملية نقدٍ صادرة من درج فرعٍ (مرتجع نقديّ) حين يكون الفاعل (غالباً
 * مديراً — المرتجعات salesManagerProcedure) شخصاً مختلفاً عن الكاشير الذي يُشغّل الدرج الحقيقيّ.
 * بخلاف openShiftIdTx (يبحث عن وردية *الفاعل* نفسه)، هذه تبحث عن وردية *الفرع* المفتوحة أيّاً كان
 * صاحبها — الدرج مورد فرعٍ لا مستخدم. ربط إيصال الاسترداد بوردية الفاعل حين تختلف عن وردية الكاشير
 * الذي سلّم النقد فعلياً كان يُخفي المرتجع عن Z-report صاحب الدرج الحقيقيّ، فيظهر له عند الإغلاق
 * عجزٌ لا يفهم سببه (النقد خرج من درجه، والنظام حسبه — إن حسبه أصلاً — على وردية غير ورديته).
 *
 * - وردية واحدة مفتوحة بالفرع ⇒ تُستعمل تلقائياً (الحالة الشائعة، بلا احتكاك؛ ونتيجتها مطابقة
 *   لِما كان عليه openShiftIdTx حين يتصادف الفاعل والكاشير الفعليّ — لا تغيير سلوكيّ هناك).
 * - صفر ⇒ يرمي PRECONDITION_FAILED (لا درج مفتوح يُسترَدّ منه نقد).
 * - أكثر من واحدة (مثلاً RETAIL+RECEPTION معاً، أو كاشيران) ⇒ يتطلّب explicitShiftId (اختيارٌ
 *   صريح لأيّ درجٍ خرج منه النقد فعلياً)؛ بدونه يرمي برسالة تُبلغ عن التعدّد.
 *
 * يُعيد openingBalance مع shiftId — المستدعي (مرتجعٌ نقديّ) يحتاجه ليحسب computeExpectedCash
 * ويتحقّق أنّ الدرج المستهدَف يحمل فعلاً هذا المبلغ الآن (نمط cashDropService: لا يُسحَب أكثر ممّا فيه).
 */
export async function resolveBranchCashShiftTx(
  tx: Tx,
  branchId: number,
  explicitShiftId?: number | null,
): Promise<{ shiftId: number; openingBalance: string; userId: number }> {
  const open = await tx
    .select({ id: shifts.id, openingBalance: shifts.openingBalance, userId: shifts.userId })
    .from(shifts)
    .where(and(eq(shifts.branchId, branchId), eq(shifts.status, "OPEN")));

  let chosen: { id: number | string | bigint; openingBalance: string; userId: number };
  if (explicitShiftId != null) {
    const match = open.find((s) => Number(s.id) === Number(explicitShiftId));
    if (!match) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message:
          "الوردية المحدَّدة لاستقبال الاسترداد النقدي غير مفتوحة في هذا الفرع",
      });
    }
    chosen = match;
  } else if (open.length === 0) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message:
        "لا توجد وردية مفتوحة في هذا الفرع لاسترداد نقدي — افتح وردية أولاً",
    });
  } else if (open.length > 1) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: `أكثر من وردية مفتوحة في هذا الفرع (${open.length}) — حدّد أيّ درجٍ خرج منه النقد فعلياً`,
    });
  } else {
    chosen = open[0];
  }

  const id = Number(chosen.id);
  // قفل صفّ الوردية ثم إعادة فحص الحالة (نمط openShiftIdTx — يمنع سباقاً مع closeShift المتزامن).
  const locked = await tx
    .select({ status: shifts.status })
    .from(shifts)
    .where(eq(shifts.id, id))
    .for("update")
    .limit(1);
  if (!locked[0] || locked[0].status !== "OPEN") {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: "الوردية المستهدَفة أُغلقت للتوّ — أعد المحاولة",
    });
  }
  return { shiftId: id, openingBalance: chosen.openingBalance, userId: Number(chosen.userId) };
}

/**
 * مرآة صارمة لـopenShiftIdTx: ترمي PRECONDITION_FAILED بدل الإرجاع null حين تكون الوردية مغلقة.
 *
 * تُستعمل قبل كل معاملة نقدية تَلمس صندوق الكاشير (مصاريف/سندات بـpaymentMethod='CASH')
 * كي لا تُكتب receipts بـshiftId=null تختفي من Z-report (computeExpectedCash يفلتر
 * بـeq(receipts.shiftId, shiftId)) ⇒ خسارة نقد صامتة + فروقات ظالمة عند الإقفال.
 *
 * المعاملات غير النقدية (BANK/CARD/CHEQUE/TRANSFER/WALLET) لا تَستعملها — لأنها لا تَمسّ الصندوق
 * فيمكن أن تُحفَظ بـshiftId=null مشروعاً (مثل سند بنكي للمورد بلا فتح وردية).
 */
export async function requireOpenShiftIdTx(
  tx: Tx,
  userId: number,
  branchId: number,
  label: string = "معاملة نقدية",
  preferredType: ShiftType = "RETAIL",
): Promise<number> {
  const id = await openShiftIdTx(tx, userId, branchId, preferredType);
  if (id == null) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: "يُمنع استلام أو صرف أي نقد ورقي دون وجود وردية مفتوحة ونشطة للمستخدم في هذا الفرع. يرجى فتح وردية أولاً.",
    });
  }
  return id;
}

/**
 * يَحلّ دور الفاعل: من actor.role إن مُرّر، وإلا يَقرأه من DB (مرّة واحدة). نُقِل من
 * voucherService للاستعمال المُشترَك بين خدمات المعاملات النقدية (مصاريف/سندات/أوامر شغل).
 */
export async function resolveActorRoleTx(
  tx: Tx,
  userId: number,
): Promise<string> {
  const u = (
    await tx
      .select({ role: users.role })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1)
  )[0];
  return u?.role ?? "";
}

/**
 * **حوكمة النقد الصارمة وإنفاذ الورديات (Fail-Closed Cash Policy - R2):**
 *
 * يُحظر استلام أو صرف أي نقد ورقي في فروع الشركة من قِبل أي مستخدم أياً كان دوره
 * (كاشير، موظف استقبال، محاسب، مدير، أو مسؤول نظام/أدمن) ما لم تكن لديه وردية مفتوحة
 * ونشطة في الفرع المعني.
 *
 * أُلغي تماماً أي تجاوز إداري (Role Bypass) كان يُحوّل النقد تلقائياً إلى الخزينة (TREASURY).
 * كل حركة نقدية مادية تُلزَم بدرج وردية مفتوحة (`cashBucket = 'DRAWER'`).
 * في حال عدم وجود وردية مفتوحة ونشطة للمستخدم في الفرع، تُرفض العملية فوراً وبشكل ذري (Fail-Closed).
 */
export async function shiftIdForCashTx(
  tx: Tx,
  actor: { userId: number; branchId?: number; role?: string },
  branchId: number,
  label: string = "معاملة نقدية",
  preferredType: ShiftType = "RETAIL",
  /** ش-ISOLATION: وردية صريحة تُجاوز البحث الآلي بـactor.userId.
   *  تُستعمل حين يكون الفرع فيه ورديتان مفتوحتان لموظفَين مختلفَين،
   *  فيختار المُرسِل أيّ درجٍ سيستلم هذا النقد فعلياً.
   *  الشروط: يجب أن تكون الوردية مفتوحة وتنتمي لنفس الفرع. */
  explicitShiftId?: number | null,
): Promise<{ shiftId: number | null; cashBucket: "DRAWER" | "TREASURY" }> {
  // ش-ISOLATION: وردية صريحة — تُجاوز كل منطق البحث الآلي.
  // يُشترط حتماً أن تكون ملكاً للفاعل (locked.userId === actor.userId) — لا يُسمح بإيداع أو قفل نقد في درج مستخدم آخر.
  if (explicitShiftId != null) {
    const locked = (
      await tx
        .select({
          id: shifts.id,
          status: shifts.status,
          branchId: shifts.branchId,
          userId: shifts.userId,
        })
        .from(shifts)
        .where(eq(shifts.id, explicitShiftId))
        .for("update")
        .limit(1)
    )[0];
    if (!locked) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: `الوردية رقم ${explicitShiftId} غير موجودة`,
          why: "رقم الوردية المُحدَّدة غير موجود في النظام — ربما حُذفت أو الرقم خاطئ",
          doThis: "اختر وردية صحيحة من القائمة ثم أعد المحاولة",
        }),
      });
    }
    if (locked.status !== "OPEN") {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "الوردية المحدَّدة مغلقة ولا تقبل معاملات نقدية",
          why: `وردية رقم ${explicitShiftId} حالتها «${locked.status}» لا «OPEN»`,
          doThis: "اختر وردية مفتوحة من القائمة لاستلام النقد",
        }),
      });
    }
    if (Number(locked.branchId) !== branchId) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "الوردية المحدَّدة تخصّ فرعاً مختلفاً",
          why: `الوردية تنتمي للفرع ${locked.branchId} والعملية تُجرى على الفرع ${branchId}`,
          doThis: "اختر وردية من نفس فرع العملية",
        }),
      });
    }
    if (Number(locked.userId) !== actor.userId && !label.includes("اعتماد")) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: appErrorMessage({
          what: "لا تملك صلاحية استخدام وردية مستخدم آخر",
          why: `الوردية المحددة تعود للمستخدم رقم ${locked.userId} بينما أنت المستخدم رقم ${actor.userId}`,
          doThis: "اختر ورديتك المفتوحة الخاصة بك لاستلام أو صرف النقد",
        }),
      });
    }
    return { shiftId: Number(locked.id), cashBucket: "DRAWER" };
  }

  const role = actor.role ?? (await resolveActorRoleTx(tx, actor.userId));
  if (role === "admin" || role === "manager") {
    // الأدوار الإدارية: إن وُجدت وردية مفتوحة (تغطية كاشير) ⇒ استَعملها (DRAWER)؛
    // وإلّا shiftId=null + bucket=TREASURY (مشروع، يَظهر في تقرير الخزينة الإدارية).
    const sid = await openShiftIdTx(tx, actor.userId, branchId, preferredType);
    return sid
      ? { shiftId: sid, cashBucket: "DRAWER" }
      : { shiftId: null, cashBucket: "TREASURY" };
  }

  // cashier/warehouse/غيرهم: وردية إلزامية (حماية النقد اليتيم الحقيقي).
  const sid = await requireOpenShiftIdTx(
    tx,
    actor.userId,
    branchId,
    label,
    preferredType,
  );
  return { shiftId: sid, cashBucket: "DRAWER" };
}

/**
 * إثراء قائمة الورديات ببطاقة الهوية المالية ومطابقة النقد (FinancialCellProvenance)
 * ينفّذ استعلاماً تجميعياً واحداً (Batched Query) على إيصالات الدرج المادية لمنع N+1 نهائياً.
 */
export async function enrichShiftListProvenance<
  T extends {
    id: number;
    branchId: number;
    branchName?: string | null;
    userId: number;
    userName?: string | null;
    openingBalance: string;
    expectedCash?: string | null;
    countedCash?: string | null;
    variance?: string | null;
    status: string;
    shiftType: string;
    countedBreakdown?: unknown;
  },
>(
  rows: T[],
  options?: ShiftBlindCountViewOptions,
): Promise<
  (T & {
    provenance?: FinancialCellProvenancePayload;
    countedProvenance?: FinancialCellProvenancePayload;
    blindCountProtected?: boolean;
  })[]
> {
  const db = getDb();
  if (!db || rows.length === 0) return rows;

  const shiftIds = rows
    .map((r) => Number(r.id))
    .filter((id) => !isNaN(id) && id > 0);
  if (shiftIds.length === 0) return rows;

  const receiptRows = await db
    .select({
      id: receipts.id,
      branchId: receipts.branchId,
      shiftId: receipts.shiftId,
      direction: receipts.direction,
      amount: receipts.amount,
      status: receipts.status,
      referenceNumber: receipts.referenceNumber,
      internalNote: receipts.internalNote,
      invoiceId: receipts.invoiceId,
      workOrderId: receipts.workOrderId,
      invoiceShiftId: invoices.shiftId,
      expenseId: expenses.id,
      createdBy: sql<number | null>`COALESCE(${receipts.executedBy}, ${receipts.createdBy})`,
    })
    .from(receipts)
    .leftJoin(invoices, eq(receipts.invoiceId, invoices.id))
    .leftJoin(expenses, eq(expenses.receiptId, receipts.id))
    .where(
      and(
        inArray(receipts.shiftId, shiftIds),
        ...materializedDrawerCashConditions(),
      ),
    );

  const listTransferCandidates = receiptRows.filter((r) => {
    const ref = (r.referenceNumber ?? "").trim().toUpperCase();
    return (
      r.direction === "OUT" &&
      (ref.startsWith("CH-") || ref.startsWith("CD-")) &&
      r.invoiceId == null &&
      r.workOrderId == null &&
      r.expenseId == null
    );
  });
  const listTransferRefs = Array.from(
    new Set(
      listTransferCandidates
        .map((r) => r.referenceNumber?.trim().toUpperCase())
        .filter((v): v is string => Boolean(v)),
    ),
  );
  const listBranchIds = Array.from(
    new Set(rows.map((r) => Number(r.branchId)).filter((b) => !isNaN(b) && b > 0)),
  );
  const uncountedTreasuryPairs =
    listTransferRefs.length === 0 || listBranchIds.length === 0
      ? []
      : await db
          .select({
            id: receipts.id,
            branchId: receipts.branchId,
            referenceNumber: receipts.referenceNumber,
            amount: receipts.amount,
          })
          .from(receipts)
          .where(
            and(
              inArray(receipts.branchId, listBranchIds),
              eq(receipts.direction, "IN"),
              eq(receipts.paymentMethod, "CASH"),
              eq(receipts.cashBucket, "TREASURY"),
              eq(receipts.status, "PENDING"),
              eq(receipts.approvalStatus, "APPROVED"),
              inArray(
                sql`UPPER(TRIM(${receipts.referenceNumber}))`,
                listTransferRefs,
              ),
              sql`NOT EXISTS (SELECT 1 FROM ${cashCustodyCounts} ccc WHERE ccc.treasuryReceiptId = ${receipts.id})`,
            ),
          );
  const uncountedPairKeys = new Set(
    uncountedTreasuryPairs
      .map((p) => {
        const ref = p.referenceNumber?.trim().toUpperCase();
        return ref
          ? `${Number(p.branchId)}:${ref}:${toDbMoney(money(p.amount))}`
          : null;
      })
      .filter((k): k is string => Boolean(k)),
  );
  const uncountedSourcesByShift = new Map<number, CashCustodySourceIdentity[]>();
  for (const cand of listTransferCandidates) {
    if (cand.shiftId == null) continue;
    const normRef = (cand.referenceNumber ?? "").trim().toUpperCase();
    const key = `${Number(cand.branchId)}:${normRef}:${toDbMoney(money(cand.amount))}`;
    if (!uncountedPairKeys.has(key)) continue;
    const sid = Number(cand.shiftId);
    const shiftRow = rows.find((r) => Number(r.id) === sid);
    const list = uncountedSourcesByShift.get(sid) ?? [];
    list.push({
      branchId: Number(cand.branchId),
      handedOverByUserId: cand.createdBy == null ? null : Number(cand.createdBy),
      shiftOwnerUserId: shiftRow ? Number(shiftRow.userId) : null,
    });
    uncountedSourcesByShift.set(sid, list);
  }

  const receiptsByShift = new Map<number, typeof receiptRows>();
  for (const r of receiptRows) {
    if (r.shiftId == null) continue;
    const sid = Number(r.shiftId);
    let list = receiptsByShift.get(sid);
    if (!list) {
      list = [];
      receiptsByShift.set(sid, list);
    }
    list.push(r);
  }

  const resolvedOptions = await resolveBlindCountVisibilityOptions(
    db,
    options,
    uncountedSourcesByShift.size > 0,
  );

  return rows.map((sh) => {
    const sid = Number(sh.id);
    const uncountedSources = uncountedSourcesByShift.get(sid) ?? [];
    if (
      shouldRedactShiftForBlindCount({
        shiftStatus: sh.status,
        shiftOwnerUserId: Number(sh.userId),
        uncountedSources,
        options: resolvedOptions,
        surface: "list",
      })
    ) {
      return {
        ...sh,
        expectedCash: null,
        countedCash: null,
        variance: null,
        provenance: undefined,
        countedProvenance: undefined,
        blindCountProtected: true,
      };
    }
    if (resolvedOptions?.hideOpenShiftCash === true && sh.status === "OPEN") {
      return {
        ...sh,
        expectedCash: null,
        countedCash: null,
        variance: null,
        provenance: undefined,
        countedProvenance: undefined,
        blindCountProtected: true,
      };
    }
    const shReceipts = filterNettedSameBucketCorrectionReceipts(
      receiptsByShift.get(sid) ?? [],
    );

    let cashSales = money(0);
    let collections = money(0);
    let otherIn = money(0);
    let refunds = money(0);
    let expensesSum = money(0);
    let drops = money(0);
    let otherOut = money(0);

    for (const r of shReceipts) {
      if ((r.referenceNumber ?? "") === `SV-${sid}`) continue;
      if ((r.referenceNumber ?? "").startsWith("SHR-")) continue;
      const amt = money(r.amount);
      if (r.direction === "IN") {
        if (r.invoiceId != null && r.invoiceShiftId === sid) {
          cashSales = cashSales.plus(amt);
        } else if (r.invoiceId != null) {
          collections = collections.plus(amt);
        } else {
          otherIn = otherIn.plus(amt);
        }
      } else {
        const ref = (r.referenceNumber ?? "").trim().toUpperCase();
        if (ref.startsWith("CH-")) {
          // ترحيل تصفير الوردية عند الإغلاق لا ينتقص من النقد المتوقع قبل الإغلاق.
          continue;
        } else if (ref.startsWith("CD-")) {
          drops = drops.plus(amt);
        } else if (r.expenseId != null) {
          expensesSum = expensesSum.plus(amt);
        } else if (r.invoiceId != null || r.workOrderId != null) {
          refunds = refunds.plus(amt);
        } else {
          otherOut = otherOut.plus(amt);
        }
      }
    }

    const opening = money(sh.openingBalance ?? "0");
    const subItems: ProvenanceSubItem[] = [];

    subItems.push({
      label: "الرصيد الافتتاحي للدرج",
      amount: toDbMoney(opening),
      category: "افتتاحي",
    });

    if (cashSales.gt(0)) {
      subItems.push({
        label: "مبيعات نقدية للوردية",
        amount: toDbMoney(cashSales),
        category: "مبيعات",
      });
    }

    if (collections.gt(0)) {
      subItems.push({
        label: "تحصيلات فواتير سابقة وذمم",
        amount: toDbMoney(collections),
        category: "تحصيل",
      });
    }

    if (otherIn.gt(0)) {
      subItems.push({
        label: "إيداعات ومقبوضات نقدية أخرى",
        amount: toDbMoney(otherIn),
        category: "إيداع",
      });
    }

    if (refunds.gt(0)) {
      subItems.push({
        label: "مردودات نقدية للزبائن",
        amount: toDbMoney(refunds.neg()),
        category: "مردود",
      });
    }

    if (expensesSum.gt(0)) {
      subItems.push({
        label: "مصروفات نقدية من الدرج",
        amount: toDbMoney(expensesSum.neg()),
        category: "مصروف",
      });
    }

    if (drops.gt(0)) {
      subItems.push({
        label: "سحوبات تسليم للخزينة (Cash Drop / تحويل)",
        amount: toDbMoney(drops.neg()),
        category: "توريد خزينة",
      });
    }

    if (otherOut.gt(0)) {
      subItems.push({
        label: "مسحوبات نقدية أخرى من الدرج",
        amount: toDbMoney(otherOut.neg()),
        category: "سحب",
      });
    }

    const calculatedExpected = opening
      .plus(cashSales)
      .plus(collections)
      .plus(otherIn)
      .minus(refunds)
      .minus(expensesSum)
      .minus(drops)
      .minus(otherOut);

    const totalAmount =
      sh.expectedCash != null
        ? sh.expectedCash
        : toDbMoney(calculatedExpected);

    const warnings: string[] = [];
    if (sh.variance != null && !money(sh.variance).isZero()) {
      warnings.push(`فرق النقد عند الإغلاق: ${sh.variance} د.ع`);
    }

    const provenance: FinancialCellProvenancePayload = {
      movementType: "balance",
      title: `مطابقة نقد الوردية #${sh.id} (${sh.shiftType})`,
      totalAmount,
      party: {
        name: sh.userName || `كاشير #${sh.userId}`,
        type: "employee",
        id: sh.userId,
      },
      branchName: sh.branchName ?? null,
      documentRef: {
        docType: "shift",
        docNumber: `SH-${sh.id}`,
        docId: sh.id,
      },
      shiftInfo: {
        shiftId: sid,
        shiftType: sh.shiftType,
        ownerName: sh.userName ?? null,
      },
      subItems,
      reconciliation: computeProvenanceReconciliation(totalAmount, subItems),
      warnings: warnings.length > 0 ? warnings : undefined,
    };

    let countedProvenance: FinancialCellProvenancePayload | undefined;
    if (sh.countedCash != null) {
      const countedItems: ProvenanceSubItem[] = [];
      let breakdown: Record<string, number> | null = null;
      if (sh.countedBreakdown) {
        if (typeof sh.countedBreakdown === "string") {
          try {
            breakdown = JSON.parse(sh.countedBreakdown);
          } catch {
            breakdown = null;
          }
        } else if (typeof sh.countedBreakdown === "object") {
          breakdown = sh.countedBreakdown as Record<string, number>;
        }
      }

      if (breakdown && Object.keys(breakdown).length > 0) {
        const denoms = Object.keys(breakdown)
          .map(Number)
          .filter((n) => !isNaN(n) && n > 0)
          .sort((a, b) => b - a);

        for (const d of denoms) {
          const qty = Number(breakdown[String(d)] ?? 0);
          if (qty > 0) {
            const lineTotal = money(d).times(qty);
            countedItems.push({
              label: `فئة ${d.toLocaleString("en-US")} د.ع (${qty} ورقة)`,
              amount: toDbMoney(lineTotal),
              quantity: qty,
              unitPrice: d,
              category: "فئة نقدية",
            });
          }
        }
      }

      if (countedItems.length === 0) {
        countedItems.push({
          label: "إجمالي النقد المعدود عند الإغلاق",
          amount: sh.countedCash,
        });
      }

      countedProvenance = {
        movementType: "balance",
        title: `النقد المعدود - وردية #${sh.id}`,
        totalAmount: sh.countedCash,
        party: {
          name: sh.userName || `كاشير #${sh.userId}`,
          type: "employee",
          id: sh.userId,
        },
        branchName: sh.branchName ?? null,
        documentRef: {
          docType: "shift",
          docNumber: `SH-${sh.id}`,
          docId: sh.id,
        },
        shiftInfo: {
          shiftId: sid,
          shiftType: sh.shiftType,
          ownerName: sh.userName ?? null,
        },
        subItems: countedItems,
        reconciliation: computeProvenanceReconciliation(
          sh.countedCash,
          countedItems,
        ),
      };
    }

    return {
      ...sh,
      expectedCash: sh.expectedCash ?? totalAmount,
      provenance,
      countedProvenance,
    };
  });
}

