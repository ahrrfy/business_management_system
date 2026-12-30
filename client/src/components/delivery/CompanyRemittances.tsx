import { useEffect, useState } from "react";
import { Input } from "@/components/ui/input";
import { DataTable } from "@/components/data-table/DataTable";
import type { ColumnDef } from "@tanstack/react-table";
import { DeliveryWorkspaceExport } from "./CompanyWorkspace";
import { moneyCol } from "./companyConsignmentColumns";
import { trpc, type RouterOutputs } from "@/lib/trpc";
import { fmtDateTime } from "@/lib/date";
import { deliveryTotals, fetchAllDeliveryPages } from "@/lib/deliveryWorkspace";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { Printer, RotateCcw, Truck } from "lucide-react";
import Decimal from "decimal.js";
import { D, fmt } from "@/lib/money";
import { notify } from "@/lib/notify";
import { lifecycleActionAllowed } from "@/lib/lifecycleActionPermission";
import {
  printRemittanceReceipt,
  printShopFeeSettlementVoucher,
} from "./printRemittanceReceipt";
type PartyRow = RouterOutputs["delivery"]["listParties"][number];
type RemittanceRow =
  RouterOutputs["delivery"]["remittancesPage"]["rows"][number];
type ShopFeeMovementRow =
  NonNullable<RouterOutputs["delivery"]["remittancesPage"]["shopFeeMovements"]>["rows"][number];

const SHOP_SETTLEMENT_KIND_AR: Record<
  ShopFeeMovementRow["settlementKind"],
  { label: string; cls: string }
