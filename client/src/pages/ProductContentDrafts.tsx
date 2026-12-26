import { useMemo, useState } from "react";
import type { ColumnDef } from "@tanstack/react-table";
import { CheckCircle2, FileText, XCircle } from "lucide-react";
import { Link } from "wouter";
import { DataTable } from "@/components/data-table/DataTable";
import { PageHeader } from "@/components/PageHeader";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { confirm } from "@/lib/confirm";
import { notify } from "@/lib/notify";
import { trpc } from "@/lib/trpc";
import { ACTION_LABELS } from "@shared/actionLabels";

/**
 * ProductContentDrafts — طابور الاعتماد الموحّد للمسودّات التي ولّدتها الحوكمة تلقائياً
 * بعد اعتماد صور الاستوديو (الشقّ التلقائيّ للهجين). المدير يفتح الشاشة مرّةً ويعتمد
 * العشرات دفعةً بدل الدوران على كل منتج.
 *
 * كل صفٍّ يعرض: اسم المنتج، عيّنة من العنوان/الوصف، تاريخ التوليد، ومعالجَين:
 * «اعتماد وتطبيق» يكتب المحتوى على أعمدة المنتج ويعلّم المسودّة APPLIED؛ «رفض» يعلّمها
 * REJECTED بلا تغييرٍ على المنتج. كلاهما ذرّيّ خادمياً — الشاشة تُحدِث القائمة عند النجاح.
 */

type Row = {
  id: number;
  productId: number;
  productName: string;
  status: "DRAFT" | "APPROVED";
  content: {
    seoTitle?: string | null;
    posLabel?: string | null;
    description?: string | null;
    marketingCopy?: string | null;
  } | null;
  promptVersion: string;
  model: string;
  createdAt: string | Date;
  eventsCount: number;
  lastEventNote: string | null;
};

const dateFmt = new Intl.DateTimeFormat("ar-IQ-u-nu-latn", {
  dateStyle: "short",
  timeStyle: "short",
});

function fieldText(value: string | null | undefined): string {
  const trimmed = value?.trim();
  return trimmed ? trimmed : "—";
}

