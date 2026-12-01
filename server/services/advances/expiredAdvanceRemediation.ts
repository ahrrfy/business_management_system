import { and, desc, eq, inArray, isNotNull, lt, sql } from "drizzle-orm";
import { TRPCError } from "@trpc/server";
import { appErrorMessage } from "@shared/errors";
import {
  fullEmployeeName,
  type ExpiredLoanRemediationAction,
  type LoanCashBucket,
} from "@shared/hr";
import { levelSatisfies } from "@shared/permissions";
import {
  accountingEntries,
  branches,
  employeeAdvances,
  employeeDocuments,
  employeeLoanRequests,
  employees,
  receipts,
  shifts,
  users,
} from "../../../drizzle/schema";
import { canCrossBranches } from "../../lib/branchAuthority";
import type { Tx } from "../../db";
import { extractInsertId } from "../../lib/insertId";
import { resolveApprovalActor } from "../approval/ownerGate";
import { logAuditTx } from "../auditService";
import {
  assertOperationAuthorityTx,
  type StoredOperationSnapshot,
} from "../authorization/operationAuthority";
import { baghdadToday } from "../businessDay";
import {
  assertApprovedTreasuryOutAvailable,
  assertCashOutAvailable,
  authorizeExternalTreasuryDisbursement,
  lockCashSourceForUpdate,
  type ExternalTreasuryDisbursementApproval,
} from "../cash/cashAvailability";
import {
  assertAdvanceWithinCapacity,
  getEmployeeAdvanceCapacityTx,
} from "../employeeAdvanceCapacityService";
import {
  allocateAdvanceVoucherClientRequestIdTx,
  insertCompletedAdvanceDisbursementReceiptAndLedgerTx,
} from "../employeeLoanService";
import {
  checkIdempotency,
  idempotencyHash,
  recordIdempotencyKey,
} from "../idempotency";
import { postEntry } from "../ledgerService";
import {
  createPostingIntent,
  creditLine,
  debitLine,
} from "../accounting/postingEngine";
import { money, toDbMoney } from "../money";
import { autoSyncEmployeeAdvanceToDraftPayrollTx } from "../payroll/syncAdvances";
import { assertPeriodOpen } from "../periodLockService";
import { lockBranchMonthCloseGate } from "../reports/monthCloseGate";
import { requireOpenShiftIdTx } from "../shiftService";
import { withTx, type MaybeScopedActor } from "../tx";

export type ResolveExpiredLoanTargetMode =
  | "OTHER_DEDUCTION"
  | "CURRENT_PERIOD_SALARY_ADVANCE";

export interface ResolveExpiredLoanInput {
  loanRequestId: number;
  action: ExpiredLoanRemediationAction;
  reason: string;
  cashBucket?: LoanCashBucket;
  targetMode?: ResolveExpiredLoanTargetMode;
  clientRequestId: string;
}

export interface ExpiredLoanRequestRow {
  id: number;
  employeeId: number;
  employeeName: string;
  branchId: number;
  branchName: string | null;
  amount: string;
  payrollPeriod: string;
  status: "PENDING" | "APPROVED";
  receiptId: number | null;
  reason: string | null;
  clientRequestId: string | null;
  createdAt: Date;
  reviewedAt: Date | null;
}

function currentHrReadAllowed(current: StoredOperationSnapshot): boolean {
  return (
    current.isOwner === true ||
    levelSatisfies(current.resolvedPermissions?.hr, "READ")
  );
}

function currentHrWriteAllowed(current: StoredOperationSnapshot): boolean {
  return (
    current.isOwner === true ||
    levelSatisfies(current.resolvedPermissions?.hr, "FULL")
  );
}

function resolveScopedBranchId(
  actor: MaybeScopedActor,
  requestedBranchId?: number,
): number | null {
  if (canCrossBranches(actor)) return requestedBranchId ?? null;
  if (actor.branchId == null) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: appErrorMessage({
        what: "تعذّر تنفيذ معالجة السلف المنتهية",
        why: "لا يوجد فرع مسند للمستخدم الحالي",
        doThis: "راجع مسؤول النظام لتعيين فرع للحساب",
      }),
    });
  }
  const actorBranchId = Number(actor.branchId);
  if (requestedBranchId != null && Number(requestedBranchId) !== actorBranchId) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: appErrorMessage({
        what: "غير مصرّح بالوصول إلى فرع آخر",
        why: "النطاق الوظيفي للمستخدم محصور بفرعه فقط",
        doThis: "اختر الفرع المسند إلى حسابك أو استعن بحساب مالك النظام",
      }),
    });
  }
  return actorBranchId;
}

export function isExpiredLoanRequestCandidate(
  row: { status: string; payrollPeriod: string | null },
  currentPeriod: string,
): boolean {
  return (
    (row.status === "PENDING" || row.status === "APPROVED") &&
    row.payrollPeriod != null &&
    row.payrollPeriod < currentPeriod
  );
}

