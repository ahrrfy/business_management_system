import { useEffect, useState } from "react";
import { ShieldCheck } from "lucide-react";
import { AppSelect } from "@/components/ui/AppSelect";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { SubmitButton } from "@/components/ui/SubmitButton";
import { Textarea } from "@/components/ui/textarea";
import { MoneyInput } from "@/components/form/MoneyInput";
import { CustomizationMaterialsPicker } from "@/components/reception/CustomizationMaterialsPicker";
import { D } from "@/lib/money";
import { notify } from "@/lib/notify";
import { trpc } from "@/lib/trpc";
import type { DraftMaterialInput } from "@shared/workOrderInvoiceContract";

type AttestationMode =
  | "STOCK_AND_COST"
  | "COST_ONLY"
  | "CONFIRM_PURE_SERVICE_ZERO_COST";

export interface HistoricalCostAttestationDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  invoiceId: number;
  invoiceNumber: string;
  workOrderId: number;
  workOrderNumber: string;
  branchId?: number;
}

function nextRequestId(): string {
  return typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : `attest-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

export function HistoricalCostAttestationDialog({
  open,
  onOpenChange,
  invoiceId,
  invoiceNumber,
  workOrderId,
  workOrderNumber,
  branchId,
}: HistoricalCostAttestationDialogProps) {
  const utils = trpc.useUtils();
  const [mode, setMode] = useState<AttestationMode>("STOCK_AND_COST");
  const [materials, setMaterials] = useState<DraftMaterialInput[]>([]);
  const [unitCostOverrides, setUnitCostOverrides] = useState<Record<number, string>>({});
  const [allowConsumables, setAllowConsumables] = useState(false);
  const [reason, setReason] = useState("");
  const [clientRequestId, setClientRequestId] = useState(nextRequestId);

  useEffect(() => {
    if (open) {
      setClientRequestId(nextRequestId());
    }
  }, [open]);

  const mutation = trpc.workOrders.attestHistoricalMaterials.useMutation({
    onSuccess: async () => {
      await Promise.all([
        utils.sales.get.invalidate({ invoiceId }),
        utils.sales.invalidate(),
        utils.zakatSadaqah.invalidate(),
        utils.reports.invalidate(),
        utils.workOrders.invalidate(),
      ]);
      notify.ok("تم توثيق واعتماد تكلفة أمر الشغل بأثر رجعي بنجاح.");
      onOpenChange(false);
    },
    onError: (err) => {
      notify.err(err, "تعذّر توثيق تكلفة أمر الشغل.");
    },
  });

  const needsMaterials = mode !== "CONFIRM_PURE_SERVICE_ZERO_COST";
  const reasonValid = reason.trim().length >= 5;
  const canSubmit = reasonValid && (!needsMaterials || materials.length > 0);

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!canSubmit) return;
    mutation.mutate({
      workOrderId,
      mode,
      materials: needsMaterials
        ? materials.map((m) => {
            const rawOverride = unitCostOverrides[m.variantId]?.trim() ?? "";
            const hasOverride = mode === "COST_ONLY" && rawOverride !== "" && D(rawOverride).gt(0);
            return {
              variantId: m.variantId,
              baseQuantity: m.baseQuantity,
              unitCostOverride: hasOverride ? D(rawOverride).toFixed(2) : null,
            };
          })
        : [],
      reason: reason.trim(),
      clientRequestId,
      allowConsumables,
    });
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-xl max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-1.5 text-base">
            <ShieldCheck aria-hidden className="size-4 text-primary" />
            <span>توثيق التكلفة الفعلية لأمر الشغل #{workOrderNumber}</span>
          </DialogTitle>
          <DialogDescription className="text-xs">
            الفاتورة {invoiceNumber} — يعتمد هذا الإجراء خامات وتكلفة الأمر بأثر محاسبي متكامل في الأرباح والخسائر والصدقة الجارية دون كسر الفترات المقفلة.
          </DialogDescription>
        </DialogHeader>

        <form onSubmit={handleSubmit} className="space-y-3.5 text-xs">
          <div className="space-y-1.5">
            <Label htmlFor="attest-mode" className="text-xs font-semibold">
              وضع التوثيق المحاسبي والمخزني
            </Label>
            <AppSelect
              id="attest-mode"
              value={mode}
              onValueChange={(v) => setMode(v as AttestationMode)}
              className="w-full h-9"
            >
              <option value="STOCK_AND_COST">خصم المخزون الفعلي وإثبات التكلفة (متوسط التكلفة الحيّ)</option>
              <option value="COST_ONLY">إثبات التكلفة المالية فقط دون حركة مخزون (امْتُصّت بالجرد)</option>
              <option value="CONFIRM_PURE_SERVICE_ZERO_COST">إقرار خدمة صافية بلا خامات مستهلكة (تكلفة مواد = 0)</option>
            </AppSelect>
          </div>

          {needsMaterials && (
            <div className="space-y-2.5">
              <CustomizationMaterialsPicker
                branchId={branchId}
                includeConsumables={allowConsumables}
                value={materials}
                onChange={(next) => setMaterials(next ?? [])}
              />

              {mode === "COST_ONLY" && materials.length > 0 && (
                <div className="space-y-1.5 rounded-lg border bg-muted/20 p-2.5">
                  <div className="font-semibold text-muted-foreground">
                    تكلفة الوحدة التاريخية الاختيارية (تُعتمد التكلفة الحالية للمادة إن تُركت فارغة)
                  </div>
                  {materials.map((m) => (
                    <div key={m.variantId} className="flex items-center justify-between gap-2">
                      <span className="truncate font-medium">
                        {m.labelSnapshot || `خامة #${m.variantId}`}
                      </span>
                      <MoneyInput
                        value={unitCostOverrides[m.variantId] ?? ""}
                        onChange={(raw) =>
                          setUnitCostOverrides((prev) => ({ ...prev, [m.variantId]: raw }))
                        }
                        placeholder="متوسط التكلفة الحالي"
                        ariaLabel={`تكلفة الوحدة التاريخية لـ ${m.labelSnapshot || m.variantId}`}
                        className="h-8 w-40 text-xs"
                      />
                    </div>
                  ))}
                </div>
              )}

              <label className="inline-flex items-center gap-2 cursor-pointer select-none">
                <Checkbox
                  checked={allowConsumables}
                  onCheckedChange={(checked) => setAllowConsumables(checked === true)}
                />
                <span>السماح بتضمين مستهلكات التشغيل (أحبار ومواد مساندة)</span>
              </label>
            </div>
          )}

          <div className="space-y-1.5">
            <Label htmlFor="attest-reason" className="text-xs font-semibold">
              سبب التوثيق والمستند المرجعي (5 أحرف على الأقل)
            </Label>
            <Textarea
              id="attest-reason"
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              rows={2}
              placeholder="مثال: توثيق استهلاك رول فلكس فعلي لأمر الشغل المسلم قبل تفعيل القيد التلقائي..."
              className="text-xs"
            />
          </div>

          <DialogFooter className="gap-2 pt-1">
            <Button type="button" variant="outline" size="sm" onClick={() => onOpenChange(false)}>
              إلغاء
            </Button>
            <SubmitButton
              size="sm"
              pending={mutation.isPending}
              pendingText="جارٍ الاعتماد…"
              disabled={!canSubmit}
            >
              اعتماد وتوثيق التكلفة
            </SubmitButton>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
