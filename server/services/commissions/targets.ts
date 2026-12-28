/* ============================================================================
 * الأهداف الشهرية للموظفين (salesTargets) — وحدة الأهداف والعمولات (S2).
 *
 * هدف واحد لكل (موظف × شهر) — uq_target_emp_period هو الحارس البنيوي والحفظ upsert عليه.
 * الشبكة تعرض الموظفين المؤهَّلين فقط (مرتبطون بحساب مستخدم + غير منتهي الخدمة) مع
 * «فعليّ الشهر السابق» مرجعاً استرشادياً من كنسة الوعاء المشتركة (base.ts).
 * ========================================================================== */
import { TRPCError } from "@trpc/server";
import { appErrorMessage } from "@shared/errors";
import { and, asc, eq, isNotNull, sql } from "drizzle-orm";
import { fullEmployeeName } from "@shared/hr";
import {
  accountingEntries,
  branches,
  branchSalesTargets,
  digitalSaleDetails,
  employees,
  invoiceItems,
  invoices,
  journalEntries,
  journalLines,
  products,
  productVariants,
  salesTargets,
} from "../../../drizzle/schema";
import type { DB, Tx } from "../../db";
import { logAuditTx } from "../auditService";
import { money, round2, toDbMoney } from "../money";
import { assertPeriodOpen } from "../periodLockService";
import { requireDb, withTx, type Actor } from "../tx";
import {
  assertNotSelfBeneficiary,
  resolveSelfDealingActorTx,
} from "../hr/selfDealingGuard";
import { computeNetSalesByUser } from "./base";
import { assertCommissionPeriodMutableTx, assertPeriod, periodDateRange, prevPeriod } from "./period";

export interface TargetGridRow {
  employeeId: number;
  employeeName: string;
  position: string | null;
  branchName: string | null;
  employmentStatus: "active" | "leave" | "terminated";
  /** صافي مبيعات الموظف الفعلي في الشهر السابق (مرجع استرشادي). */
  lastMonthActual: string;
  /** هدف الشهر المطلوب (null = لم يُحدَّد بعد). */
  target: string | null;
}

/** شبكة أهداف الشهر: الموظفون المؤهَّلون + هدفهم الحالي + فعليّ الشهر السابق. */
export async function getTargetsGrid(period: string, scopedBranchId: number | null = null): Promise<TargetGridRow[]> {
  const p = assertPeriod(period);
  const db = requireDb();

  const rows = await db
    .select({
      employeeId: employees.id,
      userId: employees.userId,
      firstName: employees.firstName,
      fatherName: employees.fatherName,
      grandfatherName: employees.grandfatherName,
      lastName: employees.lastName,
      position: employees.position,
      employmentStatus: employees.employmentStatus,
      branchName: branches.name,
      target: salesTargets.targetAmount,
    })
    .from(employees)
    .leftJoin(branches, eq(branches.id, employees.branchId))
    .leftJoin(salesTargets, and(eq(salesTargets.employeeId, employees.id), eq(salesTargets.period, p)))
    .where(
      and(
        sql`${employees.userId} IS NOT NULL`,
        sql`${employees.employmentStatus} <> 'terminated'`,
        scopedBranchId == null ? undefined : eq(employees.branchId, scopedBranchId),
      ),
    )
    .orderBy(asc(employees.firstName));

  const lastMonth = await computeNetSalesByUser(db, prevPeriod(p));

  return rows.map((r) => {
    const base = r.userId != null ? lastMonth.get(Number(r.userId)) : undefined;
    const actual = base ? base.sales.minus(base.returns).minus(base.consigDeduction) : money(0);
    return {
      employeeId: Number(r.employeeId),
      employeeName: fullEmployeeName(r),
      position: r.position ?? null,
      branchName: r.branchName ?? null,
      employmentStatus: r.employmentStatus,
      lastMonthActual: toDbMoney(actual),
      target: r.target ?? null,
    };
  });
}

export interface SaveTargetsInput {
  period: string;
  /** target=null ⇒ حذف هدف الموظف لهذا الشهر. */
  rows: { employeeId: number; target: string | null }[];
}