export function validateResolveExpiredLoanInput(
  input: ResolveExpiredLoanInput,
): { reason: string; clientRequestId: string; targetMode: ResolveExpiredLoanTargetMode } {
  const reason = input.reason.trim();
  const clientRequestId = input.clientRequestId.trim();
  const minReasonLen =
    input.action === "DISBURSE_LATE" || input.action === "RECOVER_HANDED_CASH"
      ? 10
      : 3;

  if (reason.length < minReasonLen) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "بيان سبب المعالجة غير كافٍ",
        why:
          minReasonLen === 10
            ? "إجراءات الصرف المتأخر أو إثبات التسليم النقدي المسبق تتطلب توثيق سبب واضح لا يقل عن 10 أحرف"
            : "يجب إدخال سبب واضح لإجراء المعالجة لا يقل عن 3 أحرف",
        doThis: "أدخل تفاصيل السبب ثم أعد التنفيذ",
      }),
    });
  }

  if (input.action !== "CANCEL" && !clientRequestId) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "تعذّر تنفيذ معالجة السلفة المنتهية",
        why: "مفتاح منع التكرار (clientRequestId) مطلوب لهذا الإجراء",
        doThis: "أعد فتح نافذة المعالجة ثم أرسل الطلب من جديد",
      }),
    });
  }

  if (clientRequestId.length > 80) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "مفتاح منع التكرار طويل جداً",
        why: `طول clientRequestId (${clientRequestId.length}) يتجاوز الحد الأقصى المسموح (80 حرفاً)`,
        doThis: "أعد المحاولة بمفتاح طلب لا يتجاوز 80 حرفاً",
      }),
    });
  }

  if (input.action === "DISBURSE_LATE" && !input.cashBucket) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "مصدر النقد غير محدد",
        why: "الصرف المتأخر يتطلب تحديد مصدر النقد (DRAWER أو TREASURY)",
        doThis: "اختر درج الوردية أو خزينة الفرع ثم أعد التنفيذ",
      }),
    });
  }

  return {
    reason,
    clientRequestId,
    targetMode: input.targetMode ?? "OTHER_DEDUCTION",
  };
}

/** يسرد طلبات السلف التي انتهى شهرها (payrollPeriod < الشهر الحالي) وبقيت PENDING أو APPROVED بلا صرف. */
export async function listExpiredLoanRequests(
  actor: MaybeScopedActor,
  filters?: { employeeId?: number; branchId?: number; period?: string },
): Promise<ExpiredLoanRequestRow[]> {
  return withTx(async (tx) => {
    await assertOperationAuthorityTx(
      tx,
      actor,
      "hrEnterprise.loans.listExpired",
      currentHrReadAllowed,
    );
    const effectiveBranchId = resolveScopedBranchId(actor, filters?.branchId);
    const currentPeriod = baghdadToday().slice(0, 7);

    const conds = [
      inArray(employeeLoanRequests.status, ["PENDING", "APPROVED"]),
      isNotNull(employeeLoanRequests.payrollPeriod),
      lt(employeeLoanRequests.payrollPeriod, currentPeriod),
      filters?.employeeId != null
        ? eq(employeeLoanRequests.employeeId, filters.employeeId)
        : undefined,
      effectiveBranchId != null
        ? eq(employeeLoanRequests.branchId, effectiveBranchId)
        : undefined,
      filters?.period ? eq(employeeLoanRequests.payrollPeriod, filters.period) : undefined,
    ].filter(Boolean);

    const rows = await tx
      .select({
        id: employeeLoanRequests.id,
        employeeId: employeeLoanRequests.employeeId,
        firstName: employees.firstName,
        fatherName: employees.fatherName,
        grandfatherName: employees.grandfatherName,
        lastName: employees.lastName,
        branchId: employeeLoanRequests.branchId,
        branchName: branches.name,
        amount: employeeLoanRequests.amount,
        payrollPeriod: employeeLoanRequests.payrollPeriod,
        status: employeeLoanRequests.status,
        receiptId: employeeLoanRequests.receiptId,
        reason: employeeLoanRequests.reason,
        clientRequestId: employeeLoanRequests.clientRequestId,
        createdAt: employeeLoanRequests.createdAt,
        reviewedAt: employeeLoanRequests.reviewedAt,
      })
      .from(employeeLoanRequests)
      .innerJoin(employees, eq(employeeLoanRequests.employeeId, employees.id))
      .leftJoin(branches, eq(employeeLoanRequests.branchId, branches.id))
      .where(and(...conds))
      .orderBy(desc(employeeLoanRequests.id));

    return rows.map((row) => ({
      id: Number(row.id),
      employeeId: Number(row.employeeId),
      employeeName: fullEmployeeName(row),
      branchId: Number(row.branchId),
      branchName: row.branchName ?? null,
      amount: String(row.amount),
      payrollPeriod: String(row.payrollPeriod),
      status: row.status === "APPROVED" ? "APPROVED" : "PENDING",
      receiptId: row.receiptId == null ? null : Number(row.receiptId),
      reason: row.reason ?? null,
      clientRequestId: row.clientRequestId ?? null,
      createdAt: row.createdAt,
      reviewedAt: row.reviewedAt ?? null,
    }));
  });
}

type LockedLinkedReceipt = {
  id: number;
  status: string;
  approvalStatus: string;
  voucherNumber: string | null;
};

async function lockLinkedReceiptForExpiredRequestTx(
  tx: Tx,
  previewReceiptId: number | null,
): Promise<LockedLinkedReceipt | null> {
  if (previewReceiptId == null) return null;
  const [linkedReceipt] = await tx
    .select({
      id: receipts.id,
      status: receipts.status,
      approvalStatus: receipts.approvalStatus,
      voucherNumber: receipts.voucherNumber,
    })
    .from(receipts)
    .where(eq(receipts.id, Number(previewReceiptId)))
    .for("update")
    .limit(1);
  return linkedReceipt
    ? {
        id: Number(linkedReceipt.id),
        status: String(linkedReceipt.status),
        approvalStatus: String(linkedReceipt.approvalStatus),
        voucherNumber: linkedReceipt.voucherNumber ?? null,
      }
    : null;
}

