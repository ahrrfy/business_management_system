import { deliverySourceView } from "@shared/deliverySource";
import { DeliverySourceLink } from "./DeliverySourceLink";
import { PartialDeliverySettlementButton } from "./PartialDeliverySettlementButton";
import type { ReturnConsignmentTarget } from "./ReturnConsignmentDialog";
import React from "react";
import { lifecycleActionAllowed } from "@/lib/lifecycleActionPermission";
import { Ban, Wallet } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { AppSelect } from "@/components/ui/AppSelect";
import type { ColumnDef } from "@tanstack/react-table";
import { fmtDate } from "@/lib/date";
import { D, fmt } from "@/lib/money";
import { cn } from "@/lib/utils";
import { trpc, type RouterOutputs, type RouterInputs } from "@/lib/trpc";
import { isOpenConsignmentStatus } from "@shared/deliveryOpenParcel";
import { partialDeliveryStatusLabel } from "@shared/consignmentView";
type ConsignmentRow = RouterOutputs["delivery"]["consignments"]["rows"][number];
export function moneyCol<T>(
  id: string,
  header: string,
  get: (r: T) => string | number | null | undefined,
  display?: (r: T) => string,
  cls?: (r: T) => string | undefined,
): ColumnDef<T, unknown> {
  return {
    id,
    header,
    accessorFn: (r) => (display ? display(r) : fmt(get(r))),
    meta: { kind: "money" },
    sortDescFirst: true,
    sortingFn: (a, b) => D(get(a.original) ?? 0).cmp(D(get(b.original) ?? 0)),
    cell: ({ row }) => (
      <span className={cls?.(row.original)}>
        {display ? display(row.original) : fmt(get(row.original))}
      </span>
    ),
  };
}

export const CN_STATUS: Record<string, { label: string; cls: string }> = {
  NOT_APPLICABLE: { label: "لا تحصيل", cls: "bg-muted text-muted-foreground" },
  UNSETTLED: { label: "غير مورّد", cls: "badge-stock-low" },
  DISPATCHED: { label: "غير مسوّاة", cls: "badge-stock-low" },
  PARTIAL: { label: "سُوّيت جزئياً", cls: "badge-stock-low" },
  SETTLED: { label: "مسوّاة", cls: "badge-status-active" },
  CANCELLED: { label: "ملغاة", cls: "bg-muted text-muted-foreground" },
  DELIVERED: { label: "مسوّاة", cls: "badge-status-active" },
  RETURNED: { label: "أُرجعت", cls: "bg-muted text-muted-foreground" },
  WRITTEN_OFF: { label: "شُطبت", cls: "badge-stock-out" },
};

export const PARCEL_STATUS: Record<string, string> = {
  ASSIGNED: "مسند",
  ACCEPTED: "مقبول",
  PICKED_UP: "استلمه السائق",
  OUT_FOR_DELIVERY: "خرج للتوصيل",
  DELIVERED: "وصل العميل",
  FAILED: "تعذر التوصيل",
  RETURNED: "مرتجع",
  CANCELLED: "ملغى",
};

type CompanyConsignmentOptions = {
  canEdit: boolean;
  canSettle: boolean;
  partyId: number;
  drivers: RouterOutputs["delivery"]["partyMembers"];
  reassignM: {
    isPending: boolean;
    mutate: (input: RouterInputs["delivery"]["reassignConsignment"]) => void;
  };
  setCollectConsignmentTarget: (row: ConsignmentRow) => void;
  setCancelConsignmentTarget: (row: { id: number; number: string }) => void;
  setTimelineId: (id: number) => void;
  setReturnTarget: (row: ReturnConsignmentTarget) => void;
};