/** حفظ أهداف الشهر دفعةً واحدة — upsert على uq_target_emp_period داخل معاملة واحدة. */
export async function saveTargets(
  input: SaveTargetsInput,
  actor: Actor,
  scopedBranchId: number | null = null,
): Promise<{ saved: number; removed: number }> {
  const p = assertPeriod(input.period);
  if (!Array.isArray(input.rows) || input.rows.length === 0) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "لا صفوف للحفظ." });
  }
  return withTx(async (tx) => {
    const verifiedActor = await resolveSelfDealingActorTx(tx, actor);
    await assertCommissionPeriodMutableTx(tx, p);
    let saved = 0;
    let removed = 0;
    for (const row of input.rows) {
      const [emp] = await tx
        .select({ id: employees.id, userId: employees.userId, branchId: employees.branchId })
        .from(employees)
        .where(eq(employees.id, row.employeeId))
        .for("update")
        .limit(1);
      if (!emp) throw new TRPCError({ code: "NOT_FOUND", message: `موظف غير موجود (${row.employeeId}).` });
      if (scopedBranchId != null && Number(emp.branchId) !== scopedBranchId) {
        throw new TRPCError({ code: "FORBIDDEN", message: "لا يمكن تعديل هدف موظف في فرع آخر." });
      }
      assertNotSelfBeneficiary(verifiedActor, emp.userId, {
        what: "غير مصرّح بتحديد أو تعديل هدف مبيعاتك الشخصي بنفسك",
        why: "مبدأ فصل المهام ومنع التضارب الذاتي يحظر تحديد أو خفض هدف المبيعات الخاص بك لرفع نسبة عمولتك بنفسك لغير المالك النشط",
        doThis: "اطلب من مالك النظام أو مسؤول مخوّل أعلى تحديد هدف المبيعات",
      });
      if (row.target == null || row.target.trim() === "") {
        const res = await tx
          .delete(salesTargets)
          .where(and(eq(salesTargets.employeeId, row.employeeId), eq(salesTargets.period, p)));
        removed += (res as unknown as [{ affectedRows: number }])[0]?.affectedRows ?? 0;
        continue;
      }
      const t = money(row.target);
      if (t.lte(0)) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "الهدف يجب أن يكون أكبر من صفر (أو اتركه فارغاً لحذفه)." });
      }
      if (emp.userId == null) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "لا هدف لموظف بلا حساب مستخدم — نسبة المبيعات تتبع الحساب." });
      }
      await tx
        .insert(salesTargets)
        .values({ employeeId: row.employeeId, period: p, targetAmount: toDbMoney(t), createdBy: actor.userId })
        .onDuplicateKeyUpdate({ set: { targetAmount: toDbMoney(t) } });
      saved++;
    }
    return { saved, removed };
  });
}

export interface CopyTargetsInput {
  period: string;
  /** false ⇒ يُرفض CONFLICT إن كانت للشهر أهداف قائمة (الواجهة تسأل ثم تعيد بـtrue). */
  overwrite: boolean;
}

/** نسخ أهداف الشهر السابق إلى هذا الشهر (للموظفين الذين ما زالوا مؤهَّلين). */
export async function copyTargetsFromPrevious(
  input: CopyTargetsInput,
  actor: Actor & { isOwner?: boolean },
  scopedBranchId: number | null = null,
): Promise<{ copied: number; skippedSelf: boolean }> {
  const p = assertPeriod(input.period);
  const prev = prevPeriod(p);
  return withTx(async (tx) => {
    const verifiedActor = await resolveSelfDealingActorTx(tx, actor);
    await assertCommissionPeriodMutableTx(tx, p);
    const prevRows = await tx
      .select({
        employeeId: salesTargets.employeeId,
        userId: employees.userId,
        targetAmount: salesTargets.targetAmount,
      })
      .from(salesTargets)
      .innerJoin(employees, eq(employees.id, salesTargets.employeeId))
      .where(
        and(
          eq(salesTargets.period, prev),
          sql`${employees.userId} IS NOT NULL`,
          sql`${employees.employmentStatus} <> 'terminated'`,
          scopedBranchId == null ? undefined : eq(employees.branchId, scopedBranchId),
        ),
      );
    let skippedSelf = false;
    const rowsToCopy = prevRows.filter((r) => {
      if (
        !verifiedActor.isOwner &&
        r.userId != null &&
        Number(r.userId) === Number(actor.userId)
      ) {
        skippedSelf = true;
        return false;
      }
      return true;
    });
    if (rowsToCopy.length === 0) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: skippedSelf
          ? `لا توجد أهداف لموظفين آخرين في الشهر السابق (${prev}) — تم تخطّي هدفك الشخصي لمنع تضارب المصالح.`
          : `لا أهداف في الشهر السابق (${prev}) لنسخها.`,
      });
    }
    if (!input.overwrite) {
      const [existing] = await tx
        .select({ cnt: sql<number>`COUNT(*)` })
        .from(salesTargets)
        .innerJoin(employees, eq(employees.id, salesTargets.employeeId))
        .where(
          and(
            eq(salesTargets.period, p),
            scopedBranchId == null ? undefined : eq(employees.branchId, scopedBranchId),
          ),
        );
      if (Number(existing?.cnt ?? 0) > 0) {
        throw new TRPCError({
          code: "CONFLICT",
          message: `لهذا الشهر ${existing.cnt} هدفاً قائماً — أكِّد الكتابة فوقها.`,
        });
      }
    }
    for (const r of rowsToCopy) {
      await tx
        .insert(salesTargets)
        .values({ employeeId: Number(r.employeeId), period: p, targetAmount: r.targetAmount, createdBy: actor.userId })
        .onDuplicateKeyUpdate({ set: { targetAmount: r.targetAmount } });
    }
    return { copied: rowsToCopy.length, skippedSelf };
  });
}

