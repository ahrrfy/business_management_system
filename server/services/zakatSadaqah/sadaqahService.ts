import { createHash } from "node:crypto";
import { TRPCError } from "@trpc/server";
import Decimal from "decimal.js";
import { and, desc, eq, gte, isNull, lt, sql } from "drizzle-orm";
import {
  accountingEntries,
  branches,
  charityBeneficiaries,
  charityDisbursements,
  invoices,
  receipts,
  sadaqahCarryovers,
  sadaqahInvoiceAllocations,
  sadaqahMonthlyRuns,
  sadaqahRules,
  users,
  zakatAssessments,
} from "../../../drizzle/schema";
import { appErrorMessage } from "@shared/errors";
import {
  computeMonthlySadaqahRunTotals,
  evaluateInvoiceSadaqah,
  type SadaqahRuleConfig,
} from "../../../shared/sadaqahRuleEngine";
import {
  SADAQAH_EFFECTIVE_START_MONTH,
  monthDisbursementDueDate,
  type CharityBeneficiaryCategory,
  type SadaqahAllocationStatus,
  type SadaqahDeductionMode,
} from "../../../shared/zakatSadaqahTerms";
import { getDb, type Tx } from "../../db";
import { extractInsertId } from "../../lib/insertId";
import { logAuditTx } from "../auditService";
import type { CashBucket } from "../cash/cashAvailability";
import { companyBranchScope, isBranchInScope } from "../companyBranchScope";
import { money, round2, toDateStr, toDbMoney } from "../money";
import { withTx, type Actor } from "../tx";
import {
  executeCharityDisbursementInTx,
  type CharityPaymentMethod,
} from "./disbursementHelper";
import {
  buildInvoiceSadaqahFactTx,
  reconcileMonthSadaqahPoolInTx,
} from "./invoiceHook";
import {
  assertRolesPostingReadinessTx,
  postSadaqahInterbranchTransferTx,
} from "./posting";
import { getFinancialPosition } from "../reportsFinancialService";

const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

function assertValidMonth(month: string): string {
  const m = month.trim();
  if (!MONTH_RE.test(m)) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "صيغة الشهر غير صالحة",
        why: `القيمة (${month}) لا تطابق الصيغة القياسية YYYY-MM`,
        doThis: "اختر الشهر بصيغة سنة-شهر مثل 2026-11",
      }),
    });
  }
  return m;
}

function validateRuleConfig(input: {
  isActive: boolean;
  mode: SadaqahDeductionMode;
  minInvoiceAmount: string;
  ratePercent: string;
  fixedAmount: string;
}) {
  const minD = round2(money(input.minInvoiceAmount));
  const rateD = round2(money(input.ratePercent));
  const fixedD = round2(money(input.fixedAmount));

  if (minD.lt(0)) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "الحد الأدنى لقيمة الفاتورة غير صالح",
        why: "لا يجوز أن يكون الحد الأدنى للاستقطاع رقماً سالباً",
        doThis: "أدخل صفراً أو مبلغاً موجباً بالدينار العراقي",
      }),
    });
  }
  if (rateD.lt(0) || rateD.gte(100)) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "نسبة استقطاع الصدقة خارج النطاق المسموح",
        why: `النسبة (${toDbMoney(rateD)}%) يجب أن تكون أقل من 100% حمايةً لربح الشركة`,
        doThis: "حدد نسبة مئوية معقولة من الربح (مثلاً 5% أو 10%)",
      }),
    });
  }
  if (input.isActive && input.mode === "PROFIT_PERCENTAGE" && rateD.lte(0)) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "تعذر تفعيل قاعدة النسبة المئوية",
        why: "النسبة المئوية تساوي صفراً بينما القاعدة مفعّلة",
        doThis: "أدخل نسبة مئوية أكبر من الصفر (مثل 5) أو أوقف تفعيل القاعدة",
      }),
    });
  }
  if (input.isActive && input.mode === "FIXED_AMOUNT" && fixedD.lte(0)) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "تعذر تفعيل قاعدة المبلغ الثابت",
        why: "مبلغ الصدقة الثابت يساوي صفراً بينما القاعدة مفعّلة",
        doThis: "أدخل مبلغاً ثابتاً أكبر من الصفر أو بدّل النمط إلى نسبة من الربح",
      }),
    });
  }
  return { minD, rateD, fixedD };
}

export async function getSadaqahRule(branchScopeId?: number | null) {
  const db = getDb();
  if (!db) {
    return {
      id: null as number | null,
      name: "قاعدة الصدقة الجارية على المبيعات",
      isActive: false,
      mode: "PROFIT_PERCENTAGE" as SadaqahDeductionMode,
      minInvoiceAmount: "50000.00",
      ratePercent: "5.00",
      fixedAmount: "0.00",
      branchScopeId: branchScopeId ?? (null as number | null),
      version: 0,
      updatedAt: null as Date | null,
    };
  }
  let row: typeof sadaqahRules.$inferSelect | undefined;
  if (branchScopeId != null) {
    [row] = await db
      .select()
      .from(sadaqahRules)
      .where(eq(sadaqahRules.branchScopeId, branchScopeId))
      .orderBy(desc(sadaqahRules.id))
      .limit(1);
  }
  if (!row) {
    [row] = await db
      .select()
      .from(sadaqahRules)
      .where(isNull(sadaqahRules.branchScopeId))
      .orderBy(desc(sadaqahRules.id))
      .limit(1);
  }
  if (!row) {
    return {
      id: null as number | null,
      name: "قاعدة الصدقة الجارية على المبيعات",
      isActive: false,
      mode: "PROFIT_PERCENTAGE" as SadaqahDeductionMode,
      minInvoiceAmount: "50000.00",
      ratePercent: "5.00",
      fixedAmount: "0.00",
      branchScopeId: branchScopeId ?? (null as number | null),
      version: 0,
      updatedAt: null as Date | null,
    };
  }
  return {
    id: Number(row.id),
    name: row.name,
    isActive: row.isActive,
    mode: row.mode,
    minInvoiceAmount: String(row.minInvoiceAmount),
    ratePercent: String(row.ratePercent),
    fixedAmount: String(row.fixedAmount),
    branchScopeId: row.branchScopeId != null ? Number(row.branchScopeId) : null,
    version: Number(row.version),
    updatedAt: row.updatedAt,
  };
}

export async function upsertSadaqahRule(
  input: {
    name?: string;
    isActive: boolean;
    mode: SadaqahDeductionMode;
    minInvoiceAmount: string;
    ratePercent: string;
    fixedAmount: string;
    branchScopeId?: number | null;
    retroactiveCurrentMonth?: boolean;
  },
  actor: Actor,
) {
  const { minD, rateD, fixedD } = validateRuleConfig(input);
  const ruleName =
    input.name?.trim() || "قاعدة الصدقة الجارية على المبيعات التامة";
  const targetBranchScope = input.branchScopeId ?? null;

  return withTx(async (tx) => {
    if (input.isActive) {
      await assertRolesPostingReadinessTx(
        tx,
        ["SADAQAH_EXPENSE", "SADAQAH_PAYABLE", "INTERBRANCH_CLEARING"],
        "تفعيل قاعدة الصدقة الجارية",
      );
    }

    const scopeWhere =
      targetBranchScope != null
        ? eq(sadaqahRules.branchScopeId, targetBranchScope)
        : isNull(sadaqahRules.branchScopeId);

    const [existing] = await tx
      .select()
      .from(sadaqahRules)
      .where(scopeWhere)
      .orderBy(desc(sadaqahRules.id))
      .for("update")
      .limit(1);

    let ruleId: number;
    let nextVersion: number;

    if (!existing) {
      nextVersion = 1;
      const [res] = await tx.insert(sadaqahRules).values({
        name: ruleName.slice(0, 160),
        isActive: input.isActive,
        mode: input.mode,
        minInvoiceAmount: toDbMoney(minD),
        ratePercent: toDbMoney(rateD),
        fixedAmount: toDbMoney(fixedD),
        branchScopeId: targetBranchScope,
        version: 1,
        updatedBy: actor.userId,
      });
      ruleId = extractInsertId(res);
    } else {
      ruleId = Number(existing.id);
      nextVersion = Number(existing.version) + 1;
      await tx
        .update(sadaqahRules)
        .set({
          name: ruleName.slice(0, 160),
          isActive: input.isActive,
          mode: input.mode,
          minInvoiceAmount: toDbMoney(minD),
          ratePercent: toDbMoney(rateD),
          fixedAmount: toDbMoney(fixedD),
          branchScopeId: targetBranchScope,
          version: nextVersion,
          updatedBy: actor.userId,
        })
        .where(eq(sadaqahRules.id, ruleId));
    }

    if (input.retroactiveCurrentMonth && input.isActive) {
      const currentMonth = toDateStr().slice(0, 7);
      await reconcileMonthSadaqahPoolInTx(
        tx,
        currentMonth,
        actor.userId,
        input.branchScopeId ?? null,
        { forceCurrentRule: true },
      );
    }

    await logAuditTx(tx, actor, {
      action: "zakatSadaqah.upsertRule",
      entityType: "sadaqahRule",
      entityId: ruleId,
      oldValue: existing ?? null,
      newValue: {
        isActive: input.isActive,
        mode: input.mode,
        minInvoiceAmount: toDbMoney(minD),
        ratePercent: toDbMoney(rateD),
        fixedAmount: toDbMoney(fixedD),
        branchScopeId: input.branchScopeId ?? null,
        version: nextVersion,
      },
    });

    return {
      id: ruleId,
      version: nextVersion,
      isActive: input.isActive,
      mode: input.mode,
      minInvoiceAmount: toDbMoney(minD),
      ratePercent: toDbMoney(rateD),
      fixedAmount: toDbMoney(fixedD),
      branchScopeId: input.branchScopeId ?? null,
    };
  });
}

