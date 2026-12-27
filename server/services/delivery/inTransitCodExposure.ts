/* ============================================================================
 * وحدة قياس تعرّض التوصيل COD قيد الطريق (In-Transit COD Exposure) — E3 / R2-10
 *
 * مصدر الحقيقة الوحيد لتفريق «الذمة الآجلة الفعلية على العميل» عن «المبالغ التي
 * ما زالت في طريق التوصيل (COD) لدى شركة/مندوب التوصيل».
 *
 * الثوابت الهندسية الصارمة:
 *  1) يُحسب حصراً للإرساليات ذات `codAmount > 0` (منع إعفاء الآجل `codAmount = 0`).
 *  2) الصيغة الذرية لكل إرسالية نشطة:
 *       LEAST(invRemaining, GREATEST(codAmount - collectedAmount - counterSettledAmount, 0))
 *  3) نافذة السماح (`COD_TRANSIT_GRACE_DAYS = 7` أيام من الإرسال):
 *       - الطازج (<= 7 أيام): مستثنى من حد الائتمان وOVERDUE ومطالبات الواتساب.
 *       - المتأخر (> 7 أيام): يعود للتعرّض الائتماني بوسم داخلي («راجع المندوب»)
 *         دون إزعاج العميل بمطالبة واتساب.
 *  4) قراءة نظيفة بدون `.for("update")` على `deliveryConsignments` لمنع قفل ABBA
 *     داخل `assertCreditLimit` (الذي يقفل `customers` أولاً).
 * ========================================================================== */
import Decimal from "decimal.js";
import { and, eq, gt, inArray, isNotNull, ne, sql } from "drizzle-orm";
import {
  deliveryConsignments,
  invoices,
} from "../../../drizzle/schema";
import type { DB, Tx } from "../../db";
import { money, round2, toDbMoney } from "../money";
import { invoiceBadDebtWrittenOffSql } from "../commissions/badDebtWriteOff";

export const COD_TRANSIT_GRACE_DAYS = 7;

export interface CustomerInTransitCodExposure {
  customerId: number;
  /** إجمالي COD في الطريق (طازج + متأخر). */
  totalInTransitCod: string;
  /** COD طازج ضمن مهلة 7 أيام — مستثنى من حد الائتمان وOVERDUE. */
  freshInTransitCod: string;
  /** COD متأخر (> 7 أيام) — يعود للتعرّض الائتماني بوسم داخلي «راجع المندوب». */
  overdueInTransitCod: string;
  /** عدد الإرساليات النشطة في الطريق. */
  activeConsignmentCount: number;
  /** عدد الإرساليات المتأخرة (> 7 أيام). */
  overdueConsignmentCount: number;
}

export function classifyInTransitCodExposure(
  rows: ReadonlyArray<{
    customerId: number;
    invRemaining: string | number | Decimal;
    codPending: string | number | Decimal;
    ageDays: number;
  }>,
  graceDays = COD_TRANSIT_GRACE_DAYS,
): Map<number, CustomerInTransitCodExposure> {
  const acc = new Map<
    number,
    {
      fresh: Decimal;
      overdue: Decimal;
      activeCount: number;
      overdueCount: number;
    }
  >();

  for (const r of rows) {
    const invRem = Decimal.max(0, money(r.invRemaining));
    const codPend = Decimal.max(0, money(r.codPending));
    const exposure = round2(Decimal.min(invRem, codPend));
    if (exposure.lte(0)) continue;

    const entry = acc.get(r.customerId) ?? {
      fresh: new Decimal(0),
      overdue: new Decimal(0),
      activeCount: 0,
      overdueCount: 0,
    };
    entry.activeCount++;
    if (r.ageDays > graceDays) {
      entry.overdue = round2(entry.overdue.plus(exposure));
      entry.overdueCount++;
    } else {
      entry.fresh = round2(entry.fresh.plus(exposure));
    }
    acc.set(r.customerId, entry);
  }

  const out = new Map<number, CustomerInTransitCodExposure>();
  acc.forEach((v, customerId) => {
    out.set(customerId, {
      customerId,
      totalInTransitCod: toDbMoney(round2(v.fresh.plus(v.overdue))),
      freshInTransitCod: toDbMoney(v.fresh),
      overdueInTransitCod: toDbMoney(v.overdue),
      activeConsignmentCount: v.activeCount,
      overdueConsignmentCount: v.overdueCount,
    });
  });
  return out;
}

/**
 * قراءة تعرّض التوصيل COD قيد الطريق لمجموعة عملاء في استعلام واحد (بلا N+1 وبلا قفل X).
 */
export async function getCustomerInTransitCodExposure(
  runner: DB | Tx,
  customerIds: number[],
  branchId?: number | null,
): Promise<Map<number, CustomerInTransitCodExposure>> {
  const uniqueIds = Array.from(
    new Set(customerIds.filter((id) => Number.isInteger(id) && id > 0)),
  );
  if (uniqueIds.length === 0) return new Map();

  const queryBase = runner
    .select({
      customerId: invoices.customerId,
      invRemaining: sql<string>`GREATEST(0, COALESCE(${invoices.total}, 0) - COALESCE(${invoices.paidAmount}, 0) - COALESCE(${invoices.returnedTotal}, 0) - ${invoiceBadDebtWrittenOffSql(invoices.id)})`,
      codPending: sql<string>`GREATEST(0, COALESCE(${deliveryConsignments.codAmount}, 0) - COALESCE(${deliveryConsignments.collectedAmount}, 0) - COALESCE(${deliveryConsignments.counterSettledAmount}, 0))`,
      ageDays: sql<number>`TIMESTAMPDIFF(DAY, COALESCE(${deliveryConsignments.dispatchedAt}, ${deliveryConsignments.createdAt}), UTC_TIMESTAMP())`,
    })
    .from(deliveryConsignments);
  if (typeof (queryBase as { innerJoin?: unknown }).innerJoin !== "function") {
    return new Map();
  }
  const rawRows = await queryBase
    .innerJoin(invoices, eq(invoices.id, deliveryConsignments.invoiceId))
    .where(
      and(
        isNotNull(deliveryConsignments.invoiceId),
        inArray(invoices.customerId, uniqueIds),
        gt(deliveryConsignments.codAmount, "0"),
        inArray(deliveryConsignments.status, ["DISPATCHED", "DELIVERED", "PARTIAL"]),
        ne(deliveryConsignments.moneyStatus, "SETTLED"),
        sql`${invoices.status} NOT IN ('CANCELLED', 'RETURNED', 'SUPERSEDED', 'PAID')`,
        branchId != null ? eq(invoices.branchId, branchId) : undefined,
      ),
    );

  return classifyInTransitCodExposure(
    rawRows
      .filter((r) => r.customerId != null)
      .map((r) => ({
        customerId: Number(r.customerId),
        invRemaining: r.invRemaining,
        codPending: r.codPending,
        ageDays: Number(r.ageDays ?? 0),
      })),
  );
}
