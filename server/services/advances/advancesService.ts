/* ============================================================================
 * مصدر القراءة والتسوية الموحد لسلف الموظفين.
 * الطلب والمراجعة صفرَا الأثر؛ الصرف وحده ينشئ سند DRAWER وسلفة SALARY_ADVANCE لشهر بغداد
 * الجاري. السلفة الراتبية تُخصم كاملةً في شهرها، أما الديون التاريخية غير المصنفة فتبقى
 * منفصلة بلا افتراض رجعي حتى تُطابق بدليل مصدر.
 * ========================================================================== */
import { TRPCError } from "@trpc/server";
import Decimal from "decimal.js";
import { and, asc, desc, eq, gt, inArray, isNull, like, or, sql } from "drizzle-orm";
import {
  fullEmployeeName,
  type PayrollPreflightPendingLoan,
  type PayrollPreflightPendingReceipt,
} from "@shared/hr";
import { appErrorMessage } from "@shared/errors";
import { levelSatisfies } from "@shared/permissions";
import { isInboundPaymentMethodEnabled } from "@shared/inboundPaymentPolicy";
import {
  accountingEntries,
  advanceSettlements,
  branches,
  employeeAdvanceHistoricalRecoveries,
  employeeAdvanceRepaymentAllocations,
  employeeAdvanceRepaymentRequests,
  employeeAdvances,
  employeeLoanRequests,
  employees,
  idempotencyKeys,
  payrollAccountingEvents,
  receipts,
  terminationAdvanceAllocations,
} from "../../../drizzle/schema";
import type { DB, Tx } from "../../db";
import { extractInsertId } from "../../lib/insertId";
import { money, round2, toDbMoney } from "../money";
import { requireDb, withTx, type Actor } from "../tx";
import { getApprovalThreshold } from "../voucher/thresholds";
import {
  employeeAdvanceReference,
  employeeAdvanceSourceHash,
  parseSystemPaymentRequest,
  type SystemPaymentRequest,
} from "../voucher/create";
import {
  prelockDraftPayrollRunsForEmployeeTx,
  recomputeDraftPayrollItemTx,
} from "../payroll/recomputeDraftItem";
import { baghdadToday } from "../businessDay";
import {
  assertAdvanceWithinCapacity,
  getEmployeeAdvanceCapacityTx,
} from "../employeeAdvanceCapacityService";
import { canCrossBranches } from "../../lib/branchAuthority";
import {
  assertOperationAuthorityTx,
  type StoredOperationSnapshot,
} from "../authorization/operationAuthority";
import { resolveApprovalActor } from "../approval/ownerGate";
import {
  assertNotSelfBeneficiary,
  assertOwnerOnly,
  resolveSelfDealingActorTx,
} from "../hr/selfDealingGuard";
import { postEntry } from "../ledgerService";
import { logAuditTx } from "../auditService";
import { assertPeriodOpen } from "../periodLockService";
import {
  createPostingIntent,
  creditLine,
  debitLine,
} from "../accounting/postingEngine";

function currentHrWriteAllowed(current: StoredOperationSnapshot): boolean {
  return (
    current.isOwner === true ||
    levelSatisfies(current.resolvedPermissions?.hr, "FULL")
  );
}

export * from "../payroll/advanceRepayment";

/** عَتبة السندات (اعتماد ثنائي) — تُعرَض للواجهة عبر بوّابة hr (بوّابة الخزينة لا تلزم هنا).
 *  لا عَتبة مُرفق: المُرفق اختياريّ دائماً (٣١/٧). */
export function advanceThresholds() {
  return { approval: getApprovalThreshold() };
}

/* ─────────────────────────── قراءة ─────────────────────────── */

export interface ListAdvancesFilters {
  employeeId?: number;
  branchId?: number;
  period?: string;
  status?:
    | "ACTIVE"
    | "SETTLED"
    | "CANCELLED"
    | "PENDING_APPROVAL"
    | "APPROVED"
    | "REJECTED"
    | "EXPIRED"
    | "LEGACY_UNCLASSIFIED";
}

export interface AdvanceProjection {
  rowKey: string;
  id: number;
  requestId: number | null;
  employeeId: number;
  branchId: number;
  amount: string;
  remaining: string;
  installmentsCount?: number;
  monthlyDeduction: string | null;
  deferredForPeriod?: string | null;
  sourceType:
    | "SALARY_ADVANCE"
    | "INSTALLMENT_LOAN"
    | "OTHER_DEDUCTION"
    | "LEGACY_UNCLASSIFIED";
  payrollPeriod: string | null;
  status:
    | "ACTIVE"
    | "SETTLED"
    | "CANCELLED"
    | "PENDING_APPROVAL"
    | "APPROVED"
    | "REJECTED"
    | "EXPIRED"
    | "LEGACY_UNCLASSIFIED";
  workflowStatus: string;
  financiallyDisbursed: boolean;
  receiptId: number | null;
  note: string | null;
  createdBy: number | null;
  grantedAt: Date;
  firstName: string | null;
  fatherName: string | null;
  grandfatherName: string | null;
  lastName: string | null;
  position: string | null;
  employmentStatus: string | null;
  branchName: string | null;
  voucherNumber: string | null;
  receiptReferenceNumber?: string | null;
  employeeName?: string;
  employeeUserId?: number | null;
  preferredPayoutMethod?: "CASH" | "CARD" | "TRANSFER" | "WALLET" | null;
  reason?: string | null;
  rejectionReason?: string | null;
  requestedPaymentMethod?: "CASH" | "CARD" | "TRANSFER" | "WALLET" | null;
  requestedCashBucket?: "DRAWER" | "TREASURY" | null;
  requestedShiftId?: number | null;
  requestedReferenceNumber?: string | null;
  requestedCardLastFour?: string | null;
}