export async function previewSadaqahRuleImpact(input: {
  mode: SadaqahDeductionMode;
  minInvoiceAmount: string;
  ratePercent: string;
  fixedAmount: string;
  branchScopeId?: number | null;
  month?: string;
  sampleInvoiceAmount?: string;
  sampleInvoiceProfit?: string;
}) {
  const month = assertValidMonth(input.month ?? toDateStr().slice(0, 7));
  const candidateRule: SadaqahRuleConfig = {
    isActive: true,
    mode: input.mode,
    minInvoiceAmount: input.minInvoiceAmount,
    ratePercent: input.ratePercent,
    fixedAmount: input.fixedAmount,
    branchScopeId: input.branchScopeId ?? null,
  };

  const sampleSale = input.sampleInvoiceAmount ?? "1000.00";
  const sampleProfit = input.sampleInvoiceProfit ?? "250.00";
  const sampleEvaluation = evaluateInvoiceSadaqah(
    {
      invoiceId: 0,
      branchId: input.branchScopeId ?? 1,
      invoiceStatus: "PAID",
      sourceType: "POS",
      netSaleAmount: sampleSale,
      realizedProfit: sampleProfit,
    },
    candidateRule,
  );

  const db = getDb();
  if (!db) {
    return {
      month,
      sampleEvaluation,
      monthSimulation: {
        scannedCompletedInvoices: 0,
        qualifyingInvoices: 0,
        protectedZeroInvoices: 0,
        belowThresholdInvoices: 0,
        estimatedMonthlySadaqah: "0.00",
      },
    };
  }

  const [y, m] = month.split("-").map(Number);
  const start = new Date(Date.UTC(y, m - 1, 1, 0, 0, 0));
  const endExclusive = new Date(Date.UTC(y, m, 1, 0, 0, 0));

  const simulation = await db.transaction(
    async (tx) => {
      const invRows = await tx
        .select({ id: invoices.id })
        .from(invoices)
        .where(
          and(
            eq(invoices.status, "PAID"),
            gte(
              sql`COALESCE(${invoices.paymentDate}, ${invoices.invoiceDate})`,
              start,
            ),
            lt(
              sql`COALESCE(${invoices.paymentDate}, ${invoices.invoiceDate})`,
              endExclusive,
            ),
            ...(input.branchScopeId != null
              ? [eq(invoices.branchId, input.branchScopeId)]
              : []),
          ),
        )
        .limit(500);

      let scannedCompletedInvoices = 0;
      let qualifyingInvoices = 0;
      let protectedZeroInvoices = 0;
      let belowThresholdInvoices = 0;
      let estimatedD = money(0);

      for (const row of invRows) {
        const built = await buildInvoiceSadaqahFactTx(tx, Number(row.id));
        if (!built) continue;
        const ev = evaluateInvoiceSadaqah(built.fact, candidateRule);
        if (ev.status === "NOT_COMPLETED" || ev.status === "RETURNED_DROPPED") {
          continue;
        }
        scannedCompletedInvoices += 1;
        if (ev.status === "ELIGIBLE_ACCRUED") {
          qualifyingInvoices += 1;
          estimatedD = estimatedD.plus(money(ev.allocatedAmount));
        } else if (ev.status === "PROTECTED_ZERO") {
          protectedZeroInvoices += 1;
        } else if (ev.status === "BELOW_THRESHOLD") {
          belowThresholdInvoices += 1;
        }
      }

      return {
        scannedCompletedInvoices,
        qualifyingInvoices,
        protectedZeroInvoices,
        belowThresholdInvoices,
        estimatedMonthlySadaqah: toDbMoney(round2(estimatedD)),
      };
    },
    { accessMode: "read only", isolationLevel: "repeatable read" },
  );

  return {
    month,
    sampleEvaluation,
    monthSimulation: simulation,
  };
}

type CarryoverSlice = {
  carryoverId: number;
  branchId: number;
  amount: string;
};

function buildCarryoverSlices(
  carryRows: Array<{
    id: number;
    branchId: number;
    remainingAvailable: Decimal;
  }>,
  totalToDeductD: Decimal,
  preferredSlices?: CarryoverSlice[] | null,
): CarryoverSlice[] {
  let rem = round2(Decimal.max(0, totalToDeductD));
  if (rem.lte(0) || carryRows.length === 0) return [];

  const availById = new Map<number, { branchId: number; avail: Decimal }>();
  for (const c of carryRows) {
    if (c.remainingAvailable.gt(0)) {
      availById.set(c.id, {
        branchId: c.branchId,
        avail: round2(c.remainingAvailable),
      });
    }
  }

  const slicesByCarryId = new Map<number, { branchId: number; amount: Decimal }>();
  const addSlice = (cId: number, branchId: number, take: Decimal) => {
    const prev = slicesByCarryId.get(cId);
    slicesByCarryId.set(cId, {
      branchId,
      amount: round2((prev?.amount ?? money(0)).plus(take)),
    });
  };

  if (Array.isArray(preferredSlices)) {
    for (const pref of preferredSlices) {
      if (rem.lte(0)) break;
      const entry = availById.get(Number(pref.carryoverId));
      if (!entry || entry.avail.lte(0)) continue;
      const take = Decimal.min(rem, entry.avail, round2(money(pref.amount)));
      if (take.gt(0)) {
        addSlice(Number(pref.carryoverId), entry.branchId, take);
        entry.avail = round2(entry.avail.minus(take));
        rem = round2(rem.minus(take));
      }
    }
  }

  for (const c of carryRows) {
    if (rem.lte(0)) break;
    const entry = availById.get(c.id);
    if (!entry || entry.avail.lte(0)) continue;
    const take = Decimal.min(rem, entry.avail);
    if (take.gt(0)) {
      addSlice(c.id, entry.branchId, take);
      entry.avail = round2(entry.avail.minus(take));
      rem = round2(rem.minus(take));
    }
  }

  return Array.from(slicesByCarryId.entries()).map(([carryoverId, v]) => ({
    carryoverId,
    branchId: v.branchId,
    amount: toDbMoney(v.amount),
  }));
}

/**
 * يحاكي توزيع أرصدة الترحيل السالب (Carryovers) مع الحفاظ الحرفي على التخصيصات المثبّتة
 * لكل مسيّر معتمد أو مصروف (`carryoverAllocationsJson`) بترتيب الاعتماد الفعلي،
 * لضمان عدم ضياع الاستهلاك السابق أو إعادة خصم الرصيد عند اختلاف ترتيب إنشاء المسيّرات عن اعتمادها.
 */
async function simulateCarryoversTx(
  tx: Tx,
  options?: { excludeRunId?: number | null; lockForUpdate?: boolean },
) {
  const carryQuery = tx
    .select({
      id: sadaqahCarryovers.id,
      branchId: sadaqahCarryovers.branchId,
      deltaAmount: sadaqahCarryovers.deltaAmount,
      appliedAmount: sadaqahCarryovers.appliedAmount,
      appliedInRunId: sadaqahCarryovers.appliedInRunId,
    })
    .from(sadaqahCarryovers)
    .orderBy(sadaqahCarryovers.id);
  const allCarries = options?.lockForUpdate
    ? await carryQuery.for("update")
    : await carryQuery;

  const runsQuery = tx
    .select({
      id: sadaqahMonthlyRuns.id,
      branchId: sadaqahMonthlyRuns.branchId,
      status: sadaqahMonthlyRuns.status,
      carryoverDeducted: sadaqahMonthlyRuns.carryoverDeducted,
      carryoverAllocationsJson: sadaqahMonthlyRuns.carryoverAllocationsJson,
      approvedAt: sadaqahMonthlyRuns.approvedAt,
    })
    .from(sadaqahMonthlyRuns)
    .where(sql`${sadaqahMonthlyRuns.status} IN ('APPROVED', 'DISBURSED')`)
    .orderBy(
      sql`${sadaqahMonthlyRuns.approvedAt} IS NULL ASC`,
      sadaqahMonthlyRuns.approvedAt,
      sadaqahMonthlyRuns.id,
    );
  const committedRuns = options?.lockForUpdate
    ? await runsQuery.for("update")
    : await runsQuery;

  const carryById = new Map(allCarries.map((c) => [Number(c.id), c] as const));
  const usedMap = new Map<number, Decimal>();
  const lastRunMap = new Map<number, number | null>();
  for (const c of allCarries) {
    usedMap.set(Number(c.id), money(0));
    lastRunMap.set(Number(c.id), null);
  }

  for (const r of committedRuns) {
    const rId = Number(r.id);
    if (options?.excludeRunId != null && rId === Number(options.excludeRunId)) {
      continue;
    }
    let remToConsume = round2(money(r.carryoverDeducted));
    if (remToConsume.lte(0)) continue;

    if (
      Array.isArray(r.carryoverAllocationsJson) &&
      r.carryoverAllocationsJson.length > 0
    ) {
      for (const slice of r.carryoverAllocationsJson) {
        if (remToConsume.lte(0)) break;
        const cId = Number(slice.carryoverId);
        const c = carryById.get(cId);
        if (!c) continue;
        if (r.branchId != null && Number(c.branchId) !== Number(r.branchId)) {
          continue;
        }
        const used = usedMap.get(cId) ?? money(0);
        const avail = Decimal.max(0, round2(money(c.deltaAmount).minus(used)));
        if (avail.lte(0)) continue;
        const take = Decimal.min(
          avail,
          remToConsume,
          round2(money(slice.amount)),
        );
        if (take.gt(0)) {
          usedMap.set(cId, round2(used.plus(take)));
          lastRunMap.set(cId, rId);
          remToConsume = round2(remToConsume.minus(take));
        }
      }
    }

    for (const c of allCarries) {
      if (remToConsume.lte(0)) break;
      if (r.branchId != null && Number(c.branchId) !== Number(r.branchId)) {
        continue;
      }
      const cId = Number(c.id);
      const used = usedMap.get(cId) ?? money(0);
      const avail = Decimal.max(0, round2(money(c.deltaAmount).minus(used)));
      if (avail.lte(0)) continue;
      const take = Decimal.min(avail, remToConsume);
      usedMap.set(cId, round2(used.plus(take)));
      lastRunMap.set(cId, rId);
      remToConsume = round2(remToConsume.minus(take));
    }
  }

  return allCarries.map((c) => {
    const cId = Number(c.id);
    const usedByCommitted = usedMap.get(cId) ?? money(0);
    const remainingAvailable = Decimal.max(
      0,
      round2(money(c.deltaAmount).minus(usedByCommitted)),
    );
    return {
      id: cId,
      branchId: Number(c.branchId),
      deltaAmount: String(c.deltaAmount),
      currentAppliedAmount: String(c.appliedAmount),
      currentAppliedInRunId:
        c.appliedInRunId != null ? Number(c.appliedInRunId) : null,
      simulatedAppliedAmount: toDbMoney(usedByCommitted),
      simulatedAppliedInRunId: lastRunMap.get(cId) ?? null,
      remainingAvailable,
    };
  });
}

