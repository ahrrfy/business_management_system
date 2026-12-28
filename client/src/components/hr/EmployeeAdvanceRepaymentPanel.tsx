import { useMemo, useState } from "react";
import { useCatalogPeopleOperationAccess } from "@/lib/catalogPeopleOperationAccess";
import {
  employeeBranchScopeKey,
  RepaymentEvidenceDialog,
  type RepaymentEmployeeBalance,
  type RepaymentRequestRow,
} from "@/components/hr/AdvanceRepaymentDialogs";
import { ScrollTableShell } from "@/components/table/ScrollTableShell";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { confirm } from "@/lib/confirm";
import { fmtDate } from "@/lib/date";
import { exportRows } from "@/lib/export";
import { iqd } from "@/lib/hr/ui";
import { D, round2 } from "@/lib/money";
import { notify } from "@/lib/notify";
import { toExcelMoney } from "@/lib/payrollAccrual";
import { printDoc } from "@/lib/printing/print";
import { useSafeHrVoucherPrinter } from "@/lib/printing/triggerHrVoucherPrint";
import { printReportDoc } from "@/lib/printing/reportDoc";
import { trpc, type RouterOutputs } from "@/lib/trpc";
import { CASH_BUCKET_LABELS } from "@shared/hr";
import { formatArabicMoneyWords } from "@shared/tafqit";
import { paymentMethodProse } from "@shared/terms";
import {
  Check,
  FileSpreadsheet,
  HandCoins,
  Printer,
  Receipt,
  RotateCcw,
  ShieldCheck,
  X,
} from "lucide-react";

type RepaymentLedger = RouterOutputs["payroll"]["advanceRepaymentLedger"][number];

const REQUEST_STATUS_LABEL: Record<string, string> = {
  PENDING: "بانتظار الاعتماد",
  APPROVED: "معتمد ومنفذ",
  REJECTED: "مرفوض",
};

const REQUEST_STATUS_CLS: Record<string, string> = {
  PENDING: "badge-status-pending",
  APPROVED: "badge-status-active",
  REJECTED: "badge-status-cancelled",
};

function requestKindLabel(kind: RepaymentRequestRow["requestKind"]): string {
  return kind === "REPAYMENT" ? "قبض سداد سلفة" : "إعادة سداد للموظف";
}

function formatRepaymentMethod(
  method: RepaymentRequestRow["paymentMethod"],
  cashBucket?: string | null,
): string {
  if (method === "CASH") {
    return cashBucket === "TREASURY"
      ? CASH_BUCKET_LABELS.TREASURY
      : CASH_BUCKET_LABELS.DRAWER;
  }
  return paymentMethodProse(method);
}

function repaymentSummaryPrint(
  request: RepaymentRequestRow,
  allocations: RepaymentLedger["allocations"],
) {
  printReportDoc({
    title: requestKindLabel(request.requestKind),
    docNum: `ADVREP-${request.id}`,
    barcode: `ADVREP-${request.id}`,
    headerExtra: [
      { label: "الحالة", value: REQUEST_STATUS_LABEL[request.status] ?? request.status },
      { label: "الموظف", value: request.employeeName || `موظف #${request.employeeId}` },
      { label: "تاريخ الحركة", value: fmtDate(request.transactionDate) },
    ],
    columns: [
      { key: "amount", label: "المبلغ", align: "left" },
      { key: "method", label: "الطريقة ومصدر النقد" },
      { key: "reference", label: "المرجع" },
      { key: "allocation", label: "تفصيل تسوية السلف" },
    ],
    rows: [
      {
        amount: `${iqd(request.amount)} د.ع`,
        method: formatRepaymentMethod(request.paymentMethod, request.cashBucket),
        reference: request.referenceNumber ?? (request.cardLastFour ? `**** ${request.cardLastFour}` : "—"),
        allocation: allocations.length
          ? allocations.map((row) => `سلفة #${row.advanceId}: ${iqd(row.amount)} د.ع`).join("، ")
          : "—",
      },
    ],
    note: request.evidenceNote,
    summary: [{ label: "إجمالي المبلغ", value: `${iqd(request.amount)} د.ع`, bold: true, large: true }],
    tafqit: formatArabicMoneyWords(request.amount),
    signatures: [{ label: "أمين الصندوق / المحاسب" }, { label: "توقيع الموظف" }],
  });
}

