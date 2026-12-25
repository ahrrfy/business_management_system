import { Button } from "@/components/ui/button";
import { trpc } from "@/lib/trpc";
import { AlertTriangle, ClipboardList, ShoppingCart } from "lucide-react";
import { useLocation } from "wouter";

interface LowStockReorderBannerProps {
  branchId?: number;
  lowCount?: number;
  outOfStockCount?: number;
  lowVariantIds?: number[];
  canManagePurchases: boolean;
}

export function LowStockReorderBanner({
  branchId,
  lowCount: propLowCount,
  outOfStockCount: propOutOfStockCount,
  lowVariantIds: propLowVariantIds,
  canManagePurchases,
}: LowStockReorderBannerProps) {
  const [, navigate] = useLocation();
  const useServerLowStock = propLowVariantIds === undefined;
  const lowStockQ = trpc.inventory.lowStock.useQuery(
    branchId != null ? { branchId } : undefined,
    { enabled: useServerLowStock, staleTime: 30_000 },
  );

  const lowVariantIds = useServerLowStock
    ? (lowStockQ.data?.lowVariantIds ?? [])
    : propLowVariantIds;
  const lowCount = useServerLowStock
    ? (lowStockQ.data?.lowCount ?? 0)
    : (propLowCount ?? 0);
  const outOfStockCount = useServerLowStock
    ? (lowStockQ.data?.outOfStockCount ?? 0)
    : (propOutOfStockCount ?? 0);

  if (lowCount === 0 && outOfStockCount === 0) return null;

  const totalProblematic = Math.max(lowVariantIds.length, lowCount, outOfStockCount);

  const handleCreateReorder = (unassigned: boolean) => {
    if (lowVariantIds.length === 0) return;
    const modeParam = unassigned ? "&mode=unassigned_sourcing" : "";
    try {
      const key = `po_reorder_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
      sessionStorage.setItem(key, JSON.stringify(lowVariantIds));
      navigate(`/purchases/new?prefillKey=${encodeURIComponent(key)}&autoReason=low_stock${modeParam}`);
    } catch {
      // fallback
      navigate(`/purchases/new?items=${lowVariantIds.slice(0, 50).join(",")}${modeParam}`);
    }
  };

  return (
    <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--sem-warn)]/35 bg-[var(--sem-warn-bg)]/25 px-3 py-1.5 text-xs">
      <div className="flex min-w-0 items-center gap-2">
        <AlertTriangle aria-hidden className="size-4 shrink-0 text-[var(--sem-warn)]" />
        <span className="font-semibold text-foreground">
          نواقص المخزون: {totalProblematic} صنف بحاجة للتأمين
        </span>
        <span className="hidden text-muted-foreground sm:inline">
          ({outOfStockCount > 0 ? `${outOfStockCount} نافد` : ""}
          {outOfStockCount > 0 && lowCount > 0 ? " · " : ""}
          {lowCount > 0 ? `${lowCount} تحت الحد الأدنى` : ""})
        </span>
      </div>

      {canManagePurchases && (
        <div className="flex flex-wrap items-center gap-1.5">
          <Button
            size="sm"
            className="h-7 gap-1 px-2.5 text-xs font-medium bg-[var(--sem-warn)] hover:bg-[var(--sem-warn)]/90 text-background"
            onClick={() => handleCreateReorder(true)}
          >
            <ClipboardList aria-hidden className="size-3.5" />
            طلب تأمين النواقص
          </Button>

          <Button
            size="sm"
            variant="outline"
            className="h-7 gap-1 px-2.5 text-xs font-medium border-[var(--sem-warn)]/50 hover:bg-[var(--sem-warn-bg)]/50"
            onClick={() => handleCreateReorder(false)}
          >
            <ShoppingCart aria-hidden className="size-3.5" />
            أمر شراء مباشر
          </Button>
        </div>
      )}
    </div>
  );
}
