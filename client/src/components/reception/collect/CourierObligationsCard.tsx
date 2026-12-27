import type { MutableRefObject } from "react";
import { AlertTriangle, BarChart3, Building2, User } from "lucide-react";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { AppSelect } from "@/components/ui/AppSelect";
import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";
import { D, fmt } from "@/lib/money";
import { formatPartyObligationOptionLabel } from "@/components/delivery/DeliveryPartyExposureBadge";
import type { SelectedCourierShipment } from "@/lib/deliveryOperations";
import type {
  DeliveryPartyRow,
  LegacyCodCandidate,
  OpenConsignmentRow,
  PartyObligation,
} from "./collectTypesAndHelpers";

export interface CourierPartySelectorCardProps {
  selectedPartyId: number | null;
  isCompany: boolean;
  settleMode: "courier" | "company";
  returnedCustodyOnly: boolean;
  selectedCourierShipments: SelectedCourierShipment[];
  remittanceBoxRef: MutableRefObject<HTMLDivElement | null>;
  selectDisabled: boolean;
  draftBusy: boolean;
  parties: DeliveryPartyRow[];
  obligations: PartyObligation[];
  collectIndividualCouriers: DeliveryPartyRow[];
  collectCompanyCouriers: DeliveryPartyRow[];
  openRows: OpenConsignmentRow[];
  onSelectParty: (nextId: number | null, nextPartyType: "INDIVIDUAL" | "COMPANY" | undefined) => void;
  onToggleReturnedCustodyMode: () => void;
}

export function CourierPartySelectorCard({
  selectedPartyId,
  isCompany,
  settleMode,
  returnedCustodyOnly,
  selectedCourierShipments,
  remittanceBoxRef,
  selectDisabled,
  draftBusy,
  parties,
  obligations,
  collectIndividualCouriers,
  collectCompanyCouriers,
  openRows,
  onSelectParty,
  onToggleReturnedCustodyMode,
}: CourierPartySelectorCardProps) {
  return (
    <>
      {selectedCourierShipments.length > 0 && settleMode === "courier" && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--sem-pos)]/40 bg-[var(--sem-pos-bg)]/25 px-3.5 py-2.5 text-xs">
          <div className="font-bold text-foreground tabular-nums">
            دفعة التوريد النشطة: {selectedCourierShipments.length} شحنة · الإجمالي{" "}
            <span className="text-[var(--sem-pos)] font-extrabold">
              {fmt(
                selectedCourierShipments
                  .reduce((sum, s) => sum.plus(D(s.expectedCash)), D(0))
                  .toFixed(2),
              )}{" "}
              د.ع
            </span>
          </div>
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="h-7 text-xs font-bold"
            onClick={() =>
              remittanceBoxRef.current?.scrollIntoView?.({
                behavior: "smooth",
                block: "center",
              })
            }
          >
            الانتقال لتأكيد التوريد
          </Button>
        </div>
      )}

      <Card className="gap-0 p-4">
        <h2 className="mb-3 font-extrabold flex items-center gap-2">
          <BarChart3 aria-hidden className="size-5" /> تحصيل العميل وتوريد جهات
          التوصيل
        </h2>
        <AppSelect
          aria-label="المندوب أو شركة التوصيل"
          disabled={selectDisabled}
          value={selectedPartyId ? String(selectedPartyId) : ""}
          onValueChange={(v) => {
            const nextId = v ? Number(v) : null;
            const info = parties.find((p) => p.id === nextId);
            onSelectParty(nextId, info?.partyType);
          }}
          className="h-12 w-full text-base font-bold"
        >
          <option value="">— اختر المندوب أو شركة التوصيل —</option>
          {collectIndividualCouriers.length > 0 && (
            <optgroup label="── المناديب الداخليين (سائقون بعُهدة نقدية) ──">
              {collectIndividualCouriers.map((p) => {
                const ob = obligations.find((o) => o.partyId === p.id);
                return (
                  <option key={p.id} value={String(p.id)}>
                    {formatPartyObligationOptionLabel(p.name, "مندوب", ob)}
                  </option>
                );
              })}
            </optgroup>
          )}
          {collectCompanyCouriers.length > 0 && (
            <optgroup label="── شركات ومكاتب التوصيل (مطابقة كشوفات دورية) ──">
              {collectCompanyCouriers.map((p) => {
                const ob = obligations.find((o) => o.partyId === p.id);
                return (
                  <option key={p.id} value={String(p.id)}>
                    {formatPartyObligationOptionLabel(p.name, "شركة", ob)}
                  </option>
                );
              })}
            </optgroup>
          )}
        </AppSelect>

        {selectedPartyId && isCompany && (
          <div className="mt-3 flex items-center justify-between gap-2 border-t pt-3">
            <div className="flex items-center gap-2 text-xs font-extrabold text-[var(--sem-info)]">
              <Building2 className="size-4 shrink-0" />
              <span>
                نظام شركة التوصيل: مطابقة كشف الطلبات واستقطاعات الأجور وتوريد
                الصافي
              </span>
            </div>
            <Badge
              variant="outline"
              className="border-[var(--sem-info)]/50 text-[var(--sem-info)] font-bold shrink-0"
            >
              كشف شركة
            </Badge>
            {openRows.some(
              (row) =>
                row.physicalReturnReceived && D(row.cashInCourierCustody ?? "0").gt(0),
            ) && (
              <Button
                size="sm"
                variant="outline"
                disabled={draftBusy}
                onClick={onToggleReturnedCustodyMode}
              >
                {returnedCustodyOnly ? "كشف الشركة" : "توريد نقد الطرود المستلمة"}
              </Button>
            )}
          </div>
        )}
        {selectedPartyId && !isCompany && (
          <div className="mt-3 flex items-center justify-between gap-2 border-t pt-3">
            <div className="flex items-center gap-2 text-xs font-extrabold text-[var(--sem-pos)]">
              <User className="size-4 shrink-0" />
              <span>
                نظام المندوب الفردي: عهدة نقدية ميدانية وتوريد مباشر للدرج
                (الأجرة معزولة)
              </span>
            </div>
            <Badge
              variant="outline"
              className="border-[var(--sem-pos)] text-[var(--sem-pos)] font-bold shrink-0"
            >
              عهدة نقدية
            </Badge>
          </div>
        )}
      </Card>
    </>
  );
}