async function syncCarryoversLedgerTx(tx: Tx): Promise<void> {
  const simulated = await simulateCarryoversTx(tx, { lockForUpdate: true });
  for (const item of simulated) {
    if (
      item.currentAppliedAmount !== item.simulatedAppliedAmount ||
      item.currentAppliedInRunId !== item.simulatedAppliedInRunId
    ) {
      await tx
        .update(sadaqahCarryovers)
        .set({
          appliedAmount: item.simulatedAppliedAmount,
          appliedInRunId: item.simulatedAppliedInRunId,
        })
        .where(eq(sadaqahCarryovers.id, item.id));
    }
  }
}

async function computeRunSnapshotTx(
  tx: Tx,
  month: string,
  branchId: number | null,
) {
  const scopeKey = branchId != null ? `BRANCH:${branchId}` : "COMPANY";

  // الفواتير المستحقة غير المرتبطة بمسيّر آخر (أو المرتبطة بمسيّر الشهر نفسه غير المصروف)
  const [existingRun] = await tx
    .select()
    .from(sadaqahMonthlyRuns)
    .where(
      and(
        eq(sadaqahMonthlyRuns.month, month),
        eq(sadaqahMonthlyRuns.scopeKey, scopeKey),
      ),
    )
    .limit(1);

  const allocRows = await tx
    .select({
      id: sadaqahInvoiceAllocations.id,
      invoiceId: sadaqahInvoiceAllocations.invoiceId,
      allocatedAmount: sadaqahInvoiceAllocations.allocatedAmount,
      revision: sadaqahInvoiceAllocations.revision,
    })
    .from(sadaqahInvoiceAllocations)
    .where(
      and(
        eq(sadaqahInvoiceAllocations.accrualMonth, month),
        eq(sadaqahInvoiceAllocations.status, "ELIGIBLE_ACCRUED"),
        ...(branchId != null
          ? [eq(sadaqahInvoiceAllocations.branchId, branchId)]
          : []),
        existingRun
          ? sql`(${sadaqahInvoiceAllocations.settledInRunId} IS NULL OR ${sadaqahInvoiceAllocations.settledInRunId} = ${existingRun.id})`
          : isNull(sadaqahInvoiceAllocations.settledInRunId),
      ),
    )
    .orderBy(sadaqahInvoiceAllocations.id);

  const simulatedCarries = await simulateCarryoversTx(tx, {
    excludeRunId: existingRun ? Number(existingRun.id) : null,
  });
  const carryRows = simulatedCarries.filter(
    (c) =>
      (branchId == null || c.branchId === branchId) &&
      c.remainingAvailable.gt(0),
  );

  const grossD = allocRows.reduce(
    (sum, r) => sum.plus(money(r.allocatedAmount)),
    money(0),
  );
  const pendingCarryD = carryRows.reduce(
    (sum, c) => sum.plus(c.remainingAvailable),
    money(0),
  );

  const totals = computeMonthlySadaqahRunTotals({
    grossAllocated: toDbMoney(grossD),
    pendingCarryover: toDbMoney(pendingCarryD),
  });

  const canonical = JSON.stringify({
    month,
    scopeKey,
    totals,
    allocs: allocRows.map((a) => `${a.id}:${a.allocatedAmount}:r${a.revision}`),
    carries: carryRows.map(
      (c) => `${c.id}:${c.deltaAmount}:${toDbMoney(c.remainingAvailable)}`,
    ),
  });
  const snapshotHash = createHash("sha256").update(canonical).digest("hex");

  const plannedCarrySlices = buildCarryoverSlices(
    carryRows,
    money(totals.carryoverDeducted),
    existingRun?.carryoverAllocationsJson ?? undefined,
  );

  return {
    scopeKey,
    existingRun,
    allocRows,
    carryRows,
    plannedCarrySlices,
    totals,
    qualifiedInvoiceCount: allocRows.length,
    snapshotHash,
  };
}

export async function prepareMonthlySadaqahRunTx(
  tx: Tx,
  input: { month: string; branchId?: number | null; notes?: string | null },
  actor: Actor,
) {
  const month = assertValidMonth(input.month);
  if (month < SADAQAH_EFFECTIVE_START_MONTH) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "الشهر المحدد يسبق تاريخ بدء منظومة الصدقة الجارية",
        why: `بدأت المنظومة عملها رسمياً اعتباراً من شهر (${SADAQAH_EFFECTIVE_START_MONTH}) ولا تُحتسب الأشهر الأقدم`,
        doThis: `اختر شهر (${SADAQAH_EFFECTIVE_START_MONTH}) أو ما بعده`,
      }),
    });
  }
  const branchId = input.branchId ?? null;

  await reconcileMonthSadaqahPoolInTx(tx, month, actor.userId, branchId);
  const snap = await computeRunSnapshotTx(tx, month, branchId);

  if (snap.existingRun && snap.existingRun.status === "DISBURSED") {
    throw new TRPCError({
      code: "CONFLICT",
      message: appErrorMessage({
        what: "مسيّر الصدقة لهذا الشهر مصروف ومغلق بالفعل",
        why: `تم إخراج كامل صدقة شهر (${month}) مسبقاً ولا يُعدل مسيّر مصروف`,
        doThis: "أي فروقات مرتجعات لاحقة ترحّل تلقائياً للمقاصة في مسيّر الشهر التالي",
      }),
    });
  }

  let runId: number;
  if (!snap.existingRun) {
    const [res] = await tx.insert(sadaqahMonthlyRuns).values({
      month,
      branchId,
      scopeKey: snap.scopeKey,
      grossAllocated: snap.totals.grossAllocated,
      carryoverDeducted: snap.totals.carryoverDeducted,
      carryoverAllocationsJson: snap.plannedCarrySlices,
      netPayable: snap.totals.netPayable,
      paidAmount: "0.00",
      remainingCarryoverOut: snap.totals.remainingCarryoverOut,
      qualifiedInvoiceCount: snap.qualifiedInvoiceCount,
      status: "PENDING_APPROVAL",
      snapshotHash: snap.snapshotHash,
      notes: input.notes?.trim() ? input.notes.trim().slice(0, 500) : null,
      createdBy: actor.userId,
    });
    runId = extractInsertId(res);
  } else {
    runId = Number(snap.existingRun.id);
    if (money(snap.existingRun.paidAmount).gt(0)) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "لا يمكن إعادة توليد مسيّر بدأ صرفه فعلياً",
          why: `تم صرف (${snap.existingRun.paidAmount} د.ع) من هذا المسيّر بالفعل`,
          doThis: "أكمل صرف الرصيد المتبقي من المسيّر المعتمد الحالي",
        }),
      });
    }
    await tx
      .update(sadaqahMonthlyRuns)
      .set({
        grossAllocated: snap.totals.grossAllocated,
        carryoverDeducted: snap.totals.carryoverDeducted,
        netPayable: snap.totals.netPayable,
        remainingCarryoverOut: snap.totals.remainingCarryoverOut,
        qualifiedInvoiceCount: snap.qualifiedInvoiceCount,
        status: "PENDING_APPROVAL",
        snapshotHash: snap.snapshotHash,
        approvedBy: null,
        approvedAt: null,
        notes:
          input.notes !== undefined
            ? input.notes?.trim()?.slice(0, 500) || null
            : snap.existingRun.notes,
      })
      .where(eq(sadaqahMonthlyRuns.id, runId));

    // تحرير ارتباطات التخصيصات وأرصدة المقاصة المرحّلة عند إعادة مسيّر معتمد غير مدفوع إلى بانتظار الاعتماد
    await tx
      .update(sadaqahInvoiceAllocations)
      .set({ settledInRunId: null })
      .where(eq(sadaqahInvoiceAllocations.settledInRunId, runId));
    await syncCarryoversLedgerTx(tx);
  }

  return {
    runId,
    month,
    status: "PENDING_APPROVAL" as const,
    ...snap.totals,
    qualifiedInvoiceCount: snap.qualifiedInvoiceCount,
    snapshotHash: snap.snapshotHash,
  };
}

