import { useEffect, useRef } from "react";
import { confirm } from "@/lib/confirm";
import { notify } from "@/lib/notify";
import { openCashDrawer, printReceipt } from "@/lib/printing/print";
import { buildBrandedReceipt, type CartItem, type Receipt } from "./posShared";

export interface UsePOSKeyboardShortcutsParams {
  isDigitalCheckoutPending?: () => boolean;
  digitalCheckoutPending?: boolean;
  creditPrompt: string | null;
  setCreditPrompt: (val: string | null) => void;
  receipt: Receipt | null;
  lastReceipt?: Receipt | null;
  setReceipt: (val: Receipt | null) => void;
  shifting: boolean;
  setShifting: (val: boolean) => void;
  cashDropping: boolean;
  setCashDropping: (val: boolean) => void;
  cardsOpen: boolean;
  setCardsOpen: (val: boolean) => void;
  cart: CartItem[];
  hasExtraCharges?: boolean;
  isSalePending: boolean;
  offline: boolean;
  externalPaymentConfirmed: boolean;
  searchRef: React.RefObject<HTMLInputElement | null>;
  onSubmitSale: () => void;
  onReprintReceipt?: (receipt: Receipt) => void;
  onClearCart: () => void;
  setShowDrop: (val: boolean) => void;
}

export function usePOSKeyboardShortcuts(params: UsePOSKeyboardShortcutsParams) {
  const latestRef = useRef(params);
  latestRef.current = params;

  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      const {
        isDigitalCheckoutPending,
        digitalCheckoutPending,
        creditPrompt,
        setCreditPrompt,
        receipt,
        lastReceipt,
        setReceipt,
        shifting,
        setShifting,
        cashDropping,
        setCashDropping,
        cardsOpen,
        setCardsOpen,
        cart,
        hasExtraCharges = false,
        isSalePending,
        offline,
        searchRef,
        onSubmitSale,
        onReprintReceipt,
        onClearCart,
        setShowDrop,
      } = latestRef.current;

      if (isDigitalCheckoutPending ? isDigitalCheckoutPending() : digitalCheckoutPending) return;
      if (typeof document !== "undefined" && document.querySelector('[data-pos-price-check-open="true"]')) return;
      if (creditPrompt) { if (e.key === "Escape") setCreditPrompt(null); return; }
      if (receipt) {
        if (e.key === "F9") {
          e.preventDefault();
          if (onReprintReceipt) {
            onReprintReceipt(receipt);
          } else {
            void printReceipt(buildBrandedReceipt(receipt), { openDrawer: false }).then((printed) => {
              if (!printed.ok) notify.err("تعذّرت الطباعة", "حجب المتصفح نافذة الطباعة البديلة؛ اسمح بالنوافذ المنبثقة ثم أعد المحاولة");
            }).catch((error) => notify.err(error));
          }
        } else if (e.key === "Escape" || e.key === "Enter") {
          setReceipt(null);
          setTimeout(() => searchRef.current?.focus(), 0);
        }
        return;
      }
      if (shifting)     { if (e.key === "Escape") setShifting(false); return; }
      if (cashDropping) { if (e.key === "Escape") setCashDropping(false); return; }
      if (cardsOpen)    { if (e.key === "Escape") setCardsOpen(false); return; }
      if (typeof document !== "undefined" && document.querySelector('[data-manager-approval-dialog="open"], [role="alertdialog"][data-state="open"]')) return;

      switch (e.key) {
        case "F2":
          e.preventDefault();
          searchRef.current?.focus();
          break;
        case "F3":
          e.preventDefault();
          if (!offline) setCardsOpen(true);
          break;
        case "F4":
          e.preventDefault();
          if ((cart.length || hasExtraCharges) && !isSalePending) onSubmitSale();
          break;
        case "F9": {
          e.preventDefault();
          const target = receipt ?? lastReceipt;
          if (target) {
            if (onReprintReceipt) {
              onReprintReceipt(target);
            } else {
              void printReceipt(buildBrandedReceipt(target), { openDrawer: false }).then((printed) => {
                if (!printed.ok) notify.err("تعذّرت الطباعة", "حجب المتصفح نافذة الطباعة البديلة؛ اسمح بالنوافذ المنبثقة ثم أعد المحاولة");
              }).catch((error) => notify.err(error));
            }
          }
          break;
        }
        case "F10":
          e.preventDefault();
          void openCashDrawer().then((res) => {
            if (res.ok) notify.ok("تم فتح درج النقود");
            else notify.err("تعذّر فتح الدرج", "تأكد من توصيل الطابعة الحرارية وربطها");
          });
          break;
        case "F12":
          e.preventDefault();
          if (cart.length) {
            void (async () => {
              if (!(await confirm({
                variant: "warning",
                title: "تفريغ السلّة",
                description: "ستُفقد كل المنتجات المُضافة في هذه السلّة. هل تتابع؟",
                confirmText: "تفريغ",
              }))) return;
              latestRef.current.onClearCart();
            })();
          }
          break;
        case "Escape":
          setShowDrop(false);
          break;
      }
    }

    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
}
