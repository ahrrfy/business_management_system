import { and, desc, eq, gt, inArray, sql } from "drizzle-orm";
import { TRPCError } from "@trpc/server";
import Decimal from "decimal.js";
import { appErrorMessage } from "@shared/errors";
import { fullEmployeeName, type LoanCashBucket } from "@shared/hr";
import {
  inboundPaymentRejectionMessage,
  isInboundPaymentMethodEnabled,
  type InboundEnabledPaymentMethod,
} from "@shared/inboundPaymentPolicy";
import {
  levelSatisfies,
  moduleAccessAllowed,
  type PermissionMap,
  type RoleKey,
} from "@shared/permissions";
import { actorSuffix } from "@shared/notificationActorLabel";
import { isPaymentVoucherWithinCap } from "@shared/atomicPermissions";
import {
  accountingEntries,
  advanceSettlements,
  employeeAdvances,
  employeeDocuments,
  employeeLoanRequests,
  employees,
  idempotencyKeys,
  payrollItems,
  payrollRuns,
  receipts,
  users,
} from "../../drizzle/schema";
import { createAppNotification } from "./appNotificationService";
import { getVoucher } from "./voucher/queries";
import { assertValidImageDataUrl } from "../lib/imageValidation";
import { assertSafeAttachmentUrl } from "@shared/attachmentUrl";
import { logAuditTx } from "./auditService";
import { loadCurrentOperationalAuthorityTx } from "./authorization/currentOperationalAuthority";
import {
  employeeMoneyAssetRole,
  notifyForeignShiftOwnerIfApplicableTx,
  resolveEmployeeMoneyRailTx,
  type EmployeeMoneyPaymentMethod,
} from "./hr/employeeMoneyRail";
import {
  assertMakerCheckerOrOwner,
  assertNotSelfBeneficiary,
  resolveSelfDealingActorTx,
} from "./hr/selfDealingGuard";
import { lockBranchMonthCloseGate } from "./reports/monthCloseGate";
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
import {
  computeDrawerCashBalance,
  computeTreasuryCashBalance,
  lockCashSourceForUpdate,
} from "./cash/cashAvailability";
import { baghdadToday, todayUtcDate } from "./businessDay";
import {
  assertAdvanceWithinCapacity,
  getEmployeeAdvanceCapacityTx,
} from "./employeeAdvanceCapacityService";
import { canCrossBranches } from "../lib/branchAuthority";
import { computeSignature, nextVoucherNumber } from "./voucher/helpers";
import {
  prelockDraftPayrollRunsForEmployeeTx,
  recomputeDraftPayrollItemTx,
} from "./payroll/recomputeDraftItem";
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
  /** عدد الأقساط الشهرية (>= 1): 1 = سلفة راتبية للشهر الجاري، > 1 = قرض مقسّط متعدد الأشهر. */
  installmentsCount?: number | null;
  monthlyDeduction?: string | number | null;
  paymentMethod?: InboundEnabledPaymentMethod | string | null;
  cashBucket?: LoanCashBucket | string | null;
  shiftId?: number | null;
  referenceNumber?: string | null;
  cardLastFour?: string | null;
  reason?: string | null;
  attachmentUrl?: string | null;
  clientRequestId: string;
}

interface ResolvedLoanInstallmentTerms {
  installmentsCount: number;
  isInstallmentLoan: boolean;
  monthlyDeduction: Decimal;
  sourceType: "SALARY_ADVANCE" | "INSTALLMENT_LOAN";
}

function resolveLoanInstallmentTerms(
  input: Pick<RequestLoanInput, "installmentsCount" | "monthlyDeduction">,
  amount: Decimal,
): ResolvedLoanInstallmentTerms {
  const rawCount =
    input.installmentsCount == null ? 1 : Number(input.installmentsCount);
  if (
    !Number.isInteger(rawCount) ||
    rawCount < 1 ||
    rawCount > 120
  ) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "عدد أقساط السلفة أو القرض غير صالح",
        why: "يجب أن يكون عدد الأقساط عدداً صحيحاً بين 1 و120 شهراً",
        doThis: "أدخل 1 للسلفة الراتبية الشهرية أو عدداً أكبر من 1 للقرض المقسّط",
      }),
    });
  }
  const isInstallmentLoan = rawCount > 1;
  const expectedMonthly = isInstallmentLoan
    ? round2(amount.div(rawCount))
    : round2(amount);
  if (expectedMonthly.lte(0)) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "قيمة القسط الشهري غير صالحة",
        why: "ناتج تقسيم مبلغ القرض على عدد الأقساط يجب أن يكون أكبر من صفر",
        doThis: "قلّل عدد الأقساط أو أدخل مبلغاً أكبر",
      }),
    });
  }
  if (input.monthlyDeduction != null && String(input.monthlyDeduction).trim() !== "") {
    let parsedMonthly: Decimal;
    try {
      parsedMonthly = round2(money(input.monthlyDeduction));
    } catch {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "قيمة القسط الشهري غير صالحة",
          why: "القيمة المرسلة للخصم الشهري ليست مبلغاً مالياً صالحاً",
          doThis: "احذف الحقل ليُحتسب القسط تلقائياً أو أدخل قيمة مطابقة للقسمة",
        }),
      });
    }
    if (!parsedMonthly.eq(expectedMonthly)) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "شروط السلفة أو القرض غير صالحة",
          why: isInstallmentLoan
            ? `القسط الشهري يجب أن يساوي ${toDbMoney(expectedMonthly)} د.ع (المبلغ ÷ ${rawCount})`
            : "الخصم الشهري للسلفة الراتبية يجب أن يساوي كامل مبلغ السلفة",
          doThis: "احذف حقل الخصم الشهري ليُحتسب تلقائياً أو طابقه مع القسط المحسوب",
        }),
      });
    }
  }
  return {
    installmentsCount: rawCount,
    isInstallmentLoan,
    monthlyDeduction: expectedMonthly,
    sourceType: isInstallmentLoan ? "INSTALLMENT_LOAN" : "SALARY_ADVANCE",
  };
}

interface NormalizedRequestedLoanRail {
  paymentMethod: EmployeeMoneyPaymentMethod;
  cashBucket: LoanCashBucket | null;
  shiftId: number | null;
  referenceNumber: string | null;
  cardLastFour: string | null;
}

function normalizeRequestedLoanRail(
  input: Pick<
    RequestLoanInput,
    "paymentMethod" | "cashBucket" | "shiftId" | "referenceNumber" | "cardLastFour"
  >,
  defaultCashBucket: LoanCashBucket,
): NormalizedRequestedLoanRail {
  const rawMethod = input.paymentMethod ?? "CASH";
  if (!isInboundPaymentMethodEnabled(rawMethod)) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "طريقة الصرف غير مدعومة",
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
            why: "الصرف بالبطاقة يتطلب آخر 4 أرقام للبطاقة أو رقم مرجع العملية",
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
              ? "الصرف عبر المحفظة الإلكترونية يتطلب رقم مرجع العملية"
              : "الصرف عبر التحويل المصرفي يتطلب رقم الحوالة أو الإشعار",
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
        why: "الحركة النقدية تتطلب تحديد الخزينة أو درج الوردية",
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
  installmentsCount = 1,
): boolean {
  const baseMatches =
    Number(existing.employeeId) === input.employeeId &&
    money(existing.amount).eq(amount) &&
    Number(existing.installmentsCount ?? 1) === installmentsCount &&
    (existing.reason ?? "") === (input.reason?.trim() ?? "");
  if (!baseMatches) return false;

  const hasRailComparison =
    existing.paymentMethod != null ||
    input.paymentMethod != null ||
    input.cashBucket != null ||
    input.referenceNumber != null ||
    input.cardLastFour != null;
  if (!hasRailComparison) return true;

  const existingMethod = existing.paymentMethod ?? "CASH";
  const inputMethod = input.paymentMethod ?? existingMethod;
  if (existingMethod !== inputMethod) return false;

  if (existingMethod === "CASH") {
    if (
      input.cashBucket != null &&
      existing.cashBucket != null &&
      input.cashBucket !== existing.cashBucket
    ) {
      return false;
    }
    return true;
  }

  const existingRef = (existing.referenceNumber ?? "").trim().toUpperCase();
  const inputRef = (input.referenceNumber ?? "").trim().toUpperCase();
  if (existingRef !== inputRef) return false;

  if (existingMethod === "CARD") {
    const existingLast4 = (existing.cardLastFour ?? "").trim();
    const inputLast4 = (input.cardLastFour ?? "").trim();
    if (existingLast4 !== inputLast4) return false;
  }

  return true;
}