export async function prepareMonthlySadaqahRun(
  input: { month: string; branchId?: number | null; notes?: string | null },
  actor: Actor,
) {
  return withTx((tx) => prepareMonthlySadaqahRunTx(tx, input, actor));
}

async function assertIndependentOrOwnerApproverTx(
  tx: Tx,
  makerUserId: number,
  actor: Actor,
  entityTitle: string,
): Promise<boolean> {
  const [freshActor] = await tx
    .select({
      id: users.id,
      isActive: users.isActive,
      isOwner: users.isOwner,
    })
    .from(users)
    .where(eq(users.id, actor.userId))
    .for("share")
    .limit(1);

  if (!freshActor || !freshActor.isActive) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: appErrorMessage({
        what: `تعذر اعتماد ${entityTitle}`,
        why: "حساب المستخدم المعتمد غير نشط حالياً",
        doThis: "سجّل الدخول بحساب إداري أو مالك نشط ثم أعد المحاولة",
      }),
    });
  }

  const isOwner = freshActor.isOwner === true;
  if (!isOwner && Number(makerUserId) === Number(actor.userId)) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: appErrorMessage({
        what: `لا يجوز اعتماد ${entityTitle} من قِبل مُعِدّه نفسه`,
        why: "فصل المهام يمنع غير المالك من اعتماد الكشف المالي الذي أنشأه بنفسه",
        doThis: "اطلب من المالك أو مدير/مراجع آخر اعتماد الكشف",
      }),
    });
  }
  return isOwner;
}

/**
 * يحسب صافي التزام الصدقة النقدي لكل فرع في مسيّر موحّد للشركة بعد مقاصة أرصدة الترحيل،
 * ويُثبت قيود التسوية البينية (INTERBRANCH_CLEARING) لأي مقاصة ترحيل عابرة للفروع (فرع أ استُهلك رصيده
 * المقدم لتغطية استحقاق فرع ب)، بما في ذلك الحالة التي تغطي فيها المقاصة كامل المسيّر دون صرف نقدي!
 */
async function syncCrossBranchCarryoverClearingTx(
  tx: Tx,
  run: typeof sadaqahMonthlyRuns.$inferSelect,
  actorUserId: number,
): Promise<Map<number, Decimal>> {
  const runId = Number(run.id);
  const allocByBranchRows = await tx
    .select({
      branchId: sadaqahInvoiceAllocations.branchId,
      gross: sql<string>`CAST(COALESCE(SUM(${sadaqahInvoiceAllocations.allocatedAmount}), 0) AS CHAR)`,
    })
    .from(sadaqahInvoiceAllocations)
    .where(
      and(
        eq(sadaqahInvoiceAllocations.settledInRunId, runId),
        eq(sadaqahInvoiceAllocations.status, "ELIGIBLE_ACCRUED"),
      ),
    )
    .groupBy(sadaqahInvoiceAllocations.branchId)
    .orderBy(sadaqahInvoiceAllocations.branchId);

  const grossLeftByBranch = new Map<number, Decimal>();
  for (const r of allocByBranchRows) {
    grossLeftByBranch.set(Number(r.branchId), round2(money(r.gross)));
  }

  if (run.branchId != null) {
    return grossLeftByBranch;
  }

  let carryBudget = round2(money(run.carryoverDeducted));
  const carryLeftByBranch = new Map<number, Decimal>();
  if (carryBudget.gt(0)) {
    const persistedSlices = Array.isArray(run.carryoverAllocationsJson)
      ? run.carryoverAllocationsJson
      : [];
    if (persistedSlices.length > 0) {
      for (const sl of persistedSlices) {
        if (carryBudget.lte(0)) break;
        const b = Number(sl.branchId);
        const take = Decimal.min(carryBudget, round2(money(sl.amount)));
        if (take.gt(0)) {
          carryLeftByBranch.set(
            b,
            round2((carryLeftByBranch.get(b) ?? money(0)).plus(take)),
          );
          carryBudget = round2(carryBudget.minus(take));
        }
      }
    } else {
      const carryRows = await tx
        .select({
          branchId: sadaqahCarryovers.branchId,
          appliedAmount: sadaqahCarryovers.appliedAmount,
        })
        .from(sadaqahCarryovers)
        .where(eq(sadaqahCarryovers.appliedInRunId, runId))
        .orderBy(sadaqahCarryovers.id);
      for (const cr of carryRows) {
        if (carryBudget.lte(0)) break;
        const b = Number(cr.branchId);
        const take = Decimal.min(carryBudget, round2(money(cr.appliedAmount)));
        if (take.gt(0)) {
          carryLeftByBranch.set(
            b,
            round2((carryLeftByBranch.get(b) ?? money(0)).plus(take)),
          );
          carryBudget = round2(carryBudget.minus(take));
        }
      }
    }
  }

  // 1) مقاصة داخل الفرع الواحد أولاً (لا تحتاج قيد تسوية بين الفروع)
  for (const [b, cAmt] of Array.from(carryLeftByBranch.entries()).sort(
    (a, z) => a[0] - z[0],
  )) {
    if (cAmt.lte(0)) continue;
    const gAmt = grossLeftByBranch.get(b) ?? money(0);
    if (gAmt.lte(0)) continue;
    const same = Decimal.min(cAmt, gAmt);
    carryLeftByBranch.set(b, round2(cAmt.minus(same)));
    grossLeftByBranch.set(b, round2(gAmt.minus(same)));
  }

  // 2) مقاصة عابرة للفروع: ترحيل الفرع A يخفض التزام الفرع B عبر INTERBRANCH_CLEARING (origin=B, funding=A)
  // نخزن الصافي الموقّع لكل زوج فروع مرتب (minB:maxB): موجب = تدفق origin=minB -> funding=maxB
  const targetSignedByPair = new Map<string, Decimal>();
  for (const [carryBranchA, initRemCarry] of Array.from(
    carryLeftByBranch.entries(),
  ).sort((a, z) => a[0] - z[0])) {
    let remCarry = initRemCarry;
    if (remCarry.lte(0)) continue;
    for (const [allocBranchB, remGross] of Array.from(
      grossLeftByBranch.entries(),
    ).sort((a, z) => a[0] - z[0])) {
      if (remCarry.lte(0)) break;
      if (allocBranchB === carryBranchA || remGross.lte(0)) continue;
      const cross = Decimal.min(remCarry, remGross);
      if (cross.gt(0)) {
        remCarry = round2(remCarry.minus(cross));
        carryLeftByBranch.set(carryBranchA, remCarry);
        grossLeftByBranch.set(allocBranchB, round2(remGross.minus(cross)));
        const minB = Math.min(allocBranchB, carryBranchA);
        const maxB = Math.max(allocBranchB, carryBranchA);
        const pairKey = `${minB}:${maxB}`;
        const signed = allocBranchB === minB ? cross : cross.neg();
        targetSignedByPair.set(
          pairKey,
          round2((targetSignedByPair.get(pairKey) ?? money(0)).plus(signed)),
        );
      }
    }
  }

  const existingCarryIbRows = await tx
    .select({
      amount: accountingEntries.amount,
      dedupeKey: accountingEntries.dedupeKey,
    })
    .from(accountingEntries)
    .where(
      sql`${accountingEntries.dedupeKey} LIKE ${`SADAQAH_INTERBRANCH_OUT:CARRY:RUN:${runId}:%`}`,
    );

  const postedSignedByPair = new Map<string, Decimal>();
  for (const row of existingCarryIbRows) {
    const m = (row.dedupeKey ?? "").match(
      /^SADAQAH_INTERBRANCH_OUT:CARRY:RUN:\d+:O(\d+):F(\d+):S\d+$/,
    );
    if (!m) continue;
    const orig = Number(m[1]);
    const fund = Number(m[2]);
    const minB = Math.min(orig, fund);
    const maxB = Math.max(orig, fund);
    const pairKey = `${minB}:${maxB}`;
    const amt = round2(money(row.amount));
    const signed = orig === minB ? amt : amt.neg();
    postedSignedByPair.set(
      pairKey,
      round2((postedSignedByPair.get(pairKey) ?? money(0)).plus(signed)),
    );
  }

  const allPairKeys = Array.from(
    new Set([
      ...Array.from(targetSignedByPair.keys()),
      ...Array.from(postedSignedByPair.keys()),
    ]),
  ).sort();

  let seq = existingCarryIbRows.length;
  for (const pairKey of allPairKeys) {
    const [minBStr, maxBStr] = pairKey.split(":");
    const minB = Number(minBStr);
    const maxB = Number(maxBStr);
    const target = targetSignedByPair.get(pairKey) ?? money(0);
    const posted = postedSignedByPair.get(pairKey) ?? money(0);
    const diff = round2(target.minus(posted));
    if (diff.isZero()) continue;
    seq += 1;
    const originBranchId = diff.gt(0) ? minB : maxB;
    const fundingBranchId = diff.gt(0) ? maxB : minB;
    await postSadaqahInterbranchTransferTx(tx, {
      originBranchId,
      fundingBranchId,
      amount: diff.abs(),
      dedupeSuffix: `CARRY:RUN:${runId}:O${originBranchId}:F${fundingBranchId}:S${seq}`,
      createdBy: actorUserId,
      notes: `مقاصة ترحيل صدقة عابر للفروع — مسيّر شهر (${run.month}) #${runId}`,
    });
  }

  return grossLeftByBranch;
}

