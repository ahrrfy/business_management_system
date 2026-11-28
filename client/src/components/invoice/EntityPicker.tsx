/**
 * EntityPicker — customer (for SALE/QUOTATION/SALE_RETURN) or supplier (for PURCHASE/*_RETURN).
 *
 * الرصيد: "لنا عليه" (أخضر) أو "له علينا" (أحمر) حسب اتجاه الدين.
 *
 * **بحث خادميّ (١٦/٧)** — كان يُحمّل `customers.list`/`suppliers.list` عند الإقلاع، وكلاهما
 * **مقصوص عند ٥٠٠ صفّاً بلا بحث ولا offset**، ثمّ يُصفّي محلّياً. النتيجة: العميل رقم ٥٠١
 * **غير موجود** في المنتقي — لا يُرى ولا يُبحَث ولا يُختار، بلا أيّ مؤشّر (نفس نمط «ترقيم عميل
 * فوق بياناتٍ مقتطعة»). الآن: `search` خادميّ (q + limit) لا يُطلَق إلا عند فتح القائمة،
 * و`get` لاسم/رصيد المختار (فقد يكون خارج نتائج البحث الحالية).
 */
import { useMemo, useState } from "react";
import { ChevronDown } from "lucide-react";
import { trpc } from "@/lib/trpc";
import { cn } from "@/lib/utils";
import { UnifiedSearchInput } from "@/components/search/UnifiedSearchInput";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { fmtNum } from "./totals";
import { BalanceBadge, getBalanceDirection } from "@/components/BalanceBadge";
import { TIER_OPTIONS, type EntityRow, type InvoiceType } from "./types";

/** سقف نتائج البحث المعروضة — القائمة منسدلة قصيرة، والبحث يضيّق لا يستعرض. */
const SEARCH_LIMIT = 20;

export interface EntityPickerProps {
  type: InvoiceType;
  selectedId: number | null;
  onSelect: (id: number | null, entity?: EntityRow | null) => void;
  /** يربط زرّ المنتقي بتسمية الحقل الخارجية. */
  id?: string;
  /** يمنع فتح المنتقي وتغيير القيمة، مع إبقاء اسم الكيان المختار مقروءاً. */
  disabled?: boolean;
  /** نصّ الزرّ حين لا اختيار. الافتراضي «— اختر العميل/المورد —»؛ في سياق **الفلترة** مرّر
   *  «— كل العملاء —» ليدلّ على أن غياب الاختيار = بلا تضييق (لا «لم تختر بعد»). */
  placeholder?: string;
  /** نصّ زرّ إلغاء الاختيار. الافتراضي «إلغاء اختيار …». */
  clearLabel?: string;
}

function isSaleSide(t: InvoiceType): boolean {
  return t === "SALE" || t === "QUOTATION" || t === "SALE_RETURN";
}