function loanRequestReplay(
  actor: MaybeScopedActor,
  existing: typeof employeeLoanRequests.$inferSelect,
  input: RequestLoanInput,
  amount: Decimal,
  installmentsCount = 1,
) {
  if (!sameLoanRequestPayload(existing, input, amount, installmentsCount)) {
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
    installmentsCount: Number(existing.installmentsCount ?? 1),
    monthlyDeduction: String(existing.monthlyDeduction),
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
    const terms = resolveLoanInstallmentTerms(input, amount);
    const requestedRail = normalizeRequestedLoanRail(input, "DRAWER");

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
      return loanRequestReplay(
        actor,
        existingBeforeLock,
        input,
        amount,
        terms.installmentsCount,
      );
    }

    const period = baghdadToday().slice(0, 7);
    let branchId: number;
    let maxAvailable: string | null = null;

    if (!terms.isInstallmentLoan) {
      const capacity = await getEmployeeAdvanceCapacityTx(tx, {
        employeeId: input.employeeId,
        scopedBranchId: scopedBranch(actor),
        period,
        lock: true,
      });
      const [existingAfterLock] = await tx
        .select()
        .from(employeeLoanRequests)
        .where(eq(employeeLoanRequests.clientRequestId, clientRequestId))
        .for("share")
        .limit(1);
      if (existingAfterLock) {
        return loanRequestReplay(
          actor,
          existingAfterLock,
          input,
          amount,
          terms.installmentsCount,
        );
      }
      assertAdvanceWithinCapacity(amount, capacity);
      branchId = capacity.branchId;
      maxAvailable = capacity.maxAvailable;
    } else {
      const [emp] = await tx
        .select({
          id: employees.id,
          branchId: employees.branchId,
          isActive: employees.isActive,
          employmentStatus: employees.employmentStatus,
        })
        .from(employees)
        .where(eq(employees.id, input.employeeId))
        .for("update")
        .limit(1);
      if (!emp || emp.branchId == null) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: appErrorMessage({
            what: "تعذّر العثور على الموظف",
            why: "الموظف المطلوب غير موجود أو غير مسند إلى فرع",
            doThis: "اختر موظفاً صالحاً من الفرع الصحيح",
          }),
        });
      }
      assertRequestBranch(actor, Number(emp.branchId));
      if (emp.isActive === false || emp.employmentStatus !== "active") {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: appErrorMessage({
            what: "لا يمكن تقديم طلب القرض",
            why: "الموظف ليس على رأس العمل بحالة نشطة",
            doThis: "تحقّق من الحالة الوظيفية للموظف أولاً",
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
        return loanRequestReplay(
          actor,
          existingAfterLock,
          input,
          amount,
          terms.installmentsCount,
        );
      }
      const [existingPendingInstallment] = await tx
        .select({
          id: employeeLoanRequests.id,
          status: employeeLoanRequests.status,
          amount: employeeLoanRequests.amount,
        })
        .from(employeeLoanRequests)
        .where(
          and(
            eq(employeeLoanRequests.employeeId, input.employeeId),
            inArray(employeeLoanRequests.status, ["PENDING", "APPROVED"]),
            gt(employeeLoanRequests.installmentsCount, 1),
          ),
        )
        .for("update")
        .limit(1);
      if (existingPendingInstallment) {
        throw new TRPCError({
          code: "CONFLICT",
          message: appErrorMessage({
            what: "يوجد طلب قرض مقسّط معلّق بالفعل لهذا الموظف",
            why: `طلب القرض #${existingPendingInstallment.id} (${existingPendingInstallment.status === "APPROVED" ? "معتمد بانتظار الصرف" : "قيد المراجعة"}) بمبلغ ${existingPendingInstallment.amount} د.ع لم يُحسم بعد`,
            doThis: "اصرف طلب القرض المعلّق الحالي أو ألغِه قبل تقديم طلب قرض مقسّط جديد",
          }),
        });
      }
      branchId = Number(emp.branchId);
    }
    assertLegacyBranchMatchesEmployee(input.branchId, branchId);

    const rawAttachment = input.attachmentUrl?.trim() || null;
    if (rawAttachment) {
      assertSafeAttachmentUrl(rawAttachment, "مرفق السلفة", { allowPdf: true });
      if (/^data:/i.test(rawAttachment) && /^data:image\//i.test(rawAttachment)) {
        assertValidImageDataUrl(rawAttachment, 3_000_000, false);
      }
    }

    const effectivePeriod = terms.isInstallmentLoan ? null : period;
    const [res] = await tx.insert(employeeLoanRequests).values({
      employeeId: input.employeeId,
      branchId,
      amount: toDbMoney(amount),
      installmentsCount: terms.installmentsCount,
      monthlyDeduction: toDbMoney(terms.monthlyDeduction),
      payrollPeriod: effectivePeriod,
      paymentMethod: requestedRail.paymentMethod,
      cashBucket: requestedRail.cashBucket,
      shiftId: requestedRail.shiftId,
      referenceNumber: requestedRail.referenceNumber,
      cardLastFour: requestedRail.cardLastFour,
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
      payrollPeriod: effectivePeriod,
      installmentsCount: terms.installmentsCount,
      monthlyDeduction: toDbMoney(terms.monthlyDeduction),
      maxAvailable,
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

    const isInstallmentLoan =
      lr.payrollPeriod == null && Number(lr.installmentsCount ?? 1) > 1;
    if (
      input.action === "APPROVE" &&
      !isInstallmentLoan &&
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
    const isInstallmentLoan =
      request.payrollPeriod == null &&
      Number(request.installmentsCount ?? 1) > 1;
    const blockers: string[] = [];
    if (request.status !== "APPROVED") {
      blockers.push(`حالة الطلب ${request.status} وليست APPROVED`);
    }
    if (
      !isInstallmentLoan &&
      (request.payrollPeriod == null ||
        request.payrollPeriod !== baghdadToday().slice(0, 7))
    ) {
      blockers.push("الطلب لا يخص شهر بغداد الجاري");
    }
    if (isInstallmentLoan) {
      const actorAuthority = await loadCurrentOperationalAuthorityTx(
        tx,
        actor.userId,
      );
      if (!actorAuthority.isOwner) {
        blockers.push("صرف القرض المقسّط متعدد الأشهر محصور بحساب مالك نشط");
      }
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
  paymentMethod?: EmployeeMoneyPaymentMethod;
  cashBucket: LoanCashBucket | null;
  shiftId: number | null;
  loanRequestId: number;
  employeeId: number;
  employeeName: string;
  loanAmount: Decimal;
  monthlyDeduction?: Decimal;
  externalReferenceNumber?: string | null;
  cardLastFour?: string | null;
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
 * المُنشئ المشترك لسند الصرف المكتمل + القيد المحاسبي المزدوج لسلف وقروض الموظفين
 * (يدعم النقد DRAWER/TREASURY والبطاقة والتحويل والمحفظة مع الحفاظ على مرجع EMP-ADV القياسي).
 */
export async function insertCompletedAdvanceDisbursementReceiptAndLedgerTx(
  tx: Tx,
  params: CompletedAdvanceDisbursementReceiptInput,
): Promise<{ receiptId: number; voucherNumber: string }> {
  const paymentMethod: EmployeeMoneyPaymentMethod =
    params.paymentMethod ?? "CASH";
  const effectiveCashBucket =
    paymentMethod === "CASH" ? (params.cashBucket ?? "DRAWER") : null;
  const effectiveShiftId =
    paymentMethod === "CASH" && effectiveCashBucket === "DRAWER"
      ? params.shiftId
      : null;
  const effectiveMonthly = params.monthlyDeduction ?? params.loanAmount;
  const voucherNumber = await nextVoucherNumber(tx, "PAYMENT", params.branchId);
  const voucherDateYmd = todayUtcDate();
  const voucherDate = new Date(`${voucherDateYmd}T00:00:00.000Z`);
  const advanceSource = {
    employeeId: params.employeeId,
    branchId: params.branchId,
    expectedAmount: toDbMoney(params.loanAmount),
    monthlyDeduction: toDbMoney(effectiveMonthly),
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

  const externalRefSuffix = params.externalReferenceNumber
    ? ` [مرجع: ${params.externalReferenceNumber}]`
    : "";

  const [receiptRes] = await tx.insert(receipts).values({
    branchId: params.branchId,
    shiftId: effectiveShiftId,
    cashBucket: effectiveCashBucket,
    direction: "OUT",
    amount: toDbMoney(params.loanAmount),
    paymentMethod,
    cardLastFour:
      paymentMethod === "CARD" ? (params.cardLastFour ?? null) : null,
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
    description:
      `صرف سلفة موظف #${params.loanRequestId} — ${params.employeeName}${externalRefSuffix}`.slice(
        0,
        255,
      ),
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
    paymentMethod,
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

  const assetRole = employeeMoneyAssetRole(paymentMethod, effectiveCashBucket);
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
    paymentMethod,
    postingIntent,
    postingSourceComponents: sourceComponents,
    createdBy: params.executedBy,
    notes:
      params.notes ??
      `EMPLOYEE_LOAN_DISBURSEMENT: صرف سلفة موظف #${params.loanRequestId}`,
    dedupeKey:
      params.dedupeKey ?? `EMPLOYEE_LOAN_DISBURSEMENT:${params.loanRequestId}`,
  });

  return { receiptId, voucherNumber };
}

async function replayDisbursedLoanRequestTx(
  tx: Tx,
  request: typeof employeeLoanRequests.$inferSelect,
  expected?: {
    paymentMethod?: string | null;
    cashBucket?: LoanCashBucket | null;
  },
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
      installmentsCount: employeeAdvances.installmentsCount,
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
      voucherNumber: receipts.voucherNumber,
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
  const isInstallmentLoan = Number(request.installmentsCount ?? 1) > 1;
  const expectedSourceType = isInstallmentLoan
    ? "INSTALLMENT_LOAN"
    : "SALARY_ADVANCE";
  const expectedMonthly = money(request.monthlyDeduction ?? request.amount);
  const railConsistent =
    receipt != null &&
    (receipt.paymentMethod === "CASH"
      ? (receipt.cashBucket === "DRAWER" && receipt.shiftId != null) ||
        (receipt.cashBucket === "TREASURY" && receipt.shiftId == null)
      : isInboundPaymentMethodEnabled(receipt.paymentMethod) &&
        receipt.cashBucket == null &&
        receipt.shiftId == null) &&
    (expected?.paymentMethod == null ||
      receipt.paymentMethod === expected.paymentMethod) &&
    (expected?.cashBucket === undefined ||
      receipt.cashBucket === expected.cashBucket);
  if (
    !advance ||
    !receipt ||
    !entry ||
    !railConsistent ||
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
    !money(systemRequest.monthlyDeduction ?? 0).eq(expectedMonthly) ||
    provenance.length !== 1 ||
    Number(advance.employeeId) !== Number(request.employeeId) ||
    Number(advance.branchId) !== Number(request.branchId) ||
    Number(advance.receiptId) !== Number(request.receiptId) ||
    advance.sourceType !== expectedSourceType ||
    advance.payrollPeriod !== request.payrollPeriod ||
    !validAdvanceLifecycle ||
    !money(advance.amount).eq(request.amount) ||
    !money(advance.monthlyDeduction ?? 0).eq(expectedMonthly) ||
    Number(receipt.branchId) !== Number(request.branchId) ||
    receipt.direction !== "OUT" ||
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
    voucherNumber: receipt.voucherNumber ?? null,
    status: "DISBURSED" as const,
    replayed: true,
  };
}

export interface DisburseLoanOptions {
  paymentMethod?: InboundEnabledPaymentMethod | string | null;
  cashBucket?: LoanCashBucket | null;
  shiftId?: number | null;
  referenceNumber?: string | null;
  cardLastFour?: string | null;
}

/** صرف السلفة أو القرض المعتمد وإنشاء السجل النشط رسمياً عبر المحلّل الموحد لمصدر الدفع والنقد. */
export async function disburseEmployeeLoan(
  actor: MaybeScopedActor,
  id: number,
  options?: DisburseLoanOptions,
) {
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

    const effectivePaymentMethod =
      options?.paymentMethod ?? preview.paymentMethod ?? "CASH";
    const effectiveCashBucket =
      effectivePaymentMethod === "CASH"
        ? (options?.cashBucket ??
            (preview.cashBucket as LoanCashBucket | null) ??
            "DRAWER")
        : null;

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
      const { voucherNumber: _v, ...replay } = await replayDisbursedLoanRequestTx(tx, locked, {
        paymentMethod: options?.paymentMethod ?? undefined,
        cashBucket:
          options?.cashBucket !== undefined ? options.cashBucket : undefined,
      });
      return replay;
    }

    const previewInstallments = Math.max(
      1,
      Number(preview.installmentsCount ?? 1),
    );
    const previewIsInstallmentLoan =
      preview.payrollPeriod == null && previewInstallments > 1;
    const period = preview.payrollPeriod ?? baghdadToday().slice(0, 7);
    if (
      preview.clientRequestId == null ||
      (!previewIsInstallmentLoan &&
        (preview.payrollPeriod == null ||
          preview.payrollPeriod !== baghdadToday().slice(0, 7)))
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

    // ترتيب الأقفال الشامل: monthCloseSequence -> Cash Source -> users/roles -> employees FOR UPDATE -> draft payroll -> employeeLoanRequests FOR UPDATE -> receipts FOR UPDATE
    await lockBranchMonthCloseGate(tx, Number(preview.branchId));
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
        branchId: Number(preview.branchId),
        amount: preview.amount,
        paymentMethod: effectivePaymentMethod,
        cashBucket: effectiveCashBucket,
        shiftId:
          options?.shiftId !== undefined
            ? options.shiftId
            : effectivePaymentMethod === "CASH" &&
                effectiveCashBucket === "DRAWER"
              ? preview.shiftId
              : null,
        referenceNumber:
          options?.referenceNumber !== undefined
            ? options.referenceNumber
            : effectivePaymentMethod !== "CASH"
              ? preview.referenceNumber
              : null,
        cardLastFour:
          options?.cardLastFour !== undefined
            ? options.cardLastFour
            : effectivePaymentMethod === "CARD"
              ? preview.cardLastFour
              : null,
        makerUserIds: [preview.createdById],
        operation: "صرف سلفة موظف",
        deferLiveCashCheck: true,
      },
    );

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
    const isEffectiveOwner = rail.isVerifiedOwner && actorAuthority.isOwner;
    if (
      !isEffectiveOwner &&
      (rail.paymentMethod !== "CASH" ||
        rail.cashBucket !== "DRAWER" ||
        rail.isForeignShift ||
        previewIsInstallmentLoan)
    ) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: appErrorMessage({
          what: "غير مصرّح بصرف هذه العملية",
          why: previewIsInstallmentLoan
            ? "صرف القروض المقسّطة متعددة الأشهر محصور بحساب مالك نشط"
            : rail.paymentMethod !== "CASH"
              ? "الصرف غير النقدي للسلف محصور بحساب مالك نشط"
              : rail.cashBucket === "TREASURY"
                ? "الصرف النقدي من الخزينة محصور بحساب مالك نشط"
                : "لا يجوز لغير المالك الصرف من درج مستخدم آخر",
          doThis:
            "استخدم درج ورديتك المفتوحة لسلفة الشهر الجاري أو اطلب من مالك النظام التنفيذ",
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
        isActive: employees.isActive,
        employmentStatus: employees.employmentStatus,
      })
      .from(employees)
      .where(eq(employees.id, Number(preview.employeeId)))
      .for("update")
      .limit(1);

    if (previewIsInstallmentLoan) {
      await prelockDraftPayrollRunsForEmployeeTx(
        tx,
        Number(preview.employeeId),
      );
    }

    const capacity = !previewIsInstallmentLoan
      ? await getEmployeeAdvanceCapacityTx(tx, {
          employeeId: Number(preview.employeeId),
          scopedBranchId: scopedBranch(actor),
          period,
          excludeRequestId: id,
          lock: true,
        })
      : null;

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
      const { voucherNumber: _v, ...replay } = await replayDisbursedLoanRequestTx(tx, lr, {
        paymentMethod: options?.paymentMethod ?? undefined,
        cashBucket:
          options?.cashBucket !== undefined ? options.cashBucket : undefined,
      });
      return replay;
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
    const rawInstallments = Math.max(1, Number(lr.installmentsCount ?? 1));
    const isInstallmentLoan = lr.payrollPeriod == null && rawInstallments > 1;
    const installmentsCount = isInstallmentLoan ? rawInstallments : 1;
    const monthlyDeduction = isInstallmentLoan
      ? round2(loanAmount.div(installmentsCount))
      : round2(loanAmount);

    if (!isInstallmentLoan && capacity) {
      assertAdvanceWithinCapacity(loanAmount, capacity);
    }

    if (!emp || emp.isActive === false || emp.employmentStatus !== "active") {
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
      { userId: actor.userId, isOwner: isEffectiveOwner },
      emp.userId,
      {
        what: "غير مصرّح بصرف سلفتك لنفسك",
        why: "مبدأ فصل المهام ومنع التضارب الذاتي يحظر على المستفيد صرف سلفته لنفسه لغير المالك النشط",
        doThis: "اطلب من أمين صندوق آخر أو مدير مخوّل مستقل أو المالك تنفيذ الصرف",
      },
    );
    assertMakerCheckerOrOwner(
      { userId: actor.userId, isOwner: isEffectiveOwner },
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
        if (!isEffectiveOwner) {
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
      isEffectiveOwner ||
      isPaymentVoucherWithinCap(
        toDbMoney(loanAmount),
        actorAuthority.explicitCaps,
      );
    const requiresPendingApproval =
      rail.paymentMethod === "CASH" &&
      rail.cashBucket === "DRAWER" &&
      !isEffectiveOwner &&
      !withinCap;

    // حراسة توفر النقد المادي ومنع الصرف من رصيد سالب أو يوم نقد مغلق
    await rail.assertCashOutReadyTx(loanAmount);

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
      lr.clientRequestId?.trim() || `LR-${lr.id}`,
    );

    if (requiresPendingApproval) {
      const voucherNumber = await nextVoucherNumber(tx, "PAYMENT", branchId);
      const voucherDateYmd = todayUtcDate();
      const voucherDate = new Date(`${voucherDateYmd}T00:00:00.000Z`);
      const advanceSource = {
        employeeId: Number(lr.employeeId),
        branchId: Number(branchId),
        expectedAmount: toDbMoney(loanAmount),
        monthlyDeduction: toDbMoney(monthlyDeduction),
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
        shiftId: rail.shiftId,
        cashBucket: rail.cashBucket,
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
        createdBy: actor.userId,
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
        .set({
          receiptId: pendingReceiptId,
          paymentMethod: rail.paymentMethod,
          cashBucket: rail.cashBucket,
          shiftId: rail.shiftId,
        })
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
        paymentMethod: rail.paymentMethod,
        cashBucket: rail.cashBucket,
        shiftId: rail.shiftId,
        loanRequestId: Number(lr.id),
        employeeId: Number(lr.employeeId),
        employeeName: empName,
        loanAmount,
        monthlyDeduction,
        externalReferenceNumber: rail.referenceNumber,
        cardLastFour: rail.cardLastFour,
        reason: lr.reason ?? null,
        sourceClientRequestId,
        attachmentUrl,
        createdBy: Number(lr.createdById),
        approvedBy: Number(effectiveApprovedBy),
        approvedAt: effectiveApprovedAt,
        executedBy: actor.userId,
      },
    );

    const effectivePayrollPeriod = isInstallmentLoan ? null : period;
    const [advRes] = await tx.insert(employeeAdvances).values({
      employeeId: lr.employeeId,
      branchId,
      amount: toDbMoney(loanAmount),
      remaining: toDbMoney(loanAmount),
      installmentsCount,
      monthlyDeduction: toDbMoney(monthlyDeduction),
      sourceType: isInstallmentLoan ? "INSTALLMENT_LOAN" : "SALARY_ADVANCE",
      payrollPeriod: effectivePayrollPeriod,
      status: "ACTIVE",
      receiptId,
      note: `${isInstallmentLoan ? "قرض مقسّط مصروف" : "سلفة مصروفة"} بناءً على طلب رقم #${lr.id}${lr.reason ? ` — ${lr.reason}` : ""}`,
      createdBy: actor.userId,
    });
    const advanceId = extractInsertId(advRes);

    const [requestUpdate] = await tx
      .update(employeeLoanRequests)
      .set({
        status: "DISBURSED",
        advanceId,
        receiptId,
        payrollPeriod: effectivePayrollPeriod,
        installmentsCount,
        monthlyDeduction: toDbMoney(monthlyDeduction),
        paymentMethod: rail.paymentMethod,
        cashBucket: rail.cashBucket,
        shiftId: rail.shiftId,
        referenceNumber: rail.referenceNumber,
        cardLastFour: rail.cardLastFour,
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

    await notifyForeignShiftOwnerIfApplicableTx(tx, rail, {
      actorUserId: actor.userId,
      summary: `صرف سلفة للموظف «${empName}» (طلب #${lr.id})`,
    });

    await recomputeDraftPayrollItemTx(tx, {
      employeeId: Number(lr.employeeId),
      period: effectivePayrollPeriod ?? undefined,
    });

    return {
      id,
      advanceId,
      receiptId,
      status: "DISBURSED" as const,
    };
  });
}

export const disburseLoan = disburseEmployeeLoan;

export interface RequestAndDisburseLoanInput extends RequestLoanInput {
  cashBucket?: LoanCashBucket | null;
}

/**
 * البوّابة الذرّية الموحّدة لصرف السلف والقروض المقسّطة (Decision 2 & Role Matrix §3.4):
 * - المالك النشط: ينفّذ الصرف الذرّي في خطوة واحدة على أي قناة دفع (الخزينة أو أي درج مفتوح في الفرع أو البطاقة/التحويل/المحفظة) ولأي عدد أقساط (>= 1).
 * - غير المالك (بصلاحية hr=FULL عبر payroll.advanceGrant): ينفّذ الصرف الذرّي في خطوة واحدة لسلفة شهر واحد (installmentsCount = 1) نقداً من درجه الشخصي المفتوح ضمن السقف؛ وما عدا ذلك يُحفظ كطلب PENDING في employeeLoanRequests بلا أي سند معلّق يتيم.
 */
export async function requestAndDisburseEmployeeLoan(
  actor: MaybeScopedActor,
  input: RequestAndDisburseLoanInput,
  authorityPath:
    | "payroll.advanceGrant"
    | "hrEnterprise.loans.requestAndDisburse" = "hrEnterprise.loans.requestAndDisburse",
) {
  return withTx(async (tx) => {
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
    const terms = resolveLoanInstallmentTerms(input, amount);
    const defaultCashBucket: LoanCashBucket =
      authorityPath === "payroll.advanceGrant" && !actor.isOwner
        ? "DRAWER"
        : "TREASURY";
    const requestedRail = normalizeRequestedLoanRail(input, defaultCashBucket);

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
      await assertOperationAuthorityTx(
        tx,
        actor,
        authorityPath,
        currentHrWriteAllowed,
      );
      if (
        !sameLoanRequestPayload(
          existingBeforeLock,
          input,
          amount,
          terms.installmentsCount,
        )
      ) {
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
        const { voucherNumber: _v, ...replayed } = await replayDisbursedLoanRequestTx(
          tx,
          existingBeforeLock,
          {
            paymentMethod: requestedRail.paymentMethod,
            cashBucket: requestedRail.cashBucket,
          },
        );
        return {
          ...replayed,
          payrollPeriod: existingBeforeLock.payrollPeriod,
          paymentMethod: requestedRail.paymentMethod,
          cashBucket: requestedRail.cashBucket,
          installmentsCount: Number(existingBeforeLock.installmentsCount ?? 1),
          monthlyDeduction: String(existingBeforeLock.monthlyDeduction),
        };
      }
      if (
        existingBeforeLock.status === "PENDING" &&
        authorityPath === "payroll.advanceGrant" &&
        !actor.isOwner
      ) {
        return {
          id: Number(existingBeforeLock.id),
          advanceId: null,
          receiptId: null,
          status: "PENDING" as const,
          payrollPeriod: existingBeforeLock.payrollPeriod,
          paymentMethod: existingBeforeLock.paymentMethod as EmployeeMoneyPaymentMethod,
          cashBucket: (existingBeforeLock.cashBucket as LoanCashBucket | null) ?? null,
          installmentsCount: Number(existingBeforeLock.installmentsCount ?? 1),
          monthlyDeduction: String(existingBeforeLock.monthlyDeduction),
          replayed: true,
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
      .select({
        branchId: employees.branchId,
        userId: employees.userId,
      })
      .from(employees)
      .where(eq(employees.id, input.employeeId))
      .limit(1);
    if (!empPreview || empPreview.branchId == null) {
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

    // Step 1 Lock: monthCloseSequence BEFORE CashSource / Users SHARE / employees FOR UPDATE
    await lockBranchMonthCloseGate(tx, previewBranchId);

    const period = baghdadToday().slice(0, 7);
    const rawAttachment = input.attachmentUrl?.trim() || null;
    if (rawAttachment) {
      assertSafeAttachmentUrl(rawAttachment, "مرفق السلفة", { allowPdf: true });
      if (/^data:/i.test(rawAttachment) && /^data:image\//i.test(rawAttachment)) {
        assertValidImageDataUrl(rawAttachment, 3_000_000, false);
      }
    }

    // Determine whether this call can execute 1-step atomic disbursement vs PENDING fallback
    const nonOwnerCanAttemptDirectDrawer =
      authorityPath === "payroll.advanceGrant" &&
      !terms.isInstallmentLoan &&
      requestedRail.paymentMethod === "CASH" &&
      requestedRail.cashBucket === "DRAWER";

    const shouldAttemptDirectDisburse =
      Boolean(actor.isOwner) ||
      authorityPath === "hrEnterprise.loans.requestAndDisburse" ||
      nonOwnerCanAttemptDirectDrawer;

    if (!shouldAttemptDirectDisburse) {
      // Non-owner fallback via payroll.advanceGrant (multi-month loan, non-cash, or treasury):
      // Save PENDING employeeLoanRequests row with requested rail metadata and ZERO orphan vouchers.
      await assertOperationAuthorityTx(
        tx,
        actor,
        authorityPath,
        currentHrWriteAllowed,
      );
      const actorAuthority = await loadCurrentOperationalAuthorityTx(
        tx,
        actor.userId,
      );
      assertNotSelfBeneficiary(
        { userId: actor.userId, isOwner: actorAuthority.isOwner === true },
        empPreview.userId,
        {
          what: "غير مصرّح بطلب سلفة لنفسك عبر هذا المسار",
          why: "مبدأ فصل المهام ومنع التضارب الذاتي يحظر إنشاء طلب سلفة لحسابك الشخصي لغير المالك النشط",
          doThis: "اطلب من مدير الفرع أو مسؤول مخوّل آخر تقديم الطلب",
        },
      );

      let maxAvailable: string | null = null;
      let capacity: Awaited<ReturnType<typeof getEmployeeAdvanceCapacityTx>> | null = null;
      if (!terms.isInstallmentLoan) {
        capacity = await getEmployeeAdvanceCapacityTx(tx, {
          employeeId: input.employeeId,
          scopedBranchId: scopedBranch(actor),
          period,
          lock: true,
        });
        maxAvailable = capacity.maxAvailable;
      } else {
        const [lockedEmp] = await tx
          .select({
            id: employees.id,
            branchId: employees.branchId,
            isActive: employees.isActive,
            employmentStatus: employees.employmentStatus,
          })
          .from(employees)
          .where(eq(employees.id, input.employeeId))
          .for("update")
          .limit(1);
        if (
          !lockedEmp ||
          lockedEmp.isActive === false ||
          lockedEmp.employmentStatus !== "active"
        ) {
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message: appErrorMessage({
              what: "لا يمكن تسجيل طلب القرض",
              why: "الموظف ليس على رأس العمل بحالة نشطة",
              doThis: "تحقّق من الحالة الوظيفية للموظف أولاً",
            }),
          });
        }
      }

      const [existingPendingAfterLock] = await tx
        .select()
        .from(employeeLoanRequests)
        .where(eq(employeeLoanRequests.clientRequestId, clientRequestId))
        .for("share")
        .limit(1);
      if (existingPendingAfterLock) {
        if (
          !sameLoanRequestPayload(
            existingPendingAfterLock,
            input,
            amount,
            terms.installmentsCount,
          )
        ) {
          throw new TRPCError({
            code: "CONFLICT",
            message: appErrorMessage({
              what: "تعذّر إعادة تنفيذ السلفة الفورية",
              why: "مفتاح الإرسال استُعمل سابقاً ببيانات مختلفة",
              doThis: "حدّث الصفحة وأنشئ عملية جديدة بمفتاح جديد",
            }),
          });
        }
        if (existingPendingAfterLock.status === "PENDING") {
          return {
            id: Number(existingPendingAfterLock.id),
            advanceId: null,
            receiptId: null,
            status: "PENDING" as const,
            payrollPeriod: existingPendingAfterLock.payrollPeriod,
            paymentMethod:
              (existingPendingAfterLock.paymentMethod as EmployeeMoneyPaymentMethod | null) ??
              requestedRail.paymentMethod,
            cashBucket:
              (existingPendingAfterLock.cashBucket as LoanCashBucket | null) ??
              null,
            shiftId: existingPendingAfterLock.shiftId ?? null,
            installmentsCount: Number(
              existingPendingAfterLock.installmentsCount ?? 1,
            ),
            monthlyDeduction: String(existingPendingAfterLock.monthlyDeduction),
            maxAvailable,
            replayed: true,
          };
        }
        if (existingPendingAfterLock.status === "DISBURSED") {
          const { voucherNumber: _v, ...replayed } = await replayDisbursedLoanRequestTx(
            tx,
            existingPendingAfterLock,
            {
              paymentMethod: requestedRail.paymentMethod,
              cashBucket: requestedRail.cashBucket,
            },
          );
          return {
            ...replayed,
            payrollPeriod: existingPendingAfterLock.payrollPeriod,
            paymentMethod: requestedRail.paymentMethod,
            cashBucket: requestedRail.cashBucket,
            installmentsCount: Number(
              existingPendingAfterLock.installmentsCount ?? 1,
            ),
            monthlyDeduction: String(existingPendingAfterLock.monthlyDeduction),
          };
        }
        throw new TRPCError({
          code: "CONFLICT",
          message: appErrorMessage({
            what: "طلب السلفة موجود بحالة غير مصروفة",
            why: `يوجد طلب سلفة سابق بالمفتاح نفسه في الحالة (${existingPendingAfterLock.status})`,
            doThis: "أكمل مراجعة وصرف الطلب القائم أو استخدم مفتاح إرسال جديداً",
          }),
        });
      }

      if (!terms.isInstallmentLoan && capacity) {
        assertAdvanceWithinCapacity(amount, capacity);
      }

      const effectivePeriod = terms.isInstallmentLoan ? null : period;
      const [pendingReqRes] = await tx.insert(employeeLoanRequests).values({
        employeeId: input.employeeId,
        branchId: previewBranchId,
        amount: toDbMoney(amount),
        installmentsCount: terms.installmentsCount,
        monthlyDeduction: toDbMoney(terms.monthlyDeduction),
        payrollPeriod: effectivePeriod,
        paymentMethod: requestedRail.paymentMethod,
        cashBucket: requestedRail.cashBucket,
        shiftId: requestedRail.shiftId,
        referenceNumber: requestedRail.referenceNumber,
        cardLastFour: requestedRail.cardLastFour,
        clientRequestId,
        reason: input.reason?.trim() || null,
        status: "PENDING",
        createdById: actor.userId,
      });
      const pendingId = extractInsertId(pendingReqRes);
      if (rawAttachment) {
        await tx.insert(employeeDocuments).values({
          employeeId: input.employeeId,
          documentType: "OTHER",
          title: `مرفق طلب سلفة #${pendingId}`,
          documentNumber: `LOAN-REQ-ATT:${pendingId}`,
          fileUrl: rawAttachment,
          createdById: actor.userId,
        });
      }
      return {
        id: pendingId,
        advanceId: null,
        receiptId: null,
        status: "PENDING" as const,
        payrollPeriod: effectivePeriod,
        paymentMethod: requestedRail.paymentMethod,
        cashBucket: requestedRail.cashBucket,
        shiftId: requestedRail.shiftId,
        installmentsCount: terms.installmentsCount,
        monthlyDeduction: toDbMoney(terms.monthlyDeduction),
        maxAvailable,
        replayed: false,
      };
    }

    // Step 2 & 3 Locks: CashSource + users FOR SHARE via resolveEmployeeMoneyRailTx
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
        branchId: previewBranchId,
        amount,
        paymentMethod: requestedRail.paymentMethod,
        cashBucket: requestedRail.cashBucket,
        shiftId: requestedRail.shiftId,
        referenceNumber: requestedRail.referenceNumber,
        cardLastFour: requestedRail.cardLastFour,
        allowAnyOpenBranchShiftForOwner: true,
        makerUserIds: [actor.userId],
        operation: "صرف سلفة موظف فوري",
        deferLiveCashCheck: true,
      },
    );

    await assertOperationAuthorityTx(
      tx,
      actor,
      authorityPath,
      currentHrWriteAllowed,
    );
    const actorAuthority = await loadCurrentOperationalAuthorityTx(
      tx,
      actor.userId,
    );
    const isEffectiveOwner = rail.isVerifiedOwner && actorAuthority.isOwner;

    if (
      !isEffectiveOwner &&
      authorityPath === "hrEnterprise.loans.requestAndDisburse"
    ) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: appErrorMessage({
          what: "غير مصرّح بالطلب والصرف الفوري",
          why: "مسار الطلب والاعتماد والصرف المباشر للمالك محصور بحساب مالك نشط",
          doThis: "استخدم بوابة صرف السلفة الموحدة أو قدم طلب سلفة للاعتماد",
        }),
      });
    }

    assertNotSelfBeneficiary(
      { userId: actor.userId, isOwner: isEffectiveOwner },
      empPreview.userId,
      {
        what: "غير مصرّح بصرف سلفتك لنفسك",
        why: "مبدأ فصل المهام ومنع التضارب الذاتي يحظر على المستفيد صرف سلفته لنفسه لغير المالك النشط",
        doThis: "اطلب من مسؤول مخوّل آخر أو مالك النظام تنفيذ العملية",
      },
    );

    const withinCap =
      isEffectiveOwner ||
      isPaymentVoucherWithinCap(
        toDbMoney(amount),
        actorAuthority.explicitCaps,
      );

    // Step 4 Lock: employees FOR UPDATE
    const [emp] = await tx
      .select({
        id: employees.id,
        userId: employees.userId,
        branchId: employees.branchId,
        firstName: employees.firstName,
        fatherName: employees.fatherName,
        grandfatherName: employees.grandfatherName,
        lastName: employees.lastName,
        isActive: employees.isActive,
        employmentStatus: employees.employmentStatus,
      })
      .from(employees)
      .where(eq(employees.id, input.employeeId))
      .for("update")
      .limit(1);
    if (!emp || emp.isActive === false || emp.employmentStatus !== "active") {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "لا يمكن صرف السلفة",
          why: "الموظف ليس على رأس العمل بحالة نشطة",
          doThis: "تحقّق من الحالة الوظيفية للموظف أولاً",
        }),
      });
    }
    if (Number(emp.branchId) !== previewBranchId) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "تغيّر فرع الموظف أثناء تنفيذ السلفة",
          why: "تم نقل الموظف إلى فرع آخر بالتزامن مع عملية الصرف",
          doThis: "حدّث الصفحة وأعد المحاولة على الفرع الجديد",
        }),
      });
    }

    // Step 6 Lock: draft payrollRuns/payrollItems FOR UPDATE BEFORE HR subledgers
    const effectivePeriod = terms.isInstallmentLoan ? null : period;
    if (terms.isInstallmentLoan) {
      await prelockDraftPayrollRunsForEmployeeTx(tx, input.employeeId);
    }

    const capacity = !terms.isInstallmentLoan
      ? await getEmployeeAdvanceCapacityTx(tx, {
          employeeId: input.employeeId,
          scopedBranchId: scopedBranch(actor),
          period,
          lock: true,
        })
      : null;

    const [existingAfterLock] = await tx
      .select()
      .from(employeeLoanRequests)
      .where(eq(employeeLoanRequests.clientRequestId, clientRequestId))
      .for("share")
      .limit(1);
    if (existingAfterLock) {
      if (
        !sameLoanRequestPayload(
          existingAfterLock,
          input,
          amount,
          terms.installmentsCount,
        )
      ) {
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
        const { voucherNumber: _v, ...replayed } = await replayDisbursedLoanRequestTx(
          tx,
          existingAfterLock,
          {
            paymentMethod: rail.paymentMethod,
            cashBucket: rail.cashBucket,
          },
        );
        return {
          ...replayed,
          payrollPeriod: existingAfterLock.payrollPeriod,
          paymentMethod: rail.paymentMethod,
          cashBucket: rail.cashBucket,
          installmentsCount: Number(existingAfterLock.installmentsCount ?? 1),
          monthlyDeduction: String(existingAfterLock.monthlyDeduction),
        };
      }
      if (
        existingAfterLock.status === "PENDING" &&
        authorityPath === "payroll.advanceGrant" &&
        !isEffectiveOwner
      ) {
        return {
          id: Number(existingAfterLock.id),
          advanceId: null,
          receiptId: null,
          status: "PENDING" as const,
          payrollPeriod: existingAfterLock.payrollPeriod,
          paymentMethod:
            (existingAfterLock.paymentMethod as EmployeeMoneyPaymentMethod | null) ??
            rail.paymentMethod,
          cashBucket:
            (existingAfterLock.cashBucket as LoanCashBucket | null) ?? null,
          shiftId: existingAfterLock.shiftId ?? null,
          installmentsCount: Number(existingAfterLock.installmentsCount ?? 1),
          monthlyDeduction: String(existingAfterLock.monthlyDeduction),
          replayed: true,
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

    if (!terms.isInstallmentLoan && capacity) {
      assertAdvanceWithinCapacity(amount, capacity);
    }

    // If a non-owner exceeds an explicit operational payment cap, store PENDING request cleanly (zero orphan vouchers)
    if (!isEffectiveOwner && !withinCap) {
      const [cappedReqRes] = await tx.insert(employeeLoanRequests).values({
        employeeId: input.employeeId,
        branchId: previewBranchId,
        amount: toDbMoney(amount),
        installmentsCount: terms.installmentsCount,
        monthlyDeduction: toDbMoney(terms.monthlyDeduction),
        payrollPeriod: effectivePeriod,
        paymentMethod: rail.paymentMethod,
        cashBucket: rail.cashBucket,
        shiftId: rail.shiftId,
        referenceNumber: rail.referenceNumber,
        cardLastFour: rail.cardLastFour,
        clientRequestId,
        reason: input.reason?.trim() || null,
        status: "PENDING",
        createdById: actor.userId,
      });
      const cappedId = extractInsertId(cappedReqRes);
      if (rawAttachment) {
        await tx.insert(employeeDocuments).values({
          employeeId: input.employeeId,
          documentType: "OTHER",
          title: `مرفق طلب سلفة #${cappedId}`,
          documentNumber: `LOAN-REQ-ATT:${cappedId}`,
          fileUrl: rawAttachment,
          createdById: actor.userId,
        });
      }
      return {
        id: cappedId,
        advanceId: null,
        receiptId: null,
        status: "PENDING" as const,
        payrollPeriod: effectivePeriod,
        paymentMethod: rail.paymentMethod,
        cashBucket: rail.cashBucket,
        shiftId: rail.shiftId,
        installmentsCount: terms.installmentsCount,
        monthlyDeduction: toDbMoney(terms.monthlyDeduction),
        maxAvailable: capacity?.maxAvailable ?? null,
        replayed: false,
      };
    }

    const branchId = previewBranchId;
    const empName = fullEmployeeName(emp);

    // Step 8 Live Cash Check: receipts FOR UPDATE right before writing receipt + ledger
    await rail.assertCashOutReadyTx(amount);

    const now = new Date();
    const [reqRes] = await tx.insert(employeeLoanRequests).values({
      employeeId: input.employeeId,
      branchId,
      amount: toDbMoney(amount),
      installmentsCount: terms.installmentsCount,
      monthlyDeduction: toDbMoney(terms.monthlyDeduction),
      payrollPeriod: effectivePeriod,
      paymentMethod: rail.paymentMethod,
      cashBucket: rail.cashBucket,
      shiftId: rail.shiftId,
      referenceNumber: rail.referenceNumber,
      cardLastFour: rail.cardLastFour,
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
        paymentMethod: rail.paymentMethod,
        cashBucket: rail.cashBucket,
        shiftId: rail.shiftId,
        loanRequestId: lrId,
        employeeId: input.employeeId,
        employeeName: empName,
        loanAmount: amount,
        monthlyDeduction: terms.monthlyDeduction,
        externalReferenceNumber: rail.referenceNumber,
        cardLastFour: rail.cardLastFour,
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
      installmentsCount: terms.installmentsCount,
      monthlyDeduction: toDbMoney(terms.monthlyDeduction),
      sourceType: terms.sourceType,
      payrollPeriod: effectivePeriod,
      status: "ACTIVE",
      receiptId,
      note: `${terms.isInstallmentLoan ? "قرض مقسّط مصروف فورياً" : "سلفة مصروفة فورياً"} (طلب #${lrId})${input.reason?.trim() ? ` — ${input.reason.trim()}` : ""}`,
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

    await notifyForeignShiftOwnerIfApplicableTx(tx, rail, {
      actorUserId: actor.userId,
      summary: `${terms.isInstallmentLoan ? "صرف قرض مقسّط" : "صرف سلفة فورية"} للموظف «${empName}» (طلب #${lrId})`,
    });

    await recomputeDraftPayrollItemTx(tx, {
      employeeId: input.employeeId,
      period: effectivePeriod ?? undefined,
    });

    return {
      id: lrId,
      advanceId,
      receiptId,
      status: "DISBURSED" as const,
      payrollPeriod: effectivePeriod,
      paymentMethod: rail.paymentMethod,
      cashBucket: rail.cashBucket,
      shiftId: rail.shiftId,
      installmentsCount: terms.installmentsCount,
      monthlyDeduction: toDbMoney(terms.monthlyDeduction),
      maxAvailable: capacity?.maxAvailable ?? null,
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

export interface DeferLoanInstallmentInput {
  advanceId: number;
  period: string;
  reason: string;
}

/**
 * تأجيل قسط شهر واحد لقرض مقسّط (`INSTALLMENT_LOAN`) — قرار ٢.
 * يحظر تأجيل السلف الراتبية الشهرية (`SALARY_ADVANCE`)، ويمنع التضارب الذاتي،
 * ويعيد احتساب بند المسودة المفتوحة للشهر المستهدف فوراً.
 */
export async function deferLoanInstallment(
  actor: MaybeScopedActor,
  input: DeferLoanInstallmentInput,
) {
  const normalizedPeriod = input.period.trim();
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(normalizedPeriod)) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "شهر التأجيل غير صالح",
        why: "يجب أن يكون الشهر بصيغة YYYY-MM",
        doThis: "اختر شهراً صالحاً للتأجيل وأعد المحاولة",
      }),
    });
  }
  const normalizedReason = input.reason.trim();
  if (normalizedReason.length < 5 || normalizedReason.length > 255) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "سبب تأجيل القسط غير صالح",
        why: `يجب أن يتراوح طول السبب بين 5 و255 حرفاً (الحالي ${normalizedReason.length})`,
        doThis: "اكتب سبباً واضحاً وموثقاً لتأجيل القسط ثم أعد المحاولة",
      }),
    });
  }

  return withTx(async (tx) => {
    const [previewAdv] = await tx
      .select({
        id: employeeAdvances.id,
        employeeId: employeeAdvances.employeeId,
        branchId: employeeAdvances.branchId,
      })
      .from(employeeAdvances)
      .where(eq(employeeAdvances.id, input.advanceId))
      .limit(1);
    if (!previewAdv) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "القرض غير موجود",
          why: `لم يتم العثور على سجل سلفة أو قرض بالرقم #${input.advanceId}`,
          doThis: "حدّث قائمة السلف والقروض واختر سجلاً نشطاً",
        }),
      });
    }
    const [previewEmp] = await tx
      .select({
        id: employees.id,
        branchId: employees.branchId,
      })
      .from(employees)
      .where(eq(employees.id, Number(previewAdv.employeeId)))
      .limit(1);
    if (!previewEmp) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "سجل الموظف غير موجود",
          why: "لم يتم العثور على الموظف المرتبط بالقرض",
          doThis: "تحقق من ملف الموظف قبل إعادة المحاولة",
        }),
      });
    }
    const targetBranchId = Number(previewEmp.branchId ?? previewAdv.branchId);
    assertRequestBranch(actor, targetBranchId);

    // Global Total Lock Order:
    // 1. monthCloseSequence -> 2. users (authority + self-dealing) -> 3. employees FOR UPDATE
    // -> 4. draft payrollRuns/Items FOR UPDATE -> 5. employeeAdvances FOR UPDATE
    await lockBranchMonthCloseGate(tx, targetBranchId);
    await assertOperationAuthorityTx(
      tx,
      actor,
      "payroll.deferInstallment",
      currentHrWriteAllowed,
    );
    const verifiedActor = await resolveSelfDealingActorTx(tx, actor);

    const [emp] = await tx
      .select({
        id: employees.id,
        userId: employees.userId,
        branchId: employees.branchId,
        firstName: employees.firstName,
        fatherName: employees.fatherName,
        grandfatherName: employees.grandfatherName,
        lastName: employees.lastName,
      })
      .from(employees)
      .where(eq(employees.id, Number(previewAdv.employeeId)))
      .for("update")
      .limit(1);
    if (!emp) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "سجل الموظف غير موجود",
          why: "لم يتم العثور على الموظف أثناء تثبيت القفل",
          doThis: "حدّث الصفحة وأعد المحاولة",
        }),
      });
    }
    const lockedBranchId = Number(emp.branchId ?? previewAdv.branchId);
    assertRequestBranch(actor, lockedBranchId);
    assertNotSelfBeneficiary(verifiedActor, emp.userId, {
      what: "لا يجوز تأجيل قسط القرض الشخصي ذاتياً",
      why: "قواعد الرقابة المالية تمنع الموظف أو المدير من تأجيل أقساط قروضه لنفسه",
      doThis: "اطلب من مدير مفوض آخر أو مالك النظام تنفيذ التأجيل",
    });

    await prelockDraftPayrollRunsForEmployeeTx(
      tx,
      Number(emp.id),
      normalizedPeriod,
    );

    const [advance] = await tx
      .select()
      .from(employeeAdvances)
      .where(eq(employeeAdvances.id, input.advanceId))
      .for("update")
      .limit(1);
    if (!advance) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "القرض غير موجود",
          why: `لم يتم العثور على سجل القرض #${input.advanceId}`,
          doThis: "حدّث الشاشة وأعد المحاولة",
        }),
      });
    }
    if (advance.sourceType !== "INSTALLMENT_LOAN") {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "لا يجوز تأجيل السلفة الشهرية",
          why: "التأجيل الشهري متاح حصراً للقروض المقسّطة متعددة الأشهر ولا يشمل سلف الراتب الشهرية",
          doThis: "السلفة الراتبية تُستقطع في شهرها المحدد ولا تقبل التأجيل",
        }),
      });
    }
    if (advance.status !== "ACTIVE" || !money(advance.remaining).gt(0)) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "لا يمكن تأجيل قسط قرض غير نشط",
          why: `حالة القرض الحالية هي (${advance.status}) بالرصيد المتبقي ${advance.remaining}`,
          doThis: "اختر قرضاً مقسّطاً نشطاً ذا رصيد متبقٍّ أكبر من صفر",
        }),
      });
    }

    const [finalizedRun] = await tx
      .select({
        runId: payrollRuns.id,
        status: payrollRuns.status,
      })
      .from(payrollItems)
      .innerJoin(
        payrollRuns,
        and(
          eq(payrollItems.runId, payrollRuns.id),
          eq(payrollItems.revisionNo, payrollRuns.revisionNo),
        ),
      )
      .where(
        and(
          eq(payrollRuns.period, normalizedPeriod),
          inArray(payrollRuns.status, ["approved", "paid"]),
          eq(payrollItems.employeeId, Number(emp.id)),
          sql`NOT EXISTS (
            SELECT 1 FROM \`payrollAccountingEvents\` rev
            WHERE rev.\`runId\` = ${payrollRuns.id}
              AND rev.\`revisionNo\` = ${payrollRuns.revisionNo}
              AND rev.\`payrollAccountingEventKind\` = 'ACCRUAL_REVERSAL'
              AND rev.\`sourceKey\` = CONCAT('PAYROLL:ACCRUAL-REV:', ${payrollRuns.id}, ':', ${payrollRuns.revisionNo}, ':', ${payrollItems.id})
          )`,
        ),
      )
      .limit(1);
    if (finalizedRun) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "لا يمكن تأجيل قسط شهر معتمد",
          why: `مسيّر رواتب شهر ${normalizedPeriod} معتمد أو مصروف بالفعل (#${finalizedRun.runId})`,
          doThis: "أعد فتح المسيّر إلى مسودة أولاً إن لزم أو اختر الشهر القادم للتأجيل",
        }),
      });
    }

    const [settledInPeriod] = await tx
      .select({ id: advanceSettlements.id })
      .from(advanceSettlements)
      .innerJoin(payrollRuns, eq(advanceSettlements.runId, payrollRuns.id))
      .where(
        and(
          eq(advanceSettlements.advanceId, Number(advance.id)),
          eq(advanceSettlements.direction, "APPLY"),
          eq(payrollRuns.period, normalizedPeriod),
          sql`NOT EXISTS (
            SELECT 1 FROM \`advanceSettlements\` rev
            WHERE rev.\`advanceSettlementDirection\` = 'REVERSE'
              AND rev.\`reversalOfId\` = ${advanceSettlements.id}
          )`,
        ),
      )
      .limit(1);
    if (settledInPeriod) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "تم استقطاع قسط هذا الشهر مسبقاً",
          why: `يوجد استقطاع فعّال للقرض في مسيّر شهر ${normalizedPeriod}`,
          doThis: "اختر شهراً لم يُعتمد مسيّره بعد",
        }),
      });
    }

    if (advance.deferredForPeriod === normalizedPeriod) {
      return {
        id: Number(advance.id),
        employeeId: Number(emp.id),
        deferredForPeriod: normalizedPeriod,
        monthlyDeduction: String(advance.monthlyDeduction),
        remaining: String(advance.remaining),
        replayed: true,
      };
    }

    await tx
      .update(employeeAdvances)
      .set({ deferredForPeriod: normalizedPeriod })
      .where(eq(employeeAdvances.id, Number(advance.id)));

    await logAuditTx(
      tx,
      { userId: actor.userId, branchId: lockedBranchId },
      {
        action: "payroll.deferInstallment",
        entityType: "employeeAdvance",
        entityId: Number(advance.id),
        oldValue: { deferredForPeriod: advance.deferredForPeriod ?? null },
        newValue: {
          employeeId: Number(emp.id),
          employeeName: fullEmployeeName(emp),
          period: normalizedPeriod,
          deferredForPeriod: normalizedPeriod,
          reason: normalizedReason,
        },
      },
    );

    await recomputeDraftPayrollItemTx(tx, {
      employeeId: Number(emp.id),
      period: normalizedPeriod,
    });

    return {
      id: Number(advance.id),
      employeeId: Number(emp.id),
      deferredForPeriod: normalizedPeriod,
      monthlyDeduction: String(advance.monthlyDeduction),
      remaining: String(advance.remaining),
      replayed: false,
    };
  });
}

