import { and, desc, eq } from "drizzle-orm";
import { TRPCError } from "@trpc/server";
import { appErrorMessage } from "@shared/errors";
import { fullEmployeeName } from "@shared/hr";
import {
  inboundPaymentRejectionMessage,
  isInboundPaymentMethodEnabled,
} from "@shared/inboundPaymentPolicy";
import {
  isExpenseWithinCap,
  isPaymentVoucherWithinCap,
} from "@shared/atomicPermissions";
import {
  employeeSpotBonuses,
  employees,
  payrollRuns,
  receipts,
  shifts,
} from "../../drizzle/schema";
import { getDb, type Tx } from "../db";
import { withTx, type MaybeScopedActor } from "./tx";
import { money, round2, toDbMoney } from "./money";
import { extractInsertId } from "../lib/insertId";
import { openShiftIdTx } from "./shiftService";
import { postEntry } from "./ledgerService";
import {
  createPostingIntent,
  signedPostingLines,
  type PostingSourceComponents,
} from "./accounting/postingEngine";
import { lockCashSourceForUpdate } from "./cash/cashAvailability";
import { logAuditTx } from "./auditService";
import {
  checkIdempotency,
  idempotencyHash,
  recordIdempotencyKey,
} from "./idempotency";
import { isRolloutOn } from "../config/rolloutFlags";
import { planApproval } from "./approval/ownerGate";
import { loadCurrentOperationalAuthorityTx } from "./authorization/currentOperationalAuthority";
import { baghdadToday, todayUtcDate } from "./businessDay";
import {
  notifyForeignShiftOwnerIfApplicableTx,
  resolveEmployeeMoneyRailTx,
  type EmployeeMoneyPaymentMethod,
  type ResolvedEmployeeMoneyRail,
} from "./hr/employeeMoneyRail";
import {
  assertHrBranch,
  lockHrEmployeeTx,
  resolveHrActorTx,
} from "./hr/resourceScope";
import {
  assertMakerCheckerOrOwner,
  assertNotSelfBeneficiary,
  resolveSelfDealingActorTx,
} from "./hr/selfDealingGuard";
import { lockBranchMonthCloseGate } from "./reports/monthCloseGate";
import {
  prelockDraftPayrollRunsForEmployeeTx,
  recomputeDraftPayrollItemTx,
} from "./payroll/recomputeDraftItem";
import { computeSignature, nextVoucherNumber } from "./voucher/helpers";

export const SPOT_BONUS_REFERENCE_PREFIX = "EMP-BONUS:" as const;
export const SPOT_BONUS_RETURN_REFERENCE_PREFIX = "EMP-BONUS-RETURN:" as const;

export function isSpotBonusSystemReference(
  reference: string | null | undefined,
): boolean {
  return (
    typeof reference === "string" &&
    (reference.startsWith(SPOT_BONUS_REFERENCE_PREFIX) ||
      reference.startsWith(SPOT_BONUS_RETURN_REFERENCE_PREFIX))
  );
}

function requireDb() {
  const db = getDb();
  if (!db) throw new Error("DATABASE_URL not set");
  return db;
}

function isNowaitSourceConflict(error: unknown): boolean {
  let current: unknown = error;
  for (
    let depth = 0;
    depth < 5 && current && typeof current === "object";
    depth += 1
  ) {
    const value = current as {
      code?: unknown;
      errno?: unknown;
      cause?: unknown;
    };
    if (value.code === "ER_LOCK_NOWAIT" || Number(value.errno) === 3572)
      return true;
    current = value.cause;
  }
  return false;
}

async function currentSpotBonusSourceLock<T>(lock: PromiseLike<T>): Promise<T> {
  try {
    return await lock;
  } catch (error) {
    if (!isNowaitSourceConflict(error)) throw error;
    throw new TRPCError({
      code: "CONFLICT",
      message: appErrorMessage({
        what: "لم يكتمل اعتماد المكافأة",
        why: "هناك عملية رواتب أخرى تثبّت حالياً مسيّر الشهر أو سجل المكافأة نفسه",
        doThis:
          "انتظر اكتمال العملية الجارية، حدّث بطاقة الموظف، ثم أعد المحاولة",
      }),
    });
  }
}

export type SpotBonusDisbursementType = "CASH_TREASURY" | "PAYROLL_ADDITION";
export type SpotBonusStatus =
  | "DRAFT"
  | "APPROVED"
  | "PAID"
  | "CANCELLED"
  | "PENDING_APPROVAL";

export type SpotBonusPaymentMethod = EmployeeMoneyPaymentMethod;

export interface CreateSpotBonusInput {
  employeeId: number;
  branchId?: number | null;
  amount: string | number;
  reason: string;
  decisionNumber?: string | null;
  disbursementType?: SpotBonusDisbursementType;
  /** Default true for PAYROLL_ADDITION (1-step atomic APPROVED + draft sync); false keeps legacy DRAFT. */
  autoApprove?: boolean;
  /** When true (or when rail fields are supplied on CASH_TREASURY), executes 1-step direct payout per Role Matrix §3.4. */
  executeNow?: boolean;
  paymentMethod?: SpotBonusPaymentMethod;
  cashBucket?: "TREASURY" | "DRAWER" | null;
  shiftId?: number | null;
  referenceNumber?: string | null;
  cardLastFour?: string | null;
  clientRequestId?: string | null;
}

function normalizeSpotBonusOutRailInput(
  input: {
    paymentMethod?: string | null;
    cashBucket?: "TREASURY" | "DRAWER" | string | null;
    shiftId?: number | null;
    referenceNumber?: string | null;
    cardLastFour?: string | null;
  },
  defaultCashBucket: "TREASURY" | "DRAWER",
): {
  paymentMethod: SpotBonusPaymentMethod;
  cashBucket: "TREASURY" | "DRAWER" | null;
  shiftId: number | null;
  referenceNumber: string | null;
  cardLastFour: string | null;
} {
  const rawMethod = input.paymentMethod ?? "CASH";
  if (!isInboundPaymentMethodEnabled(rawMethod)) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "طريقة صرف المكافأة غير مدعومة",
        why: inboundPaymentRejectionMessage(rawMethod),
        doThis:
          "استخدم النقد أو البطاقة أو التحويل المصرفي أو المحفظة الإلكترونية",
      }),
    });
  }
  const paymentMethod: SpotBonusPaymentMethod = rawMethod;
  if (paymentMethod !== "CASH") {
    const rawRef = input.referenceNumber?.trim() || null;
    const referenceNumber = rawRef ? rawRef.toUpperCase() : null;
    const rawLast4 = input.cardLastFour?.trim() || null;
    if (paymentMethod === "CARD") {
      if (rawLast4 != null && !/^\d{4}$/.test(rawLast4)) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: appErrorMessage({
            what: "بيانات البطاقة غير صالحة",
            why: "آخر أربعة أرقام للبطاقة يجب أن تتكون من 4 أرقام صحيحة",
            doThis: "أدخل آخر 4 أرقام من البطاقة بشكل صحيح",
          }),
        });
      }
      if (!rawLast4 && !referenceNumber) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: appErrorMessage({
            what: "مرجع حركة البطاقة مطلوب",
            why: "صرف المكافأة بالبطاقة يتطلب آخر 4 أرقام للبطاقة أو رقم مرجع العملية",
            doThis: "أدخل آخر 4 أرقام للبطاقة أو رقم المرجع الخارجي",
          }),
        });
      }
    } else if (!referenceNumber) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "مرجع العملية غير النقدية مطلوب",
          why:
            paymentMethod === "WALLET"
              ? "صرف المكافأة عبر المحفظة الإلكترونية يتطلب رقم مرجع العملية"
              : "صرف المكافأة عبر التحويل المصرفي يتطلب رقم الحوالة أو الإشعار",
          doThis: "أدخل رقم المرجع الخارجي ثم أعد المحاولة",
        }),
      });
    }
    return {
      paymentMethod,
      cashBucket: null,
      shiftId: null,
      referenceNumber,
      cardLastFour: paymentMethod === "CARD" ? rawLast4 : null,
    };
  }

  const rawBucket = input.cashBucket ?? defaultCashBucket;
  if (rawBucket !== "TREASURY" && rawBucket !== "DRAWER") {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "مصدر النقد غير صالح",
        why: "الصرف النقدي يتطلب تحديد الخزينة أو درج الوردية",
        doThis: "اختر «خزينة الفرع» أو «درج الكاشير»",
      }),
    });
  }
  if (rawBucket === "TREASURY" && input.shiftId != null) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "تعارض في مصدر النقد",
        why: "خزينة الفرع لا ترتبط بمعرّف وردية مفتوحة",
        doThis: "امسح اختيار الوردية عند استخدام الخزينة",
      }),
    });
  }
  return {
    paymentMethod: "CASH",
    cashBucket: rawBucket,
    shiftId: rawBucket === "DRAWER" ? (input.shiftId ?? null) : null,
    referenceNumber: null,
    cardLastFour: null,
  };
}