export async function listAdvances(filters?: ListAdvancesFilters) {
  const db = requireDb();
  const currentPeriod = baghdadToday().slice(0, 7);
  if (
    filters?.branchId != null &&
    (!Number.isInteger(filters.branchId) || filters.branchId <= 0)
  ) {
    throw new TRPCError({ code: "FORBIDDEN", message: "نطاق الفرع مطلوب." });
  }
  const conds = [];
  if (filters?.employeeId)
    conds.push(eq(employeeAdvances.employeeId, filters.employeeId));
  if (filters?.branchId != null)
    conds.push(eq(employeeAdvances.branchId, filters.branchId));
  const materializedStatuses = ["ACTIVE", "SETTLED", "CANCELLED"] as const;
  const wantsLegacyUnclassified = filters?.status === "LEGACY_UNCLASSIFIED";
  const wantsMaterialized =
    !filters?.status ||
    wantsLegacyUnclassified ||
    (materializedStatuses as readonly string[]).includes(filters.status);
  if (wantsLegacyUnclassified) {
    conds.push(eq(employeeAdvances.sourceType, "LEGACY_UNCLASSIFIED"));
  } else if (
    filters?.status &&
    (materializedStatuses as readonly string[]).includes(filters.status)
  ) {
    conds.push(
      eq(
        employeeAdvances.status,
        filters.status as (typeof materializedStatuses)[number],
      ),
    );
  }
  if (filters?.period && !wantsLegacyUnclassified)
    conds.push(
      filters.period === currentPeriod
        ? or(
            eq(employeeAdvances.payrollPeriod, filters.period),
            // A settled unclassified record stays in the explicit historical
            // view; it must not reappear in every new month's salary table.
            and(
              isNull(employeeAdvances.payrollPeriod),
              eq(employeeAdvances.status, "ACTIVE"),
              gt(employeeAdvances.remaining, "0.00"),
            ),
          )
        : eq(employeeAdvances.payrollPeriod, filters.period),
    );

  // 1. السلف المثبتة في جدول employeeAdvances
  const rows = !wantsMaterialized
    ? []
    : await db
        .select({
          id: employeeAdvances.id,
          employeeId: employeeAdvances.employeeId,
          branchId: employeeAdvances.branchId,
          amount: employeeAdvances.amount,
          remaining: employeeAdvances.remaining,
          installmentsCount: employeeAdvances.installmentsCount,
          monthlyDeduction: employeeAdvances.monthlyDeduction,
          deferredForPeriod: employeeAdvances.deferredForPeriod,
          sourceType: employeeAdvances.sourceType,
          payrollPeriod: employeeAdvances.payrollPeriod,
          status: employeeAdvances.status,
          receiptId: employeeAdvances.receiptId,
          note: employeeAdvances.note,
          createdBy: employeeAdvances.createdBy,
          grantedAt: employeeAdvances.grantedAt,
          firstName: employees.firstName,
          fatherName: employees.fatherName,
          grandfatherName: employees.grandfatherName,
          lastName: employees.lastName,
          position: employees.position,
          employmentStatus: employees.employmentStatus,
          branchName: branches.name,
          voucherNumber: receipts.voucherNumber,
          receiptReferenceNumber: receipts.referenceNumber,
        })
        .from(employeeAdvances)
        .leftJoin(employees, eq(employeeAdvances.employeeId, employees.id))
        .leftJoin(branches, eq(employeeAdvances.branchId, branches.id))
        .leftJoin(receipts, eq(employeeAdvances.receiptId, receipts.id))
        .where(conds.length ? and(...conds) : undefined)
        .orderBy(desc(employeeAdvances.id));

  // 2. طلبات السلف المعلّقة في receipts بانتظار الاعتماد — تظهر حتى لا تضيع السلف صمتاً
  const pendingRows: AdvanceProjection[] = [];
  if (
    (!filters?.period || filters.period === currentPeriod || wantsLegacyUnclassified) &&
    (!filters?.status ||
      filters.status === "PENDING_APPROVAL" ||
      filters.status === "LEGACY_UNCLASSIFIED")
  ) {
    const pendingReceipts = await db
      .select({
        id: receipts.id,
        branchId: receipts.branchId,
        amount: receipts.amount,
        voucherNumber: receipts.voucherNumber,
        createdBy: receipts.createdBy,
        createdAt: receipts.createdAt,
        internalNote: receipts.internalNote,
        referenceNumber: receipts.referenceNumber,
        branchName: branches.name,
      })
      .from(receipts)
      .leftJoin(branches, eq(receipts.branchId, branches.id))
      .where(
        and(
          sql`${receipts.referenceNumber} LIKE 'EMP-ADV-%'`,
          eq(receipts.approvalStatus, "PENDING_APPROVAL"),
          sql`${receipts.status} NOT IN ('REVERSED', 'REJECTED')`,
          filters?.branchId != null ? eq(receipts.branchId, filters.branchId) : undefined,
        ),
      );

    for (const pr of pendingReceipts) {
      let reqEmployeeId: number | null = null;
      let reqMonthly: string | null = null;
      let reqNote: string | null = null;
      const parsed = parseSystemPaymentRequest(pr.internalNote);
      if (parsed?.kind === "EMPLOYEE_ADVANCE") {
        reqEmployeeId = Number(parsed.employeeId);
        reqMonthly = parsed.monthlyDeduction;
        reqNote = parsed.note;
      } else {
        const match = pr.referenceNumber?.match(/^EMP-ADV-(\d+)-/);
        if (match) reqEmployeeId = Number(match[1]);
      }

      if (!reqEmployeeId) continue;
      if (filters?.employeeId && reqEmployeeId !== filters.employeeId) continue;
      if (pr.branchId == null) continue;

      const [emp] = await db
        .select({
          firstName: employees.firstName,
          fatherName: employees.fatherName,
          grandfatherName: employees.grandfatherName,
          lastName: employees.lastName,
          position: employees.position,
          employmentStatus: employees.employmentStatus,
        })
        .from(employees)
        .where(eq(employees.id, reqEmployeeId))
        .limit(1);

      pendingRows.push({
        id: Number(pr.id),
        employeeId: reqEmployeeId,
        branchId: Number(pr.branchId ?? 1),
        amount: String(pr.amount),
        remaining: "0.00",
        monthlyDeduction: reqMonthly,
        sourceType: "SALARY_ADVANCE",
        payrollPeriod: null,
        status: "LEGACY_UNCLASSIFIED",
        workflowStatus: "LEGACY_VOUCHER_PENDING",
        financiallyDisbursed: false,
        rowKey: `receipt:${Number(pr.id)}`,
        requestId: null,
        receiptId: Number(pr.id),
        note: reqNote,
        createdBy: pr.createdBy,
        grantedAt: pr.createdAt,
        firstName: emp?.firstName ?? null,
        fatherName: emp?.fatherName ?? null,
        grandfatherName: emp?.grandfatherName ?? null,
        lastName: emp?.lastName ?? null,
        position: emp?.position ?? null,
        employmentStatus: emp?.employmentStatus ?? null,
        branchName: pr.branchName,
        voucherNumber: pr.voucherNumber,
      });
    }
  }

  // 3. مسار الطلب الموحد: كل الحالات غير المصروفة تبقى في التاريخ؛ القديمة تُعرض
  // EXPIRED/LEGACY_UNCLASSIFIED بدلاً من الاختفاء أو إمكان صرفها في شهر لاحق.
  const requestRows: AdvanceProjection[] = [];
  const requestStatuses = [
    "PENDING_APPROVAL",
    "APPROVED",
    "REJECTED",
    "CANCELLED",
    "EXPIRED",
    "LEGACY_UNCLASSIFIED",
  ] as const;
  if (
    !filters?.status ||
    (requestStatuses as readonly string[]).includes(filters.status)
  ) {
    const loanConditions = [
      inArray(employeeLoanRequests.status, [
        "PENDING",
        "APPROVED",
        "REJECTED",
        "CANCELLED",
      ]),
      filters?.employeeId
        ? eq(employeeLoanRequests.employeeId, filters.employeeId)
        : undefined,
      filters?.branchId != null
        ? eq(employeeLoanRequests.branchId, filters.branchId)
        : undefined,
      filters?.period && !wantsLegacyUnclassified
        ? filters.period === currentPeriod
          ? or(
              eq(employeeLoanRequests.payrollPeriod, filters.period),
              isNull(employeeLoanRequests.payrollPeriod),
            )
          : eq(employeeLoanRequests.payrollPeriod, filters.period)
        : undefined,
    ];
    const requests = await db
      .select({
        id: employeeLoanRequests.id,
        employeeId: employeeLoanRequests.employeeId,
        branchId: employeeLoanRequests.branchId,
        amount: employeeLoanRequests.amount,
        installmentsCount: employeeLoanRequests.installmentsCount,
        monthlyDeduction: employeeLoanRequests.monthlyDeduction,
        payrollPeriod: employeeLoanRequests.payrollPeriod,
        reason: employeeLoanRequests.reason,
        rejectionReason: employeeLoanRequests.rejectionReason,
        paymentMethod: employeeLoanRequests.paymentMethod,
        cashBucket: employeeLoanRequests.cashBucket,
        shiftId: employeeLoanRequests.shiftId,
        referenceNumber: employeeLoanRequests.referenceNumber,
        cardLastFour: employeeLoanRequests.cardLastFour,
        status: employeeLoanRequests.status,
        createdById: employeeLoanRequests.createdById,
        createdAt: employeeLoanRequests.createdAt,
        employeeUserId: employees.userId,
        preferredPayoutMethod: employees.preferredPayoutMethod,
        firstName: employees.firstName,
        fatherName: employees.fatherName,
        grandfatherName: employees.grandfatherName,
        lastName: employees.lastName,
        position: employees.position,
        employmentStatus: employees.employmentStatus,
        branchName: branches.name,
      })
      .from(employeeLoanRequests)
      .leftJoin(employees, eq(employeeLoanRequests.employeeId, employees.id))
      .leftJoin(branches, eq(employeeLoanRequests.branchId, branches.id))
      .where(and(...loanConditions))
      .orderBy(desc(employeeLoanRequests.id));
    for (const request of requests) {
      const isInstallmentLoanRequest =
        Number(request.installmentsCount ?? 1) > 1;
      const legacyUnclassified =
        request.payrollPeriod == null &&
        !isInstallmentLoanRequest &&
        (request.status === "PENDING" || request.status === "APPROVED");
      const expired =
        request.payrollPeriod != null &&
        request.payrollPeriod < currentPeriod &&
        (request.status === "PENDING" || request.status === "APPROVED");
      const projectedStatus: AdvanceProjection["status"] = legacyUnclassified
        ? "LEGACY_UNCLASSIFIED"
        : expired
          ? "EXPIRED"
          : request.status === "PENDING"
            ? "PENDING_APPROVAL"
            : request.status === "APPROVED"
              ? "APPROVED"
              : request.status === "REJECTED"
                ? "REJECTED"
                : "CANCELLED";
      const workflowStatus = legacyUnclassified
        ? "LEGACY_UNCLASSIFIED"
        : expired
          ? "EXPIRED"
          : request.status;
      requestRows.push({
        rowKey: `request:${Number(request.id)}`,
        id: Number(request.id),
        requestId: Number(request.id),
        employeeId: Number(request.employeeId),
        branchId: Number(request.branchId),
        amount: String(request.amount),
        remaining: "0.00",
        installmentsCount: Number(request.installmentsCount ?? 1),
        monthlyDeduction: String(request.monthlyDeduction ?? request.amount),
        sourceType: isInstallmentLoanRequest
          ? "INSTALLMENT_LOAN"
          : "SALARY_ADVANCE",
        payrollPeriod: request.payrollPeriod,
        status: projectedStatus,
        workflowStatus,
        financiallyDisbursed: false,
        receiptId: null,
        note:
          request.rejectionReason == null
            ? request.reason
            : [request.reason, request.rejectionReason]
                .filter(Boolean)
                .join(" — "),
        reason: request.reason ?? null,
        rejectionReason: request.rejectionReason ?? null,
        requestedPaymentMethod:
          (request.paymentMethod as AdvanceProjection["requestedPaymentMethod"]) ??
          null,
        requestedCashBucket:
          (request.cashBucket as AdvanceProjection["requestedCashBucket"]) ??
          null,
        requestedShiftId: request.shiftId == null ? null : Number(request.shiftId),
        requestedReferenceNumber: request.referenceNumber ?? null,
        requestedCardLastFour: request.cardLastFour ?? null,
        employeeUserId:
          request.employeeUserId == null ? null : Number(request.employeeUserId),
        preferredPayoutMethod:
          (request.preferredPayoutMethod as AdvanceProjection["preferredPayoutMethod"]) ??
          "CASH",
        createdBy: request.createdById,
        grantedAt: request.createdAt,
        firstName: request.firstName,
        fatherName: request.fatherName,
        grandfatherName: request.grandfatherName,
        lastName: request.lastName,
        position: request.position,
        employmentStatus: request.employmentStatus,
        branchName: request.branchName,
        voucherNumber: null,
      });
    }
  }

  const materializedRows: AdvanceProjection[] = rows.map((row) => ({
    ...row,
    rowKey: `advance:${Number(row.id)}`,
    id: Number(row.id),
    employeeId: Number(row.employeeId),
    branchId: Number(row.branchId),
    amount: String(row.amount),
    remaining: String(row.remaining),
    monthlyDeduction:
      row.monthlyDeduction == null ? null : String(row.monthlyDeduction),
    receiptId: row.receiptId == null ? null : Number(row.receiptId),
    createdBy: row.createdBy == null ? null : Number(row.createdBy),
    requestId: null,
    workflowStatus: row.status,
    financiallyDisbursed: true,
  }));
  const allRows = [...requestRows, ...pendingRows, ...materializedRows].filter(
    (row) =>
      !filters?.status ||
      (filters.status === "LEGACY_UNCLASSIFIED"
        ? row.status === "LEGACY_UNCLASSIFIED" ||
          (row.financiallyDisbursed &&
            row.sourceType === "LEGACY_UNCLASSIFIED")
        : row.status === filters.status),
  );
  return allRows.map((r) => ({
    ...r,
    employeeName: fullEmployeeName(r),
  }));
}

/** رصيد السلف المتبقّي على موظف = مجموع remaining لسلفه النشطة. */
export async function employeeBalance(
  employeeId: number,
  branchId?: number,
): Promise<{
  employeeId: number;
  balance: string;
  regularBalance: string;
  clawbackBalance: string;
  activeCount: number;
}> {
  const db = requireDb();
  if (branchId != null && (!Number.isInteger(branchId) || branchId <= 0)) {
    throw new TRPCError({ code: "FORBIDDEN", message: "نطاق الفرع مطلوب." });
  }
  const rows = await db
    .select({
      remaining: employeeAdvances.remaining,
      sourceType: employeeAdvances.sourceType,
      note: employeeAdvances.note,
      sourceEntryId: employeeAdvances.sourceEntryId,
      dedupeKey: accountingEntries.dedupeKey,
    })
    .from(employeeAdvances)
    .leftJoin(
      accountingEntries,
      eq(employeeAdvances.sourceEntryId, accountingEntries.id),
    )
    .where(
      and(
        eq(employeeAdvances.employeeId, employeeId),
        eq(employeeAdvances.status, "ACTIVE"),
        branchId != null ? eq(employeeAdvances.branchId, branchId) : undefined,
      ),
    );
  let sum = new Decimal(0);
  let clawback = new Decimal(0);
  for (const r of rows) {
    const rem = money(r.remaining);
    sum = sum.plus(rem);
    const isClawback =
      r.sourceType === "OTHER_DEDUCTION" &&
      ((r.dedupeKey?.startsWith("COMMISSION_CLAWBACK:") ?? false) ||
        Boolean(r.note?.includes("COMMISSION_CLAWBACK")));
    if (isClawback) {
      clawback = clawback.plus(rem);
    }
  }
  const regular = Decimal.max(0, round2(sum.minus(clawback)));
  return {
    employeeId,
    balance: toDbMoney(round2(sum)),
    regularBalance: toDbMoney(regular),
    clawbackBalance: toDbMoney(round2(clawback)),
    activeCount: rows.length,
  };
}

