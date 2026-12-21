import type { Dispatch, MutableRefObject, SetStateAction } from "react";
import { CheckCircle2, CheckSquare, MapPin, Phone, Square } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";
import { D, fmt } from "@/lib/money";
import { statementQueueRemaining } from "@/components/delivery/companyStatementQueue";
import type { SelectedCourierShipment } from "@/lib/deliveryOperations";
import { UnifiedSearchInput } from "@/components/search/UnifiedSearchInput";
import { docBarcode } from "@shared/documentNumber";
import { deliverySourceView } from "@shared/deliverySource";
import type { OpenConsignmentRow } from "./collectTypesAndHelpers";

export interface CustomerHandoverListProps {
  openRows: OpenConsignmentRow[];
  displayedOpenRows: OpenConsignmentRow[];
  openConsLoading: boolean;
  inTransitAmount: number;
  parcelFilter: string;
  setParcelFilter: Dispatch<SetStateAction<string>>;
  canReceiveCash: boolean;
  canStaffConfirm: boolean;
  isSearchingCollect: boolean;
  remitPending: boolean;
  hasPendingRemittance: boolean;
  staffConfirmPending: boolean;
  selectedCourierShipments: SelectedCourierShipment[];
  setSelectedCourierShipments: Dispatch<SetStateAction<SelectedCourierShipment[]>>;
  setReturnedCustodyOnly: Dispatch<SetStateAction<boolean>>;
  acceptedGroups: MutableRefObject<Set<string>>;
  handleCollectBarcode: (raw: string) => Promise<void>;
  handleConfirmDelivery: (row: OpenConsignmentRow) => Promise<void>;
  onNavigateToReturnBarcode?: (raw: string) => void;
}

