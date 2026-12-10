import type { Dispatch, MutableRefObject, SetStateAction } from "react";
import { Clock } from "lucide-react";
import { Button } from "@/components/ui/button";
import { fmt } from "@/lib/money";
import type { SelectedCourierShipment } from "@/lib/deliveryOperations";
import { deliverySourceView } from "@shared/deliverySource";
import type { OpenConsignmentRow } from "./collectTypesAndHelpers";

export interface CourierRemittanceDialogProps {
  remittanceBoxRef: MutableRefObject<HTMLDivElement | null>;
  canReceiveCash: boolean;
  remittableTotal: number;
  totalObligation: number;
  hasPartialCollection: boolean;
  remittableRows: OpenConsignmentRow[];
  selectedCourierShipments: SelectedCourierShipment[];
  setSelectedCourierShipments: Dispatch<SetStateAction<SelectedCourierShipment[]>>;
  setReturnedCustodyOnly: Dispatch<SetStateAction<boolean>>;
  acceptedGroups: MutableRefObject<Set<string>>;
  openConsStillLoading: boolean;
  remitPending: boolean;
  hasPendingRemittance: boolean;
  onCollect: () => Promise<void>;
}

export function CourierRemittanceDialog({
  remittanceBoxRef,
  canReceiveCash,
  remittableTotal,
  totalObligation,
  hasPartialCollection,
  remittableRows,
  selectedCourierShipments,
  setSelectedCourierShipments,
  setReturnedCustodyOnly,
  acceptedGroups,
  openConsStillLoading,
  remitPending,
  hasPendingRemittance,
  onCollect,
}: CourierRemittanceDialogProps) {
  return (
    <>
      {canReceiveCash &&
        (remittableTotal > 0 || selectedCourierShipments.length > 0 || hasPendingRemittance) && (
          <div
            ref={remittanceBoxRef}
            className="rounded-xl border border-[var(--sem-pos)]/30 bg-[var(--sem-pos-bg)]/20 p-4 space-y-3"
          >
            <p className="text-sm font-extrabold text-[var(--sem-pos)]">
              توريد جهة التوصيل للدرج
            </p>
            {hasPendingRemittance && (
              <p role="alert" className="text-sm font-bold">
                نتيجة التوريد غير مؤكدة؛ أعد إرسال الطلب المحفوظ نفسه للتحقق من تسجيله.
              </p>
            )}
            <p className="text-xs text-muted-foreground">
              نقل النقد الذي سبق تحصيله من العملاء من عهدة الجهة إلى الوردية الحالية — الأجرة معزولة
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
              </div>
            )}
            <div className="flex gap-2">
              <Button
                className="bg-[var(--sem-pos)] hover:bg-[var(--sem-pos)]/90 text-background px-6 font-bold"
                disabled={
                  (!hasPendingRemittance &&
                    (!selectedCourierShipments.length || openConsStillLoading)) ||
                  remitPending
                }
                onClick={() => void onCollect()}
              >
                {remitPending ? "…" : "تسجيل التوريد"}
              </Button>
            </div>
            <p className="text-[11px] leading-5 text-muted-foreground">
              هذا المسار نقدي إلى درج الوردية فقط. إذا كان السداد تحويلاً بنكياً فلا تسجله كنقد؛ أوقف العملية وسلّم مرجع التحويل للمحاسب لإثباته قبل التسوية.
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