async function executeSpotBonusDirectPayoutTx(
  tx: Tx,
  params: {
    bonusId: number;
    branchId: number;
    actorUserId: number;
    empName: string;
    rail: ResolvedEmployeeMoneyRail;
  },
): Promise<{ receiptId: number }> {
  const { bonusId, branchId, actorUserId, empName, rail } = params;
  await rail.assertCashOutReadyTx(rail.amount);

  const sysRef = `${SPOT_BONUS_REFERENCE_PREFIX}${bonusId}`;
  const voucherNumber = await nextVoucherNumber(tx, "PAYMENT", branchId);
  const voucherDateYmd = todayUtcDate();
  const voucherDate = new Date(`${voucherDateYmd}T00:00:00.000Z`);
  const paidAt = new Date();
  const refSuffix = rail.referenceNumber
    ? ` · مرجع: ${rail.referenceNumber}`
    : rail.cardLastFour
      ? ` · بطاقة: *${rail.cardLastFour}`
      : "";

  const [receiptRes] = await tx.insert(receipts).values({
    branchId,
    shiftId: rail.shiftId,
    cashBucket: rail.cashBucket,
    direction: "OUT",
    amount: rail.amountDb,
    paymentMethod: rail.paymentMethod,
    referenceNumber: sysRef,
    cardLastFour: rail.cardLastFour,
    voucherNumber,
    voucherDate,
    status: "COMPLETED",
    approvalStatus: "APPROVED",
    approvedBy: actorUserId,
    approvedAt: paidAt,
    executedBy: actorUserId,
    executedAt: paidAt,
    createdBy: actorUserId,
    partyType: "OTHER",
    counterpartyName: empName,
    description: `صرف مكافاة استثنائية #${bonusId} — ${empName}${refSuffix}`.slice(
      0,
      255,
    ),
    internalNote: JSON.stringify({
      kind: "EMPLOYEE_SPOT_BONUS",
      bonusId,
      externalReference: rail.referenceNumber,
      cardLastFour: rail.cardLastFour,
    }),
  });
  const receiptId = extractInsertId(receiptRes);
  const signatureHash = computeSignature({
    id: receiptId,
    amount: rail.amountDb,
    partyType: "OTHER",
    partyId: null,
    paymentMethod: rail.paymentMethod,
    voucherDate: voucherDateYmd,
    voucherNumber,
    createdBy: actorUserId,
    approvedBy: actorUserId,
    branchId,
  });
  await tx
    .update(receipts)
    .set({ signatureHash })
    .where(eq(receipts.id, receiptId));

  const sourceComponents: PostingSourceComponents = {
    roleDebits: { SALARIES: rail.amount },
    roleCredits: { [rail.assetRole]: rail.amount },
  };
  const postingIntent = createPostingIntent(
    "PAYMENT_OUT_EXPENSE",
    "PAYMENT_OUT",
    signedPostingLines("SALARIES", rail.assetRole, rail.amount),
    sourceComponents,
  );

  await postEntry(tx, {
    entryType: "PAYMENT_OUT",
    branchId,
    receiptId,
    amount: rail.amount,
    paymentMethod: rail.paymentMethod,
    postingIntent,
    postingSourceComponents: sourceComponents,
    createdBy: actorUserId,
    notes: `EMPLOYEE_SPOT_BONUS_CASH: صرف مكافأة استثنائية #${bonusId}`,
    dedupeKey: `EMPLOYEE_SPOT_BONUS_CASH:${bonusId}`,
  });

  await tx
    .update(employeeSpotBonuses)
    .set({
      status: "PAID",
      voucherId: receiptId,
      paymentMethod: rail.paymentMethod,
      cashBucket: rail.cashBucket,
      shiftId: rail.shiftId,
      referenceNumber: rail.referenceNumber ?? sysRef,
      cardLastFour: rail.cardLastFour,
      paidAt,
    })
    .where(eq(employeeSpotBonuses.id, bonusId));

  await notifyForeignShiftOwnerIfApplicableTx(tx, rail, {
    actorUserId,
    entityType: "employeeSpotBonus",
    entityId: bonusId,
    occurrenceId: `spot-bonus-pay:${bonusId}:shift:${rail.shiftId ?? 0}`,
    eventKey: `hr.foreign_shift_cash:spot-bonus:${bonusId}`,
    summary: `صرف مكافأة فورية #${bonusId} — ${empName}`,
  });

  return { receiptId };
}

/**
 * منح مكافأة استثنائية فورية:
 * - عند `disbursementType = "PAYROLL_ADDITION"` (و`autoApprove !== false`): اعتماد ذري بخطوة واحدة (`APPROVED`)
 *   مع مزامنة فورية لمسودة مسيّر الشهر الجاري عبر `recomputeDraftPayrollItemTx`.
 * - عند `disbursementType = "CASH_TREASURY"` مع `executeNow = true` أو تمرير حقول قناة الدفع:
 *   تنفيذ وصرف ذري بخطوة واحدة (`PAID`) للمالك عبر جميع قنوات الدفع الـ 4، ولغير المالك من درج ورديته المفتوحة،
 *   أو تهيئة مكافأة معتمدة (`APPROVED`) لطابور صرف المالك بضغطة واحدة دون أي سندات `PENDING_APPROVAL` يتيمة.
 * - عند عدم تمرير `executeNow`/حقول الدفع على `CASH_TREASURY`: إنشاء مسودة `DRAFT` للتوافق مع مسار الخطوتين.
 */