/* ============================================================================
 * بوابة الخدمة الذاتية البسيطة للموظف (/account) + الاعتماد والصرف بضغطة ذرّية واحدة
 * (Owner Decision 6 & Decision 7)
 * ========================================================================== */

function isSelfServiceCapacityReadBlock(error: unknown): error is TRPCError {
  if (!(error instanceof TRPCError)) return false;
  return (
    error.code === "PRECONDITION_FAILED" || error.code === "FORBIDDEN"
  );
}

export async function getMyAdvanceDashboard(userId: number) {
  return withTx(async (tx) => {
    const [emp] = await tx
      .select({
        id: employees.id,
        firstName: employees.firstName,
        fatherName: employees.fatherName,
        grandfatherName: employees.grandfatherName,
        lastName: employees.lastName,
        branchId: employees.branchId,
        preferredPayoutMethod: employees.preferredPayoutMethod,
        isActive: employees.isActive,
        employmentStatus: employees.employmentStatus,
      })
      .from(employees)
      .where(eq(employees.userId, userId))
      .orderBy(desc(employees.isActive), desc(employees.id))
      .for("share")
      .limit(1);

    if (
      !emp ||
      emp.isActive === false ||
      emp.employmentStatus !== "active" ||
      emp.branchId == null
    ) {
      return {
        linkedEmployee: null,
        capacity: null,
        activeAdvances: [],
        recentRequests: [],
      };
    }

    const employeeId = Number(emp.id);
    const branchId = Number(emp.branchId);
    const asOf = baghdadToday();
    const defaultPeriod = asOf.slice(0, 7);

    const rawCapacity = await getEmployeeAdvanceCapacityTx(tx, {
      employeeId,
      scopedBranchId: branchId,
      lock: false,
    }).catch((error: unknown) => {
      if (!isSelfServiceCapacityReadBlock(error)) throw error;
      return {
        employeeId,
        branchId,
        period: defaultPeriod,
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
        warnings: [] as string[],
        excludedAttendanceDates: [] as string[],
      };
    });

    const earnedToDate = round2(
      money(rawCapacity.earnedCompensation).plus(
        money(rawCapacity.approvedAdditions),
      ),
    ).toFixed(2);

    const activeAdvanceRows = await tx
      .select({
        id: employeeAdvances.id,
        sourceType: employeeAdvances.sourceType,
        amount: employeeAdvances.amount,
        remaining: employeeAdvances.remaining,
        monthlyDeduction: employeeAdvances.monthlyDeduction,
        installmentsCount: employeeAdvances.installmentsCount,
        payrollPeriod: employeeAdvances.payrollPeriod,
        deferredForPeriod: employeeAdvances.deferredForPeriod,
        note: employeeAdvances.note,
        grantedAt: employeeAdvances.grantedAt,
      })
      .from(employeeAdvances)
      .where(
        and(
          eq(employeeAdvances.employeeId, employeeId),
          eq(employeeAdvances.status, "ACTIVE"),
          gt(employeeAdvances.remaining, "0.00"),
        ),
      )
      .orderBy(desc(employeeAdvances.id));

    const recentRequestRows = await tx
      .select({
        id: employeeLoanRequests.id,
        amount: employeeLoanRequests.amount,
        installmentsCount: employeeLoanRequests.installmentsCount,
        monthlyDeduction: employeeLoanRequests.monthlyDeduction,
        reason: employeeLoanRequests.reason,
        status: employeeLoanRequests.status,
        payrollPeriod: employeeLoanRequests.payrollPeriod,
        createdAt: employeeLoanRequests.createdAt,
        rejectionReason: employeeLoanRequests.rejectionReason,
        disbursedAt: employeeLoanRequests.disbursedAt,
        receiptId: employeeLoanRequests.receiptId,
        voucherNumber: receipts.voucherNumber,
      })
      .from(employeeLoanRequests)
      .leftJoin(receipts, eq(employeeLoanRequests.receiptId, receipts.id))
      .where(eq(employeeLoanRequests.employeeId, employeeId))
      .orderBy(desc(employeeLoanRequests.id))
      .limit(20);

    return {
      linkedEmployee: {
        id: employeeId,
        name: fullEmployeeName(emp),
        branchId,
        preferredPayoutMethod: emp.preferredPayoutMethod ?? "CASH",
      },
      capacity: {
        period: rawCapacity.period,
        asOf: rawCapacity.asOf,
        earnedToDate,
        earnedCompensation: rawCapacity.earnedCompensation,
        approvedAdditions: rawCapacity.approvedAdditions,
        mandatoryDeductions: rawCapacity.mandatoryDeductions,
        activeMonthlyAdvanceAmount: rawCapacity.existingSalaryAdvances,
        otherEmployeeDeductions: rawCapacity.otherEmployeeDeductions,
        reservedPendingAmount: rawCapacity.reservedRequests,
        availableCapacity: rawCapacity.maxAvailable,
        blocked: rawCapacity.blocked,
        blockers: rawCapacity.blockers,
        warnings: rawCapacity.warnings,
      },
      activeAdvances: activeAdvanceRows.map((row) => ({
        id: Number(row.id),
        sourceType: row.sourceType,
        amount: String(row.amount),
        remaining: String(row.remaining),
        monthlyDeduction:
          row.monthlyDeduction == null ? null : String(row.monthlyDeduction),
        installmentsCount: Number(row.installmentsCount ?? 1),
        payrollPeriod: row.payrollPeriod,
        deferredForPeriod: row.deferredForPeriod ?? null,
        note: row.note ?? null,
        createdAt: row.grantedAt,
      })),
      recentRequests: recentRequestRows.map((row) => ({
        id: Number(row.id),
        amount: String(row.amount),
        installmentsCount: Number(row.installmentsCount ?? 1),
        monthlyDeduction: String(row.monthlyDeduction),
        reason: row.reason ?? null,
        status: row.status,
        payrollPeriod: row.payrollPeriod,
        createdAt: row.createdAt,
        rejectionReason: row.rejectionReason ?? null,
        disbursedAt: row.disbursedAt ?? null,
        receiptId: row.receiptId == null ? null : Number(row.receiptId),
        voucherNumber: row.voucherNumber ?? null,
      })),
    };
  });
}

