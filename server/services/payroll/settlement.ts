import { TRPCError } from "@trpc/server";
import { appErrorMessage } from "@shared/errors";
import Decimal from "decimal.js";
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import { fullEmployeeName } from "@shared/hr";
import {
  branches,
  employeeSpotBonuses,
  payrollAccountingEvents,
  payrollItems,
  payrollObligationAllocations,
  payrollObligations,
  payrollPenaltyAllocations,
  payrollRuns,
  receipts,
  shifts,
  users,
} from "../../../drizzle/schema";
import type { Tx } from "../../db";
import { extractInsertId } from "../../lib/insertId";
import {
  assertApprovedTreasuryOutAvailable,
  assertCashOutAvailable,
  authorizeExternalTreasuryDisbursement,
  lockCashSourceForUpdate,
  lockMaterializedCashReceiptSourceForWrite,
  type LockedCashSource,
} from "../cash/cashAvailability";
import { notifyForeignShiftOwnerIfApplicableTx } from "../hr/employeeMoneyRail";
import {
  checkIdempotency,
  idempotencyHash,
  recordIdempotencyKey,
} from "../idempotency";
import { baghdadToday } from "../businessDay";
import { money, round2, toDateStr, toDbMoney } from "../money";
import { type Actor, withTx } from "../tx";
import {
  payrollSettlementPosting,
  postPayrollAccountingEvent,
  postPayrollSalaryInterbranchTransferTx,
} from "./accounting";
import { getRun } from "./queries";
import { assertRunPenaltyAllocationsTx, assertZeroNetEvidenceIfPaymentExistsTx, assertZeroNetPenaltySettlementTx, recordZeroNetPenaltySettlementTx, refreshPenaltyStatesTx } from "./penaltyAllocations";
import { verifyApprovalSnapshotIfPresentTx } from "./obligations";
import { payrollHash } from "./helpers";
import {
  assertSalaryReceiptEvidence,
  readSalarySettlementEvidence,
  salaryEvidenceComponents,
  type SalarySettlementEvidence,
} from "./settlementEvidence";
import type {
  PayrollPaymentInput,
  PayrollPaymentMethod,
  PayrollReturnInput,
} from "./types";
import {
  assertCommissionArtifactReadyForPayrollTx,
  OWNER_DEFERRED_COMMISSIONS_MARKER,
} from "../commissions/payrollReadiness";
import {
  assertNoLegacyUnclassifiedAdvanceTx,
  assertPayrollEmployeeMembershipStable,
  lockPayrollEmployeesTx,
  payrollEmployeeMembership,
} from "./employeeLocks";
import { lockBranchMonthCloseGate } from "../reports/monthCloseGate";

const YMD_RE = /^\d{4}-\d{2}-\d{2}$/;

function actualDate(value: string | null | undefined, label: string): string {
  const ymd = value?.trim() || baghdadToday();
  const parsed = Date.parse(`${ymd}T00:00:00Z`);
  if (
    !YMD_RE.test(ymd) ||
    Number.isNaN(parsed) ||
    new Date(parsed).toISOString().slice(0, 10) !== ymd
  ) {
    throw new TRPCError({ code: "BAD_REQUEST", message: `${label} غير صالح.` });
  }
  if (ymd > baghdadToday()) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: `${label} لا يجوز أن يكون مستقبلياً.`,
    });
  }
  return ymd;
}

export function assertPayrollPaymentEvidence(
  method: PayrollPaymentMethod,
  referenceNumber: string | null | undefined,
): string | null {
  const ref = referenceNumber?.trim() || null;
  if (method === "CASH") return null;
  if (method === "CARD" && !/^\d{4}$/.test(ref ?? "")) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "مرجع البطاقة المصرفية غير صالح",
        why: "إثبات الدفع بالبطاقة المصرفية يشترط إدخال آخر ٤ أرقام من البطاقة بالضبط",
        doThis: "أدخل آخر ٤ أرقام فقط (مثال: 4821) ثم أعد المحاولة",
      }),
    });
  }
  if ((method === "TRANSFER" || method === "WALLET") && !ref) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "رقم مرجع التحويل/البطاقة/المحفظة مطلوب لإثبات دفع الراتب.",
    });
  }
  return ref;
}

function normalizePayrollMethodEvidence(
  method: PayrollPaymentMethod,
  referenceNumber: string | null | undefined,
  cardLastFour: string | null | undefined,
): { referenceNumber: string | null; cardLastFour: string | null } {
  if (method === "CASH") {
    return { referenceNumber: null, cardLastFour: null };
  }
  const rawRef = referenceNumber?.trim() || null;
  const rawLast4 = cardLastFour?.trim() || null;
  if (method === "CARD") {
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
    if (rawLast4 != null) {
      return {
        referenceNumber: rawRef || rawLast4,
        cardLastFour: rawLast4,
      };
    }
    if (rawRef != null && !/^\d{4}$/.test(rawRef) && cardLastFour !== undefined) {
      return {
        referenceNumber: rawRef,
        cardLastFour: null,
      };
    }
    const validated4 = assertPayrollPaymentEvidence("CARD", rawRef);
    return {
      referenceNumber: validated4,
      cardLastFour: validated4,
    };
  }
  const validatedRef = assertPayrollPaymentEvidence(method, rawRef);
  return { referenceNumber: validatedRef, cardLastFour: null };
}

/**
 * ⭐ قرار المالك (٣/٩/٢٦): لا اعتماد ثانٍ بعد المالك — أُزيل شرط «مختلفٌ عن صانع العملية»
 * (كان هنا نظيراً مستقلاً لِـauthorizeExternalTreasuryDisbursement في cashAvailability.ts،
 * التفصيل هناك). `forbiddenUserIds` يبقى في التوقيع توثيقاً لهوية الطالب في مواضع الاستدعاء —
 * الأثر التدقيقي (createdBy/executedBy) يبقى مسجَّلاً كما هو.
 */
export async function assertPayrollActiveOwnerChecker(
  tx: Tx,
  actor: Actor,
  _forbiddenUserIds: Array<number | null | undefined>,
  operation: string,
): Promise<void> {
  const [owner] = await tx
    .select({ id: users.id, isOwner: users.isOwner, isActive: users.isActive })
    .from(users)
    .where(eq(users.id, actor.userId))
    .for("share")
    .limit(1);
  if (!owner?.isActive || !owner.isOwner) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: `${operation}: التنفيذ محصور بحساب مالك نشط.`,
    });
  }
}

function supportedReceiptMethod(value: string): PayrollPaymentMethod {
  if (
    value === "CASH" ||
    value === "CARD" ||
    value === "TRANSFER" ||
    value === "WALLET"
  ) {
    return value;
  }
  throw new TRPCError({
    code: "PRECONDITION_FAILED",
    message: "طريقة الدفع الأصلية لا يدعمها مسار إعادة الرواتب.",
  });
}

export function payrollSalaryPaymentSourceKey(
  runId: number,
  employeeId: number,
  priorPaymentCount: number,
): string {
  const base = `PAYROLL:${runId}:${employeeId}`;
  return priorPaymentCount === 0 ? base : `${base}:r${priorPaymentCount}`;
}

function assertNoStrayCashSourceFields(
  method: PayrollPaymentMethod,
  cashBucket: string | null | undefined,
  shiftId: number | null | undefined,
): void {
  if (method !== "CASH") {
    if (cashBucket != null) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعارض في طريقة الدفع ومصدر النقد",
          why: "الدفع غير النقدي لا يرتبط بخزينة أو درج نقدي",
          doThis: "امسح اختيار مصدر النقد أو اختر الدفع النقدي",
        }),
      });
    }
    if (shiftId != null) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعارض في طريقة الدفع والوردية",
          why: "الدفع غير النقدي لا يرتبط بوردية كاشير",
          doThis: "امسح اختيار الوردية أو اختر الدفع النقدي من الدرج",
        }),
      });
    }
    return;
  }
  if ((cashBucket ?? "TREASURY") === "TREASURY" && shiftId != null) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "تعارض في مصدر النقد",
        why: "خزينة الفرع لا ترتبط بمعرّف وردية مفتوحة",
        doThis: "امسح اختيار الوردية عند استخدام الخزينة، أو اختر درج الكاشير",
      }),
    });
  }
}

