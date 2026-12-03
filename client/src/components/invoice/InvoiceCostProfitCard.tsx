import { useState } from "react";
import { CheckCircle2, HeartHandshake, ShieldCheck, TrendingUp, TriangleAlert } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { D, fmt } from "@/lib/money";
import {
  canSeeCostClient,
  type CostVisibilityClientUser,
} from "@shared/workOrderInvoiceContract";
import type { InvoiceDetailData } from "./InvoiceDetailComponents";
import { HistoricalCostAttestationDialog } from "./HistoricalCostAttestationDialog";

export interface InvoiceCostProfitCardProps {
  inv: InvoiceDetailData;
  user: CostVisibilityClientUser | null | undefined;
  compact?: boolean;
}

export function InvoiceCostProfitCard({
  inv,
  user,
  compact = false,
}: InvoiceCostProfitCardProps) {
  const [attestOpen, setAttestOpen] = useState(false);
  if (!canSeeCostClient(user) || !inv.costSummary) return null;

  const cs = inv.costSummary;
  const profitPositive = D(cs.grossProfit).gte(0);
  const unattested = inv.historicalCostStatus === "UNATTESTED_ZERO_COST";
  const attested = inv.historicalCostStatus === "ATTESTED";
  const sadaqah = inv.sadaqahAllocation;
  const canAttest =
    unattested &&
    Boolean(inv.workOrder?.id) &&
    (user?.isOwner === true || user?.role === "admin");

  return (
    <Card className="border-border bg-card">
      <CardHeader className={compact ? "p-3 pb-2" : "pb-2.5"}>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <CardTitle className="text-sm font-bold flex items-center gap-1.5">
            <TrendingUp aria-hidden className="size-4 text-primary" />
            <span>ملخص التكلفة ومجمل الربح</span>
          </CardTitle>
          <div className="flex flex-wrap items-center gap-1.5">
            {unattested ? (
              <Badge variant="outline" className="gap-1 text-xs border-destructive/40 text-destructive">
                <TriangleAlert aria-hidden className="size-3.5" />
                <span>تكلفة مواد غير مُوثّقة تاريخياً</span>
              </Badge>
            ) : attested ? (
              <Badge variant="secondary" className="gap-1 text-xs">
                <CheckCircle2 aria-hidden className="size-3.5 text-primary" />
                <span>تكلفة موثّقة</span>
              </Badge>
            ) : null}
            {canAttest && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-7 gap-1 px-2.5 text-xs border-primary/40 text-primary"
                onClick={() => setAttestOpen(true)}
              >
                <ShieldCheck aria-hidden className="size-3.5" />
                <span>توثيق التكلفة الفعلية</span>
              </Button>
            )}
          </div>
        </div>
      </CardHeader>
      <CardContent className={compact ? "p-3 pt-0 space-y-2.5" : "space-y-3"}>
        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-2 text-xs">
          <div className="rounded-lg border bg-muted/20 p-2.5">
            <div className="text-muted-foreground">صافي البيع</div>
            <div className="font-bold text-sm tabular-nums mt-0.5" dir="ltr">
              {fmt(cs.netSale)} د.ع
            </div>
          </div>
          <div className="rounded-lg border bg-muted/20 p-2.5">
            <div className="text-muted-foreground">تكلفة البضاعة</div>
            <div className="font-bold text-sm tabular-nums mt-0.5" dir="ltr">
              {fmt(cs.goodsCost)} د.ع
            </div>
          </div>
          <div className="rounded-lg border bg-muted/20 p-2.5">
            <div className="text-muted-foreground">تكلفة المواد والمستهلكات</div>
            <div className="font-bold text-sm tabular-nums mt-0.5" dir="ltr">
              {fmt(cs.materialsCost)} د.ع
            </div>
          </div>
          <div className="rounded-lg border bg-muted/20 p-2.5">
            <div className="text-muted-foreground">إجمالي التكلفة (COGS)</div>
            <div className="font-bold text-sm tabular-nums mt-0.5" dir="ltr">
              {fmt(cs.costTotal)} د.ع
            </div>
          </div>
          <div className="col-span-2 sm:col-span-1 rounded-lg border bg-muted/30 p-2.5">
            <div className="text-muted-foreground">مجمل الربح والهامش</div>
            <div
              className={`font-bold text-sm tabular-nums mt-0.5 ${
                profitPositive ? "text-money-positive" : "text-money-negative"
              }`}
              dir="ltr"
            >
              {fmt(cs.grossProfit)} د.ع ({cs.marginPercent}%)
            </div>
          </div>
        </div>

        {sadaqah && (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border bg-muted/15 px-3 py-2 text-xs">
            <span className="inline-flex items-center gap-1.5 font-semibold text-muted-foreground">
              <HeartHandshake aria-hidden className="size-3.5 text-primary" />
              <span>استقطاع الصدقة الجارية ({sadaqah.accrualMonth})</span>
            </span>
            <div className="flex flex-wrap items-center gap-3 tabular-nums" dir="ltr">
              <span>
                الربح المحسوب: <strong>{fmt(sadaqah.realizedProfit)}</strong> د.ع
              </span>
              <span className="text-primary font-bold">
                الصدقة: {fmt(sadaqah.allocatedAmount)} د.ع
              </span>
            </div>
          </div>
        )}

        {canAttest && inv.workOrder && (
          <HistoricalCostAttestationDialog
            open={attestOpen}
            onOpenChange={setAttestOpen}
            invoiceId={inv.id}
            invoiceNumber={inv.invoiceNumber}
            workOrderId={inv.workOrder.id}
            workOrderNumber={inv.workOrder.orderNumber}
            branchId={inv.branchId}
          />
        )}
      </CardContent>
    </Card>
  );
}
