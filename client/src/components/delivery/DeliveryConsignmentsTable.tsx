import { DeliverySourceLink } from "./DeliverySourceLink";
import { AlertTriangle, Check, RotateCcw } from "lucide-react";
import { ScrollTableShell } from "@/components/table/ScrollTableShell";
import { D, fmt, round2 } from "@/lib/money";
import { cn } from "@/lib/utils";
import type { RouterOutputs } from "@/lib/trpc";
import {
  formatDeliveryAge,
  deliveryAgeLevel,
  DELIVERY_AGE_CLS,
} from "@shared/deliveryAging";
import type { ReturnConsignmentTarget } from "./ReturnConsignmentDialog";
import { parseStatementAmount, statementQueueRemaining } from "./companyStatementQueue";
import { PARCEL_STATUS } from "./companyConsignmentColumns";

const PARCEL_BADGE_CLS: Record<string, string> = {
  DELIVERED: "border-[var(--sem-pos)]/30 bg-[var(--sem-pos-bg)] text-[var(--sem-pos)]",
  FAILED: "border-[var(--sem-warn)]/40 bg-[var(--sem-warn-bg)] text-[var(--sem-warn)]",
  RETURNED: "border-[var(--sem-warn)]/40 bg-[var(--sem-warn-bg)] text-[var(--sem-warn)]",
  CANCELLED: "border-border bg-muted text-muted-foreground",
};

type OpenConsignment = RouterOutputs["delivery"]["openConsignments"]["rows"][number];

