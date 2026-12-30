import { createHash } from "node:crypto";
import { TRPCError } from "@trpc/server";
import Decimal from "decimal.js";
import {
  and,
  desc,
  eq,
  gte,
  inArray,
  isNotNull,
  isNull,
  lt,
  ne,
  notInArray,
  or,
  sql,
} from "drizzle-orm";
import {
  accountingEntries,
  branches,
  charityBeneficiaries,
  charityDisbursements,
  deliveryConsignments,
  invoiceItems,
  invoices,
  productVariants,
  products,
  receipts,
  sadaqahCarryovers,
  sadaqahInvoiceAllocations,
  sadaqahMonthlyRuns,
  sadaqahRules,
  users,
  workOrderMaterials,
  workOrders,
  zakatAssessments,
} from "../../../drizzle/schema";
import { appErrorMessage } from "@shared/errors";
import {
  deriveWorkOrderHistoricalCostStatus,
  type HistoricalWorkOrderCostStatus,
} from "@shared/workOrderInvoiceContract";
import {
  computeMonthlySadaqahRunTotals,
  evaluateInvoiceSadaqah,
  type SadaqahRuleConfig,
} from "../../../shared/sadaqahRuleEngine";
import {
  SADAQAH_EFFECTIVE_START_DATE,
  SADAQAH_EFFECTIVE_START_MONTH,
  computeAnnualZakatCycleStatus,
  monthDisbursementDueDate,
  type AnnualZakatCycleStatus,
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
import { assertPeriodOpen } from "../periodLockService";
import { withTx, type Actor } from "../tx";
import {
  executeCharityDisbursementInTx,
  type CharityPaymentMethod,
} from "./disbursementHelper";
import {
  buildInvoiceSadaqahFactsBatchTx,
  collectMonthCandidateInvoiceIdsTx,
  reconcileMonthSadaqahPoolInTx,
  syncInvoiceSadaqahInTx,
} from "./invoiceHook";
import {
  assertRolesPostingReadinessTx,
  readCharityLiabilityBalances,
  reconcileCompanyRunInterbranchLedgerTx,
} from "./posting";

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
    retroactiveMonth?: string;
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

    const [maxInvBeforeRow] = await tx
      .select({ maxId: sql<number>`COALESCE(MAX(${invoices.id}), 0)` })
      .from(invoices);
    const maxInvoiceIdBeforeChange = Number(maxInvBeforeRow?.maxId ?? 0);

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
      const targetMonth = assertValidMonth(
        input.retroactiveMonth ?? toDateStr().slice(0, 7),
      );
      if (targetMonth < SADAQAH_EFFECTIVE_START_MONTH) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: appErrorMessage({
            what: "لا يمكن تطبيق القاعدة بأثر رجعي على شهر يسبق بدء المنظومة",
            why: `الشهر المحدد (${targetMonth}) أقدم من تاريخ بدء المنظومة الرسمي (${SADAQAH_EFFECTIVE_START_MONTH})`,
            doThis: `اختر شهر (${SADAQAH_EFFECTIVE_START_MONTH}) أو ما بعده`,
          }),
        });
      }

      const monthRuns = await tx
        .select()
        .from(sadaqahMonthlyRuns)
        .where(
          and(
            eq(sadaqahMonthlyRuns.month, targetMonth),
            ...(targetBranchScope != null
              ? [
                  sql`(${sadaqahMonthlyRuns.branchId} IS NULL OR ${sadaqahMonthlyRuns.branchId} = ${targetBranchScope})`,
                ]
              : []),
          ),
        )
        .for("update");

      const lockedRun = monthRuns.find(
        (r) => r.status === "DISBURSED" || money(r.paidAmount).gt(0),
      );
      if (lockedRun) {
        throw new TRPCError({
          code: "CONFLICT",
          message: appErrorMessage({
            what: "لا يمكن إعادة احتساب فواتير شهر صُرف مسيّره فعلياً",
            why: `مسيّر شهر (${targetMonth}) في حالة (${lockedRun.status}) وتم صرف مبالغ منه، لذا لا تُعدل تخصيصاته بأثر رجعي`,
            doThis:
              "أوقف خيار التحديث الرجعي لحفظ القاعدة على الفواتير الجديدة فقط، أو اختر شهراً مفتوحاً غير مصروف",
          }),
        });
      }

      await reconcileMonthSadaqahPoolInTx(
        tx,
        targetMonth,
        actor.userId,
        targetBranchScope,
        { forceCurrentRule: true },
      );

      for (const openRun of monthRuns) {
        if (openRun.status === "APPROVED" && money(openRun.paidAmount).isZero()) {
          await revalidateApprovedSadaqahRunTx(
            tx,
            Number(openRun.id),
            actor.userId,
          );
        }
      }
    } else if (input.isActive && (!existing || !existing.isActive)) {
      // التفعيل الأول للقاعدة أو تفعيل قاعدة كانت محفوظة غير مفعّلة:
      // نزامن الفواتير التامة الصادرة من 2026-11-01 فصاعداً (شاملةً أشهر توريد التوصيل وتسليم أوامر الشغل)
      // مع احترام خيار الإيقاف الصريح للتحديث الرجعي فقط إذا سبق للقاعدة أن أنتجت تخصيصات قبل إيقافها المؤقت.
      let shouldBackfillActivation = !existing;
      if (existing && !existing.isActive) {
        if (input.retroactiveCurrentMonth !== false) {
          shouldBackfillActivation = true;
        } else {
          const [priorRuleAlloc] = await tx
            .select({ id: sadaqahInvoiceAllocations.id })
            .from(sadaqahInvoiceAllocations)
            .where(eq(sadaqahInvoiceAllocations.ruleId, Number(existing.id)))
            .limit(1);
          shouldBackfillActivation = !priorRuleAlloc;
        }
      }

      if (shouldBackfillActivation) {
        const systemStartUtc = new Date(
          `${SADAQAH_EFFECTIVE_START_DATE}T00:00:00Z`,
        );
        const baseBackfillFilters = [
          eq(invoices.status, "PAID"),
          gte(invoices.invoiceDate, systemStartUtc),
          sql`(${invoices.total} - COALESCE(${invoices.returnedTotal}, 0) - COALESCE(${invoices.deliveryFee}, 0)) > ${toDbMoney(minD)}`,
          ...(targetBranchScope != null
            ? [eq(invoices.branchId, targetBranchScope)]
            : []),
        ];

        const monthRows = await tx
          .select({
            invYm: sql<string>`DATE_FORMAT(${invoices.invoiceDate}, '%Y-%m')`,
            payYm: sql<string | null>`DATE_FORMAT(${invoices.paymentDate}, '%Y-%m')`,
          })
          .from(invoices)
          .where(and(...baseBackfillFilters))
          .groupBy(
            sql`DATE_FORMAT(${invoices.invoiceDate}, '%Y-%m')`,
            sql`DATE_FORMAT(${invoices.paymentDate}, '%Y-%m')`,
          );

        const deliveryMonthRows = await tx
          .select({
            settledYm: sql<string | null>`DATE_FORMAT(${deliveryConsignments.settledAt}, '%Y-%m')`,
            deliveredYm: sql<string | null>`DATE_FORMAT(${deliveryConsignments.courierDeliveredAt}, '%Y-%m')`,
          })
          .from(deliveryConsignments)
          .innerJoin(invoices, eq(invoices.id, deliveryConsignments.invoiceId))
          .where(
            and(
              ne(deliveryConsignments.parcelStatus, "CANCELLED"),
              ...baseBackfillFilters,
            ),
          )
          .groupBy(
            sql`DATE_FORMAT(${deliveryConsignments.settledAt}, '%Y-%m')`,
            sql`DATE_FORMAT(${deliveryConsignments.courierDeliveredAt}, '%Y-%m')`,
          );

        const woMonthRows = await tx
          .select({
            woYm: sql<string | null>`DATE_FORMAT(${workOrders.deliveredAt}, '%Y-%m')`,
          })
          .from(workOrders)
          .innerJoin(invoices, eq(invoices.id, workOrders.invoiceId))
          .where(and(...baseBackfillFilters))
          .groupBy(sql`DATE_FORMAT(${workOrders.deliveredAt}, '%Y-%m')`);

        const candidateMonths = new Set<string>();
        const addYm = (ym: string | null | undefined) => {
          if (ym && ym >= SADAQAH_EFFECTIVE_START_MONTH) {
            candidateMonths.add(ym);
          }
        };
        for (const r of monthRows) {
          addYm(r.invYm);
          addYm(r.payYm);
        }
        for (const r of deliveryMonthRows) {
          addYm(r.settledYm);
          addYm(r.deliveredYm);
        }
        for (const r of woMonthRows) {
          addYm(r.woYm);
        }

        for (const ym of Array.from(candidateMonths).sort()) {
          const ymRuns = await tx
            .select({
              branchId: sadaqahMonthlyRuns.branchId,
              status: sadaqahMonthlyRuns.status,
              paidAmount: sadaqahMonthlyRuns.paidAmount,
            })
            .from(sadaqahMonthlyRuns)
            .where(
              and(
                eq(sadaqahMonthlyRuns.month, ym),
                ...(targetBranchScope != null
                  ? [
                      sql`(${sadaqahMonthlyRuns.branchId} IS NULL OR ${sadaqahMonthlyRuns.branchId} = ${targetBranchScope})`,
                    ]
                  : []),
              ),
            );
          const lockedRuns = ymRuns.filter(
            (r) => r.status === "DISBURSED" || money(r.paidAmount).gt(0),
          );
          if (targetBranchScope != null) {
            if (lockedRuns.length === 0) {
              await reconcileMonthSadaqahPoolInTx(
                tx,
                ym,
                actor.userId,
                targetBranchScope,
                { forceCurrentRule: false, initialActivationBackfill: true },
              );
            }
          } else {
            const companyLocked = lockedRuns.some((r) => r.branchId == null);
            if (!companyLocked) {
              const lockedBranchIds = new Set(
                lockedRuns
                  .filter((r) => r.branchId != null)
                  .map((r) => Number(r.branchId)),
              );
              if (lockedBranchIds.size === 0) {
                await reconcileMonthSadaqahPoolInTx(
                  tx,
                  ym,
                  actor.userId,
                  null,
                  { forceCurrentRule: false, initialActivationBackfill: true },
                );
              } else {
                const allBranchRows = await tx
                  .select({ id: branches.id })
                  .from(branches);
                for (const b of allBranchRows) {
                  const bId = Number(b.id);
                  if (!lockedBranchIds.has(bId)) {
                    await reconcileMonthSadaqahPoolInTx(
                      tx,
                      ym,
                      actor.userId,
                      bId,
                      {
                        forceCurrentRule: false,
                        initialActivationBackfill: true,
                      },
                    );
                  }
                }
              }
            }
          }
        }
      }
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
        maxInvoiceIdBeforeChange,
        retroactiveCurrentMonth: Boolean(
          input.retroactiveCurrentMonth && input.isActive,
        ),
        retroactiveMonth:
          input.retroactiveCurrentMonth && input.isActive
            ? assertValidMonth(input.retroactiveMonth ?? toDateStr().slice(0, 7))
            : null,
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
  if (!db || month < SADAQAH_EFFECTIVE_START_MONTH) {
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

  // قراءة مجمعة خفيفة ومفهرسة (بلا معاملة ولا أقفال ولا حلقات N+1) للفواتير التامة الصادرة من 2026-11-01 فصاعداً
  const candidateIds = await collectMonthCandidateInvoiceIdsTx(db, {
    month,
    branchId: input.branchScopeId ?? null,
    paidOnly: true,
  });

  let scannedCompletedInvoices = 0;
  let qualifyingInvoices = 0;
  let protectedZeroInvoices = 0;
  let belowThresholdInvoices = 0;
  let estimatedD = money(0);
  const CHUNK_SIZE = 500;

  for (let offset = 0; offset < candidateIds.length; offset += CHUNK_SIZE) {
    const chunk = candidateIds.slice(offset, offset + CHUNK_SIZE);
    const factsMap = await buildInvoiceSadaqahFactsBatchTx(db, chunk);
    for (const invId of chunk) {
      const built = factsMap.get(invId);
      if (
        !built ||
        built.invoiceDateStr < SADAQAH_EFFECTIVE_START_DATE ||
        built.completionMonth !== month
      ) {
        continue;
      }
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
  }

  return {
    month,
    sampleEvaluation,
    monthSimulation: {
      scannedCompletedInvoices,
      qualifyingInvoices,
      protectedZeroInvoices,
      belowThresholdInvoices,
      estimatedMonthlySadaqah: toDbMoney(round2(estimatedD)),
    },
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
        carryoverAllocationsJson: snap.plannedCarrySlices,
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

    // تحرير ارتباطات التخصيصات وأرصدة المقاصة المرحّلة وعكس أي قيود تسوية عابرة للفروع عند إعادة مسيّر معتمد غير مدفوع إلى بانتظار الاعتماد
    await tx
      .update(sadaqahInvoiceAllocations)
      .set({ settledInRunId: null })
      .where(eq(sadaqahInvoiceAllocations.settledInRunId, runId));
    await syncCarryoversLedgerTx(tx);
    if (branchId == null) {
      await reconcileCompanyRunInterbranchLedgerTx(tx, runId, actor.userId);
    }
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
    await reconcileCompanyRunInterbranchLedgerTx(tx, runId, actor.userId);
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
    await reconcileCompanyRunInterbranchLedgerTx(
      tx,
      runId,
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

    const [existingDisb] = await tx
      .select()
      .from(charityDisbursements)
      .where(eq(charityDisbursements.clientRequestId, input.clientRequestId.trim()))
      .limit(1);

    let targetRunId = input.runId ?? null;
    if (targetRunId == null && existingDisb) {
      const scopeKey =
        scope.branchId != null ? `BRANCH:${scope.branchId}` : "COMPANY";
      const [existingScopeRun] = await tx
        .select({ id: sadaqahMonthlyRuns.id })
        .from(sadaqahMonthlyRuns)
        .where(
          and(
            eq(sadaqahMonthlyRuns.month, month),
            eq(sadaqahMonthlyRuns.scopeKey, scopeKey),
          ),
        )
        .limit(1);
      if (existingScopeRun) {
        targetRunId = Number(existingScopeRun.id);
      }
    }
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

    // فحص تكرار طلب الصرف أولاً مع التحقق الصارم من تطابق نوع ومصدر وفرع ومبلغ السند قبل إعادة التشغيل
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

    if (run.branchId == null) {
      await reconcileCompanyRunInterbranchLedgerTx(
        tx,
        Number(run.id),
        actor.userId,
      );
    }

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
      invoiceCostTotal: invoices.costTotal,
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
      workOrderId: workOrders.id,
      workOrderNumber: workOrders.orderNumber,
      workOrderStatus: workOrders.status,
      materialsCost: workOrders.materialsCost,
      baseVariantId: workOrders.baseVariantId,
    })
    .from(sadaqahInvoiceAllocations)
    .innerJoin(invoices, eq(invoices.id, sadaqahInvoiceAllocations.invoiceId))
    .leftJoin(branches, eq(branches.id, sadaqahInvoiceAllocations.branchId))
    .leftJoin(workOrders, eq(workOrders.invoiceId, invoices.id))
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

  const woInvoiceIds = Array.from(
    new Set(
      rows
        .filter((r) => r.sourceType === "WORKORDER" || r.workOrderId != null)
        .map((r) => Number(r.invoiceId)),
    ),
  );
  const woIds = Array.from(
    new Set(
      rows
        .filter((r) => r.workOrderId != null)
        .map((r) => Number(r.workOrderId)),
    ),
  );
  const baseVariantIds = Array.from(
    new Set(
      rows
        .filter((r) => r.baseVariantId != null)
        .map((r) => Number(r.baseVariantId)),
    ),
  );

  const itemSummaryByInvId = new Map<
    number,
    {
      lineCost: Decimal;
      serviceMaterialsSnapshotted: boolean;
      allowZeroMaterials: boolean;
      zeroMaterialsConfirmed: boolean;
    }
  >();
  const materialsCountByWoId = new Map<number, number>();
  const allowZeroByVariantId = new Map<number, boolean>();

  if (woInvoiceIds.length > 0) {
    const itemRows = await db
      .select({
        invoiceId: invoiceItems.invoiceId,
        lineCost: invoiceItems.lineCost,
        serviceMaterialsSnapshotted: invoiceItems.serviceMaterialsSnapshotted,
        specSnapshotJson: invoiceItems.specSnapshotJson,
      })
      .from(invoiceItems)
      .where(inArray(invoiceItems.invoiceId, woInvoiceIds));
    for (const it of itemRows) {
      const invId = Number(it.invoiceId);
      const cur = itemSummaryByInvId.get(invId) ?? {
        lineCost: money(0),
        serviceMaterialsSnapshotted: false,
        allowZeroMaterials: false,
        zeroMaterialsConfirmed: false,
      };
      cur.lineCost = cur.lineCost.plus(money(it.lineCost ?? 0));
      if (it.serviceMaterialsSnapshotted) cur.serviceMaterialsSnapshotted = true;
      if (it.specSnapshotJson?.allowZeroMaterials) cur.allowZeroMaterials = true;
      if (it.specSnapshotJson?.zeroMaterialsConfirmed)
        cur.zeroMaterialsConfirmed = true;
      itemSummaryByInvId.set(invId, cur);
    }
  }

  if (woIds.length > 0) {
    const matCountRows = await db
      .select({
        workOrderId: workOrderMaterials.workOrderId,
        cnt: sql<number>`COUNT(*)`,
      })
      .from(workOrderMaterials)
      .where(inArray(workOrderMaterials.workOrderId, woIds))
      .groupBy(workOrderMaterials.workOrderId);
    for (const mr of matCountRows) {
      materialsCountByWoId.set(Number(mr.workOrderId), Number(mr.cnt ?? 0));
    }
  }

  if (baseVariantIds.length > 0) {
    const varRows = await db
      .select({
        variantId: productVariants.id,
        allowZero: products.allowZeroMaterialsWorkOrder,
      })
      .from(productVariants)
      .innerJoin(products, eq(products.id, productVariants.productId))
      .where(inArray(productVariants.id, baseVariantIds));
    for (const vr of varRows) {
      allowZeroByVariantId.set(Number(vr.variantId), Boolean(vr.allowZero));
    }
  }

  return rows.map((r) => {
    const invId = Number(r.invoiceId);
    const woId = r.workOrderId != null ? Number(r.workOrderId) : null;
    const itemSummary = itemSummaryByInvId.get(invId);
    const allowZeroFromProduct =
      r.baseVariantId != null
        ? (allowZeroByVariantId.get(Number(r.baseVariantId)) ?? false)
        : false;
    const historicalCostStatus: HistoricalWorkOrderCostStatus =
      deriveWorkOrderHistoricalCostStatus({
        sourceType: r.sourceType,
        invoiceStatus: r.invoiceStatus,
        workOrderId: woId,
        workOrderStatus: r.workOrderStatus ?? null,
        materialsCost: r.materialsCost ?? null,
        lineCost: itemSummary ? toDbMoney(itemSummary.lineCost) : null,
        costTotal: r.invoiceCostTotal,
        materialsCount: woId != null ? (materialsCountByWoId.get(woId) ?? 0) : null,
        serviceMaterialsSnapshotted:
          itemSummary?.serviceMaterialsSnapshotted ?? null,
        allowZeroMaterials:
          allowZeroFromProduct || (itemSummary?.allowZeroMaterials ?? false),
        zeroMaterialsConfirmed: itemSummary?.zeroMaterialsConfirmed ?? false,
      });

    return {
      id: Number(r.id),
      invoiceId: invId,
      invoiceNumber: r.invoiceNumber,
      sourceType: r.sourceType,
      invoiceStatus: r.invoiceStatus,
      invoiceTotal: String(r.invoiceTotal),
      invoiceCostTotal: String(r.invoiceCostTotal),
      materialsCost: r.materialsCost != null ? String(r.materialsCost) : null,
      workOrderId: woId,
      workOrderNumber: r.workOrderNumber ?? null,
      historicalCostStatus,
      branchId: Number(r.branchId),
      branchName: r.branchName,
      accrualMonth: r.accrualMonth,
      netSaleAmount: String(r.netSaleAmount),
      realizedProfit: String(r.realizedProfit),
      allocatedAmount: String(r.allocatedAmount),
      status: r.status,
      settledInRunId: r.settledInRunId != null ? Number(r.settledInRunId) : null,
      reasonSnapshot: r.reasonSnapshot,
      updatedAt: r.updatedAt,
    };
  });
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

/**
 * إبطال/حذف مسيّر صدقة شهري لم يُصرف منه أي مبلغ (DRAFT أو APPROVED بـ paidAmount = 0):
 * يفك ارتباط التخصيصات (`settledInRunId = NULL`)، يعيد توازن المرحّل (`syncCarryoversLedgerTx`)،
 * ويحذف سجل المسيّر العالق حتى يُتاح إعادة توليد الشهر بصورة نظيفة (مثل مسيّر 2027-01 العالق).
 */
export async function voidSadaqahRun(
  input: { runId: number; reason: string },
  actor: Actor,
) {
  const reason = input.reason.trim();
  if (reason.length < 5) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "سبب إبطال مسيّر الصدقة قصير جداً",
        why: "يجب إدخال سبب واضح لا يقل عن 5 أحرف لتوثيق الإبطال في سجل التدقيق",
        doThis: "أدخل سبب إبطال المسيّر ثم أعد المحاولة",
      }),
    });
  }
  return withTx(async (tx) => {
    const [run] = await tx
      .select()
      .from(sadaqahMonthlyRuns)
      .where(eq(sadaqahMonthlyRuns.id, input.runId))
      .for("update")
      .limit(1);
    if (!run) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "مسيّر الصدقة غير موجود",
          why: `لم يُعثر على مسيّر صدقة بالمعرّف #${input.runId}`,
          doThis: "حدّث قائمة مسيّرات الصدقة",
        }),
      });
    }
    const scope = companyBranchScope(actor);
    if (!isBranchInScope(scope, run.branchId)) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: appErrorMessage({
          what: "لا يجوز إبطال مسيّر صدقة خارج نطاق فرعك",
          why: "المسيّر المطلوب يخص الشركة كاملة أو فرعاً آخر",
          doThis: "اطلب من المالك أو الإدارة العامة إبطال المسيّر",
        }),
      });
    }
    await assertPeriodOpen(tx, new Date(`${run.month}-01T00:00:00Z`));
    if (money(run.paidAmount).gt(0)) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "تعذّر إبطال مسيّر صدقة صُرف منه مبلغ فعلي",
          why: `المصروف الفعلي على المسيّر يساوي ${money(run.paidAmount).toFixed(2)} د.ع`,
          doThis: "لا يمكن حذف مسيّر عليه صرفيات؛ عالج الصرفيات من مسار العكس المحاسبي المعتمد",
        }),
      });
    }
    const [anyDisb] = await tx
      .select({ id: charityDisbursements.id })
      .from(charityDisbursements)
      .where(eq(charityDisbursements.sadaqahRunId, Number(run.id)))
      .limit(1);
    if (anyDisb) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "لا يمكن حذف مسيّر صدقة ارتبط بسجلات صرف تاريخية",
          why: `دفعة الصرف #${anyDisb.id} مسجّلة وموثّقة تاريخياً على هذا المسيّر`,
          doThis: "اترك سجل المسيّر محفوظاً لأغراض التدقيق المحاسبي ولا تحذفه",
        }),
      });
    }
    const [appliedOrigCarry] = await tx
      .select({ id: sadaqahCarryovers.id })
      .from(sadaqahCarryovers)
      .where(
        and(
          eq(sadaqahCarryovers.originRunId, Number(run.id)),
          isNotNull(sadaqahCarryovers.appliedInRunId),
        ),
      )
      .limit(1);
    if (appliedOrigCarry) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "تعذّر إبطال مسيّر الصدقة لارتباط مرحّله بمسيّر لاحق",
          why: `يوجد مرحّل (#${appliedOrigCarry.id}) ناتج عن هذا المسيّر ومُطبّق بالفعل في شهر لاحق`,
          doThis: "أبطل المسيّر اللاحق الذي طبّق المرحّل أولاً ثم أعد المحاولة",
        }),
      });
    }

    if (run.status === "APPROVED" && run.branchId == null) {
      await tx
        .update(sadaqahMonthlyRuns)
        .set({ status: "DRAFT" })
        .where(eq(sadaqahMonthlyRuns.id, Number(run.id)));
      await reconcileCompanyRunInterbranchLedgerTx(tx, Number(run.id), actor.userId);
    }

    await tx
      .update(sadaqahCarryovers)
      .set({ appliedInRunId: null })
      .where(eq(sadaqahCarryovers.appliedInRunId, Number(run.id)));

    await tx
      .delete(sadaqahCarryovers)
      .where(eq(sadaqahCarryovers.originRunId, Number(run.id)));

    await tx
      .update(sadaqahInvoiceAllocations)
      .set({ settledInRunId: null })
      .where(eq(sadaqahInvoiceAllocations.settledInRunId, Number(run.id)));

    await tx
      .update(sadaqahMonthlyRuns)
      .set({ carryoverAllocationsJson: [] })
      .where(eq(sadaqahMonthlyRuns.id, Number(run.id)));

    await tx
      .delete(sadaqahMonthlyRuns)
      .where(eq(sadaqahMonthlyRuns.id, Number(run.id)));

    await syncCarryoversLedgerTx(tx);

    const auditBranchId =
      run.branchId != null
        ? Number(run.branchId)
        : Number(actor.branchId ?? 0) > 0
          ? Number(actor.branchId)
          : null;
    await logAuditTx(
      tx,
      { userId: actor.userId, branchId: auditBranchId },
      {
        action: "zakatSadaqah.voidRun",
        entityType: "sadaqahMonthlyRun",
        entityId: Number(run.id),
        branchId: auditBranchId,
        oldValue: { month: run.month, status: run.status, netPayable: run.netPayable },
        newValue: { voided: true, reason },
      },
    );

    return {
      runId: Number(run.id),
      month: run.month,
      voided: true as const,
    };
  });
}

