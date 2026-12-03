import { and, desc, eq, sql } from "drizzle-orm";
import { TRPCError } from "@trpc/server";
import { appErrorMessage } from "@shared/errors";
import { fullEmployeeName } from "@shared/hr";
import {
  employeeSpotBonuses,
  employees,
  payrollRuns,
  receipts,
  shifts,
  users,
} from "../../drizzle/schema";
import { getDb } from "../db";
import { withTx, type Actor, type MaybeScopedActor } from "./tx";
import { money, toDbMoney } from "./money";
import { extractInsertId } from "../lib/insertId";
import { openShiftIdTx } from "./shiftService";
import { postEntry } from "./ledgerService";
import {
  createPostingIntent,
  signedPostingLines,
  type PostingSourceComponents,
} from "./accounting/postingEngine";
import {
  assertCashOutAvailable,
  assertApprovedTreasuryOutAvailable,
  authorizeExternalTreasuryDisbursement,
  lockCashSourceForUpdate,
} from "./cash/cashAvailability";
import { logAuditTx } from "./auditService";
import {
  checkIdempotency,
  idempotencyHash,
  recordIdempotencyKey,
} from "./idempotency";
import {
  isExpenseWithinCap,
  isPaymentVoucherWithinCap,
} from "@shared/atomicPermissions";
import { isRolloutOn } from "../config/rolloutFlags";
import { planApproval } from "./approval/ownerGate";
import { loadCurrentOperationalAuthorityTx } from "./authorization/currentOperationalAuthority";
import { baghdadToday, todayUtcDate } from "./businessDay";
import {
  assertHrBranch,
  lockHrEmployeeTx,
  resolveHrActorTx,
} from "./hr/resourceScope";
import { lockBranchMonthCloseGate } from "./reports/monthCloseGate";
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
export type SpotBonusStatus = "DRAFT" | "APPROVED" | "PAID" | "CANCELLED" | "PENDING_APPROVAL";

export interface CreateSpotBonusInput {
  employeeId: number;
  amount: string | number;
  reason: string;
  decisionNumber?: string | null;
  disbursementType?: SpotBonusDisbursementType;
}

/** تسجيل مكافأة استثنائية فورية (مسودة). */
export async function createSpotBonus(
  actor: MaybeScopedActor,
  input: CreateSpotBonusInput,
) {
  return withTx(async (tx) => {
    const currentActor = await resolveHrActorTx(
      tx,
      actor,
      "hrEnterprise.spotBonuses.create",
    );
    const emp = await lockHrEmployeeTx(tx, currentActor, input.employeeId);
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
    if (
      !currentActor.isOwner &&
      emp.userId != null &&
      Number(emp.userId) === currentActor.userId
    ) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: appErrorMessage({
          what: "غير مصرح باصدار مكافاة ذاتية",
          why: "منع تعارض المصالح يحظر اصدار مكافاة لحساب المنفذ نفسه لغير المالك",
          doThis: "اطلب من مدير مفوض اخر او المالك تسجيل المكافاة",
        }),
      });
    }

    const amt = money(input.amount);
    if (amt.lte(0)) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "مبلغ المكافأة غير صحيح",
          why: "يجب أن يكون مبلغ المكافأة أكبر من صفر",
          doThis: "أدخل مبلغ مكافأة صالح وموجب",
        }),
      });
    }

    const branchId = emp.branchId ?? currentActor.branchId;
    if (!branchId) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعذّر تسجيل المكافأة",
          why: "الموظف غير مرتبط بفرع عمل محدد لصرف المكافأة من خزينته",
          doThis: "حدّد فرع عمل للموظف قبل إصدار المكافأة",
        }),
      });
    }

    const [res] = await tx.insert(employeeSpotBonuses).values({
      employeeId: input.employeeId,
      branchId,
      amount: toDbMoney(amt),
      reason: input.reason.trim(),
      decisionNumber: input.decisionNumber?.trim() || null,
      disbursementType: input.disbursementType ?? "CASH_TREASURY",
      status: "DRAFT",
      createdById: currentActor.userId,
    });

    return { id: res.insertId, status: "DRAFT" };
  });
}