export interface RequestMyAdvanceInput {
  amount: string | number;
  reason: string;
  clientRequestId: string;
}

function assertMyAdvanceReplayMatches(
  existing: typeof employeeLoanRequests.$inferSelect,
  employeeId: number,
  amount: Decimal,
  normalizedReason: string,
) {
  const matches =
    Number(existing.employeeId) === employeeId &&
    money(existing.amount).eq(amount) &&
    Number(existing.installmentsCount ?? 1) === 1 &&
    (existing.reason ?? "") === normalizedReason;
  if (!matches) {
    throw new TRPCError({
      code: "CONFLICT",
      message: appErrorMessage({
        what: "تعذّرت إعادة إرسال طلب السلفة",
        why: "مفتاح الإرسال استُعمل سابقاً ببيانات مختلفة",
        doThis: "حدّث الصفحة وأنشئ طلب سلفة جديداً",
      }),
    });
  }
  return {
    id: Number(existing.id),
    status: existing.status,
    payrollPeriod: existing.payrollPeriod,
    installmentsCount: Number(existing.installmentsCount ?? 1),
    monthlyDeduction: String(existing.monthlyDeduction),
    amount: String(existing.amount),
    maxAvailable: null as string | null,
    branchId: Number(existing.branchId),
    employeeName: "",
    replayed: true as const,
  };
}

