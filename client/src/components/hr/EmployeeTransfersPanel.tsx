import { useState } from "react";
import { Play, Plus } from "lucide-react";
import { ACTION_LABELS } from "@shared/actionLabels";
import { baghdadTodayYmd } from "@shared/hr";
import { ScrollTableShell } from "@/components/table/ScrollTableShell";
import { Button } from "@/components/ui/button";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { confirm } from "@/lib/confirm";
import { fmtDate } from "@/lib/date";
import { notify } from "@/lib/notify";
import { trpc } from "@/lib/trpc";
import {
  EmployeeTransferDialogs,
  type TransferRow,
} from "./EmployeeTransferDialogs";

function transferStatusText(status: string): string {
  if (status === "PENDING") return "بانتظار الاعتماد";
  if (status === "APPROVED") return "معتمد — بانتظار النفاذ";
  if (status === "COMPLETED" || status === "EFFECTIVE") return "منفّذ";
  if (status === "REJECTED") return "مرفوض";
  if (status === "CANCELLED") return "ملغى";
  return status;
}

export function EmployeeTransfersPanel({
  employeeId,
  branchId,
  effectiveUserId,
  isOwner,
  can,
}: {
  employeeId: number;
  branchId?: number;
  effectiveUserId?: number;
  isOwner: boolean;
  can: (path: string) => boolean;
}) {
  const utils = trpc.useUtils();
  const [openTransfer, setOpenTransfer] = useState(false);
  const [rejectTarget, setRejectTarget] = useState<TransferRow | null>(null);

  const transfersQ = trpc.hrEnterprise.transfers.list.useQuery(
    { employeeId },
    { enabled: can("hrEnterprise.transfers.list") },
  );

  const refreshTransfers = async () => {
    await Promise.all([
      utils.hrEnterprise.transfers.list.invalidate({ employeeId }),
      utils.employees.get.invalidate({ id: employeeId }),
      utils.employees.list.invalidate(),
    ]);
  };

  const approveTransferMut = trpc.hrEnterprise.transfers.approve.useMutation({
    onSuccess: async () => {
      notify.ok(
        "تم اعتماد قرار النقل، وسيُحدَّث فرع وقسم الموظف عند حلول تاريخ النفاذ",
      );
      await refreshTransfers();
    },
    onError: (err) => notify.err(err),
  });

  const cancelTransferMut = trpc.hrEnterprise.transfers.cancel.useMutation({
    onSuccess: async () => {
      notify.ok("تم إلغاء طلب النقل المعلّق");
      await refreshTransfers();
    },
    onError: (err) => notify.err(err),
  });

  const executePendingMut =
    trpc.hrEnterprise.transfers.executePending.useMutation({
      onSuccess: async (res) => {
        notify.ok(
          res.executedCount > 0
            ? `تم تنفيذ ${res.executedCount} قرار نقل مستحق وتحديث بيانات الموظف`
            : "لا توجد قرارات نقل مستحقة للنفاذ حتى تاريخ اليوم",
        );
        await refreshTransfers();
      },
      onError: (err) => notify.err(err),
    });

  const todayYmd = baghdadTodayYmd();
  const hasDueApproved = (transfersQ.data ?? []).some(
    (t) =>
      t.status === "APPROVED" && String(t.effectiveDate).slice(0, 10) <= todayYmd,
  );

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-xs text-muted-foreground">
          توثيق حركة التنقلات بين الفروع والأقسام مع حفظ كامل الأرشيف الوظيفي.
        </span>
        <div className="flex items-center gap-2">
          {hasDueApproved && can("hrEnterprise.transfers.executePending") && (
            <Button
              size="sm"
              variant="outline"
              onClick={() => executePendingMut.mutate()}
              disabled={executePendingMut.isPending}
              className="gap-1"
            >
              <Play aria-hidden className="h-3.5 w-3.5" />
              تنفيذ التنقلات المستحقة
            </Button>
          )}
          <Button
            size="sm"
            onClick={() => setOpenTransfer(true)}
            className="gap-1"
            disabled={!can("hrEnterprise.transfers.request")}
          >
            <Plus aria-hidden className="h-3.5 w-3.5" />
            تسجيل قرار نقل
          </Button>
        </div>
      </div>

      {transfersQ.isLoading ? (
        <div className="p-6 text-center text-xs text-muted-foreground">
          {ACTION_LABELS.loading}
        </div>
      ) : !transfersQ.data || transfersQ.data.length === 0 ? (
        <div className="p-6 text-center text-xs text-muted-foreground">
          لا توجد تنقلات مسجلة للموظف.
        </div>
      ) : (
        <ScrollTableShell>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>رقم القرار</TableHead>
                <TableHead>تاريخ النقل</TableHead>
                <TableHead>تاريخ النفاذ</TableHead>
                <TableHead>القسم الجديد</TableHead>
                <TableHead>المسمى الجديد</TableHead>
                <TableHead>الحالة</TableHead>
                <TableHead className="w-44">إجراء</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {transfersQ.data.map((t) => {
                const canReview =
                  isOwner || Number(t.createdById) !== Number(effectiveUserId);
                const isDueApproved =
                  t.status === "APPROVED" &&
                  String(t.effectiveDate).slice(0, 10) <= todayYmd;
                return (
                  <TableRow key={t.id}>
                    <TableCell dir="ltr" className="text-start font-mono text-xs">
                      {t.decisionNumber}
                    </TableCell>
                    <TableCell dir="ltr" className="text-start text-xs">
                      {fmtDate(t.transferDate)}
                    </TableCell>
                    <TableCell dir="ltr" className="text-start text-xs">
                      {fmtDate(t.effectiveDate)}
                    </TableCell>
                    <TableCell className="text-xs">
                      {t.toDepartment || "—"}
                    </TableCell>
                    <TableCell className="text-xs">
                      {t.toPosition || "—"}
                    </TableCell>
                    <TableCell>
                      <span className="text-xs">
                        {transferStatusText(t.status)}
                      </span>
                    </TableCell>
                    <TableCell>
                      {(t.status === "PENDING" || t.status === "APPROVED") && (
                        <div className="flex flex-wrap items-center gap-1">
                          {t.status === "PENDING" && canReview && (
                            <>
                              <Button
                                variant="ghost"
                                size="sm"
                                className="h-7 text-xs text-primary"
                                disabled={
                                  !can("hrEnterprise.transfers.approve") ||
                                  approveTransferMut.isPending
                                }
                                onClick={() =>
                                  approveTransferMut.mutate({ id: t.id })
                                }
                              >
                                اعتماد
                              </Button>
                              <Button
                                variant="ghost"
                                size="sm"
                                className="h-7 text-xs text-destructive"
                                disabled={!can("hrEnterprise.transfers.reject")}
                                onClick={() => setRejectTarget(t)}
                              >
                                رفض
                              </Button>
                            </>
                          )}
                          <Button
                            variant="ghost"
                            size="sm"
                            className="h-7 text-xs text-muted-foreground"
                            disabled={
                              !can("hrEnterprise.transfers.cancel") ||
                              cancelTransferMut.isPending
                            }
                            onClick={async () => {
                              const ok = await confirm({
                                variant: "danger",
                                title: "إلغاء قرار النقل",
                                description:
                                  t.status === "APPROVED"
                                    ? `سيُلغى قرار النقل المجدول رقم (${t.decisionNumber}) قبل تاريخ نفاذه.`
                                    : `سيُلغى طلب النقل رقم (${t.decisionNumber}) قبل الاعتماد والنفاذ.`,
                                confirmText: "إلغاء القرار",
                              });
                              if (!ok) return;
                              cancelTransferMut.mutate({
                                id: t.id,
                                reason:
                                  t.status === "APPROVED"
                                    ? "أُلغي قرار النقل المجدول قبل نفاذه"
                                    : "أُلغي طلب النقل قبل الاعتماد",
                              });
                            }}
                          >
                            إلغاء
                          </Button>
                        </div>
                      )}
                      {isDueApproved &&
                        can("hrEnterprise.transfers.executePending") && (
                          <Button
                            variant="ghost"
                            size="sm"
                            className="h-7 text-xs text-primary"
                            disabled={executePendingMut.isPending}
                            onClick={() => executePendingMut.mutate()}
                          >
                            تنفيذ الآن
                          </Button>
                        )}
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        </ScrollTableShell>
      )}

      <EmployeeTransferDialogs
        employeeId={employeeId}
        branchId={branchId}
        openCreate={openTransfer}
        onCloseCreate={() => setOpenTransfer(false)}
        rejectTarget={rejectTarget}
        onCloseReject={() => setRejectTarget(null)}
        can={can}
        onRefresh={refreshTransfers}
      />
    </div>
  );
}