async function assertNoLinkedCompletedOrPendingReceiptTx(
  tx: Tx,
  lockedReceipt: LockedLinkedReceipt | null,
  previewReceiptId: number | null,
  lrReceiptId: number | null,
  allowCancelPendingVoucher: boolean,
): Promise<void> {
  const normalizedPreviewId =
    previewReceiptId == null ? null : Number(previewReceiptId);
  const normalizedCurrentId =
    lrReceiptId == null ? null : Number(lrReceiptId);
  if (normalizedCurrentId !== normalizedPreviewId) {
    throw new TRPCError({
      code: "CONFLICT",
      message: appErrorMessage({
        what: "تغيّر السند المرتبط بطلب السلفة أثناء التنفيذ",
        why: "تم ربط أو تعديل سند صرف للطلب بالتزامن مع المعالجة",
        doThis: "حدّث قائمة السلف المنتهية وأعد المحاولة",
      }),
    });
  }
  if (!lockedReceipt) return;
  if (
    lockedReceipt.status === "COMPLETED" ||
    lockedReceipt.approvalStatus === "APPROVED"
  ) {
    throw new TRPCError({
      code: "CONFLICT",
      message: appErrorMessage({
        what: "لا يمكن معالجة الطلب المرتبط بسند صرف مكتمل",
        why: `السند ${lockedReceipt.voucherNumber ?? `#${lockedReceipt.id}`} منفّذ ومعتمد بالفعل`,
        doThis: "عالج السند أو الغه من شاشة السندات أولاً لتجنب تكرار الصرف أو الخصم",
      }),
    });
  }
  if (
    lockedReceipt.status === "PENDING" &&
    lockedReceipt.approvalStatus === "PENDING_APPROVAL"
  ) {
    if (allowCancelPendingVoucher) {
      await tx
        .update(receipts)
        .set({ status: "FAILED", approvalStatus: "REJECTED" })
        .where(eq(receipts.id, lockedReceipt.id));
      return;
    }
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: appErrorMessage({
        what: "يوجد سند صرف معلّق بانتظار اعتماد المالك لهذا الطلب",
        why: `السند ${lockedReceipt.voucherNumber ?? `#${lockedReceipt.id}`} ما زال بحالة PENDING_APPROVAL`,
        doThis: "ارفض أو ألغِ السند المعلق أولاً أو اعتمده من شاشة السندات لمنع ازدواج الصرف",
      }),
    });
  }
}

async function assertNoExistingAdvanceForExpiredRequestTx(
  tx: Tx,
  employeeId: number,
  loanRequestId: number,
): Promise<void> {
  const marker = `%(طلب #${loanRequestId})%`;
  const existing = await tx
    .select({ id: employeeAdvances.id, status: employeeAdvances.status })
    .from(employeeAdvances)
    .where(
      and(
        eq(employeeAdvances.employeeId, employeeId),
        sql`${employeeAdvances.status} != 'CANCELLED'`,
        orSqlNoteMatch(marker, loanRequestId),
      ),
    )
    .for("share")
    .limit(1);
  if (existing.length > 0) {
    throw new TRPCError({
      code: "CONFLICT",
      message: appErrorMessage({
        what: "تم تسجيل ذمة استقطاع لهذا الطلب مسبقاً",
        why: `السلفة #${existing[0].id} منشأة بالفعل بناءً على الطلب #${loanRequestId}`,
        doThis: "تحقّق من جدول السلف النشطة بدلاً من إنشاء استقطاع مكرر",
      }),
    });
  }
}

function orSqlNoteMatch(marker: string, loanRequestId: number) {
  const altMarker = `%طلب رقم #${loanRequestId}%`;
  return sql`(${employeeAdvances.note} LIKE ${marker} OR ${employeeAdvances.note} LIKE ${altMarker})`;
}

/**
 * معالجة طلبات السلف المنتهي شهرها:
 * - CANCEL: إلغاء نظيف عند عدم الصرف
 * - REISSUE_CURRENT_PERIOD: إلغاء القديم + إعادة إنشاء طلب للشهر الحالي ضمن السعة
 * - DISBURSE_LATE: صرف نقدي متأخر اليوم (درج أو خزينة) بإقرار المالك وإدراج ذمة في المسير المفتوح
 * - RECOVER_HANDED_CASH: إقرار المالك بأن النقد سُلّم مسبقاً في شهر الطلب دون صرف يومي، مع قيد متوازن وذمة خصم
 */