/* ─────────────────────────── تفعيل سلفة لسند معتمد تاريخي ─────────────────────────── */

/**
 * تفعيل السلفة المرتبطة بسند صرف معلّق تاريخي (EMP-ADV-*) عند اعتماد المالك له داخل المعاملة نفسها.
 * مسار المنح المباشر القديم (grantAdvance) وسقف المليون الثابت حُذفا نهائياً لصالح البوّابة الذرّية الموحّدة.
 */
type EmployeeAdvanceRequest = Extract<
  SystemPaymentRequest,
  { kind: "EMPLOYEE_ADVANCE" }
>;

type EmployeeAdvanceReceipt = {
  id: number;
  branchId: number | null;
  direction: string;
  amount: string;
  paymentMethod: string;
  partyType?: string | null;
  referenceNumber?: string | null;
  createdBy: number | null;
  approvedBy?: number | null;
  /** Required when materializing a new advance; older assertion-only callers may omit it. */
  createdAt?: Date | null;
};

/** Validate the server-only capability against the locked source row and receipt facts. */
export async function assertEmployeeAdvanceVoucherRequestTx(
  tx: Tx,
  receipt: EmployeeAdvanceReceipt,
  request: EmployeeAdvanceRequest,
  options?: { requireMaterialized?: boolean },
) {
  const expectedReference = employeeAdvanceReference(request);
  if (
    expectedReference == null ||
    request.sourceHash !== employeeAdvanceSourceHash(request) ||
    receipt.referenceNumber !== expectedReference ||
    receipt.direction !== "OUT" ||
    !isInboundPaymentMethodEnabled(receipt.paymentMethod) ||
    receipt.partyType !== "OTHER" ||
    receipt.branchId == null ||
    Number(receipt.branchId) !== request.branchId ||
    !money(receipt.amount).eq(request.expectedAmount) ||
    receipt.createdBy == null
  ) {
    throw new TRPCError({
      code: "CONFLICT",
      message: "بيانات سلفة الموظف أو قابليتها النظامية لا تطابق السند — أوقف العملية وراجع سجل المصدر",
    });
  }

  const provenanceKey = `ADVANCE:${request.sourceClientRequestId}`;
  const provenanceRows = await tx
    .select({ id: idempotencyKeys.id })
    .from(idempotencyKeys)
    .where(
      and(
        eq(idempotencyKeys.operation, "voucher.create"),
        eq(idempotencyKeys.clientRequestId, provenanceKey),
        eq(idempotencyKeys.refId, receipt.id),
      ),
    )
    .for("update")
    .limit(2);
  if (provenanceRows.length !== 1) {
    throw new TRPCError({
      code: "CONFLICT",
      message:
        "مصدر إنشاء سلفة الموظف غير مثبت بمفتاح idempotency مرتبط بالسند — أوقف العملية وراجع التدقيق",
    });
  }

  let emp: typeof employees.$inferSelect | null = null;
  // الأهلية الحالية تخص إنشاء/تفعيل السلفة فقط. عند العكس نعتمد سلسلة المصدر
  // الموثقة والسلفة المادية؛ نقل الموظف أو إنهاء خدمته لاحقاً لا يجوز أن يحبس النقد.
  if (!options?.requireMaterialized) {
    [emp] = await tx
      .select()
      .from(employees)
      .where(eq(employees.id, request.employeeId))
      .for("update")
      .limit(1);
    if (!emp)
      throw new TRPCError({
        code: "NOT_FOUND",
        message: "موظف طلب السلفة غير موجود",
      });
    if (!emp.isActive || emp.employmentStatus === "terminated") {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "لا يمكن اعتماد سلفة لموظف معطّل أو منتهي الخدمة",
      });
    }
    if (emp.branchId != null && Number(emp.branchId) !== request.branchId) {
      throw new TRPCError({
        code: "CONFLICT",
        message: "فرع موظف السلفة لا يطابق لقطة الطلب الموثقة",
      });
    }
    if (
      emp.userId != null &&
      Number(emp.userId) === Number(receipt.createdBy)
    ) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: "لا يجوز للموظف إنشاء طلب سلفة لنفسه",
      });
    }
  }

  let materialized: typeof employeeAdvances.$inferSelect | null = null;
  if (options?.requireMaterialized) {
    [materialized] = await tx
      .select()
      .from(employeeAdvances)
      .where(eq(employeeAdvances.receiptId, receipt.id))
      .for("update")
      .limit(1);
    if (
      !materialized ||
      materialized.status !== "ACTIVE" ||
      Number(materialized.employeeId) !== request.employeeId ||
      Number(materialized.branchId) !== request.branchId ||
      !money(materialized.amount).eq(request.expectedAmount)
    ) {
      throw new TRPCError({ code: "CONFLICT", message: "سجل السلفة المادي لا يطابق السند الموثق" });
    }
  }
  return { employee: emp, materialized };
}

export async function activateAdvanceForApprovedVoucherTx(
  tx: Tx,
  receipt: EmployeeAdvanceReceipt,
  request: EmployeeAdvanceRequest,
): Promise<number> {
  await assertEmployeeAdvanceVoucherRequestTx(tx, receipt, request);

  const [existing] = await tx
    .select({ id: employeeAdvances.id })
    .from(employeeAdvances)
    .where(eq(employeeAdvances.receiptId, receipt.id))
    .limit(1);
  if (existing) return Number(existing.id);

  const amount = money(request.expectedAmount);
  if (
    !(receipt.createdAt instanceof Date) ||
    Number.isNaN(receipt.createdAt.getTime())
  ) {
    throw new TRPCError({
      code: "CONFLICT",
      message: appErrorMessage({
        what: "تعذّر تفعيل سلفة الموظف",
        why: "تاريخ إنشاء طلب السلفة مفقود أو غير صالح",
        doThis: "أوقف الاعتماد وراجع سند الطلب وسجل التدقيق",
      }),
    });
  }

  // Global Total Lock Order: employees FOR UPDATE -> draft payrollRuns/payrollItems FOR UPDATE -> HR subledgers
  await prelockDraftPayrollRunsForEmployeeTx(tx, request.employeeId);

  const [originatingLoanRequest] = await tx
    .select()
    .from(employeeLoanRequests)
    .where(eq(employeeLoanRequests.receiptId, receipt.id))
    .for("update")
    .limit(1);
  if (
    originatingLoanRequest &&
    originatingLoanRequest.status !== "APPROVED" &&
    originatingLoanRequest.status !== "DISBURSED"
  ) {
    throw new TRPCError({
      code: "CONFLICT",
      message: appErrorMessage({
        what: "لا يمكن اعتماد طلب السلفة",
        why: "حالة طلب السلفة المرتبط بالسند تغيّرت ولم تعد معتمدة للصرف",
        doThis: "ارفض السند المعلّق وتحقق من حالة طلب السلفة في الموارد البشرية",
      }),
    });
  }

  const installmentsCount = Math.max(
    1,
    Number(originatingLoanRequest?.installmentsCount ?? 1),
  );
  const isInstallmentLoan = installmentsCount > 1;
  const period = baghdadToday(receipt.createdAt).slice(0, 7);
  const currentPeriod = baghdadToday().slice(0, 7);

  if (!isInstallmentLoan) {
    if (
      request.monthlyDeduction != null &&
      !money(request.monthlyDeduction).eq(amount)
    ) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "لا يمكن اعتماد طلب السلفة",
          why: "طلب السلفة القديم يحتوي خصماً جزئياً يخالف قاعدة التسوية الكاملة في شهر الطلب",
          doThis: "ارفض الطلب وأنشئ طلباً جديداً بقيمة تسوية مساوية لمبلغ السلفة",
        }),
      });
    }
    if (period !== currentPeriod) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "لا يمكن اعتماد طلب السلفة",
          why: `انتهى شهر الطلب (${period}) دون اعتماده وصرفه`,
          doThis: "ارفض الطلب القديم وأنشئ طلباً جديداً للشهر الجاري ليعاد احتساب الاستحقاق",
        }),
      });
    }
    const capacity = await getEmployeeAdvanceCapacityTx(tx, {
      employeeId: request.employeeId,
      scopedBranchId: request.branchId,
      period,
      excludeRequestId: originatingLoanRequest
        ? Number(originatingLoanRequest.id)
        : undefined,
      lock: true,
    });
    assertAdvanceWithinCapacity(amount, capacity);
  }

  const monthlyDeduction = isInstallmentLoan
    ? round2(amount.div(installmentsCount))
    : amount;

  const result = await tx.insert(employeeAdvances).values({
    employeeId: request.employeeId,
    branchId: request.branchId,
    amount: toDbMoney(amount),
    remaining: toDbMoney(amount),
    installmentsCount,
    monthlyDeduction: toDbMoney(monthlyDeduction),
    sourceType: isInstallmentLoan ? "INSTALLMENT_LOAN" : "SALARY_ADVANCE",
    payrollPeriod: isInstallmentLoan ? null : period,
    status: "ACTIVE",
    receiptId: receipt.id,
    note: request.note,
    createdBy: receipt.createdBy!,
  });
  const advanceId = extractInsertId(result);
  if (originatingLoanRequest?.status === "APPROVED") {
    await tx
      .update(employeeLoanRequests)
      .set({
        status: "DISBURSED",
        advanceId,
        receiptId: receipt.id,
        payrollPeriod: isInstallmentLoan ? null : period,
        installmentsCount,
        monthlyDeduction: toDbMoney(monthlyDeduction),
        disbursedById: receipt.approvedBy ?? receipt.createdBy!,
        disbursedAt: new Date(),
      })
      .where(
        and(
          eq(employeeLoanRequests.id, originatingLoanRequest.id),
          eq(employeeLoanRequests.status, "APPROVED"),
        ),
      );
  }
  await recomputeDraftPayrollItemTx(tx, {
    employeeId: request.employeeId,
    period: isInstallmentLoan ? undefined : period,
  });
  return advanceId;
}

/* ─────────────────────────── إلغاء سلفة ─────────────────────────── */

/**
 * A restored balance is not an untouched balance: APPLY/REVERSE rows are an
 * immutable recovery history. Lock every recovery ledger in the same order as
 * voucher cancellation before deciding that direct cancellation is safe.
 */
