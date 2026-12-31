import { ErrorState, LoadingState } from "@/components/PageState";
import { PageHeader } from "@/components/PageHeader";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { fmtDateTime } from "@/lib/date";
import { fmt, formatQuantity } from "@/lib/money";
import { notify } from "@/lib/notify";
import { printReportDoc } from "@/lib/printing/reportDoc";
import { printPurchaseReturnVoucher } from "@/components/returns/printThermalReturnReceipt";
import { isPaired } from "@/lib/printing/print";
import {
  releaseReservedPrintWindow,
  reservePrintWindow,
} from "@/lib/printing/brand";
import { trpc, type RouterOutputs } from "@/lib/trpc";
import { usePrintAudit } from "@/hooks/usePrintAudit";
import { DataTable } from "@/components/data-table/DataTable";
import type { ColumnDef } from "@tanstack/react-table";
import { variantDescriptor, variantDisplayName } from "@shared/variantDisplay";
import { ArrowRight, Printer, Receipt } from "lucide-react";
import { useEffect, useRef } from "react";
import { Link, useParams } from "wouter";

/** بندُ المرتجع — مشتقٌّ من عقد `purchaseReturns.get` فلا ينجرف عن الخادم. */
type ReturnItemRow = RouterOutputs["purchaseReturns"]["get"]["items"][number];

const returnItemColumns: ColumnDef<ReturnItemRow, unknown>[] = [
  {
    id: "product",
    header: "الصنف",
    accessorFn: (r) =>
      variantDisplayName({
        productName: r.productNameSnapshot ?? "—",
        variantName: r.variantNameSnapshot,
      }),
    meta: { width: "wide", wrap: true },
    cell: ({ row }) => {
      const desc = variantDescriptor({
        productName: row.original.productNameSnapshot ?? "—",
        variantName: row.original.variantNameSnapshot,
      });
      return (
        <span className="font-medium">
          {row.original.productNameSnapshot}
          {desc ? (
            <span className="text-muted-foreground font-normal"> — {desc}</span>
          ) : null}
        </span>
      );
    },
  },
  {
    id: "unit",
    header: "الوحدة",
    accessorFn: (r) => r.unitNameSnapshot || "—",
    meta: { align: "center" },
    cell: ({ row }) => row.original.unitNameSnapshot || "—",
  },
  {
    id: "quantity",
    header: "الكمية",
    accessorFn: (r) => formatQuantity(r.quantity),
    meta: { kind: "number" },
    cell: ({ row }) => formatQuantity(row.original.quantity),
  },
  {
    id: "unitPrice",
    header: "السعر",
    accessorFn: (r) => (r.unitPrice == null ? "مخفي" : fmt(r.unitPrice)),
    meta: { kind: "money" },
    cell: ({ row }) =>
      row.original.unitPrice == null ? (
        <span className="text-muted-foreground">مخفي</span>
      ) : (
        fmt(row.original.unitPrice)
      ),
  },
  {
    id: "total",
    header: "الإجمالي",
    accessorFn: (r) => (r.lineTotal == null ? "مخفي" : fmt(r.lineTotal)),
    meta: { kind: "money" },
    cell: ({ row }) =>
      row.original.lineTotal == null ? (
        <span className="text-muted-foreground">مخفي</span>
      ) : (
        <span className="font-semibold">{fmt(row.original.lineTotal)}</span>
      ),
  },
];

