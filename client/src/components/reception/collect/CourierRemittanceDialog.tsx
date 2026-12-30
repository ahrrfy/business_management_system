import Decimal from "decimal.js";
import type { Dispatch, MutableRefObject, SetStateAction } from "react";
import { Clock } from "lucide-react";
import { Button } from "@/components/ui/button";
import { D, fmt, round2 } from "@/lib/money";
import type { SelectedCourierShipment } from "@/lib/deliveryOperations";
import { deliverySourceView } from "@shared/deliverySource";
import type { OpenConsignmentRow } from "./collectTypesAndHelpers";
import {
  DEFAULT_CASH_TENDER,
  DeliveryInboundTenderPicker,
  type InboundTenderSelection,
} from "./DeliveryInboundTenderPicker";

export interface CourierRemittanceDialogProps {
  branchId?: number;
  selectedPartyId?: number | null;
  remittanceBoxRef: MutableRefObject<HTMLDivElement | null>;
  canReceiveCash: boolean;
  remittableTotal: number;
  totalObligation: number;
  hasPartialCollection: boolean;
  remittableRows: OpenConsignmentRow[];
  zeroCodFeeRows?: OpenConsignmentRow[];
  selectedCourierShipments: SelectedCourierShipment[];
  setSelectedCourierShipments: Dispatch<SetStateAction<SelectedCourierShipment[]>>;
  setReturnedCustodyOnly: Dispatch<SetStateAction<boolean>>;
  acceptedGroups: MutableRefObject<Set<string>>;
  openConsStillLoading: boolean;
  remitPending: boolean;
  hasPendingRemittance: boolean;
  tender?: InboundTenderSelection;
  tenderSessionKey?: string;
  onTenderChange?: (next: InboundTenderSelection) => void;
  allowCashRounding?: boolean;
  onAllowCashRoundingChange?: (next: boolean) => void;
  onCollect: () => Promise<void>;
}