export default function ProductContentDrafts() {
  const utils = trpc.useUtils();
  const [busyId, setBusyId] = useState<number | null>(null);
  const query = trpc.catalog.listPendingContentDrafts.useQuery({ limit: 200 });
  const apply = trpc.catalog.applyContentDraft.useMutation({
    onSuccess: () => {
      notify.ok("تم تطبيق مسودة المحتوى على المنتج وحفظ نسخة التراجع");
      void utils.catalog.invalidate();
    },
    onError: (e) => notify.err(e, "تعذر تطبيق مسودة المحتوى"),
    onSettled: () => {
      setBusyId(null);
      void utils.catalog.listPendingContentDrafts.invalidate();
    },
  });
  const decide = trpc.catalog.decideContentDraft.useMutation({
    onSuccess: () => {
      notify.ok("تم تحديث قرار مسودة المحتوى");
      void utils.catalog.invalidate();
    },
    onError: (e) => notify.err(e, "تعذر تحديث قرار المسودة"),
    onSettled: () => {
      setBusyId(null);
      void utils.catalog.listPendingContentDrafts.invalidate();
    },
  });

  const rows = useMemo<Row[]>(
    () =>
      (query.data ?? []).map((r) => ({
        id: Number(r.id),
        productId: Number(r.productId),
        productName: String(r.productName ?? ""),
        status: (r as { status?: string }).status === "APPROVED" ? "APPROVED" : "DRAFT",
        content: (r.content ?? null) as Row["content"],
        promptVersion: String(r.promptVersion ?? ""),
        model: String(r.model ?? ""),
        createdAt: r.createdAt as string | Date,
        eventsCount: Array.isArray((r as { events?: unknown[] }).events) ? ((r as { events: unknown[] }).events.length) : 0,
        lastEventNote: Array.isArray((r as { events?: Array<{ note?: string | null }> }).events)
          ? ((r as { events: Array<{ note?: string | null }> }).events[0]?.note ?? null)
          : null,
      })),
    [query.data],
  );

  async function handleApply(row: Row) {
    if (busyId != null) return;
    const ok = await confirm({
      title: "تطبيق المسودّة على المنتج؟",
      description: `سيُكتب العنوان والوصف والحقول التسويقيّة على المنتج «${row.productName}» — يمكن التراجع بتعديلٍ يدويّ لاحق.`,
      confirmText: "طبّق",
      variant: "info",
    });
    if (!ok) return;
    setBusyId(row.id);
    apply.mutate({ draftId: row.id });
  }

  async function handleReject(row: Row) {
    if (busyId != null) return;
    const ok = await confirm({
      title: "رفض المسودّة؟",
      description: `سيُعلَم أنّ محتوى «${row.productName}» مرفوض — يمكن توليد مسودّةٍ جديدة يدوياً من شاشة المنتج.`,
      confirmText: "رفض",
      variant: "danger",
    });
    if (!ok) return;
    setBusyId(row.id);
    decide.mutate({
      draftId: row.id,
      decision: "REJECTED",
      note: "رُفضت من طابور المراجعة الموحّد.",
    });
  }

  const columns = useMemo<ColumnDef<Row>[]>(
    () => [
      {
        header: "المنتج",
        accessorKey: "productName",
        cell: ({ row }) => (
          <div className="flex flex-col gap-0.5">
            <Link
              href={`/products/${row.original.productId}/edit`}
              className="font-medium text-primary hover:underline"
            >
              {row.original.productName}
            </Link>
            <span className="text-[10px] text-muted-foreground">
              #{row.original.productId}
            </span>
          </div>
        ),
      },
      {
        id: "contentFields",
        header: "حقول المسودة الأربعة (كاملة قبل الاعتماد)",
        accessorFn: (r) =>
          [
            r.content?.seoTitle,
            r.content?.posLabel,
            r.content?.description,
            r.content?.marketingCopy,
          ]
            .filter(Boolean)
            .join(" "),
        meta: { width: "wide", wrap: true },
        cell: ({ row }) => {
          const c = row.original.content;
          return (
            <div className="grid gap-1.5 py-1 text-xs">
              <div className="grid gap-1 sm:grid-cols-2">
                <div className="rounded-md border border-border/60 bg-muted/20 px-2 py-1">
                  <span className="block text-[10px] font-semibold text-muted-foreground">
                    عنوان المتجر (SEO)
                  </span>
                  <span className="whitespace-pre-wrap break-words text-foreground font-medium">
                    {fieldText(c?.seoTitle)}
                  </span>
                </div>
                <div className="rounded-md border border-border/60 bg-muted/20 px-2 py-1">
                  <span className="block text-[10px] font-semibold text-muted-foreground">
                    تسمية الكاشير المختصرة
                  </span>
                  <span className="whitespace-pre-wrap break-words text-foreground font-medium">
                    {fieldText(c?.posLabel)}
                  </span>
                </div>
              </div>
              <div className="rounded-md border border-border/60 bg-muted/20 px-2 py-1">
                <span className="block text-[10px] font-semibold text-muted-foreground">
                  الوصف الكامل
                </span>
                <p className="whitespace-pre-wrap break-words leading-relaxed text-foreground">
                  {fieldText(c?.description)}
                </p>
              </div>
              <div className="rounded-md border border-border/60 bg-muted/20 px-2 py-1">
                <span className="block text-[10px] font-semibold text-muted-foreground">
                  النص التسويقي
                </span>
                <p className="whitespace-pre-wrap break-words leading-relaxed text-foreground">
                  {fieldText(c?.marketingCopy)}
                </p>
              </div>
            </div>
          );
        },
      },
      {
        id: "meta",
        header: "الحالة والسجل",
        cell: ({ row }) => (
          <div className="flex flex-col gap-1">
            <div className="flex flex-wrap items-center gap-1">
              <Badge variant={row.original.status === "APPROVED" ? "default" : "outline"} className="w-fit text-[10px]">
                {row.original.status === "APPROVED" ? "معتمدة بانتظار التطبيق" : "مسودة جديدة"}
              </Badge>
              <Badge variant="outline" className="w-fit text-[10px]">
                {row.original.promptVersion.includes("vision") ? "بصري" : "نصي"}
              </Badge>
            </div>
            {row.original.eventsCount > 0 && (
              <span className="text-[10px] text-muted-foreground whitespace-pre-wrap break-words">
                سجل التدقيق: {row.original.eventsCount} حدث{row.original.lastEventNote ? ` — ${row.original.lastEventNote}` : ""}
              </span>
            )}
            <span dir="ltr" className="text-[10px] text-muted-foreground tabular-nums">
              {dateFmt.format(new Date(row.original.createdAt))}
            </span>
          </div>
        ),
      },
      {
        id: "actions",
        header: "قرار",
        cell: ({ row }) => (
          <div className="flex justify-end gap-1">
            {row.original.status === "DRAFT" && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => handleReject(row.original)}
                disabled={busyId === row.original.id}
              >
                <XCircle aria-hidden className="size-4" />
                رفض
              </Button>
            )}
            <Button
              type="button"
              size="sm"
              onClick={() => handleApply(row.original)}
              disabled={busyId === row.original.id}
            >
              <CheckCircle2 aria-hidden className="size-4" />
              {row.original.status === "APPROVED" ? "تطبيق على المنتج" : "اعتماد وتطبيق"}
            </Button>
          </div>
        ),
      },
    ],
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [busyId],
  );

  return (
    <div className="space-y-4" dir="rtl">
      <PageHeader
        title="مسودات محتوى المنتجات"
        icon={<FileText aria-hidden className="size-5 text-primary" />}
        backHref="/inventory?tab=products"
        backLabel="العودة إلى المنتجات"
      />

      <Card>
        <CardHeader>
          <CardTitle className="text-base">
            {query.data ? `${query.data.length} مسودّة قيد المراجعة` : ACTION_LABELS.loading}
          </CardTitle>
        </CardHeader>
        <CardContent>
          <DataTable
            columns={columns}
            data={rows}
            searchable
            searchPlaceholder="ابحث بالمنتج أو العنوان أو الوصف…"
            loading={query.isLoading}
            errorState={{
              isError: query.isError,
              message: query.error?.message,
              onRetry: () => void query.refetch(),
            }}
            resourceKey="products"
            emptyText="لا مسودّاتٍ تنتظر مراجعتك — كلّ شيء مُطبَّق أو مرفوض."
          />
        </CardContent>
      </Card>
    </div>
  );
}
