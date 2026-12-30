import { PageHeader } from "@/components/PageHeader";
import { DataTable } from "@/components/data-table/DataTable";
import {
  DigitalQuickIssuanceDialog,
  type DigitalRenewalPrefill,
} from "@/components/digitalCards/DigitalQuickIssuanceDialog";
import { IntlPhoneInput } from "@/components/form/IntlPhoneInput";
import { FilterField, ListToolbar } from "@/components/list";
import { UnifiedSearchInput } from "@/components/search/UnifiedSearchInput";
import { AppSelect } from "@/components/ui/AppSelect";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { useDebouncedValue } from "@/hooks/useDebouncedValue";
import { fmtBaghdadDate } from "@/lib/date";
import { useDigitalGiftOperationAccess } from "@/lib/digitalGiftOperationAccess";
import { fmtAr } from "@/lib/money";
import { notify } from "@/lib/notify";
import { trpc, type RouterOutputs } from "@/lib/trpc";
import { ACTION_LABELS } from "@shared/actionLabels";
import type { ColumnDef } from "@tanstack/react-table";
import { ExternalLink, Pencil, RefreshCw } from "lucide-react";
import { useMemo, useState } from "react";
import { Link } from "wouter";

type SubscriptionRow =
  RouterOutputs["digitalCards"]["sales"]["listSubscriptions"][number];
type StatusFilter = "ALL" | "ACTIVE" | "EXPIRING_SOON" | "EXPIRED" | "REVERSED";

const STATUS_LABEL: Record<SubscriptionRow["status"], string> = {
  ACTIVE: "نشط",
  EXPIRING_SOON: "ينتهي قريبا",
  EXPIRED: "منتهي",
  REVERSED: "معكوس",
};

const STATUS_BADGE: Record<SubscriptionRow["status"], string> = {
  ACTIVE: "badge-status-active",
  EXPIRING_SOON: "badge-status-pending",
  EXPIRED: "badge-status-cancelled",
  REVERSED: "bg-muted text-muted-foreground",
};

