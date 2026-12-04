import { and, desc, eq, sql } from "drizzle-orm";
import { TRPCError } from "@trpc/server";
import Decimal from "decimal.js";
import { appErrorMessage } from "@shared/errors";
import { fullEmployeeName, type LoanCashBucket } from "@shared/hr";
import { levelSatisfies } from "@shared/permissions";
import { isPaymentVoucherWithinCap } from "@shared/atomicPermissions";
import {
  accountingEntries,
  employeeAdvances,
  employeeDocuments,
  employeeLoanRequests,
  employees,
  idempotencyKeys,
  receipts,
  shifts,
  users,
} from "../../drizzle/schema";
import { isRolloutOn } from "../config/rolloutFlags";
import { assertValidImageDataUrl } from "../lib/imageValidation";
import { planApproval } from "./approval/ownerGate";
import { loadCurrentOperationalAuthorityTx } from "./authorization/currentOperationalAuthority";
import {
  assertMakerCheckerOrOwner,
  assertNotSelfBeneficiary,
} from "./hr/selfDealingGuard";
import { lockBranchMonthCloseGate } from "./reports/monthCloseGate";
import { getDb, type Tx } from "../db";
import { withTx, type MaybeScopedActor } from "./tx";
import { money, toDbMoney } from "./money";
import { extractInsertId } from "../lib/insertId";
import { openShiftIdTx, requireOpenShiftIdTx } from "./shiftService";
import { postEntry } from "./ledgerService";
import {
  createPostingIntent,
  signedPostingLines,
  type PostingSourceComponents,
} from "./accounting/postingEngine";
import {
  assertApprovedTreasuryOutAvailable,
  assertCashOutAvailable,
  authorizeExternalTreasuryDisbursement,
  computeDrawerCashBalance,
  computeTreasuryCashBalance,
  lockCashSourceForUpdate,
  type ExternalTreasuryDisbursementApproval,
} from "./cash/cashAvailability";
import { baghdadToday, todayUtcDate } from "./businessDay";
import {
  assertAdvanceWithinCapacity,
  getEmployeeAdvanceCapacityTx,
} from "./employeeAdvanceCapacityService";
import { canCrossBranches } from "../lib/branchAuthority";
import { computeSignature, nextVoucherNumber } from "./voucher/helpers";
import { autoSyncEmployeeAdvanceToDraftPayrollTx } from "./payroll/syncAdvances";
import {
  employeeAdvanceReference,
  employeeAdvanceSourceHash,
  encodeSystemPaymentRequest,
  isCanonicalSystemPaymentRequest,
  parseSystemPaymentRequest,
  type SystemPaymentRequest,
} from "./voucher/create";
import { recordIdempotencyKey } from "./idempotency";
import {
  assertOperationAuthorityTx,
  type StoredOperationSnapshot,
} from "./authorization/operationAuthority";

function currentHrWriteAllowed(current: StoredOperationSnapshot): boolean {
  return (
    current.isOwner === true ||
    levelSatisfies(current.resolvedPermissions?.hr, "FULL")
  );
}

function requireDb() {
  const db = getDb();
  if (!db) throw new Error("DATABASE_URL not set");
  return db;
}

export type LoanRequestStatus =
  | "PENDING"
  | "APPROVED"
  | "REJECTED"
  | "CANCELLED"
  | "DISBURSED";

export interface RequestLoanInput {
  employeeId: number;
  /** حقل توافق قديم؛ المرجع الحاكم هو فرع الموظف ويجب أن يطابقه إن أُرسل. */
  branchId?: number | null;
  amount: string | number;
  /** حقول توافق قديمة مقبولة فقط إذا عبّرت صراحةً عن تسوية شهر واحد. */
  installmentsCount?: number | null;
  monthlyDeduction?: string | number | null;
  reason?: string | null;
  attachmentUrl?: string | null;
  clientRequestId: string;
}

function assertSingleMonthAdvanceTerms(
  input: RequestLoanInput,
  amount: Decimal,
): void {
  if (input.installmentsCount != null && input.installmentsCount !== 1) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "شروط السلفة غير صالحة",
        why: "السلفة الجديدة تُسوّى كاملةً في شهر الطلب ولا تقبل أكثر من قسط واحد",
        doThis: "اجعل عدد الأقساط 1 أو احذف الحقل القديم",
      }),
    });
  }
  if (input.monthlyDeduction == null) return;

  let monthlyDeduction: Decimal;
  try {
    monthlyDeduction = money(input.monthlyDeduction);
  } catch {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "قيمة تسوية السلفة غير صالحة",
        why: "قيمة الخصم الشهري القديمة ليست مبلغاً مالياً صالحاً",
        doThis: "اجعل الخصم الشهري مساوياً لمبلغ السلفة أو احذف الحقل القديم",
      }),
    });
  }
  if (!monthlyDeduction.eq(amount)) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "شروط السلفة غير صالحة",
        why: "الخصم الشهري يجب أن يساوي مبلغ السلفة لأن التسوية تتم كاملةً في شهر الطلب",
        doThis: "اجعل الخصم الشهري مساوياً لمبلغ السلفة أو احذف الحقل القديم",
      }),
    });
  }
}

function assertLegacyBranchMatchesEmployee(
  requestedBranchId: number | null | undefined,
  employeeBranchId: number,
): void {
  if (requestedBranchId == null) return;
  if (Number(requestedBranchId) === employeeBranchId) return;
  throw new TRPCError({
    code: "BAD_REQUEST",
    message: appErrorMessage({
      what: "فرع طلب السلفة غير صحيح",
      why: "الفرع المرسل في الحقل القديم لا يطابق الفرع الحالي للموظف",
      doThis: "حدّث بيانات الموظف أو أعد الطلب بفرع الموظف الصحيح",
    }),
  });
}

type EmployeeAdvanceSystemRequest = Extract<
  SystemPaymentRequest,
  { kind: "EMPLOYEE_ADVANCE" }
>;

function sameLoanRequestPayload(
  existing: typeof employeeLoanRequests.$inferSelect,
  input: RequestLoanInput,
  amount: Decimal,
): boolean {
  return (
    Number(existing.employeeId) === input.employeeId &&
    money(existing.amount).eq(amount) &&
    (existing.reason ?? "") === (input.reason?.trim() ?? "")
  );
}

function loanRequestReplay(
  actor: MaybeScopedActor,
  existing: typeof employeeLoanRequests.$inferSelect,
  input: RequestLoanInput,
  amount: Decimal,
) {
  if (!sameLoanRequestPayload(existing, input, amount)) {
    throw new TRPCError({
      code: "CONFLICT",
      message: appErrorMessage({
        what: "تعذّرت إعادة طلب السلفة",
        why: "مفتاح الإرسال استُعمل سابقاً ببيانات مختلفة",
        doThis: "حدّث الصفحة وأنشئ طلباً جديداً بمفتاح جديد",
      }),
    });
  }
  assertRequestBranch(actor, Number(existing.branchId));
  assertLegacyBranchMatchesEmployee(input.branchId, Number(existing.branchId));
  return {
    id: Number(existing.id),
    status: existing.status,
    payrollPeriod: existing.payrollPeriod,
    replayed: true,
  };
}

function scopedBranch(actor: MaybeScopedActor): number | null {
  if (canCrossBranches(actor)) return null;
  if (actor.branchId == null) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: appErrorMessage({
        what: "تعذّر تنفيذ عملية السلفة",
        why: "لا يوجد فرع مسند للمستخدم",
        doThis: "راجع مسؤول النظام لتعيين فرع للحساب",
      }),
    });
  }
  return Number(actor.branchId);
}

function assertRequestBranch(actor: MaybeScopedActor, branchId: number): void {
  const scoped = scopedBranch(actor);
  if (scoped != null && scoped !== Number(branchId)) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: appErrorMessage({
        what: "تعذّر تنفيذ عملية السلفة",
        why: "الطلب غير موجود ضمن نطاق فرعك",
        doThis: "أعد فتح قائمة السلف من الفرع الصحيح",
      }),
    });
  }
}