export function DeliveryConsignmentsTable({
  list,
  rows,
  statementMode,
  canReturn,
  onOutcomeToggle,
  onReturn,
  onOpenTimeline,
}: {
  list: OpenConsignment[];
  rows: Record<number, { outcome: "COLLECTED" | "NONE"; collected: string }>;
  statementMode: boolean;
  canReturn: boolean;
  onOutcomeToggle: (consignmentId: number, currentOutcome: "COLLECTED" | "NONE", remaining: number) => void;
  onCollectedChange: (consignmentId: number, value: string) => void;
  onReturn: (target: ReturnConsignmentTarget) => void;
  onOpenTimeline: (consignmentId: number) => void;
}) {
  const remainingOf = (c: OpenConsignment) => statementQueueRemaining(c).toNumber();
  const remittableAmountOf = (c: OpenConsignment) =>
    Boolean(c.physicalReturnReceived) && c.parcelStatus !== "DELIVERED"
      ? D(c.cashInCourierCustody ?? 0).toNumber()
      : remainingOf(c);

  const isRemittable = (c: OpenConsignment) =>
    ((c.moneyStatus === "UNSETTLED" || c.moneyStatus === "PARTIAL") &&
      ((c.parcelStatus === "DELIVERED" &&
        (c.cashInCourierCustody == null || D(c.cashInCourierCustody).gt(0)) &&
        remainingOf(c) > 0) ||
        (Boolean(c.physicalReturnReceived) && D(c.cashInCourierCustody ?? 0).gt(0)))) ||
    (c.parcelStatus === "DELIVERED" &&
      !c.feeSettledAt &&
      D(c.feeWithholdingCash ?? "0").gt(0));

  const isStatementConfirmable = (c: OpenConsignment) => {
    const st = (c as { consignmentStatus?: string | null }).consignmentStatus ?? c.status;
    return (
      c.sourceType !== "AFTERCARE_EXECUTION" &&
      c.returnDeclaredAt == null &&
      c.parcelStatus !== "CANCELLED" &&
      c.parcelStatus !== "RETURNED" &&
      (((st === "DISPATCHED" || st === "PARTIAL") &&
        (c.moneyStatus === "UNSETTLED" || c.moneyStatus === "PARTIAL" || c.moneyStatus === "NOT_APPLICABLE")) ||
        (c.parcelStatus === "DELIVERED" &&
          !c.feeSettledAt &&
          D(c.feeWithholdingCash ?? "0").gt(0)))
    );
  };

  const isSettleable = (c: OpenConsignment) => isRemittable(c) || (statementMode && isStatementConfirmable(c));

  const isReturnable = (c: OpenConsignment) =>
    c.status === "DISPATCHED" &&
    (c.parcelStatus === "ASSIGNED" || c.parcelStatus === "FAILED" || c.parcelStatus === "OUT_FOR_DELIVERY" || c.parcelStatus === "ACCEPTED" || c.parcelStatus === "PICKED_UP") &&
    (c.moneyStatus === "NOT_APPLICABLE" || c.moneyStatus === "UNSETTLED") &&
    Number(c.collectedAmount) === 0;

  const get = (c: OpenConsignment) =>
    rows[c.id] ?? { outcome: "NONE" as const, collected: "0" };

  return (
    <ScrollTableShell className="bg-card">
      <table className="w-full text-sm">
        <thead className="border-b bg-muted/40 text-xs text-muted-foreground">
          <tr>
            <th className="p-3 text-right">الإرسالية</th>
            <th className="p-3 text-right">الفاتورة</th>
            <th className="p-3 text-right">بوليصة الشركة</th>
            <th className="p-3 text-right">العميل</th>
            <th className="p-3 text-end">العمر</th>
            <th className="p-3 text-left" title="مبلغُ COD المطلوب تحصيله من الزبون">المطلوب تحصيله</th>
            <th className="p-3 text-right">أجرة التوصيل</th>
            <th className="p-3 text-center">قرار المندوب</th>
            <th className="p-3 text-left">المبلغ المقبوض</th>
          </tr>
        </thead>
        <tbody>
          {list.map((c) => {
            const st = get(c);
            const remaining = statementMode ? remainingOf(c) : remittableAmountOf(c);
            const remittable = isSettleable(c);
            const returnable = isReturnable(c);
            const deliveredUncollected =
              !statementMode &&
              c.parcelStatus === "DELIVERED" &&
              c.cashInCourierCustody != null &&
              D(c.cashInCourierCustody).lte(0) &&
              remainingOf(c) > 0;
            const feeDue = Math.max(0, Number(c.feeDue ?? 0));
            const ageHours = c.dispatchedAt ? Math.max(0, Math.floor((Date.now() - new Date(c.dispatchedAt as unknown as string).getTime()) / 3600000)) : 0;
            const ageLevel = deliveryAgeLevel(ageHours);
            return (
              <tr key={c.id} className="border-b last:border-0">
                <td className="p-3 font-medium">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <button type="button" onClick={() => onOpenTimeline(c.shipmentLeaderConsignmentId ?? c.id)} className="text-primary hover:underline">
                      {c.shipmentNumber ?? c.consignmentNumber}
                    </button>
                    {c.parcelStatus && (
                      <span
                        data-testid={`parcel-status-badge-${c.id}`}
                        className={cn(
                          "inline-block rounded border px-1.5 py-0.5 text-2xs font-bold",
                          PARCEL_BADGE_CLS[c.parcelStatus] ?? "border-primary/30 bg-primary/10 text-primary",
                        )}
                      >
                        {PARCEL_STATUS[c.parcelStatus] ?? c.parcelStatus}
                      </span>
                    )}
                  </div>
                  {c.shipmentInvoiceCount > 1 && <div className="mt-1 text-xs text-muted-foreground">شحنة تضم {c.shipmentInvoiceCount} فواتير</div>}
                </td>
                <td className="p-3">
                  <DeliverySourceLink source={c} />
                </td>
                <td className="p-3 font-mono text-xs" dir="ltr">{c.shipmentTrackingRef ?? c.externalTrackingRef ?? "—"}</td>
                <td className="p-3">{c.customerName ?? c.recipientName ?? "عميل نقدي"}</td>
                <td className="p-3 text-end">
                  <span className={cn("rounded-md border px-1.5 py-0.5 text-2xs font-black", DELIVERY_AGE_CLS[ageLevel])} dir="ltr">
                    {formatDeliveryAge(ageHours)}
                  </span>
                </td>
                <td className="p-3 text-left tabular-nums" dir="ltr">{fmt(String(remaining))}</td>
                <td className="p-3 text-right text-xs">
                  {(() => {
                    const isFree = Boolean((c as { deliveryFree?: boolean | null }).deliveryFree);
                    const isFreeCourierMismatch = isFree && c.feeCollection === "COURIER";
                    const withholdDec = round2(D(c.feeWithholdingCash ?? 0));
                    return (
                      <div className="space-y-0.5">
                        {isFreeCourierMismatch && (
                          <span className="inline-flex items-center gap-1 rounded border border-destructive/40 bg-destructive/10 px-1.5 py-0.5 text-2xs font-bold text-destructive">
                            <AlertTriangle aria-hidden className="size-3" />
                            توصيل مجاني مسجّل «من الزبون»
                          </span>
                        )}
                        {isFree || c.feeCollection === "SHOP" ? (
                          <span className="inline-block rounded border border-primary/40 bg-primary/10 px-1.5 py-0.5 font-extrabold text-primary">
                            {isFree ? "توصيل مجاني (على المكتبة)" : "على المكتبة"} ·{" "}
                            <span dir="ltr" className="tabular-nums">{fmt(c.deliveryFee ?? "0")}</span>
                          </span>
                        ) : c.feeCollection === "COUNTER" ? (
                          <span className="inline-block rounded border bg-muted/50 px-1.5 py-0.5 font-bold">
                            أمانة استقبال · <span dir="ltr" className="tabular-nums">{fmt(c.deliveryFee ?? "0")}</span>
                          </span>
                        ) : (
                          <span className="text-muted-foreground">
                            من الزبون · <span dir="ltr" className="tabular-nums">{fmt(c.deliveryFee ?? "0")}</span>
                          </span>
                        )}
                        {withholdDec.gt(0) ? (
                          <div className="text-2xs font-bold text-[var(--sem-pos)]">
                            تستقطع من التوريد: <span dir="ltr">{fmt(withholdDec.toFixed(2))}</span>
                          </div>
                        ) : c.feeSettledAt != null && (isFree || c.feeCollection === "SHOP" || c.feeCollection === "COUNTER") ? (
                          <div className="text-2xs font-bold text-[var(--sem-pos)]">سويت مسبقا</div>
                        ) : feeDue > 0 ? (
                          <div className="text-2xs font-bold text-[var(--sem-warn)]">
                            مستحقة صرف: <span dir="ltr">{fmt(String(feeDue))}</span>
                          </div>
                        ) : (isFree || c.feeCollection === "SHOP") ? (
                          <div className="text-2xs text-muted-foreground">قيد التوصيل</div>
                        ) : null}
                      </div>
                    );
                  })()}
                </td>
                <td className="p-3 text-center">
                  <div className="inline-flex gap-1">
                    {remittable && (
                      <button
                        type="button"
                        aria-pressed={st.outcome === "COLLECTED"}
                        className={cn("rounded px-2 py-1 text-xs font-bold", st.outcome === "COLLECTED" ? "bg-[var(--sem-pos-bg)] text-[var(--sem-pos)]" : "bg-muted text-muted-foreground")}
                        onClick={() => onOutcomeToggle(c.id, st.outcome, remaining)}
                        title={st.outcome === "COLLECTED" ? "المندوب قبض هذا الطرد بالكامل — انقر لإلغاء" : "انقر لتأكيد أنّ المندوب قبض هذا الطرد بالكامل"}
                      >
                        <Check aria-hidden className="inline size-3" /> {st.outcome === "COLLECTED" ? "مقبوض بالكامل" : "لم يُقبض"}
                      </button>
                    )}
                    {canReturn && returnable && (
                      <button
                        type="button"
                        className="rounded bg-[var(--sem-warn-bg)] px-2 py-1 text-xs font-bold text-[var(--sem-warn)]"
                        onClick={() => c.shipmentLeaderConsignmentId != null ? onOpenTimeline(c.shipmentLeaderConsignmentId) : onReturn({
                          consignmentId: c.id,
                          label: `الإرسالية ${c.consignmentNumber}`,
                          workOrderId: (c as { workOrderId?: number | null }).workOrderId ?? null,
                          isWorkOrder:
                            (c as { workOrderId?: number | null }).workOrderId != null ||
                            (c as { sourceType?: string | null }).sourceType === "WORK_ORDER",
                          isOnlineOrder:
                            (c as { sourceType?: string | null }).sourceType === "ONLINE_ORDER",
                          returnDeclaredReason:
                            (c as { returnDeclaredReason?: string | null }).returnDeclaredReason ?? null,
                          parcelStatus: c.parcelStatus ?? null,
                          deliveryFee: (c as { deliveryFee?: string | null }).deliveryFee ?? null,
                          feeCollection: (c as { feeCollection?: string | null }).feeCollection ?? null,
                          feeSettledAt: (c as { feeSettledAt?: unknown }).feeSettledAt ?? null,
                        })}
                      >
                        <RotateCcw aria-hidden className="inline size-3" /> مُرتجَع
                      </button>
                    )}
                    {deliveredUncollected && <span className="text-xs font-bold text-muted-foreground">مُسلَّم آجل</span>}
                    {!remittable && !returnable && !deliveredUncollected && feeDue > 0 && <span className="text-xs font-bold text-[var(--sem-warn)]">أجرة مستحقة</span>}
                  </div>
                </td>
                <td className="p-3 text-left">
                  {remittable ? (() => {
                    const grossDec = st.outcome === "COLLECTED"
                      ? (statementMode ? parseStatementAmount(st.collected) : round2(D(remaining)))
                      : null;
                    const withholdDec = round2(D(c.feeWithholdingCash ?? 0));
                    const netDec = grossDec != null ? round2(grossDec.minus(withholdDec)) : null;
                    return (
                      <div className="space-y-0.5">
                        <output className="block tabular-nums" dir="ltr">
                          {grossDec != null ? fmt(grossDec.toFixed(2)) : "—"}
                        </output>
                        {grossDec != null && withholdDec.gt(0) && netDec != null && (
                          <span
                            className={cn(
                              "block text-2xs font-bold tabular-nums",
                              netDec.isNegative() ? "text-[var(--sem-warn)]" : "text-[var(--sem-pos)]",
                            )}
                          >
                            {netDec.isNegative()
                              ? `مستحق للجهة: ${fmt(netDec.abs().toFixed(2))}`
                              : `صافي: ${fmt(netDec.toFixed(2))}`}
                          </span>
                        )}
                      </div>
                    );
                  })() : "—"}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </ScrollTableShell>
  );
}
