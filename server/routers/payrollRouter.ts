/* ============================================================================
 * موجّه tRPC للرواتب — وحدة الموارد البشرية (server/routers/payrollRouter.ts)
 * القراءة بصلاحية hr/READ والكتابة بـ hr/FULL (requireModule). كل كتابة تُدقَّق (logAudit).
 * يُركَّب من قائد التكامل تحت namespace: trpc.payroll
 * ========================================================================== */
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { and, eq, inArray } from "drizzle-orm";
import { employeePenalties, employees, payrollItems, payrollRuns } from "../../drizzle/schema";
import { logAudit } from "../services/auditService";
import { createAppNotification } from "../services/appNotificationService";
import { actorSuffix } from "@shared/notificationActorLabel";
import * as adv from "../services/advances";
import * as svc from "../services/payrollService";
import * as legal from "../services/payrollLegalService";
import { getPayrollSummary } from "../services/reportsHrService";
import { getCommissionPayrollReadiness } from "../services/commissions/payrollReadiness";
import { listCommissionRunApprovalRequests } from "../services/commissions/runApprovals";
import { managerProcedure, ownerProcedure, protectedProcedure, requireModule, router, selfServiceProcedure } from "../trpc";
import { nonNegMoneyString, percentString, positiveMoneyString } from "../lib/schemas";
import { isDupEntry } from "@shared/errorMap.ar";
import { appErrorMessage } from "@shared/errors";
import { requireDb } from "../services/tx";
import * as loanSvc from "../services/employeeLoanService";
import { getEmployeeAdvanceCapacity } from "../services/employeeAdvanceCapacityService";
import { baghdadToday } from "../services/businessDay";
import {
  activeEmployeeSalaryPaidAtSql,
  listActivePayrollNotificationRecipients,
} from "../services/payroll/queries";
import { readLockedPenaltyBreakdownsTx } from "../services/payroll/penaltyRead";
import { listHistoricalAttendanceCandidates } from "../services/hr/payrollHistoricalAttendanceCandidates";
import { attestHistoricalAttendanceExemption } from "../services/hr/payrollHistoricalAttendanceCorrection";
import { attestHistoricalPenalty, previewHistoricalPenaltyAttestation } from "../services/payroll/historicalPenaltyAttestation";

const hrRead = protectedProcedure.use(requireModule("hr", "READ"));
const hrWrite = protectedProcedure.use(requireModule("hr", "FULL"));
const ownerHrRead = ownerProcedure.use(requireModule("hr", "READ"));
const ownerHrWrite = ownerProcedure.use(requireModule("hr", "FULL"));

const moneyStr = z.string().trim().regex(/^\d+(\.\d{1,2})?$/, "قيمة مالية غير صالحة");
const period = z.string().trim().regex(/^\d{4}-(0[1-9]|1[0-2])$/, "الشهر يجب أن يكون بصيغة YYYY-MM");
const ymd = z.string().trim().regex(/^\d{4}-\d{2}-\d{2}$/, "التاريخ يجب أن يكون بصيغة YYYY-MM-DD");
const payrollPaymentMethod = z.enum(["CASH", "CARD", "TRANSFER", "WALLET"]);
const advanceRepaymentEvidence = z.object({
  paymentMethod: payrollPaymentMethod,
  cashBucket: z.enum(["DRAWER", "TREASURY"]).nullish(),
  shiftId: z.number().int().positive().nullish(),
  referenceNumber: z.string().trim().max(100).nullish(),
  cardLastFour: z.string().trim().max(4).nullish(),
  transactionDate: ymd,
  evidenceNote: z.string().trim().min(10).max(500),
  clientRequestId: z.string().trim().min(8).max(80).regex(/^[A-Za-z0-9._:-]+$/),
});

function scopedPayrollBranch(
  user: {
    isOwner?: boolean | null;
    role: string;
    branchId?: number | null;
  },
  allowCentralRead = false,
): number | undefined {
  if (user.isOwner || user.role === "admin") return undefined;
  if (
    allowCentralRead &&
    user.branchId == null &&
    (user.role === "accountant" || user.role === "auditor")
  ) {
    return undefined;
  }
  const branchId = Number(user.branchId ?? 0);
  if (!Number.isInteger(branchId) || branchId <= 0) {
    throw new TRPCError({ code: "FORBIDDEN", message: "نطاق الفرع مطلوب." });
  }
  return branchId;
}

function isAdvanceCapacityReadBlock(error: unknown): error is TRPCError {
  if (!(error instanceof TRPCError)) return false;
  return (
    (error.code === "PRECONDITION_FAILED" &&
      error.message.includes("الموظف ليس على رأس العمل بحالة نشطة")) ||
    (error.code === "FORBIDDEN" &&
      error.message.includes("الفترة المالية مُقفَلة حتى"))
  );
}

function blockedAdvanceCapacity(
  employeeId: number,
  scopedBranchId: number | undefined,
  error: TRPCError,
) {
  const asOf = baghdadToday();
  return {
    employeeId,
    // المالك قد يقرأ الرصيد عبر الفروع؛ لا نختلق فرعاً حين يتعذر احتساب الحد.
    branchId: scopedBranchId ?? null,
    period: asOf.slice(0, 7),
    asOf,
    earnedCompensation: "0.00",
    approvedAdditions: "0.00",
    mandatoryDeductions: "0.00",
    existingSalaryAdvances: "0.00",
    otherEmployeeDeductions: "0.00",
    reservedRequests: "0.00",
    maxAvailable: "0.00",
    blocked: true,
    blockers: [error.message],
    warnings: [],
    excludedAttendanceDates: [],
  };
}