/** تقديم طلب سلفة / قرض (ذاتي عبر التطبيق أو من الموظف). */
export async function requestEmployeeLoan(
  actor: MaybeScopedActor,
  input: RequestLoanInput,
  authorityPath:
    | "payroll.advanceGrant"
    | "hrEnterprise.loans.request" = "payroll.advanceGrant",
) {
  return withTx(async (tx) => {
    await assertOperationAuthorityTx(
      tx,
      actor,
      authorityPath,
      currentHrWriteAllowed,
    );
    const amount = money(input.amount);
    if (amount.lte(0)) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "مبلغ السلفة غير صحيح",
          why: "يجب أن يكون مبلغ السلفة المطلوب أكبر من صفر",
          doThis: "أدخل مبلغ سلفة صالحاً وموجباً",
        }),
      });
    }
    assertSingleMonthAdvanceTerms(input, amount);

    const clientRequestId = input.clientRequestId.trim();
    if (!clientRequestId) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعذّر تسجيل طلب السلفة",
          why: "مفتاح إعادة إرسال طلب السلفة مطلوب لمنع تكرار الطلب",
          doThis: "أعد فتح نموذج السلفة ثم أرسل الطلب من جديد",
        }),
      });
    }
    const [existingBeforeLock] = await tx
      .select()
      .from(employeeLoanRequests)
      .where(eq(employeeLoanRequests.clientRequestId, clientRequestId))
      .limit(1);
    if (existingBeforeLock) {
      return loanRequestReplay(actor, existingBeforeLock, input, amount);
    }

    const period = baghdadToday().slice(0, 7);
    const capacity = await getEmployeeAdvanceCapacityTx(tx, {
      employeeId: input.employeeId,
      scopedBranchId: scopedBranch(actor),
      period,
      lock: true,
    });
    // القراءة القافلة بعد قفل الموظف هي الحسم في سباق طلبين بالمفتاح نفسه:
    // الخاسر يرى صف الفائز الحالي تحت REPEATABLE READ ويعيده بدل رفض السعة أو duplicate-key.
    const [existingAfterLock] = await tx
      .select()
      .from(employeeLoanRequests)
      .where(eq(employeeLoanRequests.clientRequestId, clientRequestId))
      .for("share")
      .limit(1);
    if (existingAfterLock) {
      return loanRequestReplay(actor, existingAfterLock, input, amount);
    }
    assertAdvanceWithinCapacity(amount, capacity);
    const branchId = capacity.branchId;
    assertLegacyBranchMatchesEmployee(input.branchId, branchId);

    const rawAttachment = input.attachmentUrl?.trim() || null;
    if (rawAttachment && rawAttachment.startsWith("data:")) {
      assertValidImageDataUrl(rawAttachment, 3_000_000, false);
    }

    const [res] = await tx.insert(employeeLoanRequests).values({
      employeeId: input.employeeId,
      branchId,
      amount: toDbMoney(amount),
      installmentsCount: 1,
      monthlyDeduction: toDbMoney(amount),
      payrollPeriod: period,
      clientRequestId,
      reason: input.reason?.trim() || null,
      status: "PENDING",
      createdById: actor.userId,
    });
    if (rawAttachment) {
      await tx.insert(employeeDocuments).values({
        employeeId: input.employeeId,
        documentType: "OTHER",
        title: `مرفق طلب سلفة #${res.insertId}`,
        documentNumber: `LOAN-REQ-ATT:${res.insertId}`,
        fileUrl: rawAttachment,
        createdById: actor.userId,
      });
    }

    return {
      id: res.insertId,
      status: "PENDING" as const,
      payrollPeriod: period,
      maxAvailable: capacity.maxAvailable,
      replayed: false,
    };
  });
}

/** مراجعة طلب السلفة (اعتماد أو رفض) من قبل الإدارة. */
export async function reviewEmployeeLoanRequest(
  actor: MaybeScopedActor,
  input: { id: number; action: "APPROVE" | "REJECT"; rejectionReason?: string },
) {
  return withTx(async (tx) => {
    await assertOperationAuthorityTx(
      tx,
      actor,
      "hrEnterprise.loans.review",
      currentHrWriteAllowed,
    );
    const [lr] = await tx
      .select()
      .from(employeeLoanRequests)
      .where(eq(employeeLoanRequests.id, input.id))
      .for("update")
      .limit(1);

    if (!lr) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "تعذّر مراجعة طلب السلفة",
          why: "طلب السلفة المطلوب غير موجود في سجلات النظام",
          doThis: "تحقّق من رقم الطلب وأعد المحاولة من قائمة السلف",
        }),
      });
    }

    assertRequestBranch(actor, Number(lr.branchId));

    if (lr.status !== "PENDING") {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "لا يمكن مراجعة طلب السلفة",
          why: `طلب السلفة ليس بحالة معلقة (${lr.status}) بل تم البت فيه مسبقاً`,
          doThis: "يمكن مراجعة واعتماد الطلبات المعلقة (PENDING) فقط",
        }),
      });
    }

    if (
      input.action === "APPROVE" &&
      lr.payrollPeriod !== baghdadToday().slice(0, 7)
    ) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "لا يمكن اعتماد طلب السلفة",
          why:
            lr.payrollPeriod == null
              ? "الطلب تاريخي وغير مصنف على شهر راتب موثوق"
              : `انتهى شهر الطلب (${lr.payrollPeriod}) دون صرفه`,
          doThis:
            "ألغِ الطلب القديم وأنشئ طلباً جديداً للشهر الجاري ليعاد احتساب الحد واعتماده",
        }),
      });
    }

    const actorAuthority = await loadCurrentOperationalAuthorityTx(
      tx,
      actor.userId,
    );
    const [beneficiary] = await tx
      .select({ userId: employees.userId })
      .from(employees)
      .where(eq(employees.id, lr.employeeId))
      .limit(1);
    if (
      !actorAuthority.isOwner &&
      beneficiary?.userId != null &&
      Number(beneficiary.userId) === actor.userId
    ) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: appErrorMessage({
          what: "غير مصرح باعتماد السلفة ذاتيا",
          why: "منع تعارض المصالح يحظر على المستفيد اعتماد طلب سلفته بنفسه لغير المالك",
          doThis: "اطلب من مدير مفوض اخر او المالك مراجعة واعتماد الطلب",
        }),
      });
    }
    if (!actorAuthority.isOwner && lr.createdById === actor.userId) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: appErrorMessage({
          what: "غير مصرّح باعتماد السلفة",
          why: "مبدأ فصل المهام (Maker-Checker): لا يجوز لمقدم طلب السلفة اعتماده بنفسه",
          doThis: "اطلب من مدير الفرع أو المسؤول المالي مراجعة واعتماد الطلب",
        }),
      });
    }

    const newStatus: LoanRequestStatus = input.action === "APPROVE" ? "APPROVED" : "REJECTED";

    const [updated] = await tx
      .update(employeeLoanRequests)
      .set({
        status: newStatus,
        reviewedById: actor.userId,
        reviewedAt: sql`NOW()`,
        rejectionReason: input.action === "REJECT" ? input.rejectionReason?.trim() || "مرفوض من الإدارة" : null,
      })
      .where(
        and(
          eq(employeeLoanRequests.id, input.id),
          eq(employeeLoanRequests.status, "PENDING"),
        ),
      );

    if (updated.affectedRows !== 1) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "تعذّر تثبيت قرار السلفة",
          why: "تغيّرت حالة الطلب أثناء المراجعة",
          doThis: "حدّث القائمة وراجع الحالة الحالية قبل إعادة المحاولة",
        }),
      });
    }

    return { id: input.id, status: newStatus };
  });
}