/* ============================================================================
 * الأهداف الشهرية الاختيارية للفروع (branchSalesTargets) — متابعة تقدم مبيعات كل فرع.
 * ========================================================================== */

export interface BranchTargetGridRow {
  branchId: number;
  branchName: string;
  branchCode: string;
  /** صافي مبيعات الفرع الفعلية في الشهر السابق (مرجع استرشادي). */
  lastMonthActual: string;
  /** صافي مبيعات الفرع الفعلية الجارية للشهر المحدد. */
  currentMonthActual: string;
  /** مجموع أهداف الموظفين المسندة داخل هذا الفرع لنفس الشهر. */
  sumEmployeeTargets: string;
  /** هدف الفرع الشهري الاختياري (null = لم يُحدَّد هدف فرع). */
  target: string | null;
  notes: string | null;
  /** نسبة تحقق هدف الفرع (null إن لم يُحدَّد هدف). */
  achievementPct: string | null;
}

/** تجميع صافي مبيعات الفروع (غير الرقمية وغير التوصيلية، ناقص المرتجعات) لشهر محدد. */
export async function computeBranchNetSalesMap(
  runner: DB | Tx,
  period: string,
  scopedBranchId: number | null = null,
): Promise<Map<number, ReturnType<typeof money>>> {
  const { from, toExclusive } = periodDateRange(period);

  const digitalSales = runner
    .select({
      invoiceId: digitalSaleDetails.invoiceId,
      revenue: sql<string>`SUM(${digitalSaleDetails.sellPriceSnapshot})`.as("btDigitalRev"),
    })
    .from(digitalSaleDetails)
    .groupBy(digitalSaleDetails.invoiceId)
    .as("btDigitalSales");

  const isDigitalCatalogLineSql = sql`(
    ${products.productType} IN ('DIGITAL_CARD', 'DIGITAL')
    OR EXISTS (
      SELECT 1 FROM \`digitalSaleDetails\` dsd
      WHERE dsd.\`invoiceItemId\` = ${invoiceItems.id}
    )
  )`;

  const paidLineTotals = runner
    .select({
      invoiceId: invoiceItems.invoiceId,
      allPaidTotal: sql<string>`COALESCE(SUM(CASE WHEN ${invoiceItems.isGift} = 0 THEN ${invoiceItems.total} ELSE 0 END), 0)`.as(
        "btAllPaidTotal",
      ),
      digitalCatalogTotal: sql<string>`COALESCE(SUM(CASE WHEN ${invoiceItems.isGift} = 0 AND ${isDigitalCatalogLineSql} THEN ${invoiceItems.total} ELSE 0 END), 0)`.as(
        "btDigitalCatalogTotal",
      ),
    })
    .from(invoiceItems)
    .leftJoin(productVariants, eq(productVariants.id, invoiceItems.variantId))
    .leftJoin(products, eq(products.id, productVariants.productId))
    .groupBy(invoiceItems.invoiceId)
    .as("btPaidLineTotals");

  const effectiveDigitalRevenueSql = sql`GREATEST(
    COALESCE(${paidLineTotals.digitalCatalogTotal}, 0),
    COALESCE(${digitalSales.revenue}, 0)
  )`;

  const nonDigitalRatioSql = sql`(
    CASE
      WHEN ${effectiveDigitalRevenueSql} <= 0 THEN 1
      WHEN COALESCE(${paidLineTotals.allPaidTotal}, 0) <= 0 THEN 0
      ELSE GREATEST(0, (COALESCE(${paidLineTotals.allPaidTotal}, 0) - ${effectiveDigitalRevenueSql}) / COALESCE(${paidLineTotals.allPaidTotal}, 0))
    END
  )`;

  const deliveryRevDebits = runner
    .select({
      entryId: journalEntries.entryId,
      deliveryRevDebit: sql<string>`COALESCE(SUM(${journalLines.debit}), 0)`.as("btDelivRevDebit"),
    })
    .from(journalEntries)
    .innerJoin(journalLines, eq(journalLines.journalId, journalEntries.id))
    .where(
      and(
        isNotNull(journalEntries.entryId),
        eq(journalEntries.status, "POSTED"),
        eq(journalLines.role, "DELIVERY_REVENUE"),
      ),
    )
    .groupBy(journalEntries.entryId)
    .as("btDeliveryRevDebits");

  const effectiveDeliveryRevReturnSql = sql`COALESCE(
    ${deliveryRevDebits.deliveryRevDebit},
    CASE
      WHEN COALESCE(${invoices.deliveryFee}, 0) > 0
        AND ABS(${accountingEntries.revenue}) > GREATEST(0, COALESCE(${invoices.subtotal}, 0) - COALESCE(${invoices.discountAmount}, 0))
      THEN LEAST(
        COALESCE(${invoices.deliveryFee}, 0),
        GREATEST(0, ABS(${accountingEntries.revenue}) - GREATEST(0, COALESCE(${invoices.subtotal}, 0) - COALESCE(${invoices.discountAmount}, 0)))
      )
      ELSE 0
    END
  )`;

  const isDigitalReturn = sql`(COALESCE(${accountingEntries.postingProfile}, '') = 'RETURN_SALE_DIGITAL'
    OR COALESCE(${accountingEntries.dedupeKey}, '') LIKE 'DIGITAL:REV:%')`;

  const rows = await runner
    .select({
      branchId: accountingEntries.branchId,
      sales: sql<string>`CAST(COALESCE(SUM(
        CASE
          WHEN ${accountingEntries.entryType} = 'SALE' AND ${accountingEntries.supplierId} IS NULL
          THEN GREATEST(0, ${accountingEntries.revenue} - COALESCE(${invoices.deliveryFee}, 0)) * ${nonDigitalRatioSql}
          ELSE 0
        END
      ), 0) AS CHAR)`,
      returnsPos: sql<string>`CAST(COALESCE(SUM(
        CASE
          WHEN ${accountingEntries.entryType} = 'RETURN' AND ${accountingEntries.supplierId} IS NULL AND NOT ${isDigitalReturn}
          THEN GREATEST(0, ABS(${accountingEntries.revenue}) - ${effectiveDeliveryRevReturnSql})
          ELSE 0
        END
      ), 0) AS CHAR)`,
    })
    .from(accountingEntries)
    .innerJoin(invoices, eq(invoices.id, accountingEntries.invoiceId))
    .leftJoin(digitalSales, eq(digitalSales.invoiceId, invoices.id))
    .leftJoin(paidLineTotals, eq(paidLineTotals.invoiceId, invoices.id))
    .leftJoin(deliveryRevDebits, eq(deliveryRevDebits.entryId, accountingEntries.id))
    .where(
      and(
        isNotNull(accountingEntries.invoiceId),
        sql`${accountingEntries.entryDate} >= ${from}`,
        sql`${accountingEntries.entryDate} < ${toExclusive}`,
        scopedBranchId == null ? undefined : eq(accountingEntries.branchId, scopedBranchId),
        sql`(
          (${accountingEntries.entryType} = 'SALE' AND ${accountingEntries.supplierId} IS NULL)
          OR (${accountingEntries.entryType} = 'RETURN' AND ${accountingEntries.supplierId} IS NULL AND NOT ${isDigitalReturn})
        )`,
      ),
    )
    .groupBy(accountingEntries.branchId);

  const map = new Map<number, ReturnType<typeof money>>();
  for (const r of rows) {
    if (r.branchId == null) continue;
    const net = round2(money(r.sales).minus(money(r.returnsPos)));
    map.set(Number(r.branchId), net);
  }
  return map;
}

