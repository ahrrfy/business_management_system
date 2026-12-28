import { TRPCError } from "@trpc/server";
import { and, eq, inArray, isNotNull, sql } from "drizzle-orm";
import {
  accountingEntries,
  commissionRunLines,
  commissionRuns,
  digitalSaleDetails,
  employees,
  invoiceAttributions,
  invoices,
  payrollRuns,
  users,
  workOrders,
} from "../../../drizzle/schema";
import type { DB, Tx } from "../../db";
import { appErrorMessage } from "../../../shared/errors";
import { logAuditTx } from "../auditService";
import { resolveSelfDealingActorTx } from "../hr/selfDealingGuard";
import { money, toDbMoney } from "../money";
import { requireDb, withTx, type Actor } from "../tx";
import { computeNetSalesByUser, type UserMonthBase } from "./base";
import { assertPeriod, periodDateRange } from "./period";

export interface DigitalCommissionReviewInput {
  period: string;
  actorUserId: number;
  /** Filters immutable employee-home-branch snapshots, NOT source sale branches. */
  branchId?: number;
  userId?: number;
}

const digitalReturn = sql`(COALESCE(${accountingEntries.postingProfile}, '') = 'RETURN_SALE_DIGITAL'
  OR COALESCE(${accountingEntries.dedupeKey}, '') LIKE 'DIGITAL:REV:%')`;

