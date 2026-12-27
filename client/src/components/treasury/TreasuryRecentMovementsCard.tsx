import type { ColumnDef } from "@tanstack/react-table";
import { Building2, X } from "lucide-react";
import { ACTION_LABELS } from "@shared/actionLabels";
import { DataTable } from "@/components/data-table/DataTable";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";

export function TreasuryRecentMovementsCard<TRow>({
  branchLabel,
  movFrom,
  movTo,
  setMovFrom,
  setMovTo,
  movExporting,
  onExport,
  rows,
  columns,
  loading,
  pageSize,
  movPage,
  setMovPage,
  hasMore,
}: {
  branchLabel?: string;
  movFrom: string;
  movTo: string;
  setMovFrom: (val: string) => void;
  setMovTo: (val: string) => void;
  movExporting: boolean;
  onExport: () => void;
  rows: TRow[];
  columns: ColumnDef<TRow, unknown>[];
  loading: boolean;
  pageSize: number;
  movPage: number;
  setMovPage: (updater: (prev: number) => number) => void;
  hasMore: boolean;
}) {
  return (
    <Card className="p-4 lg:col-span-8">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-semibold">آخر الحركات النقدية</h3>
        <span className="text-xs text-muted-foreground">
          <Building2 className="inline h-3 w-3" aria-hidden /> {branchLabel || "كل الفروع المرئيّة"}
        </span>
      </div>
      <div className="flex flex-wrap items-end gap-2">
        <div className="flex flex-col gap-1">
          <label htmlFor="treasury-mov-from" className="text-2xs text-muted-foreground">من تاريخ</label>
          <Input
            id="treasury-mov-from"
            aria-label="من تاريخ"
            type="date"
            dir="ltr"
            className="h-8 w-36"
            value={movFrom}
            onChange={(e) => {
              const v = e.target.value;
              setMovFrom(v);
              if (v && movTo && v > movTo) setMovTo(v);
            }}
          />
        </div>
        <div className="flex flex-col gap-1">
          <label htmlFor="treasury-mov-to" className="text-2xs text-muted-foreground">إلى تاريخ</label>
          <Input
            id="treasury-mov-to"
            aria-label="إلى تاريخ"
            type="date"
            dir="ltr"
            className="h-8 w-36"
            value={movTo}
            onChange={(e) => {
              const v = e.target.value;
              setMovTo(v);
              if (v && movFrom && v < movFrom) setMovFrom(v);
            }}
          />
        </div>
        {(movFrom || movTo) && (
          <Button
            variant="ghost"
            size="sm"
            className="gap-1"
            onClick={() => {
              setMovFrom("");
              setMovTo("");
            }}
          >
            <X className="h-3 w-3" aria-hidden />
            مسح المدى
          </Button>
        )}
        <Button
          variant="outline"
          size="sm"
          className="mr-auto"
          disabled={movExporting || !rows.length}
          onClick={onExport}
        >
          {movExporting ? ACTION_LABELS.exporting : "تصدير Excel"}
        </Button>
      </div>
      <DataTable
        data={rows}
        columns={columns}
        loading={loading}
        emptyText="لا حركات بعد."
        searchable={false}
        pageSize={pageSize}
      />
      <div className="flex items-center justify-between text-xs text-muted-foreground">
        <span dir="ltr" className="tabular-nums">
          {movPage * pageSize + 1}–{movPage * pageSize + rows.length}
        </span>
        <div className="flex gap-2">
          <Button
            variant="outline"
            size="sm"
            disabled={movPage === 0}
            onClick={() => setMovPage((p) => Math.max(0, p - 1))}
          >
            السابق
          </Button>
          <Button
            variant="outline"
            size="sm"
            disabled={!hasMore}
            onClick={() => setMovPage((p) => p + 1)}
          >
            التالي
          </Button>
        </div>
      </div>
    </Card>
  );
}