export async function getBranchTargetsGrid(
  period: string,
  scopedBranchId: number | null = null,
): Promise<BranchTargetGridRow[]> {
  const p = assertPeriod(period);
  const db = requireDb();

  const [branchRows, currentSalesMap, prevSalesMap, empTargetSums] = await Promise.all([
    db
      .select({
        branchId: branches.id,
        branchName: branches.name,
        branchCode: branches.code,
        target: branchSalesTargets.targetAmount,
        notes: branchSalesTargets.notes,
      })
      .from(branches)
      .leftJoin(
        branchSalesTargets,
        and(eq(branchSalesTargets.branchId, branches.id), eq(branchSalesTargets.period, p)),
      )
      .where(
        and(
          eq(branches.isActive, true),
          scopedBranchId == null ? undefined : eq(branches.id, scopedBranchId),
        ),
      )
      .orderBy(asc(branches.id)),
    computeBranchNetSalesMap(db, p, scopedBranchId),
    computeBranchNetSalesMap(db, prevPeriod(p), scopedBranchId),
    db
      .select({
        branchId: employees.branchId,
        total: sql<string>`CAST(COALESCE(SUM(${salesTargets.targetAmount}), 0) AS CHAR)`,
      })
      .from(salesTargets)
      .innerJoin(employees, eq(employees.id, salesTargets.employeeId))
      .where(
        and(
          eq(salesTargets.period, p),
          scopedBranchId == null ? undefined : eq(employees.branchId, scopedBranchId),
        ),
      )
      .groupBy(employees.branchId),
  ]);

  const empSumByBranch = new Map(
    empTargetSums
      .filter((r) => r.branchId != null)
      .map((r) => [Number(r.branchId), round2(money(r.total))]),
  );

  return branchRows.map((r) => {
    const bId = Number(r.branchId);
    const currentActual = currentSalesMap.get(bId) ?? money(0);
    const prevActual = prevSalesMap.get(bId) ?? money(0);
    const targetDec = r.target != null ? money(r.target) : null;
    const achievementPct =
      targetDec && targetDec.gt(0)
        ? round2(currentActual.div(targetDec).times(100)).toFixed(2)
        : null;
    return {
      branchId: bId,
      branchName: r.branchName,
      branchCode: r.branchCode,
      lastMonthActual: toDbMoney(prevActual),
      currentMonthActual: toDbMoney(currentActual),
      sumEmployeeTargets: toDbMoney(empSumByBranch.get(bId) ?? money(0)),
      target: r.target ?? null,
      notes: r.notes ?? null,
      achievementPct,
    };
  });
}