async function readDigitalSources(
  tx: DB | Tx,
  period: string,
  userIds: number[],
  computedAt?: Date,
) {
  if (!userIds.length) return [];
  const { from, toExclusive } = periodDateRange(period);
  const woByInvoice = tx
    .select({
      invoiceId: workOrders.invoiceId,
      createdBy: sql<number | null>`MIN(${workOrders.createdBy})`.as("woCreatedBy"),
    })
    .from(workOrders)
    .where(isNotNull(workOrders.invoiceId))
    .groupBy(workOrders.invoiceId)
    .as("commissionDigitalWorkOrders");
  const sellerId = sql<number>`COALESCE(${invoiceAttributions.userId},
    CASE WHEN ${invoices.sourceType} = 'WORKORDER' THEN ${woByInvoice.createdBy} END,
    ${invoices.createdBy})`;
  // Match the base reader's event date, beneficiary and original-share semantics.
  // Do not join details here: that would multiply multi-card invoice amounts.
  const events = await tx
    .select({
      entryId: accountingEntries.id,
      invoiceId: invoices.id,
      branchId: accountingEntries.branchId,
      entryDate: accountingEntries.entryDate,
      entryType: accountingEntries.entryType,
      revenue: accountingEntries.revenue,
      amount: accountingEntries.amount,
      userId: sellerId,
      share: sql<string>`COALESCE(${invoiceAttributions.sharePct}, 1)`,
    })
    .from(accountingEntries)
    .innerJoin(invoices, eq(invoices.id, accountingEntries.invoiceId))
    .leftJoin(
      invoiceAttributions,
      and(
        eq(invoiceAttributions.invoiceId, invoices.id),
        computedAt
          ? sql`${invoiceAttributions.createdAt} <= ${computedAt}`
          : undefined,
      ),
    )
    .leftJoin(woByInvoice, eq(woByInvoice.invoiceId, invoices.id))
    .where(
      and(
        sql`${accountingEntries.entryDate} >= ${from}`,
        sql`${accountingEntries.entryDate} < ${toExclusive}`,
        inArray(sellerId, userIds),
        sql`COALESCE(${invoiceAttributions.sharePct}, 1) > 0`,
        computedAt
          ? sql`${accountingEntries.createdAt} <= ${computedAt}`
          : undefined,
        sql`((
        ${accountingEntries.entryType} = 'SALE' AND ${accountingEntries.supplierId} IS NULL
        AND EXISTS (SELECT 1 FROM ${digitalSaleDetails} WHERE ${digitalSaleDetails.invoiceId} = ${invoices.id}
          AND ${computedAt ? sql`${digitalSaleDetails.createdAt} <= ${computedAt}` : sql`TRUE`})
      ) OR (
        ${accountingEntries.entryType} = 'RETURN' AND ${accountingEntries.supplierId} IS NULL AND ${digitalReturn}
      ) OR (
        ${accountingEntries.entryType} = 'PURCHASE' AND ${accountingEntries.supplierId} IS NOT NULL
        AND COALESCE(${accountingEntries.dedupeKey}, '') LIKE 'DIGITAL:%'
      ))`,
      ),
    )
    .orderBy(accountingEntries.id);
  if (!events.length) return [];
  const details = await tx
    .select({
      id: digitalSaleDetails.id,
      invoiceId: digitalSaleDetails.invoiceId,
      settlementMode: digitalSaleDetails.settlementModeSnapshot,
      sellPrice: digitalSaleDetails.sellPriceSnapshot,
    })
    .from(digitalSaleDetails)
    .where(
      inArray(
        digitalSaleDetails.invoiceId,
        Array.from(new Set(events.map((e) => e.invoiceId))),
      ),
    )
    .orderBy(digitalSaleDetails.id);
  const byInvoice = new Map<number, typeof details>();
  for (const detail of details) {
    const group = byInvoice.get(detail.invoiceId) ?? [];
    group.push(detail);
    byInvoice.set(detail.invoiceId, group);
  }
  // One beneficiary can hold several attribution roles on the same invoice.
  const grouped = new Map<
    string,
    { event: (typeof events)[number]; share: ReturnType<typeof money> }
  >();
  for (const event of events) {
    const key = `${event.entryId}:${event.userId}`;
    const previous = grouped.get(key);
    grouped.set(key, {
      event,
      share: (previous?.share ?? money(0)).plus(event.share),
    });
  }
  return Array.from(grouped.values()).map(({ event, share }) => {
    const invoiceDetails = byInvoice.get(event.invoiceId) ?? [];
    const digitalSales = invoiceDetails.reduce(
      (sum, d) => sum.plus(d.sellPrice),
      money(0),
    );
    return {
      entryId: event.entryId,
      invoiceId: event.invoiceId,
      sourceBranchId: event.branchId,
      eventDate: event.entryDate.toISOString().slice(0, 10),
      userId: event.userId,
      kind:
        event.entryType === "SALE"
          ? ("DIGITAL_SALE" as const)
          : event.entryType === "RETURN"
            ? ("DIGITAL_RETURN" as const)
            : ("DIGITAL_SUPPLIER_ACCRUAL" as const),
      attributionShare: share.toFixed(4),
      attributedSourceAmount: toDbMoney(
        (event.entryType === "SALE"
          ? digitalSales
          : money(event.entryType === "RETURN" ? event.revenue : event.amount)
        ).times(share),
      ),
      // Return journals identify an invoice, not an exact subset of its details.
      detailRelation:
        event.entryType === "SALE"
          ? ("SOLD_DETAILS" as const)
          : ("INVOICE_DETAILS_ONLY" as const),
      digitalDetails: invoiceDetails,
    };
  });
}

/** Written only by the canonical draft calculator, never retrofitted to history. */
export const DIGITAL_COMMISSION_POLICY = "EXCLUDE_DIGITAL_V1";

/** Written only by explicit Owner-attested resolution of a legacy digital payout hold. */
export const DIGITAL_COMMISSION_OWNER_RESOLVED_POLICY =
  "OWNER_ATTESTED_RECONCILIATION_V1";

export interface DigitalCommissionPayoutHold {
  reason: "LEGACY_DIGITAL_COMMISSION_REQUIRES_RECONCILIATION";
  affectedEmployeeCount: number;
}

/** No entitlement is recomputed here. Frozen legacy approvals require the owner
 * to reconcile the historical evidence before any unpaid payroll can proceed.
 * Current assignments/plans cannot establish what that approval entitled. */
