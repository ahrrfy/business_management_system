import { Link } from "wouter";
import {
  Activity,
  ArrowUpLeft,
  BookOpen,
  ClipboardList,
  HeartHandshake,
  Layers,
  TrendingUp,
  User,
  Wallet,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  hasModuleAccess,
  type AccessLevel,
} from "@shared/permissions";
import {
  hasOperationPolicy,
  operationDecision,
  type OperationUser,
} from "@shared/operationPermissions";
import {
  canSeeCostClient,
  type CostVisibilityClientUser,
} from "@shared/workOrderInvoiceContract";
import type { InvoiceDetailData } from "./InvoiceDetailComponents";

export function canUserReadModule(
  user: CostVisibilityClientUser | null | undefined,
  moduleKey: string,
): boolean {
  if (!user) return false;
  if (user.isOwner === true || user.role === "admin") return true;
  const override = (user.permissionsOverride ?? null) as
    | Record<string, AccessLevel>
    | null;
  return hasModuleAccess(user.role, override, moduleKey, "READ");
}

export function canUserOpenCustomerStatement(
  user: CostVisibilityClientUser | null | undefined,
): boolean {
  if (!user) return false;
  if (user.isOwner === true || user.role === "admin") return true;
  if (hasOperationPolicy(user as OperationUser)) {
    return operationDecision(user as OperationUser, "customers.statement").allowed;
  }
  return (
    canUserReadModule(user, "crm") ||
    canUserReadModule(user, "collections") ||
    canUserReadModule(user, "reports")
  );
}

export interface InvoiceCrossLinksBarProps {
  inv: InvoiceDetailData;
  user: CostVisibilityClientUser | null | undefined;
  compact?: boolean;
}

export function InvoiceCrossLinksBar({
  inv,
  user,
  compact = false,
}: InvoiceCrossLinksBarProps) {
  const showCost = canSeeCostClient(user);
  const canReadWorkOrders = canUserReadModule(user, "workorders");
  const canOpenStatement = canUserOpenCustomerStatement(user);
  const canReadTreasury = canUserReadModule(user, "treasury");
  const canReadInventory = canUserReadModule(user, "inventory");
  const canReadReports = canUserReadModule(user, "reports");

  const resolvedWoId = (() => {
    if (inv.workOrder?.id) return Number(inv.workOrder.id);
    if (inv.workOrderId != null) return Number(inv.workOrderId);
    const m = /^WO-(\d+)(?::R\d+)?$/.exec(String(inv.sourceId ?? ""));
    return m ? Number(m[1]) : null;
  })();
  const resolvedWoNum =
    inv.workOrder?.orderNumber ||
    inv.workOrderNumber ||
    (resolvedWoId != null ? String(resolvedWoId) : null);

  const entriesCount = inv.accountingEntries?.length ?? 0;
  const movesCount = inv.inventoryMovementCount ?? 0;

  return (
    <div
      className={
        compact
          ? "flex flex-wrap items-center gap-1.5"
          : "flex flex-wrap items-center gap-2 rounded-lg border bg-muted/20 p-2.5"
      }
      aria-label="الروابط المرجعية المتقاطعة للفاتورة"
    >
      {!compact && (
        <span className="inline-flex items-center gap-1 text-xs font-semibold text-muted-foreground me-1">
          <Activity aria-hidden className="size-3.5" />
          السجلات المرتبطة:
        </span>
      )}

      {resolvedWoId != null &&
        (canReadWorkOrders ? (
          <Button asChild size="sm" variant="outline" className="h-7 px-2.5 text-xs gap-1">
            <Link href={`/work-orders/${resolvedWoId}`}>
              <ClipboardList aria-hidden className="size-3.5 text-primary" />
              <span>أمر الشغل</span>
              <span dir="ltr" className="font-mono font-bold">
                #{resolvedWoNum}
              </span>
              <ArrowUpLeft aria-hidden className="size-3 text-muted-foreground" />
            </Link>
          </Button>
        ) : (
          <Badge variant="outline" className="h-7 px-2.5 text-xs gap-1 font-normal">
            <ClipboardList aria-hidden className="size-3.5 text-muted-foreground" />
            <span>أمر الشغل</span>
            <span dir="ltr" className="font-mono font-semibold">
              #{resolvedWoNum}
            </span>
          </Badge>
        ))}

      {inv.customerId != null && canOpenStatement && (
        <Button asChild size="sm" variant="outline" className="h-7 px-2.5 text-xs gap-1">
          <Link href={`/customers-statement?id=${inv.customerId}`}>
            <User aria-hidden className="size-3.5 text-primary" />
            <span>كشف الحساب</span>
          </Link>
        </Button>
      )}

      {inv.shiftId != null &&
        (canReadTreasury ? (
          <Button asChild size="sm" variant="outline" className="h-7 px-2.5 text-xs gap-1">
            <Link href={`/treasury?tab=shifts&shiftId=${inv.shiftId}`}>
              <Wallet aria-hidden className="size-3.5 text-primary" />
              <span>الوردية</span>
              <span dir="ltr" className="font-mono font-bold">
                #{inv.shiftId}
              </span>
            </Link>
          </Button>
        ) : (
          <Badge variant="outline" className="h-7 px-2.5 text-xs gap-1 font-normal">
            <Wallet aria-hidden className="size-3.5 text-muted-foreground" />
            <span>الوردية</span>
            <span dir="ltr" className="font-mono font-semibold">
              #{inv.shiftId}
            </span>
          </Badge>
        ))}

      {entriesCount > 0 && canReadReports && showCost && (
        <Button asChild size="sm" variant="outline" className="h-7 px-2.5 text-xs gap-1">
          <Link href={`/journal?q=${encodeURIComponent(inv.invoiceNumber)}`}>
            <BookOpen aria-hidden className="size-3.5 text-primary" />
            <span>القيود المحاسبية ({entriesCount})</span>
          </Link>
        </Button>
      )}

      {movesCount > 0 && canReadInventory && (
        <Button asChild size="sm" variant="outline" className="h-7 px-2.5 text-xs gap-1">
          <Link
            href={`/inventory?tab=movements&q=${encodeURIComponent(
              resolvedWoNum ?? inv.invoiceNumber,
            )}`}
          >
            <Layers aria-hidden className="size-3.5 text-primary" />
            <span>حركات المخزون ({movesCount})</span>
          </Link>
        </Button>
      )}

      {canReadReports && showCost && (
        <>
          <Button asChild size="sm" variant="outline" className="h-7 px-2.5 text-xs gap-1">
            <Link href="/reports/profit-loss">
              <TrendingUp aria-hidden className="size-3.5 text-primary" />
              <span>الأرباح والخسائر</span>
            </Link>
          </Button>
          {inv.sadaqahAllocation != null && (
            <Button asChild size="sm" variant="outline" className="h-7 px-2.5 text-xs gap-1">
              <Link href="/zakat-sadaqah">
                <HeartHandshake aria-hidden className="size-3.5 text-primary" />
                <span>وعاء الصدقة</span>
              </Link>
            </Button>
          )}
        </>
      )}
    </div>
  );
}
