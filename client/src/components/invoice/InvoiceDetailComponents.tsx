import type { ReactNode } from "react";
import { Link } from "wouter";
import type { ColumnDef } from "@tanstack/react-table";
import { Gift, Paperclip } from "lucide-react";
import { CopyInline } from "@/components/CopyButton";
import { fmtDate, fmtDateTime, toDate, type DateInput } from "@/lib/date";
import { D, fmt, formatQuantity } from "@/lib/money";
import { paymentMethodLabel } from "@/lib/paymentMethod";
import { returnMethodLabel } from "@/lib/returnMethodLabel";
import { CardBrandLogos } from "@/components/ui/CardBrandLogos";
import { cn } from "@/lib/utils";
import type { RouterOutputs } from "@/lib/trpc";
import { variantDescriptor, variantDisplayName } from "@shared/variantDisplay";
import { sanitizeAttachmentHref } from "@shared/attachmentUrl";
import type { WorkOrderInvoiceSpecSnapshot } from "@shared/workOrderInvoiceContract";

export type InvoiceDetailData = NonNullable<RouterOutputs["sales"]["get"]>;
export type InvoiceReturnRow = NonNullable<InvoiceDetailData["returns"]>[number];
export type InvoiceItemRow = InvoiceDetailData["items"][number];
export type InvoicePaymentRow = NonNullable<InvoiceDetailData["payments"]>[number];

export const PAY_STATUS: Record<string, string> = {
  COMPLETED: "مكتملة",
  PENDING: "معلّقة",
  FAILED: "فاشلة",
  CANCELLED: "ملغاة",
};

export const cmpMoney = (a: string | number | null | undefined, b: string | number | null | undefined) =>
  D(a ?? 0).cmp(D(b ?? 0));

export const cmpTime = (a: DateInput, b: DateInput) => {
  const ta = toDate(a)?.getTime() ?? -Infinity;
  const tb = toDate(b)?.getTime() ?? -Infinity;
  return ta === tb ? 0 : ta < tb ? -1 : 1;
};

function formatCashSourceCell(row: {
  cashBucket?: string | null;
  shiftId?: number | null;
  shiftUserName?: string | null;
}): string {
  if (row.cashBucket === "TREASURY") return "خزينة الفرع";
  if (row.shiftId != null) {
    return `وردية #${row.shiftId}${row.shiftUserName ? ` — ${row.shiftUserName}` : ""}`;
  }
  if (row.cashBucket === "DRAWER") return "درج الوردية";
  return "—";
}

export const invoiceReturnColumns: ColumnDef<InvoiceReturnRow, unknown>[] = [
  {
    id: "returnNumber",
    header: "رقم المرتجع",
    accessorFn: (r) => (r as any).returnNumber ?? `#${r.id}`,
    cell: ({ row }) => (
      <span className="font-mono font-bold text-foreground">
        {(row.original as any).returnNumber ?? `#${row.original.id}`}
      </span>
    ),
  },
  {
    id: "createdAt",
    header: "التاريخ",
    accessorFn: (r) => fmtDateTime(r.createdAt),
    meta: { kind: "datetime" },
    sortingFn: (a, b) => cmpTime(a.original.createdAt, b.original.createdAt),
    cell: ({ row }) => fmtDateTime(row.original.createdAt),
  },
  {
    id: "performedBy",
    header: "منفّذ المرتجع",
    accessorFn: (r) => r.performedByName ?? "غير موثّق",
    meta: { kind: "actor" },
    cell: ({ row }) => row.original.performedByName ?? "غير موثّق",
  },
  {
    id: "method",
    header: "طريقة الاسترداد",
    accessorFn: (r) => returnMethodLabel(r.method),
    cell: ({ row }) => {
      const m = (row.original as any).method;
      return (
        <span className="inline-flex items-center gap-1.5 text-xs">
          {m === "CARD" && <CardBrandLogos size="xs" />}
          <span>{returnMethodLabel(m)}</span>
        </span>
      );
    },
  },
  {
    id: "amount",
    header: "قيمة المرتجع",
    accessorFn: (r) => fmt(D(r.amount).abs().toString()),
    meta: { kind: "money" },
    sortingFn: (a, b) => D(a.original.amount).abs().cmp(D(b.original.amount).abs()),
    cell: ({ row }) => (
      <span className="font-bold text-destructive font-mono">
        {row.original.amountSource === "LEDGER_ONLY" ? "قيمة القيد: " : ""}{fmt(D(row.original.amount).abs().toString())} د.ع
      </span>
    ),
  },
  {
    id: "payoutAmount",
    header: "المصروف للزبون",
    accessorFn: (r) => r.payoutAmount == null ? "—" : fmt(r.payoutAmount),
    cell: ({ row }) => row.original.payoutAmount == null ? "—" : `${fmt(row.original.payoutAmount)} د.ع`,
  },
  {
    id: "cashSource",
    header: "مصدر الصرف",
    accessorFn: (r) => formatCashSourceCell(r as { cashBucket?: string | null; shiftId?: number | null; shiftUserName?: string | null }),
    cell: ({ row }) => (
      <span className="text-xs font-medium text-foreground">
        {formatCashSourceCell(row.original as { cashBucket?: string | null; shiftId?: number | null; shiftUserName?: string | null })}
      </span>
    ),
  },
  {
    id: "items",
    header: "الأصناف المسترجعة",
    cell: ({ row }) => {
      const items = (row.original as any).items;
      if (!items || items.length === 0) return <span className="text-muted-foreground">—</span>;
      return (
        <span className="text-xs text-muted-foreground">
          {items.map((i: any) => `${i.name || "صنف"} (${formatQuantity(i.quantity)})`).join("، ")}
        </span>
      );
    },
  },
];

