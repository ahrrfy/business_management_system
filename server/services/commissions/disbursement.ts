import Decimal from "decimal.js";
import { TRPCError } from "@trpc/server";
import { and, asc, eq, gt, inArray, like, or } from "drizzle-orm";
import { appErrorMessage } from "@shared/errors";
import { fullEmployeeName } from "@shared/hr";
import {
  inboundPaymentRejectionMessage,
  isInboundPaymentMethodEnabled,
} from "@shared/inboundPaymentPolicy";
import {
  commissionRunLines,
  commissionRuns,
  employees,
  payrollItems,
  payrollRuns,
  receipts,
} from "../../../drizzle/schema";
import type { DB, Tx } from "../../db";
import { extractInsertId } from "../../lib/insertId";
import {
  createPostingIntent,
  signedPostingLines,
  type PostingSourceComponents,
} from "../accounting/postingEngine";
import { logAuditTx } from "../auditService";
import { loadCurrentOperationalAuthorityTx } from "../authorization/currentOperationalAuthority";
import { todayUtcDate } from "../businessDay";
import {
  notifyForeignShiftOwnerIfApplicableTx,
  resolveEmployeeMoneyRailTx,
  type EmployeeMoneyPaymentMethod,
} from "../hr/employeeMoneyRail";
import {
  checkIdempotency,
  idempotencyHash,
  recordIdempotencyKey,
} from "../idempotency";
import { postEntry } from "../ledgerService";
import { money, round2, toDbMoney } from "../money";
import { assertPeriodOpen } from "../periodLockService";
import {
  lockBranchMonthCloseGate,
  lockFinancialPostingGate,
} from "../reports/monthCloseGate";
import { withTx, type Actor } from "../tx";
import { computeSignature, nextVoucherNumber } from "../voucher/helpers";
import { assertDigitalCommissionPayoutReady } from "./digitalReconciliation";

export const STANDALONE_COMMISSION_DISBURSED_MARKER =
  "[COMMISSION_STANDALONE_DISBURSED]";

export function commissionLinePayoutRef(
  runId: number,
  lineId: number,
  attempt = 1,
): string {
  return attempt > 1
    ? `COMM-RUN-${runId}-L${lineId}-A${attempt}`
    : `COMM-RUN-${runId}-L${lineId}`;
}

export function commissionLineReversalRef(
  runId: number,
  lineId: number,
  originalReceiptId: number,
): string {
  return `COMM-RUN-REV-${runId}-L${lineId}-R${originalReceiptId}`;
}

export function commissionLineDedupeKey(
  runId: number,
  lineId: number,
  attempt = 1,
): string {
  return attempt > 1
    ? `COMMISSION_PAYOUT:${runId}:${lineId}:A${attempt}`
    : `COMMISSION_PAYOUT:${runId}:${lineId}`;
}

export function commissionLineReversalDedupeKey(
  runId: number,
  lineId: number,
  originalReceiptId: number,
): string {
  return `COMMISSION_PAYOUT_REV:${runId}:${lineId}:${originalReceiptId}`;
}

export interface StandaloneCommissionLineReceipt {
  lineId: number;
  receiptId: number;
  branchId: number | null;
  voucherNumber: string | null;
  amount: string;
  paymentMethod: string;
  cashBucket: string | null;
  paidAt: Date | null;
  referenceNumber?: string | null;
}

function parsePayoutLineRef(
  ref: string,
  runId: number,
): { lineId: number; attempt: number } | null {
  const m = new RegExp(`^COMM-RUN-${runId}-L(\\d+)(?:-A(\\d+))?$`).exec(ref);
  if (!m) return null;
  const lineId = Number(m[1]);
  const attempt = m[2] ? Number(m[2]) : 1;
  if (!Number.isInteger(lineId) || lineId <= 0) return null;
  if (!Number.isInteger(attempt) || attempt <= 0) return null;
  return { lineId, attempt };
}

function parseReversalOriginalReceiptId(
  ref: string,
  internalNote: string | null | undefined,
  runId: number,
): number | null {
  const m = new RegExp(`^COMM-RUN-REV-${runId}-L\\d+-R(\\d+)$`).exec(ref);
  if (m) {
    const id = Number(m[1]);
    if (Number.isInteger(id) && id > 0) return id;
  }
  if (internalNote) {
    try {
      const parsed = JSON.parse(internalNote) as { originalReceiptId?: unknown };
      const id = Number(parsed.originalReceiptId);
      if (Number.isInteger(id) && id > 0) return id;
    } catch {
      // ignore malformed JSON
    }
  }
  return null;
}

export async function getStandaloneDisbursedLinesMap(
  runner: DB | Tx,
  runId: number,
): Promise<Map<number, StandaloneCommissionLineReceipt>> {
  const outPrefix = `COMM-RUN-${runId}-L`;
  const revPrefix = `COMM-RUN-REV-${runId}-L`;
  const rows = await runner
    .select({
      id: receipts.id,
      direction: receipts.direction,
      branchId: receipts.branchId,
      cashBucket: receipts.cashBucket,
      referenceNumber: receipts.referenceNumber,
      voucherNumber: receipts.voucherNumber,
      amount: receipts.amount,
      paymentMethod: receipts.paymentMethod,
      executedAt: receipts.executedAt,
      createdAt: receipts.createdAt,
      internalNote: receipts.internalNote,
    })
    .from(receipts)
    .where(
      and(
        eq(receipts.status, "COMPLETED"),
        eq(receipts.approvalStatus, "APPROVED"),
        or(
          like(receipts.referenceNumber, `${outPrefix}%`),
          like(receipts.referenceNumber, `${revPrefix}%`),
        ),
      ),
    )
    .orderBy(asc(receipts.id));

  const reversedOriginalIds = new Set<number>();
  for (const r of rows) {
    const ref = String(r.referenceNumber ?? "");
    if (ref.startsWith(revPrefix) || r.direction === "IN") {
      const origId = parseReversalOriginalReceiptId(ref, r.internalNote, runId);
      if (origId != null) reversedOriginalIds.add(origId);
    }
  }

  const map = new Map<number, StandaloneCommissionLineReceipt>();
  for (const r of rows) {
    const ref = String(r.referenceNumber ?? "");
    if (ref.startsWith(revPrefix) || r.direction === "IN") continue;
    const parsed = parsePayoutLineRef(ref, runId);
    if (!parsed) continue;
    if (reversedOriginalIds.has(Number(r.id))) continue;
    map.set(parsed.lineId, {
      lineId: parsed.lineId,
      receiptId: Number(r.id),
      branchId: r.branchId != null ? Number(r.branchId) : null,
      voucherNumber: r.voucherNumber ?? null,
      amount: String(r.amount),
      paymentMethod: r.paymentMethod,
      cashBucket: r.cashBucket ?? null,
      paidAt: r.executedAt ?? r.createdAt ?? null,
      referenceNumber: ref,
    });
  }
  return map;
}