export async function getDigitalCommissionPayoutHold(
  runner: DB | Tx,
  run: Pick<typeof commissionRuns.$inferSelect, "id" | "period" | "computedAt">,
): Promise<DigitalCommissionPayoutHold | null> {
  const [paid] = await runner
    .select({ id: payrollRuns.id })
    .from(payrollRuns)
    .where(
      and(eq(payrollRuns.period, run.period), eq(payrollRuns.status, "paid")),
    )
    .limit(1);
  if (paid) return null;
  const lines = await runner
    .select({
      userId: commissionRunLines.userId,
      detail: commissionRunLines.detail,
      createdAt: commissionRunLines.createdAt,
    })
    .from(commissionRunLines)
    .where(eq(commissionRunLines.runId, run.id));
  const legacy = lines.filter(({ detail }) => {
    if (!detail || typeof detail !== "object") return true;
    const policy = (detail as { digitalExclusionPolicy?: unknown })
      .digitalExclusionPolicy;
    return (
      policy !== DIGITAL_COMMISSION_POLICY &&
      policy !== DIGITAL_COMMISSION_OWNER_RESOLVED_POLICY
    );
  });
  // A branch-only recomputation advances the run timestamp but leaves the other
  // branches' lines intact. Never attribute those later events to an older line.
  const bySnapshot = new Map<number, typeof legacy>();
  for (const line of legacy) {
    const cutoff = Math.min(run.computedAt.getTime(), line.createdAt.getTime());
    const group = bySnapshot.get(cutoff) ?? [];
    group.push(line);
    bySnapshot.set(cutoff, group);
  }
  let affectedEmployeeCount = 0;
  for (const [cutoff, group] of Array.from(bySnapshot)) {
    const sources = await readDigitalSources(
      runner,
      run.period,
      Array.from(new Set(group.map((line) => line.userId))),
      new Date(cutoff),
    );
    const affected = new Set(sources.map((source) => source.userId));
    affectedEmployeeCount += group.filter((line) =>
      affected.has(line.userId),
    ).length;
  }
  return affectedEmployeeCount
    ? {
        reason: "LEGACY_DIGITAL_COMMISSION_REQUIRES_RECONCILIATION",
        affectedEmployeeCount,
      }
    : null;
}

export function digitalCommissionPayoutHoldMessage(period: string) {
  return appErrorMessage({
    what: `تعذر اعتماد أو صرف عمولات ${period} القديمة غير المصروفة`,
    why: "توجد حركة كروت رقمية ضمن لقطة الاحتساب السابقة دون إثبات سياسة استبعادها",
    doThis:
      "أوقف الصرف واطلب من المالك مراجعة وتسوية الاستحقاق التاريخي صراحةً؛ تبقى مبالغ واعتمادات العمولات والرواتب محفوظة ولا يعاد احتساب المعتمد بخطة حالية",
  });
}

export async function assertDigitalCommissionPayoutReady(
  tx: Tx,
  run: Pick<typeof commissionRuns.$inferSelect, "id" | "period" | "computedAt">,
) {
  if (await getDigitalCommissionPayoutHold(tx, run))
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: digitalCommissionPayoutHoldMessage(run.period),
    });
}

export interface ResolveDigitalPayoutHoldResult {
  runId: number;
  period: string;
  status: "draft" | "approved";
  affectedEmployeeCount: number;
  resolvedLineCount: number;
  digitalSourceCount: number;
  resolvedAt: string;
}

/**
 * فك تعليق الكروت الرقمية التاريخي (digitalPayoutHold) بتوثيق صريح من المالك النشط:
 * لا يُعدّل أي مبلغ أو لقطة مجمّدة في السطور، بل يثبت مراجعة المالك لفروقات الكروت الرقمية
 * ويُسجّل شهادة تدقيق كاملة في auditLogs ويوسم السطور القديمة بسياسة OWNER_ATTESTED_RECONCILIATION_V1
 * لفك الحظر عن الاعتماد والتقاط الرواتب والصرف المستقل وإقفال الشهر.
 */