export function CompanyConsignmentActions({
  c,
  canEdit,
  canSettle,
  setCollectConsignmentTarget,
  setCancelConsignmentTarget,
  setTimelineId,
  setReturnTarget,
}: CompanyConsignmentOptions & { c: ConsignmentRow }) {
  const me = trpc.auth.me.useQuery();
  const isOpen = isOpenConsignmentStatus(c.status);
  const partialLabel = partialDeliveryStatusLabel({ status: c.status, parcelStatus: c.parcelStatus, partialReturnReceived: c.partialReturnReceived, hasPartialReturn: D(c.invoiceReturnedTotal ?? 0).gt(0) && D(c.invoiceReturnedTotal ?? 0).lt(D(c.invoiceTotal ?? 0)) });
  const remaining = D(c.remainingDue);
  const shipmentCollectible = D((c as { shipmentCollectibleDue?: string | number | null }).shipmentCollectibleDue ?? c.remainingDue);
  const canRemit =
    isOpen && c.returnDeclaredAt == null &&
    c.parcelStatus === "DELIVERED" &&
    (c.moneyStatus === "UNSETTLED" || c.moneyStatus === "PARTIAL") &&
    (c.cashInCourierCustody == null || D(c.cashInCourierCustody).gt(0)) &&
    remaining.gt(0);
  const canCollectGrouped =
    isOpen &&
    c.returnDeclaredAt == null &&
    !["RETURNED", "CANCELLED"].includes(c.parcelStatus) &&
    shipmentCollectible.gt(0) &&
    (c.parcelStatus !== "DELIVERED" ||
      ((c.moneyStatus === "UNSETTLED" || c.moneyStatus === "PARTIAL") &&
        (c.cashInCourierCustody == null || D(c.cashInCourierCustody).gt(0))));
  const canExecuteCollect =
    lifecycleActionAllowed(me.data, "delivery.recordRemittance", canSettle) ||
    lifecycleActionAllowed(me.data, "delivery.recordCompanyStatement", canSettle);
  const canCancel =
    isOpen && c.returnDeclaredAt == null &&
    (c.parcelStatus === "ASSIGNED" ||
      c.parcelStatus === "OUT_FOR_DELIVERY" ||
      c.parcelStatus === "FAILED") &&
    D(c.collectedAmount).isZero() &&
    D(c.counterSettledAmount).isZero() &&
    D(c.shortfallAssigned).isZero();
  if (c.shipmentLeaderConsignmentId != null) {
    return (
      <div className="flex flex-wrap items-center gap-1">
        <Button
          size="sm"
          variant="outline"
          className="h-7 px-2 text-xs"
          onClick={() => setTimelineId(c.shipmentLeaderConsignmentId!)}
        >
          الشحنة · {c.shipmentInvoiceCount} فواتير
        </Button>
        {canExecuteCollect &&
          canCollectGrouped && (
            <Button
              size="sm"
              variant="default"
              className="h-7 px-2 text-xs font-bold gap-1"
              onClick={() => setCollectConsignmentTarget(c)}
              title="قبض وتحصيل هذه الشحنة المجمعة"
            >
              <Wallet aria-hidden className="size-3" /> سجّل التحصيل
            </Button>
          )}
      </div>
    );
  }
  return (
    <div className="flex flex-wrap items-center gap-1">
      {partialLabel && c.returnDeclaredAt == null && c.parcelStatus !== "DELIVERED" && <PartialDeliverySettlementButton consignmentId={c.id} />}
      <Button
        size="sm"
        variant="outline"
        className="h-7 px-2 text-xs"
        onClick={() => setTimelineId(c.id)}
      >
        التفاصيل
      </Button>
      {lifecycleActionAllowed(me.data, "delivery.returnConsignment", canEdit) &&
        ["DISPATCHED", "PARTIAL"].includes(c.status) &&
        (c.parcelStatus === "FAILED" || c.returnDeclaredAt != null) && (
          <Button
            size="sm"
            variant="outline"
            className="h-7 px-2 text-xs"
            onClick={() =>
              setReturnTarget({
                consignmentId: c.id,
                label: c.consignmentNumber,
                workOrderId: c.workOrderId,
                isWorkOrder: c.workOrderId != null || c.sourceType === "WORK_ORDER",
                isOnlineOrder: c.sourceType === "ONLINE_ORDER",
                ...((c as { returnDeclaredReason?: string | null }).returnDeclaredReason
                  ? { returnDeclaredReason: (c as { returnDeclaredReason?: string | null }).returnDeclaredReason }
                  : {}),
                ...(Number((c as { deliveryFee?: string | null }).deliveryFee ?? 0) > 0 &&
                (c as { feeSettledAt?: unknown }).feeSettledAt == null
                  ? {
                      deliveryFee: String((c as { deliveryFee?: string | null }).deliveryFee),
                      feeCollection: (c as { feeCollection?: string | null }).feeCollection ?? null,
                    }
                  : {}),
              })
            }
          >
            استلام المرتجع
          </Button>
        )}
      {lifecycleActionAllowed(me.data, "delivery.recordRemittance", canSettle) && canRemit && (
        <Button
          size="sm"
          variant="default"
          className="h-7 px-2 text-xs font-bold gap-1"
          onClick={() => setCollectConsignmentTarget(c)}
          title="قبض وتحصيل هذا الطرد فوراً"
        >
          <Wallet aria-hidden className="size-3" /> سجّل التحصيل
        </Button>
      )}
      {lifecycleActionAllowed(me.data, "delivery.cancelAssignment", canEdit) && canCancel && (
        <Button
          size="sm"
          variant="ghost"
          className="h-7 px-2 text-xs text-destructive hover:text-destructive hover:bg-destructive/10"
          onClick={() =>
            setCancelConsignmentTarget({
              id: Number(c.id),
              number: c.consignmentNumber,
            })
          }
          title="إلغاء إسناد الطرد للمندوب وتحرير العهدة"
        >
          <Ban aria-hidden className="size-3" /> إلغاء الإسناد
        </Button>
      )}
    </div>
  );
}