export async function resolveExpiredLoanRequest(
  actor: MaybeScopedActor,
  input: ResolveExpiredLoanInput,
) {
  const { reason, clientRequestId, targetMode } =
    validateResolveExpiredLoanInput(input);
  const currentPeriod = baghdadToday().slice(0, 7);

  return withTx(async (tx) => {
    if (
      input.action !== "DISBURSE_LATE" &&
      input.action !== "RECOVER_HANDED_CASH"
    ) {
      await assertOperationAuthorityTx(
        tx,
        actor,
        "hrEnterprise.loans.resolveExpired",
        currentHrWriteAllowed,
      );
    }

    const [preview] = await tx
      .select()
      .from(employeeLoanRequests)
      .where(eq(employeeLoanRequests.id, input.loanRequestId))
      .limit(1);
    if (!preview) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "تعذّرت معالجة طلب السلفة المنتهية",
          why: "طلب السلفة المطلوب غير موجود في النظام",
          doThis: "حدّث قائمة السلف وتحقق من رقم الطلب",
        }),
      });
    }
    resolveScopedBranchId(actor, Number(preview.branchId));

    // الإجراءان DISBURSE_LATE و RECOVER_HANDED_CASH محصوران بمالك النظام النشط قبل أي فحص replay.
    // نجري هنا فحصاً غير قافل ثم نثبّت أقفال users FOR SHARE بعد lockBranchMonthCloseGate (وCashSource لـ DISBURSE_LATE).
    if (
      input.action === "DISBURSE_LATE" ||
      input.action === "RECOVER_HANDED_CASH"
    ) {
      const resolvedOwner = await resolveApprovalActor(
        tx,
        { ...actor, branchId: actor.branchId ?? Number(preview.branchId) },
        { current: false },
      );
      if (!resolvedOwner.isOwner) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: appErrorMessage({
            what: "الإجراء محصور بحساب مالك النظام النشط",
            why: "تسوية أو صرف السلف المنتهية الشهر يترتب عليها أثر مالي ومحاسبي يتطلب إقرار المالك",
            doThis: "اطلب من مالك النظام تنفيذ هذه المعالجة",
          }),
        });
      }
    }

    const idemOp = "loan.expired.resolve";
    const idemKey = clientRequestId ? `${preview.id}:${clientRequestId}` : null;
    const idemPayloadHash = idempotencyHash({
      loanRequestId: Number(preview.id),
      action: input.action,
      cashBucket:
        input.action === "DISBURSE_LATE" ? input.cashBucket ?? null : null,
      targetMode: input.action === "DISBURSE_LATE" ? targetMode : null,
    });

    // إعادة idempotent سريعة فقط عند تطابق مفتاح الطلب + الإجراء + الخيارات
    if (idemKey) {
      const existingRefId = await checkIdempotency(
        tx,
        idemOp,
        idemKey,
        idemPayloadHash,
        { requireStoredHash: true },
      );
      if (existingRefId != null) {
        if (
          input.action === "CANCEL" &&
          preview.status === "CANCELLED" &&
          Number(existingRefId) === Number(preview.id)
        ) {
          return {
            id: Number(preview.id),
            action: input.action,
            status: "CANCELLED" as const,
            replayed: true,
          };
        }
        if (
          input.action === "REISSUE_CURRENT_PERIOD" &&
          preview.status === "CANCELLED"
        ) {
          const [reissued] = await tx
            .select()
            .from(employeeLoanRequests)
            .where(eq(employeeLoanRequests.id, Number(existingRefId)))
            .limit(1);
          if (
            reissued &&
            Number(reissued.employeeId) === Number(preview.employeeId)
          ) {
            return {
              id: Number(preview.id),
              newRequestId: Number(reissued.id),
              action: input.action,
              status: reissued.status,
              payrollPeriod: reissued.payrollPeriod,
              replayed: true,
            };
          }
        }
        if (
          (input.action === "DISBURSE_LATE" ||
            input.action === "RECOVER_HANDED_CASH") &&
          preview.status === "DISBURSED" &&
          preview.advanceId != null &&
          Number(existingRefId) === Number(preview.advanceId)
        ) {
          const dedupeKey =
            input.action === "DISBURSE_LATE"
              ? `EXPIRED_ADVANCE_DISBURSE:${preview.id}`
              : `EXPIRED_ADVANCE_RECOVERY:${preview.id}`;
          const [entry] = await tx
            .select({ id: accountingEntries.id })
            .from(accountingEntries)
            .where(eq(accountingEntries.dedupeKey, dedupeKey))
            .limit(1);
          if (entry) {
            if (
              input.action === "DISBURSE_LATE" ||
              input.action === "RECOVER_HANDED_CASH"
            ) {
              await assertOperationAuthorityTx(
                tx,
                actor,
                "hrEnterprise.loans.resolveExpired",
                currentHrWriteAllowed,
              );
              const replayOwner = await resolveApprovalActor(
                tx,
                { ...actor, branchId: actor.branchId ?? Number(preview.branchId) },
                { current: true },
              );
              if (!replayOwner.isOwner) {
                throw new TRPCError({
                  code: "FORBIDDEN",
                  message: appErrorMessage({
                    what: "الإجراء محصور بحساب مالك النظام النشط",
                    why: "تسوية أو صرف السلف المنتهية الشهر يترتب عليها أثر مالي ومحاسبي يتطلب إقرار المالك",
                    doThis: "اطلب من مالك النظام تنفيذ هذه المعالجة",
                  }),
                });
              }
            }
            return {
              id: Number(preview.id),
              advanceId: Number(preview.advanceId),
              receiptId:
                preview.receiptId == null ? null : Number(preview.receiptId),
              action: input.action,
              status: "DISBURSED" as const,
              replayed: true,
            };
          }
        }
        throw new TRPCError({
          code: "CONFLICT",
          message: appErrorMessage({
            what: "تعارض في مفتاح معالجة السلفة المنتهية",
            why: "مفتاح الإرسال مسجّل مسبقاً ولا يطابق الحالة الحالية لطلب السلفة",
            doThis: "حدّث قائمة السلف وأعد المحاولة بمفتاح طلب جديد",
          }),
        });
      }
    }

    const actorAuditSource = {
      userId: actor.userId,
      branchId: actor.branchId ?? Number(preview.branchId),
    };

    const previewReceiptId =
      preview.receiptId == null ? null : Number(preview.receiptId);

    if (input.action === "CANCEL") {
      const lockedReceipt = await lockLinkedReceiptForExpiredRequestTx(
        tx,
        previewReceiptId,
      );
      const [lr] = await tx
        .select()
        .from(employeeLoanRequests)
        .where(eq(employeeLoanRequests.id, input.loanRequestId))
        .for("update")
        .limit(1);
      if (!lr) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: appErrorMessage({
            what: "طلب السلفة غير موجود",
            why: "تعذّر العثور على طلب السلفة المطلوب عند قفله للإلغاء",
            doThis: "حدّث قائمة السلف وتحقق من رقم الطلب",
          }),
        });
      }
      if (!isExpiredLoanRequestCandidate(lr, currentPeriod)) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: appErrorMessage({
            what: "لا تنطبق شروط معالجة السلفة المنتهية على هذا الطلب",
            why: `الحالة الحالية (${lr.status}) لشهر (${lr.payrollPeriod ?? "غير محدد"}) ليست طلباً معلقاً/معتمداً من شهر سابق`,
            doThis: "حدّث القائمة وتحقق من حالة الطلب",
          }),
        });
      }
      await assertNoLinkedCompletedOrPendingReceiptTx(
        tx,
        lockedReceipt,
        previewReceiptId,
        lr.receiptId == null ? null : Number(lr.receiptId),
        true,
      );
      await tx
        .update(employeeLoanRequests)
        .set({
          status: "CANCELLED",
          rejectionReason: reason,
        })
        .where(eq(employeeLoanRequests.id, lr.id));
      if (idemKey) {
        await recordIdempotencyKey(
          tx,
          idemOp,
          idemKey,
          Number(lr.id),
          idemPayloadHash,
        );
      }
      await logAuditTx(tx, actorAuditSource, {
        action: "employeeLoan.expired.cancel",
        entityType: "employeeLoanRequest",
        entityId: lr.id,
        branchId: Number(lr.branchId),
        oldValue: { status: lr.status, payrollPeriod: lr.payrollPeriod },
        newValue: { status: "CANCELLED", reason },
      });
      return {
        id: Number(lr.id),
        action: input.action,
        status: "CANCELLED" as const,
        replayed: false,
      };
    }

    if (input.action === "REISSUE_CURRENT_PERIOD") {
      const [existingNew] = await tx
        .select({ id: employeeLoanRequests.id })
        .from(employeeLoanRequests)
        .where(eq(employeeLoanRequests.clientRequestId, clientRequestId))
        .limit(1);
      if (existingNew) {
        throw new TRPCError({
          code: "CONFLICT",
          message: appErrorMessage({
            what: "مفتاح إعادة الإصدار مستعمل مسبقاً",
            why: "مفتاح الإرسال المرسل مرتبط بطلب سلفة آخر",
            doThis: "أعد فتح النافذة وأرسل بمفتاح جديد",
          }),
        });
      }

      const lockedReceipt = await lockLinkedReceiptForExpiredRequestTx(
        tx,
        previewReceiptId,
      );
      const capacity = await getEmployeeAdvanceCapacityTx(tx, {
        employeeId: Number(preview.employeeId),
        scopedBranchId: canCrossBranches(actor) ? null : Number(preview.branchId),
        period: currentPeriod,
        lock: true,
      });
      const [lr] = await tx
        .select()
        .from(employeeLoanRequests)
        .where(eq(employeeLoanRequests.id, input.loanRequestId))
        .for("update")
        .limit(1);
      if (!lr || !isExpiredLoanRequestCandidate(lr, currentPeriod)) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: appErrorMessage({
            what: "لا يمكن إعادة إصدار طلب السلفة",
            why: "الطلب لم يعد معلقاً أو معتمداً من شهر سابق",
            doThis: "حدّث قائمة السلف وتحقق من الحالة",
          }),
        });
      }
      await assertNoLinkedCompletedOrPendingReceiptTx(
        tx,
        lockedReceipt,
        previewReceiptId,
        lr.receiptId == null ? null : Number(lr.receiptId),
        false,
      );
      const loanAmount = money(lr.amount);
      assertAdvanceWithinCapacity(loanAmount, capacity);

      await tx
        .update(employeeLoanRequests)
        .set({
          status: "CANCELLED",
          rejectionReason: `أُعيد إصداره للشهر ${currentPeriod}: ${reason}`.slice(
            0,
            255,
          ),
        })
        .where(eq(employeeLoanRequests.id, lr.id));

      const [reissuedRes] = await tx.insert(employeeLoanRequests).values({
        employeeId: lr.employeeId,
        branchId: capacity.branchId,
        amount: toDbMoney(loanAmount),
        installmentsCount: 1,
        monthlyDeduction: toDbMoney(loanAmount),
        payrollPeriod: currentPeriod,
        clientRequestId,
        reason: lr.reason || reason,
        status: "PENDING",
        createdById: actor.userId,
      });
      const newRequestId = extractInsertId(reissuedRes);
      if (idemKey) {
        await recordIdempotencyKey(
          tx,
          idemOp,
          idemKey,
          newRequestId,
          idemPayloadHash,
        );
      }
      await logAuditTx(tx, actorAuditSource, {
        action: "employeeLoan.expired.reissue",
        entityType: "employeeLoanRequest",
        entityId: lr.id,
        branchId: capacity.branchId,
        oldValue: { status: lr.status, payrollPeriod: lr.payrollPeriod },
        newValue: {
          newRequestId,
          payrollPeriod: currentPeriod,
          reason,
        },
      });
      return {
        id: Number(lr.id),
        newRequestId,
        action: input.action,
        status: "PENDING" as const,
        payrollPeriod: currentPeriod,
        replayed: false,
      };
    }

    const branchId = Number(preview.branchId);

    if (input.action === "DISBURSE_LATE") {
      const cashBucket = input.cashBucket!;
      let shiftId: number | null = null;
      let treasuryApproval: ExternalTreasuryDisbursementApproval | null = null;

      // ترتيب الأقفال الصارم: monthCloseGate -> CashSource -> Users SHARE -> employees FOR UPDATE -> employeeLoanRequests
      await lockBranchMonthCloseGate(tx, branchId);
      await assertPeriodOpen(tx, new Date());

      if (cashBucket === "TREASURY") {
        treasuryApproval = await authorizeExternalTreasuryDisbursement(tx, {
          actor: {
            userId: actor.userId,
            branchId,
            role: actor.role,
            isOwner: actor.isOwner,
          },
          makerUserIds: [preview.createdById],
          branchIds: [branchId],
          operation: "صرف متأخر لسلفة منتهية الشهر من الخزينة",
        });
        await assertOperationAuthorityTx(
          tx,
          actor,
          "hrEnterprise.loans.resolveExpired",
          currentHrWriteAllowed,
        );
      } else {
        shiftId = await requireOpenShiftIdTx(
          tx,
          actor.userId,
          branchId,
          "صرف متأخر لسلفة منتهية الشهر من الدرج",
        );
        await lockCashSourceForUpdate(tx, {
          branchId,
          cashBucket: "DRAWER",
          shiftId,
        });
        const [lockedShift] = await tx
          .select({ userId: shifts.userId })
          .from(shifts)
          .where(eq(shifts.id, shiftId))
          .limit(1);
        if (!lockedShift || Number(lockedShift.userId) !== actor.userId) {
          throw new TRPCError({
            code: "FORBIDDEN",
            message: appErrorMessage({
              what: "تعذّر الصرف من درج مستخدم آخر",
              why: "الوردية المفتوحة لا تتبع حساب المنفذ الحالي",
              doThis: "افتح ورديتك الخاصة أو اختر الخزينة",
            }),
          });
        }
        await assertOperationAuthorityTx(
          tx,
          actor,
          "hrEnterprise.loans.resolveExpired",
          currentHrWriteAllowed,
        );
        const [owner] = await tx
          .select({ id: users.id, isActive: users.isActive, isOwner: users.isOwner })
          .from(users)
          .where(eq(users.id, actor.userId))
          .for("share")
          .limit(1);
        if (!owner?.isActive || !owner.isOwner) {
          throw new TRPCError({
            code: "FORBIDDEN",
            message: appErrorMessage({
              what: "غير مصرّح بالصرف المتأخر",
              why: "يلزم حساب مالك نشط لتنفيذ الصرف المتأخر لسلفة منتهية الشهر",
              doThis: "تأكد من تفعيل حساب المالك وأعد المحاولة",
            }),
          });
        }
      }

      const lockedReceipt = await lockLinkedReceiptForExpiredRequestTx(
        tx,
        previewReceiptId,
      );

      if (targetMode === "CURRENT_PERIOD_SALARY_ADVANCE") {
        const capacity = await getEmployeeAdvanceCapacityTx(tx, {
          employeeId: Number(preview.employeeId),
          scopedBranchId: canCrossBranches(actor) ? null : branchId,
          period: currentPeriod,
          lock: true,
        });
        assertAdvanceWithinCapacity(money(preview.amount), capacity);
      }

      const [emp] = await tx
        .select({
          id: employees.id,
          firstName: employees.firstName,
          fatherName: employees.fatherName,
          grandfatherName: employees.grandfatherName,
          lastName: employees.lastName,
          employmentStatus: employees.employmentStatus,
        })
        .from(employees)
        .where(eq(employees.id, Number(preview.employeeId)))
        .for("update")
        .limit(1);
      if (!emp || emp.employmentStatus !== "active") {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: appErrorMessage({
            what: "لا يمكن صرف السلفة المتأخرة",
            why: "الموظف ليس على رأس العمل بحالة نشطة",
            doThis: "تحقق من الحالة الوظيفية للموظف أولاً",
          }),
        });
      }

      const [lr] = await tx
        .select()
        .from(employeeLoanRequests)
        .where(eq(employeeLoanRequests.id, input.loanRequestId))
        .for("update")
        .limit(1);
      if (!lr || !isExpiredLoanRequestCandidate(lr, currentPeriod) || lr.advanceId != null) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: appErrorMessage({
            what: "تعذّر تنفيذ الصرف المتأخر",
            why: "الطلب لم يعد مؤهلاً كسلفة منتهية الشهر غير مصروفة",
            doThis: "حدّث القائمة وتحقق من حالة الطلب",
          }),
        });
      }

      await assertNoLinkedCompletedOrPendingReceiptTx(
        tx,
        lockedReceipt,
        previewReceiptId,
        lr.receiptId == null ? null : Number(lr.receiptId),
        false,
      );
      await assertNoExistingAdvanceForExpiredRequestTx(
        tx,
        Number(lr.employeeId),
        Number(lr.id),
      );

      const loanAmount = money(lr.amount);
      if (cashBucket === "TREASURY") {
        await assertApprovedTreasuryOutAvailable(
          tx,
          {
            branchId,
            amount: toDbMoney(loanAmount),
            operation: "صرف متأخر لسلفة منتهية الشهر من الخزينة",
          },
          treasuryApproval!,
        );
      } else {
        await assertCashOutAvailable(tx, {
          branchId,
          cashBucket: "DRAWER",
          shiftId,
          amount: toDbMoney(loanAmount),
          operation: "صرف متأخر لسلفة منتهية الشهر من الدرج",
        });
      }

      const [attDoc] = await tx
        .select({ fileUrl: employeeDocuments.fileUrl })
        .from(employeeDocuments)
        .where(
          and(
            eq(employeeDocuments.employeeId, lr.employeeId),
            eq(employeeDocuments.documentNumber, `LOAN-REQ-ATT:${lr.id}`),
          ),
        )
        .limit(1);
      const attachmentUrl = attDoc?.fileUrl ?? null;
      const empName = fullEmployeeName(emp);
      const dedupeKey = `EXPIRED_ADVANCE_DISBURSE:${lr.id}`;
      const baseClientRequestId =
        lr.clientRequestId?.trim() || `EXPIRED-${lr.id}-${clientRequestId}`;
      const sourceClientRequestId =
        await allocateAdvanceVoucherClientRequestIdTx(tx, baseClientRequestId);

      const { receiptId } =
        await insertCompletedAdvanceDisbursementReceiptAndLedgerTx(tx, {
          branchId,
          cashBucket,
          shiftId,
          loanRequestId: Number(lr.id),
          employeeId: Number(lr.employeeId),
          employeeName: empName,
          loanAmount,
          reason: lr.reason ?? reason,
          sourceClientRequestId,
          attachmentUrl,
          createdBy: Number(lr.createdById),
          approvedBy: actor.userId,
          approvedAt: new Date(),
          executedBy: actor.userId,
          dedupeKey,
          notes: `EXPIRED_ADVANCE_DISBURSE: صرف متأخر لطلب منتهي #${lr.id} (${lr.payrollPeriod}) — ${reason}`.slice(
            0,
            255,
          ),
        });

      const isCurrentSalaryAdvance =
        targetMode === "CURRENT_PERIOD_SALARY_ADVANCE";
      const [advRes] = await tx.insert(employeeAdvances).values({
        employeeId: lr.employeeId,
        branchId,
        amount: toDbMoney(loanAmount),
        remaining: toDbMoney(loanAmount),
        monthlyDeduction: toDbMoney(loanAmount),
        sourceType: isCurrentSalaryAdvance ? "SALARY_ADVANCE" : "OTHER_DEDUCTION",
        payrollPeriod: isCurrentSalaryAdvance ? currentPeriod : null,
        status: "ACTIVE",
        receiptId,
        note: `صرف متأخر لسلفة منتهية الشهر ${lr.payrollPeriod} (طلب #${lr.id}) — ${reason}`.slice(
          0,
          255,
        ),
        createdBy: actor.userId,
      });
      const advanceId = extractInsertId(advRes);

      await tx
        .update(employeeLoanRequests)
        .set({
          status: "DISBURSED",
          advanceId,
          receiptId,
          disbursedById: actor.userId,
          disbursedAt: new Date(),
        })
        .where(eq(employeeLoanRequests.id, lr.id));

      await autoSyncEmployeeAdvanceToDraftPayrollTx(
        tx,
        Number(lr.employeeId),
        currentPeriod,
      );
      if (idemKey) {
        await recordIdempotencyKey(
          tx,
          idemOp,
          idemKey,
          advanceId,
          idemPayloadHash,
        );
      }

      await logAuditTx(tx, actorAuditSource, {
        action: "employeeLoan.expired.disburseLate",
        entityType: "employeeLoanRequest",
        entityId: lr.id,
        branchId,
        oldValue: { status: lr.status, payrollPeriod: lr.payrollPeriod },
        newValue: {
          advanceId,
          receiptId,
          cashBucket,
          targetMode,
          amount: toDbMoney(loanAmount),
          reason,
          dedupeKey,
        },
      });

      return {
        id: Number(lr.id),
        advanceId,
        receiptId,
        action: input.action,
        status: "DISBURSED" as const,
        replayed: false,
      };
    }

    // RECOVER_HANDED_CASH: إقرار المالك بأن الموظف استلم النقد في الشهر المنتهي دون تسجيل الصرف
    // ترتيب الأقفال الصارم: monthCloseGate (branches FOR UPDATE) -> Users SHARE -> receipts -> employees FOR UPDATE
    await lockBranchMonthCloseGate(tx, branchId);
    await assertPeriodOpen(tx, new Date());
    await assertOperationAuthorityTx(
      tx,
      actor,
      "hrEnterprise.loans.resolveExpired",
      currentHrWriteAllowed,
    );
    const currentOwner = await resolveApprovalActor(
      tx,
      { ...actor, branchId: actor.branchId ?? branchId },
      { current: true },
    );
    if (!currentOwner.isOwner) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: appErrorMessage({
          what: "الإجراء محصور بحساب مالك النظام النشط",
          why: "تسوية أو صرف السلف المنتهية الشهر يترتب عليها أثر مالي ومحاسبي يتطلب إقرار المالك",
          doThis: "اطلب من مالك النظام تنفيذ هذه المعالجة",
        }),
      });
    }
    const lockedReceipt = await lockLinkedReceiptForExpiredRequestTx(
      tx,
      previewReceiptId,
    );

    const [emp] = await tx
      .select({
        id: employees.id,
        firstName: employees.firstName,
        fatherName: employees.fatherName,
        grandfatherName: employees.grandfatherName,
        lastName: employees.lastName,
        employmentStatus: employees.employmentStatus,
      })
      .from(employees)
      .where(eq(employees.id, Number(preview.employeeId)))
      .for("update")
      .limit(1);
    if (!emp) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "الموظف غير موجود",
          why: "تعذّر العثور على ملف الموظف المرتبط بطلب السلفة المنتهية",
          doThis: "تحقق من قائمة الموظفين قبل إعادة المعالجة",
        }),
      });
    }

    const [lr] = await tx
      .select()
      .from(employeeLoanRequests)
      .where(eq(employeeLoanRequests.id, input.loanRequestId))
      .for("update")
      .limit(1);
    if (!lr || !isExpiredLoanRequestCandidate(lr, currentPeriod) || lr.advanceId != null) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "تعذّر إثبات استرداد السلفة المنتهية",
          why: "الطلب لم يعد مؤهلاً كسلفة منتهية الشهر غير مصروفة",
          doThis: "حدّث القائمة وتحقق من حالة الطلب",
        }),
      });
    }
    await assertNoLinkedCompletedOrPendingReceiptTx(
      tx,
      lockedReceipt,
      previewReceiptId,
      lr.receiptId == null ? null : Number(lr.receiptId),
      false,
    );
    await assertNoExistingAdvanceForExpiredRequestTx(
      tx,
      Number(lr.employeeId),
      Number(lr.id),
    );

    const loanAmount = money(lr.amount);
    const dedupeKey = `EXPIRED_ADVANCE_RECOVERY:${lr.id}`;
    const [existingRecoveryEntry] = await tx
      .select({ id: accountingEntries.id })
      .from(accountingEntries)
      .where(eq(accountingEntries.dedupeKey, dedupeKey))
      .for("update")
      .limit(1);
    if (existingRecoveryEntry) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "قيد تسوية السلفة المنتهية موجود بالفعل",
          why: `تم ترحيل قيد الاسترداد (${dedupeKey}) مسبقاً`,
          doThis: "حدّث القائمة وتحقق من حالة السلفة",
        }),
      });
    }

    const sourceComponents = {
      roleDebits: { EMPLOYEE_ADVANCES: loanAmount },
      roleCredits: { OTHER_REVENUE: loanAmount },
    };
    const postingIntent = createPostingIntent(
      "ADJUST_CUSTODY_RECOVERY",
      "ADJUST",
      [
        debitLine("EMPLOYEE_ADVANCES", loanAmount),
        creditLine("OTHER_REVENUE", loanAmount),
      ],
      sourceComponents,
    );
    await postEntry(tx, {
      entryType: "ADJUST",
      branchId,
      dedupeKey,
      amount: loanAmount,
      notes: `إثبات ذمة سلفة منتهية الشهر ${lr.payrollPeriod} مصروفة نقداً مسبقاً (طلب #${lr.id}) — ${reason}`.slice(
        0,
        255,
      ),
      createdBy: actor.userId,
      postingIntent,
      postingSourceComponents: sourceComponents,
    });

    const [advRes] = await tx.insert(employeeAdvances).values({
      employeeId: lr.employeeId,
      branchId,
      amount: toDbMoney(loanAmount),
      remaining: toDbMoney(loanAmount),
      monthlyDeduction: toDbMoney(loanAmount),
      sourceType: "OTHER_DEDUCTION",
      payrollPeriod: null,
      status: "ACTIVE",
      receiptId: null,
      note: `استرداد سلفة منتهية الشهر مصروفة نقداً مسبقاً (طلب #${lr.id}) — ${reason}`.slice(
        0,
        255,
      ),
      createdBy: actor.userId,
    });
    const advanceId = extractInsertId(advRes);

    await tx
      .update(employeeLoanRequests)
      .set({
        status: "DISBURSED",
        advanceId,
        disbursedById: actor.userId,
        disbursedAt: new Date(),
      })
      .where(eq(employeeLoanRequests.id, lr.id));

    await autoSyncEmployeeAdvanceToDraftPayrollTx(
      tx,
      Number(lr.employeeId),
      currentPeriod,
    );
    if (idemKey) {
      await recordIdempotencyKey(
        tx,
        idemOp,
        idemKey,
        advanceId,
        idemPayloadHash,
      );
    }

    await logAuditTx(tx, actorAuditSource, {
      action: "employeeLoan.expired.recoverHandedCash",
      entityType: "employeeLoanRequest",
      entityId: lr.id,
      branchId,
      oldValue: { status: lr.status, payrollPeriod: lr.payrollPeriod },
      newValue: {
        advanceId,
        amount: toDbMoney(loanAmount),
        reason,
        dedupeKey,
      },
    });

    return {
      id: Number(lr.id),
      advanceId,
      receiptId: null,
      action: input.action,
      status: "DISBURSED" as const,
      replayed: false,
    };
  });
}