async function assertSalaryRetry(
  tx: Tx,
  run: typeof payrollRuns.$inferSelect,
  method: PayrollPaymentMethod,
  referenceNumber: string | null,
  cardLastFour: string | null,
  paymentYmd: string,
  payment: PayrollPaymentInput,
) {
  const saved = await tx
    .select({
      event: payrollAccountingEvents,
      receipt: receipts,
      obligation: payrollObligations,
      allocation: payrollObligationAllocations,
    })
    .from(payrollAccountingEvents)
    .leftJoin(receipts, eq(payrollAccountingEvents.receiptId, receipts.id))
    .innerJoin(
      payrollObligations,
      eq(payrollAccountingEvents.obligationId, payrollObligations.id),
    )
    .innerJoin(
      payrollObligationAllocations,
      and(
        eq(
          payrollObligationAllocations.accountingEventId,
          payrollAccountingEvents.id,
        ),
        eq(payrollObligationAllocations.direction, "APPLY"),
      ),
    )
    .where(
      and(
        eq(payrollAccountingEvents.runId, run.id),
        eq(payrollAccountingEvents.revisionNo, run.revisionNo),
        eq(payrollAccountingEvents.eventKind, "SALARY_PAYMENT"),
      ),
    )
    .orderBy(asc(payrollAccountingEvents.id))
    .for("update");
  if (!saved.length) {
    if (money(run.totalNet).isZero()) return;
    throw new TRPCError({
      code: "CONFLICT",
      message: appErrorMessage({
        what: "دليل دفع المسيّر المحفوظ مفقود.",
        why: "دليل المصدر المحفوظ لا يحقق عقد تسوية الراتب",
        doThis: "راجع الحدث والتخصيص الأصليين مع المحاسب قبل إعادة المحاولة",
      }),
    });
  }
  const validated = saved.map((row) => {
    const evidence = readSalarySettlementEvidence(
      row.event.settlementEvidence,
      row.event.sourceHash,
    );
    if (evidence) {
      if (
        evidence.sourceKey !== row.event.sourceKey ||
        evidence.runId !== run.id ||
        evidence.obligationId !== row.obligation.id ||
        evidence.obligationSourceKey !== row.obligation.sourceKey ||
        evidence.revisionNo !== row.event.revisionNo ||
        evidence.branchId !== row.obligation.branchIdSnapshot ||
        evidence.employeeId !== row.obligation.employeeId ||
        evidence.approvalSnapshotHash !== run.approvalSnapshotHash ||
        !money(evidence.entitlementSettled).eq(row.allocation.amount)
      ) {
        throw new TRPCError({
          code: "CONFLICT",
          message: appErrorMessage({
            what: "دليل تسوية الراتب لا يطابق الإيصال والتخصيص الأصليين.",
            why: "دليل المصدر المحفوظ لا يحقق عقد تسوية الراتب",
            doThis:
              "راجع الحدث والتخصيص الأصليين مع المحاسب قبل إعادة المحاولة",
          }),
        });
      }
    } else if (
      !row.receipt ||
      payrollHash({
        kind: "SALARY_PAYMENT",
        obligationSourceKey: row.obligation.sourceKey,
        amount: money(row.receipt.amount).toFixed(2),
        method: row.receipt.paymentMethod,
        referenceNumber: row.receipt.referenceNumber?.trim() || null,
        paymentYmd: toDateStr(
          new Date(row.receipt.voucherDate ?? row.receipt.createdAt),
        ),
      }) !== row.event.sourceHash
    ) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "دليل دفع الراتب التاريخي لا يطابق أصله.",
          why: "دليل المصدر المحفوظ لا يحقق عقد تسوية الراتب",
          doThis: "راجع الحدث والتخصيص الأصليين مع المحاسب قبل إعادة المحاولة",
        }),
      });
    }
    return { ...row, evidence };
  });
  const paymentEvents = await tx
    .select({ id: payrollAccountingEvents.id })
    .from(payrollAccountingEvents)
    .where(
      and(
        eq(payrollAccountingEvents.runId, run.id),
        eq(payrollAccountingEvents.revisionNo, run.revisionNo),
        eq(payrollAccountingEvents.eventKind, "SALARY_PAYMENT"),
      ),
    )
    .for("update");
  if (
    paymentEvents.length !== saved.length ||
    new Set(saved.map((row) => row.event.id)).size !== saved.length
  ) {
    throw new TRPCError({
      code: "CONFLICT",
      message: appErrorMessage({
        what: "تخصيص دفع راتب محفوظ مفقود أو مكرر.",
        why: "دليل المصدر المحفوظ لا يحقق عقد تسوية الراتب",
        doThis: "راجع الحدث والتخصيص الأصليين مع المحاسب قبل إعادة المحاولة",
      }),
    });
  }
  const reversedEvents = await tx
    .select({
      event: payrollAccountingEvents,
      receipt: receipts,
      allocation: payrollObligationAllocations,
    })
    .from(payrollAccountingEvents)
    .leftJoin(receipts, eq(payrollAccountingEvents.receiptId, receipts.id))
    .leftJoin(
      payrollObligationAllocations,
      and(
        eq(
          payrollObligationAllocations.accountingEventId,
          payrollAccountingEvents.id,
        ),
        eq(payrollObligationAllocations.direction, "REVERSE"),
      ),
    )
    .where(
      and(
        eq(payrollAccountingEvents.runId, run.id),
        eq(payrollAccountingEvents.revisionNo, run.revisionNo),
        eq(payrollAccountingEvents.eventKind, "SALARY_PAYMENT_RETURN"),
      ),
    )
    .for("update");
  const reversedIds = new Set(
    reversedEvents.map((row) => row.event.reversalOfId),
  );
  const invalidState = () => {
    throw new TRPCError({
      code: "CONFLICT",
      message: appErrorMessage({
        what: "حالة تسوية الراتب لا تطابق تخصيصها أو عكسها المحفوظ",
        why: "إيصال أو رابط عكس أو تخصيص أصلي غير متطابق",
        doThis: "راجع أحداث الموظف وتخصيصاتها مع المحاسب قبل إعادة المحاولة",
      }),
    });
  };
  for (const row of validated) {
    const reversed = reversedIds.has(row.event.id);
    assertSalaryReceiptEvidence(row.evidence, { ...row, reversed });
    if (
      row.receipt &&
      row.receipt.status !== (reversed ? "REVERSED" : "COMPLETED")
    )
      invalidState();
    if (
      row.allocation.obligationId !== row.obligation.id ||
      row.allocation.reversalOfId != null
    )
      invalidState();
    const returns = reversedEvents.filter(
      (returned) => returned.event.reversalOfId === row.event.id,
    );
    if (returns.length > 1) invalidState();
    for (const returned of returns) {
      const returnEvidence = readSalarySettlementEvidence(
        returned.event.settlementEvidence,
        returned.event.sourceHash,
      );
      assertSalaryReceiptEvidence(returnEvidence, {
        ...returned,
        obligation: row.obligation,
        reversed: false,
      });
      if (
        returned.event.obligationId !== row.obligation.id ||
        !returned.allocation ||
        returned.allocation.obligationId !== row.obligation.id ||
        returned.allocation.reversalOfId !== row.allocation.id ||
        !money(returned.allocation.amount).eq(row.allocation.amount) ||
        (returned.receipt && returned.receipt.status !== "COMPLETED") ||
        (row.evidence &&
          (!returnEvidence ||
            returnEvidence.originalSourceHash !== row.event.sourceHash ||
            !money(returnEvidence.entitlementSettled).eq(
              row.allocation.amount,
            ) ||
            !money(returnEvidence.actualPayout).eq(row.evidence.actualPayout)))
      )
        invalidState();
    }
  }
  if (
    reversedEvents.some(
      (returned) =>
        !validated.some((row) => row.event.id === returned.event.reversalOfId),
    )
  )
    invalidState();
  const salaryObligations = await tx
    .select()
    .from(payrollObligations)
    .where(
      and(
        eq(payrollObligations.runId, run.id),
        eq(payrollObligations.revisionNo, run.revisionNo),
        eq(payrollObligations.kind, "SALARY_NET"),
      ),
    )
    .for("update");
  for (const obligation of salaryObligations) {
    const settled = validated
      .filter(
        (row) =>
          row.obligation.id === obligation.id && !reversedIds.has(row.event.id),
      )
      .reduce((sum, row) => sum.plus(row.allocation.amount), money(0));
    if (obligation.status === "REVERSED") {
      if (!money(obligation.remainingAmount).isZero() || !settled.isZero()) {
        throw new TRPCError({
          code: "CONFLICT",
          message: appErrorMessage({
            what: "تخصيص دفع راتب محفوظ مفقود أو مكرر.",
            why: "الالتزام المعكوس لا يطابق تصفير تسوياته",
            doThis: "راجع تسويات الموظف وعكسها مع المحاسب",
          }),
        });
      }
      continue;
    }
    if (
      !money(obligation.remainingAmount).isZero() ||
      !settled.eq(obligation.originalAmount)
    ) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "تخصيص دفع راتب محفوظ مفقود أو مكرر.",
          why: "الالتزام المسدد لا يطابق تخصيص أحداثه الأصلية",
          doThis: "راجع تسويات الموظف وعكسها مع المحاسب",
        }),
      });
    }
  }
  const latest = validated[validated.length - 1];
  const batch = latest.evidence
    ? validated.filter(
        (row) => row.evidence?.batchId === latest.evidence!.batchId,
      )
    : [latest];
  for (const row of batch) {
    const evidence = row.evidence;
    const savedCardLastFour =
      evidence?.cardLastFour !== undefined
        ? evidence.cardLastFour
        : (row.receipt?.cardLastFour ??
          (evidence?.referenceNumber && /^\d{4}$/.test(evidence.referenceNumber)
            ? evidence.referenceNumber
            : null));
    const savedPayingBranchId =
      evidence?.payingBranchId ?? evidence?.branchId ?? row.receipt?.branchId ?? null;
    const requestedPayingBranchId =
      payment.payingBranchId != null
        ? Number(payment.payingBranchId)
        : (evidence?.branchId ?? row.receipt?.branchId ?? null);
    if (
      (row.receipt && row.receipt.status !== "COMPLETED") ||
      (evidence?.method ?? row.receipt?.paymentMethod) !== method ||
      (evidence?.referenceNumber ?? row.receipt?.referenceNumber ?? null) !==
        referenceNumber ||
      (method === "CARD" && savedCardLastFour !== cardLastFour) ||
      (evidence?.paymentYmd ??
        toDateStr(
          new Date(row.receipt!.voucherDate ?? row.receipt!.createdAt),
        )) !== paymentYmd ||
      (evidence?.cashBucket ?? row.receipt?.cashBucket ?? null) !==
        (method === "CASH" ? (payment.cashBucket ?? "TREASURY") : null) ||
      (evidence?.shiftId ?? row.receipt?.shiftId ?? null) !==
        (method === "CASH" && payment.cashBucket === "DRAWER"
          ? (payment.shiftId ?? null)
          : null) ||
      (row.receipt != null &&
        savedPayingBranchId != null &&
        requestedPayingBranchId != null &&
        Number(savedPayingBranchId) !== Number(requestedPayingBranchId))
    ) {
      throw new TRPCError({
        code: "CONFLICT",
        message: "إعادة محاولة دفع المسيّر لا تطابق دليل آخر دفعة محفوظة.",
      });
    }
  }
}