export interface SaveBranchTargetsInput {
  period: string;
  rows: { branchId: number; target: string | null; notes?: string | null }[];
}

export async function saveBranchTargets(
  input: SaveBranchTargetsInput,
  actor: Actor,
  scopedBranchId: number | null = null,
): Promise<{ saved: number; removed: number }> {
  const p = assertPeriod(input.period);
  if (!Array.isArray(input.rows) || input.rows.length === 0) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "لم يُرسَل أي هدف فرع للحفظ",
        why: "قائمة صفوف أهداف الفروع فارغة",
        doThis: "عدّل هدف فرع واحد على الأقل ثم اضغط حفظ أهداف الفروع",
      }),
    });
  }
  return withTx(async (tx) => {
    await resolveSelfDealingActorTx(tx, actor);
    await assertPeriodOpen(tx, new Date(`${p}-01T12:00:00.000Z`));
    let saved = 0;
    let removed = 0;
    for (const row of input.rows) {
      const [br] = await tx
        .select({ id: branches.id, name: branches.name })
        .from(branches)
        .where(eq(branches.id, row.branchId))
        .for("update")
        .limit(1);
      if (!br) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: appErrorMessage({
            what: "تعذّر حفظ هدف الفرع",
            why: `لم يُعثر على فرع بالمعرّف #${row.branchId}`,
            doThis: "حدّث الصفحة وتحقق من قائمة الفروع النشطة",
          }),
        });
      }
      if (scopedBranchId != null && Number(br.id) !== scopedBranchId) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: appErrorMessage({
            what: "غير مصرّح بتعديل هدف هذا الفرع",
            why: `الفرع «${br.name}» يقع خارج نطاق الفرع المسند لحسابك`,
            doThis: "عدّل هدف فرعك فقط أو اطلب من الإدارة المركزية تحديث أهداف بقية الفروع",
          }),
        });
      }
      if (row.target == null || row.target.trim() === "") {
        const res = await tx
          .delete(branchSalesTargets)
          .where(and(eq(branchSalesTargets.branchId, row.branchId), eq(branchSalesTargets.period, p)));
        removed += (res as unknown as [{ affectedRows: number }])[0]?.affectedRows ?? 0;
        continue;
      }
      const t = money(row.target);
      if (t.lte(0)) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: appErrorMessage({
            what: "قيمة هدف الفرع غير صالحة",
            why: `هدف الفرع «${br.name}» يجب أن يكون أكبر من 0`,
            doThis: "أدخل مبلغاً موجباً أو اترك الحقل فارغاً لإلغاء هدف الفرع",
          }),
        });
      }
      const notes = row.notes?.trim().slice(0, 255) || null;
      await tx
        .insert(branchSalesTargets)
        .values({
          branchId: row.branchId,
          period: p,
          targetAmount: toDbMoney(t),
          notes,
          createdBy: actor.userId,
        })
        .onDuplicateKeyUpdate({
          set: {
            targetAmount: toDbMoney(t),
            notes,
          },
        });
      saved++;
    }
    await logAuditTx(
      tx,
      { userId: actor.userId, branchId: scopedBranchId ?? actor.branchId },
      {
        action: "commissions.branchTargetsSave",
        entityType: "branchSalesTarget",
        entityId: p,
        newValue: { period: p, rows: input.rows.length, saved, removed },
      },
    );
    return { saved, removed };
  });
}