export async function approveMonthlySadaqahRunTx(
  tx: Tx,
  runId: number,
  actor: Actor,
) {
  const [run] = await tx
    .select()
    .from(sadaqahMonthlyRuns)
    .where(eq(sadaqahMonthlyRuns.id, runId))
    .for("update")
    .limit(1);

  if (!run) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: appErrorMessage({
        what: "مسيّر الصدقة الشهري غير موجود",
        why: `لم يُعثر على مسيّر صدقة بالمعرف (#${runId})`,
        doThis: "حدّث الصفحة وولّد مسيّر الشهر أولاً",
      }),
    });
  }

  const scope = companyBranchScope(actor);
  if (!isBranchInScope(scope, run.branchId)) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: appErrorMessage({
        what: "لا يجوز اعتماد مسيّر صدقة خارج نطاق فرعك",
        why: "المسيّر المطلوب يخص الشركة كاملة أو فرعاً آخر غير مسند لحسابك",
        doThis: "اطلب من المالك أو الإدارة العامة اعتماد المسيّر العابر للفروع",
      }),
    });
  }

  if (run.status === "APPROVED" || run.status === "DISBURSED") {
    return run;
  }

  await assertIndependentOrOwnerApproverTx(
    tx,
    Number(run.createdBy),
    actor,
    "مسيّر الصدقة الشهري",
  );

  const branchId = run.branchId != null ? Number(run.branchId) : null;
  await reconcileMonthSadaqahPoolInTx(tx, run.month, actor.userId, branchId);
  const snap = await computeRunSnapshotTx(tx, run.month, branchId);

  if (snap.snapshotHash !== run.snapshotHash) {
    throw new TRPCError({
      code: "CONFLICT",
      message: appErrorMessage({
        what: "تغيّرت فواتير الشهر أو المرتجعات منذ تجهيز المسيّر",
        why: "انحرفت بصمة التخصيصات عن النسخة المعروضة للاعتماد",
        doThis: "اضغط «تحديث احتساب الشهر» لقراءة الأرقام المحدثة ثم اعتمد المسيّر",
      }),
    });
  }

  // ربط التخصيصات المؤهلة بهذا المسيّر ومزامنة استهلاك أرصدة الـ Carryovers بترتيب الأقدم (FIFO)
  for (const alloc of snap.allocRows) {
    await tx
      .update(sadaqahInvoiceAllocations)
      .set({ settledInRunId: runId })
      .where(eq(sadaqahInvoiceAllocations.id, Number(alloc.id)));
  }

  const nextStatus =
    money(snap.totals.netPayable).lte(0) ? "DISBURSED" : "APPROVED";

  await tx
    .update(sadaqahMonthlyRuns)
    .set({
      grossAllocated: snap.totals.grossAllocated,
      carryoverDeducted: snap.totals.carryoverDeducted,
      carryoverAllocationsJson: snap.plannedCarrySlices,
      netPayable: snap.totals.netPayable,
      remainingCarryoverOut: snap.totals.remainingCarryoverOut,
      qualifiedInvoiceCount: snap.qualifiedInvoiceCount,
      status: nextStatus,
      approvedBy: actor.userId,
      approvedAt: new Date(),
    })
    .where(eq(sadaqahMonthlyRuns.id, runId));

  await syncCarryoversLedgerTx(tx);

  await logAuditTx(tx, actor, {
    action: "zakatSadaqah.approveRun",
    entityType: "sadaqahMonthlyRun",
    entityId: runId,
    oldValue: { status: run.status },
    newValue: {
      status: nextStatus,
      month: run.month,
      netPayable: snap.totals.netPayable,
      carryoverDeducted: snap.totals.carryoverDeducted,
    },
  });

  const [updated] = await tx
    .select()
    .from(sadaqahMonthlyRuns)
    .where(eq(sadaqahMonthlyRuns.id, runId))
    .limit(1);
  if (updated && updated.branchId == null) {
    await syncCrossBranchCarryoverClearingTx(tx, updated, actor.userId);
  }
  return updated!;
}

/**
 * يعيد التحقق من سلامة التخصيصات والمقاصة للمسيّر المعتمد قبل السماح بصرفه،
 * حتى لا يُصرف مبلغ لم تعد فواتيره قائمة بسبب مرتجع أو إلغاء وقع بين الاعتماد والصرف.
 */
async function revalidateApprovedSadaqahRunTx(
  tx: Tx,
  runId: number,
  actorUserId: number | null,
) {
  const [run] = await tx
    .select()
    .from(sadaqahMonthlyRuns)
    .where(eq(sadaqahMonthlyRuns.id, runId))
    .for("update")
    .limit(1);
  if (!run || run.status !== "APPROVED") {
    return run!;
  }

  const branchId = run.branchId != null ? Number(run.branchId) : null;
  await reconcileMonthSadaqahPoolInTx(tx, run.month, actorUserId, branchId);
  const snap = await computeRunSnapshotTx(tx, run.month, branchId);

  const alreadyPaidD = round2(money(run.paidAmount));
  const grossD = round2(money(snap.totals.grossAllocated));
  const availCarryD = round2(
    money(snap.totals.carryoverDeducted).plus(
      money(snap.totals.remainingCarryoverOut),
    ),
  );

  // لا نخصم من المقاصة أكثر مما يبقي صافي المسيّر >= ما دُفع فعلياً، والباقي يظل متاحاً للشهر القادم
  const maxDeductibleCarryD = Decimal.max(0, round2(grossD.minus(alreadyPaidD)));
  const effectiveCarryDeductedD = Decimal.min(availCarryD, maxDeductibleCarryD);
  const rawNetAfterCarryD = round2(grossD.minus(effectiveCarryDeductedD));
  const effectiveRemainingCarryOutD = Decimal.max(
    0,
    round2(availCarryD.minus(effectiveCarryDeductedD)),
  );
  const effectiveNetPayableD = Decimal.max(alreadyPaidD, rawNetAfterCarryD);

  if (alreadyPaidD.isZero()) {
    await tx
      .update(sadaqahInvoiceAllocations)
      .set({ settledInRunId: null })
      .where(eq(sadaqahInvoiceAllocations.settledInRunId, runId));
  }
  for (const alloc of snap.allocRows) {
    await tx
      .update(sadaqahInvoiceAllocations)
      .set({ settledInRunId: runId })
      .where(eq(sadaqahInvoiceAllocations.id, Number(alloc.id)));
  }

  const nextStatus = effectiveNetPayableD.lte(alreadyPaidD)
    ? "DISBURSED"
    : "APPROVED";

  const revalidatedSlices = buildCarryoverSlices(
    snap.carryRows,
    effectiveCarryDeductedD,
    run.carryoverAllocationsJson ?? undefined,
  );

  await tx
    .update(sadaqahMonthlyRuns)
    .set({
      grossAllocated: toDbMoney(grossD),
      carryoverDeducted: toDbMoney(effectiveCarryDeductedD),
      carryoverAllocationsJson: revalidatedSlices,
      netPayable: toDbMoney(effectiveNetPayableD),
      remainingCarryoverOut: toDbMoney(effectiveRemainingCarryOutD),
      qualifiedInvoiceCount: snap.qualifiedInvoiceCount,
      snapshotHash: snap.snapshotHash,
      status: nextStatus,
    })
    .where(eq(sadaqahMonthlyRuns.id, runId));

  await syncCarryoversLedgerTx(tx);

  const [updated] = await tx
    .select()
    .from(sadaqahMonthlyRuns)
    .where(eq(sadaqahMonthlyRuns.id, runId))
    .limit(1);
  if (updated && updated.branchId == null) {
    await syncCrossBranchCarryoverClearingTx(
      tx,
      updated,
      actorUserId ?? Number(run.createdBy),
    );
  }
  return updated!;
}

export async function approveMonthlySadaqahRun(
  input: { runId: number },
  actor: Actor,
) {
  return withTx((tx) => approveMonthlySadaqahRunTx(tx, input.runId, actor));
}

