/**
 * StoreDashboard — لوحة المتجر (hPanel، تبويب افتراضي): نظرة موحّدة (Single Pane of Glass)
 * على حالة الطلبات + أحدث الطلبات + مؤشّرات سريعة. يغذّيها نفس نقاط storeAdmin القائمة.
 */
import { ChevronLeft, ClipboardList, Image as ImageIcon, PackageCheck, ShoppingBag, Truck } from "lucide-react";
import { Link } from "wouter";
import { trpc } from "@/lib/trpc";
import { fmtInt } from "@/lib/money";
import { StatCard } from "@/components/StatCard";
import { PageHeader } from "@/components/PageHeader";
import { OrderLifecycleStatus } from "@/components/store-admin/OrderLifecycleStatus";

export default function StoreDashboard() {
  const countsQ = trpc.storeAdmin.orders.counts.useQuery();
  const recentQ = trpc.storeAdmin.orders.list.useQuery({ status: null, limit: 6 });
  const bannersQ = trpc.storeAdmin.banners.list.useQuery();

  const counts = countsQ.data ?? {};
  const recent = recentQ.data ?? [];
  const activeBanners = (bannersQ.data ?? []).filter((b) => b.isActive).length;
  const totalOrders = Object.values(counts).reduce((s, n) => s + n, 0);
  const openOrders = (counts.PENDING ?? 0) + (counts.CONFIRMED ?? 0) + (counts.PROCESSING ?? 0);

  return (
    <div className="space-y-4">
      <PageHeader title="لوحة المتجر" description="ملخص الطلبات وحالة التنفيذ وأحدث العمليات." icon={<ShoppingBag aria-hidden className="size-5" />} />

      <div className="grid grid-cols-2 gap-3 md:grid-cols-3 lg:grid-cols-5">
        <StatCard label="إجمالي الطلبات" value={totalOrders} icon={ShoppingBag} />
        <StatCard label="طلبات مفتوحة" value={openOrders} icon={ClipboardList} tone="warning" />
        <StatCard label="مع المندوب" value={counts.SHIPPED ?? 0} icon={Truck} tone="info" />
        <StatCard label="سُلّم" value={counts.DELIVERED ?? 0} icon={PackageCheck} tone="positive" />
        <StatCard label="بنرات فعّالة" value={activeBanners} icon={ImageIcon} />
      </div>

      <div className="rounded-2xl border border-border bg-card p-4">
        <h3 className="mb-3 text-sm font-bold text-muted-foreground">أحدث الطلبات</h3>
        {recent.length === 0 ? (
          <p className="py-8 text-center text-sm text-muted-foreground">لا توجد طلبات بعد</p>
        ) : (
          <div className="divide-y divide-border">
            {recent.map((o) => (
              <Link
                key={o.id}
                href={`/store-admin?tab=orders&search=${encodeURIComponent(o.orderNumber)}`}
                className="flex items-center justify-between gap-3 rounded-lg px-2 py-2.5 text-sm transition-colors hover:bg-muted/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <div className="min-w-0">
                  <span className="font-bold tracking-wider" dir="ltr">{o.orderNumber}</span>
                  <span className="mr-2 text-muted-foreground">{o.customerName ?? "—"}</span>
                </div>
                <div className="flex items-center gap-3">
                  <span className="tabular-nums font-bold" dir="ltr">{fmtInt(o.total)} د.ع</span>
                  <OrderLifecycleStatus status={o.status} lifecycle={o.lifecycle} showLatestMovement />
                  <ChevronLeft aria-hidden className="size-4 shrink-0 text-muted-foreground" />
                </div>
              </Link>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