export default function DigitalSubscriptionsLog() {
  const digitalAccess = useDigitalGiftOperationAccess();
  const me = trpc.auth.me.useQuery();
  const canCrossBranches =
    me.data?.role === "admin" || me.data?.isOwner === true;

  const [branchFilter, setBranchFilter] = useState("");
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("ALL");
  const [scopeMode, setScopeMode] = useState<"SUBSCRIPTIONS" | "ALL">(
    "SUBSCRIPTIONS",
  );
  const [query, setQuery] = useState("");
  const debouncedQuery = useDebouncedValue(query.trim(), 250);
  const [renewalTarget, setRenewalTarget] =
    useState<DigitalRenewalPrefill | null>(null);
  const [editTarget, setEditTarget] = useState<SubscriptionRow | null>(null);
  const [editName, setEditName] = useState("");
  const [editPhone, setEditPhone] = useState("");
  const [editRef, setEditRef] = useState("");
  const [editReason, setEditReason] = useState("");
  const utils = trpc.useUtils();
  const canEditMetadata = digitalAccess.can(
    "digitalCards.sales.updateDetailMetadata",
    Boolean(me.data?.isOwner) ||
      ["admin", "manager", "accountant"].includes(me.data?.role ?? ""),
  );
  const canSell =
    digitalAccess.can(
      "digitalCards.sales.prepare",
      Boolean(me.data?.isOwner) ||
        ["admin", "manager", "cashier", "reception", "sales_rep"].includes(
          me.data?.role ?? "",
        ),
    ) &&
    digitalAccess.can(
      "digitalCards.sales.finalize",
      Boolean(me.data?.isOwner) ||
        ["admin", "manager", "cashier", "reception", "sales_rep"].includes(
          me.data?.role ?? "",
        ),
    );
  const updateMetadataMut =
    trpc.digitalCards.sales.updateDetailMetadata.useMutation({
      onSuccess: () => {
        notify.ok("حُدِّثت بيانات المشترك والمرجع دون مساس بالقيود المالية");
        setEditTarget(null);
        void utils.digitalCards.sales.listSubscriptions.invalidate();
      },
      onError: (err) => notify.err(err),
    });

  const branches = digitalAccess.query(
    "branches.list",
    trpc.branches.list.useQuery(undefined, {
      enabled: digitalAccess.can("branches.list") && canCrossBranches,
    }),
  );

  const listQuery = digitalAccess.query(
    "digitalCards.sales.listSubscriptions",
    trpc.digitalCards.sales.listSubscriptions.useQuery(
      {
        branchId: branchFilter ? Number(branchFilter) : undefined,
        status: statusFilter,
        subscriptionsOnly: scopeMode === "SUBSCRIPTIONS",
        q: debouncedQuery || undefined,
        limit: 200,
      },
      {
        enabled: digitalAccess.can("digitalCards.sales.listSubscriptions"),
      },
    ),
  );

  const rows = listQuery.data ?? [];

  const counts = useMemo(() => {
    let active = 0;
    let expiringSoon = 0;
    let expired = 0;
    for (const r of rows) {
      if (r.status === "ACTIVE") active += 1;
      else if (r.status === "EXPIRING_SOON") expiringSoon += 1;
      else if (r.status === "EXPIRED") expired += 1;
    }
    return { total: rows.length, active, expiringSoon, expired };
  }, [rows]);

  const columns = useMemo<ColumnDef<SubscriptionRow>[]>(
    () => [
      {
        accessorKey: "offeringName",
        header: "الاشتراك / البطاقة",
        cell: ({ row }) => {
          const r = row.original;
          return (
            <div className="max-w-xs whitespace-normal leading-snug">
              <div className="font-semibold">{r.offeringName}</div>
              <div className="text-xs text-muted-foreground">
                {r.providerName}
                {r.subscriptionDurationDays != null
                  ? ` · ${r.subscriptionDurationDays} يوم`
                  : ""}
              </div>
            </div>
          );
        },
      },
      {
        id: "subscriber",
        header: "المشترك والعميل",
        cell: ({ row }) => {
          const r = row.original;
          return (
            <div className="max-w-[14rem] space-y-0.5 whitespace-normal text-sm leading-snug">
              {r.studentName ? (
                <div className="font-medium">
                  {r.studentName}
                  {r.studentPhone ? (
                    <span
                      className="ms-1.5 font-mono text-xs text-muted-foreground"
                      dir="ltr"
                    >
                      ({r.studentPhone})
                    </span>
                  ) : null}
                </div>
              ) : null}
              <div className="text-xs text-muted-foreground">
                {r.customerName ? `العميل: ${r.customerName}` : "عميل نقدي"}
              </div>
            </div>
          );
        },
      },
      {
        id: "reference",
        header: "المرجع والفاتورة",
        cell: ({ row }) => {
          const r = row.original;
          return (
            <div className="space-y-0.5">
              <div className="font-mono text-xs" dir="ltr">
                {r.providerReference ? `#${r.providerReference}` : "—"}
              </div>
              <Link
                href={`/invoices/${r.invoiceId}`}
                className="inline-flex items-center gap-1 text-xs text-primary underline"
              >
                <span>{r.invoiceNumber}</span>
                <ExternalLink aria-hidden className="size-3" />
              </Link>
            </div>
          );
        },
      },
      {
        id: "dates",
        header: "بداية ونهاية الصلاحية",
        cell: ({ row }) => {
          const r = row.original;
          return (
            <div className="space-y-0.5 text-xs">
              <div>الإصدار: {fmtBaghdadDate(r.issuedAt)}</div>
              <div className="text-muted-foreground">
                {r.expiresAt
                  ? `الانتهاء: ${fmtBaghdadDate(r.expiresAt)}`
                  : "بلا مدة محددة"}
                {r.daysRemaining != null && r.status !== "REVERSED"
                  ? r.daysRemaining >= 0
                    ? ` (متبقي ${r.daysRemaining} يوم)`
                    : ` (منذ ${Math.abs(r.daysRemaining)} يوم)`
                  : ""}
              </div>
            </div>
          );
        },
      },
      {
        accessorKey: "sellPrice",
        header: "سعر البيع",
        cell: ({ row }) => (
          <span className="font-mono text-sm tabular-nums" dir="ltr">
            {fmtAr(row.original.sellPrice)} د.ع
          </span>
        ),
      },
      {
        accessorKey: "status",
        header: "الحالة",
        cell: ({ row }) => {
          const st = row.original.status;
          return (
            <span
              className={`inline-flex items-center rounded-full px-2.5 py-0.5 text-xs font-medium ${STATUS_BADGE[st]}`}
            >
              {STATUS_LABEL[st]}
            </span>
          );
        },
      },
      {
        id: "actions",
        header: "الإجراء",
        meta: { kind: "actions" },
        cell: ({ row }) => {
          const r = row.original;
          return (
            <div className="flex items-center gap-1.5 whitespace-nowrap">
              {canSell && (
                <Button
                  type="button"
                  size="sm"
                  variant={
                    r.status === "EXPIRED" || r.status === "EXPIRING_SOON"
                      ? "default"
                      : "outline"
                  }
                  onClick={() =>
                    setRenewalTarget({
                      branchId: r.branchId,
                      customerId: r.customerId,
                      offeringId: r.offeringId,
                      offeringName: r.offeringName,
                      providerId: r.providerId,
                      providerName: r.providerName,
                      studentName: r.studentName,
                      studentPhone: r.studentPhone,
                    })
                  }
                >
                  <RefreshCw aria-hidden className="me-1 size-3.5" />
                  <span>تجديد</span>
                </Button>
              )}
              {canEditMetadata && r.status !== "REVERSED" && (
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  aria-label="تعديل بيانات المشترك أو المرجع"
                  onClick={() => {
                    setEditTarget(r);
                    setEditName(r.studentName ?? "");
                    setEditPhone(r.studentPhone ?? "");
                    setEditRef(r.providerReference ?? "");
                    setEditReason("");
                  }}
                >
                  <Pencil aria-hidden className="me-1 size-3.5" />
                  <span>تعديل</span>
                </Button>
              )}
            </div>
          );
        },
      },
    ],
    [canEditMetadata],
  );

  return (
    <div className="space-y-3">
      <PageHeader
        title="سجل الاشتراكات والتجديد"
        description="متابعة صلاحية الاشتراكات التعليمية والبطاقات الصادرة وتجديدها بنقرة واحدة"
      />

      <div className="grid gap-2 sm:grid-cols-4">
        <Card className="py-0">
          <CardContent className="px-3 py-2">
            <p className="text-xs text-muted-foreground">إجمالي السجل</p>
            <p className="text-lg font-bold tabular-nums">{counts.total}</p>
          </CardContent>
        </Card>
        <Card className="py-0">
          <CardContent className="px-3 py-2">
            <p className="text-xs text-muted-foreground">اشتراكات نشطة</p>
            <p className="text-lg font-bold text-[var(--sem-pos)] tabular-nums">
              {counts.active}
            </p>
          </CardContent>
        </Card>
        <Card className="py-0">
          <CardContent className="px-3 py-2">
            <p className="text-xs text-muted-foreground">تنتهي خلال 7 ايام</p>
            <p className="text-lg font-bold text-[var(--sem-warn)] tabular-nums">
              {counts.expiringSoon}
            </p>
          </CardContent>
        </Card>
        <Card className="py-0">
          <CardContent className="px-3 py-2">
            <p className="text-xs text-muted-foreground">منتهية وتحتاج تجديدا</p>
            <p className="text-lg font-bold text-destructive tabular-nums">
              {counts.expired}
            </p>
          </CardContent>
        </Card>
      </div>

      <ListToolbar>
        <FilterField label="بحث بالمرجع او المشترك او الهاتف او الفاتورة" className="min-w-64 flex-1">
          <UnifiedSearchInput
            barcode={false}
            debounceMs={0}
            value={query}
            onChange={setQuery}
            placeholder="اسم المشترك، الهاتف، الرقم المرجعي، رقم الفاتورة..."
          />
        </FilterField>
        <FilterField label="الحالة">
          <AppSelect
            className="h-9 min-w-36"
            value={statusFilter}
            onValueChange={(v) => setStatusFilter(v as StatusFilter)}
          >
            <option value="ALL">كل الحالات</option>
            <option value="ACTIVE">نشط</option>
            <option value="EXPIRING_SOON">ينتهي قريبا</option>
            <option value="EXPIRED">منتهي</option>
            <option value="REVERSED">معكوس</option>
          </AppSelect>
        </FilterField>
        <FilterField label="النطاق">
          <AppSelect
            className="h-9 min-w-40"
            value={scopeMode}
            onValueChange={(v) =>
              setScopeMode(v as "SUBSCRIPTIONS" | "ALL")
            }
          >
            <option value="SUBSCRIPTIONS">الاشتراكات فقط</option>
            <option value="ALL">الاشتراكات والبطاقات</option>
          </AppSelect>
        </FilterField>
        {canCrossBranches && (
          <FilterField label="الفرع">
            <AppSelect
              className="h-9 min-w-36"
              value={branchFilter}
              onValueChange={setBranchFilter}
            >
              <option value="">كل الفروع</option>
              {(branches.data ?? []).map((b) => (
                <option key={b.id} value={String(b.id)}>
                  {b.name}
                </option>
              ))}
            </AppSelect>
          </FilterField>
        )}
      </ListToolbar>

      <DataTable
        columns={columns}
        data={rows}
        searchable={false}
        externalFiltersActive={
          Boolean(debouncedQuery) ||
          statusFilter !== "ALL" ||
          scopeMode !== "SUBSCRIPTIONS" ||
          Boolean(branchFilter)
        }
        loading={listQuery.isLoading}
        emptyText="لا توجد اشتراكات مطابقة للبحث"
      />

      <Dialog
        open={editTarget != null}
        onOpenChange={(open) => {
          if (!open) setEditTarget(null);
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              تعديل بيانات المشترك أو المرجع — {editTarget?.offeringName}
            </DialogTitle>
            <DialogDescription>
              تعديل إداري غير مالي؛ يحفظ سجل التدقيق ولا يغيّر مبالغ الفاتورة أو القيود.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3 text-sm">
            <div>
              <label htmlFor="sub-edit-name" className="mb-1 block text-xs font-bold">
                اسم المشترك / الطالب
              </label>
              <Input
                id="sub-edit-name"
                value={editName}
                onChange={(e) => setEditName(e.target.value)}
                placeholder="اسم المشترك..."
              />
            </div>
            <div>
              <label htmlFor="sub-edit-phone" className="mb-1 block text-xs font-bold">
                هاتف المشترك
              </label>
              <IntlPhoneInput
                id="sub-edit-phone"
                value={editPhone}
                onChange={setEditPhone}
                ariaLabel="هاتف المشترك"
              />
            </div>
            <div>
              <label htmlFor="sub-edit-ref" className="mb-1 block text-xs font-bold">
                الرقم المرجعي على جهاز المزوّد
              </label>
              <Input
                id="sub-edit-ref"
                dir="ltr"
                value={editRef}
                onChange={(e) => setEditRef(e.target.value)}
                placeholder="REF-..."
              />
            </div>
            <div>
              <label htmlFor="sub-edit-reason" className="mb-1 block text-xs font-bold">
                سبب التعديل <span className="text-destructive">*</span>
              </label>
              <Input
                id="sub-edit-reason"
                value={editReason}
                onChange={(e) => setEditReason(e.target.value)}
                placeholder="مثال: تصحيح خطأ إملائي في رقم هاتف الطالب..."
              />
            </div>
          </div>
          <DialogFooter className="gap-2">
            <Button
              type="button"
              variant="outline"
              disabled={updateMetadataMut.isPending}
              onClick={() => setEditTarget(null)}
            >
              إلغاء
            </Button>
            <Button
              type="button"
              disabled={updateMetadataMut.isPending || editReason.trim().length < 3}
              onClick={() => {
                if (!editTarget) return;
                updateMetadataMut.mutate({
                  detailId: editTarget.detailId,
                  invoiceId: editTarget.invoiceId,
                  studentName: editName.trim() || null,
                  studentPhone: editPhone.trim() || null,
                  providerReference: editRef.trim() || null,
                  reason: editReason.trim(),
                });
              }}
            >
              {updateMetadataMut.isPending ? ACTION_LABELS.saving : ACTION_LABELS.save}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <DigitalQuickIssuanceDialog
        open={renewalTarget != null}
        onOpenChange={(next) => {
          if (!next) setRenewalTarget(null);
        }}
        initialMode="SALE"
        renewalPrefill={renewalTarget}
      />
    </div>
  );
}