function repaymentSummaryThermal(
  request: RepaymentRequestRow,
  allocations: RepaymentLedger["allocations"],
) {
  return printDoc({
    kind: "opening",
    title: requestKindLabel(request.requestKind),
    subtitle: `ADVREP-${request.id}`,
    meta: [
      `الموظف: ${request.employeeName || `موظف #${request.employeeId}`}`,
      `التاريخ: ${fmtDate(request.transactionDate)}`,
      `الحالة: ${REQUEST_STATUS_LABEL[request.status] ?? request.status}`,
      `الطريقة: ${formatRepaymentMethod(request.paymentMethod, request.cashBucket)}`,
      ...(request.referenceNumber ? [`المرجع: ${request.referenceNumber}`] : []),
      ...(request.evidenceNote ? [`البيان: ${request.evidenceNote}`] : []),
    ],
    ...(allocations.length
      ? {
          columns: ["السلفة", "المبلغ"],
          rows: allocations.map((a) => [`سلفة #${a.advanceId}`, `${iqd(a.amount)} د.ع`]),
        }
      : {}),
    totals: [
      { label: "إجمالي المبلغ", value: `${iqd(request.amount)} د.ع`, emphasize: true },
      { label: "تفقيط المبلغ", value: formatArabicMoneyWords(request.amount) },
    ],
    barcodeSet: {
      qrPayload: `ADVREP:${request.id}`,
      barcode128: `ADVREP-${request.id}`,
      displayLabel: `سداد سلفة #${request.id}`,
    },
    footer: "توقيع المحاسب / الموظف: ____________________",
  });
}