export async function payRun(
  id: number,
  actor: Actor,
  payment: PayrollPaymentInput = {},
) {
  const method = payment.paymentMethod ?? "CASH";
  const normalizedEvidence = normalizePayrollMethodEvidence(
    method,
    payment.referenceNumber,
    payment.cardLastFour,
  );
  const referenceNumber = normalizedEvidence.referenceNumber;
  const cardLastFour = normalizedEvidence.cardLastFour;
  const paymentYmd = actualDate(payment.paymentDate, "تاريخ الدفع");

  let selectedItemIds: number[] | null = null;
  if (payment.itemIds != null) {
    if (!Array.isArray(payment.itemIds) || payment.itemIds.length === 0) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "قائمة البنود المحددة للصرف فارغة",
          why: "يجب اختيار موظف واحد على الأقل عند الصرف الجزئي",
          doThis: "حدّد موظفاً أو أكثر من القائمة ثم أعد المحاولة",
        }),
      });
    }
    const deduped = Array.from(new Set(payment.itemIds.map(Number))).sort(
      (a, b) => a - b,
    );
    if (deduped.some((n) => !Number.isInteger(n) || n <= 0)) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "معرّف بند راتب غير صالح",
          why: "أحد معرّفات بنود الرواتب المحددة ليس رقماً صحيحاً موجباً",
          doThis: "حدّث شاشة المسيّر وأعد اختيار الموظفين",
        }),
      });
    }
    selectedItemIds = deduped;
  }

  const explicitPayingBranchId =
    payment.payingBranchId != null ? Number(payment.payingBranchId) : null;
  if (
    explicitPayingBranchId != null &&
    (!Number.isInteger(explicitPayingBranchId) || explicitPayingBranchId <= 0)
  ) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "معرّف فرع الصرف المركزي غير صالح",
        why: "يجب اختيار فرع نشط صالح للصرف المركزي أو تركه فارغاً للصرف من خزينة كل فرع",
        doThis: "اختر فرعاً نشطاً من القائمة ثم أعد المحاولة",
      }),
    });
  }

  const clientRequestId = payment.clientRequestId?.trim() || null;
  if (
    clientRequestId != null &&
    (clientRequestId.length > 80 || !/^[A-Za-z0-9._:-]+$/.test(clientRequestId))
  ) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "معرّف طلب الصرف غير صالح",
        why: "يجب أن يتكون معرّف طلب الصرف من أحرف وأرقام قياسية بطول لا يتجاوز 80 حرفاً",
        doThis: "أعد إرسال الطلب من الواجهة بمعرّف صالح",
      }),
    });
  }
  const requestPayloadHash = clientRequestId
    ? idempotencyHash({
        runId: id,
        method,
        paymentYmd,
        cashBucket: method === "CASH" ? (payment.cashBucket ?? "TREASURY") : null,
        shiftId:
          method === "CASH" && payment.cashBucket === "DRAWER"
            ? (payment.shiftId ?? null)
            : null,
        payingBranchId: explicitPayingBranchId,
        referenceNumber,
        cardLastFour,
        itemIds: selectedItemIds,
      })
    : null;

  const outcome = await withTx(async (tx) => {
    // ترتيب d83 الحاكم: مصدر النقد → المالك SHARE → الموظفون تصاعدياً → رأس المسيّر → الالتزامات.
    const [preview] = await tx
      .select()
      .from(payrollRuns)
      .where(eq(payrollRuns.id, id))
      .limit(1);
    if (!preview) {
      throw new TRPCError({ code: "NOT_FOUND", message: "المسيّر غير موجود" });
    }
    if (clientRequestId != null) {
      const existingRef = await checkIdempotency(
        tx,
        "payroll.pay",
        clientRequestId,
        requestPayloadHash,
        { forUpdate: true },
      );
      if (existingRef != null) {
        await assertPayrollActiveOwnerChecker(
          tx,
          actor,
          [preview.createdBy],
          "التحقق من دفع الراتب المحفوظ",
        );
        return {
          replayed: true,
          paidItemIds: [] as number[],
          paidEmployeeIds: [] as number[],
          paidReceiptIds: [] as number[],
          paidEventIds: [] as number[],
        };
      }
    }
    if (preview.status === "paid") {
      await assertPayrollActiveOwnerChecker(
        tx,
        actor,
        [preview.createdBy],
        "التحقق من دفع الراتب المحفوظ",
      );
      const [locked] = await tx
        .select()
        .from(payrollRuns)
        .where(eq(payrollRuns.id, id))
        .for("update")
        .limit(1);
      if (locked?.status === "paid") {
        if (selectedItemIds != null || clientRequestId != null) {
          throw new TRPCError({
            code: "CONFLICT",
            message: appErrorMessage({
              what: "تم صرف هذا المسيّر بالكامل مسبقاً",
              why: "المسيّر في حالة مدفوع بالكامل ولا يقبل طلب صرف جزئي أو معرّف طلب جديد",
              doThis: "حدّث شاشة المسيّر للتحقق من حالة الدفع المحفوظة",
            }),
          });
        }
        await verifyApprovalSnapshotIfPresentTx(tx, locked);
        await assertRunPenaltyAllocationsTx(tx, id);
        await assertZeroNetPenaltySettlementTx(tx, locked);
        await assertSalaryRetry(
          tx,
          locked,
          method,
          referenceNumber,
          cardLastFour,
          paymentYmd,
          payment,
        );
        return {
          replayed: true,
          paidItemIds: [] as number[],
          paidEmployeeIds: [] as number[],
          paidReceiptIds: [] as number[],
          paidEventIds: [] as number[],
        };
      }
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "تغيّرت حالة المسيّر أثناء التحقق من الدفع المحفوظ",
          why: "أُعيد راتب أو تغيّرت حالة الدفع منذ المعاينة",
          doThis:
            "حدّث المسيّر وراجع المستحق ومصدر الصرف ثم أعد المحاولة صراحةً",
        }),
      });
    }
    assertNoStrayCashSourceFields(method, payment.cashBucket, payment.shiftId);
    const previewObligations = await tx
      .select({
        id: payrollObligations.id,
        itemId: payrollObligations.itemId,
        employeeId: payrollObligations.employeeId,
        branchId: payrollObligations.branchIdSnapshot,
        remainingAmount: payrollObligations.remainingAmount,
      })
      .from(payrollObligations)
      .where(
        and(
          eq(payrollObligations.runId, id),
          eq(payrollObligations.revisionNo, Number(preview.revisionNo)),
          eq(payrollObligations.kind, "SALARY_NET"),
        ),
      );
    const selectedSet = selectedItemIds ? new Set(selectedItemIds) : null;
    const targetPreviewObligations = selectedSet
      ? previewObligations.filter(
          (row) => row.itemId != null && selectedSet.has(Number(row.itemId)),
        )
      : previewObligations;
    const sortedBranchIds = Array.from(
      new Set(
        targetPreviewObligations
          .filter((row) =>
            method === "CASH"
              ? money(row.remainingAmount)
                  .div(250)
                  .toDecimalPlaces(0, Decimal.ROUND_HALF_UP)
                  .mul(250)
                  .gt(0)
              : money(row.remainingAmount).gt(0),
          )
          .map((row) => row.branchId)
          .filter((branchId): branchId is number => branchId != null)
          .map(Number),
      ),
    ).sort((x, y) => x - y);
    const allPositiveObligationBranchIds = Array.from(
      new Set(
        targetPreviewObligations
          .filter((row) => money(row.remainingAmount).gt(0))
          .map((row) => row.branchId)
          .filter((branchId): branchId is number => branchId != null)
          .map(Number),
      ),
    ).sort((x, y) => x - y);
    const allMonthCloseBranchIds = Array.from(
      new Set([
        ...allPositiveObligationBranchIds,
        ...(explicitPayingBranchId != null ? [explicitPayingBranchId] : []),
      ]),
    ).sort((x, y) => x - y);
    const cashSourceBranchIds =
      sortedBranchIds.length > 0 && method === "CASH"
        ? explicitPayingBranchId != null
          ? [explicitPayingBranchId]
          : sortedBranchIds
        : [];
    const cashBucket =
      method === "CASH" ? (payment.cashBucket ?? "TREASURY") : null;
    let shiftRow: typeof shifts.$inferSelect | null = null;
    let prelockedDrawerSource: LockedCashSource | null = null;
    let approval: Awaited<
      ReturnType<typeof authorizeExternalTreasuryDisbursement>
    > | null = null;
    const assertLockedPayingBranchActiveTx = async () => {
      if (explicitPayingBranchId == null) return;
      // Locking current read under MySQL REPEATABLE READ so concurrent setBranchActive(false)
      // after the initial preview snapshot cannot slip past the FOR UPDATE branch gate.
      const [payingBranchRow] = await tx
        .select({ id: branches.id, isActive: branches.isActive })
        .from(branches)
        .where(eq(branches.id, explicitPayingBranchId))
        .for("update")
        .limit(1);
      if (!payingBranchRow || !payingBranchRow.isActive) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: appErrorMessage({
            what: "فرع الصرف المركزي غير نشط أو غير موجود",
            why: `لا يمكن صرف الرواتب مركزياً من الفرع #${explicitPayingBranchId} لأنه غير موجود أو معطّل`,
            doThis: "اختر فرعاً نشطاً ومفعّلاً للصرف المركزي ثم أعد المحاولة",
          }),
        });
      }
    };
    if (sortedBranchIds.length > 0 && method === "CASH") {
      if (cashBucket === "DRAWER") {
        if (payment.shiftId == null) {
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message: appErrorMessage({
              what: "تعذّر صرف الرواتب من الدرج",
              why: "معرّف الوردية (shiftId) إلزامي عند صرف الرواتب من درج نقطة البيع",
              doThis: "اختر وردية مفتوحة حالياً للصرف منها",
            }),
          });
        }
        if (explicitPayingBranchId == null && sortedBranchIds.length > 1) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: appErrorMessage({
              what: "تعذّر صرف الرواتب من درج الوردية",
              why: "الموظفون المحددون يتبعون أكثر من فرع، ودرج الوردية يخص فرعاً واحداً فقط",
              doThis:
                "فعّل خيار الصرف المركزي من فرع الوردية، أو حدّد موظفي فرع هذه الوردية فقط، أو اصرف من خزينة كل فرع",
            }),
          });
        }
        // Step 1: monthCloseSequence + branches FOR UPDATE sorted by branchId ASC
        for (const b of allMonthCloseBranchIds) {
          await lockBranchMonthCloseGate(tx, b);
        }
        await assertLockedPayingBranchActiveTx();
        // Step 2: shifts FOR UPDATE -> cashDailyReconciliations FOR UPDATE via lockCashSourceForUpdate
        prelockedDrawerSource = await lockCashSourceForUpdate(tx, {
          branchId: cashSourceBranchIds[0]!,
          cashBucket: "DRAWER",
          shiftId: Number(payment.shiftId),
        });
        const [foundShift] = await tx
          .select()
          .from(shifts)
          .where(eq(shifts.id, prelockedDrawerSource.shiftId!))
          .limit(1);
        shiftRow = foundShift ?? null;
        // Step 3: users FOR SHARE
        await assertPayrollActiveOwnerChecker(
          tx,
          actor,
          [preview.createdBy],
          "صرف صافي مسيّر الرواتب من الدرج",
        );
      } else {
        // Step 1: monthCloseSequence + branches FOR UPDATE sorted by branchId ASC
        for (const b of allMonthCloseBranchIds) {
          await lockBranchMonthCloseGate(tx, b);
        }
        await assertLockedPayingBranchActiveTx();
        // Step 2: branches FOR UPDATE -> cashDailyReconciliations FOR UPDATE
        const prelockedTreasurySources: LockedCashSource[] = [];
        for (const b of cashSourceBranchIds) {
          prelockedTreasurySources.push(
            await lockCashSourceForUpdate(tx, {
              branchId: b,
              cashBucket: "TREASURY",
              shiftId: null,
            }),
          );
        }
        // Step 3: users FOR SHARE + ExternalTreasuryDisbursementApproval bound to prelocked sources
        approval = await authorizeExternalTreasuryDisbursement(tx, {
          actor,
          makerUserIds: [preview.createdBy],
          branchIds: cashSourceBranchIds,
          operation: "صرف صافي مسيّر الرواتب",
          prelockedTreasurySources,
        });
      }
    } else {
      if (allMonthCloseBranchIds.length > 0) {
        for (const b of allMonthCloseBranchIds) {
          await lockBranchMonthCloseGate(tx, b);
        }
        await assertLockedPayingBranchActiveTx();
      }
      // صافي صفر أو طريقة غير نقدية: لا قفل خزينة نقدية، لكن لا نتجاوز المالك النشط.
      await assertPayrollActiveOwnerChecker(
        tx,
        actor,
        [preview.createdBy],
        "صرف مسيّر الرواتب",
      );
    }

    const obligationMembershipPreview =
      payrollEmployeeMembership(previewObligations);
    const lockedEmployees = await lockPayrollEmployeesTx(
      tx,
      obligationMembershipPreview,
      "دفع مسيّر الرواتب",
    );
    const [run] = await tx
      .select()
      .from(payrollRuns)
      .where(eq(payrollRuns.id, id))
      .for("update")
      .limit(1);
    if (!run) {
      throw new TRPCError({ code: "NOT_FOUND", message: "المسيّر غير موجود" });
    }
    if (run.status !== "approved" && run.status !== "paid") {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "يُدفع المسيّر بعد اعتماده الاستحقاقي فقط.",
      });
    }
    if (run.status === "approved") {
      const deferredByOwner = String(run.notes ?? "").includes(
        OWNER_DEFERRED_COMMISSIONS_MARKER,
      );
      await assertCommissionArtifactReadyForPayrollTx(tx, run.period, {
        allowUnapprovedCommissionsForOwner: deferredByOwner,
        payrollRunId: id,
      });
    }
    if (
      run.createdBy !== preview.createdBy ||
      run.revisionNo !== preview.revisionNo
    ) {
      throw new TRPCError({
        code: "CONFLICT",
        message: "تغيّر المسيّر أثناء اعتماد الدفع — أعد المحاولة.",
      });
    }
    if (!run.accrualDate || paymentYmd < String(run.accrualDate)) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "تاريخ الدفع لا يسبق تاريخ استحقاق المسيّر.",
      });
    }
    const currentObligations = await tx
      .select()
      .from(payrollObligations)
      .where(
        and(
          eq(payrollObligations.runId, id),
          eq(payrollObligations.revisionNo, Number(run.revisionNo)),
          eq(payrollObligations.kind, "SALARY_NET"),
        ),
      )
      .orderBy(
        asc(payrollObligations.branchIdSnapshot),
        asc(payrollObligations.id),
      )
      .for("update");
    assertPayrollEmployeeMembershipStable(
      obligationMembershipPreview,
      payrollEmployeeMembership(currentObligations),
      lockedEmployees,
      "دفع مسيّر الرواتب",
    );
    const obligations = currentObligations.map((obligation) => {
      const employee = lockedEmployees.get(Number(obligation.employeeId));
      return {
        obligation,
        firstName: employee?.firstName ?? null,
        fatherName: employee?.fatherName ?? null,
        grandfatherName: employee?.grandfatherName ?? null,
        lastName: employee?.lastName ?? null,
      };
    });
    const originalTotal = obligations.reduce(
      (sum, row) => sum.plus(money(row.obligation.originalAmount)),
      money(0),
    );
    if (!round2(originalTotal).eq(round2(money(run.totalNet)))) {
      throw new TRPCError({
        code: "CONFLICT",
        message: "رصيد التزامات صافي الرواتب لا يطابق إجمالي المسيّر.",
      });
    }
    for (const { obligation } of obligations) {
      const original = money(obligation.originalAmount);
      const remaining = money(obligation.remainingAmount);
      if (remaining.isNegative() || remaining.gt(original)) {
        throw new TRPCError({
          code: "CONFLICT",
          message: "رصيد التزام الراتب خارج حدود أصله.",
        });
      }
    }

    const activeRunItems = await tx
      .select({
        id: payrollItems.id,
        employeeId: payrollItems.employeeId,
        net: payrollItems.net,
      })
      .from(payrollItems)
      .where(
        and(
          eq(payrollItems.runId, id),
          eq(payrollItems.revisionNo, Number(run.revisionNo)),
        ),
      )
      .orderBy(asc(payrollItems.id));
    const revItemEvents = await tx
      .select({ sourceKey: payrollAccountingEvents.sourceKey })
      .from(payrollAccountingEvents)
      .where(
        and(
          eq(payrollAccountingEvents.runId, id),
          eq(payrollAccountingEvents.revisionNo, Number(run.revisionNo)),
          eq(payrollAccountingEvents.eventKind, "ACCRUAL_REVERSAL"),
        ),
      );
    const reversedItemKeys = new Set(revItemEvents.map((e) => e.sourceKey));
    const itemById = new Map(activeRunItems.map((it) => [Number(it.id), it]));

    const allPayable = obligations.filter(({ obligation }) =>
      money(obligation.remainingAmount).gt(0),
    );
    if (selectedSet) {
      const activeUnreversedItemIds = activeRunItems
        .filter(
          (it) =>
            !reversedItemKeys.has(
              `PAYROLL:ACCRUAL-REV:${id}:${Number(run.revisionNo)}:${Number(it.id)}`,
            ),
        )
        .map((it) => Number(it.id));
      const selectsEntireZeroNetRun =
        allPayable.length === 0 &&
        activeUnreversedItemIds.length > 0 &&
        activeUnreversedItemIds.every((itemId) => selectedSet.has(itemId));

      for (const selItemId of selectedItemIds!) {
        const runItem = itemById.get(selItemId);
        if (!runItem) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: appErrorMessage({
              what: "بند راتب غير صالح",
              why: `البند #${selItemId} لا ينتمي إلى المراجعة الحالية للمسيّر #${id}`,
              doThis: "حدّث شاشة المسيّر وأعد اختيار الموظفين المستحقين",
            }),
          });
        }
        const isRev = reversedItemKeys.has(
          `PAYROLL:ACCRUAL-REV:${id}:${Number(run.revisionNo)}:${selItemId}`,
        );
        if (isRev) {
          throw new TRPCError({
            code: "CONFLICT",
            message: appErrorMessage({
              what: "لا يمكن صرف بند راتب معكوس",
              why: `تم عكس استحقاق البند #${selItemId} مسبقاً`,
              doThis: "استبعد الموظف المعكوس من التحديد ثم أعد الصرف",
            }),
          });
        }
        const ob = currentObligations.find(
          (o) => Number(o.itemId) === selItemId,
        );
        if (!ob) {
          if (!selectsEntireZeroNetRun) {
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: appErrorMessage({
                what: "لا يمكن صرف بند راتب بصافي صفري منفرداً",
                why: `البند #${selItemId} صافي مستحقه صفر (0.00 د.ع) ولا ينشأ له التزام صرف مالي`,
                doThis:
                  "استبعد البنود ذات الصافي الصفري من التحديد؛ تُقفل البنود الصفرية تلقائياً عند إتمام صرف المسيّر",
              }),
            });
          }
          continue;
        }
        if (ob.status === "REVERSED") {
          throw new TRPCError({
            code: "CONFLICT",
            message: appErrorMessage({
              what: "لا يمكن صرف التزام راتب معكوس",
              why: `التزام صافي راتب البند #${selItemId} في حالة REVERSED`,
              doThis: "استبعد البند المعكوس من التحديد ثم أعد المحاولة",
            }),
          });
        }
        if (ob.status === "SETTLED" || money(ob.remainingAmount).lte(0)) {
          throw new TRPCError({
            code: "CONFLICT",
            message: appErrorMessage({
              what: "تم صرف راتب الموظف المحدد مسبقاً",
              why: `التزام صافي راتب البند #${selItemId} مسدّد بالكامل بالفعل`,
              doThis: "حدّث شاشة المسيّر واختر الموظفين غير المصروفة رواتبهم فقط",
            }),
          });
        }
      }
    }

    const payable = selectedSet
      ? allPayable.filter(
          ({ obligation }) =>
            obligation.itemId != null &&
            selectedSet.has(Number(obligation.itemId)),
        )
      : allPayable;

    if (run.status === "paid") {
      if (allPayable.length === 0 && !selectedSet && clientRequestId == null) {
        await verifyApprovalSnapshotIfPresentTx(tx, run);
        await assertRunPenaltyAllocationsTx(tx, id);
        await assertZeroNetPenaltySettlementTx(tx, run);
        await assertSalaryRetry(
          tx,
          run,
          method,
          referenceNumber,
          cardLastFour,
          paymentYmd,
          payment,
        );
        return {
          replayed: true,
          paidItemIds: [] as number[],
          paidEmployeeIds: [] as number[],
          paidReceiptIds: [] as number[],
          paidEventIds: [] as number[],
        };
      }
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "تم صرف هذا المسيّر بالكامل مسبقاً",
          why: "المسيّر في حالة مدفوع بالكامل ولا يقبل طلب صرف جزئي أو معرّف طلب جديد",
          doThis: "حدّث شاشة المسيّر للتحقق من حالة الدفع المحفوظة",
        }),
      });
    }
    if (selectedSet && payable.length === 0 && allPayable.length > 0) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "لا توجد التزامات قابلة للصرف في التحديد الحالي",
          why: "جميع البنود المحددة ذات صافي صفري بينما توجد التزامات رواتب أخرى غير مسددة في المسيّر",
          doThis: "اختر موظفاً واحداً على الأقل ذا صافي راتب مستحق أكبر من صفر",
        }),
      });
    }
    await verifyApprovalSnapshotIfPresentTx(tx, run);
    await assertRunPenaltyAllocationsTx(tx, id);
    await assertZeroNetEvidenceIfPaymentExistsTx(tx, run);
    await assertNoLegacyUnclassifiedAdvanceTx(
      tx,
      lockedEmployees,
      "صرف مسيّر الرواتب",
    );
    const byBranch = new Map<number, Decimal>();
    const prelockedMonthBranchSet = new Set(allMonthCloseBranchIds);
    for (const { obligation } of payable) {
      if (obligation.branchIdSnapshot == null) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: "التزام راتب بلا لقطة فرع.",
        });
      }
      const originBranchId = Number(obligation.branchIdSnapshot);
      const rawAmount = money(obligation.remainingAmount);
      const payableAmount =
        method === "CASH"
          ? rawAmount
              .div(250)
              .toDecimalPlaces(0, Decimal.ROUND_HALF_UP)
              .mul(250)
          : rawAmount;
      if (payableAmount.isZero()) continue;
      if (
        explicitPayingBranchId != null &&
        originBranchId !== explicitPayingBranchId &&
        !prelockedMonthBranchSet.has(originBranchId)
      ) {
        throw new TRPCError({
          code: "CONFLICT",
          message: appErrorMessage({
            what: "تغيّرت فروع التزامات الصرف أثناء القفل",
            why: `الفرع #${originBranchId} ظهر في التزامات الصرف بعد معاينة أقفال الإقفال الشهري`,
            doThis: "حدّث شاشة المسيّر ثم أعد تنفيذ عملية الصرف من جديد",
          }),
        });
      }
      const effectivePayBranchId = explicitPayingBranchId ?? originBranchId;
      byBranch.set(
        effectivePayBranchId,
        (byBranch.get(effectivePayBranchId) ?? money(0)).plus(payableAmount),
      );
    }
    if (method === "CASH") {
      const prelockedBranchSet = new Set(cashSourceBranchIds);
      for (const branchId of Array.from(byBranch.keys())) {
        if (!prelockedBranchSet.has(branchId)) {
          throw new TRPCError({
            code: "CONFLICT",
            message: appErrorMessage({
              what: "تغيّرت فروع التزامات الصرف أثناء القفل",
              why: `الفرع #${branchId} ظهر في التزامات الصرف بعد معاينة أقفال النقد`,
              doThis: "حدّث شاشة المسيّر ثم أعد تنفيذ عملية الصرف من جديد",
            }),
          });
        }
      }
      if (cashBucket === "DRAWER") {
        if (!prelockedDrawerSource && byBranch.size > 0) {
          throw new TRPCError({
            code: "CONFLICT",
            message: appErrorMessage({
              what: "تغيّرت حالة التزامات الدرج أثناء القفل",
              why: "أصبح للمسيّر التزامات نقدية موجبة لم تُقفل لها وردية الدرج في المعاينة",
              doThis: "حدّث شاشة المسيّر واختر الوردية المفتوحة ثم أعد المحاولة",
            }),
          });
        }
        for (const [branchId, amount] of Array.from(byBranch.entries()).sort(
          ([left], [right]) => left - right,
        )) {
          await assertCashOutAvailable(
            tx,
            {
              branchId,
              shiftId: prelockedDrawerSource!.shiftId!,
              cashBucket: "DRAWER",
              amount,
              operation: "صرف صافي مسيّر الرواتب من الدرج",
            },
            { prelockedSource: prelockedDrawerSource! },
          );
        }
      } else {
        if (!approval && byBranch.size > 0) {
          throw new TRPCError({
            code: "INTERNAL_SERVER_ERROR",
            message: "إثبات اعتماد صرف الرواتب مفقود.",
          });
        }
        for (const [branchId, amount] of Array.from(byBranch.entries()).sort(
          ([left], [right]) => left - right,
        )) {
          await assertApprovedTreasuryOutAvailable(
            tx,
            { branchId, amount, operation: "صرف صافي مسيّر الرواتب" },
            approval!,
          );
        }
      }
    }

    const priorEvents = await tx
      .select({ id: payrollAccountingEvents.id })
      .from(payrollAccountingEvents)
      .where(
        and(
          eq(payrollAccountingEvents.runId, id),
          eq(payrollAccountingEvents.eventKind, "SALARY_PAYMENT"),
        ),
      )
      .orderBy(asc(payrollAccountingEvents.id));
    const batchId = payrollHash({
      runId: id,
      revisionNo: run.revisionNo,
      priorEvents: priorEvents.map((row) => row.id),
      obligations: payable.map((row) => row.obligation.id),
    });
    const occurredAt = new Date(`${paymentYmd}T12:00:00.000Z`);
    let batchActualCashTotal = money(0);
    const paidReceiptIds: number[] = [];
    const paidEventIds: number[] = [];
    for (const row of payable) {
      const obligation = row.obligation;
      const rawAmount = money(obligation.remainingAmount);
      const isCash = method === "CASH";
      const amount = isCash
        ? rawAmount.div(250).toDecimalPlaces(0, Decimal.ROUND_HALF_UP).mul(250)
        : rawAmount;
      batchActualCashTotal = batchActualCashTotal.plus(amount);
      const variance = amount.minus(rawAmount);
      const originBranchId = Number(obligation.branchIdSnapshot);
      const effectivePayingBranchId =
        explicitPayingBranchId != null && amount.gt(0)
          ? explicitPayingBranchId
          : originBranchId;
      const isInterbranch = effectivePayingBranchId !== originBranchId;
      const employeeName =
        fullEmployeeName(row as never) || `موظف #${obligation.employeeId}`;
      const descVariance =
        isCash && !variance.isZero()
          ? ` (تقريب نقد 250 د.ع: الفرق ${variance.gt(0) ? "+" : ""}${variance.toString()} د.ع عن المستحق ${rawAmount.toString()})`
          : "";
      const noteParts: string[] = [];
      if (isCash && !variance.isZero()) {
        noteParts.push(
          `تقريب نقد لأقرب 250 د.ع: المستحق=${rawAmount.toString()}، المدفوع=${amount.toString()}، الفارق=${variance.toString()}`,
        );
      }
      if (isInterbranch) {
        noteParts.push(
          `صرف مركزي من الفرع #${effectivePayingBranchId} بالنيابة عن فرع الموظف #${originBranchId} (تسوية بين الفروع)`,
        );
      }
      const noteVariance = noteParts.length > 0 ? noteParts.join(" | ") : null;
      const receiptResult = amount.gt(0)
        ? await tx.insert(receipts).values({
            branchId: effectivePayingBranchId,
            shiftId: cashBucket === "DRAWER" ? shiftRow!.id : null,
            cashBucket,
            direction: "OUT",
            amount: toDbMoney(amount),
            paymentMethod: method,
            referenceNumber,
            cardLastFour: method === "CARD" ? cardLastFour : null,
            status: "COMPLETED",
            approvalStatus: "APPROVED",
            approvedBy: actor.userId,
            approvedAt: new Date(),
            partyType: "OTHER",
            partyId: null,
            counterpartyName: employeeName,
            voucherDate: new Date(`${paymentYmd}T00:00:00.000Z`),
            description: `صافي راتب ${employeeName} — مسيّر ${run.period}${descVariance}`,
            internalNote: noteVariance,
            createdBy: actor.userId,
          })
        : null;
      const receiptId = receiptResult ? extractInsertId(receiptResult) : null;
      if (receiptId != null) {
        paidReceiptIds.push(receiptId);
      }
      const attempt = await tx
        .select({ id: payrollAccountingEvents.id })
        .from(payrollAccountingEvents)
        .innerJoin(
          payrollObligations,
          eq(payrollAccountingEvents.obligationId, payrollObligations.id),
        )
        .where(
          and(
            eq(payrollAccountingEvents.runId, id),
            eq(payrollAccountingEvents.eventKind, "SALARY_PAYMENT"),
            eq(payrollObligations.employeeId, Number(obligation.employeeId)),
          ),
        )
        .orderBy(asc(payrollAccountingEvents.id))
        .for("update");
      const sourceKey = payrollSalaryPaymentSourceKey(
        id,
        Number(obligation.employeeId),
        attempt.length,
      );
      if (isInterbranch) {
        await postPayrollSalaryInterbranchTransferTx(tx, {
          fromBranchId: originBranchId,
          toBranchId: effectivePayingBranchId,
          amount: rawAmount,
          dedupeSuffix: sourceKey,
          occurredAt,
          actorUserId: actor.userId,
          notes: `تسوية صرف مركزي لصافي راتب — مسيّر ${run.period} — ${employeeName}`,
        });
      }
      const posting = payrollSettlementPosting({
        kind: "SALARY",
        direction: "OUT",
        paymentMethod: method,
        amount,
        entitlementAmount: rawAmount,
        cashBucket,
      });
      const settlementEvidence: SalarySettlementEvidence = {
        version: 2,
        kind: "SALARY_PAYMENT",
        sourceKey,
        batchId,
        obligationId: Number(obligation.id),
        obligationSourceKey: obligation.sourceKey,
        runId: id,
        employeeId: Number(obligation.employeeId),
        branchId: originBranchId,
        ...(isInterbranch ? { payingBranchId: effectivePayingBranchId } : {}),
        revisionNo: Number(run.revisionNo),
        approvalSnapshotHash: run.approvalSnapshotHash!,
        entitlementSettled: rawAmount.toFixed(2),
        actualPayout: amount.toFixed(2),
        signedDifference: variance.toFixed(2),
        roundingRule: method === "CASH" ? "IQD_250_HALF_UP_V1" : "EXACT_V1",
        classification: variance.isZero() ? "EXACT" : "ROUNDING_DIFF",
        method,
        cashBucket,
        shiftId: cashBucket === "DRAWER" ? (payment.shiftId ?? null) : null,
        referenceNumber,
        ...(method === "CARD" && cardLastFour !== referenceNumber
          ? { cardLastFour }
          : {}),
        paymentYmd,
        postingProfile: "PAYMENT_OUT_PAYROLL_NET",
        components: salaryEvidenceComponents(posting.source),
      };
      readSalarySettlementEvidence(settlementEvidence);
      const event = await postPayrollAccountingEvent(tx, {
        runId: id,
        obligationId: Number(obligation.id),
        branchId: effectivePayingBranchId,
        revisionNo: Number(run.revisionNo),
        eventKind: "SALARY_PAYMENT",
        receiptId,
        sourceKey,
        sourceHashPayload: settlementEvidence,
        settlementEvidence,
        occurredAt,
        actorUserId: actor.userId,
        entryType: posting.entryType,
        amount,
        paymentMethod: method,
        postingIntent: posting.intent,
        postingSourceComponents: posting.source,
        notes: isInterbranch
          ? `صرف صافي راتب مركزي (عن فرع #${originBranchId}) — مسيّر ${run.period} — ${employeeName}`
          : `صرف صافي راتب — مسيّر ${run.period} — ${employeeName}`,
      });
      paidEventIds.push(Number(event.eventId));
      await tx.insert(payrollObligationAllocations).values({
        obligationId: Number(obligation.id),
        accountingEventId: event.eventId,
        direction: "APPLY",
        amount: toDbMoney(obligation.remainingAmount),
        sourceKey: `PAYROLL:ALLOC:${sourceKey}`,
        occurredAt,
        createdBy: actor.userId,
      });
      await tx
        .update(payrollObligations)
        .set({ remainingAmount: "0.00", status: "SETTLED" })
        .where(eq(payrollObligations.id, Number(obligation.id)));
    }

    if (
      method === "CASH" &&
      cashBucket === "DRAWER" &&
      shiftRow &&
      batchActualCashTotal.gt(0)
    ) {
      await notifyForeignShiftOwnerIfApplicableTx(
        tx,
        {
          paymentMethod: "CASH",
          cashBucket: "DRAWER",
          shiftId: Number(shiftRow.id),
          shiftOwnerUserId: Number(shiftRow.userId),
          isForeignShift: Number(shiftRow.userId) !== Number(actor.userId),
          branchId: Number(shiftRow.branchId),
          direction: "OUT",
          amountDb: toDbMoney(batchActualCashTotal),
        },
        {
          actorUserId: actor.userId,
          entityType: "payrollRun",
          entityId: id,
          occurrenceId: `payroll:${id}:batch:${batchId.slice(0, 16)}`,
          eventKey: `hr.foreign_shift_cash:payroll:${id}:${batchId.slice(0, 24)}`,
          summary: `صرف رواتب مسيّر ${run.period} (${payable.length} موظف)`,
        },
      );
    }

    const settledInBatchIds = new Set(
      payable.map((r) => Number(r.obligation.id)),
    );
    const hasUnsettledRemaining = currentObligations.some(
      (ob) =>
        ob.status !== "REVERSED" &&
        !settledInBatchIds.has(Number(ob.id)) &&
        money(ob.remainingAmount).gt(0),
    );
    const allSettledAfter = !hasUnsettledRemaining;

    if (allSettledAfter) {
      await tx
        .update(payrollRuns)
        .set({ status: "paid", paidAt: new Date(), paidBy: actor.userId })
        .where(eq(payrollRuns.id, id));
    }

    await recordZeroNetPenaltySettlementTx(tx, run, actor.userId);
    const paidPenaltyRows = await tx
      .select({ penaltyId: payrollPenaltyAllocations.penaltyId })
      .from(payrollPenaltyAllocations)
      .where(eq(payrollPenaltyAllocations.runId, id))
      .for("share");
    await refreshPenaltyStatesTx(
      tx,
      paidPenaltyRows.map((row) => Number(row.penaltyId)),
    );

    const paidEmployeeSet = new Set<number>(
      payable.map((r) => Number(r.obligation.employeeId)),
    );
    if (selectedSet) {
      for (const selItemId of selectedItemIds!) {
        const it = itemById.get(selItemId);
        if (it && money(it.net).lte(0)) {
          paidEmployeeSet.add(Number(it.employeeId));
        }
      }
    }
    if (allSettledAfter) {
      for (const it of activeRunItems) {
        const isRev = reversedItemKeys.has(
          `PAYROLL:ACCRUAL-REV:${id}:${Number(run.revisionNo)}:${Number(it.id)}`,
        );
        if (!isRev && money(it.net).lte(0)) {
          paidEmployeeSet.add(Number(it.employeeId));
        }
      }
    }
    const paidEmployeeIds = Array.from(paidEmployeeSet).sort((a, b) => a - b);
    const paidItemIds = payable
      .map((r) => (r.obligation.itemId != null ? Number(r.obligation.itemId) : 0))
      .filter((n) => n > 0);

    // GAP-03 & C-03: تحديث حالة المكافآت الفورية المرتبطة بالمسير إلى PAID للموظفين المسددين فقط في هذه الدفعة
    // (شاملةً البنود ذات الصافي الصفري التي تُقفل عند إتمام صرف المسيّر بالكامل).
    if (paidEmployeeIds.length > 0) {
      await tx
        .update(employeeSpotBonuses)
        .set({ status: "PAID", paidAt: new Date() })
        .where(
          and(
            eq(employeeSpotBonuses.payrollRunId, id),
            eq(employeeSpotBonuses.disbursementType, "PAYROLL_ADDITION"),
            eq(employeeSpotBonuses.status, "APPROVED"),
            inArray(employeeSpotBonuses.employeeId, paidEmployeeIds),
          ),
        );
    }

    if (clientRequestId != null) {
      await recordIdempotencyKey(
        tx,
        "payroll.pay",
        clientRequestId,
        id,
        requestPayloadHash,
      );
    }

    return {
      replayed: false,
      paidItemIds,
      paidEmployeeIds,
      paidReceiptIds,
      paidEventIds,
    };
  });
  const run = await getRun(id);
  return {
    ...run,
    replayed: outcome.replayed,
    paidItemIds: outcome.paidItemIds,
    paidEmployeeIds: outcome.paidEmployeeIds,
    paidReceiptIds: outcome.paidReceiptIds,
    paidEventIds: outcome.paidEventIds,
  };
}