export async function createSpotBonus(
  actor: MaybeScopedActor,
  input: CreateSpotBonusInput,
) {
  return withTx(async (tx) => {
    const amt = round2(money(input.amount));
    if (!amt.isFinite() || amt.lte(0)) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "مبلغ المكافأة غير صحيح",
          why: "يجب أن يكون مبلغ المكافأة أكبر من صفر",
          doThis: "أدخل مبلغ مكافأة صالح وموجب",
        }),
      });
    }
    const reason = input.reason?.trim() ?? "";
    if (!reason) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعذّر تسجيل المكافأة",
          why: "سبب المكافأة إلزامي",
          doThis: "أدخل سبباً واضحاً لمنح المكافأة",
        }),
      });
    }

    const [empPreview] = await tx
      .select({
        id: employees.id,
        branchId: employees.branchId,
      })
      .from(employees)
      .where(eq(employees.id, input.employeeId))
      .limit(1);
    if (!empPreview) {
      await resolveHrActorTx(tx, actor, "hrEnterprise.spotBonuses.create");
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "تعذّر تنفيذ إجراء الموظف",
          why: "الموظف المطلوب غير موجود في سجلات النظام",
          doThis: "تحقّق من معرّف الموظف وأعد المحاولة",
        }),
      });
    }

    const branchId = Number(empPreview.branchId ?? actor.branchId ?? 0);
    if (!Number.isInteger(branchId) || branchId <= 0) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعذّر تسجيل المكافأة",
          why: "الموظف غير مرتبط بفرع عمل محدد لصرف المكافأة من خزينته",
          doThis: "حدّد فرع عمل للموظف قبل إصدار المكافأة",
        }),
      });
    }
    if (
      input.branchId != null &&
      empPreview.branchId != null &&
      Number(input.branchId) !== Number(empPreview.branchId)
    ) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعارض في فرع الموظف",
          why: "الفرع المرسل لا يطابق فرع عمل الموظف المسجل",
          doThis: "حدّث الصفحة وأعد المحاولة",
        }),
      });
    }

    const disbursementType: SpotBonusDisbursementType =
      input.disbursementType ?? "CASH_TREASURY";
    const decisionNumber = input.decisionNumber?.trim() || null;
    const clientRequestId = input.clientRequestId?.trim() || null;

    // ── Path 1: PAYROLL_ADDITION (1-step atomic APPROVED + live draft payroll sync) ──
    if (disbursementType === "PAYROLL_ADDITION") {
      await lockBranchMonthCloseGate(tx, branchId);
      const currentActor = await resolveHrActorTx(
        tx,
        actor,
        "hrEnterprise.spotBonuses.create",
      );
      const verifiedSelf = await resolveSelfDealingActorTx(tx, actor);
      const emp = await lockHrEmployeeTx(
        tx,
        currentActor,
        input.employeeId,
        branchId,
      );
      if (emp.employmentStatus !== "active") {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: appErrorMessage({
            what: "تعذر تسجيل المكافاة الفورية",
            why: "الموظف ليس على راس العمل بحالة نشطة حاليا",
            doThis: "اختر موظفا نشطا قبل اصدار المكافاة",
          }),
        });
      }
      assertNotSelfBeneficiary(verifiedSelf, emp.userId, {
        what: "غير مصرح باصدار مكافاة ذاتية",
        why: "منع تعارض المصالح يحظر اصدار مكافاة لحساب المنفذ نفسه لغير المالك",
        doThis: "اطلب من مدير مفوض اخر او المالك تسجيل المكافاة",
      });

      const shouldAutoApprove = input.autoApprove !== false;
      const payloadHash = idempotencyHash({
        employeeId: input.employeeId,
        branchId,
        amount: toDbMoney(amt),
        reason,
        decisionNumber,
        disbursementType,
        autoApprove: shouldAutoApprove,
      });
      if (clientRequestId) {
        const existingId = await checkIdempotency(
          tx,
          "hrEnterprise.spotBonuses.create",
          clientRequestId,
          payloadHash,
        );
        if (existingId != null) {
          const [existingBonus] = await tx
            .select()
            .from(employeeSpotBonuses)
            .where(eq(employeeSpotBonuses.id, existingId))
            .limit(1);
          return {
            id: existingId,
            status: (existingBonus?.status ?? "APPROVED") as
              | "DRAFT"
              | "APPROVED"
              | "PAID",
            receiptId: existingBonus?.voucherId
              ? Number(existingBonus.voucherId)
              : null,
          };
        }
      }

      if (!shouldAutoApprove) {
        const [res] = await tx.insert(employeeSpotBonuses).values({
          employeeId: input.employeeId,
          branchId,
          amount: toDbMoney(amt),
          reason,
          decisionNumber,
          disbursementType: "PAYROLL_ADDITION",
          status: "DRAFT",
          createdById: currentActor.userId,
        });
        const bonusId = extractInsertId(res);
        if (clientRequestId) {
          await recordIdempotencyKey(
            tx,
            "hrEnterprise.spotBonuses.create",
            clientRequestId,
            bonusId,
            payloadHash,
          );
        }
        return { id: bonusId, status: "DRAFT" as const, receiptId: null };
      }

      const period = baghdadToday().slice(0, 7);
      const lockedDraftIds = await prelockDraftPayrollRunsForEmployeeTx(
        tx,
        emp.id,
        period,
      );
      if (lockedDraftIds.length > 0) {
        const [draftRun] = await tx
          .select({
            id: payrollRuns.id,
            snapshotVersion: payrollRuns.snapshotVersion,
          })
          .from(payrollRuns)
          .where(eq(payrollRuns.id, lockedDraftIds[0]!))
          .limit(1);
        if (draftRun && Number(draftRun.snapshotVersion ?? 2) < 3) {
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message: appErrorMessage({
              what: "تعذّر مزامنة المكافأة مع مسودة قديمة",
              why: "مسودة المسيّر الحالية وُلّدت بإصدار قديم لا يفصل عمود المكافأة الفورية",
              doThis: "احذف مسودة المسيّر غير المعتمدة وأعد توليدها أولاً",
            }),
          });
        }
      }

      const approvedAt = new Date();
      const [res] = await tx.insert(employeeSpotBonuses).values({
        employeeId: input.employeeId,
        branchId,
        amount: toDbMoney(amt),
        reason,
        decisionNumber,
        disbursementType: "PAYROLL_ADDITION",
        status: "APPROVED",
        createdById: currentActor.userId,
        approvedById: currentActor.userId,
        approvedAt,
      });
      const bonusId = extractInsertId(res);

      await recomputeDraftPayrollItemTx(tx, {
        employeeId: emp.id,
        period,
      });

      if (clientRequestId) {
        await recordIdempotencyKey(
          tx,
          "hrEnterprise.spotBonuses.create",
          clientRequestId,
          bonusId,
          payloadHash,
        );
      }
      await logAuditTx(
        tx,
        { userId: currentActor.userId, branchId },
        {
          action: "hrEnterprise.spotBonuses.create",
          entityType: "employeeSpotBonus",
          entityId: bonusId,
          newValue: {
            employeeId: emp.id,
            amount: toDbMoney(amt),
            disbursementType: "PAYROLL_ADDITION",
            status: "APPROVED",
            period,
          },
        },
      );

      return { id: bonusId, status: "APPROVED" as const, receiptId: null };
    }

    // ── Path 2: CASH_TREASURY (legacy 2-step DRAFT vs 1-step direct payout per §3.4) ──
    const wantsImmediatePayout =
      input.executeNow === true ||
      input.paymentMethod != null ||
      input.cashBucket != null ||
      input.shiftId != null;

    if (!wantsImmediatePayout) {
      await lockBranchMonthCloseGate(tx, branchId);
      const currentActor = await resolveHrActorTx(
        tx,
        actor,
        "hrEnterprise.spotBonuses.create",
      );
      const verifiedSelf = await resolveSelfDealingActorTx(tx, actor);
      const emp = await lockHrEmployeeTx(
        tx,
        currentActor,
        input.employeeId,
        branchId,
      );
      if (emp.employmentStatus !== "active") {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: appErrorMessage({
            what: "تعذر تسجيل المكافاة الفورية",
            why: "الموظف ليس على راس العمل بحالة نشطة حاليا",
            doThis: "اختر موظفا نشطا قبل اصدار المكافاة",
          }),
        });
      }
      assertNotSelfBeneficiary(verifiedSelf, emp.userId, {
        what: "غير مصرح باصدار مكافاة ذاتية",
        why: "منع تعارض المصالح يحظر اصدار مكافاة لحساب المنفذ نفسه لغير المالك",
        doThis: "اطلب من مدير مفوض اخر او المالك تسجيل المكافاة",
      });

      const [res] = await tx.insert(employeeSpotBonuses).values({
        employeeId: input.employeeId,
        branchId,
        amount: toDbMoney(amt),
        reason,
        decisionNumber,
        disbursementType: "CASH_TREASURY",
        status: "DRAFT",
        createdById: currentActor.userId,
      });
      return {
        id: extractInsertId(res),
        status: "DRAFT" as const,
        receiptId: null,
      };
    }

    // Plain read of operational authority to preview owner status before Step 2 cash locks
    const previewAuthority = await loadCurrentOperationalAuthorityTx(
      tx,
      actor.userId,
    );
    const normalizedRail = normalizeSpotBonusOutRailInput(
      input,
      previewAuthority.isOwner ? "TREASURY" : "DRAWER",
    );
    const canAttemptDirectOut =
      previewAuthority.isOwner ||
      (normalizedRail.paymentMethod === "CASH" &&
        normalizedRail.cashBucket === "DRAWER");

    const payloadHash = idempotencyHash({
      employeeId: input.employeeId,
      branchId,
      amount: toDbMoney(amt),
      reason,
      decisionNumber,
      disbursementType: "CASH_TREASURY",
      executeNow: true,
      paymentMethod: normalizedRail.paymentMethod,
      cashBucket: normalizedRail.cashBucket,
      shiftId: normalizedRail.shiftId,
      referenceNumber: normalizedRail.referenceNumber,
      cardLastFour: normalizedRail.cardLastFour,
    });

    await lockBranchMonthCloseGate(tx, branchId);

    if (canAttemptDirectOut) {
      // Step 2 & 3: CashSource FOR UPDATE + users FOR SHARE (deferring Step 8 receipts balance check)
      const rail = await resolveEmployeeMoneyRailTx(
        tx,
        {
          userId: actor.userId,
          branchId: actor.branchId,
          role: actor.role,
          isOwner: actor.isOwner,
        },
        {
          direction: "OUT",
          branchId,
          amount: amt,
          paymentMethod: normalizedRail.paymentMethod,
          cashBucket: normalizedRail.cashBucket,
          shiftId: normalizedRail.shiftId,
          referenceNumber: normalizedRail.referenceNumber,
          cardLastFour: normalizedRail.cardLastFour,
          allowAnyOpenBranchShiftForOwner: true,
          makerUserIds: [actor.userId],
          operation: "صرف مكافأة استثنائية فورية",
          deferLiveCashCheck: true,
        },
      );

      const currentActor = await resolveHrActorTx(
        tx,
        actor,
        "hrEnterprise.spotBonuses.create",
      );
      const actorAuthority = await loadCurrentOperationalAuthorityTx(
        tx,
        actor.userId,
      );
      const isEffectiveOwner =
        rail.isVerifiedOwner && actorAuthority.isOwner === true;

      // Step 4: employees FOR UPDATE
      const emp = await lockHrEmployeeTx(
        tx,
        currentActor,
        input.employeeId,
        branchId,
      );
      if (emp.employmentStatus !== "active") {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: appErrorMessage({
            what: "تعذر تسجيل المكافاة الفورية",
            why: "الموظف ليس على راس العمل بحالة نشطة حاليا",
            doThis: "اختر موظفا نشطا قبل اصدار المكافاة",
          }),
        });
      }
      assertNotSelfBeneficiary(
        { userId: actor.userId, isOwner: isEffectiveOwner },
        emp.userId,
        {
          what: "غير مصرح باصدار مكافاة ذاتية",
          why: "منع تعارض المصالح يحظر اصدار مكافاة لحساب المنفذ نفسه لغير المالك",
          doThis: "اطلب من مدير مفوض اخر او المالك تسجيل المكافاة",
        },
      );

      if (clientRequestId) {
        const existingId = await checkIdempotency(
          tx,
          "hrEnterprise.spotBonuses.create",
          clientRequestId,
          payloadHash,
        );
        if (existingId != null) {
          const [existingBonus] = await tx
            .select()
            .from(employeeSpotBonuses)
            .where(eq(employeeSpotBonuses.id, existingId))
            .limit(1);
          return {
            id: existingId,
            status: (existingBonus?.status ?? "PAID") as "APPROVED" | "PAID",
            receiptId: existingBonus?.voucherId
              ? Number(existingBonus.voucherId)
              : null,
          };
        }
      }

      const withinCap =
        isEffectiveOwner ||
        (isPaymentVoucherWithinCap(rail.amountDb, actorAuthority.explicitCaps) &&
          isExpenseWithinCap(rail.amountDb, actorAuthority.explicitCaps));
      const ownerPlan = planApproval({
        actor: { isOwner: isEffectiveOwner },
        trigger: "MONEY_OUT",
      });
      const mustQueueForOwner =
        !isEffectiveOwner &&
        (rail.paymentMethod !== "CASH" ||
          rail.cashBucket !== "DRAWER" ||
          rail.isForeignShift ||
          !withinCap ||
          (isRolloutOn("ownerOnlyApproval") && !ownerPlan.executeNow));

      const now = new Date();
      if (mustQueueForOwner) {
        const [queuedRes] = await tx.insert(employeeSpotBonuses).values({
          employeeId: input.employeeId,
          branchId,
          amount: rail.amountDb,
          reason,
          decisionNumber,
          disbursementType: "CASH_TREASURY",
          paymentMethod: rail.paymentMethod,
          cashBucket: rail.cashBucket,
          shiftId: null,
          referenceNumber: rail.referenceNumber,
          cardLastFour: rail.cardLastFour,
          status: "APPROVED",
          createdById: currentActor.userId,
          approvedById: currentActor.userId,
          approvedAt: now,
        });
        const queuedId = extractInsertId(queuedRes);
        if (clientRequestId) {
          await recordIdempotencyKey(
            tx,
            "hrEnterprise.spotBonuses.create",
            clientRequestId,
            queuedId,
            payloadHash,
          );
        }
        return {
          id: queuedId,
          status: "APPROVED" as const,
          receiptId: null,
          queuedForOwner: true as const,
        };
      }

      const [insRes] = await tx.insert(employeeSpotBonuses).values({
        employeeId: input.employeeId,
        branchId,
        amount: rail.amountDb,
        reason,
        decisionNumber,
        disbursementType: "CASH_TREASURY",
        paymentMethod: rail.paymentMethod,
        cashBucket: rail.cashBucket,
        shiftId: rail.shiftId,
        referenceNumber: rail.referenceNumber,
        cardLastFour: rail.cardLastFour,
        status: "APPROVED",
        createdById: currentActor.userId,
        approvedById: currentActor.userId,
        approvedAt: now,
      });
      const bonusId = extractInsertId(insRes);
      const { receiptId } = await executeSpotBonusDirectPayoutTx(tx, {
        bonusId,
        branchId,
        actorUserId: currentActor.userId,
        empName: fullEmployeeName(emp),
        rail,
      });

      if (clientRequestId) {
        await recordIdempotencyKey(
          tx,
          "hrEnterprise.spotBonuses.create",
          clientRequestId,
          bonusId,
          payloadHash,
        );
      }
      await logAuditTx(
        tx,
        { userId: currentActor.userId, branchId },
        {
          action: "hrEnterprise.spotBonuses.create",
          entityType: "employeeSpotBonus",
          entityId: bonusId,
          newValue: {
            employeeId: emp.id,
            amount: rail.amountDb,
            disbursementType: "CASH_TREASURY",
            status: "PAID",
            receiptId,
            paymentMethod: rail.paymentMethod,
            cashBucket: rail.cashBucket,
            shiftId: rail.shiftId,
          },
        },
      );

      return { id: bonusId, status: "PAID" as const, receiptId };
    }

    // Non-owner requesting TREASURY / CARD / TRANSFER / WALLET -> queue APPROVED for Owner 1-click payout (zero orphan vouchers!)
    const currentActor = await resolveHrActorTx(
      tx,
      actor,
      "hrEnterprise.spotBonuses.create",
    );
    const verifiedSelf = await resolveSelfDealingActorTx(tx, actor);
    const emp = await lockHrEmployeeTx(
      tx,
      currentActor,
      input.employeeId,
      branchId,
    );
    if (emp.employmentStatus !== "active") {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "تعذر تسجيل المكافاة الفورية",
          why: "الموظف ليس على راس العمل بحالة نشطة حاليا",
          doThis: "اختر موظفا نشطا قبل اصدار المكافاة",
        }),
      });
    }
    assertNotSelfBeneficiary(verifiedSelf, emp.userId, {
      what: "غير مصرح باصدار مكافاة ذاتية",
      why: "منع تعارض المصالح يحظر اصدار مكافاة لحساب المنفذ نفسه لغير المالك",
      doThis: "اطلب من مدير مفوض اخر او المالك تسجيل المكافاة",
    });

    if (clientRequestId) {
      const existingId = await checkIdempotency(
        tx,
        "hrEnterprise.spotBonuses.create",
        clientRequestId,
        payloadHash,
      );
      if (existingId != null) {
        const [existingBonus] = await tx
          .select()
          .from(employeeSpotBonuses)
          .where(eq(employeeSpotBonuses.id, existingId))
          .limit(1);
        return {
          id: existingId,
          status: (existingBonus?.status ?? "APPROVED") as "APPROVED" | "PAID",
          receiptId: existingBonus?.voucherId
            ? Number(existingBonus.voucherId)
            : null,
        };
      }
    }

    const now = new Date();
    const [queuedRes] = await tx.insert(employeeSpotBonuses).values({
      employeeId: input.employeeId,
      branchId,
      amount: toDbMoney(amt),
      reason,
      decisionNumber,
      disbursementType: "CASH_TREASURY",
      paymentMethod: normalizedRail.paymentMethod,
      cashBucket: normalizedRail.cashBucket,
      shiftId: null,
      referenceNumber: normalizedRail.referenceNumber,
      cardLastFour: normalizedRail.cardLastFour,
      status: "APPROVED",
      createdById: currentActor.userId,
      approvedById: currentActor.userId,
      approvedAt: now,
    });
    const queuedId = extractInsertId(queuedRes);
    if (clientRequestId) {
      await recordIdempotencyKey(
        tx,
        "hrEnterprise.spotBonuses.create",
        clientRequestId,
        queuedId,
        payloadHash,
      );
    }
    await logAuditTx(
      tx,
      { userId: currentActor.userId, branchId },
      {
        action: "hrEnterprise.spotBonuses.create",
        entityType: "employeeSpotBonus",
        entityId: queuedId,
        newValue: {
          employeeId: emp.id,
          amount: toDbMoney(amt),
          disbursementType: "CASH_TREASURY",
          status: "APPROVED",
          queuedForOwner: true,
          paymentMethod: normalizedRail.paymentMethod,
          cashBucket: normalizedRail.cashBucket,
        },
      },
    );
    return {
      id: queuedId,
      status: "APPROVED" as const,
      receiptId: null,
      queuedForOwner: true as const,
    };
  });
}