/** إلغاء طلب لم يُصرف بعد. العملية صفرية الأثر وتغلق أي سند صرف معلّق مرتبط بالطلب. */
export async function cancelEmployeeLoanRequest(
  actor: MaybeScopedActor,
  input: { id: number; reason?: string | null },
) {
  return withTx(async (tx) => {
    // ترتيب الأقفال الشامل: users/roles FOR SHARE -> employees FOR UPDATE -> employeeLoanRequests FOR UPDATE -> receipts FOR UPDATE
    await assertOperationAuthorityTx(
      tx,
      actor,
      "hrEnterprise.loans.cancel",
      currentHrWriteAllowed,
    );
    const actorAuthority = await loadCurrentOperationalAuthorityTx(
      tx,
      actor.userId,
    );

    const [preview] = await tx
      .select({
        id: employeeLoanRequests.id,
        employeeId: employeeLoanRequests.employeeId,
        branchId: employeeLoanRequests.branchId,
        receiptId: employeeLoanRequests.receiptId,
      })
      .from(employeeLoanRequests)
      .where(eq(employeeLoanRequests.id, input.id))
      .limit(1);
    if (!preview) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "تعذّر إلغاء طلب السلفة",
          why: "طلب السلفة غير موجود ضمن السجلات المتاحة",
          doThis: "حدّث قائمة السلف واختر الطلب من فرعه الصحيح",
        }),
      });
    }
    assertRequestBranch(actor, Number(preview.branchId));

    const [beneficiary] = await tx
      .select({ id: employees.id, userId: employees.userId })
      .from(employees)
      .where(eq(employees.id, Number(preview.employeeId)))
      .for("update")
      .limit(1);

    const [request] = await tx
      .select()
      .from(employeeLoanRequests)
      .where(eq(employeeLoanRequests.id, input.id))
      .for("update")
      .limit(1);
    if (!request) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "تعذّر إلغاء طلب السلفة",
          why: "طلب السلفة غير موجود ضمن السجلات المتاحة",
          doThis: "حدّث قائمة السلف واختر الطلب من فرعه الصحيح",
        }),
      });
    }
    if (Number(request.employeeId) !== Number(preview.employeeId)) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "تغيّر ارتباط طلب السلفة بالموظف",
          why: "تعدّل سجل طلب السلفة أثناء محاولة الإلغاء",
          doThis: "حدّث القائمة وأعد المحاولة",
        }),
      });
    }
    if (
      request.receiptId != null &&
      Number(request.receiptId) !== Number(preview.receiptId ?? 0)
    ) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "تغيّرت حالة سند الصرف المرتبط بالطلب",
          why: "تم إنشاء أو تعديل سند صرف للطلب أثناء محاولة الإلغاء",
          doThis: "حدّث القائمة وأعد المحاولة",
        }),
      });
    }
    assertRequestBranch(actor, Number(request.branchId));
    if (request.status === "CANCELLED") {
      return { id: input.id, status: "CANCELLED" as const, replayed: true };
    }
    if (request.status !== "PENDING" && request.status !== "APPROVED") {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "لا يمكن إلغاء طلب السلفة",
          why: "لا يُلغى إلا طلب سلفة معلّق أو معتمد لم يُصرف بعد",
          doThis: "إن صُرفت السلفة فاستخدم عكس سند الصرف أو تسوية السلفة المرتبطة بها",
        }),
      });
    }
    assertNotSelfBeneficiary(
      { userId: actor.userId, isOwner: actorAuthority.isOwner === true },
      beneficiary?.userId,
      {
        what: "غير مصرّح بإلغاء طلب سلفتك بنفسك",
        why: "مبدأ فصل المهام ومنع التضارب الذاتي يحظر على المستفيد إلغاء طلب سلفته المعلّق أو المعتمد عبر المسار الإداري لغير المالك النشط",
        doThis: "اطلب من مدير الفرع أو مسؤول مخوّل آخر أو مالك النظام إلغاء الطلب قبل الصرف",
      },
    );

    let linkedReceipt: {
      id: number;
      status: string;
      approvalStatus: string;
      voucherNumber: string | null;
      description: string | null;
    } | null = null;
    if (request.receiptId != null) {
      const [r] = await tx
        .select({
          id: receipts.id,
          status: receipts.status,
          approvalStatus: receipts.approvalStatus,
          voucherNumber: receipts.voucherNumber,
          description: receipts.description,
        })
        .from(receipts)
        .where(eq(receipts.id, Number(request.receiptId)))
        .for("update")
        .limit(1);
      linkedReceipt = r ?? null;
    }
    if (linkedReceipt) {
      if (
        linkedReceipt.status === "COMPLETED" ||
        linkedReceipt.approvalStatus === "APPROVED"
      ) {
        throw new TRPCError({
          code: "CONFLICT",
          message: appErrorMessage({
            what: "لا يمكن إلغاء طلب السلفة",
            why: `الطلب مرتبط بسند صرف منفّذ أو معتمد (${linkedReceipt.voucherNumber ?? `#${linkedReceipt.id}`})`,
            doThis: "عكس سند الصرف من شاشة السندات قبل إلغاء الطلب",
          }),
        });
      }
      if (
        linkedReceipt.status === "PENDING" &&
        linkedReceipt.approvalStatus === "PENDING_APPROVAL"
      ) {
        await tx
          .update(receipts)
          .set({
            status: "FAILED",
            approvalStatus: "REJECTED",
            description: `${linkedReceipt.description ?? `صرف سلفة موظف #${request.id}`} — [أُلغي طلب السلفة]`,
          })
          .where(eq(receipts.id, Number(linkedReceipt.id)));
      }
    }
    const [updated] = await tx
      .update(employeeLoanRequests)
      .set({
        status: "CANCELLED",
        rejectionReason:
          input.reason?.trim() || "أُلغي الطلب قبل الصرف دون أثر مالي",
      })
      .where(
        and(
          eq(employeeLoanRequests.id, input.id),
          eq(employeeLoanRequests.status, request.status),
        ),
      );
    if (updated.affectedRows !== 1) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "لم يكتمل إلغاء طلب السلفة",
          why: "تغيّرت حالة طلب السلفة أثناء الإلغاء",
          doThis: "حدّث القائمة وراجع حالة الطلب قبل إعادة الإلغاء",
        }),
      });
    }
    return { id: input.id, status: "CANCELLED" as const, replayed: false };
  });
}

/** معاينة مصدر النقد (درج الوردية أو الخزينة) قبل التأكيد؛ الصرف نفسه يعيد كل الحراس والأقفال داخل معاملته. */
export async function getEmployeeLoanDisbursementReadiness(
  actor: MaybeScopedActor,
  id: number,
  options?: { cashBucket?: LoanCashBucket },
) {
  const cashBucket: LoanCashBucket = options?.cashBucket ?? "DRAWER";
  return withTx(async (tx) => {
    await assertOperationAuthorityTx(
      tx,
      actor,
      "hrEnterprise.loans.disburse",
      currentHrWriteAllowed,
    );
    const [request] = await tx
      .select()
      .from(employeeLoanRequests)
      .where(eq(employeeLoanRequests.id, id))
      .limit(1);
    if (!request) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "تعذّر فحص جاهزية صرف السلفة",
          why: "طلب السلفة غير موجود ضمن نطاقك",
          doThis: "حدّث قائمة السلف واختر طلباً متاحاً في فرعك",
        }),
      });
    }
    assertRequestBranch(actor, Number(request.branchId));

    const amount = money(request.amount);
    const blockers: string[] = [];
    if (request.status !== "APPROVED") {
      blockers.push(`حالة الطلب ${request.status} وليست APPROVED`);
    }
    if (
      request.payrollPeriod == null ||
      request.payrollPeriod !== baghdadToday().slice(0, 7)
    ) {
      blockers.push("الطلب لا يخص شهر بغداد الجاري");
    }

    if (cashBucket === "TREASURY") {
      const actorAuthority = await loadCurrentOperationalAuthorityTx(tx, actor.userId);
      if (!actorAuthority.isOwner) {
        blockers.push("صرف السلفة من الخزينة محصور بحساب مالك نشط");
        return {
          requestId: id,
          cashBucket,
          amount: toDbMoney(amount),
          shiftId: null,
          availableBefore: null,
          availableAfter: null,
          ready: false,
          blockers,
        };
      }
      try {
        await lockCashSourceForUpdate(tx, {
          branchId: Number(request.branchId),
          cashBucket: "TREASURY",
          shiftId: null,
        });
        const available = await computeTreasuryCashBalance(
          tx,
          Number(request.branchId),
        );
        if (amount.gt(available)) {
          blockers.push(
            `رصيد الخزينة ${toDbMoney(available)} د.ع أقل من مبلغ السلفة ${toDbMoney(amount)} د.ع`,
          );
        }
        return {
          requestId: id,
          cashBucket,
          amount: toDbMoney(amount),
          shiftId: null,
          availableBefore: toDbMoney(available),
          availableAfter: toDbMoney(available.minus(amount)),
          ready: blockers.length === 0,
          blockers,
        };
      } catch (error) {
        if (error instanceof TRPCError) {
          blockers.push(error.message);
          return {
            requestId: id,
            cashBucket,
            amount: toDbMoney(amount),
            shiftId: null,
            availableBefore: null,
            availableAfter: null,
            ready: false,
            blockers,
          };
        }
        throw error;
      }
    }

    const shiftId = await openShiftIdTx(
      tx,
      actor.userId,
      Number(request.branchId),
    );
    if (shiftId == null) {
      blockers.push("لا توجد وردية مفتوحة مرتبطة بدرج المنفّذ في هذا الفرع");
      return {
        requestId: id,
        cashBucket,
        amount: toDbMoney(amount),
        shiftId: null,
        availableBefore: null,
        availableAfter: null,
        ready: false,
        blockers,
      };
    }

    try {
      const source = await lockCashSourceForUpdate(tx, {
        branchId: Number(request.branchId),
        cashBucket: "DRAWER",
        shiftId,
      });
      const available = await computeDrawerCashBalance(
        tx,
        shiftId,
        source.openingBalance ?? "0",
      );
      if (amount.gt(available)) {
        blockers.push(
          `رصيد الدرج ${toDbMoney(available)} د.ع أقل من مبلغ السلفة ${toDbMoney(amount)} د.ع`,
        );
      }
      return {
        requestId: id,
        cashBucket,
        amount: toDbMoney(amount),
        shiftId,
        availableBefore: toDbMoney(available),
        availableAfter: toDbMoney(available.minus(amount)),
        ready: blockers.length === 0,
        blockers,
      };
    } catch (error) {
      if (error instanceof TRPCError) {
        blockers.push(error.message);
        return {
          requestId: id,
          cashBucket,
          amount: toDbMoney(amount),
          shiftId,
          availableBefore: null,
          availableAfter: null,
          ready: false,
          blockers,
        };
      }
      throw error;
    }
  });
}

const ADVANCE_IDEMPOTENCY_BASE_MAX = 88;

export function matchesAdvanceLoanClientRequestId(
  sourceClientRequestId: string,
  requestClientRequestId: string | null | undefined,
): boolean {
  if (!requestClientRequestId) return false;
  const trimmed = requestClientRequestId.trim();
  if (!trimmed) return false;
  if (sourceClientRequestId === trimmed) return true;
  const safeBase =
    trimmed.length > ADVANCE_IDEMPOTENCY_BASE_MAX
      ? trimmed.slice(0, ADVANCE_IDEMPOTENCY_BASE_MAX)
      : trimmed;
  return sourceClientRequestId.startsWith(`${safeBase}:retry:`);
}