export interface ReturnSalaryPaymentTxOptions {
  prelockedCash?: {
    branchId: number;
    cashBucket: "TREASURY" | "DRAWER";
    shiftId: number | null;
  } | null;
  skipRunStatusReset?: boolean;
  prelockedActorVerified?: boolean;
}

function validateReturnReason(raw: string): string {
  const reason = raw.trim();
  if (reason.length < 5 || reason.length > 255) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "سبب إعادة الراتب مطلوب (من 5 إلى 255 حرفاً).",
    });
  }
  return reason;
}

export async function returnSalaryPaymentTx(
  tx: Tx,
  input: PayrollReturnInput,
  actor: Actor,
  options?: ReturnSalaryPaymentTxOptions,
) {
  const returnedYmd = actualDate(input.returnedAt, "تاريخ إعادة الراتب");
  const reason = validateReturnReason(input.reason);
  if (input.paymentMethod != null) {
    assertNoStrayCashSourceFields(
      supportedReceiptMethod(input.paymentMethod),
      input.cashBucket,
      input.shiftId,
    );
  } else if (input.cashBucket === "TREASURY" && input.shiftId != null) {
    assertNoStrayCashSourceFields("CASH", input.cashBucket, input.shiftId);
  }
  const prelockedCashBranchId = options?.prelockedCash?.branchId ?? null;
  const prelockedCashBucket = options?.prelockedCash?.cashBucket ?? null;
  const prelockedShiftId = options?.prelockedCash?.shiftId ?? null;

  // Step 3: users FOR SHARE MUST precede FOR UPDATE locks on payrollAccountingEvents / payrollObligations / payrollRuns
  if (!options?.prelockedActorVerified) {
    await assertPayrollActiveOwnerChecker(
      tx,
      actor,
      [],
      "إعادة راتب مدفوع",
    );
  }

  const [original] = await tx
    .select({
      event: payrollAccountingEvents,
      receipt: receipts,
      obligation: payrollObligations,
      run: payrollRuns,
    })
    .from(payrollAccountingEvents)
    .leftJoin(receipts, eq(payrollAccountingEvents.receiptId, receipts.id))
    .innerJoin(
      payrollObligations,
      eq(payrollAccountingEvents.obligationId, payrollObligations.id),
    )
    .innerJoin(payrollRuns, eq(payrollAccountingEvents.runId, payrollRuns.id))
    .where(eq(payrollAccountingEvents.id, input.accountingEventId))
    .for("update")
    .limit(1);
  if (!original || original.event.eventKind !== "SALARY_PAYMENT") {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: "حدث دفع الراتب غير موجود.",
    });
  }
  await verifyApprovalSnapshotIfPresentTx(tx, original.run);
  await assertRunPenaltyAllocationsTx(tx, Number(original.run.id));
  await assertZeroNetPenaltySettlementTx(tx, original.run);
  const [itemAccrualReversal] = await tx
    .select({ id: payrollAccountingEvents.id })
    .from(payrollAccountingEvents)
    .where(
      eq(
        payrollAccountingEvents.sourceKey,
        `PAYROLL:ACCRUAL-REV:${Number(original.run.id)}:${Number(original.event.revisionNo)}:${Number(original.obligation.itemId)}`,
      ),
    )
    .limit(1);
  if (itemAccrualReversal) {
    throw new TRPCError({
      code: "CONFLICT",
      message: appErrorMessage({
        what: "تم عكس استحقاق هذا البند مسبقاً",
        why: "لا يمكن إعادة راتب بند تم عكس استحقاقه أو تحويله إلى ذمة موظف",
        doThis: "راجع سجل المعالجة التصحيحية للبند قبل المتابعة",
      }),
    });
  }
  const savedEvidence = readSalarySettlementEvidence(
    original.event.settlementEvidence,
    original.event.sourceHash,
  );
  if (!savedEvidence && !original.receipt)
    throw new TRPCError({
      code: "CONFLICT",
      message: appErrorMessage({
        what: "دليل دفع الراتب التاريخي مفقود.",
        why: "دليل المصدر المحفوظ لا يحقق عقد تسوية الراتب",
        doThis: "راجع الحدث والتخصيص الأصليين مع المحاسب قبل إعادة المحاولة",
      }),
    });
  const actualPayout =
    savedEvidence?.actualPayout ?? original.receipt!.amount;
  if (
    !savedEvidence &&
    (money(actualPayout).isZero() ||
      payrollHash({
        kind: "SALARY_PAYMENT",
        obligationSourceKey: original.obligation.sourceKey,
        amount: money(actualPayout).toFixed(2),
        method: original.receipt!.paymentMethod,
        referenceNumber: original.receipt!.referenceNumber?.trim() || null,
        paymentYmd: toDateStr(
          new Date(
            original.receipt!.voucherDate ?? original.receipt!.createdAt,
          ),
        ),
      }) !== original.event.sourceHash)
  ) {
    throw new TRPCError({
      code: "CONFLICT",
      message: appErrorMessage({
        what: "دليل دفع الراتب التاريخي لا يدعم عكساً آمناً؛ راجع الأصل والتخصيص دون إنشاء صرف جديد.",
        why: "دليل المصدر المحفوظ لا يحقق عقد تسوية الراتب",
        doThis: "راجع الحدث والتخصيص الأصليين مع المحاسب قبل إعادة المحاولة",
      }),
    });
  }
  if (
    savedEvidence &&
    (savedEvidence.kind !== "SALARY_PAYMENT" ||
      savedEvidence.sourceKey !== original.event.sourceKey ||
      savedEvidence.obligationId !== original.obligation.id ||
      savedEvidence.obligationSourceKey !== original.obligation.sourceKey ||
      savedEvidence.runId !== original.run.id ||
      savedEvidence.revisionNo !== original.event.revisionNo ||
      savedEvidence.approvalSnapshotHash !==
        original.run.approvalSnapshotHash)
  ) {
    throw new TRPCError({
      code: "CONFLICT",
      message: appErrorMessage({
        what: "دليل تسوية الراتب لا يطابق المستند الأصلي.",
        why: "دليل المصدر المحفوظ لا يحقق عقد تسوية الراتب",
        doThis: "راجع الحدث والتخصيص الأصليين مع المحاسب قبل إعادة المحاولة",
      }),
    });
  }
  const origMethod = supportedReceiptMethod(
    savedEvidence?.method ?? original.receipt!.paymentMethod,
  );
  const method =
    input.paymentMethod != null
      ? supportedReceiptMethod(input.paymentMethod)
      : origMethod;
  const savedDifference = savedEvidence
    ? money(savedEvidence.signedDifference)
    : money(0);
  if (!savedDifference.isZero() && method !== "CASH") {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "لا يمكن إعادة دفعة راتب مقربة بغير النقد",
        why: "دفعة الراتب الأصلية تضمنت تقريب فئة نقدية 250 د.ع ويجب إعادتها نقداً لعكس فرق التقريب بدقة",
        doThis: "اختر الإعادة نقداً في خزينة الفرع أو درج وردية مفتوحة",
      }),
    });
  }
  const normalizedReturnEvidence = normalizePayrollMethodEvidence(
    method,
    input.referenceNumber ??
      (method === origMethod
        ? (savedEvidence?.referenceNumber ?? original.receipt?.referenceNumber)
        : null),
    input.cardLastFour ??
      (method === "CARD" && origMethod === "CARD"
        ? (savedEvidence?.cardLastFour ?? original.receipt?.cardLastFour)
        : undefined),
  );
  const referenceNumber = normalizedReturnEvidence.referenceNumber;
  const cardLastFour = normalizedReturnEvidence.cardLastFour;
  const [allocation] = await tx
    .select()
    .from(payrollObligationAllocations)
    .where(
      and(
        eq(
          payrollObligationAllocations.accountingEventId,
          Number(original.event.id),
        ),
        eq(payrollObligationAllocations.direction, "APPLY"),
      ),
    )
    .for("update")
    .limit(1);
  if (!allocation) {
    throw new TRPCError({
      code: "CONFLICT",
      message: "تخصيص دفع الراتب مفقود؛ لا يمكن عكسه.",
    });
  }
  if (
    savedEvidence &&
    !money(savedEvidence.entitlementSettled).eq(allocation.amount)
  ) {
    throw new TRPCError({
      code: "CONFLICT",
      message: appErrorMessage({
        what: "تخصيص تسوية الراتب لا يطابق المستحق المحفوظ.",
        why: "دليل المصدر المحفوظ لا يحقق عقد تسوية الراتب",
        doThis: "راجع الحدث والتخصيص الأصليين مع المحاسب قبل إعادة المحاولة",
      }),
    });
  }
  const legacyReturnPayload = {
    kind: "SALARY_PAYMENT_RETURN",
    originalSourceHash: original.event.sourceHash,
    amount: money(actualPayout).toFixed(2),
    method,
    referenceNumber,
    returnedYmd,
    reason,
  };
  const resolvedOrigBucket =
    savedEvidence?.cashBucket ??
    (original.receipt?.cashBucket === "DRAWER" ? "DRAWER" : "TREASURY");
  const resolvedOrigShiftId =
    savedEvidence?.shiftId ??
    (original.receipt?.shiftId != null ? Number(original.receipt.shiftId) : null);
  const returnCashBucket: "TREASURY" | "DRAWER" | null =
    method === "CASH"
      ? (prelockedCashBucket ??
          (input.cashBucket ?? resolvedOrigBucket))
      : null;
  const returnShiftId: number | null =
    method === "CASH" && returnCashBucket === "DRAWER"
      ? (prelockedShiftId ?? input.shiftId ?? resolvedOrigShiftId)
      : null;
  const posting = payrollSettlementPosting({
    kind: "SALARY",
    direction: "IN",
    paymentMethod: method,
    amount: money(actualPayout),
    cashBucket: returnCashBucket,
    entitlementAmount: savedEvidence
      ? money(savedEvidence.entitlementSettled)
      : undefined,
  });
  const sourceKey = `PAYROLL:NET-RETURN:${Number(original.event.id)}`;
  const returnEvidence: SalarySettlementEvidence | null = savedEvidence
    ? (() => {
        const { cardLastFour: _omitCardLast4, ...baseSaved } = savedEvidence;
        return {
          ...baseSaved,
          kind: "SALARY_PAYMENT_RETURN" as const,
          sourceKey,
          reason,
          originalSourceHash: original.event.sourceHash,
          method,
          roundingRule:
            method === "CASH"
              ? ("IQD_250_HALF_UP_V1" as const)
              : ("EXACT_V1" as const),
          cashBucket: returnCashBucket,
          shiftId: returnShiftId,
          referenceNumber,
          ...(method === "CARD" && cardLastFour !== referenceNumber
            ? { cardLastFour }
            : {}),
          paymentYmd: returnedYmd,
          postingProfile: "PAYMENT_IN_PAYROLL_NET_RETURN" as const,
          components: salaryEvidenceComponents(posting.source),
        };
      })()
    : null;
  const replayHash = payrollHash(returnEvidence ?? legacyReturnPayload);
  if (returnEvidence)
    readSalarySettlementEvidence(returnEvidence, replayHash);
  const [existingReturn] = await tx
    .select({
      id: payrollAccountingEvents.id,
      sourceHash: payrollAccountingEvents.sourceHash,
      settlementEvidence: payrollAccountingEvents.settlementEvidence,
      event: payrollAccountingEvents,
      receipt: receipts,
      allocation: payrollObligationAllocations,
    })
    .from(payrollAccountingEvents)
    .leftJoin(receipts, eq(payrollAccountingEvents.receiptId, receipts.id))
    .leftJoin(
      payrollObligationAllocations,
      and(
        eq(
          payrollObligationAllocations.accountingEventId,
          payrollAccountingEvents.id,
        ),
        eq(payrollObligationAllocations.direction, "REVERSE"),
      ),
    )
    .where(
      eq(payrollAccountingEvents.reversalOfId, Number(original.event.id)),
    )
    .for("update")
    .limit(1);
  const originBranchId = Number(original.obligation.branchIdSnapshot);
  const effectivePayingBranchId = Number(
    savedEvidence?.payingBranchId ??
      original.receipt?.branchId ??
      original.event.branchIdSnapshot ??
      originBranchId,
  );
  if (
    !existingReturn &&
    method === "CASH" &&
    money(actualPayout).gt(0) &&
    prelockedCashBranchId !== effectivePayingBranchId
  ) {
    throw new TRPCError({
      code: "CONFLICT",
      message: "تغيّر مصدر إعادة الراتب أثناء قفل النقد؛ أعد المحاولة.",
    });
  }
  assertSalaryReceiptEvidence(savedEvidence, {
    ...original,
    reversed: existingReturn != null,
  });
  if (existingReturn) {
    const existingEvidence = readSalarySettlementEvidence(
      existingReturn.settlementEvidence,
      existingReturn.sourceHash,
    );
    assertSalaryReceiptEvidence(existingEvidence, {
      ...existingReturn,
      obligation: original.obligation,
      reversed: false,
    });
    if (
      !existingReturn.allocation ||
      existingReturn.allocation.reversalOfId !== allocation.id ||
      existingReturn.allocation.obligationId !== allocation.obligationId ||
      !money(existingReturn.allocation.amount).eq(allocation.amount)
    ) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "تخصيص إعادة الراتب لا يطابق الأصل",
          why: "رابط العكس أو المبلغ المحفوظ غير متطابق",
          doThis: "راجع التخصيص الأصلي مع المحاسب",
        }),
      });
    }
    if (existingReturn.sourceHash !== replayHash) {
      throw new TRPCError({
        code: "CONFLICT",
        message:
          "محاولة إعادة دفع الراتب لا تطابق السبب أو التاريخ أو الدليل المحفوظ.",
      });
    }
    if (!options?.skipRunStatusReset) {
      const salaryObligations = await tx
        .select({ remaining: payrollObligations.remainingAmount })
        .from(payrollObligations)
        .where(
          and(
            eq(payrollObligations.runId, Number(original.run.id)),
            eq(payrollObligations.revisionNo, Number(original.run.revisionNo)),
            eq(payrollObligations.kind, "SALARY_NET"),
          ),
        );
      if (
        salaryObligations.some((obligation) =>
          money(obligation.remaining).gt(0),
        )
      ) {
        await tx
          .update(payrollRuns)
          .set({ status: "approved", paidAt: null, paidBy: null })
          .where(eq(payrollRuns.id, Number(original.run.id)));
      }
    }
    return {
      replayed: true,
      eventId: Number(existingReturn.id),
      receiptId: existingReturn.receipt ? Number(existingReturn.receipt.id) : null,
      runId: Number(original.run.id),
      allReturned: false,
    };
  }
  if (original.receipt && original.receipt.status !== "COMPLETED") {
    throw new TRPCError({
      code: "CONFLICT",
      message: "إيصال دفع الراتب سبق عكسه أو ليس مكتملاً.",
    });
  }
  const originalYmd =
    savedEvidence?.paymentYmd ??
    toDateStr(
      new Date(original.receipt!.voucherDate ?? original.receipt!.createdAt),
    );
  if (returnedYmd < originalYmd) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "تاريخ إعادة الراتب لا يسبق تاريخ دفعه.",
    });
  }
  const receiptAmount = money(actualPayout);
  const branchId = effectivePayingBranchId;
  const isInterbranchReturn =
    effectivePayingBranchId !== originBranchId && receiptAmount.gt(0);
  const receiptResult = receiptAmount.gt(0)
    ? await tx.insert(receipts).values({
        branchId,
        shiftId: returnShiftId,
        cashBucket: returnCashBucket,
        direction: "IN",
        amount: toDbMoney(receiptAmount),
        paymentMethod: method,
        referenceNumber,
        cardLastFour: method === "CARD" ? cardLastFour : null,
        status: "COMPLETED",
        approvalStatus: "APPROVED",
        approvedBy: actor.userId,
        approvedAt: new Date(),
        partyType: "OTHER",
        partyId: null,
        counterpartyName:
          original.receipt?.counterpartyName ??
          `موظف #${original.obligation.employeeId}`,
        voucherDate: new Date(`${returnedYmd}T00:00:00.000Z`),
        description: `إعادة راتب مدفوع — مسيّر ${original.run.period}`,
        ...(isInterbranchReturn
          ? {
              internalNote: `استرداد راتب مركزي للفرع #${effectivePayingBranchId} وعكس التسوية لفرع الموظف #${originBranchId}`,
            }
          : {}),
        createdBy: actor.userId,
      })
    : null;
  const receiptId = receiptResult ? extractInsertId(receiptResult) : null;
  const occurredAt = new Date(`${returnedYmd}T12:00:00.000Z`);
  const event = await postPayrollAccountingEvent(tx, {
    runId: Number(original.run.id),
    obligationId: Number(original.obligation.id),
    branchId,
    revisionNo: Number(original.event.revisionNo),
    eventKind: "SALARY_PAYMENT_RETURN",
    receiptId,
    reversalOfId: Number(original.event.id),
    sourceKey,
    settlementEvidence: returnEvidence,
    sourceHashPayload: returnEvidence ?? legacyReturnPayload,
    occurredAt,
    actorUserId: actor.userId,
    entryType: posting.entryType,
    amount: receiptAmount,
    paymentMethod: method,
    postingIntent: posting.intent,
    postingSourceComponents: posting.source,
    notes: isInterbranchReturn
      ? `إعادة راتب مدفوع مركزي (فرع #${originBranchId}) — مسيّر ${original.run.period} — السبب: ${reason}`
      : `إعادة راتب مدفوع — مسيّر ${original.run.period} — السبب: ${reason}`,
  });
  const obligationRestoredAmount = money(allocation.amount);
  if (isInterbranchReturn) {
    await postPayrollSalaryInterbranchTransferTx(tx, {
      fromBranchId: effectivePayingBranchId,
      toBranchId: originBranchId,
      amount: obligationRestoredAmount,
      dedupeSuffix: `RET:${sourceKey}`,
      occurredAt,
      actorUserId: actor.userId,
      notes: `عكس تسوية صرف مركزي عند إعادة راتب — مسيّر ${original.run.period}`,
    });
  }
  await tx.insert(payrollObligationAllocations).values({
    obligationId: Number(original.obligation.id),
    accountingEventId: event.eventId,
    direction: "REVERSE",
    amount: toDbMoney(obligationRestoredAmount),
    reversalOfId: Number(allocation.id),
    sourceKey: `PAYROLL:ALLOC:${sourceKey}`,
    occurredAt,
    createdBy: actor.userId,
  });
  const remaining = round2(
    money(original.obligation.remainingAmount).plus(obligationRestoredAmount),
  );
  if (remaining.gt(money(original.obligation.originalAmount))) {
    throw new TRPCError({
      code: "CONFLICT",
      message: "إعادة الراتب تتجاوز أصل الالتزام.",
    });
  }
  await tx
    .update(payrollObligations)
    .set({
      remainingAmount: toDbMoney(remaining),
      status: remaining.eq(money(original.obligation.originalAmount))
        ? "OPEN"
        : "PARTIAL",
    })
    .where(eq(payrollObligations.id, Number(original.obligation.id)));
  if (original.receipt)
    await tx
      .update(receipts)
      .set({ status: "REVERSED" })
      .where(eq(receipts.id, original.receipt.id));

  const salaryObligations = await tx
    .select({
      original: payrollObligations.originalAmount,
      remaining: payrollObligations.remainingAmount,
    })
    .from(payrollObligations)
    .where(
      and(
        eq(payrollObligations.runId, Number(original.run.id)),
        eq(payrollObligations.revisionNo, Number(original.run.revisionNo)),
        eq(payrollObligations.kind, "SALARY_NET"),
      ),
    );
  const allReturned = salaryObligations.every((obligation) =>
    money(obligation.original).eq(money(obligation.remaining)),
  );
  if (!options?.skipRunStatusReset) {
    // A run is paid only while every current salary obligation is settled.
    // Returning one employee's payment therefore reopens the run immediately.
    await tx
      .update(payrollRuns)
      .set({ status: "approved", paidAt: null, paidBy: null })
      .where(eq(payrollRuns.id, Number(original.run.id)));
  }
  if (
    method === "CASH" &&
    returnCashBucket === "DRAWER" &&
    returnShiftId != null &&
    receiptAmount.gt(0)
  ) {
    const [retShift] = await tx
      .select({ userId: shifts.userId })
      .from(shifts)
      .where(eq(shifts.id, returnShiftId))
      .limit(1);
    if (retShift) {
      await notifyForeignShiftOwnerIfApplicableTx(
        tx,
        {
          paymentMethod: "CASH",
          cashBucket: "DRAWER",
          shiftId: returnShiftId,
          shiftOwnerUserId: Number(retShift.userId),
          isForeignShift: Number(retShift.userId) !== Number(actor.userId),
          branchId,
          direction: "IN",
          amountDb: toDbMoney(receiptAmount),
        },
        {
          actorUserId: actor.userId,
          entityType: "payrollAccountingEvent",
          entityId: event.eventId,
          occurrenceId: `payroll-ret:${event.eventId}:shift:${returnShiftId}`,
          eventKey: `hr.foreign_shift_cash:payroll-ret:${event.eventId}`,
          summary: `إعادة راتب مدفوع — مسيّر ${original.run.period}`,
        },
      );
    }
  }
  const returnedPenaltyRows = await tx.select({ penaltyId: payrollPenaltyAllocations.penaltyId })
    .from(payrollPenaltyAllocations).where(eq(payrollPenaltyAllocations.runId, Number(original.run.id))).for("share");
  await refreshPenaltyStatesTx(tx, returnedPenaltyRows.map((row) => Number(row.penaltyId)));
  // C-03: إعادة المكافآت الفورية المضافة للراتب للموظف المُعاد راتبه إلى APPROVED (مع بقاء payrollRunId طالما المسيّر معتمداً)
  await tx
    .update(employeeSpotBonuses)
    .set({ status: "APPROVED", paidAt: null })
    .where(
      and(
        eq(employeeSpotBonuses.payrollRunId, Number(original.run.id)),
        eq(
          employeeSpotBonuses.employeeId,
          Number(original.obligation.employeeId),
        ),
        eq(employeeSpotBonuses.disbursementType, "PAYROLL_ADDITION"),
        eq(employeeSpotBonuses.status, "PAID"),
      ),
    );
  return {
    replayed: false,
    eventId: event.eventId,
    receiptId,
    runId: Number(original.run.id),
    allReturned,
  };
}

