import { useEffect, useRef } from "react";

/**
 * Runs an approved document-template printer once after its detail page has
 * mounted. The query flag is removed so refreshing does not print again.
 */
export function AutoPrintOnce({ onPrint }: { onPrint: () => void | boolean | Promise<unknown> }) {
  const printedRef = useRef(false);
  const onPrintRef = useRef(onPrint);
  onPrintRef.current = onPrint;

  useEffect(() => {
    const clearPrintFlag = () => {
      try {
        const url = new URL(window.location.href);
        url.searchParams.delete("print");
        window.history.replaceState(window.history.state, "", `${url.pathname}${url.search}${url.hash}`);
      } catch {
        // ignore history/url errors
      }
    };

    const timer = window.setTimeout(() => {
      if (printedRef.current) return;
      printedRef.current = true;
      try {
        const res = onPrintRef.current();
        if (res === false) {
          return;
        }
        if (res && typeof (res as Promise<unknown>).then === "function") {
          void (res as Promise<unknown>).then(
            (resolved) => {
              if (resolved !== false) clearPrintFlag();
            },
            () => {
              // Keep ?print=1 when async print fails so retry remains possible.
            },
          );
          return;
        }
        clearPrintFlag();
      } catch {
        // Keep ?print=1 when print invocation throws.
      }
    }, 150);

    return () => window.clearTimeout(timer);
  }, []);

  return null;
}
