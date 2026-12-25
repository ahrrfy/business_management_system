import { useCallback, useEffect, useRef, useState } from "react";
import { useBarcodeScanner } from "@/hooks/useBarcodeScanner";
import { useDebouncedValue } from "@/hooks/useDebouncedValue";
import { getLastSyncAt, offlineFindByBarcode, offlineSearchCatalog } from "@/lib/offline/catalogSync";
import { OFFLINE_CACHE_MAX_AGE_MS } from "@/lib/offline/outbox";
import { notify } from "@/lib/notify";
import { parseScan } from "@/lib/scanRouter";
import { trpc } from "@/lib/trpc";
import { keepPreviousData } from "@tanstack/react-query";
import { useSmartScanInput } from "@/components/pos/useSmartScanInput";
import type { PosRow, Tier } from "./posShared";

export interface UsePOSCatalogSearchParams {
  search: string;
  setSearch: (val: string) => void;
  branchId: number;
  effectiveTier: Tier;
  customerId: number | null | undefined;
  offline: boolean;
  addRow: (row: PosRow) => void;
  setCustId: (id: number | null) => void;
  scannerEnabled: boolean;
}

export function usePOSCatalogSearch({
  search,
  setSearch,
  branchId,
  effectiveTier,
  customerId,
  offline,
  addRow,
  setCustId,
  scannerEnabled,
}: UsePOSCatalogSearchParams) {
  const utils = trpc.useUtils();
  const debouncedSearch = useDebouncedValue(search, 180);

  const searchResults = trpc.catalog.posList.useQuery(
    { branchId, tier: effectiveTier, query: debouncedSearch, limit: 20, customerId },
    {
      enabled: !offline && branchId > 0 && debouncedSearch.trim().length >= 2,
      placeholderData: keepPreviousData,
      staleTime: 0,
    },
  );

  const [offlineResults, setOfflineResults] = useState<PosRow[]>([]);
  const [offlineSearching, setOfflineSearching] = useState(false);
  const [priceCheckOpen, setPriceCheckOpen] = useState(false);
  const latestCallbacksRef = useRef({ addRow, setCustId, setSearch });
  latestCallbacksRef.current = { addRow, setCustId, setSearch };

  useEffect(() => {
    if (typeof window === "undefined") return;
    const onPriceCheck = (event: Event) => {
      const open = Boolean((event as CustomEvent<{ open?: boolean }>).detail?.open);
      setPriceCheckOpen(open);
    };
    window.addEventListener("pos:price-check-open", onPriceCheck);
    return () => window.removeEventListener("pos:price-check-open", onPriceCheck);
  }, []);

  useEffect(() => {
    if (!offline || debouncedSearch.trim().length < 2) {
      setOfflineResults([]);
      setOfflineSearching(false);
      return;
    }
    let cancelled = false;
    setOfflineSearching(true);
    void offlineSearchCatalog(debouncedSearch, effectiveTier, branchId, { limit: 20, customerId })
      .then((rows) => {
        if (!cancelled) {
          setOfflineResults(rows as PosRow[]);
          setOfflineSearching(false);
        }
      })
      .catch(() => {
        if (!cancelled) setOfflineSearching(false);
      });
    return () => {
      cancelled = true;
    };
  }, [debouncedSearch, branchId, effectiveTier, customerId, offline]);

  const lookupBarcode = useCallback(
    async (code: string) => {
      if (!code) return;
      try {
        let row: unknown;
        if (offline) {
          row = await offlineFindByBarcode(code, effectiveTier, branchId, { customerId });
        } else {
          try {
            row = await utils.catalog.byBarcode.fetch({
              barcode: code,
              branchId,
              tier: effectiveTier,
              customerId,
            });
          } catch (fetchErr) {
            const lastSync = await getLastSyncAt();
            const isFresh = Boolean(
              lastSync && Date.now() - new Date(lastSync).getTime() <= OFFLINE_CACHE_MAX_AGE_MS,
            );
            if (isFresh) {
              row = await offlineFindByBarcode(code, effectiveTier, branchId, { customerId });
            }
            if (!row) throw fetchErr;
          }
        }
        const { addRow } = latestCallbacksRef.current;
        if (!row) notify.err(`باركود غير معروف: ${code}`);
        else addRow(row as PosRow);
      } catch (e: unknown) {
        notify.err(e, "خطأ في المسح");
      }
    },
    [branchId, effectiveTier, customerId, offline, utils.catalog.byBarcode],
  );

  const { handleKeyDown: handleScanKeyDown } = useSmartScanInput(lookupBarcode);

  const handleHidScan = useCallback(
    async (raw: string) => {
      const { setCustId, setSearch } = latestCallbacksRef.current;
      const result = parseScan(raw);
      if (result.type === "product") {
        await lookupBarcode(result.barcode);
        setSearch("");
      } else if (result.type === "customer") {
        setCustId(result.id);
        notify.ok(`تم تحديد العميل #${result.id}`);
      } else if (result.type === "employee" || result.type === "user") {
        notify.err("كود موظف/مستخدم — افتح البحث الشامل (Ctrl+K) لعرضه؛ لا ينطبق على نقطة البيع.");
      }
    },
    [lookupBarcode],
  );

  useBarcodeScanner(handleHidScan, { enabled: scannerEnabled && !priceCheckOpen });

  useEffect(() => {
    if (typeof window === "undefined" || !scannerEnabled || branchId <= 0) return;
    const url = new URL(window.location.href);
    const pendingScan = url.searchParams.get("scan")?.trim();
    if (!pendingScan) return;
    url.searchParams.delete("scan");
    window.history.replaceState(null, "", `${url.pathname}${url.search}${url.hash}`);
    void handleHidScan(pendingScan);
  }, [scannerEnabled, branchId, handleHidScan]);

  return {
    debouncedSearch,
    searchResults,
    offlineResults,
    offlineSearching,
    lookupBarcode,
    handleScanKeyDown,
  };
}
