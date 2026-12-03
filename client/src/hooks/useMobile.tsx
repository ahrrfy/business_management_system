import * as React from "react";

const MOBILE_BREAKPOINT = 768;

function readMobileViewport(): boolean {
  if (typeof window === "undefined") return false;
  if (typeof window.matchMedia === "function") {
    return window.matchMedia(`(max-width: ${MOBILE_BREAKPOINT - 1}px)`).matches;
  }
  return (
    typeof window.innerWidth === "number" &&
    window.innerWidth > 0 &&
    window.innerWidth < MOBILE_BREAKPOINT
  );
}

export function useIsMobile() {
  const [isMobile, setIsMobile] = React.useState<boolean>(readMobileViewport);

  React.useEffect(() => {
    if (typeof window === "undefined") return;
    const mql =
      typeof window.matchMedia === "function"
        ? window.matchMedia(`(max-width: ${MOBILE_BREAKPOINT - 1}px)`)
        : null;
    const onChange = () => {
      setIsMobile(readMobileViewport());
    };
    onChange();
    if (mql) {
      if (typeof mql.addEventListener === "function") {
        mql.addEventListener("change", onChange);
        return () => mql.removeEventListener("change", onChange);
      }
      mql.addListener?.(onChange);
      return () => mql.removeListener?.(onChange);
    }
    window.addEventListener("resize", onChange);
    return () => window.removeEventListener("resize", onChange);
  }, []);

  return isMobile;
}

/**
 * Hook عام لأي استعلام وسائط (media query) — للشاشات ذات الأنماط inline التي لا
 * تقبل بادئات Tailwind (مثل الكاشير عند عتبة 1024). يعيد false قبل القياس الأول
 * (SSR-safe) ثم يتابع التغيّر حيّاً.
 */
export function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = React.useState<boolean>(() =>
    typeof window !== "undefined" && typeof window.matchMedia === "function"
      ? window.matchMedia(query).matches
      : false
  );

  React.useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
      return;
    }
    const mql = window.matchMedia(query);
    const onChange = () => setMatches(mql.matches);
    onChange();
    if (typeof mql.addEventListener === "function") {
      mql.addEventListener("change", onChange);
      return () => mql.removeEventListener("change", onChange);
    }
    mql.addListener?.(onChange);
    return () => mql.removeListener?.(onChange);
  }, [query]);

  return matches;
}
