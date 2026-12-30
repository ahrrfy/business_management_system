import { useMemo, useRef, useState } from "react";
import { Input } from "@/components/ui/input";
import { DataTable } from "@/components/data-table/DataTable";
import type { ColumnDef } from "@tanstack/react-table";
import { DeliveryWorkspaceExport } from "./CompanyWorkspace";
import { Button } from "@/components/ui/button";
import { Printer } from "lucide-react";
import { printDoc } from "@/lib/printing/print";
import { notify } from "@/lib/notify";
import { trpc, type RouterOutputs } from "@/lib/trpc";
import { fmtBaghdadDate, fmtDate } from "@/lib/date";
import { fmt } from "@/lib/money";
import {
  buildDeliveryStatement,
  deliveryStatementReport,
} from "@/lib/deliveryWorkspace";
type PartyRow = RouterOutputs["delivery"]["listParties"][number];
type StatementRow = ReturnType<typeof buildDeliveryStatement>["rows"][number];
export function StatementTab({
  party,
  active,
}: {
  party: PartyRow;
  active: boolean;
}) {
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const utils = trpc.useUtils();
  const exportedTotals = useRef<Record<string, string>>({});
  const filters = {
    partyId: party.id,
    from: from || undefined,
    to: to || undefined,
  };
  const q = trpc.delivery.partyStatement.useQuery(filters, { enabled: active });
  const shopFeeSummary = q.data?.shopFeeSummary;
  const built = useMemo(
    () =>
      q.data
        ? buildDeliveryStatement(q.data.entries, q.data.openingBalance)
        : null,
    [q.data],
  );
  const columns: ColumnDef<StatementRow, unknown>[] = [
    {
      id: "date",
      header: "التاريخ",
      accessorFn: (row) => fmtDate(row.entryDate),
      meta: { kind: "date" },
      enableSorting: false,
    },
    {
      id: "ref",
      header: "المرجع",
      accessorFn: (row) => row.ref,
      meta: { kind: "code" },
      enableSorting: false,
    },
    {
      id: "description",
      header: "البيان",
      accessorFn: (row) => row.description,
      meta: { wrap: true, width: "wide" },
      enableSorting: false,
    },
    {
      id: "debit",
      header: "مدين (عهدة+)",
      accessorFn: (row) => (row.debit ? fmt(row.debit) : "—"),
      meta: { kind: "money" },
      enableSorting: false,
    },
    {
      id: "credit",
      header: "دائن / إفصاح",
      accessorFn: (row) => (row.credit ? fmt(row.credit) : "—"),
      meta: { kind: "money" },
      enableSorting: false,
    },
    {
      id: "balance",
      header: "الرصيد الجاري",
      accessorFn: (row) => (row.balance ? fmt(row.balance) : ""),
      meta: { kind: "money" },
      enableSorting: false,
    },
  ];
  const statementExport = async () => {
    const result = await utils.delivery.partyStatement.fetch(filters, {
      staleTime: 0,
    });
    if (!result) throw new Error("تعذر جلب كشف الحساب. أعد المحاولة.");
    const statement = deliveryStatementReport(result);
    exportedTotals.current = statement.totals;
    return statement.rows.map((row) => ({
      date: fmtDate(row.entryDate),
      ref: row.ref,
      description: row.description,
      debit: row.debit ?? "",
      credit: row.credit ?? "",
      balance: row.carry,
      opening: result.openingBalance,
      closing: result.closingBalance,
      debitTotal: result.debitTotal,
      creditTotal: result.creditTotal,
    }));
  };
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
      <div className="flex flex-wrap items-center gap-2">
        <DeliveryWorkspaceExport
          ready={q.isSuccess && !q.isFetching}
          title="كشف حساب الشركة"
          company={party.name}
          branch={
            q.data?.scopedBranchId == null
              ? "جميع الفروع المخولة"
              : `الفرع #${q.data.scopedBranchId}`
          }
          filters={`من: ${from || "البداية"} · إلى: ${to || "اليوم"}`}
          columns={[
            { key: "date", header: "التاريخ" },
            { key: "ref", header: "المرجع", text: true },
            { key: "description", header: "البيان" },
            { key: "debit", header: "مدين", money: true },
            { key: "credit", header: "دائن / إفصاح", money: true },
            { key: "balance", header: "الرصيد الجاري", money: true },
            { key: "opening", header: "رصيد افتتاح الفترة", money: true },
            { key: "closing", header: "رصيد ختام الفترة", money: true },
            { key: "debitTotal", header: "إجمالي المدين", money: true },
            { key: "creditTotal", header: "إجمالي الدائن", money: true },
          ]}
          load={statementExport}
          totals={() => exportedTotals.current}
        />
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={!q.data}
          onClick={() => {
            if (!q.data) return;
            const allRows = built?.rows ?? [];
            const truncationNotice =
              allRows.length > 12
                ? `آخر 12 حركة من أصل ${allRows.length} — راجع كشف A4 للتفصيل الكامل`
                : null;
            void printDoc({
              kind: "receipt",
              title: "كشف حساب مختصر (مندوب)",
              subtitle: party.name,
              meta: [
                `الفترة: ${from || "البداية"} — ${to || "اليوم"}`,
                `افتتاح الفترة: ${fmt(q.data.openingBalance)} د.ع`,
                `مدين الفترة: ${fmt(q.data.debitTotal)} د.ع`,
                `دائن الفترة: ${fmt(q.data.creditTotal)} د.ع`,
                ...(truncationNotice ? [truncationNotice] : []),
              ],
              columns: ["التاريخ", "البيان", "الرصيد"],
              rows: allRows.slice(-12).map((r) => [
                fmtBaghdadDate(r.entryDate),
                String(r.description ?? ""),
                fmt(r.balance),
              ]),
              totals: [{ label: "ختام الفترة", value: `${fmt(q.data.closingBalance)} د.ع`, emphasize: true }],
              footer: truncationNotice
                ? `${truncationNotice}\nملخص حراري للمراجعة السريعة عند الصندوق`
                : "ملخص حراري للمراجعة السريعة عند الصندوق",
            }).then((res) => {
              if (!res.ok) notify.err("تعذّر الطباعة الحرارية — تحقّق من الطابعة أو مانع النوافذ المنبثقة");
            });
          }}
        >
          <Printer aria-hidden className="size-3.5" /> كشف 80مم
        </Button>
      </div>
      <div className="grid gap-3 rounded-md border bg-card p-4 sm:grid-cols-2 lg:grid-cols-4">
        <div>
          افتتاح الفترة: <b dir="ltr">{fmt(q.data?.openingBalance)} د.ع</b>
        </div>
        <div>
          مدين الفترة: <b dir="ltr">{fmt(q.data?.debitTotal)} د.ع</b>
        </div>
        <div>
          دائن الفترة: <b dir="ltr">{fmt(q.data?.creditTotal)} د.ع</b>
        </div>
        <div>
          ختام الفترة: <b dir="ltr">{fmt(q.data?.closingBalance)} د.ع</b>
        </div>
      </div>
      {shopFeeSummary && (Number(shopFeeSummary.totalShopFees) > 0 || Number(shopFeeSummary.fulfillmentChargesPayable) > 0) && (
        <div className="grid gap-2 rounded-md border border-primary/30 bg-primary/5 p-3 text-xs sm:grid-cols-2 lg:grid-cols-4">
          {Number(shopFeeSummary.totalShopFees) > 0 && (
            <>
              <div>
                أجور التوصيل على المكتبة بالفترة:{" "}
                <b dir="ltr" className="tabular-nums">{fmt(shopFeeSummary.totalShopFees)} د.ع</b>
              </div>
              <div className="text-[var(--sem-pos)]">
                استقطعت من ذمة/توريد الجهة:{" "}
                <b dir="ltr" className="tabular-nums">{fmt(shopFeeSummary.offsetTotal)} د.ع</b>
              </div>
              <div className="text-primary">
                دفعت نقدا بسند صرف:{" "}
                <b dir="ltr" className="tabular-nums">{fmt(shopFeeSummary.cashPaidTotal)} د.ع</b>
              </div>
              <div className={Number(shopFeeSummary.dueNowTotal) > 0 ? "text-[var(--sem-warn)]" : "text-muted-foreground"}>
                مستحق للجهة حاليا:{" "}
                <b dir="ltr" className="tabular-nums">{fmt(shopFeeSummary.dueNowTotal)} د.ع</b>
              </div>
            </>
          )}
          {Number(shopFeeSummary.fulfillmentChargesPayable) > 0 && (
            <div className="text-[var(--sem-warn)] sm:col-span-2 lg:col-span-4">
              أجور خدمات مستحقة للجهة (مستفيد خارجي):{" "}
              <b dir="ltr" className="tabular-nums">{fmt(shopFeeSummary.fulfillmentChargesPayable)} د.ع</b>
            </div>
          )}
        </div>
      )}
      <DataTable<StatementRow>
        columns={columns}
        data={built?.rows ?? []}
        searchable={false}
        pageSize={50}
        loading={q.isLoading}
        errorState={{
          isError: q.isError,
          message: q.error?.message,
          onRetry: () => void q.refetch(),
        }}
        emptyText="لا حركات في هذه الفترة"
        getRowClassName={(row) =>
          row.info ? "bg-muted/20 text-muted-foreground" : undefined
        }
      />
      <p className="text-xs text-muted-foreground">
        رصيد الافتتاح يشمل ما قبل الفترة. الأجور والأمانات صفوف إفصاح لا تغير
        رصيد العهدة. جميع حركات الفترة متاحة بالتصفح والتصدير.
      </p>
    </div>
  );
}
