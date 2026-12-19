import { useMemo, useState } from "react";
import type { ColumnDef } from "@tanstack/react-table";
import { Wallet } from "lucide-react";
import { ACTION_LABELS } from "@shared/actionLabels";
import { describeWageDiff, type WageProfileShape } from "@shared/wageDiff";
import { DataTable } from "@/components/data-table/DataTable";
import { ListToolbar } from "@/components/list/ListToolbar";
import { RowActions } from "@/components/list/RowActions";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader } from "@/components/ui/card";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { confirm } from "@/lib/confirm";
import { EmpAvatar, iqd } from "@/lib/hr/ui";
import { notify } from "@/lib/notify";
import { printReportDoc } from "@/lib/printing/reportDoc";
import { trpc, type RouterOutputs } from "@/lib/trpc";

type PromoRow = RouterOutputs["promotions"]["listPromotions"][number];

const promoStatusCls: Record<string, string> = {
  approved: "badge-status-active",
  pending: "badge-status-pending",
  rejected: "badge-status-cancelled",
  cancelled: "badge-status-cancelled",
};

const promoStatusLabel = (s: string) =>
  s === "approved" ? "معتمدة" : s === "rejected" ? "مرفوضة" : s === "cancelled" ? "ملغاة" : "قيد الاعتماد";

function WageDiffList({ from, to }: { from: unknown; to: unknown }) {
  const rows = describeWageDiff(from as WageProfileShape | null, to as WageProfileShape | null);
  if (!rows.length) return null;
  return (
    <ul className="mt-1 space-y-0.5 text-[11px]">
      {rows.map((r, i) => (
        <li key={`${r.key}-${i}`} className="flex flex-wrap items-baseline justify-end gap-1">
          <span className="text-muted-foreground">{r.label}:</span>
          <span className="tabular-nums line-through text-muted-foreground" dir="auto">{r.before}</span>
          <span aria-hidden>←</span>
          <span className="tabular-nums font-medium text-money-positive" dir="auto">{r.after}</span>
        </li>
      ))}
    </ul>
  );
}

export interface PromotionsListSectionProps {
  promoRows: PromoRow[];
  isLoading: boolean;
  isFetching: boolean;
  isError: boolean;
  onRefetch: () => void;
  query: string;
  onQueryChange: (next: string) => void;
  currentUserId: number | null;
  isOwner: boolean;
}