export interface CourierObligationsSummaryProps {
  totalObligation: number;
  inTransitAmount: number;
  remittableTotal: number;
  shortfallOwedAmount?: string;
  feeDueAmount?: string;
  canReconcileLegacy: boolean;
  legacyCandidates: LegacyCodCandidate[];
  reconcilePending: boolean;
  onReconcileLegacyCandidate: (candidate: LegacyCodCandidate) => Promise<void>;
}

export function CourierObligationsSummary({
  totalObligation,
  inTransitAmount,
  remittableTotal,
  shortfallOwedAmount = "0.00",
  feeDueAmount = "0.00",
  canReconcileLegacy,
  legacyCandidates,
  reconcilePending,
  onReconcileLegacyCandidate,
}: CourierObligationsSummaryProps) {
  const shortfallDec = D(shortfallOwedAmount);
  const feeDueDec = D(feeDueAmount);
  return (
    <>
      <div className="rounded-xl border bg-muted/30 p-4 space-y-3">
        <div className="flex items-center justify-between">
          <div>
            <span className="font-bold">إجمالي الذمة المسندة (الدفع عند الاستلام)</span>
            <p className="text-xs text-muted-foreground mt-0.5">
              مجموع قيمة الإرساليات غير المُسدَّدة — الأجرة معزولة
            </p>
          </div>
          <span
            className={cn(
              "text-xl font-extrabold tabular-nums",
              totalObligation > 0 ? "text-destructive" : "text-[var(--sem-pos)]",
            )}
          >
            {fmt(String(totalObligation))} د.ع
          </span>
        </div>

        {totalObligation > 0 && (
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 pt-2 border-t text-xs">
            <div className="rounded-lg border bg-background/60 p-2.5">
              <div className="text-muted-foreground">طرود في الطريق</div>
              <div className="text-base font-extrabold tabular-nums text-foreground mt-0.5">
                {fmt(String(inTransitAmount))} د.ع
              </div>
              <div className="text-2xs text-muted-foreground">
                بعهدة الجهة للتسليم
              </div>
            </div>
            <div className="rounded-lg border bg-background/60 p-2.5">
              <div className="text-muted-foreground">نقد جاهز للتوريد</div>
              <div className="text-base font-extrabold tabular-nums text-[var(--sem-pos)] mt-0.5">
                {fmt(String(remittableTotal))} د.ع
              </div>
              <div className="text-2xs text-muted-foreground">
                سُلِّم للزبون بانتظار التوريد
              </div>
            </div>
          </div>
        )}
        {(shortfallDec.gt(0) || feeDueDec.gt(0)) && (
          <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t text-xs">
            {shortfallDec.gt(0) && (
              <span className="font-bold text-destructive tabular-nums">
                عجز مستحق على الجهة: {fmt(shortfallDec.toFixed(2))} د.ع
              </span>
            )}
            {feeDueDec.gt(0) && (
              <span className="font-bold text-primary tabular-nums">
                أجور مستحقة للجهة بالمقاصة: {fmt(feeDueDec.toFixed(2))} د.ع
              </span>
            )}
          </div>
        )}
      </div>

      {canReconcileLegacy && legacyCandidates.length > 0 && (
        <div className="rounded-xl border border-[var(--sem-warn)]/45 bg-[var(--sem-warn-bg)] p-3.5 space-y-2.5">
          <div className="flex items-center gap-2 text-xs font-extrabold text-[var(--sem-warn)]">
            <AlertTriangle aria-hidden className="size-4 shrink-0" />
            <span>
              تسوية أجور إضافية سابقة مقيدة نقداً بالخطأ على طلبات الدفع عند الاستلام (
              {legacyCandidates.length})
            </span>
          </div>
          <p className="text-2xs text-muted-foreground">
            هذه الإرساليات المفتوحة فُصلت أجورها الإضافية تلقائياً قبل الإصلاح. أعد تصنيفها لتُحصَّل من جهة التوصيل ضمن المتبقي للتوريد.
          </p>
          <div className="space-y-2">
            {legacyCandidates.map((cand) => {
              const candAmt = String(cand.chargeAmount ?? cand.amount ?? "0");
              return (
                <div
                  key={cand.consignmentId}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-lg border bg-background p-2.5 text-xs"
                >
                  <div className="space-y-0.5">
                    <div className="font-bold">
                      {cand.consignmentNumber ?? `#${cand.consignmentId}`}
                      {cand.invoiceNumber ? ` · فاتورة #${cand.invoiceNumber}` : ""}
                    </div>
                    <div className="text-2xs text-muted-foreground">
                      أجور:{" "}
                      <strong className="tabular-nums text-foreground">
                        {fmt(candAmt)} د.ع
                      </strong>
                      {cand.projectedCodAmount != null && (
                        <>
                          {" "}
                          · المطلوب عند الاستلام بعد التصنيف:{" "}
                          <strong className="tabular-nums text-foreground">
                            {fmt(String(cand.projectedCodAmount))} د.ع
                          </strong>
                        </>
                      )}
                      {cand.shiftId != null && (
                        <>
                          {" "}
                          · وردية #{cand.shiftId} (
                          {cand.shiftStatus === "OPEN" ? "مفتوحة" : "مغلقة"})
                        </>
                      )}
                    </div>
                  </div>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="h-8 text-xs font-bold border-[var(--sem-warn)] text-[var(--sem-warn)]"
                    disabled={reconcilePending}
                    onClick={() => void onReconcileLegacyCandidate(cand)}
                  >
                    إعادة تصنيف وإدراج بالدفع عند الاستلام
                  </Button>
                </div>
              );
            })}
          </div>
        </div>
      )}
    </>
  );
}
