import { createHash } from "node:crypto";
import { TRPCError } from "@trpc/server";
import Decimal from "decimal.js";
import { and, desc, eq, gte, isNull, lt, sql } from "drizzle-orm";
import {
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

export async function getSadaqahRule() {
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
      branchScopeId: null as number | null,
      version: 0,
      updatedAt: null as Date | null,
    };
  }
  const [row] = await db
    .select()
    .from(sadaqahRules)
    .orderBy(desc(sadaqahRules.id))
    .limit(1);
  if (!row) {
    return {
      id: null as number | null,
      name: "قاعدة الصدقة الجارية على المبيعات",
      isActive: false,
      mode: "PROFIT_PERCENTAGE" as SadaqahDeductionMode,
      minInvoiceAmount: "50000.00",
      ratePercent: "5.00",
      fixedAmount: "0.00",
      branchScopeId: null as number | null,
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

  return withTx(async (tx) => {
    const [existing] = await tx
      .select()
      .from(sadaqahRules)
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
        branchScopeId: input.branchScopeId ?? null,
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
          branchScopeId: input.branchScopeId ?? null,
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

  const carryRows = await tx
    .select({
      id: sadaqahCarryovers.id,
      deltaAmount: sadaqahCarryovers.deltaAmount,
      appliedAmount: sadaqahCarryovers.appliedAmount,
      appliedInRunId: sadaqahCarryovers.appliedInRunId,
    })
    .from(sadaqahCarryovers)
    .where(
      and(
        ...(branchId != null
          ? [eq(sadaqahCarryovers.branchId, branchId)]
          : []),
        existingRun
          ? sql`(${sadaqahCarryovers.appliedInRunId} IS NULL OR ${sadaqahCarryovers.appliedInRunId} = ${existingRun.id} OR ${sadaqahCarryovers.appliedAmount} < ${sadaqahCarryovers.deltaAmount})`
          : sql`${sadaqahCarryovers.appliedAmount} < ${sadaqahCarryovers.deltaAmount}`,
      ),
    )
    .orderBy(sadaqahCarryovers.id);

  const grossD = allocRows.reduce(
    (sum, r) => sum.plus(money(r.allocatedAmount)),
    money(0),
  );
  const pendingCarryD = carryRows.reduce((sum, c) => {
    const rem =
      existingRun && Number(c.appliedInRunId) === Number(existingRun.id)
        ? money(c.deltaAmount)
        : Decimal.max(0, money(c.deltaAmount).minus(money(c.appliedAmount)));
    return sum.plus(rem);
  }, money(0));

  const totals = computeMonthlySadaqahRunTotals({
    grossAllocated: toDbMoney(grossD),
    pendingCarryover: toDbMoney(pendingCarryD),
  });

  const canonical = JSON.stringify({
    month,
    scopeKey,
    totals,
    allocs: allocRows.map((a) => `${a.id}:${a.allocatedAmount}:r${a.revision}`),
    carries: carryRows.map((c) => `${c.id}:${c.deltaAmount}:${c.appliedAmount}`),
  });
  const snapshotHash = createHash("sha256").update(canonical).digest("hex");

  return {
    scopeKey,
    existingRun,
    allocRows,
    carryRows,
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

  if (run.status === "APPROVED" || run.status === "DISBURSED") {
    return run;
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

  // ربط التخصيصات المؤهلة بهذا المسيّر وتطبيق مقاصة الـ Carryovers بترتيب الأقدم
  for (const alloc of snap.allocRows) {
    await tx
      .update(sadaqahInvoiceAllocations)
      .set({ settledInRunId: runId })
      .where(eq(sadaqahInvoiceAllocations.id, Number(alloc.id)));
  }

  let carryRemainingToApply = money(snap.totals.carryoverDeducted);
  for (const carry of snap.carryRows) {
    if (carryRemainingToApply.lte(0)) break;
    const alreadyApplied =
      Number(carry.appliedInRunId) === runId
        ? money(0)
        : money(carry.appliedAmount);
    const available = Decimal.max(
      0,
      money(carry.deltaAmount).minus(alreadyApplied),
    );
    if (available.lte(0)) continue;
    const consume = Decimal.min(available, carryRemainingToApply);
    carryRemainingToApply = round2(carryRemainingToApply.minus(consume));
    await tx
      .update(sadaqahCarryovers)
      .set({
        appliedAmount: toDbMoney(alreadyApplied.plus(consume)),
        appliedInRunId: runId,
      })
      .where(eq(sadaqahCarryovers.id, Number(carry.id)));
  }

  const nextStatus =
    money(snap.totals.netPayable).lte(0) ? "DISBURSED" : "APPROVED";

  await tx
    .update(sadaqahMonthlyRuns)
    .set({
      status: nextStatus,
      approvedBy: actor.userId,
      approvedAt: new Date(),
    })
    .where(eq(sadaqahMonthlyRuns.id, runId));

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

    if (run.status === "DRAFT" || run.status === "PENDING_APPROVAL") {
      run = await approveMonthlySadaqahRunTx(tx, Number(run.id), actor);
    }

    // فحص تكرار طلب الصرف أولاً قبل رفض حالة DISBURSED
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
}) {
  const rawMonth = assertValidMonth(input?.month ?? toDateStr().slice(0, 7));
  const month =
    rawMonth < SADAQAH_EFFECTIVE_START_MONTH
      ? SADAQAH_EFFECTIVE_START_MONTH
      : rawMonth;
  const disbursementDueDate = monthDisbursementDueDate(month);
  const yearPrefix = `${month.slice(0, 4)}-`;
  const rule = await getSadaqahRule();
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

  const [allAccruedRow] = await db
    .select({
      totalAccrued: sql<string>`CAST(COALESCE(SUM(${sadaqahInvoiceAllocations.allocatedAmount}), 0) AS CHAR)`,
    })
    .from(sadaqahInvoiceAllocations)
    .where(
      and(
        eq(sadaqahInvoiceAllocations.status, "ELIGIBLE_ACCRUED"),
        ...(branchFilter ? [branchFilter] : []),
      ),
    );

  const [allPaidSadaqahRow] = await db
    .select({
      totalPaid: sql<string>`CAST(COALESCE(SUM(${charityDisbursements.amount}), 0) AS CHAR)`,
    })
    .from(charityDisbursements)
    .where(
      and(
        eq(charityDisbursements.kind, "SADAQAH_RUN"),
        ...(input?.branchId != null
          ? [eq(charityDisbursements.branchId, input.branchId)]
          : []),
      ),
    );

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

  const [latestZakat] = await db
    .select()
    .from(zakatAssessments)
    .orderBy(desc(zakatAssessments.id))
    .limit(1);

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
  const totalUnpaidPoolD = Decimal.max(
    0,
    money(allAccruedRow?.totalAccrued ?? "0")
      .minus(money(allPaidSadaqahRow?.totalPaid ?? "0"))
      .minus(openCarryD),
  );

  const sadaqahYtdD = money(ytdRow?.sadaqahYtd ?? "0");
  const zakatYtdD = money(ytdRow?.zakatYtd ?? "0");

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