export function invoiceItemColumns(subtotal: string): ColumnDef<InvoiceItemRow, unknown>[] {
  return [
    {
      id: "product",
      header: "المنتج",
      accessorFn: (it) =>
        variantDisplayName({
          productName: it.productName ?? "—",
          variantName: it.variantName,
          color: it.color,
          size: it.size,
          variantKind: it.variantKind,
          sku: it.sku,
        }),
      meta: { width: "wide", wrap: true },
      footer: "مجموع البنود",
      cell: ({ row }) => {
        const it = row.original;
        const spec = (it as { specSnapshotJson?: WorkOrderInvoiceSpecSnapshot | null }).specSnapshotJson;
        const hasSnapshotTitle = Boolean((it as { itemNameSnapshot?: string | null }).itemNameSnapshot?.trim());
        const desc = hasSnapshotTitle
          ? ""
          : variantDescriptor({
              productName: it.productName ?? "—",
              variantName: it.variantName,
              color: it.color,
              size: it.size,
              variantKind: it.variantKind,
              sku: it.sku,
            });
        const specSummary = spec
          ? [
              spec.dimensionsLabel ? `المقاس: ${spec.dimensionsLabel}` : null,
              spec.mediaName ? `الخامة: ${spec.mediaName}` : null,
              spec.finishingLabels?.length ? spec.finishingLabels.join("، ") : null,
            ]
              .filter(Boolean)
              .join(" · ")
          : "";
        return (
          <div className="flex flex-col">
            <span className="font-semibold text-foreground">
              {it.productName ?? "—"}
              {desc ? <span className="text-muted-foreground font-normal"> — {desc}</span> : null}{" "}
              {it.isGift && (
                <span className="badge-status-active inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-2xs font-extrabold">
                  <Gift aria-hidden className="size-3" /> هدية
                </span>
              )}
            </span>
            {specSummary ? (
              <span className="text-xs text-muted-foreground">{specSummary}</span>
            ) : null}
            {it.sku && <span className="text-xs text-muted-foreground font-mono" dir="ltr">{it.sku}</span>}
          </div>
        );
      },
    },
    {
      id: "unit",
      header: "الوحدة",
      accessorFn: (it) => it.unitName ?? "—",
      cell: ({ row }) => <span className="text-muted-foreground">{row.original.unitName ?? "—"}</span>,
    },
    {
      id: "quantity",
      header: "الكمية",
      accessorFn: (it) => formatQuantity(it.quantity),
      meta: { kind: "number", align: "center" },
      cell: ({ row }) => formatQuantity(row.original.quantity),
    },
    {
      id: "unitPrice",
      header: "سعر الوحدة",
      accessorFn: (it) => fmt(it.unitPrice),
      meta: { kind: "money" },
      sortingFn: (a, b) => cmpMoney(a.original.unitPrice, b.original.unitPrice),
      cell: ({ row }) => <CopyInline value={row.original.unitPrice} display={fmt(row.original.unitPrice)} />,
    },
    {
      id: "total",
      header: "إجمالي السطر",
      accessorFn: (it) => fmt(it.total),
      meta: { kind: "money" },
      sortingFn: (a, b) => cmpMoney(a.original.total, b.original.total),
      footer: fmt(subtotal),
      cell: ({ row }) => <CopyInline value={row.original.total} display={fmt(row.original.total)} />,
    },
    {
      id: "returned",
      header: "مرتجع",
      accessorFn: (it) => `${formatQuantity(it.returnedBaseQuantity)}/${formatQuantity(it.baseQuantity)}`,
      meta: { kind: "number", align: "center" },
      cell: ({ row }) => {
        const it = row.original;
        const returned = Number(it.returnedBaseQuantity) > 0;
        return (
          <span className={`text-xs ${returned ? "text-[var(--sem-warn)] font-medium" : "text-muted-foreground"}`}>
            {formatQuantity(it.returnedBaseQuantity)}/{formatQuantity(it.baseQuantity)}
          </span>
        );
      },
    },
  ];
}

