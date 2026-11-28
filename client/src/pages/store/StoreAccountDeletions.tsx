import { useState } from "react";
import { CheckCircle2, Eye, ShieldAlert, Trash2, XCircle } from "lucide-react";

import { EmptyState, ErrorState, LoadingState } from "@/components/PageState";
import { PageHeader } from "@/components/PageHeader";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { confirm } from "@/lib/confirm";
import { formatIqd } from "@/lib/money";
import { notify } from "@/lib/notify";
import { trpc } from "@/lib/trpc";
import { ACTION_LABELS } from "@shared/actionLabels";

type DeletionStatus = "PENDING_REVIEW" | "COMPLETED" | "REJECTED";

function statusLabel(st: DeletionStatus): string {
  if (st === "COMPLETED") return "تم الحذف واخفاء الهوية";
  if (st === "REJECTED") return "مرفوض";
  return "بانتظار المراجعة";
}

function statusDesc(st: DeletionStatus): string {
  if (st === "COMPLETED") {
    return "طلبات نفذ لها اخفاء الهوية والغاء الجلسات والقسائم غير المستخدمة مع حفظ القيود المحاسبية لمدة 365 يوما.";
  }
  if (st === "REJECTED") {
    return "طلبات رفضت لعدم التحقق من الملكية او بناء على مراجعة الادارة.";
  }
  return "طلبات حذف الحساب الواردة من صفحة الخصوصية بانتظار التحقق وتنفيذ اخفاء الهوية القانوني.";
}

const dateFmt = new Intl.DateTimeFormat("ar-IQ-u-nu-latn", {
  day: "numeric",
  month: "short",
  year: "numeric",
  hour: "2-digit",
  minute: "2-digit",
});

function fmtDate(val: Date | string | null | undefined): string {
  if (!val) return "—";
  const d = val instanceof Date ? val : new Date(val);
  return Number.isNaN(d.getTime()) ? "—" : dateFmt.format(d);
}

function statusBadgeVariant(status: DeletionStatus) {
  if (status === "COMPLETED") return "success" as const;
  if (status === "REJECTED") return "danger" as const;
  return "warning" as const;
}