async function notifyAdvanceApprovers(params: {
  requestId: number;
  branchId: number;
  requesterUserId: number;
  employeeName: string;
  amountDb: string;
}) {
  const db = requireDb();
  const candidates = await db
    .select({
      id: users.id,
      role: users.role,
      branchId: users.branchId,
      isActive: users.isActive,
      isOwner: users.isOwner,
      accessExpiresAt: users.accessExpiresAt,
      permissionsOverride: users.permissionsOverride,
      operationPolicy: users.operationPolicy,
    })
    .from(users)
    .where(eq(users.isActive, true));

  const nowMs = Date.now();
  const recipientIds: number[] = [];
  for (const u of candidates) {
    const uid = Number(u.id);
    if (uid === params.requesterUserId) continue;
    if (u.accessExpiresAt != null && u.accessExpiresAt.getTime() <= nowMs) {
      continue;
    }
    if (u.isOwner === true || u.role === "admin") {
      recipientIds.push(uid);
      continue;
    }
    if (Number(u.branchId ?? 0) !== params.branchId) continue;
    const opGrants = (
      u.operationPolicy as { grants?: Record<string, boolean> } | null
    )?.grants;
    const hasExplicitOpGrant =
      opGrants?.["operation.payroll.approveAndDisburseAdvanceRequest"] ===
        true || opGrants?.["operation.hrEnterprise.loans.review"] === true;
    const hasHrWrite = moduleAccessAllowed(
      u.role as RoleKey,
      (u.permissionsOverride ?? null) as PermissionMap | null,
      "hr",
      "FULL",
      ["manager"],
    );
    if (u.role === "manager" || hasHrWrite || hasExplicitOpGrant) {
      recipientIds.push(uid);
    }
  }

  await Promise.allSettled(
    recipientIds.map((recipientId) =>
      createAppNotification({
        userId: recipientId,
        kind: "APPROVAL_REQUIRED",
        family: "APPROVAL",
        title: "طلب سلفة موظف جديد",
        body: `قدّم ${params.employeeName} طلب سلفة بمبلغ ${params.amountDb} د.ع بانتظار الاعتماد والصرف`,
        route: "/hr?tab=advances",
        eventKey: `advance:request:${params.requestId}:${recipientId}`,
        entityType: "employeeLoanRequest",
        entityId: params.requestId,
        requiresAction: true,
        lockScreenSafe: false,
      }),
    ),
  );
}