/** اعتماد المكافأة الفورية (Maker-Checker) مع مزامنة المسودة عند الإضافة للراتب. */
export async function approveSpotBonus(
  actor: MaybeScopedActor,
  id: number,
) {
  return withTx(async (tx) => {
    const [preview] = await tx
      .select()
      .from(employeeSpotBonuses)
      .where(eq(employeeSpotBonuses.id, id))
      .limit(1);

    if (!preview) {
      await resolveHrActorTx(tx, actor, "hrEnterprise.spotBonuses.approve");
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "تعذّر اعتماد المكافأة",
          why: "سجل المكافأة المطلوب غير موجود",
          doThis: "تحقّق من رقم المكافأة من الجدول وأعد المحاولة",
        }),
      });
    }

    const branchId = Number(preview.branchId);
    await lockBranchMonthCloseGate(tx, branchId);
    const currentActor = await resolveHrActorTx(
      tx,
      actor,
      "hrEnterprise.spotBonuses.approve",
    );
    const verifiedSelf = await resolveSelfDealingActorTx(tx, actor);
    assertHrBranch(currentActor, branchId);

    const emp = await lockHrEmployeeTx(
      tx,
      currentActor,
      preview.employeeId,
      branchId,
    );
    if (emp.employmentStatus !== "active") {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "تعذر اعتماد المكافاة",
          why: "الموظف لم يعد على راس العمل بحالة نشطة",
          doThis: "الغ المكافاة او تحقق من الحالة الوظيفية للموظف",
        }),
      });
    }
    assertNotSelfBeneficiary(verifiedSelf, emp.userId, {
      what: "غير مصرح باعتماد المكافاة",
      why: "منع تعارض المصالح يحظر على المستفيد اعتماد مكافاته بنفسه لغير المالك",
      doThis: "اطلب من مدير مفوض اخر او المالك اعتماد المكافاة",
    });

    const period = baghdadToday().slice(0, 7);
    if (preview.disbursementType === "PAYROLL_ADDITION") {
      await prelockDraftPayrollRunsForEmployeeTx(tx, emp.id, period);
      const [existingRun] = await currentSpotBonusSourceLock(
        tx
          .select({
            id: payrollRuns.id,
            status: payrollRuns.status,
            snapshotVersion: payrollRuns.snapshotVersion,
          })
          .from(payrollRuns)
          .where(eq(payrollRuns.period, period))
          .for("update", { noWait: true })
          .limit(1),
      );
      if (existingRun) {
        if (
          existingRun.status === "draft" &&
          Number(existingRun.snapshotVersion ?? 2) < 3
        ) {
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message: appErrorMessage({
              what: "لا يمكن اعتماد إضافة راتب بعد إنشاء مسيّر الشهر",
              why: `مسودة مسيّر ${period} على الإصدار القديم ولا تفصل عمود المكافأة الفورية`,
              doThis:
                "احذف المسودة غير المعتمدة، اعتمد المكافأة، ثم ولّد المسيّر من جديد",
            }),
          });
        }
        if (existingRun.status !== "draft") {
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message: appErrorMessage({
              what: "لا يمكن اعتماد إضافة راتب بعد إنشاء مسيّر الشهر",
              why: `يوجد مسيّر ${existingRun.status} لشهر ${period} ولن يلتقط المكافأة في لقطته الحالية`,
              doThis:
                "استخدم مسار تصحيح الرواتب الموثق ولا تغيّر لقطة معتمدة بصمت",
            }),
          });
        }
      }
    }

    const [b] = await currentSpotBonusSourceLock(
      tx
        .select()
        .from(employeeSpotBonuses)
        .where(eq(employeeSpotBonuses.id, id))
        .for("update", { noWait: true })
        .limit(1),
    );
    if (
      !b ||
      b.status !== preview.status ||
      b.employeeId !== preview.employeeId ||
      b.branchId !== preview.branchId ||
      b.disbursementType !== preview.disbursementType ||
      !money(b.amount).eq(money(preview.amount)) ||
      b.reason !== preview.reason ||
      b.decisionNumber !== preview.decisionNumber ||
      b.payrollRunId !== preview.payrollRunId
    ) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "لم يكتمل اعتماد المكافأة",
          why: "تغيّرت المكافأة أثناء الاعتماد",
          doThis: "حدّث بطاقة الموظف وراجع الحالة والمبلغ قبل إعادة الاعتماد",
        }),
      });
    }

    assertMakerCheckerOrOwner(verifiedSelf, [b.createdById], {
      what: "غير مصرّح باعتماد المكافأة",
      why: "مبدأ فصل المهام (Maker-Checker): لا يجوز لمنشئ المكافأة اعتمادها بنفسه",
      doThis: "اطلب من مدير آخر أو مالك النظام اعتماد المكافأة",
    });

    if (b.status === "APPROVED") {
      if (b.disbursementType === "PAYROLL_ADDITION") {
        await recomputeDraftPayrollItemTx(tx, {
          employeeId: emp.id,
          period,
        });
      }
      return { id, status: "APPROVED" as const };
    }

    if (b.status !== "DRAFT") {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "لا يمكن اعتماد المكافأة",
          why: `حالة المكافأة الحالية هي (${b.status}) وليست مسودة`,
          doThis: "يمكن اعتماد المكافآت التي بحالة مسودة فقط",
        }),
      });
    }

    await tx
      .update(employeeSpotBonuses)
      .set({
        status: "APPROVED",
        approvedById: currentActor.userId,
        approvedAt: new Date(),
      })
      .where(eq(employeeSpotBonuses.id, id));

    if (b.disbursementType === "PAYROLL_ADDITION") {
      await recomputeDraftPayrollItemTx(tx, {
        employeeId: emp.id,
        period,
      });
    }

    return { id, status: "APPROVED" as const };
  });
}

