import { useState } from "react";
import { trpc } from "@/lib/trpc";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { toast } from "sonner";
import { CheckCircle2, Loader2, RefreshCw, Scale } from "lucide-react";

interface ReconcileDeliveryArDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  branchId?: number | null;
}

function fmtMoney(v: string | number | null | undefined): string {
  const n = Number(v ?? 0);
  return Number.isFinite(n) ? Math.round(n).toLocaleString("en-US") : "0";
}

/**
 * E3 (PR #5): نافذة المالك لمعاينة وتصفية ذمم العملاء التاريخية العالقة
 * لفواتير تم تحصيلها/توريدها عبر التوصيل دون تبرئة ذمّة العميل.
 */
export function ReconcileDeliveryArDialog({
  open,
  onOpenChange,
  branchId,
}: ReconcileDeliveryArDialogProps) {
  const utils = trpc.useUtils();
  const [reason, setReason] = useState(
    "تصفية ذمم عملاء تاريخية لفواتير مستحصلة عبر التوصيل",
  );
  const [legacyOpen, setLegacyOpen] = useState(false);
  const [legacyCnId, setLegacyCnId] = useState("");
  const [legacyChargeId, setLegacyChargeId] = useState("");
  const [legacyReason, setLegacyReason] = useState(
    "تسوية التزام إعادة تصنيف قديم غير نقدية",
  );

  const legacyPreviewMut = trpc.delivery.settleLegacyReclassLiability.useMutation({
    onError: (err) => toast.error(err.message),
  });
  const legacyApplyMut = trpc.delivery.settleLegacyReclassLiability.useMutation({
    onSuccess: (res) => {
      toast.success(
        res.alreadySettled
          ? "الالتزام مسوى مسبقا"
          : `تمت التسوية غير النقدية بمبلغ ${fmtMoney(res.amount)} د.ع`,
      );
      void utils.delivery.invalidate();
      void utils.customers.invalidate();
      void utils.reports.invalidate();
      legacyPreviewMut.reset();
    },
    onError: (err) => toast.error(err.message),
  });

  const previewMutation = trpc.delivery.reconcileCustomerAr.useMutation({
    onError: (err) => toast.error(err.message),
  });
  const applyMutation = trpc.delivery.reconcileCustomerAr.useMutation({
    onSuccess: (res) => {
      toast.success(
        `تمت التسوية الذرية لـ ${res.appliedCount} إرسالية بإجمالي ${fmtMoney(res.totalReconcileAmount)} د.ع`,
      );
      void utils.delivery.invalidate();
      void utils.customers.invalidate();
      void utils.reports.invalidate();
      previewMutation.mutate({ dryRun: true, branchId: branchId ?? null });
    },
    onError: (err) => toast.error(err.message),
  });

  const data = previewMutation.data;

  const handlePreview = () => {
    previewMutation.mutate({ dryRun: true, branchId: branchId ?? null });
  };

  const handleApply = () => {
    if (!data || data.candidates.length === 0) return;
    applyMutation.mutate({
      dryRun: false,
      branchId: branchId ?? null,
      consignmentIds: data.candidates.map((c) => c.consignmentId),
      reason: reason.trim(),
    });
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-4xl max-h-[85vh] flex flex-col" dir="rtl">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Scale className="h-5 w-5 text-primary" />
            تسوية ذمم العملاء العالقة لفواتير التوصيل المستحصلة
          </DialogTitle>
          <DialogDescription>
            تفحص الأداة الفواتير التي تم استلام أو توريد مبلغها عبر جهة التوصيل وبقيت
            مفتوحة في ذمة العميل، وتقيّد تسوية محاسبية متوازنة (Append-Only) دون تعديل أي قيد قديم.
          </DialogDescription>
        </DialogHeader>

        <div className="flex items-center justify-between gap-2 py-2">
          <Button
            type="button"
            variant="outline"
            onClick={handlePreview}
            disabled={previewMutation.isPending || applyMutation.isPending}
          >
            {previewMutation.isPending ? (
              <Loader2 className="h-4 w-4 ml-2 animate-spin" />
            ) : (
              <RefreshCw className="h-4 w-4 ml-2" />
            )}
            معاينة الفروقات العالقة (فحص آمن)
          </Button>
          {data && (
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <Badge variant="secondary">العملاء: {data.customerCount}</Badge>
              <Badge variant="secondary">الإرساليات: {data.candidates.length}</Badge>
              <Badge variant="default">
                إجمالي التسوية: {fmtMoney(data.totalReconcileAmount)} د.ع
              </Badge>
            </div>
          )}
        </div>

        <div className="flex-1 overflow-auto border rounded-md">
          {!data ? (
            <div className="p-8 text-center text-sm text-muted-foreground">
              اضغط «معاينة الفروقات العالقة» لفحص الحسابات قبل تنفيذ أي تسوية.
            </div>
          ) : data.candidates.length === 0 ? (
            <div className="p-8 text-center text-sm text-[var(--sem-pos)] flex flex-col items-center gap-2">
              <CheckCircle2 className="h-7 w-7" />
              لا توجد أي ذمم عملاء عالقة لفواتير مستحصلة عبر التوصيل — الحسابات متوازنة.
            </div>
          ) : (
            <table className="w-full text-xs text-right">
              <thead className="bg-muted/60 sticky top-0">
                <tr>
                  <th className="p-2">العميل</th>
                  <th className="p-2">الفاتورة</th>
                  <th className="p-2">الإرسالية / المندوب</th>
                  <th className="p-2">المحصل بالتوصيل</th>
                  <th className="p-2">متبقي الفاتورة</th>
                  <th className="p-2">مبلغ التسوية</th>
                </tr>
              </thead>
              <tbody className="divide-y">
                {data.candidates.map((row) => (
                  <tr key={row.consignmentId} className="hover:bg-muted/30">
                    <td className="p-2 font-medium">{row.customerName}</td>
                    <td className="p-2 font-mono">{row.invoiceNumber}</td>
                    <td className="p-2">
                      <div className="font-mono">{row.consignmentNumber}</div>
                      <div className="text-2xs text-muted-foreground">{row.partyName}</div>
                    </td>
                    <td className="p-2">{fmtMoney(row.collectedEvidence)} د.ع</td>
                    <td className="p-2">{fmtMoney(row.invoiceRemaining)} د.ع</td>
                    <td className="p-2 font-semibold text-[var(--sem-pos)] tabular-nums">
                      {fmtMoney(row.reconcileAmount)} د.ع
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>

        {data && data.candidates.length > 0 && (
          <div className="space-y-1.5 pt-2">
            <label htmlFor="reconcile-ar-reason" className="text-xs font-medium">سبب التسوية (يُوثَّق في سجل التدقيق)</label>
            <Input
              id="reconcile-ar-reason"
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              placeholder="اكتب سبب تنفيذ تسوية ذمم التوصيل"
            />
          </div>
        )}

        <div className="border-t pt-2 space-y-2">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="text-xs"
            onClick={() => setLegacyOpen((v) => !v)}
          >
            {legacyOpen
              ? "إخفاء تسوية التزام إعادة التصنيف القديم"
              : "تسوية التزام إعادة تصنيف قديم (للمالك، غير نقدية)"}
          </Button>
          {legacyOpen && (
            <div className="rounded-md border p-3 space-y-2 bg-muted/20 text-xs">
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                <Input
                  type="number"
                  min={1}
                  aria-label="رقم الإرسالية"
                  placeholder="رقم الإرسالية"
                  value={legacyCnId}
                  onChange={(e) => {
                    setLegacyCnId(e.target.value);
                    legacyPreviewMut.reset();
                  }}
                />
                <Input
                  type="number"
                  min={1}
                  aria-label="رقم الأجر الإضافي"
                  placeholder="رقم الأجر الإضافي"
                  value={legacyChargeId}
                  onChange={(e) => {
                    setLegacyChargeId(e.target.value);
                    legacyPreviewMut.reset();
                  }}
                />
                <Input
                  aria-label="سبب التسوية"
                  placeholder="سبب التسوية"
                  value={legacyReason}
                  onChange={(e) => setLegacyReason(e.target.value)}
                />
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={
                    !(Number(legacyCnId) > 0) ||
                    !(Number(legacyChargeId) > 0) ||
                    legacyReason.trim().length < 5 ||
                    legacyPreviewMut.isPending ||
                    legacyApplyMut.isPending
                  }
                  onClick={() =>
                    legacyPreviewMut.mutate({
                      consignmentId: Number(legacyCnId),
                      chargeId: Number(legacyChargeId),
                      reason: legacyReason.trim(),
                      dryRun: true,
                    })
                  }
                >
                  معاينة الالتزام
                </Button>
                <Button
                  type="button"
                  size="sm"
                  disabled={
                    !legacyPreviewMut.data ||
                    legacyPreviewMut.data.alreadySettled ||
                    legacyApplyMut.isPending
                  }
                  onClick={() =>
                    legacyApplyMut.mutate({
                      consignmentId: Number(legacyCnId),
                      chargeId: Number(legacyChargeId),
                      reason: legacyReason.trim(),
                      dryRun: false,
                    })
                  }
                >
                  {legacyApplyMut.isPending && (
                    <Loader2 className="h-3.5 w-3.5 ml-1 animate-spin" />
                  )}
                  تنفيذ تسوية غير نقدية
                </Button>
                {legacyPreviewMut.data && (
                  <span className="text-muted-foreground">
                    {legacyPreviewMut.data.alreadySettled
                      ? `مسوى مسبقا (${fmtMoney(legacyPreviewMut.data.amount)} د.ع)`
                      : `المبلغ القابل للتسوية: ${fmtMoney(legacyPreviewMut.data.amount)} د.ع`}
                  </span>
                )}
              </div>
            </div>
          )}
        </div>

        <DialogFooter className="gap-2 pt-2">
          <Button
            type="button"
            variant="ghost"
            onClick={() => onOpenChange(false)}
          >
            إغلاق
          </Button>
          <Button
            type="button"
            onClick={handleApply}
            disabled={
              !data ||
              data.candidates.length === 0 ||
              reason.trim().length < 5 ||
              applyMutation.isPending
            }
          >
            {applyMutation.isPending && (
              <Loader2 className="h-4 w-4 ml-2 animate-spin" />
            )}
            تنفيذ التسوية الذرية ({data?.candidates.length ?? 0})
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