async function assertNoAdvanceRecoveryHistoryTx(
  tx: Tx,
  advanceId: number,
): Promise<void> {
  const settlement = (
    await tx
      .select({ id: advanceSettlements.id })
      .from(advanceSettlements)
      .where(eq(advanceSettlements.advanceId, advanceId))
      .for("update")
      .limit(1)
  )[0];
  const repaymentAllocation = (
    await tx
      .select({ id: employeeAdvanceRepaymentAllocations.id })
      .from(employeeAdvanceRepaymentAllocations)
      .where(eq(employeeAdvanceRepaymentAllocations.advanceId, advanceId))
      .for("update")
      .limit(1)
  )[0];
  const terminationAllocation = (
    await tx
      .select({ id: terminationAdvanceAllocations.id })
      .from(terminationAdvanceAllocations)
      .where(eq(terminationAdvanceAllocations.advanceId, advanceId))
      .for("update")
      .limit(1)
  )[0];
  const historicalRecovery = (
    await tx
      .select({ id: employeeAdvanceHistoricalRecoveries.id })
      .from(employeeAdvanceHistoricalRecoveries)
      .where(eq(employeeAdvanceHistoricalRecoveries.advanceId, advanceId))
      .orderBy(asc(employeeAdvanceHistoricalRecoveries.id))
      .for("update")
      .limit(1)
  )[0];
  if (
    settlement ||
    repaymentAllocation ||
    terminationAllocation ||
    historicalRecovery
  ) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: appErrorMessage({
        what: "لا يمكن إلغاء السلفة بعد استعمالها أو تسويتها كلياً أو جزئياً",
        why: "توجد قيود استيفاء مرتبطة بالسلفة، حتى إن أُعيد رصيدها بعد العكس",
        doThis: "راجع قيود الاستيفاء المرتبطة وصحّح الالتزام عبر مسار تسوية موثّق يحفظ تاريخ الاسترداد",
      }),
    });
  }
}

/**
 * إلغاء التزام موظف غير مستعمل، بحسب مصدره:
 * - SALARY_ADVANCE: بعد عكس/رفض سند الصرف وإثبات عودة النقد فقط.
 * - OTHER_DEDUCTION بلا سند: إسقاط الاستقطاع التشغيلي وحده؛ يبقى قيد المصدر
 *   (مثل خسارة العهدة) وحالة العهدة كما هما، ولا تُنشأ حركة نقد أو مخزون.
 * - كل سجل مرتبط بسند، بصرف النظر عن تصنيفه التاريخي: يمرّ بحارس عكس/رفض
 *   السند نفسه. التصنيف الخشن لا يلغي دليلاً نقدياً صالحاً ولا يستبدله.
 *
 * ⚠️ لماذا يُشترط عكس السند أولاً (ثغرة حرجة كانت مفتوحة): إلغاء السلفة يمحو التزام
 * السداد (لا تُخصم من الرواتب بعدها)، بينما النقد خرج فعلاً من الخزينة لحظة المنح.
 * وبما أن المنح تحت العتبة يُنشئ سنداً **معتمَداً فوراً** بفاعلٍ واحد، كان بوسع مستخدمٍ
 * واحد بصلاحية hr=FULL أن يمنح نفسه ٩٩٩٬٠٠٠ ثم يلغيها فيبقى النقد بلا دَينٍ ولا أثر.
 * كان التنبيه نصّياً فقط (voucherNotice) ولا شيء يفرضه.
 *
 * الآن: عكس السند يُنفَّذ من شاشة السندات (حيث فصل المهام مفروض)، ثم تُلغى السلفة.
 * الترتيب مقصود — النقد يعود أولاً، والالتزام يسقط بعده، فلا نافذة يسقط فيها الالتزام وحده.
 */