export interface DisburseCommissionRunInput {
  runId: number;
  lineIds?: number[];
  branchId?: number | null;
  paymentMethod?: EmployeeMoneyPaymentMethod;
  cashBucket?: "TREASURY" | "DRAWER" | null;
  shiftId?: number | null;
  referenceNumber?: string | null;
  cardLastFour?: string | null;
  note?: string | null;
  clientRequestId: string;
}

export interface DisburseCommissionRunResult {
  runId: number;
  period: string;
  disbursedCount: number;
  totalDisbursedAmount: string;
  fullyDisbursed: boolean;
  receiptIds: number[];
  replayed?: boolean;
}

function normalizeDisbursementRailInput(
  input: DisburseCommissionRunInput,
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
        what: "طريقة صرف العمولات غير مدعومة",
        why: inboundPaymentRejectionMessage(rawMethod),
        doThis: "اختر النقد أو البطاقة أو التحويل المصرفي أو المحفظة الإلكترونية",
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
            why: "صرف العمولات بالبطاقة يتطلب آخر 4 أرقام للبطاقة أو رقم مرجع العملية",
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
              ? "صرف العمولات عبر المحفظة الإلكترونية يتطلب رقم مرجع العملية"
              : "صرف العمولات عبر التحويل المصرفي يتطلب رقم الحوالة أو الإشعار",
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
        why: "الصرف النقدي للعمولات يتطلب تحديد الخزينة أو درج الوردية",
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

/**
 * مسار صرف العمولات المستقل (Standalone Commission Disbursement Rail):
 * يصرف العمولات المعتمدة غير الملتقطة في مسيّر رواتب دون أيّ تعارض مع سريان وصرف الرواتب،
 * مع حارس منع ازدواج الدفع (سواء أُعيد توليد الرواتب أو تكرّر طلب الصرف).
 */
export async function disburseCommissionRun(
  input: DisburseCommissionRunInput,
  actor: Actor & { role?: string; isOwner?: boolean },
): Promise<DisburseCommissionRunResult> {
  const clientRequestId = input.clientRequestId.trim();
  if (clientRequestId.length < 6) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "معرّف عدم التكرار مطلوب",
        why: "يجب تمرير معرّف طلب صالح لمنع تكرار صرف العمولات",
        doThis: "أعد المحاولة من شاشة تشغيلات العمولة",
      }),
    });
  }

  return withTx(async (tx) => {
    const authority = await loadCurrentOperationalAuthorityTx(tx, actor.userId);
    if (!authority.isOwner && actor.role !== "admin") {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: appErrorMessage({
          what: "صرف العمولات المستقل محصور بالمالك أو مدير النظام",
          why: "صرف كشف عمولات الشركة خارج مسيّر الرواتب إجراء مالي مركزي",
          doThis: "اطلب من المالك أو مدير النظام تنفيذ صرف العمولات المستقل",
        }),
      });
    }

    const normalizedRail = normalizeDisbursementRailInput(
      input,
      authority.isOwner ? "TREASURY" : "DRAWER",
    );

    const [previewRun] = await tx
      .select({
        id: commissionRuns.id,
        period: commissionRuns.period,
        status: commissionRuns.status,
        payrollRunId: commissionRuns.payrollRunId,
      })
      .from(commissionRuns)
      .where(eq(commissionRuns.id, input.runId))
      .limit(1);

    if (!previewRun) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "تشغيلة العمولات غير موجودة",
          why: `لم يُعثر على تشغيلة عمولات بالمعرّف #${input.runId}`,
          doThis: "حدّث شاشة تشغيلات العمولة واختر تشغيلة صالحة",
        }),
      });
    }

    const requestedLineIdSet =
      input.lineIds && input.lineIds.length > 0
        ? new Set(input.lineIds.map(Number))
        : null;

    const previewLines = await tx
      .select({
        id: commissionRunLines.id,
        employeeId: commissionRunLines.employeeId,
        lineBranchId: commissionRunLines.branchId,
        empBranchId: employees.branchId,
        commissionAmount: commissionRunLines.commissionAmount,
      })
      .from(commissionRunLines)
      .leftJoin(employees, eq(employees.id, commissionRunLines.employeeId))
      .where(
        and(
          eq(commissionRunLines.runId, input.runId),
          gt(commissionRunLines.commissionAmount, "0"),
        ),
      )
      .orderBy(asc(commissionRunLines.id));

    const explicitBranchId =
      input.branchId != null && Number(input.branchId) > 0
        ? Number(input.branchId)
        : null;

    const resolveLineBranchId = (row: {
      lineBranchId: number | null;
      empBranchId: number | null;
    }): number => {
      const bId = Number(
        explicitBranchId ??
          row.lineBranchId ??
          row.empBranchId ??
          actor.branchId ??
          0,
      );
      if (!Number.isInteger(bId) || bId <= 0) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: appErrorMessage({
            what: "تعذّر تحديد فرع صرف العمولة",
            why: "أحد المستفيدين في كشف العمولة غير مرتبط بفرع عمل صالح ولم يُحدَّد فرع الخزينة للصرف",
            doThis: "اختر فرع الصرف في نافذة صرف العمولات ثم أعد المحاولة",
          }),
        });
      }
      return bId;
    };

    const candidatePreviewLines = requestedLineIdSet
      ? previewLines.filter((l) => requestedLineIdSet.has(Number(l.id)))
      : previewLines;

    if (
      normalizedRail.paymentMethod === "CASH" &&
      normalizedRail.cashBucket === "DRAWER"
    ) {
      const distinctDrawerBranches = new Set(
        candidatePreviewLines.map((l) => resolveLineBranchId(l)),
      );
      if (distinctDrawerBranches.size > 1 && explicitBranchId == null) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: appErrorMessage({
            what: "الصرف من درج الوردية متعدد الفروع يتطلب تحديد فرع الوردية",
            why: "بنود العمولات المحددة موزعة على أكثر من فرع بينما درج الكاشير ينتمي لفرع واحد",
            doThis: "حدّد فرع الصرف وورديته المفتوحة أو اختر الصرف من الخزينة",
          }),
        });
      }
    }

    const branchTotalsPreview = new Map<number, Decimal>();
    for (const l of candidatePreviewLines) {
      const bId = resolveLineBranchId(l);
      branchTotalsPreview.set(
        bId,
        round2((branchTotalsPreview.get(bId) ?? money(0)).plus(money(l.commissionAmount))),
      );
    }
    const sortedBranchIds = Array.from(branchTotalsPreview.keys()).sort(
      (a, b) => a - b,
    );

    // Step 1: Financial posting gate + monthCloseSequence gates in ascending branch order
    await lockFinancialPostingGate(tx);
    for (const bId of sortedBranchIds) {
      await lockBranchMonthCloseGate(tx, bId);
    }
    await assertPeriodOpen(tx, new Date());

    // Step 2 & 3: Pre-lock cash sources / money rails in ascending branch order (deferring live cash check)
    const railByBranch = new Map<
      number,
      Awaited<ReturnType<typeof resolveEmployeeMoneyRailTx>>
    >();
    for (const bId of sortedBranchIds) {
      const previewAmt = branchTotalsPreview.get(bId) ?? money("1.00");
      const rail = await resolveEmployeeMoneyRailTx(
        tx,
        {
          userId: actor.userId,
          branchId: actor.branchId,
          role: actor.role ?? authority.role,
          isOwner: authority.isOwner,
        },
        {
          direction: "OUT",
          branchId: bId,
          amount: previewAmt.gt(0) ? previewAmt : money("1.00"),
          paymentMethod: normalizedRail.paymentMethod,
          cashBucket: normalizedRail.cashBucket,
          shiftId: normalizedRail.shiftId,
          referenceNumber: normalizedRail.referenceNumber,
          cardLastFour: normalizedRail.cardLastFour,
          allowAnyOpenBranchShiftForOwner: true,
          makerUserIds: [actor.userId],
          operation: "صرف عمولات مستقلة",
          deferLiveCashCheck: true,
        },
      );
      railByBranch.set(bId, rail);
    }

    // Step 6: Global lock order shared with payroll/commissions: payrollRuns(period) -> commissionRuns
    const [lockedPayroll] = await tx
      .select({
        id: payrollRuns.id,
        status: payrollRuns.status,
        revisionNo: payrollRuns.revisionNo,
        notes: payrollRuns.notes,
      })
      .from(payrollRuns)
      .where(eq(payrollRuns.period, previewRun.period))
      .for("update")
      .limit(1);

    const [run] = await tx
      .select()
      .from(commissionRuns)
      .where(eq(commissionRuns.id, input.runId))
      .for("update")
      .limit(1);

    if (!run) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "تشغيلة العمولات غير موجودة",
          why: `لم يُعثر على تشغيلة عمولات بالمعرّف #${input.runId}`,
          doThis: "حدّث شاشة تشغيلات العمولة واختر تشغيلة صالحة",
        }),
      });
    }
    if (run.period !== previewRun.period) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "تغيّرت فترة تشغيلة العمولات أثناء الصرف",
          why: "جرى تعديل بيانات التشغيلة بالتزامن مع عملية الصرف",
          doThis: "حدّث الشاشة وتحقق من الفترة قبل إعادة المحاولة",
        }),
      });
    }

    const payloadHash = idempotencyHash({
      runId: input.runId,
      lineIds: requestedLineIdSet
        ? Array.from(requestedLineIdSet).sort((a, b) => a - b)
        : "ALL",
      branchId: explicitBranchId,
      paymentMethod: normalizedRail.paymentMethod,
      cashBucket: normalizedRail.cashBucket,
      shiftId: normalizedRail.shiftId,
      referenceNumber: normalizedRail.referenceNumber,
      cardLastFour: normalizedRail.cardLastFour,
    });

    const existingOpRunId = await checkIdempotency(
      tx,
      "commissions.runs.disburse",
      clientRequestId,
      payloadHash,
    );
    if (existingOpRunId != null) {
      const paidMap = await getStandaloneDisbursedLinesMap(tx, input.runId);
      const allPos = await tx
        .select({ id: commissionRunLines.id })
        .from(commissionRunLines)
        .where(
          and(
            eq(commissionRunLines.runId, input.runId),
            gt(commissionRunLines.commissionAmount, "0"),
          ),
        );
      let replaySum = money(0);
      const replayIds: number[] = [];
      for (const [lid, rec] of Array.from(paidMap.entries())) {
        if (!requestedLineIdSet || requestedLineIdSet.has(lid)) {
          replaySum = replaySum.plus(money(rec.amount));
          replayIds.push(rec.receiptId);
        }
      }
      return {
        runId: input.runId,
        period: run.period,
        disbursedCount: replayIds.length,
        totalDisbursedAmount: toDbMoney(round2(replaySum)),
        fullyDisbursed:
          allPos.length > 0 && allPos.every((r) => paidMap.has(Number(r.id))),
        receiptIds: replayIds,
        replayed: true,
      };
    }

    if (run.status !== "approved") {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "لا يمكن صرف تشغيلة عمولات غير معتمدة",
          why: "التشغيلة ما زالت بحالة مسودة ولم تُعتمد على مستوى الشركة بعد",
          doThis: "اعتمد تشغيلة العمولات أولاً ثم نفّذ الصرف المستقل",
        }),
      });
    }
    if (run.payrollRunId != null) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "تشغيلة العمولات مُلتقطة في مسيّر الرواتب بالفعل",
          why: `هذه التشغيلة مرتبطة بمسيّر الرواتب #${run.payrollRunId} لمنع ازدواج الدفع`,
          doThis:
            "تُصرف هذه العمولات ضمن مسيّر الرواتب المرتبط بها، أو أعد المسيّر/افصلها أولاً إن لم يُصرف",
        }),
      });
    }

    await assertDigitalCommissionPayoutReady(tx, run);

    const lockedLines = await tx
      .select({
        id: commissionRunLines.id,
        employeeId: commissionRunLines.employeeId,
        lineBranchId: commissionRunLines.branchId,
        empBranchId: employees.branchId,
        commissionAmount: commissionRunLines.commissionAmount,
        firstName: employees.firstName,
        fatherName: employees.fatherName,
        grandfatherName: employees.grandfatherName,
        lastName: employees.lastName,
      })
      .from(commissionRunLines)
      .leftJoin(employees, eq(employees.id, commissionRunLines.employeeId))
      .where(
        and(
          eq(commissionRunLines.runId, input.runId),
          gt(commissionRunLines.commissionAmount, "0"),
        ),
      )
      .orderBy(asc(commissionRunLines.id));

    if (lockedLines.length === 0) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "لا توجد مبالغ عمولة موجبة قابلة للصرف في هذه التشغيلة",
          why: "جميع بنود التشغيلة صفرية أو عبارة عن استردادات عكسية سالبة",
          doThis: "لا يتطلب هذا الكشف سند صرف نقدي مستقل",
        }),
      });
    }

    const alreadyPaidMap = await getStandaloneDisbursedLinesMap(tx, input.runId);

    if (requestedLineIdSet) {
      for (const reqId of Array.from(requestedLineIdSet)) {
        const found = lockedLines.find((l) => Number(l.id) === reqId);
        if (!found) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: appErrorMessage({
              what: "بند العمولة المحدد غير صالح للصرف",
              why: `البند #${reqId} غير موجود ضمن البنود الموجبة لتشغيلة #${input.runId}`,
              doThis: "حدّث الشاشة وتحقق من البنود المختارة",
            }),
          });
        }
        if (alreadyPaidMap.has(reqId)) {
          throw new TRPCError({
            code: "CONFLICT",
            message: appErrorMessage({
              what: "تم صرف بند العمولة مسبقاً",
              why: `البند #${reqId} مصروف بسند سابق رقم ${alreadyPaidMap.get(reqId)?.voucherNumber ?? alreadyPaidMap.get(reqId)?.receiptId}`,
              doThis: "استبعد البنود المصروفة مسبقاً لتفادي ازدواج الدفع",
            }),
          });
        }
      }
    }

    const linesToPay = lockedLines.filter((l) => {
      const lid = Number(l.id);
      if (requestedLineIdSet && !requestedLineIdSet.has(lid)) return false;
      return !alreadyPaidMap.has(lid);
    });

    if (linesToPay.length === 0) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "تم صرف كافة العمولات المستحقة في هذه التشغيلة مسبقاً",
          why: "توجد سندات صرف مكتملة ومعتمدة لجميع بنود العمولة الموجبة في هذا الكشف",
          doThis: "راجع سندات الصرف المسجلة؛ لا حاجة لإعادة الصرف",
        }),
      });
    }

    // Belt-and-suspenders anti-double-pay: reject if ANY payroll run (including an active draft!) for the same period
    // already holds commission > 0 for any target employee
    if (lockedPayroll) {
      const targetEmpIds = linesToPay.map((l) => Number(l.employeeId));
      const overlappingPayrollCommission = await tx
        .select({
          employeeId: payrollItems.employeeId,
          commission: payrollItems.commission,
        })
        .from(payrollItems)
        .where(
          and(
            eq(payrollItems.runId, Number(lockedPayroll.id)),
            eq(payrollItems.revisionNo, Number(lockedPayroll.revisionNo)),
            inArray(payrollItems.employeeId, targetEmpIds),
            gt(payrollItems.commission, "0"),
          ),
        );
      if (overlappingPayrollCommission.length > 0) {
        const isDraftPayroll = lockedPayroll.status === "draft";
        throw new TRPCError({
          code: "CONFLICT",
          message: appErrorMessage({
            what: "تعارض ازدواج صرف عمولة مع مسيّر الرواتب",
            why: isDraftPayroll
              ? `مسودة مسيّر رواتب ${run.period} (#${lockedPayroll.id}) التقطت بالفعل مبالغ عمولة لـ ${overlappingPayrollCommission.length} موظف`
              : `مسيّر رواتب ${run.period} (#${lockedPayroll.id}) يتضمن بالفعل مبالغ عمولة محتسبة لـ ${overlappingPayrollCommission.length} موظف`,
            doThis: isDraftPayroll
              ? "احذف مسودة الرواتب أو اعتمد الرواتب دون انتظار العمولات أولاً قبل الصرف المستقل لمنع ازدواج الدفع"
              : "لا تصرف العمولة مرتين؛ راجع بنود العمولة في مسيّر الرواتب أولاً",
          }),
        });
      }
    }

    // Verify locked branch totals against pre-locked cash rails and assert live cash sufficiency per branch
    const actualBranchTotals = new Map<number, Decimal>();
    for (const l of linesToPay) {
      const bId = resolveLineBranchId(l);
      if (!railByBranch.has(bId)) {
        throw new TRPCError({
          code: "CONFLICT",
          message: appErrorMessage({
            what: "تغيّر توزيع فروع بنود العمولة أثناء الصرف",
            why: "تغيّر فرع أحد المستفيدين بالتزامن مع قفل مصادر النقد",
            doThis: "حدّث الشاشة وأعد تنفيذ الصرف",
          }),
        });
      }
      actualBranchTotals.set(
        bId,
        round2((actualBranchTotals.get(bId) ?? money(0)).plus(money(l.commissionAmount))),
      );
    }

    for (const [bId, totalForBranch] of Array.from(actualBranchTotals.entries())) {
      const rail = railByBranch.get(bId)!;
      await rail.assertCashOutReadyTx(totalForBranch);
    }

    const voucherDateYmd = todayUtcDate();
    const voucherDate = new Date(`${voucherDateYmd}T00:00:00.000Z`);
    const paidAt = new Date();
    const userNote = input.note?.trim() || null;
    const createdReceiptIds: number[] = [];
    let totalDisbursed = money(0);

    // حساب رقم المحاولة لكل سطر في حال سبق صرفه ثم عكسه حتى لا يتعارض referenceNumber/dedupeKey
    const priorOutRefs = await tx
      .select({ referenceNumber: receipts.referenceNumber })
      .from(receipts)
      .where(
        and(
          eq(receipts.direction, "OUT"),
          like(receipts.referenceNumber, `COMM-RUN-${input.runId}-L%`),
        ),
      );
    const maxAttemptByLine = new Map<number, number>();
    for (const pr of priorOutRefs) {
      const parsed = parsePayoutLineRef(String(pr.referenceNumber ?? ""), input.runId);
      if (!parsed) continue;
      maxAttemptByLine.set(
        parsed.lineId,
        Math.max(maxAttemptByLine.get(parsed.lineId) ?? 0, parsed.attempt),
      );
    }

    for (const line of linesToPay) {
      const lineId = Number(line.id);
      const attempt = (maxAttemptByLine.get(lineId) ?? 0) + 1;
      const lineBranchId = resolveLineBranchId(line);
      const rail = railByBranch.get(lineBranchId)!;
      const lineAmount = round2(money(line.commissionAmount));
      const lineAmountDb = toDbMoney(lineAmount);
      const sysRef = commissionLinePayoutRef(input.runId, lineId, attempt);
      const voucherNumber = await nextVoucherNumber(tx, "PAYMENT", lineBranchId);
      const empName = fullEmployeeName(line) || `موظف #${line.employeeId}`;
      const refSuffix = rail.referenceNumber
        ? ` · مرجع: ${rail.referenceNumber}`
        : rail.cardLastFour
          ? ` · بطاقة: *${rail.cardLastFour}`
          : "";
      const noteSuffix = userNote ? ` · ${userNote}` : "";

      const [receiptRes] = await tx.insert(receipts).values({
        branchId: lineBranchId,
        shiftId: rail.shiftId,
        cashBucket: rail.cashBucket,
        direction: "OUT",
        amount: lineAmountDb,
        paymentMethod: rail.paymentMethod,
        referenceNumber: sysRef,
        cardLastFour: rail.cardLastFour,
        voucherNumber,
        voucherDate,
        status: "COMPLETED",
        approvalStatus: "APPROVED",
        approvedBy: actor.userId,
        approvedAt: paidAt,
        executedBy: actor.userId,
        executedAt: paidAt,
        createdBy: actor.userId,
        partyType: "OTHER",
        counterpartyName: empName,
        description:
          `صرف عمولات مستقلة (${run.period}) — ${empName}${refSuffix}${noteSuffix}`.slice(
            0,
            255,
          ),
        internalNote: JSON.stringify({
          kind: "COMMISSION_STANDALONE_PAYOUT",
          runId: input.runId,
          lineId,
          employeeId: Number(line.employeeId),
          period: run.period,
          externalReference: rail.referenceNumber,
          cardLastFour: rail.cardLastFour,
          note: userNote,
        }),
      });
      const receiptId = extractInsertId(receiptRes);
      const signatureHash = computeSignature({
        id: receiptId,
        amount: lineAmountDb,
        partyType: "OTHER",
        partyId: null,
        paymentMethod: rail.paymentMethod,
        voucherDate: voucherDateYmd,
        voucherNumber,
        createdBy: actor.userId,
        approvedBy: actor.userId,
        branchId: lineBranchId,
      });
      await tx
        .update(receipts)
        .set({ signatureHash })
        .where(eq(receipts.id, receiptId));

      const sourceComponents: PostingSourceComponents = {
        roleDebits: { SALARIES: lineAmount },
        roleCredits: { [rail.assetRole]: lineAmount },
      };
      const postingIntent = createPostingIntent(
        "PAYMENT_OUT_EXPENSE",
        "PAYMENT_OUT",
        signedPostingLines("SALARIES", rail.assetRole, lineAmount),
        sourceComponents,
      );

      await postEntry(tx, {
        entryType: "PAYMENT_OUT",
        branchId: lineBranchId,
        receiptId,
        amount: lineAmount,
        paymentMethod: rail.paymentMethod,
        postingIntent,
        postingSourceComponents: sourceComponents,
        createdBy: actor.userId,
        notes: `COMMISSION_PAYOUT: صرف عمولة مستقلة (${run.period}) #${input.runId}/${lineId}`,
        dedupeKey: commissionLineDedupeKey(input.runId, lineId, attempt),
      });

      await notifyForeignShiftOwnerIfApplicableTx(tx, rail, {
        actorUserId: actor.userId,
        summary: `صرف عمولات مستقلة (${run.period}) بقيمة ${lineAmountDb} د.ع للموظف ${empName}`,
        eventKey: `foreign-shift-comm-payout:${input.runId}:${lineId}`,
        entityType: "commissionRun",
        entityId: input.runId,
      });

      createdReceiptIds.push(receiptId);
      totalDisbursed = round2(totalDisbursed.plus(lineAmount));
    }

    const totalPaidLineCount = alreadyPaidMap.size + linesToPay.length;
    const fullyDisbursed = totalPaidLineCount >= lockedLines.length;
    if (fullyDisbursed) {
      const existingNotes = String(run.notes ?? "").trim();
      if (!existingNotes.includes(STANDALONE_COMMISSION_DISBURSED_MARKER)) {
        const nextNotes = existingNotes
          ? `${existingNotes} | ${STANDALONE_COMMISSION_DISBURSED_MARKER}`
          : STANDALONE_COMMISSION_DISBURSED_MARKER;
        await tx
          .update(commissionRuns)
          .set({ notes: nextNotes })
          .where(eq(commissionRuns.id, input.runId));
      }
    }

    await recordIdempotencyKey(
      tx,
      "commissions.runs.disburse",
      clientRequestId,
      input.runId,
      payloadHash,
    );

    await logAuditTx(
      tx,
      { userId: actor.userId, branchId: explicitBranchId ?? actor.branchId },
      {
        action: "commissions.runDisburse",
        entityType: "commissionRun",
        entityId: input.runId,
        newValue: {
          period: run.period,
          disbursedCount: createdReceiptIds.length,
          totalDisbursedAmount: toDbMoney(totalDisbursed),
          fullyDisbursed,
          paymentMethod: normalizedRail.paymentMethod,
          cashBucket: normalizedRail.cashBucket,
          receiptIds: createdReceiptIds,
        },
      },
    );

    return {
      runId: input.runId,
      period: run.period,
      disbursedCount: createdReceiptIds.length,
      totalDisbursedAmount: toDbMoney(totalDisbursed),
      fullyDisbursed,
      receiptIds: createdReceiptIds,
    };
  });
}