export default function StoreAccountDeletions() {
  const [status, setStatus] = useState<DeletionStatus>("PENDING_REVIEW");
  const [detailId, setDetailId] = useState<number | null>(null);
  const [rejectNote, setRejectNote] = useState("");

  const utils = trpc.useUtils();
  const listQ = trpc.storeAdmin.accountDeletions.list.useQuery({ status, limit: 100 });
  const detailQ = trpc.storeAdmin.accountDeletions.get.useQuery(
    { requestId: detailId ?? 0 },
    { enabled: detailId != null },
  );

  const executeM = trpc.storeAdmin.accountDeletions.execute.useMutation({
    onSuccess: async (res) => {
      await Promise.all([
        utils.storeAdmin.accountDeletions.list.invalidate(),
        utils.storeAdmin.accountDeletions.get.invalidate(),
      ]);
      notify.ok(
        res.anonymizedCustomerId != null
          ? "تم تنفيذ حذف الحساب واخفاء البيانات الشخصية بنجاح"
          : "تم اغلاق طلب الحذف وتوثيق المعالجة بنجاح",
      );
      setDetailId(null);
    },
    onError: (err) => notify.err(err),
  });

  const rejectM = trpc.storeAdmin.accountDeletions.reject.useMutation({
    onSuccess: async () => {
      await Promise.all([
        utils.storeAdmin.accountDeletions.list.invalidate(),
        utils.storeAdmin.accountDeletions.get.invalidate(),
      ]);
      notify.ok("تم رفض طلب حذف الحساب وتوثيق القرار");
      setRejectNote("");
      setDetailId(null);
    },
    onError: (err) => notify.err(err),
  });

  async function handleExecute(requestId: number, requestNumber: string) {
    const ok = await confirm({
      title: "تنفيذ حذف الحساب واخفاء الهوية",
      description: `سيتم اخفاء البيانات الشخصية للعميل المرتبط بالطلب ${requestNumber} وابطال جلساته وقسائمه غير المستخدمة وانهاء رصيد نقاط الولاء مع الاحتفاظ بالفواتير لمدة 365 يوما. هذا الاجراء نهائي.`,
      confirmText: "تنفيذ الحذف النهائي",
      variant: "danger",
    });
    if (ok) executeM.mutate({ requestId });
  }

  async function handleReject(requestId: number) {
    const ok = await confirm({
      title: "رفض طلب حذف الحساب",
      description: "سيتم تحويل حالة الطلب الى مرفوض دون مساس بحساب العميل.",
      confirmText: "تأكيد الرفض",
      variant: "warning",
    });
    if (ok) {
      rejectM.mutate({
        requestId,
        rejectionNote: rejectNote.trim() || undefined,
      });
    }
  }

  const rows = listQ.data ?? [];
  const detail = detailQ.data;

  return (
    <div className="mx-auto max-w-6xl space-y-4 pb-8">
      <PageHeader
        title="طلبات حذف الحساب والخصوصية"
        description="مراجعة وتنفيذ طلبات حذف حسابات المتجر الواردة عبر نموذج الويب وفق متطلبات الخصوصية ومتاجر التطبيقات."
      />

      <section
        aria-label="حالة الطلبات"
        className="rounded-xl border bg-muted/30 p-3"
      >
        <div className="flex flex-wrap gap-2">
          {(["PENDING_REVIEW", "COMPLETED", "REJECTED"] as const).map((val) => (
            <Button
              key={val}
              type="button"
              size="sm"
              variant={status === val ? "default" : "outline"}
              aria-pressed={status === val}
              onClick={() => setStatus(val)}
            >
              {statusLabel(val)}
            </Button>
          ))}
        </div>
        <p className="mt-2 text-sm text-muted-foreground">
          {statusDesc(status)}
        </p>
      </section>

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-base">
            <ShieldAlert aria-hidden className="size-4" />
            {statusLabel(status)} ({rows.length})
          </CardTitle>
          <CardDescription>{statusDesc(status)}</CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          {listQ.isLoading ? (
            <LoadingState message={ACTION_LABELS.loading} />
          ) : listQ.isError ? (
            <ErrorState
              message={listQ.error.message}
              onRetry={() => listQ.refetch()}
            />
          ) : rows.length === 0 ? (
            <EmptyState
              reason="NO_ROWS_YET"
              title={`لا توجد طلبات بحالة ${statusLabel(status)} حاليا.`}
              description="تظهر هنا الطلبات المرسلة من صفحة حذف الحساب في المتجر العام."
            />
          ) : (
            rows.map((row) => (
              <Card key={row.id}>
                <CardContent className="p-4 space-y-3">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-mono text-sm font-bold" dir="ltr">
                        {row.requestNumber}
                      </span>
                      <Badge variant={statusBadgeVariant(row.status)}>
                        {statusLabel(row.status)}
                      </Badge>
                    </div>
                    <div className="text-xs text-muted-foreground flex flex-wrap gap-x-3 gap-y-1">
                      <span>تاريخ الطلب: {fmtDate(row.createdAt)}</span>
                      {row.processedAt && (
                        <span>تاريخ المعالجة: {fmtDate(row.processedAt)}</span>
                      )}
                      <span>نهاية الحفظ القانوني: {fmtDate(row.retentionUntil)}</span>
                    </div>
                  </div>

                  <div className="flex items-center gap-2">
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      onClick={() => {
                        setRejectNote("");
                        setDetailId(row.id);
                      }}
                    >
                      <Eye aria-hidden className="size-4" />
                      التفاصيل والمراجعة
                    </Button>
                    {row.status === "PENDING_REVIEW" && (
                      <Button
                        type="button"
                        size="sm"
                        variant="destructive"
                        disabled={executeM.isPending || rejectM.isPending}
                        onClick={() => void handleExecute(row.id, row.requestNumber)}
                      >
                        <Trash2 aria-hidden className="size-4" />
                        {executeM.isPending ? ACTION_LABELS.processing : "تنفيذ الحذف"}
                      </Button>
                    )}
                  </div>
                </div>

                <div className="grid gap-2 sm:grid-cols-3 rounded-lg bg-muted/40 p-2.5 text-xs">
                  <div>
                    <span className="text-muted-foreground">الحساب المطابق: </span>
                    <span className="font-semibold">
                      {row.customerId != null
                        ? `${row.customerName ?? "عميل"} (#${row.customerId})`
                        : "لا يوجد عميل مسجل مطابق"}
                    </span>
                  </div>
                  <div>
                    <span className="text-muted-foreground">الرصيد المالي: </span>
                    <span className="font-semibold tabular-nums">
                      {row.customerBalance != null ? formatIqd(row.customerBalance) : "0 د.ع"}
                    </span>
                  </div>
                  <div>
                    <span className="text-muted-foreground">سبب الطلب: </span>
                    <span className="font-medium">{row.reason || "غير مذكور"}</span>
                  </div>
                </div>
                </CardContent>
              </Card>
            ))
          )}
        </CardContent>
      </Card>

      <Dialog
        open={detailId != null}
        onOpenChange={(open) => {
          if (!open) {
            setDetailId(null);
            setRejectNote("");
          }
        }}
      >
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>مراجعة طلب حذف الحساب</DialogTitle>
            <DialogDescription>
              تحقق من عدم وجود ذمم مالية مفتوحة او طلبات قيد التوصيل قبل تنفيذ اخفاء الهوية.
            </DialogDescription>
          </DialogHeader>

          {detailQ.isLoading ? (
            <LoadingState message={ACTION_LABELS.loading} />
          ) : detailQ.isError ? (
            <ErrorState
              message={detailQ.error.message}
              onRetry={() => detailQ.refetch()}
            />
          ) : detail ? (
            <div className="space-y-3 text-sm">
              <div className="rounded-lg border p-3 space-y-2">
                <div className="flex items-center justify-between">
                  <span className="text-muted-foreground">رقم المتابعة</span>
                  <span className="font-mono font-bold" dir="ltr">
                    {detail.requestNumber}
                  </span>
                </div>
                <div className="flex items-center justify-between">
                  <span className="text-muted-foreground">الحالة</span>
                  <Badge variant={statusBadgeVariant(detail.status)}>
                    {statusLabel(detail.status)}
                  </Badge>
                </div>
                <div className="flex items-center justify-between">
                  <span className="text-muted-foreground">العميل المرتبط</span>
                  <span className="font-semibold">
                    {detail.customerId != null
                      ? `${detail.customerName ?? "عميل"} (#${detail.customerId})`
                      : "لا يوجد سجل نشط مطابق لبصمة الهاتف"}
                  </span>
                </div>
                {detail.customerPhone && (
                  <div className="flex items-center justify-between">
                    <span className="text-muted-foreground">الهاتف المسجل</span>
                    <span className="font-mono" dir="ltr">
                      {detail.customerPhone}
                    </span>
                  </div>
                )}
                <div className="flex items-center justify-between">
                  <span className="text-muted-foreground">رصيد الذمة الحالي</span>
                  <span className="font-bold tabular-nums">
                    {formatIqd(detail.customerBalance ?? "0")}
                  </span>
                </div>
                <div className="flex items-center justify-between">
                  <span className="text-muted-foreground">طلبات نشطة قيد التنفيذ</span>
                  <span className="font-bold tabular-nums">
                    {detail.activeOrdersCount}
                  </span>
                </div>
                <div className="pt-1 border-t">
                  <div className="text-xs text-muted-foreground">سبب العميل / الملاحظة</div>
                  <div className="mt-0.5 text-xs">{detail.reason || "غير مذكور"}</div>
                </div>
              </div>

              {detail.status === "PENDING_REVIEW" && (
                <div className="space-y-1.5">
                  <label className="text-xs text-muted-foreground">
                    ملاحظة القرار عند الرفض (اختياري)
                  </label>
                  <Input
                    value={rejectNote}
                    onChange={(e) => setRejectNote(e.target.value)}
                    maxLength={200}
                    placeholder="مثال: تعذر التحقق من ملكية الرقم بعد التواصل"
                  />
                </div>
              )}
            </div>
          ) : null}

          <DialogFooter className="gap-2">
            <Button variant="outline" onClick={() => setDetailId(null)}>
              اغلاق
            </Button>
            {detail?.status === "PENDING_REVIEW" && (
              <>
                <Button
                  type="button"
                  variant="outline"
                  disabled={executeM.isPending || rejectM.isPending}
                  onClick={() => void handleReject(detail.id)}
                >
                  <XCircle aria-hidden className="size-4" />
                  {rejectM.isPending ? ACTION_LABELS.rejecting : "رفض الطلب"}
                </Button>
                <Button
                  type="button"
                  variant="destructive"
                  disabled={executeM.isPending || rejectM.isPending}
                  onClick={() => void handleExecute(detail.id, detail.requestNumber)}
                >
                  <CheckCircle2 aria-hidden className="size-4" />
                  {executeM.isPending ? ACTION_LABELS.processing : "تنفيذ اخفاء الهوية"}
                </Button>
              </>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
