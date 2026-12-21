import { CheckCircle2, FilePenLine, ShoppingCart, Truck } from "lucide-react";
import { Link } from "wouter";
import { Button } from "@/components/ui/button";
import { FulfillmentShortcuts } from "@/components/fulfillment/FulfillmentShortcuts";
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
  onClearCart: () => void;
  onOpenDelivery: () => void;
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
  onClearCart,
  onOpenDelivery,
  me,
}: ReceptionCartHeaderBarProps) {
  const gateRole = me?.isOwner ? "admin" : me?.role;
  const gateOverride = me?.isOwner ? null : ((me?.permissionsOverride ?? null) as PermissionMap | null);
  const gateOpPolicy = me?.operationPolicyEnabled && !me?.isOwner ? me?.resolvedOperationPolicy : null;
  const showWorkflow = canSeeGate(RECEPTION_WORKFLOW_GATE, gateRole, gateOverride, gateOpPolicy);
  const showHandover = canSeeGate(RECEPTION_HANDOVER_GATE, gateRole, gateOverride, gateOpPolicy);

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
          <Button size="sm" variant="ghost" className="text-destructive" onClick={onClearCart}>
            تفريغ
          </Button>
        </div>
      )}
      <div className="ms-auto flex flex-wrap items-center gap-1.5">
        <Button
          type="button"
          size="sm"
          variant={rawOrderDelivery ? "default" : "outline"}
          disabled={offline || !canListDeliveryParties}
          onClick={onOpenDelivery}
          className="h-7 gap-1 px-2 text-xs font-extrabold"
        >
          <Truck aria-hidden className="size-3.5" />
          {rawOrderDelivery ? `توصيل: ${rawOrderDelivery.partyName ?? "محدد"}` : "توصيل الطلب"}
        </Button>
        <Link
          href="/reception/drafts"
          className="inline-flex items-center gap-1.5 rounded-lg border px-2 py-1 text-xs font-extrabold hover:bg-muted"
        >
          المسودات
        </Link>
        <FulfillmentShortcuts branchId={branchId} offline={offline} />
        {showWorkflow && (
          <Link
            href="/reception/workflow?section=edit"
            className="inline-flex items-center gap-1.5 rounded-lg border border-primary/50 bg-primary/5 px-2 py-1 text-xs font-extrabold text-primary hover:bg-primary/10"
          >
            <FilePenLine aria-hidden className="size-3.5" /> تعديل فاتورة
          </Link>
        )}
        {showHandover && (
          <Link
            href="/reception/handover"
            className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--sem-pos)]/50 bg-[var(--sem-pos-bg)] px-2 py-1 text-xs font-extrabold text-[var(--sem-pos)] hover:opacity-90"
            title="تسليم الطلبات الجاهزة للزبون مباشرة"
          >
            <CheckCircle2 aria-hidden className="size-3.5" /> تسليم مباشر
          </Link>
        )}
        {showWorkflow && (
          <Link
            href="/reception/workflow"
            className="inline-flex items-center gap-1.5 rounded-lg border px-2 py-1 text-xs font-extrabold hover:bg-muted"
            title="إسناد للمندوب والتوصيل"
          >
            <Truck aria-hidden className="size-3.5" /> إسناد وتوصيل
          </Link>
        )}
      </div>
    </div>
  );
}