/** اعتماد المكافأة الفورية (Maker-Checker). */
export async function approveSpotBonus(
  actor: MaybeScopedActor,
  id: number,
) {
  return withTx(async (tx) => {
    const currentActor = await resolveHrActorTx(
      tx,
      actor,
      "hrEnterprise.spotBonuses.approve",
    );
    const [preview] = await tx
      .select()
      .from(employeeSpotBonuses)
      .where(eq(employeeSpotBonuses.id, id))
      .limit(1);

    if (!preview) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "تعذّر اعتماد المكافأة",
          why: "سجل المكافأة المطلوب غير موجود",
          doThis: "تحقّق من رقم المكافأة من الجدول وأعد المحاولة",
        }),
      });
    }
    assertHrBranch(currentActor, preview.branchId);
    if (preview.disbursementType === "PAYROLL_ADDITION") {
      const period = baghdadToday().slice(0, 7);
      const [existingRun] = await currentSpotBonusSourceLock(
        tx
          .select({ id: payrollRuns.id, status: payrollRuns.status })
          .from(payrollRuns)
          .where(eq(payrollRuns.period, period))
          .for("update", { noWait: true })
          .limit(1),
      );
      if (existingRun) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: appErrorMessage({
            what: "لا يمكن اعتماد إضافة راتب بعد إنشاء مسيّر الشهر",
            why: `يوجد مسيّر ${existingRun.status} لشهر ${period} ولن يلتقط المكافأة في لقطته الحالية`,
            doThis: existingRun.status === "draft"
              ? "احذف المسودة غير المعتمدة، اعتمد المكافأة، ثم ولّد المسيّر من جديد"
              : "استخدم مسار تصحيح الرواتب الموثق ولا تغيّر لقطة معتمدة بصمت",
          }),
        });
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

    const emp = await lockHrEmployeeTx(
      tx,
      currentActor,
      b.employeeId,
      b.branchId,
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
    if (
      !currentActor.isOwner &&
      emp.userId != null &&
      Number(emp.userId) === currentActor.userId
    ) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: appErrorMessage({
          what: "غير مصرح باعتماد المكافاة",
          why: "منع تعارض المصالح يحظر على المستفيد اعتماد مكافاته بنفسه لغير المالك",
          doThis: "اطلب من مدير مفوض اخر او المالك اعتماد المكافاة",
        }),
      });
    }
    if (
      !currentActor.isOwner &&
      b.createdById === currentActor.userId &&
      currentActor.role !== "admin"
    ) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: appErrorMessage({
          what: "غير مصرّح باعتماد المكافأة",
          why: "مبدأ فصل المهام (Maker-Checker): لا يجوز لمنشئ المكافأة اعتمادها بنفسه",
          doThis: "اطلب من مدير آخر أو مسؤول الصلاحيات اعتماد المكافأة",
        }),
      });
    }

    await tx
      .update(employeeSpotBonuses)
      .set({
        status: "APPROVED",
        approvedById: currentActor.userId,
        approvedAt: sql`NOW()`,
      })
      .where(eq(employeeSpotBonuses.id, id));

    return { id, status: "APPROVED" };
  });
}

export async function cancelSpotBonus(
  actor: MaybeScopedActor,
  input: { id: number; reason?: string | null },
) {
  return withTx(async (tx) => {
    const currentActor = await resolveHrActorTx(
      tx,
      actor,
      "hrEnterprise.spotBonuses.cancel",
    );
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
          what: "تعذر الغاء المكافاة",
          why: "سجل المكافاة المطلوب غير موجود",
          doThis: "حدث بطاقة الموظف واعد المحاولة",
        }),
      });
    }
    assertHrBranch(currentActor, preview.branchId);
    const emp = await lockHrEmployeeTx(
      tx,
      currentActor,
      preview.employeeId,
      preview.branchId,
    );
    if (
      !currentActor.isOwner &&
      emp.userId != null &&
      Number(emp.userId) === currentActor.userId
    ) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: appErrorMessage({
          what: "غير مصرح بالغاء المكافاة ذاتيا",
          why: "منع تعارض المصالح يحظر على المستفيد الغاء مكافاته بنفسه لغير المالك",
          doThis: "اطلب من مدير مفوض اخر او المالك الغاء المكافاة",
        }),
      });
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
    await tx
      .update(employeeSpotBonuses)
      .set({
        status: "CANCELLED",
        ...(input.reason?.trim() ? { reason: `${b.reason} [ملغاة: ${input.reason.trim()}]`.slice(0, 255) } : {}),
      })
      .where(eq(employeeSpotBonuses.id, b.id));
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
  shiftId?: number | null;
  cashBucket?: "TREASURY" | "DRAWER";
}

