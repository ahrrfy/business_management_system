import { useCatalogPeopleOperationAccess } from "@/lib/catalogPeopleOperationAccess";
import { iqd } from "@/lib/hr/ui";
import { D, round2 } from "@/lib/money";
import { notify } from "@/lib/notify";
import type { StatementAdvancesSummary } from "@/lib/printing/printAttendanceStatement";
import { trpc } from "@/lib/trpc";
import { whatsappLink } from "@/lib/intlPhone";
import { baghdadCurrentMonth } from "@shared/hr";
import { useEffect, useMemo, useRef, useState } from "react";
import { useAttendanceCorrection } from "./useAttendanceCorrection";

export function useEmployeeStatement({
  employeeId,
  phone,
}: {
  employeeId: number;
  phone?: string | null;
}) {
  const { can } = useCatalogPeopleOperationAccess();
  const utils = trpc.useUtils();
  const me = trpc.auth?.me?.useQuery
    ? trpc.auth.me.useQuery(undefined, { staleTime: 60_000 })
    : { data: undefined };
  const [period, setPeriod] = useState(() => baghdadCurrentMonth());
  const correction = useAttendanceCorrection();
  const {
    fix,
    setFix,
    setFixTime,
    updateSplitSessions,
    splitSummary,
    fixSpan,
    fixSingleNetSpan,
    isPaidFixStatus,
    fixError,
  } = correction;
  const q = trpc.attendance.employeeStatement.useQuery(
    { employeeId, period },
    { enabled: can("attendance.employeeStatement") },
  );
  const d = q.data;

  const correct = trpc.attendance.record.useMutation({
    onSuccess: async (_result, input) => {
      notify.ok("حُفظ التصحيح اليدوي لليوم — رُفع وسم المراجعة");
      await Promise.all([
        utils.attendance.employeeStatement.invalidate({
          employeeId: input.employeeId,
          period: input.attendanceDate.slice(0, 7),
        }),
        utils.attendance.list.invalidate(),
        utils.attendance.summary.invalidate(),
      ]);
    },
    onError: (e) => notify.err(e),
  });

  const autoHealedKeyRef = useRef<string | null>(null);
  const manualRecomputeRef = useRef(false);
  const recompute = trpc.attendance.recomputeRates.useMutation({
    onSuccess: async (res) => {
      const totalChanged =
        (res.updated ?? 0) +
        (res.refoldedDays ?? 0) +
        (res.cleanedGhostDays ?? 0);
      if (manualRecomputeRef.current || totalChanged > 0) {
        notify.ok(
          totalChanged > 0
            ? `تمّت مزامنة البصمات وإعادة احتساب الشهر (${totalChanged} يوم محدَّث)`
            : "تمّ التحقّق والمزامنة — جميع الساعات والأجور محدَّثة ومطابقة",
        );
      }
      manualRecomputeRef.current = false;
      await Promise.all([
        utils.attendance.employeeStatement.invalidate({ employeeId, period }),
        utils.attendance.list.invalidate(),
        utils.attendance.summary.invalidate(),
      ]);
    },
    onError: (e) => {
      if (manualRecomputeRef.current) notify.err(e);
      manualRecomputeRef.current = false;
    },
  });

  const isSelfRecordBlocked = Boolean(
    me.data &&
      me.data.role !== "admin" &&
      !me.data.isOwner &&
      d?.employee?.userId != null &&
      Number(d.employee.userId) === Number(me.data.id),
  );

  useEffect(() => {
    const key = `${employeeId}:${period}`;
    if (
      d?.needsHealing &&
      !d?.payrollSnapshot &&
      !isSelfRecordBlocked &&
      can("attendance.recomputeRates") &&
      autoHealedKeyRef.current !== key
    ) {
      autoHealedKeyRef.current = key;
      manualRecomputeRef.current = false;
      recompute.mutate({ period, employeeId });
    }
  }, [d?.needsHealing, d?.payrollSnapshot, isSelfRecordBlocked, employeeId, period, can]);

  /*
   * المستحقّ من الخادم بأساسه (`amountDue`/`dueBasis`) لا من حساب الحضور دائماً: المُعفى
   * بلا بصمات كان يرى — ويُشارك ويطبع — صفراً تحت سطرٍ يقول إن الحضور لا يؤثّر في راتبه.
   */
  const totalDue = useMemo(() => (d ? Number(d.amountDue) : 0), [d]);
  /** لقطةُ الشهر المصروف — وجودُها يعني أن الرقم أعلاه مجمَّدٌ من المسيّر لا مشتقٌّ اليوم (ق٣). */
  const snap = d?.payrollSnapshot ?? null;
  const advances = ((d as { advances?: StatementAdvancesSummary | null } | undefined)?.advances ?? null);
  const advancesTotal = useMemo(() => {
    if (!advances) return "0.00";
    return round2(
      D(snap ? (advances.totalDeducted || advances.totalDue || 0) : (advances.totalDue || advances.totalDeducted || 0)),
    ).toFixed(2);
  }, [advances, snap]);
  const estimatedNetAfterAdvances = useMemo(() => {
    if (snap) return snap.net;
    return round2(D(totalDue).minus(D(advancesTotal))).toFixed(2);
  }, [snap, totalDue, advancesTotal]);
  const dueLabel = snap
    ? `الأجر المستحقّ عن الشهر (من مسيّر ${snap.status === "paid" ? "مدفوع" : "معتمد"})`
    : d?.dueBasis === "exempt"
      ? "الراتب الثابت المستحقّ (لا يخضع للحضور)"
      : d?.dueBasis === "fixedSalary"
        ? "الراتب الثابت المستحقّ (الأجر بالحضور غير مفعَّل)"
        : d?.dueBasis === "hourly"
          ? "الأجر المستحقّ عن الشهر (أجرٌ بالساعة من سجلّ الحضور)"
          : "صافي الأجر المستحقّ عن الشهر (أجر الدوام + الإضافي)";

  const shareText = d
    ? [
        `كشف حضور ودوام — ${d.employee.name}`,
        `الشهر: ${d.period}`,
        d.dueBasis === "exempt" ? "راتب ثابت — لا يخضع للحضور" : null,
        d.totals.isPartialMonth
          ? `الساعات المدفوعة: ${d.totals.payableHours} من أصل ${d.totals.scheduledHoursToDate ?? d.totals.scheduledHours} ساعة مطلوبة حتى اليوم (من أصل ${d.totals.scheduledHours} للشهر)`
          : `الساعات المدفوعة: ${d.totals.payableHours} من أصل ${d.totals.scheduledHours} ساعة مطلوبة`,
        d.totals.absentDays > 0
          ? `أيام الغياب: ${d.totals.absentDays} يوم`
          : null,
        Number(d.totals.overtimeHours) > 0
          ? `الساعات الإضافية (أوفر تايم): ${d.totals.overtimeHours} ساعة`
          : null,
        `الأجر المستحقّ: ${iqd(String(totalDue))} د.ع`,
        D(advancesTotal).gt(0)
          ? `السلف والاستقطاعات: −${iqd(advancesTotal)} د.ع${advances?.lines?.length ? ` (${advances.lines.map((l) => l.voucherNumber || `سلفة`).join("، ")})` : ""}`
          : null,
        // شهرٌ مصروف: الرسالة تذهب للموظف على واتساب، فيلزمها الصافي الذي قبضه لا الإجماليّ وحده.
        snap
          ? `الصافي المصروف: ${iqd(snap.net)} د.ع (من مسيّر ${snap.status === "paid" ? "مدفوع" : "معتمد"})`
          : D(advancesTotal).gt(0)
            ? `الصافي المتوقع بعد السلف: ${iqd(estimatedNetAfterAdvances)} د.ع`
            : null,
      ]
        .filter(Boolean)
        .join("\n")
    : "";
  const wa = whatsappLink(phone);

  const canCorrectAttendance = can("attendance.record") && !isSelfRecordBlocked;

  return {
    can,
    canCorrectAttendance,
    utils,
    period,
    setPeriod,
    fix,
    setFix,
    setFixTime,
    updateSplitSessions,
    splitSummary,
    fixSpan,
    fixSingleNetSpan,
    isPaidFixStatus,
    fixError,
    q,
    d,
    correct,
    recompute,
    totalDue,
    snap,
    advances,
    advancesTotal,
    estimatedNetAfterAdvances,
    dueLabel,
    shareText,
    wa,
    employeeId,
    manualRecomputeRef,
  };
}
export type EmployeeStatementModel = ReturnType<typeof useEmployeeStatement>;
