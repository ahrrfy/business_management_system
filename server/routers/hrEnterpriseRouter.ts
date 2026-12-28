import { z } from "zod";
import { assertSafeAttachmentUrl } from "@shared/attachmentUrl";
import { nonNegMoneyString, positiveMoneyString } from "../lib/schemas";
import { branchScopedProcedure, ownerProcedure, requireModule, router } from "../trpc";
import type { MaybeScopedActor } from "../services/tx";
import * as docSvc from "../services/employeeDocumentService";
import * as penaltySvc from "../services/employeePenaltyService";
import * as contractSvc from "../services/employeeContractService";
import * as bonusSvc from "../services/employeeSpotBonusService";
import * as custodySvc from "../services/employeeCustodyService";
import * as transferSvc from "../services/employeeTransferService";
import * as loanSvc from "../services/employeeLoanService";
import {
  listExpiredLoanRequests,
  resolveExpiredLoanRequest,
} from "../services/advances";
import {
  cancelLeaveEncashment,
  executeLeaveEncashment,
  getLeaveEncashmentPreview,
  listLeaveEncashments,
} from "../services/leaveService";

const hrRead = branchScopedProcedure.use(requireModule("hr", "READ"));
const hrWrite = branchScopedProcedure.use(requireModule("hr", "FULL"));
const ownerHrWrite = ownerProcedure.use(requireModule("hr", "FULL"));

function toActor(ctx: { user: { id: number; branchId: number | null; role: string; isOwner?: boolean }; scopedBranchId?: number | null }): MaybeScopedActor {
  return {
    userId: ctx.user.id,
    branchId: ctx.scopedBranchId !== undefined ? ctx.scopedBranchId : ctx.user.branchId,
    role: ctx.user.role,
    isOwner: ctx.user.isOwner,
  };
}