async function notifyPayrollUsers(
  runId: number,
  periodValue: string,
  stage: "approved" | "paid",
  actorName?: string | null,
  options?: { employeeIds?: number[] },
) {
  if (options?.employeeIds && options.employeeIds.length === 0) return;
  const recipients = await listActivePayrollNotificationRecipients(runId, stage, options);
  await Promise.all(recipients.map((row) =>
    createAppNotification({
      userId: Number(row.userId),
      kind: "PAYROLL_READY",
      title: stage === "paid" ? "تم صرف الراتب" : "كشف الراتب جاهز",
      body: `الفترة ${periodValue}${actorSuffix(actorName)}`,
      route: `/hr/payslip/${runId}`,
      eventKey: `payroll:${runId}:${row.employeeId}:${stage}`,
      entityType: "payrollRun",
      entityId: runId,
    }).catch(() => undefined),
  ));
}

export const payrollRouter = router({
  myPayslip: selfServiceProcedure
    .input(z.object({ runId: z.number().int().positive() }))
    .query(async ({ ctx, input }) => {
      const db = requireDb();
      return db.transaction(async (tx) => {
        const [emp] = await tx
          .select({
            id: employees.id,
            firstName: employees.firstName,
            fatherName: employees.fatherName,
            grandfatherName: employees.grandfatherName,
            lastName: employees.lastName,
            position: employees.position,
            department: employees.department,
            branchId: employees.branchId,
          })
          .from(employees)
          .where(eq(employees.userId, ctx.user.id))
          .for("share")
          .limit(1);

        if (!emp) {
          throw new TRPCError({
            code: "NOT_FOUND",
            message: appErrorMessage({
              what: "تعذّر الوصول إلى قسيمة الراتب",
              why: "حساب المستخدم الحالي غير مربوط بملف موظف في النظام",
              doThis: "يرجى مراجعة مسؤول الموارد البشرية لربط حسابك بسجلك الوظيفي",
            }),
          });
        }

        const [run] = await tx
          .select()
          .from(payrollRuns)
          .where(
            and(
              eq(payrollRuns.id, input.runId),
              inArray(payrollRuns.status, ["approved", "paid"]),
            ),
          )
          .for("share")
          .limit(1);
        if (!run) throw new TRPCError({ code: "NOT_FOUND", message: appErrorMessage({
          what: "تعذّر عرض قسيمة الراتب", why: "لم يعد مسيّر الفترة المطلوب متاحاً",
          doThis: "تحقّق من الفترة أو راجع الموارد البشرية لتحديد المسيّر الصحيح",
        }) });

        const [row] = await tx
          .select({
            id: payrollItems.id,
            runId: payrollRuns.id,
            period: payrollRuns.period,
            runStatus: payrollRuns.status,
            accrualDate: payrollRuns.accrualDate,
            paidAt: activeEmployeeSalaryPaidAtSql(),
            revisionNo: payrollRuns.revisionNo,
            legalPolicyHash: payrollRuns.legalPolicyHash,
            approvalSnapshotHash: payrollRuns.approvalSnapshotHash,
            snapshotHash: payrollItems.snapshotHash,
            payType: payrollItems.payType,
            hours: payrollItems.hours,
            gross: payrollItems.gross,
            allowances: payrollItems.allowances,
            overtime: payrollItems.overtime,
            commission: payrollItems.commission,
            deductions: payrollItems.deductions,
            penaltySnapshotComplete: payrollItems.penaltySnapshotComplete,
            advanceDeduction: payrollItems.advanceDeduction,
            socialSecurityEmployee: payrollItems.socialSecurityEmployee,
            socialSecurityEmployer: payrollItems.socialSecurityEmployer,
            endOfServiceAccrual: payrollItems.endOfServiceAccrual,
            incomeTax: payrollItems.incomeTax,
            net: payrollItems.net,
            note: payrollItems.note,
            branchIdSnapshot: payrollItems.branchIdSnapshot,
          })
          .from(payrollItems)
          .innerJoin(payrollRuns, eq(payrollItems.runId, payrollRuns.id))
          .where(
            and(
              eq(payrollItems.runId, input.runId),
              eq(payrollItems.employeeId, emp.id),
              eq(payrollItems.revisionNo, payrollRuns.revisionNo),
            ),
          )
          .limit(1);

        if (!row) {
          throw new TRPCError({
            code: "NOT_FOUND",
            message: appErrorMessage({
              what: "قسيمة الراتب غير متوفرة",
              why: "لم يُعثر على بند راتب يخصك ضمن مسيّر الرواتب المحدد",
              doThis: "تأكد من اختيار مسيّر الفترة المعتمدة أو راجع قسم الموارد البشرية",
            }),
          });
        }

        const penalty = (await readLockedPenaltyBreakdownsTx(tx, [run], [Number(row.id)])).get(Number(row.id));
        const legalSettings = (run.legalPolicySnapshot as { settings?: { socialSecurityEmployeeRate?: string | number | null } } | null)?.settings;
        const socialSecurityEmployeeRate =
          legalSettings?.socialSecurityEmployeeRate != null
            ? String(legalSettings.socialSecurityEmployeeRate)
            : null;
        return {
          employee: emp,
          item: {
            ...row,
            socialSecurityEmployeeRate,
            penaltyDeduction: penalty?.penaltyDeduction ?? (row.penaltySnapshotComplete ? "0.00" : null),
            penaltyLines: penalty?.penaltyLines ?? [],
          },
        };

      });
    }),

  myPayslips: selfServiceProcedure.query(({ ctx }) => svc.listMyPayslips(ctx.user.id)),

  myAdvanceDashboard: selfServiceProcedure.query(({ ctx }) =>
    loanSvc.getMyAdvanceDashboard(ctx.user.id),
  ),

  requestMyAdvance: selfServiceProcedure
    .input(
      z.object({
        amount: positiveMoneyString,
        reason: z.string().trim().min(3).max(255),
        clientRequestId: z.string().trim().min(1).max(80),
      }),
    )
    .mutation(({ input, ctx }) =>
      loanSvc.requestMyAdvance(
        { userId: ctx.user.id, name: ctx.user.name },
        input,
      ),
    ),

  list: ownerHrRead.query(() => svc.listRuns()),

  get: ownerHrRead
    .input(z.object({ id: z.number().int().positive() }))
    .query(({ input }) => svc.getRun(input.id)),

  /** تقرير ملخّص الرواتب — مسيّرات الرواتب بإجمالياتها (بفلتر شهر اختياري). hr/READ. */
  summaryReport: ownerHrRead
    .input(z.object({ period: period.optional() }))
    .query(({ input }) => getPayrollSummary({ period: input.period })),

  financialLedger: ownerHrRead
    .input(z.object({ period: period.optional() }).optional())
    .query(({ input }) => svc.getPayrollFinancialLedger(input)),

  /**
   * جاهزية العمولة لشهرٍ ما — قراءةٌ استباقية تُغذّي بانراً دائماً على شاشة الرواتب بدل
   * الاعتماد على رسالة الخطأ العابرة (توست ٦ث) الوحيدة التي كانت تصف الحالة سابقاً.
   * تكشف أيضاً: من احتسب التشغيلة، وطلب اعتماد الشركة المعلَّق (إن وُجد) وصاحبه — كي تعرف
   * الواجهة أنّ المستخدم الحالي هو نفسه من احتسب/طلب فلا يملك اعتماد طلبه بنفسه (فصل مهام).
   */
  commissionReadiness: hrRead
    .input(z.object({ period }))
    .query(async ({ input, ctx }) => {
      const readiness = await getCommissionPayrollReadiness(requireDb(), input.period);
      if (readiness.ready || readiness.runId == null) {
        return { ...readiness, pendingCompanyRequest: null };
      }
      const pending = await listCommissionRunApprovalRequests(
        { userId: ctx.user.id, branchId: ctx.user.branchId ?? 0, role: ctx.user.role },
        null,
        { status: "PENDING", runId: readiness.runId },
      );
      const companyPending = pending.find((row) => row.scopeBranchId == null) ?? null;
      return {
        ...readiness,
        pendingCompanyRequest: companyPending
          ? {
              id: Number(companyPending.id),
              requestedBy: Number(companyPending.requestedBy),
              requesterName: companyPending.requesterName,
              createdAt: companyPending.createdAt,
            }
          : null,
      };
    }),

  /**
   * جاهزية جسر البصمات لشهرٍ ما — قراءة استباقية دقيقة لحالة البصمات والأجهزة قبل التوليد:
   * تكشف البصمات المعلقة التي لم تُطوَ، والبصمات غير المربوطة بموظف، والأيام المفتوحة.
   */
  biometricReadiness: hrRead
    .input(z.object({ period }))
    .query(({ input, ctx }) =>
      svc.getBiometricPayrollReadiness(input.period, {
        userId: ctx.user.id,
        role: ctx.user.role,
        branchId: ctx.user.branchId ?? 0,
        isOwner: ctx.user.isOwner,
      }),
    ),

  preflightReadiness: hrRead
    .input(z.object({ period }))
    .query(({ input, ctx }) =>
      svc.getPayrollPreflightReadiness(input.period, {
        userId: ctx.user.id,
        role: ctx.user.role,
        branchId: ctx.user.branchId ?? 0,
        isOwner: ctx.user.isOwner,
      }),
    ),

  historicalAttendanceCandidates: ownerHrRead
    .input(z.object({ period }))
    .query(({ input, ctx }) => listHistoricalAttendanceCandidates(input.period, {
      userId: ctx.user.id, branchId: ctx.user.branchId ?? 0, role: ctx.user.role,
    })),

  attestHistoricalAttendanceExemption: ownerHrWrite
    .input(z.object({
      period,
      employeeId: z.number().int().positive(),
      sourceAuditId: z.number().int().positive(),
      sourceHash: z.string().regex(/^[0-9a-f]{64}$/),
      expectedEmployeeName: z.string().trim().min(1).max(500),
      evidenceText: z.string().trim().min(10).max(300),
      confirmFixedExemption: z.literal(true),
    }))
    .mutation(({ input, ctx }) => attestHistoricalAttendanceExemption(input, {
      userId: ctx.user.id, branchId: ctx.user.branchId ?? 0, role: ctx.user.role,
    })),

  historicalPenaltyPreview: ownerHrRead
    .input(z.object({ penaltyId: z.number().int().positive(), itemId: z.number().int().positive().optional() }).strict())
    .query(async ({ input, ctx }) => {
      let itemId = input.itemId;
      if (itemId == null) {
        const db = requireDb();
        const [penalty] = await db.select({ employeeId: employeePenalties.employeeId, decisionDate: employeePenalties.decisionDate })
          .from(employeePenalties).where(eq(employeePenalties.id, input.penaltyId)).limit(1);
        if (!penalty) throw new TRPCError({ code: "NOT_FOUND", message: appErrorMessage({
          what: "تعذّر مراجعة القرار التاريخي", why: "قرار العقوبة غير موجود", doThis: "حدّث سجل الموظف وأعد المحاولة",
        }) });
        const candidates = await db.select({ id: payrollItems.id }).from(payrollItems)
          .innerJoin(payrollRuns, eq(payrollItems.runId, payrollRuns.id))
          .where(and(
            eq(payrollItems.employeeId, Number(penalty.employeeId)),
            eq(payrollItems.revisionNo, payrollRuns.revisionNo),
            eq(payrollRuns.period, String(penalty.decisionDate).slice(0, 7)),
          ))
          .limit(2);
        if (candidates.length !== 1) throw new TRPCError({ code: "PRECONDITION_FAILED", message: appErrorMessage({
          what: "تعذّر تحديد بند الراتب التاريخي", why: "لا يوجد بند مطابق فريد للموظف وشهر القرار",
          doThis: "راجع مسيّر الشهر وسجل الموظف يدوياً قبل تسجيل الإقرار",
        }) });
        itemId = Number(candidates[0].id);
      }
      return previewHistoricalPenaltyAttestation({ penaltyId: input.penaltyId, itemId }, {
        userId: ctx.user.id, branchId: ctx.user.branchId ?? 0, role: ctx.user.role,
      });
    }),

  attestHistoricalPenalty: ownerHrWrite
    .input(z.object({
      penaltyId: z.number().int().positive(), itemId: z.number().int().positive(),
      sourceHash: z.string().regex(/^[0-9a-f]{64}$/),
      requestKey: z.string().regex(/^[A-Za-z0-9._:-]{8,100}$/),
      reportedActualPayout: nonNegMoneyString,
      reportedCashSource: z.literal("TREASURY"),
      evidenceStatement: z.string().trim().min(10).max(500),
      evidenceReference: z.string().trim().min(5).max(300),
    }).strict())
    .mutation(({ input, ctx }) => attestHistoricalPenalty(input, {
      userId: ctx.user.id, branchId: ctx.user.branchId ?? 0, role: ctx.user.role,
    })),

  generate: ownerHrWrite
    .input(z.object({ period }))
    .mutation(async ({ input, ctx }) => {
      try {
        const run = await svc.generatePayroll(input.period, { userId: ctx.user.id, branchId: ctx.user.branchId ?? 0 });
        await logAudit(ctx, {
          action: "payroll.generate",
          entityType: "payrollRun",
          entityId: run?.id,
          newValue: { period: input.period, employeeCount: run?.employeeCount, totalNet: run?.totalNet },
        });
        return run;
      } catch (err: any) {
        // القيد الفريد على الشهر يحمي من سباق توليد مزدوج.
        if (isDupEntry(err)) throw new TRPCError({ code: "CONFLICT", message: `يوجد مسيّر رواتب لشهر ${input.period} بالفعل` });
        throw err;
      }
    }),

  updateItem: ownerHrWrite
    .input(
      z.object({
        itemId: z.number().int().positive(),
        overtime: moneyStr.nullish(),
        deductions: moneyStr.nullish(),
        manualWageReduction: moneyStr.nullish(),
        note: z.string().trim().max(255).nullish(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const { itemId, ...rest } = input;
      const run = await svc.updateItem(itemId, rest, { userId: ctx.user.id, branchId: ctx.user.branchId ?? 0 });
      await logAudit(ctx, {
        action: "payroll.updateItem",
        entityType: "payrollItem",
        entityId: itemId,
        newValue: {
          overtime: input.overtime ?? null,
          deductions: input.deductions ?? null,
          manualWageReduction: input.manualWageReduction ?? null,
        },
      });
      return run;
    }),

  approve: ownerHrWrite
    .input(z.object({
      id: z.number().int().positive(),
      confirmedZeroAttendanceEmployeeIds: z.array(z.number().int().positive()).max(500).optional(),
      carryOverUncoveredAdvances: z.array(z.object({
        advanceId: z.number().int().positive(),
        employeeId: z.number().int().positive(),
        statementNote: z.string().trim().min(10).max(255),
      })).max(500).optional(),
    }))
    .mutation(async ({ input, ctx }) => {
      const run = await svc.approveRun(
        input.id,
        {
          userId: ctx.user.id,
          branchId: ctx.user.branchId ?? 0,
          role: ctx.user.role,
          isOwner: !!ctx.user.isOwner,
        },
        {
          confirmedZeroAttendanceEmployeeIds: input.confirmedZeroAttendanceEmployeeIds,
          carryOverUncoveredAdvances: input.carryOverUncoveredAdvances,
        },
      );
      if (!run.replayed) await logAudit(ctx, { action: "payroll.approve", entityType: "payrollRun", entityId: input.id, newValue: { period: run?.period, approvedBy: ctx.user.id } });
      if (!run.replayed && run?.period) await notifyPayrollUsers(input.id, run.period, "approved", ctx.user.name);
      return run;
    }),

  pay: ownerHrWrite
    .input(z.object({
      id: z.number().int().positive(),
      paymentMethod: payrollPaymentMethod.optional(),
      paymentDate: ymd.nullish(),
      referenceNumber: z.string().trim().max(100).nullish(),
      cardLastFour: z.string().trim().max(4).nullish(),
      shiftId: z.number().int().positive().nullish(),
      cashBucket: z.enum(["TREASURY", "DRAWER"]).nullish(),
      itemIds: z.array(z.number().int().positive()).min(1).max(500).optional(),
      clientRequestId: z.string().trim().min(1).max(80).nullish(),
    }))
    .mutation(async ({ input, ctx }) => {
      const run = await svc.payRun(input.id, {
        userId: ctx.user.id,
        branchId: ctx.user.branchId ?? 0,
        role: ctx.user.role,
        isOwner: !!ctx.user.isOwner,
      }, {
        paymentMethod: input.paymentMethod,
        paymentDate: input.paymentDate,
        referenceNumber: input.referenceNumber,
        cardLastFour: input.cardLastFour,
        shiftId: input.shiftId,
        cashBucket: input.cashBucket,
        itemIds: input.itemIds,
        clientRequestId: input.clientRequestId,
      });
      if (!run.replayed) {
        await logAudit(ctx, {
          action: "payroll.pay",
          entityType: "payrollRun",
          entityId: input.id,
          newValue: {
            period: run?.period,
            totalNet: run?.totalNet,
            paymentMethod: input.paymentMethod ?? "CASH",
            cashBucket: input.cashBucket,
            shiftId: input.shiftId,
            itemIds: input.itemIds ?? null,
          },
        });
      }
      if (!run.replayed && run?.period) {
        const notifyFilter =
          input.itemIds && run.status !== "paid"
            ? { employeeIds: run.paidEmployeeIds ?? [] }
            : undefined;
        await notifyPayrollUsers(input.id, run.period, "paid", ctx.user.name, notifyFilter);
      }
      return run;
    }),

  cancel: ownerHrWrite
    .input(z.object({ id: z.number().int().positive(), reason: z.string().trim().min(1).max(255).optional() }))
    .mutation(async ({ input, ctx }) => {
      const res = await svc.cancelRun(input.id, {
        userId: ctx.user.id,
        branchId: ctx.user.branchId ?? 0,
        role: ctx.user.role,
        isOwner: !!ctx.user.isOwner,
        enforceCashReturnEvidence: true,
      }, input.reason);
      await logAudit(ctx, { action: "payroll.cancel", entityType: "payrollRun", entityId: input.id, newValue: { status: res.status } });
      return res;
    }),

  /** إعادة دفعة راتب حدثت فعلاً؛ ينشئ إيصال IN وقيداً معاكساً ولا يفترض رجوع النقد. */
  returnSalaryPayment: ownerHrWrite
    .input(z.object({
      accountingEventId: z.number().int().positive(),
      reason: z.string().trim().min(5).max(255),
      returnedAt: ymd.nullish(),
      paymentMethod: payrollPaymentMethod.nullish(),
      referenceNumber: z.string().trim().max(100).nullish(),
      cardLastFour: z.string().trim().max(4).nullish(),
      cashBucket: z.enum(["TREASURY", "DRAWER"]).nullish(),
      shiftId: z.number().int().positive().nullish(),
    }))
    .mutation(async ({ input, ctx }) => {
      const result = await svc.returnSalaryPayment(input, {
        userId: ctx.user.id,
        branchId: ctx.user.branchId ?? 0,
        role: ctx.user.role,
        isOwner: !!ctx.user.isOwner,
      });
      if (!result.replayed) await logAudit(ctx, {
        action: "payroll.payment.return",
        entityType: "payrollAccountingEvent",
        entityId: result.eventId,
        newValue: { originalEventId: input.accountingEventId, receiptId: result.receiptId ?? null, reason: input.reason },
      });
      return result;
    }),

  obligations: hrRead
    .input(z.object({
      runId: z.number().int().positive().optional(),
      employeeId: z.number().int().positive().optional(),
      branchId: z.number().int().positive().optional(),
      kind: z.enum(["SALARY_NET", "INCOME_TAX", "SOCIAL_SECURITY", "EOS_PROVISION"]).optional(),
      status: z.enum(["OPEN", "PARTIAL", "SETTLED", "REVERSED"]).optional(),
    }).optional())
    .query(({ input, ctx }) => {
      if (!ctx.user.isOwner && ctx.user.role !== "admin") {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "تفاصيل التزامات الرواتب متاحة للمالك أو المدير العام فقط.",
        });
      }
      return svc.listPayrollObligations(input);
    }),

  statutoryObligationSummary: hrRead.query(({ ctx }) => {
    const branchId = scopedPayrollBranch(ctx.user);
    return svc.listStatutoryObligationSummary(branchId === undefined ? undefined : { branchId });
  }),

  remittances: hrRead
    .input(z.object({
      kind: z.enum(["INCOME_TAX", "SOCIAL_SECURITY"]).optional(),
      status: z.enum(["PENDING", "APPROVED", "PAID", "REJECTED", "REVERSED"]).optional(),
      branchId: z.number().int().positive().optional(),
    }).optional())
    .query(({ input, ctx }) => {
      const branchId = scopedPayrollBranch(ctx.user);
      const scoped = branchId === undefined ? input : { ...(input ?? {}), branchId };
      return svc.listRemittanceRequests(scoped);
    }),

  createRemittance: hrWrite
    .input(z.object({
      kind: z.enum(["INCOME_TAX", "SOCIAL_SECURITY"]),
      payingBranchId: z.number().int().positive(),
      amount: positiveMoneyString,
      authorityName: z.string().trim().min(1).max(200),
      referenceNumber: z.string().trim().min(1).max(100),
      supportingDocumentUrl: z.string().trim().min(1).max(3_000_000),
      clientRequestId: z.string().trim().min(1).max(80),
    }))
    .mutation(async ({ input, ctx }) => {
      const payingBranchId = ctx.user.isOwner || ctx.user.role === "admin"
        ? input.payingBranchId
        : Number(ctx.user.branchId ?? 0);
      if (payingBranchId <= 0) {
        throw new TRPCError({ code: "FORBIDDEN", message: "لا فرع مسند لهذا المستخدم." });
      }
      const result = await svc.createRemittanceRequest({ ...input, payingBranchId }, {
        userId: ctx.user.id,
        branchId: Number(ctx.user.branchId ?? 0),
        role: ctx.user.role,
        isOwner: !!ctx.user.isOwner,
      });
      if (!result.replayed) await logAudit(ctx, {
        action: "payroll.remittance.create",
        entityType: "payrollRemittanceRequest",
        entityId: Number(result.id),
        newValue: { kind: input.kind, amount: input.amount, payingBranchId },
      });
      return result;
    }),

  approveRemittance: hrWrite
    .input(z.object({ id: z.number().int().positive() }))
    .mutation(async ({ input, ctx }) => {
      const result = await svc.approveRemittanceRequest(input.id, {
        userId: ctx.user.id,
        branchId: Number(ctx.user.branchId ?? 0),
        role: ctx.user.role,
        isOwner: !!ctx.user.isOwner,
      });
      if (!result.replayed) await logAudit(ctx, { action: "payroll.remittance.approve", entityType: "payrollRemittanceRequest", entityId: input.id });
      return result;
    }),

  rejectRemittance: hrWrite
    .input(z.object({ id: z.number().int().positive(), reason: z.string().trim().min(5).max(255) }))
    .mutation(async ({ input, ctx }) => {
      const result = await svc.rejectRemittanceRequest(input.id, input.reason, {
        userId: ctx.user.id,
        branchId: Number(ctx.user.branchId ?? 0),
        role: ctx.user.role,
        isOwner: !!ctx.user.isOwner,
      });
      if (!result.replayed) await logAudit(ctx, { action: "payroll.remittance.reject", entityType: "payrollRemittanceRequest", entityId: input.id, newValue: { reason: input.reason } });
      return result;
    }),

  payRemittance: hrWrite
    .input(z.object({
      requestId: z.number().int().positive(),
      paymentMethod: payrollPaymentMethod,
      cashBucket: z.enum(["TREASURY", "DRAWER"]).nullish(),
      shiftId: z.number().int().positive().nullish(),
      paymentDate: ymd.nullish(),
      referenceNumber: z.string().trim().max(100).nullish(),
      cardLastFour: z.string().trim().max(4).nullish(),
    }))
    .mutation(async ({ input, ctx }) => {
      const result = await svc.payRemittanceRequest(input, {
        userId: ctx.user.id,
        branchId: Number(ctx.user.branchId ?? 0),
        role: ctx.user.role,
        isOwner: !!ctx.user.isOwner,
      });
      if (!result.replayed) await logAudit(ctx, { action: "payroll.remittance.pay", entityType: "payrollRemittanceRequest", entityId: input.requestId, newValue: { receiptId: result.receiptId } });
      return result;
    }),

  returnRemittance: hrWrite
    .input(z.object({
      requestId: z.number().int().positive(),
      reason: z.string().trim().min(5).max(255),
      returnedAt: ymd.nullish(),
      paymentMethod: payrollPaymentMethod.nullish(),
      cashBucket: z.enum(["TREASURY", "DRAWER"]).nullish(),
      shiftId: z.number().int().positive().nullish(),
      referenceNumber: z.string().trim().max(100).nullish(),
      cardLastFour: z.string().trim().max(4).nullish(),
    }))
    .mutation(async ({ input, ctx }) => {
      const result = await svc.returnRemittance(input.requestId, input.reason, {
        userId: ctx.user.id,
        branchId: Number(ctx.user.branchId ?? 0),
        role: ctx.user.role,
        isOwner: !!ctx.user.isOwner,
      }, input);
      if (!result.replayed) await logAudit(ctx, { action: "payroll.remittance.return", entityType: "payrollRemittanceRequest", entityId: input.requestId, newValue: { receiptId: result.receiptId, reason: input.reason } });
      return result;
    }),

  /* ───────────── المكوّنات القانونية العراقية (البند ④) — إعدادات معطَّلة افتراضياً ───────────── */

  /** قراءة إعدادات المكوّنات القانونية (ضمان/ضريبة/نهاية خدمة). hr/READ — القيم غير حسّاسة للاطلاع. */
  legalSettings: hrRead.query(() => legal.getPayrollLegalSettings()),

  /** تحديث الإعدادات — محصور بالمالك **و** يلزمه منح وحدة hr=FULL خادمياً:
   *  إعدادات الرواتب القانونية السيادية (id=1) تشمل الضمان الاجتماعي وضريبة الدخل ومكافأة نهاية الخدمة
   *  لكل فروع الشركة. تركيب ownerHrWrite يحصر التعديل بالمالك حصراً ويمنع مديري الفروع. يُدقَّق كامل (logAudit). */
  updateLegalSettings: ownerHrWrite
    .input(
      z.object({
        socialSecurityEnabled: z.boolean(),
        socialSecurityEmployeeRate: percentString,
        socialSecurityEmployerRate: percentString,
        socialSecurityBase: z.enum(["basic", "gross"]),
        incomeTaxEnabled: z.boolean(),
        // شرائح تصاعدية: upTo حدّ أعلى موجب (سلسلة مالية) أو null للشريحة المفتوحة العليا، rate نسبة.
        incomeTaxBrackets: z
          .array(z.object({ upTo: positiveMoneyString.nullable(), rate: percentString }))
          .max(20),
        incomeTaxExemption: nonNegMoneyString,
        endOfServiceEnabled: z.boolean(),
        endOfServiceDaysPerYear: z.string().trim().regex(/^\d+(\.\d{1,2})?$/, "عدد أيام غير صالح"),
        enforceTenPercentPenaltyCap: z.boolean().optional(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const { before, after } = await legal.updatePayrollLegalSettings(input, {
        userId: ctx.user.id,
        branchId: ctx.user.branchId ?? 0,
        role: ctx.user.role,
        isOwner: ctx.user.isOwner,
      });
      await logAudit(ctx, {
        action: "payroll.updateLegalSettings",
        entityType: "payrollLegalSettings",
        entityId: 1,
        oldValue: {
          socialSecurityEnabled: before.socialSecurityEnabled,
          incomeTaxEnabled: before.incomeTaxEnabled,
          endOfServiceEnabled: before.endOfServiceEnabled,
          enforceTenPercentPenaltyCap: before.enforceTenPercentPenaltyCap,
        },
        newValue: {
          socialSecurityEnabled: after.socialSecurityEnabled,
          socialSecurityEmployeeRate: after.socialSecurityEmployeeRate,
          socialSecurityEmployerRate: after.socialSecurityEmployerRate,
          socialSecurityBase: after.socialSecurityBase,
          incomeTaxEnabled: after.incomeTaxEnabled,
          incomeTaxBrackets: after.incomeTaxBrackets,
          incomeTaxExemption: after.incomeTaxExemption,
          endOfServiceEnabled: after.endOfServiceEnabled,
          endOfServiceDaysPerYear: after.endOfServiceDaysPerYear,
          enforceTenPercentPenaltyCap: after.enforceTenPercentPenaltyCap,
        },
      });
      return after;
    }),

  /* ───────────── سلف الموظفين (بند 12ج) — نفس بوّابات hr ───────────── */

  advancesList: hrRead
    .input(
      z
        .object({
          employeeId: z.number().int().positive().optional(),
          branchId: z.number().int().positive().optional(),
          period: z
            .string()
            .regex(/^\d{4}-(0[1-9]|1[0-2])$/)
            .optional(),
          status: z
            .enum([
              "ACTIVE",
              "SETTLED",
              "CANCELLED",
              "PENDING_APPROVAL",
              "APPROVED",
              "REJECTED",
              "EXPIRED",
              "LEGACY_UNCLASSIFIED",
            ])
            .optional(),
        })
        .optional(),
    )
    .query(({ input, ctx }) => {
      const branchId = scopedPayrollBranch(ctx.user, true);
      return adv.listAdvances(branchId == null ? input : { ...(input ?? {}), branchId });
    }),

  advanceBalance: hrRead
    .input(z.object({ employeeId: z.number().int().positive() }))
    .query(async ({ input, ctx }) => {
      const branchId = scopedPayrollBranch(ctx.user, true);
      const [balance, capacity] = await Promise.all([
        adv.employeeBalance(input.employeeId, branchId),
        getEmployeeAdvanceCapacity({
          employeeId: input.employeeId,
          scopedBranchId: branchId,
        }).catch((error: unknown) => {
          if (!isAdvanceCapacityReadBlock(error)) throw error;
          return blockedAdvanceCapacity(input.employeeId, branchId, error);
        }),
      ]);
      return { ...balance, capacity };
    }),

  advanceRepaymentRequests: hrRead
    .input(z.object({
      requestKind: z.enum(["REPAYMENT", "RETURN"]).optional(),
      status: z.enum(["PENDING", "APPROVED", "REJECTED"]).optional(),
      employeeId: z.number().int().positive().optional(),
      branchId: z.number().int().positive().optional(),
    }).optional())
    .query(({ input, ctx }) => {
      const branchId = scopedPayrollBranch(ctx.user);
      const scoped = branchId == null ? input : { ...(input ?? {}), branchId };
      return adv.listAdvanceRepaymentRequests(scoped);
    }),

  advanceRepaymentLedger: hrRead
    .input(z.object({
      requestKind: z.enum(["REPAYMENT", "RETURN"]).optional(),
      employeeId: z.number().int().positive().optional(),
      branchId: z.number().int().positive().optional(),
    }).optional())
    .query(({ input, ctx }) => {
      const branchId = scopedPayrollBranch(ctx.user);
      const scoped = branchId == null ? input : { ...(input ?? {}), branchId };
      return adv.listAdvanceRepaymentLedger(scoped);
    }),

  requestAdvanceRepayment: hrWrite
    .input(advanceRepaymentEvidence.extend({
      employeeId: z.number().int().positive(),
      branchId: z.number().int().positive().optional(),
      targetAdvanceId: z.number().int().positive().nullish(),
      amount: positiveMoneyString,
    }))
    .mutation(async ({ input, ctx }) => {
      const scopedBranchId = scopedPayrollBranch(ctx.user);
      const result = await adv.createAdvanceRepaymentRequest(
        {
          ...input,
          branchId: input.branchId ?? scopedBranchId,
        },
        {
          userId: ctx.user.id,
          branchId: ctx.user.branchId ?? 0,
          role: ctx.user.role,
          isOwner: !!ctx.user.isOwner,
        },
      );
      if (!result.replayed) await logAudit(ctx, {
        action: "payroll.advanceRepayment.request",
        entityType: "employeeAdvanceRepaymentRequest",
        entityId: Number(result.id),
        newValue: {
          employeeId: input.employeeId,
          branchId: Number(result.branchId),
          targetAdvanceId: input.targetAdvanceId ?? null,
          amount: input.amount,
        },
      });
      return result;
    }),

  requestAdvanceRepaymentReturn: hrWrite
    .input(advanceRepaymentEvidence.extend({ originalRequestId: z.number().int().positive() }))
    .mutation(async ({ input, ctx }) => {
      const result = await adv.createAdvanceRepaymentReturnRequest(input, {
        userId: ctx.user.id,
        branchId: ctx.user.branchId ?? 0,
        role: ctx.user.role,
        isOwner: !!ctx.user.isOwner,
      });
      if (!result.replayed) await logAudit(ctx, {
        action: "payroll.advanceRepayment.return.request",
        entityType: "employeeAdvanceRepaymentRequest",
        entityId: Number(result.id),
        newValue: { originalRequestId: input.originalRequestId },
      });
      return result;
    }),

  approveAdvanceRepayment: ownerHrWrite
    .input(z.object({ id: z.number().int().positive() }))
    .mutation(async ({ input, ctx }) => {
      const result = await adv.approveAdvanceRepaymentRequest(input.id, {
        userId: ctx.user.id,
        branchId: ctx.user.branchId ?? 0,
        role: ctx.user.role,
        isOwner: !!ctx.user.isOwner,
      });
      if (!result.replayed) await logAudit(ctx, {
        action: "payroll.advanceRepayment.approve",
        entityType: "employeeAdvanceRepaymentRequest",
        entityId: input.id,
        newValue: { receiptId: result.receiptId, accountingEntryId: result.accountingEntryId },
      });
      return result;
    }),

  rejectAdvanceRepayment: ownerHrWrite
    .input(z.object({ id: z.number().int().positive(), reason: z.string().trim().min(5).max(255) }))
    .mutation(async ({ input, ctx }) => {
      const result = await adv.rejectAdvanceRepaymentRequest(input.id, input.reason, {
        userId: ctx.user.id,
        branchId: ctx.user.branchId ?? 0,
        role: ctx.user.role,
        isOwner: !!ctx.user.isOwner,
      });
      if (!result.replayed) await logAudit(ctx, {
        action: "payroll.advanceRepayment.reject",
        entityType: "employeeAdvanceRepaymentRequest",
        entityId: input.id,
        newValue: { reason: input.reason },
      });
      return result;
    }),

  advanceGrant: hrWrite
    .input(
      z.object({
        employeeId: z.number().int().positive(),
        branchId: z.number().int().positive().optional(),
        amount: moneyStr,
        installmentsCount: z.number().int().min(1).max(120).nullish(),
        monthlyDeduction: moneyStr.nullish(),
        note: z.string().trim().max(255).nullish(),
        // مُرفق سند الصرف (صورة مضغوطة data URL أو رابط) — اختياريّ، نفس سقف voucherRouter.
        attachmentUrl: z.string().max(3_000_000).nullish(),
        // idempotency (تدقيق ١٧/٧): منع صرف نقدي مزدوج عند إعادة الإرسال.
        clientRequestId: z.string().trim().min(1).max(64),
        // البوابة الذرية الموحدة: صرف فوري أو حفظ طلب معلق وفق صلاحية المنفذ وقناة الدفع
        disburseImmediately: z.boolean().optional(),
        paymentMethod: payrollPaymentMethod.optional(),
        cashBucket: z.enum(["DRAWER", "TREASURY"]).nullish(),
        shiftId: z.number().int().positive().nullish(),
        referenceNumber: z.string().trim().max(100).nullish(),
        cardLastFour: z.string().trim().max(4).nullish(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const actor = {
        userId: ctx.user.id,
        branchId: scopedPayrollBranch(ctx.user) ?? null,
        role: ctx.user.role,
        isOwner: ctx.user.isOwner,
      };
      if (input.disburseImmediately === true) {
        const res = await loanSvc.requestAndDisburseEmployeeLoan(
          actor,
          {
            employeeId: input.employeeId,
            branchId: input.branchId,
            amount: input.amount,
            installmentsCount: input.installmentsCount,
            monthlyDeduction: input.monthlyDeduction,
            reason: input.note,
            attachmentUrl: input.attachmentUrl,
            paymentMethod: input.paymentMethod,
            cashBucket: input.cashBucket ?? undefined,
            shiftId: input.shiftId,
            referenceNumber: input.referenceNumber,
            cardLastFour: input.cardLastFour,
            clientRequestId: input.clientRequestId,
          },
          "payroll.advanceGrant",
        );
        await logAudit(ctx, {
          action: "payroll.advanceGrant",
          entityType: "employeeLoanRequest",
          entityId: res?.id != null ? Number(res.id) : undefined,
          newValue: {
            employeeId: input.employeeId,
            amount: input.amount,
            installmentsCount: res.installmentsCount,
            monthlyDeduction: res.monthlyDeduction,
            payrollPeriod: res.payrollPeriod,
            paymentMethod: res.paymentMethod,
            cashBucket: res.cashBucket,
            advanceId: res.advanceId,
            receiptId: res.receiptId,
            financialEffect:
              res.status === "DISBURSED"
                ? "DISBURSED"
                : "NONE_UNTIL_DISBURSEMENT",
          },
        });
        return res;
      }
      const res = await loanSvc.requestEmployeeLoan(actor, {
        employeeId: input.employeeId,
        branchId: input.branchId,
        amount: input.amount,
        installmentsCount: input.installmentsCount,
        monthlyDeduction: input.monthlyDeduction,
        paymentMethod: input.paymentMethod,
        cashBucket: input.cashBucket,
        shiftId: input.shiftId,
        referenceNumber: input.referenceNumber,
        cardLastFour: input.cardLastFour,
        reason: input.note,
        attachmentUrl: input.attachmentUrl,
        clientRequestId: input.clientRequestId,
      });
      await logAudit(ctx, {
        action: "payroll.advanceGrant",
        entityType: "employeeLoanRequest",
        entityId: res?.id != null ? Number(res.id) : undefined,
        newValue: {
          employeeId: input.employeeId,
          amount: input.amount,
          installmentsCount: res.installmentsCount,
          monthlyDeduction: res.monthlyDeduction,
          payrollPeriod: res.payrollPeriod,
          financialEffect: "NONE_UNTIL_DISBURSEMENT",
        },
      });
      return res;
    }),

  advanceCancel: hrWrite
    .input(z.object({ advanceId: z.number().int().positive(), reason: z.string().trim().max(200).nullish() }))
    .mutation(async ({ input, ctx }) => {
      const res = await adv.cancelAdvance(input, { userId: ctx.user.id, branchId: ctx.user.branchId ?? 0, role: ctx.user.role });
      await logAudit(ctx, { action: "payroll.advanceCancel", entityType: "employeeAdvance", entityId: input.advanceId, newValue: { reason: input.reason ?? null } });
      return res;
    }),

  deferInstallment: hrWrite
    .input(
      z.object({
        advanceId: z.number().int().positive(),
        period,
        reason: z.string().trim().min(5).max(255),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      return loanSvc.deferLoanInstallment(
        {
          userId: ctx.user.id,
          branchId: scopedPayrollBranch(ctx.user) ?? null,
          role: ctx.user.role,
          isOwner: ctx.user.isOwner,
        },
        input,
      );
    }),

  approveAndDisburseAdvanceRequest: hrWrite
    .input(
      z.object({
        id: z.number().int().positive(),
        branchId: z.number().int().positive().optional(),
        paymentMethod: payrollPaymentMethod,
        cashBucket: z.enum(["DRAWER", "TREASURY"]).nullish(),
        shiftId: z.number().int().positive().nullish(),
        referenceNumber: z.string().trim().max(100).nullish(),
        cardLastFour: z.string().trim().max(4).nullish(),
        clientRequestId: z.string().trim().min(1).max(80),
        note: z.string().trim().max(255).nullish(),
      }),
    )
    .mutation(({ input, ctx }) =>
      loanSvc.approveAndDisburseAdvanceRequest(
        {
          userId: ctx.user.id,
          branchId: scopedPayrollBranch(ctx.user) ?? null,
          role: ctx.user.role,
          isOwner: ctx.user.isOwner,
          name: ctx.user.name,
        },
        input,
      ),
    ),
});
