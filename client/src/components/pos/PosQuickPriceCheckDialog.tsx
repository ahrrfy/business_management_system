import { useEffect, useRef, useState } from "react";
import { Plus, ScanBarcode, Search, X } from "lucide-react";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { trpc, type RouterOutputs } from "@/lib/trpc";
import { formatQuantity } from "@shared/quantityFormat";
import { variantDisplayName } from "@shared/variantDisplay";
import { fmt, type PosColors as C, type Tier } from "./posShared";

type PosCatalogRow = RouterOutputs["catalog"]["posList"][number];

const POS_MODAL_BLOCKED_KEYS = new Set(["F2", "F3", "F4", "F9", "F10", "F12"]);

export function PosQuickPriceCheckDialog({
  open,
  onClose,
  branchId,
  branchName,
  tier = "RETAIL",
  customerId,
  offline,
  onAddToCart,
  C,
}: {
  open: boolean;
  onClose: () => void;
  branchId?: number | null;
  branchName: string;
  tier?: Tier;
  customerId?: number | null;
  offline?: boolean;
  onAddToCart: (row: PosCatalogRow) => void;
  C: C;
}) {
  const [query, setQuery] = useState("");
  const [debounced, setDebounced] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (typeof window !== "undefined") {
      window.dispatchEvent(new CustomEvent("pos:price-check-open", { detail: { open } }));
    }
    if (!open) {
      setQuery("");
      setDebounced("");
      return;
    }
    const timer = window.setTimeout(() => inputRef.current?.focus(), 30);
    const blockPosShortcuts = (event: KeyboardEvent) => {
      if (POS_MODAL_BLOCKED_KEYS.has(event.key)) {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
      }
    };
    window.addEventListener("keydown", blockPosShortcuts, true);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("keydown", blockPosShortcuts, true);
      window.dispatchEvent(new CustomEvent("pos:price-check-open", { detail: { open: false } }));
    };
  }, [open]);

  useEffect(() => {
    const t = window.setTimeout(() => setDebounced(query.trim()), 180);
    return () => window.clearTimeout(t);
  }, [query]);

  const targetBranchId = typeof branchId === "number" && branchId > 0 ? branchId : -1;
  const listQ = trpc.catalog.posList.useQuery(
    { branchId: targetBranchId, tier, customerId, query: debounced, limit: 20 },
    { enabled: open && !offline && targetBranchId > 0 && debounced.length >= 2 },
  );

  const rows = debounced.length >= 2 ? (listQ.data ?? []) : [];

  return (
    <Dialog open={open} onOpenChange={(next) => !next && onClose()}>
      <DialogContent
        className="sm:max-w-2xl p-4"
        dir="rtl"
        data-pos-price-check-open="true"
        onKeyDownCapture={(event) => {
          if (POS_MODAL_BLOCKED_KEYS.has(event.key)) {
            event.preventDefault();
            event.stopPropagation();
            event.nativeEvent.stopImmediatePropagation();
          }
        }}
      >
        <DialogHeader className="text-right">
          <DialogTitle className="flex items-center gap-2 text-base font-black">
            <ScanBarcode className="size-5 text-primary" aria-hidden />
            <span>فحص سعر ورصيد سريع — {branchName}</span>
          </DialogTitle>
          <DialogDescription className="text-xs">
            امسح الباركود أو اكتب الاسم لمعرفة السعر والوحدات والرصيد الفعلي والمحجوز والمتاح دون الإضافة التلقائية للسلة.
          </DialogDescription>
        </DialogHeader>

        <div className="relative flex items-center">
          <Search className="pointer-events-none absolute right-3 size-4 text-muted-foreground" aria-hidden />
          <input
            ref={inputRef}
            type="text"
            aria-label="بحث فحص السعر والرصيد السريع"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="امسح الباركود أو اكتب اسم المادة / الرمز…"
            className="h-10 w-full rounded-lg border-2 border-primary/70 bg-background pr-9 pl-9 text-sm font-bold outline-none focus:border-primary"
          />
          {query && (
            <button
              type="button"
              onClick={() => {
                setQuery("");
                inputRef.current?.focus();
              }}
              aria-label="مسح البحث"
              className="absolute left-2.5 rounded p-1 text-muted-foreground hover:text-foreground"
            >
              <X className="size-4" aria-hidden />
            </button>
          )}
        </div>

        <div className="max-h-[52vh] overflow-y-auto rounded-lg border bg-muted/20">
          {offline ? (
            <div className="p-6 text-center text-xs font-bold text-muted-foreground">
              فحص الرصيد الحيّ يحتاج اتصالاً بالخادم — استخدم شريط البحث الرئيسي للبحث في الفهرس المحلي.
            </div>
          ) : debounced.length < 2 ? (
            <div className="p-6 text-center text-xs text-muted-foreground">
              امسح الباركود أو اكتب حرفين فأكثر لعرض الأسعار والأرصدة.
            </div>
          ) : listQ.isFetching ? (
            <div className="p-6 text-center text-xs font-bold text-muted-foreground">جارٍ فحص الأسعار والأرصدة…</div>
          ) : rows.length === 0 ? (
            <div className="p-6 text-center text-xs font-bold text-muted-foreground">
              لا توجد مادة مطابقة لـ «{debounced}».
            </div>
          ) : (
            <div className="divide-y">
              {rows.map((p) => {
                const available = p.availableBase ?? p.stockBase;
                return (
                  <div key={p.productUnitId} className="flex items-center justify-between gap-3 bg-card px-3.5 py-2.5">
                    <div className="min-w-0 flex-1">
                      <div className="text-sm font-extrabold text-foreground">
                        {variantDisplayName({
                          productName: p.productName,
                          variantName: p.variantName,
                          color: p.color,
                          size: p.size,
                          sku: p.sku,
                        })}
                        <span className="mr-1.5 rounded bg-primary/10 px-1.5 py-0.5 text-2xs font-bold text-primary">
                          {p.unitName}
                        </span>
                      </div>
                      <div className="mt-0.5 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-muted-foreground">
                        <span dir="ltr">الرمز: {p.sku}</span>
                        {p.barcode && <span dir="ltr">الباركود: {p.barcode}</span>}
                        {!p.isService && (
                          <span
                            style={{
                              color: available <= 0 ? C.danger : available < 5 ? C.amber : C.success,
                              fontWeight: 700,
                            }}
                          >
                            فعلي: {formatQuantity(p.stockBase)} · محجوز: {formatQuantity(p.reservedBase ?? 0)} · متاح:{" "}
                            {formatQuantity(available)}
                          </span>
                        )}
                      </div>
                    </div>
                    <div className="flex shrink-0 items-center gap-2.5">
                      <div className="text-left">
                        {p.price == null ? (
                          <span className="text-xs font-bold text-destructive">بلا سعر</span>
                        ) : (
                          <>
                            <div className="text-base font-black text-primary" dir="ltr">
                              {fmt(Number(p.promotionEffectivePrice ?? p.price))}{" "}
                              <span className="text-2xs font-semibold text-muted-foreground">د.ع</span>
                            </div>
                            {p.promotionEffectivePrice != null && p.promotionEffectivePrice !== p.price && (
                              <div className="text-2xs font-bold text-muted-foreground line-through" dir="ltr">
                                قبل العرض: {fmt(Number(p.price))} د.ع
                              </div>
                            )}
                            {!p.isBaseUnit && Number(p.conversionFactor) > 1 && (
                              <div className="text-2xs font-bold text-muted-foreground">
                                {formatQuantity(Number(p.conversionFactor))} قطعة بالعبوة
                              </div>
                            )}
                          </>
                        )}
                      </div>
                      <button
                        type="button"
                        disabled={p.price == null}
                        onClick={() => {
                          onAddToCart(p);
                          onClose();
                        }}
                        className="inline-flex h-8 items-center gap-1 rounded-lg bg-primary px-2.5 text-xs font-bold text-primary-foreground disabled:opacity-40"
                      >
                        <Plus className="size-3.5" aria-hidden />
                        <span>أضف للسلة</span>
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