export async function requestMyAdvance(
  actor: { userId: number; name?: string | null },
  input: RequestMyAdvanceInput,
) {
  let amount: Decimal;
  try {
    amount = round2(money(input.amount));
  } catch {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "مبلغ السلفة غير صالح",
        why: "القيمة المدخلة ليست مبلغاً مالياً صحيحاً",
        doThis: "أدخل مبلغ سلفة موجباً بالدينار العراقي",
      }),
    });
  }
  if (!amount.isFinite() || amount.lte(0)) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "مبلغ السلفة غير صالح",
        why: "يجب أن يكون مبلغ السلفة المطلوب أكبر من صفر",
        doThis: "أدخل مبلغاً موجباً ضمن الحد المتاح لك هذا الشهر",
      }),
    });
  }

  const normalizedReason = input.reason.trim();
  if (normalizedReason.length < 3 || normalizedReason.length > 255) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "سبب طلب السلفة غير صالح",
        why: "يجب إدخال سبب مختصر وواضح لا يقل عن 3 أحرف ولا يتجاوز 255 حرفاً",
        doThis: "اكتب سبب طلب السلفة ثم أعد الإرسال",
      }),
    });
  }

  const clientRequestId = input.clientRequestId.trim();
  if (!clientRequestId || clientRequestId.length > 80) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "مفتاح منع التكرار غير صالح",
        why: "يتطلب طلب السلفة مفتاح إرسال صالحاً لمنع تكرار الطلب",
        doThis: "أعد فتح نافذة طلب السلفة وأرسل الطلب من جديد",
      }),
    });
  }

  const committed = await withTx(async (tx) => {
    const [empPreview] = await tx
      .select({
        id: employees.id,
        branchId: employees.branchId,
        firstName: employees.firstName,
        fatherName: employees.fatherName,
        grandfatherName: employees.grandfatherName,
        lastName: employees.lastName,
        preferredPayoutMethod: employees.preferredPayoutMethod,
        isActive: employees.isActive,
        employmentStatus: employees.employmentStatus,
      })
      .from(employees)
      .where(eq(employees.userId, actor.userId))
      .orderBy(desc(employees.isActive), desc(employees.id))
      .limit(1);

    if (
      !empPreview ||
      empPreview.branchId == null ||
      empPreview.isActive === false ||
      empPreview.employmentStatus !== "active"
    ) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "طلب السلفة الذاتي غير متاح",
          why: "حسابك الحالي غير مرتبط بملف موظف نشط على رأس العمل",
          doThis: "راجع مسؤول الموارد البشرية لربط حسابك بملفك الوظيفي النشط",
        }),
      });
    }

    const previewEmployeeId = Number(empPreview.id);
    const previewBranchId = Number(empPreview.branchId);

    const [existingBeforeLock] = await tx
      .select()
      .from(employeeLoanRequests)
      .where(eq(employeeLoanRequests.clientRequestId, clientRequestId))
      .limit(1);
    if (existingBeforeLock) {
      return assertMyAdvanceReplayMatches(
        existingBeforeLock,
        previewEmployeeId,
        amount,
        normalizedReason,
      );
    }

    // Global Total Lock Order:
    // 1. monthCloseSequence -> 3. users FOR SHARE -> 4/6/7. employees FOR UPDATE + draft payrollRuns/Items + penalties/advances/loanRequests
    await lockBranchMonthCloseGate(tx, previewBranchId);
    const verifiedActor = await resolveSelfDealingActorTx(tx, {
      userId: actor.userId,
    });
    if (!verifiedActor.isActive) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: appErrorMessage({
          what: "الحساب غير نشط",
          why: "انتهت صلاحية الحساب أو أُوقف أثناء تقديم الطلب",
          doThis: "سجّل الدخول مجدداً أو راجع إدارة النظام",
        }),
      });
    }

    const period = baghdadToday().slice(0, 7);
    const capacity = await getEmployeeAdvanceCapacityTx(tx, {
      employeeId: previewEmployeeId,
      scopedBranchId: previewBranchId,
      period,
      lock: true,
    });

    const [existingAfterLock] = await tx
      .select()
      .from(employeeLoanRequests)
      .where(eq(employeeLoanRequests.clientRequestId, clientRequestId))
      .for("share")
      .limit(1);
    if (existingAfterLock) {
      return assertMyAdvanceReplayMatches(
        existingAfterLock,
        previewEmployeeId,
        amount,
        normalizedReason,
      );
    }

    assertAdvanceWithinCapacity(amount, capacity);

    const preferredMethod: EmployeeMoneyPaymentMethod =
      empPreview.preferredPayoutMethod != null &&
      isInboundPaymentMethodEnabled(empPreview.preferredPayoutMethod)
        ? empPreview.preferredPayoutMethod
        : "CASH";
    const suggestedBucket: LoanCashBucket | null =
      preferredMethod === "CASH" ? "DRAWER" : null;
    const amountDb = toDbMoney(amount);

    const [res] = await tx.insert(employeeLoanRequests).values({
      employeeId: previewEmployeeId,
      branchId: capacity.branchId,
      amount: amountDb,
      installmentsCount: 1,
      monthlyDeduction: amountDb,
      payrollPeriod: period,
      paymentMethod: preferredMethod,
      cashBucket: suggestedBucket,
      shiftId: null,
      referenceNumber: null,
      cardLastFour: null,
      clientRequestId,
      reason: normalizedReason,
      status: "PENDING",
      createdById: actor.userId,
    });
    const requestId = extractInsertId(res);
    const employeeName = fullEmployeeName(empPreview);

    await logAuditTx(
      tx,
      { userId: actor.userId, branchId: capacity.branchId },
      {
        action: "payroll.requestMyAdvance",
        entityType: "employeeLoanRequest",
        entityId: requestId,
        newValue: {
          employeeId: previewEmployeeId,
          employeeName,
          amount: amountDb,
          installmentsCount: 1,
          monthlyDeduction: amountDb,
          payrollPeriod: period,
          reason: normalizedReason,
          financialEffect: "NONE_UNTIL_DISBURSEMENT",
        },
      },
    );

    return {
      id: requestId,
      status: "PENDING" as const,
      payrollPeriod: period,
      installmentsCount: 1,
      monthlyDeduction: amountDb,
      amount: amountDb,
      maxAvailable: capacity.maxAvailable,
      branchId: capacity.branchId,
      employeeName,
      replayed: false as const,
    };
  });

  if (!committed.replayed) {
    await notifyAdvanceApprovers({
      requestId: committed.id,
      branchId: committed.branchId,
      requesterUserId: actor.userId,
      employeeName: committed.employeeName,
      amountDb: committed.amount,
    });
  }

  return {
    id: committed.id,
    status: committed.status,
    payrollPeriod: committed.payrollPeriod,
    installmentsCount: committed.installmentsCount,
    monthlyDeduction: committed.monthlyDeduction,
    maxAvailable: committed.maxAvailable,
    replayed: committed.replayed,
  };
}

