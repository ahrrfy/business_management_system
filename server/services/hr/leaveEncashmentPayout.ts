import Decimal from "decimal.js";
import { and, eq, inArray, sql } from "drizzle-orm";
import { TRPCError } from "@trpc/server";
import {
  isExpenseWithinCap,
  isPaymentVoucherWithinCap,
} from "@shared/atomicPermissions";
import { appErrorMessage } from "@shared/errors";
import { fullEmployeeName } from "@shared/hr";
import {
  inboundPaymentRejectionMessage,
  isInboundPaymentMethodEnabled,
} from "@shared/inboundPaymentPolicy";
import {
  employees,
  leaveRequests,
  payrollRuns,
  receipts,
} from "../../../drizzle/schema";
import type { Tx } from "../../db";
import { extractInsertId } from "../../lib/insertId";
import {
  createPostingIntent,
  signedPostingLines,
  type PostingSourceComponents,
} from "../accounting/postingEngine";
import { logAuditTx } from "../auditService";
import { loadCurrentOperationalAuthorityTx } from "../authorization/currentOperationalAuthority";
import { baghdadToday, todayUtcDate } from "../businessDay";
import {
  checkIdempotency,
  idempotencyHash,
  recordIdempotencyKey,
} from "../idempotency";
import { postEntry } from "../ledgerService";
import { money, round2, toDbMoney } from "../money";
import {
  prelockDraftPayrollRunsForEmployeeTx,
  recomputeDraftPayrollItemTx,
} from "../payroll/recomputeDraftItem";
import { assertPeriodOpen } from "../periodLockService";
import { lockBranchMonthCloseGate } from "../reports/monthCloseGate";
import { withTx, type MaybeScopedActor } from "../tx";
import { computeSignature, nextVoucherNumber } from "../voucher/helpers";
import {
  notifyForeignShiftOwnerIfApplicableTx,
  resolveEmployeeMoneyRailTx,
  type EmployeeMoneyPaymentMethod,
} from "./employeeMoneyRail";
import {
  computeEmployeeLeaveEncashmentRates,
  encodeLeaveEncashmentEnvelope,
  LEAVE_ENCASHMENT_REFERENCE_PREFIX,
  LEAVE_ENCASHMENT_TYPE,
  parseLeaveEncashmentEnvelope,
  type LeaveEncashmentDisbursementType,
} from "./leaveEncashmentEnvelope";
import { lockHrEmployeeTx, resolveHrActorTx } from "./resourceScope";
import {
  assertNotSelfBeneficiary,
  resolveSelfDealingActorTx,
} from "./selfDealingGuard";

export interface ExecuteLeaveEncashmentInput {
  employeeId: number;
  days: number;
  disbursementType: LeaveEncashmentDisbursementType;
  payrollPeriod?: string | null;
  reason?: string | null;
  paymentMethod?: EmployeeMoneyPaymentMethod;
  cashBucket?: "TREASURY" | "DRAWER" | null;
  shiftId?: number | null;
  referenceNumber?: string | null;
  cardLastFour?: string | null;
  clientRequestId?: string | null;
}

function normalizeEncashmentOutRailInput(
  input: {
    paymentMethod?: string | null;
    cashBucket?: "TREASURY" | "DRAWER" | string | null;
    shiftId?: number | null;
    referenceNumber?: string | null;
    cardLastFour?: string | null;
  },
  defaultCashBucket: "TREASURY" | "DRAWER",
): {
  paymentMethod: EmployeeMoneyPaymentMethod;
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
        what: "طريقة صرف بدل الإجازة غير مدعومة",
        why: inboundPaymentRejectionMessage(rawMethod),
        doThis: "استخدم النقد أو البطاقة أو التحويل المصرفي أو المحفظة الإلكترونية",
      }),
    });
  }
  const paymentMethod: EmployeeMoneyPaymentMethod = rawMethod;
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
            why: "صرف بدل الإجازة بالبطاقة يتطلب آخر 4 أرقام للبطاقة أو رقم مرجع العملية",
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
              ? "صرف بدل الإجازة عبر المحفظة الإلكترونية يتطلب رقم مرجع العملية"
              : "صرف بدل الإجازة عبر التحويل المصرفي يتطلب رقم الحوالة أو الإشعار",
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