export async function cancelAdvance(input: { advanceId: number; reason?: string | null }, actor: Actor) {
  return withTx(async (tx) => {
    await assertOperationAuthorityTx(
      tx,
      actor,
      "payroll.advanceCancel",
      currentHrWriteAllowed,
    );
    const verifiedActor = await resolveSelfDealingActorTx(tx, actor);
    const scopedCondition = canCrossBranches(actor)
      ? eq(employeeAdvances.id, input.advanceId)
      : and(
          eq(employeeAdvances.id, input.advanceId),
          eq(employeeAdvances.branchId, actor.branchId),
        );
    const [advPreview] = await tx
      .select({ employeeId: employeeAdvances.employeeId })
      .from(employeeAdvances)
      .where(scopedCondition)
      .limit(1);
    if (!advPreview)
      throw new TRPCError({ code: "NOT_FOUND", message: "السلفة غير موجودة" });
    const [advEmployee] = await tx
      .select({ userId: employees.userId })
      .from(employees)
      .where(eq(employees.id, Number(advPreview.employeeId)))
      .for("update")
      .limit(1);
    await prelockDraftPayrollRunsForEmployeeTx(tx, Number(advPreview.employeeId));
    const [adv] = await tx
      .select()
      .from(employeeAdvances)
      .where(scopedCondition)
      .for("update")
      .limit(1);
    if (!adv)
      throw new TRPCError({ code: "NOT_FOUND", message: "السلفة غير موجودة" });
    assertNotSelfBeneficiary(verifiedActor, advEmployee?.userId, {
      what: "غير مصرّح بإلغاء أو إعفاء سلفتك بنفسك",
      why: "مبدأ فصل المهام ومنع التضارب الذاتي يحظر إسقاط ذمة أو سلفة مسجّلة على حسابك الشخصي لغير المالك النشط",
      doThis: "اطلب من مالك النظام أو مسؤول مخوّل آخر مراجعة الذمة وتنفيذ المعالجة",
    });
    if (adv.status !== "ACTIVE")
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "تُلغى السلف النشطة فقط",
      });
    if (!money(adv.remaining).eq(money(adv.amount))) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message:
          "لا تُلغى سلفة خُصم منها فعلاً — بقيّتها تُخصم من الرواتب القادمة حتى التسوية",
      });
    }
    await assertNoAdvanceRecoveryHistoryTx(tx, Number(adv.id));

    const isNoncashWaiver =
      adv.sourceType === "OTHER_DEDUCTION" && adv.receiptId == null;
    const reason = input.reason?.trim();
    let voucherNotice =
      "أُلغي الاستقطاع غير النقدي بلا حركة نقد أو مخزون؛ بقي أثر المصدر محفوظاً وبُرّئت ذمة الموظف بقيد تسوية مقابل.";
    if (isNoncashWaiver) {
      const trimmedNote = (adv.note ?? "").trim();
      const waiverAmount = money(adv.remaining);
      const linkedSourceEntry =
        adv.sourceEntryId != null
          ? (
              await tx
                .select({
                  id: accountingEntries.id,
                  dedupeKey: accountingEntries.dedupeKey,
                  postingProfile: accountingEntries.postingProfile,
                })
                .from(accountingEntries)
                .where(eq(accountingEntries.id, Number(adv.sourceEntryId)))
                .for("update")
                .limit(1)
            )[0] ?? null
          : null;

      if (adv.sourceEntryId != null && !linkedSourceEntry) {
        throw new TRPCError({
          code: "CONFLICT",
          message: appErrorMessage({
            what: "تعذّر إلغاء الاستقطاع غير النقدي",
            why: `القيد المحاسبي المصدري (#${adv.sourceEntryId}) المرتبط بالذمة مفقود`,
            doThis: "نفّذ مطابقة مالية مع المحاسب قبل إسقاط الذمة",
          }),
        });
      }

      const custodyMatch =
        /^استقطاع تعويض عهدة (?:تالفة|مفقودة): [\s\S]* \(#(\d+)\)$/.exec(
          trimmedNote,
        );
      const isCustodyBySource =
        linkedSourceEntry?.dedupeKey?.startsWith("CUSTODY_LOSS:") ?? false;
      const isExpiredRecoveryBySource =
        linkedSourceEntry?.dedupeKey?.startsWith("EXPIRED_ADVANCE_RECOVERY:") ??
        false;
      const isCommissionClawbackBySource =
        (linkedSourceEntry?.dedupeKey?.startsWith("COMMISSION_CLAWBACK:") ??
          false) ||
        trimmedNote.includes("COMMISSION_CLAWBACK");
      const isPayrollReceivableBySource =
        !isCommissionClawbackBySource &&
        linkedSourceEntry != null &&
        ((linkedSourceEntry.dedupeKey?.startsWith("PAYROLL:ACCRUAL-REV:") ??
          false) ||
          linkedSourceEntry.postingProfile ===
            "ADJUST_PAYROLL_ACCRUAL_REVERSAL");

      if (isCustodyBySource || (adv.sourceEntryId == null && custodyMatch)) {
        assertOwnerOnly(verifiedActor, {
          what: "إعفاء تعويض العهدة محصور بمالك النظام النشط",
          why: "إسقاط ذمة تعويض عهدة تالفة أو مفقودة يعكس قيد إيراد التعويض في الدفتر ويتطلب صلاحية المالك النشط حصراً",
          doThis: "اطلب من مالك النظام النشط مراجعة سبب الإعفاء وتنفيذ المعالجة",
        });
        const custodyId = isCustodyBySource
          ? Number(linkedSourceEntry!.dedupeKey!.split(":")[1])
          : Number(custodyMatch![1]);
        const sourceEntry =
          linkedSourceEntry ??
          (
            await tx
              .select({
                id: accountingEntries.id,
                dedupeKey: accountingEntries.dedupeKey,
                postingProfile: accountingEntries.postingProfile,
              })
              .from(accountingEntries)
              .where(eq(accountingEntries.dedupeKey, `CUSTODY_LOSS:${custodyId}`))
              .for("update")
              .limit(1)
          )[0];
        if (!sourceEntry || sourceEntry.postingProfile === "ADJUST_INVENTORY_LOSS") {
          throw new TRPCError({
            code: "CONFLICT",
            message: appErrorMessage({
              what: "تعذّر إلغاء تعويض العهدة",
              why: !sourceEntry
                ? `قيد إثبات العهدة المصدري (#${custodyId}) مفقود`
                : "قيد العهدة المصدري مرتبط بخسارة مخزون فعلية ولا يقبل الإعفاء الصامت بلا تسوية مخزنية",
              doThis: "راجع قيد العهدة الأصلي مع المحاسب قبل إسقاط الذمة",
            }),
          });
        }
        if (waiverAmount.gt(0)) {
          const postingSourceComponents = {
            roleDebits: { OTHER_REVENUE: waiverAmount },
            roleCredits: { EMPLOYEE_ADVANCES: waiverAmount },
          };
          const postingIntent = createPostingIntent(
            "ADJUST_CUSTODY_RECOVERY_REVERSAL",
            "ADJUST",
            [
              debitLine("OTHER_REVENUE", waiverAmount),
              creditLine("EMPLOYEE_ADVANCES", waiverAmount),
            ],
            postingSourceComponents,
          );
          await postEntry(tx, {
            entryType: "ADJUST",
            branchId: Number(adv.branchId),
            dedupeKey: `CUSTODY_LOSS_WAIVER:${adv.id}`,
            amount: waiverAmount,
            notes: `إعفاء تعويض عهدة (#${custodyId}) — إلغاء استقطاع #${adv.id}${reason ? `: ${reason}` : ""}`.slice(
              0,
              255,
            ),
            createdBy: actor.userId,
            postingIntent,
            postingSourceComponents,
          });
        }
      } else {
        const expiredRecoveryMatch = /\(طلب #(\d+)\)/.exec(trimmedNote);
        if (
          isExpiredRecoveryBySource ||
          (adv.sourceEntryId == null && expiredRecoveryMatch)
        ) {
          assertOwnerOnly(verifiedActor, {
            what: "إعفاء ذمة السلفة المنتهية محصور بمالك النظام النشط",
            why: "إسقاط ذمة سلفة منتهية مستردة يعكس قيد التسوية المحاسبي ويتطلب صلاحية المالك النشط حصراً",
            doThis: "اطلب من مالك النظام النشط مراجعة المستند وتنفيذ الإعفاء",
          });
          const loanReqId = isExpiredRecoveryBySource
            ? Number(linkedSourceEntry!.dedupeKey!.split(":")[1])
            : Number(expiredRecoveryMatch![1]);
          const sourceEntry =
            linkedSourceEntry ??
            (
              await tx
                .select({
                  id: accountingEntries.id,
                  dedupeKey: accountingEntries.dedupeKey,
                  postingProfile: accountingEntries.postingProfile,
                })
                .from(accountingEntries)
                .where(
                  eq(
                    accountingEntries.dedupeKey,
                    `EXPIRED_ADVANCE_RECOVERY:${loanReqId}`,
                  ),
                )
                .for("update")
                .limit(1)
            )[0];
          if (!sourceEntry) {
            throw new TRPCError({
              code: "CONFLICT",
              message: appErrorMessage({
                what: "تعذّر إلغاء تسوية السلفة المنتهية",
                why: `قيد إثبات ذمة السلفة المنتهية (طلب #${loanReqId}) مفقود`,
                doThis: "راجع قيد الاسترداد الأصلي مع المحاسب قبل إسقاط الذمة",
              }),
            });
          }
          if (waiverAmount.gt(0)) {
            const postingSourceComponents = {
              roleDebits: { OTHER_REVENUE: waiverAmount },
              roleCredits: { EMPLOYEE_ADVANCES: waiverAmount },
            };
            const postingIntent = createPostingIntent(
              "ADJUST_CUSTODY_RECOVERY_REVERSAL",
              "ADJUST",
              [
                debitLine("OTHER_REVENUE", waiverAmount),
                creditLine("EMPLOYEE_ADVANCES", waiverAmount),
              ],
              postingSourceComponents,
            );
            await postEntry(tx, {
              entryType: "ADJUST",
              branchId: Number(adv.branchId),
              dedupeKey: `EXPIRED_ADVANCE_RECOVERY_WAIVER:${adv.id}`,
              amount: waiverAmount,
              notes: `إلغاء تسوية سلفة منتهية (طلب #${loanReqId}) — إعفاء استقطاع #${adv.id}${reason ? `: ${reason}` : ""}`.slice(
                0,
                255,
              ),
              createdBy: actor.userId,
              postingIntent,
              postingSourceComponents,
            });
          }
        } else if (isCommissionClawbackBySource) {
          assertOwnerOnly(verifiedActor, {
            what: "إعفاء استرداد العمولة محصور بمالك النظام النشط",
            why: "إسقاط ذمة استرداد عمولة مبيعات مرتجعة يعكس قيد تخفيض الأجور المحاسبي ويتطلب صلاحية المالك النشط حصراً",
            doThis: "اطلب من مالك النظام النشط مراجعة سبب الإعفاء وتنفيذه",
          });
          if (waiverAmount.gt(0)) {
            const postingSourceComponents = {
              roleDebits: { SALARIES: waiverAmount },
              roleCredits: { EMPLOYEE_ADVANCES: waiverAmount },
            };
            const postingIntent = createPostingIntent(
              "ADJUST_PAYROLL_ACCRUAL",
              "ADJUST",
              [
                debitLine("SALARIES", waiverAmount),
                creditLine("EMPLOYEE_ADVANCES", waiverAmount),
              ],
              postingSourceComponents,
            );
            await postEntry(tx, {
              entryType: "ADJUST",
              branchId: Number(adv.branchId),
              dedupeKey: `COMMISSION_CLAWBACK_WAIVER:${adv.id}`,
              amount: waiverAmount,
              notes:
                `إعفاء استرداد عمولة مبيعات مرتجعة — إلغاء استقطاع #${adv.id}${reason ? `: ${reason}` : ""}`.slice(
                  0,
                  255,
                ),
              createdBy: actor.userId,
              postingIntent,
              postingSourceComponents,
            });
          }
          voucherNotice =
            "أُعفيت ذمة استرداد العمولة بقيد محاسبي متوازن وبُرّئت ذمة الموظف.";
        } else {
          const payrollRecoveryMatch =
            /^ذمة استرداد راتب مدفوع — مسيّر \d{4}-\d{2} \((?:#(\d+) \/ )?بند #(\d+)\)/.exec(
              trimmedNote,
            );
          if (!isPayrollReceivableBySource && !payrollRecoveryMatch) {
            throw new TRPCError({
              code: "CONFLICT",
              message: appErrorMessage({
                what: "تعذّر إلغاء الاستقطاع غير النقدي",
                why: "مصدر الاستقطاع المحاسبي غير موثّق أو غير مدعوم للإلغاء المباشر",
                doThis: "راجع مصدر الذمة مع المحاسب لتسويتها بقيد موازن",
              }),
            });
          }
          const ownerCheck = await resolveApprovalActor(tx, actor, {
            current: false,
          });
          if (!ownerCheck.isOwner) {
            throw new TRPCError({
              code: "FORBIDDEN",
              message: appErrorMessage({
                what: "إلغاء ذمة استرداد الراتب المدفوع محصور بمالك النظام النشط",
                why: "إسقاط ذمة ناتجة عن تحويل راتب مدفوع يترتب عليه أثر محاسبي مباشر يتطلب صلاحية المالك",
                doThis: "اطلب من مالك النظام تنفيذ هذه المعالجة",
              }),
            });
          }
          const sourceKeySegments =
            linkedSourceEntry?.dedupeKey?.split(":") ?? [];
          const matchedRunId = isPayrollReceivableBySource
            ? Number(sourceKeySegments[2] ?? 0) || null
            : payrollRecoveryMatch?.[1]
              ? Number(payrollRecoveryMatch[1])
              : null;
          const matchedItemId = isPayrollReceivableBySource
            ? Number(sourceKeySegments.at(-1) ?? 0)
            : Number(payrollRecoveryMatch![2]);
          const sourcePattern =
            matchedRunId != null
              ? `PAYROLL:ACCRUAL-REV:${matchedRunId}:%:${matchedItemId}`
              : `PAYROLL:ACCRUAL-REV:%:${matchedItemId}`;
          const [sourceEvent] = await tx
            .select({
              id: payrollAccountingEvents.id,
              accountingEntryId: payrollAccountingEvents.accountingEntryId,
              sourceKey: payrollAccountingEvents.sourceKey,
            })
            .from(payrollAccountingEvents)
            .where(
              and(
                eq(payrollAccountingEvents.eventKind, "ACCRUAL_REVERSAL"),
                linkedSourceEntry != null
                  ? eq(
                      payrollAccountingEvents.accountingEntryId,
                      Number(linkedSourceEntry.id),
                    )
                  : undefined,
                matchedRunId != null
                  ? eq(payrollAccountingEvents.runId, matchedRunId)
                  : undefined,
                like(payrollAccountingEvents.sourceKey, sourcePattern),
              ),
            )
            .for("update")
            .limit(1);
          if (!sourceEvent) {
            throw new TRPCError({
              code: "CONFLICT",
              message: appErrorMessage({
                what: "تعذّر إلغاء ذمة استرداد الراتب المدفوع",
                why: `قيد عكس استحقاق البند #${matchedItemId} المرتبط بالذمة مفقود`,
                doThis: "نفّذ مطابقة مالية مع المحاسب قبل إسقاط الذمة",
              }),
            });
          }
          if (waiverAmount.gt(0)) {
            const postingSourceComponents = {
              roleDebits: { SALARIES: waiverAmount },
              roleCredits: { EMPLOYEE_ADVANCES: waiverAmount },
            };
            const postingIntent = createPostingIntent(
              "ADJUST_PAYROLL_ACCRUAL",
              "ADJUST",
              [
                debitLine("SALARIES", waiverAmount),
                creditLine("EMPLOYEE_ADVANCES", waiverAmount),
              ],
              postingSourceComponents,
            );
            await postEntry(tx, {
              entryType: "ADJUST",
              branchId: Number(adv.branchId),
              dedupeKey: `PAYROLL_RECEIVABLE_WAIVER:${adv.id}`,
              amount: waiverAmount,
              notes: `إلغاء ذمة استرداد راتب مدفوع (بند #${matchedItemId}) — إلغاء استقطاع #${adv.id}${reason ? `: ${reason}` : ""}`.slice(
                0,
                255,
              ),
              createdBy: actor.userId,
              postingIntent,
              postingSourceComponents,
            });
          }
          voucherNotice =
            "أُلغيت ذمة استرداد الراتب المدفوع بقيد تسوية محاسبي متوازن؛ بقي أثر عكس الراتب محفوظاً وبُرّئت ذمة الموظف.";
        }
      }
    } else {
      if (adv.receiptId == null) {
        throw new TRPCError({
          code: "CONFLICT",
          message: appErrorMessage({
            what: "لا يمكن إلغاء السلفة",
            why: "رابط سند الصرف مفقود، لذلك لا يمكن إثبات عودة النقد",
            doThis: "نفّذ مطابقة مالية لسند الصرف قبل إعادة الإلغاء",
          }),
        });
      }
      const [rc] = await tx
        .select({
          status: receipts.status,
          voucherNumber: receipts.voucherNumber,
          approvalStatus: receipts.approvalStatus,
          referenceNumber: receipts.referenceNumber,
        })
        .from(receipts)
        .where(eq(receipts.id, Number(adv.receiptId)))
        .for("update")
        .limit(1);
      // REVERSED = عُكس السند وعاد النقد. REJECTED = لم يُصرف أصلاً. ما عداهما ⇒ النقد بالخارج.
      if (!rc) {
        throw new TRPCError({
          code: "CONFLICT",
          message: appErrorMessage({
            what: "لا يمكن إلغاء السلفة",
            why: "سند الصرف المرتبط غير موجود",
            doThis: "نفّذ مطابقة مالية للسلفة وسندها قبل إعادة الإلغاء",
          }),
        });
      }
      if (
        adv.sourceType === "OTHER_DEDUCTION" &&
        rc.voucherNumber == null &&
        (rc.referenceNumber?.startsWith("SV-") ||
          rc.referenceNumber?.startsWith("CV-"))
      ) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: appErrorMessage({
            what: "لا تُلغى ذمة عجز الصندوق أو العهدة عبر الإلغاء العام للسلفة",
            why: `هذه الذمة مرتبطة بإيصال عجز نظامي (${rc.referenceNumber}) خرج به النقد فعلياً من العهدة ولا يملك سنداً قابلاً للعكس`,
            doThis: "استخدم إجراء «إعفاء ذمة العجز (للمالك)» لتسوية الذمة بقيد خسائر عجز متوازن مع بقاء إيصال العجز محفوظاً للتدقيق",
          }),
        });
      }
      const cashReturned =
        rc.status === "REVERSED" || rc.approvalStatus === "REJECTED";
      if (!cashReturned) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: `لا تُلغى السلفة وسند صرفها ما زال سارياً — النقد خرج من الخزينة، وإلغاء السلفة وحده يمحو التزام السداد. ألغِ السند ${rc.voucherNumber ?? ""} من شاشة السندات أولاً (يمرّ بفصل المهام) ثم أعد الإلغاء.`.trim(),
        });
      }
      voucherNotice =
        "أُلغيت السلفة بعد عكس سند صرفها — لا نقد خارج الخزينة بلا التزام.";
    }
    const cancellationNote =
      isNoncashWaiver
        ? reason
          ? `إلغاء استقطاع غير نقدي: ${reason}`
          : "أُلغي الاستقطاع غير النقدي"
        : reason
          ? `إلغاء: ${reason}`
          : "أُلغيت";
    const note = [adv.note, cancellationNote]
      .filter(Boolean)
      .join(" — ")
      .slice(0, 255);
    const [cancelled] = await tx
      .update(employeeAdvances)
      .set({
        status: "CANCELLED",
        remaining: "0.00",
        cancelledAt: new Date(),
        note,
      })
      .where(
        and(
          scopedCondition,
          eq(employeeAdvances.status, "ACTIVE"),
          eq(employeeAdvances.remaining, adv.remaining),
        ),
      );
    if (cancelled.affectedRows !== 1) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "لم يكتمل إلغاء السلفة",
          why: "تغيّرت السلفة أثناء الإلغاء",
          doThis: "حدّث الصفحة وأعد مطابقة الرصيد وسند الصرف",
        }),
      });
    }
    await recomputeDraftPayrollItemTx(tx, {
      employeeId: Number(adv.employeeId),
      employeeAlreadyLocked: true,
    });
    return {
      id: input.advanceId,
      status: "CANCELLED" as const,
      receiptId: adv.receiptId != null ? Number(adv.receiptId) : null,
      voucherNotice,
    };
  });
}