export async function resolveDigitalPayoutHold(
  runId: number,
  actor: Actor,
  note: string,
): Promise<ResolveDigitalPayoutHoldResult> {
  if (!Number.isSafeInteger(runId) || runId <= 0) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "معرّف تشغيلة العمولات غير صالح",
        why: "يجب تمرير معرّف تشغيلة صحيح وموجب",
        doThis: "حدّث الشاشة واختر تشغيلة صالحة",
      }),
    });
  }
  const cleanNote = note?.trim().replace(/\s+/g, " ") ?? "";
  if (cleanNote.length < 5 || cleanNote.length > 500) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "بيان مراجعة المالك مطلوب لفك تعليق الكروت الرقمية",
        why: "يجب توثيق سبب وملاحظة المراجعة بين 5 و500 محرف لحفظ دليل الحوكمة",
        doThis: "اكتب ملاحظة مراجعة واضحة ثم أعد التأكيد",
      }),
    });
  }

  return withTx(async (tx) => {
    const verifiedActor = await resolveSelfDealingActorTx(tx, actor);
    if (!verifiedActor.isOwner) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: appErrorMessage({
          what: "فك تعليق الكروت الرقمية محصور بمالك النظام النشط",
          why: "التصديق على تسوية لقطة عمولات تاريخية تحتوي حركة كروت رقمية يتطلب تفويض المالك حصراً",
          doThis: "اطلب من مالك النظام النشط مراجعة الفروقات والتصديق على فك التعليق",
        }),
      });
    }

    const [run] = await tx
      .select()
      .from(commissionRuns)
      .where(eq(commissionRuns.id, runId))
      .for("update")
      .limit(1);
    if (!run) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "تشغيلة العمولات غير موجودة",
          why: `لم يُعثر على تشغيلة بالمعرّف #${runId}`,
          doThis: "حدّث الشاشة وتحقق من التشغيلة المختارة",
        }),
      });
    }

    const activeHold = await getDigitalCommissionPayoutHold(tx, run);
    if (!activeHold) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "لا يوجد تعليق كروت رقمية نشط على هذه التشغيلة",
          why: `تشغيلة ${run.period} لا تحمل حالياً تعليق digitalPayoutHold أو جرى فكّه مسبقاً`,
          doThis: "حدّث الشاشة وتابع الاعتماد أو الصرف مباشرة",
        }),
      });
    }

    const lines = await tx
      .select({
        id: commissionRunLines.id,
        employeeId: commissionRunLines.employeeId,
        userId: commissionRunLines.userId,
        detail: commissionRunLines.detail,
        createdAt: commissionRunLines.createdAt,
      })
      .from(commissionRunLines)
      .where(eq(commissionRunLines.runId, runId))
      .for("update");

    const legacyLines = lines.filter(({ detail }) => {
      if (!detail || typeof detail !== "object") return true;
      const policy = (detail as { digitalExclusionPolicy?: unknown })
        .digitalExclusionPolicy;
      return (
        policy !== DIGITAL_COMMISSION_POLICY &&
        policy !== DIGITAL_COMMISSION_OWNER_RESOLVED_POLICY
      );
    });

    const userIds = Array.from(new Set(legacyLines.map((l) => Number(l.userId))));
    const digitalSources = await readDigitalSources(
      tx,
      run.period,
      userIds,
      run.computedAt,
    );
    const affectedUserIds = new Set(digitalSources.map((s) => Number(s.userId)));
    const resolvedAt = new Date();
    const resolvedAtIso = resolvedAt.toISOString();

    for (const line of legacyLines) {
      const prevDetail =
        line.detail && typeof line.detail === "object"
          ? (line.detail as Record<string, unknown>)
          : {};
      const nextDetail = {
        ...prevDetail,
        digitalExclusionPolicy: DIGITAL_COMMISSION_OWNER_RESOLVED_POLICY,
        digitalHoldResolution: {
          policy: DIGITAL_COMMISSION_OWNER_RESOLVED_POLICY,
          resolvedBy: actor.userId,
          resolvedAt: resolvedAtIso,
          note: cleanNote,
          hadDigitalSources: affectedUserIds.has(Number(line.userId)),
        },
      };
      await tx
        .update(commissionRunLines)
        .set({ detail: nextDetail })
        .where(eq(commissionRunLines.id, line.id));
    }

    await logAuditTx(
      tx,
      { userId: actor.userId, branchId: actor.branchId },
      {
        action: "commissions.resolveDigitalPayoutHold",
        entityType: "commissionRun",
        entityId: runId,
        newValue: {
          runId,
          period: run.period,
          status: run.status,
          note: cleanNote,
          policy: DIGITAL_COMMISSION_OWNER_RESOLVED_POLICY,
          affectedEmployeeCount: activeHold.affectedEmployeeCount,
          resolvedLineCount: legacyLines.length,
          digitalSourceEntryIds: digitalSources.map((s) => s.entryId),
          resolvedAt: resolvedAtIso,
        },
      },
    );

    return {
      runId,
      period: run.period,
      status: run.status,
      affectedEmployeeCount: activeHold.affectedEmployeeCount,
      resolvedLineCount: legacyLines.length,
      digitalSourceCount: digitalSources.length,
      resolvedAt: resolvedAtIso,
    };
  });
}

