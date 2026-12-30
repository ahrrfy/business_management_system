import { useState } from "react";
import { Ban, CircleDollarSign, Printer, Undo2, UserCheck } from "lucide-react";
import { trpc } from "@/lib/trpc";
import { notify } from "@/lib/notify";
import { fmtBaghdadDate } from "@/lib/date";
import { D, fmt } from "@/lib/money";
import { printPlanScheduleReport } from "./installmentReportPrint";
import { printDoc } from "@/lib/printing/print";
import { LoadingState, ErrorState } from "@/components/PageState";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { MoneyInput } from "@/components/form/MoneyInput";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { ScrollTableShell } from "@/components/table/ScrollTableShell";
import { RowActions } from "@/components/list";
import { buildOperationalContactMessage } from "@/lib/whatsapp";
import { ACTION_LABELS } from "@shared/actionLabels";
import { useOperationPermission } from "@/hooks/useOperationPermission";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  type PlanLine,
  PLAN_STATUS_AR,
  LINE_STATUS_AR,
  StatusBadge,
} from "./installmentTypes";

interface PlanDetailDialogProps {
  planId: number;
  onClose: () => void;
  onPay: (line: PlanLine, branchId: number) => void;
  onChanged: () => Promise<void> | void;
  onOpenDossier?: (customerId: number) => void;
}