/**
 * إعفاء محكوم بصلاحية المالك النشط لذمة عجز وردية (SV-*) أو عجز عهدة نقدية (CV-*):
 *   - يبقي إيصال عجز النقد المادي (SV-* / CV-*) محفوظاً بلا تعديل لأن النقد فُقد فعلياً.
 *   - يرحّل قيداً متوازناً (Dr LOSSES / Cr EMPLOYEE_ADVANCES) بقيمة المتبقي غير المستقطع.
 *   - يعلّم ذمة الموظف CANCELLED مع سجل تدقيق كامل ويحافظ على مطابقة reconcileEmployeeAdvances = 0.
 */
export async function waiveSystemShortageAdvance(
  input: { advanceId: number; reason: string },
  actor: Actor,
) {
  const reason = input.reason?.trim() ?? "";
  if (reason.length < 5) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "سبب إعفاء ذمة العجز مطلوب",
        why: "إسقاط ذمة عجز وردية أو عهدة نقدية يحمّل المبلغ على حساب الخسائر ويتطلب سبباً موثقاً (5 أحرف على الأقل)",
        doThis: "اكتب سبب الإعفاء بوضوح ثم أعد المحاولة",
      }),
    });
  }
  return withTx(async (tx) => {
    await assertOperationAuthorityTx(
      tx,
      actor,
      "payroll.advanceWaiveShortage",
      currentHrWriteAllowed,
    );
    const verifiedActor = await resolveSelfDealingActorTx(tx, actor, {
      lockShare: false,
    });
    assertOwnerOnly(verifiedActor, {
      what: "إعفاء ذمة عجز الوردية أو العهدة محصور بمالك النظام النشط",
      why: "تحويل ذمة عجز نقدي من الموظف إلى خسائر المنشأة قرار مالي سيادي يتطلب صلاحية المالك النشط حصراً",
      doThis: "اطلب من مالك النظام النشط مراجعة الحالة وتنفيذ الإعفاء",
    });

    const [advPreview] = await tx
      .select({ employeeId: employeeAdvances.employeeId })
      .from(employeeAdvances)
      .where(eq(employeeAdvances.id, input.advanceId))
      .limit(1);
    if (!advPreview) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "سجل ذمة العجز غير موجود",
          why: `لم يُعثر على سجل الاستقطاع #${input.advanceId}`,
          doThis: "حدّث جدول السلف وتحقق من السجل المطلوب",
        }),
      });
    }
    await tx
      .select({ id: employees.id })
      .from(employees)
      .where(eq(employees.id, Number(advPreview.employeeId)))
      .for("update")
      .limit(1);
    await prelockDraftPayrollRunsForEmployeeTx(
      tx,
      Number(advPreview.employeeId),
    );

    const [adv] = await tx
      .select()
      .from(employeeAdvances)
      .where(eq(employeeAdvances.id, input.advanceId))
      .for("update")
      .limit(1);
    if (!adv) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "سجل ذمة العجز غير موجود",
          why: `لم يُعثر على سجل الاستقطاع #${input.advanceId}`,
          doThis: "حدّث جدول السلف وتحقق من السجل المطلوب",
        }),
      });
    }
    if (adv.status !== "ACTIVE") {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "لا يمكن إعفاء ذمة غير نشطة",
          why: `حالة السجل الحالية هي ${adv.status} وليست نشطة`,
          doThis: "يُسمح بالإعفاء لذمم العجز النشطة ذات الرصيد المتبقي فقط",
        }),
      });
    }
    if (adv.sourceType !== "OTHER_DEDUCTION" || adv.receiptId == null) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "هذا السجل ليس ذمة عجز نظامية قابلة للإعفاء",
          why: "مسار إعفاء العجز محصور بذمم عجز الورديات (SV-*) وعجوزات العهد النقدية (CV-*) فقط",
          doThis: "استخدم مسار الإلغاء أو السداد المعتاد لبقية أنواع السلف والاستقطاعات",
        }),
      });
    }

    const [rc] = await tx
      .select({
        id: receipts.id,
        voucherNumber: receipts.voucherNumber,
        referenceNumber: receipts.referenceNumber,
        status: receipts.status,
      })
      .from(receipts)
      .where(eq(receipts.id, Number(adv.receiptId)))
      .for("update")
      .limit(1);
    const ref = rc?.referenceNumber ?? "";
    const isSystemShortage =
      rc != null &&
      rc.voucherNumber == null &&
      (ref.startsWith("SV-") || ref.startsWith("CV-"));
    if (!isSystemShortage) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "الإيصال المرتبط ليس إيصال عجز نظامي (SV-* أو CV-*)",
          why: `المرجع المرتبط (${ref || "غير محدد"}) لا يطابق نمط إيصالات عجز الوردية أو عجز العهدة`,
          doThis: "راجع السند المرتبط من شاشة السندات أو استخدم مسار الإلغاء القياسي",
        }),
      });
    }

    const waiverAmount = money(adv.remaining);
    if (waiverAmount.lte(0)) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "لا يوجد رصيد متبقٍ لإعفائه على ذمة العجز",
          why: "المبلغ المتبقي على الذمة يساوي صفراً بالفعل",
          doThis: "حدّث الشاشة؛ الذمة مسوّاة بالكامل",
        }),
      });
    }

    const [pendingRepayment] = await tx
      .select({ id: employeeAdvanceRepaymentRequests.id })
      .from(employeeAdvanceRepaymentRequests)
      .where(
        and(
          eq(employeeAdvanceRepaymentRequests.employeeId, Number(adv.employeeId)),
          eq(employeeAdvanceRepaymentRequests.status, "PENDING"),
        ),
      )
      .for("update")
      .limit(1);
    if (pendingRepayment) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "يوجد طلب سداد سلفة معلّق لهذا الموظف",
          why: `طلب السداد #${pendingRepayment.id} ما زال معلّقاً وقد يخصّص على هذه الذمة عند اعتماده`,
          doThis: "احسم طلب السداد المعلّق (اعتماداً أو رفضاً) أولاً ثم أعد تنفيذ إعفاء ذمة العجز",
        }),
      });
    }

    await assertPeriodOpen(tx, new Date());

    const baseDedupeKey = `SHORTAGE_ADVANCE_WAIVER:${adv.id}`;
    const existingWaivers = await tx
      .select({ id: accountingEntries.id })
      .from(accountingEntries)
      .where(like(accountingEntries.dedupeKey, `${baseDedupeKey}%`));
    const waiverDedupeKey =
      existingWaivers.length === 0
        ? baseDedupeKey
        : `${baseDedupeKey}:${existingWaivers.length + 1}`;

    const postingSourceComponents = {
      roleDebits: { LOSSES: waiverAmount },
      roleCredits: { EMPLOYEE_ADVANCES: waiverAmount },
    };
    const postingIntent = createPostingIntent(
      "ADJUST_SHORTAGE_ADVANCE_WAIVER",
      "ADJUST",
      [
        debitLine("LOSSES", waiverAmount),
        creditLine("EMPLOYEE_ADVANCES", waiverAmount),
      ],
      postingSourceComponents,
    );
    await postEntry(tx, {
      entryType: "ADJUST",
      branchId: Number(adv.branchId),
      dedupeKey: waiverDedupeKey,
      amount: waiverAmount,
      cost: waiverAmount,
      profit: waiverAmount.negated(),
      notes: `إعفاء مالك لذمة عجز (${ref}) — استقطاع #${adv.id}: ${reason}`.slice(
        0,
        255,
      ),
      createdBy: actor.userId,
      postingIntent,
      postingSourceComponents,
    });

    const waiverNote = [adv.note, `إعفاء مالك للعجز (${ref}): ${reason}`]
      .filter(Boolean)
      .join(" — ")
      .slice(0, 255);
    const [updated] = await tx
      .update(employeeAdvances)
      .set({
        status: "CANCELLED",
        remaining: "0.00",
        cancelledAt: new Date(),
        note: waiverNote,
      })
      .where(
        and(
          eq(employeeAdvances.id, Number(adv.id)),
          eq(employeeAdvances.status, "ACTIVE"),
          eq(employeeAdvances.remaining, adv.remaining),
        ),
      );
    if (updated.affectedRows !== 1) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "لم يكتمل إعفاء ذمة العجز",
          why: "تغيّرت حالة الذمة أو رصيدها المتبقي أثناء المعالجة",
          doThis: "حدّث الشاشة وتحقق من رصيد الذمة قبل إعادة المحاولة",
        }),
      });
    }

    await recomputeDraftPayrollItemTx(tx, {
      employeeId: Number(adv.employeeId),
      employeeAlreadyLocked: true,
    });

    await logAuditTx(
      tx,
      { userId: actor.userId, branchId: Number(adv.branchId) },
      {
        action: "payroll.advance.waiveShortage",
        entityType: "employeeAdvance",
        entityId: Number(adv.id),
        branchId: Number(adv.branchId),
        oldValue: {
          status: adv.status,
          amount: adv.amount,
          remaining: adv.remaining,
          receiptId: adv.receiptId,
          sourceReference: ref,
        },
        newValue: {
          status: "CANCELLED",
          waivedAmount: toDbMoney(waiverAmount),
          sourceReference: ref,
          reason,
        },
      },
    );

    return {
      id: Number(adv.id),
      status: "CANCELLED" as const,
      sourceReference: ref,
      waivedAmount: toDbMoney(waiverAmount),
      receiptId: Number(adv.receiptId),
      notice: `تم إعفاء ذمة العجز (${ref}) بمبلغ ${toDbMoney(waiverAmount)} د.ع بقيد خسائر متوازن مع بقاء إيصال العجز محفوظاً.`,
    };
  });
}