/** Read-only review of frozen approved runs. Never evaluates a mutable plan or
 * propagates corrected carry into another period. One explicit month per call. */
export async function reviewDigitalCommissionDifferences(
  db: DB,
  input: DigitalCommissionReviewInput,
) {
  const period = assertPeriod(input.period);
  for (const id of [input.actorUserId, input.branchId, input.userId]) {
    if (id != null && (!Number.isSafeInteger(id) || id <= 0))
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعذر تحديد نطاق المراجعة",
          why: "المعرّف غير صالح",
          doThis: "أدخل معرّفاً صحيحاً موجباً",
        }),
      });
  }
  return db.transaction(
    async (tx) => {
      const [actor] = await tx
        .select({
          role: users.role,
          isOwner: users.isOwner,
          isActive: users.isActive,
        })
        .from(users)
        .where(eq(users.id, input.actorUserId))
        .limit(1);
      if (!actor?.isActive || (actor.role !== "admin" && !actor.isOwner))
        throw new TRPCError({
          code: "FORBIDDEN",
          message: appErrorMessage({
            what: "تعذرت مراجعة العمولات",
            why: "يلزم مدير أو مالك فعّال مسجل",
            doThis: "استخدم حساباً مخولاً للمراجعة",
          }),
        });
      const frozen = await tx
        .select({
          line: commissionRunLines,
          runId: commissionRuns.id,
          runVersion: commissionRuns.version,
          approvedAt: commissionRuns.approvedAt,
          payrollRunId: commissionRuns.payrollRunId,
          payrollStatus: payrollRuns.status,
          firstName: employees.firstName,
          lastName: employees.lastName,
        })
        .from(commissionRuns)
        .innerJoin(
          commissionRunLines,
          eq(commissionRunLines.runId, commissionRuns.id),
        )
        .leftJoin(payrollRuns, eq(payrollRuns.id, commissionRuns.payrollRunId))
        .leftJoin(employees, eq(employees.id, commissionRunLines.employeeId))
        .where(
          and(
            eq(commissionRuns.period, period),
            eq(commissionRuns.status, "approved"),
            input.branchId == null
              ? undefined
              : eq(commissionRunLines.branchId, input.branchId),
            input.userId == null
              ? undefined
              : eq(commissionRunLines.userId, input.userId),
          ),
        )
        .orderBy(commissionRunLines.id);
      // engine.ts deliberately reads company-wide user activity, even for a
      // branch-filtered run. Preserve that meaning when comparing frozen bases.
      const currentByUser = frozen.length
        ? await computeNetSalesByUser(tx, period, undefined, input.userId)
        : new Map<number, UserMonthBase>();
      const sources = await readDigitalSources(
        tx,
        period,
        Array.from(new Set(frozen.map((r) => r.line.userId))),
      );
      const rows = frozen.map(({ line, ...run }) => {
        const base = currentByUser.get(line.userId);
        const sales = base?.sales ?? money(0);
        const returns = base?.returns ?? money(0);
        const deduction = base?.consigDeduction ?? money(0);
        const netBase = sales.minus(returns).minus(deduction);
        const originalNet = money(line.baseSales)
          .minus(line.baseReturns)
          .minus(line.baseConsignDeduction);
        const delta = {
          baseSales: toDbMoney(sales.minus(line.baseSales)),
          baseReturns: toDbMoney(returns.minus(line.baseReturns)),
          baseConsignDeduction: toDbMoney(
            deduction.minus(line.baseConsignDeduction),
          ),
          netBase: toDbMoney(netBase.minus(originalNet)),
        };
        const hasBaseDifference = Object.values(delta).some(
          (v) => !money(v).isZero(),
        );
        const digitalSources = sources.filter((s) => s.userId === line.userId);
        return {
          runId: run.runId,
          runVersion: run.runVersion,
          lineId: line.id,
          employeeId: line.employeeId,
          employeeName: [run.firstName, run.lastName].filter(Boolean).join(" "),
          userId: line.userId,
          frozenBranchId: line.branchId,
          approvedAt: run.approvedAt,
          payrollRunId: run.payrollRunId,
          payrollStatus: run.payrollStatus,
          paymentEvidence:
            run.payrollStatus === "paid"
              ? ("LINKED_PAYROLL_PAID" as const)
              : ("APPROVED_COMMISSION_ONLY" as const),
          original: {
            baseSales: line.baseSales,
            baseReturns: line.baseReturns,
            baseConsignDeduction: line.baseConsignDeduction,
            netBase: toDbMoney(originalNet),
            carryIn: line.carryIn,
            effectiveBase: line.effectiveBase,
            carryOut: line.carryOut,
            commissionAmount: line.commissionAmount,
            targetAmount: line.targetAmount,
            achievementPct: line.achievementPct,
            planId: line.planId,
            tierIndex: line.tierIndex,
            ratePct: line.ratePct,
            fixedBonus: line.fixedBonus,
          },
          current: {
            baseSales: toDbMoney(sales),
            baseReturns: toDbMoney(returns),
            baseConsignDeduction: toDbMoney(deduction),
            netBase: toDbMoney(netBase),
          },
          delta,
          hasBaseDifference,
          assessment: !hasBaseDifference
            ? ("UNCHANGED" as const)
            : digitalSources.length
              ? ("BASE_DIFFERENCE_WITH_DIGITAL_SOURCES_REQUIRES_REVIEW" as const)
              : ("BASE_DIFFERENCE_CAUSE_UNPROVEN" as const),
          digitalSources,
          payoutDifference: null,
          payoutAssessment: "REQUIRES_REVIEW" as const,
          payoutReason:
            "Historical full tier schedule and incentive options are not frozen; the selected tier alone cannot prove a corrected payout.",
        };
      });
      return {
        period,
        readOnly: true as const,
        scope: {
          frozenBranchId: input.branchId ?? null,
          userId: input.userId ?? null,
          baseScope: "COMPANY_WIDE_USER_ACTIVITY" as const,
        },
        semantics: {
          delta:
            "current minus original; returns and consignment deductions are positive deductions",
          cause:
            "Digital sources are review evidence, not proof that every historical difference was caused by digital exclusion.",
          carry:
            "Original carry and effective base stay frozen; current net base excludes carry and no corrected carry is propagated.",
        },
        rows,
      };
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}

/**
 * غلاف خدمة للراوتر لقراءة مراجعة فروقات الكروت الرقمية دون تسريب `requireDb()` إلى طبقة الراوترات.
 */
export async function reviewDigitalCommissionDifferencesForRun(
  input: DigitalCommissionReviewInput,
) {
  return reviewDigitalCommissionDifferences(requireDb(), input);
}
