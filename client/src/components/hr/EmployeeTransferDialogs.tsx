import { useEffect, useState } from "react";
import { ACTION_LABELS } from "@shared/actionLabels";
import { baghdadTodayYmd } from "@shared/hr";
import { AppSelect } from "@/components/ui/AppSelect";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { notify } from "@/lib/notify";
import { trpc, type RouterOutputs } from "@/lib/trpc";

export type TransferRow =
  RouterOutputs["hrEnterprise"]["transfers"]["list"][number];

export function EmployeeTransferDialogs({
  employeeId,
  branchId,
  openCreate,
  onCloseCreate,
  rejectTarget,
  onCloseReject,
  can,
  onRefresh,
}: {
  employeeId: number;
  branchId?: number;
  openCreate: boolean;
  onCloseCreate: () => void;
  rejectTarget: TransferRow | null;
  onCloseReject: () => void;
  can: (path: string) => boolean;
  onRefresh: () => Promise<void> | void;
}) {
  const [rejectReason, setRejectReason] = useState("");
  const [toBranchId, setToBranchId] = useState<string>(() =>
    branchId ? String(branchId) : "",
  );
  useEffect(() => {
    setToBranchId(branchId ? String(branchId) : "");
  }, [branchId, employeeId]);
  useEffect(() => {
    if (rejectTarget) setRejectReason("");
  }, [rejectTarget]);

  const [toDepartment, setToDepartment] = useState("");
  const [toPosition, setToPosition] = useState("");
  const [transferDate, setTransferDate] = useState(() => baghdadTodayYmd());
  const [transferEffectiveDate, setTransferEffectiveDate] = useState(() =>
    baghdadTodayYmd(),
  );
  const [transferDecisionNo, setTransferDecisionNo] = useState("");
  const [transferReason, setTransferReason] = useState("");

  const branchesQ = trpc.branches.list.useQuery(undefined, {
    enabled: openCreate,
  });

  const createTransferMut = trpc.hrEnterprise.transfers.request.useMutation({
    onSuccess: async () => {
      notify.ok("تم تسجيل قرار النقل بنجاح وهو بانتظار الاعتماد");
      onCloseCreate();
      setTransferDecisionNo("");
      setTransferReason("");
      await onRefresh();
    },
    onError: (err) => notify.err(err),
  });

  const rejectTransferMut = trpc.hrEnterprise.transfers.reject.useMutation({
    onSuccess: async () => {
      notify.ok("تم رفض طلب النقل وتوثيق سبب الرفض");
      onCloseReject();
      setRejectReason("");
      await onRefresh();
    },
    onError: (err) => notify.err(err),
  });

  return (
    <>
      <Dialog open={openCreate} onOpenChange={(o) => !o && onCloseCreate()}>
        <DialogContent className="sm:max-w-md">
          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (!transferDecisionNo.trim()) {
                notify.err("يرجى إدخال رقم القرار الإداري");
                return;
              }
              createTransferMut.mutate({
                employeeId,
                toBranchId: toBranchId ? Number(toBranchId) : undefined,
                toDepartment: toDepartment.trim() || undefined,
                toPosition: toPosition.trim() || undefined,
                decisionNumber: transferDecisionNo.trim(),
                transferDate,
                effectiveDate: transferEffectiveDate,
                reason: transferReason.trim() || undefined,
              });
            }}
          >
            <DialogHeader>
              <DialogTitle>تسجيل قرار نقل إداري</DialogTitle>
            </DialogHeader>
            <div className="space-y-3 py-4 text-sm">
              <div className="space-y-1.5">
                <Label htmlFor="transfer-dec">رقم القرار الإداري</Label>
                <Input
                  id="transfer-dec"
                  placeholder="مثال: TRF-2026-05"
                  value={transferDecisionNo}
                  onChange={(e) => setTransferDecisionNo(e.target.value)}
                  dir="ltr"
                  required
                />
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div className="space-y-1.5">
                  <Label htmlFor="trf-date">تاريخ القرار</Label>
                  <Input
                    id="trf-date"
                    type="date"
                    value={transferDate}
                    onChange={(e) => setTransferDate(e.target.value)}
                    required
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="trf-eff">تاريخ النفاذ</Label>
                  <Input
                    id="trf-eff"
                    type="date"
                    value={transferEffectiveDate}
                    onChange={(e) => setTransferEffectiveDate(e.target.value)}
                    required
                  />
                </div>
              </div>

              <div className="space-y-1.5">
                <Label htmlFor="to-branch">الفرع المنقول اليه</Label>
                <AppSelect
                  id="to-branch"
                  value={toBranchId}
                  onValueChange={setToBranchId}
                >
                  <option value="">الفرع الحالي دون تغيير</option>
                  {(branchesQ.data ?? [])
                    .filter((b) => b.isActive !== false)
                    .map((b) => (
                      <option key={b.id} value={String(b.id)}>
                        {b.name}
                      </option>
                    ))}
                </AppSelect>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div className="space-y-1.5">
                  <Label htmlFor="to-dept">القسم الجديد</Label>
                  <Input
                    id="to-dept"
                    placeholder="مثال: الحسابات"
                    value={toDepartment}
                    onChange={(e) => setToDepartment(e.target.value)}
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="to-pos">المسمى الجديد</Label>
                  <Input
                    id="to-pos"
                    placeholder="مثال: محاسب فرع"
                    value={toPosition}
                    onChange={(e) => setToPosition(e.target.value)}
                  />
                </div>
              </div>

              <div className="space-y-1.5">
                <Label htmlFor="trf-reason">أسباب ومبررات النقل</Label>
                <Textarea
                  id="trf-reason"
                  placeholder="حاجة العمل، تدوير وظيفي..."
                  value={transferReason}
                  onChange={(e) => setTransferReason(e.target.value)}
                  rows={2}
                />
              </div>
            </div>
            <DialogFooter>
              <Button type="button" variant="outline" onClick={onCloseCreate}>
                {ACTION_LABELS.cancel}
              </Button>
              <Button
                type="submit"
                disabled={
                  !can("hrEnterprise.transfers.request") ||
                  createTransferMut.isPending
                }
              >
                {createTransferMut.isPending
                  ? ACTION_LABELS.saving
                  : "تسجيل القرار"}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      <Dialog
        open={rejectTarget !== null}
        onOpenChange={(o) => !o && onCloseReject()}
      >
        <DialogContent className="sm:max-w-md">
          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (!rejectTarget || !rejectReason.trim()) {
                notify.warn("يرجى كتابة سبب رفض قرار النقل");
                return;
              }
              rejectTransferMut.mutate({
                id: rejectTarget.id,
                reason: rejectReason.trim(),
              });
            }}
          >
            <DialogHeader>
              <DialogTitle>
                رفض قرار النقل ({rejectTarget?.decisionNumber ?? ""})
              </DialogTitle>
            </DialogHeader>
            <div className="space-y-2 py-4 text-sm">
              <Label htmlFor="trf-reject-reason">سبب الرفض</Label>
              <Textarea
                id="trf-reject-reason"
                rows={3}
                placeholder="سبب واضح يُحفظ في السجل الإداري..."
                value={rejectReason}
                onChange={(e) => setRejectReason(e.target.value)}
                required
              />
            </div>
            <DialogFooter>
              <Button type="button" variant="outline" onClick={onCloseReject}>
                {ACTION_LABELS.cancel}
              </Button>
              <Button
                type="submit"
                variant="destructive"
                disabled={rejectTransferMut.isPending || !rejectReason.trim()}
              >
                {rejectTransferMut.isPending
                  ? ACTION_LABELS.saving
                  : "تأكيد الرفض"}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </>
  );
}
