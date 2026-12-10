import type { Dispatch, MutableRefObject, SetStateAction } from "react";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { D, fmt, round2 } from "@/lib/money";
import { preopenDocumentWindow } from "@/lib/printing/print";
import type { InvoicePaymentReceiptData } from "@/lib/printing/cashierLifecycleReceipts";
import type { RouterInputs } from "@/lib/trpc";
import { WorkflowPrintActions } from "@/components/delivery/workflow/WorkflowPrintActions";
import { PartialDeliverySettlementButton } from "@/components/delivery/PartialDeliverySettlementButton";
import type { SelectedCourierShipment } from "@/lib/deliveryOperations";
import type { WorkflowScanPreview } from "@shared/deliveryWorkflow";
import {
  SHORTFALL_REASON_LABEL_AR,
  type ShortfallReason,
} from "@shared/shortfallReason";
import type {
  PartialCollectionPreview,
  PendingCustomerCollectionState,
} from "./collectTypesAndHelpers";

function BarcodeCustomerCollection({
  preview,
  partyName,
  pending,
  confirmDisabled = false,
  cancelDisabled,
  onConfirm,
  onCancel,
}: {
  preview: WorkflowScanPreview;
  partyName?: string;
  pending: boolean;
  confirmDisabled?: boolean;
  cancelDisabled: boolean;
  onConfirm: (input: {
    collectedAmount: string;
    shortfallReason?: ShortfallReason;
  }) => void;
  onCancel: () => void;
}) {
  const due = D(preview.money.codAmount);
  const shipmentInvoiceCount =
    preview.group?.invoiceIds?.length ?? preview.group?.consignmentIds?.length ?? 0;

  return (
    <div className="space-y-3 rounded-md border bg-muted/20 p-3">
      <div>
        <div className="flex flex-wrap items-center gap-2">
          <p className="text-sm font-bold">تحصيل العميل</p>
          {shipmentInvoiceCount > 1 && (
            <Badge variant="outline" className="text-[11px] font-bold tabular-nums">
              شحنة مجمعة · {shipmentInvoiceCount} فواتير
            </Badge>
          )}
        </div>
        <p className="text-xs leading-5 text-muted-foreground">
          المسح عرّف الشحنة فقط. عند التأكيد ينتقل المقبوض إلى عهدة{" "}
          {partyName ?? "جهة التوصيل"}؛ توريد الجهة للدرج إجراء مستقل لاحقاً.
        </p>
      </div>
      <p className="text-sm font-bold">المطلوب كاملاً: {fmt(due.toFixed(2))} د.ع</p>
      <div className="flex flex-wrap justify-end gap-2">
        <Button
          type="button"
          size="sm"
          variant="ghost"
          disabled={pending || cancelDisabled}
          onClick={onCancel}
        >
          تراجع
        </Button>
        <Button
          type="button"
          size="sm"
          disabled={pending || confirmDisabled}
          onClick={() => onConfirm({ collectedAmount: due.toFixed(2) })}
        >
          {pending ? "جارٍ الإثبات…" : "إثبات التسليم وتحصيل العميل"}
        </Button>
      </div>
    </div>
  );
}

