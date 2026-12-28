/* ============================================================================
 * مساعدات فترة العمولات (YYYY-MM) — مشتركة بين الخطط/الأهداف/المحرّك.
 * مرآة اتفاقية payrollService (PERIOD_RE نفسها) كي تتطابق فترة تشغيلة العمولة
 * حرفياً مع فترة مسيّر الرواتب الذي سيلتقطها.
 * ========================================================================== */
import { TRPCError } from "@trpc/server";
import { and, eq, gte, inArray } from "drizzle-orm";
import { appErrorMessage } from "@shared/errors";
import { commissionRuns, payrollRuns } from "../../../drizzle/schema";
import type { Tx } from "../../db";
import { assertPeriodOpen } from "../periodLockService";

export const PERIOD_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

/** وسم محفوظ في ملاحظات مسيّر الرواتب يثبت قرار المالك الصريح بتأجيل العمولات وصرف الرواتب الأساسية منفصلة. */
export const OWNER_DEFERRED_COMMISSIONS_MARKER = "[COMMISSIONS_DEFERRED_BY_OWNER]";

export function assertPeriod(period: string): string {
  const p = period?.trim();
  if (!p || !PERIOD_RE.test(p)) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "الشهر يجب أن يكون بصيغة YYYY-MM" });
  }
  return p;
}

/** الشهر التالي (YYYY-MM) — حساب نصّي بحت بلا Date ولا مناطق زمنية. */
export function nextPeriod(p: string): string {
  const [y, m] = p.split("-").map(Number);
  return m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, "0")}`;
}

/** الشهر السابق (YYYY-MM). */
export function prevPeriod(p: string): string {
  const [y, m] = p.split("-").map(Number);
  return m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, "0")}`;
}

/** حدّا الشهر لكنس دفتري sargable على عمود DATE: [أول الشهر، أول الشهر التالي). */
export function periodDateRange(p: string): { from: string; toExclusive: string } {
  return { from: `${p}-01`, toExclusive: `${nextPeriod(p)}-01` };
}

/** الشهر الجاري (مرساة UTC — يطابق TZ=UTC في الاختبارات وentryDate الدفتري). */
export function currentPeriodUTC(): string {
  const d = new Date();
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
}

export async function assertCommissionPeriodMutableTx(
  tx: Tx,
  period: string,
  opts?: { checkOnOrAfter?: boolean },
): Promise<void> {
  const p = assertPeriod(period);
  await assertPeriodOpen(tx, new Date(`${p}-01T12:00:00.000Z`));

  const onOrAfter = Boolean(opts?.checkOnOrAfter);
  const [lockedComm] = await tx
    .select({ period: commissionRuns.period })
    .from(commissionRuns)
    .where(
      and(
        eq(commissionRuns.status, "approved"),
        onOrAfter ? gte(commissionRuns.period, p) : eq(commissionRuns.period, p),
      ),
    )
    .limit(1);
  if (lockedComm) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: appErrorMessage({
        what: "لا يمكن تعديل خطط او اهداف شهر عمولاته معتمدة",
        why: `توجد تشغيلة عمولات معتمدة لشهر ${lockedComm.period} تتأثر بهذا التعديل`,
        doThis: "اختر شهرا لم تعتمد عمولاته بعد او الغ اعتماد تشغيلة العمولات اولا",
      }),
    });
  }

  const payrollRows = await tx
    .select({
      period: payrollRuns.period,
      status: payrollRuns.status,
      notes: payrollRuns.notes,
    })
    .from(payrollRuns)
    .where(
      and(
        inArray(payrollRuns.status, ["approved", "paid"]),
        onOrAfter ? gte(payrollRuns.period, p) : eq(payrollRuns.period, p),
      ),
    );
  const lockedPayroll = payrollRows.find(
    (row) => !String(row.notes ?? "").includes(OWNER_DEFERRED_COMMISSIONS_MARKER),
  );
  if (lockedPayroll) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: appErrorMessage({
        what: "لا يمكن تعديل خطط او اهداف شهر مسير رواتبه معتمد او مدفوع",
        why: `مسير رواتب شهر ${lockedPayroll.period} بحالة ${lockedPayroll.status === "paid" ? "مدفوع" : "معتمد"}`,
        doThis: "اختر شهرا لاحقا مفتوحا او الغ اعتماد مسير الرواتب قبل التعديل",
      }),
    });
  }
}