export async function disburseMonthlySadaqahRun(
  input: {
    month: string;
    runId?: number | null;
    branchId: number;
    beneficiaryId?: number | null;
    beneficiaryName?: string | null;
    amount: string;
    paymentMethod: CharityPaymentMethod;
    cashBucket?: CashBucket | null;
    shiftId?: number | null;
    referenceNumber?: string | null;
    notes?: string | null;
    clientRequestId: string;
  },
  actor: Actor,
) {
  const month = assertValidMonth(input.month);

  return withTx(async (tx) => {
    const scope = companyBranchScope(actor);
    if (scope.branchId != null && Number(input.branchId) !== scope.branchId) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: appErrorMessage({
          what: "لا يمكن صرف الصدقة من فرع آخر",
          why: "حسابك مقصور على فرعك المسند فقط",
          doThis: "اختر فرعك الحالي للصرف أو اطلب تنفيذ الصرف من الإدارة العامة",
        }),
      });
    }

    let targetRunId = input.runId ?? null;
    if (targetRunId == null) {
      const prepared = await prepareMonthlySadaqahRunTx(
        tx,
        { month, branchId: scope.branchId, notes: input.notes },
        actor,
      );
      targetRunId = prepared.runId;
    }

    let [run] = await tx
      .select()
      .from(sadaqahMonthlyRuns)
      .where(eq(sadaqahMonthlyRuns.id, targetRunId))
      .for("update")
      .limit(1);

    if (!run) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "مسيّر الصدقة غير موجود",
          why: "لم يُعثر على مسيّر الصدقة المطلوب صرفه",
          doThis: "حدّث الصفحة وأعد المحاولة",
        }),
      });
    }

    if (!isBranchInScope(scope, run.branchId)) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: appErrorMessage({
          what: "مسيّر الصدقة خارج نطاق صلاحية فرعك",
          why: "لا يجوز لمستخدم مقصور على فرع صرف مسيّر يخص الشركة أو فرعاً آخر",
          doThis: "اختر مسيّر فرعك أو اطلب الصرف من المالك أو الإدارة العامة",
        }),
      });
    }
    if (run.branchId != null && Number(run.branchId) !== Number(input.branchId)) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "فرع الصرف لا يطابق فرع مسيّر الصدقة",
          why: `المسيّر مخصص للفرع (#${run.branchId}) بينما طُلب الصرف من الفرع (#${input.branchId})`,
          doThis: "اختر نفس فرع المسيّر عند إصدار سند الصرف",
        }),
      });
    }

    // فحص تكرار طلب الصرف أولاً قبل إعادة التحقق أو رفض حالة DISBURSED
    const [existingDisb] = await tx
      .select()
      .from(charityDisbursements)
      .where(eq(charityDisbursements.clientRequestId, input.clientRequestId.trim()))
      .limit(1);
    if (existingDisb) {
      const replayed = await executeCharityDisbursementInTx(
        tx,
        {
          kind: "SADAQAH_RUN",
          sadaqahRunId: Number(run.id),
          branchId: input.branchId,
          beneficiaryId: input.beneficiaryId,
          beneficiaryName: input.beneficiaryName,
          amount: input.amount,
          paymentMethod: input.paymentMethod,
          cashBucket: input.cashBucket,
          shiftId: input.shiftId,
          referenceNumber: input.referenceNumber,
          notes: input.notes,
          clientRequestId: input.clientRequestId,
          makerUserIds: [run.createdBy],
        },
        actor,
      );
      return {
        ...replayed,
        runId: Number(run.id),
        runStatus: run.status,
        remainingUnpaid: toDbMoney(
          Decimal.max(0, money(run.netPayable).minus(money(run.paidAmount))),
        ),
      };
    }

    if (run.status === "DRAFT" || run.status === "PENDING_APPROVAL") {
      run = await approveMonthlySadaqahRunTx(tx, Number(run.id), actor);
    } else if (run.status === "APPROVED") {
      run = await revalidateApprovedSadaqahRunTx(
        tx,
        Number(run.id),
        actor.userId,
      );
    }

    const remainingD = round2(
      money(run.netPayable).minus(money(run.paidAmount)),
    );
    if (remainingD.lte(0) || run.status === "DISBURSED") {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "لا يوجد رصيد متبقٍ قابل للصرف في هذا المسيّر",
          why: `صافي مسيّر شهر (${run.month}) البالغ (${run.netPayable} د.ع) تم صرفه أو تسويته بالكامل`,
          doThis: "راجع سجل دفعات الصرف أدناه للاطلاع على إيصالات السداد",
        }),
      });
    }

    const payAmountD = round2(money(input.amount));
    if (payAmountD.gt(remainingD)) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "مبلغ الصرف يتجاوز صافي الصدقة المستحق للشهر",
          why: `المطلوب صرفه (${toDbMoney(payAmountD)} د.ع) أكبر من الرصيد المتبقي (${toDbMoney(remainingD)} د.ع)`,
          doThis: `أدخل مبلغاً لا يتجاوز (${toDbMoney(remainingD)} د.ع)`,
        }),
      });
    }

    const disb = await executeCharityDisbursementInTx(
      tx,
      {
        kind: "SADAQAH_RUN",
        sadaqahRunId: Number(run.id),
        branchId: input.branchId,
        beneficiaryId: input.beneficiaryId,
        beneficiaryName: input.beneficiaryName,
        amount: toDbMoney(payAmountD),
        paymentMethod: input.paymentMethod,
        cashBucket: input.cashBucket,
        shiftId: input.shiftId,
        referenceNumber: input.referenceNumber,
        notes: input.notes,
        clientRequestId: input.clientRequestId,
        makerUserIds: [run.createdBy],
      },
      actor,
    );

    // عند صرف مسيّر موحّد للشركة من خزينة فرع تمويل واحد، نبرئ التزام الفروع المنشئة عبر INTERBRANCH_CLEARING
    if (run.branchId == null) {
      const fundingBranchId = Number(input.branchId);
      const branchNet = await syncCrossBranchCarryoverClearingTx(
        tx,
        run,
        actor.userId,
      );

      // طرح الدفعات الجزئية السابقة المسددة على هذا المسيّر لكل فرع
      const priorDisbs = await tx
        .select({
          id: charityDisbursements.id,
          branchId: charityDisbursements.branchId,
          amount: charityDisbursements.amount,
        })
        .from(charityDisbursements)
        .where(
          and(
            eq(charityDisbursements.sadaqahRunId, Number(run.id)),
            sql`${charityDisbursements.id} <> ${disb.disbursementId}`,
          ),
        );
      if (priorDisbs.length > 0) {
        const priorIbOuts = await tx
          .select({
            branchId: accountingEntries.branchId,
            amount: accountingEntries.amount,
            dedupeKey: accountingEntries.dedupeKey,
          })
          .from(accountingEntries)
          .where(
            sql`${accountingEntries.dedupeKey} LIKE ${`SADAQAH_INTERBRANCH_OUT:RUN:${Number(run.id)}:D%`}`,
          );
        for (const pd of priorDisbs) {
          const pdPrefix = `SADAQAH_INTERBRANCH_OUT:RUN:${Number(run.id)}:D${Number(pd.id)}:B`;
          let ibSum = money(0);
          for (const ib of priorIbOuts) {
            if ((ib.dedupeKey ?? "").startsWith(pdPrefix) && ib.branchId != null) {
              const b = Number(ib.branchId);
              const amt = round2(money(ib.amount));
              ibSum = round2(ibSum.plus(amt));
              branchNet.set(
                b,
                Decimal.max(0, round2((branchNet.get(b) ?? money(0)).minus(amt))),
              );
            }
          }
          const ownSettled = Decimal.max(0, round2(money(pd.amount).minus(ibSum)));
          if (ownSettled.gt(0)) {
            const fb = Number(pd.branchId);
            branchNet.set(
              fb,
              Decimal.max(
                0,
                round2((branchNet.get(fb) ?? money(0)).minus(ownSettled)),
              ),
            );
          }
        }
      }

      // توزيع الدفعة الحالية: تسوية حصة فرع التمويل نفسه أولاً، ثم نقل حصص الفروع الأخرى عبر حساب جاري الفروع
      let leftToAllocate = payAmountD;
      const ownRemaining = branchNet.get(fundingBranchId) ?? money(0);
      if (ownRemaining.gt(0)) {
        const ownShare = Decimal.min(leftToAllocate, ownRemaining);
        leftToAllocate = round2(leftToAllocate.minus(ownShare));
      }
      for (const [origBranchId, rem] of Array.from(branchNet.entries()).sort(
        (a, b) => a[0] - b[0],
      )) {
        if (leftToAllocate.lte(0)) break;
        if (origBranchId === fundingBranchId || rem.lte(0)) continue;
        const share = Decimal.min(leftToAllocate, rem);
        if (share.gt(0)) {
          await postSadaqahInterbranchTransferTx(tx, {
            originBranchId: origBranchId,
            fundingBranchId,
            amount: share,
            dedupeSuffix: `RUN:${Number(run.id)}:D${disb.disbursementId}:B${origBranchId}`,
            createdBy: actor.userId,
            notes: `تسوية صدقة شهر (${run.month}) بين الفروع — مسيّر #${Number(run.id)}`,
          });
          leftToAllocate = round2(leftToAllocate.minus(share));
        }
      }
    }

    const nextPaidD = round2(money(run.paidAmount).plus(payAmountD));
    const nextStatus = nextPaidD.gte(money(run.netPayable))
      ? "DISBURSED"
      : "APPROVED";

    await tx
      .update(sadaqahMonthlyRuns)
      .set({
        paidAmount: toDbMoney(nextPaidD),
        status: nextStatus,
      })
      .where(eq(sadaqahMonthlyRuns.id, Number(run.id)));

    return {
      ...disb,
      runId: Number(run.id),
      runStatus: nextStatus,
      remainingUnpaid: toDbMoney(
        Decimal.max(0, money(run.netPayable).minus(nextPaidD)),
      ),
    };
  });
}