export default function PurchaseReturnDetail() {
  const params = useParams<{ id?: string }>();
  const id = Number(params.id);
  const query = trpc.purchaseReturns.get.useQuery(
    { id },
    { enabled: Number.isInteger(id) && id > 0 },
  );
  const printAudit = usePrintAudit();
  const autoPrinted = useRef(false);

  async function printDocument(alreadyReserved = false) {
    const data = query.data;
    if (!data) return;
    if (!alreadyReserved && !reservePrintWindow())
      return notify.err(
        "تعذّر فتح نافذة الطباعة — تحقّق من مانع النوافذ المنبثقة",
      );
    try {
      await printAudit.run({
        documentType: "PURCHASE_RETURN",
        documentId: data.id,
        branchId: data.branchId,
        channel: "PDF",
        open: (audit) =>
          printReportDoc({
            title: "مستند مرتجع شراء",
            docNum: data.returnNumber,
            docDate: fmtDateTime(data.createdAt),
            headerExtra: [
              { label: "المورد", value: data.supplierName },
              {
                label: "المصدر",
                value:
                  data.origin === "OWNER_EXCEPTION"
                    ? "استثناء موثق باعتماد المالك"
                    : (data.purchaseOrderNumber ?? "مصدر تاريخي"),
              },
            ],
            meta: [
              {
                title: "بيانات التثبيت",
                fields: [
                  { label: "المنفذ", value: data.createdByName },
                  { label: "وقت التنظيم", value: fmtDateTime(data.createdAt) },
                  { label: "طالب الطباعة", value: audit.actorName },
                  {
                    label: "وقت طلب الطباعة",
                    value: fmtDateTime(audit.requestedAt),
                  },
                  {
                    label: "التسوية",
                    value:
                      data.settlement === "CASH"
                        ? "نقدي/ذمة بحسب الدفع المثبت"
                        : "خصم من ذمة المورد",
                  },
                  { label: "الملاحظات", value: data.reason || "—" },
                  {
                    label: "دليل المورد",
                    value: data.evidenceReference || "—",
                  },
                ],
              },
            ],
            columns: [
              { key: "product", label: "الصنف" },
              { key: "unit", label: "الوحدة" },
              { key: "quantity", label: "الكمية", align: "left" },
              { key: "unitPrice", label: "السعر", align: "left" },
              { key: "total", label: "الإجمالي", align: "left" },
            ],
            rows: data.items.map((item) => ({
              product: variantDisplayName({
                productName: item.productNameSnapshot ?? "—",
                variantName: item.variantNameSnapshot,
              }),
              unit: item.unitNameSnapshot || "—",
              quantity: item.quantity,
              unitPrice: item.unitPrice == null ? "مخفي" : fmt(item.unitPrice),
              total: item.lineTotal == null ? "مخفي" : fmt(item.lineTotal),
            })),
            summary: [
              { label: "الصافي", value: data.netAmount == null ? "مخفي" : `${fmt(data.netAmount)} د.ع` },
              { label: "الضريبة", value: data.taxAmount == null ? "مخفي" : `${fmt(data.taxAmount)} د.ع` },
              {
                label: "المسترد نقداً",
                value: data.cashRefundAmount == null ? "مخفي" : `${fmt(data.cashRefundAmount)} د.ع`,
              },
              {
                label: "المخصوم من الذمة",
                value: data.creditOffsetAmount == null ? "مخفي" : `${fmt(data.creditOffsetAmount)} د.ع`,
              },
              {
                label: "إجمالي المرتجع",
                value: data.totalAmount == null ? "مخفي" : `${fmt(data.totalAmount)} د.ع`,
                bold: true,
                large: true,
              },
            ],
          }),
      });
    } catch (error) {
      releaseReservedPrintWindow();
      notify.err(
        error instanceof Error ? error.message : "تعذّر تسجيل طلب الطباعة",
      );
    }
  }

  async function printThermalDocument() {
    const data = query.data;
    if (!data) return;
    const needsWindow = !isPaired();
    if (needsWindow && !reservePrintWindow("width=420,height=760")) {
      notify.err("تعذّر فتح نافذة الطباعة — تحقّق من مانع النوافذ المنبثقة");
      return;
    }
    try {
      const res = await printAudit.run({
        documentType: "PURCHASE_RETURN",
        documentId: data.id,
        branchId: data.branchId,
        channel: "THERMAL",
        open: () =>
          printPurchaseReturnVoucher({
            returnNumber: data.returnNumber,
            supplierName: data.supplierName,
            reference: data.evidenceReference || data.purchaseOrderNumber || null,
            origin: data.origin,
            approvedBy: data.createdByName,
            postedAt: data.createdAt,
            method: data.settlement === "CASH" ? "CASH_IN" : "CREDIT_OFFSET",
            totalAmount: data.totalAmount == null ? "مخفي" : String(data.totalAmount),
            items: data.items.map((item) => ({
              name: variantDisplayName({
                productName: item.productNameSnapshot ?? "—",
                variantName: item.variantNameSnapshot,
              }),
              quantity: Number(item.quantity),
              unitCost: item.unitPrice == null ? "مخفي" : String(item.unitPrice),
              lineTotal: item.lineTotal == null ? "مخفي" : String(item.lineTotal),
            })),
          }),
      });
      if (!res.ok) {
        notify.err("تعذّر الطباعة الحرارية — تحقّق من الطابعة أو مانع النوافذ المنبثقة");
      }
    } catch (error) {
      notify.err(
        error instanceof Error ? error.message : "تعذّر الطباعة الحرارية لمرتجع الشراء",
      );
    } finally {
      if (needsWindow) releaseReservedPrintWindow();
    }
  }

  useEffect(() => {
    if (
      !query.data ||
      autoPrinted.current ||
      new URLSearchParams(window.location.search).get("print") !== "1"
    )
      return;
    autoPrinted.current = true;
    void printDocument(true);
  }, [query.data]);

  if (query.isLoading) return <LoadingState />;
  if (query.isError || !query.data)
    return (
      <ErrorState
        message={query.error?.message}
        onRetry={() => void query.refetch()}
      />
    );
  const data = query.data;

  return (
    <div className="space-y-4">
      <PageHeader
        title={`مرتجع شراء ${data.returnNumber}`}
        actions={
          <div className="flex flex-wrap gap-2">
            <Button
              size="sm"
              disabled={printAudit.pending}
              onClick={() => void printDocument()}
            >
              <Printer aria-hidden className="size-4" /> طباعة A4
            </Button>
            <Button
              size="sm"
              variant="outline"
              disabled={printAudit.pending}
              onClick={() => void printThermalDocument()}
            >
              <Receipt aria-hidden className="size-4" /> حرارية 80مم
            </Button>
            <Button asChild size="sm" variant="outline">
              <Link href="/returns?tab=purchases">
                <ArrowRight aria-hidden className="size-4" /> السجل
              </Link>
            </Button>
          </div>
        }
      />
      <Card>
        <CardHeader>
          <CardTitle className="text-base">بيانات المستند</CardTitle>
        </CardHeader>
        <CardContent className="grid gap-3 text-sm md:grid-cols-4">
          <div>
            <span className="text-muted-foreground">المورد</span>
            <div className="font-semibold">{data.supplierName}</div>
          </div>
          <div>
            <span className="text-muted-foreground">المصدر</span>
            <div className="font-semibold">
              {data.origin === "OWNER_EXCEPTION"
                ? "استثناء موثق باعتماد المالك"
                : (data.purchaseOrderNumber ?? "مصدر تاريخي")}
            </div>
          </div>
          <div>
            <span className="text-muted-foreground">دليل المورد</span>
            <div>{data.evidenceReference || "—"}</div>
          </div>
          <div>
            <span className="text-muted-foreground">المنفذ</span>
            <div className="font-semibold">{data.createdByName}</div>
          </div>
          <div>
            <span className="text-muted-foreground">وقت التنظيم</span>
            <div dir="ltr" className="font-semibold text-right tabular-nums">
              {fmtDateTime(data.createdAt)}
            </div>
          </div>
        </CardContent>
      </Card>
      <p className="text-sm text-muted-foreground">
        {data.items.every((item) => item.historicalValueKnown)
          ? "قيمة المخزون الأصلية موثّقة لهذا المستند."
          : "بعض البنود بلا تكلفة تاريخية موثّقة — راجعها قبل طلب العكس."}
      </p>
      <Card>
        <CardContent className="p-0">
          {/* مُضمَّن داخل بطاقة المستند — البنود قائمةٌ قصيرة لا تحتاج بحثاً ولا ترقيماً. */}
          <DataTable<ReturnItemRow>
            embedded
            searchable={false}
            bounded={false}
            pageSize={Infinity}
            columns={returnItemColumns}
            data={data.items}
            emptyText="لا بنود في هذا المرتجع."
          />
        </CardContent>
      </Card>
      <div className="grid gap-2 rounded-md border bg-card p-3 text-sm sm:grid-cols-3">
        <div>
          المسترد نقداً: <b dir="ltr">{data.cashRefundAmount == null ? "مخفي" : `${fmt(data.cashRefundAmount)} د.ع`}</b>
        </div>
        <div>
          المخصوم من الذمة: <b dir="ltr">{data.creditOffsetAmount == null ? "مخفي" : `${fmt(data.creditOffsetAmount)} د.ع`}</b>
        </div>
        <div>
          الإجمالي: <b dir="ltr">{data.totalAmount == null ? "مخفي" : `${fmt(data.totalAmount)} د.ع`}</b>
        </div>
      </div>
    </div>
  );
}