/* ─────────────────────────── اقتراح استقطاعات الشهر ─────────────────────────── */

export interface SuggestedDeduction {
  advanceId: number;
  suggested: Decimal;
}

export function advanceWaterfallPriority(
  sourceType:
    | "SALARY_ADVANCE"
    | "INSTALLMENT_LOAN"
    | "OTHER_DEDUCTION"
    | "LEGACY_UNCLASSIFIED"
    | string,
): number {
  switch (sourceType) {
    case "SALARY_ADVANCE":
      return 1;
    case "INSTALLMENT_LOAN":
      return 2;
    case "OTHER_DEDUCTION":
      return 3;
    default:
      return 99;
  }
}

/**
 * يحسب القسط الشهري المستحق على سلفة نشطة لشهر مسيّر محدّد وفق شلال الاستقطاع:
 * - SALARY_ADVANCE: ١٠٠٪ من المتبقّي لشهرها المطابق فقط.
 * - INSTALLMENT_LOAN: يتخطّى deferredForPeriod === payrollPeriod والفترات المستقبلية،
 *   ويستوعب فتات التقريب في القسط الأخير (مثل ١٠٠٬٠٠٠ ÷ ٣ => ٣٣٬٣٣٣٫٣٣، ٣٣٬٣٣٣٫٣٣، ٣٣٬٣٣٣٫٣٤).
 * - OTHER_DEDUCTION: min(monthlyDeduction ?? remaining, remaining) مع استبعاد LEGACY_UNCLASSIFIED.
 */
export function computeDueAdvanceAmountForPeriod(
  adv: {
    sourceType: string;
    remaining: string | number | Decimal;
    monthlyDeduction?: string | number | Decimal | null;
    installmentsCount?: number | null;
    payrollPeriod?: string | null;
    deferredForPeriod?: string | null;
  },
  payrollPeriod?: string,
): Decimal {
  const remaining = round2(money(adv.remaining));
  if (remaining.lte(0)) return new Decimal(0);
  if (adv.sourceType === "LEGACY_UNCLASSIFIED") return new Decimal(0);

  if (adv.sourceType === "SALARY_ADVANCE") {
    if (payrollPeriod != null && adv.payrollPeriod !== payrollPeriod) {
      return new Decimal(0);
    }
    return remaining;
  }

  if (adv.sourceType === "INSTALLMENT_LOAN") {
    if (
      payrollPeriod != null &&
      adv.deferredForPeriod != null &&
      adv.deferredForPeriod === payrollPeriod
    ) {
      return new Decimal(0);
    }
    if (
      payrollPeriod != null &&
      adv.payrollPeriod != null &&
      adv.payrollPeriod > payrollPeriod
    ) {
      return new Decimal(0);
    }
    const count = Math.max(1, Number(adv.installmentsCount ?? 1));
    if (count <= 1 || adv.monthlyDeduction == null) {
      return remaining;
    }
    const monthly = round2(money(adv.monthlyDeduction));
    if (monthly.lte(0) || remaining.lte(monthly)) {
      return remaining;
    }
    const dustCeiling = monthly.gt("2.00")
      ? Decimal.min(
          monthly.div(2),
          Decimal.max("1.00", new Decimal(count).times("0.01")),
        )
      : Decimal.min(monthly.div(2), new Decimal(count).times("0.01"));
    const remainderAfterMonthly = round2(remaining.minus(monthly));
    if (remainderAfterMonthly.lte(dustCeiling)) {
      return remaining;
    }
    return monthly;
  }

  if (adv.sourceType === "OTHER_DEDUCTION") {
    if (
      payrollPeriod != null &&
      adv.payrollPeriod != null &&
      adv.payrollPeriod > payrollPeriod
    ) {
      return new Decimal(0);
    }
    const monthly =
      adv.monthlyDeduction != null
        ? round2(money(adv.monthlyDeduction))
        : remaining;
    if (monthly.lte(0)) return new Decimal(0);
    return round2(Decimal.min(monthly, remaining));
  }

  return new Decimal(0);
}

/**
 * حارس عدم استقطاع السلف والقروض قبل اعتماد وصرف سند الصرف فعلياً:
 * يمنع استقطاع أي قسط لسلفة أو قرض ما زال سنده بحالة غير معتمدة/مكتملة (PENDING_APPROVAL / PENDING / REJECTED / REVERSED)
 * أو ما زال طلب القرض المرتبط به غير مصروف (status !== 'DISBURSED').
 */
export async function filterDisbursedActiveAdvancesTx<
  T extends { id: number; receiptId?: number | null },
>(
  runner: DB | Tx,
  advances: T[],
  options?: { lockCurrent?: boolean },
): Promise<T[]> {
  if (advances.length === 0) return [];
  const advanceIds = advances.map((a) => Number(a.id));
  const linkedLoansQuery = runner
    .select({
      advanceId: employeeLoanRequests.advanceId,
      status: employeeLoanRequests.status,
      receiptId: employeeLoanRequests.receiptId,
    })
    .from(employeeLoanRequests)
    .where(inArray(employeeLoanRequests.advanceId, advanceIds))
    .orderBy(asc(employeeLoanRequests.id));
  const linkedLoans = options?.lockCurrent
    ? await linkedLoansQuery.for("share")
    : await linkedLoansQuery;

  const loanByAdvanceId = new Map<
    number,
    { status: string; receiptId: number | null }
  >();
  for (const lr of linkedLoans) {
    if (lr.advanceId != null) {
      loanByAdvanceId.set(Number(lr.advanceId), {
        status: String(lr.status),
        receiptId: lr.receiptId != null ? Number(lr.receiptId) : null,
      });
    }
  }

  const receiptIdSet = new Set<number>();
  for (const adv of advances) {
    if (adv.receiptId != null && Number(adv.receiptId) > 0) {
      receiptIdSet.add(Number(adv.receiptId));
    }
  }
  for (const lr of linkedLoans) {
    if (lr.receiptId != null && Number(lr.receiptId) > 0) {
      receiptIdSet.add(Number(lr.receiptId));
    }
  }

  const receiptStatusById = new Map<
    number,
    { status: string; approvalStatus: string }
  >();
  if (receiptIdSet.size > 0) {
    const recRowsQuery = runner
      .select({
        id: receipts.id,
        status: receipts.status,
        approvalStatus: receipts.approvalStatus,
      })
      .from(receipts)
      .where(inArray(receipts.id, Array.from(receiptIdSet)))
      .orderBy(asc(receipts.id));
    const recRows = options?.lockCurrent
      ? await recRowsQuery.for("share")
      : await recRowsQuery;
    for (const r of recRows) {
      receiptStatusById.set(Number(r.id), {
        status: String(r.status),
        approvalStatus: String(r.approvalStatus),
      });
    }
  }

  const isReceiptDisbursedAndApproved = (rid: number): boolean => {
    const rec = receiptStatusById.get(rid);
    return (
      rec != null &&
      rec.approvalStatus === "APPROVED" &&
      rec.status === "COMPLETED"
    );
  };

  return advances.filter((adv) => {
    const advId = Number(adv.id);
    if (adv.receiptId != null && Number(adv.receiptId) > 0) {
      if (!isReceiptDisbursedAndApproved(Number(adv.receiptId))) return false;
    }
    const linkedLoan = loanByAdvanceId.get(advId);
    if (linkedLoan) {
      if (linkedLoan.status !== "DISBURSED") return false;
      if (
        linkedLoan.receiptId != null &&
        !isReceiptDisbursedAndApproved(linkedLoan.receiptId)
      ) {
        return false;
      }
    }
    return true;
  });
}

/**
 * اقتراح استقطاع الشهر لكل موظف من السلف المؤهلة وحدها:
 * SALARY_ADVANCE لشهر المسيّر، INSTALLMENT_LOAN غير المؤجّل لهذا الشهر (شاملاً فتات التقريب الأخير)،
 * وOTHER_DEDUCTION بقسطه المخزن. الديون LEGACY_UNCLASSIFIED تبقى خارج الراتب حتى تُطابق بمصدر موثّق.
 * يُستدعى داخل معاملة توليد المسيّر ومزامنة المسودة قبل الاعتماد.
 */
export async function suggestDeductionsTx(
  tx: Tx,
  employeeIds: number[],
  payrollPeriod?: string,
  options: { lockCurrent?: boolean } = {},
): Promise<Map<number, SuggestedDeduction>> {
  const out = new Map<number, SuggestedDeduction>();
  const scopedEmployeeIds = Array.from(new Set(employeeIds.map(Number))).sort(
    (left, right) => left - right,
  );
  if (scopedEmployeeIds.length === 0) return out;
  const query = tx
    .select()
    .from(employeeAdvances)
    .where(and(inArray(employeeAdvances.employeeId, scopedEmployeeIds), eq(employeeAdvances.status, "ACTIVE")))
    .orderBy(asc(employeeAdvances.id));
  const rawRows = options.lockCurrent ? await query.for("update") : await query;
  const rows = await filterDisbursedActiveAdvancesTx(tx, rawRows, {
    lockCurrent: options.lockCurrent,
  });
  const orderedRows = [...rows].sort((leftAdv, rightAdv) => {
    const prioDiff =
      advanceWaterfallPriority(leftAdv.sourceType) -
      advanceWaterfallPriority(rightAdv.sourceType);
    if (prioDiff !== 0) return prioDiff;
    return Number(leftAdv.id) - Number(rightAdv.id);
  });
  for (const adv of orderedRows) {
    const empId = Number(adv.employeeId);
    const dueForThisAdv = computeDueAdvanceAmountForPeriod(adv, payrollPeriod);
    if (dueForThisAdv.lte(0)) continue;

    const existing = out.get(empId);
    if (existing) {
      existing.suggested = round2(existing.suggested.plus(dueForThisAdv));
    } else {
      out.set(empId, { advanceId: Number(adv.id), suggested: dueForThisAdv });
    }
  }
  return out;
}

/** نسخة عامة (خارج معاملة) — للاستعلام من الراوتر/الواجهة. */
export async function suggestDeductionsForPeriod(
  employeeIds: number[],
  payrollPeriod?: string,
): Promise<Record<number, { advanceId: number; suggested: string }>> {
  return withTx(async (tx) => {
    const map = await suggestDeductionsTx(tx, employeeIds, payrollPeriod);
    const out: Record<number, { advanceId: number; suggested: string }> = {};
    map.forEach((v, empId) => {
      out[empId] = { advanceId: v.advanceId, suggested: toDbMoney(v.suggested) };
    });
    return out;
  });
}

/* ─────────────────────────── تسوية عند صرف المسيّر ─────────────────────────── */