/**
 * تخصيص مفتاح `sourceClientRequestId` غير متصادم في `idempotencyKeys` لعملية `voucher.create`:
 * إذا كان المفتاح الأساسي محجوزاً لسند مرفوض/فاشل/معكوس سابق، يشتق مفتاحاً فريداً جديداً
 * (`:retry:<priorReceiptId>`) لتمكين إعادة الصرف أو الصرف المباشر دون ER_DUP_ENTRY.
 */
export async function allocateAdvanceVoucherClientRequestIdTx(
  tx: Tx,
  baseKey: string,
): Promise<string> {
  const trimmed = baseKey.trim();
  if (!trimmed) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "مفتاح منع التكرار مفقود",
        why: "تعذّر توليد مرجع سند السلفة بدون clientRequestId صالح",
        doThis: "أعد إنشاء الطلب أو استخدم مسار معالجة السلف المنتهية",
      }),
    });
  }
  const safeBase =
    trimmed.length > ADVANCE_IDEMPOTENCY_BASE_MAX
      ? trimmed.slice(0, ADVANCE_IDEMPOTENCY_BASE_MAX)
      : trimmed;
  let candidate = trimmed.length > 112 ? safeBase : trimmed;

  for (let attempt = 0; attempt < 25; attempt++) {
    const [existingKey] = await tx
      .select({ refId: idempotencyKeys.refId })
      .from(idempotencyKeys)
      .where(
        and(
          eq(idempotencyKeys.operation, "voucher.create"),
          eq(idempotencyKeys.clientRequestId, `ADVANCE:${candidate}`),
        ),
      )
      .for("update")
      .limit(1);

    if (!existingKey) {
      return candidate;
    }

    const [existingReceipt] = await tx
      .select({
        id: receipts.id,
        status: receipts.status,
        approvalStatus: receipts.approvalStatus,
        voucherNumber: receipts.voucherNumber,
      })
      .from(receipts)
      .where(eq(receipts.id, Number(existingKey.refId)))
      .for("share")
      .limit(1);

    if (
      existingReceipt &&
      existingReceipt.status !== "FAILED" &&
      existingReceipt.status !== "REVERSED" &&
      existingReceipt.approvalStatus !== "REJECTED"
    ) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "يوجد سند صرف نشط مرتبط بهذا الطلب",
          why: `السند ${existingReceipt.voucherNumber ?? `#${existingReceipt.id}`} ما زال بحالة (${existingReceipt.status}/${existingReceipt.approvalStatus})`,
          doThis: "راجع السند في شاشة السندات قبل إعادة محاولة الصرف",
        }),
      });
    }

    const priorRefId = Number(existingKey.refId);
    candidate =
      attempt === 0
        ? `${safeBase}:retry:${priorRefId}`
        : `${safeBase}:retry:${priorRefId}:${attempt}`;
  }

  throw new TRPCError({
    code: "CONFLICT",
    message: appErrorMessage({
      what: "تعذّر تخصيص مفتاح صرف فريد للسلفة",
      why: "تجاوز الطلب عدد المحاولات المسموح به لإعادة إنشاء السند",
      doThis: "أنشئ طلب سلفة جديداً أو راجع السجل المالي للطلب",
    }),
  });
}

export interface CompletedAdvanceDisbursementReceiptInput {
  branchId: number;
  cashBucket: LoanCashBucket;
  shiftId: number | null;
  loanRequestId: number;
  employeeId: number;
  employeeName: string;
  loanAmount: Decimal;
  reason: string | null;
  sourceClientRequestId: string;
  attachmentUrl: string | null;
  createdBy: number;
  approvedBy: number;
  approvedAt: Date;
  executedBy: number;
  dedupeKey?: string;
  notes?: string;
}

/**
 * المُنشئ المشترك لسند الصرف النقدي المكتمل + القيد المحاسبي المزدوج لسلف الموظفين
 * (يدعم DRAWER و TREASURY، ويُستدعى من الصرف القياسي، والصرف الفوري للمالك، وصرف السلف المنتهية).
 */
export async function insertCompletedAdvanceDisbursementReceiptAndLedgerTx(
  tx: Tx,
  params: CompletedAdvanceDisbursementReceiptInput,
): Promise<{ receiptId: number }> {
  const voucherNumber = await nextVoucherNumber(tx, "PAYMENT", params.branchId);
  const voucherDateYmd = todayUtcDate();
  const voucherDate = new Date(`${voucherDateYmd}T00:00:00.000Z`);
  const advanceSource = {
    employeeId: params.employeeId,
    branchId: params.branchId,
    expectedAmount: toDbMoney(params.loanAmount),
    monthlyDeduction: toDbMoney(params.loanAmount),
    note: params.reason?.trim() || null,
    sourceClientRequestId: params.sourceClientRequestId,
  };
  const systemRequest: EmployeeAdvanceSystemRequest = {
    kind: "EMPLOYEE_ADVANCE",
    ...advanceSource,
    sourceHash: employeeAdvanceSourceHash(advanceSource),
  };
  const referenceNumber = employeeAdvanceReference(systemRequest);
  if (!referenceNumber) {
    throw new TRPCError({
      code: "INTERNAL_SERVER_ERROR",
      message: "تعذّر بناء مرجع محاسبي موثوق لسلفة الموظف",
    });
  }

  const [receiptRes] = await tx.insert(receipts).values({
    branchId: params.branchId,
    shiftId: params.cashBucket === "DRAWER" ? params.shiftId : null,
    cashBucket: params.cashBucket,
    direction: "OUT",
    amount: toDbMoney(params.loanAmount),
    paymentMethod: "CASH",
    referenceNumber,
    voucherNumber,
    voucherDate,
    status: "COMPLETED",
    approvalStatus: "APPROVED",
    approvedBy: params.approvedBy,
    approvedAt: params.approvedAt,
    executedBy: params.executedBy,
    executedAt: new Date(),
    createdBy: params.createdBy,
    partyType: "OTHER",
    counterpartyName: params.employeeName,
    description: `صرف سلفة موظف #${params.loanRequestId} — ${params.employeeName}`,
    attachmentUrl: params.attachmentUrl,
    internalNote: encodeSystemPaymentRequest(systemRequest),
  });
  const receiptId = extractInsertId(receiptRes);
  await recordIdempotencyKey(
    tx,
    "voucher.create",
    `ADVANCE:${params.sourceClientRequestId}`,
    receiptId,
  );
  const signatureHash = computeSignature({
    id: receiptId,
    amount: toDbMoney(params.loanAmount),
    partyType: "OTHER",
    partyId: null,
    paymentMethod: "CASH",
    voucherDate: voucherDateYmd,
    voucherNumber,
    createdBy: params.createdBy,
    approvedBy: params.approvedBy,
    branchId: params.branchId,
  });
  await tx
    .update(receipts)
    .set({ signatureHash })
    .where(eq(receipts.id, receiptId));

  const assetRole = params.cashBucket === "DRAWER" ? "CASH" : "TREASURY_CASH";
  const sourceComponents: PostingSourceComponents = {
    roleDebits: { EMPLOYEE_ADVANCES: params.loanAmount },
    roleCredits: { [assetRole]: params.loanAmount },
  };
  const postingIntent = createPostingIntent(
    "PAYMENT_OUT_EMPLOYEE_ADVANCE",
    "PAYMENT_OUT",
    signedPostingLines("EMPLOYEE_ADVANCES", assetRole, params.loanAmount),
    sourceComponents,
  );

  await postEntry(tx, {
    entryType: "PAYMENT_OUT",
    branchId: params.branchId,
    receiptId,
    amount: params.loanAmount,
    paymentMethod: "CASH",
    postingIntent,
    postingSourceComponents: sourceComponents,
    createdBy: params.executedBy,
    notes:
      params.notes ??
      `EMPLOYEE_LOAN_DISBURSEMENT: صرف سلفة موظف #${params.loanRequestId}`,
    dedupeKey:
      params.dedupeKey ?? `EMPLOYEE_LOAN_DISBURSEMENT:${params.loanRequestId}`,
  });

  return { receiptId };
}