export const hrEnterpriseRouter = router({
  // —— المستندات الرسمية وإقامات العمالة ——
  documents: router({
    list: hrRead
      .input(z.object({ employeeId: z.number().int().positive() }))
      .query(({ input, ctx }) => docSvc.listEmployeeDocuments(input.employeeId, ctx.scopedBranchId)),

    add: hrWrite
      .input(
        z.object({
          employeeId: z.number().int().positive(),
          documentType: z.enum([
            "PASSPORT",
            "RESIDENCY_VISA",
            "WORK_PERMIT",
            "NATIONAL_ID",
            "HEALTH_CERTIFICATE",
            "EDUCATION_CERTIFICATE",
            "CONTRACT_SCAN",
            "OTHER",
          ]),
          title: z.string().trim().min(1).max(200),
          documentNumber: z.string().trim().max(100).nullish(),
          issueDate: z.string().nullish(),
          expiryDate: z.string().nullish(),
          fileUrl: z.string().max(8_000_000).nullish(),
          fileSize: z.number().int().nullish(),
          mimeType: z.string().max(100).nullish(),
          notes: z.string().nullish(),
          alertDaysBefore: z.number().int().min(1).max(365).optional(),
        }),
      )
      .mutation(({ input, ctx }) => {
        assertSafeAttachmentUrl(input.fileUrl, "مستند الموظف", { allowPdf: true });
        return docSvc.addEmployeeDocument(toActor(ctx), input);
      }),

    update: hrWrite
      .input(
        z.object({
          id: z.number().int().positive(),
          documentType: z.enum([
            "PASSPORT",
            "RESIDENCY_VISA",
            "WORK_PERMIT",
            "NATIONAL_ID",
            "HEALTH_CERTIFICATE",
            "EDUCATION_CERTIFICATE",
            "CONTRACT_SCAN",
            "OTHER",
          ]).optional(),
          title: z.string().trim().min(1).max(200).optional(),
          documentNumber: z.string().trim().max(100).nullish(),
          issueDate: z.string().nullish(),
          expiryDate: z.string().nullish(),
          fileUrl: z.string().max(8_000_000).nullish(),
          fileSize: z.number().int().nullish(),
          mimeType: z.string().max(100).nullish(),
          notes: z.string().nullish(),
          alertDaysBefore: z.number().int().min(1).max(365).optional(),
        }),
      )
      .mutation(({ input, ctx }) => {
        assertSafeAttachmentUrl(input.fileUrl, "مستند الموظف", { allowPdf: true });
        return docSvc.updateEmployeeDocument(toActor(ctx), input);
      }),

    delete: hrWrite
      .input(z.object({ id: z.number().int().positive() }))
      .mutation(({ input, ctx }) => docSvc.deleteEmployeeDocument(toActor(ctx), input.id)),

    expiryAlerts: hrRead
      .input(z.object({ withinDays: z.number().int().min(1).max(365).optional() }).optional())
      .query(({ input, ctx }) => docSvc.getExpiringDocumentsAlerts(input?.withinDays ?? 30, ctx.scopedBranchId)),
  }),

  // —— العقوبات والانضباطيات وقانون العمل ——
  penalties: router({
    list: hrRead
      .input(z.object({ employeeId: z.number().int().positive() }))
      .query(({ input, ctx }) => penaltySvc.listEmployeePenalties(input.employeeId, ctx.scopedBranchId)),

    create: hrWrite
      .input(
        z.object({
          employeeId: z.number().int().positive(),
          penaltyType: z.enum(["ATTENTION", "WARNING", "SALARY_DEDUCTION", "SUSPENSION"]),
          decisionNumber: z.string().trim().max(100).nullish(),
          decisionDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
          reason: z.string().trim().min(1),
          deductionDays: z.number().min(0).max(31).optional(),
          deductionAmount: nonNegMoneyString.optional(),
          suspensionFrom: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullish(),
          suspensionTo: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullish(),
          autoApprove: z.boolean().optional(),
          clientRequestId: z.string().trim().min(4).max(100).nullish(),
        }),
      )
      .mutation(({ input, ctx }) =>
        penaltySvc.createEmployeePenalty(toActor(ctx), {
          ...input,
          autoApprove: input.autoApprove ?? true,
        }),
      ),

    approve: hrWrite
      .input(z.object({ id: z.number().int().positive() }))
      .mutation(({ input, ctx }) => penaltySvc.approveEmployeePenalty(toActor(ctx), input.id)),

    cancel: hrWrite
      .input(z.object({ id: z.number().int().positive(), reason: z.string().trim().min(1) }))
      .mutation(({ input, ctx }) => penaltySvc.cancelEmployeePenalty(toActor(ctx), input.id, input.reason)),

    waiveRemaining: ownerHrWrite
      .input(
        z.object({
          id: z.number().int().positive(),
          amount: positiveMoneyString.nullish(),
          reason: z.string().trim().min(5).max(255),
        }),
      )
      .mutation(({ input, ctx }) =>
        penaltySvc.waiveRemainingPenalty(toActor(ctx), input),
      ),

    resolveHistoricalAttestation: ownerHrWrite
      .input(
        z.object({
          id: z.number().int().positive(),
          resolution: z.enum(["MARK_APPLIED_HISTORICAL", "CANCEL_DRAFT"]),
          note: z.string().trim().min(5).max(500),
        }),
      )
      .mutation(({ input, ctx }) =>
        penaltySvc.resolveHistoricalPenaltyAttestation(toActor(ctx), input),
      ),
  }),

  // —— عقود العمل ومتابعة فترة التجربة ——
  contracts: router({
    list: hrRead
      .input(z.object({ employeeId: z.number().int().positive() }))
      .query(({ input, ctx }) => contractSvc.listEmployeeContracts(input.employeeId, ctx.scopedBranchId)),

    create: hrWrite
      .input(
        z.object({
          employeeId: z.number().int().positive(),
          contractType: z.enum(["FIXED_TERM", "INDEFINITE", "PROBATION", "SEASONAL"]),
          contractNumber: z.string().trim().max(100).nullish(),
          startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
          endDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullish(),
          probationEndDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullish(),
          jobTitle: z.string().trim().max(150).nullish(),
          basicSalary: nonNegMoneyString.nullish(),
          allowances: nonNegMoneyString.nullish(),
          terms: z.string().nullish(),
          fileUrl: z.string().max(8_000_000).nullish(),
        }),
      )
      .mutation(({ input, ctx }) => {
        assertSafeAttachmentUrl(input.fileUrl, "ملف العقد", { allowPdf: true });
        return contractSvc.createEmployeeContract(toActor(ctx), input);
      }),

    approve: hrWrite
      .input(z.object({ id: z.number().int().positive() }))
      .mutation(({ input, ctx }) => contractSvc.approveEmployeeContract(toActor(ctx), input.id)),

    renew: hrWrite
      .input(
        z.object({
          id: z.number().int().positive(),
          startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
          endDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullish(),
          basicSalary: nonNegMoneyString.nullish(),
          allowances: nonNegMoneyString.nullish(),
          jobTitle: z.string().trim().max(150).nullish(),
          terms: z.string().nullish(),
          contractNumber: z.string().trim().max(100).nullish(),
        }),
      )
      .mutation(({ input, ctx }) => contractSvc.renewEmployeeContract(toActor(ctx), input)),

    terminate: hrWrite
      .input(z.object({ id: z.number().int().positive(), reason: z.string().nullish(), cancelScheduledOnly: z.boolean().optional() }))
      .mutation(({ input, ctx }) => contractSvc.terminateEmployeeContract(toActor(ctx), input.id, input.reason, input.cancelScheduledOnly)),

    cancel: hrWrite
      .input(z.object({ id: z.number().int().positive(), reason: z.string().trim().min(3).max(500) }))
      .mutation(({ input, ctx }) => contractSvc.cancelDraftEmployeeContract(toActor(ctx), input.id, input.reason)),

    probationAlerts: hrRead
      .input(z.object({ withinDays: z.number().int().min(1).max(90).optional() }).optional())
      .query(({ input, ctx }) => contractSvc.getProbationAlerts(input?.withinDays ?? 15, ctx.scopedBranchId)),
  }),

  // —— المكافآت الفورية الاستثنائية ——
  spotBonuses: router({
    list: hrRead
      .input(z.object({ employeeId: z.number().int().positive() }))
      .query(({ input, ctx }) => bonusSvc.listEmployeeSpotBonuses(input.employeeId, ctx.scopedBranchId)),

    create: hrWrite
      .input(
        z.object({
          employeeId: z.number().int().positive(),
          amount: positiveMoneyString,
          reason: z.string().trim().min(1).max(255),
          decisionNumber: z.string().trim().max(100).nullish(),
          disbursementType: z.enum(["CASH_TREASURY", "PAYROLL_ADDITION"]).optional(),
          autoApprove: z.boolean().optional(),
          executeNow: z.boolean().optional(),
          paymentMethod: z
            .enum(["CASH", "CARD", "TRANSFER", "WALLET"])
            .optional(),
          cashBucket: z.enum(["TREASURY", "DRAWER"]).nullish(),
          shiftId: z.number().int().positive().nullish(),
          referenceNumber: z.string().trim().max(100).nullish(),
          cardLastFour: z
            .string()
            .trim()
            .regex(/^\d{4}$/)
            .nullish(),
          clientRequestId: z.string().trim().min(4).max(100).nullish(),
        }),
      )
      .mutation(({ input, ctx }) => bonusSvc.createSpotBonus(toActor(ctx), input)),

    approve: hrWrite
      .input(z.object({ id: z.number().int().positive() }))
      .mutation(({ input, ctx }) => bonusSvc.approveSpotBonus(toActor(ctx), input.id)),

    payCash: hrWrite
      .input(
        z.object({
          id: z.number().int().positive(),
          paymentMethod: z
            .enum(["CASH", "CARD", "TRANSFER", "WALLET"])
            .optional(),
          shiftId: z.number().int().positive().nullish(),
          cashBucket: z.enum(["TREASURY", "DRAWER"]).nullish(),
          referenceNumber: z.string().trim().max(100).nullish(),
          cardLastFour: z
            .string()
            .trim()
            .regex(/^\d{4}$/)
            .nullish(),
          clientRequestId: z.string().trim().min(4).max(100).nullish(),
        }),
      )
      .mutation(({ input, ctx }) =>
        bonusSvc.paySpotBonusCash(toActor(ctx), input),
      ),

    cancel: hrWrite
      .input(
        z.object({
          id: z.number().int().positive(),
          reason: z.string().trim().max(255).nullish(),
        }),
      )
      .mutation(({ input, ctx }) =>
        bonusSvc.cancelSpotBonus(toActor(ctx), input),
      ),

    returnCash: hrWrite
      .input(
        z.object({
          id: z.number().int().positive(),
          paymentMethod: z
            .enum(["CASH", "CARD", "TRANSFER", "WALLET"])
            .optional(),
          cashBucket: z.enum(["TREASURY", "DRAWER"]).nullish(),
          shiftId: z.number().int().positive().nullish(),
          referenceNumber: z.string().trim().max(100).nullish(),
          cardLastFour: z
            .string()
            .trim()
            .regex(/^\d{4}$/)
            .nullish(),
          reason: z.string().trim().min(3).max(255),
          clientRequestId: z.string().trim().min(4).max(100).nullish(),
        }),
      )
      .mutation(({ input, ctx }) =>
        bonusSvc.returnSpotBonusCash(toActor(ctx), input),
      ),
  }),

  // —— التنقلات الإدارية بين الفروع والأقسام ——
  transfers: router({
    list: hrRead
      .input(z.object({ employeeId: z.number().int().positive() }))
      .query(({ input, ctx }) => transferSvc.listEmployeeTransfers(input.employeeId, ctx.scopedBranchId)),

    request: hrWrite
      .input(
        z.object({
          employeeId: z.number().int().positive(),
          toBranchId: z.number().int().positive().nullish(),
          toDepartment: z.string().trim().max(100).nullish(),
          toPosition: z.string().trim().max(100).nullish(),
          decisionNumber: z.string().trim().min(1).max(100),
          transferDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
          effectiveDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
          reason: z.string().trim().max(255).nullish(),
          notes: z.string().nullish(),
        }),
      )
      .mutation(({ input, ctx }) => transferSvc.requestEmployeeTransfer(toActor(ctx), input)),

    approve: hrWrite
      .input(z.object({ id: z.number().int().positive() }))
      .mutation(({ input, ctx }) => transferSvc.approveEmployeeTransfer(toActor(ctx), input.id)),

    cancel: hrWrite
      .input(
        z.object({
          id: z.number().int().positive(),
          reason: z.string().trim().max(255).nullish(),
        }),
      )
      .mutation(({ input, ctx }) =>
        transferSvc.cancelEmployeeTransfer(toActor(ctx), input),
      ),

    reject: hrWrite
      .input(
        z.object({
          id: z.number().int().positive(),
          reason: z.string().trim().min(1).max(255),
        }),
      )
      .mutation(({ input, ctx }) =>
        transferSvc.rejectEmployeeTransfer(toActor(ctx), input),
      ),

    executePending: hrWrite
      .mutation(({ ctx }) => transferSvc.executePendingTransfers(toActor(ctx))),
  }),

  // —— طلبات السلف والقروض ——
  loans: router({
    request: hrWrite
      .input(
        z.object({
          employeeId: z.number().int().positive(),
          branchId: z.number().int().positive().optional(),
          amount: positiveMoneyString,
          installmentsCount: z.number().int().min(1).max(120).optional(),
          monthlyDeduction: positiveMoneyString.optional(),
          paymentMethod: z
            .enum(["CASH", "CARD", "TRANSFER", "WALLET"])
            .optional(),
          cashBucket: z.enum(["DRAWER", "TREASURY"]).nullish(),
          shiftId: z.number().int().positive().nullish(),
          referenceNumber: z.string().trim().max(100).nullish(),
          cardLastFour: z.string().trim().max(4).nullish(),
          reason: z.string().trim().max(255).nullish(),
          clientRequestId: z
            .string()
            .trim()
            .min(8)
            .max(80)
            .regex(/^[A-Za-z0-9._:-]+$/),
        }),
      )
      .mutation(({ input, ctx }) =>
        loanSvc.requestEmployeeLoan(
          toActor(ctx),
          input,
          "hrEnterprise.loans.request",
        ),
      ),

    review: hrWrite
      .input(
        z.object({
          id: z.number().int().positive(),
          action: z.enum(["APPROVE", "REJECT"]),
          rejectionReason: z.string().trim().max(255).optional(),
        }),
      )
      .mutation(({ input, ctx }) =>
        loanSvc.reviewEmployeeLoanRequest(toActor(ctx), input),
      ),

    cancel: hrWrite
      .input(
        z.object({
          id: z.number().int().positive(),
          reason: z.string().trim().max(255).nullish(),
        }),
      )
      .mutation(({ input, ctx }) =>
        loanSvc.cancelEmployeeLoanRequest(toActor(ctx), input),
      ),

    disburseReadiness: hrRead
      .input(
        z.object({
          id: z.number().int().positive(),
          cashBucket: z.enum(["DRAWER", "TREASURY"]).optional(),
        }),
      )
      .query(({ input, ctx }) =>
        loanSvc.getEmployeeLoanDisbursementReadiness(toActor(ctx), input.id, {
          cashBucket: input.cashBucket,
        }),
      ),

    disburse: hrWrite
      .input(
        z.object({
          id: z.number().int().positive(),
          paymentMethod: z
            .enum(["CASH", "CARD", "TRANSFER", "WALLET"])
            .optional(),
          cashBucket: z.enum(["DRAWER", "TREASURY"]).nullish(),
          shiftId: z.number().int().positive().nullish(),
          referenceNumber: z.string().trim().max(100).nullish(),
          cardLastFour: z.string().trim().max(4).nullish(),
        }),
      )
      .mutation(({ input, ctx }) =>
        loanSvc.disburseEmployeeLoan(toActor(ctx), input.id, {
          paymentMethod: input.paymentMethod,
          cashBucket: input.cashBucket ?? undefined,
          shiftId: input.shiftId,
          referenceNumber: input.referenceNumber,
          cardLastFour: input.cardLastFour,
        }),
      ),

    requestAndDisburse: ownerHrWrite
      .input(
        z.object({
          employeeId: z.number().int().positive(),
          branchId: z.number().int().positive().optional(),
          amount: positiveMoneyString,
          installmentsCount: z.number().int().min(1).max(120).optional(),
          monthlyDeduction: positiveMoneyString.optional(),
          paymentMethod: z
            .enum(["CASH", "CARD", "TRANSFER", "WALLET"])
            .optional(),
          cashBucket: z.enum(["DRAWER", "TREASURY"]).nullish(),
          shiftId: z.number().int().positive().nullish(),
          referenceNumber: z.string().trim().max(100).nullish(),
          cardLastFour: z.string().trim().max(4).nullish(),
          reason: z.string().trim().max(255).nullish(),
          attachmentUrl: z.string().max(3_000_000).nullish(),
          clientRequestId: z
            .string()
            .trim()
            .min(8)
            .max(80)
            .regex(/^[A-Za-z0-9._:-]+$/),
        }),
      )
      .mutation(({ input, ctx }) =>
        loanSvc.requestAndDisburseEmployeeLoan(
          toActor(ctx),
          {
            ...input,
            cashBucket: input.cashBucket ?? undefined,
          },
          "hrEnterprise.loans.requestAndDisburse",
        ),
      ),

    listExpired: hrRead
      .input(
        z
          .object({
            employeeId: z.number().int().positive().optional(),
            branchId: z.number().int().positive().optional(),
            period: z
              .string()
              .trim()
              .regex(/^\d{4}-(0[1-9]|1[0-2])$/)
              .optional(),
          })
          .optional(),
      )
      .query(({ input, ctx }) =>
        listExpiredLoanRequests(toActor(ctx), input),
      ),

    resolveExpired: hrWrite
      .input(
        z.object({
          loanRequestId: z.number().int().positive(),
          action: z.enum([
            "CANCEL",
            "REISSUE_CURRENT_PERIOD",
            "DISBURSE_LATE",
            "RECOVER_HANDED_CASH",
          ]),
          reason: z.string().trim().min(3).max(255),
          cashBucket: z.enum(["DRAWER", "TREASURY"]).optional(),
          targetMode: z
            .enum(["OTHER_DEDUCTION", "CURRENT_PERIOD_SALARY_ADVANCE"])
            .optional(),
          clientRequestId: z.string().trim().max(80),
        }),
      )
      .mutation(({ input, ctx }) =>
        resolveExpiredLoanRequest(toActor(ctx), input),
      ),
  }),

  // —— سجل العهد العينية ومعدات العمل ——
  custody: router({
    list: hrRead
      .input(z.object({ employeeId: z.number().int().positive() }))
      .query(({ input, ctx }) => custodySvc.listEmployeeCustody(input.employeeId, ctx.scopedBranchId)),

    assign: hrWrite
      .input(
        z.object({
          employeeId: z.number().int().positive(),
          itemType: z.enum(["TOOL", "DEVICE", "VEHICLE", "KEY", "DOCUMENT", "UNIFORM", "OTHER"]),
          itemName: z.string().trim().min(1).max(200),
          itemCode: z.string().trim().max(100).nullish(),
          serialNumber: z.string().trim().max(100).nullish(),
          quantity: z.number().int().min(1).max(1000).optional(),
          conditionAtHandover: z.string().trim().max(100).nullish(),
          handoverDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
          expectedReturnDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullish(),
          notes: z.string().nullish(),
          clientRequestId: z.string().trim().min(4).max(120).regex(/^[A-Za-z0-9._:-]+$/).nullish(),
        }),
      )
      .mutation(({ input, ctx }) => custodySvc.assignEmployeeCustody(toActor(ctx), input)),

    return: hrWrite
      .input(
        z.object({
          id: z.number().int().positive(),
          actualReturnDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
          conditionAtReturn: z.string().trim().max(100).nullish(),
          returnNotes: z.string().nullish(),
          status: z.enum(["RETURNED", "DAMAGED", "LOST"]).optional(),
          damageAmount: nonNegMoneyString.nullish(),
          waiveDamage: z.boolean().optional(),
          waiverReason: z.string().trim().max(255).nullish(),
        }),
      )
      .mutation(({ input, ctx }) => custodySvc.returnEmployeeCustody(toActor(ctx), input)),
  }),

  // —— احتساب وصرف بدل الإجازات السنوية القانوني (المادة 77) ——
  leaveEncashment: router({
    preview: hrRead
      .input(z.object({ employeeId: z.number().int().positive() }))
      .query(({ input, ctx }) => getLeaveEncashmentPreview(input.employeeId, ctx.scopedBranchId)),

    list: hrRead
      .input(z.object({ employeeId: z.number().int().positive() }))
      .query(({ input, ctx }) => listLeaveEncashments(input.employeeId, ctx.scopedBranchId)),

    execute: hrWrite
      .input(
        z.object({
          employeeId: z.number().int().positive(),
          days: z.number().int().positive().max(365),
          disbursementType: z.enum(["PAYROLL_ADDITION", "DIRECT_PAYOUT"]),
          payrollPeriod: z
            .string()
            .trim()
            .regex(/^\d{4}-(0[1-9]|1[0-2])$/)
            .nullish(),
          reason: z.string().trim().max(255).nullish(),
          paymentMethod: z
            .enum(["CASH", "CARD", "TRANSFER", "WALLET"])
            .optional(),
          cashBucket: z.enum(["TREASURY", "DRAWER"]).nullish(),
          shiftId: z.number().int().positive().nullish(),
          referenceNumber: z.string().trim().max(100).nullish(),
          cardLastFour: z
            .string()
            .trim()
            .regex(/^\d{4}$/)
            .nullish(),
          clientRequestId: z.string().trim().min(4).max(100).nullish(),
        }),
      )
      .mutation(({ input, ctx }) => executeLeaveEncashment(toActor(ctx), input)),

    cancel: hrWrite
      .input(
        z.object({
          id: z.number().int().positive(),
          reason: z.string().trim().max(255).nullish(),
        }),
      )
      .mutation(({ input, ctx }) => cancelLeaveEncashment(toActor(ctx), input)),
  }),
});
