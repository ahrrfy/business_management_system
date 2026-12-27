// فخّ التركيز الموحّد لنوافذ الكاشير اليدوية (position:fixed).
// استُخرج حرفياً من client/src/pages/POS.tsx (برنامج v2 «السهل الممتنع» م١ — PR-A) بلا تغيير
// سلوكيّ: الصفحةُ العملاقة (٣٧٨٣ سطراً) قُسِّمت مكوّنياً كي تنزل تحت خطّ أساس `check:page-size`
// ومقياس الاحتكاك D4، وتبقى كلّ الحالة المالية عند الأب (POS.tsx) وتصل عبر props.

import { useEffect, useRef } from "react";

// فخّ تركيز موحّد للنوافذ اليدوية (position:fixed): يُركّز أوّل عنصر عند الفتح، يحبس Tab داخلها،
// ويعيد التركيز للعنصر السابق عند الإغلاق (WCAG 2.4.3 focus-trap). النوافذ تُركَّب فقط وهي مفتوحة.
export function useModalFocus<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  useEffect(() => {
    const node = ref.current;
    if (!node) return;
    const modalEl: T = node;
    const prev = document.activeElement as HTMLElement | null;
    if (!modalEl.hasAttribute("tabindex")) modalEl.setAttribute("tabindex", "-1");
    const SEL =
      'a[href],button:not([disabled]),input:not([disabled]):not([type="hidden"]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])';
    const isVisibleFocusable = (el: HTMLElement) => {
      if (el.closest("[aria-hidden='true'], [hidden], [inert]")) return false;
      const st = window.getComputedStyle(el);
      if (st.display === "none" || st.visibility === "hidden") return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };
    const list = () => Array.from(modalEl.querySelectorAll<HTMLElement>(SEL)).filter(isVisibleFocusable);
    const focusInitial = () => {
      if (modalEl.contains(document.activeElement) && document.activeElement !== modalEl) return;
      const first = list()[0];
      (first ?? modalEl).focus({ preventScroll: true });
    };
    const isInsideExternalOverlay = (el: Element | null) => {
      if (!el || modalEl.contains(el)) return false;
      return Boolean(
        el.closest(
          "[role='dialog'], [role='alertdialog'], [aria-modal='true'], [role='listbox'], [role='menu'], [data-radix-popper-content-wrapper], [data-radix-select-content]",
        ),
      );
    };
    const hasTopExternalOverlay = () =>
      Array.from(document.querySelectorAll("[role='alertdialog'], [data-radix-popper-content-wrapper], [data-radix-select-content]"))
        .some((el) => !modalEl.contains(el));
    focusInitial();
    const obs = new MutationObserver(() => {
      if (isInsideExternalOverlay(document.activeElement) || hasTopExternalOverlay()) return;
      if (!modalEl.contains(document.activeElement) || document.activeElement === modalEl) {
        const first = list()[0];
        if (first) first.focus({ preventScroll: true });
      }
    });
    obs.observe(modalEl, { childList: true, subtree: true });

    function onKey(e: KeyboardEvent) {
      if (e.key !== "Tab") return;
      // If another nested or portaled modal/popover/listbox is active above `modalEl`, yield focus to it
      const activeEl = document.activeElement as HTMLElement | null;
      if (isInsideExternalOverlay(activeEl)) return;
      const closestDialog = activeEl?.closest("[role='dialog'], [role='alertdialog'], [aria-modal='true']");
      if (closestDialog && closestDialog !== modalEl && modalEl.contains(closestDialog)) return;

      const items = list();
      if (!items.length) {
        e.preventDefault();
        modalEl.focus({ preventScroll: true });
        return;
      }
      const first = items[0];
      const last = items[items.length - 1];
      if (!activeEl || !modalEl.contains(activeEl) || activeEl === modalEl) {
        e.preventDefault();
        (e.shiftKey ? last : first).focus();
        return;
      }
      if (e.shiftKey && activeEl === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && activeEl === last) {
        e.preventDefault();
        first.focus();
      }
    }
    document.addEventListener("keydown", onKey, true);
    return () => {
      obs.disconnect();
      document.removeEventListener("keydown", onKey, true);
      prev?.focus?.({ preventScroll: true });
    };
  }, []);
  return ref;
}