export async function listSadaqahAllocations(input: {
  month?: string;
  status?: SadaqahAllocationStatus;
  branchId?: number;
  search?: string;
  limit?: number;
}) {
  const db = getDb();
  if (!db) return [];
  const limit = Math.min(Math.max(input.limit ?? 150, 1), 500);
  const q = input.search?.trim();

  const rows = await db
    .select({
      id: sadaqahInvoiceAllocations.id,
      invoiceId: sadaqahInvoiceAllocations.invoiceId,
      invoiceNumber: invoices.invoiceNumber,
      sourceType: invoices.sourceType,
      invoiceStatus: invoices.status,
      invoiceTotal: invoices.total,
      branchId: sadaqahInvoiceAllocations.branchId,
      branchName: branches.name,
      accrualMonth: sadaqahInvoiceAllocations.accrualMonth,
      netSaleAmount: sadaqahInvoiceAllocations.netSaleAmount,
      realizedProfit: sadaqahInvoiceAllocations.realizedProfit,
      allocatedAmount: sadaqahInvoiceAllocations.allocatedAmount,
      status: sadaqahInvoiceAllocations.status,
      settledInRunId: sadaqahInvoiceAllocations.settledInRunId,
      reasonSnapshot: sadaqahInvoiceAllocations.reasonSnapshot,
      updatedAt: sadaqahInvoiceAllocations.updatedAt,
    })
    .from(sadaqahInvoiceAllocations)
    .innerJoin(invoices, eq(invoices.id, sadaqahInvoiceAllocations.invoiceId))
    .leftJoin(branches, eq(branches.id, sadaqahInvoiceAllocations.branchId))
    .where(
      and(
        ...(input.month
          ? [eq(sadaqahInvoiceAllocations.accrualMonth, input.month)]
          : []),
        ...(input.status
          ? [eq(sadaqahInvoiceAllocations.status, input.status)]
          : []),
        ...(input.branchId != null
          ? [eq(sadaqahInvoiceAllocations.branchId, input.branchId)]
          : []),
        ...(q
          ? [sql`${invoices.invoiceNumber} LIKE ${`%${q}%`}`]
          : []),
      ),
    )
    .orderBy(desc(sadaqahInvoiceAllocations.id))
    .limit(limit);

  return rows.map((r) => ({
    ...r,
    id: Number(r.id),
    invoiceId: Number(r.invoiceId),
    branchId: Number(r.branchId),
    settledInRunId: r.settledInRunId != null ? Number(r.settledInRunId) : null,
    invoiceTotal: String(r.invoiceTotal),
    netSaleAmount: String(r.netSaleAmount),
    realizedProfit: String(r.realizedProfit),
    allocatedAmount: String(r.allocatedAmount),
  }));
}

export async function getInvoiceSadaqahSummary(invoiceId: number) {
  const db = getDb();
  if (!db) return null;
  const [row] = await db
    .select({
      allocatedAmount: sadaqahInvoiceAllocations.allocatedAmount,
      status: sadaqahInvoiceAllocations.status,
      accrualMonth: sadaqahInvoiceAllocations.accrualMonth,
      reasonSnapshot: sadaqahInvoiceAllocations.reasonSnapshot,
    })
    .from(sadaqahInvoiceAllocations)
    .where(eq(sadaqahInvoiceAllocations.invoiceId, invoiceId))
    .limit(1);
  if (!row) return null;
  return {
    allocatedAmount: String(row.allocatedAmount),
    status: row.status,
    accrualMonth: row.accrualMonth,
    reasonSnapshot: row.reasonSnapshot,
  };
}

export async function listSadaqahMonthlyRuns(branchId?: number) {
  const db = getDb();
  if (!db) return [];
  const rows = await db
    .select()
    .from(sadaqahMonthlyRuns)
    .where(branchId != null ? eq(sadaqahMonthlyRuns.branchId, branchId) : undefined)
    .orderBy(desc(sadaqahMonthlyRuns.month), desc(sadaqahMonthlyRuns.id))
    .limit(48);

  return rows.map((r) => ({
    id: Number(r.id),
    month: r.month,
    branchId: r.branchId != null ? Number(r.branchId) : null,
    scopeKey: r.scopeKey,
    grossAllocated: String(r.grossAllocated),
    carryoverDeducted: String(r.carryoverDeducted),
    netPayable: String(r.netPayable),
    paidAmount: String(r.paidAmount),
    remainingUnpaid: toDbMoney(
      Decimal.max(0, money(r.netPayable).minus(money(r.paidAmount))),
    ),
    remainingCarryoverOut: String(r.remainingCarryoverOut),
    qualifiedInvoiceCount: Number(r.qualifiedInvoiceCount),
    status: r.status,
    notes: r.notes,
    createdBy: Number(r.createdBy),
    approvedBy: r.approvedBy != null ? Number(r.approvedBy) : null,
    approvedAt: r.approvedAt,
    updatedAt: r.updatedAt,
  }));
}

export async function listCharityBeneficiaries(onlyActive = false) {
  const db = getDb();
  if (!db) return [];
  const rows = await db
    .select()
    .from(charityBeneficiaries)
    .where(onlyActive ? eq(charityBeneficiaries.isActive, true) : undefined)
    .orderBy(desc(charityBeneficiaries.isActive), desc(charityBeneficiaries.id))
    .limit(300);
  return rows.map((b) => ({
    id: Number(b.id),
    name: b.name,
    category: b.category,
    contactPhone: b.contactPhone,
    locationNote: b.locationNote,
    notes: b.notes,
    isActive: b.isActive,
    createdAt: b.createdAt,
  }));
}

export async function upsertCharityBeneficiary(
  input: {
    id?: number | null;
    name: string;
    category: CharityBeneficiaryCategory;
    contactPhone?: string | null;
    locationNote?: string | null;
    notes?: string | null;
    isActive?: boolean;
  },
  actor: Actor,
) {
  const name = input.name.trim();
  if (name.length < 2) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "اسم الجهة المستحقة قصير جداً",
        why: "يجب أن يحتوي اسم المصرف أو المستفيد على حرفين على الأقل",
        doThis: "أدخل الاسم الواضح للجهة المستحقة أو العائلة المتعففة",
      }),
    });
  }

  return withTx(async (tx) => {
    if (input.id != null) {
      await tx
        .update(charityBeneficiaries)
        .set({
          name: name.slice(0, 200),
          category: input.category,
          contactPhone: input.contactPhone?.trim()?.slice(0, 40) || null,
          locationNote: input.locationNote?.trim()?.slice(0, 255) || null,
          notes: input.notes?.trim()?.slice(0, 500) || null,
          isActive: input.isActive ?? true,
        })
        .where(eq(charityBeneficiaries.id, input.id));
      return { id: input.id };
    }
    const [res] = await tx.insert(charityBeneficiaries).values({
      name: name.slice(0, 200),
      category: input.category,
      contactPhone: input.contactPhone?.trim()?.slice(0, 40) || null,
      locationNote: input.locationNote?.trim()?.slice(0, 255) || null,
      notes: input.notes?.trim()?.slice(0, 500) || null,
      isActive: input.isActive ?? true,
      createdBy: actor.userId,
    });
    return { id: extractInsertId(res) };
  });
}

export async function listCharityDisbursements(input?: {
  kind?: "SADAQAH_RUN" | "ZAKAT_ASSESSMENT";
  branchId?: number;
  limit?: number;
}) {
  const db = getDb();
  if (!db) return [];
  const limit = Math.min(Math.max(input?.limit ?? 150, 1), 500);

  const rows = await db
    .select({
      id: charityDisbursements.id,
      kind: charityDisbursements.kind,
      sadaqahRunId: charityDisbursements.sadaqahRunId,
      zakatAssessmentId: charityDisbursements.zakatAssessmentId,
      branchId: charityDisbursements.branchId,
      branchName: branches.name,
      beneficiaryId: charityDisbursements.beneficiaryId,
      beneficiaryName: charityDisbursements.beneficiaryNameSnapshot,
      amount: charityDisbursements.amount,
      paymentMethod: charityDisbursements.paymentMethod,
      cashBucket: charityDisbursements.cashBucket,
      referenceNumber: charityDisbursements.referenceNumber,
      receiptId: charityDisbursements.receiptId,
      voucherNumber: receipts.voucherNumber,
      notes: charityDisbursements.notes,
      executedByName: users.name,
      executedAt: charityDisbursements.executedAt,
    })
    .from(charityDisbursements)
    .leftJoin(receipts, eq(receipts.id, charityDisbursements.receiptId))
    .leftJoin(branches, eq(branches.id, charityDisbursements.branchId))
    .leftJoin(users, eq(users.id, charityDisbursements.executedBy))
    .where(
      and(
        ...(input?.kind ? [eq(charityDisbursements.kind, input.kind)] : []),
        ...(input?.branchId != null
          ? [eq(charityDisbursements.branchId, input.branchId)]
          : []),
      ),
    )
    .orderBy(desc(charityDisbursements.id))
    .limit(limit);

  return rows.map((r) => ({
    ...r,
    id: Number(r.id),
    sadaqahRunId: r.sadaqahRunId != null ? Number(r.sadaqahRunId) : null,
    zakatAssessmentId:
      r.zakatAssessmentId != null ? Number(r.zakatAssessmentId) : null,
    branchId: Number(r.branchId),
    beneficiaryId: r.beneficiaryId != null ? Number(r.beneficiaryId) : null,
    receiptId: Number(r.receiptId),
    amount: String(r.amount),
  }));
}

