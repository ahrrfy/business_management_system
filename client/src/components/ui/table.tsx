import * as React from "react";

import { cn } from "@/lib/utils";
import { TableColumnVisibility } from "@/components/table/TableColumnVisibility";

interface TableProps extends React.ComponentProps<"table"> {
  /** تفعيل شبكة الحدود العمودية الكاملة (Full-Bordered Grid Table) */
  grid?: boolean;
}

function Table({ className, grid = false, ...props }: TableProps) {
  const containerRef = React.useRef<HTMLDivElement>(null);
  return (
    <div className="space-y-2">
      <TableColumnVisibility containerRef={containerRef} suppressIfInsideManagedTable />
      <div
        ref={containerRef}
        data-slot="table-container"
        data-grid={grid || undefined}
        className={cn(
          "relative w-full overflow-x-auto",
          grid && "rounded-xl border border-border/80 shadow-2xs dark:shadow-none"
        )}
      >
        <table
          data-slot="table"
          className={cn(
            "w-max min-w-full caption-bottom border-separate border-spacing-0 text-sm",
            grid && "[&_th:not(:last-child)]:border-e [&_th:not(:last-child)]:border-border/70 [&_td:not(:last-child)]:border-e [&_td:not(:last-child)]:border-border/45",
            className
          )}
          {...props}
        />
      </div>
    </div>
  );
}

function TableHeader({ className, ...props }: React.ComponentProps<"thead">) {
  return (
    <thead
      data-slot="table-header"
      className={cn("[&_tr]:border-b", className)}
      {...props}
    />
  );
}

function TableBody({ className, ...props }: React.ComponentProps<"tbody">) {
  return (
    <tbody
      data-slot="table-body"
      className={cn("[&_tr:last-child]:border-0", className)}
      {...props}
    />
  );
}

function TableFooter({ className, ...props }: React.ComponentProps<"tfoot">) {
  return (
    <tfoot
      data-slot="table-footer"
      className={cn(
        "bg-muted/50 border-t font-medium [&>tr]:last:border-b-0",
        className
      )}
      {...props}
    />
  );
}

function TableRow({ className, ...props }: React.ComponentProps<"tr">) {
  return (
    <tr
      data-slot="table-row"
      className={cn(
        "odd:bg-background even:bg-muted/18 hover:bg-[#007aff]/[0.05] dark:hover:bg-[#0a84ff]/[0.09] data-[state=selected]:bg-[#007aff]/[0.11] dark:data-[state=selected]:bg-[#0a84ff]/[0.18] border-b transition-colors",
        className
      )}
      {...props}
    />
  );
}

function TableHead({ className, ...props }: React.ComponentProps<"th">) {
  return (
    <th
      data-slot="table-head"
      className={cn(
        "text-foreground h-[var(--ui-table-head)] border-b border-border/80 px-[var(--ui-table-cell-inline)] text-start align-middle text-xs font-bold whitespace-nowrap data-[align=center]:text-center data-[align=end]:text-end [&:has([role=checkbox])]:pe-0 [&>[role=checkbox]]:translate-y-[2px]",
        className
      )}
      {...props}
    />
  );
}

function TableCell({ className, ...props }: React.ComponentProps<"td">) {
  return (
    <td
      data-slot="table-cell"
      className={cn(
        "h-[var(--ui-table-row)] border-b border-border/55 px-[var(--ui-table-cell-inline)] py-1.5 text-start align-middle whitespace-nowrap data-[align=center]:text-center data-[align=end]:text-end data-[kind=number]:tabular-nums data-[kind=money]:tabular-nums data-[wrap=true]:whitespace-normal data-[wrap=true]:[overflow-wrap:anywhere] [&:has([role=checkbox])]:pe-0 [&>[role=checkbox]]:translate-y-[2px]",
        className
      )}
      {...props}
    />
  );
}

function TableCaption({
  className,
  ...props
}: React.ComponentProps<"caption">) {
  return (
    <caption
      data-slot="table-caption"
      className={cn("text-muted-foreground mt-4 text-sm", className)}
      {...props}
    />
  );
}

export {
  Table,
  TableHeader,
  TableBody,
  TableFooter,
  TableHead,
  TableRow,
  TableCell,
  TableCaption,
};
