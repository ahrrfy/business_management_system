import { useEffect } from "react";
import { usePrinterConnection } from "@/hooks/usePrinterConnection";
import { notify } from "@/lib/notify";
import {
  getServerBridgeStatus,
  serverPrintTest,
} from "@/lib/printing/print";
export interface useReceptionPrinterInput {
  setPrinterReady: React.Dispatch<React.SetStateAction<boolean>>;
  setBridge: React.Dispatch<
    React.SetStateAction<{ enabled: boolean; description: string }>
  >;
}
export function useReceptionPrinter({
  setPrinterReady,
  setBridge,
}: useReceptionPrinterInput) {
  const { printerReady, connect } = usePrinterConnection("receipt");

  useEffect(() => {
    setPrinterReady(printerReady);
  }, [printerReady, setPrinterReady]);

  const connectPrinter = async () => {
    await connect();
  };

  const testServerPrint = async () => {
    try {
      const result = await serverPrintTest();
      if (result.ok) notify.ok("أُرسلت تذكرة اختبار للطابعة عبر الخادم");
      else notify.err(result.error ?? "تعذّر اختبار الطابعة");
    } catch (e: unknown) {
      notify.err(e, "تعذّر اختبار جسر الطباعة");
    }
  };

  useEffect(() => {
    getServerBridgeStatus()
      .then(setBridge)
      .catch(() => {
        /* الجسر اختياري */
      });
  }, [setBridge]);

  return { connectPrinter, testServerPrint };
}