/**
 * مسار توافق قديم بلا مستهلك إنتاجي حالياً. يستبعد الدين التاريخي غير المصنف دفاعياً،
 * لكنه لا يحمل payrollPeriod؛ لذلك لا يُعاد وصله بدفع الرواتب قبل إضافة شهر موثّق
 * وتطبيق أهلية SALARY_ADVANCE المطابقة للمسار الاستحقاقي الحالي.
 */
export async function settleAdvancesOnPayTx(
  tx: Tx,
  items: { employeeId: number; amount: Decimal }[],
  runId: number,
): Promise<void> {
  for (const item of items) {
    let left = round2(item.amount);
    if (left.lte(0)) continue;
    const advs = await tx
      .select()
      .from(employeeAdvances)
      .where(and(
        eq(employeeAdvances.employeeId, item.employeeId),
        eq(employeeAdvances.status, "ACTIVE"),
        inArray(employeeAdvances.sourceType, ["SALARY_ADVANCE", "OTHER_DEDUCTION"]),
      ))
      .orderBy(asc(employeeAdvances.id))
      .for("update");

    const currentRem = new Map<number, Decimal>();
    for (const adv of advs) currentRem.set(Number(adv.id), money(adv.remaining));

    // مرحلة 1: استقطاع القسط المستحق لكل سلفة
    for (const adv of advs) {
      if (left.lte(0)) break;
      const rem = currentRem.get(Number(adv.id)) ?? money(0);
      if (rem.lte(0)) continue;
      const installment = adv.monthlyDeduction != null ? money(adv.monthlyDeduction) : rem;
      const due = round2(Decimal.min(installment, rem));
      const take = round2(Decimal.min(due, left));
      if (take.lte(0)) continue;

      const after = round2(rem.minus(take));
      currentRem.set(Number(adv.id), after);
      left = round2(left.minus(take));

      await tx
        .update(employeeAdvances)
        .set({ remaining: toDbMoney(after), status: after.lte(0) ? "SETTLED" : "ACTIVE" })
        .where(eq(employeeAdvances.id, Number(adv.id)));
      await tx.insert(advanceSettlements).values({
        runId,
        advanceId: Number(adv.id),
        employeeId: item.employeeId,
        amount: toDbMoney(take),
      });
    }

    // مرحلة 2: في حال وجود فائض، استيفاؤه من أقدم السلف المتبقية
    if (left.gt(0)) {
      for (const adv of advs) {
        if (left.lte(0)) break;
        const rem = currentRem.get(Number(adv.id)) ?? money(0);
        if (rem.lte(0)) continue;
        const take = round2(Decimal.min(rem, left));
        if (take.lte(0)) continue;

        const after = round2(rem.minus(take));
        currentRem.set(Number(adv.id), after);
        left = round2(left.minus(take));

        await tx
          .update(employeeAdvances)
          .set({ remaining: toDbMoney(after), status: after.lte(0) ? "SETTLED" : "ACTIVE" })
          .where(eq(employeeAdvances.id, Number(adv.id)));
        await tx.insert(advanceSettlements).values({
          runId,
          advanceId: Number(adv.id),
          employeeId: item.employeeId,
          amount: toDbMoney(take),
        });
      }
    }

    if (left.gt(0)) {
      throw new TRPCError({
        code: "CONFLICT",
        message: "استقطاع سلفة في المسيّر يفوق أرصدة السلف النشطة للموظف (أُلغيت سلفة بعد التوليد؟) — أعد المسيّر لمسودة وولّده من جديد",
      });
    }
  }
}

/**
 * استعادة تسويات سلف مسيّرٍ عند **حذفه** (تدقيق ١٧/٧): تُعيد remaining لكل سلفة سُوّيت بهذا المسيّر
 * وتُعيدها ACTIVE، ثم تحذف سجلّات التسوية. لا تُستدعى عند **عكس** الدفع (إعادة الدفع لا تُعيد التسوية
 * عبر isFirstPay) — فقط عند الحذف النهائيّ، وإلا أعاد توليدُ مسيّرٍ جديد خصماً مضاعفاً على السلفة.
 */
export async function restoreAdvanceSettlementsTx(tx: Tx, runId: number): Promise<void> {
  const settlements = await tx.select().from(advanceSettlements).where(eq(advanceSettlements.runId, runId));
  for (const st of settlements) {
    const [adv] = await tx
      .select()
      .from(employeeAdvances)
      .where(eq(employeeAdvances.id, Number(st.advanceId)))
      .for("update")
      .limit(1);
    if (!adv) continue;
    // القيمة الأصلية amount سقفٌ (لا تتجاوزه الاستعادة). remaining يعود موجباً ⇒ ACTIVE (السلفة لا
    // تُلغى بعد أيّ خصم، فحالة CANCELLED غير واردة هنا).
    const restored = Decimal.min(round2(money(adv.remaining).plus(money(st.amount))), money(adv.amount));
    await tx
      .update(employeeAdvances)
      .set({ remaining: toDbMoney(restored), status: restored.gt(0) ? "ACTIVE" : adv.status })
      .where(eq(employeeAdvances.id, Number(adv.id)));
  }
  await tx.delete(advanceSettlements).where(eq(advanceSettlements.runId, runId));
}

/**
 * يسرد طلبات السلف غير المصروفة (PENDING / APPROVED) لفترة مسيّر محددة لمنع تجاهلها صامتاً
 * أثناء التوليد أو الاعتماد.
 */
export async function listUnmaterializedLoanRequestsForPeriodTx(
  tx: Tx,
  period: string,
  options?: { employeeIds?: number[]; branchId?: number | null; lock?: boolean },
): Promise<PayrollPreflightPendingLoan[]> {
  if (options?.employeeIds && options.employeeIds.length === 0) return [];
  const conds = [
    eq(employeeLoanRequests.payrollPeriod, period),
    inArray(employeeLoanRequests.status, ["PENDING", "APPROVED"]),
    options?.branchId != null
      ? eq(employeeLoanRequests.branchId, options.branchId)
      : undefined,
    options?.employeeIds && options.employeeIds.length > 0
      ? inArray(employeeLoanRequests.employeeId, options.employeeIds)
      : undefined,
  ].filter(Boolean);

  const baseQuery = tx
    .select({
      requestId: employeeLoanRequests.id,
      employeeId: employeeLoanRequests.employeeId,
      firstName: employees.firstName,
      fatherName: employees.fatherName,
      grandfatherName: employees.grandfatherName,
      lastName: employees.lastName,
      branchId: employeeLoanRequests.branchId,
      amount: employeeLoanRequests.amount,
      status: employeeLoanRequests.status,
      payrollPeriod: employeeLoanRequests.payrollPeriod,
      receiptId: employeeLoanRequests.receiptId,
      reason: employeeLoanRequests.reason,
      createdAt: employeeLoanRequests.createdAt,
    })
    .from(employeeLoanRequests)
    .innerJoin(employees, eq(employeeLoanRequests.employeeId, employees.id))
    .where(and(...conds))
    .orderBy(asc(employeeLoanRequests.id));

  const rows = options?.lock
    ? await baseQuery.for("share")
    : await baseQuery;

  return rows.map((row) => ({
    requestId: Number(row.requestId),
    employeeId: Number(row.employeeId),
    employeeName: fullEmployeeName(row),
    branchId: Number(row.branchId),
    amount: String(row.amount),
    status: row.status === "APPROVED" ? "APPROVED" : "PENDING",
    payrollPeriod: String(row.payrollPeriod ?? period),
    receiptId: row.receiptId == null ? null : Number(row.receiptId),
    reason: row.reason ?? null,
    createdAt: row.createdAt,
  }));
}

/**
 * يسرد سندات صرف السلف المعلقة بانتظار اعتماد المالك (EMP-ADV-* / PENDING_APPROVAL)
 * التي تخص شهر مسيّر محدد (بحسب تقويم بغداد لتاريخ إنشاء السند).
 */
export async function listPendingAdvanceReceiptsForPeriodTx(
  tx: Tx,
  period: string,
  options?: { employeeIds?: number[]; branchId?: number | null },
): Promise<PayrollPreflightPendingReceipt[]> {
  if (options?.employeeIds && options.employeeIds.length === 0) return [];
  const conds = [
    sql`${receipts.referenceNumber} LIKE 'EMP-ADV-%'`,
    eq(receipts.approvalStatus, "PENDING_APPROVAL"),
    sql`${receipts.status} NOT IN ('REVERSED', 'REJECTED')`,
    options?.branchId != null ? eq(receipts.branchId, options.branchId) : undefined,
  ].filter(Boolean);

  const pendingReceipts = await tx
    .select({
      id: receipts.id,
      branchId: receipts.branchId,
      amount: receipts.amount,
      referenceNumber: receipts.referenceNumber,
      voucherNumber: receipts.voucherNumber,
      internalNote: receipts.internalNote,
      createdAt: receipts.createdAt,
    })
    .from(receipts)
    .where(and(...conds))
    .orderBy(asc(receipts.id));

  const matched: Array<{
    receiptId: number;
    referenceNumber: string | null;
    voucherNumber: string | null;
    employeeId: number | null;
    branchId: number;
    amount: string;
    createdAt: Date;
  }> = [];
  const employeeIdSet = new Set<number>();

  for (const r of pendingReceipts) {
    if (baghdadToday(r.createdAt).slice(0, 7) !== period) continue;
    let empId: number | null = null;
    const parsed = parseSystemPaymentRequest(r.internalNote);
    if (parsed?.kind === "EMPLOYEE_ADVANCE") {
      empId = Number(parsed.employeeId);
    } else {
      const m = r.referenceNumber?.match(/^EMP-ADV-(\d+)-/);
      if (m) empId = Number(m[1]);
    }
    if (
      options?.employeeIds &&
      options.employeeIds.length > 0 &&
      (empId == null || !options.employeeIds.includes(empId))
    ) {
      continue;
    }
    if (empId != null) employeeIdSet.add(empId);
    matched.push({
      receiptId: Number(r.id),
      referenceNumber: r.referenceNumber ?? null,
      voucherNumber: r.voucherNumber ?? null,
      employeeId: empId,
      branchId: Number(r.branchId),
      amount: String(r.amount),
      createdAt: r.createdAt,
    });
  }

  if (matched.length === 0) return [];

  const empNames = new Map<number, string>();
  if (employeeIdSet.size > 0) {
    const empRows = await tx
      .select({
        id: employees.id,
        firstName: employees.firstName,
        fatherName: employees.fatherName,
        grandfatherName: employees.grandfatherName,
        lastName: employees.lastName,
      })
      .from(employees)
      .where(inArray(employees.id, Array.from(employeeIdSet)));
    for (const e of empRows) {
      empNames.set(Number(e.id), fullEmployeeName(e));
    }
  }

  return matched.map((m) => ({
    receiptId: m.receiptId,
    referenceNumber: m.referenceNumber,
    voucherNumber: m.voucherNumber,
    employeeId: m.employeeId,
    employeeName: m.employeeId != null ? empNames.get(m.employeeId) ?? null : null,
    branchId: m.branchId,
    amount: m.amount,
    createdAt: m.createdAt,
  }));
}
