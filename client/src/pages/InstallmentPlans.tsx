// بند 12أ (٧/٧): شاشة الأقساط والصكوك الآجلة — تبويب «الأقساط» في محور العملاء.
//
// الخطة = جدولة تحصيل فوق ذمة العميل القائمة (لا قيد عند الانشاء)؛ سداد كل قسط ينشئ
// سند قبض حقيقيا بالمسار الموحد وينفذ فورا عند التحصيل في الوردية او الخزينة.
import { useMemo, useRef, useState } from "react";
import {
  CalendarPlus,
  Download,
  FileText,
  Plus,
  RotateCcw,
  Printer,
} from "lucide-react";
import { trpc, type RouterOutputs } from "@/lib/trpc";
import { notify } from "@/lib/notify";
import { D, fmt } from "@/lib/money";
import { getDeviceCode } from "@/lib/offline/outbox";
import { POS_METHODS, type PosPaymentMethod } from "@/lib/paymentMethod";
import { ACTION_LABELS } from "@shared/actionLabels";
import { useOperationPermission } from "@/hooks/useOperationPermission";
import {
  canUserCrossBranches,
  resolveScopedBranchFilter,
} from "@/components/form/ScopedBranchSelect";
import { fetchAllPaged } from "@/lib/fetchAllRows";
import { exportRows } from "@/lib/export";
import { reservePrintWindow, releaseReservedPrintWindow, preopenDocumentWindow } from "@/lib/printing/brand";
import { printInvoicePaymentReceipt } from "@/lib/printing/cashierLifecycleReceipts";
import { PageHeader } from "@/components/PageHeader";
import { LoadingState, ErrorState } from "@/components/PageState";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { UnifiedSearchInput } from "@/components/search/UnifiedSearchInput";
import { AppSelect } from "@/components/ui/AppSelect";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { ScrollTableShell } from "@/components/table/ScrollTableShell";
import { MoneyInput } from "@/components/form/MoneyInput";
import { SmartCustomerInput, type SmartCustomerValue } from "@/components/form/SmartCustomerInput";
import { ImageUploader, type ImageItem } from "@/components/form/ImageUploader";
import { CustomerDossierDrawer } from "@/components/crm/CustomerDossierDrawer";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { DueSoonSection } from "@/components/installments/DueSoonSection";
import { PlanDetailDialog } from "@/components/installments/PlanDetailDialog";
import { PlansTable } from "@/components/installments/PlansTable";
import { printDueSoonReport } from "@/components/installments/installmentReportPrint";
import {
  type PlanRow,
  type PlanLine,
  type DueRow,
  type PendingExternalPayment,
  PLAN_STATUS_AR,
  LINE_STATUS_AR,
  StatusBadge,
} from "@/components/installments/installmentTypes";

type PayTarget = {
  lineId: number;
  branchId: number;
  seq: number;
  amount: string;
  kind: string;
  checkNumber: string | null;
  externalApproval?: PendingExternalPayment;
};

const EMPTY_CUSTOMER: SmartCustomerValue = { customerId: null, name: "", phone: null, isNew: false };