export function invoicePaymentColumns(canOpenVouchers: boolean): ColumnDef<InvoicePaymentRow, unknown>[] {
  return [
    {
      id: "createdAt",
      header: "التاريخ",
      accessorFn: (p) => fmtDateTime(p.createdAt),
      meta: { kind: "datetime" },
      sortingFn: (a, b) => cmpTime(a.original.createdAt, b.original.createdAt),
      cell: ({ row }) => fmtDateTime(row.original.createdAt),
    },
    {
      id: "direction",
      header: "الاتجاه",
      accessorFn: (p) => (p.direction === "IN" ? "وارد" : "صادر"),
      meta: { kind: "status" },
      cell: ({ row }) => (
        <span
          className={cn(
            "inline-flex rounded-full px-2 py-0.5 text-xs font-medium",
            row.original.direction === "IN"
              ? "bg-[var(--sem-pos-bg)] text-[var(--sem-pos)]"
              : "bg-[var(--sem-neg-bg)] text-[var(--sem-neg)]",
          )}
        >
          {row.original.direction === "IN" ? "وارد" : "صادر"}
        </span>
      ),
    },
    {
      id: "paymentMethod",
      header: "الطريقة",
      accessorFn: (p) => paymentMethodLabel(p.paymentMethod),
      cell: ({ row }) => (
        <span className="inline-flex items-center gap-1.5">
          {row.original.paymentMethod === "CARD" && <CardBrandLogos size="xs" />}
          <span>{paymentMethodLabel(row.original.paymentMethod)}</span>
        </span>
      ),
    },
    {
      id: "cashSource",
      header: "مصدر القبض / الصرف",
      accessorFn: (p) => formatCashSourceCell(p as { cashBucket?: string | null; shiftId?: number | null; shiftUserName?: string | null }),
      cell: ({ row }) => (
        <span className="text-xs font-medium text-foreground">
          {formatCashSourceCell(row.original as { cashBucket?: string | null; shiftId?: number | null; shiftUserName?: string | null })}
        </span>
      ),
    },
    {
      id: "amount",
      header: "المبلغ",
      accessorFn: (p) => fmt(p.amount),
      meta: { kind: "money" },
      sortingFn: (a, b) => cmpMoney(a.original.amount, b.original.amount),
      cell: ({ row }) => <CopyInline value={row.original.amount} display={fmt(row.original.amount)} />,
    },
    {
      id: "status",
      header: "الحالة",
      accessorFn: (p) => PAY_STATUS[p.status] ?? p.status,
      meta: { kind: "status" },
      cell: ({ row }) => <span className="text-xs text-muted-foreground">{PAY_STATUS[row.original.status] ?? row.original.status}</span>,
    },
    {
      id: "voucher",
      header: "سند/مرفق",
      accessorFn: (p) => p.voucherNumber ?? (p.attachmentUrl ? "مرفق" : "—"),
      enableSorting: false,
      cell: ({ row }) => {
        const p = row.original;
        return (
          <span className="text-xs">
            {p.voucherNumber &&
              (canOpenVouchers ? (
                <Link
                  href={`/vouchers?q=${encodeURIComponent(p.voucherNumber)}`}
                  className="text-primary hover:underline"
                  title="فتح السند"
                >
                  {p.voucherNumber}
                </Link>
              ) : (
                <span className="text-muted-foreground">{p.voucherNumber}</span>
              ))}
            {(() => {
              const safeHref = sanitizeAttachmentHref(p.attachmentUrl);
              return safeHref ? (
                <a href={safeHref} target="_blank" rel="noopener noreferrer" aria-label="فتح المرفق" title="فتح المُرفق" className="ms-1 inline-block">
                  <Paperclip aria-hidden className="size-3.5 text-[var(--sem-pos)] inline" />
                </a>
              ) : null;
            })()}
            {!p.voucherNumber && !sanitizeAttachmentHref(p.attachmentUrl) && "—"}
          </span>
        );
      },
    },
  ];
}

/** حقل وصفي: عنوان صغير + قيمة (محمي ضد الاقتطاع المالي غير المقصود). */
export function Field({
  label,
  children,
  truncate = false,
}: {
  label: string;
  children: ReactNode;
  truncate?: boolean;
}) {
  return (
    <div className="space-y-0.5 min-w-0">
      <div className="text-xs text-muted-foreground">{label}</div>
      <div className={cn("font-medium", truncate ? "truncate" : "break-words")}>{children}</div>
    </div>
  );
}

/** سطر في لوحة الملخّص المالي: تسمية يميناً + مبلغ يساراً (LTR، محمي قطعاً ضد الاقتطاع، قابل للنسخ). */
export function SummaryRow({
  label,
  value,
  strong,
  tone,
}: {
  label: string;
  value: string;
  strong?: boolean;
  tone?: "amber" | "emerald";
}) {
  return (
    <div className="flex items-center justify-between gap-3 min-w-0 py-0.5">
      <span
        className={cn(
          "text-muted-foreground shrink-0",
          strong && "font-semibold text-foreground",
        )}
      >
        {label}
      </span>
      <span
        dir="ltr"
        className={cn(
          "tabular-nums shrink-0 whitespace-nowrap text-end",
          strong ? "text-base sm:text-lg font-bold" : "text-sm font-medium",
          tone === "amber" && "text-[var(--sem-warn)]",
          tone === "emerald" && "text-[var(--sem-pos)]",
        )}
      >
        <CopyInline
          value={value}
          display={fmt(value)}
          mono={false}
          truncate={false}
        />
      </span>
    </div>
  );
}