export function CompanyConsignmentDriver({
  c,
  canEdit,
  partyId,
  drivers,
  reassignM,
}: CompanyConsignmentOptions & { c: ConsignmentRow }) {
  const me = trpc.auth.me.useQuery();
  const canReassign =
    isOpenConsignmentStatus(c.status) &&
    c.returnDeclaredAt == null &&
    (c.parcelStatus === "ASSIGNED" ||
      c.parcelStatus === "OUT_FOR_DELIVERY" ||
      c.parcelStatus === "FAILED");
  return (
    <div className="text-xs">
      <div className="mb-1">{c.assignedUserName ?? "طابور الشركة المشترك"}</div>
      {c.failureReason && (
        <div className="mb-1 text-destructive">{c.failureReason}</div>
      )}
      {lifecycleActionAllowed(me.data, "delivery.reassignConsignment", canEdit) && canReassign && c.shipmentLeaderConsignmentId == null && (
          <AppSelect
            aria-label={`تغيير المندوب للإرسالية ${c.consignmentNumber ?? c.id}`}
            value={String(c.assignedUserId ?? "")}
            disabled={reassignM.isPending}
            onValueChange={(next) =>
              reassignM.mutate({
                partyId,
                consignmentId: Number(c.id),
                assignedUserId: next ? Number(next) : null,
                clientRequestId: crypto.randomUUID(),
              })
            }
            className="px-2 py-1"
          >
            <option value="">مشترك لكل السائقين</option>
            {drivers.map((d) => (
              <option key={d.userId} value={d.userId}>
                {d.name ?? d.username ?? "#" + d.userId}
              </option>
            ))}
          </AppSelect>
        )}
    </div>
  );
}