export function CustomerHandoverList({
  openRows,
  displayedOpenRows,
  openConsLoading,
  inTransitAmount,
  parcelFilter,
  setParcelFilter,
  canReceiveCash,
  canStaffConfirm,
  isSearchingCollect,
  remitPending,
  hasPendingRemittance,
  staffConfirmPending,
  selectedCourierShipments,
  setSelectedCourierShipments,
  setReturnedCustodyOnly,
  acceptedGroups,
  handleCollectBarcode,
  handleConfirmDelivery,
  onNavigateToReturnBarcode,
}: CustomerHandoverListProps) {
  return (
    <div className="space-y-2">
      <h3 className="text-xs font-bold text-muted-foreground flex items-center justify-between">
        <span>الطرود والإرساليات المسندة ({openRows.length})</span>
        {inTransitAmount > 0 && (
          <span className="font-normal text-[var(--sem-warn)]">
            {openRows.filter((r) => r.parcelStatus !== "DELIVERED").length} طرود في الطريق
          </span>
        )}
      </h3>

      {openRows.length > 0 && (
        <div className="relative">
          <UnifiedSearchInput
            value={parcelFilter}
            onChange={setParcelFilter}
            placeholder="بحث برقم الهاتف، اسم الزبون، رقم الفاتورة أو الإرسالية…"
            aria-label="تصفية الطرود المفتوحة"
            size="compact"
          />
        </div>
      )}

      {openConsLoading ? (
        <div className="py-4 text-center text-xs text-muted-foreground">
          جارٍ تحميل الطرود…
        </div>
      ) : openRows.length === 0 ? (
        <div className="rounded-lg border border-dashed p-4 text-center text-xs text-muted-foreground">
          لا توجد طرود مفتوحة
        </div>
      ) : displayedOpenRows.length === 0 ? (
        <div className="rounded-lg border border-dashed p-4 text-center text-xs text-muted-foreground">
          لا توجد نتائج مطابقة للبحث &ldquo;{parcelFilter}&rdquo;
        </div>
      ) : (
        <div className="space-y-2">
          {displayedOpenRows.map((row) => {
            const cod = statementQueueRemaining(row);
            const isDelivered = row.parcelStatus === "DELIVERED";
            const isInTransit = !isDelivered;
            const r = row as {
              customerPhone?: string | null;
              recipientPhone?: string | null;
              address?: string | null;
              deliveryAddress?: string | null;
              extraTotal?: string | number | null;
              extraUnpaid?: string | number | null;
              deliveryFree?: boolean | null;
              invoicePaymentMode?: string | null;
              invoiceRemainingAmount?: string | number | null;
              collectCreditOnDelivery?: boolean | null;
            };
            const phone = r.customerPhone ?? r.recipientPhone;
            const address = r.address ?? r.deliveryAddress;
            const isFreeShippingParcel =
              Boolean(r.deliveryFree) || row.feeCollection === "SHOP";
            const isCounterPrepaidFee = row.feeCollection === "COUNTER";
            const isUnpaidCreditInvoice =
              r.invoicePaymentMode === "CREDIT" &&
              (row.orderTotal == null || D(row.invoicePaidAmount ?? "0").lt(D(row.orderTotal)));
            const isPrepaidZeroCustody =
              isDelivered &&
              !isUnpaidCreditInvoice &&
              D(row.cashInCourierCustody ?? "0").lte(0) &&
              ((D(row.invoicePaidAmount ?? "0").gt(0) &&
                (row.orderTotal == null ||
                  D(row.invoicePaidAmount ?? "0").gte(D(row.orderTotal)))) ||
                D(row.counterSettledAmount ?? "0").gt(0) ||
                (r.invoicePaymentMode != null && r.invoicePaymentMode !== "CREDIT"));
            const selectedShipment = selectedCourierShipments.find((s) =>
              s.memberIds.includes(row.id),
            );
            const isReadyRemittable =
              (isDelivered || row.status === "RETURNED" || row.parcelStatus === "RETURNED") &&
              D(row.cashInCourierCustody ?? "0").gt(0);

            return (
              <div
                key={row.id}
                className={cn(
                  "flex flex-col sm:flex-row sm:items-center justify-between gap-3 rounded-xl border bg-background p-3 shadow-xs transition-colors",
                  selectedShipment && "border-[var(--sem-pos)] bg-[var(--sem-pos-bg)]/15",
                )}
              >
                <div className="min-w-0 space-y-1">
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="font-extrabold text-sm">
                      {deliverySourceView(row).reference}
                    </span>
                    <span className="text-xs text-muted-foreground font-mono">
                      {row.consignmentNumber}
                    </span>
                    {(row.shipmentInvoiceCount ?? 0) > 1 && (
                      <Badge variant="outline" className="text-[11px] font-bold tabular-nums">
                        شحنة · {row.shipmentInvoiceCount} فواتير
                      </Badge>
                    )}
                    {(row.externalTrackingRef ?? row.shipmentTrackingRef) && (
                      <span className="text-xs font-bold text-primary font-mono" dir="ltr">
                        {row.externalTrackingRef ?? row.shipmentTrackingRef}
                      </span>
                    )}
                    {isInTransit && row.returnDeclaredAt == null && (
                      <Badge variant="secondary" className="text-[11px] font-bold">
                        في الطريق
                      </Badge>
                    )}
                    {isInTransit && row.returnDeclaredAt != null && (
                      <Badge variant="destructive" className="text-[11px] font-bold">
                        رجوع معلن
                      </Badge>
                    )}
                    {isDelivered && D(row.cashInCourierCustody ?? "0").gt(0) && (
                      <Badge className="bg-[var(--sem-pos-bg)] text-[var(--sem-pos)] border-transparent text-[11px] font-bold">
                        سلم — جاهز للتوريد
                      </Badge>
                    )}
                    {isDelivered && D(row.cashInCourierCustody ?? "0").lte(0) && (
                      isPrepaidZeroCustody ? (
                        <Badge
                          variant="outline"
                          className="text-[11px] font-bold border-[var(--sem-pos)]/40 text-[var(--sem-pos)]"
                        >
                          مُسلَّم (مدفوع مسبقاً)
                        </Badge>
                      ) : (
                        <Badge variant="outline" className="text-[11px] font-bold">
                          مُسلَّم آجل
                        </Badge>
                      )
                    )}
                    {isFreeShippingParcel && (
                      <Badge
                        variant="secondary"
                        className="text-[11px] font-bold bg-emerald-500/15 text-emerald-800 dark:text-emerald-300"
                      >
                        عرض توصيل مجاني
                      </Badge>
                    )}
                    {!isFreeShippingParcel && isCounterPrepaidFee && (
                      <Badge variant="secondary" className="text-[11px] font-bold">
                        أجرة توصيل مقبوضة بالكاونتر
                      </Badge>
                    )}
                    {D(r.extraTotal ?? 0).gt(0) && (
                      <Badge variant="secondary" className="text-[11px] font-bold tabular-nums">
                        أجور إضافية: {fmt(String(r.extraTotal ?? 0))} د.ع
                        {D(r.extraUnpaid ?? 0).gt(0)
                          ? ` (متبقٍ ${fmt(String(r.extraUnpaid ?? 0))})`
                          : ""}
                      </Badge>
                    )}
                  </div>
                  <div className="flex items-center gap-3 text-xs text-muted-foreground flex-wrap">
                    {row.customerName && (
                      <span>
                        الزبون: <strong className="text-foreground">{row.customerName}</strong>
                      </span>
                    )}
                    {phone && (
                      <span className="inline-flex items-center gap-1 font-mono" dir="ltr">
                        <Phone className="size-3 text-muted-foreground" />
                        <span className="text-foreground font-semibold">{phone}</span>
                      </span>
                    )}
                    {address && (
                      <span className="inline-flex items-center gap-1">
                        <MapPin className="size-3 text-muted-foreground shrink-0" />
                        <span className="text-foreground truncate max-w-[220px]" title={address}>
                          {address}
                        </span>
                      </span>
                    )}
                    {row.orderTotal != null && (
                      <span>
                        قيمة الفاتورة:{" "}
                        <strong className="tabular-nums">{fmt(String(row.orderTotal))} د.ع</strong>
                      </span>
                    )}
                    <span>
                      المتبقي للتوريد:{" "}
                      <strong className="text-foreground tabular-nums">
                        {fmt(D(row.cashInCourierCustody ?? "0").gt(0) ? String(row.cashInCourierCustody) : cod.toFixed(2))} د.ع
                      </strong>
                    </span>
                    {D(row.collectedAmount).gt(0) && (
                      <span>
                        سبق توريده:{" "}
                        <strong className="tabular-nums">{fmt(String(row.collectedAmount))} د.ع</strong>
                      </span>
                    )}
                  </div>
                </div>
                <div className="flex items-center gap-2 self-end sm:self-center shrink-0">
                  {isReadyRemittable && (
                    <Button
                      size="sm"
                      variant={selectedShipment ? "default" : "outline"}
                      className="font-bold text-xs h-8"
                      disabled={isSearchingCollect || remitPending || hasPendingRemittance}
                      onClick={() => {
                        if (selectedShipment) {
                          acceptedGroups.current.delete(selectedShipment.key);
                          setSelectedCourierShipments((current) => {
                            const next = current.filter((item) => item.key !== selectedShipment.key);
                            if (!next.length) setReturnedCustodyOnly(false);
                            return next;
                          });
                        } else {
                          void handleCollectBarcode(docBarcode("CN", row.consignmentNumber));
                        }
                      }}
                    >
                      {selectedShipment ? (
                        <>
                          <CheckSquare aria-hidden className="size-3.5 ms-1" />
                          محدد للتوريد
                        </>
                      ) : (
                        <>
                          <Square aria-hidden className="size-3.5 ms-1" />
                          تحديد للتوريد
                        </>
                      )}
                    </Button>
                  )}
                  {isInTransit && row.returnDeclaredAt != null && onNavigateToReturnBarcode && (
                    <Button
                      size="sm"
                      variant="outline"
                      className="font-bold text-xs h-8"
                      onClick={() =>
                        onNavigateToReturnBarcode(docBarcode("CN", row.consignmentNumber))
                      }
                    >
                      استلام المرتجع
                    </Button>
                  )}
                  {isInTransit && row.returnDeclaredAt == null && (
                    <Button
                      size="sm"
                      variant="outline"
                      className="font-bold text-xs h-8"
                      disabled={staffConfirmPending || !canStaffConfirm}
                      onClick={() => void handleConfirmDelivery(row)}
                    >
                      <CheckCircle2
                        aria-hidden
                        className="size-3.5 ms-1 text-[var(--sem-pos)]"
                      />
                      تأكيد التسليم
                    </Button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