export function PlanDetailDialog({
  planId,
  onClose,
  onPay,
  onChanged,
  onOpenDossier,
}: PlanDetailDialogProps) {
  const plan = trpc.installments.get.useQuery({ planId });
  const adoptionAllowed = useOperationPermission("installments.adoptLegacyHistory").allowed;
  const rescheduleAllowed = useOperationPermission("installments.reschedule").allowed;
  const adopt = trpc.installments.adoptLegacyHistory.useMutation({
    onSuccess: async () => {
      notify.ok("تمت مطابقة السجل التاريخي مع السندات الأصلية");
      await plan.refetch();
      await onChanged();
    },
    onError: e => notify.err(e.message),
  });
  const [bounceTarget, setBounceTarget] = useState<PlanLine | null>(null);
  const [bounceNote, setBounceNote] = useState("");
  const [cancelOpen, setCancelOpen] = useState(false);
  const [cancelReason, setCancelReason] = useState("");
  const [cancelClientRequestId, setCancelClientRequestId] = useState(() => crypto.randomUUID());
  const [rescheduleOpen, setRescheduleOpen] = useState(false);
  const [rescheduleReason, setRescheduleReason] = useState("");
  const [rescheduleLines, setRescheduleLines] = useState<Array<{ dueDate: string; amount: string }>>([]);
  const [rescheduleRequestId, setRescheduleRequestId] = useState(() => crypto.randomUUID());

  const bounce = trpc.installments.bounce.useMutation({
    onSuccess: async (res) => {
      notify.ok(res.reversed ? "سُجِّل ارتجاع الصك وعُكِس التحصيل (رُدَّ رصيد العميل)" : "سُجِّل ارتجاع الصك");
      setBounceTarget(null);
      setBounceNote("");
      await plan.refetch();
      await onChanged();
    },
    onError: (e) => notify.err(e.message || "تعذّر تسجيل الارتجاع"),
  });
  const cancel = trpc.installments.cancel.useMutation({
    onSuccess: async () => {
      notify.ok("أُلغيت الخطة");
      setCancelOpen(false);
      await plan.refetch();
      await onChanged();
    },
    onError: (e) => notify.err(e.message || "تعذّر إلغاء الخطة"),
  });
  const reschedule = trpc.installments.reschedule.useMutation({
    onSuccess: async () => {
      notify.ok("أُعيدت جدولة الأقساط غير المسدّدة بنجاح");
      setRescheduleOpen(false);
      setRescheduleReason("");
      await plan.refetch();
      await onChanged();
    },
    onError: (e) => notify.err(e.message || "تعذّر إعادة جدولة الأقساط"),
  });

  const p = plan.data;
  const hasPaid = (p?.lines ?? []).some((l) => D(l.paidAmount).gt(0) || l.pendingApproval || l.reconciliationRequired);

  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-3xl">
        <DialogHeader>
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <DialogTitle>خطة الأقساط #{planId}</DialogTitle>
            <div className="flex items-center gap-2">
              {p && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => printPlanScheduleReport(p)}
                  className="gap-1.5 h-7 text-xs"
                >
                  <Printer className="size-3.5" />
                  طباعة جدول الأقساط
                </Button>
              )}
              {p && onOpenDossier && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => onOpenDossier(p.customerId)}
                  className="gap-1.5 h-7 text-xs"
                >
                  <UserCheck className="size-3.5" />
                  الملف الشامل
                </Button>
              )}
            </div>
          </div>
          {p && (
            <DialogDescription>
              {p.customerName} — الإجمالي <span dir="ltr" className="tabular-nums">{fmt(p.totalAmount)}</span> د.ع
              {D(p.downPayment).gt(0) && <> (دفعة أولى <span dir="ltr" className="tabular-nums">{fmt(p.downPayment)}</span>)</>}
              {p.invoiceId != null && <> — مرتبطة بالفاتورة #{p.invoiceId}</>}
            </DialogDescription>
          )}
        </DialogHeader>

        {plan.isLoading && <LoadingState />}
        {plan.isError && <ErrorState message="تعذّر تحميل الخطة." onRetry={() => plan.refetch()} />}

        {p && (
          <div className="space-y-3">
            <div className="flex flex-wrap items-center gap-2 text-sm">
              <StatusBadge map={PLAN_STATUS_AR} value={p.status} />
              {p.notes && <span className="text-xs text-muted-foreground">{p.notes}</span>}
            </div>

            <p className="text-sm">صافي المدفوع على الفاتورة: {fmt(p.invoiceNetPaidAmount ?? "0")} د.ع — مبالغ الجدول أدناه هي التحصيل الموثق لهذه الخطة.</p>
            {p.reconciliationRequired && <p role="alert" className="text-sm text-[var(--sem-warn)]">تحتاج الخطة مطابقة السندات مع الفاتورة. التحصيل والإلغاء والارتجاع متوقفة حتى تسوية الاختلاف.</p>}
            {p.reconciliationRequired && p.status !== "CANCELLED" && adoptionAllowed && (
              <div className="space-y-1">
                <Button variant="outline" disabled={adopt.isPending} onClick={() => adopt.mutate({ planId })}>
                  {adopt.isPending ? ACTION_LABELS.processing : "مطابقة السجل التاريخي"}
                </Button>
                <p className="text-xs text-muted-foreground">يُثبت السندات الأصلية المطابقة فقط، دون قبض أو صرف جديد. يبقى التاريخ غير المثبت بحاجة إلى مراجعة.</p>
              </div>
            )}
            <ScrollTableShell maxHeightClass="max-h-80">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead className="text-center">#</TableHead>
                    <TableHead className="text-center">الاستحقاق</TableHead>
                    <TableHead className="text-left">المجدول</TableHead><TableHead className="text-left">المحصّل الموثق</TableHead><TableHead className="text-left">المتبقي</TableHead>
                    <TableHead className="text-center">النوع</TableHead>
                    <TableHead className="text-center">الحالة</TableHead>
                    <TableHead className="text-right">ملاحظة/سند</TableHead>
                    <TableHead className="text-center">إجراءات</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {p.lines.map((l) => (
                    <TableRow key={l.id}>
                      <TableCell className="text-center tabular-nums">{l.seq}</TableCell>
                      <TableCell className="text-center text-xs tabular-nums" dir="ltr">{l.dueDate}</TableCell>
                      <TableCell className="text-left font-semibold tabular-nums" dir="ltr">{fmt(l.amount)}</TableCell><TableCell className="text-left tabular-nums" dir="ltr">{fmt(l.paidAmount)}</TableCell><TableCell className="text-left tabular-nums" dir="ltr">{fmt(l.remainingAmount)}</TableCell>
                      <TableCell className="text-center text-xs">
                        {l.kind === "CHECK" ? `صك ${l.checkNumber ?? ""}${l.bankName ? ` — ${l.bankName}` : ""}` : "نقدي"}
                      </TableCell>
                      <TableCell className="text-center"><StatusBadge map={LINE_STATUS_AR} value={l.status} /></TableCell>
                      <TableCell className="text-right text-xs text-muted-foreground">
                        {l.reconciliationRequired && <div>تحتاج مطابقة السندات التاريخية</div>}{l.pendingApproval && <div>بانتظار اعتماد السند</div>}
                        {l.paymentHistory.map(payment => <div key={payment.id} dir="rtl">سند #{payment.voucherNumber ?? payment.receiptId} — <span dir="ltr">{fmt(payment.effectAmount)}</span>{payment.reversed ? " — معكوس" : ""}</div>)}
                        {l.receiptId != null && l.note ? " — " : ""}
                        {l.note ?? ""}
                      </TableCell>
                      <TableCell className="text-center whitespace-nowrap">
                        <RowActions
                          mode="inline"
                          contact={{
                            phone: p.customerPhone,
                            label: `واتساب ${p.customerName}`,
                            message: buildOperationalContactMessage({
                              entityLabel: "قسط",
                              reference: `${p.id}-${l.seq}`,
                              partyName: p.customerName,
                              title: `قيمة القسط: ${fmt(l.amount)} د.ع`,
                              dueAt: l.dueDate,
                              status: LINE_STATUS_AR[l.status]?.label ?? l.status,
                              nextAction: "يرجى تأكيد حالة السداد.",
                            }),
                            gate: { module: "treasury", level: "READ" },
                          }}
                          actions={[
                            {
                              key: "pay",
                              kind: "pay",
                              label: "سداد",
                              icon: CircleDollarSign,
                              hidden: p.status !== "ACTIVE" || l.reconciliationRequired || l.pendingApproval || D(l.remainingAmount).lte(0),
                              onSelect: () => onPay(l, Number(p.branchId)),
                              gate: { roles: ["manager", "accountant"], module: "treasury", level: "FULL" },
                            },
                            {
                              key: "bounce",
                              kind: "reverse",
                              label: "ارتجاع",
                              icon: Undo2,
                              variant: "destructive",
                              hidden:
                                p.status === "CANCELLED" || l.reconciliationRequired || l.pendingApproval
                                || l.kind !== "CHECK"
                                || (l.status !== "PENDING" && !(l.status === "PAID" && l.receiptPaymentMethod === "CHECK")),
                              onSelect: () => setBounceTarget(l),
                              gate: { roles: ["manager", "accountant"], module: "treasury", level: "FULL" },
                            },
                          ]}
                        />
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </ScrollTableShell>

            {p.status === "ACTIVE" && (
              <div className="flex flex-wrap items-center justify-between gap-2">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => {
                    const activeLines = p.lines.filter((l) => l.status !== "CANCELLED");
                    const totalPlanD = activeLines.reduce((acc, l) => acc.plus(D(l.amount)), D(0));
                    const totalRemD = activeLines.reduce((acc, l) => acc.plus(D(l.remainingAmount)), D(0));
                    const totalPaidD = totalPlanD.minus(totalRemD).clamp(0, Infinity);
                    void printDoc({
                      kind: "receipt",
                      title: "ملخص خطة أقساط",
                      subtitle: `#${p.id}`,
                      meta: [
                        `العميل: ${p.customerName}`,
                        ...(p.customerPhone ? [`الهاتف: ${p.customerPhone}`] : []),
                        `عدد الأقساط: ${activeLines.length}`,
                      ],
                      columns: ["#", "الاستحقاق", "القسط", "المتبقي"],
                      rows: p.lines.map((l) => [
                        String(l.seq),
                        fmtBaghdadDate(l.dueDate),
                        fmt(l.amount),
                        l.status === "CANCELLED"
                          ? "ملغى (مُعاد جدولته)"
                          : D(l.remainingAmount).lte(0)
                            ? "مسدّد"
                            : fmt(l.remainingAmount),
                      ]),
                      totals: [
                        { label: "إجمالي الخطة", value: `${fmt(totalPlanD.toFixed(2))} د.ع` },
                        { label: "المسدّد", value: `${fmt(totalPaidD.toFixed(2))} د.ع` },
                        { label: "المتبقي الكلي", value: `${fmt(totalRemD.toFixed(2))} د.ع`, emphasize: true },
                      ],
                    }).then((res) => {
                      if (!res.ok) notify.err("تعذّر الطباعة الحرارية — تحقّق من الطابعة أو مانع النوافذ المنبثقة");
                    });
                  }}
                >
                  <Printer aria-hidden className="size-3.5" /> ملخص 80مم
                </Button>
                {rescheduleAllowed && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={p.reconciliationRequired}
                    title={
                      p.reconciliationRequired
                        ? "أكمل مطابقة السجل التاريخي أولاً قبل إعادة الجدولة"
                        : undefined
                    }
                    onClick={() => {
                      const unpaid = p.lines
                        .filter(
                          (l) =>
                            D(l.paidAmount).lte(0) &&
                            (l.status === "PENDING" || l.status === "BOUNCED"),
                        )
                        .map((l) => ({
                          dueDate: String(l.dueDate).slice(0, 10),
                          amount: D(l.remainingAmount).toFixed(2),
                        }));
                      if (unpaid.length === 0) {
                        notify.err("لا توجد أقساط معلّقة أو مرتجعة قابلة لإعادة الجدولة");
                        return;
                      }
                      setRescheduleLines(unpaid);
                      setRescheduleRequestId(crypto.randomUUID());
                      setRescheduleOpen(true);
                    }}
                  >
                    إعادة جدولة المتبقي
                  </Button>
                )}
                <Button
                  variant="ghost"
                  className="gap-1 text-destructive"
                  disabled={hasPaid}
                  title={hasPaid ? "لا يمكن إلغاء خطة سُدِّد منها قسط" : undefined}
                  onClick={() => {
                    setCancelClientRequestId(crypto.randomUUID());
                    setCancelOpen(true);
                  }}
                >
                  <Ban className="size-4" aria-hidden /> إلغاء الخطة
                </Button>
              </div>
            )}
          </div>
        )}

        {/* حوار الارتجاع */}
        <Dialog open={bounceTarget != null} onOpenChange={(o) => { if (!o) { setBounceTarget(null); setBounceNote(""); } }}>
          <DialogContent className="z-[100] sm:max-w-md">
            <DialogHeader>
              <DialogTitle>ارتجاع صك — القسط رقم {bounceTarget?.seq}</DialogTitle>
              <DialogDescription>
                {D(bounceTarget?.paidAmount ?? "0").gt(0)
                  ? "الصك مُحصَّل — سيُصدَر إيصال صرف معاكس (خزينة) ويُستعاد رصيد العميل بمقدار سند الشيك الفعلي، ثم يُوسم «صك مرتجع» قابلاً للسداد لاحقاً."
                  : "يُوسم القسط «صك مرتجع» بلا أي حركة مالية (الصك لم يُحصَّل أصلاً)، ويبقى قابلاً للسداد لاحقاً."}
              </DialogDescription>
            </DialogHeader>
            <div className="space-y-1">
              <Label htmlFor="plan-bounce-note">سبب الارتجاع</Label>
              <Textarea id="plan-bounce-note" aria-label="سبب الارتجاع" value={bounceNote} onChange={(e) => setBounceNote(e.target.value)} rows={2} maxLength={255} placeholder="مثال: رصيد غير كافٍ" />
            </div>
            <DialogFooter>
              <Button variant="outline" onClick={() => setBounceTarget(null)}>تراجع</Button>
              <Button
                variant="destructive"
                disabled={bounce.isPending}
                onClick={() => bounceTarget && bounce.mutate({ lineId: bounceTarget.id, note: bounceNote.trim() || undefined })}
              >
                {bounce.isPending ? ACTION_LABELS.processing : "تسجيل الارتجاع"}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>

        {/* حوار إعادة الجدولة */}
        <Dialog open={rescheduleOpen} onOpenChange={(o) => { if (!o) setRescheduleOpen(false); }}>
          <DialogContent className="z-[100] sm:max-w-lg">
            <DialogHeader>
              <DialogTitle>إعادة جدولة الأقساط المتبقية #{planId}</DialogTitle>
              <DialogDescription>عدّل تواريخ ومبالغ الأقساط غير المسدّدة مع الحفاظ على تطابق الإجمالي المتبقي.</DialogDescription>
            </DialogHeader>
            <div className="space-y-2 max-h-60 overflow-y-auto">
              {rescheduleLines.map((row, idx) => (
                <div key={idx} className="grid grid-cols-2 gap-2">
                  <Input
                    type="date"
                    dir="ltr"
                    value={row.dueDate}
                    onChange={(e) =>
                      setRescheduleLines((prev) =>
                        prev.map((item, i) => (i === idx ? { ...item, dueDate: e.target.value } : item)),
                      )
                    }
                  />
                  <MoneyInput
                    ariaLabel={`مبلغ القسط ${idx + 1}`}
                    value={row.amount}
                    onChange={(val) =>
                      setRescheduleLines((prev) =>
                        prev.map((item, i) => (i === idx ? { ...item, amount: val } : item)),
                      )
                    }
                  />
                </div>
              ))}
            </div>
            <div className="space-y-1">
              <Label htmlFor="plan-reschedule-reason">سبب إعادة الجدولة</Label>
              <Textarea id="plan-reschedule-reason" value={rescheduleReason} onChange={(e) => setRescheduleReason(e.target.value)} rows={2} maxLength={500} placeholder="اختياري" />
            </div>
            <DialogFooter>
              <Button variant="outline" onClick={() => setRescheduleOpen(false)}>تراجع</Button>
              <Button
                disabled={reschedule.isPending || rescheduleLines.length === 0}
                onClick={() =>
                  reschedule.mutate({
                    planId,
                    reason: rescheduleReason.trim() || undefined,
                    clientRequestId: rescheduleRequestId,
                    lines: rescheduleLines,
                  })
                }
              >
                {reschedule.isPending ? ACTION_LABELS.processing : "حفظ الجدولة"}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>

        {/* حوار الإلغاء */}
        <Dialog open={cancelOpen} onOpenChange={(o) => { if (!o) setCancelOpen(false); }}>
          <DialogContent className="z-[100] sm:max-w-md">
            <DialogHeader>
              <DialogTitle>إلغاء خطة الأقساط #{planId}</DialogTitle>
              <DialogDescription>تُلغى الخطة وكل أقساطها المعلَّقة — متاح فقط لخطة بلا أي قسط مسدَّد.</DialogDescription>
            </DialogHeader>
            <div className="space-y-1">
              <Label htmlFor="plan-cancel-reason">سبب الإلغاء</Label>
              <Textarea id="plan-cancel-reason" aria-label="سبب الإلغاء" value={cancelReason} onChange={(e) => setCancelReason(e.target.value)} rows={2} maxLength={500} placeholder="اختياري" />
            </div>
            <DialogFooter>
              <Button variant="outline" onClick={() => setCancelOpen(false)}>تراجع</Button>
              <Button
                variant="destructive"
                disabled={cancel.isPending}
                onClick={() => cancel.mutate({
                  planId,
                  reason: cancelReason.trim() || undefined,
                  clientRequestId: cancelClientRequestId,
                })}
              >
                {cancel.isPending ? ACTION_LABELS.processing : "تأكيد الإلغاء"}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      </DialogContent>
    </Dialog>
  );
}