export async function cancelSpotBonus(
  actor: MaybeScopedActor,
  input: { id: number; reason?: string | null },
) {
  return withTx(async (tx) => {
    const [preview] = await tx
      .select({
        id: employeeSpotBonuses.id,
        employeeId: employeeSpotBonuses.employeeId,
        branchId: employeeSpotBonuses.branchId,
        disbursementType: employeeSpotBonuses.disbursementType,
        payrollRunId: employeeSpotBonuses.payrollRunId,
      })
      .from(employeeSpotBonuses)
      .where(eq(employeeSpotBonuses.id, input.id))
      .limit(1);
    if (!preview) {
      await resolveHrActorTx(tx, actor, "hrEnterprise.spotBonuses.cancel");
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "تعذر الغاء المكافاة",
          why: "سجل المكافاة المطلوب غير موجود",
          doThis: "حدث بطاقة الموظف واعد المحاولة",
        }),
      });
    }

    const branchId = Number(preview.branchId);
    await lockBranchMonthCloseGate(tx, branchId);
    const currentActor = await resolveHrActorTx(
      tx,
      actor,
      "hrEnterprise.spotBonuses.cancel",
    );
    const verifiedSelf = await resolveSelfDealingActorTx(tx, actor);
    assertHrBranch(currentActor, branchId);

    const emp = await lockHrEmployeeTx(
      tx,
      currentActor,
      preview.employeeId,
      branchId,
    );
    assertNotSelfBeneficiary(verifiedSelf, emp.userId, {
      what: "غير مصرح بالغاء المكافاة ذاتيا",
      why: "منع تعارض المصالح يحظر على المستفيد الغاء مكافاته بنفسه لغير المالك",
      doThis: "اطلب من مدير مفوض اخر او المالك الغاء المكافاة",
    });

    if (preview.disbursementType === "PAYROLL_ADDITION") {
      await prelockDraftPayrollRunsForEmployeeTx(tx, emp.id);
      if (preview.payrollRunId != null) {
        const [linkedRun] = await tx
          .select({ id: payrollRuns.id, status: payrollRuns.status })
          .from(payrollRuns)
          .where(eq(payrollRuns.id, Number(preview.payrollRunId)))
          .for("update")
          .limit(1);
        if (linkedRun && linkedRun.status !== "draft") {
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message: appErrorMessage({
              what: "لا يمكن إلغاء مكافأة مدرجة في مسيّر معتمد",
              why: `المكافأة مرتبطة بمسيّر رواتب بحالة (${linkedRun.status})`,
              doThis: "أعد فتح المسيّر أو اعكس بند راتب الموظف أولاً",
            }),
          });
        }
      }
    }

    const [b] = await tx
      .select()
      .from(employeeSpotBonuses)
      .where(eq(employeeSpotBonuses.id, input.id))
      .for("update")
      .limit(1);
    if (!b) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "تعذر الغاء المكافاة",
          why: "سجل المكافاة المطلوب غير موجود",
          doThis: "حدث بطاقة الموظف واعد المحاولة",
        }),
      });
    }
    assertHrBranch(currentActor, b.branchId);
    if (b.status === "CANCELLED") {
      return { id: b.id, status: "CANCELLED" as const };
    }
    if (b.status === "PAID") {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "لا يمكن الغاء مكافاة مصروفة",
          why: "تم صرف المكافاة ماليا وترحيل سندها المحاسبي",
          doThis: "استخدم مسار استرداد المكافاة الفورية الموثق لاثبات رجوع المال",
        }),
      });
    }
    if (b.voucherId != null) {
      const [v] = await tx
        .select({ id: receipts.id, status: receipts.status })
        .from(receipts)
        .where(eq(receipts.id, Number(b.voucherId)))
        .for("update")
        .limit(1);
      if (v?.status === "COMPLETED") {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: appErrorMessage({
            what: "لا يمكن الغاء مكافاة مرتبطة بسند منفذ",
            why: "سند الصرف المرتبط بالمكافاة منفذ ماليا",
            doThis: "راجع سند الصرف في شاشة الخزينة",
          }),
        });
      }
      if (v && v.status === "PENDING") {
        await tx
          .update(receipts)
          .set({ status: "FAILED", approvalStatus: "REJECTED" })
          .where(eq(receipts.id, v.id));
      }
    }

    const linkedDraftRunId =
      b.payrollRunId != null ? Number(b.payrollRunId) : null;
    await tx
      .update(employeeSpotBonuses)
      .set({
        status: "CANCELLED",
        ...(input.reason?.trim()
          ? {
              reason: `${b.reason} [ملغاة: ${input.reason.trim()}]`.slice(
                0,
                255,
              ),
            }
          : {}),
      })
      .where(eq(employeeSpotBonuses.id, b.id));

    if (
      b.disbursementType === "PAYROLL_ADDITION" &&
      linkedDraftRunId != null
    ) {
      await recomputeDraftPayrollItemTx(tx, {
        employeeId: emp.id,
        runId: linkedDraftRunId,
      });
      await tx
        .update(employeeSpotBonuses)
        .set({ payrollRunId: null })
        .where(eq(employeeSpotBonuses.id, b.id));
    }

    return { id: b.id, status: "CANCELLED" as const };
  });
}