export interface CollectScanPreviewCardProps {
  shift: { id: number } | null;
  canCompletePartial: boolean;
  canWorkflowConfirm: boolean;
  confirmationUnresolved: boolean;
  cashierName: string | null;
  scanContextRef: MutableRefObject<HTMLDivElement | null>;
  scanContext: { preview: WorkflowScanPreview; raw: string };
  setScanContext: Dispatch<SetStateAction<{ preview: WorkflowScanPreview; raw: string } | null>>;
  partialCollection: PartialCollectionPreview | null;
  setPartialCollection: Dispatch<SetStateAction<PartialCollectionPreview | null>>;
  setPartialSettlementOpen: Dispatch<SetStateAction<boolean>>;
  pendingCustomerCollection: PendingCustomerCollectionState | null;
  setPendingCustomerCollection: Dispatch<SetStateAction<PendingCustomerCollectionState | null>>;
  setSelectedCourierShipments: Dispatch<SetStateAction<SelectedCourierShipment[]>>;
  acceptedGroups: MutableRefObject<Set<string>>;
  confirmRetry: MutableRefObject<{ signature: string; key: string } | null>;
  workflowConfirmPrintContext: MutableRefObject<{
    data: InvoicePaymentReceiptData;
    window: Window | null;
  } | null>;
  workflowConfirmMut: {
    isPending: boolean;
    mutate: (
      input: RouterInputs["delivery"]["workflow"]["confirmDelivery"],
      opts?: { onSuccess?: () => void },
    ) => void;
  };
  onNavigateToDispatchBarcode?: (raw: string) => void;
  onNavigateToReturnBarcode?: (raw: string) => void;
  onNavigateToCancelAssignmentBarcode?: (raw: string) => void;
  onNavigateToAftercare?: (context: { caseId?: number; executionId?: number; raw?: string }) => void;
  onOpenCharge?: (chargeId: number) => void;
}