export function EntityPicker({ type, selectedId, onSelect, id, disabled = false, placeholder, clearLabel }: EntityPickerProps) {
  const isSale = isSaleSide(type);
  const entityLabel = isSale ? "العميل" : "المورد";

  const [open, setOpen] = useState(false);
  const [q, setQ] = useState("");

  // البحث خادميّ (يطال كل السجلّات لا أوّل ٥٠٠) ولا يُطلَق إلا والقائمة مفتوحة ⇒ لا تحميل
  // عند الإقلاع. UnifiedSearchInput يوفّر debounce تلقائياً ليمنع تكرار الطلبات مع كل حرف.
  const searchInput = { q: q.trim() || undefined, limit: SEARCH_LIMIT };
  const supplierSearchInput = { ...searchInput, kind: "REGULAR" as const, includeInactive: false };
  const customersQ = trpc.customers.search.useQuery(searchInput, { enabled: isSale && open, staleTime: 30_000 });
  const suppliersQ = trpc.suppliers.search.useQuery(supplierSearchInput, { enabled: !isSale && open, staleTime: 30_000 });

  const isLoading = isSale ? customersQ.isFetching : suppliersQ.isFetching;
  const rows: EntityRow[] = useMemo(
    () => ((isSale ? customersQ.data?.rows : suppliersQ.data?.rows) ?? []) as EntityRow[],
    [isSale, customersQ.data, suppliersQ.data],
  );

  // المختار يُجلَب بـid مستقلاً عن نتائج البحث: قد يكون خارجها (أو خارج أيّ سقف) ⇒ لولا هذا
  // لأفرغ اسمُه وشارةُ رصيده بمجرّد الكتابة في البحث. استعلامٌ واحد رخيص + cache ٦٠ث.
  const customerGet = trpc.customers.get.useQuery(
    { customerId: selectedId ?? 0 },
    { enabled: isSale && selectedId != null, staleTime: 60_000 },
  );
  const supplierGet = trpc.suppliers.get.useQuery(
    { supplierId: selectedId ?? 0 },
    { enabled: !isSale && selectedId != null, staleTime: 60_000 },
  );
  const selected = useMemo(
    () => (selectedId == null ? null : (((isSale ? customerGet.data : supplierGet.data) ?? null) as EntityRow | null)),
    [selectedId, isSale, customerGet.data, supplierGet.data],
  );

  const balance = selected?.currentBalance ? Number(selected.currentBalance) : 0;

  return (
    <Popover
      open={disabled ? false : open}
      onOpenChange={(nextOpen) => {
        if (disabled) return;
        setOpen(nextOpen);
        if (!nextOpen) setQ("");
      }}
    >
      <PopoverTrigger asChild>
        <button
          id={id}
          type="button"
          aria-expanded={!disabled && open}
          aria-haspopup="listbox"
          disabled={disabled}
          className={cn(
            "flex h-9 w-full items-center justify-between gap-2 rounded-lg border px-3 text-sm transition",
            "outline-none focus-visible:ring-2 focus-visible:ring-ring",
            "disabled:cursor-not-allowed disabled:opacity-60",
            selected
              ? "border-primary bg-primary/10 font-bold text-primary"
              : "border-input bg-background font-medium text-muted-foreground hover:border-input/80"
          )}
        >
          <span className="truncate">{selected ? selected.name : (placeholder ?? `— اختر ${entityLabel} —`)}</span>
          <ChevronDown aria-hidden className="size-3.5 shrink-0" />
        </button>
      </PopoverTrigger>

      {selected && (
        <div className="mt-1 flex items-center justify-between px-1">
          <BalanceBadge
            amount={balance}
            entityType={isSale ? "customer" : "supplier"}
            showZero
            className="text-xs"
          />
        </div>
      )}

      <PopoverContent
        role="listbox"
        align="start"
        sideOffset={4}
        collisionPadding={12}
        className="z-[80] w-[var(--radix-popover-trigger-width)] overflow-hidden rounded-xl p-0 shadow-xl"
      >
          <div className="p-2">
            <UnifiedSearchInput
              autoFocus
              value={q}
              onChange={setQ}
              placeholder={`ابحث عن ${entityLabel}...`}
              size="compact"
              barcode={false}
              debounceMs={250}
              className="w-full"
            />
          </div>
          <div className="max-h-52 overflow-y-auto">
            {isLoading && rows.length === 0 && (
              <div className="px-3 py-4 text-center text-xs text-muted-foreground">جارٍ البحث…</div>
            )}
            {rows.length === 0 && !isLoading && (
              <div className="px-3 py-4 text-center text-xs text-muted-foreground">لا نتائج</div>
            )}
            {rows.map((e) => {
              const bal = e.currentBalance ? Number(e.currentBalance) : 0;
              return (
                <div
                  key={e.id}
                  role="option"
                  aria-selected={e.id === selectedId}
                  onClick={() => {
                    onSelect(e.id, e);
                    setOpen(false);
                    setQ("");
                  }}
                  className={cn(
                    "flex cursor-pointer items-center justify-between border-b px-3 py-2 last:border-b-0 hover:bg-muted",
                    e.id === selectedId && "bg-primary/10"
                  )}
                >
                  <div className="min-w-0">
                    <div className="truncate text-sm font-semibold">{e.name}</div>
                    <div className="text-xs text-muted-foreground">
                      {e.phone || "بلا هاتف"}
                      {e.defaultPriceTier && (
                        <span className="mr-2">• {TIER_OPTIONS.find((t) => t.value === e.defaultPriceTier)?.label}</span>
                      )}
                    </div>
                  </div>
                  {bal !== 0 && (() => {
                    const dir = getBalanceDirection(bal, isSale ? "customer" : "supplier");
                    return (
                      <span
                        className={cn(
                          "shrink-0 text-xs font-bold",
                          dir?.colorCls === "emerald" ? "text-[var(--sem-pos)]" : "text-[var(--sem-neg)]"
                        )}
                      >
                        <span dir="ltr" className="tabular-nums">{fmtNum(Math.abs(bal))}</span>
                        {dir?.label ? <span className="mr-1 font-normal opacity-80">({dir.label})</span> : null}
                      </span>
                    );
                  })()}
                </div>
              );
            })}
          </div>
          {selected && !disabled && (
            <div className="border-t p-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="w-full border-[var(--sem-neg)]/40 bg-[var(--sem-neg-bg)] text-[var(--sem-neg)] hover:bg-[var(--sem-neg-bg)]"
                onClick={() => {
                  onSelect(null, null);
                  setOpen(false);
                }}
              >
                {clearLabel ?? `إلغاء اختيار ${entityLabel}`}
              </Button>
            </div>
          )}
      </PopoverContent>
    </Popover>
  );
}