/** صرف المكافأة الاستثنائية نقداً (من الخزينة أو الدرج). */
export async function paySpotBonusCash(
  actor: MaybeScopedActor,
  input: PaySpotBonusCashInput,
) {
  return withTx(async (tx) => {
    await resolveHrActorTx(tx, actor, "hrEnterprise.spotBonuses.payCash");
    const actorAuthority = await loadCurrentOperationalAuthorityTx(
      tx,
      actor.userId,
    );
    const [b] = await tx
      .select()
      .from(employeeSpotBonuses)
      .where(eq(employeeSpotBonuses.id, input.id))
      .for("update");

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

    const isVerifiedOwner = actorAuthority.isOwner;
    const effectiveBranchId = isVerifiedOwner
      ? actorAuthority.branchId
      : (actorAuthority.branchId ?? actor.branchId ?? null);

    if (
      !isVerifiedOwner &&
      (effectiveBranchId == null || b.branchId !== effectiveBranchId)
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

    if (b.status !== "APPROVED") {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "لا يمكن صرف المكافأة",
          why: `حالة المكافأة الحالية هي (${b.status}) وليست معتمدة`,
          doThis: "يجب اعتماد المكافأة أولاً قبل صرفها، أو قد تكون مصروفة مسبقاً",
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

    const bonusAmount = money(b.amount);
    if (bonusAmount.lte(0)) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعذّر صرف المكافأة",
          why: "مبلغ المكافأة غير صالح أو صفر",
          doThis: "تحقّق من بيانات المكافأة",
        }),
      });
    }

    const branchId = b.branchId;
    await lockBranchMonthCloseGate(tx, Number(branchId));
    const cashBucket = input.cashBucket ?? "TREASURY";
    let shiftId: number | null = null;

    if (cashBucket === "DRAWER") {
      shiftId = input.shiftId ?? (await openShiftIdTx(tx, actor.userId, branchId));
      if (!shiftId) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: appErrorMessage({
            what: "تعذّر صرف المكافأة من الدرج",
            why: "لا توجد وردية مفتوحة للصرف من درجها",
            doThis: "افتح وردية أولاً أو اختر الصرف من الخزينة الرئيسية",
          }),
        });
      }

      const [shift] = await tx
        .select()
        .from(shifts)
        .where(eq(shifts.id, shiftId))
        .for("update");

      if (!shift) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: appErrorMessage({
            what: "تعذّر صرف المكافأة",
            why: "الوردية المحددة غير موجودة",
            doThis: "تحقّق من معرف الوردية",
          }),
        });
      }

      if (shift.status !== "OPEN") {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: appErrorMessage({
            what: "تعذّر صرف المكافأة من الدرج",
            why: "الوردية المحددة مغلقة",
            doThis: "اختر وردية مفتوحة حالياً للصرف من درجها",
          }),
        });
      }

      if (shift.branchId !== branchId) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: appErrorMessage({
            what: "تعذّر صرف المكافأة",
            why: "الوردية المحددة لا تنتمي لنفس فرع المكافأة",
            doThis: "تأكد من اختيار وردية تابعة لنفس الفرع",
          }),
        });
      }

      if (Number(shift.userId) !== actor.userId) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: appErrorMessage({
            what: "تعذر صرف المكافاة من درج مستخدم اخر",
            why: "الوردية المفتوحة المحددة مسجلة باسم مستخدم اخر ولا يجوز السحب من درجها",
            doThis: "افتح ورديتك الخاصة واصرف من درجك المباشر فقط",
          }),
        });
      }
    }

    if (cashBucket === "TREASURY") {
      const treasuryApproval = await authorizeExternalTreasuryDisbursement(tx, {
        actor: {
          userId: actor.userId,
          branchId: isVerifiedOwner ? branchId : (effectiveBranchId ?? branchId),
          role: actor.role,
          isOwner: isVerifiedOwner,
        },
        makerUserIds: [b.createdById],
        branchIds: [branchId],
        operation: "صرف مكافأة استثنائية فورية من الخزينة",
      });
      await assertApprovedTreasuryOutAvailable(
        tx,
        {
          branchId,
          amount: toDbMoney(bonusAmount),
          operation: "صرف مكافأة استثنائية فورية",
        },
        treasuryApproval,
      );
    } else {
      await assertCashOutAvailable(tx, {
        branchId,
        cashBucket: "DRAWER",
        shiftId,
        amount: toDbMoney(bonusAmount),
        operation: "صرف مكافأة استثنائية فورية من الدرج",
      });
    }

    const [emp] = await tx
      .select({
        id: employees.id,
        userId: employees.userId,
        employmentStatus: employees.employmentStatus,
        firstName: employees.firstName,
        fatherName: employees.fatherName,
        grandfatherName: employees.grandfatherName,
        lastName: employees.lastName,
      })
      .from(employees)
      .where(eq(employees.id, b.employeeId))
      .limit(1);

    if (!emp || emp.employmentStatus !== "active") {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "تعذر صرف المكافاة",
          why: "الموظف لم يعد على راس العمل بحالة نشطة",
          doThis: "الغ المكافاة او راجع الحالة الوظيفية للموظف",
        }),
      });
    }
    if (
      !isVerifiedOwner &&
      emp.userId != null &&
      Number(emp.userId) === actor.userId
    ) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: appErrorMessage({
          what: "غير مصرح بصرف المكافاة ذاتيا",
          why: "منع تعارض المصالح يحظر على المستفيد صرف مكافاته النقدية لنفسه لغير المالك",
          doThis: "اطلب من امين صندوق اخر او المالك تنفيذ الصرف النقدي",
        }),
      });
    }

    const empName = fullEmployeeName(emp);
    const referenceNumber = `${SPOT_BONUS_REFERENCE_PREFIX}${b.id}`;

    if (b.voucherId != null && !isVerifiedOwner) {
      const [existingPending] = await tx
        .select({ id: receipts.id, status: receipts.status, approvalStatus: receipts.approvalStatus })
        .from(receipts)
        .where(eq(receipts.id, Number(b.voucherId)))
        .for("share")
        .limit(1);
      if (existingPending && existingPending.status === "PENDING" && existingPending.approvalStatus === "PENDING_APPROVAL") {
        return {
          id: b.id,
          status: "PENDING_APPROVAL" as const,
          receiptId: Number(existingPending.id),
          amount: toDbMoney(bonusAmount),
          pendingApproval: true,
        };
      }
    }

    const withinCap =
      isVerifiedOwner ||
      (isPaymentVoucherWithinCap(toDbMoney(bonusAmount), actorAuthority.caps) &&
        isExpenseWithinCap(toDbMoney(bonusAmount), actorAuthority.caps));
    const ownerPlan = planApproval({
      actor: { isOwner: isVerifiedOwner },
      trigger: "MONEY_OUT",
    });
    const requiresPendingApproval =
      !isVerifiedOwner &&
      (!withinCap || (isRolloutOn("ownerOnlyApproval") && !ownerPlan.executeNow));

    const voucherNumber = await nextVoucherNumber(tx, "PAYMENT", Number(branchId));
    const voucherDateYmd = todayUtcDate();
    const voucherDate = new Date(`${voucherDateYmd}T00:00:00.000Z`);

    if (requiresPendingApproval) {
      const [pendingRes] = await tx.insert(receipts).values({
        branchId,
        shiftId: cashBucket === "DRAWER" ? shiftId : null,
        cashBucket,
        direction: "OUT",
        amount: toDbMoney(bonusAmount),
        paymentMethod: "CASH",
        referenceNumber,
        voucherNumber,
        voucherDate,
        status: "PENDING",
        approvalStatus: "PENDING_APPROVAL",
        approvedBy: null,
        approvedAt: null,
        createdBy: actor.userId,
        partyType: "OTHER",
        counterpartyName: empName,
        description: `صرف مكافاة استثنائية #${b.id} — ${empName}`,
      });
      const pendingReceiptId = extractInsertId(pendingRes);
      const pendingSig = computeSignature({
        id: pendingReceiptId,
        amount: toDbMoney(bonusAmount),
        partyType: "OTHER",
        partyId: null,
        paymentMethod: "CASH",
        voucherDate: voucherDateYmd,
        voucherNumber,
        createdBy: actor.userId,
        approvedBy: null,
        branchId: Number(branchId),
      });
      await tx
        .update(receipts)
        .set({ signatureHash: pendingSig })
        .where(eq(receipts.id, pendingReceiptId));
      await tx
        .update(employeeSpotBonuses)
        .set({
          voucherId: pendingReceiptId,
          paymentMethod: "CASH",
          cashBucket,
          shiftId: cashBucket === "DRAWER" ? shiftId : null,
          referenceNumber,
        })
        .where(eq(employeeSpotBonuses.id, b.id));
      return {
        id: b.id,
        status: "PENDING_APPROVAL" as const,
        receiptId: pendingReceiptId,
        amount: toDbMoney(bonusAmount),
        pendingApproval: true,
      };
    }

    const [receiptRes] = await tx.insert(receipts).values({
      branchId,
      shiftId: cashBucket === "DRAWER" ? shiftId : null,
      cashBucket,
      direction: "OUT",
      amount: toDbMoney(bonusAmount),
      paymentMethod: "CASH",
      referenceNumber,
      voucherNumber,
      voucherDate,
      status: "COMPLETED",
      approvalStatus: "APPROVED",
      approvedBy: actor.userId,
      approvedAt: new Date(),
      executedBy: actor.userId,
      executedAt: new Date(),
      createdBy: actor.userId,
      partyType: "OTHER",
      counterpartyName: empName,
      description: `صرف مكافاة استثنائية #${b.id} — ${empName}`,
    });
    const receiptId = extractInsertId(receiptRes);
    const signatureHash = computeSignature({
      id: receiptId,
      amount: toDbMoney(bonusAmount),
      partyType: "OTHER",
      partyId: null,
      paymentMethod: "CASH",
      voucherDate: voucherDateYmd,
      voucherNumber,
      createdBy: actor.userId,
      approvedBy: actor.userId,
      branchId: Number(branchId),
    });
    await tx
      .update(receipts)
      .set({ signatureHash })
      .where(eq(receipts.id, receiptId));

    const assetRole = cashBucket === "DRAWER" ? "CASH" : "TREASURY_CASH";
    const sourceComponents: PostingSourceComponents = {
      roleDebits: { SALARIES: bonusAmount },
      roleCredits: { [assetRole]: bonusAmount },
    };
    const postingIntent = createPostingIntent(
      "PAYMENT_OUT_EXPENSE",
      "PAYMENT_OUT",
      signedPostingLines("SALARIES", assetRole, bonusAmount),
      sourceComponents,
    );

    await postEntry(tx, {
      entryType: "PAYMENT_OUT",
      branchId,
      receiptId,
      amount: bonusAmount,
      paymentMethod: "CASH",
      postingIntent,
      postingSourceComponents: sourceComponents,
      createdBy: actor.userId,
      notes: `EMPLOYEE_SPOT_BONUS_CASH: صرف مكافأة استثنائية #${b.id}`,
      dedupeKey: `EMPLOYEE_SPOT_BONUS_CASH:${b.id}`,
    });

    await tx
      .update(employeeSpotBonuses)
      .set({
        status: "PAID",
        voucherId: receiptId,
        paymentMethod: "CASH",
        cashBucket,
        shiftId: cashBucket === "DRAWER" ? shiftId : null,
        referenceNumber,
        paidAt: new Date(),
      })
      .where(eq(employeeSpotBonuses.id, b.id));

    return { id: b.id, status: "PAID", receiptId };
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
    const actorAuthority = await loadCurrentOperationalAuthorityTx(
      tx,
      actor.userId,
    );
    const isVerifiedOwner = actorAuthority.isOwner === true;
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
          doThis: "استرد المبلغ في درج ورديتك الشخصية أو اطلب تنفيذ الاسترداد من المالك",
        }),
      });
    }

    const emp = await lockHrEmployeeTx(
      tx,
      currentActor,
      preview.employeeId,
      branchId,
    );
    if (
      !isVerifiedOwner &&
      emp.userId != null &&
      Number(emp.userId) === actor.userId
    ) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: appErrorMessage({
          what: "غير مصرّح باسترداد المكافأة ذاتياً",
          why: "منع تعارض المصالح يحظر على المستفيد تنفيذ استرداد مكافأته بنفسه لغير المالك",
          doThis: "اطلب من مدير مفوّض آخر أو المالك تنفيذ استرداد المكافأة",
        }),
      });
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

    if (b.status !== "PAID" || b.disbursementType !== "CASH_TREASURY" || b.voucherId == null) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "لا يمكن استرداد هذه المكافأة",
          why: `حالة المكافأة الحالية (${b.status}) ليست مصروفة نقدياً بسند منفّذ`,
          doThis: "استخدم الإلغاء الإداري للمكافآت غير المصروفة، أو تحقّق من حالة الصرف أولاً",
        }),
      });
    }

    if (!isVerifiedOwner && Number(b.createdById) === actor.userId) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: appErrorMessage({
          what: "غير مصرّح باسترداد المكافأة",
          why: "مبدأ فصل المهام (Maker-Checker) يمنع منشئ المكافأة من تنفيذ عكسها المالي دون المالك",
          doThis: "اطلب من مدير مفوّض آخر أو المالك تنفيذ استرداد المكافأة",
        }),
      });
    }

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