export async function listSadaqahMonthlyRuns(
  branchId?: number,
  opts?: { limit?: number; offset?: number },
) {
  const db = getDb();
  if (!db) return [];
  const limit = Math.min(Math.max(opts?.limit ?? 100, 1), 500);
  const offset = Math.max(opts?.offset ?? 0, 0);
  const rows = await db
    .select()
    .from(sadaqahMonthlyRuns)
    .where(branchId != null ? eq(sadaqahMonthlyRuns.branchId, branchId) : undefined)
    .orderBy(desc(sadaqahMonthlyRuns.month), desc(sadaqahMonthlyRuns.id))
    .limit(limit)
    .offset(offset);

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
      receiptStatus: receipts.status,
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
      effectiveStartDate: SADAQAH_EFFECTIVE_START_DATE,
      disbursementDueDate,
      rule,
      sadaqahKpi: {
        monthGrossAllocated: "0.00",
        openCarryover: "0.00",
        monthNetPayable: "0.00",
        totalUnpaidPoolAllMonths: "0.00",
        qualifiedInvoicesCount: 0,
        protectedInvoicesCount: 0,
        inFlightDeliveriesCount: 0,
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
        annualSchedule: allowCompanyZakat
          ? computeAnnualZakatCycleStatus({
              todayDateStr: toDateStr(),
              assessments: [],
            })
          : (null as AnnualZakatCycleStatus | null),
      },
      ytdDisbursed: {
        sadaqahPaidYtd: "0.00",
        zakatPaidYtd: "0.00",
        totalCharityPaidYtd: "0.00",
      },
    };
  }

  const systemStartUtc = new Date(`${SADAQAH_EFFECTIVE_START_DATE}T00:00:00Z`);

  // معالجة ذاتية لمرة واحدة فقط إن وُجد أي تخصيص سابق غير مصروف لفاتورة صادرة قبل 2026-11-01،
  // وبعد تنظيفه يعود هذا الفحص المفهرس الصغير فارغاً دائماً فلا تُفتح أي معاملة في استعلامات العرض.
  const legacyPreCutoffRows = await db
    .select({
      invoiceId: sadaqahInvoiceAllocations.invoiceId,
      settledInRunId: sadaqahInvoiceAllocations.settledInRunId,
    })
    .from(sadaqahInvoiceAllocations)
    .innerJoin(invoices, eq(invoices.id, sadaqahInvoiceAllocations.invoiceId))
    .leftJoin(
      sadaqahMonthlyRuns,
      eq(sadaqahMonthlyRuns.id, sadaqahInvoiceAllocations.settledInRunId),
    )
    .where(
      and(
        inArray(sadaqahInvoiceAllocations.status, [
          "ELIGIBLE_ACCRUED",
          "PROTECTED_ZERO",
        ]),
        lt(invoices.invoiceDate, systemStartUtc),
        or(
          isNull(sadaqahInvoiceAllocations.settledInRunId),
          and(
            ne(sadaqahMonthlyRuns.status, "DISBURSED"),
            sql`${sadaqahMonthlyRuns.paidAmount} = 0`,
          ),
        ),
        ...(input?.branchId != null
          ? [eq(sadaqahInvoiceAllocations.branchId, input.branchId)]
          : []),
      ),
    )
    .limit(200);

  if (legacyPreCutoffRows.length > 0) {
    await withTx(async (tx) => {
      const affectedRunIds = new Set<number>();
      for (const row of legacyPreCutoffRows) {
        if (row.settledInRunId != null) {
          affectedRunIds.add(Number(row.settledInRunId));
        }
        await syncInvoiceSadaqahInTx(tx, Number(row.invoiceId), null);
      }
      for (const runId of Array.from(affectedRunIds)) {
        const [r] = await tx
          .select()
          .from(sadaqahMonthlyRuns)
          .where(eq(sadaqahMonthlyRuns.id, runId))
          .for("update")
          .limit(1);
        if (!r || r.status === "DISBURSED" || money(r.paidAmount).gt(0)) {
          continue;
        }
        if (r.status === "APPROVED") {
          await revalidateApprovedSadaqahRunTx(tx, runId, null);
        } else {
          const [agg] = await tx
            .select({
              gross: sql<string>`CAST(COALESCE(SUM(CASE WHEN ${sadaqahInvoiceAllocations.status} = 'ELIGIBLE_ACCRUED' THEN ${sadaqahInvoiceAllocations.allocatedAmount} ELSE 0 END), 0) AS CHAR)`,
              cnt: sql<number>`COALESCE(SUM(CASE WHEN ${sadaqahInvoiceAllocations.status} = 'ELIGIBLE_ACCRUED' THEN 1 ELSE 0 END), 0)`,
            })
            .from(sadaqahInvoiceAllocations)
            .where(eq(sadaqahInvoiceAllocations.settledInRunId, runId));
          const grossD = round2(money(agg?.gross ?? "0"));
          const carryD = Decimal.min(grossD, round2(money(r.carryoverDeducted)));
          const netD = Decimal.max(0, round2(grossD.minus(carryD)));
          await tx
            .update(sadaqahMonthlyRuns)
            .set({
              qualifiedInvoiceCount: Number(agg?.cnt ?? 0),
              grossAllocated: toDbMoney(grossD),
              carryoverDeducted: toDbMoney(carryD),
              netPayable: toDbMoney(netD),
            })
            .where(eq(sadaqahMonthlyRuns.id, runId));
        }
      }
    });
  }

  // استعلامات قراءة صرفة ومفهرسة على اتصال واحد بلا معاملات ولا أقفال ولا فحص مركز مالي شامل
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

  const charityBalances = await readCharityLiabilityBalances(db, {
    branchId: input?.branchId ?? null,
  });

  let inFlightDeliveriesCount = 0;
  if (rule.isActive) {
    const minInvoiceD = money(rule.minInvoiceAmount);
    const [inFlightRow] = await db
      .select({
        cnt: sql<number>`COUNT(DISTINCT ${invoices.id})`,
      })
      .from(deliveryConsignments)
      .innerJoin(invoices, eq(invoices.id, deliveryConsignments.invoiceId))
      .where(
        and(
          gte(invoices.invoiceDate, systemStartUtc),
          notInArray(invoices.status, ["CANCELLED", "RETURNED", "SUPERSEDED"]),
          notInArray(deliveryConsignments.parcelStatus, [
            "CANCELLED",
            "RETURNED",
            "FAILED",
          ]),
          or(
            ne(deliveryConsignments.parcelStatus, "DELIVERED"),
            inArray(deliveryConsignments.moneyStatus, ["UNSETTLED", "PARTIAL"]),
          ),
          sql`(${invoices.total} - COALESCE(${invoices.returnedTotal}, 0) - COALESCE(${invoices.deliveryFee}, 0)) > ${toDbMoney(minInvoiceD)}`,
          ...(input?.branchId != null
            ? [eq(invoices.branchId, input.branchId)]
            : []),
        ),
      );
    inFlightDeliveriesCount = Number(inFlightRow?.cnt ?? 0);
  }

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

  let latestZakat:
    | {
        id: number;
        assessmentNumber: string;
        asOfDate: string;
        status: typeof zakatAssessments.$inferSelect.status;
        zakatDueAmount: string;
        paidAmount: string;
      }
    | undefined;
  let annualSchedule: AnnualZakatCycleStatus | null = null;
  if (allowCompanyZakat) {
    // استعلام خفيف للأعمدة الرقمية والنصية المختصرة فقط (بلا JSON) لجميع الشهادات لضمان عدم سقوط أي شهادة PAID تاريخية
    const zakatSummaryRows = await db
      .select({
        id: zakatAssessments.id,
        assessmentNumber: zakatAssessments.assessmentNumber,
        asOfDate: zakatAssessments.asOfDate,
        status: zakatAssessments.status,
        zakatDueAmount: zakatAssessments.zakatDueAmount,
        paidAmount: zakatAssessments.paidAmount,
      })
      .from(zakatAssessments)
      .orderBy(desc(zakatAssessments.id));
    latestZakat = zakatSummaryRows[0]
      ? {
          id: Number(zakatSummaryRows[0].id),
          assessmentNumber: zakatSummaryRows[0].assessmentNumber,
          asOfDate: zakatSummaryRows[0].asOfDate,
          status: zakatSummaryRows[0].status,
          zakatDueAmount: String(zakatSummaryRows[0].zakatDueAmount),
          paidAmount: String(zakatSummaryRows[0].paidAmount),
        }
      : undefined;
    annualSchedule = computeAnnualZakatCycleStatus({
      todayDateStr: toDateStr(),
      assessments: zakatSummaryRows.map((r) => ({
        id: Number(r.id),
        assessmentNumber: r.assessmentNumber,
        asOfDate: r.asOfDate,
        status: r.status,
        zakatDueAmount: String(r.zakatDueAmount),
        paidAmount: String(r.paidAmount),
      })),
    });
  }

  const [ytdRow] = await db
    .select({
      sadaqahYtd: sql<string>`CAST(COALESCE(SUM(CASE WHEN ${charityDisbursements.kind} = 'SADAQAH_RUN' THEN ${charityDisbursements.amount} ELSE 0 END), 0) AS CHAR)`,
      zakatYtd: sql<string>`CAST(COALESCE(SUM(CASE WHEN ${charityDisbursements.kind} = 'ZAKAT_ASSESSMENT' THEN ${charityDisbursements.amount} ELSE 0 END), 0) AS CHAR)`,
    })
    .from(charityDisbursements)
    .innerJoin(receipts, eq(receipts.id, charityDisbursements.receiptId))
    .where(
      and(
        ne(receipts.status, "REVERSED"),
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
  const totalUnpaidPoolD = Decimal.max(0, charityBalances.sadaqahPayable);

  const sadaqahYtdD = money(ytdRow?.sadaqahYtd ?? "0");
  const zakatYtdD = allowCompanyZakat
    ? money(ytdRow?.zakatYtd ?? "0")
    : money(0);

  return {
    month,
    effectiveStartMonth: SADAQAH_EFFECTIVE_START_MONTH,
    effectiveStartDate: SADAQAH_EFFECTIVE_START_DATE,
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
      inFlightDeliveriesCount,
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
      annualSchedule,
    },
    ytdDisbursed: {
      sadaqahPaidYtd: toDbMoney(sadaqahYtdD),
      zakatPaidYtd: toDbMoney(zakatYtdD),
      totalCharityPaidYtd: toDbMoney(round2(sadaqahYtdD.plus(zakatYtdD))),
    },
  };
}