export interface ApproveAndDisburseAdvanceInput {
  id: number;
  branchId?: number | null;
  paymentMethod: InboundEnabledPaymentMethod | string;
  cashBucket?: LoanCashBucket | null;
  shiftId?: number | null;
  referenceNumber?: string | null;
  cardLastFour?: string | null;
  clientRequestId: string;
  note?: string | null;
}

/**
 * الاعتماد والصرف الذرّي بضغطة واحدة لطلبات السلف والقروض المعلقة أو المعتمدة (Owner Decision 7):
 * - المالك النشط: يعتمد ويصرف فوراً أي طلب PENDING أو APPROVED (شهر واحد أو متعدد الأشهر) على أي قناة دفع.
 * - غير المالك (مدير/موارد بشرية بصلاحية payroll.approveAndDisburseAdvanceRequest): يعتمد ويصرف فوراً
 *   سلفة شهر واحد ضمن السعة المكتسبة حصراً نقداً من درج ورديته المفتوحة، مع منع التضارب الذاتي وفصل المهام.
 */
export async function approveAndDisburseAdvanceRequest(
  actor: MaybeScopedActor & { name?: string | null },
  input: ApproveAndDisburseAdvanceInput,
) {
  const clientRequestId = input.clientRequestId.trim();
  if (!clientRequestId || clientRequestId.length > 80) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "مفتاح منع التكرار غير صالح",
        why: "يتطلب الاعتماد والصرف مفتاح إرسال صالحاً لمنع الصرف المزدوج",
        doThis: "حدّث الشاشة وأعد تنفيذ الاعتماد والصرف",
      }),
    });
  }

  const committed = await withTx(async (tx) => {
    const [preview] = await tx
      .select()
      .from(employeeLoanRequests)
      .where(eq(employeeLoanRequests.id, input.id))
      .limit(1);
    if (!preview) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "تعذّر اعتماد وصرف السلفة",
          why: "طلب السلفة المطلوب غير موجود في سجلات النظام",
          doThis: "حدّث قائمة السلف واختر طلباً قائماً",
        }),
      });
    }
    const previewBranchId = Number(preview.branchId);
    assertRequestBranch(actor, previewBranchId);
    assertLegacyBranchMatchesEmployee(input.branchId, previewBranchId);

    const defaultBucket: LoanCashBucket = actor.isOwner ? "TREASURY" : "DRAWER";
    const requestedRail = normalizeRequestedLoanRail(input, defaultBucket);

    const [existingOpKeyBeforeLock] = await tx
      .select({ refId: idempotencyKeys.refId })
      .from(idempotencyKeys)
      .where(
        and(
          eq(
            idempotencyKeys.operation,
            "payroll.approveAndDisburseAdvanceRequest",
          ),
          eq(idempotencyKeys.clientRequestId, clientRequestId),
        ),
      )
      .limit(1);
    if (
      existingOpKeyBeforeLock &&
      Number(existingOpKeyBeforeLock.refId) !== Number(preview.id)
    ) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "تعارض في مفتاح الاعتماد والصرف",
          why: "مفتاح منع التكرار مرتبط بطلب سلفة آخر",
          doThis: "حدّث الصفحة وأعد المحاولة بمفتاح جديد",
        }),
      });
    }

    if (preview.status === "DISBURSED") {
      await assertOperationAuthorityTx(
        tx,
        actor,
        "payroll.approveAndDisburseAdvanceRequest",
        currentHrWriteAllowed,
      );
      const [locked] = await tx
        .select()
        .from(employeeLoanRequests)
        .where(eq(employeeLoanRequests.id, input.id))
        .for("update")
        .limit(1);
      if (!locked || locked.status !== "DISBURSED") {
        throw new TRPCError({
          code: "CONFLICT",
          message: appErrorMessage({
            what: "تغيّرت حالة طلب السلفة أثناء التحقق",
            why: "لم يعد الطلب في حالة المصروف",
            doThis: "حدّث الشاشة وتحقق من الحالة الحالية",
          }),
        });
      }
      const replayed = await replayDisbursedLoanRequestTx(tx, locked, {
        paymentMethod: requestedRail.paymentMethod,
        cashBucket: requestedRail.cashBucket,
      });
      return {
        request: locked,
        id: Number(locked.id),
        advanceId: replayed.advanceId,
        receiptId: replayed.receiptId,
        voucherNumber: replayed.voucherNumber ?? "",
        status: "DISBURSED" as const,
        empUserId: null as number | null,
        loanAmountDb: String(locked.amount),
        replayed: true as const,
      };
    }

    if (preview.status !== "PENDING" && preview.status !== "APPROVED") {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "لا يمكن اعتماد وصرف هذا الطلب",
          why: `حالة الطلب الحالية هي (${preview.status}) وليست معلّقة أو معتمدة بانتظار الصرف`,
          doThis: "اختر طلباً معلّقاً أو معتمداً لم يُصرف بعد",
        }),
      });
    }

    const previewLoanAmount = money(preview.amount);
    if (previewLoanAmount.lte(0)) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "مبلغ طلب السلفة غير صالح",
          why: "مبلغ السلفة المسجّل في الطلب يجب أن يكون أكبر من صفر",
          doThis: "تحقق من بيانات طلب السلفة",
        }),
      });
    }

    // Step 1 Lock: monthCloseSequence
    await lockBranchMonthCloseGate(tx, previewBranchId);

    // Step 2 & Step 3 Locks: Cash Source + users FOR SHARE (with deferred live cash balance check)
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
        branchId: previewBranchId,
        amount: previewLoanAmount,
        paymentMethod: requestedRail.paymentMethod,
        cashBucket: requestedRail.cashBucket,
        shiftId: requestedRail.shiftId,
        referenceNumber: requestedRail.referenceNumber,
        cardLastFour: requestedRail.cardLastFour,
        allowAnyOpenBranchShiftForOwner: true,
        makerUserIds: [preview.createdById, preview.reviewedById, actor.userId],
        operation: "اعتماد وصرف سلفة موظف",
        deferLiveCashCheck: true,
      },
    );

    await assertOperationAuthorityTx(
      tx,
      actor,
      "payroll.approveAndDisburseAdvanceRequest",
      currentHrWriteAllowed,
    );
    const actorAuthority = await loadCurrentOperationalAuthorityTx(
      tx,
      actor.userId,
    );
    const isEffectiveOwner =
      rail.isVerifiedOwner && actorAuthority.isOwner === true;

    const previewRawInstallments = Math.max(
      1,
      Number(preview.installmentsCount ?? 1),
    );
    const previewIsInstallmentLoan =
      preview.payrollPeriod == null && previewRawInstallments > 1;

    if (!isEffectiveOwner) {
      if (previewIsInstallmentLoan || previewRawInstallments > 1) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: appErrorMessage({
            what: "غير مصرّح باعتماد وصرف القرض المقسّط",
            why: "اعتماد وصرف القروض المقسّطة متعددة الأشهر محصور بمالك النظام النشط",
            doThis: "وجّه الطلب إلى مالك النظام النشط لاعتماده وصرفه",
          }),
        });
      }
      if (
        rail.paymentMethod !== "CASH" ||
        rail.cashBucket !== "DRAWER" ||
        rail.isForeignShift ||
        rail.shiftOwnerUserId !== actor.userId
      ) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: appErrorMessage({
            what: "قناة الصرف غير مصرّح بها لغير المالك",
            why: "الاعتماد والصرف الفوري لغير المالك متاح لسلفة شهر واحد نقداً من درج ورديتك المفتوحة حصراً",
            doThis:
              "اختر الصرف النقدي من درج ورديتك المفتوحة أو وجّه الطلب لاعتماد وصرف المالك",
          }),
        });
      }
      const withinCap = isPaymentVoucherWithinCap(
        toDbMoney(previewLoanAmount),
        actorAuthority.explicitCaps,
      );
      if (!withinCap) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: appErrorMessage({
            what: "المبلغ يتجاوز سقف الصرف الفوري المخوّل لك",
            why: "مبلغ السلفة يتطلب اعتماد وصرف مالك النظام النشط",
            doThis: "وجّه الطلب إلى مالك النظام النشط لاعتماده وصرفه",
          }),
        });
      }
    }

    // Step 4 Lock: employees FOR UPDATE
    const [emp] = await tx
      .select({
        id: employees.id,
        userId: employees.userId,
        branchId: employees.branchId,
        firstName: employees.firstName,
        fatherName: employees.fatherName,
        grandfatherName: employees.grandfatherName,
        lastName: employees.lastName,
        isActive: employees.isActive,
        employmentStatus: employees.employmentStatus,
      })
      .from(employees)
      .where(eq(employees.id, Number(preview.employeeId)))
      .for("update")
      .limit(1);
    if (!emp || emp.isActive === false || emp.employmentStatus !== "active") {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "لا يمكن اعتماد وصرف السلفة",
          why: "الموظف ليس على رأس العمل بحالة نشطة",
          doThis: "ألغِ الطلب أو تحقق من الحالة الوظيفية للموظف أولاً",
        }),
      });
    }
    if (Number(emp.branchId) !== previewBranchId) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "تغيّر فرع الموظف أثناء التنفيذ",
          why: "فرع الموظف الحالي لا يطابق فرع الطلب المقفل",
          doThis: "حدّث الصفحة وأعد المحاولة",
        }),
      });
    }

    assertNotSelfBeneficiary(
      { userId: actor.userId, isOwner: isEffectiveOwner },
      emp.userId,
      {
        what: "غير مصرّح باعتماد وصرف سلفتك لنفسك",
        why: "مبدأ منع التضارب الذاتي يحظر على المستفيد اعتماد أو صرف طلب سلفته بنفسه لغير المالك النشط",
        doThis: "اطلب من مدير مفوض مستقل أو مالك النظام اعتماد وصرف الطلب",
      },
    );

    // Step 6 & Step 7 Locks: draft payrollRuns/Items FOR UPDATE -> HR subledgers FOR UPDATE
    const period = baghdadToday().slice(0, 7);
    let capacity: Awaited<ReturnType<typeof getEmployeeAdvanceCapacityTx>> | null =
      null;
    if (previewIsInstallmentLoan) {
      await prelockDraftPayrollRunsForEmployeeTx(tx, Number(emp.id));
    } else {
      if (preview.payrollPeriod == null || preview.payrollPeriod !== period) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: appErrorMessage({
            what: "لا يمكن اعتماد وصرف طلب السلفة",
            why:
              preview.payrollPeriod == null
                ? "الطلب تاريخي وغير مصنّف على شهر راتب موثوق"
                : `انتهى شهر الطلب (${preview.payrollPeriod}) دون صرفه`,
            doThis:
              "استخدم معالجة السلف المنتهية أو ألغِ الطلب القديم وأنشئ طلباً للشهر الجاري",
          }),
        });
      }
      capacity = await getEmployeeAdvanceCapacityTx(tx, {
        employeeId: Number(emp.id),
        scopedBranchId: scopedBranch(actor),
        period,
        excludeRequestId: input.id,
        lock: true,
      });
    }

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
          what: "تعذّر اعتماد وصرف السلفة",
          why: "لم يعد طلب السلفة موجوداً أثناء تثبيت القفل",
          doThis: "حدّث القائمة وأعد المحاولة",
        }),
      });
    }
    if (lr.status === "DISBURSED") {
      const replayed = await replayDisbursedLoanRequestTx(tx, lr, {
        paymentMethod: rail.paymentMethod,
        cashBucket: rail.cashBucket,
      });
      return {
        request: lr,
        id: Number(lr.id),
        advanceId: replayed.advanceId,
        receiptId: replayed.receiptId,
        voucherNumber: replayed.voucherNumber ?? "",
        status: "DISBURSED" as const,
        empUserId: null as number | null,
        loanAmountDb: String(lr.amount),
        replayed: true as const,
      };
    }
    if (lr.status !== "PENDING" && lr.status !== "APPROVED") {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "تغيّرت حالة طلب السلفة أثناء التنفيذ",
          why: `حالة الطلب أصبحت (${lr.status}) قبل إتمام الاعتماد والصرف`,
          doThis: "حدّث القائمة وراجع الحالة الحالية للطلب",
        }),
      });
    }
    if (
      Number(lr.employeeId) !== Number(emp.id) ||
      Number(lr.branchId) !== previewBranchId
    ) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "تغيّرت بيانات ارتباط طلب السلفة",
          why: "تعدّل الموظف أو الفرع المرتبط بالطلب أثناء التنفيذ",
          doThis: "حدّث القائمة وأعد المحاولة",
        }),
      });
    }

    assertMakerCheckerOrOwner(
      { userId: actor.userId, isOwner: isEffectiveOwner },
      [lr.createdById],
      {
        what: "غير مصرّح باعتماد وصرف طلب سلفة أنشأته بنفسك",
        why: "مبدأ فصل المهام (Maker-Checker): لا يجوز لمنشئ طلب السلفة اعتماده وصرفه بنفسه لغير المالك النشط",
        doThis: "اطلب من مدير مستقل آخر أو من مالك النظام تنفيذ الاعتماد والصرف",
      },
    );

    const loanAmount = money(lr.amount);
    const rawInstallments = Math.max(1, Number(lr.installmentsCount ?? 1));
    const isInstallmentLoan = lr.payrollPeriod == null && rawInstallments > 1;
    const installmentsCount = isInstallmentLoan ? rawInstallments : 1;
    const monthlyDeduction = isInstallmentLoan
      ? round2(loanAmount.div(installmentsCount))
      : round2(loanAmount);

    if (!isInstallmentLoan && capacity) {
      assertAdvanceWithinCapacity(loanAmount, capacity);
    }

    // Step 8: Legacy linked receipt check -> idempotency key lock -> live cash check -> receipt + ledger + employeeAdvances
    let pendingReceiptToSupersede: {
      id: number;
      description: string | null;
    } | null = null;
    if (lr.receiptId != null) {
      const [linkedReceipt] = await tx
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
      if (linkedReceipt) {
        if (
          linkedReceipt.status === "COMPLETED" ||
          linkedReceipt.approvalStatus === "APPROVED"
        ) {
          throw new TRPCError({
            code: "CONFLICT",
            message: appErrorMessage({
              what: "الطلب مرتبط بسند صرف منفّذ بالفعل",
              why: `السند ${linkedReceipt.voucherNumber ?? `#${linkedReceipt.id}`} معتمد أو مكتمل مسبقاً`,
              doThis: "حدّث قائمة السلف أو راجع السند في شاشة السندات",
            }),
          });
        }
        if (
          linkedReceipt.status === "PENDING" &&
          linkedReceipt.approvalStatus === "PENDING_APPROVAL"
        ) {
          if (!isEffectiveOwner) {
            throw new TRPCError({
              code: "CONFLICT",
              message: appErrorMessage({
                what: "يوجد سند صرف معلّق مرتبط بهذا الطلب",
                why: "السند السابق بانتظار قرار المالك ولا يمكن استبداله لغير المالك",
                doThis: "اطلب من مالك النظام البت في الطلب أو السند المعلّق",
              }),
            });
          }
          pendingReceiptToSupersede = {
            id: Number(linkedReceipt.id),
            description: linkedReceipt.description,
          };
        }
      }
    }

    const [existingOpKey] = await tx
      .select({ refId: idempotencyKeys.refId })
      .from(idempotencyKeys)
      .where(
        and(
          eq(
            idempotencyKeys.operation,
            "payroll.approveAndDisburseAdvanceRequest",
          ),
          eq(idempotencyKeys.clientRequestId, clientRequestId),
        ),
      )
      .for("update")
      .limit(1);
    if (existingOpKey && Number(existingOpKey.refId) !== Number(lr.id)) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "تعارض في مفتاح الاعتماد والصرف",
          why: "مفتاح الإرسال استُعمل لطلب سلفة مختلف",
          doThis: "حدّث الصفحة وأعد المحاولة",
        }),
      });
    }

    await rail.assertCashOutReadyTx(loanAmount);

    if (pendingReceiptToSupersede) {
      await tx
        .update(receipts)
        .set({
          status: "FAILED",
          approvalStatus: "REJECTED",
          approvedBy: actor.userId,
          approvedAt: new Date(),
          description: `${pendingReceiptToSupersede.description ?? `صرف سلفة موظف #${lr.id}`} — [استُبدل باعتماد وصرف ذرّي]`,
        })
        .where(eq(receipts.id, pendingReceiptToSupersede.id));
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

    const sourceClientRequestId = await allocateAdvanceVoucherClientRequestIdTx(
      tx,
      lr.clientRequestId?.trim() || `LR-${lr.id}`,
    );
    const empName = fullEmployeeName(emp);
    const now = new Date();
    const effectiveApprovedBy = lr.reviewedById ?? actor.userId;
    const effectiveApprovedAt = lr.reviewedAt ?? now;

    const { receiptId, voucherNumber } =
      await insertCompletedAdvanceDisbursementReceiptAndLedgerTx(tx, {
        branchId: previewBranchId,
        paymentMethod: rail.paymentMethod,
        cashBucket: rail.cashBucket,
        shiftId: rail.shiftId,
        loanRequestId: Number(lr.id),
        employeeId: Number(lr.employeeId),
        employeeName: empName,
        loanAmount,
        monthlyDeduction,
        externalReferenceNumber: rail.referenceNumber,
        cardLastFour: rail.cardLastFour,
        reason: lr.reason ?? null,
        sourceClientRequestId,
        attachmentUrl,
        createdBy: Number(lr.createdById),
        approvedBy: Number(effectiveApprovedBy),
        approvedAt: effectiveApprovedAt,
        executedBy: actor.userId,
      });

    if (!existingOpKey) {
      await recordIdempotencyKey(
        tx,
        "payroll.approveAndDisburseAdvanceRequest",
        clientRequestId,
        Number(lr.id),
      );
    }

    const effectivePayrollPeriod = isInstallmentLoan ? null : period;
    const noteSuffix = [lr.reason?.trim(), input.note?.trim()]
      .filter(Boolean)
      .join(" · ");
    const [advRes] = await tx.insert(employeeAdvances).values({
      employeeId: lr.employeeId,
      branchId: previewBranchId,
      amount: toDbMoney(loanAmount),
      remaining: toDbMoney(loanAmount),
      installmentsCount,
      monthlyDeduction: toDbMoney(monthlyDeduction),
      sourceType: isInstallmentLoan ? "INSTALLMENT_LOAN" : "SALARY_ADVANCE",
      payrollPeriod: effectivePayrollPeriod,
      status: "ACTIVE",
      receiptId,
      note: `${isInstallmentLoan ? "قرض مقسّط مصروف" : "سلفة مصروفة"} بناءً على طلب رقم #${lr.id}${noteSuffix ? ` — ${noteSuffix}` : ""}`.slice(
        0,
        255,
      ),
      createdBy: actor.userId,
    });
    const advanceId = extractInsertId(advRes);

    const [requestUpdate] = await tx
      .update(employeeLoanRequests)
      .set({
        status: "DISBURSED",
        advanceId,
        receiptId,
        payrollPeriod: effectivePayrollPeriod,
        installmentsCount,
        monthlyDeduction: toDbMoney(monthlyDeduction),
        paymentMethod: rail.paymentMethod,
        cashBucket: rail.cashBucket,
        shiftId: rail.shiftId,
        referenceNumber: rail.referenceNumber,
        cardLastFour: rail.cardLastFour,
        reviewedById: Number(effectiveApprovedBy),
        reviewedAt: effectiveApprovedAt,
        disbursedById: actor.userId,
        disbursedAt: now,
      })
      .where(
        and(
          eq(employeeLoanRequests.id, input.id),
          inArray(employeeLoanRequests.status, ["PENDING", "APPROVED"]),
        ),
      );
    if (requestUpdate.affectedRows !== 1) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "تعذّر تثبيت اعتماد وصرف السلفة",
          why: "تغيّرت حالة الطلب قبل اكتمال العملية فتراجعت المعاملة كاملةً",
          doThis: "حدّث الشاشة وتحقق من الحالة قبل إعادة المحاولة",
        }),
      });
    }

    const [updatedRequest] = await tx
      .select()
      .from(employeeLoanRequests)
      .where(eq(employeeLoanRequests.id, input.id))
      .limit(1);

    await notifyForeignShiftOwnerIfApplicableTx(tx, rail, {
      actorUserId: actor.userId,
      summary: `اعتماد وصرف سلفة للموظف «${empName}» (طلب #${lr.id})`,
    });

    await recomputeDraftPayrollItemTx(tx, {
      employeeId: Number(lr.employeeId),
      period: effectivePayrollPeriod ?? undefined,
    });

    const loanAmountDb = toDbMoney(loanAmount);
    await logAuditTx(
      tx,
      { userId: actor.userId, branchId: previewBranchId },
      {
        action: "payroll.approveAndDisburseAdvanceRequest",
        entityType: "employeeLoanRequest",
        entityId: Number(lr.id),
        oldValue: { status: lr.status },
        newValue: {
          status: "DISBURSED",
          employeeId: Number(lr.employeeId),
          employeeName: empName,
          amount: loanAmountDb,
          installmentsCount,
          monthlyDeduction: toDbMoney(monthlyDeduction),
          payrollPeriod: effectivePayrollPeriod,
          paymentMethod: rail.paymentMethod,
          cashBucket: rail.cashBucket,
          shiftId: rail.shiftId,
          advanceId,
          receiptId,
          voucherNumber,
          note: input.note?.trim() || null,
        },
      },
    );

    return {
      request: updatedRequest!,
      id: Number(lr.id),
      advanceId,
      receiptId,
      voucherNumber,
      status: "DISBURSED" as const,
      empUserId: emp.userId == null ? null : Number(emp.userId),
      loanAmountDb,
      replayed: false as const,
    };
  });

  if (!committed.replayed && committed.empUserId != null) {
    await createAppNotification({
      userId: committed.empUserId,
      kind: "PAYROLL_READY",
      family: "EMPLOYEE",
      title: "تم اعتماد وصرف سلفتك",
      body: `صُرفت سلفتك بمبلغ ${committed.loanAmountDb} د.ع (سند ${committed.voucherNumber})${actorSuffix(actor.name)}`,
      route: "/account",
      eventKey: `advance:disbursed:${committed.id}:${committed.empUserId}`,
      entityType: "employeeLoanRequest",
      entityId: committed.id,
      lockScreenSafe: false,
    }).catch(() => undefined);
  }

  const voucher = await getVoucher(committed.receiptId).catch(() => null);

  return {
    request: committed.request,
    id: committed.id,
    advanceId: committed.advanceId,
    receiptId: committed.receiptId,
    voucherNumber: committed.voucherNumber,
    voucher,
    status: committed.status,
    replayed: committed.replayed,
  };
}