export function CourierRemittanceDialog({
  branchId = 1,
  selectedPartyId,
  remittanceBoxRef,
  canReceiveCash,
  remittableTotal,
  totalObligation,
  hasPartialCollection,
  remittableRows,
  zeroCodFeeRows = [],
  selectedCourierShipments,
  setSelectedCourierShipments,
  setReturnedCustodyOnly,
  acceptedGroups,
  openConsStillLoading,
  remitPending,
  hasPendingRemittance,
  tender = DEFAULT_CASH_TENDER,
  tenderSessionKey,
  onTenderChange,
  allowCashRounding = false,
  onAllowCashRoundingChange,
  onCollect,
}: CourierRemittanceDialogProps) {
  const selectedIds = new Set(selectedCourierShipments.flatMap((s) => s.memberIds));
  const selectedGross = round2(
    selectedCourierShipments.reduce((sum, s) => sum.plus(D(s.expectedCash)), D(0)),
  );
  const rawSelectedParcelFees = round2(
    remittableRows
      .filter((r) => selectedIds.has(r.id))
      .reduce((sum, r) => sum.plus(Decimal.max(0, D(r.feeWithholdingCash ?? "0"))), D(0)),
  );
  const selectedParcelFees = round2(Decimal.min(selectedGross, rawSelectedParcelFees));
  const returnedCustodyOnly =
    selectedIds.size > 0 &&
    remittableRows
      .filter((r) => selectedIds.has(r.id))
      .every((r) => r.parcelStatus === "RETURNED");
  let remainingForDetached = selectedGross.minus(selectedParcelFees);
  let detachedFeeTotal = D(0);
  if (!returnedCustodyOnly) {
    for (const row of zeroCodFeeRows) {
      const f = round2(D(row.feeWithholdingCash ?? "0"));
      if (f.gt(0) && remainingForDetached.gte(f)) {
        detachedFeeTotal = round2(detachedFeeTotal.plus(f));
        remainingForDetached = round2(remainingForDetached.minus(f));
      }
    }
  }
  const totalWithheldFees = round2(selectedParcelFees.plus(detachedFeeTotal));
  const netExpected = round2(selectedGross.minus(totalWithheldFees));
  const canReceiveSelectedTender = canReceiveCash || !tender.hasCashLeg;

  return (
    <>
      {(remittableTotal > 0 || selectedCourierShipments.length > 0 || hasPendingRemittance) && (
          <div
            ref={remittanceBoxRef}
            className="rounded-xl border border-[var(--sem-pos)]/30 bg-[var(--sem-pos-bg)]/20 p-4 space-y-3"
          >
            <p className="text-sm font-extrabold text-[var(--sem-pos)]">
              توريد جهة التوصيل للمكتبة
            </p>
            {hasPendingRemittance && (
              <p role="alert" className="text-sm font-bold">
                نتيجة التوريد غير مؤكدة؛ أعد إرسال الطلب المحفوظ نفسه للتحقق من تسجيله.
              </p>
            )}
            <p className="text-xs text-muted-foreground">
              نقل المبالغ المحصلة من العملاء من عهدة الجهة مع مقاصة أجور التوصيل المستحقة تلقائياً
            </p>
            {selectedCourierShipments.length === 0 ? (
              <p className="text-sm">
                امسح باركود الشحنة أو اضغط «تحديد للتوريد» بجانبها لتحديد كافة فواتيرها ومبالغها.
              </p>
            ) : (
              <div className="space-y-2">
                {selectedCourierShipments.map((shipment) => (
                  <div key={shipment.key} className="rounded border p-2 text-sm">
                    {shipment.memberIds.map((id) => {
                      const row = remittableRows.find((item) => item.id === id);
                      return row ? (
                        <p key={id}>
                          {deliverySourceView(row).reference || row.consignmentNumber}:{" "}
                          {fmt(String(row.cashInCourierCustody))} د.ع
                        </p>
                      ) : null;
                    })}
                    <p className="font-bold">إجمالي الشحنة: {fmt(shipment.expectedCash)} د.ع</p>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      disabled={remitPending || hasPendingRemittance}
                      onClick={() => {
                        acceptedGroups.current.delete(shipment.key);
                        setSelectedCourierShipments((current) => {
                          const next = current.filter((item) => item.key !== shipment.key);
                          if (!next.length) setReturnedCustodyOnly(false);
                          return next;
                        });
                      }}
                    >
                      إزالة الشحنة
                    </Button>
                  </div>
                ))}
                <div className="rounded-lg border border-[var(--sem-pos)]/40 bg-background/80 p-2.5 text-xs font-bold tabular-nums">
                  تحصيل المندوب {fmt(selectedGross.toFixed(2))} − أجوره المستحقة بالمقاصة{" "}
                  {fmt(totalWithheldFees.toFixed(2))} = الصافي المسلم{" "}
                  <span className="text-[var(--sem-pos)] font-extrabold">
                    {fmt(netExpected.toFixed(2))} د.ع
                  </span>
                </div>
                {onTenderChange && netExpected.gt(0) && (
                  <DeliveryInboundTenderPicker
                    branchId={branchId}
                    sessionKey={tenderSessionKey ?? `remit:${selectedPartyId ?? 0}`}
                    due={netExpected.toFixed(2)}
                    disabled={remitPending || hasPendingRemittance}
                    value={tender}
                    onChange={onTenderChange}
                  />
                )}
                {onAllowCashRoundingChange && tender.hasCashLeg && netExpected.gt(0) && (
                  <label className="flex items-center gap-2 text-xs text-muted-foreground">
                    <input
                      type="checkbox"
                      checked={allowCashRounding}
                      disabled={remitPending || hasPendingRemittance}
                      onChange={(e) => onAllowCashRoundingChange(e.target.checked)}
                    />
                    <span>السماح بتقريب فكة الدينار النقدية (حتى 250 د.ع)</span>
                  </label>
                )}
              </div>
            )}
            <div className="flex gap-2">
              <Button
                className="bg-[var(--sem-pos)] hover:bg-[var(--sem-pos)]/90 text-background px-6 font-bold"
                disabled={
                  (!hasPendingRemittance &&
                    (!selectedCourierShipments.length ||
                      openConsStillLoading ||
                      !tender.ready ||
                      !canReceiveSelectedTender)) ||
                  remitPending
                }
                onClick={() => void onCollect()}
              >
                {remitPending ? "…" : "تسجيل التوريد"}
              </Button>
            </div>
            {tender.problem && (
              <p className="text-xs font-bold text-destructive">{tender.problem}</p>
            )}
            <p className="text-2xs leading-5 text-muted-foreground">
              وسائل الاستلام المعتمدة: نقدي (إلى الدرج أو الخزينة) أو بطاقة (عبر جهاز الدفع المؤكد) أو تقسيم (نقدي + بطاقة).
            </p>
          </div>
        )}

      {canReceiveCash && !hasPartialCollection && remittableTotal === 0 && totalObligation > 0 && (
        <div className="rounded-xl border bg-muted/40 p-4 space-y-2">
          <div className="flex items-center gap-2 font-bold text-xs text-foreground">
            <Clock aria-hidden className="size-4 text-muted-foreground" />
            <span>الطرود لا تزال في الطريق مع المندوب</span>
          </div>
          <p className="text-xs text-muted-foreground leading-relaxed">
            إجمالي مبالغ الطرود ({fmt(String(totalObligation))} د.ع) لا تزال بعهدة المندوب في الميدان. عند عودة المندوب وتسليم الطلب، اضغط{" "}
            <strong>«تأكيد التسليم»</strong> على الطرد أعلاه، وسيظهر زر القبض والتوريد للدرج فوراً مع طباعة الإيصال.
          </p>
        </div>
      )}
    </>
  );
}