export async function returnSalaryPayment(
  input: PayrollReturnInput,
  actor: Actor,
) {
  actualDate(input.returnedAt, "تاريخ إعادة الراتب");
  validateReturnReason(input.reason);
  if (input.paymentMethod != null) {
    assertNoStrayCashSourceFields(
      supportedReceiptMethod(input.paymentMethod),
      input.cashBucket,
      input.shiftId,
    );
  } else if (input.cashBucket === "TREASURY" && input.shiftId != null) {
    assertNoStrayCashSourceFields("CASH", input.cashBucket, input.shiftId);
  }
  return withTx(async (tx) => {
    const [returnPreview] = await tx
      .select({ id: payrollAccountingEvents.id })
      .from(payrollAccountingEvents)
      .where(eq(payrollAccountingEvents.reversalOfId, input.accountingEventId))
      .limit(1);
    const [cashPreview] = await tx
      .select({
        eventKind: payrollAccountingEvents.eventKind,
        eventBranchId: payrollAccountingEvents.branchIdSnapshot,
        createdBy: payrollAccountingEvents.createdBy,
        settlementEvidence: payrollAccountingEvents.settlementEvidence,
        sourceHash: payrollAccountingEvents.sourceHash,
        paymentMethod: receipts.paymentMethod,
        amount: receipts.amount,
        cashBucket: receipts.cashBucket,
        shiftId: receipts.shiftId,
        receiptBranchId: receipts.branchId,
        branchId: payrollObligations.branchIdSnapshot,
      })
      .from(payrollAccountingEvents)
      .leftJoin(receipts, eq(payrollAccountingEvents.receiptId, receipts.id))
      .innerJoin(
        payrollObligations,
        eq(payrollAccountingEvents.obligationId, payrollObligations.id),
      )
      .where(eq(payrollAccountingEvents.id, input.accountingEventId))
      .limit(1);
    if (!cashPreview || cashPreview.eventKind !== "SALARY_PAYMENT") {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "حدث دفع الراتب غير موجود",
          why: `لا يوجد حدث صرف راتب صالح بالرقم #${input.accountingEventId}`,
          doThis: "حدّث شاشة عمليات الاستحقاق واختر دفعة راتب قائمة لإعادتها",
        }),
      });
    }
    let previewSavedEv: SalarySettlementEvidence | null = null;
    try {
      previewSavedEv = readSalarySettlementEvidence(
        cashPreview.settlementEvidence,
        cashPreview.sourceHash,
      );
    } catch {
      previewSavedEv = null;
    }
    let prelockedCash: ReturnSalaryPaymentTxOptions["prelockedCash"] = null;
    const effectiveReturnMethod =
      input.paymentMethod ??
      previewSavedEv?.method ??
      cashPreview.paymentMethod ??
      null;
    if (
      effectiveReturnMethod === "CASH" ||
      effectiveReturnMethod === "CARD" ||
      effectiveReturnMethod === "TRANSFER" ||
      effectiveReturnMethod === "WALLET"
    ) {
      assertNoStrayCashSourceFields(
        effectiveReturnMethod,
        input.cashBucket,
        input.shiftId,
      );
    }
    const previewPayoutAmt = money(
      previewSavedEv?.actualPayout ?? cashPreview.amount ?? 0,
    );
    const previewOriginBranchId = Number(cashPreview.branchId);
    const previewPayingBranchId = Number(
      previewSavedEv?.payingBranchId ??
        cashPreview.receiptBranchId ??
        cashPreview.eventBranchId ??
        cashPreview.branchId,
    );
    const returnLockBranchIds = Array.from(
      new Set([previewOriginBranchId, previewPayingBranchId]),
    ).sort((a, b) => a - b);
    if (
      !returnPreview &&
      effectiveReturnMethod === "CASH" &&
      previewPayoutAmt.gt(0)
    ) {
      const prelockedCashBranchId = previewPayingBranchId;
      let prelockedCashBucket: "TREASURY" | "DRAWER";
      let prelockedShiftId: number | null;
      const origBucket =
        previewSavedEv?.cashBucket ??
        (cashPreview.cashBucket === "DRAWER" ? "DRAWER" : "TREASURY");
      const origShiftId =
        previewSavedEv?.shiftId ??
        (cashPreview.shiftId != null ? Number(cashPreview.shiftId) : null);
      const desiredBucket = input.cashBucket ?? origBucket;
      if (desiredBucket === "DRAWER") {
        const candidateShiftId = input.shiftId ?? origShiftId;
        if (candidateShiftId == null) {
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message: appErrorMessage({
              what: "تعذر اعادة الراتب الى درج الوردية",
              why: "معرف الوردية غير محدد لاستقبال النقد المرتجع في الدرج",
              doThis: "اختر وردية مفتوحة للفرع او استلم النقد في الخزينة الرئيسية",
            }),
          });
        }
        const [shiftRow] = await tx
          .select({ id: shifts.id, status: shifts.status, branchId: shifts.branchId })
          .from(shifts)
          .where(eq(shifts.id, Number(candidateShiftId)))
          .limit(1);
        if (input.cashBucket === "DRAWER" || shiftRow?.status === "OPEN") {
          prelockedCashBucket = "DRAWER";
          prelockedShiftId = Number(candidateShiftId);
        } else {
          // الوردية الاصلية اغلقت ورحل رصيدها، فيقبض المرتجع في الخزينة ما لم يحدد المستخدم وردية مفتوحة.
          prelockedCashBucket = "TREASURY";
          prelockedShiftId = null;
        }
      } else {
        prelockedCashBucket = "TREASURY";
        prelockedShiftId = null;
      }
      // Step 1: monthCloseSequence + branches FOR UPDATE (sorted ASC across paying & origin branches)
      for (const b of returnLockBranchIds) {
        await lockBranchMonthCloseGate(tx, b);
      }
      // Step 2: Cash Source (shifts/branches FOR UPDATE -> cashDailyReconciliations FOR UPDATE)
      await lockMaterializedCashReceiptSourceForWrite(tx, {
        branchId: prelockedCashBranchId,
        shiftId: prelockedShiftId,
        cashBucket: prelockedCashBucket,
        paymentMethod: "CASH",
        status: "COMPLETED",
        approvalStatus: "APPROVED",
      });
      prelockedCash = {
        branchId: prelockedCashBranchId,
        cashBucket: prelockedCashBucket,
        shiftId: prelockedShiftId,
      };
    } else if (
      !returnPreview &&
      previewPayingBranchId !== previewOriginBranchId &&
      previewPayoutAmt.gt(0)
    ) {
      for (const b of returnLockBranchIds) {
        await lockBranchMonthCloseGate(tx, b);
      }
    }
    // Step 3: users FOR SHARE BEFORE domain rows FOR UPDATE
    await assertPayrollActiveOwnerChecker(
      tx,
      actor,
      [cashPreview.createdBy],
      "إعادة راتب مدفوع",
    );
    return returnSalaryPaymentTx(tx, input, actor, {
      prelockedCash,
      prelockedActorVerified: true,
    });
  });
}