async function assertNoFinalizedPayrollRunForPeriodTx(
  tx: Tx,
  period: string,
): Promise<void> {
  const [lockedRun] = await tx
    .select({ id: payrollRuns.id, status: payrollRuns.status })
    .from(payrollRuns)
    .where(
      and(
        eq(payrollRuns.period, period),
        inArray(payrollRuns.status, ["approved", "paid"]),
      ),
    )
    .limit(1);
  if (lockedRun) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: appErrorMessage({
        what: "تعذّر إضافة تعويض الإجازة إلى مسيّر هذا الشهر",
        why: `مسيّر رواتب شهر ${period} ${lockedRun.status === "paid" ? "مدفوع" : "معتمَد"} ومغلق للتعديلات`,
        doThis: "اختر شهر مسيّر مفتوحاً أو أعد فتح المسيّر أولاً",
      }),
    });
  }
}

export async function executeLeaveEncashment(
  actor: MaybeScopedActor,
  input: ExecuteLeaveEncashmentInput,
) {
  const days = Number(input.days);
  if (!Number.isInteger(days) || days <= 0) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "عدد أيام تعويض الإجازة غير صالح",
        why: "يجب أن يكون عدد الأيام عدداً صحيحاً موجباً أكبر من صفر",
        doThis: "أدخل عدد أيام صحيح (١ فأكثر) ضمن رصيد الموظف المتاح",
      }),
    });
  }
  if (
    input.disbursementType !== "PAYROLL_ADDITION" &&
    input.disbursementType !== "DIRECT_PAYOUT"
  ) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "وضع صرف تعويض الإجازة غير صالح",
        why: "يجب اختيار الإضافة إلى مسيّر الرواتب أو الصرف المباشر",
        doThis: "حدّد وضع الصرف ثم أعد المحاولة",
      }),
    });
  }

  return withTx(async (tx) => {
    const [empPreview] = await tx
      .select({
        id: employees.id,
        branchId: employees.branchId,
        payType: employees.payType,
        salary: employees.salary,
        allowances: employees.allowances,
        dayRates: employees.dayRates,
        workSchedule: employees.workSchedule,
        annualLeaveBalance: employees.annualLeaveBalance,
      })
      .from(employees)
      .where(eq(employees.id, input.employeeId))
      .limit(1);

    if (!empPreview) {
      await resolveHrActorTx(tx, actor, "hrEnterprise.leaveEncashment.execute");
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "تعذّر تنفيذ تعويض الإجازات",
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
          what: "تعذّر تنفيذ تعويض الإجازات",
          why: "الموظف غير مرتبط بفرع عمل محدد",
          doThis: "حدّد فرع عمل للموظف أولاً",
        }),
      });
    }

    const todayYmd = baghdadToday();
    const targetPeriod =
      input.disbursementType === "PAYROLL_ADDITION"
        ? (input.payrollPeriod?.trim() || todayYmd.slice(0, 7))
        : null;
    if (targetPeriod != null && !/^\d{4}-(0[1-9]|1[0-2])$/.test(targetPeriod)) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "فترة مسيّر الرواتب غير صالحة",
          why: "يجب أن تكون الفترة بصيغة YYYY-MM",
          doThis: "اختر شهر مسيّر صحيحاً مثل 2026-06",
        }),
      });
    }

    const asOfForRate = targetPeriod ? `${targetPeriod}-01` : todayYmd;
    const previewCalc = computeEmployeeLeaveEncashmentRates(
      empPreview,
      asOfForRate,
    );
    const previewAmount = round2(previewCalc.dailyWage.times(days));
    if (previewAmount.lte(0)) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "تعذّر احتساب مبلغ تعويض الإجازة",
          why: "الأجر اليومي المحسوب للموظف يساوي صفراً",
          doThis: "تحقّق من راتب الموظف أو تسعيرة ساعات جدول دوامه أولاً",
        }),
      });
    }

    const userReason = input.reason?.trim() || null;
    const clientRequestId = input.clientRequestId?.trim() || null;

    // ── Path 1: PAYROLL_ADDITION ──
    if (input.disbursementType === "PAYROLL_ADDITION" && targetPeriod != null) {
      await lockBranchMonthCloseGate(tx, branchId);
      await assertPeriodOpen(tx, new Date(`${targetPeriod}-01T00:00:00.000Z`));

      const currentActor = await resolveHrActorTx(
        tx,
        actor,
        "hrEnterprise.leaveEncashment.execute",
      );
      const verifiedSelf = await resolveSelfDealingActorTx(tx, actor);
      const emp = await lockHrEmployeeTx(
        tx,
        currentActor,
        input.employeeId,
        branchId,
      );
      if (emp.employmentStatus === "terminated") {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: appErrorMessage({
            what: "تعذّر تسجيل تعويض الإجازات",
            why: "الموظف ليس على رأس العمل حالياً",
            doThis: "لتسوية إجازات موظف منتهية خدمته استخدم مسار تسوية نهاية الخدمة الرسمي",
          }),
        });
      }
      assertNotSelfBeneficiary(verifiedSelf, emp.userId, {
        what: "غير مصرّح بصرف تعويض إجازة ذاتي",
        why: "منع تعارض المصالح يحظر إصدار تعويض إجازة لحساب المنفّذ نفسه لغير المالك",
        doThis: "اطلب من مسؤول موارد بشرية آخر أو من المالك تنفيذ العملية",
      });

      const calc = computeEmployeeLeaveEncashmentRates(emp, asOfForRate);
      const amount = round2(calc.dailyWage.times(days));
      if (amount.lte(0)) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: appErrorMessage({
            what: "تعذّر احتساب تعويض الإجازات",
            why: "الأجر اليومي الفعّال للموظف يساوي صفراً",
            doThis: "اضبط راتب الموظف أو سعر ساعته أولاً",
          }),
        });
      }

      const payloadHash = idempotencyHash({
        employeeId: input.employeeId,
        branchId,
        days,
        amount: toDbMoney(amount),
        disbursementType: "PAYROLL_ADDITION",
        payrollPeriod: targetPeriod,
        userReason,
      });

      if (clientRequestId) {
        const existingId = await checkIdempotency(
          tx,
          "hrEnterprise.leaveEncashment.execute",
          clientRequestId,
          payloadHash,
        );
        if (existingId != null) {
          const [existingRow] = await tx
            .select()
            .from(leaveRequests)
            .where(eq(leaveRequests.id, existingId))
            .limit(1);
          const env = parseLeaveEncashmentEnvelope(existingRow?.reason);
          return {
            id: existingId,
            status: "APPROVED" as const,
            days,
            dailyWage: env?.dailyWage ?? toDbMoney(calc.dailyWage),
            amount: env?.amount ?? toDbMoney(amount),
            receiptId: null,
          };
        }
      }

      const availableBalance = new Decimal(emp.annualLeaveBalance ?? 0);
      if (availableBalance.lt(days)) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: appErrorMessage({
            what: "رصيد الإجازات السنوية غير كافٍ للتعويض",
            why: `الرصيد المتاح (${availableBalance.toFixed(2)} يوم) أقل من الأيام المطلوبة (${days} يوم)`,
            doThis: "خفّض عدد الأيام المطلوب تعويضها بما لا يتجاوز الرصيد المتاح",
          }),
        });
      }

      await assertNoFinalizedPayrollRunForPeriodTx(tx, targetPeriod);
      await prelockDraftPayrollRunsForEmployeeTx(tx, emp.id, targetPeriod);

      await tx
        .update(employees)
        .set({
          annualLeaveBalance: sql`${employees.annualLeaveBalance} - ${days}`,
        })
        .where(eq(employees.id, emp.id));

      const envelope = encodeLeaveEncashmentEnvelope({
        kind: "LEAVE_ENCASHMENT_V1",
        disbursementType: "PAYROLL_ADDITION",
        dailyWage: toDbMoney(calc.dailyWage),
        amount: toDbMoney(amount),
        payrollPeriod: targetPeriod,
        payrollRunId: null,
        receiptId: null,
        paymentMethod: null,
        cashBucket: null,
        shiftId: null,
        referenceNumber: null,
        cardLastFour: null,
        userReason,
        createdBy: currentActor.userId,
      });

      const [insRes] = await tx.insert(leaveRequests).values({
        employeeId: emp.id,
        leaveType: LEAVE_ENCASHMENT_TYPE,
        paid: true,
        fromDate: todayYmd,
        toDate: todayYmd,
        days,
        status: "approved",
        reason: envelope,
        decidedBy: currentActor.userId,
        decidedAt: new Date(),
      });
      const encashmentId = extractInsertId(insRes);

      await recomputeDraftPayrollItemTx(tx, {
        employeeId: emp.id,
        period: targetPeriod,
      });

      if (clientRequestId) {
        await recordIdempotencyKey(
          tx,
          "hrEnterprise.leaveEncashment.execute",
          clientRequestId,
          encashmentId,
          payloadHash,
        );
      }
      await logAuditTx(
        tx,
        { userId: currentActor.userId, branchId },
        {
          action: "hrEnterprise.leaveEncashment.execute",
          entityType: "leaveEncashment",
          entityId: encashmentId,
          newValue: {
            employeeId: emp.id,
            days,
            dailyWage: toDbMoney(calc.dailyWage),
            amount: toDbMoney(amount),
            disbursementType: "PAYROLL_ADDITION",
            payrollPeriod: targetPeriod,
          },
        },
      );

      return {
        id: encashmentId,
        status: "APPROVED" as const,
        days,
        dailyWage: toDbMoney(calc.dailyWage),
        amount: toDbMoney(amount),
        receiptId: null,
      };
    }

    // ── Path 2: DIRECT_PAYOUT via Unified Employee Money Rail (Role Matrix §3.4) ──
    const previewAuthority = await loadCurrentOperationalAuthorityTx(
      tx,
      actor.userId,
    );
    const normalizedRail = normalizeEncashmentOutRailInput(
      input,
      previewAuthority.isOwner ? "TREASURY" : "DRAWER",
    );
    const canAttemptDirectOut =
      previewAuthority.isOwner ||
      (normalizedRail.paymentMethod === "CASH" &&
        normalizedRail.cashBucket === "DRAWER");
    if (!canAttemptDirectOut) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: appErrorMessage({
          what: "الصرف المباشر من الخزينة أو المصرف محصور بالمالك",
          why: "لا تملك صلاحية السحب المباشر من الخزينة أو الحسابات غير النقدية لغير المالك",
          doThis:
            "اختر «إضافة إلى مسيّر الرواتب» أو اصرف نقداً من درج ورديتك المفتوحة ضمن سقف صلاحيتك",
        }),
      });
    }

    // Step 1: monthCloseSequence
    await lockBranchMonthCloseGate(tx, branchId);
    await assertPeriodOpen(tx, new Date());

    // Step 2 & 3: CashSource FOR UPDATE + users FOR SHARE (defer live cash check until Step 8)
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
        amount: previewAmount,
        paymentMethod: normalizedRail.paymentMethod,
        cashBucket: normalizedRail.cashBucket,
        shiftId: normalizedRail.shiftId,
        referenceNumber: normalizedRail.referenceNumber,
        cardLastFour: normalizedRail.cardLastFour,
        allowAnyOpenBranchShiftForOwner: true,
        makerUserIds: [actor.userId],
        operation: "صرف تعويض إجازات فوري",
        deferLiveCashCheck: true,
      },
    );

    const currentActor = await resolveHrActorTx(
      tx,
      actor,
      "hrEnterprise.leaveEncashment.execute",
    );
    const actorAuthority = await loadCurrentOperationalAuthorityTx(
      tx,
      actor.userId,
    );
    const isEffectiveOwner =
      rail.isVerifiedOwner && actorAuthority.isOwner === true;
    const withinCap =
      isEffectiveOwner ||
      (isPaymentVoucherWithinCap(rail.amountDb, actorAuthority.explicitCaps) &&
        isExpenseWithinCap(rail.amountDb, actorAuthority.explicitCaps));
    if (
      !isEffectiveOwner &&
      (rail.paymentMethod !== "CASH" ||
        rail.cashBucket !== "DRAWER" ||
        rail.isForeignShift ||
        !withinCap)
    ) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: appErrorMessage({
          what: "يتجاوز مبلغ التعويض سقف الصرف المباشر المصرّح به",
          why: "الصرف النقدي المباشر لغير المالك محصور بدرج ورديته المفتوحة وضمن سقف السند/المصروف",
          doThis: "اختر «إضافة إلى مسيّر الرواتب» أو اطلب من المالك تنفيذ الصرف المباشر",
        }),
      });
    }

    // Step 4: employees FOR UPDATE
    const emp = await lockHrEmployeeTx(
      tx,
      currentActor,
      input.employeeId,
      branchId,
    );
    if (emp.employmentStatus === "terminated") {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "تعذّر صرف تعويض الإجازات",
          why: "الموظف ليس على رأس العمل حالياً",
          doThis: "لتسوية إجازات موظف منتهية خدمته استخدم مسار تسوية نهاية الخدمة الرسمي",
        }),
      });
    }
    assertNotSelfBeneficiary(
      { userId: actor.userId, isOwner: isEffectiveOwner },
      emp.userId,
      {
        what: "غير مصرّح بصرف تعويض إجازة ذاتي",
        why: "منع تعارض المصالح يحظر صرف تعويض إجازة لحساب المنفّذ نفسه لغير المالك",
        doThis: "اطلب من مسؤول موارد بشرية آخر أو من المالك تنفيذ الصرف",
      },
    );

    const lockedCalc = computeEmployeeLeaveEncashmentRates(emp, asOfForRate);
    const lockedAmount = round2(lockedCalc.dailyWage.times(days));
    if (!lockedAmount.eq(previewAmount)) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "تغيّر أجر الموظف أثناء تجهيز الصرف",
          why: "جرى تعديل راتب أو جدول دوام الموظف بالتزامن مع عملية الصرف",
          doThis: "حدّث الصفحة وتحقّق من المبلغ الجديد ثم أعد المحاولة",
        }),
      });
    }

    const payloadHash = idempotencyHash({
      employeeId: input.employeeId,
      branchId,
      days,
      amount: rail.amountDb,
      disbursementType: "DIRECT_PAYOUT",
      paymentMethod: rail.paymentMethod,
      cashBucket: rail.cashBucket,
      shiftId: rail.shiftId,
      referenceNumber: rail.referenceNumber,
      cardLastFour: rail.cardLastFour,
      userReason,
    });

    if (clientRequestId) {
      const existingId = await checkIdempotency(
        tx,
        "hrEnterprise.leaveEncashment.execute",
        clientRequestId,
        payloadHash,
      );
      if (existingId != null) {
        const [existingRow] = await tx
          .select()
          .from(leaveRequests)
          .where(eq(leaveRequests.id, existingId))
          .limit(1);
        const env = parseLeaveEncashmentEnvelope(existingRow?.reason);
        return {
          id: existingId,
          status: "PAID" as const,
          days,
          dailyWage: env?.dailyWage ?? toDbMoney(lockedCalc.dailyWage),
          amount: env?.amount ?? rail.amountDb,
          receiptId: env?.receiptId ?? null,
        };
      }
    }

    const availableBalance = new Decimal(emp.annualLeaveBalance ?? 0);
    if (availableBalance.lt(days)) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "رصيد الإجازات السنوية غير كافٍ للتعويض",
          why: `الرصيد المتاح (${availableBalance.toFixed(2)} يوم) أقل من الأيام المطلوبة (${days} يوم)`,
          doThis: "خفّض عدد الأيام المطلوب تعويضها بما لا يتجاوز الرصيد المتاح",
        }),
      });
    }

    // Step 8: Live cash sufficiency check + decrement balance + leaveRequests + receipt + postEntry
    await rail.assertCashOutReadyTx(rail.amount);

    await tx
      .update(employees)
      .set({
        annualLeaveBalance: sql`${employees.annualLeaveBalance} - ${days}`,
      })
      .where(eq(employees.id, emp.id));

    const [insRes] = await tx.insert(leaveRequests).values({
      employeeId: emp.id,
      leaveType: LEAVE_ENCASHMENT_TYPE,
      paid: true,
      fromDate: todayYmd,
      toDate: todayYmd,
      days,
      status: "approved",
      reason: "{}",
      decidedBy: currentActor.userId,
      decidedAt: new Date(),
    });
    const encashmentId = extractInsertId(insRes);

    const sysRef = `${LEAVE_ENCASHMENT_REFERENCE_PREFIX}${encashmentId}`;
    const voucherNumber = await nextVoucherNumber(tx, "PAYMENT", branchId);
    const voucherDateYmd = todayUtcDate();
    const voucherDate = new Date(`${voucherDateYmd}T00:00:00.000Z`);
    const paidAt = new Date();
    const empName = fullEmployeeName(emp);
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
      approvedBy: currentActor.userId,
      approvedAt: paidAt,
      executedBy: currentActor.userId,
      executedAt: paidAt,
      createdBy: currentActor.userId,
      partyType: "OTHER",
      counterpartyName: empName,
      description:
        `صرف تعويض إجازات (${days} يوم) #${encashmentId} — ${empName}${refSuffix}`.slice(
          0,
          255,
        ),
      internalNote: JSON.stringify({
        kind: "EMPLOYEE_LEAVE_ENCASHMENT",
        encashmentId,
        days,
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
      createdBy: currentActor.userId,
      approvedBy: currentActor.userId,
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
      createdBy: currentActor.userId,
      notes: `EMPLOYEE_LEAVE_ENCASHMENT_CASH: صرف تعويض إجازات #${encashmentId}`,
      dedupeKey: `EMPLOYEE_LEAVE_ENCASHMENT_CASH:${encashmentId}`,
    });

    const finalizedEnvelope = encodeLeaveEncashmentEnvelope({
      kind: "LEAVE_ENCASHMENT_V1",
      disbursementType: "DIRECT_PAYOUT",
      dailyWage: toDbMoney(lockedCalc.dailyWage),
      amount: rail.amountDb,
      payrollPeriod: null,
      payrollRunId: null,
      receiptId,
      paymentMethod: rail.paymentMethod,
      cashBucket: rail.cashBucket,
      shiftId: rail.shiftId,
      referenceNumber: rail.referenceNumber ?? sysRef,
      cardLastFour: rail.cardLastFour,
      userReason,
      createdBy: currentActor.userId,
      paidAt: paidAt.toISOString(),
    });
    await tx
      .update(leaveRequests)
      .set({ reason: finalizedEnvelope })
      .where(eq(leaveRequests.id, encashmentId));

    await notifyForeignShiftOwnerIfApplicableTx(tx, rail, {
      actorUserId: currentActor.userId,
      summary: `صرف تعويض إجازات بقيمة ${rail.amountDb} د.ع للموظف ${empName}`,
      eventKey: `foreign-shift-leave-enc:${encashmentId}`,
      entityType: "leaveEncashment",
      entityId: encashmentId,
    });

    if (clientRequestId) {
      await recordIdempotencyKey(
        tx,
        "hrEnterprise.leaveEncashment.execute",
        clientRequestId,
        encashmentId,
        payloadHash,
      );
    }
    await logAuditTx(
      tx,
      { userId: currentActor.userId, branchId },
      {
        action: "hrEnterprise.leaveEncashment.execute",
        entityType: "leaveEncashment",
        entityId: encashmentId,
        newValue: {
          employeeId: emp.id,
          days,
          dailyWage: toDbMoney(lockedCalc.dailyWage),
          amount: rail.amountDb,
          disbursementType: "DIRECT_PAYOUT",
          receiptId,
        },
      },
    );

    return {
      id: encashmentId,
      status: "PAID" as const,
      days,
      dailyWage: toDbMoney(lockedCalc.dailyWage),
      amount: rail.amountDb,
      receiptId,
    };
  });
}