export async function copyBranchTargetsFromPrevious(
  input: CopyTargetsInput,
  actor: Actor,
  scopedBranchId: number | null = null,
): Promise<{ copied: number }> {
  const p = assertPeriod(input.period);
  const prev = prevPeriod(p);
  return withTx(async (tx) => {
    await resolveSelfDealingActorTx(tx, actor);
    await assertPeriodOpen(tx, new Date(`${p}-01T12:00:00.000Z`));
    const prevRows = await tx
      .select({
        branchId: branchSalesTargets.branchId,
        targetAmount: branchSalesTargets.targetAmount,
        notes: branchSalesTargets.notes,
      })
      .from(branchSalesTargets)
      .innerJoin(branches, eq(branches.id, branchSalesTargets.branchId))
      .where(
        and(
          eq(branchSalesTargets.period, prev),
          eq(branches.isActive, true),
          scopedBranchId == null ? undefined : eq(branchSalesTargets.branchId, scopedBranchId),
        ),
      );
    if (prevRows.length === 0) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعذّر نسخ أهداف الفروع من الشهر السابق",
          why: `لا توجد أهداف فروع مسجّلة في شهر ${prev} ضمن نطاق صلاحيتك`,
          doThis: "أدخل أهداف الفروع لشهر " + p + " يدوياً ثم اضغط حفظ أهداف الفروع",
        }),
      });
    }
    if (!input.overwrite) {
      const [existing] = await tx
        .select({ cnt: sql<number>`COUNT(*)` })
        .from(branchSalesTargets)
        .where(
          and(
            eq(branchSalesTargets.period, p),
            scopedBranchId == null ? undefined : eq(branchSalesTargets.branchId, scopedBranchId),
          ),
        );
      if (Number(existing?.cnt ?? 0) > 0) {
        throw new TRPCError({
          code: "CONFLICT",
          message: appErrorMessage({
            what: `توجد أهداف فروع محفوظة بالفعل لشهر ${p}`,
            why: `يوجد ${existing.cnt} هدف فرع قائم حالياً في هذا الشهر`,
            doThis: "أكّد الكتابة فوق الأهداف القائمة لاستبدالها بنسخة الشهر السابق",
          }),
        });
      }
    }
    for (const r of prevRows) {
      await tx
        .insert(branchSalesTargets)
        .values({
          branchId: Number(r.branchId),
          period: p,
          targetAmount: r.targetAmount,
          notes: r.notes ?? null,
          createdBy: actor.userId,
        })
        .onDuplicateKeyUpdate({ set: { targetAmount: r.targetAmount, notes: r.notes ?? null } });
    }
    return { copied: prevRows.length };
  });
}