async function replayDisbursedLoanRequestTx(
  tx: Tx,
  request: typeof employeeLoanRequests.$inferSelect,
  expectedCashBucket?: LoanCashBucket,
) {
  const id = Number(request.id);
  if (request.advanceId == null || request.receiptId == null) {
    throw new TRPCError({
      code: "CONFLICT",
      message: appErrorMessage({
        what: "تعذّر إثبات صرف السلفة السابق",
        why: "حالة الطلب مصروفة لكن روابط الإيصال أو السلفة ناقصة",
        doThis: "أوقف إعادة الصرف وراجع مسؤول النظام لمطابقة الأثر المالي",
      }),
    });
  }
  const [advance] = await tx
    .select({
      id: employeeAdvances.id,
      employeeId: employeeAdvances.employeeId,
      branchId: employeeAdvances.branchId,
      receiptId: employeeAdvances.receiptId,
      amount: employeeAdvances.amount,
      remaining: employeeAdvances.remaining,
      monthlyDeduction: employeeAdvances.monthlyDeduction,
      sourceType: employeeAdvances.sourceType,
      payrollPeriod: employeeAdvances.payrollPeriod,
      status: employeeAdvances.status,
    })
    .from(employeeAdvances)
    .where(eq(employeeAdvances.id, Number(request.advanceId)))
    .for("share")
    .limit(1);
  const [receipt] = await tx
    .select({
      id: receipts.id,
      branchId: receipts.branchId,
      shiftId: receipts.shiftId,
      cashBucket: receipts.cashBucket,
      direction: receipts.direction,
      paymentMethod: receipts.paymentMethod,
      status: receipts.status,
      approvalStatus: receipts.approvalStatus,
      createdBy: receipts.createdBy,
      approvedBy: receipts.approvedBy,
      executedBy: receipts.executedBy,
      referenceNumber: receipts.referenceNumber,
      internalNote: receipts.internalNote,
      amount: receipts.amount,
    })
    .from(receipts)
    .where(eq(receipts.id, Number(request.receiptId)))
    .for("share")
    .limit(1);
  const [entry] = await tx
    .select({
      id: accountingEntries.id,
      branchId: accountingEntries.branchId,
      receiptId: accountingEntries.receiptId,
      entryType: accountingEntries.entryType,
      postingProfile: accountingEntries.postingProfile,
      amount: accountingEntries.amount,
    })
    .from(accountingEntries)
    .where(
      eq(accountingEntries.dedupeKey, `EMPLOYEE_LOAN_DISBURSEMENT:${id}`),
    )
    .for("share")
    .limit(1);
  const systemRequest = parseSystemPaymentRequest(receipt?.internalNote);
  const expectedProvenanceKey =
    systemRequest?.kind === "EMPLOYEE_ADVANCE"
      ? `ADVANCE:${systemRequest.sourceClientRequestId}`
      : null;
  const provenance = expectedProvenanceKey
    ? await tx
        .select({ id: idempotencyKeys.id })
        .from(idempotencyKeys)
        .where(
          and(
            eq(idempotencyKeys.operation, "voucher.create"),
            eq(idempotencyKeys.clientRequestId, expectedProvenanceKey),
            eq(idempotencyKeys.refId, Number(request.receiptId)),
          ),
        )
        .for("share")
        .limit(2)
    : [];
  const remaining = advance ? money(advance.remaining) : null;
  const validAdvanceLifecycle =
    advance != null &&
    remaining != null &&
    ((advance.status === "ACTIVE" &&
      remaining.gt(0) &&
      remaining.lte(request.amount)) ||
      (advance.status === "SETTLED" && remaining.eq(0)));
  const bucketConsistent =
    receipt != null &&
    ((receipt.cashBucket === "DRAWER" && receipt.shiftId != null) ||
      (receipt.cashBucket === "TREASURY" && receipt.shiftId == null)) &&
    (expectedCashBucket == null || receipt.cashBucket === expectedCashBucket);
  if (
    !advance ||
    !receipt ||
    !entry ||
    !bucketConsistent ||
    systemRequest?.kind !== "EMPLOYEE_ADVANCE" ||
    !isCanonicalSystemPaymentRequest(
      systemRequest,
      receipt.referenceNumber,
    ) ||
    !matchesAdvanceLoanClientRequestId(
      systemRequest.sourceClientRequestId,
      request.clientRequestId,
    ) ||
    systemRequest.employeeId !== Number(request.employeeId) ||
    systemRequest.branchId !== Number(request.branchId) ||
    !money(systemRequest.expectedAmount).eq(request.amount) ||
    !money(systemRequest.monthlyDeduction ?? 0).eq(request.amount) ||
    provenance.length !== 1 ||
    Number(advance.employeeId) !== Number(request.employeeId) ||
    Number(advance.branchId) !== Number(request.branchId) ||
    Number(advance.receiptId) !== Number(request.receiptId) ||
    advance.sourceType !== "SALARY_ADVANCE" ||
    advance.payrollPeriod !== request.payrollPeriod ||
    !validAdvanceLifecycle ||
    !money(advance.amount).eq(request.amount) ||
    !money(advance.monthlyDeduction ?? 0).eq(request.amount) ||
    Number(receipt.branchId) !== Number(request.branchId) ||
    receipt.direction !== "OUT" ||
    receipt.paymentMethod !== "CASH" ||
    receipt.status !== "COMPLETED" ||
    receipt.approvalStatus !== "APPROVED" ||
    Number(receipt.createdBy) !== Number(request.createdById) ||
    (Number(receipt.approvedBy) !==
      Number(request.reviewedById ?? request.disbursedById) &&
      Number(receipt.approvedBy) !== Number(request.disbursedById)) ||
    Number(receipt.executedBy ?? receipt.approvedBy) !==
      Number(request.disbursedById) ||
    !money(receipt.amount).eq(request.amount) ||
    Number(entry.branchId) !== Number(request.branchId) ||
    Number(entry.receiptId) !== Number(request.receiptId) ||
    entry.entryType !== "PAYMENT_OUT" ||
    (entry.postingProfile != null &&
      entry.postingProfile !== "PAYMENT_OUT_EMPLOYEE_ADVANCE") ||
    !money(entry.amount).eq(request.amount)
  ) {
    throw new TRPCError({
      code: "CONFLICT",
      message: appErrorMessage({
        what: "تعذّر إثبات صرف السلفة السابق",
        why: "سلسلة الطلب والإيصال والقيد والسلفة غير متطابقة",
        doThis: "لا تعاود الصرف؛ نفّذ مطابقة مالية للطلب أولاً",
      }),
    });
  }
  return {
    id,
    advanceId: Number(request.advanceId),
    receiptId: Number(request.receiptId),
    status: "DISBURSED" as const,
    replayed: true,
  };
}

