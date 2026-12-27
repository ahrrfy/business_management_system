import { useState } from "react";
import { Ban, PackagePlus, ScanBarcode } from "lucide-react";
import { ACTION_LABELS } from "@shared/actionLabels";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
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
import { Textarea } from "@/components/ui/textarea";
import { useOperationPermission } from "@/hooks/useOperationPermission";
import { formatQuantity } from "@/lib/money";
import { notify } from "@/lib/notify";
import { trpc } from "@/lib/trpc";

interface ReviewScopeActionsProps {
  sessionId: number;
  branchId: number;
  sessionStatus: string;
  onScopeReopened?: () => void;
  onSessionCancelled?: () => void;
}

export function ReviewScopeActions({
  sessionId,
  branchId,
  sessionStatus,
  onScopeReopened,
  onSessionCancelled,
}: ReviewScopeActionsProps) {
  const utils = trpc.useUtils();
  const isEditable = sessionStatus === "COUNTING" || sessionStatus === "REVIEW";

  const [addOpen, setAddOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [cancelOpen, setCancelOpen] = useState(false);
  const [cancelReason, setCancelReason] = useState("");

  const canReadUnknown = useOperationPermission("stocktakes.unknownScans").allowed;
  const canResolveUnknown = useOperationPermission("stocktakes.resolveUnknownScan").allowed;
  const canAddItem = useOperationPermission("stocktakes.addItemToScope").allowed;
  const canCancel = useOperationPermission("stocktakes.cancel").allowed;
  const canReadPicker = useOperationPermission("stocktakes.pickerVariants").allowed;

  const unknownScansQ = trpc.stocktakes.unknownScans.useQuery(
    { sessionId },
    { enabled: isEditable && canReadUnknown },
  );

  const pickerQ = trpc.stocktakes.pickerVariants.useQuery(
    {
      branchId,
      q: searchQuery.trim() || undefined,
      limit: 30,
      offset: 0,
    },
    {
      enabled: addOpen && isEditable && branchId > 0 && canReadPicker,
    },
  );

  const invalidateAll = () => {
    void utils.stocktakes.review.invalidate({ sessionId });
    void utils.stocktakes.monitor.invalidate({ sessionId });
    void utils.stocktakes.unknownScans.invalidate({ sessionId });
    void utils.stocktakes.list.invalidate();
  };

  const resolveUnknownMut = trpc.stocktakes.resolveUnknownScan.useMutation({
    onSuccess: (res) => {
      invalidateAll();
      if (res.action === "ADD_TO_SCOPE") {
        notify.ok(
          res.reopenedToCounting
            ? "اضيف الصنف للنطاق واعيد فتح العد لادخال كميته قبل الاعتماد"
            : "اضيف الصنف المكتشف الى نطاق الجلسة",
        );
        if (res.reopenedToCounting) onScopeReopened?.();
      } else {
        notify.ok("تم تجاهل الباركود المجهول");
      }
    },
    onError: (e) => notify.err(e.message),
  });

  const addItemMut = trpc.stocktakes.addItemToScope.useMutation({
    onSuccess: (res) => {
      invalidateAll();
      setAddOpen(false);
      if (res.alreadyInScope) {
        notify.info("الصنف مدرج ضمن نطاق هذه الجلسة بالفعل");
        return;
      }
      notify.ok(
        res.reopenedToCounting
          ? "اضيف الصنف المكتشف للنطاق واعيد فتح العد لتسجيل كميته"
          : "اضيف الصنف المكتشف الى نطاق الجلسة",
      );
      if (res.reopenedToCounting) onScopeReopened?.();
    },
    onError: (e) => notify.err(e.message),
  });

  const cancelMut = trpc.stocktakes.cancel.useMutation({
    onSuccess: () => {
      invalidateAll();
      setCancelOpen(false);
      notify.ok("تم الغاء جلسة الجرد دون اثر مخزوني");
      onSessionCancelled?.();
    },
    onError: (e) => notify.err(e.message),
  });

  if (!isEditable) return null;

  const unknownRows = unknownScansQ.data ?? [];

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border bg-muted/20 px-3 py-2">
        <div className="text-xs text-muted-foreground">
          يمكنك الحاق صنف مكتشف لم يشمله النطاق (سيعاد فتح العد لتسجيل كميته قبل الاعتماد النهائي) او الغاء الجلسة ضمن صلاحية الفرع.
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {canAddItem && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => setAddOpen(true)}
            >
              <PackagePlus aria-hidden className="size-4" />
              اضافة صنف مكتشف للنطاق
            </Button>
          )}
          {canCancel && (
            <Button
              type="button"
              variant="destructive"
              size="sm"
              onClick={() => setCancelOpen(true)}
            >
              <Ban aria-hidden className="size-4" />
              الغاء الجلسة
            </Button>
          )}
        </div>
      </div>

      {unknownRows.length > 0 && (
        <Card className="py-0">
          <CardContent className="p-3 space-y-2">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-sm font-semibold">
                <ScanBarcode aria-hidden className="size-4 text-primary" />
                <span>
                  باركودات مكتشفة خارج النطاق بانتظار الحسم ({formatQuantity(unknownRows.length)})
                </span>
              </div>
            </div>
            <div className="space-y-1.5">
              {unknownRows.map((row) => (
                <div
                  key={row.barcode}
                  className="flex flex-wrap items-center justify-between gap-2 rounded border bg-background px-2.5 py-2 text-xs"
                >
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-mono font-semibold" dir="ltr">
                      {row.barcode}
                    </span>
                    <Badge variant="outline">
                      تكرار: {formatQuantity(row.occurrences)}
                    </Badge>
                    {row.resolvedName ? (
                      <span className="text-foreground">{row.resolvedName}</span>
                    ) : (
                      <span className="text-muted-foreground">غير مسجل في الكتالوج</span>
                    )}
                  </div>
                  {canResolveUnknown && (
                    <div className="flex items-center gap-1.5">
                      {row.resolvable && (
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          className="h-7 text-xs"
                          disabled={resolveUnknownMut.isPending}
                          onClick={() =>
                            resolveUnknownMut.mutate({
                              sessionId,
                              barcode: row.barcode,
                              action: "ADD_TO_SCOPE",
                            })
                          }
                        >
                          اضافة للنطاق واعادة فتح العد
                        </Button>
                      )}
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        className="h-7 text-xs"
                        disabled={resolveUnknownMut.isPending}
                        onClick={() =>
                          resolveUnknownMut.mutate({
                            sessionId,
                            barcode: row.barcode,
                            action: "DISMISS",
                          })
                        }
                      >
                        تجاهل
                      </Button>
                    </div>
                  )}
                </div>
              ))}
            </div>
          </CardContent>
        </Card>
      )}

      <Dialog open={addOpen} onOpenChange={setAddOpen}>
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>اضافة صنف مكتشف الى نطاق الجرد</DialogTitle>
            <DialogDescription>
              ابحث بالاسم أو رمز الصنف أو الباركود لإلحاق الصنف بنطاق الجلسة. عند الإضافة أثناء المراجعة تعود الجلسة إلى العد لإدخال كمية الصنف المضاف.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <Input
              aria-label="ابحث باسم الصنف أو رمز الصنف أو الباركود"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="ابحث باسم الصنف أو رمز الصنف أو الباركود..."
              autoFocus
            />
            <div className="max-h-72 overflow-y-auto space-y-1.5 rounded border p-2">
              {pickerQ.isLoading ? (
                <div className="py-6 text-center text-xs text-muted-foreground">
                  {ACTION_LABELS.loading}
                </div>
              ) : (pickerQ.data ?? []).length === 0 ? (
                <div className="py-6 text-center text-xs text-muted-foreground">
                  لا توجد اصناف مطابقة للبحث
                </div>
              ) : (
                (pickerQ.data ?? []).map((item) => (
                  <div
                    key={item.variantId}
                    className="flex items-center justify-between gap-2 rounded border px-2.5 py-2 text-xs"
                  >
                    <div className="min-w-0">
                      <div className="font-medium truncate">
                        {item.productName}
                        {item.variantName ? ` — ${item.variantName}` : ""}
                      </div>
                      <div className="text-2xs text-muted-foreground font-mono" dir="ltr">
                        {item.sku || "—"} · {formatQuantity(item.quantity)}
                      </div>
                    </div>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className="h-7 shrink-0 text-xs"
                      disabled={addItemMut.isPending}
                      onClick={() =>
                        addItemMut.mutate({
                          sessionId,
                          variantId: item.variantId,
                        })
                      }
                    >
                      الحاق بالنطاق
                    </Button>
                  </div>
                ))
              )}
            </div>
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setAddOpen(false)}>
              {ACTION_LABELS.close}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={cancelOpen} onOpenChange={setCancelOpen}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>الغاء جلسة الجرد</DialogTitle>
            <DialogDescription>
              يلغى الجرد الحالي دون ترحيل اي تسوية مخزونية او قيد مالي. لا يمكن التراجع بعد الالغاء.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-2">
            <Label htmlFor="review-cancel-reason">سبب الالغاء (اختياري)</Label>
            <Textarea
              id="review-cancel-reason"
              value={cancelReason}
              onChange={(e) => setCancelReason(e.target.value)}
              placeholder="مثال: اعادة تعريف نطاق الجرد..."
              rows={3}
            />
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setCancelOpen(false)}>
              تراجع
            </Button>
            <Button
              type="button"
              variant="destructive"
              disabled={cancelMut.isPending || !canCancel}
              onClick={() =>
                cancelMut.mutate({
                  sessionId,
                  reason: cancelReason.trim() || undefined,
                })
              }
            >
              {cancelMut.isPending ? ACTION_LABELS.saving : "تاكيد الغاء الجلسة"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