export interface ReverseCommissionDisbursementInput {
  runId: number;
  lineIds?: number[];
  branchId?: number | null;
  paymentMethod?: EmployeeMoneyPaymentMethod;
  cashBucket?: "TREASURY" | "DRAWER" | null;
  shiftId?: number | null;
  referenceNumber?: string | null;
  cardLastFour?: string | null;
  reason: string;
  clientRequestId: string;
}

export interface ReverseCommissionDisbursementResult {
  runId: number;
  period: string;
  reversedCount: number;
  totalReversedAmount: string;
  reversalReceiptIds: number[];
  remainingDisbursedCount: number;
  replayed?: boolean;
}

/**
 * عكس صرف العمولات المستقل (Owner-gated):
 * يُنشئ سند قبض استرداد تعويضي (IN) وقيد GL متوازن (`PAYMENT_IN_SPOT_BONUS_RETURN`:
 * `Dr CASH/TREASURY/CARD / Cr SALARIES`) لكل بند عمولة مصروف، تحت حراس إقفال الفترة
 * وحسابات النقد والـ idempotency والتدقيق الكامل، دون تعديل السند الأصلي (append-only).
 */
export async function reverseCommissionDisbursement(
  input: ReverseCommissionDisbursementInput,
  actor: Actor & { role?: string; isOwner?: boolean },
): Promise<ReverseCommissionDisbursementResult> {
  const clientRequestId = input.clientRequestId.trim();
  if (clientRequestId.length < 6) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "معرّف عدم التكرار مطلوب",
        why: "يجب تمرير معرّف طلب صالح لمنع تكرار عكس صرف العمولات",
        doThis: "أعد المحاولة من شاشة تشغيلات العمولة",
      }),
    });
  }
  const cleanReason = input.reason?.trim().replace(/\s+/g, " ") ?? "";
  if (cleanReason.length < 3 || cleanReason.length > 255) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "سبب عكس صرف العمولات مطلوب",
        why: "يجب إدخال سبب واضح بين 3 و255 محرف لحفظ دليل الحوكمة والتدقيق",
        doThis: "أدخل سبب العكس ثم أعد المحاولة",
      }),
    });
  }

  return withTx(async (tx) => {
    const authority = await loadCurrentOperationalAuthorityTx(tx, actor.userId);
    if (!authority.isOwner) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: appErrorMessage({
          what: "عكس صرف العمولات المستقل محصور بمالك النظام النشط",
          why: "استرداد وعكس سندات صرف العمولات المستقلة إجراء مالي مركزي حساس يتطلب صلاحية المالك حصراً",
          doThis: "اطلب من مالك النظام النشط تنفيذ عكس الصرف المستقل",
        }),
      });
    }

    const normalizedRail = normalizeDisbursementRailInput(
      {
        runId: input.runId,
        branchId: input.branchId,
        paymentMethod: input.paymentMethod ?? "CASH",
        cashBucket: input.cashBucket,
        shiftId: input.shiftId,
        referenceNumber: input.referenceNumber,
        cardLastFour: input.cardLastFour,
        clientRequestId,
      },
      "TREASURY",
    );

    const [previewRun] = await tx
      .select({ id: commissionRuns.id, period: commissionRuns.period })
      .from(commissionRuns)
      .where(eq(commissionRuns.id, input.runId))
      .limit(1);
    if (!previewRun) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "تشغيلة العمولات غير موجودة",
          why: `لم يُعثر على تشغيلة عمولات بالمعرّف #${input.runId}`,
          doThis: "حدّث الشاشة وتحقق من التشغيلة المختارة",
        }),
      });
    }

    const requestedLineIdSet =
      input.lineIds && input.lineIds.length > 0
        ? new Set(input.lineIds.map(Number))
        : null;
    const explicitBranchId =
      input.branchId != null && Number(input.branchId) > 0
        ? Number(input.branchId)
        : null;

    const previewActiveMap = await getStandaloneDisbursedLinesMap(tx, input.runId);
    const previewTargets = Array.from(previewActiveMap.values()).filter(
      (rec) => !requestedLineIdSet || requestedLineIdSet.has(rec.lineId),
    );

    const resolveTargetBranchId = (rec: StandaloneCommissionLineReceipt): number => {
      const bId = Number(explicitBranchId ?? rec.branchId ?? actor.branchId ?? 0);
      if (!Number.isInteger(bId) || bId <= 0) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: appErrorMessage({
            what: "تعذّر تحديد فرع استرداد العمولات",
            why: "السند الأصلي لا يحمل فرعاً صالحاً ولم يُحدَّد فرع الاسترداد",
            doThis: "اختر فرع الاسترداد في نافذة عكس الصرف ثم أعد المحاولة",
          }),
        });
      }
      return bId;
    };

    const branchTotalsPreview = new Map<number, Decimal>();
    for (const rec of previewTargets) {
      const bId = resolveTargetBranchId(rec);
      branchTotalsPreview.set(
        bId,
        round2((branchTotalsPreview.get(bId) ?? money(0)).plus(money(rec.amount))),
      );
    }
    if (
      normalizedRail.paymentMethod === "CASH" &&
      normalizedRail.cashBucket === "DRAWER" &&
      branchTotalsPreview.size > 1 &&
      explicitBranchId == null
    ) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "الاسترداد إلى درج الوردية متعدد الفروع يتطلب تحديد فرع الوردية",
          why: "سندات الصرف المطلوب عكسها موزعة على أكثر من فرع بينما الدرج ينتمي لفرع واحد",
          doThis: "حدّد فرع الوردية المفتوحة أو اختر الاسترداد إلى خزينة كل فرع",
        }),
      });
    }
    const sortedBranchIds = Array.from(branchTotalsPreview.keys()).sort(
      (a, b) => a - b,
    );

    // Step 1: Financial posting gate + monthCloseSequence gates in ascending branch order
    await lockFinancialPostingGate(tx);
    for (const bId of sortedBranchIds) {
      await lockBranchMonthCloseGate(tx, bId);
    }
    await assertPeriodOpen(tx, new Date());

    // Step 2 & 3: Pre-lock inbound money rails in ascending branch order
    const railByBranch = new Map<
      number,
      Awaited<ReturnType<typeof resolveEmployeeMoneyRailTx>>
    >();
    for (const bId of sortedBranchIds) {
      const previewAmt = branchTotalsPreview.get(bId) ?? money("1.00");
      const rail = await resolveEmployeeMoneyRailTx(
        tx,
        {
          userId: actor.userId,
          branchId: actor.branchId,
          role: actor.role ?? authority.role,
          isOwner: true,
        },
        {
          direction: "IN",
          branchId: bId,
          amount: previewAmt.gt(0) ? previewAmt : money("1.00"),
          paymentMethod: normalizedRail.paymentMethod,
          cashBucket: normalizedRail.cashBucket,
          shiftId: normalizedRail.shiftId,
          referenceNumber: normalizedRail.referenceNumber,
          cardLastFour: normalizedRail.cardLastFour,
          allowAnyOpenBranchShiftForOwner: true,
          makerUserIds: [actor.userId],
          operation: "عكس صرف عمولات مستقلة",
          deferLiveCashCheck: true,
        },
      );
      railByBranch.set(bId, rail);
    }

    // Step 6: Global lock order: payrollRuns(period) -> commissionRuns
    await tx
      .select({ id: payrollRuns.id })
      .from(payrollRuns)
      .where(eq(payrollRuns.period, previewRun.period))
      .for("update")
      .limit(1);

    const [run] = await tx
      .select()
      .from(commissionRuns)
      .where(eq(commissionRuns.id, input.runId))
      .for("update")
      .limit(1);
    if (!run) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "تشغيلة العمولات غير موجودة",
          why: `لم يُعثر على تشغيلة عمولات بالمعرّف #${input.runId}`,
          doThis: "حدّث الشاشة وتحقق من التشغيلة المختارة",
        }),
      });
    }

    const payloadHash = idempotencyHash({
      runId: input.runId,
      lineIds: requestedLineIdSet
        ? Array.from(requestedLineIdSet).sort((a, b) => a - b)
        : "ALL",
      branchId: explicitBranchId,
      paymentMethod: normalizedRail.paymentMethod,
      cashBucket: normalizedRail.cashBucket,
      shiftId: normalizedRail.shiftId,
      referenceNumber: normalizedRail.referenceNumber,
      cardLastFour: normalizedRail.cardLastFour,
      reason: cleanReason,
    });
    const existingOpRunId = await checkIdempotency(
      tx,
      "commissions.runs.reverseDisbursement",
      clientRequestId,
      payloadHash,
    );
    if (existingOpRunId != null) {
      const remainingMap = await getStandaloneDisbursedLinesMap(tx, input.runId);
      const allRevRows = await tx
        .select({
          id: receipts.id,
          amount: receipts.amount,
          internalNote: receipts.internalNote,
        })
        .from(receipts)
        .where(
          and(
            eq(receipts.direction, "IN"),
            eq(receipts.status, "COMPLETED"),
            like(receipts.referenceNumber, `COMM-RUN-REV-${input.runId}-L%`),
          ),
        );
      const revRows = allRevRows.filter((row) => {
        if (!row.internalNote) return false;
        try {
          const parsed = JSON.parse(row.internalNote) as { clientRequestId?: unknown };
          return parsed.clientRequestId === clientRequestId;
        } catch {
          return false;
        }
      });
      return {
        runId: input.runId,
        period: run.period,
        reversedCount: revRows.length,
        totalReversedAmount: toDbMoney(
          round2(revRows.reduce((s, r) => s.plus(money(r.amount)), money(0))),
        ),
        reversalReceiptIds: revRows.map((r) => Number(r.id)),
        remainingDisbursedCount: remainingMap.size,
        replayed: true,
      };
    }

    const activePaidMap = await getStandaloneDisbursedLinesMap(tx, input.runId);
    if (activePaidMap.size === 0) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "لا توجد سندات صرف مستقلة فعّالة لعكسها",
          why: "جميع سندات الصرف المستقل لهذه التشغيلة معكوسة مسبقاً أو لم تُصرف مستقلة بعد",
          doThis: "حدّث الشاشة وتحقق من حالة الصرف",
        }),
      });
    }

    if (requestedLineIdSet) {
      for (const lid of Array.from(requestedLineIdSet)) {
        if (!activePaidMap.has(lid)) {
          throw new TRPCError({
            code: "CONFLICT",
            message: appErrorMessage({
              what: "بند العمولة غير مصروف أو معكوس مسبقاً",
              why: `البند #${lid} لا يملك سند صرف مستقل فعّال في تشغيلة #${input.runId}`,
              doThis: "حدّث الشاشة واختر البنود المصروفة الفعّالة فقط",
            }),
          });
        }
      }
    }

    const targets = Array.from(activePaidMap.values())
      .filter((rec) => !requestedLineIdSet || requestedLineIdSet.has(rec.lineId))
      .sort((a, b) => a.lineId - b.lineId);

    const lineMetaRows = await tx
      .select({
        id: commissionRunLines.id,
        employeeId: commissionRunLines.employeeId,
        firstName: employees.firstName,
        fatherName: employees.fatherName,
        grandfatherName: employees.grandfatherName,
        lastName: employees.lastName,
      })
      .from(commissionRunLines)
      .leftJoin(employees, eq(employees.id, commissionRunLines.employeeId))
      .where(
        and(
          eq(commissionRunLines.runId, input.runId),
          inArray(
            commissionRunLines.id,
            targets.map((t) => t.lineId),
          ),
        ),
      );
    const metaByLine = new Map(lineMetaRows.map((m) => [Number(m.id), m]));

    const voucherDateYmd = todayUtcDate();
    const voucherDate = new Date(`${voucherDateYmd}T00:00:00.000Z`);
    const reversedAt = new Date();
    const reversalReceiptIds: number[] = [];
    const reversedOriginalReceiptIds: number[] = [];
    let totalReversed = money(0);

    for (const orig of targets) {
      const targetBranchId = resolveTargetBranchId(orig);
      const rail = railByBranch.get(targetBranchId);
      if (!rail) {
        throw new TRPCError({
          code: "CONFLICT",
          message: appErrorMessage({
            what: "تغيّر فرع سند الصرف أثناء العكس",
            why: "تعذّر مطابقة قفل خزينة الفرع للاسترداد",
            doThis: "حدّث الشاشة وأعد المحاولة",
          }),
        });
      }
      const meta = metaByLine.get(orig.lineId);
      const empId = meta ? Number(meta.employeeId) : null;
      const empName = meta ? fullEmployeeName(meta) || `موظف #${meta.employeeId}` : `سطر #${orig.lineId}`;
      const revAmt = round2(money(orig.amount));
      const revAmtDb = toDbMoney(revAmt);
      const revSysRef = commissionLineReversalRef(
        input.runId,
        orig.lineId,
        orig.receiptId,
      );
      const voucherNumber = await nextVoucherNumber(tx, "RECEIPT", targetBranchId);
      const refSuffix = rail.referenceNumber
        ? ` · مرجع: ${rail.referenceNumber}`
        : rail.cardLastFour
          ? ` · بطاقة: *${rail.cardLastFour}`
          : "";

      const [revRes] = await tx.insert(receipts).values({
        branchId: targetBranchId,
        shiftId: rail.shiftId,
        cashBucket: rail.cashBucket,
        direction: "IN",
        amount: revAmtDb,
        paymentMethod: rail.paymentMethod,
        referenceNumber: revSysRef,
        cardLastFour: rail.cardLastFour,
        voucherNumber,
        voucherDate,
        status: "COMPLETED",
        approvalStatus: "APPROVED",
        approvedBy: actor.userId,
        approvedAt: reversedAt,
        executedBy: actor.userId,
        executedAt: reversedAt,
        createdBy: actor.userId,
        partyType: "OTHER",
        counterpartyName: empName,
        description:
          `عكس صرف عمولات مستقلة (${run.period}) — ${empName} (${cleanReason})${refSuffix}`.slice(
            0,
            255,
          ),
        internalNote: JSON.stringify({
          kind: "COMMISSION_STANDALONE_PAYOUT_RETURN",
          clientRequestId,
          runId: input.runId,
          lineId: orig.lineId,
          originalReceiptId: orig.receiptId,
          originalVoucherNumber: orig.voucherNumber,
          employeeId: empId,
          period: run.period,
          reason: cleanReason,
          externalReference: rail.referenceNumber,
          cardLastFour: rail.cardLastFour,
        }),
      });
      const revReceiptId = extractInsertId(revRes);
      const signatureHash = computeSignature({
        id: revReceiptId,
        amount: revAmtDb,
        partyType: "OTHER",
        partyId: null,
        paymentMethod: rail.paymentMethod,
        voucherDate: voucherDateYmd,
        voucherNumber,
        createdBy: actor.userId,
        approvedBy: actor.userId,
        branchId: targetBranchId,
      });
      await tx
        .update(receipts)
        .set({ signatureHash })
        .where(eq(receipts.id, revReceiptId));

      const sourceComponents: PostingSourceComponents = {
        roleDebits: { [rail.assetRole]: revAmt },
        roleCredits: { SALARIES: revAmt },
      };
      const postingIntent = createPostingIntent(
        "PAYMENT_IN_SPOT_BONUS_RETURN",
        "PAYMENT_IN",
        signedPostingLines(rail.assetRole, "SALARIES", revAmt),
        sourceComponents,
      );

      await postEntry(tx, {
        entryType: "PAYMENT_IN",
        branchId: targetBranchId,
        receiptId: revReceiptId,
        amount: revAmt,
        paymentMethod: rail.paymentMethod,
        postingIntent,
        postingSourceComponents: sourceComponents,
        createdBy: actor.userId,
        notes:
          `COMMISSION_PAYOUT_REV: عكس صرف عمولة مستقلة (${run.period}) #${input.runId}/${orig.lineId} — ${cleanReason}`.slice(
            0,
            255,
          ),
        dedupeKey: commissionLineReversalDedupeKey(
          input.runId,
          orig.lineId,
          orig.receiptId,
        ),
      });

      await notifyForeignShiftOwnerIfApplicableTx(tx, rail, {
        actorUserId: actor.userId,
        summary: `عكس صرف عمولات مستقلة (${run.period}) بقيمة ${revAmtDb} د.ع — ${empName}`,
        eventKey: `foreign-shift-comm-payout-rev:${input.runId}:${orig.lineId}:${orig.receiptId}`,
        entityType: "commissionRun",
        entityId: input.runId,
      });

      reversalReceiptIds.push(revReceiptId);
      reversedOriginalReceiptIds.push(orig.receiptId);
      totalReversed = round2(totalReversed.plus(revAmt));
    }

    // تنظيف الوسم النصي القديم من notes إن كان موجوداً — مصدر الحقيقة هي الإيصالات الحية غير المعكوسة
    const existingNotes = String(run.notes ?? "");
    if (existingNotes.includes(STANDALONE_COMMISSION_DISBURSED_MARKER)) {
      const cleanedNotes =
        existingNotes
          .split(/\s*\|\s*/)
          .filter(
            (part) =>
              part.trim() &&
              !part.includes(STANDALONE_COMMISSION_DISBURSED_MARKER),
          )
          .join(" | ") || null;
      await tx
        .update(commissionRuns)
        .set({ notes: cleanedNotes })
        .where(eq(commissionRuns.id, input.runId));
    }

    await recordIdempotencyKey(
      tx,
      "commissions.runs.reverseDisbursement",
      clientRequestId,
      input.runId,
      payloadHash,
    );

    const remainingDisbursedCount = activePaidMap.size - targets.length;
    await logAuditTx(
      tx,
      { userId: actor.userId, branchId: explicitBranchId ?? actor.branchId },
      {
        action: "commissions.runDisburseReverse",
        entityType: "commissionRun",
        entityId: input.runId,
        newValue: {
          period: run.period,
          reason: cleanReason,
          reversedCount: reversalReceiptIds.length,
          totalReversedAmount: toDbMoney(totalReversed),
          reversalReceiptIds,
          reversedOriginalReceiptIds,
          remainingDisbursedCount,
          paymentMethod: normalizedRail.paymentMethod,
          cashBucket: normalizedRail.cashBucket,
        },
      },
    );

    return {
      runId: input.runId,
      period: run.period,
      reversedCount: reversalReceiptIds.length,
      totalReversedAmount: toDbMoney(totalReversed),
      reversalReceiptIds,
      remainingDisbursedCount,
    };
  });
}
