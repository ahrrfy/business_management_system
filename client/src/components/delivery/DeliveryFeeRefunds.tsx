import { useMemo, useState } from "react";
import type { ColumnDef } from "@tanstack/react-table";
import { trpc, type RouterOutputs } from "@/lib/trpc";
import { DataTable } from "@/components/data-table/DataTable";
import { AppSelect } from "@/components/ui/AppSelect";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { fmt } from "@/lib/money";
import { notify } from "@/lib/notify";
import { preopenDocumentWindow } from "@/lib/printing/brand";
import { printDeliveryFeeRefundReceipt } from "@/lib/printing/cashierLifecycleReceipts";
import { paymentMethodCompact } from "@shared/terms";
import { ExcessFeeRefundPanel } from "./ExcessFeeRefundPanel";

type Row =
  RouterOutputs["delivery"]["paymentRefunds"]["list"]["pending"][number];
/** Real pending receipts and provider execution, including original fee owners removed from a shipment. */
export function DeliveryPaymentRefunds({
  branchId,
  initialDocumentNumber,
  defaultShiftId,
}: {
  branchId: number;
  initialDocumentNumber?: string | null;
  defaultShiftId?: number | null;
}) {
  const me = trpc.auth.me.useQuery(),
    q = trpc.delivery.paymentRefunds.list.useQuery({ branchId });
  const openShifts = trpc.treasury.getOpenShifts.useQuery(
    { branchId },
    { enabled: branchId > 0 },
  );
  const request = trpc.delivery.paymentRefunds.request.useMutation(),
    approve = trpc.delivery.paymentRefunds.approve.useMutation(),
    rejectRefund = trpc.delivery.paymentRefunds.reject.useMutation(),
    altCashRefund = trpc.delivery.paymentRefunds.settleAlternativeCash.useMutation();
  const approveWorkOrder =
    trpc.workOrders.approveCancellationRefund.useMutation();
  const [selected, setSelected] = useState(""),
    [reason, setReason] = useState(""),
    [shiftId, setShiftId] = useState(""),
    [requestId, setRequestId] = useState(() => crypto.randomUUID());
  const [references, setReferences] = useState<Record<number, string>>({});
  const [actionNotes, setActionNotes] = useState<Record<number, string>>({});
  const [altBuckets, setAltBuckets] = useState<Record<number, "TREASURY" | "DRAWER">>({});
  const [error, setError] = useState<string | null>(null);
  const owner = me.data?.isOwner === true;
  const resolvedRefundShiftId = shiftId
    ? Number(shiftId)
    : defaultShiftId ??
      (openShifts.data?.length === 1 ? openShifts.data[0]!.shiftId : undefined);
  const needsShiftPicker =
    defaultShiftId == null && (openShifts.data?.length ?? 0) > 1;
  async function requestRefund() {
    setError(null);
    try {
      await request.mutateAsync({
        branchId,
        consignmentId: Number(selected),
        reason,
        clientRequestId: requestId,
        refundShiftId: resolvedRefundShiftId,
      });
      setRequestId(crypto.randomUUID());
      setReason("");
      await q.refetch();
      notify.ok("سُجل طلب رد أجرة التوصيل");
    } catch (e) {
      setError(e instanceof Error ? e.message : "تعذّر طلب رد الأجرة");
    }
  }
  async function execute(row: Row) {
    setError(null);
    const win = preopenDocumentWindow("width=420,height=760");
    try {
      if (row.workOrderId != null)
        await approveWorkOrder.mutateAsync({
          receiptId: row.id,
          confirmationReference: references[row.id] ?? "",
        });
      else
        await approve.mutateAsync({
          branchId,
          receiptId: row.id,
          providerReference: references[row.id] ?? "",
          clientRequestId: `refund-${row.id}`,
        });
      void printDeliveryFeeRefundReceipt(
        {
          refundNumber: `RFD-${row.id}`,
          sourceRef: row.invoiceId
            ? `فاتورة #${row.invoiceId}`
            : row.workOrderId
              ? `أمر شغل #${row.workOrderId}`
              : `إيصال #${row.id}`,
          amount: row.amount,
          paymentMethod: row.method,
          cashierName: me.data?.name ?? null,
          reason: `إثبات استرداد خارجي — مرجع: ${references[row.id] ?? ""}`,
        },
        { into: win },
      ).catch(() => {});
      await q.refetch();
      notify.ok("ثُبت تنفيذ الاسترداد الخارجي");
    } catch (e) {
      try { win?.close(); } catch { /* ignore */ }
      setError(e instanceof Error ? e.message : "تعذّر اعتماد الاسترداد");
    }
  }
  async function handleReject(row: Row, dismiss = false) {
    setError(null);
    const note = (actionNotes[row.id] ?? "").trim();
    if (note.length < 3) {
      setError(
        dismiss
          ? "اذكر سبب إغلاق الطلب بلا صرف (3 أحرف فأكثر)"
          : "اذكر سبب الرفض (3 أحرف فأكثر)",
      );
      return;
    }
    try {
      if (row.workOrderId != null) {
        await approveWorkOrder.mutateAsync({
          receiptId: row.id,
          mode: dismiss ? "DISMISS" : "REJECT",
          reason: note,
        });
      } else {
        await rejectRefund.mutateAsync({
          branchId,
          receiptId: row.id,
          reason: note,
          ...(dismiss ? { dismiss: true } : {}),
          clientRequestId: dismiss
            ? `refund-dismiss-${row.id}`
            : `refund-reject-${row.id}`,
        });
      }
      await q.refetch();
      notify.ok(
        dismiss
          ? "أُغلق طلب الرد نهائياً دون إخراج نقد"
          : "سُجّل تعذر الاسترداد الخارجي؛ يمكنك التسوية النقدية البديلة أو الإغلاق النهائي",
      );
    } catch (e) {
      setError(e instanceof Error ? e.message : "تعذر رفض طلب الرد");
    }
  }
  async function handleAlternativeCash(row: Row) {
    setError(null);
    const note = (actionNotes[row.id] ?? "").trim();
    if (note.length < 3) {
      setError("اذكر سبب التسوية النقدية البديلة (3 أحرف فأكثر)");
      return;
    }
    const bucket = altBuckets[row.id] ?? "TREASURY";
    if (bucket === "DRAWER" && !resolvedRefundShiftId) {
      setError("اختر وردية مفتوحة للتسوية النقدية من الدرج");
      return;
    }
    try {
      if (row.workOrderId != null) {
        await approveWorkOrder.mutateAsync({
          receiptId: row.id,
          mode: "ALTERNATIVE_CASH",
          alternativeBucket: bucket,
          reason: note,
          ...(bucket === "DRAWER" && resolvedRefundShiftId
            ? { refundShiftId: resolvedRefundShiftId }
            : {}),
        });
      } else {
        await altCashRefund.mutateAsync({
          branchId,
          receiptId: row.id,
          reason: note,
          alternativeBucket: bucket,
          ...(bucket === "DRAWER" && resolvedRefundShiftId
            ? { refundShiftId: resolvedRefundShiftId }
            : {}),
          clientRequestId: `refund-alt-${row.id}`,
        });
      }
      await q.refetch();
      notify.ok("نُفذت التسوية النقدية البديلة وأُغلق الطلب غير النقدي");
    } catch (e) {
      setError(e instanceof Error ? e.message : "تعذر تنفيذ التسوية النقدية البديلة");
    }
  }
  const anyRowPending =
    approve.isPending ||
    approveWorkOrder.isPending ||
    rejectRefund.isPending ||
    altCashRefund.isPending;
  const columns = useMemo<ColumnDef<Row>[]>(
    () => [
      { accessorKey: "id", header: "الإيصال" },
      { accessorKey: "invoiceId", header: "الفاتورة" },
      {
        id: "kind",
        header: "الغرض",
        cell: ({ row }) =>
          row.original.kind === "FEE"
            ? "أمانة الأجرة"
            : row.original.kind === "EXTRA_CHARGE"
              ? "أجور إضافية"
              : "البضاعة",
      },
      {
        accessorKey: "amount",
        header: "المبلغ",
        cell: ({ row }) => (
          <span dir="ltr">{fmt(row.original.amount)} د.ع</span>
        ),
      },
      {
        id: "method",
        header: "وسيلة الرد",
        cell: ({ row }) => paymentMethodCompact(row.original.method),
      },
      {
        id: "status",
        header: "حالة الصرف",
        cell: ({ row }) => {
          const st = row.original.status;
          const appr = row.original.approvalStatus;
          const rawNote = row.original.note ?? "";
          const isAltCashSettled =
            (row.original.providerReference ?? "").startsWith("ALT-CASH-#") ||
            rawNote.includes(":REPLACED_BY:");
          const isDismissed = rawNote.includes(":DISMISSED");
          if (st === "COMPLETED") {
            return (
              <span className="rounded border border-[var(--sem-pos)]/40 bg-[var(--sem-pos-bg)] px-2 py-0.5 text-xs font-bold text-[var(--sem-pos)]">
                منفذ
              </span>
            );
          }
          if (isAltCashSettled) {
            return (
              <span className="rounded border border-[var(--sem-pos)]/40 bg-[var(--sem-pos-bg)] px-2 py-0.5 text-xs font-bold text-[var(--sem-pos)]">
                سُوّي نقداً
              </span>
            );
          }
          if (st === "FAILED" || appr === "REJECTED") {
            if (!isDismissed) {
              return (
                <span className="rounded border border-[var(--sem-warn)]/40 bg-[var(--sem-warn-bg)] px-2 py-0.5 text-xs font-bold text-[var(--sem-warn)]">
                  تعذر خارجياً — متاح للنقد البديل
                </span>
              );
            }
            return (
              <span className="rounded border border-[var(--sem-danger)]/40 bg-[var(--sem-danger-bg)] px-2 py-0.5 text-xs font-bold text-[var(--sem-danger)]">
                مرفوض / ملغى
              </span>
            );
          }
          return (
            <span className="rounded border border-[var(--sem-warn)]/40 bg-[var(--sem-warn-bg)] px-2 py-0.5 text-xs font-bold text-[var(--sem-warn)]">
              بانتظار التنفيذ الخارجي
            </span>
          );
        },
      },
      {
        id: "execute",
        header: "إثبات المزوّد / الحسم",
        cell: ({ row }) => {
          const st = row.original.status;
          const appr = row.original.approvalStatus;
          const rawNote = row.original.note ?? "";
          const isAltCashSettled =
            (row.original.providerReference ?? "").startsWith("ALT-CASH-#") ||
            rawNote.includes(":REPLACED_BY:");
          const isDismissed = rawNote.includes(":DISMISSED");
          const isRejectedUnsettled =
            (st === "FAILED" || appr === "REJECTED") &&
            !isAltCashSettled &&
            !isDismissed;
          const canDismissRejected =
            row.original.workOrderId == null ||
            rawNote.includes("WORK_ORDER_CUSTOMER_REFUND:DRAFT_DEPOSIT:") ||
            rawNote.includes(":DEFERRED_APPLY");
          if (st === "COMPLETED") {
            return <span dir="ltr">{row.original.providerReference}</span>;
          }
          if (isAltCashSettled || isDismissed) {
            const displayRef =
              row.original.providerReference &&
              row.original.providerReference !== ":DISMISSED"
                ? row.original.providerReference
                : "أُغلق الطلب بلا صرف";
            return (
              <span className="text-xs text-muted-foreground" dir="ltr">
                {displayRef}
              </span>
            );
          }
          if (!owner) {
            return "يعتمده المالك بعد نجاح الاسترداد أو التسوية النقدية";
          }
          const refVal = references[row.original.id] ?? "";
          const noteVal = actionNotes[row.original.id] ?? "";
          const bucketVal = altBuckets[row.original.id] ?? "TREASURY";
          return (
            <div className="space-y-2">
              <div className="flex flex-wrap gap-1.5">
                <Input
                  className="h-8 w-44"
                  aria-label={`مرجع استرداد الإيصال ${row.original.id}`}
                  value={refVal}
                  onChange={(e) =>
                    setReferences((old) => ({
                      ...old,
                      [row.original.id]: e.target.value,
                    }))
                  }
                  placeholder="مرجع نجاح الاسترداد"
                  dir="ltr"
                />
                <Button
                  size="sm"
                  disabled={anyRowPending || refVal.trim().length < 3}
                  onClick={() => void execute(row.original)}
                >
                  اعتماد التنفيذ
                </Button>
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                <Input
                  className="h-8 w-44"
                  aria-label={`سبب رفض أو تسوية الإيصال ${row.original.id}`}
                  value={noteVal}
                  onChange={(e) =>
                    setActionNotes((old) => ({
                      ...old,
                      [row.original.id]: e.target.value,
                    }))
                  }
                  placeholder="سبب الرفض أو النقد البديل"
                />
                <AppSelect
                  aria-label={`مصدر التسوية البديلة للإيصال ${row.original.id}`}
                  className="h-8 w-28 text-xs"
                  value={bucketVal}
                  onValueChange={(v) =>
                    setAltBuckets((old) => ({
                      ...old,
                      [row.original.id]: v as "TREASURY" | "DRAWER",
                    }))
                  }
                >
                  <option value="TREASURY">خزينة</option>
                  <option value="DRAWER">درج وردية</option>
                </AppSelect>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={anyRowPending || noteVal.trim().length < 3}
                  onClick={() => void handleAlternativeCash(row.original)}
                >
                  تسوية نقدية بديلة
                </Button>
                {(!isRejectedUnsettled || canDismissRejected) && (
                  <Button
                    size="sm"
                    variant="ghost"
                    className="text-destructive"
                    disabled={anyRowPending || noteVal.trim().length < 3}
                    onClick={() =>
                      void handleReject(row.original, isRejectedUnsettled)
                    }
                  >
                    {isRejectedUnsettled ? "إغلاق بلا صرف" : "رفض"}
                  </Button>
                )}
              </div>
            </div>
          );
        },
      },
    ],
    [owner, references, actionNotes, altBuckets, anyRowPending, resolvedRefundShiftId],
  );
  return (
    <section className="space-y-3" dir="rtl">
      <div className="rounded border p-3 text-sm">
        <h2 className="font-bold">رد مقبوضات التوصيل</h2>
        <p className="text-muted-foreground">
          أجور الأمانة منفصلة عن البضاعة. غير النقد يبقى طلباً معلقاً حتى تثبيت
          نجاح الاسترداد لدى المزوّد؛ لا يخرج نقد من الدرج.
        </p>
      </div>
      <ExcessFeeRefundPanel
        key={branchId}
        branchId={branchId}
        initialDocumentNumber={initialDocumentNumber}
        defaultShiftId={defaultShiftId}
        onChanged={() => q.refetch()}
      />
      <div className={needsShiftPicker ? "grid grid-cols-1 gap-2 md:grid-cols-4" : "grid grid-cols-1 gap-2 md:grid-cols-3"}>
        <AppSelect
          aria-label="إرسالية رد أجرة التوصيل"
          value={selected}
          onValueChange={(value) => {
            setSelected(value);
            setRequestId(crypto.randomUUID());
          }}
        >
          <option value="">اختر الإرسالية المرتجعة</option>
          {q.data?.candidates.map((c) => (
            <option key={c.consignmentId} value={String(c.consignmentId)}>
              {c.consignmentNumber} — {c.invoiceNumber} — {fmt(c.fee)} د.ع
            </option>
          ))}
        </AppSelect>
        {needsShiftPicker && (
          <AppSelect
            aria-label="وردية رد اجرة التوصيل"
            value={shiftId}
            onValueChange={(value) => {
              setShiftId(value);
              setRequestId(crypto.randomUUID());
            }}
          >
            <option value="">اختر الوردية المفتوحة</option>
            {openShifts.data?.map((s) => (
              <option key={s.shiftId} value={String(s.shiftId)}>
                وردية #{s.shiftId} — {s.userName}
              </option>
            ))}
          </AppSelect>
        )}
        <Input
          aria-label="سبب رد الأجرة"
          value={reason}
          onChange={(e) => {
            setReason(e.target.value);
            setRequestId(crypto.randomUUID());
          }}
          placeholder="سبب رد أمانة الأجرة بعد رجوع البضاعة"
        />
        <Button
          variant="outline"
          disabled={!selected || reason.trim().length < 3 || (needsShiftPicker && !resolvedRefundShiftId) || request.isPending}
          onClick={() => void requestRefund()}
        >
          طلب رد الأجرة الأصلية
        </Button>
      </div>
      {(error || q.error) && (
        <p role="alert" className="text-destructive">
          {error ?? q.error?.message}
        </p>
      )}
      <DataTable
        columns={columns}
        data={q.data?.pending ?? []}
        loading={q.isLoading}
      />
      <p className="text-xs text-muted-foreground">
        تُعرض آخر 100 إيصال و100 إرسالية في الفرع. طلب الأجرة يعيد التحقق من
        جميع أعضاء الشحنة ولا يرد مبلغاً سُدد للناقل.
      </p>
    </section>
  );
}