/** صرف السلفة المعتمدة وإنشاء سجل السلفة الفعالة رسمياً وربطها بالإيصال والقيد المحاسبي ومصدر النقد (DRAWER أو TREASURY). */
export async function disburseEmployeeLoan(
  actor: MaybeScopedActor,
  id: number,
  options?: { cashBucket?: LoanCashBucket },
) {
  const cashBucket: LoanCashBucket = options?.cashBucket ?? "DRAWER";
  return withTx(async (tx) => {
    const [preview] = await tx
      .select()
      .from(employeeLoanRequests)
      .where(eq(employeeLoanRequests.id, id))
      .limit(1);
    if (!preview) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "تعذّر صرف السلفة",
          why: "طلب السلفة المطلوب غير موجود في النظام",
          doThis: "تحقّق من رقم الطلب وأعد فتح القائمة",
        }),
      });
    }
    assertRequestBranch(actor, Number(preview.branchId));

    if (preview.status === "DISBURSED") {
      await assertOperationAuthorityTx(
        tx,
        actor,
        "hrEnterprise.loans.disburse",
        currentHrWriteAllowed,
      );
      const [locked] = await tx
        .select()
        .from(employeeLoanRequests)
        .where(eq(employeeLoanRequests.id, id))
        .for("update")
        .limit(1);
      if (!locked || locked.status !== "DISBURSED") {
        throw new TRPCError({
          code: "CONFLICT",
          message: appErrorMessage({
            what: "تعذّرت إعادة التحقق من السلفة المصروفة",
            why: "تغيّرت حالة الطلب أثناء العملية",
            doThis: "حدّث الصفحة وأعد المحاولة",
          }),
        });
      }
      return replayDisbursedLoanRequestTx(tx, locked, options?.cashBucket);
    }

    const period = preview.payrollPeriod ?? baghdadToday().slice(0, 7);
    if (
      preview.payrollPeriod == null ||
      preview.payrollPeriod !== baghdadToday().slice(0, 7) ||
      preview.clientRequestId == null
    ) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "لا يمكن صرف طلب السلفة القديم",
          why:
            preview.payrollPeriod == null
              ? "الطلب تاريخي وغير مصنف على شهر راتب موثوق"
              : `انتهى شهر الطلب (${preview.payrollPeriod}) دون صرفه`,
          doThis:
            "ألغِ الطلب القديم وأنشئ طلباً جديداً للشهر الجاري أو استخدم معالجة السلف المنتهية",
        }),
      });
    }

    // ترتيب الأقفال الشامل: monthCloseSequence -> Cash Source -> users/roles -> employees FOR UPDATE -> employeeLoanRequests FOR UPDATE -> receipts FOR UPDATE
    await lockBranchMonthCloseGate(tx, Number(preview.branchId));
    let shiftId: number | null = null;
    let treasuryApproval: ExternalTreasuryDisbursementApproval | null = null;
    if (cashBucket === "TREASURY") {
      treasuryApproval = await authorizeExternalTreasuryDisbursement(tx, {
        actor: {
          userId: actor.userId,
          branchId: Number(preview.branchId),
          role: actor.role,
          isOwner: actor.isOwner,
        },
        makerUserIds: [preview.createdById],
        branchIds: [Number(preview.branchId)],
        operation: "صرف سلفة موظف من الخزينة",
      });
    } else {
      try {
        shiftId = await requireOpenShiftIdTx(
          tx,
          actor.userId,
          Number(preview.branchId),
          "صرف سلفة موظف من درج الوردية",
        );
        await lockCashSourceForUpdate(tx, {
          branchId: Number(preview.branchId),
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
              what: "تعذر صرف السلفة من درج مستخدم اخر",
              why: "الوردية المفتوحة لا تتبع حساب المنفذ الحالي",
              doThis: "افتح ورديتك الخاصة واصرف السلفة من درجك المباشر",
            }),
          });
        }
      } catch (error) {
        if (error instanceof TRPCError && error.code === "PRECONDITION_FAILED") {
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message: appErrorMessage({
              what: "لا يمكن صرف السلفة نقداً",
              why: "لا توجد وردية مفتوحة مرتبطة بدرج المنفّذ في هذا الفرع",
              doThis: "افتح ورديتك أولاً أو اختر الصرف من الخزينة (للمالك) ثم أعد تنفيذ الصرف",
            }),
          });
        }
        throw error;
      }
    }

    await assertOperationAuthorityTx(
      tx,
      actor,
      "hrEnterprise.loans.disburse",
      currentHrWriteAllowed,
    );
    const actorAuthority = await loadCurrentOperationalAuthorityTx(
      tx,
      actor.userId,
    );
    if (cashBucket === "TREASURY" && !actorAuthority.isOwner) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: appErrorMessage({
          what: "غير مصرّح بالصرف من الخزينة",
          why: "الصرف النقدي من الخزينة محصور بحساب مالك نشط",
          doThis: "استخدم درج وردية مفتوحة أو اطلب من مالك النظام التنفيذ من الخزينة",
        }),
      });
    }

    const [emp] = await tx
      .select({
        id: employees.id,
        userId: employees.userId,
        firstName: employees.firstName,
        fatherName: employees.fatherName,
        grandfatherName: employees.grandfatherName,
        lastName: employees.lastName,
        branchId: employees.branchId,
        employmentStatus: employees.employmentStatus,
      })
      .from(employees)
      .where(eq(employees.id, Number(preview.employeeId)))
      .for("update")
      .limit(1);

    const capacity = await getEmployeeAdvanceCapacityTx(tx, {
      employeeId: Number(preview.employeeId),
      scopedBranchId: scopedBranch(actor),
      period,
      excludeRequestId: id,
      lock: true,
    });

    const [lr] = await tx
      .select()
      .from(employeeLoanRequests)
      .where(eq(employeeLoanRequests.id, id))
      .for("update")
      .limit(1);
    if (!lr) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "تعذّر صرف السلفة",
          why: "طلب السلفة المطلوب غير موجود في النظام",
          doThis: "حدّث قائمة الطلبات وتحقق من رقم الطلب",
        }),
      });
    }
    if (Number(lr.employeeId) !== Number(preview.employeeId)) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "تغيّر ارتباط طلب السلفة بالموظف أثناء الصرف",
          why: "تعدّل سجل طلب السلفة بالتزامن مع عملية الصرف",
          doThis: "حدّث القائمة وأعد المحاولة",
        }),
      });
    }
    assertRequestBranch(actor, Number(lr.branchId));
    if (
      lr.status !== "DISBURSED" &&
      lr.receiptId != null &&
      Number(lr.receiptId) !== Number(preview.receiptId ?? 0)
    ) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "تغيّر السند المرتبط بطلب السلفة أثناء الصرف",
          why: "تم إنشاء أو تعديل سند صرف لهذا الطلب بالتزامن",
          doThis: "حدّث القائمة وأعد المحاولة",
        }),
      });
    }

    if (lr.status === "DISBURSED") {
      return replayDisbursedLoanRequestTx(tx, lr, options?.cashBucket);
    }

    if (lr.status !== "APPROVED") {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "لا يمكن صرف السلفة",
          why: `حالة السلفة الحالية هي (${lr.status}) ولم تعتمدها الإدارة بعد`,
          doThis: "يجب اعتماد طلب السلفة أولاً قبل التمكن من صرفها",
        }),
      });
    }

    const loanAmount = money(lr.amount);
    if (loanAmount.lte(0)) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعذّر صرف السلفة",
          why: "مبلغ السلفة المطلوب صرفها غير صالح أو يساوي صفراً",
          doThis: "تحقّق من بيانات السلفة المعتمدة",
        }),
      });
    }
    assertAdvanceWithinCapacity(loanAmount, capacity);

    if (!emp || emp.employmentStatus !== "active") {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "لا يمكن صرف السلفة",
          why: "الموظف لم يعد على رأس العمل بحالة نشطة",
          doThis: "ألغِ الطلب أو صحّح الحالة الوظيفية قبل الصرف",
        }),
      });
    }
    assertNotSelfBeneficiary(
      { userId: actor.userId, isOwner: actorAuthority.isOwner === true },
      emp.userId,
      {
        what: "غير مصرّح بصرف سلفتك لنفسك",
        why: "مبدأ فصل المهام ومنع التضارب الذاتي يحظر على المستفيد صرف سلفته النقدية لنفسه لغير المالك النشط",
        doThis: "اطلب من أمين صندوق آخر أو مدير مخوّل مستقل أو المالك تنفيذ الصرف",
      },
    );
    assertMakerCheckerOrOwner(
      { userId: actor.userId, isOwner: actorAuthority.isOwner === true },
      [lr.createdById, lr.reviewedById],
      {
        what: "غير مصرّح بصرف السلفة بنفس الفاعل",
        why: "مبدأ فصل المهام (Maker-Checker): لا يجوز لمقدم طلب السلفة أو لمعتمدها صرفها بنفسه لغير المالك النشط",
        doThis: "اطلب من أمين صندوق مستقل أو مدير آخر أو مالك النظام تنفيذ الصرف",
      },
    );

    let lockedLinkedReceipt: {
      id: number;
      status: string;
      approvalStatus: string;
      voucherNumber: string | null;
      description: string | null;
    } | null = null;
    if (lr.receiptId != null) {
      const [r] = await tx
        .select({
          id: receipts.id,
          status: receipts.status,
          approvalStatus: receipts.approvalStatus,
          voucherNumber: receipts.voucherNumber,
          description: receipts.description,
        })
        .from(receipts)
        .where(eq(receipts.id, Number(lr.receiptId)))
        .for("update")
        .limit(1);
      lockedLinkedReceipt = r ?? null;
    }

    const empName = fullEmployeeName(emp);

    const branchId = lr.branchId ?? emp?.branchId ?? actor.branchId;
    if (!branchId) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعذّر صرف السلفة",
          why: "لم يتم تحديد الفرع المسؤول عن الصرف المالي",
          doThis: "تأكد من ارتباط الموظف بفرع عمل معتمد",
        }),
      });
    }

    if (Number(branchId) !== Number(preview.branchId)) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "تغيّر فرع طلب السلفة أثناء التنفيذ",
          why: "فرع الطلب المقفل لا يطابق الفرع الذي أُقفلت بوابته",
          doThis: "حدّث الصفحة وأعد المحاولة",
        }),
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

    let pendingReceiptToSupersede: {
      id: number;
      description: string | null;
    } | null = null;
    if (lr.receiptId != null && lockedLinkedReceipt) {
      if (
        lockedLinkedReceipt.status === "COMPLETED" ||
        lockedLinkedReceipt.approvalStatus === "APPROVED"
      ) {
        throw new TRPCError({
          code: "CONFLICT",
          message: appErrorMessage({
            what: "السلفة مرتبطة بسند صرف مكتمل أو معتمد",
            why: `السند ${lockedLinkedReceipt.voucherNumber ?? `#${lockedLinkedReceipt.id}`} منفّذ أو معتمد بالفعل`,
            doThis: "حدّث قائمة السلف أو راجع السند من شاشة السندات",
          }),
        });
      }
      if (
        lockedLinkedReceipt.status === "PENDING" &&
        lockedLinkedReceipt.approvalStatus === "PENDING_APPROVAL"
      ) {
        if (!actorAuthority.isOwner) {
          return {
            id,
            advanceId: null,
            receiptId: Number(lockedLinkedReceipt.id),
            status: "PENDING_APPROVAL" as const,
            pendingApproval: true,
            replayed: true,
          };
        }
        pendingReceiptToSupersede = {
          id: Number(lockedLinkedReceipt.id),
          description: lockedLinkedReceipt.description,
        };
      }
    }

    const withinCap =
      actorAuthority.isOwner ||
      isPaymentVoucherWithinCap(
        toDbMoney(loanAmount),
        actorAuthority.explicitCaps,
      );
    const ownerPlan = planApproval({
      actor: { isOwner: actorAuthority.isOwner },
      trigger: "MONEY_OUT",
    });
    const requiresPendingApproval =
      cashBucket === "DRAWER" &&
      !actorAuthority.isOwner &&
      (!withinCap || (isRolloutOn("ownerOnlyApproval") && !ownerPlan.executeNow));

    // حراسة توفر النقد المادي ومنع الصرف من رصيد سالب أو يوم نقد مغلق
    if (cashBucket === "TREASURY") {
      await assertApprovedTreasuryOutAvailable(
        tx,
        {
          branchId: Number(branchId),
          amount: toDbMoney(loanAmount),
          operation: "صرف سلفة موظف من الخزينة",
        },
        treasuryApproval!,
      );
    } else {
      await assertCashOutAvailable(tx, {
        branchId,
        cashBucket: "DRAWER",
        shiftId,
        amount: toDbMoney(loanAmount),
        operation: "صرف سلفة موظف",
      });
    }

    if (pendingReceiptToSupersede) {
      await tx
        .update(receipts)
        .set({
          status: "FAILED",
          approvalStatus: "REJECTED",
          approvedBy: actor.userId,
          approvedAt: new Date(),
          description: `${pendingReceiptToSupersede.description ?? `صرف سلفة موظف #${lr.id}`} — [استُبدل بصرف المالك المباشر]`,
        })
        .where(eq(receipts.id, pendingReceiptToSupersede.id));
    }

    const sourceClientRequestId = await allocateAdvanceVoucherClientRequestIdTx(
      tx,
      String(lr.clientRequestId),
    );

    if (requiresPendingApproval) {
      const voucherNumber = await nextVoucherNumber(tx, "PAYMENT", branchId);
      const voucherDateYmd = todayUtcDate();
      const voucherDate = new Date(`${voucherDateYmd}T00:00:00.000Z`);
      const advanceSource = {
        employeeId: Number(lr.employeeId),
        branchId: Number(branchId),
        expectedAmount: toDbMoney(loanAmount),
        monthlyDeduction: toDbMoney(loanAmount),
        note: lr.reason?.trim() || null,
        sourceClientRequestId,
      };
      const systemRequest: EmployeeAdvanceSystemRequest = {
        kind: "EMPLOYEE_ADVANCE",
        ...advanceSource,
        sourceHash: employeeAdvanceSourceHash(advanceSource),
      };
      const referenceNumber = employeeAdvanceReference(systemRequest);
      if (!referenceNumber) {
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: "تعذّر بناء مرجع محاسبي موثوق لسلفة الموظف",
        });
      }
      const [pendingRes] = await tx.insert(receipts).values({
        branchId,
        shiftId,
        cashBucket,
        direction: "OUT",
        amount: toDbMoney(loanAmount),
        paymentMethod: "CASH",
        referenceNumber,
        voucherNumber,
        voucherDate,
        status: "PENDING",
        approvalStatus: "PENDING_APPROVAL",
        approvedBy: null,
        approvedAt: null,
        createdBy: lr.createdById,
        partyType: "OTHER",
        counterpartyName: empName,
        description: `صرف سلفة موظف #${lr.id} — ${empName}`,
        attachmentUrl,
        internalNote: encodeSystemPaymentRequest(systemRequest),
      });
      const pendingReceiptId = extractInsertId(pendingRes);
      await recordIdempotencyKey(
        tx,
        "voucher.create",
        `ADVANCE:${sourceClientRequestId}`,
        pendingReceiptId,
      );
      const pendingSig = computeSignature({
        id: pendingReceiptId,
        amount: toDbMoney(loanAmount),
        partyType: "OTHER",
        partyId: null,
        paymentMethod: "CASH",
        voucherDate: voucherDateYmd,
        voucherNumber,
        createdBy: Number(lr.createdById),
        approvedBy: null,
        branchId,
      });
      await tx
        .update(receipts)
        .set({ signatureHash: pendingSig })
        .where(eq(receipts.id, pendingReceiptId));
      await tx
        .update(employeeLoanRequests)
        .set({ receiptId: pendingReceiptId })
        .where(eq(employeeLoanRequests.id, lr.id));
      return {
        id,
        advanceId: null,
        receiptId: pendingReceiptId,
        status: "PENDING_APPROVAL" as const,
        pendingApproval: true,
        replayed: false,
      };
    }

    const effectiveApprovedBy = lr.reviewedById ?? actor.userId;
    const effectiveApprovedAt = lr.reviewedAt ?? new Date();
    const { receiptId } = await insertCompletedAdvanceDisbursementReceiptAndLedgerTx(
      tx,
      {
        branchId: Number(branchId),
        cashBucket,
        shiftId,
        loanRequestId: Number(lr.id),
        employeeId: Number(lr.employeeId),
        employeeName: empName,
        loanAmount,
        reason: lr.reason ?? null,
        sourceClientRequestId,
        attachmentUrl,
        createdBy: Number(lr.createdById),
        approvedBy: Number(effectiveApprovedBy),
        approvedAt: effectiveApprovedAt,
        executedBy: actor.userId,
      },
    );

    // 3. إنشاء سجل السلفة الفعالة في employeeAdvances بربط receiptId
    const [advRes] = await tx.insert(employeeAdvances).values({
      employeeId: lr.employeeId,
      branchId,
      amount: toDbMoney(loanAmount),
      remaining: toDbMoney(loanAmount),
      monthlyDeduction: toDbMoney(loanAmount),
      sourceType: "SALARY_ADVANCE",
      payrollPeriod: period,
      status: "ACTIVE",
      receiptId,
      note: `سلفة مصروفة بناءً على طلب رقم #${lr.id}${lr.reason ? ` — ${lr.reason}` : ""}`,
      createdBy: actor.userId,
    });
    const advanceId = extractInsertId(advRes);

    // 4. تحديث حالة طلب السلفة إلى DISBURSED وربط advanceId
    const [requestUpdate] = await tx
      .update(employeeLoanRequests)
      .set({
        status: "DISBURSED",
        advanceId,
        receiptId,
        payrollPeriod: period,
        installmentsCount: 1,
        monthlyDeduction: toDbMoney(loanAmount),
        disbursedById: actor.userId,
        disbursedAt: new Date(),
      })
      .where(
        and(
          eq(employeeLoanRequests.id, id),
          eq(employeeLoanRequests.status, "APPROVED"),
        ),
      );
    if (requestUpdate.affectedRows !== 1) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "تعذّر تثبيت صرف السلفة",
          why: "تغيّرت حالة الطلب قبل اكتمال العملية فتراجعت العملية كاملةً",
          doThis: "حدّث الصفحة وتحقق من الحالة قبل إعادة المحاولة",
        }),
      });
    }

    await autoSyncEmployeeAdvanceToDraftPayrollTx(
      tx,
      Number(lr.employeeId),
      period,
    );

    return { id, advanceId, receiptId, status: "DISBURSED" as const };
  });
}

