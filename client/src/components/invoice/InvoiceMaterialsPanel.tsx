import { useMemo } from "react";
import type { ColumnDef } from "@tanstack/react-table";
import { Layers, TriangleAlert } from "lucide-react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { DataTable } from "@/components/data-table/DataTable";
import { CopyInline } from "@/components/CopyButton";
import { D, fmt, formatQuantity } from "@/lib/money";
import {
  canSeeCostClient,
  type CostVisibilityClientUser,
} from "@shared/workOrderInvoiceContract";
import { cmpMoney, type InvoiceDetailData } from "./InvoiceDetailComponents";

type ServiceMaterialRow = NonNullable<InvoiceDetailData["serviceMaterials"]>[number] & {
  unitCost?: string;
  lineCost?: string;
};

export interface InvoiceMaterialsPanelProps {
  inv: InvoiceDetailData;
  user: CostVisibilityClientUser | null | undefined;
  compact?: boolean;
}

export function InvoiceMaterialsPanel({
  inv,
  user,
  compact = false,
}: InvoiceMaterialsPanelProps) {
  const showCost = canSeeCostClient(user);
  const materials = (inv.serviceMaterials ?? []) as ServiceMaterialRow[];
  const isWorkOrderInvoice =
    inv.sourceType === "WORKORDER" || inv.workOrder != null || inv.workOrderId != null;

  const totalMaterialsCost = useMemo(
    () =>
      materials
        .reduce((acc, m) => acc.plus(D(m.lineCost ?? 0)), D(0))
        .toFixed(2),
    [materials],
  );

  const columns = useMemo<ColumnDef<ServiceMaterialRow, unknown>[]>(() => {
    const baseCols: ColumnDef<ServiceMaterialRow, unknown>[] = [
      {
        id: "material",
        header: "المادة الخام / المستهلك",
        accessorFn: (m) =>
          [m.productName, m.variantName, m.sku].filter(Boolean).join(" — "),
        meta: { width: "wide", wrap: true },
        footer: showCost ? "إجمالي تكلفة المواد" : undefined,
        cell: ({ row }) => {
          const m = row.original;
          return (
            <div className="flex flex-col">
              <span className="font-semibold text-foreground">
                {m.productName}
                {m.variantName ? (
                  <span className="text-muted-foreground font-normal">
                    {" "}
                    — {m.variantName}
                  </span>
                ) : null}
              </span>
              {m.sku && (
                <span className="text-xs font-mono text-muted-foreground" dir="ltr">
                  {m.sku}
                </span>
              )}
            </div>
          );
        },
      },
      {
        id: "unitName",
        header: "الوحدة",
        accessorFn: (m) => m.unitName ?? "وحدة",
        cell: ({ row }) => (
          <span className="text-muted-foreground">
            {row.original.unitName ?? "وحدة"}
          </span>
        ),
      },
      {
        id: "baseQuantity",
        header: "الكمية المصروفة",
        accessorFn: (m) => formatQuantity(m.baseQuantity),
        meta: { kind: "number", align: "center" },
        cell: ({ row }) => (
          <span className="font-mono font-semibold tabular-nums" dir="ltr">
            {formatQuantity(row.original.baseQuantity)}
          </span>
        ),
      },
    ];

    if (!showCost) return baseCols;

    return [
      ...baseCols,
      {
        id: "unitCost",
        header: "تكلفة الوحدة",
        accessorFn: (m) => (m.unitCost != null ? fmt(m.unitCost) : "—"),
        meta: { kind: "money" },
        sortingFn: (a, b) => cmpMoney(a.original.unitCost, b.original.unitCost),
        cell: ({ row }) =>
          row.original.unitCost != null ? (
            <CopyInline
              value={row.original.unitCost}
              display={fmt(row.original.unitCost)}
            />
          ) : (
            <span className="text-muted-foreground">—</span>
          ),
      },
      {
        id: "lineCost",
        header: "إجمالي التكلفة",
        accessorFn: (m) => (m.lineCost != null ? fmt(m.lineCost) : "—"),
        meta: { kind: "money" },
        sortingFn: (a, b) => cmpMoney(a.original.lineCost, b.original.lineCost),
        footer: fmt(totalMaterialsCost),
        cell: ({ row }) =>
          row.original.lineCost != null ? (
            <CopyInline
              value={row.original.lineCost}
              display={fmt(row.original.lineCost)}
            />
          ) : (
            <span className="text-muted-foreground">—</span>
          ),
      },
    ];
  }, [showCost, totalMaterialsCost]);

  if (materials.length === 0 && !isWorkOrderInvoice) return null;

  return (
    <Card>
      <CardHeader className={compact ? "p-3 pb-2" : "pb-3"}>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <CardTitle className="text-sm font-bold flex items-center gap-1.5">
            <Layers aria-hidden className="size-4 text-primary" />
            <span>المواد الخام والمستهلكات المخصومة ({materials.length})</span>
          </CardTitle>
          {showCost && inv.historicalCostStatus === "UNATTESTED_ZERO_COST" && (
            <Badge variant="outline" className="gap-1 text-xs border-destructive/40 text-destructive">
              <TriangleAlert aria-hidden className="size-3.5" />
              <span>تكلفة مواد غير مُسجّلة تاريخياً</span>
            </Badge>
          )}
        </div>
      </CardHeader>
      <CardContent className="p-0">
        {materials.length > 0 ? (
          <DataTable<ServiceMaterialRow>
            embedded
            searchable={false}
            bounded={false}
            pageSize={Infinity}
            columns={columns}
            data={materials}
            emptyText="لا توجد مواد خام مسجلة."
          />
        ) : (
          <div className="p-3 text-xs text-muted-foreground bg-muted/20 border-t">
            لم تُسجّل خامات أو مستهلكات مخزنية مخصومة على أمر الشغل المرتبط بهذه الفاتورة.
          </div>
        )}
      </CardContent>
    </Card>
  );
}