export async function getZakatSadaqahOverview(input?: {
  month?: string;
  branchId?: number;
  includeCompanyZakat?: boolean;
}) {
  const rawMonth = assertValidMonth(input?.month ?? toDateStr().slice(0, 7));
  const month =
    rawMonth < SADAQAH_EFFECTIVE_START_MONTH
      ? SADAQAH_EFFECTIVE_START_MONTH
      : rawMonth;
  const disbursementDueDate = monthDisbursementDueDate(month);
  const yearPrefix = `${month.slice(0, 4)}-`;
  const allowCompanyZakat =
    input?.includeCompanyZakat ?? input?.branchId == null;
  const rule = await getSadaqahRule(input?.branchId ?? null);
  const db = getDb();

  if (!db) {
    return {
      month,
      effectiveStartMonth: SADAQAH_EFFECTIVE_START_MONTH,
      disbursementDueDate,
      rule,
      sadaqahKpi: {
        monthGrossAllocated: "0.00",
        openCarryover: "0.00",
        monthNetPayable: "0.00",
        totalUnpaidPoolAllMonths: "0.00",
        qualifiedInvoicesCount: 0,
        protectedInvoicesCount: 0,
        currentRunId: null as number | null,
        currentRunStatus: null as string | null,
        currentRunPaidAmount: "0.00",
      },
      zakatKpi: {
        latestAssessmentId: null as number | null,
        latestAssessmentNumber: null as string | null,
        latestStatus: null as string | null,
        zakatDueAmount: "0.00",
        remainingZakatUnpaid: "0.00",
      },
      ytdDisbursed: {
        sadaqahPaidYtd: "0.00",
        zakatPaidYtd: "0.00",
        totalCharityPaidYtd: "0.00",
      },
    };
  }

  // مزامنة تلقائية لأي فواتير تامة البيع في الشهر الفعال (بدءاً من 2026-11) لم تُقيد بعد
  if (rule.isActive && month >= SADAQAH_EFFECTIVE_START_MONTH) {
    const [y, m] = month.split("-").map(Number);
    const start = new Date(Date.UTC(y!, m! - 1, 1, 0, 0, 0));
    const endExclusive = new Date(Date.UTC(y!, m!, 1, 0, 0, 0));
    const [unsynced] = await db
      .select({ id: invoices.id })
      .from(invoices)
      .leftJoin(
        sadaqahInvoiceAllocations,
        eq(sadaqahInvoiceAllocations.invoiceId, invoices.id),
      )
      .where(
        and(
          eq(invoices.status, "PAID"),
          isNull(sadaqahInvoiceAllocations.id),
          gte(
            sql`COALESCE(${invoices.paymentDate}, ${invoices.invoiceDate})`,
            start,
          ),
          lt(
            sql`COALESCE(${invoices.paymentDate}, ${invoices.invoiceDate})`,
            endExclusive,
          ),
          ...(input?.branchId != null
            ? [eq(invoices.branchId, input.branchId)]
            : []),
        ),
      )
      .limit(1);
    if (unsynced) {
      await withTx((tx) =>
        reconcileMonthSadaqahPoolInTx(
          tx,
          month,
          null,
          input?.branchId ?? null,
        ),
      );
    }
  }

  const branchFilter =
    input?.branchId != null
      ? eq(sadaqahInvoiceAllocations.branchId, input.branchId)
      : undefined;

  const [monthStats] = await db
    .select({
      gross: sql<string>`CAST(COALESCE(SUM(CASE WHEN ${sadaqahInvoiceAllocations.status} = 'ELIGIBLE_ACCRUED' THEN ${sadaqahInvoiceAllocations.allocatedAmount} ELSE 0 END), 0) AS CHAR)`,
      qualifiedCount: sql<number>`COALESCE(SUM(CASE WHEN ${sadaqahInvoiceAllocations.status} = 'ELIGIBLE_ACCRUED' THEN 1 ELSE 0 END), 0)`,
      protectedCount: sql<number>`COALESCE(SUM(CASE WHEN ${sadaqahInvoiceAllocations.status} = 'PROTECTED_ZERO' THEN 1 ELSE 0 END), 0)`,
    })
    .from(sadaqahInvoiceAllocations)
    .where(
      and(
        eq(sadaqahInvoiceAllocations.accrualMonth, month),
        ...(branchFilter ? [branchFilter] : []),
      ),
    );

  const [carryRow] = await db
    .select({
      openCarry: sql<string>`CAST(COALESCE(SUM(${sadaqahCarryovers.deltaAmount} - ${sadaqahCarryovers.appliedAmount}), 0) AS CHAR)`,
    })
    .from(sadaqahCarryovers)
    .where(
      and(
        sql`${sadaqahCarryovers.appliedAmount} < ${sadaqahCarryovers.deltaAmount}`,
        ...(input?.branchId != null
          ? [eq(sadaqahCarryovers.branchId, input.branchId)]
          : []),
      ),
    );

  const finPos = await getFinancialPosition({
    branchId: input?.branchId,
    verify: false,
  });

  const [currentRun] = await db
    .select()
    .from(sadaqahMonthlyRuns)
    .where(
      and(
        eq(sadaqahMonthlyRuns.month, month),
        eq(
          sadaqahMonthlyRuns.scopeKey,
          input?.branchId != null ? `BRANCH:${input.branchId}` : "COMPANY",
        ),
      ),
    )
    .limit(1);

  let latestZakat: typeof zakatAssessments.$inferSelect | undefined;
  if (allowCompanyZakat) {
    [latestZakat] = await db
      .select()
      .from(zakatAssessments)
      .orderBy(desc(zakatAssessments.id))
      .limit(1);
  }

  const [ytdRow] = await db
    .select({
      sadaqahYtd: sql<string>`CAST(COALESCE(SUM(CASE WHEN ${charityDisbursements.kind} = 'SADAQAH_RUN' THEN ${charityDisbursements.amount} ELSE 0 END), 0) AS CHAR)`,
      zakatYtd: sql<string>`CAST(COALESCE(SUM(CASE WHEN ${charityDisbursements.kind} = 'ZAKAT_ASSESSMENT' THEN ${charityDisbursements.amount} ELSE 0 END), 0) AS CHAR)`,
    })
    .from(charityDisbursements)
    .where(
      and(
        gte(
          charityDisbursements.executedAt,
          new Date(`${yearPrefix}01T00:00:00Z`),
        ),
        ...(!allowCompanyZakat
          ? [eq(charityDisbursements.kind, "SADAQAH_RUN")]
          : []),
        ...(input?.branchId != null
          ? [eq(charityDisbursements.branchId, input.branchId)]
          : []),
      ),
    );

  const monthTotals = computeMonthlySadaqahRunTotals({
    grossAllocated: monthStats?.gross ?? "0.00",
    pendingCarryover: carryRow?.openCarry ?? "0.00",
  });

  const openCarryD = money(carryRow?.openCarry ?? "0.00");
  const totalUnpaidPoolD = Decimal.max(0, money(finPos.sadaqahPayable ?? "0"));

  const sadaqahYtdD = money(ytdRow?.sadaqahYtd ?? "0");
  const zakatYtdD = allowCompanyZakat
    ? money(ytdRow?.zakatYtd ?? "0")
    : money(0);

  return {
    month,
    effectiveStartMonth: SADAQAH_EFFECTIVE_START_MONTH,
    disbursementDueDate,
    rule,
    sadaqahKpi: {
      monthGrossAllocated: monthTotals.grossAllocated,
      openCarryover: toDbMoney(openCarryD),
      monthNetPayable: currentRun
        ? toDbMoney(
            Decimal.max(
              0,
              money(currentRun.netPayable).minus(money(currentRun.paidAmount)),
            ),
          )
        : monthTotals.netPayable,
      totalUnpaidPoolAllMonths: toDbMoney(round2(totalUnpaidPoolD)),
      qualifiedInvoicesCount: Number(monthStats?.qualifiedCount ?? 0),
      protectedInvoicesCount: Number(monthStats?.protectedCount ?? 0),
      currentRunId: currentRun ? Number(currentRun.id) : null,
      currentRunStatus: currentRun?.status ?? null,
      currentRunPaidAmount: currentRun ? String(currentRun.paidAmount) : "0.00",
    },
    zakatKpi: {
      latestAssessmentId: latestZakat ? Number(latestZakat.id) : null,
      latestAssessmentNumber: latestZakat?.assessmentNumber ?? null,
      latestStatus: latestZakat?.status ?? null,
      zakatDueAmount: latestZakat ? String(latestZakat.zakatDueAmount) : "0.00",
      remainingZakatUnpaid: latestZakat
        ? toDbMoney(
            Decimal.max(
              0,
              money(latestZakat.zakatDueAmount).minus(
                money(latestZakat.paidAmount),
              ),
            ),
          )
        : "0.00",
    },
    ytdDisbursed: {
      sadaqahPaidYtd: toDbMoney(sadaqahYtdD),
      zakatPaidYtd: toDbMoney(zakatYtdD),
      totalCharityPaidYtd: toDbMoney(round2(sadaqahYtdD.plus(zakatYtdD))),
    },
  };
}