export function PromotionsListSection({
  promoRows,
  isLoading,
  isFetching,
  isError,
  onRefetch,
  query,
  onQueryChange,
  currentUserId,
  isOwner,
}: PromotionsListSectionProps) {
  const utils = trpc.useUtils();
  const [rejectTarget, setRejectTarget] = useState<PromoRow | null>(null);
  const [rejectReason, setRejectReason] = useState("");
  const [reverseTarget, setReverseTarget] = useState<PromoRow | null>(null);
  const [reverseReason, setReverseReason] = useState("");

  const approvePromo = trpc.promotions.approvePromotion.useMutation({
    onSuccess: async () => {
      notify.ok("اعتُمدت الترقية وحُدّث الموظف");
      await Promise.all([utils.promotions.listPromotions.invalidate(), utils.employees.list.invalidate()]);
    },
    onError: (e) => notify.err(e),
  });
  const cancelPromo = trpc.promotions.cancelPromotion.useMutation({
    onSuccess: async () => {
      notify.ok("أُلغي طلب الترقية المعلّق");
      await utils.promotions.listPromotions.invalidate();
    },
    onError: (e) => notify.err(e),
  });
  const rejectPromo = trpc.promotions.rejectPromotion.useMutation({
    onSuccess: async () => {
      notify.ok("رُفض طلب الترقية ووثّق السبب");
      setRejectTarget(null);
      setRejectReason("");
      await utils.promotions.listPromotions.invalidate();
    },
    onError: (e) => notify.err(e),
  });
  const reversePromo = trpc.promotions.reversePromotion.useMutation({
    onSuccess: async () => {
      notify.ok("تم الغاء الترقية الخاطئة واستعادة بيانات الموظف السابقة");
      setReverseTarget(null);
      setReverseReason("");
      await Promise.all([
        utils.promotions.listPromotions.invalidate(),
        utils.employees.list.invalidate(),
      ]);
    },
    onError: (e) => notify.err(e),
  });

  const filteredPromos = useMemo(() => {
    const q = query.trim().toLocaleLowerCase("ar");
    return q
      ? promoRows.filter((p) =>
          [p.employeeName, p.fromTitle, p.toTitle, p.reason, promoStatusLabel(p.status)].some((v) =>
            String(v ?? "").toLocaleLowerCase("ar").includes(q),
          ),
        )
      : promoRows;
  }, [promoRows, query]);

  const printPromotions = () => {
    printReportDoc({
      title: "سجل الترقيات",
      orientation: "landscape",
      headerExtra: [
        { label: "عدد الترقيات", value: filteredPromos.length.toLocaleString("ar-IQ-u-nu-latn") },
        { label: "البحث", value: query.trim() || "بلا بحث" },
      ],
      columns: [
        { key: "employeeName", label: "الموظف" },
        { key: "fromTitle", label: "من مسمّى" },
        { key: "toTitle", label: "إلى مسمّى" },
        { key: "salaryChange", label: "تغيّر الراتب" },
        { key: "effectiveDate", label: "التاريخ" },
        { key: "reason", label: "السبب" },
        { key: "status", label: "الحالة", align: "center" },
      ],
      rows: filteredPromos.map((p) => {
        const wageDiff = describeWageDiff(p.fromWage as WageProfileShape | null, p.toWage as WageProfileShape | null);
        return {
          employeeName: p.employeeName,
          fromTitle: p.fromTitle ?? "—",
          toTitle: p.toTitle || "—",
          salaryChange:
            `${iqd(p.fromSalary)} ← ${p.toSalary != null ? iqd(p.toSalary) : "—"}` +
            (wageDiff.length ? ` · حزمة أجر: ${wageDiff.map((r) => `${r.label}: ${r.before} ← ${r.after}`).join(" · ")}` : ""),
          effectiveDate: p.effectiveDate,
          reason: p.reason ?? "—",
          status: promoStatusLabel(p.status),
        };
      }),
      emptyText: "لا ترقيات مطابقة.",
    });
  };

  const promoColumns: ColumnDef<PromoRow, unknown>[] = [
    {
      id: "employeeName",
      header: "الموظف",
      accessorFn: (p) => p.employeeName,
      meta: { width: "actor" },
      cell: ({ row }) => (
        <div className="flex items-center gap-2">
          <EmpAvatar name={row.original.employeeName} color={row.original.colorTag} photoUrl={row.original.photoUrl} sizePx={28} />
          <span className="text-[13px] font-medium">{row.original.employeeName}</span>
        </div>
      ),
    },
    {
      id: "fromTitle",
      header: "من مسمّى",
      accessorFn: (p) => p.fromTitle ?? "—",
      cell: ({ row }) => <span className="text-xs text-muted-foreground">{row.original.fromTitle ?? "—"}</span>,
    },
    {
      id: "toTitle",
      header: "إلى مسمّى",
      accessorFn: (p) => p.toTitle || "—",
      cell: ({ row }) => <span className="text-[13px] font-medium">{row.original.toTitle || "—"}</span>,
    },
    {
      id: "salaryChange",
      header: "تغيّر الراتب",
      accessorFn: (p) => `${iqd(p.fromSalary)} → ${p.toSalary != null ? iqd(p.toSalary) : "—"}`,
      meta: { width: "wide", wrap: true },
      cell: ({ row }) => {
        const p = row.original;
        return (
          <div className="text-xs tabular-nums" dir="ltr">
            <span className="text-muted-foreground">{iqd(p.fromSalary)}</span> →{" "}
            <span className="font-medium text-money-positive">{p.toSalary != null ? iqd(p.toSalary) : "—"}</span>
            {p.toWage != null && (
              <div dir="rtl">
                <span className="mt-0.5 flex items-center justify-end gap-1 text-[11px] text-muted-foreground">
                  <Wallet aria-hidden className="size-3" /> حزمة أجر
                </span>
                <WageDiffList from={p.fromWage} to={p.toWage} />
              </div>
            )}
          </div>
        );
      },
    },
    { id: "effectiveDate", header: "التاريخ", accessorFn: (p) => p.effectiveDate, meta: { kind: "date" }, cell: ({ row }) => row.original.effectiveDate },
    { id: "reason", header: "السبب", accessorFn: (p) => p.reason ?? "—", meta: { wrap: true }, cell: ({ row }) => <span className="text-xs">{row.original.reason ?? "—"}</span> },
    {
      id: "status",
      header: "الحالة",
      accessorFn: (p) => promoStatusLabel(p.status),
      meta: { kind: "status" },
      cell: ({ row }) => (
        <span className={`inline-flex rounded-full px-2 py-0.5 text-[11px] font-medium ${promoStatusCls[row.original.status] ?? "bg-muted text-muted-foreground"}`}>
          {promoStatusLabel(row.original.status)}
        </span>
      ),
    },
    {
      id: "actions",
      header: "إجراء",
      enableSorting: false,
      meta: { kind: "actions" },
      cell: ({ row }) => {
        const p = row.original;
        const canReviewPromo = isOwner || Number(p.createdBy) !== Number(currentUserId);
        if (p.status === "approved") {
          return (
            <RowActions
              mode="auto"
              actions={[
                {
                  key: "reverse",
                  kind: "reverse",
                  label: "الغاء الترقية الخاطئة",
                  variant: "destructive",
                  gate: { module: "hr", level: "FULL" },
                  disabled: reversePromo.isPending || !canReviewPromo,
                  disabledReason: !canReviewPromo
                    ? "عكس الترقية المعتمدة يستلزم المالك او مراجعا مستقلا عن منشئها"
                    : ACTION_LABELS.cancelling,
                  onSelect: () => {
                    setReverseTarget(p);
                    setReverseReason("");
                  },
                },
              ]}
            />
          );
        }
        if (p.status !== "pending") return <span className="text-xs text-muted-foreground">—</span>;
        return (
          <RowActions
            mode="auto"
            actions={[
              {
                key: "approve",
                kind: "approve",
                label: "اعتماد",
                gate: { module: "hr", level: "FULL" },
                disabled: approvePromo.isPending || !canReviewPromo,
                disabledReason: !canReviewPromo ? "لا يمكن للطالب اعتماد طلبه بنفسه" : "جارٍ اعتماد الترقية",
                onSelect: async () => {
                  const diff = describeWageDiff(p.fromWage as WageProfileShape | null, p.toWage as WageProfileShape | null);
                  const wageNote = diff.length ? `\n\nتغييرات حزمة الأجر:\n${diff.map((r) => `• ${r.label}: ${r.before} ← ${r.after}`).join("\n")}` : "";
                  const titleNote = p.toTitle ? ` إلى «${p.toTitle}»` : "";
                  if (!(await confirm({ variant: "warning", title: "اعتماد الترقية", description: `اعتماد طلب «${p.employeeName}»${titleNote} يحدّث بيانات الموظف المالية.${wageNote}`, confirmText: "اعتماد" }))) return;
                  approvePromo.mutate({ id: p.id });
                },
              },
              {
                key: "reject",
                kind: "cancel",
                label: "رفض",
                variant: "destructive",
                gate: { module: "hr", level: "FULL" },
                disabled: rejectPromo.isPending || !canReviewPromo,
                disabledReason: !canReviewPromo ? "لا يمكن للطالب رفض طلبه بنفسه — استخدم الإلغاء" : ACTION_LABELS.rejecting,
                onSelect: () => { setRejectTarget(p); setRejectReason(""); },
              },
              {
                key: "cancel",
                kind: "cancel",
                label: "إلغاء الطلب",
                gate: { module: "hr", level: "FULL" },
                disabled: cancelPromo.isPending,
                disabledReason: ACTION_LABELS.cancelling,
                onSelect: async () => {
                  if (!(await confirm({ variant: "danger", title: "إلغاء طلب الترقية", description: `سيُلغى طلب ترقية «${p.employeeName}» قبل الاعتماد دون تعديل بيانات الموظف.`, confirmText: "إلغاء الطلب" }))) return;
                  cancelPromo.mutate({ id: p.id, reason: "أُلغي طلب الترقية قبل الاعتماد" });
                },
              },
            ]}
          />
        );
      },
    },
  ];

  return (
    <>
      <Card>
        <CardHeader>
          <ListToolbar
            title="سجل الترقيات"
            count={filteredPromos.length}
            loading={isLoading}
            search={{ value: query, onChange: onQueryChange, placeholder: "الموظف، المسمّى، السبب أو الحالة…" }}
            onResetFilters={() => onQueryChange("")}
            onRefresh={onRefetch}
            refreshing={isFetching}
            onPrint={printPromotions}
            exportSpec={{
              filename: "ترقيات-الموظفين",
              rows: filteredPromos,
              formats: ["xlsx", "csv"],
              columns: [
                { key: "employeeName", header: "الموظف" },
                { key: "fromTitle", header: "من مسمّى" },
                { key: "toTitle", header: "إلى مسمّى" },
                { key: "fromSalary", header: "الراتب السابق", money: true },
                { key: "toSalary", header: "الراتب الجديد", money: true },
                { key: "effectiveDate", header: "التاريخ" },
                { key: "reason", header: "السبب" },
                { key: "status", header: "الحالة", map: (p) => promoStatusLabel(p.status) },
              ],
            }}
          />
        </CardHeader>
        <CardContent className="p-0">
          <DataTable<PromoRow>
            columns={promoColumns}
            data={filteredPromos}
            searchable={false}
            externalFiltersActive={query.trim() !== ""}
            loading={isLoading}
            errorState={{ isError, message: "تعذّر تحميل الترقيات.", onRetry: onRefetch }}
            emptyText="لا ترقيات مسجّلة بعد."
            emptyFilteredState="لا ترقيات مطابقة للبحث."
          />
        </CardContent>
      </Card>

      <Dialog open={rejectTarget !== null} onOpenChange={(open) => { if (!open) { setRejectTarget(null); setRejectReason(""); } }}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader><DialogTitle>رفض طلب الترقية — {rejectTarget?.employeeName}</DialogTitle></DialogHeader>
          <div className="space-y-2 py-2">
            <Label htmlFor="promo-reject-reason">سبب الرفض</Label>
            <Textarea id="promo-reject-reason" rows={3} value={rejectReason} onChange={(e) => setRejectReason(e.target.value)} placeholder="سبب واضح يُوثَّق في سجل الترقيات..." />
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setRejectTarget(null)}>{ACTION_LABELS.cancel}</Button>
            <Button
              variant="destructive"
              disabled={rejectPromo.isPending || !rejectReason.trim()}
              onClick={() => { if (rejectTarget && rejectReason.trim()) rejectPromo.mutate({ id: rejectTarget.id, reason: rejectReason.trim() }); }}
            >
              {rejectPromo.isPending ? ACTION_LABELS.saving : "تأكيد الرفض"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog
        open={reverseTarget !== null}
        onOpenChange={(open) => {
          if (!open) {
            setReverseTarget(null);
            setReverseReason("");
          }
        }}
      >
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>
              الغاء الترقية المعتمدة الخاطئة — {reverseTarget?.employeeName}
            </DialogTitle>
          </DialogHeader>
          <div className="space-y-2 py-2">
            <Label htmlFor="promo-reverse-reason">سبب الغاء الترقية</Label>
            <Textarea
              id="promo-reverse-reason"
              rows={3}
              value={reverseReason}
              onChange={(e) => setReverseReason(e.target.value)}
              placeholder="وثق سبب التراجع عن الترقية المعتمدة واستعادة الاجر/المسمى السابق..."
            />
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setReverseTarget(null)}>
              {ACTION_LABELS.cancel}
            </Button>
            <Button
              variant="destructive"
              disabled={
                reversePromo.isPending || reverseReason.trim().length < 3
              }
              onClick={() => {
                if (reverseTarget && reverseReason.trim().length >= 3) {
                  reversePromo.mutate({
                    id: reverseTarget.id,
                    reason: reverseReason.trim(),
                  });
                }
              }}
            >
              {reversePromo.isPending ? ACTION_LABELS.saving : "تأكيد الغاء الترقية"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