export function EmployeeAdvanceRepaymentPanel({
  employeeId,
}: {
  employeeId?: number;
} = {}) {
  const { can } = useCatalogPeopleOperationAccess();
  const utils = trpc.useUtils();
  const me = trpc.auth.me.useQuery();
  const owner = me.data?.isOwner === true;
  const advancesQ = trpc.payroll.advancesList.useQuery(
    employeeId != null ? { status: "ACTIVE", employeeId } : { status: "ACTIVE" },
    { enabled: can("payroll.advancesList") },
  );
  const requestsQ = trpc.payroll.advanceRepaymentRequests.useQuery(
    employeeId != null ? { employeeId } : undefined,
    { enabled: can("payroll.advanceRepaymentRequests") },
  );
  const ledgerQ = trpc.payroll.advanceRepaymentLedger.useQuery(
    employeeId != null ? { employeeId } : undefined,
    { enabled: can("payroll.advanceRepaymentLedger") },
  );
  const [dialog, setDialog] = useState<
    { kind: "REPAYMENT" } | { kind: "RETURN"; request: RepaymentRequestRow } | null
  >(null);
  const [rejecting, setRejecting] = useState<RepaymentRequestRow | null>(null);

  const employeeBalances = useMemo(() => {
    const grouped = new Map<string, RepaymentEmployeeBalance>();
    for (const advance of advancesQ.data ?? []) {
      if (!D(advance.remaining).gt(0)) continue;
      const employeeId = Number(advance.employeeId);
      const branchId = Number(advance.branchId);
      const scopeKey = employeeBranchScopeKey(employeeId, branchId);
      const previous = grouped.get(scopeKey);
      const remaining = round2(D(previous?.remaining ?? 0).plus(D(advance.remaining))).toFixed(2);
      grouped.set(scopeKey, {
        employeeId,
        employeeName: advance.employeeName ?? `موظف #${employeeId}`,
        branchId,
        branchName: advance.branchName,
        employmentStatus: advance.employmentStatus,
        remaining,
      });
    }
    return Array.from(grouped.values()).sort(
      (a, b) => a.employeeName.localeCompare(b.employeeName, "ar") || a.branchId - b.branchId,
    );
  }, [advancesQ.data]);

  const requests = requestsQ.data ?? [];
  const ledgerByRequest = useMemo(
    () => new Map((ledgerQ.data ?? []).map((row) => [Number(row.id), row.allocations])),
    [ledgerQ.data],
  );
  const activeReturnOf = useMemo(
    () =>
      new Set(
        requests
          .filter((row) => row.requestKind === "RETURN" && row.originalRequestId != null && row.status !== "REJECTED")
          .map((row) => Number(row.originalRequestId)),
      ),
    [requests],
  );
  const pendingCount = requests.filter((row) => row.status === "PENDING").length;

  const refresh = async () => {
    await Promise.all([
      utils.payroll.advancesList.invalidate(),
      utils.payroll.advanceBalance.invalidate(),
      utils.payroll.advanceRepaymentRequests.invalidate(),
      utils.payroll.advanceRepaymentLedger.invalidate(),
    ]);
  };
  const printVoucher = useSafeHrVoucherPrinter(can);
  const approve = trpc.payroll.approveAdvanceRepayment.useMutation({
    onSuccess: async (result) => {
      notify.ok(result.replayed ? "الحركة منفذة سابقاً ولم تتكرر" : "تم الاعتماد وإنشاء الإيصال والقيد والتخصيصات");
      await refresh();
      if (!result.replayed && result.receiptId) await printVoucher(result.receiptId);
    },
    onError: (error) => notify.err(error),
  });

  function exportRepaymentLedger() {
    const exportData = requests.flatMap((request) => {
      const allocations = ledgerByRequest.get(Number(request.id)) ?? [];
      const rows = allocations.length ? allocations : [null];
      return rows.map((allocation) => ({
        requestId: Number(request.id),
        kind: requestKindLabel(request.requestKind),
        status: REQUEST_STATUS_LABEL[request.status] ?? request.status,
        employee: request.employeeName || `موظف #${request.employeeId}`,
        branchId: Number(request.branchId),
        transactionDate: String(request.transactionDate).slice(0, 10),
        requestAmount: toExcelMoney(request.amount),
        method: formatRepaymentMethod(request.paymentMethod, request.cashBucket),
        reference: request.referenceNumber ?? (request.cardLastFour ? `**** ${request.cardLastFour}` : ""),
        receiptId: request.receiptId ? `REC-${request.receiptId}` : "",
        accountingEntryId: request.accountingEntryId ? `AE-${request.accountingEntryId}` : "",
        originalRequestId: request.originalRequestId ? Number(request.originalRequestId) : "",
        advanceId: allocation ? Number(allocation.advanceId) : "",
        allocationDirection: allocation?.direction ?? "",
        allocationAmount: allocation ? toExcelMoney(allocation.amount) : "",
        allocationReceiptId: allocation ? `REC-${allocation.receiptId}` : "",
        allocationEntryId: allocation ? `AE-${allocation.accountingEntryId}` : "",
        maker: `USER-${request.createdBy}`,
        checker: request.reviewedBy ? `USER-${request.reviewedBy}` : "",
        sourceHash: request.sourceHash,
        evidenceHash: request.evidenceHash,
      }));
    });
    exportRows(exportData, {
      filename: "سجل-سداد-سلف-الموظفين",
      columns: [
        { key: "requestId", header: "رقم الطلب" }, { key: "kind", header: "الحركة" }, { key: "status", header: "الحالة" },
        { key: "employee", header: "الموظف" }, { key: "branchId", header: "الفرع" }, { key: "transactionDate", header: "تاريخ الحركة" },
        { key: "requestAmount", header: "مبلغ الطلب", money: true }, { key: "method", header: "الطريقة" }, { key: "reference", header: "المرجع" },
        { key: "receiptId", header: "الإيصال" }, { key: "accountingEntryId", header: "القيد" }, { key: "originalRequestId", header: "الطلب الأصلي" },
        { key: "advanceId", header: "السلفة المخصصة" }, { key: "allocationDirection", header: "اتجاه التخصيص" },
        { key: "allocationAmount", header: "مبلغ التخصيص", money: true }, { key: "allocationReceiptId", header: "إيصال التخصيص" },
        { key: "allocationEntryId", header: "قيد التخصيص" }, { key: "maker", header: "الصانع" }, { key: "checker", header: "المعتمد" },
        { key: "sourceHash", header: "بصمة المصدر" }, { key: "evidenceHash", header: "بصمة الدليل" },
      ],
    });
  }

  return (
    <Card>
      <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2 px-3.5 py-2.5">
        <div>
          <CardTitle className="flex items-center gap-2 text-sm font-bold">
            <HandCoins className="size-4 text-primary" aria-hidden /> سداد السلف واسترداد السداد
          </CardTitle>
          <p className="mt-0.5 text-xs text-muted-foreground">
            اعتماد ثنائي موثق: الطلب المعلّق بلا أثر مالي حتى اعتماده وإنشاء السند والقيد.
          </p>
        </div>
        <div className="flex items-center gap-2">
          {owner && <span className="rounded-md border px-2.5 py-1 text-xs">طابور المراجعة: <b dir="ltr">{pendingCount}</b></span>}
          <Button size="sm" variant="outline" className="h-8" onClick={exportRepaymentLedger} disabled={requests.length === 0}>
            <FileSpreadsheet className="size-3.5" aria-hidden /> تصدير سجل الحركات
          </Button>
          <Button size="sm" className="h-8" onClick={() => setDialog({ kind: "REPAYMENT" })} disabled={!can("payroll.requestAdvanceRepayment") || employeeBalances.length === 0}>
            <HandCoins className="size-3.5" aria-hidden /> تسجيل قبض سداد
          </Button>
        </div>
      </CardHeader>
      <CardContent className="space-y-2.5 px-3.5 pb-3 pt-0">
        {(advancesQ.isError || requestsQ.isError || ledgerQ.isError) && (
          <p className="rounded-md border border-destructive/30 bg-destructive/5 p-2.5 text-xs text-destructive">
            تعذر تحميل أرصدة السلف أو سجل السداد ضمن نطاقك. أعد المحاولة أو تحقق من صلاحية الموارد البشرية.
          </p>
        )}
        <div className="flex flex-wrap items-center gap-x-5 gap-y-1.5 rounded-xl border border-border/80 bg-muted/25 px-3 py-1.5 text-xs">
          <div className="flex items-center gap-1.5">
            <span className="text-muted-foreground">موظفون برصيد قائم:</span>
            <span className="font-extrabold tabular-nums" dir="ltr">{employeeBalances.length}</span>
          </div>
          <span className="text-border" aria-hidden>|</span>
          <div className="flex items-center gap-1.5">
            <span className="text-muted-foreground">إجمالي الرصيد ضمن النطاق:</span>
            <span className="font-extrabold"><bdi dir="ltr" className="tabular-nums">{iqd(employeeBalances.reduce((sum, row) => sum.plus(D(row.remaining)), D(0)).toFixed(2))}</bdi> د.ع</span>
          </div>
          <span className="text-border" aria-hidden>|</span>
          <div className="flex items-center gap-1.5">
            <span className="text-muted-foreground">طلبات معلّقة بلا أثر:</span>
            <span className="font-extrabold tabular-nums" dir="ltr">{pendingCount}</span>
          </div>
        </div>
        <ScrollTableShell>
          <table className="w-full text-xs">
            <thead className="bg-muted/50">
              <tr>
                <th className="p-2 text-right">الحركة/الموظف</th><th className="p-2 text-right">المبلغ</th><th className="p-2 text-right">الدليل</th>
                <th className="p-2 text-right">المستند المالي</th><th className="p-2 text-right">الصانع/المعتمد</th><th className="p-2 text-center">الحالة</th><th className="p-2 text-left">الإجراء</th>
              </tr>
            </thead>
            <tbody>
              {requests.map((request) => {
                const allocations = ledgerByRequest.get(Number(request.id)) ?? [];
                const canRequestReturn = request.requestKind === "REPAYMENT" && request.status === "APPROVED" && !activeReturnOf.has(Number(request.id));
                return (
                  <tr key={request.id} className="border-t align-top">
                    <td className="p-2">
                      <div className="font-medium">{requestKindLabel(request.requestKind)}</div>
                      <div>{request.employeeName || `موظف #${request.employeeId}`}</div>
                      <div className="text-muted-foreground">
                        طلب #{request.id}
                        {request.targetAdvanceId ? ` · سلفة #${request.targetAdvanceId}` : ""}
                        {request.originalRequestId ? ` ← أصل #${request.originalRequestId}` : ""} · {String(request.transactionDate).slice(0, 10)}
                      </div>
                    </td>
                    <td className="p-2 font-bold"><bdi dir="ltr" className="tabular-nums">{iqd(request.amount)}</bdi> د.ع</td>
                    <td className="p-2">
                      <div>{formatRepaymentMethod(request.paymentMethod, request.cashBucket)}</div>
                      <div dir="ltr">{request.referenceNumber ?? (request.cardLastFour ? `**** ${request.cardLastFour}` : "—")}</div>
                      <div className="max-w-56 text-muted-foreground">{request.evidenceNote}</div>
                    </td>
                    <td className="p-2 text-xs">
                      <div>{request.receiptId ? <span className="font-mono" dir="ltr">REC-{request.receiptId}</span> : <span className="text-muted-foreground">بانتظار السند</span>}</div>
                      <div>{request.accountingEntryId ? <span className="font-mono" dir="ltr">AE-{request.accountingEntryId}</span> : <span className="text-muted-foreground">بلا قيد</span>}</div>
                      {allocations.length ? allocations.map((allocation) => (
                        <div key={allocation.id} className="mt-1 border-t pt-1 font-mono" dir="ltr">ADV-{allocation.advanceId} · {iqd(allocation.amount)} د.ع<br />REC-{allocation.receiptId} · AE-{allocation.accountingEntryId}</div>
                      )) : <div className="text-muted-foreground">بلا تخصيص</div>}
                    </td>
                    <td className="p-2 tabular-nums"><div>مستخدم #{request.createdBy}</div><div>{request.reviewedBy ? `مستخدم #${request.reviewedBy}` : "—"}</div></td>
                    <td className="p-2 text-center">
                      <span className={`inline-flex rounded-full px-2 py-0.5 ${REQUEST_STATUS_CLS[request.status] ?? "bg-muted"}`}>{REQUEST_STATUS_LABEL[request.status] ?? request.status}</span>
                      {request.rejectionReason && <div className="mt-1 max-w-48 text-destructive">{request.rejectionReason}</div>}
                    </td>
                    <td className="p-2">
                      <div className="flex justify-end gap-1">
                        {owner && request.status === "PENDING" && (
                          <>
                            <Button size="sm" variant="outline" disabled={!can("payroll.approveAdvanceRepayment") || approve.isPending} onClick={async () => {
                              const incoming = request.requestKind === "REPAYMENT";
                              const ok = await confirm({ variant: incoming ? "warning" : "danger", title: `اعتماد ${requestKindLabel(request.requestKind)}`, description: `${incoming ? "سيُنشأ إيصال قبض ويُخفّض أصل سلفة الموظف" : "سيُنشأ سند صرف ويُعاد فتح أصل سلفة الموظف"} بمبلغ ${iqd(request.amount)} د.ع وفق الدليل المحفوظ.`, confirmText: incoming ? "اعتماد القبض" : "اعتماد الإعادة والصرف" });
                              if (ok) approve.mutate({ id: Number(request.id) });
                            }}><Check className="size-3.5" aria-hidden /> اعتماد</Button>
                            <Button size="sm" variant="outline" className="text-destructive" onClick={() => setRejecting(request)}><X className="size-3.5" aria-hidden /> رفض</Button>
                          </>
                        )}
                        {canRequestReturn && <Button size="sm" variant="outline" onClick={() => setDialog({ kind: "RETURN", request })}><RotateCcw className="size-3.5" aria-hidden /> طلب إعادة</Button>}
                        {request.status === "APPROVED" && (
                          <>
                            <Button
                              size="sm"
                              variant="outline"
                              className="h-7 px-2 text-xs gap-1"
                              aria-label="طباعة سند الحركة حرارياً 80مم"
                              title="طباعة حرارية 80مم"
                              onClick={() =>
                                request.receiptId
                                  ? void printVoucher(request.receiptId, undefined, "thermal")
                                  : void repaymentSummaryThermal(request, allocations)
                              }
                            >
                              <Receipt className="size-3" aria-hidden /> 80مم
                            </Button>
                            <Button
                              size="icon"
                              variant="outline"
                              className="h-7 w-7"
                              aria-label="طباعة سند الحركة A4"
                              title="طباعة سند الحركة A4"
                              onClick={() =>
                                request.receiptId
                                  ? void printVoucher(request.receiptId, undefined, "a4")
                                  : repaymentSummaryPrint(request, allocations)
                              }
                            >
                              <Printer className="size-3.5" aria-hidden />
                              <span className="sr-only">طباعة A4</span>
                            </Button>
                          </>
                        )}
                      </div>
                    </td>
                  </tr>
                );
              })}
              {!requestsQ.isLoading && requests.length === 0 && <tr><td colSpan={7} className="p-6 text-center text-muted-foreground">لا طلبات سداد أو إعادة ضمن النطاق.</td></tr>}
            </tbody>
          </table>
        </ScrollTableShell>
        {owner ? (
          <p className="flex items-center gap-1 text-xs text-muted-foreground"><ShieldCheck className="size-3.5" aria-hidden /> يمكنك بصفتك المالك النشط تسجيل قبض السداد وطلب الإعادة مع الاعتماد التلقائي الفوري، أو مراجعة طلبات الفريق المعلقة.</p>
        ) : (
          <p className="flex items-center gap-1 text-xs text-muted-foreground"><ShieldCheck className="size-3.5" aria-hidden /> ترى أرصدة وطلبات فرعك فقط. لا تعرض هذه اللوحة أجور الموظفين أو تفاصيل مسيّرات الرواتب.</p>
        )}
      </CardContent>

      <RepaymentEvidenceDialog open={dialog != null} mode={dialog} employees={employeeBalances} activeAdvances={advancesQ.data ?? []} onClose={() => setDialog(null)} onDone={refresh} />
      <RejectRepaymentDialog request={rejecting} onClose={() => setRejecting(null)} onDone={refresh} />
    </Card>
  );
}

