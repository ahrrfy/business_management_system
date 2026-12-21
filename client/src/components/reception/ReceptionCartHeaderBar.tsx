import { CheckCircle2, FilePenLine, PlusCircle, ShoppingCart, Truck } from "lucide-react";
import { Link } from "wouter";
import { Button } from "@/components/ui/button";
import { fmt } from "@/lib/money";
import { cn } from "@/lib/utils";
import { canSeeGate } from "@/lib/navVisibility";
import { RECEPTION_HANDOVER_GATE, RECEPTION_WORKFLOW_GATE } from "@/lib/receptionOperationsHub";
import type { PermissionMap } from "@shared/permissions";
import type { OrderDeliveryValue } from "./ReceptionTypes";

export interface ReceptionCartHeaderBarProps {
  cartLength: number;
  cartCount: number;
  branchId: number;
  offline: boolean;
  canListDeliveryParties: boolean;
  rawOrderDelivery: OrderDeliveryValue | null;
  extraChargeAmount?: number;
  extraChargesDisabled?: boolean;
  onClearCart: () => void;
  onOpenDelivery: () => void;
  onOpenExtraCharges?: () => void;
  me: {
    isOwner?: boolean;
    role?: string;
    permissionsOverride?: unknown;
    operationPolicyEnabled?: boolean;
    resolvedOperationPolicy?: Parameters<typeof canSeeGate>[3];
  } | undefined;
}

export function ReceptionCartHeaderBar({
  cartLength,
  cartCount,
  branchId,
  offline,
  canListDeliveryParties,
  rawOrderDelivery,
  extraChargeAmount = 0,
  extraChargesDisabled = false,
  onClearCart,
  onOpenDelivery,
  onOpenExtraCharges,
  me,
}: ReceptionCartHeaderBarProps) {
  const gateRole = me?.isOwner ? "admin" : me?.role;
  const gateOverride = me?.isOwner ? null : ((me?.permissionsOverride ?? null) as PermissionMap | null);
  const gateOpPolicy = me?.operationPolicyEnabled && !me?.isOwner ? me?.resolvedOperationPolicy : null;
  const showWorkflow = canSeeGate(RECEPTION_WORKFLOW_GATE, gateRole, gateOverride, gateOpPolicy);
  const showHandover = canSeeGate(RECEPTION_HANDOVER_GATE, gateRole, gateOverride, gateOpPolicy);
  const workflowParams = new URLSearchParams({ section: "dispatch" });
  if (branchId > 0) workflowParams.set("branchId", String(branchId));

  return (
    <div className="flex h-9 flex-shrink-0 items-center gap-2 border-b bg-muted/40 px-2.5">
      <span className="inline-flex items-center gap-1.5 text-xs font-extrabold">
        <ShoppingCart aria-hidden className="size-3.5" />
        {cartLength > 0 ? `السلة (${cartLength})` : "السلة"}
      </span>
      {cartLength > 0 && (
        <div className="flex items-center gap-2">
          <span className="hidden text-[11px] text-muted-foreground sm:inline">
            {cartCount} وحدة
          </span>
          <Button size="sm" variant="ghost" data-compact-control="" className="h-7 px-2 text-xs text-destructive" onClick={onClearCart}>
            تفريغ
          </Button>
        </div>
      )}
      <div className="ms-auto flex flex-wrap items-center gap-1.5">
        <Button
          type="button"
          size="sm"
          variant="outline"
          data-compact-control=""
          disabled={offline || !canListDeliveryParties}
          onClick={onOpenDelivery}
          className={cn(
            "h-7 gap-1 px-2.5 text-xs font-extrabold",
            rawOrderDelivery
              ? "border-[var(--sem-warn)] bg-[var(--sem-warn)] text-background hover:bg-[var(--sem-warn)]/90 hover:text-background"
              : "border-[var(--sem-warn)]/60 bg-[var(--sem-warn-bg)] text-[var(--sem-warn)] hover:bg-[var(--sem-warn)]/15",
          )}
        >
          <Truck aria-hidden className="size-3.5" />
          {rawOrderDelivery ? `توصيل: ${rawOrderDelivery.partyName ?? "محدد"}` : "توصيل الطلب"}
        </Button>
        {onOpenExtraCharges && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            data-compact-control=""
            disabled={extraChargesDisabled}
            onClick={onOpenExtraCharges}
            className={cn(
              "h-7 gap-1 px-2.5 text-xs font-extrabold",
              extraChargeAmount > 0
                ? "border-[var(--sem-warn)] bg-[var(--sem-warn)]/20 text-[var(--sem-warn)] hover:bg-[var(--sem-warn)]/25"
                : "border-[var(--sem-warn)]/45 bg-[var(--sem-warn-bg)]/60 text-[var(--sem-warn)] hover:bg-[var(--sem-warn-bg)]",
            )}
          >
            <PlusCircle aria-hidden className="size-3.5" />
            {extraChargeAmount > 0 ? `أجور إضافية (${fmt(extraChargeAmount)})` : "أجور إضافية"}
          </Button>
        )}
        {(showHandover || showWorkflow) && (
          <span aria-hidden className="mx-0.5 h-4 w-px bg-border" />
        )}
        {showHandover && (
          <Link
            href="/reception/handover"
            data-compact-control=""
            className="inline-flex h-7 items-center gap-1 rounded-lg border border-[var(--sem-pos)]/50 bg-[var(--sem-pos-bg)] px-2 text-xs font-extrabold text-[var(--sem-pos)] hover:opacity-90"
            title="تسليم الطلبات الجاهزة للزبون مباشرة"
          >
            <CheckCircle2 aria-hidden className="size-3.5" /> تسليم مباشر
          </Link>
        )}
        {showWorkflow && (
          <Link
            href={`/reception/workflow?${workflowParams.toString()}`}
            data-compact-control=""
            className="inline-flex h-7 items-center gap-1 rounded-lg border border-[var(--sem-info)]/50 bg-[var(--sem-info-bg)] px-2 text-xs font-extrabold text-[var(--sem-info)] hover:opacity-90"
            title="التوصيل والإسناد والتحصيل والمرتجعات"
          >
            <Truck aria-hidden className="size-3.5" /> التوصيل والإسناد
          </Link>
        )}
        {showWorkflow && (
          <Link
            href="/reception/workflow?section=edit"
            data-compact-control=""
            className="inline-flex h-7 items-center gap-1 rounded-lg border border-primary/50 bg-primary/5 px-2 text-xs font-extrabold text-primary hover:bg-primary/10"
          >
            <FilePenLine aria-hidden className="size-3.5" /> تعديل فاتورة
          </Link>
        )}
      </div>
    </div>
  );
}
