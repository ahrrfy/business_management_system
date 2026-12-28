import { useEffect, useState } from "react";
import { AlertTriangle, Landmark, Wallet } from "lucide-react";
import { AppSelect } from "@/components/ui/AppSelect";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { fmt } from "@/lib/money";
import { notify } from "@/lib/notify";
import { trpc } from "@/lib/trpc";

export interface ClosedDrawerVoucherTarget {
  receiptId: number;
  voucherNumber?: string | null;
  amount: string | number;
  branchId?: number | null;
  referenceNumber?: string | null;
}

export interface VoucherCashSourceOverrideInput {
  mode: "TREASURY" | "DRAWER";
  shiftId?: number | null;
  reason: string;
}

export function isClosedDrawerVoucherError(error: unknown): boolean {
  const msg =
    error instanceof Error
      ? error.message
      : typeof error === "object" && error !== null && "message" in error
        ? String((error as { message?: unknown }).message ?? "")
        : String(error ?? "");
  return (
    msg.includes("الوردية المثبتة أُغلقت") ||
    msg.includes("الوردية المثبتة اغلقت") ||
    msg.includes("الوردية الأصلية المثبتة") ||
    msg.includes("وردية مغلقة")
  );
}

export interface VoucherClosedDrawerFallbackDialogProps {
  target: ClosedDrawerVoucherTarget | null;
  isPending: boolean;
  onClose: () => void;
  onConfirm: (receiptId: number, cashSourceOverride: VoucherCashSourceOverrideInput) => void;
}

export function VoucherClosedDrawerFallbackDialog({
  target,
  isPending,
  onClose,
  onConfirm,
}: VoucherClosedDrawerFallbackDialogProps) {
  const [mode, setMode] = useState<"TREASURY" | "DRAWER">("TREASURY");
  const [shiftId, setShiftId] = useState<string>("");
  const [reason, setReason] = useState("");

  const effectiveBranchId = target?.branchId && Number(target.branchId) > 0 ? Number(target.branchId) : 0;
  const openShiftsQ = trpc.treasury.getOpenShifts.useQuery(
    { branchId: effectiveBranchId },
    { enabled: target != null && mode === "DRAWER" && effectiveBranchId > 0 },
  );
  const openShifts = (openShiftsQ.data ?? []).filter(
    (s) => Number(s.branchId) === effectiveBranchId,
  );

  useEffect(() => {
    if (target) {
      setMode("TREASURY");
      setShiftId("");
      setReason("");
    }
  }, [target]);

  useEffect(() => {
    if (mode === "DRAWER" && !shiftId && openShifts.length === 1) {
      setShiftId(String(openShifts[0]!.shiftId));
    }
  }, [mode, shiftId, openShifts]);

  function handleSubmit() {
    if (!target) return;
    const trimmed = reason.trim();
    if (trimmed.length < 5) {
      notify.warn("اكتب سببا واضحا لتحويل مصدر الصرف (5 أحرف على الأقل).");
      return;
    }
    if (mode === "DRAWER") {
      const parsedShiftId = Number(shiftId);
      if (!Number.isInteger(parsedShiftId) || parsedShiftId <= 0) {
        notify.warn("اختر وردية مفتوحة صالحة داخل نفس الفرع.");
        return;
      }
      onConfirm(target.receiptId, {
        mode: "DRAWER",
        shiftId: parsedShiftId,
        reason: trimmed,
      });
      return;
    }
    onConfirm(target.receiptId, {
      mode: "TREASURY",
      shiftId: null,
      reason: trimmed,
    });
  }

  return (
    <Dialog open={target !== null} onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="sm:max-w-lg" dir="rtl">
        <DialogHeader>
          <DialogTitle>تحديد مصدر صرف بديل بعد إغلاق الوردية</DialogTitle>
          <DialogDescription>
            الوردية الأصلية المثبتة على السند {target?.voucherNumber ?? ""} بمبلغ{" "}
            {target ? fmt(target.amount) : "0"} د.ع قد أغلقت. لا يسمح النظام بتحويل العهدة
            تلقائيا؛ اختر مصدر الصرف البديل صراحة ووثق السبب.
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-3">
          <div className="flex items-start gap-2 rounded-md border border-[var(--sem-warn)]/40 bg-[var(--sem-warn-bg)] px-3 py-2 text-xs text-[var(--sem-warn)]">
            <AlertTriangle aria-hidden className="size-4 shrink-0 mt-0.5" />
            <span>
              سيسجل قرار تغيير مصدر الصرف في سجل التدقيق المرتبط بالسند ويعتمد الصرف فورا من المصدر المختار.
            </span>
          </div>

          <div className="space-y-1.5">
            <Label>مصدر الصرف البديل</Label>
            <div className="grid grid-cols-2 gap-2">
              <Button
                type="button"
                variant={mode === "TREASURY" ? "default" : "outline"}
                size="sm"
                className="justify-start gap-1.5"
                disabled={isPending}
                onClick={() => setMode("TREASURY")}
              >
                <Landmark aria-hidden className="size-4" />
                خزينة الفرع الإدارية
              </Button>
              <Button
                type="button"
                variant={mode === "DRAWER" ? "default" : "outline"}
                size="sm"
                className="justify-start gap-1.5"
                disabled={isPending || effectiveBranchId <= 0}
                onClick={() => setMode("DRAWER")}
              >
                <Wallet aria-hidden className="size-4" />
                درج وردية مفتوحة أخرى
              </Button>
            </div>
          </div>

          {mode === "DRAWER" && (
            <div className="space-y-1.5">
              <Label htmlFor="closed-drawer-shift-select">الوردية المفتوحة البديلة</Label>
              <AppSelect
                id="closed-drawer-shift-select"
                aria-label="الوردية المفتوحة البديلة"
                value={shiftId}
                onValueChange={setShiftId}
                disabled={isPending || openShiftsQ.isLoading}
              >
                <option value="">
                  {openShiftsQ.isLoading
                    ? "جار تحميل الورديات المفتوحة..."
                    : openShifts.length === 0
                      ? "لا توجد وردية مفتوحة في هذا الفرع"
                      : "اختر وردية مفتوحة..."}
                </option>
                {openShifts.map((s) => (
                  <option key={Number(s.shiftId)} value={String(s.shiftId)}>
                    {`وردية #${s.shiftId} — ${s.userName ?? "موظف"}`}
                  </option>
                ))}
              </AppSelect>
            </div>
          )}

          <div className="space-y-1.5">
            <Label htmlFor="closed-drawer-override-reason">سبب تحويل مصدر الصرف (إلزامي)</Label>
            <Textarea
              id="closed-drawer-override-reason"
              rows={3}
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              placeholder="مثال: أغلقت وردية المساء قبل اعتماد المالك، ويُصرف المبلغ من خزينة الفرع"
              maxLength={255}
              disabled={isPending}
            />
          </div>
        </div>

        <DialogFooter>
          <Button type="button" variant="outline" onClick={onClose} disabled={isPending}>
            إلغاء
          </Button>
          <Button
            type="button"
            disabled={isPending || reason.trim().length < 5 || (mode === "DRAWER" && !shiftId)}
            onClick={handleSubmit}
          >
            {isPending ? "جار الاعتماد..." : "اعتماد وصرف من المصدر المختار"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