/** استعلام مكافآت الموظف مع دعم عزل الفروع. */
export async function listEmployeeSpotBonuses(
  employeeId: number,
  scopedBranchId?: number | null,
) {
  const db = requireDb();
  const conds = [eq(employeeSpotBonuses.employeeId, employeeId)];
  if (scopedBranchId != null) {
    conds.push(eq(employeeSpotBonuses.branchId, scopedBranchId));
  }
  return db
    .select()
    .from(employeeSpotBonuses)
    .where(and(...conds))
    .orderBy(desc(employeeSpotBonuses.createdAt));
}

export interface PaySpotBonusCashInput {
  id: number;
  paymentMethod?: SpotBonusPaymentMethod;
  shiftId?: number | null;
  cashBucket?: "TREASURY" | "DRAWER" | null;
  referenceNumber?: string | null;
  cardLastFour?: string | null;
  clientRequestId?: string | null;
}

/** صرف المكافأة الاستثنائية عبر أي قناة دفع معتمدة (CASH خزينة/درج، CARD، TRANSFER، WALLET). */
export async function paySpotBonusCash(
  actor: MaybeScopedActor,
  input: PaySpotBonusCashInput,
) {
  return withTx(async (tx) => {
    const [preview] = await tx
      .select()
      .from(employeeSpotBonuses)
      .where(eq(employeeSpotBonuses.id, input.id))
      .limit(1);

    if (!preview) {
      await resolveHrActorTx(tx, actor, "hrEnterprise.spotBonuses.payCash");
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "تعذّر صرف المكافأة",
          why: "سجل المكافأة المطلوب غير موجود",
          doThis: "تحقّق من رقم المكافأة وأعد المحاولة",
        }),
      });
    }

    const previewAuthority = await loadCurrentOperationalAuthorityTx(
      tx,
      actor.userId,
    );
    const previewIsOwner = previewAuthority.isOwner === true;
    const previewEffectiveBranchId = previewIsOwner
      ? previewAuthority.branchId
      : (previewAuthority.branchId ?? actor.branchId ?? null);

    if (
      !previewIsOwner &&
      (previewEffectiveBranchId == null ||
        Number(preview.branchId) !== Number(previewEffectiveBranchId))
    ) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: appErrorMessage({
          what: "تعذّر صرف المكافأة",
          why: "المكافأة تابعة لفرع آخر خارج نطاق صلاحيتك الحالية",
          doThis: "حوّل نطاق الفرع إلى فرع المكافأة أو تواصل مع إدارة النظام",
        }),
      });
    }

    if (preview.status !== "APPROVED") {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "لا يمكن صرف المكافأة",
          why: `حالة المكافأة الحالية هي (${preview.status}) وليست معتمدة`,
          doThis:
            "يجب اعتماد المكافأة أولاً قبل صرفها، أو قد تكون مصروفة مسبقاً",
        }),
      });
    }

    if (preview.disbursementType !== "CASH_TREASURY") {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "لا يمكن الصرف النقدي لهذه المكافأة",
          why: "طريقة صرف هذه المكافأة هي الإدراج في مسير الرواتب وليست صرفاً نقدياً",
          doThis: "انتظر صرف المكافأة ضمن مسير الرواتب القادم",
        }),
      });
    }

    const storedExtRef =
      preview.referenceNumber &&
      !isSpotBonusSystemReference(preview.referenceNumber)
        ? preview.referenceNumber
        : null;
    const effectiveMethodInput =
      input.paymentMethod ?? preview.paymentMethod ?? "CASH";
    const effectiveBucketInput =
      effectiveMethodInput === "CASH"
        ? (input.cashBucket ??
          (preview.cashBucket as "TREASURY" | "DRAWER" | null) ??
          "TREASURY")
        : null;
    const normalizedRail = normalizeSpotBonusOutRailInput(
      {
        paymentMethod: effectiveMethodInput,
        cashBucket: effectiveBucketInput,
        shiftId:
          effectiveMethodInput === "CASH" && effectiveBucketInput === "DRAWER"
            ? (input.shiftId ?? preview.shiftId ?? null)
            : input.shiftId,
        referenceNumber: input.referenceNumber ?? storedExtRef,
        cardLastFour: input.cardLastFour ?? preview.cardLastFour ?? null,
      },
      "TREASURY",
    );

    if (
      !previewIsOwner &&
      (normalizedRail.paymentMethod !== "CASH" ||
        normalizedRail.cashBucket !== "DRAWER")
    ) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: appErrorMessage({
          what: "تعذّر صرف المكافأة",
          why: "الصرف المباشر من الخزينة أو عبر القنوات المصرفية محصور بمالك النظام النشط؛ لغير المالك يُتاح الصرف النقدي من درج ورديته المفتوحة فقط",
          doThis:
            "اطلب من مالك النظام صرف المكافأة أو اصرفها نقداً من درج ورديتك الشخصية",
        }),
      });
    }

    const branchId = Number(preview.branchId);
    const bonusAmount = round2(money(preview.amount));

    // Step 1: monthCloseSequence + branches
    await lockBranchMonthCloseGate(tx, branchId);

    // Step 2 & 3: CashSource FOR UPDATE + users FOR SHARE (deferring Step 8 live cash balance check)
    const rail = await resolveEmployeeMoneyRailTx(
      tx,
      {
        userId: actor.userId,
        branchId: actor.branchId,
        role: actor.role,
        isOwner: actor.isOwner,
      },
      {
        direction: "OUT",
        branchId,
        amount: bonusAmount,
        paymentMethod: normalizedRail.paymentMethod,
        cashBucket: normalizedRail.cashBucket,
        shiftId: normalizedRail.shiftId,
        referenceNumber: normalizedRail.referenceNumber,
        cardLastFour: normalizedRail.cardLastFour,
        allowAnyOpenBranchShiftForOwner: true,
        makerUserIds: [preview.createdById],
        operation: "صرف مكافأة استثنائية فورية",
        deferLiveCashCheck: true,
      },
    );

    const currentActor = await resolveHrActorTx(
      tx,
      actor,
      "hrEnterprise.spotBonuses.payCash",
    );
    const actorAuthority = await loadCurrentOperationalAuthorityTx(
      tx,
      actor.userId,
    );
    const isVerifiedOwner =
      rail.isVerifiedOwner && actorAuthority.isOwner === true;

    if (!isVerifiedOwner) {
      assertHrBranch(currentActor, branchId);
      const withinCap =
        isPaymentVoucherWithinCap(rail.amountDb, actorAuthority.explicitCaps) &&
        isExpenseWithinCap(rail.amountDb, actorAuthority.explicitCaps);
      const ownerPlan = planApproval({
        actor: { isOwner: false },
        trigger: "MONEY_OUT",
      });
      if (
        rail.paymentMethod !== "CASH" ||
        rail.cashBucket !== "DRAWER" ||
        rail.isForeignShift ||
        !withinCap ||
        (isRolloutOn("ownerOnlyApproval") && !ownerPlan.executeNow)
      ) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: appErrorMessage({
            what: "تعذّر صرف المكافأة",
            why: "يتطلب هذا المبلغ أو قناة الصرف اعتماد وصرف مالك النظام النشط",
            doThis: "وجّه المكافأة إلى مالك النظام النشط لصرفها بضغطة واحدة",
          }),
        });
      }
    }

    // Step 4: employees FOR UPDATE
    const emp = await lockHrEmployeeTx(
      tx,
      isVerifiedOwner ? { ...currentActor, isOwner: true } : currentActor,
      preview.employeeId,
      branchId,
    );
    if (emp.employmentStatus !== "active") {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "تعذر صرف المكافاة",
          why: "الموظف لم يعد على راس العمل بحالة نشطة",
          doThis: "الغ المكافاة او راجع الحالة الوظيفية للموظف",
        }),
      });
    }
    assertNotSelfBeneficiary(
      { userId: actor.userId, isOwner: isVerifiedOwner },
      emp.userId,
      {
        what: "غير مصرح بصرف المكافاة ذاتيا",
        why: "منع تعارض المصالح يحظر على المستفيد صرف مكافاته لنفسه لغير المالك",
        doThis: "اطلب من امين صندوق اخر او المالك تنفيذ الصرف",
      },
    );

    // Step 7.2: employeeSpotBonuses FOR UPDATE
    const [b] = await tx
      .select()
      .from(employeeSpotBonuses)
      .where(eq(employeeSpotBonuses.id, input.id))
      .for("update")
      .limit(1);
    if (!b) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "تعذّر صرف المكافأة",
          why: "سجل المكافأة المطلوب غير موجود",
          doThis: "تحقّق من رقم المكافأة وأعد المحاولة",
        }),
      });
    }
    if (b.status !== "APPROVED") {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "لا يمكن صرف المكافأة",
          why: `حالة المكافأة الحالية هي (${b.status}) وليست معتمدة`,
          doThis:
            "يجب اعتماد المكافأة أولاً قبل صرفها، أو قد تكون مصروفة مسبقاً",
        }),
      });
    }
    if (b.disbursementType !== "CASH_TREASURY") {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "لا يمكن الصرف النقدي لهذه المكافأة",
          why: "طريقة صرف هذه المكافأة هي الإدراج في مسير الرواتب وليست صرفاً نقدياً",
          doThis: "انتظر صرف المكافأة ضمن مسير الرواتب القادم",
        }),
      });
    }
    if (
      Number(b.branchId) !== branchId ||
      !round2(money(b.amount)).eq(bonusAmount)
    ) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "تغيّرت بيانات المكافأة أثناء الصرف",
          why: "تم تعديل الفرع أو مبلغ المكافأة بالتزامن مع عملية الصرف",
          doThis: "حدّث الصفحة وأعد المحاولة",
        }),
      });
    }

    const clientRequestId = input.clientRequestId?.trim() || null;
    const payloadHash = idempotencyHash({
      id: Number(b.id),
      paymentMethod: rail.paymentMethod,
      cashBucket: rail.cashBucket,
      shiftId: rail.shiftId,
      referenceNumber: rail.referenceNumber,
      cardLastFour: rail.cardLastFour,
    });
    if (clientRequestId) {
      const existingReceiptId = await checkIdempotency(
        tx,
        "hrEnterprise.spotBonuses.payCash",
        clientRequestId,
        payloadHash,
      );
      if (existingReceiptId != null) {
        return {
          id: b.id,
          status: "PAID" as const,
          receiptId: existingReceiptId,
        };
      }
    }

    if (b.voucherId != null) {
      const [legacyVoucher] = await tx
        .select({ id: receipts.id, status: receipts.status })
        .from(receipts)
        .where(eq(receipts.id, Number(b.voucherId)))
        .for("update")
        .limit(1);
      if (legacyVoucher?.status === "COMPLETED") {
        throw new TRPCError({
          code: "CONFLICT",
          message: appErrorMessage({
            what: "المكافأة مرتبطة بسند صرف منفذ مسبقاً",
            why: "تم تنفيذ سند الصرف المرتبط بهذه المكافأة بالفعل",
            doThis: "حدّث بطاقة الموظف للتحقق من حالة المكافأة",
          }),
        });
      }
      if (legacyVoucher?.status === "PENDING") {
        await tx
          .update(receipts)
          .set({ status: "FAILED", approvalStatus: "REJECTED" })
          .where(eq(receipts.id, legacyVoucher.id));
      }
    }

    const { receiptId } = await executeSpotBonusDirectPayoutTx(tx, {
      bonusId: Number(b.id),
      branchId,
      actorUserId: actor.userId,
      empName: fullEmployeeName(emp),
      rail,
    });

    if (clientRequestId) {
      await recordIdempotencyKey(
        tx,
        "hrEnterprise.spotBonuses.payCash",
        clientRequestId,
        receiptId,
        payloadHash,
      );
    }

    return { id: b.id, status: "PAID" as const, receiptId };
  });
}