export function CollectScanPreviewCard(p: CollectScanPreviewCardProps) {
  const { scanContext, pendingCustomerCollection, partialCollection } = p;
  return (
    <div ref={p.scanContextRef}>
      <Card className="p-3 space-y-2">
        <div className="flex flex-wrap items-center gap-2">
          <strong dir="ltr">{scanContext.preview.printSource.number}</strong>
          {(scanContext.preview.group?.invoiceIds?.length ??
            scanContext.preview.group?.consignmentIds?.length ??
            0) > 1 && (
            <Badge variant="outline" className="text-[11px] font-bold tabular-nums">
              شحنة مجمعة ·{" "}
              {scanContext.preview.group?.invoiceIds?.length ??
                scanContext.preview.group?.consignmentIds?.length}{" "}
              فواتير
              {scanContext.preview.summaries.parcel.shipmentNumber
                ? ` (${scanContext.preview.summaries.parcel.shipmentNumber})`
                : ""}
            </Badge>
          )}
        </div>
        <p className="text-sm">
          مطالبة العميل الحالية {fmt(scanContext.preview.money.codAmount)} د.ع ·
          أمانة الأجرة {fmt(scanContext.preview.money.heldDeliveryFee)} د.ع
        </p>
        <WorkflowPrintActions
          branchId={scanContext.preview.source.branchId}
          preview={scanContext.preview}
          mode="collect"
        />
        {partialCollection && (
          <div className="space-y-2 rounded-md border p-3" role="status">
            <p className="font-bold">تسليم جزئي — مرتجع مسجل</p>
            <p>قيمة البضاعة للتوريد: {fmt(partialCollection.goodsAmount)} د.ع</p>
            {partialCollection.feeCollection === "COURIER" && (
              <p className="text-sm text-muted-foreground">
                أجرة المندوب {fmt(partialCollection.feeAmount)} د.ع خارج نقد المكتبة.
              </p>
            )}
            {!partialCollection.allowed ? (
              <p role="alert" className="text-sm text-destructive">{partialCollection.blockedReason}</p>
            ) : !p.canCompletePartial ? (
              <p className="text-sm text-muted-foreground">
                استكمال هذه التسوية يحتاج صلاحية الإثبات اليدوي وتوريد المندوب؛ اطلب موظفاً مخولاً.
              </p>
            ) : (
              <>
                {!p.shift && !partialCollection.cashAlreadyRecorded && (
                  <p className="text-sm text-muted-foreground">افتح وردية لاستلام التوريد في درجها.</p>
                )}
                <PartialDeliverySettlementButton
                  consignmentId={partialCollection.consignmentId}
                  targetShiftId={p.shift?.id}
                  disabled={!p.shift && !partialCollection.cashAlreadyRecorded}
                  label={
                    partialCollection.cashAlreadyRecorded
                      ? "تصحيح العهدة وربط التوريد السابق"
                      : "تحصيل التسليم الجزئي في الوردية"
                  }
                  onOpenChange={p.setPartialSettlementOpen}
                  onCompleted={() => {
                    p.setPartialCollection(null);
                    p.setScanContext(null);
                  }}
                />
              </>
            )}
          </div>
        )}
        {pendingCustomerCollection &&
          pendingCustomerCollection.preview.source.kind === scanContext.preview.source.kind &&
          pendingCustomerCollection.preview.source.id === scanContext.preview.source.id && (
            <BarcodeCustomerCollection
              key={`${pendingCustomerCollection.preview.source.kind}:${pendingCustomerCollection.preview.source.id}:${pendingCustomerCollection.preview.source.version}`}
              preview={pendingCustomerCollection.preview}
              partyName={pendingCustomerCollection.partyName}
              pending={p.workflowConfirmMut.isPending}
              confirmDisabled={!p.canWorkflowConfirm}
              cancelDisabled={p.confirmationUnresolved}
              onCancel={() => {
                if (p.confirmationUnresolved) return;
                p.acceptedGroups.current.delete(pendingCustomerCollection.groupKey);
                p.setPendingCustomerCollection(null);
              }}
              onConfirm={({ collectedAmount, shortfallReason }) => {
                const signature = JSON.stringify({
                  source: pendingCustomerCollection.preview.source,
                  collectedAmount,
                  shortfallReason: shortfallReason ?? null,
                });
                if (p.confirmRetry.current?.signature !== signature) {
                  p.confirmRetry.current = { signature, key: crypto.randomUUID() };
                }
                const pvw = pendingCustomerCollection.preview;
                const shipmentCount =
                  pvw.group?.invoiceIds?.length ?? pvw.group?.consignmentIds?.length ?? 1;
                const shipmentDocNumber =
                  pvw.group?.consignmentNumber ??
                  pvw.summaries.parcel.shipmentNumber ??
                  pvw.printSource.number;
                const remAfter = round2(D(pvw.money.codAmount).minus(D(collectedAmount)));
                p.workflowConfirmPrintContext.current = {
                  data: {
                    receiptNumber: pvw.summaries.parcel.shipmentNumber ?? pvw.printSource.number,
                    invoiceNumber:
                      shipmentCount > 1
                        ? `${shipmentDocNumber} (${shipmentCount} فواتير)`
                        : pvw.printSource.number,
                    customerName: pvw.recipient.name,
                    customerPhone: pvw.recipient.phone,
                    invoiceTotal: pvw.money.codAmount,
                    amountPaid: collectedAmount,
                    remainingAfter: remAfter.gt(0) ? remAfter.toFixed(2) : "0.00",
                    paymentMethod: "CASH",
                    reference: `إثبات تسليم وتحصيل COD${shipmentCount > 1 ? ` — شحنة مجمعة (${shipmentCount} فواتير)` : ""}${pendingCustomerCollection.partyName ? ` — ${pendingCustomerCollection.partyName}` : ""}${shortfallReason ? ` (${SHORTFALL_REASON_LABEL_AR[shortfallReason]})` : ""}`,
                    cashierName: p.cashierName,
                  },
                  window: preopenDocumentWindow("width=380,height=700"),
                };
                p.workflowConfirmMut.mutate(
                  {
                    source: {
                      kind: pvw.source.kind,
                      id: pvw.source.id,
                      expectedVersion: pvw.source.version,
                    },
                    branchId: pvw.source.branchId,
                    evidence: "إثبات الموظف بعد مسح الشحنة واستلام إفادة التسليم الفعلي",
                    collectedAmount,
                    ...(shortfallReason ? { shortfallReason } : {}),
                    clientRequestId: p.confirmRetry.current.key,
                  },
                  {
                    onSuccess: () => {
                      const ids =
                        pvw.group?.consignmentIds ??
                        (pvw.relations.consignmentId == null ? [] : [pvw.relations.consignmentId]);
                      const totalExpectedCash = round2(
                        D(pvw.money.cashInCourierCustody).plus(D(collectedAmount)),
                      );
                      if (totalExpectedCash.gt(0) && ids.length) {
                        p.setSelectedCourierShipments((cur) => [
                          ...cur,
                          {
                            key: pendingCustomerCollection.groupKey,
                            memberIds: ids,
                            expectedCash: totalExpectedCash.toFixed(2),
                          },
                        ]);
                      } else {
                        p.acceptedGroups.current.delete(pendingCustomerCollection.groupKey);
                      }
                      p.setPendingCustomerCollection(null);
                    },
                  },
                );
              }}
            />
          )}
        {scanContext.preview.relations.aftercareExecutionId != null && (
          <>
            <p className="text-sm text-muted-foreground">
              هذه دفعة معالجة؛ لا يُنشأ عليها سند قبض عميل. تسليمها وأجرة الناقل يتابعان من حالة المعالجة.
            </p>
            <Button
              variant="outline"
              onClick={() =>
                p.onNavigateToAftercare?.({
                  caseId: scanContext.preview.relations.aftercareCaseId,
                  executionId: scanContext.preview.relations.aftercareExecutionId,
                  raw: scanContext.raw,
                })
              }
            >
              فتح المعالجة وتسوية أجرة الناقل
            </Button>
          </>
        )}
        {scanContext.preview.relations.chargeId != null && (
          <Button
            variant="outline"
            onClick={() => p.onOpenCharge?.(scanContext.preview.relations.chargeId!)}
          >
            فتح مستند الأجور ومقبوضاته
          </Button>
        )}
        {scanContext.preview.summaries.parcel.parcelStatus === "DELIVERED" &&
          D(scanContext.preview.money.cashInCourierCustody ?? 0).lte(0) &&
          D(scanContext.preview.money.codAmount ?? 0).gt(0) && (
            <p
              role="alert"
              className="rounded-md border border-[var(--sem-warn)]/40 bg-[var(--sem-warn-bg)]/30 p-2.5 text-xs font-semibold text-[var(--sem-warn)]"
            >
              الطرد مختوم بالتسليم دون نقد مثبت بعهدة الناقل؛ يُحصّل المتبقي من ذمة العميل أو كشف التسوية التفصيلي.
            </p>
          )}
        <div className="flex flex-wrap gap-2">
          {scanContext.preview.relations.consignmentId == null && p.onNavigateToDispatchBarcode && (
            <Button size="sm" variant="outline" onClick={() => p.onNavigateToDispatchBarcode!(scanContext.raw)}>
              فتح الإرسال بنفس المصدر
            </Button>
          )}
          {scanContext.preview.relations.consignmentId != null &&
            p.onNavigateToReturnBarcode &&
            ((scanContext.preview.actions ?? []).some((a) => a.action === "return" && a.allowed) ||
              scanContext.preview.summaries.parcel.parcelStatus === "FAILED") && (
              <Button size="sm" variant="outline" onClick={() => p.onNavigateToReturnBarcode!(scanContext.raw)}>
                استلام المرتجع بنفس الباركود
              </Button>
            )}
          {scanContext.preview.relations.consignmentId != null &&
            p.onNavigateToCancelAssignmentBarcode &&
            (scanContext.preview.actions ?? []).some((a) => a.action === "cancelAssignment" && a.allowed) && (
              <Button size="sm" variant="outline" onClick={() => p.onNavigateToCancelAssignmentBarcode!(scanContext.raw)}>
                إلغاء / إعادة إسناد
              </Button>
            )}
        </div>
      </Card>
    </div>
  );
}