export function companyConsignmentColumns(
  options: CompanyConsignmentOptions,
): ColumnDef<ConsignmentRow, unknown>[] {
  const {
    canEdit,
    canSettle,
    partyId,
    drivers,
    reassignM,
    setCollectConsignmentTarget,
    setCancelConsignmentTarget,
    setTimelineId,
    setReturnTarget,
  } = options;
  return [
    {
      id: "actions",
      header: "الإجراءات",
      enableSorting: false,
      meta: { kind: "actions", align: "start" },
      cell: ({ row }) => (
        <CompanyConsignmentActions {...options} c={row.original} />
      ),
    },
    {
      id: "consignmentNumber",
      header: "الإرسالية",
      accessorFn: (c) => c.consignmentNumber,
      meta: { kind: "code" },
      cell: ({ row }) => (
        <Button
          variant="link"
          size="sm"
          className="h-auto p-0"
          onClick={() => setTimelineId(row.original.id)}
        >
          {row.original.consignmentNumber}
        </Button>
      ),
    },
    {
      id: "invoice",
      header: "المستند المصدر",
      accessorFn: (c) => deliverySourceView(c).reference,
      meta: { kind: "code" },
      cell: ({ row }) => <DeliverySourceLink source={row.original} />,
    },
    {
      id: "customer",
      header: "العميل/المستلم",
      accessorFn: (c) => c.customerName ?? c.recipientName ?? "عميل نقدي",
      meta: { width: "wide" },
      cell: ({ row }) =>
        row.original.customerName ?? row.original.recipientName ?? "عميل نقدي",
    },
    moneyCol<ConsignmentRow>("cod", "COD", (c) => c.codAmount),
    {
      id: "deliveryFeeMode",
      header: "أجرة التوصيل",
      accessorFn: (c) => {
        const fee = fmt(c.deliveryFee ?? "0");
        return c.feeCollection === "SHOP"
          ? `على المكتبة (${fee})`
          : c.feeCollection === "COUNTER"
            ? `مقبوضة بالاستقبال (${fee})`
            : `من الزبون (${fee})`;
      },
      meta: { width: "wide", wrap: true },
      cell: ({ row }) => {
        const c = row.original;
        const feeD = D(c.deliveryFee ?? 0);
        if (c.feeCollection === "SHOP") {
          const dead = c.parcelStatus === "CANCELLED" || c.parcelStatus === "RETURNED";
          const feeDueD = D((c as { feeDue?: string | number | null }).feeDue ?? 0);
          const settled = !dead && (c.feeSettledAt != null || (c.parcelStatus === "DELIVERED" && feeDueD.lte(0) && feeD.gt(0)));
          const stateText = dead
            ? "ملغاة / راجعة"
            : settled
              ? "سويت للجهة (استقطاع/صرف)"
              : c.parcelStatus === "DELIVERED" && feeDueD.gt(0)
                ? `مستحقة للجهة: ${fmt(feeDueD.toFixed(2))} د.ع`
                : "قيد التوصيل (تستحق بالتسليم)";
          return (
            <div className="space-y-0.5 text-xs">
              <span className="inline-block rounded border border-primary/40 bg-primary/10 px-1.5 py-0.5 font-extrabold text-primary">
                على المكتبة · <span dir="ltr" className="tabular-nums">{fmt(feeD.toFixed(2))}</span> د.ع
              </span>
              <div className={cn("text-2xs", settled ? "font-bold text-[var(--sem-pos)]" : c.parcelStatus === "DELIVERED" && feeDueD.gt(0) ? "font-bold text-[var(--sem-warn)]" : "text-muted-foreground")}>
                {stateText}
              </div>
            </div>
          );
        }
        if (c.feeCollection === "COUNTER") {
          return (
            <div className="text-xs">
              <span className="font-bold">أمانة استقبال:</span>{" "}
              <span dir="ltr" className="tabular-nums">{fmt(feeD.toFixed(2))}</span> د.ع
            </div>
          );
        }
        return (
          <div className="text-xs text-muted-foreground">
            من الزبون: <span dir="ltr" className="tabular-nums">{fmt(feeD.toFixed(2))}</span> د.ع
          </div>
        );
      },
    },
    moneyCol<ConsignmentRow>(
      "collected",
      "سوي بالتوريد",
      (c) => c.collectedAmount,
    ),
    moneyCol<ConsignmentRow>(
      "counter",
      "سوي في المكتبة",
      (c) => c.counterSettledAmount,
    ),
    moneyCol<ConsignmentRow>(
      "shortfall",
      "عجز محمل",
      (c) => c.shortfallAssigned,
    ),
    {
      id: "tracking",
      header: "التتبع",
      accessorFn: (c) => c.externalTrackingRef ?? c.shipmentTrackingRef ?? "—",
      meta: { kind: "code" },
    },
    {
      id: "phone",
      header: "الهاتف",
      accessorFn: (c) => c.customerPhone ?? "—",
      meta: { kind: "code" },
    },
    moneyCol<ConsignmentRow>(
      "remaining",
      "المتبقي",
      (c) => c.remainingDue,
      undefined,
      (c) =>
        D(c.remainingDue).gt(0) ? "font-bold text-destructive" : "font-bold",
    ),
    {
      id: "moneyStatus",
      header: "حالة التسوية",
      accessorFn: (c) => CN_STATUS[c.moneyStatus]?.label ?? c.moneyStatus,
      meta: { kind: "status" },
      cell: ({ row }) => {
        const st = CN_STATUS[row.original.moneyStatus] ?? {
          label: row.original.moneyStatus,
          cls: "bg-muted",
        };
        return (
          <span className={cn("rounded px-2 py-0.5 text-xs font-bold", st.cls)}>
            {st.label}
          </span>
        );
      },
    },
    {
      id: "parcelStatus",
      header: "التسليم للعميل",
      accessorFn: (c) => PARCEL_STATUS[c.parcelStatus] ?? c.parcelStatus,
      meta: { kind: "status" },
      cell: ({ row }) => (
        <div className="text-xs">
          <Badge
            variant={
              row.original.parcelStatus === "DELIVERED"
                ? "success"
                : row.original.parcelStatus === "FAILED"
                  ? "danger"
                  : "info"
            }
          >
            {partialDeliveryStatusLabel({ status: row.original.status, parcelStatus: row.original.parcelStatus, partialReturnReceived: row.original.partialReturnReceived, hasPartialReturn: D(row.original.invoiceReturnedTotal ?? 0).gt(0) && D(row.original.invoiceReturnedTotal ?? 0).lt(D(row.original.invoiceTotal ?? 0)) }) ?? PARCEL_STATUS[row.original.parcelStatus] ?? row.original.parcelStatus}
          </Badge>
          {row.original.courierDeliveredAt && (
            <div className="mt-1 text-money-positive">
              {fmtDate(row.original.courierDeliveredAt)}
            </div>
          )}
        </div>
      ),
    },
    {
      id: "driver",
      header: "السائق والحركة",
      accessorFn: (c) => c.assignedUserName ?? "طابور الشركة المشترك",
      meta: { width: "wide", wrap: true },
      enableSorting: false,
      cell: ({ row }) => (
        <CompanyConsignmentDriver {...options} c={row.original} />
      ),
    },
    {
      id: "dispatchedAt",
      header: "ارسلت",
      accessorFn: (c) => (c.dispatchedAt ? fmtDate(c.dispatchedAt) : "—"),
      meta: { kind: "date" },
      cell: ({ row }) =>
        row.original.dispatchedAt ? fmtDate(row.original.dispatchedAt) : "—",
    },
    {
      id: "remittanceNumber",
      header: "التوريد",
      accessorFn: (c) => c.remittanceNumber ?? "—",
      meta: { kind: "code" },
      cell: ({ row }) =>
        row.original.remittanceNumber ? (
          <span className="text-xs">{row.original.remittanceNumber}</span>
        ) : (
          <span className="text-xs text-muted-foreground">—</span>
        ),
    },
  ];
}