export type SpotBonusReturnPaymentMethod =
  | "CASH"
  | "CARD"
  | "TRANSFER"
  | "WALLET";

export interface ReturnSpotBonusCashInput {
  id: number;
  paymentMethod?: SpotBonusReturnPaymentMethod;
  cashBucket?: "TREASURY" | "DRAWER" | null;
  shiftId?: number | null;
  referenceNumber?: string | null;
  cardLastFour?: string | null;
  reason: string;
  clientRequestId?: string | null;
}

function spotBonusReturnAssetRole(
  paymentMethod: SpotBonusReturnPaymentMethod,
  cashBucket: "TREASURY" | "DRAWER" | null,
): "CASH" | "TREASURY_CASH" | "CARD_BANK" | "PAYMENT_WALLET" {
  if (paymentMethod === "WALLET") return "PAYMENT_WALLET";
  if (paymentMethod === "CARD" || paymentMethod === "TRANSFER") {
    return "CARD_BANK";
  }
  return cashBucket === "DRAWER" ? "CASH" : "TREASURY_CASH";
}

/** استرداد مكافأة استثنائية مصروفة مالياً مع إثبات وعاء القبض وقيد PAYMENT_IN_SPOT_BONUS_RETURN. */
export async function returnSpotBonusCash(
  actor: MaybeScopedActor,
  input: ReturnSpotBonusCashInput,
) {
  return withTx(async (tx) => {
    const reason = input.reason?.trim() ?? "";
    if (reason.length < 3) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعذّر استرداد المكافأة الاستثنائية",
          why: "سبب الاسترداد إلزامي ويجب ألا يقل عن 3 أحرف",
          doThis: "اكتب سبب استرداد واضحاً ثم أعد المحاولة",
        }),
      });
    }

    const paymentMethod: SpotBonusReturnPaymentMethod =
      input.paymentMethod ?? "CASH";
    const externalRef = input.referenceNumber?.trim() || null;
    const cardLastFour = input.cardLastFour?.trim() || null;
    if (cardLastFour != null && !/^\d{4}$/.test(cardLastFour)) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعذّر استرداد المكافأة الاستثنائية",
          why: "آخر 4 أرقام للبطاقة يجب أن تتكوّن من 4 أرقام لاتينية بالضبط",
          doThis: "أدخل آخر 4 أرقام صحيحة للبطاقة ثم أعد الحفظ",
        }),
      });
    }
    if (paymentMethod === "CARD" && !cardLastFour && !externalRef) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعذّر استرداد المكافأة بالبطاقة",
          why: "يلزم إدخال آخر 4 أرقام من البطاقة أو رقم مرجع حركة الجهاز",
          doThis: "أدخل آخر 4 أرقام أو مرجع البطاقة ثم أعد المحاولة",
        }),
      });
    }
    if (
      (paymentMethod === "TRANSFER" || paymentMethod === "WALLET") &&
      !externalRef
    ) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعذّر استرداد المكافأة",
          why: "رقم المرجع إلزامي عند الاسترداد بحوالة مصرفية أو محفظة إلكترونية",
          doThis: "أدخل رقم مرجع الحوالة أو المحفظة ثم أعد المحاولة",
        }),
      });
    }

    const [preview] = await tx
      .select({
        id: employeeSpotBonuses.id,
        employeeId: employeeSpotBonuses.employeeId,
        branchId: employeeSpotBonuses.branchId,
      })
      .from(employeeSpotBonuses)
      .where(eq(employeeSpotBonuses.id, input.id))
      .limit(1);
    if (!preview) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "تعذّر استرداد المكافأة",
          why: "سجل المكافأة المطلوب غير موجود",
          doThis: "تحقّق من رقم المكافأة وأعد المحاولة",
        }),
      });
    }

    const branchId = Number(preview.branchId);
    // 1. Global Total Lock Order: monthCloseSequence -> Cash Source -> users -> employees -> employeeSpotBonuses -> receipts
    await lockBranchMonthCloseGate(tx, branchId);

    let resolvedBucket: "TREASURY" | "DRAWER" | null = null;
    let resolvedShiftId: number | null = null;
    let lockedShiftUserId: number | null = null;

    if (paymentMethod === "CASH") {
      resolvedBucket = input.cashBucket ?? "TREASURY";
      if (resolvedBucket === "DRAWER") {
        resolvedShiftId =
          input.shiftId ?? (await openShiftIdTx(tx, actor.userId, branchId));
        if (!resolvedShiftId) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: appErrorMessage({
              what: "تعذّر استرداد المكافأة إلى الدرج",
              why: "لا توجد وردية مفتوحة لإيداع مبلغ المكافأة المستردة في درجها",
              doThis: "افتح وردية أولاً أو اختر الاسترداد إلى الخزينة الرئيسية",
            }),
          });
        }
        const [shift] = await tx
          .select()
          .from(shifts)
          .where(eq(shifts.id, resolvedShiftId))
          .for("update")
          .limit(1);
        if (!shift) {
          throw new TRPCError({
            code: "NOT_FOUND",
            message: appErrorMessage({
              what: "تعذّر استرداد المكافأة",
              why: "الوردية المحددة غير موجودة",
              doThis: "اختر وردية مفتوحة صحيحة وأعد المحاولة",
            }),
          });
        }
        if (shift.status !== "OPEN") {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: appErrorMessage({
              what: "تعذّر استرداد المكافأة إلى الدرج",
              why: "الوردية المحددة مغلقة حالياً",
              doThis: "اختر وردية مفتوحة حالياً أو استرد المبلغ إلى الخزينة",
            }),
          });
        }
        if (Number(shift.branchId) !== branchId) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: appErrorMessage({
              what: "تعذّر استرداد المكافأة",
              why: "الوردية المحددة تتبع فرعاً آخر غير فرع المكافأة",
              doThis: "اختر وردية مفتوحة في نفس فرع المكافأة",
            }),
          });
        }
        lockedShiftUserId = Number(shift.userId);
        await lockCashSourceForUpdate(tx, {
          branchId,
          cashBucket: "DRAWER",
          shiftId: resolvedShiftId,
        });
      } else {
        await lockCashSourceForUpdate(tx, {
          branchId,
          cashBucket: "TREASURY",
          shiftId: null,
        });
      }
    }

    const currentActor = await resolveHrActorTx(
      tx,
      actor,
      "hrEnterprise.spotBonuses.returnCash",
    );
    const verifiedSelf = await resolveSelfDealingActorTx(tx, actor);
    const isVerifiedOwner = verifiedSelf.isOwner === true;
    assertHrBranch(currentActor, branchId);

    if (
      paymentMethod === "CASH" &&
      resolvedBucket === "DRAWER" &&
      !isVerifiedOwner &&
      lockedShiftUserId !== actor.userId
    ) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: appErrorMessage({
          what: "تعذّر استرداد المكافأة إلى درج مستخدم آخر",
          why: "الوردية المحددة مسجّلة باسم مستخدم آخر ولا يجوز لغير المالك الإيداع في درج غيره",
          doThis:
            "استرد المبلغ في درج ورديتك الشخصية أو اطلب تنفيذ الاسترداد من المالك",
        }),
      });
    }

    const emp = await lockHrEmployeeTx(
      tx,
      currentActor,
      preview.employeeId,
      branchId,
    );
    assertNotSelfBeneficiary(verifiedSelf, emp.userId, {
      what: "غير مصرّح باسترداد المكافأة ذاتياً",
      why: "منع تعارض المصالح يحظر على المستفيد تنفيذ استرداد مكافأته بنفسه لغير المالك",
      doThis: "اطلب من مدير مفوّض آخر أو المالك تنفيذ استرداد المكافأة",
    });

    const [b] = await tx
      .select()
      .from(employeeSpotBonuses)
      .where(eq(employeeSpotBonuses.id, input.id))
      .for("update")
      .limit(1);
    if (!b) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "تعذّر استرداد المكافأة",
          why: "سجل المكافأة المطلوب غير موجود",
          doThis: "تحقّق من رقم المكافأة وأعد المحاولة",
        }),
      });
    }

    const clientRequestId = input.clientRequestId?.trim() || null;
    const payloadHash = idempotencyHash({
      id: Number(b.id),
      paymentMethod,
      cashBucket: resolvedBucket,
      shiftId: resolvedShiftId,
      referenceNumber: externalRef,
      cardLastFour,
      reason,
    });
    if (clientRequestId) {
      const existingReceiptId = await checkIdempotency(
        tx,
        "hrEnterprise.spotBonuses.returnCash",
        clientRequestId,
        payloadHash,
      );
      if (existingReceiptId != null) {
        return {
          id: b.id,
          status: "CANCELLED" as const,
          returnReceiptId: existingReceiptId,
          idempotentReplay: true as const,
        };
      }
    }

    if (b.returnReceiptId != null && b.status === "CANCELLED") {
      if (!clientRequestId) {
        return {
          id: b.id,
          status: "CANCELLED" as const,
          returnReceiptId: Number(b.returnReceiptId),
          idempotentReplay: true as const,
        };
      }
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "تعذّر استرداد المكافأة",
          why: "هذه المكافأة مستردّة وملغاة مسبقاً بسند قبض موثّق",
          doThis: "حدّث بطاقة الموظف لمراجعة سند الاسترداد المسجّل",
        }),
      });
    }

    if (
      b.status !== "PAID" ||
      b.disbursementType !== "CASH_TREASURY" ||
      b.voucherId == null
    ) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "لا يمكن استرداد هذه المكافأة",
          why: `حالة المكافأة الحالية (${b.status}) ليست مصروفة نقدياً بسند منفّذ`,
          doThis:
            "استخدم الإلغاء الإداري للمكافآت غير المصروفة، أو تحقّق من حالة الصرف أولاً",
        }),
      });
    }

    assertMakerCheckerOrOwner(verifiedSelf, [b.createdById], {
      what: "غير مصرّح باسترداد المكافأة",
      why: "مبدأ فصل المهام (Maker-Checker) يمنع منشئ المكافأة من تنفيذ عكسها المالي دون المالك",
      doThis: "اطلب من مدير مفوّض آخر أو المالك تنفيذ استرداد المكافأة",
    });

    const [payoutReceipt] = await tx
      .select({ id: receipts.id, status: receipts.status })
      .from(receipts)
      .where(eq(receipts.id, Number(b.voucherId)))
      .for("update")
      .limit(1);
    if (!payoutReceipt || payoutReceipt.status !== "COMPLETED") {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "تعذّر استرداد المكافأة",
          why: "سند الصرف الأصلي المرتبط بالمكافأة ليس منفّذاً بحالة مكتملة",
          doThis: "راجع حالة سند الصرف الأصلي في شاشة الخزينة أولاً",
        }),
      });
    }

    const bonusAmount = money(b.amount);
    const empName = fullEmployeeName(emp);
    const returnSysRef = `${SPOT_BONUS_RETURN_REFERENCE_PREFIX}${b.id}`;
    const voucherNumber = await nextVoucherNumber(tx, "RECEIPT", branchId);
    const voucherDateYmd = todayUtcDate();
    const voucherDate = new Date(`${voucherDateYmd}T00:00:00.000Z`);
    const returnedAt = new Date();
    const refSuffix = externalRef
      ? ` · مرجع: ${externalRef}`
      : cardLastFour
        ? ` · بطاقة: *${cardLastFour}`
        : "";

    const [retRes] = await tx.insert(receipts).values({
      branchId,
      shiftId: resolvedBucket === "DRAWER" ? resolvedShiftId : null,
      cashBucket: resolvedBucket,
      direction: "IN",
      amount: toDbMoney(bonusAmount),
      paymentMethod,
      referenceNumber: returnSysRef,
      voucherNumber,
      voucherDate,
      status: "COMPLETED",
      approvalStatus: "APPROVED",
      approvedBy: actor.userId,
      approvedAt: returnedAt,
      executedBy: actor.userId,
      executedAt: returnedAt,
      createdBy: actor.userId,
      partyType: "OTHER",
      counterpartyName: empName,
      description: `استرداد مكافأة استثنائية #${b.id} — ${empName} (${reason})${refSuffix}`.slice(
        0,
        255,
      ),
      internalNote: JSON.stringify({
        kind: "EMPLOYEE_SPOT_BONUS_RETURN",
        bonusId: Number(b.id),
        payoutReceiptId: Number(b.voucherId),
        externalReference: externalRef,
        cardLastFour,
      }),
    });
    const returnReceiptId = extractInsertId(retRes);
    const signatureHash = computeSignature({
      id: returnReceiptId,
      amount: toDbMoney(bonusAmount),
      partyType: "OTHER",
      partyId: null,
      paymentMethod,
      voucherDate: voucherDateYmd,
      voucherNumber,
      createdBy: actor.userId,
      approvedBy: actor.userId,
      branchId,
    });
    await tx
      .update(receipts)
      .set({ signatureHash })
      .where(eq(receipts.id, returnReceiptId));

    const assetRole = spotBonusReturnAssetRole(paymentMethod, resolvedBucket);
    const sourceComponents: PostingSourceComponents = {
      roleDebits: { [assetRole]: bonusAmount },
      roleCredits: { SALARIES: bonusAmount },
    };
    const postingIntent = createPostingIntent(
      "PAYMENT_IN_SPOT_BONUS_RETURN",
      "PAYMENT_IN",
      signedPostingLines(assetRole, "SALARIES", bonusAmount),
      sourceComponents,
    );

    await postEntry(tx, {
      entryType: "PAYMENT_IN",
      branchId,
      receiptId: returnReceiptId,
      amount: bonusAmount,
      paymentMethod,
      postingIntent,
      postingSourceComponents: sourceComponents,
      createdBy: actor.userId,
      notes: `EMPLOYEE_SPOT_BONUS_RETURN: استرداد مكافأة استثنائية #${b.id} — ${reason}`.slice(
        0,
        255,
      ),
      dedupeKey: `EMPLOYEE_SPOT_BONUS_RETURN:${b.id}`,
    });

    await tx
      .update(employeeSpotBonuses)
      .set({
        status: "CANCELLED",
        returnReceiptId,
        returnedAt,
        returnedById: actor.userId,
        returnReason: reason.slice(0, 255),
        ...(cardLastFour ? { cardLastFour } : {}),
      })
      .where(eq(employeeSpotBonuses.id, b.id));

    if (clientRequestId) {
      await recordIdempotencyKey(
        tx,
        "hrEnterprise.spotBonuses.returnCash",
        clientRequestId,
        returnReceiptId,
        payloadHash,
      );
    }

    await logAuditTx(
      tx,
      {
        user: { id: actor.userId, branchId },
        req: undefined,
      } as unknown as Parameters<typeof logAuditTx>[1],
      {
        action: "hrEnterprise.spotBonuses.returnCash",
        entityType: "employeeSpotBonus",
        entityId: Number(b.id),
        oldValue: {
          status: b.status,
          voucherId: b.voucherId,
          amount: b.amount,
        },
        newValue: {
          status: "CANCELLED",
          returnReceiptId,
          paymentMethod,
          cashBucket: resolvedBucket,
          shiftId: resolvedShiftId,
          reason,
        },
      },
    );

    return {
      id: b.id,
      status: "CANCELLED" as const,
      returnReceiptId,
      idempotentReplay: false as const,
    };
  });
}