export const disburseLoan = disburseEmployeeLoan;

export interface RequestAndDisburseLoanInput extends RequestLoanInput {
  cashBucket?: LoanCashBucket;
}

/**
 * مسار المالك المختصر (خطوة واحدة ذرية): إنشاء طلب سلفة + اعتماده + صرفه نقداً
 * (من الخزينة أو درج الوردية المفتوحة) وإنشاء السلفة الفعالة وربطها بالمسير في معاملة واحدة.
 * محصور بمالك النظام النشط صوناً لمبدأ فصل المهام (Maker-Checker) لغير المالك.
 */
export async function requestAndDisburseEmployeeLoan(
  actor: MaybeScopedActor,
  input: RequestAndDisburseLoanInput,
  authorityPath:
    | "payroll.advanceGrant"
    | "hrEnterprise.loans.requestAndDisburse" = "hrEnterprise.loans.requestAndDisburse",
) {
  const cashBucket: LoanCashBucket = input.cashBucket ?? "TREASURY";
  return withTx(async (tx) => {
    await assertOperationAuthorityTx(
      tx,
      actor,
      authorityPath,
      currentHrWriteAllowed,
    );
    const amount = money(input.amount);
    if (amount.lte(0)) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "مبلغ السلفة غير صحيح",
          why: "يجب أن يكون مبلغ السلفة المطلوب أكبر من صفر",
          doThis: "أدخل مبلغ سلفة صالحاً وموجباً",
        }),
      });
    }
    assertSingleMonthAdvanceTerms(input, amount);

    const clientRequestId = input.clientRequestId.trim();
    if (!clientRequestId) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعذّر تنفيذ صرف السلفة الفوري",
          why: "مفتاح الإرسال مطلوب لمنع تكرار الصرف",
          doThis: "أعد فتح النموذج وأرسل الطلب من جديد",
        }),
      });
    }

    const [existingBeforeLock] = await tx
      .select()
      .from(employeeLoanRequests)
      .where(eq(employeeLoanRequests.clientRequestId, clientRequestId))
      .limit(1);
    if (existingBeforeLock) {
      if (!sameLoanRequestPayload(existingBeforeLock, input, amount)) {
        throw new TRPCError({
          code: "CONFLICT",
          message: appErrorMessage({
            what: "تعذّر إعادة تنفيذ السلفة الفورية",
            why: "مفتاح الإرسال استُعمل سابقاً ببيانات مختلفة",
            doThis: "حدّث الصفحة وأنشئ عملية جديدة بمفتاح جديد",
          }),
        });
      }
      assertRequestBranch(actor, Number(existingBeforeLock.branchId));
      assertLegacyBranchMatchesEmployee(
        input.branchId,
        Number(existingBeforeLock.branchId),
      );
      if (existingBeforeLock.status === "DISBURSED") {
        const replayed = await replayDisbursedLoanRequestTx(
          tx,
          existingBeforeLock,
          cashBucket,
        );
        return {
          ...replayed,
          payrollPeriod: existingBeforeLock.payrollPeriod,
          cashBucket,
        };
      }
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "طلب السلفة موجود بحالة غير مصروفة",
          why: `يوجد طلب سلفة سابق بالمفتاح نفسه في الحالة (${existingBeforeLock.status})`,
          doThis: "أكمل مراجعة وصرف الطلب القائم أو استخدم مفتاح إرسال جديداً",
        }),
      });
    }

    const [empPreview] = await tx
      .select({ branchId: employees.branchId })
      .from(employees)
      .where(eq(employees.id, input.employeeId))
      .limit(1);
    if (!empPreview) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "تعذّر العثور على الموظف",
          why: "الموظف المطلوب غير موجود في السجلات",
          doThis: "تحقق من اختيار الموظف الصحيح",
        }),
      });
    }
    const previewBranchId = Number(empPreview.branchId);
    assertRequestBranch(actor, previewBranchId);
    assertLegacyBranchMatchesEmployee(input.branchId, previewBranchId);

    // ترتيب الأقفال الصارم: monthCloseGate ثم CashSource / Users SHARE قبل employees FOR UPDATE
    await lockBranchMonthCloseGate(tx, previewBranchId);
    let shiftId: number | null = null;
    let treasuryApproval: ExternalTreasuryDisbursementApproval | null = null;
    if (cashBucket === "TREASURY") {
      treasuryApproval = await authorizeExternalTreasuryDisbursement(tx, {
        actor: {
          userId: actor.userId,
          branchId: previewBranchId,
          role: actor.role,
          isOwner: actor.isOwner,
        },
        makerUserIds: [actor.userId],
        branchIds: [previewBranchId],
        operation: "طلب واعتماد وصرف سلفة موظف فورية من الخزينة",
      });
    } else {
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
            what: "غير مصرّح بالطلب والصرف الفوري",
            why: "الطلب والاعتماد والصرف في خطوة واحدة محصور بحساب مالك نشط صوناً لفصل المهام",
            doThis: "استخدم مسار تقديم طلب السلفة ثم اعتماده من مراجع آخر",
          }),
        });
      }
      shiftId = await requireOpenShiftIdTx(
        tx,
        actor.userId,
        previewBranchId,
        "صرف سلفة موظف فورية من درج الوردية",
      );
      await lockCashSourceForUpdate(tx, {
        branchId: previewBranchId,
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
            what: "تعذر صرف السلفة من درج مستخدم اخر",
            why: "الوردية المفتوحة لا تتبع حساب المنفذ الحالي",
            doThis: "افتح ورديتك الخاصة أو اختر الصرف من الخزينة",
          }),
        });
      }
    }

    const period = baghdadToday().slice(0, 7);
    const capacity = await getEmployeeAdvanceCapacityTx(tx, {
      employeeId: input.employeeId,
      scopedBranchId: scopedBranch(actor),
      period,
      lock: true,
    });
    if (capacity.branchId !== previewBranchId) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "تغيّر فرع الموظف أثناء تنفيذ السلفة",
          why: "تم نقل الموظف إلى فرع آخر بالتزامن مع عملية الصرف",
          doThis: "حدّث الصفحة وأعد المحاولة على الفرع الجديد",
        }),
      });
    }

    const [existingAfterLock] = await tx
      .select()
      .from(employeeLoanRequests)
      .where(eq(employeeLoanRequests.clientRequestId, clientRequestId))
      .for("share")
      .limit(1);
    if (existingAfterLock) {
      if (!sameLoanRequestPayload(existingAfterLock, input, amount)) {
        throw new TRPCError({
          code: "CONFLICT",
          message: appErrorMessage({
            what: "تعذّر إعادة تنفيذ السلفة الفورية",
            why: "مفتاح الإرسال استُعمل سابقاً ببيانات مختلفة",
            doThis: "حدّث الصفحة وأنشئ عملية جديدة بمفتاح جديد",
          }),
        });
      }
      if (existingAfterLock.status === "DISBURSED") {
        const replayed = await replayDisbursedLoanRequestTx(
          tx,
          existingAfterLock,
          cashBucket,
        );
        return {
          ...replayed,
          payrollPeriod: existingAfterLock.payrollPeriod,
          cashBucket,
        };
      }
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "طلب السلفة موجود بحالة غير مصروفة",
          why: `يوجد طلب سلفة سابق بالمفتاح نفسه في الحالة (${existingAfterLock.status})`,
          doThis: "أكمل مراجعة وصرف الطلب القائم أو استخدم مفتاح إرسال جديداً",
        }),
      });
    }

    assertAdvanceWithinCapacity(amount, capacity);
    const branchId = capacity.branchId;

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
      .where(eq(employees.id, input.employeeId))
      .for("share")
      .limit(1);
    if (!emp || emp.employmentStatus !== "active") {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "لا يمكن صرف السلفة",
          why: "الموظف ليس على رأس العمل بحالة نشطة",
          doThis: "تحقّق من الحالة الوظيفية للموظف أولاً",
        }),
      });
    }
    const empName = fullEmployeeName(emp);

    const rawAttachment = input.attachmentUrl?.trim() || null;
    if (rawAttachment && rawAttachment.startsWith("data:")) {
      assertValidImageDataUrl(rawAttachment, 3_000_000, false);
    }

    if (cashBucket === "TREASURY") {
      await assertApprovedTreasuryOutAvailable(
        tx,
        {
          branchId,
          amount: toDbMoney(amount),
          operation: "صرف سلفة موظف فورية من الخزينة",
        },
        treasuryApproval!,
      );
    } else {
      await assertCashOutAvailable(tx, {
        branchId,
        cashBucket: "DRAWER",
        shiftId,
        amount: toDbMoney(amount),
        operation: "صرف سلفة موظف فورية من الدرج",
      });
    }

    const now = new Date();
    const [reqRes] = await tx.insert(employeeLoanRequests).values({
      employeeId: input.employeeId,
      branchId,
      amount: toDbMoney(amount),
      installmentsCount: 1,
      monthlyDeduction: toDbMoney(amount),
      payrollPeriod: period,
      clientRequestId,
      reason: input.reason?.trim() || null,
      status: "APPROVED",
      createdById: actor.userId,
      reviewedById: actor.userId,
      reviewedAt: now,
    });
    const lrId = extractInsertId(reqRes);

    if (rawAttachment) {
      await tx.insert(employeeDocuments).values({
        employeeId: input.employeeId,
        documentType: "OTHER",
        title: `مرفق طلب سلفة #${lrId}`,
        documentNumber: `LOAN-REQ-ATT:${lrId}`,
        fileUrl: rawAttachment,
        createdById: actor.userId,
      });
    }

    const { receiptId } = await insertCompletedAdvanceDisbursementReceiptAndLedgerTx(
      tx,
      {
        branchId,
        cashBucket,
        shiftId,
        loanRequestId: lrId,
        employeeId: input.employeeId,
        employeeName: empName,
        loanAmount: amount,
        reason: input.reason?.trim() || null,
        sourceClientRequestId: clientRequestId,
        attachmentUrl: rawAttachment,
        createdBy: actor.userId,
        approvedBy: actor.userId,
        approvedAt: now,
        executedBy: actor.userId,
      },
    );

    const [advRes] = await tx.insert(employeeAdvances).values({
      employeeId: input.employeeId,
      branchId,
      amount: toDbMoney(amount),
      remaining: toDbMoney(amount),
      monthlyDeduction: toDbMoney(amount),
      sourceType: "SALARY_ADVANCE",
      payrollPeriod: period,
      status: "ACTIVE",
      receiptId,
      note: `سلفة مصروفة فوريا (طلب #${lrId})${input.reason?.trim() ? ` — ${input.reason.trim()}` : ""}`,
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
      .where(eq(employeeLoanRequests.id, lrId));

    await autoSyncEmployeeAdvanceToDraftPayrollTx(tx, input.employeeId, period);

    return {
      id: lrId,
      advanceId,
      receiptId,
      status: "DISBURSED" as const,
      payrollPeriod: period,
      cashBucket,
      maxAvailable: capacity.maxAvailable,
      replayed: false,
    };
  });
}

/** استعلام طلبات سلف الموظف مع دعم عزل الفروع. */
export async function listEmployeeLoans(
  employeeId: number,
  scopedBranchId?: number | null,
) {
  const db = requireDb();
  const conds = [eq(employeeLoanRequests.employeeId, employeeId)];
  if (scopedBranchId != null) {
    conds.push(eq(employeeLoanRequests.branchId, scopedBranchId));
  }
  return db
    .select()
    .from(employeeLoanRequests)
    .where(and(...conds))
    .orderBy(desc(employeeLoanRequests.createdAt));
}
