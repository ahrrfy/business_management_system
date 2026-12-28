import { useState } from "react";
import { FileCheck2, Lock } from "lucide-react";
import { ACTION_LABELS } from "@shared/actionLabels";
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
import { Label } from "@/components/ui/label";
import { fmtDateTime } from "@/lib/date";
import { fmt } from "@/lib/money";
import { trpc } from "@/lib/trpc";

export interface SalesCreditApprovalDialogProps {
  open: boolean;
  message: string | null;
  isCorrection: boolean;
  branchId: number;
  customerId: number | null;
  mgrEmail: string;
  setMgrEmail: (val: string) => void;
  mgrPwd: string;
  setMgrPwd: (val: string) => void;
  isPending: boolean;
  onClose: () => void;
  onApproveManager: () => void;
  onApprovePreApproval: (creditApprovalId: number) => void;
}

export function SalesCreditApprovalDialog({
  open,
  message,
  isCorrection,
  branchId,
  customerId,
  mgrEmail,
  setMgrEmail,
  mgrPwd,
  setMgrPwd,
  isPending,
  onClose,
  onApproveManager,
  onApprovePreApproval,
}: SalesCreditApprovalDialogProps) {
  const [preApprovalIdInput, setPreApprovalIdInput] = useState("");
  const activeQ = trpc.creditApproval.activeForCustomer.useQuery(
    { customerId: Number(customerId ?? 0), branchId },
    { enabled: open && !isCorrection && customerId != null && Number(customerId) > 0, staleTime: 10_000 },
  );
  const preApprovals = activeQ.data?.rows ?? [];
  const parsedPreApprovalId = Number(preApprovalIdInput.replace(/[^\d]/g, ""));
  const hasValidPreApproval = Number.isInteger(parsedPreApprovalId) && parsedPreApprovalId > 0;

  return (
    <Dialog open={open} onOpenChange={(o) => { if (!o) { setPreApprovalIdInput(""); onClose(); } }}>
      <DialogContent dir="rtl" className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-destructive">
            <Lock aria-hidden className="size-5" />
            {isCorrection ? "مراجعة مستقلة مطلوبة" : "موافقة مدير مطلوبة"}
          </DialogTitle>
          <DialogDescription className="text-right">
            {isCorrection
              ? `${message ?? "التعديل يحتاج مراجعة"} أرسل الطلب إلى مراجع مستقل؛ لا يتغيّر المال أو المخزون حتى اعتماده.`
              : message ?? "تجاوز حد الائتمان — يلزم اعتماد مدير أو اختيار موافقة ائتمان مسبقة لإتمام البيع الآجل."}
          </DialogDescription>
        </DialogHeader>
        {!isCorrection && (
          <div className="space-y-4 py-2">
            {customerId != null && Number(customerId) > 0 && (
              <div className="space-y-2 rounded-lg border bg-muted/25 p-3">
                <div className="flex items-center gap-1.5 text-xs font-bold text-foreground">
                  <FileCheck2 aria-hidden className="size-4 text-primary" />
                  <span>استخدام موافقة ائتمان مسبقة</span>
                </div>
                {activeQ.isLoading ? (
                  <p className="text-xs text-muted-foreground">جاري البحث عن موافقات نشطة للعميل...</p>
                ) : preApprovals.length > 0 ? (
                  <div className="max-h-36 space-y-1.5 overflow-y-auto">
                    {preApprovals.map((row) => {
                      const selected = preApprovalIdInput === String(row.id);
                      return (
                        <button
                          key={row.id}
                          type="button"
                          disabled={row.isOwnApproval || isPending}
                          onClick={() => setPreApprovalIdInput(String(row.id))}
                          className={`w-full rounded-md border px-2.5 py-2 text-right transition ${
                            selected ? "border-primary bg-primary/10" : "border-border bg-background hover:bg-muted/40"
                          } ${row.isOwnApproval ? "cursor-not-allowed opacity-60" : ""}`}
                        >
                          <div className="flex items-center justify-between text-xs font-bold">
                            <span dir="ltr">#{row.id}</span>
                            <span dir="ltr" className="tabular-nums">{fmt(row.maxAmount)} د.ع</span>
                          </div>
                          <div className="mt-0.5 text-xs text-muted-foreground">
                            اصدرها: {row.approvedByName ?? `#${row.approvedBy}`} · تنتهي: {fmtDateTime(row.expiresAt)}
                            {row.isOwnApproval ? " · اصدرتها انت (يستهلكها كاشير اخر)" : ""}
                          </div>
                        </button>
                      );
                    })}
                  </div>
                ) : (
                  <p className="text-xs text-muted-foreground">لا توجد موافقات مسبقة نشطة لهذا العميل في هذا الفرع.</p>
                )}
                <div className="flex items-end gap-2">
                  <div className="flex-1 space-y-1">
                    <Label htmlFor="sales-inv-pre-approval-id" className="text-xs">رقم الموافقة المسبقة</Label>
                    <Input
                      id="sales-inv-pre-approval-id"
                      dir="ltr"
                      inputMode="numeric"
                      value={preApprovalIdInput}
                      onChange={(e) => setPreApprovalIdInput(e.target.value.replace(/[^\d]/g, ""))}
                      placeholder="مثال: 42"
                    />
                  </div>
                  <Button
                    type="button"
                    variant="secondary"
                    disabled={!hasValidPreApproval || isPending}
                    onClick={() => {
                      if (hasValidPreApproval) onApprovePreApproval(parsedPreApprovalId);
                    }}
                  >
                    استخدام الموافقة
                  </Button>
                </div>
              </div>
            )}
            <div className="space-y-3">
              <div className="space-y-1.5">
                <Label htmlFor="mgr-approve-email" className="text-xs">اسم مستخدم المدير (أو البريد)</Label>
                <Input
                  id="mgr-approve-email"
                  dir="ltr"
                  type="text"
                  autoComplete="username"
                  value={mgrEmail}
                  onChange={(e) => setMgrEmail(e.target.value)}
                  placeholder="اسم المستخدم أو البريد"
                  autoFocus
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="mgr-approve-pwd" className="text-xs">كلمة المرور</Label>
                <Input
                  id="mgr-approve-pwd"
                  dir="ltr"
                  type="password"
                  value={mgrPwd}
                  onChange={(e) => setMgrPwd(e.target.value)}
                  onKeyDown={(e) => { if (e.key === "Enter") onApproveManager(); }}
                  placeholder="••••••••"
                />
              </div>
            </div>
          </div>
        )}
        <DialogFooter className="gap-2 sm:gap-2">
          <Button type="button" variant="outline" onClick={() => { setPreApprovalIdInput(""); onClose(); }}>
            إلغاء
          </Button>
          <Button
            type="button"
            variant="destructive"
            disabled={isPending}
            onClick={onApproveManager}
          >
            {isPending
              ? isCorrection ? ACTION_LABELS.sending : ACTION_LABELS.approving
              : isCorrection
                ? "إرسال إلى مراجع مستقل"
                : "اعتماد وإتمام البيع"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
