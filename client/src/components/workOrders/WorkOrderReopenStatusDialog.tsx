import { useEffect, useState } from "react";
import { RotateCcw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { ACTION_LABELS } from "@shared/actionLabels";
import { newClientRequestId } from "@/lib/countQueue";
import { notify } from "@/lib/notify";
import { trpc } from "@/lib/trpc";

export interface ReopenStatusMaterialRow {
  id: number;
  name: string;
  baseQuantity: number;
}

export function WorkOrderReopenStatusDialog({
  open,
  onOpenChange,
  workOrderId,
  orderNumber,
  version,
  currentStatus,
  materials,
  onSuccess,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  workOrderId: number;
  orderNumber: string;
  version: number;
  currentStatus: "READY" | "IN_PROGRESS";
  materials: ReopenStatusMaterialRow[];
  onSuccess: () => void;
}) {
  const targetStatus = currentStatus === "READY" ? "IN_PROGRESS" : "RECEIVED";
  const needsMaterialDecision = currentStatus === "IN_PROGRESS" && materials.length > 0;
  const [reason, setReason] = useState("");
  const [allUsable, setAllUsable] = useState(true);
  const [splits, setSplits] = useState<Record<number, { returnBase: string; wasteBase: string }>>({});

  useEffect(() => {
    if (!open) return;
    setReason("");
    setAllUsable(true);
    const init: Record<number, { returnBase: string; wasteBase: string }> = {};
    for (const m of materials) {
      init[m.id] = { returnBase: String(m.baseQuantity), wasteBase: "0" };
    }
    setSplits(init);
  }, [open, workOrderId, materials]);

  const requestControl = trpc.workOrders.requestControl.useMutation({
    onSuccess: (res) => {
      notify.ok(
        res.status === "APPROVED"
          ? targetStatus === "IN_PROGRESS"
            ? "أُعيد الأمر إلى «قيد التنفيذ» فوراً"
            : "أُعيد الأمر إلى «مستلم» وتمت تسوية الخامات فوراً"
          : "أُرسل طلب تراجع المرحلة لموافقة المدير",
      );
      onOpenChange(false);
      onSuccess();
    },
    onError: (e) => notify.err(e),
  });

  const submit = () => {
    if (reason.trim().length < 3) {
      notify.err("اكتب سبب التراجع (3 أحرف على الأقل)");
      return;
    }
    const payload =
      needsMaterialDecision && !allUsable
        ? {
            targetStatus: targetStatus as "RECEIVED" | "IN_PROGRESS",
            confirmAllMaterialsReturnedUsable: false,
            materials: materials.map((m) => ({
              workOrderMaterialId: m.id,
              returnBase: Number(splits[m.id]?.returnBase ?? 0),
              wasteBase: Number(splits[m.id]?.wasteBase ?? 0),
            })),
          }
        : {
            targetStatus: targetStatus as "RECEIVED" | "IN_PROGRESS",
            confirmAllMaterialsReturnedUsable: needsMaterialDecision ? true : undefined,
          };
    requestControl.mutate({
      requestType: "REOPEN_STATUS",
      requestKey: newClientRequestId(),
      workOrderId,
      baseVersion: version,
      reason: reason.trim(),
      payload,
    });
  };

  return (
    <Dialog open={open} onOpenChange={(o) => { if (!requestControl.isPending) onOpenChange(o); }}>
      <DialogContent className="sm:max-w-lg" dir="rtl">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <RotateCcw aria-hidden className="size-4" />
            {targetStatus === "IN_PROGRESS"
              ? `إرجاع الطلب إلى «قيد التنفيذ» — ${orderNumber}`
              : `إرجاع الطلب إلى «مستلم» — ${orderNumber}`}
          </DialogTitle>
          <DialogDescription>
            {targetStatus === "IN_PROGRESS"
              ? "يسمح باستكمال التعديل الفني دون مساس بالمخزون المستهلك."
              : "سيتم عكس استهلاك الخامات وإعادة الأمر لمرحلة الاستلام قبل البدء."}
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-3">
          {needsMaterialDecision && (
            <div className="space-y-2 rounded-lg border bg-muted/20 p-3">
              <div className="flex items-center gap-2">
                <Checkbox
                  id="reopen-all-usable"
                  checked={allUsable}
                  onCheckedChange={(c) => setAllUsable(c === true)}
                />
                <Label htmlFor="reopen-all-usable" className="cursor-pointer text-xs font-semibold">
                  جميع الخامات المستهلكة سليمة وتعود للمخزون بالكامل
                </Label>
              </div>
              {!allUsable && (
                <div className="space-y-2 pt-1">
                  {materials.map((m) => (
                    <div key={m.id} className="grid grid-cols-12 items-center gap-2 text-xs">
                      <span className="col-span-6 truncate font-medium" title={m.name}>
                        {m.name} ({m.baseQuantity})
                      </span>
                      <div className="col-span-3">
                        <Input
                          type="number"
                          min={0}
                          step="any"
                          aria-label={`كمية سليمة عائدة للمخزون من ${m.name}`}
                          value={splits[m.id]?.returnBase ?? "0"}
                          onChange={(e) =>
                            setSplits((prev) => ({
                              ...prev,
                              [m.id]: {
                                returnBase: e.target.value,
                                wasteBase: String(Math.max(0, m.baseQuantity - Number(e.target.value || 0))),
                              },
                            }))
                          }
                          placeholder="سليم"
                        />
                      </div>
                      <div className="col-span-3">
                        <Input
                          type="number"
                          min={0}
                          step="any"
                          aria-label={`كمية هدر من ${m.name}`}
                          value={splits[m.id]?.wasteBase ?? "0"}
                          onChange={(e) =>
                            setSplits((prev) => ({
                              ...prev,
                              [m.id]: {
                                returnBase: String(Math.max(0, m.baseQuantity - Number(e.target.value || 0))),
                                wasteBase: e.target.value,
                              },
                            }))
                          }
                          placeholder="هدر"
                        />
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          <div className="space-y-1">
            <Label htmlFor="wo-reopen-reason">سبب تراجع المرحلة</Label>
            <Textarea
              id="wo-reopen-reason"
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              rows={2}
              placeholder="مثلاً: العميل طلب تعديل التصميم قبل التسليم"
            />
          </div>
        </div>

        <DialogFooter>
          <Button variant="ghost" onClick={() => onOpenChange(false)} disabled={requestControl.isPending}>
            إلغاء
          </Button>
          <Button onClick={submit} disabled={requestControl.isPending || reason.trim().length < 3}>
            {requestControl.isPending ? ACTION_LABELS.sending : "تأكيد تراجع المرحلة"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