const BAGHDAD_OFFSET_MS = 3 * 60 * 60 * 1000;
const toBaghdadYmd = (val: Date | string = new Date()) => {
  const d = val instanceof Date ? val : new Date(val);
  if (Number.isNaN(d.getTime())) return String(val).slice(0, 10);
  return new Date(d.getTime() + BAGHDAD_OFFSET_MS).toISOString().slice(0, 10);
};
const todayYmd = () => toBaghdadYmd(new Date());
const addDays = (ymd: string, days: number) => {
  const d = new Date(`${ymd}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
};

/* ============================ الصفحة ============================ */

export default function InstallmentPlans() {
  const utils = trpc.useUtils();
  const me = trpc.auth.me.useQuery();
  const isCrossBranchUser: boolean = canUserCrossBranches(me.data);
  const canCreatePlan = useOperationPermission("installments.create").allowed;
  const branches = trpc.branches.list.useQuery(undefined, { enabled: isCrossBranchUser });

  // فلاتر القائمة
  const [branchFilter, setBranchFilter] = useState<number | undefined>(undefined);
  const [statusFilter, setStatusFilter] = useState<"" | "ACTIVE" | "COMPLETED" | "CANCELLED">("");
  const [customerFilter, setCustomerFilter] = useState<SmartCustomerValue>(EMPTY_CUSTOMER);
  // بحث برقم خطة/رقم صك + مدى تاريخ الإنشاء — installmentRouter.list يدعمهما فعلياً (بحثٌ محدود
  // بأوّل ٢٠٠ خطة مطابقة لبقية الفلاتر — راجع تعليق الراوتر).
  const [q, setQ] = useState("");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [offset, setOffset] = useState(0);
  const LIMIT = 50;
  // نافذة «المستحقّ قريباً» قابلة للضبط — الخادم يدعم حتى ٩٠ يوماً (installments.dueSoon).
  const [dueSoonDays, setDueSoonDays] = useState(7);

  const scopedBranchId: number | undefined = isCrossBranchUser
    ? resolveScopedBranchFilter(me.data, branchFilter)
    : undefined;

  const listInput = {
    branchId: scopedBranchId,
    status: statusFilter || undefined,
    customerId: customerFilter.customerId ?? undefined,
    q: q.trim() || undefined,
    from: from || undefined,
    to: to || undefined,
    limit: LIMIT,
    offset,
  };
  const list = trpc.installments.list.useQuery(listInput, { staleTime: 15_000 });
  const due = trpc.installments.dueSoon.useQuery(
    { branchId: scopedBranchId, days: dueSoonDays },
    { staleTime: 15_000 },
  );
  const pendingExternal =
    trpc.installments.pendingExternalPayments.useQuery(
      { branchId: scopedBranchId, limit: 100 },
      { staleTime: 10_000 },
    );

  const [createOpen, setCreateOpen] = useState(false);
  const [detailPlanId, setDetailPlanId] = useState<number | null>(null);
  const [payTarget, setPayTarget] = useState<PayTarget | null>(null);
  const [dossierCustomerId, setDossierCustomerId] = useState<number | null>(null);
  const [isPrintingDue, setIsPrintingDue] = useState(false);

  async function handlePrintDueSoonReport() {
    setIsPrintingDue(true);
    const reserved = reservePrintWindow("width=900,height=1100");
    try {
      let allDue: DueRow[] = [];
      const currentList = due.data ?? [];
      if (currentList.length < 200) {
        allDue = currentList;
      } else {
        const pageSize = 500;
        let pageOffset = 0;
        while (true) {
          const batch = (await utils.installments.dueSoon.fetch({
            branchId: scopedBranchId,
            days: dueSoonDays,
            limit: pageSize,
            offset: pageOffset,
          })) as DueRow[];
          allDue.push(...batch);
          if (batch.length < pageSize) break;
          pageOffset += batch.length;
        }
      }
      if (allDue.length === 0) {
        if (reserved) releaseReservedPrintWindow();
        notify.err("لا توجد أقساط مستحقة للطباعة");
        return;
      }
      const ok = printDueSoonReport(allDue, dueSoonDays);
      if (!ok) {
        if (reserved) releaseReservedPrintWindow();
        notify.err("تعذّر فتح نافذة الطباعة — تحقّق من مانع النوافذ المنبثقة");
      }
    } catch (e) {
      if (reserved) releaseReservedPrintWindow();
      notify.err(e);
    } finally {
      setIsPrintingDue(false);
    }
  }

  async function invalidateAll() {
    await Promise.all([
      utils.installments.list.invalidate(),
      utils.installments.dueSoon.invalidate(),
      utils.installments.get.invalidate(),
      utils.installments.pendingExternalPayments.invalidate(),
    ]);
  }

  return (
    <div className="space-y-4 p-4">
      <PageHeader
        title="الأقساط"
        description="جدولة تحصيل ذمّة العميل بدفعات مجدولة — سداد كل قسط يُنشئ سند قبض حقيقياً موثقاً."
        actions={
          canCreatePlan ? (
            <Button onClick={() => setCreateOpen(true)} className="gap-1.5">
              <Plus className="size-4" aria-hidden /> خطة اقساط جديدة
            </Button>
          ) : undefined
        }
      />

      {/* المستحقّ قريباً — طابور التحصيل */}
      <DueSoonSection
        rows={due.data ?? []}
        isLoading={due.isLoading}
        days={dueSoonDays}
        onDaysChange={setDueSoonDays}
        onPay={(r) => setPayTarget({ lineId: r.lineId, branchId: r.branchId, seq: r.seq, amount: r.remainingAmount, kind: r.kind, checkNumber: r.checkNumber })}
        onOpenDossier={setDossierCustomerId}
      />

      <PendingExternalPaymentsPanel
        rows={pendingExternal.data ?? []}
        isLoading={pendingExternal.isLoading}
        isError={pendingExternal.isError}
        onRetry={() => void pendingExternal.refetch()}
        onOpen={(row) =>
          setPayTarget({
            lineId: row.lineId,
            branchId: row.branchId,
            seq: row.lineSeq,
            amount: row.amount,
            kind: "CASH",
            checkNumber: null,
            externalApproval: row,
          })
        }
      />

      {/* فلاتر */}
      <div className="flex flex-wrap items-end gap-3">
        {isCrossBranchUser && (
          <div className="space-y-1">
            <Label htmlFor="inst-branch-filter" className="text-xs">الفرع</Label>
            <AppSelect
              id="inst-branch-filter"
              aria-label="الفرع"
              value={String(branchFilter ?? "")}
              onValueChange={(value) => { setBranchFilter(value ? Number(value) : undefined); setOffset(0); }}
              className="h-9 border-input px-3 text-sm focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
            >
              <option value="">كل الفروع</option>
              {(branches.data ?? []).map((b) => (
                <option key={b.id} value={b.id}>{b.name}</option>
              ))}
            </AppSelect>
          </div>
        )}
        <div className="space-y-1">
          <Label htmlFor="inst-status-filter" className="text-xs">الحالة</Label>
          <AppSelect
            id="inst-status-filter"
            aria-label="الحالة"
            value={statusFilter}
            onValueChange={(value) => { setStatusFilter(value as typeof statusFilter); setOffset(0); }}
            className="h-9 border-input px-3 text-sm focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
          >
            <option value="">كل الحالات</option>
            <option value="ACTIVE">نشطة</option>
            <option value="COMPLETED">مكتملة</option>
            <option value="CANCELLED">ملغاة</option>
          </AppSelect>
        </div>
        <div className="min-w-64 flex-1 max-w-sm space-y-1">
          <Label className="text-xs">العميل</Label>
          <SmartCustomerInput
            value={customerFilter}
            onChange={(v) => { setCustomerFilter(v); setOffset(0); }}
            placeholder="فلترة بعميل معيّن…"
          />
        </div>
        <div className="min-w-48 space-y-1">
          <Label className="text-xs">بحث (رقم خطة/رقم صك)</Label>
          <UnifiedSearchInput
            barcode={false}
            debounceMs={0}
            value={q}
            onChange={(val) => { setQ(val); setOffset(0); }}
            placeholder="مثال: 42 أو رقم الصك…"
            className="h-9"
          />
        </div>
        <div className="space-y-1">
          <Label htmlFor="inst-from-date" className="text-xs">أُنشئت من</Label>
          <Input id="inst-from-date" aria-label="أُنشئت من" type="date" dir="ltr" value={from} onChange={(e) => { setFrom(e.target.value); setOffset(0); }} className="h-9" />
        </div>
        <div className="space-y-1">
          <Label htmlFor="inst-to-date" className="text-xs">أُنشئت إلى</Label>
          <Input id="inst-to-date" aria-label="أُنشئت إلى" type="date" dir="ltr" value={to} onChange={(e) => { setTo(e.target.value); setOffset(0); }} className="h-9" />
        </div>
        <Button variant="outline" size="sm" onClick={() => list.refetch()} className="gap-1.5">
          <RotateCcw className="size-3.5" aria-hidden /> تحديث
        </Button>
        <Button
          variant="outline"
          size="sm"
          className="gap-1.5"
          onClick={handlePrintDueSoonReport}
          disabled={isPrintingDue || !due.data || due.data.length === 0}
        >
          <Printer className="size-3.5" aria-hidden /> {isPrintingDue ? "جارٍ تجهيز التقرير…" : "طباعة طابور التحصيل"}
        </Button>
        <Button
          variant="outline"
          size="sm"
          className="gap-1.5"
          onClick={() =>
            exportRows(
              () =>
                fetchAllPaged<PlanRow>(
                  (pageOffset, pageLimit) =>
                    utils.installments.list
                      .fetch({ ...listInput, limit: pageLimit, offset: pageOffset })
                      .then((r) => ({ rows: r.rows, total: r.hasMore ? undefined : pageOffset + r.rows.length })),
                  { pageSize: 200 },
                ),
              {
                filename: "خطط-الأقساط",
                title: "خطط الأقساط",
                columns: [
                  { key: "id", header: "رقم الخطة" },
                  { key: "customerName", header: "العميل" },
                  { key: "totalAmount", header: "الإجمالي", money: true, map: (r) => Number(r.totalAmount) },
                  { key: "downPayment", header: "الدفعة الأولى", money: true, map: (r) => Number(r.downPayment) },
                  { key: "paidAmount", header: "المدفوع", money: true, map: (r) => Number(r.paidAmount) },
                  { key: "status", header: "الحالة", map: (r) => PLAN_STATUS_AR[r.status]?.label ?? r.status },
                  { key: "nextDueDate", header: "القسط القادم", map: (r) => r.nextDueDate ?? "" },
                  { key: "createdAt", header: "انشئت", map: (r) => (r.createdAt ? toBaghdadYmd(r.createdAt) : "") },
                ],
              },
            )
          }
        >
          <Download className="size-3.5" aria-hidden /> تصدير Excel
        </Button>
        <Button
          variant="outline"
          size="sm"
          className="gap-1.5"
          onClick={() =>
            exportRows(
              () =>
                fetchAllPaged<PlanRow>(
                  (pageOffset, pageLimit) =>
                    utils.installments.list
                      .fetch({ ...listInput, limit: pageLimit, offset: pageOffset })
                      .then((r) => ({ rows: r.rows, total: r.hasMore ? undefined : pageOffset + r.rows.length })),
                  { pageSize: 200 },
                ),
              {
                filename: "خطط-الأقساط",
                title: "خطط الأقساط",
                format: "csv",
                columns: [
                  { key: "id", header: "رقم الخطة" },
                  { key: "customerName", header: "العميل" },
                  { key: "totalAmount", header: "الإجمالي", money: true, map: (r) => Number(r.totalAmount) },
                  { key: "downPayment", header: "الدفعة الأولى", money: true, map: (r) => Number(r.downPayment) },
                  { key: "paidAmount", header: "المدفوع", money: true, map: (r) => Number(r.paidAmount) },
                  { key: "status", header: "الحالة", map: (r) => PLAN_STATUS_AR[r.status]?.label ?? r.status },
                  { key: "nextDueDate", header: "القسط القادم", map: (r) => r.nextDueDate ?? "" },
                  { key: "createdAt", header: "انشئت", map: (r) => (r.createdAt ? toBaghdadYmd(r.createdAt) : "") },
                ],
              },
            )
          }
        >
          <Download className="size-3.5" aria-hidden /> تصدير CSV
        </Button>
      </div>

      {/* جدول الخطط */}
      <PlansTable
        rows={list.data?.rows ?? []}
        hasMore={list.data?.hasMore ?? false}
        isLoading={list.isLoading}
        isError={list.isError}
        refetch={() => list.refetch()}
        onDetail={setDetailPlanId}
        onOpenDossier={setDossierCustomerId}
        offset={offset}
        limit={LIMIT}
        onPage={(next) => setOffset(next)}
        externalFiltersActive={Boolean((isCrossBranchUser && branchFilter) || statusFilter || customerFilter.customerId || q || from || to)}
      />

      {/* حوار الإنشاء */}
      {canCreatePlan && (
        <CreatePlanDialog
          open={createOpen}
          onClose={() => setCreateOpen(false)}
          canCrossBranches={isCrossBranchUser}
          branches={branches.data ?? []}
          myBranchId={me.data?.branchId != null ? Number(me.data.branchId) : null}
          onCreated={async () => { setCreateOpen(false); await invalidateAll(); }}
        />
      )}

      {/* حوار التفاصيل */}
      {detailPlanId != null && (
        <PlanDetailDialog
          planId={detailPlanId}
          onClose={() => setDetailPlanId(null)}
          onPay={(l, planBranchId) => setPayTarget({ lineId: l.id, branchId: planBranchId, seq: l.seq, amount: l.remainingAmount, kind: l.kind, checkNumber: l.checkNumber })}
          onChanged={invalidateAll}
          onOpenDossier={setDossierCustomerId}
        />
      )}

      {/* حوار السداد */}
      {payTarget != null && (
        <PayLineDialog
          target={payTarget}
          onClose={() => setPayTarget(null)}
          onDone={async () => { setPayTarget(null); await invalidateAll(); }}
        />
      )}

      {/* ملف الزبون الموحّد */}
      <CustomerDossierDrawer
        customerId={dossierCustomerId}
        open={dossierCustomerId != null}
        onClose={() => setDossierCustomerId(null)}
      />
    </div>
  );
}

/* ============================ اعتماد التحصيل غير النقدي ============================ */

function PendingExternalPaymentsPanel({
  rows,
  isLoading,
  isError,
  onRetry,
  onOpen,
}: {
  rows: PendingExternalPayment[];
  isLoading: boolean;
  isError: boolean;
  onRetry: () => void;
  onOpen: (row: PendingExternalPayment) => void;
}) {
  return (
    <Card>
      <CardHeader className="pb-2">
        <CardTitle className="text-base">اعتماد التحصيل غير النقدي</CardTitle>
      </CardHeader>
      <CardContent className="space-y-2">
        {isLoading ? (
          <LoadingState className="rounded-md border p-4" />
        ) : isError ? (
          <ErrorState
            className="rounded-md border border-destructive/30 p-4"
            message="تعذّر تحميل طابور الاعتماد."
            onRetry={onRetry}
          />
        ) : rows.length === 0 ? (
          <div className="rounded-md border border-dashed p-4 text-sm text-muted-foreground">
            لا توجد محاولات غير نقدية بانتظار الاعتماد أو السداد.
          </div>
        ) : (
          rows.map((row) => (
            <div
              key={row.attemptId}
              className="flex flex-wrap items-center justify-between gap-3 rounded-md border p-3"
            >
              <div className="min-w-0 space-y-1 text-sm">
                <p className="font-medium">
                  القسط #{row.lineSeq} — {row.customerName} — {fmt(row.amount)} د.ع
                </p>
                <p className="text-xs text-muted-foreground" dir="auto">
                  {row.paymentMethod} · المرجع {row.reference} · أنشأها {row.createdByName}
                </p>
              </div>
              <Button
                type="button"
                size="sm"
                variant={row.canConfirm || row.canSettle ? "default" : "outline"}
                disabled={!row.canConfirm && !row.canSettle}
                onClick={() => onOpen(row)}
              >
                {row.canSettle
                  ? "إكمال السداد"
                  : row.canConfirm
                    ? "اعتماد ومتابعة"
                    : "بانتظار موظف مستقل"}
              </Button>
            </div>
          ))
        )}
      </CardContent>
    </Card>
  );
}



/* ============================ حوار إنشاء خطة ============================ */

interface DraftLine {
  dueDate: string;
  amount: string;
}

function CreatePlanDialog({
  open,
  onClose,
  canCrossBranches,
  branches,
  myBranchId,
  onCreated,
}: {
  open: boolean;
  onClose: () => void;
  canCrossBranches: boolean;
  branches: { id: number; name: string }[];
  myBranchId: number | null;
  onCreated: () => Promise<void> | void;
}) {
  const [customer, setCustomer] = useState<SmartCustomerValue>(EMPTY_CUSTOMER);
  const [branchId, setBranchId] = useState<number | null>(null);
  const [invoiceId, setInvoiceId] = useState<number | null>(null);
  const [total, setTotal] = useState("");
  const [count, setCount] = useState(3);
  const [firstDue, setFirstDue] = useState(addDays(todayYmd(), 30));
  const [intervalDays, setIntervalDays] = useState(30);
  const [notes, setNotes] = useState("");
  const [lines, setLines] = useState<DraftLine[]>([]);
  const [createClientRequestId, setCreateClientRequestId] = useState(() => crypto.randomUUID());

  const effectiveBranch = canCrossBranches ? (branchId ?? myBranchId ?? branches[0]?.id ?? null) : myBranchId;
  const invoiceOptions = trpc.sales.list.useQuery(
    {
      customerId: customer.customerId ?? undefined,
      branchId: effectiveBranch ?? undefined,
      balanceState: "OUTSTANDING",
      limit: 100,
    },
    {
      enabled: customer.customerId != null && effectiveBranch != null,
      staleTime: 15_000,
    },
  );

  function invoiceOutstanding(inv: { total: string | null; paidAmount: string | null; returnedTotal: string | null }) {
    return D(inv.total ?? "0").minus(D(inv.paidAmount ?? "0")).minus(D(inv.returnedTotal ?? "0"));
  }

  const create = trpc.installments.create.useMutation({
    onSuccess: async (r) => {
      notify.ok(`أُنشئت خطة الأقساط #${r.planId}`);
      resetForm();
      await onCreated();
    },
    onError: (e) => notify.err(e.message || "تعذّر إنشاء الخطة"),
  });

  function resetForm() {
    setCustomer(EMPTY_CUSTOMER);
    setInvoiceId(null);
    setTotal("");
    setCount(3);
    setFirstDue(addDays(todayYmd(), 30));
    setIntervalDays(30);
    setNotes("");
    setLines([]);
    setCreateClientRequestId(crypto.randomUUID());
  }

  /** توليد أسطر متساوية: الإجمالي ÷ العدد، والسطر الأخير يمتصّ فرق التقريب ⇒ Σ مطابق دائماً. */
  function generateLines() {
    const n = Math.max(1, Math.min(60, Math.floor(count)));
    const remaining = D(total);
    if (remaining.lte(0)) {
      notify.err("إجمالي الخطة يجب أن يكون موجباً");
      return;
    }
    const per = remaining.div(n).toDecimalPlaces(2, 1 /* ROUND_DOWN */);
    const last = remaining.minus(per.times(n - 1)).toDecimalPlaces(2);
    const next: DraftLine[] = [];
    for (let i = 0; i < n; i++) {
      next.push({
        dueDate: addDays(firstDue, i * Math.max(1, intervalDays)),
        amount: (i === n - 1 ? last : per).toFixed(2),
      });
    }
    setLines(next);
  }

  function updateLine(i: number, patch: Partial<DraftLine>) {
    setLines((prev) => prev.map((l, idx) => (idx === i ? { ...l, ...patch } : l)));
  }

  const linesSum = useMemo(() => lines.reduce((acc, l) => acc.plus(D(l.amount || "0")), D(0)), [lines]);
  const scheduled = linesSum;
  const diff = D(total || "0").minus(scheduled);
  const sumMatches = total !== "" && lines.length > 0 && diff.isZero();
  const datesAscending = lines.every((l, i) => i === 0 || l.dueDate >= lines[i - 1].dueDate);
  const canSubmit =
    customer.customerId != null &&
    invoiceId != null &&
    effectiveBranch != null &&
    sumMatches &&
    datesAscending &&
    lines.every((l) => l.dueDate && D(l.amount || "0").gt(0)) &&
    !create.isPending;

  function submit() {
    if (!canSubmit || customer.customerId == null || effectiveBranch == null || invoiceId == null) return;
    create.mutate({
      clientRequestId: createClientRequestId,
      customerId: customer.customerId,
      invoiceId,
      branchId: effectiveBranch,
      totalAmount: D(total).toFixed(2),
      notes: notes.trim() || undefined,
      lines: lines.map((l) => ({
        dueDate: l.dueDate,
        amount: D(l.amount).toFixed(2),
      })),
    });
  }

  return (
    <Dialog open={open} onOpenChange={(o) => { if (!o) { resetForm(); onClose(); } }}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-3xl">
        <DialogHeader>
          <DialogTitle>خطة أقساط جديدة</DialogTitle>
          <DialogDescription>
            جدولة تحصيل فوق ذمّة العميل القائمة — لا قيد محاسبي عند الإنشاء؛ كل سداد لاحق يُنشئ سند قبض حقيقياً.
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1 sm:col-span-2">
              <Label>العميل *</Label>
              <SmartCustomerInput
                value={customer}
                onChange={(next) => {
                  setCustomer(next);
                  setInvoiceId(null);
                  setTotal("");
                  setLines([]);
                }}
                placeholder="ابحث عن عميل قائم…"
              />
              {customer.isNew && (
                <p className="text-xs text-destructive">اختر عميلاً قائماً — خطة الأقساط تتطلب عميلاً مسجَّلاً.</p>
              )}
            </div>
            {canCrossBranches && (
              <div className="space-y-1">
                <Label htmlFor="inst-create-branch">الفرع *</Label>
                <AppSelect
                  id="inst-create-branch"
                  aria-label="الفرع"
                  value={String(effectiveBranch ?? "")}
                  onValueChange={(value) => {
                    setBranchId(value ? Number(value) : null);
                    setInvoiceId(null);
                    setTotal("");
                    setLines([]);
                  }}
                  className="h-9 border-input px-3 text-sm focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                >
                  {branches.map((b) => (
                    <option key={b.id} value={b.id}>{b.name}</option>
                  ))}
                </AppSelect>
              </div>
            )}
            {!canCrossBranches && effectiveBranch == null && (
              <p className="rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2 text-xs text-destructive sm:col-span-2">
                لا يمكن انشاء خطة اقساط لان حسابك غير مسند الى فرع — راجع الادارة لاسناد الفرع لحسابك.
              </p>
            )}
            <div className="space-y-1 sm:col-span-2">
              <Label>الفاتورة المستحقّة *</Label>
              <AppSelect
                searchable searchPlaceholder="ابحث برقم الفاتورة..." value={invoiceId == null ? "" : String(invoiceId)}
                onValueChange={(value) => {
                  const nextId = value ? Number(value) : null;
                  setInvoiceId(nextId);
                  const selected = (invoiceOptions.data ?? []).find((inv) => Number(inv.id) === nextId);
                  setTotal(selected ? invoiceOutstanding(selected).toFixed(2) : "");
                  setLines([]);
                }}
                aria-label="الفاتورة المستحقة لخطة الأقساط"
                disabled={customer.customerId == null || invoiceOptions.isLoading}
              >
                <option value="">اختر فاتورة مستحقّة</option>
                {(invoiceOptions.data ?? []).map((inv) => {
                  const outstanding = invoiceOutstanding(inv);
                  return (
                    <option key={Number(inv.id)} value={String(inv.id)}>
                      فاتورة #{inv.invoiceNumber} — متبقٍّ {fmt(outstanding.toFixed(2))} د.ع
                    </option>
                  );
                })}
              </AppSelect>
              {invoiceOptions.isError && (
                <p className="text-xs text-destructive">تعذّر تحميل فواتير العميل؛ أعد المحاولة قبل إنشاء الخطة.</p>
              )}
              {effectiveBranch != null && customer.customerId != null && !invoiceOptions.isLoading && !invoiceOptions.isError && (invoiceOptions.data ?? []).length === 0 && (
                <p className="text-xs text-muted-foreground">لا توجد فاتورة حية بمبلغ متبق لهذا العميل في الفرع المحدد.</p>
              )}
            </div>
            <div className="space-y-1">
              <Label>إجمالي الخطة الحي (د.ع)</Label>
              <MoneyInput value={total} onChange={() => {}} ariaLabel="إجمالي الخطة الحي" readOnly />
              <p className="text-2xs text-muted-foreground">مشتق من إجمالي الفاتورة ناقص المدفوع والمرتجع، ويُعاد التحقق منه عند الحفظ تحت القفل.</p>
            </div>
            <div className="space-y-1 sm:col-span-2">
              <p className="rounded-md bg-muted/50 px-3 py-2 text-xs text-muted-foreground">
                لدفعةٍ أولى: سجّلها <span className="font-medium">سندَ قبضٍ نقديٍّ</span> أولاً (لا دينار بلا سند)، ثم أنشئ الخطة على المتبقّي — الخطة تُجدوَل على الإجمالي أعلاه بالكامل.
              </p>
            </div>
          </div>

          {/* مولّد الأقساط */}
          <div className="rounded-lg border bg-muted/30 p-3">
            <div className="flex flex-wrap items-end gap-3">
              <div className="space-y-1">
                <Label htmlFor="inst-count" className="text-xs">عدد الأقساط</Label>
                <Input
                  id="inst-count"
                  aria-label="عدد الأقساط"
                  type="number"
                  min={1}
                  max={60}
                  value={count}
                  onChange={(e) => setCount(Number(e.target.value))}
                  className="h-9 w-24"
                  dir="ltr"
                />
              </div>
              <div className="space-y-1">
                <Label htmlFor="inst-first-due" className="text-xs">أول استحقاق</Label>
                <Input id="inst-first-due" aria-label="أول استحقاق" type="date" value={firstDue} min={todayYmd()} onChange={(e) => setFirstDue(e.target.value)} className="h-9 w-40" dir="ltr" />
              </div>
              <div className="space-y-1">
                <Label htmlFor="inst-interval-days" className="text-xs">الفاصل (أيام)</Label>
                <Input
                  id="inst-interval-days"
                  aria-label="الفاصل بالأيام"
                  type="number"
                  min={1}
                  max={365}
                  value={intervalDays}
                  onChange={(e) => setIntervalDays(Number(e.target.value))}
                  className="h-9 w-24"
                  dir="ltr"
                />
              </div>
              <Button type="button" variant="secondary" onClick={generateLines} disabled={!total || D(total).lte(0)} className="gap-1.5">
                <CalendarPlus className="size-4" aria-hidden /> توليد أسطر متساوية
              </Button>
            </div>
            <p className="mt-2 text-xs text-muted-foreground">
              تُولَّد أسطر متساوية قابلة للتحرير سطراً-سطراً (تاريخ/مبلغ) — السطر الأخير يمتصّ فرق التقريب.
            </p>
          </div>

          {/* محرّر الأسطر */}
          {lines.length > 0 && (
            <div className="space-y-2">
              <ScrollTableShell maxHeightClass="max-h-72">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead className="text-center">#</TableHead>
                      <TableHead className="text-center">الاستحقاق</TableHead>
                      <TableHead className="text-center">المبلغ</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {lines.map((l, i) => (
                      <TableRow key={i}>
                        <TableCell className="text-center tabular-nums">{i + 1}</TableCell>
                        <TableCell>
                          <Input aria-label={`تاريخ استحقاق القسط ${i + 1}`} type="date" value={l.dueDate} onChange={(e) => updateLine(i, { dueDate: e.target.value })} className="h-8 w-36" dir="ltr" />
                        </TableCell>
                        <TableCell>
                          <MoneyInput value={l.amount} onChange={(v) => updateLine(i, { amount: v })} className="h-8 w-32" ariaLabel={`مبلغ القسط ${i + 1}`} />
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </ScrollTableShell>

              {/* تحقّق حيّ للمجموع */}
              <div
                className={`rounded-md border p-2 text-sm tabular-nums ${sumMatches ? "border-[var(--sem-pos)]/40 bg-[var(--sem-pos-bg)] text-[var(--sem-pos)]" : "border-destructive/40 bg-destructive/5 text-destructive"}`}
                role="status"
              >
                مجموع الأقساط <span dir="ltr">{fmt(scheduled.toFixed(2))}</span>
                {sumMatches ? (
                  <span className="ms-2 font-semibold">يطابق الإجمالي</span>
                ) : (
                  <span className="ms-2 font-semibold">لا يطابق الإجمالي <span dir="ltr">{fmt(total || "0")}</span> — الفرق <span dir="ltr">{fmt(diff.toFixed(2))}</span></span>
                )}
              </div>
              {!datesAscending && <p className="text-xs text-destructive">تواريخ الأقساط يجب أن تكون متصاعدة.</p>}
            </div>
          )}

          <div className="space-y-1">
            <Label htmlFor="inst-plan-notes">ملاحظات</Label>
            <Textarea id="inst-plan-notes" aria-label="ملاحظات" value={notes} onChange={(e) => setNotes(e.target.value)} rows={2} maxLength={1000} placeholder="اتفاق التقسيط، ضمانات، …" />
          </div>
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={() => { resetForm(); onClose(); }}>إلغاء</Button>
          <Button onClick={submit} disabled={!canSubmit}>
            {create.isPending ? ACTION_LABELS.saving : "إنشاء الخطة"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}


/* ============================ حوار السداد ============================ */

function PayLineDialog({
  target,
  onClose,
  onDone,
}: {
  target: PayTarget;
  onClose: () => void;
  onDone: () => Promise<void> | void;
}) {
  const approval = target.externalApproval;
  const [clientRequestId] = useState(() => crypto.randomUUID());
  const [method, setMethod] = useState<PosPaymentMethod>(
    (approval?.paymentMethod as PosPaymentMethod | undefined) ?? "CASH",
  );
  const [reference, setReference] = useState(approval?.reference ?? "");
  const [cardLastFour, setCardLastFour] = useState("");
  const [note, setNote] = useState("");
  const [attachment, setAttachment] = useState<ImageItem[]>([]);
  const [externalAttempt, setExternalAttempt] = useState<{
    attemptId: number | null;
    requestId: string;
    deviceId: string;
    fingerprint: string;
    confirmed: boolean;
  } | null>(approval ? {
    attemptId: approval.attemptId,
    requestId: "",
    deviceId: approval.deviceId,
    fingerprint: `SALES_COLLECTION|${approval.branchId}|${approval.paymentMethod}|${D(approval.amount).toFixed(2)}|${approval.reference.trim()}`,
    confirmed: approval.state === "CONFIRMED",
  } : null);

  const normalizedAmount = D(target.amount).toFixed(2);
  const externalFingerprint = `SALES_COLLECTION|${target.branchId}|${method}|${normalizedAmount}|${reference.trim()}`;
  const externalConfirmed =
    method === "CASH" ||
    (externalAttempt?.confirmed === true &&
      externalAttempt.fingerprint === externalFingerprint);

  const initiateExternal = trpc.installments.initiateExternalPayment.useMutation();
  const confirmExternal = trpc.installments.confirmExternalPayment.useMutation();
  const payPrintWinRef = useRef<Window | null>(null);
  const closePayPrintWin = () => { try { payPrintWinRef.current?.close(); } catch { /* noop */ } payPrintWinRef.current = null; };

  const pay = trpc.installments.pay.useMutation({
    onSuccess: async (r) => {
      const win = payPrintWinRef.current; payPrintWinRef.current = null;
      if (r.status === "UNALLOCATED") { try { win?.close(); } catch { /* noop */ } notify.info("السند منفذ على حساب العميل؛ لم يخصص للقسط"); }
      else if (r.status === "PENDING_APPROVAL") {
        try { win?.close(); } catch { /* noop */ }
        notify.ok(
          `انشئ السند ${r.voucherNumber} بانتظار اعتماد مدير ثان`,
          "القسط يبقى معلقا حتى اعتماد السند، ويوسم مسددا تلقائيا فور اعتماده من شاشة السندات دون اعادة السداد.",
        );
      } else {
        notify.ok(`سُدِّد القسط — سند قبض ${r.voucherNumber}`, r.planCompleted ? "اكتملت كل أقساط الخطة." : undefined);
        void printInvoicePaymentReceipt(
          {
            receiptNumber: r.voucherNumber,
            invoiceNumber: `قسط #${target.seq}`,
            customerName: approval?.customerName ?? null,
            amountPaid: normalizedAmount,
            remainingAfter: "0.00",
            paymentMethod: method,
            reference: method === "CASH" ? null : reference.trim(),
            cashBucket: method === "CASH" ? "TREASURY" : null,
          },
          win ? { into: win } : undefined,
        ).catch(() => notify.warn("السند محفوظ", "تعذّرت طباعة إيصال القسط تلقائياً — يمكنك طباعته من شاشة السندات."));
      }
      await onDone();
    },
    onError: (e) => { closePayPrintWin(); notify.err(e.message || "تعذّر السداد"); },
  });

  async function confirmProviderPayment() {
    if (method === "CASH") return;
    const normalizedReference = reference.trim();
    if (!normalizedReference) {
      notify.err("مرجع العملية إلزامي قبل تأكيد الدفع الخارجي");
      return;
    }
    try {
      const prior =
        externalAttempt?.fingerprint === externalFingerprint
          ? externalAttempt
          : null;
      const deviceId = prior?.deviceId ?? (await getDeviceCode());
      const requestId = prior?.requestId ?? crypto.randomUUID();
      let attemptId = prior?.attemptId ?? null;
      if (attemptId == null) {
        // ثبّت requestId+device قبل النداء: إن انقطعت الشبكة بعد إنشاء المحاولة، تعيد
        // النقرة التالية نفس الطلب بدلاً من إنشاء مرجع متعارض لا يمكن استعادته.
        setExternalAttempt({
          attemptId: null,
          requestId,
          deviceId,
          fingerprint: externalFingerprint,
          confirmed: false,
        });
        const initiated = await initiateExternal.mutateAsync({
          branchId: target.branchId,
          lineId: target.lineId,
          method,
          amount: normalizedAmount,
          reference: normalizedReference,
          requestId,
          deviceId,
        });
        attemptId = initiated.attemptId;
        setExternalAttempt({
          attemptId,
          requestId,
          deviceId,
          fingerprint: externalFingerprint,
          confirmed: false,
        });
        notify.ok(
          "أُرسلت محاولة التحصيل للاعتماد",
          "يجب أن يؤكدها موظف خزينة مستقل ثم يُكمل السداد من طابور الاعتماد.",
        );
        await onDone();
        onClose();
        return;
      }
      if (!approval?.canConfirm) {
        notify.err("لا يحق لهذا المستخدم تأكيد المحاولة؛ يلزم موظف مستقل.");
        return;
      }
      await confirmExternal.mutateAsync({
        branchId: target.branchId,
        lineId: target.lineId,
        attemptId,
        deviceId,
      });
      setExternalAttempt({
        attemptId,
        requestId,
        deviceId,
        fingerprint: externalFingerprint,
        confirmed: true,
      });
      notify.ok("تأكّد الدفع الخارجي", "أصبح جاهزاً للاستهلاك مرة واحدة مع سند القسط.");
    } catch (error) {
      notify.err(error);
    }
  }

  const cardEvidenceValid = method !== "CARD" || /^\d{4}$/.test(cardLastFour);
  const canSubmit =
    externalConfirmed &&
    (method === "CASH" || approval?.canConfirm === true || approval?.canSettle === true) &&
    cardEvidenceValid &&
    !pay.isPending &&
    !initiateExternal.isPending &&
    !confirmExternal.isPending;

  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogContent className="z-[100] sm:max-w-md">
        <DialogHeader>
          <DialogTitle>سداد القسط رقم {target.seq}</DialogTitle>
          <DialogDescription>
            المبلغ <span dir="ltr" className="font-bold tabular-nums">{fmt(target.amount)}</span> د.ع — يُنشأ سند قبض حقيقي يُحرّك ذمّة العميل والدفتر.
            {target.kind === "CHECK" && target.checkNumber && (
              <> — كان مجدولاً سابقاً بصك رقم <span dir="ltr">{target.checkNumber}</span>.</>
            )}
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-3">
          <div className="space-y-1">
            <Label htmlFor="inst-pay-method">طريقة السداد</Label>
            <AppSelect
              id="inst-pay-method"
              aria-label="طريقة السداد"
              value={method}
              disabled={approval != null || (externalConfirmed && method !== "CASH")}
              onValueChange={(value) => {
                setMethod(value as PosPaymentMethod);
                setExternalAttempt(null);
                setReference("");
                setCardLastFour("");
              }}
            >
              {POS_METHODS.map((option) => (
                <option key={option.v} value={option.v}>{option.label}</option>
              ))}
            </AppSelect>
          </div>
          {method !== "CASH" && (
            <div className="space-y-2 rounded-md border p-3">
              <div className="space-y-1">
                <Label htmlFor="installment-payment-reference">مرجع العملية *</Label>
                <Input
                  id="installment-payment-reference"
                  dir="ltr"
                  value={reference}
                  disabled={approval != null || externalConfirmed || initiateExternal.isPending || confirmExternal.isPending}
                  onChange={(event) => {
                    setReference(event.target.value);
                    setExternalAttempt(null);
                  }}
                  maxLength={100}
                  placeholder="رقم إشعار الجهاز أو التحويل"
                />
              </div>
              {method === "CARD" && (
                <div className="space-y-1">
                  <Label htmlFor="installment-card-last-four">آخر ٤ من البطاقة *</Label>
                  <Input
                    id="installment-card-last-four"
                    dir="ltr"
                    inputMode="numeric"
                    value={cardLastFour}
                    onChange={(event) => setCardLastFour(event.target.value.replace(/\D/g, "").slice(0, 4))}
                    maxLength={4}
                    placeholder="1234"
                  />
                </div>
              )}
              <Button
                type="button"
                variant={externalConfirmed ? "outline" : "secondary"}
                className="w-full"
                disabled={
                  !reference.trim() ||
                  externalConfirmed ||
                  (approval != null && !approval.canConfirm) ||
                  initiateExternal.isPending ||
                  confirmExternal.isPending
                }
                onClick={() => void confirmProviderPayment()}
              >
                {initiateExternal.isPending || confirmExternal.isPending
                  ? ACTION_LABELS.processing
                  : externalConfirmed
                    ? "الدفع معتمد — أكمل السداد"
                    : approval?.canConfirm
                      ? "اعتماد الدفع كموظف مستقل"
                      : "إرسال لاعتماد موظف مستقل"}
              </Button>
              <p className="text-xs text-muted-foreground">
                المنشئ يرسل المحاولة فقط؛ موظف مستقل يؤكدها ويسددها مرة واحدة مع السند والقيد.
              </p>
            </div>
          )}
          {!cardEvidenceValid && (
            <p className="text-xs text-destructive">أدخل آخر ٤ أرقام صحيحة للبطاقة.</p>
          )}
          <div className="rounded-md border bg-muted/40 px-3 py-2 text-xs font-semibold tabular-nums">
            يدخل الخزينة نقداً: <span dir="ltr">{method === "CASH" ? fmt(target.amount) : "0"}</span> د.ع · يُسجَّل غير نقدي: <span dir="ltr">{method !== "CASH" ? fmt(target.amount) : "0"}</span> د.ع · المتبقي على القسط: <span dir="ltr">0</span> د.ع
          </div>
          <div className="space-y-1">
            <Label htmlFor="inst-pay-note">ملاحظة</Label>
            <Input id="inst-pay-note" aria-label="ملاحظة" value={note} onChange={(e) => setNote(e.target.value)} maxLength={255} placeholder="اختياري" />
          </div>
          <div className="space-y-1">
            <Label>مُرفَق السند (اختياري)</Label>
            <ImageUploader
              value={attachment}
              onChange={setAttachment}
              maxItems={1}
              maxSizeMB={2}
              singlePrimary={false}
              hint="صورة وصل التحصيل — تُضغط تلقائياً قبل الحفظ."
            />
          </div>
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={onClose}>إلغاء</Button>
          <Button
            disabled={!canSubmit}
            onClick={() => {
              payPrintWinRef.current = preopenDocumentWindow();
              pay.mutate({
                lineId: target.lineId,
                clientRequestId,
                paymentMethod: method,
                referenceNumber: method === "CASH" ? undefined : reference.trim(),
                cardLastFour: method === "CARD" ? cardLastFour : undefined,
                externalPaymentAttemptId:
                  method === "CASH" ? undefined : externalAttempt?.attemptId,
                deviceId:
                  method === "CASH" ? undefined : externalAttempt?.deviceId,
                note: note.trim() || undefined,
                attachmentUrl: attachment[0]?.dataUrl || undefined,
              });
            }}
          >
            {pay.isPending ? ACTION_LABELS.processing : "تأكيد السداد"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
