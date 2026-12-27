import { useEffect, useRef, useState } from "react";
import { X } from "lucide-react";
import { UnifiedSearchInput } from "@/components/search/UnifiedSearchInput";
import { trpc } from "@/lib/trpc";
import { salesOperationAllowed } from "@/lib/salesOperationAccess";

export function InvoiceCustomerFilter({
  customerId,
  onChange,
}: {
  customerId: number | null;
  onChange: (id: number | null) => void;
}) {
  const [q, setQ] = useState("");
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const handler = (e: MouseEvent) => {
      if (!wrapRef.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", handler);
    return () => document.removeEventListener("mousedown", handler);
  }, []);

  const me = trpc.auth.me.useQuery();
  const selected = trpc.customers.get.useQuery(
    { customerId: customerId ?? 0 },
    {
      enabled: customerId != null && salesOperationAllowed(me.data, "customers.get", true),
      staleTime: 60_000,
    },
  );
  const trimmed = q.trim();
  const enabled =
    trimmed.length >= 2 &&
    customerId == null &&
    salesOperationAllowed(me.data, "customers.smartSearch", true);
  const search = trpc.customers.smartSearch.useQuery(
    { q: trimmed, limit: 8 },
    { enabled, staleTime: 30_000 },
  );
  const suggestions = search.data ?? [];

  if (customerId != null) {
    return (
      <div className="flex h-9 items-center justify-between gap-2 rounded-md border bg-muted/30 px-3 text-sm">
        <span className="truncate">{selected.data?.name ?? `#${customerId}`}</span>
        <button
          type="button"
          onClick={() => {
            onChange(null);
            setQ("");
          }}
          className="shrink-0 text-muted-foreground hover:text-destructive"
          aria-label="مسح فلتر العميل"
        >
          <X aria-hidden className="size-4" />
        </button>
      </div>
    );
  }

  return (
    <div ref={wrapRef} className="relative">
      <UnifiedSearchInput
        barcode={false}
        debounceMs={0}
        value={q}
        onChange={(val) => {
          setQ(val);
          setOpen(true);
        }}
        onFocus={() => setOpen(true)}
        placeholder="كل العملاء — ابحث بالاسم أو الهاتف"
        aria-label="فلتر العميل"
        aria-autocomplete="list"
        aria-expanded={open}
      />
      {open && enabled && (
        <div className="absolute top-full z-20 mt-1 max-h-72 w-full overflow-auto rounded-md border bg-popover shadow-md">
          {search.isLoading && (
            <div className="px-3 py-2 text-sm text-muted-foreground">جارٍ البحث…</div>
          )}
          {!search.isLoading && suggestions.length === 0 && (
            <div className="px-3 py-2 text-sm text-muted-foreground">
              لا نتائج — جرّب اسماً أو هاتفاً آخر.
            </div>
          )}
          {!search.isLoading && suggestions.length > 0 && (
            <ul className="py-1">
              {suggestions.map((s) => (
                <li key={s.id}>
                  <button
                    type="button"
                    onClick={() => {
                      onChange(s.id);
                      setQ("");
                      setOpen(false);
                    }}
                    className="flex w-full items-center justify-between gap-2 px-3 py-2 text-right hover:bg-accent"
                  >
                    <span className="truncate">{s.name}</span>
                    {s.phone && (
                      <span className="shrink-0 text-xs text-muted-foreground tabular-nums" dir="ltr">
                        {s.phone}
                      </span>
                    )}
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}
