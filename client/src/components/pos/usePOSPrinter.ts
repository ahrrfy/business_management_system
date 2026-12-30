import { useEffect, useState } from "react";
import { notify } from "@/lib/notify";
import {
  getServerBridgeStatus,
  serverPrintTest,
} from "@/lib/printing/print";
import { usePrinterConnection } from "@/hooks/usePrinterConnection";

export function usePOSPrinter() {
  const { printerReady: hookPrinterReady, connect } = usePrinterConnection("receipt");
  const [printerReady, setPrinterReady] = useState(hookPrinterReady);
  const [bridge, setBridge] = useState<{ enabled: boolean; description: string }>({ enabled: false, description: "" });

  useEffect(() => {
    setPrinterReady(hookPrinterReady);
  }, [hookPrinterReady]);

  useEffect(() => {
    getServerBridgeStatus().then(setBridge).catch(() => { /* ignore */ });
  }, []);

  const testServerPrint = async () => {
    const r = await serverPrintTest();
    if (r.ok) notify.ok("أُرسلت تذكرة اختبار للطابعة عبر الخادم");
    else notify.err(r.error ?? "فشل اختبار الطباعة");
  };

  return {
    printerReady,
    setPrinterReady,
    bridge,
    connectPrinter: connect,
    testServerPrint,
  };
}
