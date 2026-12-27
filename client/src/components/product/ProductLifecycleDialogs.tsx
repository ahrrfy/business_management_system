import { useEffect, useState } from "react";
import { AlertTriangle } from "lucide-react";
import { ACTION_LABELS } from "@shared/actionLabels";
import { UsagePanel } from "@/components/UsagePanel";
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
import { useCatalogPeopleOperationAccess } from "@/lib/catalogPeopleOperationAccess";
import { notify } from "@/lib/notify";
import { trpc } from "@/lib/trpc";

export function InactiveProductsRescueBanner({
  branchId,
  query,
  includeInactive,
  onShowInactive,
}: {
  branchId: number | null;
  query: string;
  includeInactive: boolean;
  onShowInactive: () => void;
}) {
  const { can } = useCatalogPeopleOperationAccess();
  const trimmed = query.trim();
  const rescueQ = trpc.catalog.adminList.useQuery(
    {
      branchId: branchId ?? 0,
      q: trimmed,
      includeInactive: true,
      limit: 1,
      offset: 0,
    },
    {
      enabled:
        can("catalog.adminList") &&
        branchId != null &&
        !includeInactive &&
        trimmed.length >= 2,
      staleTime: 10_000,
    },
  );
  const hiddenCount = rescueQ.data?.total ?? 0;
  if (includeInactive || !trimmed || hiddenCount <= 0) return null;

  return (
    <div
      role="status"
      className="mx-4 mt-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--sem-warn)]/40 bg-[var(--sem-warn-bg)] px-3 py-2 text-xs text-[var(--sem-warn)]"
    >
      <span className="flex items-center gap-1.5 font-medium">
        <AlertTriangle className="size-4 shrink-0" />
        لم يظهر الصنف ضمن الأصناف المفعّلة، ولكن عُثر على{" "}
        <b>{hiddenCount.toLocaleString("en-US")}</b> صنف/متغيّر معطّل مطابق لـ«{trimmed}».
      </span>
      <Button type="button" variant="outline" size="sm" className="h-7 text-xs" onClick={onShowInactive}>
        إظهار الأصناف المعطّلة الآن
      </Button>
    </div>
  );
}

export function DeactivateProductDialog({
  target,
  onClose,
  onDone,
}: {
  target: { productId: number; name: string } | null;
  onClose: () => void;
  onDone: () => void;
}) {
  const { can } = useCatalogPeopleOperationAccess();
  const [reason, setReason] = useState("");

  useEffect(() => {
    if (target) setReason("");
  }, [target]);

  const commitmentsQ = trpc.catalog.openCommitments.useQuery(
    { productId: target?.productId ?? 0 },
    { enabled: can("catalog.openCommitments") && !!target },
  );

  const setActive = trpc.catalog.setProductActive.useMutation({
    onSuccess: () => {
      notify.ok("تم تعطيل المنتج مع حفظ سبب التعطيل في سجل الرقابة");
      onDone();
      onClose();
    },
    onError: (e) => notify.err(e),
  });

  const blockingCategories = (commitmentsQ.data?.categories ?? []).filter((c) => c.count > 0);
  const hasBlockingCommitments = blockingCategories.length > 0;

  return (
    <Dialog open={!!target} onOpenChange={(o) => !o && onClose()}>
      <DialogContent dir="rtl">
        <DialogHeader>
          <DialogTitle className="text-[var(--sem-warn)]">تعطيل الصنف: {target?.name}</DialogTitle>
          <DialogDescription>
            سيختفي الصنف من شاشات البيع والبحث النشط مع احتفاظه بسجلّه وإعدادات المتجر لإعادة التفعيل لاحقاً.
          </DialogDescription>
        </DialogHeader>

        {commitmentsQ.isLoading ? (
          <div className="py-3 text-xs text-muted-foreground">جارٍ فحص ارتباطات البكجات والطلبات المفتوحة…</div>
        ) : hasBlockingCommitments ? (
          <div className="rounded-lg border border-destructive/40 bg-destructive/10 p-3 text-xs text-destructive space-y-1.5">
            <div className="font-bold">لا يمكن تعطيل هذا الصنف حالياً لوجود التزامات نشطة مرتبطة به:</div>
            <ul className="list-disc ps-4 space-y-0.5">
              {blockingCategories.map((c) => (
                <li key={c.key}>
                  {c.label}: <b>{c.count.toLocaleString("en-US")}</b>
                </li>
              ))}
            </ul>
            <div className="pt-1 text-2xs">
              فكّ ارتباط الصنف من البكجات أو أكمل الطلبات المفتوحة المرتبطة به أولاً ثم أعد المحاولة.
            </div>
          </div>
        ) : (
          <div className="space-y-2 text-xs">
            <label htmlFor="deactivate-product-reason" className="block font-medium">سبب تعطيل الصنف (إلزامي لسجل الرقابة) *</label>
            <Input
              id="deactivate-product-reason"
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              placeholder="مثال: نفاد طبعة الموسم / إيقاف مؤقت لحين مراجعة السعر"
              className="h-9 text-xs"
              autoFocus
            />
          </div>
        )}

        <DialogFooter className="gap-2">
          <Button variant="outline" size="sm" onClick={onClose}>
            إلغاء
          </Button>
          <Button
            variant="destructive"
            size="sm"
            disabled={
              !can("catalog.setProductActive") ||
              commitmentsQ.isLoading ||
              hasBlockingCommitments ||
              reason.trim().length < 3 ||
              setActive.isPending
            }
            onClick={() =>
              target &&
              setActive.mutate({
                productId: target.productId,
                isActive: false,
                reason: reason.trim(),
                requireReason: true,
              })
            }
          >
            {setActive.isPending ? "جارٍ التعطيل…" : "تأكيد تعطيل الصنف"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function DeleteProductDialog({
  target,
  onClose,
  onDone,
}: {
  target: { productId: number; name: string } | null;
  onClose: () => void;
  onDone: () => void;
}) {
  const { can } = useCatalogPeopleOperationAccess();
  const utils = trpc.useUtils();
  const usage = trpc.catalog.usage.useQuery(
    { productId: target?.productId ?? 0 },
    { enabled: can("catalog.usage") && !!target },
  );
  const del = trpc.catalog.delete.useMutation({
    onSuccess: () => {
      notify.ok("حُذف المنتج نهائياً");
      void utils.catalog.usage.invalidate();
      onDone();
      onClose();
    },
    onError: (e) => notify.err(e),
  });

  return (
    <Dialog open={!!target} onOpenChange={(o) => !o && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle className="text-destructive">حذف نهائي: {target?.name}</DialogTitle>
          <DialogDescription>
            حذفٌ لا يمكن التراجع عنه — متاح فقط لمنتج «نظيف» بلا أيّ حركة مخزون أو فاتورة أو أمر شراء/شغل
            أو جرد أو ارتباط آخر. البديل الآمن القابل للتراجع: «تعطيل» من قائمة الإجراءات.
          </DialogDescription>
        </DialogHeader>
        <UsagePanel usage={usage.data} cleanText="لا نشاط مسجّل — نظيف، يمكن حذفه نهائياً." />
        <DialogFooter>
          <Button variant="outline" size="sm" onClick={onClose}>إلغاء</Button>
          <Button
            variant="destructive"
            size="sm"
            disabled={!can("catalog.delete") || usage.isLoading || !usage.data?.clean || del.isPending}
            onClick={() => target && del.mutate({ productId: target.productId })}
          >
            {del.isPending ? ACTION_LABELS.deleting : "حذف نهائياً"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
