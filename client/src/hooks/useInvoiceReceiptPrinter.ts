import { useEffect, useRef } from "react";
import { trpc, type RouterOutputs } from "@/lib/trpc";
import { getMeta, setMeta } from "@/lib/offline/db";
import {
  resolveOfflinePermSnapshot,
  type OfflineEffectivePermSnapshotV4,
} from "@/lib/offline/pinLock";
import { printReceipt, type PrintResult, type ReceiptBrowserData } from "@/lib/printing/print";
import { releaseReservedPrintWindow } from "@/lib/printing/brand";
import { beginInvoicePrintAttempt, completeInvoicePrintAttempt, type InvoicePrintPurpose } from "@/lib/printing/invoicePrintAttempt";
import {
  hasOperationPolicy,
  operationDecision,
} from "@shared/operationPermissions";
import { buildBrandedReceipt, type Receipt } from "@/components/pos/posShared";

function fallbackInvoicePrintMutation() {
  return {
    isPending: false,
    mutate: () => {},
    mutateAsync: async () => ({} as never),
  };
}

export function isTemporaryOfflineReceiptSnapshotAllowed(
  snap: OfflineEffectivePermSnapshotV4 | null,
  path: "invoicePrinting.requestPrint" | "invoicePrinting.requestReprint",
): boolean {
  if (!snap) return false;
  if (snap.isOwner) return true;
  if (hasOperationPolicy(snap)) {
    if (!snap.resolvedOperationPolicy) return false;
    return operationDecision(snap, path).allowed;
  }
  return operationDecision(snap, path).allowed;
}

export function useInvoiceReceiptPrinter(
  user: RouterOutputs["auth"]["me"] | undefined,
  offlineUserId: number | null | undefined,
) {
  const requestPrint = (
    trpc.invoicePrinting?.requestPrint?.useMutation ?? fallbackInvoicePrintMutation
  )();
  const requestReprint = (
    trpc.invoicePrinting?.requestReprint?.useMutation ?? fallbackInvoicePrintMutation
  )();
  const receiptPrinting = useRef(false);
  const inFlight = useRef(new Set<string>());
  useEffect(() => {
    if (!user) return;
    void setMeta(
      "invoicePrintPolicyMode",
      JSON.stringify({ userId: user.id, canonical: hasOperationPolicy(user) }),
    );
  }, [user]);

  async function printAuthorizedDocument(invoiceId: number, purpose: InvoicePrintPurpose, reprint: boolean, render: () => Promise<PrintResult>) {
    const lockKey = `${invoiceId}:${purpose}`;
    if (inFlight.current.has(lockKey) || (purpose === "THERMAL" && receiptPrinting.current)) {
      if (purpose === "THERMAL") releaseReservedPrintWindow();
      return { ok: false as const, via: "browser" as const };
    }
    inFlight.current.add(lockKey);
    if (purpose === "THERMAL") receiptPrinting.current = true;
    try {
      const attempt = invoiceId > 0 && user
        ? beginInvoicePrintAttempt(user.id, invoiceId, purpose, reprint,
            user.isOwner || !hasOperationPolicy(user) || operationDecision(user, "invoicePrinting.requestPrint").allowed)
        : null;
      if (invoiceId > 0) {
        if (!attempt) throw new Error("تعذّر التحقق من حساب طباعة الفاتورة؛ أعد تسجيل الدخول.");
        await (attempt.mode === "REPRINT" ? requestReprint : requestPrint).mutateAsync({
          invoiceId: invoiceId,
          requestId: attempt.requestId,
          purpose,
        });
      } else {
        // A temporary offline receipt has no server invoice to authorize or journal.
        const path = reprint
          ? "invoicePrinting.requestReprint"
          : "invoicePrinting.requestPrint";
        let offlineAuthorized = false;
        if (!user && typeof offlineUserId === "number" && offlineUserId > 0) {
          try {
            const permSnap = await resolveOfflinePermSnapshot(offlineUserId);
            if (permSnap) {
              offlineAuthorized = isTemporaryOfflineReceiptSnapshotAllowed(
                permSnap,
                path,
              );
            } else {
              const saved = JSON.parse(
                (await getMeta("invoicePrintPolicyMode")) ?? "null",
              ) as { userId?: number; canonical?: boolean } | null;
              offlineAuthorized =
                saved?.canonical === false && saved.userId === offlineUserId;
            }
          } catch {
            /* No verified policy mode: fail closed. */
          }
        }
        if (
          (!user && !offlineAuthorized) ||
          (user &&
            !user.isOwner &&
            hasOperationPolicy(user) &&
            !operationDecision(user, path).allowed)
        )
          throw new Error(
            "تعذّر التحقق من صلاحية طباعة الإيصال المؤقت؛ اتصل بالخادم لتحديث صلاحيات حسابك.",
          );
      }
      const result = await render();
      if (result.ok && attempt) completeInvoicePrintAttempt(attempt);
      return result;
    } finally {
      if (purpose !== "SHIPPING_LABEL") releaseReservedPrintWindow();
      inFlight.current.delete(lockKey);
      if (purpose === "THERMAL") receiptPrinting.current = false;
    }
  }
  function printAuthorizedReceiptData(rec: ReceiptBrowserData, reprint = false) {
    return printAuthorizedDocument(
      rec.invoiceId ?? 0,
      "THERMAL",
      reprint,
      () => printReceipt(rec, reprint ? { openDrawer: false } : {}),
    );
  }
  function printAuthorizedReceipt(rec: Receipt, reprint = false) {
    return printAuthorizedReceiptData(buildBrandedReceipt(rec), reprint);
  }
  function deferFirstPrint(invoiceId: number | null | undefined, purpose: InvoicePrintPurpose = "THERMAL") {
    if (invoiceId != null && invoiceId > 0 && user?.id) {
      beginInvoicePrintAttempt(user.id, invoiceId, purpose, false);
    }
  }
  return { printAuthorizedReceipt, printAuthorizedReceiptData, printAuthorizedDocument, deferFirstPrint, receiptPrinting };
}