> = {
  AUTO_OFFSET: {
    label: "استقطعت مقاصة من ذمة الجهة",
    cls: "border-[var(--sem-pos)]/40 bg-[var(--sem-pos-bg)] text-[var(--sem-pos)]",
  },
  REMITTANCE_OFFSET: {
    label: "استقطعت ضمن سند التوريد",
    cls: "border-[var(--sem-pos)]/40 bg-[var(--sem-pos-bg)] text-[var(--sem-pos)]",
  },
  CASH_PAID: {
    label: "دفعت نقدا بسند صرف",
    cls: "border-primary/40 bg-primary/10 text-primary",
  },
  MIXED: {
    label: "استقطاع + دفع نقدي",
    cls: "border-primary/40 bg-primary/10 text-primary",
  },
  DUE: {
    label: "مستحقة للجهة (سلمت ولم تسو)",
    cls: "border-[var(--sem-warn)]/40 bg-[var(--sem-warn-bg)] text-[var(--sem-warn)]",
  },
  IN_TRANSIT: {
    label: "قيد التوصيل (تستحق عند التسليم)",
    cls: "border-border bg-muted text-muted-foreground",
  },
  CANCELLED_OR_RETURNED: {
    label: "ملغاة / راجعة (بلا استحقاق)",
    cls: "border-border bg-muted/50 text-muted-foreground",
  },
};
export function RemittancesTab({
  party,
  active,
}: {
  party: PartyRow;
  active: boolean;
}) {
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [cursors, setCursors] = useState<Array<number | undefined>>([
    undefined,
  ]);
  const [page, setPage] = useState(0);
  const [shopFeeCursors, setShopFeeCursors] = useState<Array<number | undefined>>([
    undefined,
  ]);
  const [shopFeePage, setShopFeePage] = useState(0);
  const [reverseTarget, setReverseTarget] = useState<RemittanceRow | null>(null);
  const [reverseReason, setReverseReason] = useState("");
  const [reverseProofTarget, setReverseProofTarget] = useState<{
    statementId: number;
    statementNumber: string;
  } | null>(null);
  const [reverseProofReason, setReverseProofReason] = useState("");
  const me = trpc.auth.me.useQuery();
  const utils = trpc.useUtils();
  const canReverseRemittance = lifecycleActionAllowed(
    me.data,
    "delivery.reverseRemittance",
    Boolean(
      me.data &&
        (me.data.isOwner === true ||
          me.data.role === "admin" ||
          me.data.role === "manager"),
    ),
  );
  const canReverseProof = lifecycleActionAllowed(
    me.data,
    "delivery.reverseStatementProof",
    Boolean(
      me.data &&
        (me.data.isOwner === true ||
          me.data.role === "admin" ||
          me.data.role === "manager"),
    ),
  );
  const reverseMut = trpc.delivery.reverseRemittance.useMutation({
    onSuccess: async () => {
      notify.ok("تم عكس سند التوريد وإعادة الإرساليات إلى حالتها السابقة");
      setReverseTarget(null);
      setReverseReason("");
      await Promise.all([
        utils.delivery.invalidate(),
        utils.sales.invalidate(),
        utils.shifts.invalidate(),
      ]);
    },
    onError: (e) => notify.err(e),
  });
  const reverseProofMut = trpc.delivery.reverseStatementProof.useMutation({
    onSuccess: async () => {
      notify.ok("تم عكس إثبات كشف الشركة وتحرير بنوده");
      setReverseProofTarget(null);
      setReverseProofReason("");
      await Promise.all([
        utils.delivery.invalidate(),
        utils.sales.invalidate(),
        utils.shifts.invalidate(),
      ]);
    },
    onError: (e) => notify.err(e),
  });
  useEffect(() => {
    setPage(0);
    setCursors([undefined]);
    setShopFeePage(0);
    setShopFeeCursors([undefined]);
  }, [from, to]);
  const filters = {
    partyId: party.id,
    from: from || undefined,
    to: to || undefined,
    limit: 50,
  };
  const q = trpc.delivery.remittancesPage.useQuery(
    {
      ...filters,
      cursor: cursors[page],
      shopFeeCursor: shopFeeCursors[shopFeePage],
    },
    { enabled: active },
  );
  const shopFees = q.data?.shopFeeMovements;
  const shopFeeColumns: ColumnDef<ShopFeeMovementRow, unknown>[] = [
    {
      id: "consignment",
      header: "الإرسالية / المرجع",
      accessorFn: (m) => m.consignmentNumber,
      meta: { kind: "code" },
      cell: ({ row }) => (
        <div className="font-mono text-xs font-bold" dir="ltr">
          <div>{row.original.consignmentNumber}</div>
          {row.original.referenceNumber && (
            <div className="text-xs font-normal text-muted-foreground">
              {row.original.referenceNumber}
            </div>
          )}
        </div>
      ),
    },
    {
      id: "recipient",
      header: "المستلم",
      accessorFn: (m) => m.recipientName ?? "—",
    },
    {
      id: "date",
      header: "التاريخ",
      accessorFn: (m) =>
        fmtDateTime(
          D(m.feePaid || 0).gt(0)
            ? m.feeSettledAt ?? m.autoOffsetAt ?? m.dispatchedAt
            : m.autoOffsetAt ?? m.feeSettledAt ?? m.dispatchedAt,
        ),
      meta: { kind: "datetime" },
    },
    moneyCol<ShopFeeMovementRow>("fee", "أجرة الجهة (على المكتبة)", (m) => m.deliveryFee),
    {
      id: "settlementKind",
      header: "حالة وطريقة التسوية",
      accessorFn: (m) => SHOP_SETTLEMENT_KIND_AR[m.settlementKind].label,
      cell: ({ row }) => {
        const meta = SHOP_SETTLEMENT_KIND_AR[row.original.settlementKind];
        return (
          <span className={`inline-block rounded border px-2 py-0.5 text-xs font-bold ${meta.cls}`}>
            {meta.label}
          </span>
        );
      },
    },
    {
      id: "reference",
      header: "مرجع السند / الأثر",
      accessorFn: (m) => m.remittanceNumber ?? m.receiptNumber ?? "—",
      cell: ({ row }) => {
        const m = row.original;
        const effectiveOffsetD = Decimal.max(D(m.feeOffset || 0), D(m.autoOffsetAmount || 0));
        const paidD = D(m.feePaid || 0);
        if (effectiveOffsetD.gt(0) && paidD.gt(0)) {
          return (
            <span className="text-xs">
              استقطاع <strong dir="ltr">{fmt(effectiveOffsetD.toFixed(2))}</strong>
              {m.remittanceNumber ? <> (<strong dir="ltr">{m.remittanceNumber}</strong>)</> : null}
              {" + "}صرف <strong dir="ltr">{fmt(paidD.toFixed(2))}</strong>
              {m.receiptNumber ? <> (<strong dir="ltr">{m.receiptNumber}</strong>)</> : null}
            </span>
          );
        }
        if (m.remittanceNumber) {
          return <span className="text-xs">سند توريد: <strong dir="ltr">{m.remittanceNumber}</strong></span>;
        }
        if (m.receiptNumber) {
          return <span className="text-xs">سند صرف: <strong dir="ltr">{m.receiptNumber}</strong></span>;
        }
        if (m.settlementKind === "AUTO_OFFSET" || effectiveOffsetD.gt(0)) {
          return (
            <span className="text-xs">
              خصم <strong dir="ltr">{fmt(effectiveOffsetD.toFixed(2))}</strong> د.ع من ذمة الجهة
              {m.partyBalanceBefore != null && m.partyBalanceAfter != null && (
                <> (<span dir="ltr">{fmt(m.partyBalanceBefore)} → {fmt(m.partyBalanceAfter)}</span>)</>
              )}
            </span>
          );
        }
        if (Number(m.feeDue) > 0) {
          return <span className="text-xs">متبقي للجهة: <strong dir="ltr">{fmt(m.feeDue)}</strong> د.ع</span>;
        }
        return <span className="text-xs text-muted-foreground">—</span>;
      },
    },
    {
      id: "voucher",
      header: "الوصل",
      enableSorting: false,
      cell: ({ row }) => {
        const m = row.original;
        const meta = SHOP_SETTLEMENT_KIND_AR[m.settlementKind];
        const effectiveOffsetD = Decimal.max(D(m.feeOffset || 0), D(m.autoOffsetAmount || 0));
        const paidD = D(m.feePaid || 0);
        const settledTotalD = effectiveOffsetD.plus(paidD);
        if (settledTotalD.lte(0)) {
          return <span className="text-xs text-muted-foreground">بعد التسوية</span>;
        }
        const offsetRef =
          m.remittanceNumber ??
          (effectiveOffsetD.gt(0) ? `OFFSET-${m.consignmentNumber}` : null);
        const voucherRef =
          [offsetRef, m.receiptNumber].filter(Boolean).join(" + ") || null;
        const settledTimestamp = paidD.gt(0)
          ? m.feeSettledAt ?? m.autoOffsetAt ?? m.dispatchedAt
          : m.autoOffsetAt ?? m.feeSettledAt ?? m.dispatchedAt;
        return (
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-8 gap-1 px-2 text-xs"
            onClick={() =>
              printShopFeeSettlementVoucher(party.name, {
                consignmentNumber: m.consignmentNumber,
                referenceNumber: m.referenceNumber,
                recipientName: m.recipientName,
                deliveryFee: m.deliveryFee,
                settledAmount: settledTotalD.toFixed(2),
                offsetAmount: effectiveOffsetD.gt(0) ? effectiveOffsetD.toFixed(2) : null,
                cashPaidAmount: paidD.gt(0) ? paidD.toFixed(2) : null,
                settlementLabel: meta.label,
                voucherReference: voucherRef,
                partyBalanceBefore: m.partyBalanceBefore,
                partyBalanceAfter: m.partyBalanceAfter,
                actorName: m.autoOffsetActorName,
                settledAt: settledTimestamp,
                branchId: m.branchId,
                copy: {
                  kind: "REPRINT",
                  reason: "طباعة سند تسوية أجرة توصيل على المكتبة",
                },
              })
            }
          >
            <Printer aria-hidden className="size-3.5" />
            وصل التسوية
          </Button>
        );
      },
    },
  ];
  const columns: ColumnDef<RemittanceRow, unknown>[] = [
    {
      id: "number",
      header: "رقم التوريد",
      accessorFn: (row) => row.remittanceNumber,
      meta: { kind: "code" },
    },
    {
      id: "statementNumber",
      header: "كشف الشركة",
      accessorFn: (row) =>
        (row as RemittanceRow & { companyStatementNumber?: string | null })
          .companyStatementNumber ?? "—",
      meta: { kind: "code" },
    },
    {
      id: "date",
      header: "التاريخ",
      accessorFn: (row) => fmtDateTime(row.receivedAt),
      meta: { kind: "datetime" },
    },
    moneyCol<RemittanceRow>(
      "settled",
      "إجمالي التسوية",
      (row) => row.collectedTotal,
    ),
    moneyCol<RemittanceRow>(
      "cash",
      "النقد المستلم فعلا",
      (row) => row.cashReceived,
    ),
      moneyCol<RemittanceRow>(
      "fee",
      "أجور واستقطاعات مستقطعة",
      (row) =>
        D(row.feesTotal ?? 0)
          .plus(
            D(
              (row as RemittanceRow & { deductionsTotal?: string | null })
                .deductionsTotal ?? 0,
            ),
          )
          .toFixed(2),
    ),
    moneyCol<RemittanceRow>(
      "net",
      "صافي التوريد المسجل",
      (row) => row.netRemitted,
    ),
    moneyCol<RemittanceRow>(
      "shortfall",
      "عجز بقي عهدة",
      (row) => row.shortfallTotal,
    ),
    {
      id: "receivedBy",
      header: "استلمه",
      accessorFn: (row) => row.receivedByName ?? "—",
      meta: { kind: "actor" },
    },
    {
      id: "status",
      header: "المطابقة",
      accessorFn: (row) =>
        row.isReversed
          ? "معكوس"
          : row.status === "BALANCED"
            ? "مطابق"
            : row.status === "SHORT"
              ? "بعجز"
              : "بزيادة",
      meta: { kind: "status" },
      cell: ({ row }) =>
        row.original.isReversed ? (
          <span className="rounded border border-[var(--sem-danger)]/40 bg-[var(--sem-danger-bg)] px-2 py-0.5 text-xs font-bold text-[var(--sem-danger)]">
            معكوس
          </span>
        ) : (
          <span>
            {row.original.status === "BALANCED"
              ? "مطابق"
              : row.original.status === "SHORT"
                ? "بعجز"
                : "بزيادة"}
          </span>
        ),
    },
    {
      id: "print",
      header: "المستند",
      enableSorting: false,
      cell: ({ row }) => (
        <div className="flex flex-wrap items-center gap-1.5">
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-8 gap-1.5 px-2 text-xs"
            disabled={!row.original.remittanceNumber}
            onClick={() =>
              printRemittanceReceipt(party.name, {
                remittanceNumber: row.original.remittanceNumber,
                companyStatementNumber: (
                  row.original as RemittanceRow & {
                    companyStatementNumber?: string | null;
                  }
                ).companyStatementNumber,
                isReversed: row.original.isReversed,
                collectedTotal: row.original.collectedTotal,
                feesTotal: row.original.feesTotal,
                deductionsTotal: (
                  row.original as RemittanceRow & {
                    deductionsTotal?: string | null;
                  }
                ).deductionsTotal,
                feeTopupPaid: (
                  row.original as RemittanceRow & {
                    feeTopupPaid?: string | null;
                  }
                ).feeTopupPaid,
                netRemitted: row.original.netRemitted,
                shortfallTotal: row.original.shortfallTotal,
                cashReceived: row.original.cashReceived,
                receivedAt: row.original.receivedAt,
                branchId: row.original.branchId,
                shiftId: row.original.shiftId,
                receivedByName: row.original.receivedByName,
                copy: {
                  kind: "REPRINT",
                  reason: "طلب إعادة طباعة من سجل توريدات الشركة",
                },
              })
            }
          >
            <Printer aria-hidden className="size-3.5" />
            إعادة طباعة
          </Button>
          {canReverseRemittance && !row.original.isReversed && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-8 gap-1 px-2 text-xs text-destructive hover:text-destructive"
              onClick={() => {
                setReverseReason("");
                setReverseTarget(row.original);
              }}
            >
              <RotateCcw aria-hidden className="size-3.5" />
              عكس التوريد
            </Button>
          )}
          {canReverseProof &&
            !row.original.isReversed &&
            (row.original as RemittanceRow & { companyStatementId?: number | null }).companyStatementId != null && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-8 gap-1 px-2 text-xs text-destructive hover:text-destructive"
                disabled={reverseProofMut.isPending}
                onClick={() => {
                  const stmtId = Number(
                    (row.original as RemittanceRow & { companyStatementId?: number | null }).companyStatementId,
                  );
                  setReverseProofReason("");
                  setReverseProofTarget({
                    statementId: stmtId,
                    statementNumber: String(row.original.companyStatementNumber ?? stmtId),
                  });
                }}
              >
                <RotateCcw aria-hidden className="size-3.5" />
                عكس إثبات الكشف
              </Button>
            )}
        </div>
      ),
    },
  ];
  const exportColumns = [
    { key: "number", header: "رقم التوريد", text: true },
    { key: "date", header: "التاريخ (توقيت الجهاز)" },
    { key: "settled", header: "إجمالي التسوية", money: true },
    { key: "cash", header: "النقد المستلم فعلا", money: true },
    { key: "fee", header: "الأجور", money: true },
    { key: "net", header: "صافي التوريد المسجل", money: true },
    { key: "shortfall", header: "عجز بقي عهدة", money: true },
    { key: "receivedBy", header: "استلمه" },
  ];
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-3">
        <label className="flex items-center gap-2 text-sm">
          من{" "}
          <Input
            className="w-40"
            type="date"
            value={from}
            onChange={(e) => setFrom(e.target.value)}
          />
        </label>
        <label className="flex items-center gap-2 text-sm">
          إلى{" "}
          <Input
            className="w-40"
            type="date"
            value={to}
            onChange={(e) => setTo(e.target.value)}
          />
        </label>
      </div>
      <DeliveryWorkspaceExport
        ready={q.isSuccess && !q.isFetching}
        title="سجل توريدات الشركة"
        company={party.name}
        branch={
          q.data?.scopedBranchId == null
            ? "جميع الفروع المخولة"
            : `الفرع #${q.data.scopedBranchId}`
        }
        filters={`تاريخ التوريد (UTC) من: ${from || "البداية"} · إلى: ${to || "اليوم"}`}
        columns={exportColumns}
        load={async () =>
          (
            await fetchAllDeliveryPages((cursor) =>
              utils.delivery.remittancesPage.fetch(
                {
                  ...filters,
                  limit: 500,
                  cursor,
                },
                { staleTime: 0 },
              ),
            )
          ).map((row) => ({
            number: row.remittanceNumber,
            date: fmtDateTime(row.receivedAt),
            settled: row.collectedTotal,
            cash: row.cashReceived,
            fee: row.feesTotal,
            net: row.netRemitted,
            shortfall: row.shortfallTotal,
            receivedBy: row.receivedByName ?? "",
          }))
        }
        totals={(rows) => {
          const total = deliveryTotals(rows, [
            "settled",
            "cash",
            "fee",
            "net",
            "shortfall",
          ]);
          return {
            "إجمالي التسوية": total.settled,
            "النقد المستلم فعلا": total.cash,
            الأجور: total.fee,
            "صافي التوريد المسجل": total.net,
            العجز: total.shortfall,
          };
        }}
      />
      <p className="text-xs text-muted-foreground">
        النقد المستلم فعلا مستقل عن إجمالي التسوية وخصم الأجور. التصدير يشمل
        كامل الفترة. فلترة تاريخ التوريد حسب يوم العمل (UTC)، والعرض والتصدير بتوقيت جهازك.
      </p>
      <DataTable<RemittanceRow>
        data={q.data?.rows ?? []}
        columns={columns}
        searchable={false}
        externalFiltersActive={Boolean(from || to)}
        loading={q.isLoading}
        errorState={{
          isError: q.isError,
          message: q.error?.message,
          onRetry: () => void q.refetch(),
        }}
        emptyText="لا توريدات في هذه الفترة"
        serverPagination={{
          page,
          pageSize: 50,
          hasMore: q.data?.hasMore,
          isFetching: q.isFetching,
          onPageChange: (next) => {
            if (next < page) setPage(next);
            else if (q.data?.nextCursor != null) {
              setCursors((current) => [
                ...current.slice(0, next),
                q.data!.nextCursor!,
              ]);
              setPage(next);
            }
          },
        }}
      />

      {/* سجل حركات وتسويات «التوصيل على المكتبة» (استقطاع مقاصة · استقطاع توريد · دفع نقدي · مستحق) */}
      <section className="mt-6 space-y-3 rounded-xl border bg-card p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 className="flex items-center gap-1.5 text-sm font-black">
              <Truck aria-hidden className="size-4 text-primary" />
              حركات وتسويات أجور «التوصيل على حساب المكتبة»
            </h3>
            <p className="text-xs text-muted-foreground">
              كل إرسالية تتحمل المكتبة أجرتها لجهة التوصيل — سواء استُقطعت من ذمة/توريد الجهة أو دُفعت لها نقداً أو ما زالت مستحقة.
            </p>
          </div>
          {shopFees && (
            <div className="flex flex-wrap gap-2 text-xs">
              <span className="rounded-md border bg-muted/40 px-2.5 py-1 font-bold">
                الإجمالي: <span dir="ltr" className="tabular-nums">{fmt(shopFees.summary.totalShopFees)}</span> د.ع
              </span>
              <span className="rounded-md border border-[var(--sem-pos)]/40 bg-[var(--sem-pos-bg)] px-2.5 py-1 font-bold text-[var(--sem-pos)]">
                مستقطع من الذمة/التوريد: <span dir="ltr" className="tabular-nums">{fmt(shopFees.summary.offsetTotal)}</span> د.ع
              </span>
              <span className="rounded-md border border-primary/40 bg-primary/10 px-2.5 py-1 font-bold text-primary">
                مدفوع نقدا: <span dir="ltr" className="tabular-nums">{fmt(shopFees.summary.cashPaidTotal)}</span> د.ع
              </span>
              {Number(shopFees.summary.dueNowTotal) > 0 && (
                <span className="rounded-md border border-[var(--sem-warn)]/40 bg-[var(--sem-warn-bg)] px-2.5 py-1 font-bold text-[var(--sem-warn)]">
                  مستحق الآن للجهة: <span dir="ltr" className="tabular-nums">{fmt(shopFees.summary.dueNowTotal)}</span> د.ع
                </span>
              )}
              {Number(shopFees.summary.inTransitTotal) > 0 && (
                <span className="rounded-md border bg-muted px-2.5 py-1 font-bold text-muted-foreground">
                  قيد التوصيل: <span dir="ltr" className="tabular-nums">{fmt(shopFees.summary.inTransitTotal)}</span> د.ع
                </span>
              )}
              {Number(shopFees.summary.fulfillmentChargesPayable) > 0 && (
                <span className="rounded-md border border-[var(--sem-warn)]/40 bg-[var(--sem-warn-bg)] px-2.5 py-1 font-bold text-[var(--sem-warn)]">
                  أجور خدمات مستحقة للجهة (مستفيد خارجي): <span dir="ltr" className="tabular-nums">{fmt(shopFees.summary.fulfillmentChargesPayable)}</span> د.ع
                </span>
              )}
            </div>
          )}
        </div>

        <DataTable<ShopFeeMovementRow>
          data={shopFees?.rows ?? []}
          columns={shopFeeColumns}
          searchable={false}
          loading={q.isLoading}
          emptyText="لا توجد إرساليات «توصيل على حساب المكتبة» لهذه الجهة في الفترة المحددة"
          serverPagination={{
            page: shopFeePage,
            pageSize: 50,
            hasMore: shopFees?.hasMore,
            isFetching: q.isFetching,
            onPageChange: (next) => {
              if (next < shopFeePage) setShopFeePage(next);
              else if (shopFees?.nextCursor != null) {
                setShopFeeCursors((current) => [
                  ...current.slice(0, next),
                  shopFees.nextCursor!,
                ]);
                setShopFeePage(next);
              }
            },
          }}
        />
      </section>

      <Dialog
        open={reverseTarget != null}
        onOpenChange={(open) => {
          if (!open && !reverseMut.isPending) setReverseTarget(null);
        }}
      >
        <DialogContent dir="rtl" className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle className="text-destructive">
              عكس سند التوريد {reverseTarget?.remittanceNumber ?? ""}
            </DialogTitle>
            <DialogDescription>
              سيتم إصدار قيود وإيصالات تعويضية إلحاقية تعيد الإرساليات لحالتها قبل التوريد وتحرّر رقم الكشف لإعادة الإدخال الصحيح (يتطلب بقاء الوردية والفترة مفتوحتين).
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-1.5">
            <Label htmlFor="reverse-remit-reason">سبب العكس *</Label>
            <Input
              id="reverse-remit-reason"
              value={reverseReason}
              onChange={(e) => setReverseReason(e.target.value)}
              maxLength={500}
              disabled={reverseMut.isPending}
              placeholder="مثال: خطأ في رقم الكشف أو اختيار شحنة غير صحيحة"
            />
          </div>
          <DialogFooter className="gap-2 sm:justify-start">
            <Button
              variant="outline"
              disabled={reverseMut.isPending}
              onClick={() => setReverseTarget(null)}
            >
              تراجع
            </Button>
            <Button
              variant="destructive"
              disabled={
                !reverseTarget ||
                reverseReason.trim().length < 3 ||
                reverseMut.isPending
              }
              onClick={() => {
                if (!reverseTarget) return;
                reverseMut.mutate({
                  remittanceId: Number(reverseTarget.id),
                  reason: reverseReason.trim(),
                  clientRequestId: crypto.randomUUID(),
                });
              }}
            >
              {reverseMut.isPending ? "جارٍ العكس…" : "تأكيد عكس التوريد"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog
        open={reverseProofTarget != null}
        onOpenChange={(open) => {
          if (!open && !reverseProofMut.isPending) setReverseProofTarget(null);
        }}
      >
        <DialogContent dir="rtl" className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle className="text-destructive">
              عكس إثبات كشف الشركة {reverseProofTarget?.statementNumber ?? ""}
            </DialogTitle>
            <DialogDescription>
              سيتم عكس صرف أجور كشف الإثبات (إن وُجد) وإعادة فتح رقم الكشف لإدخاله بالبيانات الصحيحة.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-1.5">
            <Label htmlFor="reverse-proof-reason">سبب العكس *</Label>
            <Input
              id="reverse-proof-reason"
              value={reverseProofReason}
              onChange={(e) => setReverseProofReason(e.target.value)}
              maxLength={500}
              disabled={reverseProofMut.isPending}
              placeholder="مثال: خطأ في رقم كشف الإثبات أو أجور الشحن"
            />
          </div>
          <DialogFooter className="gap-2 sm:justify-start">
            <Button
              variant="outline"
              disabled={reverseProofMut.isPending}
              onClick={() => setReverseProofTarget(null)}
            >
              تراجع
            </Button>
            <Button
              variant="destructive"
              disabled={
                !reverseProofTarget ||
                reverseProofReason.trim().length < 3 ||
                reverseProofMut.isPending
              }
              onClick={() => {
                if (!reverseProofTarget) return;
                reverseProofMut.mutate({
                  statementId: reverseProofTarget.statementId,
                  reason: reverseProofReason.trim(),
                  clientRequestId: crypto.randomUUID(),
                });
              }}
            >
              {reverseProofMut.isPending ? "جارٍ العكس…" : "تأكيد عكس الإثبات"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