function RejectRepaymentDialog({ request, onClose, onDone }: { request: RepaymentRequestRow | null; onClose: () => void; onDone: () => Promise<void> | void }) {
  const { can } = useCatalogPeopleOperationAccess();
  const [reason, setReason] = useState("");
  const reject = trpc.payroll.rejectAdvanceRepayment.useMutation({
    onSuccess: async (result) => {
      notify.ok(result.replayed ? "الطلب مرفوض سابقاً بالسبب نفسه" : "تم رفض الطلب مع حفظ السبب");
      setReason("");
      onClose();
      await onDone();
    },
    onError: (error) => notify.err(error),
  });
  return (
    <Dialog open={request != null} onOpenChange={(value) => !value && onClose()}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader><DialogTitle>رفض طلب سداد السلفة</DialogTitle></DialogHeader>
        <div><Label htmlFor="advrep-reject-reason">سبب الرفض (5 أحرف على الأقل)</Label><Input id="advrep-reject-reason" value={reason} onChange={(e) => setReason(e.target.value)} minLength={5} maxLength={255} /></div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>إلغاء</Button>
          <Button variant="destructive" disabled={!can("payroll.rejectAdvanceRepayment") || reason.trim().length < 5 || reject.isPending} onClick={() => request && reject.mutate({ id: Number(request.id), reason: reason.trim() })}>{reject.isPending ? "جارٍ الرفض…" : "رفض الطلب"}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
